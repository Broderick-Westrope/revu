import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describeDelivery, toAnvilComments } from '../commands/sendToAnvil';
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

suite('sendToAnvil', () => {
  test('paths are made relative to the worktree, not the workspace folder', () => {
    const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'revu-anvil-'));
    const folder = path.join(worktree, 'web');
    fs.mkdirSync(folder);
    const got = toAnvilComments([makeComment()], folder, worktree);
    assert.deepStrictEqual(got, [{ path: 'web/src/foo.ts', line: 3, body: 'name it after the domain' }]);
  });

  test('a range keeps its end line and a quoted PR comment stays in the body', () => {
    const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'revu-anvil-'));
    const comment = makeComment({
      startLine: 3,
      endLine: 5,
      quotedThread: { author: 'kim', body: 'why here?\nand there', path: 'src/foo.ts' },
    });
    const [got] = toAnvilComments([comment], worktree, worktree);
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
});
