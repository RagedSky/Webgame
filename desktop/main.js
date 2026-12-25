'use strict';
/* ===========================================================================
   AETHERFALL: DUNGEONS – Desktop-Version (Electron)
   ---------------------------------------------------------------------------
   Das Spiel liegt vollständig in der Anwendung (Ordner game/, siehe scripts/prepare.js) und startet ohne Internet.
   Es läuft im Fenster unter seiner öffentlichen Adresse (z. B. https://aetherfallroe.com/dungeons/play/):
   Anfragen an diese Adresse beantwortet die Anwendung aus den mitgelieferten Dateien, alles andere (Clerk, Supabase)
   geht unverändert ins Netz. So gelten dieselbe Herkunft und damit dieselben Regeln wie im Browser –
   Online-Konten, Cloud-Spielstände und Mehrspieler funktionieren, ohne dass im Spiel etwas angepasst werden muss.
   Ohne Internet bleibt der Gastmodus mit lokalem Speicher.
   =========================================================================== */
const { app, BrowserWindow, Menu, shell, session, dialog } = require('electron');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, 'game');
const SITE = JSON.parse(fs.readFileSync(path.join(ROOT, 'site.json'), 'utf8'));
const SITE_URL = new URL(SITE.siteUrl);                 // https://aetherfallroe.com/dungeons/
const GAME_URL = new URL(SITE.gamePath, SITE_URL).href; // https://aetherfallroe.com/dungeons/play/
const TITLE = 'Aetherfall: Dungeons';

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.woff2': 'font/woff2',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.ico': 'image/x-icon',
};

// --smoke-test=<Datei>: Spiel laden, Ergebnis als JSON in die Datei schreiben, beenden (Exit-Code 0 = Spiel gestartet)
const smokeArg = process.argv.find(a => a.startsWith('--smoke-test'));
const smokeFile = smokeArg ? (smokeArg.split('=')[1] || '') : null;

/* ---------- mitgelieferte Dateien ---------- */
// Adresse → Datei in game/ (null, wenn die Adresse nicht zum Spiel gehört oder die Datei nicht mitgeliefert wird)
function localFile(url) {
  let u; try { u = new URL(url); } catch { return null; }
  if (u.origin !== SITE_URL.origin || !u.pathname.startsWith(SITE_URL.pathname)) return null;
  let rel; try { rel = decodeURIComponent(u.pathname.slice(SITE_URL.pathname.length)); } catch { return null; }
  if (rel === '' || rel.endsWith('/')) rel += 'index.html';
  const file = path.join(ROOT, rel);
  if (file !== ROOT && !file.startsWith(ROOT + path.sep)) return null; // nichts außerhalb von game/
  if (file === path.join(ROOT, 'site.json')) return null;
  try { return fs.statSync(file).isFile() ? file : null; } catch { return null; }
}

// Anfragen an die Adresse des Spiels über das DevTools-Protokoll (Fetch) abfangen und lokal beantworten
async function serveLocal(wc) {
  const dbg = wc.debugger;
  if (dbg.isAttached()) return;
  dbg.attach('1.3');
  await dbg.sendCommand('Fetch.enable', { patterns: [{ urlPattern: SITE_URL.href + '*', requestStage: 'Request' }] });
}

