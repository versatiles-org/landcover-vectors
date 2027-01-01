import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { roundCoverage, roundCoverageProcess } from '../lib/roundcoverage.ts';
import { runQuiet } from '../lib/worldcover.ts';
import { skipWithout } from './tools.ts';

test('Blood rounds shared edges and holes byte for byte', async (t) => {
	if (!process.env.LANDCOVER_BLOOD_KERNEL) return t.skip('Blood backend not enabled');
	const skip = await skipWithout('gdal', 'gdal_translate', 'ogr2ogr', 'python');
	if (skip) return t.skip(skip);

	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'landcover-outline-'));
	t.after(() => fs.rm(dir, { recursive: true, force: true }));
	const source = path.join(dir, 'grid.asc');
	const raster = path.join(dir, 'grid.tif');
	const polygons = path.join(dir, 'polygons.fgb');
	const original = path.join(dir, 'original.fgb');
	const blood = path.join(dir, 'blood.fgb');
	await fs.writeFile(
		source,
		[
			'ncols 6',
			'nrows 6',
			'xllcorner 0',
			'yllcorner 0',
			'cellsize 1',
			'1 1 1 1 2 2',
			'1 3 3 1 2 2',
			'1 3 3 1 1 2',
			'1 1 1 1 2 2',
			'4 4 4 1 2 2',
			'4 4 4 4 2 2',
			'',
		].join('\n'),
	);
	await runQuiet('gdal_translate', '-q', '-a_srs', 'EPSG:3857', source, raster);
	await runQuiet(
		'gdal',
		['raster', 'polygonize'],
		['-i', raster],
		['-o', polygons],
		['--attribute-name', 'code'],
		['--output-layer', 'data'],
		['--lco', 'SPATIAL_INDEX=NO'],
	);
	const bounds = { minx: 0, miny: 0, maxx: 6, maxy: 6 };
	const grid = { width: 6, height: 6 };
	for (const passes of [1, 2]) {
		const params = { cap: 1, passes };
		await roundCoverage(polygons, original, bounds, grid, params, path.join(dir, 'baseline.geojsonl'));
		await roundCoverageProcess(polygons, blood, bounds, grid, params, path.join(dir, 'unused.geojsonl'));
		assert.deepEqual(await fs.readFile(blood), await fs.readFile(original));
	}
});
