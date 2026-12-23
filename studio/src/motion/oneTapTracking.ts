import { V2_UUID_RE } from '../../../tracking/v2/contract.ts';
import { oneTapSpecs, type V2OneTapEvent } from '../../../tracking/v2/oneTap.ts';

// Project only registered diagnostics. The envelope supplies surface and UA-derived device type.
// Never forward attribution, plan details, arbitrary GIS strings or the credential response.
export function projectOneTapFields(event: V2OneTapEvent, fields: Record<string, unknown>): Record<string, unknown> | null {
  if (fields.surface !== 'motion_web' || typeof fields.attempt_id !== 'string' || !V2_UUID_RE.test(fields.attempt_id)) return null;
  const properties: Record<string, unknown> = {};
  for (const [key, spec] of Object.entries(oneTapSpecs[event].fields)) {
    const raw = fields[key];
    const value = typeof raw === 'string' ? raw.toLowerCase() : raw;
    if (spec.type === 'boolean' && typeof value !== 'boolean') return null;
    if (spec.enumValues && (typeof value !== 'string' || !spec.enumValues.includes(value))) {
      if (key !== 'reason' && key !== 'select_by') return null;
      properties[key] = 'unknown';
    } else {
      properties[key] = value;
    }
  }
  return properties;
}
