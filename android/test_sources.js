/*
 * 行情源的纯函数测试（Node，不需要网络）：sources.js 里的 K 线地址轮询、JSONP 解析。
 *   node android/test_sources.js
 */
"use strict";
const assert = require("assert");
const S = require("./app/src/main/assets/sources.js");

let n = 0;
const ok = name => { n++; console.log("\u2713 " + name); };
const err404 = () => { const e = new Error("行情接口返回 404：File not found."); e.status = 404; return e; };
const [NEW, OLD] = S.KLINE_URLS;

(async () => {
  // ---- 地址：斜杠的新地址排在第一，下划线的旧地址兜底（新浪 2026-12-05 把旧地址下线了）
  assert.strictEqual(S.KLINE_URLS.length, 2);
  assert.ok(NEW.endsWith("/futures/api/jsonp.php/") && OLD.endsWith("/futures_api/jsonp.php/"));
  assert.ok(S.KLINE_URLS.every(u => u.startsWith("https://stock2.finance.sina.com.cn/")));
  assert.ok(S.DAY_PATH.startsWith("var%20_V21052021_4_12=/InnerFuturesNewService.getDailyKLine?symbol="));
  assert.ok(S.MIN_PATH.startsWith("=/InnerFuturesNewService.getFewMinLine?symbol="));
  ok("K 线地址：新地址在前、旧地址兜底");

  // ---- 轮询：第一个通就只发一次
  let seen = [];
  assert.deepStrictEqual(await S.tryKline(async url => { seen.push(url); return "ok1"; }, S.DAY_PATH + "MA0", 0), { text: "ok1", idx: 0 });
  assert.deepStrictEqual(seen, [NEW + S.DAY_PATH + "MA0"]);

  // 第一个 404（旧地址下线那种）→ 换下一个，记住通了的序号
  seen = [];
  assert.deepStrictEqual(await S.tryKline(async url => { seen.push(url); if (seen.length === 1) throw err404(); return "ok2"; }, S.MIN_PATH + "MA0&type=1", 0), { text: "ok2", idx: 1 });
  assert.deepStrictEqual(seen, [NEW + S.MIN_PATH + "MA0&type=1", OLD + S.MIN_PATH + "MA0&type=1"]);

  // 上次通的是第二个：下次从它开始，通了就不去碰第一个
  seen = [];
  assert.deepStrictEqual(await S.tryKline(async url => { seen.push(url); return "ok3"; }, S.MIN_PATH + "MA0", 1), { text: "ok3", idx: 1 });
  assert.deepStrictEqual(seen, [OLD + S.MIN_PATH + "MA0"]);

  // 从第二个开始试、第二个又 404 → 绕回第一个
  seen = [];
  assert.deepStrictEqual(await S.tryKline(async url => { seen.push(url); if (seen.length === 1) throw err404(); return "ok4"; }, S.MIN_PATH + "MA0", 1), { text: "ok4", idx: 0 });
  assert.deepStrictEqual(seen, [OLD + S.MIN_PATH + "MA0", NEW + S.MIN_PATH + "MA0"]);

  // 全都不通：抛最后那个错
  await assert.rejects(S.tryKline(async () => { throw err404(); }, S.MIN_PATH + "MA0", 0), /行情接口返回 404：File not found\./);

  // 没联网、超时、外壳连不上（502）、没带状态码的错：换了地址也一样，不换、直接报
  const netErr = new Error("网络不通");
  const noStatus = new Error("接口没有返回数据");
  for (const e of [netErr, new Error("请求超时"), Object.assign(new Error("行情接口返回 502：域名解析不了，像是没联网（UnknownHostException）"), { status: 502 }), noStatus, null]) {
    let calls = 0;
    await assert.rejects(S.tryKline(async () => { calls++; throw e; }, S.MIN_PATH + "MA0", 0), x => x === e);
    assert.strictEqual(calls, 1);
  }

  // 序号不是数字 → 从头试
  seen = [];
  assert.deepStrictEqual(await S.tryKline(async url => { seen.push(url); return "ok5"; }, S.MIN_PATH + "MA0", NaN), { text: "ok5", idx: 0 });
  assert.deepStrictEqual(seen, [NEW + S.MIN_PATH + "MA0"]);
  ok("K 线地址轮询：状态码不对才换下一个、记住通了的、没联网不白等");

  // ---- 解析：K 线接口回的 JSONP（开头多了一句防嵌套的注释，不影响）
  const day = S.parseDaily("/*<script>location.href='//sina.com';</script>*/\nvar _V21052021_4_12=([{\"d\":\"2026-12-04\",\"o\":\"3367.000\",\"h\":\"3458.000\",\"l\":\"3342.000\",\"c\":\"3344.000\",\"v\":\"2210068\",\"p\":\"759554\",\"s\":\"3387.000\"}]);\n");
  assert.deepStrictEqual(day, [{ date: "2026-12-04", open: 3367, high: 3458, low: 3342, close: 3344, volume: 2210068, hold: 759554, settle: 3387 }]);
  const min = S.parseMinute("/*<script>location.href='//sina.com';</script>*/\n=([{\"d\":\"2026-12-04 23:00:00\",\"o\":\"3364.000\",\"h\":\"3367.000\",\"l\":\"3364.000\",\"c\":\"3366.000\",\"v\":\"3694\",\"p\":\"773968\"}]);");
  assert.deepStrictEqual(min, [{ datetime: "2026-12-04 23:00:00", open: 3364, high: 3367, low: 3364, close: 3366, volume: 3694, position: 773968 }]);
  assert.strictEqual(S.barLabelMs(min[0].datetime), Date.UTC(2026, 11, 4, 15, 0));   // 北京时间 23:00 = UTC 15:00

  // 旧地址下线后回的那一句解析不出来（不是数组）→ 上层按「日线为空」处理
  assert.strictEqual(S.parseDaily("File not found."), null);
  assert.strictEqual(S.parseMinute("File not found."), null);
  assert.strictEqual(S.parseDaily(""), null);
  ok("K 线解析：d/o/h/l/c/v/p 字段照旧；404 的正文解析不出来");

  // ---- 实时行情只认商品期货那一种排布（第二项是时间）。金融期货是另一种排布——第一项就是开盘价、没有时间位——
  //      照商品的位置读会得到「最新价 0、涨跌 -100%」，所以不给，页面上写「没有实时行情」。两行都是 2026-12-06 收盘后的真实行情
  const maLine = 'var hq_str_nf_MA0="甲醇连续,230000,3322.000,3368.000,3295.000,0.000,3366.000,3367.000,3366.000,0.000,3387.000,170,335,773958.000,883865,郑,甲醇,2026-12-04,1,,,,,,,,,3331.000,0.000,0,0.000,0,0.000,0,0.000,0,0.000,0,0.000,0,0.000,0,0.000,0,0.000,0";\n';
  const imLine = 'var hq_str_nf_IM0="6332.000,6375.000,6019.000,6026.200,290874,1795411266.400,288484.000,6026.200,0.000,6913.400,5656.600,0.000,0.000,6294.800,6285.000,264945.000,6026.000,1,0.000,0,0.000,0,0.000,0,0.000,0,0.000,0,6027.400,1,0.000,0,0.000,0,0.000,0,0.000,0,2026-12-04,15:00:00,100,1,,,,,,,,,6172.471,中证1000指数期货连续";\n';
  assert.deepStrictEqual(S.parseHq(imLine), {});
  const mq = S.parseHq(maLine).MA0;
  assert.deepStrictEqual([mq.last, mq.open, mq.high, mq.low, mq.prev_settle, mq.change, mq.change_pct, mq.volume, mq.position, mq.bid, mq.ask, mq.bid_vol, mq.ask_vol, mq.time, mq.date, mq.name, mq.exchange],
    [3366, 3322, 3368, 3295, 3387, -21, -0.62, 883865, 773958, 3366, 3367, 170, 335, "23:00:00", "2026-12-04", "甲醇", "郑"]);
  assert.deepStrictEqual(Object.keys(S.parseHq(imLine + maLine)), ["MA0"]);      // 同一次请求里有金融期货：只留下能读的那个
  assert.deepStrictEqual(S.parseHq('var hq_str_nf_XX0="";'), {});
  ok("实时行情：金融期货那种排布不硬读；商品的价、涨跌、量仓、买卖盘照旧");

  // ---- 交易时段：2026-12-06 拿 71 个品种的真实分钟线（12-02~12-05）逐个核出来的模型。
  //      日盘各节看的是「哪个钟点有线」：商品 09:01…10:15 | 10:31…11:30 | 13:31…15:00；股指 09:31–11:30、13:01–15:00；
  //      国债 T/TF/TS 09:15 开盘（新浪 09:31 才给第一根线）、15:15 收，TL 09:30 开盘。
  const data = require("./app/src/main/assets/data.json");
  const NC = data.night_close;
  const at = (day, hm) => Date.UTC(2026, 11, day, ...hm.split(":").map(Number)) - 8 * 3600000;   // 北京时间 2026-12：12-04 周五，12-05 周六，12-06 周日，12-07 周一，12-08 周二
  const act = (p, day, hm) => S.domesticSessionActive(p, NC, at(day, hm));
  // 导出的夜盘表和电脑版核过的是同一张（和 test_sessions.py 里抄的是同一份）
  const NIGHT = {
    SC: 150, AU: 150, AG: 150, CU: 60, AL: 60, ZN: 60, PB: 60, NI: 60, SN: 60, SS: 60, BC: 60, AO: 60,
    RB: 1380, HC: 1380, I: 1380, J: 1380, JM: 1380, M: 1380, Y: 1380, P: 1380, OI: 1380, RM: 1380, C: 1380, A: 1380, B: 1380, CS: 1380,
    TA: 1380, MA: 1380, EG: 1380, EB: 1380, PP: 1380, L: 1380, V: 1380, PG: 1380, FG: 1380, SA: 1380, UR: 1380, PX: 1380, PF: 1380,
    PR: 1380, SH: 1380, BU: 1380, RU: 1380, NR: 1380, LU: 1380, FU: 1380, BR: 1380, CF: 1380, SR: 1380, CY: 1380, SP: 1380,
    AP: null, CJ: null, JD: null, LH: null, PK: null, EC: null, LC: null, SI: null, UR: null, SF: null, SM: null, WR: null,
    IF: null, IH: null, IC: null, IM: null, T: null, TF: null, TS: null, TL: null,
  };
  assert.deepStrictEqual(NC, NIGHT);
  assert.strictEqual(S.nightCloseMin("LC", NC), null);                 // JSON 里的 null 就是 null，不会再掉回 23:00 的默认值
  assert.strictEqual(S.nightCloseMin("ZC", NC), 1380);                 // 表里没有的默认 23:00
  assert.strictEqual(S.nightCloseMin("RB", undefined), 1380);          // 表没导出来也照样能跑
  assert.strictEqual(S.nightCloseMin("IF", undefined), null);
  for (const d of data.directory) assert.ok(d.sym.replace(/0$/, "") in NIGHT, "目录里的 " + d.sym + " 不在夜盘表里");
  assert.ok(!data.directory.some(d => /^(IF|IH|IC|IM|T|TF|TS|TL)0$/.test(d.sym)), "目录里不该有金融期货（行情读不了）");
  assert.strictEqual(data.directory.length, 48);
  // 乘数表整张导出（原来只有核心 16 个）：碳酸锂 1 吨/手、烧碱 30 吨/手、集运指数每点 50 元、十年期国债每点 1 万
  assert.strictEqual(Object.keys(data.multiplier).length, 70);
  assert.deepStrictEqual([data.multiplier.LC, data.multiplier.SH, data.multiplier.EC, data.multiplier.T, data.multiplier.RB, data.multiplier.IF],
    [1, 30, 50, 10000, 10, 300]);
  for (const d of data.directory) assert.ok(typeof data.multiplier[d.sym.replace(/0$/, "")] === "number", "目录里的 " + d.sym + " 没有乘数");
  ok("导出的表：夜盘 70 个品种（null = 没有夜盘）、乘数 70 个，目录里的品种都在");

  const COMMODITY = [[540, 615], [630, 690], [810, 900]];
  assert.deepStrictEqual(S.daySessions("RB"), COMMODITY);
  assert.deepStrictEqual(S.daySessions("LC"), COMMODITY);               // 广期所 / 能源中心的品种也是商品三节
  assert.deepStrictEqual(S.daySessions("XX"), COMMODITY);               // 没收录的按商品期货
  for (const p of ["IF", "IH", "IC", "IM"]) assert.deepStrictEqual(S.daySessions(p), [[570, 690], [780, 900]]);
  for (const p of ["T", "TF", "TS"]) assert.deepStrictEqual(S.daySessions(p), [[555, 690], [780, 915]]);
  assert.deepStrictEqual(S.daySessions("TL"), [[570, 690], [780, 915]]);
  // 单品种在不在交易：bar 标的是结束时刻，所以判的是它中点所在的分钟
  for (const [hm, want] of [["09:00", true], ["10:14", true], ["10:15", false], ["10:30", true], ["11:29", true], ["11:30", false], ["13:30", true], ["14:59", true], ["15:00", false], ["21:00", true], ["22:59", true], ["23:00", false]])
    assert.strictEqual(act("RB", 4, hm), want, "螺纹周五 " + hm);
  assert.strictEqual(act("RB", 5, "10:00"), false);
  assert.strictEqual(act("RB", 6, "21:30"), false);                     // 周日晚上没有盘
  for (const [day, hm, want] of [[4, "00:59", true], [4, "01:00", false], [4, "09:00", true], [4, "21:00", true], [5, "00:30", true], [5, "01:00", false], [5, "09:30", false]])
    assert.strictEqual(act("CU", day, hm), want, "铜 12-" + day + " " + hm);
  assert.strictEqual(act("SC", 5, "02:29"), true);
  assert.strictEqual(act("SC", 5, "02:30"), false);
  for (const p of ["AP", "CJ", "JD", "LH", "PK", "EC", "LC", "SI", "UR", "SF", "SM", "WR"]) {
    assert.strictEqual(act(p, 4, "21:30"), false, p + " 晚上不开盘");
    assert.strictEqual(act(p, 4, "10:20"), false, p + " 小节休息");
    assert.strictEqual(act(p, 4, "09:00"), true, p + " 有日盘");
  }
  for (const [hm, want] of [["09:20", false], ["09:30", true], ["10:20", true], ["11:30", false], ["13:10", true], ["15:00", false]])
    assert.strictEqual(act("IF", 4, hm), want, "股指周五 " + hm + "（小节不休息、13:00 就开盘）");
  for (const p of ["T", "TF", "TS"]) {
    assert.strictEqual(act(p, 4, "09:14"), false);
    assert.strictEqual(act(p, 4, "09:15"), true);
    assert.strictEqual(act(p, 4, "13:10"), true);
    assert.strictEqual(act(p, 4, "15:14"), true);
    assert.strictEqual(act(p, 4, "15:15"), false);
  }
  assert.strictEqual(act("TL", 4, "09:20"), false);
  assert.strictEqual(act("TL", 4, "09:30"), true);
  assert.strictEqual(act("TL", 4, "15:10"), true);
  for (const p of ["IF", "IH", "IC", "IM", "T", "TF", "TS", "TL"]) assert.strictEqual(act(p, 4, "21:30"), false, p + " 没有夜盘");
  assert.strictEqual(act("XX", 4, "21:30"), true);
  assert.strictEqual(act("XX", 5, "00:30"), false);
  // 大盘：商品三节 ∪ 金融期货 = 09:00–11:30、13:00–15:15
  for (const [day, hm, want] of [[4, "08:50", false], [4, "09:00", true], [4, "10:20", true], [4, "13:10", true], [4, "15:10", true], [4, "15:20", false], [4, "21:00", true], [5, "02:29", true], [5, "02:30", false], [6, "21:30", false], [7, "00:30", false], [8, "00:30", true]])
    assert.strictEqual(S.isTradingTime(at(day, hm)), want, "大盘 12-" + day + " " + hm);
  ok("交易时段：日盘按品种分节、夜盘按品种分档，和 71 个品种的真实分钟线对得上");

  // ---- 剔掉不在交易时段里的 bar。铜连续 2026-12-05 周六凌晨真实的最后几根 + 新浪错标成「下周一 00:00:00」的那一根
  //      （其实是周四 23:59–24:00 的线：开 93630 收 93660 持仓 195620，正好接在 23:59 收 93620 和 00:01 开 93650 之间）
  const bar = (dt, o, h, l, c, v, p) => ({ datetime: dt, open: o, high: h, low: l, close: c, volume: v, position: p });
  const TAIL = [bar("2026-12-05 00:59:00", 94150, 94180, 94130, 94160, 7, 194476), bar("2026-12-05 01:00:00", 94160, 94210, 94150, 94210, 43, 194352),
    bar("2026-12-07 00:00:00", 93630, 93670, 93620, 93660, 31, 195620)];
  const drop = (sym, rows) => S.dropOffSession(rows, sym.replace(/0$/, ""), NC);
  const times = rows => rows.map(r => r.datetime.slice(5));
  assert.deepStrictEqual(times(drop("CU0", TAIL)), ["12-05 00:59:00", "12-05 01:00:00"]);
  for (const p of ["AL", "ZN", "PB", "NI", "SN", "SS", "BC", "AO", "AU", "AG", "SC"]) assert.strictEqual(drop(p + "0", TAIL).length, 2, p);
  // 周一开盘后它留在序列中间：一样剔掉，两头的真线都在
  assert.deepStrictEqual(times(drop("CU0", [TAIL[0], TAIL[1], TAIL[2], bar("2026-12-07 09:01:00", 94000, 94100, 93900, 94050, 300, 195000), bar("2026-12-07 09:02:00", 94050, 94120, 94000, 94100, 120, 195100)])),
    ["12-05 00:59:00", "12-05 01:00:00", "12-07 09:01:00", "12-07 09:02:00"]);
  const clean = [["09:01", 1], ["10:15", 1], ["10:31", 1], ["11:30", 1], ["13:31", 1], ["15:00", 1], ["21:01", 1], ["23:00", 1]].map(([hm]) => bar("2026-12-04 " + hm + ":00", 1, 2, 0, 1.5, 10, 100));
  assert.strictEqual(drop("RB0", clean), clean);                        // 都在时段里：原数组原样返回
  assert.deepStrictEqual(drop("RB0", []), []);
  assert.deepStrictEqual(drop("RB0", [clean[0], { datetime: "", close: 1 }, { datetime: "坏数据", close: 1 }, clean[1]]), [clean[0], clean[1]]);
  // 最后一根可能正在形成：新浪要是按开始的钟点标（09:00 / 21:00 / 10:30 / 13:30），留着（周五，前一晚最后一根是周四 23:00）
  const thuClose = bar("2026-12-03 23:00:00", 3040, 3044, 3039, 3043);
  for (const hm of ["09:00", "10:30", "13:30", "21:00"]) {
    const last = bar("2026-12-04 " + hm + ":00", 3040, 3043, 3039, 3041);
    assert.deepStrictEqual(drop("RB0", [thuClose, last]), [thuClose, last], hm);
  }
  assert.strictEqual(drop("RB0", [clean[7], bar("2026-12-05 09:00:00", 3040, 3043, 3039, 3041)]).length, 1);         // 周六 09:00 没有盘
  assert.deepStrictEqual(times(drop("RB0", [thuClose, bar("2026-12-04 09:00:00", 1, 2, 0, 1.5), bar("2026-12-04 09:01:00", 1, 2, 0, 1.5)])), ["12-03 23:00:00", "12-04 09:01:00"]);   // 夹在中间的 09:00 不是真线
  assert.strictEqual(drop("RB0", [clean[7], bar("2026-12-06 21:00:00", 1, 2, 0, 1.5)]).length, 1);                     // 周日夜里 21:00 不开盘
  assert.strictEqual(drop("CU0", [TAIL[0], TAIL[1], bar("2026-12-07 00:30:00", 93630, 93670, 93620, 93660)]).length, 2);   // 周一 00:30 不是某一节的开盘
  // 30 / 60 分钟线：跨过小节休息的也算在时段里（新浪真实的标签）
  assert.strictEqual(drop("RB0", ["10:00", "11:15", "14:15", "15:00", "10:45", "23:00"].map(hm => bar("2026-12-04 " + hm + ":00", 1, 2, 0, 1.5))).length, 6);
  assert.strictEqual(drop("T0", ["10:00", "11:30", "15:00", "15:15"].map(hm => bar("2026-12-04 " + hm + ":00", 1, 2, 0, 1.5))).length, 4);
  assert.strictEqual(drop("IF0", ["10:00", "11:30", "15:00", "15:15"].map(hm => bar("2026-12-04 " + hm + ":00", 1, 2, 0, 1.5))).length, 3);   // 股指 15:15 已经收盘
  assert.strictEqual(drop("CU0", [bar("2026-12-04 23:30:00", 1, 2, 0, 1.5), bar("2026-12-05 00:30:00", 1, 2, 0, 1.5), TAIL[1], TAIL[2]]).length, 3);
  assert.strictEqual(drop("LC0", [bar("2026-12-04 15:00:00", 1, 2, 0, 1.5), bar("2026-12-04 21:31:00", 1, 2, 0, 1.5)]).length, 1);   // 碳酸锂没有夜盘
  assert.strictEqual(drop("PR0", ["22:59", "23:00", "23:01"].map(hm => bar("2026-12-03 " + hm + ":00", 1, 2, 0, 1.5))).length, 2);    // 瓶片 12-03 晚上多出来的 23:01
  // 引擎看到的结果：那根错标线当「最新一根」是假跳水，剔掉以后恢复正常（和电脑版 psychology.intraday_flow 同一个数）。
  //      走的是 app.js 的同一条路：parseHq → analyze → 快照里的 intraday
  const E = require("./app/src/main/assets/engine.js");
  E.setData(data);
  const lead = []; for (let m = 25; m < 57; m++) lead.push(bar("2026-12-05 00:" + String(m).padStart(2, "0") + ":00", 94100 + m, 94150 + m, 94050 + m, 94110 + m, 40 + m, 193900 + m * 20));
  const rows = lead.concat(TAIL.slice(0, 2));
  const q = S.parseHq('var hq_str_nf_CU0="铜连续,010000,92290.000,94210.000,91920.000,0.000,94190.000,94220.000,94200.000,0.000,93110.000,1,12,194350.000,107803,沪,铜,2026-12-05,0,0,0,0,0,0,0,0,0,0,0,0,0,"";"', {}).CU0;
  const daily = Array.from({ length: 90 }, (_, i) => ({ date: "2026-08-" + String(1 + (i % 28)).padStart(2, "0"), open: 92000 + i * 30, high: 92600 + i * 30, low: 91500 + i * 30, close: 92200 + i * 30, volume: 150000, hold: 193000, settle: 92100 + i * 30 }));
  const good = E.analyze("CU0", "铜连续", q, daily, drop("CU0", rows.concat([TAIL[2]]))).intraday;
  const bad = E.analyze("CU0", "铜连续", q, daily, rows.concat([TAIL[2]])).intraday;
  assert.strictEqual(good.chg5m, 0.05);
  assert.ok(bad.chg5m < -0.5, "不剔的话 5 分钟「跌」" + bad.chg5m + "%");
  assert.strictEqual(bad.state, "增仓下行");                           // 周末凭空多出来的「日内状态」
  assert.strictEqual(good.state, "减仓上行");                           // 真实的那几根线：价格几乎没动、持仓在降
  ok("剔掉时段外的 bar：周末那根错标线（假跳水 / 假「增仓下行」）没了，正在形成的第一根留着");

  console.log("\n行情源纯函数全部通过（" + n + " 组）");
})().catch(e => { console.error(e); process.exit(1); });
