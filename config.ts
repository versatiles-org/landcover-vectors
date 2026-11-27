// shared configuration for the landcover-vectors pipeline
//
// The pipeline builds, per zoom level up to z10, vector tiles with one layer, `landcover`, whose `kind`s are
// Shortbread's names for ESA's classes. A style draws it as a source of its own under OSM, which paints over it
// wherever it has data (lib/style-versatiles.ts); MapLibre overzooms z10 above that.
// Each zoom is processed in BLOCK×BLOCK-tile blocks (with a pixel margin for the sieve) so
// memory stays bounded; see lib/block.ts and the README "Using it with OSM" section.

import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// number of logical CPU cores available to this process (respects CPU affinity)
export const CPU_CORES = os.availableParallelism();

// blocks the build and the preview process at once: one per core, each with one GDAL thread (setGdalThreads in
// lib/worldcover.ts). Every block holds its ~8246² px window and its polygons in memory, so LANDCOVER_CONCURRENCY
// lowers it where memory, not CPU, is the limit. Not part of the fingerprint: it never changes the output.
export const BLOCK_CONCURRENCY = Math.floor(numberFromEnv('LANDCOVER_CONCURRENCY', CPU_CORES, { atLeast: 1 }));

// Base directory for everything the pipeline downloads and generates. LANDCOVER_DATA_DIR relocates
// the whole cache — a preview or a parameter experiment wants its own, so it neither pollutes nor is
// polluted by the production build. LANDCOVER_SOURCE_DIR points the download mirror somewhere else,
// so several data dirs can share the one ~19 GB source raster instead of copying it.
const fromEnv = (name: string, fallback: string): string => {
	const v = process.env[name];
	return v ? path.resolve(v) : fallback;
};

export const datadir = fromEnv('LANDCOVER_DATA_DIR', path.resolve(__dirname, 'data'));
const sourcedir = fromEnv('LANDCOVER_SOURCE_DIR', path.join(datadir, '0_download'));

export const dir = {
	source: sourcedir, // holds the reprojected source raster, its tile list and the ocean mask (download)
	results: path.join(datadir, '1_results'), // per-block tilesets (cached → builds resume)
	tiles: path.join(datadir, '2_tiles'), // per-zoom tilesets, joined once a zoom's blocks are done (cached)
	tmp: path.join(datadir, 'tmp'), // per-block scratch (not cached between runs)
};

export const file = {
	source: path.join(sourcedir, 'worldcover-3857.tif'), // single EPSG:3857 source + overviews (download)
	classes: path.join(sourcedir, 'worldcover-osm-3857.tif'), // the source with OSM's land use burned in: what blocks read (download)
	seaShare: path.join(sourcedir, 'seashare-3857.tif'), // OSM's sea share on the source's grid + overviews (download)
	sourceList: path.join(sourcedir, '_source-tiles.txt'), // remote tile list, read for skip-empty (download)
	ocean: path.join(sourcedir, 'water-polygons-3857.fgb'), // OSM's sea polygons, rasterized into seaShare (download)
	log: path.join(datadir, 'blocks.log'), // per-block processing log (TSV), one row per block (build)
	timings: path.join(datadir, 'timings.jsonl'), // how long every step and command took (download, build)
	tiles: path.join(datadir, 'landcover.mbtiles'), // every block's tiles in one tileset (pack)
	container: path.join(datadir, 'landcover-vector.versatiles'), // brotli versatiles, named as published (pack)
};

// OSM's Shortbread container, which a style draws over the land cover (bin/dev.ts, bin/preview.ts, bin/experiment.ts)
export const OSM_URL = 'https://download.versatiles.org/osm-vector/osm-vector.versatiles';
// this container as published
export const LANDCOVER_URL = 'https://download.versatiles.org/landcover-vector/landcover-vector.versatiles';

// OSM's sea, computed from its coastline: the polygons Shortbread's `ocean` layer is built from (planetiler-shortbread
// reads this very file). Every block blanks them out of the ESA window as it classifies it (lib/ocean.ts), so the
// land cover ends at OSM's coastline instead of ESA's, and ESA's class-80 sea inside coastal 3° tiles never becomes `water`.
export const OCEAN_URL = 'https://osmdata.openstreetmap.de/download/water-polygons-split-3857.zip';

