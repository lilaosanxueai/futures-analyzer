/*
 * 引擎里「今天」的口径（Node，不需要网络）：engine.js 的 tradingDayOf / intradayFlow / detectTraps。
 * 和 test_sessions.py 里的同名用例一一对应（数字一样）。改了 engine.js 的日内窗口、陷阱检测之后跑一次。
 *   node android/test_engine.js
 */
"use strict";
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const E = require("./app/src/main/assets/engine.js");
const S = require("./app/src/main/assets/sources.js");

const DATA = JSON.parse(fs.readFileSync(path.join(__dirname, "app", "src", "main", "assets", "data.json"), "utf8"));   // 真的 data.json：剧本是从这里来的
E.setData(DATA);

let n = 0;
const ok = name => { n++; console.log("\u2713 " + name); };
const label = ms => new Date(ms + 8 * 3600000).toISOString().slice(0, 19).replace("T", " ");

/** 从 start（"2026-12-04 21:01"）起连续 n 分钟的线，开高低收都一样（造一段平着走的行情） */
function run(start, n, o, h, l, c, v = 10) {
  const t0 = S.barLabelMs(start + ":00");
  return Array.from({ length: n }, (_, i) => ({ datetime: label(t0 + i * 60000), open: o, high: h, low: l, close: c, volume: v, position: 194000 }));
}

// ---- 分钟线标签 → 交易日
const key = E.tradingDayOf;
assert.strictEqual(key("2026-12-04 09:01:00"), "2026-12-04");
assert.strictEqual(key("2026-12-04 19:59:00"), "2026-12-04");
assert.strictEqual(key("2026-12-04 20:00:00"), "2026-12-07");     // 周五晚上归下周一
assert.strictEqual(key("2026-12-07 21:01:00"), "2026-12-08");     // 周一夜盘归周二
assert.strictEqual(key("2026-12-05 00:01:00"), "2026-12-07");     // 周六凌晨归下周一
assert.strictEqual(key("2026-12-05 02:30:00"), "2026-12-07");
assert.strictEqual(key("2026-12-08 00:30:00"), "2026-12-08");     // 周二凌晨不换日
assert.strictEqual(key("2026-12-08 02:30:00"), "2026-12-08");
assert.strictEqual(key(""), "");
assert.strictEqual(key(null), "");
assert.strictEqual(key("坏数据"), "坏数据");
assert.strictEqual(key("2026-12-04"), "2026-12-04");
assert.strictEqual(key("2026-13-01 21:00:00"), "2026-13-01");     // 日期本身不对的也不归次日
assert.strictEqual(key("2026-02-30 10:00:00"), "2026-02-30");
ok("分钟线标签 → 交易日：20:00 起归下一个交易日，周五夜盘和周六凌晨归下周一；认不出的照旧拿前 10 位");

// ---- 日内读数的「今天」
const day = run("2026-12-04 09:01", 40, 100, 110, 99, 100);        // 周五日盘：冲过 110
const night = run("2026-12-04 21:01", 40, 95, 96, 94, 95);         // 周五夜盘：在 95 一带
const small = run("2026-12-05 00:01", 10, 95, 95.5, 94.5, 95.2);   // 周六凌晨：接着走
const mon = run("2026-12-07 09:01", 40, 97, 98, 96, 97);           // 周一日盘

let got = E.intradayFlow(day.concat(night));
assert.strictEqual(got.day_high, 96);
assert.strictEqual(got.day_low, 94);
assert.strictEqual(got.vwap, 95);
assert.strictEqual(got.pos_pct, 50);
got = E.intradayFlow(day.concat(night, small));
assert.deepStrictEqual([got.day_high, got.day_low, got.vwap], [96, 94, 95.04]);
got = E.intradayFlow(day.concat(night, small, mon));
assert.deepStrictEqual([got.day_high, got.day_low], [98, 94]);
got = E.intradayFlow(mon.concat(run("2026-12-07 10:31", 40, 97.5, 98, 96.5, 97.5)));
assert.deepStrictEqual([got.day_high, got.day_low], [98, 96]);
got = E.intradayFlow(run("2026-12-03 21:01", 40, 95, 96, 94, 95).concat(run("2026-12-04 00:01", 10, 95, 95.5, 94.5, 95.2), day));
assert.deepStrictEqual([got.day_high, got.day_low], [110, 94]);
ok("日内读数的「今天」按交易日取：晚上不带走完的日盘，跨零点不换日，周一日盘连着周五夜盘；没有夜盘的照旧");

// ---- 陷阱检测
const ts = { last: 100.0 }, cap = { oi_pct: null };
const kinds = rows => E.detectTraps(rows, ts, cap, {}, "观察期").map(t => t.type).sort();
const dayTrap = run("2026-12-04 09:01", 30, 100, 101, 99, 100).concat(            // 开盘区间 99–101
  run("2026-12-04 09:31", 30, 102, 103, 101.5, 102.5), run("2026-12-04 10:01", 30, 100.2, 100.4, 100, 100.1));
const nightFlat = run("2026-12-04 21:01", 40, 100.1, 100.3, 100, 100.1);
assert.ok(kinds(dayTrap).includes("fake_break_up"));
assert.ok(!kinds(dayTrap.concat(nightFlat)).includes("fake_break_up"));
assert.ok(!kinds(dayTrap.concat(nightFlat, run("2026-12-05 00:01", 5, 100.1, 100.3, 100, 100.1))).includes("fake_break_up"));
assert.deepStrictEqual(kinds(run("2026-12-07 09:01", 12, 103.5, 103.6, 103.3, 103.4)), []);
const near = E.detectTraps(run("2026-12-07 09:01", 12, 100.2, 100.3, 100.1, 100.2), ts, cap, {}, "观察期").filter(t => t.type === "round_zone");
assert.strictEqual(near.length, 1);
assert.strictEqual(near[0].evidence, "现价 100.2 贴近整数关口 100");
ok("陷阱检测看当前这一节（晚上不带走完的日盘，跨零点不换日）；不满 30 根时现价用分钟线的最新价，不用日线收盘");

// ---- 夜盘当成一个交易时段（和 test_night_session_rules 对应）
const rhy = E.intradayFlow(run("2026-12-04 21:01", 29, 100, 101, 99.5, 101).concat(
  run("2026-12-04 23:31", 29, 101, 101.5, 99, 99), run("2026-12-05 00:31", 29, 101, 101.5, 99, 99))).rhythm;
assert.deepStrictEqual(rhy.blocks.map(b => b.t), ["21:00", "23:30", "00:30"]);   // 按交易日里的先后排
assert.strictEqual(rhy.flips, 1);                                              // 涨、跌、跌（按钟点字符串排会数成 2 次）

