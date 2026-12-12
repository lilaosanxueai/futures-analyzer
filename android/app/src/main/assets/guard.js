/*
 * 散户之盾 · 手机独立版 —— 开仓前自检（纯函数，无 IO）
 *
 * 电脑版的闸门（app._entry_gate）读得到真实持仓、当日盈亏、冷静期；手机读不到。这里改用
 * 「用户自己填的四项 + 他成交历史的统计结论（redline.json）+ 当前盘面快照」做一遍人工闸门。
 * 规矩与电脑版一致：每条判定后面都要有他自己的数字；数据里没有的不判（没有记录的品种不下结论）；
 * 金额一律说元，跨品种不比点数。它是提醒，不是拦截——手机挡不住下单。
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./engine.js"), require("./sources.js"));
  else root.SzdGuard = factory(root.SzdEngine, root.SzdSources);
})(typeof globalThis !== "undefined" ? globalThis : this, function (E, S) {
  "use strict";

  /** 交易日键，与电脑版 _trading_day 一致：北京时间 20:00 起归下一自然日（夜盘属于次日交易日） */
  function tradingDay(nowMs) {
    const d = S.bjDate(nowMs);
    if (d.getHours() >= 20) d.setDate(d.getDate() + 1);
    return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  }

  /**
   * 手机上手动登记的开/平仓记录 → 自检要用的几个数。
   * book = { open: [{id, sym, dir, price, stop, lots, ts}], closed: [{…, closeTs, closePrice, pts, yuan}] }
   * realizedToday：这个交易日里了结的单合计盈亏（元，只认算得出金额的；算不出的记在 unknownN）。
   * @returns {{sameDirHeld: number, openedToday: number, lastLossAgoMin: number|null, realizedToday: number, realizedN: number, unknownN: number}}
   */
  function posSummary(book, sym, dir, nowMs) {
    const open = (book && book.open) || [];
    const closed = (book && book.closed) || [];
    const day = tradingDay(nowMs);
    let same = 0, today = 0, lastLoss = null, realized = 0, realizedN = 0, unknownN = 0;
    for (const p of open) {
      if (p.sym === sym && p.dir === dir) same++;
      if (tradingDay(p.ts) === day) today++;
    }
    for (const c of closed) {
      if (tradingDay(c.ts) === day) today++;
      // 今天了结的：算了结盈亏。没有乘数的品种算不出金额（yuan 为 null），单独数，不当成 0
      const known = c.yuan !== null && c.yuan !== undefined && isFinite(c.yuan);
      if (typeof c.closeTs === "number" && tradingDay(c.closeTs) === day) {
        if (known) { realized += c.yuan; realizedN++; } else unknownN++;
      }
      // 没有乘数的品种算不出金额（yuan 为 null），不当成亏损
      if (c.yuan !== null && c.yuan !== undefined && c.yuan < 0 && c.closeTs <= nowMs && (lastLoss === null || c.closeTs > lastLoss)) lastLoss = c.closeTs;
    }
    return { sameDirHeld: same, openedToday: today, lastLossAgoMin: lastLoss === null ? null : Math.floor((nowMs - lastLoss) / 60000),
      realizedToday: E.pyRound(realized, 1), realizedN: realizedN, unknownN: unknownN };
  }

  /** 平仓结算：点数、金额（点数 × 乘数 × 手数）、拿了几分钟 */
  function closeCalc(p, exitPrice, mult, closeMs) {
    const pts = (exitPrice - p.price) * (p.dir === "long" ? 1 : -1);
    const lots = Number(p.lots) || 1;
    return {
      pts: E.pyRound(pts, 2),
      yuan: mult ? E.pyRound(pts * mult * lots, 1) : null,
      minutes: Math.max(0, Math.round((closeMs - p.ts) / 60000)),
    };
  }

  /**
   * 「这单最多亏 lossYuan 元」对应的止损价：点数 × 乘数 × 手数 = 金额，反推出来。多单在现价下方，空单在上方。
   * dec 是价格保留几位小数（跟着现价走）。没有乘数 / 现价 / 手数，或者算出来不在 0 以上，返回 null。
   * 它只是把金额换算成价位，不是从成交记录里统计出来的数。
   */
  function stopFor(lossYuan, dir, last, mult, lots, dec) {
    const loss = Number(lossYuan), l = Number(lots), m = Number(mult);
    if (!(loss > 0) || !(last > 0) || !(m > 0) || !(l > 0)) return null;
    const v = E.pyRound(dir === "short" ? last + loss / (m * l) : last - loss / (m * l), dec === undefined ? 2 : dec);
    return v > 0 ? v : null;
  }

  function flawOf(r, name) {
    return r && (r.flaws || []).filter(f => f.name === name)[0] || null;
  }

  /** 止损价被打到没有：没写止损价、没有行情都不算。多单现价 ≤ 止损、空单现价 ≥ 止损（等于也算到） */
  function stopHit(p, q) {
    if (!p || !(p.stop > 0) || !q || q.last === null || q.last === undefined) return false;
    return p.dir === "long" ? q.last <= p.stop : q.last >= p.stop;
  }

  /**
   * 一笔已了结的单，离场价相对止损线怎么样。没写止损 → null；
   * 返回「穿出止损线多少点」：小于 0 是还没到线就走了，等于 0 是正好平在止损价上，大于 0 是过了线才平。
   */
  function stopOutcome(c) {
    if (!c || !(c.stop > 0) || !(c.closePrice > 0)) return null;
    return E.pyRound(c.dir === "long" ? c.stop - c.closePrice : c.closePrice - c.stop, 2);
  }

  /**
   * 手动了结记录的几个事实数：笔数、金额合计（只算有乘数的品种，不含手续费）、赢的笔数、平均拿几分钟、
   * 拿过时间线的笔数、写了止损的笔数里离场价已经过线的笔数。只是把他自己登记的数字数一数，不下结论。
   */
  function closedStats(closed, cutMin) {
    const rows = (closed || []).filter(c => c && c.ts && c.closeTs);
    let yuanSum = 0, yuanN = 0, winN = 0, minSum = 0, lateN = 0, stopN = 0, overN = 0;
    for (const c of rows) {
      if (c.yuan !== null && c.yuan !== undefined) { yuanSum += c.yuan; yuanN++; if (c.yuan > 0) winN++; }
      const min = Math.max(0, (c.closeTs - c.ts) / 60000);
      minSum += min;
      if (cutMin > 0 && min >= cutMin) lateN++;
      const b = stopOutcome(c);
      if (b !== null) { stopN++; if (b > 0) overN++; }
    }
    return { n: rows.length, yuanSum: E.pyRound(yuanSum, 1), yuanN: yuanN, winN: winN,
      avgMin: rows.length ? Math.round(minSum / rows.length) : null, lateN: lateN, stopN: stopN, overN: overN };
  }

  /** 手里的单按最新价算的浮动盈亏合计（元）。没有行情的、没有乘数的算不出，单独记在 unknownN */
  function floatingSum(book, multOf, quotes) {
    let sum = 0, n = 0, unknownN = 0;
    for (const p of (book && book.open) || []) {
      const q = quotes && quotes[p.sym], mult = multOf ? multOf(p.sym) : null;
      if (!q || !(q.last > 0) || !mult) { unknownN++; continue; }
      sum += closeCalc(p, q.last, mult, 0).yuan;
      n++;
    }
    return { yuan: E.pyRound(sum, 1), n: n, unknownN: unknownN };
  }

  /**
   * 今天亏到停手线没有。停手线是用户在手机上自己设的金额（disc.daily_loss_max，元），不含手续费。
   * 口径：这个交易日里了结的单的合计盈亏 + 手里还拿着的单按最新价算的浮动盈亏——和电脑版的日亏停手一样，浮动也是钱。
   * 浮动会在上下两边来回穿线，所以有一把锁：opt.stopDay = { day } 记着「这个交易日已经到过线」，到过就一直算到了（当天有效）。
   * 没设停手线返回 null；否则返回各项数（hit：现在算不算到了；over：此刻的数过没过线）。
   * opt = { multOf: (sym) => 乘数|null, quotes, stopDay }
   */
  function lossState(book, disc, nowMs, opt) {
    const cap = Number(disc && disc.daily_loss_max);
    if (!(cap > 0)) return null;
    const o = opt || {};
    const s = posSummary(book, "", "", nowMs);
    const fl = floatingSum(book, o.multOf, o.quotes);
    const total = E.pyRound(s.realizedToday + fl.yuan, 1);
    const over = total <= -cap;
    return { cap: cap, day: tradingDay(nowMs), over: over, hit: over || !!(o.stopDay && o.stopDay.day === tradingDay(nowMs)),
      total: total, realized: s.realizedToday, realizedN: s.realizedN, floating: fl.yuan, floatingN: fl.n, unknownN: s.unknownN + fl.unknownN };
  }

  /** 停手线那条提醒怎么说：此刻过线是一种说法；浮动回到线内、但今天到过线，是另一种说法 */
  function lossText(ls) {
    const counted = `按手机上手动登记的单算（今天了结 ${ls.realizedN} 笔${ls.floatingN ? `、手里 ${ls.floatingN} 笔按最新价算浮动` : ""}），不含手续费` +
      (ls.unknownN ? `；另有 ${ls.unknownN} 笔没有行情或乘数，算不出` : "") + "。手机看不到期货通里的真实盈亏，没登记的不在里面";
    const parts = `了结 ${E.fmtYuan(ls.realized)}` + (ls.floatingN ? ` + 手里浮动 ${E.fmtYuan(ls.floating)}` : "") + ` = ${E.fmtYuan(ls.total)}`;
    if (!ls.over) return { text: `今天已经亏到过停手线（你定的 ${E.fmtYuan(-ls.cap)}）`,
      detail: `浮动盈亏会在上下两边来回走，到过线就算到了。现在合计 ${parts}。${counted}` };
    return { text: `今天已经亏到停手线：${parts}（你定的 ${E.fmtYuan(-ls.cap)}）`,
      detail: `${counted}。停手线是你自己定的规则，到了今天就不再开新仓` };
  }

  /**
   * 持仓提醒：止损价被打到、拿过时限、同向叠满、今天开到上限、亏到停手线。每条都带着对应那条过了统计检验的结论原文。
   * opts = { nameOf, quotes, rules, multOf, stopDay }。
   * 传了 quotes 才判「止损价到了」（现价穿过登记时写的止损价：多单 ≤ 止损，空单 ≥ 止损）——它排在最前面；
   * rules 是手机上自己设的规则（覆盖在 redline.discipline 之上，目前只有 daily_loss_max），multOf / stopDay 是算停手线要用的。
   */
  function positionAlerts(book, r, nowMs, opts) {
    const o = opts || {};
    const quotes = o.quotes || null;
    const out = [];
    const open = (book && book.open) || [];
    const consts = (r && r.consts) || {};
    const cut = consts.hold_cut_min || 30;
    const limit = consts.stack_limit || 3;
    const hold = flawOf(r, "拿得越久越亏"), stack = flawOf(r, "叠加同向仓位"), over = flawOf(r, "超量交易");
    const disc = Object.assign({}, (r && r.discipline) || {}, o.rules || {});
    const name = sym => (o.nameOf ? o.nameOf(sym) : sym);
    const dirTxt = p => (p.dir === "long" ? "多单" : "空单");
    for (const p of open) {
      if (!quotes || !stopHit(p, quotes[p.sym])) continue;
      out.push({ level: "red", kind: "stop", id: p.id, sym: p.sym,
        text: `${name(p.sym)}${dirTxt(p)}的止损价到了：现价 ${quotes[p.sym].last}，你登记的止损 ${p.stop}`,
        detail: "这是你开仓时自己写的价。手机挡不住下单，到线离场要你自己动手" });
    }
    for (const p of open) {
      const min = (nowMs - p.ts) / 60000;
      if (min >= cut) {
        out.push({ level: "red", kind: "hold", id: p.id,
          text: `${name(p.sym)}${dirTxt(p)}已经拿了 ${Math.floor(min)} 分钟`,
          detail: hold ? hold.antidote : `${cut} 分钟内没按预期走出来就离场` });
      }
    }
    const groups = new Map();
    for (const p of open) {
      const k = p.sym + "|" + p.dir;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(p);
    }
    for (const list of groups.values()) {
      if (list.length >= limit) {
        out.push({ level: "red", kind: "stack", text: `${name(list[0].sym)}同向已经叠了 ${list.length} 笔`,
          detail: stack ? stack.antidote : "不再加" });
      }
    }
    const dmax = Number(disc.daily_max_trades);
    if (dmax > 0) {
      const today = posSummary(book, "", "", nowMs).openedToday;
      if (today >= dmax) {
        out.push({ level: "red", kind: "over", text: `今天已开 ${today} 笔，到你自己定的上限 ${dmax} 笔`,
          detail: over ? over.antidote : "上限是你自己定的规则，到了就停" });
      }
    }
    const ls = lossState(book, disc, nowMs, { multOf: o.multOf, quotes: quotes, stopDay: o.stopDay });
    if (ls && ls.hit) out.push(Object.assign({ level: "red", kind: "loss" }, lossText(ls)));
    return out;
  }

  /**
   * 到价提醒。alerts = [{id, sym, side: "above"|"below", price, ts, fired?}]，只看还没触发过的。
   * 「涨到」= 最新价 ≥ price；「跌到」= 最新价 ≤ price（等于也算到）。
   * @returns 命中的那几条 [{id, sym, side, price, last}]
   */
  function priceAlertsHit(alerts, quotes) {
    const out = [];
    for (const a of alerts || []) {
      if (!a || !a.sym || !(a.price > 0) || a.fired) continue;
      const q = quotes && quotes[a.sym];
      if (!q || q.last === null || q.last === undefined) continue;
      if (a.side === "below" ? q.last <= a.price : q.last >= a.price) {
        out.push({ id: a.id, sym: a.sym, side: a.side === "below" ? "below" : "above", price: a.price, last: q.last });
      }
    }
    return out;
  }

  /**
   * @param input {{symbol: string, dir: "long"|"short", held: number, stop: number|null}}
   *   held：开仓时手里已有的同品种同向仓位数（3 代表「3 笔以上」）
   * @param ctx   {{hour: number, minute: number, redline: object|null, snap: object|null, sig: object|null,
   *                prefixOf: (sym: string) => string, multiplier: number|null,
   *                book: object|null（手机上登记的开/平仓）, nowMs: number,
   *                rules: object（手机上自己设的规则，目前只有 daily_loss_max「今天最多亏」元；覆盖在 redline.discipline 之上）,
   *                quotes: object, multOf: (sym) => 乘数|null, stopDay: {day}|null（算停手线用：手里单子的浮动、今天到没到过线）}}
   * @returns {{items: {level: string, title: string, detail: string}[], red: number, yellow: number,
   *            verdict: "red"|"yellow"|"green", summary: string}}
   */
  function runCheck(input, ctx) {
    const items = [];
    const add = (level, title, detail) => items.push({ level: level, title: title, detail: detail });
    const yuan = E.fmtYuan;
    const r = ctx.redline || null;
    const sym = input.symbol;
    const dir = input.dir === "short" ? "short" : "long";
    const dirTxt = dir === "long" ? "多" : "空";
    const otherTxt = dir === "long" ? "空" : "多";
    const v = r && r.symbols ? (r.symbols[sym] || r.symbols[ctx.prefixOf(sym) + "0"] || null) : null;
    const flaws = r ? r.flaws || [] : [];
    const flaw = name => flaws.filter(f => f.name === name)[0] || null;
    const snap = ctx.snap || null;

    // ① 品种判定（实录风控 G12）
    if (v && v.verdict === "停") {
      add("red", "品种判停", `${v.n} 笔合计 ${yuan(v.total_yuan)}（平均每笔 ${yuan(v.avg_yuan)}，是标准误的 ${Math.abs(v.t)} 倍）——你在这里是实亏，不是运气。实盘不做它`);
    } else if (v && v.verdict === "减") {
      add("yellow", "手数减半", `${v.n} 笔合计 ${yuan(v.total_yuan)}。手数减半，别因为「这次看准了」加回去`);
    } else if (v) {
      add("green", "品种没有踩线", `${v.n} 笔合计 ${yuan(v.total_yuan)}，既没判停也不用减半`);
    } else {
      add("info", "品种", "你的成交记录里没有它——没有数据，不下结论");
    }

    // ② 方向禁令
    if (v && v.dir_ban === dir) {
      const n = dir === "long" ? v.long_n : v.short_n;
      const y = dir === "long" ? v.long_yuan : v.short_yuan;
      add("red", `这个品种禁做${dirTxt}`, `${n} 笔${dirTxt}单合计 ${yuan(y)}，是标准误的 2 倍以上`);
    }

    // ③ 失血时段（G13）
    const bad = r && r.bad_hours ? r.bad_hours.filter(x => x.hour === ctx.hour)[0] : null;
    if (bad) {
      add("red", `${bad.hour}:00 是你最亏的钟点`, `${bad.n} 笔开仓合计 ${yuan(bad.total_yuan)}（平均每笔 ${yuan(bad.avg_yuan)}）。能不开就不开`);
    }

    // ④ 叠加同向仓位
    const stack = flaw("叠加同向仓位");
    const held = Math.max(0, Number(input.held) || 0);
    if (held >= 3) {
      add("red", "已有 3 笔以上同向仓，还要再加", stack ? stack.evidence : "同品种同向叠加，越叠越亏");
    } else if (held > 0) {
      add("yellow", `手里已有 ${held} 笔同向仓`, stack ? "要加仓只在浮盈的一侧加，并按总手数算风险" : "按总手数算风险");
    } else {
      add("green", "空手进场", stack ? stack.tag : "没有叠加仓位");
    }

    // ④b 今天开得够多了吗、是不是在冷静期里、今天亏到停手线没有——都只看手机上手动登记的开/平仓记录，没登记就不知道
    const disc = Object.assign({}, (r && r.discipline) || {}, ctx.rules || {});
    const sum = posSummary(ctx.book || null, sym, dir, ctx.nowMs === undefined ? Date.now() : ctx.nowMs);
    if (disc && Number(disc.daily_max_trades) > 0 && sum.openedToday >= Number(disc.daily_max_trades)) {
      const over = flaw("超量交易");
      add("red", `今天已开 ${sum.openedToday} 笔，到你自己定的上限 ${disc.daily_max_trades} 笔`, over ? over.antidote : "上限是你自己定的规则，到了就停");
    }
    // 今天亏到停手线（手机上自己设的金额）：到了是红灯；没到也把数摆出来。它不是统计出来的结论，是你自己定的规则
    const ls = lossState(ctx.book || null, disc, ctx.nowMs === undefined ? Date.now() : ctx.nowMs, { multOf: ctx.multOf, quotes: ctx.quotes, stopDay: ctx.stopDay });
    if (ls) {
      const t = lossText(ls);
      if (ls.hit) add("red", t.text, t.detail);
      else add("info", `今天合计 ${yuan(ls.total)}（${ls.floatingN ? `了结 ${yuan(ls.realized)} + 浮动 ${yuan(ls.floating)}` : `了结 ${yuan(ls.realized)}`}），停手线 ${yuan(-ls.cap)}`, t.detail.replace(/。停手线是你自己定的规则.*$/, ""));
    }
    if (disc && Number(disc.cooling_min) > 0 && sum.lastLossAgoMin !== null && sum.lastLossAgoMin < Number(disc.cooling_min)) {
      add("yellow", `冷静期内：上一笔亏损平仓才 ${sum.lastLossAgoMin} 分钟`,
        `这是你自己设的规则（亏损后 ${disc.cooling_min} 分钟内不再开）。历史上亏了马上再开的单子并不比赚了再开的更差，所以只按规则提醒，不给你贴「报复性交易」的标签`);
    }

    // ⑤ 止损：答不上来本身就是答案；答上来就折成金额
    const last = snap ? snap.last : null;
    const stop = Number(input.stop);
    if (!(stop > 0)) {
      add("yellow", "还没写止损价", "「到哪个价位认错」答不上来，本身就说明还没准备好。先把止损写成具体数字");
    } else if (!last) {
      add("info", `止损 ${stop}`, "没有现价，算不出距离");
    } else {
      const pts = dir === "long" ? last - stop : stop - last;
      if (pts <= 0) {
        add("yellow", "止损价放错了一侧", `${dirTxt}单的止损应该${dir === "long" ? "低于" : "高于"}现价 ${last}`);
      } else {
        const mult = ctx.multiplier || null;
        const perLot = mult ? `，按 ${mult} 元/点每手最多亏 ${Math.round(Math.abs(pts * mult)).toLocaleString("en-US")} 元` : "";
        add("green", `止损 ${stop}：距现价 ${E.pyRound(pts, 1)} 点（${E.fmt.sgn(pts / last * 100, 2)}%）${perLot}`,
          "到线无条件离场——止损是生存工具，不是盈利工具");
      }
    }

    // ⑥ 顺不顺资金方向、有没有踩进剧本里的危险动作（都来自电脑版 _warnings 的同一条规矩）
    if (snap) {
      const cap = snap.capital.state5;
      const regime = snap.regime.key;
      const c15 = snap.intraday.chg15m;
      if (dir === "long" && cap === "增仓下行") {
        add("yellow", "逆着资金方向", "日线增仓下行：新空在进场，此刻接多 = 和新空资金对赌，先让子弹飞");
      }
      if (dir === "short" && cap === "增仓上行") {
        add("yellow", "逆着资金方向", "日线增仓上行：新多在进攻，此刻做空 = 摸顶");
      }
      if (dir === "long" && (regime === "低位阴跌" || regime === "低位恐慌")) {
        add("red", "这是抄底", "低位不等于底部，空头仍在进攻时接多 = 逆资金方向；底部要等持仓出清 + 放量反攻确认");
      }
      if (dir === "long" && regime === "高位加速") {
        add("red", "这是追多", "高位急涨段入场 = 全区间最差盈亏比，买到的多半是主力的兑现盘");
      }
      if (dir === "long" && regime === "高位滞涨") {
        add("yellow", "想埋伏突破", "高位增仓滞涨的「突破」多数是诱多；真突破要缩量回踩 + 再放量增仓确认");
      }
      if (dir === "long" && regime === "趋势下行") {
        add("yellow", "逆势多单", "趋势下行里每一次反弹都是加空或空头离场的位置，你的多单就是对手盘");
      }
      if (dir === "short" && (regime === "趋势上行" || regime === "高位加速")) {
        add("yellow", "逆势摸顶", "趋势上行的终点无法预知，空单是被趋势碾压的那一边");
      }
      if (dir === "short" && regime === "低位恐慌") {
        add("yellow", "追空在踩踏末端", "恐慌加速段追空，是全区间最差的盈亏比；反弹一触即发");
      }
      if (dir === "long" && snap.intraday.state === "增仓下行" && c15 !== null && c15 < -0.2) {
        add("yellow", "日内空头正在进攻", `15 分钟 ${E.fmt.sgn(c15, 2)}% 且增仓下行：此刻接多 = 挡在新空资金的路上`);
      }
      if (dir === "short" && snap.intraday.state === "增仓上行" && c15 !== null && c15 > 0.2) {
        add("yellow", "日内新多正在进场", `15 分钟 ${E.fmt.sgn(c15, 2)}% 且增仓上行：此刻做空 = 挡在新多资金的路上`);
      }
      // ⑦ 和散户挤在同一边（陷阱指数高的时候，人多的方向就是危险的方向）
      const trap = snap.parties.retail.trap_risk;
      if (trap >= 60 && ((dir === "long" && cap === "增仓上行") || (dir === "short" && cap === "增仓下行"))) {
        add("yellow", "和人群挤在同一边", `散户陷阱指数 ${trap}/100，而你要做的正是大家正在追的方向——人群的热度不是入场理由`);
      }
      // ⑧ 引擎方向
      const sig = ctx.sig;
      if (sig && sig.direction !== "watch" && sig.direction !== dir && sig.confidence >= 60) {
        add("yellow", `引擎看${otherTxt}`, `方向研判是${otherTxt}（置信 ${sig.confidence}/100）：${sig.evidence[0] || ""}`);
      }
    }

    // ⑨ 拿单纪律（过了统计检验的两条，原样带上）
    const hold = flaw("拿得越久越亏");
    if (hold) add("info", "拿单时间上限", hold.antidote);
    const big = flaw("亏大赚小");
    if (big) add("info", "单笔亏损上限", big.antidote);

    const red = items.filter(x => x.level === "red").length;
    const yellow = items.filter(x => x.level === "yellow").length;
    let verdict, summary;
    if (red) {
      verdict = "red";
      summary = `红灯 ×${red}：这个单今天不开。每一条后面都有你自己的成交数字。`;
    } else if (yellow) {
      verdict = "yellow";
      summary = `黄灯 ×${yellow}：没有硬伤，但别加码——最小手数、止损先挂。`;
    } else {
      verdict = "green";
      summary = "绿灯：品种、方向、叠加、止损都没踩到你的历史红线。按计划做，到线就走。";
    }
    return { items: items, red: red, yellow: yellow, verdict: verdict, summary: summary };
  }

  // ---------------------------------------------------------------- 记错了能改、能撤

  /**
   * 改一笔登记：开仓价、手数、方向（登记晚了、手数点错了、方向选反了）。填得不对就原样退回并说明原因，不动原来的。
   * 方向改了之后，原来的止损价多半落在错的一侧（多单的止损要低于现价）——还在对的那一侧就留着，错了就清掉，让人重填。
   * 没有现价就判断不了，先留着。@returns {{ok: boolean, why: string, pos: object|null, stopCleared: boolean}}
   */
  function editPosition(p, patch, last) {
    const price = Number(patch && patch.price), lots = Number(patch && patch.lots), dir = patch && patch.dir;
    if (!(price > 0)) return { ok: false, why: "开仓价没填对：要填一个大于 0 的数", pos: null, stopCleared: false };
    if (!Number.isInteger(lots) || lots < 1) return { ok: false, why: "手数没填对：要填 1 或更大的整数", pos: null, stopCleared: false };
    const out = Object.assign({}, p, { price: price, lots: lots, dir: dir === "short" ? "short" : "long" });
    let stopCleared = false;
    if (out.stop > 0 && last > 0 && (out.dir === "long" ? out.stop >= last : out.stop <= last)) { out.stop = null; out.stopTs = 0; stopCleared = true; }
    return { ok: true, why: "", pos: out, stopCleared: stopCleared };
  }

  /** 撤销了结：一条已了结的记录还原成手里的单——去掉平仓那几项，开仓时间、价、止损、手数都是开仓时的。认不全的记录返回 null */
  function reopenClosed(c) {
    if (!c || !c.id || !c.sym || !(c.ts > 0) || !(c.price > 0)) return null;
    const p = {};
    for (const k of ["id", "sym", "dir", "price", "stop", "lots", "ts", "stopTs"]) if (c[k] !== undefined) p[k] = c[k];
    return p;
  }

  // ---------------------------------------------------------------- 没盯着的时候（切到后台、断网、App 没开着）

  const pad2 = n => (n < 10 ? "0" : "") + n;
  const hm = ms => { const d = S.bjDate(ms); return pad2(d.getHours()) + ":" + pad2(d.getMinutes()); };
  const mdhm = ms => { const d = S.bjDate(ms); return pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) + " " + hm(ms); };
  /** 按北京时间的日历日算是不是同一天 */
  const sameDay = (a, b) => Math.floor((a + 8 * 3600000) / 86400000) === Math.floor((b + 8 * 3600000) / 86400000);
  const dayText = (ms, ref) => (sameDay(ms, ref) ? hm(ms) : mdhm(ms));

  /**
   * 行情停更了没有。盯着的品种（自选、手里的单、到价提醒）正在交易时，太久没拿到新行情就得明说——
   * 价格停在屏幕上不动，人看不出是「没变」还是「没拿到」。
   * o = { qTs：上次拿到行情的时刻（从没拿到过就不判）, failing：上一次拉取是不是失败了, pollMs：现在多久拉一次,
   *       watching：有没有正在交易的品种要盯, wakeMs：App 刚回到前台的时刻 }
   * 刚回到前台的 5 秒内不判（第一个请求还没回来，别闪一下）。拉失败过的 20 秒就算停更（一次超时 + 余量）；
   * 没失败只是慢的，等三个拉取周期。休市时没有要盯的，不判。
   * @returns {null|{ageMs: number, failing: boolean}}
   */
  function quoteStale(o, nowMs) {
    const now = nowMs === undefined ? Date.now() : nowMs;
    if (!o || !(o.qTs > 0) || !o.watching) return null;
    if (o.wakeMs > 0 && now - o.wakeMs < 5000) return null;
    const ageMs = now - o.qTs;
    const limit = o.failing ? 20000 : 20000 + (o.pollMs > 0 ? o.pollMs : 8000) * 3;
    return ageMs >= limit ? { ageMs: ageMs, failing: !!o.failing } : null;
  }

  function durText(ms) {
    const t = Math.max(0, Math.floor(ms / 1000));
    if (t >= 3600) return Math.floor(t / 3600) + " 小时 " + pad2(Math.floor(t % 3600 / 60)) + " 分";
    return t < 60 ? t + " 秒" : Math.floor(t / 60) + " 分 " + pad2(t % 60) + " 秒";
  }

  /** 停更那条提示的两行字：第一行说停了多久，第二行说上次什么时候拿到的、现在有什么看不到。err 是这次失败的原因（没有就传空） */
  function staleText(s, qTs, err) {
    const d = S.bjDate(qTs);
    return { head: "行情停更 " + durText(s.ageMs),
      sub: "上次 " + hm(qTs) + ":" + pad2(d.getSeconds()) + " 拿到行情" + (err ? "（" + err + "）" : "") +
        "。屏幕上的价格是旧的：止损到没到、到价提醒，这会儿都看不到" };
  }

  /**
   * 没盯着的那段时间（fromMs 到 toMs）里，价格碰没碰到过哪条线——拿 1 分钟线补查。
   * levels = [{ id, sym, side: "below"|"above", price, since }]：side 是从哪一边碰到（多单的止损是「跌到」，空单是「涨到」）；
   * since 是这条线什么时候定下的，定下之前就走完的那几分钟不算。
   * minuteOf = sym → [{ ts, high, low }]，ts 是分钟线的标签（这一分钟的结束时刻，毫秒）。
   * 一根分钟线覆盖 [ts − 1 分钟, ts)，和窗口有交集、且最低价 ≤ 线（跌到）/ 最高价 ≥ 线（涨到）就算碰到过；报最深的那一分钟。
   * 分钟线拿不到、或者不够长（窗口前头那段没有线），就只是查不到——不说「没碰到过」。
   * @returns 碰到过的 [{ id, sym, side, price, ext, at }]：ext 是那一分钟的最低 / 最高价，at 是那一分钟的起点
   */
  function gapHits(levels, minuteOf, fromMs, toMs) {
    const out = [];
    for (const lv of levels || []) {
      if (!lv || !lv.sym || !(lv.price > 0)) continue;
      const start = Math.max(fromMs, lv.since > 0 ? lv.since : 0);
      const rows = (typeof minuteOf === "function" ? minuteOf(lv.sym) : null) || [];
      let best = null;
      for (const b of rows) {
        if (!b || !(b.ts > 0)) continue;
        if (b.ts <= start || b.ts - 60000 >= toMs) continue;   // 窗口开始前就走完的、窗口结束之后才开始的那一根都不算
        const x = lv.side === "below" ? b.low : b.high;
        if (typeof x !== "number") continue;
        if ((lv.side === "below" ? x <= lv.price : x >= lv.price) && (best === null || (lv.side === "below" ? x < best.ext : x > best.ext))) {
          best = { at: b.ts - 60000, ext: x };
        }
      }
      if (best) out.push({ id: lv.id, sym: lv.sym, side: lv.side === "above" ? "above" : "below", price: lv.price, ext: best.ext, at: best.at });
    }
    return out;
  }

  /**
   * 补查结果怎么说。x 来自 gapHits，带上这条线是谁的（止损线加 dir: "long"|"short"）；
   * opt = { nameOf, last：现在的价（没有就不提）, from, to：没盯着的那段时间 }
   */
  function gapText(x, opt) {
    const o = opt || {};
    const name = o.nameOf ? o.nameOf(x.sym) : x.sym;
    const below = x.side !== "above";
    const hasWin = o.from > 0 && o.to > 0;   // 那段时间的起止没传，就只说哪一分钟碰到的
    const win = hasWin ? dayText(o.from, o.to) + " 到 " + (sameDay(o.from, o.to) ? hm(o.to) : mdhm(o.to)) : "";   // 同一天只写钟点，跨了天带上月日
    const when = hasWin ? dayText(x.at, o.to) : mdhm(x.at);
    const span = `没盯着的那段时间${hasWin ? `（${win}）` : ""}里`;
    const now = o.last > 0 ? "，现在 " + o.last : "";
    const extTxt = `${when} 那一分钟${below ? "最低" : "最高"} ${x.ext}`;
    const limit = "按分钟线看，一分钟以内的更极端价格看不到";
    if (x.dir) {
      const outside = o.last > 0 && (x.dir === "long" ? o.last <= x.price : o.last >= x.price);
      return { text: `${name}${x.dir === "long" ? "多" : "空"}单的止损 ${x.price} 到过线：${extTxt}${now}`,
        short: `${name}的止损到过线`,
        detail: `${span}，1 分钟线的${below ? "最低" : "最高"}价碰到了你登记的止损线` +
          (o.last > 0 ? (outside ? "，现在还在止损线外面" : "，现在在止损线里面") : "") + `。这是你自己写的价，那会儿没在盯着，怎么处理要你自己拿主意。${limit}` };
    }
    return { text: `⏰ ${name} ${below ? "跌到过" : "涨到过"} ${x.price}：${extTxt}${now}`,
      short: `${name}${below ? "跌到过" : "涨到过"} ${x.price}`,
      detail: `${span}，1 分钟线碰到了这条提醒价，提醒用掉了。${limit}` };
  }

  /**
   * 补查里哪些线没查成。「没查成」和「没碰到」是两回事：前者是这段时间没人看过，得让人知道，好自己去对成交。
   *   noRows：这个品种的分钟线没拿到新的（拉失败，或者拉下来的比窗口还旧）；
   *   tooLong：没盯着的那段时间太长，前头那段的分钟线已经不在了（新浪只给最近三个交易日左右）——
   *            手里最早的一根线比窗口开始晚了十分钟以上，中间那一段就是空白（差一两分钟不算：开盘前那几分钟本来就没有线）。
   * 只看窗口的前头够不够得着：紧挨着「回来」那一刻的最后几根可能还没出，由半分钟后的第二遍去补，不算没查成。
   * 判定和 gapHits 同一个口径（一根分钟线覆盖 [ts − 1 分钟, ts)；since 之后才开始算）。
   * @returns { noRows: [品种代码], tooLong: [品种代码] }（各自去重）
   */
  function gapUnchecked(levels, minuteOf, fromMs, toMs) {
    const noRows = [], tooLong = [];
    for (const lv of levels || []) {
      if (!lv || !lv.sym || !(lv.price > 0)) continue;
      const start = Math.max(fromMs, lv.since > 0 ? lv.since : 0);
      const rows = (typeof minuteOf === "function" ? minuteOf(lv.sym) : null) || [];
      if (!rows.length) {
        if (!noRows.includes(lv.sym)) noRows.push(lv.sym);
        continue;
      }
      if (rows[0].ts - 60000 - start > 10 * 60000 && !tooLong.includes(lv.sym)) tooLong.push(lv.sym);
    }
    return { noRows: noRows, tooLong: tooLong };
  }

  /**
   * 「没查成」怎么说。x = { miss: "norows" | "toolong", syms, why }（why 是 K 线拿不到的原因，没有就传空）；
   * opt = { nameOf, from, to }。不下「没碰到」的结论：只说这段时间没人看过。
   */
  function gapMissText(x, opt) {
    const o = opt || {};
    const syms = (x && x.syms) || [];
    const names = syms.map(s => (o.nameOf ? o.nameOf(s) : s)).join("、");
    const hasWin = o.from > 0 && o.to > 0;
    const win = hasWin ? dayText(o.from, o.to) + " 到 " + (sameDay(o.from, o.to) ? hm(o.to) : mdhm(o.to)) : "";
    const back = `回到 App 后本该拿 1 分钟线补查没盯着的那段时间${hasWin ? `（${win}）` : ""}里止损线、提醒价到没到过`;
    const tail = "到没到过线不知道——这不是「没碰到过」，请自己对一下那段时间的成交。";
    if (x && x.miss === "toolong") {
      return { text: `没盯着的那段时间太长，${names}只查了后一段`,
        short: `${names}有一段没查成`,
        detail: `${back}，但这段时间太长，${names}前头那几天的 1 分钟线新浪已经不提供了（只有最近三个交易日左右）。${tail}` };
    }
    return { text: `没盯着的那段时间没查成：${names}的分钟线拿不到`,
      short: `${names}的补查没做成`,
      detail: `${back}，但${names}的分钟线拿不到${x && x.why ? "（" + x.why + "）" : ""}，这一遍什么都没对上。${tail}` };
  }

  // ------------------------------------------------------------ K 线拿不到时，别让旧的分析冒充新的

  /** 上一次算出来过了这么久还没更新，就算「旧的」：正常一分钟重算一次，偶尔失败也是几十秒内补上；过了五分钟还在用旧的，是 K 线真拿不到了 */
  const STALE_ANALYSIS_MS = 5 * 60000;
  /** K 线最近两分钟里失败过才算「这会儿拿不到」：再早的失败多半早就恢复了 */
  const KFAIL_FRESH_MS = 120000;

  /**
   * 这个品种手里这份分析是不是旧的：正在交易、上一次算出来已经过了好几分钟、而且 K 线这会儿拿不到。
   * o = { snapTs：这份分析是什么时候算的, kFailTs：K 线最近一次失败的时刻, active：这个品种现在在不在交易 }
   * 不在交易的不算——收盘后盘面不动，收盘前算的那份一直有效。
   * @returns { ageMs }｜null
   */
  function staleAnalysis(o, nowMs) {
    const now = nowMs === undefined ? Date.now() : nowMs;
    if (!o || !o.active || !(o.snapTs > 0) || !(o.kFailTs > 0)) return null;
    if (now - o.kFailTs >= KFAIL_FRESH_MS) return null;
    const ageMs = now - o.snapTs;
    return ageMs >= STALE_ANALYSIS_MS ? { ageMs: ageMs } : null;
  }

  /**
   * 「K 线没更新」那条提示的两行字。
   * o = { names：分析是旧的的品种名, oldestTs：其中最早的一份是什么时候算的, why：K 线拿不到的原因,
   *       name：品种页里正在看的品种（在名单里时单独说它）, snapTs：它的那份分析是什么时候算的 }
   * 一行说谁的、多旧，一行说原因和「哪些是旧的、哪些还是实的」。
   */
  function staleKText(o, nowMs) {
    const oo = o || {};
    const names = (oo.names || []).filter(Boolean);
    if (!names.length) return null;
    const why = oo.why ? "（" + oo.why + "）" : "";
    if (oo.name && names.includes(oo.name) && oo.snapTs > 0) {
      return { head: oo.name + "的分析是旧的",
        sub: `这份是 ${hm(oo.snapTs)} 算的，之后没再算出来：K 线拿不到${why}。价格是实时的；下面的资金方向、图上的 K 线没跟上` };
    }
    const more = names.length > 3 ? " 等 " + names.length + " 个" : "";
    return { head: "K 线没更新，这几个品种的分析是旧的",
      sub: `最早的一份是 ${hm(oo.oldestTs)} 算的（${names.slice(0, 3).join("、")}${more}），之后没再算出来：K 线拿不到${why}。价格是实时的；卡片上的资金方向、图上的 K 线没跟上` };
  }

  return { runCheck: runCheck, tradingDay: tradingDay, posSummary: posSummary, closeCalc: closeCalc, positionAlerts: positionAlerts, priceAlertsHit: priceAlertsHit,
    stopHit: stopHit, stopOutcome: stopOutcome, closedStats: closedStats, floatingSum: floatingSum, lossState: lossState, lossText: lossText, stopFor: stopFor,
    quoteStale: quoteStale, staleText: staleText, gapHits: gapHits, gapText: gapText, gapUnchecked: gapUnchecked, gapMissText: gapMissText,
    staleAnalysis: staleAnalysis, staleKText: staleKText, STALE_ANALYSIS_MS: STALE_ANALYSIS_MS, KFAIL_FRESH_MS: KFAIL_FRESH_MS,
    editPosition: editPosition, reopenClosed: reopenClosed };
});
