/*
 * 页面模板里纯函数的测试（Node，不需要网络）：views.js 是浏览器全局模块，这里给它垫一个 window。
 *   node android/test_views.js
 */
"use strict";
const assert = require("assert");
global.window = {};
require("./app/src/main/assets/views.js");
const V = global.window.SzdViews({ st: {} });   // 只取不依赖 helpers 的纯函数

let n = 0;
const ok = name => { n++; console.log("\u2713 " + name); };

// ---- 多周期动能的读法：「同向」口径与电脑版的多周期共振一致（5 / 15 / 30 全同向，且 15 分钟那一下超过 0.08%）
assert.strictEqual(V.momentumRead(0.2, 0.1, 0.3), "同向向上（电脑版：多周期共振）");
assert.strictEqual(V.momentumRead(-0.2, -0.1, -0.3), "同向向下（电脑版：多周期共振）");
assert.strictEqual(V.momentumRead(0.2, 0.08, 0.3), "都涨，但 15 分钟不到 0.08%");            // 等于 0.08% 不算（电脑版是严格大于）
assert.strictEqual(V.momentumRead(-0.2, -0.08, -0.3), "都跌，但 15 分钟不到 0.08%");
assert.strictEqual(V.momentumRead(0.2, 0.01, 0.3), "都涨，但 15 分钟不到 0.08%");
assert.strictEqual(V.momentumRead(0.2, -0.3, 0.1), "几个周期方向不一致");
assert.strictEqual(V.momentumRead(0, 0.1, 0.3), "几个周期方向不一致");                        // 走平的不算同向
assert.strictEqual(V.momentumRead(0.2, null, 0.3), "分钟线不够，算不出");
assert.strictEqual(V.momentumRead(null, null, null), "分钟线不够，算不出");
ok("多周期动能：同向 = 5 / 15 / 30 全同向且 15 分钟超过 0.08%，与电脑版一致；数据不够时如实说");

// ---- 教练的快捷问题：带品种 / 手里有单 / 都没有，各给三个
assert.deepStrictEqual(V.quickPrompts("甲醇", true), ["我手里的甲醇该不该继续拿", "帮我看看甲醇是不是又叠多了", "现在这个位置，我该怎么办"]);
assert.deepStrictEqual(V.quickPrompts("甲醇", false), ["我想追多甲醇，帮我拆一下", "甲醇能抄底吗？", "现在这个位置，我该怎么办"]);
assert.deepStrictEqual(V.quickPrompts("", true), ["我手里这些单该怎么处理", "我今天是不是该停了", "别让我再开新仓，先拦一下我"]);
assert.strictEqual(V.quickPrompts("", false).length, 3);
assert.ok(V.quickPrompts("", false).every(x => typeof x === "string" && x.length > 4));
ok("教练快捷问题：手里有单时换成怎么处理手里的单");

