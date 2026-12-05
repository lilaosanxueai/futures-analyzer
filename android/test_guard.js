/*
 * 开仓前自检的逻辑测试（Node，不需要网络）：
 *   node android/test_guard.js
 * 用真实的 redline.json（没有就用内置的几条最小数据）+ 手写的快照，覆盖几种典型场景。
 */
const fs = require("fs");
const path = require("path");
const E = require("./app/src/main/assets/engine.js");
const G = require("./app/src/main/assets/guard.js");
const ASSETS = path.join(__dirname, "app", "src", "main", "assets");
E.setData(JSON.parse(fs.readFileSync(path.join(ASSETS, "data.json"), "utf8")));

const redlinePath = path.join(ASSETS, "redline.json");
const redline = fs.existsSync(redlinePath) ? JSON.parse(fs.readFileSync(redlinePath, "utf8")) : {
  symbols: {
    SA0: { n: 33, total_yuan: -7480, avg_yuan: -226.7, t: -3.53, verdict: "停", dir_ban: "long", long_n: 20, long_yuan: -7000, short_n: 13, short_yuan: -480 },
    MA0: { n: 107, total_yuan: -3680, avg_yuan: -34.4, t: -1.93, verdict: "减", dir_ban: "", long_n: 60, long_yuan: -3000, short_n: 47, short_yuan: -680 },
    M0: { n: 89, total_yuan: 6390, avg_yuan: 71.8, t: 1.58, verdict: "留", dir_ban: "", long_n: 50, long_yuan: 4000, short_n: 39, short_yuan: 2390 },
  },
  bad_hours: [{ hour: 21, n: 219, total_yuan: -19575, avg_yuan: -89.4, t: -4.05 }],
  flaws: [
    { name: "叠加同向仓位", tag: "空手时开的 +565 元 / 已持 3 笔以上再开的 -15,460 元", evidence: "开仓时手里没有同品种同向仓位的：294 笔合计 +565 元；已有 3 笔以上的：145 笔合计 -15,460 元", antidote: "同品种同方向已有 3 笔就不再加" },
    { name: "拿得越久越亏", tag: "30 分钟内 +11 元 / 以上 -72 元", evidence: "…", antidote: "给持仓定时间上限：30 分钟内没按预期走出来就离场" },
    { name: "亏大赚小", tag: "最亏 64 笔占 81% 亏损", evidence: "…", antidote: "给单笔亏损定金额上限" },
  ],
};

redline.discipline = redline.discipline || { daily_max_trades: 3, cooling_min: 30 };

const data = JSON.parse(fs.readFileSync(path.join(ASSETS, "data.json"), "utf8"));
const prefixOf = s => s.replace(/\d+$/, "");
const ctx = (sym, hour, snap, sig) => ({ hour, minute: 0, redline, snap: snap || null, sig: sig || null, prefixOf, multiplier: data.multiplier[prefixOf(sym)] || null });
const snap = (regimeKey, state5, last, extra) => ({
  last, regime: { key: regimeKey }, capital: { state5 }, intraday: Object.assign({ chg15m: 0.05, state: "量价均衡" }, extra || {}),
  parties: { retail: { trap_risk: 40 } },
});
const sigOf = (direction, confidence) => ({ direction, confidence, evidence: ["日线增仓下行"] });

let fails = 0;
function expect(name, cond, info) {
  if (!cond) { fails++; console.log("✗ " + name + (info ? "  " + info : "")); } else console.log("✓ " + name);
}
const titles = (res, level) => res.items.filter(x => x.level === level).map(x => x.title).join("|");

// 1 判停品种 + 禁多 + 21 点 + 叠加 3 笔：四条红灯
let r = G.runCheck({ symbol: "SA0", dir: "long", held: 3, stop: null }, ctx("SA0", 21, snap("趋势上行", "增仓上行", 1009)));
expect("纯碱 21 点做多叠满 = 红灯", r.verdict === "red" && r.red === 4, `${r.red} red: ${titles(r, "red")}`);
expect("禁多只对多单生效", G.runCheck({ symbol: "SA0", dir: "short", held: 0, stop: 990 }, ctx("SA0", 10, snap("趋势上行", "增仓上行", 1009))).items.every(x => !/禁做/.test(x.title)));

// 2 没有记录的品种不下结论
r = G.runCheck({ symbol: "RB0", dir: "long", held: 0, stop: 3040 }, ctx("RB0", 10, snap("趋势上行", "增仓上行", 3051)));
expect("无记录品种：品种一条是 info 不是红黄绿", r.items.some(x => x.title === "品种" && x.level === "info"));

// 3 止损折成金额：螺纹 10 元/点，3051 → 3040 = 11 点 = 110 元
r = G.runCheck({ symbol: "RB0", dir: "long", held: 0, stop: 3040 }, ctx("RB0", 10, snap("趋势上行", "增仓上行", 3051)));
expect("止损距离折成金额", r.items.some(x => x.level === "green" && /11 点/.test(x.title) && /110 元/.test(x.title)), r.items.map(x => x.title).join(" | "));

// 4 止损放错一侧 / 没填
r = G.runCheck({ symbol: "M0", dir: "long", held: 0, stop: 3300 }, ctx("M0", 10, snap("趋势上行", "增仓上行", 3240)));
expect("多单止损高于现价 = 黄灯", r.items.some(x => x.level === "yellow" && /放错/.test(x.title)));
r = G.runCheck({ symbol: "M0", dir: "long", held: 0, stop: null }, ctx("M0", 10, snap("趋势上行", "增仓上行", 3240)));
expect("没填止损 = 黄灯", r.items.some(x => x.level === "yellow" && /止损价/.test(x.title)));

// 5 抄底 / 追多 / 逆资金
expect("低位阴跌接多 = 抄底红灯", G.runCheck({ symbol: "M0", dir: "long", held: 0, stop: 3200 }, ctx("M0", 10, snap("低位阴跌", "减仓下行", 3240))).items.some(x => x.level === "red" && x.title === "这是抄底"));
expect("高位加速追多 = 红灯", G.runCheck({ symbol: "M0", dir: "long", held: 0, stop: 3200 }, ctx("M0", 10, snap("高位加速", "增仓上行", 3240))).items.some(x => x.level === "red" && x.title === "这是追多"));
expect("增仓下行时做多 = 逆资金黄灯", G.runCheck({ symbol: "M0", dir: "long", held: 0, stop: 3200 }, ctx("M0", 10, snap("区间震荡", "增仓下行", 3240))).items.some(x => x.level === "yellow" && /逆着资金/.test(x.title)));

