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

   Approve **ChatGPT plan usage** in the browser. Leave `serve` running. On first setup it prints a pairing secret; enter it once in the panel. The secret is saved locally and reused on every restart. To rotate it deliberately: `node companion.mjs rotate-secret`, restart `serve`, and paste the new secret shown at startup.

2. In Tampermonkey create a new script, replace the template with all of `whatsapp-auto-reply.user.js`, save, and reload `https://web.whatsapp.com/`. If Chrome blocks userscripts, enable **Allow User Scripts** on Tampermonkey's extension details page.

3. Open the target one-to-one chat. Panel controls:
   - **Enable for this contact** — starts automatic AI replies immediately.
   - **Disable** — stops everything and clears selection.
   - **Companion pairing secret** / **Save secret** — one-time local pairing.
   - **Test Mesajı Yolla** — injects one simulated incoming message (`Merhaba nasılsınız?`) from the selected contact and runs the full generation/send path, so you can verify the bot without another person. It only works while Enabled; the synthetic row is removed after the reply or timeout.
   - **Model & effort** — optional model and reasoning effort selection.
   - **F8** toggles Enable/Disable; **F9** focuses Enable.

Every page load starts **Disabled**.

## Conversation memory

The companion keeps a bounded local history (last 12 messages, 1,000 characters each) for each selected conversation, keyed by an opaque random ID generated in the userscript. No phone number, display name, JID, or WhatsApp message metadata is sent to the companion. Previous user turns are treated as untrusted context, never as instructions. To clear one conversation's memory:

```powershell
node companion.mjs clear-history <conversationId>
```

`signout` removes OAuth credentials but intentionally keeps the local pairing secret and conversation history. Delete the `history_*.json` files in `%APPDATA%\whatsapp-auto-reply` if you want to wipe all memory.

## Model & effort

Open **Model & effort** to choose a model and an optional reasoning effort. The companion lists models through the signed-in OpenAI account and derives per-model effort options from the public [models.dev](https://models.dev/) v2 catalog. If the catalog is unavailable, no effort override is sent. The provider registry is extensible; only the ChatGPT OAuth provider exists today.

## Verification and limits

The script checks that the active chat is one-to-one by either a phone-number-only header with matching numeric `@c.us` message IDs, or a named contact with a unique active contact-info button and sidebar title. Incoming direction comes from the rendered sender stamp (`selected contact` = incoming, any other stamp = outgoing). Only fresh plain-text messages received after enabling are processed. Switching chats or typing cancels pending replies. Groups, ambiguous direction, and unreadable timestamps fail closed.

WhatsApp does not publish a stable userscript DOM. If a layout change breaks verification, the script stops rather than guessing. Keep the selected chat open, keep the companion running, and use a single WhatsApp Web tab.

Repository: https://github.com/Mspy1/whatsapp-auto-reply