// ---- 止损价：持仓行里点得开、补得上；「最多亏多少元」的快捷档位按乘数和手数反推
{
  const S = require("./app/src/main/assets/sources.js"), G = require("./app/src/main/assets/guard.js"), E = require("./app/src/main/assets/engine.js");
  window.SzdChart = require("./app/src/main/assets/chart.js");
  const esc = s => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
  const now = Date.now();
  const st = { book: { open: [
      { id: "p1", sym: "MA0", dir: "long", price: 3300, stop: null, lots: 1, ts: now - 60000 },     // 没写止损
      { id: "p2", sym: "MA0", dir: "short", price: 3400, stop: 3410, lots: 2, ts: now - 60000 },    // 写了
    ], closed: [] },
    quotes: { MA0: { last: 3366, name: "甲醇" } }, data: { multiplier: { MA: 10 } }, redline: null, rules: {}, stopDay: null,
    note: "", closeId: null, editStopId: null, current: "MA0", check: { dir: "long", held: 0, stop: "", lots: 1 } };
  const V2 = global.window.SzdViews({ st, S, G, esc, cls: v => (v > 0 ? "up" : v < 0 ? "down" : "flat"), fmtPrice: v => String(v), pctTxt: () => "", num: () => "",
    yuan: E.fmtYuan, fmtWan: v => String(v), pfxOf: s => s.replace(/\d+$/, ""), dirChip: () => "", symName: sym => (st.quotes[sym] && st.quotes[sym].name) || sym, verdictOf: () => null });
  let html = V2.positionsCard();
  assert.ok(html.includes('data-act="editstop" data-id="p1"') && html.includes("没写止损") && html.includes("补一个"));
  assert.ok(html.includes('data-act="editstop" data-id="p2"') && html.includes("止损 3410") && html.includes("还差") && html.includes("44"));
  assert.ok(!html.includes('data-form="stop"'));                                             // 没在改的时候不出表单
  st.editStopId = "p1";
  html = V2.positionsCard();
  assert.ok(html.includes('data-form="stop" data-id="p1"') && html.includes('data-act="cancelstop"'));
  assert.ok(html.includes('100 元 → <span data-f="esug-p1-100">3356</span>') && html.includes('200 元 → <span data-f="esug-p1-200">3346</span>') && html.includes('300 元 → <span data-f="esug-p1-300">3336</span>'));
  assert.strictEqual(html.split('data-act="editstop"').length - 1, 1);                        // 正在改的那一笔不再画成按钮，另一笔还画着
  assert.ok(html.includes('data-act="editstop" data-id="p2"') && html.includes('<b class="nostop">没写止损</b> · 补一个'));   // 没写止损的那句在改的时候是普通文字
  st.editStopId = "p2";
  html = V2.positionsCard();
  assert.ok(html.includes('100 元 → <span data-f="esug-p2-100">3371</span>') && html.includes('300 元 → <span data-f="esug-p2-300">3381</span>'));   // 空单 2 手：现价上方 5 / 10 / 15 点
  assert.ok(html.includes("空单的止损") && html.includes("高于现价 3366"));
  // 品种页的持仓条：不跟着行情变的那次渲染里价格留空（之后原地更新），跟着变的那次填上
  let strip = V2.posStrip("MA0", false);
  assert.ok(strip.includes('data-f="esug-p2-100"></span>') && strip.includes('data-form="stop" data-id="p2"'));
  strip = V2.posStrip("MA0", true);
  assert.ok(strip.includes('data-f="esug-p2-100">3371</span>'));
  assert.deepStrictEqual(V2.stopChipFields("short", 2, "MA0", "esug-p2").map(x => [x.f, x.text]), [["esug-p2-100", "3371"], ["esug-p2-200", "3376"], ["esug-p2-300", "3381"]]);
  // 止损价被打到：红底 + 「改」
  st.quotes.MA0.last = 3415;
  st.editStopId = null;
  html = V2.positionsCard();
  assert.ok(html.includes("止损价到了（3410）") && html.includes('>改 ✎</button>'));
  // 原油：最新价正好落在整数上（559.0）。位数跟着分钟线走（一位）——以前只看最新价，558.9 / 558.8 / 558.7 全被四舍五入成 559（等于现价）
  st.quotes = { SC0: { last: 559, name: "上海原油" } };
  st.data.multiplier = { SC: 1000 };
  st.min = { SC0: { rows: [{ datetime: "2026-12-11 13:37:00", open: 559.1, high: 559.3, low: 559, close: 559.1 }, { datetime: "2026-12-11 13:38:00", open: 559.1, high: 559.2, low: 559, close: 559 }] } };
  assert.deepStrictEqual(V2.stopChipFields("long", 1, "SC0", "scug").map(x => x.text), ["558.9", "558.8", "558.7"]);
  assert.deepStrictEqual(V2.stopChipFields("short", 1, "SC0", "scug").map(x => x.text), ["559.1", "559.2", "559.3"]);
  st.quotes.SC0 = { last: 560, name: "上海原油" };                                                    // 正好是 560.0：照一位写，不写成 560
  assert.deepStrictEqual(V2.stopChipFields("long", 1, "SC0", "scug").map(x => x.text), ["559.9", "559.8", "559.7"]);
  // 没有行情 / 乘数：不给快捷档位
  st.quotes = {};
  assert.strictEqual(V2.stopChipFields("long", 1, "MA0", "csug").length, 0);
  assert.ok(!V2.positionsCard().includes("data-loss"));
  st.quotes = { MA0: { last: 3366 } };
  st.data.multiplier = {};
  assert.strictEqual(V2.stopChipFields("long", 1, "MA0", "csug").length, 0);
}
ok("止损价：持仓行里点得开、表单在那一行下面；「最多亏多少元」按乘数和手数反推，品种页里价格走原地更新");

