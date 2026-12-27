import type { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Config } from "./config";
import { exitOf, killGroup, spawnTied, tempDir } from "./run";

export interface Box {
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface Shot {
	/** Base64 PNG of the full page. */
	png: string;
	text: string;
	/** Same-origin GET paths the page fetched while loading. */
	requests: string[];
	/** Failed same-origin responses and uncaught exceptions while loading. */
	failures: string[];
}

export interface ImageDiff {
	width: number;
	height: number;
	boxes: Box[];
	/** Areas that differ between two runs of the old code. */
	ignored: Box[];
	/** Bounds of all changes plus some context; the whole page when nothing changed. */
	region: Box;
	/** Base64 PNG crops of `region`, for the agent. Empty when no pixels changed. */
	cropBefore: string;
	cropAfter: string;
}

/** The DevTools methods used here, mapped to the result fields that are read. */
interface Commands {
	"Emulation.setDeviceMetricsOverride": object;
	"Emulation.setEmulatedMedia": object;
	"Network.enable": object;
	"Page.addScriptToEvaluateOnNewDocument": object;
	"Page.captureScreenshot": { data: string };
	"Page.enable": object;
	"Page.getLayoutMetrics": { cssContentSize: { height: number } };
	"Page.navigate": { errorText?: string };
	"Runtime.enable": object;
	"Runtime.evaluate": {
		result: { value?: unknown };
		exceptionDetails?: { exception?: { description?: string } };
	};
	"Target.attachToTarget": { sessionId: string };
	"Target.createBrowserContext": { browserContextId: string };
	"Target.createTarget": { targetId: string };
	"Target.disposeBrowserContext": object;
}

type CdpEvent =
	| {
			method: "Network.requestWillBeSent";
			params: { requestId: string; type?: string; request: { url: string; method: string } };
	  }
	| { method: "Network.loadingFinished" | "Network.loadingFailed"; params: { requestId: string } }
	| { method: "Network.responseReceived"; params: { response: { url: string; status: number } } }
	| {
			method: "Runtime.exceptionThrown";
			params: { exceptionDetails: { text: string; exception?: { description?: string } } };
	  }
	| { method: "Page.loadEventFired"; params: object };

type CdpMessage =
	| { id: number; result?: unknown; error?: { message: string } }
	| (CdpEvent & { id?: undefined; sessionId?: string });

const MAX_PAGE_HEIGHT = 8000;
const QUIET_MS = 500;
const SETTLE_LIMIT_MS = 10_000;
const COMMAND_TIMEOUT_MS = 15_000;

class ChromeTimeout extends Error {}

/**
 * Script that ends animations immediately and blanks the `hide` selectors without moving anything.
 * Constructed sheets also work on pages whose CSP blocks inline styles.
 */
function pageSetup(hide: string[]): string {
	const css = [
		"*,*::before,*::after{animation-duration:0s!important;animation-delay:0s!important;animation-iteration-count:1!important;transition:none!important;caret-color:transparent!important;scroll-behavior:auto!important}",
		// One rule per selector, so a typo in one does not disable the others.
		...hide.map(selector => `${selector}{visibility:hidden!important}`),
	].join("\n");
	return `document.addEventListener("DOMContentLoaded", () => {
		const sheet = new CSSStyleSheet();
		sheet.replaceSync(${JSON.stringify(css)});
		document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
	});`;
}

export class Browser {
	#ws!: WebSocket;
	#nextId = 1;
	#pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
	#listeners = new Map<string, (event: CdpEvent) => void>();

	private constructor(
		private readonly child: ChildProcess,
		private readonly profile: string,
	) {}

	static async launch(): Promise<Browser> {
		const profile = await tempDir("chrome");
		const child = spawnTied(await findChrome(), [
			"--headless=new",
			"--remote-debugging-port=0",
			`--user-data-dir=${profile}`,
			"--no-first-run",
			"--no-default-browser-check",
			"--hide-scrollbars",
			"--force-color-profile=srgb",
			// Pages load side by side, and Chrome may stop drawing the ones it considers hidden.
			"--disable-renderer-backgrounding",
			"--disable-backgrounding-occluded-windows",
			"--disable-background-timer-throttling",
			"about:blank",
		]);
		const browser = new Browser(child, profile);
		try {
			await browser.#connect();
			return browser;
		} catch (error) {
			await browser.close();
			throw error;
		}
	}

