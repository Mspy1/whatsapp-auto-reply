# Design: one-shot session reset + anti-AI persona measure

Date: 2026-11-26

## Intent

Two related changes requested by the user:

1. A **Session reset** control in the panel. Pressing it clears the stored
   12-message context for the currently selected one-to-one contact, so the
   next reply is produced from the persona + new incoming messages only.
   Memory then starts building again normally. The user chose one-shot reset
   over a persistent "ignore context" toggle.
2. An **anti-AI measure** added to the persona file as well as the system
   prompt: trivial test questions ("10+10"), PDF/code/table requests and other
   silly prompts must not be answered literally; the bot mocks them briefly in
   the user's voice ("are you dumb?" style), and never admits being an AI.

## Goals

- New authenticated companion route `POST /session/reset` taking only the
  opaque `conversationId`; calls in-process `clearHistory()` so a running
  `serve` cache is invalidated too.
- Panel button "Session reset" (keyboard reachable, trusted click only), only
  enabled when a contact is selected and paired; clears local dedupe/anchor
  state for that contact and reports a safe status.
- Extend `personality.default.cfg` with a short anti-AI / silly-question
  section; extend the local runtime `personality.cfg` so it takes effect now.
- Keep the system-prompt no-AI rule added in `158f8a1`; persona version adds
  the concrete mocking behavior.

## Non-goals / anti-goals

- No persistent "ignore all context" mode; memory resumes after the reset.
- No shell/CLI invocation from the userscript; no raw JID/name/phone in the
  reset request — only the opaque id that is already sent to `/reply`.
- No change to history/seed caps, split rules, availability handling, or secret
  storage.
- The bot must still never produce PDFs, code, tables, or images.

## Approaches considered

1. **New authenticated endpoint (chosen)** — companion clears its own cache
   and file; userscript sends the opaque id. Works with a running server;
   fail-closed on auth/validation; one small route plus one button.
2. **Flag on next `/reply` (`history: []`)** — does not delete stored memory;
   context returns on the following message. Rejected as not matching intent.
3. **CLI `clear-history`** — documented as requiring the server stopped; a
   panel button cannot safely drive it. Rejected.

## Implementation outline

- `companion.mjs`: new route, auth + `isValidConversationId` validation,
  `clearHistory(storage, id, configDir)`, fixed response codes, safe log code.
- `companion.test.mjs`: TDD for auth, invalid id, cross-conversation isolation,
  cache invalidation (a reply after reset has empty context), and no effect on
  other conversations.
- `whatsapp-auto-reply.user.js`: button + action, GM request to reset URL,
  token/epoch guard, clear local anchor/processed/seed marker for that id,
  status text, README control list.
- `personality.default.cfg` + local `personality.cfg`: anti-AI section.
- `README.md`: document the button and the persona section.

## Status

Awaiting approval.
