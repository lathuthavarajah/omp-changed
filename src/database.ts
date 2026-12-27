import { $, SQL } from "bun";

const PREFIX = "omp_changed_";
let nextId = 0;

/**
 * A clone of the user's database that no app ever connects to. Every copy starts from it, so all of
 * them see identical data even if the original changes meanwhile.
 */
export class DatabaseTemplate {
	constructor(readonly url: string) {}

	static async create(sourceUrl: string): Promise<DatabaseTemplate> {
		await dropStaleDatabases(sourceUrl);
		return new DatabaseTemplate(await cloneDatabase(sourceUrl));
	}

	/** Returns the URL of a new database with the template's contents. */
	clone(): Promise<string> {
		return cloneDatabase(this.url);
	}

	drop(): Promise<void> {
		return dropDatabase(this.url);
	}
}

export async function dropDatabase(url: string): Promise<void> {
	const name = nameOf(url);
	if (!name.startsWith(PREFIX)) throw new Error(`Refusing to drop ${name}`);
	await admin(url, sql => sql.unsafe(`DROP DATABASE IF EXISTS ${quote(name)} WITH (FORCE)`));
}

async function cloneDatabase(sourceUrl: string): Promise<string> {
	const source = nameOf(sourceUrl);
	// Carries the process id, so a later run can tell whether the owner is still alive.
	const url = withName(sourceUrl, `${PREFIX}${process.pid}_${nextId++}`);
	const target = quote(nameOf(url));
	const inUse = await admin(sourceUrl, async sql => {
		const [connection] = await sql`SELECT 1 FROM pg_stat_activity WHERE datname = ${source} LIMIT 1`;
		await sql.unsafe(`CREATE DATABASE ${target}${connection ? "" : ` TEMPLATE ${quote(source)}`}`);
		return Boolean(connection);
	});
	if (inUse) {
		// Postgres cannot copy a database with open connections, which is normal while the dev server runs.
		const script = 'pg_dump --no-owner --no-privileges "$1" | psql -q -v ON_ERROR_STOP=1 "$2"';
		const result = await $`bash -o pipefail -c ${script} clone ${sourceUrl} ${url}`.quiet().nothrow();
		if (result.exitCode !== 0) throw new Error(`Could not clone the database: ${result.stderr.toString().trim()}`);
	}
	return url;
}

/** Drops clones left behind by omp processes that were killed. */
async function dropStaleDatabases(url: string): Promise<void> {
	const rows: { datname: string }[] = await admin(
		url,
		sql => sql`SELECT datname FROM pg_database WHERE starts_with(datname, ${PREFIX})`,
	);
	for (const { datname } of rows) {
		const pid = Number(datname.slice(PREFIX.length).split("_")[0]);
		try {
			process.kill(pid, 0);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ESRCH") await dropDatabase(withName(url, datname));
		}
	}
}

async function admin<T>(url: string, use: (sql: SQL) => PromiseLike<T>): Promise<T> {
	const sql = new SQL(withName(url, "postgres"), { max: 1 });
	try {
		return await use(sql);
	} finally {
		await sql.close();
	}
}

function nameOf(url: string): string {
	return decodeURIComponent(new URL(url).pathname.slice(1));
}

function withName(url: string, name: string): string {
	return Object.assign(new URL(url), { pathname: `/${name}` }).toString();
}

function quote(identifier: string): string {
	return `"${identifier.replaceAll('"', '""')}"`;
}
