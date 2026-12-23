'use strict';

// One session history for every input path (voice, typed, screenshot) and for
// the assistant's answers. Rows stay in chronological order:
//
//   { role: 'user', source: 'voice'|'typed'|'screenshot', text, at,
//     questionId, speaker?, utteranceId?, images?, live?, finalized? }
//   { role: 'assistant', source: 'assistant', text, at, questionId }
//
// A question and every answer derived from it share a questionId. The picker
// ignores assistant rows, and the prompt builder labels each role explicitly.

const MAX_HISTORY_ROWS = 300;
let sequence = 0;

function nextQuestionId(now = Date.now()) {
  sequence += 1;
  return `q-${now.toString(36)}-${sequence}`;
}

function isUserTurn(row) {
  return Boolean(row) && (row.role || 'user') === 'user' && typeof row.text === 'string';
}

function isAssistantTurn(row) {
  return Boolean(row) && row.role === 'assistant' && typeof row.text === 'string';
}

function trimHistory(history, maxRows = MAX_HISTORY_ROWS) {
  if (history.length > maxRows) history.splice(0, history.length - maxRows);
  return history;
}

function addUserTurn(history, input = {}) {
  const at = Number.isFinite(input.at) ? input.at : Date.now();
  const images = Array.isArray(input.images)
    ? input.images.filter((image) => typeof image === 'string' && image.trim())
    : [];
  const row = {
    role: 'user',
    source: input.source || (images.length ? 'screenshot' : 'typed'),
    text: String(input.text || '').trim(),
    at,
    questionId: input.questionId || nextQuestionId(at),
    speaker: input.speaker ?? null,
    utteranceId: input.utteranceId ?? null,
    images,
    live: Boolean(input.live),
    finalized: input.live ? false : true,
  };
  history.push(row);
  trimHistory(history);
  return row;
}

/** The voice row already created for this utterance, if any. */
function findVoiceTurn(history, { utteranceId, speaker = null } = {}) {
  if (utteranceId === undefined || utteranceId === null) return null;
  for (let i = history.length - 1; i >= 0; i--) {
    const row = history[i];
    if (!isUserTurn(row) || row.source !== 'voice') continue;
    if (row.utteranceId !== utteranceId) continue;
    if (speaker !== null && row.speaker !== null && row.speaker !== speaker) continue;
    return row;
  }
  return null;
}

/**
 * A final transcript either updates the row created when the live utterance was
 * answered, or appends a new voice row. It never creates a duplicate for the
 * same speaker + utteranceId.
 */
function recordVoiceFinal(history, { text, speaker = null, utteranceId = null, at = Date.now() } = {}) {
  const clean = String(text || '').trim();
  if (!clean) return null;
  const existing = findVoiceTurn(history, { utteranceId, speaker });
  if (existing) {
    existing.text = clean;
    existing.at = at;
    existing.live = false;
    existing.finalized = true;
    return existing;
  }
  return addUserTurn(history, {
    text: clean,
    source: 'voice',
    speaker,
    utteranceId,
    at,
    live: false,
    finalized: true,
  });
}

/**
 * Save one completed assistant answer. Failed, cancelled and superseded runs
 * never reach this function. Exactly one answer is kept per question.
 */
function addAssistantTurn(history, { questionId, text, at = Date.now() } = {}) {
  const clean = String(text || '').trim();
  if (!questionId || !clean) return null;
  const existing = history.find((row) => isAssistantTurn(row) && row.questionId === questionId);
  if (existing) return existing;
  const row = {
    role: 'assistant',
    source: 'assistant',
    text: clean,
    at,
    questionId,
  };
  history.push(row);
  trimHistory(history);
  return row;
}

function latestUserTurn(history) {
  for (let i = history.length - 1; i >= 0; i--) {
    if (isUserTurn(history[i]) && history[i].text.trim()) return history[i];
  }
  return null;
}

function countUserTurns(history) {
  return history.filter(isUserTurn).length;
}

/**
 * Which screenshot images to attach to the current request. The current
 * question's images come first; if there is room, images from the most recent
 * earlier screenshot turn within `recentUserTurns` are included too. This lets
 * "change it to use a hash map" see the coding problem again without resending
 * every screenshot in the session.
 */
function collectPromptImages(
  history,
  currentQuestionId,
  { maxImages = 3, recentUserTurns = 2 } = {}
) {
  const users = history.filter(isUserTurn);
  const currentIndex = users.findIndex((row) => row.questionId === currentQuestionId);
  const current = currentIndex >= 0 ? users[currentIndex] : null;
  const images = [];
  let currentCount = 0;

  if (current) {
    for (const image of current.images || []) {
      if (images.length >= maxImages) break;
      images.push(image);
      currentCount += 1;
    }
  }

  const end = currentIndex >= 0 ? currentIndex : users.length;
  const start = Math.max(0, end - recentUserTurns);
  const historyTurns = [];
  for (let i = end - 1; i >= start && images.length < maxImages; i--) {
    const row = users[i];
    if (!row.images?.length) continue;
    let added = 0;
    for (const image of row.images) {
      if (images.length >= maxImages) break;
      images.push(image);
      added += 1;
    }
    if (added) {
      historyTurns.push({ questionId: row.questionId, count: added, text: row.text });
    }
  }

  return {
    images,
    currentCount,
    historyCount: images.length - currentCount,
    historyTurns,
  };
}

/** Empties the history in place so every holder of the array sees the clear. */
function clearHistory(history) {
  if (Array.isArray(history)) history.length = 0;
  return history;
}

module.exports = {
  MAX_HISTORY_ROWS,
  nextQuestionId,
  isUserTurn,
  isAssistantTurn,
  trimHistory,
  addUserTurn,
  findVoiceTurn,
  recordVoiceFinal,
  addAssistantTurn,
  latestUserTurn,
  countUserTurns,
  collectPromptImages,
  clearHistory,
};
