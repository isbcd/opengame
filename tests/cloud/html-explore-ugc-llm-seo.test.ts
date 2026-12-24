import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { HtmlCommunityItem } from '../../shared/html-community.ts';
import { injectHtmlCommunitySeo } from '../../src/services/html-community/seo.ts';
import {
  applySeoEnrichmentToItem,
  enrichHtmlSubmissionSeo,
  extractHtmlSeoSignals,
} from '../../src/services/html-community/seo-enrichment.ts';

function sampleItem(): HtmlCommunityItem {
  const now = 1_765_000_000_000;
  return {
    id: 'sub-test-webgl-1',
    slug: 'solar-system-sandbox',
    title: 'Solar System Sandbox',
    description: '',
    category: 'other',
    tags: ['space'],
    sourceKind: 'user-published',
    deploymentMode: 'cloud',
    shareUrl: 'https://open-design.app/share/html/solar-system-sandbox/index.html',
    previewUrl: 'https://open-design.app/share/html/solar-system-sandbox/index.html',
    authorId: 'u-1',
    authorName: 'Alice',
    visibility: 'public',
    moderationStatus: 'approved',
    allowRemix: true,
    qualityScore: 70,
    createdAt: now,
    updatedAt: now,
    publishedAt: now,
    stats: { views: 0, plays: 0, likes: 0, remixes: 0, comments: 0, shares: 0, reactions: {} },
  };
}

