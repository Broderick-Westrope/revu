import * as assert from 'assert';
import * as vscode from 'vscode';
import { isForThisWindow, parseFocusUri } from '../uriHandler';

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
    const request = parseFocusUri(uri('vscode://broderick-westrope.revu/focus?base=AbC1234'));
    assert.deepStrictEqual(request, { base: 'AbC1234' });
  });

  test('ignores a base that is not a commit sha', () => {
    const request = parseFocusUri(uri('vscode://broderick-westrope.revu/focus?base=main~1'));
    assert.deepStrictEqual(request, {});
  });

  test('parses a commit head alongside a base', () => {
    const request = parseFocusUri(
      uri('vscode://broderick-westrope.revu/focus?base=abc1234&head=DEF5678')
    );
    assert.deepStrictEqual(request, { base: 'abc1234', head: 'DEF5678' });
  });

  test('ignores a head without a base', () => {
    const request = parseFocusUri(uri('vscode://broderick-westrope.revu/focus?head=def5678'));
    assert.deepStrictEqual(request, {});
  });

  test('ignores a head that is not a commit sha', () => {
    const request = parseFocusUri(
      uri('vscode://broderick-westrope.revu/focus?base=abc1234&head=HEAD~1')
    );
    assert.deepStrictEqual(request, { base: 'abc1234' });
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
