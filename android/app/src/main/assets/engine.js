/*
 * 散户之盾 · 手机独立版 —— 四方心理博弈引擎
 *
 * psychology.py 的 JS 移植（纯计算、无 IO），外加 app.py 的方向研判 _signal_from_snapshot。
 * 与 Python 逐函数对应。两处差异是故意的：
 *   ① 产业资本里的「供需实况修正」、信号里的「席位」「供需温度计」票——手机版没有这两项数据源，不实现；
 *   ② Python 里会直接抛异常的个别空值分支（None 参与格式化）这里按 0 处理。
 *
 * 数值细节：Python 的 round() 是四舍六入五成双，f-string 的 {x} 输出的是 repr(float)；
 * 为了同一份行情两边算出一字不差的结果，这里都照着实现（android/test_parity.py 负责对拍）。
 * 改了 psychology.py / _signal_from_snapshot 之后要同步改这里。
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.SzdEngine = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  let D = null; // data.json：剧本 / 人性定律 / 信号权重 / 外盘映射
  function setData(d) { D = d; }

  // ------------------------------------------------------------ 数值与格式化（对齐 Python）

  /** _f：转数字；空串 / 非数 / NaN / Infinity → null */
  function f(v) {
    if (v === null || v === undefined || v === "") return null;
    const x = Number(v);
    return Number.isFinite(x) ? x : null;
  }

  /** 分钟线标签（"2026-12-04 21:01:00"，北京时间、这一分钟的结束时刻）→ 它属于哪个交易日（"2026-12-07"）。
   *  和 psychology._minute_trading_day 逐字对应：晚上 20:00 起归下一个工作日，周五夜盘、周六凌晨归下周一。
   *  新浪的标签是日历时间：周五 21:00 以后的线标周五、零点以后的线标周六，其实是同一个交易日。
   *  认不出日期的照旧拿标签的前 10 位当键。 */
  const DAY_MS = 86400000;
  function tradingDayOf(dt) {
    const s = String(dt || "");
    const m = s.slice(0, 10).match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return s.slice(0, 10);
    const first = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
    if (first.getUTCFullYear() !== +m[1] || first.getUTCMonth() !== +m[2] - 1 || first.getUTCDate() !== +m[3]) return s.slice(0, 10);
    let day = first.getTime();
    if (s.slice(11, 16) >= "20:00") day += DAY_MS;
    while ((new Date(day).getUTCDay() + 6) % 7 >= 5) day += DAY_MS;
    return new Date(day).toISOString().slice(0, 10);
  }

  /** 钟点在不在「刚开盘的第一个小时」里：日盘 9 点那一个小时、夜盘 21 点那一个小时。这一小时里的高低点是开盘区间，
   *  不算「打穿前低 / 前高」。以前只按 >= "10:00" 判：夜盘刚开盘那一小时算不进去，跨零点的品种零点以后的高地点又被整段漏掉。 */
  function inOpeningHour(t) {
    if (t >= "21:00") return t < "22:00";
    return "03:00" <= t && t < "10:00";
  }

  /** 分钟线属于交易日的哪一节：夜盘（20:00 起到次日 03:00 之前，跨零点不换）记 N，日盘记 D。没有夜盘的品种全是 D */
  function sessionOf(dt) {
    const s = String(dt || "");
    const hm = s.slice(11, 16);
    return tradingDayOf(s) + (hm >= "20:00" || hm < "03:00" ? "N" : "D");
  }

  /** 最后一根分钟线所在的「这一节」的线：夜盘 21:00 起、日盘 09:00 起，跨零点不换 */
  function rowsOfSession(rows) {
    const key = sessionOf(rows[rows.length - 1].datetime);
    return rows.filter(r => sessionOf(r.datetime) === key);
  }

  function sum(arr) {
    // Python 3.12+ 的 sum() 对浮点用 Neumaier 补偿求和（不是逐项直接相加），这里照做，否则末位会差
    let s = 0, c = 0;
    for (const item of arr) {
      const x = s + item;
      if (Math.abs(s) >= Math.abs(item)) c += (s - x) + item;
      else c += (item - x) + s;
      s = x;
    }
    return s + c;
  }

  // Python 的 round(x, n) 和 f"{x:.nf}" / format(x, "g") 都是在 double 的**精确值**上四舍六入五成双，
  // 不是「先乘 10^n 再看小数部分」。这里把 double 拆成「尾数 × 2^指数」的精确分数，用 BigInt 精确舍入。
  const _f64 = new Float64Array(1);
  const _u32 = new Uint32Array(_f64.buffer);

  /** |x| × 10^n 四舍六入五成双 → [x 是否为负, 结果整数 BigInt] */
  function roundUnits(x, n) {
    _f64[0] = Math.abs(x);
    const hi = _u32[1], lo = _u32[0];
    const expBits = (hi >>> 20) & 0x7ff;
    let mant = (BigInt(hi & 0xfffff) << 32n) | BigInt(lo);
    let e2 = -52;
    if (expBits === 0) e2 = -1074;
    else { mant |= 1n << 52n; e2 += expBits - 1023; }
    let num = mant * 10n ** BigInt(n), den = 1n;
    if (e2 >= 0) num <<= BigInt(e2);
    else den <<= BigInt(-e2);
    const q = num / den, twice = (num - q * den) * 2n;
    const k = twice > den || (twice === den && q % 2n === 1n) ? q + 1n : q;
    return [x < 0 || Object.is(x, -0), k];
  }

  /** Python round(x, n) */
  function pyRound(x, n) {
    if (n === undefined) n = 0;
    if (!Number.isFinite(x)) return x;
    const r = roundUnits(x, n);
    return (r[0] ? -1 : 1) * Number(r[1]) / Math.pow(10, n);
  }

  /** |x| 四舍六入五成双到 n 位小数的数字串（带小数点，不带符号） */
  function fxDigits(x, n) {
    const k = roundUnits(x, n)[1].toString();
    if (n === 0) return k;
    const s = k.padStart(n + 1, "0");
    return s.slice(0, -n) + "." + s.slice(-n);
  }

  function _sign(x, plus) {
    return x < 0 || Object.is(x, -0) ? "-" : plus ? "+" : "";
  }

  /** f"{x:.{n}f}" */
  function fx(x, n) {
    return _sign(x, false) + fxDigits(x, n);
  }

  /** f"{x:+.{n}f}" */
  function sgn(x, n) {
    return _sign(x, true) + fxDigits(x, n);
  }

  /** f"{x:+d}" */
  function sgnInt(x) {
    return _sign(x, true) + Math.trunc(Math.abs(x));
  }

  /** format(x, "g")：6 位有效数字，去掉尾零，指数 < -4 或 ≥ 6 走科学计数 */
  function g6(x) {
    if (x === 0) return "0";
    const ax = Math.abs(x);
    let e = Math.floor(Math.log10(ax));
    let ds;
    if (e > 5) {
      // 大数：整数部分取前 6 位有效数字（四舍六入五成双）
      const K = roundUnits(ax, 0)[1];
      const L = K.toString().length;
      const p = 10n ** BigInt(L - 6);
      const q = K / p, twice = (K - q * p) * 2n;
      ds = (twice > p || (twice === p && q % 2n === 1n) ? q + 1n : q).toString();
      e = L - 1;
    } else {
      ds = roundUnits(ax, 5 - e)[1].toString();
    }
    if (ds.length > 6) { e += 1; ds = (BigInt(ds) / 10n).toString(); } // 9.99999 → 10.0000 进位
    let s;
    if (e < -4 || e >= 6) {
      s = (ds[0] + "." + ds.slice(1)).replace(/\.?0+$/, "")
        + "e" + (e < 0 ? "-" : "+") + String(Math.abs(e)).padStart(2, "0");
    } else {
      const d = 5 - e;
      s = d > 0 ? ds.padStart(d + 1, "0") : ds;
      if (d > 0) s = (s.slice(0, -d) + "." + s.slice(-d)).replace(/0+$/, "").replace(/\.$/, "");
    }
    return _sign(x, false) + s;
  }

  /** str(float)：整数带 .0，|x| < 1e-4 或 ≥ 1e16 走科学计数（指数至少两位） */
  function pyStr(x) {
    if (x === null || x === undefined) return "None";
    if (typeof x !== "number") return String(x);
    if (Number.isInteger(x) && Math.abs(x) < 1e16) return _sign(x, false) + Math.abs(x).toFixed(0) + ".0";
    const ax = Math.abs(x);
    if (ax !== 0 && (ax < 1e-4 || ax >= 1e16)) {
      return _sign(x, false) + ax.toExponential().replace(/e([+-])(\d)$/, "e$10$2");
    }
    return String(x);
  }

  function group3(k) {
    return k.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  }

  /** f"{x:+,.0f}" / f"{x:,.0f}"：千分位 */
  function thousands(x, signed) {
    return _sign(x, signed) + group3(roundUnits(x, 0)[1]);
  }

  /** app._fmt_yuan：+1,234 / -567 元 */
  function fmtYuan(v) {
    if (v === null || v === undefined) return "--";
    const s = group3(roundUnits(v, 0)[1]);
    if (v < 0) return "-" + s + " 元";
    return (v > 0 ? "+" : "") + s + " 元";
  }

  // ------------------------------------------------------------ 基础统计

  function ma(vals, n) {
    if (vals.length < n) return null;
    return sum(vals.slice(-n)) / n;
  }

  function trendStats(daily) {
    // 趋势与位置统计（只用价格与量仓，不涉及任何指标语言）
    const rows = daily.slice(-120).filter(r => f(r.close));
    const closes = rows.map(r => f(r.close));
    const out = {
      last: null, pct60: null, hi60: null, lo60: null, chg5: null, chg20: null,
      ma20: null, ma20_prev: null, ma20_rising: null, above_ma20: null, bias: "flat",
    };
    if (closes.length < 25) return out;
    const n = closes.length;
    const last = closes[n - 1];
    out.last = last;
    const win60 = n >= 60 ? closes.slice(-60) : closes;
    const hi60 = Math.max.apply(null, win60), lo60 = Math.min.apply(null, win60);
    out.pct60 = pyRound(win60.filter(c => c <= last).length / win60.length * 100, 1);
    out.hi60 = pyRound(hi60, 2);
    out.lo60 = pyRound(lo60, 2);
    if (n >= 6 && closes[n - 6]) out.chg5 = pyRound((last / closes[n - 6] - 1) * 100, 2);
    if (n >= 21 && closes[n - 21]) out.chg20 = pyRound((last / closes[n - 21] - 1) * 100, 2);
    const m20 = ma(closes, 20), m20p = ma(closes.slice(0, -3), 20);
    out.ma20 = m20 ? pyRound(m20, 2) : null;
    out.ma20_prev = m20p ? pyRound(m20p, 2) : null;
    if (m20 && m20p) out.ma20_rising = m20 > m20p;
    if (m20) out.above_ma20 = last > m20;
    // 大势偏向：位置+斜率+动量三票表决
    let votes = 0;
    if (out.above_ma20) votes += 1; else if (out.above_ma20 === false) votes -= 1;
    if (out.ma20_rising) votes += 1; else if (out.ma20_rising === false) votes -= 1;
    if ((out.chg20 || 0) > 1) votes += 1; else if ((out.chg20 || 0) < -1) votes -= 1;
    out.bias = votes >= 2 ? "up" : votes <= -2 ? "down" : "flat";
    return out;
  }

  /**
   * 资金博弈（日线级）：价/量/持仓三要素的八状态矩阵 + 中期资金流向（psychology.capital_flow）。
   * priceChg5：价格按主力合约自己的日线算时由 analyze 传进来；不传就用这里的收盘价算。
   * rollBars：连续合约最近 rollBars 根走完的日线是现在这个合约的（见 sinceRoll；null / undefined = 不知道）——持仓只在这一段里比。
   * total：daily 里的持仓、成交量已经是全品种所有月份合约加起来的（totalSeries）——没有换月那一跳，不按换月截段
   */
  function capitalFlow(daily, priceChg5, rollBars, total) {
    const rows = daily.slice(-60).filter(r => f(r.close) && f(r.volume) !== null);
    const out = {
      state5: null, price_chg5: null, oi_chg5: null, oi_trend20: null,
      vol_ratio: null, score: 0, bias: "中性", factors: [],
    };
    if (rows.length < 21) return out;
    const n = rows.length;
    const closes = rows.map(r => f(r.close));
    const vols = rows.map(r => f(r.volume) || 0);
    const holds = rows.filter(r => f(r.hold) !== null).map(r => f(r.hold));
    out.price_chg5 = priceChg5 !== null && priceChg5 !== undefined ? priceChg5
      : (closes[n - 6] ? pyRound((closes[n - 1] / closes[n - 6] - 1) * 100, 2) : null);

    if (!holds.length || sum(holds) === 0 || sum(vols) === 0) {
      // 外盘数据源无持仓/成交量：降级为价格动量
      out.factors.push("（数据源无持仓量，资金判断仅基于价格动量）");
      return out;
    }

    // 量能比只看走完的日线（最近 60 根）：照行情起的那一根（live）今天的量还没走完，算进去会把它压低一到两成，
    // 还会把窗口里一根走完的日线挤出去。算在持仓之前——刚换月那几天持仓类统计暂停，量能比照给
    const doneVols = daily.filter(r => !r.live && f(r.close) && f(r.volume) !== null).map(r => f(r.volume) || 0);
    const v5 = sum(doneVols.slice(-5)) / 5, v60 = sum(doneVols.slice(-60)) / 60;
    out.vol_ratio = v60 ? pyRound(v5 / v60, 2) : null;

    const holdAll = rows.map(r => f(r.hold) || 0);
    // 换月保护：主连日线在主力合约切换日持仓会跳变（常 >40%），只用跳变点之后的同合约连续段。
    // 全品种合计没有换月这一跳，只拿它当数据不全的保险（哪个月份合约的日线缺了一段，合计会凭空少一截）
    let segStart = 0;
    for (let i = holdAll.length - 1; i > 0; i--) {
      const a = holdAll[i], b = holdAll[i - 1];
      if (a > 0 && b > 0 && Math.abs(a / b - 1) > 0.4) { segStart = i; break; }
    }
    if (rollBars !== null && rollBars !== undefined && !total) {
      // 知道换月是哪一根（sinceRoll）：那一根之前的持仓是老合约的。新浪的连续合约跟着持仓量最大的月份合约走，
      // 换过来那天持仓凭空多一截（2026-12-13 数过 48 个品种 220 个交易日里的 372 次换月：中位 +28%，最小的 +4%）——
      // 上面只认跳过 40% 的，多数换月认不出来，换月后 5 天里「5 日持仓」读的其实是这一跳
      // （12-11 的棉花写 +17.68%，全品种所有月份加起来是 +1.83%；豆粕 +14.62% 对 +1.45%）。
      // 0 也是一个答案（换月那天：主连的日线还没换成新合约），所以不能写成 if (rollBars)
      const nDone = rows.filter(r => !r.live).length;
      segStart = Math.max(segStart, nDone - rollBars);
    }
    const seg = holdAll.slice(segStart);
    if (seg.length < 6) {
      out.factors.push(total
        ? `（全品种持仓近日有一次超过 40% 的跳变，像是数据不全，持仓类统计暂停）`
        : `（主力合约近期换月（连续段仅 ${seg.length} 日），持仓类统计暂停）`);
      out.state5 = null;
      return out;
    }
    const lastH = seg[seg.length - 1];
    // 持仓拥挤度：当前持仓在近 60 日的百分位
    if (lastH > 0) {
      out.oi_pct = pyRound(holdAll.filter(h => h <= lastH).length / holdAll.length * 100, 1);
    }
    // 5 日持仓：和「5 日涨跌」一样比 5 个交易日之前（6 个点）。以前取最后 5 个点、只比了 4 个交易日
    const win5 = seg.slice(-6);
    out.oi_chg5 = win5[0] ? pyRound((win5[win5.length - 1] - win5[0]) / win5[0] * 100, 2) : null;
    if (seg.length >= 21 && seg[seg.length - 21]) {
      out.oi_trend20 = pyRound((lastH - seg[seg.length - 21]) / seg[seg.length - 21] * 100, 2);
    } else if (seg[0]) {
      out.oi_trend20 = pyRound((lastH - seg[0]) / seg[0] * 100, 2);
    }

    const p5 = out.price_chg5, o5 = out.oi_chg5;
    if (p5 !== null && o5 !== null) {
      const up = p5 > 0.3, adding = o5 > 0.3;
      if (adding && up) {
        out.state5 = "增仓上行";
        out.factors.push(`5日涨 ${sgn(p5, 2)}% 且增仓 ${sgn(o5, 1)}%：新多资金主动进攻，趋势有真金背书`);
      } else if (adding && !up) {
        out.state5 = "增仓下行";
        out.factors.push(`5日跌 ${sgn(p5, 2)}% 且增仓 ${sgn(o5, 1)}%：新空资金进场施压，勿急接飞刀`);
      } else if (!adding && up) {
        out.state5 = "减仓上行";
        out.factors.push(`5日涨 ${sgn(p5, 2)}% 但减仓 ${sgn(o5, 1)}%：空头回补推涨，主力并未积极做多，涨势质量存疑`);
      } else {
        out.state5 = "减仓下行";
        out.factors.push(`5日跌 ${sgn(p5, 2)}% 且减仓 ${sgn(o5, 1)}%：多头止损离场，空头获利兑现，跌势近尾声区`);
      }
    }
    if (out.oi_trend20 !== null && Math.abs(out.oi_trend20) >= 3) {
      out.factors.push(
        `20日持仓${out.oi_trend20 > 0 ? "增" : "减"} ${fx(Math.abs(out.oi_trend20), 1)}%：` +
        `中期资金${out.oi_trend20 > 0 ? "持续进场（博弈升级）" : "逐步撤离（博弈降温）"}`);
    }
    if (out.vol_ratio !== null) {
      if (out.vol_ratio >= 1.5) out.factors.push(`量能为60日均量 ${pyStr(out.vol_ratio)} 倍：明显放量，关注度高`);
      else if (out.vol_ratio <= 0.7) out.factors.push(`量能仅为60日均量 ${pyStr(out.vol_ratio)} 倍：缩量，存量博弈`);
    }

    // 资金评分（-100~+100）：方向与持续性的粗刻度
    let score = 0;
    if (out.state5 === "增仓上行") score += 40;
    else if (out.state5 === "增仓下行") score -= 40;
    else if (out.state5 === "减仓上行") score += 10;
    else if (out.state5 === "减仓下行") score -= 10;
    if (out.oi_trend20 !== null) score += Math.max(-20, Math.min(20, out.oi_trend20 * 2));
    out.score = Math.trunc(pyRound(Math.max(-100, Math.min(100, score)), 0));
    out.bias = score >= 40 ? "多头资金主导" : score >= 15 ? "偏多"
      : score <= -40 ? "空头资金主导" : score <= -15 ? "偏空" : "资金分歧/中性";
    return out;
  }

  const hiOf = r => f(r.high) || f(r.close);
  const loOf = r => f(r.low) || f(r.close);
  const volOf = r => f(r.volume) || 0;

  /**
   * 行情里的最高最低并进这个交易日的当日区间：返回 [高, 低]，不该并就返回 null（和 psychology._quote_day_range 逐字对应）。
   * 分钟线是每分钟抓几次快照拼出来的，极值总会漏掉一两个 tick，急跌急涨那几分钟还滞后几十秒（2026-12-11 13:34 的甲醇：
   * 行情最低 3135，分钟线 3145）。行情是逐笔的，和页头的最高 / 最低是同一组数。
   * 三个前提：①行情的最后一笔和分钟线是同一个合约（差得超过 0.5% 的是换月那会儿）；②行情的最后一笔就落在这个交易日里；
   * ③每一头最多宽 1%。行情里没有日期 / 最高最低就不并
   */
  function quoteDayRange(day, last, hi, lo, quote) {
    if (!quote) return null;
    const qLast = f(quote.last), qHi = f(quote.high), qLo = f(quote.low);
    if (!qLast || !qHi || !qLo || qHi < qLo || !last) return null;
    if (Math.abs(qLast / last - 1) > 0.005) return null;
    if (tradingDayOf(String(quote.date === undefined || quote.date === null ? "" : quote.date) + " " + String(quote.time === undefined || quote.time === null ? "" : quote.time)) !== day) return null;
    return [qHi <= hi * 1.01 ? Math.max(hi, qHi) : hi, qLo >= lo * 0.99 ? Math.min(lo, qLo) : lo];
  }

  /** 行情的最后一笔属于哪个交易日；行情里没有日期 / 时间返回 null */
  function quoteDay(quote) {
    if (!quote || !quote.date || !quote.time) return null;
    return tradingDayOf(quote.date + " " + quote.time);
  }

  /** 行情里的昨结就是上一根走完的日线的结算价 → 行情和日线是同一个月份合约。换月那天对不上
   *  （2026-12-11 的 PTA：分钟线从 21:01 那一根起是 TA2703，日线到 12-11 还是 TA2701；新合约昨结 5964，老合约结算 6086） */
  function sameContract(settle, prevSettle) {
    const s = f(settle), p = f(prevSettle);
    return s !== null && p !== null && s > 0 && Math.abs(p / s - 1) <= 0.001;
  }

  /** 行情所在交易日之前、已经走完的日线。认不出行情的交易日返回 [] */
  function completedDaily(daily, day) {
    return day ? daily.filter(r => String(r.date === undefined || r.date === null ? "" : r.date).slice(0, 10) < day) : [];
  }

  /** 日线只到昨收（新浪当天这一根收盘之后才放）：交易日里把行情照成「今天这一根」接在后面，行情阶段、资金状态才跟着盘面走。
   *  返回 [日线, 接上去的那一根 / null, 是不是正在换月]（psychology.with_live_bar）。
   *  不接的两种：行情的交易日不比日线最后一根新（当天这一根已经放出来了）；行情和日线不是同一个合约（换月那天，
   *  接上去等于把两个合约的价差算成今天的涨跌）——这时第三项是 true */
  function withLiveBar(daily, quote) {
    const rows = daily.filter(r => f(r.close) !== null);
    const day = quoteDay(quote), last = quote ? f(quote.last) : null;
    if (!rows.length || day === null || last === null) return [daily, null, false];
    const lastDate = String(rows[rows.length - 1].date === undefined || rows[rows.length - 1].date === null ? "" : rows[rows.length - 1].date).slice(0, 10);
    if (day <= lastDate) return [daily, null, false];
    if (!sameContract(rows[rows.length - 1].settle, quote.prev_settle)) return [daily, null, true];
    const orLast = k => { const v = f(quote[k]); return v === null ? last : v; };
    const live = { date: day, open: orLast("open"), high: orLast("high"), low: orLast("low"), close: last,
      volume: f(quote.volume) || 0, hold: f(quote.position), settle: null, live: true };
    return [rows.concat([live]), live, false];
  }

  /**
   * 主力合约（连续合约背后那个月份合约）自己的日线，接上今天这一根；用不了返回 null，analyze 照旧按连续合约算（psychology._own_series）。
   * 用不了的三种：没给 / 不到 25 根；比连续合约的日线旧（最后一根不是同一天，两份不是同一个新鲜度）；
   * 行情和它不是同一个合约（withLiveBar 认为在换月：认错了合约，或者数据错位）
   */
  function ownSeries(ownDaily, daily, quote) {
    if (!ownDaily) return null;
    const rows = ownDaily.filter(r => f(r.close) !== null);
    const cont = daily.filter(r => !r.live && f(r.close) !== null);
    if (rows.length < 25 || !cont.length) return null;
    const dayOf = r => String(r.date === undefined || r.date === null ? "" : r.date).slice(0, 10);
    if (dayOf(rows[rows.length - 1]) < dayOf(cont[cont.length - 1])) return null;
    const res = withLiveBar(rows, quote);
    return res[2] ? null : res[0];
  }

  /**
   * 连续合约最近有几根走完的日线和主力合约自己的日线一模一样——就是换月后的第几根（psychology._since_roll）。
   * 新浪的连续合约是「持仓量最大的那个月份合约」的原样照抄：换过来之后两份日线是同一份，换过来之前连续合约那边是老合约的
   *（收盘价、持仓量都不同）。换月那天行情已经是新合约、连续合约的日线还是老合约的 → 0。
   * 两边最后一根的日期对不上（哪一边的数据旧了）返回 null，不下结论。只看走完的 bar
   */
  function sinceRoll(daily, own) {
    const dayOf = r => String(r.date === undefined || r.date === null ? "" : r.date).slice(0, 10);
    const a = daily.filter(r => !r.live);
    let b = own.filter(r => !r.live);
    if (!a.length || !b.length) return null;
    const lastDate = dayOf(a[a.length - 1]);
    b = b.filter(r => dayOf(r) <= lastDate);
    if (!b.length || dayOf(b[b.length - 1]) !== lastDate) return null;
    let k = 0;
    for (let i = a.length - 1, j = b.length - 1; i >= 0 && j >= 0; i--, j--) {
      if (dayOf(a[i]) !== dayOf(b[j]) || f(a[i].close) !== f(b[j].close) || f(a[i].hold) !== f(b[j].hold)) break;
      k++;
    }
    return k;
  }

  /**
   * 全品种合计的「日线」：每一根的持仓、成交量是这个品种所有月份合约当天加起来的（调用方算好放在 tot.rows 里），
   * 开高低收照连续合约的（资金那一节只用到成交量、持仓量；5 日涨跌由 analyze 传主力合约自己的）。
   * 今天盘中的合计（tot.position，各月份合约此刻的持仓加起来）接成今天这一根——合计不分合约，换月那天照样接得上。
   * 返回 [日线, 接没接今天这一根]；用不了返回 null，analyze 照旧按连续合约算（psychology._tot_series）。
   * 用不了的四种：没给 / 不到 21 根；比连续合约的日线旧（最后一根不是同一天）；最近 61 根里有哪一天的合计缺着
   */
  function totalSeries(tot, daily, quote) {
    const rows = tot ? tot.rows : null;
    const base = daily.filter(r => !r.live && f(r.close) !== null);
    if (!rows || !rows.length || rows.length < 21 || !base.length) return null;
    const dayOf = r => String(r.date === undefined || r.date === null ? "" : r.date).slice(0, 10);
    const by = {};
    for (const r of rows) by[dayOf(r)] = r;
    const out = [];
    for (const r of base.slice(-61)) {
      const t = by[dayOf(r)];
      const h = t ? f(t.hold) : null;
      if (h === null) return null;
      out.push(Object.assign({}, r, { hold: h, volume: (t && f(t.volume)) || 0 }));
    }
    const day = quoteDay(quote), last = quote ? f(quote.last) : null, pos = tot ? f(tot.position) : null;
    if (day !== null && last !== null && pos !== null && pos > 0 && day > dayOf(out[out.length - 1])) {
      out.push({ date: day, open: last, high: last, low: last, close: last,
        volume: f(tot.volume) || 0, hold: pos, settle: null, live: true });
      return [out, true];
    }
    return [out, false];
  }

  /** 每一根分钟线上「主力 + 次主力」两个合约的持仓（没给 minute2 就是主力自己的）。次主力哪一分钟没有线，就沿用它上一根的持仓
   *  （没有成交持仓不会变）；一开头就没有的，拿它第一根的持仓往前补，不然它第一根出现的时候持仓凭空多一截 */
  function minuteOi(rows, minute2) {
    if (!minute2 || !minute2.length) return rows.map(r => f(r.position));
    const by2 = {};
    for (const r of minute2) if (r.datetime !== undefined && r.datetime !== null) by2[String(r.datetime)] = f(r.position);
    const extra = [];
    let last2 = null, seen = false;
    for (const r of rows) {
      const v = by2[String(r.datetime)];
      if (v !== undefined && v !== null) { last2 = v; seen = true; }
      extra.push(seen ? last2 : null);
    }
    const first = extra.find(x => x !== null) || 0;
    return rows.map((r, i) => { const p = f(r.position); return p === null ? null : p + (extra[i] === null ? first : extra[i]); });
  }

  function intradayFlow(minute, quote, minute2) {
    // 日内量价仓结构（博弈的即时战场）：区间分位/短时动能/日内八状态/量能比。quote = 实时行情，有就把它的最高最低并进当日区间
    // minute2 = 持仓第二大的那个月份合约的分钟线（只用到时间和持仓）：给了的话，持仓的变化按「主力 + 它」两个合约加起来算（minuteOi）。
    // 为什么：换月的时候主力往次主力移仓，只看主力自己的 15 分钟持仓会把移仓读成「减仓」——2026-12-17 拿 48 个品种最近 8 节逐分钟数过，
    // 换月里的品种 25%~38% 的时刻方向和两个合约一起算的不一样（PVC 38%、铅 38%、锌 36%、焦煤 36%），离换月远的不到 4%
    const out = {
      day_high: null, day_low: null, pos_pct: null, vwap: null, vwap_dev: null,
      chg5m: null, chg15m: null, chg30m: null, pos_chg15: null, pos_chg30: null,
      state: null, vol_ratio: null, streak: 0,
    };
    const rows = minute.filter(r => f(r.close));
    const n = rows.length;
    if (n < 20) return out;
    // 两套窗口，各有各的用处：
    //   交易日（夜盘归次日、跨零点不换日）——当日高低、区间分位、均价、量能比。和分时图、行情里的当日高低同一个口径；
    //     按日历日取的话，晚上把走完的日盘算进「今天」，跨零点的品种零点以后又把 21 点以后那一段丢掉
    //   当前这一节（夜盘 21:00 起 / 日盘 09:00 起）——时段节奏、日内模式、陷阱检测。这些规则看的是「这一节自己的走势结构」
    //     （开盘区间、早盘、V 反）；日盘里要是把前一段夜盘也接进来，早盘假跌破、V 反这些就都认不出来了
    const day = tradingDayOf(rows[n - 1].datetime);
    let today = rows.filter(r => tradingDayOf(r.datetime) === day);
    if (today.length < 5) today = rows.slice(-240);
    let sess = rowsOfSession(rows);
    if (sess.length < 5) sess = rows.slice(-240);
    const last = f(rows[n - 1].close);
    out.day_high = Math.max.apply(null, today.map(hiOf));
    out.day_low = Math.min.apply(null, today.map(loOf));
    const merged = quoteDayRange(day, last, out.day_high, out.day_low, quote === undefined ? null : quote);
    if (merged) { out.day_high = merged[0]; out.day_low = merged[1]; }
    const rng = out.day_high - out.day_low;
    out.pos_pct = rng > 0 ? pyRound((last - out.day_low) / rng * 100, 1) : 50.0;
    const vsum = sum(today.map(volOf));
    if (vsum) {
      out.vwap = pyRound(sum(today.map(r => f(r.close) * volOf(r))) / vsum, 2);
      out.vwap_dev = pyRound((last / out.vwap - 1) * 100, 2);
    }

    const chg = k => (n >= k && f(rows[n - k].close)) ? pyRound((last / f(rows[n - k].close) - 1) * 100, 2) : null;
    out.chg5m = chg(6);
    out.chg15m = chg(16);
    out.chg30m = chg(31);

    const pos = minuteOi(rows, minute2);
    const posNow = pos[n - 1];
    const p15 = n >= 16 ? pos[n - 16] : null;
    const p30 = n >= 31 ? pos[n - 31] : null;
    if (posNow !== null && p15 !== null) out.pos_chg15 = pyRound(posNow - p15);
    if (posNow !== null && p30 !== null) out.pos_chg30 = pyRound(posNow - p30);

    // 量能比：近15分钟均量 vs 当日均量
    const volsDay = today.map(volOf);
    const avgDay = sum(volsDay) / Math.max(1, volsDay.length);
    const avg15 = sum(rows.slice(-15).map(volOf)) / 15;
    out.vol_ratio = avgDay > 0 ? pyRound(avg15 / avgDay, 2) : null;

    // 连续同向分钟线（情绪惯性的直观刻度）
    const lastR = rows[n - 1];
    if (lastR.close && lastR.open) {
      const d = f(lastR.close) >= f(lastR.open) ? 1 : -1;
      let streak = 0;
      for (let i = n - 1; i >= 0; i--) {
        const r = rows[i];
        if (!(r.close && r.open)) break;
        if ((f(r.close) >= f(r.open) ? 1 : -1) === d) streak++;
        else break;
      }
      out.streak = d > 0 ? streak : -streak;
    }

    // 日内八状态
    const c15 = out.chg15m, pc15 = out.pos_chg15;
    if (c15 !== null && pc15 !== null) {
      if (c15 > 0.03 && pc15 > 0) out.state = "增仓上行";
      else if (c15 > 0.03 && pc15 < 0) out.state = "减仓上行";
      else if (c15 < -0.03 && pc15 > 0) out.state = "增仓下行";
      else if (c15 < -0.03 && pc15 < 0) out.state = "减仓下行";
      else out.state = "量价均衡";
    }

    // 日内超短增强：时段节奏谱 + 模式识别（按当前这一节）
    out.rhythm = sessionRhythm(sess, out);
    out.pattern = intradayPattern(sess, out, last);
    return out;
  }

  function sessionRhythm(today, intra) {
    // 时段节奏谱：把当日切成 30 分钟块，找最大波动/最大量能/方向翻转的时段
    if (today.length < 30) return null;
    const blocks = new Map();
    for (const r of today) {
      const dt = String(r.datetime || "");
      if (dt.length < 16) continue;
      // 分钟线标的是结束时刻：11:30 那一根走的是 11:29–11:30，算 11:00 起的那一块
      //（按标签切的话，11:30、15:00、23:00、02:30 各剩最后一根单独成块，方向只看那一分钟，白多出最多 2 次翻转）。
      // 取余是给跨零点那一根（标 00:00，走的是 23:59–24:00）用的，不然算成 −1 点
      const t = (Number(dt.slice(11, 13)) * 60 + Number(dt.slice(14, 16)) - 1 + 1440) % 1440;
      const h = Math.floor(t / 60);
      const key = (h < 10 ? "0" : "") + h + ":" + (t % 60 < 30 ? "00" : "30");
      if (!blocks.has(key)) blocks.set(key, []);
      blocks.get(key).push(r);
    }
    if (!blocks.size) return null;
    const stats = [];
    // 按交易日里的先后排：跨零点的夜盘，21 点那几块在最前、零点以后的接着、日盘在后
    //（按钟点字符串排会把 21 点的块甩到最后，「方向翻转」的次数会数错）
    const hourOf = k => Number(k.slice(0, 2));
    for (const key of Array.from(blocks.keys()).sort((a, b) => (hourOf(a) >= 20 ? hourOf(a) - 24 : hourOf(a)) - (hourOf(b) >= 20 ? hourOf(b) - 24 : hourOf(b)))) {
      const rs = blocks.get(key);
      if (!rs.length) continue;
      const rng = Math.max.apply(null, rs.map(hiOf)) - Math.min.apply(null, rs.map(loOf));
      const vol = sum(rs.map(volOf));
      const direction = f(rs[rs.length - 1].close) >= f(rs[0].open) ? 1 : -1;
      stats.push({ t: key, range: pyRound(rng, 1), vol: Math.trunc(vol), dir: direction });
    }
    if (!stats.length) return null;
    let maxR = stats[0], maxV = stats[0];
    for (const b of stats) {
      if (b.range > maxR.range) maxR = b;
      if (b.vol > maxV.vol) maxV = b;
    }
    let flips = 0;
    for (let i = 1; i < stats.length; i++) if (stats[i].dir !== stats[i - 1].dir) flips++;
    const totalRange = (intra.day_high || 0) - (intra.day_low || 0);
    // 换向次数 = 块数 − 1。满 4 块才下判断：翻转占到七成以上叫频繁，三成以下叫趋势（每半小时的方向延续得久，不管走了几段），其余适中。
    // 以前写死「≥ 4 次就是震荡市」——2026-12-08 拿 16 个品种 3 个交易日的真实分钟线回放，日盘走完 45 节里 41 节
    // 都成了「震荡市」；2 小时夜盘最多 3 次翻转，一节都叫不到。用整数比不用小数，和电脑版算出来一位不差
    const n = stats.length;
    let judge = "";
    if (n >= 4) judge = flips * 10 >= (n - 1) * 7 ? "频繁=震荡市" : flips * 10 <= (n - 1) * 3 ? "少=趋势" : "适中";
    const parts = [];
    if (totalRange) parts.push(`${maxR.t} 时段波动最大（${pyStr(maxR.range)}点，占总波幅${fx(maxR.range / totalRange * 100, 0)}%）`);
    if (judge) parts.push(`方向翻转 ${flips} 次（${judge}）`);
    else if (flips) parts.push(`方向翻转 ${flips} 次`);
    return {
      blocks: stats,
      best_block: maxR.t,
      best_range: maxR.range,
      range_pct: totalRange ? pyRound(maxR.range / totalRange * 100, 0) : null,
      heaviest: maxV.t,
      flips: flips,
      label: parts.join("；"),
    };
  }

  function intradayPattern(today, intra, last) {
    // 日内超短模式识别：V 反 / 开盘驱动 / VWAP 衰减 / 尾盘异动
    if (today.length < 30 || !intra.vwap) return null;
    const openPrice = f(today[0].open);
    // V 反看的是这一节自己的高低（intra 里的日内高低按交易日算，可能来自前一段夜盘）
    const dayHi = Math.max.apply(null, today.map(hiOf)), dayLo = Math.min.apply(null, today.map(loOf)), vwap = intra.vwap;
    const out = { tag: null, evidence: "", action: "" };
    // V 反：盘中大跌后从低点反弹超半程
    if (dayLo && dayHi && openPrice) {
      const bounce = last - dayLo, drop = openPrice - dayLo;
      if (drop > 0 && bounce > drop * 0.6 && last < openPrice) {
        out.tag = "V-reversal";
        out.evidence = `开盘 ${pyStr(openPrice)} → 低点 ${pyStr(dayLo)}（跌 ${fx(drop, 0)} 点）→ 现价 ${pyStr(last)}（反弹 ${fx(bounce / drop * 100, 0)}%）`;
        out.action = "V 反确认需站上 VWAP；未上 VWAP 的反弹=空头回补陷阱";
      }
    }
    // 开盘驱动：早盘 9 点 / 10 点那半小时贡献了全天六成以上的波幅。文档里一直写的是「>60%」，代码里这个条件丢了——
    // 2026-12-08 拿 16 个品种 3 个交易日的真实分钟线回放，只看「最大的一块在早盘」的话，日盘 53% 的时刻都挂着这一条，加上六成是 27%。
    // 「早盘」只认 8–10 点的块——跨零点的夜盘零点以后也有「00:00 / 01:00 / 02:00」这样的块名，那不是早盘
    const rhythm = intra.rhythm || {};
    const bestHour = Number(String(rhythm.best_block || "00:00").slice(0, 2));
    const pct = rhythm.range_pct == null ? 0 : rhythm.range_pct;
    if (!out.tag && rhythm.best_block && String(rhythm.best_block).endsWith("00") && bestHour >= 8 && bestHour <= 10 && pct >= 60) {
      const best = (rhythm.blocks || []).filter(b => b.t === rhythm.best_block)[0];
      out.tag = "Open-Drive";
      out.evidence = `早盘 ${rhythm.best_block} 贡献 ${fx(pct, 0)}% 波幅` + (best && best.dir ? `（方向：${best.dir > 0 ? "涨" : "跌"}）` : "");
      // 「全天方向早盘已定、午后多为回抽」是经验说法。回放 3 个交易日 42 节，这样的 10 节里 6 节早盘和全天同向——样本小，只说观察
      out.action = "开盘驱动日：早盘一段走完了大半波幅，全天方向多和它同向（回放过 3 个交易日，这样的 10 节里 6 节同向；样本小，不当定论）";
    }
    // VWAP 衰减：多次触碰 VWAP 无法穿越
    if (!out.tag && intra.vwap_dev !== null && Math.abs(intra.vwap_dev) < 0.15
        && intra.chg15m !== null && intra.chg15m * (last > vwap ? 1 : -1) < 0) {
      out.tag = "VWAP-Fade";
      out.evidence = `现价 ${pyStr(last)} 贴 VWAP ${pyStr(vwap)}（偏离 ${sgn(intra.vwap_dev, 2)}%）但 15 分钟动能 ${sgn(intra.chg15m, 2)}% 反向`;
      out.action = "VWAP 衰减模式：反复触碰不破=中枢吸/抛，突破方向即日内主方向";
    }
    // 尾盘异动：最后 30 分钟的每分钟均量到了之前每分钟均量的 2.5 倍以上。
    // 以前拿最后 30 根的总量去比每分钟均量——正常也有 30 倍，2026-12-08 拿黄金真实的分钟线回放，7 个时刻里 6 个都挂着这一条
    if (!out.tag && today.length >= 30) {
      const tail = today.slice(-30);
      const tailVol = sum(tail.map(volOf));
      const bodyVol = sum(today.slice(0, -30).map(volOf));
      if (bodyVol > 0 && tailVol / tail.length / (bodyVol / Math.max(1, today.length - 30)) > 2.5) {
        const direction = f(tail[tail.length - 1].close) > f(tail[0].open) ? "拉升" : "下杀";
        out.tag = "Late-Spike";
        out.evidence = `尾盘 30 分钟每分钟均量到之前 2.5 倍以上，方向${direction}`;
        out.action = "尾盘异动：次日开盘惯性延续概率高，注意隔夜跳空方向";
      }
    }
    return out.tag ? out : null;
  }

  // ------------------------------------------------------------ 行情阶段判定

  function regime(ts, cap) {
    const pct = ts.pct60, chg5 = ts.chg5;
    const oi5 = cap.oi_chg5;
    const vr = cap.vol_ratio;
    const bias = ts.bias || "flat";
    if (pct === null) return "区间震荡";
    const c5 = chg5 || 0;
    if (pct >= 85 && c5 >= 3) return "高位加速";
    if (pct >= 78 && Math.abs(c5) < 1.5 && (oi5 || 0) >= 2) return "高位滞涨";
    if (pct >= 70 && c5 <= -2) return "高位回落";
    if (pct <= 15 && c5 <= -3) return "低位恐慌";
    if (pct <= 25 && c5 < -1 && (oi5 === null || oi5 === undefined || oi5 > -2)) return "低位阴跌";
    if (pct <= 30 && (vr || 0) >= 1.3 && c5 >= 1) return "低位企稳";
    if (pct <= 30 && Math.abs(c5) < 1.5) return bias === "down" ? "低位阴跌" : "区间震荡";
    if (bias === "up" && c5 > -2) return "趋势上行";
    if (bias === "down" && c5 < 2) return "趋势下行";
    return "区间震荡";
  }

  function cycleStage(ts, cap) {
    // 用价格分位 × 持仓拥挤度 × 增减仓组合，定位当前处于博弈生命周期的哪一段
    const oiPct = cap.oi_pct;
    const p = ts.pct60;
    const st = cap.state5;
    const chg20 = ts.chg20 || 0;
    if (p === null || oiPct === null || oiPct === undefined || !st) return { stage: "观察期", desc: "数据不足，周期定位待定" };
    if (p >= 65 && oiPct >= 70 && (st === "减仓上行" || st === "减仓下行")) {
      return { stage: "出货退潮期", desc: "价格高位 + 持仓从峰值回落：主力兑现进行中，趋势进入倒计时，每一次反弹都是撤退窗口" };
    }
    if (p >= 60 && st === "增仓下行") return { stage: "高位转空期", desc: "高位增仓下行：新空进场 + 高位多头踩踏，反转结构基本成立" };
    if (p >= 60 && st === "增仓上行") return { stage: "主升博弈期", desc: "高位仍有新多进场：趋势未死，但接力棒正从主力传向情绪盘" };
    if (oiPct >= 75 && Math.abs(chg20) < 3) return { stage: "洗盘对峙期", desc: "持仓高位横盘：多空主力对峙，谁先认输谁就当燃料；突破方向需持仓与量能共同表决" };
    if (p <= 35 && oiPct <= 35) {
      if (st === "增仓上行") return { stage: "启动吸筹期", desc: "价格与关注度双低 + 新多开始进场：周期最早的启动信号，可信度取决于增仓的持续性" };
      return { stage: "冰点吸筹期", desc: "价格与持仓双低：无人问津，恰是耐心资金建仓的温床（等持仓缓增确认）" };
    }
    if (p <= 35 && st === "减仓下行") return { stage: "出清末期", desc: "低位减仓下跌：多头陆续缴械，筹码在换手；反转要等新资金进场信号，不是「跌够了」" };
    if (p <= 35 && st === "增仓下行") return { stage: "空头压制期", desc: "低位仍在增仓下行：空头还没吃饱，接多 = 挡在新空资金的路上" };
    if (st === "增仓上行" && p < 60) return { stage: "趋势展开期", desc: "中低位增仓上行：新多进攻，趋势展开中，回踩是常态而非反转" };
    return { stage: "观察期", desc: "各要素未形成典型周期结构，等资金表态" };
  }

  // ------------------------------------------------------------ 陷阱检测

  function detectTraps(minute, ts, cap, intra, regimeKey) {
    // 用当日分钟线 + 持仓结构检测具体陷阱形态。返回 [{type, name, evidence, note}]
    const traps = [];
    const add = (t, evidence, note) => traps.push({ type: t, name: D.trap_names[t], evidence: evidence, note: note });
    let last = ts.last;
    const rows = minute.filter(r => f(r.close));
    if (rows.length) {
      // 陷阱看的是当前这一节自己的走势结构（开盘区间、日内前低前高），不把前一段夜盘接进来——
      // 那样日盘里的「早盘假跌破」「V 反」就都认不出来了（2026-12-08 拿 16 个品种的日盘回放对过）
      const today = rowsOfSession(rows);
      const m = today.length;
      // 陷阱判定统一用日内最新成交价（ts.last 是日线收盘，与分钟线口径不一致）。
      // 放在「这一节满 30 根」的外面：刚开盘那半小时还不到 30 根，整数关口那一项以前拿的是日线收盘价
      if (m && last) last = f(today[m - 1].close) || last;
      if (m >= 30 && last) {
        const nowT = String(today[m - 1].datetime || "").slice(11, 16);
        const dayHigh = Math.max.apply(null, today.map(hiOf));
        const dayLow = Math.min.apply(null, today.map(loOf));
        let hiI = 0, loI = 0;
        for (let i = 1; i < m; i++) {
          if (hiOf(today[i]) > hiOf(today[hiI])) hiI = i;
          if (loOf(today[i]) < loOf(today[loI])) loI = i;
        }
        const hiT = String(today[hiI].datetime || "").slice(11, 16);
        const loT = String(today[loI].datetime || "").slice(11, 16);
        const opens = f(today[0].open) || f(today[0].close);
        const ir = today.slice(0, 30);
        const irHigh = Math.max.apply(null, ir.map(hiOf));
        const irLow = Math.min.apply(null, ir.map(loOf));
        const volSpike = (idx, ratio) => {
          if (ratio === undefined) ratio = 1.8;
          const vols = [];
          for (let j = Math.max(0, idx - 5); j < idx; j++) vols.push(volOf(today[j]));
          return vols.length > 0 && volOf(today[idx]) > (sum(vols) / vols.length) * ratio;
        };

        // T1 扫损：日内前低/前高被放量打穿后快速收回（止损被一笔收割）。刚开盘第一个小时里的高低点是开盘区间，不算
        if (!inOpeningHour(loT) && (last / dayLow - 1) * 100 >= 0.35 && volSpike(loI)) {
          add("sweep_low",
            `${loT} 放量打穿 ${g6(dayLow)} 后收回，现价 ${g6(last)}（低点距开盘 -${fx((1 - dayLow / opens) * 100, 2)}%）`,
            "打穿关键低点又快速收回 = 大概率一笔大单扫掉了下方扎堆的止损，随后收回——追空的和割肉的同时被收割");
        }
        if (!inOpeningHour(hiT) && (1 - last / dayHigh) * 100 >= 0.35 && volSpike(hiI)) {
          add("sweep_high",
            `${hiT} 放量冲高 ${g6(dayHigh)} 后回落，现价 ${g6(last)}（高点距开盘 +${fx((dayHigh / opens - 1) * 100, 2)}%）`,
            "冲高打穿上方止损/触发追涨后快速回落 = 典型上影扫损：追多盘被留在山顶");
        }
        // T2 假突破：突破开盘区间后明显跌回
        if (dayHigh > irHigh && last < irHigh && (1 - last / dayHigh) * 100 > 0.35) {
          add("fake_break_up",
            `日内高点 ${g6(dayHigh)} 曾上破开盘区间上沿 ${g6(irHigh)}，现价已跌回区间内（${g6(last)}）`,
            "冲高跌回 + 若持仓未同步大增 = 诱多：突破追入盘此刻被套，区间上沿是收割线而非支撑线");
        }
        if (dayLow < irLow && last > irLow && (last / dayLow - 1) * 100 > 0.35) {
          add("fake_break_down",
            `日内低点 ${g6(dayLow)} 曾跌破开盘区间下沿 ${g6(irLow)}，现价已收回区间内（${g6(last)}）`,
            "打穿收回 + 若伴随放量长下影 = 打掉割肉盘后收回：跌破追空者被反手收割，下方「支撑破了」是错觉");
        }
        // T3 双杀：日内高低点显著分离、两条腿差不多长。后两个条件是 2026-12-11 那个暴跌日补的：那天 16 个核心品种里 5 个
        //（原油 / PTA / 甲醇 / 黄金 / 白银）开盘第一根冲了一下就是全天的最高，之后一路下跌，也挂着「先冲高后跳水 = 双杀日，不宜恋战」。
        // 开盘头 5 根里的极点不算一条腿；短腿不到长腿三分之一的，是一波走完（和 psychology.py 的 T3 同一套条件）
        const upLeg = dayHigh / opens - 1, downLeg = 1 - dayLow / opens;
        if (upLeg > 0.006 && downLeg > 0.006 && Math.abs(hiI - loI) >= 30 && Math.min(hiI, loI) >= 5 && Math.min(upLeg, downLeg) >= Math.max(upLeg, downLeg) / 3) {
          const upFirst = hiI < loI;
          add("double_kill",
            `日内先${upFirst ? "冲高" : "跳水"}至${upFirst ? "高 " + g6(dayHigh) : "低 " + g6(dayLow)}`
            + `，后${upFirst ? "跳水" : "拉升"}至${upFirst ? "低 " + g6(dayLow) : "高 " + g6(dayHigh)}`
            + `（高低点相差 ${Math.abs(hiI - loI)} 分钟）`,
            "双向打穿 = 双杀日：先扫一侧止损再反手扫另一侧，追单者两边挨打；此日不宜恋战，只做确认后的第二波");
        }
        // T5 尾盘反向（趋势日尾盘常反向跳水）
        // 只在日盘的最后 45 分钟里看：夜盘里这条没验证过，不触发。
        // 以前按 nowT >= "14:15" 判，字符串比较下 21:40 以后也算
        if (nowT >= "14:15" && nowT < "16:00" && m >= 40) {
          const tail = today.slice(-30);
          const tailChg = f(tail[0].close) ? (f(tail[29].close) / f(tail[0].close) - 1) * 100 : 0;
          const dayDir = last > opens ? 1 : -1;
          if (Math.abs(tailChg) > 0.3 && tailChg * dayDir < 0) {
            add("tail_reversal",
              `尾盘 30 分钟 ${sgn(tailChg, 2)}%，与日内方向（${dayDir > 0 ? "涨" : "跌"}）相反`,
              "「两点半效应」：趋势日的尾盘反向急动高发——日内盈利单警惕尾盘回吐，勿在 14:30 后追加趋势单");
          }
        }
      }
    }
    // T4 拥挤：持仓拥挤度高位 + 单边阶段
    const oiPct = cap.oi_pct;
    if (oiPct !== null && oiPct !== undefined && oiPct >= 80
        && ["趋势上行", "趋势下行", "高位加速", "低位恐慌"].includes(regimeKey)) {
      add("crowded",
        `持仓量处近 60 日 ${fx(oiPct, 0)}% 分位（拥挤）+「${D.playbooks[regimeKey].label}」`,
        "持仓拥挤 = 一致预期太满：方向延续时很爽，但反转时止损盘找不到对手盘，波动会被放大数倍——此时仓位纪律高于一切");
    }
    // T6 整数关口：现价贴近散户止损扎堆区。关口取两位有效数字那一档（800 / 3400 / 94000；三位数的价格取整百——黄金 808 看的是 800，不是 810），
    // 贴近 = 离关口不到步长的 6%、最宽 0.4%。以前三位数取整十、贴近 0.4%：黄金在 800 上下每 10 个点就有一个「关口」，关口两边各 3 点多都算贴近，
    // 六成的价格都「贴近」。2026-12-08 回放 16 个品种，日盘 31%、夜盘 45% 的时刻挂着这一条；改完是 6% / 9%
    if (last) {
      const digits = String(Math.trunc(last)).length;
      const step = Math.pow(10, digits <= 3 ? digits - 1 : digits - 2);
      const nearest = pyRound(last / step, 0) * step;
      if (nearest && Math.abs(last - nearest) < Math.min(0.06 * step, 0.004 * last)) {
        const side = nearest < last ? "下方" : "上方";
        add("round_zone",
          `现价 ${g6(last)} 贴近整数关口 ${g6(nearest)}`,
          `${side} ${g6(nearest)} 一带是散户止损扎堆区：最易被一笔大单打穿后再收回（把止损放关口上的单子是在替人递刀）`);
      }
    }
    return traps.slice(0, 5);
  }

  // ------------------------------------------------------------ 四方立场推断

  function partyIndustry(ts) {
    // 产业资本：价格周期位置推断套保盘行为（供需实况修正需要库存/基差数据，手机版不带）
    const pct = ts.pct60;
    const posTxt = pct !== null && pct !== undefined ? `价格处 60 日 ${fx(pct, 0)} ` : "";
    if (pct === null || pct === undefined) return { stance: "未知", evidence: "数据不足", intent: "—", confidence: "low" };
    if (pct >= 78) {
      return {
        stance: "卖保压制（偏空）",
        evidence: `价格处 60 日 ${fx(pct, 0)}% 高位，产业卖出保值意愿强`,
        intent: "每一次冲高都会遇到套保卖单，上方空间被实盘压制",
        confidence: "medium",
      };
    }
    if (pct <= 22) {
      return {
        stance: "买保支撑（偏多）",
        evidence: `价格处 60 日 ${fx(pct, 0)}% 低位，下游买保与产业惜售渐成支撑`,
        intent: "下方接盘变实，深跌需要更强的空头理由",
        confidence: "medium",
      };
    }
    return {
      stance: "按需套保（中性）",
      evidence: `价格处 60 日 ${fx(pct, 0)}% 中位，产业不构成主导力量`,
      intent: "跟随现货节奏常规套保",
      confidence: "low",
    };
  }

  function partyInstitution(ts, cap, intra) {
    // 主力资金：以持仓量×价格的组合行为推断（证据最硬的一方）
    const st = cap.state5;
    const pct = ts.pct60 || 50;
    const ev = [];
    if (st) ev.push(`日线${st}（5日价 ${pyStr(cap.price_chg5)}% / 持仓 ${pyStr(cap.oi_chg5)}%）`);
    if (cap.oi_trend20 !== null && cap.oi_trend20 !== undefined) ev.push(`20日持仓${sgn(cap.oi_trend20, 1)}%`);
    if (intra.state && intra.state !== "量价均衡") {
      ev.push(`日内${intra.state}（15分持仓 ${sgn(intra.pos_chg15 || 0, 0)}）`);
    }
    const evidence = ev.length ? ev.join("；") : "数据不足";

    if (st === "增仓上行" && pct < 80) {
      return { stance: "多头进攻", evidence: evidence, intent: "新多持续进场推动趋势，逼空头回补；回调洗盘后倾向延续", confidence: "high" };
    }
    if (st === "增仓上行" && pct >= 80) {
      return { stance: "高位多头拥挤（警惕）", evidence: evidence, intent: "涨势仍有钱推，但高位增量多为散户接力，主力随时转兑现", confidence: "medium" };
    }
    if (st === "增仓下行" && pct > 20) {
      return { stance: "空头进攻", evidence: evidence, intent: "新空持续进场施压，逼多认输；反弹用于加空，勿接飞刀", confidence: "high" };
    }
    if (st === "增仓下行" && pct <= 20) {
      return { stance: "低位空头拥挤（警惕）", evidence: evidence, intent: "空头仍在进攻但位置已低，获利回补随时引发暴力反弹", confidence: "medium" };
    }
    if (st === "减仓上行") {
      return { stance: "空头回补（反弹质量差）", evidence: evidence, intent: "涨势靠空头止损而非新多，主力未积极做多，持续性存疑", confidence: "medium" };
    }
    if (st === "减仓下行") {
      return { stance: "多头撤退 / 空头兑现", evidence: evidence, intent: "多头认输出清、空头开始获利了结，跌势进入尾声区但未反转", confidence: "medium" };
    }
    return { stance: "无明确方向", evidence: evidence, intent: "持仓与价格未给出一致信号，等待资金表态", confidence: "low" };
  }

  function partySpeculator(ts, intra) {
    // 投机热钱：日内量能与短时动能的即时表态
    const vr = intra.vol_ratio, c15 = intra.chg15m, streak = intra.streak || 0;
    if (vr === null || vr === undefined || c15 === null || c15 === undefined) {
      return { stance: "未知", evidence: "日内数据不足", intent: "—", confidence: "low" };
    }
    if (vr >= 1.5 && c15 > 0.1) {
      return {
        stance: "放量追涨",
        evidence: `近15分钟量能 ${pyStr(vr)}× 日内均量，15分 ${sgn(c15, 2)}%，连续 ${Math.abs(streak)} 根${streak > 0 ? "阳" : "阴"}线`,
        intent: "热钱短线进攻，情绪升温——他们在赚情绪的钱，也在制造情绪", confidence: "medium",
      };
    }
    if (vr >= 1.5 && c15 < -0.1) {
      return {
        stance: "放量杀跌",
        evidence: `近15分钟量能 ${pyStr(vr)}× 日内均量，15分 ${sgn(c15, 2)}%`,
        intent: "热钱砸盘/止损潮，短线恐慌放大波动", confidence: "medium",
      };
    }
    if (vr <= 0.7) {
      // 日内量能比 = 近 15 分钟均量 ÷ 本交易日至今的分钟均量。收市前那十几分钟天然缩量，这条在每一节快收的时候都会挂着
      return { stance: "离场观望", evidence: `量能仅 ${pyStr(vr)}× 日内均量，存量资金主导`, intent: "热钱不参与，波动缺乏燃料，追涨杀跌都难有延续", confidence: "medium" };
    }
    return { stance: "正常参与", evidence: `量能 ${pyStr(vr)}× 日内均量，15分 ${sgn(c15, 2)}%`, intent: "常规短线进出，无极端情绪", confidence: "low" };
  }

  function partyRetail(regimeKey, play, ts, cap, intra) {
    // 散户：由行情阶段剧本 + 即时数据修正得出的群体心理画像（带人性定律标签）
    const c15 = intra.chg15m || 0;
    const thinking = play.retail_thinking.slice();
    const actions = play.retail_actions.slice();
    // 即时情绪修正：日内急涨/急跌放大对应幻想
    if (c15 >= 0.5) {
      thinking.unshift(`「就在涨，现在不追就没了」——日内急涨 ${sgn(c15, 2)}% 正在实时制造踏空焦虑`);
    } else if (c15 <= -0.5) {
      thinking.unshift(`「跌成这样，博个反弹/割了吧」——日内急跌 ${sgn(c15, 2)}% 正在实时制造恐慌与抄底冲动`);
    }
    let trap = play.trap_risk;
    if (Math.abs(c15) >= 0.5) trap = Math.min(100, trap + 5);
    // 人性定律：阶段基线 + 盘面信号动态激活
    const tags = (D.nature_tags[regimeKey] || []).slice();
    const vr = intra.vol_ratio || 0;
    const pos = intra.pos_pct;
    const pct60 = ts.pct60;
    if (vr >= 1.8 && (pos || 50) >= 78 && c15 > 0.15) {
      for (const t of ["fomo", "herding"]) if (!tags.includes(t)) tags.push(t); // 放量 + 日内高位 + 急涨
      trap = Math.min(100, trap + 5);
    } else if (vr >= 1.8 && (pos || 50) <= 22 && c15 < -0.15) {
      for (const t of ["herding", "loss_aversion"]) if (!tags.includes(t)) tags.push(t); // 放量杀跌：跟风踩踏
    }
    if ((pct60 || 50) <= 25 && (ts.chg20 || 0) < -3 && !tags.includes("sunk_cost")) tags.push("sunk_cost");
    if ((pct60 || 50) >= 75 && (cap.oi_pct || 0) >= 80 && !tags.includes("overconfidence")) tags.push("overconfidence");
    const nature = tags.filter(t => Object.prototype.hasOwnProperty.call(D.human_nature, t))
      .map(t => ({ tag: t, text: D.human_nature[t] }));
    return { stance: play.label, thinking: thinking, actions: actions, nature: nature, trap_risk: trap, confidence: "medium" };
  }

  // ------------------------------------------------------------ 警告生成

  function warnings(regimeKey, ts, cap, intra) {
    const out = [];
    const pct = ts.pct60;
    const st5 = cap.state5;
    const sti = intra.state;
    if (regimeKey === "高位加速") out.push("⛔ 禁止追多：高位急涨段入场=全区间最差盈亏比，你买到的大概率是主力的兑现盘");
    if (regimeKey === "高位滞涨") out.push("⛔ 禁止提前埋伏突破：高位增仓滞涨的「突破」多数是诱多；真突破需要缩量回踩+再放量增仓确认");
    if (regimeKey === "低位阴跌" || regimeKey === "低位恐慌") out.push("⛔ 禁止抄底/摊平：低位不等于底部，空头仍在进攻时接多=逆资金方向；底部需要持仓出清+放量反攻确认");
    if (regimeKey === "高位回落") out.push("⚠ 多头勿扛单：高位回落中「等回本」的代价通常是更深的回撤；反弹是用来减仓的不是用来加仓的");
    if (st5 === "减仓上行" && (pct || 50) >= 70) out.push("⚠ 反弹质量差：上行靠空头回补（减仓上行）而非新多，主力并未积极做多，追高谨慎");
    if (sti === "增仓下行" && (intra.chg15m || 0) < -0.2) out.push("⚠ 日内空头正在进攻（增仓下行）：此刻接多=和新空资金对赌，先让子弹飞");
    if (sti === "增仓上行" && (intra.chg15m || 0) > 0.2) out.push("ℹ 日内新多进场（增仓上行）：顺势方向偏多，但入场等回踩确认，不追急涨点");
    if (regimeKey === "趋势下行") out.push("⚠ 逆势多单=送流动性：趋势下行中每一次反弹都是加空或空头离场的位置，你的多单就是对手盘");
    if (regimeKey === "趋势上行") out.push("ℹ 顺势方向偏多：可回调企稳后跟进，止损放结构位；勿摸顶做空");
    return out.slice(0, 4);
  }

  // ------------------------------------------------------------ 主入口

  /**
   * 主入口（psychology.analyze）。ownDaily = 主力合约（连续合约背后那个月份合约）自己的日线：给了且用得上，
   * 价格的读数——5 日 / 20 日涨跌、60 日分位和区间、20 日均线、大势偏向——按它算。新浪的连续合约每次换月都把两个合约的价差
   * 接进日线里（2026-12-13 数过 48 个品种最近 220 个交易日里的 372 次换月：换月后 5 个交易日里「5 日涨跌」和合约自己的平均差 2.3 个点，
   * 「60 日分位」平均差 10 个点；12-11 的豆粕写 -9.19%，豆粕 2705 自己是 -0.48%；甲醇写 -5.83%，甲醇 2703 自己是 +3.21%）。
   * 持仓、成交还是用连续合约的；知道换月是哪一根之后，持仓只在那之后比（capitalFlow 的 rollBars）。
   * tot = 全品种合计 { rows: 每个交易日一行 { date, hold, volume }（所有月份合约当天加起来）, position / volume: 今天盘中的合计 }。
   * 给了且用得上（totalSeries），持仓、成交的读数——5 日 / 20 日持仓、持仓分位、量能比、今日持仓——按它算。主连的持仓是背后那一个合约的：
   * 换月过来那天凭空多一截，新合约的持仓刚从小变大，「持仓分位」在换月后天天是 100；2026-12-15 数过 48 个品种最近 220 个交易日，
   * 换月后 1~5 个交易日「5 日持仓」和合计平均差 34 个点、48% 增减方向相反，换月前后以外的日子也有 30% 的「5 日状态」不一样
   * （12-11 的豆粕持仓分位 100，合计是 23；棉花 20 日持仓 +129%，合计是 +3.6%）
   * minute2：持仓第二大的那个月份合约的分钟线（数据层照 tot.next_code 去取；它的持仓不到主力的 15% 时不用取）。给了的话，日内的
   * 15 分钟持仓、日内八状态按「主力 + 它」两个合约算（intradayFlow），快照带 intra_pair / second_code
   */
  function analyze(symbol, name, quote, daily, minute, ownDaily, tot, minute2) {
    // 日线只到昨收：交易日里把行情照成「今天这一根」接在后面，行情阶段、资金状态跟着盘面走（换月那天不接，见 withLiveBar）
    const liveRes = withLiveBar(daily, quote);
    daily = liveRes[0];
    const rolled = liveRes[2];
    const own = ownSeries(ownDaily, daily, quote);
    const rollBars = own ? sinceRoll(daily, own) : null;
    const totRes = totalSeries(tot, daily, quote);
    const ts = trendStats(own || daily);
    let cap;
    if (totRes) {
      cap = capitalFlow(totRes[0], ts.chg5, null, true);
    } else if (own) {
      cap = capitalFlow(daily, ts.chg5, rollBars);
    } else {
      cap = capitalFlow(daily);
    }
    cap.total = !!totRes;
    const intra = intradayFlow(minute, quote, minute2 === undefined ? null : minute2);
    const regimeKey = regime(ts, cap);
    const play = D.playbooks[regimeKey];

    // 今日持仓变化：实时持仓 vs 昨收的持仓 = 行情所在交易日之前、最后一根走完的日线的持仓。
    // 以前取 daily[-2]：日线最后一根本来就是昨天的——比的是两个交易日前的持仓。换月那天行情和日线不是同一个合约，不比；
    // 和昨收差过 25% 的也当坏数弃用。行情里没有日期（测试、回放）照旧。
    // 全品种合计不分合约，没有换月那回事：今天各月份合约的持仓加起来，比昨天走完的合计
    const oiNow = f(quote.position);
    let oiRef, series, same;
    if (totRes) {
      oiRef = tot ? f(tot.position) : null; series = totRes[0]; same = true;
    } else {
      oiRef = oiNow; series = daily; same = false;
    }
    let oiChgToday = null;
    if (oiRef !== null) {
      const day = quoteDay(quote);
      let prevHolds;
      if (day !== null) {
        const base = completedDaily(series, day);
        prevHolds = base.slice(-1).map(r => f(r.hold)).filter(h => h !== null);
        same = base.length > 0 && (!!totRes || sameContract(base[base.length - 1].settle, quote.prev_settle));
      } else {
        prevHolds = series.slice(-3, -1).map(r => f(r.hold)).filter(h => h !== null);
        same = true;
      }
      const prev = prevHolds[prevHolds.length - 1];
      if (same && prevHolds.length && prev > 0 && Math.abs(oiRef / prev - 1) <= 0.25) {
        oiChgToday = pyRound(oiRef - prev);
      }
    }

    const parties = {
      industry: partyIndustry(ts),
      institution: partyInstitution(ts, cap, intra),
      speculator: partySpeculator(ts, intra),
      retail: partyRetail(regimeKey, play, ts, cap, intra),
    };

    const fm = D.force_motives[regimeKey] || {};
    // 趋势下行里 5 日是减仓下行：收割链换成出清的写法（默认那条写的是「增仓下压」，和页面上的「5 日持仓」对不上）
    const cut = regimeKey === "趋势下行" && cap.state5 === "减仓下行" && !!fm.chain_cut;
    const harvestChain = cut ? fm.chain_cut : (fm.chain || "");
    const cyc = cycleStage(ts, cap);
    const traps = detectTraps(minute, ts, cap, intra, regimeKey);

    const followMap = {
      "增仓上行": "资金方向偏多——顺应多头，回调企稳做多",
      "增仓下行": "资金方向偏空——顺应空头，反弹衰竭做空",
      "减仓上行": "涨势缺真金——只持有不顺势加仓，不追高",
      "减仓下行": "跌势近尾声但未反转——空头锁利、多头等出清信号",
    };
    const follow = cap.state5 ? (followMap[cap.state5] || "资金方向不明——降低频率，等持仓量表态") : "资金方向不明——降低频率，等持仓量表态";

    // 警告分层：先具体陷阱，后阶段泛化警告
    const trapWarnIds = ["sweep_low", "sweep_high", "fake_break_up", "fake_break_down", "double_kill", "tail_reversal", "crowded"];
    const trapWarnings = traps.filter(t => trapWarnIds.includes(t.type)).map(t => `${t.name}：${t.evidence}——${t.note}`);
    const warns = trapWarnings.concat(warnings(regimeKey, ts, cap, intra)).slice(0, 5);

    const snap = {
      symbol: symbol,
      name: name || "",
      last: f(quote.last),
      change_pct: f(quote.change_pct),
      position: oiNow,
      oi_chg_today: oiChgToday,
      // 正在换月：行情（和分钟线）已经是新合约，连续合约的日线还是老合约的——当天这一根没接，持仓、成交那一部分的读数还是老合约的
      roll: rolled,
      // 价格的读数含不含今天盘中：按合约自己的日线算时看那一份（换月那天主连接不上、合约自己的接得上）
      live_bar: own ? !!own[own.length - 1].live : liveRes[1] !== null,
      // 价格的读数是不是按主力合约自己的日线算的；连续合约最近几根走完的日线是现在这个合约的（null = 不知道）
      price_own: own !== null,
      roll_bars: rollBars,
      // 持仓、成交的读数是不是按全品种所有月份合约合计算的（capital.total 同一个意思）；今天盘中合计的持仓
      oi_total: !!totRes,
      position_total: tot ? f(tot.position) : null,
      // 主力之外最大的那个月份合约，此刻的持仓是主力的几成（调用方算好放在 tot.next_share，和 psychology 那头同一个名字；null = 不知道）。
      // 日内的持仓变化还是主力合约自己的（分钟线只有它一个合约的），这个数大的时候它的增减仓里带着移仓
      second_share: tot ? f(tot.next_share) : null,
      intra_pair: !!(minute2 && minute2.length),   // 日内的持仓变化是「主力 + 次主力」两个合约一起算的
      second_code: minute2 && minute2.length && tot ? (tot.next_code === undefined ? null : tot.next_code) : null,
      volume: f(quote.volume),
      time: quote.time || "",
      regime: { key: regimeKey, label: play.label, desc: play.desc },
      cycle: cyc,
      traps: traps,
      trend: ts,
      capital: cap,
      intraday: intra,
      parties: parties,
      playbook: {
        main_force: play.main_force,
        force_motive: fm.motive || "",
        harvest_chain: harvestChain,
        fantasy: play.fantasy,
        follow: play.follow,
        risk: play.desc,
      },
      follow: follow,
      warnings: warns,
      ts: null,
    };
    const pct = ts.pct60;
    snap.conclusion = `${play.label}（60日${pct === null ? "—" : fx(pct, 0)}%分位）`
      + (cap.state5 ? "，" + cap.state5 : "")
      + `，${cyc.stage}——散户陷阱指数 ${parties.retail.trap_risk}/100，${follow}`;
    return snap;
  }

  /** 快照 → AI 上下文文字（紧凑、数值化）。相当于 psychology.to_context_text */
  function toContextText(s) {
    const t = s.trend, cap = s.capital, intra = s.intraday;
    const biasTxt = { up: "上行", down: "下行", flat: "震荡" }[t.bias || "flat"];
    const lines = [
      `【${s.symbol}（${s.name}）心理博弈快照（${s.time || ""}）】`,
      `- 行情阶段：${s.regime.label}——${s.regime.desc}`,
      `- 现价 ${pyStr(s.last)}（${sgn(s.change_pct, 2)}%），60日区间 ${pyStr(t.lo60)}~${pyStr(t.hi60)}（${pyStr(t.pct60)}% 分位）；` +
        `5日 ${sgn(t.chg5 || 0, 2)}% / 20日 ${sgn(t.chg20 || 0, 2)}%；大势偏向：${biasTxt}（20日中枢 ${pyStr(t.ma20)}）`,
      `- 资金博弈（日线）：${cap.state5 || "数据不足"}；20日持仓 ${sgn(cap.oi_trend20 || 0, 1)}%；` +
        `量能 ${pyStr(cap.vol_ratio || 0)}× 60日均量；资金评分 ${sgnInt(cap.score)}（${cap.bias}）`,
    ];
    if (s.price_own && s.roll_bars !== null && s.roll_bars !== undefined && s.roll_bars <= 60) {
      lines.splice(3, 0, `- 口径：价格的读数按主力合约自己的日线算（主连的日线 ${s.roll_bars} 个交易日前换成现在这个合约，带着两个合约的价差）` +
        (s.oi_total ? "；持仓、成交按全品种所有月份合约合计"
          : "；持仓、成交按主连" + (s.roll ? "，换月中：这一节还是老合约的、今天这一根没接" : "")));
    } else if (s.oi_total) {
      lines.splice(3, 0, "- 口径：持仓、成交的读数按全品种所有月份合约合计算");
    }
    for (const fac of (cap.factors || []).slice(0, 4)) lines.push(`  - ${fac}`);
    if (intra.day_high) {
      lines.push(
        `- 日内结构：区间 ${pyStr(intra.day_low)}~${pyStr(intra.day_high)}（${pyStr(intra.pos_pct)}% 分位），` +
        `VWAP ${pyStr(intra.vwap)}（偏离 ${sgn(intra.vwap_dev || 0, 2)}%）；15分 ${sgn(intra.chg15m || 0, 2)}%，` +
        `持仓15分 ${sgn(intra.pos_chg15 || 0, 0)}（${intra.state || "数据不足"}）；量能 ${pyStr(intra.vol_ratio || 0)}× 日内均量`);
      if (s.intra_pair && s.second_code) {
        const how = s.second_share !== null && s.second_share !== undefined ? `（它的持仓已有主力的 ${fx(s.second_share * 100, 0)}%）` : "";
        lines.push(`- 日内的持仓变化是主力和次主力 ${s.second_code} 两个合约加起来的${how}：两者之间的移仓抵掉了，别的月份合约没算`);
      } else if (s.second_share !== null && s.second_share !== undefined && s.second_share >= 0.35) {
        lines.push(`- 日内的持仓变化是主力合约自己的：主力之外最大的月份合约持仓已有它的 ${fx(s.second_share * 100, 0)}%，它的增减仓里带着移仓`);
      }
    }
    const oiT = s.oi_chg_today;
    if (oiT !== null && oiT !== undefined) {
      lines.push(s.oi_total
        ? `- 今日持仓较昨收 ${thousands(oiT, true)} 手（全品种现 ${thousands(s.position_total || 0, false)}）`
        : `- 今日持仓较昨收 ${thousands(oiT, true)} 手（现 ${thousands(s.position || 0, false)}）`);
    }
    const p = s.parties;
    lines.push(
      `- 四方推断：产业[${p.industry.stance}]（${p.industry.evidence}）；` +
      `主力[${p.institution.stance}]（${p.institution.evidence}→${p.institution.intent}）；` +
      `投机[${p.speculator.stance}]（${p.speculator.evidence}）`);
    const r = p.retail;
    const natureTxt = (r.nature || []).slice(0, 3).map(n => n.text).join("；");
    lines.push(
      `- 散户画像：${r.stance}，陷阱指数 ${r.trap_risk}/100；典型想法：${r.thinking.slice(0, 2).join(" / ")}；` +
      `可能操作：${r.actions.slice(0, 2).join(" / ")}` + (natureTxt ? `\n  激活的人性定律：${natureTxt}` : ""));
    lines.push(`- 博弈周期：${s.cycle.stage}——${s.cycle.desc}`);
    if (s.playbook.force_motive) lines.push(`- 主力动机：${s.playbook.force_motive}\n  收割链：${s.playbook.harvest_chain}`);
    for (const tr of s.traps || []) lines.push(`- 陷阱[${tr.name}]：${tr.evidence} → ${tr.note}`);
    lines.push(`- 主力剧本：${s.playbook.main_force}`);
    lines.push(`- 程序结论：${s.conclusion}`);
    if (s.warnings && s.warnings.length) lines.push("- 程序警告：" + s.warnings.join("；"));
    return lines.join("\n");
  }

  // ------------------------------------------------------------ 方向研判（app._signal_from_snapshot）

  function signalFromSnapshot(sym, snap, rpSymbols) {
    // 四方资金快照 → 方向研判（多/空/观望 + 置信度 + 证据链 + 短中长三期）。纯规则零 LLM。
    // 席位方向、供需温度计两票手机版没有数据源，不投。
    const W = D.signal_weights;
    const votes = []; // [direction, weight, evidence]
    const cap = (snap.capital || {}).state5 || "";
    if (cap.includes("增仓上行")) votes.push(["long", W.capital_flow, `日线${cap}`]);
    else if (cap.includes("增仓下行")) votes.push(["short", W.capital_flow, `日线${cap}`]);
    else if (cap.includes("减仓上行")) votes.push(["long", W.capital_flow * 0.5, `日线${cap}（旧多获利了结，需确认）`]);
    else if (cap.includes("减仓下行")) votes.push(["short", W.capital_flow * 0.6, `日线${cap}（空方减仓=跌势可能衰竭）`]);

    const regimeKey = (snap.regime || {}).key || "";
    const regimeLabel = (snap.regime || {}).label || "";
    if (regimeKey === "趋势上行" || regimeKey === "高位加速") votes.push(["long", W.regime, regimeLabel]);
    else if (regimeKey === "趋势下行") votes.push(["short", W.regime, regimeLabel]);
    else if (regimeKey === "低位阴跌" || regimeKey === "低位恐慌") votes.push(["long", W.regime * 0.4, `${regimeLabel}（底部区域，左侧机会）`]);
    else if (regimeKey === "高位回落") votes.push(["short", W.regime * 0.7, regimeLabel]);
    else votes.push(["watch", W.regime * 0.5, `${regimeLabel}（方向不明）`]);

    // 外盘锚
    const intlRefs = D.intl_map[sym];
    if (intlRefs) {
      for (const it of snap.intl_anchor || []) {
        const chg = it.chg_pct;
        if (intlRefs.some(ref => String(it.name || "").includes(ref)) && chg !== null && chg !== undefined) {
          votes.push([chg > 0.5 ? "long" : chg < -0.5 ? "short" : "watch", W.intl, `${it.name} ${sgn(chg, 2)}%`]);
          break;
        }
      }
    }

    // 散户陷阱（反向指标 + 置信度惩罚）
    const trap = ((snap.parties || {}).retail || {}).trap_risk;
    const hasTrap = trap !== null && trap !== undefined;
    const trapEvi = hasTrap ? `散户陷阱${trap}/100` : "";
    // 陷阱指数 ≥ 60 → 对着第一票（资金方向）再投一票弱的，把置信度压一压。
    // 以前这一票写的是「散户多头拥挤 / 散户空头拥挤=反向信号」：陷阱指数是按行情阶段定的分数，并没有持仓方向的数据，
    // 散户挤在哪一边说不上来（剧本里写的恰恰是散户爱在下跌里抄底）；这里只说规则做了什么
    if (hasTrap && trap >= 60) {
      if (votes.length && votes[0][0] === "long") votes.push(["short", 0.8, `${trapEvi}（陷阱指数高，往反方向投一票）`]);
      else if (votes.length && votes[0][0] === "short") votes.push(["long", 0.8, `${trapEvi}（陷阱指数高，往反方向投一票）`]);
    }

    let ls = 0, ss = 0, ws = 0;
    for (const v of votes) {
      if (v[0] === "long") ls += v[1];
      else if (v[0] === "short") ss += v[1];
      else ws += v[1];
    }
    const total = ls + ss + ws;
    let direction, conf;
    if (ls > ss * 1.3 && ls > 2) {
      direction = "long";
      conf = Math.min(100, Math.trunc(ls / Math.max(total, 1) * 100));
    } else if (ss > ls * 1.3 && ss > 2) {
      direction = "short";
      conf = Math.min(100, Math.trunc(ss / Math.max(total, 1) * 100));
    } else {
      direction = "watch";
      conf = 100 - Math.min(100, Math.trunc(Math.abs(ls - ss) / Math.max(total, 1) * 200));
    }
    if (hasTrap && trap >= 70) conf = Math.trunc(conf * 0.7);

    // 实录风控覆盖
    let riskNote = "";
    const sv = rpSymbols ? rpSymbols[sym] : null;
    if (sv && sv.verdict === "停") {
      direction = "watch";
      conf = 0;
      riskNote = `G12 判停（${sv.n} 笔合计 ${fmtYuan(sv.total_yuan)}）——本品种你实亏，禁开仓`;
    } else if (sv && sv.verdict === "减") {
      riskNote = `手数减半（${sv.n} 笔合计 ${fmtYuan(sv.total_yuan)}）`;
    }

    // 短中长三周期
    const trend = snap.trend || {};
    const pct60 = trend.pct60 || 50;
    const chg20 = trend.chg20 || 0;
    const shortDir = direction;
    const shortEvi = `资金${cap}，60日${fx(pct60, 0)}%分位`;
    let mediumDir, mediumEvi;
    if (pct60 > 70 && chg20 > 3) {
      mediumDir = "long";
      mediumEvi = `中期趋势偏多（60日${fx(pct60, 0)}%分位，20日${sgn(chg20, 1)}%）`;
    } else if (pct60 < 30 && chg20 < -3) {
      mediumDir = "short";
      mediumEvi = `中期趋势偏空（60日${fx(pct60, 0)}%分位，20日${sgn(chg20, 1)}%）`;
    } else {
      mediumDir = "watch";
      mediumEvi = `中期方向不明（60日${fx(pct60, 0)}%分位，20日${sgn(chg20, 1)}%）`;
    }
    // 库存/基差手机版没有；trend 里也没有 oi_chg5d（与 Python 版一致）
    const longEvi = "供需数据不足";

    return {
      symbol: sym,
      name: snap.name || "",
      last: snap.last,
      change_pct: snap.change_pct,
      direction: direction,
      confidence: conf,
      evidence: votes.map(v => v[2]).filter(Boolean),
      risk_note: riskNote,
      trap_risk: hasTrap ? trap : null,
      regime: regimeLabel,
      capital_flow: cap,
      timeframes: {
        short: { direction: shortDir, evidence: shortEvi },
        medium: { direction: mediumDir, evidence: mediumEvi },
        long: { direction: mediumDir, evidence: longEvi },
      },
    };
  }

  return {
    setData: setData,
    analyze: analyze,
    toContextText: toContextText,
    signalFromSnapshot: signalFromSnapshot,
    fmtYuan: fmtYuan,
    pyRound: pyRound,
    tradingDayOf: tradingDayOf,
    fmt: { fx: fx, sgn: sgn, g6: g6, pyStr: pyStr, thousands: thousands }, // 供对拍测试用
    intradayFlow: intradayFlow, detectTraps: detectTraps,                 // 供 test_engine.js 用（和 test_sessions.py 里的同名用例对应）
    inOpeningHour: inOpeningHour,
    sessionOf: sessionOf,
    withLiveBar: withLiveBar,
    ownSeries: ownSeries, sinceRoll: sinceRoll, totalSeries: totalSeries, capitalFlow: capitalFlow,
  };
});
