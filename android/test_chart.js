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
// 国债 T/TF/TS 09:15 开盘、15:15 收：09:16–11:30（135 根）+ 13:01–15:15（135 根）。新浪的分钟线 09:31 才有第一根，开头 15 个槽位空着
const ten = C.timelineTemplate("T", null);
assert.strictEqual(ten.slots.length, 270);
assert.deepStrictEqual([ten.slots[0], ten.slots[134], ten.slots[135], ten.slots[269]], [556, 690, 781, 915]);
assert.deepStrictEqual(ten.marks.map(m => m.label), ["09:15", "13:00", "15:15"]);
for (const p of ["TF", "TS"]) assert.deepStrictEqual(C.timelineTemplate(p, null), ten);
assert.strictEqual(C.timelineTemplate("TL", null).slots.length, 255);        // 三十债 09:30 开盘、15:15 收
assert.strictEqual(C.timelineTemplate("MA", null).slots.length, 225);        // 明确传 null / 不传 = 没有夜盘（App 传的是 sources.nightCloseMin 的结果）
ok("股指/国债：无夜盘；股指 9:30 开盘 15:00 收，国债 9:15 开盘 15:15 收（TL 9:30）");

// 真实的国债分钟线（2026-12-04 T0：09:31 … 11:30，13:01 … 15:15，共 255 根）铺到时间轴上：从第 15 个槽位起有数，收盘那根落在最后一格
const at = (date, hm, o, h, l, c, v, p) => ({ datetime: date + " " + hm + ":00", open: o, high: h, low: l, close: c, volume: v, position: p });
const pad2 = n => (n < 10 ? "0" : "") + n;
const hhmm = m => pad2(Math.floor(m / 60)) + ":" + pad2(m % 60);
const tDay = [];
for (let m = 571; m <= 690; m++) tDay.push(at("2026-12-04", hhmm(m), 110.2, 110.3, 110.1, 110.2, 5, 90000));
for (let m = 781; m <= 915; m++) tDay.push(at("2026-12-04", hhmm(m), 110.2, 110.3, 110.1, 110.21, 5, 90100));
const tTl = C.timelineData(tDay, "T", null);
assert.strictEqual(tTl.n, 270);
assert.strictEqual(tTl.count, 255);
assert.strictEqual(tTl.close[14], null);
assert.strictEqual(tTl.close[15], 110.2);                  // 09:31
assert.strictEqual(tTl.close[269], 110.21);                // 15:15
assert.strictEqual(tTl.vol[0], null);
ok("国债分时：真实的 255 根线各就各位，09:15–09:30 是空的");

// 新浪把周五夜盘 00:00 那一根标成「下周一 00:00:00」（它的日期本来就是交易日：周五夜盘算下周一）。这一根的值是错的
//（真实行情 595.6，它 587.3），不剔的话盖在 00:00 的槽位上。以前更糟：只有它的交易日（周一）是最新的一天，
// 别的线（分时图按日历日 + 1 算成周六）全被筛掉，分时图上只剩它孤零零一个点；2026-12-13 起分时图也按交易日算，别的线不会被筛掉
const S0 = require("./app/src/main/assets/sources.js");
const scNight = [];
for (let m = 1261; m <= 1439; m++) scNight.push(at("2026-12-04", hhmm(m), 594, 595, 593, 594.5, 20, 19000));      // 周五 21:01 … 23:59
scNight.push(at("2026-12-05", "00:00", 594.5, 595, 594, 594.8, 30, 19020));                                       // 零点那一根（真实线里它排在 00:01 前面）
for (let m = 1; m <= 150; m++) scNight.push(at("2026-12-05", hhmm(m), 594, 595, 593, 594.6, 20, 19010));        // 周六 00:01 … 02:30
const stray = at("2026-12-07", "00:00", 586.4, 587.3, 586.2, 587.3, 88, 19169);                                  // 真实的错标线（原油连续）
const scRaw = C.timelineData(scNight.concat([stray]), "SC", 150);
assert.deepStrictEqual([scRaw.count, scRaw.tday], [331, id("2026-12-07")]);       // 周五夜盘 + 周六凌晨 + 错标线，全归下周一这个交易日
assert.strictEqual(scRaw.close[179], 587.3);                   // 不剔：错标线盖住了 00:00 那一根
const scTl = C.timelineData(S0.dropOffSession(scNight.concat([stray]), "SC", { SC: 150 }), "SC", 150);
assert.strictEqual(scTl.count, 330);
assert.strictEqual(scTl.close[179], 594.8);                 // 00:00 那一根落在 1440 的槽位上，以前这里一直是空的
assert.strictEqual(scTl.close[180], 594.6);                 // 00:01
// 零点那一分钟里的实时价 / 下单时刻（00:00:20）也认得这个槽位：以前 indexOf(0) 找不到，这一分钟实时线是断的、单子标不上
const beforeMidnight = C.timelineData(scNight.slice(0, 179), "SC", 150);          // 只到 23:59
const justAfter = Date.UTC(2026, 11, 4, 16, 0, 20);                                // 北京时间 12-05 00:00:20
const live = C.appendLive(beforeMidnight, { last: 594.9, position: 19030 }, justAfter);
assert.strictEqual(live.close[179], 594.9);
assert.strictEqual(C.timelineSlot(scTl, justAfter), 179);
assert.strictEqual(C.timelineSlot(C.timelineTemplate("MA", 1380) && C.timelineData([], "MA", 1380), justAfter), -1);   // 不跨零点的时间轴没有这一格
ok("原油周末分时：剔掉错标线之后周五夜盘的 330 根线回来了，零点那一根也归位，实时价和下单时刻跟得上");

