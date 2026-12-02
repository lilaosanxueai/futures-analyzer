/*
 * 散户之盾 · 手机独立版 —— 数据层与交互
 *
 * 网络请求一律经原生外壳的 /proxy（MainActivity 按白名单转发；电脑上调试由 devserver.py 代发），
 * 页面自己不连任何外部域（index.html 里的 CSP 也挡着）。
 * 分析计算在 engine.js（与电脑版 psychology.py 对拍过），页面模板在 views.js。
 */
(function () {
  "use strict";
  const E = window.SzdEngine, S = window.SzdSources;
  if (!E || !S) return;

  // ---------------------------------------------------------------- 小工具
  const $ = (sel, el) => (el || document).querySelector(sel);
  const esc = s => String(s === null || s === undefined ? "" : s)
    .replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const cls = v => (v > 0 ? "up" : v < 0 ? "down" : "flat");
  const fmtPrice = v => (v === null || v === undefined ? "—" : String(v));
  const pctTxt = v => (v === null || v === undefined ? "—" : (v >= 0 ? "+" : "") + v.toFixed(2) + "%");
  const num = v => (v === null || v === undefined ? "—" : String(v));
  const yuan = v => E.fmtYuan(v);
  const pfxOf = sym => sym.replace(/\d+$/, "");
  const DIR = { long: ["多", "up"], short: ["空", "down"], watch: ["观望", "flat"] };
  const dirChip = d => { const x = DIR[d] || DIR.watch; return '<span class="chip ' + x[1] + '">' + x[0] + "</span>"; };
  const errText = e => (e && e.name === "AbortError" ? "请求超时" : e && e.message ? e.message : "未知错误");
  const LS = {
    get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* 存不下就算了 */ } },
  };
  const DS_URL = "https://api.deepseek.com/chat/completions";
  const SYM_RE = /^[A-Z]{1,3}\d{0,4}$/;
  const DIR_TXT = { long: "多", short: "空" };

  /** 手里的单（手动登记）：容错读取旧数据 */
  function normalizeBook(b) {
    if (!b || typeof b !== "object") return { open: [], closed: [] };
    return {
      open: Array.isArray(b.open) ? b.open.filter(p => p && p.sym && p.ts) : [],
      closed: Array.isArray(b.closed) ? b.closed.filter(p => p && p.sym && p.ts) : [],
    };
  }
  function saveBook() { LS.set("szd.pos", st.book); }
  /** 请求体暂存 id（里面有 API Key，别让人猜到）：用加密随机源；极老的环境没有就退回「时间+序号」，只用于配对 */
  let bodySeq = 0;
  const bodyId = () => {
    if (window.crypto && window.crypto.getRandomValues) {
      const a = new Uint32Array(2);
      window.crypto.getRandomValues(a);
      return a[0].toString(36) + a[1].toString(36);
    }
    return Date.now().toString(36) + (++bodySeq).toString(36);
  };

  // ---------------------------------------------------------------- 状态
  const st = {
    data: null, redline: null, V: null,
    watch: [],
    quotes: {}, qTs: 0, qTry: 0, qErr: "", qMissing: [],   // qTry：上一次真的去拉行情的时刻（拉失败了 qTs 不动，靠它节流）；qMissing：接口没返回的代码
    snaps: {}, snapErr: {}, snapFail: {}, busy: {},   // snaps: sym → { snap, sig, daily, ts }；snapFail: sym → 上次算失败的时刻
    min: {},                               // sym → { rows, ts }
    daily: LS.get("szd.daily", {}) || {},  // sym → { rows, ts }（落到本地，下次启动先用旧的）
    intl: [], intlTs: 0,
    tab: "market", current: null,
    hint: LS.get("szd.hint", 0) !== 1,     // 第一次用的那句提示（点「知道了」后不再出现）
    check: null, checkResult: null,      // 品种页里的开仓自检表单与结果
    checks: LS.get("szd.checks", []) || [],   // 自检记录（只在本机）
    book: normalizeBook(LS.get("szd.pos", null)),   // 手动登记的开/平仓（只在本机）
    closeId: null, note: "", noteTs: 0,
    key: LS.get("szd.key", "") || "",
    keyOk: LS.get("szd.key_ok", false) === true,   // Key 是否实测连通过
  };
  const chat = { msgs: LS.get("szd.chat", []) || [], ctx: "", busy: false };

  const helpers = () => ({
    st, S, G: window.SzdGuard, esc, cls, fmtPrice, pctTxt, num, yuan, pfxOf, dirChip,
    symName: sym => { const q = st.quotes[sym]; return (q && q.name) || st.data.prefix_cn[pfxOf(sym)] || sym; },
    verdictOf: sym => { const s = st.redline && st.redline.symbols; return s ? (s[sym] || s[pfxOf(sym) + "0"] || null) : null; },
  });

  // ---------------------------------------------------------------- 网络：一律走 /proxy

  async function proxy(url, opt) {
    const o = Object.assign({ method: "GET", headers: {}, body: null, enc: "utf-8", timeout: 15000 }, opt || {});
    const qs = new URLSearchParams({ u: url, m: o.method, enc: o.enc });
    const init = { method: "GET", cache: "no-store" };
    if (o.body !== null) {
      const payload = JSON.stringify({ headers: o.headers, body: o.body });
      if (window.SzdNative) {
        // 原生外壳拿不到 fetch 的请求体：先让 JS 暂存，再用 bid 取（安卓上 put 是同步的；返回 Promise 时等它落盘）
        const id = bodyId();
        const put = window.SzdNative.put(id, payload);
        if (put && typeof put.then === "function") await put;
        qs.set("bid", id);
      } else {
        init.method = "POST";
        init.headers = { "Content-Type": "application/json" };
        init.body = JSON.stringify({ u: url, m: o.method, enc: o.enc, payload: payload });
      }
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), o.timeout);
    try {
      const r = await fetch("proxy?" + qs, Object.assign(init, { signal: ctrl.signal }));
      return { status: r.status, text: await r.text() };
    } finally {
      clearTimeout(timer);
    }
  }

  async function sinaText(url, enc) {
    const r = await proxy(url, { enc: enc || "gbk" });
    if (r.status !== 200) throw new Error("行情接口返回 " + r.status);
    return r.text;
  }

  async function refreshQuotes(force) {
    if (!st.watch.length) return;
    if (!force && Date.now() - (st.qTs || st.qTry) < 4000) return;
    st.qTry = Date.now();
    try {
      const q = S.parseHq(await sinaText(S.HQ_URL + st.watch.map(s => "nf_" + s).join(",")));
      if (!Object.keys(q).length) throw new Error("接口没有返回数据");
      st.quotes = Object.assign({}, q);
      st.qTs = Date.now();
      const missing = st.watch.filter(s => !q[s]);
      st.qMissing = missing;
      st.qErr = missing.length ? missing.join("、") + " 没有行情（代码可能不对）" : "";
    } catch (e) {
      st.qErr = "行情获取失败：" + errText(e);
    }
  }

  async function getDaily(sym, force) {
    const now = Date.now();
    const mem = st.daily[sym];
    const ttl = S.isTradingTime(now) ? 10 * 60000 : 6 * 3600000;
    if (mem && mem.rows && mem.rows.length && !force && now - mem.ts < ttl) return mem.rows;
    try {
      const rows = S.parseDaily(await sinaText(S.DAY_URL + sym + "&type=2021_04_12", "utf-8"));
      if (!rows || rows.length < 30) throw new Error("日线为空");
      st.daily[sym] = { ts: now, rows: rows.slice(-160) };   // 引擎最多用最近 120 根
      LS.set("szd.daily", st.daily);
      return st.daily[sym].rows;
    } catch (e) {
      if (mem && mem.rows && mem.rows.length) return mem.rows;  // 新的拿不到就先用旧的
      throw new Error("日线获取失败：" + errText(e));
    }
  }

  async function getMinute(sym) {
    const m = st.min[sym];
    const ttl = S.isTradingTime() ? 45000 : 600000;   // 收盘后分钟线不再变，10 分钟换一次就够
    if (m && Date.now() - m.ts < ttl) return m.rows;
    const rows = S.parseMinute(await sinaText(S.MIN_URL + sym + "&type=1", "utf-8"));
    if (!rows) throw new Error("分钟线解析失败");
    st.min[sym] = { ts: Date.now(), rows: rows };
    return rows;
  }

  async function getIntl() {
    if (st.intl.length && Date.now() - st.intlTs < 30000) return st.intl;
    try {
      st.intl = S.parseIntl(await sinaText(S.HQ_URL + S.INTL_LIST), st.data.intl_defs);
      st.intlTs = Date.now();
    } catch (e) { /* 外盘拿不到不影响主流程 */ }
    return st.intl;
  }

  /** 快照多久算过期：盘面在动时 60 秒；收盘后盘面不变，半小时 */
  function snapTtl() {
    return S.isTradingTime() ? 60000 : 30 * 60000;
  }

  /** 某品种的完整快照 + 信号（过期才重算；并发请求合并） */
  function ensureSnap(sym, force) {
    const c = st.snaps[sym];
    if (c && !force && Date.now() - c.ts < snapTtl()) return Promise.resolve(c);
    if (st.busy[sym]) return st.busy[sym];
    st.busy[sym] = (async () => {
      await refreshQuotes();
      const quote = st.quotes[sym];
      if (!quote) throw new Error("没有实时行情，先检查网络或品种代码");
      const results = await Promise.all([getDaily(sym, force), getMinute(sym), getIntl()]);
      const name = quote.name || st.data.prefix_cn[pfxOf(sym)] || sym;
      const snap = E.analyze(sym, name, quote, results[0], results[1]);
      snap.intl_anchor = results[2];
      const sig = E.signalFromSnapshot(sym, snap, st.redline && st.redline.symbols);
      st.snaps[sym] = { snap: snap, sig: sig, daily: results[0], ts: Date.now() };
      delete st.snapErr[sym];
      delete st.snapFail[sym];
      return st.snaps[sym];
    })();
    return st.busy[sym].finally(() => { delete st.busy[sym]; });
  }

  /** 分批跑 Promise，最多 n 个同时进行（弱网下 8 个品种一起拉日线容易一起超时） */
  function inBatches(list, n, fn) {
    const rounds = [];
    for (let i = 0; i < list.length; i += n) rounds.push(() => Promise.all(list.slice(i, i + n).map(fn)));
    return rounds.reduce((p, next) => p.then(next), Promise.resolve());
  }

  /** 算失败的品种隔多久再试：盘面在动时 1 分钟，收盘后 5 分钟 */
  function failWait() {
    return S.isTradingTime() ? 60000 : 300000;
  }

  /** 把一次失败记下来：页面显示原因，并且隔一会儿再去试。不记的话 ensureStale 会立刻重试 → 失败 → 重绘 → 再重试，整条链不让出主线程，页面直接卡死 */
  function noteFail(sym, e) {
    st.snapErr[sym] = "算不出来：" + errText(e);
    st.snapFail[sym] = Date.now();
  }

  /** 自选里快照过期的，后台补算一遍再刷新当前页（盘面在动时 2 分钟，收盘后半小时）。刚失败的先放着，到点再试 */
  function ensureStale() {
    const now = Date.now(), limit = S.isTradingTime() ? 120000 : 30 * 60000;
    const stale = st.watch.filter(s => !st.busy[s] && !(st.snapFail[s] && now - st.snapFail[s] < failWait()) &&
      (!st.snaps[s] || now - st.snaps[s].ts > limit));
    if (!stale.length) return;
    inBatches(stale, 3, s => ensureSnap(s).catch(e => { noteFail(s, e); return null; }))
      .then(() => { if (st.data) { renderTab(); if (st.current) renderSheet(); } });
  }

  // ---------------------------------------------------------------- DeepSeek

  async function dsChat(messages, maxTokens) {
    const r = await proxy(DS_URL, {
      method: "POST", timeout: 90000,
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + st.key },
      body: JSON.stringify({ model: "deepseek-chat", messages: messages, temperature: 0.6, max_tokens: maxTokens, stream: false }),
    });
    let data = null;
    try { data = JSON.parse(r.text); } catch (e) { /* 非 JSON */ }
    if (r.status !== 200) {
      const msg = data && data.error && data.error.message ? data.error.message : r.text.slice(0, 120);
      const hint = r.status === 401 ? "API Key 无效" : r.status === 402 ? "DeepSeek 余额不足"
        : r.status === 429 ? "请求太频繁，稍后再试" : (r.status === 502 || r.status === 504) ? "连不上 DeepSeek（检查手机网络）" : "";
      throw new Error(hint ? hint + "（HTTP " + r.status + (msg ? "：" + msg : "") + "）" : "DeepSeek 返回 HTTP " + r.status + "：" + msg);
    }
    const c = data && data.choices && data.choices[0];
    const txt = c && c.message && c.message.content;
    if (!txt) throw new Error("DeepSeek 返回了空内容");
    return txt;
  }

  function sysPrompt() {
    let s = st.data.system_prompt;
    if (st.redline) {
      if (st.redline.profile_context) s += "\n\n" + st.redline.profile_context;
      if (st.redline.flaw_context) s += "\n\n" + st.redline.flaw_context;
    }
    s += "\n\n【运行环境】现在是手机独立版：没有用户的实时持仓、当日盈亏、席位与库存数据；只有在他选择「带上快照」时才附带品种快照。" +
      "看不到的数据不要假装看到。手机屏幕小：回答控制在 300 字内，先给结论。";
    const c = st.snaps[chat.ctx];
    if (c) s += "\n\n【用户当前正在看的品种】\n" + E.toContextText(c.snap) + intlContext();
    return s.length > 9500 ? s.slice(0, 9500) + "\n\n（上下文因长度限制截断：尾部的内容被省略，回答时不要假装看到过被截掉的部分）" : s;
  }

  function intlContext() {
    const refs = st.data.domestic_to_intl[pfxOf(chat.ctx)] || [];
    const rows = st.intl.filter(x => refs.includes(x.symbol) && x.last !== null);
    if (!rows.length) return "";
    return "\n【关联外盘（大势定价锚）】\n" + rows.map(q =>
      "- " + q.name + "：" + q.last + "，" + (q.chg_pct === null ? "--" : E.fmt.sgn(q.chg_pct, 2) + "%") + "（" + (q.date || "") + " " + (q.time || "") + "）").join("\n");
  }

  async function send(text) {
    if (!st.key) { renderCoach(); $("#keyInput").focus(); return; }
    chat.msgs.push({ role: "user", content: text });
    if (chat.ctx && !st.snaps[chat.ctx]) { try { await ensureSnap(chat.ctx); } catch (e) { /* 没快照也照常问 */ } }
    chat.busy = true;
    chat.t0 = Date.now();
    renderChat();
    try {
      const reply = await dsChat([{ role: "system", content: sysPrompt() }].concat(chat.msgs.slice(-12)), 1200);
      chat.msgs.push({ role: "assistant", content: reply });
    } catch (e) {
      chat.msgs.push({ role: "assistant", err: true, content: "没拿到回复：" + errText(e) });
    } finally {
      chat.busy = false;
      LS.set("szd.chat", chat.msgs.slice(-20));
      renderChat();
    }
  }

  async function saveKey(value, statusEl) {
    const k = String(value || "").trim();
    if (!k) { statusEl.textContent = "请先填写 Key"; return; }
    st.key = k;
    st.keyOk = false;
    LS.set("szd.key", k);
    LS.set("szd.key_ok", false);
    statusEl.textContent = "正在测试连接…";
    try {
      const t = await dsChat([{ role: "user", content: "回复：OK" }], 8);
      st.keyOk = true;
      LS.set("szd.key_ok", true);
      statusEl.textContent = "连接成功（模型回复：" + t.trim().slice(0, 20) + "）";
    } catch (e) {
      statusEl.textContent = "测试失败：" + errText(e);
    }
    renderCoach();
    renderSettings();
  }

  // ---------------------------------------------------------------- 渲染

  function applyWidths(root) {
    root.querySelectorAll("[data-w]").forEach(el => {
      el.style.width = Math.max(0, Math.min(100, Number(el.dataset.w) || 0)) + "%";
    });
  }

  function renderTop() {
    const d = S.bjDate();
    $("#clock").textContent = "北京时间 " + [d.getHours(), d.getMinutes(), d.getSeconds()].map(x => String(x).padStart(2, "0")).join(":");
    const s = S.marketSession();
    const t = s.countdown_s;
    const h = Math.floor(t / 3600), m = Math.floor(t % 3600 / 60), sec = t % 60;
    const left = h ? h + ":" + String(m).padStart(2, "0") + ":" + String(sec).padStart(2, "0")
      : m + ":" + String(sec).padStart(2, "0");
    const el = $("#session");
    el.className = "pill " + s.state;
    // 「夜盘 21:00 还有 1 小时 18 分 05 秒」太长会被截断，压成「已收盘 · 1:18:05 后夜盘」
    el.textContent = s.label + (t ? " · " + left + " 后" + s.nextLabel.replace(/ [0-9:]+$/, "") : "");
  }

  function renderAlert() {
    const el = $("#alert");
    const now = Date.now();
    const d = S.bjDate(now);
    const mins = d.getHours() * 60 + d.getMinutes();
    const hours = (st.redline && st.redline.bad_hours) || [];
    const posAlerts = window.SzdGuard ? window.SzdGuard.positionAlerts(st.book, st.redline, now, helpers().symName) : [];
    const show = (html, extra) => {
      el.hidden = false;
      el.className = "alert red";
      el.innerHTML = html + (extra > 0 ? '<br><span class="small">另有 ' + extra + " 条提醒，见「行情」页手里的单</span>" : "");
    };
    // ① 手里已有的单拿了太久 / 同向叠满：正在冒的风险，排在「别开新仓」前面
    const urgent = posAlerts.filter(x => x.kind !== "over");
    if (urgent.length) {
      show("<b>" + esc(urgent[0].text) + "</b>——" + esc(urgent[0].detail), urgent.length - 1);
      return;
    }
    // ② 失血钟点：整点，以及开盘前 15 分钟先打招呼（冲动往往在钟点到来之前就开始了）
    const bad = hours.find(x => x.hour === d.getHours());
    if (bad) {
      show("<b>现在是 " + bad.hour + " 点这个钟头</b>——你历史里统计上最亏的时段：" + bad.n + " 笔开仓，合计 " + esc(yuan(bad.total_yuan)) + "。能不开就不开。", 0);
      return;
    }
    const soon = hours.map(x => ({ x, left: x.hour * 60 - mins })).filter(o => o.left > 0 && o.left <= 15).sort((a, b) => a.left - b.left)[0];
    if (soon) {
      show("<b>再过 " + soon.left + " 分钟到 " + soon.x.hour + ":00</b>——那是你历史里统计上最亏的钟点（" + soon.x.n + " 笔开仓，合计 " +
        esc(yuan(soon.x.total_yuan)) + "）。开盘前后这一小时，能不做就不做。", 0);
      return;
    }
    // ③ 今天开到上限
    if (posAlerts.length) {
      show("<b>" + esc(posAlerts[0].text) + "</b>——" + esc(posAlerts[0].detail), 0);
      return;
    }
    if (st.qErr) {
      el.hidden = false;
      el.className = "alert warn";
      el.textContent = st.qErr + (Object.keys(st.quotes).length ? "（下面显示的是上一次拿到的行情）" : "");
    } else {
      el.hidden = true;
    }
  }

  // ---- 重绘原则：手指在滑动时不整块重绘（会打断惯性滚动、看着闪）；内容没变不动 DOM；会变的只改那几个文字节点

  let lastMoveTs = 0;
  let flushTimer = 0;
  /** 手指刚滑动过（还在滚，或者刚停下 350ms 内） */
  function touching() { return Date.now() - lastMoveTs < 350; }
  function trackMove() { lastMoveTs = Date.now(); }
  function setText(el, text) { if (el && el.textContent !== text) el.textContent = text; }

  /** 现在不适合整块重绘：等停下来再把当前页和品种页各画一遍（内容没变的那部分自己会跳过） */
  function deferRender() {
    if (flushTimer) return;
    flushTimer = setTimeout(function again() {
      if (touching()) { flushTimer = setTimeout(again, 150); return; }
      flushTimer = 0;
      if (!st.data) return;
      if (st.tab !== "coach") renderTab();
      if (st.current && !$("#sheet").hidden) renderSheet();
    }, 380);
  }

  function renderIfChanged(el, html, force) {
    if (el._html === html) return;
    if (force !== true && el._html !== undefined && touching()) { deferRender(); return; }
    el.innerHTML = html;
    el._html = html;
  }

  /** 行情页的卡片列表：能原地改就原地改 */
  function renderMarketList(force) {
    const hintOn = () => !!(st.hint && !st.key);   // 与 views.js 里画不画那句提示的条件一致
    const page = $("#page-market");
    let el = $("#listWrap");
    if (!page || !st.V) return;
    if (!el) {   // 第一次：先把「手里的单」和列表两个容器铺出来
      page.innerHTML = st.V.market();
      el = $("#listWrap");
      el._html = st.V.marketList();
      el._hint = hintOn();
      el.querySelectorAll(".qcard").forEach(markCard);
      return;
    }
    const html = st.V.marketList();
    if (el._html === html) return;
    const cards = el.querySelectorAll(".qcard");
    // 卡片以外会变的只有那句首次提示：它变了（出现 / 消失）也得整块重建
    let patch = el._html !== undefined && cards.length === st.watch.length && el._hint === hintOn();
    for (let i = 0; patch && i < cards.length; i++) {
      const s = st.watch[i];
      // 卡片对应的品种变了，或者「拿到行情 / 算出快照」这种结构变化，才需要整块重建
      if (cards[i].dataset.sym !== s || !!cards[i]._q !== !!st.quotes[s] || !!cards[i]._snap !== !!st.snaps[s]) patch = false;
    }
    if (!patch) {
      if (force !== true && el._html !== undefined && touching()) { deferRender(); return; }
      el.innerHTML = html;
      el._hint = hintOn();
      el.querySelectorAll(".qcard").forEach(markCard);
    } else {
      for (const s of st.watch) patchCard(el.querySelector('.qcard[data-sym="' + s + '"]'), s);
      setText(el.querySelector('[data-f="status"]'), st.V.marketStatus());
    }
    el._html = html;
  }

  /** 记下这张卡建出来时的状态（有没有行情、有没有快照），之后变了就得重建 */
  function markCard(c) {
    c._q = !!st.quotes[c.dataset.sym];
    c._snap = !!st.snaps[c.dataset.sym];
  }

  function patchCard(card, sym) {
    if (!card) return;
    const f = st.V.marketFields(sym);
    card.classList.toggle("idle", !S.domesticSessionActive(pfxOf(sym), st.data.night_close));
    setText(card.querySelector('[data-f="name"]'), f.name);
    setText(card.querySelector('[data-f="last"]'), f.last);
    setText(card.querySelector('[data-f="pct"]'), f.pct);
    setText(card.querySelector('[data-f="cap"]'), f.cap);
    setText(card.querySelector('[data-f="pct60"]'), f.pct60Txt);
    const w = card.querySelector('[data-f="pxwrap"]');
    if (w && w.className !== f.pxCls) w.className = f.pxCls;
    const chip = card.querySelector('[data-f="chip"]');
    if (chip && chip.innerHTML !== f.chip) chip.innerHTML = f.chip;
    const bar = card.querySelector(".pos i");
    if (bar) bar.style.width = Math.max(0, Math.min(100, f.pct60)) + "%";
  }

  function renderTab(force) {
    if (!st.data) return;
    if (st.tab === "market") { renderMarketList(force); renderPositions(force); }
    else if (st.tab === "signals") renderIfChanged($("#page-signals"), st.V.signals(), force);
    else if (st.tab === "redline") renderIfChanged($("#page-redline"), st.V.redline(), force);
    applyWidths($("main"));
    ensureStale();
  }

  function showTab(tab) {
    st.tab = tab;
    document.querySelectorAll("#tabs button").forEach(b => b.classList.toggle("on", b.dataset.tab === tab));
    document.querySelectorAll("main .page").forEach(s => { s.hidden = s.id !== "page-" + tab; });
    if (tab === "coach") renderCoach();
    renderTab(true);
  }

  // ---- 品种页

  /** 打开某个品种时初始化自检表单：方向跟着引擎研判走；「手里已有几笔同向」先按本机登记的持仓填好 */
  function setCheckFor(sym) {
    const c = st.snaps[sym];
    const dir = c && c.sig.direction === "short" ? "short" : "long";
    const same = st.book.open.filter(p => p.sym === sym && p.dir === dir).length;
    st.current = sym;
    st.check = { dir: dir, held: Math.min(3, same), stop: "", lots: 1 };
    st.checkResult = null;
  }

  function loadSnap(sym) {
    ensureSnap(sym).then(renderSheet).catch(e => { noteFail(sym, e); renderSheet(); });
  }

  function openSheet(sym) {
    setCheckFor(sym);
    $("#sheet").hidden = false;
    history.pushState({ sheet: 1 }, "");
    renderSheet(true);
    loadSnap(sym);
  }

  /** 品种页顶部的切换条：逐个看自选，不用退回去再点下一张卡 */
  function gotoSheet(sym) {
    if (!sym || sym === st.current || !st.watch.includes(sym)) return;
    setCheckFor(sym);
    delete st.snapFail[sym];   // 人点进来的，上次失败过也马上再试
    $("#sheet").scrollTop = 0;
    renderSheet(true);
    loadSnap(sym);
  }

  /**
   * 品种页重绘。只有「去掉易变部分」的页面变了才重建；没变就只改头部的最新价和「已拿多久」。
   * 有人在表单里打字时不重绘（自动刷新每 8 秒来一次，别把输入框冲掉）。
   */
  function renderSheet(force) {
    if (!st.current) return;
    const el = $("#sheet");
    if (el.querySelector("input:focus")) return;
    const key = st.V.sheet({ volatile: false });
    if (force !== true && el._key === key) { patchSheet(); return; }
    if (force !== true && el._key !== undefined && touching()) { deferRender(); return; }
    const y = el.scrollTop;
    el.innerHTML = st.V.sheet();
    el._key = key;
    applyWidths(el);
    el.scrollTop = y;
    const cv = $("#chart");
    if (cv && st.snaps[st.current]) drawChart(cv, st.snaps[st.current].daily);
    // 切换条把当前品种滚到中间
    const on = el.querySelector(".symtab.on"), box = on && on.parentElement;
    if (box) { const x = on.offsetLeft - box.clientWidth / 2 + on.offsetWidth / 2; if (Math.abs(box.scrollLeft - x) > 2) box.scrollLeft = x; }
  }

  function patchSheet() {
    const v = st.V.sheetVolatile();
    const w = $("#sheet").querySelector("[data-f=hpxwrap]");
    if (!w) return;
    if (w.className !== v.price.cls) w.className = v.price.cls;
    setText(w.querySelector("[data-f=hpx]"), v.price.last);
    setText(w.querySelector("[data-f=hpct]"), v.price.small);
    v.elapsed.forEach(e => {
      const n = $("#sheet").querySelector('[data-eid="' + e.id + '"]');
      if (!n) return;
      setText(n, e.text);
      n.classList.toggle("late", e.late);
    });
  }

  /** 跑一遍开仓前自检，并把这次记到本机记录里 */
  function runCheckNow() {
    const sym = st.current;
    if (!sym || !st.check) return;
    const c = st.snaps[sym];
    const d = S.bjDate();
    const now = Date.now();
    const res = window.SzdGuard.runCheck(
      { symbol: sym, dir: st.check.dir, held: Number(st.check.held) || 0, stop: Number(String(st.check.stop).replace(/,/g, "")) },
      { hour: d.getHours(), minute: d.getMinutes(), redline: st.redline, snap: c ? c.snap : null, sig: c ? c.sig : null,
        prefixOf: pfxOf, multiplier: st.data.multiplier[pfxOf(sym)] || null, book: st.book, nowMs: now });
    st.checkResult = res;
    st.checks.unshift({ ts: Date.now(), time: [String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0")].join("-") + " " +
      [d.getHours(), d.getMinutes()].map(x => String(x).padStart(2, "0")).join(":"), sym: sym, dir: st.check.dir, verdict: res.verdict,
      titles: res.items.filter(x => x.level === "red" || x.level === "yellow").map(x => x.title) });
    st.checks = st.checks.slice(0, 50);
    LS.set("szd.checks", st.checks);
    renderSheet(true);
    // 红灯震两下：眼睛没看屏幕也能感觉到（安卓 WebView 才有这个能力，电脑上什么也不发生）
    buzz(res.verdict === "red" ? [90, 70, 90] : res.verdict === "yellow" ? 60 : 30);
    // 把自检卡滚到标题栏正下方（sticky 的页头会盖住 scrollIntoView 对齐的位置）
    const card = $("#checkCard"), head = $("#sheet .sheet-head");
    if (card && head) $("#sheet").scrollTop = Math.max(0, card.offsetTop - head.offsetHeight - 8);
  }

  /** 振动一下（需要清单里声明 VIBRATE 权限；环境不支持就什么都不发生） */
  function buzz(pattern) {
    try { if (navigator.vibrate) navigator.vibrate(pattern); } catch (e) { /* 不支持就算了 */ }
  }

  // ---- 手里的单（手动登记）

  /** 行情页顶部的一条状态提示（已登记 / 已了结），30 秒后自动消失 */
  function setNote(text) {
    st.note = text;
    st.noteTs = Date.now();
  }

  /** 行情页顶部那块（持仓 + 已了结合计）。有人在里面填平仓价时不动；手指在滑时等一下再画 */
  function renderPositions(force) {
    const wrap = $("#posWrap");
    if (!wrap || !st.V) return;
    if (wrap.querySelector("input:focus")) return;
    if (force !== true && touching()) { deferRender(); return; }
    wrap.innerHTML = st.V.positionsCard();
  }

  /** 每 5 秒只改「已拿多久」的文字节点；持时红线亮没亮的状态变了才整块重绘 */
  function updateElapsed() {
    const now = Date.now();
    const cut = (st.redline && st.redline.consts && st.redline.consts.hold_cut_min) || 30;
    let dirty = false;
    document.querySelectorAll("#posWrap .posrow[data-id]").forEach(row => {
      const p = st.book.open.find(x => x.id === row.dataset.id);
      if (!p) { dirty = true; return; }
      if (now - p.ts >= cut * 60000 !== row.classList.contains("late")) dirty = true;
      setText(row.querySelector(".elapsed"), st.V.fmtDur(now - p.ts));
    });
    if (st.current && !$("#sheet").hidden) patchSheet();   // 品种页里「已登记 … 已拿 m:ss」
    if (dirty) renderPositions(true);
  }

  function registerOpen() {
    const sym = st.current;
    const k = st.check;
    if (!sym || !k) return;
    const q = st.quotes[sym];
    if (!q || !q.last) { setNote("没有现价，登记不了——先点右上角 ↻ 刷新行情"); renderPositions(true); return; }
    st.book.open.push({ id: bodyId(), sym: sym, dir: k.dir, price: q.last, stop: Number(k.stop) > 0 ? Number(k.stop) : null, lots: Number(k.lots) || 1, ts: Date.now() });
    saveBook();
    setNote("已登记：" + helpers().symName(sym) + " " + DIR_TXT[k.dir] + " " + (Number(k.lots) || 1) + " 手 @" + q.last);
    renderSheet(true);
    renderPositions(true);
    renderAlert();
    buzz(30);
  }

  function closePosition(id, exitRaw) {
    const i = st.book.open.findIndex(p => p.id === id);
    if (i < 0) return;
    const p = st.book.open[i];
    const exit = Number(String(exitRaw).replace(/,/g, ""));
    if (!(exit > 0)) { setNote("平仓价没填对，这一笔还没结算"); renderPositions(true); return; }
    const now = Date.now();
    const mult = st.data.multiplier[pfxOf(p.sym)] || null;
    const c = window.SzdGuard.closeCalc(p, exit, mult, now);
    st.book.open.splice(i, 1);
    st.book.closed.push(Object.assign({}, p, { closeTs: now, closePrice: exit, pts: c.pts, yuan: c.yuan }));
    st.book.closed = st.book.closed.slice(-200);
    st.closeId = null;
    saveBook();
    setNote("已了结：" + helpers().symName(p.sym) + " " + DIR_TXT[p.dir] + " " + p.price + " → " + exit + "：" +
      (c.pts === 0 ? "0" : (c.pts > 0 ? "+" : "") + c.pts) + " 点" + (c.yuan === null ? "" : "，" + E.fmtYuan(c.yuan)) + "，拿了 " + c.minutes + " 分钟");
    renderPositions(true);
    renderAlert();
    if (st.current) renderSheet(true);
    buzz(30);
  }

  function drawChart(cv, daily) {
    const rows = (daily || []).slice(-120).filter(r => r.close > 0);
    const dpr = window.devicePixelRatio || 1;
    const W = cv.parentElement.clientWidth - 24 || 320, H = 150;
    cv.width = Math.round(W * dpr);
    cv.height = Math.round(H * dpr);
    cv.style.width = W + "px";
    cv.style.height = H + "px";
    const g = cv.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    if (rows.length < 2) return;
    let lo = Infinity, hi = -Infinity;
    for (const r of rows) { lo = Math.min(lo, r.low); hi = Math.max(hi, r.high); }
    const pad = (hi - lo) * 0.08 || 1;
    lo -= pad; hi += pad;
    const X = i => 4 + i * (W - 8) / (rows.length - 1);
    const Y = v => H - 6 - (v - lo) / (hi - lo) * (H - 12);
    // 60 日区间底色
    const w60 = rows.slice(-60);
    const lo60 = Math.min.apply(null, w60.map(r => r.close)), hi60 = Math.max.apply(null, w60.map(r => r.close));
    const x0 = X(rows.length - w60.length);
    g.fillStyle = "rgba(59,130,246,0.12)";
    g.fillRect(x0, Y(hi60), X(rows.length - 1) - x0, Y(lo60) - Y(hi60));
    // 20 日中枢
    const ma = st.snaps[st.current] && st.snaps[st.current].snap.trend.ma20;
    if (ma) {
      g.strokeStyle = "rgba(142,162,196,0.7)";
      g.setLineDash([4, 4]);
      g.beginPath(); g.moveTo(4, Y(ma)); g.lineTo(W - 4, Y(ma)); g.stroke();
      g.setLineDash([]);
    }
    // 收盘价 + 面积
    g.beginPath();
    rows.forEach((r, i) => { if (i) g.lineTo(X(i), Y(r.close)); else g.moveTo(X(i), Y(r.close)); });
    g.strokeStyle = "#60a5fa"; g.lineWidth = 1.6; g.stroke();
    g.lineTo(X(rows.length - 1), H); g.lineTo(X(0), H); g.closePath();
    const grad = g.createLinearGradient(0, 0, 0, H);
    grad.addColorStop(0, "rgba(96,165,250,0.28)"); grad.addColorStop(1, "rgba(96,165,250,0)");
    g.fillStyle = grad; g.fill();
    g.fillStyle = "#fff";
    g.beginPath(); g.arc(X(rows.length - 1), Y(rows[rows.length - 1].close), 3, 0, Math.PI * 2); g.fill();
    g.fillStyle = "#8ea2c4"; g.font = "11px sans-serif"; g.textAlign = "left";
    g.fillText(fmtPrice(hi - pad), 6, 12);
    g.fillText(fmtPrice(lo + pad), 6, H - 8);
  }

  // ---- 教练
  function renderCoach() {
    $("#coachSetup").hidden = !!(st.key && st.keyOk);   // Key 测通了才收起设置卡；没测通时错误提示要留在屏幕上
    if (!st.key) $("#keyStatus").textContent = "没有 Key 也能用行情、信号和红线。";
    renderCtxSel();
    renderQuick();
    renderChat();
  }

  function renderCtxSel() {
    const sel = $("#ctxSel");
    const syms = st.watch.slice();
    if (chat.ctx && !syms.includes(chat.ctx)) syms.unshift(chat.ctx);
    const h = helpers();
    sel.innerHTML = '<option value="">不带快照</option>' + syms.map(s =>
      '<option value="' + esc(s) + '"' + (s === chat.ctx ? " selected" : "") + ">" + esc(h.symName(s)) + " " + esc(s) + "</option>").join("");
  }

  function renderQuick() {
    const h = helpers();
    $("#quick").innerHTML = st.V.quickPrompts(chat.ctx ? h.symName(chat.ctx) : "")
      .map(q => '<button class="smallbtn" data-q="' + esc(q) + '">' + esc(q) + "</button>").join("");
  }

  function renderChat() {
    const box = $("#chat");
    box.innerHTML = chat.msgs.map(m => st.V.chatMsg(m)).join("")
      + (chat.busy ? '<div class="msg assistant muted" id="thinking">思考中…</div>' : "");
    box.scrollTop = box.scrollHeight;
  }

  function askCoach(sym) {
    chat.ctx = sym;
    if (st.current) history.back();
    showTab("coach");
    const inp = $("#chatInput");
    inp.value = "我想在 " + helpers().symName(sym) + "（" + sym + "）开仓，先别给结论——按你的规矩反问我三个问题";
    inp.focus();
  }

  // ---- 设置
  function openSettings() {
    renderSettings();
    $("#settings").hidden = false;
    history.pushState({ settings: 1 }, "");
  }

  function renderSettings() {
    const all = Array.from(new Set(st.data.core_varieties.map(p => p + "0").concat(st.watch)));
    $("#watchChips").innerHTML = all.map(s =>
      '<button type="button" class="chipbtn' + (st.watch.includes(s) ? " on" : "") + '" data-sym="' + esc(s) + '">' +
      esc(st.data.prefix_cn[pfxOf(s)] || s) + " " + esc(s) + "</button>").join("");
    $("#keyStatus2").textContent = st.key ? "已保存 Key（" + st.key.slice(0, 5) + "…" + st.key.slice(-3) + "）" + (st.keyOk ? "" : "——还没测通") : "未设置";
    $("#aboutLine").textContent = "引擎常量同步于 " + st.data.exported_at + "；" +
      (st.redline ? "红线导出于 " + st.redline.exported_at + "（" + st.redline.based_on + " 笔）" : "红线未导出");
  }

  function toggleWatch(sym, add) {
    const has = st.watch.includes(sym);
    if (has && !add) st.watch = st.watch.filter(s => s !== sym);
    else if (!has) {
      st.watch.push(sym);
      ensureSnap(sym).then(renderTab).catch(e => { noteFail(sym, e); renderTab(); });
    }
    LS.set("szd.watch", st.watch);
    refreshQuotes(true).then(renderTab);
    if (st.tab === "coach") { renderCtxSel(); renderQuick(); }
  }

  // ---------------------------------------------------------------- 事件

  function bind() {
    $("#tabs").addEventListener("click", e => { const b = e.target.closest("button[data-tab]"); if (b) showTab(b.dataset.tab); });
    $("#btnSettings").addEventListener("click", openSettings);
    for (const id of ["#page-market", "#page-signals"]) {
      $(id).addEventListener("click", e => { const c = e.target.closest("[data-sym]"); if (c) openSheet(c.dataset.sym); });
    }
    $("#page-market").addEventListener("click", e => {
      if (e.target.closest('[data-act="dismiss-hint"]')) { st.hint = false; LS.set("szd.hint", 1); renderTab(true); return; }
      const close = e.target.closest('[data-act="close"]');
      if (close) { st.closeId = close.dataset.id; renderPositions(true); const inp = $("#posWrap input[name=exit]"); if (inp) inp.focus(); return; }
      if (e.target.closest('[data-act="cancelclose"]')) { st.closeId = null; renderPositions(true); }
    });
    $("#page-market").addEventListener("submit", e => {
      const f = e.target.closest('[data-form="close"]');
      if (!f) return;
      e.preventDefault();
      closePosition(f.dataset.id, f.querySelector("input[name=exit]").value);
    });
    $("#sheet").addEventListener("click", e => {
      const g = e.target.closest("[data-goto]");
      if (g) { gotoSheet(g.dataset.goto); return; }
      const segB = e.target.closest(".seg button");
      if (segB && st.check) {
        const key = segB.dataset.k;
        st.check[key] = key === "held" || key === "lots" ? Number(segB.dataset.v) : segB.dataset.v;
        renderSheet(true);
        return;
      }
      const b = e.target.closest("[data-act]");
      if (!b || !st.current) return;
      if (b.dataset.act === "back") history.back();
      else if (b.dataset.act === "ask") askCoach(st.current);
      else if (b.dataset.act === "register") registerOpen();
      else if (b.dataset.act === "refresh") {
        delete st.snapErr[st.current];
        renderSheet();
        ensureSnap(st.current, true).then(renderSheet).catch(er => { noteFail(st.current, er); renderSheet(); });
      }
    });
    $("#sheet").addEventListener("input", e => { if (e.target.id === "stopInput" && st.check) st.check.stop = e.target.value; });
    $("#sheet").addEventListener("submit", e => { if (e.target.id === "checkForm") { e.preventDefault(); runCheckNow(); } });
    $("#page-redline").addEventListener("click", e => {
      if (e.target.closest('[data-act="clearlog"]')) { st.checks = []; LS.set("szd.checks", []); renderTab(true); }
    });
    $("#btnRefresh").addEventListener("click", refreshAll);
    // 手指滑动期间不整块重绘：touchmove 只在手指贴着屏幕时来，松手后的惯性靠 scroll 事件续着
    document.addEventListener("touchmove", trackMove, { passive: true });
    document.addEventListener("scroll", trackMove, { passive: true, capture: true });
    bindPull();
    if (window.visualViewport) {
      // 键盘弹出时可视高度明显变小：把底栏让出去，输入框不被顶出屏幕
      const onVv = () => document.body.classList.toggle("kb", window.innerHeight - window.visualViewport.height > 150);
      window.visualViewport.addEventListener("resize", onVv);
      window.visualViewport.addEventListener("scroll", onVv);
    }
    $("#settings").addEventListener("click", e => {
      const chip = e.target.closest("button[data-sym]");
      if (chip) { toggleWatch(chip.dataset.sym, false); renderSettings(); return; }
      if (e.target.closest("#btnCloseSettings")) {
        if (history.state && history.state.settings) history.back(); else $("#settings").hidden = true;
      }
    });
    $("#addForm").addEventListener("submit", e => {
      e.preventDefault();
      const v = $("#customSym").value.trim().toUpperCase();
      if (!SYM_RE.test(v)) { $("#customSym").value = ""; $("#customSym").placeholder = "代码格式不对，例如 CU0、IF2606"; return; }
      toggleWatch(v, true);
      $("#customSym").value = "";
      renderSettings();
    });
    $("#keyForm").addEventListener("submit", e => { e.preventDefault(); saveKey($("#keyInput").value, $("#keyStatus")); });
    $("#keyForm2").addEventListener("submit", e => { e.preventDefault(); saveKey($("#keyInput2").value, $("#keyStatus2")); });
    $("#chatForm").addEventListener("submit", e => {
      e.preventDefault();
      const inp = $("#chatInput");
      const t = inp.value.trim();
      if (!t || chat.busy) return;
      inp.value = "";
      send(t);
    });
    $("#quick").addEventListener("click", e => { const b = e.target.closest("button[data-q]"); if (b && !chat.busy) send(b.dataset.q); });
    $("#ctxSel").addEventListener("change", e => { chat.ctx = e.target.value; renderQuick(); });
    $("#btnClearChat").addEventListener("click", () => { chat.msgs = []; LS.set("szd.chat", []); renderChat(); });
    window.addEventListener("popstate", () => {
      if (!$("#settings").hidden) $("#settings").hidden = true;
      else if (!$("#sheet").hidden) { st.current = null; $("#sheet").hidden = true; }
    });
    document.addEventListener("visibilitychange", () => { if (!document.hidden) loop(); });
    window.addEventListener("resize", () => { if (st.current) { const cv = $("#chart"); if (cv) drawChart(cv, st.snaps[st.current].daily); } });
  }

  // ---- 下拉刷新：行情 / 信号 / 红线页停在顶部时往下拉（WebView 里没有浏览器自带的那个，自己做了一个）
  function bindPull() {
    const el = $("#ptr"), main = $("main");
    const NEED = 56;   // 拉过这个距离才触发
    let y0 = 0, active = false, pull = 0, busy = false, ready = false;
    const canPull = () => !busy && !st.current && $("#settings").hidden && st.tab !== "coach" && window.scrollY <= 0;
    const snapBack = () => {
      main.style.transition = "transform .2s";
      main.style.transform = "";
      setTimeout(() => { main.style.transition = ""; busy = false; }, 220);
    };
    document.addEventListener("touchstart", e => {
      active = e.touches.length === 1 && canPull();
      y0 = active ? e.touches[0].clientY : 0;
      pull = 0;
    }, { passive: true });
    document.addEventListener("touchmove", e => {
      if (!active) return;
      const d = e.touches[0].clientY - y0;
      if (d <= 0 || window.scrollY > 0) {
        if (pull) { pull = 0; ready = false; main.style.transform = ""; el.hidden = true; }
        return;
      }
      pull = Math.min(64, (d - 6) * 0.5);   // 内容跟着手指走一半的距离
      if (pull <= 0) return;
      main.style.transform = "translateY(" + pull + "px)";
      el.hidden = false;
      const nowReady = pull >= NEED;
      if (nowReady !== ready) buzz(20);
      ready = nowReady;
      el.classList.toggle("ready", ready);
      el.textContent = ready ? "松开刷新" : "下拉刷新";
    }, { passive: true });
    const end = () => {
      if (!active) return;
      active = false;
      if (!ready) { main.style.transform = ""; el.hidden = true; return; }
      busy = true;
      main.style.transform = "translateY(64px)";
      el.textContent = "正在刷新…";
      refreshAll().then(() => {
        el.textContent = "已刷新";
        setTimeout(() => { el.hidden = true; el.classList.remove("ready"); snapBack(); }, 350);
      });
    };
    document.addEventListener("touchend", end);
    document.addEventListener("touchcancel", end);
  }

  // ---------------------------------------------------------------- 定时刷新

  let loopTimer = 0;

  /** 自选里有品种正在交易就 8 秒一刷；都休市了盘面不动，60 秒足够 */
  function pollDelay() {
    const active = st.watch.some(s => S.domesticSessionActive(pfxOf(s), st.data.night_close));
    return active ? 8000 : 60000;
  }

  async function loop() {
    if (!st.data) return;
    clearTimeout(loopTimer);
    loopTimer = setTimeout(loop, pollDelay());
    if (document.hidden) return;
    await refreshQuotes();
    renderTop();
    renderAlert();
    if (st.tab === "market" || st.tab === "signals") renderTab();
    if (st.current) {
      const c = st.snaps[st.current];
      // 正在看的这个品种：过期就重算；刚失败过的隔 15 秒再试（人还盯着这页，比后台的勤一点）
      const failedRecently = st.snapFail[st.current] && Date.now() - st.snapFail[st.current] < 15000;
      if (!failedRecently && (!c || Date.now() - c.ts > snapTtl())) ensureSnap(st.current).then(renderSheet).catch(e => { noteFail(st.current, e); renderSheet(); });
      else renderSheet();
    }
  }

  /** 每秒：时钟、时段、红线提醒、教练等待计时（都不碰网络） */
  function tick() {
    if (!st.data) return;
    const now = Date.now();
    renderTop();
    renderAlert();
    if (chat.busy) {
      const t = $("#thinking");
      if (t) t.textContent = "思考中… " + Math.round((Date.now() - chat.t0) / 1000) + " 秒";
    }
    // 每 5 秒更新一次「已拿多久」（只改文字节点）；登记/结算的提示停留 30 秒后自己消失
    if (++tick.n % 5 === 0) {
      if (st.note && now - st.noteTs > 30000) { st.note = ""; renderPositions(true); }
      updateElapsed();
    }
  }
  tick.n = 0;

  /** 顶栏刷新按钮 / 下拉刷新：行情 + 当前看到的品种全部重算 */
  async function refreshAll() {
    const btn = $("#btnRefresh");
    btn.disabled = true;
    try {
      await refreshQuotes(true);
      const targets = st.current ? [st.current] : st.watch.slice();
      await inBatches(targets, 3, s => ensureSnap(s, true).catch(e => { noteFail(s, e); return null; }));
    } finally {
      btn.disabled = false;
    }
    renderTop();
    renderAlert();
    if (st.tab !== "coach") renderTab(true);
    if (st.current) renderSheet(true);
  }

  // ---------------------------------------------------------------- 启动

  async function boot() {
    history.replaceState(null, "", location.href.split("#")[0]);
    try {
      const r = await fetch("data.json", { cache: "no-store" });
      if (!r.ok) throw new Error("HTTP " + r.status);
      st.data = await r.json();
    } catch (e) {
      $("main").innerHTML = '<div class="card empty">资源文件 data.json 加载失败（' + esc(errText(e) + "）。安装包可能不完整，请重新安装。") + "</div>";
      return;
    }
    E.setData(st.data);
    st.V = window.SzdViews(helpers());
    try {
      const r = await fetch("redline.json", { cache: "no-store" });
      if (r.ok) st.redline = await r.json();
    } catch (e) { /* 没导出红线也能用 */ }
    const saved = LS.get("szd.watch", null);
    st.watch = (Array.isArray(saved) ? saved : (st.redline && st.redline.watch && st.redline.watch.length) ? st.redline.watch : ["MA0", "V0", "SA0", "RB0"])
      .filter(s => typeof s === "string" && SYM_RE.test(s)).map(s => s.toUpperCase());

    bind();
    renderTop();
    renderAlert();
    showTab("market");
    $("#keyInput2").value = st.key;
    await refreshQuotes(true);
    renderTab();
    setInterval(tick, 1000);
    loop();
  }

  boot();
})();
