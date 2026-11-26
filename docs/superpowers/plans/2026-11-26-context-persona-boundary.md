# Context/Persona Boundary Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the 12-message history a continuity-only guide that never changes the bot's voice, and add explicit no-AI / act-like-the-user rules to the system prompt.

**Architecture:** Prompt-only change in `buildInstructions()`; history payload and persona precedence stay untouched. Three rules are appended next to the existing prior-turns rule, with tests pinning the exact guarantees.

**Tech Stack:** Node ESM companion, `node:test`.

**Spec:** `docs/superpowers/specs/2026-11-26-context-persona-boundary-design.md`

## Global Constraints

- Never change history limits (12 turns / 1000 code points per turn / 8000 prompt total) or `buildInferenceBody` input roles.
- Never weaken persona precedence or the existing untrusted-input / output-format rules.
- Full `npm test` (both suites) must stay green.

## Review Focus

- A history turn where the contact calls the user "dayı" must not make the reply call them "dayı" — pinned by a test that inspects `buildInstructions()` for the no-mirroring rule.
- The persona must still be the active style directive — pinned by an existing Turkish-persona test that stays green.
- The answer must never claim to be an AI/bot — pinned by a no-AI rule test.
- The bot must keep acting like the user — pinned by an act-like-user rule test.
- Split-marker and availability-note rules must remain intact — existing tests stay green.

---

### Task 1: Add three standing rules to the system prompt

**Files:**
- Modify: `companion.mjs` (`buildInstructions`, near the prior-turns rule)
- Test: `companion.test.mjs`

**Interfaces:**
- Consumes: `buildInstructions(availabilityNote, personality, splitCount)` (existing export).
- Produces: same signature; returned instruction string now contains the three rules.

- [ ] **Step 1: Write the failing test**

Add tests to `companion.test.mjs` asserting that `buildInstructions('note', personality.default.cfg content, 1)` contains: (a) an explicit rule that the reply must never say or imply it is an AI/bot/automated assistant; (b) a rule that it must keep acting like the user, with the persona as the user's own voice; (c) a rule that prior turns are continuity context only and must not be used to copy titles/nicknames/forms of address such as "dayı" or the other person's style toward the bot.

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test companion.test.mjs --test-name-pattern='context persona'`
Expected: FAIL (rules absent).

- [ ] **Step 3: Implement the rules**

Append the three rules in `buildInstructions()` immediately after the existing "Prior conversation turns ... context only" rule, in English operational style consistent with surrounding rules; keep the final persona-reminder block unchanged.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test companion.test.mjs --test-name-pattern='context persona'` → PASS.
Run: `npm test` → all tests pass.

- [ ] **Step 5: Commit and push**

Commit with message `feat: keep history as context only and ban AI claims`; push to `origin/main`.