// ---- 合成 N 分钟
const row = (date, hm, o, h, l, c, v, p) => ({ datetime: date + " " + hm + ":00", open: o, high: h, low: l, close: c, volume: v, position: p });
const k5 = C.aggregate([
  row("2026-12-03", "09:01", 10, 12, 9, 11, 100, 500),
  row("2026-12-03", "09:02", 11, 15, 10, 14, 50, 520),
  row("2026-12-03", "09:03", 14, 14, 8, 9, 70, 530),
  row("2026-12-03", "09:06", 9, 13, 9, 13, 30, 540),
], 5);
assert.strictEqual(k5.length, 2);
assert.deepStrictEqual(k5[0], { ms: bj("2026-12-03", "09:00"), span: 5, open: 10, high: 15, low: 8, close: 9, volume: 220, position: 530, pstart: bj("2026-12-03", "09:00"), pend: bj("2026-12-03", "09:05") });
assert.deepStrictEqual(k5[1], { ms: bj("2026-12-03", "09:05"), span: 5, open: 9, high: 13, low: 9, close: 13, volume: 30, position: 540, pstart: bj("2026-12-03", "09:05"), pend: bj("2026-12-03", "09:10") });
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
assert.deepStrictEqual(db[0], { ms: Date.UTC(2026, 11, 3), span: 0, open: 1, high: 2, low: 0.5, close: 1.5, volume: 9, position: 77, end: Date.UTC(2026, 11, 3), pstart: Date.UTC(2026, 11, 3), pend: Date.UTC(2026, 11, 4) });
assert.strictEqual(C.barTime(db[0]), "12-03");
assert.strictEqual(C.fullTime(db[0]), "12-03");
assert.strictEqual(C.fullTime(k5[1]), "12-03 09:10");         // 分钟线的十字光标时间带上交易日
ok("均线与日线：前 n-1 根为空，坏行被丢掉");

