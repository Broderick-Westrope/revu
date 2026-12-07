import * as fs from 'fs';
import * as path from 'path';
import { listWorktrees } from '../git';

export interface RepoChoice {
  name: string;
  path: string;
  branch: string | undefined;
  worktree: boolean;
  lastActive: number;
}

const MAX_DEPTH = 3;

async function findRepos(folder: string, dir: string, depth: number, found: Map<string, string>): Promise<void> {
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

function lastActive(gitDir: string): number {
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
  return pointer.startsWith(prefix) ? path.resolve(worktree, pointer.slice(prefix.length)) : undefined;
}

async function repoWithWorktrees(repo: string, name: string): Promise<RepoChoice[]> {
  const gitDir = path.join(repo, '.git');
  const choices: RepoChoice[] = [
    { name, path: repo, branch: headBranch(gitDir), worktree: false, lastActive: lastActive(gitDir) },
  ];
  if (!fs.existsSync(path.join(gitDir, 'worktrees'))) {
    return choices;
  }

  let worktrees;
  try {
    worktrees = await listWorktrees(repo);
  } catch {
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
      lastActive: worktreeDir ? lastActive(worktreeDir) : 0,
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
  ranked.sort((a, b) => rank(a) - rank(b) || b.lastActive - a.lastActive);
  return ranked;
}
