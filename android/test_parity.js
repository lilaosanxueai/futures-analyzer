/*
 * 对拍第一步（Node）：拉真实行情 → 用手机版同一套解析函数生成输入 → 跑 JS 引擎。
 * 用法：node android/test_parity.js [品种代码…]      缺省 = 全部 Core16
 * 结果写到 android/build/parity/inputs.json 与 js.json；随后 test_parity.py 用 Python 引擎
 * 在同一份输入上再算一遍，逐字段比较。
 * 只访问写死的新浪行情接口：品种代码必须匹配 ^[A-Z]{1,2}\d{0,4}$，请求地址必须以固定前缀开头。
 */
const fs = require("fs");
const path = require("path");
const E = require("./app/src/main/assets/engine.js");
const S = require("./app/src/main/assets/sources.js");

const ASSETS = path.join(__dirname, "app", "src", "main", "assets");
const OUT = path.join(__dirname, "build", "parity");
const ALLOWED_PREFIXES = [S.HQ_URL, ...S.KLINE_URLS];
const SYMBOL_RE = /^[A-Z]{1,2}\d{0,4}$/;
const data = JSON.parse(fs.readFileSync(path.join(ASSETS, "data.json"), "utf8"));
E.setData(data);

const redlinePath = path.join(ASSETS, "redline.json");
const redline = fs.existsSync(redlinePath) ? JSON.parse(fs.readFileSync(redlinePath, "utf8")) : null;
const rpSymbols = redline ? redline.symbols : null;

function safeSymbol(s) {
  const v = String(s).toUpperCase();
  if (!SYMBOL_RE.test(v)) throw new Error(`品种代码不合法：${s}`);
  return v;
}

async function get(url, withReferer) {
  if (!ALLOWED_PREFIXES.some(prefix => url.startsWith(prefix))) throw new Error("拒绝访问白名单之外的地址");
  const r = await fetch(url, { headers: withReferer ? { Referer: S.SINA_REFERER } : {} });
  if (!r.ok) throw new Error(`HTTP ${r.status} @ ${url.slice(0, 40)}`);
  return Buffer.from(await r.arrayBuffer());
}

