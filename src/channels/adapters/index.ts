import type { ChannelPlatform } from '../../../shared/channels.ts';
import type { ChannelAdapter } from '../types.ts';
import { discordAdapter } from './discord.ts';
import { feishuAdapter } from './feishu.ts';
import { qqAdapter } from './qq.ts';
import { slackAdapter } from './slack.ts';
import { telegramAdapter } from './telegram.ts';
import { wechatAdapter } from './wechat.ts';

const ADAPTER_MAP: Readonly<Record<ChannelPlatform, ChannelAdapter>> = {
  feishu: feishuAdapter,
  discord: discordAdapter,
  wechat: wechatAdapter,
  qq: qqAdapter,
  telegram: telegramAdapter,
  slack: slackAdapter,
};

export function getChannelAdapter(platform: ChannelPlatform): ChannelAdapter {
  return ADAPTER_MAP[platform];
}

export {
  feishuAdapter,
  discordAdapter,
  wechatAdapter,
  qqAdapter,
  telegramAdapter,
  slackAdapter,
};
