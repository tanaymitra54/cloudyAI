#!/usr/bin/env python3
"""Long-lived Qwen3-ASR worker for StackyAI's Hindi/Hinglish engine.

Protocol (JSON lines on stdin/stdout, library chatter on stderr):

Final / one-shot transcription:
    in : {"id": 1, "pcm": "<base64 int16 LE, 16 kHz mono>", "language": "auto"}
    in : {"id": 2, "path": "/tmp/u.wav", "language": "auto"}
    out: {"id": 1, "text": "..."}

Live streaming (partials while the person is still talking):
    in : {"type": "stream_start", "id": "them-3", "language": "auto"}
    in : {"type": "stream_audio", "id": "them-3", "pcm": "<base64 int16 LE>"}
    out: {"event": "stream_ack", "id": "them-3"}
    out: {"event": "partial", "id": "them-3", "text": "..."}
    in : {"type": "stream_end", "id": "them-3"}
    out: {"event": "stream_final", "id": "them-3", "text": "..."}
    in : {"type": "stream_cancel", "id": "them-3"}      (drop it, no last decode)

Stdin is read on its own thread. A waiting final is served before any live
audio, because it is the text the user is about to act on.

Finals for the chat transcript still use the whole-utterance transcribe path,
which is more accurate than a streaming window. Streams only feed live text.
"""

from __future__ import annotations

import argparse
import base64
import contextlib
import json
import sys
import threading
import time
import traceback
from collections import deque

import numpy as np

PROTOCOL_OUT = sys.__stdout__
SAMPLE_RATE = 16000


def emit(message: dict) -> None:
    PROTOCOL_OUT.write(json.dumps(message, ensure_ascii=False) + "\n")
    PROTOCOL_OUT.flush()


class Inbox:
    """Messages waiting for the model: finals first, then stream messages in order."""

    def __init__(self) -> None:
        self._ready = threading.Condition()
        self._finals: deque[dict] = deque()
        self._stream: deque[dict] = deque()
        self._closed = False

    def put(self, message: dict) -> None:
        with self._ready:
            if message.get("type") == "stream_cancel":
                # Live audio still queued for this stream is worthless now.
                stream_id = message.get("id")
                self._stream = deque(m for m in self._stream if m.get("id") != stream_id)
            (self._stream if message.get("type") else self._finals).append(message)
            self._ready.notify()

    def close(self) -> None:
        with self._ready:
            self._closed = True
            self._ready.notify()

    def get(self) -> dict | None:
        with self._ready:
            while not self._finals and not self._stream:
                if self._closed:
                    return None
                self._ready.wait()
            return (self._finals or self._stream).popleft()


def read_stdin(inbox: Inbox) -> None:
    for line in sys.stdin:
        try:
            message = json.loads(line)
        except json.JSONDecodeError:
            continue
        if isinstance(message, dict):
            inbox.put(message)
    inbox.close()


def decode_pcm(value: object) -> np.ndarray:
    raw = base64.b64decode(value or "")
    return np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0


def normalize_language(value: object) -> str | None:
    if not isinstance(value, str):
        return None
    lang = value.strip().lower()
    if lang in ("", "auto", "hinglish", "hi-en", "mixed"):
        return None
    if lang in ("hi", "hindi", "hin"):
        return "Hindi"
    if lang in ("en", "english", "eng"):
        return "English"
    return value.strip()