const pattern = rows => E.intradayFlow(rows).pattern;
const flat = run("2026-12-04 21:01", 179, 100, 100.1, 99.9, 100);
assert.strictEqual(pattern(flat.concat(run("2026-12-05 00:01", 30, 100, 105, 95, 100), run("2026-12-05 00:31", 30, 100, 100.1, 99.9, 100))), null);   // 零点以后的块不叫「早盘」
let pat = pattern(run("2026-12-07 09:01", 29, 100, 105, 95, 100).concat(run("2026-12-07 09:30", 121, 100, 100.2, 99.8, 100)));
assert.strictEqual(pat && pat.tag, "Open-Drive");
assert.ok(pat.evidence.includes("早盘 09:00"));

const body = run("2026-12-07 09:01", 150, 100, 100.1, 99.9, 100).concat(run("2026-12-07 13:31", 30, 100, 100.3, 99.7, 100));
assert.strictEqual(pattern(body.concat(run("2026-12-07 14:01", 30, 100, 100.1, 99.9, 100, 10))), null);   // 平量：不是尾盘异动
assert.strictEqual(pattern(body.concat(run("2026-12-07 14:01", 30, 100, 100.1, 99.9, 100, 20))), null);   // 2 倍不到 2.5 倍
pat = pattern(body.concat(run("2026-12-07 14:01", 30, 100, 100.1, 99.9, 100, 40)));
assert.strictEqual(pat && pat.tag, "Late-Spike");                                                       // 每分钟均量 4 倍

assert.deepStrictEqual(["09:59", "21:59", "10:00", "22:00", "00:40", "02:29"].map(E.inOpeningHour), [true, true, false, false, false, false]);
const one = (dt, low, v) => ({ datetime: dt + ":00", open: 100, high: 100.2, low: low, close: 100, volume: v, position: 194000 });
const hasSweep = rows => E.detectTraps(rows, ts, cap, {}, "观察期").some(t => t.type === "sweep_low");
assert.ok(!hasSweep(run("2026-12-04 21:01", 10, 100, 100.2, 99.9, 100).concat([one("2026-12-04 21:11", 99, 100)], run("2026-12-04 21:12", 139, 100, 100.2, 99.9, 100))));   // 夜盘刚开盘
assert.ok(hasSweep(run("2026-12-04 21:01", 219, 100, 100.2, 99.9, 100).concat([one("2026-12-05 00:40", 99, 100)], run("2026-12-05 00:41", 19, 100, 100.2, 99.9, 100))));      // 零点以后
assert.ok(!hasSweep(run("2026-12-07 09:01", 10, 100, 100.2, 99.9, 100).concat([one("2026-12-07 09:11", 99, 100)], run("2026-12-07 09:12", 139, 100, 100.2, 99.9, 100))));    // 日盘刚开盘
assert.ok(hasSweep(run("2026-12-07 09:01", 69, 100, 100.2, 99.9, 100).concat([one("2026-12-07 10:10", 99, 100)], run("2026-12-07 10:11", 19, 100, 100.2, 99.9, 100))));       // 日盘 10 点以后
ok("夜盘当成一个交易时段：节奏谱按先后排、零点以后的块不叫早盘、尾盘异动按每分钟均量比、扫损的「开盘第一个小时」对 21 点也成立");

// ---- 日盘里两套窗口（和 test_two_windows 对应）
assert.deepStrictEqual(["2026-12-04 09:01:00", "2026-12-04 15:00:00", "2026-12-04 19:59:00", "2026-12-04 03:00:00"].map(E.sessionOf),
  ["2026-12-04D", "2026-12-04D", "2026-12-04D", "2026-12-04D"]);
assert.deepStrictEqual(["2026-12-04 21:01:00", "2026-12-05 00:30:00", "2026-12-05 02:30:00"].map(E.sessionOf), ["2026-12-07N", "2026-12-07N", "2026-12-07N"]);
assert.deepStrictEqual(["2026-12-07 21:01:00", "2026-12-08 00:30:00", "2026-12-08 09:01:00"].map(E.sessionOf), ["2026-12-08N", "2026-12-08N", "2026-12-08D"]);

const nightWide = run("2026-12-04 21:01", 120, 95, 96, 94, 95);                   // 周五夜盘，低点 94
const flatIR = run("2026-12-07 09:01", 30, 100, 100.2, 99.9, 100);                // 周一日盘开盘区间 99.9–100.2
const dayDip = flatIR.concat(run("2026-12-07 09:31", 10, 100, 100.2, 99.5, 99.6), run("2026-12-07 09:41", 20, 99.6, 100.1, 99.5, 100));
got = E.intradayFlow(nightWide.concat(dayDip));
assert.deepStrictEqual([got.day_high, got.day_low, got.vwap, got.pos_pct], [100.2, 94, 96.64, 96.8]);   // 当日高低、均价、分位按交易日
assert.deepStrictEqual(got.rhythm.blocks.map(b => b.t), ["09:00", "09:30"]);                           // 时段节奏只看日盘这一节（10:00 那一根归 09:30 那一块）
const fbd = E.detectTraps(nightWide.concat(dayDip), ts, cap, {}, "观察期").filter(t => t.type === "fake_break_down");
assert.strictEqual(fbd.length, 1);
assert.strictEqual(fbd[0].evidence, "日内低点 99.5 曾跌破开盘区间下沿 99.9，现价已收回区间内（100）");                      // 和周五夜盘的 94 无关
pat = pattern(nightWide.concat(flatIR, run("2026-12-07 09:31", 10, 100, 100.2, 99, 99), run("2026-12-07 09:41", 20, 99, 99.8, 99, 99.7)));
assert.strictEqual(pat && pat.tag, "V-reversal");
assert.ok(pat.evidence.includes("开盘 100.0 → 低点 99.0"));

// 先涨 30 分钟、最后 30 分钟掉头跌 0.6%：日盘 14:30 是尾盘反向，夜盘 22:00 不触发（这条只验证过日盘的最后 45 分钟）
const hasTail = rows => E.detectTraps(rows, ts, cap, {}, "观察期").some(t => t.type === "tail_reversal");
assert.ok(hasTail(run("2026-12-07 13:31", 30, 100, 101, 99.9, 101).concat(run("2026-12-07 14:01", 15, 101, 101.1, 100.8, 101), run("2026-12-07 14:16", 15, 101, 101.1, 100.3, 100.4))));
assert.ok(!hasTail(run("2026-12-04 21:01", 30, 100, 101, 99.9, 101).concat(run("2026-12-04 21:31", 15, 101, 101.1, 100.8, 101), run("2026-12-04 21:46", 15, 101, 101.1, 100.3, 100.4))));
ok("日盘里两套窗口：当日高低 / 均价 / 分位按交易日（连着前一段夜盘），时段节奏 / 陷阱 / V 反看当前这一节；尾盘反向只在日盘的最后 45 分钟");

