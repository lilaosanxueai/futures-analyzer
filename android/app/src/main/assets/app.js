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
    quotes: {}, qTs: 0, qErr: "",
    snaps: {}, snapErr: {}, busy: {},      // snaps: sym → { snap, sig, daily, ts }
    min: {},                               // sym → { rows, ts }
    daily: LS.get("szd.daily", {}) || {},  // sym → { rows, ts }（落到本地，下次启动先用旧的）
    intl: [], intlTs: 0,
    tab: "market", current: null,
    key: LS.get("szd.key", "") || "",
    keyOk: LS.get("szd.key_ok", false) === true,   // Key 是否实测连通过
  };
  const chat = { msgs: LS.get("szd.chat", []) || [], ctx: "", busy: false };

  const helpers = () => ({
    st, S, esc, cls, fmtPrice, pctTxt, num, yuan, pfxOf, dirChip,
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
    if (!force && Date.now() - st.qTs < 4000) return;
    try {
      const q = S.parseHq(await sinaText(S.HQ_URL + st.watch.map(s => "nf_" + s).join(",")));
      if (!Object.keys(q).length) throw new Error("接口没有返回数据");
      st.quotes = Object.assign({}, q);
      st.qTs = Date.now();
      const missing = st.watch.filter(s => !q[s]);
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
    if (m && Date.now() - m.ts < 45000) return m.rows;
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

  /** 某品种的完整快照 + 信号（60 秒内复用；并发请求合并） */
  function ensureSnap(sym, force) {
    const c = st.snaps[sym];
    if (c && !force && Date.now() - c.ts < 60000) return Promise.resolve(c);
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
      return st.snaps[sym];
    })();
    return st.busy[sym].finally(() => { delete st.busy[sym]; });
  }

  /** 自选里超过 2 分钟没算过的，后台补算一遍再刷新当前页 */
  function ensureStale() {
    const stale = st.watch.filter(s => !st.busy[s] && (!st.snaps[s] || Date.now() - st.snaps[s].ts > 120000));
    if (!stale.length) return;
    Promise.all(stale.map(s => ensureSnap(s).catch(e => { st.snapErr[s] = "算不出来：" + errText(e); return null; })))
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
    const mm = Math.floor(s.countdown_s / 60);
    const left = mm >= 60 ? Math.floor(mm / 60) + " 小时 " + (mm % 60) + " 分" : mm + " 分 " + String(s.countdown_s % 60).padStart(2, "0") + " 秒";
    const el = $("#session");
    el.className = "pill " + s.state;
    el.textContent = s.label + (s.countdown_s ? " · " + s.nextLabel + " 还有 " + left : "");
  }

  function renderAlert() {
    const el = $("#alert");
    const hour = S.bjDate().getHours();
    const bad = st.redline && (st.redline.bad_hours || []).find(x => x.hour === hour);
    if (bad) {
      el.hidden = false;
      el.className = "alert red";
      el.innerHTML = "<b>现在是 " + bad.hour + ":00</b>——你历史里统计上最亏的钟点：" + bad.n + " 笔开仓，合计 " + esc(yuan(bad.total_yuan)) + "。能不开就不开。";
    } else if (st.qErr) {
      el.hidden = false;
      el.className = "alert warn";
      el.textContent = st.qErr + (Object.keys(st.quotes).length ? "（下面显示的是上一次拿到的行情）" : "");
    } else {
      el.hidden = true;
    }
  }

  function renderTab() {
    if (!st.data) return;
    if (st.tab === "market") $("#page-market").innerHTML = st.V.market();
    else if (st.tab === "signals") $("#page-signals").innerHTML = st.V.signals();
    else if (st.tab === "redline") $("#page-redline").innerHTML = st.V.redline();
    applyWidths($("main"));
    ensureStale();
  }

  function showTab(tab) {
    st.tab = tab;
    document.querySelectorAll("#tabs button").forEach(b => b.classList.toggle("on", b.dataset.tab === tab));
    document.querySelectorAll("main .page").forEach(s => { s.hidden = s.id !== "page-" + tab; });
    if (tab === "coach") renderCoach();
    renderTab();
  }

  // ---- 品种页
  function openSheet(sym) {
    st.current = sym;
    $("#sheet").hidden = false;
    history.pushState({ sheet: 1 }, "");
    renderSheet();
    ensureSnap(sym).then(renderSheet).catch(e => { st.snapErr[sym] = "算不出来：" + errText(e); renderSheet(); });
  }

  function renderSheet() {
    if (!st.current) return;
    const el = $("#sheet");
    const y = el.scrollTop;
    el.innerHTML = st.V.sheet();
    applyWidths(el);
    el.scrollTop = y;
    const cv = $("#chart");
    if (cv && st.snaps[st.current]) drawChart(cv, st.snaps[st.current].daily);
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
      + (chat.busy ? '<div class="msg assistant muted">思考中…</div>' : "");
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
      ensureSnap(sym).then(renderTab).catch(e => { st.snapErr[sym] = "算不出来：" + errText(e); renderTab(); });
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
    $("#sheet").addEventListener("click", e => {
      const b = e.target.closest("[data-act]");
      if (!b || !st.current) return;
      if (b.dataset.act === "back") history.back();
      else if (b.dataset.act === "ask") askCoach(st.current);
      else if (b.dataset.act === "refresh") {
        delete st.snapErr[st.current];
        renderSheet();
        ensureSnap(st.current, true).then(renderSheet).catch(er => { st.snapErr[st.current] = "算不出来：" + errText(er); renderSheet(); });
      }
    });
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

  // ---------------------------------------------------------------- 定时刷新

  async function loop() {
    if (!st.data || document.hidden) return;
    await refreshQuotes();
    renderTop();
    renderAlert();
    if (st.tab === "market" || st.tab === "signals") renderTab();
    if (st.current) {
      const c = st.snaps[st.current];
      if (!c || Date.now() - c.ts > 60000) ensureSnap(st.current).then(renderSheet).catch(e => { st.snapErr[st.current] = "算不出来：" + errText(e); renderSheet(); });
      else renderSheet();
    }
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
    setInterval(() => { if (st.data) { renderTop(); renderAlert(); } }, 1000);
    setInterval(loop, 8000);
  }

  boot();
})();