def warm_up(session, language: str | None, chunk_sec: float, context_sec: float) -> None:
    """Compile the Metal kernels now instead of on the first real question."""
    rng = np.random.default_rng(0)
    noise = (rng.standard_normal(SAMPLE_RATE) * 0.001).astype(np.float32)
    # Whole-utterance path used for finals.
    session.transcribe(noise, language=language, max_new_tokens=8)
    # Streaming path used for live captions.
    state = session.init_streaming(
        language=language,
        chunk_size_sec=chunk_sec,
        max_context_sec=context_sec,
        finalization_mode="latency",
        endpointing_mode="energy",
        max_new_tokens=8,
    )
    state = session.feed_audio(noise, state)
    session.finish_streaming(state)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", required=True, help="Local MLX Qwen3-ASR model directory")
    parser.add_argument("--chunk-sec", type=float, default=1.0)
    parser.add_argument("--context-sec", type=float, default=12.0)
    parser.add_argument("--no-warmup", action="store_true")
    args = parser.parse_args()

    emit({"event": "loading"})
    try:
        with contextlib.redirect_stdout(sys.stderr):
            from mlx_qwen3_asr import Session

            session = Session(model=args.model)
            if not args.no_warmup:
                started = time.time()
                warm_up(session, None, args.chunk_sec, args.context_sec)
                print(f"qwen warmup took {time.time() - started:.2f}s", file=sys.stderr)
    except Exception as exc:  # pragma: no cover - reported to the app
        traceback.print_exc(file=sys.stderr)
        emit({"event": "error", "error": f"{type(exc).__name__}: {exc}"})
        return 1

    emit({"event": "ready"})

    streams: dict[str, dict] = {}

    def start_stream(message: dict) -> None:
        stream_id = str(message.get("id") or "")
        if not stream_id:
            return
        streams.pop(stream_id, None)
        live_language = normalize_language(message.get("language"))
        # In auto mode short streaming windows mis-detect Hindi as Malay on
        # their first chunk. Bias the live pass to Hindi (English words still
        # come through in Latin); the whole-utterance final keeps auto-detect.
        if live_language is None:
            live_language = "Hindi"
        state = session.init_streaming(
            language=live_language,
            context=str(message.get("context") or ""),
            chunk_size_sec=args.chunk_sec,
            max_context_sec=args.context_sec,
            finalization_mode="latency",
            endpointing_mode="energy",
        )
        streams[stream_id] = {"state": state, "text": "", "samples": 0, "started": time.time()}

    def feed_stream(message: dict) -> None:
        stream_id = str(message.get("id") or "")
        stream = streams.get(stream_id)
        emit({"event": "stream_ack", "id": stream_id})
        if stream is None:
            return
        try:
            pcm = decode_pcm(message.get("pcm"))
            if pcm.size:
                stream["samples"] += int(pcm.size)
                with contextlib.redirect_stdout(sys.stderr):
                    state = session.feed_audio(pcm, stream["state"])
                stream["state"] = state
                text = (state.text or "").strip()
                # Very short prefixes are unreliable for language detection
                # (a first 250 ms chunk of Hindi was labelled Malay), so hold
                # the first caption until at least one second has been heard.
                if stream["samples"] >= SAMPLE_RATE and text and text != stream["text"]:
                    stream["text"] = text
                    emit(
                        {
                            "event": "partial",
                            "id": stream_id,
                            "text": text,
                            "language": state.language,
                            "ms": int((time.time() - stream["started"]) * 1000),
                        }
                    )
        except Exception as exc:
            traceback.print_exc(file=sys.stderr)
            emit({"event": "stream_error", "id": stream_id, "error": f"{type(exc).__name__}: {exc}"})

    def end_stream(message: dict) -> None:
        stream_id = str(message.get("id") or "")
        stream = streams.pop(stream_id, None)
        if stream is None:
            emit({"event": "stream_final", "id": stream_id, "text": ""})
            return
        try:
            with contextlib.redirect_stdout(sys.stderr):
                state = session.finish_streaming(stream["state"])
            emit({"event": "stream_final", "id": stream_id, "text": (state.text or "").strip()})
        except Exception as exc:
            traceback.print_exc(file=sys.stderr)
            emit({"event": "stream_final", "id": stream_id, "text": stream["text"], "error": str(exc)})

    inbox = Inbox()
    threading.Thread(target=read_stdin, args=(inbox,), daemon=True).start()

    while (message := inbox.get()) is not None:
        kind = message.get("type")
        if kind == "stream_start":
            try:
                start_stream(message)
            except Exception as exc:
                traceback.print_exc(file=sys.stderr)
                emit({"event": "stream_error", "id": message.get("id"), "error": str(exc)})
            continue
        if kind == "stream_audio":
            feed_stream(message)
            continue
        if kind == "stream_end":
            end_stream(message)
            continue

        if kind == "stream_cancel":
            streams.pop(str(message.get("id") or ""), None)
            continue

        request_id = message.get("id")
        path = message.get("path")
        if not message.get("pcm") and not (isinstance(path, str) and path):
            emit({"id": request_id, "error": "missing pcm or path"})
            continue

        started = time.time()
        try:
            audio = decode_pcm(message["pcm"]) if message.get("pcm") else path
            with contextlib.redirect_stdout(sys.stderr):
                result = session.transcribe(
                    audio,
                    context=str(message.get("context") or ""),
                    language=normalize_language(message.get("language")),
                    context=str(message.get("context") or ""),
                )
            emit(
                {
                    "id": request_id,
                    "text": result.text,
                    "language": result.language,
                    "ms": int((time.time() - started) * 1000),
                }
            )
        except Exception as exc:
            traceback.print_exc(file=sys.stderr)
            emit({"id": request_id, "error": f"{type(exc).__name__}: {exc}"})

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
