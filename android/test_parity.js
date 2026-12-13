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
    const dom = S.pickDominant(S.parseHq(new TextDecoder("gbk").decode(await get(
      S.HQ_URL + [sym].concat(months.map(m => pfx + m)).map(c => "nf_" + c).join(","), true))), sym, months);
    const own = dom ? (S.parseDaily((await get(S.KLINE_URLS[0] + S.DAY_PATH + dom + "&type=2021_04_12", false)).toString("utf8")) || []).slice(-150) : null;
    inputs[sym] = { name: name, quote: quote, daily: daily, minute: minute, intl: intl, own: own, contract: dom };
    const snap = E.analyze(sym, name, quote, daily, minute, own);
    snap.intl_anchor = intl;
    snap.contract = dom;
    js[sym] = { snap: snap, signal: E.signalFromSnapshot(sym, snap, rpSymbols) };
    console.log(`${sym.padEnd(4)} ${name}  日线 ${daily.length} 根 / 分钟 ${minute.length} 根 → ${snap.regime.label}｜${snap.capital.state5 || "持仓数据不足"}｜信号 ${js[sym].signal.direction}`
      + (snap.price_own ? `｜价格按 ${dom} 自己的日线（换月后第 ${snap.roll_bars} 根）` : "｜价格按主连"));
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
