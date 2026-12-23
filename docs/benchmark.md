# Speech and answer benchmark

Measured on an Apple M1 with 8 GB, on 24 December 2026. "Before" is the code on
`main`; "after" is the `revamp/measured-stt-answers` branch. Raw numbers are in
`bench/results/`.

Both tracks are fed at real-time speed through the same recognisers the app
uses, one for the interviewer and one for the microphone, sharing one helper.
The voices are made with `say` (US, UK, Indian English and Hindi), so **real
calls will show more errors than these tables**. Use them to compare versions.

## Transcription

| Engine | Word errors % | Lines missed | Echo duplicates | Text ready for ⌘J, p50 / p95 ms | Never ready | Line committed, p50 / p95 ms |
|---|---|---|---|---|---|---|
| Bark (default) | 12.5 → 1 | 7 → 0 | 7 → 0 | 0 → 0 / 461 → 315 | 11 → 6 of 54 | 420 → 475 / 6522 → 526 |
| Qwen3-ASR | 9.5 → 1.7 | 4 → 0 | 7 → 0 | 677 → 427 / 1746 → 1446 | 14 → 1 of 40 | 1245 → 839 / 6423 → 1445 |
| whisper.cpp base.en | 28.6 → 1.4 | 8 → 0 | 0 → 0 | 161 → 743 / 2068 → 1872 | 9 → 4 of 27 | 903 → 937 / 11034 → 1872 |

Bark, per speaker:

| Speaker | Word errors % | Line committed, p50 / p95 ms |
|---|---|---|
| Interviewer (system audio) | 8.7 → 1.6 | 409 → 483 / 6522 → 526 |
| You (microphone) | 20 → 0 | 457 → 326 / 10213 → 503 |

By scenario (word errors %, then line committed p50 ms):

| Scenario | Bark | Bark ms | Qwen | Qwen ms | whisper.cpp | whisper ms |
|---|---|---|---|---|---|---|
| short | 26.7 → 0 | 382 → 305 | 26.7 → 0 | 727 → 804 | 60 → 0 | 642 → 1433 |
| long | 5.1 → 2.5 | 393 → 253 | 2.5 → 2.5 | 904 → 1201 | 2.5 → 2.5 | 775 → 811 |
| over15 | 0 → 0 | 468 → 526 | | | | |
| dialog | 1.1 → 1.1 | 420 → 485 | 1.1 → 0 | 919 → 765 | 1.1 → 1.1 | 810 → 819 |
| overlap | 0 → 0 | 409 → 304 | | | | |
| noise20 | 2.2 → 3.2 | 396 → 480 | | | | |
| noise10 | 69.9 → 0 | 6522 → 441 | 24.7 → 1.1 | 4315 → 685 | 73.1 → 1.1 | 7183 → 936 |
| echo | 0 → 0 | 412 → 483 | 0 → 0 | 1245 → 764 | | |
| echotalk | 8.6 → 1.1 | 435 → 483 | | | | |
| hindi | | | 0 → 0 | 1441 → 1371 | | |
| hinglish | | | 25.6 → 10.3 | 1492 → 1043 | | |

"Text ready for ⌘J" is the time from the end of speech until the whole question
can be answered; 0 means it was ready before the speaker had finished falling
silent. `noise10` and `noise20` add noise 10 and 20 dB under the voice. `echo`
and `echotalk` play the interviewer into the microphone, without and with you
talking.

### What changed

- Words of 500 ms or less ("Why?") are no longer thrown away.
- The noise level is tracked continuously. Before, steady noise made whole
  sentences disappear.
- An utterance is decoded early, at the first short pause, and reused if the
  speaker has finished.
- The interviewer's voice coming back through the microphone is removed.
- Finals go before captions in the helpers, and finals are never merged.

### What did not improve

- **Bark commits an ordinary line about 55 ms later** at the median, because it
  waits longer when a sentence looks unfinished. The text is usable earlier.
- Questions with pauses of about 0.7 s or more are still split into several
  lines on Bark and whisper.cpp. ⌘J joins them.
- Bark at `noise20` went from 2.2% to 3.2% word errors: one word.
- whisper.cpp has text ready later than before (161 to 743 ms at the median) and
  commits short questions later. Part of that is that the short and noisy lines
  it used to lose are now counted. It also printed two stray fragments in noise.
- Qwen's gain on Hinglish comes with a vocabulary list that includes some of
  the words in the test. Expect less on other words.

## Answers

`commandcode-api` with `deepseek/deepseek-v4.1-flash-ultrafast`, an invented CV
and job description, 21 calls per version, both versions run at the same
time because the provider's speed changes through the day.

| | Before | After |
|---|---|---|
| First token, p50 ms | 1231 | 1097 |
| First token, p95 ms | 1442 | 1538 |
| First full sentence, p50 ms | 1271 | 1189 |
| First full sentence, p95 ms | 1519 | 1684 |
| Whole answer, p50 ms | 1430 | 1325 |
| Whole answer, p95 ms | 1963 | 1809 |
| Words, p50 | 134 | 108 |
| Follows the asked-for format | 18/21 | 21/21 |

The typical answer starts sooner and is shorter. **The slowest answers did not
start sooner**: that delay is the provider's queue.

After a minute of silence the first token took about 1460 ms before and 1070 ms
after, because the connection is reopened as soon as someone speaks (measured
separately, few calls). Connections are now also held open for a minute, which was
checked against a local server only.

## Live check

A two-sided recording was played through the Mac's real system audio while the
other side came in through the browser's microphone path: 8 of 8 lines were
heard under the right name, committed 300 to 500 ms after speech, with no
duplicates.

## Not measured

- A real call, a real voice, and a real loudspeaker-to-microphone echo.
- Windows. Only shared code and module loading were checked.
- `opencode-go`, the default provider: the key available for testing was refused
  (403). Direct `deepseek` was not measured either.
- When both people talk at the same time over loud loudspeakers, part of your
  speech can be turned down together with the echo. With headphones this does
  not happen.

## Run it again

```bash
node bench/stt.js --engine bark -v
node bench/answer.js --provider commandcode-api
```
