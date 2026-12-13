'use strict';
// Skills that come with the app (skills/<name>/SKILL.md), copied into ~/.claude/skills so
// every chat can use them, like /link. A copy the user changed is left alone: a file is
// only replaced when its text is still exactly what the app wrote last time.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const hash = (s) => crypto.createHash('sha256').update(s).digest('hex');

// written: { name: hash of the text the app last wrote }; updated in place. Returns the names copied.
function install(appDir, claudeDir, written) {
  const src = path.join(appDir, 'skills');
  const out = [];
  let names = [];
  try { names = fs.readdirSync(src, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { return out; }
  for (const name of names) {
    let text;
    try { text = fs.readFileSync(path.join(src, name, 'SKILL.md'), 'utf8'); } catch { continue; }
    const dest = path.join(claudeDir, 'skills', name, 'SKILL.md');
    let have = null;
    try { have = fs.readFileSync(dest, 'utf8'); } catch { /* not there yet */ }
    if (have === text) { written[name] = hash(text); continue; }
    if (have !== null && hash(have) !== written[name]) continue; // the user's own file, or one they edited
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, text);
    written[name] = hash(text);
    out.push(name);
  }
  return out;
}

module.exports = { install };
