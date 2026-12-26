import { type ChildProcess, execFile, spawn } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TEMP_PREFIX = "omp-changed-";

/** Runs a command to completion and returns stdout; rejects with stderr on a non-zero exit. */
export function run(
	command: string,
	args: string[],
	options: { cwd?: string; env?: Record<string, string>; input?: string; encoding?: "utf8" | "latin1" } = {},
): Promise<string> {
	const { promise, resolve, reject } = Promise.withResolvers<string>();
	const { encoding = "utf8" } = options;
	const child = execFile(
		command,
		args,
		{ cwd: options.cwd, env: { ...process.env, ...options.env }, encoding, maxBuffer: 256 * 1024 * 1024 },
		(error, stdout, stderr) => {
			if (error) reject(new Error(`${command} ${args[0] ?? ""} failed: ${stderr.trim() || error.message}`));
			else resolve(stdout);
		},
	);
	if (options.input !== undefined) child.stdin?.end(options.input, encoding);
	return promise;
}

/**
 * Starts a command in its own process group, which dies with this process even after SIGKILL:
 * the OS closes the stdin pipe, and the watcher in the group reacts by killing the group.
 */
export function spawnTied(
	command: string,
	args: string[],
	options: { cwd?: string; env?: Record<string, string>; onOutput?: (chunk: Buffer) => void } = {},
): ChildProcess {
	const watcher = "exec 3<&0 </dev/null; { cat <&3; kill -KILL 0; } >/dev/null 2>&1 & exec 3<&-";
	const child = spawn("bash", ["-c", `${watcher}; "$@"`, "omp-changed", command, ...args], {
		cwd: options.cwd,
		env: { ...process.env, ...options.env },
		detached: true,
		stdio: options.onOutput ? ["pipe", "pipe", "pipe"] : ["pipe", "ignore", "ignore"],
	});
	if (options.onOutput) {
		child.stdout?.on("data", options.onOutput);
		child.stderr?.on("data", options.onOutput);
	}
	return child;
}

/** Signals the whole group, since `npm run dev` and `go run` leave the real server as a grandchild. */
export function killGroup(child: ChildProcess | undefined, signal: NodeJS.Signals): void {
	if (!child?.pid) return;
	try {
		process.kill(-child.pid, signal);
	} catch {
		// Already gone.
	}
}

export function exitOf(child: ChildProcess): Promise<number | null> {
	if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(child.exitCode);
	const { promise, resolve } = Promise.withResolvers<number | null>();
	child.once("exit", code => resolve(code));
	child.once("error", () => resolve(-1));
	return promise;
}

/** Named after this process, so a later run can tell whether its owner is still alive. */
export function tempDir(label: string): Promise<string> {
	return mkdtemp(join(tmpdir(), `${TEMP_PREFIX}${process.pid}-${label}-`));
}

export async function removeStaleTempDirs(): Promise<void> {
	for (const name of await readdir(tmpdir())) {
		if (name.startsWith(TEMP_PREFIX) && ownerIsGone(name.slice(TEMP_PREFIX.length).split("-")[0])) {
			await rm(join(tmpdir(), name), { recursive: true, force: true });
		}
	}
}

export function ownerIsGone(pidText: string | undefined): boolean {
	const pid = Number(pidText);
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ESRCH";
	}
}
