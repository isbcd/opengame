// Run with node --max-old-space-size=1024 scripts/bench-preview-cache.mjs [projects] [MiB].
import { performance } from 'node:perf_hooks';
import { PreviewBuildBusy, PreviewDocumentCache } from '../src/studio/engine/preview-document-cache.ts';
import { bundlePreviewInMemory } from '../src/studio/engine/preview-bundler.ts';
import { InMemoryVirtualProject } from '../src/studio/virtual-project-store.ts';

const count = Number(process.argv[2] ?? 6);
const mib = Number(process.argv[3] ?? 4);
if (!Number.isSafeInteger(count) || count < 1 || !Number.isFinite(mib) || mib <= 0) {
  throw new Error('Expected a positive project count and size in MiB');
}
const cache = new PreviewDocumentCache();
const css = Array.from({ length: 909 }, (_, i) =>
  `@font-face{font-family:'Subset Probe';font-weight:400;src:url(https://fonts.gstatic.com/s/probe/${i}.woff2);unicode-range:U+${(0x6000+i).toString(16)};}`
).join('\n');
let peak = 0, busy = 0, active = 0, maxActive = 0, bytes = 0;
function sample() {
  peak = Math.max(peak, process.memoryUsage().heapUsed);
}
const cpu = process.cpuUsage();
const start = performance.now();
await Promise.all(Array.from({ length: count }, async (_, i) => {
  const id = String(i);
  try {
    await cache.get(id, id, async () => {
      maxActive = Math.max(maxActive, ++active);
      const glyphs = Array.from({ length: 210 }, (_, j) => String.fromCodePoint(0x6000 + j)).join('');
      const source = `<html><head><style>body{font-family:'Subset Probe'}</style></head><body>${id}${glyphs}<script type="application/json">"${'x'.repeat(mib * 1024 * 1024)}"</script></body></html>`;
      const project = new InMemoryVirtualProject({
        projectId: id, projectName: id, revision: id, textContents: { 'index.html': source },
        files: [{ path: 'index.html', blobScope: 'workspace', sha256: 'a'.repeat(64),
          sizeBytes: Buffer.byteLength(source), mimeType: 'text/html', isText: true, updatedAt: new Date() }],
      });
      sample();
      const html = await bundlePreviewInMemory(project, {
        bridgeOrigin: 'https://preview.test',
        fetchImpl: async () => {
          sample();
          await new Promise(resolve => setImmediate(resolve));
          return new Response(css);
        },
      });
      bytes += Buffer.byteLength(html);
      sample();
      active--;
      return { html, revision: id, templateBase: '/' };
    });
  } catch (error) {
    if (!(error instanceof PreviewBuildBusy)) throw error;
    busy++;
  }
}));
const used = process.cpuUsage(cpu);
console.log({
  count, mib, maxActive, busy, bytes,
  sampledPeakMiB: Math.round(peak / 2 ** 20),
  cpuMs: Math.round((used.user + used.system) / 1000),
  ms: Math.round(performance.now() - start),
});
