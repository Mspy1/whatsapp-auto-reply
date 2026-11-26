# Personality, message batching, and split replies — design

## Intent

All AI replies must start from a user-editable system prompt in `personality.cfg`. Incoming messages must be buffered for a configurable number of seconds so a burst (for example 10 messages in 5 seconds) is answered once from the full context. A configurable setting must allow one generated answer to be delivered as up to 3 short consecutive messages, like a human typing.

## Decisions

- `personality.cfg` lives in `%APPDATA%\whatsapp-auto-reply` and is seeded from `personality.default.cfg` in the repo. The companion reads it ONCE when a local session for an opaque `conversationId` is created, then reuses that snapshot for every reply in the session; it is never re-read per response. A new session (or companion restart) reads the file again. Missing/invalid file falls back to a built-in default. No secrets are allowed in it; size is capped at 8 KiB.
- Batch delay is a userscript setting `waar.batchDelaySeconds`, 0–300, default 0. The window starts at the first eligible message and does not reset on later messages; a fixed window prevents indefinite delay. Switching chats, typing, disable, or identity failure discards the buffer. The self-test button bypasses batching.
- Companion `/reply` accepts either a single `message` or `messages: string[]` (1–20 items, 1–4000 chars each, <=16000 chars total) plus `splitCount` 1–3. Existing two-key bodies remain valid.
- `splitCount=1` returns one part. `splitCount=2/3` instructs the model to output parts separated by the literal marker `[[SPLIT]]`; companion parses and validates 1..N parts, then userscript sends each part sequentially with bounded rechecks and a short human-like gap.
- Local per-conversation memory is part of that session: every batched incoming text is stored as a separate user turn and the final reply as one assistant turn. The session also caches the personality snapshot and the last model/effort choice. The opaque `conversationId` contract is unchanged; no OpenAI server-side session is used because SIWC does not support `previous_response_id`.
- No per-message confirmation is introduced. Enable still means immediate automatic sending; Disable means nothing.

## Non-goals

- No second OAuth provider yet; the provider registry remains extensible only structurally.
- No group chat support, no history catch-up before enable, and no reading WhatsApp private storage.
- No longer-term memory beyond the existing 12-message cap.

## Activation context seeding

When auto-reply is Enabled, the userscript reads the last 12 rendered plain-text rows of the active one-to-one chat (fewer if fewer are reachable), maps messages stamped with the selected contact to `user` and the user's own outgoing rows to `assistant`, and sends them to the companion with the opaque `conversationId`. The companion replaces that session's bounded history with this ordered tail before any new reply is generated, so the model can answer the last message with current context. No phone, name, JID, or WhatsApp metadata is sent; each item is only a role plus the plain text, neutralized as untrusted data. If seeding fails, the bot may still answer using existing local memory and reports a safe status.

## Last-message catch-up

A settings checkbox `Respond to last message sent` (GM key `waar.respondToLast`, default false) allows one explicit exception to the "only messages after enable" rule. When enabled before/with Enable, the script inspects the rendered tail: if the newest message is an incoming plain-text row from the selected contact and there is no later outgoing row from the user, that one message is enqueued exactly once, even if its timestamp predates activation. It must be deduplicated by its rendered `data-id`, must never walk further back than that one row, and must be allowed only for the confirmed one-to-one chat. If the newest row is outgoing, media, unstamped, or ambiguous, nothing is enqueued and the status says so.

## Minimize control

The floating panel gets a `Minimize` button like a window control. Clicking it collapses the panel into a small rounded badge fixed at the bottom-right of the page; clicking the badge restores the panel at its previous position and state. Minimizing is visual only: it does not Disable the bot, clear the batch, or cancel generation. The badge must remain keyboard-focusable and labelled in Turkish (`Auto-reply panelini geri aç`).
