import type { HTMLAttributes } from 'react';
export type ChannelPlatform = 'feishu' | 'discord' | 'slack';
type IconProps = { platform: ChannelPlatform; size?: number; badge?: boolean } & HTMLAttributes<HTMLSpanElement>;
export function ChannelPlatformIcon({ platform, size = 20, badge, ...props }: IconProps) {
  return <span {...props} role="img" aria-label={platform} data-badge={badge || undefined} style={{ width: size, height: size }} className={`om-channel-platform-icon om-channel-platform-icon-${platform}`}><img src={`/motion/channel-icons/${platform}.svg`} alt="" width={size} height={size} /></span>;
}
export function ChannelsHubIcon({ size = 20 }: { size?: number }) { return <span aria-hidden="true" className="om-channel-platform-icon om-channel-platform-icon-hub" style={{ width: size, height: size }}><img src="/motion/channel-icons/channels-hub.svg" alt="" width={size} height={size} /></span>; }
