export type ChangeKind = "value" | "type" | "missing" | "added" | "length";

export interface Change {
	path: string;
	kind: ChangeKind;
	before: string;
	after: string;
}

export interface ApiResponse {
	/** 0 when the request itself failed. */
	status: number;
	contentType: string;
	body: string;
	ms: number;
}

export interface ApiDiff {
	changes: Change[];
	/** Differences hidden because two runs of the old code disagree there too. */
	ignored: string[];
}

/**
 * Compares old and new responses, using more runs of the old code (`controls`) to find noise.
 * Noise only hides the same kind of difference: a timestamp that varies is ignored, but the
 * same field going missing is still reported. `ignore` names fields that vary too rarely for the
 * controls to prove it, written as they appear in results: `runs[*].duration_ms`.
 */
export function diffResponses(
	before: ApiResponse,
	controls: ApiResponse[],
	after: ApiResponse,
	ignore: string[] = [],
): ApiDiff {
	const noise = new Set(controls.flatMap(control => rawDiff(before, control).map(noiseKey)));
	for (const path of ignore) noise.add(`value ${generalize(path)}`);
	const changes: Change[] = [];
	const ignored = new Set<string>();
	for (const change of rawDiff(before, after)) {
		if (noise.has(noiseKey(change))) ignored.add(generalize(change.path));
		else changes.push(change);
	}
	return { changes, ignored: [...ignored] };
}

/**
 * Marks every change in a field where any change is `unstable`. A shuffled list can put one entry in
 * the same place twice, which does not make that entry any less random.
 */
export function spreadUnstable(changes: Change[], unstable: boolean[]): boolean[] {
	const fields = new Set(changes.filter((_, index) => unstable[index]).map(change => generalize(change.path)));
	return changes.map(change => fields.has(generalize(change.path)));
}

function rawDiff(a: ApiResponse, b: ApiResponse): Change[] {
	const out: Change[] = [];
	if (a.status !== b.status) {
		out.push({ path: "HTTP status", kind: "value", before: String(a.status), after: String(b.status) });
	}
	const typeA = mediaType(a.contentType);
	const typeB = mediaType(b.contentType);
	if (typeA !== typeB) out.push({ path: "Content-Type", kind: "value", before: typeA, after: typeB });
	if (a.body === b.body) return out;
	const jsonA = parseJson(a.body);
	const jsonB = parseJson(b.body);
	if (jsonA && jsonB) walk("", jsonA.value, jsonB.value, out);
	else walk("", byLine(a.body), byLine(b.body), out);
	return out;
}

function walk(path: string, a: unknown, b: unknown, out: Change[]): void {
	if (Object.is(a, b)) return;
	const typeA = typeName(a);
	const typeB = typeName(b);
	if (typeA !== typeB) {
		out.push({ path: path || "(root)", kind: "type", before: show(a), after: show(b) });
	} else if (Array.isArray(a) && Array.isArray(b)) {
		walkArray(path, a, b, out);
	} else if (typeA === "object") {
		walkEntries(
			new Map(Object.entries(a as object)),
			new Map(Object.entries(b as object)),
			key => (path ? `${path}.${key}` : key),
			out,
		);
	} else {
		out.push({ path: path || "(root)", kind: "value", before: show(a), after: show(b) });
	}
}

function walkArray(path: string, a: unknown[], b: unknown[], out: Change[]): void {
	if (a.length !== b.length) {
		out.push({
			path: path || "(root)",
			kind: "length",
			before: `${a.length} item${a.length === 1 ? "" : "s"}`,
			after: `${b.length} item${b.length === 1 ? "" : "s"}`,
		});
	}
	const idsA = byId(a);
	const idsB = byId(b);
	if (idsA && idsB) {
		// Matching by id keeps one removed row from marking every later row as changed.
		walkEntries(idsA, idsB, id => `${path}[id=${id}]`, out);
		return;
	}
	const shared = Math.min(a.length, b.length);
	for (let i = 0; i < shared; i++) walk(`${path}[${i}]`, a[i], b[i], out);
}

function walkEntries(
	a: Map<string, unknown>,
	b: Map<string, unknown>,
	pathOf: (key: string) => string,
	out: Change[],
): void {
	for (const [key, value] of a) {
		if (b.has(key)) walk(pathOf(key), value, b.get(key), out);
		else out.push({ path: pathOf(key), kind: "missing", before: show(value), after: "missing" });
	}
	for (const [key, value] of b) {
		if (!a.has(key)) out.push({ path: pathOf(key), kind: "added", before: "not present", after: show(value) });
	}
}

function byId(items: unknown[]): Map<string, unknown> | undefined {
	const map = new Map<string, unknown>();
	for (const item of items) {
		if (typeof item !== "object" || item === null || !("id" in item)) return undefined;
		const { id } = item;
		if (typeof id !== "string" && typeof id !== "number") return undefined;
		map.set(String(id), item);
	}
	return map.size === items.length ? map : undefined;
}

/** Keyed by line number without brackets, so one noisy line never hides changes on the others. */
function byLine(body: string): Record<string, string> {
	return Object.fromEntries(body.split("\n").map((line, i) => [`line ${i + 1}`, line]));
}

function noiseKey(change: Change): string {
	return `${change.kind} ${generalize(change.path)}`;
}

/** `entries[id=7].at` and `entries[id=9].at` are the same field for noise purposes. */
function generalize(path: string): string {
	return path.replace(/\[[^\]]*\]/g, "[*]");
}

function parseJson(body: string): { value: unknown } | undefined {
	try {
		return { value: JSON.parse(body) };
	} catch {
		return undefined;
	}
}

function mediaType(contentType: string): string {
	return contentType.split(";")[0]?.trim() || "none";
}

function typeName(value: unknown): string {
	if (value === null) return "null";
	return Array.isArray(value) ? "array" : typeof value;
}

function show(value: unknown): string {
	const text = JSON.stringify(value) ?? "undefined";
	return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}
