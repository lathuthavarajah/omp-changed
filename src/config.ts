import { readFile } from "node:fs/promises";
import { join } from "node:path";

export const CONFIG_FILE = ".changed.json";

export interface Config {
	/** Runs once per copy, before `start`. */
	build?: string;
	/** Starts the app. Must listen on `$PORT`. */
	start: string;
	/** Extra environment. `${PORT}` is expanded. */
	env: Record<string, string>;
	/** Path polled until the app answers with a non-5xx status. */
	ready: string;
	/** Local Postgres database cloned for each copy; the clone's URL is passed in `env`. */
	database?: { url: string; env: string };
	/** Gitignored paths symlinked into each copy, e.g. `node_modules`. */
	link: string[];
	/** Gitignored paths copied into each copy, e.g. a SQLite file. */
	copy: string[];
	pages: string[];
	/** GET endpoints to compare, on top of the ones the pages call. */
	requests: string[];
	/** Headers sent with `requests`. */
	headers: Record<string, string>;
	/** Response fields whose value may differ, e.g. `runs[*].duration_ms`. Going missing is still reported. */
	ignore: string[];
	/** CSS selectors blanked in screenshots, for areas that vary on every run. */
	hide: string[];
	viewport: { width: number; height: number };
	/** Compare after every agent run that changed files. */
	auto: boolean;
	startTimeoutSeconds: number;
}

const EXAMPLE = `{ "start": "npm run dev", "pages": ["/"], "requests": ["/api/orders"] }`;

export async function loadConfig(root: string): Promise<Config> {
	let raw: string;
	try {
		raw = await readFile(join(root, CONFIG_FILE), "utf8");
	} catch {
		throw new Error(`No ${CONFIG_FILE} in ${root}. Minimal example: ${EXAMPLE}`);
	}
	return parseConfig(raw);
}

export function parseConfig(raw: string): Config {
	const c = JSON.parse(raw) as Partial<Config>;
	if (typeof c.start !== "string" || !c.start.trim()) throw new Error(`${CONFIG_FILE}: "start" is required`);
	const pages = c.pages ?? [];
	const requests = c.requests ?? [];
	if (pages.length + requests.length === 0) {
		throw new Error(`${CONFIG_FILE}: list at least one entry in "pages" or "requests"`);
	}
	for (const path of [...pages, ...requests]) {
		if (!path.startsWith("/")) throw new Error(`${CONFIG_FILE}: "${path}" must start with "/"`);
	}
	if (c.database) {
		if (!c.database.url || !c.database.env) throw new Error(`${CONFIG_FILE}: "database" needs "url" and "env"`);
		assertLocalPostgres(c.database.url);
	}
	return {
		build: c.build,
		start: c.start,
		env: c.env ?? {},
		ready: c.ready ?? "/",
		database: c.database,
		link: c.link ?? [],
		copy: c.copy ?? [],
		pages,
		requests,
		headers: c.headers ?? {},
		ignore: c.ignore ?? [],
		hide: c.hide ?? [],
		viewport: c.viewport ?? { width: 1440, height: 900 },
		auto: c.auto ?? false,
		startTimeoutSeconds: c.startTimeoutSeconds ?? 120,
	};
}

/** Clones are created on the source's server, so a remote URL would create databases on it. */
function assertLocalPostgres(raw: string): void {
	const url = new URL(raw);
	if (!/^postgres(ql)?:$/.test(url.protocol)) throw new Error(`${CONFIG_FILE}: only Postgres databases are supported`);
	const host = url.searchParams.get("host") ?? url.hostname;
	const local = host === "" || host.startsWith("/") || ["localhost", "127.0.0.1", "[::1]"].includes(host);
	if (!local) throw new Error(`${CONFIG_FILE}: refusing to clone a non-local database (${host})`);
}
