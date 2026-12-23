import { Button } from 'open-design-ui/button';
import { useI18n } from '../i18n/I18n';
import { McpClientAvatar } from './McpClientAvatar';
import type { McpClient, mcpClients } from './mcpClients';
import './McpClientGrid.css';

const CLIENT_DESCRIPTIONS: Record<McpClient, { badge: string; cloudBadge?: string; summary: string; cloudSummary?: string }> = {
  codex: {
    badge: 'CLI & App',
    summary: 'Connect Codex CLI or desktop via local stdio MCP to build and edit projects in your workspace.',
    cloudSummary: 'Connect Codex CLI or desktop via Streamable HTTP MCP to build and edit projects in your workspace.',
  },
  claude: {
    badge: 'CLI',
    summary: 'Add OpenMotion MCP in Claude Code to create motion scenes, manage assets and review drafts.',
  },
  cursor: {
    badge: 'MCP Config',
    summary: 'Merge the local MCP server snippet into Cursor settings to drive OpenMotion from Agent chat.',
    cloudSummary: 'Add the Streamable HTTP MCP server to Cursor settings to drive OpenMotion from Agent chat.',
  },
  deepseek: {
    badge: 'Harness',
    summary: 'Attach OpenMotion to DeepSeek Harness as a Cordis MCP plugin for long-running video tasks.',
  },
  desktop: {
    badge: 'Desktop',
    summary: 'Configure Claude Desktop local MCP JSON to discover templates, Skills and workspace tools.',
    cloudSummary: 'Connect Claude Desktop via Streamable HTTP MCP to discover templates, Skills and workspace tools.',
  },
  chatgpt: {
    badge: 'Cloud',
    summary: 'Connect ChatGPT over HTTPS Streamable HTTP MCP with OAuth to drive your cloud workspace.',
  },
  mcp: {
    badge: 'stdio',
    cloudBadge: 'HTTP',
    summary: 'Use the standard local stdio MCP configuration or Streamable HTTP with any compatible client.',
    cloudSummary: 'Connect any MCP-compatible client to your workspace using Streamable HTTP MCP.',
  },
};

export function McpClientGrid({ supportedClients, isHttpTransport, onSelect }: {
  supportedClients: ReadonlyArray<typeof mcpClients[number]>;
  isHttpTransport: boolean;
  onSelect: (id: McpClient, trigger: HTMLElement) => void;
}) {
  const { t } = useI18n();
  return (
    <div className="om-plugins-mcp-grid">
      {supportedClients.map(client => {
        const meta = CLIENT_DESCRIPTIONS[client.id];
        const badge = isHttpTransport && meta.cloudBadge ? meta.cloudBadge : meta.badge;
        const summary = isHttpTransport && meta.cloudSummary ? meta.cloudSummary : meta.summary;
        return (
          <Button
            key={client.id}
            variant="plain"
            type="button"
            className="om-card om-plugins-mcp-card"
            data-interactive
            data-client-id={client.id}
            onClick={event => onSelect(client.id, event.currentTarget)}
          >
            <McpClientAvatar client={client} />
            <div className="om-plugins-mcp-card-body">
              <div className="om-plugins-mcp-card-title">
                <strong>{t(client.name)}</strong>
                <span className="om-badge">{badge}</span>
              </div>
              <p className="om-plugins-mcp-card-desc" title={t(summary)}>{t(summary)}</p>
            </div>
            <span className="om-plugins-mcp-card-cta">
              {t('Connect')}
            </span>
          </Button>
        );
      })}
    </div>
  );
}
