'use strict';

// Known-transcript call audio. `gap` is silence (ms) before the line on the
// shared timeline; a negative gap overlaps the previous line. `[[slnc N]]` is
// the macOS `say` pause command and never appears in the reference text.

const US = 'Samantha (English (US))';
const UK = 'Daniel';
const IN = 'Rishi';
const AU = 'Karen';
const HI = 'Lekha (Hindi (India))';

const DIALOG = [
  { s: 'them', v: UK, gap: 600, t: 'Can you explain how database indexes work and when you would use a composite index?' },
  { s: 'me', v: IN, gap: 900, t: 'An index is a sorted structure that lets the database skip a full table scan.' },
  { s: 'them', v: UK, gap: 800, t: 'What is the difference between a process and a thread?' },
  { s: 'me', v: IN, gap: 700, t: 'A process has its own memory, while threads share memory inside one process.' },
  { s: 'them', v: US, gap: 900, t: 'How would you design a rate limiter for a public API?' },
  { s: 'me', v: IN, gap: 800, t: 'I would start with a token bucket stored in Redis.' },
  { s: 'them', v: US, gap: 700, t: 'How does Kubernetes handle rolling deployments?' },
  { s: 'me', v: IN, gap: 900, t: 'It replaces the pods gradually and waits for the readiness probe to pass.' },
];

const LONG = [
  { s: 'them', v: UK, gap: 600, t: 'Can you walk me through how you would design a rate limiter [[slnc 500]] for a public API with thousands of requests per second [[slnc 700]] and what tradeoffs you would consider between a token bucket and a sliding window?' },
  { s: 'them', v: US, gap: 2500, t: 'Imagine we have a service that reads from a message queue [[slnc 400]] and writes to a database. [[slnc 600]] How would you make sure that no message is processed twice?' },
  { s: 'them', v: IN, gap: 2500, t: 'Tell me about a time when [[slnc 900]] you disagreed with your manager [[slnc 450]] and how you resolved it.' },
];

module.exports = {
  short: {
    lines: [
      { s: 'them', v: UK, gap: 600, t: 'Why?' },
      { s: 'me', v: IN, gap: 1500, t: 'Yes.' },
      { s: 'them', v: US, gap: 1500, t: 'How?' },
      { s: 'them', v: AU, gap: 2000, t: 'What is polymorphism?' },
      { s: 'me', v: IN, gap: 1500, t: 'Exactly.' },
      { s: 'them', v: UK, gap: 1500, t: 'Such as?' },
      { s: 'them', v: US, gap: 2000, t: 'Is it thread safe?' },
      { s: 'them', v: IN, gap: 2000, t: 'Why not?' },
    ],
  },
  long: { lines: LONG },
  over15: {
    lines: [
      { s: 'them', v: UK, gap: 600, t: 'So let me describe the situation we have in our production system because I want to hear how you would approach it given that we have a monolithic application that has been growing for ten years and the team wants to split it into microservices but the database is shared by every module and there are hundreds of stored procedures that nobody fully understands so where would you begin and how would you convince the business that it is worth the investment?' },
    ],
  },
  dialog: { lines: DIALOG },
  overlap: {
    lines: [
      { s: 'them', v: UK, gap: 600, t: 'Could you compare optimistic locking with pessimistic locking and tell me when each one is appropriate?' },
      { s: 'me', v: IN, gap: -1500, t: 'Sure, I have used both of them in production.' },
      { s: 'them', v: US, gap: -900, t: 'What happens if two users update the same row at the same time?' },
      { s: 'me', v: IN, gap: -1200, t: 'With optimistic locking the second update fails the version check.' },
      { s: 'them', v: UK, gap: 500, t: 'And how would the client recover from that failure?' },
    ],
  },
  noise20: { lines: DIALOG, snr: 20 },
  noise10: { lines: DIALOG, snr: 10 },
  echo: { lines: [...DIALOG.filter((l) => l.s === 'them'), LONG[1]].map((l) => ({ ...l, gap: 1500 })), echoDb: -14, snr: 35 },
  echotalk: { lines: DIALOG.map((l, i) => (i % 2 ? { ...l, gap: -900 } : { ...l, gap: 500 })), echoDb: -14, snr: 35 },
  hindi: {
    qwenOnly: true,
    lines: [
      { s: 'them', v: HI, gap: 600, t: 'मुझे अपने पिछले काम के बारे में बताइए।' },
      { s: 'me', v: HI, gap: 1000, t: 'मैंने तीन साल तक एक बैंक में काम किया।' },
      { s: 'them', v: HI, gap: 1000, t: 'आपने सबसे कठिन समस्या कैसे हल की?' },
      { s: 'them', v: HI, gap: 2000, t: 'आप हमारी कंपनी में क्यों काम करना चाहते हैं?' },
    ],
  },
  hinglish: {
    qwenOnly: true,
    lines: [
      { s: 'them', v: HI, gap: 600, t: 'मुझे बताइए कि database index कैसे काम करता है?', terms: ['database', 'index'] },
      { s: 'me', v: HI, gap: 1000, t: 'मैंने project में caching के लिए Redis use किया।', terms: ['project', 'caching', 'redis'] },
      { s: 'them', v: HI, gap: 1000, t: 'अगर server crash हो जाए तो आप data कैसे recover करेंगे?', terms: ['server', 'crash', 'data', 'recover'] },
      { s: 'them', v: HI, gap: 2000, t: 'API की latency कम करने के लिए आप क्या करेंगे?', terms: ['api', 'latency'] },
    ],
  },
};