// where OSM's weekly planet files are (planet-YYMMDD.osm.pbf, and an .md5 each): OSM's land use is imported from
// the newest one (lib/osmland.ts)
export const PLANET_DIR_URL = 'https://planet.openstreetmap.org/pbf/';

// EPSG:3857 (Web Mercator) world half-extent in metres (±MERC ≈ ±85.0511°)
export const MERC = 20037508.342789244;
const WORLD = 2 * MERC; // full extent (= circumference) in metres

// build zoom levels 0..MAXLEVEL (driven by the highest per-kind cutoff below)
export const MAXLEVEL = 10;

// block-processing geometry.
//
// TILE_PX is the quality/cost dial for the *raster* side: the source is classified at TILE_PX raw pixels
// per 256-px output tile, so 1024 means 4× oversampling (38 m/px at z10, against ESA's native 10 m). The
// per-block window is BLOCK × TILE_PX pixels, so halve BLOCK when doubling TILE_PX to keep the window —
// and therefore the memory per block — where it is. Everything downstream is expressed in *rendered*
// pixels and derived from OVERSAMPLE, so changing TILE_PX does not silently change the sieve too.
export const TILE_PX = 1024; // raw raster pixels per output tile
export const BLOCK = 8; // tiles per block side
export const OVERSAMPLE = TILE_PX / 256; // raw pixels per rendered pixel (4)

// The lowest zooms read a finer level of the pyramid: its cascaded majorities lose most there, and tiles are few. It
// adds 22 KB over the planet; from z3 on it gains next to nothing (doc/TUNING.md#per-zoom-a-lower-sieve-a-finer-raster).
export const TILE_PX_LOW: Record<number, number> = { 0: 4096, 1: 4096, 2: 2048 };

// the raster's px per tile at zoom z
export const tilePxAt = (z: number): number => TILE_PX_LOW[z] ?? TILE_PX;

// Smallest patch kept, in rendered px²; smaller regions are merged into their largest neighbour. This is
// the only raster generalization: each pixel otherwise keeps its own ESA class. (A Gaussian blur before a
// per-pixel majority vote used to round the patches as well, but it moved area from scattered classes to
// dominant ones and cost accuracy for smaller tiles — see doc/TUNING.md.) LANDCOVER_SIEVE_RENDERED overrides it,
// and 0 turns it off. It is the main lever on feature count, and with that on tile bytes: the largest tiles are
// fragmented mosaics of patches only a few px² large. 5 px² against the 1.77 used before shrinks the worst
// Hudson Bay z8 tile by 42 % (118.9 → 69.4 KB, 5400 → 2341 features) for 6 points of pixel agreement with the
// source (66.6 → 60.6 %); a coarser simplify tolerance costs as much accuracy for a third of the bytes.
export const SIEVE_RENDERED = numberFromEnv('LANDCOVER_SIEVE_RENDERED', 5, { atLeast: 0 });

// Below z9 a smaller sieve: bytes cost little there, and a sieve in rendered px removes ever larger areas. It rises from
// 1 px² at z0 to 3 px² at z8, for 1.6 % more bytes over the planet (doc/TUNING.md#per-zoom-a-lower-sieve-a-finer-raster).
export const SIEVE_RAMP = [1, 1.1, 1.3, 1.5, 1.7, 2, 2.3, 2.6, 3];

// the sieve at zoom z, in rendered px²; LANDCOVER_SIEVE_RENDERED sets every zoom for a sweep
export function sieveRendered(z: number): number {
	return process.env.LANDCOVER_SIEVE_RENDERED ? SIEVE_RENDERED : (SIEVE_RAMP[z] ?? SIEVE_RENDERED);
}

// full-world raster size at the deepest zoom (TILE_PX × 2^MAXLEVEL). The single EPSG:3857
// source GeoTIFF is built at this resolution and carries an overview pyramid down to z0, so a
// block at any zoom reads the matching pyramid level.
export const FULL_PX = TILE_PX * Math.pow(2, MAXLEVEL);

