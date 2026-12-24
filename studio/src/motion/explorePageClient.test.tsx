// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { constants, createDecipheriv, generateKeyPairSync, privateDecrypt } from 'node:crypto';
import { buildStudioPrismVisualConfig, encryptStudioVisualEnvelope, EXPLORE_PAGE_VISUAL_RESOURCE_ID } from '../../../shared/prism-visual-manifest';
import { I18nProvider, type Locale } from '../i18n/I18n';
import { safeLocalStorage } from '../utils/safeStorage';
import {
  EXPLORE_PAGE_RESOURCE_ID,
  isExploreSectionActive,
  isValidExplorePageEnvelope,
  loadExplorePageConfig,
  readCachedExplorePage,
  resetExplorePageCacheForTests,
  resolveExplorePageLocaleUrl,
  resolveExplorePageSections,
  seedExplorePageCacheForTests,
  type ExplorePageContent,
} from './explorePageClient';
import { HomeLanding } from './HomeLanding';
import { HomeModelGrid } from './HomeModelGrid';

const originalFetch = globalThis.fetch;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('explorePageClient', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    resetExplorePageCacheForTests();
    safeLocalStorage()?.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    container.remove();
    globalThis.fetch = originalFetch;
    resetExplorePageCacheForTests();
    safeLocalStorage()?.clear();
  });

  async function mount(node: React.ReactNode, initialLocale?: Locale) {
    root = createRoot(container);
    await act(async () => {
      root?.render(<I18nProvider initialLocale={initialLocale}>{node}</I18nProvider>);
    });
  }

  it('resolves locale URLs using canonical 11-locale normalization', () => {
    expect(resolveExplorePageLocaleUrl('prod', 'zh-CN')).toBe(
      `https://r.open-design.ai/resources/${EXPLORE_PAGE_RESOURCE_ID}/channels/default/zh.json`,
    );
    expect(resolveExplorePageLocaleUrl('prod', 'pt-BR')).toBe(
      `https://r.open-design.ai/resources/${EXPLORE_PAGE_RESOURCE_ID}/channels/default/pt-br.json`,
    );
    expect(resolveExplorePageLocaleUrl('dev', 'en', 'default', 'https://example.test')).toBe(
      `https://example.test/resources/${EXPLORE_PAGE_RESOURCE_ID}/channels/default/en.json`,
    );
  });

  it('accepts valid payloads and rejects malformed nested section envelopes', () => {
    expect(isValidExplorePageEnvelope({ content: {} })).toBe(true);
    expect(isValidExplorePageEnvelope({ content: { modelGrid: { items: [] } } })).toBe(true);
    expect(isValidExplorePageEnvelope({ content: null })).toBe(false);
    expect(isValidExplorePageEnvelope({ content: { promoCard: 'bad' } })).toBe(false);
    expect(isValidExplorePageEnvelope({ content: { editorialPicks: {} } })).toBe(false);
    expect(isValidExplorePageEnvelope({ content: { featureBanners: { seedance: {} } } })).toBe(false);
    expect(isValidExplorePageEnvelope({ content: { featuredModels: { items: 'bad' } } })).toBe(false);
    expect(isValidExplorePageEnvelope({ content: { gameLeaderboard: { excludedGameIds: 'bad' } } })).toBe(false);
    expect(
      isValidExplorePageEnvelope({
        content: {
          editorialPicks: {
            heading: 'Hot',
            segments: [
              {
                key: 'seg-1',
                featured: { id: 'g1', title: 'T', meta: 'M', genreLabel: 'Action', genre: 'action' },
                quad: [],
              },
            ],
          },
        },
      }),
    ).toBe(false);
    expect(
      isValidExplorePageEnvelope({
        content: {
          featureBanners: {
            seedance: {
              hubId: 'seedance-2-5',
              heading: 'Seedance',
              emblemMain: 'SEEDANCE',
              emblemVersion: '2.5',
              subtitle: 'Sub',
              ctaLabel: 'CTA',
              actionLabel: 'Use',
              clips: [
                {
                  id: 'c1',
                  title: 'Clip',
                  category: 'Cinema',
                  sceneId: 'invalid-scene',
                  prompt: 'p',
                  posterUrl: 'https://example.test/p.jpg',
                  videoUrl: 'https://example.test/v.mp4',
                },
              ],
            },
          },
        },
      }),
    ).toBe(false);
    expect(isValidExplorePageEnvelope(null)).toBe(false);

    // Defensive check: resolveExplorePageSections never throws even on malformed partial objects.
    const sections = resolveExplorePageSections(
      { editorialPicks: {} as never, featureBanners: { seedance: {} as never } },
      { showHotGames: true, gamesEnabled: true },
    );
    expect(sections.showEditorialPicks).toBe(false);
    expect(sections.showSeedanceBanner).toBe(false);
  });

  it('evaluates optional section enabled flags and schedule windows accurately', () => {
    const now = Date.parse('2026-12-23T12:00:00Z');
    expect(isExploreSectionActive(undefined, now)).toBe(false);
    expect(isExploreSectionActive({ enabled: false }, now)).toBe(false);
    expect(isExploreSectionActive({}, now)).toBe(true);
    expect(isExploreSectionActive({ startsAt: '2026-12-24T00:00:00Z' }, now)).toBe(false);
    expect(isExploreSectionActive({ endsAt: '2026-12-23T00:00:00Z' }, now)).toBe(false);
    expect(
      isExploreSectionActive({ startsAt: '2026-12-01T00:00:00Z', endsAt: '2027-01-01T00:00:00Z' }, now),
    ).toBe(true);
  });

  it('loads locale payload, caches in localStorage, and falls back to en on 404', async () => {
    const calls: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith('/fr.json')) {
        return new Response('Not Found', { status: 404 });
      }
      return new Response(
        JSON.stringify({
          locale: 'en',
          defaultLocale: 'en',
          generation: 1,
          version: '0.1.0',
          content: {
            promoCard: {
              campaignId: 'spring_2027',
              sectionLabel: 'Spring Promo',
              titleLead: 'SPRING',
              titleHighlight: '50% OFF',
              headline: 'Spring campaign copy',
              primaryCta: 'Claim Spring Offer',
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    const loaded = await loadExplorePageConfig('fr', 'dev', 'default', 'https://example.test');
    expect(loaded?.content.promoCard?.primaryCta).toBe('Claim Spring Offer');
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatch(/\/fr\.json$/);
    expect(calls[1]).toMatch(/\/en\.json$/);

    const cached = readCachedExplorePage('fr', 'dev', 'default');
    expect(cached?.content.promoCard?.campaignId).toBe('spring_2027');
  });

  it('hides unconfigured Explore sections when Prism config omits them', async () => {
    const emptyConfig: ExplorePageContent = {};
    await mount(
      <HomeLanding
        showCampaignHero
        modelsFirst
        exploreConfig={emptyConfig}
        active
        onExpireCampaign={vi.fn()}
        onOpenModelHub={vi.fn()}
        onOpenAgent={vi.fn()}
        onOpenModel={vi.fn()}
      />,
    );

    expect(container.querySelector('.om-home-row-studios-section')).toBeNull();
    expect(container.querySelector('.om-home-model-grid')).toBeNull();
    expect(container.querySelector('.om-home-grid-campaign')).toBeNull();
  });

  it('renders only configured sections and exact Prism copy/order in HomeModelGrid', async () => {
    const partialConfig: ExplorePageContent = {
      promoCard: {
        campaignId: 'custom_prism_promo',
        sectionLabel: 'Prism Promo',
        titleLead: 'PRISM',
        titleHighlight: 'LIVE DEAL',
        headline: 'Configured directly from OD Cloud Prism',
        primaryCta: 'Get Prism Deal',
      },
      modelGrid: {
        sectionLabel: 'Prism Models',
        items: [
          { modelId: 'seedream-5.5', medium: 'image', note: 'Prism custom image note', badge: { label: 'HOT', tone: 'new' } },
        ],
      },
    };

    await mount(
      <HomeModelGrid
        active
        showCampaign={false}
        exploreConfig={partialConfig}
        onExpireCampaign={vi.fn()}
        onNavigate={vi.fn()}
      />,
    );

    expect(container.textContent).toContain('Configured directly from OD Cloud Prism');
    expect(container.textContent).toContain('Get Prism Deal');
    expect(container.textContent).toContain('Prism custom image note');
    expect(container.querySelectorAll('.om-home-model-tile')).toHaveLength(1);
    expect(container.querySelector('.om-home-model-tile')?.getAttribute('data-model')).toBe('seedream-5.5');
  });

  it('supports synchronous cache seeding for deterministic test hydration', () => {
    seedExplorePageCacheForTests('zh-CN', {
      modelGrid: {
        items: [{ modelId: 'magi-2', medium: 'video', note: '测试缓存文案' }],
      },
    });
    const cached = readCachedExplorePage('zh-CN');
    expect(cached?.content.modelGrid?.items[0]?.note).toBe('测试缓存文案');
  });

  it('sets data-prism-locale on documentElement and renders Prism Visual anchors on Explore sections', async () => {
    const content: ExplorePageContent = {
      promoCard: {
        campaignId: 'year_end_2026',
        sectionLabel: '年终促销',
        titleLead: 'YEAR END',
        titleHighlight: '60% OFF',
        headline: '限时特惠',
        primaryCta: '立即领取',
      },
      modelGrid: {
        items: [
          { modelId: 'nano-banana-3', medium: 'image', label: 'Nano Banana 3', note: '高速生图', badge: { label: '新', tone: 'new' } },
        ],
      },
    };
    await mount(
      <HomeModelGrid
        active
        showCampaign={false}
        exploreConfig={content}
        onExpireCampaign={vi.fn()}
        onNavigate={vi.fn()}
      />,
      'zh-CN',
    );

    expect(document.documentElement.lang).toBe('zh-CN');
    expect(document.documentElement.getAttribute('data-prism-locale')).toBe('zh');
    expect(container.querySelector("[data-prism-scope='promoCard'] [data-prism-field='headline']")?.textContent).toBe('限时特惠');
    expect(container.querySelector(".om-home-model-grid-tiles [data-model='nano-banana-3'] [data-prism-field='note']")?.textContent).toBe('高速生图');
    expect(container.querySelector(".om-home-model-grid-tiles [data-model='nano-banana-3'] [data-prism-field='badge.label']")?.textContent).toBe('新');
  });

  it('builds a document-locale Prism Visual manifest and encrypts a decryptable VisualEnvelope', () => {
    const manifest = buildStudioPrismVisualConfig({ environment: 'prod', buildRef: 'sha-explore' });
    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.routes.map(r => r.pattern)).toEqual(['/explore/', '/studio/explore/']);
    for (const route of manifest.routes) {
      expect(route.localeSource).toBe('document');
      expect(route.bindings[0]?.resourceId).toBe(EXPLORE_PAGE_VISUAL_RESOURCE_ID);
      expect(route.overrides.length).toBeGreaterThan(10);
      expect(route.overrides.some(rule => rule.pointer.startsWith('/campaignHero'))).toBe(false);
      expect('/campaignHero/channels' in route.listPolicies).toBe(false);
    }

    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const envelope = encryptStudioVisualEnvelope(manifest, pubPem, 'k-test');
    expect(envelope.v).toBe(1);
    expect(envelope.alg).toBe('RSA-OAEP-256+A256GCM');
    expect(envelope.kid).toBe('k-test');

    const dek = privateDecrypt(
      { key: privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
      Buffer.from(envelope.ek, 'base64'),
    );
    const iv = Buffer.from(envelope.iv, 'base64');
    const ctWithTag = Buffer.from(envelope.ct, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', dek, iv);
    decipher.setAuthTag(ctWithTag.subarray(ctWithTag.length - 16));
    const decrypted = JSON.parse(
      Buffer.concat([decipher.update(ctWithTag.subarray(0, ctWithTag.length - 16)), decipher.final()]).toString('utf8'),
    ) as typeof manifest;
    expect(decrypted).toEqual(manifest);
  });
});
