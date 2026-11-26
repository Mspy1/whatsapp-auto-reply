// ==UserScript==
// @name         WhatsApp One-Contact Auto-Reply (local companion, fail-closed)
// @namespace    https://example.invalid/waar
// @version      0.8.0
// @description  Keyboard-operated, fail-closed auto-reply for ONE explicitly selected 1:1 chat (verified phone number or confirmed display name). Only two states: enabled sends replies automatically, disabled does nothing. Local opaque per-conversation memory; stable chat binding; optional model/effort; F8 toggles Enable/Disable. Replies come from a local companion app, never from page tokens.
// @match        https://web.whatsapp.com/*
// @sandbox      DOM
// @noframes
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @connect      127.0.0.1
// @run-at       document-idle
// ==/UserScript==

/*
 * AI access (setup docs carry the provider citations): OpenAI documents a
 * supported "Sign in with ChatGPT" token-sharing flow for local apps with
 * Responses API inference. The local companion owns that flow; this script
 * holds no provider tokens and only POSTs {message, availability} plus optional
 * model/effort/provider and an opaque conversationId to loopback with a separate
 * local pairing secret. It never reads cookies or credentials from another login.
 * The ID-to-contact map stays in GM values; only the random ID crosses loopback.
 *
 * Supported/fail-closed contract:
 *  - @sandbox DOM keeps the script out of MAIN_WORLD; page code cannot see it.
 *  - Only rendered DOM in the single visible HTML div#main is inspected; a
 *    conflicting SVG id="main" or duplicate roots/headers fail closed. The
 *    chat must stay open.
 *  - Two supported, explicitly selected identities: (a) a phone-number-only
 *    header whose rendered rows all carry the same direct numeric @c.us JID;
 *    (b) a named 1:1 chat whose active header exposes exactly one contact-info
 *    evidence (aria-label/title/aria-labelledby/[dir=auto] title on the active
 *    header or its single profile button, "Kişi bilgisi <name>" / "Contact info
 *    <name>") whose name matches the header title. Mode (b) allows opaque bare
 *    message IDs only with explicit message-in/message-out classes or proven
 *    unambiguous LTR bubble alignment plus a matching stamped sender; cosmetic
 *    CSS hashes are never used. Groups, @lid, unknown servers, duplicate
 *    anchors and conflicting identity evidence still fail closed. Rows without
 *    a plain-text body or with unprovable direction are skipped (never replied
 *    to), so one deleted/media/system row cannot pause the whole chat. Skips
 *    are re-evaluated on every scan; a row that later gains a verified stamp
 *    and text is not permanently suppressed. A skipped incoming row reports
 *    the observed sender, expected name, text and geometry in the status.
 *  - Any switch (even to an identical title) cancels via captured root/header/
 *    composer/selected-chat-row, previous unique anchor IDs, and navigation
 *    intent. Changing the selection re-verifies it before sending can resume.
 *  - New rows must extend the anchored bottom tail and have positive timestamp
 *    evidence: zoned <time datetime> compared to the exact enable instant, or
 *    a minute-level "[HH:mm, M/D/YYYY]", "[HH:mm, D/M/YYYY]" or the live
 *    Turkish day-first "[HH:mm, DD.MM.YYYY]" (optional AM/PM) whose plausible
 *    readings are all after that instant and not in the future. One
 *    structurally valid reading is used; two conflicting readings are skipped.
 *    No history catch-up after gaps, disable, switch, typing or missing setup.
 *    The optional "Respond to last message sent" checkbox is the single
 *    exception at Enable: it may take ONE verified tail row from the selected
 *    1:1 contact with no later outgoing row, skip freshness for that row only,
 *    dedupe by its rendered data-id and never walk back into history. Groups,
 *    unverified chats, ambiguous/media tails and the synthetic self-test row
 *    are never candidates; unchecking never cancels work already in flight.
 *  - Eligible messages use a bounded FIFO queue, one inference at a time; the
 *    queue is discarded on disable, switch, typing, secret/mode changes,
 *    and overflow is reported in the status.
 *  - Plain text comes only from .copyable-text[data-pre-plain-text] >
 *    span.selectable-text > span, or a confirmed .selectable-text.copyable-text
 *    wrapper. No el.textContent fallback, captions, media or quoted bodies.
 *  - Send: exactly one visible composer in the #main footer; no pre-existing
 *    Send control (draft/attachment). After focus and after insertion the
 *    epoch, root/header/composer references, own exact draft and a single
 *    visible Send control ([data-icon="send"] / [data-icon="wds-ic-send-filled"]
 *    inside button[aria-label="Send"]) are rechecked. The captured button
 *    reference is clicked without requerying. Insertion uses the browser's
 *    native insertText command on the confirmed active editable; there is no
 *    blind textContent fallback. A bounded async Send-mount wait is used:
 *    waitForSendControl() rechecks the rendered control via watchFooter plus
 *    a 2s timer deadline, and a bounded inter-part wait rechecks before the
 *    next part. If the control never appears, the exact own draft is cleared
 *    and that reply is abandoned (never blindly retried); a later message
 *    still works.
 *  - Live DOM evidence not verified: rendered times vs. true server send time;
 *    background-tab throttling can delay detection and missing DOM fails shut.
 *  - Self-test: "Test Mesajı Yolla" injects one purpose-built synthetic row
 *    with an exact stamped sender and "Merhaba nasılsınız?"; only its own unique
 *    ID is exempt from minute freshness, forwarded through the same generation
 *    +send path, then removed after the send or a 25s timeout.
 */
