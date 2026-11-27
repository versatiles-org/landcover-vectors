// Tile every block on its own, join each zoom's blocks, then join the zooms and pack.
//
// A block tiles itself: one tippecanoe run over its land cover polygons → a small mbtiles of just its own tiles,
// which is also the block's cache entry. The tiles on a block's edge get their buffer from the block's own margin
// (lib/block.ts), so no tile needs a neighbour's polygons, and the blocks of a zoom never have to meet in one big
// file of polygons. Blocks never share a tile, so joining them is a plain copy of rows: into one mbtiles per zoom
// once its blocks are done (lib/pipeline.ts), and the zooms into one at the end, which versatiles packs.

import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual, promisify } from 'node:util';
import zlib from 'node:zlib';

import { TileSource } from '@versatiles/versatiles-rs';

import { runQuiet, runCapture, atomic } from './worldcover.ts';
import { progress, type Progress } from './progress.ts';
import { file, meta, LAYER, SCHEMA, TIPPECANOE_ARGS, TIPPECANOE_COMPACT } from '../config.ts';

const execFileAsync = promisify(execFile);

export type TileRange = { x0: number; y0: number; x1: number; y1: number }; // XYZ, x1/y1 exclusive
export type Layer = { name: typeof LAYER; file: string };

// Tile block polygons at zoom z → `out`, an mbtiles holding only the tiles of `range`. tippecanoe also writes
// tiles just outside the block, wherever the margin reaches into them; those belong to the neighbours.
export async function tileBlock(
	z: number,
	range: TileRange,
	all: Layer[],
	out: string,
	tmpdir: string,
	compact: string[] = TIPPECANOE_COMPACT, // an experiment's variant may do without (lib/block.ts)
) {
	// tippecanoe refuses a run without any geometry, so empty layers are left out: a kind the histogram saw can
	// still be gone, under OSM's sea or sieved away (z8_21_16 held nothing but no-data in the end)
	const layers: Layer[] = [];
	for (const l of all) if ((await featureCount(l.file)) > 0) layers.push(l);
	if (layers.length === 0) return emptyTileset(out);
	await atomic(out, async (tmp) => {
		await runQuiet(
			'tippecanoe',
			['-o', tmp],
			'--force',
			'--quiet',
			['-t', tmpdir],
			['-Z', z],
			['-z', z],
			TIPPECANOE_ARGS.flat(),
			compact,
			layers.map((l) => ['-L', `${l.name}:${l.file}`]).flat(),
		);
		const db = new DatabaseSync(tmp);
		try {
			const n = 2 ** z;
			// mbtiles rows count from the bottom (TMS): XYZ row y is n-1-y
			db.prepare(
				'DELETE FROM map WHERE zoom_level != ? OR tile_column < ? OR tile_column >= ? OR tile_row < ? OR tile_row >= ?',
			).run(z, range.x0, range.x1, n - range.y1, n - range.y0);
			db.exec('DELETE FROM images WHERE tile_id NOT IN (SELECT tile_id FROM map)');
		} finally {
			db.close();
		}
	});
}

// how many features the (single) layer of a vector file holds
async function featureCount(file: string): Promise<number> {
	const info = JSON.parse(await runCapture('ogrinfo', '-json', '-so', '-al', file));
	return info.layers?.[0]?.featureCount ?? 0;
}

// how many tiles a tileset holds
export function tileCount(tileset: string): number {
	const db = new DatabaseSync(tileset, { readOnly: true });
	try {
		return (db.prepare('SELECT count(*) AS n FROM tiles').get() as { n: number }).n;
	} finally {
		db.close();
	}
}

// a block with nothing to show still gets a tileset, so a rerun knows it is done
async function emptyTileset(out: string): Promise<void> {
	await atomic(out, async (tmp) => {
		const db = new DatabaseSync(tmp);
		try {
			db.exec(`CREATE TABLE metadata (name text, value text);
				CREATE TABLE tiles (zoom_level integer, tile_column integer, tile_row integer, tile_data blob);`);
		} finally {
			db.close();
		}
	});
}

