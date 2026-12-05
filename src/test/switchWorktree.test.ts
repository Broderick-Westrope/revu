import * as assert from 'assert';
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { BranchActivity, branchActivity, worktreeChoices } from '../commands/switchWorktree';

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, env: { ...process.env, ...env } }, (err, stdout) => {
      if (err) {
        reject(err);
      } else {
        resolve(stdout);
      }
    });
  });
}

function activity(subject: string): BranchActivity {
  return { relativeDate: '1 day ago', subject };
}

suite('switch worktree', () => {
  const dirs: string[] = [];

  suiteTeardown(() => {
    for (const dir of dirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('lists the current worktree first, then the most recently committed', () => {
    const byBranch = new Map([
      ['main', '/repo'],
      ['feat/old', '/wt/old'],
      ['feat/new', '/wt/new'],
      ['feat/unknown', '/wt/unknown'],
    ]);
    const recent = new Map([
      ['feat/new', activity('new work')],
      ['feat/old', activity('old work')],
      ['main', activity('trunk')],
    ]);
    const choices = worktreeChoices(byBranch, recent, '/wt/old');
    assert.deepStrictEqual(
      choices.map((choice) => [choice.branch, choice.current]),
      [
        ['feat/old', true],
        ['feat/new', false],
        ['main', false],
        ['feat/unknown', false],
      ]
    );
    assert.strictEqual(choices[1].activity?.subject, 'new work');
  });

  test('reads branch activity newest first, keeping tabs in subjects', async () => {
    const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'revu-switch-')));
    dirs.push(repo);
    await git(repo, ['init', '-b', 'main']);
    await git(repo, ['config', 'user.email', 'test@example.com']);
    await git(repo, ['config', 'user.name', 'Test User']);
    const at = (date: string) => ({ GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
    await git(repo, ['commit', '--allow-empty', '-m', 'first'], at('2026-01-01T00:00:00Z'));
    await git(repo, ['switch', '-c', 'feat/a']);
    await git(repo, ['commit', '--allow-empty', '-m', 'tab\there'], at('2026-02-01T00:00:00Z'));

    const result = await branchActivity(repo);
    assert.deepStrictEqual([...result.keys()], ['feat/a', 'main']);
    assert.strictEqual(result.get('feat/a')?.subject, 'tab\there');
  });
});
