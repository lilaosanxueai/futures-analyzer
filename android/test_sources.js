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
  // 盘面状态（缓存多久过期、快照多久重算看它）：live = 在交易；closing = 某一节刚收市不满 5 分钟；null = 休市。
  // 「大盘有没有开盘」那个标志（isTradingTime）没有了：螺纹 23:00 收市之后，不该因为原油还在交易就跟着白算
  assert.strictEqual(S.isTradingTime, undefined);
  const state = (p, day, hm) => S.sessionState(p, NC, at(day, hm));
  for (const [hm, want] of [["08:56", null], ["10:14", "live"], ["10:15", "closing"], ["10:19", "closing"], ["10:20", null], ["10:30", "live"],
                            ["11:29", "live"], ["11:30", "closing"], ["11:35", null], ["13:30", "live"], ["14:59", "live"], ["15:00", "closing"], ["15:05", null],
                            ["20:55", null], ["21:00", "live"], ["22:59", "live"], ["23:00", "closing"], ["23:04", "closing"], ["23:05", null], ["23:30", null]])
    assert.strictEqual(state("RB", 4, hm), want, "螺纹周五 " + hm);
  assert.strictEqual(state("RB", 4, "23:04:59"), "closing");                      // 按分钟算：到 23:04:59 都算刚收市
  // 原油周五夜盘到周六 02:30：螺纹早就休市了它还在交易
  assert.strictEqual(state("RB", 5, "00:30"), null);
  for (const [hm, want] of [["00:30", "live"], ["02:29", "live"], ["02:30", "closing"], ["02:34", "closing"], ["02:35", null]])
    assert.strictEqual(state("SC", 5, hm), want, "原油周六 " + hm);
  // 没有夜盘的品种：15:05 之后到第二天开盘前一直是休市；周末也是
  assert.strictEqual(state("LC", 4, "15:00"), "closing");
  assert.strictEqual(state("LC", 4, "15:05"), null);
  assert.strictEqual(state("LC", 4, "21:30"), null);
  assert.strictEqual(state("RB", 6, "10:00"), null);
  // 金融期货：股指小节不休息；国债 15:15 收
  assert.strictEqual(state("IF", 4, "10:20"), "live");
  assert.strictEqual(state("IF", 4, "13:10"), "live");
  assert.strictEqual(state("T", 4, "15:14"), "live");
  assert.strictEqual(state("T", 4, "15:15"), "closing");
  assert.ok(["live", "closing", null].includes(S.sessionState("RB", NC)));       // 不传时间 = 现在
  // 测试桩：把导出表上的 domesticSessionActive 换成恒真 / 恒假，sessionState 跟着变（内置浏览器里休市日模拟「交易中」靠的就是这个）
  const savedActive = S.domesticSessionActive;
  try {
    S.domesticSessionActive = () => true;
    assert.strictEqual(S.sessionState("RB", NC, at(6, "10:00")), "live");
    S.domesticSessionActive = () => false;
    assert.strictEqual(S.sessionState("RB", NC, at(4, "22:59")), null);
  } finally { S.domesticSessionActive = savedActive; }
  assert.strictEqual(state("RB", 4, "22:59"), "live");
  ok("盘面状态按品种：交易中 / 刚收市 5 分钟 / 休市；换掉 domesticSessionActive 它也跟着变");

  // ---- 缓存节奏（cacheStale / retryWait）：保质期按盘面状态分，休市的品种另有「收市之前做的要重做」这一条
  const MIN = 60000, stale = (kind, st, age, last, nowMs) => S.cacheStale(kind, st, nowMs - age, last, nowMs);
  // 在交易：日线 10 分钟、分钟线 45 秒、正在看的快照 60 秒、后台补算 2 分钟
  assert.deepStrictEqual([["daily", 9 * MIN, false], ["daily", 10 * MIN, true], ["minute", 44000, false], ["minute", 45000, true], ["snap", 59000, false], ["snap", 60000, true],
                          ["snapBg", 119000, false], ["snapBg", 120000, true]].map(([k, age]) => stale(k, "live", age, null, 1e12)),
                         [false, true, false, true, false, true, false, true]);
  // 刚收市：日线勤一点（2 分钟，最后一根的收盘价、结算价这时候才齐），其余和交易中一样
  assert.deepStrictEqual([["daily", 119000, false], ["daily", 120000, true], ["minute", 44000, false], ["minute", 45000, true], ["snap", 59000, false], ["snap", 60000, true],
                          ["snapBg", 119000, false], ["snapBg", 120000, true]].map(([k, age]) => stale(k, "closing", age, null, 1e12)),
                         [false, true, false, true, false, true, false, true]);
  // 休市：日线 6 小时、分钟线 10 分钟、快照和后台补算都是半小时
  assert.deepStrictEqual([["daily", 6 * 3600000 - 1000, false], ["daily", 6 * 3600000, true], ["minute", 599000, false], ["minute", 600000, true], ["snap", 1799000, false], ["snap", 1800000, true],
                          ["snapBg", 1799000, false], ["snapBg", 1800000, true]].map(([k, age]) => stale(k, null, age, null, 1e12)),
                         [false, true, false, true, false, true, false, true]);
  for (const k of ["daily", "minute", "snap", "snapBg"]) for (const st of ["live", "closing", null]) {
    assert.strictEqual(S.cacheStale(k, st, undefined, null, 1e12), true);       // 还没有缓存：该做
    assert.strictEqual(S.cacheStale(k, st, null, null, 1e12), true);
  }
  // 螺纹周五 23:00 收市，23:05（刚收市那 5 分钟过完）：收市之前（22:59:30）做的缓存就算保质期还长，也要重做一次；收市之后做的不用。
  // 这里故意挑一个各样保质期都没到的时间（离收市 5 分钟：分钟线 10 分钟、快照半小时、日线 6 小时），过的只能是被这第二条规矩判出来的
  const closed = at(4, "23:05"), lastTrade = at(4, "23:00");
  for (const k of ["daily", "minute", "snap", "snapBg"]) {
    assert.strictEqual(S.cacheStale(k, null, at(4, "22:59:30"), lastTrade, closed), true, k + "：收市之前做的要重做");
    assert.strictEqual(S.cacheStale(k, null, at(4, "23:01"), lastTrade, closed), false, k + "：收市之后做的不用");
    assert.strictEqual(S.cacheStale(k, null, at(4, "22:59:30"), null, closed), false, k + "：不知道最后一笔成交的时刻，就只看保质期");
    assert.strictEqual(S.cacheStale(k, null, at(4, "22:59:30"), undefined, closed), false);
    assert.strictEqual(S.cacheStale(k, null, at(4, "22:59:30"), at(4, "23:50"), closed), false, k + "：「最后一笔成交」比现在还晚（怪数据），不按它判");
  }
  // 盘面在动时不按「最后一笔成交」判：行情时间一直在往前走，按它判就成了每次都重拉
  const live = at(4, "22:30");
  assert.strictEqual(S.cacheStale("daily", "live", live - 60000, live - 2000, live), false);
  assert.strictEqual(S.cacheStale("minute", "live", live - 60000, live - 2000, live), true);     // 这一个是过了 45 秒的保质期
  assert.strictEqual(S.cacheStale("daily", "closing", at(4, "23:00:20"), at(4, "23:00:30"), at(4, "23:01")), false);   // 刚收市那 5 分钟里同理
  // 今天的日线 bar 还没出来（dayBarDue）：螺纹周五 15:10 休市，行情说最后一笔 15:00:00，日线最后一根还是昨天（新浪当天这一根收盘之后才放）。
  // 这时候日线一分钟前刚拉过也要重拉；快照 10 分钟重算一次；分钟线不受影响
  const hqAt = (time, date) => ({ date: date || "2026-12-04", time: time }), dOld = [{ date: "2026-12-03" }], dNew = [{ date: "2026-12-04" }];
  assert.deepStrictEqual([S.dayBarDue("RB", null, hqAt("15:00:00"), dOld), S.dayBarDue("RB", "closing", hqAt("15:00:00"), dOld),
                          S.dayBarDue("RB", null, hqAt("14:59:59"), dOld), S.dayBarDue("RB", null, hqAt("13:30:00"), dOld),
                          S.dayBarDue("T", null, hqAt("15:15:00"), dOld), S.dayBarDue("RB", null, hqAt("23:00:00"), dOld)],
                         [true, true, true, true, true, true]);                                      // 最后一笔 23:00、今天的 bar 还没出，同理
  assert.deepStrictEqual([S.dayBarDue("RB", null, hqAt("15:00:00"), dNew), S.dayBarDue("RB", "live", hqAt("15:00:00"), dOld),
                          S.dayBarDue("RB", null, hqAt("11:30:00"), dOld), S.dayBarDue("RB", null, hqAt("10:15:00"), dOld),
                          S.dayBarDue("T", null, hqAt("12:59:00"), dOld), S.dayBarDue("SC", null, hqAt("02:30:00", "2026-12-05"), dNew),
                          S.dayBarDue("RB", null, hqAt("10:20:00"), dOld), S.dayBarDue("RB", null, hqAt("23:00:00"), dNew),
                          S.dayBarDue("RB", null, null, dOld), S.dayBarDue("RB", null, hqAt("15:00:00"), [])],
                         [false, false, false, false, false, false, false, false, false, false]);
  // 上面依次是：今天的 bar 出来了；在交易时不按它判（盘中日线最后一根永远是昨天）；午间休市（日盘没完）；小节休息；国债 13:00 才开最后一节；
  // 周六凌晨收盘的原油（行情日期是周六，日线里有周五就该满足）；上午成交的冷门品种；周末（行情日期是周五，日线里有周五）；没有行情；没有日线
  const t15 = at(4, "15:10"), lastDay = at(4, "15:00");
  assert.strictEqual(S.cacheStale("daily", null, t15 - MIN, lastDay, t15, true), true);                          // 日线：一分钟前刚拉过也重拉
  assert.deepStrictEqual([9 * MIN, 10 * MIN].map(age => S.cacheStale("snapBg", null, t15 - age, lastDay, t15, true)), [false, true]);
  assert.strictEqual(S.cacheStale("snap", null, t15 - 9 * MIN, lastDay, t15, true), false);
  assert.strictEqual(S.cacheStale("minute", null, t15 - 9 * MIN, lastDay, t15, true), false);                   // 分钟线不受影响
  assert.strictEqual(S.cacheStale("daily", "live", t15 - MIN, null, t15, true), false);                        // 在交易时不受影响
  assert.strictEqual(S.cacheStale("daily", null, at(4, "15:05"), lastDay, t15, false), false);                    // bar 已经有了、又是收盘之后做的：只看保质期
  assert.strictEqual(S.cacheStale("snapBg", "closing", at(4, "15:03") - 100000, lastDay, at(4, "15:03"), true), false);   // 刚收市那 5 分钟里照旧 2 分钟一次
  assert.strictEqual(S.cacheStale("snapBg", "closing", at(4, "15:03") - 121000, lastDay, at(4, "15:03"), true), true);
  // 算失败之后多久再试
  assert.deepStrictEqual([S.retryWait("live", true), S.retryWait("live", false), S.retryWait("closing", true), S.retryWait("closing", false), S.retryWait(null, true), S.retryWait(null, false)],
    [60000, 10000, 60000, 10000, 300000, 30000]);
  ok("缓存节奏：保质期按品种的盘面状态分；休市的品种收市之前做的缓存要重做一次；今天的日线 bar 没出来时日线重拉、快照 10 分钟重算");

  // ---- 到点没开盘（sessionStartMs / sessionNotOpen）：时段表按星期算、不认节假日，靠「核心品种有没有这一节的新成交」来认
  const startOf = (p, day, hm) => S.sessionStartMs(p, NC, at(day, hm));
  assert.deepStrictEqual([startOf("RB", 4, "09:00"), startOf("RB", 4, "10:00"), startOf("RB", 5, "10:00"), startOf("RB", 4, "10:20"), startOf("RB", 4, "13:45"),
                          startOf("RB", 4, "22:00"), startOf("SC", 5, "00:30"), startOf("SC", 5, "02:29"), startOf("SC", 5, "02:30"),
                          startOf("T", 4, "14:00"), startOf("IF", 4, "10:00"), startOf("LC", 4, "21:30")],
                         [at(4, "09:00"), at(4, "09:00"), null, null, at(4, "13:30"), at(4, "21:00"), at(4, "21:00"), at(4, "21:00"), null, at(4, "13:00"), at(4, "09:30"), null]);
  const ANCH = ["RB0", "MA0", "SC0"], hq = (date, time) => ({ date: date, time: time });
  const frozen = { RB0: hq("2026-12-04", "15:00:00"), MA0: hq("2026-12-04", "15:00:00"), SC0: hq("2026-12-05", "02:30:00") };   // 周五收盘之后行情就停在这儿
  const notOpen = (quotes, day, hm, age) => S.sessionNotOpen(ANCH, NC, quotes, age === undefined ? at(day, hm) : at(day, hm) - age, at(day, hm));
  // 周一 10:00 该在交易：行情时间还在走就没事；都停在上周五 → 没开盘，返回这一节的开盘时刻 09:00
  const moving = { RB0: hq("2026-12-07", "09:59:00"), MA0: hq("2026-12-07", "09:59:30"), SC0: hq("2026-12-07", "09:59:00") };
  assert.strictEqual(notOpen(moving, 7, "10:00"), null);
  assert.strictEqual(notOpen(frozen, 7, "10:00"), at(7, "09:00"));
  // 刚开盘 5 分钟内不下结论（行情慢半拍）；有一个品种已经有新成交就不算
  assert.strictEqual(notOpen(frozen, 7, "09:04"), null);
  assert.strictEqual(notOpen(frozen, 7, "09:05"), at(7, "09:00"));
  assert.strictEqual(notOpen(Object.assign({}, frozen, { MA0: hq("2026-12-07", "09:30:00") }), 7, "10:00"), null);
  // 行情不是 90 秒内拿到的（断网、刚回到前台）不下结论；行情里缺了一个在交易的品种也不下
  assert.strictEqual(notOpen(frozen, 7, "10:00", 91000), null);
  assert.strictEqual(notOpen(frozen, 7, "10:00", 90000), at(7, "09:00"));
  const noMA = Object.assign({}, frozen);
  delete noMA.MA0;
  assert.strictEqual(notOpen(noMA, 7, "10:00"), null);
  // 不在交易时段里（午间休市、周六）没有结论；节前那天晚上没有夜盘：21:05 之后认出来，开盘时刻是当天 21:00
  assert.strictEqual(notOpen(frozen, 7, "12:00"), null);
  assert.strictEqual(notOpen(frozen, 5, "10:00"), null);
  const eveFrozen = { RB0: hq("2026-12-07", "15:00:00"), MA0: hq("2026-12-07", "15:00:00"), SC0: hq("2026-12-07", "15:00:00") };
  assert.strictEqual(notOpen(eveFrozen, 7, "21:04"), null);
  assert.strictEqual(notOpen(eveFrozen, 7, "21:06"), at(7, "21:00"));
  // 跨零点：周六 01:10 螺纹、甲醇收了，原油还在交易——原油的行情在走就没事；原油也停着，就是这一晚没开盘，开盘时刻是周五 21:00
  const nightLive = { RB0: hq("2026-12-04", "23:00:00"), MA0: hq("2026-12-04", "23:00:00"), SC0: hq("2026-12-05", "01:09:00") };
  assert.strictEqual(notOpen(nightLive, 5, "01:10"), null);
  const nightFrozen = { RB0: hq("2026-12-04", "15:00:00"), MA0: hq("2026-12-04", "15:00:00"), SC0: hq("2026-12-04", "15:00:00") };
  assert.strictEqual(notOpen(nightFrozen, 5, "01:10"), at(4, "21:00"));
  // 开盘前半分钟的那一笔也算开盘后的（行情时间只精确到分钟）
  assert.strictEqual(notOpen({ RB0: hq("2026-12-04", "20:59:30"), MA0: hq("2026-12-04", "20:59:30"), SC0: hq("2026-12-04", "20:59:30") }, 4, "21:06"), null);
  assert.strictEqual(S.sessionNotOpen([], NC, frozen, 1, 1), null);                        // 没有核心品种：不下结论
  assert.strictEqual(S.sessionNotOpen(ANCH, NC, frozen, undefined, at(7, "10:00")), null); // 从没拿到过行情：不下结论
  // 上一次的结论和这一批行情怎么合成（notOpenNow）：断网时沿用同一节的结论；行情恢复、里面有新成交了就作废
  // （2026-12-07 内置浏览器里抓到过一次没作废：拨钟两分钟不拉行情，顶栏又变回「没见新成交」）
  const now2 = (prev, quotes, day, hm, age) => S.notOpenNow(prev, ANCH, NC, quotes, age === undefined ? at(day, hm) : at(day, hm) - age, at(day, hm));
  const s9 = at(7, "09:00");
  assert.strictEqual(now2(null, frozen, 7, "10:00"), s9);                     // 下了结论
  assert.strictEqual(now2(s9, frozen, 7, "10:05", 300000), s9);              // 5 分钟没拿到行情：同一节，沿用
  assert.strictEqual(now2(s9, moving, 7, "10:06"), null);                    // 行情回来了、有新成交：作废
  assert.strictEqual(now2(null, moving, 7, "10:08", 120000), null);          // 作废之后再断网，也不会冒出来
  assert.strictEqual(now2(s9, frozen, 7, "13:36", 300000), null);            // 换了另一节（13:30 那一节）就不沿用：等下一批行情再下结论
  assert.strictEqual(now2(s9, frozen, 7, "09:03"), null);                    // 刚开盘那 5 分钟：行情是新拿的，不下结论
  ok("到点没开盘：开盘 5 分钟后核心品种还没有这一节的新成交就按休市算；刚开盘、行情不新、缺行情、不在交易时段里都不下结论；断网沿用、行情回来就作废");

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

  // ---- 顶栏的时段提示（和电脑版 _market_session 同一套钟点，和 test_market_session_banner 对应）
  //      以前一到 23 点就写「隔夜休市」、过了 01 点写「凌晨休市」、周五 23 点以后写「周末休市」——那几个小时里金属、黄金、白银、原油还在走
  //      （2026-12-08 周二 01:31 原油实盘走得好好的，顶栏写着「凌晨休市」）
  const BANNER = [
    ["2026-12-07 21:30:00", "night", "夜盘交易中", "日盘 09:00", 41400],
    ["2026-12-07 23:30:00", "night", "夜盘跨零点", "夜盘收盘 01:00", 5400],     // 周一 23 点半：金属、黄金白银原油还在走
    ["2026-12-08 00:30:00", "night", "夜盘跨零点", "夜盘收盘 01:00", 1800],
    ["2026-12-08 01:31:00", "night", "夜盘后半段", "夜盘收盘 02:30", 3540],     // 黄金、白银、原油到 02:30
    ["2026-12-08 02:29:00", "night", "夜盘后半段", "夜盘收盘 02:30", 60],
    ["2026-12-08 02:30:00", "closed", "凌晨休市", "日盘 09:00", 23400],
    ["2026-12-07 02:30:00", "closed", "隔夜休市", "日盘 09:00", 23400],         // 周一凌晨没有夜盘
    ["2026-12-11 22:00:00", "night", "夜盘交易中", "周一日盘 09:00", 212400],   // 周五夜里：下一节是下周一的日盘
    ["2026-12-11 23:30:00", "night", "夜盘跨零点", "夜盘收盘 01:00", 5400],
    ["2026-12-12 00:30:00", "night", "夜盘跨零点", "夜盘收盘 01:00", 1800],     // 周六凌晨：周五夜盘归下周一的交易日，照走
    ["2026-12-12 01:31:00", "night", "夜盘后半段", "夜盘收盘 02:30", 3540],
    ["2026-12-12 02:30:00", "closed", "周末休市", "周一日盘 09:00", 196200],
    ["2026-12-12 10:00:00", "closed", "周末休市", "周一日盘 09:00", 169200],
    ["2026-12-13 10:00:00", "closed", "周末休市", "周一日盘 09:00", 82800],
    ["2026-12-08 09:30:00", "day", "日盘交易中", "小节休息 10:15", 2700],
    ["2026-12-08 10:20:00", "break", "小节休息", "日盘 10:30", 600],
    ["2026-12-08 12:00:00", "break", "午间休市", "日盘 13:30", 5400],
    ["2026-12-08 16:00:00", "closed", "已收盘", "夜盘 21:00", 18000],
  ];
  BANNER.forEach(([t, state, label, nextLabel, left]) => {
    const s = S.marketSession(S.barLabelMs(t));
    assert.deepStrictEqual([s.state, s.label, s.nextLabel, s.countdown_s], [state, label, nextLabel, left], t + " → " + JSON.stringify(s));
  });
  ok("顶栏的时段提示：23 点以后是「夜盘跨零点」（到 01:00）、01:00–02:30 是「夜盘后半段」（到 02:30），周五夜盘归下周一、周六凌晨照走；日盘和周末不变");

  // ---- 认主力合约：连续合约的行情是它背后那个月份合约的原样照抄（成交量、持仓量一模一样）。三个数的比例取自 2026-12-12 凌晨的真实行情
  //      （和 test_sessions.py 的 test_dominant_contract_tracks_continuous 是同一段行情）
  {
    const hq = (code, vol, oi) => `var hq_str_nf_${code}="PTA${code.slice(2)},225959,5776.000,5792.000,5690.000,0.000,5710.000,5712.000,5714.000,0.000,5964.000,44,3,${oi},${vol},郑,PTA,2026-12-11,1";\n`;
    const months = S.candidateMonths(S.barLabelMs("2026-12-13 10:00:00"));
    assert.deepStrictEqual([months.length, months.slice(0, 3).join(","), months.slice(-2).join(",")], [13, "2612,2701,2702", "2711,2712"]);   // 从现在这个月起，往后 12 个月
    assert.strictEqual(S.candidateMonths(S.barLabelMs("2026-11-30 23:59:00")).slice(0, 2).join(","), "2611,2612");
    const q = S.parseHq(hq("TA2701", 282889, 632959) + hq("TA2702", 80971, 216508) + hq("TA2703", 220255, 733731) + hq("TA0", 220255, 733731));
    assert.strictEqual(S.pickDominant(q, "TA0", months), "TA2703");                 // 成交量最大的是 2701，连续合约跟的是 2703
    assert.strictEqual(S.pickDominant(q, "M0", months), null);                      // 没有这个品种的行情
    assert.strictEqual(S.pickDominant(q, "TA0", ["2612", "2701"]), null);           // 候选里没有对得上的：不猜
    const q2 = S.parseHq(hq("TA2701", 282889, 632959) + hq("TA2703", 220255, 733731) + hq("TA0", 282889, 632959));
    assert.strictEqual(S.pickDominant(q2, "TA0", months), "TA2701");                // 连续合约还在 2701 上：照它自己走的算
    assert.strictEqual(S.pickDominant(S.parseHq(hq("TA2703", 220255, 733731) + hq("TA0", 0, 0)), "TA0", months), null);   // 死品种（持仓 0）
  }
  ok("认主力合约：连续合约的行情和哪个月份合约的成交量、持仓量一模一样，它背后就是哪个；对不上的不猜");

  // ---- 全品种合计：取哪些月份的日线、此刻的持仓怎么加、日线怎么加（数字取自 2026-12-15 低硫燃料油的真实行情）
  {
    const tm = S.totalMonths(S.barLabelMs("2026-12-15 19:00:00"));
    assert.deepStrictEqual([tm.length, tm.slice(0, 5).join(","), tm.slice(-2).join(",")], [17, "2608,2609,2610,2611,2612", "2711,2712"]);   // 当月往前 4 个月、往后 12 个月
    assert.strictEqual(S.totalMonths(S.barLabelMs("2027-01-05 09:00:00")).slice(0, 2).join(","), "2609,2610");   // 跨年了照样往前数
    assert.strictEqual(S.totalMonths(S.barLabelMs("2027-02-26 21:01:00")).slice(-1)[0], "2802");

    // 此刻的合计：行情日期比日线最后一根早的合约不算——低硫燃料油 2612 的日线停在 11-30、停止交易了，行情里还挂着 3,015 手
    const hq = (code, vol, oi, date) => `var hq_str_nf_${code}="低硫燃料油${code.slice(2)},103000,3000.000,3010.000,2990.000,0.000,3001.000,3002.000,3003.000,0.000,2995.000,5,7,${oi},${vol},上海国际能源,低硫燃料油,${date},1";\n`;
    const months = ["2612", "2701", "2702", "2703"];
    const q = S.parseHq(hq("LU2612", 29, 3015, "2026-11-30") + hq("LU2701", 4000, 4496, "2026-12-15") + hq("LU2702", 50000, 51747, "2026-12-15")
      + hq("LU2703", 30000, 31064, "2026-12-15") + hq("LU0", 50000, 51747, "2026-12-15"));
    assert.deepStrictEqual([S.sumMonths(q, "LU", months, "2026-12-14"), S.sumMonths(q, "LU", months, "2026-12-15")],
      [{ position: 87307, volume: 84000, share: 31064 / 51747, second: "LU2703" }, { position: 87307, volume: 84000, share: 31064 / 51747, second: "LU2703" }]);   // 连续合约自己（LU0）不在月份里，不会重复加；次主力是 2703
    assert.deepStrictEqual(S.sumMonths(q, "LU", months, ""), { position: 90322, volume: 84029, share: 31064 / 51747, second: "LU2703" });   // 不给日期：全加
    const one = S.sumMonths(S.parseHq(hq("LU2702", 50000, 51747, "2026-12-15")), "LU", months, "");
    assert.deepStrictEqual([one.share, one.second], [null, null]);    // 只有一个有持仓的合约：没有次主力
    assert.strictEqual(S.sumMonths(S.parseHq(hq("LU2702", 50000, 51747, "2026-12-15") + hq("LU2703", 51747, 31064, "2026-12-15")), "LU", months, "").second, "LU2703");   // 持仓一样多：代码大的算次主力，和电脑版一个样
    assert.deepStrictEqual([S.sumMonths(q, "LU", ["2612", "2704"], "2026-12-14"), S.sumMonths({}, "LU", months, ""), S.sumMonths(null, "LU", months, "")], [null, null, null]);

    // 日线怎么加：每个交易日一行；哪个合约哪天没有线（没成交）就当它没成交——持仓沿用上一根的、成交是 0；上市之前、停止交易之后不算
    const d = (date, hold, volume) => ({ date, hold, volume });
    const p = (mo, list) => ({ mo: mo, rows: list });
    const a = [d("2026-12-11", 100, 10), d("2026-12-14", 110, 11)], b = [d("2026-12-14", 200, 0), d("2026-12-15", 210, 5)];
    const base = [d("2026-12-11", 100, 10), d("2026-12-14", 310, 11), d("2026-12-15", 210, 5)];
    // a 在 12-15 没有线：行情日期比 ref 早（停了）→ 不加；还在交易 → 持仓沿用 110、成交 0
    assert.deepStrictEqual(S.totalRows([p("2701", a), p("2702", b)], { LU2701: { date: "2026-12-14", position: 110 }, LU2702: { date: "2026-12-15", position: 210 } }, "LU", "2026-12-15"), base);
    assert.deepStrictEqual(S.totalRows([p("2701", a), p("2702", b)], { LU2701: { date: "2026-12-15", position: 110 }, LU2702: { date: "2026-12-15", position: 210 } }, "LU", "2026-12-15"),
      [d("2026-12-11", 100, 10), d("2026-12-14", 310, 11), d("2026-12-15", 320, 5)]);
    // 没给行情：都当停了；持仓已经是 0 的也当停了（沿用旧的持仓就错了）
    assert.deepStrictEqual([S.totalRows([p("2701", a), p("2702", b)], null, "LU", "2026-12-15"),
      S.totalRows([p("2701", a), p("2702", b)], { LU2701: { date: "2026-12-15", position: 0 }, LU2702: { date: "2026-12-15", position: 210 } }, "LU", "2026-12-15")], [base, base]);
    // 中间缺的一天也补上：12-14 没成交，沿用 100、成交 0
    assert.deepStrictEqual(S.totalRows([p("2701", [d("2026-12-11", 100, 10), d("2026-12-15", 120, 4)]), p("2702", b)], null, "LU", "2026-12-15"),
      [d("2026-12-11", 100, 10), d("2026-12-14", 300, 0), d("2026-12-15", 330, 9)]);
    assert.deepStrictEqual(S.totalRows([p("2701", a), p("2702", b)], null, "LU", "2026-12-14"), [d("2026-12-11", 100, 10), d("2026-12-14", 310, 11)]);   // 比 ref 晚的线不算
    assert.deepStrictEqual([S.totalRows([p("2701", a), null, undefined], null, "LU", "").length, S.totalRows([], null, "LU", ""), S.totalRows(null, null, "LU", "")], [2, [], []]);
    const long = Array.from({ length: 80 }, (_, i) => p(String(i), [d("2026-" + (1000 + i), 1, 1)]));
    assert.deepStrictEqual([S.totalRows(long, null, "LU", "").length, S.totalRows(long, null, "LU", "")[0].date, S.totalRows(long, null, "LU", "")[69].date], [70, "2026-1010", "2026-1079"]);   // 只留最后 70 个交易日
  }
  ok("全品种合计：取当月往前 4 个月到往后 12 个月的合约；此刻的持仓按行情加、停止交易的合约不算；日线按交易日加、只留最后 70 根，哪天没成交持仓沿用上一根");

  // ---- 日线「今天这一根」出来时的摇摆：见过的一根不再丢；全品种合计的最后一根加全了才要（数字取自 2026-12-16 收盘后每分钟看一次的真实记录：甲醇 16:06 ~ 16:56 翻了 20 多次）
  {
    const d = (date, close, hold) => ({ date, close, hold });
    const full = [d("2026-12-11", 2990, 960000), d("2026-12-14", 2988, 953000), d("2026-12-15", 3003, 953776), d("2026-12-16", 3056, 1038776)];
    const old = full.slice(0, 3), back = full.slice(0, 2);           // 上一次见到了 12-15；这一次节点又只给到 12-14
    assert.deepStrictEqual(S.mergeDaily(back, old), old);             // 接回来
    assert.deepStrictEqual(S.mergeDaily(full, old), full);            // 新的更长：原样
    assert.deepStrictEqual(S.mergeDaily(old, old), old);              // 一样长：原样
    assert.deepStrictEqual(S.mergeDaily([full[0]], full), full);      // 上次比这次多三根：都接回来
    assert.deepStrictEqual([S.mergeDaily(full, null), S.mergeDaily(null, old), S.mergeDaily([], old)], [full, null, []]);   // 没有旧的、新的没有

    const REF = "2026-12-16", PREV = "2026-12-15";
    const rows = dates => dates.map(x => d(x, 1, 10));
    const quotes = { LU2701: { date: "2026-12-16", position: 10 }, LU2612: { date: "2026-12-14", position: 5 } };
    const parts = [
      { mo: "2612", rows: rows(["2026-12-11", "2026-12-14"]) },                 // 停了好几天了：前一天没有线，不算它
      { mo: "2701", rows: rows(["2026-12-11", "2026-12-15", "2026-12-16"]) },   // 齐了
      { mo: "2702", rows: null },                                              // 没上市
      { mo: "2704", rows: [] },                                                // 刚上市、一根都还没有
      { mo: "2703", rows: rows(["2026-12-11", "2026-12-15"]) },                 // 行情那批里没有它：没法判，不算它
    ];
    assert.strictEqual(S.totalsIncomplete(parts, "LU", REF, PREV, quotes), null);
    const lag = [{ mo: "2701", rows: rows(["2026-12-11", "2026-12-15", "2026-12-16"]) }, { mo: "2702", rows: rows(["2026-12-11", "2026-12-15"]) }];
    assert.strictEqual(S.totalsIncomplete(lag, "LU", REF, PREV, Object.assign({}, quotes, { LU2702: { date: "2026-12-16", position: 50 } })), "LU2702");              // 还在交易、日线还没有今天这一根
    assert.strictEqual(S.totalsIncomplete(lag, "LU", REF, PREV, Object.assign({}, quotes, { LU2702: { date: "2026-12-16 21:05:00", position: 50 } })), "LU2702");   // 夜盘里行情日期照样不比 ref 早
    assert.strictEqual(S.totalsIncomplete(lag, "LU", REF, PREV, Object.assign({}, quotes, { LU2702: { date: "2026-12-15", position: 50 } })), null);                  // 行情日期比 ref 早：停止交易了，不算它
    assert.strictEqual(S.totalsIncomplete(lag, "LU", REF, PREV, Object.assign({}, quotes, { LU2702: { date: REF, position: 0.11 } })), "LU2702");                  // 缺着的合约占全品种持仓 1% 以上（0.11 / 10.11）：照旧算它没凑齐
    assert.strictEqual(S.totalsIncomplete(lag, "LU", REF, PREV, Object.assign({}, quotes, { LU2702: { date: REF, position: 0.09 } })), null);                      // 差一点不到 1%：当它今天没成交（持仓沿用上一根），不作废
    assert.strictEqual(S.totalsIncomplete(lag, "LU", REF, PREV, Object.assign({}, quotes, { LU2702: { date: REF, position: 0 } })), null);                          // 已经没有持仓了：更不算
    assert.deepStrictEqual([S.totalsIncomplete(lag, "LU", REF, null, quotes), S.totalsIncomplete(lag, "LU", REF, PREV, null), S.totalsIncomplete(null, "LU", REF, PREV, quotes), S.totalsIncomplete(lag, "LU", "", PREV, quotes)],
      [null, null, null, null]);                                                                                                                                   // 没法判的时候不下结论
  }
  ok("日线摇摆：见过的一根不丢；合计的最后一根——还在交易的合约都有今天这一根才要，停了的、刚上市的、没法判的不算，持仓不到全品种 1% 的小合约也不算");

  // ---- 收盘后「今天这一根」出来了、全品种合计还没到齐：接着用上一版合计，日线（和主力合约自己的）截到它的最后一根（sources.holdDaily）
  {
    const days = [];
    for (let d = new Date(Date.UTC(2026, 11, 21)); days.length < 130; d.setUTCDate(d.getUTCDate() - 1)) {   // 130 个交易日，最后一个是周一 12-21
      const wd = d.getUTCDay();
      if (wd !== 0 && wd !== 6) days.unshift(d.toISOString().slice(0, 10));
    }
    const bar = date => ({ date, open: 1, high: 1, low: 1, close: 1, hold: 1, volume: 1 });
    const daily = days.map(bar), own = days.map(bar), REF = days[days.length - 2];        // 上一版合计的最后一根：周五 12-18
    const close = { date: "2026-12-21", time: "15:00:00" };
    const held = S.holdDaily("MA", "closed", close, daily, own, REF, "2026-12-21");
    assert.deepStrictEqual([held.daily.length, held.daily[held.daily.length - 1].date, held.own.length, held.own === held.daily], [129, "2026-12-18", 129, false]);
    assert.deepStrictEqual(S.holdDaily("MA", "closing", close, daily, own, REF, "2026-12-21").daily.length, 129);        // 刚收市那 5 分钟里也一样
    assert.strictEqual(S.holdDaily("MA", "closed", close, daily, own.slice(-20), REF, "2026-12-21").own, null);        // 主力合约自己的日线截完不到 25 根：不给
    assert.deepStrictEqual([
      S.holdDaily("MA", "live", close, daily, own, REF, "2026-12-21"),                                    // 还在交易：没有走完的「今天这一根」可藏
      S.holdDaily("MA", "live", { date: "2026-12-21", time: "21:30:00" }, daily, own, REF, "2026-12-22"),   // 夜盘开下来了：行情照成夜盘这一根接在后面，不藏
      S.holdDaily("MA", "closed", { date: "2026-12-21", time: "23:00:03" }, daily, own, REF, "2026-12-22"), // 夜盘收了、还没过半夜：日历日还是当天，可行情属于下一个交易日，要藏的不是它那一根
      S.holdDaily("MA", "closed", { date: "2026-12-22", time: "08:50:00" }, daily, own, REF, "2026-12-22"), // 隔了一夜才打开：要藏的那一根不是行情所在交易日的
      S.holdDaily("MA", "closed", close, daily.slice(1).concat([bar("2026-12-22"), bar("2026-12-23")]), own, REF, "2026-12-21"),   // 好几天没开 App：多出来好几根，得重做合计
      S.holdDaily("MA", "closed", close, daily.slice(0, -1), own, REF, "2026-12-21"),                      // 日线最后一根就是上一版合计的最后一根：没什么可藏
      S.holdDaily("MA", "closed", close, daily.slice(-60), own.slice(-60), REF, "2026-12-21"),            // 截完不够 61 根
      S.holdDaily("MA", "closed", close, daily, own, null, "2026-12-21"), S.holdDaily("MA", "closed", close, daily, own, "", "2026-12-21"),   // 没说藏到哪一天
      S.holdDaily("MA", "closed", close, daily, own, REF, null), S.holdDaily("MA", "closed", close, daily, own, REF, ""),               // 没给行情所在的交易日：不藏（别退回按日历日比）
      S.holdDaily("MA", "closed", close, null, own, REF, "2026-12-21"), S.holdDaily("MA", "closed", null, daily, own, REF, "2026-12-21"),
    ], [null, null, null, null, null, null, null, null, null, null, null, null, null]);
  }
  ok("合计没到齐时接着用上一版：日线、主力合约自己的日线截到上一版合计的最后一根；还在交易、夜盘的行情（开着、刚收）、隔夜、多出好几根、不够长、没给交易日、没给：都不藏");

  // 顶栏胶囊上的字：两小时以内倒计时，再远只说几点开；夜盘交易中不说下一个钟点
  {
    const p = (state, label, next, t) => S.sessionPill({ state: state, label: label, nextLabel: next, countdown_s: t });
    assert.deepStrictEqual([
      p("closed", "周末休市", "周一日盘 09:00", 146546),      // 周六下午：还有 40 个小时——只说周一几点开
      p("closed", "已收盘", "夜盘 21:00", 18000),             // 16:00：还有 5 小时
      p("closed", "已收盘", "夜盘 21:00", 7199),              // 两小时以内：倒计时
      p("day", "日盘交易中", "小节休息 10:15", 900),
      p("break", "午间休市", "日盘 13:30", 7200),
      p("break", "午间休市", "日盘 13:30", 3000),
      p("night", "夜盘交易中", "日盘 09:00", 42600),
      p("night", "夜盘跨零点", "夜盘收盘 01:00", 7200),
      p("closed", "隔夜休市", "日盘 09:00", 0),
      p("day", "日盘交易中", "收盘 15:00", 5385),
    ], [
      "周末休市 · 周一 09:00 开盘",
      "已收盘 · 21:00 开盘",
      "已收盘 · 1:59:59 后夜盘",
      "日盘交易中 · 15:00 后小节休息",
      "午间休市 · 13:30 开盘",
      "午间休市 · 50:00 后日盘",
      "夜盘交易中",
      "夜盘跨零点",
      "隔夜休市",
      "日盘交易中 · 1:29:45 后收盘",
    ]);
  }
  ok("顶栏胶囊：两小时以内报倒计时，再远只说几点开；夜盘交易中不说下一个钟点；倒计时到 0 只说状态");

  console.log("\n行情源纯函数全部通过（" + n + " 组）");
})().catch(e => { console.error(e); process.exit(1); });
