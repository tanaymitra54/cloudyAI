'use strict';

// Which utterance should ⌘J answer?
//
// The failure this replaces: after an utterance closes, the live partial is
// cleared and the final has not landed in `turns` yet. For 200 ms – 1.5 s the
// only thing visible is an older question, so the picker walked backwards and
// answered the wrong one. It also glued the live partial onto that older
// question, producing "Q1 Q2" as if it were a single ask.
//
// Two rules fix it:
//   1. Text that is still in flight (pending final, or live partial) is the
//      subject on its own — never concatenated with a committed turn.
//   2. Otherwise the newest recent turn *is* the subject, even when it scores
//      below the question threshold or looks like narration. A filter here is
//      how the picker ended up answering a stale question.
//
// Merging is only for split fragments of the same sentence, and only backwards.

const { wordCount } = require('./detection');

const MAX_TEXT = 2000;
const MAX_MERGED_TURNS = 3;
const FRAGMENT_GAP_MS = 4000;
const FRAGMENT_MAX_CHARS = 400;

/** A turn is usable only when it has text and a numeric timestamp. */
function isUsableTurn(turn) {
  return (
    turn &&
    typeof turn.text === 'string' &&
    turn.text.trim() !== '' &&
    Number.isFinite(turn.at)
  );
}

function clean(text) {
  return String(text || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_TEXT)
    .trim();
}

/** Terminal punctuation means the sentence is finished; the next turn is a new one. */
function endsCleanly(text) {
  return /[.?!]\s*$/.test(text);
}

/**
 * Newest in-flight text, if it is substantial enough to stand alone.
 * Returns null when there is nothing in flight (or only a fragment).
 */
function pickInFlight({ pendingText, partial, speaking, now }) {
  const pending = clean(pendingText);
  if (pending && wordCount(pending) >= 2) {
    return { text: pending, source: 'pending', utteranceId: null, at: now };
  }

  if (!speaking && !pending) return null;

  const live = clean(partial);
  if (live && wordCount(live) >= 2) {
    return { text: live, source: 'partial', utteranceId: null, at: now };
  }
  return null;
}

/**
 * Newest recent turn, with contiguous fragments of the same sentence merged on.
 * Never walks past a stale newest turn to find a better-scoring older one.
 */
function pickFromTurns({ turns, now, maxAgeMs }) {
  const recent = turns
    // Assistant answers are context, never the next question.
    .filter((t) => isUsableTurn(t) && (t.role || 'user') !== 'assistant')
    .map((t) => ({
      text: t.text.trim(),
      at: t.at,
      utteranceId: t.utteranceId ?? null,
      speaker: t.speaker ?? null,
      source: t.source || 'voice', // legacy rows are speech turns
    }))
    .sort((a, b) => a.at - b.at); // stable: equal timestamps keep input order

  if (!recent.length) return null;

  const anchor = recent[recent.length - 1];
  if (anchor.at < now - maxAgeMs) return null; // too old: nothing worth answering

  let start = recent.length - 1;
  let merged = 1;

  // Only backwards, only across a short gap, only into an unfinished sentence,
  // only up to three utterances total, and only between speech fragments.
  // A typed or screenshot question is already complete and never merges.
  while (start > 0 && merged < MAX_MERGED_TURNS) {
    const prev = recent[start - 1];
    const current = recent[start];
    if (current.source !== 'voice' || prev.source !== 'voice') break;
    if (current.at - prev.at >= FRAGMENT_GAP_MS) break;
    if (prev.text.length >= FRAGMENT_MAX_CHARS) break;
    if (endsCleanly(prev.text)) break;
    start -= 1;
    merged += 1;
  }

  const text = clean(
    recent
      .slice(start)
      .map((t) => t.text)
      .join(' ')
  );

  return {
    text,
    source: 'turn',
    utteranceId: anchor.utteranceId,
    speaker: anchor.speaker,
    at: anchor.at,
  };
}

/**
 * The newest question ⌘J should answer.
 *
 * @param {object} opts
 * @param {Array<{text: string, at: number, utteranceId?: string}>} [opts.turns]
 * @param {string} [opts.partial]      live caption, not yet committed
 * @param {string} [opts.pendingText]  final transcript waiting to be committed
 * @param {boolean} [opts.speaking]    utterance currently open
 * @param {number} [opts.now]
 * @param {number} [opts.maxAgeMs]
 * @returns {{text: string, source: 'pending'|'partial'|'turn', utteranceId: string|null, at: number}|null}
 */
function pickQuestion({
  turns = [],
  partial = '',
  pendingText = '',
  speaking = false,
  now = Date.now(),
  maxAgeMs = 20000,
} = {}) {
  if (!Array.isArray(turns)) turns = [];

  const inFlight = pickInFlight({ pendingText, partial, speaking, now });
  if (inFlight) return inFlight;

  return pickFromTurns({ turns, now, maxAgeMs });
}

/**
 * What ⌘J answers when both sides of the call are transcribed: the
 * interviewer's newest speech (or a typed question), and the user's own words
 * only when there is nothing from the interviewer in the window.
 *
 * @param {object} opts
 * @param {Array<object>} [opts.turns]
 * @param {{partial?: string, pendingText?: string, speaking?: boolean}} [opts.them]
 * @param {{partial?: string, pendingText?: string, speaking?: boolean}} [opts.me]
 * @param {number} [opts.now]
 * @param {number} [opts.maxAgeMs]
 */
