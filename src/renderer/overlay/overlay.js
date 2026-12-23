'use strict';

const IS_MAC = window.tanay.platform === 'darwin';
const MOD = IS_MAC ? '⌘' : 'Ctrl+';

const statusEl = document.getElementById('status');
const dot = document.getElementById('dot');
const listenBtn = document.getElementById('listen');
const askLineEl = document.getElementById('askLine');
const askDotEl = document.getElementById('askDot');
const askWhoEl = document.getElementById('askWho');
const askTextEl = document.getElementById('askText');
const moreBtn = document.getElementById('more');
const latestBtn = document.getElementById('latest');
const talkEmptyEl = document.getElementById('talkEmpty');
const noticeEl = document.getElementById('notice');
const captionEl = document.getElementById('caption');
const transcriptEl = document.getElementById('transcript');
const answerEl = document.getElementById('answer');
const metaEl = document.getElementById('meta');
const promptEl = document.getElementById('prompt');
const sendBtn = document.getElementById('send');
const shotBtn = document.getElementById('shot');
const shotsEl = document.getElementById('shots');
const lightboxEl = document.getElementById('lightbox');
const lightboxImg = document.getElementById('lightboxImg');

let raw = '';
let listening = false;
let answerKey = `${MOD}J`;
let shown = null; // the question the visible answer belongs to: { who, text }
let pending = null; // the question being answered now, until its first token
let thinking = false; // model is working and has produced nothing yet

// Screenshots stay here until Send. The camera only queues them, so a capture
// can be reviewed (or removed) before anything reaches the model.
const MAX_SHOTS = 5;
let shots = [];

// Markdown-lite rendering and C++ colouring live in render.js, which is
// also required directly by the tests.
const { render, splitAnswer, escapeHtml } = window.CloudyRender;


function emptyState() {
  const key = `<kbd>${escapeHtml(answerKey)}</kbd>`;
  return listening
    ? `<p class="lead quiet">Press ${key} when you need an answer</p>` +
        '<p class="hint">It answers the last thing they asked. You can also type a question below.</p>'
    : '<p class="lead quiet">Press Listen when the call starts</p>' +
        `<p class="hint">Both sides are transcribed on this computer. ${key} answers the last thing they asked.</p>`;
}

// Scroll position is left alone here: the first sentence is what gets read, so
// an answer stays at its top while the rest arrives below.
function paint() {
  const { question, body } = splitAnswer(raw);
  if (body) answerEl.innerHTML = render(body);
  else if (thinking || raw) answerEl.innerHTML = '<p class="lead quiet"><span class="blink-dot"></span>Thinking</p>';
  else answerEl.innerHTML = emptyState();

  // A new question takes the header at once, over the dimmed previous answer.
  const waiting = pending && thinking;
  const asked = waiting || !raw ? pending || shown : shown;
  // The model's own wording replaces the raw speech-to-text once it exists.
  const text = asked ? (!waiting && question) || asked.text : '';
  askLineEl.hidden = !asked;
  askDotEl.hidden = !(waiting && raw); // with nothing to dim, the body shows it
  askWhoEl.textContent = asked ? asked.who : '';
  askTextEl.textContent = text;
  answerEl.classList.toggle('stale', Boolean(waiting && raw));
  updateMore();
}

function hiddenBelow(el) {
  return el.scrollHeight - el.clientHeight - el.scrollTop;
}

function updateMore() {
  moreBtn.hidden = hiddenBelow(answerEl) < 32;
}

answerEl.addEventListener('scroll', updateMore);
moreBtn.addEventListener('click', () => {
  answerEl.scrollTop += answerEl.clientHeight * 0.8;
});

function setStatus(text, cls) {
  statusEl.textContent = text;
  statusEl.title = text;
  dot.className = `level ${cls || ''} ${captionEl.hidden ? '' : 'hearing'}`;
}

function setListening(on) {
  listening = on;
  listenBtn.classList.toggle('on', on);
  listenBtn.textContent = on ? 'Stop' : 'Listen';
  updateTalkEmpty();
  if (!raw && !thinking) paint();
}

// ------------------------------------------------------------------ composer
// The textarea grows with its content up to a cap, so a one-line question does
// not take panel space away from the answer.
function updateSendState() {
  // Send stays live for a screenshot-only turn: no text is needed when an
  // image is attached.
  sendBtn.disabled = !promptEl.value.trim() && shots.length === 0;
}

