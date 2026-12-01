// СИМ матрица — администраторски достъп до данните (Cloudflare Worker зад Cloudflare Access)
//
// GET /                            — обобщение и бутони за изтегляне
// GET /export?table=assessments    — CSV с анонимните отговори
// GET /export?table=contacts       — CSV със заявките за консултация
//
// Защита на две нива:
//  1. Cloudflare Access пуска до Worker-а само след вход с разрешен имейл.
//  2. Worker-ът сам проверява подписания от Access JWT (Cf-Access-Jwt-Assertion):
//     подпис, aud, издател, срок и имейл. Без валиден JWT отказва, дори ако Access е изключен.
//
// Bindings: DB (D1), ACCESS_TEAM_DOMAIN, ACCESS_AUD, ALLOWED_EMAILS (vars)

const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer'
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method !== 'GET') return text('Method not allowed', 405);

    const email = await verifyAccess(request, env);
    if (!email) return text('Forbidden', 403);

    try {
      if (url.pathname === '/') return await home(env, email);
      if (url.pathname === '/export') return await exportCsv(url, env);
      return text('Not found', 404);
    } catch (err) {
      console.error('Admin error', err && err.message);
      return text('Server error', 500);
    }
  }
};

// ---------- Cloudflare Access JWT ----------

let certsCache = { keys: null, fetchedAt: 0 };

async function getCerts(team) {
  if (certsCache.keys && Date.now() - certsCache.fetchedAt < 3600000) return certsCache.keys;
  const r = await fetch(`https://${team}/cdn-cgi/access/certs`);
  if (!r.ok) throw new Error('certs ' + r.status);
  const data = await r.json();
  certsCache = { keys: data.keys || [], fetchedAt: Date.now() };
  return certsCache.keys;
}

function b64urlToBytes(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return Uint8Array.from(atob(s), c => c.charCodeAt(0));
}

function b64urlToJson(s) {
  return JSON.parse(new TextDecoder().decode(b64urlToBytes(s)));
}

async function verifyAccess(request, env) {
  try {
    const team = env.ACCESS_TEAM_DOMAIN;
    const aud = env.ACCESS_AUD;
    const allowed = (env.ALLOWED_EMAILS || '').split(',').map(e => e.trim().toLowerCase()).filter(Boolean);
    if (!team || !aud || allowed.length === 0) return null;

    const jwt = request.headers.get('Cf-Access-Jwt-Assertion');
    if (!jwt) return null;
    const parts = jwt.split('.');
    if (parts.length !== 3) return null;

    const header = b64urlToJson(parts[0]);
    const payload = b64urlToJson(parts[1]);
    if (header.alg !== 'RS256' || !header.kid) return null;

    const jwk = (await getCerts(team)).find(k => k.kid === header.kid);
    if (!jwk) return null;
    const key = await crypto.subtle.importKey(
      'jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']
    );
    const valid = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5', key, b64urlToBytes(parts[2]),
      new TextEncoder().encode(parts[0] + '.' + parts[1])
    );
    if (!valid) return null;

    const now = Math.floor(Date.now() / 1000);
    const auds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!auds.includes(aud)) return null;
    if (payload.iss !== `https://${team}`) return null;
    if (typeof payload.exp !== 'number' || payload.exp < now) return null;
    if (typeof payload.nbf === 'number' && payload.nbf > now + 60) return null;

    const email = String(payload.email || '').toLowerCase();
    return allowed.includes(email) ? email : null;
  } catch (err) {
    console.error('Access verification failed', err && err.message);
    return null;
  }
}

// ---------- Страници ----------

async function home(env, email) {
  const [a, c] = await Promise.all([
    env.DB.prepare('SELECT COUNT(*) AS n, MAX(submitted_on) AS last FROM assessments').first(),
    env.DB.prepare('SELECT COUNT(*) AS n, MAX(submitted_at) AS last FROM contacts').first()
  ]);
  const esc = s => String(s ?? '—').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  const html = `<!DOCTYPE html><html lang="bg"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>СИМ матрица — данни</title>
<style>
body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#f5f4f0;color:#1a1a18;margin:0;padding:2rem 1.25rem}
.wrap{max-width:640px;margin:0 auto}h1{font-size:20px;font-weight:500;margin:0 0 .25rem}
.sub{font-size:12px;color:#888780;margin-bottom:1.5rem}
.card{background:#fff;border:.5px solid #d3d1c7;border-radius:12px;padding:1.1rem 1.25rem;margin-bottom:1rem}
.card h2{font-size:14px;font-weight:500;margin:0 0 .35rem}.meta{font-size:13px;color:#5f5e5a;margin-bottom:.85rem}
a.btn{display:inline-block;background:#185fa5;color:#fff;text-decoration:none;font-size:13px;font-weight:500;padding:8px 16px;border-radius:8px}
.note{font-size:11px;color:#888780;line-height:1.6;margin-top:1.5rem}
</style></head><body><div class="wrap">
<h1>СИМ матрица — събрани данни</h1>
<div class="sub">Влезли сте като ${esc(email)}</div>
<div class="card"><h2>Анонимни отговори</h2>
<div class="meta">Записи: <b>${esc(a?.n)}</b> · последен: ${esc(a?.last)}</div>
<a class="btn" href="/export?table=assessments">Изтегли CSV</a></div>
<div class="card"><h2>Заявки за консултация</h2>
<div class="meta">Записи: <b>${esc(c?.n)}</b> · последна: ${esc(c?.last ? c.last.slice(0, 16).replace('T', ' ') + ' UTC' : null)}</div>
<a class="btn" href="/export?table=contacts">Изтегли CSV</a></div>
<div class="note">Файлът с контактите съдържа лични данни. Не го споделяйте и го изтрийте от компютъра си, когато вече не ви трябва. Заявките се изтриват автоматично от базата след 12 месеца.</div>
</div></body></html>`;
  return new Response(html, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      ...SECURITY_HEADERS
    }
  });
}

async function exportCsv(url, env) {
  const table = url.searchParams.get('table');
  if (table !== 'assessments' && table !== 'contacts') return text('table must be assessments or contacts', 400);
  const { results } = await env.DB.prepare(`SELECT * FROM ${table} ORDER BY id`).all();
  const date = new Date().toISOString().slice(0, 10);
  return new Response('﻿' + toCsv(results), {   // BOM, за да чете Excel кирилицата
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="sim-${table}-${date}.csv"`,
      ...SECURITY_HEADERS
    }
  });
}

function toCsv(rows) {
  if (!rows || rows.length === 0) return '';
  const cols = Object.keys(rows[0]);
  const esc = (v) => {
    if (v === null || v === undefined) return '';
    let s = String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;   // защита от формули в Excel
    return /[",;\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  return [cols.join(','), ...rows.map(r => cols.map(c => esc(r[c])).join(','))].join('\r\n');
}

function text(body, status = 200) {
  return new Response(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS } });
}