	async shoot(url: string, options: Pick<Config, "viewport" | "hide">): Promise<Shot> {
		try {
			return await this.#shootOnce(url, options);
		} catch (error) {
			// Rarely, Chrome never answers a screenshot request. A fresh tab works.
			if (!(error instanceof ChromeTimeout)) throw error;
			return this.#shootOnce(url, options);
		}
	}

	async #shootOnce(url: string, { viewport, hide }: Pick<Config, "viewport" | "hide">): Promise<Shot> {
		return this.#withPage(async (sessionId, listen) => {
			const send = <M extends keyof Commands>(method: M, params?: object) => this.#send(method, params, sessionId);
			const origin = new URL(url).origin;
			const requests = new Set<string>();
			const failures = new Set<string>();
			const inflight = new Set<string>();
			let lastActivity = Date.now();
			let loaded = false;
			listen(event => {
				if (event.method === "Network.requestWillBeSent") {
					const { request, requestId, type } = event.params;
					// Streams never finish, so they must not hold up the screenshot.
					if (type !== "EventSource") inflight.add(requestId);
					lastActivity = Date.now();
					const target = URL.parse(request.url);
					if ((type === "XHR" || type === "Fetch") && request.method === "GET" && target?.origin === origin) {
						requests.add(target.pathname + target.search);
					}
				} else if (event.method === "Network.loadingFinished" || event.method === "Network.loadingFailed") {
					inflight.delete(event.params.requestId);
					lastActivity = Date.now();
				} else if (event.method === "Network.responseReceived") {
					const { url, status } = event.params.response;
					const target = URL.parse(url);
					if (status >= 400 && target?.origin === origin) failures.add(`${status} ${target.pathname}`);
				} else if (event.method === "Runtime.exceptionThrown") {
					const { text, exception } = event.params.exceptionDetails;
					// The first line only: the rest is a stack trace with this copy's own port in it.
					failures.add((exception?.description ?? text).split("\n")[0]!);
				} else if (event.method === "Page.loadEventFired") {
					loaded = true;
					lastActivity = Date.now();
				}
			});
			await Promise.all([send("Page.enable"), send("Network.enable"), send("Runtime.enable")]);
			await send("Emulation.setDeviceMetricsOverride", { ...viewport, deviceScaleFactor: 1, mobile: false });
			await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
			await send("Page.addScriptToEvaluateOnNewDocument", { source: pageSetup(hide) });
			const { errorText } = await send("Page.navigate", { url });
			if (errorText) throw new Error(`Could not open ${url}: ${errorText}`);

