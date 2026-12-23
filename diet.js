// ── 식단 기록 ─────────────────────────────────────────────
// 먹은 음식을 쓰면 칼로리를 자동 계산하고, 같은 동기화 코드를 쓰는 사람끼리 실시간 공유한다.
// 내 기록은 이 기기(localStorage diet_v1)가 원본이고, 저장할 때 달력 데이터 data.diet[playerId]에
// 넣어 기존 달력 동기화로 보낸다. 저장 직전 서버 최신본을 먼저 받아 상대 기록·달력을 덮어쓰지 않는다.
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

  // ── 로컬 상태 ─────────────────────────────────────────
  let me = loadDiet();
  let root = null;
  let curDate = null;
  let curMeal = null;
  let pollTimer = null;
  let saveTimer = null;
  let saving = false;

  function loadDiet() {
    let d = null;
    try { d = JSON.parse(localStorage.getItem(DIET_KEY)); } catch (e) { /* 손상 시 새로 */ }
    if (!d || typeof d !== 'object') d = {};
    d.goal = d.goal || 0;
    d.meals = d.meals || {};
    d.custom = d.custom || {};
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

  // ── 칼로리 계산 ───────────────────────────────────────
  let _index = null;
  function foodIndex() {
    if (_index) return _index;
    _index = [];
    for (const [name, aliases, units, g100] of (window.DIET_FOODS || [])) {
      const names = [name, ...(aliases ? aliases.split('|') : [])].map(norm).filter(Boolean);
      _index.push({ name, names, units, g100 });
    }
    return _index;
  }

  // 공유된 사용자 지정 음식 (내 것 우선)
  function customFoods() {
    const all = {};
    const shared = (typeof data === 'object' && data && data.diet) || {};
    for (const p of Object.values(shared)) Object.assign(all, (p && p.custom) || {});
    Object.assign(all, me.custom);
    return all;
  }

  const NUM_WORDS = { 반: 0.5, 한: 1, 하나: 1, 두: 2, 둘: 2, 세: 3, 셋: 3, 네: 4, 넷: 4, 다섯: 5, 여섯: 6, 일곱: 7, 여덟: 8, 아홉: 9, 열: 10 };
  const UNIT_WORDS = 'kg|g|그램|ml|mL|리터|l|L|개|공기|그릇|조각|인분|잔|컵|캔|병|봉지|장|줄|쪽|알|마리|스쿱|팩|접시|모|덩이|토막|꼬치|송이|판|줌|입';
  const QTY_RE = new RegExp(
    `(\\d+\\/\\d+|\\d+(?:\\.\\d+)?|반|한|하나|두|둘|세|셋|네|넷|다섯|여섯|일곱|여덟|아홉|열)\\s*(${UNIT_WORDS})?(?![가-힣a-zA-Z])`);

  function parseAmount(tok) {
    if (tok in NUM_WORDS) return NUM_WORDS[tok];
    if (tok.includes('/')) { const [a, b] = tok.split('/').map(Number); return b ? a / b : 1; }
    return parseFloat(tok);
  }

  // 한 음식 조각 해석: "닭가슴살 200g" → { label, food, kcal }
  function parseOne(raw) {
    let text = raw.trim();
    if (!text) return null;
    // 직접 칼로리를 쓴 경우: "떡 300kcal", "샐러드 250칼로리"
    let kcalOverride = null;
    text = text.replace(/(\d+(?:\.\d+)?)\s*(kcal|킬로칼로리|칼로리)/i, (m, n) => { kcalOverride = parseFloat(n); return ' '; });
    // 수량
    let amount = 1, unit = null;
    const m = text.match(QTY_RE);
    if (m && m[0].trim() && (m[2] || /^\d/.test(m[1]) || NUM_WORDS[m[1]] !== undefined)) {
      // "한" "두" 같은 말은 단위가 붙어 있을 때만 수량으로 봄 (음식 이름 일부 오인 방지)
      if (m[2] || /^[\d]/.test(m[1])) {
        amount = parseAmount(m[1]);
        unit = m[2] || null;
        text = (text.slice(0, m.index) + ' ' + text.slice(m.index + m[0].length));
      }
    }
    // "반공기"처럼 붙여 쓴 경우는 위에서 처리됨. 남은 군더더기 제거
    const foodText = text.replace(/(먹음|먹었음|먹었어|먹었다|정도|약|쯤)/g, ' ').replace(/\s+/g, ' ').trim();
    if (!foodText) return null;
    const key = norm(foodText);

    let kcal = null, food = null;
    if (unit) unit = unit.replace('그램', 'g').replace('mL', 'ml').replace('리터', 'l').replace('L', 'l');
    const grams = unit === 'g' ? amount : unit === 'kg' ? amount * 1000 : unit === 'ml' ? amount : unit === 'l' ? amount * 1000 : null;

    const custom = customFoods();
    if (kcalOverride != null) {
      kcal = kcalOverride;
    } else if (custom[key] != null) {
      food = foodText;
      kcal = custom[key] * (grams != null ? 1 : amount);
    } else {
      const f = matchFood(key);
      if (f) {
        food = f.name;
        if (grams != null && f.g100) kcal = f.g100 * grams / 100;
        else {
          const units = Object.keys(f.units);
          const u = unit && f.units[unit] != null ? unit : units[0];
          kcal = f.units[u] * (grams != null ? 1 : amount);
        }
      }
    }
    const label = raw.trim().replace(/\s+/g, ' ');
    return { label, foodText, key, amount: grams != null ? 1 : amount, food, kcal: kcal == null ? null : Math.round(kcal) };
  }

  function matchFood(key) {
    let best = null, bestScore = 0;
    for (const f of foodIndex()) {
      for (const n of f.names) {
        let score = 0;
        if (key === n) score = 1000;
        else if (key.includes(n) && n.length >= 1) score = 100 + n.length * 10;   // "아이스아메리카노큰거" ⊃ "아이스아메리카노"
        else if (n.includes(key) && key.length >= 2) score = 50 + key.length * 5;   // "닭가슴" ⊂ "닭가슴살"
        if (score > bestScore) { bestScore = score; best = f; }
      }
    }
    // 한 글자 이름(김·배·감·떡 등)은 정확히 같을 때만 인정
    if (best && bestScore < 1000 && best.names.every(n => n.length === 1)) return null;
    return best;
  }

  // 한 줄 입력을 여러 음식으로: "밥 반공기, 김치찌개 + 계란말이"
  function parseInput(text) {
    return text.split(/[,，+\n·]|\s그리고\s|\s와\s|\s과\s|\s랑\s/).map(parseOne).filter(Boolean);
  }

  // ── 공유 ──────────────────────────────────────────────
  function sharedRecord() {
    const cutoff = addDaysStr(todayStr(), -SHARE_DAYS);
    const meals = {};
    for (const [d, list] of Object.entries(me.meals)) if (d >= cutoff && list.length) meals[d] = list;
    const p = profile();
    return { playerId: p.playerId, nickname: p.nickname || '', goal: me.goal, meals, custom: me.custom, updatedAt: me.updatedAt };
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
  }

  // ── 날짜별 합계 (달력 날짜 창에서 사용) ──────────────────
  function totalOf(list) { return (list || []).reduce((s, e) => s + (e.kcal || 0), 0); }
  function daySummary(ds) {
    const p = profile();
    const rows = [];
    const mine = me.meals[ds] || [];
    rows.push({ name: p.nickname || '나', kcal: totalOf(mine), count: mine.length, me: true });
    for (const o of others()) {
      const l = (o.meals || {})[ds] || [];
      rows.push({ name: o.nickname || '이름 없음', kcal: totalOf(l), count: l.length });
    }
    return rows;
  }

  // ── 화면 ──────────────────────────────────────────────
  function ensureRoot() {
    if (root) return;
    root = document.createElement('div');
    root.id = 'dietScreen';
    root.className = 'sl-screen dt-screen hidden';
    root.innerHTML = '<div class="sl-inner"></div>';
    document.body.appendChild(root);
    root.addEventListener('click', onClick);
    root.addEventListener('input', onInput);
    root.addEventListener('keydown', ev => {
      if (ev.key === 'Enter' && ev.target.id === 'dtInput' && !ev.isComposing) { ev.preventDefault(); addFromInput(); }
    });
  }

  function open(ds) {
    ensureRoot();
    me = loadDiet();
    curDate = ds || todayStr();
    curMeal = curDate === todayStr() ? defaultMeal() : '점심';
    root.classList.remove('hidden');
    render();
    if (!profile().nickname) nicknameDialog(true);
    refreshOthers().then(render);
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
    const inner = root.querySelector('.sl-inner');
    inner.innerHTML = `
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
          <div class="dt-input-row">
            <input id="dtInput" class="dt-input" placeholder="예: 닭가슴살 200g, 밥 반공기" autocomplete="off" enterkeyhint="done">
            <button class="sl-btn dt-add" data-act="add">추가</button>
          </div>
          <div id="dtPreview" class="dt-preview"></div>
        </div>
        <div id="dtLists"></div>
        ${syncOn() ? '' : '<div class="sl-note">설정 → 기기 동기화로 연결하면 같은 코드를 쓰는 사람과 식단이 실시간으로 공유돼요.</div>'}
        <div class="sl-help">칼로리는 1회 제공량 기준 추정치예요. 숫자를 누르면 고칠 수 있고, 고친 값은 다음부터 자동으로 쓰여요.</div>
      </div>`;
    renderLists();
  }

  function personCard(name, list, goal, isMe) {
    const total = totalOf(list);
    const pct = goal ? Math.min(100, Math.round(100 * total / goal)) : 0;
    const over = goal && total > goal;
    return `<button class="dt-person${isMe ? ' me' : ''}" ${isMe ? 'data-act="goal"' : 'disabled'}>
      <div class="dt-person-name">${esc(name)}</div>
      <div class="dt-person-kcal${over ? ' over' : ''}">${fmtK(total)}<span> kcal</span></div>
      ${goal ? `<div class="dt-bar"><span style="width:${pct}%"></span></div><div class="dt-goal">목표 ${fmtK(goal)}${over ? ` · ${fmtK(total - goal)} 초과` : ` · ${fmtK(goal - total)} 남음`}</div>`
             : (isMe ? '<div class="dt-goal">목표 칼로리 설정 ›</div>' : '<div class="dt-goal">&nbsp;</div>')}
    </button>`;
  }

  function mealGroups(list, editable) {
    if (!list || !list.length) return `<div class="dt-empty">${editable ? '아직 기록이 없어요' : '기록 없음'}</div>`;
    return MEALS.map(m => {
      const items = list.filter(e => (e.meal || '간식') === m);
      if (!items.length) return '';
      return `<div class="dt-group">
        <div class="dt-group-head"><span>${m}</span><span>${fmtK(totalOf(items))} kcal</span></div>
        ${items.map(e => `<div class="dt-item">
          <span class="dt-item-name">${esc(e.label)}</span>
          ${editable
            ? `<button class="dt-kcal${e.kcal == null ? ' unknown' : ''}" data-act="editkcal" data-id="${e.id}">${e.kcal == null ? '? kcal' : `${fmtK(e.kcal)} kcal`}</button>
               <button class="dt-del" data-act="del" data-id="${e.id}" aria-label="삭제">✕</button>`
            : `<span class="dt-kcal ro">${e.kcal == null ? '?' : fmtK(e.kcal)} kcal</span>`}
        </div>`).join('')}
      </div>`;
    }).join('');
  }

  function renderLists() {
    if (!root || root.classList.contains('hidden')) return;
    const p = profile();
    const mine = me.meals[curDate] || [];
    const os = others();
    const sum = root.querySelector('#dtSummary');
    sum.innerHTML = `<div class="dt-people">${personCard(p.nickname || '나', mine, me.goal, true)}${
      os.map(o => personCard(o.nickname || '이름 없음', (o.meals || {})[curDate], o.goal, false)).join('')}</div>`;
    const lists = root.querySelector('#dtLists');
    lists.innerHTML = `<div class="dt-section"><div class="dt-section-title">내 기록</div>${mealGroups(mine, true)}</div>` +
      os.map(o => `<div class="dt-section"><div class="dt-section-title">${esc(o.nickname || '이름 없음')}의 기록${
        o.updatedAt ? ` <span>${relTime(o.updatedAt)} 업데이트</span>` : ''}</div>${mealGroups((o.meals || {})[curDate], false)}</div>`).join('');
  }

  function relTime(ts) {
    const diff = Math.max(0, Date.now() - ts);
    if (diff < 60000) return '방금';
    if (diff < 3600000) return `${Math.floor(diff / 60000)}분 전`;
    if (diff < 86400000) return `${Math.floor(diff / 3600000)}시간 전`;
    const d = new Date(ts);
    return `${d.getMonth() + 1}/${d.getDate()}`;
  }

  function renderPreview() {
    const el = root.querySelector('#dtPreview');
    const v = root.querySelector('#dtInput').value;
    const items = parseInput(v);
    if (!items.length) { el.innerHTML = ''; return; }
    el.innerHTML = items.map(it => `<span class="dt-chip${it.kcal == null ? ' unknown' : ''}">${esc(it.label)} · ${
      it.kcal == null ? '칼로리 모름' : `${fmtK(it.kcal)} kcal`}</span>`).join('');
  }

  function addFromInput() {
    const input = root.querySelector('#dtInput');
    const items = parseInput(input.value);
    if (!items.length) return;
    const list = me.meals[curDate] = me.meals[curDate] || [];
    for (const it of items) {
      list.push({ id: uid(), label: it.label, key: it.key, amount: it.amount, kcal: it.kcal, meal: curMeal, t: Date.now() });
    }
    saveDietLocal();
    input.value = '';
    renderPreview();
    renderLists();
    scheduleSave();
    const unknown = items.filter(i => i.kcal == null).length;
    if (unknown) toast(`칼로리를 모르는 음식 ${unknown}개 — 눌러서 입력해 주세요`);
  }

  function findEntry(id) { return (me.meals[curDate] || []).find(e => e.id === id); }

  function editKcal(id) {
    const e = findEntry(id);
    if (!e) return;
    dialog({
      title: e.label,
      sub: '칼로리를 입력하면 다음에 같은 음식에 자동으로 쓰여요',
      value: e.kcal == null ? '' : String(e.kcal),
      inputmode: 'numeric',
      placeholder: 'kcal',
      ok: v => {
        const n = parseFloat(String(v).replace(/[^\d.]/g, ''));
        if (!isFinite(n)) { toast('숫자를 입력해 주세요'); return false; }
        e.kcal = Math.round(n);
        if (e.key) me.custom[e.key] = Math.round(n / (e.amount || 1));  // 1인분 기준으로 기억
        saveDietLocal();
        renderLists();
        scheduleSave();
        return true;
      },
    });
  }

  function delEntry(id) {
    const list = me.meals[curDate] || [];
    const i = list.findIndex(e => e.id === id);
    if (i < 0) return;
    list.splice(i, 1);
    if (!list.length) delete me.meals[curDate];
    saveDietLocal();
    renderLists();
    scheduleSave();
  }

  function goalDialog() {
    dialog({
      title: '하루 목표 칼로리',
      sub: '비우면 목표 없이 합계만 보여요',
      value: me.goal ? String(me.goal) : '',
      inputmode: 'numeric',
      placeholder: '예: 1800',
      ok: v => {
        const n = parseInt(String(v).replace(/[^\d]/g, ''), 10);
        me.goal = isFinite(n) && n > 0 ? n : 0;
        saveDietLocal();
        renderLists();
        scheduleSave();
        return true;
      },
    });
  }

  function nicknameDialog(first) {
    dialog({
      title: first ? '닉네임을 정해 주세요' : '닉네임 변경',
      sub: '식단·퍼즐 기록에 함께 표시돼요',
      value: profile().nickname || '',
      placeholder: '예: 시아',
      maxlength: 10,
      required: first,
      ok: v => {
        const name = String(v).trim().slice(0, 10);
        if (!name) { toast('닉네임을 입력해 주세요'); return false; }
        setNickname(name);
        saveDietLocal();
        render();
        scheduleSave();
        return true;
      },
    });
  }

  function dialog(o) {
    const dlg = document.createElement('div');
    dlg.className = 'sl-dialog-backdrop';
    dlg.innerHTML = `<div class="sl-dialog">
      <div class="sl-dialog-title">${esc(o.title)}</div>
      ${o.sub ? `<div class="sl-dialog-sub">${esc(o.sub)}</div>` : ''}
      <input class="sl-input" value="${esc(o.value || '')}" placeholder="${esc(o.placeholder || '')}"
        ${o.inputmode ? `inputmode="${o.inputmode}"` : ''} ${o.maxlength ? `maxlength="${o.maxlength}"` : ''}>
      <div class="sl-win-btns">
        ${o.required ? '' : '<button class="sl-btn ghost" data-dlg="cancel">취소</button>'}
        <button class="sl-btn" data-dlg="ok">확인</button>
      </div>
    </div>`;
    root.appendChild(dlg);
    const input = dlg.querySelector('input');
    setTimeout(() => { input.focus(); input.select(); }, 50);
    const done = ok => {
      if (ok && o.ok(input.value) === false) return;
      dlg.remove();
    };
    dlg.addEventListener('click', ev => {
      const a = ev.target.closest('[data-dlg]');
      if (a) { ev.stopPropagation(); done(a.dataset.dlg === 'ok'); }
    });
    input.addEventListener('keydown', ev => { if (ev.key === 'Enter' && !ev.isComposing) { ev.stopPropagation(); done(true); } });
  }

  function onInput(ev) {
    if (ev.target.id === 'dtInput') renderPreview();
  }

  function onClick(ev) {
    const el = ev.target.closest('[data-act]');
    if (!el || !root.contains(el)) return;
    ev.stopPropagation();
    switch (el.dataset.act) {
      case 'close': close(); break;
      case 'prev': curDate = addDaysStr(curDate, -1); render(); break;
      case 'next': curDate = addDaysStr(curDate, 1); render(); break;
      case 'meal':
        curMeal = el.dataset.meal;
        root.querySelectorAll('.dt-meal-tab').forEach(b => b.classList.toggle('on', b.dataset.meal === curMeal));
        break;
      case 'add': addFromInput(); break;
      case 'editkcal': editKcal(el.dataset.id); break;
      case 'del': delEntry(el.dataset.id); break;
      case 'goal': goalDialog(); break;
      case 'nick': nicknameDialog(false); break;
    }
  }

  // 기기 뒤로가기 (app.js popstate에서 호출) — 처리했으면 true
  function back() {
    if (!root || root.classList.contains('hidden')) return false;
    const dlg = root.querySelector('.sl-dialog-backdrop');
    if (dlg) { if (profile().nickname) dlg.remove(); return true; }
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
  window.dietParse = parseInput; // 테스트·디버그용
})();
