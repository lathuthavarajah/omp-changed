import type { ChildProcess } from "node:child_process";
import { rm } from "node:fs/promises";
import { createServer } from "node:net";
import type { Config } from "./config";
import { exitOf, killGroup, ownerIsGone, removeStaleTempDirs, run, spawnTied, tempDir } from "./run";
import { materialize } from "./snapshot";

const DB_PREFIX = "omp_changed_";
const LOG_LIMIT = 16_000;
let nextId = 0;

/** The app failed to build or start; `message` carries the tail of its output. */
export class StartError extends Error {}

/** One running version of the app with its own directory, port and database. */
export class AppCopy {
	url = "";
	#dir = "";
	#database = "";
	#log = "";
	#child: ChildProcess | undefined;
	#stopped = false;

	constructor(
		readonly name: "before" | "control" | "after" | "trial",
		private readonly root: string,
		private readonly config: Config,
	) {}

	/** Creates the files and, when the project has a database, a clone of `template`. */
	async prepare(treeish: string, template: DatabaseTemplate | undefined): Promise<void> {
		try {
			this.#dir = await tempDir(this.name);
			await materialize(this.root, treeish, this.#dir, this.config);
			if (template) {
				this.#database = databaseName(this.name);
				await template.cloneTo(this.#database);
			}
		} finally {
			// `stop` may have run before the folder and database existed, so clean up what was just made.
			if (this.#stopped) await this.stop();
		}
	}

	async start(): Promise<void> {
		const port = await freePort();
		this.url = `http://localhost:${port}`;
		const env: Record<string, string> = { PORT: String(port) };
		for (const [key, value] of Object.entries(this.config.env)) env[key] = value.replaceAll("${PORT}", String(port));
		if (this.config.database) {
			env[this.config.database.env] = withDatabase(this.config.database.url, this.#database);
		}

		if (this.config.build) {
			const code = await exitOf(this.#spawn(this.config.build, env));
			killGroup(this.#child, "SIGKILL");
			if (code !== 0) throw this.#failure("failed to build");
		}
		const child = this.#spawn(this.config.start, env);
		let exited = false;
		void exitOf(child).then(() => {
			exited = true;
		});
		const deadline = Date.now() + this.config.startTimeoutSeconds * 1000;
		while (!(await this.#answers())) {
			if (this.#stopped) throw new Error("Comparison stopped");
			if (exited) throw this.#failure("exited while starting");
			if (Date.now() > deadline) throw this.#failure(`did not answer ${this.config.ready} in time`);
			await Bun.sleep(150);
		}
	}

	async stop(): Promise<void> {
		this.#stopped = true;
		const child = this.#child;
		if (child?.pid && child.exitCode === null && child.signalCode === null) {
			const gone = exitOf(child);
			killGroup(child, "SIGTERM");
			await Promise.race([gone, Bun.sleep(3000)]);
		}
		this.killNow();
		if (this.#database && this.config.database) await dropDatabase(this.config.database.url, this.#database);
		if (this.#dir) await rm(this.#dir, { recursive: true, force: true });
	}

	/** Synchronous, so it can run from a process exit handler. */
	killNow(): void {
		killGroup(this.#child, "SIGKILL");
	}

	async #answers(): Promise<boolean> {
		try {
			const res = await fetch(this.url + this.config.ready, { redirect: "manual", signal: AbortSignal.timeout(5000) });
			await res.body?.cancel();
			return res.status < 500;
		} catch {
			return false;
		}
	}

	#spawn(command: string, env: Record<string, string>): ChildProcess {
		if (this.#stopped) throw new Error("Comparison stopped");
		this.#child = spawnTied("bash", ["-c", command], {
			cwd: this.#dir,
			env,
			onOutput: chunk => {
				this.#log = (this.#log + chunk.toString()).slice(-LOG_LIMIT);
			},
		});
		return this.#child;
	}

	#failure(what: string): Error {
		if (this.#stopped) return new Error("Comparison stopped");
		return new StartError(`The "${this.name}" copy ${what}.\n${this.#log.trim().slice(-3000)}`);
	}
}

/**
 * A clone of the user's database that no app ever connects to. Every copy starts from it, so all of
 * them see identical data even if the original changes meanwhile.
 */
export class DatabaseTemplate {
	#queue: Promise<unknown> = Promise.resolve();

	private constructor(
		private readonly sourceUrl: string,
		private readonly name: string,
	) {}

	static async create(sourceUrl: string): Promise<DatabaseTemplate> {
		const name = databaseName("template");
		await cloneDatabase(sourceUrl, name);
		return new DatabaseTemplate(sourceUrl, name);
	}

	/** One at a time: Postgres may refuse to copy a database that is already being copied. */
	cloneTo(name: string): Promise<void> {
		const clone = this.#queue.then(() => cloneDatabase(withDatabase(this.sourceUrl, this.name), name));
		this.#queue = clone.catch(() => {});
		return clone;
	}

	async drop(): Promise<void> {
		await this.#queue;
		await dropDatabase(this.sourceUrl, this.name);
	}
}

/** Carries the process id, so a later run can tell whether the owner is still alive. */
function databaseName(label: string): string {
	return `${DB_PREFIX}${process.pid}_${nextId++}_${label}`;
}

/** Removes folders and database clones left behind by omp processes that were killed. */
export async function removeStale(databaseUrl: string | undefined): Promise<void> {
	await removeStaleTempDirs();
	if (!databaseUrl) return;
	const out = await psql(databaseUrl, `SELECT datname FROM pg_database WHERE datname LIKE 'omp\\_changed\\_%'`);
	for (const name of out.split("\n").filter(Boolean)) {
		if (ownerIsGone(name.slice(DB_PREFIX.length).split("_")[0])) await dropDatabase(databaseUrl, name);
	}
}

async function cloneDatabase(sourceUrl: string, name: string): Promise<void> {
	const source = decodeURIComponent(new URL(sourceUrl).pathname.slice(1));
	const literal = source.replaceAll("'", "''");
	const inUse = await psql(sourceUrl, `SELECT 1 FROM pg_stat_activity WHERE datname = '${literal}' LIMIT 1`);
	if (!inUse.trim()) {
		await psql(sourceUrl, `CREATE DATABASE "${name}" TEMPLATE "${source.replaceAll('"', '""')}"`);
		return;
	}
	// Postgres cannot copy a database with open connections, which is normal while the dev server runs.
	await psql(sourceUrl, `CREATE DATABASE "${name}"`);
	await run("bash", [
		"-c",
		'set -o pipefail; pg_dump --no-owner --no-privileges "$1" | psql -q -v ON_ERROR_STOP=1 "$2" >/dev/null',
		"clone",
		sourceUrl,
		withDatabase(sourceUrl, name),
	]);
}

async function dropDatabase(sourceUrl: string, name: string): Promise<void> {
	if (!name.startsWith(DB_PREFIX)) throw new Error(`Refusing to drop ${name}`);
	await psql(sourceUrl, `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
}

function psql(sourceUrl: string, sql: string): Promise<string> {
	return run("psql", ["-X", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-c", sql, withDatabase(sourceUrl, "postgres")]);
}

function withDatabase(sourceUrl: string, name: string): string {
	const url = new URL(sourceUrl);
	url.pathname = `/${name}`;
	return url.toString();
}

function freePort(): Promise<number> {
	const { promise, resolve, reject } = Promise.withResolvers<number>();
	const server = createServer();
	server.once("error", reject);
	server.listen(0, "127.0.0.1", () => {
		const address = server.address();
		const port = typeof address === "object" && address ? address.port : 0;
		server.close(() => resolve(port));
	});
	return promise;
}
