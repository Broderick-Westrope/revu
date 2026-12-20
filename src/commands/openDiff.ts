import * as path from 'path';
import * as vscode from 'vscode';
import { addedFileUri, deletedFileUri } from '../changeDecorations';
import { ChangedFile } from '../git';
import { EMPTY_REF, makeGitUri } from '../gitContentProvider';

export interface DiffBase {
  repoRoot: string;
  baseRef: string;
  headRef?: string;
}

export async function showDiff(
  changed: ChangedFile,
  base: DiffBase,
  options?: vscode.TextDocumentShowOptions
): Promise<void> {
  const { repoRoot, baseRef, headRef } = base;
  const fileUri = (p: string): vscode.Uri => {
    if (headRef) {
      return makeGitUri(repoRoot, headRef, p);
    }
    return vscode.Uri.file(path.join(repoRoot, p));
  };

  switch (changed.status) {
    case 'M':
    case 'A':
    case 'U':
      await vscode.commands.executeCommand(
        'vscode.diff',
        makeGitUri(repoRoot, baseRef, changed.path),
        fileUri(changed.path),
        `${path.basename(changed.path)} (Revu)`,
        options
      );
      break;
    case 'X':
      await vscode.commands.executeCommand(
        'vscode.diff',
        makeGitUri(repoRoot, baseRef, changed.oldPath ?? changed.path),
        fileUri(changed.path),
        `${path.basename(changed.path)} (conflict)`,
        options
      );
      break;
    case 'D':
      await vscode.commands.executeCommand(
        'vscode.diff',
        makeGitUri(repoRoot, baseRef, changed.path),
        makeGitUri(repoRoot, EMPTY_REF, changed.path),
        `${path.basename(changed.path)} (deleted)`,
        options
      );
      break;
    case 'R': {
      const oldPath = changed.oldPath ?? changed.path;
      await vscode.commands.executeCommand(
        'vscode.diff',
        makeGitUri(repoRoot, baseRef, oldPath),
        fileUri(changed.path),
        `${path.basename(oldPath)} → ${path.basename(changed.path)}`,
        options
      );
      break;
    }
  }
}

export async function openChangedFile(
  changed: ChangedFile,
  base: DiffBase,
  options?: vscode.TextDocumentShowOptions
): Promise<void> {
  switch (changed.status) {
    case 'A':
    case 'U':
      await vscode.commands.executeCommand(
        'vscode.open',
        addedFileUri(base.repoRoot, changed, base.headRef),
        options
      );
      return;
    case 'D':
      await vscode.commands.executeCommand(
        'vscode.open',
        deletedFileUri(base.repoRoot, base.baseRef, changed),
        options
      );
      return;
    default:
      await showDiff(changed, base, options);
  }
}
