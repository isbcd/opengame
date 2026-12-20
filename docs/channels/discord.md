# Discord Channel Setup

Connect a Discord bot to Super Agent for server channels and direct messages. The default **Gateway WebSocket** mode works immediately with just a **Bot Token** — no public URL required.

## 1. Create the Discord Application & Bot

1. Go to the [Discord Developer Portal](https://discord.com/developers/applications) and click **New Application**.
2. Open the **Bot** tab.
3. Under **Privileged Gateway Intents**, enable **Message Content Intent** (required to read message text in server channels).
4. Click **Reset Token** (or **View Token**) and copy the **Bot Token**.

## 2. Invite the Bot to Your Server

1. Open **OAuth2 → URL Generator**.
2. Under **Scopes**, check `bot` (and optionally `applications.commands`).
3. Under **Bot Permissions**, check:
   - `Send Messages`
   - `Send Messages in Threads`
   - `Embed Links`
   - `Attach Files`
   - `Read Message History`
4. Open the generated URL in your browser and add the bot to your Discord server.

## 3. Connect in Studio

1. Open `/channels` (or click **Channels** in the Workspace sidebar; legacy `/settings/channels` links redirect automatically).
2. Select **Discord**.
3. Paste your **Bot Token**.
4. Click **Test connection** — verify it displays `Connected as @YourBot`.
5. Click **Save & enable**.

## Alternative: Signed Interactions Webhook Mode

1. Copy **Application ID** and **Public Key** from **General Information** in the Discord Developer Portal.
2. In Studio → **Channels → Edit → Advanced settings**, switch **Connection mode** to **Webhook URL (Public server)** and enter **Application ID** and **Public Key**.
3. Copy the **Webhook URL** and paste it into **Interactions Endpoint URL** in Discord. The server verifies `X-Signature-Ed25519` and answers Discord's `PING` check automatically.

## Test & Debug

- Run `/help` in **Test & debug** inside Studio first.
- Send `/help` to the bot in a DM, or `@YourBot /help` in a server channel.
- Under default **Pairing approval** mode, approve your Discord user ID from the pairing code shown in chat.

## Troubleshooting

- **Bot connects but ignores server text**: Confirm **Message Content Intent** is enabled in the Developer Portal and you `@mention` the bot (or disable **Require @mention in group chats** in Advanced settings).
- **401 Unauthorized on test**: Re-copy the Bot Token (do not include the `Bot ` prefix).
- **Webhook endpoint validation fails**: Confirm **Public Key** is the 64-character hex Ed25519 key from General Information and the deployment is publicly reachable over HTTPS.
