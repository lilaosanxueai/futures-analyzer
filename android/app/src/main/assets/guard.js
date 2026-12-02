/*
 * 散户之盾 · 手机独立版 —— 开仓前自检（纯函数，无 IO）
 *
 * 电脑版的闸门（app._entry_gate）读得到真实持仓、当日盈亏、冷静期；手机读不到。这里改用
 * 「用户自己填的四项 + 他成交历史的统计结论（redline.json）+ 当前盘面快照」做一遍人工闸门。
 * 规矩与电脑版一致：每条判定后面都要有他自己的数字；数据里没有的不判（没有记录的品种不下结论）；
 * 金额一律说元，跨品种不比点数。它是提醒，不是拦截——手机挡不住下单。
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./engine.js"));
  else root.SzdGuard = factory(root.SzdEngine);
})(typeof globalThis !== "undefined" ? globalThis : this, function (E) {
  "use strict";

  /**
   * @param input {{symbol: string, dir: "long"|"short", held: number, stop: number|null}}
   *   held：开仓时手里已有的同品种同向仓位数（3 代表「3 笔以上」）
   * @param ctx   {{hour: number, minute: number, redline: object|null, snap: object|null, sig: object|null,
   *                prefixOf: (sym: string) => string, multiplier: number|null}}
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
      add("red", "已有 3 笔以上同向仓，还要再加",
        (stack ? stack.evidence + "——越叠越亏" : "同品种同向叠加，越叠越亏"));
    } else if (held > 0) {
      add("yellow", `手里已有 ${held} 笔同向仓`, stack ? "要加仓只在浮盈的一侧加，并按总手数算风险" : "按总手数算风险");
    } else {
      add("green", "空手进场", stack ? stack.tag : "没有叠加仓位");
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
        add("yellow", "逆势多单", "趋势下行里每一次反弹都是主力加空的位置，你的多单就是对手盘");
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

  return { runCheck: runCheck };
});
