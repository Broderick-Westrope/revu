import * as assert from 'assert';
import * as vscode from 'vscode';
import { isForThisWindow, parseFocusUri } from '../uriHandler';

const BASE = 'abc1234abc1234abc1234abc1234abc1234abc12';
const HEAD = 'def5678def5678def5678def5678def5678def56';

function uri(text: string): vscode.Uri {
  return vscode.Uri.parse(text);
}

suite('uri handler', () => {
  test('parses path and mode from a focus link', () => {
    const request = parseFocusUri(
      uri('vscode://broderick-westrope.revu/focus?path=%2Ftmp%2Fmy%20repo&mode=checkpoint')
    );
    assert.deepStrictEqual(request, { path: '/tmp/my repo', mode: 'checkpoint' });
  });

  test('ignores an unknown mode', () => {
    const request = parseFocusUri(uri('vscode://broderick-westrope.revu/focus?mode=sideways'));
    assert.deepStrictEqual(request, {});
  });

  test('parses a commit base from a focus link', () => {
    const request = parseFocusUri(uri(`vscode://broderick-westrope.revu/focus?base=${BASE}`));
    assert.deepStrictEqual(request, { base: BASE });
  });

  test('parses a SHA-256 commit base', () => {
    const base = 'a'.repeat(64);
    const request = parseFocusUri(uri(`vscode://broderick-westrope.revu/focus?base=${base}`));
    assert.deepStrictEqual(request, { base });
  });

  test('ignores a base that is not a commit sha', () => {
    const request = parseFocusUri(uri('vscode://broderick-westrope.revu/focus?base=main~1'));
    assert.deepStrictEqual(request, {});
  });

  test('ignores an abbreviated base, which could resolve as a ref name', () => {
    const request = parseFocusUri(uri('vscode://broderick-westrope.revu/focus?base=abc1234'));
    assert.deepStrictEqual(request, {});
  });

  test('ignores an uppercase base', () => {
    const base = BASE.toUpperCase();
    const request = parseFocusUri(uri(`vscode://broderick-westrope.revu/focus?base=${base}`));
    assert.deepStrictEqual(request, {});
  });

  test('parses a commit head alongside a base', () => {
    const request = parseFocusUri(
      uri(`vscode://broderick-westrope.revu/focus?base=${BASE}&head=${HEAD}`)
    );
    assert.deepStrictEqual(request, { base: BASE, head: HEAD });
  });

  test('ignores a head without a base', () => {
    const request = parseFocusUri(uri(`vscode://broderick-westrope.revu/focus?head=${HEAD}`));
    assert.deepStrictEqual(request, {});
  });

  test('ignores a head that is not a commit sha', () => {
    const request = parseFocusUri(
      uri(`vscode://broderick-westrope.revu/focus?base=${BASE}&head=HEAD~1`)
    );
    assert.deepStrictEqual(request, { base: BASE });
  });

  test('ignores an abbreviated head', () => {
    const request = parseFocusUri(
      uri(`vscode://broderick-westrope.revu/focus?base=${BASE}&head=def5678`)
    );
    assert.deepStrictEqual(request, { base: BASE });
  });

  test('rejects other paths', () => {
    assert.strictEqual(parseFocusUri(uri('vscode://broderick-westrope.revu/open')), undefined);
  });

  test('a link without a path is for any window', () => {
    assert.strictEqual(isForThisWindow({}), true);
  });

  test('a link for a missing folder is not for this window', () => {
    assert.strictEqual(isForThisWindow({ path: '/definitely/not/here' }), false);
  });
});
