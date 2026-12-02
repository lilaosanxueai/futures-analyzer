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

console.log(fails ? `\n${fails} 条没过` : "\n自检逻辑全部通过");
process.exit(fails ? 1 : 0);
