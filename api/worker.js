// СИМ матрица — API за събиране на оценки (Cloudflare Worker + D1, EU)
//
// POST /submit   — приема оценка от страницата (JSON, Content-Type text/plain)
// GET  /export   — CSV за Excel; изисква ?token=<EXPORT_TOKEN>&table=assessments|contacts
// GET  /health   — проверка, че услугата работи
// cron (седмично) — изтрива заявките за консултация, по-стари от 12 месеца
//
// Bindings: DB (D1), RATE_LIMITER (ratelimit), EXPORT_TOKEN (secret),
//           ALLOWED_ORIGINS (var, разделени със запетая)

const CRITERIA = [
  'tech', 'competency', 'standards', 'resources', 'motivation',
  'processes', 'data', 'regulatory', 'collaboration', 'roles'
];

const STEPS = [
  { range: [10, 18], step: 'Стъпка 1 — интензивна подготовка' },
  { range: [19, 27], step: 'Стъпка 1–2 — изграждане на рамка' },
  { range: [28, 36], step: 'Стъпка 2–3 — готовност за пилот' },
  { range: [37, 44], step: 'Стъпка 3–4 — формализация и мащабиране' },
  { range: [45, 50], step: 'Стъпка 4–5 — оптимизация и лидерство' }
];

// Позволени отговори на контекстните въпроси (трябва да съвпадат с index.html)
const CONTEXT_OPTIONS = {
  org_size: ['1', '2–5', '6–10', '11–50', '51–250', 'над 250'],
  org_profile: [
    'Архитектурно бюро',
    'Инженерно бюро — конструкции',
    'Инженерно бюро — инсталации',
    'Мултидисциплинарно / генерален проектант',
    'Строителна фирма',
    'Инвеститор / възложител / администрация',
    'Друго'
  ],
  respondent_role: [
    'Управител / съдружник',
    'Ръководител проект',
    'Проектант (архитект или инженер)',
    'BIM мениджър / координатор',
    'Друго'
  ],
  region: ['София', 'Пловдив', 'Варна', 'Бургас', 'Друг град в България', 'Извън България']
};

const CONSENT_VERSION = 'contact-consent-v1';
const CONTACT_RETENTION_DAYS = 365;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '';
    const allowed = (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
    const cors = allowed.includes(origin)
      ? { 'Access-Control-Allow-Origin': origin, 'Vary': 'Origin' }
      : {};

    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          ...cors,
          'Access-Control-Allow-Methods': 'POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type',
          'Access-Control-Max-Age': '86400'
        }
      });
    }

    try {
      if (url.pathname === '/submit' && request.method === 'POST') {
        if (!cors['Access-Control-Allow-Origin']) return json({ ok: false, error: 'origin' }, 403);
        return await handleSubmit(request, env, cors);
      }
      if (url.pathname === '/export' && request.method === 'GET') {
        return await handleExport(url, env);
      }
      if (url.pathname === '/health') {
        return json({ ok: true }, 200, cors);
      }
      return json({ ok: false, error: 'not_found' }, 404, cors);
    } catch (err) {
      console.error('Unhandled error', err && err.message);
      return json({ ok: false, error: 'server' }, 500, cors);
    }
  },

  // Автоматично изтриване на заявките за консултация след 12 месеца
  async scheduled(event, env) {
    const cutoff = new Date(Date.now() - CONTACT_RETENTION_DAYS * 86400000).toISOString();
    await env.DB.prepare('DELETE FROM contacts WHERE submitted_at < ?').bind(cutoff).run();
  }
};