// ---- 行情停更：品种页页头里留一个钩子（app.js 每秒只改这一条的文字），页面其余部分不受它影响
{
  const S = require("./app/src/main/assets/sources.js"), G = require("./app/src/main/assets/guard.js"), E = require("./app/src/main/assets/engine.js");
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));   // 与 app.js 里的 esc 一致
  const st = { quotes: {}, snaps: {}, snapErr: {}, min: {}, book: { open: [], closed: [] }, redline: null, data: { multiplier: {} }, watch: ["MA0"], current: "MA0",
    check: { dir: "long", held: 0, stop: "", lots: 1 }, alertForm: { side: "below", price: "", msg: "" }, alerts: [], closeId: null, editStopId: null, stale: null };
  const V3 = global.window.SzdViews({ st, S, G, esc, cls: v => (v > 0 ? "up" : v < 0 ? "down" : "flat"), fmtPrice: v => String(v), pctTxt: () => "", num: () => "",
    yuan: E.fmtYuan, fmtWan: v => String(v), pfxOf: s => s.replace(/\d+$/, ""), dirChip: () => "", symName: sym => sym, verdictOf: () => null });
  const HOOK = '<div class="stale" data-f="sheetstale" hidden></div>';
  const plain = V3.sheet({ volatile: false });
  assert.strictEqual(plain.split(HOOK).length - 1, 1);                                                  // 钩子在页头里，只有一个
  assert.ok(plain.indexOf(HOOK) > plain.indexOf("sheet-head") && plain.indexOf(HOOK) < plain.indexOf("sheet-body"));
  assert.strictEqual(V3.sheet({ volatile: true }).split(HOOK).length - 1, 1);                            // 跟着变的那次渲染里它照样是空的：文字只由 app.js 往里填，不参与「页面变没变」的比较
  assert.strictEqual(V3.staleHtml(null), "");
  const html = V3.staleHtml({ head: "行情停更 1 分 05 秒", sub: "上次 14:00:00 拿到行情（<网络不通>）。屏幕上的价格是旧的" });
  assert.ok(html.startsWith("<b>⚠ 行情停更 1 分 05 秒</b><br><span>") && html.includes("（&lt;网络不通&gt;）") && !html.includes("<网络不通>"), html);
  assert.ok(plain.includes("回到 App 时会按 1 分钟线补查"));                                               // 到价提醒的说明里写明了会补查
}
ok("行情停更：品种页页头留着那条提示的钩子，文字来自 app.js；提示里的尖括号照常转义");

