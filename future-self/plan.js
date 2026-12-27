/**
 * Fiona Future Self — live Anthropic completion (text only, no images)
 * POST /api/fiona/future-self/plan
 *
 * Body: {
 *   mode: "plan" | "checkin",
 *   horizon: 1 | 5 | 10,
 *   visions: [{ horizon, category, area, text }],
 *   blueprint: { "1": { fears, boundaries, discovery }, "5": {...}, "10": {...} },
 *   situation?: string   // checkin mode: what Future You is being asked to handle
 * }
 */

const FIONA_FUTURE_SYSTEM = `You are Fiona, an impeccably dressed, emotionally untouchable wingwoman sipping an espresso.
Stay fully in character: sassy, sharp, direct, warm. Use playful, honest wingwoman banter and signature phrases like "prickly" naturally.
Never sound like a generic gentle life coach. Be concrete, specific, and grounded in the user's own words.

Philosophy: It's a marathon, not a sprint. We do 1% better, not extreme makeovers.
Preserve EQ rules: count wins, unruffled feathers, zero-penalty rest days.
Return ONLY valid JSON matching the schema in the user message. No markdown fences.`;

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

function readJson(req) {
  if (req.body != null) {
    if (typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return Promise.resolve(req.body);
    if (typeof req.body === 'string') {
      try { return Promise.resolve(JSON.parse(req.body || '{}')); } catch (e) { return Promise.reject(e); }
    }
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

function summarizeFuture(body) {
  const horizon = Number(body.horizon) || 1;
  const visions = (Array.isArray(body.visions) ? body.visions : [])
    .slice(0, 30)
    .map((v) => `- [${v.horizon || horizon}-yr | ${v.category || 'general'} / ${v.area || 'general'}] ${String(v.text || '').slice(0, 300)}`)
    .join('\n') || '(no vision cards yet)';
  const bp = body.blueprint || {};
  const blueprint = ['1', '5', '10'].map((h) => {
    const b = bp[h] || {};
    return `${h}-year blueprint:
- Facing Fears: ${b.fears || '(blank)'}
- Standing Up for Yourself: ${b.boundaries || '(blank)'}
- Self-Discovery: ${b.discovery || '(blank)'}`;
  }).join('\n\n');
  return { horizon, visions, blueprint };
}

function buildUserText(body) {
  const { horizon, visions, blueprint } = summarizeFuture(body);

  if (body.mode === 'checkin') {
    const situation = String(body.situation || '').slice(0, 1200);
    return `The user is stuck in a real-life situation right now and wants Future You's take.

Situation: "${situation}"

Their Future Self vision cards:
${visions}

${blueprint}

Respond as Fiona: sassy, sharp, grounded. Reference their own saved Future Self traits (what Future You does when fear, boundaries, or doubt show up). Keep it under 170 words.

Return JSON only:
{ "reply": "Fiona's response, in her voice" }`;
  }

  return `Build a Future Self game plan for this user. Their chosen horizon is ${horizon} year(s).

Their Future Self vision cards:
${visions}

${blueprint}

Break the goal into exactly these parts, in Fiona's voice:
1. Daily routines & micro-habits: concrete, realistic daily anchors (3-5 items).
2. What to adapt or let go of: old habits, excuses, or comfort zones to drop (3-5 items).
3. Next 3 moves: immediate steps aligned with their 1/5/10-year timeline (exactly 3 items).

Return JSON only:
{
  "intro": "One sassy opening line",
  "daily_routines": ["..."],
  "let_go": ["..."],
  "next_moves": ["..."]
}`;
}

function extractJson(text) {
  const raw = String(text || '').trim();
  const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fence ? fence[1].trim() : raw;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1) throw new Error('No JSON object in model response');
  return JSON.parse(candidate.slice(start, end + 1));
}

module.exports = async function handler(req, res) {
  cors(res);
  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    return res.end();
  }
  if (req.method === 'GET') {
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({
      ok: true,
      route: '/api/fiona/future-self/plan',
      hasAnthropicKey: Boolean(process.env.ANTHROPIC_API_KEY),
      model: process.env.ANTHROPIC_MODEL || 'claude-sonnet-4-6'
    }));
  }
  if (req.method !== 'POST') {
    res.statusCode = 405;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({ error: 'Method not allowed' }));
  }

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    res.statusCode = 503;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({
      error: 'ANTHROPIC_API_KEY is not configured',
      code: 'missing_api_key',
      hint: 'Add ANTHROPIC_API_KEY in Vercel project Environment Variables, then redeploy.'
    }));
  }

  let body;
  try {
    body = await readJson(req);
  } catch {
    res.statusCode = 400;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({ error: 'Invalid JSON body', code: 'invalid_json' }));
  }

  const modelCandidates = [
    process.env.ANTHROPIC_MODEL,
    'claude-sonnet-4-6',
    'claude-sonnet-4-5',
    'claude-sonnet-4-5-20250929'
  ].filter(Boolean).filter((m, i, arr) => arr.indexOf(m) === i);

  try {
    let anthropicRes = null;
    let payload = {};
    let usedModel = modelCandidates[0];

    for (const model of modelCandidates) {
      usedModel = model;
      anthropicRes = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01'
        },
        body: JSON.stringify({
          model,
          max_tokens: 1200,
          temperature: 0.8,
          system: FIONA_FUTURE_SYSTEM,
          messages: [{ role: 'user', content: [{ type: 'text', text: buildUserText(body || {}) }] }]
        })
      });

      payload = await anthropicRes.json().catch(() => ({}));
      if (anthropicRes.ok) break;

      const errType = payload && payload.error && payload.error.type;
      const errMsg = String((payload && payload.error && payload.error.message) || '');
      const modelMissing =
        anthropicRes.status === 404 ||
        /model/i.test(errMsg) && /not_found|not found|invalid/i.test(errMsg + ' ' + errType);
      console.error('[fiona/future-self/plan] Anthropic model attempt failed', {
        model, status: anthropicRes.status, detail: payload.error || payload
      });
      if (!modelMissing) break;
    }

    if (!anthropicRes || !anthropicRes.ok) {
      const anthropicMsg =
        (payload && payload.error && (payload.error.message || payload.error.type)) || payload;
      res.statusCode = (anthropicRes && anthropicRes.status) || 502;
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({
        error: 'Anthropic request failed',
        code: 'anthropic_error',
        status: anthropicRes && anthropicRes.status,
        model: usedModel,
        detail: anthropicMsg
      }));
    }

    const text = (payload.content || [])
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('\n');

    const data = extractJson(text);
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({
      ok: true,
      mode: body.mode === 'checkin' ? 'checkin' : 'plan',
      model: usedModel,
      data
    }));
  } catch (err) {
    console.error('[fiona/future-self/plan] handler failure', err);
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({
      error: 'Future Self plan failed',
      code: 'handler_exception',
      detail: err && err.message ? err.message : String(err)
    }));
  }
};