function growPrompt() {
  promptEl.style.height = 'auto';
  promptEl.style.height = `${Math.min(promptEl.scrollHeight, 96)}px`;
  updateSendState();
}

function clearShots() {
  shots = [];
  closeLightbox();
  renderShots();
}

// --------------------------------------------------------------- previews
// Each captured image gets a thumbnail. Click the thumbnail for a full-size
// look, or the cross to drop it. Nothing leaves the panel until Send.
function renderShots() {
  shotsEl.hidden = shots.length === 0;
  shotsEl.textContent = '';
  shots.forEach((shot, index) => {
    const wrap = document.createElement('div');
    wrap.className = 'shot';

    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'shot-open';
    open.title = `Preview screenshot ${index + 1}`;
    const img = document.createElement('img');
    img.src = shot.dataUrl;
    img.alt = `Screenshot ${index + 1}`;
    open.appendChild(img);
    open.addEventListener('click', () => openLightbox(shot.id));

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'icon-btn shot-x';
    remove.title = 'Remove screenshot';
    remove.setAttribute('aria-label', `Remove screenshot ${index + 1}`);
    remove.innerHTML = '<svg aria-hidden="true"><use href="#i-x" /></svg>';
    remove.addEventListener('click', (event) => {
      event.stopPropagation();
      shots = shots.filter((item) => item.id !== shot.id);
      if (lightboxShotId === shot.id) closeLightbox();
      renderShots();
    });

    wrap.append(open, remove);
    shotsEl.appendChild(wrap);
  });
  updateSendState();
}

let lightboxShotId = null;

function openLightbox(id) {
  const shot = shots.find((item) => item.id === id);
  if (!shot) return;
  lightboxShotId = id;
  lightboxImg.src = shot.dataUrl;
  if (!lightboxEl.open) lightboxEl.showModal();
}

function closeLightbox() {
  lightboxEl.close();
}

// <dialog> handles Esc, keeps focus inside and gives it back on close.
lightboxEl.addEventListener('close', () => {
  lightboxShotId = null;
  lightboxImg.removeAttribute('src');
});
lightboxEl.addEventListener('click', (event) => {
  if (event.target === lightboxEl || event.target.closest('#lightboxClose')) closeLightbox();
});

let lastTyped = '';

function sendPrompt() {
  const typed = promptEl.value.trim();
  const images = shots.map((shot) => shot.dataUrl);
  if (!typed && !images.length) return;
  lastTyped = typed;
  promptEl.value = '';
  growPrompt();
  clearShots();
  window.tanay.askText(typed, images);
}

promptEl.addEventListener('input', growPrompt);
promptEl.addEventListener('keydown', (event) => {
  // Enter sends; Shift+Enter keeps the newline. IME composition must not send.
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    sendPrompt();
  }
});
sendBtn.addEventListener('click', sendPrompt);

let capturing = false;

/** Queue one captured image as a preview. Nothing is sent until Send. */
function queueShot(dataUrl) {
  if (!dataUrl) return false;
  if (shots.length >= MAX_SHOTS) {
    setStatus(`only ${MAX_SHOTS} screenshots per question`, 'error');
    return false;
  }
  shots.push({
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    dataUrl,
  });
  renderShots();
  // Take the status line back from "capturing screen…".
  setStatus(listening ? 'listening' : 'idle', listening ? 'live' : '');
  return true;
}

shotBtn.addEventListener('click', async () => {
  if (capturing) return;
  if (shots.length >= MAX_SHOTS) {
    setStatus(`only ${MAX_SHOTS} screenshots per question`, 'error');
    return;
  }
  capturing = true;
  shotBtn.disabled = true;
  try {
    const result = await window.tanay.capture();
    if (result && result.ok) {
      queueShot(result.dataUrl);
    } else {
      setStatus('error', 'error'); // onError already spelled out the fix
    }
  } finally {
    capturing = false;
    shotBtn.disabled = false;
  }
});

// Global shortcut (⌘⇧S): main captured the screen and handed the image back.
window.tanay.onShot((payload) => {
  if (payload && payload.dataUrl) queueShot(payload.dataUrl);
});

// Global shortcut (⌘↵): send the composer exactly as the Send button would.
window.tanay.onSendRequest(() => sendPrompt());

// The conversation: one row per finished utterance, appended once and never
// rebuilt. "them" = system audio, "me" = microphone.
const WHO = { them: 'Them', me: 'You' };
let rows = []; // { text, speaker, el }
let spokenQuestion = null; // the voice question being answered
let pinned = true; // follow the newest line until the user scrolls up

