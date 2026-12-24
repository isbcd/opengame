import { RiPlugLine } from 'open-design-ui-studio/icons';
import type { mcpClients } from './mcpClients';
import { ProviderAvatar } from './ModelArtwork';

export function McpClientAvatar({ client, inDock = false, size = 32 }: { client: typeof mcpClients[number]; inDock?: boolean; size?: number }) {
  const brand = inDock && client.id === 'codex' ? 'codex-mark' : client.brand;
  const plugSize = inDock ? 16 : 24;
  return client.id === 'mcp'
    ? <span className="om-mcp-generic-icon inline-grid place-items-center" aria-hidden="true">
        <RiPlugLine size={plugSize} />
      </span>
    : <ProviderAvatar size={inDock ? 16 : size} name={client.name} provider={{ id: brand, custom: false }} />;
}
