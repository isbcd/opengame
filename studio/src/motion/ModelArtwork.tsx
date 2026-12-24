import { Avatar, type AvatarSize } from 'open-design-ui-studio/avatar';
import { RiCloudLine, RiCodeSSlashLine, RiTerminalBoxLine } from 'open-design-ui-studio/icons';
import { modelBrandId } from '../../../packages/design-system/index.js';
import { providerArtwork } from './providerArtwork';

type ArtworkProps = {
  name: string;
  provider: { id: string; custom: boolean };
  size?: AvatarSize | number | 'fill';
};

const providerSymbols = new Map([
  ['cloud-line', RiCloudLine],
  ['terminal-box-line', RiTerminalBoxLine],
  ['code-s-slash-line', RiCodeSSlashLine],
]);

export function ProviderAvatar({ name, provider, size = 'xs' }: ArtworkProps) {
  const id = provider.custom ? undefined : provider.id;
  const { icon, src } = providerArtwork(id);
  const SymbolIcon = icon?.symbol && providerSymbols.get(icon.symbol);
  const artwork = [
    'object-contain',
    icon?.padded && 'p-1',
    icon?.monochrome && '[[data-motion-studio]:not([data-theme=paper],[data-theme=light])_&]:invert',
  ].filter(Boolean).join(' ');
  return <Avatar aria-hidden="true" shape="square" size={size === 'fill' ? 'sm' : size}
    className={size === 'fill' ? 'size-full' : undefined} src={src} data-provider={id}
    icon={SymbolIcon ? <SymbolIcon size="1em" /> : undefined}
    fallback={SymbolIcon ? undefined : name.slice(0, 2).toUpperCase()} imgProps={{ draggable: false, className: artwork }} />;
}

export function ModelAvatar({ modelId, provider, ...props }: ArtworkProps & { modelId: string }) {
  const id = modelBrandId(modelId);
  return <ProviderAvatar {...props} provider={typeof id === 'string' ? { id, custom: false } : provider} />;
}
