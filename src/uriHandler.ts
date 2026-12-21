import * as fs from 'fs';
import * as vscode from 'vscode';
import { ReviewState } from './reviewState';

const COMMIT_SHA = /^([0-9a-f]{40}|[0-9a-f]{64})$/;

export type FocusRequest = {
  path?: string;
  mode?: 'checkpoint' | 'all';
  base?: string;
  head?: string;
};

export function parseFocusUri(uri: vscode.Uri): FocusRequest | undefined {
  if (uri.path !== '/focus') {
    return undefined;
  }
  const params = new URLSearchParams(uri.query);
  const request: FocusRequest = {};
  const path = params.get('path');
  if (path) {
    request.path = path;
  }
  const mode = params.get('mode');
  if (mode === 'checkpoint' || mode === 'all') {
    request.mode = mode;
  }
  const base = params.get('base');
  if (base && COMMIT_SHA.test(base)) {
    request.base = base;
    const head = params.get('head');
    if (head && COMMIT_SHA.test(head)) {
      request.head = head;
    }
  }
  return request;
}

function samePath(a: string, b: string): boolean {
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return false;
  }
}

export function isForThisWindow(request: FocusRequest): boolean {
  if (!request.path) {
    return true;
  }
  const folder = vscode.workspace.workspaceFolders?.[0];
  return folder !== undefined && samePath(folder.uri.fsPath, request.path);
}

export function registerUriHandler(
  context: vscode.ExtensionContext,
  stateReady: Promise<ReviewState | undefined>
): void {
  context.subscriptions.push(
    vscode.window.registerUriHandler({
      handleUri: async (uri) => {
        const request = parseFocusUri(uri);
        if (!request || !isForThisWindow(request)) {
          return;
        }
        await vscode.commands.executeCommand('revu.changesView.focus');
        const state = await stateReady;
        if (!state) {
          return;
        }

        let checkpointMode: boolean | undefined;
        if (request.mode) {
          checkpointMode = request.mode === 'checkpoint';
        }
        await state.setFocus({ base: request.base, head: request.head, checkpointMode });
      },
    })
  );
}
