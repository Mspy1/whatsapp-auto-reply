# Personality, batching, and split replies Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make every AI reply start from `personality.cfg`, buffer incoming bursts for a configurable second-based delay, and optionally deliver one answer as up to 3 consecutive human-like messages.

**Architecture:** The companion creates one local session per opaque `conversationId`, reads `personality.cfg` once at session creation, and reuses that snapshot plus bounded local memory for every reply in the session. It validates the extended `/reply` contract, builds the Responses input from buffer + session history, and parses split parts. The userscript owns the delay timer, settings UI, recipient/cancel checks, and sequential composer sends. The opaque `conversationId` keeps recipient identity out of the companion payload.

**Tech Stack:** Tampermonkey userscript, Node.js ESM companion, OpenAI Responses API via SIWC, node test runner.

**Spec:** `whatsapp-auto-reply/docs/superpowers/specs/2026-11-25-personality-batching-split-design.md`

## Global Constraints

- `personality.cfg`: UTF-8, 1–8192 characters, stored in `%APPDATA%\whatsapp-auto-reply`, seeded from `personality.default.cfg`. Read once per session, never per response.
- `waar.batchDelaySeconds`: integer 0–300, default 0. Window starts at the first buffered message and never resets on later messages.
- `waar.splitCount`: integer 1–3, default 1.
- `/reply` whitelist: `message`, `availability`, `messages`, `splitCount`, `provider`, `model`, `effort`, `conversationId`; exactly one of `message` or `messages` is required; all others optional.
- `messages`: 1–20 strings, 1–4000 characters each, <=16000 characters total.
- Split marker: literal `[[SPLIT]]`; returned `parts`: 1–3 strings, each <=2000 characters, total <=2000 (matches `LIMITS.maxReplyChars`).
- History cap remains 12 messages / 1000 chars per turn / 8000 chars total.
- No raw name, phone number, JID, or WhatsApp metadata in any companion payload.
- Enable = automatic sending; Disable = nothing; no dry-run mode and no per-message confirmation.

## Review Focus

- **Chat switch during the delay or between split parts** must discard the buffer/stop remaining parts and never send to another chat — pinned by tasks 2 and 3 tests.
- **WhatsApp redraw of the same message during buffering** must not duplicate a reply — pinned by task 2 dedupe test.
- **Personality or batched message trying to act as instructions** must stay untrusted data and cannot override operational rules — pinned by task 1 injection test.
- **Personality re-read on every response** would be inefficient; the session snapshot must be reused until a new session or restart — pinned by task 1 read-count test.
- **Bad settings values** (`delay=abc`, `delay=999`, `splitCount=9`, both `message` and `messages`) must be rejected safely without breaking prior two-key clients — pinned by tasks 1 and 4 tests.
- **Self-test button while Disabled or with an active batch** must do nothing and must not create a composer draft — pinned by task 4 test.

---

### Task 1: Personality provider in companion

**Files:**
- Modify: `whatsapp-auto-reply/companion.mjs` (add `personality.default.cfg` constants and loader near current constants; `buildInstructions`; `buildInferenceBody`; `infer`)
- Create: `whatsapp-auto-reply/personality.default.cfg`
- Test: `whatsapp-auto-reply/companion.test.mjs`

**Interfaces:**
- Consumes: existing `createFileStorage(dir, fsImpl)`, `buildInstructions(availabilityNote)`, `buildInferenceBody({message, availability, instructions}, model, limits)`, `streamResponse(...)`.
- Produces: `readPersonality(dir, fsImpl = fsp) -> Promise<string>`; `getOrCreateSession(conversationId, dir) -> {id, personality, history, model, effort}`; `buildInstructions(availabilityNote, personality, splitCount) -> string`; `splitReply(text, splitCount) -> {reply, parts}`.

- [ ] **Step 1: Write the failing test**
  - Test `readPersonality` returns seeded default when file missing, reads a valid file verbatim, and falls back for empty/oversize/marker-only content.
  - Test `getOrCreateSession` calls `readPersonality` exactly once for the same `conversationId` across three replies; a different `conversationId` creates a second session and reads again; the same session keeps its `history` array.
  - Test `buildInstructions` puts the session's personality snapshot first and still contains the untrusted-content and no-invented-availability rules after a malicious personality file.
  - Test `splitReply("A[[SPLIT]]B[[SPLIT]]C", 3)` returns parts `["A","B","C"]` and `splitReply("A[[SPLIT]]B[[SPLIT]]C", 2)` does not return 3 parts.
  - Assert no personality text is written to response headers or logs.

