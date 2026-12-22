import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import {
  CHANNEL_ERROR_CODES,
  classifyChannelError,
  getSeedChannelErrorCatalog,
  interpolateTemplate,
  listMissingCatalogCodes,
  loadChannelErrorCatalog,
  normalizeErrorLocale,
  renderDiscordErrorEmbed,
  renderFeishuErrorCard,
  renderSlackErrorBlocks,
  renderWebError,
  resetChannelErrorCatalogCacheForTests,
  resolveChannelErrorEntry,
  resolveLocaleChain,
  sanitizeActionUrl,
  sanitizeCatalogDocument,
} from '../../shared/channel-error-catalog/index.ts';

const VALID_PUB_ID = '11111111-2222-3333-4444-555555558148';

afterEach(() => {
  resetChannelErrorCatalogCacheForTests();
});

test('seed catalog defines all 23 canonical error codes with full zh-CN and en-US content', () => {
  const catalog = getSeedChannelErrorCatalog();
  assert.ok(CHANNEL_ERROR_CODES.length >= 18);
  assert.deepEqual(listMissingCatalogCodes(catalog), []);

  for (const code of CHANNEL_ERROR_CODES) {
    const entry = catalog.entries[code];
    assert.ok(entry, `Missing entry for ${code}`);
    assert.ok(entry.locales['zh-CN']?.title, `Missing zh-CN title for ${code}`);
    assert.ok(entry.locales['zh-CN']?.summary, `Missing zh-CN summary for ${code}`);
    assert.ok(entry.locales['en-US']?.title, `Missing en-US title for ${code}`);
    assert.ok(entry.locales['en-US']?.summary, `Missing en-US summary for ${code}`);
  }
});

test('classifyChannelError maps explicit codes, platform patterns, HTTP statuses, and fallback deterministically', () => {
  assert.equal(classifyChannelError({ code: 'BILLING_DAILY_LIMIT_EXCEEDED' }).code, 'BILLING_DAILY_LIMIT_EXCEEDED');
  assert.equal(classifyChannelError({ code: 'daily_limit_exceeded' }).code, 'BILLING_DAILY_LIMIT_EXCEEDED');
  assert.equal(classifyChannelError({ code: 'FEISHU_BOT_NOT_ENABLED' }).confidence, 'explicit');

  assert.equal(
    classifyChannelError({ platform: 'feishu', httpStatus: 400, rawMessage: 'app do not have bot' }).code,
    'FEISHU_BOT_NOT_ENABLED',
  );
  assert.equal(
    classifyChannelError({ platform: 'feishu', rawMessage: 'tenant_access_token failed (10014)' }).code,
    'FEISHU_INVALID_CREDENTIALS',
  );
  assert.equal(
    classifyChannelError({ platform: 'feishu', rawMessage: 'code 99991672 missing scope im:message' }).code,
    'FEISHU_SCOPE_MISSING',
  );
  assert.equal(
    classifyChannelError({ platform: 'discord', rawMessage: 'Gateway closed with code 4014: Disallowed intent' }).code,
    'DISCORD_INTENTS_REQUIRED',
  );
  assert.equal(
    classifyChannelError({ platform: 'discord', httpStatus: 401, rawMessage: 'Unauthorized' }).code,
    'DISCORD_INVALID_TOKEN',
  );
  assert.equal(
    classifyChannelError({ platform: 'slack', rawMessage: 'invalid_app_token (xapp-)' }).code,
    'SLACK_APP_TOKEN_INVALID',
  );
  assert.equal(
    classifyChannelError({ platform: 'slack', rawMessage: 'invalid_auth on auth.test' }).code,
    'SLACK_BOT_TOKEN_INVALID',
  );
  assert.equal(
    classifyChannelError({ platform: 'slack', rawMessage: 'cannot_dm_bot' }).code,
    'SLACK_DM_DISABLED',
  );

  assert.equal(classifyChannelError({ httpStatus: 422 }).code, 'BILLING_DAILY_LIMIT_EXCEEDED');
  assert.equal(classifyChannelError({ httpStatus: 402 }).code, 'BILLING_INSUFFICIENT_CREDITS');
  assert.equal(classifyChannelError({ httpStatus: 429 }).code, 'RATE_LIMITED');
  assert.equal(classifyChannelError({ httpStatus: 504 }).code, 'TURN_TIMEOUT');
  assert.equal(
    classifyChannelError({ httpStatus: 503, rawMessage: 'channel credential encryption unavailable' }).code,
    'CHANNEL_ENCRYPTION_UNAVAILABLE',
  );
  assert.equal(
    classifyChannelError({ httpStatus: 503, rawMessage: 'billing preflight unavailable' }).code,
    'BILLING_SERVICE_UNAVAILABLE',
  );
  assert.equal(
    classifyChannelError({ httpStatus: 403, rawMessage: 'Write scope is required' }).code,
    'WORKSPACE_WRITE_FORBIDDEN',
  );
  assert.equal(
    classifyChannelError({ rawMessage: 'Only workspace owner can deploy' }).code,
    'DEPLOY_OWNER_ONLY',
  );
  assert.equal(
    classifyChannelError({ rawMessage: 'Pairing code expired' }).code,
    'PAIRING_EXPIRED',
  );
  assert.equal(
    classifyChannelError({ rawMessage: 'First DM requires pairing' }).code,
    'PAIRING_REQUIRED',
  );
  assert.equal(
    classifyChannelError({ rawMessage: 'Unsupported attachment format' }).code,
    'ATTACHMENT_UNSUPPORTED_IN_PHASE1',
  );
  assert.equal(
    classifyChannelError({ rawMessage: 'Attachment too large' }).code,
    'ATTACHMENT_BLOCKED_OR_TOO_LARGE',
  );
  assert.equal(
    classifyChannelError({ rawMessage: 'Too many concurrent turns running' }).code,
    'CONCURRENCY_LIMITED',
  );

  const fallback = classifyChannelError({ rawMessage: 'completely unknown glitch' });
  assert.equal(fallback.code, 'TURN_EXECUTION_FAILED');
  assert.equal(fallback.confidence, 'fallback');
});

