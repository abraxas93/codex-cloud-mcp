import { execFile } from 'node:child_process';
import { mkdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export interface Worktree {
  /** The checkout that the worktree belongs to. Codex never works there. */
  repository: string;
  path: string;
  gitDir: string;
  branch: string;
  /** HEAD of the branch when this run started. */
  base: string;
}

export interface FileChange {
  /** Git status letter: A added, M modified, D deleted, T type changed. */
  status: string;
  path: string;
}

export interface GitOutcome {
  branch: string;
  base: string;
  /** Last commit of the branch, or null if this run changed nothing. */
  commit: string | null;
  files: FileChange[];
  /** Total, because `files` lists at most `maxFiles`. */
  fileCount: number;
  /** Paths that exist only in the worktree. */
  uncommitted: string[];
  error?: string;
}

const maxFiles = 500;

/**
 * Codex could have changed anything inside a worktree. Git therefore gets the
 * repository from the caller and not from the `.git` file, and never starts
 * hooks, a file system monitor or a signing program.
 */
async function git(
  cwd: string,
  args: string[],
  worktree?: Worktree,
): Promise<string> {
  const env: NodeJS.ProcessEnv = { GIT_TERMINAL_PROMPT: '0' };
  for (const [name, value] of Object.entries(process.env))
    if (!name.startsWith('GIT_')) env[name] = value;
  if (worktree) {
    env.GIT_DIR = worktree.gitDir;
    env.GIT_WORK_TREE = worktree.path;
  }
  const safe = ['core.hooksPath=/dev/null', 'core.fsmonitor=false'];
  safe.push('commit.gpgSign=false', 'core.quotePath=false');
  try {
    const { stdout } = await exec(
      'git',
      [...safe.flatMap((entry) => ['-c', entry]), ...args],
      { cwd, env, maxBuffer: 256 * 1024 * 1024 },
    );
    return stdout;
  } catch (error) {
    const { stderr, message } = error as { stderr?: string; message: string };
    throw new Error(`git ${args[0]}: ${stderr?.trim() || message}`, {
      cause: error,
    });
  }
}

const line = async (...args: Parameters<typeof git>): Promise<string> =>
  (await git(...args)).trimEnd();

/** Creates a branch and a separate checkout of it. `cwd` stays as it is. */
export async function createWorktree(
  cwd: string,
  path: string,
  branch: string,
  from = 'HEAD',
): Promise<{ worktree: Worktree; cwd: string }> {
  let repository: string;
  try {
    repository = await line(cwd, ['rev-parse', '--show-toplevel']);
  } catch (error) {
    throw new Error('workspace-write needs a cwd inside a Git repository', {
      cause: error,
    });
  }
  const prefix = await line(cwd, ['rev-parse', '--show-prefix']);
  const base = await line(cwd, [
    ...['rev-parse', '--verify', '--quiet', from + '^{commit}'],
  ]).catch(() => {
    throw new Error('base is not a commit in this repository: ' + from);
  });
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  path = join(realpathSync(dirname(path)), path.slice(dirname(path).length));
  await git(cwd, [
    ...['worktree', 'add', '--quiet', '--no-track', '-b', branch, path, base],
  ]);
  const gitDir = await line(path, ['rev-parse', '--absolute-git-dir']);
  const worktree = { repository, path, gitDir, branch, base };
  const directory = join(path, prefix);
  if (!statSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
    await discardWorktree(worktree);
    throw new Error(`cwd does not exist in ${from}: ${prefix}`);
  }
  return { worktree, cwd: directory };
}

/** Only for a worktree that Codex never used. Git keeps it if it has changes. */
export async function discardWorktree(worktree: Worktree): Promise<void> {
  const { repository, path, branch, base } = worktree;
  await git(repository, ['worktree', 'remove', path]);
  await git(repository, ['update-ref', '-d', 'refs/heads/' + branch, base]);
}

async function uncommitted(worktree: Worktree): Promise<string[]> {
  const output = await git(
    worktree.path,
    [
      ...['status', '--porcelain', '-z', '--no-renames'],
      ...['--untracked-files=all', '--ignore-submodules=all'],
    ],
    worktree,
  );
  return output
    .split('\0')
    .filter(Boolean)
    .map((entry) => entry.slice(3));
}

async function checkBranch(worktree: Worktree): Promise<void> {
  const head = await line(
    worktree.path,
    ['rev-parse', '--symbolic-full-name', 'HEAD'],
    worktree,
  );
  if (head !== 'refs/heads/' + worktree.branch)
    throw new Error(
      `The worktree is no longer on branch ${worktree.branch}: ${worktree.path}`,
    );
}

/** Prepares an existing worktree for another run. */
export async function reuseWorktree(worktree: Worktree): Promise<Worktree> {
  if (!statSync(worktree.path, { throwIfNoEntry: false })?.isDirectory())
    throw new Error(
      `The worktree of this thread is gone: ${worktree.path}. Start a new run, with base "${worktree.branch}" if the branch still exists`,
    );
  await checkBranch(worktree);
  if ((await uncommitted(worktree)).length > 0)
    throw new Error(
      'The worktree has uncommitted changes. Commit them first: ' +
        worktree.path,
    );
  const base = await line(worktree.path, ['rev-parse', 'HEAD'], worktree);
  return { ...worktree, base };
}

async function commitAll(worktree: Worktree, message: string): Promise<void> {
  await checkBranch(worktree);
  await git(worktree.path, ['add', '--all'], worktree);
  const staged = await git(
    worktree.path,
    ['diff', '--cached', '--name-only', '--ignore-submodules=dirty'],
    worktree,
  );
  if (!staged) return;
  const identity = await line(
    worktree.path,
    ['config', 'user.email'],
    worktree,
  ).then(
    () => [],
    () => ['user.name=Codex', 'user.email=codex@localhost'],
  );
  await git(
    worktree.path,
    [
      ...identity.flatMap((entry) => ['-c', entry]),
      ...['commit', '--quiet', '--no-verify', '--message', message],
    ],
    worktree,
  );
}

/** Commits what Codex left behind and reports what Git sees afterwards. */
export async function saveWork(
  worktree: Worktree,
  message: string,
): Promise<GitOutcome> {
  const { branch, base, path } = worktree;
  const errors: string[] = [];
  const attempt = async <T>(action: Promise<T>, fallback: T): Promise<T> =>
    action.catch((error: Error) => {
      errors.push(error.message);
      return fallback;
    });
  await attempt(commitAll(worktree, message), undefined);
  const head = await attempt(line(path, ['rev-parse', 'HEAD'], worktree), base);
  const raw = await attempt(
    git(
      path,
      [
        ...['diff', '--raw', '-z', '--no-renames', '--ignore-submodules=dirty'],
        ...[base, head, '--'],
      ],
      worktree,
    ),
    '',
  );
  const files: FileChange[] = [];
  const fields = raw.split('\0');
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [, mode, , , status = ''] = fields[i]!.split(' ');
    files.push({ status, path: fields[i + 1]! });
    if (mode === '160000')
      errors.push(
        `${fields[i + 1]} is a nested Git repository. Its files are only in the worktree`,
      );
  }
  return {
    branch,
    base,
    commit: head === base ? null : head,
    files: files.slice(0, maxFiles),
    fileCount: files.length,
    uncommitted: (await attempt(uncommitted(worktree), [])).slice(0, maxFiles),
    ...(errors.length > 0 && { error: errors.join('\n') }),
  };
}