// ---- 周线 / 月线：周从周一起算，月线按自然月（2026-11-30 是周一，12-03 是周四，12-28 是周一，2027-01-04 是周一）
const dr = (date, o, h, l, c, v, hold) => ({ date, open: o, high: h, low: l, close: c, volume: v, hold });
const days = [
  dr("2026-11-30", 10, 12, 9, 11, 100, 1000), dr("2026-12-01", 11, 13, 10, 12, 110, 1100), dr("2026-12-02", 12, 14, 11, 13, 120, 1200),
  dr("2026-12-03", 13, 15, 12, 14, 130, 1300), dr("2026-12-04", 14, 16, 13, 15, 140, 1400), dr("2026-12-07", 15, 17, 14, 16, 150, 1500),
  dr("2026-12-08", 16, 18, 15, 17, 160, 1600), dr("2026-12-28", 20, 22, 19, 21, 200, 2000), dr("2026-12-29", 21, 23, 20, 22, 210, 2100),
  dr("2026-12-30", 22, 24, 21, 23, 220, 2200), dr("2026-12-31", 23, 25, 22, 24, 230, 2300), dr("2027-01-04", 24, 26, 23, 25, 240, 2400),
  dr("2027-01-05", 25, 27, 24, 26, 250, 2500),
];
const wk = C.periodic(days, "week");
assert.strictEqual(wk.length, 4);
assert.deepStrictEqual(wk[0], { ms: id("2026-11-30"), span: "w", open: 10, high: 16, low: 9, close: 15, volume: 600, position: 1400, end: id("2026-12-04"), pstart: id("2026-11-30"), pend: id("2026-12-07") });
assert.deepStrictEqual(wk[1], { ms: id("2026-12-07"), span: "w", open: 15, high: 18, low: 14, close: 17, volume: 310, position: 1600, end: id("2026-12-08"), pstart: id("2026-12-07"), pend: id("2026-12-14") });
assert.deepStrictEqual([wk[2].pstart, wk[2].pend, wk[2].end, wk[2].volume], [id("2026-12-28"), id("2027-01-04"), id("2026-12-31"), 860]);   // 跨年的一周
assert.deepStrictEqual([wk[3].pstart, wk[3].pend, wk[3].end], [id("2027-01-04"), id("2027-01-11"), id("2027-01-05")]);
const mo = C.periodic(days, "month");
assert.strictEqual(mo.length, 3);
assert.deepStrictEqual(mo[0], { ms: id("2026-11-30"), span: "m", open: 10, high: 12, low: 9, close: 11, volume: 100, position: 1000, end: id("2026-11-30"), pstart: id("2026-11-01"), pend: id("2026-12-01") });
assert.deepStrictEqual(mo[1], { ms: id("2026-12-01"), span: "m", open: 11, high: 25, low: 10, close: 24, volume: 1670, position: 2300, end: id("2026-12-31"), pstart: id("2026-12-01"), pend: id("2027-01-01") });
assert.deepStrictEqual([mo[2].pstart, mo[2].pend, mo[2].end], [id("2027-01-01"), id("2027-02-01"), id("2027-01-05")]);
assert.strictEqual(C.barTime(wk[0]), "12-04");                // 周线标签 = 这一周最后一个交易日
assert.strictEqual(C.fullTime(wk[1]), "12-07~12-08");         // 十字光标上显示这一根覆盖的日期范围
assert.strictEqual(C.barTime(mo[1]), "12-31");
assert.strictEqual(C.fullTime(mo[0]), "11-01~11-30");
assert.strictEqual(C.periodic([], "week").length, 0);
ok("周线 / 月线：周从周一起算、月按自然月，开高低收/量/持仓取法正确，标签与日期范围");
// 实时价并进周线 / 月线：只并收盘、当日高低、持仓；成交量不替换（是好几天的合计）。只并最后一根
let wb = C.periodic(days.slice(0, 7), "week");
C.applyLive(wb, { date: "2026-12-08", time: "15:00:00", last: 19, high: 19, low: 13, volume: 999, position: 1700 }, bj("2026-12-08", "15:00"), "week");
assert.deepStrictEqual([wb[1].close, wb[1].high, wb[1].low, wb[1].volume, wb[1].position, wb[1].end], [19, 19, 13, 310, 1700, id("2026-12-08")]);
C.applyLive(wb, { date: "2026-12-05", time: "15:00:00", last: 99, position: 1 }, bj("2026-12-05", "15:00"), "week");
assert.strictEqual(wb[1].close, 19);                        // 周六的行情不在这一周的范围里 → 不并
// 这一周只走了周一，周二的实时价并进来后标签跟着走到周二
wb = C.periodic(days.slice(0, 6), "week");
C.applyLive(wb, { date: "2026-12-08", time: "10:00:00", last: 17, position: 1600 }, bj("2026-12-08", "10:00"), "week");
assert.deepStrictEqual([wb[1].close, wb[1].end, C.barTime(wb[1]), C.fullTime(wb[1])], [17, id("2026-12-08"), "12-08", "12-07~12-08"]);
let mb = C.periodic(days, "month");
C.applyLive(mb, { date: "2027-01-06", time: "10:00:00", last: 28, high: 28, low: 20, volume: 1, position: 2600 }, bj("2027-01-06", "10:00"), "month");
assert.deepStrictEqual([mb[2].close, mb[2].high, mb[2].low, mb[2].volume, mb[2].position, mb[2].end], [28, 28, 20, 491, 2600, id("2027-01-06")]);   // 490 + 今天 1：数据源还没有 01-06 这一根
ok("周线 / 月线的最后一根跟着实时价走；数据源还没有今天这一根时，成交量加上今天的");
// 日线里已经有这一根（收盘后放出来的）→ 只并收盘、高低、持仓，成交量不动
wb = C.periodic(days.slice(0, 7), "week");
C.applyLive(wb, { date: "2026-12-08", time: "15:00:00", last: 19, volume: 999 }, bj("2026-12-08", "15:00"), "week");
assert.strictEqual(wb[1].volume, 310);
ok("日线里已经有今天这一根时，周线 / 月线的成交量不被替换");

// ---- 日 K 上「今天」这一根：新浪的日线盘中最后一根一直是昨天，当天这一根收盘之后才放（2026-12-07 实测）。
//      行情里的开高低收、量、持仓是按交易日算的，拿它另起一根
const q1 = { date: "2026-12-07", time: "10:00:00", open: 3043, high: 3047, low: 3025, last: 3029, volume: 566496, position: 1529409 };
let db1 = C.dailyBars(days.slice(0, 5));                    // 日线到 12-04（周五）
assert.strictEqual(db1.length, 5);
C.applyLive(db1, q1, bj("2026-12-07", "10:00"), 0);
assert.strictEqual(db1.length, 6);
assert.deepStrictEqual(db1[5], { ms: id("2026-12-07"), span: 0, open: 3043, high: 3047, low: 3025, close: 3029, volume: 566496, position: 1529409,
                                 end: id("2026-12-07"), pstart: id("2026-12-07"), pend: id("2026-12-08"), live: true });
