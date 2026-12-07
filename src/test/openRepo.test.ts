import * as assert from 'assert';
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  RepoChoice,
  activeAgo,
  expandFolders,
  listRepoChoices,
  rankRepoChoices,
  recentFolderPaths,
} from '../commands/openRepo';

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

async function makeRepo(dir: string): Promise<void> {
  fs.mkdirSync(dir, { recursive: true });
  await git(dir, ['init', '-b', 'main']);
  await git(dir, ['config', 'user.email', 'test@example.com']);
  await git(dir, ['config', 'user.name', 'Test User']);
  await git(dir, ['commit', '--allow-empty', '-m', 'first']);
}

suite('open repo', () => {
  const dirs: string[] = [];

  function tempDir(): string {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'revu-open-repo-')));
    dirs.push(dir);
    return dir;
  }

  suiteTeardown(() => {
    for (const dir of dirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('finds repos up to three levels down, including repos inside repos', async () => {
    const dev = tempDir();
    await makeRepo(dev);
    await makeRepo(path.join(dev, 'tool'));
    await makeRepo(path.join(dev, 'services', 'orders'));
    await makeRepo(path.join(dev, 'group', 'project', 'app'));
    await makeRepo(path.join(dev, 'tool', 'node_modules', 'dep'));
    await makeRepo(path.join(dev, '.cache', 'hidden'));
    await makeRepo(path.join(dev, 'a', 'b', 'c', 'too-deep'));

    const choices = await listRepoChoices([dev]);

    const names: string[] = [];
    for (const choice of choices) {
      names.push(choice.name);
    }
    names.sort();
    const expected = [path.basename(dev), 'group/project/app', 'services/orders', 'tool'];
    expected.sort();
    assert.deepStrictEqual(names, expected);
  });

  test('lists linked worktrees under their repo with their branch', async () => {
    const dev = tempDir();
    const elsewhere = tempDir();
    const repo = path.join(dev, 'orders');
    await makeRepo(repo);
    const worktree = path.join(elsewhere, 'feat-x');
    await git(repo, ['worktree', 'add', '-b', 'feat/x', worktree]);
    const insideWorktree = path.join(dev, 'orders-wt');
    await git(repo, ['worktree', 'add', '-b', 'feat/y', insideWorktree]);

    const choices = await listRepoChoices([dev]);

    const found: string[] = [];
    for (const choice of choices) {
      found.push(`${choice.name} ${choice.branch} ${choice.worktree} ${choice.path}`);
    }
    found.sort();
    assert.deepStrictEqual(found, [
      `orders feat/x true ${worktree}`,
      `orders feat/y true ${insideWorktree}`,
      `orders main false ${repo}`,
    ]);
  });

  test('dates each checkout by its last HEAD reflog write', async () => {
    const dev = tempDir();
    const repo = path.join(dev, 'orders');
    await makeRepo(repo);
    const worktree = path.join(tempDir(), 'feat-x');
    await git(repo, ['worktree', 'add', '-b', 'feat/x', worktree]);
    const repoTime = new Date('2026-03-01T00:00:00Z');
    const worktreeTime = new Date('2026-04-01T00:00:00Z');
    fs.utimesSync(path.join(repo, '.git', 'logs', 'HEAD'), repoTime, repoTime);
    const worktreeLog = path.join(repo, '.git', 'worktrees', 'feat-x', 'logs', 'HEAD');
    fs.utimesSync(worktreeLog, worktreeTime, worktreeTime);

    const choices = await listRepoChoices([dev]);

    const byPath = new Map<string, number>();
    for (const choice of choices) {
      byPath.set(choice.path, choice.lastActive);
    }
    assert.strictEqual(byPath.get(repo), repoTime.getTime());
    assert.strictEqual(byPath.get(worktree), worktreeTime.getTime());
  });

  test('ranks this window first, then recently opened, then most recently active', () => {
    const choice = (name: string, lastActive: number): RepoChoice => ({
      name,
      path: `/dev/${name}`,
      branch: 'main',
      worktree: false,
      lastActive,
    });
    const choices = [
      choice('stale', 1),
      choice('busy', 50),
      choice('opened-second', 2),
      choice('current', 3),
      choice('opened-first', 4),
      choice('busier', 60),
    ];

    const recent = ['/dev/opened-first', '/elsewhere', '/dev/opened-second'];
    const ranked = rankRepoChoices(choices, recent, '/dev/current');

    const names: string[] = [];
    for (const rankedChoice of ranked) {
      names.push(rankedChoice.name);
    }
    assert.deepStrictEqual(names, [
      'current',
      'opened-first',
      'opened-second',
      'busier',
      'busy',
      'stale',
    ]);
  });

  test('reads folders from the recently opened list, newest first', async () => {
    const older = tempDir();
    const newer = tempDir();
    await vscode.commands.executeCommand('_workbench.addToRecentlyOpened', {
      uri: vscode.Uri.file(older),
      type: 'folder',
    });
    await vscode.commands.executeCommand('_workbench.addToRecentlyOpened', {
      uri: vscode.Uri.file(newer),
      type: 'folder',
    });

    const recent = await recentFolderPaths();

    assert.deepStrictEqual(recent.slice(0, 2), [newer, older]);
  });

  test('expands ~ to the home folder, resolves symlinks and skips blank entries', () => {
    const real = tempDir();
    const link = path.join(tempDir(), 'link');
    fs.symlinkSync(real, link);

    const folders = expandFolders(['~', '', '  ', '~/revu-no-such-folder', link]);

    const home = fs.realpathSync(os.homedir());
    assert.deepStrictEqual(folders, [home, path.join(home, 'revu-no-such-folder'), real]);
  });

  test('describes activity in minutes, hours, then days, and never in the future', () => {
    const now = Date.parse('2026-06-10T12:00:00Z');
    const minute = 60 * 1000;

    assert.strictEqual(activeAgo(0, now), undefined);
    assert.strictEqual(activeAgo(now + 5 * minute, now), 'active this minute');
    assert.strictEqual(activeAgo(now - 5 * minute, now), 'active 5 minutes ago');
    assert.strictEqual(activeAgo(now - 3 * 60 * minute, now), 'active 3 hours ago');
    assert.strictEqual(activeAgo(now - 3 * 24 * 60 * minute, now), 'active 3 days ago');
  });
});