// ---- 时段节奏的切块和判断（和 test_rhythm_judgement 对应）
// 分钟线标的是结束时刻，按起点切：每块开盘 100，按 dirs 给的方向收在 101 / 99
const DAY_BLOCKS = [["09:01", 30], ["09:31", 30], ["10:01", 15], ["10:31", 30], ["11:01", 30], ["13:31", 30], ["14:01", 30], ["14:31", 30]];
const NIGHT_BLOCKS = [["21:01", 30], ["21:31", 30], ["22:01", 30], ["22:31", 30]];
const swings = (day, blocks, dirs) => [].concat(...blocks.map(([start, n], i) => {
  const close = 100 + dirs[i];
  return run(`${day} ${start}`, n, 100, Math.max(100, close) + 0.5, Math.min(100, close) - 0.5, close, 10);
}));
const rhythmOf = rows => E.intradayFlow(rows).rhythm;
const rhythmLabel = rows => (rhythmOf(rows) || {}).label || "";

let rh = rhythmOf(swings("2026-12-07", DAY_BLOCKS, [1, -1, 1, -1, 1, -1, 1, -1]));
assert.deepStrictEqual(rh.blocks.map(b => b.t), ["09:00", "09:30", "10:00", "10:30", "11:00", "13:30", "14:00", "14:30"]);   // 11:30、15:00 那一根不单独成块
assert.strictEqual(rh.flips, 7);
assert.ok(rh.label.endsWith("方向翻转 7 次（频繁=震荡市）"));
[[[1, 1, 1, 1, 1, 1, 1, 1], "方向翻转 0 次（少=趋势）"],
 [[1, 1, -1, -1, -1, 1, 1, 1], "方向翻转 2 次（少=趋势）"],       // 2/7
 [[1, 1, -1, -1, -1, 1, 1, -1], "方向翻转 3 次（适中）"],
 [[1, -1, 1, -1, 1, 1, 1, 1], "方向翻转 4 次（适中）"],           // 4/7：老规矩到这儿就叫震荡市了
 [[1, -1, 1, -1, 1, 1, 1, -1], "方向翻转 5 次（频繁=震荡市）"],   // 5/7
].forEach(([dirs, want]) => assert.ok(rhythmLabel(swings("2026-12-07", DAY_BLOCKS, dirs)).endsWith("；" + want), dirs.join("") + " → " + rhythmLabel(swings("2026-12-07", DAY_BLOCKS, dirs))));

rh = rhythmOf(swings("2026-12-04", NIGHT_BLOCKS, [1, -1, 1, -1]));
assert.deepStrictEqual(rh.blocks.map(b => b.t), ["21:00", "21:30", "22:00", "22:30"]);                    // 23:00 那一根不单独成块
assert.strictEqual(rh.flips, 3);                                                                          // 老规矩最多 3 次，叫不到震荡市
assert.ok(rh.label.endsWith("方向翻转 3 次（频繁=震荡市）"));
assert.ok(rhythmLabel(swings("2026-12-04", NIGHT_BLOCKS, [1, 1, 1, 1])).endsWith("方向翻转 0 次（少=趋势）"));
assert.ok(rhythmLabel(swings("2026-12-04", NIGHT_BLOCKS, [1, -1, 1, 1])).endsWith("方向翻转 2 次（适中）"));
assert.ok(rhythmLabel(swings("2026-12-04", NIGHT_BLOCKS.slice(0, 3), [1, -1, 1])).endsWith("方向翻转 2 次"));   // 不满 4 块：只记次数，不下判断
assert.ok(!rhythmLabel(swings("2026-12-04", NIGHT_BLOCKS.slice(0, 3), [1, 1, 1])).includes("方向翻转"));

// 跨零点的夜盘 11 块：标 00:00 那一根（走的是 23:59–24:00）归 23:30 那一块
const CROSS_A = [["21:01", 30], ["21:31", 30], ["22:01", 30], ["22:31", 30], ["23:01", 30], ["23:31", 30]];
const CROSS_B = [["00:01", 30], ["00:31", 30], ["01:01", 30], ["01:31", 30], ["02:01", 30]];
rh = rhythmOf(swings("2026-12-07", CROSS_A, [1, -1, 1, -1, 1, 1]).concat(swings("2026-12-08", CROSS_B, [1, 1, 1, 1, 1])));
assert.deepStrictEqual([rh.blocks.length, rh.blocks[10].t, rh.flips], [11, "02:00", 4]);
assert.ok(rh.label.endsWith("方向翻转 4 次（适中）"));
ok("时段节奏：按块的起点切（每个半点的最后一根、跨零点那一根都归前一块）；满 4 块才下判断——翻转过七成是震荡市、不到三成是趋势，不再写死 4 次");

// ---- 开盘驱动要六成以上、整数关口不再动不动就贴近（和 test_open_drive_and_round_zone 对应）
const flatAt = (day, start, n, close) => run(`${day} ${start}`, n, close, close + 0.1, close - 0.1, close);
const earlyOD = run("2026-12-07 09:01", 30, 100, 106.2, 99, 106);                    // 09:00 那一块：100 → 106，波幅 7.2
const midOD = flatAt("2026-12-07", "09:31", 30, 106).concat(flatAt("2026-12-07", "10:01", 15, 106));
const tailOD = close => ["11:01", "13:31", "14:01", "14:31"].map(t => flatAt("2026-12-07", t, 30, close)).reduce((a, b) => a.concat(b), []);
let flow = E.intradayFlow(earlyOD.concat(midOD, run("2026-12-07 10:31", 30, 106, 111.2, 105.8, 111), tailOD(111)));
assert.strictEqual(flow.rhythm.best_block, "09:00");
assert.strictEqual(flow.rhythm.range_pct, 59);                                        // 早盘那块最大，但只占 59%
assert.strictEqual(flow.pattern, null);                                               // 不到六成，不挂「开盘驱动」
flow = E.intradayFlow(earlyOD.concat(midOD, run("2026-12-07 10:31", 30, 106, 109.7, 105.8, 109.5), tailOD(109.5)));
assert.strictEqual(flow.rhythm.range_pct, 67);
assert.strictEqual(flow.pattern && flow.pattern.tag, "Open-Drive");
assert.strictEqual(flow.pattern.evidence, "早盘 09:00 贡献 67% 波幅（方向：涨）");
// 现价取的是分钟线的最新价（这一节有线的时候不看 ts 里的 last），所以把价格造在最后一根线上
const zone = last => E.detectTraps(run("2026-12-07 09:01", 12, last, last + 0.2, last - 0.9, last), { last }, cap, {}, "观察期").filter(t => t.type === "round_zone").map(t => t.evidence);
assert.deepStrictEqual(zone(802.5), ["现价 802.5 贴近整数关口 800"]);
assert.deepStrictEqual(zone(598), ["现价 598 贴近整数关口 600"]);                     // 三位数看整百
assert.deepStrictEqual(zone(808.3), []);                                              // 不再贴近「810」
assert.deepStrictEqual(zone(810), []);
assert.deepStrictEqual(zone(3396), ["现价 3396 贴近整数关口 3400"]);                   // 四位数看整百，不到 6 点才算
assert.deepStrictEqual(zone(3387), []);
assert.deepStrictEqual(zone(93960), ["现价 93960 贴近整数关口 94000"]);                // 五位数看整千
assert.deepStrictEqual(zone(93630), []);
assert.deepStrictEqual(zone(103.4), []);                                              // 贴近最宽 0.4%
assert.deepStrictEqual(zone(49.9), ["现价 49.9 贴近整数关口 50"]);
ok("开盘驱动要早盘那块贡献六成以上的波幅，并写上这一段的方向；整数关口按两位有效数字取（三位数看整百），离关口不到步长的 6%、最宽 0.4% 才算贴近");