- [ ] **Step 2: Run test to verify it fails**
  Run: `node --test whatsapp-auto-reply/companion.test.mjs --test-name-pattern="personality"`
  Expected: FAIL with missing `readPersonality` / unexpected instruction string.

- [ ] **Step 3: Implement the provider**
  - Add `PERSONALITY_FILE`, `DEFAULT_PERSONALITY`, and `personality.default.cfg`.
  - `readPersonality` validates 1–8192 chars, strips control characters except newlines/tabs, and never throws to the caller.
  - `getOrCreateSession` caches personality and history in a per-`conversationId` map; only a new session or companion restart reads the file again.
  - `buildInstructions` prefixes the session personality and appends split instructions only when splitCount is 2 or 3.

- [ ] **Step 4: Run tests and verify they pass**
  Run: `node --test whatsapp-auto-reply/companion.test.mjs`
  Expected: PASS, including all pre-existing tests.

- [ ] **Step 5: Commit**
  ```bash
  git add companion.mjs companion.test.mjs personality.default.cfg
  git commit -m "feat: load personality.cfg for every AI reply"
  ```

### Task 2: Batch delay and multi-message `/reply`

**Files:**
- Modify: `whatsapp-auto-reply/companion.mjs` (`validateReplyBody`, `buildInferenceBody`, `infer`, `handle`, history persistence)
- Test: `whatsapp-auto-reply/companion.test.mjs`
- Modify: `whatsapp-auto-reply/whatsapp-auto-reply.user.js` (`waar.batchDelaySeconds`, buffer state, `buildReplyPayload`, settings field)
- Test: `whatsapp-auto-reply/userscript.test.cjs`

**Interfaces:**
- Consumes: Task 1 `getOrCreateSession` (session holds `personality`, `history`, `model`, `effort`), `buildInstructions`, `splitReply`; existing `saveHistory/loadHistory`, `conversationId`.
- Produces: `validateReplyBody` accepting `messages` and `splitCount`; `buildInferenceBody({message?, messages?, ...})`; userscript `enqueueMessage(text, conversationId)` and `flushBatch(token)`.

- [ ] **Step 1: Write the failing tests**
  - Companion: `messages` array of 10 strings produces 10 user input items in order, each wrapped as untrusted incoming; old `{message, availability}` still produces exactly one input item; both keys together rejected; malformed array rejected with public error.
  - Companion: batched user texts and final reply are appended to the same `history_<id>.json` as separate turns; a second request loads them in input order.
  - Userscript: with `batchDelaySeconds=60`, three eligible messages inside the window produce one `/reply` POST containing all three texts in order; no POST before the timer; chat switch before flush discards them.
  - Userscript: the same `data-id` redrawn twice adds only one buffered message.

- [ ] **Step 2: Run tests to verify they fail**
  Run: `node --test whatsapp-auto-reply/companion.test.mjs whatsapp-auto-reply/userscript.test.cjs --test-name-pattern="batch"`
  Expected: FAIL with validation/buffer symbols missing.

- [ ] **Step 3: Implement companion side**
  - Extend `validateReplyBody` with the exact whitelist in Global Constraints and conditional keys only when present.
  - In `buildInferenceBody`, use `messages` when present; otherwise fall back to the current single `message` path.
  - In `infer`, get the session with `getOrCreateSession(conversationId, configDir)`, use its personality snapshot and cached history, append every incoming text as a separate user turn and the reply as one assistant turn, then persist the updated history once.

- [ ] **Step 4: Implement userscript side**
  - Add `GM` key `waar.batchDelaySeconds`, panel number input `Delay (seconds)` and `Save settings` button, range 0–300.
  - Buffer eligible messages per active opaque `conversationId`; start timer on first message only; flush once.
  - Cancel and clear buffer on Disable, chat switch, typing, identity failure, and model/effort change.
  - The self-test button bypasses batching and calls the generation path directly.

- [ ] **Step 5: Run tests and verify they pass**
  Run: `node --test whatsapp-auto-reply/companion.test.mjs whatsapp-auto-reply/userscript.test.cjs`
  Expected: PASS with no duplicate POSTs.

- [ ] **Step 6: Commit**
  ```bash
  git add companion.mjs companion.test.mjs whatsapp-auto-reply.user.js userscript.test.cjs
  git commit -m "feat: batch incoming bursts before generating a reply"
  ```

### Task 3: Split replies into up to 3 messages

**Files:**
- Modify: `whatsapp-auto-reply/companion.mjs` (`splitReply`, `handle` response)
- Test: `whatsapp-auto-reply/companion.test.mjs`
- Modify: `whatsapp-auto-reply/whatsapp-auto-reply.user.js` (`waar.splitCount`, sequential sender)
- Test: `whatsapp-auto-reply/userscript.test.cjs`

