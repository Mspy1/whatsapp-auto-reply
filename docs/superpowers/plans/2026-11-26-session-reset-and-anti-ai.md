# Session Reset & Anti-AI Persona Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a one-shot "Session reset" panel control backed by an authenticated companion endpoint, and strengthen the persona against AI reveals and silly test questions.

**Architecture:** Companion gets a narrow authenticated POST route that clears one opaque conversation's cached/file history in-process. Userscript adds a trusted button that sends only that opaque id, clears its local anchor/dedupe state, and reports status. Persona files receive a short anti-AI section.

**Tech Stack:** Node ESM companion, Tampermonkey userscript, `node:test`.

**Spec:** `docs/superpowers/specs/2026-11-26-session-reset-and-anti-ai-design.md`

## Global Constraints

- Reset request carries only `conversationId`; never a name, JID, phone, secret, or message text.
- Existing history/seed/split/availability/secret behavior stays unchanged.
- Full `npm test` (both suites) must stay green; no push before review.

## Review Focus

- Reset of conversation A must not touch conversation B's history.
- A reply after reset must have empty context while a reply without reset keeps it.
- Unauthenticated or malformed reset requests must be rejected before any file write.
- The userscript button must be trusted-click only and must not fire without a selected/verified contact.
- The persona must still mock PDF/test questions without ever producing PDF/code/images or claiming to be AI.

---

### Task 1: Companion `POST /session/reset` + userscript button

**Files:** `companion.mjs`, `companion.test.mjs`, `whatsapp-auto-reply.user.js`, `userscript.test.cjs`, `README.md`.

- [ ] **Step 1:** TDD — companion route tests: auth required, invalid id rejected, only target conversation cleared, in-process cache invalidated (next `/reply` has empty context), other conversations unaffected.
- [ ] **Step 2:** Implement the route in `companion.mjs` using existing auth/id validators and `clearHistory(storage, id, configDir)`; fixed safe response/log codes.
- [ ] **Step 3:** TDD — userscript tests for trusted "Session reset" button: sends only opaque id, clears local anchor/processed/seed state, safe status, no action when unpaired/unselected.
- [ ] **Step 4:** Implement button + action + status + README control docs.
- [ ] **Step 5:** Run focused tests, then `npm test`; review; commit; push.

### Task 2: Anti-AI persona section

**Files:** `personality.default.cfg`, local `%APPDATA%\whatsapp-auto-reply\personality.cfg`, `README.md`.

- [ ] **Step 1:** Add a short Turkish section: ignore trivial arithmetic/test prompts ("10+10"), PDF/code/table/file requests and AI-identity probes; never answer literally; mock briefly in the user's voice; never claim to be AI; no generated files/code/images.
- [ ] **Step 2:** Apply the same section to the local runtime persona so it is active immediately; note in README how existing users update it.
- [ ] **Step 3:** Re-run `npm test`; commit; push.
