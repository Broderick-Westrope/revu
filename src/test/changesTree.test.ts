import * as assert from 'assert';
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { markSafe } from '../checkpoint';
import { ChangesNode, ChangesTreeProvider } from '../changesTree';
import * as vscode from 'vscode';
import { changeDecorations } from '../changeDecorations';
import { openChangedFile, openChangedFileSource, showDiff } from '../commands/openDiff';
import { GitUriQuery } from '../gitContentProvider';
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
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'revu-changes-tree-test-'));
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

interface Captured {
  message?: string;
  description?: string;
}

async function setup(repo: string): Promise<{ provider: ChangesTreeProvider; state: ReviewState; captured: Captured }> {
  const state = new ReviewState(repo, async () => ({ prs: [] }));
  await state.refresh({ external: true });
  const captured: Captured = {};
  const provider = new ChangesTreeProvider(
    state,
    (message) => {
      captured.message = message;
    },
    (description) => {
      captured.description = description;
    }
  );
  return { provider, state, captured };
}

async function filePaths(provider: ChangesTreeProvider, nodes?: ChangesNode[]): Promise<string[]> {
  const result: string[] = [];
  for (const node of nodes ?? (await provider.getChildren())) {
    if (node.kind === 'file') {
      result.push(node.file.path);
    } else {
      result.push(...(await filePaths(provider, await provider.getChildren(node))));
    }
  }
  return result.sort();
}

