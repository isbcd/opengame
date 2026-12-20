# Bot Channels for Super Agent

Channels connect **Feishu / Lark, Discord, WeChat (QR / WeCom), QQ, Telegram, and Slack** directly to **Odi** and **OpenDesign Super Agent** (**Open. by design** — the open-source full-stack AI-native creative suite), giving your team full access to design, video, audio, game creation, publishing, and collaboration right inside the chat apps they already use.

## Architecture Overview

The Channels subsystem synthesizes four established open-source gateway designs into one unified, zero-new-dependency runtime inside OpenMotion / OpenGame:

- **Per-platform adapter isolation (`src/channels/adapters/`)**: Normalized inbound/outbound events across WebSocket long connections, HTTP long polling, Socket Mode, and signed Webhooks (following `lobehub/lobehub` and `openclaw/openclaw`).
- **Session continuity & pairing (`src/channels/router.ts`, `channel_sessions`, `channel_pairings`)**: Maps every external chat thread to a persistent `SuperAgentChat`, supports multi-turn follow-ups, pairing-code approval, and single-use collaborator invite codes (following `nousresearch/hermes-agent`).
- **Slash commands & BYO-bot workspace UX (`shared/channels.ts`, `studio/src/motion/ChannelSettings.tsx`)**: Zero-config live connections (no public IP required by default), minimal credential forms, and direct in-chat commands (following `multica-ai/multica`).
- **Multi-replica cloud safety (`src/channels/stores/`)**: AES-256-GCM encrypted credentials (`src/infra/secret-box.ts`), PostgreSQL persistence (`src/db/migrations/0027_channels.sql`), and Redis leases + event deduplication + Pub/Sub reloads (`src/channels/stores/redis-coord.ts`).

## Where to Find Channels

Channels is a standalone top-level workspace page:

1. **Left sidebar**: Click **Channels** in the Workspace sidebar (right above **Library**), or click **Odi** to open your Personal Agent (`/odi`).
2. **Direct URL**: Open `/channels` for messaging channels and `/odi` for Odi (legacy `/settings/channels`, `/settings/odi`, and `?tab=channels` links automatically redirect to their canonical path).

## What You Can Do in Chat

Any normal message invokes Super Agent with all available MCP tools:

- **Content generation**: Images, videos, audio, 3D assets, websites, pitch decks, posters, and playable games.
- **Deployment**: Run `/deploy` after creating a game, website, or video to publish a live HTTPS share link (with optional browser approval confirmation).
- **Collaboration**: Run `/invite` to generate a single-use 24-hour `/join <CODE>` bot invite code plus your workspace team console link.

## Slash Commands

| Command | Usage | Purpose |
| --- | --- | --- |
| `/help` | `/help` | List supported capabilities and bot commands |
| `/new` | `/new [prompt]` | Start a fresh Super Agent conversation thread |
| `/status` | `/status` | Show session state, artifact count, and Studio link |
| `/stop` | `/stop` | Cancel the active Super Agent turn |
| `/deploy` | `/deploy [status\|stop\|game\|design\|motion] [projectId]` | Publish, inspect, or stop a public HTTPS share link |
| `/invite` | `/invite [note]` | Create a 24-hour single-use collaborator join code |
| `/join` | `/join <code>` | Redeem a collaborator invite code for bot access |
| `/approve` | `/approve [approvalId]` | Approve a pending paid media generation request |
| `/reject` | `/reject [approvalId]` | Decline a pending paid media generation request |

## Channel Guides

| Platform | Default Mode (Zero Public IP) | Alternative Mode | Setup Guide |
| --- | --- | --- | --- |
| **Feishu / Lark** | WebSocket Long Connection (`pbbp2`) | HTTP Webhook v2 | [feishu.md](feishu.md) |
| **Discord** | Gateway WebSocket | Ed25519 Interactions Webhook | [discord.md](discord.md) |
| **WeChat** | Personal QR Login (official iLink polling) | Enterprise WeCom Callback | [wechat.md](wechat.md) |
| **QQ** | Official Bot v2 WebSocket Gateway | Ed25519 Webhook (Op 13 challenge) | [qq.md](qq.md) |
| **Telegram** | Bot API Long Polling | Secret-header Webhook | [telegram.md](telegram.md) |
| **Slack** | Socket Mode (`xapp-` + `xoxb-`) | Signed Events API Webhook | [slack.md](slack.md) |

## Access Control & Security

- **Pairing approval (default)**: Unknown senders receive an 8-character pairing code (24h expiry). Approve or reject them in **Channels → Pairing & collaborators**.
- **Allowlist only**: Only explicitly listed external user IDs (or redeemed `/join` codes) can invoke the bot.
- **Open**: Anyone who can message the bot may invoke it (use only in private groups/workspaces).
- **Group quiet mode**: Enabled by default so the bot ignores group chatter unless `@mentioned` or invoked via a slash command.
- **Credential encryption**: All tokens and secrets are encrypted at rest with AES-256-GCM bound to `(workspaceId, ownerId, channelId)` and are **never** returned in API responses.

## Cloud & Local Environment Variables

| Variable | Required | Description |
| --- | --- | --- |
| `CHANNEL_CREDENTIAL_ENCRYPTION_KEY` | Yes (prod cloud) | 32+ character shared secret across API replicas (falls back to `PILOT_GRANT_ENCRYPTION_KEY` if unset; dev-only fallback in local mode) |
| `CHANNELS_GATEWAY_ENABLED` | No (default `true`) | Set to `false`/`0` on a pod that should not hold persistent WebSocket/polling bot connections |

## Built-In Testing & Debugging

Every configured channel includes a **Test & debug** simulator right inside **Settings → Channels**:

1. Click **Test** to verify live credentials and display the resolved bot identity.
2. Click **Test & debug** to send dry-run commands (`/help`, `/invite`, `/deploy`) or real Super Agent prompts and inspect the exact formatted reply, links, and actions without needing to ping the external app first.
3. Click **Sessions & activity** to inspect mapped threads (with one-click links into `/agent/:chatId`) and recent inbound/outbound delivery logs.
