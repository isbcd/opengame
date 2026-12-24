import { Avatar, type AvatarSize } from 'open-design-ui-studio/avatar';
import { modelBrandId } from '../../../packages/design-system/index.js';
import { providerArtwork } from './providerArtwork';

type ArtworkProps = {
  name: string;
  provider: { id: string; custom: boolean };
  size?: AvatarSize | number;
};

export function ProviderAvatar({ name, provider, size = 'xs' }: ArtworkProps) {
  const id = provider.custom ? undefined : provider.id;
  const { icon, src } = providerArtwork(id);
  const artwork = [
    'object-contain',
    icon?.padded && 'p-1',
    icon?.monochrome && '[[data-motion-studio]:not([data-theme=paper],[data-theme=light])_&]:invert',
  ].filter(Boolean).join(' ');
  return <Avatar aria-hidden="true" shape="square" size={size} src={src} data-provider={id}
    fallback={name.slice(0, 2).toUpperCase()} imgProps={{ draggable: false, className: artwork }} />;
}

export function ModelAvatar({ modelId, provider, ...props }: ArtworkProps & { modelId: string }) {
  const id = modelBrandId(modelId);
  return <ProviderAvatar {...props} provider={typeof id === 'string' ? { id, custom: false } : provider} />;
}