async function main() {
  let argSyms = process.argv.slice(2);
  if (!argSyms.length && fs.existsSync(path.join(OUT, "syms.json"))) {
    argSyms = JSON.parse(fs.readFileSync(path.join(OUT, "syms.json"), "utf8"));
  }
  const syms = argSyms.length ? argSyms.map(safeSymbol) : data.core_varieties.map(p => p + "0");
  fs.mkdirSync(OUT, { recursive: true });

  const hqBuf = await get(S.HQ_URL + syms.map(s => "nf_" + s).join(","), true);
  const quotes = S.parseHq(new TextDecoder("gbk").decode(hqBuf));
  const intl = S.parseIntl(new TextDecoder("gbk").decode(await get(S.HQ_URL + S.INTL_LIST, true)), data.intl_defs);

  // 各月份合约此刻的行情：和 App 认主力合约那一步一样（主连 + 往后 12 个月，每 8 个品种一个请求，同一次请求里的数才比得成）
  const cand = S.candidateMonths(Date.now());
  const monthQuotes = {};
  for (let i = 0; i < syms.length; i += 8) {
    const group = syms.slice(i, i + 8), codes = [];
    for (const s of group) { codes.push(s); for (const mo of cand) codes.push(s.replace(/\d+$/, "") + mo); }
    Object.assign(monthQuotes, S.parseHq(new TextDecoder("gbk").decode(await get(S.HQ_URL + codes.map(c => "nf_" + c).join(","), true))));
  }

  const inputs = {}, js = {};
  for (const sym of syms) {
    const quote = quotes[sym];
    const daily = S.parseDaily((await get(S.KLINE_URLS[0] + S.DAY_PATH + sym + "&type=2021_04_12", false)).toString("utf8"));
    const minute = S.parseMinute((await get(S.KLINE_URLS[0] + S.MIN_PATH + sym + "&type=1", false)).toString("utf8"));
    if (!quote || !daily || !minute) {
      inputs[sym] = { error: !quote ? "无实时行情" : !daily ? "无日线" : "无分钟线" };
      continue;
    }
    const pfx = sym.replace(/\d+$/, "");
    const name = quote.name || data.prefix_cn[pfx] || sym;
    // 主力合约自己的日线：和 App 一样认（同一次行情请求里带着主连和往后 12 个月的月份合约，比成交量、持仓量）、一样只留最近 150 根
    const months = S.candidateMonths(Date.now());
    const dom = S.pickDominant(monthQuotes, sym, months);
    const own = dom ? (S.parseDaily((await get(S.KLINE_URLS[0] + S.DAY_PATH + dom + "&type=2021_04_12", false)).toString("utf8")) || []).slice(-150) : null;
    // 全品种合计：和 App 的 buildTotals / getTotals 一样——当月往前 4 个月到往后 12 个月各取一份日线，按交易日加；
    // 主力合约自己的日线没有最新那一根就不给；此刻的合计从上面那批行情里加
    let tot = null, minute2 = null;
    const ref = String(daily[daily.length - 1].date).slice(0, 10), parts = [];
    for (const mo of S.totalMonths(Date.now())) {
      const rows = S.parseDaily((await get(S.KLINE_URLS[0] + S.DAY_PATH + pfx + mo + "&type=2021_04_12", false)).toString("utf8"));
      if (rows && pfx + mo === dom && String(rows[rows.length - 1].date).slice(0, 10) !== ref) throw new Error(`${pfx}${mo} 的日线还没有 ${ref} 这一根：各月份合约的日线没出齐，过一会儿再跑`);
      if (rows) parts.push(rows);
    }
    const rows = S.totalRows(parts), live = S.sumMonths(monthQuotes, pfx, months, ref);
    if (rows.length >= 61 && rows[rows.length - 1].date === ref) {
      tot = { rows: rows, position: live ? live.position : null, volume: live ? live.volume : null, next_share: live ? live.share : null, next_code: live ? live.second : null };
      // 次主力合约的分钟线：和 App 的 getMinute2 一样，次主力的持仓不到主力的 15% 不取
      if (tot.next_code && tot.next_share >= 0.15) minute2 = S.parseMinute((await get(S.KLINE_URLS[0] + S.MIN_PATH + tot.next_code + "&type=1", false)).toString("utf8")) || null;
    }
    inputs[sym] = { name: name, quote: quote, daily: daily, minute: minute, intl: intl, own: own, contract: dom, tot: tot, minute2: minute2 };
    const snap = E.analyze(sym, name, quote, daily, minute, own, tot, minute2);
    snap.intl_anchor = intl;
    snap.contract = dom;
    js[sym] = { snap: snap, signal: E.signalFromSnapshot(sym, snap, rpSymbols) };
    console.log(`${sym.padEnd(4)} ${name}  日线 ${daily.length} 根 / 分钟 ${minute.length} 根 → ${snap.regime.label}｜${snap.capital.state5 || "持仓数据不足"}｜信号 ${js[sym].signal.direction}`
      + (snap.price_own ? `｜价格按 ${dom} 自己的日线（换月后第 ${snap.roll_bars} 根）` : "｜价格按主连")
      + (snap.capital.total ? `｜持仓按全品种合计（此刻 ${snap.position_total} 手，第二大月份是主力的 ${snap.second_share === null ? "—" : Math.round(snap.second_share * 100) + "%"}）` : "｜持仓按主连"));
  }
  // JSON 把负零写成 0，符号就丢了：外盘涨跌四舍五入成 -0 的话，JS 这头格式化是 "-0.00%"，Python 读到的是 0、成了 "+0.00%"
  //（2026-12-08 凌晨 COMEX 黄金就是这样）。先换成记号，再把它写回 -0.0，Python 的 json 读出来还是负零
  const NEG_ZERO = "\u0000-0\u0000";
  const inputsText = JSON.stringify(inputs, (k, v) => (Object.is(v, -0) ? NEG_ZERO : v)).split(JSON.stringify(NEG_ZERO)).join("-0.0");
  fs.writeFileSync(path.join(OUT, "inputs.json"), inputsText);
  fs.writeFileSync(path.join(OUT, "js.json"), JSON.stringify(js));
  console.log(`已写入 ${path.relative(process.cwd(), OUT)}（${Object.keys(js).length} 个品种）`);
}

main().catch(e => { console.error(e); process.exit(1); });
