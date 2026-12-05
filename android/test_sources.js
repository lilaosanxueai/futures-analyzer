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

  console.log("\n行情源纯函数全部通过（" + n + " 组）");
})().catch(e => { console.error(e); process.exit(1); });