// 6 引擎方向相反才提醒，观望不提醒
r = G.runCheck({ symbol: "M0", dir: "long", held: 0, stop: 3200 }, ctx("M0", 10, snap("区间震荡", "减仓上行", 3240), sigOf("short", 70)));
expect("引擎看空 70 而用户做多 = 黄灯", r.items.some(x => x.level === "yellow" && /引擎看空/.test(x.title)));
r = G.runCheck({ symbol: "M0", dir: "long", held: 0, stop: 3200 }, ctx("M0", 10, snap("区间震荡", "减仓上行", 3240), sigOf("watch", 0)));
expect("引擎观望不提醒", r.items.every(x => !/引擎/.test(x.title)));

// 7 全绿
r = G.runCheck({ symbol: "M0", dir: "long", held: 0, stop: 3200 }, ctx("M0", 10, snap("趋势上行", "增仓上行", 3240)));
expect("豆粕顺势做多带止损 = 绿灯", r.verdict === "green" && r.red === 0 && r.yellow === 0, titles(r, "yellow"));

// 8 交易日口径与电脑版一致：北京时间 20:00 起算次日
expect("19:59 属当天", G.tradingDay(Date.UTC(2026, 11, 2, 11, 59)) === "2026-12-02", G.tradingDay(Date.UTC(2026, 11, 2, 11, 59)));
expect("20:00 属次日", G.tradingDay(Date.UTC(2026, 11, 2, 12, 0)) === "2026-12-03", G.tradingDay(Date.UTC(2026, 11, 2, 12, 0)));

// 9 平仓结算：甲醇多单 3339 → 3335，2 手，10 元/点
let c = G.closeCalc({ price: 3339, dir: "long", lots: 2, ts: 0 }, 3335, 10, 22 * 60000);
expect("平仓结算点数与金额", c.pts === -4 && c.yuan === -80 && c.minutes === 22, JSON.stringify(c));

// 10 持仓提醒：拿过 30 分钟、同向叠满 3 笔、今天开到上限 3 笔
const now = Date.UTC(2026, 11, 2, 7, 0);   // 北京时间 15:00
const p = (sym, dir, minAgo, lots) => ({ id: sym + dir + minAgo, sym, dir, price: 100, stop: 99, lots: lots || 1, ts: now - minAgo * 60000 });
const book = { open: [p("MA0", "long", 31), p("MA0", "long", 5), p("MA0", "long", 3), p("M0", "short", 2)], closed: [] };
let al = G.positionAlerts(book, redline, now, s => s);
expect("拿过 30 分钟 → 提醒", al.some(x => x.kind === "hold" && /31 分钟/.test(x.text)), al.map(x => x.text).join(" | "));
expect("同向叠满 3 笔 → 提醒", al.some(x => x.kind === "stack" && /3 笔/.test(x.text)));
expect("今天开到 3 笔 → 提醒", al.some(x => x.kind === "over" && /今天已开 4 笔/.test(x.text)), al.map(x => x.text).join(" | "));
expect("每条提醒都带结论原文", al.every(x => x.detail.length > 8), al.map(x => x.detail).join(" | "));
expect("没过线的不提醒", G.positionAlerts({ open: [p("M0", "short", 29)], closed: [] }, redline, now).length === 0);

// 11 自检接入记录：同向笔数、今天开到上限、冷静期内
const sum = G.posSummary(book, "MA0", "long", now);
expect("同向已有 3 笔、今天已开 4 笔", sum.sameDirHeld === 3 && sum.openedToday === 4, JSON.stringify(sum));
r = G.runCheck({ symbol: "M0", dir: "long", held: 0, stop: 3200 }, Object.assign(ctx("M0", 15, snap("趋势上行", "增仓上行", 3240)), { book, nowMs: now }));
expect("今天开到上限 = 红灯", r.items.some(x => x.level === "red" && /今天已开 4 笔/.test(x.title)), titles(r, "red"));
const lost = { open: [], closed: [{ sym: "M0", dir: "long", ts: now - 40 * 60000, closeTs: now - 12 * 60000, yuan: -80 }] };
r = G.runCheck({ symbol: "M0", dir: "long", held: 0, stop: 3200 }, Object.assign(ctx("M0", 15, snap("趋势上行", "增仓上行", 3240)), { book: lost, nowMs: now }));
expect("亏损平仓 12 分钟后再开 = 冷静期黄灯", r.items.some(x => x.level === "yellow" && /冷静期/.test(x.title)), titles(r, "yellow"));
const cooled = { open: [], closed: [{ sym: "M0", dir: "long", ts: now - 80 * 60000, closeTs: now - 45 * 60000, yuan: -80 }] };
r = G.runCheck({ symbol: "M0", dir: "long", held: 0, stop: 3200 }, Object.assign(ctx("M0", 15, snap("趋势上行", "增仓上行", 3240)), { book: cooled, nowMs: now }));
expect("过了冷静期不提醒", r.items.every(x => !/冷静期/.test(x.title)), titles(r, "yellow"));
const won = { open: [], closed: [{ sym: "M0", dir: "long", ts: now - 40 * 60000, closeTs: now - 5 * 60000, yuan: 80 }] };
r = G.runCheck({ symbol: "M0", dir: "long", held: 0, stop: 3200 }, Object.assign(ctx("M0", 15, snap("趋势上行", "增仓上行", 3240)), { book: won, nowMs: now }));
expect("盈利平仓后不算冷静期", r.items.every(x => !/冷静期/.test(x.title)), titles(r, "yellow"));

