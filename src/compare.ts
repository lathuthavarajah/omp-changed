import { Browser, type ImageDiff, type Shot } from "./browser";
import type { Config } from "./config";
import { AppCopy, removeStale, StartError } from "./copies";
import { type ApiDiff, type ApiResponse, diffResponses } from "./diff";
import { changedFiles, type Snapshot } from "./snapshot";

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

export interface Result {
	before: Snapshot;
	after: Snapshot;
	files: string[];
	items: Item[];
	/** Set when the new code does not build or start; `items` is empty then. */
	startError?: string;
	urls: { before: string; after: string };
	finishedAt: number;
}

/** One before/after comparison. The two copies stay up after `run` so they can be opened by hand. */
export class Comparison {
	#copies: AppCopy[] = [];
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
	}

	/** Synchronous, for process exit. Folders and databases are left for `removeStale`. */
	killNow(): void {
		for (const copy of this.#copies) copy.killNow();
		this.#browser?.killNow();
	}

	async #run(before: Snapshot, after: Snapshot): Promise<Result> {
		const { config, root } = this;
		const result: Result = {
			before,
			after,
			files: await changedFiles(root, before.commit, after.commit),
			items: [],
			urls: { before: "", after: "" },
			finishedAt: 0,
		};

		this.#step("Copying code and data");
		await removeStale(config.database?.url);
		const old = await this.#prepare("before", before);
		const controls: AppCopy[] = [];
		for (let i = 0; i < CONTROLS; i++) controls.push(await this.#prepare("control", before, old));
		const fresh = await this.#prepare("after", after, old);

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
				const diff = await browser.diffImages(
					a.png,
					noise.map(shot => shot.png),
					b.png,
				);
				const item = pageItem(path, a, noise, b, diff);
				for (const request of item.requests) paths.add(request);
				result.items.push(item);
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
			result.items.push({
				kind: "api",
				id: `api:${path}`,
				path,
				changed: diff.changes.length > 0,
				diff,
				before: a,
				after: b,
			});
		}

		this.#copies = this.#copies.filter(copy => !controls.includes(copy));
		await Promise.all(controls.map(control => control.stop()));
		return { ...result, finishedAt: Date.now() };
	}

	async #prepare(name: AppCopy["name"], snapshot: Snapshot, twin?: AppCopy): Promise<AppCopy> {
		if (this.#stopped) throw new Error("Comparison stopped");
		const copy = new AppCopy(name, this.root, this.config);
		this.#copies.push(copy);
		await copy.prepare(snapshot.commit, twin);
		return copy;
	}

	#step(step: string): void {
		if (this.#stopped) throw new Error("Comparison stopped");
		this.onStep(step);
	}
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