suite('changes tree provider', () => {
  suiteTeardown(() => {
    for (const repo of repos) {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test('lists only the branch changes against its parent, grouped by folder', async () => {
    const repo = await makeStack();
    await commitFile(repo, 'src/b.ts');
    fs.writeFileSync(path.join(repo, 'untracked.txt'), 'new\n');
    const { provider, captured } = await setup(repo);

    const roots = await provider.getChildren();

    assert.deepStrictEqual(
      roots.map((n) => (n.kind === 'folder' ? `${n.name}/` : n.file.path)),
      ['src/', 'untracked.txt']
    );
    assert.deepStrictEqual(await filePaths(provider), ['src/b.ts', 'untracked.txt']);
    assert.strictEqual(captured.description, 'vs a (inferred)');
    const untracked = roots.find((n) => n.kind === 'file');
    assert.ok(untracked);
    assert.strictEqual(provider.getTreeItem(untracked).description, 'untracked');
  });

  test('offers Open File only for files that open as a diff', async () => {
    const repo = await makeStack();
    await commitFile(repo, 'added.txt');
    fs.writeFileSync(path.join(repo, 'base.txt'), 'changed\n');
    await git(repo, ['commit', '-qam', 'change base.txt']);
    await git(repo, ['rm', '-q', 'a.txt']);
    await git(repo, ['commit', '-m', 'remove a.txt']);
    const { provider } = await setup(repo);

    const items = new Map<string, vscode.TreeItem>();
    for (const node of await provider.getChildren()) {
      if (node.kind === 'file') {
        items.set(node.file.path, provider.getTreeItem(node));
      }
    }

    assert.strictEqual(items.get('added.txt')?.contextValue, 'revu.newChangesFile');
    assert.strictEqual(items.get('base.txt')?.contextValue, 'revu.changesFile');
    assert.strictEqual(items.get('a.txt')?.description, 'deleted');
    assert.strictEqual(items.get('a.txt')?.contextValue, 'revu.deletedChangesFile');
  });

  test('checkpoint mode lists only files changed after the checkpoint', async () => {
    const repo = await makeStack();
    const first = await commitFile(repo, 'first.txt');
    await commitFile(repo, 'second.txt');
    await markSafe(repo, 'b', first);
    const { provider, state, captured } = await setup(repo);

    assert.deepStrictEqual(await filePaths(provider), ['first.txt', 'second.txt']);
    await state.setCheckpointMode(true);
    await state.refresh({ external: true });

    assert.deepStrictEqual(await filePaths(provider), ['second.txt']);
    assert.strictEqual(captured.description, 'vs a (inferred) · since checkpoint');
  });

  test('checkpoint mode with nothing since the checkpoint says so', async () => {
    const repo = await makeStack();
    const first = await commitFile(repo, 'first.txt');
    await markSafe(repo, 'b', first);
    const { provider, state, captured } = await setup(repo);
    await state.setCheckpointMode(true);
    await state.refresh();

    assert.deepStrictEqual(await provider.getChildren(), []);
    assert.strictEqual(captured.message, 'No changes since the checkpoint.');
  });

  test('checkpoint mode without a checkpoint lists the same files', async () => {
    const repo = await makeStack();
    await commitFile(repo, 'first.txt');
    const { provider, state } = await setup(repo);
    await state.setCheckpointMode(true);
    await state.refresh({ external: true });

    assert.deepStrictEqual(await filePaths(provider), ['first.txt']);
  });

  test('a branch with nothing to review says so', async () => {
    const repo = await makeStack();
    const { provider, captured } = await setup(repo);

    assert.deepStrictEqual(await provider.getChildren(), []);
    assert.strictEqual(captured.message, 'No changes against a.');
  });

  test('on the trunk branch the view says so', async () => {
    const repo = await makeStack();
    await git(repo, ['checkout', '-q', 'main']);
    const { provider, captured } = await setup(repo);

    await provider.getChildren();

    assert.strictEqual(captured.description, 'on main');
  });

  test('a focus base on the trunk lists and names the changes since that commit', async () => {
    const repo = await makeStack();
    await git(repo, ['checkout', '-q', 'main']);
    const first = await commitFile(repo, 'first.txt');
    await commitFile(repo, 'second.txt');
    const { provider, state, captured } = await setup(repo);

    await state.setFocus({ base: first });

    assert.deepStrictEqual(await filePaths(provider), ['second.txt']);
    assert.strictEqual(captured.description, `on main · since ${first.slice(0, 7)}`);
  });

  test('a focus base with nothing since it says so', async () => {
    const repo = await makeStack();
    await git(repo, ['checkout', '-q', 'main']);
    const first = await commitFile(repo, 'first.txt');
    const { provider, state, captured } = await setup(repo);

    await state.setFocus({ base: first });

    assert.deepStrictEqual(await provider.getChildren(), []);
    assert.strictEqual(captured.message, `No changes since ${first.slice(0, 7)}.`);
  });

  test('a focus base on a detached HEAD still lists and names the changes since that commit', async () => {
    const repo = await makeStack();
    await git(repo, ['checkout', '-q', 'main']);
    const first = await commitFile(repo, 'first.txt');
    await commitFile(repo, 'second.txt');
    await git(repo, ['checkout', '-q', '--detach']);
    const { provider, state, captured } = await setup(repo);

    await state.setFocus({ base: first });

    assert.deepStrictEqual(await filePaths(provider), ['second.txt']);
    assert.strictEqual(captured.description, `since ${first.slice(0, 7)}`);
  });

  test('a focus base that is not in the repo says so on a detached HEAD', async () => {
    const repo = await makeStack();
    await git(repo, ['checkout', '-q', '--detach']);
    const { provider, state, captured } = await setup(repo);
    const missing = 'f'.repeat(40);

    await state.setFocus({ base: missing });

    assert.deepStrictEqual(await provider.getChildren(), []);
    assert.strictEqual(captured.message, `Commit ${missing} from the focus link isn't in this repo.`);
  });

  test('a focus head that is not HEAD names the base and head commits', async () => {
    const repo = await makeStack();
    await git(repo, ['checkout', '-q', 'main']);
    const first = await commitFile(repo, 'first.txt');
    const head = await commitFile(repo, 'lead.txt');
    await commitFile(repo, 'other.txt');
    const { state, provider, captured } = await setup(repo);

    await state.setFocus({ base: first, head });
    await provider.getChildren();

    assert.strictEqual(
      captured.description,
      `on main · ${first.slice(0, 7)}..${head.slice(0, 7)}`
    );
  });

  test('a focus head with nothing since the base says so', async () => {
    const repo = await makeStack();
    await git(repo, ['checkout', '-q', 'main']);
    const first = await commitFile(repo, 'first.txt');
    await commitFile(repo, 'other.txt');
    const { provider, state, captured } = await setup(repo);

    await state.setFocus({ base: first, head: first });

    assert.deepStrictEqual(await provider.getChildren(), []);
    assert.strictEqual(
      captured.message,
      `No changes between ${first.slice(0, 7)} and ${first.slice(0, 7)}.`
    );
  });

  test('a conflicted file row shows conflict as its description', async () => {
    const repo = await makeStack();
    await git(repo, ['config', 'rerere.enabled', 'false']);
    fs.writeFileSync(path.join(repo, 'a.txt'), 'b side\n');
    await git(repo, ['commit', '-am', 'b edits a.txt']);
    await git(repo, ['checkout', '-q', 'a']);
    fs.writeFileSync(path.join(repo, 'a.txt'), 'a side\n');
    await git(repo, ['commit', '-am', 'a edits a.txt']);
    await git(repo, ['checkout', '-q', 'b']);
    await assert.rejects(git(repo, ['merge', '--no-edit', 'a']));
    const { provider } = await setup(repo);

    const file = (await provider.getChildren()).find(
      (n) => n.kind === 'file' && n.file.path === 'a.txt'
    );

    assert.ok(file);
    assert.strictEqual(provider.getTreeItem(file).description, 'conflict');
  });

  test('opening a conflicted file diffs it against the base like a modification', async () => {
    const repo = await makeStack();
    await git(repo, ['config', 'rerere.enabled', 'false']);
    fs.writeFileSync(path.join(repo, 'a.txt'), 'b side\n');
    await git(repo, ['commit', '-am', 'b edits a.txt']);
    await git(repo, ['checkout', '-q', 'a']);
    fs.writeFileSync(path.join(repo, 'a.txt'), 'a side\n');
    await git(repo, ['commit', '-am', 'a edits a.txt']);
    await git(repo, ['checkout', '-q', 'b']);
    await assert.rejects(git(repo, ['merge', '--no-edit', 'a']));
    const base = (await git(repo, ['merge-base', 'HEAD', 'MERGE_HEAD'])).trim();

    await showDiff({ path: 'a.txt', status: 'X' }, { repoRoot: repo, baseRef: base });

    const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    assert.ok(input instanceof vscode.TabInputTextDiff);
    assert.strictEqual(input.modified.fsPath, path.join(repo, 'a.txt'));
    assert.strictEqual((JSON.parse(input.original.query) as GitUriQuery).ref, base);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });
});

suite('opening changed files', () => {
  teardown(() => vscode.commands.executeCommand('workbench.action.closeAllEditors'));

  test('an added file opens as the file itself with an A badge', async () => {
    const repo = await makeStack();
    await commitFile(repo, 'added.txt');
    const base = (await git(repo, ['rev-parse', 'a'])).trim();
    const added = { path: 'added.txt', status: 'A' as const };

    await openChangedFile(added, { repoRoot: repo, baseRef: base });

    const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    assert.ok(input instanceof vscode.TabInputText);
    assert.strictEqual(input.uri.fsPath, path.join(repo, 'added.txt'));
    const decoration = changeDecorations([added], repo, base).get(input.uri.toString());
    assert.strictEqual(decoration?.badge, 'A');
  });

  test('a deleted file opens read-only as it was on the parent with a D badge', async () => {
    const repo = await makeStack();
    await git(repo, ['rm', '-q', 'a.txt']);
    await git(repo, ['commit', '-m', 'remove a.txt']);
    const base = (await git(repo, ['rev-parse', 'a'])).trim();
    const deleted = { path: 'a.txt', status: 'D' as const };

    await openChangedFile(deleted, { repoRoot: repo, baseRef: base });

    const editor = vscode.window.activeTextEditor;
    assert.ok(editor);
    assert.strictEqual(editor.document.getText(), 'a.txt\n');
    assert.strictEqual((JSON.parse(editor.document.uri.query) as GitUriQuery).ref, base);
    const decoration = changeDecorations([deleted], repo, base).get(editor.document.uri.toString());
    assert.strictEqual(decoration?.badge, 'D');
  });

  test('a modified file still opens as a diff', async () => {
    const repo = await makeStack();
    fs.writeFileSync(path.join(repo, 'a.txt'), 'changed\n');
    await git(repo, ['commit', '-qam', 'change a.txt']);
    const base = (await git(repo, ['rev-parse', 'a'])).trim();

    await openChangedFile({ path: 'a.txt', status: 'M' }, { repoRoot: repo, baseRef: base });

    assert.ok(vscode.window.tabGroups.activeTabGroup.activeTab?.input instanceof vscode.TabInputTextDiff);
  });

  test('with a head ref a modified file diffs against the head version, not the working tree', async () => {
    const repo = await makeStack();
    const base = (await git(repo, ['rev-parse', 'HEAD'])).trim();
    fs.writeFileSync(path.join(repo, 'a.txt'), 'at head\n');
    await git(repo, ['commit', '-qam', 'change a.txt']);
    const head = (await git(repo, ['rev-parse', 'HEAD'])).trim();
    fs.writeFileSync(path.join(repo, 'a.txt'), 'later\n');

    await openChangedFile({ path: 'a.txt', status: 'M' }, { repoRoot: repo, baseRef: base, headRef: head });

    const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    assert.ok(input instanceof vscode.TabInputTextDiff);
    assert.strictEqual((JSON.parse(input.original.query) as GitUriQuery).ref, base);
    assert.strictEqual((JSON.parse(input.modified.query) as GitUriQuery).ref, head);
    const modified = await vscode.workspace.openTextDocument(input.modified);
    assert.strictEqual(modified.getText(), 'at head\n');
  });

  test('with a head ref at HEAD a clean modified file diffs against the working file, so it takes comments', async () => {
    const repo = await makeStack();
    const base = (await git(repo, ['rev-parse', 'HEAD'])).trim();
    fs.writeFileSync(path.join(repo, 'a.txt'), 'at head\n');
    await git(repo, ['commit', '-qam', 'change a.txt']);
    const head = (await git(repo, ['rev-parse', 'HEAD'])).trim();

    await openChangedFile({ path: 'a.txt', status: 'M' }, { repoRoot: repo, baseRef: base, headRef: head });

    const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    assert.ok(input instanceof vscode.TabInputTextDiff);
    assert.strictEqual(input.modified.scheme, 'file');
    assert.strictEqual(input.modified.fsPath, vscode.Uri.file(path.join(repo, 'a.txt')).fsPath);
  });

  test('with a head ref an added file opens as it was at head with an A badge', async () => {
    const repo = await makeStack();
    const base = (await git(repo, ['rev-parse', 'HEAD'])).trim();
    const head = await commitFile(repo, 'added.txt');
    await git(repo, ['rm', '-q', 'added.txt']);
    const added = { path: 'added.txt', status: 'A' as const };

    await openChangedFile(added, { repoRoot: repo, baseRef: base, headRef: head });

    const editor = vscode.window.activeTextEditor;
    assert.ok(editor);
    assert.strictEqual(editor.document.getText(), 'added.txt\n');
    assert.strictEqual((JSON.parse(editor.document.uri.query) as GitUriQuery).ref, head);
    const decorations = changeDecorations([added], repo, base, head);
    assert.strictEqual(decorations.get(editor.document.uri.toString())?.badge, 'A');
    const row = vscode.Uri.file(path.join(repo, 'added.txt'));
    assert.strictEqual(decorations.get(row.toString())?.badge, 'A');
  });

  test('with a head ref at HEAD a clean added file opens as the working file, so it takes comments', async () => {
    const repo = await makeStack();
    const base = (await git(repo, ['rev-parse', 'HEAD'])).trim();
    const head = await commitFile(repo, 'added.txt');
    const added = { path: 'added.txt', status: 'A' as const };

    await openChangedFile(added, { repoRoot: repo, baseRef: base, headRef: head });

    const editor = vscode.window.activeTextEditor;
    assert.ok(editor);
    assert.strictEqual(editor.document.uri.scheme, 'file');
    assert.strictEqual(editor.document.uri.fsPath, vscode.Uri.file(path.join(repo, 'added.txt')).fsPath);
    const decoration = changeDecorations([added], repo, base, head).get(editor.document.uri.toString());
    assert.strictEqual(decoration?.badge, 'A');
  });

  test('Open File opens the working file without a head ref', async () => {
    const repo = await makeStack();
    fs.writeFileSync(path.join(repo, 'a.txt'), 'changed\n');

    await openChangedFileSource({ path: 'a.txt', status: 'M' }, { repoRoot: repo, baseRef: 'a' });

    const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    assert.ok(input instanceof vscode.TabInputText);
    assert.strictEqual(input.uri.scheme, 'file');
    assert.strictEqual(input.uri.fsPath, vscode.Uri.file(path.join(repo, 'a.txt')).fsPath);
  });

  test('Open File with a head ref opens the head version, like the diff', async () => {
    const repo = await makeStack();
    const base = (await git(repo, ['rev-parse', 'HEAD'])).trim();
    fs.writeFileSync(path.join(repo, 'a.txt'), 'at head\n');
    await git(repo, ['commit', '-qam', 'change a.txt']);
    const head = (await git(repo, ['rev-parse', 'HEAD'])).trim();
    fs.writeFileSync(path.join(repo, 'a.txt'), 'later\n');
    await git(repo, ['commit', '-qam', 'change a.txt again']);

    await openChangedFileSource({ path: 'a.txt', status: 'M' }, { repoRoot: repo, baseRef: base, headRef: head });

    const editor = vscode.window.activeTextEditor;
    assert.ok(editor);
    assert.strictEqual(editor.document.getText(), 'at head\n');
    assert.strictEqual((JSON.parse(editor.document.uri.query) as GitUriQuery).ref, head);
  });

  test('a focus head reaches the file nodes of the Changes view', async () => {
    const repo = await makeStack();
    await git(repo, ['checkout', '-q', 'main']);
    const base = (await git(repo, ['rev-parse', 'HEAD'])).trim();
    const head = await commitFile(repo, 'lead.txt');
    await commitFile(repo, 'other.txt');
    const { provider, state } = await setup(repo);

    await state.setFocus({ base, head });

    const [node] = await provider.getChildren();
    assert.strictEqual(node.kind, 'file');
    assert.strictEqual(node.kind === 'file' ? node.headRef : undefined, head);
  });
});

suite('changes tree errors', () => {
  test('a failed refresh reports the error in the Changes view instead of going stale', async () => {
    const repo = await makeStack();
    await commitFile(repo, 'first.txt');
    await git(repo, ['checkout', '-q', '--orphan', 'unrelated']);
    await commitFile(repo, 'other.txt');
    const { provider, state, captured } = await setup(repo);

    assert.ok(state.error);
    assert.strictEqual(state.branch, 'unrelated');
    assert.deepStrictEqual(await provider.getChildren(), []);
    assert.ok(captured.message?.startsWith('Could not read this branch:'));
  });
});