describe('UGC HTML LLM SEO auto-tagging & enrichment', () => {
  it('extracts safe HTML signals while stripping scripts, styles, and base64 payloads', () => {
    const html = `<!doctype html>
      <html>
        <head>
          <title>Solar System 3D</title>
          <meta name="description" content="Explore planetary orbits in WebGL." />
          <style>body { background: url(data:image/png;base64,AAAAABBBBBCCCCC); }</style>
        </head>
        <body>
          <canvas id="scene"></canvas>
          <h1>Interactive Solar System</h1>
          <p>Drag to orbit planets in real time.</p>
          <script>const r = new THREE.WebGLRenderer(); requestAnimationFrame(loop);</script>
        </body>
      </html>`;
    const signals = extractHtmlSeoSignals(html);
    assert.equal(signals.htmlTitle, 'Solar System 3D');
    assert.equal(signals.metaDescription, '');
    assert.match(signals.textExcerpt, /Interactive Solar System/);
    assert.doesNotMatch(signals.textExcerpt, /WebGLRenderer|base64/);
    assert.ok(signals.techSignals.includes('webgl'));
    assert.ok(signals.techSignals.includes('canvas'));
    assert.ok(signals.techSignals.includes('3d'));
  });

  it('keeps generated metadata separate from author content and public pages', async () => {
    const mockFetch: typeof fetch = async () => new Response(JSON.stringify({
      choices: [{
        message: {
          content: JSON.stringify({
            category: 'motion-3d',
            tags: ['webgl', 'threejs', 'solar-system', 'interactive'],
            seoTitle: 'Solar System 3D — Interactive WebGL Sandbox',
            seoDescription: 'Orbit planets and explore real-time 3D solar mechanics directly in your browser.',
            seoOverview: 'An interactive Three.js solar system simulation with real-time orbital controls.',
            faqs: [
              { question: 'Does Solar System 3D require WebGL?', answer: 'Yes, it runs on standard browser WebGL with no plugins.' },
              { question: 'Can I customize planet speeds?', answer: 'Remix the project in OpenDesign to adjust orbit speeds and textures.' },
            ],
            i18n: {
              'zh-CN': {
                title: '3D 太阳系交互沙盒',
                description: '在浏览器中实时探索 3D 行星轨道的 WebGL 交互作品。',
              },
            },
            qualityScore: 91,
            moderationHint: 'clean',
          }),
        },
      }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });

    const result = await enrichHtmlSubmissionSeo(
      {
        title: 'Solar System Sandbox',
        description: '',
        category: 'other',
        tags: ['space'],
        authorName: 'Alice',
        htmlSource: '<title>Solar System</title><canvas></canvas><script>THREE.Scene</script>',
      },
      {
        enabled: true, baseUrl: 'https://example.invalid/internal/v1',
        apiKey: crypto.randomUUID(),
        model: sampleItem().id,
        fetchImpl: mockFetch,
      },
    );

    assert.equal(result.enrichment.source, 'llm');
    assert.equal(result.enrichment.model, sampleItem().id);
    assert.equal(result.enrichment.suggestedCategory, 'motion-3d');
    assert.equal(result.i18n?.['zh-CN']?.title, '3D 太阳系交互沙盒');

    const item = { ...sampleItem(), i18n: { 'zh-CN': { title: '作者标题' } } };
    const updated = applySeoEnrichmentToItem(item, result);
    assert.equal(updated.qualityScore, item.qualityScore);
    assert.equal(updated.description, item.description);
    assert.deepEqual(updated.i18n, item.i18n);
    assert.equal(updated.category, item.category);
    assert.deepEqual(updated.tags, item.tags);

    const shell = '<!doctype html><html lang="en"><head><!-- studio:metadata --><title>Old</title><!-- /studio:metadata --></head><body><div id="root"></div>\n    <script></script></body></html>';
    const html = injectHtmlCommunitySeo(shell, '/html-explore/solar-system-sandbox', 'https://open-design.ai', updated);
    assert.doesNotMatch(html, /Interactive WebGL Sandbox|Does Solar System 3D|real-time orbital controls|Orbit planets/);
  });

  it('falls back cleanly to heuristic enrichment on LLM HTTP 500 or malformed JSON', async () => {
    const failingFetch: typeof fetch = async () => new Response('upstream error', { status: 500 });
    const res = await enrichHtmlSubmissionSeo(
      {
        title: 'Revenue Chart',
        description: 'Interactive KPI dashboard',
        category: 'other',
        tags: ['kpi'],
        authorName: 'Bob',
        htmlSource: '<title>Revenue Chart</title><canvas></canvas><script>new Chart(ctx)</script>',
      },
      {
        enabled: true, baseUrl: 'https://example.invalid/internal/v1',
        apiKey: crypto.randomUUID(),
        model: sampleItem().id, fetchImpl: failingFetch,
      },
    );
    assert.equal(res.enrichment.source, 'heuristic');
    assert.ok(res.enrichment.seoOverview && res.enrichment.seoOverview.length > 20);
    assert.ok((res.enrichment.faqs?.length ?? 0) >= 2);
  });
});

import { HtmlCommunityService } from '../../src/services/html-community/service.ts';
import { createInMemoryHtmlCommunityStore } from './html-community-test-store.ts';

async function seoFixture(item = sampleItem(), fetchImpl?: typeof fetch, reserve = async () => true) {
  const store = createInMemoryHtmlCommunityStore();
  await store.upsertSubmission({ ...item, snapshotRevision: 'revision', entryPath: 'index.html' });
  const publisher = { readSnapshotFile: async () => Buffer.from('<p>Solar system</p>') };
  const service = new HtmlCommunityService({
    store, publisher: publisher as unknown as ConstructorParameters<typeof HtmlCommunityService>[0]['publisher'],
    adminToken: item.id,
    seoLlmConfig: fetchImpl ? { enabled: true, baseUrl: 'https://example.invalid/internal/v1', model: item.id, apiKey: crypto.randomUUID(), fetchImpl, reserve } : undefined,
  });
  return {
    store, publisher, item,
    run: () => service.enrichSubmissionSeo({ itemId: item.id, providedToken: item.id }),
  };
}

it('stops enrichment when the submission is deleted', async () => {
  const { store, publisher, item, run } = await seoFixture();
  publisher.readSnapshotFile = async () => {
    await store.deleteSubmission(item.id);
    return Buffer.from('');
  };
  await assert.rejects(run, { code: 'NOT_FOUND' });
  assert.equal(await store.getSubmission(item.id), null);
});

it('preserves edits and moderation changes made during enrichment', async () => {
  const { store, publisher, item, run } = await seoFixture();
  const edited = { ...item, title: 'New title', updatedAt: item.updatedAt + 1, moderationStatus: 'taken_down' as const };
  publisher.readSnapshotFile = async () => {
    await store.upsertSubmission(edited);
    return Buffer.from('');
  };
  await run();
  assert.deepEqual(await store.getSubmission(item.id), edited);
});

it('writes only the SEO draft for a matching submission version', async () => {
  const { store, item, run } = await seoFixture();
  const original = await store.getSubmission(item.id);
  store.upsertSubmission = async () => assert.fail('Unexpected submission replacement');
  await run();
  const saved = await store.getSubmission(item.id);
  assert.ok(saved?.seoEnrichment);
  assert.deepEqual({ ...saved, seoEnrichment: undefined }, { ...original, seoEnrichment: undefined });
});

import { createPgHtmlCommunityStore } from '../../src/services/html-community/pg-store.ts';

it('binds only the draft column in the database update', async () => {
  const db = {
    update: () => ({
      set(values: object) {
        assert.deepEqual(Object.keys(values), ['seoEnrichmentJson']);
        return { where: () => ({ returning: async () => [] }) };
      },
    }),
  };
  const store = createPgHtmlCommunityStore(db as unknown as Parameters<typeof createPgHtmlCommunityStore>[0]);
  assert.equal(await store.updateSeoDraft(sampleItem(), { source: 'heuristic', enrichedAt: 1 }), null);
});

it('limits model access to approved public submissions', async () => {
  for (const patch of [
    { visibility: 'private' }, { visibility: 'unlisted' }, { moderationStatus: 'pending' },
    { moderationStatus: 'rejected' }, { moderationStatus: 'taken_down' },
  ] as const) {
    let calls = 0;
    const { run } = await seoFixture({ ...sampleItem(), ...patch }, async () => {
      calls++;
      return new Response();
    });
    await run();
    assert.equal(calls, 0);
  }
});

it('rechecks publication before sending and before saving', async () => {
  for (const phase of ['read', 'request']) {
    let calls = 0;
    const { run, publisher, store, item } = await seoFixture(sampleItem(), async () => {
      calls++;
      await hide();
      return new Response();
    });
    async function hide() {
      const current = await store.getSubmission(item.id);
      await store.upsertSubmission({ ...current!, visibility: 'private' });
    }
    if (phase === 'read') publisher.readSnapshotFile = async () => {
      await hide();
      return Buffer.from('');
    };
    await run();
    assert.equal(calls, phase === 'read' ? 0 : 1);
    assert.equal((await store.getSubmission(item.id))?.seoEnrichment, undefined);
  }
});

it('extracts visible text nodes and excludes non-display content', () => {
  const signals = extractHtmlSeoSignals(`<p title="Alpha">Planets</p><!-- Beta -->
    <section hidden><b>Gamma</b></section><div style="display: none">Delta</div>
    <span aria-hidden="true">Epsilon</span><template>Zeta</template><p>Orbit</p>`);
  assert.equal(signals.textExcerpt, 'Planets Orbit');
});

it('keeps valid fields and treats the submission as untrusted data', async () => {
  let prompt = '';
  const result = await enrichHtmlSubmissionSeo(sampleItem(), {
    enabled: true, baseUrl: 'https://example.invalid/internal/v1', model: sampleItem().id, apiKey: crypto.randomUUID(),
    fetchImpl: async (_, init) => {
      prompt = JSON.parse(String(init?.body)).messages[0].content;
      const content = JSON.stringify({ seoTitle: 'Orbit', faqs: [
        { question: 'How?', answer: 'Open the page' }, { question: 'Where?', answer: 'a'.repeat(501) },
      ] });
      return Response.json({ choices: [{ message: { content } }] });
    },
  });
  assert.equal(result.enrichment.seoTitle, 'Orbit');
  assert.equal(result.enrichment.faqs?.length, 1);
  assert.match(prompt, /untrusted/i);
});

it('requires opt-in, service configuration and an explicit model', async () => {
  let calls = 0;
  const config = {
    enabled: true, baseUrl: 'https://example.invalid/internal/v1', model: sampleItem().id,
    apiKey: crypto.randomUUID(), fetchImpl: async () => { calls++; return new Response(); },
  };
  for (const missing of [{ enabled: undefined }, { model: ' ' }, { baseUrl: '' }, { apiKey: '' }, { baseUrl: 'https://example.invalid/v1' }]) {
    await enrichHtmlSubmissionSeo(sampleItem(), { ...config, ...missing });
  }
  assert.equal(calls, 0);
});

it('skips calls when daily limits are reached or unavailable', async () => {
  let calls = 0;
  for (const reserve of [async () => false, async () => { throw new Error(); }]) {
    const { run } = await seoFixture(sampleItem(), async () => { calls++; return new Response(); }, reserve);
    await run();
  }
  assert.equal(calls, 0);
});

it('reuses a completed draft until submission content changes', async () => {
  let calls = 0;
  const { store, run, item } = await seoFixture(sampleItem(), async () => {
    calls++;
    return Response.json({ choices: [{ message: { content: JSON.stringify({ seoTitle: 'Orbit' }) } }] });
  });
  await run();
  await run();
  assert.equal(calls, 1);
  const current = await store.getSubmission(item.id);
  await store.upsertSubmission({ ...current!, title: 'Planets' });
  await run();
  assert.equal(calls, 2);
});
