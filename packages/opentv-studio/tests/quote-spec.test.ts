import assert from 'node:assert/strict';
import { test } from 'node:test';
import { quoteSpecCode, quoteSpecMessage } from '../../opentv-shared/quote-spec.ts';
import { getTranslations } from '../web/src/i18n/index.ts';
import { locales } from '../web/src/i18n/locale.ts';
import { formatUserError } from '../web/src/utils/errorDisplay.ts';

test('renders the rejected setting and only verified choices in every supported locale', () => {
  const raw = quoteSpecMessage('resolution', ['480p', '1080p']);
  const seen = new Set<string>();
  for (const locale of locales) {
    const render = getTranslations(locale).quoteSpec;
    const message = render(raw);
    assert.match(message, /480p, 1080p/);
    assert.equal(formatUserError(raw, locale, { errorCode: quoteSpecCode }), message);
    assert.equal(formatUserError(quoteSpecCode + ': ' + raw, locale), message);
    assert.notEqual(render(quoteSpecMessage('audio', [])), render(quoteSpecMessage('references', [])));
    assert.doesNotMatch(render(quoteSpecMessage('resolution', ['private detail'])), /private detail/);
    seen.add(message);
  }
  assert.equal(seen.size, 11);
});
