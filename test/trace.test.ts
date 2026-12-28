import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { $ } from "bun";
import { Patch } from "../src/patch";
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
		await traceCauses(
			4,
			new Set(["a"]),
			async undone => new Set(undone.includes(2) ? ["a", "random"] : ["random"]),
			c => causes.push(c),
		);
		expect(causes).toEqual([{ pieces: [2], changes: ["a"] }]);
	});

	test("a single edit needs no runs", async () => {
		const { causes, runs } = await traceModel(1, ["a"], () => []);
		expect(causes).toEqual([{ pieces: [0], changes: ["a"] }]);
		expect(runs).toBe(0);
	});
});

describe("Patch", () => {
	let tmp = "";
	const at = (...parts: string[]) => path.join(tmp, ...parts);
	const commit = async (dir: string) => {
		await $`git add -A && git -c user.name=t -c user.email=t@t commit -qm x`.cwd(dir).quiet();
		return (await $`git rev-parse HEAD`.cwd(dir).text()).trim();
	};
	/** Contents of every file in `dir`, byte for byte; links are shown by target. */
	const contents = async (dir: string) => {
		const files: Record<string, string> = {};
		for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
			if (entry.name === ".git") continue;
			const file = path.join(dir, entry.name);
			files[entry.name] = entry.isSymbolicLink()
				? `-> ${await fs.readlink(file)}`
				: await fs.readFile(file, "latin1");
		}
		return files;
	};

	beforeAll(async () => {
		tmp = await fs.mkdtemp(path.join(os.tmpdir(), "omp-changed-test-"));
	});
	afterAll(() => fs.rm(tmp, { recursive: true, force: true }));

	test("undoes any subset of edits exactly", async () => {
		const old = at("old");
		await fs.mkdir(old);
		await $`git init -q`.cwd(old);
		const lines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`);
		await Bun.write(at("old/edit.txt"), `${lines.join("\n")}\n`);
		await Bun.write(at("old/gone.txt"), "bye\n");
		await Bun.write(at("old/latin.txt"), new Uint8Array([0x61, 0x0a, 0xe9, 0x0a]));
		await Bun.write(at("old/moved.txt"), "same content, long enough to be seen as a rename\n");
		await Bun.write(at("old/becomes-link.txt"), "file\n");
		await Bun.write(at("old/eof.txt"), "end\n");
		const before = await commit(old);

		// Two edits close enough to share a diff hunk, a pure insertion and a pure deletion.
		const repo = at("new");
		await fs.cp(old, repo, { recursive: true });
		const edited = ["top", ...lines];
		edited[3] = "THREE";
		edited[5] = "FIVE";
		edited.splice(11, 1);
		await Bun.write(at("new/edit.txt"), `${edited.join("\n")}\n`);
		await fs.rm(at("new/gone.txt"));
		await Bun.write(at("new/latin.txt"), new Uint8Array([0x62, 0x0a, 0xe9, 0x0a]));
		await fs.rename(at("new/moved.txt"), at("new/sp ace é.txt"));
		await fs.rm(at("new/becomes-link.txt"));
		await fs.symlink("edit.txt", at("new/becomes-link.txt"));
		await Bun.write(at("new/eof.txt"), "end");
		await Bun.write(at("new/added.bin"), new Uint8Array([0, 1, 2]));
		const after = await commit(repo);

		const patch = await Patch.between(repo, before, after);
		let copies = 0;
		const undo = async (pieces: number[]) => {
			const dir = at(`copy-${copies++}`);
			await fs.cp(repo, dir, { recursive: true, verbatimSymlinks: true });
			await patch.undo(pieces, dir, old);
			return contents(dir);
		};
		expect(await undo([...Array(patch.pieceCount).keys()])).toEqual(await contents(old));
		expect(await undo([])).toEqual(await contents(repo));

		const file = patch.files.find(f => f.path === "edit.txt")!;
		const edits = [...new Set(file.hunks.flat().flatMap(line => line.piece ?? []))];
		expect(edits).toHaveLength(4);
		const text = `${edited.join("\n")}\n`;
		expect((await undo([edits[2]!]))["edit.txt"]).toBe(text.replace("FIVE", "line 5"));
		expect((await undo([edits[0]!, edits[3]!]))["edit.txt"]).toBe(
			`${lines.join("\n")}\n`.replace("line 3", "THREE").replace("line 5", "FIVE"),
		);
	});
});