function updateTalkEmpty() {
  talkEmptyEl.hidden = rows.length > 0 || !captionEl.hidden;
  talkEmptyEl.textContent = listening
    ? 'Nobody has spoken yet.'
    : 'What each side says appears here, line by line.';
}

function followTranscript() {
  if (pinned) transcriptEl.scrollTop = transcriptEl.scrollHeight;
  latestBtn.hidden = pinned;
}

// Only an upward move unpins. A live line appearing also leaves a gap at the
// bottom, and that must not count as the user scrolling away.
let lastTop = 0;
transcriptEl.addEventListener('scroll', () => {
  const top = transcriptEl.scrollTop;
  if (hiddenBelow(transcriptEl) < 24) pinned = true;
  else if (top < lastTop) pinned = false;
  lastTop = top;
  latestBtn.hidden = pinned;
});
latestBtn.addEventListener('click', () => {
  pinned = true;
  followTranscript();
});
// A live line growing underneath shrinks the history without a scroll event.
new ResizeObserver(followTranscript).observe(transcriptEl);
new ResizeObserver(updateMore).observe(answerEl);

/** Tint the lines the current answer responds to. */
function markAsked(row) {
  const asked =
    spokenQuestion !== null &&
    row.speaker === spokenQuestion.speaker &&
    row.text.length > 8 &&
    spokenQuestion.text.includes(row.text);
  row.el.classList.toggle('asked', asked);
}

function addRow({ text, speaker }) {
  const el = document.createElement('div');
  el.className = `turn ${speaker}`;
  const who = document.createElement('span');
  who.className = 'who';
  who.textContent = WHO[speaker];
  const line = document.createElement('p');
  line.textContent = text;
  el.append(who, line);
  const row = { text, speaker, el };
  markAsked(row);
  rows.push(row);
  transcriptEl.appendChild(el);
  updateTalkEmpty();
  followTranscript();
}

function clearConversation() {
  rows = [];
  spokenQuestion = null;
  pinned = true;
  transcriptEl.textContent = '';
  setCaption('them', '');
  setCaption('me', '');
  followTranscript();
}

function normaliseTurn(payload) {
  if (typeof payload === 'string') return { text: payload, speaker: 'them' };
  if (!payload) return null;
  return { text: String(payload.text || ''), speaker: payload.speaker === 'me' ? 'me' : 'them' };
}

// Live captions: one provisional line per speaker. Empty text clears only that
// speaker, so one side finishing never wipes the other mid-sentence.
const capEls = { them: document.getElementById('capThem'), me: document.getElementById('capMe') };

function setCaption(speaker, text) {
  const el = capEls[speaker];
  const line = el.querySelector('p');
  line.textContent = text;
  el.hidden = !text;
  captionEl.hidden = capEls.them.hidden && capEls.me.hidden;
  line.scrollTop = line.scrollHeight; // a long line keeps its newest words in view
  dot.classList.toggle('hearing', !captionEl.hidden);
  updateTalkEmpty();
}

window.tanay.onCaption((payload) => {
  const turn = normaliseTurn(payload);
  if (turn) setCaption(turn.speaker, turn.text);
});

window.tanay.onTranscript((payload) => {
  const turn = normaliseTurn(payload);
  if (turn && turn.text) addRow(turn);
});

window.tanay.onTranscriptReset(clearConversation);

function describeQuestion({ question, speaker, source }) {
  // A bare screenshot is sent with a stock instruction nobody typed.
  if (source === 'screenshot') return { who: 'On your screen', text: lastTyped };
  if (source === 'typed') return { who: 'You typed', text: question };
  return { who: speaker === 'me' ? 'You asked' : 'They asked', text: question };
}

function resetAnswer() {
  raw = '';
  shown = null;
  pending = null;
  thinking = false;
  answerEl.scrollTop = 0;
}

window.tanay.onAnswerStart((asked) => {
  hideNotice();
  shotBtn.disabled = false;
  if (asked) {
    pending = describeQuestion(asked);
    spokenQuestion = asked.source === 'voice' ? { text: asked.question, speaker: asked.speaker || 'them' } : null;
    rows.forEach(markAsked);
  } else {
    // Main sends a bare start, then an end, when the conversation is cleared.
    resetAnswer();
  }
  // An answer already on screen stays readable, dimmed, until the new one has
  // tokens; otherwise the panel blanks mid-read.
  thinking = true;
  paint();
  setStatus('thinking…', 'busy');
});

