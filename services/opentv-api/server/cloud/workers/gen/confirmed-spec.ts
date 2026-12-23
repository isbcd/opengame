import { quoteSpecCode, quoteSpecMessage, validQuoteOption, type QuoteField } from '../../../../../../packages/opentv-shared/quote-spec.ts';
import { parseAmrUnsupportedProfileError } from '../../pilot/model-capabilities.ts';
import { isContentPolicyCode } from '../../metrics.ts';

function rejectedField(detail: string): QuoteField {
  if (/output[ _]profile/i.test(detail)) return 'profile';
  if (/resolution|清晰度|分辨率/i.test(detail)) return 'resolution';
  if (/generate_audio|\baudio\b|声音|音频/i.test(detail)) return 'audio';
  if (/\bratios?\b|aspect_ratio|画面比例|宽高比/i.test(detail)) return 'ratio';
  if (/duration|时长/i.test(detail)) return 'duration';
  if (/quality|画质/i.test(detail)) return 'quality';
  if (/reference|input[ _](?:images?|videos?)|image_url|first_frame|last_frame|multimodal|vision|\bedits?\b|参考素材/i.test(detail)) return 'references';
  if (/count|number of outputs|生成数量/i.test(detail)) return 'count';
  if (/(?:images|videos) (?:not supported|unsupported)|does not support (?:images|videos)|at most \d+ images/i.test(detail)) return 'references';
  return 'settings';
}

export function confirmedSpecFailure(rawCode: unknown, message: string) {
  const code = typeof rawCode === 'string' ? rawCode : '';
  if (isContentPolicyCode(code)) {
    return { code: 'CONTENT_POLICY_VIOLATION', message: 'Content blocked by safety checks.' };
  }
  // Only accept an explicit supported list, never the rejected value or surrounding prose.
  const profiles = /\bsupported\s+\{\s*aspect_ratio\s*,\s*resolution\s*\}\s+profiles\s*:[^;\n]*/i.exec(message);
  const list = /(?:\bsupported\s+|支持的)(resolutions?|(?:aspect[ _])?ratios?|durations?|quality|counts?|generate_audio|清晰度|分辨率|画面比例|宽高比)\s*[:：]\s*([^;；。\n]+)/i.exec(message);
  const field = profiles ? 'profile' : rejectedField(list?.[1] ?? (message + ' ' + code));
  const values = profiles
    ? parseAmrUnsupportedProfileError('unpublished output profile; ' + profiles[0]).map(p => p.aspect_ratio + ' / ' + p.resolution)
    : list
      ? list[2].replace(/\.$/, '').split(/[,，、]/).map(value => value.trim())
      : [];
  const options = [...new Set(values.filter(value => validQuoteOption(field, value)))].slice(0, 6);
  return { code: quoteSpecCode, message: quoteSpecMessage(field, options) };
}
