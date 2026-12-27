/** Pieces of the diff that together produce some of the observed changes. */
export interface Cause {
	pieces: number[];
	changes: string[];
}

/**
 * Runs the new code with some pieces undone and returns which changes no longer look the same,
 * or `undefined` when that version of the code does not run.
 */
export type Evaluate = (undone: number[]) => Promise<ReadonlySet<string> | undefined>;

/**
 * Finds the pieces behind each change by undoing them and seeing what goes away.
 *
 * Halves are undone at once, so edits with no visible effect are ruled out in bulk. A change that
 * neither half explains alone, because the pieces only build or only matter together, is
 * credited to the smallest group found that does. `onCause` is called as each one is found.
 */
export async function traceCauses(
	pieceCount: number,
	changes: ReadonlySet<string>,
	evaluate: Evaluate,
	onCause: (cause: Cause) => void,
): Promise<void> {
	/** Limited to `changes`, since a version can also differ in ways nobody asked about. */
	async function judge(undone: number[]): Promise<Set<string> | undefined> {
		const affected = await evaluate(undone);
		return affected && new Set([...affected].filter(change => changes.has(change)));
	}

	/** `affected` is what undoing all of `pieces` alters. Returns the changes explained within them. */
	async function explain(pieces: number[], affected: ReadonlySet<string> | undefined): Promise<Set<string>> {
		if (affected?.size === 0) return new Set();
		if (pieces.length === 1) {
			if (!affected) return new Set();
			onCause({ pieces, changes: [...affected] });
			return new Set(affected);
		}
		const middle = Math.ceil(pieces.length / 2);
		const halves = [pieces.slice(0, middle), pieces.slice(middle)];
		const found = await Promise.all(halves.map(async half => explain(half, await judge(half))));
		const explained = new Set(found.flatMap(set => [...set]));
		const rest = [...(affected ?? [])].filter(change => !explained.has(change));
		if (rest.length) {
			onCause({ pieces: await shrink(pieces, rest), changes: rest });
			for (const change of rest) explained.add(change);
		}
		return explained;
	}

	/** Drops every piece whose presence in the group makes no difference to `wanted`. */
	async function shrink(pieces: number[], wanted: string[]): Promise<number[]> {
		let group = pieces;
		for (let size = Math.floor(group.length / 2); size >= 1; size = Math.floor(size / 2)) {
			for (let start = 0; start < group.length && group.length > 1; ) {
				const without = [...group.slice(0, start), ...group.slice(start + size)];
				const affected = await judge(without);
				if (affected && wanted.every(change => affected.has(change))) group = without;
				else start += size;
			}
		}
		return group;
	}

	if (pieceCount > 0 && changes.size > 0) {
		// Undoing everything gives back the old code, so every change is known to go away.
		await explain([...Array(pieceCount).keys()], changes);
	}
}
