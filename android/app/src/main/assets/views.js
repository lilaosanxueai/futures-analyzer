/*
 * 散户之盾 · 手机独立版 —— 页面渲染（纯模板函数，不碰网络、不改状态）
 * 由 app.js 调用：SzdViews(helpers).market() / signals() / redline() / sheet() ...
 * 所有来自网络、模型、本地存储的文字都先过 esc()；宽度之类的样式用 data-w 由 app.js 事后设置（CSP 不允许内联 style）。
 */
(function () {
  "use strict";
  window.SzdViews = function (h) {
    const { st, S, G, esc, cls, fmtPrice, pctTxt, num, yuan, fmtWan, pfxOf, dirChip, symName, verdictOf } = h;

    const sgnTxt = v => (v > 0 ? "+" : "") + String(v);
    function fmtDur(ms) {
      const t = Math.max(0, Math.floor(ms / 1000));
      const hh = Math.floor(t / 3600), mm = Math.floor(t % 3600 / 60), ss = t % 60;
      return (hh ? hh + ":" + String(mm).padStart(2, "0") : mm) + ":" + String(ss).padStart(2, "0");
    }
    const redConst = (k, d) => (st.redline && st.redline.consts && st.redline.consts[k]) || d;
    const discOf = k => (st.redline && st.redline.discipline && Number(st.redline.discipline[k])) || 0;

    // ---------------------------------------------------------------- 手里的单（手动登记）

    /** 现价离止损价还有几点：没写止损、没行情、已经到了都没有（返回 null） */
    const distToStop = (p, q) => (!p.stop || !q || q.last === null || q.last === undefined || G.stopHit(p, q)) ? null
      : Math.round((p.dir === "long" ? q.last - p.stop : p.stop - q.last) * 100) / 100;

    /**
     * 持仓行里关于止损的那半句：没写 / 没行情时只写价位 / 到了（红底）/ 还差几点。
     * hook 传了就把点数包进 data-f 留给 app.js 原地更新（这时 vol === false 的那次渲染里留空，不然比不出页面变没变）。
     * 前半句是个按钮：点开就地补 / 改止损价（正在改的那一笔不画成按钮，表单就在那一行下面）。
     */
    function stopLine(p, q, hit, hook, vol) {
      const edit = txt => st.editStopId === p.id ? txt : `<button type="button" class="linkbtn" data-act="editstop" data-id="${esc(p.id)}">${txt} ✎</button>`;
      if (!p.stop) return edit('<b class="nostop">没写止损</b> · 补一个');
      if (hit) return `<span class="stophit">止损价到了（${esc(String(p.stop))}）</span>${edit("改")}`;
      const head = edit("止损 " + esc(String(p.stop)));
      const d = distToStop(p, q);
      if (d === null) return head;
      return `${head} · 还差 ${hook ? `<i data-f="${hook}">${vol === false ? "" : esc(String(d))}</i>` : esc(String(d))} 点`;
    }

    /** 「这单最多亏多少元」的三个快捷档位（元，整个仓位）。只是帮你把金额换算成价位，不是从成交里统计出来的数 */
    const STOP_LOSSES = [100, 200, 300];

    /**
     * 这个品种的价格位数：看最近的价（行情 + 分钟线 + 日线）里带小数最多的那个，不只看最新价——
     * 原油最新价落在整数上的那一会儿，558.9 会被四舍五入成 559（等于现价）
     */
    function decOf(sym) {
      const C = window.SzdChart;
      if (!C) return 2;
      const m = st.min && st.min[sym], c = st.snaps && st.snaps[sym];
      return C.priceDecimals(st.quotes[sym] || null, m ? m.rows : null, c ? c.daily : null);
    }

    /** 这单最多亏 loss 元时的止损价；没有行情 / 乘数算不出（返回 null） */
    function stopHint(dir, lots, sym, loss, last, mult) {
      return G.stopFor(loss, dir, last, mult, lots, decOf(sym));
    }

    /** 档位上的止损价照这个品种的位数写（原油的 560.0 不写成 560）；没有就是 -- */
    const hintTxt = (v, sym) => (v === null || v === undefined ? "--" : window.SzdChart ? window.SzdChart.fmtP(v, decOf(sym)) : String(v));

    /**
     * 快捷档位的按钮：点一下把反推出来的止损价填进 target 指的那个输入框（app.js 处理）。
     * 价格跟着行情变——在品种页里走 data-f 原地更新（vol === false 的那次渲染里留空）；行情页每次整块重画，不用留。
     */
    function stopChips(target, dir, lots, sym, vol, hookPrefix) {
      const last = st.quotes[sym] && st.quotes[sym].last, mult = st.data.multiplier[pfxOf(sym)] || null;
      if (!(last > 0) || !mult) return "";
      return `<div class="presets stopchips" data-target="${esc(target)}"><span class="muted small">不知道写哪？按这单最多亏：</span>${STOP_LOSSES.map(n =>
        `<button type="button" class="smallbtn" data-loss="${n}">${n} 元 → <span data-f="${hookPrefix}-${n}">${vol === false ? "" : esc(hintTxt(stopHint(dir, lots, sym, n, last, mult), sym))}</span></button>`).join("")}</div>`;
    }

    /** 快捷档位上跟着行情变的那几个价格（给 app.js 原地更新用） */
    function stopChipFields(dir, lots, sym, hookPrefix) {
      const last = st.quotes[sym] && st.quotes[sym].last, mult = st.data.multiplier[pfxOf(sym)] || null;
      if (!(last > 0) || !mult) return [];
      return STOP_LOSSES.map(n => ({ f: hookPrefix + "-" + n, base: "", text: hintTxt(stopHint(dir, lots, sym, n, last, mult), sym), cls: "" }));
    }

    /** 补 / 改止损价的小表单：出现在那一行下面（行情页的持仓行和品种页的持仓条共用一份） */
    function stopEditBlock(p, vol) {
      const q = st.quotes[p.sym];
      return `<form class="stopedit" data-form="stop" data-id="${esc(p.id)}">
          <div class="row"><span class="muted small">${p.dir === "long" ? "多单" : "空单"}的止损</span>
            <input name="stop" autocomplete="off" inputmode="decimal" value="${p.stop ? esc(String(p.stop)) : ""}" placeholder="${q && q.last ? (p.dir === "long" ? "低于" : "高于") + "现价 " + esc(String(q.last)) : "止损价"}">
            <button type="submit" class="primary smallbtn">保存</button><button type="button" class="smallbtn" data-act="cancelstop">取消</button></div>
          ${stopChips("stop-" + p.id, p.dir, p.lots || 1, p.sym, vol, "esug-" + p.id)}</form>`;
    }

    /** 持仓行里「N 手 @价」那半句：是个按钮，点开改这一笔（正在改的那一笔不画成按钮） */
    function lotsLine(p) {
      const txt = (p.lots || 1) + " 手 @" + esc(String(p.price));
      return st.editPosId === p.id ? `<span class="code">${txt}</span>`
        : `<button type="button" class="linkbtn codelink" data-act="editpos" data-id="${esc(p.id)}" aria-label="改这一笔">${txt} ✎</button>`;
    }

    /**
     * 改这一笔的小表单（开仓价、手数、方向），出现在那一行下面。打了一半的字记在 st.posDraft 里，
     * 自动刷新重画时照着它填回去（和自检的止损框同一个办法）。最底下是「删除这笔登记」：要点两下才删。
     */
    function posEditBlock(p) {
      const d = st.posDraft || { price: String(p.price), lots: String(p.lots || 1), dir: p.dir };
      const dirBtn = (v, txt) => `<button type="button" class="smallbtn dirbtn${d.dir === v ? " on" : ""}" data-pdir="${v}">${txt}</button>`;
      return `<form class="stopedit posedit" data-form="pos" data-id="${esc(p.id)}">
          <div class="row"><span class="muted small">开仓价</span><input name="price" autocomplete="off" inputmode="decimal" value="${esc(d.price)}">
            <span class="muted small">手数</span><input name="lots" autocomplete="off" inputmode="numeric" value="${esc(d.lots)}"></div>
          <div class="row"><span class="muted small">方向</span>${dirBtn("long", "做多")}${dirBtn("short", "做空")}
            <button type="submit" class="primary smallbtn">保存</button><button type="button" class="smallbtn" data-act="canceleditpos">取消</button></div>
          <button type="button" class="smallbtn danger" data-act="delpos">${st.delPosId === p.id ? "真的删除？再点一次" : "删除这笔登记"}</button>
          <div class="muted small">登记晚了、手数或方向点错了，在这里改。删除 = 这笔根本没开过，不留任何记录；开过的单请用「已平」。</div>
        </form>`;
    }

    function positionsCard() {
      const b = st.book;
      if (!b) return "";
      const open = b.open || [], closed = b.closed || [];
      const now = Date.now();
      const day = G.tradingDay(now);
      // 今天了结的按平仓时间算（和「今天最多亏」同一个口径）：昨天开的、今天平的也算今天
      const doneToday = closed.filter(x => typeof x.closeTs === "number" && G.tradingDay(x.closeTs) === day);
      const cut = redConst("hold_cut_min", 30);
      if (!open.length && !doneToday.length && !st.note && !st.noteUndo) return "";
      let html = `<div class="card"><div class="cardtitle">手里的单 <span class="tag">手动登记，不是期货通的真实持仓</span></div>`;
      for (const p of open) {
        const name = symName(p.sym);
        const q = st.quotes[p.sym];
        const mult = st.data.multiplier[pfxOf(p.sym)] || null;
        const calc = q && q.last ? G.closeCalc(p, q.last, mult, now) : null;
        const held = now - p.ts;
        const late = held >= cut * 60000;
        const hit = G.stopHit(p, q);   // 止损价被打到了：这一行直接标出来，不用等顶部横幅
        if (st.closeId === p.id) {
          html += `<form class="row closing" data-form="close" data-id="${esc(p.id)}"><span class="muted small">${esc(name)}${p.dir === "long" ? "多" : "空"}平在</span>
            <input name="exit" autocomplete="off" inputmode="decimal" value="${q && q.last ? esc(String(q.last)) : ""}" placeholder="平仓价">
            <button type="submit" class="primary smallbtn">确认</button><button type="button" class="smallbtn" data-act="cancelclose">取消</button></form>`;
          continue;
        }
        const pnl = calc
          ? `<div class="${cls(calc.pts)}">${calc.pts === 0 ? "0" : esc(sgnTxt(calc.pts))} 点</div>
             <div class="muted small ${cls(calc.yuan || 0)}">${calc.yuan === null ? "这个品种没有乘数，算不出金额" : esc(yuan(calc.yuan))}</div>`
          : '<div class="muted small">没有行情</div>';
        html += `<div class="posrow${late ? " late" : ""}${hit ? " hitstop" : ""}" data-id="${esc(p.id)}">
          <div class="l"><b>${esc(name)}</b><span class="chip ${p.dir === "long" ? "up" : "down"}">${p.dir === "long" ? "多" : "空"}</span>${lotsLine(p)}
            <div class="muted small">${stopLine(p, q, hit)} · 已拿 <span class="elapsed${late ? " late" : ""}">${fmtDur(held)}</span></div></div>
          <div class="r">${pnl}</div>
          <button class="smallbtn" data-act="close" data-id="${esc(p.id)}">已平</button>
        </div>${st.editStopId === p.id ? stopEditBlock(p, true) : ""}${st.editPosId === p.id ? posEditBlock(p) : ""}`;
      }
      const dmax = discOf("daily_max_trades");
      const openedToday = G.posSummary(b, "", "", now).openedToday;
      const known = doneToday.filter(x => x.yuan !== null && x.yuan !== undefined);
      let foot = "";
      if (dmax > 0) foot += `今天已开 <b class="${openedToday >= dmax ? "up" : ""}">${openedToday}</b> 笔（你定的上限 ${dmax} 笔）`;
      const sum = known.reduce((a, x) => a + x.yuan, 0);
      if (doneToday.length) {
        foot += (foot ? "；" : "") + `已了结 ${doneToday.length} 笔` + (known.length ? `，合计 <b class="${cls(sum)}">${esc(yuan(sum))}</b>（不含手续费）` : "");
      }
      // 手机上设了「今天最多亏」：今天的合计（了结 + 手里的浮动）和线摆出来，到了标红
      const ls = G.lossState(b, st.rules, now, { multOf: s => st.data.multiplier[pfxOf(s)] || null, quotes: st.quotes, stopDay: st.stopDay });
      if (ls) {
        const total = `今天合计 <b class="${cls(ls.total)}">${esc(yuan(ls.total))}</b>` + (ls.floatingN ? `（了结 ${esc(yuan(ls.realized))} + 浮动 ${esc(yuan(ls.floating))}）` : "");
        foot += (foot ? "；" : "") + (ls.hit ? `<span class="stophit">已到停手线 ${esc(yuan(-ls.cap))}</span>（${total}）` : `${total}，停手线 ${esc(yuan(-ls.cap))}`);
      }
      if (foot && (b.closed || []).length) foot += "；全部记录在「红线」页";
      if (foot) html += `<div class="muted small foot">${foot}</div>`;
      // 刚了结的那一笔，30 秒内（这条提示还在的时候）可以撤销
      if (st.note || st.noteUndo) html += `<div class="small posnote">${esc(st.note)}${st.noteUndo ? ' <button type="button" class="linkbtn" data-act="undo-close">撤销</button>' : ""}</div>`;
      html += `</div>`;
      return html;
    }

    const badgeOf = sym => {
      const v = verdictOf(sym);
      if (v && v.verdict === "停") return `<span class="badge stop">禁开仓</span>`;
      if (v && v.verdict === "减") return `<span class="badge warn">手数减半</span>`;
      return "";
    };

    /** 顶部常驻的红线条：只列数据站得住的几条 */
    function redlineStrip() {
      const r = st.redline;
      if (!r) return "";
      const flaws = (r.flaws || []).map(f => f.name);
      const parts = [];
      if (flaws.includes("叠加同向仓位")) parts.push(`同品种同向最多 ${r.consts.stack_limit} 笔`);
      if (flaws.includes("拿得越久越亏")) parts.push(`拿过 ${r.consts.hold_cut_min} 分钟没走出来就离场`);
      const stops = Object.keys(r.symbols || {}).filter(s => r.symbols[s].verdict === "停").map(s => pfxOf(s));
      if (stops.length) parts.push(`${stops.join("/")} 禁开仓`);
      const hours = (r.bad_hours || []).map(x => x.hour + ":00");
      if (hours.length) parts.push(`${hours.join("/")} 能不开就不开`);
      return parts.length
        ? `<div class="strip"><b>红线</b>（你 ${r.based_on} 笔真实成交里统计上站得住的）：${esc(parts.join(" · "))}</div>`
        : "";
    }

    // ---------------------------------------------------------------- 行情

    /** 这份分析是不是旧的：正在交易、好几分钟没重算、K 线这会儿拿不到（判定在 guard.staleAnalysis，和 app.js 同一个口径） */
    const isOldAnalysis = (sym, c) => !!(c && G && st.data && G.staleAnalysis({
      snapTs: c.ts, kFailTs: st.kFail ? st.kFail.ts : 0,
      active: S.domesticSessionActive(pfxOf(sym), st.data.night_close),
    }));

    /** 5 日持仓是不是因为刚换月不比：主连的日线换成现在这个合约还不满 5 根（engine.analyze 的 roll_bars），6 个点里还有老合约的。
     *  持仓按全品种合计算的时候（capital.total）没有这一跳，不暂停 */
    const oiPaused = s => !s.capital.total && s.roll_bars !== null && s.roll_bars !== undefined && s.roll_bars < 5;

    /**
     * 行情卡上会变的字段。整卡渲染和 app.js 的原地更新共用这一份：刷新时只改这些文字，不重建卡片
     * （每 8 秒把列表重建一次会打断手指的惯性滚动，看着也闪）。
     */
    function marketFields(sym) {
      const q = st.quotes[sym], c = st.snaps[sym];
      const f = { name: (q && q.name) || symName(sym), cap: q ? "分析中…" : "等待行情…", pct60: 50, pct60Txt: "", chip: "" };
      if (!q && (st.qMissing || []).includes(sym)) f.cap = "没有行情，代码可能不对";
      // 算不出来就写原因（app.js 记在 st.snapErr 里的「算不出来：…」），别一直写着「分析中…」
      else if (!c && q && (st.snapErr || {})[sym]) f.cap = st.snapErr[sym];
      if (c) {
        const pct60 = c.snap.trend.pct60;
        f.cap = "资金 " + (c.snap.capital.state5 || (oiPaused(c.snap) ? "换月中，暂不比" : "数据不足")) + (isOldAnalysis(sym, c) ? "（旧的）" : "");
        f.pct60 = pct60 === null ? 50 : pct60;
        f.pct60Txt = "60日 " + (pct60 === null ? "—" : num(pct60) + "%") + "分位";
        f.chip = dirChip(c.sig.direction);
      }
      f.last = q ? fmtPrice(q.last) : "—";
      f.pct = q ? pctTxt(q.change_pct) : "";
      f.pxCls = "px " + cls(q && q.change);
      // 名称跟着涨跌变色（主流行情软件的习惯）；开/高/低相对昨结变色
      const vs = v => (q && q.prev_settle && v !== null && v !== undefined) ? cls(v - q.prev_settle) : "";
      f.nameCls = q ? cls(q.change) : "";
      f.open = fmtPrice(q && q.open); f.openCls = vs(q && q.open);
      f.high = fmtPrice(q && q.high); f.highCls = vs(q && q.high);
      f.low = fmtPrice(q && q.low); f.lowCls = vs(q && q.low);
      f.vol = fmtWan(q && q.volume);
      f.oi = fmtWan(q && q.position);
      // 这个品种有没有手里登记的单、有没有到价提醒：卡片名字旁边的小标记
      f.posN = ((st.book && st.book.open) || []).filter(p => p.sym === sym).length;
      f.alN = ((st.alerts || []).filter(a => a.sym === sym)).length;
      return f;
    }

    function quoteCard(sym) {
      const f = marketFields(sym);
      const active = S.domesticSessionActive(pfxOf(sym), st.data.night_close);
      return `<div class="card qcard${active ? "" : " idle"}" data-sym="${esc(sym)}">
        <div class="q1">
          <div class="nm"><b data-f="name" class="${f.nameCls}">${esc(f.name)}</b><span class="code">${esc(sym)}</span>${badgeOf(sym)}<span class="mk pos" data-f="mkpos"${f.posN ? "" : " hidden"}>持仓</span><span class="mk al" data-f="mkal"${f.alN ? "" : " hidden"}>提醒</span></div>
          <div class="${f.pxCls}" data-f="pxwrap"><span data-f="last">${esc(f.last)}</span><small data-f="pct">${esc(f.pct)}</small></div>
        </div>
        <div class="row2">
          <span class="lab" data-f="cap">${esc(f.cap)}</span>
          ${st.snaps[sym] ? `<span class="pos"><i data-w="${f.pct60}"></i></span><span class="lab" data-f="pct60">${esc(f.pct60Txt)}</span><span data-f="chip">${f.chip}</span>` : ""}
        </div>
        <div class="row3">
          <span>开<i data-f="open" class="${f.openCls}">${esc(f.open)}</i></span>
          <span>高<i data-f="high" class="${f.highCls}">${esc(f.high)}</i></span>
          <span>低<i data-f="low" class="${f.lowCls}">${esc(f.low)}</i></span>
          <span>量<i data-f="vol">${esc(f.vol)}</i></span>
          <span>仓<i data-f="oi">${esc(f.oi)}</i></span>
        </div>
      </div>`;
    }

    /** 行情页底部那行状态（更新时间等），纯文字 */
    function marketStatus() {
      const n = st.watch.filter(s => st.quotes[s]).length;
      const upd = st.qTs ? "更新于 " + hhmmss(st.qTs) : "还没拿到行情";
      return (n ? `行情 ${n} 个品种 · ` : "") + upd + " · 新浪公开接口，约 3–5 秒延迟" + (st.data.exported_at ? " · 引擎同步于 " + st.data.exported_at : "");
    }

    const INTL_SHORT = { WTI: "WTI", BRENT: "布伦特", GOLD: "黄金", DXY: "美元" };

    /** 市场概览：核心品种的涨跌榜 + 外盘。只要行情，不需要快照；点一下就进那个品种的页面 */
    function movers() {
      const rows = (st.data.core_varieties || []).map(p => p + "0").map(s => st.quotes[s])
        .filter(q => q && q.change_pct !== null && q.change_pct !== undefined).sort((a, b) => b.change_pct - a.change_pct);
      const intl = (st.intl || []).filter(x => x.last !== null && x.chg_pct !== null && x.chg_pct !== undefined)
        .map(x => `<span class="il ${cls(x.chg_pct)}">${esc(INTL_SHORT[x.symbol] || x.name)} ${esc(pctTxt(x.chg_pct))}</span>`).join("");
      if (!rows.length && !intl) return "";
      const chip = q => `<button class="mv ${cls(q.change)}" data-sym="${esc(q.symbol)}"><b>${esc(q.name)}</b>${esc(pctTxt(q.change_pct))}</button>`;
      const up = rows.filter(q => q.change > 0).slice(0, 5);
      const down = rows.filter(q => q.change < 0).slice(-5).reverse();
      const row = (lab, clsName, list) => `<div class="mvrow"><span class="mvlab ${clsName}">${lab}</span>` +
        (list.length ? list.map(chip).join("") : '<span class="muted small">没有</span>') + `</div>`;
      return `<div class="mvhead"><b>市场概览</b><span class="muted small">${rows.length ? "内盘 " + rows.length + " 个品种" : ""}</span>${intl ? `<span class="ils">${intl}</span>` : ""}</div>` +
        row("涨", "up", up) + row("跌", "down", down);
    }

    /** 行情页里除「手里的单」以外的部分（红线、提示、市场概览、卡片列表、状态行） */
    function marketList() {
      let html = redlineStrip();
      if (st.hint && !st.key) html += `<div class="hint">第一次用？右上角 ⚙ 里选自选品种、填 AI 教练的 Key。<button class="smallbtn" data-act="dismiss-hint">知道了</button></div>`;
      html += `<div class="movers" id="movers">${movers()}</div>`;
      if (!st.watch.length) html += `<div class="card empty">自选是空的。点右上角 ⚙ 添加品种，或者点上面市场概览里的品种。</div>`;
      for (const sym of st.watch) html += quoteCard(sym);
      return html + `<div class="muted small center" data-f="status">${esc(marketStatus())}</div>`;
    }

    function market() {
      return `<div id="posWrap">${positionsCard()}</div><div id="listWrap">${marketList()}</div>`;
    }

    function hhmmss(ms) {
      const d = S.bjDate(ms);
      return [d.getHours(), d.getMinutes(), d.getSeconds()].map(x => String(x).padStart(2, "0")).join(":");
    }

    // ---------------------------------------------------------------- 信号

    function signalBlock(sym, c) {
      const s = c.sig;
      const d = s.direction;
      const confCls = d === "long" ? "up" : d === "short" ? "down" : "";
      let html = `<div class="conf"><i class="${confCls}" data-w="${s.confidence}"></i></div>
        <div class="muted small">置信度 ${s.confidence}/100${s.trap_risk !== null ? ` · 散户陷阱指数 ${s.trap_risk}/100` : ""}</div>`;
      if (s.evidence.length) html += `<ul class="evi">${s.evidence.map(e => `<li>${esc(e)}</li>`).join("")}</ul>`;
      const tf = s.timeframes;
      const lab = x => ({ long: "偏多", short: "偏空", watch: "中性" }[x]);
      html += `<div class="tf">
        <div>短期<b class="${cls(d === "long" ? 1 : d === "short" ? -1 : 0)}">${lab(d)}</b></div>
        <div>中期<b class="${cls(tf.medium.direction === "long" ? 1 : tf.medium.direction === "short" ? -1 : 0)}">${lab(tf.medium.direction)}</b></div>
        <div>长期<b class="${cls(tf.long.direction === "long" ? 1 : tf.long.direction === "short" ? -1 : 0)}">${lab(tf.long.direction)}</b></div>
      </div>`;
      if (s.risk_note) html += `<div class="risk${verdictOf(sym) && verdictOf(sym).verdict === "停" ? " stop" : ""}">${esc(s.risk_note)}</div>`;
      return html;
    }

    function signals() {
      const rec = st.redline && st.redline.signal_record;
      let html = redlineStrip();
      if (rec && rec.n) {
        // 这份成绩是 2026-12-15 之前测的，那时持仓按主连算；现在持仓按全品种合计算，资金方向的读数换了一半左右，它不代表现在的引擎
        html += `<div class="note">引擎在电脑版的实测命中率：${rec.hit_rate}%（${rec.n} 次里中 ${rec.hits} 次，95% 区间 ${rec.lo}–${rec.hi}%）。它只是资金方向的读数，不是预测；手机版没有席位和库存两票。这份成绩是改口径（2026-12-15，持仓改按全品种合计算）之前测的，不代表现在的引擎。</div>`;
      } else {
        html += `<div class="note">这是资金方向的读数，不是预测；手机版没有席位和库存两票。</div>`;
      }
      if (!st.watch.length) html += `<div class="card empty">自选是空的。点右上角 ⚙ 添加品种。</div>`;
      for (const sym of st.watch) {
        const c = st.snaps[sym], q = st.quotes[sym];
        const name = (q && q.name) || symName(sym);
        html += `<div class="card" data-sym="${esc(sym)}">
          <div class="sighead"><div class="nm"><b>${esc(name)}</b><span class="code">${esc(sym)}</span>${badgeOf(sym)}</div>${c ? dirChip(c.sig.direction) + (isOldAnalysis(sym, c) ? '<span class="mk old">旧的</span>' : "") : '<span class="muted small">分析中…</span>'}</div>
          ${c ? signalBlock(sym, c) : `<div class="muted small">${q ? esc(pctTxt(q.change_pct)) + ((st.snapErr || {})[sym] ? " · " + esc(st.snapErr[sym]) : " · 等待分析") : esc(st.qErr || "没有行情")}</div>`}
        </div>`;
      }
      return html;
    }

    // ---------------------------------------------------------------- 红线

    function redline() {
      const r = st.redline;
      if (!r) {
        return `<div class="card empty">红线数据还没导出。<br><br>在电脑上的项目根目录运行：<br><code>.venv\\Scripts\\python.exe android\\export_assets.py</code><br>然后重新打包安装。</div>`;
      }
      let html = redlineStrip();
      html += `<div class="note">以下都来自你 ${r.based_on} 笔真实成交的统计，一律按金额（元）；导出于 ${esc(r.exported_at)}。在电脑上重新运行 export_assets.py 并打包即可更新。</div>`;

      // 判停 / 减仓
      const vs = Object.keys(r.symbols || {}).filter(s => r.symbols[s].verdict !== "留").sort((a, b) => r.symbols[a].total_yuan - r.symbols[b].total_yuan);
      if (vs.length) {
        html += `<div class="card"><div class="cardtitle">品种判定</div>`;
        for (const s of vs) {
          const v = r.symbols[s];
          const stop = v.verdict === "停";
          html += `<div class="verdict"><span class="badge ${stop ? "stop" : "warn"}">${stop ? "停" : "减"}</span>
            <div class="v"><b>${esc(symName(s))}</b> <span class="code">${esc(s)}</span><div class="muted small">${v.n} 笔合计 ${esc(yuan(v.total_yuan))}，平均每笔 ${esc(yuan(v.avg_yuan))}，是标准误的 ${num(Math.abs(v.t))} 倍，盈亏比 ${num(v.plr)}${v.dir_ban ? `；<span class="badge ban">禁做${v.dir_ban === "long" ? "多" : "空"}</span>` : ""}</div>
            <div class="muted small">${stop ? "你在这个品种上实亏且不是运气——实盘不做它" : "手数减半，别因为「这次看准了」加回去"}</div></div></div>`;
        }
        html += `</div>`;
      }

      // 失血时段
      if ((r.bad_hours || []).length) {
        html += `<div class="card"><div class="cardtitle">失血时段</div>`;
        for (const hh of r.bad_hours) {
          html += `<div class="verdict"><span class="badge stop">${hh.hour}:00</span><div class="v"><b>${hh.n} 笔合计 ${esc(yuan(hh.total_yuan))}</b><div class="muted small">平均每笔 ${esc(yuan(hh.avg_yuan))}，是标准误的 ${num(Math.abs(hh.t))} 倍；胜率 ${num(hh.win_rate)}%</div></div></div>`;
        }
        html += `</div>`;
      }

      // 行为画像
      if ((r.flaws || []).length) {
        html += `<div class="card"><div class="cardtitle">行为画像（过了统计检验的）</div>`;
        for (const f of r.flaws) {
          html += `<div class="flaw"><div class="tag">${esc(f.name)}：${esc(f.tag)}</div><p>${esc(f.evidence)}</p><p class="antidote">→ ${esc(f.antidote)}</p></div>`;
        }
        html += `</div>`;
      }

      // 规则挖掘
      if ((r.mine_rules || []).length) {
        html += `<div class="card rule"><div class="cardtitle">从你的成交里挖出来的规律</div>`;
        for (const m of r.mine_rules) {
          html += `<p>${esc(m.rule)}</p><p><b>做法：</b>${esc(m.action)}</p><p class="muted small">${esc(m.evidence)}</p>`;
        }
        html += `</div>`;
      }

      // 核对过不成立的
      if ((r.not_supported || []).length) {
        html += `<div class="card"><div class="cardtitle">核对过、数据不支持的说法</div>`;
        for (const n of r.not_supported) html += `<div class="ns"><b>${esc(n.claim)}</b>${esc(n.finding)}</div>`;
        html += `</div>`;
      }

      // 最近了结的单（手机上手动登记的）
      html += closedBlock();

      // 开仓自检记录（只在本机）
      const logs = st.checks || [];
      if (logs.length) {
        const redN = logs.filter(x => x.verdict === "red").length;
        html += `<div class="card"><div class="cardtitle">开仓自检记录 <span class="tag">${logs.length} 次，其中红灯 ${redN} 次</span></div>
          <div class="muted small">只存在这台手机上。红灯之后到底开没开，只有你自己知道——回头对账时拿它当凭证。</div>`;
        for (const x of logs.slice(0, 12)) {
          html += `<div class="log"><span class="dot ${x.verdict}"></span><div><b>${esc(x.time)}</b> ${esc(symName(x.sym))} 做${x.dir === "long" ? "多" : "空"} · ${{ red: "红灯", yellow: "黄灯", green: "绿灯" }[x.verdict]}${x.titles.length ? `<br><span class="muted small">${esc(x.titles.join("；"))}</span>` : ""}</div></div>`;
        }
        html += `<button class="ghost smallbtn" data-act="clearlog">清除记录</button></div>`;
      }

      // 判定规则
      const rules = r.rules || {};
      html += `<div class="card muted small"><div class="cardtitle inherit">怎么判的</div>` +
        Object.keys(rules).map(k => `<div>${esc(rules[k])}</div>`).join("") + `</div>`;
      return html;
    }

    // ---------------------------------------------------------------- 最近了结的单

    /** 手机上手动登记、已经平掉的单：逐笔列事实，上面给几个合计数。没有记录就整块不画 */
    function closedBlock() {
      const closed = (((st.book || {}).closed) || []).filter(c => c && c.ts && c.closeTs).slice().reverse();
      if (!closed.length) return "";
      const cut = redConst("hold_cut_min", 30);
      const s = G.closedStats(closed, cut);
      const time = ms => { const d = S.bjDate(ms); return String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0") + " " + String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0"); };
      const rows = closed.slice(0, 12).map(c => {
        const min = Math.max(0, Math.round((c.closeTs - c.ts) / 60000));
        const late = cut > 0 && min >= cut;
        const b = G.stopOutcome(c);
        const stopTxt = b === null ? "没写止损" : b > 0 ? `止损 ${esc(String(c.stop))}，离场价已过线 ${esc(String(b))} 点`
          : b === 0 ? `正好平在止损价 ${esc(String(c.stop))} 上` : `止损线以内离场（止损 ${esc(String(c.stop))}）`;
        // 记错了：「撤销了结」那笔回到手里（开仓时间、价、止损都是原来的）；「删除」这条记录不要了——要再点一次才删
        const act = c.id ? `<span class="cact"><button type="button" class="linkbtn" data-act="reopen" data-id="${esc(String(c.id))}">撤销了结</button> · ` +
          `<button type="button" class="linkbtn" data-act="delclosed" data-id="${esc(String(c.id))}">${st.delClosedId === c.id ? "真的删除？再点一次" : "删除"}</button></span>` : "";
        return `<div class="closedrow${late ? " late" : ""}${b !== null && b > 0 ? " over" : ""}">
          <div class="c1"><span class="ct">${time(c.closeTs)}</span><b>${esc(symName(c.sym))}</b><span class="chip ${c.dir === "long" ? "up" : "down"}">${c.dir === "long" ? "多" : "空"}</span>
            <span class="code">${c.lots || 1} 手</span><span class="cpx">${esc(String(c.price))} → ${esc(String(c.closePrice))}</span>
            <span class="cpts ${cls(c.pts)}">${c.pts === 0 ? "0" : esc(sgnTxt(c.pts))} 点</span>
            <span class="cyuan ${cls(c.yuan || 0)}">${c.yuan === null || c.yuan === undefined ? "没有乘数，算不出金额" : esc(yuan(c.yuan))}</span></div>
          <div class="c2 muted small">拿了 <span class="${late ? "late" : ""}">${min} 分钟</span>${late ? `（过你的 ${cut} 分钟线）` : ""} · ${stopTxt}</div>
          <div class="c3 small">${act}</div>
        </div>`;
      }).join("");
      return `<div class="card"><div class="cardtitle">最近了结的单 <span class="tag">手机上手动登记的，不是期货通的成交</span></div>
        <div class="muted small">共 ${s.n} 笔${s.yuanN ? `，合计 <b class="${cls(s.yuanSum)}">${esc(yuan(s.yuanSum))}</b>（不含手续费${s.yuanN < s.n ? `；${s.n - s.yuanN} 笔没有乘数算不出` : ""}）` : ""}${s.avgMin !== null ? ` · 平均拿 ${s.avgMin} 分钟` : ""}；
          拿过 ${cut} 分钟线的 ${s.lateN} 笔；写了止损的 ${s.stopN} 笔里 ${s.overN} 笔离场价已经过线。只是把你登记的数字数一遍，不是结论。</div>
        <div class="muted small">记错了：「撤销了结」那笔回到手里；「删除」这条记录不要了（比如误登记后又点了已平的）。</div>
        ${rows}${closed.length > 12 ? '<div class="muted small center">只列最近 12 笔</div>' : ""}</div>`;
    }

    // ---------------------------------------------------------------- 开仓前自检

    function seg(key, opts, cur) {
      return `<div class="seg">${opts.map(o => `<button type="button" data-k="${key}" data-v="${esc(o[0])}" class="${String(cur) === String(o[0]) ? "on" : ""}">${esc(o[1])}</button>`).join("")}</div>`;
    }

    function checkCard(vol) {
      const k = st.check || { dir: "long", held: 0, stop: "", lots: 1 };
      return `<div class="card" id="checkCard"><div class="cardtitle">🚦 开仓前自检</div>
        <div class="muted small">想在这里开仓？先填三项。它挡不住你下单，但会把你自己的成交数字摆到眼前。</div>
        <div class="muted small">方向</div>${seg("dir", [["long", "做多"], ["short", "做空"]], k.dir)}
        <div class="muted small">手里已有同品种同向的单</div>${seg("held", [[0, "0 笔"], [1, "1 笔"], [2, "2 笔"], [3, "3 笔以上"]], k.held)}
        <form class="row checkin" id="checkForm"><input id="stopInput" autocomplete="off" inputmode="decimal" placeholder="止损价（具体数字）" value="${esc(k.stop)}"><button type="submit" class="primary">看结果</button></form>
        ${stopChips("check", k.dir, Number(k.lots) || 1, st.current, vol, "csug")}
        ${st.checkResult ? checkResult(st.checkResult) : ""}
        ${regLine(vol)}
      </div>`;
    }

    /** 快叠满时的那句提醒：数字取自导出的行为画像，不在代码里写死 */
    function stackWarning(nextN) {
      const stack = (st.redline && st.redline.flaws || []).filter(f => f.name === "叠加同向仓位")[0];
      return `<div class="risk stop">再登记就是同品种同方向的第 ${nextN} 笔。${stack ? esc(stack.evidence) : "同品种同向叠加，越叠越亏"}</div>`;
    }

    /** 品种页里每个登记过的单「已拿多久」——每次刷新都变，app.js 只原地改这几处文字 */
    function sheetElapsed() {
      const cut = redConst("hold_cut_min", 30) * 60000;
      return ((st.book && st.book.open) || []).filter(p => p.sym === st.current)
        .map(p => ({ id: p.id, text: fmtDur(Date.now() - p.ts), late: Date.now() - p.ts >= cut }));
    }

    /** 自检卡底部：要么「登记这笔开仓」，要么提示已经登记了几笔（明细在上面的「手里的单」里） */
    function regLine(vol) {
      const k = st.check || { dir: "long", lots: 1 };
      const mine = ((st.book && st.book.open) || []).filter(p => p.sym === st.current && p.dir === k.dir);
      if (mine.length) {
        const total = ((st.book && st.book.open) || []).filter(p => p.sym === st.current).length;
        return `<div class="regline on">✓ 这个方向已登记 ${mine.length} 笔${total > mine.length ? `（这个品种一共 ${total} 笔）` : ""}，明细在上面「手里的单」里。
          拿过 ${redConst("hold_cut_min", 30)} 分钟、同向叠满时会提醒；平掉就在那里点「已平」。</div>
          <button class="wide ghost" data-act="register">再登记一笔同向的单</button>
          ${mine.length >= redConst("stack_limit", 3) - 1 ? stackWarning(mine.length + 1) : ""}`;
      }
      return `<button class="wide primary" data-act="register">＋ 登记这笔开仓</button>
        <div class="muted small">手数</div>${seg("lots", [[1, "1 手"], [2, "2 手"], [3, "3 手"], [5, "5 手"]], k.lots || 1)}
        <div class="muted small">登记 = 记下开仓时间、止损和手数（价格用当前最新价）。之后拿过 ${redConst("hold_cut_min", 30)} 分钟、同向叠到 ${redConst("stack_limit", 3)} 笔、今天开到 ${discOf("daily_max_trades") || "—"} 笔时，这里和顶部都会提醒。</div>`;
    }

    function checkResult(res) {
      const main = res.items.filter(x => x.level !== "info");
      const tips = res.items.filter(x => x.level === "info");
      return `<div class="verdict ${res.verdict}">${esc(res.summary)}</div>
        <div>${main.map(x => `<div class="chk ${x.level}"><b>${esc(x.title)}</b><div class="muted small">${esc(x.detail)}</div></div>`).join("")}</div>
        ${tips.length ? `<div class="muted small">${tips.map(x => `${esc(x.title)}：${esc(x.detail)}`).join("<br>")}</div>` : ""}
        <div class="muted small">自检只知道你填的这几项和盘面，读不到你的真实持仓与当日盈亏。</div>`;
    }

    // ---------------------------------------------------------------- 品种页

    function partyBlock(title, p) {
      return `<div class="party"><b>${esc(title)}：${esc(p.stance)}<span class="tag">${esc({ high: "高", medium: "中", low: "低" }[p.confidence] || p.confidence)}置信</span></b>
        <div class="muted">${esc(p.evidence)}</div><div class="intent">→ ${esc(p.intent)}</div></div>`;
    }

    /** 品种页头部那对最新价 / 涨跌（纯文字，已转义）：点数、百分比、行情时间 */
    function sheetPrice() {
      const q = st.quotes[st.current];
      const pts = q && q.change !== null && q.change !== undefined ? (q.change > 0 ? "+" : "") + q.change + " 点 · " : "";
      return { cls: "px " + cls(q && q.change), last: q ? esc(fmtPrice(q.last)) : "—",
        small: q ? esc(pts) + esc(pctTxt(q.change_pct)) + " · " + esc(q.time) : "等待行情" };
    }

    /** 持仓条上跟着行情变的几个数：离止损还差几点、浮动点数、浮动金额（给 app.js 原地更新用） */
    function posFields(p, vol) {
      const q = st.quotes[p.sym], d = distToStop(p, q);
      const calc = vol !== false && q && q.last ? G.closeCalc(p, q.last, st.data.multiplier[pfxOf(p.sym)] || null, Date.now()) : null;
      return [
        { f: "pos-dist-" + p.id, base: "", text: d === null ? "" : String(d), cls: "" },
        { f: "pos-pts-" + p.id, base: "", text: calc ? (calc.pts === 0 ? "0 点" : sgnTxt(calc.pts) + " 点") : "", cls: calc ? cls(calc.pts) : "" },
        { f: "pos-yuan-" + p.id, base: "muted small ", text: calc ? (calc.yuan === null ? "这个品种没有乘数，算不出金额" : yuan(calc.yuan)) : "", cls: calc ? cls(calc.yuan || 0) : "" },
      ];
    }

    /**
     * 品种页里的「手里的单」条：这个品种登记过的单，带浮动点数 / 金额、离止损几点、已拿多久，能直接点「已平」。
     * 跟着行情变的那几个数留 data-f 钩子（vol === false 的那次渲染里留空）。
     */
    function posStrip(sym, vol) {
      const v = vol !== false;
      const list = ((st.book && st.book.open) || []).filter(p => p.sym === sym);
      if (!list.length) return "";
      const cut = redConst("hold_cut_min", 30), now = Date.now();
      let html = `<div class="card posstrip" id="posStrip"><div class="cardtitle">手里的单 <span class="tag">手动登记的，不是期货通的真实持仓</span></div>`;
      for (const p of list) {
        const q = st.quotes[sym];
        if (st.closeId === p.id) {
          html += `<form class="row closing" data-form="close" data-id="${esc(p.id)}"><span class="muted small">${p.dir === "long" ? "多" : "空"}平在</span>
            <input name="exit" autocomplete="off" inputmode="decimal" value="${q && q.last ? esc(String(q.last)) : ""}" placeholder="平仓价">
            <button type="submit" class="primary smallbtn">确认</button><button type="button" class="smallbtn" data-act="cancelclose">取消</button></form>`;
          continue;
        }
        const late = now - p.ts >= cut * 60000, hit = G.stopHit(p, q), fld = posFields(p, vol);
        html += `<div class="posrow${late ? " late" : ""}${hit ? " hitstop" : ""}" data-id="${esc(p.id)}">
          <div class="l"><span class="chip ${p.dir === "long" ? "up" : "down"}">${p.dir === "long" ? "多" : "空"}</span>${lotsLine(p)}
            <div class="muted small">${stopLine(p, q, hit, "pos-dist-" + p.id, vol)} · 已拿 <span class="elapsed${late ? " late" : ""}" data-eid="${esc(p.id)}">${v ? fmtDur(now - p.ts) : ""}</span></div></div>
          <div class="r"><div data-f="${fld[1].f}" class="${fld[1].cls}">${esc(fld[1].text)}</div><div data-f="${fld[2].f}" class="${fld[2].base}${fld[2].cls}">${esc(fld[2].text)}</div></div>
          <button class="smallbtn" data-act="close" data-id="${esc(p.id)}">已平</button>
        </div>${st.editStopId === p.id ? stopEditBlock(p, vol) : ""}${st.editPosId === p.id ? posEditBlock(p) : ""}`;
      }
      return html + `</div>`;
    }

    /** 品种页每次刷新都会变、但不必重建页面的几个数：头部最新价、图下那排关键数字、已拿多久、持仓条上的浮动数、止损快捷档位上的价格 */
    function sheetVolatile() {
      const pos = ((st.book && st.book.open) || []).filter(p => p.sym === st.current);
      const k = st.check || { dir: "long", lots: 1 };
      const editing = pos.filter(p => p.id === st.editStopId);
      return { price: sheetPrice(), grid: quoteGridCells().concat(pos.reduce((a, p) => a.concat(posFields(p, true)), []))
        .concat(stopChipFields(k.dir, Number(k.lots) || 1, st.current, "csug"))
        .concat(editing.reduce((a, p) => a.concat(stopChipFields(p.dir, p.lots || 1, p.sym, "esug-" + p.id)), [])), elapsed: sheetElapsed() };
    }

    /** 图下面那排关键数字：今开 / 最高 / 最低 / 昨结 / 成交量 / 持仓量 / 买价 / 卖价（开高低相对昨结变色） */
    function quoteGridCells() {
      const q = st.quotes[st.current];
      const vs = v => (q && q.prev_settle && v !== null && v !== undefined) ? cls(v - q.prev_settle) : "";
      return [
        { f: "q-open", k: "今开", text: fmtPrice(q && q.open), cls: vs(q && q.open) },
        { f: "q-high", k: "最高", text: fmtPrice(q && q.high), cls: vs(q && q.high) },
        { f: "q-low", k: "最低", text: fmtPrice(q && q.low), cls: vs(q && q.low) },
        { f: "q-settle", k: "昨结", text: fmtPrice(q && q.prev_settle), cls: "" },
        { f: "q-vol", k: "成交量", text: fmtWan(q && q.volume), cls: "" },
        { f: "q-oi", k: "持仓量", text: fmtWan(q && q.position), cls: "" },
        { f: "q-bid", k: "买价", text: fmtPrice(q && q.bid), cls: "up" },
        { f: "q-ask", k: "卖价", text: fmtPrice(q && q.ask), cls: "down" },
      ];
    }
    function quoteGrid(vol) {
      return `<div class="qgrid">` + quoteGridCells().map(c =>
        `<div class="qcell"><span class="k">${c.k}</span><span class="v${vol && c.cls ? " " + c.cls : ""}" data-f="${c.f}">${vol ? esc(c.text) : ""}</span></div>`).join("") + `</div>`;
    }

    const PERIODS = [["timeline", "分时"], ["1", "1分"], ["5", "5分"], ["15", "15分"], ["30", "30分"], ["60", "60分"], ["day", "日K"], ["week", "周K"], ["month", "月K"]];
    const isDailyKind = p => p === "day" || p === "week" || p === "month";   // 日 / 周 / 月线用日线数据，其余用分钟线

    /**
     * 多周期动能那一句怎么读。「同向」的口径和电脑版的「多周期共振」一致：5 / 15 / 30 分钟全同向，且 15 分钟那一下超过 0.08%
     * （电脑版的自动模拟还要顺 5 日资金等条件才进场，这里只说刚走过的路）。纯函数，node 里也能测（test_views.js）。
     */
    function momentumRead(c5, c15, c30) {
      if ([c5, c15, c30].some(v => v === null || v === undefined)) return "分钟线不够，算不出";
      if (c5 > 0 && c15 > 0 && c30 > 0) return c15 > 0.08 ? "同向向上（电脑版：多周期共振）" : "都涨，但 15 分钟不到 0.08%";
      if (c5 < 0 && c15 < 0 && c30 < 0) return c15 < -0.08 ? "同向向下（电脑版：多周期共振）" : "都跌，但 15 分钟不到 0.08%";
      return "几个周期方向不一致";
    }

    /**
     * 图下面的多周期动能：最近 5 / 15 / 30 分钟各走了多少（引擎算的 chg5m / chg15m / chg30m）。
     * 零轴在中间，向右涨向左跌；满格取这三个里最大的那个（下限 0.3%），写在下面那一行。
     */
    function momentumBlock(c) {
      const it = c.snap.intraday;
      const rows = [["5 分钟", it.chg5m], ["15 分钟", it.chg15m], ["30 分钟", it.chg30m]];
      const known = rows.filter(r => r[1] !== null && r[1] !== undefined);
      if (!known.length) return "";
      const scale = Math.max(0.3, ...known.map(r => Math.abs(r[1])));
      return `<div class="mom">` + rows.map(r => {
        const v = r[1], dir = cls(v), w = v === null || v === undefined ? 0 : Math.min(50, Math.abs(v) / scale * 50);
        return `<div class="momcol"><div class="momlab"><span>${r[0]}</span><b class="${dir}">${esc(pctTxt(v))}</b></div>
          <div class="mtrack"><i class="${dir}" data-w="${w.toFixed(1)}"></i></div></div>`;
      }).join("") + `<div class="momfoot muted small">${momentumRead(it.chg5m, it.chg15m, it.chg30m)} · 满格 ${esc(num(scale.toFixed(2)))}% · 不是预判</div></div>`;
    }

    /** 走势图那块：周期切换（分时 / 1、5、15、30、60 分 / 日K / 周K / 月K）+ 画布 + 图下那行读数 + 多周期动能。没有对应数据的周期按钮置灰 */
    function chartCard() {
      const sym = st.current;
      const hasMin = !!(st.min[sym] && st.min[sym].rows && st.min[sym].rows.length > 2);
      const c = st.snaps[sym];
      const hasDay = !!(c && c.daily && c.daily.length > 2);
      if (!hasMin && !hasDay) return "";
      let period = (st.chart && st.chart.period) || "timeline";
      if (period !== "timeline" && !(isDailyKind(period) ? hasDay : hasMin)) period = "timeline";
      // 读数放在画布下面：它有时一行、有时两行，放在上面的话画布会跟着上下跳，手指底下的图就错了位
      return `<div class="card chartcard"><div class="ptabs">${PERIODS.map(p => {
        const off = isDailyKind(p[0]) ? !hasDay : !hasMin;
        return `<button class="ptab${String(p[0]) === String(period) ? " on" : ""}" data-period="${p[0]}"${off ? " disabled" : ""}>${p[1]}</button>`;
      }).join("")}</div><canvas class="chart" id="chart"></canvas><div class="chartinfo" id="chartInfo"></div>${c ? momentumBlock(c) : ""}</div>`;
    }

    const ALERT_HINT = "只在开着 App 时盯着（约 8 秒看一次行情），切到后台不会响；回到 App 时会按 1 分钟线补查这段时间到没到过价。";

    /** 到价提醒：跌到 / 涨到某个价就提醒，价格留空 = 现价。下面列着这个品种已有的提醒，点 ✕ 删掉 */
    function alertBar() {
      const sym = st.current;
      const f = st.alertForm || { side: "below", price: "", msg: "" };
      const mine = (st.alerts || []).filter(a => a.sym === sym);
      return `<div class="alertbar"><form class="row" id="alertForm">${seg("aside", [["below", "跌到"], ["above", "涨到"]], f.side)}
          <input name="price" id="alertPrice" autocomplete="off" inputmode="decimal" placeholder="价格（留空 = 现价）" value="${esc(f.price || "")}">
          <button type="submit" class="smallbtn">提醒我</button></form>
        <div class="presets"><span class="muted small">按现价</span>${[-0.01, -0.005, 0.005, 0.01].map(x =>
          `<button type="button" data-pre="${x}" class="${x < 0 ? "down" : "up"}">${x < 0 ? "−" : "+"}${Math.abs(x * 100)}%</button>`).join("")}</div>
        ${mine.length ? `<div class="chips">${mine.map(a => alertChip(a, false)).join("")}</div>` : ""}
        <div class="muted small" id="alertMsg" data-def="${esc(ALERT_HINT)}">${esc(f.msg || ALERT_HINT)}</div></div>`;
    }

    /** 一条已有提醒的胶囊。带品种名（设置页里跨品种列）还是不带（品种页里） */
    function alertChip(a, withName) {
      return `<span class="alertchip ${a.side === "below" ? "down" : "up"}">${withName ? esc(symName(a.sym)) + " " : ""}${a.side === "below" ? "跌到" : "涨到"} ${esc(String(a.price))}` +
        `<button type="button" ${withName ? 'data-del="' : 'data-act="del-alert" data-id="'}${esc(a.id)}" aria-label="删除提醒">✕</button></span>`;
    }

    /** 设置里的到价提醒清单（所有品种的） */
    function alertChips() {
      return (st.alerts || []).map(a => alertChip(a, true)).join("");
    }

    /** 行情停更那条提示的两行字（主页面顶上和品种页页头共用）。文字来自 app.js，已经算好，这里只负责摆 */
    function staleHtml(s) {
      return s ? `<b>⚠ ${esc(s.head)}</b><br><span>${esc(s.sub)}</span>` : "";
    }

    /** 品种页页头里的「行情停更」提示条。跟着变的内容每次渲染都留空（app.js 每秒只改这一条的文字），页面的其余部分才比得出变没变 */
    function staleBar() {
      return `<div class="stale" data-f="sheetstale" hidden></div>`;
    }

    /** 品种页页头里的「K 线没更新」提示条：价格在动、K 线拿不到，下面的分析是好几分钟前的。文字同样由 app.js 每秒填 */
    function staleKBar() {
      return `<div class="stale" data-f="sheetkstale" hidden></div>`;
    }

    /** 品种页最底下固定着的操作条：常用的几下一伸手就够得着，不用来回滚。手里有这个品种的单时多一个「持仓」 */
    function sheetBar(sym) {
      const hasPos = ((st.book && st.book.open) || []).some(p => p.sym === sym);
      return `<div class="sheetbar">
        ${hasPos ? '<button data-act="jump" data-to="posStrip">持仓</button>' : ""}
        <button data-act="jump" data-to="alertbar">⏰ 提醒</button>
        <button data-act="jump" data-to="checkCard">🚦 自检</button>
        <button data-act="ask" class="ask">问教练</button></div>`;
    }

    /** opts.volatile === false 时把上面那几个数留空——得到的是「去掉易变部分」的页面，用来判断其余内容变没变 */
    function sheet(opts) {
      const vol = !opts || opts.volatile !== false;
      const sym = st.current;
      if (!sym) return "";
      const q = st.quotes[sym], c = st.snaps[sym];
      const pfx = pfxOf(sym);
      const name = (q && q.name) || symName(sym);
      const v = verdictOf(sym);
      const stop = v && v.verdict === "停";
      const inWatch = st.watch.includes(sym);
      const pr = sheetPrice();
      const tabs = inWatch ? st.watch : [sym].concat(st.watch);   // 看的不是自选里的品种时，把它排在切换条最前面
      let html = `<div class="sheet-head"><div class="r1">
        <button class="back" data-act="back" aria-label="返回">‹</button>
        <div class="nm"><b>${esc(name)}</b><span class="code">${esc(sym)}</span>${badgeOf(sym)}</div>
        <button class="star${inWatch ? " on" : ""}" data-act="star" aria-label="${inWatch ? "移出自选" : "加入自选"}">${inWatch ? "★" : "☆"}</button>
        <div class="${pr.cls}" data-f="hpxwrap"><span data-f="hpx">${vol ? pr.last : ""}</span><small data-f="hpct">${vol ? pr.small : ""}</small></div>
      </div>${tabs.length > 1 ? `<div class="symtabs">${tabs.map(s =>
        `<button class="symtab${s === sym ? " on" : ""}" data-goto="${esc(s)}">${esc(symName(s))}</button>`).join("")}</div>` : ""}${staleBar()}${staleKBar()}</div><div class="sheet-body">`;
      if (stop) {
        html += `<div class="card stopcard"><div class="risk stop">G12 判停：${v.n} 笔合计 ${esc(yuan(v.total_yuan))}——你在这个品种上实亏，实盘禁开仓。下面的分析拿来看盘可以，别拿来做开仓理由。</div></div>`;
      }
      html += chartCard() + quoteGrid(vol) + posStrip(sym, vol) + alertBar() + checkCard(vol);
      if (!c) {
        html += `<div class="card empty">${esc(st.snapErr[sym] || "正在拉取日线、分钟线并计算…")}${st.snapErr[sym] ? `<div class="ask"><button data-act="refresh" class="primary">重试</button></div>` : ""}</div></div>`;
        return html + sheetBar(sym);
      }
      const s = c.snap;

      // 一句话结论。分析是旧的时在上面先说一声：别把几分钟前的读数当成现在的
      const oldNote = isOldAnalysis(sym, c) ? `<div class="oldnote">⚠ 这份分析是 ${hhmmss(c.ts).slice(0, 5)} 算的，之后 K 线拿不到、没再算出来。价格是实时的，下面的读数没跟上。</div>` : "";
      html += `<div class="card"><div class="concl">${esc(s.conclusion)}</div>${oldNote}</div>`;

      // 信号
      html += `<div class="sec"><h4>方向研判</h4>${signalBlock(sym, c)}</div>`;

      // 阶段与剧本
      const pb = s.playbook;
      html += `<div class="sec"><h4>行情阶段 · 博弈周期</h4>
        <div><b>${esc(s.regime.label)}</b> · ${esc(s.cycle.stage)}</div>
        <div class="muted small">${esc(s.regime.desc)}</div>
        <ul class="plain">
          <li><b>主力在做什么：</b>${esc(pb.main_force)}</li>
          <li><b>动机：</b>${esc(pb.force_motive)}</li>
          <li><b>收割链：</b>${esc(pb.harvest_chain)}</li>
          <li><b>最危险的幻想：</b>${esc(pb.fantasy)}</li>
        </ul>
        <div class="antidote"><b>顺应：</b>${esc(pb.follow)}</div>
        <div class="antidote"><b>资金结论：</b>${esc(s.follow)}</div>
      </div>`;

      // 资金
      const cap = s.capital, t = s.trend;
      // 这一节读数的依据：
      //  · 持仓、成交按全品种所有月份合约合计（capital.total）——主连的持仓只是背后那一个合约的，换月过来那天凭空多一截、
      //    新合约的持仓刚从小变大，持仓分位换月后天天是 100。全品种的没凑齐（哪个合约的日线没取到、收盘后还没出齐）就按主连算，说出来
      //  · 价格按主力合约（连续合约背后那个月份合约）自己的日线算——只在换月后 60 个交易日内说出来（再往后两份日线算出来一样）。
      //    合计用不上、主连的日线还没换成新合约的那一天（s.roll），按主连算的那部分读数还是老合约的
      const contract = esc(s.contract || "新合约");
      const priceNote = s.price_own
        ? (s.roll_bars !== null && s.roll_bars !== undefined && s.roll_bars <= 60
          ? `价格读数按 ${contract} 自己的日线算：主连的日线 ${s.roll_bars} 个交易日前换成这个合约，带着两个合约的价差。`
          : "")
        : (s.contract ? `主力合约（${esc(s.contract)}）自己的日线没取到，价格读数按主连算。` : "");
      const totalNote = cap.total ? "持仓、成交按全品种所有月份合约合计。" : "";
      let basis, warn;
      if (cap.total) {
        basis = priceNote + totalNote;
        warn = !s.price_own && !!priceNote;
      } else if (s.roll) {
        basis = s.price_own
          ? `换月中：价格已经按 ${contract} 自己的日线算；全品种的持仓、成交没凑齐，这一节还是老合约的——今天这一根没接。`
          : "换月中：行情和分钟线已经是新合约，日线还是老合约的——这一节的读数还是老合约的，等收盘后新合约的日线出来才换过来。";
        warn = true;
      } else if (s.price_own) {
        basis = priceNote + "全品种的持仓、成交没凑齐，这一节按主连算。";
        warn = false;
      } else if (s.contract) {
        basis = priceNote + "全品种的持仓、成交也没凑齐，这一节都按主连算。";
        warn = true;
      } else {
        basis = "全品种的持仓、成交没凑齐，这一节按主连算。";
        warn = false;
      }
      const oiNowTxt = cap.total ? "全品种现 " + esc(Number(s.position_total || 0).toLocaleString("en-US")) : "现 " + esc(Number(s.position || 0).toLocaleString("en-US"));
      html += `<div class="sec"><h4>资金（日线）${s.live_bar ? '<span class="tag">含今天盘中</span>' : ""}</h4>
        ${basis ? (warn ? `<div class="warnline">${basis}</div>` : `<div class="muted small">${basis}</div>`) : ""}
        <div class="kv">
          <span class="k">5 日状态</span><span>${esc(cap.state5 || (oiPaused(s) ? "换月中，暂不比" : "数据不足"))}</span>
          <span class="k">资金评分</span><span>${cap.score > 0 ? "+" : ""}${cap.score}（${esc(cap.bias)}）</span>
          <span class="k">5 日涨跌</span><span class="${cls(cap.price_chg5)}">${esc(pctTxt(cap.price_chg5))}</span>
          <span class="k">5 日持仓</span><span>${cap.oi_chg5 === null ? "—" : esc(num(cap.oi_chg5)) + "%"}</span>
          <span class="k">20 日持仓</span><span>${cap.oi_trend20 === null ? "—" : esc(num(cap.oi_trend20)) + "%"}</span>
          <span class="k">量能</span><span>${cap.vol_ratio === null ? "—" : esc(num(cap.vol_ratio)) + "× 60日均量"}</span>
          <span class="k">持仓分位</span><span>${cap.oi_pct === undefined ? "—" : esc(num(cap.oi_pct)) + "%（近 60 日）"}</span>
          <span class="k">今日持仓</span><span>${s.oi_chg_today === null ? (cap.total ? "此刻的合计没拿到，不比" : "换月或数据不足，不比")
            : (s.oi_chg_today > 0 ? "+" : "") + esc(num(s.oi_chg_today)) + " 手（" + oiNowTxt + "）"}</span>
        </div>
        ${cap.factors.length ? `<ul class="plain">${cap.factors.map(x => `<li>${esc(x)}</li>`).join("")}</ul>` : ""}
      </div>`;

      // 日内。15 分钟持仓、八状态按「主力 + 持仓第二大的月份合约」两个合约算（intra_pair；次主力的持仓不到主力的 15% 时只看主力合约自己的，差不了多少）。
      // 两个一起算的时候说一声是谁；没算上它、可它的持仓已有主力的 35%（换月里）：还是老说法，这一行带着移仓
      const it = s.intraday;
      html += `<div class="sec"><h4>日内（分钟线）</h4>
        <div class="kv">
          <span class="k">当日区间</span><span>${it.day_low === null ? "—" : esc(num(it.day_low)) + " ~ " + esc(num(it.day_high))}</span>
          <span class="k">区间位置</span><span>${it.pos_pct === null ? "—" : esc(num(it.pos_pct)) + "% 分位"}</span>
          <span class="k">VWAP</span><span>${it.vwap === null ? "—" : esc(num(it.vwap)) + "（偏离 " + esc(pctTxt(it.vwap_dev)) + "）"}</span>
          <span class="k">15 分钟持仓</span><span>${it.pos_chg15 === null ? "—" : (it.pos_chg15 > 0 ? "+" : "") + esc(num(it.pos_chg15)) + " 手（" + esc(it.state || "—") + "）"}</span>
          <span class="k">量能</span><span>${it.vol_ratio === null ? "—" : esc(num(it.vol_ratio)) + "× 日内均量"} · 连续 ${Math.abs(it.streak || 0)} 根${it.streak >= 0 ? "阳" : "阴"}线</span>
        </div>
        ${s.intra_pair && s.second_code
          ? `<div class="muted small">15 分钟持仓是主力和次主力 ${esc(s.second_code)} 两个合约的持仓加起来的${s.second_share !== null && s.second_share !== undefined ? "（次主力的持仓已有主力的 " + Math.round(s.second_share * 100) + "%）" : ""}：两者之间的移仓抵掉了，别的月份合约没算。</div>`
          : s.second_share !== null && s.second_share !== undefined && s.second_share >= 0.35
            ? `<div class="muted small">主力之外最大的月份合约，持仓已有主力的 ${Math.round(s.second_share * 100)}%——日内这一行的持仓变化是主力合约自己的，带着移仓。</div>`
            : ""}
        ${it.rhythm && it.rhythm.label ? `<div class="muted small">${esc(it.rhythm.label)}</div>` : ""}
        ${it.pattern ? `<div class="warnline"><b>${esc(it.pattern.tag)}</b>：${esc(it.pattern.evidence)}<div class="muted small">→ ${esc(it.pattern.action)}</div></div>` : ""}
      </div>`;

      // 四方
      const p = s.parties;
      html += `<div class="sec"><h4>四方立场</h4>
        ${partyBlock("产业", p.industry)}${partyBlock("主力", p.institution)}${partyBlock("投机", p.speculator)}
        <div class="party"><b>散户：${esc(p.retail.stance)}<span class="tag">陷阱指数 ${p.retail.trap_risk}/100</span></b>
          <div class="gauge"><span class="pos"><i class="trapbar" data-w="${p.retail.trap_risk}"></i></span></div>
          <div class="muted small">此刻在想：</div><ul class="plain">${p.retail.thinking.slice(0, 3).map(x => `<li>${esc(x)}</li>`).join("")}</ul>
          <div class="muted small">可能去做：</div><ul class="plain">${p.retail.actions.slice(0, 2).map(x => `<li>${esc(x)}</li>`).join("")}</ul>
          ${p.retail.nature.length ? `<div class="tags">${p.retail.nature.map(n => `<span class="tag">${esc(n.text)}</span>`).join("")}</div>` : ""}
        </div>
      </div>`;

      // 陷阱与警告
      html += `<div class="sec"><h4>陷阱与警告</h4>`;
      if (s.traps.length) for (const tr of s.traps) html += `<div class="trap"><div class="name">${esc(tr.name)}</div><div>${esc(tr.evidence)}</div><div class="muted small">→ ${esc(tr.note)}</div></div>`;
      const rest = s.warnings.filter(w => !s.traps.some(tr => w.startsWith(tr.name)));
      if (rest.length) for (const w of rest) html += `<div class="warnline">${esc(w)}</div>`;
      if (!s.traps.length && !rest.length) html += `<div class="muted small">当前没有检测到具体结构。</div>`;
      html += `</div>`;

      // 外盘锚 + 品种档案
      const refs = st.data.domestic_to_intl[pfx] || [];
      const rows = (st.intl || []).filter(x => refs.includes(x.symbol) && x.last !== null);
      if (rows.length) {
        html += `<div class="sec"><h4>关联外盘</h4><div class="kv">${rows.map(x => `<span class="k">${esc(x.name)}</span><span class="${cls(x.chg_pct)}">${esc(num(x.last))} ${esc(pctTxt(x.chg_pct))}</span>`).join("")}</div></div>`;
      }
      const prof = st.data.variety_profile[pfx];
      if (prof) html += `<div class="sec"><h4>品种档案</h4>${prof.split("｜").filter(Boolean).map(x => `<div class="muted small">${esc(x)}</div>`).join("")}</div>`;

      html += `<button class="wide primary" data-act="ask">问教练：带上${esc(name)}的快照</button>
        <button class="wide ghost" data-act="refresh">重新计算</button></div>`;
      return html + sheetBar(sym);
    }

    // ---------------------------------------------------------------- 教练

    function chatMsg(m) {
      if (m.role === "user") return `<div class="msg user">${esc(m.content)}</div>`;
      if (m.err) return `<div class="msg err">${esc(m.content)}</div>`;
      return `<div class="msg assistant">${mdLite(m.content)}</div>`;
    }

    const inline = s => esc(s).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>");

    /** 极简 Markdown：列表、加粗、段落。模型输出不可信，先转义再套标签 */
    function mdLite(t) {
      const out = [];
      let ul = false;
      for (const raw of String(t).split(/\r?\n/)) {
        const line = raw.trim();
        if (/^([-*•]|\d+[.、)])\s+/.test(line)) {
          if (!ul) { out.push('<ul class="plain">'); ul = true; }
          out.push("<li>" + inline(line.replace(/^([-*•]|\d+[.、)])\s+/, "")) + "</li>");
          continue;
        }
        if (ul) { out.push("</ul>"); ul = false; }
        if (!line) continue;
        out.push("<p>" + inline(line.replace(/^#{1,6}\s*/, "")) + "</p>");
      }
      if (ul) out.push("</ul>");
      return out.join("");
    }

    /** 教练区的快捷问题：带着某个品种、手里有单、都没有，各给三个 */
    function quickPrompts(ctxName, hasOpen) {
      if (ctxName && hasOpen) return [`我手里的${ctxName}该不该继续拿`, `帮我看看${ctxName}是不是又叠多了`, `现在这个位置，我该怎么办`];
      if (ctxName) return [`我想追多${ctxName}，帮我拆一下`, `${ctxName}能抄底吗？`, `现在这个位置，我该怎么办`];
      if (hasOpen) return ["我手里这些单该怎么处理", "我今天是不是该停了", "别让我再开新仓，先拦一下我"];
      return ["我今天特别想交易，先拦一下我", "又到 21 点了，提醒我该注意什么", "为什么我总是拿不住盈利单"];
    }

    return {
      redlineStrip: redlineStrip, market: market, marketList: marketList, marketFields: marketFields, marketStatus: marketStatus, movers: movers,
      signals: signals, redline: redline, sheet: sheet, sheetVolatile: sheetVolatile, chatMsg: chatMsg, mdLite: mdLite,
      quickPrompts: quickPrompts, positionsCard: positionsCard, posStrip: posStrip, stopChipFields: stopChipFields, fmtDur: fmtDur, alertChips: alertChips, momentumRead: momentumRead,
      staleHtml: staleHtml, staleKBar: staleKBar, closedBlock: closedBlock,
    };
  };
})();