async function onPaused(dbg, p) {
  const id = p.requestId;
  try {
    const file = /^(GET|HEAD)$/.test(p.request.method) ? localFile(p.request.url) : null;
    if (!file) { await dbg.sendCommand('Fetch.continueRequest', { requestId: id }); return; } // nicht mitgeliefert → Netz
    const body = await fs.promises.readFile(file);
    const headers = [
      { name: 'Content-Type', value: MIME[path.extname(file).toLowerCase()] || 'application/octet-stream' },
      { name: 'Cache-Control', value: 'no-cache' },
      { name: 'X-Content-Type-Options', value: 'nosniff' },
      { name: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
    ];
    if (file.endsWith('.html') && SITE.csp) headers.push({ name: 'Content-Security-Policy', value: SITE.csp });
    await dbg.sendCommand('Fetch.fulfillRequest', { requestId: id, responseCode: 200, responseHeaders: headers, body: body.toString('base64') });
  } catch (e) {
    console.error('[desktop] Anfrage nicht beantwortet:', p.request.url, e && e.message);
    dbg.sendCommand('Fetch.failRequest', { requestId: id, errorReason: 'Failed' }).catch(() => {});
  }
}

/* ---------- Fenster ---------- */
const stateFile = () => path.join(app.getPath('userData'), 'window.json');
function loadState() { try { return JSON.parse(fs.readFileSync(stateFile(), 'utf8')) || {}; } catch { return {}; } }
function saveState(win) {
  try {
    const b = win.getNormalBounds();
    fs.writeFileSync(stateFile(), JSON.stringify({ width: b.width, height: b.height, maximized: win.isMaximized(), fullscreen: win.isFullScreen() }));
  } catch (e) { console.warn('[desktop] Fenstergröße nicht gespeichert:', e && e.message); }
}

const isHttp = url => /^https?:\/\//i.test(url);

/* ---------- Google-Anmeldung ---------- */
// Google lässt die Anmeldung nur in einem normalen Browser zu, nicht in einem Programmfenster („Dieser Browser oder diese App
// ist unter Umständen nicht sicher“). Statt auf dieser Fehlerseite zu landen: Hinweis zeigen und zum Spiel zurückkehren.
const isGoogleSignIn = url => { try { return new URL(url).hostname === 'accounts.google.com'; } catch { return false; } };
const GOOGLE_NOTE = {
  de: { message: 'Google-Anmeldung hier nicht möglich',
    detail: 'Google erlaubt die Anmeldung nur in einem normalen Browser, nicht in einem Programmfenster.\n\nMelde dich in der Desktop-Version bitte mit E-Mail und Passwort an. Läuft dein Konto bisher nur über Google, lege zuerst auf der Website in der Kontoverwaltung ein Passwort fest.',
    ok: 'OK', site: 'Website öffnen' },
  en: { message: 'Google sign-in is not available here',
    detail: 'Google only allows signing in from a regular browser, not from inside an app window.\n\nPlease sign in with email and password in the desktop version. If your account only uses Google so far, set a password first in the account settings on the website.',
    ok: 'OK', site: 'Open website' },
};
let googleNoteOpen = false;
async function googleBlocked(wc) {
  if (googleNoteOpen) return;
  googleNoteOpen = true;
  try {
    let lang = 'en';
    try { lang = await wc.executeJavaScript('document.documentElement.lang'); } catch { /* Seite gerade nicht erreichbar */ }
    const T = GOOGLE_NOTE[lang === 'de' ? 'de' : 'en'];
    const r = await dialog.showMessageBox(win, { type: 'info', title: TITLE, message: T.message, detail: T.detail, buttons: [T.ok, T.site], defaultId: 0, cancelId: 0, noLink: true });
    if (r.response === 1) shell.openExternal(SITE_URL.href + '?lang=' + (lang === 'de' ? 'de' : 'en'));
    if (win && !win.isDestroyed()) await wc.loadURL(GAME_URL); // Anmeldebildschirm des Spiels neu aufbauen
  } catch (e) { console.error('[desktop] Hinweis zur Google-Anmeldung:', e && e.message); }
  googleNoteOpen = false;
}

let win = null;
async function createWindow() {
  const st = smokeFile === null ? loadState() : {};
  win = new BrowserWindow({
    width: Math.max(800, +st.width || 1280), height: Math.max(540, +st.height || 800), minWidth: 800, minHeight: 540,
    title: TITLE, backgroundColor: '#0d0907', show: false, autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false },
  });
  const wc = win.webContents;

  wc.debugger.on('message', (e, method, p) => { if (method === 'Fetch.requestPaused') onPaused(wc.debugger, p); });
  // Verbindung verloren (z. B. Absturz des Fensterinhalts): wieder herstellen, sonst käme die Seite aus dem Netz statt aus der Anwendung
  let closing = false; // beim Schließen trennt sich die Verbindung von selbst – dann nichts wiederherstellen
  const alive = () => !closing && !!win && !win.isDestroyed() && !wc.isDestroyed();
  wc.debugger.on('detach', () => { if (alive()) serveLocal(wc).catch(e => console.error('[desktop] Abfangen nicht wiederhergestellt:', e && e.message)); });
  wc.on('render-process-gone', async (e, d) => {
    if (d.reason === 'clean-exit' || !alive()) return;
    try { await serveLocal(wc); wc.reload(); } catch (err) { console.error('[desktop] Neustart des Fensterinhalts fehlgeschlagen:', err && err.message); }
  });

  // Links in einem neuen Fenster (Impressum, Datenschutz, Kontakt …) im Standardbrowser öffnen
  wc.setWindowOpenHandler(({ url }) => { if (isHttp(url)) shell.openExternal(url); return { action: 'deny' }; });
  // Die Website selbst (alles unter der öffentlichen Adresse außerhalb des Spiels) gehört in den Browser, nicht ins Spielfenster.
  // Andere fremde Adressen bleiben erlaubt (Weiterleitungen des Anmeldedienstes kehren von selbst zum Spiel zurück).
  wc.on('will-navigate', (e, url) => {
    if (isGoogleSignIn(url)) { e.preventDefault(); googleBlocked(wc); }
    else if (url.startsWith(SITE_URL.href) && !url.startsWith(GAME_URL)) { e.preventDefault(); shell.openExternal(url); }
  });
  wc.on('will-redirect', (e, url) => { if (isGoogleSignIn(url)) { e.preventDefault(); googleBlocked(wc); } });
  wc.on('will-prevent-unload', e => e.preventDefault()); // Schließen nie durch die Seite blockieren lassen
  wc.on('page-title-updated', e => e.preventDefault());  // Fenstertitel bleibt der Spielname

  // Tasten des Fensters (das Spiel reserviert F5 und F11 für den Browser)
  wc.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown' || input.isAutoRepeat) return;
    const none = !input.control && !input.alt && !input.shift && !input.meta;
    if ((input.key === 'F11' && none) || (input.key === 'Enter' && input.alt && !input.control)) { e.preventDefault(); win.setFullScreen(!win.isFullScreen()); }
    // F5 lädt das Spiel neu – auch wenn das Fenster auf einer fremden Seite hängen geblieben ist
    else if (input.key === 'F5' && !input.alt && !input.meta) { e.preventDefault(); if (wc.getURL().startsWith(GAME_URL)) wc.reload(); else wc.loadURL(GAME_URL).catch(() => {}); }
  });

  win.on('close', () => { closing = true; if (smokeFile === null) saveState(win); });
  win.on('closed', () => { win = null; });

  await serveLocal(wc);
  if (smokeFile !== null) { runSmokeTest(wc); return; }

  win.once('ready-to-show', () => {
    if (st.maximized) win.maximize();
    if (st.fullscreen) win.setFullScreen(true);
    win.show();
  });
  wc.loadURL(GAME_URL).catch(e => console.error('[desktop] Spiel nicht geladen:', e && e.message));
}

