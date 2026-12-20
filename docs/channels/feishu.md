# Feishu / Lark Channel Setup

Connect a Feishu (China) or Lark (International) custom app bot to **Odi** (your Personal Agent) and background Work Agent sessions. The default **WebSocket Long Connection** mode works behind firewalls with no public IP, no ngrok, and no SSL certificate.

## 1. Create the App (30s Quick Setup)

1. In Studio → **Channels → Feishu / Lark**, click **Open Feishu Console** (opens [Feishu Open Platform](https://open.feishu.cn/app) or [Lark Developer Console](https://open.larksuite.com/app) for international accounts).
2. Click **Create Custom App**, enter a name (e.g. `Odi`), and open the app settings.
3. Copy **App ID** (`cli_...`) and **App Secret** from **Credentials & Basic Info**.

## 2. Enable Bot Capability & Permissions

1. Under **Add Features**, enable **Bot**.
2. Click **Copy permissions JSON** in Studio's quick setup card and paste it into **Permissions & Scopes → Batch Import** in Feishu/Lark. It requests:
   - `im:message` (read and send messages)
   - `im:message:send_as_bot` (reply as bot)
   - `im:message.p2p_msg:readonly` (receive DMs)
   - `im:message.group_at_msg:readonly` (receive `@mention` group messages)
   - `im:resource` (upload generated images and files)

## 3. Connect in Studio

1. Open `/channels` (or click **Channels** in the Workspace sidebar, or click **Connect channels** inside Odi at `/odi`).
2. Select **Feishu / Lark**.
3. Choose **Service region**: `Feishu (China)` or `Lark (International)`.
4. Paste **App ID** and **App Secret** (you can also paste both lines or a JSON snippet directly into **App ID** for automatic filling).
5. Click **Verify & Connect** — Studio tests the credentials and enables the bot in one step.

## 4. Enable Event Subscription (Recommended: WebSocket Mode)

1. Back in the Feishu / Lark console, go to **Events & Callbacks → Event Configuration**.
2. Select **Use long connection to receive events** (WebSocket).
3. Add event: **`im.message.receive_v1`** (Receive messages).
4. Optional: add **`card.action.trigger`** if you want interactive card buttons (`Approve`, `Reject`, `Deploy`).
5. Create a version and **Publish** the app.

## Live Interaction & First-DM Binding

- **First-DM owner binding**: Under **Advanced settings**, **Auto-link first direct message as owner** is enabled by default for new bots — the first person who DMs the bot is automatically approved so you can chat with Odi immediately without a pairing code. Subsequent unknown senders still require pairing approval.
- **Human-like response lifecycle**: When you send a message, Odi reacts immediately (`Typing` / `OnIt`), sends a fast progress card that updates in place with step-by-step progress, embeds generated images directly via Feishu `img_key` (avoiding `ErrCode 11310`), uploads non-image deliverables as native files, and swaps the reaction to `DONE` (or `THINKING` when awaiting approval, `SWEAT` on failure).

## Alternative: HTTP Webhook Mode

If you prefer Webhook delivery on a public HTTPS deployment:

1. In Studio → **Channels → Edit → Advanced settings**, switch **Connection mode** to **Webhook URL (Public server)**.
2. Fill in **Verification Token** and optional **Encrypt Key**.
3. Save and copy the displayed **Webhook URL** (`https://<your-host>/cloud-api/channels/webhook/<channelId>`).
4. Paste that URL into **Events & Callbacks → Send events to developer server** in the Feishu console.

## Test & Debug

- Use **Test & debug** in Studio to run `/help`, `/invite`, or a prompt.
- DM your bot in Feishu/Lark with `/help`. If **Auto-link first direct message as owner** is turned off (manual **Pairing approval** mode), the bot replies with an 8-character pairing code — approve it in **Channels → Pairing & collaborators**.
- In group chats, `@mention` the bot or send a slash command (`/deploy`, `/status`, `/help`).

## Troubleshooting

- **Bot does not reply in groups**: Ensure `im:message.group_at_msg:readonly` is granted, the app version is published, and you `@mention` the bot.
- **No events received in WebSocket mode**: Studio must be running and connected (`Connected` green dot) **before** saving the long-connection setting in the Feishu console.
- **Token/signature errors in Webhook mode**: Verify `Verification Token` and `Encrypt Key` match the Feishu console exactly.
