// =============================================================================
// Supabase Edge Function „desktop-login“ – Anmeldung an die Desktop-Version übergeben
// -----------------------------------------------------------------------------
// Google lässt die Anmeldung nur in einem normalen Browser zu, nicht im Fenster der Desktop-Version. Deshalb meldet
// man sich im Browser auf der Website an (desktop-anmeldung.html) und übergibt die Anmeldung an das Programm:
//   1. Clerk-Session-Token prüfen (wie delete-account): Signatur über die öffentlichen Schlüssel (JWKS) der
//      Clerk-Instanz, Aussteller (iss), Ablauf (exp) und – falls vorhanden – Herkunft (azp) gegen ALLOWED_ORIGINS.
//      Die Konto-ID kommt ausschließlich aus dem geprüften Token (sub), nie aus dem Request-Body.
//   2. Ausdrückliche Bestätigung im Body: { "confirm": "DESKTOP" }.
//   3. Bei Clerk ein Einmal-Ticket für genau dieses Konto ausstellen (Backend API „sign_in_tokens“, Clerk Secret Key –
//      nur hier auf dem Server). Das Ticket gilt TICKET_SECONDS und lässt sich nur einmal einlösen.
//   4. Die Website reicht das Ticket an die Desktop-Version auf demselben Rechner weiter (http://127.0.0.1:<Port>),
//      die sich damit bei Clerk anmeldet (Strategie „ticket“).
//
// KEINE Secrets im Code. Alle Werte kommen aus Umgebungsvariablen (dieselben wie bei delete-account):
//   CLERK_SECRET_KEY   → supabase secrets set CLERK_SECRET_KEY=sk_live_…
//   CLERK_ISSUER       → Frontend-API-URL der Clerk-Instanz, z. B. https://clerk.deine-domain.de
//   ALLOWED_ORIGINS    → kommagetrennt, z. B. https://deine-domain.de,https://www.deine-domain.de
//
// Bereitstellen (das Clerk-Token wird hier selbst geprüft, daher ohne Supabase-JWT-Prüfung):
//   supabase functions deploy desktop-login --no-verify-jwt
// =============================================================================
import { createRemoteJWKSet, jwtVerify } from 'npm:jose@5.9.6';

const TICKET_SECONDS = 120;

const env = (k: string): string => Deno.env.get(k) ?? '';
const CLERK_SECRET = env('CLERK_SECRET_KEY');
const CLERK_ISSUER = env('CLERK_ISSUER').replace(/\/+$/, '');
const CLERK_API = (env('CLERK_API_URL') || 'https://api.clerk.com').replace(/\/+$/, '');
const ALLOWED = env('ALLOWED_ORIGINS').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);
const JWKS = CLERK_ISSUER ? createRemoteJWKSet(new URL(CLERK_ISSUER + '/.well-known/jwks.json')) : null;

function corsHeaders(origin: string): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': ALLOWED.includes(origin) ? origin : (ALLOWED[0] ?? 'null'),
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
    'Access-Control-Max-Age': '600',
    'Vary': 'Origin',
  };
}
function json(body: unknown, status: number, headers: Record<string, string>): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...headers, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
}

Deno.serve(async (req: Request): Promise<Response> => {
  const origin = (req.headers.get('origin') ?? '').replace(/\/+$/, '');
  const h = corsHeaders(origin);
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: h });
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, h);
  if (!CLERK_SECRET || !JWKS || ALLOWED.length === 0) {
    console.error('desktop-login: Umgebungsvariablen fehlen (CLERK_SECRET_KEY, CLERK_ISSUER, ALLOWED_ORIGINS)');
    return json({ error: 'not_configured' }, 500, h);
  }
  if (!ALLOWED.includes(origin)) return json({ error: 'origin_not_allowed' }, 403, h);

  // 1. Clerk-Token prüfen
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get('authorization') ?? '');
  if (!m) return json({ error: 'unauthorized' }, 401, h);
  let userId: string;
  try {
    const { payload } = await jwtVerify(m[1], JWKS, { issuer: CLERK_ISSUER, clockTolerance: 5 });
    if (typeof payload.azp === 'string' && payload.azp && !ALLOWED.includes(payload.azp.replace(/\/+$/, ''))) throw new Error('azp');
    if (typeof payload.sub !== 'string' || !/^user_[A-Za-z0-9]{3,64}$/.test(payload.sub)) throw new Error('sub');
    userId = payload.sub;
  } catch (_e) {
    return json({ error: 'unauthorized' }, 401, h);
  }

  // 2. Ausdrückliche Bestätigung
  let body: { confirm?: string } = {};
  try { body = await req.json(); } catch (_e) { body = {}; }
  if (body.confirm !== 'DESKTOP') return json({ error: 'confirmation_required' }, 400, h);

  // 3. Einmal-Ticket bei Clerk ausstellen
  let ticket = '';
  try {
    const r = await fetch(`${CLERK_API}/v1/sign_in_tokens`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${CLERK_SECRET}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: userId, expires_in_seconds: TICKET_SECONDS }),
    });
    if (!r.ok) {
      console.error('desktop-login: Clerk hat kein Ticket ausgestellt', r.status);
      return json({ error: 'clerk_failed' }, 502, h);
    }
    const data = await r.json();
    ticket = typeof data?.token === 'string' ? data.token : '';
  } catch (_e) {
    console.error('desktop-login: Clerk nicht erreichbar');
    return json({ error: 'clerk_failed' }, 502, h);
  }
  if (!ticket) {
    console.error('desktop-login: Antwort von Clerk ohne Ticket');
    return json({ error: 'clerk_failed' }, 502, h);
  }
  // Weder Konto-ID noch Ticket ins Log schreiben
  console.log('desktop-login: Ticket ausgestellt');
  return json({ ok: true, ticket, expires_in: TICKET_SECONDS }, 200, h);
});
