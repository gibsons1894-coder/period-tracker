// ── 식단 기록 ─────────────────────────────────────────────
// 음식을 검색해 고르고 양(인분·조각·g·숟가락 등)을 정하면 칼로리를 계산해 기록한다.
// 같은 동기화 코드를 쓰는 사람끼리 실시간 공유한다.
// 내 기록은 이 기기(localStorage diet_v1)가 원본이고, 저장할 때 달력 데이터 data.diet[playerId]에
// 넣어 기존 달력 동기화로 보낸다. 저장 직전 서버 최신본을 먼저 받아 상대 기록·달력을 덮어쓰지 않는다.
// 키·몸무게 등 신체 정보는 이 기기에만 두고 공유하지 않는다 (공유는 목표 칼로리만).
// 사람 구분(playerId·닉네임)은 퍼즐과 같은 프로필(localStorage slither_v1)을 쓴다.
// app.js의 data, STORAGE_KEY, syncCode, syncLoad, syncSave, scheduleSyncSave, flushPendingChanges,
// showToast, toDateStr를 사용한다.
(function () {
  'use strict';

  const DIET_KEY = 'diet_v1';
  const PROFILE_KEY = 'slither_v1';
  const SHARE_DAYS = 90;          // 공유본에는 최근 90일만 (달력 데이터 크기 관리)
  const SAVE_DELAY = 1200;        // 입력 후 서버 저장까지 대기 (연속 입력 묶기)
  const POLL_INTERVAL = 15000;    // 식단 화면을 보는 동안 상대 기록 확인 간격
  const MEALS = ['아침', '점심', '저녁', '간식'];
  const SPOON_G = 15;             // 한 숟가락 ≈ 15g
  const SPOON_CATS = ['rice', 'noodle', 'soup', 'side'];
  const ACTIVITY = [
    { k: 1.2, label: '거의 안 함', sub: '앉아서 생활' },
    { k: 1.375, label: '가벼움', sub: '주 1~3회 운동' },
    { k: 1.55, label: '보통', sub: '주 3~5회 운동' },
    { k: 1.725, label: '많음', sub: '주 6~7회 운동' },
  ];
  const PLANS = [
    { k: -500, label: '감량' },
    { k: 0, label: '유지' },
    { k: 300, label: '증량' },
  ];

  // ── 로컬 상태 ─────────────────────────────────────────
  let me = loadDiet();
  let root = null;
  let curDate = null;
  let curMeal = null;
  let pollTimer = null;
  let saveTimer = null;
  let saving = false;
  let searchOpen = false;
  // 시중 상품 검색 (워커 → 식약처 API)
  let apiTimer = null, apiQuery = '', apiItems = [], apiState = 'idle';

  function loadDiet() {
    let d = null;
    try { d = JSON.parse(localStorage.getItem(DIET_KEY)); } catch (e) { /* 손상 시 새로 */ }
    if (!d || typeof d !== 'object') d = {};
    d.goal = d.goal || 0;
    d.meals = d.meals || {};
    d.myFoods = d.myFoods || {};
    d.favs = d.favs || [];
    d.lastUse = d.lastUse || {};
    d.gifts = d.gifts || [];        // 함께 기록: 내가 상대에게 보낸 기록 [{id, to, date, entry}]
    d.imported = d.imported || [];  // 상대가 보낸 기록 중 이미 받은 id (지워도 다시 안 들어오게)
    // 이전 버전의 '칼로리만 기억한 음식' → 내 음식으로
    if (d.custom) {
      for (const [k, kcal] of Object.entries(d.custom)) {
        if (!d.myFoods[k]) d.myFoods[k] = { name: k, unit: '인분', kcal, grams: 0 };
      }
      delete d.custom;
    }
    d.updatedAt = d.updatedAt || 0;
    return d;
  }
  function saveDietLocal() {
    me.updatedAt = Date.now();
    try { localStorage.setItem(DIET_KEY, JSON.stringify(me)); } catch (e) { /* 저장 공간 부족 */ }
  }

  // 퍼즐과 같은 프로필 사용 (없으면 만듦)
  function profile() {
    let p = null;
    try { p = JSON.parse(localStorage.getItem(PROFILE_KEY)); } catch (e) { /* 새로 */ }
    if (!p || typeof p !== 'object') p = {};
    if (!p.playerId) {
      const chars = 'abcdefghijkmnpqrstuvwxyz23456789';
      p.playerId = Array.from({ length: 12 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
      p.clears = p.clears || {};
      p.progress = p.progress || {};
      try { localStorage.setItem(PROFILE_KEY, JSON.stringify(p)); } catch (e) { /* 무시 */ }
    }
    return p;
  }
  function setNickname(name) {
    const p = profile();
    p.nickname = name;
    p.updatedAt = Date.now();
    try { localStorage.setItem(PROFILE_KEY, JSON.stringify(p)); } catch (e) { /* 무시 */ }
  }

  // ── 유틸 ──────────────────────────────────────────────
  const esc = s => String(s).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  const toast = msg => { if (typeof showToast === 'function') showToast(msg); };
  const todayStr = () => toDateStr(new Date());
  const fmtK = n => Math.round(n).toLocaleString('ko-KR');
  const norm = s => String(s).replace(/\s+/g, '').toLowerCase();
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const fmtAmt = a => (Math.round(a * 100) / 100).toString();

  function addDaysStr(ds, n) {
    const [y, m, d] = ds.split('-').map(Number);
    return toDateStr(new Date(y, m - 1, d + n));
  }
  function dateTitle(ds) {
    const [y, m, d] = ds.split('-').map(Number);
    const dow = '일월화수목금토'[new Date(y, m - 1, d).getDay()];
    const t = ds === todayStr() ? ' · 오늘' : '';
    return `${m}월 ${d}일 (${dow})${t}`;
  }
  function defaultMeal() {
    const h = new Date().getHours();
    if (h < 10) return '아침';
    if (h < 15) return '점심';
    if (h < 21) return '저녁';
    return '간식';
  }

  function syncOn() {
    return typeof PUSH_SERVER_URL !== 'undefined' && PUSH_SERVER_URL &&
      typeof syncCode !== 'undefined' && !!syncCode && typeof data === 'object' && !!data;
  }

  // ── 음식 데이터 ───────────────────────────────────────
  // 통일된 형태: { name, names[], units: {단위: kcal}, g100, cat, grams, own, by }
  // 분류별 기본 탄단지 비율(칼로리 %) — DIET_MACROS에 없는 음식용
  const CAT_MACROS = {
    rice: [80, 10, 10], noodle: [65, 12, 23], soup: [25, 35, 40], side: [30, 25, 45], meat: [5, 45, 50],
    snack: [45, 15, 40], bread: [55, 8, 37], fruit: [92, 4, 4], dairy: [40, 25, 35], drink: [90, 5, 5],
  };
  // 비율(%) → 칼로리 비중(0~1)
  const fracOf = arr => arr ? { c: arr[0] / 100, p: arr[1] / 100, f: arr[2] / 100 } : null;
  // 100g당 탄단지 g + 칼로리 → 칼로리 비중
  function fracFromGrams(kcal, c, p, f) {
    if (!(kcal > 0) || [c, p, f].every(v => v == null)) return null;
    return { c: (c || 0) * 4 / kcal, p: (p || 0) * 4 / kcal, f: (f || 0) * 9 / kcal };
  }
  // 칼로리와 음식의 탄단지 비중으로 g 계산
  function macrosFromKcal(kcal, frac) {
    if (kcal == null || !frac) return null;
    const r = v => Math.round(v * 10) / 10;
    return { c: r(kcal * frac.c / 4), p: r(kcal * frac.p / 4), f: r(kcal * frac.f / 9) };
  }

  let _builtin = null;
  function builtinFoods() {
    if (_builtin) return _builtin;
    _builtin = (window.DIET_FOODS || []).map(([name, aliases, units, g100, cat, grams]) => {
      const def = Object.keys(units)[0];
      return {
        name, units, cat, grams,
        names: [name, ...(aliases ? aliases.split('|') : [])].map(norm).filter(Boolean),
        g100: g100 || (grams ? units[def] / grams * 100 : 0),
        frac: fracOf((window.DIET_MACROS || {})[name] || CAT_MACROS[cat]),
      };
    });
    return _builtin;
  }
  function customToFood(f, by) {
    const units = { [f.unit || '인분']: f.kcal };
    // 시중 상품: 100g당 탄단지(p100…), 직접 추가: 1단위당 탄단지(c·p·f)
    let frac = null;
    if (f.p100 != null || f.c100 != null || f.f100 != null) {
      const k100 = f.grams ? f.kcal / f.grams * 100 : null;
      frac = fracFromGrams(k100, f.c100, f.p100, f.f100);
    } else if (f.c != null || f.p != null || f.f != null) {
      frac = fracFromGrams(f.kcal, f.c, f.p, f.f);
    }
    return {
      name: f.name, units, cat: 'custom', grams: f.grams || 0, own: !by, by, maker: f.maker, src: f.src, frac,
      names: [norm(f.name)], g100: f.grams ? f.kcal / f.grams * 100 : 0,
    };
  }
  // 전체 음식: 내가 추가한 음식 → 상대가 추가한 음식 → 기본 음식표
  function allFoods() {
    const list = [];
    const seen = new Set();
    for (const f of Object.values(me.myFoods)) { list.push(customToFood(f)); seen.add(norm(f.name)); }
    for (const o of others()) {
      for (const f of Object.values(o.myFoods || {})) {
        if (!f || !f.name || seen.has(norm(f.name))) continue;
        list.push(customToFood(f, o.nickname || '상대'));
        seen.add(norm(f.name));
      }
    }
    for (const f of builtinFoods()) list.push(f);
    return list;
  }
  function findFood(name) {
    const k = norm(name);
    return allFoods().find(f => norm(f.name) === k) || null;
  }

  // 고를 수 있는 단위와 1단위당 kcal
  function unitOptions(f) {
    const opts = Object.entries(f.units).map(([u, kcal]) => ({ u, per: kcal }));
    if (f.g100) {
      const w = f.cat === 'drink' ? 'ml' : 'g';
      opts.push({ u: w, per: f.g100 / 100, weight: true });
      if (SPOON_CATS.includes(f.cat)) opts.push({ u: '숟가락', per: f.g100 * SPOON_G / 100 });
    }
    return opts;
  }
  function defaultAmount(f, u) {
    if (u === 'g' || u === 'ml') return f.grams || 100;
    return 1;
  }
  function stepOf(u) { return (u === 'g' || u === 'ml') ? 10 : (u === '숟가락' ? 1 : 0.5); }
  function kcalFor(f, u, amount) {
    const o = unitOptions(f).find(x => x.u === u) || unitOptions(f)[0];
    return Math.round(o.per * amount);
  }
  function servingText(f) {
    const [u, kcal] = Object.entries(f.units)[0];
    return `1${u}${f.grams ? `(${f.grams}${f.cat === 'drink' ? 'ml' : 'g'})` : ''} ${fmtK(kcal)}kcal`;
  }

  // 검색: 이름이 검색어로 시작 > 이름에 포함 > 별칭에 포함, 짧은 이름 우선
  function searchFoods(q) {
    const k = norm(q);
    if (!k) return [];
    const scored = [];
    for (const f of allFoods()) {
      let best = 0;
      f.names.forEach((n, i) => {
        let s = 0;
        if (n === k) s = 1000;
        else if (n.startsWith(k)) s = 500;
        else if (n.includes(k)) s = 300;
        else if (k.length >= 2 && k.includes(n) && n.length >= 2) s = 150;
        if (s && i > 0) s -= 50; // 별칭으로 찾은 건 조금 뒤로
        best = Math.max(best, s);
      });
      if (best) scored.push({ f, s: best + (f.own || f.by ? 30 : 0) - norm(f.name).length });
    }
    scored.sort((a, b) => b.s - a.s);
    return scored.slice(0, 30).map(x => x.f);
  }

  // ── 빠른 입력 ("닭가슴살 200g, 밥 반공기" 를 엔터) ─────────
  const NUM_WORDS = { 반: 0.5, 한: 1, 두: 2, 세: 3, 네: 4, 다섯: 5, 여섯: 6, 일곱: 7, 여덟: 8, 아홉: 9, 열: 10 };
  const UNIT_WORDS = 'kg|g|그램|ml|mL|리터|l|L|개|공기|그릇|조각|인분|잔|컵|캔|병|봉지|장|줄|쪽|알|마리|스쿱|팩|접시|모|덩이|토막|꼬치|송이|판|줌|숟가락|숟갈|스푼';
  const QTY_RE = new RegExp(
    `(\\d+\\/\\d+|\\d+(?:\\.\\d+)?|반|한|두|세|네|다섯|여섯|일곱|여덟|아홉|열)\\s*(${UNIT_WORDS})?(?![가-힣a-zA-Z])`);

  function parseOne(raw) {
    let text = raw.trim();
    if (!text) return null;
    let kcalOverride = null;
    text = text.replace(/(\d+(?:\.\d+)?)\s*(kcal|킬로칼로리|칼로리)/i, (m, n) => { kcalOverride = parseFloat(n); return ' '; });
    let amount = null, unit = null;
    const m = text.match(QTY_RE);
    if (m && (m[2] || /^\d/.test(m[1]))) {
      const t = m[1];
      amount = t in NUM_WORDS ? NUM_WORDS[t] : t.includes('/') ? (([a, b]) => b ? a / b : 1)(t.split('/').map(Number)) : parseFloat(t);
      unit = m[2] || null;
      text = text.slice(0, m.index) + ' ' + text.slice(m.index + m[0].length);
    }
    const foodText = text.replace(/(먹음|먹었음|먹었어|먹었다|정도|약|쯤)/g, ' ').replace(/\s+/g, ' ').trim();
    if (!foodText) return null;
    if (unit) {
      unit = { 그램: 'g', mL: 'ml', 리터: 'l', L: 'l', 숟갈: '숟가락', 스푼: '숟가락' }[unit] || unit;
      if (unit === 'kg') { unit = 'g'; amount *= 1000; }
      if (unit === 'l') { unit = 'ml'; amount *= 1000; }
    }
    const f = kcalOverride == null ? (searchFoods(foodText)[0] || null) : null;
    if (kcalOverride != null || !f) {
      return { name: foodText, unit: unit || '', amount: amount || 1, kcal: kcalOverride, food: null };
    }
    const opts = unitOptions(f);
    let u = unit && opts.find(o => o.u === unit) ? unit : (unit === 'ml' && opts.find(o => o.u === 'g') ? 'g' : null);
    if (!u) u = opts[0].u;
    const a = amount != null ? amount : defaultAmount(f, u);
    return { name: f.name, unit: u, amount: a, kcal: kcalFor(f, u, a), food: f };
  }
  function parseInput(text) {
    return text.split(/[,，+\n·]|\s그리고\s|\s랑\s/).map(parseOne).filter(Boolean);
  }

  // ── 공유 ──────────────────────────────────────────────
  function sharedRecord() {
    const cutoff = addDaysStr(todayStr(), -SHARE_DAYS);
    const meals = {};
    for (const [d, list] of Object.entries(me.meals)) if (d >= cutoff && list.length) meals[d] = list;
    const p = profile();
    me.gifts = me.gifts.filter(g => g.date >= cutoff);
    return { playerId: p.playerId, nickname: p.nickname || '', goal: me.goal, macros: macrosFor(me.goal, me.body),
      meals, myFoods: me.myFoods, favs: me.favs, gifts: me.gifts, imported: me.imported.slice(-500), updatedAt: me.updatedAt };
  }
  function writeMine() {
    if (typeof data !== 'object' || !data) return;
    data.diet = data.diet || {};
    data.diet[profile().playerId] = sharedRecord();
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(data)); } catch (e) { /* 무시 */ }
  }
  function others() {
    const all = (typeof data === 'object' && data && data.diet) || {};
    const myId = profile().playerId;
    return Object.values(all).filter(p => p && p.playerId && p.playerId !== myId);
  }

  function scheduleSave() {
    if (!syncOn()) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(flushSave, SAVE_DELAY);
  }
  async function flushSave(keepalive) {
    clearTimeout(saveTimer);
    saveTimer = null;
    if (!syncOn()) return;
    if (keepalive) { writeMine(); scheduleSyncSave(); flushPendingChanges(); return; }
    if (saving) { scheduleSave(); return; }
    saving = true;
    try {
      await syncLoad(true);   // 상대가 그사이 저장한 내용을 먼저 받고
      writeMine();            // 내 항목만 갱신한 뒤
      await syncSave();       // 달력 동기화와 같은 경로로 저장
    } catch (e) {
      console.warn('diet save failed:', e);
    } finally {
      saving = false;
    }
  }
  async function refreshOthers() {
    if (!syncOn()) return;
    try { await syncLoad(true); } catch (e) { /* 오프라인 */ }
    importGifts();
  }
  // 상대가 '함께 기록'으로 보낸 기록을 내 기록으로 가져옴 (한 번만)
  function importGifts() {
    const myId = profile().playerId;
    let n = 0;
    for (const o of others()) {
      for (const g of o.gifts || []) {
        if (!g || g.to !== myId || !g.entry || me.imported.includes(g.id)) continue;
        const list = me.meals[g.date] = me.meals[g.date] || [];
        list.push(Object.assign({}, g.entry, { id: g.id, from: o.nickname || g.entry.from || '상대' }));
        me.imported.push(g.id);
        n++;
      }
    }
    if (n) {
      saveDietLocal();
      scheduleSave();
      toast(`함께 기록한 음식 ${n}개가 추가됐어요`);
    }
    return n;
  }
  // 상대 기록 + 내가 보냈지만 아직 상대 앱에 반영 안 된 함께 기록
  function partnerMeals(o, date) {
    const list = ((o.meals || {})[date] || []).slice();
    const have = new Set(list.map(e => e.id));
    const imported = new Set(o.imported || []);
    for (const g of me.gifts) {
      if (g.to === o.playerId && g.date === date && !have.has(g.id) && !imported.has(g.id)) {
        list.push(Object.assign({}, g.entry, { id: g.id, pending: true }));
      }
    }
    return list;
  }
  function changed() { saveDietLocal(); renderLists(); scheduleSave(); }

  // ── 날짜별 합계 (달력 날짜 창에서 사용) ──────────────────
  function totalOf(list) { return (list || []).reduce((s, e) => s + (e.kcal || 0), 0); }
  function entryMacros(e) {
    if (e.c != null || e.p != null || e.f != null) return { c: e.c || 0, p: e.p || 0, f: e.f || 0 };
    const food = e.food && findFood(e.food);
    return food ? macrosFromKcal(e.kcal, food.frac) : null;
  }
  function macroTotal(list) {
    const t = { c: 0, p: 0, f: 0 };
    for (const e of list || []) { const m = entryMacros(e); if (m) { t.c += m.c; t.p += m.p; t.f += m.f; } }
    return { c: Math.round(t.c), p: Math.round(t.p), f: Math.round(t.f) };
  }
  // 새 기록 만들기 (칼로리·탄단지 계산 포함)
  function makeEntry(f, unit, amount, meal, extra) {
    const kcal = kcalFor(f, unit, amount);
    const m = macrosFromKcal(kcal, f.frac) || {};
    return Object.assign({ id: uid(), food: f.name, unit, amount, kcal, c: m.c, p: m.p, f: m.f, meal, t: Date.now() }, extra || {});
  }
  function daySummary(ds) {
    importGifts();
    const p = profile();
    const rows = [];
    const mine = me.meals[ds] || [];
    rows.push({ name: p.nickname || '나', kcal: totalOf(mine), count: mine.length, me: true });
    for (const o of others()) {
      const l = partnerMeals(o, ds);
      rows.push({ name: o.nickname || '이름 없음', kcal: totalOf(l), count: l.length });
    }
    return rows;
  }

  // ── 목표 칼로리 계산 (Mifflin-St Jeor 공식) ───────────────
  function calcGoal(b) {
    if (!b || !b.sex || !(b.age > 0) || !(b.height > 0) || !(b.weight > 0)) return null;
    const bmr = 10 * b.weight + 6.25 * b.height - 5 * b.age + (b.sex === 'm' ? 5 : -161);
    const tdee = bmr * (b.activity || 1.375);
    const plan = b.plan != null ? b.plan : 0;
    const floor = b.sex === 'm' ? 1500 : 1200;     // 너무 낮은 섭취 방지
    let goal = tdee + plan;
    let floored = false;
    if (plan < 0 && goal < floor) { goal = floor; floored = true; }
    return { bmr: Math.round(bmr), tdee: Math.round(tdee), goal: Math.round(goal / 10) * 10, floored };
  }

  // 하루 탄단지 목표 (g)
  //  단백질: 운동 중 기준 몸무게 1kg당 감량 1.8g · 유지 1.6g · 증량 1.8g
  //  지방: 목표 칼로리의 25%, 탄수화물: 나머지
  //  몸무게를 모르면 탄 50% · 단 25% · 지 25% 비율로 나눔
  function macrosFor(goal, body) {
    if (!(goal > 0)) return null;
    let p, f, c;
    if (body && body.weight > 0) {
      const perKg = body.plan === 0 ? 1.6 : 1.8;
      p = body.weight * perKg;
      f = goal * 0.25 / 9;
      c = (goal - p * 4 - f * 9) / 4;
      if (c < goal * 0.3 / 4) {             // 탄수화물이 너무 적어지면 단백질을 줄여 최소 30% 확보
        c = goal * 0.3 / 4;
        p = (goal - c * 4 - f * 9) / 4;
      }
    } else {
      c = goal * 0.5 / 4; p = goal * 0.25 / 4; f = goal * 0.25 / 9;
    }
    return { c: Math.round(c), p: Math.round(p), f: Math.round(f) };
  }
  function macroText(m) { return m ? `탄 ${m.c}g · 단 ${m.p}g · 지 ${m.f}g` : ''; }

  // ── 화면 ──────────────────────────────────────────────
  function ensureRoot() {
    if (root) return;
    root = document.createElement('div');
    root.id = 'dietScreen';
    root.className = 'sl-screen dt-screen hidden';
    root.innerHTML = '<div class="sl-inner"></div>';
    document.body.appendChild(root);
    root.addEventListener('click', onClick);
    root.addEventListener('input', ev => { if (ev.target.id === 'dtSearch') renderDropdown(); });
    root.addEventListener('focusin', ev => { if (ev.target.id === 'dtSearch') { searchOpen = true; renderDropdown(); } });
    root.addEventListener('keydown', ev => {
      if (ev.key === 'Enter' && ev.target.id === 'dtSearch' && !ev.isComposing) { ev.preventDefault(); quickAdd(); }
    });
  }

  function open(ds) {
    ensureRoot();
    me = loadDiet();
    curDate = ds || todayStr();
    curMeal = curDate === todayStr() ? defaultMeal() : '점심';
    searchOpen = false;
    root.classList.remove('hidden');
    render();
    const needNick = !profile().nickname;
    if (needNick) nicknameDialog(true, () => { if (!me.goal && !me.goalSkipped) goalSheet(true); });
    else if (!me.goal && !me.goalSkipped) goalSheet(true);
    if (importGifts()) renderLists();
    refreshOthers().then(renderLists);
    clearInterval(pollTimer);
    pollTimer = setInterval(async () => {
      if (root.classList.contains('hidden') || document.hidden) return;
      const before = JSON.stringify(others());
      await refreshOthers();
      if (JSON.stringify(others()) !== before) renderLists();
    }, POLL_INTERVAL);
  }
  function close() {
    flushSave();
    clearInterval(pollTimer);
    root.classList.add('hidden');
    if (typeof selectedDate !== 'undefined' && selectedDate && typeof renderDietSummary === 'function') renderDietSummary(selectedDate);
  }

  function render() {
    const p = profile();
    root.querySelector('.sl-inner').innerHTML = `
      <header class="sl-header">
        <button class="sl-icon-btn" data-act="close" aria-label="뒤로">‹</button>
        <div class="sl-title dt-title">
          <button class="dt-day-nav" data-act="prev" aria-label="전날">‹</button>
          <div><div>식단</div><div class="sl-sub">${dateTitle(curDate)}</div></div>
          <button class="dt-day-nav" data-act="next" aria-label="다음날">›</button>
        </div>
        <div class="sl-header-right"><button class="sl-nick-btn" data-act="nick">${esc(p.nickname || '닉네임')} ✏️</button></div>
      </header>
      <div class="sl-body dt-body">
        <div id="dtSummary"></div>
        <div class="dt-input-card">
          <div class="dt-meal-tabs">
            ${MEALS.map(m => `<button class="dt-meal-tab${m === curMeal ? ' on' : ''}" data-act="meal" data-meal="${m}">${m}</button>`).join('')}
          </div>
          <div class="dt-search-row">
            <span class="dt-search-icon">🔍</span>
            <input id="dtSearch" class="dt-input" placeholder="음식 검색 (예: 제육)" autocomplete="off" enterkeyhint="search">
            <button class="dt-search-x" data-act="clearsearch" aria-label="지우기">✕</button>
            <button class="dt-cam" data-act="photo" aria-label="사진으로 기록">📷</button>
          </div>
          <div id="dtDropdown" class="dt-dropdown"></div>
        </div>
        <div id="dtLists"></div>
        ${syncOn() ? '' : '<div class="sl-note">설정 → 기기 동기화로 연결하면 같은 코드를 쓰는 사람과 식단이 실시간으로 공유돼요.</div>'}
        <div class="sl-help">칼로리는 1회 제공량 기준 추정치예요. 기록을 누르면 양을 고칠 수 있어요.</div>
      </div>`;
    renderLists();
    renderDropdown();
  }

  // 검색 드롭다운: 비어 있으면 즐겨찾기·최근, 입력하면 검색 결과
  function renderDropdown() {
    const dd = root && root.querySelector('#dtDropdown');
    if (!dd) return;
    const input = root.querySelector('#dtSearch');
    const q = input.value.trim();
    root.querySelector('.dt-search-x').classList.toggle('show', !!q);
    if (!searchOpen && !q) { dd.innerHTML = ''; return; }
    const row = f => {
      const fav = me.favs.includes(f.name);
      const tag = f.src === 'mfds' ? `<span class="dt-tag shop">${esc(f.maker || '시중 상품')}</span>`
        : f.own ? '<span class="dt-tag">내 음식</span>' : f.by ? `<span class="dt-tag">${esc(f.by)}</span>` : '';
      return `<div class="dt-dd-row" data-act="pick" data-name="${esc(f.name)}" role="button">
        <div class="dt-dd-main"><div class="dt-dd-name">${esc(f.name)}${tag}</div><div class="dt-dd-sub">${servingText(f)}</div></div>
        <button class="dt-star${fav ? ' on' : ''}" data-act="fav" data-name="${esc(f.name)}" aria-label="즐겨찾기">${fav ? '★' : '☆'}</button>
      </div>`;
    };
    let html = '';
    if (!q) {
      const favs = me.favs.map(findFood).filter(Boolean);
      html += `<div class="dt-dd-label">⭐ 즐겨찾기</div>`;
      html += favs.length ? favs.map(row).join('') : '<div class="dt-dd-empty">검색 결과에서 ☆를 누르면 여기에 나와요</div>';
      // 상대 즐겨찾기 (내 즐겨찾기에 없는 것만)
      for (const o of others()) {
        const theirs = (o.favs || []).filter(n => !me.favs.includes(n)).map(findFood).filter(Boolean);
        if (theirs.length) html += `<div class="dt-dd-label">👥 ${esc(o.nickname || '상대')}의 즐겨찾기</div>` + theirs.slice(0, 10).map(row).join('');
      }
      const shown = new Set([...me.favs, ...others().flatMap(o => o.favs || [])]);
      const recent = recentFoods().filter(f => !shown.has(f.name)).slice(0, 6);
      if (recent.length) html += `<div class="dt-dd-label">최근 먹은 음식</div>` + recent.map(row).join('');
      recent.forEach(f => shown.add(f.name));
      // 직접 추가한 음식 (나·상대 모두, 시중 상품 포함)
      const customs = allFoods().filter(f => (f.own || f.by) && !shown.has(f.name)).slice(0, 12);
      if (customs.length) html += `<div class="dt-dd-label">✍️ 직접 추가한 음식 (함께 사용)</div>` + customs.map(row).join('');
      html += `<button class="dt-dd-add" data-act="newfood">＋ 음식 직접 추가</button>`;
    } else {
      const res = searchFoods(q);
      html += res.length ? res.map(row).join('') : '';
      html += productSection(q, res.length);
      html += `<button class="dt-dd-add" data-act="newfood">＋ '${esc(q)}' 직접 추가</button>`;
    }
    dd.innerHTML = html;
  }
  // ── 시중 상품 (식약처 식품영양성분 DB, 워커 경유) ──────────
  function productKcal(it) {
    const per100 = it.kcal * 100 / (it.base || 100);
    return it.weight ? { unit: '개', kcal: Math.round(per100 * it.weight / 100), grams: it.weight }
                     : { unit: '인분', kcal: Math.round(it.kcal), grams: it.base || 100 };
  }
  function productSection(q, localCount) {
    if (norm(q).length < 2 || typeof PUSH_SERVER_URL === 'undefined') {
      return localCount ? '' : `<div class="dt-dd-empty">'${esc(q)}' 검색 결과가 없어요</div>`;
    }
    if (q !== apiQuery) {
      clearTimeout(apiTimer);
      apiState = 'loading';
      apiTimer = setTimeout(() => fetchProducts(q), 450);
    }
    if (apiState === 'off') return localCount ? '' : `<div class="dt-dd-empty">'${esc(q)}' 검색 결과가 없어요</div>`;
    let body;
    if (apiState === 'loading') body = '<div class="dt-dd-empty">식약처 DB에서 찾는 중…</div>';
    else if (apiState === 'error') body = '<div class="dt-dd-empty">상품 검색에 실패했어요. 잠시 후 다시 시도해 주세요</div>';
    else if (!apiItems.length) body = `<div class="dt-dd-empty">시중 상품 중 '${esc(q)}' 결과가 없어요</div>`;
    else body = apiItems.map((it, i) => {
      const k = productKcal(it);
      return `<div class="dt-dd-row" data-act="pickapi" data-i="${i}" role="button">
        <div class="dt-dd-main"><div class="dt-dd-name">${esc(it.name)}${it.maker ? `<span class="dt-tag shop">${esc(it.maker)}</span>` : ''}</div>
        <div class="dt-dd-sub">1${k.unit}(${fmtK(k.grams)}g) ${fmtK(k.kcal)}kcal</div></div>
      </div>`;
    }).join('');
    return `<div class="dt-dd-label">🏷 시중 상품 · 식약처</div>${body}`;
  }
  async function fetchProducts(q) {
    apiQuery = q;
    try {
      const r = await fetch(`${PUSH_SERVER_URL}/food/search?q=${encodeURIComponent(q)}`);
      if (r.status === 404 || r.status === 503) { apiState = 'off'; apiItems = []; }
      else if (!r.ok) throw new Error(`HTTP ${r.status}`);
      else { apiItems = ((await r.json()).items || []).filter(it => it && it.name && it.kcal != null); apiState = 'ok'; }
    } catch (e) {
      console.warn('product search failed:', e);
      apiState = 'error';
    }
    const input = root && root.querySelector('#dtSearch');
    if (input && input.value.trim() === q) renderDropdown();
  }
  function pickProduct(i) {
    const it = apiItems[i];
    if (!it) return;
    const k = productKcal(it);
    const per = v => v == null ? null : Math.round(v * 100 / (it.base || 100) * 10) / 10;
    const rec = { name: it.name, unit: k.unit, kcal: k.kcal, grams: k.grams, maker: it.maker || '', src: 'mfds',
      p100: per(it.p), f100: per(it.f), c100: per(it.c) };
    me.myFoods[norm(it.name)] = rec;   // 한 번 고르면 내 음식으로 저장 → 즐겨찾기·최근·상대 검색에도 나옴
    saveDietLocal();
    scheduleSave();
    amountSheet({ food: customToFood(rec) });
  }

  function recentFoods() {
    const seen = new Set(), out = [];
    const dates = Object.keys(me.meals).sort().reverse();
    for (const d of dates) {
      for (const e of [...me.meals[d]].reverse()) {
        if (!e.food || seen.has(e.food)) continue;
        seen.add(e.food);
        const f = findFood(e.food);
        if (f) out.push(f);
        if (out.length >= 12) return out;
      }
    }
    return out;
  }
  function closeSearch() {
    searchOpen = false;
    const input = root.querySelector('#dtSearch');
    if (input) { input.value = ''; input.blur(); }
    renderDropdown();
  }

  function toggleFav(name) {
    const i = me.favs.indexOf(name);
    if (i >= 0) me.favs.splice(i, 1); else me.favs.unshift(name);
    saveDietLocal();
  }

  function quickAdd() {
    const input = root.querySelector('#dtSearch');
    const items = parseInput(input.value);
    if (!items.length) return;
    // 수량 없이 음식 하나만 쓴 경우엔 양 고르는 창을 띄움
    if (items.length === 1 && items[0].food && !/\d|반|한|두|세|네/.test(input.value)) { amountSheet({ food: items[0].food }); return; }
    const list = me.meals[curDate] = me.meals[curDate] || [];
    let unknown = 0;
    for (const it of items) {
      if (it.kcal == null) unknown++;
      if (it.food) list.push(makeEntry(it.food, it.unit, it.amount, curMeal));
      else list.push({ id: uid(), food: it.name, unit: it.unit, amount: it.amount, kcal: it.kcal, meal: curMeal, t: Date.now() });
    }
    closeSearch();
    changed();
    toast(unknown ? `칼로리를 모르는 음식 ${unknown}개 — 눌러서 고쳐 주세요` : `${items.length}개 추가했어요`);
  }

  function macroBars(eaten, target) {
    const row = (label, key, color) => {
      const v = eaten[key], t = target && target[key];
      const pct = t ? Math.min(100, Math.round(100 * v / t)) : 0;
      return `<div class="dt-mrow"><span class="dt-mlabel">${label}</span>
        ${t ? `<span class="dt-mbar"><span style="width:${pct}%;background:${color}"></span></span>` : ''}
        <span class="dt-mval${t && v > t ? ' over' : ''}">${v}${t ? `/${t}` : ''}g</span></div>`;
    };
    return `<div class="dt-mbars">${row('탄', 'c', '#FFB74D')}${row('단', 'p', '#E91E63')}${row('지', 'f', '#64B5F6')}</div>`;
  }

  function personCard(name, list, goal, isMe, macros) {
    const total = totalOf(list);
    const pct = goal ? Math.min(100, Math.round(100 * total / goal)) : 0;
    const over = goal && total > goal;
    return `<button class="dt-person${isMe ? ' me' : ''}" ${isMe ? 'data-act="goal"' : 'disabled'}>
      <div class="dt-person-name">${esc(name)}</div>
      <div class="dt-person-kcal${over ? ' over' : ''}">${fmtK(total)}<span> kcal</span></div>
      ${goal ? `<div class="dt-bar"><span style="width:${pct}%"></span></div><div class="dt-goal">목표 ${fmtK(goal)}${over ? ` · ${fmtK(total - goal)} 초과` : ` · ${fmtK(goal - total)} 남음`}</div>`
             : (isMe ? '<div class="dt-goal">목표 칼로리 계산 ›</div>' : '<div class="dt-goal">&nbsp;</div>')}
      ${macroBars(macroTotal(list), macros)}
    </button>`;
  }

  function entryLabel(e) {
    if (e.label && !e.food) return e.label;                       // 이전 버전 기록
    if (!e.unit) return e.food || e.label || '';
    return `${e.food} ${fmtAmt(e.amount)}${e.unit}`;
  }

  function itemSub(e) {
    const m = entryMacros(e);
    const parts = [];
    if (m) parts.push(`탄 ${Math.round(m.c)} · 단 ${Math.round(m.p)} · 지 ${Math.round(m.f)}g`);
    if (e.with && e.with.length) parts.push(`👥 ${e.with.map(esc).join('·')}와 함께`);
    if (e.from) parts.push(`👥 ${esc(e.from)}님이 함께 기록`);
    if (e.pending) parts.push('반영 대기');
    return parts.length ? `<small class="dt-item-sub">${parts.join(' · ')}</small>` : '';
  }

  function mealGroups(list, editable) {
    if (!list || !list.length) return `<div class="dt-empty">${editable ? '아직 기록이 없어요' : '기록 없음'}</div>`;
    return MEALS.map(m => {
      const items = list.filter(e => (e.meal || '간식') === m);
      if (!items.length) return '';
      return `<div class="dt-group">
        <div class="dt-group-head"><span>${m}</span><span>${fmtK(totalOf(items))} kcal</span></div>
        ${items.map(e => editable
          ? `<div class="dt-item" data-act="editentry" data-id="${e.id}" role="button">
              <span class="dt-item-name">${esc(entryLabel(e))}${itemSub(e)}</span>
              <span class="dt-kcal${e.kcal == null ? ' unknown' : ''}">${e.kcal == null ? '? kcal' : `${fmtK(e.kcal)} kcal`}</span>
              <button class="dt-del" data-act="del" data-id="${e.id}" aria-label="삭제">✕</button>
            </div>`
          : `<div class="dt-item">
              <span class="dt-item-name">${esc(entryLabel(e))}${itemSub(e)}</span>
              <span class="dt-kcal ro">${e.kcal == null ? '?' : fmtK(e.kcal)} kcal</span>
            </div>`).join('')}
      </div>`;
    }).join('');
  }

  function renderLists() {
    if (!root || root.classList.contains('hidden')) return;
    const p = profile();
    const mine = me.meals[curDate] || [];
    const os = others();
    root.querySelector('#dtSummary').innerHTML = `<div class="dt-people">${personCard(p.nickname || '나', mine, me.goal, true, macrosFor(me.goal, me.body))}${
      os.map(o => personCard(o.nickname || '이름 없음', partnerMeals(o, curDate), o.goal, false, o.macros)).join('')}</div>`;
    root.querySelector('#dtLists').innerHTML =
      `<div class="dt-section"><div class="dt-section-title">내 기록</div>${mealGroups(mine, true)}</div>` +
      os.map(o => `<div class="dt-section"><div class="dt-section-title">${esc(o.nickname || '이름 없음')}의 기록${
        o.updatedAt ? ` <span>${relTime(o.updatedAt)} 업데이트</span>` : ''}</div>${mealGroups(partnerMeals(o, curDate), false)}</div>`).join('');
  }

  function relTime(ts) {
    const diff = Math.max(0, Date.now() - ts);
    if (diff < 60000) return '방금';
    if (diff < 3600000) return `${Math.floor(diff / 60000)}분 전`;
    if (diff < 86400000) return `${Math.floor(diff / 3600000)}시간 전`;
    const d = new Date(ts);
    return `${d.getMonth() + 1}/${d.getDate()}`;
  }

  // ── 아래에서 올라오는 창 ───────────────────────────────
  function sheet(html, onMount, opts = {}) {
    const bd = document.createElement('div');
    bd.className = 'dt-sheet-backdrop';
    bd.innerHTML = `<div class="dt-sheet">${html}</div>`;
    root.appendChild(bd);
    const el = bd.querySelector('.dt-sheet');
    const closeIt = () => { bd.remove(); if (opts.onClose) opts.onClose(); };
    bd.addEventListener('click', ev => {
      if (ev.target === bd && !opts.modal) closeIt();
      ev.stopPropagation();
    });
    onMount(el, closeIt);
    return closeIt;
  }

  // 양 고르기: { food } 새로 추가 / { entry } 기존 기록 고치기
  function amountSheet({ food, entry }) {
    const f = food || (entry && findFood(entry.food));
    if (!f) { manualKcalSheet(entry); return; }
    const opts = unitOptions(f);
    const last = me.lastUse[f.name];
    let unit = entry ? entry.unit : (last && opts.find(o => o.u === last.unit) ? last.unit : opts[0].u);
    if (!opts.find(o => o.u === unit)) unit = opts[0].u;
    let amount = entry ? entry.amount : (last && last.unit === unit ? last.amount : defaultAmount(f, unit));
    let meal = entry ? (entry.meal || curMeal) : curMeal;
    const withIds = [];

    sheet(`
      <div class="dt-sheet-head">
        <div><div class="dt-sheet-title">${esc(f.name)}</div><div class="dt-sheet-sub">${servingText(f)}</div></div>
        <button class="dt-star big${me.favs.includes(f.name) ? ' on' : ''}" data-s="fav" aria-label="즐겨찾기">${me.favs.includes(f.name) ? '★' : '☆'}</button>
      </div>
      <div class="dt-units">${opts.map(o => `<button class="dt-unit" data-s="unit" data-u="${esc(o.u)}">${esc(o.u)}</button>`).join('')}</div>
      <div class="dt-amount-row">
        <button class="dt-step" data-s="minus">−</button>
        <div class="dt-amount"><input class="dt-amount-input" inputmode="decimal"><span class="dt-amount-unit"></span></div>
        <button class="dt-step" data-s="plus">＋</button>
      </div>
      <div class="dt-quick"></div>
      <div class="dt-kcal-big"><b></b> kcal</div>
      <div class="dt-kcal-macros"></div>
      ${!entry && others().length ? `<div class="dt-with">
        <span>함께 먹은 사람</span>
        ${others().map(o => `<button class="dt-unit" data-s="with" data-pid="${esc(o.playerId)}">👥 ${esc(o.nickname || '상대')}</button>`).join('')}
      </div>` : ''}
      <div class="dt-meal-tabs small">${MEALS.map(m => `<button class="dt-meal-tab" data-s="meal" data-meal="${m}">${m}</button>`).join('')}</div>
      <div class="sl-win-btns">
        ${entry ? '<button class="sl-btn ghost" data-s="delete">삭제</button>' : '<button class="sl-btn ghost" data-s="cancel">취소</button>'}
        <button class="sl-btn" data-s="ok">${entry ? '저장' : '추가'}</button>
      </div>
      ${f.own ? '<button class="dt-link" data-s="delfood">내 음식에서 삭제</button>' : ''}
    `, (el, closeIt) => {
      const input = el.querySelector('.dt-amount-input');
      const update = (fromInput) => {
        el.querySelectorAll('.dt-unit').forEach(b => b.classList.toggle('on', b.dataset.u === unit));
        el.querySelectorAll('[data-s=meal]').forEach(b => b.classList.toggle('on', b.dataset.meal === meal));
        if (!fromInput) input.value = fmtAmt(amount);
        el.querySelector('.dt-amount-unit').textContent = unit;
        const kNow = kcalFor(f, unit, amount || 0);
        el.querySelector('.dt-kcal-big b').textContent = fmtK(kNow);
        const mNow = macrosFromKcal(kNow, f.frac);
        el.querySelector('.dt-kcal-macros').textContent = mNow
          ? `탄수화물 ${Math.round(mNow.c)}g · 단백질 ${Math.round(mNow.p)}g · 지방 ${Math.round(mNow.f)}g` : '탄단지 정보 없음';
        el.querySelectorAll('[data-s=with]').forEach(b => b.classList.toggle('on', withIds.includes(b.dataset.pid)));
        const quick = (unit === 'g' || unit === 'ml')
          ? [50, 100, 150, 200, 300].map(v => [v, `${v}`])
          : [[0.5, '½'], [1, '1'], [1.5, '1½'], [2, '2'], [3, '3']];
        el.querySelector('.dt-quick').innerHTML = quick.map(([v, t]) =>
          `<button class="dt-q${Math.abs(v - amount) < 1e-9 ? ' on' : ''}" data-s="q" data-v="${v}">${t}</button>`).join('');
      };
      update();
      input.addEventListener('input', () => {
        const v = parseFloat(input.value);
        amount = isFinite(v) && v >= 0 ? v : 0;
        update(true);
      });
      el.addEventListener('click', ev => {
        const b = ev.target.closest('[data-s]');
        if (!b) return;
        const s = b.dataset.s;
        if (s === 'unit') {
          const was = unit; unit = b.dataset.u;
          if (was !== unit) amount = (last && last.unit === unit) ? last.amount : defaultAmount(f, unit);
          update();
        } else if (s === 'minus') { amount = Math.max(0, +(amount - stepOf(unit)).toFixed(2)); update(); }
        else if (s === 'plus') { amount = +(amount + stepOf(unit)).toFixed(2); update(); }
        else if (s === 'q') { amount = parseFloat(b.dataset.v); update(); }
        else if (s === 'meal') { meal = b.dataset.meal; update(); }
        else if (s === 'with') {
          const i = withIds.indexOf(b.dataset.pid);
          if (i >= 0) withIds.splice(i, 1); else withIds.push(b.dataset.pid);
          update();
        }
        else if (s === 'fav') {
          toggleFav(f.name);
          const on = me.favs.includes(f.name);
          b.classList.toggle('on', on); b.textContent = on ? '★' : '☆';
          renderDropdown();
        } else if (s === 'cancel') closeIt();
        else if (s === 'delete') { delEntry(entry.id); closeIt(); }
        else if (s === 'delfood') {
          delete me.myFoods[Object.keys(me.myFoods).find(k => norm(me.myFoods[k].name) === norm(f.name))];
          me.favs = me.favs.filter(n => n !== f.name);
          changed(); renderDropdown(); closeIt(); toast('내 음식에서 삭제했어요');
        } else if (s === 'ok') {
          if (!(amount > 0)) { toast('양을 입력해 주세요'); return; }
          if (entry) {
            const fresh = makeEntry(f, unit, amount, meal);
            delete fresh.id; delete fresh.t;
            Object.assign(entry, fresh, { label: undefined });
          } else {
            const list = me.meals[curDate] = me.meals[curDate] || [];
            const names = withIds.map(id => (others().find(o => o.playerId === id) || {}).nickname || '상대');
            list.push(makeEntry(f, unit, amount, meal, names.length ? { with: names } : null));
            // 함께 기록: 상대에게 같은 기록을 보냄 → 상대 앱이 받아서 자기 기록으로 넣음
            const myName = profile().nickname || '상대';
            for (const pid of withIds) {
              me.gifts.push({ id: uid(), to: pid, date: curDate, entry: makeEntry(f, unit, amount, meal, { from: myName }) });
            }
            if (withIds.length) toast(`${names.join('·')}님 기록에도 함께 넣었어요`);
          }
          me.lastUse[f.name] = { unit, amount };
          if (!entry) closeSearch();
          changed();
          closeIt();
        }
      });
    });
  }

  // 음식표에 없는 기록(이전 버전·빠른 입력)의 칼로리 직접 고치기
  function manualKcalSheet(entry) {
    if (!entry) return;
    sheet(`
      <div class="dt-sheet-title">${esc(entryLabel(entry))}</div>
      <div class="dt-sheet-sub">음식표에 없는 음식이에요. 칼로리를 입력하거나 내 음식으로 등록해 두면 다음부터 검색돼요.</div>
      <input class="sl-input" inputmode="numeric" placeholder="kcal" value="${entry.kcal == null ? '' : entry.kcal}">
      <div class="sl-win-btns">
        <button class="sl-btn ghost" data-s="delete">삭제</button>
        <button class="sl-btn" data-s="ok">저장</button>
      </div>
      <button class="dt-link" data-s="register">'${esc(entry.food || entryLabel(entry))}' 내 음식으로 등록</button>
    `, (el, closeIt) => {
      const input = el.querySelector('input');
      setTimeout(() => input.focus(), 50);
      el.addEventListener('click', ev => {
        const b = ev.target.closest('[data-s]');
        if (!b) return;
        if (b.dataset.s === 'delete') { delEntry(entry.id); closeIt(); }
        else if (b.dataset.s === 'ok') {
          const n = parseFloat(input.value);
          if (!isFinite(n)) { toast('숫자를 입력해 주세요'); return; }
          entry.kcal = Math.round(n); changed(); closeIt();
        } else if (b.dataset.s === 'register') {
          closeIt();
          newFoodSheet(entry.food || entryLabel(entry), f => {
            Object.assign(entry, { food: f.name, unit: f.unit, amount: 1, kcal: f.kcal, label: undefined });
            changed();
          });
        }
      });
    });
  }

  // 음식 직접 추가
  function newFoodSheet(name, after) {
    const UNITS = ['인분', '개', '조각', '그릇', '접시', '잔', '봉지', '팩'];
    let unit = '인분';
    sheet(`
      <div class="dt-sheet-title">음식 직접 추가</div>
      <div class="dt-sheet-sub">등록하면 검색에 나오고, 동기화한 사람과도 공유돼요</div>
      <label class="dt-field"><span>이름</span><input class="sl-input" data-f="name" maxlength="20" placeholder="예: 엄마표 잡채" value="${esc(name || '')}"></label>
      <div class="dt-field"><span>기준 단위</span><div class="dt-units">${UNITS.map(u => `<button class="dt-unit${u === unit ? ' on' : ''}" data-s="unit" data-u="${u}">${u}</button>`).join('')}</div></div>
      <label class="dt-field"><span>1<b class="dt-unit-name">${unit}</b> 칼로리 (kcal)</span><input class="sl-input" data-f="kcal" inputmode="numeric" placeholder="예: 350"></label>
      <label class="dt-field"><span>1<b class="dt-unit-name">${unit}</b> 중량 (g, 선택)</span><input class="sl-input" data-f="grams" inputmode="numeric" placeholder="입력하면 g로도 기록 가능"></label>
      <div class="dt-field"><span>1<b class="dt-unit-name">${unit}</b> 탄단지 (g, 선택)</span><div class="dt-grid3">
        <input class="sl-input" data-f="c" inputmode="decimal" placeholder="탄수화물">
        <input class="sl-input" data-f="p" inputmode="decimal" placeholder="단백질">
        <input class="sl-input" data-f="f" inputmode="decimal" placeholder="지방"></div></div>
      <div class="sl-win-btns">
        <button class="sl-btn ghost" data-s="cancel">취소</button>
        <button class="sl-btn" data-s="ok">등록</button>
      </div>
    `, (el, closeIt) => {
      const val = f => el.querySelector(`[data-f=${f}]`).value.trim();
      setTimeout(() => el.querySelector(name ? '[data-f=kcal]' : '[data-f=name]').focus(), 50);
      el.addEventListener('click', ev => {
        const b = ev.target.closest('[data-s]');
        if (!b) return;
        if (b.dataset.s === 'unit') {
          unit = b.dataset.u;
          el.querySelectorAll('.dt-unit').forEach(x => x.classList.toggle('on', x.dataset.u === unit));
          el.querySelectorAll('.dt-unit-name').forEach(x => { x.textContent = unit; });
        } else if (b.dataset.s === 'cancel') closeIt();
        else if (b.dataset.s === 'ok') {
          const nm = val('name');
          const kcal = parseFloat(val('kcal'));
          const grams = parseFloat(val('grams'));
          if (!nm) { toast('이름을 입력해 주세요'); return; }
          if (!isFinite(kcal) || kcal < 0) { toast('칼로리를 입력해 주세요'); return; }
          const rec = { name: nm, unit, kcal: Math.round(kcal), grams: isFinite(grams) && grams > 0 ? grams : 0 };
          for (const k of ['c', 'p', 'f']) { const v = parseFloat(val(k)); if (isFinite(v) && v >= 0) rec[k] = v; }
          me.myFoods[norm(nm)] = rec;
          saveDietLocal();
          scheduleSave();
          closeIt();
          if (after) after(rec);
          else amountSheet({ food: customToFood(rec) });
        }
      });
    });
  }

  // 목표 칼로리 계산
  function goalSheet(first) {
    const b = Object.assign({ sex: '', age: '', height: '', weight: '', activity: 1.55, plan: -500 }, me.body || {});
    sheet(`
      <div class="dt-sheet-title">목표 칼로리 계산</div>
      <div class="dt-sheet-sub">키·몸무게·나이는 이 기기에만 저장되고, 공유되는 건 목표 칼로리와 탄단지 목표뿐이에요</div>
      <div class="dt-field"><span>성별</span><div class="dt-seg">
        <button class="dt-unit" data-s="sex" data-v="f">여성</button><button class="dt-unit" data-s="sex" data-v="m">남성</button></div></div>
      <div class="dt-grid3">
        <label class="dt-field"><span>나이</span><input class="sl-input" data-f="age" inputmode="numeric" placeholder="세" value="${b.age}"></label>
        <label class="dt-field"><span>키</span><input class="sl-input" data-f="height" inputmode="decimal" placeholder="cm" value="${b.height}"></label>
        <label class="dt-field"><span>몸무게</span><input class="sl-input" data-f="weight" inputmode="decimal" placeholder="kg" value="${b.weight}"></label>
      </div>
      <div class="dt-field"><span>활동량</span><div class="dt-acts">${ACTIVITY.map(a =>
        `<button class="dt-act" data-s="act" data-v="${a.k}"><b>${a.label}</b><small>${a.sub}</small></button>`).join('')}</div></div>
      <div class="dt-field"><span>목표</span><div class="dt-seg">${PLANS.map(p =>
        `<button class="dt-unit" data-s="plan" data-v="${p.k}">${p.label}</button>`).join('')}</div></div>
      <div class="dt-result"></div>
      <div class="sl-win-btns">
        <button class="sl-btn ghost" data-s="later">${first ? '나중에' : '취소'}</button>
        <button class="sl-btn" data-s="ok">목표로 설정</button>
      </div>
      <button class="dt-link" data-s="manual">직접 입력${me.goal ? ' · 목표 없애기' : ''}</button>
    `, (el, closeIt) => {
      const read = () => {
        b.age = parseFloat(el.querySelector('[data-f=age]').value);
        b.height = parseFloat(el.querySelector('[data-f=height]').value);
        b.weight = parseFloat(el.querySelector('[data-f=weight]').value);
      };
      const update = () => {
        read();
        el.querySelectorAll('[data-s=sex]').forEach(x => x.classList.toggle('on', x.dataset.v === b.sex));
        el.querySelectorAll('[data-s=act]').forEach(x => x.classList.toggle('on', +x.dataset.v === +b.activity));
        el.querySelectorAll('[data-s=plan]').forEach(x => x.classList.toggle('on', +x.dataset.v === +b.plan));
        const r = calcGoal(b);
        el.querySelector('.dt-result').innerHTML = r
          ? `<div class="dt-result-rows">
               <div><span>기초대사량</span><b>${fmtK(r.bmr)} kcal</b></div>
               <div><span>하루 소모량</span><b>${fmtK(r.tdee)} kcal</b></div>
             </div>
             <div class="dt-result-goal">하루 목표 <b>${fmtK(r.goal)}</b> kcal</div>
             ${(m => `<div class="dt-macro-goal">
               <div><span>탄수화물</span><b>${m.c}g</b></div>
               <div><span>단백질</span><b>${m.p}g</b></div>
               <div><span>지방</span><b>${m.f}g</b></div></div>`)(macrosFor(r.goal, b))}
             ${r.floored ? `<div class="dt-result-note">너무 적게 먹지 않도록 ${b.sex === 'm' ? '남성 1,500' : '여성 1,200'}kcal 아래로는 내리지 않았어요</div>` : ''}`
          : '<div class="dt-result-empty">성별·나이·키·몸무게를 입력하면 계산돼요</div>';
      };
      update();
      el.addEventListener('input', update);
      el.addEventListener('click', ev => {
        const x = ev.target.closest('[data-s]');
        if (!x) return;
        const s = x.dataset.s;
        if (s === 'sex') { b.sex = x.dataset.v; update(); }
        else if (s === 'act') { b.activity = +x.dataset.v; update(); }
        else if (s === 'plan') { b.plan = +x.dataset.v; update(); }
        else if (s === 'later') { if (first) { me.goalSkipped = true; saveDietLocal(); } closeIt(); }
        else if (s === 'manual') { closeIt(); manualGoalSheet(); }
        else if (s === 'ok') {
          read();
          const r = calcGoal(b);
          if (!r) { toast('성별·나이·키·몸무게를 모두 입력해 주세요'); return; }
          me.body = { sex: b.sex, age: b.age, height: b.height, weight: b.weight, activity: b.activity, plan: b.plan };
          me.goal = r.goal;
          changed();
          closeIt();
          const mm = macrosFor(r.goal, me.body);
          toast(`목표 ${fmtK(r.goal)}kcal · ${macroText(mm)}`);
        }
      });
    }, { modal: first });
  }

  function manualGoalSheet() {
    sheet(`
      <div class="dt-sheet-title">목표 칼로리 직접 입력</div>
      <div class="dt-sheet-sub">비우면 목표 없이 합계만 보여요</div>
      <input class="sl-input" inputmode="numeric" placeholder="예: 1800" value="${me.goal || ''}">
      <div class="sl-win-btns">
        <button class="sl-btn ghost" data-s="cancel">취소</button>
        <button class="sl-btn" data-s="ok">저장</button>
      </div>
    `, (el, closeIt) => {
      const input = el.querySelector('input');
      setTimeout(() => input.focus(), 50);
      el.addEventListener('click', ev => {
        const x = ev.target.closest('[data-s]');
        if (!x) return;
        if (x.dataset.s === 'cancel') closeIt();
        else {
          const n = parseInt(input.value.replace(/[^\d]/g, ''), 10);
          me.goal = isFinite(n) && n > 0 ? n : 0;
          changed();
          closeIt();
        }
      });
    });
  }

  function nicknameDialog(first, after) {
    sheet(`
      <div class="dt-sheet-title">${first ? '닉네임을 정해 주세요' : '닉네임 변경'}</div>
      <div class="dt-sheet-sub">식단·퍼즐 기록에 함께 표시돼요</div>
      <input class="sl-input" maxlength="10" placeholder="예: 시아" value="${esc(profile().nickname || '')}">
      <div class="sl-win-btns">
        ${first ? '' : '<button class="sl-btn ghost" data-s="cancel">취소</button>'}
        <button class="sl-btn" data-s="ok">확인</button>
      </div>
    `, (el, closeIt) => {
      const input = el.querySelector('input');
      setTimeout(() => input.focus(), 50);
      const ok = () => {
        const name = input.value.trim().slice(0, 10);
        if (!name) { toast('닉네임을 입력해 주세요'); return; }
        setNickname(name);
        saveDietLocal();
        render();
        scheduleSave();
        closeIt();
        if (after) after();
      };
      input.addEventListener('keydown', ev => { if (ev.key === 'Enter' && !ev.isComposing) ok(); });
      el.addEventListener('click', ev => {
        const x = ev.target.closest('[data-s]');
        if (!x) return;
        if (x.dataset.s === 'cancel') closeIt(); else ok();
      });
    }, { modal: first });
  }

  // ── 사진으로 기록 (워커 → Gemini가 음식·양 추정) ──────────────
  // 사진을 긴 변 1024px JPEG로 줄여서 base64로
  function shrinkImage(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        const k = Math.min(1, 1024 / Math.max(img.naturalWidth, img.naturalHeight));
        const c = document.createElement('canvas');
        c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        URL.revokeObjectURL(url);
        resolve(c.toDataURL('image/jpeg', 0.82));
      };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('사진을 열 수 없어요')); };
      img.src = url;
    });
  }
  function pickPhoto() {
    if (typeof PUSH_SERVER_URL === 'undefined' || !PUSH_SERVER_URL) { toast('서버 주소가 없어요'); return; }
    const inp = document.createElement('input');
    inp.type = 'file'; inp.accept = 'image/*';
    inp.style.display = 'none';
    inp.addEventListener('change', () => { const f = inp.files && inp.files[0]; inp.remove(); if (f) analyzePhoto(f); });
    root.appendChild(inp);
    inp.click();
  }
  async function analyzePhoto(file) {
    let dataUrl;
    try { dataUrl = await shrinkImage(file); } catch (e) { toast(e.message); return; }
    let cancelled = false;
    const closeWait = sheet(`
      <img class="dt-photo-prev" src="${dataUrl}" alt="">
      <div class="dt-photo-wait"><span class="dt-spin"></span> 음식과 양을 알아보는 중…</div>
      <div class="sl-win-btns"><button class="sl-btn ghost" data-s="cancel">취소</button></div>`,
      (el, closeIt) => el.querySelector('[data-s=cancel]').onclick = () => { cancelled = true; closeIt(); },
      { modal: true, onClose: () => { cancelled = true; } });
    let items;
    try {
      const r = await fetch(`${PUSH_SERVER_URL}/food/photo`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ image: dataUrl, mime: 'image/jpeg' }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || `서버 오류 (${r.status})`);
      items = j.items || [];
    } catch (e) {
      if (!cancelled) { closeWait(); toast(`사진 인식 실패: ${e.message}`); }
      return;
    }
    if (cancelled) return;
    closeWait();
    if (!items.length) { toast('사진에서 음식을 찾지 못했어요'); return; }
    photoResultSheet(items, dataUrl);
  }
  // 인식 결과 → 음식표에 정확히 같은 이름(별칭 포함)이 있으면 음식표 값, 없으면 AI 추정값
  function matchFood(name) {
    const k = norm(name);
    return allFoods().find(f => f.names.includes(k) && f.g100) || null;
  }
  function photoRow(it) {
    const f = matchFood(it.name);
    const grams = it.grams > 0 ? it.grams : (f && f.grams) || 100;
    let per; // 1g당 { kcal, c, p, f }
    if (f) {
      const kg = f.g100 / 100, fr = f.frac;
      per = { kcal: kg, c: fr ? kg * fr.c / 4 : null, p: fr ? kg * fr.p / 4 : null, f: fr ? kg * fr.f / 9 : null };
    } else {
      const d = v => (v != null && grams > 0 ? v / grams : null);
      per = { kcal: d(it.kcal) || 0, c: d(it.c), p: d(it.p), f: d(it.f) };
      if (per.c == null && per.p == null && per.f == null) {
        const fr = fracOf(CAT_MACROS.side); Object.assign(per, { c: per.kcal * fr.c / 4, p: per.kcal * fr.p / 4, f: per.kcal * fr.f / 9 });
      }
    }
    return { on: true, name: f ? f.name : it.name, aiName: it.name, food: f, grams: Math.round(grams), per,
      hint: it.amount && it.unit ? `${fmtAmt(it.amount)}${it.unit}` : '' };
  }
  function rowVals(r) {
    const g = r.grams || 0, r1 = v => (v == null ? undefined : Math.round(v * g * 10) / 10);
    return { kcal: Math.round(r.per.kcal * g), c: r1(r.per.c), p: r1(r.per.p), f: r1(r.per.f) };
  }
  function photoEntry(r, meal, extra) {
    const v = rowVals(r);
    const unit = r.food && r.food.cat === 'drink' ? 'ml' : 'g';
    return Object.assign({ id: uid(), food: r.name, unit, amount: r.grams, kcal: v.kcal, c: v.c, p: v.p, f: v.f,
      meal, t: Date.now(), photo: true }, extra || {});
  }
  function photoResultSheet(items, dataUrl) {
    const rows = items.map(photoRow);
    let meal = curMeal;
    const withIds = [];
    sheet(`
      <div class="dt-photo-head">
        <img class="dt-photo-thumb" src="${dataUrl}" alt="">
        <div><div class="dt-sheet-title">사진에서 찾은 음식</div>
        <div class="dt-sheet-sub">양은 추정치예요. 그램을 고치거나 빼고 추가하세요.</div></div>
      </div>
      <div class="dt-photo-list"></div>
      <div class="dt-photo-total"></div>
      ${others().length ? `<div class="dt-with"><span>함께 먹은 사람</span>
        ${others().map(o => `<button class="dt-unit" data-s="with" data-pid="${esc(o.playerId)}">👥 ${esc(o.nickname || '상대')}</button>`).join('')}
      </div>` : ''}
      <div class="dt-meal-tabs small">${MEALS.map(m => `<button class="dt-meal-tab" data-s="meal" data-meal="${m}">${m}</button>`).join('')}</div>
      <div class="sl-win-btns">
        <button class="sl-btn ghost" data-s="cancel">취소</button>
        <button class="sl-btn" data-s="ok">추가</button>
      </div>`, (el, closeIt) => {
      const list = el.querySelector('.dt-photo-list');
      const drawTotal = () => {
        const on = rows.filter(r => r.on);
        const t = on.reduce((a, r) => { const v = rowVals(r); a.k += v.kcal; a.c += v.c || 0; a.p += v.p || 0; a.f += v.f || 0; return a; }, { k: 0, c: 0, p: 0, f: 0 });
        el.querySelector('.dt-photo-total').innerHTML = `<b>${fmtK(t.k)} kcal</b> · 탄 ${Math.round(t.c)}g · 단 ${Math.round(t.p)}g · 지 ${Math.round(t.f)}g`;
        el.querySelector('[data-s=ok]').textContent = on.length ? `${on.length}개 추가` : '추가';
        rows.forEach((r, i) => {
          const v = rowVals(r), row = list.children[i];
          row.classList.toggle('off', !r.on);
          row.querySelector('.dt-pr-kcal').textContent = `${fmtK(v.kcal)}kcal`;
        });
      };
      list.innerHTML = rows.map((r, i) => `
        <div class="dt-pr" data-i="${i}">
          <button class="dt-pr-check" data-s="toggle" data-i="${i}" aria-label="선택">✓</button>
          <div class="dt-pr-main">
            <input class="dt-pr-name" data-i="${i}" value="${esc(r.name)}">
            <small>${r.food ? '음식표 기준' : 'AI 추정'}${r.hint ? ` · 약 ${esc(r.hint)}` : ''}</small>
          </div>
          <div class="dt-pr-g"><input class="dt-pr-grams" data-i="${i}" inputmode="numeric" value="${r.grams}"><span>${r.food && r.food.cat === 'drink' ? 'ml' : 'g'}</span></div>
          <div class="dt-pr-kcal"></div>
        </div>`).join('');
      const update = () => {
        el.querySelectorAll('[data-s=meal]').forEach(b => b.classList.toggle('on', b.dataset.meal === meal));
        el.querySelectorAll('[data-s=with]').forEach(b => b.classList.toggle('on', withIds.includes(b.dataset.pid)));
        drawTotal();
      };
      update();
      list.addEventListener('input', ev => {
        const i = +ev.target.dataset.i, r = rows[i];
        if (ev.target.classList.contains('dt-pr-grams')) {
          const v = parseFloat(ev.target.value); r.grams = isFinite(v) && v >= 0 ? v : 0; drawTotal();
        } else if (ev.target.classList.contains('dt-pr-name')) r.name = ev.target.value.trim() || r.aiName;
      });
      el.addEventListener('click', ev => {
        const b = ev.target.closest('[data-s]');
        if (!b) return;
        const s = b.dataset.s;
        if (s === 'toggle') { const r = rows[+b.dataset.i]; r.on = !r.on; drawTotal(); }
        else if (s === 'meal') { meal = b.dataset.meal; update(); }
        else if (s === 'with') {
          const i = withIds.indexOf(b.dataset.pid);
          if (i >= 0) withIds.splice(i, 1); else withIds.push(b.dataset.pid);
          update();
        } else if (s === 'cancel') closeIt();
        else if (s === 'ok') {
          const chosen = rows.filter(r => r.on && r.grams > 0);
          if (!chosen.length) { toast('추가할 음식을 골라 주세요'); return; }
          const day = me.meals[curDate] = me.meals[curDate] || [];
          const names = withIds.map(id => (others().find(o => o.playerId === id) || {}).nickname || '상대');
          const myName = profile().nickname || '상대';
          for (const r of chosen) {
            day.push(photoEntry(r, meal, names.length ? { with: names } : null));
            for (const pid of withIds) me.gifts.push({ id: uid(), to: pid, date: curDate, entry: photoEntry(r, meal, { from: myName }) });
          }
          changed();
          closeIt();
          toast(`${chosen.length}개 추가했어요${names.length ? ` · ${names.join('·')}님 기록에도 넣었어요` : ''}`);
        }
      });
    });
  }

  function delEntry(id) {
    const list = me.meals[curDate] || [];
    const i = list.findIndex(e => e.id === id);
    if (i < 0) return;
    list.splice(i, 1);
    if (!list.length) delete me.meals[curDate];
    changed();
  }

  function onClick(ev) {
    const el = ev.target.closest('[data-act]');
    // 검색창·드롭다운 밖을 누르면 드롭다운 닫기
    if (searchOpen && !ev.target.closest('.dt-input-card')) {
      const input = root.querySelector('#dtSearch');
      if (input && !input.value.trim()) { searchOpen = false; renderDropdown(); }
    }
    if (!el || !root.contains(el)) return;
    ev.stopPropagation();
    switch (el.dataset.act) {
      case 'close': close(); break;
      case 'prev': curDate = addDaysStr(curDate, -1); searchOpen = false; render(); break;
      case 'next': curDate = addDaysStr(curDate, 1); searchOpen = false; render(); break;
      case 'meal':
        curMeal = el.dataset.meal;
        root.querySelectorAll('.dt-input-card .dt-meal-tab').forEach(b => b.classList.toggle('on', b.dataset.meal === curMeal));
        break;
      case 'clearsearch': closeSearch(); break;
      case 'pick': { const f = findFood(el.dataset.name); if (f) amountSheet({ food: f }); break; }
      case 'pickapi': pickProduct(+el.dataset.i); break;
      case 'fav': toggleFav(el.dataset.name); renderDropdown(); break;
      case 'newfood': newFoodSheet(root.querySelector('#dtSearch').value.trim()); break;
      case 'editentry': { const e = (me.meals[curDate] || []).find(x => x.id === el.dataset.id); if (e) amountSheet({ entry: e }); break; }
      case 'del': delEntry(el.dataset.id); break;
      case 'goal': goalSheet(false); break;
      case 'nick': nicknameDialog(false); break;
      case 'photo': pickPhoto(); break;
    }
  }

  // 기기 뒤로가기 (app.js popstate에서 호출) — 처리했으면 true
  function back() {
    if (!root || root.classList.contains('hidden')) return false;
    const sh = root.querySelectorAll('.dt-sheet-backdrop');
    if (sh.length) {
      const top = sh[sh.length - 1];
      if (!profile().nickname && top.querySelector('.sl-input[maxlength="10"]')) return true;
      top.remove();
      return true;
    }
    if (searchOpen) { closeSearch(); return true; }
    close();
    return true;
  }

  document.addEventListener('visibilitychange', () => {
    if (!root || root.classList.contains('hidden')) return;
    if (document.hidden) { if (saveTimer) flushSave(true); }
    else refreshOthers().then(renderLists);
  });

  window.openDiet = open;
  window.dietBack = back;
  window.dietDaySummary = daySummary;
  window.dietSearch = searchFoods;   // 테스트·디버그용
  window.dietParse = parseInput;
  window.dietCalcGoal = calcGoal;
  window.dietMacros = macrosFor;
})();
