import * as assert from 'assert';
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { listRepoChoices } from '../commands/openRepo';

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

    const choices = await listRepoChoices([dev]);

    const found: string[] = [];
    for (const choice of choices) {
      found.push(`${choice.name} ${choice.branch} ${choice.worktree} ${choice.path}`);
    }
    found.sort();
    assert.deepStrictEqual(found, [
      `orders feat/x true ${worktree}`,
      `orders main false ${repo}`,
    ]);
  });
});
