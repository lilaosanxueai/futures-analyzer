/* base.js：存储 / API / 工具 / 行情轮询 / 事件流 */
(function () {
  "use strict";
  window.FA = {};

  // ---------- 工具 ----------
  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  FA.$ = $; FA.$$ = $$;

  FA.esc = (s) => String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");

  FA.pctCls = (v) => (v > 0 ? "num-up" : v < 0 ? "num-down" : "");
  FA.fmtPct = (v) => (v == null ? "--" : (v > 0 ? "+" : "") + Number(v).toFixed(2) + "%");
  FA.fmtNum = (v, d) => (v == null || isNaN(v) ? "--" : Number(v).toLocaleString("zh-CN", { maximumFractionDigits: d == null ? 2 : d }));

  // 迷你 Markdown（AI 输出渲染）
  FA.md = (src) => {
    let s = FA.esc(src || "");
    s = s.replace(/^### (.*)$/gm, "<h3>$1</h3>")
         .replace(/^## (.*)$/gm, "<h2>$1</h2>")
         .replace(/^# (.*)$/gm, "<h2>$1</h2>")
         .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
         .replace(/`([^`]+)`/g, "<code>$1</code>");
    s = s.replace(/^- (.*)$/gm, "<li>$1</li>");
    s = s.replace(/(<li>[\s\S]*?<\/li>)(?!\s*<li>)/g, (m) => "<ul>" + m + "</ul>");
    s = s.split(/\n{2,}/).map((p) => (/^\s*<(h|ul)/.test(p) ? p : "<p>" + p.replace(/\n/g, "<br>") + "</p>")).join("");
    return s;
  };

  // ---------- API ----------
  FA.api = async (path, opts) => {
    const res = await fetch(path, Object.assign({
      headers: { "Content-Type": "application/json" },
    }, opts || {}));
    let data = null;
    try { data = await res.json(); } catch (e) { /* ignore */ }
    if (res.status === 401) {
      // 手机远程访问：这台设备没带有效的访问码（过期或从没输过）→ 回首页，首页会让输入访问码
      if (!FA._retriedKey) { FA._retriedKey = true; location.href = "/"; }
      throw new Error("远程访问需要访问码");
    }
    if (!res.ok || (data && data.ok === false)) {
      throw new Error((data && data.detail) || ("HTTP " + res.status));
    }
    return data;
  };

  // ---------- 本地存储 ----------
  const LS = {
    get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* ignore */ } },
  };
  FA.ls = LS;
  FA.watch = () => LS.get("fa_watch", ["RB0", "SA0", "MA0", "AU0"]);
  FA.setWatch = (arr) => LS.set("fa_watch", arr);

  // ---------- 声音警报：fatal 事件 beep + 标题闪烁 ----------
  let _beepCtx = null;
  function beepAlert() {
    try {
      if (!_beepCtx) _beepCtx = new AudioContext();
      const osc = _beepCtx.createOscillator();
      const gain = _beepCtx.createGain();
      osc.type = "square";
      osc.frequency.value = 800;
      gain.gain.value = 0.08;
      gain.gain.exponentialRampToValueAtTime(0.001, _beepCtx.currentTime + 0.3);
      osc.connect(gain).connect(_beepCtx.destination);
      osc.start(); osc.stop(_beepCtx.currentTime + 0.3);
    } catch (e) { /* 音频不可用 */ }
  }
  let _titleFlash = null;
  let _origTitle = document.title;
  function flashTitle(hasFatal) {
    if (!hasFatal) {
      if (_titleFlash) { clearInterval(_titleFlash); _titleFlash = null; document.title = _origTitle; }
      return;
    }
    if (!_titleFlash) {
      let on = false;
      _titleFlash = setInterval(() => {
        document.title = on ? _origTitle : "🔴 警报";
        on = !on;
      }, 800);
    }
  }
  // 检查新事件是否含 fatal → beep + 标题闪
  const _origPollEvents = FA.pollEvents;

  // ---------- 键盘快捷键：1-6 切功能区，/ 聚焦教练输入 ----------
  document.addEventListener("keydown", (e) => {
    if (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA" || e.target.tagName === "SELECT") return;
    const views = ["work", "psych", "real", "sim", "persona", "coach"];
    const n = parseInt(e.key, 10);
    if (n >= 1 && n <= views.length) {
      const btn = document.querySelector(`[data-view="${views[n-1]}"]`);
      if (btn) btn.click();
    }
    if (e.key === "/") {
      e.preventDefault();
      const inp = document.querySelector("#chatInput");
      if (inp) { document.querySelector('[data-view="coach"]').click(); inp.focus(); }
    }
    // Esc：从上往下收——最上面那个弹窗、皮肤选单、加品种的搜索框
    if (e.key === "Escape") {
      const open = $$(".modal-mask:not(.hidden)");
      if (open.length) { open[open.length - 1].classList.add("hidden"); return; }
      const pop = $("#themePop");
      if (pop && !pop.classList.contains("hidden")) { pop.classList.add("hidden"); return; }
      const search = $("#symbolSearch");
      if (search && !search.classList.contains("hidden")) search.classList.add("hidden");
    }
  });

  // ---------- 状态 ----------
  FA.state = {
    quotes: {},      // symbol -> quote
    psych: {},       // symbol -> psych snapshot
    dirItems: [],    // 品种目录
    currentView: "work",
    psychSymbol: "",
  };

  // ---------- 皮肤（6 套主题，色卡选择器 + localStorage + 防闪烁恢复在 index.html 内联脚本） ----------
  // 不带 data-theme 的底色是浅色，深夜蓝是 data-theme="dark"。11-06 把底色翻成浅色以后这张表没跟着改：
  // 「深夜蓝」挂在 default 上，选它等于去掉主题属性——那之后点了就是浅色。存着旧代号 light 的照旧落到浅色。
  const THEMES = [
    { id: "default", name: "浅色", bg: "#f3f5f9", panel: "#ffffff", accent: "#2563eb" },
    { id: "dark", name: "深夜蓝", bg: "#0d1117", panel: "#1c2330", accent: "#3b82f6" },
    { id: "warm", name: "暖白纸面", bg: "#faf8f4", panel: "#f2efe8", accent: "#b8720a" },
    { id: "cool", name: "冷灰蓝", bg: "#f0f4f8", panel: "#e6edf5", accent: "#0a6ebd" },
    { id: "mint", name: "薄荷绿", bg: "#f0f8f3", panel: "#e4f1ea", accent: "#0e9f6e" },
    { id: "cream", name: "羊皮纸", bg: "#f7f2e8", panel: "#efe8dc", accent: "#8b6c2a" },
  ];
  function applyTheme(id) {
    // 白名单校验：历史遗留的已删主题 id（rose/sepia 等）自动回落默认
    const known = THEMES.some((t) => t.id === id);
    if (id && known && id !== "default") document.documentElement.setAttribute("data-theme", id);
    else document.documentElement.removeAttribute("data-theme");
    // 存走 LS（带引号的 JSON）：下面是 LS.get 读的，以前这里存裸字符串、读回来解析失败，选好的主题一刷新就丢
    try { LS.set("fa_theme", known ? id : "default"); } catch (e) { /* ignore */ }
    const pop = $("#themePop");
    if (pop) {
      pop.innerHTML = THEMES.map((t) =>
        '<div class="theme-item' + (t.id === id ? " active" : "") + '" data-t="' + t.id + '">' +
        '<span class="theme-swatch"><i style="background:' + t.bg + '"></i><i style="background:' + t.panel + '"></i><i style="background:' + t.accent + '"></i></span>' +
        '<span>' + t.name + "</span></div>").join("");
      $$(".theme-item", pop).forEach((el) => {
        el.addEventListener("click", () => { applyTheme(el.getAttribute("data-t")); });
      });
    }
  }
  applyTheme(LS.get("fa_theme", "default"));
  const themeBtn = $("#btnTheme");
  if (themeBtn) {
    themeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      $("#themePop").classList.toggle("hidden");
    });
    document.addEventListener("click", (e) => {
      const pop = $("#themePop");
      if (pop && !pop.classList.contains("hidden") && !pop.contains(e.target)) pop.classList.add("hidden");
    });
  }

  // ---------- 时钟与市场状态 ----------
  function tickClock() {
    const el = $("#clock");
    if (el) el.textContent = new Date().toLocaleTimeString("zh-CN", { hour12: false });
  }
  setInterval(tickClock, 1000); tickClock();

  // ---------- 自选行情轮询 ----------
  let quoteTimer = null;
  let lastQuoteTs = 0;
  async function pollQuotes() {
    // ★ 不再传 localStorage 自选——后端 watch 由 THS 扫描自动同步，前端只消费
    try {
      const d = await FA.api("/api/watchlist");
      lastQuoteTs = Date.now();
      // 同步后端 watch 到前端（THS 是数据源）
      if (d.quotes && d.quotes.length) {
        const serverSyms = d.quotes.map(q => q.symbol).filter(Boolean);
        const localSyms = FA.watch();
        if (serverSyms.join(",") !== localSyms.join(",")) {
          FA.setWatch(serverSyms);  // 后端 → 前端（单向）
        }
      }
      const ms = $("#marketStatus");
      if (ms) {
        ms.textContent = d.market_open ? "● 交易中" : "○ 休市";
        ms.className = "chip " + (d.market_open ? "open" : "closed");
      }
      // 数据延迟检测（>30 秒无新数据 → 可见警告）
      const staleEl = $("#staleWarn");
      if (staleEl) staleEl.classList.add("hidden");
      d.quotes.forEach((q) => { FA.state.quotes[q.symbol] = q; });
      renderWatch();
      FA.emit && FA.emit("quotes");
    } catch (e) {
      // 静默重试；但连续失败 >30 秒时显示延迟警告
      if (Date.now() - lastQuoteTs > 30000) {
        const staleEl = $("#staleWarn");
        if (staleEl) staleEl.classList.remove("hidden");
      }
    }
  }
  FA.pollQuotes = pollQuotes;

  function trapCell(trap) {
    if (trap == null) return '<span class="muted">--</span>';
    const cls = trap >= 70 ? "high" : trap >= 45 ? "mid" : "low";
    return '<span class="trap ' + cls + '"><span class="trap-bar"><i style="width:' +
      Math.min(100, trap) + '%"></i></span><span class="trap-num">' + trap + '</span></span>';
  }

  function capitalBadge(cap) {
    if (!cap || !cap.state5) return '<span class="muted">--</span>';
    const st = cap.state5;
    const cls = st === "增仓上行" ? "bull" : st === "增仓下行" ? "bear" : "neutral";
    return '<span class="badge ' + cls + '">' + st + "</span>";
  }

  let _watchSig = "";
  function renderWatch() {
    const body = $("#watchBody");
    if (!body) return;
    const syms = FA.watch();
    // 数据指纹没变就不重绘：省掉 5 秒一轮的整表 innerHTML 重建与事件重绑
    const sig = JSON.stringify([syms, syms.map((s) => FA.state.quotes[s] || 0), syms.map((s) => FA.state.psych[s] || 0)]);
    if (sig === _watchSig) return;
    _watchSig = sig;
    const rows = syms.map((sym) => {
      const q = FA.state.quotes[sym];
      const p = FA.state.psych[sym];
      if (!q || q.error) {
        const isClosed = !FA.state.marketOpen;
        const txt = isClosed ? '<span class="muted">休市</span>' : '<span class="muted small">加载中…</span>';
        return '<tr data-sym="' + sym + '"><td>' + sym + '</td><td colspan="5" class="muted">' + txt + '</td></tr>';
      }
      const oiChg = p && p.oi_chg_today != null ? p.oi_chg_today : null;
      const oiHtml = oiChg == null ? "--" :
        '<span class="' + (oiChg > 0 ? "num-up" : oiChg < 0 ? "num-down" : "") + '">' +
        (oiChg > 0 ? "+" : "") + FA.fmtNum(oiChg, 0) + "</span>";
      const regime = p ? '<span class="muted small">' + FA.esc(p.regime.label) + "</span>" : "";
      const displayName = q.ths_code || sym;  // ★ THS 格式：有具体月份用 THS 代码
      const displaySub = q.ths_code ? q.ths_code : sym;  // 副行也用 THS 代码
      return '<tr data-sym="' + sym + '" title="' + FA.esc(p ? p.conclusion : "") + '">' +
        "<td><b>" + FA.esc(q.name || displayName) + "</b><br><span class=\"muted small\">" + displaySub + "</span></td>" +
        '<td class="r">' + FA.fmtNum(q.last) + "</td>" +
        '<td class="r ' + FA.pctCls(q.change_pct) + '">' + FA.fmtPct(q.change_pct) + "</td>" +
        '<td class="r">' + oiHtml + "</td>" +
        "<td>" + capitalBadge(p && p.capital) + (regime ? "<br>" + regime : "") + "</td>" +
        "<td>" + trapCell(p && p.parties && p.parties.retail ? p.parties.retail.trap_risk : null) + "</td>" +
        "</tr>";
    });
    body.innerHTML = rows.join("") || '<tr><td colspan="6" class="empty">暂无自选</td></tr>';
    $$("#watchBody tr").forEach((tr) => {
      tr.addEventListener("click", () => {
        const sym = tr.getAttribute("data-sym");
        FA.openPsych(sym);
      });
    });
  }
  // ---------- 分时图客户端回退（分钟源故障时用 5 秒轮询现价逐点画线） ----------
  FA.intradayFallback = {};   // symbol -> [{t:"HH:MM:SS", p:price}]
  const origRenderWatch = renderWatch;
  renderWatch = function () {
    origRenderWatch();
    // 每 5 秒轮询后，把现价喂给回退缓冲
    Object.keys(FA.state.quotes).forEach((sym) => {
      const q = FA.state.quotes[sym];
      if (q && q.last != null) {
        const buf = FA.intradayFallback[sym] = FA.intradayFallback[sym] || [];
        const now = new Date().toLocaleTimeString("zh-CN", { hour12: false });
        if (!buf.length || buf[buf.length - 1].p !== q.last) {
          buf.push({ t: now, p: q.last });
          if (buf.length > 600) buf.shift();   // 保留最近 50 分钟
        }
      }
    });
  };
  FA.renderWatch = renderWatch;

  // ---------- 心理快照轮询（低频，错峰） ----------
  async function pollPsych() {
    const syms = FA.watch();
    for (let i = 0; i < syms.length; i++) {
      const sym = syms[i];
      try {
        FA.state.psych[sym] = await FA.api("/api/psych/" + encodeURIComponent(sym));
      } catch (e) { /* 跳过该品种 */ }
      renderWatch();
      if (i < syms.length - 1) await new Promise((r) => setTimeout(r, 350));
    }
    FA.emit && FA.emit("psych");
  }
  FA.pollPsych = pollPsych;

  // ---------- 品种目录与搜索 ----------
  async function loadDirectory() {
    try {
      const d = await FA.api("/api/main-list");
      FA.state.dirItems = d.items || [];
      // 自选看板对齐核心品种池：目录（=核心池）之外的旧自选自动移除
      const coreSet = new Set(FA.state.dirItems.map((it) => it.symbol));
      const w = FA.watch().filter((s) => coreSet.has(s));
      if (w.length !== FA.watch().length) {
        FA.setWatch(w);
        if (w.length) pollQuotes();
      }
    } catch (e) { /* 目录失败不阻塞 */ }
    fillSymbolSelects();
    if (!FA.state.dirItems.length) setTimeout(loadDirectory, 60000);  // 目录未就绪/失败退避中，1 分钟后自动重试
  }
  FA.loadDirectory = loadDirectory;

  function fillSymbolSelects() {
    const items = FA.state.dirItems;
    ["#psychSymbol", "#tfSymbol"].forEach((sel) => {
      const el = $(sel);
      if (!el) return;
      if (!items.length) {
        // 目录未就绪（数据源限流退避中）：明确提示而非留空，重试到位后自动填充
        el.innerHTML = '<option value="">目录加载中…（每分钟自动重试）</option>';
        return;
      }
      const cur = el.value;
      el.innerHTML = '<option value="">选择品种…</option>' + items.map((it) =>
        '<option value="' + it.symbol + '">' + FA.esc(it.symbol + " " + it.name) + "</option>").join("");
      if (cur) el.value = cur;
    });
    // 聊天品种下拉：自选 + 目录前 60
    const chatSel = $("#chatSymbol");
    if (chatSel) {
      const cur = chatSel.value;
      const watch = FA.watch();
      const extra = items.filter((it) => !watch.includes(it.symbol)).slice(0, 60);
      chatSel.innerHTML = '<option value="">不关联品种</option>' +
        watch.concat(extra.map((i) => i.symbol)).map((s) => {
          const it = items.find((x) => x.symbol === s);
          return '<option value="' + s + '">' + s + " " + FA.esc(it ? it.name : "") + "</option>";
        }).join("");
      if (cur) chatSel.value = cur;
    }
    // 心得页品种候选（datalist）：同样只给核心池
    const dl = $("#coreSymbolList");
    if (dl) {
      dl.innerHTML = items.map((it) =>
        '<option value="' + it.symbol + '">' + FA.esc(it.name) + "</option>").join("");
    }
  }
  FA.fillSymbolSelects = fillSymbolSelects;

  function bindSearch() {
    const btn = $("#btnAddSymbol"), box = $("#symbolSearch"), input = $("#symbolSearchInput"), res = $("#searchResults");
    if (!btn) return;
    btn.addEventListener("click", () => { box.classList.toggle("hidden"); if (!box.classList.contains("hidden")) input.focus(); });
    let timer = null;
    input.addEventListener("input", () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        const kw = input.value.trim().toLowerCase();
        if (!kw) { res.innerHTML = ""; return; }
        const items = FA.state.dirItems.filter((it) => {
          const sym = it.symbol.toLowerCase(), nm = (it.name || "").toLowerCase();
          return sym.includes(kw) || nm.includes(kw) || (it.py || "").startsWith(kw) || (it.pyf || "").includes(kw);
        }).slice(0, 30);
        res.innerHTML = items.map((it) =>
          '<div class="search-item" data-sym="' + it.symbol + '"><span>' + FA.esc(it.name) +
          '</span><span class="code">' + it.symbol + " · " + FA.esc(it.exchange) + "</span></div>").join("") ||
          '<div class="search-item muted">无匹配</div>';
        $$(".search-item[data-sym]", res).forEach((el) => {
          el.addEventListener("click", () => {
            const sym = el.getAttribute("data-sym");
            const w = FA.watch();
            if (!w.includes(sym)) { w.push(sym); FA.setWatch(w); }
            input.value = ""; res.innerHTML = ""; box.classList.add("hidden");
            pollQuotes(); pollPsych(); fillSymbolSelects();
          });
        });
      }, 180);
    });
  }
  FA.bindSearch = bindSearch;

  // ---------- 外盘 ----------
  async function pollIntl() {
    const row = $("#intlRow");
    if (!row) return;
    try {
      const d = await FA.api("/api/intl");
      row.innerHTML = (d.items || []).map((it) => {
        if (it.last == null) return '<div class="intl-item"><div class="nm">' + FA.esc(it.name) + '</div><div class="px muted">--</div></div>';
        return '<div class="intl-item"><div class="nm">' + FA.esc(it.name) + '</div><div class="px">' +
          FA.fmtNum(it.last) + ' <span class="small ' + FA.pctCls(it.chg_pct) + '">' + FA.fmtPct(it.chg_pct) + "</span></div></div>";
      }).join("");
    } catch (e) { /* ignore */ }
  }
  FA.pollIntl = pollIntl;

  // ---------- 要闻（辅助参考：品种 + 宏观，5 分钟一轮） ----------
  const NEWS_ICON = { trump: "🇺🇸", mideast: "🌍", fed: "🏦" };
  function newsRow(time, tagHtml, title) {
    const t = (time || "").length >= 5 ? time.slice(-5) : (time || "");
    return '<div class="news-item"><span class="ntime">' + FA.esc(t) + '</span><span class="ntag">' + tagHtml +
      '</span><span class="ntitle" title="' + FA.esc(title) + '">' + FA.esc(title) + "</span></div>";
  }
  async function pollNews() {
    const el = $("#newsList");
    if (!el) return;
    try {
      const d = await FA.api("/api/news?symbols=" + encodeURIComponent(FA.watch().join(",")));
      const variety = (d.variety || []).slice(0, 6);
      const macro = (d.items || []).slice(0, 4);
      el.innerHTML = variety.map((it) =>
        newsRow(it.time, '<span class="vchip">' + FA.esc(it.variety_name || it.prefix || "") + "</span>", it.title)
      ).join("") + macro.map((it) => {
        const icon = (it.groups || []).map((g) => NEWS_ICON[g] || "·").join(" ");
        return newsRow(it.time, icon, it.title);
      }).join("") || '<span class="empty">暂无要闻（品种影响事件 / 特朗普 / 中东 / 美联储）</span>';
    } catch (e) { /* ignore */ }
  }
  FA.pollNews = pollNews;

  // ---------- 事件流 ----------
  // 桌面通知：fatal 级事件与哨兵触发弹系统通知（页面最小化也能看到）；首次点击时申请权限
  let notifyReady = false;
  function requestNotify() {
    if (notifyReady || !("Notification" in window)) return;
    notifyReady = true;
    if (Notification.permission === "default") Notification.requestPermission();
  }
  document.addEventListener("click", requestNotify, { once: true });

  function desktopNotify(ev) {
    if (!("Notification" in window) || Notification.permission !== "granted") return;
    try {
      const body = (ev.text || "").slice(0, 120);
      new Notification(ev.symbol ? `${ev.symbol} 盾预警` : "盾预警", { body, tag: ev.id, silent: false });
    } catch (e) { /* ignore */ }
  }

  function eventHtml(ev) {
    const t = new Date(ev.ts || Date.now());
    const hhmm = t.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
    let head = "";
    if (ev.kind === "trail") {
      head = '<span class="esym">' + FA.esc(ev.symbol) + "</span>";
    } else if (ev.kind === "psych") {
      head = '<span class="esym">📡 ' + FA.esc(ev.symbol) + "</span>";
    } else if (ev.kind === "diag") {
      head = '<span class="esym">🚨 诊断</span>';
    } else {
      const chgCls = ev.dir === "up" ? "chg-up" : "chg-down";
      const chgTxt = ev.chg5 != null ? '<span class="' + chgCls + '">' + (ev.chg5 > 0 ? "+" : "") + ev.chg5 + "%</span>" : "";
      head = '<span class="esym">' + FA.esc(ev.symbol) + "</span> " + chgTxt +
        (ev.price != null && ev.price !== "" ? ' <span class="muted small">@ ' + ev.price + "</span>" : "");
    }
    let body = ev.text ? '<div class="etext">' + FA.esc(ev.text) + "</div>" : "";
    if (ev.ai) body += '<div class="eai">' + FA.md(ev.ai) + "</div>";
    const lvl = ev.level ? " level-" + ev.level : "";
    return '<div class="event' + lvl + '"><div class="ehead"><span class="etime">' + hhmm + "</span>" + head + "</div>" + body + "</div>";
  }

  // ★ 语音播报（中文 TTS，浏览器原生，零依赖）：盯着盘时用耳朵收致命警
  let _lastSpeakTs = 0;
  function speakAlert(ev) {
    try {
      if (!("speechSynthesis" in window)) return;
      if (!localStorage.getItem("fa_voice_on")) return;   // 默认关，盾卡开关打开后播报
      const now = Date.now();
      if (now - _lastSpeakTs < 8000) return;              // 8s 内最多一条，避免连环轰炸
      _lastSpeakTs = now;
      const u = new SpeechSynthesisUtterance(ev.text.replace(/[🚨🚫🛑⚠️💡🔄💰📊🔗⏰🛡️📺]/g, "").slice(0, 60));
      u.lang = "zh-CN"; u.rate = 1.05; u.volume = 1;
      speechSynthesis.cancel();
      speechSynthesis.speak(u);
    } catch (e) { /* ignore */ }
  }
  FA.toggleVoice = function (on) {
    if (on) localStorage.setItem("fa_voice_on", "1");
    else localStorage.removeItem("fa_voice_on");
    if (on) { try { const u = new SpeechSynthesisUtterance("语音播报已开启"); u.lang = "zh-CN"; speechSynthesis.speak(u); } catch (e) {} }
  };

  async function pollEvents() {
    const el = $("#eventList");
    if (!el) return;
    try {
      const d = await FA.api("/api/monitor/events?limit=30");
      const evs = d.events || [];
      el.innerHTML = evs.map(eventHtml).join("") || '<div class="empty">暂无事件</div>';
      // 桌面通知：新到的 fatal / 哨兵触发（以 ts 去重，localStorage 记最后通知时间）
      const lastKey = "fa_last_notify_ts";
      const lastTs = LS.get(lastKey, 0);
      let maxTs = lastTs;
      evs.forEach((ev) => {
        const ts = ev.ts || 0;
        if (ts > maxTs) maxTs = ts;
        if (ts > lastTs && (ev.level === "fatal" || ev.kind === "alert")) {
          desktopNotify(ev);
          beepAlert();           // ★ 声音警报
          flashTitle(true);      // ★ 标题闪烁
          speakAlert(ev);        // ★ 语音播报（开关控制）
        }
      });
      // 无 fatal 事件时停止闪烁
      if (!evs.some((ev) => ev.level === "fatal")) flashTitle(false);
      if (maxTs > lastTs) LS.set(lastKey, maxTs);
    } catch (e) { /* ignore */ }
  }
  FA.pollEvents = pollEvents;
  FA.eventHtml = eventHtml;

  // ---------- 简易事件总线 ----------
  const listeners = {};
  FA.on = (name, fn) => { (listeners[name] = listeners[name] || []).push(fn); };
  FA.emit = (name) => { (listeners[name] || []).forEach((fn) => { try { fn(); } catch (e) { } }); };

  // ---------- 🛡️ 盾状态（60 秒一轮） ----------
  async function pollShield() {
    const grid = $("#shieldGrid");
    if (!grid) return;
    try {
      const d = await FA.api("/api/shield");
      const hint = $("#shieldHint");
      if (hint) {
        const streak = "连续纪律 " + d.streak + " 天";
        hint.textContent = d.no_stop_open > 0
          ? "⚠ " + d.no_stop_open + " 笔未止损 · " + streak
          : streak + (d.active_alerts ? " · 🔔" + d.active_alerts : "");
      }
      const cell = (v, k, cls) =>
        '<div class="stat-cell"><div class="sc-v ' + (cls || "") + '">' + v + '</div><div class="sc-k">' + k + "</div></div>";
      const expCls = (d.exposure_pct == null || d.exposure_pct <= 3) ? "" : d.exposure_pct <= 6 ? "" : "num-up";
      const stopCls = (d.stop_used_pct == null || d.stop_used_pct < 60) ? "" : d.stop_used_pct < 90 ? "" : "num-up";
      let alertLine = "";
      if (d.active_alerts) {
        try {
          const al = await FA.api("/api/alerts");
          alertLine = '<div class="mini-note" style="grid-column:1/-1">' + (al.items || []).slice(-4).map((a) =>
            '🔔 ' + FA.esc(a.symbol) + (a.dir === "above" ? " 升破 " : " 跌破 ") + a.price +
            (a.note ? " · " + FA.esc(a.note) : "") +
            ' <a class="link-btn danger" data-del-alert="' + a.id + '">删</a>').join("　") + "</div>";
        } catch (e) { /* ignore */ }
      }
      // 自动模拟开关 + 战绩 + 信号漏斗
      let simLine = "";
      try {
        const sim = await FA.api("/api/auto-sim");
        const st = sim.stats || {};
        const t = st.today || {};
        const fn = st.funnel || {};
        const fnTxt = fn.scans ? ' <span class="muted">漏斗: ' + fn.scans + "扫→" + (fn.resonance || 0) + "共振→" +
          (fn.funding || 0) + "顺资→" + (fn.opened || 0) + "开" + (fn.gate_blocked ? "（闸拦" + fn.gate_blocked + "）" : "") + "</span>" : "";
        simLine = '<div class="mini-note" style="grid-column:1/-1;display:flex;flex-direction:column;gap:2px">' +
          '<span>🤖 自动模拟 <label style="cursor:pointer"><input type="checkbox" id="simToggle"' + (sim.enabled ? " checked" : "") + '> 启用</label>' +
          (t.count ? ' 今日 ' + t.count + " 笔 · 胜率 " + t.win_rate + "% · 平均每笔 " + (t.avg_ret_pct > 0 ? "+" : "") + (+t.avg_ret_pct || 0).toFixed(2) + "%" : "（今日暂无平仓）") +
          ' <span class="muted">持仓 ' + (st.open_count || 0) + "</span>" + fnTxt +
          ' <a class="link-btn" id="simBtBtn">📊 策略回测</a></span>' +
          '<div id="simBtBody" class="hidden" style="margin-top:4px"></div></div>';
      } catch (e) { /* ignore */ }
      grid.innerHTML =
        simLine +
        cell(d.blocked_today, "今日闸门拦截", "num-down") +
        cell(d.forced_today, "今日强行违规", d.forced_today ? "num-up" : "") +
        cell((d.exposure_pct == null ? "--" : d.exposure_pct + "%"), "持仓风险敞口", expCls) +
        cell((d.stop_used_pct == null ? "--" : d.stop_used_pct + "%"), "停手线消耗", stopCls) +
        alertLine;
      $$("#shieldGrid [data-del-alert]").forEach((b) => {
        b.addEventListener("click", async () => {
          try { await api("/api/alerts/" + b.getAttribute("data-del-alert"), { method: "DELETE" }); } catch (e) { /* ignore */ }
          pollShield();
        });
      });
      const simTgl = $("#simToggle");
      if (simTgl) {
        simTgl.addEventListener("change", async () => {
          try {
            await FA.api("/api/auto-sim", { method: "POST", body: JSON.stringify({ enabled: simTgl.checked }) });
            pollShield();
          } catch (e) { alert("设置失败：" + e.message); simTgl.checked = !simTgl.checked; }
        });
      }
      const simBtBtn = $("#simBtBtn");
      if (simBtBtn) {
        simBtBtn.addEventListener("click", async () => {
          const body = $("#simBtBody");
          body.classList.remove("hidden");
          body.innerHTML = '<span class="muted small">回测计算中（拉取自选品种历史，首次约 10-30 秒）…</span>';
          try {
            const d = await FA.api("/api/auto-sim/backtest");
            const bt = d.backtest || {};
            if (!bt.n) {
              body.innerHTML = '<span class="muted small">样本不足</span>';
              return;
            }
            const cls = bt.exp_pct < 0 ? "num-down" : "num-up";
            body.innerHTML =
              '<span class="small">近两个月 15 分钟口径：' + bt.n + ' 笔 · 胜率 <b>' + bt.win_rate + '%</b> · 期望 <b class="' + cls + '">' +
              (bt.exp_pct > 0 ? "+" : "") + bt.exp_pct + '%/笔</b> · 均持 ' + bt.avg_bars + ' bar · 最差 ' + bt.worst + '% / 最好 +' + bt.best + '%' +
              '<br>多 ' + (bt.long_n || 0) + ' 笔(胜率' + (bt.long_wr != null ? bt.long_wr + "%" : "--") + '，期望' + (bt.long_exp > 0 ? "+" : "") + (bt.long_exp != null ? bt.long_exp : "--") + '%)' +
              ' ｜ 空 ' + (bt.short_n || 0) + ' 笔(胜率' + (bt.short_wr != null ? bt.short_wr + "%" : "--") + '，期望' + (bt.short_exp > 0 ? "+" : "") + (bt.short_exp != null ? bt.short_exp : "--") + '%)' +
              ' <span class="muted">品种: ' + (bt.universe || []).join(",") + '</span>' +
              (bt.basis_note ? '<br><span class="muted">' + FA.esc(bt.basis_note) + '</span>' : '') +
              '</span>';
          } catch (e) {
            body.innerHTML = '<span class="muted small">回测失败：' + FA.esc(e.message) + "</span>";
          }
        });
      }
    } catch (e) { /* ignore */ }
  }
  FA.pollShield = pollShield;

  // ---------- 💓 市场脉搏条（时段+倒计时+账户+日内+告警，15s 一轮） ----------
  function _fmtCountdown(s) {
    if (s >= 86400) return Math.floor(s / 86400) + "天" + Math.floor((s % 86400) / 3600) + "小时";
    if (s >= 3600) return Math.floor(s / 3600) + "小时" + Math.floor((s % 3600) / 60) + "分";
    return Math.floor(s / 60) + "分" + (s % 60) + "秒";
  }
  async function pollPulse() {
    const el = $("#pulseBar");
    if (!el) return;
    try {
      const d = await FA.api("/api/market-pulse");
      const s = d.session || {};
      const st = s.state || "closed";
      const dot = st === "day" ? "🟢" : st === "night" ? "🌙" : st === "break" ? "☕" : "⚪";
      const sess = '<span class="pb-sess ' + st + '">' + dot + " " + FA.esc(s.label || "--") +
        (st === "day" || st === "night" ? "" : ' <span class="muted small">· ' + FA.esc(s.next_label || "") +
          " " + _fmtCountdown(s.countdown_s || 0) + "后</span>") + "</span>";
      const ac = d.account || {};
      const dy = d.daily || {};
      const pc = (v) => (v > 0 ? "num-up" : v < 0 ? "num-down" : "");
      const sg = (v) => (v > 0 ? "+" : "") + v;
      const chips = [];
      if (ac.equity != null) {
        chips.push("权益 <b>" + Number(ac.equity).toLocaleString() + "</b>");
        if (ac.available != null) chips.push("可用 <b>" + Number(ac.available).toLocaleString() + "</b>");
        if (ac.usage_pct != null) {
          const uCls = ac.usage_pct >= 90 ? "pb-danger" : ac.usage_pct > 50 ? "pb-warn" : "";
          chips.push('占用 <b class="' + uCls + '">' + ac.usage_pct.toFixed(0) + "%</b>");
        }
      }
      chips.push('持仓 <b' + (d.positions ? ' class="pb-pos"' : "") + ">" + (d.positions || 0) + "</b>");
      // 今日盈亏显示金额（各品种点值不同，点数不能相加）
      const dyYuan = dy.total_yuan != null ? dy.total_yuan : null;
      chips.push('今日 <b class="' + pc(dyYuan || 0) + '">' + (dyYuan == null ? "--" : sg(Math.round(dyYuan)) + " 元") + "</b>" +
        '<span class="muted small">(' + (dy.trades_today || 0) + "笔)</span>");
      if (d.heat_pct != null && d.heat_pct > 0) {
        const hCls = d.heat_pct >= 10 ? "pb-danger" : d.heat_pct >= 5 ? "pb-warn" : "";
        chips.push('热度 <b class="' + hCls + '" title="全部止损会亏 ' + (d.heat_yuan || 0).toLocaleString() + ' 元">' +
                   d.heat_pct + "%</b>");
      }
      const alertChip = d.fatal
        ? '<span class="pb-fatal">🔴 告警 ' + d.fatal + "</span>"
        : d.warn ? '<span class="pb-warn">🟡 预警 ' + d.warn + "</span>"
        : '<span class="pb-ok">🛡️ 安全</span>';
      const shieldCount = d.shield_alerts_today > 0
        ? ' <span class="muted small" title="今日盾触发的预警次数">🛡' + d.shield_alerts_today + "</span>" : "";
      el.innerHTML = sess + '<span class="pb-chips">' + chips.join(" · ") + "</span>" +
        alertChip + shieldCount + '<span class="muted small pb-sys">' +
        (d.ths_ok ? "📺已连" : "📺未连") + " · 自选" + (d.watch_n || 0) +
        ' · <a class="link-btn" id="pbVoice">' + (localStorage.getItem("fa_voice_on") ? "🔊播报开" : "🔇播报关") + "</a></span>";
      el.classList.toggle("pb-alarm", !!d.fatal);
      const vb = $("#pbVoice");
      if (vb) vb.addEventListener("click", () => {
        FA.toggleVoice(!localStorage.getItem("fa_voice_on"));
        vb.textContent = localStorage.getItem("fa_voice_on") ? "🔊播报开" : "🔇播报关";
      });
      // ★ 权益曲线迷你折线（有数据才画）
      try {
        const ec = await FA.api("/api/equity-curve");
        const el = $("#shieldLive");
        if (el && ec.ok && ec.points && ec.points.length >= 3) {
          const pts = ec.points;
          const lo = Math.min(...pts.map(p => p.eq));
          const hi = Math.max(...pts.map(p => p.eq));
          const range = (hi - lo) || 1;
          const w = Math.min(el.clientWidth - 28, 360);
          const h = 40;
          let svg = '<svg width="' + w + '" height="' + h + '" style="margin:4px 0;display:block">';
          const step = w / Math.max(1, pts.length - 1);
          const y = v => h - 4 - ((v - lo) / range) * (h - 10);
          let d = "";
          pts.forEach((p, i) => { d += (i ? " L" : "M") + (i * step).toFixed(1) + " " + y(p.eq).toFixed(1); });
          const lastEq = pts[pts.length - 1].eq;
          const firstEq = pts[0].eq;
          const color = lastEq >= firstEq ? "var(--down)" : "var(--up)";
          svg += '<path d="' + d + '" stroke="' + color + '" stroke-width="1.6" fill="none"/>';
          const dd = ec.drawdown_pct || 0;
          svg += '<circle cx="' + ((pts.length - 1) * step).toFixed(1) + '" cy="' + y(lastEq).toFixed(1) + '" r="2.5" fill="' + color + '"/>';
          svg += "</svg>";
          const chgPct = ec.range_pct || 0;
          const ddTxt = dd < -1 ? ' · 回撤 <b style="color:var(--up)">' + dd + "%</b>" : "";
          // 采样只在期货通开着、盾读到账户权益时才有——必须带上"数据截至"，超过一个交易日没更新就标出来
          const asofTxt = ec.asof
            ? ' <span class="muted small"' + (ec.stale ? ' style="color:var(--warn)"' : "") + ">数据截至 " + ec.asof +
              (ec.stale ? "（已过期）" : "") + "</span>" : "";
          const div = document.createElement("div");
          div.innerHTML = '<div style="padding:2px 0 6px;font-size:11px" title="峰值 ' + ec.peak.toLocaleString() + '">' +
            '<span class="muted">📈 权益' + (ec.stale ? "（旧数据）" : "") + '</span> <b>' + ec.last.toLocaleString() + "</b>" +
            ' <span class="' + (chgPct >= 0 ? "num-down" : "num-up") + '">' + (chgPct >= 0 ? "+" : "") + chgPct + "%</span>" +
            ' <span class="muted">(' + ec.points.length + "点)</span>" + ddTxt + asofTxt + "</div>" + svg;
          const old = document.getElementById("eqSpark");
          if (old) old.remove();
          div.id = "eqSpark";
          el.appendChild(div);
        }
      } catch (e) { /* 权益曲线失败不影响盾 */ }
    } catch (e) { /* ignore */ }
  }
  FA.pollPulse = pollPulse;

  // ---------- 🛡️ 全方位盾实时层（活动预警 + 期货通持仓 + 日结，15 秒一轮） ----------
  async function pollShieldLive() {
    const el = $("#shieldLive");
    if (!el) return;
    try {
      const d = await FA.api("/api/shield-state");
      const al = d.active_alerts || [];
      const rank = { fatal: 0, warn: 1, info: 2 };
      const sorted = al.slice().sort((a, b) => (rank[a.level] ?? 3) - (rank[b.level] ?? 3));
      const lvCls = { fatal: "sl-fatal", warn: "sl-warn", info: "sl-info" };
      let html = sorted.slice(0, 6).map((a) =>
        '<div class="sl-alert ' + (lvCls[a.level] || "sl-info") + '">' + FA.esc(a.text) + "</div>").join("");
      const dy = d.daily || {};
      const ac = d.account || {};
      const sgn = (v) => (v > 0 ? "+" : "") + v;
      const pc = (v) => (v > 0 ? "num-up" : v < 0 ? "num-down" : "");
      if (d.active_positions || dy.trades_today) {
        const usage = ac.usage_pct;
        const uCls = usage == null ? "" : usage >= 90 ? "sl-u-red" : usage > 50 ? "sl-u-amber" : "sl-u-green";
        html += '<div class="sl-sum">' +
          "<span>持仓 <b>" + (d.active_positions || 0) + "</b></span>" +
          "<span>今日 <b>" + (dy.trades_today || 0) + "</b> 笔</span>" +
          '<span>平仓 <b class="' + pc(dy.closed_pnl || 0) + '">' + sgn(dy.closed_pnl || 0) + "</b></span>" +
          '<span>浮动 <b class="' + pc(dy.floating_pnl || 0) + '">' + sgn(dy.floating_pnl || 0) + "</b></span>" +
          '<span>合计 <b class="' + pc(dy.total_pnl || 0) + '">' + sgn(dy.total_pnl || 0) + "</b> 点</span>" +
          "</div>";
        if (usage != null) {
          html += '<div class="sl-usage" title="保证金占用"><div class="sl-u-bar ' + uCls + '" style="width:' +
            Math.min(100, usage).toFixed(0) + '%"></div><span>保证金 ' + usage.toFixed(0) + "% · 可用 " +
            (ac.available != null ? Number(ac.available).toLocaleString() : "--") + "</span></div>";
        }
      } else if (!al.length) {
        html = '<div class="muted small" style="padding:2px 0">' +
          (d.monitoring ? "🟢 盯屏中 · 无持仓 · 无风险" : "⚪ 期货通盯屏未启用") + "</div>";
      }
      el.innerHTML = html;
      // 有 fatal → 卡片红框脉冲
      const card = $("#shieldCard");
      if (card) card.classList.toggle("shield-alarm", al.some((a) => a.level === "fatal"));
    } catch (e) { /* ignore */ }
  }
  FA.pollShieldLive = pollShieldLive;

  // ---------- 热度榜（全市场成交量 Top10，5 分钟一轮） ----------
  async function pollHot() {
    const el = $("#hotList");
    if (!el) return;
    try {
      const d = await FA.api("/api/hot-rank");
      const items = d.items || [];
      el.innerHTML = items.map((it, i) => {
        const vol = it.volume >= 1e8 ? (it.volume / 1e8).toFixed(2) + "亿手"
          : (it.volume / 1e4).toFixed(0) + "万手";
        return '<div class="news-item hot-row" data-sym="' + FA.esc(it.symbol) + '" style="cursor:pointer">' +
          '<span class="ntime">#' + (i + 1) + "</span>" +
          '<span class="ntag">' + (i < 3 ? "🔥" : "") + "</span>" +
          '<span class="ntitle"><b>' + FA.esc(it.name) + "</b> " + FA.esc(it.symbol) +
          ' <span class="' + FA.pctCls(it.change_pct) + '">' + FA.fmtPct(it.change_pct) + "</span>" +
          ' <span class="muted small">' + vol + "</span></span></div>";
      }).join("") || '<span class="empty">行情源暂不可用</span>';
      $$("#hotList .hot-row").forEach((row) => {
        row.addEventListener("click", () => FA.openPsych(row.getAttribute("data-sym")));
      });
    } catch (e) { /* ignore */ }
  }
  FA.pollHot = pollHot;

  // ---------- 启动轮询 ----------
  FA.startPolling = function () {
    pollQuotes(); pollIntl(); pollEvents(); pollNews(); pollShield(); pollShieldLive(); pollPulse(); pollHot();
    loadDirectory().then(pollPsych);
    clearInterval(quoteTimer);
    quoteTimer = setInterval(pollQuotes, 5000);
    setInterval(pollEvents, 15000);
    setInterval(pollShieldLive, 15000);
    setInterval(pollPulse, 15000);
    setInterval(pollIntl, 30000);
    setInterval(pollPsych, 60000);
    setInterval(pollNews, 300000);
    setInterval(pollShield, 60000);
    setInterval(pollHot, 300000);
  };

  // 自选删除：行右键移除
  document.addEventListener("contextmenu", (e) => {
    const tr = e.target.closest && e.target.closest("#watchBody tr[data-sym]");
    if (!tr) return;
    e.preventDefault();
    const sym = tr.getAttribute("data-sym");
    if (confirm("从自选移除 " + sym + "？")) {
      FA.setWatch(FA.watch().filter((s) => s !== sym));
      pollQuotes(); pollPsych(); fillSymbolSelects();
    }
  });
})();
