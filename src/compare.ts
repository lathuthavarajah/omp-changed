import { Browser, type Shot } from "./browser";
import type { Config } from "./config";
import { AppCopy, StartError } from "./copies";
import { DatabaseTemplate } from "./database";
import { type ApiDiff, type ApiResponse, type Change, diffResponses } from "./diff";
import type { ImageDiff } from "./image-diff";
import { type DiffFile, Patch } from "./patch";
import type { Snapshot } from "./snapshot";
import { type Cause, traceCauses } from "./trace";

/**
 * Copies of the old code whose only job is to reveal noise. With one, a value that varies between
 * runs slips through whenever two runs agree by chance; a second makes that much rarer. New-code
 * copies are not used for this, because they would hide edits that make results random.
 */
const CONTROLS = 2;

/**
 * Controls start and are read this much later than the other copies. Without the gap, all old
 * copies can show the same second while the new one shows the next, and clocks look like changes.
 */
const CONTROL_OFFSET_MS = 1100;

/** Tracing gives up on narrowing further after this many versions of the app. */
const MAX_TRIALS = 40;
const TRIALS_AT_ONCE = 3;
/** Extra runs of the new code, to find changes that vary on their own. */
const REPEATS = 2;

export interface PageItem {
	kind: "page";
	id: string;
	path: string;
	changed: boolean;
	diff: ImageDiff;
	textRemoved: string[];
	textAdded: string[];
	requests: string[];
	images: { before: string; after: string };
}

export interface ApiItem {
	kind: "api";
	id: string;
	path: string;
	changed: boolean;
	diff: ApiDiff;
	before: ApiResponse;
	after: ApiResponse;
}

export type Item = PageItem | ApiItem;

/** Which edits caused which changes. Filled in while it runs. */
export interface Trace {
	status: "running" | "done" | "failed";
	trials: number;
	/** `changes` holds ids from `changeIds`; `pieces` index into `Result.diff`. */
	causes: Cause[];
	/** Changes that come out differently each time the new code runs, so no edit can be singled out. */
	unstable: string[];
	/** The trial limit was reached, so some causes may include edits that do not matter. */
	limited: boolean;
	error?: string;
}

/** What the old code and its controls returned, kept to judge trial versions by the same rules. */
type Evidence =
	| { item: PageItem; before: Shot; controls: Shot[]; after: Shot }
	| { item: ApiItem; before: ApiResponse; controls: ApiResponse[] };

export interface Result {
	before: Snapshot;
	after: Snapshot;
	diff: DiffFile[];
	trace?: Trace;
	items: Item[];
	/** Set when the new code does not build or start; `items` is empty then. */
	startError?: string;
	urls: { before: string; after: string };
	finishedAt: number;
}

/** One before/after comparison. The two copies stay up after `run` so they can be opened by hand. */
export class Comparison {
	#copies: AppCopy[] = [];
	#template: DatabaseTemplate | undefined;
	#patch: Patch | undefined;
	/** The running old version, whose files are used to undo edits. */
	#old: AppCopy | undefined;
	#evidence: Evidence[] = [];
	#browser: Browser | undefined;
	#stopped = false;

	constructor(
		private readonly root: string,
		private readonly config: Config,
		private readonly onStep: (step: string) => void,
	) {}

	async run(before: Snapshot, after: Snapshot): Promise<Result> {
		try {
			return await this.#run(before, after);
		} catch (error) {
			await this.stop();
			throw error;
		}
	}

	async stop(): Promise<void> {
		this.#stopped = true;
		const copies = this.#copies.splice(0);
		const browser = this.#browser;
		this.#browser = undefined;
		await Promise.allSettled([...copies.map(copy => copy.stop()), browser?.close()]);
		const template = this.#template;
		this.#template = undefined;
		await template?.drop();
	}

