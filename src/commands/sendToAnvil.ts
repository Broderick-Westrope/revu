import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { CommentManager } from '../comments/controller';
import { LocalComment } from '../comments/model';
import { CommentStore } from '../comments/store';
import { run } from '../exec';

// The hold before sending, during which the notification's Cancel undoes it.
const HOLD_MS = 5000;

export interface AnvilComment {
  path: string;
  line: number;
  end_line?: number;
  body: string;
}

export interface ReviewResult {
  delivered: string;
  session_id: string;
  turn_id?: string;
}

// toAnvilComments turns unsent local comments into what `anvil review
// submit` reads: paths relative to the worktree rather than to the
// workspace folder, and any quoted PR comment kept in the body.
export function toAnvilComments(
  comments: LocalComment[],
  folder: string,
  worktree: string
): AnvilComment[] {
  const out: AnvilComment[] = [];
  for (const comment of comments) {
    let body = comment.text;
    const quoted = comment.quotedThread;
    if (quoted) {
      const quote = quoted.body
        .split('\n')
        .map((line) => `> ${line}`)
        .join('\n');
      body = `${body}\n\nQuoting @${quoted.author}'s PR comment:\n${quote}`;
    }
    const relative = path.relative(realpath(worktree), path.join(realpath(folder), comment.path)).split(path.sep).join('/');
    const anvilComment: AnvilComment = { path: relative, line: comment.startLine, body };
    if (comment.endLine !== comment.startLine) {
      anvilComment.end_line = comment.endLine;
    }
    out.push(anvilComment);
  }
  return out;
}

// realpath resolves symlinks so a folder and git's toplevel compare, falling
// back to the path itself.
function realpath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

// describeDelivery says where Anvil put the comments, from its JSON reply.
export function describeDelivery(count: number, stdout: string): string {
  const noun = count === 1 ? 'comment' : 'comments';
  let result: ReviewResult | undefined;
  try {
    result = JSON.parse(stdout) as ReviewResult;
  } catch {
    result = undefined;
  }
  switch (result?.delivered) {
    case 'steer':
      return `Revu: sent ${count} ${noun} to the lead working on this branch.`;
    case 'chief':
      return `Revu: sent ${count} ${noun} to Anvil's chief.`;
  }
  return `Revu: sent ${count} ${noun} to Anvil.`;
}

// submit runs `anvil review submit` with the comments on stdin and returns
// its stdout, or throws with its stderr.
function submit(anvil: string, worktree: string, branch: string, comments: AnvilComment[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(anvil, ['review', 'submit', '--worktree', worktree, '--branch', branch], {
      cwd: worktree,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    child.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') {
        reject(new Error(`can't run "${anvil}"; set revu.anvilPath to the anvil binary`));
        return;
      }
      reject(err);
    });
    child.on('close', (code) => {
      if (code === 0) {
        resolve(stdout);
        return;
      }
      const reason = stderr.trim().split('\n').slice(-3).join(' ') || `exit code ${code}`;
      reject(new Error(reason));
    });
    child.stdin.end(JSON.stringify(comments));
  });
}

// holdForUndo shows a countdown the reviewer can cancel, and resolves to
// whether it ran out.
function holdForUndo(count: number): Thenable<boolean> {
  const noun = count === 1 ? 'comment' : 'comments';
  return vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `Revu: sending ${count} ${noun} to Anvil`,
      cancellable: true,
    },
    (progress, token) =>
      new Promise<boolean>((resolve) => {
        const steps = HOLD_MS / 1000;
        let left = steps;
        progress.report({ message: `in ${left}s (Cancel to undo)` });
        const timer = setInterval(() => {
          left--;
          if (left <= 0) {
            clearInterval(timer);
            resolve(true);
            return;
          }
          progress.report({ increment: 100 / steps, message: `in ${left}s (Cancel to undo)` });
        }, 1000);
        token.onCancellationRequested(() => {
          clearInterval(timer);
          resolve(false);
        });
      })
  );
}

export async function sendReviewToAnvil(store: CommentStore, manager: CommentManager): Promise<void> {
  const branch = store.currentBranch;
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (branch === undefined || folder === undefined) {
    void vscode.window.showWarningMessage('Revu: check out a branch to send its review to Anvil.');
    return;
  }
  const unsent = store.all().filter((c) => c.sentAt === undefined);
  if (unsent.length === 0) {
    void vscode.window.showWarningMessage('Revu: no unsent local comments on this branch.');
    return;
  }
  if (!(await holdForUndo(unsent.length))) {
    return;
  }
  const anvil = vscode.workspace.getConfiguration('revu').get<string>('anvilPath') || 'anvil';
  try {
    const worktree = (await run('git', ['rev-parse', '--show-toplevel'], { cwd: folder })).trim();
    const stdout = await submit(anvil, worktree, branch, toAnvilComments(unsent, folder, worktree));
    await store.markSent(
      unsent.map((c) => c.id),
      new Date().toISOString()
    );
    manager.restore();
    void vscode.window.showInformationMessage(describeDelivery(unsent.length, stdout));
  } catch (err) {
    void vscode.window.showErrorMessage(`Revu: couldn't send the review to Anvil: ${(err as Error).message}`);
  }
}
