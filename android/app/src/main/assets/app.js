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
  /** 这个品种的价格带几位小数：看最近的价（行情 + 分钟线 + 日线）里带小数最多的那个，不只看最新价——它落在整数上的那一会儿位数会少 */
  function priceDec(sym) {
    const q = st.quotes[sym], m = st.min && st.min[sym], c = st.snaps && st.snaps[sym];
    return window.SzdChart ? window.SzdChart.priceDecimals(q || null, m ? m.rows : null, c ? c.daily : null) : 2;
  }
  const DIR = { long: ["多", "up"], short: ["空", "down"], watch: ["观望", "flat"] };
  const dirChip = d => { const x = DIR[d] || DIR.watch; return '<span class="chip ' + x[1] + '">' + x[0] + "</span>"; };
  const errText = e => (e && e.name === "AbortError" ? "请求超时" : e && e.message === "Failed to fetch" ? "网络不通" : e && e.message ? e.message : "未知错误");
  const LS = {
    get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } },
    /** 存不下（多半是日线缓存把 localStorage 占满了）：把日线缓存清掉再试一次——自选、提醒这些小东西不能跟着存不进去 */
    set(k, v) {
      const s = JSON.stringify(v);
      try { localStorage.setItem(k, s); return true; } catch (e) { /* 下面再试一次 */ }
      if (k === "szd.daily") return false;
      try { localStorage.removeItem("szd.daily"); localStorage.setItem(k, s); return true; } catch (e) { return false; }
    },
  };
  const DS_URL = "https://api.deepseek.com/chat/completions";
  const SYM_RE = /^[A-Z]{1,3}\d{0,4}$/;
  const DIR_TXT = { long: "多", short: "空" };
  const CHART_PERIODS = ["timeline", "1", "5", "15", "30", "60", "day", "week", "month"];   // 与 views.js 的 PERIODS 一致

  /** 手机上自己设的纪律（只在本机）：只认大于 0 的数 */
  function normRules(r) { return { daily_loss_max: Number(r && r.daily_loss_max) > 0 ? Number(r.daily_loss_max) : 0 }; }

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
    quotes: {}, qTs: 0, qTry: 0, qErr: "", qFail: false, qMissing: [],   // qTry：上一次真的去拉行情的时刻（拉失败了 qTs 不动，靠它节流）；qFail：上一次拉取失败了（qErr 里也可能是「代码不对」那种拉成功了的消息）；qMissing：接口没返回的代码
    qSeen: LS.get("szd.qts", 0) || 0,   // 上一次拿到行情的时刻，跨启动记着：App 没开着的那段时间，从这儿到现在补查
    stale: null,                        // 行情停更的提示 { head, sub }｜null（每秒算一次；主页面顶上一条、品种页页头一条）
    kFail: null,                        // K 线最近一次拿不到 { ts, why }｜null（拿到了就清掉）：旧的分析、补不成的补查，都靠它说出来
    snaps: {}, snapErr: {}, snapFail: {}, busy: {},   // snaps: sym → { snap, sig, daily, ts }；snapFail: sym → 上次算失败的时刻
    min: {},                               // sym → { rows, ts }
    min2: {},                              // sym → { code, rows, ts }：持仓第二大的那个月份合约的分钟线（日内八状态、15 分钟持仓按「主力 + 它」两个合约算）；只在这份内存里
    daily: LS.get("szd.daily", {}) || {},  // sym → { rows, ts }（落到本地，下次启动先用旧的）
    own: {},                               // sym → { code, rows, ts }：主力合约（连续合约背后那个月份合约）自己的日线，只在这份内存里
    dom: (LS.get("szd.dom", null) || {}).dom || {},   // sym → 主力合约的代码（认不出来是 null）；跨启动记着，休市时半小时后重认
    domTs: (LS.get("szd.dom", null) || {}).ts || 0,
    domQ: {},                               // sym → 认主力合约那一次请求带回的行情（主连 + 各月份合约）；全品种此刻的持仓从这里加。只在这份内存里
    tot: LS.get("szd.tot", {}) || {},       // sym → { ref, rows, ts }：全品种合计的日线（各月份合约按交易日加起来）；ref = 做它的时候日线最后一根的日期
    intl: [], intlTs: 0,
    tab: "market", current: null,
    chart: { period: (LS.get("szd.chart", null) || {}).period || "timeline" },   // 走势图的周期（跨启动记住）；缩放和平移只在这次运行里沿用
    hint: LS.get("szd.hint", 0) !== 1,     // 第一次用的那句提示（点「知道了」后不再出现）
    check: null, checkResult: null,      // 品种页里的开仓自检表单与结果
    checks: LS.get("szd.checks", []) || [],   // 自检记录（只在本机）
    book: normalizeBook(LS.get("szd.pos", null)),   // 手动登记的开/平仓（只在本机）
    closeId: null, note: "", noteTs: 0,
    noteUndo: null,                    // 刚了结、还能撤销的那一笔 { id, latchedBefore }（这条提示还在的 30 秒内）
    editStopId: null,                  // 正在补 / 改止损价的那一笔：表单出现在那一行下面
    editPosId: null,                   // 正在改开仓价 / 手数 / 方向的那一笔（表单同样在那一行下面）
    posDraft: null,                    // 那个表单里打了一半的字 { price, lots, dir }：自动刷新重画时照着填回去
    delPosId: null,                    // 「删除这笔登记」等着的二次确认
    delClosedId: null,                 // 红线页「删除」等着的二次确认
    key: LS.get("szd.key", "") || "",
    keyOk: LS.get("szd.key_ok", false) === true,   // Key 是否实测连通过
    alerts: (LS.get("szd.alerts", []) || []).filter(a => a && typeof a.sym === "string" && a.price > 0),   // 到价提醒 [{id, sym, side: "below"|"above", price, ts}]（只在本机）
    alertForm: { side: "below", price: "", msg: "" },   // 品种页里到价提醒那一行
    alertLog: [], alertAck: {},          // 这次运行里触发的到价提醒、其中点过「知道了」的（不跨启动）
    hitKeys: [],                         // 正在被打到的「止损价到了」「亏到停手线」：横幅一直在，新出现的那一下才震
    alertPin: "",                        // 顶部横幅里被点开的那条提醒（排第一，直到它消失）
    keepOn: LS.get("szd.keepon", true) !== false,   // 交易时段屏幕常亮
    rules: normRules(LS.get("szd.rules", null)),    // 今天最多亏（元），0 = 不设；到了顶部横幅和开仓前自检亮红灯
    stopDay: LS.get("szd.stopday", null) || null,   // 今天合计亏到过停手线：{ day: 交易日, at, total }。到了就一直算到了（当天）
  };
  const chat = { msgs: LS.get("szd.chat", []) || [], ctx: "", busy: false };

  const helpers = () => ({
    st, S, G: window.SzdGuard, esc, cls, fmtPrice, pctTxt, num, yuan, pfxOf, dirChip,
    fmtWan: window.SzdChart ? window.SzdChart.fmtWan : v => String(v === null || v === undefined ? "--" : v),
    symName: sym => { const q = st.quotes[sym]; return (q && q.name) || st.data.prefix_cn[pfxOf(sym)] || sym; },
    verdictOf: sym => { const s = st.redline && st.redline.symbols; return s ? (s[sym] || s[pfxOf(sym) + "0"] || null) : null; },
  });

  /** 核心品种的主连代码：行情页的「市场概览」用它们的涨跌榜，所以每次连行情一起拉 */
  const coreList = () => (st.data && st.data.core_varieties || []).map(p => p + "0");

  /** App 刚回到前台的时刻：头 5 秒不判「行情停更」（第一个请求还没回来，别闪一下） */
  let wakeMs = Date.now();

  /**
   * 这一节到点了却没开盘（节假日——时段表按星期算，不认节假日）现在该不该按休市算：返回那一节的开盘时刻，或者 null。
   * 规矩（上一次的结论 + 这批行情怎么合成）在 sources.notOpenNow；这里只负责把结论存下来当上一次。
   */
  function marketNotOpen(now) {
    if (!st.data) return null;
    const t = now === undefined ? Date.now() : now;
    return st.noOpen = S.notOpenNow(st.noOpen, coreList(), st.data.night_close, st.quotes, st.qTs, t);
  }

  /** 此刻有谁的价格要盯：自选、手里登记的单、到价提醒里，有一个品种正在交易就算。到点没开盘的那一节不算在交易 */
  function watchingActive() {
    if (!st.data || marketNotOpen() !== null) return false;
    const night = st.data.night_close;
    for (const s of st.watch) if (S.domesticSessionActive(pfxOf(s), night)) return true;
    for (const p of st.book.open) if (S.domesticSessionActive(pfxOf(p.sym), night)) return true;
    for (const a of st.alerts) if (S.domesticSessionActive(pfxOf(a.sym), night)) return true;
    return false;
  }

  // ---------------------------------------------------------------- 网络：一律走 /proxy

  async function proxy(url, opt) {
    const o = Object.assign({ method: "GET", headers: {}, body: null, enc: "utf-8", timeout: 15000 }, opt || {});
    const qs = new URLSearchParams({ u: url, m: o.method, enc: o.enc });
    const init = { method: "GET", cache: "no-store" };
    if (o.body !== null) {
      if (window.SzdNative) {
        // 原生外壳拿不到 fetch 的请求体：先让外壳暂存（正文、Authorization 各一份），再凭 bid 取
        // （安卓上 put 是同步的；它返回 Promise 时——比如电脑上模拟外壳——等它落盘再发请求）
        const id = bodyId();
        const put = window.SzdNative.put(id, o.body, (o.headers && o.headers.Authorization) || "");
        if (put && typeof put.then === "function") await put;
        qs.set("bid", id);
      } else {
        // 没有外壳（电脑上的调试服务器）：请求体装在 POST 正文里
        init.method = "POST";
        init.headers = { "Content-Type": "application/json" };
        init.body = JSON.stringify({ u: url, m: o.method, enc: o.enc, payload: JSON.stringify({ headers: o.headers, body: o.body }) });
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

  /** 外壳转发失败时带回的是一句「upstream error: 异常类名」：翻成听得懂的话，类名留在括号里；别的内容原样带回 */
  function upstreamText(t) {
    const s = String(t || "");
    const m = s.match(/^upstream error: (\w+)/);
    if (!m) return s.slice(0, 80);
    const why = { SocketTimeoutException: "等太久没有回应", UnknownHostException: "域名解析不了，像是没联网", ConnectException: "连接被拒绝", SSLHandshakeException: "安全连接没握上手" }[m[1]] || "网络层出错";
    return why + "（" + m[1] + "）";
  }

  async function sinaText(url, enc) {
    const r = await proxy(url, { enc: enc || "gbk" });
    // 状态码不是 200 时把外壳带回的那一句也带上：手机上出问题时看一眼就知道是没联网、超时，还是接口那边的事
    if (r.status !== 200) {
      const e = new Error("行情接口返回 " + r.status + (r.text ? "：" + upstreamText(r.text) : ""));
      e.status = r.status;
      throw e;
    }
    return r.text;
  }

  let klineIdx = 0;   // K 线接口上次通了的那个前缀的序号，下次从它开始试
  /** 日线 / 分钟线：新浪换过地址（2026-12-05），按 sources 里的顺序试，哪个通用哪个。拿不到时记一笔（st.kFail），页面上好说出「这份是旧的」「补查没做成」 */
  async function klineText(path) {
    try {
      const out = await S.tryKline(url => sinaText(url, "utf-8"), path, klineIdx);
      klineIdx = out.idx;
      st.kFail = null;
      return out.text;
    } catch (e) {
      st.kFail = { ts: Date.now(), why: errText(e) };
      throw e;
    }
  }

  let quoteReq = null;   // 正在路上的行情请求。并发的调用方共用它、都等它回来——
  // 不能「看到有请求在发就直接返回」：那样后面的品种会拿着还没到货的空行情往下走，误报「没有实时行情」

  /** 行情要带着谁的：自选 + 核心品种 + 到价提醒、手里登记的单涉及的品种——不然没人盯着它们到没到价 */
  function wantedSyms() {
    const want = st.watch.slice();
    for (const s of coreList()) if (!want.includes(s)) want.push(s);
    for (const s of st.alerts.map(a => a.sym).concat(st.book.open.map(p => p.sym))) if (!want.includes(s)) want.push(s);
    return want;
  }

  function refreshQuotes(force) {
    if (quoteReq) return quoteReq;
    const want = wantedSyms();
    if (!want.length) return Promise.resolve();
    // 4 秒内刚拿到过行情就不重复拉；从没拿到过（启动时断网）按上一次尝试的时间节流，免得空转
    if (!force && Date.now() - (st.qTs || st.qTry) < 4000) return Promise.resolve();
    st.qTry = Date.now();
    quoteReq = (async () => {
      try {
        const q = S.parseHq(await sinaText(S.HQ_URL + want.map(s => "nf_" + s).join(",")));
        if (!Object.keys(q).length) throw new Error("接口没有返回数据");
        // 这次运行里拿到过行情，上一次拿到的时刻就是 st.qTs；刚启动时是上次运行最后拿到的那个时刻
        const seenBefore = st.qTs || st.qSeen;
        st.quotes = Object.assign({}, q);
        st.qTs = Date.now();
        st.qSeen = st.qTs;
        LS.set("szd.qts", st.qTs);
        // 「代码可能不对」只针对自选：核心品种里个别没有行情的不算用户的错
        const missing = st.watch.filter(s => !q[s]);
        st.qMissing = missing;
        st.qErr = missing.length ? missing.join("、") + " 没有行情（代码可能不对）" : "";
        st.qFail = false;
        checkAlerts();
        // 两次拿到行情之间隔得太久（切到后台、断网、App 没开着）：拿分钟线补查这段时间到没到过线
        if (seenBefore && st.qTs - seenBefore >= GAP_MS) afterGap(seenBefore, st.qTs);
      } catch (e) {
        st.qErr = "行情获取失败：" + errText(e);
        st.qFail = true;
      } finally {
        quoteReq = null;
      }
    })();
    return quoteReq;
  }

  /**
   * 这个品种此刻的盘面状态（sources.sessionState，看它自己的交易时段）："live" 在交易，"closing" 刚收市 5 分钟内，null 休市。
   * 下面各处「缓存多久过期、快照多久重算、失败了多久再试」都按它来（规矩本身写在 sources.cacheStale / retryWait 里，能在 node 里测）。
   * 原来看的是「大盘有没有开盘」：螺纹 23:00 收市后到 02:30 之间，只因为原油还在交易，页面开着就一直按交易中的节奏白算。
   * 到点却没开盘的那一节（节假日）也按休市算，见 marketNotOpen。
   */
  function sessionOf(sym, now) {
    const t = now === undefined ? Date.now() : now;
    const s = st.data ? S.sessionState(pfxOf(sym), st.data.night_close, t) : null;
    return s !== null && marketNotOpen(t) !== null ? null : s;     // 到点没开盘的那一节（节假日）按休市算
  }

  /** 行情里最后一笔成交的时刻。休市之后它就停在收盘那一刻——比它还早的缓存，就是收市之前做的 */
  function lastTradeMs(sym) {
    const q = st.quotes[sym];
    return q && q.date && q.time ? S.barLabelMs(q.date + " " + q.time) : null;
  }

  /** 今天的日盘收了、日线里却还没有今天这一根——这时候日线不算新鲜（怎么判、为什么不会误判，写在 sources.dayBarDue） */
  function dayBarDue(sym, state) {
    return S.dayBarDue(pfxOf(sym), state, st.quotes[sym], st.daily[sym] && st.daily[sym].rows);
  }

  async function getDaily(sym, force) {
    const now = Date.now(), state = sessionOf(sym, now);
    const mem = st.daily[sym];
    if (mem && mem.rows && mem.rows.length && !force && !S.cacheStale("daily", state, mem.ts, lastTradeMs(sym), now, dayBarDue(sym, state))) return mem.rows;
    try {
      // 已经见过的一根不再丢：收盘后「今天这一根」出来的时候新浪各节点不是同时更新的，这一次拿到的可能比上一次还短（sources.mergeDaily）
      const rows = S.mergeDaily(S.parseDaily(await klineText(S.DAY_PATH + sym + "&type=2021_04_12")), mem && mem.rows);
      if (!rows || rows.length < 30) throw new Error("日线为空");
      // 引擎最多用最近 120 根；留到 1000 根（约四年）是为了周K / 月线画得开
      st.daily[sym] = { ts: now, rows: rows.slice(-1000) };
      // 只把自选品种的缓存落到本地：看过一眼就移出自选的品种，别让它一直占着 localStorage
      const keep = {};
      for (const s of st.watch) if (st.daily[s]) keep[s] = st.daily[s];
      LS.set("szd.daily", keep);
      return st.daily[sym].rows;
    } catch (e) {
      if (mem && mem.rows && mem.rows.length) return mem.rows;  // 新的拿不到就先用旧的
      throw new Error("日线获取失败：" + errText(e));
    }
  }

  const DOM_TTL = 30 * 60000;     // 休市时认出来的主力合约保质期：换月一晚只发生一次
  const DOM_TTL_LIVE = 2 * 60000; // 有品种在交易时 2 分钟换一批：全品种此刻的持仓、成交也从这批行情里加（getTotals），和后台补算的节奏一样
  const DOM_RETRY = 60 * 1000;    // 认失败之后隔多久再试
  let domReq = null;              // 正在路上的那一个（并发的调用方共用）
  let domFailTs = 0;

  /**
   * 认主力合约：每个品种的连续合约此刻跟的是哪个月份合约（sources.pickDominant）。自选、核心品种的一次认完——
   * 每 8 个品种一个行情请求（主连 + 往后 12 个月的月份合约，一个请求 100 来个代码），各批顺序发。
   * 认不出来的记成 null，保质期内不再试；请求失败按上一次认出来的算，一分钟后重试。结论落到本地，下次启动半小时内不用重认。
   * 这批行情一并留给 getTotals（st.domQ）：全品种此刻的持仓就是各月份合约行情里的持仓加起来，所以盘面在动的时候 2 分钟换一批
   */
  function refreshDominants(force) {
    const now = Date.now();
    const ttl = wantedSyms().some(s => sessionOf(s, now) !== null) ? DOM_TTL_LIVE : DOM_TTL;
    const expired = force || now - st.domTs >= ttl;      // 过期了全部重认：换月那一晚认出来的合约会变
    // 认出来的结论跨启动记着（szd.dom），可那批行情只在这份内存里（st.domQ）：刚启动时结论还没过期，也得把行情再拉一批，
    // 不然全品种此刻的持仓没处加（2026-12-15 在内置浏览器里刷新页面，「今日持仓」写着「此刻的合计没拿到」）
    const todo = wantedSyms().filter(s => expired || st.dom[s] === undefined || !st.domQ[s]);
    if (!todo.length) return Promise.resolve();          // 认的新结论到了才覆盖旧的：请求失败的时候沿用上一次认出来的
    if (domFailTs && now - domFailTs < DOM_RETRY) return Promise.resolve();
    if (domReq) return domReq;
    const months = S.candidateMonths(now), groups = [];
    todo.forEach((s, i) => { if (i % 8 === 0) groups.push([]); groups[groups.length - 1].push(s); });
    domReq = (async () => {
      try {
        for (const g of groups) {
          const codes = [];
          for (const s of g) { codes.push(s); for (const mo of months) codes.push(pfxOf(s) + mo); }
          const q = S.parseHq(await sinaText(S.HQ_URL + codes.map(c => "nf_" + c).join(",")));
          for (const s of g) { st.dom[s] = S.pickDominant(q, s, months); st.domQ[s] = q; }
        }
        st.domTs = now;
        LS.set("szd.dom", { ts: st.domTs, dom: st.dom });
      } catch (e) {
        domFailTs = Date.now();
      } finally {
        domReq = null;
      }
    })();
    return domReq;
  }

  /**
   * 主力合约（连续合约背后那个月份合约）自己的日线，返回 { code, rows }；认不出主力合约、日线拿不到都返回 null，
   * 引擎照旧按主连算。为什么要它：主连的日线在每次换月处接着两个合约的价差，价格的读数按合约自己的走势才算得对（engine.analyze）。
   * 保鲜规矩和日线一样（sources.cacheStale）；认出来的主力合约换了就重取，不拿老合约的日线当新合约的用
   */
  async function getOwnDaily(sym, force) {
    try {
      await refreshDominants(force);
      const code = st.dom[sym];
      if (!code) return null;
      const now = Date.now(), state = sessionOf(sym, now), mem = st.own[sym], cont = st.daily[sym] && st.daily[sym].rows;
      // 它的日线比主连的还短一截（收盘后「今天这一根」出来的时候来回摇摆：主连那根是接回来的，它的还没拿到）→ 不算新鲜，再取一次
      const lagging = !!(mem && mem.rows && mem.rows.length && cont && cont.length && mem.rows[mem.rows.length - 1].date < cont[cont.length - 1].date);
      const fresh = mem && mem.code === code && mem.rows && mem.rows.length && !lagging
        && !S.cacheStale("daily", state, mem.ts, lastTradeMs(sym), now, dayBarDue(sym, state));
      if (!force && fresh) return mem;
      try {
        const all = S.parseDaily(await klineText(S.DAY_PATH + code + "&type=2021_04_12"));
        if (!all || all.length < 25) throw new Error("日线为空");
        // 已经见过的一根不再丢（sources.mergeDaily），只接着同一个合约的；引擎最多用最近 120 根，留 150 根
        st.own[sym] = { ts: now, code: code, rows: S.mergeDaily(all, mem.code === code ? mem.rows : null).slice(-150) };
        return st.own[sym];
      } catch (e) {
        if (mem && mem.code === code && mem.rows && mem.rows.length) return mem;   // 新的拿不到就先用旧的
        return null;
      }
    } catch (e) {
      return null;
    }
  }

  /** 某个月份合约的日线原文：断了一下就再取一次。17 个合约里只要有一个没取到，整份合计就做不成、这一节掉回主连的口径
   *  （2026-12-21 收盘后在内置浏览器里开着页面，新浪掐断过一次连接，甲醇就写上了「没凑齐」） */
  async function monthText(code) {
    try {
      return await klineText(S.DAY_PATH + code + "&type=2021_04_12");
    } catch (e) {
      return klineText(S.DAY_PATH + code + "&type=2021_04_12");
    }
  }

  /**
   * 全品种合计的日线：这个品种所有月份合约（当月往前 4 个月到往后 12 个月，sources.totalMonths）的日线按交易日加起来。
   * 17 个合约各取一次日线（新浪的接口带压缩，一个合约网上传 2~6 KB），3 个一批顺序发。哪个合约没取到就算做不成（少一个月份，加起来就少一截，
   * 不拿缺着的数当合计用）；接口答了话、只是这个月份没有线（没上市）的，跳过。
   * 做不成返回 null：①加起来不到 61 个交易日；②最后一根不是 ref；③还有在交易的合约日线没有 ref 那一根——
   * 收盘后各月份合约的日线不是同时出的（「今天这一根」出来的时候还来回摇摆，见 sources.mergeDaily），主力合约自己的先看，
   * 别的合约最后一起看（sources.totalsIncomplete）：少一个月份，加起来就少一截；持仓不到全品种 1% 的小合约不算（它多半就是今天没成交，
   * 持仓沿用上一根，见 sources.totalRows）。有合约没取到（抛出去，getTotals 接住）也一样。都等下一次重算再试
   */
  async function buildTotals(sym, ref, daily) {
    const pfx = pfxOf(sym), months = S.totalMonths(Date.now()), parts = [];
    for (let i = 0; i < months.length; i += 3) {
      // 接口答的是「(null)」= 这个月份没有线（没上市），跳过；答了别的看不懂的、没答上话的，都算没取到
      const got = await Promise.all(months.slice(i, i + 3).map(mo => monthText(pfx + mo).then(text => {
        const rows = String(text).indexOf("(null)") >= 0 ? null : S.parseDaily(text);
        if (!rows && String(text).indexOf("(null)") < 0) throw new Error("月份合约 " + pfx + mo + " 的日线看不懂");
        return { mo: mo, rows: rows };
      })));
      for (const x of got) if (x.rows) parts.push(x);
      const domPart = got.find(x => x.rows && pfx + x.mo === st.dom[sym]);
      if (domPart && String(domPart.rows[domPart.rows.length - 1].date).slice(0, 10) !== ref) return null;
    }
    // 哪个合约哪一天没有线就当它没成交：持仓沿用上一根的、成交是 0；还在交易的合约按认主力合约那批行情判
    const rows = S.totalRows(parts, st.domQ[sym], pfx, ref);
    if (rows.length < 61 || rows[rows.length - 1].date !== ref) return null;
    // ref 的前一个交易日：连续合约日线里 ref 那一根的前一根
    const i = daily.findIndex(r => String(r.date).slice(0, 10) === ref);
    if (S.totalsIncomplete(parts, pfx, ref, i > 0 ? String(daily[i - 1].date).slice(0, 10) : null, st.domQ[sym])) return null;
    st.tot[sym] = { ts: Date.now(), ref: ref, rows: rows };
    // 只把自选品种的落到本地（和日线一样）：看过一眼就移出自选的品种，别让它一直占着 localStorage
    const keep = {};
    for (const s of st.watch) if (st.tot[s]) keep[s] = st.tot[s];
    LS.set("szd.tot", keep);
    return st.tot[sym];
  }

  /**
   * 全品种合计（给引擎的 tot）：rows = 各月份合约按交易日加起来的持仓、成交（每个交易日一行），position / volume = 此刻各月份合约的
   * 持仓、成交加起来（认主力合约那批行情里的，sources.sumMonths）。为什么：主连的持仓只是背后那一个合约的，换月过来那天凭空多一截，
   * 「持仓分位」换月后天天是 100（psychology.analyze 的 tot）。
   * rows 只在日线出了新的一根的时候重做（ref 变了）；平时一直新鲜。今天盘中的合计要看认主力合约那批行情在不在，不在就不给
   * （今天这一根不接）。哪儿都没成返回 null，引擎照旧按主连算。永远不抛
   */
  async function getTotals(sym, force, dailyReq) {
    try {
      const daily = await (dailyReq || getDaily(sym, force));
      if (!daily || !daily.length) return null;
      const ref = String(daily[daily.length - 1].date).slice(0, 10);
      await refreshDominants(force);
      const mem = st.tot[sym];
      // 已经做过的直接用；要做新的得有认主力合约那批行情——合计的最后一根加全了没有，要拿它对各月份合约还在不在交易
      const fresh = !!(mem && mem.ref === ref && mem.rows && mem.rows.length >= 61);
      let built = null, threw = false;
      if (fresh) built = mem;
      else if (st.domQ[sym]) {
        try { built = await buildTotals(sym, ref, daily); } catch (e) { threw = true; }   // 有合约没取到
      }
      let holdRef = null;
      if (!built && mem && mem.rows && mem.rows.length >= 61 && mem.ref < ref) {
        // 日线出了新的一根、各月份合约的还没到齐：当它还没出来——合计接着用上一版，ensureSnap 把日线截到那一根（sources.holdDaily）。
        // 不然这一节掉回主连的口径，等齐了再跳回来
        built = mem;
        holdRef = mem.ref;
      }
      if (!built) return null;
      const live = st.domQ[sym] ? S.sumMonths(st.domQ[sym], pfxOf(sym), S.candidateMonths(Date.now()), built.ref) : null;
      return { rows: built.rows, position: live ? live.position : null, volume: live ? live.volume : null, next_share: live ? live.share : null,
        next_code: live ? live.second : null, hold_ref: holdRef, retry: threw || !!holdRef };
    } catch (e) {
      return null;
    }
  }

  async function getMinute(sym, force) {
    const now = Date.now();
    const m = st.min[sym];
    if (!force && m && !S.cacheStale("minute", sessionOf(sym, now), m.ts, lastTradeMs(sym), now)) return m.rows;
    // 不在交易时段里的 bar 剔掉再缓存（sources.dropOffSession 里有来龙去脉）：不剔的话周末的日内读数会被那根错标的线带偏
    const rows = S.dropOffSession(S.parseMinute(await klineText(S.MIN_PATH + sym + "&type=1")), pfxOf(sym), st.data.night_close);
    if (!rows) throw new Error("分钟线解析失败");
    st.min[sym] = { ts: now, rows: rows };
    return rows;
  }

  const SECOND_MIN_SHARE = 0.15;     // 持仓第二大的月份合约，持仓不到主力的这么多就不看它：只看主力合约自己的也差不了多少（2026-12-17 回放：15%~35% 的品种 4% 的时刻八状态不一样，不到 15% 的没数）

  /**
   * 持仓第二大的那个月份合约的分钟线（engine.analyze 的 minute2）：日内的八状态、15 分钟持仓按「主力 + 它」两个合约算——
   * 换月的时候主力往次主力移仓，只看主力自己的 15 分钟持仓会把移仓读成「减仓」（2026-12-17 拿 48 个品种最近 8 节逐分钟数过：换月里的品种
   * 25%~38% 的时刻方向和两个合约一起算的不一样，离换月远的不到 4%）。
   * tot = getTotals 给的（next_code 是谁、next_share 有多大）；不到 SECOND_MIN_SHARE 不取，省一份分钟线。保鲜规矩和分钟线一样，换了合约就重取。
   * 拿不到返回 null，引擎照旧只看主力合约自己的；永远不抛
   */
  async function getMinute2(sym, tot, force) {
    const code = tot && tot.next_code;
    if (!code || !(tot.next_share >= SECOND_MIN_SHARE)) return null;
    try {
      const now = Date.now(), state = sessionOf(sym, now), m = st.min2[sym];
      if (!force && m && m.code === code && m.rows && !S.cacheStale("minute", state, m.ts, lastTradeMs(sym), now)) return m.rows;
      const rows = S.parseMinute(await klineText(S.MIN_PATH + code + "&type=1"));
      if (!rows) throw new Error("分钟线解析失败");
      st.min2[sym] = { ts: now, code: code, rows: rows };
      return rows;
    } catch (e) {
      return null;
    }
  }

  let intlReq = null;   // 正在路上的外盘请求。启动、后台补算都是几个品种同时算，主循环也要——并发的共用这一个，别各拉一遍（2026-12-07 实测启动时同一个请求发了 3 次）
  function getIntl() {
    if (st.intl.length && Date.now() - st.intlTs < 30000) return Promise.resolve(st.intl);
    if (intlReq) return intlReq;
    intlReq = (async () => {
      try {
        st.intl = S.parseIntl(await sinaText(S.HQ_URL + S.INTL_LIST), st.data.intl_defs);
        st.intlTs = Date.now();
      } catch (e) { /* 外盘拿不到不影响主流程 */ }
      finally { intlReq = null; }
      return st.intl;
    })();
    return intlReq;
  }

  const HOLD_RETRY_MS = 5 * 60000;    // 合计接着用上一版、或者这次没取成的那几种快照隔多久再试一次（和电脑版收市后 5 分钟一个节奏）

  /** 一份快照是不是该重做了。合计接着用上一版 / 这次没取成的（retryAt）到点就重做——不设这一条，收市后它按「盘面不变了」的半小时才算过期 */
  function snapStale(kind, sym, c, state, now) {
    if (c && c.retryAt && now >= c.retryAt) return true;
    return S.cacheStale(kind, state, c && c.ts, lastTradeMs(sym), now, dayBarDue(sym, state));
  }

  /** 某品种的完整快照 + 信号（过期才重算；并发请求合并） */
  function ensureSnap(sym, force) {
    const c = st.snaps[sym], now = Date.now(), state = sessionOf(sym, now);
    if (c && !force && !snapStale("snap", sym, c, state, now)) return Promise.resolve(c);
    if (st.busy[sym]) return st.busy[sym];
    st.busy[sym] = (async () => {
      await refreshQuotes();
      const quote = st.quotes[sym];
      if (!quote) throw new Error("没有实时行情，先检查网络或品种代码");
      const dailyReq = getDaily(sym, force);          // 日线只拉一次：快照和全品种合计（看它最后一根的日期）共用
      const results = await Promise.all([dailyReq, getMinute(sym), getIntl(), getOwnDaily(sym, force), getTotals(sym, force, dailyReq)]);
      const name = quote.name || st.data.prefix_cn[pfxOf(sym)] || sym;
      // 今天这一根出来了、各月份合约的还没到齐：日线（和主力合约自己的）只取到上一版合计的最后一根，行情照成今天这一根接在后面
      //（sources.holdDaily）。截下来的那份给引擎和日 K 图；缓存的日线不动，所以各月份合约到齐之前它一直算「今天这一根还没出来」。
      // 藏不了的（这一节还在交易、行情是夜盘的——它属于下一个交易日）：合计也不给，照旧按主连算——上一版的合计配带着今天这一根的日线，
      //是两个口径拼在一起
      let daily = results[0], ownRows = results[3] ? results[3].rows : null, tot = results[4];
      const held = S.holdDaily(pfxOf(sym), state, quote, daily, ownRows, tot && tot.hold_ref,
        quote.date && quote.time ? E.tradingDayOf(String(quote.date) + " " + String(quote.time)) : null);
      if (held) { daily = held.daily; ownRows = held.own; } else if (tot && tot.hold_ref) tot = null;
      const snap = E.analyze(sym, name, quote, daily, results[1], ownRows, tot, await getMinute2(sym, tot, force));
      snap.contract = results[3] ? results[3].code : null;   // 价格读数按它的日线算（snap.price_own 说明用上了没有）
      snap.intl_anchor = results[2];
      const sig = E.signalFromSnapshot(sym, snap, st.redline && st.redline.symbols);
      st.snaps[sym] = { snap: snap, sig: sig, daily: daily, ts: Date.now(), held: !!held,
        retryAt: results[4] && results[4].retry ? Date.now() + HOLD_RETRY_MS : 0 };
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

  /**
   * 算失败的品种隔多久再试。从没算出来过的（刚启动、网络慢）等短一点，别让页面一直停在「分析中」；
   * 以前算出来过的等长一点——页面上还留着上一次的结果。
   */
  function failWait(sym) {
    return S.retryWait(sessionOf(sym), !!st.snaps[sym]);
  }

  /** 把一次失败记下来：页面显示原因，并且隔一会儿再去试。不记的话 ensureStale 会立刻重试 → 失败 → 重绘 → 再重试，整条链不让出主线程，页面直接卡死 */
  function noteFail(sym, e) {
    st.snapErr[sym] = "算不出来：" + errText(e);
    st.snapFail[sym] = Date.now();
  }

  const queued = {};   // 已经排进某一批后台补算的品种（renderTab 每次都会调 ensureStale，别让同一个品种被起跑两次）

  /** 自选里快照过期的，后台补算一遍再刷新当前页（盘面在动、刚收市时 2 分钟，休市后半小时；收市之前算的、今天的日线 bar 还没出来的也算过期）。刚失败的先放着，到点再试 */
  function ensureStale() {
    const now = Date.now();
    const stale = st.watch.filter(s => {
      const state = sessionOf(s, now);
      return !st.busy[s] && !queued[s] && !(st.snapFail[s] && now - st.snapFail[s] < failWait(s)) &&
        snapStale("snapBg", s, st.snaps[s], state, now);
    });
    if (!stale.length) return;
    for (const s of stale) queued[s] = true;
    inBatches(stale, 3, s => ensureSnap(s).catch(e => { noteFail(s, e); return null; }))
      .then(() => { if (st.data) { renderTab(); if (st.current) renderSheet(); } })
      .then(() => { for (const s of stale) delete queued[s]; });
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
      const msg = data && data.error && data.error.message ? data.error.message : upstreamText(r.text);
      const hint = r.status === 401 ? "API Key 无效" : r.status === 402 ? "DeepSeek 余额不足"
        : r.status === 429 ? "请求太频繁，稍后再试" : (r.status === 502 || r.status === 504) ? "连不上 DeepSeek（检查手机网络）" : "";
      throw new Error(hint ? hint + "（HTTP " + r.status + (msg ? "：" + msg : "") + "）" : "DeepSeek 返回 HTTP " + r.status + "：" + msg);
    }
    const c = data && data.choices && data.choices[0];
    const txt = c && c.message && c.message.content;
    if (!txt) throw new Error("DeepSeek 返回了空内容");
    return txt;
  }

  /** 手动登记的单：手里还拿着的 + 今天了结的。给教练当事实（写明了可能不全），别让它凭空猜用户的持仓 */
  function bookContext() {
    const G = window.SzdGuard;
    if (!G) return "";
    const now = Date.now(), h = helpers(), day = G.tradingDay(now);
    const open = st.book.open, done = st.book.closed.filter(c => G.tradingDay(c.closeTs) === day);
    if (!open.length && !done.length) return "";
    const txt = p => h.symName(p.sym) + (p.dir === "long" ? " 多 " : " 空 ") + (p.lots || 1) + " 手 @" + p.price + (p.stop > 0 ? "，止损 " + p.stop : "，没写止损");
    let s = "\n\n【用户在手机上手动登记的单（可能不全，没登记的不等于没有）】";
    if (open.length) s += "\n手里还拿着：" + open.map(p => txt(p) + "，已拿 " + Math.max(0, Math.round((now - p.ts) / 60000)) + " 分钟").join("；");
    if (done.length) s += "\n今天了结：" + done.map(c => txt(c) + "，" + c.closePrice + " 离场，" +
      (c.yuan === null || c.yuan === undefined ? "算不出金额" : E.fmtYuan(c.yuan)) + "，拿了 " + Math.max(0, Math.round((c.closeTs - c.ts) / 60000)) + " 分钟").join("；");
    return s;
  }

  function sysPrompt() {
    let s = st.data.system_prompt;
    if (st.redline) {
      if (st.redline.profile_context) s += "\n\n" + st.redline.profile_context;
      if (st.redline.flaw_context) s += "\n\n" + st.redline.flaw_context;
    }
    s += "\n\n【运行环境】现在是手机独立版：读不到期货通里的真实持仓、当日盈亏、席位与库存数据；" +
      "只有在手机上手动登记过的单才看得到（可能不全，没登记的不等于没有）。选择「带上快照」时才附带品种快照。" +
      "看不到的数据不要假装看到。手机屏幕小：回答控制在 300 字内，先给结论。" + bookContext();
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
    const el = $("#session");
    // 按钟点该在交易、可这一节一直没新成交（节假日）：只说看到的事实——不说「今天是节假日」，万一真是交易日那就是行情没跟上
    const noOpen = marketNotOpen();
    if (noOpen !== null) {
      const mins = Math.floor((Date.now() - noOpen) / 60000);
      el.className = "pill closed";
      el.textContent = "没见新成交 · 开盘后 " + (mins >= 60 ? Math.floor(mins / 60) + " 小时" + (mins % 60 ? " " + (mins % 60) + " 分" : "") : mins + " 分钟");
      return;
    }
    el.className = "pill " + s.state;
    el.textContent = S.sessionPill(s);   // 两小时以内倒计时，再远只说几点开（「40:42:26 后…」看不懂，还被截断）
  }

  /** 算停手线要用的：乘数、行情（手里单子的浮动按最新价算）、今天到没到过线的锁 */
  function lossOpt() {
    return { multOf: sym => (st.data && st.data.multiplier[pfxOf(sym)]) || null, quotes: st.quotes, stopDay: st.stopDay };
  }

  /**
   * 今天合计（了结 + 手里的浮动）亏到停手线：上锁，这个交易日内一直算到了。
   * 浮动会在上下两边来回穿线，不上锁的话红灯会一闪一闪、每穿一次震一次；到过线就是到过线。
   */
  function latchStop(ls) {
    if (!ls || !ls.over || (st.stopDay && st.stopDay.day === ls.day)) return;
    st.stopDay = { day: ls.day, at: Date.now(), total: ls.total };
    LS.set("szd.stopday", st.stopDay);
  }

  /**
   * 行情停更的提示条：盯着的品种正在交易、却太久没拿到新行情。它自己一条，不走下面的横幅——
   * 横幅一次只展开一条，拿久了、停手线那些一直在的提醒会把「网断了」盖住，价格冻在屏幕上都没人知道。
   * 主页面顶上一条（#stale），品种页页头里一条（品种页盖着主页面）。每次只改文字。
   */
  function renderStale() {
    const G = window.SzdGuard;
    const raw = st.data && G ? G.quoteStale({ qTs: st.qTs, failing: st.qFail, pollMs: pollDelay(), watching: watchingActive(), wakeMs: wakeMs }) : null;
    st.stale = raw ? G.staleText(raw, st.qTs, raw.failing ? st.qErr.replace(/^行情获取失败：/, "") : "") : null;
    const html = st.stale && st.V ? st.V.staleHtml(st.stale) : "";
    for (const el of [$("#stale"), $("#sheet").querySelector('[data-f="sheetstale"]')]) {
      if (!el) continue;
      el.hidden = !st.stale;
      if (st.stale && el.innerHTML !== html) el.innerHTML = html;
    }
  }

  /** 这个品种手里这份分析是不是旧的（判定在 guard.staleAnalysis）：正在交易、好几分钟没重算、K 线这会儿拿不到 */
  function analysisIsOld(sym) {
    const G = window.SzdGuard, c = st.snaps[sym];
    return !!(G && st.data && c && G.staleAnalysis({
      snapTs: c.ts, kFailTs: st.kFail ? st.kFail.ts : 0,
      active: sessionOf(sym) === "live",
    }));
  }

  /**
   * 「K 线没更新」的提示条：价格照常在动，K 线却拿不到，卡片上的资金方向、品种页的分析是好几分钟前的——
   * 不说的话，旧的和新的长得一模一样。和「行情停更」同一种摆法（主页面顶上一条、品种页页头一条），每次只改文字。
   * 行情自己都停更时那条已经说了「屏幕上的价格是旧的」，这条不重复；算都没算出来的品种卡片上写着原因，也不在这里提。
   */
  function renderKStale() {
    const G = window.SzdGuard;
    let txt = null;
    if (G && st.data && st.kFail && !st.stale) {
      const cur = st.current && !$("#sheet").hidden ? st.current : null;
      const old = Array.from(new Set(st.watch.concat(cur ? [cur] : []))).filter(analysisIsOld);
      if (old.length) {
        const first = old.reduce((a, s) => (st.snaps[s].ts < st.snaps[a].ts ? s : a), old[0]);
        txt = G.staleKText({ names: old.map(helpers().symName), oldestTs: st.snaps[first].ts, why: st.kFail.why,
          name: cur && old.includes(cur) ? helpers().symName(cur) : "", snapTs: cur ? st.snaps[cur].ts : 0 });
      }
    }
    const html = txt && st.V ? st.V.staleHtml(txt) : "";
    for (const el of [$("#kstale"), $("#sheet").querySelector('[data-f="sheetkstale"]')]) {
      if (!el) continue;
      el.hidden = !txt;
      if (txt && el.innerHTML !== html) el.innerHTML = html;
    }
  }

  function renderAlert() {
    const el = $("#alert");
    const now = Date.now();
    const d = S.bjDate(now);
    const mins = d.getHours() * 60 + d.getMinutes();
    const hours = (st.redline && st.redline.bad_hours) || [];
    const G = window.SzdGuard;
    // 行情拉不到（断网）：有品种正在交易时归上面的「行情停更」提示条管，这里不重复；休市时写在这里——
    // 有别的提醒也照样带着，别让「拿久了」「停手线」把它盖住。请求成功了、只是个别代码没返回行情的（代码可能不对）不受这个影响，一直写在这里
    const qErrTxt = st.qErr && (!watchingActive() || !st.qFail)
      ? st.qErr + (st.qFail && Object.keys(st.quotes).length ? "（下面显示的是上一次拿到的行情）" : "") : "";
    // 把行情和乘数一起传进去才会判「止损价到了」和浮动；手机上设的停手线、今天到没到过线也一起传
    const posAlerts = G ? (latchStop(G.lossState(st.book, st.rules, now, lossOpt())),
      G.positionAlerts(st.book, st.redline, now, Object.assign({ nameOf: helpers().symName, rules: st.rules }, lossOpt()))) : [];
    // 止损价 / 停手线新被打到：震一下 + 最上面飘一条。横幅之后一直在，不重复震；价格回到止损另一侧、再被打到时会再震
    let fresh = false;
    for (const x of posAlerts) {
      if (x.kind !== "stop" && x.kind !== "loss") continue;
      if (st.hitKeys.includes(x.kind + ":" + (x.id || ""))) continue;
      fresh = true;
      toast("<b>" + esc(x.text) + "</b>　" + (x.kind === "stop" ? "到线离场要你自己动手" : "今天不再开新仓"), x.sym);
    }
    if (fresh) buzz([120, 80, 120, 80, 240]);
    st.hitKeys = posAlerts.filter(x => x.kind === "stop" || x.kind === "loss").map(x => x.kind + ":" + (x.id || ""));
    // 按优先级把此刻的提醒排成一列：正在冒的风险（止损、拿太久、叠满）→ 到价提醒（触发了就一直在，点「知道了」才走，所以得排得靠前、
    // 不能被一直在的提醒压在后面）→ 停手线、开到上限 → 失血钟点。
    // 第一条连着说明展开，其余几条的标题并列在下面（都能点开）——不然拿久的单、整点提醒会把「亏到停手线」一直盖住
    const list = [];
    const posItem = x => ({ id: "pos:" + x.kind + ":" + (x.id || ""), kind: x.kind, text: x.text, detail: x.detail, sym: x.sym });
    for (const x of posAlerts) if (x.kind !== "over" && x.kind !== "loss") list.push(posItem(x));
    // 这次运行里触发的到价提醒、补查出来的「到过线」「到过价」、还有补查没做成的（都还没点「知道了」的）：每条各自一项，各自有自己的「知道了」
    for (const a of st.alertLog.filter(x => !st.alertAck[x.key])) {
      const sym = a.sym || (a.syms && a.syms[0]) || "";
      const name = helpers().symName(sym), last = st.quotes[sym] && st.quotes[sym].last;
      const t = a.miss && G ? G.gapMissText(a, { nameOf: helpers().symName, from: a.from, to: a.to })
        : a.gap && G ? G.gapText(a, { nameOf: helpers().symName, last: last, from: a.from, to: a.to })
        : { text: "⏰ " + name + (a.side === "below" ? " 跌到 " : " 涨到 ") + a.price + "：现价 " + a.last,
            short: name + (a.side === "below" ? "跌到 " : "涨到 ") + a.price, detail: "到价提醒" };
      list.push(Object.assign({ kind: "fired", id: "fired:" + a.key, sym: sym, key: a.key }, t));
    }
    for (const x of posAlerts) if (x.kind === "loss" || x.kind === "over") list.push(posItem(x));
    // 失血钟点：整点，以及开盘前 15 分钟先打招呼（冲动往往在钟点到来之前就开始了）
    const bad = hours.find(x => x.hour === d.getHours());
    if (bad) list.push({ kind: "hour", id: "hour:" + bad.hour, text: "现在是 " + bad.hour + " 点这个钟头",
      detail: "你历史里统计上最亏的时段：" + bad.n + " 笔开仓，合计 " + yuan(bad.total_yuan) + "。能不开就不开。" });
    const soon = hours.map(x => ({ x, left: x.hour * 60 - mins })).filter(o => o.left > 0 && o.left <= 15).sort((a, b) => a.left - b.left)[0];
    if (soon && !bad) list.push({ kind: "soon", id: "soon:" + soon.x.hour, text: "再过 " + soon.left + " 分钟到 " + soon.x.hour + ":00",
      detail: "那是你历史里统计上最亏的钟点（" + soon.x.n + " 笔开仓，合计 " + yuan(soon.x.total_yuan) + "）。开盘前后这一小时，能不做就不做。" });
    if (!list.length) {
      if (qErrTxt) {
        el.hidden = false;
        el.className = "alert warn";
        el.textContent = qErrTxt;
      } else {
        el.hidden = true;
      }
      return;
    }
    // 点开过的那条排第一；它不在列表里了（比如单子平掉了）就解除
    const at = list.findIndex(x => x.id === st.alertPin);
    if (at > 0) list.unshift(list.splice(at, 1)[0]);
    else if (at < 0) st.alertPin = "";
    const a = list[0];
    let html = "<b>" + esc(a.text) + "</b>——" + esc(a.detail);
    if (a.kind === "stop" || a.kind === "fired") html += ' <button class="smallbtn" data-open="' + esc(a.sym) + '">看盘</button>';
    if (a.kind === "fired") html += ' <button class="smallbtn" data-ack="' + esc(a.key) + '">知道了</button>';
    const rest = list.slice(1, 4);
    if (rest.length) {
      html += '<br><span class="small">另有：' + rest.map(x => '<button class="linkbtn" data-pin="' + esc(x.id) + '">' + esc(x.short || x.text) + "</button>").join(" · ") +
        (list.length > 4 ? " 等 " + (list.length - 1) + " 条" : "") + "</span>";
    }
    // 休市时行情拿不到：横幅里有别的提醒也带着这一句
    if (qErrTxt) html += '<br><span class="small">' + esc(qErrTxt) + "</span>";
    el.hidden = false;
    el.className = "alert red";
    el.innerHTML = html;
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
      const mv = $("#movers");
      if (mv) mv._html = st.V.movers();
      el.querySelectorAll(".qcard").forEach(markCard);
    } else {
      for (const s of st.watch) patchCard(el.querySelector('.qcard[data-sym="' + s + '"]'), s);
      setText(el.querySelector('[data-f="status"]'), st.V.marketStatus());
      // 市场概览的排序每次都在变：手指按着的时候不动它（免得点下去的那个品种被换掉），其它时候直接换内容
      const mv = $("#movers");
      if (mv && !touching()) { const m = st.V.movers(); if (mv._html !== m) { mv.innerHTML = m; mv._html = m; } }
    }
    el._html = html;
  }

  /** 记下这张卡建出来时的状态（有没有行情、有没有快照），之后变了就得重建 */
  function markCard(c) {
    c._q = !!st.quotes[c.dataset.sym];
    c._snap = !!st.snaps[c.dataset.sym];
  }

  /** 改卡片上一个带 data-f 的字段：文字和 class 一起对齐（传 undefined 表示不动 class） */
  function setField(card, name, text, cls) {
    const n = card.querySelector('[data-f="' + name + '"]');
    if (!n) return;
    if (n.textContent !== text) n.textContent = text;
    if (cls !== undefined && n.className !== cls) n.className = cls;
  }

  function patchCard(card, sym) {
    if (!card) return;
    const f = st.V.marketFields(sym);
    card.classList.toggle("idle", !S.domesticSessionActive(pfxOf(sym), st.data.night_close));
    setField(card, "name", f.name, f.nameCls);
    setField(card, "cap", f.cap);
    setField(card, "pct", f.pct);
    setField(card, "pct60", f.pct60Txt);
    setField(card, "open", f.open, f.openCls);
    setField(card, "high", f.high, f.highCls);
    setField(card, "low", f.low, f.lowCls);
    setField(card, "vol", f.vol);
    setField(card, "oi", f.oi);
    const w = card.querySelector('[data-f="pxwrap"]');
    if (w && w.className !== f.pxCls) w.className = f.pxCls;
    // 最新价变了就闪一下底的（涨红跌绿），像主流行情软件那样一眼看到哪个在动
    const lastEl = card.querySelector('[data-f="last"]');
    if (lastEl && lastEl.textContent !== f.last) {
      const was = Number(lastEl.textContent), now = Number(f.last);
      lastEl.textContent = f.last;
      if (w && isFinite(was) && isFinite(now) && now !== was) {
        w.classList.remove("flash-up", "flash-down");
        void w.offsetWidth;   // 逼浏览器重新开始动画
        w.classList.add(now > was ? "flash-up" : "flash-down");
      }
    }
    const chip = card.querySelector('[data-f="chip"]');
    if (chip && chip.innerHTML !== f.chip) chip.innerHTML = f.chip;
    // 「持仓」「提醒」小标记：有就亮、没有就藏
    for (const name of ["mkpos", "mkal"]) {
      const n = card.querySelector('[data-f="' + name + '"]');
      if (n) n.hidden = !(name === "mkpos" ? f.posN : f.alN);
    }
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
    st.alertForm.msg = "";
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
    buildJump(el);   // 页头里那条分区跳转（整页重建了才有，只改数字的那次不碰）
    el.scrollTop = y;
    mountChart();
    renderStale();   // 页头刚重建，里面那两条提示是空的：马上补上，别空一秒
    renderKStale();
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
    // 图下面那排关键数字 + 走势图（最新价、昨结变了图要跟着重画）
    v.grid.forEach(c => {
      const n = $("#sheet").querySelector('[data-f="' + c.f + '"]');
      if (!n) return;
      setText(n, c.text);
      n.className = (c.base !== undefined ? c.base : "v ") + c.cls;
    });
    updateChartData();
  }

  /** 滚到品种页里的某一块（sticky 的页头会盖住 scrollIntoView 对齐的位置，所以自己算） */
  function jumpTo(id) {
    const el = document.getElementById(id), head = $("#sheet .sheet-head");
    if (!el || !head) return;
    $("#sheet").scrollTop = Math.max(0, el.offsetTop - head.offsetHeight - 8);
    if (id === "alertbar") { const inp = $("#alertPrice"); if (inp) inp.focus(); }
  }

  /** 品种页有四千多像素长：页头里加一条分区跳转——点哪块滚到哪块，滚到哪儿亮到哪儿（2026-12-26 加） */
  const JUMP_SHORT = { "方向研判": "研判", "行情阶段 · 博弈周期": "阶段", "资金（日线）": "资金", "日内（分钟线）": "日内", "四方立场": "四方", "陷阱与警告": "陷阱", "关联外盘": "外盘", "品种档案": "档案" };
  function sheetJumps(el) {
    const items = [];
    const add = (node, label) => { if (node) items.push({ node: node, label: label }); };
    add(el.querySelector(".chartcard"), "走势");
    add(el.querySelector("#checkCard"), "自检");
    const concl = el.querySelector(".concl");
    add(concl && concl.closest(".card"), "结论");
    el.querySelectorAll(".sec > h4").forEach(h => {        // 只要标题自己的字（「资金（日线）」后面可能跟着「含今天盘中」的标签）
      const t = ((h.childNodes[0] && h.childNodes[0].nodeValue) || "").trim();
      if (t) add(h.parentElement, JUMP_SHORT[t] || t.slice(0, 4));
    });
    return items;
  }
  function buildJump(el) {
    el._jumpMark = null;
    const head = el.querySelector(".sheet-head");
    if (!head) return;
    const old = head.querySelector(".jumpnav");
    if (old) old.remove();
    const items = sheetJumps(el);
    if (items.length < 3) return;
    const nav = document.createElement("div");
    nav.className = "jumpnav";
    nav.innerHTML = items.map((x, i) => '<button type="button" data-jump="' + i + '">' + esc(x.label) + "</button>").join("");
    nav.addEventListener("click", e => {
      const b = e.target.closest("button[data-jump]"), x = b && items[+b.dataset.jump];
      if (!x) return;
      const smooth = !(window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches);
      el.scrollTo({ top: Math.max(0, x.node.offsetTop - head.offsetHeight - 8), behavior: smooth ? "smooth" : "auto" });
    });
    head.appendChild(nav);
    const mark = () => {
      const at = el.scrollTop + head.offsetHeight + 28;
      let cur = 0;
      items.forEach((x, i) => { if (x.node.offsetTop <= at) cur = i; });
      if (el.scrollTop + el.clientHeight >= el.scrollHeight - 2) cur = items.length - 1;   // 滚到底了：最后几块够不着那条线，也算到位
      const btns = nav.querySelectorAll("button");
      let changed = false;
      btns.forEach((b, i) => { const on = i === cur, was = b.classList.contains("on"); b.classList.toggle("on", on); if (was !== on) changed = true; });
      if (changed && btns[cur]) nav.scrollLeft = btns[cur].offsetLeft - nav.clientWidth / 2 + btns[cur].offsetWidth / 2;   // 换了分区：把亮着的这枚滚到条中间
    };
    el._jumpMark = mark;
    mark();
  }
  $("#sheet").addEventListener("scroll", () => {
    const el = $("#sheet");
    if (!el._jumpMark || el._jumpRaf) return;
    el._jumpRaf = requestAnimationFrame(() => { el._jumpRaf = 0; if (el._jumpMark) el._jumpMark(); });
  }, { passive: true });

  /**
   * 到价提醒的快捷档位：按现价上下百分之几填好价格和方向。不重建页面（输入框正带着焦点、键盘开着），只改输入框和高亮。
   */
  function presetAlert(pct) {
    const q = st.quotes[st.current];
    if (!st.current || !(q && q.last > 0)) return;
    const price = (q.last * (1 + pct)).toFixed(priceDec(st.current));
    st.alertForm.price = price;
    st.alertForm.side = pct < 0 ? "below" : "above";
    st.alertForm.msg = "";
    const inp = $("#alertPrice");
    if (inp) inp.value = price;
    document.querySelectorAll("#sheet .seg button[data-k=aside]").forEach(x => x.classList.toggle("on", x.dataset.v === st.alertForm.side));
    const m = $("#alertMsg");
    if (m) m.textContent = m.dataset.def;
    $("#sheet")._key = st.V.sheet({ volatile: false });
    if (inp) inp.focus();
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
        prefixOf: pfxOf, multiplier: st.data.multiplier[pfxOf(sym)] || null, book: st.book, nowMs: now, rules: st.rules,
        quotes: st.quotes, multOf: sym2 => st.data.multiplier[pfxOf(sym2)] || null, stopDay: st.stopDay });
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

  /** 收起键盘：提交表单后要重建页面，输入框还带着焦点的话重建会被跳过 */
  function blurInput() {
    const a = document.activeElement;
    if (a && a !== document.body && a.blur) a.blur();
  }

  // ---- 到价提醒

  let toastTimer = 0;
  /** 最上面飘一条，6 秒后消失（品种页和设置弹层都盖着顶部的横幅，不飘出来就看不到）；点一下进那个品种 */
  function toast(html, sym) {
    const el = $("#toast");
    if (!el) return;
    el.innerHTML = html;
    el.dataset.sym = sym || "";
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 6000);
  }

  /** 每拿到一次新行情就对一遍到价提醒。提醒是一次性的：到价就从清单里拿掉、记进这次的触发记录，并震一下 */
  function checkAlerts() {
    if (!window.SzdGuard || !st.alerts.length) return;
    const hits = window.SzdGuard.priceAlertsHit(st.alerts, st.quotes);
    if (!hits.length) return;
    const h = helpers();
    for (const x of hits) {
      st.alertLog.unshift({ key: bodyId(), sym: x.sym, side: x.side, price: x.price, last: x.last, at: Date.now() });
      toast("<b>⏰ " + esc(h.symName(x.sym)) + (x.side === "below" ? " 跌到 " : " 涨到 ") + esc(String(x.price)) + "</b>　现价 " + esc(String(x.last)), x.sym);
    }
    st.alertLog = st.alertLog.slice(0, 6);
    st.alerts = st.alerts.filter(a => !hits.some(x => x.id === a.id));
    LS.set("szd.alerts", st.alerts);
    buzz([90, 70, 90, 70, 200]);
    if (st.current && hits.some(x => x.sym === st.current)) renderSheet(true);
    renderAlert();
  }

  /** 加一条到价提醒：价格留空就用现价。加完立刻对一遍——现价已经过线的马上就响 */
  function addAlert(raw) {
    const sym = st.current, f = st.alertForm;
    if (!sym || !f) return;
    const text = String(raw || "").replace(/,/g, "").trim();
    const price = text ? Number(text) : st.quotes[sym] && st.quotes[sym].last;
    if (!(price > 0)) { f.msg = "价格没填对：要填一个大于 0 的数，或者留空用现价"; renderSheet(true); return; }
    if (st.alerts.some(a => a.sym === sym && a.side === f.side && a.price === price)) { f.msg = "这个提醒已经有了"; renderSheet(true); return; }
    st.alerts.push({ id: bodyId(), sym: sym, side: f.side, price: price, ts: Date.now() });
    LS.set("szd.alerts", st.alerts);
    f.price = "";
    f.msg = "";
    renderSheet(true);
    buzz(30);
    refreshQuotes(true).then(renderAlert);
  }

  function removeAlert(id) {
    st.alerts = st.alerts.filter(a => a.id !== id);
    LS.set("szd.alerts", st.alerts);
    if (st.current) renderSheet(true);
    renderAlert();
  }

  // ---- 没盯着的时候：回到 App / 网恢复之后，补查这段时间到没到过线

  /** 两次拿到行情之间隔这么久就算「没盯着」：正常的拉取周期加一次超时都还算盯着 */
  const GAP_MS = 30000;

  /** 要补查的线：手里登记的单的止损价（此刻已经到线的不算，顶部横幅本来就在报）、还没触发的到价提醒 */
  function gapLevels() {
    const G = window.SzdGuard, out = [];
    for (const p of st.book.open) {
      if (!(p.stop > 0) || G.stopHit(p, st.quotes[p.sym])) continue;
      // since：这条止损是什么时候写下的（补写、改过的按改的时刻）——写下之前就走完的那几分钟不算
      out.push({ id: "stop:" + p.id, kind: "stop", posId: p.id, dir: p.dir, sym: p.sym, side: p.dir === "long" ? "below" : "above", price: p.stop, since: p.stopTs || p.ts });
    }
    for (const a of st.alerts) out.push({ id: "alert:" + a.id, kind: "alert", alertId: a.id, sym: a.sym, side: a.side === "above" ? "above" : "below", price: a.price, since: a.ts || 0 });
    return out;
  }

  const gapDone = {};   // 这个运行里补查出来过的止损线（到价提醒用掉就没了，不用记）
  let gapTimer = 0;

  /**
   * 补查一遍：from 到 to 是没盯着的那段时间。先把这个品种的分钟线拉成最新的，再逐条线对。
   * 没碰到的不出声；**没查成的要出声**（noteGapMiss）——分钟线拿不到、或者那段太长前头查不到，和「没碰到过」是两回事，
   * 不说的话「没消息」会被当成「查过了、没到过线」。
   */
  function runGap(from, to) {
    const levels = gapLevels().filter(l => !gapDone[l.id]);
    if (!levels.length) return Promise.resolve();
    // 窗口往前多让 15 秒：行情本身有 3–5 秒延迟，上一次拉到行情之后那一小段同样没人看
    const start = from - 15000;
    return Promise.all(Array.from(new Set(levels.map(l => l.sym))).map(s => getMinute(s, true).catch(() => null))).then(() => {
      const rowsOf = sym => {
        const m = st.min[sym];
        // 只认这段补查里新拉下来的分钟线：拉失败时留下的旧的不拿来凑
        return m && m.ts >= to ? m.rows.map(r => ({ ts: S.barLabelMs(r.datetime), high: r.high, low: r.low })) : null;
      };
      const hits = window.SzdGuard.gapHits(levels, rowsOf, start, to);
      reportGap(hits, levels, from, to);
      // 碰到了的线已经报出去了，不再算「没查成」
      const hit = new Set(hits.map(x => x.id));
      noteGapMiss(window.SzdGuard.gapUnchecked(levels.filter(l => !hit.has(l.id)), rowsOf, start, to), from, to);
    });
  }

  function afterGap(from, to) {
    if (!gapLevels().length) return;
    runGap(from, to);
    // 分钟线可能比实时行情晚几十秒才跟上：半分钟后再补查一遍（到时 App 还开着、还有品种在交易才做），只查还没碰到的线
    clearTimeout(gapTimer);
    gapTimer = setTimeout(() => { if (!document.hidden && watchingActive()) runGap(from, to); }, 30000);
  }

  /** 补查出来的每一条：飘一下、震一下、进顶部横幅（点「知道了」才走）。碰到的到价提醒用掉；止损线记下，不再重复报 */
  function reportGap(hits, levels, from, to) {
    if (!hits.length) return;
    const G = window.SzdGuard, h = helpers();
    let n = 0;
    for (const x of hits) {
      const lv = levels.find(l => l.id === x.id);
      if (!lv) continue;
      // x.at 是碰到线的那一分钟（gapHits 给的），别动它；记下这条提醒是什么时候报出来的另用 logged
      const entry = Object.assign({}, x, { key: bodyId(), gap: true, dir: lv.dir || "", from: from, to: to, logged: Date.now() });
      st.alertLog.unshift(entry);
      if (lv.kind === "alert") st.alerts = st.alerts.filter(a => a.id !== lv.alertId);
      else gapDone[lv.id] = true;
      toast("<b>" + esc(G.gapText(entry, { nameOf: h.symName, from: from, to: to }).text) + "</b>　没盯着的那段时间里碰到的", x.sym);
      n++;
    }
    st.alertLog = st.alertLog.slice(0, 6);
    LS.set("szd.alerts", st.alerts);
    buzz([120, 80, 120, 80, 240]);
    renderPositions(true);
    renderAlert();
    if (st.current) renderSheet(true);
  }

  /**
   * 补查没做成的进顶部横幅（点「知道了」才走）：不替用户下「没碰到过」的结论，只说这段时间没人看过。
   * 同一个时间窗、同一种原因只留一条；之后的某一遍查成了，就把查成的品种从那条里拿掉，拿空了整条撤掉。
   * u 来自 guard.gapUnchecked：{ noRows: 分钟线没拿到的品种, tooLong: 前头那段查不到的品种 }
   */
  function noteGapMiss(u, from, to) {
    const G = window.SzdGuard, h = helpers();
    let changed = false;
    for (const [kind, syms, why] of [["norows", u.noRows, st.kFail ? st.kFail.why : ""], ["toolong", u.tooLong, ""]]) {
      const key = "gapmiss:" + from + ":" + to + ":" + kind;
      const cur = st.alertLog.find(x => x.key === key);
      if (cur) {
        const keep = cur.syms.filter(s => syms.includes(s));   // 上一遍没查成、这一遍查成了的不再提
        if (keep.length !== cur.syms.length) { changed = true; cur.syms = keep; }
        if (!keep.length) { st.alertLog = st.alertLog.filter(x => x.key !== key); continue; }
        cur.why = why || cur.why;
        continue;
      }
      if (!syms.length) continue;
      st.alertLog.unshift({ key: key, miss: kind, syms: syms.slice(), why: why, from: from, to: to, logged: Date.now() });
      changed = true;
      toast("<b>" + esc(G.gapMissText({ miss: kind, syms: syms, why: why }, { nameOf: h.symName, from: from, to: to }).text) + "</b>　到没到过线，请自己对一下那段时间的成交", syms[0]);
    }
    if (changed) { st.alertLog = st.alertLog.slice(0, 6); renderAlert(); }
  }

  // ---- 手里的单（手动登记）

  /** 行情页顶部的一条状态提示（已登记 / 已了结），30 秒后自动消失 */
  function setNote(text) {
    st.note = text;
    st.noteTs = Date.now();
    st.noteUndo = null;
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
    const now = Date.now(), stop = Number(k.stop) > 0 ? Number(k.stop) : null;
    st.book.open.push({ id: bodyId(), sym: sym, dir: k.dir, price: q.last, stop: stop, lots: Number(k.lots) || 1, ts: now, stopTs: stop ? now : 0 });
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
    // 这一笔了结之前，今天有没有锁过停手线——撤销的时候用它判断锁是不是这一笔上的
    const latchedBefore = !!(st.stopDay && st.stopDay.day === window.SzdGuard.tradingDay(now));
    st.book.open.splice(i, 1);
    st.book.closed.push(Object.assign({}, p, { closeTs: now, closePrice: exit, pts: c.pts, yuan: c.yuan }));
    st.book.closed = st.book.closed.slice(-200);
    st.closeId = null;
    st.editPosId = null;
    st.delPosId = null;
    st.posDraft = null;
    saveBook();
    setNote("已了结：" + helpers().symName(p.sym) + " " + DIR_TXT[p.dir] + " " + p.price + " → " + exit + "：" +
      (c.pts === 0 ? "0" : (c.pts > 0 ? "+" : "") + c.pts) + " 点" + (c.yuan === null ? "" : "，" + E.fmtYuan(c.yuan)) + "，拿了 " + c.minutes + " 分钟");
    st.noteUndo = { id: p.id, latchedBefore: latchedBefore };
    renderPositions(true);
    renderAlert();
    if (st.current) renderSheet(true);
    buzz(30);
  }

  // ---- 止损价：事后补得上、改得了；不知道写哪就按金额反推

  /** 点持仓行里的止损价：表单出现在那一行下面。root 是点在哪个容器里（行情页 / 品种页）——两边各有一份表单，光标要落在人点的那一份上 */
  function startEditStop(id, root) {
    if (!st.book.open.some(p => p.id === id)) return;
    st.editStopId = id;
    st.editPosId = null;
    st.delPosId = null;
    st.closeId = null;
    blurInput();
    renderPositions(true);
    if (st.current) renderSheet(true);
    focusIn(root, "stop", id, "input[name=stop]");
  }

  /** 在 root（行情页 / 品种页）里找到这一笔的某个表单，把光标放进 sel 那个输入框 */
  function focusIn(root, form, id, sel) {
    const f = Array.from((root || document).querySelectorAll('[data-form="' + form + '"]')).find(x => x.dataset.id === id);
    const i = f && f.querySelector(sel);
    if (i) i.focus();
  }

  function cancelEditStop() {
    st.editStopId = null;
    blurInput();
    renderPositions(true);
    if (st.current) renderSheet(true);
  }

  /**
   * 保存补 / 改的止损价。放错一侧的不收（多单的止损要低于现价）——写了也等于「止损价已经到了」，多半是手误。
   * 保存之后一切照常：图上多一条止损线，现价一碰线就提醒。
   */
  function saveStop(id, raw) {
    const p = st.book.open.find(x => x.id === id);
    blurInput();
    if (!p) { st.editStopId = null; renderPositions(true); if (st.current) renderSheet(true); return; }
    const text = String(raw || "").replace(/,/g, "").trim(), v = Number(text), q = st.quotes[p.sym];
    const back = () => { renderPositions(true); if (st.current) renderSheet(true); };
    if (!(v > 0)) { setNote("止损价没填对：要填一个大于 0 的数；不想改就点取消"); back(); return; }
    if (q && q.last > 0 && (p.dir === "long" ? v >= q.last : v <= q.last)) {
      setNote("止损价放错了一侧：" + DIR_TXT[p.dir] + "单的止损应该" + (p.dir === "long" ? "低于" : "高于") + "现价 " + q.last + "——没保存，再填一次");
      back();
      return;
    }
    const had = p.stop > 0;
    p.stop = v;
    p.stopTs = Date.now();   // 这条止损从此刻才算：补查「没盯着的那段时间」时，之前碰到的旧价位不算它
    saveBook();
    st.editStopId = null;
    setNote((had ? "已改止损：" : "已补上止损：") + helpers().symName(p.sym) + " " + DIR_TXT[p.dir] + "单 止损 " + v +
      (q && q.last > 0 ? "（离现价 " + (p.dir === "long" ? q.last - v : v - q.last) + " 点）" : ""));
    renderPositions(true);
    renderAlert();
    if (st.current) renderSheet(true);
    buzz(30);
  }

  /** 点「最多亏 N 元」：把反推出来的止损价填进输入框。不重建页面——输入框正带着焦点、键盘开着 */
  function applyStopLoss(btn) {
    const loss = Number(btn.dataset.loss), box = btn.closest("[data-target]");
    if (!box || !(st.data && window.SzdGuard)) return;
    const target = box.dataset.target;
    let inp, dir, lots, sym;
    if (target === "check") { inp = $("#stopInput"); dir = st.check.dir; lots = Number(st.check.lots) || 1; sym = st.current; }
    else {
      const p = st.book.open.find(x => x.id === target.slice(5));
      if (!p) return;
      inp = btn.closest("form").querySelector("input[name=stop]");
      dir = p.dir; lots = Number(p.lots) || 1; sym = p.sym;
    }
    if (!inp || !sym) return;
    const q = st.quotes[sym], last = q && q.last;
    const price = window.SzdGuard.stopFor(loss, dir, last, st.data.multiplier[pfxOf(sym)] || null, lots, priceDec(sym));
    if (!(price > 0)) return;
    inp.value = price.toFixed(priceDec(sym));   // 照这个品种的位数写（原油的 560.0 不写成 560）
    if (target === "check") {
      st.check.stop = inp.value;
      if (st.current) $("#sheet")._key = st.V.sheet({ volatile: false });
    }
    inp.focus();
  }

  // ---- 记错了能改、能删、能撤

  /** 点持仓行里的「N 手 @价」：改这一笔的表单出现在那一行下面（开仓价、手数、方向） */
  function startEditPos(id, root) {
    const p = st.book.open.find(x => x.id === id);
    if (!p) return;
    st.editPosId = id;
    st.posDraft = { price: String(p.price), lots: String(p.lots || 1), dir: p.dir };
    st.delPosId = null;
    st.editStopId = null;
    st.closeId = null;
    blurInput();
    renderPositions(true);
    if (st.current) renderSheet(true);
    focusIn(root, "pos", id, "input[name=price]");
  }

  /** 关掉那一行下面的两个小表单（改止损、改这一笔） */
  function closeRowForms() {
    st.editStopId = null;
    st.editPosId = null;
    st.posDraft = null;
    st.delPosId = null;
    st.closeId = null;
    blurInput();
    renderPositions(true);
    if (st.current) renderSheet(true);
  }

  /** 改这一笔里点方向：只挪高亮，不重建页面（输入框里可能正打着字） */
  function pickDir(btn) {
    st.posDraft = Object.assign({}, st.posDraft || {}, { dir: btn.dataset.pdir });
    for (const x of btn.parentElement.querySelectorAll("[data-pdir]")) x.classList.toggle("on", x === btn);
    if (btn.closest("#sheet")) $("#sheet")._key = st.V.sheet({ volatile: false });
  }

  /** 保存改过的开仓价 / 手数 / 方向。填得不对的不收；方向改了之后止损落在错的一侧的会被清掉，并说明 */
  function savePosEdit(id) {
    const p = st.book.open.find(x => x.id === id);
    blurInput();
    if (!p) { closeRowForms(); return; }
    const q = st.quotes[p.sym], last = q && q.last > 0 ? q.last : null;
    const r = window.SzdGuard.editPosition(p, st.posDraft || {}, last);
    if (!r.ok) {
      setNote(r.why + "——没保存，再填一次");
      renderPositions(true);
      if (st.current) renderSheet(true);
      return;
    }
    st.book.open[st.book.open.indexOf(p)] = r.pos;
    saveBook();
    st.editPosId = null;
    st.posDraft = null;
    st.delPosId = null;
    setNote("已改：" + helpers().symName(p.sym) + " " + DIR_TXT[r.pos.dir] + " " + r.pos.lots + " 手 @" + r.pos.price +
      (r.stopCleared ? "。方向改了，原来的止损 " + p.stop + " 落在错的一侧，已清掉——点「没写止损」补一个" : ""));
    renderPositions(true);
    renderAlert();
    if (st.current) renderSheet(true);
    buzz(30);
  }

  /** 删除登记：第一下只是把按钮换成「真的删除？再点一次」，第二下才删。删了不留任何记录 */
  function deletePos(id) {
    const p = st.book.open.find(x => x.id === id);
    if (!p) { closeRowForms(); return; }
    if (st.delPosId !== id) {
      st.delPosId = id;
      renderPositions(true);
      if (st.current) renderSheet(true);
      return;
    }
    st.book.open = st.book.open.filter(x => x.id !== id);
    saveBook();
    st.editPosId = null;
    st.posDraft = null;
    st.delPosId = null;
    setNote("已删除：" + helpers().symName(p.sym) + " " + DIR_TXT[p.dir] + " " + (p.lots || 1) + " 手 @" + p.price + " 的登记（不计入任何统计）");
    renderPositions(true);
    renderAlert();
    if (st.current) renderSheet(true);
    buzz(30);
  }

  /**
   * 撤销了结：那条记录回到手里（开仓时间、价、止损、手数都是开仓时的）。
   * opt.undo：这是刚了结那一下的撤销——停手线的锁如果是这一笔了结才上的（之前没锁），撤销后今天合计不过线了，锁也跟着撤。
   * 别处删记录、撤销旧的了结都不动锁：到过线就是到过线。
   */
  function reopenPosition(id, opt) {
    const G = window.SzdGuard, i = st.book.closed.findIndex(c => c.id === id);
    if (i < 0 || st.book.open.some(x => x.id === id)) return false;
    const p = G.reopenClosed(st.book.closed[i]);
    if (!p) return false;
    st.book.closed.splice(i, 1);
    st.book.open.push(p);
    if (opt && opt.undo && st.stopDay && st.stopDay.day === G.tradingDay(Date.now())) {
      const ls = G.lossState(st.book, st.rules, Date.now(), lossOpt());
      if (ls && !ls.over) { st.stopDay = null; LS.set("szd.stopday", null); }
    }
    saveBook();
    return true;
  }

  function undoClose() {
    const u = st.noteUndo;
    if (!u) return;
    if (!reopenPosition(u.id, { undo: !u.latchedBefore })) { setNote("撤销不了：那条记录已经不在了"); renderPositions(true); return; }
    const p = st.book.open.find(x => x.id === u.id);
    setNote("已撤销，那笔又回到手里了：" + helpers().symName(p.sym) + " " + DIR_TXT[p.dir] + " " + (p.lots || 1) + " 手 @" + p.price);
    renderPositions(true);
    renderAlert();
    if (st.current) renderSheet(true);
    buzz(30);
  }

  /** 红线页「最近了结」里的撤销了结 / 删除（删除要再点一次） */
  function reopenFromList(id) {
    if (!reopenPosition(id)) return;
    const p = st.book.open.find(x => x.id === id);
    if (p) setNote("已撤销了结：" + helpers().symName(p.sym) + " " + DIR_TXT[p.dir] + " " + (p.lots || 1) + " 手 @" + p.price + " 回到手里了");
    renderTab(true);
    renderAlert();
  }

  function deleteClosed(id) {
    if (!st.book.closed.some(c => c.id === id)) { st.delClosedId = null; renderTab(true); return; }
    if (st.delClosedId !== id) { st.delClosedId = id; renderTab(true); return; }
    st.book.closed = st.book.closed.filter(c => c.id !== id);
    st.delClosedId = null;
    saveBook();
    setNote("已删除一条了结记录");
    renderTab(true);
    renderAlert();
  }

  // ---- 走势图（分时 / K 线）：画法和手势都在 chart.js，这里只负责喂数据和图上方那行读数
  let chartCtl = null;

  /** 页面重建后把画布重新交给 chart.js（周期和缩放从 st.chart 恢复） */
  function mountChart() {
    const cv = $("#chart");
    if (!cv || !window.SzdChart) { chartCtl = null; return; }
    if (chartCtl) chartCtl.destroy();
    chartCtl = window.SzdChart.mount(cv, { onInfo: showChartInfo, buzz: buzz });
    chartCtl.restore(st.chart);
    const hasMin = !!(st.min[st.current] && st.min[st.current].rows && st.min[st.current].rows.length > 2);
    // 日 / 周 / 月线吃日线数据，其余周期吃分钟线；数据没到位的周期退回分时
    if (st.chart.period !== "timeline" && st.chart.period !== "day" && st.chart.period !== "week" && st.chart.period !== "month" && !hasMin) chartCtl.setPeriod("timeline");
    updateChartData();
  }

  /**
   * 图上的标线：这个品种手里登记的开仓价 / 止损价 + 到价提醒价。同一价位合并成一条（标签后面写 ×几）。
   * 最多画 8 条——再多就分不清哪条是哪条了。
   */
  function chartLevels(sym) {
    const out = [], seen = new Map();
    const push = (kind, price, label) => {
      const k = kind + "|" + price;
      if (seen.has(k)) seen.get(k).n++;
      else { const lv = { kind: kind, price: price, label: label, n: 1 }; seen.set(k, lv); out.push(lv); }
    };
    for (const p of st.book.open) if (p.sym === sym) {
      push("entry", p.price, "开仓 " + p.price);
      if (p.stop > 0) push("stop", p.stop, "止损 " + p.stop);
    }
    for (const a of st.alerts) if (a.sym === sym) push("alert", a.price, (a.side === "below" ? "跌到 " : "涨到 ") + a.price);
    return out.slice(0, 8).map(lv => ({ kind: lv.kind, price: lv.price, label: lv.label + (lv.n > 1 ? " ×" + lv.n : "") }));
  }

  /** 图上的下单标记：这个品种登记过的开仓（和已了结的平仓）各在什么时刻、什么价位。最多 16 个——再多就成了芝麻饼 */
  function chartTrades(sym) {
    const out = [];
    for (const p of st.book.open) if (p.sym === sym) out.push({ ts: p.ts, price: p.price, dir: p.dir, kind: "open" });
    for (const c of st.book.closed) if (c.sym === sym) {
      out.push({ ts: c.ts, price: c.price, dir: c.dir, kind: "open" });
      if (c.closePrice > 0) out.push({ ts: c.closeTs, price: c.closePrice, dir: c.dir, kind: "close" });
    }
    return out.sort((a, b) => a.ts - b.ts).slice(-16);
  }

  /** 把当前品种的分钟线、日线、行情交给走势图（每次刷新行情后调一次） */
  function updateChartData() {
    if (!chartCtl || !st.current) return;
    const pfx = pfxOf(st.current), m = st.min[st.current], c = st.snaps[st.current];
    chartCtl.setData({ prefix: pfx, nightClose: S.nightCloseMin(pfx, st.data.night_close), minute: m ? m.rows : null,
      daily: c ? c.daily : null, quote: st.quotes[st.current] || null, levels: chartLevels(st.current), trades: chartTrades(st.current) });
    st.chart = chartCtl.save();
  }

  /** 图下面那行：有十字光标时读那一根的数，没有时 K 线显示均线值、分时显示这是哪一天。K 线的读数分两行（时间 + 开高低 / 收 + 涨跌幅 + 量仓） */
  function showChartInfo(info) {
    const el = $("#chartInfo");
    if (!el) return;
    if (!info) { el.textContent = ""; return; }
    const C = window.SzdChart;
    const dec = priceDec(st.current);
    if (info.type === "legend") {
      el.innerHTML = [5, 10, 20, 60].map(n => `<span class="ma ma${n}">MA${n} ${C.fmtP(info.ma[n], dec)}</span>`).join("");
    } else if (info.type === "tlhead") {
      el.textContent = info.time + " 分时" + (info.settle !== null && info.settle !== undefined ? " · 昨结 " + C.fmtP(info.settle, dec) : "");
    } else if (info.type === "timeline") {
      el.textContent = info.time + "  价 " + C.fmtP(info.price, dec) + "  均价 " + C.fmtP(info.avg, dec) + "  " + C.fmtPct(info.pct) +
        "  量 " + C.fmtWan(info.vol) + "  仓 " + C.fmtWan(info.oi);
    } else {
      el.textContent = info.time + "  开 " + C.fmtP(info.open, dec) + "  高 " + C.fmtP(info.high, dec) + "  低 " + C.fmtP(info.low, dec) +
        "\n收 " + C.fmtP(info.close, dec) + "  " + C.fmtPct(info.pct) + "  量 " + C.fmtWan(info.vol) + "  仓 " + C.fmtWan(info.oi);
    }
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
    // 手里有这个品种的单（或者没带品种但手里有单）时，快捷问题换成怎么处理手里的单
    const hasOpen = st.book.open.some(p => !chat.ctx || p.sym === chat.ctx);
    $("#quick").innerHTML = st.V.quickPrompts(chat.ctx ? h.symName(chat.ctx) : "", hasOpen)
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

  /**
   * 设置里的自选列表：按搜索框过滤品种目录（中文名 / 拼音首字母 / 全拼 / 代码），核心品种排在前面。
   * 手动添加的、不在目录里的代码也列出来。搜索框是空的就全列。
   */
  function renderSettings() {
    const q = ($("#symSearch").value || "").trim().toLowerCase();
    const dir = st.data.directory || [];
    const core = st.data.core_varieties || [];
    const items = dir.filter(d => {
      if (!q) return true;
      return d.name.toLowerCase().includes(q) || d.py.toLowerCase().startsWith(q) || d.pyf.toLowerCase().includes(q) ||
        d.sym.toLowerCase().includes(q) || pfxOf(d.sym).toLowerCase() === q;
    });
    for (const s of st.watch) if (!dir.some(d => d.sym === s)) items.push({ sym: s, name: helpers().symName(s) });
    items.sort((a, b) => (core.includes(pfxOf(b.sym)) ? 1 : 0) - (core.includes(pfxOf(a.sym)) ? 1 : 0));
    $("#watchChips").innerHTML = items.length ? items.map(d =>
      '<button type="button" class="chipbtn' + (st.watch.includes(d.sym) ? " on" : "") + '" data-sym="' + esc(d.sym) + '">' +
      esc(d.name) + ' <span class="code">' + esc(d.sym) + "</span></button>").join("")
      : '<div class="muted small">没有匹配的品种。合约代码（如 IF2606）可以在下面直接填。</div>';
    $("#keyStatus2").textContent = st.key ? "已保存 Key（" + st.key.slice(0, 5) + "…" + st.key.slice(-3) + "）" + (st.keyOk ? "" : "——还没测通") : "未设置";
    $("#aboutLine").textContent = "引擎常量同步于 " + st.data.exported_at + "；" +
      (st.redline ? "红线导出于 " + st.redline.exported_at + "（" + st.redline.based_on + " 笔）" : "红线未导出");
    $("#alertChips").innerHTML = st.V.alertChips() || '<div class="muted small">还没有提醒。打开某个品种，在走势图下面那一行加。</div>';
    $("#keepOn").checked = st.keepOn;
    const lossInp = $("#lossMax");
    if (document.activeElement !== lossInp) lossInp.value = st.rules.daily_loss_max > 0 ? st.rules.daily_loss_max : "";
    // 自选顺序：两个以上才有得排。点和箭头上下挪一格
    const h = helpers();
    $("#orderWrap").hidden = st.watch.length < 2;
    $("#orderStrip").innerHTML = st.watch.map((s, i) => {
      const dis = d => (i + d < 0 || i + d >= st.watch.length) ? " disabled" : "";
      return '<span class="orderchip">' + esc(h.symName(s)) + ' <span class="code">' + esc(s) + '</span>' +
        '<button type="button" data-mv="-1" data-s="' + esc(s) + '" aria-label="上移"' + dis(-1) + '>↑</button>' +
        '<button type="button" data-mv="1" data-s="' + esc(s) + '" aria-label="下移"' + dis(1) + '>↓</button></span>';
    }).join("");
  }

  /** 调自选顺序：把某个品种往上 / 下挪一格。行情页、信号页、品种页的切换条都按这个顺序 */
  function moveWatch(sym, dir) {
    const i = st.watch.indexOf(sym), j = i + dir;
    if (i < 0 || j < 0 || j >= st.watch.length) return;
    st.watch[i] = st.watch[j];
    st.watch[j] = sym;
    LS.set("szd.watch", st.watch);
    if (st.tab !== "coach") renderTab(true);
    if (st.current) renderSheet(true);
  }

  function toggleWatch(sym, add) {
    const has = st.watch.includes(sym);
    if (has && !add) st.watch = st.watch.filter(s => s !== sym);
    else if (!has) {
      st.watch.push(sym);
      ensureSnap(sym).then(renderTab).catch(e => { noteFail(sym, e); renderTab(); });
    }
    LS.set("szd.watch", st.watch);
    updateKeepOn();
    refreshQuotes(true).then(renderTab);
    if (st.tab === "coach") { renderCtxSel(); renderQuick(); }
    if (st.current === sym) renderSheet(true);   // 品种页的星标和切换条要跟着变
  }

  // ---- 纪律与备份（设置里）

  /** 保存「今天最多亏」（元）：留空 = 不设。它不是统计出来的结论，是用户自己给自己定的规则 */
  function saveLossMax(raw, msgEl) {
    const text = String(raw || "").replace(/,/g, "").trim();
    const v = Number(text);
    if (text && !(v > 0)) { msgEl.textContent = "没填对：要填一个大于 0 的金额（元）；留空表示不设"; return; }
    st.rules = { daily_loss_max: text ? Math.round(v * 100) / 100 : 0 };
    LS.set("szd.rules", st.rules);
    blurInput();
    msgEl.textContent = text ? "已保存：今天亏到 " + st.rules.daily_loss_max + " 元就停手（按手动登记的了结单算，不含手续费）" : "已清除停手线";
    renderAlert();
    if (st.tab !== "coach") renderTab(true);
  }

  /** 备份里装的东西：都是这台手机上自己攒的数据。不含 Key、对话、行情缓存 */
  function backupSrc() {
    return { watch: st.watch, book: st.book, checks: st.checks, alerts: st.alerts, rules: st.rules, keepon: st.keepOn, chart: st.chart, hint: st.hint };
  }
  const BACKUP_OPT = { symOk: s => SYM_RE.test(s), periods: CHART_PERIODS };
  const countText = n => "自选 " + n.watch + " 个、手里的单 " + n.open + " 笔、已了结 " + n.closed + " 笔、自检记录 " + n.checks + " 条、到价提醒 " + n.alerts + " 条";

  function exportBackup() {
    const B = window.SzdBackup, d = S.bjDate(), ta = $("#backupText");
    const pad = x => String(x).padStart(2, "0");
    ta.value = B.make(backupSrc(), d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " " + pad(d.getHours()) + ":" + pad(d.getMinutes()));
    backupMsg("备份已生成（约 " + Math.ceil(ta.value.length / 1024) + " KB）：" + countText(B.count(backupSrc())) +
      "。长按下面的文字 → 全选 → 复制，存到备忘录或微信收藏。不含 DeepSeek Key。");
    ta.focus();
    ta.select();
  }

  /** 一键复制（要系统允许；不允许就把文字选好，让人长按复制） */
  function copyBackup() {
    const ta = $("#backupText");
    if (!ta.value) { backupMsg("先点「导出备份」，文字会出现在下面"); return; }
    const fallback = () => { ta.focus(); ta.select(); backupMsg("这个环境不允许一键复制：长按下面的文字 → 全选 → 复制"); };
    let p = null;
    try { p = navigator.clipboard ? navigator.clipboard.writeText(ta.value) : null; } catch (e) { p = null; }
    if (!p) { fallback(); return; }
    p.then(() => backupMsg("已复制到剪贴板")).catch(fallback);
  }

  /** 从粘贴进来的备份文字恢复：两边合并（不冲掉这台手机上后来的记录），然后重新加载 */
  function importBackup() {
    const B = window.SzdBackup;
    try {
      const m = B.merge(backupSrc(), B.parse($("#backupText").value), BACKUP_OPT);
      // 停手线、常亮、周期照备份的写；首次提示反过来存：本机存的是「1 = 看过了」，备份里记的是「1 = 还要显示」
      const saved = [LS.set("szd.watch", m.watch), LS.set("szd.pos", m.book), LS.set("szd.checks", m.checks), LS.set("szd.alerts", m.alerts),
        LS.set("szd.rules", m.rules), LS.set("szd.keepon", m.keepon),
        m.chart ? LS.set("szd.chart", m.chart) : true, m.hint === null ? true : LS.set("szd.hint", m.hint ? 0 : 1)];
      if (!saved.every(Boolean)) throw new Error("本机存储写不进去（空间满了）。清一下再试一次，重复恢复不会出重复记录");
      backupMsg("已恢复：现在这台手机上有" + countText(B.count(m)) + "。正在重新加载…");
      blurInput();
      setTimeout(() => location.reload(), 1500);
    } catch (e) {
      backupMsg("没恢复：" + (e && e.message ? e.message : "未知错误"));
    }
  }

  function backupMsg(text) { const el = $("#backupMsg"); if (el) el.textContent = text; }

  // ---------------------------------------------------------------- 事件

  function bind() {
    $("#tabs").addEventListener("click", e => { const b = e.target.closest("button[data-tab]"); if (b) showTab(b.dataset.tab); });
    $("#btnSettings").addEventListener("click", openSettings);
    for (const id of ["#page-market", "#page-signals"]) {
      $(id).addEventListener("click", e => { const c = e.target.closest("[data-sym]"); if (c) openSheet(c.dataset.sym); });
    }
    $("#page-market").addEventListener("click", e => {
      if (e.target.closest('[data-act="dismiss-hint"]')) { st.hint = false; LS.set("szd.hint", 1); renderTab(true); return; }
      const editS = e.target.closest('[data-act="editstop"]');
      if (editS) { startEditStop(editS.dataset.id, $("#posWrap")); return; }
      if (e.target.closest('[data-act="cancelstop"]')) { cancelEditStop(); return; }
      const lossBtn = e.target.closest("[data-loss]");
      if (lossBtn) { applyStopLoss(lossBtn); return; }
      const editP = e.target.closest('[data-act="editpos"]');
      if (editP) { startEditPos(editP.dataset.id, $("#posWrap")); return; }
      if (e.target.closest('[data-act="canceleditpos"]')) { closeRowForms(); return; }
      const delP = e.target.closest('[data-act="delpos"]');
      if (delP) { deletePos(delP.closest("form").dataset.id); return; }
      if (e.target.closest('[data-act="undo-close"]')) { undoClose(); return; }
      const dirB = e.target.closest("[data-pdir]");
      if (dirB) { pickDir(dirB); return; }
      const close = e.target.closest('[data-act="close"]');
      if (close) { st.closeId = close.dataset.id; st.editStopId = null; st.editPosId = null; st.delPosId = null; renderPositions(true); const inp = $("#posWrap input[name=exit]"); if (inp) inp.focus(); return; }
      if (e.target.closest('[data-act="cancelclose"]')) { st.closeId = null; renderPositions(true); }
    });
    $("#page-market").addEventListener("submit", e => {
      const f = e.target.closest('[data-form="close"]');
      if (f) {
        e.preventDefault();
        closePosition(f.dataset.id, f.querySelector("input[name=exit]").value);
        return;
      }
      const sf = e.target.closest('[data-form="stop"]');
      if (sf) { e.preventDefault(); saveStop(sf.dataset.id, sf.querySelector("input[name=stop]").value); return; }
      const pf = e.target.closest('[data-form="pos"]');
      if (pf) { e.preventDefault(); savePosEdit(pf.dataset.id); }
    });
    // 改这一笔的表单里打着一半的字记下来：自动刷新重画时照着填回去
    $("#page-market").addEventListener("input", e => {
      if (e.target.closest('[data-form="pos"]') && st.posDraft && (e.target.name === "price" || e.target.name === "lots")) st.posDraft[e.target.name] = e.target.value;
    });
    $("#sheet").addEventListener("click", e => {
      const g = e.target.closest("[data-goto]");
      if (g) { gotoSheet(g.dataset.goto); return; }
      const pre = e.target.closest("[data-pre]");
      if (pre) { presetAlert(Number(pre.dataset.pre)); return; }
      const lossBtn = e.target.closest("[data-loss]");
      if (lossBtn) { applyStopLoss(lossBtn); return; }
      const dirB = e.target.closest("[data-pdir]");
      if (dirB) { pickDir(dirB); return; }
      const segB = e.target.closest(".seg button");
      if (segB && st.check) {
        const key = segB.dataset.k;
        // 到价提醒的「跌到 / 涨到」：只挪高亮，不重建页面（重建会把正在输的价格冲掉）
        if (key === "aside") {
          st.alertForm.side = segB.dataset.v;
          document.querySelectorAll("#sheet .seg button[data-k=aside]").forEach(x => x.classList.toggle("on", x === segB));
          $("#sheet")._key = st.V.sheet({ volatile: false });
          return;
        }
        st.check[key] = key === "held" || key === "lots" ? Number(segB.dataset.v) : segB.dataset.v;
        renderSheet(true);
        return;
      }
      const b = e.target.closest("[data-act]");
      if (!b || !st.current) return;
      if (b.dataset.act === "back") history.back();
      else if (b.dataset.act === "ask") askCoach(st.current);
      else if (b.dataset.act === "register") registerOpen();
      else if (b.dataset.act === "del-alert") removeAlert(b.dataset.id);
      else if (b.dataset.act === "jump") jumpTo(b.dataset.to);
      else if (b.dataset.act === "editstop") startEditStop(b.dataset.id, $("#sheet"));
      else if (b.dataset.act === "cancelstop") cancelEditStop();
      else if (b.dataset.act === "editpos") startEditPos(b.dataset.id, $("#sheet"));
      else if (b.dataset.act === "canceleditpos") closeRowForms();
      else if (b.dataset.act === "delpos") deletePos(b.closest("form").dataset.id);
      else if (b.dataset.act === "close") { st.closeId = b.dataset.id; st.editStopId = null; st.editPosId = null; st.delPosId = null; blurInput(); renderSheet(true); const inp = $("#sheet input[name=exit]"); if (inp) inp.focus(); }
      else if (b.dataset.act === "cancelclose") { st.closeId = null; renderSheet(true); }
      else if (b.dataset.act === "register") registerOpen();
      else if (b.dataset.act === "star") toggleWatch(st.current, !st.watch.includes(st.current));
      else if (b.dataset.act === "refresh") {
        delete st.snapErr[st.current];
        renderSheet();
        ensureSnap(st.current, true).then(renderSheet).catch(er => { noteFail(st.current, er); renderSheet(); });
      }
    });
    // 走势图切周期：只换画法、挪一下高亮，页面不重建（重建会让滚动位置跳）
    $("#sheet").addEventListener("click", e => {
      const pt = e.target.closest("[data-period]");
      if (!pt || pt.disabled || !chartCtl) return;
      chartCtl.setPeriod(pt.dataset.period);
      st.chart = chartCtl.save();
      LS.set("szd.chart", { period: st.chart.period });   // 只记住用的哪个周期；缩放和平移不跨启动保留（否则下次打开只剩几根 K 线）
      document.querySelectorAll("#sheet .ptab").forEach(x => x.classList.toggle("on", x === pt));
    });
    $("#sheet").addEventListener("input", e => {
      if (e.target.id === "stopInput" && st.check) st.check.stop = e.target.value;
      // 改这一笔的表单里打着一半的字记下来：自动刷新重画时照着填回去
      if (e.target.closest('[data-form="pos"]') && st.posDraft && (e.target.name === "price" || e.target.name === "lots")) st.posDraft[e.target.name] = e.target.value;
      // 到价提醒的价格：记下状态，顺手把上一条的出错提示换回说明（重建页面会打断输入，所以只改这一行）
      if (e.target.id === "alertPrice" && st.alertForm) {
        st.alertForm.price = e.target.value;
        if (st.alertForm.msg) {
          st.alertForm.msg = "";
          const m = $("#alertMsg");
          if (m) m.textContent = m.dataset.def;
          $("#sheet")._key = st.V.sheet({ volatile: false });
        }
      }
    });
    $("#sheet").addEventListener("submit", e => {
      if (e.target.id === "checkForm") { e.preventDefault(); runCheckNow(); }
      if (e.target.id === "alertForm") { e.preventDefault(); blurInput(); addAlert(e.target.querySelector("input[name=price]").value); }
      const cf = e.target.closest('[data-form="close"]');
      if (cf) { e.preventDefault(); blurInput(); closePosition(cf.dataset.id, cf.querySelector("input[name=exit]").value); }
      const sf = e.target.closest('[data-form="stop"]');
      if (sf) { e.preventDefault(); saveStop(sf.dataset.id, sf.querySelector("input[name=stop]").value); }
      const pf = e.target.closest('[data-form="pos"]');
      if (pf) { e.preventDefault(); savePosEdit(pf.dataset.id); }
    });
    $("#page-redline").addEventListener("click", e => {
      if (e.target.closest('[data-act="clearlog"]')) { st.checks = []; LS.set("szd.checks", []); renderTab(true); return; }
      const rb = e.target.closest('[data-act="reopen"]');
      if (rb) { reopenFromList(rb.dataset.id); return; }
      const db = e.target.closest('[data-act="delclosed"]');
      if (db) deleteClosed(db.dataset.id);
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
      const mv = e.target.closest("[data-mv]");
      if (mv) { moveWatch(mv.dataset.s, Number(mv.dataset.mv)); renderSettings(); return; }
      const chip = e.target.closest("button[data-sym]");
      if (chip) { toggleWatch(chip.dataset.sym, false); renderSettings(); return; }
      const del = e.target.closest("[data-del]");
      if (del) { removeAlert(del.dataset.del); renderSettings(); return; }
      if (e.target.closest("#btnCloseSettings")) {
        if (history.state && history.state.settings) history.back(); else $("#settings").hidden = true;
      }
    });
    $("#keepOn").addEventListener("change", e => { st.keepOn = e.target.checked; LS.set("szd.keepon", st.keepOn); updateKeepOn(); });
    // 纪律：今天最多亏
    $("#ruleMsg").dataset.def = $("#ruleMsg").textContent;
    $("#ruleForm").addEventListener("submit", e => { e.preventDefault(); saveLossMax($("#lossMax").value, $("#ruleMsg")); });
    $("#lossMax").addEventListener("input", () => { const m = $("#ruleMsg"); if (m.dataset.def) m.textContent = m.dataset.def; });
    // 备份与恢复
    $("#btnExport").addEventListener("click", exportBackup);
    $("#btnCopy").addEventListener("click", copyBackup);
    $("#btnImport").addEventListener("click", importBackup);
    // 顶部横幅：「另有」里点哪条哪条排第一；到价提醒的「知道了」；止损价到了 / 到价之后的「看盘」
    $("#alert").addEventListener("click", e => {
      const pin = e.target.closest("[data-pin]");
      if (pin) { st.alertPin = pin.dataset.pin; renderAlert(); return; }
      const ack = e.target.closest("[data-ack]");
      if (ack) { st.alertAck[ack.dataset.ack] = true; st.alertPin = ""; renderAlert(); return; }
      const open = e.target.closest("[data-open]");
      if (open) openSheet(open.dataset.open);
    });
    $("#toast").addEventListener("click", () => {
      const el = $("#toast"), s = el.dataset.sym;
      el.hidden = true;
      if (!s || !$("#settings").hidden) return;
      if (st.current) { if (st.watch.includes(s)) gotoSheet(s); } else openSheet(s);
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
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) return;
      wakeMs = Date.now();   // 刚回来：第一个请求还没回来，先别报「停更」
      loop();
    });
    window.addEventListener("resize", () => { if (chartCtl) chartCtl.redraw(); });
    $("#symSearch").addEventListener("input", renderSettings);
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

  let lastKeep = null;
  /** 交易时段屏幕常亮：开关开着、且有品种正在交易要盯（自选、手里的单、到价提醒），才不让屏幕睡着；别的时候交回系统（只有安卓外壳有这个能力） */
  function updateKeepOn() {
    if (!st.data || !window.SzdNative || !window.SzdNative.keepOn) return;
    const on = st.keepOn && watchingActive();
    if (on === lastKeep) return;
    lastKeep = on;
    try { window.SzdNative.keepOn(on); } catch (e) { /* 旧外壳没有这个方法 */ }
  }

  // ---------------------------------------------------------------- 定时刷新

  let loopTimer = 0;

  /** 自选、手里的单、到价提醒里有品种正在交易就 8 秒一刷；都休市了盘面不动，60 秒足够 */
  function pollDelay() {
    return watchingActive() ? 8000 : 60000;
  }

  async function loop() {
    if (!st.data) return;
    clearTimeout(loopTimer);
    loopTimer = setTimeout(loop, pollDelay());
    if (document.hidden) return;
    await refreshQuotes();
    if (st.tab === "market") await getIntl();   // 市场概览里的外盘（函数自带 30 秒缓存）
    renderTop();
    renderAlert();
    updateKeepOn();
    if (st.tab === "market" || st.tab === "signals") renderTab();
    if (st.current) {
      const c = st.snaps[st.current];
      // 正在看的这个品种：过期就重算；刚失败过的隔 15 秒再试（人还盯着这页，比后台的勤一点）
      const now = Date.now(), state = sessionOf(st.current, now);
      const failedRecently = st.snapFail[st.current] && now - st.snapFail[st.current] < 15000;
      if (!failedRecently && snapStale("snap", st.current, c, state, now)) ensureSnap(st.current).then(renderSheet).catch(e => { noteFail(st.current, e); renderSheet(); });
      else renderSheet();
    }
  }

  /** 每秒：时钟、时段、红线提醒、教练等待计时（都不碰网络） */
  let lastWatch = false;   // 上一秒有没有品种在交易要盯（刚开盘那一刻靠它认出来）
  function tick() {
    if (!st.data) return;
    const now = Date.now();
    // 刚开盘（从「没有品种在交易」变成「有」）：别等上一个 60 秒的周期，马上拉一次行情；这几秒也不报「停更」——
    // 休市时行情最多一分钟没动是常态，开盘那一刻不算停更
    const watch = watchingActive();
    if (watch !== lastWatch) { lastWatch = watch; if (watch) { wakeMs = Date.now(); loop(); } }
    renderTop();
    renderStale();
    renderKStale();
    renderAlert();
    if (chat.busy) {
      const t = $("#thinking");
      if (t) t.textContent = "思考中… " + Math.round((Date.now() - chat.t0) / 1000) + " 秒";
    }
    // 每 5 秒更新一次「已拿多久」（只改文字节点）；登记/结算的提示停留 30 秒后自己消失
    if (++tick.n % 5 === 0) {
      if (st.note && now - st.noteTs > 30000) { st.note = ""; st.noteUndo = null; renderPositions(true); }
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
