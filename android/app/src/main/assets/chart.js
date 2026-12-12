/*
 * 散户之盾 · 手机独立版 —— 走势图（分时 / K 线）
 *
 * 纯 Canvas 2D，不碰网络、不碰 localStorage。数据整理（合成 N 分钟、均线、分时时间轴）是纯函数，
 * 可以在 node 里测（android/test_chart.js）；画图和手势在 mount() 里，由 app.js 在品种页调用。
 * 只依赖 sources.js 的日盘时段表（index.html 里 sources.js 排在前面）。
 * 画的规矩照主流行情软件：涨红跌绿；分时图左边价格、右边涨跌幅，以昨结为中轴；K 线右边价格轴。
 * 单指拖动平移、长按出十字光标、双指缩放；分时图一按就出十字光标。
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./sources.js"));
  else root.SzdChart = factory(root.SzdSources);
})(typeof globalThis !== "undefined" ? globalThis : this, function (S) {
  "use strict";

  const UP = "#f6465d", DOWN = "#2ebd85", GRID = "#1d2b46", AXIS = "#8ea2c4", CROSS = "#cbd5e1";
  const MA_COLORS = { 5: "#facc15", 10: "#60a5fa", 20: "#c084fc", 60: "#fb923c" };
  const PRICE_LINE = "#93c5fd", AVG_LINE = "#fbbf24", OI_LINE = "#a78bfa";
  const DAY = 86400000, BJ = 8 * 3600000;
  const MIN_BAR_W = 2, MAX_BAR_W = 28, DEF_BAR_W = 8;
  // 图上的标线：开仓价 / 止损价（手里登记的单）、到价提醒价。颜色都避开蜡烛和均线的红绿黄蓝紫橙
  const LEVEL_COLOR = { entry: "#2dd4bf", stop: "#f8fafc", alert: "#f472b6" };
  const LEVEL_DASH = { entry: [6, 3], stop: [2, 3], alert: [4, 4] };
  const LEVEL_TEXT = { stop: "#0b1220" };   // 标签底色是白的时候字用深色
  const LEVEL_GAP = 16;                     // 两个标签之间至少隔这么多像素
  // 自己下单的位置：带一个字的小圆牌。开仓（多 / 空）用青色——和开仓价那条标线同色；平仓用浅灰白
  const MARK_COLOR = { open: "#2dd4bf", close: "#cbd5e1" };
  const MARK_GAP = 21;                      // 两个圆牌的圆心至少隔这么多像素（牌子直径 19）

  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const pad2 = n => (n < 10 ? "0" : "") + n;
  const hm = m => pad2(Math.floor(m / 60)) + ":" + pad2(m % 60);

  // ---------------------------------------------------------------- 数据整理（纯函数）

  /** "2026-12-03 23:00:00"（北京时间）→ 绝对时间戳 */
  function parseBarTime(s) {
    const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(String(s));
    return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) - BJ : null;
  }

  /** 这根 bar 属于哪个交易日（与 guard.tradingDay 同口径：北京 20:00 起算次日）。返回能直接比大小的整数 */
  function tradingDayId(ms) {
    const day = Math.floor((ms + BJ) / DAY) * DAY;
    return ms + BJ - day >= 20 * 3600000 ? day + DAY : day;
  }

  /** 交易日 id（YYYY-MM-DD 的 UTC 零点）→ "MM-DD" */
  const dayLabel = id => { const d = new Date(id); return pad2(d.getUTCMonth() + 1) + "-" + pad2(d.getUTCDate()); };

  /** 某一时刻所在的墙钟分钟（整数）。00:00 那一分钟是 23:59–24:00，在夜盘跨零点的时间轴上归在末尾的 1440（别的时间轴没有这个槽位，照旧找不到） */
  const minuteOfDay = ms => { const m = Math.floor(((ms + BJ) % DAY) / 60000); return m === 0 ? 1440 : m; };

  /** 北京墙钟的各部分 */
  function wallParts(ms) {
    const d = new Date(ms + BJ);
    return { y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, d: d.getUTCDate(), hh: d.getUTCHours(), mm: d.getUTCMinutes() };
  }

  /**
   * 日盘各节 [开始, 结束]，单位是墙钟分钟。和 sources.js 共用一张表（那头按 71 个品种的真实分钟线核过）：
   * 商品期货三节；股指 09:30 开、15:00 收；国债 T/TF/TS 09:15 开、15:15 收，TL 09:30 开。
   * 国债 09:15 开盘那一刻新浪的分钟线还没开始给线（第一根是 09:31），所以时间轴开头那 15 个槽位是空的。
   */
  const daySessions = S.daySessions;

  /**
   * 一个交易日里分钟 bar 的时间轴：夜盘（如有）在前、日盘在后。每个元素是 bar 的标签（这一分钟结束时的墙钟分钟数）——
   * 新浪的分钟线就是按结束时刻标的（09:01 是 9:00 那一分钟，没有 09:00 这根）。
   * marks 是各节的起点和最后收盘的位置，画时间刻度用。
   */
  function timelineTemplate(prefix, nightClose) {
    const slots = [], marks = [];
    const add = (from, to, label) => {
      marks.push({ slot: slots.length, label: label });
      for (let m = from; m <= to; m++) slots.push(m);
    };
    // nightClose 是收盘的墙钟分钟数：比 21:00 小说明收在零点以后（01:00、02:30），时间轴要在 1440 处接着排
    if (nightClose !== null && nightClose !== undefined) {
      if (nightClose < 21 * 60) { add(21 * 60 + 1, 24 * 60, "21:00"); add(1, nightClose, "00:00"); }
      else add(21 * 60 + 1, nightClose, "21:00");
    }
    const ds = daySessions(prefix);
    for (const s of ds) add(s[0] + 1, s[1], hm(s[0]));
    marks.push({ slot: slots.length - 1, label: hm(ds[ds.length - 1][1]) });
    return { slots: slots, marks: marks };
  }

  /** 分时图要的数据：最近一个交易日的分钟线铺到时间轴槽位上（没有成交的那一分钟是 null）。均价用 Σ(量×典型价)/Σ量 累计 */
  function timelineData(mins, prefix, nightClose) {
    const tpl = timelineTemplate(prefix, nightClose);
    const n = tpl.slots.length;
    const slotOf = new Map();
    for (let i = 0; i < n; i++) slotOf.set(tpl.slots[i], i);
    const blank = () => new Array(n).fill(null);
    const d = { n: n, slots: tpl.slots, marks: tpl.marks, tday: null, count: 0,
      open: blank(), high: blank(), low: blank(), close: blank(), avg: blank(), vol: blank(), oi: blank() };
    const timed = [];
    let last = -Infinity;
    for (const r of mins || []) {
      const ms = parseBarTime(r.datetime);
      if (ms === null) continue;
      timed.push({ r: r, ms: ms });
      const id = tlDay(ms);
      if (id > last) last = id;
    }
    let sumV = 0, sumPV = 0;
    for (const o of timed) {
      if (tlDay(o.ms) !== last) continue;
      const i = slotOf.get(minuteOfDay(o.ms));
      if (i === undefined) continue;
      const r = o.r, v = r.volume || 0;
      sumV += v;
      sumPV += v * (r.high + r.low + r.close) / 3;
      d.open[i] = r.open; d.high[i] = r.high; d.low[i] = r.low; d.close[i] = r.close;
      d.vol[i] = v; d.oi[i] = r.position;
      d.avg[i] = sumV ? sumPV / sumV : r.close;
      d.count++;
    }
    d.tday = timed.length ? last : null;
    return d;
  }

  /**
   * 把 1 分钟线合成 N 分钟（按钟点对齐：9:00、9:05…；跨零点的夜盘按绝对时间算，自然对齐）。
   * 分钟线的标签是这一分钟的结束时刻，所以按「结束前一分钟」也就是它覆盖的起点分桶——否则 1 分钟线会整体错后一分钟，
   * 收在整点的那一根（23:00）也会被单独甩到下一个桶里。
   */
  function aggregate(mins, n) {
    const out = [];
    let cur = null, key = null;
    for (const r of mins || []) {
      const ms = parseBarTime(r.datetime);
      if (ms === null) continue;
      const k = Math.floor((ms - 60000) / (n * 60000));
      if (k !== key) { key = k; cur = null; }
      if (!cur) {
        cur = { ms: k * n * 60000, span: n, open: r.open, high: r.high, low: r.low, close: r.close, volume: r.volume || 0, position: r.position };
        cur.pend = (cur.pstart = cur.ms) + n * 60000;
        out.push(cur);
      } else {
        if (r.high > cur.high) cur.high = r.high;
        if (r.low < cur.low) cur.low = r.low;
        cur.close = r.close;
        cur.volume += r.volume || 0;
        cur.position = r.position;
      }
    }
    return out;
  }

  /** "2026-12-03"（日线行只有日期）→ 这一天的 UTC 零点；日期格式不对返回 null */
  function parseDay(s) {
    const m = String(s || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
    return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) : null;
  }

  /**
   * 日线行 → 与分钟合成后同一种 bar。span 是这一根覆盖多少分钟；日线 span = 0、周线 "w"、月线 "m"。
   * ms 是这一根里第一个交易日的 UTC 零点，end 是最后一个交易日的；pstart / pend 是覆盖的时间范围 [pstart, pend)，
   * 判断实时价属于哪一根时用。
   */
  function dailyBars(rows) {
    const out = [];
    for (const r of rows || []) {
      const ms = parseDay(r.date);
      if (ms === null || typeof r.close !== "number") continue;
      const b = { ms: ms, span: 0, open: r.open, high: r.high, low: r.low, close: r.close, volume: r.volume || 0, position: r.hold };
      b.end = ms;
      b.pend = (b.pstart = ms) + DAY;
      out.push(b);
    }
    return out;
  }

  /** 周线 / 月线：周从周一起算，月线按自然月（都按北京时间的日历日）。第一根的开盘、中间的最高最低、最后一根的收盘和持仓、全部的成交量之和 */
  function periodic(rows, unit) {
    const out = [];
    let cur = null, key = null;
    for (const r of dailyBars(rows)) {
      const d = new Date(r.ms);
      const start = unit === "week" ? r.ms - ((d.getUTCDay() + 6) % 7) * DAY : Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
      if (start !== key) {
        key = start;
        cur = { ms: r.ms, span: unit === "week" ? "w" : "m", open: r.open, high: r.high, low: r.low, close: r.close, volume: r.volume, position: r.position };
        cur.pstart = start;
        cur.pend = unit === "week" ? start + 7 * DAY : Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
        cur.end = r.ms;
        out.push(cur);
      } else {
        if (r.high > cur.high) cur.high = r.high;
        if (r.low < cur.low) cur.low = r.low;
        cur.close = r.close;
        cur.volume += r.volume;
        cur.position = r.position;
        cur.end = r.ms;
      }
    }
    return out;
  }

  /** 简单均线；前 n-1 根是 null */
  function maSeries(values, n) {
    const out = new Array(values.length).fill(null);
    let s = 0;
    for (let i = 0; i < values.length; i++) {
      s += values[i];
      if (i >= n) s -= values[i - n];
      if (i >= n - 1) out[i] = s / n;
    }
    return out;
  }

  /**
   * 盘中把实时价接到分时线末尾（分钟线最多滞后几十秒）。行情时间落在图上这个交易日、且比最后一根分钟线新才接。
   * 接上去的这一分钟没有成交量，均价沿用前一根。
   */
  function appendLive(d, q, qMs) {
    if (!d.count || d.tday === null || tlDay(qMs) !== d.tday) return d;
    // 实时价的时间是真实时刻（带秒），落在它所在的那一分钟里——不像分钟线的标签那样是结束时刻
    const i = d.slots.indexOf(minuteOfDay(qMs));
    if (i < 0) return d;
    let lastI = -1, lastAvg = null;
    for (let k = d.n - 1; k >= 0; k--) if (d.close[k] !== null) { lastI = k; lastAvg = d.avg[k]; break; }
    if (i <= lastI) return d;
    d.open[i] = d.high[i] = d.low[i] = d.close[i] = q.last;
    d.avg[i] = lastAvg;
    d.oi[i] = q.position === undefined ? null : q.position;
    d.count++;
    return d;
  }

  /** 把周末跳过去：周五夜盘、周六凌晨的时刻和行情都属于下周一。id 是交易日的 UTC 零点 */
  const skipWeekend = id => {
    const wd = (new Date(id).getUTCDay() + 6) % 7;         // 0 = 周一 … 6 = 周日
    return id + (wd === 5 ? 2 : wd === 6 ? 1 : 0) * DAY;
  };

  /**
   * 某一时刻属于哪个交易日（UTC 零点）：晚上 8 点以后算下一个交易日，周五夜盘、周六凌晨算下周一。
   * 分时图的日期、K 线十字光标上的日期、下单标记落在哪一根，都用它——和引擎（tradingDayOf）、电脑版是同一个口径。
   * 以前分时图直接用 tradingDayId（日历日 +1）：周五夜盘那一节的标题写「12-12 分时」（周六），
   * 同一节在日 K 上那一根却标 12-14（2026-12-12 周六的 PTA）。
   */
  const tlDay = ms => (ms === null ? null : skipWeekend(tradingDayId(ms)));

  /**
   * 行情属于哪个交易日（UTC 零点，能和日线的日期直接比）。行情里的开高低收、量、持仓是按交易日算的
   * （2026-12-07 拿 1 分钟线对过：螺纹当天的开盘价 3043 就是前一晚 21:00 的第一笔，最高最低也对得上），日期却是日历日：
   * 晚上 20:00 之后算下一个工作日，周六凌晨也算下周一。认不出时间返回 null。
   */
  function quoteDay(q) {
    const ms = parseBarTime(q.date + " " + q.time);
    return ms === null ? null : skipWeekend(tradingDayId(ms));
  }

  /**
   * 把实时价并进最后一根 K 线。分钟线的最新价可以并进收盘（并更新持仓）——分钟 K 线不能并高低，行情里的高低是「当日」的，不是这一根的。
   * 日 / 周 / 月线看行情的交易日（quoteDay）：新浪的日线**盘中最后一根一直是昨天**，当天这一根收盘之后才放，所以
   *   行情的交易日比手里最后一根还新 → 那是数据源还没有的一根：日线照行情另起一根（标 live），周 / 月线并进正在走的这一根
   *     （新的一周 / 一个月就另起一根），这一根里还没有今天的成交量，要加上；
   *   行情的交易日就是最后一根的 → 日线里已经有今天这一根了（收盘后放出来的），并进去也只是原样。
   * 以前拿行情的日历日期判断：晚上 21:00 之后，夜盘的价会被并进「今天这根已经走完的日线」——收盘价变成夜盘价、成交量被换成夜盘以来的量。
   */
  function applyLive(bars, q, qMs, span) {
    if (!bars.length || q.last === null || q.last === undefined) return bars;
    const last = bars[bars.length - 1];
    if (typeof span === "number" && span > 0) {
      // 实时价按真实时刻落在哪一根里：分钟线看它所在的 N 分钟桶
      if (Math.floor(qMs / (span * 60000)) * span * 60000 !== last.ms) return bars;
      last.close = q.last;
      if (q.position !== null && q.position !== undefined) last.position = q.position;
      return bars;
    }
    const day = quoteDay(q);
    if (day === null || day < last.end) return bars;        // 行情比手里的日线还旧
    const pos = q.position === null || q.position === undefined ? last.position : q.position;
    if (day >= last.pend) {                                 // 新的一个交易日 / 一周 / 一个月：数据源还没有这一根，照行情另起一根
      const d = new Date(day);
      const pstart = span === "week" ? day - ((d.getUTCDay() + 6) % 7) * DAY : span === "month" ? Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) : day;
      const num = v => (typeof v === "number" && v > 0 ? v : q.last);
      const b = { ms: day, span: span === "week" ? "w" : span === "month" ? "m" : span, open: num(q.open), high: Math.max(num(q.high), q.last), low: Math.min(num(q.low), q.last), close: q.last,
        volume: q.volume || 0, position: pos };
      b.pstart = pstart;
      b.pend = span === "week" ? pstart + 7 * DAY : span === "month" ? Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) : day + DAY;
      b.end = day;
      b.live = true;
      bars.push(b);
      return bars;
    }
    if (span === 0 || last.live) last.volume = q.volume || 0;  // 日线、自己起的那一根：成交量就是行情里的
    else if (day > last.end) last.volume += q.volume || 0;     // 周 / 月线：这一根还没有今天的成交量，加上
    last.close = q.last;
    last.position = pos;
    if (q.high !== null && q.high !== undefined && q.high > last.high) last.high = q.high;
    if (q.low !== null && q.low !== undefined && q.low < last.low) last.low = q.low;
    last.end = day;                                         // 这一根还在走，标签跟着最新的交易日
    return bars;
  }

  /** bar 上显示用的时间：分钟线是这一根结束的时刻；日 / 周 / 月线是这一根里最后一个交易日的 MM-DD */
  function barTime(b) {
    if (typeof b.span === "number" && b.span > 0) {
      const w = wallParts(b.ms + b.span * 60000);
      return pad2(w.hh) + ":" + pad2(w.mm);
    }
    return dayLabel(b.end);
  }
  /** 十字光标上的时间：分钟线带上交易日（MM-DD HH:MM）；日 / 周 / 月线是这一根覆盖的日期范围 */
  function fullTime(b) {
    if (typeof b.span === "number" && b.span > 0) return dayLabel(tlDay(b.ms)) + " " + barTime(b);
    return b.pstart !== undefined && b.pstart !== b.end ? dayLabel(b.pstart) + "~" + dayLabel(b.end) : dayLabel(b.end);
  }

  /**
   * 图上的标线摆在哪里。落在当前价格范围 [lo, hi] 里的贴着线（y 是线的高度）；在范围之上的贴着顶边（edge "up"）、
   * 之下的贴着底边（edge "down"）——只给个提示，不画线，免得止损价离得远一点就从图上消失了。
   * 标签离得太近时错开：先从上往下推开，推到底部之外了再从下往上顶回来。纯函数，方便测。
   */
  function layoutLevels(levels, y, lo, hi, top, bottom) {
    const out = [];
    for (const lv of levels || []) {
      if (!lv || !(lv.price > 0)) continue;
      if (lv.price > hi) out.push({ level: lv, y: top, edge: "up" });
      else if (lv.price < lo) out.push({ level: lv, y: bottom, edge: "down" });
      else out.push({ level: lv, y: y(lv.price) });
    }
    out.sort((a, b) => a.y - b.y);
    for (let i = 1; i < out.length; i++) if (out[i].y - out[i - 1].y < LEVEL_GAP) out[i].y = out[i - 1].y + LEVEL_GAP;
    for (let i = out.length - 1; i >= 0; i--) {
      const limit = i === out.length - 1 ? bottom : out[i + 1].y - LEVEL_GAP;
      if (out[i].y > limit) out[i].y = limit;
    }
    return out;
  }

  /**
   * 某一时刻落在哪一根 K 线上（下标；不在任何一根里返回 -1）。分钟线按它所在的 N 分钟桶算；
   * 日 / 周 / 月线按「交易日」算——夜盘属于下一个交易日，和日线的日期是同一个口径；周五夜盘、周六凌晨算下周一。
   */
  function barIndexAt(bars, ts) {
    const day = tlDay(ts);    // 周五夜盘、周六凌晨算下周一——日 K 上那一根是照行情起的（或收盘后新浪放出来的）
    for (let i = 0; i < (bars || []).length; i++) {
      const b = bars[i];
      if (typeof b.span === "number" && b.span > 0) {
        if (b.ms > ts) break;
        if (ts < b.ms + b.span * 60000) return i;
        continue;
      }
      // 夜盘的时刻比这一根的 ms（交易日零点）早，所以要拿交易日去比，不能拿时刻去比
      if (b.ms > day) break;
      if (day >= (b.pstart === undefined ? b.ms : b.pstart) && day < (b.pend === undefined ? b.ms + DAY : b.pend)) return i;
    }
    return -1;
  }

  /**
   * 某一时刻落在分时图的第几个槽位（-1 = 不在图上这一天 / 不在时间轴里）。只画图上这个交易日的；
   * 和实时价同一个口径：按真实时刻所在的那一分钟（带秒的不进位），中间没成交的分钟、休市的钟点都不在轴上。
   */
  function timelineSlot(tl, ts) {
    if (!tl || tl.tday === null || tl.tday === undefined || tlDay(ts) !== tl.tday) return -1;
    return tl.slots.indexOf(minuteOfDay(ts));
  }

  /**
   * 图上的小标记（自己下单的位置）叠在一起时挪开：按 x 再按 y 排好，和前面任何一个挨得太近（MARK_GAP 以内）就上下躲，
   * 先往下、再往上、再往远处。传了上下边界就不挪出图；实在躲不开，就用第一个没出界的位置。纯函数，方便测。
   */
  function layoutMarks(marks, top, bottom) {
    const out = (marks || []).slice().sort((a, b) => a.x - b.x || a.y - b.y);
    const bounded = typeof top === "number" && typeof bottom === "number";
    for (let i = 0; i < out.length; i++) {
      const m = out[i], y0 = m.y;
      let first = null;
      for (let k = 0; k <= 6; k++) {
        const cy = y0 + (k === 0 ? 0 : (k % 2 ? 1 : -1) * Math.ceil(k / 2) * MARK_GAP);
        if (bounded && (cy < top || cy > bottom)) continue;
        if (first === null) first = cy;
        if (!out.slice(0, i).some(o => Math.abs(o.x - m.x) < MARK_GAP && Math.abs(o.y - cy) < MARK_GAP)) { first = cy; break; }
      }
      m.y = first === null ? y0 : first;
    }
    return out;
  }

  /**
   * 分时图的「昨结」。行情里的昨结和分时图这一节对得上（行情的最后一笔就落在这一节里）就用它——卡片上的涨跌幅、K 线的参照用的也是它；
   * 对不上、或者行情里没有，才去日线里找该交易日之前最后一根的结算价。
   * 不能日线优先：主力合约换月那天，日线最后一根还是老合约的结算价，分时图上已经是新合约的价
   *（2026-12-09 凌晨的原油：日线 12-08 那根结算 591.4，行情里的昨结 577.4，现价 577 一带——拿 591.4 当中轴，整张图偏 2.4%）。
   * quote = 行情对象（prev_settle / date / time），没有就传 null
   */
  function settleFor(tday, daily, quote) {
    const qSettle = quote && quote.prev_settle ? quote.prev_settle : null;
    const qMs = quote && quote.date && quote.time ? parseBarTime(quote.date + " " + quote.time) : null;
    if (qSettle && tday !== null && tday !== undefined && qMs !== null && tlDay(qMs) === tday) return qSettle;
    let best = null, settle = null;
    if (tday !== null && tday !== undefined) {
      for (const r of daily || []) {
        const ms = parseDay(r.date);
        if (ms === null || ms >= tday) continue;
        if (best === null || ms > best) { best = ms; settle = typeof r.settle === "number" ? r.settle : null; }
      }
      if (settle !== null) return settle;
    }
    return qSettle;
  }

  /** 一个价格带几位小数（去掉末尾的 0）：原油 622.9 是一位，玉米 2177 是整数 */
  function decimalsOf(v) {
    const s = String(v), i = s.indexOf(".");
    return i < 0 ? 0 : Math.min(4, s.length - i - 1);
  }

  /**
   * 这个品种的价格该带几位小数：看最近的价里带小数最多的那个——行情的几个价、分钟线、最近几根日线——取最多的。
   * 以前只跟最新价一个数走：原油最新价正好是整数（559.0）的那一会儿位数成了 0，图上那行把昨结 580.7 写成 581，
   * 「最多亏 100 / 200 / 300 元」反推的止损 558.9 / 558.8 / 558.7 全成了 559——一点就填进去一个等于现价的止损
   *（2026-12-11 日盘的原油）。成交价都是最小变动价位的整数倍，几百个价里总有带满位数的：玉米 0 位、原油 / 焦炭 1 位、黄金 2 位。
   * 什么数据都没有时是 1 位（和以前一样）。quote = 行情对象（可以没有），minute / daily = sources.js 解析出来的那两份
   */
  function priceDecimals(quote, minute, daily) {
    let dec = -1;
    const see = v => { if (typeof v === "number" && isFinite(v) && v > 0) dec = Math.max(dec, decimalsOf(v)); };
    if (quote) ["last", "open", "high", "low", "bid", "ask", "prev_settle"].forEach(k => see(quote[k]));
    for (const r of minute || []) { see(r.close); see(r.high); see(r.low); }
    for (const r of (daily || []).slice(-20)) { see(r.close); see(r.high); see(r.low); see(r.settle); }
    return dec < 0 ? 1 : Math.min(dec, 3);
  }
  const fmtP = (v, dec) => (v === null || v === undefined || !isFinite(v) ? "--" : v.toFixed(dec));
  function fmtWan(v) {
    if (v === null || v === undefined || !isFinite(v)) return "--";
    if (v >= 1e8) return (v / 1e8).toFixed(2) + "亿";
    if (v >= 1e4) return (v / 1e4).toFixed(1) + "万";
    return String(Math.round(v));
  }
  const fmtPct = pct => (pct === null || pct === undefined || !isFinite(pct) ? "--" : (pct >= 0 ? "+" : "") + pct.toFixed(2) + "%");

  /**
   * 分时图的价格范围：以昨结为轴上下对称，半宽 = 当天偏离昨结最大的那一边（最少 0.2%）。网格线 5 条（从上到下），各带一个价格和涨跌幅。
   * 以前网格线画在「半宽 ÷ 2」的位置上，右边的涨跌幅却按整份半宽算——是实际值的两倍：
   * 2026-12-12 周六的 PTA，最低 5690 对着昨结 5964 是 -4.59%，图上最下面一行价格写 5690、涨跌幅写 -9.19%。
   */
  function tlScale(settle, hi, lo) {
    const dev = Math.max(hi - settle, settle - lo, settle * 0.002);
    const rows = [];
    for (let k = 2; k >= -2; k--) { const price = settle + k * dev / 2; rows.push({ price: price, pct: (price - settle) / settle * 100 }); }
    return { dev: dev, rows: rows };
  }