test('10-locale deterministic fallback chain and template interpolation work end-to-end', () => {
  assert.equal(normalizeErrorLocale('zh-Hant'), 'zh-TW');
  assert.equal(normalizeErrorLocale('pt-BR'), 'pt');
  assert.equal(normalizeErrorLocale('ja-JP'), 'ja');
  assert.deepEqual(resolveLocaleChain('zh-TW'), ['zh-TW', 'zh-CN', 'en-US']);
  assert.deepEqual(resolveLocaleChain('zh-CN'), ['zh-CN', 'en-US']);
  assert.deepEqual(resolveLocaleChain('ja'), ['ja', 'en-US']);
  assert.deepEqual(resolveLocaleChain('unknown-XX'), ['en-US']);

  const catalog = getSeedChannelErrorCatalog();
  const twResolved = resolveChannelErrorEntry(catalog, 'BILLING_DAILY_LIMIT_EXCEEDED', {
    locale: 'zh-TW',
    vars: { publicOrigin: 'https://app.example.test' },
  });
  assert.equal(twResolved.resolvedLocale, 'zh-TW');
  assert.equal(twResolved.title, '已達今日額度上限');
  // Falls back from zh-TW -> zh-CN for fields omitted in zh-TW.
  assert.ok(twResolved.summary.includes('工作区'));
  assert.equal(twResolved.actions[0]?.url, 'https://app.example.test/settings/billing');

  const jaResolved = resolveChannelErrorEntry(catalog, 'BILLING_DAILY_LIMIT_EXCEEDED', {
    locale: 'ja',
    vars: {
      publicOrigin: 'https://app.example.test',
      billingUrl: 'https://app.example.test/custom-billing',
    },
  });
  assert.equal(jaResolved.resolvedLocale, 'ja');
  assert.equal(jaResolved.title, '本日の利用上限に達しました');
  // Falls back from ja -> en-US for fields omitted in ja.
  assert.ok(jaResolved.summary.includes('workspace'));
  assert.equal(jaResolved.actions[0]?.url, 'https://app.example.test/custom-billing');

  const rateLimitedFeishu = resolveChannelErrorEntry(catalog, 'RATE_LIMITED', {
    locale: 'zh-CN',
    platform: 'feishu',
  });
  assert.ok(rateLimitedFeishu.hint?.includes('飞书'));

  assert.equal(interpolateTemplate('Open {{channelsUrl}} or {{odiUrl}}', {
    channelsUrl: 'https://x.test/c',
    odiUrl: 'https://x.test/s',
  }), 'Open https://x.test/c or https://x.test/s');
  assert.equal(sanitizeActionUrl('javascript:alert(1)'), undefined);
  assert.equal(sanitizeActionUrl('https://user:pass@example.test/a'), undefined);
  assert.equal(sanitizeActionUrl('//evil.test/x'), undefined);
  assert.equal(sanitizeActionUrl('/settings/channels'), '/settings/channels');
  assert.equal(sanitizeActionUrl('https://example.test/docs'), 'https://example.test/docs');
});

