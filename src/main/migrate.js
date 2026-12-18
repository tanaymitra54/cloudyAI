'use strict';

// One-time settings carry-over for the CloudyAI → StackyAI rename.
//
// Electron derives `userData` from the app name, so renaming the product moves
// the settings directory and silently orphans the user's config. Run this
// before anything reads config.json or .env, copy whatever the old directory
// holds, and never let a failure here block startup.
//
// Only small files are copied. Model caches are left where they are: the
// whisper model re-resolves inside the new directory, and the FluidAudio model
// cache lives outside `userData` entirely.

const fs = require('fs');
const path = require('path');
const { app } = require('electron');

const LEGACY_APP_DIR_NAMES = ['CloudyAI', 'cloudyai'];
const CARRY_OVER = ['config.json', '.env'];

let done = false;

function migrateLegacyUserData() {
  if (done) return;
  done = true;

  try {
    const current = app.getPath('userData');
    const appData = app.getPath('appData');

    for (const name of LEGACY_APP_DIR_NAMES) {
      const legacy = path.join(appData, name);
      // Never copy a directory onto itself (a dev build may still be named the
      // same as the legacy one).
      if (path.resolve(legacy) === path.resolve(current)) continue;
      if (!fs.existsSync(legacy)) continue;

      for (const file of CARRY_OVER) {
        const src = path.join(legacy, file);
        const dst = path.join(current, file);
        // Never overwrite something the new name already wrote.
        if (!fs.existsSync(src) || fs.existsSync(dst)) continue;
        fs.mkdirSync(current, { recursive: true });
        fs.copyFileSync(src, dst);
        console.log(`[migrate] carried ${file} over from ${legacy}`);
      }
    }
  } catch (err) {
    console.log('[migrate] skipped:', err && err.message ? err.message : err);
  }
}

module.exports = { migrateLegacyUserData };