			const deadline = Date.now() + SETTLE_LIMIT_MS;
			while (Date.now() < deadline) {
				if (loaded && inflight.size === 0 && Date.now() - lastActivity > QUIET_MS) break;
				await Bun.sleep(50);
			}
			await send("Runtime.evaluate", { expression: "document.fonts.ready.then(() => {})", awaitPromise: true });
			const text = await send("Runtime.evaluate", { expression: "document.body?.innerText ?? ''", returnByValue: true });
			const { cssContentSize } = await send("Page.getLayoutMetrics");
			const height = Math.min(MAX_PAGE_HEIGHT, Math.max(viewport.height, Math.ceil(cssContentSize.height)));
			const shot = await send("Page.captureScreenshot", {
				format: "png",
				captureBeyondViewport: true,
				clip: { x: 0, y: 0, width: viewport.width, height, scale: 1 },
			});
			return { png: shot.data, text: String(text.result.value), requests: [...requests], failures: [...failures] };
		});
	}

	/** Runs in the browser because it already has a PNG decoder and a canvas. */
	async diffImages(before: string, controls: string[], after: string): Promise<ImageDiff> {
		return this.#withPage(async sessionId => {
			const result = await this.#send(
				"Runtime.evaluate",
				{
					expression: `(${diffInPage})(${JSON.stringify(before)}, ${JSON.stringify(controls)}, ${JSON.stringify(after)})`,
					awaitPromise: true,
					returnByValue: true,
				},
				sessionId,
			);
			if (result.exceptionDetails) {
				throw new Error(`Image diff failed: ${result.exceptionDetails.exception?.description ?? "unknown error"}`);
			}
			// `returnByValue` hands back exactly what `diffInPage` returned.
			return result.result.value as ImageDiff;
		});
	}

	/** For each box, whether the page looks different there from `after`. `ignored` areas do not count. */
	async alteredBoxes(after: string, trial: string, boxes: Box[], ignored: Box[]): Promise<boolean[]> {
		return this.#withPage(async sessionId => {
			const args = [after, trial, boxes, ignored].map(arg => JSON.stringify(arg)).join(", ");
			const result = await this.#send(
				"Runtime.evaluate",
				{ expression: `(${alteredInPage})(${args})`, awaitPromise: true, returnByValue: true },
				sessionId,
			);
			if (result.exceptionDetails) {
				throw new Error(`Image diff failed: ${result.exceptionDetails.exception?.description ?? "unknown error"}`);
			}
			// `returnByValue` hands back exactly what `alteredInPage` returned.
			return result.result.value as boolean[];
		});
	}

	async close(): Promise<void> {
		this.#ws?.close();
		this.killNow();
		await exitOf(this.child);
		await rm(this.profile, { recursive: true, force: true, maxRetries: 3 });
	}

	/** Synchronous, so it can run from a process exit handler. */
	killNow(): void {
		killGroup(this.child, "SIGKILL");
	}

	async #connect(): Promise<void> {
		let endpoint = "";
		let spawnError: Error | undefined;
		this.child.once("error", error => {
			spawnError = error;
		});
		const deadline = Date.now() + 20_000;
		while (!endpoint) {
			if (spawnError) throw spawnError;
			if (Date.now() > deadline) throw new Error("Chrome did not start in time");
			const file = await readFile(join(this.profile, "DevToolsActivePort"), "utf8").catch(() => "");
			const [port, path] = file.split("\n");
			if (port && path) endpoint = `ws://127.0.0.1:${port}${path}`;
			else await Bun.sleep(50);
		}
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		this.#ws = new WebSocket(endpoint);
		this.#ws.onopen = () => resolve();
		this.#ws.onerror = () => reject(new Error("Could not connect to Chrome"));
		this.#ws.onclose = () => {
			for (const { reject } of this.#pending.values()) reject(new Error("Chrome closed"));
			this.#pending.clear();
		};
		this.#ws.onmessage = event => {
			const message = JSON.parse(String(event.data)) as CdpMessage;
			if (message.id === undefined) {
				if (message.sessionId) this.#listeners.get(message.sessionId)?.(message);
				return;
			}
			const call = this.#pending.get(message.id);
			this.#pending.delete(message.id);
			if (message.error) call?.reject(new Error(message.error.message));
			else call?.resolve(message.result);
		};
		await promise;
	}

	#send<M extends keyof Commands>(method: M, params: object = {}, sessionId?: string): Promise<Commands[M]> {
		if (this.#ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error("Chrome closed"));
		const id = this.#nextId++;
		const { promise, resolve, reject } = Promise.withResolvers<Commands[M]>();
		this.#pending.set(id, { resolve: value => resolve(value as Commands[M]), reject });
		const timer = setTimeout(() => {
			this.#pending.delete(id);
			reject(new ChromeTimeout(`Chrome did not answer ${method} within ${COMMAND_TIMEOUT_MS / 1000} seconds`));
		}, COMMAND_TIMEOUT_MS);
		this.#ws.send(JSON.stringify({ id, method, params, sessionId }));
		return promise.finally(() => clearTimeout(timer));
	}

	/** Each page gets its own browser context, so cookies and storage never leak between copies. */
	async #withPage<T>(
		fn: (sessionId: string, listen: (handler: (event: CdpEvent) => void) => void) => Promise<T>,
	): Promise<T> {
		const { browserContextId } = await this.#send("Target.createBrowserContext");
		try {
			const { targetId } = await this.#send("Target.createTarget", { url: "about:blank", browserContextId });
			const { sessionId } = await this.#send("Target.attachToTarget", { targetId, flatten: true });
			try {
				return await fn(sessionId, handler => this.#listeners.set(sessionId, handler));
			} finally {
				this.#listeners.delete(sessionId);
			}
		} finally {
			await this.#send("Target.disposeBrowserContext", { browserContextId }).catch(() => {});
		}
	}
}