	/** Synchronous, for process exit. Folders and databases are left behind. */
	killNow(): void {
		for (const copy of this.#copies) copy.killNow();
	}

	async #run(before: Snapshot, after: Snapshot): Promise<Result> {
		const { config, root } = this;
		const patch = await Patch.between(root, before.commit, after.commit);
		this.#patch = patch;
		const result: Result = {
			before,
			after,
			diff: patch.files,
			items: [],
			urls: { before: "", after: "" },
			finishedAt: 0,
		};

		this.#step("Copying code and data");
		if (config.database) this.#template = await DatabaseTemplate.create(config.database.url);
		const old = await this.#prepare("before", before.commit);
		this.#old = old;
		const controls: AppCopy[] = [];
		for (let i = 0; i < CONTROLS; i++) controls.push(await this.#prepare("control", before.commit));
		const fresh = await this.#prepare("after", after.commit);

		this.#step("Starting old and new versions");
		const later = async <T>(work: () => Promise<T>) => {
			await Bun.sleep(CONTROL_OFFSET_MS);
			return work();
		};
		const [freshStart, ...oldStarts] = await Promise.allSettled([
			fresh.start(),
			old.start(),
			...controls.map(control => later(() => control.start())),
		]);
		for (const start of oldStarts) if (start.status === "rejected") throw start.reason;
		if (freshStart.status === "rejected") {
			if (!(freshStart.reason instanceof StartError)) throw freshStart.reason;
			await this.stop();
			return { ...result, startError: freshStart.reason.message, finishedAt: Date.now() };
		}
		result.urls = { before: old.url, after: fresh.url };

		const paths = new Set(config.requests);
		if (config.pages.length) {
			const browser = await Browser.launch();
			this.#browser = browser;
			for (const path of config.pages) {
				this.#step(`Taking screenshots of ${path}`);
				const [a, b, ...noise] = await Promise.all([
					browser.shoot(old.url + path, config),
					browser.shoot(fresh.url + path, config),
					...controls.map(control => later(() => browser.shoot(control.url + path, config))),
				]);
				const diff = await browser.diff({ before: a.png, controls: noise.map(shot => shot.png), after: b.png });
				const item = pageItem(path, a, noise, b, diff);
				for (const request of item.requests) paths.add(request);
				result.items.push(item);
				this.#evidence.push({ item, before: a, controls: noise, after: b });
			}
			this.#browser = undefined;
			await browser.close();
		}
		const responses: { path: string; before: ApiResponse; after: ApiResponse }[] = [];
		for (const path of paths) {
			this.#step(`Comparing GET ${path}`);
			const [a, b] = await Promise.all([get(old.url + path, config.headers), get(fresh.url + path, config.headers)]);
			responses.push({ path, before: a, after: b });
		}
		await Bun.sleep(CONTROL_OFFSET_MS);
		for (const { path, before: a, after: b } of responses) {
			this.#step(`Checking GET ${path} for noise`);
			const noise = await Promise.all(controls.map(control => get(control.url + path, config.headers)));
			const diff = diffResponses(a, noise, b, config.ignore);
			const item: ApiItem = {
				kind: "api",
				id: `api:${path}`,
				path,
				changed: diff.changes.length > 0,
				diff,
				before: a,
				after: b,
			};
			result.items.push(item);
			this.#evidence.push({ item, before: a, controls: noise });
		}

		this.#copies = this.#copies.filter(copy => !controls.includes(copy));
		await Promise.all(controls.map(control => control.stop()));
		return { ...result, finishedAt: Date.now() };
	}

	/** Works out which edits caused each change, updating `result.trace` as it goes. Never rejects. */
	async trace(result: Result): Promise<void> {
		const patch = this.#patch;
		const changes = new Set(result.items.flatMap(changeIds));
		if (!patch?.pieceCount || !changes.size) return;
		const trace: Trace = { status: "running", trials: 0, causes: [], unstable: [], limited: false };
		result.trace = trace;
		try {
			if (patch.pieceCount > 1) {
				if (result.items.some(item => item.changed && item.kind === "page")) this.#browser = await Browser.launch();
				// Undoing nothing: whatever still looks different varies on its own.
				trace.trials += REPEATS;
				const repeats = await Promise.all(Array.from({ length: REPEATS }, () => this.#tryVersion(result, [])));
				trace.unstable = [...new Set(repeats.flatMap(altered => [...(altered ?? [])]))];
				for (const change of trace.unstable) changes.delete(change);
			}
			const slots = Array.from({ length: TRIALS_AT_ONCE }, () => Promise.resolve());
			let turn = 0;
			const seen = new Map<string, Promise<Set<string> | undefined>>();
			await traceCauses(
				patch.pieceCount,
				changes,
				undone => {
					const key = undone.join();
					const known = seen.get(key);
					if (known) return known;
					if (trace.trials >= MAX_TRIALS) {
						trace.limited = true;
						return Promise.resolve(undefined);
					}
					trace.trials++;
					const slot = turn++ % TRIALS_AT_ONCE;
					const trial = slots[slot]!.then(() => this.#tryVersion(result, undone));
					slots[slot] = trial.then(
						() => {},
						() => {},
					);
					seen.set(key, trial);
					return trial;
				},
				cause => trace.causes.push(cause),
			);
			trace.status = "done";
		} catch (error) {
			trace.status = "failed";
			trace.error = error instanceof Error ? error.message : String(error);
		} finally {
			const browser = this.#browser;
			this.#browser = undefined;
			await browser?.close();
		}
	}

	/**
	 * Runs the new code with some pieces undone. Returns the changes that look different in it, or
	 * undefined if it does not run or fails in a way neither the old nor the new code does: undoing half
	 * of a rename breaks the app, which says nothing about what caused a change.
	 */
	async #tryVersion({ after }: Result, undone: number[]): Promise<Set<string> | undefined> {
		const { config } = this;
		let copy: AppCopy | undefined;
		try {
			copy = await this.#prepare("trial", after.commit);
			if (this.#patch && this.#old) await this.#patch.undo(undone, copy.dir, this.#old.dir);
			await copy.start();
			const altered = new Set<string>();
			for (const evidence of this.#evidence) {
				const { item } = evidence;
				if (!item.changed) continue;
				let same: boolean[];
				if ("after" in evidence) {
					const browser = this.#browser;
					if (!browser) throw new Error("Comparison stopped");
					const shot = await browser.shoot(copy.url + item.path, config);
					const known = [...evidence.before.failures, ...evidence.after.failures];
					if (shot.failures.some(failure => !known.includes(failure))) return undefined;
					const { boxes, ignored } = evidence.item.diff;
					const { altered: different } = await browser.diff({
						before: evidence.after.png,
						controls: [],
						after: shot.png,
						ignored,
						within: boxes,
					});
					const text = diffText(
						evidence.before.text,
						evidence.controls.map(control => control.text),
						shot.text,
					);
					same = [
						...different.map(value => !value),
						...stillListed(evidence.item.textRemoved, text.removed),
						...stillListed(evidence.item.textAdded, text.added),
					];
				} else {
					const response = await get(copy.url + item.path, config.headers);
					if (![evidence.before.status, evidence.item.after.status].includes(response.status)) return undefined;
					const { changes } = diffResponses(evidence.before, evidence.controls, response, config.ignore);
					const key = (change: Change) => `${change.kind} ${change.path} ${change.after}`;
					same = stillListed(evidence.item.diff.changes.map(key), changes.map(key));
				}
				for (const [index, id] of changeIds(item).entries()) if (!same[index]) altered.add(id);
			}
			return altered;
		} catch (error) {
			if (!this.#stopped && error instanceof StartError) return undefined;
			throw error;
		} finally {
			this.#copies = this.#copies.filter(other => other !== copy);
			await copy?.stop();
		}
	}

	async #prepare(name: AppCopy["name"], commit: string): Promise<AppCopy> {
		if (this.#stopped) throw new Error("Comparison stopped");
		const copy = new AppCopy(name, this.root, this.config);
		this.#copies.push(copy);
		await copy.prepare(commit, this.#template);
		return copy;
	}

	#step(step: string): void {
		if (this.#stopped) throw new Error("Comparison stopped");
		this.onStep(step);
	}
}

/** One id per visible change. The page builds the same ids to link a change to its cause. */
export function changeIds(item: Item): string[] {
	if (item.kind === "api") return item.diff.changes.map((_, i) => `${item.id}#row:${i}`);
	return [
		...item.diff.boxes.map((_, i) => `${item.id}#box:${i}`),
		...item.textRemoved.map((_, i) => `${item.id}#gone:${i}`),
		...item.textAdded.map((_, i) => `${item.id}#new:${i}`),
	];
}

/** For each wanted entry, whether `found` still has it as many times. */
function stillListed(wanted: string[], found: string[]): boolean[] {
	const count = (list: string[], entry: string) => list.filter(other => other === entry).length;
	return wanted.map(entry => count(found, entry) >= count(wanted, entry));
}

function pageItem(path: string, before: Shot, controls: Shot[], after: Shot, diff: ImageDiff): PageItem {
	const { removed, added } = diffText(
		before.text,
		controls.map(shot => shot.text),
		after.text,
	);
	return {
		kind: "page",
		id: `page:${path}`,
		path,
		// Text catches real changes that sit inside an ignored area or below the screenshot limit.
		changed: diff.boxes.length + removed.length + added.length > 0,
		diff,
		textRemoved: removed,
		textAdded: added,
		requests: [...new Set([...before.requests, ...after.requests])],
		images: { before: before.png, after: after.png },
	};
}

/** Visible lines that came or went. Lines shaped like known noise (same text, other digits) are dropped. */
export function diffText(before: string, controls: string[], after: string): { removed: string[]; added: string[] } {
	const shape = (line: string) => line.replace(/\d+/g, "#");
	const noise = new Set(
		controls.flatMap(control => [...missingFrom(before, control), ...missingFrom(control, before)]).map(shape),
	);
	const real = (lines: string[]) => lines.filter(line => !noise.has(shape(line)));
	return { removed: real(missingFrom(before, after)), added: real(missingFrom(after, before)) };
}

function missingFrom(a: string, b: string): string[] {
	const counts = new Map<string, number>();
	for (const line of linesOf(b)) counts.set(line, (counts.get(line) ?? 0) + 1);
	return linesOf(a).filter(line => {
		const left = counts.get(line) ?? 0;
		if (left > 0) counts.set(line, left - 1);
		return left === 0;
	});
}

function linesOf(text: string): string[] {
	return text
		.split(/[\n\t]/)
		.map(line => line.trim())
		.filter(Boolean);
}

async function get(url: string, headers: Record<string, string>): Promise<ApiResponse> {
	const start = performance.now();
	try {
		const res = await fetch(url, { headers, redirect: "manual", signal: AbortSignal.timeout(30_000) });
		const body = await res.text();
		return {
			status: res.status,
			contentType: res.headers.get("content-type") ?? "",
			body,
			ms: Math.round(performance.now() - start),
		};
	} catch (error) {
		return { status: 0, contentType: "", body: String(error), ms: Math.round(performance.now() - start) };
	}
}
