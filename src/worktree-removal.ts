// How the kit deletes a sandbox's worktree and git's record of it on the host, and the records of worktrees that are
// gone: as Sandcastle (0.20.0 on) does at a sandbox's close, and in place of `git worktree remove` and `git worktree
// prune`. A sandbox can write to a record while the host works, so nothing is deleted where it stands. It is renamed into
// `.sandcastle/worktrees/`, which no sandbox mounts, and deleted there. A rename and `rmSync` both take a link as a link.
//
// The name it gets there is Sandcastle's own, `.closing-<uuid>`: `sandcastle clean` removes what a cut-short delete leaves.

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

/** The names a worktree or a record is moved aside under, by the kit and by Sandcastle. */
export const CLOSING_NAME = /^\.closing-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

const entry = (path: string) => lstatSync(path, { throwIfNoEntry: false });
const real = (path: string) => (existsSync(path) ? realpathSync(path) : resolve(path));

/** A regular file's text less its line end, or undefined for anything else: no link is followed and a FIFO never blocks. */
const textOf = (path: string): string | undefined => {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  } catch {
    return undefined;
  }
  try {
    return fstatSync(fd).isFile() ? readFileSync(fd, "utf8").replace(/[\r\n]+$/, "") : undefined;
  } finally {
    closeSync(fd);
  }
};

/** Where git keeps the repository's worktree records. */
const recordsDir = (root: string) => {
  const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  return join(realpathSync(common.replace(/\n$/, "")), "worktrees");
};

const worktreesDir = (root: string) => join(root, ".sandcastle/worktrees");

const moveAside = (root: string, path: string): string => {
  const dir = worktreesDir(root);
  mkdirSync(dir, { recursive: true });
  const aside = join(dir, `.closing-${randomUUID()}`);
  renameSync(path, aside);
  return aside;
};

/** Deletes what was moved aside. A failure costs disk until the next `sandcastle clean`, which names it. */
const discard = (aside: string) => {
  try {
    rmSync(aside, { recursive: true, force: true });
  } catch {
    /* `sandcastle clean` tries again, and says why it cannot */
  }
};

/**
 * `git worktree prune`: drops the record of each worktree whose directory is gone, so an add does not take it for one that
 * exists. A locked record stays, so every live sandbox's does (src/worktree-lock.ts), and so does an entry that is not a
 * directory, which is the guard's to name (src/guard.ts). It writes `.git/worktrees/`, so it runs inside the host-git
 * mutex. Never throws: a record it cannot drop, git's next command names.
 */
export const pruneWorktreeRecords = (root: string): void => {
  try {
    const records = recordsDir(root);
    if (!entry(records)?.isDirectory()) return;
    for (const name of readdirSync(records)) {
      const record = join(records, name);
      if (!entry(record)?.isDirectory() || entry(join(record, "locked"))) continue;
      const pointer = textOf(join(record, "gitdir"));
      // A `gitdir` that is missing or empty makes a record stale, as git has it; one that cannot be read is the guard's.
      if (pointer === undefined ? entry(join(record, "gitdir")) : pointer && entry(resolve(record, pointer))) continue;
      try {
        discard(moveAside(root, record));
      } catch {
        /* this one stays (on another volume, say); the others still go */
      }
    }
  } catch {
    /* the git command that follows says what is wrong with the repository */
  }
};

/** The record of the worktree at `path` (its real path), when the worktree's `.git` file and that record name each other; undefined otherwise. */
const recordOf = (root: string, path: string): string | undefined => {
  const records = recordsDir(root);
  const pointer = textOf(join(path, ".git"));
  if (!pointer?.startsWith("gitdir: ") || !entry(records)?.isDirectory()) return undefined;
  const named = resolve(path, pointer.slice("gitdir: ".length));
  const record = join(records, basename(named));
  if (!existsSync(dirname(named)) || realpathSync(dirname(named)) !== records || !entry(record)?.isDirectory()) return undefined;
  const back = textOf(join(record, "gitdir"));
  if (!back || basename(back) !== ".git") return undefined;
  const at = dirname(resolve(record, back));
  return existsSync(at) && realpathSync(at) === path ? record : undefined;
};

/**
 * `git worktree remove --force` for a worktree directly under `.sandcastle/worktrees/`, and for no other: deletes the
 * directory, uncommitted files included, and git's record of it. Throws with both in place when the worktree is locked,
 * when its `.git` file and its record do not name each other, or when either cannot be moved (a `.git` on another volume).
 * A directory already gone leaves only its record to drop.
 */
export const removeWorktree = (root: string, path: string): void => {
  if (real(dirname(path)) !== real(worktreesDir(root))) throw new Error("it is not under .sandcastle/worktrees/");
  if (!entry(path)) return pruneWorktreeRecords(root);
  const record = entry(path)?.isDirectory() ? recordOf(root, realpathSync(path)) : undefined;
  if (!record) throw new Error("its .git file and git's record of it do not name each other: inspect both before running any git command there");
  if (entry(join(record, "locked"))) throw new Error("it is locked (git worktree lock)");
  // Both are moved before either is deleted. The record goes first: the move that can fail, with nothing else touched.
  const asideRecord = moveAside(root, record);
  let aside: string;
  try {
    aside = moveAside(root, path);
  } catch (error) {
    renameSync(asideRecord, record);
    throw error;
  }
  discard(aside);
  discard(asideRecord);
};
