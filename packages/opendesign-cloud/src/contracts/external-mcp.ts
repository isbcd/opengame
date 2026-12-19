import type { DesignMcpFailure, DesignMcpTools } from './open-design-contracts.ts';
import type { DesignAccessGrant } from '../auth/design-auth-context.ts';
import type { Queryable } from '../db/types.ts';

export interface DesignToolBinding {
  credentialId: string;
  credentialRevision: string;
  authUserId: string;
  appUserId: string;
  workspaceId: string;
  workspaceMemberId: string;
  projectId: string;
  source?: 'mcp';
  credentialKind?: 'mcp';
  tool?: McpToolName;
  action?: 'project.read' | 'project.write';
}

/** Fixed by the server, never reconstructed from tool arguments. */
export type McpSubject = Pick<DesignToolBinding,
  'credentialId' | 'credentialRevision' | 'authUserId' | 'appUserId' |
  'workspaceId' | 'workspaceMemberId' | 'projectId'>;

export type McpToolName = keyof DesignMcpTools;
export type McpBinding<K extends McpToolName = McpToolName> = {
  [Name in K]: McpSubject & {
    readonly source: 'mcp';
    readonly credentialKind: 'mcp';
    readonly tool: Name;
    readonly action: Name extends 'design_write_entry' ? 'project.write' : 'project.read';
  }
}[K];

export type McpBindTool = (
  binding: McpBinding,
  resolveCredential: (binding: McpSubject, db?: Queryable) => Promise<unknown>,
) => {
  run<T>(fn: (grant: DesignAccessGrant) => Promise<T>, db?: Queryable): Promise<T>;
};

/** Safe failure payload only. Never forward a raw storage or authority error. */
export class ExternalMcpError extends Error {
  readonly failure: DesignMcpFailure;
  constructor(failure: DesignMcpFailure) {
    super(failure.error.code);
    this.failure = failure;
  }
}
