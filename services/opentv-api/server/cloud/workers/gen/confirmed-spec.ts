import { quoteSpecCode, quoteSpecMessage, validQuoteOption, type QuoteField } from '../../../../../../packages/opentv-shared/quote-spec.ts';
import { parseAmrUnsupportedProfileError } from '../../pilot/model-capabilities.ts';
import { isContentPolicyCode } from '../../metrics.ts';

function rejectedField(detail: string): QuoteField {
  if (/output[ _]profile/i.test(detail)) return 'profile';
  if (/resolution/i.test(detail)) return 'resolution';
  if (/generate_audio|\baudio\b/i.test(detail)) return 'audio';
  if (/\bratios?\b|aspect_ratio/i.test(detail)) return 'ratio';
  if (/duration/i.test(detail)) return 'duration';
  if (/quality/i.test(detail)) return 'quality';
  if (/reference|images?\b|image_url|videos?\b|first_frame|last_frame|multimodal|\bedits?\b/i.test(detail)) return 'references';
  if (/count|number of outputs/i.test(detail)) return 'count';
  return 'settings';
}

export function confirmedSpecFailure(rawCode: unknown, message: string) {
  const code = typeof rawCode === 'string' ? rawCode : '';
  if (isContentPolicyCode(code)) {
    return { code: 'CONTENT_POLICY_VIOLATION', message: 'Content blocked by safety checks.' };
  }
  const field = rejectedField(message + ' ' + code);
  // Only accept an explicit supported list, never the rejected value or surrounding prose.
  const profiles = /\bsupported\s+\{\s*aspect_ratio\s*,\s*resolution\s*\}\s+profiles\s*:[^;\n]*/i.exec(message);
  const list = /\bsupported\s+(resolutions?|(?:aspect[ _])?ratios?|durations?|quality|counts?|generate_audio)\s*:\s*([^;\n]+)/i.exec(message);
  const values = field === 'profile' && profiles
    ? parseAmrUnsupportedProfileError('unpublished output profile; ' + profiles[0]).map(p => p.aspect_ratio + ' / ' + p.resolution)
    : list && rejectedField(list[1]) === field
      ? list[2].split(',').map(value => value.trim())
      : [];
  const options = [...new Set(values.filter(value => validQuoteOption(field, value)))].slice(0, 6);
  return { code: quoteSpecCode, message: quoteSpecMessage(field, options) };
}
