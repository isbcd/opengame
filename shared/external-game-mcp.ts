import { destructiveActionAnnotations, externalDestructiveActionAnnotations } from './mcp-tool-annotations.ts';

/** Hosted OpenDesign project operations available to external MCP clients (Game & Design Studios). */
const studio = { enum: ['game', 'design'] };
const gameStudio = { enum: ['game'] };
const designStudio = { enum: ['design'] };
const projectId = { type: 'string', minLength: 1, maxLength: 128 };
const versionId = { type: 'string', minLength: 1, maxLength: 200, pattern: '^\\S+$' };
const requestId = { type: 'string', pattern: '^[\\w-]{1,100}$' };
const path = { type: 'string', minLength: 1, maxLength: 240 };
const scenario = { enum: ['prototype', 'graphic', 'mobile', 'deck', 'webclone', 'dashboard', 'document', 'poster', 'webgl'] };
const templateId = { type: 'string', minLength: 1, maxLength: 120 };
const designSystemId = { type: 'string', minLength: 1, maxLength: 120 };
const read = { readOnlyHint: true, openWorldHint: false };
const write = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const approvalId = { type: 'string', format: 'uuid' };
const shareTarget = { enum: ['share'] };
const studioPreview = 'To preview the current saved project, open the returned studioUrl in the user’s local browser when supported, or give the user a clickable link.';

function object(properties: Record<string, unknown>, required = Object.keys(properties)) {
  return { type: 'object', properties, required, additionalProperties: false };
}

export const externalGameTools = [
  {
    name: 'opendesign_project_read', title: 'OpenDesign · Read Projects',
    description: `List your hosted game or design projects (studio="game" or "design") or get one by projectId for its versionId and studioUrl. ${studioPreview}`,
    inputSchema: {
      ...object({ studio, action: { enum: ['list', 'get'] }, projectId }, ['studio', 'action']),
      oneOf: [object({ studio, action: { enum: ['list'] } }), object({ studio, action: { enum: ['get'] }, projectId })],
    },
    annotations: read,
  },
  {
    name: 'opendesign_project_write', title: 'OpenDesign · Create Project',
    description: `Create an owned game or design project (studio="game" or "design") with a title and a stable requestId. For design projects, optionally pass scenario, templateId, or designSystemId. Reuse that requestId when retrying. ${studioPreview}`,
    inputSchema: {
      ...object({
        studio,
        action: { enum: ['create'] },
        title: { type: 'string', minLength: 1, maxLength: 200 },
        requestId,
        scenario,
        templateId,
        designSystemId,
      }, ['studio', 'action', 'title', 'requestId']),
      oneOf: [
        object({ studio: gameStudio, action: { enum: ['create'] }, title: { type: 'string', minLength: 1, maxLength: 200 }, requestId }),
        object({
          studio: designStudio,
          action: { enum: ['create'] },
          title: { type: 'string', minLength: 1, maxLength: 200 },
          requestId,
          scenario,
          templateId,
          designSystemId,
        }, ['studio', 'action', 'title', 'requestId']),
      ],
    },
    annotations: write,
  },
  {
    name: 'opendesign_file_read', title: 'OpenDesign · Read Files',
    description: 'List the files in a game or design project or read one UTF-8 source file by relative path. Pass versionId to read a pinned version.',
    inputSchema: {
      ...object({ studio, action: { enum: ['list', 'read'] }, projectId, versionId, path }, ['studio', 'action', 'projectId']),
      oneOf: [
        object({ studio, action: { enum: ['list'] }, projectId, versionId }, ['studio', 'action', 'projectId']),
        object({ studio, action: { enum: ['read'] }, projectId, versionId, path }, ['studio', 'action', 'projectId', 'path']),
      ],
    },
    annotations: read,
  },
  {
    name: 'opendesign_file_write', title: 'OpenDesign · Write Files',
    description: `Write a batch of UTF-8 game or design files atomically. Use the current version as expectedVersionId and reuse requestId on retry. ${studioPreview}`,
    inputSchema: object({ studio, action: { enum: ['write'] }, projectId, expectedVersionId: versionId, requestId,
      files: { type: 'array', minItems: 1, maxItems: 100, items: object({ path, content: { type: 'string' } }) },
    }),
    annotations: destructiveActionAnnotations,
  },
  {
    name: 'opendesign_present', title: 'OpenDesign · Manage Public Share',
    description: 'Manage public sharing for a game or design project when the user explicitly requests it. Approve in Studio before publishing or stopping a public link. Publish the current saved versionId, check status, stop public access, or resume the last shared version. For a Studio preview, use the studioUrl from project get, create, or file write.',
    inputSchema: {
      ...object({ studio, target: shareTarget, projectId, action: { enum: ['publish', 'status', 'stop', 'resume'] }, versionId, approvalId }, ['studio', 'target', 'projectId', 'action']),
      oneOf: [
        object({ studio, target: shareTarget, projectId, action: { enum: ['publish'] }, versionId, approvalId }, ['studio', 'target', 'projectId', 'action', 'versionId']),
        ...['status', 'stop', 'resume'].map(action => object({ studio, target: shareTarget, projectId, action: { enum: [action] }, approvalId }, ['studio', 'target', 'projectId', 'action'])),
      ],
    },
    annotations: externalDestructiveActionAnnotations,
  },
] as const;

export type ExternalGameToolName = typeof externalGameTools[number]['name'];
