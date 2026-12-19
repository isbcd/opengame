import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import test from 'node:test';
import { orderedMigrations } from '../server/db/migrate.ts';

test('cloud migration numbers are unique and the foundation sequence is reserved', async () => {
  const files = orderedMigrations(await readdir(new URL('../server/db/migrations/', import.meta.url)));
  assert.deepEqual(files.slice(0, 7).map(f => f.split('_')[0]), ['0001','0002','0003','0004','0005','0006','0007']);
});

test('reject duplicate numbers even with different zero padding or filenames', () => {
  assert.throws(() => orderedMigrations(['0001_a.sql', '0001_b.sql']), /Duplicate migration sequence/);
  assert.throws(() => orderedMigrations(['0001_a.sql', '1.sql']), /Duplicate migration sequence/);
  assert.throws(() => orderedMigrations(['broken.sql']), /Invalid migration filename/);
});
