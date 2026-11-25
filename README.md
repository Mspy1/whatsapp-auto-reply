# WhatsApp Web auto-reply

This Tampermonkey script watches one open, verifiable one-to-one conversation. It starts paused and in dry-run mode on every page load. Once you enable live mode, each eligible reply is sent automatically; there is no per-message confirmation or Send key. **The selected chat must remain open.** It does not watch other conversations or catch up on messages missed while paused, switched away, or unable to verify the chat.

## Before using live sending

WhatsApp's [responsible-use guidance](https://faq.whatsapp.com/361005896189245) says not to auto-message on WhatsApp. Live sending on a personal account can put the account at risk. Leave dry run on to preview replies without sending them, or use a WhatsApp-supported business automation product if you need authorized live automation.

A dry run still sends the selected incoming text and your availability note to OpenAI to generate the preview. The companion does not send the recipient's phone number, contact name, or chat history as separate fields. Text itself may contain personal information. Use this only for messages you are permitted to share. AI can produce an inaccurate reply or misidentify the language, especially for very short or ambiguous messages.

## Authentication

OpenAI documents [Sign in with ChatGPT for local personal and open-source apps](https://developers.openai.com/siwc/token-sharing-open-source) and its [inference requirements](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference). The user explicitly grants access to eligible Responses API requests against their ChatGPT plan; ordinary identity-only sign-in does not grant inference. Availability depends on plan and account settings. [OpenCode's ChatGPT provider](https://opencode.ai/docs/providers/#chatgpt) uses this sign-in for OpenCode; this script does not need OpenCode or its stored credentials.

The companion owns the OAuth connection. No ChatGPT or WhatsApp cookies or credentials from another login are read. The script uses a separate pairing secret for the local companion, not a provider credential. There is no API-key fallback because OpenAI documents a supported OAuth flow for this use case.

## Setup

1. Install Node.js 22 or newer. In a terminal opened in this folder, run:

   ```powershell
   node companion.mjs signin
   node companion.mjs serve
   ```

   Finish the browser authorization before running `serve`. Grant ChatGPT plan usage, not just sign-in. Leave the companion running. It prints the **pairing secret** on first setup. The secret is saved locally and reused on every restart, so you only enter it in the panel once. To rotate it deliberately, run `node companion.mjs rotate-secret`, restart the companion, and paste the new secret printed by `serve` into the panel.

2. Use a current Tampermonkey release. In the Dashboard, create a new script, replace the default template with the entire contents of `whatsapp-auto-reply.user.js`, and save. Reload `https://web.whatsapp.com/` after installation. If Chrome blocks userscripts, enable **Allow User Scripts** on Tampermonkey’s extension details page, then reload.

3. Open the contact's chat; it must stay open for the whole run. Press **F9** to focus the panel, then use **Tab** and **Enter** to reach **Companion pairing secret**, paste the secret printed by the companion, and activate **Save secret**. The availability note has no editor in this build: the script reuses a stored 1–500-character note or persists a sensible default. Press **F8**, or activate **Enable for this contact**, to start in **DRY mode** (every page load also starts disabled and in DRY). **Disable**, or **F8** again, aborts pending work and clears the selection. A dry run shows the generated reply in the **Dry-run message** box without sending anything; when it is correct, activate **Live mode** to send each eligible reply automatically, with no arming step or per-message gesture. No dialog blocks the page.

Use just one WhatsApp Web tab for this script. Reloading pauses that tab; closing the companion stops inference. A sleeping browser tab cannot observe messages until it runs again. The keyboard controls are for the WhatsApp Web tab, not global shortcuts for other apps.

On Windows the companion stores its authorization and pairing secret in `%APPDATA%\whatsapp-auto-reply`, relying on your Windows profile permissions; it is not an encrypted vault. Do not share the folder or the pairing secret. To disconnect, stop the server and run `node companion.mjs signout`; this does not rotate the saved pairing secret. If remote revocation is not confirmed, disconnect the app in ChatGPT settings.

## What the script can verify

You can select the open one-to-one conversation by either of two rendered identities: a phone-number-only header whose visible rows all carry the same direct numeric `@c.us` JID, or a named contact whose active header exposes exactly one contact-info button with a display name matching the header title. The selection is tied to the open conversation, not used to look up another chat with the same name, and **the selected chat must stay open** — switching away cancels any pending reply, and re-selecting resets to DRY mode. Groups, `lid`/unknown-server addresses, duplicate anchors, and unprovable direction fail closed. The script reads only rendered DOM; it does not read WhatsApp's private storage or inspect the network.

For the named one-to-one layout, incoming direction is determined by the rendered sender stamp: a message stamped with the selected contact's name is incoming; any other sender stamp is outgoing. For the phone-number layout, all visible rows must agree on one numeric `@c.us` JID. The script still needs a fresh timestamp after activation; it skips older rows, redraws, messages without a readable timestamp, and ambiguous timestamps. For minute-only timestamps, the minute containing activation is skipped because the order within that minute cannot be verified. A virtualized message-list redraw no longer counts as a chat switch.

## Verify before enabling live mode

1. Keep the selected conversation open and enable DRY mode (**Enable for this contact** / **F8**). Have the contact send a new plain-text message, or inject a clearly marked synthetic incoming row while in DRY mode. The companion sends the incoming text and your availability note to OpenAI to generate the preview — no API key is used — and the reply appears in the **Dry-run message** box. Check that the status line names the expected contact and that WhatsApp has not sent anything.
2. To test cancellation, have the contact send another message. While the script is generating a reply, open a different conversation (or start typing in the composer). No reply should be inserted or sent in either chat. The automated tests simulate this with a delayed model response so the timing is repeatable.
3. Return to the selected conversation and re-enable as needed. Activate **Live mode** when you want each eligible reply sent automatically; there is no arming step, native confirm, or per-message gesture.

### Model & effort

Open the **Model & effort** disclosure in the panel to choose an optional model and reasoning effort; leave **Default** to keep the companion's choice. The companion fetches the model list from the provider and the per-model effort list from the public [models.dev](https://models.dev/) v2 catalog via `GET /models`; an effort is only sent if the catalog lists it for that model. If the catalog is unavailable, efforts fall back to empty (no effort is sent) and inference still works — the optional keys are simply omitted. Authentication is ChatGPT sign-in with ChatGPT (SIWC) only today; the SIWC documentation links are already cited under Authentication above, and no API key is needed. The companion's provider registry is extensible, so another OAuth provider can be added later without changing the panel controls or the HTTP endpoints.

WhatsApp does not publish a stable page structure for userscripts. A layout change can stop the script from verifying the chat, composer, message, or Send control; it then pauses instead of guessing. The final build was also verified in a real WhatsApp Web tab: one live reply was sent to the selected contact, and switching chats while a reply was being generated cancelled it without inserting or sending anything. Continue to use dry run after any WhatsApp layout change.