// ---- 双杀：两条腿差不多长，开盘头 5 根里的极点不算一条腿（和 test_sessions.py 的 test_double_kill_legs 对应）
// 2026-12-11 暴跌日：16 个核心品种里 5 个开盘第一根冲了一下就是全天最高，之后一路下跌，却挂着「先冲高后跳水 = 双杀日，此日不宜恋战」
const t0 = S.barLabelMs("2026-12-07 09:01:00");
const legs = (nFlat, spike, tail) => Array.from({ length: 150 }, (_, i) => {            // 先 nFlat 根平在 100，下一根是 spike，平到 10:30，最后 60 根平在 tail
  const c = i >= 90 ? tail : 100;
  const b = run(label(t0 + i * 60000).slice(0, 16), 1, c, c, c, c)[0];
  return i === nFlat ? Object.assign(b, { high: spike[0], low: spike[1] }) : b;
});
const dk = rows => E.detectTraps(rows, ts, cap, {}, "观察期").filter(t => t.type === "double_kill").map(t => t.evidence);
assert.deepStrictEqual(dk(legs(0, [106.4, 99.9], 96.9)), []);                           // 开盘那一根的冲高不算一条腿
assert.deepStrictEqual(dk(legs(4, [103, 99.9], 97)), []);                               // 头 5 根里的极点还不算
assert.deepStrictEqual(dk(legs(5, [103, 99.9], 97)), ["日内先冲高至高 103，后跳水至低 97（高低点相差 85 分钟）"]);
assert.deepStrictEqual(dk(legs(6, [106.4, 99.9], 96.9)), ["日内先冲高至高 106.4，后跳水至低 96.9（高低点相差 84 分钟）"]);
assert.deepStrictEqual(dk(legs(6, [100.1, 97], 103)), ["日内先跳水至低 97，后拉升至高 103（高低点相差 84 分钟）"]);
assert.deepStrictEqual(dk(legs(6, [100.1, 99.3], 103)), []);                             // 跌 0.7%、涨 3%：短腿不到长腿的三分之一，是一波走完
assert.deepStrictEqual(dk(legs(6, [100.1, 99.3], 102)), ["日内先跳水至低 99.3，后拉升至高 102（高低点相差 84 分钟）"]);
assert.deepStrictEqual(dk(legs(6, [100.5, 99.9], 99.5)), []);                            // 两头都不到 0.6%
ok("双杀：开盘头 5 根里的极点不算一条腿，短腿得到长腿的三分之一；暴跌日里开盘冲一下就一路跌的那种不再叫双杀日");

// ---- 当日区间带上行情里的最高最低（和 test_sessions.py 的 test_day_range_with_quote 对应）
// 分钟线的极值总会漏一两个 tick，急跌那几分钟还滞后几十秒（2026-12-11 13:34 的甲醇：行情最低 3135，分钟线 3145）
const qr = run("2026-12-07 09:01", 40, 100, 103, 99, 100);                               // 周一日盘，分钟线：高 103 / 低 99 / 最新 100
const rangeOf = (rows, q) => { const x = E.intradayFlow(rows, q); return [x.day_high, x.day_low, x.pos_pct]; };
const qSame = { date: "2026-12-07", time: "09:40:00", last: 100, high: 103.5, low: 98.8 };
assert.deepStrictEqual(rangeOf(qr), [103, 99, 25]);                                      // 没有行情只按分钟线
assert.deepStrictEqual(rangeOf(qr, null), [103, 99, 25]);
assert.deepStrictEqual(rangeOf(qr, qSame), [103.5, 98.8, 25.5]);                         // 同一个交易日：并进来
assert.deepStrictEqual(rangeOf(qr, Object.assign({}, qSame, { date: "2026-12-04", time: "14:30:00", high: 110, low: 95 })), [103, 99, 25]);   // 别的交易日的行情是旧的
assert.deepStrictEqual(rangeOf(qr, Object.assign({}, qSame, { date: "", time: "09:40:00" })), [103, 99, 25]);   // 没有日期
assert.deepStrictEqual(rangeOf(qr, Object.assign({}, qSame, { last: 102 })), [103, 99, 25]);          // 差 2%：换月那会儿不是同一个合约
assert.deepStrictEqual(rangeOf(qr, Object.assign({}, qSame, { high: 104.2, low: 98.9 })), [103, 98.9, 26.8]);    // 高出 1% 以上的那一头不并，低的那头照并
assert.deepStrictEqual(rangeOf(qr, Object.assign({}, qSame, { high: null })), [103, 99, 25]);
assert.deepStrictEqual(rangeOf(qr, {}), [103, 99, 25]);
assert.deepStrictEqual(rangeOf(qr, Object.assign({}, qSame, { high: 101, low: 100.5 })), [103, 99, 25]);  // 行情的区间在分钟线里面：不窄回去
assert.deepStrictEqual(rangeOf(run("2026-12-04 21:01", 40, 95, 96, 94, 95), { date: "2026-12-05", time: "00:10:00", last: 95, high: 96.2, low: 93.8 }), [96.2, 93.8, 50]);   // 周五夜盘 + 周六凌晨的行情
ok("当日区间带上行情里的最高最低：同一个合约、同一个交易日才并，每一头最多宽 1%；和页头的最高 / 最低是同一组数");