assert.deepStrictEqual([C.barTime(db1[5]), C.fullTime(db1[5]), C.barIndexAt(db1, bj("2026-12-07", "10:30"))], ["12-07", "12-07", 5]);   // 今天下的单落在这一根上
C.applyLive(db1, Object.assign({}, q1, { time: "10:05:00", high: 3049, last: 3031, volume: 570000 }), bj("2026-12-07", "10:05"), 0);   // 行情跳了一下：还是这一根
assert.deepStrictEqual([db1.length, db1[5].close, db1[5].high, db1[5].low, db1[5].volume], [6, 3031, 3049, 3025, 570000]);
// 均线跟着这一根走：MA5 的最后一个值是最近 5 根（含今天）的平均
assert.strictEqual(C.maSeries(db1.map(b => b.close), 5).pop(), (12 + 13 + 14 + 15 + 3031) / 5);
// 收盘后新浪把今天这一根放出来了：日线里已经有 12-07，行情还是 15:00 的 → 不另起、原样并进去
let db2 = C.dailyBars(days.slice(0, 6));
C.applyLive(db2, { date: "2026-12-07", time: "15:00:00", open: 15, high: 17, low: 14, last: 16, volume: 150, position: 1500 }, bj("2026-12-07", "15:00"), 0);
assert.deepStrictEqual([db2.length, db2[5].close, db2[5].volume, db2[5].live], [6, 16, 150, undefined]);
// 晚上 21:30：夜盘属于下一个交易日（周二）。以前按日历日期判，会并进「周一这根已经走完的日线」——收盘价被改成夜盘价、成交量被换成夜盘的量
C.applyLive(db2, { date: "2026-12-07", time: "21:30:00", open: 40, high: 44, low: 39, last: 43, volume: 77, position: 1600 }, bj("2026-12-07", "21:30"), 0);
assert.deepStrictEqual([db2.length, db2[5].close, db2[5].high, db2[5].volume, db2[6].ms, db2[6].open, db2[6].close, db2[6].volume, db2[6].pend],
                       [7, 16, 17, 150, id("2026-12-08"), 40, 43, 77, id("2026-12-09")]);
// 周五夜盘、周六凌晨 → 都算下周一
const fri = days.slice(0, 5);
let db3 = C.dailyBars(fri);
C.applyLive(db3, { date: "2026-12-04", time: "21:30:00", open: 40, high: 44, low: 39, last: 43, volume: 77 }, bj("2026-12-04", "21:30"), 0);
let db4 = C.dailyBars(fri);
C.applyLive(db4, { date: "2026-12-05", time: "01:00:00", open: 40, high: 44, low: 39, last: 43, volume: 90 }, bj("2026-12-05", "01:00"), 0);
assert.deepStrictEqual([db3.length, db3[5].ms, C.barTime(db3[5]), db4.length, db4[5].ms], [6, id("2026-12-07"), "12-07", 6, id("2026-12-07")]);
// 周五 15:00 的行情（周末看的）：就是最后一根的交易日，不另起
let db5 = C.dailyBars(fri);
C.applyLive(db5, { date: "2026-12-04", time: "15:00:00", last: 15, position: 1400 }, bj("2026-12-04", "15:00"), 0);
assert.strictEqual(db5.length, 5);
// 行情里缺开高低（刚开盘、冷门合约）：都按最新价；持仓缺了沿用原来的
let db6 = C.dailyBars(fri);
C.applyLive(db6, { date: "2026-12-07", time: "09:01:00", open: null, high: null, low: null, last: 3000, volume: 12 }, bj("2026-12-07", "09:01"), 0);
assert.deepStrictEqual([db6[5].open, db6[5].high, db6[5].low, db6[5].position], [3000, 3000, 3000, 1400]);
// 周线：周一（这一周才第一天，周线里还没有这一周）→ 另起一根；这一周已走了周一、行情是周二 → 并进这一根
let wb2 = C.periodic(fri, "week");
C.applyLive(wb2, q1, bj("2026-12-07", "10:00"), "week");
assert.deepStrictEqual(wb2[1], { ms: id("2026-12-07"), span: "w", open: 3043, high: 3047, low: 3025, close: 3029, volume: 566496, position: 1529409,
                                end: id("2026-12-07"), pstart: id("2026-12-07"), pend: id("2026-12-14"), live: true });
C.applyLive(wb2, Object.assign({}, q1, { time: "10:05:00", last: 3031, volume: 570000 }), bj("2026-12-07", "10:05"), "week");
assert.strictEqual(wb2[1].volume, 570000);                  // 自己起的那一根：换成行情里的量
// 月线：新的一年的第一个交易日 → 另起一根
let mb2 = C.periodic(days.slice(0, 11), "month");           // 到 12-31
C.applyLive(mb2, { date: "2027-01-04", time: "10:00:00", open: 24, high: 26, low: 23, last: 25, volume: 240, position: 2400 }, bj("2027-01-04", "10:00"), "month");
assert.deepStrictEqual([mb2.length, mb2[2].ms, mb2[2].pstart, mb2[2].pend, mb2[2].open, mb2[2].close, mb2[2].volume], [3, id("2027-01-04"), id("2027-01-01"), id("2027-02-01"), 24, 25, 240]);
// 行情属于哪个交易日
assert.deepStrictEqual([["2026-12-07", "10:00"], ["2026-12-07", "21:30"], ["2026-12-08", "00:30"], ["2026-12-04", "21:30"], ["2026-12-05", "01:00"], ["2026-12-05", "10:00"], ["2026-12-04", "15:00"]]
  .map(([d, t]) => C.quoteDay({ date: d, time: t + ":00" })), [id("2026-12-07"), id("2026-12-08"), id("2026-12-08"), id("2026-12-07"), id("2026-12-07"), id("2026-12-07"), id("2026-12-04")]);
