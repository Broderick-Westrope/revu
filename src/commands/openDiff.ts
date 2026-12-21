import * as path from 'path';
import * as vscode from 'vscode';
import { deletedFileUri } from '../changeDecorations';
import { ChangedFile, git, resolveRef } from '../git';
import { EMPTY_REF, makeGitUri } from '../gitContentProvider';

export interface DiffBase {
  repoRoot: string;
  baseRef: string;
  headRef?: string;
}

async function headSideUri(
  repoRoot: string,
  headRef: string | undefined,
  p: string
): Promise<vscode.Uri> {
  const workingFile = vscode.Uri.file(path.join(repoRoot, p));
  if (!headRef) {
    return workingFile;
  }

  const headSha = await resolveRef(repoRoot, 'HEAD');
  if (headRef === headSha) {
    const status = await git(repoRoot, ['status', '--porcelain', '--', p]);
    if (status.trim() === '') {
      return workingFile;
    }
  }
  return makeGitUri(repoRoot, headRef, p);
}

export async function showDiff(
  changed: ChangedFile,
  base: DiffBase,
  options?: vscode.TextDocumentShowOptions
): Promise<void> {
  const { repoRoot, baseRef, headRef } = base;

  switch (changed.status) {
    case 'M':
    case 'A':
    case 'U':
      await vscode.commands.executeCommand(
        'vscode.diff',
        makeGitUri(repoRoot, baseRef, changed.path),
        await headSideUri(repoRoot, headRef, changed.path),
        `${path.basename(changed.path)} (Revu)`,
        options
      );
      break;
    case 'X':
      await vscode.commands.executeCommand(
        'vscode.diff',
        makeGitUri(repoRoot, baseRef, changed.oldPath ?? changed.path),
        await headSideUri(repoRoot, headRef, changed.path),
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
        await headSideUri(repoRoot, headRef, changed.path),
        `${path.basename(oldPath)} → ${path.basename(changed.path)}`,
        options
      );
      break;
    }
  }
}

export async function openChangedFileSource(
  changed: ChangedFile,
  base: DiffBase,
  options?: vscode.TextDocumentShowOptions
): Promise<void> {
  const uri = await headSideUri(base.repoRoot, base.headRef, changed.path);
  await vscode.commands.executeCommand('vscode.open', uri, options);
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
        await headSideUri(base.repoRoot, base.headRef, changed.path),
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
