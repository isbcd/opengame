import assert from 'node:assert/strict';
import { test } from 'node:test';
import { quoteSpecCode, quoteSpecMessage } from '../../opentv-shared/quote-spec.ts';
import { getTranslations } from '../web/src/i18n/index.ts';
import { locales } from '../web/src/i18n/locale.ts';
import { formatUserError, isContentSafetyError } from '../web/src/utils/errorDisplay.ts';

test('renders the rejected setting and only verified choices in every supported locale', () => {
  const raw = quoteSpecMessage('resolution', ['480p', '1080p']);
  const seen = new Set<string>();
  for (const locale of locales) {
    const render = getTranslations(locale).quoteSpec;
    const message = render(raw);
    assert.match(message, locale === 'zh-CN' || locale === 'ja-JP' ? /480p、1080p/ : /480p, 1080p/);
    assert.equal(formatUserError(raw, locale, { errorCode: quoteSpecCode }), message);
    assert.equal(formatUserError(quoteSpecCode + ': ' + raw, locale), message);
    assert.notEqual(render(quoteSpecMessage('audio', [])), render(quoteSpecMessage('references', [])));
    assert.doesNotMatch(render(quoteSpecMessage('resolution', ['private detail'])), /private detail/);
    seen.add(message);
  }
  assert.equal(seen.size, 11);
});

test('policy codes, text-only rejections and unknown codes are not rate limits', () => {
  for (const errorCode of ['CONTENT_POLICY_VIOLATION', 'invalid_request', undefined] as const) {
    const raw = errorCode === 'CONTENT_POLICY_VIOLATION' ? 'blocked' : '内容审核未通过';
    assert.match(formatUserError(raw, 'zh-CN', { errorCode }), /内容未通过审核/);
    assert.match(formatUserError(raw, 'en-US', { errorCode }), /Content review failed/);
  }
  assert.equal(formatUserError('Voice not found', 'en-US', { errorCode: 'voice_not_found' }), 'Voice not found');
  assert.match(formatUserError('', 'en-US', { errorCode: 'rate_limited' }), /Too many requests/);
});

test('audio choices and durations use human-readable units, including older saved messages', () => {
  for (const locale of locales) {
    const render = getTranslations(locale).quoteSpec;
    const switches = render(quoteSpecMessage('audio', ['true', 'false']));
    const audio = quoteSpecMessage('audio', ['On', 'Off']);
    assert.equal(formatUserError(audio, locale), switches);
    assert.equal(formatUserError(audio, locale, { errorCode: quoteSpecCode }), switches);
    assert.doesNotMatch(switches, /true|false/);
    assert.notEqual(switches, render(quoteSpecMessage('audio', [])));
    if (locale === 'zh-CN') {
      assert.match(switches, /开、关/);
      assert.match(render(quoteSpecMessage('duration', ['5s'])), /5 秒/);
    }
    if (locale === 'en-US') assert.match(switches, /On \/ Off/);
  }
});

test('localizes reference replacement guidance for both new and previously saved notices', () => {
  const saved = 'Reference media unavailable. Adjust the settings and request a new quote.';
  const message = quoteSpecMessage('references', []);
  const seen = new Set<string>();
  for (const locale of locales) {
    const render = getTranslations(locale).quoteSpec;
    assert.equal(render(saved), render(message));
    if (locale === 'zh-CN') assert.equal(render(message), '当前参考素材不可用。请更换或移除后重新获取报价。');
    if (locale === 'en-US') assert.equal(render(message), 'Reference media unavailable. Replace or remove it, then request a new quote.');
    seen.add(render(message));
  }
  assert.equal(seen.size, 11);
});

test('lowercase asynchronous moderation codes keep the review message and edit action with a generic body', () => {
  const errorCode = 'content_policy_violation';
  assert.match(formatUserError('Request rejected', 'zh-CN', { errorCode }), /内容未通过审核/);
  assert.equal(isContentSafetyError('Request rejected', errorCode), true);
});