assert.strictEqual(C.quoteDay({ date: "坏", time: "" }), null);
ok("日 K / 周 K / 月 K 上「今天」这一根：新浪的日线当天这一根收盘后才放，盘中照行情另起一根；夜盘算下一个交易日，不再并进走完的那一根");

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
assert.strictEqual(C.settleFor(id("2026-12-04"), daily, null), 3369);     // 没有行情：日线里该交易日之前最后一根的结算价
assert.strictEqual(C.settleFor(id("2026-12-03"), daily, null), 3340);
assert.strictEqual(C.settleFor(id("2026-12-01"), daily, null), null);
assert.strictEqual(C.settleFor(null, daily, null), null);
assert.strictEqual(C.settleFor(id("2026-12-04"), null, null), null);
// 行情里的昨结：和分时图这一节是同一个交易日就用它（卡片上的涨跌幅、K 线用的也是这个数）
const qSame = { prev_settle: 3380, date: "2026-12-03", time: "21:30:00" };                  // 周三夜盘 → 归周四这个交易日
assert.strictEqual(C.settleFor(id("2026-12-04"), daily, qSame), 3380);                       // 行情优先，不看日线里 12-03 那根的 3369
assert.strictEqual(C.settleFor(id("2026-12-03"), daily, qSame), 3340);                       // 行情是别的交易日的：这一节按日线算
assert.strictEqual(C.settleFor(id("2026-12-04"), daily, { prev_settle: 0, date: "2026-12-03", time: "21:30:00" }), 3369);   // 行情里没有昨结
assert.strictEqual(C.settleFor(id("2026-12-04"), null, qSame), 3380);                        // 没有日线、对得上：用行情
assert.strictEqual(C.settleFor(id("2026-12-01"), daily, qSame), 3380);                       // 日线里没有更早的：用行情
// 换月那天（2026-12-09 凌晨的原油）：日线最后一根还是老合约的结算价 591.4，行情里是新合约的昨结 577.4，现价 577 一带——中轴要画在 577.4
//（行情零点以后的日期是日历日：周三凌晨 02:16 的日期是 12-09）
const rolled = [{ date: "2026-12-07", settle: 593.0 }, { date: "2026-12-08", settle: 591.4, low: 579 }];
assert.strictEqual(C.settleFor(id("2026-12-09"), rolled, { prev_settle: 577.4, date: "2026-12-09", time: "02:16:59" }), 577.4);
ok("昨结：行情里的昨结和分时图这一节是同一个交易日就用它（换月那天日线最后一根是老合约的），对不上或者没有才用日线，再没有就退回行情");

// ---- 分时图的刻度：网格线在「昨结 ± 半宽 ÷ 2」上，同一行的价格和涨跌幅要是同一个点
//      （以前涨跌幅按整份半宽算：2026-12-12 周六的 PTA 最低 5690、昨结 5964，实际 -4.59%，图上写 -9.19%）
const gs1 = C.tlScale(5964, 5792, 5690);
assert.deepStrictEqual(gs1.rows.map(r => r.price), [6238, 6101, 5964, 5827, 5690]);
assert.deepStrictEqual(gs1.rows.map(r => C.fmtPct(r.pct)), ["+4.59%", "+2.30%", "+0.00%", "-2.30%", "-4.59%"]);
for (const r of gs1.rows) assert.ok(Math.abs(r.pct - (r.price - 5964) / 5964 * 100) < 1e-9);   // 每一行都对得上
assert.strictEqual(gs1.rows[4].price, 5690);                    // 偏离大的那一边（最低价）贴着图的下边
const gs2 = C.tlScale(3000, 3003, 2998);                        // 波动很小：至少 ±0.2%
assert.strictEqual(gs2.dev, 6);
assert.strictEqual(C.fmtPct(gs2.rows[0].pct), "+0.20%");
ok("分时图刻度：5 条网格线，价格和涨跌幅是同一个点；半宽取偏离昨结最大的一边（最少 0.2%）");

// ---- 周五夜盘归下周一：分时图的日期、K 线十字光标上的日期、下单标记，和日 K 上「今天这一根」同一个口径
//      （以前分时图标题写「12-12 分时」——周六的日期，同一节在日 K 上标的是 12-14）
const FRI = "2026-12-11", MON = "2026-12-14";
assert.strictEqual(C.tlDay(bj(FRI, "21:01")), id(MON));         // 周五夜盘 → 下周一
assert.strictEqual(C.tlDay(bj("2026-12-12", "02:30")), id(MON)); // 周六凌晨 → 下周一
assert.strictEqual(C.tlDay(bj("2026-12-13", "10:00")), id(MON)); // 周日白天 → 下周一
assert.strictEqual(C.tlDay(bj(MON, "09:01")), id(MON));          // 周一日盘：和周五夜盘是同一个交易日
assert.strictEqual(C.tlDay(bj("2026-12-10", "21:01")), id("2026-12-11"));
assert.strictEqual(C.tlDay(bj(FRI, "15:00")), id(FRI));
assert.strictEqual(C.tlDay(null), null);
const wtl = C.timelineData([row(D2, "21:01", 1, 1, 1, 10, 1, 100),                       // 别的交易日的，不该出现
  row(FRI, "21:01", 5776, 5778, 5775, 5777, 50, 735000), row(FRI, "23:00", 5720, 5721, 5718, 5719, 50, 733800)], "TA", 1380);