// ---- 剧本文案跟着持仓方向走：趋势下行里 5 日是减仓下行时，收割链不再写「增仓下压」
//      （和同一页上的「5 日持仓 -17.6%」对着干——2026-12-12 的 PTA）。和 test_sessions.py 的 test_narrative_follows_open_interest 是同一组数字
{
  const pad = n => String(n).padStart(2, "0");
  const day = i => { const d = new Date(Date.UTC(2026, 5, 1) + i * 86400000); return d.getUTCFullYear() + "-" + pad(d.getUTCMonth() + 1) + "-" + pad(d.getUTCDate()); };
  const closeAt = i => (i < 130 ? 100 + (i - 90) * 0.75 : i < 145 ? 130 : [128.5, 127, 125, 123.5, 122][i - 145]);
  const holds = { cut: [1000, 960, 920, 880, 840, 800], add: [1000, 1080, 1160, 1240, 1320, 1400] };   // 第 144 … 149 天的持仓（千手）
  const series = kind => Array.from({ length: 150 }, (_, i) => ({ date: day(i), open: closeAt(i), high: closeAt(i) + 0.5, low: closeAt(i) - 0.5, close: closeAt(i), volume: 1000,
    hold: i < 144 ? 1000000 : holds[kind][i - 144] * 1000 }));
  const snapOf = kind => E.analyze("TA0", "PTA", { last: 122, change_pct: -6.15, position: series(kind)[149].hold, volume: 1000, time: "15:00:00" }, series(kind), []);
  const cut = snapOf("cut"), add = snapOf("add");
  assert.deepStrictEqual([cut.regime.key, cut.capital.state5, add.capital.state5], ["趋势下行", "减仓下行", "增仓下行"]);
  const fm = DATA.force_motives["趋势下行"];
  assert.strictEqual(cut.playbook.harvest_chain, fm.chain_cut);
  assert.ok(!cut.playbook.harvest_chain.includes("增仓下压"));
  assert.strictEqual(add.playbook.harvest_chain, fm.chain);
  for (const s of [cut, add]) {
    const mf = s.playbook.main_force;
    assert.ok(mf.includes("增仓下行") && mf.includes("减仓下行") && !mf.includes("持续增仓下压"));
    assert.ok(s.warnings.some(w => w.includes("加空或空头离场")) && !s.warnings.some(w => w.includes("主力加空")));
  }
  // 方向研判里「陷阱指数」那一票：只说规则做了什么，不再写「散户空头拥挤=反向信号」（陷阱指数是按行情阶段定的分数，没有持仓方向的数据）
  const loud = s => Object.assign({}, s, { parties: Object.assign({}, s.parties, { retail: Object.assign({}, s.parties.retail, { trap_risk: 70 }) }) });
  const ev = E.signalFromSnapshot("TA0", loud(add), null).evidence;
  assert.ok(ev.includes("散户陷阱70/100（陷阱指数高，往反方向投一票）") && !ev.some(x => x.includes("拥挤")));
  assert.ok(!E.signalFromSnapshot("TA0", add, null).evidence.some(x => x.includes("陷阱指数高")));   // 陷阱指数不到 60：没有这一票
}
ok("剧本文案跟着持仓方向走：减仓下行那天收割链不写「增仓下压」，警告两种情况都说得通；方向研判的证据不断言散户挤在哪一边");

// ---- 日线只到昨收：交易日里把行情照成「今天这一根」接在后面（同一个合约才接）；今日持仓比昨收；5 日持仓比 5 个交易日；量能比只看走完的日线
//      和 test_sessions.py 的 test_live_bar_and_today_oi 是同一组数字
{
  const series = (n, end, hold, vol) => {
    const last = Date.parse(end + "T00:00:00Z");
    return Array.from({ length: n }, (_, i) => ({ date: new Date(last - (n - 1 - i) * 86400000).toISOString().slice(0, 10), open: 100, high: 101, low: 99, close: 100,
      volume: vol ? vol(i) : 100, hold: hold ? hold(i) : 1000, settle: 100 }));
  };
  const flat = series(70, "2026-12-10");
  const qLive = { date: "2026-12-11", time: "10:00:00", last: 90, open: 99, high: 100, low: 89, prev_settle: 100, position: 1200, volume: 50, change_pct: -10 };
  let [rows, live, rolled] = E.withLiveBar(flat, qLive);
  assert.deepStrictEqual([rolled, flat.length, rows.length], [false, 70, 71]);                   // 原来的日线不动
  assert.deepStrictEqual(live, { date: "2026-12-11", open: 99, high: 100, low: 89, close: 90, volume: 50, hold: 1200, settle: null, live: true });
  const snap = E.analyze("TA0", "PTA", qLive, flat, []);
  assert.deepStrictEqual([snap.live_bar, snap.roll], [true, false]);
  const old = E.analyze("TA0", "PTA", { last: 90 }, flat, []);                                    // 行情里没有日期：照旧
  assert.deepStrictEqual([old.trend.pct60, old.regime.key !== snap.regime.key], [100, true]);   // 不接的话 60 根收盘全一样，分位 100
  assert.deepStrictEqual([snap.trend.pct60, snap.trend.chg5, snap.regime.key], [1.7, -10, "低位恐慌"]);   // 接上去之后现价是这 60 天里最低的
  assert.deepStrictEqual([snap.capital.state5, snap.capital.vol_ratio], ["增仓下行", 1]);
  assert.strictEqual(snap.oi_chg_today, 200);                                                    // 现在的持仓 − 昨收的持仓
  const qRoll = Object.assign({}, qLive, { prev_settle: 95 });                                   // 昨结和日线最后一根的结算价对不上：换月
  [rows, live, rolled] = E.withLiveBar(flat, qRoll);
  assert.deepStrictEqual([rolled, live, rows === flat], [true, null, true]);
  const snapRoll = E.analyze("TA0", "PTA", qRoll, flat, []);
  assert.deepStrictEqual([snapRoll.roll, snapRoll.live_bar, snapRoll.oi_chg_today, snapRoll.capital.price_chg5], [true, false, null, 0]);
  const pub = series(71, "2026-12-11", i => (i === 70 ? 1100 : 1000));                            // 当天这一根已经放出来了（收盘后）
  const qClose = Object.assign({}, qLive, { time: "15:00:00", last: 100 });
  [rows, live, rolled] = E.withLiveBar(pub, qClose);
  const snapClose = E.analyze("TA0", "PTA", qClose, pub, []);
  assert.deepStrictEqual([rolled, live, rows === pub, snapClose.live_bar, snapClose.oi_chg_today], [false, null, true, false, 200]);
  const qNight = Object.assign({}, qLive, { time: "21:30:00", last: 101, open: 100, high: 102, low: 100, position: 1150, volume: 5 });   // 周五夜盘归下周一
  [rows, live, rolled] = E.withLiveBar(pub, qNight);
  assert.deepStrictEqual([rolled, live.date, E.analyze("TA0", "PTA", qNight, pub, []).oi_chg_today], [false, "2026-12-14", 50]);
  const snapOld = E.analyze("TA0", "PTA", { last: 90, position: 1200 }, pub, []);                // 行情里没有日期：照旧比 daily[-2]
  assert.deepStrictEqual([snapOld.live_bar, snapOld.roll, snapOld.oi_chg_today], [false, false, 200]);
  assert.strictEqual(E.analyze("TA0", "PTA", Object.assign({}, qLive, { position: 5000 }), flat, []).oi_chg_today, null);   // 和昨收差过 25%：不比
  assert.strictEqual(E.analyze("TA0", "PTA", { last: 100 }, series(70, "2026-12-10", i => 1000 + 10 * i), []).capital.oi_chg5, 3.05);   // (1690 − 1640) / 1640，5 个交易日
  const heavy = series(70, "2026-12-10", null, i => (i >= 65 ? 200 : 100));                      // 最后 5 天放量一倍；今天这一根（量 50）不算
  assert.deepStrictEqual([E.analyze("TA0", "PTA", { last: 100 }, heavy, []).capital.vol_ratio, E.analyze("TA0", "PTA", qLive, heavy, []).capital.vol_ratio], [1.85, 1.85]);
}
ok("日线只到昨收：交易日里照行情另起一根（同一个合约才接，换月那天标出来）；今日持仓比昨收；5 日持仓比 5 个交易日；量能比只看走完的日线");

