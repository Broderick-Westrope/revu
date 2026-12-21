import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { getCheckpointState } from './checkpoint';
import {
  ChangedFile,
  changedFiles,
  checkedOutBranch,
  commitChangedFiles,
  git,
  resolveRef,
} from './git';
import { StackExternal } from './github/model';
import { StackResult, resolveStack } from './stack';

export interface ReviewSnapshot {
  stack: StackResult;
  checkpointMode: boolean;
  base?: string;
  focusBase?: string;
  focusHead?: string;
  unavailable?: string;
}

type FocusRef = { requested: string; sha: string | undefined };

type Focus = { base: FocusRef; head?: FocusRef; branch: string | undefined };

export class ReviewState {
  private readonly emitter = new vscode.EventEmitter<void>();
  private external: StackExternal = { prs: [] };
  private checkpointMode = false;
  private focus: Focus | undefined;
  private current: ReviewSnapshot | undefined;
  private lastFingerprint: string | undefined;
  private lastError: string | undefined;
  private generation = 0;
  private focusRequest = 0;
  private lastBranch: string | undefined;
  private externalFetch: { branch: string | undefined; promise: Promise<StackExternal> } | undefined;
  private hasPrData = false;

  readonly onDidChange: vscode.Event<void> = this.emitter.event;

  constructor(
    readonly repoRoot: string,
    private readonly fetchExternal: (repoRoot: string) => Promise<StackExternal>
  ) {}

  get snapshot(): ReviewSnapshot | undefined {
    return this.current;
  }

  async setCheckpointMode(on: boolean): Promise<void> {
    this.focusRequest++;
    this.checkpointMode = on;
    this.focus = undefined;
    await this.refresh();
  }

  async setFocus(options: {
    base?: string;
    head?: string;
    checkpointMode?: boolean;
  }): Promise<void> {
    const { base, head, checkpointMode } = options;
    const request = ++this.focusRequest;
    let focus: Focus | undefined;
    if (base !== undefined) {
      const [baseSha, headSha, branch] = await Promise.all([
        resolveRef(this.repoRoot, base),
        head === undefined ? undefined : resolveRef(this.repoRoot, head),
        checkedOutBranch(this.repoRoot),
      ]);
      if (request !== this.focusRequest) {
        return;
      }

      let focusHead: FocusRef | undefined;
      if (head !== undefined) {
        focusHead = { requested: head, sha: headSha };
      }
      focus = { base: { requested: base, sha: baseSha }, head: focusHead, branch };
    }

    if (checkpointMode !== undefined) {
      this.checkpointMode = checkpointMode;
    }
    this.focus = focus;
    await this.refresh();
  }

  get prsKnown(): boolean {
    return this.hasPrData;
  }

  async refresh(options: { external?: boolean } = {}): Promise<void> {
    await this.resolve();
    if (options.external) {
      const branch = this.lastBranch;
      const next = await this.fetchExternalOnce(branch);
      if (branch !== this.lastBranch) {
        return;
      }
      if (!next.prsFailed) {
        this.hasPrData = true;
      }
      this.external = {
        ...next,
        prs: next.prsFailed ? this.external.prs : next.prs,
        ghStack: next.ghStackFailed ? this.external.ghStack : next.ghStack,
      };
      await this.resolve();
    }
  }

  private fetchExternalOnce(branch: string | undefined): Promise<StackExternal> {
    if (this.externalFetch && this.externalFetch.branch === branch) {
      return this.externalFetch.promise;
    }
    const promise = this.fetchExternal(this.repoRoot)
      .catch((): StackExternal => ({ prs: [], prsFailed: true, ghStackFailed: true }))
      .finally(() => {
        if (this.externalFetch?.promise === promise) {
          this.externalFetch = undefined;
        }
      });
    this.externalFetch = { branch, promise };
    return promise;
  }

