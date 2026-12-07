import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { Worktrees, listWorktrees, realPath } from '../git';
import { logWarningOnce } from '../log';
import { newWindowButton, openWorktree } from './switchWorktree';

export interface RepoChoice {
  name: string;
  path: string;
  branch: string | undefined;
  worktree: boolean;
  lastActive: number;
}

const MAX_DEPTH = 3;

async function findRepos(
  folder: string,
  dir: string,
  depth: number,
  found: Map<string, string>
): Promise<void> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }

  const children: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    if (entry.name === '.git') {
      const name = dir === folder ? path.basename(folder) : path.relative(folder, dir);
      found.set(dir, name);
      continue;
    }
    if (entry.name.startsWith('.') || entry.name === 'node_modules') {
      continue;
    }
    children.push(path.join(dir, entry.name));
  }

  if (depth >= MAX_DEPTH) {
    return;
  }
  await Promise.all(children.map((child) => findRepos(folder, child, depth + 1, found)));
}

function headBranch(gitDir: string): string | undefined {
  let head: string;
  try {
    head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
  } catch {
    return undefined;
  }
  const prefix = 'ref: refs/heads/';
  return head.startsWith(prefix) ? head.slice(prefix.length) : undefined;
}

function headMovedAt(gitDir: string): number {
  for (const file of ['logs/HEAD', 'HEAD']) {
    try {
      return fs.statSync(path.join(gitDir, file)).mtimeMs;
    } catch {
      continue;
    }
  }
  return 0;
}

function worktreeGitDir(worktree: string): string | undefined {
  let pointer: string;
  try {
    pointer = fs.readFileSync(path.join(worktree, '.git'), 'utf8').trim();
  } catch {
    return undefined;
  }
  const prefix = 'gitdir: ';
  if (!pointer.startsWith(prefix)) {
    return undefined;
  }
  return path.resolve(worktree, pointer.slice(prefix.length));
}

async function repoWithWorktrees(repo: string, name: string): Promise<RepoChoice[]> {
  const gitDir = path.join(repo, '.git');
  const choices: RepoChoice[] = [
    {
      name,
      path: repo,
      branch: headBranch(gitDir),
      worktree: false,
      lastActive: headMovedAt(gitDir),
    },
  ];
  if (!fs.existsSync(path.join(gitDir, 'worktrees'))) {
    return choices;
  }

  let worktrees: Worktrees;
  try {
    worktrees = await listWorktrees(repo);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logWarningOnce(`Open Repo can't list worktrees of ${repo}: ${message}`);
    return choices;
  }
  for (const [branch, worktree] of worktrees.byBranch) {
    if (worktree === worktrees.main) {
      continue;
    }
    const worktreeDir = worktreeGitDir(worktree);
    choices.push({
      name,
      path: worktree,
      branch,
      worktree: true,
      lastActive: worktreeDir ? headMovedAt(worktreeDir) : 0,
    });
  }
  return choices;
}

export async function listRepoChoices(folders: string[]): Promise<RepoChoice[]> {
  const repos = new Map<string, string>();
  for (const folder of folders) {
    await findRepos(folder, folder, 0, repos);
  }

  const perRepo = await Promise.all(
    [...repos].map(([repo, name]) => repoWithWorktrees(repo, name))
  );
  const choices: RepoChoice[] = [];
  for (const repoChoices of perRepo) {
    choices.push(...repoChoices);
  }
  return choices;
}

export function rankRepoChoices(
  choices: RepoChoice[],
  recentPaths: string[],
  currentPath: string | undefined
): RepoChoice[] {
  const recentRank = new Map<string, number>();
  for (const recent of recentPaths) {
    if (!recentRank.has(recent)) {
      recentRank.set(recent, recentRank.size);
    }
  }

  const rank = (choice: RepoChoice): number => {
    if (choice.path === currentPath) {
      return -1;
    }
    return recentRank.get(choice.path) ?? recentRank.size;
  };
  const ranked = [...choices];
  ranked.sort((a, b) => {
    const byRank = rank(a) - rank(b);
    if (byRank !== 0) {
      return byRank;
    }
    return b.lastActive - a.lastActive;
  });
  return ranked;
}

interface RecentlyOpened {
  workspaces?: { folderUri?: vscode.Uri }[];
}

