import * as vscode from 'vscode';
import { git, listWorktrees, realPath } from '../git';
import { ReviewState } from '../reviewState';

export interface BranchActivity {
  relativeDate: string;
  subject: string;
}

export interface WorktreeChoice {
  branch: string;
  path: string;
  current: boolean;
  activity?: BranchActivity;
}

export async function branchActivity(cwd: string): Promise<Map<string, BranchActivity>> {
  const output = await git(cwd, [
    'for-each-ref',
    '--sort=-committerdate',
    '--format=%(refname:short)%09%(committerdate:relative)%09%(contents:subject)',
    'refs/heads',
  ]);
  const activity = new Map<string, BranchActivity>();
  for (const line of output.split('\n')) {
    const [branch, relativeDate, ...subject] = line.split('\t');
    if (branch) {
      activity.set(branch, { relativeDate: relativeDate ?? '', subject: subject.join('\t') });
    }
  }
  return activity;
}

export function worktreeChoices(
  byBranch: Map<string, string>,
  activity: Map<string, BranchActivity>,
  currentWorktree: string
): WorktreeChoice[] {
  const order = [...activity.keys()];
  const rank = (branch: string): number => {
    const index = order.indexOf(branch);
    return index === -1 ? order.length : index;
  };
  const choices: WorktreeChoice[] = [];
  for (const [branch, worktree] of byBranch) {
    choices.push({
      branch,
      path: worktree,
      current: worktree === currentWorktree,
      activity: activity.get(branch),
    });
  }
  choices.sort((a, b) => {
    if (a.current !== b.current) {
      return a.current ? -1 : 1;
    }
    return rank(a.branch) - rank(b.branch);
  });
  return choices;
}

interface WorktreeItem extends vscode.QuickPickItem {
  choice: WorktreeChoice;
}

export const newWindowButton: vscode.QuickInputButton = {
  iconPath: new vscode.ThemeIcon('empty-window'),
  tooltip: 'Open in New Window',
};

function toItem(choice: WorktreeChoice, mainWorktree: string): WorktreeItem {
  const notes: string[] = [];
  if (choice.path === mainWorktree) {
    notes.push('root worktree');
  }
  if (choice.current) {
    notes.push('this window');
  }
  const description = notes.join(' · ');
  const detail = choice.activity
    ? `${choice.activity.relativeDate} · ${choice.activity.subject}`
    : undefined;
  return {
    label: `${choice.current ? '$(circle-filled)' : '$(folder)'} ${choice.branch}`,
    description,
    detail,
    buttons: choice.current ? [] : [newWindowButton],
    choice,
  };
}

export function openWorktree(folder: string, forceNewWindow: boolean): Thenable<unknown> {
  return vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(folder), {
    forceNewWindow,
  });
}

export async function switchWorktreeCommand(state: ReviewState): Promise<void> {
  const root = state.repoRoot;
  let items: WorktreeItem[];
  try {
    const [worktrees, activity] = await Promise.all([listWorktrees(root), branchActivity(root)]);
    const choices = worktreeChoices(worktrees.byBranch, activity, realPath(root));
    items = choices.map((choice) => toItem(choice, worktrees.main));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    void vscode.window.showErrorMessage(`Revu: couldn't list worktrees: ${message}`);
    return;
  }
  if (items.length <= 1) {
    void vscode.window.showInformationMessage('Revu: this repo has no other worktrees.');
    return;
  }

  const picker = vscode.window.createQuickPick<WorktreeItem>();
  picker.title = 'Revu: Switch Worktree';
  picker.placeholder = 'Pick a worktree to open in this window';
  picker.matchOnDescription = true;
  picker.matchOnDetail = true;
  picker.items = items;
  picker.activeItems = items.filter((item) => !item.choice.current).slice(0, 1);

  await new Promise<void>((resolve) => {
    picker.onDidAccept(() => {
      const choice = picker.selectedItems[0]?.choice;
      picker.hide();
      if (choice && !choice.current) {
        void openWorktree(choice.path, false);
      }
    });
    picker.onDidTriggerItemButton((event) => {
      picker.hide();
      void openWorktree(event.item.choice.path, true);
    });
    picker.onDidHide(() => {
      picker.dispose();
      resolve();
    });
    picker.show();
  });
}
