import { manualConnection, type IntegrationInfo } from '../../../../shared/integration';
import { buildRemoteMcpConfigs, MCP_HTTP_PATH, type McpHttpStatus } from '../../../../shared/mcp-http';

export type HtmlMcpTabId = 'remote' | 'local' | 'cli';

function resolveHtmlMcpEndpoint(
  info: IntegrationInfo | null,
  status: McpHttpStatus | null,
): string {
  if (status?.publicEndpoint) return status.publicEndpoint;
  if (info?.httpTransport?.url) return info.httpTransport.url;
  if (typeof window !== 'undefined' && window.location?.origin) {
    return `${window.location.origin}${MCP_HTTP_PATH}`;
  }
  return `https://apps.open-design.ai${MCP_HTTP_PATH}`;
}

export function buildHtmlCommunityMcpSnippets(
  info: IntegrationInfo | null,
  status: McpHttpStatus | null,
  locale: string,
): {
  endpoint: string;
  authRequired: boolean;
  remote: string;
  local: string;
  cli: string;
} {
  const endpoint = resolveHtmlMcpEndpoint(info, status);
  const authRequired = status?.authRequired ?? info?.httpTransport?.authRequired ?? false;
  const remoteConfigs = status?.configs ?? buildRemoteMcpConfigs(endpoint);
  const local = info?.transport.type === 'stdio'
    ? manualConnection(info, 'mcp', locale === 'zh-CN' ? 'zh-CN' : 'en').trim()
    : '';

  return {
    endpoint,
    authRequired,
    remote: remoteConfigs.streamableHttpJson,
    local,
    cli: remoteConfigs.claudeCli,
  };
}