/* ---------- Selbsttest (für den automatischen Build) ---------- */
async function runSmokeTest(wc) {
  const result = { ok: false, url: GAME_URL, version: SITE.version, electron: process.versions.electron, platform: process.platform, errors: [] };
  const finish = code => {
    try { if (smokeFile) fs.writeFileSync(smokeFile, JSON.stringify(result, null, 2) + '\n'); } catch (e) { console.error(e); }
    console.log(JSON.stringify(result));
    app.exit(code);
  };
  wc.on('console-message', e => { if (e.level === 'error') result.errors.push(String(e.message).slice(0, 300)); });
  const timer = setTimeout(() => { result.reason = 'timeout'; finish(1); }, 90000);
  try {
    await wc.loadURL(GAME_URL);
    // Spiel gestartet = Ladebildschirm ausgeblendet (BOOT.done), keine Fehlerseite, Three.js aus der lokalen Kopie
    for (let i = 0; i < 160 && !result.ok; i++) {
      Object.assign(result, await wc.executeJavaScript(`(() => {
        const load = document.getElementById('scrLoad'), err = document.getElementById('loadErr');
        const started = !!load && (load.classList.contains('fade') || load.classList.contains('hidden'));
        const failed = !!err && !err.classList.contains('hidden');
        const three = performance.getEntriesByType('resource').map(r => r.name).find(n => /three/.test(n)) || null;
        return { href: location.href, secure: isSecureContext, three, threeLoaded: typeof THREE !== 'undefined', canvases: document.querySelectorAll('canvas').length,
          fonts: [...document.fonts].filter(f => f.status === 'loaded').length, storage: (() => { try { localStorage.setItem('af_desktop_test', '1'); localStorage.removeItem('af_desktop_test'); return true; } catch { return false; } })(),
          started, failed, ok: started && !failed && typeof THREE !== 'undefined' };
      })()`));
      if (result.failed) break;
      if (!result.ok) await new Promise(r => setTimeout(r, 500));
    }
    if (result.ok && !(result.href.startsWith(GAME_URL) && result.secure && String(result.three).startsWith(GAME_URL))) { result.ok = false; result.reason = 'wrong origin'; }
  } catch (e) { result.reason = String(e && e.message || e); }
  clearTimeout(timer);
  finish(result.ok ? 0 : 1);
}

/* ---------- Start ---------- */
if (!app.requestSingleInstanceLock() && smokeFile === null) {
  app.quit();
} else {
  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
  // Seiten sehen einen gewöhnlichen Chrome (ohne „Electron“ und Programmname im User-Agent)
  app.userAgentFallback = app.userAgentFallback.replace(/\s(?:Electron|aetherfall[^\s/]*)\/\S+/gi, '');

  app.whenReady().then(() => {
    Menu.setApplicationMenu(null);
    // Nur was das Spiel braucht: Mauszeiger sperren, Vollbild, Link in die Zwischenablage kopieren
    const allowed = new Set(['pointerLock', 'fullscreen', 'clipboard-sanitized-write']);
    session.defaultSession.setPermissionRequestHandler((wc, permission, cb) => cb(allowed.has(permission)));
    createWindow().catch(e => { console.error('[desktop] Start fehlgeschlagen:', e); app.exit(1); });
  });
  app.on('window-all-closed', () => app.quit());
}