// ---- 价格的读数按主力合约（连续合约背后那个月份合约）自己的日线算：主连的日线在换月处接着两个合约的价差；
//      连续合约的持仓段从换月那一根起算。和 test_sessions.py 的 test_price_by_own_contract 是同一组数字。
//      模拟的一次换月：老合约收 100、持仓 1000；新合约头几根收 86…90、持仓 1250（+25%，不到「跳过 40%」那条线）
{
  const end = Date.parse("2026-12-10T00:00:00Z");
  const day = k => new Date(end - k * 86400000).toISOString().slice(0, 10);          // k = 离 12-10 几天
  const row = (k, close, hold) => ({ date: day(k), open: close, high: close + 1, low: close - 1, close, volume: 100, hold, settle: close });
  const old = (n, after) => Array.from({ length: n }, (_, i) => row(after + n - 1 - i, 100, 1000));        // 连续合约里老合约那一段
  const neu = n => Array.from({ length: n }, (_, i) => row(n - 1 - i, 90 - (n - 1 - i), 1250));             // 换成新合约之后的头几根
  const hist = (n, after) => Array.from({ length: n }, (_, i) => row(after + n - 1 - i, i < n - 25 ? 95 : 80, 200));   // 新合约自己更早的走势
  const q = { date: "2026-12-11", time: "10:00:00", last: 91, open: 90, high: 92, low: 90, prev_settle: 90, position: 1300, volume: 50, change_pct: 1.11 };

  // 换月后第 5 根走完的日线 + 今天这一根：5 日涨跌两边一样；主连的 60 根里 54 根是老合约——20 日跌 9%、10% 分位、区间震荡；按合约自己是 13.75%、51.7%、趋势上行
  const cont = old(65, 5).concat(neu(5)), own = hist(65, 5).concat(neu(5));
  const base = E.analyze("TA0", "PTA", q, cont, []);
  assert.deepStrictEqual([base.trend.chg5, base.trend.chg20, base.trend.pct60, base.trend.bias, base.regime.key, base.capital.price_chg5], [5.81, -9, 10, "down", "区间震荡", 5.81]);
  assert.deepStrictEqual([base.price_own, base.roll_bars], [false, null]);                            // 不给合约自己的日线：照旧按主连
  const snap = E.analyze("TA0", "PTA", q, cont, [], own);
  assert.deepStrictEqual([snap.trend.chg5, snap.trend.chg20, snap.trend.pct60, snap.trend.bias, snap.regime.key, snap.capital.price_chg5,
    snap.capital.oi_chg5, snap.capital.state5, snap.capital.vol_ratio, snap.capital.oi_trend20], [5.81, 13.75, 51.7, "up", "趋势上行", 5.81, 4, "增仓上行", 1, 4]);
  assert.deepStrictEqual([snap.price_own, snap.roll_bars, snap.roll, snap.live_bar, snap.oi_chg_today], [true, 5, false, true, 50]);
  assert.ok(E.toContextText(snap).includes("- 口径：价格的读数按主力合约自己的日线算（主连的日线 5 个交易日前换成现在这个合约，带着两个合约的价差）；持仓、成交按主连"));
  assert.strictEqual(E.sinceRoll(cont, own), 5);

  // 换月后不满 5 根（4 根走完的 + 今天这一根）：主连读成「5 日跌 9%、低位恐慌、增仓 30%」；按合约自己是「涨 13.75%、50% 分位」，持仓不比、量能比照给
  const cont4 = old(66, 4).concat(neu(4)), own4 = hist(66, 4).concat(neu(4));
  const base4 = E.analyze("TA0", "PTA", q, cont4, []);
  assert.deepStrictEqual([base4.trend.chg5, base4.trend.pct60, base4.regime.key, base4.capital.oi_chg5, base4.capital.state5], [-9, 8.3, "低位恐慌", 30, "增仓下行"]);
  const snap4 = E.analyze("TA0", "PTA", q, cont4, [], own4);
  assert.deepStrictEqual([snap4.roll_bars, snap4.capital.state5, snap4.capital.oi_chg5, snap4.capital.factors.some(x => x.includes("连续段仅 5 日")), snap4.capital.vol_ratio],
    [4, null, null, true, 1]);
  assert.deepStrictEqual([snap4.trend.chg5, snap4.trend.pct60, snap4.capital.price_chg5, snap4.follow], [13.75, 50, 13.75, "资金方向不明——降低频率，等持仓量表态"]);

  // 换月那天：行情已经是新合约、主连的日线还是老合约的 → 第 0 根；价格照新合约算、今天这一根接得上，持仓那一节不比
  const cont0 = old(70, 0), own0 = hist(70, 1).concat(neu(1));
  const snap0 = E.analyze("TA0", "PTA", q, cont0, [], own0);
  assert.deepStrictEqual([E.sinceRoll(cont0, own0), snap0.price_own, snap0.roll, snap0.roll_bars, snap0.live_bar], [0, true, true, 0, true]);
  assert.deepStrictEqual([snap0.trend.chg5, snap0.capital.state5, snap0.capital.vol_ratio, snap0.oi_chg_today, snap0.capital.factors.some(x => x.includes("连续段仅 0 日"))],
    [13.75, null, 1, null, true]);

  // 没换过月：两份日线一模一样，读数和不给的时候完全相同
  const flat = Array.from({ length: 70 }, (_, i) => row(69 - i, 100, 1000));
  const qFlat = Object.assign({}, q, { prev_settle: 100 });
  const same = E.analyze("TA0", "PTA", qFlat, flat, [], flat), plain = E.analyze("TA0", "PTA", qFlat, flat, []);
  assert.deepStrictEqual([same.trend, same.capital], [plain.trend, plain.capital]);
  assert.deepStrictEqual([same.price_own, same.roll_bars, E.sinceRoll(flat, flat)], [true, 70, 70]);

  // 用不上的四种：没给、不到 25 根、比主连的旧、和行情不是同一个合约——都照旧按主连算
  for (const bad of [null, own.slice(-24), own.slice(0, -1), own.map(r => Object.assign({}, r, { settle: 100 }))]) {
    const s = E.analyze("TA0", "PTA", q, cont, [], bad);
    assert.deepStrictEqual([s.price_own, s.roll_bars, s.trend, s.capital], [false, null, base.trend, base.capital]);
  }
  assert.deepStrictEqual([E.sinceRoll(cont, own.slice(0, -1)), E.sinceRoll(cont, [])], [null, null]);   // 最后一根的日期对不上：不下结论
}
ok("价格读数按主力合约自己的日线算：换月后 60 日分位 / 20 日涨跌不再带着两个合约的价差；持仓段从换月那一根起算（换月后 5 天不比，量能比照给）；用不上时照旧按主连");