async function handleSubmit(request, env, cors) {
  // Ограничение на заявките: IP адресът се ползва само за броене в паметта, не се записва
  if (env.RATE_LIMITER) {
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    const { success } = await env.RATE_LIMITER.limit({ key: ip });
    if (!success) return json({ ok: false, error: 'rate_limited' }, 429, cors);
  }

  const raw = await request.text();
  if (raw.length > 5000) return json({ ok: false, error: 'too_large' }, 413, cors);

  let body;
  try { body = JSON.parse(raw); } catch { return json({ ok: false, error: 'bad_json' }, 400, cors); }
  if (!body || typeof body !== 'object') return json({ ok: false, error: 'bad_json' }, 400, cors);

  // Капан за ботове: скритото поле трябва да е празно. Отговаряме „ок“, но не записваме.
  if (typeof body.website === 'string' && body.website.trim() !== '') {
    return json({ ok: true }, 200, cors);
  }

  // Оценки: точно 10 цели числа от 1 до 5
  const scores = body.scores;
  if (!Array.isArray(scores) || scores.length !== CRITERIA.length ||
      !scores.every(v => Number.isInteger(v) && v >= 1 && v <= 5)) {
    return json({ ok: false, error: 'bad_scores' }, 400, cors);
  }

  // Резултатът се изчислява тук, не се приема от браузъра
  const total = scores.reduce((a, b) => a + b, 0);
  const avg = Math.round((total / scores.length) * 100) / 100;
  const above = scores.filter(v => v >= 3).length;
  const step = (STEPS.find(s => total >= s.range[0] && total <= s.range[1]) || STEPS[STEPS.length - 1]).step;

  // Контекст (по желание): само стойности от позволения списък
  const ctx = {};
  for (const key of Object.keys(CONTEXT_OPTIONS)) {
    const v = body.context && typeof body.context[key] === 'string' ? body.context[key] : '';
    if (v === '') { ctx[key] = null; continue; }
    if (!CONTEXT_OPTIONS[key].includes(v)) return json({ ok: false, error: 'bad_context' }, 400, cors);
    ctx[key] = v;
  }

  const toolVersion = clean(body.version, 20) || 'unknown';
  const now = new Date().toISOString();

  const statements = [
    env.DB.prepare(
      `INSERT INTO assessments (submitted_on, tool_version,
        s_tech, s_competency, s_standards, s_resources, s_motivation,
        s_processes, s_data, s_regulatory, s_collaboration, s_roles,
        total, avg_score, above_threshold, recommended_step,
        org_size, org_profile, respondent_role, region)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(now.slice(0, 10), toolVersion, ...scores, total, avg, above, step,
           ctx.org_size, ctx.org_profile, ctx.respondent_role, ctx.region)
  ];

  // Данни за контакт: записват се САМО при изрично съгласие
  const c = body.contact;
  if (c && c.consent === true) {
    const email = clean(c.email, 160).toLowerCase();
    if (!EMAIL_RE.test(email)) return json({ ok: false, error: 'bad_email' }, 400, cors);
    statements.push(
      env.DB.prepare(
        `INSERT INTO contacts (submitted_at, name, email, company, consent_version,
          scores, total, recommended_step) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(now, clean(c.name, 120) || null, email, clean(c.company, 160) || null,
             CONSENT_VERSION, scores.join(','), total, step)
    );
  }

  await env.DB.batch(statements);
  return json({ ok: true }, 200, cors);
}

async function handleExport(url, env) {
  const token = url.searchParams.get('token') || '';
  if (!env.EXPORT_TOKEN || !timingSafeEqual(token, env.EXPORT_TOKEN)) {
    return json({ ok: false, error: 'unauthorized' }, 401);
  }
  const table = url.searchParams.get('table');
  if (table !== 'assessments' && table !== 'contacts') {
    return json({ ok: false, error: 'table must be assessments or contacts' }, 400);
  }
  const { results } = await env.DB.prepare(`SELECT * FROM ${table} ORDER BY id`).all();
  const csv = toCsv(results);
  const date = new Date().toISOString().slice(0, 10);
  return new Response('﻿' + csv, {   // BOM, за да чете Excel кирилицата
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="sim-${table}-${date}.csv"`,
      'Cache-Control': 'no-store'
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

function clean(v, max) {
  if (typeof v !== 'string') return '';
  return v.replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, max);
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function json(obj, status = 200, extra = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra }
  });
}
