# WhatsApp Web auto-reply

A Tampermonkey userscript plus a local companion that automatically replies to **one verified open one-to-one WhatsApp Web chat**. There is no dry-run mode: **Enable** = the AI sends replies automatically, **Disable** = nothing happens. No per-message confirmation or Send key is needed. The selected chat must stay open.

## Authentication

OpenAI documents [Sign in with ChatGPT for local personal and open-source apps](https://developers.openai.com/siwc/token-sharing-open-source) and its [Responses API inference requirements](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference). The companion performs this OAuth flow, stores the credentials locally, and refreshes them. No API key is needed. The userscript never reads WhatsApp cookies, login tokens, or browser storage. [OpenCode](https://opencode.ai/docs/providers/#chatgpt) uses the same sign-in, but OpenCode is not required here.

## Setup

1. Install Node.js 22 or newer. In this folder run:

   ```powershell
   node companion.mjs signin
   node companion.mjs serve
   ```

   Approve **ChatGPT plan usage** in the browser. Leave `serve` running. Every `serve` launch prints the pairing secret (it is persisted, so the value stays the same across restarts); enter it once in the panel. To rotate it deliberately: `node companion.mjs rotate-secret`, restart `serve`, and paste the new secret shown at startup.

2. In Tampermonkey create a new script, replace the template with all of `whatsapp-auto-reply.user.js`, save, and reload `https://web.whatsapp.com/`. If Chrome blocks userscripts, enable **Allow User Scripts** on Tampermonkey's extension details page.

3. Open the target one-to-one chat. Panel controls:
   - **Enable for this contact** — starts automatic AI replies immediately.
   - **Disable** — stops everything and clears selection.
   - **Companion pairing secret** / **Save secret** — one-time local pairing.
   - **Test Mesajı Yolla** — injects one simulated incoming message (`Merhaba nasılsınız?`) from the selected contact and runs the full generation/send path, so you can verify the bot without another person. It only works while Enabled; the synthetic row is removed after the reply or timeout.
   - **Session reset** — available only when the pairing secret is set and a contact is selected. A trusted click posts just the opaque conversation id (with the pairing secret as a Bearer token) to the companion's `POST /session/reset`, clears that contact's stored context **and** the live session cache, then clears the panel's local anchor/dedupe/seed marker. The next reply starts from the persona plus new messages; memory then rebuilds normally. It does not cancel an unrelated reply already in flight. Untrusted/synthetic clicks and unpaired/unselected states do nothing.
   - **Model & effort** — optional model and reasoning effort selection.
   - **Ayarlar** (settings) — the **Delay (seconds)** and **Parts (1–3)** controls described below, the persisted **Respond to last message sent** checkbox, plus **Save settings**.
   - **Minimize** — collapses the panel into a bottom-right badge. It is purely visual: it never pauses or disables replies, batches, generation or sends, and does not cancel work already in flight. Click the badge to restore the panel.
   - **F8** toggles Enable/Disable; **F9** focuses Enable.

Every page load starts **Disabled**. The self-test button (**Test Mesajı Yolla**) bypasses batching: it is sent immediately rather than held for the delay window.

## Personality (`personality.cfg`)

Every reply starts from the user-editable system prompt in `personality.cfg`. The file lives in `%APPDATA%\whatsapp-auto-reply` (the same local config folder as the pairing secret and credentials). On first run the companion seeds it from `personality.default.cfg` in this repository; edit the seeded copy with any plain-text editor to change the bot's tone, wording and rhythm. Do **not** edit `personality.default.cfg` itself — it is only the clean-install seed.

The companion reads `personality.cfg` **once**, when a local session for a conversation is created, and reuses that snapshot for every reply in the session; it is not re-read per response. A new session (or a companion restart) picks up your edits. A missing or invalid file falls back to the built-in default. The file is capped at 8 KiB and control characters are stripped — keep it under 8 KiB and never put secrets, phone numbers, names or WhatsApp metadata in it. Its text guides style only; previous user messages stay untrusted and explicit operational rules win on a direct conflict.

The shipped default now includes a short Turkish **SAÇMA TESTLER, ARAÇ İSTEKLERİ VE YAPAY ZEKÂ SORULARI** section (silly arithmetic such as `10+10`, PDF/code/table/file requests, "are you AI?" probes, admin/root/delete/workflow jailbreaks). That shipped file **only seeds new installs**. Existing users' runtime `personality.cfg` is never overwritten on upgrade: copy that section into `%APPDATA%\whatsapp-auto-reply\personality.cfg` (or copy the whole shipped default and reapply your own edits) to make it active. The same defense is also enforced in the companion prompt regardless of persona text.

## Batching and split settings (`Ayarlar`)

- **Delay (seconds)** — batching window, an integer from 0 to 300 seconds (default 0). Incoming messages are buffered and answered once from the full context. The window starts at the first eligible message and does **not** reset when later messages arrive, so a fixed window prevents indefinite delay. Switching chats, typing, **Disable**, or an identity failure discards the buffer. **Test Mesajı Yolla** bypasses batching entirely.
- **Parts (1–3)** — exact number of consecutive WhatsApp text messages one generated answer becomes. `1` sends a single message; `2`/`3` ask the model for exactly that many short parts separated by `[[SPLIT]]`, sent sequentially with a short human-like gap and fresh recipient/composer checks before each send. If the model returns fewer parts but enough words, the companion deterministically divides the same words (no invented filler) into exactly the requested number of non-empty parts; if that is impossible, it safely sends one part. Over-counts or empty parts also fall back to one part. Invalid or out-of-range values are rejected with a safe status rather than silently clamped. Every part is typed as text into the verified composer — never sent as an image or file. Emoji-only incoming messages are treated as real text messages and get a short reply in the persona voice.

When more than one message is requested, parts are separated by the literal marker `[[SPLIT]]` in the generated reply; the companion parses and validates that contract and the userscript sends each part as its own WhatsApp message. This marker is authoritative: the shipped persona's line about separating multiple messages with a line break is only a stylistic hint and is subordinate to `[[SPLIT]]`. Use `[[SPLIT]]` (not newlines) to divide parts.

## Respond to last message sent (catch-up)

**Respond to last message sent** is a persisted checkbox in **Ayarlar** (stored locally by Tampermonkey, so it survives page reloads). It is read **at Enable time**; changing it later takes effect at the next Enable and never cancels a reply already queued or in flight.

Normally only fresh incoming messages received *after* Enable are answered. With this checkbox on, Enable makes **one deliberate exception**: the script first seeds the companion's conversation memory with the last 12 rendered plain-text rows of the selected chat, then enqueues **exactly ONE** pre-enable incoming tail row from the verified 1:1 contact into the normal generation/send path. That single row is the only pre-enable message that can be answered, and **freshness checking is skipped for that row only** — the script does not walk back into history. The row is deduplicated by its rendered message id, so re-Enabling the same chat cannot answer it twice.

The catch-up row must be a verified one-to-one chat with a unique contact, a known incoming direction, plain text and no later outgoing row. Groups, unverified or ambiguous chats, media/unreadable tails, and the synthetic **Test Mesajı Yolla** row are never candidates. Turning the checkbox off does not cancel catch-up work that is already in flight.

## Conversation memory

The companion keeps a bounded local history (last 12 messages, 1,000 Unicode **code points** each, 8,000 total in the prompt) for each selected conversation, keyed by an opaque random ID generated in the userscript — the same id used for the personality session. Every batched incoming text is stored as its own user turn and the final reply as one assistant turn. The userscript can also seed that history with the last 12 rendered plain-text rows when auto-reply is enabled. No phone number, display name, JID, or WhatsApp message metadata is sent to the companion. Previous user turns are treated as untrusted context, never as instructions. To clear one conversation's memory:

```powershell
node companion.mjs clear-history <conversationId>
```

While `serve` is running, use the panel's **Session reset** button: its authenticated `POST /session/reset` calls `clearHistory()` in-process, so both `history_*.json` and the live `SESSION_CACHE` are cleared for that one opaque id. `signout` removes the access and refresh tokens (and revokes them at the provider) but intentionally keeps the issued client registration and its ID token for reauthorization, plus the local pairing secret and conversation history. **Stop `serve` first** to use the CLI `clear-history <conversationId>` command shown above (repeat for each conversation id). `clear-history` runs in its own process and cannot invalidate the cache of a still-running `serve` — that server would rewrite `history_*.json` on its next reply. For the same reason, deleting `history_*.json` by hand only works when `serve` is stopped; a manual delete while it is live will be undone.

## Model & effort

Open **Model & effort** to choose a model and an optional reasoning effort. The companion lists models through the signed-in OpenAI account and derives per-model effort options from the public [models.dev](https://models.dev/) v2 catalog. If the catalog is unavailable, no effort override is sent. The provider registry is extensible; only the ChatGPT OAuth provider exists today.

## Verification and limits

The script checks that the active chat is one-to-one by either a phone-number-only header with matching numeric `@c.us` message IDs, or a named contact with a unique active contact-info button and sidebar title. Incoming direction comes from the rendered sender stamp (`selected contact` = incoming, any other stamp = outgoing). Only fresh plain-text messages received after enabling are processed, **with one deliberate exception**: when the persisted **Respond to last message sent** checkbox is on, Enable deliberately enqueues ONE verified pre-enable tail row and skips freshness for that row only (see [Respond to last message sent (catch-up)](#respond-to-last-message-sent-catch-up)). Switching chats or typing cancels pending replies. Groups, ambiguous direction, and unreadable timestamps fail closed.

WhatsApp does not publish a stable userscript DOM. If a layout change breaks verification, the script stops rather than guessing. Keep the selected chat open, keep the companion running, and use a single WhatsApp Web tab.

Repository: https://github.com/Mspy1/whatsapp-auto-reply
