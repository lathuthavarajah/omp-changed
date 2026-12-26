import { CONFIG_FILE } from "./config";
import { run } from "./run";
import { withTempIndex } from "./snapshot";

export interface DiffLine {
	kind: " " | "+" | "-";
	/** Line number in the old file for removed lines, in the new file otherwise. */
	number: number;
	text: string;
	/** Index of the piece this line belongs to; absent on context lines. */
	piece?: number;
}

export interface DiffFile {
	path: string;
	/** Set for files that can only be undone as a whole. */
	whole?: "added" | "deleted" | "changed";
	/** The piece covering the whole file, when `whole` is set. */
	piece?: number;
	hunks: DiffLine[][];
}

/** A run of consecutive edited lines, or a whole file. The unit that can be undone on its own. */
interface Piece {
	file: RawChange;
	/** 0-based line ranges; absent for a whole file. */
	lines?: { oldStart: number; oldEnd: number; newStart: number; newEnd: number };
}

interface RawChange {
	path: string;
	status: string;
	oldMode: string;
	oldBlob: string;
	newMode: string;
	newBlob: string;
}

const DIFF_FLAGS = ["--no-renames", "--no-color", "--no-ext-diff", "--no-textconv", "--no-relative"];

/** The edits between two snapshots, split into pieces that can be undone separately. */
export class Patch {
	private constructor(
		private readonly root: string,
		private readonly after: string,
		readonly files: DiffFile[],
		private readonly pieces: Piece[],
	) {}

	get pieceCount(): number {
		return this.pieces.length;
	}

	static async between(root: string, before: string, after: string): Promise<Patch> {
		// The config is read from the working tree, so undoing an edit to it would change nothing.
		const range = [before, after, "--", ":/", `:(top,exclude)${CONFIG_FILE}`];
		const [raw, text] = await Promise.all([
			run("git", ["diff", "--raw", "-z", "--no-abbrev", ...DIFF_FLAGS, ...range], { cwd: root }),
			run("git", ["diff", "-U3", ...DIFF_FLAGS, ...range], { cwd: root }),
		]);
		const sections = text.split(/^(?=diff --git )/m).filter(Boolean);
		const files: DiffFile[] = [];
		const pieces: Piece[] = [];
		let next = 0;
		for (const change of parseRaw(raw)) {
			// A type change, such as a file becoming a symlink, is printed as a deletion plus an addition.
			const section = sections.slice(next, next + (change.status === "T" ? 2 : 1)).join("");
			next += change.status === "T" ? 2 : 1;
			const splittable = change.status === "M" && /^@@ /m.test(section);
			if (splittable) {
				files.push({ path: change.path, hunks: parseHunks(section, change, pieces) });
				continue;
			}
			const piece = pieces.push({ file: change }) - 1;
			const hunks = parseHunks(section, change, []);
			for (const line of hunks.flat()) if (line.kind !== " ") line.piece = piece;
			const whole = change.status === "A" ? "added" : change.status === "D" ? "deleted" : "changed";
			files.push({ path: change.path, whole, piece, hunks });
		}
		return new Patch(root, after, files, pieces);
	}

	/** Writes the new code with the given pieces undone as a git tree, and returns its id. */
	async undo(undone: number[]): Promise<string> {
		const byFile = Map.groupBy(
			undone.map(index => this.pieces[index]!),
			piece => piece.file,
		);
		const entries: string[] = [];
		for (const [file, pieces] of byFile) {
			const total = this.pieces.filter(piece => piece.file === file).length;
			if (pieces.length === total) {
				// Mode 0 removes the path, which is how an added file is undone.
				entries.push(`${file.oldMode} ${file.oldBlob}\t${file.path}\0`);
			} else {
				entries.push(`${file.newMode} ${await this.#withoutPieces(file, pieces)}\t${file.path}\0`);
			}
		}
		return withTempIndex(async (_index, env) => {
			const options = { cwd: this.root, env };
			await run("git", ["read-tree", this.after], options);
			await run("git", ["update-index", "-z", "--index-info"], { ...options, input: entries.join("") });
			return (await run("git", ["write-tree"], options)).trim();
		});
	}

	async #withoutPieces(file: RawChange, pieces: Piece[]): Promise<string> {
		// latin1 maps bytes one to one, so files in any encoding survive the round trip.
		const read = async (blob: string) =>
			splitLines(await run("git", ["cat-file", "blob", blob], { cwd: this.root, encoding: "latin1" }));
		const [oldLines, lines] = await Promise.all([read(file.oldBlob), read(file.newBlob)]);
		// Bottom up, so earlier line numbers stay valid.
		for (const { lines: range } of pieces.toSorted((a, b) => b.lines!.newStart - a.lines!.newStart)) {
			const { oldStart, oldEnd, newStart, newEnd } = range!;
			lines.splice(newStart, newEnd - newStart, ...oldLines.slice(oldStart, oldEnd));
		}
		const input = lines.join("");
		return (
			await run("git", ["hash-object", "-w", "--stdin"], { cwd: this.root, encoding: "latin1", input })
		).trim();
	}
}

/** Keeps line endings, so a missing final newline is undone correctly. */
function splitLines(text: string): string[] {
	return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

/** Format: `:oldmode newmode oldblob newblob status NUL path NUL`. */
function parseRaw(raw: string): RawChange[] {
	const fields = raw.split("\0");
	const changes: RawChange[] = [];
	for (let i = 0; i + 1 < fields.length; i += 2) {
		const [oldMode = "", newMode = "", oldBlob = "", newBlob = "", status = ""] = fields[i]!.slice(1).split(" ");
		changes.push({ oldMode, newMode, oldBlob, newBlob, status: status[0] ?? "", path: fields[i + 1]! });
	}
	return changes;
}

/** Reads one file's unified diff and appends each run of edited lines to `pieces`. */
function parseHunks(section: string, file: RawChange, pieces: Piece[]): DiffLine[][] {
	const hunks: DiffLine[][] = [];
	let oldLine = 0;
	let newLine = 0;
	let open: Piece | undefined;
	for (const row of section.split("\n")) {
		const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(row);
		if (header) {
			// A side with zero lines is numbered by the line before it.
			oldLine = Number(header[1]) - (header[2] === "0" ? 0 : 1);
			newLine = Number(header[3]) - (header[4] === "0" ? 0 : 1);
			hunks.push([]);
			open = undefined;
			continue;
		}
		const lines = hunks.at(-1);
		const kind = row[0];
		if (!lines || (kind !== " " && kind !== "+" && kind !== "-")) continue;
		const text = row.slice(1);
		if (kind === " ") {
			open = undefined;
			lines.push({ kind, number: newLine + 1, text });
			oldLine++;
			newLine++;
			continue;
		}
		if (!open) {
			open = { file, lines: { oldStart: oldLine, oldEnd: oldLine, newStart: newLine, newEnd: newLine } };
			pieces.push(open);
		}
		const piece = pieces.length - 1;
		if (kind === "-") {
			lines.push({ kind, number: ++oldLine, text, piece });
			open.lines!.oldEnd = oldLine;
		} else {
			lines.push({ kind, number: ++newLine, text, piece });
			open.lines!.newEnd = newLine;
		}
	}
	return hunks;
}