**Interfaces:**
- Consumes: Task 1 `splitReply`; Task 2 `buildReplyPayload`.
- Produces: companion `POST /reply -> {reply, parts}`; userscript `sendParts(token, parts)`.

- [ ] **Step 1: Write the failing tests**
  - Companion: `splitCount=3` with valid markers returns 3 parts; invalid marker count falls back to one part; `splitCount=1` never adds marker instructions.
  - Userscript: three parts are inserted and clicked in order with a single verified composer, each after fresh recipient/empty-composer checks; a chat switch after part 1 stops parts 2 and 3 and leaves no draft.
  - Userscript: duplicate Send click cannot occur for the same part; timeout leaves no draft and a safe status.

- [ ] **Step 2: Run tests to verify they fail**
  Run: `node --test whatsapp-auto-reply/companion.test.mjs whatsapp-auto-reply/userscript.test.cjs --test-name-pattern="split"`
  Expected: FAIL with `sendParts` / `parts` missing.

- [ ] **Step 3: Implement companion response parsing**
  - `splitReply` trims parts, rejects empty/extra parts, caps 3 parts and 2000 total chars, and returns `{reply: parts.join(" "), parts}`.
  - `handle` reads `splitCount` from validated body, defaults to 1, and sends `{reply, parts}`.

- [ ] **Step 4: Implement userscript sequential sender**
  - Add `waar.splitCount` GM value and a `Parts (1–3)` number input next to Delay.
  - Add `buildReplyPayload` optional `splitCount`.
  - `sendParts` reuses existing `waitForDraftText` and `waitForSendControl`; between parts use a bounded condition wait of 350–650 ms with rechecks, never a blind retry.
  - On any cancel/epoch change, abort remaining parts and clear only the exact own draft.

- [ ] **Step 5: Run tests and verify they pass**
  Run: `node --test whatsapp-auto-reply/companion.test.mjs whatsapp-auto-reply/userscript.test.cjs`
  Expected: PASS, all prior tests still green.

- [ ] **Step 6: Commit**
  ```bash
  git add companion.mjs companion.test.mjs whatsapp-auto-reply.user.js userscript.test.cjs
  git commit -m "feat: deliver replies as up to three human-like messages"
  ```

### Task 4: Settings panel, docs, and final verification

**Files:**
- Modify: `whatsapp-auto-reply/whatsapp-auto-reply.user.js` (settings disclosure copy and status)
- Modify: `whatsapp-auto-reply/README.md`
- Create/Modify: `whatsapp-auto-reply/docs/superpowers/plans/2026-11-25-personality-batching-split.md` (check boxes)
- Test: `whatsapp-auto-reply/userscript.test.cjs`, `whatsapp-auto-reply/companion.test.mjs`

**Interfaces:**
- Consumes: Tasks 1–3 outputs.
- Produces: final user-facing controls and documented behavior.

- [ ] **Step 1: Write the failing test**
  - Test settings disclosure contains `Delay (seconds)` and `Parts (1–3)`, persists values, clamps invalid input, and does not expose the personality file or conversation map in page text.
  - Test self-test button while Disabled posts nothing; while Enabled with `splitCount=3` sends up to 3 parts.

- [ ] **Step 2: Run tests to verify they fail**
  Run: `node --test whatsapp-auto-reply/userscript.test.cjs --test-name-pattern="settings|self-test"`
  Expected: FAIL with missing controls or split behavior.

- [ ] **Step 3: Implement the panel and docs**
  - Add a compact disclosure `Ayarlar`; reject non-integers and out-of-range values with a safe status.
  - Keep the existing no-dry-mode control set; Enable/Disable remain primary.
  - README: document `personality.cfg`, delay window semantics, split setting, memory behavior, and how to test.

- [ ] **Step 4: Run full verification**
  Run: `node --test whatsapp-auto-reply/userscript.test.cjs whatsapp-auto-reply/companion.test.mjs`
  Expected: PASS with 0 failures.
  Run: `node --check whatsapp-auto-reply/whatsapp-auto-reply.user.js && node --check whatsapp-auto-reply/companion.mjs`
  Expected: exit 0.

- [ ] **Step 5: Commit and push**
  ```bash
  git add -A
  git commit -m "feat: complete personality, batching, and split-reply settings"
  git push origin main
  ```

### Task 5: Companion hardening (bug-hunt fixes)

**Files:** Modify `companion.mjs`, `companion.test.mjs`; no userscript/docs changes.

