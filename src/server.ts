import { join } from "node:path";
import type { Result } from "./compare";
import { headline } from "./report";

export interface View {
	project: string;
	/** Set while a comparison runs. */
	step?: string;
	error?: string;
	/** Outcome of the last button click, e.g. "Sent to omp". */
	notice?: string;
	result?: Result;
}

export interface Actions {
	view(): View;
	reject(id: string, note: string): Promise<void>;
	accept(): Promise<void>;
	rerun(): void;
}

export interface UiServer {
	url: string;
	stop(): void;
}

/**
 * Serves the results page on loopback. The random path segment is the credential: a button here
 * starts an agent turn, so other sites open in the browser must not be able to call it.
 */
export function startServer(actions: Actions): UiServer {
	const token = crypto.randomUUID();
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			const [, given, route = "", ...rest] = new URL(req.url).pathname.split("/");
			if (given !== token) return new Response("Not found", { status: 404 });
			if (req.method === "GET") {
				if (route === "") {
					return new Response(Bun.file(join(import.meta.dir, "ui.html")), {
						headers: { "Content-Type": "text/html; charset=utf-8", "Referrer-Policy": "no-referrer" },
					});
				}
				if (route === "state") return Response.json(stateOf(actions.view()));
				if (route === "image") return image(actions.view().result, rest);
				if (route === "diff") return Response.json(actions.view().result?.diff ?? []);
			}
			if (req.method === "POST") {
				try {
					if (route === "reject") {
						const { id, note } = (await req.json()) as { id?: unknown; note?: unknown };
						await actions.reject(String(id ?? ""), String(note ?? "").trim());
					} else if (route === "accept") await actions.accept();
					else if (route === "rerun") actions.rerun();
					else return new Response("Not found", { status: 404 });
					return Response.json({ ok: true });
				} catch (error) {
					return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 409 });
				}
			}
			return new Response("Not found", { status: 404 });
		},
	});
	return { url: `http://127.0.0.1:${server.port}/${token}/`, stop: () => void server.stop(true) };
}

/** The view without image bytes and the code diff, which the page loads separately. */
function stateOf(view: View): object {
	const { result, ...rest } = view;
	if (!result) return rest;
	const items = result.items.map((item, index) => {
		if (item.kind === "api") return item;
		const { images: _images, diff, ...page } = item;
		const { cropBefore: _before, cropAfter: _after, ...shown } = diff;
		return { ...page, diff: shown, image: `image/${result.finishedAt}/${index}` };
	});
	const { diff: edited, ...summary } = result;
	return { ...rest, result: { ...summary, edited: edited.length, items, headline: headline(result) } };
}

function image(result: Result | undefined, [run, index, side]: string[]): Response {
	const item = result && String(result.finishedAt) === run ? result.items[Number(index)] : undefined;
	if (item?.kind !== "page" || (side !== "before" && side !== "after")) return new Response("Not found", { status: 404 });
	return new Response(Buffer.from(item.images[side], "base64"), {
		headers: { "Content-Type": "image/png", "Cache-Control": "private, max-age=3600" },
	});
}