// Join tilesets of disjoint tiles (a zoom's blocks, or the zooms) into one mbtiles at `out`, in the order given,
// and write its metadata: the zoom range, the bounds of the tiles, and the vector layers the inputs declare.
// False, and nothing written, if the inputs hold no tiles at all.
export async function joinTilesets(tilesets: string[], out: string): Promise<boolean> {
	if (!tilesets.some((t) => tileCount(t) > 0)) return false;
	await fs.mkdir(path.dirname(out), { recursive: true });
	await atomic(out, async (tmp) => {
		const db = new DatabaseSync(tmp);
		try {
			db.exec(`PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF;
				CREATE TABLE metadata (name text, value text);
				CREATE TABLE tiles (zoom_level integer, tile_column integer, tile_row integer, tile_data blob);
				CREATE UNIQUE INDEX tile_index ON tiles (zoom_level, tile_column, tile_row);`);
			const layers = new Map<string, { id: string; minzoom: number; maxzoom: number; fields: object }>();
			const attach = db.prepare('ATTACH DATABASE ? AS b');
			for (const ts of tilesets) {
				attach.run(ts);
				// a duplicate tile would mean two blocks claim one tile — the unique index makes that an error
				db.exec('INSERT INTO tiles SELECT zoom_level, tile_column, tile_row, tile_data FROM b.tiles');
				const json = db.prepare("SELECT value FROM b.metadata WHERE name = 'json'").get() as
					{ value: string } | undefined;
				for (const l of json ? (JSON.parse(json.value).vector_layers ?? []) : []) {
					const seen = layers.get(l.id);
					layers.set(l.id, {
						id: l.id,
						minzoom: Math.min(seen?.minzoom ?? l.minzoom, l.minzoom),
						maxzoom: Math.max(seen?.maxzoom ?? l.maxzoom, l.maxzoom),
						fields: { ...seen?.fields, ...l.fields },
					});
				}
				db.exec('DETACH DATABASE b');
			}

			const { minzoom, maxzoom } = db
				.prepare('SELECT min(zoom_level) AS minzoom, max(zoom_level) AS maxzoom FROM tiles')
				.get() as { minzoom: number; maxzoom: number };
			// bounds: the extent of the tiles over all zooms (a coarse zoom's tiles reach further than a fine one's)
			const extents = db
				.prepare(
					'SELECT zoom_level AS z, min(tile_column) AS x0, max(tile_column) AS x1, min(tile_row) AS r0, max(tile_row) AS r1 FROM tiles GROUP BY zoom_level',
				)
				.all() as { z: number; x0: number; x1: number; r0: number; r1: number }[];
			const lon = (x: number, n: number) => (x / n) * 360 - 180;
			const lat = (row: number, n: number) =>
				(Math.atan(Math.sinh(Math.PI * (1 - (2 * (n - row)) / n))) * 180) / Math.PI;
			const boxes = extents.map(({ z, x0, x1, r0, r1 }) => {
				const n = 2 ** z;
				return [lon(x0, n), lat(r0, n), lon(x1 + 1, n), lat(r1 + 1, n)];
			});
			const bounds = [
				Math.min(...boxes.map((b) => b[0])),
				Math.min(...boxes.map((b) => b[1])),
				Math.max(...boxes.map((b) => b[2])),
				Math.max(...boxes.map((b) => b[3])),
			];
			const fixed = (v: number) => v.toFixed(6);

			const insert = db.prepare('INSERT INTO metadata (name, value) VALUES (?, ?)');
			for (const [name, value] of Object.entries({
				name: meta.name,
				description: meta.description,
				attribution: meta.attribution,
				license: meta.license,
				version: meta.version,
				type: 'overlay',
				format: 'pbf',
				minzoom: String(minzoom),
				maxzoom: String(maxzoom),
				bounds: bounds.map(fixed).join(','),
				center: [(bounds[0] + bounds[2]) / 2, (bounds[1] + bounds[3]) / 2].map(fixed).join(',') + `,${minzoom}`,
				json: JSON.stringify({
					vector_layers: [...layers.values()].map((l) => ({ ...l, description: meta.layers[l.id] ?? '' })),
				}),
			}))
				insert.run(name, value);
		} finally {
			db.close();
		}
	});
	return true;
}

// Which build a container came from: its config fingerprint, the commit it was built from, and when.
export type Provenance = { fingerprint: string; commit: string | null; buildtime: Date };

// what the joined tileset knows about itself: its extent and its layers
export type Joined = { bounds: number[]; minzoom: number; maxzoom: number; vector_layers: unknown[] };

export function readJoined(mbtiles: string): Joined {
	const db = new DatabaseSync(mbtiles, { readOnly: true });
	try {
		const rows = db.prepare('SELECT name, value FROM metadata').all() as { name: string; value: string }[];
		const m = Object.fromEntries(rows.map((r) => [r.name, r.value]));
		return {
			bounds: m.bounds.split(',').map(Number),
			minzoom: Number(m.minzoom),
			maxzoom: Number(m.maxzoom),
			vector_layers: JSON.parse(m.json).vector_layers,
		};
	} finally {
		db.close();
	}
}

// The container's complete TileJSON, which pack hands to `meta_update` as the only source of its metadata:
// `meta` from config.ts, the schema, the extent and layers of the joined tileset, and the provenance, as
// `landcover:*` keys next to the `planetiler:*` ones of osm-vector.versatiles. A whole document, because a partial
// update cannot set `tile_schema`; versatiles still fills in `tile_format` and `tile_type` from the tiles.
export function containerMeta(joined: Joined, p: Provenance): Record<string, unknown> {
	return {
		tilejson: '3.0.0',
		name: meta.name,
		description: meta.description,
		attribution: meta.attribution,
		license: meta.license,
		version: meta.version,
		type: 'overlay',
		tile_schema: SCHEMA,
		bounds: joined.bounds,
		center: meta.center,
		minzoom: joined.minzoom,
		maxzoom: joined.maxzoom,
		vector_layers: joined.vector_layers,
		'landcover:fingerprint': p.fingerprint,
		...(p.commit ? { 'landcover:githash': p.commit } : {}),
		'landcover:buildtime': p.buildtime.toISOString(),
	};
}

