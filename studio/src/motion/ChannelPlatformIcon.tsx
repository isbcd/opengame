import type { HTMLAttributes } from "react";
export type ChannelPlatform = "feishu" | "discord" | "slack";
export function ChannelPlatformIcon({
  platform,
  ...props
}: { platform: ChannelPlatform } & HTMLAttributes<HTMLSpanElement>) {
  return (
    <span
      {...props}
      role="img"
      aria-label={platform}
      className={`om-channel-platform-icon om-channel-platform-icon-${platform}`}
    />
  );
}
