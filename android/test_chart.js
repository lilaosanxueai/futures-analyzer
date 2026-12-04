/*
 * 走势图数据整理的测试（Node，不需要网络）：chart.js 里的纯函数。
 *   node android/test_chart.js
 */
"use strict";
const assert = require("assert");
const C = require("./app/src/main/assets/chart.js");

let n = 0;
const ok = name => { n++; console.log("\u2713 " + name); };
const bj = (date, hm) => C.parseBarTime(date + " " + hm + ":00");
const id = d => C.parseDay(d);

// ---- 时间解析与交易日
assert.strictEqual(bj("2026-12-03", "23:00"), Date.UTC(2026, 11, 3, 15, 0));
assert.strictEqual(C.parseBarTime("坏数据"), null);
assert.strictEqual(C.tradingDayId(bj("2026-12-03", "15:00")), id("2026-12-03"));   // 周四日盘 → 周四
assert.strictEqual(C.tradingDayId(bj("2026-12-03", "21:01")), id("2026-12-04"));   // 周四夜盘 → 周五
assert.strictEqual(C.tradingDayId(bj("2026-12-04", "00:30")), id("2026-12-04"));   // 跨零点 → 还是周五
assert.strictEqual(C.tradingDayId(bj("2026-12-04", "10:00")), id("2026-12-04"));
assert.strictEqual(C.tradingDayId(bj("2026-12-05", "02:00")), id("2026-12-05"));   // 周五凌晨 → 周五
assert.strictEqual(C.dayLabel(id("2026-12-04")), "12-04");
ok("交易日归属：夜盘 20:00 起算次日，跨零点不换日");

// ---- 分时时间轴
const ma = C.timelineTemplate("MA", 23 * 60);
assert.strictEqual(ma.slots.length, 345);
assert.deepStrictEqual([ma.slots[0], ma.slots[119], ma.slots[120], ma.slots[194], ma.slots[195], ma.slots[254], ma.slots[255], ma.slots[344]],
  [1261, 1380, 541, 615, 631, 690, 811, 900]);
assert.deepStrictEqual(ma.marks.map(m => m.label), ["21:00", "09:00", "10:30", "13:30", "15:00"]);
assert.deepStrictEqual(ma.marks.map(m => m.slot), [0, 120, 195, 255, 344]);
ok("甲醇：夜盘 120 根 + 日盘 225 根，bar 标签是分钟结束时刻（09:01 起，没有 09:00）");

const sc = C.timelineTemplate("SC", 150);
assert.strictEqual(sc.slots.length, 555);
assert.strictEqual(sc.slots[180], 1);                       // 1440 之后接着 00:01
assert.deepStrictEqual(sc.marks.map(m => m.label), ["21:00", "00:00", "09:00", "10:30", "13:30", "15:00"]);
ok("原油：夜盘到 02:30，跨零点连续，多一个 00:00 刻度");

const iff = C.timelineTemplate("IF", null);
assert.strictEqual(iff.slots.length, 240);
assert.deepStrictEqual(iff.marks.map(m => m.label), ["09:30", "13:00", "15:00"]);
assert.strictEqual(C.timelineTemplate("T", null).slots.length, 255);
assert.strictEqual(C.timelineTemplate("MA", null).slots.length, 225);        // 明确传 null / 不传 = 没有夜盘（App 传的是 sources.nightCloseMin 的结果）
ok("股指/国债：无夜盘、9:30 开盘，国债 15:15 收");