// ---- 持仓、成交的读数按全品种所有月份合约合计算：主连的持仓是背后那一个合约的。和 test_sessions.py 的 test_oi_by_variety_total 是同一组数字。
//      模拟一次换月：老合约持仓 100,000 每天少 1,000，新合约 20,000 每天多 1,000——主连从第 60 根起换成新合约；
//      远月从第 40 根起每天多 2,750、涨到 60,000，再每天少 4,444（今天 15,000）
{
  const end = Date.parse("2026-12-14T00:00:00Z");
  const day = k => new Date(end - k * 86400000).toISOString().slice(0, 10);          // k = 离 12-14 几天
  const n = 70;
  const old = i => 100000 - 1000 * i, neu = i => 20000 + 1000 * i;
  const far = i => (i < 40 ? 5000 : i <= 60 ? 5000 + 2750 * (i - 39) : 60000 - 4444 * (i - 60));
  const row = (i, close, hold, volume = 1000) => ({ date: day(n - 1 - i), open: close, high: close + 1, low: close - 1, close, volume, hold, settle: close });
  const cont = Array.from({ length: n }, (_, i) => row(i, i < 60 ? 100 : 90, i < 60 ? old(i) : neu(i)));
  const rows = Array.from({ length: n }, (_, i) => ({ date: day(n - 1 - i), hold: old(i) + neu(i) + far(i), volume: i >= 65 ? 3000 : 1000 }));
  const q = { date: "2026-12-15", time: "10:30:00", last: 91.8, open: 90, high: 92, low: 90, prev_settle: 90, position: neu(70), volume: 500, change_pct: 2 };
  const tot = { rows, position: 135000, volume: 15000, next_share: 0.62 };            // 今天盘中：30000 + 90000 + 15000；第二大月份的持仓是主力的 62%
  const nums = s => { const c = s.capital; return [c.oi_chg5, c.oi_trend20, c.oi_pct, c.vol_ratio, c.state5, s.oi_chg_today, c.score]; };

  const base = E.analyze("RB0", "螺纹", q, cont, []);
  assert.deepStrictEqual([nums(base), base.capital.total], [[5.88, 12.5, 100, 1, "增仓上行", 1000, 60], false]);   // 没有合计：新合约自己的持仓在涨
  const mins = run("2026-12-15 09:01", 40, 100, 100.2, 99.9, 100);                         // 今天日盘开盘后 40 根分钟线
  const snap = E.analyze("RB0", "螺纹", q, cont, mins, null, tot);
  assert.deepStrictEqual(nums(snap), [-14.44, -13.04, 55, 2.57, "减仓上行", -5004, -10]);      // 窗口 = 第 11~69 根 + 今天这一根
  assert.deepStrictEqual([snap.oi_total, snap.capital.total, snap.position, snap.position_total], [true, true, 90000, 135000]);
  assert.deepStrictEqual(snap.trend, base.trend);
  assert.notStrictEqual(snap.regime.key, base.regime.key);
  const ctx = E.toContextText(snap);
  assert.ok(ctx.includes("- 口径：持仓、成交的读数按全品种所有月份合约合计算") && ctx.includes("- 今日持仓较昨收 -5,004 手（全品种现 135,000）"));
  assert.notStrictEqual(snap.cycle.stage, base.cycle.stage);
  assert.deepStrictEqual([snap.second_share, base.second_share], [0.62, null]);
  assert.ok(ctx.includes("- 日内的持仓变化是主力合约自己的：主力之外最大的月份合约持仓已有它的 62%，它的增减仓里带着移仓"));
  const low = E.toContextText(E.analyze("RB0", "螺纹", q, cont, mins, null, Object.assign({}, tot, { next_share: 0.349 })));
  assert.ok(!low.includes("带着移仓"));                                                // 不到 35% 不提

  // 今天盘中的合计没给：今天这一根不接，今日持仓不比，其余照合计算（窗口 = 第 10~69 根）
  const nolive = E.analyze("RB0", "螺纹", q, cont, [], null, { rows, position: null, volume: null });
  assert.deepStrictEqual([nolive.oi_total, nolive.oi_chg_today, nolive.position_total, nolive.capital.oi_chg5, nolive.capital.oi_pct, nolive.capital.oi_trend20],
    [true, null, null, -13.7, 60, -8.19]);

  // 换月那天：主连的今天这一根不接、今日持仓不比；合计不分合约，照样接、照样比
  const rollq = Object.assign({}, q, { prev_settle: 95 });
  const r0 = E.analyze("RB0", "螺纹", rollq, cont, []), r1 = E.analyze("RB0", "螺纹", rollq, cont, [], null, tot);
  assert.deepStrictEqual([r0.roll, r0.oi_chg_today, r1.roll, r1.oi_total, r1.oi_chg_today, r1.capital.oi_chg5, r1.capital.state5], [true, null, true, true, -5004, -14.44, "减仓下行"]);

  // 合计和主力合约自己的日线一起给：口径那一行两样都写
  const own = Array.from({ length: n }, (_, i) => row(i, 90, neu(i)));
  const both = E.analyze("RB0", "螺纹", q, cont, [], own, tot);
  assert.deepStrictEqual([both.price_own, both.roll_bars, both.oi_total], [true, 10, true]);
  assert.ok(E.toContextText(both).includes("- 口径：价格的读数按主力合约自己的日线算（主连的日线 10 个交易日前换成现在这个合约，带着两个合约的价差）；持仓、成交按全品种所有月份合约合计"));

  // 用不上的四种：没给、不到 21 根、比主连的旧、最近 61 根里缺一天——都照旧按主连算
  for (const bad of [null, { rows: rows.slice(-20), position: 135000 }, { rows: rows.slice(0, -1), position: 135000 },
    { rows: rows.filter(r => r.date !== day(29)), position: 135000 }]) {
    const s = E.analyze("RB0", "螺纹", q, cont, [], null, bad);
    assert.deepStrictEqual([s.oi_total, s.capital, s.oi_chg_today], [false, base.capital, 1000]);
  }

  // 合计里有一次超过 40% 的跳变：持仓类统计暂停，说法不是「换月」；量能比照给
  const js = E.analyze("RB0", "螺纹", q, cont, [], null, { rows: rows.map(r => (r.date === day(1) ? Object.assign({}, r, { hold: 300000 }) : r)), position: 135000, volume: 15000 });
  assert.deepStrictEqual([js.oi_total, js.capital.state5, js.capital.oi_chg5, js.capital.vol_ratio, js.capital.factors.some(x => x.includes("全品种持仓近日有一次超过 40% 的跳变"))],
    [true, null, null, 2.57, true]);

  // 直接喂给 capitalFlow：按合计算的时候 rollBars 不起作用
  const pair = E.totalSeries(tot, cont, q), series = pair[0];
  assert.deepStrictEqual([pair[1], series.length, series[61].live, series[61].hold, series[0].date, series[0].hold, series[0].close], [true, 62, true, 135000, day(60), 125000, 100]);
  assert.deepStrictEqual([E.capitalFlow(series, null, null, true).oi_trend20, E.capitalFlow(series).oi_trend20,
    E.capitalFlow(series, null, 3, true).oi_chg5, E.capitalFlow(series, null, 3).oi_chg5], [-13.04, -13.04, -14.44, null]);
  assert.strictEqual(E.totalSeries(null, cont, q), null);
}
ok("持仓、成交按全品种所有月份合约合计算：5 日 / 20 日持仓、持仓分位、量能比、今日持仓都跟着换；用不上时照旧按主连");

