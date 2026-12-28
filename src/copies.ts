import * as path from "node:path";
import { cleanupIsolation, type IsolationHandle } from "@oh-my-pi/pi-coding-agent/task/worktree";
import type { Config } from "./config";
import { type DatabaseTemplate, dropDatabase } from "./database";
import { killGroup, spawnTied, type TiedProcess } from "./process";
import { checkout, isolate } from "./snapshot";

/** The app failed to build or start; `message` carries the tail of its output. */
export class StartError extends Error {}

/** One running version of the app with its own directory, port and database. */
export class AppCopy {
	url = "";
	#isolation: IsolationHandle | undefined;
	#database: string | undefined;
	#child: TiedProcess | undefined;
	#stopped = false;

	constructor(
		readonly name: "before" | "control" | "after" | "trial",
		private readonly root: string,
		private readonly config: Config,
	) {}

	get dir(): string {
		return this.#isolation?.mergedDir ?? "";
	}

	/** Creates the files and, when the project has a database, a clone of `template`. */
	async prepare(commit: string, template: DatabaseTemplate | undefined): Promise<void> {
		try {
			this.#isolation = await isolate(this.root);
			await checkout(this.dir, commit);
			this.#database = await template?.clone();
		} finally {
			// `stop` may have run before the folder and database existed, so clean up what was just made.
			if (this.#stopped) await this.stop();
		}
	}

	async start(): Promise<void> {
		const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
		const port = String(probe.port);
		probe.stop(true);
		this.url = `http://localhost:${port}`;
		const env: Record<string, string> = { PORT: port };
		for (const [key, value] of Object.entries(this.config.env)) env[key] = value.replaceAll("${PORT}", port);
		if (this.config.database && this.#database) env[this.config.database.env] = this.#database;

		if (this.config.build) {
			const build = this.#spawn(this.config.build, env);
			const code = await build.exited;
			killGroup(build, "SIGKILL");
			if (code !== 0) throw await this.#failure("failed to build");
		}
		const child = this.#spawn(this.config.start, env);
		// Not the wall clock, which keeps running while a laptop sleeps.
		const deadline = performance.now() + this.config.startTimeoutSeconds * 1000;
		while (!(await this.#answers())) {
			if (child.exitCode !== null || child.signalCode) throw await this.#failure("exited while starting");
			if (performance.now() > deadline) throw await this.#failure(`did not answer ${this.config.ready} in time`);
			await Bun.sleep(150);
		}
	}

	async stop(): Promise<void> {
		this.#stopped = true;
		if (this.#child) {
			killGroup(this.#child, "SIGTERM");
			await Promise.race([this.#child.exited, Bun.sleep(3000)]);
			// The shell can exit before its children do; make sure the whole group is gone.
			this.killNow();
		}
		const database = this.#database;
		const isolation = this.#isolation;
		this.#database = undefined;
		this.#isolation = undefined;
		if (database) await dropDatabase(database);
		if (isolation) await cleanupIsolation(isolation);
	}

	/** Synchronous, so it can run from a process exit handler. */
	killNow(): void {
		killGroup(this.#child, "SIGKILL");
	}

	async #answers(): Promise<boolean> {
		try {
			const url = this.url + this.config.ready;
			const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(5000) });
			await response.body?.cancel();
			return response.status < 500;
		} catch {
			return false;
		}
	}

	/** Next to the copy, not in it, so the app never sees it. */
	get #log(): string {
		return path.join(path.dirname(this.dir), "app.log");
	}

	#spawn(command: string, env: Record<string, string>): TiedProcess {
		if (this.#stopped) throw new Error("Comparison stopped");
		this.#child = spawnTied(command, this.#log, this.dir, env);
		return this.#child;
	}

	async #failure(what: string): Promise<Error> {
		if (this.#stopped) return new Error("Comparison stopped");
		const log = await Bun.file(this.#log).text();
		return new StartError(`The "${this.name}" copy ${what}.\n${log.trim().slice(-3000)}`);
	}
}
