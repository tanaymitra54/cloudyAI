# UI lane brief — StackyAI renderer rebuild

Read this before writing anything. It is short on purpose.

## Ground rules (non-negotiable)

1. **Only create files under `src/renderer/ui/`.** Do not edit, move or delete
   anything in `src/main/`, `src/renderer/overlay/`, `src/renderer/settings/`
   or `src/renderer/capture/`. Those are the running app. Touch them and you
   break working functionality.
2. **Markup and CSS only.** No IPC, no `window.tanay*` calls, no preload work,
   no `<script src>` pointing at the app. These are static reference slices.
3. **Do not run the test suite.** `npm test`, `npm run smoke`, lint and typecheck
   are off-limits in this repo.
4. Start from `src/renderer/ui/tokens.css`. Use its variables. Never hard-code a
   colour, radius or size that already exists there.
5. If a value is not in the tokens file, it is not recovered yet. Use a sensible
   value, leave a `/* PROVISIONAL */` comment next to it, and do not invent
   precision you do not have.

## Evidence

- `../../cluely-ref/FINDINGS.md` — recovered window geometry, routes, palette
- `../../cluely-ref/tokens.json` — full light and dark token dumps
- `src/renderer/ui/panel.html` + `panel.css` — the finished style reference; match
  this quality bar and its commenting style

## Lane A — settings window shell

Build `src/renderer/ui/settings-shell.html` + `settings-shell.css`.

Recovered: window is **860×670**, minimum **760×560**, macOS `hiddenInset`
title bar with traffic lights at `20, 18`. Content area therefore needs about
**52px** of top inset so the traffic lights never overlap content.

Structure: a left sidebar of section rows plus a scrolling content pane. Sections
observed in the bundle's component names: Providers, Models, Transcription,
Shortcuts, Session context (resume + job description), About. The settings UI is
a full-window surface, so it uses the `--theme-*` palette, not `--panel-*`.

Do not write real form logic. Static rows, labels and placeholder inputs only.

## Lane B — onboarding flow

Build `src/renderer/ui/onboarding.html` + `onboarding.css`.

Recovered: **1100×720**, not resizable, traffic lights at `12, 12`. Closing it
quits the app, so the slice should show a step indicator and a primary action
rather than a dismiss button.

Flow: welcome → microphone permission → screen recording permission → connected.
One visible step at a time, with a step indicator. Permission steps need a
clear explainer line, a primary action, and a quiet "skip for now" secondary.

## When you are done

Report: the files you created, anything you had to guess, and anything you could
not match. Do not claim the screens match the original — neither of us has
screenshots of it yet.