assert.strictEqual(wtl.tday, id(MON));
assert.strictEqual(wtl.count, 2);
// 到 02:30 的品种（原油、黄金）：周六凌晨那一段也是同一个交易日
const satl = C.timelineData([row(FRI, "21:01", 548, 548, 547, 547.5, 10, 30000), row("2026-12-12", "00:01", 547, 547.5, 546.5, 546.6, 10, 29900)], "SC", 150);
assert.deepStrictEqual([satl.tday, satl.count], [id(MON), 2]);
// 周五 22:00 的一笔落在这一张图上，周四 22:00 的不落
assert.ok(C.timelineSlot(wtl, bj(FRI, "22:00")) >= 0);
assert.strictEqual(C.timelineSlot(wtl, bj("2026-12-10", "22:00")), -1);
// 实时价（周五 22:59:59）接在周五夜盘的线上；同一笔实时价接不到周四夜盘那张图上
let wlv = C.timelineData([row(FRI, "22:00", 5710, 5712, 5709, 5711, 5, 734000)], "TA", 1380);
C.appendLive(wlv, { date: FRI, time: "22:30:03", last: 5714, position: 733731 }, bj(FRI, "22:30") + 3000);
assert.deepStrictEqual([wlv.count, wlv.close[89], wlv.oi[89]], [2, 5714, 733731]);
wlv = C.timelineData([row("2026-12-10", "22:00", 5710, 5712, 5709, 5711, 5, 734000)], "TA", 1380);
C.appendLive(wlv, { date: FRI, time: "22:30:03", last: 5714, position: 733731 }, bj(FRI, "22:30") + 3000);
assert.strictEqual(wlv.count, 1);
// 昨结：周五夜盘这一节的昨结是周五的结算价——行情里带了对得上就用行情的，没带就用日线里周五那一根
const wkDaily = [{ date: "2026-12-10", settle: 5900 }, { date: FRI, settle: 5964 }];
assert.strictEqual(C.settleFor(id(MON), wkDaily, { prev_settle: 5964, date: FRI, time: "22:59:59" }), 5964);
assert.strictEqual(C.settleFor(id(MON), wkDaily, { prev_settle: 9999, date: "2026-12-10", time: "22:59:59" }), 5964);   // 行情是别的交易日的
// K 线十字光标上的时间、下单标记落在哪一根：周五 21:05 这一根 5 分钟线（标签是结束时刻 21:10）写的是 12-14
const wbars = C.aggregate([row("2026-12-10", "23:00", 1, 1, 1, 5, 1, 1), row(FRI, "21:06", 5776, 5778, 5775, 5777, 50, 735000)], 5);
assert.strictEqual(wbars.length, 2);
assert.strictEqual(C.fullTime(wbars[1]), "12-14 21:10");
assert.strictEqual(C.barIndexAt(wbars, bj(FRI, "21:06")), 1);
assert.strictEqual(C.barIndexAt(wbars, bj("2026-12-12", "00:10")), -1);   // 不在任何一根里
ok("周五夜盘归下周一：分时图的日期、实时价、十字光标、下单标记和日 K 上「今天这一根」同一个口径");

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
ok("格式：一个价格的位数、量/仓用万、亿");

// ---- 品种的价格位数：看最近的价里带小数最多的那个，不只看最新价（2026-12-11 日盘的原油：最新价 559.0 → 图上那行把昨结 580.7 写成 581，
//      「最多亏 100 / 200 / 300 元」反推的止损 558.9 / 558.8 / 558.7 全成了 559）
const scRows = [{ datetime: "2026-12-11 13:37:00", open: 559.1, high: 559.3, low: 559, close: 559.1 }, { datetime: "2026-12-11 13:38:00", open: 559.1, high: 559.2, low: 559, close: 559 }];
assert.strictEqual(C.priceDecimals({ last: 559, prev_settle: 580.7 }, scRows, null), 1);              // 原油：最新价是整数，昨结 / 分钟线是一位
assert.strictEqual(C.priceDecimals({ last: 559, prev_settle: 580.7 }, null, null), 1);               // 行情里只有昨结带小数也够
assert.strictEqual(C.priceDecimals({ last: 559 }, scRows, null), 1);                                // 行情里没有昨结：看分钟线
assert.strictEqual(C.priceDecimals({ last: 808 }, null, [{ date: "2026-12-10", close: 808.32, high: 808.4, low: 807.9, settle: 807.5 }]), 2);   // 黄金：808.40 自己是一位，别的价有两位
assert.strictEqual(C.priceDecimals({ last: 808.4 }, [{ close: 808.4, high: 808.4, low: 808 }], null), 1);   // 手里只有这些价：按一位（不会少显示）
assert.strictEqual(C.priceDecimals({ last: 2177, prev_settle: 2174 }, [{ close: 2177, high: 2178, low: 2175 }], [{ close: 2176, settle: 2174 }]), 0);   // 玉米：都是整数
assert.strictEqual(C.priceDecimals({ last: 1500, prev_settle: 1500.5 }, null, null), 1);             // 焦炭：最小变动 0.5
assert.strictEqual(C.priceDecimals(null, null, null), 1);                                           // 什么都没有：和以前一样
assert.strictEqual(C.priceDecimals({ last: NaN, prev_settle: null, open: 0 }, [], []), 1);          // 坏值 / 0 不算
assert.strictEqual(C.priceDecimals({ last: 1500.5678 }, null, null), 3);                            // 最多三位
ok("价格位数：看最近的价（行情 + 分钟线 + 最近几根日线）里带小数最多的那个；原油 1 位、黄金 2 位、玉米 0 位");

