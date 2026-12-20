# QQ Bot Channel Setup

Connect an official **QQ Bot API v2** bot (C2C private chats, group `@mentions`, and QQ guild channels) to Super Agent.

## 1. Create the Bot on QQ Open Platform

1. Open the [QQ Open Platform](https://q.qq.com/) and create a Bot application.
2. Under **Development → Development Settings**, copy:
   - **AppID**
   - **AppSecret**
3. Add your server's outbound IP address to the **IP Whitelist** (for cloud deployments).
4. Optional during testing: add your QQ account under **Sandbox Configuration** so you can test before publishing publicly.

## 2. Connect in Studio

1. Open `/channels` (or click **Channels** in the Workspace sidebar; legacy `/settings/channels` links redirect automatically).
2. Select **QQ**.
3. Enter **App ID** and **App Secret**.
4. Optional (testing before approval): expand **Advanced settings** and enable **Use QQ sandbox environment** (`sandbox.api.sgroup.qq.com`).
5. Click **Test connection** — verifies `getAppAccessToken` and `/gateway` reachability.
6. Click **Save & enable**.

## Transport Modes

- **Live connection (Default — WebSocket Gateway)**: Connects automatically with intents for C2C DMs (`C2C_MESSAGE_CREATE`), Group `@mentions` (`GROUP_AT_MESSAGE_CREATE`), and Guild channels (`AT_MESSAGE_CREATE`, `DIRECT_MESSAGE_CREATE`), with heartbeat and Resume support.
- **Webhook URL (Public server)**: Switch **Connection mode** to **Webhook URL** in Advanced settings. The endpoint automatically handles QQ's **Op 13 Callback URL Validation Challenge** and verifies incoming **Ed25519** signatures using the seed derived from your `AppSecret`.

## Test & Debug

- Use **Test & debug** inside Studio to verify commands and Super Agent formatting.
- In QQ, DM the bot or `@mention` it inside a configured group with `/help`.
- Approve pairing requests in **Settings → Channels → Pairing & collaborators** or share an `/invite` code.

## Troubleshooting

- **IP whitelist error**: Add the exact egress IP of your API server/pod to the QQ Open Platform IP whitelist.
- **No group replies**: Ensure the bot is enabled for group `@mentions` in the sandbox or production configuration and you `@mention` the bot in the group.
- **401 on Webhook callback**: Verify **App Secret** matches the QQ console exactly (it is used to derive the Ed25519 key pair).