// 12 止损价被打到：多单现价 ≤ 止损、空单现价 ≥ 止损；不传行情就不判；排在其它持仓提醒前面
const q = last => ({ last: last });
const withStop = { open: [Object.assign(p("MA0", "long", 5), { stop: 98 }), Object.assign(p("V0", "short", 5), { stop: 102 }), Object.assign(p("M0", "long", 5), { stop: null })], closed: [] };
al = G.positionAlerts(withStop, redline, now, { quotes: { MA0: q(98), V0: q(103), M0: q(50) } });
expect("多单现价等于止损 → 止损价到了", al.some(x => x.kind === "stop" && x.id === "MA0long5" && /现价 98/.test(x.text) && /止损 98/.test(x.text)), al.map(x => x.text).join(" | "));
expect("空单现价穿过止损 → 止损价到了", al.some(x => x.kind === "stop" && x.id === "V0short5"));
expect("没写止损价的不判", !al.some(x => x.kind === "stop" && /M0/.test(x.text)));
expect("止损价到了排在最前面", al[0].kind === "stop", al.map(x => x.kind).join(","));
expect("不传行情就不判止损", G.positionAlerts(withStop, redline, now).every(x => x.kind !== "stop"));
expect("现价没到止损不提醒", G.positionAlerts({ open: [Object.assign(p("MA0", "long", 5), { stop: 98 })], closed: [] }, redline, now, { quotes: { MA0: q(98.01) } }).every(x => x.kind !== "stop"));

// 13 到价提醒：涨到 = ≥，跌到 = ≤；已触发过的不再报；没有行情的、价格无效的不报
const alerts = [
  { id: "a", sym: "MA0", side: "above", price: 100 },
  { id: "b", sym: "MA0", side: "below", price: 90 },
  { id: "c", sym: "V0", side: "above", price: 50, fired: 1 },
  { id: "d", sym: "ZZ0", side: "above", price: 1 },
  { id: "e", sym: "SA0", side: "below", price: 0 },
];
let hits = G.priceAlertsHit(alerts, { MA0: q(100), V0: q(60), SA0: q(1010) });
expect("涨到：现价等于提醒价也算到", hits.some(x => x.id === "a" && x.last === 100), JSON.stringify(hits));
expect("跌的没到不报", !hits.some(x => x.id === "b"));
expect("已触发过的不再报", !hits.some(x => x.id === "c"));
expect("没有行情的、价格无效的不报", !hits.some(x => x.id === "d" || x.id === "e"), JSON.stringify(hits));
hits = G.priceAlertsHit(alerts, { MA0: q(89.5) });
expect("跌到：现价低于提醒价", hits.some(x => x.id === "b") && !hits.some(x => x.id === "a"));
expect("空列表 / 空行情不报", G.priceAlertsHit([], { MA0: q(1) }).length === 0 && G.priceAlertsHit(null, null).length === 0);

// 14 止损判定（stopHit）与了结记录的事实数（closedStats / stopOutcome）
expect("stopHit：多单现价等于止损算到、高一分不算", G.stopHit({ dir: "long", stop: 98 }, q(98)) && !G.stopHit({ dir: "long", stop: 98 }, q(98.01)));
expect("stopHit：没写止损 / 没行情都不算", !G.stopHit({ dir: "long", stop: null }, q(1)) && !G.stopHit({ dir: "long", stop: 98 }, null) && !G.stopHit({ dir: "short", stop: 98 }, q(null)));
// 三笔已了结：豆粕多 3240→3250 止损 3230（线内离场，+100 元，拿 12 分钟）；甲醇多 2400→2380 止损 2390（过线 10 点才平，-200 元，拿 47 分钟）；
// 没乘数的品种（拿 31 分钟）；最后一笔还没平，不算
const closed = [
  { sym: "M0", dir: "long", ts: now - 12 * 60000, closeTs: now, closePrice: 3250, stop: 3230, yuan: 100, pts: 10 },
  { sym: "MA0", dir: "long", ts: now - 47 * 60000, closeTs: now - 1000, closePrice: 2380, stop: 2390, yuan: -200, pts: -20 },
  { sym: "ZZ9", dir: "short", ts: now - 31 * 60000, closeTs: now - 2000, closePrice: 5, stop: null, yuan: null, pts: 5 },
  { sym: "V0", dir: "short", ts: now - 5 * 60000 },
];
let cs = G.closedStats(closed, 30);
expect("了结：只数已平的，金额只算有乘数的品种", cs.n === 3 && cs.yuanN === 2 && cs.yuanSum === -100 && cs.winN === 1, JSON.stringify(cs));
expect("了结：平均拿 30 分钟，拿过线的 2 笔", cs.avgMin === 30 && cs.lateN === 2, JSON.stringify(cs));
expect("了结：写了止损的 2 笔里 1 笔离场价过线", cs.stopN === 2 && cs.overN === 1, JSON.stringify(cs));
expect("离场价相对止损线：线内为负、过线为正、没写为止", G.stopOutcome(closed[0]) === -20 && G.stopOutcome(closed[1]) === 10 && G.stopOutcome(closed[2]) === null);
expect("空单：平仓价高于止损才是过线", G.stopOutcome({ dir: "short", stop: 100, closePrice: 103 }) === 3 && G.stopOutcome({ dir: "short", stop: 100, closePrice: 97 }) === -3);
expect("空清单 / 没设时间线", G.closedStats([], 30).n === 0 && G.closedStats(null, 0).avgMin === null);

