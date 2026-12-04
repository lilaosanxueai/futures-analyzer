/*
 * 备份与恢复的逻辑测试（Node，不需要网络）：
 *   node android/test_backup.js
 */
"use strict";
const B = require("./app/src/main/assets/backup.js");

const symOk = s => /^[A-Z]{1,3}\d{0,4}$/.test(s);
const PERIODS = ["timeline", "1", "5", "15", "30", "60", "day", "week", "month"];
const OPT = { symOk, periods: PERIODS };
const T0 = Date.UTC(2026, 11, 3, 7, 0);   // 北京时间 15:00

let fails = 0;
function expect(name, cond, info) {
  if (!cond) { fails++; console.log("\u2717 " + name + (info ? "  " + info : "")); } else console.log("\u2713 " + name);
}
const throws = (name, text, re) => {
  try { B.parse(text); expect(name, false, "没有抛错"); } catch (e) { expect(name, re.test(e.message), e.message); }
};

// ---- 这台手机上现在的数据
const cur = {
  watch: ["MA0", "V0"],
  book: {
    // 备份之后才开的
    open: [{ id: "p2", sym: "MA0", dir: "long", price: 2400, stop: 2380, lots: 2, ts: T0 - 5 * 60000 }],
    // 备份的时候还拿着，之后平掉了
    closed: [{ id: "p1", sym: "M0", dir: "short", price: 3240, stop: 3260, lots: 1, ts: T0 - 600000, closeTs: T0 - 60000, closePrice: 3230, pts: 10, yuan: 100 }],
  },
  checks: [{ ts: T0 - 1000, time: "12-04 14:59", sym: "MA0", dir: "long", verdict: "green", titles: [] }],
  alerts: [{ id: "a2", sym: "V0", side: "below", price: 5000, ts: T0 }],
  rules: { daily_loss_max: 300 }, keepon: true, chart: { period: "15" }, hint: 0,
};
// ---- 早一些在别处导出的备份
const old = {
  watch: ["V0", "SA0", "MA0"],
  book: {
    open: [{ id: "p1", sym: "M0", dir: "short", price: 3240, stop: 3260, lots: 1, ts: T0 - 600000 }],
    closed: [{ id: "p0", sym: "MA0", dir: "long", price: 2390, stop: 2380, lots: 1, ts: T0 - 86400000, closeTs: T0 - 86000000, closePrice: 2400, pts: 10, yuan: 100 }],
  },
  checks: [
    { ts: T0 - 5000, time: "12-03 21:00", sym: "SA0", dir: "long", verdict: "red", titles: ["品种判停", "21:00 是你最亏的钟点"] },
    { ts: T0 - 1000, time: "12-04 14:59", sym: "MA0", dir: "long", verdict: "green", titles: [] },   // 两边都有的同一条
  ],
  alerts: [
    { id: "a1", sym: "MA0", side: "above", price: 2500, ts: T0 - 90000 },
    { id: "a3", sym: "V0", side: "below", price: 5000, ts: T0 - 80000 },   // 和这台手机上的 a2 是同一个提醒
  ],
  rules: {}, keepon: false, chart: { period: "week" }, hint: 1,
};

// 1 导出 → 读回，内容一样；不含 Key、对话、行情缓存
const text = B.make(Object.assign({ key: "sk-secret", chat: [{ role: "user", content: "hi" }], daily: { MA0: {} } }, old), "2026-12-04 22:10");
const bk = B.parse(text);
expect("备份带着导出时间和格式版本", bk.app === "szd-backup" && bk.ver === 1 && bk.exported_at === "2026-12-04 22:10", text.slice(0, 80));
expect("单子、记录、提醒原样导出", JSON.stringify(bk.book) === JSON.stringify(old.book) && JSON.stringify(bk.checks) === JSON.stringify(old.checks) && JSON.stringify(bk.alerts) === JSON.stringify(old.alerts));
expect("不含 Key / 对话 / 行情缓存", !/sk-secret|"key"|"chat"|"daily"/.test(text), text.slice(0, 200));
expect("开关和设置原样导出", bk.keepon === false && bk.chart.period === "week" && bk.hint === 1 && JSON.stringify(bk.rules) === "{}");
expect("缺字段的源也能导出", B.parse(B.make(null)).book.open.length === 0 && B.parse(B.make({ watch: "x", book: 7, checks: null })).watch.length === 0);

