/*
 * 散户之盾 · 手机独立版 —— 行情源解析与交易时段（纯函数，无 IO）
 *
 * 对应电脑版 app.py 的 _hq_quote / _parse_hf / _parse_diniw / day_sessions + domestic_session_active / _drop_off_session / _market_session，
 * 以及 akshare 的 futures_zh_daily_sina / futures_zh_minute_sina 字段映射。sessionState 是手机版独有的：
 * 电脑版是常开的服务，不需要按品种省着拉数据。
 * 实际网络请求由原生外壳的 Fetcher（/proxy）或电脑上的 devserver.py 代发。
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./engine.js"));
  else root.SzdSources = factory(root.SzdEngine);
})(typeof globalThis !== "undefined" ? globalThis : this, function (E) {
  "use strict";

  const HQ_URL = "https://hq.sinajs.cn/list=";
  const INTL_LIST = "hf_CL,hf_OIL,hf_GC,DINIW";
  /** K 线接口的前缀，按顺序试、哪个通用哪个（见 tryKline）。新浪 2026-12-05 把下划线的旧地址下线了（一律 404「File not found.」），换成了斜杠的 */
  const KLINE_URLS = [
    "https://stock2.finance.sina.com.cn/futures/api/jsonp.php/",
    "https://stock2.finance.sina.com.cn/futures_api/jsonp.php/",
  ];
  const DAY_PATH = "var%20_V21052021_4_12=/InnerFuturesNewService.getDailyKLine?symbol=";
  const MIN_PATH = "=/InnerFuturesNewService.getFewMinLine?symbol=";
  const SINA_REFERER = "https://finance.sina.com.cn";

  /** 新浪返回的数字串 → 数字；空串/非数 → null */
  function num(s) {
    if (s === undefined || s === null || s === "") return null;
    const v = Number(s);
    return Number.isFinite(v) ? v : null;
  }

  function fmtTime(raw) {
    const s = String(raw === undefined || raw === null ? "" : raw).trim();
    return /^\d{6}$/.test(s) ? s.slice(0, 2) + ":" + s.slice(2, 4) + ":" + s.slice(4, 6) : s;
  }

  /** 新浪 hq 文本（国内期货 nf_）→ { 代码: 行情 }。
   *  字段：[0]名称 [1]时间 [2]开 [3]高 [4]低 [6]买 [7]卖 [8]最新 [10]昨结 [11]买量 [12]卖量 [13]持仓 [14]成交量 [15]交易所 [16]名称 [17]日期。
   *  只认商品期货这一种排布（第二项是时间）。金融期货是另一种排布——第一项就是开盘价、没有时间位，后面整体错一位——
   *  照商品的位置去读会得到「最新价 0、涨跌 -100%」（2026-12-06 实测 IM0），所以这种直接不给，页面上写「没有实时行情」 */
  function parseHq(text) {
    const out = {};
    const re = /hq_str_nf_([A-Za-z0-9]+)="([^"]*)"/g;
    let m;
    while ((m = re.exec(String(text)))) {
      const sym = m[1].toUpperCase();
      const f = m[2].split(",");
      if (f.length < 15 || !/^\d{6}$/.test(String(f[1] || "").trim())) continue;
      const last = num(f[8]), prevSettle = num(f[10]);
      if (last === null) continue;
      const change = prevSettle ? E.pyRound(last - prevSettle, 2) : null;
      out[sym] = {
        symbol: sym,
        name: String(f[16] || "").trim() || String(f[0] || "").replace(/连续$/, ""),
        exchange: String(f[15] || "").trim(),
        time: fmtTime(f[1]),
        date: String(f[17] || "").trim(),
        last: last,
        open: num(f[2]),
        high: num(f[3]),
        low: num(f[4]),
        prev_settle: prevSettle,
        change: change,
        change_pct: change !== null && prevSettle ? E.pyRound(change / prevSettle * 100, 2) : null,
        volume: num(f[14]),
        position: num(f[13]),
        bid: num(f[6]),
        ask: num(f[7]),
        bid_vol: num(f[11]),
        ask_vol: num(f[12]),
      };
    }
    return out;
  }

  /** 新浪 hq 文本（外盘 hf_ + 美元指数）→ 四个国际品种行，顺序同 defs */
  function parseIntl(text, defs) {
    const byCode = {};
    for (const line of String(text).trim().split(/\r?\n/)) {
      if (!line.includes('="')) continue;
      const code = line.split("hq_str_")[1].split("=")[0].trim();
      byCode[code] = line.split('="')[1].replace(/[";]+$/, "").split(",");
    }
    const codeOf = { WTI: "hf_CL", BRENT: "hf_OIL", GOLD: "hf_GC", DXY: "DINIW" };
    const fld = (a, i) => (a && a[i] !== undefined && a[i] !== "" && Number.isFinite(Number(a[i])) ? Number(a[i]) : null);
    return (defs || []).map(d => {
      const row = Object.assign({}, d);
      const a = byCode[codeOf[d.symbol]];
      if (a) {
        let r;
        if (d.symbol === "DXY") {
          // [0]时间 [1]最新 [3]昨收 [5]开 [6]高 [7]低 [10]日期
          r = { last: fld(a, 1), prev_settle: fld(a, 3), open: fld(a, 5), high: fld(a, 6), low: fld(a, 7), time: a[0] || "", date: a[10] || "" };
        } else {
          // [0]最新 [2]买 [3]卖 [4]高 [5]低 [6]时间 [7]昨收 [8]开 [12]日期
          r = { last: fld(a, 0), prev_settle: fld(a, 7), open: fld(a, 8), high: fld(a, 4), low: fld(a, 5), time: a[6] || "", date: a[12] || "" };
        }
        const chg = r.last !== null && r.prev_settle ? E.pyRound(r.last - r.prev_settle, 3) : null;
        Object.assign(row, r, {
          chg: chg,
          chg_pct: chg !== null && r.prev_settle ? E.pyRound(chg / r.prev_settle * 100, 2) : null,
        });
      } else {
        row.last = null;
        row.chg_pct = null;
      }
      return row;
    });
  }

  /** 新浪 JSONP（=( [...] );）里的数组 */
  function parseJsonpArray(text) {
    const t = String(text);
    const i = t.indexOf("([");
    const j = t.lastIndexOf("])");
    if (i < 0 || j < i) return null;
    try {
      return JSON.parse(t.slice(i + 1, j + 1));
    } catch (e) {
      return null;
    }
  }

  /** 日线：d/o/h/l/c/v/p/s → date/open/high/low/close/volume/hold/settle */
  function parseDaily(text) {
    const arr = parseJsonpArray(text);
    if (!arr) return null;
    return arr.map(r => ({
      date: String(r.d).slice(0, 10),
      open: num(r.o), high: num(r.h), low: num(r.l), close: num(r.c),
      volume: num(r.v) || 0, hold: num(r.p) || 0, settle: num(r.s),
    }));
  }

  /**
   * 日线「今天这一根」出来的时候，新浪各个节点不是同时更新的：2026-12-16 收盘后每分钟看一次，甲醇 16:06 第一次出现，之后到 16:56
   * 在「有 / 没有这一根」之间翻了 20 多次（纯碱 16:46 ~ 16:55、原油 16:11 ~ 16:14；出现了的那一根本身每次都一样）。
   * 新拿到的日线比上次见过的还短（最后一根更早）→ 把上次见过、这次没有的那几根接在后面：已经见过的一根不再丢，
   * 「日线最后一根是哪天」不会来回跳（全品种合认定它决定要不要重做）。old 没给、或者不比新的长，原样给回 rows
   */
  function mergeDaily(rows, old) {
    if (!rows || !rows.length || !old || !old.length) return rows;
    const last = rows[rows.length - 1].date;
    if (old[old.length - 1].date <= last) return rows;
    return rows.concat(old.filter(r => r.date > last));
  }

  /** 分钟线：d/o/h/l/c/v/p → datetime/open/high/low/close/volume/position */
  function parseMinute(text) {
    const arr = parseJsonpArray(text);
    if (!arr) return null;
    return arr.map(r => ({
      datetime: String(r.d),
      open: num(r.o), high: num(r.h), low: num(r.l), close: num(r.c),
      volume: num(r.v), position: num(r.p),
    }));
  }

  /** 分钟线的时间标签（"2026-12-04 14:31:00"，北京时间）→ 毫秒。标签是这一分钟的结束时刻："14:31" 这一根覆盖 14:30:00–14:30:59 */
  function barLabelMs(s) {
    const m = String(s === undefined || s === null ? "" : s).match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/);
    return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) - 480 * 60000 : null;
  }

  /**
   * 按顺序试 K 线接口的几个前缀。fetchText(url) 取回正文；它抛的错带 status（上游答了话，只是状态码不对，比如旧地址
   * 下线后的 404）才换下一个前缀——502（外壳连不上）和没联网、超时不换，换了也是一样的结果，白等一轮。
   * 返回 { text, idx }：idx 是这次通了的那个前缀的序号，下次从它开始试。全都不通就抛最后那个错。
   */
  async function tryKline(fetchText, path, startIdx) {
    const n = KLINE_URLS.length;
    let last = null;
    for (let i = 0; i < n; i++) {
      const idx = ((startIdx | 0) + i + n) % n;
      try {
        return { text: await fetchText(KLINE_URLS[idx] + path), idx: idx };
      } catch (e) {
        last = e;
        if (!e || !e.status || e.status === 502) throw e;
      }
    }
    throw last;
  }

  // ------------------------------------------------------------ 交易时段（北京时间）

  /** 北京时间的「伪装本地时间」Date：它的 getHours()/getDay() 等读出来的就是北京墙上时间（手机时区未必是北京时间） */
  function bjDate(nowMs) {
    const now = nowMs === undefined ? Date.now() : nowMs;
    return new Date(now + (480 + new Date(now).getTimezoneOffset()) * 60000);
  }

  /** 某一节收市之后还按「盘面在动」处理的时长：最后一根分钟线、日线要趁这时候拿全 */
  const CLOSE_GRACE_MS = 5 * 60000;

  /**
   * 这个品种此刻的盘面状态。App 里「缓存多久过期、快照多久重算、失败了多久再试」都看它：
   *   "live"     交易时段里；
   *   "closing"  某一节刚收市不满 5 分钟——刚收那一刻新浪的最后一根线未必已经出来，趁这时候多拉几次；
   *   null       休市。
   * 原来看的是「大盘有没有开盘」：螺纹 23:00 收市后到 02:30 之间，只因为原油还在交易，页面开着就按交易中的节奏一直白算；
   * 反过来 15:00 收盘那一刻大盘标志已经落了，最后一根线要等半小时后才补上。
   * 判时段走的是导出表上的 domesticSessionActive——测试时把它换成恒真，这里也跟着变。
   */
  function sessionState(prefix, nightClose, nowMs) {
    const now = nowMs === undefined ? Date.now() : nowMs;
    if (api.domesticSessionActive(prefix, nightClose, now)) return "live";
    if (api.domesticSessionActive(prefix, nightClose, now - CLOSE_GRACE_MS)) return "closing";
    return null;
  }

  /** 各处缓存的保质期（毫秒），按盘面状态分：live 在交易 / closing 刚收市 5 分钟内 / closed 休市 */
  const TTL = {
    daily: { live: 10 * 60000, closing: 120000, closed: 6 * 3600000 },     // 刚收市那两分钟勤一点：日线最后一根（收盘价、结算价）这时候才齐
    minute: { live: 45000, closing: 45000, closed: 600000 },               // 休市后分钟线不再变，10 分钟换一次就够
    snap: { live: 60000, closing: 60000, closed: 30 * 60000 },             // 正在看的那个品种的快照
    snapBg: { live: 120000, closing: 120000, closed: 30 * 60000 },         // 后台补算（自选里别的品种）
  };
  /** 算失败之后隔多久再试：[算出来过（页面上还留着上一次的）, 从没算出来过（刚启动、网络慢，别让页面一直停在「分析中」）] */
  const RETRY = { live: [60000, 10000], closing: [60000, 10000], closed: [300000, 30000] };

  /** 今天的日线 bar 还没出来的期间，快照隔多久重算一次（重算就会去拉日线） */
  const DUE_MS = 10 * 60000;

  /**
   * 日线里该有的最后一根还没有。新浪的日线盘中最后一根一直是昨天，当天这一根要收盘之后才放出来（2026-12-07 周一 12:23 实测：
   * 上午成交 47 万手，日线最后一根还是 12-04）。条件：这个品种不在交易，行情里最后一笔成交落在它日盘最后一节里（螺纹 13:30 之后），
   * 日线最后一根的日期却比行情日期早。
   * 不会误判的几种：午间休市（最后一笔 11:30，日盘没完，本来就不该有今天这一根）；凌晨收盘的品种（最后一笔 02:30）；周末（行情日期是周五，
   * 日线里有周五）；节假日（行情日期是上一个交易日，日线里有那一天）。最后一笔成交在上午的冷门品种认不出来，那种只按保质期。
   */
  function dayBarDue(prefix, state, quote, daily) {
    if (state === "live" || !quote || !quote.date || !quote.time || !daily || !daily.length) return false;
    const hm = String(quote.time).split(":").map(Number);
    if (hm.length < 2 || !isFinite(hm[0]) || !isFinite(hm[1])) return false;
    const last = daySessions(prefix).slice(-1)[0];
    if (hm[0] * 60 + hm[1] < last[0]) return false;
    return String(daily[daily.length - 1].date).slice(0, 10) < String(quote.date).slice(0, 10);
  }

  /**
   * 一份缓存 / 快照是不是该重做了。kind = daily / minute / snap / snapBg；state = sessionState(...)；
   * ts = 它是什么时候做的（没有就传 undefined）；lastMs = 这个品种行情里最后一笔成交的时刻（不知道传 null）；due = dayBarDue(...)。
   * 三条规矩：①过了保质期；②品种休市了，可这份缓存比它行情里的「最后一笔成交」还早——那是收市之前做的，
   * 收盘那几根线没拿全，要做一次（哪怕是 App 刚回到前台、已经收市很久了）；③今天的日线 bar 还没出来：日线每次重算都重拉，
   * 快照 10 分钟重算一次（保质期 6 小时、半小时都是按「盘面不变了」定的，这时候盘面没变、数据源变了）。
   * 盘面在动时不按②③判（行情时间一直往前走，按它判就成了每次都重拉；盘中日线最后一根永远是昨天）；「最后一笔成交」比现在还晚的（数据源给了怪时间）也不按②判。
   */
  function cacheStale(kind, state, ts, lastMs, now, due) {
    if (ts === undefined || ts === null) return true;
    if (now - ts >= TTL[kind][state || "closed"]) return true;
    if (due && state !== "live" && kind !== "minute") return kind === "daily" || now - ts >= DUE_MS;
    return state === null && lastMs !== null && lastMs !== undefined && lastMs < now && ts < lastMs;
  }

  /** 算失败之后隔多久再试（hadSnap = 以前算出来过） */
  function retryWait(state, hadSnap) {
    return RETRY[state || "closed"][hadSnap ? 0 : 1];
  }

  /**
   * 收盘后「今天这一根」出来了、全品种合计还没到齐（getTotals 给的 tot 带 hold_ref = 上一版合计的最后一根是哪天）：把这一根先当没出来——
   * 日线、主力合约自己的日线只取到 hold_ref，合计接着用上一版，行情照成今天这一根接在后面（engine.withLiveBar，和盘中一个算法）。
   * 不这么做的话读数会掉回主连的口径——持仓分位、5 日持仓、资金状态全换成只有一个合约的——等各月份合约的日线到齐了再跳回来
   * （那一根出来之后还要摇摆近一个小时，见 mergeDaily）。
   * 只在「藏起来的正好是行情所在交易日这一根（quoteDay）、而且这一节已经收了」的时候这么做（dayBarDue）：日线比上一版合计多出好几根的
   * （好几天没开 App）、行情是夜盘的（开下来了、收了都一样——夜盘的行情属于下一个交易日，要藏的不是它那一根）、藏不了（截完不够 61 根）的，
   * 都返回 null，调用方照旧（合计也不给，按主连算）。quoteDay 得是行情所在的交易日（engine.tradingDayOf），不是行情里的日历日：
   * 甲醇 23:00 收市、半夜之前行情的日历日还是当天，按日历日比会把今天这一根藏起来、把夜盘的行情接在上一根后面，中间少一节
   */
  function holdDaily(prefix, state, quote, daily, ownRows, holdRef, quoteDay) {
    if (!holdRef || !quoteDay || !daily || !daily.length || !quote || !quote.date) return null;
    const day = r => String(r.date).slice(0, 10), today = String(quoteDay);
    if (!daily.every(r => day(r) <= holdRef || day(r) === today)) return null;
    const cut = daily.filter(r => day(r) <= holdRef);
    if (cut.length === daily.length || cut.length < 61 || !dayBarDue(prefix, state, quote, cut)) return null;
    const own = ownRows && ownRows.length ? ownRows.filter(r => day(r) <= holdRef) : null;
    return { daily: cut, own: own && own.length >= 25 ? own : null };
  }

  /** 刚开盘这几分钟不下「没开盘」的结论：行情慢半拍很正常 */
  const OPEN_GRACE_MS = 5 * 60000;

  /** 从 nowMs 所在的月份起，往后 12 个月：["2612", "2701", …]。认主力合约时候选的月份 */
  function candidateMonths(nowMs) {
    const d = bjDate(nowMs === undefined ? Date.now() : nowMs);
    const y = d.getFullYear(), m = d.getMonth();
    const out = [];
    for (let k = 0; k <= 12; k++) out.push(String((y + Math.floor((m + k) / 12)) % 100).padStart(2, "0") + String((m + k) % 12 + 1).padStart(2, "0"));
    return out;
  }

  /**
   * 连续合约（sym，如 "TA0"）此刻跟的是哪个月份合约，返回它的代码（如 "TA2703"）；对不上返回 null，不猜。
   * 依据：新浪的连续合约行情就是它背后那个合约的行情原样照抄，成交量、持仓量一模一样（2026-12-12 凌晨拿 61 个品种核过，61 个都对得上）。
   * quotes 必须是同一次请求里拿到的行情（成交量隔几秒就变，分两次拿就没法比），带着连续合约自己和 months 里的各个月份合约。
   * 认出它是为了取它自己的日线：价格的读数按那个合约自己的走势算，主连的日线在每次换月处接着两个合约的价差（engine.analyze）。
   */
  function pickDominant(quotes, sym, months) {
    const cont = quotes[sym];
    if (!cont || !(cont.position > 0) || cont.volume === null) return null;
    const pfx = String(sym).replace(/0$/, "");
    const hit = (months || []).find(mo => {
      const q = quotes[pfx + mo];
      return !!q && q.position === cont.position && q.volume === cont.volume;
    });
    return hit ? pfx + hit : null;
  }

  /**
   * 从 nowMs 所在的月份往前 4 个月、往后 12 个月：["2608", …, "2712"]。算全品种合计（持仓、成交）时取哪些月份合约的日线。
   * 往前：读数最多看 61 根日线，窗口最前面那几天的主力合约早就不交易了，它的日线还是要有（2026-12-15 拿 48 个品种最近 60 个交易日
   * 逐日数过：往前带 3 个月，所有读数和「全部月份」完全一样；带 2 个月，EC 的持仓总量在窗口头几天漏 17%）。第 4 个月留给春节那种
   * 窗口跨得最宽的时候。往后：+10 ~ +12 的合约平时只占全品种持仓 0.1%，最多的品种（黄金、豆粕、玉米）占到 3~4%
   */
  function totalMonths(nowMs) {
    const d = bjDate(nowMs === undefined ? Date.now() : nowMs);
    const y = d.getFullYear(), m = d.getMonth();
    const out = [];
    for (let k = -4; k <= 12; k++) out.push(String((y + Math.floor((m + k) / 12)) % 100).padStart(2, "0") + String(((m + k) % 12 + 12) % 12 + 1).padStart(2, "0"));
    return out;
  }

  /**
   * 全品种此刻的持仓、成交量：各月份合约行情里的持仓、成交加起来。refDate = 日线里最后一根走完的日期（"2026-12-15"）——
   * 行情日期比它早的合约不算：它们已经停止交易、进了交割，日线早就不出了，可行情里还挂着（2026-12-15 实测：低硫燃料油 2612、燃料油 2612
   * 的日线停在 11-30，行情里还各有 3,015 / 3,060 手持仓），算进去今天的合计就比昨天走完的合计多出这一截，读成「今日增仓」。
   * share = 持仓第二大的月份合约 ÷ 最大的那个（只有一个有持仓的合约是 null）：它大的时候主力自己的日内持仓变化里带着移仓（engine 的 second_share）。
   * second = 持仓第二大的那个月份合约的代码（null 同上）：日内八状态、15 分钟持仓按「主力 + 它」两个合约算，app.getMinute2 照它去取分钟线。
   * 一个有持仓的合约都没有返回 null
   */
  function sumMonths(quotes, pfx, months, refDate) {
    if (!quotes) return null;
    let pos = null, vol = null;
    const held = [];
    for (const mo of months || []) {
      const q = quotes[pfx + mo];
      if (!q || !(q.position > 0) || (refDate && String(q.date || "") < refDate)) continue;
      pos = (pos || 0) + q.position;
      vol = (vol || 0) + (q.volume || 0);
      held.push({ position: q.position, code: pfx + mo });
    }
    held.sort((a, b) => b.position - a.position || (b.code < a.code ? -1 : b.code > a.code ? 1 : 0));   // 持仓一样多时代码大的在前，和电脑版一个样
    return pos === null ? null : { position: pos, volume: vol, share: held.length > 1 ? held[1].position / held[0].position : null,
      second: held.length > 1 ? held[1].code : null };
  }

  /** 各月份合约的日线加成全品种合计：每个交易日一行 { date, hold, volume }，按日期升序，只留最后 70 个交易日（电脑版 _total_rows 逐行对应）。
   * 哪个合约哪一天没有线，持仓就沿用它上一根的、成交记 0。新浪的日线对成交稀少的合约会缺日子（2026-12-24 数过：48 个品种的 17 个月份合约，
   * 热卷 2708 最近 70 个交易日缺 26 天），缺的那天不一定没成交——这只是最近似：不加的话整份合计少它全部持仓，沿用上一根最多差它那一天的增减
   * （8 月中旬以来只缺一天的 432 处：误差中位是全品种持仓的 0.0007%，九成在 0.3% 以内、最大 0.68%；不加的话中位 0.013%）。
   * 上市之前的不算；停止交易之后（最后一根以后、行情日期又比 ref 早的，或者已经没有持仓的）也不算。以前是「没有线那天就不加」：合计的曲线上留着一个个小坑。
   * parts = [{ mo, rows }]（各月份合约的日线）；quotes = 认主力合约那批行情（判还在不在交易）；ref = 最后一根走完的日期（比它晚的线不算） */
  function totalRows(parts, quotes, pfx, ref) {
    const all = {}, mine = [];
    for (const x of parts || []) {
      if (!x) continue;
      const hold = {};
      for (const r of x.rows || []) if (!ref || r.date <= ref) hold[r.date] = [r.hold || 0, r.volume || 0];
      const ds = Object.keys(hold).sort();
      if (!ds.length) continue;
      for (const d of ds) all[d] = true;
      const q = quotes && quotes[pfx + x.mo];
      mine.push({ hold: hold, last: ds[ds.length - 1], alive: !!q && q.position > 0 && String(q.date || "") >= (ref || ds[ds.length - 1]) });
    }
    const days = Object.keys(all).sort(), by = {};
    for (const m of mine) {
      let cur = null;
      for (const d of days) {
        if (m.hold[d]) cur = m.hold[d];
        else if (!cur || (d > m.last && !m.alive)) continue;
        const t = by[d] || (by[d] = [0, 0]);
        t[0] += cur[0];
        t[1] += m.hold[d] ? cur[1] : 0;
      }
    }
    return days.slice(-70).map(date => ({ date: date, hold: by[date][0], volume: by[date][1] }));
  }

  /** 缺「今天这一根」的合约，此刻的持仓不到全品种的这么多：当它今天没成交（持仓沿用上一根），不作废整份合计 */
  const LACK_MAX_SHARE = 0.01;

  /**
   * 全品种合计的最后一根（ref 那一天）加全了没有。收盘后各月份合约的日线不是同时出的：主力合约有了今天这一根、别的月份还没有
   * （上面说的摇摆里，各合约又各走各的），加起来就少那几个合约——不查的话「今日持仓」凭空多出它们的持仓，这份合计还要落到本机用一整天。
   * 规矩：ref 的前一个交易日（prev）有线、行情日期不比 ref 早（还在交易）的合约，必须也有 ref 那一天的一根。
   * 前一天没有线的（刚上市的远月、早就停了的）、行情日期比 ref 早的（停止交易了）、没有行情可对的，都不算它。
   * 持仓不到全品种 1% 的也不算它——它这一天多半就是没成交、或者成交极少，日线缺这一根，持仓沿用上一根（totalRows）。2026-12-24 拿 48 个品种最近 70 个交易日数过：
   * 合计被作废 404 个品种·日（12%），98% 只是因为这么一个小合约——纯碱 2711 只有 64 手、两天没有线，整份合计作废，读数掉回主连的口径一整天。
   * parts = [{ mo, rows }]（各月份合约的日线，没上市的是 null）；quotes = 认主力合约那批行情。
   * 返回没凑齐的那个合约的代码；都齐了、或者没法判（没给 prev / quotes）返回 null
   */
  function totalsIncomplete(parts, pfx, ref, prev, quotes) {
    if (!ref || !prev || !quotes) return null;
    let live = 0;
    for (const code in quotes) {
      const q = quotes[code];
      if (code !== pfx + "0" && code.indexOf(pfx) === 0 && q.position > 0 && String(q.date || "") >= ref) live += q.position;
    }
    for (const x of parts || []) {
      const rows = x.rows || [];
      if (!rows.length || rows.some(r => r.date === ref) || !rows.some(r => r.date === prev)) continue;
      const q = quotes[pfx + x.mo];
      if (q && String(q.date || "") >= ref && !(live > 0 && q.position < live * LACK_MAX_SHARE)) return pfx + x.mo;
    }
    return null;
  }
  /** 行情是这么久之内拿到的，才拿它下结论 */
  const QUOTE_FRESH_MS = 90000;

  /** 某品种此刻所在那一节的开盘时刻（毫秒）；不在交易时段里返回 null。夜盘跨零点的品种，凌晨那一会儿的开盘时刻是前一天 21:00 */
  function sessionStartMs(prefix, nightClose, nowMs) {
    const now = nowMs === undefined ? Date.now() : nowMs;
    if (!api.domesticSessionActive(prefix, nightClose, now)) return null;
    const d = bjDate(now);
    const nm = d.getHours() * 60 + d.getMinutes();
    const dayStart = now - ((d.getHours() * 60 + d.getMinutes()) * 60 + d.getSeconds()) * 1000 - d.getMilliseconds();
    const ds = daySessions(prefix);
    for (let i = 0; i < ds.length; i++) if (nm >= ds[i][0] && nm < ds[i][1]) return dayStart + ds[i][0] * 60000;
    return nm >= 21 * 60 ? dayStart + 21 * 3600000 : dayStart - 3 * 3600000;
  }

  /**
   * 这一节到点了却没开盘。App 的时段表按星期算，不认节假日——元旦、春节那几天它照旧以为在交易：8 秒一刷、屏幕常亮、
   * 按交易中的节奏重算，顶栏写着「日盘交易中」；节前那天晚上没有夜盘，也会空刷一晚上。不塞一张每年要维护的节假日表，
   * 看行情自己认：按钟点该在交易，开盘已经超过 OPEN_GRACE_MS，可核心品种里没有一个的行情时间晚于这一节的开盘时刻
   * （交易日里行情时间每秒都在走；2026-12-07 13:32 实测六个核心品种都是 13:32:35）。
   * anchors = 核心品种的主连代码（每批行情都带着它们）；quotes = 这一批行情；qOkMs = 这批行情是什么时候拿到的。
   * 返回没开盘那一节的开盘时刻；null = 不下结论：没有品种在交易时段里 / 刚开盘不满 5 分钟 / 行情不是刚拿的（断网、刚回到前台，
   * 这种由 app.js 沿用上一次的结论）/ 有一个品种的行情里已经有这一节的新成交 / 行情里缺了某个在交易的品种。
   */
  function sessionNotOpen(anchors, nightClose, quotes, qOkMs, nowMs) {
    const now = nowMs === undefined ? Date.now() : nowMs;
    if (!anchors || !anchors.length || !(qOkMs > 0) || now - qOkMs > QUOTE_FRESH_MS) return null;
    let miss = null;
    for (let i = 0; i < anchors.length; i++) {
      const sym = anchors[i];
      const start = sessionStartMs(String(sym).replace(/\d+$/, ""), nightClose, now);
      if (start === null) continue;
      if (now - start < OPEN_GRACE_MS) return null;
      const q = quotes[sym];
      const last = q && q.date && q.time ? barLabelMs(q.date + " " + q.time) : null;
      if (last === null) return null;
      if (last >= start - 60000) return null;
      if (miss === null || start < miss) miss = start;
    }
    return miss;
  }

  /**
   * 把上一次的结论和这一批行情合成现在该用的结论（app.js 每次把返回值存下来当上一次）：
   *   这批行情能下结论 → 就用它；行情是新拿的、却下不了结论（已经有新成交 / 刚开盘 / 没有品种在交易）→ 上一次的结论作废；
   *   行情不是刚拿的（断网、刚回到前台）→ 只要还是同一节，沿用上一次的，换了另一节就不沿用。
   */
  function notOpenNow(prev, anchors, nightClose, quotes, qOkMs, nowMs) {
    const now = nowMs === undefined ? Date.now() : nowMs;
    const r = sessionNotOpen(anchors, nightClose, quotes, qOkMs, now);
    if (r !== null) return r;
    if (qOkMs > 0 && now - qOkMs <= QUOTE_FRESH_MS) return null;
    const same = prev && anchors.some(s => sessionStartMs(String(s).replace(/\d+$/, ""), nightClose, now) === prev);
    return same ? prev : null;
  }

  /** 没有夜盘的品种前缀。电脑版的 _NIGHT_CLOSE 表里它们是 null，随 data.json 导出；这里管的是表里没有的情况 */
  const NO_NIGHT = ["IF", "IH", "IC", "IM", "T", "TF", "TS", "TL"];

  /**
   * 日盘各节 [开始, 结束)，北京时间的分钟数。2026-12-06 拿 71 个品种的真实分钟线核过：商品期货都是三节；
   * 股指 09:30 开、小节不休息、15:00 收；国债 T/TF/TS 09:15 开、13:00 开、15:15 收，TL 09:30 开（按合约页的交易时间——
   * 国债 09:15 开盘那一刻新浪的分钟线还没开始给线，第一根是 09:31）。
   */
  const COMMODITY_DAY = [[540, 615], [630, 690], [810, 900]];
  function daySessions(prefix) {
    if (prefix === "IF" || prefix === "IH" || prefix === "IC" || prefix === "IM") return [[570, 690], [780, 900]];
    if (prefix === "T" || prefix === "TF" || prefix === "TS") return [[555, 690], [780, 915]];
    if (prefix === "TL") return [[570, 690], [780, 915]];
    return COMMODITY_DAY;
  }

  /** 夜盘收盘钟点（分钟）：原油/黄金/白银 02:30，部分金属 01:00，多数 23:00；无夜盘的品种为 null */
  function nightCloseMin(prefix, nightClose) {
    if (nightClose && Object.prototype.hasOwnProperty.call(nightClose, prefix)) return nightClose[prefix];
    if (NO_NIGHT.includes(prefix)) return null;
    return 23 * 60;
  }

  /** 单品种是否在其交易时段（日盘按品种分节 + 按品种分档的夜盘） */
  function domesticSessionActive(prefix, nightClose, nowMs) {
    const d = bjDate(nowMs);
    const wd = (d.getDay() + 6) % 7;
    const nm = d.getHours() * 60 + d.getMinutes();
    if (wd <= 4) {
      const ds = daySessions(prefix);
      for (let i = 0; i < ds.length; i++) if (nm >= ds[i][0] && nm < ds[i][1]) return true;
    }
    const close = nightCloseMin(prefix, nightClose);
    if (close === null) return false;
    if (close > 21 * 60) return wd <= 4 && nm >= 21 * 60 && nm < close;
    if (wd <= 4 && nm >= 21 * 60) return true;
    return nm < close && (wd === 5 || (wd >= 1 && wd <= 4));
  }

  /**
   * 剔掉分钟线里不在交易时段的 bar（和电脑版 _drop_off_session 同一个规矩）。
   * 起因是个每周都来的毛病：新浪给 12 个夜盘跨零点的品种（铜、铝、锌、铅、镍、锡、不锈钢、国际铜、氧化铝、黄金、白银、原油）
   * 把周五夜盘 23:59–24:00 那一根真实 bar 标成「下周一 00:00:00」，排在整段最后（2026-12-05 铜连续：开 93630 收 93660
   * 持仓 195620，正好接在周四 23:59 收 93620 和 00:01 开 93650 之间）。周六凌晨到周一早上它就是「最新一根」——日内读数
   * 凭空多出一根跳水（94210 → 93660）和「增仓下行」，到价提醒补查也可能被它误触；周一开盘后留在序列中间，被算进当天的 bar。
   * bar 标的是它结束的时刻，判「在不在时段里」用它最后一分钟的中点。例外只给最后一根：它可能正在形成，新浪要是按开始的
   * 钟点标（09:00），中点会落在开盘前——它标的那个时刻正好是某一节开盘的，就留着。认不出时间的 bar 也剔掉。
   */
  function dropOffSession(rows, prefix, nightClose) {
    if (!rows || !rows.length) return rows;
    const lastMinOk = r => {
      const ms = barLabelMs(r.datetime);
      return ms !== null && domesticSessionActive(prefix, nightClose, ms - 30000);
    };
    const cut = rows.findIndex(r => !lastMinOk(r));
    if (cut < 0) return rows;
    const out = rows.slice(0, cut);
    for (let i = cut; i < rows.length; i++) {
      const r = rows[i];
      if (lastMinOk(r)) { out.push(r); continue; }
      if (i === rows.length - 1) {                      // 正在形成的第一根：标的是开盘那一刻
        const ms = barLabelMs(r.datetime);
        if (ms !== null && domesticSessionActive(prefix, nightClose, ms) && !domesticSessionActive(prefix, nightClose, ms - 1000)) out.push(r);
      }
    }
    return out;
  }

  /** 大盘时段状态（电脑版 _market_session 的简化模型） */
  function marketSession(nowMs) {
    const d = bjDate(nowMs);
    const wd = (d.getDay() + 6) % 7;
    const h = d.getHours(), m = d.getMinutes();
    const until = (dayOffset, hh, mm) => {
      const x = new Date(d.getTime());
      x.setDate(x.getDate() + dayOffset);
      x.setHours(hh, mm, 0, 0);
      return x.getTime() - d.getTime();
    };
    const pack = (state, label, ms, nextLabel) => ({ state: state, label: label, nextLabel: nextLabel, countdown_s: Math.max(0, Math.floor(ms / 1000)) });
    // 夜盘零点前后的尾巴：23 点以后金属到 01:00、黄金白银原油到 02:30 还在走；周五夜盘归下周一的交易日，周六凌晨照走。
    // 以前一到 23 点、过了 01 点就写「休市」，那几个小时里黄金、原油明明还在走
    //（2026-12-08 周二 01:31 在内置浏览器里看原油实盘，顶栏写着「凌晨休市」）
    const afterTradingNight = wd >= 1 && wd <= 5;                   // 周二到周六的凌晨，接着前一个交易日的夜盘
    if (h >= 23 || h < 3) {
      if ((h < 1 && afterTradingNight) || (h >= 23 && wd <= 4)) return pack("night", "夜盘跨零点", until(h >= 23 ? 1 : 0, 1, 0), "夜盘收盘 01:00");
      if (afterTradingNight && (h < 2 || (h === 2 && m < 30))) return pack("night", "夜盘后半段", until(0, 2, 30), "夜盘收盘 02:30");
      if (wd === 5 || wd === 6) return pack("closed", "周末休市", until(wd === 5 ? 2 : 1, 9, 0), "周一日盘 09:00");   // 周六 02:30 以后、周日
      if (afterTradingNight) return pack("closed", "凌晨休市", until(0, 9, 0), "日盘 09:00");
      return pack("closed", "隔夜休市", until(0, 9, 0), "日盘 09:00");                                              // 周一凌晨
    }
    if (wd === 5 || wd === 6) return pack("closed", "周末休市", until(wd === 5 ? 2 : 1, 9, 0), "周一日盘 09:00");
    if (h >= 21) return wd === 4 ? pack("night", "夜盘交易中", until(3, 9, 0), "周一日盘 09:00") : pack("night", "夜盘交易中", until(1, 9, 0), "日盘 09:00");
    if (h < 9) return pack("closed", "盘前", until(0, 9, 0), "日盘 09:00");
    if (h === 9 || (h === 10 && m < 15)) return pack("day", "日盘交易中", until(0, 10, 15), "小节休息 10:15");
    if (h === 10 && m < 30) return pack("break", "小节休息", until(0, 10, 30), "日盘 10:30");
    if (h === 10 || (h === 11 && m < 30)) return pack("day", "日盘交易中", until(0, 11, 30), "午间休市 11:30");
    if (h === 11 || h === 12 || (h === 13 && m < 30)) return pack("break", "午间休市", until(0, 13, 30), "日盘 13:30");
    if (h === 13 || h === 14) return pack("day", "日盘交易中", until(0, 15, 0), "收盘 15:00");
    return pack("closed", "已收盘", until(h < 21 ? 0 : 1, 21, 0), "夜盘 21:00");
  }

  /**
   * 顶栏胶囊上的字（marketSession 的结果 → 一句话）。离下一个钟点两小时以内报倒计时（「已收盘 · 28:05 后夜盘」），和以前一样；
   * 再远就只说几点开（「周末休市 · 周一 09:00 开盘」）——「周末休市 · 40:42:26 后周一日盘」既看不懂，窄屏上还被截断
   * （2026-12-26 周六在内置浏览器里看到的）。夜盘交易中只说「夜盘交易中」：各品种收得不一样（23 点 / 01:00 / 02:30），不说下一个钟点
   */
  function sessionPill(s) {
    const t = s.countdown_s || 0, next = s.nextLabel || "";
    if (!t) return s.label;
    if (t < 7200) {
      const h = Math.floor(t / 3600), m = Math.floor(t % 3600 / 60), sec = t % 60;
      return s.label + " · " + (h ? h + ":" + String(m).padStart(2, "0") + ":" + String(sec).padStart(2, "0") : m + ":" + String(sec).padStart(2, "0"))
        + " 后" + next.replace(/ [0-9:]+$/, "");
    }
    if (s.state === "night") return s.label;
    const time = (next.match(/[0-9]{1,2}:[0-9]{2}/) || [""])[0], day = (next.match(/^周[一二三四五六日]/) || [""])[0];
    return s.label + " · " + (day ? day + " " : "") + time + (/收盘/.test(next) ? " 收" : " 开盘");
  }

  const api = {
    HQ_URL: HQ_URL,
    INTL_LIST: INTL_LIST,
    KLINE_URLS: KLINE_URLS,
    DAY_PATH: DAY_PATH,
    MIN_PATH: MIN_PATH,
    SINA_REFERER: SINA_REFERER,
    num: num,
    parseHq: parseHq,
    parseIntl: parseIntl,
    parseDaily: parseDaily,
    parseMinute: parseMinute,
    tryKline: tryKline,
    barLabelMs: barLabelMs,
    bjDate: bjDate,
    daySessions: daySessions,
    nightCloseMin: nightCloseMin,
    domesticSessionActive: domesticSessionActive,
    sessionState: sessionState,
    dayBarDue: dayBarDue,
    cacheStale: cacheStale,
    retryWait: retryWait,
    holdDaily: holdDaily,
    OPEN_GRACE_MS: OPEN_GRACE_MS,
    candidateMonths: candidateMonths,
    pickDominant: pickDominant,
    totalMonths: totalMonths,
    sumMonths: sumMonths,
    totalRows: totalRows,
    mergeDaily: mergeDaily,
    totalsIncomplete: totalsIncomplete,
    QUOTE_FRESH_MS: QUOTE_FRESH_MS,
    sessionStartMs: sessionStartMs,
    sessionNotOpen: sessionNotOpen,
    notOpenNow: notOpenNow,
    dropOffSession: dropOffSession,
    marketSession: marketSession,
    sessionPill: sessionPill,
  };
  return api;
});