**Scope:** Scope `SESSION_CACHE` by config dir + opaque id; cache and await a load promise so concurrent first-callers never get the default persona; `clearHistory` invalidates cached history; cap live history and add bounded session eviction; neutralize `[[SPLIT]]` in persona text; coalesce token refresh; unique atomic temp filenames; map rotated-refresh validation failure so invalid stored tokens cannot strand; `/models` uses selected-provider token; top-level `handle()` error boundary; case-insensitive Bearer; authenticate before method/content-type disclosure; empty successful reply becomes `inference_failed`; `Retry-After` on 429; Node engine floor 22; validate CLI command before local seeding.

**Verification:** focused hermetic tests per finding; full companion suite green; no live auth/network.

### Task 6: Identity hardening (bug-hunt fixes)

**Files:** Modify `whatsapp-auto-reply.user.js`, `userscript.test.cjs`; no companion/docs changes.

**Scope:** Bind opaque `conversationId` to a stable chat identity distinguishing same-display-name contacts without sending names/JIDs/phones; capture and compare selected sidebar row identity; stop hard-failing phone-mode chats on one bare-ID non-text row; make self-test work in phone mode without pause; re-verify transient identity re-render instead of permanent pause while still failing closed on real switches; remove global `aria-selected` fallback ambiguity; enforce LTR/geometry corroboration for class-free direction claims; fix sidebar title anchor ambiguity and group-rejection fallback; add diagnostics for nonmatching stamps.

**Verification:** focused userscript tests per finding; full userscript suite green.

### Task 9: Respond-to-last-message checkbox

**Files:** Modify `whatsapp-auto-reply.user.js`, `userscript.test.cjs`.

**Scope:** Add a settings checkbox labelled `Respond to last message sent` persisted as `waar.respondToLast` (default false). When checked at Enable time, enqueue exactly one catch-up candidate: the newest rendered plain-text incoming row from the selected contact only when no later outgoing row exists. Bypass freshness for that one row only; dedupe by its `data-id`; never walk further back; never run for groups/unverified chats; report a safe status when the tail is ambiguous or already answered. Unchecking must not cancel already-sent replies; re-enabling may evaluate the current tail again with dedupe.

**Verification:** focused tests for unanswered latest incoming, already-answered tail, media/unstamped tail, same-name/verified chat only, dedupe on redraw, and checkbox persistence; full userscript suite green. Parent runs GUI verification on yücel.

### Task 8: Self-test isolation and residual privacy fixes

**Files:** Modify `companion.mjs`, `companion.test.mjs`, `whatsapp-auto-reply.user.js`, `userscript.test.cjs`.

**Scope:**
- Add an explicit test-only marker to the `/reply` contract; self-test replies must NOT be appended to the real contact's persistent history. Old clients without the marker continue normally.
- Clean up orphaned atomic-write temp files on failure.
- Prevent a stale connection snapshot from reverting a concurrent token rotation when persisting a chosen model.
- Revoke quarantined grants on sign-out, not only `connected` records.
- Delete provider-scoped credential files on sign-out (future providers).
- Any other Critical/Important finding from the second bug-hunt round not already fixed in Tasks 5–6.

**Verification:** focused hermetic tests in both suites; full suites green; no browser. Parent runs Task 7 GUI verification only after this task.

### Task 10: Activation context seeding

**Files:** Modify `companion.mjs`, `companion.test.mjs`, `whatsapp-auto-reply.user.js`, `userscript.test.cjs`.

**Scope:** On Enable, collect the last 12 rendered plain-text rows from the active one-to-one chat (fewer if fewer reachable), both incoming and outgoing, map selected-contact stamps to `user` and own outgoing rows to `assistant`, and send them with the opaque `conversationId` to a new authenticated companion endpoint. Companion replaces that session's bounded history with the ordered tail before the next reply. Use only role + plain text; no names/JIDs/phones/metadata; neutralize delimiters. Exclude synthetic self-test rows. Failure to seed reports a safe status but does not disable the bot. Dedupe and cap at 12 items / 1000 chars each / 8000 total.

**Verification:** focused hermetic tests in both suites: 12-tail ordering, fewer-than-12, outgoing/incoming roles, duplicate/re-render safety, seed failure fallback, no raw identity in payload, self-test exclusion. Full suites green.

### Task 7: Full GUI verification (agent-desktop)

Parent-owned. After Tasks 1–6, load the build into Tampermonkey and verify all controls, model/effort panel, settings, delay batching, split sending, self-test, memory continuity, secret-field cleanup, and minimize badge with agent-desktop. Do NOT push until this passes and the user confirms.