// 15 今天最多亏（手机上自己设的停手线）：这个交易日里了结的单的合计盈亏 + 手里的单按最新价的浮动盈亏（元）；算不出金额的不当成 0
// 四笔都是昨天开的：-150 元（40 分钟前平）、+60 元（45 分钟前平）、-500 元（24 小时前平 → 不算今天）、算不出金额的（35 分钟前平）
const rec = (id, sym, yuanV, closedMinAgo) => ({ id, sym, dir: "long", price: 100, stop: 99, lots: 1, ts: now - 26 * 3600000, closeTs: now - closedMinAgo * 60000, closePrice: 90, yuan: yuanV });
const lostBook = { open: [], closed: [rec("c1", "M0", -150, 40), rec("c2", "M0", 60, 45), rec("c3", "M0", -500, 1440), rec("c4", "ZZ9", null, 35)] };
let ps = G.posSummary(lostBook, "", "", now);
expect("今天了结的合计：-150 + 60 = -90 元，算不出的那笔单独数，昨天的算不进来", ps.realizedToday === -90 && ps.realizedN === 2 && ps.unknownN === 1, JSON.stringify(ps));
// 手里三笔（5 分钟前开的）：豆粕多 100、2 手，现价 98（-2 点 × 10 元 × 2 手 = -40 元）；甲醇多 100、1 手，现价 102（+20 元）；没乘数的算不出
const pos = (id, sym, lots) => ({ id, sym, dir: "long", price: 100, lots, ts: now - 5 * 60000 });
const multOf = sym => ({ M0: 10, MA0: 10 })[sym] || null;
const quotes = { M0: q(98), MA0: q(102), ZZ9: q(50) };
let fl = G.floatingSum({ open: [pos("a", "M0", 2), pos("b", "MA0", 1), pos("c", "ZZ9", 1)] }, multOf, quotes);
expect("浮动：现价 × 乘数 × 手数，算不出的单独数", fl.yuan === -20 && fl.n === 2 && fl.unknownN === 1, JSON.stringify(fl));
expect("没有行情的单算不出浮动", G.floatingSum({ open: [pos("a", "M0", 1)] }, multOf, {}).yuan === 0 && G.floatingSum({ open: [pos("a", "M0", 1)] }, multOf, {}).unknownN === 1);
let ls = G.lossState(lostBook, { daily_loss_max: 80 }, now, { multOf, quotes });
expect("只算了结的 -90 元，过了 80 元的停手线", ls.hit && ls.over && ls.total === -90 && ls.floatingN === 0, JSON.stringify(ls));
expect("没到停手线：hit 是 false；没设：null", G.lossState(lostBook, { daily_loss_max: 100 }, now).hit === false && G.lossState(lostBook, null, now) === null && G.lossState(lostBook, { daily_loss_max: 0 }, now) === null);
expect("正好亏到线也算到", G.lossState({ open: [], closed: [rec("x", "M0", -100, 40)] }, { daily_loss_max: 100 }, now).over);
expect("全是算不出金额的：合计是 0，不碰线", G.lossState({ open: [pos("c", "ZZ9", 1)], closed: [rec("x", "ZZ9", null, 40)] }, { daily_loss_max: 1 }, now, { multOf, quotes }).hit === false);
// 了结 -90 + 浮动 -20 = -110：只看了结没到 100 元的线，加上浮动就到了
const mixed = { open: [pos("a", "M0", 2), pos("b", "MA0", 1), pos("c", "ZZ9", 1)], closed: lostBook.closed };
ls = G.lossState(mixed, { daily_loss_max: 100 }, now, { multOf, quotes });
expect("了结 + 浮动一起算：-90 + -20 = -110 元", ls.total === -110 && ls.over && ls.hit && ls.floating === -20 && ls.floatingN === 2, JSON.stringify(ls));
let lt = G.lossText(ls);
expect("过线时的话：了结、浮动、合计、你定的线都有", /今天已经亏到停手线：了结 -90 元 \+ 手里浮动 -20 元 = -110 元（你定的 -100 元）/.test(lt.text) && /今天了结 2 笔、手里 2 笔按最新价算浮动/.test(lt.detail) && /另有 2 笔没有行情或乘数/.test(lt.detail) && /你自己定的规则/.test(lt.detail), JSON.stringify(lt));
expect("手里没有单时不说浮动", /今天已经亏到停手线：了结 -90 元 = -90 元（你定的 -80 元）/.test(G.lossText(G.lossState(lostBook, { daily_loss_max: 80 }, now)).text));
// 锁：今天到过线之后，浮动回到线内也算到了；换一个交易日就失效
const back = { open: [pos("b", "MA0", 1)], closed: lostBook.closed };   // 手里只剩赚着的甲醇：-90 + 20 = -70
ls = G.lossState(back, { daily_loss_max: 100 }, now, { multOf, quotes });
expect("浮动回到线内：没上锁就不算到了", ls.hit === false && ls.over === false && ls.total === -70, JSON.stringify(ls));
ls = G.lossState(back, { daily_loss_max: 100 }, now, { multOf, quotes, stopDay: { day: G.tradingDay(now) } });
lt = G.lossText(ls);
expect("上过锁：浮动回来了也算到了，话里说明是「到过」并摆出现在的数", ls.hit && ls.over === false && /今天已经亏到过停手线（你定的 -100 元）/.test(lt.text) && /现在合计 了结 -90 元 \+ 手里浮动 \+20 元 = -70 元/.test(lt.detail), JSON.stringify(lt));
expect("锁只在那个交易日内有效", G.lossState(back, { daily_loss_max: 100 }, now, { multOf, quotes, stopDay: { day: "1999-01-01" } }).hit === false);
expect("今天赚着的不算亏到线", G.lossState({ open: [], closed: [rec("x", "M0", 300, 40)] }, { daily_loss_max: 100 }, now).hit === false);
// 持仓提醒
al = G.positionAlerts(lostBook, redline, now, { rules: { daily_loss_max: 80 } });
expect("持仓提醒里带着它（排在开到上限之后）", al.length === 1 && al[0].kind === "loss" && al[0].level === "red" && /-90 元/.test(al[0].text), al.map(x => x.kind + ":" + x.text).join(","));
expect("不传手机上设的规则就不判停手线（红线文件里没有这一项）", G.positionAlerts(lostBook, redline, now).every(x => x.kind !== "loss"));
expect("不传乘数和行情就算不了浮动", !G.positionAlerts({ open: [pos("a", "M0", 2)], closed: [] }, redline, now, { rules: { daily_loss_max: 15 } }).some(x => x.kind === "loss"));
al = G.positionAlerts({ open: [pos("a", "M0", 2)], closed: [] }, redline, now, { rules: { daily_loss_max: 15 }, multOf, quotes });
expect("传了就算得出：浮动 -40 元过了 15 元的线", al.some(x => x.kind === "loss" && /手里浮动 -40 元 = -40 元/.test(x.text)), al.map(x => x.text).join(" | "));

