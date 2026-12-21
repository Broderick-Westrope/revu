import * as path from 'path';
import * as vscode from 'vscode';
import { ChangeDecorationProvider } from './changeDecorations';
import { ChangedFile, shortSha } from './git';
import { ReviewState } from './reviewState';
import { BranchResolution, ParentSource } from './stack';

export interface ChangesFolderNode {
  kind: 'folder';
  name: string;
  children: ChangesNode[];
}

export interface ChangesFileNode {
  kind: 'file';
  file: ChangedFile;
  baseRef: string;
  headRef?: string;
  repoRoot: string;
}

export type ChangesNode = ChangesFolderNode | ChangesFileNode;

const SOURCE_LABELS: Record<ParentSource, string | undefined> = {
  override: 'override',
  'gh-stack': 'gh stack',
  pr: 'PR',
  inferred: 'inferred',
  trunk: undefined,
};

const STATUS_LABELS: Record<ChangedFile['status'], string> = {
  A: 'added',
  M: 'modified',
  D: 'deleted',
  R: 'renamed',
  U: 'untracked',
  X: 'conflict',
};

const CONTEXT_VALUES: Record<ChangedFile['status'], string> = {
  A: 'revu.newChangesFile',
  U: 'revu.newChangesFile',
  D: 'revu.deletedChangesFile',
  M: 'revu.changesFile',
  R: 'revu.changesFile',
  X: 'revu.changesFile',
};

export function parentDescription(resolution: BranchResolution): string {
  const label = SOURCE_LABELS[resolution.source];
  const qualifiers = [label, resolution.ambiguous ? 'ambiguous' : undefined].filter(Boolean);
  let text = `vs ${resolution.parent}`;
  if (qualifiers.length > 0) {
    text += ` (${qualifiers.join(', ')})`;
  }
  if (resolution.warning) {
    text += ` · ${resolution.warning}`;
  }
  return text;
}

function buildTree(
  files: ChangedFile[],
  baseRef: string,
  repoRoot: string,
  headRef: string | undefined
): ChangesNode[] {
  const root: ChangesFolderNode = { kind: 'folder', name: '', children: [] };
  for (const file of files) {
    const segments = file.path.split('/');
    let folder = root;
    for (const segment of segments.slice(0, -1)) {
      let next = folder.children.find(
        (child): child is ChangesFolderNode => child.kind === 'folder' && child.name === segment
      );
      if (!next) {
        next = { kind: 'folder', name: segment, children: [] };
        folder.children.push(next);
      }
      folder = next;
    }
    folder.children.push({ kind: 'file', file, baseRef, headRef, repoRoot });
  }
  sortTree(root);
  return root.children;
}

function sortTree(folder: ChangesFolderNode): void {
  folder.children.sort((a, b) => {
    if (a.kind !== b.kind) {
      return a.kind === 'folder' ? -1 : 1;
    }
    const nameA = a.kind === 'folder' ? a.name : a.file.path;
    const nameB = b.kind === 'folder' ? b.name : b.file.path;
    return nameA.localeCompare(nameB);
  });
  for (const child of folder.children) {
    if (child.kind === 'folder') {
      sortTree(child);
    }
  }
}

export class ChangesTreeProvider implements vscode.TreeDataProvider<ChangesNode> {
  private readonly emitter = new vscode.EventEmitter<ChangesNode | undefined | void>();

  readonly onDidChangeTreeData: vscode.Event<ChangesNode | undefined | void> = this.emitter.event;

  constructor(
    private readonly state: ReviewState,
    private readonly setMessage?: (message: string | undefined) => void,
    private readonly setDescription?: (description: string | undefined) => void,
    private readonly decorations?: ChangeDecorationProvider
  ) {}

  refresh(): void {
    this.emitter.fire();
  }

