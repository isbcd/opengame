import type { ChannelPlatform } from '../../../shared/channels';
import feishuLogo from './channel-icons/feishu.svg';
import discordLogo from './channel-icons/discord.svg';
import wechatLogo from './channel-icons/wechat.svg';
import qqLogo from './channel-icons/qq.svg';
import telegramLogo from './channel-icons/telegram.svg';
import slackLogo from './channel-icons/slack.svg';
import channelsHubLogo from './channel-icons/channels-hub.svg';

const PLATFORM_ICON_SRC: Record<ChannelPlatform, string> = {
  feishu: feishuLogo,
  discord: discordLogo,
  wechat: wechatLogo,
  qq: qqLogo,
  telegram: telegramLogo,
  slack: slackLogo,
};

export function ChannelPlatformIcon({
  platform,
  size = 18,
  badge = false,
  badgeSize = 'md',
}: {
  platform: ChannelPlatform;
  size?: number;
  badge?: boolean;
  badgeSize?: 'md' | 'lg';
}) {
  const img = (
    <img
      src={PLATFORM_ICON_SRC[platform]}
      width={size}
      height={size}
      alt=""
      aria-hidden="true"
      className="om-channel-brand-img"
      draggable={false}
    />
  );
  if (!badge) return img;
  return (
    <span className="om-channel-brand-badge" data-platform={platform} data-size={badgeSize} aria-hidden="true">
      {img}
    </span>
  );
}

export function ChannelsHubIcon({ size = 16 }: { size?: number }) {
  return (
    <img
      src={channelsHubLogo}
      width={size}
      height={size}
      alt=""
      aria-hidden="true"
      className="om-channel-brand-img"
      draggable={false}
    />
  );
}