// 16 自检接入停手线：到了红灯、没到把数摆出来（info）、没设不提
const bkCtx = Object.assign(ctx("M0", 15, snap("趋势上行", "增仓上行", 3240)), { book: lostBook, nowMs: now, multOf, quotes });
r = G.runCheck({ symbol: "M0", dir: "long", held: 0, stop: 3200 }, Object.assign({}, bkCtx, { rules: { daily_loss_max: 80 } }));
expect("亏到停手线 = 红灯，写明按几笔算的", r.verdict === "red" && r.items.some(x => x.level === "red" && /今天已经亏到停手线：了结 -90 元 = -90 元（你定的 -80 元）/.test(x.title) && /今天了结 2 笔/.test(x.detail) && /没登记的不在里面/.test(x.detail)), titles(r, "red"));
expect("停手线的说明里不冒充统计结论，写的是「你自己定的规则」", r.items.filter(x => /停手线/.test(x.title)).every(x => /你自己定的规则/.test(x.detail) && !/标准误/.test(x.detail)), titles(r, "red"));
r = G.runCheck({ symbol: "M0", dir: "long", held: 0, stop: 3200 }, Object.assign({}, bkCtx, { rules: { daily_loss_max: 300 } }));
expect("没到停手线 = 不亮灯，只把数摆出来", r.verdict === "green" && r.red === 0 && r.yellow === 0 && r.items.some(x => x.level === "info" && /今天合计 -90 元（了结 -90 元），停手线 -300 元/.test(x.title)), r.items.map(x => x.level + ":" + x.title).join(" | "));
r = G.runCheck({ symbol: "M0", dir: "long", held: 0, stop: 3200 }, Object.assign({}, bkCtx, { book: mixed, rules: { daily_loss_max: 100 } }));
expect("了结没到线、加上浮动到了 = 红灯", r.items.some(x => x.level === "red" && /了结 -90 元 \+ 手里浮动 -20 元 = -110 元（你定的 -100 元）/.test(x.title)), titles(r, "red"));
r = G.runCheck({ symbol: "M0", dir: "long", held: 0, stop: 3200 }, Object.assign({}, bkCtx, { book: back, rules: { daily_loss_max: 100 }, stopDay: { day: G.tradingDay(now) } }));
expect("今天到过线（已上锁）= 红灯，哪怕浮动回来了", r.items.some(x => x.level === "red" && /今天已经亏到过停手线/.test(x.title) && /现在合计 了结 -90 元 \+ 手里浮动 \+20 元 = -70 元/.test(x.detail)), r.items.map(x => x.level + ":" + x.title + "／" + x.detail).join(" | "));
r = G.runCheck({ symbol: "M0", dir: "long", held: 0, stop: 3200 }, bkCtx);
expect("没设停手线 = 不提", r.items.every(x => !/停手线/.test(x.title)), r.items.map(x => x.title).join(" | "));

// 17 按「这单最多亏多少元」反推止损价：点数 × 乘数 × 手数 = 金额
expect("多单在现价下方、空单在上方", G.stopFor(100, "long", 3366, 10, 1, 0) === 3356 && G.stopFor(200, "short", 3366, 10, 1, 0) === 3386);
expect("手数越多、每手能亏的点数越少", G.stopFor(100, "long", 3366, 10, 2, 0) === 3361 && G.stopFor(100, "long", 3366, 10, 5, 0) === 3364);
expect("小数位数跟着现价走", G.stopFor(100, "long", 589.3, 1000, 1, 1) === 589.2 && G.stopFor(100, "long", 3366, 3, 3) === 3354.89);
expect("没有乘数 / 现价 / 手数 / 金额 → null", G.stopFor(100, "long", 3366, null, 1) === null && G.stopFor(100, "long", null, 10, 1) === null && G.stopFor(100, "long", 3366, 10, 0) === null && G.stopFor(0, "long", 3366, 10, 1) === null);
expect("算出来不在 0 以上 → null", G.stopFor(1e9, "long", 3366, 10, 1) === null);

// 18 行情停更：盯着的品种正在交易、太久没拿到新行情才算；刚回到前台的不算；没有要盯的不算
const T0 = Date.UTC(2026, 11, 7, 6, 0);   // 北京时间周一 14:00
expect("拿到行情 20 秒内不算停更", G.quoteStale({ qTs: T0, watching: true, pollMs: 8000 }, T0 + 19999) === null);
expect("拉失败过：满 20 秒就算停更", G.quoteStale({ qTs: T0, watching: true, failing: true, pollMs: 8000 }, T0 + 20000).ageMs === 20000);
expect("没失败只是慢：等到三个拉取周期（44 秒）", G.quoteStale({ qTs: T0, watching: true, pollMs: 8000 }, T0 + 43999) === null && G.quoteStale({ qTs: T0, watching: true, pollMs: 8000 }, T0 + 44000).failing === false);
expect("休市时拉得慢，门槛跟着放长（200 秒）", G.quoteStale({ qTs: T0, watching: true, pollMs: 60000 }, T0 + 199999) === null && G.quoteStale({ qTs: T0, watching: true, pollMs: 60000 }, T0 + 200000) !== null);
expect("没有正在交易的品种要盯 → 不报", G.quoteStale({ qTs: T0, watching: false, failing: true, pollMs: 8000 }, T0 + 3600000) === null);
expect("刚回到前台 5 秒内不报（第一个请求还没回来）", G.quoteStale({ qTs: T0, watching: true, pollMs: 8000, wakeMs: T0 + 600000 }, T0 + 604000) === null &&
  G.quoteStale({ qTs: T0, watching: true, pollMs: 8000, wakeMs: T0 + 600000 }, T0 + 605000).ageMs === 605000);
expect("从没拿到过行情 / 什么都没传 → null", G.quoteStale({ qTs: 0, watching: true, failing: true }, T0) === null && G.quoteStale(null, T0) === null && G.quoteStale(undefined, T0) === null);
let st1 = G.staleText({ ageMs: 65000, failing: true }, T0, "请求超时");
expect("提示写明停了多久、上次几点拿到、失败原因、现在有什么看不到", st1.head === "行情停更 1 分 05 秒" && /上次 14:00:00 拿到行情（请求超时）/.test(st1.sub) && /止损到没到、到价提醒/.test(st1.sub), JSON.stringify(st1));
st1 = G.staleText({ ageMs: 3725000, failing: false }, T0, "");
expect("过一个多小时换成「小时 分」；没有原因不写括号", st1.head === "行情停更 1 小时 02 分" && /上次 14:00:00 拿到行情。/.test(st1.sub), JSON.stringify(st1));