async function findChrome(): Promise<string> {
	const bundled = await Array.fromAsync(
		new Bun.Glob("chrome/*/*/{chrome,Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing}").scan({
			cwd: join(homedir(), ".omp/puppeteer"),
			absolute: true,
		}),
	).catch(() => []);
	const candidates = [
		process.env.CHROME_PATH,
		"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
		"/usr/bin/google-chrome",
		"/usr/bin/chromium",
		"/usr/bin/chromium-browser",
		...bundled,
	];
	const found = candidates.find(path => path && existsSync(path));
	if (!found) throw new Error("Chrome not found. Install it or set CHROME_PATH.");
	return found;
}

/** Serialized into the page, so it must not reference anything outside its own body. */
async function diffInPage(before64: string, controls64: string[], after64: string): Promise<ImageDiff> {
	const TILE = 8;
	const GAP = 3;
	const THRESHOLD = 24;

	const load = async (base64: string) => {
		const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
		return createImageBitmap(new Blob([bytes], { type: "image/png" }));
	};
	const [before, after, ...controls] = await Promise.all([load(before64), load(after64), ...controls64.map(load)]);
	const width = Math.max(before.width, after.width, ...controls.map(image => image.width));
	const height = Math.max(before.height, after.height, ...controls.map(image => image.height));
	const pixels = (image: ImageBitmap) => {
		const context = new OffscreenCanvas(width, height).getContext("2d", { willReadFrequently: true })!;
		context.drawImage(image, 0, 0);
		return context.getImageData(0, 0, width, height).data;
	};
	const cols = Math.ceil(width / TILE);
	const rows = Math.ceil(height / TILE);
	const differingTiles = (a: Uint8ClampedArray, b: Uint8ClampedArray) => {
		const tiles = new Uint8Array(cols * rows);
		for (let y = 0; y < height; y++) {
			for (let x = 0; x < width; x++) {
				const i = (y * width + x) * 4;
				const delta =
					Math.abs(a[i]! - b[i]!) +
					Math.abs(a[i + 1]! - b[i + 1]!) +
					Math.abs(a[i + 2]! - b[i + 2]!) +
					Math.abs(a[i + 3]! - b[i + 3]!);
				if (delta > THRESHOLD) tiles[((y / TILE) | 0) * cols + ((x / TILE) | 0)] = 1;
			}
		}
		return tiles;
	};
	const near = (tiles: Uint8Array, col: number, row: number, reach: number) => {
		for (let r = Math.max(0, row - reach); r <= Math.min(rows - 1, row + reach); r++) {
			for (let c = Math.max(0, col - reach); c <= Math.min(cols - 1, col + reach); c++) {
				if (tiles[r * cols + c]) return true;
			}
		}
		return false;
	};
	/** Groups tiles at most GAP apart into one box, so a changed word is one highlight. */
	const boxesOf = (tiles: Uint8Array) => {
		const seen = new Uint8Array(tiles.length);
		const boxes: Box[] = [];
		for (let start = 0; start < tiles.length; start++) {
			if (!tiles[start] || seen[start]) continue;
			let [left, right, top, bottom] = [cols, 0, rows, 0];
			const stack = [start];
			seen[start] = 1;
			while (stack.length) {
				const tile = stack.pop()!;
				const col = tile % cols;
				const row = (tile / cols) | 0;
				left = Math.min(left, col);
				right = Math.max(right, col);
				top = Math.min(top, row);
				bottom = Math.max(bottom, row);
				for (let r = Math.max(0, row - GAP); r <= Math.min(rows - 1, row + GAP); r++) {
					for (let c = Math.max(0, col - GAP); c <= Math.min(cols - 1, col + GAP); c++) {
						const next = r * cols + c;
						if (tiles[next] && !seen[next]) {
							seen[next] = 1;
							stack.push(next);
						}
					}
				}
			}
			const x = left * TILE;
			const y = top * TILE;
			boxes.push({
				x,
				y,
				width: Math.min(width, (right + 1) * TILE) - x,
				height: Math.min(height, (bottom + 1) * TILE) - y,
			});
		}
		return boxes;
	};

	const pixelsBefore = pixels(before);
	const noise = new Uint8Array(cols * rows);
	for (const control of controls) {
		const tiles = differingTiles(pixelsBefore, pixels(control));
		for (let tile = 0; tile < tiles.length; tile++) noise[tile]! |= tiles[tile]!;
	}
	const changed = differingTiles(pixelsBefore, pixels(after));
	for (let tile = 0; tile < changed.length; tile++) {
		// Noisy text varies in width, so its surroundings are as unreliable as the text itself.
		if (changed[tile] && near(noise, tile % cols, (tile / cols) | 0, GAP)) changed[tile] = 0;
	}
	const boxes = boxesOf(changed);

	let region: Box = { x: 0, y: 0, width, height };
	let cropBefore = "";
	let cropAfter = "";
	if (boxes.length) {
		const pad = 60;
		const x = Math.max(0, Math.min(...boxes.map(b => b.x)) - pad);
		const y = Math.max(0, Math.min(...boxes.map(b => b.y)) - pad);
		const w = Math.min(width, Math.max(...boxes.map(b => b.x + b.width)) + pad) - x;
		const h = Math.min(height, Math.max(...boxes.map(b => b.y + b.height)) + pad) - y;
		region = { x, y, width: w, height: h };
		const crop = async (image: ImageBitmap) => {
			const canvas = new OffscreenCanvas(w, Math.min(1200, h));
			canvas.getContext("2d")!.drawImage(image, -x, -y);
			const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: "image/png" })).arrayBuffer());
			let binary = "";
			for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
			return btoa(binary);
		};
		[cropBefore, cropAfter] = await Promise.all([crop(before), crop(after)]);
	}
	return { width, height, boxes, ignored: boxesOf(noise), region, cropBefore, cropAfter };
}