export async function recentFolderPaths(): Promise<string[]> {
  let recent: RecentlyOpened | undefined;
  try {
    recent = await vscode.commands.executeCommand<RecentlyOpened>('_workbench.getRecentlyOpened');
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logWarningOnce(`Open Repo can't read recently opened folders: ${message}`);
    return [];
  }

  const paths: string[] = [];
  for (const workspace of recent?.workspaces ?? []) {
    if (workspace.folderUri?.scheme === 'file') {
      paths.push(workspace.folderUri.fsPath);
    }
  }
  return paths;
}

export function expandFolders(folders: string[]): string[] {
  const expanded: string[] = [];
  for (const folder of folders) {
    if (folder.trim() === '') {
      continue;
    }
    if (folder === '~' || folder.startsWith('~/')) {
      expanded.push(realPath(path.join(os.homedir(), folder.slice(1))));
    } else {
      expanded.push(realPath(folder));
    }
  }
  return expanded;
}

const timeFormat = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });

export function activeAgo(lastActive: number, now: number): string | undefined {
  if (lastActive === 0) {
    return undefined;
  }
  const minutes = Math.round(Math.max(0, now - lastActive) / 60000);
  if (minutes < 60) {
    return `active ${timeFormat.format(-minutes, 'minute')}`;
  }
  const hours = Math.round(minutes / 60);
  if (hours < 24) {
    return `active ${timeFormat.format(-hours, 'hour')}`;
  }
  return `active ${timeFormat.format(-Math.round(hours / 24), 'day')}`;
}

interface RepoItem extends vscode.QuickPickItem {
  choice: RepoChoice;
}

function toItem(choice: RepoChoice, currentPath: string | undefined, now: number): RepoItem {
  const current = choice.path === currentPath;
  const icon = choice.worktree ? '$(git-branch)' : '$(repo)';
  let label = `${icon} ${choice.name}`;
  if (choice.worktree) {
    label += ` · ${choice.branch}`;
  }
  const notes: string[] = [];
  if (!choice.worktree && choice.branch) {
    notes.push(choice.branch);
  }
  if (current) {
    notes.push('this window');
  }
  return {
    label,
    description: notes.join(' · '),
    detail: activeAgo(choice.lastActive, now),
    buttons: current ? [] : [newWindowButton],
    choice,
  };
}

export async function openRepoCommand(): Promise<void> {
  const setting = vscode.workspace.getConfiguration('revu').get<string[]>('repoFolders', []);
  const folders = expandFolders(setting);
  if (folders.length === 0) {
    void vscode.window.showInformationMessage(
      'Revu: set revu.repoFolders to the folders that hold your repos.'
    );
    return;
  }

  const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
  const currentPath = workspaceFolder ? realPath(workspaceFolder.uri.fsPath) : undefined;
  const picker = vscode.window.createQuickPick<RepoItem>() as vscode.QuickPick<RepoItem> & {
    sortByLabel: boolean;
  };
  picker.title = 'Revu: Open Repo';
  picker.placeholder = 'Pick a repo or worktree to open in this window';
  try {
    picker.sortByLabel = false;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logWarningOnce(`Open Repo can't keep its order while typing: ${message}`);
  }
  picker.matchOnDescription = false;
  picker.busy = true;

  let hidden = false;
  const done = new Promise<void>((resolve) => {
    picker.onDidAccept(() => {
      const choice = picker.selectedItems[0]?.choice;
      if (!choice) {
        return;
      }
      picker.hide();
      if (choice.path !== currentPath) {
        void openWorktree(choice.path, false);
      }
    });
    picker.onDidTriggerItemButton((event) => {
      picker.hide();
      void openWorktree(event.item.choice.path, true);
    });
    picker.onDidHide(() => {
      hidden = true;
      picker.dispose();
      resolve();
    });
  });
  picker.show();

  const [choices, recent] = await Promise.all([listRepoChoices(folders), recentFolderPaths()]);
  if (hidden) {
    return;
  }
  if (choices.length === 0) {
    picker.placeholder = `No git repos under ${folders.join(', ')}. Set revu.repoFolders.`;
  }

  const recentReal: string[] = [];
  for (const recentPath of recent) {
    recentReal.push(realPath(recentPath));
  }

  const now = Date.now();
  const items: RepoItem[] = [];
  for (const choice of rankRepoChoices(choices, recentReal, currentPath)) {
    items.push(toItem(choice, currentPath, now));
  }

  picker.items = items;
  if (picker.value === '') {
    picker.activeItems = items.filter((item) => item.choice.path !== currentPath).slice(0, 1);
  }
  picker.busy = false;

  await done;
}
