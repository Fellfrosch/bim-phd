// СИМ матрица — API за събиране на оценки (Cloudflare Worker + D1, EU)
//
// POST /submit   — приема оценка от страницата (JSON, Content-Type text/plain)
// GET  /health   — проверка, че услугата работи
// cron (седмично) — изтрива заявките за консултация, по-стари от 12 месеца
//
// Изтеглянето на данните е в отделен Worker (api/admin.js) зад Cloudflare Access.
//
// Bindings: DB (D1), RATE_LIMITER (ratelimit), TURNSTILE_SECRET (secret),
//           ALLOWED_ORIGINS, TURNSTILE_HOSTNAMES (vars, разделени със запетая)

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

const TURNSTILE_ACTION = 'assessment';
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

  // Cloudflare Turnstile: проверка, че изпращането е от човек (при грешка отказваме)
  const human = await verifyTurnstile(body.turnstile, request, env);
  if (!human) return json({ ok: false, error: 'turnstile' }, 403, cors);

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

// Проверка на Turnstile токена при Cloudflare (siteverify). Отказва при всяка грешка.
async function verifyTurnstile(token, request, env) {
  const hostnames = new Set((env.TURNSTILE_HOSTNAMES || '').split(',').map(h => h.trim()).filter(Boolean));
  if (!env.TURNSTILE_SECRET || hostnames.size === 0) return false;
  if (typeof token !== 'string' || token.length === 0 || token.length > 2048) return false;
  try {
    const params = new URLSearchParams({ secret: env.TURNSTILE_SECRET, response: token });
    const ip = request.headers.get('CF-Connecting-IP');
    if (ip) params.set('remoteip', ip);
    const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params,
      signal: AbortSignal.timeout(10000)
    });
    if (!r.ok) return false;
    const result = await r.json();
    return result.success === true &&
           result.action === TURNSTILE_ACTION &&
           hostnames.has(result.hostname);
  } catch {
    return false;
  }
}

function clean(v, max) {
  if (typeof v !== 'string') return '';
  return v.replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, max);
}

function json(obj, status = 200, extra = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra }
  });
}
