'use strict';
/* Stellt die Spieldateien für die Desktop-Version zusammen (Ordner desktop/game/, wird nicht eingecheckt):
     · play/            das Spiel (index.html + vendor/)
     · assets/fonts/    Pixel-Schriften, die das Spiel über ../assets/fonts/fonts.css lädt
     · site.json        öffentliche Adresse (aus assets/js/config.js), Spielversion (GAME_VERSION), CSP (aus .htaccess)
   Alle Werte kommen aus den bestehenden Dateien – hier wird nichts doppelt gepflegt. */
const fs = require('fs');
const path = require('path');

const repo = path.resolve(__dirname, '..', '..');
const out = path.resolve(__dirname, '..', 'game');

function read(rel) { return fs.readFileSync(path.join(repo, rel), 'utf8'); }
function pick(text, re, what) {
  const m = re.exec(text);
  if (!m) throw new Error('prepare: ' + what + ' nicht gefunden');
  return m[1];
}

function prepare() {
  const config = read('assets/js/config.js');
  const siteUrl = pick(config, /SITE_URL:\s*'(https:\/\/[^']+)'/, 'SITE_URL in assets/js/config.js').replace(/\/+$/, '') + '/';
  const gamePath = pick(config, /GAME_PATH:\s*'([^']+)'/, 'GAME_PATH in assets/js/config.js').replace(/^\/+/, '').replace(/\/*$/, '/');
  const version = pick(read('play/index.html'), /const GAME_VERSION = '(\d+\.\d+\.\d+)'/, 'GAME_VERSION in play/index.html');
  const csp = pick(read('.htaccess'), /Header always set Content-Security-Policy "([^"]+)"/, 'Content-Security-Policy in .htaccess');

  fs.rmSync(out, { recursive: true, force: true });
  fs.cpSync(path.join(repo, 'play'), path.join(out, gamePath), { recursive: true });
  fs.cpSync(path.join(repo, 'assets', 'fonts'), path.join(out, 'assets', 'fonts'), { recursive: true });
  fs.writeFileSync(path.join(out, 'site.json'), JSON.stringify({ siteUrl, gamePath, version, csp }, null, 2) + '\n');
  return { siteUrl, gamePath, version, out };
}

module.exports = prepare;
if (require.main === module) {
  const r = prepare();
  console.log(`Spiel ${r.version} für ${r.siteUrl}${r.gamePath} nach ${path.relative(process.cwd(), r.out) || '.'} kopiert`);
}