  async getChildren(element?: ChangesNode): Promise<ChangesNode[]> {
    if (element) {
      return element.kind === 'folder' ? element.children : [];
    }
    this.decorations?.clear();
    if (this.state.error) {
      this.setMessage?.(`Could not read this branch: ${this.state.error}`);
      this.setDescription?.(undefined);
      return [];
    }
    const snapshot = this.state.snapshot;
    if (!snapshot) {
      this.setMessage?.(undefined);
      this.setDescription?.(undefined);
      return [];
    }
    const current = snapshot.stack.current;
    if (!current && snapshot.unavailable) {
      this.setMessage?.(snapshot.unavailable);
      this.setDescription?.(undefined);
      return [];
    }
    if (!current && !snapshot.focusBase) {
      this.setMessage?.('HEAD is detached. Check out a branch to review it.');
      this.setDescription?.(undefined);
      return [];
    }

    const description: string[] = [];
    if (current) {
      description.push(current.onTrunk ? `on ${current.parent}` : parentDescription(current));
    }
    if (snapshot.focusBase && snapshot.focusHead) {
      description.push(`${shortSha(snapshot.focusBase)}..${shortSha(snapshot.focusHead)}`);
    } else if (snapshot.focusBase) {
      description.push(`since ${shortSha(snapshot.focusBase)}`);
    } else if (snapshot.checkpointMode) {
      description.push('since checkpoint');
    }
    this.setDescription?.(description.join(' · '));
    this.setMessage?.(snapshot.unavailable);
    if (!snapshot.base) {
      return [];
    }
    let files: ChangedFile[];
    try {
      files = await this.state.files(snapshot);
    } catch (err) {
      this.setMessage?.(`Could not list changes: ${(err as Error).message}`);
      return [];
    }
    this.decorations?.setFiles(files, this.state.repoRoot, snapshot.base, snapshot.focusHead);
    if (files.length === 0) {
      let message: string | undefined;
      if (snapshot.focusBase && snapshot.focusHead) {
        const base = shortSha(snapshot.focusBase);
        message = `No changes between ${base} and ${shortSha(snapshot.focusHead)}.`;
      } else if (snapshot.focusBase) {
        message = `No changes since ${shortSha(snapshot.focusBase)}.`;
      } else if (snapshot.checkpointMode) {
        message = 'No changes since the checkpoint.';
      } else if (current) {
        message = `No changes against ${current.parent}.`;
      }
      this.setMessage?.(message);
    }
    return buildTree(files, snapshot.base, this.state.repoRoot, snapshot.focusHead);
  }

  getTreeItem(element: ChangesNode): vscode.TreeItem {
    if (element.kind === 'folder') {
      const item = new vscode.TreeItem(element.name, vscode.TreeItemCollapsibleState.Expanded);
      item.iconPath = vscode.ThemeIcon.Folder;
      return item;
    }
    const item = new vscode.TreeItem(
      path.basename(element.file.path),
      vscode.TreeItemCollapsibleState.None
    );
    item.resourceUri = vscode.Uri.file(path.join(element.repoRoot, element.file.path));
    item.description = STATUS_LABELS[element.file.status];
    item.contextValue = CONTEXT_VALUES[element.file.status];
    item.command = {
      command: 'revu.openChangesFile',
      title: 'Open Change',
      arguments: [element],
    };
    return item;
  }
}

export function registerChangesTree(
  context: vscode.ExtensionContext,
  state: ReviewState
): ChangesTreeProvider {
  const decorations = new ChangeDecorationProvider();
  context.subscriptions.push(decorations, vscode.window.registerFileDecorationProvider(decorations));
  let treeView: vscode.TreeView<ChangesNode> | undefined;
  const provider = new ChangesTreeProvider(
    state,
    (message) => {
      if (treeView) {
        treeView.message = message;
      }
    },
    (description) => {
      if (treeView) {
        treeView.description = description;
      }
    },
    decorations
  );
  treeView = vscode.window.createTreeView('revu.changesView', { treeDataProvider: provider });
  context.subscriptions.push(treeView, state.onDidChange(() => provider.refresh()));
  return provider;
}
