# Telegram Channel Setup

Connect a Telegram bot in under 60 seconds using a single **Bot Token** from `@BotFather`.

## 1. Create the Bot via `@BotFather`

1. Open Telegram and message **`@BotFather`**.
2. Send `/newbot`, choose a display name and a username ending in `bot`.
3. Copy the **HTTP API Bot Token** (looks like `123456789:AAH...`).
4. *(Optional for group chats)* Send `/setprivacy` → pick your bot → choose **Disable** if you want the bot to see messages beyond explicit commands. (Slash commands and `@mentions` work even with privacy enabled.)

## 2. Connect in Studio

1. Open `/channels` (or click **Channels** in the Workspace sidebar; legacy `/settings/channels` links redirect automatically).
2. Select **Telegram**.
3. Paste your **Bot Token**.
4. Click **Test connection** — verifies `getMe` and displays `@your_bot`.
5. Click **Save & enable**.

Default **Automatic polling** mode clears any stale webhook and immediately starts `getUpdates` long polling (no public URL needed).

## Alternative: Webhook Mode

1. In Studio → **Channels → Edit → Advanced settings**, switch **Connection mode** to **Webhook URL (Public server)**.
2. Optional: enter a **Webhook Secret Token** (verified against the `X-Telegram-Bot-Api-Secret-Token` header).
3. Save and register your webhook with Telegram:
   ```bash
   curl -X POST "https://api.telegram.org/bot<BOT_TOKEN>/setWebhook" \
     -H "Content-Type: application/json" \
     -d '{"url":"<WEBHOOK_URL>","secret_token":"<SECRET_TOKEN>"}'
   ```

## Rich Features

- **Inline buttons**: Approval prompts (`Approve` / `Reject`), `Deploy live link` actions, and direct preview/share URLs render as native Telegram inline keyboard buttons.
- **Native media upload**: Generated images, videos, and audio (up to 15 MB) are uploaded natively via `sendPhoto` / `sendVideo` / `sendAudio`.
- **Automatic chunking**: Long replies split cleanly at paragraph/line boundaries under Telegram's 4096-character limit.

## Test & Debug

- Use **Test & debug** inside Studio first.
- Message your bot `/help` in Telegram. Approve your pairing code in **Settings → Channels → Pairing & collaborators**.
