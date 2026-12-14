import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { LibraryIndexInput } from '../../gateway/cloud/shelf/library-index.ts';
import { indexChatOutputs } from '../../gateway/cloud/shelf/outputs.ts';

for (const lateSave of [true, false]) {
  test(lateSave
    ? 'Stop picks up an overwrite at the end of the Pilot save window even with a nonempty first listing'
    : 'Stop indexes an immediately visible image once and bounds checks when the revision stays unchanged', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
    const indexed: LibraryIndexInput[] = [];
    const listed: (string | undefined)[] = [];
    const checks: number[] = [];
    const head = () => lateSave && Date.now() >= 15_000 ? 'blue' : 'red';
    const image = { path: 'assets/drawing.png', size: 94 };
    const done = indexChatOutputs({
      chatId: 'chat', projectId: 'outputs', followCancel: true,
      index: async input => { indexed.push(input); },
      shelf: {
        getRevision: async () => {
          checks.push(Date.now());
          return { revision: head() };
        },
        list: async ({ revision }) => {
          listed.push(revision);
          return { revision: head(), entries: [
            { kind: 'file', ...image, etag: head() },
            { kind: 'file', ...image, etag: 'private', path: 'assets/.draft/hidden.png' },
          ] };
        },
      },
    });
    // Flush asynchronous Shelf reads and indexing between advances of the mock clock.
    await setImmediate();
    for (let ms = 0; ms < 20_000; ms += 500) {
      t.mock.timers.tick(500);
      await setImmediate();
    }
    await done;
    assert.ok(checks.length > 0 && checks.length <= 5);
    assert.deepEqual(listed, lateSave ? [undefined, 'blue'] : [undefined]);
    assert.deepEqual(indexed, (lateSave ? ['red', 'blue'] : ['red']).map(revision => ({
      projectId: 'outputs', revision, files: [{ ...image, etag: revision }], source: 'generated',
    })));
  });
}
