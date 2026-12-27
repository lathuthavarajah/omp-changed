import {
	cleanupIsolation,
	ensureIsolation,
	getRepoRoot,
	type IsolationHandle,
} from "@oh-my-pi/pi-coding-agent/task/worktree";
import * as vcs from "@oh-my-pi/pi-natives/vcs";

export interface Snapshot {
	commit: string;
	tree: string;
	takenAt: number;
	label: string;
}

const AUTHOR = { name: "omp-changed", email: "omp-changed@localhost" };
let nextId = 0;

/** A private copy of the project, including ignored files such as `node_modules` and `.env`. */
export function isolate(root: string): Promise<IsolationHandle> {
	return ensureIsolation(root, `changed-${process.pid}-${nextId++}`);
}

/**
 * Records the working tree, including uncommitted and untracked files, as a commit no branch points to.
 * Staging happens in a private copy, so the user's index, files and refs are never touched.
 */
export async function takeSnapshot(cwd: string, label: string): Promise<Snapshot> {
	const root = await getRepoRoot(cwd);
	const repo = vcs.requireGit(root);
	const isolation = await isolate(root);
	try {
		const copy = vcs.requireGit(isolation.mergedDir);
		const head = await copy.headSha();
		if (!head) throw new Error("Commit something first: there is no version to compare with");
		const edited = [...(await repo.changedFiles({})), ...(await repo.lsFiles(true, true))];
		if (edited.length) await copy.stageFiles(edited);
		const tree = await copy.writeTree();
		const commit = await copy.commitTree(tree, [head], label, AUTHOR);
		await vcs.copyGitObjects(isolation.mergedDir, root);
		return { commit, tree, takenAt: Date.now(), label };
	} finally {
		await cleanupIsolation(isolation);
	}
}

export async function headSnapshot(cwd: string): Promise<Snapshot> {
	const repo = vcs.requireGit(cwd);
	const [{ sha, author }, tree] = await Promise.all([repo.commitDetails("HEAD"), repo.resolveRef("HEAD^{tree}")]);
	return { commit: sha, tree: tree ?? "", takenAt: Date.parse(author.date ?? ""), label: "last commit" };
}

/** Makes the tracked files in an isolated copy match `commit`, leaving ignored files alone. */
export async function checkout(dir: string, commit: string): Promise<void> {
	const repo = vcs.requireGit(dir);
	// First, because a reset refuses to overwrite an untracked file that `commit` contains.
	await repo.clean({});
	await repo.reset("hard", commit);
}
