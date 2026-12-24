import { sendPush } from './push.js';

const CORS = {
  'Access-Control-Allow-Origin':  '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

function res(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...CORS },
  });
}

async function endpointKey(endpoint) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(endpoint));
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}

function diffDays(a, b) {
  return Math.round((new Date(b) - new Date(a)) / 86400000);
}

// "HH:MM" KST → UTC 분 (0~1439)
function kstTimeToUtcMinutes(timeStr) {
  const [h, m] = timeStr.split(':').map(Number);
  return ((h * 60 + m) - 9 * 60 + 24 * 60) % (24 * 60);
}


// ── 식약처 식품영양성분 검색 (시중 가공식품 포함) ─────────────
// 인증키는 워커 비밀값 FOOD_API_KEY (npx wrangler secret put FOOD_API_KEY)
const num = v => {
  const n = parseFloat(String(v ?? '').replace(/,/g, ''));
  return isFinite(n) ? n : null;
};
// 응답 구조가 API마다 달라서, 객체 배열(또는 item 객체)을 깊이 우선으로 찾음
function itemsOf(json) {
  const seen = new Set();
  const walk = (v, depth) => {
    if (!v || typeof v !== 'object' || depth > 6 || seen.has(v)) return null;
    seen.add(v);
    if (Array.isArray(v)) return v.length && typeof v[0] === 'object' ? v : null;
    for (const k of ['items', 'item', 'body', 'response', 'data', 'row']) {
      if (k in v) {
        const val = v[k];
        if (k === 'item' && val && typeof val === 'object' && !Array.isArray(val)) return [val];
        const r = walk(val, depth + 1);
        if (r) return r;
      }
    }
    for (const val of Object.values(v)) { const r = walk(val, depth + 1); if (r) return r; }
    return null;
  };
  return walk(json, 0) || [];
}
async function getJson(url) {
  const r = await fetch(url, { headers: { Accept: 'application/json' } });
  const text = await r.text();
  try { return JSON.parse(text); } catch (e) { throw new Error(text.slice(0, 200)); } // 키 오류 등은 XML로 옴
}
// 전국통합식품영양성분정보(가공식품) 표준데이터
async function searchProcessed(key, q) {
  const u = `https://api.data.go.kr/openapi/tn_pubr_public_nutri_process_info_api?serviceKey=${encodeURIComponent(key)}`
    + `&pageNo=1&numOfRows=30&type=json&foodNm=${encodeURIComponent(q)}`;
  const json = await getJson(u);
  return { raw: json, list: itemsOf(json).map(it => ({
    name: it.foodNm, maker: it.mfrNm || it.distNm || it.imptNm || '',
    base: num(it.nutConSrtrQua) || 100, kcal: num(it.enerc),
    p: num(it.prot), f: num(it.fatce), c: num(it.chocdf),
    weight: num(it.foodSize), src: 'std',
  })) };
}
// 식품의약품안전처_식품영양성분DB정보
async function searchNutriDb(key, q) {
  const u = `https://apis.data.go.kr/1471000/FoodNtrCpntDbInfo03/getFoodNtrCpntDbInq03?serviceKey=${encodeURIComponent(key)}`
    + `&pageNo=1&numOfRows=30&type=json&FOOD_NM_KR=${encodeURIComponent(q)}`;
  const json = await getJson(u);
  return { raw: json, list: itemsOf(json).map(it => ({
    name: it.FOOD_NM_KR, maker: it.MAKER_NM || it.IMP_MANUFAC_NM || '',
    base: num(it.SERVING_SIZE) || num(it.NUTRI_AMOUNT_SERVING) || 100, kcal: num(it.AMT_NUM1),
    p: num(it.AMT_NUM3), f: num(it.AMT_NUM4), c: num(it.AMT_NUM6),
    weight: num(it.Z10500), src: 'db',
  })) };
}

