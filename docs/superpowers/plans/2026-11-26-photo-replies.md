# Photo replies Implementation Plan

> **STATUS: PLANNED, NOT IMPLEMENTED. Current behavior: photo/media rows are skipped with no reply; no image is ever sent.**

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the selected one-to-one contact's photos be understood and answered with a short TEXT reply by the AI, without ever sending an image back and without breaking text detection or safety gates.

**Architecture:** The userscript downscales a rendered same-origin WhatsApp image into a bounded data URL and sends it through the existing loopback companion with an explicit opt-in. The companion validates the data URL, chooses a vision-capable model, and emits Responses `input_image` parts alongside the untrusted text. Photos are not persisted; only a `[photo]` text marker enters local memory.

**Tech Stack:** Tampermonkey userscript, Node.js ESM companion, OpenAI Responses API via SIWC, models.dev v2 catalog.

**Spec:** `docs/superpowers/specs/2026-11-26-photo-replies-design.md`

## Global Constraints

- `waar.imageReplies`: boolean, default false; image replies are impossible until enabled.
- Image formats: PNG, JPEG, WEBP, non-animated GIF only.
- Userscript downscale: max 768 px long edge, JPEG quality 0.72, data URL <= 1.5 MiB; otherwise skip safely.
- Companion `/reply` whitelist: existing keys plus optional `image` (single) or `images` (array aligned with `messages`) and `imageOnly` flag, max 2 images/request, each data URL <= 1.5 MiB (about 2 MiB base64); companion body cap 6 MiB.
- Responses image part: `{"type":"input_image","image_url":"data:<mime>;base64,...","detail":"low"|"auto"}`; no `file_id`, no remote URL, no tools.
- SIWC invariant: `store:false`, `stream:true`, array `input`, no forbidden fields, no cookies/tokens/API key.
- No recipient name, phone, JID, WhatsApp message metadata, pairing secret, or conversation map in provider payload.
- Images are never persisted in local history; only `[photo]` marker text is.
- The bot's output is always text; `input_image` is only a model input and must never become WhatsApp output.
- All GUI verification is on **yücel**. Do not switch to Melih.
- No push until all features are confirmed on yücel.

## Review Focus

- Switching chats or typing while an image reply is generated must cancel it — covered in Task 4 tests.
- A photo row with no caption must not pause the bot or block the next text row — Task 4.
- Wrong-recipient image send is catastrophic — Task 4 reuses existing recipient checks.
- Data URL size/MIME abuse must be rejected without echoing image bytes — Tasks 2 and 3.
- A non-vision model must be rejected or replaced before inference — Task 3.

---

### Task 1: Local image descriptor extraction

**Files:** Modify `whatsapp-auto-reply.user.js`, `whatsapp-auto-reply/userscript.test.cjs`.

**Interfaces:** Produces `renderedRows()[i].image = {dataUrl, mime, width, height} | null`.

- [ ] Step 1: Add a failing browser-DOM fixture with a same-origin `blob:`/data image inside a valid one-to-one incoming row; assert the descriptor is produced.
- [ ] Step 2: Run focused userscript tests; expected FAIL with no image descriptor.
- [ ] Step 3: Implement `imageBody(el)` beside `plainTextBody`: accept only `img` with same-origin/blob/data URL, draw to canvas, downscale to 768 px, encode JPEG 0.72, cap 1.5 MiB; animated GIF skipped; never throw.
- [ ] Step 4: Run focused tests; expected PASS.
- [ ] Step 5: Commit: `feat: extract bounded image descriptors from rendered rows`.

### Task 2: Companion image payload contract

**Files:** Modify `companion.mjs`, `companion.test.mjs`.

**Interfaces:** Extends `/reply` with `image?: string`, `images?: string[]`, and `imageOnly?: true`; produces `validateReplyBody` result with normalized `images` array and an `imageOnly` flag.

- [ ] Step 1: Write failing tests: valid data URL accepted; bad MIME rejected; over-cap rejected; >2 images rejected; old text-only body unchanged; no image bytes echoed in errors.
- [ ] Step 2: Run focused companion tests; expected FAIL.
- [ ] Step 3: Extend `REPLY_KEYS`, `validateReplyBody`, `LIMITS.maxBodyBytes=6*1024*1024`; strict regex `^data:image/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$`; cap decoded bytes; accept image-only requests via `imageOnly:true` and persist `[photo]` marker instead of empty/caption text.
- [ ] Step 4: Run tests; expected PASS.
- [ ] Step 5: Commit: `feat: accept bounded image data URLs over loopback`.

### Task 3: Multimodal Responses input and model capability

**Files:** Modify `companion.mjs`, `companion.test.mjs`.

**Interfaces:** Consumes `images[]`; produces `buildInferenceBody` with content-array parts for image requests; text-only shape unchanged.

- [ ] Step 1: Write failing tests: image request emits `input_text` + `input_image`; text-only stays string content; non-vision model rejected; `store:false,stream:true` retained; no forbidden fields/tools.
- [ ] Step 2: Run focused companion tests; expected FAIL.
- [ ] Step 3: Load models.dev v2 catalog, derive image support from `modalities.input`; if selected model lacks it, choose first catalog model with image support or fail safely with `unsupported_image_model`. Append `input_image` parts with `detail:"low"`.
- [ ] Step 4: Run tests; expected PASS.
- [ ] Step 5: Commit: `feat: send image parts through Responses API`.

### Task 4: Eligibility, queue, memory, and cancellation

**Files:** Modify `whatsapp-auto-reply.user.js`, `whatsapp-auto-reply/userscript.test.cjs`.

**Interfaces:** Consumes Task 1 descriptor; uses Task 2 `/reply` keys.

- [ ] Step 1: Write failing tests: image-only incoming row is queued when `waar.imageReplies` is on; photo with caption uses caption as text + image; photo row does not pause bot; next text row still replies; chat switch/typing during image generation cancels; self-test never sends images; history stores `[photo]` marker not bytes.
- [ ] Step 2: Run focused userscript tests; expected FAIL.
- [ ] Step 3: Extend `freshSkipReason`, `eligibleFresh`, `processCandidate`, `seedMessages`, `catchUpLastMessage`, queue items, and `buildReplyPayload` with a parallel image path; keep all identity/direction/freshness checks; add `waar.imageReplies` settings checkbox `Reply to photos`.
- [ ] Step 4: Run full userscript + companion suites; expected PASS.
- [ ] Step 5: Commit: `feat: reply to selected-contact photos safely`.

### Task 5: GUI verification on yücel

Parent-owned. Open yücel, enable `Reply to photos`, send one photo from the other side, verify: exact recipient shown, one short related reply sent, no draft, no pause; then send a text immediately after the photo and verify it still replies. Verify a non-image contact/group is unaffected. Do NOT test on Melih. Do NOT push until yücel verification passes.
