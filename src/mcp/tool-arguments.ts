import { validateInput } from '../../shared/phase1-tools.ts';
import { projectManagementTool } from '../../shared/project-management.ts';
import { publicToolName } from '../../shared/public-names.mjs';
import { ToolInputError } from '../../shared/tool-input-error.ts';

type Args = Record<string, unknown>;

export function isArgumentObject(value: unknown): value is Args {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function safeNumber(value: number, source: string): boolean {
  if (!Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER) return false;
  const canonical = String(value);
  if (source === canonical) return true;
  const prefix = Number.isInteger(value) ? canonical + '.' : canonical;
  return !canonical.includes('e') && source.startsWith(prefix) && /^0+$/.test(source.slice(prefix.length));
}

// JSON.parse alone silently keeps the last duplicate key, including escaped spellings of "action".
function parseContainer(text: string, field: string): unknown {
  const kind = text.startsWith('[') ? 'array' : 'object';
  const invalid = () => new ToolInputError(
    `${field} must be a JSON ${kind} with unique keys and safe numbers.`, field, 'invalid_format',
  );
  let keys = 0;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text, (_key, value, context?: { source?: string }) => {
      if (isArgumentObject(value)) keys += Object.keys(value).length;
      if (typeof value === 'number' && context?.source && !safeNumber(value, context.source)) {
        throw new SyntaxError();
      }
      return value;
    });
  } catch {
    // Never echo the JSON parser's excerpt of the caller's payload.
    throw invalid();
  }
  // Count only separators outside JSON strings.
  const separators = text.replace(/"(?:[^"\\]|\\.)*"/g, '').split(':').length - 1;
  if (keys !== separators) throw invalid();
  return parsed;
}

// Only coerce values with an explicit schema. Preserve free text, paths and opaque payloads verbatim.
export function normalizeArgument(schema: unknown, raw: unknown, field = 'arguments'): unknown {
  if (!isArgumentObject(schema)) return raw;
  let value = raw;
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (Array.isArray(schema.enum)) return text;
    if (schema.type === 'boolean' && /^(true|false)$/i.test(text)) return text.toLowerCase() === 'true';
    if (schema.type === 'integer' || schema.type === 'number') {
      const n = Number(text);
      if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(text) && safeNumber(n, text)) return n;
    }
    if (schema.type === 'string' && (schema.pattern || field.endsWith('Id')
      || field === 'params.subAction' || field === 'params.action')) return text;
    if ((schema.type === 'object' && text.startsWith('{')) || (schema.type === 'array' && text.startsWith('['))) {
      value = parseContainer(text, field);
    }
  }
  if (Array.isArray(schema.oneOf) && isArgumentObject(value) && typeof value.type === 'string') {
    const type = value.type.trim();
    const variant = schema.oneOf.find(item => item.properties?.type?.enum?.includes(type));
    if (variant) return normalizeArgument(variant, value, field);
  }
  if (schema.type === 'array' && Array.isArray(value)) {
    return value.map((item, index) => normalizeArgument(schema.items, item, `${field}[${index}]`));
  }
  if (schema.type !== 'object' || !isArgumentObject(value) || !isArgumentObject(schema.properties)) return value;

  const properties = schema.properties;
  const out = { ...value };
  for (const key of Object.keys(value)) {
    const canonical = key.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());
    if (!Object.hasOwn(properties, canonical)) continue;
    const path = field === 'arguments' ? canonical : `${field}.${canonical}`;
    if (canonical !== key) {
      if (Object.hasOwn(out, canonical)) {
        throw new ToolInputError(`Pass only ${path}, without ${key}.`, path, 'invalid_combination');
      }
      delete out[key];
    }
    out[canonical] = normalizeArgument(properties[canonical], value[key], path);
  }
  return out;
}

// project_manage is a telemetry bucket, not a callable alias. Keep the dispatch allowlist explicit.
export const recoverableTools: ReadonlySet<string> = new Set([
  'opendesign_project_read', 'opendesign_project_write', 'opendesign_verify', 'opendesign_studio_action',
  projectManagementTool.name, publicToolName('motion_get_project'),
]);

export function normalizeToolArguments(name: string, schema: unknown, raw: unknown): Args {
  const args = normalizeArgument(schema, raw);
  if (!isArgumentObject(args)) throw new ToolInputError('arguments must be an object.', 'arguments', 'invalid_type');
  if (isArgumentObject(args.params) && Object.hasOwn(args.params, 'project_id')) {
    throw new ToolInputError('Pass projectId only at the top level.', 'params.project_id', 'invalid_combination');
  }
  if (name === 'opendesign_studio_action' && isArgumentObject(args.params)) {
    args.params = normalizeArgument({
      type: 'object', properties: { subAction: { type: 'string' }, action: { type: 'string' } },
    }, args.params, 'params');
  }
  return args;
}

const inspectSchema = {
  type: 'object', additionalProperties: true,
  properties: {
    compositionPath: { type: 'string', minLength: 1 },
    offset: { type: 'integer', minimum: 0 },
    limit: { type: 'integer', minimum: 1, maximum: 100 },
  },
};

export function normalizeMotionInspection(params: Args) {
  const input = normalizeArgument(inspectSchema, params, 'params') as Args;
  validateInput(inspectSchema, input, 'params', 'params');
  return {
    compositionPath: typeof input.compositionPath === 'string' && input.compositionPath.trim()
      ? input.compositionPath.trim() : 'index.html',
    ...(typeof input.offset === 'number' ? { offset: input.offset } : {}),
    ...(typeof input.limit === 'number' ? { limit: input.limit } : {}),
  };
}

function example(name: string, args: Args) {
  const studio = args.studio === 'motion' ? 'motion' : 'game';
  switch (name) {
    case 'opendesign_project_read':
      return args.studio === 'design' ? { studio: 'design', action: 'get', projectId: 'PROJECT_ID' } : { studio, action: 'list' };
    case 'opendesign_project_write':
      return {
        studio: args.studio === 'design' ? 'design' : studio, action: 'create', requestId: 'REQUEST_ID', title: 'Demo',
        ...(studio === 'motion' ? { requirements: 'Demo' } : {}),
      };
    case 'opendesign_verify':
      return { studio, verifier: studio === 'motion' ? 'info' : 'validate', projectId: 'PROJECT_ID' };
    case 'opendesign_studio_action':
      return studio === 'motion' ? { studio, action: 'work_round' } : { studio, action: 'search_game_props', projectId: 'PROJECT_ID' };
    case projectManagementTool.name:
      return { action: 'info', projectId: 'project' };
    default:
      return {};
  }
}

export function argumentHint(name: string, args: Args, error: ToolInputError): ToolInputError {
  const field = error.invalid_field;
  const detail = error.message.replace(/^INVALID_ARGUMENT: /, '').replace(/[\r\n]+/g, ' ').slice(0, 260);
  const fix = error.validation_rule === 'unknown_field' ? 'Remove the unknown field.' :
    error.validation_rule === 'missing' && /Id$|^(title|prompt|requirements)$/.test(field) ? 'Supply a non-empty string.' : '';
  return new ToolInputError(
    [detail.includes(field.replaceAll('[]', '')) || field === 'unknown_field' || detail.startsWith('arguments.')
      ? detail : `${field}: ${detail}`, fix,
      `Example (replace IDs): ${JSON.stringify(example(name, args))}`].filter(Boolean).join(' '),
    field, error.validation_rule,
  );
}