// sieve threshold in raw pixels (see SIEVE_RENDERED)
export const SIEVE_THRESHOLD = Math.round(SIEVE_RENDERED * OVERSAMPLE * OVERSAMPLE); // 80
// The sieve's passes, in raw pixels: a quarter of the threshold first, then the threshold. GDAL's sieve merges a
// small patch into a neighbour, but in a fragmented mosaic most neighbours are small too, so a single pass leaves
// much of it as it is — and the more, the larger the size. The small first pass merges the specks into their
// neighbours, so the full pass finds large ones for what is left. Measured at a 28 px sieve, on the Hudson Bay
// worst z6 tile: 132.9 → 82.5 KB, with better agreement at every zoom (z8: 64.5 → 66.6 %). A second pass at the
// full size instead shrinks the tiles more but is less accurate; doubling sizes 4→8→16→28 matches this one at
// twice the passes. See doc/TUNING.md.
export const SIEVE_STAGES = sieveStages(SIEVE_THRESHOLD);

// the passes for a threshold in raw pixels (an experiment's variant may set its own, lib/block.ts)
export function sieveStages(threshold: number): number[] {
	if (threshold >= 8) return [Math.round(threshold / 4), threshold];
	return threshold > 0 ? [threshold] : [];
}

// Outlines, in rendered px, on top of the sieve and the detail (doc/TUNING.md#outlines): a round majority filter of
// this radius after the sieve, which rounds the shapes and takes thin slivers off (lib/block.ts) ...
export const SMOOTH_RENDERED = 0.5;
// ... and the traced borders noded and their corners cut before the simplify, by up to `cap` (lib/outline.ts)
export const OUTLINE = { cap: 1, passes: 1 };

// processing margin (px) around a block so the sieve and the round filter (twice its radius, for what it reads
// itself) at the inner edge match neighbours
export const MARGIN_PX = Math.max(Math.ceil(3 * Math.sqrt(SIEVE_THRESHOLD)), 2 * SMOOTH_RENDERED * OVERSAMPLE); // 27

// tippecanoe's tile buffer, in rendered pixels: each block tiles itself, so the buffer of a tile on the block's
// edge is filled from the block's own margin, and must not reach past it
export const TILE_BUFFER = Math.floor(MARGIN_PX / OVERSAMPLE); // 6

// How tippecanoe tiles a block (lib/assemble.ts). Part of the cache fingerprint: the block tilesets are cached.
export const TIPPECANOE_ARGS = [
	['--projection', 'EPSG:3857'], // the polygons stay in Web Mercator (lib/block.ts)
	['--buffer', String(TILE_BUFFER)],
	['--attribute-type', 'kind:string'],
	['--include', 'kind'], // keep only `kind` in the tiles
	'--coalesce-smallest-as-needed', // keep coverage complete instead of dropping features
];

// One feature per kind of a tile, instead of one per polygon: the same shapes, without their feature headers. 11 % of
// the bytes in the test regions, with at most 0.17 % of a region's pixels changed (doc/TUNING.md#outlines).
export const TIPPECANOE_COMPACT = ['--coalesce', '--reorder'];

// Vector detail: the simplify tolerance is one pixel of a (256 · DETAIL_PX)-px tile, so DETAIL_PX = 2
// keeps twice as much boundary detail per tile — and costs roughly twice the bytes. This, not TILE_PX, is
// what decides how much detail survives into the tiles: raising the raster resolution alone changes
// almost nothing, because the tolerance dominates. Measure a change with
// `npm run stats -- --probe <area>` (or `npm run sweep`) before adopting it; the budget is tippecanoe's
// 500 000 bytes per tile. At the 5 px² sieve and without the round filter, 2 instead of 1 costs 50 % more bytes for
// 3 points of agreement, and 0.7 saves 15 % for 2 points (worst Hudson Bay z8 tile, doc/TUNING.md).
//
// Beyond DETAIL_PX ≈ 16 the MVT grid quantises the extra precision away: tippecanoe's default
// `--detail 12` gives 4096 units per tile, i.e. 16 units per rendered pixel.
//
// LANDCOVER_DETAIL_PX overrides it for a sweep. That is safe rather than sloppy: the tolerance is part of
// the cache fingerprint, so an override builds into its own directory and is stamped there.
export const DETAIL_PX = numberFromEnv('LANDCOVER_DETAIL_PX', 1.5, { above: 0 });