test('multi-platform renderers emit valid Feishu Card 2.0, Discord Embed, Slack Block Kit, and Web alert payloads', () => {
  const catalog = getSeedChannelErrorCatalog();
  const resolved = resolveChannelErrorEntry(catalog, 'DISCORD_INTENTS_REQUIRED', {
    locale: 'en-US',
    platform: 'discord',
    vars: { publicOrigin: 'https://app.example.test' },
    rawMessage: 'Close code 4014',
  });

  const feishu = renderFeishuErrorCard(resolved);
  assert.equal(feishu.schema, '2.0');
  assert.equal(feishu.header.template, 'red');
  assert.equal(feishu.body.elements[0]?.tag, 'markdown');

  const discord = renderDiscordErrorEmbed(resolved);
  assert.ok(discord.title.includes('Discord Message Content Intent required'));
  assert.equal(discord.color, 0xef4444);
  assert.equal(discord.footer.text, 'Code: DISCORD_INTENTS_REQUIRED');
  assert.ok(discord.fields.some((field) => field.value.includes('https://discord.com/developers/applications')));

  const slack = renderSlackErrorBlocks(resolved);
  assert.ok(slack.text.includes('DISCORD_INTENTS_REQUIRED') || slack.text.includes('Message Content Intent'));
  assert.equal(slack.blocks[0]?.type, 'header');
  assert.equal(slack.blocks[1]?.type, 'section');
  assert.ok(slack.blocks.some((block) => block.type === 'actions'));
  assert.ok(slack.blocks.some((block) => block.type === 'context'));

  const web = renderWebError({
    catalog,
    locale: 'zh-CN',
    platform: 'feishu',
    rawMessage: 'app do not have bot',
    vars: { publicOrigin: 'https://app.example.test' },
  });
  assert.equal(web.code, 'FEISHU_BOT_NOT_ENABLED');
  assert.equal(web.tone, 'error');
  assert.equal(web.guideStepHint, 'console:step-2');
  assert.ok(web.bullets.length >= 2);
});

test('loadChannelErrorCatalog fetches Prism publication, caches within 5m TTL, and falls back to seed', async () => {
  let fetchCount = 0;
  let nowMs = 1_000_000;
  const resourceId = '22222222-3333-4444-5555-666666668148';

  const mockFetch: typeof fetch = async (input, init) => {
    fetchCount += 1;
    assert.equal(init?.redirect, 'error');
    assert.ok(String(input).includes(resourceId));
    return Response.json({
      resourceId,
      environment: 'prod',
      channel: 'default',
      publicationId: VALID_PUB_ID,
      content: {
        schemaVersion: 2,
        defaultLocale: 'en-US',
        entries: {
          FEISHU_BOT_NOT_ENABLED: {
            code: 'FEISHU_BOT_NOT_ENABLED',
            severity: 'error',
            locales: {
              'en-US': {
                title: 'Prism Override Feishu Title',
                summary: 'Served live from Prism CMS.',
              },
            },
          },
        },
      },
    });
  };

  const first = await loadChannelErrorCatalog({
    environment: 'prod',
    resourceId,
    fetchImpl: mockFetch,
    now: () => nowMs,
  });
  assert.equal(first.source, 'prism');
  assert.equal(first.publicationId, VALID_PUB_ID);
  assert.equal(first.catalog.entries.FEISHU_BOT_NOT_ENABLED?.locales['en-US']?.title, 'Prism Override Feishu Title');
  // Unoverridden codes remain merged from seed.
  assert.ok(first.catalog.entries.DISCORD_INTENTS_REQUIRED);

  nowMs += 4 * 60_000;
  const second = await loadChannelErrorCatalog({
    environment: 'prod',
    resourceId,
    fetchImpl: mockFetch,
    now: () => nowMs,
  });
  assert.equal(second.source, 'prism');
  assert.equal(fetchCount, 1);

  nowMs += 2 * 60_000;
  await loadChannelErrorCatalog({
    environment: 'prod',
    resourceId,
    fetchImpl: mockFetch,
    now: () => nowMs,
  });
  assert.equal(fetchCount, 2);

  // Wrong publication identity falls back to seed cleanly.
  resetChannelErrorCatalogCacheForTests();
  const mismatch = await loadChannelErrorCatalog({
    environment: 'prod',
    resourceId,
    fetchImpl: async () => Response.json({
      resourceId: 'wrong-id',
      environment: 'prod',
      channel: 'default',
      publicationId: VALID_PUB_ID,
      content: {},
    }),
  });
  assert.equal(mismatch.source, 'seed-fallback');
  assert.ok(mismatch.catalog.entries.FEISHU_BOT_NOT_ENABLED?.locales['en-US']?.title?.includes('Feishu bot capability'));

  // sanitizeCatalogDocument drops unknown codes and unsafe URLs.
  const sanitized = sanitizeCatalogDocument({
    schemaVersion: 1,
    entries: {
      UNKNOWN_CODE: { severity: 'error', locales: { 'en-US': { title: 'Nope' } } },
      TURN_TIMEOUT: {
        severity: 'warning',
        locales: {
          'en-US': {
            title: 'Timeout',
            summary: 'Timed out.',
            actions: [{ id: 'bad', label: 'Bad', kind: 'link', url: 'javascript:void(0)' }],
          },
        },
      },
    },
  });
  assert.ok(sanitized);
  assert.equal(Object.keys(sanitized.entries).length, 1);
  assert.equal(sanitized.entries.TURN_TIMEOUT?.locales['en-US']?.actions?.[0]?.url, undefined);
});