// ---- 记错了能改、能删、能撤：持仓行里的「N 手 @价」点得开、表单在那一行下面、打了一半的字留着；刚了结的可撤销；红线页的可撤销 / 删除
{
  const S = require("./app/src/main/assets/sources.js"), G = require("./app/src/main/assets/guard.js"), E = require("./app/src/main/assets/engine.js");
  window.SzdChart = require("./app/src/main/assets/chart.js");
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const now = Date.now();
  const st = { book: { open: [{ id: "p1", sym: "MA0", dir: "long", price: 3300, stop: 3290, lots: 1, ts: now - 60000 }], closed: [
      { id: "c1", sym: "MA0", dir: "long", price: 3300, stop: 3290, lots: 1, ts: now - 3600000, closeTs: now - 600000, closePrice: 3310, pts: 10, yuan: 100 },
      { sym: "MA0", dir: "short", price: 3400, lots: 1, ts: now - 7200000, closeTs: now - 3600000, closePrice: 3390, pts: 10, yuan: 100 },   // 很老的记录没有 id：不给操作
    ] },
    quotes: { MA0: { last: 3366, name: "甲醇" } }, data: { multiplier: { MA: 10 } }, redline: null, rules: {}, stopDay: null,
    note: "", noteUndo: null, closeId: null, editStopId: null, editPosId: null, posDraft: null, delPosId: null, delClosedId: null, current: "MA0",
    check: { dir: "long", held: 0, stop: "", lots: 1 } };
  const V3 = global.window.SzdViews({ st, S, G, esc, cls: v => (v > 0 ? "up" : v < 0 ? "down" : "flat"), fmtPrice: v => String(v), pctTxt: () => "", num: () => "",
    yuan: E.fmtYuan, fmtWan: v => String(v), pfxOf: s => s.replace(/\d+$/, ""), dirChip: () => "", symName: sym => (st.quotes[sym] && st.quotes[sym].name) || sym, verdictOf: () => null });
  let html = V3.positionsCard();
  assert.ok(html.includes('<button type="button" class="linkbtn codelink" data-act="editpos" data-id="p1" aria-label="改这一笔">1 手 @3300 ✎</button>'));
  assert.ok(!html.includes('data-form="pos"') && !html.includes("undo-close"));                                 // 没在改、没有可撤销的：都不出
  st.editPosId = "p1"; st.posDraft = { price: "3300", lots: "1", dir: "long" };
  html = V3.positionsCard();
  assert.ok(html.includes('data-form="pos" data-id="p1"') && html.includes('input name="price" autocomplete="off" inputmode="decimal" value="3300"') && html.includes('input name="lots" autocomplete="off" inputmode="numeric" value="1"'));
  assert.ok(html.includes('<button type="button" class="smallbtn dirbtn on" data-pdir="long">做多</button><button type="button" class="smallbtn dirbtn" data-pdir="short">做空</button>'));
  assert.ok(html.includes('data-act="delpos">删除这笔登记</button>') && html.includes('data-act="canceleditpos"'));
  assert.strictEqual(html.split('data-act="editpos"').length - 1, 0);                                            // 正在改的那一笔不再画成按钮
  assert.ok(html.includes('<span class="code">1 手 @3300</span>'));
  st.posDraft = { price: "3298", lots: "2", dir: "short" }; st.delPosId = "p1";                                // 打了一半的字、点过的方向、删除的二次确认都照着状态填回去
  html = V3.positionsCard();
  assert.ok(html.includes('value="3298"') && html.includes('value="2"') && html.includes('data-act="delpos">真的删除？再点一次</button>') &&
    html.includes('class="smallbtn dirbtn" data-pdir="long"') && html.includes('class="smallbtn dirbtn on" data-pdir="short"'));
  const strip = V3.posStrip("MA0", true);                                                                       // 品种页的持仓条是同一份
  assert.ok(strip.includes('data-form="pos" data-id="p1"') && strip.includes('data-act="delpos">真的删除？再点一次</button>') && strip.includes('value="3298"'));
  assert.ok(V3.posStrip("V0", true) === "");
  st.editPosId = null; st.note = "已改：甲醇 多 1 手 @3300"; st.noteUndo = null;
  assert.ok(!V3.positionsCard().includes("undo-close"));
  st.note = "已了结：甲醇多 3300 → 3366"; st.noteUndo = { id: "c9", latchedBefore: false };
  assert.ok(V3.positionsCard().includes('已了结：甲醇多 3300 → 3366 <button type="button" class="linkbtn" data-act="undo-close">撤销</button>'));
  st.note = "<b>x</b>";
  assert.ok(V3.positionsCard().includes('&lt;b&gt;x&lt;/b&gt; <button type="button" class="linkbtn" data-act="undo-close">撤销</button>'));   // 提示文字照常转义
  let closed = V3.closedBlock();
  assert.strictEqual(closed.split('data-act="reopen"').length - 1, 1);                                          // 只有带 id 的那条有操作
  assert.ok(closed.includes('data-act="reopen" data-id="c1"') && closed.includes('data-act="delclosed" data-id="c1">删除</button>') && closed.includes("记错了：「撤销了结」"));
  st.delClosedId = "c1";
  assert.ok(V3.closedBlock().includes('data-act="delclosed" data-id="c1">真的删除？再点一次</button>'));
  st.book = { open: [], closed: [] };
  assert.strictEqual(V3.closedBlock(), "");
}
ok("记错了能改、能删、能撤：持仓行点得开、草稿留着、刚了结可撤销、红线页可撤销 / 删除");