// ---- 日内的持仓变化按「主力 + 次主力」两个合约算（数字和 test_sessions.py 的 test_intraday_oi_pair 一致）
{
  const t0 = S.barLabelMs("2026-12-15 09:01:00");
  const rows = Array.from({ length: 40 }, (_, i) => ({ datetime: label(t0 + i * 60000), open: 100, high: 100.2, low: 99.9,
    close: i < 25 ? 100 : 101.5, volume: 10, position: 194000 - 300 * i }));          // 主力每分钟少 300；后 15 根价格从 100 涨到 101.5
  const flat = Array.from({ length: 70 }, (_, i) => ({ date: new Date(Date.parse("2026-12-14T00:00:00Z") - (69 - i) * 86400000).toISOString().slice(0, 10),
    open: 100, high: 100.2, low: 99.9, close: 100, volume: 10, hold: 194000, settle: 100 }));
  const second = (from, to, pos) => Array.from({ length: to - from }, (_, k) => ({ datetime: rows[from + k].datetime, position: pos(from + k) }));
  const q = { date: "2026-12-15", time: "09:40:00", last: 101.5, open: 100, high: 101.5, low: 99.9, prev_settle: 100, position: 182300, volume: 400, change_pct: 1.5 };
  const tot = { next_code: "RB2705", next_share: 0.4 };                             // 没给 rows：合计用不上，只拿它说次主力是谁
  const of = s => [s.intraday.pos_chg15, s.intraday.pos_chg30, s.intraday.state, s.intra_pair, s.second_code];
  const solo = E.analyze("RB0", "螺纹", q, flat, rows, null, tot);
  assert.deepStrictEqual(of(solo), [-4500, -9000, "减仓上行", false, null]);          // 只看主力：15 分钟少 4,500
  const up = second(0, 40, i => 50000 + 400 * i);
  const pair = E.analyze("RB0", "螺纹", q, flat, rows, null, tot, up);
  assert.deepStrictEqual(of(pair), [1500, 3000, "增仓上行", true, "RB2705"]);         // 次主力每分钟多 400：两个一起 15 分钟多 1,500——换月里的样子
  assert.deepStrictEqual(of(E.analyze("RB0", "螺纹", q, flat, rows, null, null, up.slice(0, 10).concat(up.slice(39)))), [7500, 3000, "增仓上行", true, null]);   // 中间缺线：沿用上一根
  assert.deepStrictEqual(of(E.analyze("RB0", "螺纹", q, flat, rows, null, null, second(20, 40, i => 50000 + 400 * i))), [1500, -1400, "增仓上行", true, null]);   // 一开头缺线：拿第一根往前补
  assert.deepStrictEqual([of(E.analyze("RB0", "螺纹", q, flat, rows, null, null, [])), of(E.analyze("RB0", "螺纹", q, flat, rows, null, tot, second(0, 40, () => 12345)))],
    [[-4500, -9000, "减仓上行", false, null], [-4500, -9000, "减仓上行", true, "RB2705"]]);                                        // 没给线；次主力持仓没变
  assert.ok(E.toContextText(pair).includes("- 日内的持仓变化是主力和次主力 RB2705 两个合约加起来的（它的持仓已有主力的 40%）：两者之间的移仓抵掉了，别的月份合约没算"));
  assert.ok(E.toContextText(solo).includes("- 日内的持仓变化是主力合约自己的：主力之外最大的月份合约持仓已有它的 40%，它的增减仓里带着移仓"));
  assert.ok(!E.toContextText(E.analyze("RB0", "螺纹", q, flat, rows, null, { next_code: "RB2705", next_share: 0.3 }, up)).includes("日内的持仓变化是主力合约自己的"));
}
ok("日内的持仓变化按主力 + 次主力两个合约算：换月里主力减、次主力增，不再读成「减仓」；缺线沿用、开头补齐；没给线照旧");

console.log("引擎「今天」的口径全部通过（14 组）");
