import { z } from 'zod';
import { SIGNUP_RESTRICTED, signupRestrictionMessage } from '../../shared/signup-grant.ts';
import { GatewayError, MissingSignupOptionsError } from './model-gateway.ts';

export function parseErrorBody(rawText: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(rawText);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    // fail-open: Non-JSON error pages still use HTTP status classification without exposing the raw body.
    return {};
  }
}

// AMR #2093 only exposed this diagnostic in issues. Remove once all deployments send the stable code.
const legacySignupIssue = z.object({ message: z.string().includes('not available for signup credit') });
const signupOptions = z.object({
  field: z.enum(['quality', 'size']),
  allowed: z.array(z.string().regex(/^[a-z0-9_.-]{1,32}$/i)).max(32),
  defaultValue: z.string(),
}).refine(({ allowed, defaultValue }) => allowed.includes(defaultValue));

// Estimates omit issues. The stable code takes precedence on both endpoints.
export function signupRestrictionError(status: number, body: Record<string, unknown>): GatewayError | undefined {
  if (status !== 403) return;
  if (body.error !== SIGNUP_RESTRICTED && !(body.error === 'invalid_request'
    && Array.isArray(body.issues) && body.issues.some(issue => legacySignupIssue.safeParse(issue).success))) return;

  const options = { status, retryable: false, upstreamCode: SIGNUP_RESTRICTED };
  const parsed = signupOptions.safeParse(body.details);
  if (!parsed.success) return new MissingSignupOptionsError(SIGNUP_RESTRICTED, signupRestrictionMessage(), options);
  const { field, allowed, defaultValue } = parsed.data;
  const message = signupRestrictionMessage({ [field]: { allowedValues: allowed, defaultValue } });
  return new GatewayError(SIGNUP_RESTRICTED, message, options);
}