// ---------------------------------------------------------------- 画图 + 手势

  function mount(canvas, hooks) {
    const h = hooks || {};
    const g = canvas.getContext("2d");
    const st = { period: "timeline", minute: null, daily: null, quote: null, prefix: "", nightClose: null,
      bars: [], mas: [], tl: null, settle: null, dec: 1, barW: DEF_BAR_W, offset: 0, cross: -1, crossY: 0, raf: 0, W: 0, H: 0, dpr: 0, levels: [], trades: [] };

    // ---- 准备数据
    function prepare() {
      const q = st.quote;
      const hasLast = !!q && q.last !== null && q.last !== undefined;
      const qMs = q && q.date && q.time ? parseBarTime(q.date + " " + q.time) : null;
      if (st.period === "timeline") {
        if (!st.tl) st.tl = timelineData(st.minute, st.prefix, st.nightClose);
        st.settle = settleFor(st.tl.tday, st.daily, q || null);
        if (hasLast && qMs !== null) appendLive(st.tl, q, qMs);
      } else {
        // span：分钟数（1/5/15/30/60）、0（日K）、"week" / "month"
        const span = st.period === "day" ? 0 : st.period === "week" || st.period === "month" ? st.period : Number(st.period);
        st.bars = span === 0 ? dailyBars(st.daily) : typeof span === "string" ? periodic(st.daily, span) : aggregate(st.minute, span);
        if (hasLast && qMs !== null) applyLive(st.bars, q, qMs, span);
        st.mas = [5, 10, 20, 60].map(n => maSeries(st.bars.map(b => b.close), n));
        // K 线用行情里的昨结当「今天涨跌」的基准；日线图上它同时是最新那根的参照
        st.settle = q && q.prev_settle !== undefined && q.prev_settle !== null ? q.prev_settle : null;
      }
      // 价格的小数位数：看这个品种最近的价里带小数最多的那个（不只看最新价——它落在整数上的那一会儿位数会少）
      st.dec = priceDecimals(q || null, st.minute, st.daily);
    }

    // ---- 基本画法
    function font(px, bold) { g.font = (bold ? "700 " : "") + px + "px -apple-system, 'PingFang SC', 'Noto Sans SC', sans-serif"; }
    function line(x1, y1, x2, y2, color, dash) {
      g.strokeStyle = color; g.lineWidth = 1; g.setLineDash(dash || []);
      g.beginPath(); g.moveTo(x1, y1); g.lineTo(x2, y2); g.stroke();
      g.setLineDash([]);
    }
    function text(s, x, y, color, align, px, bold) {
      font(px || 10, bold); g.fillStyle = color; g.textAlign = align || "left"; g.textBaseline = "middle";
      g.fillText(s, x, y);
    }
    /** 带底色的小标签（十字光标上的价格 / 时间、最新价、标线）。fg 不传就是白字 */
    function box(cx, cy, txt, bg, align, fg) {
      font(10, true);
      const w = g.measureText(txt).width + 8, hh = 15;
      const x = align === "right" ? cx - w : align === "center" ? cx - w / 2 : cx;
      const y = clamp(cy - hh / 2, 0, st.H - hh);
      g.fillStyle = bg; g.fillRect(Math.round(x), Math.round(y), Math.round(w), hh);
      text(txt, x + w / 2, y + hh / 2 + 0.5, fg || "#fff", "center", 10, true);
    }

    function resize() {
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const W = canvas.clientWidth, H = canvas.clientHeight;
      if (!W || !H) return false;
      if (st.W !== W || st.H !== H || st.dpr !== dpr) {
        st.W = W; st.H = H; st.dpr = dpr;
        canvas.width = Math.round(W * dpr);
        canvas.height = Math.round(H * dpr);
      }
      return true;
    }

    function draw() {
      st.raf = 0;
      if (!resize()) return;
      g.setTransform(st.dpr, 0, 0, st.dpr, 0, 0);
      g.clearRect(0, 0, st.W, st.H);
      if (st.period === "timeline") drawTimeline(); else drawK();
      emitCross();
    }

    /** 各区域：上面对价格、下面对量和持仓 */
    function areas(L, R, priceShare) {
      const T = 6, B = 18, GAP = 8, W = st.W, H = st.H;
      const plotL = L, plotR = W - R;
      const priceH = Math.round((H - T - B - GAP) * priceShare);
      return { T: T, B: B, GAP: GAP, plotL: plotL, plotR: plotR, plotW: plotR - plotL, priceH: priceH, volTop: T + priceH + GAP, volH: H - B - (T + priceH + GAP), bottom: H - B };
    }

    /** 下方小图：成交量柱（涨红跌绿）+ 持仓量线 */
    function volumePane(a, xs, vols, dirs, ois) {
      let maxV = 0, minO = Infinity, maxO = -Infinity;
      for (let i = 0; i < vols.length; i++) {
        if (vols[i] !== null && vols[i] > maxV) maxV = vols[i];
        if (ois && ois[i] !== null && ois[i] !== undefined) { if (ois[i] < minO) minO = ois[i]; if (ois[i] > maxO) maxO = ois[i]; }
      }
      for (let i = 0; i < vols.length; i++) {
        if (vols[i] === null || maxV <= 0) continue;
        const vh = Math.max(1, vols[i] / maxV * (a.volH - 2));
        g.fillStyle = dirs[i] ? "rgba(246,70,93,.5)" : "rgba(46,189,133,.5)";
        g.fillRect(xs[i].x, a.volTop + a.volH - vh, xs[i].w, vh);
      }
      if (ois && maxO > minO) {
        g.strokeStyle = OI_LINE; g.lineWidth = 1; g.beginPath();
        let started = false;
        for (let i = 0; i < ois.length; i++) {
          if (ois[i] === null || ois[i] === undefined) { started = false; continue; }
          const yy = a.volTop + 3 + (maxO - ois[i]) / (maxO - minO) * (a.volH - 6);
          if (!started) { g.moveTo(xs[i].x, yy); started = true; } else g.lineTo(xs[i].x, yy);
        }
        g.stroke();
      }
    }

    /** 标线：开仓价 / 止损价 / 到价提醒价（数据由 app.js 给）。在价格范围里的画线、标签贴着左缘；范围外的只在图的上 / 下边缘给个带箭头的提示 */
    function drawLevels(y, lo, hi, plotL, plotR, top, bottom) {
      if (!st.levels.length) return;
      for (const it of layoutLevels(st.levels, y, lo, hi, top + 8, bottom - 8)) {
        const lv = it.level, col = LEVEL_COLOR[lv.kind] || CROSS, fg = LEVEL_TEXT[lv.kind] || "#fff";
        if (it.edge) { box(plotL + 2, it.y, lv.label + (it.edge === "up" ? " ▲" : " ▼"), col, "left", fg); continue; }
        const ly = Math.round(y(lv.price)) + 0.5;
        g.strokeStyle = col; g.lineWidth = lv.kind === "stop" ? 1.5 : 1; g.setLineDash(LEVEL_DASH[lv.kind] || [4, 3]);
        g.beginPath(); g.moveTo(plotL, ly); g.lineTo(plotR, ly); g.stroke();
        g.setLineDash([]); g.lineWidth = 1;
        box(plotL + 2, it.y, lv.label, col, "left", fg);
      }
    }

    /** 带一个字的小圆牌（自己下单的位置）：深底、彩色描边 */
    function badge(cx, cy, txt, color) {
      g.beginPath(); g.arc(cx, cy, 9.5, 0, Math.PI * 2);
      g.fillStyle = "#0b1220"; g.fill();
      g.strokeStyle = color; g.lineWidth = 1.2; g.stroke(); g.lineWidth = 1;
      text(txt, cx, cy + 0.5, color, "center", 10.5, true);
    }

    /**
     * 自己下单的位置（数据由 app.js 给：开仓 / 平仓的时刻和价格）。分时图只画它显示的那个交易日的；
     * K 线画落在某一根里的。不在可见范围里的（时间上、价格上）不画。牌子和牌子叠在一起时上下躲开。
     */
    function drawTrades(xOf, y, top, bottom, left, right) {
      if (!st.trades.length) return;
      const marks = [];
      for (const t of st.trades) {
        if (!t || !(t.price > 0)) continue;
        const i = st.period === "timeline" ? timelineSlot(st.tl, t.ts) : barIndexAt(st.bars, t.ts);
        if (i < 0) continue;
        const xx = xOf(i), yy = y(t.price);
        if (xx < left || xx > right || yy < top || yy > bottom) continue;
        marks.push({ x: xx, y: yy, label: t.kind === "close" ? "平" : t.dir === "short" ? "空" : "多", color: MARK_COLOR[t.kind === "close" ? "close" : "open"] });
      }
      for (const m of layoutMarks(marks, top, bottom)) badge(m.x, m.y, m.label, m.color);
    }

    // ---- 分时
    function drawTimeline() {
      const d = st.tl;
      const a = areas(50, 46, 0.7);
      if (!d || !d.count) { text("最近一个交易日没有分钟数据", st.W / 2, st.H / 2, AXIS, "center", 12); return; }
      const settle = st.settle !== null && st.settle !== undefined ? st.settle : d.close.find(v => v !== null);
      let hi = -Infinity, lo = Infinity;
      for (let i = 0; i < d.n; i++) if (d.close[i] !== null) { if (d.high[i] > hi) hi = d.high[i]; if (d.low[i] < lo) lo = d.low[i]; }
      const sc = tlScale(settle, hi, lo), dev = sc.dev;
      const y = v => a.T + (settle + dev - v) / (2 * dev) * a.priceH;
      const x = i => a.plotL + (d.n > 1 ? i / (d.n - 1) : 0) * a.plotW;

      // 网格；左边价格、右边涨跌幅（同一行上的价格和涨跌幅是同一个点）
      for (const row of sc.rows) {
        const yy = Math.round(y(row.price)) + 0.5, col = row.price > settle ? UP : row.price < settle ? DOWN : AXIS;
        line(a.plotL, yy, a.plotR, yy, col === AXIS ? "#41577d" : GRID, col === AXIS ? [4, 4] : null);
        text(fmtP(row.price, st.dec), a.plotL - 4, yy, col, "right", 10);
        text(fmtPct(row.pct), a.plotR + 4, yy, col, "left", 10);
      }
      // 各节分界 + 时间刻度
      let lastX = a.plotL + 30;
      for (let m = 0; m < d.marks.length; m++) {
        const mk = d.marks[m], mx = Math.round(x(mk.slot)) + 0.5, last = m === d.marks.length - 1;
        if (m > 0 && !last) line(mx, a.T, mx, a.bottom, GRID, [3, 3]);
        if (m === 0) text(mk.label, a.plotL, st.H - 9, AXIS, "left", 10);
        else if (last) text(mk.label, a.plotR, st.H - 9, AXIS, "right", 10);
        else if (mx - lastX >= 34) { text(mk.label, mx, st.H - 9, AXIS, "left", 10); lastX = mx; }
      }

      // 价格线（下面铺一层很淡的底色）和均价线
      let first = -1, lastI = -1;
      for (let i = 0; i < d.n; i++) if (d.close[i] !== null) { if (first < 0) first = i; lastI = i; }
      const poly = (arr, color, width) => {
        g.strokeStyle = color; g.lineWidth = width; g.lineJoin = "round"; g.beginPath();
        let started = false;
        for (let i = 0; i < d.n; i++) {
          if (arr[i] === null || arr[i] === undefined) { started = false; continue; }
          if (!started) { g.moveTo(x(i), y(arr[i])); started = true; } else g.lineTo(x(i), y(arr[i]));
        }
        g.stroke();
      };
      if (first >= 0) {
        g.beginPath(); g.moveTo(x(first), y(d.close[first]));
        for (let i = first + 1; i <= lastI; i++) if (d.close[i] !== null) g.lineTo(x(i), y(d.close[i]));
        g.lineTo(x(lastI), a.volTop - a.GAP); g.lineTo(x(first), a.volTop - a.GAP); g.closePath();
        g.fillStyle = "rgba(147,197,253,.09)"; g.fill();
      }
      poly(d.close, PRICE_LINE, 1.5);
      poly(d.avg, AVG_LINE, 1);
      drawLevels(y, settle - dev, settle + dev, a.plotL, a.plotR, a.T, a.volTop - a.GAP);
      drawTrades(x, y, a.T + 8, a.volTop - a.GAP - 8, a.plotL + 8, a.plotR - 8);

      // 成交量 + 持仓
      const xs = [], vols = [], dirs = [], ois = [];
      for (let i = 0; i < d.n; i++) { xs.push({ x: Math.round(x(i)) - 0.5, w: 1.5 }); vols.push(d.vol[i]); dirs.push(d.close[i] >= d.open[i]); ois.push(d.oi[i]); }
      volumePane(a, xs, vols, dirs, ois);
      text("量 " + fmtWan(d.vol[lastI]), a.plotL + 2, a.volTop + 7, AXIS, "left", 9.5);
      text("仓 " + fmtWan(d.oi[lastI]), a.plotL + 78, a.volTop + 7, OI_LINE, "left", 9.5);

      // 最新价：线尾一个点 + 右侧标签
      if (lastI >= 0) {
        const ly = y(d.close[lastI]), col = d.close[lastI] >= settle ? UP : DOWN;
        g.fillStyle = "#fff"; g.beginPath(); g.arc(x(lastI), ly, 2.5, 0, Math.PI * 2); g.fill();
        box(a.plotR, ly, fmtP(d.close[lastI], st.dec), col);
      }
      // 十字光标：价格贴左轴、涨跌幅贴右轴（各自盖住那一行的刻度），时间贴底
      if (st.cross >= 0 && st.cross < d.n) {
        const cx = Math.round(x(st.cross)) + 0.5, cy = Math.round(clamp(st.crossY, a.T, a.T + a.priceH)) + 0.5;
        const cv = settle + dev - (cy - a.T) / a.priceH * 2 * dev;
        line(cx, a.T, cx, a.bottom, CROSS, [3, 3]);
        line(a.plotL, cy, a.plotR, cy, CROSS, [3, 3]);
        box(a.plotL - 48, cy, fmtP(cv, st.dec), "#334155");
        box(a.plotR + 44, cy, fmtPct((cv - settle) / settle * 100), "#334155", "right");
        box(clamp(cx, a.plotL + 22, a.plotR - 22), st.H - 9, hm(d.slots[st.cross]), "#334155", "center");
      }
    }

    // ---- K 线
    /** 当前能看到的范围。全部 K 线都放得下时，让它们铺满整个宽度（而不是挤在左边、右边空一大片） */
    function view() {
      const a = areas(6, 50, 0.72), len = st.bars.length;
      const rightPad = Math.min(st.barW * 5, a.plotW * 0.2);
      let count = Math.max(2, Math.floor((a.plotW - rightPad) / st.barW)), w = st.barW;
      if (count >= len) { w = Math.max(1, (a.plotW - rightPad) / len); count = len; }
      st.offset = clamp(st.offset, 0, Math.max(0, len - count));
      const end = len - Math.round(st.offset), start = Math.max(0, end - count);
      return { a: a, len: len, count: count, start: start, end: end, w: w };
    }

    function drawK() {
      const v = view(), a = v.a, bars = st.bars;
      if (bars.length < 2) { text(st.period === "timeline" ? "没有分钟数据" : "没有日线数据", st.W / 2, st.H / 2, AXIS, "center", 12); return; }
      const x = i => a.plotL + (i - v.start) * v.w + v.w / 2;
      const isMin = b => typeof b.span === "number" && b.span > 0;
      let hi = -Infinity, lo = Infinity;
      for (let i = v.start; i < v.end; i++) {
        const b = bars[i];
        if (b.high > hi) hi = b.high;
        if (b.low < lo) lo = b.low;
        for (const ma of st.mas) if (ma[i] !== null) { if (ma[i] > hi) hi = ma[i]; if (ma[i] < lo) lo = ma[i]; }
      }
      if (!isFinite(hi)) { hi = 1; lo = 0; }
      const padV = (hi - lo) * 0.06 || Math.abs(hi) * 0.01 || 1;
      hi += padV; lo -= padV;
      const y = val => a.T + (hi - val) / (hi - lo) * a.priceH;

      // 网格与右侧价格刻度
      for (let k = 0; k <= 4; k++) {
        const yy = Math.round(a.T + k * a.priceH / 4) + 0.5;
        line(a.plotL, yy, a.plotR, yy, GRID);
        text(fmtP(hi - k * (hi - lo) / 4, st.dec), a.plotR + 4, yy, AXIS, "left", 10);
      }
      // 时间刻度：等间隔取 5 个位置；一根是一天里第一根时写 MM-DD，否则写 HH:MM
      for (let k = 0; k <= 4; k++) {
        const i = v.start + Math.round(k * (v.end - v.start - 1) / 4);
        // 分钟线：一根是一天里第一根时写 MM-DD，否则写 HH:MM；日 / 周 / 月线写这一根最后一个日历日
        const lab = isMin(bars[i]) ? (i === 0 || tlDay(bars[i].ms) !== tlDay(bars[i - 1].ms) ? dayLabel(tlDay(bars[i].ms)) : barTime(bars[i])) : barTime(bars[i]);
        text(lab, clamp(x(i), a.plotL + 20, a.plotR - 20), st.H - 9, AXIS, "center", 10);
      }
      // 竖网格线
      for (let k = 1; k < 4; k++) { const xx = Math.round(a.plotL + k * a.plotW / 4) + 0.5; line(xx, a.T, xx, a.bottom, GRID); }

      // K 线
      const bw = Math.max(1, Math.floor(v.w * 0.72));
      const xs = [], vols = [], dirs = [], ois = [];
      for (let i = v.start; i < v.end; i++) {
        const b = bars[i], up = b.close >= b.open, col = up ? UP : DOWN, cx = Math.round(x(i)) + 0.5;
        g.strokeStyle = col; g.lineWidth = 1;
        g.beginPath(); g.moveTo(cx, y(b.high)); g.lineTo(cx, y(b.low)); g.stroke();
        const top = Math.min(y(b.open), y(b.close)), hh = Math.max(1, Math.abs(y(b.close) - y(b.open)));
        g.fillStyle = col;
        g.fillRect(Math.round(x(i) - bw / 2), Math.round(top), bw, Math.max(1, Math.round(hh)));
        xs.push({ x: Math.round(x(i) - bw / 2), w: bw }); vols.push(b.volume); dirs.push(up); ois.push(b.position);
      }
      // 均线
      for (const n of [5, 10, 20, 60]) {
        const ma = st.mas[[5, 10, 20, 60].indexOf(n)];
        g.strokeStyle = MA_COLORS[n]; g.lineWidth = 1; g.beginPath();
        let started = false;
        for (let i = v.start; i < v.end; i++) {
          if (ma[i] === null) { started = false; continue; }
          if (!started) { g.moveTo(x(i), y(ma[i])); started = true; } else g.lineTo(x(i), y(ma[i]));
        }
        g.stroke();
      }
      drawLevels(y, lo, hi, a.plotL, a.plotR, a.T, a.T + a.priceH);
      drawTrades(x, y, a.T + 8, a.T + a.priceH - 8, a.plotL + 8, a.plotR - 8);
      volumePane(a, xs, vols, dirs, ois);
      const lastBar = bars[v.end - 1];
      text("量 " + fmtWan(lastBar.volume), a.plotL + 2, a.volTop + 7, AXIS, "left", 9.5);
      text("仓 " + fmtWan(lastBar.position), a.plotL + 78, a.volTop + 7, OI_LINE, "left", 9.5);

      // 最新价虚线（不管滚到哪都画，滚远了超出范围就不画）
      const latest = bars[bars.length - 1], ref = st.settle !== null && st.settle !== undefined ? st.settle : bars.length > 1 ? bars[bars.length - 2].close : latest.open;
      const lcol = latest.close >= ref ? UP : DOWN, ly = y(latest.close);
      if (ly >= a.T && ly <= a.T + a.priceH) {
        line(a.plotL, Math.round(ly) + 0.5, a.plotR, Math.round(ly) + 0.5, lcol, [4, 4]);
        box(a.plotR, ly, fmtP(latest.close, st.dec), lcol);
      }
      // 十字光标
      if (st.cross >= v.start && st.cross < v.end) {
        const cx = Math.round(x(st.cross)) + 0.5, cy = Math.round(clamp(st.crossY, a.T, a.T + a.priceH)) + 0.5;
        line(cx, a.T, cx, a.bottom, CROSS, [3, 3]);
        line(a.plotL, cy, a.plotR, cy, CROSS, [3, 3]);
        box(a.plotR + 50, cy, fmtP(hi - (cy - a.T) / a.priceH * (hi - lo), st.dec), "#334155", "right");
        box(clamp(cx, a.plotL + 30, a.plotR - 30), st.H - 9, fullTime(bars[st.cross]), "#334155", "center");
      }
    }

    // ---- 给界面读的信息
    function crossInfo() {
      if (st.cross < 0) return null;
      if (st.period === "timeline") {
        const d = st.tl, i = st.cross;
        if (!d || i >= d.n || d.close[i] === null) return null;
        const settle = st.settle;
        return { type: "timeline", time: (d.tday !== null ? dayLabel(d.tday) : "") + " " + hm(d.slots[i]), price: d.close[i], avg: d.avg[i],
          chg: settle !== null ? d.close[i] - settle : null, pct: settle ? (d.close[i] - settle) / settle * 100 : null, vol: d.vol[i], oi: d.oi[i] };
      }
      const b = st.bars[st.cross];
      if (!b) return null;
      const prev = st.cross > 0 ? st.bars[st.cross - 1].close : st.settle;
      return { type: "k", time: fullTime(b), open: b.open, high: b.high, low: b.low, close: b.close,
        pct: prev ? (b.close - prev) / prev * 100 : null, vol: b.volume, oi: b.position, ma: { 5: st.mas[0][st.cross], 10: st.mas[1][st.cross], 20: st.mas[2][st.cross], 60: st.mas[3][st.cross] } };
    }
    /** 没有十字光标时显示在图上方的那行：K 线是最新一根的均线值，分时是这一天的日期 */
    function legend() {
      if (st.period === "timeline") return st.tl && st.tl.tday !== null ? { type: "tlhead", time: dayLabel(st.tl.tday), settle: st.settle } : null;
      const i = st.bars.length - 1;
      return i >= 0 ? { type: "legend", ma: { 5: st.mas[0][i], 10: st.mas[1][i], 20: st.mas[2][i], 60: st.mas[3][i] } } : null;
    }
    function emitCross() { if (h.onInfo) h.onInfo(crossInfo() || legend()); }

    function request() {
      if (st.raf) return;
      st.raf = requestAnimationFrame(draw);
    }

    // ---- 手势：单指拖动平移 / 长按出十字光标 / 双指缩放
    const rect = () => canvas.getBoundingClientRect();
    const px = e => { const r = rect(); return { x: e.touches[0].clientX - r.left, y: e.touches[0].clientY - r.top }; };
    const dist = e => { const r = rect(), a = e.touches[0], b = e.touches[1]; return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) || 1; };
    const barAt = x => { const v = view(); return clamp(v.start + Math.floor((x - v.a.plotL) / v.w), v.start, v.end - 1); };
    const slotAt = x => { const a = areas(50, 46, 0.7); return st.tl ? clamp(Math.round((x - a.plotL) / a.plotW * (st.tl.n - 1)), 0, st.tl.n - 1) : 0; };
    /** 分时的十字光标落在哪一根：按在还没有行情的位置（今天还没走到的时段、中间没成交的分钟）就往前吸附到最近的一根有数据的 */
    const slotNear = x => {
      const i = slotAt(x);
      if (!st.tl) return i;
      for (let k = i; k >= 0; k--) if (st.tl.close[k] !== null) return k;
      return i;
    };
    let mode = "", x0 = 0, y0 = 0, pinch0 = 1, barW0 = DEF_BAR_W, offset0 = 0, lpTimer = 0, downAt = 0, dragged = false, lastTap = 0;

    function down(e) {
      if (!e.touches || !e.touches.length) return;
      if (e.cancelable) e.preventDefault();
      clearTimeout(lpTimer);
      if (e.touches.length >= 2) {
        if (st.period !== "timeline") { mode = "pinch"; pinch0 = dist(e); barW0 = st.barW; }
        return;
      }
      const p = px(e);
      x0 = p.x; y0 = p.y;
      downAt = Date.now(); dragged = false;
      if (st.period === "timeline") { mode = "cross"; st.cross = slotNear(p.x); st.crossY = p.y; request(); return; }
      mode = "wait"; offset0 = st.offset;
      lpTimer = setTimeout(() => {
        if (mode !== "wait") return;
        mode = "cross"; st.cross = barAt(x0); st.crossY = y0;
        if (h.buzz) h.buzz(15);
        request();
      }, 320);
    }
    function move(e) {
      if (!e.touches || !e.touches.length || !mode) return;
      if (e.cancelable) e.preventDefault();
      if (mode === "pinch") {
        if (e.touches.length >= 2) { st.barW = clamp(barW0 * dist(e) / pinch0, MIN_BAR_W, MAX_BAR_W); request(); }
        return;
      }
      const p = px(e);
      if (!dragged && (Math.abs(p.x - x0) > 6 || Math.abs(p.y - y0) > 6)) dragged = true;
      if (mode === "wait" && dragged) { mode = "pan"; clearTimeout(lpTimer); st.cross = -1; }
      if (mode === "pan") {
        const v = view();
        st.offset = clamp(offset0 + (p.x - x0) / st.barW, 0, Math.max(0, v.len - v.count));
      } else if (mode === "cross") {
        st.cross = st.period === "timeline" ? slotNear(p.x) : barAt(p.x);
        st.crossY = p.y;
      }
      request();
    }
    function up(e) {
      clearTimeout(lpTimer);
      if (e.touches && e.touches.length) return;   // 还有一根手指按着
      // 双击复位：轻点（没拖动、没按成长按）320ms 内连着两下，缩放和位置恢复默认；分时图没有缩放，双击是收起十字光标
      const now = Date.now();
      const tap = !dragged && now - downAt < 320 && (mode === "wait" || (mode === "cross" && st.period === "timeline"));
      if (tap && now - lastTap < 320) {
        st.barW = DEF_BAR_W; st.offset = 0; st.cross = -1; lastTap = 0;
        request();
      } else lastTap = tap ? now : 0;
      mode = "";
    }
    function onResize() { st.W = 0; request(); }
    canvas.addEventListener("touchstart", down, { passive: false });
    canvas.addEventListener("touchmove", move, { passive: false });
    canvas.addEventListener("touchend", up);
    canvas.addEventListener("touchcancel", up);
    window.addEventListener("resize", onResize);

    return {
      setData(spec) {
        st.minute = spec.minute || null;
        st.daily = spec.daily || null;
        st.quote = spec.quote || null;
        st.prefix = spec.prefix;
        st.nightClose = spec.nightClose === undefined ? null : spec.nightClose;
        st.levels = Array.isArray(spec.levels) ? spec.levels : [];
        st.trades = Array.isArray(spec.trades) ? spec.trades : [];
        st.tl = null;
        prepare();
        if (st.period !== "timeline" && st.cross >= st.bars.length) st.cross = -1;
        request();
      },
      setPeriod(p) {
        st.period = p;
        st.cross = -1;
        st.offset = 0;
        prepare();
        request();
      },
      /** 重新挂载后恢复上次的周期和缩放 */
      restore(pref) {
        if (!pref) return;
        if (pref.period) st.period = pref.period;
        if (pref.barW) st.barW = clamp(pref.barW, MIN_BAR_W, MAX_BAR_W);
        if (pref.offset) st.offset = pref.offset;
        prepare();
      },
      save() { return { period: st.period, barW: st.barW, offset: st.offset }; },
      period() { return st.period; },
      crossInfo: crossInfo,
      legend: legend,
      redraw: request,
      destroy() {
        clearTimeout(lpTimer);
        if (st.raf) cancelAnimationFrame(st.raf);
        st.raf = 0;
        window.removeEventListener("resize", onResize);
      },
    };
  }

  return {
    parseBarTime: parseBarTime,
    parseDay: parseDay,
    tradingDayId: tradingDayId,
    tlDay: tlDay,
    dayLabel: dayLabel,
    daySessions: daySessions,
    timelineTemplate: timelineTemplate,
    timelineData: timelineData,
    appendLive: appendLive,
    applyLive: applyLive,
    quoteDay: quoteDay,
    aggregate: aggregate,
    dailyBars: dailyBars,
    periodic: periodic,
    maSeries: maSeries,
    settleFor: settleFor,
    decimalsOf: decimalsOf,
    priceDecimals: priceDecimals,
    fmtP: fmtP,
    fmtWan: fmtWan,
    fmtPct: fmtPct,
    tlScale: tlScale,
    barTime: barTime,
    fullTime: fullTime,
    layoutLevels: layoutLevels,
    barIndexAt: barIndexAt,
    timelineSlot: timelineSlot,
    layoutMarks: layoutMarks,
    mount: mount,
  };
});
