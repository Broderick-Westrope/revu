import * as vscode from 'vscode';
import { LocalComment } from './model';

const LEGACY_KEY = 'revu.comments';
const BRANCH_KEY_PREFIX = 'revu.comments.branch:';

export class CommentStore {
  private readonly emitter = new vscode.EventEmitter<void>();
  private branch: string | undefined;

  readonly onDidChange: vscode.Event<void> = this.emitter.event;

  constructor(private readonly memento: vscode.Memento) {}

  async setBranch(branch: string | undefined): Promise<void> {
    if (branch === this.branch) {
      return;
    }
    this.branch = branch;
    await this.migrateLegacy();
    this.emitter.fire();
  }

  get currentBranch(): string | undefined {
    return this.branch;
  }

  all(): LocalComment[] {
    const key = this.key();
    return key ? this.memento.get<LocalComment[]>(key, []) : [];
  }

  async add(comment: LocalComment): Promise<void> {
    const key = this.key();
    if (!key) {
      throw new Error('Revu: local comments need a checked-out branch.');
    }
    await this.memento.update(key, [...this.all(), comment]);
    this.emitter.fire();
  }

  async update(id: string, text: string): Promise<void> {
    await this.write(this.all().map((c) => (c.id === id ? { ...c, text } : c)));
  }

  // markSent stamps the given comments of branch, which may no longer be
  // the current one.
  async markSent(branch: string, ids: string[], at: string): Promise<void> {
    const key = `${BRANCH_KEY_PREFIX}${branch}`;
    const sent = new Set(ids);
    const comments = this.memento.get<LocalComment[]>(key, []);
    await this.memento.update(
      key,
      comments.map((c) => (sent.has(c.id) ? { ...c, sentAt: at } : c))
    );
    this.emitter.fire();
  }

  async remove(id: string): Promise<void> {
    await this.write(this.all().filter((c) => c.id !== id));
  }

  async clear(): Promise<void> {
    await this.write([]);
  }

  private async write(comments: LocalComment[]): Promise<void> {
    const key = this.key();
    if (!key) {
      return;
    }
    await this.memento.update(key, comments);
    this.emitter.fire();
  }

  private async migrateLegacy(): Promise<void> {
    const key = this.key();
    const legacy = this.memento.get<LocalComment[]>(LEGACY_KEY, []);
    if (!key || legacy.length === 0) {
      return;
    }
    await this.memento.update(key, [...this.all(), ...legacy]);
    await this.memento.update(LEGACY_KEY, undefined);
  }

  private key(): string | undefined {
    return this.branch === undefined ? undefined : `${BRANCH_KEY_PREFIX}${this.branch}`;
  }
}