window.tanay.onAnswerDelta((delta) => {
  if (pending) {
    raw = '';
    shown = pending;
    pending = null;
    answerEl.scrollTop = 0;
  }
  thinking = false;
  raw += delta;
  paint();
  setStatus('answering', 'busy');
});

window.tanay.onAnswerEnd(() => {
  pending = null;
  thinking = false;
  if (!raw) shown = null;
  paint();
  setStatus(listening ? 'listening' : 'idle', listening ? 'live' : '');
});

window.tanay.onStatus((s) => {
  shotBtn.disabled = s === 'capturing';
  if (s === 'listening') {
    setListening(true);
    setStatus('listening', 'live');
  } else if (s === 'idle') {
    setListening(false);
    setStatus('idle', '');
  } else if (s === 'capturing') {
    setStatus('capturing screen…', 'busy');
  } else if (s === 'loading') {
    setStatus('loading speech model…', 'busy');
  } else if (s.startsWith && (s.startsWith('loading speech model') || s.startsWith('downloading speech model'))) {
    // 'downloading' is the first-run 440 MB fetch; 'loading' is the cached warm
    // start. Both are busy states, neither shows a percentage (FluidAudio
    // reports per-file progress, which reads as stuck).
    setStatus(s, 'busy');
  } else if (s === 'thinking') {
    setStatus('thinking…', 'busy');
  } else if (s === 'error') {
    // The answer may have died here. Give the previous one back undimmed; a
    // late token still swaps it out, because `pending` is kept.
    thinking = false;
    paint();
    setStatus('error', 'error');
  }
});

function hideNotice() {
  noticeEl.hidden = true;
}

// Problems get their own box above the answer, so one never erases text the
// user is reading aloud.
window.tanay.onError((message) => {
  shotBtn.disabled = false;
  const [title, ...detail] = String(message).split('\n');
  document.getElementById('noticeTitle').textContent = title;
  document.getElementById('noticeDetail').textContent = detail.join('\n').trim();
  setStatus('error', 'error');
  // A permission problem has a fix the user can click; anything else is just text.
  const micIssue = /microphone/i.test(message);
  const screenIssue = /screen|system audio|recording/i.test(message);
  document.getElementById('actions').hidden = !(micIssue || screenIssue);
  document.getElementById('micSettings').hidden = !micIssue;
  document.getElementById('screenSettings').hidden = !screenIssue;
  noticeEl.hidden = false;
});
document.getElementById('noticeClose').addEventListener('click', hideNotice);

window.tanay.onMeta((meta) => {
  // "v1 · provider · model · ⌘J to answer · 3 turns": the hotkey leads, because
  // it is the one part of this line anyone needs mid-call.
  const parts = String(meta).split(' · ');
  const at = parts.findIndex((part) => / to answer$/.test(part));
  metaEl.textContent = '';
  if (at >= 0) {
    answerKey = parts.splice(at, 1)[0].replace(/ to answer$/, '');
    const key = document.createElement('span');
    key.className = 'key';
    key.innerHTML = `<kbd>${escapeHtml(answerKey)}</kbd> to answer`;
    metaEl.append(key);
  }
  metaEl.append(parts.join(' · '));
  metaEl.title = meta;
  if (!raw && !thinking) paint();
});

// The buttons carry macOS symbols in index.html. On Windows and Linux, spell
// the same shortcuts out instead.
if (!IS_MAC) {
  const swap = (s) =>
    String(s)
      .replace(/⌘⇧/g, 'Ctrl+Shift+')
      .replace(/⌘↵/g, 'Ctrl+Enter')
      .replace(/⏎/g, 'Enter')
      .replace(/⌘/g, 'Ctrl+');
  for (const el of document.querySelectorAll('[title]')) el.title = swap(el.title);
}

listenBtn.addEventListener('click', () => {
  hideNotice(); // a retry reports its own problems
  window.tanay.listen();
});
document.getElementById('clear').addEventListener('click', () => {
  hideNotice();
  resetAnswer();
  clearConversation();
  promptEl.value = '';
  growPrompt();
  clearShots();
  paint();
  window.tanay.clear();
});
document.getElementById('hide').addEventListener('click', () => window.tanay.close());
document.getElementById('settings').addEventListener('click', () => window.tanay.settings());
document.getElementById('micSettings').addEventListener('click', () => window.tanay.openMicSettings());
document.getElementById('screenSettings').addEventListener('click', () => window.tanay.openScreenSettings());

growPrompt();
updateTalkEmpty();
paint();