// the commit HEAD points at, marked "-dirty" when tracked files differ from it; null outside a git checkout
export async function gitCommit(cwd = path.resolve(import.meta.dirname, '..')): Promise<string | null> {
	try {
		const git = async (...args: string[]) => (await execFileAsync('git', ['-C', cwd, ...args])).stdout.trim();
		const head = await git('rev-parse', 'HEAD');
		return (await git('status', '--porcelain', '--untracked-files=no')) ? `${head}-dirty` : head;
	} catch {
		return null;
	}
}

// The metadata of a versatiles container, read straight from the file (versatiles-spec v02): the header points at
// one JSON document, compressed like the tiles. versatiles' own `tileJson()` returns only the fields it has types
// for, without `name`, `description`, `attribution` or the `landcover:*` keys.
export async function readContainerMeta(container: string): Promise<Record<string, unknown>> {
	const fh = await fs.open(container);
	try {
		const header = Buffer.alloc(66);
		await fh.read(header, 0, 66, 0);
		if (header.toString('latin1', 0, 14) !== 'versatiles_v02')
			throw new Error(`${container}: not a versatiles v02 container`);
		const length = Number(header.readBigUInt64BE(42));
		const chunk = Buffer.alloc(length);
		await fh.read(chunk, 0, length, Number(header.readBigUInt64BE(34)));
		const decompress = [(b: Buffer) => b, zlib.gunzipSync, zlib.brotliDecompressSync][header[15]];
		if (!decompress)
			throw new Error(`${container}: metadata compressed with method ${header[15]}, which this reader doesn't know`);
		return JSON.parse(decompress(chunk).toString('utf8'));
	} finally {
		await fh.close();
	}
}

// What is wrong with a packed container's metadata, compared with the TileJSON pack handed to versatiles: every key
// as written, the tile type and format versatiles fills in, and the one layer, described and present at every zoom
// the container has. Empty when it is right.
export function containerProblems(actual: Record<string, unknown>, expected: Record<string, unknown>): string[] {
	const problems: string[] = [];
	const show = (v: unknown) => (v === undefined ? 'missing' : JSON.stringify(v));
	for (const [key, value] of Object.entries({
		...expected,
		tile_type: 'vector',
		tile_format: 'application/vnd.mapbox-vector-tile',
	})) {
		if (!isDeepStrictEqual(actual[key], value)) problems.push(`${key} is ${show(actual[key])}, not ${show(value)}`);
	}
	const layers = (actual.vector_layers ?? []) as {
		id?: string;
		description?: string;
		minzoom?: number;
		maxzoom?: number;
	}[];
	if (layers.length !== 1 || layers[0].id !== LAYER) {
		problems.push(`the layers are ${show(layers.map((l) => l.id))}, not ["${LAYER}"]`);
	} else {
		const [layer] = layers;
		if (!layer.description) problems.push(`layer ${LAYER} has no description`);
		if (layer.minzoom !== actual.minzoom || layer.maxzoom !== actual.maxzoom) {
			problems.push(
				`layer ${LAYER} spans z${layer.minzoom}–${layer.maxzoom}, the container z${actual.minzoom}–${actual.maxzoom}`,
			);
		}
	}
	return problems;
}

// convert the joined tileset into a brotli versatiles container, with `tilejson` as its whole metadata
export async function writeContainer(tiles: string, tilejson: string, out: string): Promise<void> {
	const source = await TileSource.fromVpl(
		`from_container filename="${tiles}" | meta_update tilejson_file="${tilejson}"`,
	);
	let bar: Progress | undefined;
	let done = 0;
	await source.convertTo(
		out,
		{ compress: 'brotli' },
		({ position, total }) => {
			bar ??= progress(total, 'pack');
			bar.tick(position - done);
			done = position;
		},
		({ type, message }) => {
			if (type !== 'step') console.error('! versatiles %s: %s', type, message);
		},
	);
	bar?.done();
}

// join the per-zoom tilesets and pack them into a brotli versatiles container (the build's final step), with
// data/tmp/container-meta.json (containerMeta) as its whole metadata. versatiles runs in this process, at the
// version package-lock.json pins, so the build never depends on whichever `versatiles` is on the PATH.
// The container is read back before it takes its final name: one whose metadata isn't what was written never
// lies in data/ looking finished.
export async function pack(zooms: string[], provenance: Provenance, tmpdir: string): Promise<void> {
	if (!(await joinTilesets(zooms, file.tiles))) throw new Error('nothing to pack — no zoom produced any tiles');
	await fs.rm(file.container, { force: true });
	const tilejson = path.join(tmpdir, 'container-meta.json');
	const expected = containerMeta(readJoined(file.tiles), provenance);
	await fs.writeFile(tilejson, JSON.stringify(expected, null, '\t') + '\n');
	await atomic(file.container, async (tmp) => {
		await writeContainer(file.tiles, tilejson, tmp);
		const problems = containerProblems(await readContainerMeta(tmp), expected);
		if (problems.length > 0) {
			throw new Error(`the packed container's metadata is wrong:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
		}
	});
}
