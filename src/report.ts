import { prompt } from "@oh-my-pi/pi-utils";
import { type ApiItem, changeIds, type Item, type PageItem, type Result } from "./compare";
import causesPrompt from "./prompts/causes.md" with { type: "text" };
import doesNotStartPrompt from "./prompts/does-not-start.md" with { type: "text" };
import looksWrongPrompt from "./prompts/looks-wrong.md" with { type: "text" };

const MAX_CHANGES = 25;
const MAX_CAUSE_LINES = 60;

export type MessagePart = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

export function headline(result: Result): string {
	if (result.startError) return "The new version does not start";
	const changed = result.items.filter(item => item.changed).length;
	if (changed === 0) return `Nothing changed across ${result.items.length} checks`;
	return `${changed} of ${result.items.length} checks changed`;
}

/** What the agent gets from the `compare_behavior` tool. */
export function describeResult(result: Result): MessagePart[] {
	if (result.startError) return [{ type: "text", text: `The new version does not start.\n\n${result.startError}` }];
	const changed = result.items.filter(item => item.changed);
	const same = result.items.filter(item => !item.changed);
	const parts: MessagePart[] = [{ type: "text", text: `${headline(result)} (before = ${result.before.label}).` }];
	for (const item of changed) parts.push(...describeItem(item, result));
	if (same.length) parts.push({ type: "text", text: `SAME: ${same.map(titleOf).join(", ")}` });
	return parts;
}

/** What the agent gets when the user clicks "Looks wrong". */
export function describeRejection(result: Result, item: Item | undefined, note: string): MessagePart[] {
	const comment = note && `My note: ${note}`;
	if (!item) {
		const log = result.startError ?? "";
		return [{ type: "text", text: prompt.render(doesNotStartPrompt, { note: comment, log }) }];
	}
	return [
		{ type: "text", text: prompt.render(looksWrongPrompt, { target: titleOf(item), note: comment }) },
		...describeItem(item, result),
		...describeCauses(item, result),
	];
}

/** The edits traced to this item so far, as diff excerpts. */
function describeCauses(item: Item, result: Result): MessagePart[] {
	const ids = new Set(changeIds(item));
	const pieces = new Set(
		result.trace?.causes.filter(cause => cause.changes.some(id => ids.has(id))).flatMap(cause => cause.pieces),
	);
	if (!pieces.size) return [];
	const excerpts: string[] = [];
	for (const file of result.diff) {
		const lines = file.hunks.flat().filter(line => line.piece !== undefined && pieces.has(line.piece));
		if (file.piece !== undefined && pieces.has(file.piece)) excerpts.push(`${file.path} (${file.whole} file)`);
		else if (lines.length) excerpts.push(`${file.path}:${lines[0]!.number}`);
		else continue;
		excerpts.push(...lines.slice(0, MAX_CAUSE_LINES).map(line => `${line.kind}${line.text}`));
		if (lines.length > MAX_CAUSE_LINES) excerpts.push(`...and ${lines.length - MAX_CAUSE_LINES} more lines`);
	}
	return [{ type: "text", text: prompt.render(causesPrompt, { edits: excerpts.join("\n") }) }];
}

function describeItem(item: Item, result: Result): MessagePart[] {
	return item.kind === "api" ? [{ type: "text", text: describeApi(item) }] : describePage(item, result);
}

function describeApi(item: ApiItem): string {
	const lines = item.diff.changes.slice(0, MAX_CHANGES).map(c => `- ${c.path}: ${c.before} -> ${c.after}`);
	const rest = item.diff.changes.length - lines.length;
	if (rest > 0) lines.push(`- ...and ${rest} more`);
	return `CHANGED: ${titleOf(item)}\n${lines.join("\n")}`;
}

function describePage(item: PageItem, result: Result): MessagePart[] {
	const lines = [`CHANGED: ${titleOf(item)}, ${item.diff.boxes.length} area(s)`];
	for (const { kind, line } of item.text.slice(0, MAX_CHANGES)) lines.push(`- text ${kind}: ${line}`);
	const causes = result.items.filter(i => i.kind === "api" && i.changed && item.requests.includes(i.path));
	if (causes.length) lines.push(`This page loads responses that also changed: ${causes.map(titleOf).join(", ")}`);
	const { cropBefore, cropAfter } = item.diff;
	if (!cropBefore) return [{ type: "text", text: lines.join("\n") }];
	lines.push("Screenshots of the changed area, before then after:");
	return [
		{ type: "text", text: lines.join("\n") },
		{ type: "image", data: cropBefore, mimeType: "image/png" },
		{ type: "image", data: cropAfter, mimeType: "image/png" },
	];
}

function titleOf(item: Item): string {
	return item.kind === "page" ? `Page ${item.path}` : `GET ${item.path}`;
}
