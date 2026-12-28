import * as path from "node:path";
import type { ExtensionContext, ExtensionFactory } from "@oh-my-pi/pi-coding-agent";
import { getRepoRoot } from "@oh-my-pi/pi-coding-agent/task/worktree";
import { openPath } from "@oh-my-pi/pi-coding-agent/utils/open";
import { prompt } from "@oh-my-pi/pi-utils";
import { Comparison, type Result, StoppedError } from "./compare";
import { CONFIG_FILE, type Config, loadConfig } from "./config";
import compareBehaviorDescription from "./prompts/compare-behavior.md" with { type: "text" };
import setupPrompt from "./prompts/setup.md" with { type: "text" };
import { describeRejection, describeResult, headline } from "./report";
import { startServer, type UiServer } from "./server";
import { headSnapshot, type Snapshot, takeSnapshot } from "./snapshot";

const USAGE = "Usage: /changed [accept | reset | stop]";

const createChangedExtension: ExtensionFactory = api => {
	/** The code to compare against. Kept until accepted, so follow-up fixes still compare with the original. */
	let baseline: Snapshot | undefined;
	/** The accepted code is the current code, so the next prompt may start a fresh baseline. */
	let accepted = false;
	let comparison: Comparison | undefined;
	let running: Promise<Result> | undefined;
	let step: string | undefined;
	let error: string | undefined;
	let notice: string | undefined;
	let result: Result | undefined;
	let server: UiServer | undefined;
	let rerunAfterFix = false;
	/** Counts stop requests, so a run notices one that came before it had anything to stop. */
	let stops = 0;

	const killOnExit = () => comparison?.killNow();

	async function compare(ctx: ExtensionContext): Promise<Result> {
		running ??= (async () => {
			const stopsBefore = stops;
			error = undefined;
			notice = undefined;
			step = "Reading config";
			try {
				const root = await getRepoRoot(ctx.cwd);
				const config = await loadConfig(root);
				if (!config) throw new Error(`No ${CONFIG_FILE} in ${root}. Run /changed to create it.`);
				await comparison?.stop();
				// Before the slow parts, so a stop request during them reaches this run.
				comparison = new Comparison(root, config, next => {
					step = next;
					if (ctx.hasUI) ctx.ui.setStatus("changed", `changed: ${next}`);
				});
				if (stops !== stopsBefore) throw new StoppedError();
				const before = baseline ?? (await headSnapshot(root));
				// Pinned, so the prompt that fixes a rejected change cannot record the broken code as "before".
				baseline = before;
				accepted = false;
				const after = await takeSnapshot(root, "after");
				result = await comparison.run(before, after);
				// Not awaited: the results are useful now, and the causes appear as they are found.
				void comparison.trace(result);
				return result;
			} catch (cause) {
				if (cause instanceof StoppedError) notice = "Stopped.";
				else error = messageOf(cause);
				throw cause;
			} finally {
				step = undefined;
				running = undefined;
				if (ctx.hasUI) ctx.ui.setStatus("changed", undefined);
			}
		})();
		return running;
	}

	/** For runs nobody awaits: a rejection here would otherwise take the whole session down. */
	function compareInBackground(ctx: ExtensionContext): void {
		compare(ctx).then(
			done => ctx.ui.notify(`${headline(done)}: ${openUi(ctx)}`, "info"),
			cause => {
				if (!(cause instanceof StoppedError)) ctx.ui.notify(`Comparison failed: ${messageOf(cause)}`, "error");
			},
		);
	}

	async function accept(ctx: ExtensionContext): Promise<void> {
		if (running) throw new Error("Wait for the comparison to finish");
		if (!result || result.startError) throw new Error("There is no working comparison to accept");
		const now = await takeSnapshot(ctx.cwd, "now");
		baseline = { ...result.after, label: "last accepted version" };
		// Edits made since the comparison were never reviewed, so they must stay in the next one.
		accepted = now.tree === result.after.tree;
		result = undefined;
		notice = "Accepted. New edits will be compared with this version.";
		await comparison?.stop();
	}

	function openUi(ctx: ExtensionContext): string {
		server ??= startServer({
			view: () => ({ project: path.basename(ctx.cwd), step, error, notice, result }),
			accept: () => accept(ctx),
			rerun: () => compareInBackground(ctx),
			async reject(id, note) {
				if (running || !result) throw new Error("There is no finished comparison");
				const item = result.items.find(candidate => candidate.id === id);
				if (!item && !result.startError) throw new Error("That check is no longer in the results");
				rerunAfterFix = true;
				// `followUp` only queues when idle; omitting it starts the turn.
				await api.sendUserMessage(
					describeRejection(result, item, note),
					ctx.isIdle() ? undefined : { deliverAs: "followUp" },
				);
				notice = "Sent to omp. This page updates when the fix is done.";
			},
		});
		return server.url;
	}

	api.on("before_agent_start", async (event, ctx) => {
		if (ctx.agent.kind !== "main" || event.reason === "revive") return;
		if ((baseline && !accepted) || !(await findConfig(ctx))) return;
		try {
			baseline = await takeSnapshot(ctx.cwd, "before your prompt");
			accepted = false;
		} catch (cause) {
			ctx.ui.notify(`Could not record "before": ${messageOf(cause)}`, "warning");
		}
	});

	api.on("agent_end", async (event, ctx) => {
		if (ctx.agent.kind !== "main" || event.willContinue || event.awaitingAsyncWork || running) return;
		const config = await findConfig(ctx);
		if (!config || !(rerunAfterFix || config.auto)) return;
		const { tree } = await takeSnapshot(ctx.cwd, "now");
		if (tree === (result?.after.tree ?? baseline?.tree)) {
			if (rerunAfterFix) notice = "omp finished without changing any code.";
			rerunAfterFix = false;
			return;
		}
		rerunAfterFix = false;
		// Not awaited: handlers are cut off after 30 seconds.
		compareInBackground(ctx);
	});

	api.registerCommand("changed", {
		description: "Compare pages and API responses before and after the agent's edits",
		getArgumentCompletions: prefix =>
			["accept", "reset", "stop"].filter(v => v.startsWith(prefix)).map(value => ({ value, label: value })),
		async handler(args, ctx) {
			const action = args.trim();
			try {
				if (action === "accept") {
					await accept(ctx);
					ctx.ui.notify("Accepted", "info");
				} else if (action === "reset") {
					baseline = await takeSnapshot(ctx.cwd, "manual reset");
					accepted = false;
					ctx.ui.notify('"Before" is now the current code', "info");
				} else if (action === "stop") {
					stops++;
					await comparison?.stop();
					// The run ends a moment later; returning before that would let the next /changed join it.
					await running?.catch(() => {});
					await comparison?.stop();
					ctx.ui.notify("Stopped both copies", "info");
				} else if (action) {
					ctx.ui.notify(USAGE, "warning");
				} else {
					if (!(await loadConfig(await getRepoRoot(ctx.cwd)))) {
						// Not compared straight away: the file holds commands to run, so the user reads it first.
						ctx.ui.notify(`Setting up ${CONFIG_FILE}. Check it, then run /changed again.`, "info");
						await api.sendUserMessage(
							prompt.render(setupPrompt),
							ctx.isIdle() ? undefined : { deliverAs: "followUp" },
						);
						return;
					}
					const url = openUi(ctx);
					compareInBackground(ctx);
					ctx.ui.notify(`Comparing: ${url}`, "info");
					if (ctx.mode === "tui") openPath(url);
				}
			} catch (cause) {
				ctx.ui.notify(messageOf(cause), "error");
			}
		},
	});

	api.registerTool({
		name: "compare_behavior",
		label: "Compare Behavior",
		description: compareBehaviorDescription,
		parameters: api.zod.object({}),
		approval: "exec",
		async execute(_id, _params, signal, onUpdate, ctx) {
			const stop = () => void comparison?.stop();
			signal?.addEventListener("abort", stop, { once: true });
			try {
				onUpdate?.({ content: [{ type: "text", text: "Comparing old and new versions..." }], details: {} });
				const done = await compare(ctx);
				return { content: describeResult(done), details: { headline: headline(done) } };
			} finally {
				signal?.removeEventListener("abort", stop);
			}
		},
	});

	api.on("session_start", () => {
		process.once("exit", killOnExit);
	});

	api.on("session_shutdown", async () => {
		server?.stop();
		server = undefined;
		await comparison?.stop();
		process.off("exit", killOnExit);
	});
};

export default createChangedExtension;

/** Undefined outside a repository, or when the config is missing or broken; `/changed` reports which. */
async function findConfig(ctx: ExtensionContext): Promise<Config | undefined> {
	try {
		return await loadConfig(await getRepoRoot(ctx.cwd));
	} catch {
		return undefined;
	}
}

function messageOf(cause: unknown): string {
	return cause instanceof Error ? cause.message : String(cause);
}
