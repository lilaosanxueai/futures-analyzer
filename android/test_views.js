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

console.log("\n页面模板的纯函数全部通过（" + n + " 组）");