// 2 读不懂的文字：说人话的报错
throws("空的", "", /不是备份文字/);
throws("乱码", "随便粘的一段话", /不是备份文字/);
throws("别的 JSON", '{"a":1}', /不是备份文字/);
throws("复制的时候没选全", text.slice(0, -5), /没选全/);
throws("数组", "[1,2]", /不是备份文字/);
throws("格式版本不对", '{"app":"szd-backup","ver":0}', /版本不对/);
throws("来自更新的 App", '{"app":"szd-backup","ver":2}', /先升级 App/);
throws("什么都没传", undefined, /不是备份文字/);
expect("前后带空白和别的话也能读", B.parse("  " + text + " \n").ver === 1);

// 3 恢复 = 合并：备份之后新登记的留着，已经平掉的以平掉的为准
const m = B.merge(cur, bk, OPT);
expect("自选按备份的顺序，这台手机上多出来的接在后面", JSON.stringify(m.watch) === JSON.stringify(["V0", "SA0", "MA0"]), JSON.stringify(m.watch));
expect("手里：备份里还拿着、这台手机上已平掉的那笔不复活，只留后来新开的", m.book.open.length === 1 && m.book.open[0].id === "p2", JSON.stringify(m.book.open));
expect("已了结：两边的都在，按平仓时间排", m.book.closed.map(x => x.id).join(",") === "p0,p1", JSON.stringify(m.book.closed));
expect("已了结的金额、点数原样保留", m.book.closed[1].yuan === 100 && m.book.closed[1].pts === 10 && m.book.closed[1].closePrice === 3230);
expect("自检记录：同一条只留一份，新的在前", m.checks.length === 2 && m.checks[0].ts === T0 - 1000 && m.checks[0].sym === "MA0" && m.checks[1].sym === "SA0", JSON.stringify(m.checks));
expect("到价提醒：同品种同方向同价位的只留一条", m.alerts.length === 2 && m.alerts.some(a => a.id === "a1") && m.alerts.filter(a => a.sym === "V0").length === 1, JSON.stringify(m.alerts));
expect("常亮开关、周期、首次提示用备份的", m.keepon === false && m.chart.period === "week" && m.hint === 1);
expect("备份里没设停手线：这台手机上设了的留着", m.rules.daily_loss_max === 300, JSON.stringify(m.rules));
expect("计数", JSON.stringify(B.count(m)) === JSON.stringify({ watch: 3, open: 1, closed: 2, checks: 2, alerts: 2 }), JSON.stringify(B.count(m)));

// 4 备份里设了停手线就用备份的；这台手机上什么都没有时也能恢复
const m2 = B.merge({ rules: { daily_loss_max: 50 }, watch: ["SA0"] }, B.parse(B.make(Object.assign({}, old, { rules: { daily_loss_max: 800 } }))), OPT);
expect("备份里的停手线覆盖这台手机上的", m2.rules.daily_loss_max === 800 && m2.watch[0] === "V0");
const m3 = B.merge(null, bk, OPT);
expect("空手机上恢复 = 备份的全来（含备份里还拿着的那笔）", m3.book.open.map(x => x.id).join(",") === "p1" && m3.book.closed.length === 1 && m3.watch.length === 3 && m3.alerts.length === 2, JSON.stringify(m3.book));
expect("两边都没有停手线 = 0（不设）", B.merge(null, B.parse(B.make({})), OPT).rules.daily_loss_max === 0);

// 5 备份文字是外面粘进来的：类型不对的丢掉，认得的字段以外一概不留
const junk = JSON.parse('{"app":"szd-backup","ver":1,"watch":["ma0",5,"bad code","MA0","MA0"],' +
  '"book":{"open":[{"sym":"MA0","dir":"sideways","price":1,"ts":1},{"sym":"MA0","dir":"long","price":"x","ts":1},' +
  '{"sym":"MA0","dir":"long","price":2400,"ts":100,"extra":"<img src=x onerror=alert(1)>","lots":0,"stop":-5},' +
  '{"sym":"MA0","dir":"long","price":2400,"ts":100},{"sym":"MA 0","dir":"long","price":1,"ts":1}],' +
  '"closed":[{"sym":"MA0","dir":"long","price":2400,"ts":100},' +
  '{"sym":"MA0","dir":"long","price":2400,"ts":100,"closeTs":200,"closePrice":2390,"yuan":"lots"}]},' +
  '"checks":[{"ts":1,"sym":"MA0","dir":"long","verdict":"red","titles":"x"},{"ts":2,"sym":"MA0","dir":"long","verdict":"purple","titles":[]},' +
  '{"ts":3,"time":"t","sym":"MA0","dir":"long","verdict":"yellow","titles":[1,"b<script>"]},' +
  '{"ts":4,"sym":"MA0","dir":"long","verdict":"green"}],' +
  '"alerts":[{"sym":"MA0","side":"through","price":1},{"sym":"MA0","side":"above"},{"sym":"MA0","side":"above","price":2500,"ts":"z"}],' +
  '"rules":{"daily_loss_max":"abc","other":1},"chart":{"period":"<script>"},"hint":"yes"}');
