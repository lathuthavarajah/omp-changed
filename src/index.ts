import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { getRepoRoot } from "@oh-my-pi/pi-coding-agent/task/worktree";
import { openPath } from "@oh-my-pi/pi-coding-agent/utils/open";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { Comparison, type Result } from "./compare";
import { CONFIG_FILE, loadConfig } from "./config";
import { describeRejection, describeResult, headline } from "./report";
import { startServer, type UiServer } from "./server";
import { headSnapshot, type Snapshot, takeSnapshot } from "./snapshot";

const USAGE = "Usage: /changed [accept | reset | stop]";

export default function changed(pi: ExtensionAPI) {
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

	const killOnExit = () => comparison?.killNow();

	async function compare(ctx: ExtensionContext): Promise<Result> {
		running ??= (async () => {
			error = undefined;
			notice = undefined;
			step = "Reading config";
			try {
				const root = await getRepoRoot(ctx.cwd);
				const config = await loadConfig(root);
				await comparison?.stop();
				// Before the slow parts, so a stop request during them reaches this run.
				comparison = new Comparison(root, config, next => {
					step = next;
					if (ctx.hasUI) ctx.ui.setStatus("changed", `changed: ${next}`);
				});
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
				error = cause instanceof Error ? cause.message : String(cause);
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
			done => ctx.ui.notify(`${headline(done)}${server ? `: ${server.url}` : ""}`, "info"),
			cause => ctx.ui.notify(`Comparison failed: ${cause instanceof Error ? cause.message : cause}`, "error"),
		);
	}

	async function accept(ctx: ExtensionContext): Promise<void> {
		if (running) throw new Error("Wait for the comparison to finish");
		if (!result || result.startError) throw new Error("There is no working comparison to accept");
		const now = await takeSnapshot(await getRepoRoot(ctx.cwd), "now");
		baseline = { ...result.after, label: "last accepted version" };
		// Edits made since the comparison were never reviewed, so they must stay in the next one.
		accepted = now.tree === result.after.tree;
		result = undefined;
		notice = "Accepted. New edits will be compared with this version.";
		await comparison?.stop();
	}

	function openUi(ctx: ExtensionContext): string {
		server ??= startServer({
			view: () => ({ project: basename(ctx.cwd), step, error, notice, result }),
			accept: () => accept(ctx),
			rerun: () => compareInBackground(ctx),
			async reject(id, note) {
				if (running || !result) throw new Error("There is no finished comparison");
				const item = result.items.find(candidate => candidate.id === id);
				if (!item && !result.startError) throw new Error("That check is no longer in the results");
				rerunAfterFix = true;
				// `followUp` only queues when idle; omitting it starts the turn.
				await pi.sendUserMessage(
					describeRejection(result, item, note),
					ctx.isIdle() ? undefined : { deliverAs: "followUp" },
				);
				notice = "Sent to omp. This page updates when the fix is done.";
			},
		});
		return server.url;
	}

	pi.on("before_agent_start", async (event, ctx) => {
		if (ctx.agent.kind !== "main" || event.reason === "revive") return;
		if (baseline && !accepted) return;
		const root = await getRepoRoot(ctx.cwd).catch(() => undefined);
		if (!root || !existsSync(join(root, CONFIG_FILE))) return;
		try {
			baseline = await takeSnapshot(root, "before your prompt");
			accepted = false;
		} catch (cause) {
			ctx.ui.notify(`Could not record "before": ${cause instanceof Error ? cause.message : cause}`, "warning");
		}
	});

	pi.on("agent_end", async (event, ctx) => {
		if (ctx.agent.kind !== "main" || event.willContinue || event.awaitingAsyncWork || running) return;
		const root = await getRepoRoot(ctx.cwd).catch(() => undefined);
		if (!root || !existsSync(join(root, CONFIG_FILE))) return;
		if (!rerunAfterFix && !(await loadConfig(root).catch(() => undefined))?.auto) return;
		rerunAfterFix = false;
		const { tree } = await takeSnapshot(root, "now");
		if (tree === (result?.after.tree ?? baseline?.tree)) return;
		// Not awaited: handlers are cut off after 30 seconds.
		compareInBackground(ctx);
	});

	pi.registerCommand("changed", {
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
					baseline = await takeSnapshot(await getRepoRoot(ctx.cwd), "manual reset");
					accepted = false;
					ctx.ui.notify('"Before" is now the current code', "info");
				} else if (action === "stop") {
					await comparison?.stop();
					// The run ends a moment later; returning before that would let the next /changed join it.
					await running?.catch(() => {});
					await comparison?.stop();
					ctx.ui.notify("Stopped both copies", "info");
				} else if (action) {
					ctx.ui.notify(USAGE, "warning");
				} else {
					await loadConfig(await getRepoRoot(ctx.cwd));
					const url = openUi(ctx);
					compareInBackground(ctx);
					ctx.ui.notify(`Comparing: ${url}`, "info");
					if (ctx.mode === "tui") openPath(url);
				}
			} catch (cause) {
				ctx.ui.notify(cause instanceof Error ? cause.message : String(cause), "error");
			}
		},
	});

	pi.registerTool({
		name: "compare_behavior",
		label: "Compare Behavior",
		description: `Runs the app before and after your edits and reports which pages (screenshots) and GET responses changed. Use it after editing an app that has a ${CONFIG_FILE}, before saying the work is done, to catch changes you did not intend.`,
		parameters: pi.zod.object({}),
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

	pi.on("session_start", () => {
		process.once("exit", killOnExit);
	});

	pi.on("session_shutdown", async () => {
		server?.stop();
		server = undefined;
		await comparison?.stop();
		process.off("exit", killOnExit);
	});
}
