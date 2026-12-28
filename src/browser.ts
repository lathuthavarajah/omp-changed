import {
	type LaunchHeadlessOptions,
	launchHeadlessBrowser,
	removeUserDataDir,
} from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import type { Page, Browser as PuppeteerBrowser } from "puppeteer-core";
import type { Config } from "./config";
import { diffInPage, type ImageDiff, type ImageDiffInput } from "./image-diff";

export interface Shot {
	/** Base64 PNG of the full page. */
	png: string;
	text: string;
	/** Same-origin GET paths the page fetched while loading. */
	requests: string[];
	/** Failed same-origin responses and uncaught exceptions while loading. */
	failures: string[];
}

const MAX_PAGE_HEIGHT = 8000;
/** Pages that poll or stream never go quiet; they are captured after this long. */
const SETTLE_LIMIT_MS = 5000;

const FREEZE =
	"*,*::before,*::after{animation-duration:0s!important;animation-delay:0s!important;animation-iteration-count:1!important;transition:none!important;caret-color:transparent!important;scroll-behavior:auto!important}";

/** omp's headless Chromium, which exits with this process even when that is killed. */
export class Browser {
	constructor(
		private readonly browser: PuppeteerBrowser,
		private readonly profile: string | undefined,
	) {}

	static async launch(): Promise<Browser> {
		const options: LaunchHeadlessOptions = {
			headless: true,
			// Without the last two, Chrome waits for the display to refresh, and a Mac with its screen off never does.
			args: ["--force-color-profile=srgb", "--disable-gpu-vsync", "--disable-frame-rate-limit"],
		};
		// Twice, for the same reason as in `#withPage`.
		const { browser, userDataDir } = await launchHeadlessBrowser(options).catch(() => launchHeadlessBrowser(options));
		return new Browser(browser, userDataDir);
	}

	async shoot(url: string, { viewport, hide }: Pick<Config, "viewport" | "hide">): Promise<Shot> {
		return this.#withPage(async page => {
			const { origin } = new URL(url);
			const requests = new Set<string>();
			const failures = new Set<string>();
			page.on("response", response => {
				const target = URL.parse(response.url());
				if (target?.origin !== origin) return;
				if (response.status() >= 400) failures.add(`${response.status()} ${target.pathname}`);
				const request = response.request();
				if (request.method() === "GET" && ["xhr", "fetch"].includes(request.resourceType())) {
					requests.add(target.pathname + target.search);
				}
			});
			page.on("pageerror", error => {
				failures.add(error instanceof Error ? error.message : String(error));
			});
			await page.setViewport({ ...viewport, deviceScaleFactor: 1 });
			await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "reduce" }]);
			// One rule per selector, so a typo in one does not disable the others.
			const css = [FREEZE, ...hide.map(selector => `${selector}{visibility:hidden!important}`)].join("\n");
			await page.evaluateOnNewDocument(rules => {
				document.addEventListener("DOMContentLoaded", () => {
					// Constructed sheets also work on pages whose CSP blocks inline styles.
					const sheet = new CSSStyleSheet();
					sheet.replaceSync(rules);
					document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
				});
			}, css);

			await page.goto(url, { waitUntil: "load" });
			await page.waitForNetworkIdle({ idleTime: 500, timeout: SETTLE_LIMIT_MS }).catch(() => {});
			const { text, contentHeight } = await page.evaluate(async () => {
				await document.fonts.ready;
				return { text: document.body?.innerText ?? "", contentHeight: document.documentElement.scrollHeight };
			});
			const height = Math.min(MAX_PAGE_HEIGHT, Math.max(viewport.height, contentHeight));
			const png = await page.screenshot({
				encoding: "base64",
				captureBeyondViewport: true,
				clip: { x: 0, y: 0, width: viewport.width, height },
			});
			return { png, text, requests: [...requests], failures: [...failures] };
		});
	}

	diff(input: ImageDiffInput): Promise<ImageDiff> {
		return this.#withPage(page => page.evaluate(diffInPage, input));
	}

	async close(): Promise<void> {
		await this.browser.close();
		if (this.profile) await removeUserDataDir(this.profile);
	}

	/**
	 * Each page gets its own browser context, so cookies and storage never leak between copies.
	 * Tries twice: a laptop going to sleep mid-call leaves Chrome without an answer.
	 */
	#withPage<T>(use: (page: Page) => Promise<T>): Promise<T> {
		const attempt = async () => {
			const context = await this.browser.createBrowserContext();
			try {
				return await use(await context.newPage());
			} finally {
				await context.close();
			}
		};
		return attempt().catch(attempt);
	}
}