// ---- 标线摆位：坏数据不画；标签挤在一起时错开；贴着底部时整组往上顶，不出界（top / bottom 是标签中心的上下限）
const yOf = p => 200 - p;                      // 价格 100 → y=100，90 → 110
let lay = C.layoutLevels([{ kind: "entry", price: 100 }, { kind: "stop", price: 90 }, { kind: "alert", price: 0 }], yOf, 50, 120, 8, 192);
assert.deepStrictEqual(lay.map(x => [x.level.kind, x.y]), [["entry", 100], ["stop", 116]]);   // 0 是坏数据 → 不画；两条线只差 10px → 下面那个标签挪到 116
lay = C.layoutLevels([{ price: 119 }, { price: 118.5 }, { price: 118 }], yOf, 50, 120, 8, 192);
assert.deepStrictEqual(lay.map(x => x.y), [81, 97, 113]);
lay = C.layoutLevels([{ price: 110 }, { price: 109 }, { price: 108 }], p => 300 - p, 50, 120, 8, 192);   // y = 190 / 191 / 192，都贴着底
assert.deepStrictEqual(lay.map(x => x.y), [160, 176, 192]);
// 范围之外的：在图上方（150 > 120）的贴顶边、在图下方（40 < 50）的贴底边，标上方向；中间那个照常贴线
lay = C.layoutLevels([{ price: 150 }, { price: 119 }, { price: 40 }], yOf, 50, 120, 8, 192);
assert.deepStrictEqual(lay.map(x => [x.edge || "", x.y]), [["up", 8], ["", 81], ["down", 192]]);
lay = C.layoutLevels([{ price: 130 }, { price: 119 }, { price: 118.5 }], yOf, 50, 120, 8, 192);   // 顶边提示离得远（73px）→ 不挤
assert.deepStrictEqual(lay.map(x => [x.edge || "", x.y]), [["up", 8], ["", 81], ["", 97]]);
lay = C.layoutLevels([{ price: 130 }, { price: 58 }, { price: 57 }], p => p - 45, 50, 120, 8, 192);   // y = 13 / 12，紧挨着顶边提示 → 被挤到 24 / 40
assert.deepStrictEqual(lay.map(x => [x.edge || "", x.y]), [["up", 8], ["", 24], ["", 40]]);
assert.strictEqual(C.layoutLevels(null, yOf, 0, 1, 0, 1).length, 0);
ok("标线摆位：坏数据不画，标签挤在一起时错开、贴底不出界，范围外的贴边提示");

