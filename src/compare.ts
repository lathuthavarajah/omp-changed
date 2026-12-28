import { Semaphore } from "@oh-my-pi/pi-coding-agent/task/parallel";
import { Browser } from "./browser";
import type { Config } from "./config";
import { AppCopy, StartError } from "./copies";
import { DatabaseTemplate } from "./database";
import { type ApiDiff, type ApiResponse, type Change, diffResponses, spreadUnstable } from "./diff";
import type { ImageDiff } from "./image-diff";
import { type DiffFile, Patch } from "./patch";
import type { Snapshot } from "./snapshot";
import { diffText, type TextChange } from "./text-diff";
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
	text: TextChange[];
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

/** The versions being compared. */
interface Copies {
	old: AppCopy;
	fresh: AppCopy;
	controls: AppCopy[];
}

/**
 * Looks at a changed item again in another version of the app and tells, for each of its changes,
 * whether it is no longer there. Returns undefined when that version fails in a way neither the old
 * nor the new code does: undoing half of a rename breaks the app, which says nothing about causes.
 */
type Recheck = (copy: AppCopy) => Promise<boolean[] | undefined>;

/** The user asked for the run to end, so whatever failed because of that is not worth reporting. */
export class StoppedError extends Error {
	constructor() {
		super("Comparison stopped");
	}
}

/** One before/after comparison. The two copies stay up after `run` so they can be opened by hand. */
export class Comparison {
	#copies: AppCopy[] = [];
	#template: DatabaseTemplate | undefined;
	#browser: Browser | undefined;
	#rechecks = new Map<Item, Recheck>();
	#stopped = false;
	/** What tracing needs to undo edits: the pieces, and a folder with the old code. */
	#undo: { patch: Patch; old: AppCopy } | undefined;

	constructor(
		private readonly root: string,
		private readonly config: Config,
		private readonly onStep: (step: string) => void,
	) {}

	async run(before: Snapshot, after: Snapshot): Promise<Result> {
		try {
			return await this.#run(before, after);
		} catch (error) {
			const stopped = this.#stopped;
			await this.stop();
			throw stopped ? new StoppedError() : error;
		}
	}