const j = B.merge(null, junk, OPT);
expect("自选：转大写、去重、代码不对的丢掉", JSON.stringify(j.watch) === JSON.stringify(["MA0"]), JSON.stringify(j.watch));
expect("手里的单：方向 / 价格不对的丢掉；手数不对算 1 手、止损不对算没写", j.book.open.length === 1 && j.book.open[0].lots === 1 && j.book.open[0].stop === null, JSON.stringify(j.book.open));
expect("手里的单：没有 id 的补一个，认不得的字段不留", /^bk-o-MA0-100-2400$/.test(j.book.open[0].id) && j.book.open[0].extra === undefined, JSON.stringify(j.book.open));
expect("已了结：没有平仓时间的丢掉；金额不是数就算不出（null），点数按开平价重算", j.book.closed.length === 1 && j.book.closed[0].yuan === null && j.book.closed[0].pts === -10, JSON.stringify(j.book.closed));
expect("自检记录：灯的颜色不对的丢掉，标题不是列表的当空标题", j.checks.length === 3 && j.checks.map(x => x.ts).join(",") === "4,3,1" && j.checks[2].titles.length === 0, JSON.stringify(j.checks));
expect("备份里的文字只是文字（不执行、不转义，渲染时各处自己转义）", j.checks[1].titles.join(",") === "b<script>", JSON.stringify(j.checks[1]));
expect("到价提醒：方向 / 价格不对的丢掉，没有 id 的补一个", j.alerts.length === 1 && j.alerts[0].price === 2500 && j.alerts[0].ts === 0 && /^bk-a-MA0-0-2500-above$/.test(j.alerts[0].id), JSON.stringify(j.alerts));
expect("设置：不是数的停手线 = 不设，周期不在清单里 = 不动，提示不是 0/1 = 不动", j.rules.daily_loss_max === 0 && Object.keys(j.rules).length === 1 && j.chart === null && j.hint === null, JSON.stringify(j));

// 6 上限：超了留新的 / 留最近的
const many = { book: { open: [], closed: [] }, checks: [], alerts: [] };
for (let i = 0; i < 400; i++) many.book.closed.push({ id: "c" + i, sym: "MA0", dir: "long", price: 1, ts: i, closeTs: i, closePrice: 2, pts: 1, yuan: 10 });
for (let i = 0; i < 120; i++) many.book.open.push({ id: "o" + i, sym: "MA0", dir: "long", price: 1, ts: i });
for (let i = 0; i < 130; i++) many.checks.push({ ts: i, sym: "MA0", dir: "long", verdict: "green", titles: [] });
for (let i = 0; i < 80; i++) many.alerts.push({ id: "a" + i, sym: "MA0", side: "above", price: 1000 + i, ts: i });
const big = B.merge(null, B.parse(B.make(many)), OPT);
expect("已了结最多 300 笔（留最近的）", big.book.closed.length === 300 && big.book.closed[299].id === "c399", big.book.closed.length);
expect("手里最多 50 笔", big.book.open.length === 50 && big.book.open[49].id === "o49");
expect("自检记录最多 100 条（留新的）", big.checks.length === 100 && big.checks[0].ts === 129 && big.checks[99].ts === 30, big.checks.length + " " + (big.checks[0] && big.checks[0].ts));
expect("到价提醒最多 50 条（留最近的）", big.alerts.length === 50 && big.alerts[49].id === "a79");

console.log(fails ? "\n" + fails + " 条没过" : "\n备份与恢复的逻辑全部通过");
process.exit(fails ? 1 : 0);