// 19 没盯着的那段时间：用 1 分钟线补查到没到过止损线 / 提醒价。分钟线的标签是这一分钟的结束时刻："14:02" 这一根覆盖 14:01:00–14:01:59
const M = min => T0 + min * 60000;   // 以 14:00 为起点
const mk = (min, high, low) => ({ ts: M(min), high: high, low: low });
//        标签   高    低
const bars = [mk(0, 101, 90),     // 覆盖 13:59–14:00：正好在窗口开始那一刻走完，不算
  mk(1, 102, 100.5), mk(2, 103, 94), mk(4, 100, 99.5), mk(5, 99, 98), mk(6, 100.5, 96),
  mk(7, 101, 93)];                 // 覆盖 14:06–14:07：窗口结束之后才开始
const minuteOf = sym => (sym === "MA0" ? bars : sym === "V0" ? bars.slice().reverse() : null);
let gh = G.gapHits([{ id: "s1", sym: "MA0", side: "below", price: 99, since: 0 }], minuteOf, M(0), M(6));
expect("多单止损 99：窗口里最低到过 94（14:01 那一分钟），报最深的那一根", gh.length === 1 && gh[0].id === "s1" && gh[0].ext === 94 && gh[0].at === M(1), JSON.stringify(gh));
expect("窗口开始前（13:59 最低 90）、结束后（14:06 最低 93）的那两根都不算", G.gapHits([{ id: "s", sym: "MA0", side: "below", price: 91, since: 0 }], minuteOf, M(0), M(6)).length === 0 &&
  G.gapHits([{ id: "s", sym: "MA0", side: "below", price: 93.5, since: 0 }], minuteOf, M(0), M(6)).length === 0);
gh = G.gapHits([{ id: "s2", sym: "MA0", side: "below", price: 96, since: 0 }], minuteOf, M(0), M(6));
expect("止损 96：14:01 最低 94 和 14:05 最低 96 都碰到，取更深的 94", gh.length === 1 && gh[0].ext === 94 && gh[0].at === M(1), JSON.stringify(gh));
gh = G.gapHits([{ id: "s3", sym: "MA0", side: "below", price: 96, since: M(5) }], minuteOf, M(0), M(6));
expect("止损是 14:05 才写的：只看之后的那几分钟 → 14:05 最低 96", gh.length === 1 && gh[0].ext === 96 && gh[0].at === M(5), JSON.stringify(gh));
expect("线是窗口结束那一刻才定的 → 什么都不算", G.gapHits([{ id: "s", sym: "MA0", side: "below", price: 90, since: M(6) }], minuteOf, M(0), M(6)).length === 0);
gh = G.gapHits([{ id: "s4", sym: "MA0", side: "above", price: 102, since: 0 }], minuteOf, M(0), M(6));
expect("空单的止损（涨到）：看最高价，最高 103 在 14:01 那一分钟", gh.length === 1 && gh[0].ext === 103 && gh[0].at === M(1) && gh[0].side === "above", JSON.stringify(gh));
expect("等于线价也算碰到；高一分不算（都只看 14:05 之后那一根）", G.gapHits([{ id: "s", sym: "MA0", side: "below", price: 96, since: M(5) }], minuteOf, M(0), M(6)).length === 1 &&
  G.gapHits([{ id: "s", sym: "MA0", side: "below", price: 95.99, since: M(5) }], minuteOf, M(0), M(6)).length === 0);
gh = G.gapHits([{ id: "a", sym: "MA0", side: "below", price: 99, since: 0 }, { id: "b", sym: "V0", side: "above", price: 102.5, since: 0 },
  { id: "c", sym: "ZZ0", side: "below", price: 100, since: 0 }, { id: "d", sym: "MA0", side: "below", price: 0, since: 0 }, null],
  minuteOf, M(0), M(6));
expect("多条线各查各的：顺序倒过来的分钟线结果一样；没有分钟线的、价格不对的都跳过", gh.length === 2 && gh[0].id === "a" && gh[1].id === "b" && gh[1].ext === 103, JSON.stringify(gh));
expect("没有线 / 没有分钟线 / 窗口为空 → 空", G.gapHits([], minuteOf, M(0), M(6)).length === 0 && G.gapHits(null, minuteOf, M(0), M(6)).length === 0 &&
  G.gapHits([{ id: "s", sym: "MA0", side: "below", price: 99 }], null, M(0), M(6)).length === 0 && G.gapHits([{ id: "s", sym: "MA0", side: "below", price: 99 }], () => [null, { ts: 0 }], M(0), M(6)).length === 0);
// 怎么说
let gt = G.gapText({ sym: "MA0", side: "below", price: 99, ext: 94, at: M(1), dir: "long" }, { nameOf: () => "甲醇", last: 99.5, from: M(0), to: M(6) });
expect("止损到过线：哪一分钟、最低多少、现在多少；说明里带着那段时间和「一分钟以内看不到」", gt.text === "甲醇多单的止损 99 到过线：14:01 那一分钟最低 94，现在 99.5" && gt.short === "甲醇的止损到过线" &&
  /没盯着的那段时间（14:00 到 14:06）/.test(gt.detail) && /现在在止损线里面/.test(gt.detail) && /一分钟以内/.test(gt.detail), JSON.stringify(gt));
gt = G.gapText({ sym: "MA0", side: "above", price: 102, ext: 103, at: M(1) - 86400000, dir: "short" }, { nameOf: () => "甲醇", last: 102.5, from: M(0) - 86400000, to: M(6) });
expect("空单看最高价；现在还在止损线外面；跨了天的时间和触碰的那一分钟都带上月日", /甲醇空单的止损 102 到过线：12-06 14:01 那一分钟最高 103，现在 102\.5/.test(gt.text) &&
  /没盯着的那段时间（12-06 14:00 到 12-07 14:06）/.test(gt.detail) && /现在还在止损线外面/.test(gt.detail), JSON.stringify(gt));
