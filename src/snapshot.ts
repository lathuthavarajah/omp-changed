import { copyFile, cp, mkdir, rm, symlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { run, tempDir } from "./run";

export interface Snapshot {
	commit: string;
	tree: string;
	takenAt: number;
	label: string;
}

const IDENTITY = {
	GIT_AUTHOR_NAME: "omp-changed",
	GIT_AUTHOR_EMAIL: "omp-changed@localhost",
	GIT_COMMITTER_NAME: "omp-changed",
	GIT_COMMITTER_EMAIL: "omp-changed@localhost",
};

export async function repoRoot(cwd: string): Promise<string> {
	return (await run("git", ["rev-parse", "--show-toplevel"], { cwd })).trim();
}

/**
 * Records the working tree, including uncommitted and untracked files, as a dangling commit.
 * Works on a copy of the index, so the user's index, files and refs are never touched.
 */
export async function takeSnapshot(root: string, label: string): Promise<Snapshot> {
	return withTempIndex(async (index, env) => {
		const real = resolve(root, (await run("git", ["rev-parse", "--git-path", "index"], { cwd: root })).trim());
		// Keeps git's stat cache, so unchanged files are not hashed again.
		await copyFile(real, index).catch(() => run("git", ["read-tree", "HEAD"], { cwd: root, env }));
		await run("git", ["add", "-A"], { cwd: root, env });
		const tree = (await run("git", ["write-tree"], { cwd: root, env })).trim();
		const commit = (
			await run("git", ["commit-tree", tree, "-p", "HEAD", "-m", label], { cwd: root, env: IDENTITY })
		).trim();
		return { commit, tree, takenAt: Date.now(), label };
	});
}

export async function headSnapshot(root: string): Promise<Snapshot> {
	const out = await run("git", ["log", "-1", "--format=%H %T %ct"], { cwd: root });
	const [commit = "", tree = "", seconds = "0"] = out.trim().split(" ");
	return { commit, tree, takenAt: Number(seconds) * 1000, label: "last commit" };
}

/** Writes a snapshot's files to `dir` without registering a git worktree. */
export async function materialize(
	root: string,
	treeish: string,
	dir: string,
	extras: { link: string[]; copy: string[] },
): Promise<void> {
	await mkdir(dir, { recursive: true });
	await withTempIndex(async (_index, env) => {
		await run("git", ["read-tree", treeish], { cwd: root, env });
		await run("git", ["checkout-index", "-a", "-f", `--prefix=${dir}/`], { cwd: root, env });
	});
	for (const path of extras.link) {
		await mkdir(dirname(join(dir, path)), { recursive: true });
		await symlink(join(root, path), join(dir, path));
	}
	for (const path of extras.copy) {
		await cp(join(root, path), join(dir, path), { recursive: true });
	}
}

export function changedFiles(root: string, before: string, after: string): Promise<string[]> {
	return run("git", ["diff", "--name-only", before, after], { cwd: root }).then(out => out.split("\n").filter(Boolean));
}

/** Runs `fn` with a scratch index, so git commands in it cannot touch the user's. */
export async function withTempIndex<T>(fn: (index: string, env: Record<string, string>) => Promise<T>): Promise<T> {
	const dir = await tempDir("index");
	const index = join(dir, "index");
	try {
		return await fn(index, { GIT_INDEX_FILE: index });
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}
