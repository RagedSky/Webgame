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
const { app, BrowserWindow, Menu, shell, session, dialog, net } = require('electron');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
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

/* ---------- Google-Anmeldung über den Browser ----------
   Google lässt die Anmeldung nur in einem normalen Browser zu, nicht in einem Programmfenster („Dieser Browser oder diese
   App ist unter Umständen nicht sicher“). Der Wechsel zu Google wird deshalb abgefangen:
     1. Das Programm lauscht auf http://127.0.0.1:<zufälliger Port> und öffnet die Website im Standardbrowser
        (desktop-anmeldung.html?port=…&state=…, state = zufällige Kennung dieses Versuchs).
     2. Dort meldet man sich an und bestätigt die Übergabe; die Website holt ein Einmal-Ticket (Edge Function
        „desktop-login“) und leitet den Browser auf http://127.0.0.1:<Port>/?state=…&ticket=… weiter.
     3. Stimmt die Kennung, löst das Spiel das Ticket bei Clerk ein (Strategie „ticket“) und startet angemeldet neu.
   Fehlt die Seite auf der Website noch (ältere Fassung), erscheint stattdessen ein Hinweis auf E-Mail und Passwort. */
const DESKTOP_PAGE = 'desktop-anmeldung.html';
const LOGIN_MINUTES = 10;
const isGoogleSignIn = url => { try { return new URL(url).hostname === 'accounts.google.com'; } catch { return false; } };
const TEXT = {
  de: {
    noteTitle: 'Google-Anmeldung hier nicht möglich',
    note: 'Google erlaubt die Anmeldung nur in einem normalen Browser, nicht in einem Programmfenster.\n\nMelde dich in der Desktop-Version bitte mit E-Mail und Passwort an. Läuft dein Konto bisher nur über Google, lege zuerst auf der Website in der Kontoverwaltung ein Passwort fest.',
    ok: 'OK', site: 'Website öffnen',
    waitTitle: 'Anmeldung im Browser',
    wait: 'Dein Browser wurde geöffnet. Melde dich dort an und bestätige „In der Desktop-Version anmelden“.\n\nDieses Fenster schließt sich danach von selbst.',
    cancel: 'Abbrechen', again: 'Browser erneut öffnen',
    failTitle: 'Anmeldung nicht übernommen',
    fail: 'Die Anmeldung aus dem Browser konnte nicht übernommen werden. Bitte versuche es noch einmal.',
    doneTitle: 'Anmeldung übergeben', done: 'Du kannst diesen Tab schließen und zum Spiel zurückkehren.',
    badTitle: 'Anmeldung nicht möglich', bad: 'Diese Anmeldung gehört nicht zum laufenden Versuch der Desktop-Version. Starte die Anmeldung dort bitte noch einmal.',
  },
  en: {
    noteTitle: 'Google sign-in is not available here',
    note: 'Google only allows signing in from a regular browser, not from inside an app window.\n\nPlease sign in with email and password in the desktop version. If your account only uses Google so far, set a password first in the account settings on the website.',
    ok: 'OK', site: 'Open website',
    waitTitle: 'Sign in with your browser',
    wait: 'Your browser has been opened. Sign in there and confirm “Sign in to the desktop version”.\n\nThis window then closes by itself.',
    cancel: 'Cancel', again: 'Open browser again',
    failTitle: 'Sign-in not completed',
    fail: 'The sign-in from the browser could not be completed. Please try again.',
    doneTitle: 'Sign-in handed over', done: 'You can close this tab and return to the game.',
    badTitle: 'Sign-in not possible', bad: 'This sign-in does not belong to the current attempt of the desktop version. Please start the sign-in there again.',
  },
};
const pageHtml = (lang, title, text) => `<!DOCTYPE html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title} – ${TITLE}</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0d0907;color:#f3e4c4;font:18px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif}main{max-width:32em;margin:24px;padding:28px 26px;background:#22170f;border:2px solid #6e4c2c}h1{margin:0 0 12px;font-size:1.3em;color:#ffcf5a}p{margin:0}</style></head><body><main><h1>${title}</h1><p>${text}</p></main></body></html>`;

// Ist die Übergabe-Seite auf der Website schon vorhanden?
async function loginPageAvailable() {
  try {
    const r = await net.fetch(SITE_URL.href + DESKTOP_PAGE, { cache: 'no-store', signal: AbortSignal.timeout(8000) });
    return r.ok && (await r.text()).includes('data-page="desktop"');
  } catch { return false; }
}

// Ticket im Spiel einlösen: Clerk meldet das Konto an, danach startet das Spiel neu
async function redeemTicket(wc, ticket) {
  const code = `(async ticket => {
    for (let i = 0; i < 40 && !(window.Clerk && window.Clerk.client); i++) await new Promise(r => setTimeout(r, 250));
    const c = window.Clerk; if (!c || !c.client) return { error: 'clerk_unavailable' };
    try {
      const r = await c.client.signIn.create({ strategy: 'ticket', ticket });
      if (r.status !== 'complete' || !r.createdSessionId) return { error: 'status_' + r.status };
      await c.setActive({ session: r.createdSessionId });
      return { ok: true };
    } catch (e) { const x = e && e.errors && e.errors[0]; return { error: String((x && (x.code || x.message)) || (e && e.message) || e).slice(0, 200) }; }
  })(${JSON.stringify(ticket)})`;
  try { return await wc.executeJavaScript(code, true); } catch (e) { return { error: String(e && e.message || e).slice(0, 200) }; }
}

