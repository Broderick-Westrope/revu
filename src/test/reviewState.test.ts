import * as assert from 'assert';
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ReviewState } from '../reviewState';

function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd }, (err, stdout) => {
      if (err) {
        reject(err);
      } else {
        resolve(stdout);
      }
    });
  });
}

const repos: string[] = [];

async function makeStack(): Promise<string> {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'revu-review-state-test-'));
  repos.push(repo);
  await git(repo, ['init', '-b', 'main']);
  await git(repo, ['config', 'user.email', 'test@example.com']);
  await git(repo, ['config', 'user.name', 'Test User']);
  await commitFile(repo, 'base.txt');
  await git(repo, ['checkout', '-q', '-b', 'a']);
  await commitFile(repo, 'a.txt');
  await git(repo, ['checkout', '-q', '-b', 'b']);
  return repo;
}

async function commitFile(repo: string, name: string): Promise<string> {
  fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
  fs.writeFileSync(path.join(repo, name), `${name}\n`);
  await git(repo, ['add', name]);
  await git(repo, ['commit', '-m', `add ${name}`]);
  return (await git(repo, ['rev-parse', 'HEAD'])).trim();
}

suiteTeardown(() => {
  for (const repo of repos) {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

suite('review state change check', () => {
  test('refreshIfChanged skips when git state is unchanged and refreshes after a commit', async () => {
    const repo = await makeStack();
    await commitFile(repo, 'first.txt');
    const state = new ReviewState(repo, async () => ({ prs: [] }));
    await state.refresh({ external: true });
    let fired = 0;
    state.onDidChange(() => fired++);

    assert.strictEqual(await state.refreshIfChanged(), false);
    await git(repo, ['config', 'branch.b.revuParent', 'main']);
    assert.strictEqual(await state.refreshIfChanged(), true);
    await commitFile(repo, 'second.txt');
    assert.strictEqual(await state.refreshIfChanged(), true);
    fs.writeFileSync(path.join(repo, 'agent-scratch.txt'), 'uncommitted\n');
    assert.strictEqual(await state.refreshIfChanged(), true);
    assert.strictEqual(fired, 3);
  });
});

suite('review state two-phase refresh', () => {
  test('git state is published before slow PR data arrives', async () => {
    const repo = await makeStack();
    await commitFile(repo, 'first.txt');
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const state = new ReviewState(repo, async () => {
      await gate;
      return { prs: [{ number: 9, url: 'u', state: 'OPEN', headRefName: 'b', baseRefName: 'a' }] };
    });
    const firstChange = new Promise<void>((resolve) => state.onDidChange(() => resolve()));

    const done = state.refresh({ external: true });
    await firstChange;

    assert.strictEqual(state.snapshot?.stack.current?.branch, 'b');
    const prNumber = (): number | undefined => state.snapshot?.stack.current?.pr?.number;
    assert.strictEqual(prNumber(), undefined);
    release();
    await done;
    assert.strictEqual(prNumber(), 9);
  });
});

suite('review state PR data', () => {
  test('a failed PR fetch keeps the last good PR list', async () => {
    const repo = await makeStack();
    await commitFile(repo, 'first.txt');
    let calls = 0;
    const state = new ReviewState(repo, async () => {
      calls++;
      return calls === 1
        ? { prs: [{ number: 4, url: 'u', state: 'OPEN', headRefName: 'b', baseRefName: 'a' }] }
        : { prs: [], prsFailed: true };
    });
    await state.refresh({ external: true });
    await state.refresh({ external: true });

    assert.strictEqual(state.snapshot?.stack.current?.pr?.number, 4);
  });
});

suite('review state gh stack data', () => {
  test('a failed gh stack read keeps the last good stack', async () => {
    const repo = await makeStack();
    await commitFile(repo, 'first.txt');
    const ghStack = {
      trunk: 'main',
      branches: [
        { name: 'a', base: '', isMerged: false, needsRebase: false },
        { name: 'b', base: '', isMerged: false, needsRebase: false },
      ],
    };
    let calls = 0;
    const state = new ReviewState(repo, async () => {
      calls++;
      return calls === 1 ? { prs: [], ghStack } : { prs: [], ghStackFailed: true };
    });
    await state.refresh({ external: true });
    await state.refresh({ external: true });

    assert.strictEqual(state.snapshot?.stack.current?.source, 'gh-stack');
  });
});

suite('review state overlapping fetches', () => {
  test('a slow fetch for a branch no longer checked out does not overwrite newer data', async () => {
    const repo = await makeStack();
    await commitFile(repo, 'first.txt');
    let releaseSlow: () => void = () => undefined;
    const slow = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    let calls = 0;
    const state = new ReviewState(repo, async () => {
      calls++;
      if (calls === 1) {
        await slow;
        return { prs: [{ number: 1, url: 'u1', state: 'OPEN', headRefName: 'b', baseRefName: 'a' }] };
      }
      return { prs: [{ number: 2, url: 'u2', state: 'OPEN', headRefName: 'a', baseRefName: 'main' }] };
    });
    const first = state.refresh({ external: true });
    await new Promise((resolve) => setTimeout(resolve, 300));
    await git(repo, ['checkout', '-q', 'a']);
    await state.refresh({ external: true });
    releaseSlow();
    await first;

    assert.strictEqual(state.snapshot?.stack.current?.branch, 'a');
    assert.strictEqual(state.snapshot?.stack.current?.pr?.number, 2);
  });
});

async function makeTrunk(): Promise<{ repo: string; first: string }> {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'revu-review-state-test-'));
  repos.push(repo);
  await git(repo, ['init', '-b', 'main']);
  await git(repo, ['config', 'user.email', 'test@example.com']);
  await git(repo, ['config', 'user.name', 'Test User']);
  await commitFile(repo, 'base.txt');
  const first = await commitFile(repo, 'first.txt');
  await commitFile(repo, 'second.txt');
  await commitFile(repo, 'third.txt');
  return { repo, first };
}

async function filePaths(state: ReviewState): Promise<string[]> {
  const snapshot = state.snapshot;
  assert.ok(snapshot);
  const files = await state.files(snapshot);
  return files.map((file) => file.path).sort();
}

suite('review state focus base', () => {
  test('on the trunk lists the files changed since the focus base', async () => {
    const { repo, first } = await makeTrunk();
    fs.writeFileSync(path.join(repo, 'scratch.txt'), 'uncommitted\n');
    const state = new ReviewState(repo, async () => ({ prs: [] }));
    await state.refresh();

    await state.setFocus({ base: first.slice(0, 7) });

    assert.strictEqual(state.snapshot?.stack.current?.onTrunk, true);
    assert.strictEqual(state.snapshot?.base, first);
    assert.strictEqual(state.snapshot?.focusBase, first);
    assert.deepStrictEqual(await filePaths(state), ['scratch.txt', 'second.txt', 'third.txt']);
  });

  test('a focus base that is not in the repo says so', async () => {
    const { repo } = await makeTrunk();
    const state = new ReviewState(repo, async () => ({ prs: [] }));

    await state.setFocus({ base: 'deadbeef' });

    assert.strictEqual(state.snapshot?.base, undefined);
    assert.strictEqual(
      state.snapshot?.unavailable,
      "Commit deadbeef from the focus link isn't in this repo."
    );
  });

  test('toggling checkpoint mode clears the focus base', async () => {
    const { repo, first } = await makeTrunk();
    const state = new ReviewState(repo, async () => ({ prs: [] }));
    await state.setFocus({ base: first });

    await state.setCheckpointMode(true);

    assert.strictEqual(state.snapshot?.focusBase, undefined);
    assert.notStrictEqual(state.snapshot?.base, first);
  });

  test('a focus without a base clears an earlier one', async () => {
    const { repo, first } = await makeTrunk();
    const state = new ReviewState(repo, async () => ({ prs: [] }));
    await state.setFocus({ base: first });

    await state.setFocus({});

    assert.strictEqual(state.snapshot?.focusBase, undefined);
  });

  test('checking out another branch clears the focus base and head', async () => {
    const { repo, first } = await makeTrunk();
    const head = (await git(repo, ['rev-parse', 'HEAD~1'])).trim();
    const state = new ReviewState(repo, async () => ({ prs: [] }));
    await state.setFocus({ base: first, head });

    await git(repo, ['checkout', '-q', '-b', 'feat']);
    await state.refresh();
    await git(repo, ['checkout', '-q', 'main']);
    await state.refresh();

    assert.strictEqual(state.snapshot?.focusBase, undefined);
    assert.strictEqual(state.snapshot?.focusHead, undefined);
  });

  test('a checkpoint toggle made while a focus link resolves wins', async () => {
    const { repo, first } = await makeTrunk();
    const head = (await git(repo, ['rev-parse', 'HEAD~1'])).trim();
    const state = new ReviewState(repo, async () => ({ prs: [] }));

    const focusing = state.setFocus({ base: first, head });
    const toggling = state.setCheckpointMode(true);
    await Promise.all([focusing, toggling]);

    assert.strictEqual(state.snapshot?.checkpointMode, true);
    assert.strictEqual(state.snapshot?.focusBase, undefined);
    assert.strictEqual(state.snapshot?.focusHead, undefined);
  });

  test('a newer focus link wins over an older one still resolving', async () => {
    const { repo, first } = await makeTrunk();
    const head = (await git(repo, ['rev-parse', 'HEAD~1'])).trim();
    const newer = (await git(repo, ['rev-parse', 'HEAD~2'])).trim();
    const state = new ReviewState(repo, async () => ({ prs: [] }));

    const older = state.setFocus({ base: first, head });
    const latest = state.setFocus({ base: newer });
    await Promise.all([older, latest]);

    assert.strictEqual(state.snapshot?.focusBase, newer);
    assert.strictEqual(state.snapshot?.focusHead, undefined);
  });

  test('a focus link with a mode applies the mode and keeps its focus base in one refresh', async () => {
    const { repo, first } = await makeTrunk();
    const state = new ReviewState(repo, async () => ({ prs: [] }));
    await state.refresh();
    let fired = 0;
    state.onDidChange(() => fired++);

    await state.setFocus({ base: first, checkpointMode: true });

    assert.strictEqual(state.snapshot?.checkpointMode, true);
    assert.strictEqual(state.snapshot?.focusBase, first);
    assert.strictEqual(fired, 1);
  });

  test('a focus link with a mode and no base applies the mode and clears the focus', async () => {
    const { repo, first } = await makeTrunk();
    const state = new ReviewState(repo, async () => ({ prs: [] }));
    await state.setFocus({ base: first });

    await state.setFocus({ checkpointMode: true });

    assert.strictEqual(state.snapshot?.checkpointMode, true);
    assert.strictEqual(state.snapshot?.focusBase, undefined);
  });

  test('a focus base writes no refs', async () => {
    const { repo, first } = await makeTrunk();
    const state = new ReviewState(repo, async () => ({ prs: [] }));

    await state.setFocus({ base: first });
    await state.setCheckpointMode(true);
    await state.setFocus({ base: first });

    assert.strictEqual(await git(repo, ['for-each-ref', 'refs/revu']), '');
  });
});

suite('review state focus head', () => {
  async function makeSharedTrunk(): Promise<{ repo: string; a: string; b: string; c: string }> {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'revu-review-state-test-'));
    repos.push(repo);
    await git(repo, ['init', '-b', 'main']);
    await git(repo, ['config', 'user.email', 'test@example.com']);
    await git(repo, ['config', 'user.name', 'Test User']);
    const a = await commitFile(repo, 'a.txt');
    const b = await commitFile(repo, 'lead.txt');
    const c = await commitFile(repo, 'other.txt');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'uncommitted\n');
    return { repo, a, b, c };
  }

  test('a head that is not HEAD lists only the files changed between base and head', async () => {
    const { repo, a, b } = await makeSharedTrunk();
    const state = new ReviewState(repo, async () => ({ prs: [] }));

    await state.setFocus({ base: a, head: b.slice(0, 7) });

    assert.strictEqual(state.snapshot?.focusBase, a);
    assert.strictEqual(state.snapshot?.focusHead, b);
    assert.deepStrictEqual(await filePaths(state), ['lead.txt']);
  });

  test('a head at HEAD on the trunk lists only committed changes, never the shared working tree', async () => {
    const { repo, a, c } = await makeSharedTrunk();
    const state = new ReviewState(repo, async () => ({ prs: [] }));

    await state.setFocus({ base: a, head: c });

    assert.strictEqual(state.snapshot?.focusHead, c);
    assert.deepStrictEqual(await filePaths(state), ['lead.txt', 'other.txt']);
  });

  test('a head at HEAD on a feature branch lists everything since base including uncommitted work', async () => {
    const { repo, a } = await makeSharedTrunk();
    await git(repo, ['checkout', '-q', '-b', 'feat']);
    const d = await commitFile(repo, 'feat.txt');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'uncommitted\n');
    const state = new ReviewState(repo, async () => ({ prs: [] }));

    await state.setFocus({ base: a, head: d });

    assert.strictEqual(state.snapshot?.focusHead, undefined);
    assert.deepStrictEqual(await filePaths(state), ['a.txt', 'feat.txt', 'lead.txt', 'other.txt']);
  });

  test('a head that is not in the repo says so', async () => {
    const { repo, a } = await makeSharedTrunk();
    const state = new ReviewState(repo, async () => ({ prs: [] }));

    await state.setFocus({ base: a, head: 'deadbeef' });

    assert.strictEqual(state.snapshot?.base, undefined);
    assert.strictEqual(
      state.snapshot?.unavailable,
      "Commit deadbeef from the focus link isn't in this repo."
    );
  });
});
