import { isExcludedPolicyText, policyRejectionStage } from '../../tracking/v2/policy-rejection.ts';

// Availability, timeout, billing/quota/rate-limit and risk-policy faults share tokens with content
// moderation codes but are never content-policy rejections. Applied before the positive match.
const NON_CONTENT_POLICY_CODE_RE =
  /(?:unavailable|timeout|timed_out|service_error|internal_error|bad_gateway|unreachable|overload|rate_limit|quota|billing|risk_policy|insufficient)/;

export function isNonContentPolicyFault(text: string) {
  return NON_CONTENT_POLICY_CODE_RE.test(text.toLowerCase().replace(/[ -]/g, '_'));
}

export interface TrackingError {
  code?: unknown;
  status?: unknown;
  statusCode?: unknown;
  authExpired?: unknown;
  billing?: { code?: unknown };
  message?: unknown;
  policyCategory?: unknown;
}

// Only the sidecar and web handle provider responses. Keep their parser out of Electron startup.
declare const __OPENTV_MAIN_PROCESS__: boolean;
export function trackingPolicy(error: unknown) {
  if (typeof __OPENTV_MAIN_PROCESS__ !== 'undefined' && __OPENTV_MAIN_PROCESS__) return;
  if (typeof error === 'string') return contentPolicyCategory(error);
  const record = error as TrackingError;
  // Provider errors can have a truncated or redacted message by this point.
  const category = record.policyCategory;
  if (category === 'input_policy_rejected' || category === 'output_policy_rejected' || category === 'content_policy') {
    return category;
  }
  // Let the text classifier handle a plain Error after checking cancellation, HTTP status and timeout.
  const message = error instanceof Error && typeof record.status !== 'number' && typeof record.statusCode !== 'number'
    ? undefined : record.message;
  return contentPolicyCategory([record.code, message].filter(v => typeof v === 'string').join(' '));
}

// Inspect provider codes before redaction. Never carry the original body into telemetry.
export function contentPolicyCategory(text: string, knownPolicyCode = false) {
  if (isNonContentPolicyFault(text) || isExcludedPolicyText(text)) return;
  const stage = policyRejectionStage({ text });
  const sides = new Set(Array.from(text.matchAll(/(?<![a-z0-9])(input|output)(?:[_\s-]*policy|(?:image|text|prompt|audio|video)?sensitivecontentdetected)/gi),
    match => match[1].toLowerCase()));
  if (stage) sides.add(stage);
  if (sides.size === 1) return sides.has('input') ? 'input_policy_rejected' : 'output_policy_rejected';
  if (knownPolicyCode || sides.size || /content[_\s-]*(policy|filter|moderation)|safety[_\s-]*(check|filter|violation|system)|moderation|sensitive[_\s-]*content|内容审核|内容未通过审核|安全审核|nsfw|violates?\s+.*policy/i.test(text)) {
    return 'content_policy';
  }
}
