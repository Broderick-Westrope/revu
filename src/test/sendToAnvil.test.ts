import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describeDelivery, submit, toAnvilComments } from '../commands/sendToAnvil';
import { LocalComment } from '../comments/model';

function makeComment(overrides: Partial<LocalComment> = {}): LocalComment {
  return {
    id: 'id-1',
    path: 'src/foo.ts',
    startLine: 3,
    endLine: 3,
    codeSnippet: 'const x = 1;',
    languageId: 'typescript',
    text: 'name it after the domain',
    createdAt: '2026-12-20T00:00:00.000Z',
    ...overrides,
  };
}

// fakeAnvil writes a script standing in for anvil and returns its path.
function fakeAnvil(dir: string, body: string): string {
  const script = path.join(dir, 'anvil');
  fs.writeFileSync(script, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return script;
}

suite('sendToAnvil', () => {
  let tmp: string;

  setup(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'revu-anvil-'));
  });

  teardown(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('paths are made relative to the worktree, not the workspace folder', () => {
    const folder = path.join(tmp, 'web');
    fs.mkdirSync(folder);
    const got = toAnvilComments([makeComment()], folder, tmp);
    assert.deepStrictEqual(got, [
      { path: 'web/src/foo.ts', line: 3, body: 'name it after the domain' },
    ]);
  });

  test('a worktree reached through a symlink still matches its folder', () => {
    const real = path.join(tmp, 'real');
    fs.mkdirSync(path.join(real, 'web'), { recursive: true });
    const link = path.join(tmp, 'link');
    fs.symlinkSync(real, link);
    const got = toAnvilComments([makeComment()], path.join(real, 'web'), link);
    assert.strictEqual(got[0].path, 'web/src/foo.ts');
  });

  test('a range keeps its end line and a quoted PR comment stays in the body', () => {
    const comment = makeComment({
      startLine: 3,
      endLine: 5,
      quotedThread: { author: 'kim', body: 'why here?\nand there', path: 'src/foo.ts' },
    });
    const [got] = toAnvilComments([comment], tmp, tmp);
    assert.strictEqual(got.end_line, 5);
    assert.strictEqual(
      got.body,
      "name it after the domain\n\nQuoting @kim's PR comment:\n> why here?\n> and there"
    );
  });

  test('the delivery message says where Anvil put the comments', () => {
    assert.strictEqual(
      describeDelivery(2, '{"delivered":"steer","session_id":"s"}'),
      'Revu: sent 2 comments to the lead working on this branch.'
    );
    assert.strictEqual(
      describeDelivery(1, '{"delivered":"chief","session_id":"s"}'),
      "Revu: sent 1 comment to Anvil's chief."
    );
    assert.strictEqual(describeDelivery(1, 'not json'), 'Revu: sent 1 comment to Anvil.');
  });

  test('submit passes the worktree and branch and the comments on stdin', async () => {
    const seen = path.join(tmp, 'seen');
    const anvil = fakeAnvil(tmp, `echo "$@" > '${seen}'; cat >> '${seen}'; echo '{"delivered":"steer"}'`);
    const comments = [{ path: 'a.go', line: 1, body: 'hi' }];
    const out = await submit(anvil, tmp, 'feat/x', comments);
    assert.strictEqual(out.trim(), '{"delivered":"steer"}');
    assert.strictEqual(
      fs.readFileSync(seen, 'utf8'),
      `review submit --worktree ${tmp} --branch feat/x\n${JSON.stringify(comments)}`
    );
  });

  test('a failed submit reports the end of its stderr', async () => {
    const anvil = fakeAnvil(tmp, `echo 'Usage: noise' >&2; echo 'no chief is listening' >&2; exit 1`);
    await assert.rejects(submit(anvil, tmp, 'b', []), /no chief is listening/);
  });

  test('a missing binary names the setting', async () => {
    await assert.rejects(submit(path.join(tmp, 'nope'), tmp, 'b', []), /revu\.anvilPath/);
  });

  test('a submit that never answers times out', async () => {
    const anvil = fakeAnvil(tmp, 'exec sleep 30');
    await assert.rejects(submit(anvil, tmp, 'b', [], 300), /didn't answer/);
  });
});