// A numeric setting a sweep may override through the environment (LANDCOVER_DETAIL_PX,
// LANDCOVER_SIEVE_RENDERED, and LANDCOVER_CONCURRENCY, which is no output setting). An unparsable or out-of-range value is an error,
// never a silent fallback, because it changes the output. Empty counts as unset.
function numberFromEnv(name: string, fallback: number, bound: { above?: number; atLeast?: number }): number {
	const raw = process.env[name];
	if (raw === undefined || raw === '') return fallback;
	const value = Number(raw);
	const inRange =
		Number.isFinite(value) &&
		(bound.above === undefined || value > bound.above) &&
		(bound.atLeast === undefined || value >= bound.atLeast);
	if (!inRange) {
		const want =
			bound.above === 0
				? 'a positive number'
				: bound.above !== undefined
					? `a number above ${bound.above}`
					: `a number of at least ${bound.atLeast}`;
		throw new Error(`bad ${name} "${raw}" — expected ${want}`);
	}
	return value;
}

// coverage-simplification tolerance (metres, EPSG:3857): 1-px accuracy at a (256 · DETAIL_PX)-px tile
export function simplifyForLevel(z: number, detail = DETAIL_PX): number {
	return WORLD / (256 * detail * Math.pow(2, z));
}

// number of BLOCK×BLOCK blocks per axis at zoom z
export function blocksPerAxis(z: number): number {
	return Math.ceil(Math.pow(2, z) / BLOCK);
}

// inverse Web Mercator: northing (metres) → latitude (degrees)
function merc2lat(y: number): number {
	return (Math.atan(Math.sinh((y / MERC) * Math.PI)) * 180) / Math.PI;
}

export type Rect = { minx: number; miny: number; maxx: number; maxy: number };
export type LonLatBox = { west: number; south: number; east: number; north: number };
export type BlockWindow = {
	inner3857: Rect; // exact BLOCK×BLOCK tile rectangle (the clip / seam boundary)
	window3857: Rect; // inner + MARGIN_PX, clamped to the world square (the extent read)
	windowPx: { width: number; height: number };
	innerPx: { x: number; y: number; width: number; height: number }; // the inner rectangle in window pixels
	innerLonLat: LonLatBox; // for skip-empty
	tiles: { x0: number; y0: number; x1: number; y1: number }; // the block's tiles, XYZ, x1/y1 exclusive
};

// extents and pixel size for block (bx,by) at zoom z. Edge blocks are clamped to the grid
// / world square. All exact tile-aligned 3857 metres, so neighbouring blocks share an
// identical inner edge (no seam gaps after clip + simplify --preserve-boundary).
// `tilePx` reads the zoom at another resolution of the pyramid, with the same margin in metres.
export function blockWindow(z: number, bx: number, by: number, tilePx = tilePxAt(z)): BlockWindow {
	const tiles = Math.pow(2, z);
	const tileSpan = WORLD / tiles; // metres per tile
	const pxSize = tileSpan / tilePx; // metres per raster pixel

	const x0 = bx * BLOCK;
	const y0 = by * BLOCK;
	const x1 = Math.min(x0 + BLOCK, tiles);
	const y1 = Math.min(y0 + BLOCK, tiles);

	// 3857: x increases east from -MERC; tile row 0 is the top (+MERC), increasing south
	const inner3857: Rect = {
		minx: -MERC + x0 * tileSpan,
		maxx: -MERC + x1 * tileSpan,
		maxy: MERC - y0 * tileSpan,
		miny: MERC - y1 * tileSpan,
	};

	const m = (MARGIN_PX * tileSpan) / TILE_PX;
	const window3857: Rect = {
		minx: Math.max(-MERC, inner3857.minx - m),
		miny: Math.max(-MERC, inner3857.miny - m),
		maxx: Math.min(MERC, inner3857.maxx + m),
		maxy: Math.min(MERC, inner3857.maxy + m),
	};
	const windowPx = {
		width: Math.round((window3857.maxx - window3857.minx) / pxSize),
		height: Math.round((window3857.maxy - window3857.miny) / pxSize),
	};

	const innerPx = {
		x: Math.round((inner3857.minx - window3857.minx) / pxSize),
		y: Math.round((window3857.maxy - inner3857.maxy) / pxSize),
		width: (x1 - x0) * tilePx,
		height: (y1 - y0) * tilePx,
	};

	const lonLat = (r: Rect): LonLatBox => ({
		west: (r.minx / MERC) * 180,
		east: (r.maxx / MERC) * 180,
		south: merc2lat(r.miny),
		north: merc2lat(r.maxy),
	});

	return {
		inner3857,
		window3857,
		windowPx,
		innerPx,
		innerLonLat: lonLat(inner3857),
		tiles: { x0, y0, x1, y1 },
	};
}

