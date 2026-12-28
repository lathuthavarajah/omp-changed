import { describe, expect, test } from "bun:test";
import { parseConfig } from "../src/config";
import { type ApiResponse, diffResponses, spreadUnstable } from "../src/diff";
import { diffText } from "../src/text-diff";

const json = (value: unknown, status = 200): ApiResponse => ({
	status,
	contentType: "application/json",
	body: JSON.stringify(value),
	ms: 1,
});
const text = (body: string): ApiResponse => ({ status: 200, contentType: "text/plain", body, ms: 1 });

describe("diffResponses", () => {
	test("hides a noisy field but still reports it going missing", () => {
		const before = json({ rows: [{ id: 1, at: "a", total: 5 }] });
		const control = json({ rows: [{ id: 1, at: "b", total: 5 }] });
		expect(diffResponses(before, [control], json({ rows: [{ id: 1, at: "c", total: 5 }] }))).toEqual({
			changes: [],
			ignored: ["rows[*].at"],
		});
		const { changes } = diffResponses(before, [control], json({ rows: [{ id: 1, total: 5 }] }));
		expect(changes.map(c => [c.path, c.kind])).toEqual([["rows[id=1].at", "missing"]]);
	});

	test("noise in one row does not hide a different field in another row", () => {
		const before = json([
			{ id: 1, at: 1, total: 5 },
			{ id: 2, at: 1, total: 6 },
		]);
		const control = json([
			{ id: 1, at: 2, total: 5 },
			{ id: 2, at: 1, total: 6 },
		]);
		const after = json([
			{ id: 1, at: 3, total: 5 },
			{ id: 2, at: 4, total: 0 },
		]);
		expect(diffResponses(before, [control], after).changes.map(c => c.path)).toEqual(["[id=2].total"]);
	});

	test("a value is noise when any control disagrees, even if another matches by chance", () => {
		const { changes } = diffResponses(json({ ms: 2 }), [json({ ms: 2 }), json({ ms: 3 })], json({ ms: 1 }));
		expect(changes).toEqual([]);
	});

	test("a removed first row is one missing row, not a change to every row", () => {
		const rows = [
			{ id: 1, v: "a" },
			{ id: 2, v: "b" },
			{ id: 3, v: "c" },
		];
		const { changes } = diffResponses(json(rows), [json(rows)], json(rows.slice(1)));
		expect(changes.map(c => c.kind)).toEqual(["length", "missing"]);
	});

	test("rows with duplicate ids are compared by position", () => {
		const { changes } = diffResponses(
			json([
				{ id: 1, v: 1 },
				{ id: 1, v: 2 },
			]),
			[
				json([
					{ id: 1, v: 1 },
					{ id: 1, v: 2 },
				]),
			],
			json([
				{ id: 1, v: 1 },
				{ id: 1, v: 3 },
			]),
		);
		expect(changes.map(c => c.path)).toEqual(["[1].v"]);
	});

	test("an ignored field may change value but not disappear", () => {
		const base = json({ runs: [{ ms: 2 }] });
		expect(diffResponses(base, [base], json({ runs: [{ ms: 1 }] }), ["runs[*].ms"]).changes).toEqual([]);
		expect(diffResponses(base, [base], json({ runs: [{}] }), ["runs[*].ms"]).changes[0]?.kind).toBe("missing");
	});

	test("one unstable entry makes the whole field unstable, but not other fields", () => {
		const base = json({ tags: ["a", "b", "c"], total: 1 });
		const { changes } = diffResponses(base, [base], json({ tags: ["b", "c", "a"], total: 2 }));
		expect(spreadUnstable(changes, [true, false, false, false])).toEqual([true, true, true, false]);
	});

	test("null, zero and missing are different", () => {
		const base = json({ total: 0 });
		expect(diffResponses(base, [base], json({ total: null })).changes[0]?.kind).toBe("type");
		expect(diffResponses(base, [base], json({})).changes[0]?.kind).toBe("missing");
	});

	test("reports a status change even when bodies match", () => {
		const base = json({});
		expect(diffResponses(base, [base], json({}, 500)).changes[0]).toMatchObject({ before: "200", after: "500" });
	});

	test("a noisy line in plain text leaves other lines checked", () => {
		const { changes } = diffResponses(text("up 1\nok 5"), [text("up 2\nok 5")], text("up 3\nok 0"));
		expect(changes.map(c => c.path)).toEqual(["line 2"]);
	});
});

test("diffText drops clock-like lines and keeps real wording changes", () => {
	expect(diffText("12:00:01\nPay now", ["12:00:02\nPay now"], "12:00:03\nSubmit")).toEqual([
		{ kind: "gone", line: "Pay now" },
		{ kind: "new", line: "Submit" },
	]);
});

test("config refuses to clone a remote database", () => {
	const config = (url: string) => JSON.stringify({ start: "x", pages: ["/"], database: { url, env: "DATABASE_URL" } });
	expect(() => parseConfig(config("postgres://db.example.com/prod"))).toThrow("non-local");
	expect(() => parseConfig(config("postgres://localhost/dev?host=db.example.com"))).toThrow("non-local");
	expect(parseConfig(config("postgres://localhost:5432/dev")).database?.env).toBe("DATABASE_URL");
});