// ---- 下单标记：某一时刻落在哪一根 K 线 / 分时图的哪个槽位；牌子叠在一起时挪开
// 5 分钟线两根：21:00~21:04、22:55~22:59（标签是结束时刻 21:05、23:00）
const nB = C.aggregate([
  row("2026-12-03", "21:01", 1, 2, 0, 1, 1, 1), row("2026-12-03", "21:02", 1, 2, 0, 1, 1, 1), row("2026-12-03", "21:03", 1, 2, 0, 1, 1, 1),
  row("2026-12-03", "21:04", 1, 2, 0, 1, 1, 1), row("2026-12-03", "21:05", 1, 2, 0, 1, 1, 1),
  row("2026-12-03", "22:56", 1, 2, 0, 1, 1, 1), row("2026-12-03", "22:57", 1, 2, 0, 1, 1, 1), row("2026-12-03", "22:58", 1, 2, 0, 1, 1, 1),
  row("2026-12-03", "22:59", 1, 2, 0, 1, 1, 1), row("2026-12-03", "23:00", 1, 2, 0, 1, 1, 1),
], 5);
assert.strictEqual(nB.length, 2);
assert.strictEqual(C.barIndexAt(nB, C.parseBarTime("2026-12-03 21:03:20")), 0);   // 带秒的时刻落在它所在的那一根
assert.strictEqual(C.barIndexAt(nB, C.parseBarTime("2026-12-03 22:59:30")), 1);
assert.strictEqual(C.barIndexAt(nB, C.parseBarTime("2026-12-03 21:05:00")), -1);  // 两根之间没有数据 → 不在任何一根里
assert.strictEqual(C.barIndexAt(nB, C.parseBarTime("2026-12-03 23:00:00")), -1); // 23:00 那一下已经属于下一根（不存在）
assert.strictEqual(C.barIndexAt(nB, C.parseBarTime("2026-12-03 20:59:00")), -1);
// 日线：周四晚上的单子属于周五那一根（夜盘归下一交易日）；周五凌晨也在周五这一根里
const dRows = [{ date: "2026-12-03", open: 1, high: 2, low: 0, close: 1 }, { date: "2026-12-04", open: 1, high: 2, low: 0, close: 1 }];
const dB = C.dailyBars(dRows);
assert.strictEqual(C.barIndexAt(dB, bj("2026-12-03", "15:00")), 0);
assert.strictEqual(C.barIndexAt(dB, bj("2026-12-03", "21:30")), 1);
assert.strictEqual(C.barIndexAt(dB, bj("2026-12-04", "02:00")), 1);
assert.strictEqual(C.barIndexAt(dB, bj("2026-12-05", "10:00")), -1);
assert.strictEqual(C.barIndexAt(dB, bj("2026-12-01", "10:00")), -1);
// 周线 / 月线：按这一根覆盖的日期范围算
const wB = C.periodic(dRows, "week"), mB = C.periodic(dRows, "month");
assert.strictEqual(wB.length, 1);
assert.strictEqual(C.barIndexAt(wB, bj("2026-12-03", "21:30")), 0);
assert.strictEqual(C.barIndexAt(wB, bj("2026-12-08", "10:00")), -1);
assert.strictEqual(C.barIndexAt(mB, bj("2026-12-04", "10:00")), 0);
assert.strictEqual(C.barIndexAt([], bj("2026-12-04", "10:00")), -1);
assert.strictEqual(C.barIndexAt(null, Date.now()), -1);
// 周五夜盘、周六凌晨的单算下周一：日 K 上那一根是照行情起的 → 落在上面；图上没有这一根时（比如没接实时价）照旧不画
const friLive = C.applyLive(C.dailyBars(fri), { date: "2026-12-04", time: "21:30:00", open: 40, high: 44, low: 39, last: 43, volume: 77 }, bj("2026-12-04", "21:30"), 0);
assert.deepStrictEqual([C.barIndexAt(friLive, bj("2026-12-04", "21:30")), C.barIndexAt(friLive, bj("2026-12-05", "01:00")), C.barIndexAt(friLive, bj("2026-12-04", "14:00")),
                        C.barIndexAt(C.dailyBars(fri), bj("2026-12-04", "21:30")), C.barIndexAt(friLive, bj("2026-12-05", "10:00"))],
                       [5, 5, 4, -1, 5]);                        // 周五白天的单还在周五那一根；周末手动登记的单落在下周一那一根
ok("下单落在哪一根 K 线：分钟线按所在的桶、日线按交易日（夜盘归次日）、周月线按覆盖范围");

const tlN = C.timelineData([
  row("2026-12-03", "21:01", 1, 2, 0, 1, 1, 1), row("2026-12-03", "21:02", 1, 2, 0, 1, 1, 1), row("2026-12-03", "21:03", 1, 2, 0, 1, 1, 1),
  row("2026-12-04", "09:30", 1, 2, 0, 1, 1, 1),
], "MA", 23 * 60);
assert.strictEqual(C.timelineSlot(tlN, C.parseBarTime("2026-12-03 21:03:20")), 2);    // 21:01 是 0，21:03 是 2；秒不进位
assert.strictEqual(C.timelineSlot(tlN, bj("2026-12-04", "09:30")), 149);              // 日盘 09:01 是第 120 个槽
assert.strictEqual(C.timelineSlot(tlN, bj("2026-12-04", "10:20")), -1);              // 小节休息不在时间轴上
assert.strictEqual(C.timelineSlot(tlN, bj("2026-12-04", "21:03")), -1);              // 不是图上这个交易日的不画
assert.strictEqual(C.timelineSlot(null, Date.now()), -1);
ok("下单落在分时图的哪个槽位：只画图上这个交易日的，休市的钟点不算");

// 牌子叠在一起时挪开：先往下、再往上；传了上下边界就不挪出图
let mk = C.layoutMarks([{ x: 10, y: 10 }, { x: 10, y: 10 }, { x: 10, y: 10 }], 8, 192);
assert.deepStrictEqual(mk.map(m => m.y), [10, 31, 52]);                               // 往上会出界（-11）→ 继续往下
mk = C.layoutMarks([{ x: 10, y: 10 }, { x: 10, y: 10 }, { x: 10, y: 10 }]);
assert.deepStrictEqual(mk.map(m => m.y), [10, 31, -11]);                              // 没有边界时先下后上
mk = C.layoutMarks([{ x: 200, y: 100 }, { x: 12, y: 12 }, { x: 10, y: 10 }, { x: 10, y: 10 }, { x: 10, y: 10 }], 8, 192);
assert.deepStrictEqual(mk.map(m => [m.x, m.y]), [[10, 10], [10, 31], [10, 52], [12, 75], [200, 100]]);   // 按 x 再按 y 排；离得远的不动
assert.deepStrictEqual(C.layoutMarks([]), []);
assert.deepStrictEqual(C.layoutMarks(null), []);
ok("下单标记的摆位：叠在一起时上下躲开，有边界就不出界");

console.log("\n走势图数据整理全部通过（" + n + " 组）");