(function () {
  'use strict';

  if (typeof window === 'undefined' || !window) return;
  if (window.top && window.top !== window) return;
  if (typeof location === 'undefined' || !location) return;
  if (location.protocol !== 'https:' || location.hostname !== 'web.whatsapp.com') return;

  var BUILD = '0.8.0';
  var COMPANION_URL = 'http://127.0.0.1:8765/reply';
  var MODELS_URL = 'http://127.0.0.1:8765/models';
  var SEED_URL = 'http://127.0.0.1:8765/session/seed';
  var RESET_URL = 'http://127.0.0.1:8765/session/reset';
  var SECRET_KEY = 'waar.pairingSecret';
  var AVAILABILITY_KEY = 'waar.availability';
  var MODEL_KEY = 'waar.model';
  var EFFORT_KEY = 'waar.effort';
  var PROVIDER_KEY = 'waar.provider';
  var CONVERSATION_IDS_KEY = 'waar.conversationIds';
  var BATCH_DELAY_KEY = 'waar.batchDelaySeconds';
  var SPLIT_COUNT_KEY = 'waar.splitCount';
  var RESPOND_TO_LAST_KEY = 'waar.respondToLast';
  var DEFAULT_BATCH_DELAY = 0;
  var MAX_BATCH_DELAY = 300;
  var DEFAULT_SPLIT_COUNT = 1;
  var MAX_SPLIT_COUNT = 3;
  // Enable-time catch-up is one row at most. Its dedupe set survives Disable
  // so re-enabling the same chat cannot answer the same tail a second time.
  var MAX_CATCH_UP_IDS = 50;
  // Bounded, non-blind pause between parts; each part is re-verified after it.
  var PART_GAP_MIN_MS = 350;
  var PART_GAP_MAX_MS = 650;
  var SEND_CONFIRM_TIMEOUT_MS = 1200;
  var SEND_CONFIRM_TICK_MS = 100;
  // Exactly the opaque ID shapes accepted by the companion's /reply contract.
  var UUID_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  var BASE64URL_ID = /^[A-Za-z0-9_-]{16,128}$/;
  var MODELS_ERROR = 'Model list unavailable; using companion default.';
  var DEFAULT_AVAILABILITY = 'Şu anda çalışıyorum; en kısa sürede yanıtlayacağım.';
  var ANCHOR_SIZE = 5;
  var MAX_PROCESSED = 1000;
  // Rows skipped before their text/stamp was rendered stay re-verifiable for a
  // bounded number of later anchored scans (a half-rendered React row keeps its
  // id and anchor while its content arrives in a later commit).
  var MAX_PENDING_VERIFICATION = 128;
  var MAX_QUEUE = 20;
  var TIMEOUT_MS = 20000;
  var LOG_LIMIT = 200;
  // Synchronous transport throws are retried on a delayed timer, never in a
  // tight loop. Beyond the cap the dequeued item is dropped, not restored.
  var MAX_TRANSPORT_RETRIES = 2;
  var TRANSPORT_RETRY_DELAY_MS = 250;
  // A swallowed final click can commit its async `input` AFTER finishPending()
  // cleared pending.ownDrafts (the draft monitor deadline is 1200 ms). Exempt
  // only the texts of the generation that just ended, for a short grace window
  // starting at finishPending(), never for the whole page load.
  var OWN_TEXT_GRACE_MS = 1500;
  var MAX_RECENT_OWN_TEXTS = 32;
  // /session/seed takes the companion's inference lock. A concurrent /reply can
  // make it answer 429; retry exactly once after a short delay, never any other
  // status. The seed gate stays closed so generation cannot start on empty/stale
  // context while the retry is pending; a still-busy retry fails soft like any
  // other seed failure (queued replies still run) with a specific status.
  var SEED_BUSY_RETRY_MS = 350;
  var SEED_BUSY_STATUS = 'Context unavailable (companion busy); using current memory';
  // Activation context: at most 12 messages TOTAL across both directions.
  var MAX_SEED_MESSAGES = 12;
  var MAX_SEED_TEXT_CHARS = 1000;
  var MAX_SEED_TOTAL_CHARS = 8000;
  var SEED_STATUS = 'Context unavailable; using current memory';
  // Fixed, content-free lines for the one-shot reset control.
  var RESET_OK_STATUS = 'Session reset; memory cleared for this contact';
  var RESET_SWITCHED_STATUS = 'Session reset completed for the previous contact';
  var RESET_FAIL_STATUS = 'Session reset failed; memory unchanged';
  // Self-test affordance: one synthetic inbound row, no second person needed.
  var TEST_MESSAGE = 'Merhaba nasılsınız?';
  var TEST_TIMEOUT_MS = 25000;
  var MAX_TEST_FRESH = 8;

  var REASON_TEXT = {
    'header-not-phone-number': 'The active chat cannot be verified as a phone number or as a confirmed named contact.',
    'header-missing': 'The active conversation header is not available.',
    'contact-info-missing': 'The active header has no unique contact-info button; the named contact cannot be verified.',
    'group-chat-rejected': 'This is a group chat. Auto-reply is disabled.',
    'message-direction-unknown': 'Incoming direction could not be proven from a stamped sender and LTR bubble alignment (or an explicit message-in class). Auto-reply stays off.',
    'ambiguous-anchor-ids': 'Rendered rows have duplicate identifiers. The conversation cannot be verified safely.',
    'selected-chat-row-changed': 'The selected chat in the conversation list changed. The pending reply was cancelled.',
    'chat-list-row-missing': 'The conversation is not uniquely listed in the sidebar. Auto-reply stays off.',
    'ambiguous-chat-list-rows': 'More than one sidebar row has the same title. The contact cannot be identified safely.',
    'selected-chat-row-mismatch': 'The selected chat row does not match the active conversation title. Recipient cannot be verified.',
    'contact-name-mismatch': 'The contact-info button names a different person than the active conversation title. Recipient cannot be verified.',
    'pane-identity-missing': 'The active conversation pane cannot be identified. Auto-reply stays paused.',
    'recipient-changed-paused': 'The recipient changed while a reply was pending. Auto-reply is paused.',
    'reply-queue-full': 'The reply queue is full. Some messages were not queued; nothing was silently dropped.',
    'incoming-message-too-long': 'An incoming message exceeded the companion message limit and was not sent for a reply.',
    'availability-must-be-1-to-500-characters': 'The availability note must be between 1 and 500 characters.',
    'send-aborted': 'The send was aborted because the verified chat or composer changed. No message was sent.',
    'opaque-message-id-unverifiable': 'Opaque message IDs are only supported for an explicitly selected named contact with visible message direction.',
    'recipient-not-direct-numeric-jid': 'Visible rows are not a verified one-to-one phone-number chat (group, LID or unknown address).',
    'conflicting-recipient-rows': 'Visible messages disagree about the recipient. Recipient cannot be verified.',
    'main-pane-missing': 'The conversation pane is not available.',
    'no-rendered-rows': 'There are no visible messages to verify.',
    'unrecognized-data-id-row': 'A visible row has an unrecognised identifier. Recipient cannot be verified.',
    'paused': 'Auto-reply is disabled. Press F8 or Enable to start.',
    'availability-note-not-set': 'The availability note is not configured.',
    'batch-delay-out-of-range': 'Delay must be a whole number of seconds between 0 and 300.',
    'split-count-out-of-range': 'Parts must be a whole number between 1 and 3.',
    'pairing-secret-not-set': 'Set the companion pairing secret first.',
    'user-typing': 'You are typing or composing; the reply was cancelled.',
    'draft-in-composer': 'There is a draft in the composer; nothing was sent.',
    'send-control-not-available': 'No unique Send button appeared; the draft was cleared and nothing was sent.',
    'draft-or-attachment-present': 'A draft or attachment is already present; nothing was sent.',
    'draft-insertion-failed': 'The reply could not be typed into the verified composer; nothing was sent.',
    'draft-clearing-failed': 'An unexpected draft remains in the composer; discard it manually before retrying.',
    'send-not-confirmed': 'The Send click was not confirmed; the draft was cleared and nothing was retried.',
    'companion-unauthorized': 'The local companion rejected the pairing secret. Check the pairing secret in the controls. Response details are not shown.',
    'companion-unavailable': 'The local companion is not ready or is signed out. Check the companion app. Response details are not shown.',
    'companion-error': 'The local companion returned an error. Response details are not shown.',
    'companion-timeout': 'The local companion did not answer in time. No message was sent.',
    'companion-invalid-reply': 'The local companion returned no usable reply. Nothing was sent.',
    'fresh-row-no-text': 'New message skipped: no verified plain text.',
    'fresh-row-direction-unknown': 'New message skipped: sender direction unproven.',
    'fresh-row-not-fresh': 'New message skipped: timestamp not fresh.',
    'fresh-row-recipient-unverified': 'New message skipped: this row has no verified recipient.',
    'fresh-row-contact-renamed': 'New message skipped: contact rename or system stamp.',
    'fresh-row-forwarded': 'New message skipped: forwarded message stamp.',
    'fresh-row-group-stamp': 'New message skipped: group stamp.'
  };
  // Unknown internal codes (including structured diagnostics) must never be
  // shown verbatim in the aria-live panel. State keeps the original value.
  var UNKNOWN_REASON_TEXT = 'The request could not be completed; nothing was sent.';
  // Fixed, human-safe lines for the enable-time catch-up. No row text, sender,
  // phone number, JID or data-id is ever interpolated into these strings.
  var CATCH_UP_STATUS = {
    queued: 'Replying to the last message.',
    answered: 'Last message was already answered; nothing sent.',
    ambiguous: 'Last message could not be verified as a plain-text incoming message; nothing sent.',
    duplicate: 'Last message was already queued; nothing sent.'
  };

  // Cancel reasons are internal codes. The aria-live status shows human text
  // only; unknown codes fall back to a generic sentence, never to a raw code
  // (which could carry rendered identity details).
  var CANCEL_TEXT = {
    're-enabled': 'Auto-reply was re-enabled; the pending reply was cancelled.',
    'disabled': 'Auto-reply was disabled; the pending reply was cancelled.',
    'pairing-secret-changed': 'The pairing secret changed; the pending reply was cancelled.',
    'split-count-changed': 'The parts setting changed; the pending reply was cancelled.',
    'availability-changed': 'The availability note changed; the pending reply was cancelled.',
    'model-changed': 'The model changed; the pending reply was cancelled.',
    'effort-changed': 'The effort changed; the pending reply was cancelled.',
    'composition-start': 'You started composing; the reply was cancelled.',
    'beforeinput': 'Keyboard input cancelled the pending reply.',
    'navigation-intent': 'Navigation cancelled the pending reply.',
    'navigation-transition': 'Switching conversations cancelled the pending reply.',
    'pointer-navigation': 'Navigation cancelled the pending reply.',
    'click-navigation': 'Navigation cancelled the pending reply.',
    'history-transition': 'Navigation cancelled the pending reply.',
    'keyboard-navigation': 'Keyboard navigation cancelled the pending reply.',
    'identity-failure': 'The conversation could not be verified; the reply was cancelled.',
    'recipient-or-pane-changed': 'The conversation changed; the reply was cancelled.',
    'root-changed': 'The conversation view changed; the reply was cancelled.',
    'header-changed': 'The contact header changed; the reply was cancelled.',
    'composer-element-changed': 'The composer changed; the reply was cancelled.',
    'composer-not-verified': 'The composer could not be verified; nothing was sent.',
    'composer-not-owned': 'The composer is not part of this conversation; nothing was sent.',
    'composer-changed': 'The composer changed; nothing was sent.',
    'composer-not-empty': 'The composer was not empty; nothing was sent.',
    'send-control-changed': 'The Send control changed; nothing was sent.',
    'no-contact-selected': 'No contact is selected; nothing was sent.',
    'paused': 'Auto-reply is off; nothing was sent.',
    'draft-text-changed': 'The draft changed unexpectedly; nothing was sent.',
    'draft-clearing-failed': 'The draft could not be cleared; check the composer.',
    'draft-insertion-failed': 'The reply could not be typed into the composer; nothing was sent.'
  };

  // No native prompt() or confirm(): all controls are non-blocking panel UI.

  function gmGet(key, fallback) {
    try { return (typeof GM_getValue === 'function') ? GM_getValue(key, fallback) : fallback; }
    catch (e) { return fallback; }
  }
  function gmSet(key, value) {
    try { if (typeof GM_setValue === 'function') GM_setValue(key, value); } catch (e) { /* fail closed */ }
  }

  function validConversationId(value) {
    return typeof value === 'string' && (UUID_ID.test(value) || BASE64URL_ID.test(value));
  }
  function readConversationMap() {
    var map = Object.create(null); // identity keys are local only, never sent
    var raw = gmGet(CONVERSATION_IDS_KEY, '');
    if (!raw) return map;
    var parsed = null;
    try { parsed = JSON.parse(String(raw)); } catch (e) { return map; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return map;
    for (var key in parsed) {
      if (!Object.prototype.hasOwnProperty.call(parsed, key)) continue;
      if (!key || key.length > 256 || !validConversationId(parsed[key])) continue;
      map[key] = parsed[key];
    }
    return map;
  }
  function newConversationId() {
    var c = null;
    try {
      if (typeof crypto !== 'undefined' && crypto) c = crypto;
      else if (typeof window !== 'undefined' && window && window.crypto) c = window.crypto;
    } catch (e) { c = null; }
    if (!c) return ''; // fail closed: single-turn replies without an ID
    if (typeof c.randomUUID === 'function') {
      try {
        var uuid = String(c.randomUUID() || '');
        if (validConversationId(uuid)) return uuid;
      } catch (e) { /* try the safe fallback below */ }
    }
    if (typeof c.getRandomValues === 'function') {
      try {
        var bytes = new Uint8Array(16);
        c.getRandomValues(bytes);
        bytes[6] = (bytes[6] & 0x0f) | 0x40; // UUID v4
        bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 4122 variant
        var out = '';
        for (var i = 0; i < 16; i++) {
          if (i === 4 || i === 6 || i === 8 || i === 10) out += '-';
          out += hex(bytes[i], 2);
        }
        return out;
      } catch (e) { return ''; }
    }
    return '';
  }
  function ensureConversationId(identityKey) {
    if (typeof identityKey !== 'string' || !identityKey || identityKey.length > 256) return '';
    try {
      var map = readConversationMap();
      if (map[identityKey]) return map[identityKey];
      var id = newConversationId();
      if (!validConversationId(id)) return '';
      map[identityKey] = id;
      gmSet(CONVERSATION_IDS_KEY, JSON.stringify(map));
      return id;
    } catch (e) { return ''; }
  }

  // The note has no editor in this build: reuse a stored note (1-500 chars) or
  // persist one sensible default. It is sent once per request in the payload.
  function resolveAvailability() {
    var stored = String(gmGet(AVAILABILITY_KEY, '') || '').trim();
    if (stored && stored.length <= 500) return stored;
    var note = DEFAULT_AVAILABILITY;
    gmSet(AVAILABILITY_KEY, note);
    return note;
  }
  // Whole seconds only; corrupt GM values fall back to immediate sending.
  function readBatchDelay() {
    var value = Number(gmGet(BATCH_DELAY_KEY, DEFAULT_BATCH_DELAY));
    if (!Number.isInteger(value) || value < 0 || value > MAX_BATCH_DELAY) return DEFAULT_BATCH_DELAY;
    return value;
  }
  // Whole parts only; corrupt GM values fall back to a single message.
  function readSplitCount() {
    var value = Number(gmGet(SPLIT_COUNT_KEY, DEFAULT_SPLIT_COUNT));
    if (!Number.isInteger(value) || value < 1 || value > MAX_SPLIT_COUNT) return DEFAULT_SPLIT_COUNT;
    return value;
  }
  // Boolean GM value; anything other than a stored true means OFF (fail closed).
  function readRespondToLast() {
    var value = gmGet(RESPOND_TO_LAST_KEY, false);
    return value === true || value === 'true' || value === 1 || value === '1';
  }
  function reasonText(code) {
    if (!code) return '';
    // A few legacy values carry a human suffix after an em dash; map the code
    // itself, never the raw string (which could contain identity details).
    var base = String(code).split(' — ')[0];
    return REASON_TEXT[base] || UNKNOWN_REASON_TEXT;
  }
  function cancelText(code) {
    if (!code) return '';
    if (CANCEL_TEXT[code]) return CANCEL_TEXT[code];
    if (REASON_TEXT[code]) return REASON_TEXT[code];
    return 'The pending reply was cancelled; nothing was sent.';
  }
  function makeBeforeInput(inputType, data) {
    var init = { bubbles: true, cancelable: true, inputType: inputType, data: data };
    var event = null;
    try {
      event = (typeof InputEvent === 'function')
        ? new InputEvent('beforeinput', init)
        : new Event('beforeinput', init);
    } catch (e) { return null; }
    if (!event) return null;
    if (event.inputType !== inputType) {
      try { Object.defineProperty(event, 'inputType', { value: inputType }); } catch (e) { return null; }
    }
    return event;
  }

  var state = {
    paused: true,
    selectedJid: null,
    selectedDigits: '',
    selectedName: '',
    selectedKey: '',
    selectedRowKey: '',
    selectedPaneKey: '',
    // Local-only binding captured from the selected chat row at Enable. It
    // distinguishes same-name chats without putting name/JID/phone on the wire.
    chatBinding: '',
    identityMode: '',
    identitySuspended: false, // a transient verification failure may recover
    hardSwitch: false, // a real chat switch never auto-resumes
    availability: resolveAvailability(),
    model: String(gmGet(MODEL_KEY, '') || ''),
    effort: String(gmGet(EFFORT_KEY, '') || ''),
    provider: String(gmGet(PROVIDER_KEY, '') || ''),
    conversationId: '', // opaque, local-only binding; never rendered or sent raw
    batchDelaySeconds: readBatchDelay(),
    splitCount: readSplitCount(),
    respondToLast: readRespondToLast(),
    // Rendered data-ids already answered by the enable-time catch-up. Kept
    // across Disable so re-enabling the SAME contact cannot repeat a tail row.
    // lastCatchUpKey remembers which identity those ids belong to, because
    // Disable blanks selectedKey before a different contact can be enabled.
    catchUpIds: new Set(),
    lastCatchUpKey: '',
    catchUpStatus: '',
    // One bounded seed attempt per activation. A failure is reported once and
    // never retried by a later scan, message or generation.
    contextStatus: '',
    // Opaque ids seeded SUCCESSFULLY in THIS page load. /session/seed REPLACES
    // the companion history, so a later Enable of the same chat must never
    // replay the rendered tail over replies learned since the first seed.
    // Failed/aborted/timeout seeds are NOT recorded: re-Enable may retry them.
    seededConversations: new Set(),
    seedPending: false,
    seedToken: 0,
    seedRequest: null,
    seedTimer: null,
    // One-shot reset: at most one POST in flight; a stale response is ignored.
    // It never cancels generation, only clears this contact's local dedupe state.
    resetToken: 0,
    resetRequest: null,
    resetTimer: null,
    batchCounter: 0, // separate from generation `epoch`: a window never strands a reply
    batch: null, // {token, conversationId, texts, timer}: one fixed window
    modelMeta: {},
    modelsUnavailable: false,
    modelsError: '',
    modelsRequest: null,
    subPanelOpen: false,
    settingsOpen: false,
    logOpen: false,
    logEntries: [],
    minimized: false,
    baselineAt: 0,
    baselineIds: [],
    anchor: [],
    processed: new Set(),
    pendingVerification: new Set(), // skipped row ids re-checked on later anchored scans
    observedIds: new Set(),
    seedExcludeId: '',
    gapSeen: new Set(),
    queue: [],
    queueOverflow: false,
    transportFailures: 0, // consecutive synchronous /reply transport throws
    recentOwnTexts: new Map(), // text -> grace expiry, seeded only by finishPending
    epoch: 0, // generation/send cancellation only (never reused by batch windows)
    pending: null,
    sendWaitDeadline: 0,
    sendConfirmDeadline: 0,
    sendConfirmTimer: null,
    // Single bounded owner of a swallowed FINAL Send draft. finishPending()
    // clears state.pending before the post-send monitor resolves, so this slot
    // keeps the exact text + editable reachable by cancelPending()/stopTimer()
    // until the click is confirmed, the deadline fires, or a cancel lands.
    postSendDraft: null, // { token, editable, text, timer } — one at a time
    userTyping: false,
    composing: false,
    programmaticInsert: false,
    capturedRoot: null,
    capturedHeader: null,
    capturedComposer: null,
    capturedHeaderAttrs: '',
    capturedRowKey: '',
    lastError: '',
    lastCancelReason: '',
    lastBlocked: '',
    // Only synthetic self-test row IDs ever enter this set. Real rows are
    // never added, so the freshness bypass cannot make old history eligible.
    testFreshIds: new Set(),
    testRowId: '',
    testRowNode: null,
    testTimer: null,
    testStatus: ''
  };

  var els = {};
  var lastViewJson = '';

  // -------------------------------------------------------------------------
  // Browser DOM adapter
  // -------------------------------------------------------------------------

  function findRoot() {
    if (typeof document === 'undefined' || !document.querySelectorAll) return null;
    var nodes = document.querySelectorAll('div#main'); // ignores a conflicting SVG id="main"
    var found = [];
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i];
      var tag = node.tag || (typeof node.tagName === 'string' ? node.tagName.toLowerCase() : '');
      if (tag === 'div' && isVisible(node)) found.push(node);
    }
    return found.length === 1 ? found[0] : null; // duplicates fail closed
  }
  function findHeader() {
    if (typeof document === 'undefined' || !document.querySelectorAll) return null;
    var root = findRoot();
    if (!root) return null;
    var found = [];
    var candidates = root.querySelectorAll('[data-testid="conversation-header"]');
    if (!candidates.length) candidates = root.querySelectorAll('header');
    for (var i = 0; i < candidates.length; i++) {
      if (isVisible(candidates[i])) found.push(candidates[i]);
    }
    return found.length === 1 ? found[0] : null; // duplicate headers fail closed
  }
  function findComposer() {
    var root = findRoot();
    if (!root || !root.querySelector) return null;
    return root.querySelector('[data-testid="conversation-composer"][contenteditable="true"]') ||
      root.querySelector('footer [contenteditable="true"]') ||
      root.querySelector('[contenteditable="true"][role="textbox"]') ||
      root.querySelector('[contenteditable="true"]');
  }
  function isVisible(el) {
    if (!el) return false;
    if (el.closest && el.closest('[role="dialog"], [data-testid*="modal"], [aria-hidden="true"]')) return false;
    if (typeof el.getClientRects === 'function') return el.getClientRects().length > 0;
    if ('offsetParent' in el) return el.offsetParent !== null;
    return true;
  }
  function findFooterComposer() {
    var root = findRoot();
    if (!root || !root.querySelectorAll) return null;
    var nodes = root.querySelectorAll('footer [contenteditable="true"]');
    if (!nodes.length) nodes = root.querySelectorAll('[data-testid="conversation-footer"] [contenteditable="true"]');
    var found = [];
    for (var i = 0; i < nodes.length; i++) {
      if (isVisible(nodes[i]) && root.contains(nodes[i])) found.push(nodes[i]);
    }
    return found.length === 1 ? found[0] : null; // duplicated composer -> null
  }
  function findFooterSendControl() {
    var root = findRoot();
    var composer = findFooterComposer();
    if (!root || !composer) return null;
    var footer = composer.closest('footer') || composer.closest('[data-testid="conversation-footer"]') ||
      composer.parentElement;
    if (!footer || !root.contains(footer)) return null;
    var candidates = [];
    var icons = footer.querySelectorAll('[data-icon="send"]');
    var filled = footer.querySelectorAll('[data-icon="wds-ic-send-filled"]');
    var labelled = footer.querySelectorAll('[aria-label="Send"]');
    var turkish = footer.querySelectorAll('[aria-label="Gönder"]');
    var groups = [icons, filled, labelled, turkish];
    for (var g = 0; g < groups.length; g++) {
      for (var i = 0; i < groups[g].length; i++) {
        var node = groups[g][i];
        var control = node.closest('button') || node.closest('[role="button"]') || node;
        if (control && footer.contains(control) && isVisible(control) && candidates.indexOf(control) === -1) {
          candidates.push(control);
        }
      }
    }
    return candidates.length === 1 ? candidates[0] : null;
  }
  // Emoji-only bodies are real messages. WhatsApp renders them either as
  // direct text inside span.selectable-text (no nested span) or as inline
  // <img alt="emoji"> glyphs in that same selectable container. Read only from
  // a selectable text container: a bare row image or caption is never promoted
  // into message text, and no row-level textContent fallback is used.
  function selectableText(selectable) {
    if (!selectable) return '';
    var inner = selectable.querySelector('span');
    var nested = inner ? String(inner.textContent || '') : '';
    if (nested.trim()) return nested;
    var own = String(selectable.textContent || '');
    if (own.trim()) return own;
    var images = selectable.querySelectorAll('img[alt]');
    var glyphs = [];
    for (var i = 0; i < images.length; i++) {
      var alt = String(images[i].getAttribute('alt') || '');
      if (alt.trim()) glyphs.push(alt);
    }
    return glyphs.join('');
  }
  function plainTextBody(el) {
    // Only a stamped .copyable-text[data-pre-plain-text] container (or the
    // existing direct selectable.copyable fallback) may supply message text.
    var containers = el.querySelectorAll('.copyable-text[data-pre-plain-text]');
    for (var i = 0; i < containers.length; i++) {
      var text = selectableText(containers[i].querySelector('span.selectable-text'));
      if (text.trim()) {
        return { text: text, pre: containers[i].getAttribute('data-pre-plain-text') || '' };
      }
    }
    var direct = el.querySelector('.selectable-text.copyable-text');
    if (direct) {
      return { text: selectableText(direct), pre: el.getAttribute('data-pre-plain-text') || '' };
    }
    return { text: '', pre: '' }; // no textContent fallback
  }
  function renderedRows() {
    var root = findRoot();
    if (!root || !root.querySelectorAll) return [];
    var nodes = root.querySelectorAll('[data-id]');
    var out = [];
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      var dataId = el.getAttribute('data-id') || '';
      var testId = el.getAttribute('data-testid') || '';
      var convMatch = /^conv-msg-(.+)$/.exec(testId);
      var m = /^(true|false)_([^_]+)_(.+)$/.exec(dataId);
      var fromMe = m ? m[1] === 'true' : false;
      var jid = m ? m[2] : '';
      var className = typeof el.className === 'string' ? el.className : '';
      var isIn = /\bmessage-in\b/.test(className);
      var isOut = /\bmessage-out\b/.test(className);
      var directionKnown = isIn || isOut;
      var body = plainTextBody(el);
      var timeEl = el.querySelector('time[datetime]');
      out.push({
        id: dataId || ('unparsed-row-' + i),
        dataId: dataId,
        stableTestId: convMatch ? convMatch[1] : '',
        testIdMismatch: !!convMatch && convMatch[1] !== dataId,
        jid: jid,
        fromMe: fromMe,
        hasText: !!body.text.trim(),
        directionClass: className,
        directionKnown: directionKnown,
        geometry: rowGeometry(el),
        senderLabel: senderFromPrePlain(body.pre || el.getAttribute('data-pre-plain-text')),
        incoming: isIn && !isOut && (!m || !fromMe),
        text: body.text,
        timeISO: timeEl ? (timeEl.getAttribute('datetime') || '') : '',
        prePlain: body.pre || el.getAttribute('data-pre-plain-text') || '',
        element: el
      });
    }
    return out;
  }
  function findHeaderEvidence() {
    var header = api.dom.getHeaderElement();
    if (!header || !header.getAttribute) return null;

    // Exact live DOM path: categorical marker only. The name comes from the
    // independent rendered header title, never from a parsed/joined ARIA label.
    var exact = header.querySelectorAll
      ? header.querySelectorAll('button[data-testid="conversation-info-header-button"]') : [];
    if (exact.length > 1) return null;
    if (exact.length === 1) {
      var button = exact[0];
      var values = [button.getAttribute('aria-label'), button.getAttribute('title')]
        .filter(function (value) { return !!value; });
      if (!values.length) return null;
      for (var v = 0; v < values.length; v++) {
        if (isGroupMarker(values[v])) return null;
        if (!isContactMarker(values[v])) return null; // stale/conflicting alt label
      }
      return { label: values[0], name: normalizeName(api.dom.getHeaderTitle()), exact: true };
    }

    // Legacy fallback for builds without the exact testid.
    var pattern = MARKER_ONLY;
    var found = [];

    function consider(node) {
      var label = node.getAttribute('aria-label') || '';
      var title = node.getAttribute('title') || '';
      var labelled = '';
      var labelledBy = node.getAttribute('aria-labelledby');
      if (labelledBy && typeof document !== 'undefined') {
        var ids = labelledBy.split(/\s+/);
        for (var j = 0; j < ids.length; j++) {
          var referenced = document.getElementById ? document.getElementById(ids[j]) : null;
          if (!referenced && document.querySelectorAll) {
            var matches = document.querySelectorAll('[id="' + ids[j] + '"]');
            referenced = matches.length === 1 ? matches[0] : null;
          }
          if (referenced) {
            labelled += ' ' + String(referenced.getAttribute('title') ||
              referenced.textContent || '').trim();
          }
        }
        labelled = labelled.trim();
      }
      var combined = [label, labelled, title].filter(Boolean).join(' | ');
      if (!pattern.test(combined)) return;
      var name = '';
      var sources = [title, labelled, label]; // anchored full strings first
      for (var i = 0; i < sources.length; i++) {
        var candidateName = anchoredName(sources[i]);
        if (candidateName) { name = candidateName; break; }
      }
      if (!name && labelled && !MARKER_ONLY.test(labelled)) name = normalizeName(labelled);
      if (!name && combined.indexOf('|') === -1 && node.querySelectorAll) {
        var dirNodes = node.querySelectorAll('[dir="auto"][title]');
        if (!dirNodes.length) dirNodes = node.querySelectorAll('[dir="auto"]');
        for (var d = 0; d < dirNodes.length; d++) {
          var dirTitle = dirNodes[d].getAttribute('title') || (dirNodes[d].textContent || '').trim();
          if (dirTitle && !MARKER_ONLY.test(dirTitle)) { name = normalizeName(dirTitle); break; }
        }
      }
      found.push({ label: combined, name: name });
    }

    consider(header); // active header itself: UIA name may live here
    if (header.querySelectorAll) {
      var selectors = [
        'button[data-testid="conversation-info-header-button"]',
        'button[aria-labelledby]',
        'button[title]',
        'button[aria-label]',
        '[dir="auto"][title]'
      ];
      var nodes = [];
      for (var s = 0; s < selectors.length; s++) {
        var foundNodes = header.querySelectorAll(selectors[s]);
        for (var f = 0; f < foundNodes.length; f++) {
          if (nodes.indexOf(foundNodes[f]) === -1) nodes.push(foundNodes[f]);
        }
      }
      for (var n = 0; n < nodes.length; n++) consider(nodes[n]);
    }
    var named = [];
    for (var n0 = 0; n0 < found.length; n0++) if (found[n0].name) named.push(found[n0]);
    var candidates = named.length ? named : found; // marker-only hints never override a name
    var unique = [];
    for (var k = 0; k < candidates.length; k++) {
      var duplicate = false;
      for (var u = 0; u < unique.length; u++) {
        if (unique[u].label === candidates[k].label) { duplicate = true; break; }
      }
      if (!duplicate) unique.push(candidates[k]);
    }
    return unique.length === 1 ? unique[0] : null; // ambiguous -> fail closed
  }
  // A group marker is authoritative even when the rows carry opaque/bare IDs:
  // no row-level JID inspection is needed to reject a group conversation.
  function headerGroupMarker() {
    var header = api.dom.getHeaderElement();
    if (!header || !header.querySelectorAll) return false;
    var values = [];
    var exact = header.querySelectorAll('button[data-testid="conversation-info-header-button"]');
    if (exact.length === 1) {
      values.push(exact[0].getAttribute('aria-label'), exact[0].getAttribute('title'));
    } else {
      var nodes = header.querySelectorAll('[aria-label], [title]');
      for (var i = 0; i < nodes.length; i++) {
        if (!isVisible(nodes[i])) continue;
        values.push(nodes[i].getAttribute('aria-label'), nodes[i].getAttribute('title'));
      }
    }
    for (var v = 0; v < values.length; v++) {
      if (isGroupMarker(values[v])) return true;
    }
    return false;
  }
  function selectedChatRowNode() {
    if (typeof document === 'undefined' || !document.querySelectorAll) return null;
    // Never fall back to every aria-selected node on the page: other listboxes
    // create false ambiguity. Only the chat-list scopes are authoritative.
    var groups = [
      document.querySelectorAll('#pane-side [aria-selected="true"]'),
      document.querySelectorAll('[data-testid="chat-list"] [aria-selected="true"]')
    ];
    var found = [];
    for (var g = 0; g < groups.length; g++) {
      for (var i = 0; i < groups[g].length; i++) {
        // Presence/uniqueness, not viewport visibility: the selected row can be
        // collapsed or offscreen in the user's layout but still be the selection.
        var node = groups[g][i];
        if (node && found.indexOf(node) === -1) found.push(node);
      }
    }
    if (found.length <= 1) return found.length === 1 ? found[0] : null;
    // Several selected rows can be rendered during virtualization. Normalize
    // to the one exact-title row; anything else fails closed.
    var expected = normalizeName(api.dom.getHeaderTitle && api.dom.getHeaderTitle());
    if (expected) {
      var exact = [];
      for (var n = 0; n < found.length; n++) {
        if (nodeHasExactTitle(found[n], expected) && exact.indexOf(found[n]) === -1) {
          exact.push(found[n]);
        }
      }
      if (exact.length === 1) return exact[0];
    }
    return null;
  }
  function nodeHasExactTitle(node, expected) {
    if (!node || !node.querySelectorAll) return false;
    var titles = node.querySelectorAll('[title]');
    for (var i = 0; i < titles.length; i++) {
      if (normalizeName(titles[i].getAttribute('title')) === expected) return true;
    }
    return false;
  }
  // Several [title] nodes can resolve to different ancestors inside ONE chat
  // row (nested role=row nodes, preview spans). Normalize all of them to the
  // outermost chat-row anchor inside the list so one row stays one row.
  function chatRowAnchor(node, list) {
    var anchor = null;
    var current = node;
    while (current && current !== list) {
      var testId = current.getAttribute ? String(current.getAttribute('data-testid') || '') : '';
      if (/chat-row|chat-list-item/i.test(testId)) return current;
      var role = current.getAttribute ? String(current.getAttribute('role') || '') : '';
      var selected = current.getAttribute ? String(current.getAttribute('aria-selected') || '') : '';
      if (role === 'row' || selected === 'true') anchor = current; // outermost wins
      current = current.parentElement || current.parentNode;
    }
    return anchor;
  }
  function stableChatRowKey(node) {
    if (!node || !node.getAttribute) return '';
    var role = String(node.getAttribute('role') || '');
    var testId = String(node.getAttribute('data-testid') || '');
    if (role === 'row' && testId) return testId;
    if (/chat-row|chat-list-item/i.test(testId)) return testId;
    return '';
  }
  function selectedChatRowKey() {
    var node = selectedChatRowNode();
    if (!node) return '';
    var row = (typeof node.closest === 'function' && node.closest('[role="row"][data-testid]')) || null;
    return stableChatRowKey(row); // no stable id -> fail closed, never use textContent
  }
  function selectedChatRowTitles() {
    var node = selectedChatRowNode();
    if (!node || !node.querySelectorAll) return [];
    var titles = node.querySelectorAll('[title]');
    var values = [];
    for (var i = 0; i < titles.length; i++) {
      var value = normalizeName(titles[i].getAttribute('title'));
      if (value && values.indexOf(value) === -1) values.push(value);
    }
    return values;
  }
  function selectedChatRowTitle() {
    var node = selectedChatRowNode();
    if (!node || !node.querySelectorAll) return '';
    var expected = normalizeName(api.dom.getHeaderTitle());
    if (!expected) return '';
    var titles = node.querySelectorAll('[title]');
    var matches = [];
    for (var t = 0; t < titles.length; t++) {
      var value = normalizeName(titles[t].getAttribute('title'));
      if (value === expected && matches.indexOf(value) === -1) matches.push(value);
    }
    return matches.length === 1 ? matches[0] : ''; // one exact match; other [title] values may change
  }
  // Sidebar binding by exact title, not by list position. Reordering rows on a
  // new message keeps the same title; zero or several exact rows fail closed.
  function sidebarTitleProblem() {
    if (typeof document === 'undefined' || !document.querySelectorAll) return 'chat-list-row-missing';
    var title = normalizeName(api.dom.getHeaderTitle());
    if (!title) return 'header-missing';
    var lists = document.querySelectorAll('#pane-side');
    if (!lists.length) lists = document.querySelectorAll('[data-testid="chat-list"]');
    var list = null;
    for (var i = 0; i < lists.length; i++) {
      if (lists.length === 1 || isVisible(lists[i])) { list = lists[i]; break; }
    }
    if (!list || !list.querySelectorAll) return 'chat-list-row-missing';
    var titled = list.querySelectorAll('[title]');
    var rows = [];
    for (var t = 0; t < titled.length; t++) {
      if (normalizeName(titled[t].getAttribute('title')) !== title) continue;
      var anchor = chatRowAnchor(titled[t], list) || titled[t];
      if (rows.indexOf(anchor) === -1) rows.push(anchor);
    }
    if (!rows.length) return 'chat-list-row-missing';
    if (rows.length !== 1) {
      // Same-name contacts are legal: disambiguate by the selected row's
      // stable conversation identity, never by name or list position.
      var selectedKey = api.dom.getSelectedChatRowKey ? String(api.dom.getSelectedChatRowKey() || '') : '';
      if (selectedKey) {
        var bound = 0;
        for (var b = 0; b < rows.length; b++) {
          if (stableChatRowKey(rows[b]) === selectedKey) bound++;
        }
        var boundAtEnable = !state.capturedRowKey || state.capturedRowKey === selectedKey;
        if (bound === 1 && boundAtEnable) return '';
      }
      return 'ambiguous-chat-list-rows';
    }
    return '';
  }
  function headerAttrs() {
    var header = api.dom.getHeaderElement();
    if (!header || !header.getAttribute) return '';
    return [
      header.getAttribute('title'),
      header.getAttribute('data-testid'),
      header.getAttribute('aria-label'),
      api.dom.getHeaderInfoLabel()
    ].join('|');
  }

  var browserDom = {
    getHeaderTitle: function () {
      var header = findHeader();
      if (!header) return '';
      // Live UI: the visible rendered name is in [dir=auto]. A span[title] in
      // the header can be hidden/stale, so it must not win.
      if (header.querySelectorAll) {
        var dirNodes = header.querySelectorAll('[dir="auto"]');
        for (var i = 0; i < dirNodes.length; i++) {
          if (!isVisible(dirNodes[i])) continue;
          var value = (dirNodes[i].textContent || dirNodes[i].getAttribute('title') || '').trim();
          if (value && !MARKER_ONLY.test(value)) return normalizeName(value);
        }
      }
      var titleEl = header.querySelector('[data-testid="conversation-header-title"]') ||
        header.querySelector('.chat-title') ||
        header.querySelector('span[title]');
      if (titleEl && isVisible(titleEl)) {
        var text = (titleEl.textContent || titleEl.getAttribute('title') || '').trim();
        if (text && !MARKER_ONLY.test(text)) return normalizeName(text);
      }
      return normalizeName(header.textContent || '');
    },
    getHeaderElement: findHeader,
    getHeaderInfoLabel: function () {
      var evidence = findHeaderEvidence();
      return evidence ? evidence.label : '';
    },
    getHeaderGroupMarker: headerGroupMarker,
    getHeaderContactName: function () {
      var evidence = findHeaderEvidence();
      return evidence ? evidence.name : '';
    },
    getSelectedChatRowKey: selectedChatRowKey,
    getSelectedChatRowTitle: selectedChatRowTitle,
    getSelectedChatRowTitles: selectedChatRowTitles,
    getSidebarTitleProblem: sidebarTitleProblem,
    getMainRoot: findRoot,
    getPaneKey: function () {
      var root = findRoot();
      // Stable chat identity only: header title + root testid. A chat-list
      // position (list-item-N) is never part of the key: WhatsApp reorders
      // the sidebar when a new message arrives, which is not a chat switch.
      return String(api.dom.getHeaderTitle() || '') + '|' +
        ((root && root.getAttribute && root.getAttribute('data-testid')) || '');
    },
    getRenderedRows: renderedRows,
    getComposer: findComposer,
    getFooterComposer: findFooterComposer,
    getFooterSendControl: findFooterSendControl,
    getElementText: function (el) { return el ? String(el.textContent || '') : ''; },
    focusElement: function (el) { if (el && el.focus) el.focus(); },
    setElementText: function (el, text) {
      if (!el) return false;
      if (el.focus) el.focus();
      if (!document.activeElement || !api.dom.isSameNode(document.activeElement, el)) return false;
      var value = String(text);
      try {
        var range = document.createRange();
        if (range.selectNodeContents) range.selectNodeContents(el);
        if (range.collapse) range.collapse(false);
        var selection = (window.getSelection && window.getSelection()) || null;
        if (selection && selection.removeAllRanges) {
          selection.removeAllRanges();
          selection.addRange(range);
        }
      } catch (e) { /* selection is best effort; the event still targets the exact editable */ }
      var event = makeBeforeInput('insertText', value);
      if (!event) return false;
      try { el.dispatchEvent(event); }
      catch (e) { return false; } // could not dispatch to the exact editable
      // Lexical ACCEPTS the insertion by calling preventDefault() and commits
      // the text asynchronously in the React cycle. Never treat that as a
      // failure: waitForDraftText verifies the exact text before any Send.
      // Only a missing/failed dispatch is a false return here.
      return true;
    },
    clickElement: function (el) { if (el && el.click) el.click(); },
    watchFooter: function (callback) {
      var root = findRoot();
      var composer = findFooterComposer();
      if (!root || !composer || typeof MutationObserver !== 'function') return function () {};
      var footer = composer.closest('footer') || composer.closest('[data-testid="conversation-footer"]') || root;
      var observer = new MutationObserver(function () {
        if (footer && footer.closest && footer.closest('[data-waar-ui]')) return;
        callback();
      });
      observer.observe(footer, { childList: true, subtree: true, attributes: true });
      return function () { observer.disconnect(); };
    },
    isSameNode: function (a, b) {
      if (!a || !b) return a === b;
      return typeof a.isSameNode === 'function' ? a.isSameNode(b) : a === b;
    },
    isComposerOwnedByPane: function () {
      var root = findRoot(); var composer = findFooterComposer();
      return !!(root && composer && root.contains(composer));
    },
    getComposerText: function () {
      var composer = findFooterComposer();
      return composer ? String(composer.textContent || '').trim() : '';
    },
    renderStatus: function (view) {
      if (!els.status) return;
      var lines = [
        (view.paused ? 'AI: OFF' : 'AI: ON') + ' (v' + BUILD + ')',
        view.recipient
          ? 'To: ' + (view.name ? view.name + ' (1:1)' : '+' + view.recipient)
          : 'To: none',
        'Pairing: ' + (view.pairingSet ? 'ready' : 'not set'),
        'Note: ' + (view.availability ? view.availability.slice(0, 72) : 'not set'),
        view.model
          ? 'Model: ' + view.model + (view.provider ? ' @' + view.provider : '') +
            (view.effort ? ' / ' + view.effort : ' / Default')
          : 'Model: companion default'
      ];
      if (view.modelUnavailable) lines.push(MODELS_ERROR);
      if (view.blocked) lines.push('Waiting: ' + view.blocked);
      if (view.error) lines.push('Stopped: ' + view.error);
      if (view.cancelReason) lines.push('Cancelled: ' + view.cancelReason);
      if (view.testStatus) lines.push(view.testStatus); // self-test result, verbatim and concise
      if (view.catchUpStatus) lines.push(view.catchUpStatus); // fixed, human-safe line
      if (view.contextStatus) lines.push(view.contextStatus); // fixed, human-safe line
      els.status.textContent = lines.join('\n'); // untrusted text is never parsed as HTML
      els.status.style.whiteSpace = 'pre-line';
    }
  };

  // -------------------------------------------------------------------------
  // Identity / freshness helpers (fail closed)
  // -------------------------------------------------------------------------

  function normalizePhoneHeader(value) {
    var s = String(value == null ? '' : value).trim();
    if (!s) return null;
    var digits = s.replace(/[\s+()\-.\u00a0]/g, '');
    if (!/^\d+$/.test(digits)) return null;
    if (digits.length < 7 || digits.length > 15) return null;
    return digits;
  }
  function canonicalDirectJid(jid) {
    var m = /^(\d{7,15})@c\.us$/.exec(String(jid || ''));
    return m ? m[1] : null;
  }
  function failed(reason) { return { ok: false, reason: reason }; }

  // A row that is not an eligible text candidate (no plain-text body) or whose
  // direction cannot be proven is skipped for this snapshot only. Never record
  // its ID: WhatsApp re-renders rows, and a row seen half-built must still be
  // able to become a valid incoming message on the next scan.
  function markUnverifiable(row) {
    row.hasText = false;
    row.directionKnown = false;
  }

  function documentIsLtr() {
    return !document.documentElement || !document.documentElement.dir ||
      String(document.documentElement.dir).toLowerCase() !== 'rtl';
  }
  function senderFromPrePlain(pre) {
    var end = String(pre || '').indexOf(']');
    if (end < 0) return '';
    return String(pre).slice(end + 1).replace(/\s*:\s*$/, '').replace(/\s+/g, ' ').trim();
  }
  function rowGeometry(el) {
    var root = api.dom.getMainRoot();
    if (!el || !el.getBoundingClientRect || !root || !root.getBoundingClientRect) return '';
    var container = el.querySelector('[data-testid="msg-container"]');
    if (!container && el.getAttribute && el.getAttribute('data-testid') === 'msg-container') container = el;
    if (!container || !container.getBoundingClientRect) return '';
    var rect = container.getBoundingClientRect();
    var lane = el.getBoundingClientRect && el.getBoundingClientRect();
    if (!lane || !lane.width) lane = root.getBoundingClientRect(); // full-width lane fallback
    if (!rect.width || !lane.width) return '';
    var leftOffset = (rect.left - lane.left) / lane.width;
    var rightOffset = (lane.right - rect.right) / lane.width;
    if (leftOffset >= 0 && leftOffset < 0.30 && rightOffset > 0.40) return 'left';
    if (rightOffset >= 0 && rightOffset < 0.30 && leftOffset > 0.40) return 'right';
    return ''; // centered/ambiguous -> never infer direction
  }
  // Stamp is the primary direction evidence in the live UI: the rendered
  // pre-plain-text sender is exact (incoming == selected title, outgoing ==
  // any other stamp such as the user's own name). Bubble geometry is only
  // corroboration and is never required, because short outgoing bubbles can
  // also start far left. WhatsApp/React can inject zero-width and bidi format
  // marks and vary casing, so comparison ignores those while still requiring
  // an exact whole-name match.
  var FORMAT_MARKS = /[\u00AD\u061C\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;
  function stampKey(value) {
    return String(value == null ? '' : value).replace(FORMAT_MARKS, '')
      .replace(/\s+/g, ' ').trim().toLowerCase();
  }
  function hex(value, width) {
    var s = value.toString(16);
    while (s.length < width) s = '0' + s;
    return s;
  }
  // Diagnostics show the raw observed value with invisible characters escaped,
  // so a probe can see exactly why a stamp did not match.
  function diagnosticLabel(value) {
    var s = String(value == null ? '' : value)
      .replace(/[\u0000-\u001F\u007F-\u009F]/g, function (c) { return '\\x' + hex(c.charCodeAt(0), 2); })
      .replace(FORMAT_MARKS, function (c) { return '\\u' + hex(c.charCodeAt(0), 4); })
      .replace(/[ \t]+/g, ' ').trim();
    if (s.length > 48) s = s.slice(0, 48) + '…';
    return s || '(empty)';
  }
  function stampDirection(row, expectedName) {
    var sender = stampKey(row.senderLabel);
    var expected = stampKey(expectedName);
    if (!sender || !expected) return { known: false };
    // The exact selected-contact stamp decides incoming FIRST. A contact may
    // legitimately be named "Sen", "Ali Sen" or "You Ali"; the self-marker test
    // belongs only to a stamp that is NOT the contact's own name. Applying it to
    // the incoming stamp skipped every one of those messages.
    if (sender === expected) return { known: true, incoming: true, source: 'stamp' };
    if (/(^|\s)(you|sen)(\s|$)/.test(sender)) return { known: false }; // outgoing self marker
    return { known: true, incoming: false, source: 'stamp-other' };
  }
  // System stamps are not a person speaking. They must never be silently
  // classified as an outgoing message: report a human skip reason instead.
  var STAMP_RENAME = /\b(?:kişi bilgisi|contact info|contact information|renamed|changed the (?:subject|name)|adı değiş|isim değiş|ismini değiş)\b/i;
  var STAMP_FORWARD = /^(?:forwarded|fwd|iletil(?:en|miş))\b/i;
  var STAMP_GROUP = /^(?:grup bilgisi|group info|group information)\b/i;
  function stampCategory(row) {
    var sender = String((row && row.senderLabel) || '');
    if (STAMP_FORWARD.test(sender)) return 'fresh-row-forwarded';
    if (STAMP_GROUP.test(sender)) return 'fresh-row-group-stamp';
    if (STAMP_RENAME.test(sender)) return 'fresh-row-contact-renamed';
    return '';
  }
  // The live Turkish stamp grammar is corroboration in its own right; other
  // stamp formats need LTR plus a left bubble when no message-in class exists.
  function isLiveTurkishStamp(row) {
    return /^\[\d{1,2}:\d{2}(?:\s*(?:AM|PM))?,\s*\d{1,2}\.\d{1,2}\.\d{4}\]\s/
      .test(String((row && row.prePlain) || ''));
  }
  function rowDirection(row, expectedName) {
    var className = String(row.directionClass || '');
    var isIn = /\bmessage-in\b/.test(className);
    var isOut = /\bmessage-out\b/.test(className);
    if (isIn && !isOut) return { known: true, incoming: true, source: 'class' };
    if (isOut && !isIn) return { known: true, incoming: false, source: 'class' };
    var stamped = stampDirection(row, expectedName);
    if (stamped.known) {
      if (stamped.incoming) {
        // Geometry is not decoration when there is no explicit class: an RTL
        // document cannot use lane alignment as evidence. rowGeometry()
        // returns '' for a centered/ambiguous bubble, so an EMPTY geometry is
        // never corroboration, even with a matching stamp. A clear left lane
        // is enough; the pre-existing live-Turkish right-lane case is kept.
        if (!documentIsLtr()) return { known: false };
        if (row.geometry === 'left' ||
            (row.geometry === 'right' && isLiveTurkishStamp(row))) return stamped;
        return { known: false };
      }
      return stamped; // a non-matching stamp only says "not the selected contact"
    }
    // Fixture/adapter rows may declare direction explicitly without a stamp.
    if (!row.senderLabel && !row.geometry) {
      if (row.directionKnown === false) return { known: false };
      return typeof row.incoming === 'boolean'
        ? { known: true, incoming: row.incoming, source: 'adapter' }
        : { known: false };
    }
    return { known: false };
  }

  function normalizeName(value) {
    return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  }
  var MARKER_ONLY = /^(?:Kişi bilgisi|Contact info|Contact information|Grup bilgisi|Group info|Group information)\b/i;
  function isContactMarker(value) {
    var normalized = normalizeName(value).toLowerCase();
    return normalized === 'kişi bilgisi' || normalized === 'contact info' || normalized === 'contact information';
  }
  function isGroupMarker(value) {
    var normalized = normalizeName(value).toLowerCase();
    return normalized === 'grup bilgisi' || normalized === 'group info' || normalized === 'group information';
  }
  function anchoredName(source) {
    if (String(source || '').indexOf('|') !== -1) return ''; // never parse a joined label
    var match = /^(?:Kişi bilgisi|Contact info|Contact information)\s+(.+)$/i.exec(String(source || '').trim());
    if (!match) return '';
    var name = normalizeName(match[1]);
    return MARKER_ONLY.test(name) ? '' : name; // concatenated markers are not a name
  }
  function contactInfoName(label) { return anchoredName(label); }
  function identityKey(identity) {
    var base = identity.jid ? ('jid:' + identity.jid) : ('name:' + identity.name);
    // The stable selected-chat row binding is local only: it separates two
    // same-name chats in the GM key map, but never enters a /reply payload.
    var binding = identity && identity.chatBinding;
    return binding ? base + '#row:' + binding : base;
  }
  function captureChatBinding() {
    return api.dom.getSelectedChatRowKey ? String(api.dom.getSelectedChatRowKey() || '') : '';
  }

  function resolveIdentity() {
    if (!api.dom.getMainRoot()) return failed('main-pane-missing');
    var title = normalizeName(api.dom.getHeaderTitle());
    if (!title) return failed('header-missing');
    var rows = api.dom.getRenderedRows();
    if (!rows.length) return failed('no-rendered-rows');

    var seen = new Set();
    for (var s = 0; s < rows.length; s++) {
      if (!rows[s] || !rows[s].id || seen.has(rows[s].id)) return failed('ambiguous-anchor-ids');
      if (rows[s].testIdMismatch) return failed('ambiguous-anchor-ids');
      seen.add(rows[s].id);
    }

    var label = String(api.dom.getHeaderInfoLabel() || '').trim();
    if (/^(?:Grup bilgisi|Group info|Group information)\b/i.test(label) ||
        (api.dom.getHeaderGroupMarker && api.dom.getHeaderGroupMarker())) {
      return failed('group-chat-rejected');
    }
    var labelName = normalizeName(api.dom.getHeaderContactName());
    if (labelName && labelName !== title) return failed('contact-name-mismatch');
    var selectedRowTitle = normalizeName(api.dom.getSelectedChatRowTitle());
    if (labelName && selectedRowTitle !== title) {
      var observed = api.dom.getSelectedChatRowTitles
        ? api.dom.getSelectedChatRowTitles().join(',') : '';
      return failed('selected-chat-row-mismatch: header="' + title + '" selected-row="' +
        selectedRowTitle + '" titles="' + observed + '"');
    }
    var sidebarProblem = api.dom.getSidebarTitleProblem ? api.dom.getSidebarTitleProblem() : '';
    if (sidebarProblem) return failed(sidebarProblem);

    var digits = normalizePhoneHeader(title);
    var jid = null;
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      if (row.jid) {
        if (!canonicalDirectJid(row.jid)) {
          return failed(/@g\.us/.test(row.jid) ? 'group-chat-rejected' : 'recipient-not-direct-numeric-jid');
        }
        if (jid === null) jid = row.jid;
        else if (jid !== row.jid) return failed('conflicting-recipient-rows');
      }
    }

    var nameMode = !!labelName;
    var phoneMode = !!digits && !!jid && canonicalDirectJid(jid) === digits;
    if (!nameMode && !phoneMode) {
      return failed(digits ? 'recipient-not-direct-numeric-jid' : 'header-not-phone-number');
    }

    for (var r = 0; r < rows.length; r++) {
      var candidate = rows[r];
      // A bare-ID row in a phone-number chat is unverifiable, not fatal: skip
      // it for this snapshot (media/deleted/system rows are common) and never
      // answer it. Other, JID-verified messages remain usable.
      if (!nameMode && !candidate.jid) { markUnverifiable(candidate); continue; }
      if (!nameMode || candidate.jid) continue; // JID-verified rows need no direction evidence
      if (!candidate.hasText) { // deleted/media/system row: no plain-text body
        markUnverifiable(candidate);
        continue;
      }
      var direction = rowDirection(candidate, labelName);
      if (!direction.known) { // no stamp/class and no proven side: skip this row only
        markUnverifiable(candidate);
        continue;
      }
      candidate.incoming = direction.incoming;
    }
    var paneKey = api.dom.getPaneKey();
    if (!paneKey) return failed('pane-identity-missing');
    return {
      ok: true,
      jid: jid || '',
      digits: digits || '',
      name: labelName || title,
      mode: nameMode ? 'name' : 'phone',
      paneKey: paneKey
    };
  }

  function tail(array, size) { return array.slice(-(size || ANCHOR_SIZE)); }

  function findAnchor(ids, anchor) {
    if (!anchor.length) return -1;
    for (var i = 0; i + anchor.length <= ids.length; i++) {
      var match = true;
      for (var j = 0; j < anchor.length; j++) {
        if (ids[i + j] !== anchor[j]) { match = false; break; }
      }
      if (match) return i;
    }
    return -1;
  }

  var ISO_ZONED = /^\d{4}-\d{2}-\d{2}T\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/;

  function makeLocal(hh, mm, mo, da, yyyy) {
    if (mo < 1 || mo > 12 || da < 1 || da > 31 || hh > 23 || mm > 59) return null;
    var d = new Date(yyyy, mo - 1, da, hh, mm, 0, 0);
    if (d.getFullYear() !== yyyy || d.getMonth() !== mo - 1 || d.getDate() !== da ||
        d.getHours() !== hh || d.getMinutes() !== mm) return null;
    return d.getTime();
  }
  function isoFresh(ms) { return ms > state.baselineAt && ms <= Date.now() + 5000; }
  // Minute-level stamps carry no seconds, so a message sent after Enable can
  // have the SAME minute-start as the activation instant. That is only valid
  // when the caller proves the row is new (appended after the anchored tail).
  function minuteFresh(ms, allowSameMinute) {
    if (ms > state.baselineAt && ms <= Date.now()) return true;
    var minuteStart = Math.floor(state.baselineAt / 60000) * 60000;
    return !!(allowSameMinute && ms === minuteStart && minuteStart <= Date.now());
  }

  function parseRowTimestamp(row, options) {
    var allowSameMinute = !!(options && options.allowSameMinute);
    var iso = String(row.timeISO || '');
    if (iso) {
      if (!ISO_ZONED.test(iso)) return { ok: false };
      var ms = Date.parse(iso);
      if (!Number.isFinite(ms) || !isoFresh(ms)) return { ok: false };
      return { ok: true, ms: ms };
    }
    var pre = String(row.prePlain || '');
    // Supported exact grammars: "[HH:mm, M/D/YYYY]", "[HH:mm, D/M/YYYY]",
    // "[HH:mm, DD.MM.YYYY]" (day-first, observed in the live Turkish UI),
    // each with optional AM/PM. Nothing else is parsed.
    var m = /^\[(\d{1,2}):(\d{2})(?:\s*(AM|PM))?,\s*(\d{1,2})\/(\d{1,2})\/(\d{4})\]/.exec(pre);
    var dayFirstDots = false;
    if (!m) {
      m = /^\[(\d{1,2}):(\d{2})(?:\s*(AM|PM))?,\s*(\d{1,2})\.(\d{1,2})\.(\d{4})\]/.exec(pre);
      dayFirstDots = !!m;
    }
    if (!m) return { ok: false };
    var hh = +m[1], mm = +m[2], a = +m[4], b = +m[5], yyyy = +m[6];
    if (m[3]) {
      if (hh < 1 || hh > 12) return { ok: false };
      hh = hh % 12 + (m[3].toUpperCase() === 'PM' ? 12 : 0);
    }
    var first = dayFirstDots ? makeLocal(hh, mm, b, a, yyyy) : makeLocal(hh, mm, a, b, yyyy);
    var second = dayFirstDots ? null : makeLocal(hh, mm, b, a, yyyy);
    var candidates = [];
    if (first !== null) candidates.push(first);
    if (second !== null && second !== first) candidates.push(second);
    if (!candidates.length) return { ok: false };
    function fresh(ms) { return minuteFresh(ms, allowSameMinute); }
    if (candidates.length === 1) return fresh(candidates[0]) ? { ok: true, ms: candidates[0] } : { ok: false };
    if (!candidates.every(fresh)) return { ok: false }; // conflicting readings -> skip
    return { ok: true, ms: Math.min(first, second) };
  }

  // -------------------------------------------------------------------------
  // State transitions
  // -------------------------------------------------------------------------

  function logEvent(code, detail) {
    var d = new Date();
    var pad = function (n) { return String(n).padStart(2, '0'); };
    var safeCode = String(code || 'event').replace(/[\u0000-\u001F\u007F]/g, '').slice(0, 60);
    var safeDetail = String(detail == null ? '' : detail)
      .replace(/[\u0000-\u001F\u007F]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 160);
    var entry = '[' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()) + '] ' +
      safeCode + (safeDetail ? ': ' + safeDetail : '');
    state.logEntries.push(entry);
    while (state.logEntries.length > LOG_LIMIT) state.logEntries.shift();
    renderLog();
  }

  function renderLog() {
    if (!els.logBody) return;
    els.logBody.textContent = state.logEntries.length
      ? state.logEntries.join('\n')
      : 'No events yet.';
    els.logBody.style.whiteSpace = 'pre-line';
    renderLogScroll();
  }

  function clearLog() {
    state.logEntries.length = 0;
    renderLog();
    logEvent('log-cleared');
  }

  function closeLogPanel() {
    if (!els.logPanel || !state.logOpen) return;
    els.logPanel.style.display = 'none';
    state.logOpen = false;
    if (els.logButton && els.logButton.focus) els.logButton.focus();
  }
  function toggleLogPanel() {
    if (state.logOpen) { closeLogPanel(); return; }
    state.logOpen = true;
    els.logPanel.style.display = 'flex';
    // A display:none scroll container reports scrollHeight 0 in real browsers,
    // so renderLog()'s pin while hidden is meaningless. Re-pin now that the
    // panel is visible, otherwise reopening shows the oldest entries.
    renderLogScroll();
    if (els.logClearButton && els.logClearButton.focus) els.logClearButton.focus();
  }
  function renderLogScroll() {
    if (!els.logPanel) return;
    // The panel is the overflow:auto scroll container (max-height:220px); pin
    // it to the bottom so the newest bounded-log entry is always visible.
    els.logPanel.scrollTop = els.logPanel.scrollHeight;
  }

  function render() {
    var view = {
      paused: state.paused,
      recipient: state.selectedDigits || '',
      jid: state.selectedJid || '',
      name: state.selectedName || '',
      availability: state.availability || '',
      pairingSet: !!readSecret(),
      model: state.model || '',
      effort: state.effort || '',
      provider: state.provider || '',
      modelUnavailable: !!state.modelsUnavailable,
      blocked: state.lastBlocked || '',
      queueSize: state.queue.length,
      queueOverflow: state.queueOverflow,
      error: state.lastError ? reasonText(state.lastError) : '',
      cancelReason: cancelText(state.lastCancelReason),
      testStatus: state.testStatus || '',
      catchUpStatus: state.catchUpStatus || '',
      contextStatus: state.contextStatus || '',
      resetEnabled: canResetSession(),
      pending: !!state.pending
    };
    var json = JSON.stringify(view);
    if (json === lastViewJson) return; // prevents observer spin from our own UI
    lastViewJson = json;
    syncModeUI(view);
    api.dom.renderStatus(view);
  }

  function trimProcessed() {
    if (state.processed.size <= MAX_PROCESSED) return;
    var all = Array.from(state.processed);
    state.processed = new Set(all.slice(-Math.floor(MAX_PROCESSED / 2)));
  }
  // Skipped rows are NOT added to processed: a later React commit may fill in
  // their text/stamp under the same id. Keep a bounded FIFO of those ids and
  // re-run processCandidate on them on every later anchored scan.
  function rememberPendingVerification(id) {
    if (!id) return;
    var set = state.pendingVerification;
    set.delete(id); // refresh insertion order
    set.add(id);
    while (set.size > MAX_PENDING_VERIFICATION) {
      set.delete(set.values().next().value);
    }
  }
  function forgetPendingVerification(id) {
    if (id) state.pendingVerification.delete(id);
  }
  function hasStampEvidence(row) {
    // A re-rechecked row is inside the current anchor, so it is no longer
    // provably-new by position. Only a positive, parseable stamp may reuse the
    // same-minute relaxation; a row with no stamp never gets that exemption.
    return !!(row && parseRowTimestamp(row, { allowSameMinute: true }).ok);
  }
  function recheckPendingVerification(rows) {
    if (!state.pendingVerification.size) return null;
    var firstSkip = null;
    var ids = Array.from(state.pendingVerification);
    for (var i = 0; i < ids.length; i += 1) {
      var row = null;
      for (var j = 0; j < rows.length; j += 1) {
        if (rows[j].id === ids[i]) { row = rows[j]; break; }
      }
      if (!row) continue; // unmounted rows stay in the bounded set until evicted
      var skip = processCandidate(row, hasStampEvidence(row));
      firstSkip = skip || firstSkip;
    }
    return firstSkip;
  }
  function clearCapturedBinding() {
    state.capturedRoot = null;
    state.capturedHeader = null;
    state.capturedComposer = null;
    state.capturedHeaderAttrs = '';
    state.capturedRowKey = '';
  }
  function captureElements() {
    state.capturedRoot = api.dom.getMainRoot();
    state.capturedHeader = api.dom.getHeaderElement();
    state.capturedComposer = api.dom.getComposer();
    state.capturedHeaderAttrs = headerAttrs();
    state.capturedRowKey = captureChatBinding();
  }
  function resetTypingFromDom() {
    state.composing = false;
    state.userTyping = api.dom.getComposerText().trim().length > 0;
  }
  function rebaselineTime() { state.baselineAt = Date.now(); }
  function markAndRebaseline(ids) {
    state.baselineIds = ids.slice();
    state.anchor = tail(ids);
    for (var i = 0; i < ids.length; i++) state.processed.add(ids[i]);
    trimProcessed();
  }
  function stopTimer(keepPostSend) {
    var pending = state.pending;
    if (pending) {
      ['timer', 'draftTimer', 'sendTimer', 'partTimer', 'insertWatchTimer'].forEach(function (key) {
        if (pending[key]) {
          try { clearTimeout(pending[key]); } catch (e) { /* noop */ }
          pending[key] = null;
        }
      });
      if (pending.insertWatchUnwatch) {
        try { pending.insertWatchUnwatch(); } catch (e) { /* noop */ }
        pending.insertWatchUnwatch = null;
      }
    }
    if (state.sendConfirmTimer) {
      try { clearTimeout(state.sendConfirmTimer); } catch (e) { /* noop */ }
      state.sendConfirmTimer = null;
    }
    // The swallowed-final-draft monitor is armed by finishPending(); cancel,
    // disable and re-Enable must be able to reach and stop its timer. Only
    // finishPending() passes keepPostSend, so it does not kill the monitor it
    // has just started.
    if (!keepPostSend) clearPostSendDraft(false);
    // A stale deadline would abort the NEXT reply's first draft attempt.
    state.sendWaitDeadline = 0;
    state.sendConfirmDeadline = 0;
  }

  // -------------------------------------------------------------------------
  // Self-test row (0.7.2)
  // A button injects exactly one synthetic inbound message so the whole
  // generation+send path can be exercised without a second person. The row is
  // built from scratch (never cloned): cloning a live row lost the sender stamp.
  // Only its own unique ID can bypass freshness/dedupe; nothing here changes
  // how a real row is verified.
  // -------------------------------------------------------------------------

  function twoDigits(value) { return (value < 10 ? '0' : '') + String(value); }
  function testStamp() {
    var d = new Date();
    return '[' + twoDigits(d.getHours()) + ':' + twoDigits(d.getMinutes()) + ', ' +
      twoDigits(d.getDate()) + '.' + twoDigits(d.getMonth() + 1) + '.' + d.getFullYear() + '] ' +
      String(state.selectedName || '') + ': ';
  }
  function newTestRowId() {
    var random = '';
    try {
      var c = (typeof crypto !== 'undefined' && crypto) ? crypto :
        ((typeof window !== 'undefined' && window && window.crypto) ? window.crypto : null);
      if (c && typeof c.randomUUID === 'function') {
        random = String(c.randomUUID() || '').replace(/[^0-9a-zA-Z]/g, '').slice(0, 16);
      } else if (c && typeof c.getRandomValues === 'function') {
        var bytes = new Uint8Array(8);
        c.getRandomValues(bytes);
        for (var b = 0; b < bytes.length; b++) random += hex(bytes[b], 2);
      }
    } catch (e) { random = ''; }
    if (!random) {
      random = String(Date.now()) + String(Math.floor(Math.random() * 1000000000));
    }
    // Name mode accepts a bare ID (stamp proves direction). Phone mode needs
    // the verified JID prefix, otherwise the row itself fails recipient checks
    // and the self-test pauses the chat.
    var base = 'waar-test-' + random;
    if (state.identityMode === 'phone' && state.selectedJid) {
      base = 'false_' + state.selectedJid + '_' + base;
    }
    var existing = new Set();
    var rows = api.dom.getRenderedRows();
    for (var i = 0; i < rows.length; i++) if (rows[i] && rows[i].id) existing.add(rows[i].id);
    var id = base;
    var suffix = 0;
    while (existing.has(id)) { suffix += 1; id = base + '-' + suffix; }
    return id;
  }
  function lastRenderedLane(root) {
    if (!root || !root.querySelectorAll) return null;
    var nodes = root.querySelectorAll('[data-id]');
    if (!nodes.length) return null;
    var last = nodes[nodes.length - 1];
    var lane = null;
    if (last.getAttribute && last.getAttribute('role') === 'row') lane = last;
    else if (typeof last.closest === 'function') lane = last.closest('[role="row"]');
    if (!lane || !root.contains(lane) || !(lane.parentNode || lane.parentElement)) lane = last;
    return lane;
  }
  function insertTestRow() {
    var root = findRoot();
    if (!root || !root.appendChild) return null;
    var id = newTestRowId();
    var lane = document.createElement('div');
    lane.setAttribute('role', 'row');
    lane.setAttribute('data-waar-test-row', 'true');
    var row = document.createElement('div');
    row.setAttribute('data-id', id);
    row.setAttribute('data-testid', 'conv-msg-' + id);
    row.setAttribute('class', 'message-in'); // direction is explicit, never inferred
    var bubble = document.createElement('div');
    bubble.setAttribute('data-testid', 'msg-container');
    bubble.setAttribute('style', 'width:35%;margin-left:6%;height:30px');
    var body = document.createElement('div');
    body.setAttribute('class', 'copyable-text');
    body.setAttribute('data-pre-plain-text', testStamp());
    var selectable = document.createElement('span');
    selectable.setAttribute('class', 'selectable-text copyable-text');
    var inner = document.createElement('span');
    inner.textContent = TEST_MESSAGE;
    selectable.appendChild(inner);
    body.appendChild(selectable);
    bubble.appendChild(body);
    row.appendChild(bubble);
    lane.appendChild(row);
    var reference = lastRenderedLane(root);
    var parent = reference ? (reference.parentNode || reference.parentElement) : null;
    if (parent && typeof parent.insertBefore === 'function') parent.insertBefore(lane, reference.nextSibling);
    else if (parent && typeof parent.appendChild === 'function') parent.appendChild(lane);
    else root.appendChild(lane);
    return { id: id, node: lane };
  }
  function removeTestRow(statusText) {
    var id = state.testRowId;
    var node = state.testRowNode;
    state.testRowId = '';
    state.testRowNode = null;
    if (id) state.testFreshIds.delete(id);
    if (node && node.parentElement && typeof node.parentElement.removeChild === 'function') {
      try { node.parentElement.removeChild(node); } catch (e) { /* already gone */ }
    }
    if (state.testTimer) {
      try { clearTimeout(state.testTimer); } catch (e) { /* noop */ }
      state.testTimer = null;
    }
    if (id && statusText) state.testStatus = statusText;
    return !!id;
  }
  function clearTestState() {
    removeTestRow('');
    state.testFreshIds.clear();
  }
  function sendTestMessage() {
    if (state.paused || !state.selectedKey || !state.selectedName ||
        state.batch || inferenceBlockReason() || !verifyContext().ok) {
      state.testStatus = 'Enable first';
      render();
      return false;
    }
    if (state.testRowId) {
      state.testStatus = 'Test message already running';
      render();
      return false; // one synthetic message at a time: no double-send
    }
    var inserted = insertTestRow();
    if (!inserted) {
      state.testStatus = 'Enable first';
      render();
      return false;
    }
    state.testRowId = inserted.id;
    state.testRowNode = inserted.node;
    state.testFreshIds.add(inserted.id);
    while (state.testFreshIds.size > MAX_TEST_FRESH) {
      var oldest = state.testFreshIds.values().next();
      if (oldest.done) break;
      if (oldest.value === inserted.id) break;
      state.testFreshIds.delete(oldest.value);
    }
    state.testStatus = 'Test message running';
    render();
    state.testTimer = setTimeout(function () {
      if (!state.testRowId) return;
      removeTestRow('Test message timed out');
      render();
    }, TEST_TIMEOUT_MS);
    scan(); // the observer will fire too; processed-dedupe absorbs the second scan
    return true;
  }

  function discardBatch() {
    var current = state.batch;
    state.batch = null;
    if (current && current.timer) {
      try { clearTimeout(current.timer); } catch (e) { /* noop */ }
    }
    return !!current;
  }

  // `keepBatch` is only for settings changes: they stop an in-flight reply but
  // must not drop an open batch window whose texts are still owed one reply.
  // Chat switch, typing, disable and identity failure use the default path and
  // still discard the whole buffer.
  function cancelPending(reason, keepBatch) {
    state.epoch += 1;
    // A cancellation is a clean slate: any earlier synchronous throw must not
    // consume the retry budget of a later, unrelated incoming message.
    state.transportFailures = 0;
    // Capture what was actually in flight BEFORE clearing it. Navigation,
    // pointer and observer no-ops must not evict real events from the bounded
    // 200-entry log just because they called the shared cancel path.
    var hadBatch = keepBatch === true ? false : discardBatch();
    var hadTestRow = removeTestRow(state.testRowId ? 'Test message cancelled' : '');
    var pending = state.pending;
    var hadQueue = state.queue.length > 0;
    var hadWork = !!(hadBatch || hadTestRow || pending || hadQueue);
    // Clear only the exact draft we inserted, even if cancellation came from
    // an external epoch/recipient/typing change while a part was pending. A
    // non-final part hands ownership to confirmSend(), which releases the
    // ACTIVE draft fields but keeps the exact text + editable here: stopTimer()
    // below kills the confirm cleanup, so cancel must clear a swallowed draft
    // itself. clearOwnDraftSmart still removes ONLY our exact text.
    var cancelEditable = pending && (pending.draftEditable || pending.confirmEditable);
    var cancelDraft = pending && (typeof pending.ownDraft === 'string' && pending.ownDraft
      ? pending.ownDraft : pending.confirmDraft);
    if (cancelEditable && typeof cancelDraft === 'string' && cancelDraft) {
      clearOwnDraftSmart(cancelEditable, cancelDraft);
    }
    // A cancel can land after our draft was inserted but before React's late
    // `input` commit. finishPending() seeds this grace; cancel must too, or
    // that late commit is mistaken for user typing and leaves the draft stuck.
    rememberFinishedOwnTexts(pending);
    // The final part's click can be swallowed: finishPending() already released
    // state.pending, so postSendDraft is the only remaining owner of that exact
    // draft. Clear it BEFORE stopping timers (otherwise the monitor's epoch
    // guard would silently return and strand the reply). Exact-text matching
    // means genuine user text is never removed.
    clearPostSendDraft(true);
    stopTimer(); // clear every timer while the pending object is still reachable
    state.pending = null;
    // Under keepBatch the open window's texts are still owed one reply; the
    // queue may already hold a batch that was flushed while another generation
    // was in flight. Clearing it here silently dropped those already-flushed
    // texts on every settings save. Genuine cancellation paths still clear it.
    if (keepBatch !== true) {
      state.queue.length = 0;
      state.queueOverflow = false;
    }
    if (pending && pending.request && typeof pending.request.abort === 'function') {
      try { pending.request.abort(); } catch (e) { /* already finished */ }
    }
    // A no-op cancel (for example a settings save with nothing in flight) must
    // not publish a stale "Cancelled:" line. Only real work earns a reason.
    if (hadWork) {
      state.lastCancelReason = reason || '';
      // Dynamic reasons may carry header/sidebar titles. Log only the stable
      // code before the first colon so identity never reaches the panel.
      logEvent('cancelled', String(reason || '').split(':')[0].trim());
    }
    render();
  }

  function inferenceBlockReason() {
    if (state.paused) return 'paused';
    if (!state.selectedKey) return 'no-contact-selected';
    if (!state.availability.trim()) return 'availability-note-not-set';
    if (!readSecret()) return 'pairing-secret-not-set';
    if (state.composing || state.userTyping) return 'user-typing';
    if (api.dom.getComposerText().trim()) return 'draft-in-composer';
    return '';
  }

  // A draft in the composer is OURS only while its exact text is still owned by
  // a bounded Send/confirm window or the short post-finish grace. Genuine user
  // typing and unrelated drafts keep the documented fail-closed behaviour:
  // scan() rebaselines the rows and never catches them up.
  function isOwnDraftBlock() {
    if (inferenceBlockReason() !== 'draft-in-composer') return false;
    var text = api.dom.getComposerText().trim();
    if (!text) return false;
    var owned = state.postSendDraft;
    if (owned && typeof owned.text === 'string' && owned.text.trim() === text) return true;
    var pending = state.pending;
    if (pending) {
      var drafts = pending.ownDrafts || [];
      if (!drafts.length && typeof pending.ownDraft === 'string') drafts = [pending.ownDraft];
      if (typeof pending.confirmDraft === 'string') drafts = drafts.concat([pending.confirmDraft]);
      for (var i = 0; i < drafts.length; i += 1) {
        if (typeof drafts[i] === 'string' && drafts[i].trim() === text) return true;
      }
    }
    return isRecentOwnText(text); // bounded grace seeded by finishPending/cancelPending
  }

  // During our own draft the anchor is still trustworthy: park only rows that
  // are genuinely new (not already baselined or handled) instead of declaring
  // them history. pendingVerification is bounded and dedupes the later pass.
  function deferOwnDraftRows(rows) {
    for (var i = 0; i < rows.length; i += 1) {
      var id = rows[i] && rows[i].id;
      if (!id || state.processed.has(id) || state.baselineIds.indexOf(id) !== -1) continue;
      rememberPendingVerification(id);
    }
  }

  // Called ONLY from the own-draft cleanup paths, once our exact draft is gone.
  // A later anchored scan processes the parked rows with processed/gapSeen
  // dedupe intact, so each is answered at most once.
  function rescanDeferredRows() {
    if (!state.pendingVerification.size) return;
    if (api.dom.getComposerText().trim()) return;
    if (state.paused || !state.selectedKey) return;
    scan();
  }

  // -------------------------------------------------------------------------
  // Activation context (task 10)
  // Read the rendered tail once at Enable. Only plain-text rows with proven
  // direction are eligible: selected-contact stamp -> user, own outgoing row
  // -> assistant. Synthetic/test rows and system stamps are never seeded.
  // -------------------------------------------------------------------------
  function catchUpTailId(rows) {
    if (!state.respondToLast) return '';
    for (var i = rows.length - 1; i >= 0; i--) {
      var row = rows[i];
      if (!row) continue;
      if (isSyntheticRow(row) || stampCategory(row) || row.hasText === false ||
          typeof row.text !== 'string' || !row.text.trim()) return '';
      var direction = rowDirection(row, state.selectedName || state.selectedDigits);
      return (direction.known && direction.incoming) ? String(row.dataId || row.id || '') : '';
    }
    return '';
  }

  function seedMessages() {
    var rows = api.dom.getRenderedRows ? api.dom.getRenderedRows() : [];
    var picked = [];
    for (var i = rows.length - 1; i >= 0 && picked.length < MAX_SEED_MESSAGES; i--) {
      var row = rows[i];
      if (!row || isSyntheticRow(row)) continue; // self-test and marker rows never seed
      var rowId = String(row.dataId || row.id || '');
      if (state.seedExcludeId && rowId === state.seedExcludeId) continue; // catch-up owns this row
      if (state.catchUpIds.has(rowId)) continue; // never double-feed a handled row
      if (row.element && row.element.closest && row.element.closest('[data-waar-test-row]')) continue;
      if (stampCategory(row)) continue; // rename / forward / group system stamps
      if (row.hasText === false || typeof row.text !== 'string' || !row.text.trim()) continue; // media/deleted
      if (row.jid && state.selectedJid && row.jid !== state.selectedJid) continue;
      var direction = rowDirection(row, state.selectedName || state.selectedDigits);
      if (!direction.known || (row.fromMe === true && direction.incoming)) continue;
      var text = Array.from(row.text.trim()).slice(0, MAX_SEED_TEXT_CHARS).join('');
      if (!text) continue;
      picked.push({ role: direction.incoming ? 'user' : 'assistant', text: text });
    }
    picked.reverse(); // DOM order is chronological; the walk above is backwards
    var total = picked.reduce(function (sum, item) { return sum + Array.from(item.text).length; }, 0);
    while (picked.length && total > MAX_SEED_TOTAL_CHARS) {
      total -= Array.from(picked[0].text).length;
      picked.shift(); // drop the oldest until the 8,000-char total fits
    }
    return picked;
  }

  function cancelSeed() {
    state.seedToken += 1;
    state.seedPending = false;
    if (state.seedRequest && typeof state.seedRequest.abort === 'function') {
      try { state.seedRequest.abort(); } catch (e) { /* already finished */ }
    }
    state.seedRequest = null;
    if (state.seedTimer) {
      try { clearTimeout(state.seedTimer); } catch (e) { /* noop */ }
      state.seedTimer = null;
    }
  }

  function seedContext() {
    state.contextStatus = ''; // each activation starts with a clean status
    var cid = state.conversationId;
    var secret = readSecret();
    if (!validConversationId(cid) || !secret) return; // no attempt, no retry
    // One seed per conversation per page load. A Disable/Enable cycle keeps
    // the marker so re-seeding cannot wipe recent /reply history.
    if (state.seededConversations.has(cid)) return;
    var messages = seedMessages();
    // An empty seed REPLACES history with nothing; never post it.
    if (!messages.length) return;
    var token = ++state.seedToken;
    var settled = false;
    var retried = false;
    var request = null;
    var timer = null; // current POST's TIMEOUT_MS abort guard
    var retryTimer = null; // one bounded busy retry
    state.seedPending = true;
    function clearTimers() {
      if (timer) { try { clearTimeout(timer); } catch (e) { /* noop */ } timer = null; }
      if (retryTimer) { try { clearTimeout(retryTimer); } catch (e) { /* noop */ } retryTimer = null; }
      state.seedTimer = null;
    }
    function finish(ok, status) {
      if (settled || token !== state.seedToken) return;
      settled = true;
      state.seedPending = false;
      state.seedRequest = null;
      clearTimers();
      // Only a successful (2xx) seed is recorded. A failed/aborted attempt
      // leaves no marker so a later Enable can retry once the companion is
      // up or the secret is corrected. Success still stays one-shot per chat.
      if (ok && cid) state.seededConversations.add(cid);
      // Fail soft: the bot stays enabled, the companion keeps its own memory,
      // and ALREADY-QUEUED replies stay queued. Those rows are marked processed
      // (catch-up/scan), so clearing the queue would drop them permanently.
      // A busy seed only changes the reported status; it is not a cancel.
      if (!ok) state.contextStatus = status || SEED_STATUS;
      render();
      pumpQueue(); // the first eligible generation may now start
    }
    function post() {
      if (settled || token !== state.seedToken) return;
      var busyNow = false; // a synchronous 429 armed the retry inside onload
      try {
        request = GM_xmlhttpRequest({
          method: 'POST',
          url: SEED_URL,
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + secret },
          data: JSON.stringify({ conversationId: cid, messages: messages }),
          anonymous: true,
          redirect: 'error',
          timeout: TIMEOUT_MS,
          onload: function (response) {
            var status = response && response.status;
            if (status === 429 && token === state.seedToken) {
              if (!retried) {
                // Exactly one bounded retry: the companion's inference lock is
                // shared with /reply, so a concurrent generation may still be
                // finishing. Keep seedPending true (gate closed) and clear the
                // old request's timeout before arming the retry.
                retried = true;
                busyNow = true;
                clearTimers();
                state.seedRequest = null;
                retryTimer = setTimeout(function () {
                  if (settled || token !== state.seedToken) return;
                  retryTimer = null;
                  state.seedTimer = null;
                  post();
                }, SEED_BUSY_RETRY_MS);
                state.seedTimer = retryTimer;
                return;
              }
              finish(false, SEED_BUSY_STATUS); // still busy after the one retry
              return;
            }
            finish(typeof status === 'number' && status >= 200 && status < 300);
          },
          onerror: function () { finish(false); },
          ontimeout: function () { finish(false); },
          onabort: function () {}
        });
      } catch (e) { finish(false); return; }
      // Gate ONLY on settled: `retried` stays true for the retry POST, so
      // skipping on it would leave that request with no state.seedRequest and
      // no TIMEOUT_MS abort guard (a stalled retry would hang seedPending).
      if (settled || busyNow) return; // a synchronous response already settled/armed
      state.seedRequest = request;
      timer = setTimeout(function () {
        if (settled || token !== state.seedToken) return;
        try { if (request && request.abort) request.abort(); } catch (e) { /* noop */ }
        finish(false);
      }, TIMEOUT_MS);
      state.seedTimer = timer;
    }
    post();
    render();
  }

  // One-shot session reset. Only a paired, verified selection may post, and
  // the only payload field is the opaque conversation id already used by
  // /reply: no name, JID, phone, secret or message text crosses loopback.
  function canResetSession() {
    return !!state.selectedKey && validConversationId(state.conversationId) && !!readSecret();
  }
  function resetSession() {
    // The trusted-button guard rejects synthetic clicks; repeat the gate here
    // so no programmatic caller can bypass pairing/selection either.
    if (!canResetSession()) { render(); return false; }
    var cid = state.conversationId;
    var secret = readSecret();
    // Supersede any older reset. Generation/pending state is never touched:
    // an unrelated in-flight reply is not cancelled by a reset.
    if (state.resetRequest && typeof state.resetRequest.abort === 'function') {
      try { state.resetRequest.abort(); } catch (e) { /* already finished */ }
    }
    if (state.resetTimer) {
      try { clearTimeout(state.resetTimer); } catch (e) { /* noop */ }
      state.resetTimer = null;
    }
    var token = ++state.resetToken;
    var settled = false;
    var request = null;
    state.resetRequest = null;
    function finish(ok) {
      if (settled || token !== state.resetToken) return;
      settled = true;
      state.resetRequest = null;
      if (state.resetTimer) {
        try { clearTimeout(state.resetTimer); } catch (e) { /* noop */ }
        state.resetTimer = null;
      }
      if (ok) {
        // The companion cleared THIS opaque conversation's history regardless
        // of which chat is selected now. Drop its seed marker in BOTH success
        // branches, or switching back would skip seeding and never rebuild
        // context. Local dedupe changes stay strictly same-chat only.
        state.seededConversations.delete(cid);
      }
      if (ok && cid === state.conversationId) {
        // Clear ONLY this contact's local dedupe/anchor state so context
        // rebuilds from the persona + new messages.
        state.anchor = [];
        state.processed = new Set();
        state.gapSeen.clear();
        // Immediately re-anchor to the rows rendered RIGHT NOW. A reply may
        // still be in flight; without this its already-handled row would look
        // fresh on the next no-anchor scan and be answered twice. baselineAt
        // is deliberately preserved: genuinely new rows stay eligible.
        var rendered = api.dom.getRenderedRows();
        markAndRebaseline(rendered.map(function (r) { return r.id; }));
        state.contextStatus = RESET_OK_STATUS;
      } else if (ok) {
        // The contact changed while the POST was in flight: the companion did
        // reset the OLD id, but the NEW chat's dedupe state must stay intact.
        state.contextStatus = RESET_SWITCHED_STATUS;
      } else if (cid === state.conversationId) {
        state.contextStatus = RESET_FAIL_STATUS;
      }
      render();
    }
    try {
      request = GM_xmlhttpRequest({
        method: 'POST',
        url: RESET_URL,
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + secret },
        data: JSON.stringify({ conversationId: cid }),
        anonymous: true,
        redirect: 'error',
        timeout: TIMEOUT_MS,
        onload: function (response) {
          var status = response && response.status;
          finish(typeof status === 'number' && status >= 200 && status < 300);
        },
        onerror: function () { finish(false); },
        ontimeout: function () { finish(false); },
        onabort: function () {},
      });
    } catch (e) { finish(false); return false; }
    if (settled || token !== state.resetToken) return true; // synchronous response
    state.resetRequest = request;
    state.resetTimer = setTimeout(function () {
      if (settled || token !== state.resetToken) return;
      try { if (request && request.abort) request.abort(); } catch (e) { /* noop */ }
      finish(false);
    }, TIMEOUT_MS);
    return true;
  }

  function enable() {
    clearTestState();
    // A second Enable while already armed must not leave an older /session/seed
    // POST in flight: its late success could overwrite the newer context tail.
    // cancelSeed() only aborts the attempt; a previously successful marker in
    // seededConversations is preserved, so history stays one-shot per chat.
    cancelSeed();
    state.transportFailures = 0; // a fresh arming starts with an empty retry budget
    cancelPending('re-enabled');
    state.catchUpStatus = ''; // a fresh Enable never shows a stale catch-up line
    // A fresh Enable must rebind. detectTransition() pauses on a real switch but
    // deliberately keeps the captured row key, so a stale key from the previous
    // chat would make sidebarTitleProblem()'s boundAtEnable gate reject the
    // newly selected same-name row and require a second Enable. Clear before
    // resolveIdentity() so the new row binds on the first press; the fail-closed
    // gate still applies to automatic scans, and captureElements() rebinds below.
    clearCapturedBinding();
    var id = resolveIdentity();
    if (!id.ok) {
      state.selectedJid = '';
      state.selectedDigits = '';
      state.selectedName = '';
      state.selectedKey = '';
      state.selectedPaneKey = '';
      state.conversationId = '';
      state.chatBinding = '';
      state.identityMode = '';
      state.identitySuspended = false;
      state.hardSwitch = false;
      state.observedIds = new Set();
      state.paused = true;
      state.lastError = id.reason;
      state.lastCancelReason = ''; // a failed Enable must not show a stale cancellation
      state.lastBlocked = '';
      logEvent('enable-failed');
      render();
      return false;
    }
    var rows = api.dom.getRenderedRows();
    // Disable blanks selectedKey, so fall back to the identity the dedupe set
    // was captured for. This distinguishes A→Disable→A (keep) from A→Disable→B
    // (clear); a plain reload starts with both values empty.
    var previousKey = state.selectedKey || state.lastCatchUpKey;
    state.selectedJid = id.jid;
    state.selectedDigits = id.digits || id.name;
    state.selectedName = id.name;
    state.chatBinding = captureChatBinding(); // stable, local-only chat row binding
    state.identityMode = id.mode;
    var nextKey = identityKey({
      jid: id.jid, name: id.name, chatBinding: state.chatBinding
    });
    // A different chat starts a fresh catch-up history; re-enabling the same
    // chat keeps the dedupe set so its tail is never enqueued twice.
    if (previousKey && previousKey !== nextKey) state.catchUpIds.clear();
    state.selectedKey = nextKey;
    state.lastCatchUpKey = nextKey;
    state.selectedPaneKey = id.paneKey;
    state.identitySuspended = false;
    state.hardSwitch = false;
    // Local lookup keyed by the internal identity; only the random ID is sent.
    state.conversationId = ensureConversationId(state.selectedKey);
    state.observedIds = new Set(rows.map(function (r) { return r.id; }));
    state.baselineIds = rows.map(function (r) { return r.id; });
    state.anchor = tail(state.baselineIds);
    state.processed = new Set(state.baselineIds);
    state.pendingVerification.clear();
    state.gapSeen.clear();
    rebaselineTime();
    // Enabling is the whole arming step: the verified contact immediately
    // receives automatically generated replies. No preview or second gesture.
    state.paused = false;
    state.lastError = '';
    state.lastCancelReason = '';
    state.lastBlocked = '';
    resetTypingFromDom();
    captureElements();
    state.seedExcludeId = catchUpTailId(rows); // never seed the row catch-up will feed
    // Seed before any eligible generation. pumpQueue waits for this attempt to
    // settle, so the companion sees the context tail before the first /reply.
    seedContext();
    // One guarded tail row at most; this is the only place catch-up runs.
    catchUpLastMessage(id);
    render(); // refresh the optional companion catalog (non-blocking)
    fetchModels();
    logEvent('enabled');
    return true;
  }

  // Disable replaces pause: abort pending work and clear the selection.
  function disable() {
    clearTestState();
    state.transportFailures = 0; // disarming discards the stale retry count
    cancelSeed();
    cancelPending('disabled');
    // Disable is an explicit terminal state change, not just a cancellation
    // report: publish its status even when there was no in-flight reply.
    state.lastCancelReason = 'disabled';
    state.paused = true;
    // Remember the chat the catch-up dedupe set belongs to before blanking it.
    // The next Enable uses this to clear the set only for a DIFFERENT contact.
    state.lastCatchUpKey = state.selectedKey || state.lastCatchUpKey;
    state.selectedJid = null;
    state.selectedDigits = '';
    state.selectedName = '';
    state.selectedKey = '';
    state.selectedRowKey = '';
    state.selectedPaneKey = '';
    state.conversationId = '';
    state.chatBinding = '';
    state.identityMode = '';
    state.identitySuspended = false;
    state.hardSwitch = false;
    state.baselineAt = 0;
    state.baselineIds = [];
    state.anchor = [];
    state.processed = new Set();
    state.pendingVerification.clear();
    state.observedIds = new Set();
    state.gapSeen.clear();
    clearCapturedBinding();
    state.catchUpStatus = '';
    state.lastError = '';
    state.lastBlocked = '';
    logEvent('disabled');
    render();
    return true;
  }

  // F8 is a single-key Enable/Disable toggle. Re-enabling re-verifies the
  // visible contact and rebaselines, so backlog is never answered.
  function toggleEnabled() {
    if (state.paused) return enable();
    return disable();
  }
  var togglePause = toggleEnabled; // legacy alias for the one-key toggle

  function setBatchDelay(value) {
    // Number('') is 0: an empty field must be rejected instead of silently
    // turning into immediate sending.
    var raw = String(value == null ? '' : value).trim();
    var seconds = raw === '' ? NaN : Number(raw);
    if (!Number.isInteger(seconds) || seconds < 0 || seconds > MAX_BATCH_DELAY) {
      state.lastError = 'batch-delay-out-of-range';
      syncSettingsFields(); // rejected input snaps back to the last saved value
      render();
      return false;
    }
    gmSet(BATCH_DELAY_KEY, seconds);
    // saveSettings() routes through this setter on EVERY Save. Re-arming an
    // open window unconditionally restarts the fixed "first eligible message"
    // timer, so repeated unchanged saves could buffer a message indefinitely.
    // Only a real delay change re-arms; the buffered texts are preserved.
    var delayChanged = seconds !== state.batchDelaySeconds;
    if (delayChanged && state.batch) {
      if (state.batch.timer) {
        try { clearTimeout(state.batch.timer); } catch (e) { /* noop */ }
      }
      var batchToken = state.batch.token;
      state.batch.timer = setTimeout(function () { flushBatch(batchToken); }, seconds * 1000);
    }
    state.batchDelaySeconds = seconds;
    state.lastError = '';
    syncSettingsFields();
    render();
    return true;
  }

  function setSplitCount(value) {
    var raw = String(value == null ? '' : value).trim();
    var parts = raw === '' ? NaN : Number(raw);
    if (!Number.isInteger(parts) || parts < 1 || parts > MAX_SPLIT_COUNT) {
      state.lastError = 'split-count-out-of-range';
      syncSettingsFields();
      render();
      return false;
    }
    gmSet(SPLIT_COUNT_KEY, parts);
    // Only a real Parts change stops in-flight work. saveSettings() routes
    // through this setter even when Parts was left untouched, and cancelling
    // there aborted a live reply and dropped its already-flushed queue item.
    // A parts change still cancels, but with keepBatch so a re-armed window
    // (and any text already flushed from it) survives the Save path.
    var partsChanged = parts !== state.splitCount;
    state.splitCount = parts;
    if (partsChanged) cancelPending('split-count-changed', true);
    state.lastError = '';
    syncSettingsFields();
    render();
    return true;
  }

  // Preferences-only toggle: it never cancels a pending or in-flight reply.
  // It is read at Enable time, so changing it later cannot create new sends.
  function setRespondToLast(value) {
    var next = value === true || value === 'true' || value === 1 || value === '1';
    state.respondToLast = next;
    gmSet(RESPOND_TO_LAST_KEY, next);
    syncSettingsFields();
    render();
    return next;
  }

  function setAvailability(text) {
    var value = String(text == null ? '' : text).trim();
    if (value.length < 1 || value.length > 500) {
      state.lastError = 'availability-must-be-1-to-500-characters';
      render();
      return false;
    }
    gmSet(AVAILABILITY_KEY, value);
    cancelPending('availability-changed');
    state.availability = value;
    state.lastError = '';
    render();
    return true;
  }

  function readSecret() { return String(gmGet(SECRET_KEY, '') || ''); }

  function setSecret(text) {
    var saved = String(text == null ? '' : text).trim();
    gmSet(SECRET_KEY, saved);
    cancelPending('pairing-secret-changed');
    // Pairing changes are an explicit user action with a fixed status line,
    // independent of whether a reply happened to be in flight.
    state.lastCancelReason = 'pairing-secret-changed';
    if (state.subPanelOpen && saved) {
      // A newly paired user must not have to close and reopen the disclosure.
      state.modelsUnavailable = false;
      state.modelsError = '';
      fetchModels();
    }
    // Always re-sync: clearing the secret must disable stale model/effort
    // controls, even when the disclosure is closed at the time.
    syncSubPanelControls();
    render();
    return !!saved;
  }

  // -------------------------------------------------------------------------
  // Optional model / effort selection (companion catalog, loopback only)
  // -------------------------------------------------------------------------

  function normalizeCatalog(raw) {
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.models)) return null;
    var seen = Object.create(null);
    var models = [];
    for (var i = 0; i < raw.models.length; i++) {
      var m = raw.models[i];
      if (!m || typeof m.slug !== 'string' || !m.slug.trim() ||
          typeof m.provider !== 'string' || !m.provider.trim() ||
          typeof m.displayName !== 'string' || !m.displayName.trim() ||
          !Array.isArray(m.efforts)) return null;
      if (seen[m.slug]) return null; // duplicate slug fails closed
      seen[m.slug] = true;
      var efforts = [];
      for (var j = 0; j < m.efforts.length; j++) {
        var e = m.efforts[j];
        if (typeof e !== 'string' || !e.trim()) return null;
        if (efforts.indexOf(e) === -1) efforts.push(e);
      }
      models.push({
        slug: m.slug, provider: m.provider, displayName: m.displayName,
        efforts: efforts,
        defaultEffort: typeof m.defaultEffort === 'string' ? m.defaultEffort : ''
      });
    }
    return { providers: Array.isArray(raw.providers) ? raw.providers : [], models: models };
  }

  function modelsFailed() {
    state.modelsUnavailable = true; // fail closed: optional keys are omitted
    state.modelsError = MODELS_ERROR;
    state.modelMeta = Object.create(null); // display only; stored selection is untouched
    syncSubPanelControls();
    render();
  }

  function applyCatalog(catalog) {
    state.modelsUnavailable = false;
    state.modelsError = '';
    state.modelMeta = Object.create(null);
    for (var i = 0; i < catalog.models.length; i++) {
      var m = catalog.models[i];
      state.modelMeta[m.slug] = m;
    }
    if (state.model) {
      var meta = state.modelMeta[state.model];
      // The slug can survive a catalog refresh with a different provider or a
      // shorter effort list. A stored selection outside the refreshed catalog
      // would send a value the companion rejects, so reset it to Default.
      if (!meta || (state.provider && state.provider !== meta.provider)) {
        state.model = '';
        state.effort = '';
        state.provider = '';
        gmSet(MODEL_KEY, '');
        gmSet(EFFORT_KEY, '');
        gmSet(PROVIDER_KEY, '');
      } else if (state.effort && meta.efforts.indexOf(state.effort) === -1) {
        state.effort = '';
        gmSet(EFFORT_KEY, '');
      }
    }
    syncSubPanelControls();
    render();
  }

  function fetchModels() {
    var secret = readSecret();
    if (!secret) return; // already covered by the pairing-secret gate
    if (state.modelsRequest && typeof state.modelsRequest.abort === 'function') {
      try { state.modelsRequest.abort(); } catch (e) { /* already finished */ }
    }
    var settled = false;
    function fail() {
      if (settled) return;
      settled = true;
      state.modelsRequest = null;
      modelsFailed();
    }
    var request = null;
    try {
      request = GM_xmlhttpRequest({
        method: 'GET',
        url: MODELS_URL,
        headers: { Authorization: 'Bearer ' + secret },
        anonymous: true,
        redirect: 'error',
        timeout: TIMEOUT_MS,
        onload: function (response) {
          if (!response || response.status !== 200) { fail(); return; }
          var catalog = null;
          try { catalog = normalizeCatalog(JSON.parse(response.responseText)); } catch (e) { catalog = null; }
          if (!catalog) { fail(); return; }
          settled = true;
          state.modelsRequest = null;
          applyCatalog(catalog);
        },
        onerror: fail,
        ontimeout: fail,
        onabort: function () {}
      });
    } catch (e) { fail(); return; }
    state.modelsRequest = request;
  }

  // Only non-default selections are sent, and never when the catalog failed.
  // An array becomes `messages` (a batch); a string stays the legacy `message`.
  // `testOnly` is sent ONLY for the synthetic self-test row so the companion
  // skips local history persistence; real messages never carry the marker.
  function buildReplyPayload(message, conversationId, testOnly) {
    var payload = { availability: state.availability };
    if (Array.isArray(message)) payload.messages = message.slice(0, MAX_QUEUE);
    else payload.message = message;
    // Default (1) stays off the wire; 2/3 ask the companion for that many parts.
    if (state.splitCount > DEFAULT_SPLIT_COUNT) payload.splitCount = state.splitCount;
    if (!state.modelsUnavailable) {
      if (state.model) {
        payload.model = state.model;
        if (state.provider) payload.provider = state.provider;
      }
      if (state.effort) payload.effort = state.effort;
    }
    // No name, phone number, JID or internal key ever enters the payload.
    var cid = typeof conversationId === 'string' ? conversationId : state.conversationId;
    if (cid && validConversationId(cid)) payload.conversationId = cid;
    if (testOnly === true) payload.testOnly = true;
    return payload;
  }

  function openField(wrap, input) {
    if (wrap && input && wrap.style) {
      wrap.style.display = '';
      if (input.focus) input.focus();
      render();
      return true;
    }
    return false;
  }
  function promptForSecret() {
    if (!openField(els.secretWrap, els.secretInput)) {
      state.lastError = 'panel-controls-unavailable';
      render();
    }
  }

  // Own texts are exempt from typing-cancellation only while their generation
  // is active (pending.ownDrafts) or inside a SHORT grace after finishPending().
  // Never keep a page-load-wide exemption: genuine user input identical to an
  // old bot reply must cancel a later pending generation.
  function pruneOwnTextGrace() {
    var map = state.recentOwnTexts;
    if (!map || !map.size) return;
    var now = Date.now();
    map.forEach(function (expiresAt, key) {
      if (!expiresAt || expiresAt <= now) map.delete(key);
    });
  }
  function rememberOwnText(text) {
    if (typeof text !== 'string') return;
    var key = text.trim();
    if (!key) return;
    pruneOwnTextGrace();
    var map = state.recentOwnTexts;
    map.set(key, Date.now() + OWN_TEXT_GRACE_MS);
    while (map.size > MAX_RECENT_OWN_TEXTS) map.delete(map.keys().next().value);
  }
  function rememberFinishedOwnTexts(pending) {
    if (!pending) return;
    var drafts = pending.ownDrafts || [];
    if (!drafts.length && typeof pending.ownDraft === 'string') drafts = [pending.ownDraft];
    for (var i = 0; i < drafts.length; i += 1) rememberOwnText(drafts[i]);
  }
  function isRecentOwnText(text) {
    if (!text || !state.recentOwnTexts) return false;
    pruneOwnTextGrace(); // bounded, time-pruned on every check
    return state.recentOwnTexts.has(text);
  }
  function activeOwnTexts() {
    var pending = state.pending;
    if (!pending) return [];
    var drafts = pending.ownDrafts || [];
    if (!drafts.length && typeof pending.ownDraft === 'string') drafts = [pending.ownDraft];
    return drafts;
  }
  // A Lexical double-commit can emit exactly part+part. Exempt ONLY that exact
  // doubling of a text from the ACTIVE generation or the short grace map;
  // never a symmetric-half/prefix heuristic and never page-load-global memory.
  function isExactDoubledOwnText(text, drafts) {
    if (!text) return false;
    for (var i = 0; i < drafts.length; i += 1) {
      var part = drafts[i];
      if (typeof part === 'string' && part && text === part + part) return true;
    }
    return false;
  }
  function isRecentlyDoubledOwnText(text) {
    if (!text || !state.recentOwnTexts || !state.recentOwnTexts.size) return false;
    pruneOwnTextGrace();
    var found = false;
    state.recentOwnTexts.forEach(function (expiresAt, key) {
      if (!found && expiresAt && expiresAt > Date.now() && text === key + key) found = true;
    });
    return found;
  }
  function isExemptOwnText(text) {
    if (!text) return false;
    if (isRecentOwnText(text)) return true; // exact grace entry
    var active = activeOwnTexts();
    if (active.indexOf(text) !== -1) return true; // active part of THIS generation
    return isExactDoubledOwnText(text, active) || isRecentlyDoubledOwnText(text);
  }

  function notifyComposerActivity(value) {
    if (state.programmaticInsert) return;
    // An async Lexical commit can emit `input` AFTER programmaticInsert is
    // cleared. Multi-part sequences keep every text we inserted until the
    // sequence ends, so a late commit for part N cannot cancel parts N+1..3.
    // The same applies to an exact part+part double-commit, but only while
    // that part is active or inside the short grace window. Any other text
    // is still real user typing and cancels immediately.
    var text = (typeof value === 'string') ? value.trim() : '';
    if (text && isExemptOwnText(text)) {
      render(); // late async commit of our own reply, even after finishPending
      return;
    }
    state.userTyping = (typeof value === 'string') ? value.trim().length > 0 : !!value;
    if (state.userTyping && (state.pending || state.batch)) cancelPending('user-typing');
    else render();
  }
  function notifyComposition(phase) {
    if (state.programmaticInsert) return;
    if (phase === 'start') {
      state.composing = true;
      state.userTyping = true;
      cancelPending('composition-start');
    } else {
      state.composing = false;
      state.userTyping = api.dom.getComposerText().trim().length > 0;
      render();
    }
  }
  function notifyBeforeInput() {
    if (state.programmaticInsert) return;
    state.userTyping = true;
    cancelPending('beforeinput');
  }
  function notifyNavigationIntent(reason) {
    resetTypingFromDom();
    cancelPending(reason || 'navigation-intent');
  }
  // WhatsApp reorders sidebar rows with positional test ids; that is a benign
  // "reorder", not a switch. A different stable selected row is a switch.
  function rowKeyIndicatesSwitch() {
    var current = captureChatBinding();
    var captured = String(state.capturedRowKey || '');
    if (!captured || !current || current === captured) return false;
    if (/^(?:list|chat)-item-\d+$/i.test(current)) return false;
    if (/^(?:list|chat)-item-\d+$/i.test(captured)) return false;
    return true;
  }
  function detectTransition() {
    if (!state.selectedKey) return;
    var sidebarProblem = api.dom.getSidebarTitleProblem ? api.dom.getSidebarTitleProblem() : '';
    // Node identity is still checked for root/header/composer. The sidebar is
    // bound by unique exact title, never by list position: a new message that
    // reorders rows must not look like a chat switch and pause auto-reply.
    // A missing sidebar row is a virtualization artifact; ambiguity is a real
    // identity failure and still fails closed even when other evidence is stable.
    if (sidebarProblem === 'chat-list-row-missing' && stableIdentityUnchanged()) return;
    if (!api.dom.isSameNode(api.dom.getMainRoot(), state.capturedRoot) ||
        !api.dom.isSameNode(api.dom.getHeaderElement(), state.capturedHeader) ||
        headerAttrs() !== state.capturedHeaderAttrs ||
        !api.dom.isSameNode(api.dom.getComposer(), state.capturedComposer) ||
        !!sidebarProblem) {
      state.paused = true;
      state.hardSwitch = true; // a real transition cannot auto-resume later
      state.identitySuspended = false;
      state.lastError = sidebarProblem || 'navigation-transition';
      notifyNavigationIntent('navigation-transition');
    }
  }

  function sameRecipient(identity) {
    return !!state.selectedKey && identityKey({
      jid: identity.jid,
      name: identity.name,
      chatBinding: state.chatBinding
    }) === state.selectedKey;
  }

  // A sidebar title can disappear briefly while WhatsApp virtualizes rows.
  // Only a change in stable identity evidence means the user switched chats;
  // an ambiguous/missing title alone must not discard a live buffer or reply.
  function stableIdentityUnchanged() {
    return api.dom.isSameNode(api.dom.getMainRoot(), state.capturedRoot) &&
      api.dom.isSameNode(api.dom.getHeaderElement(), state.capturedHeader) &&
      headerAttrs() === state.capturedHeaderAttrs &&
      api.dom.isSameNode(api.dom.getComposer(), state.capturedComposer) &&
      api.dom.getPaneKey() === state.selectedPaneKey &&
      !rowKeyIndicatesSwitch();
  }

  // After a transient verification failure a later scan may resume, but only
  // when every captured anchor still matches and no real switch was observed.
  function canResumeSuspended(identity) {
    var sidebarProblem = api.dom.getSidebarTitleProblem ? api.dom.getSidebarTitleProblem() : '';
    return !state.hardSwitch &&
      api.dom.isSameNode(api.dom.getMainRoot(), state.capturedRoot) &&
      api.dom.isSameNode(api.dom.getHeaderElement(), state.capturedHeader) &&
      headerAttrs() === state.capturedHeaderAttrs &&
      api.dom.isSameNode(api.dom.getComposer(), state.capturedComposer) &&
      identity.paneKey === state.selectedPaneKey &&
      !rowKeyIndicatesSwitch() && !sidebarProblem;
  }

  function verifyContext() {
    if (state.paused) return failed('paused');
    if (!state.selectedKey) return failed('no-contact-selected');
    var id = resolveIdentity();
    if (!id.ok) return id;
    if (rowKeyIndicatesSwitch()) return failed('selected-chat-row-changed');
    if (!sameRecipient(id) || id.paneKey !== state.selectedPaneKey) return failed('recipient-or-pane-changed');
    if (!api.dom.isSameNode(api.dom.getMainRoot(), state.capturedRoot)) return failed('root-changed');
    if (!api.dom.isSameNode(api.dom.getHeaderElement(), state.capturedHeader)) return failed('header-changed');
    if (!api.dom.isSameNode(api.dom.getComposer(), state.capturedComposer)) return failed('composer-element-changed');
    var sidebarProblem = api.dom.getSidebarTitleProblem ? api.dom.getSidebarTitleProblem() : '';
    if (sidebarProblem) return failed(sidebarProblem);
    return { ok: true, identity: id };
  }

  function AbortSend(reason) { this.reason = reason; }

  function verifySendStart() {
    var ctx = verifyContext();
    if (!ctx.ok) return ctx;
    var editable = api.dom.getFooterComposer();
    if (!editable) return failed('composer-not-verified');
    if (!api.dom.isComposerOwnedByPane()) return failed('composer-not-owned');
    if (api.dom.getComposerText().trim() !== '') return failed('draft-in-composer');
    if (api.dom.getFooterSendControl()) return failed('draft-or-attachment-present');
    if (state.composing || state.userTyping) return failed('user-typing');
    return { ok: true, editable: editable };
  }

  function verifySendMid(editable, expectedText, button) {
    var ctx = verifyContext();
    if (!ctx.ok) return ctx;
    var current = api.dom.getFooterComposer();
    if (!current || !api.dom.isSameNode(current, editable)) return failed('composer-changed');
    var text = api.dom.getElementText(current);
    if (expectedText === null) {
      if (text.trim() !== '') return failed('composer-not-empty');
    } else if (text !== expectedText) {
      return failed('draft-text-changed');
    }
    if (state.composing || state.userTyping) return failed('user-typing');
    if (button) {
      var currentButton = api.dom.getFooterSendControl();
      if (!currentButton || !api.dom.isSameNode(currentButton, button)) return failed('send-control-changed');
    }
    return { ok: true };
  }

  function finishPending(reason) {
    // Seed the short grace from the generation that is ending, BEFORE its
    // ownDrafts becomes unreachable. Earlier generations get no exemption.
    // A failed self-test must not strand "Test message running": the row
    // timeout backstop checks testRowId before acting, so the terminal status
    // has to be written here while the row id is still live. Success and
    // cancellation already set their own status before reaching this path.
    rememberFinishedOwnTexts(state.pending);
    if (reason && state.testRowId) removeTestRow('Test message failed: ' + reasonText(reason));
    else removeTestRow('');
    // Keep a just-armed post-send monitor: afterPartSent() starts it before
    // calling this, and stopTimer() would otherwise kill its bounded check.
    // An ordinary finish owns no monitor, so this is a no-op there.
    stopTimer(true);
    state.pending = null;
    // A reasonless finish is a completed reply: it resolves a cancellation
    // reported earlier (e.g. disable/pairing/user-typing), so the status must
    // stop publishing a cancellation that has already been worked through.
    // Failure/cancel finishes keep their own terminal reason.
    state.lastCancelReason = reason || '';
    render();
    pumpQueue();
  }

  function onCompanionError(token, reason) {
    if (token !== state.epoch || !state.pending || state.pending.token !== token) return;
    // Network/timeout errors are not synchronous throws; don't let an older
    // throw's count starve a later message's retry budget.
    state.transportFailures = 0;
    state.lastError = reason;
    logEvent('generation-error', reason);
    finishPending(reason);
  }

  // Drop the single post-send draft slot. `clearDom` is true only on a cancel:
  // the monitor's own deadline clears the exact draft at its call site, and a
  // confirmed send has nothing left to remove. Either way the timer is stopped
  // and the editable reference released, so the slot is always bounded.
  function clearPostSendDraft(clearDom) {
    var owned = state.postSendDraft;
    if (!owned) return null;
    state.postSendDraft = null;
    if (owned.timer) {
      try { clearTimeout(owned.timer); } catch (e) { /* noop */ }
      owned.timer = null;
    }
    if (clearDom && typeof owned.text === 'string' && owned.text) {
      clearOwnDraftSmart(owned.editable, owned.text); // exact text/double only
    }
    return owned;
  }

  // Cleanup after a cancel/finished generation must also remove an exact
  // part+part double-commit, otherwise the duplicate survives, keeps the
  // composer dirty and blocks the queued follow-up forever.
  function clearOwnDraftSmart(editable, reply) {
    var doubled = false;
    if (editable && typeof reply === 'string' && typeof api.dom.getElementText === 'function') {
      doubled = String(api.dom.getElementText(editable)) === String(reply) + String(reply);
    }
    return clearOwnDraft(editable, reply, doubled);
  }
  function clearOwnDraft(editable, reply, allowDouble) {
    if (!editable) return true;
    var wasProgrammatic = state.programmaticInsert;
    state.programmaticInsert = true;
    try {
      if (!api.dom.isSameNode(api.dom.getFooterComposer(), editable)) return false;
      var text = api.dom.getElementText(editable);
      // Only our exact text, or its exact duplication from a Lexical-style
      // double insert, may be removed. Anything else belongs to the user.
      var candidates = [reply];
      if (allowDouble) candidates.push(String(reply) + String(reply));
      if (candidates.indexOf(text) === -1) return false;
      var cleared = false;
      for (var attempt = 0; attempt < 3 && !cleared; attempt++) {
        try {
          if (typeof document.createRange === 'function' && document.activeElement &&
              api.dom.isSameNode(document.activeElement, editable)) {
            var range = document.createRange();
            if (range.selectNodeContents) range.selectNodeContents(editable);
            var selection = (window.getSelection && window.getSelection()) || null;
            if (selection && selection.removeAllRanges) {
              selection.removeAllRanges();
              selection.addRange(range);
            }
          }
        } catch (e) { /* selection is best effort */ }
        var event = makeBeforeInput('deleteContentBackward', null);
        if (event && typeof editable.dispatchEvent === 'function') editable.dispatchEvent(event);
        else api.dom.setElementText(editable, '');
        cleared = api.dom.getElementText(editable) === '';
      }
      if (!cleared) {
        state.lastError = 'draft-clearing-failed — manually discard';
      } else if (state.userTyping) {
        // An exact own draft can never be user intent. Once removed the
        // composer is empty again, so it must not block the next generation.
        state.userTyping = false;
      }
      return cleared;
    } finally {
      state.programmaticInsert = wasProgrammatic;
    }
  }

  function normalizePartText(value) {
    // One WhatsApp bubble is one line: newlines/duplicate whitespace from the
    // model cannot be compared reliably against contenteditable textContent.
    return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  }

  function parseReplyParts(value, fallbackText) {
    var source = Array.isArray(value) ? value
      : (value && Array.isArray(value.parts) ? value.parts : []);
    var parts = [];
    for (var i = 0; i < source.length && parts.length < MAX_SPLIT_COUNT; i += 1) {
      var part = normalizePartText(source[i]);
      if (part) parts.push(part);
    }
    if (!parts.length) {
      var single = normalizePartText(fallbackText);
      if (single) parts.push(single);
    }
    return parts;
  }

  function waitForDraftText(token, editable, reply, onSent) {
    var deadline = Date.now() + 2000;
    var unwatch = null;
    function cleanup() {
      if (unwatch) { unwatch(); unwatch = null; }
      if (state.pending && state.pending.draftTimer) {
        try { clearTimeout(state.pending.draftTimer); } catch (e) { /* noop */ }
        state.pending.draftTimer = null;
      }
    }
    function attempt() {
      if (token !== state.epoch || !state.pending || state.pending.token !== token) { cleanup(); return; }
      var context = verifyContext();
      if (!context.ok || !api.dom.isSameNode(api.dom.getFooterComposer(), editable) ||
          state.composing || state.userTyping) {
        clearOwnDraft(editable, reply);
        cleanup();
        cancelPending(context.ok ? 'user-typing' : context.reason);
        return;
      }
      var text = api.dom.getElementText(editable);
      if (text === reply) { cleanup(); waitForSendControl(token, editable, reply, onSent); return; }
      if (text && text !== reply) { // doubled or different value -> never send
        var doubled = text === String(reply) + String(reply);
        var cleared = clearOwnDraft(editable, reply, doubled);
        if (!cleared) state.lastError = 'draft-clearing-failed';
        cleanup();
        cancelPending(cleared ? 'draft-text-changed' : 'draft-clearing-failed');
        return;
      }
      if (Date.now() >= (state.sendWaitDeadline || deadline)) {
        clearOwnDraft(editable, reply);
        cleanup();
        cancelPending('draft-insertion-failed');
        return;
      }
      if (!unwatch && typeof api.dom.watchFooter === 'function') unwatch = api.dom.watchFooter(attempt);
      if (state.pending && !state.pending.draftTimer) {
        state.pending.draftTimer = setTimeout(function () {
          if (state.pending && state.pending.token === token) {
            state.pending.draftTimer = null;
            attempt();
          }
        }, 60);
      }
    }
    attempt();
  }

  // After a click there must be evidence the composer was consumed before the
  // next part is inserted. No blind retry: on failure we clear only our exact
  // draft, report it, and stop the sequence.
  function confirmSend(token, editable, reply, done) {
    if (!state.pending) return;
    state.sendConfirmDeadline = Date.now() + SEND_CONFIRM_TIMEOUT_MS;
    function attempt() {
      if (token !== state.epoch || !state.pending || state.pending.token !== token) return;
      state.sendConfirmTimer = null;
      if (api.dom.getElementText(editable).trim() === '' && !api.dom.getFooterSendControl()) {
        state.sendConfirmDeadline = 0;
        // The click is confirmed: release the preserved draft ownership so a
        // later cancel cannot clear anything from an already-consumed part.
        if (state.pending) {
          state.pending.confirmDraft = '';
          state.pending.confirmEditable = null;
        }
        // The composer is verified empty: rows parked behind our confirm draft
        // can be re-checked now (no-op when nothing was deferred).
        rescanDeferredRows();
        done();
        return;
      }
      if (Date.now() >= state.sendConfirmDeadline) {
        clearOwnDraftSmart(editable, reply);
        state.lastError = 'send-not-confirmed';
        cancelPending('send-not-confirmed');
        return;
      }
      state.sendConfirmTimer = setTimeout(attempt, SEND_CONFIRM_TICK_MS);
    }
    attempt();
  }

  // Single-part sends finish immediately (legacy behaviour) but still get a
  // bounded post-click check: an unconsumed exact draft is cleared and reported.
  // Ownership of that draft lives in state.postSendDraft until the click is
  // confirmed, so cancelPending() can clear it even though finishPending()
  // already released state.pending.
  function monitorSentDraft(token, editable, reply, isTest) {
    var deadline = Date.now() + SEND_CONFIRM_TIMEOUT_MS; // local, never shared with confirmSend
    clearPostSendDraft(false); // one bounded owner: a later send supersedes an older one
    var owned = { token: token, editable: editable, text: reply, timer: null };
    state.postSendDraft = owned;
    function attempt() {
      owned.timer = null;
      // The caller clears state.pending before monitoring a consumed draft;
      // only the generation token and any still-live pending token matter.
      if (token !== state.epoch || (state.pending && state.pending.token !== token)) {
        // A cancel/disable already cleared our exact text; just release the slot.
        clearPostSendDraft(false);
        return;
      }
      if (state.postSendDraft !== owned) return;
      if (api.dom.getElementText(editable).trim() === '' && !api.dom.getFooterSendControl()) {
        clearPostSendDraft(false); // consumed: nothing is owned any more
        rescanDeferredRows(); // the post-send clear unblocked any parked rows
        return;
      }
      if (Date.now() >= deadline) {
        var cleared = clearOwnDraftSmart(editable, reply);
        clearPostSendDraft(false);
        state.lastError = 'send-not-confirmed';
        // afterPartSent() publishes the self-test success optimistically. Rewrite
        // it to the mapped failure when the final click was never confirmed, so
        // the panel cannot show "failed ... | Test message sent". A newer self-
        // test owns a different epoch; a cancellation already set its own status.
        if (isTest && token === state.epoch && state.testStatus === 'Test message sent') {
          state.testStatus = 'Test message failed: ' + reasonText('send-not-confirmed');
        }
        render();
        // finishPending() already ran and its pump was blocked by this draft.
        // Once our exact draft is gone, give the queued message its turn. The
        // guard in pumpQueue() makes a nested cleanup re-pump a no-op.
        if (cleared) pumpQueue();
        rescanDeferredRows(); // deadline removed our exact draft; answer parked rows once
        return;
      }
      owned.timer = setTimeout(attempt, SEND_CONFIRM_TICK_MS);
    }
    attempt();
  }

  function afterPartSent(token, parts, index, editable, reply) {
    if (token !== state.epoch || !state.pending || state.pending.token !== token) return;
    var pending = state.pending;
    pending.ownDraft = '';
    pending.draftEditable = null;
    if (index + 1 >= parts.length) {
      // Single/final part: the click can be swallowed by React. Monitor the
      // exact draft after pending is cleared; monitorSentDraft() turns an
      // optimistic self-test success into a mapped failure if it was swallowed.
      monitorSentDraft(token, editable, reply, !!state.testRowId);
      removeTestRow('Test message sent');
      finishPending('');
      return;
    }
    // This non-final part's click is still being verified. Keep its exact text
    // and editable until confirmation so cancelPending() can clear a swallowed
    // draft; ACTIVE ownership was released above so a late commit of this part
    // is not exempt while the next part is inserted.
    pending.confirmDraft = reply;
    pending.confirmEditable = editable;
    // Do not insert the next part until this click is confirmed by an empty
    // composer / consumed Send control. No blind retry on failure.
    confirmSend(token, editable, reply, function () { sendPart(token, parts, index + 1); });
  }

  function waitForSendControl(token, editable, reply, onSent) {
    var deadline = Date.now() + 2000;
    var unwatch = null;
    state.sendWaitDeadline = deadline;

    function cleanup() {
      if (unwatch) { unwatch(); unwatch = null; }
      if (state.pending && state.pending.sendTimer) {
        try { clearTimeout(state.pending.sendTimer); } catch (e) { /* noop */ }
        state.pending.sendTimer = null;
      }
      state.sendWaitDeadline = 0;
    }
    function attempt() {
      if (token !== state.epoch || !state.pending || state.pending.token !== token) {
        clearOwnDraftSmart(editable, reply); // epoch/recipient change: never leave our draft behind
        cleanup();
        return;
      }
      var check = verifySendMid(editable, reply, null);
      if (!check.ok) { clearOwnDraft(editable, reply); cleanup(); cancelPending(check.reason); return; }
      var button = api.dom.getFooterSendControl();
      if (button) {
        var beforeClick = verifySendMid(editable, reply, button);
        if (!beforeClick.ok) { clearOwnDraft(editable, reply); cleanup(); cancelPending(beforeClick.reason); return; }
        if (state.pending.sendLocked) { cleanup(); return; } // one click per part
        state.pending.sendLocked = true;
        cleanup();
        api.dom.clickElement(button); // captured reference, never requery
        if (typeof onSent === 'function') {
          onSent();
        } else {
          // Capture before removeTestRow() clears the marker so a revived path
          // can still turn an optimistic success into a mapped failure.
          var wasTest = !!state.testRowId;
          state.pending = null;
          removeTestRow('Test message sent');
          render();
          pumpQueue();
          monitorSentDraft(token, editable, reply, wasTest);
        }
        return;
      }
      if (Date.now() >= (state.sendWaitDeadline || deadline)) {
        clearOwnDraft(editable, reply);
        state.lastError = 'send-control-not-available';
        cleanup();
        cancelPending('send-control-not-available');
        return;
      }
      if (!unwatch && typeof api.dom.watchFooter === 'function') unwatch = api.dom.watchFooter(attempt);
      if (state.pending && !state.pending.sendTimer) {
        state.pending.sendTimer = setTimeout(function () {
          if (state.pending && state.pending.token === token) {
            state.pending.sendTimer = null;
            attempt();
          }
        }, 100);
      }
    }
    attempt();
  }

  // A reported insertion failure is not proof that nothing was inserted:
  // an event may fail to dispatch while the editor still commits the text.
  // Watch briefly for OUR exact text; if it appears, clear only that draft
  // and report failure instead of leaving an orphan in a success-looking UI.
  function watchFailedInsert(token, editable, reply, reason) {
    if (!state.pending || state.pending.token !== token) return;
    // Report the failure immediately; never show a success-looking composer.
    state.lastError = reason;
    render();
    var deadline = Date.now() + 2000;
    var unwatch = null;
    function cleanup() {
      if (unwatch) { unwatch(); unwatch = null; }
      var pending = state.pending;
      if (pending && pending.insertWatchUnwatch) {
        try { pending.insertWatchUnwatch(); } catch (e) { /* noop */ }
        pending.insertWatchUnwatch = null;
      }
      if (pending && pending.insertWatchTimer) {
        try { clearTimeout(pending.insertWatchTimer); } catch (e) { /* noop */ }
        pending.insertWatchTimer = null;
      }
    }
    function attempt() {
      if (token !== state.epoch || !state.pending || state.pending.token !== token) { cleanup(); return; }
      var text = api.dom.getElementText(editable);
      if (text === reply || text === String(reply) + String(reply)) {
        clearOwnDraft(editable, reply, text !== reply); // exact own text only
        state.lastError = reason;
        cleanup();
        cancelPending(reason);
        return;
      }
      if (text && text !== reply) { // someone else's text: never clear it
        state.lastError = 'draft-clearing-failed';
        cleanup();
        cancelPending('draft-clearing-failed');
        return;
      }
      if (Date.now() >= deadline) {
        state.lastError = reason;
        cleanup();
        cancelPending(reason);
        return;
      }
      if (!unwatch && typeof api.dom.watchFooter === 'function') {
        unwatch = api.dom.watchFooter(attempt);
        if (state.pending && state.pending.token === token) state.pending.insertWatchUnwatch = unwatch;
      }
      if (state.pending && !state.pending.insertWatchTimer) {
        state.pending.insertWatchTimer = setTimeout(function () {
          if (state.pending && state.pending.token === token) {
            state.pending.insertWatchTimer = null;
            attempt();
          }
        }, 60);
      }
    }
    attempt();
  }

  function beginInsert(token, parts, index) {
    var part = parts[index];
    var editable = null;
    var insertFailed = false;
    state.programmaticInsert = true;
    try {
      var start = verifySendStart(); // fresh recipient + empty-composer checks
      if (!start.ok) throw new AbortSend(start.reason);
      editable = start.editable;
      api.dom.focusElement(editable);
      var afterFocus = verifySendMid(editable, null, null);
      if (!afterFocus.ok) throw new AbortSend(afterFocus.reason);
      var pending = state.pending;
      if (!pending || pending.token !== token) return;
      pending.sendLocked = false;
      pending.partIndex = index;
      // Keep every inserted text for the whole sequence: late async `input`
      // events from earlier parts must never look like user typing.
      if (!pending.ownDrafts) pending.ownDrafts = [];
      if (pending.ownDrafts.indexOf(part) === -1) pending.ownDrafts.push(part);
      // No page-wide memory here: finishPending() seeds the short grace from
      // pending.ownDrafts, while active parts are exempt above.
      pending.ownDraft = part; // active draft, for exact cancel/epoch cleanup
      pending.draftEditable = editable;
      if (api.dom.setElementText(editable, part) === false) {
        insertFailed = true; // do NOT hand ownership to the wait path
      } else {
        waitForDraftText(token, editable, part, function () {
          afterPartSent(token, parts, index, editable, part);
        });
      }
    } catch (error) {
      if (editable && state.pending && state.pending.draftEditable === editable) clearOwnDraft(editable, part);
      state.lastError = error && error.reason ? error.reason : 'send-aborted';
      cancelPending(state.lastError);
      return;
    } finally {
      state.programmaticInsert = false;
    }
    if (insertFailed) watchFailedInsert(token, editable, part, 'draft-insertion-failed');
  }

  function waitBetweenParts(token, parts, index) {
    var delay = PART_GAP_MIN_MS +
      Math.floor(Math.random() * (PART_GAP_MAX_MS - PART_GAP_MIN_MS + 1));
    var timer = setTimeout(function () {
      if (!state.pending || state.pending.token !== token || state.pending.partTimer !== timer) return;
      state.pending.partTimer = null;
      if (token !== state.epoch) return;
      var check = verifySendStart(); // bounded condition wait, then recheck
      if (!check.ok) { cancelPending(check.reason); return; }
      beginInsert(token, parts, index);
    }, delay);
    state.pending.partTimer = timer;
  }

  function sendPart(token, parts, index) {
    if (token !== state.epoch || !state.pending || state.pending.token !== token) return;
    if (index >= parts.length) { finishPending(''); return; }
    if (index > 0) {
      var start = verifySendStart();
      if (!start.ok) { cancelPending(start.reason); return; }
      waitBetweenParts(token, parts, index);
      return;
    }
    beginInsert(token, parts, index);
  }

  function sendParts(token, parts, fallbackText) {
    if (token !== state.epoch || !state.pending || state.pending.token !== token) return false;
    var prepared = parseReplyParts(Array.isArray(parts) ? parts : [], fallbackText);
    if (!prepared.length) {
      state.lastError = 'companion-invalid-reply';
      finishPending('companion-invalid-reply');
      return false;
    }
    state.pending.parts = prepared;
    state.pending.partIndex = 0;
    sendPart(token, prepared, 0);
    return true;
  }

  function onCompanionResult(token, message, response) {
    if (token !== state.epoch || !state.pending || state.pending.token !== token) return;
    stopTimer();
    // Any HTTP response proves the /reply transport works. Reset before the
    // 401/403, 5xx, other non-2xx and invalid-result branches return, so an
    // older synchronous throw cannot eat a later message's retry budget.
    state.transportFailures = 0;

    var context = verifyContext();
    if (!context.ok) { cancelPending(context.reason); return; }

    var status = (response && typeof response.status === 'number') ? response.status : 200;
    if (status === 401 || status === 403) {
      state.lastError = 'companion-unauthorized';
      finishPending('companion-unauthorized');
      return;
    }
    if (status >= 500) {
      state.lastError = 'companion-unavailable';
      finishPending('companion-unavailable');
      return;
    }
    if (status < 200 || status >= 300) {
      state.lastError = 'companion-error';
      finishPending('companion-error');
      return;
    }

    var reply = '';
    var parsed = null;
    try {
      parsed = JSON.parse(String((response && response.responseText) || ''));
      if (parsed && typeof parsed.reply === 'string') reply = parsed.reply.trim();
    } catch (e) { reply = ''; parsed = null; }
    // Companion caps 2000 code points; joined split replies include separator
    // spaces, so string.length (UTF-16 units) would reject valid replies.
    if (!reply || Array.from(reply).length > 2000) {
      state.lastError = 'companion-invalid-reply';
      finishPending('companion-invalid-reply');
      return;
    }

    // The transport worked and the companion answered: clear any stale error
    // before the parts are handed to sendParts.
    state.lastError = '';
    logEvent('reply-ok', Array.isArray(parsed && parsed.parts) ? String(parsed.parts.length) + ' part(s)' : '1 part');
    render();
    sendParts(token, parsed && parsed.parts, reply);
  }

  var pumpingQueue = false; // re-entrancy guard for re-pumps from cleanup paths
  function pumpQueue() {
    if (pumpingQueue) return;
    pumpingQueue = true;
    try {
      // The single seed attempt from this Enable owns the first generation. On
      // failure finish() clears this gate instead of retrying forever.
      if (state.seedPending) return;
      if (state.pending || state.paused || !state.queue.length) return;
      // scan() maps this same code through reasonText(); do the same here so a
      // blocked pump never publishes a raw internal code into the status line.
      var blocked = inferenceBlockReason();
      if (blocked) { state.lastBlocked = reasonText(blocked); render(); return; }
      var item = state.queue.shift();
      if (item && !Array.isArray(item) && Array.isArray(item.texts)) {
        startGeneration(item.texts, item.conversationId, item.testOnly === true);
      } else if (item && !Array.isArray(item) && item.testOnly === true) {
        startGeneration(item.text, item.conversationId, true);
      } else {
        startGeneration(item);
      }
    } finally {
      pumpingQueue = false;
    }
  }

  function enqueue(message, testOnly) {
    if (state.queue.length >= MAX_QUEUE) {
      state.queueOverflow = true;
      state.lastError = 'reply-queue-full';
      render();
      return;
    }
    // Wrap only synthetic self-test items so the marker survives queueing and
    // any later re-queue after a transport failure. Real items stay untouched.
    state.queue.push(testOnly === true
      ? { text: message, testOnly: true }
      : message);
    pumpQueue();
  }

  // Fixed window: the timer begins with the FIRST buffered message and is
  // never reset by later arrivals. The key is the active opaque id only.
  // `direct` is reserved for the self-test row, which never waits and is
  // marked testOnly; `forceDirect` is the one real catch-up row (no marker).
  function enqueueMessage(text, conversationId, direct, forceDirect) {
    var value = typeof text === 'string' ? text.trim() : '';
    if (!value) return false;
    var points = Array.from(value).length;
    if (points > 4000) { // companion rejects this outright; never post it
      state.lastError = 'incoming-message-too-long';
      render();
      return false;
    }
    if (direct || forceDirect === true || state.batchDelaySeconds <= 0) {
      enqueue(value, direct === true);
      return true;
    }
    var cid = typeof conversationId === 'string' && validConversationId(conversationId)
      ? conversationId : state.conversationId;
    if (!state.batch || state.batch.conversationId !== cid) {
      discardBatch();
      // Batch windows use their own counter: opening one must never strand an
      // in-flight generation whose callbacks are keyed to state.epoch.
      var current = { token: ++state.batchCounter, conversationId: cid, texts: [], points: 0, timer: null };
      state.batch = current;
      current.timer = setTimeout(function () { flushBatch(current.token); }, state.batchDelaySeconds * 1000);
    } else if ((state.batch.points || 0) + points > 16000) {
      // Flush before adding: never post a batch the companion would reject.
      flushBatch(state.batch.token);
      var next = { token: ++state.batchCounter, conversationId: cid, texts: [], points: 0, timer: null };
      next.timer = setTimeout(function () { flushBatch(next.token); }, state.batchDelaySeconds * 1000);
      state.batch = next;
    }
    state.batch.texts.push(value);
    state.batch.points = (state.batch.points || 0) + points;
    // Never exceed the companion's 20-text batch contract.
    if (state.batch.texts.length >= MAX_QUEUE || state.batch.points >= 16000) flushBatch(state.batch.token);
    return true;
  }

  function flushBatch(token) {
    var current = state.batch;
    if (!current || current.token !== token) return false;
    state.batch = null;
    if (current.timer) {
      try { clearTimeout(current.timer); } catch (e) { /* noop */ }
    }
    var texts = current.texts.slice();
    if (!texts.length) return false;
    if (state.queue.length >= MAX_QUEUE) {
      state.queueOverflow = true;
      state.lastError = 'reply-queue-full';
      render();
      return false;
    }
    state.queue.push({ texts: texts, conversationId: current.conversationId });
    pumpQueue();
    return true;
  }

  function startGeneration(message, conversationId, testOnly) {
    var token = ++state.epoch;
    var payload = buildReplyPayload(message, conversationId, testOnly);
    var request;
    try {
      request = GM_xmlhttpRequest({
        method: 'POST',
        url: COMPANION_URL,
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + readSecret()
        },
        data: JSON.stringify(payload),
        anonymous: true,
        redirect: 'error',
        timeout: TIMEOUT_MS,
        onload: function (response) { onCompanionResult(token, message, response); },
        onerror: function () { onCompanionError(token, 'companion-error'); },
        ontimeout: function () { onCompanionError(token, 'companion-timeout'); },
        onabort: function () {}
      });
    } catch (e) {
      state.transportFailures = (state.transportFailures || 0) + 1;
      state.lastError = 'companion-unavailable';
      state.epoch += 1; // this generation never started
      if (state.transportFailures <= MAX_TRANSPORT_RETRIES) {
        // The item was already dequeued by pumpQueue: put it back, but re-pump
        // only on a delayed timer. Keep the self-test marker on re-queue so a
        // retried synthetic message can never be persisted as a real turn.
        // A batch arrives as a raw texts array; re-queueing it unwrapped would
        // bypass pumpQueue's batch branch and lose its conversationId.
        state.queue.unshift(testOnly === true
          ? { text: message, conversationId: conversationId, testOnly: true }
          : Array.isArray(message)
            ? { texts: message, conversationId: conversationId }
            : message);
        setTimeout(function () { pumpQueue(); }, TRANSPORT_RETRY_DELAY_MS);
      } else if (testOnly === true) {
        // Past the cap the dequeued item is intentionally dropped: no
        // synchronous retry, no endless self-healing timer chain. A self-test
        // must not sit at "Test message running" until the 25s row backstop,
        // so end it here while the synthetic row is still live. A retry that
        // reaches the companion still owns the genuine success/cancel status.
        removeTestRow('Test message failed: ' + reasonText('companion-unavailable'));
      }
      render();
      return;
    }
    state.pending = { token: token, request: request, message: message, timer: null };
    // JS backstop: Chrome may ignore the GM timeout option with redirect:'error'.
    state.pending.timer = setTimeout(function () {
      if (token !== state.epoch || !state.pending || state.pending.token !== token) return;
      try { if (request && request.abort) request.abort(); } catch (e) { /* noop */ }
      state.lastError = 'companion-timeout';
      finishPending('companion-timeout');
    }, TIMEOUT_MS);
    logEvent('generation-start', testOnly === true ? 'self-test' : 'message');
    render();
  }

  function isTestFresh(row) {
    return !!row && !!row.id && state.testRowId === row.id && state.testFreshIds.has(row.id);
  }
  function eligibleFresh(row, provablyNew) {
    if (!row || !row.id || !row.text || !row.text.trim()) return false;
    if (stampCategory(row)) return false; // system stamps are never a person's message
    if (!row.jid && state.identityMode !== 'name') return false; // unverified recipient
    var direction = rowDirection(row, state.selectedName || state.selectedDigits);
    if (!direction.known || !direction.incoming) return false;
    // Only the active synthetic self-test row is waived: a same-minute Enable
    // always predates its minute-level stamp. Real rows still need a timestamp.
    if (isTestFresh(row)) return true;
    return parseRowTimestamp(row, { allowSameMinute: !!provablyNew }).ok;
  }

  // Why an incoming-looking new row did not qualify. Outgoing rows are normal
  // and produce no diagnostic; only skipped inbound evidence is reported along
  // with the exact values the script observed.
  function freshSkipReason(row, provablyNew) {
    if (!row || !row.id) return null;
    // No-text/media rows are silent; system stamps on text rows stay diagnostic.
    if (!row.text || !row.text.trim()) return null;
    var category = stampCategory(row);
    if (category) return { reason: category, row: row };
    var direction = rowDirection(row, state.selectedName || state.selectedDigits);
    if (direction.known && !direction.incoming) return null; // normal outgoing
    if (!row.jid && state.identityMode !== 'name' && state.selectedJid) {
      return { reason: 'fresh-row-recipient-unverified', row: row };
    }
    if (!direction.known) return { reason: 'fresh-row-direction-unknown', row: row };
    if (isTestFresh(row)) return null; // active synthetic self-test row only
    if (!parseRowTimestamp(row, { allowSameMinute: !!provablyNew }).ok) {
      return { reason: 'fresh-row-not-fresh', row: row };
    }
    return null;
  }

  function skipDiagnostic(skip) {
    var row = skip.row;
    return reasonText(skip.reason) +
      ' Observed: sender="' + diagnosticLabel(row.senderLabel) +
      '" expected="' + diagnosticLabel(state.selectedName || state.selectedDigits) +
      '" text=' + (row.hasText ? 'yes' : 'no') +
      ' geom=' + (row.geometry || 'none') +
      ' cls=' + diagnosticLabel(row.directionClass);
  }

  // Synthetic self-test rows carry a purpose-built id. They are never a
  // catch-up candidate, even if one is still mounted at Enable/re-Enable.
  function isSyntheticRow(row) {
    if (!row) return false;
    var id = String(row.id || row.dataId || '');
    if (!id) return false;
    if (state.testRowId === id || state.testFreshIds.has(id)) return true;
    return /(?:^|_)waar-test-/.test(id);
  }

  // Enable-time catch-up. Inspect only the rendered tail: the FIRST decisive
  // row walking backwards wins. A later outgoing row means "already answered";
  // a media/unstamped/unverified/synthetic tail is reported safely. Nothing is
  // walked past that row, and at most one plain-text incoming row is queued.
  function catchUpLastMessage(verifiedIdentity) {
    if (!state.respondToLast) return 'off';
    if (state.paused || !state.selectedKey) return 'inactive';
    if (api.dom.getHeaderGroupMarker && api.dom.getHeaderGroupMarker()) return 'group';
    var identity = (verifiedIdentity && verifiedIdentity.ok) ? verifiedIdentity : resolveIdentity();
    if (!identity.ok) return 'unverified';
    if (!sameRecipient(identity) || identity.paneKey !== state.selectedPaneKey) return 'unverified';

    var rows = api.dom.getRenderedRows();
    for (var i = rows.length - 1; i >= 0; i--) {
      var row = rows[i];
      if (!row) continue;
      if (isSyntheticRow(row)) {
        state.catchUpStatus = CATCH_UP_STATUS.ambiguous;
        return 'synthetic';
      }
      var direction = rowDirection(row, state.selectedName || state.selectedDigits);
      var outgoing = (direction.known && !direction.incoming) ||
        (row.fromMe === true && direction.incoming !== true);
      if (outgoing) {
        state.catchUpStatus = CATCH_UP_STATUS.answered;
        return 'answered';
      }
      if (!direction.known || !direction.incoming || stampCategory(row)) {
        state.catchUpStatus = CATCH_UP_STATUS.ambiguous;
        return 'ambiguous';
      }
      var id = String(row.dataId || row.id || '');
      if (!id || !row.hasText || !String(row.text || '').trim()) {
        state.catchUpStatus = CATCH_UP_STATUS.ambiguous;
        return 'ambiguous';
      }
      if ((row.jid && state.selectedJid && row.jid !== state.selectedJid) ||
          (!row.jid && state.identityMode !== 'name')) {
        state.catchUpStatus = CATCH_UP_STATUS.ambiguous;
        return 'ambiguous';
      }
      if (state.catchUpIds.has(id)) {
        state.catchUpStatus = CATCH_UP_STATUS.duplicate;
        return 'duplicate';
      }
      state.catchUpIds.add(id);
      while (state.catchUpIds.size > MAX_CATCH_UP_IDS) {
        var oldest = state.catchUpIds.values().next();
        if (oldest.done) break;
        state.catchUpIds.delete(oldest.value);
      }
      state.processed.add(id); // redraws of this exact row are never answered twice
      trimProcessed();
      state.catchUpStatus = CATCH_UP_STATUS.queued;
      // Real message: no self-test marker, no batch window. Freshness is
      // deliberately not checked for this one row only.
      enqueueMessage(String(row.text).trim(), state.conversationId, false, true);
      return 'queued';
    }
    state.catchUpStatus = CATCH_UP_STATUS.ambiguous;
    return 'empty';
  }

  function processCandidate(row, provablyNew) {
    if (!row || !row.id) return null;
    if (state.processed.has(row.id)) {
      forgetPendingVerification(row.id); // fully eligible elsewhere: never re-answer
      return null; // redraw dedupe
    }
    if (!row.text || !row.text.trim()) {
      rememberPendingVerification(row.id); // text may arrive in a later commit
      return null; // media/no-text rows are never suppressed
    }
    var skip = freshSkipReason(row, provablyNew);
    if (skip) {
      rememberPendingVerification(row.id); // unverifiable for now, re-check later
      return skip;
    }
    var direction = rowDirection(row, state.selectedName || state.selectedDigits);
    if (!direction.known || !direction.incoming) {
      if (!direction.known) rememberPendingVerification(row.id);
      else forgetPendingVerification(row.id);
      return null; // normal outgoing: silent skip
    }
    if (row.jid) {
      if (state.selectedJid && row.jid !== state.selectedJid) {
        forgetPendingVerification(row.id); // a different conversation, never ours
        return null;
      }
    } else if (state.identityMode !== 'name' || !state.selectedName) {
      rememberPendingVerification(row.id); // recipient evidence may arrive later
      return null; // opaque IDs only for the explicitly selected named contact
    }
    forgetPendingVerification(row.id);
    state.processed.add(row.id); // only once the row is fully eligible
    state.observedIds.add(row.id);
    trimProcessed();
    enqueueMessage(row.text.trim(), state.conversationId, isTestFresh(row));
    return null;
  }

  function scan() {
    var rows = api.dom.getRenderedRows();
    var ids = rows.map(function (r) { return r.id; });
    var identity = resolveIdentity();

    if (state.selectedKey) {
      var recipientChanged = identity.ok &&
        (!sameRecipient(identity) || identity.paneKey !== state.selectedPaneKey ||
          rowKeyIndicatesSwitch());
      if (!identity.ok || recipientChanged) {
        // A sidebar row hidden by virtualization is not a chat switch: keep
        // the live buffer/pending reply; verification still fails closed above.
        if (!identity.ok && identity.reason === 'chat-list-row-missing' && stableIdentityUnchanged()) {
          render();
          return;
        }
        state.paused = true;
        state.lastError = identity.ok ? 'recipient-changed-paused' : identity.reason;
        state.lastBlocked = '';
        if (recipientChanged) state.hardSwitch = true;
        else state.identitySuspended = true;
        cancelPending('identity-failure');
        markAndRebaseline(ids);
        render();
        return;
      }
      if (state.identitySuspended) {
        // A transient identity re-render must be re-verified before the bot
        // stays paused; a real switch never resumes without explicit Enable.
        if (!state.hardSwitch && canResumeSuspended(identity)) {
          state.identitySuspended = false;
          state.paused = false;
          state.lastError = '';
          // cancelPending('identity-failure') published a cancellation while
          // the transient failure was visible. Recovery worked through it, so
          // the panel must not keep showing "Cancelled:" while AI is ON. Only
          // this verified recovery path clears it; real user-visible
          // cancellations keep their status.
          state.lastCancelReason = '';
          markAndRebaseline(ids); // never replay history seen during the pause
          render();
          return;
        }
        render();
        return;
      }
    } else {
      markAndRebaseline(ids);
      return;
    }

    var blocked = inferenceBlockReason();
    if (blocked) {
      state.lastBlocked = reasonText(blocked);
      if (blocked === 'draft-in-composer' && isOwnDraftBlock()) {
        // Our own bounded Send/confirm/grace draft, not a user draft. Keep the
        // anchor and park the newly rendered rows for the cleanup rescan; they
        // are real incoming messages, not history seen during a genuine block.
        deferOwnDraftRows(rows);
      } else {
        markAndRebaseline(ids); // stale history is skipped, never answered later
      }
      render();
      return;
    }
    state.lastBlocked = '';

    var index = findAnchor(ids, state.anchor);
    if (index < 0) {
      // Virtualization can drop the oldest rendered rows. If a suffix of the
      // previous anchor is still the prefix of the stream, treat the rows
      // after it as new; otherwise fail closed on a genuine gap.
      var overlap = 0;
      var limit = Math.min(state.anchor.length, ids.length - 1);
      for (var size = limit; size > 0; size--) {
        var matches = true;
        for (var o = 0; o < size; o++) {
          if (state.anchor[state.anchor.length - size + o] !== ids[o]) { matches = false; break; }
        }
        if (matches) { overlap = size; break; }
      }
      if (overlap > 0) {
        var overlapBaseline = state.baselineIds;
        state.baselineIds = ids.slice();
        state.anchor = tail(ids);
        for (var q = 0; q < overlap; q++) state.processed.add(ids[q]);
        var virtualNew = rows.slice(overlap);
        var virtualSkip = null;
        for (var v = 0; v < virtualNew.length; v++) {
          // These rows extend a still-visible anchored tail: provably new.
          virtualSkip = processCandidate(virtualNew[v],
            overlapBaseline.indexOf(virtualNew[v].id) === -1) || virtualSkip;
        }
        // The overlap is still an anchored scan: re-check rows that were
        // skipped in an earlier scan and have since gained text/stamp evidence.
        var overlapRecheckSkip = recheckPendingVerification(rows);
        var overlapSkip = virtualSkip || overlapRecheckSkip;
        if (!state.lastBlocked && overlapSkip) state.lastBlocked = skipDiagnostic(overlapSkip);
        if (!state.pending && state.queue.length) pumpQueue();
        render();
        return;
      }
      // No anchor overlap: still process only rows with positive post-enable
      // evidence and an exact incoming stamp. Everything else is rebaselined
      // as history and never caught up.
      var freshCandidates = [];
      for (var f = 0; f < rows.length; f++) {
        // No anchor survived: same-minute stamps stay strictly rejected here.
        if (eligibleFresh(rows[f], false) && !state.processed.has(rows[f].id) &&
            !state.gapSeen.has(rows[f].id)) {
          freshCandidates.push(rows[f]);
        }
      }
      markAndRebaseline(ids);
      for (var c = 0; c < freshCandidates.length; c++) {
        state.gapSeen.add(freshCandidates[c].id);
        state.observedIds.add(freshCandidates[c].id);
        enqueueMessage(freshCandidates[c].text.trim(), state.conversationId, isTestFresh(freshCandidates[c]));
      }
      if (!state.pending && state.queue.length) pumpQueue();
      render();
      return;
    }
    var anchoredBaseline = state.baselineIds;
    var newRows = rows.slice(index + state.anchor.length);
    state.baselineIds = ids.slice();
    state.anchor = tail(ids);
    var newSkip = null;
    for (var i = 0; i < newRows.length; i++) {
      // Only rows after the exact anchored tail and absent from the previous
      // baseline may relax the minute-start check.
      newSkip = processCandidate(newRows[i],
        anchoredBaseline.indexOf(newRows[i].id) === -1) || newSkip; // first diagnostic wins
    }
    // Rows skipped earlier keep their id and stay inside the anchor; without
    // this re-check a half-rendered row would be excluded by newRows forever.
    var anchoredRecheckSkip = recheckPendingVerification(rows);
    var anchoredSkip = newSkip || anchoredRecheckSkip;
    if (!state.lastBlocked && anchoredSkip) state.lastBlocked = skipDiagnostic(anchoredSkip);
    if (!state.pending && state.queue.length) pumpQueue(); // unblocked on a later scan (e.g. composer cleared)
    render();
  }

  // -------------------------------------------------------------------------
  // Keyboard controls + trusted-event guards
  // -------------------------------------------------------------------------

  function isTrusted(event) { return !!event && event.isTrusted === true; }
  function inPanel(node) {
    return !!(els.panel && node && els.panel.contains && els.panel.contains(node));
  }
  function isEditableTarget(event) {
    var target = event && event.target;
    return !!(target && target.matches && target.matches('[contenteditable="true"]'));
  }
  function isChatListTarget(target) {
    return !!(target && target.closest && target.closest(
      '[data-testid="chat-list"], #pane-side, [data-testid*="chat-list-item"]'
    ));
  }
  var NAV_KEYS = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End', 'Enter'];

  function isPanelFormTarget(target) {
    return !!(target && (
      (els.secretInput && target === els.secretInput) ||
      (els.modelSelect && target === els.modelSelect) ||
      (els.effortSelect && target === els.effortSelect) ||
      (els.batchInput && target === els.batchInput) ||
      (els.splitInput && target === els.splitInput) ||
      (els.respondToLastInput && target === els.respondToLastInput)
    ));
  }
  function isRestoreBadgeTarget(target) {
    return !!(els.restoreBadge && target &&
      (target === els.restoreBadge ||
        (typeof els.restoreBadge.contains === 'function' && els.restoreBadge.contains(target))));
  }
  function isActivationKey(key) {
    return key === 'Enter' || key === ' ' || key === 'Spacebar';
  }
  // A held Escape's auto-repeats are delivered to a NEW target after the first
  // press hides/blurs the focused in-panel node (usually <body>). WhatsApp
  // listens at the window, so every Escape inside a short grace window opened
  // by the first panel-owned press is consumed wherever focus has moved since.
  var ESCAPE_GRACE_MS = 1000;
  var escapeGraceUntil = 0;
  function focusStablePanelControl(target) {
    var preferred = null;
    if (els.logPanel && els.logPanel.contains && els.logPanel.contains(target)) preferred = els.logButton;
    else if (els.subPanel && els.subPanel.contains && els.subPanel.contains(target)) preferred = els.disclosureButton;
    else if (els.settingsPanel && els.settingsPanel.contains && els.settingsPanel.contains(target)) preferred = els.settingsButton;
    var candidates = [preferred, els.disclosureButton, els.settingsButton, els.logButton];
    for (var i = 0; i < candidates.length; i += 1) {
      var button = candidates[i];
      if (button && button.focus && els.panel && els.panel.contains && els.panel.contains(button)) {
        button.focus(); // never blur to <body>: that hands the next repeat to WhatsApp
        return true;
      }
    }
    return false;
  }
  function onKey(event) {
    if (!isTrusted(event)) return;
    var target = event && event.target;
    var repeated = !!event.repeat;
    var now = Date.now();
    // Activation keys are consumed BEFORE the global repeat guard: a held key
    // must not let the native button click toggle a disclosure or badge twice.
    if (isActivationKey(event.key) &&
        ((els.disclosureButton && target === els.disclosureButton) ||
         (els.settingsButton && target === els.settingsButton) ||
         isRestoreBadgeTarget(target))) {
      event.preventDefault();
      if (!repeated) {
        if (target === els.disclosureButton) toggleSubPanel();
        else if (target === els.settingsButton) toggleSettingsPanel();
        else restorePanel();
      }
      return;
    }
    // The restore badge lives outside the panel: its keys are never navigation.
    // F8/F9/E are global controls (minimize is visual only) and must stay live
    // in the normal minimized state where the badge holds focus. Everything
    // else stays badge-native: Space/Enter activate it above, arrows are not
    // navigation intent.
    var badgeTarget = isRestoreBadgeTarget(target);
    if (badgeTarget && event.key !== 'F8' && event.key !== 'F9' &&
        event.key !== 'e' && event.key !== 'E') return;
    // Escape is panel-owned even when focus sits in one of our form fields, and
    // even on every auto-repeat of a held key. WhatsApp listens for Escape at
    // the window: if only the first press were consumed, a held Escape would
    // propagate to WhatsApp and silently close the chat. Two defenses:
    //   (a) the first press restores focus to a stable in-panel disclosure
    //       instead of blurring to <body>;
    //   (b) a short global grace consumes repeats even if focus DID move off
    //       the panel. A deliberate fresh Escape outside the panel ends grace.
    // This stays ABOVE the global repeat guard; F8/F9/E and every other key
    // remain repeat-suppressed below it.
    if (event.key === 'Escape') {
      var graceActive = now < escapeGraceUntil;
      if (graceActive && repeated) {
        event.preventDefault();
        if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation();
        return;
      }
      if (inPanel(target)) {
        if (!repeated) escapeGraceUntil = now + ESCAPE_GRACE_MS;
        event.preventDefault();
        if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation();
        if (!repeated) {
          if (els.logPanel && els.logPanel.contains && els.logPanel.contains(target)) {
            closeLogPanel();
            return; // closeLogPanel() already focuses the Log disclosure
          }
          if (els.subPanel && els.subPanel.contains && els.subPanel.contains(target)) closeSubPanel();
          if (els.settingsPanel && els.settingsPanel.contains && els.settingsPanel.contains(target)) closeSettingsPanel();
          focusStablePanelControl(target);
        }
        return;
      }
      if (graceActive && !repeated) escapeGraceUntil = 0; // deliberate press, let WhatsApp see it
    }
    if (repeated && isActivationKey(event.key) && inPanel(target) &&
        String((target && (target.tag || target.tagName)) || '').toUpperCase() === 'BUTTON') {
      // Held Enter/Space on ANY panel button would otherwise generate repeated
      // native clicks (addTrustedButton only checks isTrusted, not repeat).
      event.preventDefault();
      if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation();
      return;
    }
    if (repeated) return; // trusted only, no key repeat for every other control
    // Typing in a field never toggles or focuses the panel controls.
    if (isPanelFormTarget(target) || isEditableTarget(event) ||
        (target && /^(INPUT|TEXTAREA|SELECT)$/i.test(String(target.tag || target.tagName || '')))) return;
    if (event.key === 'F8') {
      if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
      event.preventDefault();
      toggleEnabled();
    } else if (event.key === 'F9') {
      if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
      event.preventDefault();
      // A minimized panel is display:none, so a real browser refuses focus.
      // Restore it first; the already-restored path stays a focus-only gesture.
      if (state.minimized) restorePanel();
      if (els.enableButton && els.enableButton.focus) els.enableButton.focus();
    } else if ((event.key === 'e' || event.key === 'E') && (inPanel(target) || badgeTarget)) {
      // Same modifier discipline as F8/F9: a shortcut with a modifier belongs
      // to the browser, and a focused control consumes plain E itself. The
      // restore badge is the one out-of-panel target allowed to arm: it has no
      // native E meaning, while other buttons/fields keep consuming plain E.
      if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
      var eTag = String((target && (target.tag || target.tagName)) || '').toUpperCase();
      if (!badgeTarget && (eTag === 'BUTTON' || eTag === 'SELECT' ||
          eTag === 'INPUT' || eTag === 'TEXTAREA')) return;
      event.preventDefault();
      enable();
    } else if (NAV_KEYS.indexOf(event.key) !== -1 && !inPanel(target) && !isEditableTarget(event)) {
      notifyNavigationIntent('keyboard-navigation');
    }
  }

  var ACTIONS = {
    enable: enable,
    disable: disable,
    secret: promptForSecret,
    models: toggleSubPanel,
    closeModels: closeSubPanel,
    log: toggleLogPanel,
    closeLog: closeLogPanel,
    clearLog: clearLog,
    settings: toggleSettingsPanel,
    minimize: minimizePanel,
    testMessage: sendTestMessage,
    sessionReset: resetSession
  };
  function onButtonClick(event, action) {
    if (!isTrusted(event)) return; // reject synthetic clicks
    if (ACTIONS[action]) ACTIONS[action]();
  }
  function setClass(el, value) {
    if (el && el.setAttribute) el.setAttribute('class', value);
  }
  function addTrustedButton(parent, label, handler, className, title) {
    var button = document.createElement('button');
    button.setAttribute('data-waar-ui', '');
    if (className) setClass(button, className);
    if (title) button.setAttribute('title', title);
    button.type = 'button';
    button.tabIndex = 0; // native Tab navigation is preserved
    button.textContent = label;
    button.addEventListener('click', function (event) {
      if (!isTrusted(event)) return;
      if (event && event.repeat) return; // a held key must never activate twice
      handler();
    });
    parent.appendChild(button);
    return button;
  }
  function addButton(parent, label, action, className, title) {
    return addTrustedButton(parent, label, function () {
      if (ACTIONS[action]) ACTIONS[action]();
    }, className, title);
  }
  function addField(parent, labelText, inputType, saveLabel, saveHandler) {
    var wrap = document.createElement('div');
    wrap.setAttribute('data-waar-ui', '');
    setClass(wrap, 'waar-secret');
    var label = document.createElement('label');
    label.setAttribute('data-waar-ui', '');
    setClass(label, 'waar-label');
    label.textContent = labelText;
    var input = document.createElement('input');
    input.setAttribute('data-waar-ui', '');
    setClass(input, 'waar-input');
    input.type = inputType;
    input.tabIndex = 0;
    input.setAttribute('autocomplete', 'off');
    input.setAttribute('spellcheck', 'false');
    label.appendChild(input);
    wrap.appendChild(label);
    addTrustedButton(wrap, saveLabel, function () { saveHandler(input.value); }, 'waar-pill');
    parent.appendChild(wrap);
    return { wrap: wrap, input: input };
  }

  // Number inputs for the settings disclosure. No save button is embedded:
  // both fields share a single explicit Save settings action.
  function addNumberField(parent, labelText, min, max, value) {
    var wrap = document.createElement('div');
    wrap.setAttribute('data-waar-ui', '');
    setClass(wrap, 'waar-parts');
    var label = document.createElement('label');
    label.setAttribute('data-waar-ui', '');
    setClass(label, 'waar-label');
    label.textContent = labelText;
    var input = document.createElement('input');
    input.setAttribute('data-waar-ui', '');
    setClass(input, 'waar-input');
    input.type = 'number';
    input.tabIndex = 0;
    input.setAttribute('autocomplete', 'off');
    input.setAttribute('spellcheck', 'false');
    input.setAttribute('min', String(min));
    input.setAttribute('max', String(max));
    input.value = String(value);
    label.appendChild(input);
    wrap.appendChild(label);
    parent.appendChild(wrap);
    return { wrap: wrap, input: input };
  }

  // A real checkbox in the settings disclosure. Its change handler only
  // persists the preference; it never cancels work already in flight.
  function addCheckboxField(parent, labelText, checked, handler) {
    var wrap = document.createElement('div');
    wrap.setAttribute('data-waar-ui', '');
    setClass(wrap, 'waar-check');
    var label = document.createElement('label');
    label.setAttribute('data-waar-ui', '');
    setClass(label, 'waar-label');
    label.textContent = labelText;
    var input = document.createElement('input');
    input.setAttribute('data-waar-ui', '');
    setClass(input, 'waar-check-input');
    input.type = 'checkbox';
    input.checked = !!checked;
    input.tabIndex = 0;
    input.addEventListener('change', function () { handler(input.checked); });
    label.appendChild(input);
    wrap.appendChild(label);
    parent.appendChild(wrap);
    return { wrap: wrap, input: input };
  }

  // One read-only chip is the whole UI indicator: AI ON/OFF plus the contact.
  function syncModeUI(view) {
    if (!els.panel || !els.modeChip) return;
    setClass(els.modeChip, 'waar-chip ' + (view.paused ? 'waar-chip-off' : 'waar-chip-live'));
    var contact = view.recipient ? (view.name || '+' + view.recipient) : 'none';
    els.modeChip.textContent = (view.paused ? 'AI: OFF' : 'AI: ON') + ' · To: ' + contact;
    // The reset control is only available when paired AND a contact is bound.
    if (els.resetButton) els.resetButton.disabled = !view.resetEnabled;
  }

  function replaceOptions(select, options) {
    if (!select) return;
    while (select.children && select.children.length) select.removeChild(select.children[0]);
    for (var i = 0; i < options.length; i++) {
      var option = document.createElement('option');
      option.setAttribute('data-waar-ui', '');
      option.value = options[i].value;
      option.textContent = options[i].label;
      select.appendChild(option);
    }
  }
  function populateModelSelect() {
    if (!els.modelSelect) return;
    var options = [{ value: '', label: 'Default' }];
    for (var slug in state.modelMeta) {
      if (!Object.prototype.hasOwnProperty.call(state.modelMeta, slug)) continue;
      var m = state.modelMeta[slug];
      options.push({ value: m.slug, label: m.displayName + ' — ' + m.slug });
    }
    replaceOptions(els.modelSelect, options);
    els.modelSelect.value = state.model || '';
    populateEffortSelect();
  }
  function populateEffortSelect() {
    if (!els.effortSelect) return;
    var meta = state.model ? state.modelMeta[state.model] : null;
    var options = [{ value: '', label: 'Default' }];
    if (meta) {
      for (var i = 0; i < meta.efforts.length; i++) {
        options.push({ value: meta.efforts[i], label: meta.efforts[i] });
      }
    }
    replaceOptions(els.effortSelect, options);
    els.effortSelect.disabled = !meta || !meta.efforts.length;
    els.effortSelect.value = (!els.effortSelect.disabled && state.effort) ? state.effort : '';
  }
  function onModelChange() {
    var slug = els.modelSelect ? String(els.modelSelect.value || '') : '';
    var meta = slug ? state.modelMeta[slug] : null;
    state.model = meta ? slug : '';
    state.provider = meta ? meta.provider : '';
    state.effort = '';
    gmSet(MODEL_KEY, state.model);
    gmSet(PROVIDER_KEY, state.provider);
    gmSet(EFFORT_KEY, '');
    cancelPending('model-changed');
    populateEffortSelect();
    render();
  }
  function onEffortChange() {
    var value = els.effortSelect ? String(els.effortSelect.value || '') : '';
    var meta = state.model ? state.modelMeta[state.model] : null;
    if (value && (!meta || meta.efforts.indexOf(value) === -1)) value = ''; // fail closed
    state.effort = value;
    gmSet(EFFORT_KEY, value);
    cancelPending('effort-changed');
    render();
  }
  function syncSubPanelControls() {
    if (!els.modelSelect || !els.effortSelect) return;
    if (state.modelsUnavailable || !readSecret()) {
      replaceOptions(els.modelSelect, [{ value: '', label: 'Default' }]);
      els.modelSelect.disabled = true;
      els.modelSelect.value = '';
      replaceOptions(els.effortSelect, [{ value: '', label: 'Default' }]);
      els.effortSelect.disabled = true;
      els.effortSelect.value = '';
      return;
    }
    els.modelSelect.disabled = false;
    populateModelSelect();
  }
  function openSubPanel() {
    if (!els.subPanel) return;
    // Inline display wins over the stylesheet rule, so the disclosure works
    // in both states (AI OFF / AI ON) and even before pairing.
    els.subPanel.style.display = 'flex';
    state.subPanelOpen = true;
    if (readSecret()) fetchModels();
    else modelsFailed(); // still open, with empty/disabled selects and a clear status
    syncSubPanelControls();
    if (els.modelSelect && !els.modelSelect.disabled && els.modelSelect.focus) els.modelSelect.focus();
    else if (els.closeButton && els.closeButton.focus) els.closeButton.focus();
    render();
  }
  function closeSubPanel() {
    if (!els.subPanel) return;
    els.subPanel.style.display = 'none';
    state.subPanelOpen = false;
    render();
  }
  function toggleSubPanel() {
    if (state.subPanelOpen) closeSubPanel();
    else openSubPanel();
  }

  // Settings share one disclosure: the fields always mirror the persisted
  // values, including after a programmatic change or a rejected Save.
  function syncSettingsFields() {
    if (els.batchInput) els.batchInput.value = String(state.batchDelaySeconds);
    if (els.splitInput) els.splitInput.value = String(state.splitCount);
    if (els.respondToLastInput) els.respondToLastInput.checked = state.respondToLast;
  }
  function saveSettings() {
    // Read both fields first: syncing inside a setter must not clobber the
    // other unsaved value before it is validated.
    var delayValue = els.batchInput ? els.batchInput.value : '';
    var partsValue = els.splitInput ? els.splitInput.value : '';
    if (setBatchDelay(delayValue)) setSplitCount(partsValue);
    syncSettingsFields();
  }
  function openSettingsPanel() {
    if (!els.settingsPanel) return;
    els.settingsPanel.style.display = 'flex';
    state.settingsOpen = true;
    syncSettingsFields();
    render();
  }
  function closeSettingsPanel() {
    if (!els.settingsPanel) return;
    els.settingsPanel.style.display = 'none';
    state.settingsOpen = false;
    render();
  }
  function toggleSettingsPanel() {
    if (state.settingsOpen) closeSettingsPanel();
    else openSettingsPanel();
  }

  // Minimize is visual only. It never touches AI state, batches, generation or
  // navigation intent; it just collapses the panel into a bottom-right badge.
  function minimizePanel() {
    if (state.minimized) return;
    state.minimized = true;
    if (els.panel) els.panel.style.display = 'none';
    if (els.restoreBadge) {
      els.restoreBadge.style.display = 'flex';
      if (els.restoreBadge.focus) els.restoreBadge.focus();
    }
  }
  function restorePanel() {
    if (!state.minimized) return;
    state.minimized = false;
    if (els.panel) els.panel.style.display = ''; // original inline position/state
    if (els.restoreBadge) {
      els.restoreBadge.style.display = 'none';
      if (els.restoreBadge.blur) els.restoreBadge.blur();
    }
    if (els.minimizeButton && els.minimizeButton.focus) els.minimizeButton.focus();
  }

  function installUI() {
    if (typeof document === 'undefined' || !document.body || !document.createElement) return;
    var style = document.createElement('style');
    style.id = 'waar-panel-style';
    style.setAttribute('data-waar-ui', '');
    style.textContent = [
      '[data-waar-ui] { color:#f6faff; box-sizing:border-box; }',
      '[data-waar-ui] button { font:inherit; cursor:pointer; }',
      '[data-waar-ui] button:focus { color:#ffffff; outline:2px solid #9ad1ff; outline-offset:2px; }',
      '[data-waar-ui] input:focus { outline:none; }',
      '.waar-panel {',
      '  position:fixed; top:16px; right:16px; z-index:2147483647;',
      '  width:320px; max-width:calc(100vw - 32px); display:flex; flex-direction:column; gap:10px;',
      '  padding:14px; border-radius:16px; border:1px solid transparent;',
      '  background:linear-gradient(155deg, rgba(18,26,40,.94), rgba(9,13,21,.88)) padding-box,',
      '    linear-gradient(135deg, #5aa9ff, #a06bff 52%, #2fd39b) border-box;',
      '  backdrop-filter:blur(14px) saturate(140%); -webkit-backdrop-filter:blur(14px) saturate(140%);',
      '  box-shadow:0 20px 55px rgba(0,0,0,.55), 0 4px 12px rgba(0,0,0,.35),',
      '    inset 0 1px 0 rgba(255,255,255,.09);',
      '  font:12px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif;',
      '  transition:box-shadow .18s ease;',
      '}',
      '.waar-header { order:-1; display:flex; align-items:center; justify-content:space-between; gap:8px; }',
      '.waar-title { font-size:10px; font-weight:700; letter-spacing:.18em;',
      '  text-transform:uppercase; color:#a9c2e0; }',
      '.waar-version { font-size:10px; letter-spacing:.08em; color:#7f97b5; }',
      '.waar-status { font-size:11px; line-height:1.5; color:#e3edf9; white-space:pre-line;',
      '  max-height:132px; overflow:auto; padding:8px 10px; border-radius:10px;',
      '  background:rgba(255,255,255,.045); border:1px solid rgba(255,255,255,.08); }',
      '.waar-chips { display:flex; flex-wrap:wrap; gap:6px; }',
      '.waar-chip { display:inline-block; padding:3px 9px; border-radius:999px; font-size:10px;',
      '  font-weight:700; letter-spacing:.04em; color:#dbe8f8; background:rgba(255,255,255,.07);',
      '  border:1px solid rgba(255,255,255,.14); }',
      '.waar-chip-live { color:#9df3c6; background:rgba(47,211,155,.16);',
      '  border-color:rgba(47,211,155,.5); }',
      '.waar-chip-off { color:#94a7bf; background:rgba(255,255,255,.05); }',
      '.waar-actions { display:flex; gap:8px; }',
      '.waar-actions .waar-pill { flex:1; }',
      '.waar-pill { border:1px solid rgba(255,255,255,.16) !important; border-radius:999px;',
      '  padding:7px 13px; background:rgba(255,255,255,.07) !important; color:#eaf3ff !important;',
      '  font-size:11px; font-weight:700; transition:filter .16s ease, transform .16s ease; }',
      '.waar-pill:hover { filter:brightness(1.12); transform:translateY(-1px); }',
      '.waar-pill-primary { background:linear-gradient(135deg, #2f80ff, #5b6dff) !important;',
      '  border-color:rgba(255,255,255,.32) !important; color:#ffffff !important;',
      '  box-shadow:0 6px 18px rgba(47,128,255,.35); }',
      '.waar-pill-danger { background:rgba(255,86,99,.14) !important;',
      '  border-color:rgba(255,86,99,.5) !important; color:#ffc4ca !important; }',
      '.waar-secret { display:flex; flex-direction:column; gap:6px; padding-top:6px;',
      '  border-top:1px solid rgba(255,255,255,.08); }',
      '.waar-label { display:block; font-size:10px; font-weight:700; letter-spacing:.14em;',
      '  text-transform:uppercase; color:#9fb6d4; }',
      '.waar-secret .waar-label input { display:block; width:100%; margin-top:6px; padding:8px 10px;',
      '  border-radius:10px; border:1px solid rgba(255,255,255,.17); background:rgba(4,8,14,.7);',
      '  color:#ffffff; font-size:12px; transition:border-color .16s ease, box-shadow .16s ease; }',
      '.waar-secret .waar-label input:focus { border-color:#5aa9ff;',
      '  box-shadow:0 0 0 3px rgba(90,169,255,.25); }',
      '.waar-secret .waar-pill { align-self:flex-end; padding:6px 14px; }',
      '.waar-parts { display:flex; flex-direction:column; gap:6px; padding-top:6px;',
      '  border-top:1px solid rgba(255,255,255,.08); }',
      '.waar-parts input { display:block; width:100%; margin-top:6px; padding:8px 10px;',
      '  border-radius:10px; border:1px solid rgba(255,255,255,.17); background:rgba(4,8,14,.7);',
      '  color:#ffffff; font-size:12px; transition:border-color .16s ease, box-shadow .16s ease; }',
      '.waar-parts input:focus { border-color:#5aa9ff; box-shadow:0 0 0 3px rgba(90,169,255,.25); }',
      '.waar-check { display:flex; align-items:center; padding-top:6px;',
      '  border-top:1px solid rgba(255,255,255,.08); }',
      '.waar-check .waar-label { display:flex; align-items:center; gap:8px; cursor:pointer;',
      '  text-transform:none; letter-spacing:.02em; color:#e3edf9; }',
      '.waar-check input { width:16px; height:16px; margin:0; accent-color:#5aa9ff; cursor:pointer; }',
      '.waar-disclosure { align-self:flex-start; padding:5px 11px; font-size:10px; }',
      '.waar-subpanel { display:none; flex-direction:column; gap:8px; padding:10px;',
      '  border-radius:12px; background:rgba(4,8,14,.55); border:1px solid rgba(255,255,255,.12);',
      '  box-shadow:inset 0 1px 0 rgba(255,255,255,.05); }',
      '.waar-subpanel .waar-label { margin-bottom:4px; }',
      '.waar-subpanel select { display:block; width:100%; padding:7px 9px; border-radius:9px;',
      '  border:1px solid rgba(255,255,255,.17); background:rgba(8,14,22,.95); color:#ffffff;',
      '  font:12px/1.4 system-ui, sans-serif;',
      '  transition:border-color .16s ease, box-shadow .16s ease; }',
      '.waar-subpanel select:focus { outline:none; border-color:#5aa9ff;',
      '  box-shadow:0 0 0 3px rgba(90,169,255,.25); }',
      '.waar-subpanel select:disabled { color:#8597ad; background:rgba(8,14,22,.6); cursor:not-allowed; }',
      '.waar-subclose { align-self:flex-end; padding:4px 12px; font-size:10px; }',
      '.waar-settings-panel { display:none; flex-direction:column; gap:8px; padding:10px;',
      '  border-radius:12px; background:rgba(4,8,14,.55); border:1px solid rgba(255,255,255,.12);',
      '  box-shadow:inset 0 1px 0 rgba(255,255,255,.05); }',
      '.waar-settings-panel .waar-pill { align-self:flex-end; padding:5px 12px; font-size:10px; }',
      '.waar-restore { position:fixed; right:16px; bottom:16px; z-index:2147483647;',
      '  display:none; padding:11px 16px; border-radius:999px; font-size:11px; font-weight:700;',
      '  border:1px solid rgba(255,255,255,.32) !important; color:#ffffff !important;',
      '  background:linear-gradient(135deg, #2f80ff, #5b6dff) !important;',
      '  box-shadow:0 12px 34px rgba(0,0,0,.5); }',
      '.waar-log { display:none; flex-direction:column; gap:6px; max-height:220px; overflow:auto;',
      '  padding:10px; border-radius:12px; background:rgba(3,7,12,.82);',
      '  border:1px solid rgba(255,255,255,.14); font:10px/1.45 ui-monospace,monospace;',
      '  color:#c7d6e6; white-space:pre-line; }',
      '.waar-log-body { white-space:pre-line; overflow-wrap:anywhere; }',
      '.waar-log .waar-pill { align-self:flex-end; padding:4px 10px; font-size:10px; }',
      '@media (prefers-reduced-motion: reduce) {',
      '  [data-waar-ui], [data-waar-ui] * { transition:none !important; animation:none !important; }',
      '}'
    ].join('');
    var panel = document.createElement('div');
    panel.setAttribute('data-waar-ui', '');
    setClass(panel, 'waar-panel');
    panel.setAttribute('role', 'group');
    panel.setAttribute('data-waar-build', BUILD); // visible-independent live build marker
    panel.setAttribute('aria-label', 'Auto-reply controls v' + BUILD);
    Object.assign(panel.style, {
      position: 'fixed', top: '16px', right: '16px', zIndex: '2147483647',
      maxWidth: 'calc(100vw - 32px)'
    });
    var status = document.createElement('div');
    status.setAttribute('data-waar-ui', '');
    setClass(status, 'waar-status');
    status.setAttribute('aria-live', 'polite');
    if (document.head && document.head.appendChild &&
        !(document.querySelector && document.querySelector('#waar-panel-style'))) {
      document.head.appendChild(style);
    }
    panel.appendChild(status); // aria-live status stays the first panel child
    els.status = status;

    var header = document.createElement('div');
    header.setAttribute('data-waar-ui', '');
    setClass(header, 'waar-header');
    var title = document.createElement('span');
    title.setAttribute('data-waar-ui', '');
    setClass(title, 'waar-title');
    title.textContent = 'Auto-reply';
    var version = document.createElement('span');
    version.setAttribute('data-waar-ui', '');
    setClass(version, 'waar-version');
    version.textContent = 'v' + BUILD;
    header.appendChild(title);
    header.appendChild(version);
    panel.appendChild(header);

    var chips = document.createElement('div');
    chips.setAttribute('data-waar-ui', '');
    setClass(chips, 'waar-chips');
    function chip(text) {
      var node = document.createElement('span');
      node.setAttribute('data-waar-ui', '');
      setClass(node, 'waar-chip');
      node.textContent = text;
      chips.appendChild(node);
      return node;
    }
    els.modeChip = chip('AI: OFF · To: none');
    panel.appendChild(chips);

    var actions = document.createElement('div');
    actions.setAttribute('data-waar-ui', '');
    setClass(actions, 'waar-actions');
    els.enableButton = addButton(actions, 'Enable for this contact', 'enable',
      'waar-pill waar-pill-primary', 'Focused by F9; press E to enable (F8 toggles)');
    addButton(actions, 'Disable', 'disable', 'waar-pill waar-pill-danger');
    els.minimizeButton = addButton(actions, 'Minimize', 'minimize', 'waar-pill',
      'Collapse the panel to a badge; AI state is unchanged');
    panel.appendChild(actions);

    var testActions = document.createElement('div');
    testActions.setAttribute('data-waar-ui', '');
    setClass(testActions, 'waar-actions');
    els.testButton = addButton(testActions, 'Test Mesajı Yolla', 'testMessage', 'waar-pill',
      'Simulate one incoming "Merhaba nasılsınız?" message from the selected contact');
    panel.appendChild(testActions);

    var resetActions = document.createElement('div');
    resetActions.setAttribute('data-waar-ui', '');
    setClass(resetActions, 'waar-actions');
    els.resetButton = addButton(resetActions, 'Session reset', 'sessionReset', 'waar-pill',
      'Clear this contact\'s session memory once; memory then rebuilds normally');
    els.resetButton.disabled = !canResetSession();
    panel.appendChild(resetActions);

    els.logButton = addButton(panel, 'Log', 'log', 'waar-pill waar-disclosure',
      'Open the internal diagnostic log');
    var logPanel = document.createElement('div');
    logPanel.setAttribute('data-waar-ui', '');
    setClass(logPanel, 'waar-log');
    logPanel.style.display = 'none';
    els.logClearButton = addTrustedButton(logPanel, 'Clear log', clearLog, 'waar-pill waar-subclose');
    els.logCloseButton = addTrustedButton(logPanel, 'Close', closeLogPanel, 'waar-pill waar-subclose');
    els.logBody = document.createElement('div');
    els.logBody.setAttribute('data-waar-ui', '');
    setClass(els.logBody, 'waar-log-body');
    logPanel.appendChild(els.logBody);
    els.logPanel = logPanel;
    renderLog();
    panel.appendChild(logPanel);

    els.secretField = addField(panel, 'Companion pairing secret', 'password', 'Save secret',
      function (value) {
        // Never leave the typed secret in the page after a successful save.
        if (setSecret(value) && els.secretInput) els.secretInput.value = '';
      });
    els.secretWrap = els.secretField.wrap;
    els.secretInput = els.secretField.input;

    // Ayarlar sits next to Model & effort and hides both persisted settings
    // behind one compact disclosure. Enable/Disable stay the primary controls.
    els.settingsButton = addButton(panel, 'Ayarlar', 'settings', 'waar-pill waar-disclosure',
      'Set the batch delay and the number of reply parts');
    var settingsPanel = document.createElement('div');
    settingsPanel.setAttribute('data-waar-ui', '');
    setClass(settingsPanel, 'waar-settings-panel');
    settingsPanel.style.display = 'none'; // closed by default
    els.batchField = addNumberField(settingsPanel, 'Delay (seconds)', 0, MAX_BATCH_DELAY,
      state.batchDelaySeconds);
    els.batchWrap = els.batchField.wrap;
    els.batchInput = els.batchField.input;
    els.splitField = addNumberField(settingsPanel, 'Parts (1–3)', 1, MAX_SPLIT_COUNT,
      state.splitCount);
    els.splitWrap = els.splitField.wrap;
    els.splitInput = els.splitField.input;
    els.settingsSaveButton = addTrustedButton(settingsPanel, 'Save settings', saveSettings,
      'waar-pill', 'Save the delay and parts values');
    // Last in the disclosure so the existing Delay/Parts fields keep their
    // order. The preference applies at the next Enable, not immediately.
    els.respondToLastField = addCheckboxField(settingsPanel, 'Respond to last message sent',
      state.respondToLast, setRespondToLast);
    els.respondToLastInput = els.respondToLastField.input;
    els.settingsPanel = settingsPanel;
    panel.appendChild(settingsPanel);

    els.disclosureButton = addButton(panel, 'Model & effort', 'models', 'waar-pill waar-disclosure',
      'Choose an optional companion model and effort');
    var subPanel = document.createElement('div');
    subPanel.setAttribute('data-waar-ui', '');
    setClass(subPanel, 'waar-subpanel');
    subPanel.style.display = 'none'; // closed by default, opened by the disclosure
    function subLabel(text) {
      var label = document.createElement('label');
      label.setAttribute('data-waar-ui', '');
      setClass(label, 'waar-label');
      label.textContent = text;
      return label;
    }
    var modelLabel = subLabel('Model');
    els.modelSelect = document.createElement('select');
    els.modelSelect.setAttribute('data-waar-ui', '');
    els.modelSelect.tabIndex = 0;
    modelLabel.appendChild(els.modelSelect);
    subPanel.appendChild(modelLabel);
    var effortLabel = subLabel('Effort');
    els.effortSelect = document.createElement('select');
    els.effortSelect.setAttribute('data-waar-ui', '');
    els.effortSelect.tabIndex = 0;
    effortLabel.appendChild(els.effortSelect);
    subPanel.appendChild(effortLabel);
    els.closeButton = addTrustedButton(subPanel, 'Close', closeSubPanel, 'waar-pill waar-subclose');
    els.modelSelect.addEventListener('change', onModelChange);
    els.effortSelect.addEventListener('change', onEffortChange);
    populateModelSelect();
    populateEffortSelect();
    els.subPanel = subPanel;
    panel.appendChild(subPanel);

    document.body.appendChild(panel);
    els.panel = panel;

    // The restore badge is a sibling of the panel, not a child: it is keyboard
    // focusable and excluded from global navigation-key handling in onKey.
    els.restoreBadge = addTrustedButton(document.body, 'Auto-reply panelini geri aç',
      restorePanel, 'waar-restore', 'Restore the auto-reply panel');
    els.restoreBadge.style.display = 'none';

    // Capture at window, before WhatsApp's document/target listeners, so a
    // panel-owned key can be fully consumed. The vm test harness has no window.
    if (typeof window !== 'undefined' && window.addEventListener) {
      window.addEventListener('keydown', onKey, true);
    } else {
      document.addEventListener('keydown', onKey, true);
    }
    document.addEventListener('input', function (event) {
      if (isEditableTarget(event)) notifyComposerActivity(event.target.textContent || '');
    }, true);
    document.addEventListener('keydown', function (event) {
      if (isEditableTarget(event) && event.key && event.key.length === 1 &&
          !event.ctrlKey && !event.altKey && !event.metaKey && !state.composing) {
        notifyComposerActivity(true);
      }
    }, true);
    document.addEventListener('compositionstart', function (event) {
      if (isEditableTarget(event)) notifyComposition('start');
    }, true);
    document.addEventListener('compositionend', function (event) {
      if (isEditableTarget(event)) notifyComposition('end');
    }, true);
    document.addEventListener('beforeinput', function (event) {
      if (isEditableTarget(event)) notifyBeforeInput();
    }, true);
    document.addEventListener('pointerdown', function (event) {
      if (isTrusted(event) && isChatListTarget(event.target)) notifyNavigationIntent('pointer-navigation');
    }, true);
    document.addEventListener('click', function (event) {
      if (isTrusted(event) && isChatListTarget(event.target)) notifyNavigationIntent('click-navigation');
    }, true);
    if (window.addEventListener) {
      window.addEventListener('popstate', function () { notifyNavigationIntent('history-transition'); });
      window.addEventListener('hashchange', function () { notifyNavigationIntent('history-transition'); });
    }
  }

  function startObservers() {
    if (typeof MutationObserver !== 'function' || typeof document === 'undefined' || !document.body) return;
    var observer = new MutationObserver(function (records) {
      for (var i = 0; i < records.length; i++) {
        var target = records[i] && records[i].target;
        if (target && target.nodeType === 1 && typeof target.closest === 'function' &&
            target.closest('[data-waar-ui]')) continue;
        detectTransition();
        scan();
        return;
      }
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true });
  }

  var api = {
    state: state,
    dom: browserDom,
    enable: enable,
    disable: disable,
    ensureConversationId: ensureConversationId,
    validConversationId: validConversationId,
    toggleEnabled: toggleEnabled,
    togglePause: togglePause,
    sendTestMessage: sendTestMessage,
    setAvailability: setAvailability,
    setBatchDelay: setBatchDelay,
    setSplitCount: setSplitCount,
    setRespondToLast: setRespondToLast,
    catchUpLastMessage: catchUpLastMessage,
    sendParts: sendParts,
    enqueueMessage: enqueueMessage,
    flushBatch: flushBatch,
    setSecret: setSecret,
    saveSecret: setSecret,
    promptForSecret: promptForSecret,
    fetchModels: fetchModels,
    toggleSubPanel: toggleSubPanel,
    applyCatalog: applyCatalog,
    normalizeCatalog: normalizeCatalog,
    openSubPanel: openSubPanel,
    closeSubPanel: closeSubPanel,
    toggleSettingsPanel: toggleSettingsPanel,
    openSettingsPanel: openSettingsPanel,
    closeSettingsPanel: closeSettingsPanel,
    saveSettings: saveSettings,
    minimizePanel: minimizePanel,
    restorePanel: restorePanel,
    cancelText: cancelText,
    onModelChange: onModelChange,
    onEffortChange: onEffortChange,
    buildReplyPayload: buildReplyPayload,
    seedMessages: seedMessages,
    seedContext: seedContext,
    notifyComposerActivity: notifyComposerActivity,
    notifyComposition: notifyComposition,
    notifyBeforeInput: notifyBeforeInput,
    notifyNavigationIntent: notifyNavigationIntent,
    detectTransition: detectTransition,
    scan: scan,
    cancelPending: cancelPending,
    resolveIdentity: resolveIdentity,
    parseRowTimestamp: parseRowTimestamp,
    rowDirection: rowDirection,
    stampDirection: stampDirection,
    deliverKey: onKey,
    deliverClick: onButtonClick,
    render: render
  };

  installUI();
  startObservers();
  render();

  /*__WAAR_TEST_HOOK__*/
})();