// ---- 合成 N 分钟
const row = (date, hm, o, h, l, c, v, p) => ({ datetime: date + " " + hm + ":00", open: o, high: h, low: l, close: c, volume: v, position: p });
const k5 = C.aggregate([
  row("2026-12-03", "09:01", 10, 12, 9, 11, 100, 500),
  row("2026-12-03", "09:02", 11, 15, 10, 14, 50, 520),
  row("2026-12-03", "09:03", 14, 14, 8, 9, 70, 530),
  row("2026-12-03", "09:06", 9, 13, 9, 13, 30, 540),
], 5);
assert.strictEqual(k5.length, 2);
assert.deepStrictEqual(k5[0], { ms: bj("2026-12-03", "09:00"), span: 5, open: 10, high: 15, low: 8, close: 9, volume: 220, position: 530 });
assert.deepStrictEqual(k5[1], { ms: bj("2026-12-03", "09:05"), span: 5, open: 9, high: 13, low: 9, close: 13, volume: 30, position: 540 });
assert.strictEqual(C.barTime(k5[1]), "09:10");                 // 显示用：这一根结束的时刻（09:05 那根覆盖 09:05~09:09）
assert.strictEqual(C.barTime(k5[0]), "09:05");
assert.strictEqual(C.aggregate(null, 15).length, 0);
const cross = C.aggregate([row("2026-12-03", "23:59", 1, 1, 1, 1, 1, 1), row("2026-12-04", "00:01", 2, 2, 2, 2, 1, 1)], 15);
assert.deepStrictEqual(cross.map(b => b.ms), [bj("2026-12-03", "23:45"), bj("2026-12-04", "00:00")]);
// 标签是结束时刻：1 分钟线 23:00 那一根覆盖 22:59；60 分钟线里它属于 22:00 那一根，不单独成桶
const one = C.aggregate([row("2026-12-03", "23:00", 5, 5, 5, 5, 1, 1)], 1);
assert.deepStrictEqual(one.map(b => b.ms), [bj("2026-12-03", "22:59")]);
assert.strictEqual(C.barTime(one[0]), "23:00");
const h60 = C.aggregate([row("2026-12-03", "22:30", 1, 3, 1, 2, 10, 1), row("2026-12-03", "23:00", 5, 5, 5, 5, 1, 9)], 60);
assert.strictEqual(h60.length, 1);
assert.deepStrictEqual([h60[0].open, h60[0].high, h60[0].low, h60[0].close, h60[0].volume, h60[0].position], [1, 5, 1, 5, 11, 9]);
assert.strictEqual(C.barTime(h60[0]), "23:00");
ok("合成 N 分钟：按钟点对齐，开高低收/量/持仓取法正确，跨零点自然对齐");

// ---- 均线、日线
assert.deepStrictEqual(C.maSeries([1, 2, 3, 4], 2), [null, 1.5, 2.5, 3.5]);
assert.deepStrictEqual(C.maSeries([1, 2], 5), [null, null]);
const db = C.dailyBars([{ date: "2026-12-03", open: 1, high: 2, low: 0.5, close: 1.5, volume: 9, hold: 77, settle: 1.4 }, { date: "坏", close: 1 }]);
assert.strictEqual(db.length, 1);
assert.deepStrictEqual(db[0], { ms: Date.UTC(2026, 11, 3), span: 0, open: 1, high: 2, low: 0.5, close: 1.5, volume: 9, position: 77 });
assert.strictEqual(C.barTime(db[0]), "12-03");
ok("均线与日线：前 n-1 根为空，坏行被丢掉");

// ---- 分时数据：取最近一个交易日，铺到时间轴上，均价累计
const D1 = "2026-12-02", D2 = "2026-12-03";
const mins = [
  row(D1, "09:01", 1, 1, 1, 100, 10, 1000),                 // 前一个交易日，不该出现
  row(D2, "10:00", 1, 1, 1, 110, 10, 1100),                 // 周四日盘 → 属于 12-03 这个交易日
  row(D2, "21:01", 1, 12, 8, 10, 30, 1200),                 // 周四夜盘 → 属于 12-04
  row(D2, "21:02", 1, 16, 10, 14, 10, 1300),
  row(D2, "09:00", 1, 1, 1, 999, 1, 1),                     // 没有 09:00 这根，标签不在时间轴上 → 丢掉
];
const tl = C.timelineData(mins, "MA", 23 * 60);
assert.strictEqual(tl.count, 2);
assert.strictEqual(tl.tday, id("2026-12-04"));
assert.strictEqual(tl.close[0], 10);
assert.strictEqual(tl.close[1], 14);
assert.strictEqual(tl.close[2], null);
assert.strictEqual(tl.close[120], null);                     // 周四日盘那根属于前一个交易日
// 均价 = Σ(量×典型价)/Σ量：30×(12+8+10)/3=300；10×(16+10+14)/3≈133.33
assert.strictEqual(tl.avg[0], 10);
assert.ok(Math.abs(tl.avg[1] - (300 + 10 * 40 / 3) / 40) < 1e-9);
assert.strictEqual(C.timelineData([], "MA", 1380).count, 0);
assert.strictEqual(C.timelineData([], "MA", 1380).tday, null);
ok("分时：只取最近一个交易日，夜盘在前日盘在后，均价按量加权累计");

