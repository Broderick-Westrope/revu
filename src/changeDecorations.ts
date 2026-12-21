import * as path from 'path';
import * as vscode from 'vscode';
import { ChangedFile } from './git';
import { makeGitUri } from './gitContentProvider';

export function addedFileUri(repoRoot: string, file: ChangedFile): vscode.Uri {
  return vscode.Uri.file(path.join(repoRoot, file.path));
}

export function deletedFileUri(repoRoot: string, baseRef: string, file: ChangedFile): vscode.Uri {
  return makeGitUri(repoRoot, baseRef, file.path);
}

export function changeDecorations(
  files: ChangedFile[],
  repoRoot: string,
  baseRef: string,
  headRef?: string
): Map<string, vscode.FileDecoration> {
  const decorations = new Map<string, vscode.FileDecoration>();
  for (const file of files) {
    if (file.status === 'A') {
      const added = new vscode.FileDecoration(
        'A',
        'Added on this branch',
        new vscode.ThemeColor('gitDecoration.addedResourceForeground')
      );
      decorations.set(addedFileUri(repoRoot, file).toString(), added);
      if (headRef) {
        decorations.set(makeGitUri(repoRoot, headRef, file.path).toString(), added);
      }
    } else if (file.status === 'D') {
      decorations.set(
        deletedFileUri(repoRoot, baseRef, file).toString(),
        new vscode.FileDecoration(
          'D',
          'Deleted on this branch, shown as it was before',
          new vscode.ThemeColor('gitDecoration.deletedResourceForeground')
        )
      );
    }
  }
  return decorations;
}

export class ChangeDecorationProvider implements vscode.FileDecorationProvider {
  private decorations = new Map<string, vscode.FileDecoration>();
  private readonly emitter = new vscode.EventEmitter<vscode.Uri[]>();

  readonly onDidChangeFileDecorations: vscode.Event<vscode.Uri[]> = this.emitter.event;

  setFiles(files: ChangedFile[], repoRoot: string, baseRef: string, headRef?: string): void {
    const previous = this.decorations;
    this.decorations = changeDecorations(files, repoRoot, baseRef, headRef);
    const changed = new Set([...previous.keys(), ...this.decorations.keys()]);
    if (changed.size > 0) {
      this.emitter.fire([...changed].map((uri) => vscode.Uri.parse(uri)));
    }
  }

  clear(): void {
    const previous = [...this.decorations.keys()];
    this.decorations = new Map();
    if (previous.length > 0) {
      this.emitter.fire(previous.map((uri) => vscode.Uri.parse(uri)));
    }
  }

  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    return this.decorations.get(uri.toString());
  }

  dispose(): void {
    this.emitter.dispose();
  }
}