// ---- K 线拿不到时别装没事：算不出来的卡片写原因（不再一直「分析中…」）；旧的分析标出来；品种页页头留「K 线没更新」的钩子、结论上面先说一声
{
  const S0 = require("./app/src/main/assets/sources.js"), G = require("./app/src/main/assets/guard.js"), E = require("./app/src/main/assets/engine.js");
  const fs = require("fs"), path = require("path");
  const DATA = JSON.parse(fs.readFileSync(path.join(__dirname, "app", "src", "main", "assets", "data.json"), "utf8"));   // 真的 data.json：品种页要用乘数、品种档案这些
  E.setData(DATA);
  window.SzdChart = require("./app/src/main/assets/chart.js");
  const inSession = Object.assign({}, S0, { domesticSessionActive: () => true });      // 当作正在交易
  const offSession = Object.assign({}, S0, { domesticSessionActive: () => false });    // 当作休市
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const now = Date.now();
  // 一份真的快照：拿手写的日线、分钟线过一遍引擎（和 app.js 同一条路），品种页才画得完整
  const pad = n => String(n).padStart(2, "0");
  const day = i => { const d = new Date(Date.UTC(2026, 5, 1) + i * 86400000); return d.getUTCFullYear() + "-" + pad(d.getUTCMonth() + 1) + "-" + pad(d.getUTCDate()); };
  const daily = Array.from({ length: 150 }, (_, i) => ({ date: day(i), open: 3000 + i * 2, high: 3010 + i * 2, low: 2995 + i * 2, close: 3003 + i * 2, volume: 100000 + i * 100, hold: 800000 - i * 200, settle: 3002 + i * 2 }));
  const minute = [];
  const bar = (hm, p) => minute.push({ datetime: "2026-12-07 " + hm + ":00", open: p, high: p + 3, low: p - 3, close: p + 1, volume: 500, position: 750000 });
  for (let m = 21 * 60; m < 23 * 60; m++) bar(pad(Math.floor(m / 60)) + ":" + pad(m % 60), 3290 + (m - 1260) * 0.1);
  for (let m = 9 * 60 + 1; m <= 10 * 60 + 15; m++) bar(pad(Math.floor(m / 60)) + ":" + pad(m % 60), 3303 + (m - 540) * 0.2);
  const quote = S0.parseHq('var hq_str_nf_MA0="甲醇连续,103000,3322.000,3368.000,3295.000,0.000,3366.000,3367.000,3366.000,0.000,3387.000,170,336,3380,0,0,0,2026-12-07,0,0,0,0,0,0,0,0,0,0,0,0,"";"', {}).MA0;
  const snap = E.analyze("MA0", "甲醇", quote, daily, minute);
  const st = { quotes: { MA0: quote }, snaps: {}, snapErr: {}, min: {}, kFail: null, qMissing: [],
    book: { open: [], closed: [] }, redline: null, rules: {}, stopDay: null, data: DATA, watch: ["MA0"], current: "MA0",
    check: { dir: "long", held: 0, stop: "", lots: 1 }, alertForm: { side: "below", price: "", msg: "" }, alerts: [], closeId: null, editStopId: null, stale: null };
  const mk = S => global.window.SzdViews({ st, S, G, esc, cls: v => (v > 0 ? "up" : v < 0 ? "down" : "flat"), fmtPrice: v => String(v), pctTxt: () => "",
    num: () => "", yuan: E.fmtYuan, fmtWan: v => String(v), pfxOf: s => s.replace(/\d+$/, ""), dirChip: () => "", symName: sym => (st.quotes[sym] && st.quotes[sym].name) || sym, verdictOf: () => null });
  const V1 = mk(inSession), V2 = mk(offSession);
  assert.strictEqual(V1.marketFields("MA0").cap, "分析中…");                                                   // 还没失败过：照旧
  st.snapErr.MA0 = "算不出来：行情接口返回 404：<File not found.>";
  assert.strictEqual(V1.marketFields("MA0").cap, "算不出来：行情接口返回 404：<File not found.>");
  assert.ok(V1.marketList().includes('<span class="lab" data-f="cap">算不出来：行情接口返回 404：&lt;File not found.&gt;</span>'));   // 原因照常转义
  assert.ok(V1.signals().includes("算不出来：行情接口返回 404：&lt;File not found.&gt;") && !V1.signals().includes("等待分析"));
  delete st.quotes.MA0; st.qMissing = ["MA0"];
  assert.strictEqual(V1.marketFields("MA0").cap, "没有行情，代码可能不对");                                   // 没行情的那种不受影响
  st.quotes.MA0 = quote; st.qMissing = [];
  st.snaps.MA0 = { snap: snap, sig: E.signalFromSnapshot("MA0", snap, null), daily: daily, ts: now - 1000 };
  assert.strictEqual(V1.marketFields("MA0").cap, "资金 " + snap.capital.state5);                             // 刚算出来的：不标
  assert.strictEqual(V1.signals().split('<span class="mk old">旧的</span>').length - 1, 0);
  st.kFail = { ts: now - 10000, why: "行情接口返回 404：File not found." };
  assert.strictEqual(V1.marketFields("MA0").cap, "资金 " + snap.capital.state5);                             // K 线在失败，但这份才 1 秒前的：不算旧
  st.snaps.MA0.ts = now - 6 * 60000;
  assert.strictEqual(V1.marketFields("MA0").cap, "资金 " + snap.capital.state5 + "（旧的）");
  assert.strictEqual(V1.signals().split('<span class="mk old">旧的</span>').length - 1, 1);
  assert.strictEqual(V2.marketFields("MA0").cap, "资金 " + snap.capital.state5);                             // 休市：收盘前算的那份不算旧
  st.kFail.ts = now - 3 * 60000;
  assert.strictEqual(V1.marketFields("MA0").cap, "资金 " + snap.capital.state5);                             // 失败是 3 分钟前的：多半早恢复了
  st.kFail.ts = now - 10000;
  const HOOK = '<div class="stale" data-f="sheetkstale" hidden></div>';
  const page = V1.sheet({ volatile: false });
  assert.strictEqual(page.split(HOOK).length - 1, 1);                                                         // 钩子在页头里，只有一个
  assert.ok(page.indexOf(HOOK) > page.indexOf("sheet-head") && page.indexOf(HOOK) < page.indexOf("sheet-body"));
  const bj = S0.bjDate(st.snaps.MA0.ts), when = pad(bj.getHours()) + ":" + pad(bj.getMinutes());
  assert.ok(page.includes(`<div class="oldnote">⚠ 这份分析是 ${when} 算的，之后 K 线拿不到、没再算出来。价格是实时的，下面的读数没跟上。</div>`), "oldnote 没画出来");
  assert.ok(!V2.sheet({ volatile: false }).includes("oldnote"));                                              // 休市不标
  assert.strictEqual(V1.staleKBar(), HOOK);
  assert.strictEqual(page.split('data-f="sheetstale"').length - 1, 1);                                        // 「行情停更」那条钩子还在
  delete st.snaps.MA0;
  const noSnap = V1.sheet({ volatile: false });
  assert.ok(!noSnap.includes("oldnote") && noSnap.includes("算不出来：行情接口返回 404：&lt;File not found.&gt;") && noSnap.includes("重试"));   // 算都没算出来：错误卡 + 重试（原有行为）
}
ok("K 线拿不到：卡片写「算不出来：原因」、旧分析标「旧的」、品种页页头留钩子并在结论上说一声");