  private async resolve(): Promise<void> {
    const generation = ++this.generation;
    let next: ReviewSnapshot | undefined;
    let error: string | undefined;
    let fingerprint: string | undefined;
    let branch: string | undefined;
    try {
      branch = await checkedOutBranch(this.repoRoot);
      if (this.focus && this.focus.branch !== branch) {
        this.focus = undefined;
      }
      fingerprint = await this.fingerprint();
      const stack = await resolveStack(this.repoRoot, this.external);
      next = { stack, checkpointMode: this.checkpointMode, ...(await this.base(stack)) };
    } catch (err) {
      error = (err as Error).message;
    }
    if (generation !== this.generation) {
      return;
    }
    this.lastFingerprint = fingerprint;
    this.lastBranch = branch;
    this.current = next;
    this.lastError = error;
    this.emitter.fire();
  }

  get branch(): string | undefined {
    return this.lastBranch;
  }

  get error(): string | undefined {
    return this.lastError;
  }

  async files(snapshot: ReviewSnapshot): Promise<ChangedFile[]> {
    if (snapshot.focusBase && snapshot.focusHead) {
      return commitChangedFiles(this.repoRoot, snapshot.focusHead, snapshot.focusBase);
    }
    if (snapshot.focusBase) {
      return changedFiles(this.repoRoot, snapshot.focusBase, true);
    }
    const diffBase = snapshot.stack.current?.diffBase;
    if (!snapshot.base || !diffBase) {
      return [];
    }
    const all = await changedFiles(this.repoRoot, diffBase, true);
    if (snapshot.base === diffBase) {
      return all;
    }
    const sinceCheckpoint = new Set(
      (await changedFiles(this.repoRoot, snapshot.base, true)).map((file) => file.path)
    );
    return all.filter((file) => sinceCheckpoint.has(file.path));
  }

  async refreshIfChanged(): Promise<boolean> {
    const fingerprint = await this.fingerprint().catch(() => undefined);
    if (fingerprint !== undefined && fingerprint === this.lastFingerprint) {
      return false;
    }
    await this.refresh({ external: false });
    return true;
  }

  private async fingerprint(): Promise<string> {
    const [head, refs, status, configPath] = await Promise.all([
      git(this.repoRoot, ['rev-parse', 'HEAD', '--symbolic-full-name', 'HEAD']).catch(() => ''),
      git(this.repoRoot, [
        'for-each-ref',
        '--format=%(refname) %(objectname)',
        'refs/heads',
        'refs/remotes/origin',
        'refs/revu',
      ]),
      git(this.repoRoot, ['status', '--porcelain=v1', '-z']),
      git(this.repoRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
    ]);
    let config = '';
    try {
      config = fs.readFileSync(path.join(configPath.trim(), 'config'), 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw err;
      }
    }
    return `${head}\n${refs}\n${status}\n${config}`;
  }

  dispose(): void {
    this.emitter.dispose();
  }

  private async base(
    stack: StackResult
  ): Promise<{ base?: string; focusBase?: string; focusHead?: string; unavailable?: string }> {
    if (this.focus) {
      const { base, head } = this.focus;
      if (!base.sha) {
        return { unavailable: `Commit ${base.requested} from the focus link isn't in this repo.` };
      }
      if (!head) {
        return { base: base.sha, focusBase: base.sha };
      }
      if (!head.sha) {
        return { unavailable: `Commit ${head.requested} from the focus link isn't in this repo.` };
      }

      const headSha = await resolveRef(this.repoRoot, 'HEAD');
      const onFeatureBranch = stack.current !== undefined && !stack.current.onTrunk;
      if (head.sha === headSha && onFeatureBranch) {
        return { base: base.sha, focusBase: base.sha };
      }
      return { base: base.sha, focusBase: base.sha, focusHead: head.sha };
    }
    const current = stack.current;
    if (!current) {
      return {};
    }
    if (!this.checkpointMode) {
      return { base: current.diffBase };
    }
    const state = await getCheckpointState(this.repoRoot, current.diffBase);
    switch (state.kind) {
      case 'explicit':
        return { base: state.sha };
      case 'orphaned':
        return { unavailable: 'The checkpoint is no longer on this branch. Pick a new one in the Checkpoint view.' };
      default:
        return { base: current.diffBase };
    }
  }
}
