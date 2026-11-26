# Design: context/persona boundary in the system prompt

Date: 2026-11-26

## Intent

The bounded 12-message history exists only to connect the current message to the
ongoing conversation. It must not become a style example. Today
`buildInstructions()` says prior turns are "context only" but does not forbid
copying how the contact addresses the bot (e.g. calling the user "dayı" and then
the bot calling them "dayı" back). The user also wants two explicit standing
rules in the same prompt: never claim to be an AI, and keep acting like the
user (the persona is the user's own voice).

## Goals

- Add three explicit rules to `buildInstructions()` in `companion.mjs`:
  1. Never say or imply that you are an AI, bot, assistant, or automated system.
  2. Continue acting like the user; the persona is the user's own voice and
     governs how you address the other person.
  3. Prior turns are continuity context only: never copy or borrow titles,
     nicknames, forms of address, or the other person's style toward you; your
     voice comes only from the persona.
- Keep the existing persona precedence ("final reminder") and all safety /
  output-format rules intact.
- Keep history storage, seeding, and the Responses input structure unchanged.

## Non-goals / anti-goals

- No change to `HISTORY_LIMITS`, seed validation, or the `role: assistant`
  representation of prior bot turns.
- No change to `personality.default.cfg` (the user-authored persona already
  describes a copy of the user; the new rules live in the system prompt).
- No attempt to rewrite or summarize historical messages.

## Approaches considered

1. **Prompt-only reinforcement (chosen).** Add the three rules next to the
   existing "Prior conversation turns ... context only" rule. Smallest change,
   no payload/serialization risk, and the same prompt already carries persona
   precedence. Risk: a model may still imitate a very salient address term;
   mitigated by placing the ban in the same paragraph as the context rule and
   restating persona authority at the end.
2. **Structural relabeling.** Wrap prior assistant turns in a
   `<previous_assistant_message>` tag and instruct that they are context, not
   the model's own writing. Stronger separation, but changes the Responses
   input structure and could weaken conversational continuity.
3. **Context summarization.** Reduce history to topic keywords before sending.
   Fully removes style mirrors, but adds a new transformation step and loses
   thread detail that the user wants kept as a guide.

## Implementation

- `companion.mjs`: insert the three rules in `buildInstructions()` immediately
  after the existing prior-turns rule (line ~562), using wording consistent
  with the Turkish persona and the existing English operational rules.
- `companion.test.mjs`: TDD tests asserting the instructions contain the
  no-AI claim rule, the "act like the user" rule, and the no-mirroring rule;
  also assert the persona precedence and split-marker rules still hold.
- Full `npm test` must stay green; review via a scoped read-only reviewer.

## Status

Approved by the user in conversation (approach 1, with the added no-AI and
act-like-the-user rules).