// ── 음식 사진 인식 (Google Gemini 무료 등급) ───────────────
// 무료 한도는 모델별이라, 한도 초과(429)·모델 없음(404)이면 다음 모델로 넘어감
const GEMINI_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-2.5-flash-lite'];
const PHOTO_PROMPT = `이 사진에 있는 음식을 모두 찾아 한국어로 알려줘.
- 한 접시에 여러 음식이 있으면(식판, 한상차림 등) 음식마다 따로 나눠.
- name: 한국에서 흔히 부르는 음식 이름 (예: 제육볶음, 쌀밥, 김치, 된장찌개). 포장 상품이면 상품명.
- 그릇·수저·손 크기를 기준으로 실제 먹는 양을 추정해: grams(그램), 그리고 자연스러운 단위 amount+unit (예: 1 공기, 0.5 인분, 2 조각, 1 그릇).
- kcal, c(탄수화물 g), p(단백질 g), f(지방 g)는 추정한 양 전체 기준.
- 음식이 아니면 빈 배열.`;
const PHOTO_SCHEMA = {
  type: 'OBJECT',
  properties: {
    items: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          name: { type: 'STRING' }, amount: { type: 'NUMBER' }, unit: { type: 'STRING' },
          grams: { type: 'NUMBER' }, kcal: { type: 'NUMBER' },
          c: { type: 'NUMBER' }, p: { type: 'NUMBER' }, f: { type: 'NUMBER' },
        },
        required: ['name', 'grams', 'kcal'],
      },
    },
  },
  required: ['items'],
};
async function recognizeFood(key, image, mime, model) {
  const models = model ? [model] : GEMINI_MODELS;
  let lastErr = 'no model', quota = false;
  for (const m of models) {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({
        contents: [{ parts: [{ inline_data: { mime_type: mime, data: image } }, { text: PHOTO_PROMPT }] }],
        generationConfig: { responseMimeType: 'application/json', responseSchema: PHOTO_SCHEMA, temperature: 0.2 },
      }),
    });
    if (r.status === 404 || r.status === 429) { lastErr = `${m}: ${r.status}`; if (r.status === 429) quota = true; continue; }
    const j = await r.json().catch(() => null);
    if (!r.ok) throw new Error((j && j.error && j.error.message) || `gemini ${r.status}`);
    const text = (((j.candidates || [])[0] || {}).content || {}).parts?.map(p => p.text || '').join('') || '{}';
    let out;
    try { out = JSON.parse(text); } catch { out = { items: [] }; }
    const n = v => (typeof v === 'number' && isFinite(v) && v >= 0 ? Math.round(v * 10) / 10 : null);
    return (out.items || []).filter(it => it && it.name).slice(0, 12).map(it => ({
      name: String(it.name).trim().slice(0, 40), amount: n(it.amount), unit: String(it.unit || '').trim().slice(0, 6),
      grams: n(it.grams), kcal: n(it.kcal), c: n(it.c), p: n(it.p), f: n(it.f),
    }));
  }
  throw new Error(quota ? `오늘 무료 사용량을 다 썼어요 (${lastErr})` : `사용할 수 있는 모델이 없어요 (${lastErr})`);
}

