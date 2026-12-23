'use strict';

// Locating the helper binaries we ship (and the dev builds we run locally).
//
// Everything here is a pure path probe: an explicit config path wins, then the
// packaged copy inside Contents/Resources, then the SwiftPM/CMake build in dev,
// then PATH. Nothing in this module holds state, so it is safe to call per use.

const fs = require('fs');
const path = require('path');
const { app } = require('electron');

const config = require('./config');

const IS_MAC = process.platform === 'darwin';
const IS_WIN = process.platform === 'win32';

function defaultBinDirs() {
  if (IS_WIN) {
    return [
      process.resourcesPath ? path.join(process.resourcesPath, 'whisper') : '',
      process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'whisper.cpp') : '',
      'C:\\Program Files\\whisper.cpp',
    ].filter(Boolean);
  }
  if (IS_MAC) return ['/opt/homebrew/bin', '/usr/local/bin'];
  return ['/usr/local/bin', '/usr/bin'];
}

function resolveBin(bin, knownDirs = defaultBinDirs()) {
  if (!bin) return bin;
  if (path.isAbsolute(bin)) return bin;
  // On Windows the executable carries .exe even though the config says
  // "whisper-cli"; try the suffixed name first, then the bare one.
  const names = IS_WIN && !path.extname(bin) ? [`${bin}.exe`, bin] : [bin];
  for (const dir of knownDirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return bin; // let the OS resolve it on PATH
}

/**
 * Where the Bark helper lives: an explicit config path, the copy
 * electron-builder puts in Contents/Resources, or the SwiftPM build in dev.
 */
function resolveEarBin() {
  const cfg = config.load().cloudyvoice;
  // The helper shipped in the app that is running now always wins. A config
  // written by an installed copy must not point a dev build at /Applications
  // (or the other way round): its helpers carry a different code identity.
  if (process.resourcesPath) {
    const bundled = path.join(process.resourcesPath, 'cloudy-ear');
    if (fs.existsSync(bundled)) return bundled;
  }

  const dev = path.join(app.getAppPath(), 'native', 'CloudyEar', '.build', 'release', 'CloudyEar');
  if (fs.existsSync(dev)) return dev;

  if (cfg.parakeetBin && fs.existsSync(cfg.parakeetBin)) return cfg.parakeetBin;
  return '';
}

/** Where the system-audio helper lives (bundled copy or the SwiftPM build). */
function resolveAudioBin() {
  const cfg = config.load().cloudyvoice;
  if (process.resourcesPath) {
    const bundled = path.join(process.resourcesPath, 'cloudy-audio');
    if (fs.existsSync(bundled)) return bundled;
  }

  const dev = path.join(app.getAppPath(), 'native', 'CloudyAudio', '.build', 'release', 'CloudyAudio');
  if (fs.existsSync(dev)) return dev;

  if (cfg.audioBin && fs.existsSync(cfg.audioBin)) return cfg.audioBin;
  return '';
}

/** The Qwen worker script: packaged copy or the repo copy in dev. */
function resolveQwenWorker() {
  const cfg = config.load().cloudyvoice;
  if (cfg.qwenWorker && fs.existsSync(cfg.qwenWorker)) return cfg.qwenWorker;

  if (process.resourcesPath) {
    const bundled = path.join(process.resourcesPath, 'qwen', 'worker.py');
    if (fs.existsSync(bundled)) return bundled;
  }

  const dev = path.join(app.getAppPath(), 'native', 'qwen', 'worker.py');
  if (fs.existsSync(dev)) return dev;
  return '';
}

/**
 * Where the global mouse-click helper lives. Windows only: it installs a
 * low-level mouse hook so three clicks anywhere can be recognised without a
 * keyboard shortcut.
 */
function resolveMouseBin() {
  if (!IS_WIN) return '';
  const cfg = config.load().overlay?.mouseTrigger || {};
  if (cfg.bin && fs.existsSync(cfg.bin)) return cfg.bin;

  if (process.resourcesPath) {
    const bundled = path.join(process.resourcesPath, 'mouse', 'CloudyMouse.exe');
    if (fs.existsSync(bundled)) return bundled;
  }

  const dev = path.join(app.getAppPath(), 'vendor', 'mouse', 'CloudyMouse.exe');
  if (fs.existsSync(dev)) return dev;
  return '';
}

module.exports = {
  defaultBinDirs,
  resolveBin,
  resolveEarBin,
  resolveAudioBin,
  resolveQwenWorker,
  resolveMouseBin,
};