function pickForAnswer({ turns = [], them = {}, me = {}, now = Date.now(), maxAgeMs = 20000 } = {}) {
  if (!Array.isArray(turns)) turns = [];
  const asked = pickQuestion({ ...them, turns: turns.filter((t) => t?.speaker !== 'me'), now, maxAgeMs });
  if (asked) return { ...asked, speaker: asked.source === 'turn' ? asked.speaker ?? null : 'them' };
  const own = pickQuestion({ ...me, turns: turns.filter((t) => t?.speaker === 'me'), now, maxAgeMs });
  return own && { ...own, speaker: own.source === 'turn' ? own.speaker ?? null : 'me' };
}

function isSetId(value) {
  return value !== undefined && value !== null && value !== '';
}

// One request cannot grow without bound. memory.js folds older turns into notes
// before this cap is reached; if that fails, the oldest turns are dropped,
// because the thing being answered is always at the end.
const CONVERSATION_MAX_CHARS = 12000;

/**
 * Render one history row for the model. Role-aware rows get an explicit
 * speaker label so an earlier assistant answer can never be mistaken for a
 * new interviewer question, nor the user's own words for the interviewer's. Legacy plain rows keep their original text.
 */
function formatHistoryRow(turn) {
  const text = String(turn?.text || '').trim();
  if (!text) return '';
  const role = turn?.role;
  if (!role) return text;
  if (role === 'assistant') return `Assistant answer: ${text}`;
  const attachments = [];
  if (Array.isArray(turn.images) && turn.images.length) {
    attachments.push(
      `[${turn.images.length} screenshot${turn.images.length === 1 ? '' : 's'} attached]`
    );
  } else if (turn.source === 'screenshot') {
    attachments.push('[screenshot question]');
  }
  let label = turn.source === 'screenshot' ? 'User (screenshot)' : 'User';
  if (turn.source === 'voice' && turn.speaker === 'them') label = 'Interviewer';
  if (turn.source === 'voice' && turn.speaker === 'me') label = 'Me';
  return `${label}: ${text}${attachments.length ? ` ${attachments.join(' ')}` : ''}`;
}

/**
 * Chronological history, oldest first, newest kept when the cap is reached.
 * The current question is excluded by questionId (both its user row and any
 * earlier answer to the same row) so it appears only in the latest-question
 * block and is never duplicated.
 *
 * @param {Array<object>} turns unified user/assistant rows (plain rows still work)
 * @param {string} [trigger] legacy trigger line; dropped if it is the last row
 * @param {number} [maxChars]
 * @param {{excludeQuestionId?: string|null}} [opts]
 * @returns {string[]}
 */
function conversationFor(
  turns = [],
  trigger = '',
  maxChars = CONVERSATION_MAX_CHARS,
  { excludeQuestionId = null } = {}
) {
  if (!Array.isArray(turns)) return [];

  const rows = turns
    .filter((turn) => turn && !turn.compacted && (!excludeQuestionId || turn.questionId !== excludeQuestionId))
    .map((turn) => ({ text: formatHistoryRow(turn), raw: turn, role: turn.role }))
    .filter((row) => row.text);

  // Legacy duplicate protection for callers that do not supply question ids.
  const last = String(trigger || '').trim();
  if (!excludeQuestionId && rows.length) {
    const tail = rows[rows.length - 1];
    if (!tail.role && tail.text === last) rows.pop();
  }

  const kept = [];
  let size = 0;
  for (let i = rows.length - 1; i >= 0; i--) {
    let item = rows[i].text;
    if (item.length > maxChars) item = item.slice(0, maxChars).trimEnd();
    const next = item.length + 1;
    if (size + next > maxChars) {
      // Always keep at least the newest row (truncated if it alone is larger
      // than the cap); older rows are what get dropped.
      if (!kept.length) kept.unshift(item);
      break;
    }
    size += next;
    kept.unshift(item);
  }
  return kept;
}/**
 * True only when a busy engine is already answering this exact utterance.
 *
 * This replaces the old silent similarity block, which could suppress a new
 * (but lexically similar) question. Identity of the utterance is the signal.
 *
 * @param {object} opts
 * @param {boolean} [opts.engineBusy]
 * @param {{text?: string, at?: number, utteranceId?: string}|null} [opts.lastAnswered]
 * @param {{text?: string, at?: number, utteranceId?: string}|null} [opts.picked]
 * @returns {boolean}
 */
function shouldSkipAnswer({ engineBusy, lastAnswered, picked } = {}) {
  if (engineBusy !== true) return false;

  const answeredId = lastAnswered && lastAnswered.utteranceId;
  const pickedId = picked && picked.utteranceId;

  if (!isSetId(answeredId) || !isSetId(pickedId)) return false;
  return answeredId === pickedId;
}

module.exports = {
  pickQuestion,
  pickForAnswer,
  shouldSkipAnswer,
  conversationFor,
  formatHistoryRow,
  MAX_TEXT,
  MAX_MERGED_TURNS,
  FRAGMENT_GAP_MS,
  CONVERSATION_MAX_CHARS,
};
