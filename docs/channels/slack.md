# Slack Channel Setup

Connect a Slack workspace bot to Super Agent using **Socket Mode** (zero public URL required) or the **Events API Webhook**.

## 1. Create the Slack App (Fastest: App Manifest)

1. Go to [api.slack.com/apps](https://api.slack.com/apps) → **Create New App → From an app manifest**.
2. Pick your workspace and paste this manifest:

```yaml
display_information:
  name: Super Agent
features:
  bot_user:
    display_name: Super Agent
    always_online: true
oauth_config:
  scopes:
    bot:
      - app_mentions:read
      - chat:write
      - files:write
      - im:history
      - im:read
      - im:write
settings:
  event_subscriptions:
    bot_events:
      - app_mention
      - message.im
  interactivity:
    is_enabled: true
  socket_mode_enabled: true
```

3. Click **Create**, then go to **Basic Information → App-Level Tokens → Generate Token and Scopes** with `connections:write` to get your **App Token (`xapp-...`)**.
4. Go to **Install App → Install to Workspace** and copy your **Bot User OAuth Token (`xoxb-...`)**.

## 2. Connect in Studio

1. Open `/channels` (or click **Channels** in the Workspace sidebar; legacy `/settings/channels` links redirect automatically).
2. Select **Slack**.
3. Paste **Bot Token (`xoxb-...`)** and **App Token (`xapp-...`)**.
4. Click **Test connection** — verifies both `auth.test` and `apps.connections.open`.
5. Click **Save & enable**.

## Alternative: Events API Webhook Mode

1. Copy **Signing Secret** from **Basic Information → App Credentials**.
2. In Studio → **Channels → Edit → Advanced settings**, switch **Connection mode** to **Webhook URL (Public server)** and enter **Signing Secret**.
3. Save and copy the **Webhook URL** into **Event Subscriptions → Request URL** in Slack (the server handles `url_verification` challenges and verifies HMAC-SHA256 `X-Slack-Signature` timestamps with a 5-minute replay guard).

## Rich Features

- **Thread-pinned replies**: Channel `@mentions` reply inside the exact Slack thread so discussions stay tidy.
- **Block Kit actions**: Preview/share links and `Approve` / `Reject` / `Deploy live link` buttons render natively.
- **Native file uploads**: Generated media (up to 15 MB) is uploaded directly into the thread using Slack's external upload API.

## Test & Debug

- Use **Test & debug** inside Studio to verify commands and formatting.
- DM the bot `/help` or `@Super Agent /help` in any channel where you invite the bot.
- Approve pairing requests in **Settings → Channels → Pairing & collaborators**.