gt = G.gapText({ sym: "MA0", side: "below", price: 100, ext: 94, at: M(1) }, { nameOf: () => "甲醇", from: M(0), to: M(6) });
expect("到价提醒：跌到过、提醒用掉；没有现价就不提现在", gt.text === "⏰ 甲醇 跌到过 100：14:01 那一分钟最低 94" && gt.short === "甲醇跌到过 100" && /提醒用掉了/.test(gt.detail) && !/现在/.test(gt.text), JSON.stringify(gt));
gt = G.gapText({ sym: "MA0", side: "above", price: 100, ext: 103, at: M(2) }, {});
expect("不传名称就用代码；不传那段时间的起止就只写哪一分钟（带上月日）；涨到过", gt.text === "⏰ MA0 涨到过 100：12-07 14:02 那一分钟最高 103" && gt.short === "MA0涨到过 100" &&
  /没盯着的那段时间里，1 分钟线碰到了这条提醒价/.test(gt.detail), JSON.stringify(gt));

// 20 记错了能改、能撤：改开仓价 / 手数 / 方向；撤销了结
const orig = { id: "p1", sym: "MA0", dir: "long", price: 3380, stop: 3346, lots: 1, ts: M(0), stopTs: M(0) };
let ep = G.editPosition(orig, { price: "3378", lots: "2", dir: "long" }, 3366);
expect("改开仓价和手数：别的不动，止损还在对的一侧就留着", ep.ok && ep.pos.price === 3378 && ep.pos.lots === 2 && ep.pos.stop === 3346 && ep.pos.stopTs === M(0) && ep.pos.ts === M(0) && !ep.stopCleared, JSON.stringify(ep));
expect("原来那笔没被改动（返回的是新对象）", orig.price === 3380 && orig.lots === 1 && orig.dir === "long");
ep = G.editPosition(orig, { price: "3380", lots: "1", dir: "short" }, 3366);
expect("多改成空：原来的止损 3346 落在错的一侧（空单的止损要高于现价），清掉", ep.ok && ep.stopCleared && ep.pos.dir === "short" && ep.pos.stop === null && ep.pos.stopTs === 0, JSON.stringify(ep));
ep = G.editPosition(orig, { price: "3380", lots: "1", dir: "short" }, 3300);
expect("方向改了、止损还在对的一侧（3346 高于现价 3300）就留着", ep.ok && !ep.stopCleared && ep.pos.stop === 3346 && ep.pos.stopTs === M(0), JSON.stringify(ep));
ep = G.editPosition(orig, { price: "3380", lots: "1", dir: "short" }, null);
expect("没有现价判断不了：止损先留着", ep.ok && !ep.stopCleared && ep.pos.stop === 3346, JSON.stringify(ep));
ep = G.editPosition(orig, { price: "abc", lots: "1", dir: "long" }, 3366);
expect("开仓价不对 → 不收，说明原因", !ep.ok && /开仓价/.test(ep.why) && ep.pos === null, JSON.stringify(ep));
ep = G.editPosition(orig, { price: "3380", lots: "1.5", dir: "long" }, 3366);
expect("手数不是整数 → 不收", !ep.ok && /手数/.test(ep.why), JSON.stringify(ep));
expect("手数 0 / 负数 / 空 → 都不收", [0, -1, ""].map(l => G.editPosition(orig, { price: "3380", lots: l, dir: "long" }, 3366).ok).join() === "false,false,false");
expect("方向不认识按多单算", G.editPosition(orig, { price: "3380", lots: "1", dir: "xxx" }, 3366).pos.dir === "long");
const closedRec = Object.assign({}, orig, { closeTs: M(40), closePrice: 3350, pts: -30, yuan: -300 });
const reopened = G.reopenClosed(closedRec);
expect("撤销了结：回到手里的单，去掉平仓那几项，开仓时间、价、止损、手数都是开仓时的", reopened.id === "p1" && reopened.ts === M(0) && reopened.price === 3380 && reopened.stop === 3346 && reopened.stopTs === M(0) &&
  reopened.lots === 1 && reopened.dir === "long" && reopened.closeTs === undefined && reopened.closePrice === undefined && reopened.pts === undefined && reopened.yuan === undefined, JSON.stringify(reopened));
expect("认不全的记录撤不了", G.reopenClosed({ sym: "MA0" }) === null && G.reopenClosed(null) === null && G.reopenClosed({ id: "x", sym: "MA0", ts: M(0), price: 0 }) === null);

