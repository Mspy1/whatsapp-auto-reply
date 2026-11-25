# Personality, message batching, and split replies — design

## Intent

All AI replies must start from a user-editable system prompt in `personality.cfg`. Incoming messages must be buffered for a configurable number of seconds so a burst (for example 10 messages in 5 seconds) is answered once from the full context. A configurable setting must allow one generated answer to be delivered as up to 3 short consecutive messages, like a human typing.

## Decisions

- `personality.cfg` lives in `%APPDATA%\whatsapp-auto-reply` and is seeded from `personality.default.cfg` in the repo. It is read by the companion, never by the userscript. Missing/invalid file falls back to a built-in default. No secrets are allowed in it; size is capped at 8 KiB.
- Batch delay is a userscript setting `waar.batchDelaySeconds`, 0–300, default 0. The window starts at the first eligible message and does not reset on later messages; a fixed window prevents indefinite delay. Switching chats, typing, disable, or identity failure discards the buffer. The self-test button bypasses batching.
- Companion `/reply` accepts either a single `message` or `messages: string[]` (1–20 items, 1–1000 chars each, <=8000 chars total) plus `splitCount` 1–3. Existing two-key bodies remain valid.
- `splitCount=1` returns one part. `splitCount=2/3` instructs the model to output parts separated by the literal marker `[[SPLIT]]`; companion parses and validates 1..N parts, then userscript sends each part sequentially with bounded rechecks and a short human-like gap.
- Local per-conversation memory stores every batched incoming text as a separate user turn and the final reply as one assistant turn. The opaque `conversationId` contract is unchanged.
- No per-message confirmation is introduced. Enable still means immediate automatic sending; Disable means nothing.

## Non-goals

- No second OAuth provider yet; the provider registry remains extensible only structurally.
- No group chat support, no history catch-up before enable, and no reading WhatsApp private storage.
- No longer-term memory beyond the existing 12-message cap.