	async stop(): Promise<void> {
		this.#stopped = true;
		await Promise.allSettled([...this.#copies.splice(0).map(copy => copy.stop()), this.#closeBrowser()]);
		const template = this.#template;
		this.#template = undefined;
		await template?.drop();
	}

	/** Synchronous, for process exit. `omp worktree clear` removes the folders left behind. */
	killNow(): void {
		for (const copy of this.#copies) copy.killNow();
	}

	async #run(before: Snapshot, after: Snapshot): Promise<Result> {
		const { config } = this;
		this.#step("Copying code and data");
		const patch = await Patch.between(this.root, before.commit, after.commit);
		if (config.database) this.#template = await DatabaseTemplate.create(config.database.url);
		const [old, fresh, ...controls] = await Promise.all([
			this.#prepare("before", before.commit),
			this.#prepare("after", after.commit),
			...Array.from({ length: CONTROLS }, () => this.#prepare("control", before.commit)),
		]);
		this.#undo = { patch, old };

		this.#step("Starting old and new versions");
		const [freshStart, ...oldStarts] = await Promise.allSettled([
			fresh.start(),
			old.start(),
			...controls.map(control => later(() => control.start())),
		]);
		for (const start of oldStarts) if (start.status === "rejected") throw start.reason;
		const result: Result = {
			before,
			after,
			diff: patch.files,
			items: [],
			urls: { before: old.url, after: fresh.url },
			finishedAt: Date.now(),
		};
		if (freshStart.status === "rejected") {
			if (!(freshStart.reason instanceof StartError)) throw freshStart.reason;
			await this.stop();
			return { ...result, urls: { before: "", after: "" }, startError: freshStart.reason.message };
		}

		const copies: Copies = { old, fresh, controls };
		const requests = new Set(config.requests);
		if (config.pages.length) this.#browser = await Browser.launch();
		for (const path of config.pages) {
			this.#step(`Taking screenshots of ${path}`);
			const item = await this.#comparePage(path, copies);
			for (const request of item.requests) requests.add(request);
			result.items.push(item);
		}
		await this.#closeBrowser();
		this.#step("Comparing API responses");
		result.items.push(...(await Promise.all([...requests].map(path => this.#compareApi(path, copies)))));

		this.#copies = this.#copies.filter(copy => !controls.includes(copy));
		await Promise.all(controls.map(control => control.stop()));
		return { ...result, finishedAt: Date.now() };
	}

	async #comparePage(path: string, { old, fresh, controls }: Copies): Promise<PageItem> {
		const shoot = (copy: AppCopy) => this.#requireBrowser().shoot(copy.url + path, this.config);
		const [before, after, ...repeats] = await Promise.all([
			shoot(old),
			shoot(fresh),
			...controls.map(control => later(() => shoot(control))),
		]);
		const noise = repeats.map(shot => shot.text);
		const images = { before: before.png, after: after.png };
		const diff = await this.#requireBrowser().diff({ ...images, controls: repeats.map(shot => shot.png) });
		const text = diffText(before.text, noise, after.text);
		const item: PageItem = {
			kind: "page",
			id: `page:${path}`,
			path,
			// Text catches real changes that sit inside an ignored area or below the screenshot limit.
			changed: diff.boxes.length + text.length > 0,
			diff,
			text,
			requests: [...new Set([...before.requests, ...after.requests])],
			images,
		};
		const known = [...before.failures, ...after.failures];
		const { ignored, boxes: within } = diff;
		const keyOf = (change: TextChange) => `${change.kind} ${change.line}`;
		this.#rechecks.set(item, async copy => {
			const trial = await shoot(copy);
			if (trial.failures.some(failure => !known.includes(failure))) return undefined;
			const seen = { before: after.png, controls: [], after: trial.png, ignored, within };
			const { altered } = await this.#requireBrowser().diff(seen);
			return [...altered, ...lost(text.map(keyOf), diffText(before.text, noise, trial.text).map(keyOf))];
		});
		return item;
	}

	async #compareApi(path: string, { old, fresh, controls }: Copies): Promise<ApiItem> {
		const { headers, ignore } = this.config;
		const [before, after, ...noise] = await Promise.all([
			get(old.url + path, headers),
			get(fresh.url + path, headers),
			...controls.map(control => later(() => get(control.url + path, headers))),
		]);
		const diff = diffResponses(before, noise, after, ignore);
		const changed = diff.changes.length > 0;
		const item: ApiItem = { kind: "api", id: `api:${path}`, path, changed, diff, before, after };
		const keyOf = (change: Change) => `${change.kind} ${change.path} ${change.after}`;
		this.#rechecks.set(item, async copy => {
			const trial = await get(copy.url + path, headers);
			if (trial.status !== before.status && trial.status !== after.status) return undefined;
			return lost(diff.changes.map(keyOf), diffResponses(before, noise, trial, ignore).changes.map(keyOf));
		});
		return item;
	}

	/** Works out which edits caused each change, updating `result.trace` as it goes. Never rejects. */
	async trace(result: Result): Promise<void> {
		const pieceCount = this.#undo?.patch.pieceCount ?? 0;
		const changed = result.items.filter(item => item.changed);
		if (!pieceCount || !changed.length) return;
		const changes = new Set(changed.flatMap(changeIds));
		const trace: Trace = { status: "running", trials: 0, causes: [], unstable: [], limited: false };
		result.trace = trace;
		const slots = new Semaphore(TRIALS_AT_ONCE);
		const evaluate = async (undone: number[]) => {
			trace.trials++;
			await slots.acquire();
			try {
				return await this.#tryVersion(result.after.commit, undone, changed);
			} finally {
				slots.release();
			}
		};
		const seen = new Map<string, Promise<Set<string> | undefined>>();
		try {
			if (pieceCount > 1) {
				if (changed.some(item => item.kind === "page")) this.#browser = await Browser.launch();
				// Undoing nothing: whatever still looks different varies on its own.
				const repeats = await Promise.all(Array.from({ length: REPEATS }, () => evaluate([])));
				const varied = new Set(repeats.flatMap(altered => [...(altered ?? [])]));
				trace.unstable = changed.flatMap(item => {
					const ids = changeIds(item);
					const unstable = ids.map(id => varied.has(id));
					const spread = item.kind === "api" ? spreadUnstable(item.diff.changes, unstable) : unstable;
					return ids.filter((_, index) => spread[index]);
				});
				for (const change of trace.unstable) changes.delete(change);
			}
			await traceCauses(
				pieceCount,
				changes,
				async undone => {
					const key = undone.join();
					if (!seen.has(key)) {
						trace.limited ||= trace.trials >= MAX_TRIALS;
						if (trace.limited) return undefined;
						seen.set(key, evaluate(undone));
					}
					return seen.get(key);
				},
				cause => trace.causes.push(cause),
			);
			trace.status = "done";
		} catch (error) {
			trace.status = "failed";
			trace.error = error instanceof Error ? error.message : String(error);
		} finally {
			await this.#closeBrowser();
		}
	}

	/** Runs the new code with some pieces undone. Returns the ids of changes that are gone, or undefined if it breaks. */
	async #tryVersion(commit: string, undone: number[], changed: Item[]): Promise<Set<string> | undefined> {
		let copy: AppCopy | undefined;
		try {
			copy = await this.#prepare("trial", commit);
			await this.#undo?.patch.undo(undone, copy.dir, this.#undo.old.dir);
			await copy.start();
			const gone = new Set<string>();
			for (const item of changed) {
				const altered = await this.#rechecks.get(item)?.(copy);
				if (!altered) return undefined;
				for (const [index, id] of changeIds(item).entries()) if (altered[index]) gone.add(id);
			}
			return gone;
		} catch (error) {
			if (!this.#stopped && error instanceof StartError) return undefined;
			throw error;
		} finally {
			this.#copies = this.#copies.filter(other => other !== copy);
			await copy?.stop();
		}
	}

	async #prepare(name: AppCopy["name"], commit: string): Promise<AppCopy> {
		if (this.#stopped) throw new StoppedError();
		const copy = new AppCopy(name, this.root, this.config);
		this.#copies.push(copy);
		await copy.prepare(commit, this.#template);
		return copy;
	}

	#requireBrowser(): Browser {
		if (!this.#browser) throw new StoppedError();
		return this.#browser;
	}

	async #closeBrowser(): Promise<void> {
		const browser = this.#browser;
		this.#browser = undefined;
		await browser?.close();
	}

	#step(step: string): void {
		if (this.#stopped) throw new StoppedError();
		this.onStep(step);
	}
}

/** One id per visible change. The page builds the same ids to link a change to its cause. */
export function changeIds(item: Item): string[] {
	const count = item.kind === "api" ? item.diff.changes.length : item.diff.boxes.length + item.text.length;
	return Array.from({ length: count }, (_, index) => `${item.id}#${index}`);
}

async function later<T>(work: () => Promise<T>): Promise<T> {
	await Bun.sleep(CONTROL_OFFSET_MS);
	return work();
}

/** For each wanted entry, whether `found` no longer has it as many times. */
function lost(wanted: string[], found: string[]): boolean[] {
	const count = (list: string[], entry: string) => list.filter(other => other === entry).length;
	return wanted.map(entry => count(found, entry) < count(wanted, entry));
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