// ---- 品种页写明价格读数的依据：按主力合约自己的日线算时，换月后 60 个交易日内说一声（再往后两份日线算出来一样）；
//      换月那天、合约自己的日线没取到时各说各的；老快照（没有这些字段）不多说
{
  const S0 = require("./app/src/main/assets/sources.js"), G = require("./app/src/main/assets/guard.js"), E = require("./app/src/main/assets/engine.js");
  const fs = require("fs"), path = require("path");
  const DATA = JSON.parse(fs.readFileSync(path.join(__dirname, "app", "src", "main", "assets", "data.json"), "utf8"));
  E.setData(DATA);
  window.SzdChart = require("./app/src/main/assets/chart.js");
  const offSession = Object.assign({}, S0, { domesticSessionActive: () => false });    // 当作休市
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const pad = n => String(n).padStart(2, "0");
  const day = i => { const d = new Date(Date.UTC(2026, 5, 1) + i * 86400000); return d.getUTCFullYear() + "-" + pad(d.getUTCMonth() + 1) + "-" + pad(d.getUTCDate()); };
  const daily = Array.from({ length: 150 }, (_, i) => ({ date: day(i), open: 3000 + i * 2, high: 3010 + i * 2, low: 2995 + i * 2, close: 3003 + i * 2, volume: 100000 + i * 100, hold: 800000 - i * 200, settle: 3002 + i * 2 }));
  const quote = S0.parseHq('var hq_str_nf_MA0="甲醇连续,103000,3322.000,3368.000,3295.000,0.000,3366.000,3367.000,3366.000,0.000,3387.000,170,336,3380,0,0,0,2026-12-07,0,0,0,0,0,0,0,0,0,0,0,0,"";"', {}).MA0;
  const snap = E.analyze("MA0", "甲醇", quote, daily, []);
  const st = { quotes: { MA0: quote }, snaps: {}, snapErr: {}, min: {}, kFail: null, qMissing: [],
    book: { open: [], closed: [] }, redline: null, rules: {}, stopDay: null, data: DATA, watch: ["MA0"], current: "MA0",
    check: { dir: "long", held: 0, stop: "", lots: 1 }, alertForm: { side: "below", price: "", msg: "" }, alerts: [], closeId: null, editStopId: null, stale: null };
  const V2 = global.window.SzdViews({ st, S: offSession, G, esc, cls: v => (v > 0 ? "up" : v < 0 ? "down" : "flat"), fmtPrice: v => String(v), pctTxt: () => "",
    num: () => "", yuan: E.fmtYuan, fmtWan: v => String(v), pfxOf: s => s.replace(/\d+$/, ""), dirChip: () => "", symName: sym => (st.quotes[sym] && st.quotes[sym].name) || sym, verdictOf: () => null });
  const secOf = patch => {
    st.snaps.MA0 = { snap: Object.assign({}, snap, patch), sig: E.signalFromSnapshot("MA0", snap, null), daily: daily, ts: Date.now() };
    const html = V2.sheet({ volatile: false });
    assert.ok(html.includes("资金（日线）") && html.includes("日内（分钟线）") && html.includes("四方立场"), "品种页没画出「资金（日线）」「日内（分钟线）」这两节");
    return html.slice(html.indexOf("资金（日线）"), html.indexOf("日内（分钟线）"));
  };
  const intraOf = patch => {
    st.snaps.MA0 = { snap: Object.assign({}, snap, patch), sig: E.signalFromSnapshot("MA0", snap, null), daily: daily, ts: Date.now() };
    const html = V2.sheet({ volatile: false });
    return html.slice(html.indexOf("日内（分钟线）"), html.indexOf("四方立场"));
  };
  const totalCap = extra => Object.assign({}, snap.capital, { total: true }, extra || {});
  assert.deepStrictEqual([snap.price_own, snap.roll_bars], [false, null]);
  assert.strictEqual(snap.roll, true);                                             // 这份夹具里行情的昨结和日线最后一根的结算价对不上：本来就标着换月中

  // 按全品种合计算（capital.total）：价格照旧说一声（换月后 60 个交易日内），后面跟上「持仓、成交按全品种所有月份合约合计」，不是警告
  assert.ok(secOf({ capital: totalCap(), price_own: true, contract: "MA2703", roll_bars: 3, roll: false })
    .includes('<div class="muted small">价格读数按 MA2703 自己的日线算：主连的日线 3 个交易日前换成这个合约，带着两个合约的价差。持仓、成交按全品种所有月份合约合计。</div>'));
  assert.ok(secOf({ capital: totalCap(), price_own: true, contract: "MA2703", roll_bars: 70, roll: false })
    .includes('<div class="muted small">持仓、成交按全品种所有月份合约合计。</div>'), "换月 60 个交易日以后只说持仓的口径");
  assert.ok(secOf({ capital: totalCap(), price_own: true, contract: "MA2703", roll_bars: 0, roll: true })
    .includes('<div class="muted small">价格读数按 MA2703 自己的日线算：主连的日线 0 个交易日前换成这个合约，带着两个合约的价差。持仓、成交按全品种所有月份合约合计。</div>'),
    "换月那天合计不分合约：不再是警告");
  assert.ok(secOf({ capital: totalCap(), contract: "MA2703", roll: false })
    .includes('<div class="warnline">主力合约（MA2703）自己的日线没取到，价格读数按主连算。持仓、成交按全品种所有月份合约合计。</div>'));
  assert.ok(secOf({ capital: totalCap({ state5: null }), price_own: true, contract: "MA2703", roll_bars: 3, roll: false, oi_chg_today: 1234, position_total: 1234567 })
    .includes('<span class="k">5 日状态</span><span>数据不足</span>') && secOf({ capital: totalCap(), price_own: true, contract: "MA2703", roll_bars: 3, roll: false, oi_chg_today: 1234, position_total: 1234567 })
    .includes("今日持仓</span><span>+ 手（全品种现 1,234,567）</span>"), "按合计算：刚换月也不再「暂不比」；今日持仓写全品种此刻的持仓");
  assert.ok(secOf({ capital: totalCap(), oi_chg_today: null }).includes("今日持仓</span><span>此刻的合计没拿到，不比"), "此刻的合计没拿到：今日持仓不比");
  // 日内那一行：两个合约一起算的（intra_pair）说是谁；没算上次主力、可它的持仓已有主力的 35%（换月里）：还是老说法
  assert.ok(intraOf({ second_share: 0.36, intra_pair: true, second_code: "MA2705" }).includes("15 分钟持仓是主力和次主力 MA2705 两个合约的持仓加起来的（次主力的持仓已有主力的 36%）：两者之间的移仓抵掉了，别的月份合约没算。"));
  assert.ok(!intraOf({ second_share: 0.36, intra_pair: true, second_code: "MA2705" }).includes("带着移仓"), "一起算了就不说「带着移仓」");
  assert.ok(intraOf({ second_share: null, intra_pair: true, second_code: "MA2705" }).includes("15 分钟持仓是主力和次主力 MA2705 两个合约的持仓加起来的：两者之间的移仓抵掉了，别的月份合约没算。"), "不知道占比：也说是谁");
  assert.ok(intraOf({ second_share: 0.5 }).includes("主力之外最大的月份合约，持仓已有主力的 50%——日内这一行的持仓变化是主力合约自己的，带着移仓。"));
  assert.ok(!intraOf({ second_share: 0.349 }).includes("带着移仓") && !intraOf({}).includes("带着移仓"), "不到 35% / 不知道：不多说");

  // 没凑齐全品种的合计（按主连算）：各说各的
  assert.ok(!secOf({ roll: false }).includes("日线算") && !secOf({ roll: false }).includes("换月中"), "老快照：不多说价格、不提换月");
  assert.ok(secOf({ roll: false }).includes('<div class="muted small">全品种的持仓、成交没凑齐，这一节按主连算。</div>'));
  assert.ok(!secOf({ price_own: true, contract: "MA2703", roll_bars: 70, roll: false }).includes("日线算"), "换月 60 个交易日以后两份日线算出来一样：不多说");
  assert.ok(secOf({ price_own: true, contract: "MA2703", roll_bars: 3, roll: false })
    .includes('<div class="muted small">价格读数按 MA2703 自己的日线算：主连的日线 3 个交易日前换成这个合约，带着两个合约的价差。全品种的持仓、成交没凑齐，这一节按主连算。</div>'));
  assert.ok(secOf({ price_own: true, contract: "MA2703", roll_bars: 0, roll: true })
    .includes('<div class="warnline">换月中：价格已经按 MA2703 自己的日线算；全品种的持仓、成交没凑齐，这一节还是老合约的——今天这一根没接。</div>'));
  assert.ok(secOf({}).includes('<div class="warnline">换月中：行情和分钟线已经是新合约，日线还是老合约的——这一节的读数还是老合约的，等收盘后新合约的日线出来才换过来。</div>'));
  assert.ok(secOf({ contract: "MA2703", roll: false })
    .includes('<div class="warnline">主力合约（MA2703）自己的日线没取到，价格读数按主连算。全品种的持仓、成交也没凑齐，这一节都按主连算。</div>'));
  assert.ok(secOf({ contract: "<b>MA2703</b>", roll: false }).includes("主力合约（&lt;b&gt;MA2703&lt;/b&gt;）自己的日线没取到"), "合约代码也转义");
  // 行情卡上的「换月中，暂不比」：按合计算的时候不出现
  st.snaps.MA0 = { snap: Object.assign({}, snap, { capital: totalCap({ state5: null }), price_own: true, contract: "MA2703", roll_bars: 3, roll: false }), sig: E.signalFromSnapshot("MA0", snap, null), daily: daily, ts: Date.now() };
  assert.ok(V2.marketList().includes("资金 数据不足"), "行情卡：按合计算、算不出来是「数据不足」");
  st.snaps.MA0.snap = Object.assign({}, st.snaps.MA0.snap, { capital: Object.assign({}, snap.capital, { state5: null }), price_own: true, contract: "MA2703", roll_bars: 3, roll: false });
  assert.ok(V2.marketList().includes("资金 换月中，暂不比"), "行情卡：按主连算、刚换月是「换月中，暂不比」");
}
ok("品种页写明读数的依据：持仓、成交按全品种所有月份合约合计（换月那天不再是警告）；没凑齐全品种的、合约自己的日线没取到时各说各的；主力之外另有一个大合约时提醒日内的持仓变化带着移仓");

console.log("\n页面模板的纯函数全部通过（" + n + " 组）");