// 21 K 线拿不到的时候：哪些分析算「旧的」、怎么说；补查里哪些线是「没查成」（和「没碰到过」是两回事）
{
  const now = M(40);   // 14:40，正在交易
  const sa = o => G.staleAnalysis(o, now);
  expect("旧分析：正在交易、过了 5 分钟没重算、K 线这会儿拿不到 → 旧的", sa({ snapTs: M(34), kFailTs: M(39), active: true }).ageMs === 6 * 60000);
  expect("旧分析：差一秒不到 5 分钟不算（偶尔失败几十秒内就补上了），满 5 分钟才算", sa({ snapTs: M(35) + 1, kFailTs: M(39), active: true }) === null && sa({ snapTs: M(35), kFailTs: M(39), active: true }) !== null);
  expect("旧分析：不在交易不算（收盘前算的那份一直有效）", sa({ snapTs: M(10), kFailTs: M(39), active: false }) === null);
  expect("旧分析：K 线的失败满两分钟就不算「这会儿拿不到」（多半早恢复了）", sa({ snapTs: M(10), kFailTs: M(38), active: true }) === null && sa({ snapTs: M(10), kFailTs: M(38) + 1, active: true }) !== null);
  expect("旧分析：没算过 / 没失败过 / 参数缺了都不算", sa({ snapTs: 0, kFailTs: M(39), active: true }) === null && sa({ snapTs: M(10), kFailTs: 0, active: true }) === null &&
    sa(null) === null && sa(undefined) === null);
  expect("两个门槛：5 分钟、2 分钟", G.STALE_ANALYSIS_MS === 5 * 60000 && G.KFAIL_FRESH_MS === 120000);

  const t1 = G.staleKText({ names: ["甲醇", "纯碱"], oldestTs: M(31), why: "行情接口返回 404：File not found." });
  expect("提示条：主页面说哪几个品种、最早的一份几点算的、为什么、哪些还是实的",
    t1.head === "K 线没更新，这几个品种的分析是旧的" &&
    t1.sub === "最早的一份是 14:31 算的（甲醇、纯碱），之后没再算出来：K 线拿不到（行情接口返回 404：File not found.）。价格是实时的；卡片上的资金方向、图上的 K 线没跟上", JSON.stringify(t1));
  const many = G.staleKText({ names: ["a", "b", "c", "d", "e"], oldestTs: M(31), why: "" });
  expect("提示条：多于 3 个只列前 3 个、写「等 N 个」；没有原因就不带括号",
    many.sub === "最早的一份是 14:31 算的（a、b、c 等 5 个），之后没再算出来：K 线拿不到。价格是实时的；卡片上的资金方向、图上的 K 线没跟上", many.sub);
  const t2 = G.staleKText({ names: ["甲醇", "纯碱"], oldestTs: M(31), why: "x", name: "甲醇", snapTs: M(34) });
  expect("提示条：品种页里正在看的品种单独点名", t2.head === "甲醇的分析是旧的" &&
    t2.sub === "这份是 14:34 算的，之后没再算出来：K 线拿不到（x）。价格是实时的；下面的资金方向、图上的 K 线没跟上", JSON.stringify(t2));
  expect("提示条：正在看的品种不在名单里就说全部；名单空了什么都不说",
    G.staleKText({ names: ["甲醇"], name: "纯碱", snapTs: M(34) }).head.indexOf("这几个品种") > 0 && G.staleKText({ names: [] }) === null && G.staleKText(null) === null);

  const lv = (id, sym, since) => ({ id: id, sym: sym, side: "below", price: 3300, since: since || 0 });
  const from = M(10), to = M(40), start = from - 15000;   // 窗口 14:10 到 14:40，往前多让 15 秒
  const rowsOf = sym => sym === "MA0" ? [mk(5, 3, 3), mk(12, 3, 3), mk(39, 3, 3)]     // 最早的一根 14:05，早于窗口开始：够得着
    : sym === "RB0" ? [mk(30, 3, 3), mk(39, 3, 3)]                                       // 最早的一根 14:30：14:10 到 14:29 是空白
    : sym === "V0" ? [mk(11, 3, 3), mk(39, 3, 3)]                                        // 最早的一根 14:11：只差十几秒（开盘前那种），不算
    : sym === "TA0" ? [] : null;
  const u1 = G.gapUnchecked([lv("a", "MA0"), lv("a2", "MA0"), lv("b", "RB0"), lv("c", "V0"), lv("d", "TA0"), lv("e", "ZZ0"), lv("f", "SA0", M(32))], rowsOf, start, to);
  expect("没查成：分钟线没拿到的（空的 / 拉失败的）和前头查不到的分开列，去重",
    JSON.stringify(u1) === JSON.stringify({ noRows: ["TA0", "ZZ0", "SA0"], tooLong: ["RB0"] }), JSON.stringify(u1));
  expect("没查成：止损是窗口中间才写的，只看写下之后——够得着就不算",
    JSON.stringify(G.gapUnchecked([lv("g", "RB0", M(31))], rowsOf, start, to)) === JSON.stringify({ noRows: [], tooLong: [] }) &&
    JSON.stringify(G.gapUnchecked([lv("g2", "RB0", M(12))], rowsOf, start, to).tooLong) === JSON.stringify(["RB0"]));
  expect("没查成：什么都没传就是都没查成之外的空", JSON.stringify(G.gapUnchecked(null, rowsOf, start, to)) === JSON.stringify({ noRows: [], tooLong: [] }) &&
    JSON.stringify(G.gapUnchecked([lv("x", "MA0", 0)], null, start, to).noRows) === JSON.stringify(["MA0"]));

  const nameOf = s => ({ MA0: "甲醇", RB0: "纯碱" })[s] || s;
  const m1 = G.gapMissText({ miss: "norows", syms: ["MA0", "RB0"], why: "行情接口返回 404：File not found." }, { nameOf: nameOf, from: from, to: to });
  expect("没查成怎么说：分钟线拿不到——哪段时间、哪些品种、为什么，并且写明这不是「没碰到过」",
    m1.text === "没盯着的那段时间没查成：甲醇、纯碱的分钟线拿不到" &&
    m1.short === "甲醇、纯碱的补查没做成" &&
    m1.detail === "回到 App 后本该拿 1 分钟线补查没盯着的那段时间（14:10 到 14:40）里止损线、提醒价到没到过，但甲醇、纯碱的分钟线拿不到（行情接口返回 404：File not found.），这一遍什么都没对上。" +
      "到没到过线不知道——这不是「没碰到过」，请自己对一下那段时间的成交。", JSON.stringify(m1));
  const m2 = G.gapMissText({ miss: "toolong", syms: ["MA0"], why: "" }, { nameOf: nameOf, from: from, to: to });
  expect("没查成怎么说：太长了，前头那段查不到",
    m2.text === "没盯着的那段时间太长，甲醇只查了后一段" && m2.short === "甲醇有一段没查成" &&
    m2.detail === "回到 App 后本该拿 1 分钟线补查没盯着的那段时间（14:10 到 14:40）里止损线、提醒价到没到过，但这段时间太长，甲醇前头那几天的 1 分钟线新浪已经不提供了（只有最近三个交易日左右）。" +
      "到没到过线不知道——这不是「没碰到过」，请自己对一下那段时间的成交。", JSON.stringify(m2));
  const m3 = G.gapMissText({ miss: "norows", syms: ["MA0"] }, {});
  expect("没查成怎么说：时间和名字都没传也说得通（不留空括号）", m3.text === "没盯着的那段时间没查成：MA0的分钟线拿不到" && m3.detail.indexOf("（）") < 0 && m3.detail.indexOf("没盯着的那段时间里") > 0, JSON.stringify(m3));
  expect("没查成怎么说：空输入不抛错", typeof G.gapMissText(null, {}).text === "string" && typeof G.gapMissText({ miss: "toolong", syms: [] }, {}).short === "string");
}

console.log(fails ? `\n${fails} 条没过` : "\n自检逻辑全部通过");
process.exit(fails ? 1 : 0);
