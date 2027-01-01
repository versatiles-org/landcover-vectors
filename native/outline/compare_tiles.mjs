import { DatabaseSync } from 'node:sqlite';

const [originalPath, candidatePath] = process.argv.slice(2);
if (!originalPath || !candidatePath || process.argv.length !== 4) {
	throw new Error('Usage: node native/outline/compare_tiles.mjs ORIGINAL.mbtiles CANDIDATE.mbtiles');
}

const tilesQuery = `
	SELECT zoom_level, tile_column, tile_row, tile_data
	FROM tiles
	ORDER BY zoom_level, tile_column, tile_row
`;

function key(tile) {
	return tile ? `${tile.zoom_level}/${tile.tile_column}/${tile.tile_row}` : 'end of file';
}

const original = new DatabaseSync(originalPath, { readOnly: true });
try {
	const candidate = new DatabaseSync(candidatePath, { readOnly: true });
	try {
		const expected = original.prepare(tilesQuery).iterate();
		const actual = candidate.prepare(tilesQuery).iterate();

		let count = 0;
		for (const tile of expected) {
			const other = actual.next().value;
			if (!other || key(tile) !== key(other)) {
				throw new Error(`Tile keys differ. Expected ${key(tile)}, found ${key(other)} (TMS).`);
			}
			if (!Buffer.from(tile.tile_data).equals(other.tile_data)) {
				throw new Error(`Compressed bytes differ for tile ${key(tile)} (TMS).`);
			}
			count++;
		}
		const remaining = actual.next().value;
		if (remaining) throw new Error(`Unexpected tile ${key(remaining)} (TMS).`);
		console.log(`${count} compressed tile payloads match byte for byte.`);
	} finally {
		candidate.close();
	}
} finally {
	original.close();
}
