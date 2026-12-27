/**
 * Runs the command in its own process group, which dies with this process even after SIGKILL: the OS
 * closes the stdin pipe, and the watcher in the group reacts by killing the group.
 */
const SCRIPT =
	'exec 3<&0 </dev/null; { cat <&3; kill -KILL 0; } >/dev/null 2>&1 & exec 3<&- >>"$1" 2>&1; bash -c "$2"';

export type TiedProcess = Bun.Subprocess<"pipe", "ignore", "ignore">;

/** Starts a shell command that cannot outlive this process. Its output is appended to `log`. */
export function spawnTied(command: string, log: string, cwd: string, env: Record<string, string>): TiedProcess {
	return Bun.spawn(["bash", "-c", SCRIPT, "omp-changed", log, command], {
		cwd,
		env: { ...process.env, ...env },
		detached: true,
		stdin: "pipe",
		stdout: "ignore",
		stderr: "ignore",
	});
}

/** Signals the whole group, since `npm run dev` and `go run` leave the real server as a grandchild. */
export function killGroup(child: TiedProcess | undefined, signal: NodeJS.Signals): void {
	if (!child) return;
	try {
		process.kill(-child.pid, signal);
	} catch {
		// Already gone.
	}
}
