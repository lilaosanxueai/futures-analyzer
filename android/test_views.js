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

console.log("\n页面模板的纯函数全部通过（" + n + " 组）");