// ---- 实时价接到图上
const base = () => C.timelineData([row(D2, "21:01", 1, 12, 8, 10, 30, 1200), row(D2, "21:02", 1, 16, 10, 14, 10, 1300)], "MA", 23 * 60);
let lv = base();
C.appendLive(lv, { date: D2, time: "22:30:03", last: 25, position: 1400 }, bj(D2, "22:30") + 3000);   // 带秒的真实时刻：落在 22:30 这一分钟里
assert.strictEqual(lv.count, 3);
assert.strictEqual(lv.slots[89], 1350);                 // 22:30 在时间轴上的位置
assert.strictEqual(lv.close[89], 25);                   // 接在最后一根分钟线后面
assert.strictEqual(lv.avg[89], lv.avg[1]);              // 这一分钟没有成交量，均价沿用前一根
assert.strictEqual(lv.oi[89], 1400);
assert.strictEqual(lv.vol[89], null);
assert.strictEqual(lv.close[2], null);                  // 中间没走到的分钟仍然是空的
lv = base();
C.appendLive(lv, { date: D2, time: "21:02:00", last: 25, position: 1400 }, bj(D2, "21:02"));
assert.strictEqual(lv.count, 2);                        // 行情不比最后一根分钟线新 → 不接
C.appendLive(lv, { date: D1, time: "22:30:00", last: 25, position: 1400 }, bj(D1, "22:30"));
assert.strictEqual(lv.count, 2);                        // 不是图上这个交易日 → 不接
C.appendLive(lv, { date: D2, time: "20:59:00", last: 25, position: 1400 }, bj(D2, "20:59"));
assert.strictEqual(lv.count, 2);                        // 不在交易时段里 → 不接
const kb = () => C.aggregate([row(D2, "09:06", 9, 13, 9, 13, 30, 540)], 5);
let bars = kb();
C.applyLive(bars, { date: D2, time: "09:07:00", last: 20, high: 999, low: 1, volume: 9999, position: 600 }, bj(D2, "09:07"), 5);
assert.deepStrictEqual([bars[0].close, bars[0].high, bars[0].low, bars[0].volume, bars[0].position], [20, 13, 9, 30, 600]);   // 分钟 K 线只并收盘和持仓
bars = kb();
C.applyLive(bars, { date: D2, time: "09:10:03", last: 20, position: 600 }, bj(D2, "09:10") + 3000, 5);
assert.strictEqual(bars[0].close, 13);                  // 行情已经进了下一根（09:10 那一分钟属于 09:10 这根）→ 不并
bars = C.dailyBars([{ date: D2, open: 10, high: 12, low: 9, close: 11, volume: 100, hold: 500 }]);
C.applyLive(bars, { date: D2, time: "15:00:00", last: 14, high: 15, low: 8, volume: 130, position: 520 }, bj(D2, "15:00"), 0);
assert.deepStrictEqual([bars[0].close, bars[0].high, bars[0].low, bars[0].volume, bars[0].position], [14, 15, 8, 130, 520]);  // 日线把当天的高低量仓一起并进来
C.applyLive(bars, { date: "2026-12-04", time: "15:00:00", last: 99, position: 1 }, bj("2026-12-04", "15:00"), 0);
assert.strictEqual(bars[0].close, 14);
ok("实时价：分时线接到当前这一分钟，最后一根 K 线跟着实时价走（分钟 K 线不并当日高低）");

// ---- 昨结
const daily = [{ date: "2026-12-02", settle: 3340 }, { date: "2026-12-03", settle: 3369 }, { date: "2026-12-04", settle: 3400 }];
assert.strictEqual(C.settleFor(id("2026-12-04"), daily, 1), 3369);     // 12-04 这个交易日的昨结 = 12-03 的结算价
assert.strictEqual(C.settleFor(id("2026-12-03"), daily, 1), 3340);
assert.strictEqual(C.settleFor(id("2026-12-01"), daily, 7), 7);        // 之前没有日线 → 用行情里的昨结
assert.strictEqual(C.settleFor(null, daily, 7), 7);
assert.strictEqual(C.settleFor(id("2026-12-04"), null, undefined), null);
ok("昨结：日线里该交易日之前最后一根的结算价，没有就退回行情");

// ---- 显示用格式
assert.strictEqual(C.decimalsOf(622.9), 1);
assert.strictEqual(C.decimalsOf(2177), 0);
assert.strictEqual(C.decimalsOf(3391.25), 2);
assert.strictEqual(C.fmtWan(672532), "67.3万");
assert.strictEqual(C.fmtWan(1234), "1234");
assert.strictEqual(C.fmtWan(1.5e8), "1.50亿");
assert.strictEqual(C.fmtWan(null), "--");
assert.strictEqual(C.fmtPct(-1.234), "-1.23%");
assert.strictEqual(C.fmtPct(0.5), "+0.50%");
assert.strictEqual(C.fmtP(2177, 0), "2177");
assert.strictEqual(C.fmtP(NaN, 1), "--");
ok("格式：价格位数跟最新价走，量/仓用万、亿");

console.log("\n走势图数据整理全部通过（" + n + " 组）");
