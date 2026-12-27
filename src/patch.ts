import * as fs from "node:fs/promises";
import * as path from "node:path";
import { parseFileDiffs } from "@oh-my-pi/pi-coding-agent/commit/git/diff";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { CONFIG_FILE } from "./config";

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
	/** Where the file was before, when it moved. */
	oldPath?: string;
	/** Set for files that can only be undone as a whole. */
	whole?: "added" | "deleted" | "renamed" | "changed";
	/** The piece covering the whole file, when `whole` is set. */
	piece?: number;
	hunks: DiffLine[][];
}

/** A run of consecutive edited lines, or a whole file. The unit that can be undone on its own. */
interface Piece {
	file: DiffFile;
	/** 0-based line ranges; absent for a whole file. */
	lines?: { oldStart: number; oldEnd: number; newStart: number; newEnd: number };
}

/** The edits between two snapshots, split into pieces that can be undone separately. */
export class Patch {
	constructor(
		readonly files: DiffFile[],
		private readonly pieces: Piece[],
	) {}

	get pieceCount(): number {
		return this.pieces.length;
	}

	static async between(root: string, before: string, after: string): Promise<Patch> {
		const diff = await vcs.requireGit(root).diffText({ base: before, head: after, context: 3 });
		const files: DiffFile[] = [];
		const pieces: Piece[] = [];
		for (const { filename, content } of parseFileDiffs(diff)) {
			// The config is read from the working tree, so undoing an edit to it would change nothing.
			if (filename === CONFIG_FILE) continue;
			const previous = files.at(-1);
			if (previous?.path === filename) {
				// A type change, such as a file becoming a symlink, is printed as a deletion plus an addition.
				previous.whole = "changed";
				previous.hunks.push(...parseHunks(content, previous, []).map(lines => own(lines, previous.piece)));
				continue;
			}
			const file: DiffFile = { path: filename, hunks: [] };
			files.push(file);
			const [header = ""] = content.split(/^@@ /m, 1);
			const [, status] = /^(new|deleted) file mode/m.exec(header) ?? [];
			file.oldPath = /^rename from (.+)$/m.exec(header)?.[1];
			if (status) file.whole = status === "new" ? "added" : "deleted";
			else if (file.oldPath) file.whole = "renamed";
			else if (header.length === content.length) file.whole = "changed";
			if (file.whole) {
				file.piece = pieces.push({ file }) - 1;
				file.hunks = parseHunks(content, file, []).map(lines => own(lines, file.piece));
			} else {
				file.hunks = parseHunks(content, file, pieces);
			}
		}
		return new Patch(files, pieces);
	}

	/** Undoes the given pieces in `dir`, which holds the new code. `oldDir` holds the old code. */
	async undo(undone: number[], dir: string, oldDir: string): Promise<void> {
		const byFile = Map.groupBy(
			undone.map(index => this.pieces[index]!),
			piece => piece.file,
		);
		for (const [file, pieces] of byFile) {
			const target = path.join(dir, file.path);
			const oldPath = file.oldPath ?? file.path;
			if (pieces.length === this.pieces.filter(piece => piece.file === file).length) {
				await fs.rm(target, { force: true });
				if (file.whole === "added") continue;
				await fs.cp(path.join(oldDir, oldPath), path.join(dir, oldPath), { verbatimSymlinks: true });
				continue;
			}
			const [oldLines, lines] = await Promise.all([readLines(path.join(oldDir, oldPath)), readLines(target)]);
			// Bottom up, so earlier line numbers stay valid.
			for (const { lines: range } of pieces.toSorted((a, b) => b.lines!.newStart - a.lines!.newStart)) {
				const { oldStart, oldEnd, newStart, newEnd } = range!;
				lines.splice(newStart, newEnd - newStart, ...oldLines.slice(oldStart, oldEnd));
			}
			await fs.writeFile(target, lines.join(""), "latin1");
		}
	}
}

/** Keeps line endings, so a missing final newline is undone correctly, and bytes, whatever the encoding. */
async function readLines(file: string): Promise<string[]> {
	return (await fs.readFile(file, "latin1")).match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

function own(lines: DiffLine[], piece: number | undefined): DiffLine[] {
	return lines.map(line => (line.kind === " " ? line : { ...line, piece }));
}

/** Reads one file's unified diff and appends each run of edited lines to `pieces`. */
function parseHunks(section: string, file: DiffFile, pieces: Piece[]): DiffLine[][] {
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
