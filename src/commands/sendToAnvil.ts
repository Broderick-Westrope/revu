import { spawn } from 'child_process';
import * as path from 'path';
import * as vscode from 'vscode';
import { CommentManager } from '../comments/controller';
import { LocalComment } from '../comments/model';
import { CommentStore } from '../comments/store';
import { checkedOutBranch, realPath, repoRoot } from '../git';

// The hold before sending, during which the notification's Cancel undoes it.
const HOLD_MS = 5000;

// How long `anvil review submit` may take before Revu gives up on it.
const SUBMIT_TIMEOUT_MS = 60_000;

export interface AnvilComment {
  path: string;
  line: number;
  end_line?: number;
  body: string;
}

// toAnvilComments turns unsent local comments into what `anvil review
// submit` reads: paths relative to the worktree rather than to the
// workspace folder, and any quoted PR comment kept in the body.
export function toAnvilComments(
  comments: LocalComment[],
  folder: string,
  worktree: string
): AnvilComment[] {
  const root = realPath(worktree);
  const base = realPath(folder);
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
    const relative = path.relative(root, path.join(base, comment.path)).split(path.sep).join('/');
    const anvilComment: AnvilComment = { path: relative, line: comment.startLine, body };
    if (comment.endLine !== comment.startLine) {
      anvilComment.end_line = comment.endLine;
    }
    out.push(anvilComment);
  }
  return out;
}

// describeDelivery says where Anvil put the comments, from its JSON reply.
export function describeDelivery(count: number, stdout: string): string {
  const noun = count === 1 ? 'comment' : 'comments';
  let delivered: string | undefined;
  try {
    delivered = (JSON.parse(stdout) as { delivered?: string }).delivered;
  } catch {
    delivered = undefined;
  }
  switch (delivered) {
    case 'steer':
      return `Revu: sent ${count} ${noun} to the lead working on this branch.`;
    case 'chief':
      return `Revu: sent ${count} ${noun} to Anvil's chief.`;
  }
  return `Revu: sent ${count} ${noun} to Anvil.`;
}

// submit runs `anvil review submit` with the comments on stdin and returns
// its stdout, or rejects with the tail of its stderr.
export function submit(
  anvil: string,
  worktree: string,
  branch: string,
  comments: AnvilComment[],
  timeoutMs = SUBMIT_TIMEOUT_MS
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(anvil, ['review', 'submit', '--worktree', worktree, '--branch', branch], {
      cwd: worktree,
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => (stdout += chunk));
    child.stderr.on('data', (chunk: string) => (stderr = (stderr + chunk).slice(-4096)));
    // A child that exits before reading stdin makes the write fail;
    // 'close' reports why it exited.
    child.stdin.on('error', () => undefined);
    child.on('error', (err: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      if (err.code === 'ENOENT') {
        reject(new Error(`can't run "${anvil}"; set revu.anvilPath to the anvil binary`));
        return;
      }
      reject(err);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`anvil didn't answer within ${timeoutMs / 1000}s`));
        return;
      }
      if (code === 0) {
        resolve(stdout);
        return;
      }
      const reason =
        stderr.trim().split('\n').slice(-3).join(' ') ||
        (code === null ? `killed by ${signal}` : `exit code ${code}`);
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

function unsentOf(store: CommentStore): LocalComment[] {
  return store.all().filter((c) => c.sentAt === undefined);
}

let sending = false;

export async function sendReviewToAnvil(
  store: CommentStore,
  manager: CommentManager
): Promise<void> {
  if (sending) {
    void vscode.window.showWarningMessage('Revu: a review is already on its way to Anvil.');
    return;
  }
  const branch = store.currentBranch;
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (branch === undefined || folder === undefined) {
    void vscode.window.showWarningMessage('Revu: check out a branch to send its review to Anvil.');
    return;
  }
  if (unsentOf(store).length === 0) {
    void vscode.window.showWarningMessage('Revu: no unsent local comments on this branch.');
    return;
  }
  sending = true;
  try {
    await send(store, manager, branch, folder);
  } finally {
    sending = false;
  }
}

async function send(
  store: CommentStore,
  manager: CommentManager,
  branch: string,
  folder: string
): Promise<void> {
  if (!(await holdForUndo(unsentOf(store).length))) {
    return;
  }
  let worktree: string;
  let checkedOut: string | undefined;
  try {
    worktree = await repoRoot(folder);
    checkedOut = await checkedOutBranch(worktree);
  } catch (err) {
    void vscode.window.showErrorMessage(
      `Revu: couldn't find the worktree: ${(err as Error).message}`
    );
    return;
  }
  // Anvil routes by the branch checked out now, so comments left on
  // another branch would reach the wrong agent.
  if (checkedOut !== branch || store.currentBranch !== branch) {
    void vscode.window.showWarningMessage(
      `Revu: the worktree moved off ${branch} while sending; check it out again to send its review.`
    );
    return;
  }
  // Read again after the hold: a comment deleted meanwhile isn't sent.
  const unsent = unsentOf(store);
  if (unsent.length === 0) {
    return;
  }
  const anvil = vscode.workspace.getConfiguration('revu').get<string>('anvilPath') || 'anvil';
  let stdout: string;
  try {
    stdout = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: 'Revu: sending the review to Anvil…',
      },
      () => submit(anvil, worktree, branch, toAnvilComments(unsent, folder, worktree))
    );
  } catch (err) {
    void vscode.window.showErrorMessage(
      `Revu: couldn't send the review to Anvil: ${(err as Error).message}`
    );
    return;
  }
  const ids = unsent.map((c) => c.id);
  await store.markSent(branch, ids, new Date().toISOString());
  manager.markSent(ids);
  void vscode.window.showInformationMessage(describeDelivery(unsent.length, stdout));
}
