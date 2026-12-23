'use strict';

// 16 kHz mono Int16 PCM capture.
//
// The AudioContext runs at 16 kHz, so Chromium converts the microphone with its
// own band-limited resampler. An AudioWorklet (off the main thread) then posts
// 20 ms chunks, the frame size CloudyVoice's VAD works in.

const TARGET_RATE = 16000;

let ctx = null;
let node = null;
let stream = null;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function requestStream() {
  const constraints = {
    audio: {
      channelCount: 1,
      // The microphone leg only needs YOUR voice. Echo cancellation keeps the
      // meeting output (already captured digitally by the system-audio helper)
      // from being transcribed a second time through the speakers.
      echoCancellation: true,
      noiseSuppression: false,
      autoGainControl: true,
    },
  };

  let lastError;
  // AbortError is Chromium cancelling a pending request — a dismissed prompt, or
  // a request superseded by another one. It is transient, so retry once before
  // telling the user the microphone is unavailable.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await navigator.mediaDevices.getUserMedia(constraints);
    } catch (err) {
      lastError = err;
      if (err.name !== 'AbortError') break;
      await sleep(800);
    }
  }
  throw lastError;
}

async function start() {
  if (stream) return { ok: true, already: true };

  console.log('[capture] start requested');
  try {
    stream = await requestStream();
    const track = stream.getAudioTracks()[0];
    console.log('[capture] stream acquired:', track ? track.label : '(no track)', track ? track.readyState : '');

    ctx = new AudioContext({ sampleRate: TARGET_RATE });
    if (ctx.state === 'suspended') await ctx.resume();

    await ctx.audioWorklet.addModule('pcm-worklet.js');
    console.log('[capture] worklet ready @', ctx.sampleRate, 'Hz');

    const source = ctx.createMediaStreamSource(stream);
    node = new AudioWorkletNode(ctx, 'pcm-capture');
    node.port.onmessage = (event) => window.tanay.capture.send(event.data);
    source.connect(node);
    console.log('[capture] capture live');

    return { ok: true, rate: ctx.sampleRate };
  } catch (err) {
    // Never leave the microphone held open after a failed start.
    stop();
    console.log('[capture] error:', err.name, '-', err.message);
    const message =
      err.name === 'NotAllowedError'
        ? /Mac/i.test(navigator.userAgent)
          ? 'Permission denied. Enable StackyAI in System Settings → Privacy & Security → Microphone.'
          : 'Permission denied. Open Settings → Privacy → Microphone and let desktop apps use the microphone.'
        : `${err.name}: ${err.message || err}`;
    throw new Error(message);
  }
}

function stop() {
  try {
    node?.port.close();
    node?.disconnect();
    stream?.getTracks().forEach((t) => t.stop());
    ctx?.close();
  } catch {
    /* teardown */
  }
  node = null;
  stream = null;
  ctx = null;
}

const stateEl = document.getElementById('state');
window.__capLog = [];
const log = (...args) => {
  window.__capLog.push(args.join(' '));
  console.log(...args);
};

window.onerror = (message, source, line) => log('[capture] window error:', message, source, line);
window.addEventListener('unhandledrejection', (e) => log('[capture] unhandled rejection:', e.reason && e.reason.message));

log('[capture] renderer ready; bridge =', typeof window.tanay, '; onCommand =', window.tanay ? typeof window.tanay.onCommand : 'missing');

window.tanay.onCommand(async (cmd) => {
  log('[capture] command:', cmd);
  try {
    if (cmd === 'start') {
      const res = await start();
      stateEl.textContent = `capturing @ ${res.rate || TARGET_RATE} Hz`;
      log('[capture] started:', JSON.stringify(res));
    } else {
      stop();
      stateEl.textContent = 'microphone idle';
      log('[capture] stopped');
    }
  } catch (err) {
    stateEl.textContent = `microphone error: ${err.message}`;
    log('[capture] failed:', err.message);
    window.tanay.capture.fail(err.message);
  }
});

// A hidden window still needs one render before the worklet can attach.
stateEl.textContent = 'microphone idle';
