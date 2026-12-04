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
al = G.positionAlerts(withStop, redline, now, s => s, { MA0: q(98), V0: q(103), M0: q(50) });
expect("多单现价等于止损 → 止损价到了", al.some(x => x.kind === "stop" && x.id === "MA0long5" && /现价 98/.test(x.text) && /止损 98/.test(x.text)), al.map(x => x.text).join(" | "));
expect("空单现价穿过止损 → 止损价到了", al.some(x => x.kind === "stop" && x.id === "V0short5"));
expect("没写止损价的不判", !al.some(x => x.kind === "stop" && /M0/.test(x.text)));
expect("止损价到了排在最前面", al[0].kind === "stop", al.map(x => x.kind).join(","));
expect("不传行情就不判止损", G.positionAlerts(withStop, redline, now, s => s).every(x => x.kind !== "stop"));
expect("现价没到止损不提醒", G.positionAlerts({ open: [Object.assign(p("MA0", "long", 5), { stop: 98 })], closed: [] }, redline, now, s => s, { MA0: q(98.01) }).every(x => x.kind !== "stop"));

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

console.log(fails ? `\n${fails} 条没过` : "\n自检逻辑全部通过");
process.exit(fails ? 1 : 0);
