import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Patch } from "../src/patch";
import { run } from "../src/run";
import { type Cause, traceCauses } from "../src/trace";

/** Traces against a model of the app: given the undone pieces, which changes remain, or undefined if it breaks. */
async function traceModel(pieces: number, changes: string[], remaining: (undone: Set<number>) => string[] | undefined) {
	const causes: Cause[] = [];
	let runs = 0;
	await traceCauses(
		pieces,
		new Set(changes),
		async undone => {
			runs++;
			const left = remaining(new Set(undone));
			return left && new Set(changes.filter(change => !left.includes(change)));
		},
		cause => causes.push(cause),
	);
	causes.sort((a, b) => a.pieces[0]! - b.pieces[0]!);
	return { causes, runs };
}

describe("traceCauses", () => {
	test("finds separate causes and rules out unrelated edits in bulk", async () => {
		const { causes, runs } = await traceModel(32, ["a", "b"], undone => [
			...(undone.has(3) ? [] : ["a"]),
			...(undone.has(20) ? [] : ["b"]),
		]);
		expect(causes).toEqual([
			{ pieces: [3], changes: ["a"] },
			{ pieces: [20], changes: ["b"] },
		]);
		expect(runs).toBeLessThan(32);
	});

	test("credits both pieces when a change needs both", async () => {
		const { causes } = await traceModel(8, ["a"], undone => (undone.has(1) || undone.has(6) ? [] : ["a"]));
		expect(causes.map(c => c.pieces)).toEqual([[1], [6]]);
	});

	test("groups pieces when either one alone is enough", async () => {
		const { causes } = await traceModel(8, ["a"], undone => (undone.has(1) && undone.has(6) ? [] : ["a"]));
		expect(causes).toEqual([{ pieces: [1, 6], changes: ["a"] }]);
	});

	test("groups pieces that only build together", async () => {
		const { causes } = await traceModel(8, ["a"], undone =>
			undone.has(2) !== undone.has(5) ? undefined : undone.has(2) ? [] : ["a"],
		);
		expect(causes).toEqual([{ pieces: [2, 5], changes: ["a"] }]);
	});

	test("never credits differences it was not asked about", async () => {
		const causes: Cause[] = [];
		await traceCauses(4, new Set(["a"]), async undone => new Set(undone.includes(2) ? ["a", "random"] : ["random"]), c => causes.push(c));
		expect(causes).toEqual([{ pieces: [2], changes: ["a"] }]);
	});

	test("a single edit needs no runs", async () => {
		const { causes, runs } = await traceModel(1, ["a"], () => []);
		expect(causes).toEqual([{ pieces: [0], changes: ["a"] }]);
		expect(runs).toBe(0);
	});
});

describe("Patch", () => {
	let root = "";
	const git = (...args: string[]) => run("git", args, { cwd: root });
	const commit = async () => {
		await git("add", "-A");
		await git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "x", "--allow-empty");
		return (await git("rev-parse", "HEAD")).trim();
	};
	const write = (path: string, content: string | Uint8Array) => Bun.write(join(root, path), content);
	const show = (tree: string, path: string) => run("git", ["show", `${tree}:${path}`], { cwd: root, encoding: "latin1" });

	beforeAll(async () => {
		root = await mkdtemp(join(tmpdir(), "omp-changed-test-"));
		await git("init", "-q");
	});
	afterAll(() => rm(root, { recursive: true, force: true }));

	test("undoes any subset of edits exactly", async () => {
		const lines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`);
		const old = `${lines.join("\n")}\n`;
		await write("edit.txt", old);
		await write("gone.txt", "bye\n");
		await write("latin.txt", new Uint8Array([0x61, 0x0a, 0xe9, 0x0a]));
		await write("sp ace é.txt", "one\n");
		await write("eof.txt", "end\n");
		const before = await commit();

		// Two edits close enough to share a diff hunk, a pure insertion and a pure deletion.
		const edited = ["top", ...lines];
		edited[3] = "THREE";
		edited[5] = "FIVE";
		edited.splice(11, 1);
		await write("edit.txt", `${edited.join("\n")}\n`);
		await rm(join(root, "gone.txt"));
		await write("latin.txt", new Uint8Array([0x62, 0x0a, 0xe9, 0x0a]));
		await write("sp ace é.txt", "two\n");
		await write("eof.txt", "end");
		await write("new.txt", "hi\n");
		await write(".changed.json", "{}");
		const after = await commit();

		const patch = await Patch.between(root, before, after);
		expect(patch.files.map(f => f.path).sort()).toEqual(
			["edit.txt", "eof.txt", "gone.txt", "latin.txt", "new.txt", "sp ace é.txt"].sort(),
		);
		const piecesOf = (path: string) => {
			const file = patch.files.find(f => f.path === path)!;
			return [...new Set([file.piece, ...file.hunks.flat().map(l => l.piece)].filter(p => p !== undefined))];
		};
		const edits = piecesOf("edit.txt");
		expect(edits).toHaveLength(4);

		const all = [...Array(patch.pieceCount).keys()];
		const everything = await patch.undo(all);
		for (const path of ["edit.txt", "gone.txt", "latin.txt", "sp ace é.txt", "eof.txt"]) {
			expect(await show(everything, path)).toBe(await show(before, path));
		}
		expect(await git("ls-tree", "--name-only", everything)).not.toContain("new.txt");
		expect(await patch.undo([])).toBe((await git("rev-parse", `${after}^{tree}`)).trim());

		const withoutFive = await patch.undo([edits[2]!]);
		expect(await show(withoutFive, "edit.txt")).toBe(`${edited.join("\n")}\n`.replace("FIVE", "line 5"));
		const withoutEnds = await patch.undo([edits[0]!, edits[3]!]);
		expect(await show(withoutEnds, "edit.txt")).toBe(old.replace("line 3", "THREE").replace("line 5", "FIVE"));
		expect(await git("status", "--porcelain")).toBe("");
	});
});
