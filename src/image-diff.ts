export interface Box {
	x: number;
	y: number;
	width: number;
	height: number;
}

/** Screenshots are base64 PNGs. */
export interface ImageDiffInput {
	before: string;
	/** More screenshots of the old code. Wherever they differ from `before` is noise. */
	controls: string[];
	after: string;
	/** Areas already known to be noise. */
	ignored?: Box[];
	/** Areas to report on in `altered`. */
	within?: Box[];
}

export interface ImageDiff {
	width: number;
	height: number;
	boxes: Box[];
	/** Areas that differ between runs of the old code. */
	ignored: Box[];
	/** Bounds of all changes plus some context; the whole page when nothing changed. */
	region: Box;
	/** Base64 PNG crops of `region`, for the agent. Empty when no pixels changed. */
	cropBefore: string;
	cropAfter: string;
	/** For each `within` box, whether anything in it changed. */
	altered: boolean[];
}

/**
 * Compares screenshots inside a browser page, which already has a PNG decoder and a canvas.
 * Sent to the page as source, so it must not reference anything outside its own body.
 */
export async function diffInPage(input: ImageDiffInput): Promise<ImageDiff> {
	const TILE = 8;
	const GAP = 3;
	const THRESHOLD = 24;

	const load = async (base64: string) => {
		const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
		return createImageBitmap(new Blob([bytes], { type: "image/png" }));
	};
	const [before, after, ...controls] = await Promise.all([
		load(input.before),
		load(input.after),
		...input.controls.map(load),
	]);
	const width = Math.max(before.width, after.width, ...controls.map(image => image.width));
	const height = Math.max(before.height, after.height, ...controls.map(image => image.height));
	const pixels = (image: ImageBitmap) => {
		const context = new OffscreenCanvas(width, height).getContext("2d", { willReadFrequently: true })!;
		context.drawImage(image, 0, 0);
		return context.getImageData(0, 0, width, height).data;
	};
	const cols = Math.ceil(width / TILE);
	const rows = Math.ceil(height / TILE);
	const differingTiles = (a: Uint8ClampedArray, b: Uint8ClampedArray) => {
		const tiles = new Uint8Array(cols * rows);
		for (let y = 0; y < height; y++) {
			for (let x = 0; x < width; x++) {
				const i = (y * width + x) * 4;
				const delta =
					Math.abs(a[i]! - b[i]!) +
					Math.abs(a[i + 1]! - b[i + 1]!) +
					Math.abs(a[i + 2]! - b[i + 2]!) +
					Math.abs(a[i + 3]! - b[i + 3]!);
				if (delta > THRESHOLD) tiles[((y / TILE) | 0) * cols + ((x / TILE) | 0)] = 1;
			}
		}
		return tiles;
	};
	const near = (tiles: Uint8Array, col: number, row: number, reach: number) => {
		for (let r = Math.max(0, row - reach); r <= Math.min(rows - 1, row + reach); r++) {
			for (let c = Math.max(0, col - reach); c <= Math.min(cols - 1, col + reach); c++) {
				if (tiles[r * cols + c]) return true;
			}
		}
		return false;
	};
	/** Groups tiles at most GAP apart into one box, so a changed word is one highlight. */
	const boxesOf = (tiles: Uint8Array) => {
		const seen = new Uint8Array(tiles.length);
		const boxes: Box[] = [];
		for (let start = 0; start < tiles.length; start++) {
			if (!tiles[start] || seen[start]) continue;
			let [left, right, top, bottom] = [cols, 0, rows, 0];
			const stack = [start];
			seen[start] = 1;
			while (stack.length) {
				const tile = stack.pop()!;
				const col = tile % cols;
				const row = (tile / cols) | 0;
				left = Math.min(left, col);
				right = Math.max(right, col);
				top = Math.min(top, row);
				bottom = Math.max(bottom, row);
				for (let r = Math.max(0, row - GAP); r <= Math.min(rows - 1, row + GAP); r++) {
					for (let c = Math.max(0, col - GAP); c <= Math.min(cols - 1, col + GAP); c++) {
						const next = r * cols + c;
						if (tiles[next] && !seen[next]) {
							seen[next] = 1;
							stack.push(next);
						}
					}
				}
			}
			const x = left * TILE;
			const y = top * TILE;
			boxes.push({
				x,
				y,
				width: Math.min(width, (right + 1) * TILE) - x,
				height: Math.min(height, (bottom + 1) * TILE) - y,
			});
		}
		return boxes;
	};

	const pixelsBefore = pixels(before);
	const noise = new Uint8Array(cols * rows);
	for (const control of controls) {
		const tiles = differingTiles(pixelsBefore, pixels(control));
		for (let tile = 0; tile < tiles.length; tile++) noise[tile]! |= tiles[tile]!;
	}
	for (const box of input.ignored ?? []) {
		for (let y = box.y; y < box.y + box.height; y += TILE) {
			for (let x = box.x; x < box.x + box.width; x += TILE) noise[(y / TILE) * cols + x / TILE] = 1;
		}
	}
	const changed = differingTiles(pixelsBefore, pixels(after));
	for (let tile = 0; tile < changed.length; tile++) {
		// Noisy text varies in width, so its surroundings are as unreliable as the text itself.
		if (changed[tile] && near(noise, tile % cols, (tile / cols) | 0, GAP)) changed[tile] = 0;
	}
	const altered = (input.within ?? []).map(box => {
		for (let y = box.y; y < box.y + box.height; y += TILE) {
			for (let x = box.x; x < box.x + box.width; x += TILE) if (changed[(y / TILE) * cols + x / TILE]) return true;
		}
		return false;
	});
	const boxes = boxesOf(changed);

	let region: Box = { x: 0, y: 0, width, height };
	let cropBefore = "";
	let cropAfter = "";
	if (boxes.length) {
		const pad = 60;
		const x = Math.max(0, Math.min(...boxes.map(b => b.x)) - pad);
		const y = Math.max(0, Math.min(...boxes.map(b => b.y)) - pad);
		const w = Math.min(width, Math.max(...boxes.map(b => b.x + b.width)) + pad) - x;
		const h = Math.min(height, Math.max(...boxes.map(b => b.y + b.height)) + pad) - y;
		region = { x, y, width: w, height: h };
		const crop = async (image: ImageBitmap) => {
			const canvas = new OffscreenCanvas(w, Math.min(1200, h));
			canvas.getContext("2d")!.drawImage(image, -x, -y);
			const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: "image/png" })).arrayBuffer());
			let binary = "";
			for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
			return btoa(binary);
		};
		[cropBefore, cropAfter] = await Promise.all([crop(before), crop(after)]);
	}
	return { width, height, boxes, ignored: boxesOf(noise), region, cropBefore, cropAfter, altered };
}
