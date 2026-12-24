import { manualConnection, setupPrompt, type IntegrationInfo } from '../../../../shared/integration';
import { buildRemoteMcpConfigs, MCP_HTTP_PATH, type McpHttpStatus } from '../../../../shared/mcp-http';
import type { Translate } from '../../i18n/I18n';

export type HtmlMcpTabId = 'remote' | 'prompt' | 'local' | 'cli';

const FULL_MCP_PROMPT_TEMPLATE = [
  'Connect to the OpenDesign Remote MCP server (Streamable HTTP) and help me deploy and share HTML creations on OpenDesign Explore (/html-explore).',
  '',
  '## 1. Connect to Cloud MCP',
  '- Remote Streamable HTTP endpoint: {endpoint} (sign in via OAuth or issue a Bearer token in MCP Settings)',
  '{bootstrap}',
  '',
  '## 2. Read the Official Workflow Guide',
  'Read the workflow resource first: opendesign://workflow/html-community/start',
  '',
  '## 3. One-Click Cloud Deploy & Explore Publishing (Auto Tree-Shaking + Safety Scan)',
  '- Call opendesign_publish(target="cloud_web", action="publish", params={ ... }):',
  '  - targetKind: "html"',
  '  - Cloud MCP payload: pass htmlContent (UTF-8 HTML), zipBase64 (base64 .zip), or files ([{ path, contentBase64 }])',
  '  - Unreferenced assets are pruned automatically and bundles are scanned for phishing forms and leaked secrets',
  '  - Optional params: title, description, category, tags, allowRemix, showShareShell (defaults to false; set true to enable colleague review shell)',
  '  - Publish to OpenDesign Explore: set publishToCommunity: true',
  '',
  '## 4. Manage Published Links & Discover OpenDesign Explore',
  '- List my published links and metrics: opendesign_publish(target="html_community", action="list")',
  '- Submit an existing deployment: opendesign_publish(target="html_community", action="submit", params={ ... })',
  '- Withdraw a submission: opendesign_publish(target="html_community", action="withdraw", params={ submissionId })',
  '- Search and inspect community works: opendesign_catalog(kind="html_community", action="search", query="...", category="...", limit=12) and action="get"',
].join('\n');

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

function buildHtmlCommunityFullInstruction(
  info: IntegrationInfo | null,
  status: McpHttpStatus | null,
  language: 'zh-CN' | 'en',
  t: Translate,
): string {
  const endpoint = resolveHtmlMcpEndpoint(info, status);
  const bootstrap = setupPrompt(info, 'mcp', language, t);
  return t(FULL_MCP_PROMPT_TEMPLATE, { endpoint, bootstrap });
}

export function buildHtmlCommunityMcpSnippets(
  info: IntegrationInfo | null,
  status: McpHttpStatus | null,
  _locale: string,
  t: Translate,
): {
  endpoint: string;
  authRequired: boolean;
  remote: string;
  prompt: string;
  local: string;
  cli: string;
} {
  const endpoint = resolveHtmlMcpEndpoint(info, status);
  const authRequired = status?.authRequired ?? info?.httpTransport?.authRequired ?? false;
  const remoteConfigs = status?.configs ?? buildRemoteMcpConfigs(endpoint);
  const language: 'zh-CN' | 'en' = t('htmlCommunity.mcp.integrationLang') === 'zh-CN' ? 'zh-CN' : 'en';

  const remote = [
    remoteConfigs.streamableHttpJson,
    '',
    '# Claude Code (Remote Streamable HTTP)',
    remoteConfigs.claudeCli,
  ].join('\n');

  const local = info
    ? manualConnection(info, 'mcp', language).trim()
    : remoteConfigs.streamableHttpJson;

  const cli = [
    '# Connect Claude Code directly to this Remote MCP endpoint',
    remoteConfigs.claudeCli,
  ].join('\n');

  return {
    endpoint,
    authRequired,
    remote,
    prompt: buildHtmlCommunityFullInstruction(info, status, language, t),
    local,
    cli,
  };
}