let loginRunning = false;
async function browserLogin(wc) {
  if (loginRunning) return;
  loginRunning = true;
  let server = null, timer = null;
  try {
    let lang = 'en';
    try { lang = (await wc.executeJavaScript('document.documentElement.lang')) === 'de' ? 'de' : 'en'; } catch { /* Seite gerade nicht erreichbar */ }
    const T = TEXT[lang];

    if (!(await loginPageAvailable())) {
      const r = await dialog.showMessageBox(win, { type: 'info', title: TITLE, message: T.noteTitle, detail: T.note, buttons: [T.ok, T.site], defaultId: 0, cancelId: 0, noLink: true });
      if (r.response === 1) shell.openExternal(SITE_URL.href + '?lang=' + lang);
      return;
    }

    const state = crypto.randomBytes(24).toString('base64url');
    const abort = new AbortController();
    let ticket = null;
    server = http.createServer((req, res) => {
      const send = (status, title, text, l) => { res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'" }); res.end(pageHtml(l, title, text)); };
      let u; try { u = new URL(req.url, 'http://127.0.0.1'); } catch { res.writeHead(400); res.end(); return; }
      const l = u.searchParams.get('lang') === 'de' ? 'de' : u.searchParams.get('lang') === 'en' ? 'en' : lang, L = TEXT[l];
      // nur dieser Rechner, nur unter 127.0.0.1:<Port> angesprochen, nur GET
      if (req.method !== 'GET' || req.headers.host !== '127.0.0.1:' + server.address().port) { res.writeHead(400); res.end(); return; }
      if (u.pathname === '/fertig') { send(200, L.doneTitle, L.done, l); return; }
      if (u.pathname !== '/') { res.writeHead(404); res.end(); return; }
      const got = Buffer.from(u.searchParams.get('state') || ''), want = Buffer.from(state), t = u.searchParams.get('ticket') || '';
      if (ticket || got.length !== want.length || !crypto.timingSafeEqual(got, want) || !/^\S{16,4096}$/.test(t)) { send(400, L.badTitle, L.bad, l); return; }
      ticket = t;
      // Weiterleiten, damit das Ticket nicht in der Adresszeile stehen bleibt
      res.writeHead(303, { Location: '/fertig?lang=' + l, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' }); res.end();
      abort.abort();
    });
    await new Promise((res, rej) => { server.once('error', rej); server.listen(0, '127.0.0.1', res); });
    const url = SITE_URL.href + DESKTOP_PAGE + '?port=' + server.address().port + '&state=' + state + '&lang=' + lang;
    timer = setTimeout(() => abort.abort(), LOGIN_MINUTES * 60000);

    shell.openExternal(url);
    // Hinweis bleibt offen, bis das Ticket da ist, abgebrochen wird oder die Zeit abläuft
    while (!abort.signal.aborted) {
      const r = await dialog.showMessageBox(win, { type: 'info', title: TITLE, message: T.waitTitle, detail: T.wait, buttons: [T.cancel, T.again], defaultId: 1, cancelId: 0, noLink: true, signal: abort.signal });
      if (abort.signal.aborted) break;
      if (r.response === 1) shell.openExternal(url); else break;
    }
    if (!ticket || !win || win.isDestroyed()) return;

    if (win.isMinimized()) win.restore();
    win.focus();
    const r = await redeemTicket(wc, ticket);
    if (!r || !r.ok) {
      console.error('[desktop] Ticket nicht eingelöst:', r && r.error);
      if (win && !win.isDestroyed()) await dialog.showMessageBox(win, { type: 'warning', title: TITLE, message: T.failTitle, detail: T.fail, buttons: [T.ok], noLink: true });
    }
  } catch (e) {
    console.error('[desktop] Anmeldung über den Browser:', e && e.message);
  } finally {
    clearTimeout(timer);
    if (server) setTimeout(() => server.close(), 3000).unref(); // die Abschlussseite noch ausliefern, dann schließen
    loginRunning = false;
    // Spiel neu laden: angemeldet weiter – oder der Anmeldebildschirm wird neu aufgebaut
    if (win && !win.isDestroyed()) wc.loadURL(GAME_URL).catch(() => {});
  }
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
    if (isGoogleSignIn(url)) { e.preventDefault(); browserLogin(wc); }
    else if (url.startsWith(SITE_URL.href) && !url.startsWith(GAME_URL)) { e.preventDefault(); shell.openExternal(url); }
  });
  wc.on('will-redirect', (e, url) => { if (isGoogleSignIn(url)) { e.preventDefault(); browserLogin(wc); } });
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
