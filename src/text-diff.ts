/** A visible line that came or went. */
export interface TextChange {
	kind: "gone" | "new";
	line: string;
}

/**
 * Compares the visible text of two pages. `controls` are more loads of the old page: lines shaped like
 * the ones that vary between them (same text, other digits) are dropped.
 */
export function diffText(before: string, controls: string[], after: string): TextChange[] {
	const shape = (line: string) => line.replace(/\d+/g, "#");
	const noise = new Set(
		controls.flatMap(control => [...missingFrom(before, control), ...missingFrom(control, before)]).map(shape),
	);
	const changes: TextChange[] = [
		...missingFrom(before, after).map(line => ({ kind: "gone" as const, line })),
		...missingFrom(after, before).map(line => ({ kind: "new" as const, line })),
	];
	return changes.filter(({ line }) => !noise.has(shape(line)));
}

/** The lines of `a` that `b` does not have, counting repeats. */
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