/** Serialized into the page, so it must not reference anything outside its own body. */
async function alteredInPage(after64: string, trial64: string, boxes: Box[], ignored: Box[]): Promise<boolean[]> {
	/** Same colour tolerance and noise margin as `diffInPage`. */
	const THRESHOLD = 24;
	const MARGIN = 24;

	const load = async (base64: string) => {
		const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
		const image = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
		const context = new OffscreenCanvas(image.width, image.height).getContext("2d", { willReadFrequently: true })!;
		context.drawImage(image, 0, 0);
		return context;
	};
	const [after, trial] = await Promise.all([load(after64), load(trial64)]);
	return boxes.map(box => {
		// Pixels outside a shorter page read as transparent, so a missing area counts as different.
		const a = after.getImageData(box.x, box.y, box.width, box.height).data;
		const b = trial.getImageData(box.x, box.y, box.width, box.height).data;
		for (let i = 0; i < a.length; i += 4) {
			const delta =
				Math.abs(a[i]! - b[i]!) +
				Math.abs(a[i + 1]! - b[i + 1]!) +
				Math.abs(a[i + 2]! - b[i + 2]!) +
				Math.abs(a[i + 3]! - b[i + 3]!);
			if (delta <= THRESHOLD) continue;
			const x = box.x + ((i / 4) % box.width);
			const y = box.y + Math.floor(i / 4 / box.width);
			const noisy = ignored.some(
				n => x >= n.x - MARGIN && x < n.x + n.width + MARGIN && y >= n.y - MARGIN && y < n.y + n.height + MARGIN,
			);
			if (!noisy) return true;
		}
		return false;
	});
}