// the one layer of the output
export const LAYER = 'landcover';

// One output class of the classification. `esa` are the ESA WorldCover class codes that map to it; `kind` is its
// value in the `landcover` layer, Shortbread's name for the class (null = the dropped no-data class); `osmLayer`
// is the Shortbread layer in which OSM has that kind, and in which versatiles-style draws it, so a style copies
// that fill (lib/style-versatiles.ts). `maxZoom` is the highest zoom this pipeline emits the kind; `color` is the
// kind's fill in the preview's debug style, picked to tell kinds apart (the QGIS style uses versatiles-style's
// colours instead, lib/style-qgis.ts).
// At a given zoom z, channels with maxZoom < z are folded into the no-data class (lib/block.ts).
export type Channel = {
	esa: number[];
	kind: string | null;
	osmLayer: 'land' | 'water_polygons' | null;
	maxZoom: number;
	color?: string;
};

// ESA WorldCover → Shortbread kinds. Order is the class index order in a block; the no-data class is first.
// Legend: https://esa-worldcover.org/en/data-access
export const channels: Channel[] = [
	{ esa: [0], kind: null, osmLayer: null, maxZoom: -1 }, // no data / OSM's sea (dropped)
	{ esa: [10], kind: 'forest', osmLayer: 'land', maxZoom: 10, color: '#66AA44' }, // tree cover
	{ esa: [40], kind: 'farmland', osmLayer: 'land', maxZoom: 10, color: '#F0E7D1' }, // cropland
	{ esa: [50], kind: 'residential', osmLayer: 'land', maxZoom: 10, color: '#EAE6E1' }, // built-up (OSM's urban land use is burned in, see OSM_BURNS)
	{ esa: [60], kind: 'bare_rock', osmLayer: 'land', maxZoom: 10, color: '#D9D5CE' }, // bare / sparse vegetation
	{ esa: [100], kind: 'heath', osmLayer: 'land', maxZoom: 10, color: '#CFD3B0' }, // moss & lichen (tundra)
	{ esa: [20], kind: 'scrub', osmLayer: 'land', maxZoom: 10, color: '#E0E4E5' }, // shrubland
	{ esa: [30], kind: 'grassland', osmLayer: 'land', maxZoom: 10, color: '#D8E8C8' }, // grassland
	{ esa: [90], kind: 'marsh', osmLayer: 'land', maxZoom: 10, color: '#D3E6DB' }, // herbaceous wetland
	{ esa: [95], kind: 'swamp', osmLayer: 'land', maxZoom: 10, color: '#C6DCC6' }, // mangroves
	{ esa: [70], kind: 'glacier', osmLayer: 'water_polygons', maxZoom: 10, color: '#FFFFFF' }, // snow & ice
	{ esa: [80], kind: 'water', osmLayer: 'water_polygons', maxZoom: 10, color: '#B3D9E6' }, // permanent water
];