export default {
  // ── HTTP routes ───────────────────────────────────────
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });

    const { pathname } = new URL(request.url);

    // POST /subscribe  { subscription, nextPeriodDate, daysBefore, notifyTime }
    if (request.method === 'POST' && pathname === '/subscribe') {
      const { subscription, nextPeriodDate, daysBefore, notifyTime } = await request.json();
      const key = await endpointKey(subscription.endpoint);
      await env.SUBSCRIPTIONS.put(key, JSON.stringify({
        subscription,
        nextPeriodDate,
        daysBefore: daysBefore ?? 1,
        notifyTime: notifyTime ?? '08:00',
      }));
      return res({ ok: true });
    }

    // POST /update  { endpoint, nextPeriodDate, daysBefore?, notifyTime? }
    if (request.method === 'POST' && pathname === '/update') {
      const { endpoint, nextPeriodDate, daysBefore, notifyTime } = await request.json();
      const key = await endpointKey(endpoint);
      const raw = await env.SUBSCRIPTIONS.get(key);
      if (raw) {
        const record = JSON.parse(raw);
        record.nextPeriodDate = nextPeriodDate;
        if (daysBefore !== undefined) record.daysBefore = daysBefore;
        if (notifyTime !== undefined) record.notifyTime = notifyTime;
        await env.SUBSCRIPTIONS.put(key, JSON.stringify(record));
      }
      return res({ ok: true });
    }

    // DELETE /unsubscribe  { endpoint }
    if (request.method === 'DELETE' && pathname === '/unsubscribe') {
      const { endpoint } = await request.json();
      const key = await endpointKey(endpoint);
      await env.SUBSCRIPTIONS.delete(key);
      return res({ ok: true });
    }

    // POST /data/save  { code, data, lastModified }
    if (request.method === 'POST' && pathname === '/data/save') {
      const { code, data, lastModified } = await request.json();
      if (!code || code.length !== 10) return res({ error: 'invalid code' }, 400);
      const key = `sync-${code}`;
      const ts = lastModified ?? Date.now();
      await env.SUBSCRIPTIONS.put(key, JSON.stringify({ data, lastModified: ts }));
      return res({ ok: true, lastModified: ts });
    }

    // GET /data/load?code=XXXXXXXXXX
    if (request.method === 'GET' && pathname === '/data/load') {
      const code = new URL(request.url).searchParams.get('code');
      if (!code || code.length !== 10) return res({ error: 'invalid code' }, 400);
      const raw = await env.SUBSCRIPTIONS.get(`sync-${code}`);
      if (!raw) return res({ data: null });
      return res(JSON.parse(raw));
    }

    // GET /food/search?q=닭가슴살  → { items: [{ name, maker, base, kcal, p, f, c, weight }] }
    //   base: 영양성분 기준량(g/ml), kcal·p·f·c: base 기준, weight: 제품 1개 중량(g) — 없으면 null
    //   &debug=1 이면 원본 응답도 함께 반환 (필드 확인용)
    if (request.method === 'GET' && pathname === '/food/search') {
      const params = new URL(request.url).searchParams;
      const q = (params.get('q') || '').trim().slice(0, 40);
      if (q.length < 2) return res({ items: [] });
      if (!env.FOOD_API_KEY) return res({ error: 'FOOD_API_KEY not set' }, 503);
      const debug = params.get('debug') === '1';
      const cache = caches.default;
      const cacheKey = new Request(`https://food-cache/${encodeURIComponent(q)}`);
      if (!debug) {
        const hit = await cache.match(cacheKey);
        if (hit) return new Response(hit.body, { headers: { 'Content-Type': 'application/json', ...CORS } });
      }
      const results = await Promise.allSettled([searchProcessed(String(env.FOOD_API_KEY).trim(), q), searchNutriDb(String(env.FOOD_API_KEY).trim(), q)]);
      const seen = new Set();
      const items = [];
      for (const r of results) {
        if (r.status !== 'fulfilled') continue;
        for (const it of r.value.list) {
          if (!it.name || it.kcal == null) continue;
          const k = `${it.name}|${it.maker}`;
          if (seen.has(k)) continue;
          seen.add(k);
          items.push(it);
        }
      }
      const out = { items: items.slice(0, 40) };
      if (debug) {
        out.debug = results.map(r => r.status === 'fulfilled'
          ? { ok: true, sample: itemsOf(r.value.raw).slice(0, 2), raw: JSON.stringify(r.value.raw).slice(0, 1500) }
          : { ok: false, error: String(r.reason?.message || r.reason) });
        return res(out);
      }
      const resp = res(out);
      await cache.put(cacheKey, new Response(JSON.stringify(out), {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=86400' },
      }));
      return resp;
    }

    // POST /food/photo  { image: base64(JPEG), mime? }
    //   → { items: [{ name, amount, unit, grams, kcal, c, p, f }] }  (양·영양은 사진 1장 기준 추정)
    if (request.method === 'POST' && pathname === '/food/photo') {
      if (!env.GEMINI_API_KEY) return res({ error: 'GEMINI_API_KEY not set' }, 503);
      let body;
      try { body = await request.json(); } catch { return res({ error: 'bad json' }, 400); }
      const image = String(body.image || '').replace(/^data:[^,]+,/, '');
      if (image.length < 100) return res({ error: 'no image' }, 400);
      if (image.length > 3_000_000) return res({ error: 'image too large' }, 413);
      try {
        const items = await recognizeFood(String(env.GEMINI_API_KEY).trim(), image, body.mime || 'image/jpeg', env.GEMINI_MODEL);
        return res({ items });
      } catch (e) {
        return res({ error: String(e.message || e) }, 502);
      }
    }

    return res({ error: 'not found' }, 404);
  },

  // ── 15분 주기 cron ────────────────────────────────────
  async scheduled(_event, env) {
    const now = new Date();

    // KST 기준 오늘 날짜 (UTC+9)
    const kstNow = new Date(now.getTime() + 9 * 3600 * 1000);
    const todayStr = kstNow.toISOString().slice(0, 10);

    // 현재 UTC 분과 15분 윈도우 계산
    const currentUtcMinutes = now.getUTCHours() * 60 + now.getUTCMinutes();
    const windowStart = Math.floor(currentUtcMinutes / 15) * 15;
    const windowEnd = windowStart + 15;

    const { keys } = await env.SUBSCRIPTIONS.list();

    for (const { name } of keys) {
      if (name.startsWith('sync-')) continue;
      try {
        const raw = await env.SUBSCRIPTIONS.get(name);
        if (!raw) continue;

        const { subscription, nextPeriodDate, daysBefore, notifyTime } = JSON.parse(raw);
        if (!subscription || !nextPeriodDate) continue;

        // 이 사용자의 알림 시각(UTC 분)이 현재 15분 윈도우 안에 없으면 건너뜀
        const targetUtcMinutes = kstTimeToUtcMinutes(notifyTime ?? '08:00');
        if (targetUtcMinutes < windowStart || targetUtcMinutes >= windowEnd) continue;

        const diff = diffDays(todayStr, nextPeriodDate);
        if (diff < 0 || diff > (daysBefore ?? 1)) continue;

        const body = diff === 0
          ? '오늘 생리 예정일이에요 💊 미리 준비하세요'
          : `생리 예정일까지 ${diff}일 남았어요 🩸`;

        const result = await sendPush(
          subscription,
          JSON.stringify({ title: '달력', body }),
          env
        );

        if (result.status === 410 || result.status === 404) {
          await env.SUBSCRIPTIONS.delete(name);
        }
      } catch (e) {
        console.error('push failed for', name, e.message);
      }
    }
  },
};
