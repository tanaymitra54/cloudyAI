'use strict';

// Scoring for the speech benchmark: WER / CER and percentile helpers.

// Spellings that mean the same thing and should not count as errors.
const EQUIVALENT = [
  [/\bhashmaps?\b/g, 'hash map'],
  [/\bhash maps\b/g, 'hash map'],
  [/\bpostgresql\b/g, 'postgres'],
  [/\bci\s*\/\s*cd\b/g, 'ci cd'],
  [/\brestful\b/g, 'rest'],
  [/\bokay\b/g, 'ok'],
];

function normalize(text) {
  let t = String(text || '').normalize('NFC').toLowerCase().replace(/[’']/g, '');
  for (const [from, to] of EQUIVALENT) t = t.replace(from, to);
  return t.replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();
}

const words = (text) => normalize(text).split(' ').filter(Boolean);
const chars = (text) => [...normalize(text).replace(/ /g, '')];

function editDistance(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = row;
  }
  return prev[b.length];
}

/** Raw error counts, so a corpus rate can be computed over many utterances. */
function errors(ref, hyp) {
  const rw = words(ref);
  const rc = chars(ref);
  return {
    wordErrors: editDistance(rw, words(hyp)),
    words: rw.length,
    charErrors: editDistance(rc, chars(hyp)),
    chars: rc.length,
  };
}

function wer(ref, hyp) {
  const e = errors(ref, hyp);
  return e.words ? e.wordErrors / e.words : e.wordErrors ? 1 : 0;
}

/** Share of `hyp` words that also occur in `ref` (multiset). */
function containment(hyp, ref) {
  const pool = words(ref);
  const list = words(hyp);
  if (!list.length) return 0;
  let hit = 0;
  for (const w of list) {
    const i = pool.indexOf(w);
    if (i < 0) continue;
    pool.splice(i, 1);
    hit += 1;
  }
  return hit / list.length;
}

function percentile(values, p) {
  const s = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!s.length) return null;
  return Math.round(s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)] ?? s[0]);
}

module.exports = { normalize, words, chars, editDistance, errors, wer, containment, percentile };