// OSM's land use, burned into the source's ESA classes before the overviews (lib/landburn.ts), so it is resampled,
// sieved and simplified exactly like ESA's own pixels, and z10 shows what OSM draws from z11 on: the town where OSM
// maps one, the park, the allotments. Each burn writes one ESA class over the polygons of its Shortbread `land`
// kinds (lib/osmland.ts), in versatiles-style's draw order, so where two overlap the one drawn on top wins, as at
// z11. Left out: cemeteries and grave yards (drawn only from z13), brownfield and greenfield (not drawn), and
// water (OSM's from z4 anyway). Measured as the experiment's `baseline` against ESA alone (`esa`): where OSM paints
// at z11, z10 shows the same on 86–98 % of it in nine of the ten test regions (Tokyo, which OSM maps sparsely: 73 %),
// against 30–95 % with ESA alone (npm run experiment, README "Experiments").
// `close` (pixels) closes the gaps between the polygons first; `keep` lists kinds under which ESA's class stays.
export type Burn = { kinds: string[]; esa: number; close?: number; keep?: string[] };
export const OSM_BURNS: Burn[] = [
	{ kinds: ['commercial', 'retail', 'industrial', 'quarry', 'railway', 'residential', 'garages'], esa: 50 },
	{ kinds: ['farmland', 'farmyard', 'greenhouse_horticulture', 'orchard', 'plant_nursery', 'vineyard'], esa: 40 },
	{ kinds: ['landfill'], esa: 50 },
	{
		kinds: [
			...['park', 'village_green', 'recreation_ground', 'allotments', 'garden'],
			...['golf_course', 'playground', 'miniature_golf'],
		],
		esa: 30,
	},
	{ kinds: ['bare_rock', 'scree', 'shingle'], esa: 60 },
	{ kinds: ['forest'], esa: 10 },
	{ kinds: ['grass', 'grassland', 'meadow', 'wet_meadow'], esa: 30 },
	{ kinds: ['heath', 'scrub'], esa: 20 },
	{ kinds: ['beach', 'sand'], esa: 60 },
	{ kinds: ['bog', 'marsh', 'string_bog', 'swamp'], esa: 90 },
];

// A pixel is sea, and so no-data, when at least this share of it (in percent) is OSM's sea: the sea-share
// pyramid (lib/ocean.ts) holds the true share at every zoom. 50 keeps the sea's area within ±0.2 % of an exact
// burn at each zoom and moves the coastline by single pixels (0.1–0.2 % of a coastal block's pixels).
export const SEA_SHARE_MIN = 50;

// The tile schema stamped into the container (lib/assemble.ts). The `landcover` layer is no Shortbread layer, so it
// has a schema of its own, which versatiles knows from 5.6.0 on (versatiles-org/versatiles-rs#301).
export const SCHEMA = 'versatiles/landcover@1.0';

// OSM's attribution exactly as its Shortbread tiles carry it, so that a map drawing both sources shows it once:
// MapLibre drops an attribution that is part of another one
const OSM_ATTRIBUTION =
	'<a href="https://www.openstreetmap.org/copyright" target="_blank">&copy; OpenStreetMap contributors</a>';

// metadata embedded in the generated tilesets; `description` carries ESA's required credit word for word. OSM's
// land use is burned in, so the container falls under OSM's licence, the ODbL, too; `license` says so as an SPDX
// expression.
export const meta = {
	name: 'VersaTiles Landcover Vectors',
	attribution: `${OSM_ATTRIBUTION} · <a href="https://esa-worldcover.org/en/data-access">© ESA WorldCover project 2021</a> (<a href="http://creativecommons.org/licenses/by/4.0/">CC BY 4.0</a>)`,
	license: 'ODbL-1.0 AND CC-BY-4.0',
	description: `Global land cover for zoom levels 0-${MAXLEVEL} from ESA WorldCover 2021 (v200) with OpenStreetMap's land use burned in, in one layer, landcover, with Shortbread's kinds. © OpenStreetMap contributors, ODbL. © ESA WorldCover project 2021 / Contains modified Copernicus Sentinel data (2021) processed by ESA WorldCover consortium`,
	// the tileset's revision (MBTiles `version`): raise it with every published build whose tiles differ
	version: '4',
	// where a viewer opens the container: [lon, lat, zoom]
	center: [10, 30, 2] as [number, number, number],
	layers: {
		landcover: "ESA WorldCover's classes with Shortbread's kinds; the sea is left to Shortbread's ocean layer",
	} as Record<string, string>,
};
