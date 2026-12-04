/*
 * 散户之盾 · 手机独立版 —— 备份与恢复（纯函数，无 IO）
 *
 * 备份是一段 JSON 文字，装着这台手机上自己攒的数据：自选顺序、手动登记的单（手里 + 已了结）、自检记录、到价提醒、
 * 纪律设置（今天最多亏）、屏幕常亮开关、走势图周期、首次提示看没看过。
 * 不装 DeepSeek Key、对话、行情缓存——Key 是私密的东西，不该跟着备份文字到处粘；后两个随时可再生。
 *
 * 恢复 = 取并集：两边的单子、记录、提醒逐条合并（同一条只留一份），备份里的排前面、这台手机上后来加的接在后面，
 * 所以恢复不会冲掉备份之后新登记的东西；备份之后已经平掉的单，以平掉的为准。备份文字是从外面粘贴进来的，
 * 一律按不可信输入处理：每一样都重新校验类型，只留认得的字段。
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.SzdBackup = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const APP = "szd-backup";
  const VER = 1;
  const MAX = { open: 50, closed: 300, checks: 100, alerts: 50, watch: 30 };

  const isNum = v => typeof v === "number" && isFinite(v);
  const str = (v, max) => typeof v === "string" ? v.slice(0, max) : "";
  const round2 = v => Math.round(v * 100) / 100;
  const dirOk = d => d === "long" || d === "short";

  /** 生成备份文字。src = { watch, book: {open, closed}, checks, alerts, rules, keepon, chart: {period}, hint } */
  function make(src, nowText) {
    const s = src || {};
    return JSON.stringify({
      app: APP, ver: VER, exported_at: nowText || "",
      watch: Array.isArray(s.watch) ? s.watch : [],
      book: { open: s.book && Array.isArray(s.book.open) ? s.book.open : [], closed: s.book && Array.isArray(s.book.closed) ? s.book.closed : [] },
      checks: Array.isArray(s.checks) ? s.checks : [],
      alerts: Array.isArray(s.alerts) ? s.alerts : [],
      rules: s.rules && typeof s.rules === "object" ? s.rules : {},
      keepon: !!s.keepon,
      chart: { period: s.chart && s.chart.period ? String(s.chart.period) : "" },
      hint: s.hint ? 1 : 0,   // 首次使用的那句提示还要不要显示（src.hint 与页面状态同义：true = 还没点过「知道了」）
    });
  }

  /** 把粘贴进来的文字读成备份对象。读不了就抛一个说人话的 Error */
  function parse(text) {
    let v = null;
    try { v = JSON.parse(String(text === null || text === undefined ? "" : text).trim()); } catch (e) { v = null; }
    if (!v || typeof v !== "object" || Array.isArray(v) || v.app !== APP) throw new Error("这不是备份文字：要完整的一段（从 { 到 }），可能复制的时候没选全");
    if (!(v.ver >= 1)) throw new Error("这份备份的格式版本不对，恢复不了");
    if (v.ver > VER) throw new Error("这份备份来自更新版本的 App（格式 v" + v.ver + "），请先升级 App 再恢复");
    return v;
  }

  /** 两边各过一遍校验后逐条合并：同一条只留第一份（first 里的排前面） */
  function union(first, second, keyOf) {
    const out = [], seen = new Set();
    for (const x of first.concat(second)) {
      const k = keyOf(x);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(x);
    }
    return out;
  }

  const genId = (kind, x) => "bk-" + kind + "-" + x.sym + "-" + x.ts + "-" + x.price;

  function cleanOpen(list, symOk) {
    const out = [];
    for (const p of Array.isArray(list) ? list : []) {
      if (!p || typeof p !== "object" || typeof p.sym !== "string" || !symOk(p.sym.toUpperCase()) || !dirOk(p.dir)) continue;
      if (!isNum(p.price) || !(p.price > 0) || !isNum(p.ts)) continue;
      const rec = { id: str(p.id, 64), sym: p.sym.toUpperCase(), dir: p.dir, price: p.price,
        stop: isNum(p.stop) && p.stop > 0 ? p.stop : null,
        lots: isNum(p.lots) && p.lots >= 1 ? Math.floor(p.lots) : 1, ts: p.ts };
      if (!rec.id) rec.id = genId("o", rec);
      out.push(rec);
    }
    return out;
  }

  function cleanClosed(list, symOk) {
    const out = [];
    for (const c of Array.isArray(list) ? list : []) {
      if (!c || typeof c !== "object" || typeof c.sym !== "string" || !symOk(c.sym.toUpperCase()) || !dirOk(c.dir)) continue;
      if (!isNum(c.price) || !(c.price > 0) || !isNum(c.ts) || !isNum(c.closeTs) || !isNum(c.closePrice) || !(c.closePrice > 0)) continue;
      const rec = { id: str(c.id, 64), sym: c.sym.toUpperCase(), dir: c.dir, price: c.price,
        stop: isNum(c.stop) && c.stop > 0 ? c.stop : null,
        lots: isNum(c.lots) && c.lots >= 1 ? Math.floor(c.lots) : 1, ts: c.ts, closeTs: c.closeTs, closePrice: c.closePrice,
        // 没带点数的按开平价重算（与 guard.closeCalc 同一个算法）；金额算不出的保持 null，不编
        pts: isNum(c.pts) ? c.pts : round2((c.closePrice - c.price) * (c.dir === "long" ? 1 : -1)),
        yuan: isNum(c.yuan) ? c.yuan : null };
      if (!rec.id) rec.id = genId("c", rec);
      out.push(rec);
    }
    return out;
  }

  function cleanChecks(list, symOk) {
    const out = [];
    for (const c of Array.isArray(list) ? list : []) {
      if (!c || typeof c !== "object" || !isNum(c.ts) || typeof c.sym !== "string" || !symOk(c.sym.toUpperCase())) continue;
      if (!dirOk(c.dir) || ["red", "yellow", "green"].indexOf(c.verdict) < 0) continue;
      out.push({ ts: c.ts, time: str(c.time, 32), sym: c.sym.toUpperCase(), dir: c.dir, verdict: c.verdict,
        titles: (Array.isArray(c.titles) ? c.titles : []).filter(t => typeof t === "string").map(t => t.slice(0, 80)).slice(0, 20) });
    }
    return out;
  }

  function cleanAlerts(list, symOk) {
    const out = [];
    for (const a of Array.isArray(list) ? list : []) {
      if (!a || typeof a !== "object" || typeof a.sym !== "string" || !symOk(a.sym.toUpperCase())) continue;
      if (a.side !== "below" && a.side !== "above") continue;
      if (!isNum(a.price) || !(a.price > 0)) continue;
      const rec = { id: str(a.id, 64), sym: a.sym.toUpperCase(), side: a.side, price: a.price, ts: isNum(a.ts) ? a.ts : 0 };
      if (!rec.id) rec.id = genId("a", rec) + "-" + rec.side;
      out.push(rec);
    }
    return out;
  }

  function cleanWatch(list, symOk) {
    const out = [];
    for (const s of Array.isArray(list) ? list : []) {
      if (typeof s !== "string") continue;
      const t = s.toUpperCase();
      if (symOk(t) && !out.includes(t)) out.push(t);
    }
    return out;
  }

  /** 没有备份的时候这台手机上的设置怎么算：只认大于 0 的数 */
  const lossMax = src => { const v = Number(src && src.daily_loss_max); return isNum(v) && v > 0 ? round2(v) : 0; };

  /**
   * cur = 这台手机现在的数据（结构同 make 的 src）；bk = parse() 读出来的备份。返回可以直接写进本机存储的结构。
   * opt = { symOk: (代码) => boolean, periods: [允许的走势图周期] }
   */
  function merge(cur, bk, opt) {
    const o = opt || {};
    const symOk = o.symOk || (s => typeof s === "string" && s.length > 0 && s.length <= 12);
    const periods = Array.isArray(o.periods) ? o.periods : [];
    const c = cur || {};
    const inBook = b => ({ open: b && b.book && Array.isArray(b.book.open) ? b.book.open : [], closed: b && b.book && Array.isArray(b.book.closed) ? b.book.closed : [] });
    const bkB = inBook(bk), curB = inBook(c);

    const bkWatch = cleanWatch(bk.watch, symOk);
    const watch = bkWatch.concat(cleanWatch(c.watch, symOk).filter(s => !bkWatch.includes(s))).slice(0, MAX.watch);

    const recKey = x => x.id;
    const closed = union(cleanClosed(bkB.closed, symOk), cleanClosed(curB.closed, symOk), recKey).sort((a, b) => a.closeTs - b.closeTs).slice(-MAX.closed);
    // 备份里还拿着、这台手机上已经平掉的单：以平掉的为准，别让它复活
    const done = new Set(closed.map(x => x.id));
    const open = union(cleanOpen(bkB.open, symOk), cleanOpen(curB.open, symOk), recKey).filter(p => !done.has(p.id))
      .sort((a, b) => a.ts - b.ts).slice(0, MAX.open);

    const checks = union(cleanChecks(bk.checks, symOk), cleanChecks(c.checks, symOk), x => x.ts + "|" + x.sym + "|" + x.dir)
      .sort((a, b) => b.ts - a.ts).slice(0, MAX.checks);
    // 同一个品种、同方向、同价位的提醒只留一条（加提醒时本来就不许重复）
    const alerts = union(cleanAlerts(bk.alerts, symOk), cleanAlerts(c.alerts, symOk), a => a.sym + "|" + a.side + "|" + a.price)
      .sort((a, b) => a.ts - b.ts).slice(-MAX.alerts);

    const period = bk.chart && typeof bk.chart.period === "string" ? bk.chart.period : "";
    return {
      watch: watch, book: { open: open, closed: closed }, checks: checks, alerts: alerts,
      // 备份里设了停手线就用备份的；备份里没设，这台手机上设了的留着
      rules: { daily_loss_max: lossMax(bk.rules) > 0 ? lossMax(bk.rules) : lossMax(c.rules) },
      keepon: typeof bk.keepon === "boolean" ? bk.keepon : !!c.keepon,
      chart: periods.indexOf(period) >= 0 ? { period: period } : null,   // null = 不动这台手机上的
      hint: bk.hint === 0 || bk.hint === 1 ? bk.hint : null,
    };
  }

  function count(m) {
    return { watch: m.watch.length, open: m.book.open.length, closed: m.book.closed.length, checks: m.checks.length, alerts: m.alerts.length };
  }

  return { make: make, parse: parse, merge: merge, count: count, MAX: MAX };
});
