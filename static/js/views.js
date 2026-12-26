/* views.js：品种博弈视图 / 交易诊断视图 / 心得视图 / 弹窗 */
(function () {
  "use strict";
  const { $, $$, esc, api, md, fmtNum, fmtPct, pctCls } = FA;

  // ---------- 页签切换 ----------
  $$(".tab").forEach((t) => {
    t.addEventListener("click", () => {
      $$(".tab").forEach((x) => x.classList.remove("active"));
      t.classList.add("active");
      const v = t.getAttribute("data-view");
      FA.state.currentView = v;
      $$(".view").forEach((s) => s.classList.remove("active"));
      $("#view-" + v).classList.add("active");
      if (v === "work") { loadDesk(); loadSignalsCard(); }
      if (v === "real") { loadTrades(); loadStats(); fillSymbolReviewOptions(); loadThsSrc(); }
      if (v === "sim") { loadSimTrades(); loadSimStats(); loadVersus(); loadTrial(); }
      if (v === "persona") { loadFlaws(); loadMineRules(); loadProfileSummary(); loadNotSupported(); loadRiskProfile(); loadMonthly(); loadNotes(); }
      if (v === "notes") loadNotes(); // 兼容旧入口
      if (v === "psych" && !FA.state.psychSymbol) renderPsychStart();
    });
  });

  // 品种博弈还没选品种时：把自选摆出来一点就进，别让人对着一个空页面找下拉框
  function renderPsychStart() {
    const syms = FA.watch() || [];
    const names = {};
    (FA.state.dirItems || []).forEach((it) => { names[it.symbol] = it.name; });
    $("#psychBody").innerHTML = '<div class="psych-start"><div class="psych-start-t">选一个品种，看它此刻的博弈</div>' +
      '<div class="muted small">点下面的自选品种，或者用上面的下拉框选别的</div><div class="quickpicks">' +
      (syms.length
        ? syms.map((s) => '<button class="quickpick" data-sym="' + esc(s) + '"><b>' + esc(names[s] || s) + "</b><span>" + esc(s) + "</span></button>").join("")
        : '<span class="muted small">还没有自选品种——回工作台点「添加」</span>') +
      "</div></div>";
    $$(".quickpick", $("#psychBody")).forEach((b) => b.addEventListener("click", () => FA.openPsych(b.getAttribute("data-sym"))));
  }

  // 所有 data-close 按钮关闭弹窗
  $$("[data-close]").forEach((b) => {
    b.addEventListener("click", () => $("#" + b.getAttribute("data-close")).classList.add("hidden"));
  });
  $$(".modal-mask").forEach((m) => {
    m.addEventListener("click", (e) => { if (e.target === m) m.classList.add("hidden"); });
  });

  // ================================================================ 品种博弈视图

  FA.openPsych = function (sym) {
    FA.state.psychSymbol = sym;
    const sel = $("#psychSymbol");
    if (sel) sel.value = sym;
    $$(".tab").forEach((x) => x.classList.toggle("active", x.getAttribute("data-view") === "psych"));
    $$(".view").forEach((s) => s.classList.remove("active"));
    $("#view-psych").classList.add("active");
    FA.state.currentView = "psych";
    loadPsych(sym);
  };

  $("#psychSymbol").addEventListener("change", (e) => { if (e.target.value) loadPsych(e.target.value); });
  $("#btnPsychRefresh").addEventListener("click", () => { if (FA.state.psychSymbol) loadPsych(FA.state.psychSymbol, true); });

  async function loadPsych(sym, force) {
    FA.state.psychSymbol = sym;
    $("#psychPrice").textContent = "…";
    $("#psychChg").textContent = "";
    $("#psychInfo").textContent = "";
    $("#psychBody").innerHTML = '<div class="empty pad">博弈快照计算中…</div>';
    let snap;
    try {
      snap = await api("/api/psych/" + encodeURIComponent(sym) + (force ? "?force=1" : ""));
    } catch (e) {
      $("#psychBody").innerHTML = '<div class="empty pad">快照获取失败：' + esc(e.message) + "</div>";
      return;
    }
    FA.state.psych[sym] = snap;
    renderPsychHeader(snap);
    renderPsychBody(snap);
    // 价格的读数按主力合约自己的日线算时，这条线也画它自己的（主连的线在换月处接着两个合约的价差）
    loadMiniChart(snap.price_own && snap.contract ? snap.contract : sym);
    loadIntradayChart(sym);
  }
  FA.loadPsych = loadPsych;

  function renderPsychHeader(s) {
    $("#psychPrice").textContent = fmtNum(s.last);
    const chg = $("#psychChg");
    chg.textContent = fmtPct(s.change_pct);
    chg.className = "psych-chg " + pctCls(s.change_pct);
    const oi = s.oi_chg_today != null
      ? "，持仓较昨收 " + (s.oi_chg_today > 0 ? "+" : "") + fmtNum(s.oi_chg_today, 0)
      : "";
    // 持仓、成交按全品种合计算的时候（s.oi_total），页头的持仓也是全品种此刻的合计
    $("#psychInfo").textContent = (s.name || "") + (s.oi_total ? " · 全品种持仓 " + fmtNum(s.position_total, 0) : " · 持仓 " + fmtNum(s.position, 0)) + oi + " · " + (s.time || "");
  }

  function partyCard(key, title, p, isRetail) {
    let inner = "";
    if (isRetail) {
      const think = (p.thinking || []).map((t) => "<li>" + esc(t) + "</li>").join("");
      const act = (p.actions || []).map((t) => "<li>" + esc(t) + "</li>").join("");
      const natureHtml = (p.nature || []).map((n) =>
        '<span class="badge warn" style="margin:1px 3px 1px 0" title="' + esc(n.text) + '">' + esc(n.tag === "loss_aversion" ? "损失厌恶" :
          n.tag === "disposition" ? "处置效应" : n.tag === "anchoring" ? "锚定" : n.tag === "recency" ? "近因外推" :
          n.tag === "fomo" ? "踏空焦虑" : n.tag === "fair_world" ? "公平世界幻觉" : n.tag === "confirmation" ? "确认偏误" : "控制幻觉") + "</span>").join("");
      const trap = p.trap_risk != null
        ? '<div class="pc-row"><b>陷阱指数</b><span class="' + (p.trap_risk >= 70 ? "num-up" : p.trap_risk >= 45 ? "" : "num-down") + '" style="font-weight:700">' + p.trap_risk + "/100</span></div>"
        : "";
      inner = trap +
        (natureHtml ? '<div class="pc-row"><b>人性定律</b><div>' + natureHtml + "</div></div>" : "") +
        '<div class="pc-row"><b>散户在想</b></div><ul>' + (think || "<li>--</li>") + "</ul>" +
        '<div class="pc-row" style="margin-top:6px"><b>可能操作</b></div><ul>' + (act || "<li>--</li>") + "</ul>";
    } else {
      inner = '<div class="pc-row"><b>证据</b><span>' + esc(p.evidence || "--") + "</span></div>" +
        '<div class="pc-row"><b>意图</b><span>' + esc(p.intent || "--") + "</span></div>" +
        '<div class="pc-row"><b>置信度</b><span class="muted">' + esc(p.confidence || "--") + "</span></div>";
    }
    return '<div class="party-card' + (isRetail ? " retail" : "") + '">' +
      '<div class="pc-head"><h3>' + title + '</h3><span class="pc-stance">' + esc(p.stance || "") + "</span></div>" + inner + "</div>";
  }

  function renderPsychBody(s) {
    const t = s.trend || {}, cap = s.capital || {}, intra = s.intraday || {}, r = s.parties.retail;
    // 价格读数的依据：按主力合约自己的日线算的时候，只在换月后 60 个交易日内说出来——再往后两份日线算出来一样。
    // 主连的日线还没换成新合约的那一天（s.roll）写在资金那一栏的「换月中」里
    const rolledRecently = s.roll_bars != null && s.roll_bars <= 60;
    const basisNote = s.price_own
      ? (rolledRecently && !s.roll
        ? `<div class="muted small" style="padding:0 14px 10px">价格读数按 ${esc(s.contract || "主力合约")} 自己的日线算：主连的日线 ${s.roll_bars} 个交易日前换成这个合约，带着两个合约的价差</div>`
        : "")
      : (s.contract
        ? `<div class="muted small" style="padding:0 14px 10px">主力合约（${esc(s.contract)}）自己的日线没取到，价格读数按主连算</div>`
        : "");
    const factors = (cap.factors || []).map((f) => '<div class="kv"><span class="k">·</span><span class="v" style="text-align:left">' + esc(f) + "</span></div>").join("");
    const warns = (s.warnings || []).map((w) => "<li>" + esc(w) + "</li>").join("");
    const trapsHtml = (s.traps || []).length
      ? (s.traps).map((t) =>
          '<div class="trap-item"><div class="t-name">' + esc(t.name) + '</div><div class="t-evi">' + esc(t.evidence) + '</div><div class="t-note">→ ' + esc(t.note) + "</div></div>").join("")
      : '<div class="empty">未检测到典型陷阱结构（扫损/假突破/双杀/关口扎堆均未触发）</div>';

    const html = `
      <div class="regime-banner">
        <div>
          <div class="rb-label">${esc(s.regime.label)} <span class="badge info" title="${esc((s.cycle || {}).desc || "")}">博弈周期：${esc((s.cycle || {}).stage || "--")}</span></div>
          <div class="rb-desc">${esc(s.regime.desc)}</div>
        </div>
        <div class="rb-conclusion">${esc(s.conclusion || "")}</div>
      </div>
${(s.variety_profile || "").split("｜").filter(Boolean).length > 1 ? `
      <div class="card" id="vpCard">
        <div class="card-head"><h2>📋 品种档案 <span class="muted small">核心矛盾 · 季节性 · 散户死法 · 该盯什么</span></h2></div>
        <div class="kv-list" style="padding:8px 14px">
          ${(s.variety_profile || "").split("｜").filter(Boolean).map((seg) =>
            '<div class="kv"><span class="v" style="text-align:left">' + esc(seg) + "</span></div>").join("")}
        </div>
      </div>` : ""}

      ${(() => {
        const intra = s.intraday || {};
        const items = [
          { label: "5 分钟", v: intra.chg5m },
          { label: "15 分钟", v: intra.chg15m },
          { label: "30 分钟", v: intra.chg30m },
        ].filter((x) => x.v != null);
        if (items.length < 2) return "";
        const allUp = items.every((x) => x.v > 0);
        const allDown = items.every((x) => x.v < 0);
        const mixed = !allUp && !allDown;
        const verdict = allUp ? "🔴 多周期共振向上" : allDown ? "🟢 多周期共振向下" : "🟡 多周期分歧（观望）";
        const bars = items.map((x) => {
          const w = Math.min(100, Math.abs(x.v) * 120);   // 0.83% → 100px
          const left = x.v > 0 ? 50 : 50 - w;
          return '<div style="display:flex;align-items:center;gap:8px;font-size:12px">' +
            '<span style="flex:0 0 55px;color:var(--muted)">' + x.label + "</span>" +
            '<div style="flex:1;height:14px;background:var(--panel-2);border-radius:7px;position:relative;overflow:hidden">' +
            '<div style="position:absolute;left:' + left + "%;width:" + w + "%;height:100%;border-radius:7px;background:" +
            (x.v > 0 ? "var(--up)" : "var(--down)") + '"></div>' +
            '<div style="position:absolute;left:50%;top:0;bottom:0;width:1px;background:var(--border)"></div>' +
            "</div>" +
            '<span style="flex:0 0 55px;text-align:right" class="' + (x.v > 0 ? "num-up" : "num-down") + '">' +
            (x.v > 0 ? "+" : "") + x.v.toFixed(2) + "%</span></div>";
        }).join("");
        return '<div class="card" id="mtfCard"><div class="card-head"><h2>📐 多周期共振 <span class="muted small">5 / 15 / 30 分钟动能</span></h2></div>' +
          '<div style="padding:8px 14px;display:flex;flex-direction:column;gap:6px">' + bars +
          '<div style="margin-top:6px;font-weight:600;color:var(--text-strong)">' + verdict + "</div>" +
          (mixed ? '<div class="mini-note">多周期不一致=动能未形成共识，突破方向待确认——超短宜观望等共振</div>' :
                   '<div class="mini-note">三周期同向=动能共识已形成，顺势方向操作盈亏比更优；逆共振方向=送钱</div>') +
          "</div></div>";
      })()}
      <div class="card" id="intradayCard">
        <div class="card-head"><h2>日内分时走势 <span class="muted small">1 分钟线 · 黄线=均价 · 虚线=昨结</span></h2><span class="muted small" id="intradayTime"></span></div>
        <canvas id="intradayChart" class="mini-chart" style="height:200px"></canvas>
      </div>
${(() => {
        const st = s.seats || {};
        if (st.long_total == null) return "";
        const rows = [];
        const net = st.net_chg || 0;
        rows.push('<div class="kv"><span class="k">前20席位净变化</span><span class="v"><b class="' +
          (net > 0 ? "num-up" : net < 0 ? "num-down" : "") + '">' + (net > 0 ? "+" : "") + net.toLocaleString("zh-CN") +
          "</b> · " + esc(st.bias || "") + ' <span class="muted small">' + esc(st.contract || "") + " " + esc((st.date || "").slice(4, 6) + "-" + (st.date || "").slice(6)) + "盘后</span></span></div>");
        rows.push('<div class="kv"><span class="k">多单合计</span><span class="v">' + fmtNum(st.long_total, 0) +
          "（" + (st.long_chg > 0 ? "+" : "") + fmtNum(st.long_chg, 0) + "）</span></div>");
        rows.push('<div class="kv"><span class="k">空单合计</span><span class="v">' + fmtNum(st.short_total, 0) +
          "（" + (st.short_chg > 0 ? "+" : "") + fmtNum(st.short_chg, 0) + "）</span></div>");
        const seatLine = (arr, label) =>
          '<div class="kv"><span class="k">' + label + '</span><span class="v" style="text-align:left;font-size:12px">' +
          (arr || []).map((r) => esc(r.name) + " " + fmtNum(r.pos, 0) +
            (r.chg ? ' <span class="' + (r.chg > 0 ? "num-up" : "num-down") + '">' + (r.chg > 0 ? "+" : "") + fmtNum(r.chg, 0) + "</span>" : "")
          ).join(" · ") + "</span></div>";
        rows.push(seatLine(st.top_long, "多头榜 Top5"));
        rows.push(seatLine(st.top_short, "空头榜 Top5"));
        // 价仓背离
        const chg = s.change_pct;
        if (chg != null && Math.abs(chg) >= 0.3) {
          if (chg > 0 && net < 0) {
            rows.push('<div class="kv"><span class="k">⚠ 价仓背离</span><span class="v" style="color:var(--danger)">今日涨 ' + fmtPct(chg) + ' 但席位净变化为负——上涨缺乏席位支持，警惕诱多</span></div>');
          } else if (chg < 0 && net > 0) {
            rows.push('<div class="kv"><span class="k">⚠ 价仓背离</span><span class="v" style="color:var(--up)">今日跌 ' + fmtPct(chg) + ' 但席位净变化为正——或为散户踩踏，警惕诱空洗盘</span></div>');
          }
        }
        return '<div class="card" id="seatCard"><div class="card-head"><h2>🏛 主力席位 <span class="muted small">前 20 会员持仓 · 只看不投票（2026-12 拿 46 个品种 5,464 个品种·日回测，没有可测的预测力）</span></h2></div>' +
          '<div class="kv-list" style="padding:8px 14px">' + rows.join("") + "</div></div>";
      })()}
${(() => {
        const f = s.fundamentals || {};
        if (!f.inventory && f.basis == null) return "";
        const rows = [];
        if (f.inventory != null) {
          const chg = f.inv_chg2w_pct;
          // 这是交易所仓单，不是库存：增减跟着注册 / 注销 / 交割 / 到期走，所以不分多空、不上色
          const tone = chg == null ? "没有两周前的数可比" : Math.abs(chg) < 1 ? "仓单没变" : chg > 0 ?
            "可交割货源变多（临近交割月集中注册也会这样）" : "仓单在减少：注销、到期、交割后都会这样，不等于库存下降";
          rows.push('<div class="kv"><span class="k">交易所仓单</span><span class="v">' +
            fmtNum(f.inventory, 0) + (chg != null ? "（两周 " + (chg > 0 ? "+" : "") + chg + "%）" : "") +
            " · " + tone + ' <span class="muted small">' + esc(f.inv_date || "") + "</span></span></div>");
        }
        if (f.basis != null) {
          const low = f.basis < 0;
          // 点位跨品种不可比：写百分比，再写它在自己近 180 日区间里的位置（越高越升水）。只报事实——回看一年，深位升水之后的涨跌没有可检出的差别
          const pctTxt = f.basis_pct != null ? "，主力比现货" + (low ? "低" : "高") + " " + Math.abs(f.basis_pct) + "%" : "";
          const posTxt = f.basis_pos != null ? "，处 180 日 " + f.basis_pos + "% 位置" : "";
          rows.push('<div class="kv"><span class="k">现货 / 基差</span><span class="v">' +
            (f.spot != null ? fmtNum(f.spot) : "--") + " / <b>" + (f.basis > 0 ? "+" : "") + f.basis + pctTxt + posTxt + "</b> · " + (low ? "现货升水" : "期货升水") +
            ' <span class="muted small">' + esc((f.spot_date || "").slice(4, 6) + "-" + (f.spot_date || "").slice(6)) + "</span></span></div>");
        }
        return '<div class="card" id="fundCard"><div class="card-head"><h2>⚖ 供需温度计 <span class="muted small">交易所仓单与主力基差 · 两个公开读数</span></h2></div>' +
          '<div class="kv-list" style="padding:8px 14px">' + rows.join("") + "</div></div>";
      })()}

      <div class="psych-grid">
        ${partyCard("industry", "🏭 产业（套保盘）", s.parties.industry)}
        ${partyCard("institution", "🏦 主力（机构资金）", s.parties.institution)}
        ${partyCard("speculator", "⚡ 投机（短线热钱）", s.parties.speculator)}
        ${partyCard("retail", "🐑 散户（群体心理）", r, true)}
      </div>

      <div class="warning-box trap-box">
        <h3>🪤 陷阱检测（结构 · 价位 · 时间）</h3>
        ${trapsHtml}
      </div>

      <div class="warning-box">
        <h3>⚠ 此刻对散户最危险的行为</h3>
        <ul>${warns || "<li>暂无特定警告</li>"}</ul>
      </div>

      <div class="follow-box">
        <h3>🧭 反幻想 · 顺应结论</h3>
        <div class="fantasy">💎 要拆穿的幻想：${esc(s.playbook.fantasy)}</div>
        <div class="fantasy">🎭 主力动机：${esc(s.playbook.force_motive || s.playbook.main_force)}</div>
        ${s.playbook.harvest_chain ? '<div class="fantasy">⛓️ 收割链：' + esc(s.playbook.harvest_chain) + "</div>" : ""}
        <div class="follow">→ ${esc(s.follow)}</div>
      </div>

      <div class="psych-cols">
        <div class="card">
          <div class="card-head"><h2>价格位置（大势）</h2></div>
          <canvas id="psychChart" class="mini-chart"></canvas>
          <div class="kv-list">
            <div class="kv"><span class="k">60日区间</span><span class="v">${fmtNum(t.lo60)} ~ ${fmtNum(t.hi60)}（${t.pct60 == null ? "--" : t.pct60 + "% 分位"}）</span></div>
            <div class="kv"><span class="k">20日中枢（大势分界）</span><span class="v">${fmtNum(t.ma20)}，${t.above_ma20 ? "价格在上方" : t.above_ma20 === false ? "价格在下方" : "--"}${t.ma20_rising == null ? "" : "，中枢" + (t.ma20_rising ? "抬升" : "下移")}</span></div>
            <div class="kv"><span class="k">动量</span><span class="v">5日 ${fmtPct(t.chg5)} / 20日 ${fmtPct(t.chg20)}</span></div>
            <div class="kv"><span class="k">大势偏向</span><span class="v">${t.bias === "up" ? "上行" : t.bias === "down" ? "下行" : "震荡"}</span></div>
          </div>
          ${s.live_bar ? '<div class="muted small" style="padding:0 14px 10px">60 日分位、动量、资金状态含今天盘中（新浪的日线当天这一根收盘后才放，这里照行情起一根）</div>' : ""}
          ${basisNote}
        </div>
        <div class="card">
          <div class="card-head"><h2>资金博弈证据（价 × 量 × 持仓）</h2></div>
          <div class="kv-list">
            <div class="kv"><span class="k">持仓口径</span><span class="v">${cap.total
              ? "全品种所有月份合约合计" + (s.position_total != null ? "（此刻 " + fmtNum(s.position_total, 0) + " 手）" : "")
              : (s.roll ? "换月中，按主连" : "全品种的持仓、成交没凑齐，按主连")}</span></div>
            ${s.roll ? '<div class="kv"><span class="k">换月中</span><span class="v">' + (cap.total
              ? "主连的日线还是老合约的；价格读数按 " + esc(s.contract || "新合约") + " 自己的日线算、持仓成交按全品种合计——这一栏不受影响"
              : s.price_own
                ? "价格读数已经按 " + esc(s.contract || "新合约") + " 自己的日线算；持仓、成交还是老合约的——新浪的连续合约日线要等新合约第一根日线出来才换，今天这一根没接"
                : "行情和分钟线已经是新合约，日线还是老合约的——60 日分位、资金状态还是老合约的，等收盘后新合约的日线出来才换过来") + "</span></div>" : ""}
            <div class="kv"><span class="k">日线八状态</span><span class="v">${esc(cap.state5 || (!cap.total && rolledRecently && s.roll_bars < 5 ? "换月中，暂不比" : "数据不足"))}</span></div>
            <div class="kv"><span class="k">5日价/持仓</span><span class="v">${fmtPct(cap.price_chg5)} / ${fmtPct(cap.oi_chg5)}</span></div>
            <div class="kv"><span class="k">20日持仓趋势</span><span class="v">${fmtPct(cap.oi_trend20)}${cap.oi_pct != null ? "（拥挤度 " + cap.oi_pct + "% 分位" + (cap.oi_pct >= 80 ? "，拥挤" : "") + "）" : ""}</span></div>
            <div class="kv"><span class="k">量能（vs 60日均量）</span><span class="v">${cap.vol_ratio == null ? "--" : cap.vol_ratio + "×"}（资金评分 ${cap.score > 0 ? "+" : ""}${cap.score}，${esc(cap.bias)}）</span></div>
            <div class="kv"><span class="k">日内八状态</span><span class="v">${esc(intra.state || "数据不足")}${intra.pos_chg15 != null ? "（15分持仓 " + (intra.pos_chg15 > 0 ? "+" : "") + fmtNum(intra.pos_chg15, 0) + "）" : ""}${s.intra_pair && s.second_code ? "——这个持仓变化是主力和次主力 " + esc(s.second_code) + " 两个合约加起来的" + (s.second_share != null ? "（它已有主力的 " + Math.round(s.second_share * 100) + "%）" : "") + "，两者之间的移仓抵掉了" : s.second_share != null && s.second_share >= 0.35 ? "——日内这个持仓变化是主力合约自己的，主力之外最大的月份合约持仓已是它的 " + Math.round(s.second_share * 100) + "%，带着移仓" : ""}</span></div>
            <div class="kv"><span class="k">日内区间分位</span><span class="v">${intra.pos_pct == null ? "--" : intra.pos_pct + "%"}（${fmtNum(intra.day_low)} ~ ${fmtNum(intra.day_high)}）</span></div>
            <div class="kv"><span class="k">日内动能</span><span class="v">5分 ${fmtPct(intra.chg5m)} / 15分 ${fmtPct(intra.chg15m)}${intra.streak ? "，连续 " + Math.abs(intra.streak) + " 根" + (intra.streak > 0 ? "阳" : "阴") + "线" : ""}</span></div>
            ${factors}
          </div>
        </div>
      </div>

      <div class="card" id="psychAiCard" style="display:none">
        <div class="card-head"><h2>🤖 AI 深度解读</h2></div>
        <div class="md-block" id="psychAiBody"></div>
      </div>`;
    $("#psychBody").innerHTML = html;
    buildJumpNav();
  }

  // 品种博弈页有四千多像素长：顶上一条分区跳转，吸在品种条下面，滚到哪儿亮到哪儿
  let jumpTargets = [], jumpRaf = 0;
  // 吸在顶上的那一摞有多高——量出来的，不写死：窄屏顶栏会折行，品种条在 800 宽也折成两行（97 px，1280 宽是 64 px）
  function jumpMetrics() {
    const nav = $("#psychBody .jump-nav"), bar = $(".psych-top"), app = $(".appbar");
    const barTop = bar ? (app ? app.offsetHeight : 0) : 0;           // 品种条吸在导航条正下方（placeSticky 定的）
    const navTop = bar ? barTop + bar.offsetHeight + 4 : 0;          // 这一条贴着品种条的底边
    return { nav, navTop, line: navTop + (nav ? nav.offsetHeight : 44) + 10 };   // line：分区顶边落到这条线下面才算「到了」
  }
  function placeSticky() {                     // 品种条吸在导航条下面、跳转条吸在品种条下面：都按实际高度定
    const bar = $(".psych-top"), app = $(".appbar");
    if (bar && app) bar.style.top = app.offsetHeight + "px";
    const nav = $("#psychBody .jump-nav");
    if (nav) nav.style.top = jumpMetrics().navTop + "px";
  }
  function buildJumpNav() {
    const body = $("#psychBody");
    $$(".jump-nav", body).forEach((n) => n.remove());
    const named = { "regime-banner": "大势", "psych-grid": "四方立场", "psych-cols": "资金证据" };
    jumpTargets = Array.from(body.children).filter((el) => !el.classList.contains("jump-nav") && el.id !== "psychAiCard").map((el) => {
      let label = "";
      for (const k of Object.keys(named)) if (el.classList.contains(k)) label = named[k];
      const h2 = el.querySelector(".card-head h2");
      if (!label && h2) label = (h2.textContent || "").replace(/^[^\u4e00-\u9fa5A-Za-z0-9]+/, "").split(/\s+/)[0].slice(0, 8);
      return { el, label };
    }).filter((x) => x.label);
    if (jumpTargets.length < 3) return;
    const nav = document.createElement("div");
    nav.className = "jump-nav";
    nav.innerHTML = jumpTargets.map((x, i) => '<button type="button" data-i="' + i + '">' + esc(x.label) + "</button>").join("");
    nav.addEventListener("click", (e) => {
      const b = e.target.closest("button[data-i]");
      const t = b && jumpTargets[+b.getAttribute("data-i")];
      if (t) window.scrollTo({ top: t.el.getBoundingClientRect().top + window.scrollY - jumpMetrics().line, behavior: "smooth" });
    });
    body.insertBefore(nav, body.firstChild);
    placeSticky();
    markJump();
  }
  function markJump() {
    jumpRaf = 0;
    const m = jumpMetrics();
    if (!m.nav || !jumpTargets.length) return;
    let cur = 0;
    const line = m.line + 24;
    jumpTargets.forEach((x, i) => { if (x.el.getBoundingClientRect().top <= line) cur = i; });
    if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 2) cur = jumpTargets.length - 1;   // 滚到底了：最后几块够不着那条线，也算到位
    const btns = $$("button", m.nav);
    btns.forEach((b, i) => b.classList.toggle("on", i === cur));
    if (cur !== m.nav._cur && btns[cur]) {       // 换了分区：把亮着的这枚滚到条中间
      m.nav._cur = cur;
      m.nav.scrollLeft = btns[cur].offsetLeft - m.nav.clientWidth / 2 + btns[cur].offsetWidth / 2;
    }
  }
  window.addEventListener("scroll", () => {
    if (!jumpRaf && FA.state.currentView === "psych") jumpRaf = requestAnimationFrame(markJump);
  }, { passive: true });
  window.addEventListener("resize", () => {      // 窗口变宽变窄：顶栏、品种条可能从不折行变成折两行，吸顶的位置跟着重量
    if ($("#psychBody .jump-nav")) placeSticky();
  });

  // 迷你收盘价折线（纯价格位置，无指标）
  async function loadMiniChart(sym) {
    try {
      const d = await api("/api/daily/" + encodeURIComponent(sym) + "?limit=90");
      const closes = (d.items || []).map((x) => x.close).filter((v) => v != null);
      const cv = $("#psychChart");
      if (!cv || closes.length < 5) return;
      const dpr = window.devicePixelRatio || 1;
      const w = cv.clientWidth || 600, h = 170;
      cv.width = w * dpr; cv.height = h * dpr;
      const ctx = cv.getContext("2d");
      ctx.scale(dpr, dpr);
      const cs = getComputedStyle(document.body);
      const up = cs.getPropertyValue("--up").trim() || "#f34e4e";
      const grid = cs.getPropertyValue("--chart-grid").trim() || "#232b3b";
      const mut = cs.getPropertyValue("--muted").trim() || "#8a93a6";
      const lo = Math.min(...closes), hi = Math.max(...closes);
      const pad = (hi - lo) * 0.08 || 1;
      const y = (v) => h - 18 - ((v - lo + pad) / (hi - lo + pad * 2)) * (h - 30);
      const x = (i) => 8 + (i / (closes.length - 1)) * (w - 16);
      // 网格 + 标签
      ctx.strokeStyle = grid; ctx.fillStyle = mut; ctx.font = "10px sans-serif"; ctx.lineWidth = 1;
      [0.25, 0.5, 0.75].forEach((f) => {
        const yy = 12 + f * (h - 30);
        ctx.beginPath(); ctx.moveTo(0, yy); ctx.lineTo(w, yy); ctx.stroke();
        const val = hi + pad - f * (hi - lo + pad * 2);
        ctx.fillText(val.toFixed(0), 4, yy - 3);
      });
      // 折线（涨红跌绿按整体趋势）
      const rising = closes[closes.length - 1] >= closes[0];
      ctx.strokeStyle = rising ? up : cs.getPropertyValue("--down").trim() || "#22c55e";
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      closes.forEach((c, i) => (i ? ctx.lineTo(x(i), y(c)) : ctx.moveTo(x(i), y(c))));
      ctx.stroke();
      // 最新点
      ctx.fillStyle = ctx.strokeStyle;
      ctx.beginPath(); ctx.arc(x(closes.length - 1), y(closes[closes.length - 1]), 3, 0, 7); ctx.fill();
      ctx.fillStyle = mut;
      ctx.fillText("近 " + closes.length + " 日收盘（仅示位置，非买卖依据）", 8, h - 4);
    } catch (e) { /* 图表失败不影响页面 */ }
  }

  // 日内分时走势（1 分钟线 + 均价线 + 昨结基准 + 持仓止损/入场线；品种博弈页停留时每分钟自动刷新）
  let intradayTimer = null;
  /** 一个价格带几位小数（去掉末尾的 0）：玉米 2177 → 0，原油 559.8 → 1，黄金 808.32 → 2 */
  const priceDecimals = (v) => { const s = String(+v), i = s.indexOf("."); return i < 0 ? 0 : Math.min(4, s.length - i - 1); };
  async function loadIntradayChart(sym) {
    try {
      const d = await api("/api/intraday/" + encodeURIComponent(sym));
      const cv = $("#intradayChart");
      if (!cv) return;
      const items = d.items || [];
      if (items.length < 5) return;
      // 该品种当前持仓 → 画入场线与止损线（看得见的盾）
      let hold = null;
      try {
        const tr = (await api("/api/trades")).items.find((x) => x.status === "open" && x.symbol === sym);
        if (tr) {
          const sg = tr.direction === "long" ? 1 : -1;
          hold = { entry: tr.entry, stop: tr.stop_points ? tr.entry - sg * tr.stop_points : null };
        }
      } catch (e) { /* ignore */ }
      const timeEl = $("#intradayTime");
      if (timeEl) timeEl.textContent = d.count + " 根 · " + (d.time || "") + (hold ? " · 🛡️ 已叠加持仓线" : "");
      const dpr = window.devicePixelRatio || 1;
      const w = cv.clientWidth || 640, h = 200;
      cv.width = w * dpr; cv.height = h * dpr;
      const ctx = cv.getContext("2d");
      ctx.scale(dpr, dpr);
      const cs = getComputedStyle(document.body);
      const up = cs.getPropertyValue("--up").trim() || "#f34e4e";
      const down = cs.getPropertyValue("--down").trim() || "#22c55e";
      const grid = cs.getPropertyValue("--chart-grid").trim() || "#232b3b";
      const mut = cs.getPropertyValue("--muted").trim() || "#8a93a6";
      const danger = cs.getPropertyValue("--danger").trim() || "#ef4444";
      const prices = items.map((x) => x.p);
      // 价格带几位小数：看这一段分钟线、昨结、现价里带小数最多的那个（原油 / 焦炭一位、黄金两位）。以前一律按整数画，原油的昨结 580.7 写成 581
      const dec = Math.min(3, Math.max(0, ...prices.map(priceDecimals), priceDecimals(d.prev_settle || 0), d.last != null ? priceDecimals(d.last) : 0));
      const vals = prices.concat(items.map((x) => x.a));
      if (d.prev_settle) vals.push(d.prev_settle);
      if (d.last != null) vals.push(d.last);  // 实时价可能超出分钟线范围，纳入刻度防圆点出界
      if (hold) { vals.push(hold.entry); if (hold.stop != null) vals.push(hold.stop); }
      let lo = Math.min(...vals), hi = Math.max(...vals);
      const pad = (hi - lo) * 0.1 || hi * 0.002;
      lo -= pad; hi += pad;
      const top = 10, bottom = 22;
      const y = (v) => top + (1 - (v - lo) / (hi - lo)) * (h - top - bottom);
      const x = (i) => 44 + (i / (items.length - 1)) * (w - 56);
      // 网格与价格刻度
      ctx.strokeStyle = grid; ctx.fillStyle = mut; ctx.font = "10px sans-serif"; ctx.lineWidth = 1;
      [0, 0.5, 1].forEach((f) => {
        const yy = top + f * (h - top - bottom);
        ctx.beginPath(); ctx.moveTo(40, yy); ctx.lineTo(w - 8, yy); ctx.stroke();
        const val = hi - f * (hi - lo);
        ctx.fillText(val.toFixed(dec), 2, yy + 3);
      });
      // 昨结基准（虚线）
      if (d.prev_settle) {
        ctx.save();
        ctx.setLineDash([4, 4]);
        ctx.strokeStyle = mut;
        ctx.beginPath(); ctx.moveTo(40, y(d.prev_settle)); ctx.lineTo(w - 8, y(d.prev_settle)); ctx.stroke();
        ctx.restore();
        ctx.fillStyle = mut;
        ctx.fillText("昨结 " + Number(d.prev_settle).toFixed(dec), w - 78, y(d.prev_settle) - 4);
      }
      // 持仓线：入场（灰点线）与止损（红虚线）——危险线看得见
      if (hold) {
        ctx.save();
        ctx.setLineDash([2, 3]);
        ctx.strokeStyle = cs.getPropertyValue("--text").trim() || "#d6dce5";
        ctx.beginPath(); ctx.moveTo(40, y(hold.entry)); ctx.lineTo(w - 8, y(hold.entry)); ctx.stroke();
        ctx.fillStyle = mut;
        ctx.fillText("入场 " + Number(hold.entry).toFixed(dec), 44, y(hold.entry) - 4);
        if (hold.stop != null) {
          ctx.setLineDash([7, 4]);
          ctx.strokeStyle = danger; ctx.lineWidth = 1.6;
          ctx.beginPath(); ctx.moveTo(40, y(hold.stop)); ctx.lineTo(w - 8, y(hold.stop)); ctx.stroke();
          ctx.fillStyle = danger;
          ctx.fillText("止损 " + Number(hold.stop).toFixed(dec), 44, y(hold.stop) - 4);
        }
        ctx.restore();
      }
      // 价格线（红涨绿跌 vs 昨结）
      const last = d.last != null ? d.last : prices[prices.length - 1];
      const lineColor = d.prev_settle ? (last >= d.prev_settle ? up : down) : mut;
      ctx.strokeStyle = lineColor; ctx.lineWidth = 1.5;
      ctx.beginPath();
      items.forEach((it, i) => (i ? ctx.lineTo(x(i), y(it.p)) : ctx.moveTo(x(i), y(it.p))));
      ctx.stroke();
      // 均价线（黄）
      ctx.strokeStyle = "#e6b422"; ctx.lineWidth = 1;
      ctx.beginPath();
      items.forEach((it, i) => (i ? ctx.lineTo(x(i), y(it.a)) : ctx.moveTo(x(i), y(it.a))));
      ctx.stroke();
      // 最新点与标签
      const lx = x(items.length - 1), ly = y(last);
      ctx.fillStyle = lineColor;
      ctx.beginPath(); ctx.arc(lx, ly, 3, 0, 7); ctx.fill();
      const tag = Number(last).toFixed(dec);
      ctx.font = "bold 11px sans-serif";
      const tw = ctx.measureText(tag).width + 8;
      ctx.fillStyle = lineColor;
      ctx.fillRect(Math.min(lx + 4, w - tw - 2), ly - 8, tw, 15);
      ctx.fillStyle = "#fff";
      ctx.fillText(tag, Math.min(lx + 8, w - tw + 2), ly + 3);
      // 时间轴（首/中/尾）
      ctx.fillStyle = mut; ctx.font = "10px sans-serif";
      [0, Math.floor(items.length / 2), items.length - 1].forEach((i) => {
        ctx.fillText(items[i].t, Math.max(2, Math.min(x(i) - 12, w - 30)), h - 6);
      });
    } catch (e) { /* 分时图失败不影响页面 */ }
    clearInterval(intradayTimer);
    intradayTimer = setInterval(() => {
      if (FA.state.currentView === "psych" && FA.state.psychSymbol === sym) loadIntradayChart(sym);
      else clearInterval(intradayTimer);
    }, 60000);
  }

  // AI 深度解读 / 盘中快评
  $("#btnPsychAI").addEventListener("click", async () => {
    const sym = FA.state.psychSymbol;
    if (!sym) return;
    const card = $("#psychAiCard"), body = $("#psychAiBody");
    card.style.display = ""; body.innerHTML = '<span class="typing">AI 推演中（约 10-40 秒）…</span>';
    try {
      const d = await api("/api/psych/" + encodeURIComponent(sym) + "/ai", { method: "POST" });
      body.innerHTML = md(d.advice);
    } catch (e) {
      body.innerHTML = '<span style="color:var(--danger)">解读失败：' + esc(e.message) + "</span>";
    }
  });

  $("#btnRealtime").addEventListener("click", async () => {
    const sym = FA.state.psychSymbol;
    if (!sym) return;
    const card = $("#psychAiCard"), body = $("#psychAiBody");
    card.style.display = ""; body.innerHTML = '<span class="typing">快评生成中…</span>';
    try {
      const d = await api("/api/ai/realtime?symbol=" + encodeURIComponent(sym));
      body.innerHTML = md(d.analysis);
    } catch (e) {
      body.innerHTML = '<span style="color:var(--danger)">快评失败：' + esc(e.message) + "</span>";
    }
  });



  async function loadStats() {
    const el = $("#statsBody");
    try {
      const [d, reg] = await Promise.all([
        api("/api/trades/stats?source=real"),
        api("/api/behavior-regression").catch(() => null),
      ]);
      if (reg && reg.ok) d.regression = reg;
      const o = d.overview || {}, b = d.behavior || {};
      const sc = d.scope || {};
      const money = (v) => (v == null ? "--" : (v > 0 ? "+" : "") + Math.round(v).toLocaleString() + " 元");
      const money1 = (v) => (v == null ? "--" : (v > 0 ? "+" : "") + (+v).toFixed(1) + " 元");
      const sig = (t) => (t == null ? "" : (Math.abs(t) >= 2 ? "（差距超出统计误差）" : "（差距在统计误差内）"));
      // 累计盈亏只能用金额：各品种的点值不同（甲醇 10 元/点、PTA 5 元、纯碱 20 元），点数不能相加
      el.innerHTML =
        '<div class="mini-note" style="margin:0 0 6px">全部真实历史 ' + (sc.n || 0) + " 笔" +
        (sc.first ? "（" + sc.first + " ～ " + sc.last + "）" : "") + " · 跨品种只按金额合计</div>" +
        '<div class="stat-grid">' +
        '<div class="stat-cell"><div class="sc-v">' + (o.count || 0) + '</div><div class="sc-k">已了结</div></div>' +
        '<div class="stat-cell"><div class="sc-v">' + (o.win_rate == null ? "--" : o.win_rate + "%") + '</div><div class="sc-k">胜率</div></div>' +
        '<div class="stat-cell"><div class="sc-v ' + pctCls(o.total_yuan) + '">' + money(o.total_yuan) + '</div><div class="sc-k">累计盈亏（毛）</div></div>' +
        '<div class="stat-cell"><div class="sc-v ' + pctCls(o.net_yuan) + '">' + money(o.net_yuan) + '</div><div class="sc-k">扣手续费后</div></div>' +
        "</div>" +
        '<div class="kv-list">' +
        '<div class="kv"><span class="k">均赚 / 均亏</span><span class="v">' + money1(o.avg_win_yuan) + " / " + money1(o.avg_loss_yuan) +
          (o.avg_win_yuan > 0 && o.avg_loss_yuan < 0
            ? ' <span class="muted small">（一笔亏损要 ' + (Math.abs(o.avg_loss_yuan) / o.avg_win_yuan).toFixed(1) + " 笔盈利才补回来）</span>" : "") +
          " · 手续费 " + (o.total_fee == null ? "--" : Math.round(o.total_fee).toLocaleString()) + " 元</span></div>" +
        (() => {
          // 持时：不足 30 分钟平掉的 vs 拿过 30 分钟的
          const h = d.hold;
          if (!h || !h.short || !h.short.n) return "";
          const cut = d.hold_cut_min;
          return '<div class="kv"><span class="k">⌛ 持时</span><span class="v">' +
            "不到 " + cut + " 分钟平掉的 " + h.short.n + " 笔，均 " + money1(h.short.avg_yuan) + "（合计 " + money(h.short.total_yuan) + "）；" +
            "拿过 " + cut + " 分钟的 " + h.long.n + " 笔，均 " + money1(h.long.avg_yuan) + "（合计 " + money(h.long.total_yuan) + "）" +
            sig(d.hold_t) + "</span></div>";
        })() +
        (() => {
          // 同向叠加：开仓那一刻手里已有的同品种同向仓位数 → 这一笔的结果
          const s = d.stack;
          if (!s || !s["0"] || !s["0"].n) return "";
          const lbl = { "0": "空手时开的", "1": "已持 1 笔时开的", "2": "已持 2 笔时开的", "3": "已持 3 笔以上时开的" };
          return '<div class="kv"><span class="k">🧱 同向叠加</span><span class="v">' +
            Object.keys(lbl).filter((k) => s[k] && s[k].n).map((k) =>
              lbl[k] + " " + s[k].n + " 笔，均 " + money1(s[k].avg_yuan) + "（合计 " + money(s[k].total_yuan) + "）").join("；") +
            sig(d.stack_t) + "</span></div>";
        })() +
        (() => {
          const tm = d.timing || {};
          if (!tm.n_timed) return "";
          // 节奏数据只作描述、不标红：按金额算，平仓后快开仓的交易并不比平均更差
          const gapLoss = tm.median_gap_after_loss_min != null
            ? " · 亏后再开中位 " + tm.median_gap_after_loss_min + "分" : "";
          return '<div class="kv"><span class="k">⏱ 时间洞察（' + tm.n_timed + ' 笔精确计时）</span><span class="v">' +
            "持时均 " + tm.avg_hold_min + "分（最短 " + tm.min_hold_min + "～最长 " + tm.max_hold_min + "分）" +
            " · 平→再开中位 " + (tm.median_gap_min == null ? "--" : tm.median_gap_min + "分") + gapLoss +
            (tm.n_reopens_within_10min ? " · ≤10分钟再开 " + tm.n_reopens_within_10min + " 次" : "") +
            "</span></div>";
        })() +
        (() => {
          // ⏰ 日内盈亏热力钟
          if (!d.clock || !d.clock.length) return "";
          const cells = d.clock.map(c => {
            const cls = c.total > 0 ? "num-up" : c.total < 0 ? "num-down" : "muted";
            const wr = c.win_rate || 0;
            const wrBar = '<span style="display:inline-block;width:26px;height:6px;border-radius:2px;background:var(--line-soft);vertical-align:middle;margin-left:3px"><i style="display:block;height:100%;border-radius:2px;width:' + wr + '%;background:' + (c.total > 0 ? "var(--up)" : "var(--down)") + '"></i></span>';
            // ◆ = 这个钟点的均值离 0 超过 2 倍标准误；没有 ◆ 的钟点，正负都在统计误差内
            const mark = c.t != null && Math.abs(c.t) >= 2
              ? '<b title="均值离 0 超过 2 倍标准误：统计上确实在' + (c.total < 0 ? "亏" : "赚") + '">◆</b>' : "";
            return '<span style="margin-right:10px;white-space:nowrap"><b>' + String(c.hour).padStart(2, "0") + "</b>时 " +
              '<span class="' + cls + '">' + money(c.total) + "</span>" + mark +
              '<span class="muted small">/' + c.n + "笔</span>" + wrBar + "</span>";
          }).join("");
          const marked = (d.clock || []).filter((c) => c.t != null && Math.abs(c.t) >= 2);
          return '<div class="kv"><span class="k">⏰ 盈亏钟（' + d.total_timed + ' 笔）</span><span class="v" style="line-height:1.9">' + cells +
            '<br><span class="muted small">' + (marked.length
              ? "过了检验的钟点：" + marked.map((c) => String(c.hour).padStart(2, "0") + "时 " + money(c.total)).join("、") + "。"
              : "没有哪个钟点的盈亏超出统计误差。") +
            "其余钟点的正负都在误差内，别当规律</span></span></div>";
        })() +
        (() => {
          // 📊 连胜/连亏 streak（只报长短；"亏后下一笔"的说法已被成交数据否定，不再列）
          if (!d.streaks || d.streaks.length < 2) return "";
          return '<div class="kv"><span class="k">📊 连胜/连亏</span><span class="v">最长连胜 <b style="color:var(--down)">' + d.max_win_streak + '</b> / 连亏 <b style="color:var(--up)">' + d.max_loss_streak + "</b>" +
            "</span></div>";
        })() +
        (() => {
          // 分品种（金额，从亏到赚）
          const rows = Object.entries(d.by_symbol || {}).sort((a, b) => a[1].total_yuan - b[1].total_yuan);
          if (!rows.length) return "";
          return '<div class="kv"><span class="k">🏷 分品种</span><span class="v" style="line-height:1.9">' +
            rows.map(([s, v]) => esc(s) + ' <span class="' + pctCls(v.total_yuan) + '">' + money(v.total_yuan) + "</span>" +
              '<span class="muted small">/' + v.count + "笔</span>").join(" · ") + "</span></div>";
        })() +
        (() => {
          // 执行记录：只统计"自己记的单"（带计划字段）。成交回报、交割单里没有止损栏，不算"无止损"
          if (!(b.planned_n || 0) && !(b.blocked || 0)) return "";
          return '<div class="kv"><span class="k">执行记录</span><span class="v">' +
            (b.planned_n ? "自己记的单 " + b.planned_n + " 笔：未设止损 " + (b.no_stop || 0) + " · 超过止损才离场 " + (b.held_thru_stop || 0) : "") +
            " · 强行通过闸门 " + (b.forced || 0) + ' <span style="color:var(--up)">· 闸门累计拦下 ' + (b.blocked || 0) + " 次</span>" +
            '<br><span class="muted small">期货通成交记录和交割单里没有"止损"这一栏，不参与这几项统计</span></span></div>';
        })() +
        "</div>" +
        (d.regression && d.regression.this_week && d.regression.this_week.n > 0
          ? (() => {
              // 周对比只摆事实：一周往往只有几笔，"改善/退步"的箭头是把噪声当趋势；
              // 跨品种合计用金额（各品种的点不能相加）
              const r = d.regression;
              const tw = r.this_week, lw = r.last_week;
              const money = (v) => (v > 0 ? "+" : "") + Math.round(v).toLocaleString() + " 元";
              const body = tw.n + " 笔 " + money(tw.total_yuan || 0) +
                (tw.win_rate != null ? "，胜率 " + tw.win_rate + "%" : "");
              const prev = lw.n ? "上周 " + lw.n + " 笔 " + money(lw.total_yuan || 0) +
                (lw.win_rate != null ? "，胜率 " + lw.win_rate + "%" : "") : "上周无交易";
              return '<div class="kv"><span class="k">📅 本周 vs 上周</span><span class="v">' + body +
                '<br><span class="muted small">' + prev + "</span></div>";
            })()
          : "");
      FA._equitySeries = d.equity || [];
      FA._equityN = o.count || 0;
    } catch (e) {
      el.innerHTML = '<div class="empty">统计失败：' + esc(e.message) + "</div>";
      return;
    }
    // 累计盈亏曲线用统计接口给的序列（完整历史、金额），不用日志列表（只有最近几笔）
    drawEquity(FA._equitySeries || [], FA._equityN);
    loadFlaws();
  }

  async function loadFlaws() {
    const el = $("#flawBody");
    if (!el) return;
    try {
      const d = await api("/api/flaw-profile");
      const flaws = d.flaws || [];
      const saved = d.blocked_count || 0;
      const sc = d.scope || {};
      if (!flaws.length && !saved) {
        el.innerHTML = '<div class="empty">暂无交易数据（至少 3 笔）——有成交后自动画像</div>';
        return;
      }
      // 不打分：旧版那个 0-100 的"严重度"是占比乘系数凑出来的，看着像测量，其实不是。现在每条都写清样本量。
      const item = (f) => '<div class="flaw-item">' +
        '<div class="f-head"><b>' + esc(f.name) + '</b><span class="muted small">' + esc(f.tag) + "</span></div>" +
        '<div class="f-evi">' + esc(f.evidence) + '</div>' +
        '<div class="f-anti">💡 ' + esc(f.antidote) + "</div></div>";
      el.innerHTML =
        '<div class="mini-note" style="margin-bottom:6px">按 ' + (sc.n || 0) + " 笔真实成交的金额算出" +
        (sc.first ? "（" + sc.first + " ～ " + sc.last + "）" : "") + "，每条都带样本量，只列过了统计检验的</div>" +
        (saved ? '<div class="mini-note" style="margin-bottom:6px;color:var(--up)">🛡️ 风险闸门累计拦下 ' + saved + " 次开仓</div>" : "") +
        flaws.map(item).join("");
    } catch (e) {
      el.innerHTML = '<div class="empty">画像加载失败：' + esc(e.message) + "</div>";
    }
  }

  // 累计盈亏曲线（已平仓单按平仓先后累积，单位元——跨品种的点不能相加）
  function drawEquity(series, nTrades) {
    const cv = $("#equityChart");
    if (!cv) return;
    const cums = (series || []).map((p) => p[1]);
    if (cums.length < 2) { cv.style.display = "none"; return; }
    cv.style.display = "";
    const dpr = window.devicePixelRatio || 1;
    const w = cv.clientWidth || 400, h = 120;
    cv.width = w * dpr; cv.height = h * dpr;
    const ctx = cv.getContext("2d");
    ctx.scale(dpr, dpr);
    const cs = getComputedStyle(document.body);
    const grid = cs.getPropertyValue("--chart-grid").trim() || "#232b3b";
    const mut = cs.getPropertyValue("--muted").trim() || "#8a93a6";
    const up = cs.getPropertyValue("--up").trim() || "#f34e4e";
    const down = cs.getPropertyValue("--down").trim() || "#22c55e";
    const lo = Math.min(0, ...cums), hi = Math.max(0, ...cums);
    const pad = (hi - lo) * 0.1 || 1;
    const top = 8, bottom = 16;
    const y = (v) => top + (1 - (v - lo + pad) / (hi - lo + pad * 2)) * (h - top - bottom);
    const x = (i) => 8 + (i / (cums.length - 1)) * (w - 16);
    ctx.strokeStyle = grid; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(0, y(0)); ctx.lineTo(w, y(0)); ctx.stroke();
    ctx.fillStyle = mut; ctx.font = "10px sans-serif";
    ctx.fillText("0", 2, y(0) - 3);
    ctx.fillText(Math.round(cums[cums.length - 1]).toLocaleString(), 2, 10);
    ctx.strokeStyle = cums[cums.length - 1] >= 0 ? up : down;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    cums.forEach((v, i) => (i ? ctx.lineTo(x(i), y(v)) : ctx.moveTo(x(i), y(v))));
    ctx.stroke();
    ctx.fillStyle = ctx.strokeStyle;
    ctx.beginPath(); ctx.arc(x(cums.length - 1), y(cums[cums.length - 1]), 3, 0, 7); ctx.fill();
    ctx.fillStyle = mut;
    ctx.fillText("累计盈亏（元，" + (nTrades || cums.length) + " 笔已平）", 34, h - 4);
  }

  // 真实/模拟交易拆分：各自独立加载


  async function loadTrades() {
    const body = $("#tradesBody");
    try {
      ensureMults();  // 乘数表（持仓元的实时估值用；异步取，取到后下轮刷新生效）
      const d = await api("/api/trades?source=real");
      if (!(d.items || []).length) { body.innerHTML = '<tr><td colspan="8" class="empty">暂无记录——期货通持仓出现/消失会自动记录到这里</td></tr>'; return; }
      // 持仓置顶（可操作的最优先），其余按平仓时间倒序；分页渲染防几百行一次性铺满
      FA.state.tradesShown = FA.state.tradesShown || 80;
      const opens = d.items.filter((x) => x.status === "open").sort((a, b) => (b.ts || 0) - (a.ts || 0));
      const closed = d.items.filter((x) => x.status !== "open").sort((a, b) => (b.closed_ts || 0) - (a.closed_ts || 0));
      const ordered = opens.concat(closed);
      const shown = ordered.slice(0, FA.state.tradesShown);
      const multOf = (sym) => (_mults && _mults[sym.replace(/0$/, "")]) || null;

      const hm = (ms) => new Date(ms).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
      const durTxt = (ms) => {
        const m = Math.round(ms / 60000);
        if (m < 60) return m + "分";
        return (m / 60).toFixed(1) + "时";
      };
      const cls = (v) => (v > 0 ? "num-up" : v < 0 ? "num-down" : "muted");
      const sgn = (v, d_ = 1) => (v > 0 ? "+" : "") + (d_ === 0 ? v : v.toFixed(d_));

      // 按日分组：组头带当日小结
      const rows = [];
      let curDay = "__";
      shown.forEach((t) => {
        if (t.date && t.date !== curDay) {
          curDay = t.date;
          const dayItems = shown.filter((x) => x.date === t.date && x.status !== "open");
          // 当日小结合计用金额（接口给每笔统一了 yuan / fee；跨品种的点不能相加）
          const y = dayItems.reduce((s, x) => s + (x.yuan != null ? x.yuan : (x.result_yuan || 0)), 0);
          const f = dayItems.reduce((s, x) => s + (x.fee || 0), 0);
          const multiSym = new Set(dayItems.map((x) => x.symbol)).size > 1;
          const p = dayItems.reduce((s, x) => s + (x.result_pts || 0), 0);
          const sumHtml = dayItems.length
            ? " · " + dayItems.length + " 笔 · <span class='" + cls(y) + "'>" + sgn(y, 0) + " 元</span>" +
              (!multiSym ? " <span class='" + cls(p) + "'>（" + sgn(p) + " 点）</span>" : "") +
              (f ? " · 费 " + f.toFixed(1) + " 元" : "")
            : "";
          rows.push('<tr class="day-sep"><td colspan="8"><b>' + esc(t.date) + "</b>" + sumHtml + "</td></tr>");
        }
        const isLong = t.direction === "long";
        const isOpen = t.status === "open";
        // 时间：开→平（成交回报精确到分）；无时刻退化为日期
        let timeHtml = esc(t.date || "");
        if (t.ts) timeHtml = hm(t.ts) + (isOpen ? '<span class="muted small"> 起</span>' : "→" + (t.closed_ts ? hm(t.closed_ts) : "?"));
        // 结果：点 + 元（持仓元的实时估值 = 点×乘数×手数）
        let resHtml;
        if (isOpen && t.live && t.live.pnl_pts != null) {
          const p = t.live.pnl_pts;
          const m = multOf(t.symbol);
          const y = m ? p * m * (t.lots || 1) : null;
          resHtml = '<span class="' + cls(p) + '"><b>' + sgn(p) + '点</b></span>' +
            (y != null ? '<br><span class="' + cls(y) + ' small">' + sgn(y, 0) + "元</span>" : "") +
            '<br><span class="muted small">@' + fmtNum(t.live.price) + "</span>";
        } else {
          const y = t.yuan != null ? t.yuan : (t.result_yuan != null ? t.result_yuan : null);
          resHtml = t.result_pts != null
            ? '<span class="' + cls(t.result_pts) + '"><b>' + sgn(t.result_pts) + "点</b></span>" +
              (y != null ? '<br><span class="' + cls(y) + ' small">' + sgn(y, 0) + "元</span>" : "")
            : '<span class="muted">--</span>';
        }
        // 持时
        let holdTxt = "--";
        if (isOpen && t.ts) holdTxt = durTxt(Date.now() - t.ts) + '<span class="muted small"> 持有</span>';
        else if (t.ts && t.closed_ts) holdTxt = durTxt(t.closed_ts - t.ts);
        const actions = isOpen
          ? '<button class="link-btn" data-act="care" data-id="' + t.id + '" title="AI 持仓体检">🩺</button>' +
            '<button class="link-btn" data-act="mktclose" data-id="' + t.id + '" title="按当前市价一键平仓">💰</button>' +
            '<button class="link-btn" data-act="close" data-id="' + t.id + '">了结</button>' +
            '<button class="link-btn danger" data-act="del" data-id="' + t.id + '">删</button>'
          : '<button class="link-btn danger" data-act="del" data-id="' + t.id + '">删</button>';
        const viol = (t.violation || []).length
          ? '<span title="强行开仓：' + esc(t.violation.join("；")) + '" style="color:var(--danger)">🚫</span> ' : "";
        const srcChip = t.source === "ths-fill"
          ? '<span class="badge neutral" title="期货通成交回报直读（精确到秒/官方盈亏）">🧾</span>'
          : t.source === "ths-sync"
          ? '<span class="badge neutral" title="期货通持仓实时镜像">📺</span>'
          : '<span class="badge neutral" title="手动/导入">✍️</span>';
        const note = t.note ? ' title="' + esc(t.note) + '"' : "";
        rows.push("<tr" + note + ">" +
          '<td class="small" style="white-space:nowrap">' + timeHtml + "</td>" +
          "<td><b>" + esc(t.symbol) + "</b>" + (t.contract ? '<br><span class="muted small">' + esc(t.contract) + "</span>" : "") + "</td>" +
          "<td>" + viol + '<span class="badge ' + (isLong ? "bull" : "bear") + '">' + (isLong ? "多" : "空") + '</span><span class="muted small">×' + (t.lots || 1) + "</span></td>" +
          '<td class="r" style="white-space:nowrap;font-variant-numeric:tabular-nums">' + (t.entry != null ? fmtNum(t.entry) : '<span class="muted" title="这笔的开仓发生在成交捕获之前，开仓价未知；盈亏用期货通的官方金额">—</span>') + "→" + (isOpen ? '<span class="muted">持有</span>' : fmtNum(t.exit)) + "</td>" +
          '<td class="r">' + resHtml + "</td>" +
          '<td class="r small" style="white-space:nowrap">' + holdTxt + "</td>" +
          "<td>" + srcChip + (t.fee != null ? '<br><span class="muted small">费' + t.fee.toFixed(1) + "</span>" : "") + "</td>" +
          "<td>" + actions + "</td></tr>");
      });
      body.innerHTML = rows.join("") +
        (ordered.length > shown.length
          ? '<tr><td colspan="8" style="text-align:center"><button class="link-btn" id="btnTradesMore">📊 加载更多（已显 ' + shown.length + " / " + ordered.length + " 笔）</button></td></tr>"
          : "");
      drawEquity(FA._equitySeries || [], FA._equityN);
      $$("#tradesBody .link-btn").forEach((b) => {
        if (b.id === "btnTradesMore") return;
        b.addEventListener("click", async () => {
          const id = b.getAttribute("data-id"), act = b.getAttribute("data-act");
          const t = ordered.find((x) => x.id === id);  // 行数据按 id 现查（旧实现引用泄漏的外层 t，属隐患）
          if (!t) return;
          if (act === "care") {
            $("#tradeCareModal").classList.remove("hidden");
            $("#careTitle").textContent = id;
            $("#careBody").innerHTML = '<span class="typing">AI 体检中（约 10-30 秒）…</span>';
            try {
              const r = await api("/api/trades/" + id + "/review", { method: "POST" });
              const vTxt = r.verdict === "exit" ? "🚫 建议离场" : r.verdict === "reduce" ? "⚠ 建议减仓" : "✅ 可继续持有";
              const pnlTxt = r.pnl_pts == null ? "" : "（浮动 " + (r.pnl_pts > 0 ? "+" : "") + r.pnl_pts + " 点 @ " + fmtNum(r.price) + "）";
              const mLife = (r.advice || "").match(/(?:生死价位|生死线)[^\d\-]{0,14}(\d+(?:\.\d+)?)/);
              const lifeBtn = mLife
                ? '<button class="btn" id="btnCareAlert" style="margin-top:8px">🔔 对 ' + mLife[1] +
                  ' 设预警（触发即事件流+飞书）</button>'
                : "";
              $("#careBody").innerHTML = '<div class="mini-note" style="margin-bottom:8px">判定：<b>' + vTxt + "</b>" + esc(pnlTxt) + "</div>"
                + md(r.advice) + lifeBtn;
              if (mLife) {
                $("#btnCareAlert").addEventListener("click", async () => {
                  const dirBelow = (r.direction || "long") === "long";
                  try {
                    await api("/api/alerts", { method: "POST", body: JSON.stringify({
                      symbol: r.symbol, price: parseFloat(mLife[1]),
                      dir: dirBelow ? "below" : "above", note: "体检生死线",
                    }) });
                    alert("已设预警：" + r.symbol + (dirBelow ? " 跌破 " : " 升破 ") + mLife[1] + "\n触发时会进事件流并推飞书");
                    FA.pollShield && FA.pollShield();
                  } catch (err) { alert("设置失败：" + err.message); }
                });
              }
            } catch (err) {
              $("#careBody").innerHTML = '<span style="color:var(--danger)">体检失败：' + esc(err.message) + "</span>";
            }
            return;
          }
          if (act === "mktclose") {
            // 💰 一键市价平仓：取当前实时价自动填入
            if (!confirm("按当前市价一键平仓？")) return;
            const lv = t.live || {};
            if (lv.price == null) { alert("实时价未就绪，稍后再试"); return; }
            const sign = t.direction === "long" ? 1 : -1;
            const pnl = sign * (lv.price - t.entry);
            if (!confirm(`平仓价 ${lv.price}，浮动 ${pnl > 0 ? "+" : ""}${pnl.toFixed(1)} 点。确认？`)) return;
            try {
              await api("/api/trades/" + id, { method: "PATCH", body: JSON.stringify({ exit: lv.price }) });
              loadTrades(); loadStats(); loadThsSrc();
            } catch (err) { alert("平仓失败：" + err.message); }
            return;
          }
          if (act === "del") {
            if (!confirm("删除这条记录？")) return;
            await api("/api/trades/" + id, { method: "DELETE" });
          } else {
            const lv = t.live || {};
            let hint = "";
            if (lv.pnl_pts != null) {
              hint = lv.pnl_pts > 0 ? `当前浮动 +${lv.pnl_pts} 点` : `当前浮动 ${lv.pnl_pts} 点`;
              if (t.target_points && lv.pnl_pts > 0 && lv.pnl_pts < t.target_points * 0.5)
                hint += "\n⚠ 浮盈未及目标一半——确认不是怕回吐的早兑现？（处置效应）";
              if (lv.pnl_pts < 0 && t.stop_points && lv.pnl_pts > -t.stop_points)
                hint += "\n未到止损离场：若是主动认错可以；若是恐慌，请再看一眼计划。";
              if (t.stop_points && lv.pnl_pts <= -t.stop_points)
                hint += "\n止损已破——现在离场是执行纪律，不是认输。";
            }
            const exitStr = prompt("了结价（留空=仅标记了结，不填盈亏）\n" + hint, "");
            if (exitStr === null) return;
            const body = {};
            if (exitStr.trim() !== "" && !isNaN(parseFloat(exitStr))) body.exit = parseFloat(exitStr);
            else body.status = "closed";
            await api("/api/trades/" + id, { method: "PATCH", body: JSON.stringify(body) });
          }
          loadTrades(); loadStats(); loadThsSrc();
        });
      });
      const moreBtn = $("#btnTradesMore");
      if (moreBtn) moreBtn.addEventListener("click", () => { FA.state.tradesShown += 80; loadTrades(); });
    } catch (e) {
      body.innerHTML = '<tr><td colspan="8" class="empty">加载失败：' + esc(e.message) + "</td></tr>";
    }
  }



  // 📺 期货通数据源状态条（真实交易页：对接状态 + 今日自动记录数）
  async function loadThsSrc() {
    const el = $("#thsSrcStrip");
    if (!el) return;
    try {
      const [sync, shield] = await Promise.all([api("/api/ths-sync"), api("/api/shield-state")]);
      const last = sync.last || {};
      const lastTxt = last.ts ? new Date(last.ts).toLocaleTimeString("zh-CN", { hour12: false }) : "从未";
      const dy = shield.daily || {};
      const scanOk = last.ok;
      const fillsN = sync.fills_total || 0;
      el.innerHTML =
        (scanOk ? "🟢" : "⚪") + " 盯屏 <b>" + (sync.enabled ? "开" : "关") + "</b>" +
        " · 镜像 <b>" + (sync.mirror ? "开" : "关") + "</b>" +
        ' <span class="muted small">上次读取 ' + esc(lastTxt) + "</span>" +
        ' · 今日自动记录 <b>' + (dy.trades_today || 0) + "</b> 笔" +
        (fillsN ? ' · 🧾成交回报 <b>' + fillsN + "</b> 笔" : "") +
        ' <a class="link-btn" id="btnFillsDeep" title="翻页采集全部成交（10-20秒，会动鼠标——盘中勿用）">🧾补采</a>' +
        ' <span class="muted small">（持仓出现→自动记开仓；成交页可见时逐笔捕获）</span>';
      const fd = $("#btnFillsDeep");
      if (fd) fd.addEventListener("click", async () => {
        if (!confirm("补采全部成交记录？\n需要期货通窗口可见（最小化会自动恢复），过程中会接管鼠标键盘约 10-20 秒——盘中请勿使用。")) return;
        fd.textContent = "⏳采集中…";
        try {
          const r = await api("/api/ths-sync/fills-deep", { method: "POST" });
          alert("捕获 " + (r.captured || 0) + " 笔（新增 " + (r.new || 0) + "）→ 配对入账 " + (r.paired || 0) + " 笔"
            + (r.err ? "\n" + r.err : ""));
          loadThsSrc();
          loadTrades();
          loadStats();
        } catch (e) { alert("补采失败：" + e.message); }
        fd.textContent = "🧾补采";
      });
      el.classList.toggle("src-ok", !!sync.mirror);
    } catch (e) { el.innerHTML = '<span class="muted small">期货通状态读取失败</span>'; }
  }
  setInterval(() => { if (FA.state.currentView === "real") loadThsSrc(); }, 30000);

  // 开仓表单实时风险金额：点数 → 真金白银的痛感前置
  let _mults = null, _acctSize = 0;
  async function ensureMults() {
    if (_mults) return;
    try {
      const d = await api("/api/multipliers");
      _mults = d.multipliers || {};
      _acctSize = d.account_size || 0;
    } catch (e) { /* ignore */ }
  }




  // ================================================================ 心得视图

  async function loadNotes() {
    const el = $("#notesList");
    try {
      const d = await api("/api/notes");
      if (!(d.items || []).length) { el.innerHTML = '<div class="empty">暂无心得</div>'; return; }
      const item = (n) =>
        '<div class="note-item"><div class="n-head"><span class="n-title">' + esc(n.title) + "</span>" +
        '<span class="n-meta">' + esc(n.date) + (n.symbol ? " · " + esc(n.symbol) : "") + (n.tags ? " · #" + esc(n.tags) : "") + (n.synced ? " · 已同步" : "") + "</span>" +
        '<button class="link-btn danger" style="margin-left:auto" data-id="' + n.id + '">删</button></div>' +
        '<div class="n-content">' + esc(n.content) + "</div></div>";
      // ★ 最新 2 条展开，历史折叠
      const latest = d.items.slice(0, 2), older = d.items.slice(2);
      el.innerHTML = latest.map(item).join("") + (older.length
        ? '<details class="fold"><summary>历史心得 ' + older.length + " 条 ▾</summary>" + older.map(item).join("") + "</details>"
        : "");
      $$(".note-item .link-btn", el).forEach((b) => {
        b.addEventListener("click", async () => {
          await api("/api/notes/" + b.getAttribute("data-id"), { method: "DELETE" });
          loadNotes();
        });
      });
    } catch (e) {
      el.innerHTML = '<div class="empty">加载失败：' + esc(e.message) + "</div>";
    }
  }

  $("#noteForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      await api("/api/notes", {
        method: "POST",
        body: JSON.stringify({
          title: $("#nfTitle").value, content: $("#nfContent").value,
          symbol: $("#nfSymbol").value || null, tags: $("#nfTags").value,
        }),
      });
      $("#nfTitle").value = ""; $("#nfContent").value = ""; $("#nfTags").value = "";
      loadNotes();
    } catch (err) { alert("保存失败：" + err.message); }
  });

  $("#btnNoteSync").addEventListener("click", async () => {
    try {
      const d = await api("/api/notes/feishu-sync", { method: "POST" });
      alert("已同步 " + (d.synced || 0) + " 条到飞书");
      loadNotes();
    } catch (e) { alert("同步失败：" + e.message); }
  });

  // AI 复盘（元素已迁到人格分析区；缺失时静默跳过，绝不炸整个 IIFE）
  const _btnAiReview = $("#btnAiReview");
  if (_btnAiReview) _btnAiReview.addEventListener("click", async () => {
    const card = $("#reviewCard"), body = $("#reviewBody");
    if (!card || !body) return;
    card.style.display = ""; body.innerHTML = '<span class="typing">AI 复盘生成中（约 30-60 秒）…</span>';
    $("#btnReviewSave").style.display = "";
    try {
      const chats = FA.loadChatArchive ? FA.loadChatArchive() : [];
      const notes = await api("/api/notes");
      const d = await api("/api/ai/review", {
        method: "POST",
        body: JSON.stringify({ chats: chats.slice(-40), notes: notes.items || [] }),
      });
      body.innerHTML = md(d.report);
      FA._lastReview = d;
    } catch (e) {
      body.innerHTML = '<span style="color:var(--danger)">复盘失败：' + esc(e.message) + "</span>";
    }
  });

  const _btnReviewSave = $("#btnReviewSave");
  if (_btnReviewSave) _btnReviewSave.addEventListener("click", async () => {
    if (!FA._lastReview) { alert("还没有生成复盘报告"); return; }
    try {
      await api("/api/ai/review-save", { method: "POST", body: JSON.stringify({ report: FA._lastReview.report, stats: FA._lastReview.stats }) });
      alert("已存入飞书《AI 复盘报告》");
    } catch (e) { alert("保存失败：" + e.message); }
  });

  // ================================================================ 弹窗：简报 / 自检 / 画像

  $("#btnReport").addEventListener("click", async () => {
    $("#reportModal").classList.remove("hidden");
    $("#reportBody").textContent = "生成中…";
    try {
      let d = await api("/api/report");
      for (let i = 0; i < 30 && d.status === "generating"; i++) {
        await new Promise((r) => setTimeout(r, 3000));
        d = await api("/api/report");
      }
      $("#reportBody").innerHTML = d.status === "ready" ? md(d.report) : "生成超时，请稍后再试。";
    } catch (e) {
      $("#reportBody").textContent = "获取失败：" + e.message;
    }
  });

  $("#btnSelfcheck").addEventListener("click", async () => {
    $("#selfcheckModal").classList.remove("hidden");
    $("#selfcheckBody").textContent = "检查中…";
    try {
      await api("/api/health/run", { method: "POST" });
      let d;
      for (let i = 0; i < 20; i++) {
        await new Promise((r) => setTimeout(r, 1500));
        d = await api("/api/health");
        if (!d.running && (d.results || []).length) break;
      }
      $("#selfcheckBody").innerHTML = (d.results || []).map((r) =>
        '<div class="h-row"><span>' + (r.ok ? "✅" : "❌") + " " + esc(r.name) + '</span><span class="muted">' + esc(r.detail) + "（" + r.ms + "ms）</span></div>").join("");
    } catch (e) {
      $("#selfcheckBody").textContent = "自检失败：" + e.message;
    }
  });

  // 画像
  async function loadProfileModal() {
    $("#profileModal").classList.remove("hidden");
    try {
      const d = await api("/api/profile");
      renderProfile(d.profile || {});
    } catch (e) { /* ignore */ }
  }
  function renderProfile(p) {
    $("#pfStyle").value = p.style || "";
    $("#pfRisk").value = p.risk_preference || "";
    const aiEl = $("#pfAiSummary");
    if (aiEl) {
      aiEl.innerHTML = p.ai_summary ? md(p.ai_summary) : "";
      const tsEl = $("#pfSynTs");
      if (tsEl) {
        tsEl.textContent = p.ai_summary_ts
          ? "上次综合：" + new Date(p.ai_summary_ts).toLocaleString("zh-CN", { hour12: false }) : "";
      }
    }
    renderLessons(p.lessons || []);
  }
  $("#btnPfSynthesize").addEventListener("click", async () => {
    const btn = $("#btnPfSynthesize");
    btn.disabled = true; btn.textContent = "🧠 综合分析中（约 20-40 秒）…";
    try {
      const d = await api("/api/profile/synthesize", { method: "POST" });
      renderProfile(d.profile || {});
    } catch (err) {
      alert("综合画像失败：" + err.message);
    }
    btn.disabled = false; btn.textContent = "🧠 由真实记录综合画像";
  });
  function renderLessons(lessons) {
    $("#pfLessons").innerHTML = lessons.map((l, i) =>
      '<div class="lesson-item"><span>' + esc(l) + '</span><button class="link-btn danger" data-i="' + i + '">删</button></div>').join("") || '<div class="muted small">暂无教训记录</div>';
    $$("#pfLessons .link-btn").forEach((b) => {
      b.addEventListener("click", async () => {
        await api("/api/profile", { method: "POST", body: JSON.stringify({ remove_lesson: parseInt(b.getAttribute("data-i")) }) });
        const d = await api("/api/profile");
        renderLessons((d.profile || {}).lessons || []);
      });
    });
  }
  $("#btnProfile").addEventListener("click", loadProfileModal);
  $("#btnPfAddLesson").addEventListener("click", async () => {
    const v = $("#pfLesson").value.trim();
    if (!v) return;
    const body = { add_lesson: v };
    if ($("#pfStyle").value.trim()) body.style = $("#pfStyle").value.trim();
    if ($("#pfRisk").value.trim()) body.risk_preference = $("#pfRisk").value.trim();
    await api("/api/profile", { method: "POST", body: JSON.stringify(body) });
    $("#pfLesson").value = "";
    const d = await api("/api/profile");
    renderLessons((d.profile || {}).lessons || []);
  });

  // 盯盘设置 / 测试
  $("#btnMonitorTest").addEventListener("click", async () => {
    try { await api("/api/monitor/test", { method: "POST" }); FA.pollEvents(); } catch (e) { alert(e.message); }
  });
  $("#btnMonitorCfg").addEventListener("click", async () => {
    const sens = prompt("灵敏度（0.5 灵敏 / 1 标准 / 2 迟钝）：", "1");
    if (sens === null) return;
    try {
      await api("/api/monitor/config", { method: "POST", body: JSON.stringify({ enabled: true, sensitivity: parseFloat(sens) || 1 }) });
      alert("已保存");
    } catch (e) { alert(e.message); }
  });

  // ================================================================ 交割单导入（新版见下方多文件实现）+ 历史交易复盘

  $("#btnTradeReview").addEventListener("click", () => { $("#tradeReviewModal").classList.remove("hidden"); });
  $("#btnTradeReviewGo").addEventListener("click", async () => {
    const body = $("#tradeReviewBody");
    body.innerHTML = '<span class="typing">AI 复盘生成中（约 30-60 秒）…</span>';
    FA._lastTradeReview = null;
    const days = parseInt($("#trDays").value, 10) || 0;
    const symbols = ($("#trSymbols").value || "").split(/[,，\s]+/).map((s) => s.trim().toUpperCase()).filter(Boolean);
    try {
      const d = await api("/api/ai/trade-review", { method: "POST", body: JSON.stringify({ days, symbols }) });
      body.innerHTML = md(d.report);
      FA._lastTradeReview = d;
    } catch (e) {
      body.innerHTML = '<span style="color:var(--danger)">生成失败：' + esc(e.message) + "</span>";
    }
  });
  $("#btnTradeReviewSave").addEventListener("click", async () => {
    if (!FA._lastTradeReview) { alert("还没有生成复盘报告"); return; }
    try {
      await api("/api/ai/review-save", { method: "POST", body: JSON.stringify({ report: FA._lastTradeReview.report, stats: FA._lastTradeReview.stats }) });
      alert("已存入飞书《AI 复盘报告》");
    } catch (e) { alert("保存失败：" + e.message); }
  });

  // 模拟页：模拟引擎与你的实盘并列（同一时间段起）。两边口径不同，不做高低结论：
  // 模拟跨品种只能比"平均每笔收益率"（点不能加、金额会被原油这类大合约带偏），实盘报金额
  async function loadVersus() {
    const el = $("#versusBody");
    if (!el) return;
    try {
      const sim = await api("/api/auto-sim");
      const range = (sim.stats || {}).range || {};
      const since = range.first ? "&since=" + encodeURIComponent(range.first) : "";
      const [stats, risk] = await Promise.all([
        api("/api/trades/stats?source=real" + since),
        api("/api/risk-profile"),
      ]);
      const tot = (sim.stats || {}).total || {};
      const ov = (stats || {}).overview || {};
      const money = (v) => (v == null ? "--" : (v > 0 ? "+" : "") + Math.round(v).toLocaleString() + " 元");
      const pct = (v) => (v == null ? "--" : (v > 0 ? "+" : "") + (+v).toFixed(2) + "%");
      // 失血时段对照：同一钟点，你的实录（金额）和规则信号（收益率）各自的结果。样本不足 10 笔就只报笔数
      const simHours = {};
      (sim.hour_stats || []).forEach((h) => { simHours[h.hour] = h; });
      const hourRows = (risk.bad_hours || []).map((bh) => {
        const sh = simHours[bh.hour];
        const simTxt = !sh ? "规则信号未在这个钟点开过仓"
          : sh.n < 10 ? "规则信号 " + sh.n + " 笔（样本不足，不比较）"
          : "规则信号 " + sh.n + " 笔 · 平均每笔 " + pct(sh.avg_ret_pct);
        return '<div class="flaw-item"><div class="f-head"><b>' + String(bh.hour).padStart(2, "0") + ":00</b> 你的实录 " +
          bh.n + " 笔 · 均 " + money(bh.avg_yuan) + "（±" + Math.round(2 * (bh.se || 0)).toLocaleString() + "）</div>" +
          '<div class="f-evi">' + simTxt + "</div></div>";
      }).join("");
      el.innerHTML =
        '<div class="mini-note" style="margin-bottom:6px">' + (range.first ? range.first + " 起。" : "") +
        "模拟和实盘口径不同，只并列、不下高低结论：模拟跨品种只能比平均每笔收益率，实盘报金额</div>" +
        '<div class="kv"><span class="k">🤖 系统模拟</span><span class="v">' +
        (tot.count ? tot.count + " 笔 · 胜率 " + tot.win_rate + "% · 平均每笔 " + pct(tot.avg_ret_pct) : "暂无平仓") + "</span></div>" +
        '<div class="kv"><span class="k">👤 你的实盘（同期）</span><span class="v">' +
        (ov.count ? ov.count + " 笔 · 胜率 " + (ov.win_rate != null ? ov.win_rate : "--") + "% · 合计 " + money(ov.total_yuan) : "同期无平仓") + "</span></div>" +
        (hourRows ? '<div style="margin-top:8px"><b>⏰ 失血时段对照</b>' + hourRows + "</div>" : "");
    } catch (e) { /* ignore */ }
  }

  // 实盘战绩加持②：解禁试炼场——判停品种的模拟重建进度
  async function loadTrial() {
    const card = $("#trialCard"), body = $("#trialBody");
    if (!card) return;
    try {
      const d = await api("/api/auto-sim");
      const trials = d.trial || [];
      if (!trials.length) { card.classList.add("hidden"); return; }
      card.classList.remove("hidden");
      body.innerHTML =
        '<div class="mini-note" style="margin-bottom:8px">实盘被实录风控判停的品种，规则信号会在模拟沙盒里继续记录（1 手）。<b>这只是规则信号在该品种上的沙盒记录，不是你在这个品种上的优势</b>；记录满 30 笔、且平均每笔收益率高出 0 达 2 倍标准误，才算有统计上的说法。</div>' +
        trials.map((t) => {
          const pct = Math.min(100, Math.round(t.n / 30 * 100));
          const bar = '<div style="background:var(--panel-2);border-radius:4px;height:10px;margin:6px 0"><div style="width:' + pct + '%;height:100%;border-radius:4px;background:var(--' + (t.total_pts > 0 ? "up" : "warn") + ')"></div></div>';
          return '<div class="flaw-item"><div class="f-head"><b>' + esc(t.symbol) + '</b> ' +
            (t.ready ? '<span class="badge fatal" style="background:var(--up);border-color:var(--up)">✅ 沙盒记录已达统计标准</span>'
              : "记录还差 " + t.need + " 笔") + "</div>" + bar +
            '<div class="f-evi">沙盒 ' + t.n + '/30 笔 · 胜率 ' + t.win_rate + '% · 盈亏比 ' + (t.plr == null ? "—" : t.plr) +
            " · 平均每笔收益率 " + (t.ret_pct == null ? "—" : (t.ret_pct > 0 ? "+" : "") + (+t.ret_pct).toFixed(2) + "%") +
            ' · 累计 <span class="' + (t.total_pts > 0 ? "num-up" : "num-down") + '">' + (t.total_pts > 0 ? "+" : "") + t.total_pts + " 点 / " +
            (t.total_yuan > 0 ? "+" : "") + Math.round(t.total_yuan || 0).toLocaleString() + " 元</span></div></div>";
        }).join("");
    } catch (e) { card.classList.add("hidden"); }
  }

  // 模拟页
  async function loadSimTrades() {
    const body = $("#simTradesBody");
    if (!body) return;
    try {
      const d = await api("/api/trades?source=auto");
      if (!(d.items || []).length) { body.innerHTML = '<tr><td colspan="8" class="empty">暂无模拟交易——自动引擎在跑，信号触发后自动记录；或用左侧表单手动模拟</td></tr>'; return; }
      body.innerHTML = d.items.map((t) => {
        const isLong = t.direction === "long";
        let pnlHtml;
        // 单笔的点数只在该品种内有意义，旁边带上折算金额（原油 1 点 1,000 元、甲醇 1 点 10 元）
        ensureMults();
        const yuanOf = (pts, sym, lots) => {
          const m = _mults && _mults[String(sym || "").replace(/0$/, "")];
          return m ? pts * m * (lots || 1) : null;
        };
        if (t.status === "open" && t.live) {
          const p = t.live.pnl_pts;
          const y = yuanOf(p, t.symbol, t.lots);
          pnlHtml = '<span class="' + pctCls(p) + '">' + (p > 0 ? "+" : "") + p + "点</span>" +
            (y != null ? '<br><span class="' + pctCls(y) + ' small">' + (y > 0 ? "+" : "") + Math.round(y).toLocaleString() + "元</span>" : "") +
            '<br><span class="muted small">@' + fmtNum(t.live.price) + "</span>";
        } else if (t.result_pts != null) {
          pnlHtml = '<span class="' + pctCls(t.result_pts) + '">' + (t.result_pts > 0 ? "+" : "") + t.result_pts + "点</span>" +
            (t.yuan != null ? '<br><span class="' + pctCls(t.yuan) + ' small">' + (t.yuan > 0 ? "+" : "") + Math.round(t.yuan).toLocaleString() + "元</span>" : "");
        } else {
          pnlHtml = '<span class="muted">--</span>';
        }
        const note = t.note ? '<br><span class="muted small" title="' + esc(t.note) + '">' + esc(t.note.slice(0, 14)) + (t.note.length > 14 ? "…" : "") + "</span>" : "";
        const acts = t.status === "open"
          ? '<button class="link-btn" data-act="mktclose" data-id="' + t.id + '" title="按当前市价平仓">💰</button>' +
            '<button class="link-btn" data-act="close" data-id="' + t.id + '">了结</button>' +
            '<button class="link-btn danger" data-del="' + t.id + '">删</button>'
          : '<button class="link-btn danger" data-del="' + t.id + '">删</button>';
        return "<tr><td>" + esc(t.date) + "</td><td><b>" + esc(t.symbol) + "</b>" + note + "</td>" +
          '<td><span class="badge ' + (isLong ? "bull" : "bear") + '">' + (isLong ? "多" : "空") + "</span> " + (t.lots || 1) + "手</td>" +
          '<td class="r">' + fmtNum(t.entry) + '</td><td class="r">' + (t.stop_points || "--") + '</td><td class="r">' + (t.target_points || "--") + '</td>' +
          '<td class="r">' + pnlHtml + "</td><td>" + acts + "</td></tr>";
      }).join("");
      $$("#simTradesBody [data-del]").forEach((b) => {
        b.addEventListener("click", async () => {
          if (!confirm("删除？")) return;
          await api("/api/trades/" + b.getAttribute("data-del"), { method: "DELETE" });
          loadSimTrades();
        });
      });
      $$("#simTradesBody [data-act]").forEach((b) => {
        b.addEventListener("click", async () => {
          const id = b.getAttribute("data-id"), act = b.getAttribute("data-act");
          const row = Array.from(document.querySelectorAll("#simTradesBody tr"))
            .find((r) => r.innerHTML.indexOf('data-id="' + id + '"') >= 0);
          const live = ((d.items || []).find((x) => x.id === id) || {}).live || {};
          if (act === "mktclose") {
            if (live.price == null) { alert("实时价未就绪，稍后再试"); return; }
            if (!confirm("按 " + live.price + " 市价平仓这笔模拟单？")) return;
            try {
              await api("/api/trades/" + id, { method: "PATCH", body: JSON.stringify({ exit: live.price }) });
              loadSimTrades(); loadSimStats(); loadVersus(); loadTrial();
            } catch (err) { alert("平仓失败：" + err.message); }
            return;
          }
          if (act === "close") {
            const v = prompt("了结价（留空=仅标记了结）：", "");
            if (v === null) return;
            const body2 = v.trim() !== "" && !isNaN(parseFloat(v)) ? { exit: parseFloat(v) } : { status: "closed" };
            await api("/api/trades/" + id, { method: "PATCH", body: JSON.stringify(body2) });
            loadSimTrades(); loadSimStats(); loadVersus(); loadTrial();
          }
        });
      });
    } catch (e) {
      body.innerHTML = '<tr><td colspan="8" class="empty">加载失败：' + esc(e.message) + "</td></tr>";
    }
  }
  async function loadSimStats() {
    const el = $("#simStatsBody");
    if (!el) return;
    try {
      const d = await api("/api/auto-sim");
      const st = d.stats || {};
      const t = st.today || {};
      const tot = st.total || {};
      const fn = st.funnel || {};
      // 模拟引擎跨品种开单：只能比"平均每笔收益率"（点不能加，金额会被原油这类大合约一个品种带偏）
      const pct = (v) => (v == null ? "--" : (v > 0 ? "+" : "") + (+v).toFixed(2) + "%");
      const money = (v) => (v == null ? "--" : (v > 0 ? "+" : "") + Math.round(v).toLocaleString() + " 元");
      el.innerHTML = '<div class="kv-list">' +
        '<div class="kv"><span class="k">今日战绩</span><span class="v">' + (t.count ? t.count + " 笔 · 胜率 " + t.win_rate + "% · 平均每笔 " + pct(t.avg_ret_pct) : "暂无平仓") + "</span></div>" +
        '<div class="kv"><span class="k">累计战绩</span><span class="v">' + (tot.count ? tot.count + " 笔 · 胜率 " + tot.win_rate + "% · 平均每笔 " + pct(tot.avg_ret_pct) +
          ' <span class="muted small">（按 1 手折成金额 ' + money(tot.total_yuan) + "）</span>" : "尚无闭环") + "</span></div>" +
        '<div class="kv"><span class="k">持仓中</span><span class="v">' + (st.open_count || 0) + " 笔</span></div>" +
        (fn.scans ? '<div class="kv"><span class="k">信号漏斗</span><span class="v">' + fn.scans + "扫→" + (fn.resonance || 0) + "共振→" + (fn.opened || 0) + "开</span></div>" : "") +
        '<div class="kv"><span class="k">引擎状态</span><span class="v">' + (d.enabled ? "✅ 运行中" : "⛔ 未启用") + '</span></div></div>';
    } catch (e) { /* ignore */ }
  }

  // 交易计划：信号+风控 → 入场区/止损/目标/手数
  async function loadPlans() {
    const el = $("#planBody");
    if (!el) return;
    el.innerHTML = '<div class="empty">⏳ 扫描全品种中（约 20 秒）…</div>';
    try {
      const res = await fetch("/api/trade-plan");
      const d = await res.json();
      const plans = d.plans || [];
      if (!plans.length) {
        el.innerHTML = '<div class="mini-note">当前无可交易信号（全部观望或判停）——等信号明确再动手</div>';
        return;
      }
      const dirBadge = (dir) =>
        dir === "long" ? '<span class="badge bull">多</span>' : '<span class="badge bear">空</span>';
      const confColor = (c) => c >= 70 ? "var(--up)" : c >= 50 ? "var(--warn)" : "var(--muted)";
      el.innerHTML =
        '<table class="table"><thead><tr>' +
        '<th>品种</th><th>方向</th><th>置信</th><th>入场区</th><th>止损</th><th>目标</th><th>手数</th><th>关键证据</th>' +
        '</tr></thead><tbody>' +
        plans.map((p) => {
          const risk = p.risk_note ? '<br><span style="color:var(--danger);font-size:10px">' + esc(p.risk_note) + "</span>" : "";
          return "<tr>" +
            '<td><b>' + esc(p.symbol) + '</b><br><span class="muted small">' + esc(p.name || "") + "</span>" + risk + "</td>" +
            "<td>" + dirBadge(p.direction) + "</td>" +
            '<td style="color:' + confColor(p.confidence) + ';font-weight:700">' + p.confidence + "%</td>" +
            '<td class="r">' + esc(p.entry_zone) + "</td>" +
            '<td class="r" style="color:var(--danger)">' + p.stop + "</td>" +
            '<td class="r" style="color:var(--up)">' + p.target + "</td>" +
            '<td class="r">' + p.lots + "手</td>" +
            '<td class="small" style="max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="' +
            esc(p.evidence.join("；")) + '">' + esc((p.evidence[0] || "") + (p.evidence[1] ? "；" + p.evidence[1] : "")) + "</td>" +
            "</tr>";
        }).join("") + "</tbody></table>" +
        '<div class="mini-note" style="margin-top:4px">' + esc(d.note || "") + " · 判停品种已自动排除</div>";
    } catch (e) { el.innerHTML = '<div class="empty">加载失败：' + esc(e.message) + "</div>"; }
  }
  const btnPlanRefresh = $("#btnPlanRefresh");
  if (btnPlanRefresh) btnPlanRefresh.addEventListener("click", () => {
    btnPlanRefresh.disabled = true;
    loadPlans().finally(() => { btnPlanRefresh.disabled = false; });
  });

  // 统一交易台：只显示实盘持仓+操作建议（不混信号/计划表）
  async function loadDesk() {
    const el = $("#deskBody");
    if (!el) return;
    try {
      const res = await fetch("/api/position-advice");
      const d = await res.json();
      const ps = d.positions || [];
      if (!ps.length) {
        el.innerHTML = '<div class="mini-note" style="padding:16px 0;text-align:center">📭 当前无持仓<br><span class="muted small">开仓后自动显示健康评估与操作建议</span></div>';
        return;
      }
      el.innerHTML = ps.map((p) => {
        const hColor = p.health === "healthy" ? "var(--up)" : p.health === "danger" ? "var(--danger)" : "var(--warn)";
        const aColor = p.action.includes("平") || p.action.includes("减") ? "var(--danger)" :
          p.action.includes("增") ? "var(--up)" : "var(--warn)";
        const pnlCls = (p.float_pnl || 0) > 0 ? "num-up" : "num-down";
        const code = p.symbol.length > 3 ? p.symbol : p.symbol; // THS code if available
        return '<div style="border-left:3px solid ' + hColor + ';padding:10px 14px;margin:6px 0;background:var(--panel-2);border-radius:8px">' +
          '<div style="display:flex;justify-content:space-between;align-items:center">' +
            '<div><b style="font-size:16px">' + esc(p.symbol) + '</b> ' +
              '<span class="badge ' + (p.direction === "long" ? "bull" : "bear") + '">' + (p.direction === "long" ? "多" : "空") + '</span>' +
              ' ' + p.lots + '手 @ ' + p.entry +
              (p.risk_note ? ' <span style="color:var(--danger);font-size:11px">' + esc(p.risk_note) + '</span>' : '') + '</div>' +
            '<div class="' + pnlCls + '" style="font-size:20px;font-weight:700">' + (p.float_pnl > 0 ? "+" : "") + p.float_pnl + ' 点</div>' +
          '</div>' +
          '<div style="margin-top:8px;font-size:13px">' +
            '<span style="color:' + hColor + ';font-weight:700">' + p.health_txt + '</span>' +
            ' · <span style="color:' + aColor + ';font-weight:700;font-size:14px">' + p.action + '</span>' +
          '</div>' +
          '<div style="margin-top:4px;font-size:12px;color:var(--muted)">' + esc(p.action_detail) + '</div>' +
          '<div style="margin-top:4px;font-size:12px">止损 <b style="color:var(--danger)">' + p.stop_price + '</b>' +
            ' · 目标 <b style="color:var(--up)">' + p.target_price + '</b>' +
            ' · 信号置信 ' + p.signal_conf + '%' +
            (p.trap_risk >= 60 ? ' · <span style="color:var(--danger)">陷阱' + p.trap_risk + '</span>' : '') + '</div>' +
          '</div>';
      }).join("");
    } catch (e) {
      el.innerHTML = '<div class="empty">加载失败：' + esc(e.message) + '</div>';
    }
  }
  // 交易台按钮
  const btnDeskScan = $("#btnDeskScan");
  if (btnDeskScan) btnDeskScan.addEventListener("click", async () => {
    btnDeskScan.disabled = true; btnDeskScan.textContent = "⏳";
    try { await fetch("/api/ths-sync/scan", { method: "POST" }); } catch (e) {}
    btnDeskScan.disabled = false; btnDeskScan.textContent = "▶ 扫描";
    loadDesk();
  });
  const btnMirror = $("#btnThsMirror");
  if (btnMirror) btnMirror.addEventListener("click", async () => {
    try {
      const cur = (await (await fetch("/api/ths-sync")).json()).mirror;
      if (!confirm(cur ? "关闭镜像？" : "开启镜像？\n持仓出现→自动建仓；消失→自动平仓\n只动镜像单，手动单绝不自动平")) return;
      await fetch("/api/ths-sync", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mirror: !cur }) });
    } catch (e) { alert(e.message); }
    loadDesk();
  });

  // 持仓建议渲染（renderThs 和 30s 定时器共用）
  function _renderPosAdvice(pb, adv) {
    const ps = adv.positions || [];
    if (!ps.length) { pb.innerHTML = '<div class="empty">无持仓</div>'; return; }
    pb.innerHTML = ps.map((p) => {
      const hColor = p.health === "healthy" ? "var(--up)" : p.health === "danger" ? "var(--danger)" : "var(--warn)";
      const aColor = p.action.includes("平") || p.action.includes("减") ? "var(--danger)" :
        p.action.includes("增") ? "var(--up)" : "var(--warn)";
      const pnlCls = (p.float_pnl || 0) > 0 ? "num-up" : "num-down";
      return '<div style="border-left:3px solid ' + hColor + ';padding:8px 12px;margin:4px 0;background:var(--panel-2);border-radius:6px">' +
        '<div style="display:flex;justify-content:space-between;align-items:center">' +
          '<div><b style="font-size:15px">' + esc(p.symbol) + '</b> ' +
            '<span class="badge ' + (p.direction === "long" ? "bull" : "bear") + '">' + (p.direction === "long" ? "多" : "空") + '</span>' +
            ' ' + p.lots + '手 @ ' + p.entry + '</div>' +
          '<div class="' + pnlCls + '" style="font-size:18px;font-weight:700">' + (p.float_pnl > 0 ? "+" : "") + p.float_pnl + ' 点</div>' +
        '</div>' +
        '<div style="margin-top:6px;font-size:12px">' +
          '<span style="color:' + hColor + ';font-weight:700">' + p.health_txt + '</span>' +
          ' · <span style="color:' + aColor + ';font-weight:700;font-size:13px">' + p.action + '</span>' +
          (p.risk_note ? ' · <span style="color:var(--danger)">' + esc(p.risk_note) + '</span>' : '') +
        '</div>' +
        (p.personal ? '<div style="margin-top:3px;font-size:11px;color:var(--accent,#2563eb);padding:2px 6px;border-radius:4px;background:color-mix(in srgb,var(--accent,#2563eb) 5%,transparent)">👤 ' + esc(p.personal) + "</div>" : "") +
        '<div style="margin-top:4px;font-size:12px;color:var(--muted)">' + esc(p.action_detail) + '</div>' +
        '<div style="margin-top:3px;font-size:11px;color:var(--muted)">止损 <b style="color:var(--danger)">' + p.stop_price + '</b>' +
          ' · 目标 <b style="color:var(--up)">' + p.target_price + '</b>' +
          ' · 信号置信 ' + p.signal_conf + '%' +
          (p.trap_risk >= 60 ? ' · <span style="color:var(--danger)">陷阱' + p.trap_risk + '</span>' : '') + '</div>' +
        '</div>';
    }).join("");
  }

  // 盘前就绪检查
  const btnPremarket = $("#btnPremarket");
  if (btnPremarket) btnPremarket.addEventListener("click", async () => {
    btnPremarket.disabled = true;
    try {
      const d = await api("/api/premarket-check");
      const checks = d.checks || [];
      const summary = d.ready ? "✅ 全部就绪" : "⚠️ 有待处理项";
      alert(summary + "\n\n" + checks.map((c) =>
        (c.ok ? "✅" : "❌") + " " + c.name + ": " + c.detail
      ).join("\n"));
    } catch (e) { alert("检查失败：" + e.message); }
    btnPremarket.disabled = false;
  });

  // 盘面信号：四方资金 → 多/空/观望 + 短中长三期（工作台时 60s 自动刷新）
  async function loadSignals() {
    const el = $("#signalBody");
    if (!el) return;
    try {
      const d = await api("/api/signals");
      const sigs = d.signals || [];
      if (!sigs.length) { el.innerHTML = '<div class="empty">暂无信号</div>'; return; }
      if (!FA.state._sigTimer) {
        FA.state._sigTimer = setInterval(() => {
          if (FA.state.currentView === "work") loadSignals();
        }, 60000);
      }
      const dirBadge = (dir) =>
        dir === "long" ? '<span class="badge bull">多</span>'
        : dir === "short" ? '<span class="badge bear">空</span>'
        : '<span class="badge neutral">观望</span>';
      const tfBadge = (dir) =>
        dir === "long" ? '<span style="color:var(--up)">多</span>'
        : dir === "short" ? '<span style="color:var(--down)">空</span>'
        : '<span class="muted">中</span>';
      el.innerHTML = '<table class="table"><thead><tr>' +
        '<th>品种</th><th>方向</th><th>置信</th><th>短</th><th>中</th><th>长</th><th>关键证据</th></tr></thead><tbody>' +
        sigs.map((s) => {
          const conf_color = s.confidence >= 60 ? "var(--up)" : s.confidence >= 35 ? "var(--warn)" : "var(--muted)";
          const risk = s.risk_note ? '<br><span style="color:var(--danger);font-size:10px">⚠ ' + esc(s.risk_note) + "</span>" : "";
          return "<tr>" +
            '<td><b>' + esc(s.symbol) + "</b><br><span class=\"muted small\">" + esc(s.name || "") + "</span>" + risk + "</td>" +
            "<td>" + dirBadge(s.direction) + "</td>" +
            '<td style="color:' + conf_color + ';font-weight:700">' + s.confidence + "%</td>" +
            "<td>" + tfBadge(s.timeframes.short.direction) + "</td>" +
            "<td>" + tfBadge(s.timeframes.medium.direction) + "</td>" +
            "<td>" + tfBadge(s.timeframes.long.direction) + "</td>" +
            '<td class="small" style="max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="' +
            esc(s.evidence.join("；")) + '">' + esc((s.evidence[0] || "") + (s.evidence[1] ? "；" + s.evidence[1] : "")) + "</td>" +
            "</tr>";
        }).join("") + "</tbody></table>" +
        '<div class="mini-note" style="margin-top:4px">短=当前信号 · 中=20日趋势 · 长=供需结构 · 置信度≥60%信号较强 · 判停品种强制观望</div>';
    } catch (e) { el.innerHTML = '<div class="empty">加载失败：' + esc(e.message) + "</div>"; }
  }


  function renderThs(d) {
    const el = $("#thsBody");
    const last = d.last || {};
    const btn = $("#btnThsToggle");
    if (btn) btn.textContent = d.enabled ? "关闭" : "开启";
    const bm = $("#btnThsMirror");
    if (bm) { bm.textContent = d.mirror ? "🪞 镜像中" : "🪞 镜像"; bm.style.color = d.mirror ? "var(--up)" : ""; }
    const pos = d.positions || [];
    // ---- 持仓健康 + 操作建议（极简卡片） ----
    if (pos.length) {
      el.innerHTML = '<div id="posAdviceBody"><div class="empty">评估中…</div></div>' +
        ((d.log || []).slice(0, 2).length ? '<div class="mini-note" style="margin-top:4px">' + d.log.slice(0, 2).map(esc).join("<br>") + "</div>" : "");
      api("/api/position-advice").then((adv) => {
        const pb = $("#posAdviceBody");
        if (pb) _renderPosAdvice(pb, adv);
      }).catch(() => {
        const pb = $("#posAdviceBody");
        if (pb) pb.innerHTML = '<div class="empty">建议获取失败</div>';
      });
    } else {
      el.innerHTML =
        '<div class="kv"><span class="k">状态</span><span class="v">' +
        (last.ok ? "✅ " + new Date(last.ts).toLocaleTimeString("zh-CN", { hour12: false }) : (last.err || "未读取")) +
        (d.enabled ? ' · <span style="color:var(--up)">同步中</span>' : "") +
        (d.mirror ? ' · <span style="color:var(--up)">镜像</span>' : "") + "</span></div>" +
        '<div class="mini-note" style="margin-top:6px">当前无持仓。开仓后自动显示健康评估与操作建议。</div>' +
        ((d.log || []).slice(0, 2).length ? '<div class="mini-note">' + d.log.slice(0, 2).map(esc).join("<br>") + "</div>" : "");
    }
    const bw = $("#btnThsWatch");
    if (bw) bw.addEventListener("click", () => {
      const cur = FA.watch();
      const add = (d.quotes || []).map((q) => {
        const m = q.code.match(/^([A-Za-z]{1,2})\d{3,4}$/);
        return m ? (m[1].toUpperCase() + "0") : null;
      }).filter((s) => s && !cur.includes(s));
      if (!add.length) { alert("自选已全部同步过"); return; }
      FA.setWatch(cur.concat(add));
      alert("已加入 " + add.join("、") + "（主力连续合约）");
      if (FA.pollQuotes) FA.pollQuotes(true);
    });
  }
  const btnThsMirror = $("#btnThsMirror");
  if (btnThsMirror) btnThsMirror.addEventListener("click", async () => {
    const cur = (await api("/api/ths-sync")).mirror;
    const msg = cur
      ? "关闭镜像落账？（已生成的镜像记录保留）"
      : "开启镜像落账？\n\n期货通持仓出现→自动建仓记录；消失→自动按现价平仓。\n· 只动「ths-sync 镜像单」，你的手动记录绝不被自动平仓\n· 判停品种新仓会触发 G12 红线提醒\n· 建议先在下次真实持仓时验证解析数值一致后再开启";
    if (!confirm(msg)) return;
    btnThsMirror.disabled = true;
    try { await api("/api/ths-sync", { method: "POST", body: JSON.stringify({ mirror: !cur }) }); }
    catch (e) { alert(e.message); }
    btnThsMirror.disabled = false;
    loadDesk(); loadThsSrc();
  });

  // 交易人格分析页
  // 月度盈亏（金额）：只并列各月数字，不做环比箭头——月与月之间差几笔大单就会翻转，箭头是把噪声当趋势
  async function loadMonthly() {
    const el = $("#monthlyBody");
    if (!el) return;
    try {
      const d = await api("/api/trades/monthly");
      const ms = d.months || [];
      if (!ms.length) { el.innerHTML = '<div class="empty">暂无已平仓记录</div>'; return; }
      const maxAbs = Math.max(1, ...ms.map((m) => Math.abs(m.total_yuan || 0)));
      const money = (v) => (v == null ? "—" : (v > 0 ? "+" : "") + Math.round(v).toLocaleString());
      const rows = ms.slice().reverse().map((m) => {
        const w = Math.max(4, Math.round(Math.abs(m.total_yuan || 0) / maxAbs * 72));
        const bar = '<i class="risk-bar" style="width:' + w + 'px;background:var(--' + ((m.total_yuan || 0) > 0 ? "up" : "down") + ')"></i>';
        return "<tr><td><b>" + esc(m.month) + "</b></td><td>" + m.n + "</td>" +
          '<td style="white-space:nowrap">' + bar + '<span class="' + ((m.total_yuan || 0) > 0 ? "num-up" : "num-down") + '">' +
          money(m.total_yuan) + "</span></td><td>" + money(m.net_yuan) + "</td>" +
          "<td>" + m.win_rate + "%</td><td>" + (m.plr == null ? "—" : m.plr) + "</td>" +
          '<td style="color:' + (m.violations ? "var(--danger)" : "var(--muted)") + '">' + (m.violations || 0) + "</td></tr>";
      }).join("");
      el.innerHTML =
        '<table class="table"><thead><tr><th>月份</th><th>笔数</th><th>盈亏（元）</th><th>扣费后（元）</th><th>胜率</th><th>盈亏比</th><th>强行违规</th></tr></thead><tbody>' +
        rows + "</tbody></table>" +
        '<div class="mini-note" style="margin-top:6px">金额按各品种点值折算后合计；盈亏比 = 均赚 ÷ 均亏（金额）。只有一两笔的月份别当趋势看</div>';
    } catch (e) { el.innerHTML = '<div class="empty">加载失败：' + esc(e.message) + "</div>"; }
  }

  // 实录风控：用真实成交按金额推导的风控线（品种判停/减、方向禁令、失血时段）。每条判定都要求均值超出标准误
  async function loadRiskProfile() {
    const el = $("#riskBody");
    if (!el) return;
    try {
      const d = await api("/api/risk-profile");
      const money = (v) => (v == null ? "--" : (v > 0 ? "+" : "") + Math.round(v).toLocaleString());
      const entries = Object.entries(d.symbols || {}).sort((a, b) => a[1].total_yuan - b[1].total_yuan);
      const stops = entries.filter(([, v]) => v.verdict === "停");
      const reduces = entries.filter(([, v]) => v.verdict === "减");
      const badHours = d.bad_hours || [];
      const maxAbs = Math.max(1, ...entries.map(([, v]) => Math.abs(v.total_yuan || 0)));

      // 头条统计块
      const stat = (label, val, cls) =>
        '<div class="risk-stat"><b class="' + (cls || "") + '">' + val + "</b>" + esc(label) + "</div>";
      let statsHtml = "";
      if (stops.length) statsHtml += stat("判停品种（开仓拦截）", stops.map(([s]) => s).join("、"), "num-down");
      if (reduces.length) statsHtml += stat("手数减半品种", reduces.map(([s]) => s).join("、"), "");
      badHours.forEach((bh) => {
        statsHtml += stat("失血时段 " + String(bh.hour).padStart(2, "0") + ":00（" + bh.n + " 笔）", money(bh.total_yuan) + " 元", "num-down");
      });
      entries.filter(([, v]) => v.n >= 20 && v.t != null && v.t >= 2).forEach(([s, v]) => {
        statsHtml += stat("合计盈利且超出统计误差 " + s + "（" + v.n + " 笔）", money(v.total_yuan) + " 元", "num-up");
      });

      // 品种表：内嵌条形 + 判定行高亮 + 点击跳品种博弈（★ 低样本 <3 笔折叠）
      const vBadge = (v) => v === "停" ? '<span class="badge fatal">停</span>'
        : v === "减" ? '<span class="badge warn">减半</span>' : '<span class="badge info">留</span>';
      const rowOf = ([s, v]) => {
        const tot = v.total_yuan || 0;
        const w = Math.max(4, Math.round(Math.abs(tot) / maxAbs * 72));
        const bar = '<i class="risk-bar" style="width:' + w + 'px;background:var(--' + (tot > 0 ? "up" : "down") + ')"></i>';
        const dir = v.dir_ban
          ? '<span style="color:var(--danger)">禁' + (v.dir_ban === "long" ? "多" : "空") + "</span>"
          : "多 " + money(v.long_yuan) + "<br>空 " + money(v.short_yuan);
        const rowCls = v.verdict === "停" ? "risk-stop" : v.verdict === "减" ? "risk-reduce" : "";
        // 均值 ± 2 倍标准误：区间不含 0 才算"统计上确实在亏/在赚"
        const ci = Math.round(2 * (v.se || 0));
        const sure = v.t != null && Math.abs(v.t) >= 2;
        return '<tr class="risk-row ' + rowCls + '" data-sym="' + esc(s) + '"><td><b>' + esc(s) + "</b></td><td>" + v.n +
          '</td><td style="white-space:nowrap">' + bar + '<span class="' + (tot > 0 ? "num-up" : "num-down") + '">' +
          money(v.total_yuan) + "</span></td><td>" + ((v.avg_yuan || 0) > 0 ? "+" : "") + Math.round(v.avg_yuan || 0) + " ± " + ci +
          (sure ? "" : ' <span class="muted small" title="区间含 0：这个品种的盈亏还没有超出统计误差">?</span>') +
          "</td><td>" + v.win_rate + "%</td><td>" + (v.plr == null ? "—" : v.plr) +
          '</td><td class="small">' + dir + "</td><td>" + vBadge(v.verdict) + "</td></tr>";
      };
      const main = entries.filter(([, v]) => v.n >= 3);
      const minor = entries.filter(([, v]) => v.n < 3);
      const rows = main.map(rowOf).join("") + (minor.length
        ? '<tr><td colspan="8" style="padding:0"><details class="fold"><summary>低样本品种 ' + minor.length + " 个（不足 3 笔，仅供参考）▾</summary><table class=\"table\"><tbody>" +
          minor.map(rowOf).join("") + "</tbody></table></details></td></tr>"
        : "");

      // 24 小时失血热力条（高度=|累计点|，红=赚绿=亏（红涨绿跌），⚠=G13 拦截时段）
      const badSet = new Set((d.bad_hours || []).map((h) => h.hour));
      const hMap = {};
      (d.hour_stats || []).forEach((h) => { hMap[h.hour] = h; });
      const maxH = Math.max(1, ...(d.hour_stats || []).map((h) => Math.abs(h.total_yuan || 0)));
      const cells = [];
      for (let h = 0; h < 24; h++) {
        const info = hMap[h];
        const bad = badSet.has(h);
        if (info) {
          const hh = Math.max(3, Math.round(Math.abs(info.total_yuan || 0) / maxH * 40));
          const sure = info.t != null && Math.abs(info.t) >= 2;
          cells.push('<div class="hour-cell' + (bad ? " bad" : "") + '" title="' + String(h).padStart(2, "0") +
            ":00 · " + info.n + " 笔 · 均 " + money(info.avg_yuan) + " 元 · 累计 " + money(info.total_yuan) + " 元" +
            (sure ? "（超出统计误差）" : "（在统计误差内）") + '">' +
            '<i class="hour-bar" style="height:' + hh + "px;background:var(--" + ((info.total_yuan || 0) > 0 ? "up" : "down") + ');opacity:' +
            (bad ? "1" : "0.55") + '"></i><span class="hour-lab">' + (bad ? "⚠" : "") + h + "</span></div>");
        } else {
          cells.push('<div class="hour-cell" title="' + String(h).padStart(2, "0") + ':00 无交易"><span class="hour-lab">' + h + "</span></div>");
        }
      }

      el.innerHTML =
        '<div class="mini-note" style="margin-bottom:6px">基于 <b>' + d.based_on + '</b> 笔真实成交、按金额推导 · "±"是均值的 2 倍标准误，带 ? 的品种区间含 0（还没超出统计误差） · 点击品种行进入该品种分析</div>' +
        '<div class="risk-stats">' + statsHtml + "</div>" +
        '<table class="table"><thead><tr><th>品种</th><th>笔数</th><th>累计盈亏（元）</th><th>均/笔（±95%）</th><th>胜率</th><th>盈亏比</th><th>多/空（元）</th><th>判定</th></tr></thead><tbody>' +
        (rows || '<tr><td colspan="8" class="empty">无数据</td></tr>') + "</tbody></table>" +
        '<div style="margin-top:10px"><b>⏰ 24 小时盈亏分布</b><span class="muted small">（条高=累计金额 · 红盈绿亏 · ⚠=拦截时段，悬停看明细）</span>' +
        '<div class="hour-strip">' + cells.join("") + "</div></div>" +
        '<details class="fold" style="margin-top:6px"><summary>判定规则 ▾</summary><div class="mini-note">' +
        esc(d.rules.stop + "；" + d.rules.reduce + "；" + d.rules.dir_ban + "；" + d.rules.bad_hour) + "</div></details>";

      $$("#riskBody tr.risk-row").forEach((tr) => {
        tr.addEventListener("click", () => FA.openPsych(tr.getAttribute("data-sym")));
      });
    } catch (e) { el.innerHTML = '<div class="empty">加载失败：' + esc(e.message) + "</div>"; }
  }

  async function loadMineRules() {
    const el = $("#mineBody");
    if (!el) return;
    try {
      const d = await api("/api/mine-rules");
      const rules = d.rules || [];
      el.innerHTML = rules.length
        ? rules.map((r) =>
            '<div class="flaw-item"><div class="f-head"><b>' + esc(r.rule) + "</b></div>" +
            '<div class="f-evi">' + esc(r.evidence) + '</div>' +
            '<div class="f-anti">💡 ' + esc(r.action) + "</div></div>").join("")
        : '<div class="empty">成交记录不足 30 笔，或还没有哪一组的差距超出统计误差——没有就不硬凑</div>';
    } catch (e) { el.innerHTML = '<div class="empty">加载失败</div>'; }
    const eq = $("#exitQBody");
    if (eq) {
      try {
        const d = await api("/api/mine-rules");
        const items = d.exit_quality || [];
        const qc = {};
        items.forEach((q) => { qc[q.quality] = (qc[q.quality] || 0) + 1; });
        eq.innerHTML = Object.entries(qc).map(([k, v]) =>
          '<div class="kv"><span class="k">' + esc(k) + '</span><span class="v"><b>' + v + "</b> 笔</span></div>").join("") || '<div class="empty">暂无平仓记录</div>';
      } catch (e) { /* ignore */ }
    }
  }
  async function loadProfileSummary() {
    const el = $("#pfSummaryBody");
    if (!el) return;
    try {
      const d = await api("/api/profile");
      const p = d.profile || {};
      // 断尾守卫：字段生成时可能被 max_tokens 截断（结尾无终止标点）→ 裁到最后一个完整子句
      const trimBroken = (t) => {
        if (!t || typeof t !== "string") return t;
        if (/[。！？.!？]\s*$/.test(t)) return t;
        const cut = Math.max(t.lastIndexOf("。"), t.lastIndexOf("！"), t.lastIndexOf("？"), t.lastIndexOf("；"));
        return cut > 10 ? t.slice(0, cut) + "。" : t;
      };
      const ai = p.ai_summary || "";
      // 去重：AI 摘要已包含的内容不再单独铺 kv 行
      const inAi = (v) => !v || (ai && ai.includes(String(v).slice(0, 15)));
      el.innerHTML = (ai ? md(ai) : '<div class="empty">点击「🧠 综合画像」从真实记录推导你的交易风格</div>') +
        (p.style && !inAi(p.style) ? '<div class="kv"><span class="k">风格</span><span class="v">' + esc(trimBroken(p.style)) + "</span></div>" : "") +
        (p.risk_preference && !inAi(p.risk_preference) ? '<div class="kv"><span class="k">风险偏好</span><span class="v">' + esc(trimBroken(p.risk_preference)) + "</span></div>" : "");
    } catch (e) { /* ignore */ }
  }

  // AI 综合画像按钮（人格页）
  const btnPf2 = $("#btnPfSynthesize2");
  if (btnPf2) {
    btnPf2.addEventListener("click", async () => {
      btnPf2.disabled = true; btnPf2.textContent = "🧠 分析中…";
      try { await api("/api/profile/synthesize", { method: "POST" }); loadProfileSummary(); }
      catch (e) { alert("失败：" + e.message); }
      btnPf2.disabled = false; btnPf2.textContent = "🧠 AI 综合画像";
    });
  }


  // 交易人格分析页：核对过、不成立的说法。
  // 旧版这里是"情绪画像 + 违规成绩单"：成交回报里没有情绪字段（永远"暂无"），也不经过开仓闸门
  // （所以永远显示"零违规——继续保持"，其实只是闸门根本不在环路里）——两块都是摆设。
  async function loadNotSupported() {
    const el = $("#nsBody");
    if (!el) return;
    try {
      const d = await api("/api/flaw-profile");
      const ns = d.not_supported || [];
      el.innerHTML = ns.length
        ? '<div class="mini-note" style="margin-bottom:6px">这些以前被系统当成你的"毛病"。用全部成交按金额核对后，两组差距在统计误差内，不成立：</div>' +
          ns.map((x) => '<div class="flaw-item"><div class="f-head"><b style="color:var(--muted)">' + esc(x.claim) + '</b></div>' +
            '<div class="f-evi">' + esc(x.finding) + "</div></div>").join("")
        : '<div class="empty">目前没有需要否定的说法</div>';
    } catch (e) { /* ignore */ }
  }



  // 真实交易页：风控参数快捷设置
  $("#btnRiskCfg").addEventListener("click", async () => {
    const d = await api("/api/discipline/config");
    const dd = d.discipline || {};
    const acct = prompt("账户权益（元，风险计算基数）：", dd.account_size || "");
    if (acct === null) return;
    const stop = prompt("日内停手线（总资金%，亏损达此比例当日停手）：", dd.daily_stop || 3);
    if (stop === null) return;
    const maxTr = prompt("日内开仓次数上限：", dd.daily_max_trades || 3);
    if (maxTr === null) return;
    const maxTotal = prompt("组合总风险上限（总资金%，全部持仓满打亏损之和）：", dd.max_total_risk || 3);
    if (maxTotal === null) return;
    await api("/api/discipline/config", { method: "POST", body: JSON.stringify({
      account_size: parseFloat(acct) || 0, daily_stop: parseFloat(stop) || 3,
      daily_max_trades: parseInt(maxTr) || 3, max_total_risk: parseFloat(maxTotal) || 3,
    }) });
    alert("已保存——刷新后风险预览/敞口/停手线全部生效");
    loadStats();
  });



  // 人格页：补充教训
  const pfLessonBtn2 = $("#btnPfLesson2");
  if (pfLessonBtn2) {
    pfLessonBtn2.addEventListener("click", async () => {
      const v = $("#pfLesson2").value.trim();
      if (!v) return;
      await api("/api/profile", { method: "POST", body: JSON.stringify({ add_lesson: v }) });
      $("#pfLesson2").value = "";
      loadProfileSummary();
    });
  }

  // 模拟页：策略回测（复用弹窗）
  const simBt2 = $("#btnSimBt2");
  if (simBt2) {
    simBt2.addEventListener("click", () => { $("#btnGateBt").click(); });
  }

  // 交易人格分析页：核对过、不成立的说法（loadNotSupported，见上）

  // 分品种复盘：下拉填充 + 生成 + 报告
  async function fillSymbolReviewOptions() {
    const sel = $("#srSymbol");
    if (!sel) return;
    try {
      // 复盘按完整历史取数（档案 + 主记录），所以下拉也按完整历史列品种，并带上金额合计
      const d = await api("/api/trades/stats?source=real");
      const by = d.by_symbol || {};
      const closedCnt = {};
      Object.keys(by).forEach((s) => { closedCnt[s] = by[s].count || 0; });
      const nameOf = (s) => {
        const it = (FA.state.dirItems || []).find((x) => x.symbol === s);
        return it ? " " + it.name : "";
      };
      const money = (v) => (v > 0 ? "+" : "") + Math.round(v).toLocaleString() + " 元";
      const syms = Object.keys(closedCnt).sort((a, b) => closedCnt[b] - closedCnt[a] || a.localeCompare(b));
      const cur = sel.value;
      sel.innerHTML = '<option value="">分品种复盘…</option>' +
        syms.map((s) => {
          const n = closedCnt[s];
          const label = s + esc(nameOf(s)) + " · " + n + " 笔平仓 · " + money(by[s].total_yuan || 0);
          return n >= 3
            ? '<option value="' + s + '">' + label + "</option>"
            : '<option value="' + s + '" disabled>' + label + "（样本不足）</option>";
        }).join("");
      if (cur) sel.value = cur;
      $("#btnSymbolReview").disabled = !sel.value;
    } catch (e) { /* ignore */ }
  }
  $("#srSymbol").addEventListener("change", () => {
    $("#btnSymbolReview").disabled = !$("#srSymbol").value;
  });
  $("#btnSymbolReview").addEventListener("click", async () => {
    const sym = $("#srSymbol").value;
    if (!sym) return;
    $("#tradeReviewModal").classList.remove("hidden");
    const body = $("#tradeReviewBody");
    body.innerHTML = '<span class="typing">' + esc(sym) + ' 分品种复盘生成中（约 30-60 秒）…</span>';
    FA._lastTradeReview = null;
    try {
      const d = await api("/api/symbol-review/" + encodeURIComponent(sym));
      body.innerHTML = '<div class="mini-note" style="margin-bottom:8px">品种 ' + esc(d.symbol) + " · " + d.trades + ' 笔 · 累计 <b class="' + (d.total_yuan > 0 ? "num-up" : "num-down") + '">' + (d.total_yuan > 0 ? "+" : "") + Math.round(d.total_yuan || 0).toLocaleString() + " 元</b>" +
        ' <span class="muted small">（' + (d.total_pts > 0 ? "+" : "") + d.total_pts + " 点）</span></div>" + md(d.report);
      FA._lastTradeReview = d;
    } catch (e) {
      body.innerHTML = '<span style="color:var(--danger)">生成失败：' + esc(e.message) + "</span>";
    }
  });

  // CSV 导出
  $("#btnExportCsv").addEventListener("click", () => {
    window.open("/api/trades/export", "_blank");
  });

  // 闸门回测报告
  $("#btnGateBt").addEventListener("click", async () => {
    $("#gateBtModal").classList.remove("hidden");
    const el = $("#gateBtBody");
    try {
      const d = await api("/api/gate-backtest");
      const stats = d.stats || {};
      const rows = Object.entries(stats).map(([code, s]) => {
        const good = s.exp5 < 0;  // 期望为负=拦得对（绿色）
        const cls = good ? "num-up" : "num-down";
        return "<tr>" +
          "<td><b>" + esc(code) + "</b></td><td>" + esc(s.name) + "</td>" +
          '<td class="r">' + s.n + '（约' + s.years + '年）</td>' +
          '<td class="r ' + cls + '">' + (s.exp5 > 0 ? "+" : "") + s.exp5 + "%</td>" +
          '<td class="r">' + s.win5 + "%</td>" +
          '<td class="r ' + cls + '">' + (s.exp3 > 0 ? "+" : "") + s.exp3 + "%</td>" +
          '<td class="r">' + s.worst + "%</td>" +
          '<td class="r">' + s.p95_mae + "%</td></tr>";
      }).join("");
      const unb = (d.unbacktestable || []).map((u) =>
        '<div class="mini-note">' + esc(u.code) + "：" + esc(u.note) + "</div>").join("");
      el.innerHTML = (rows
        ? '<table class="table"><thead><tr><th>规则</th><th>模式</th><th class="r">样本</th><th class="r">5日期望</th><th class="r">胜率</th><th class="r">3日期望</th><th class="r">最差</th><th class="r">5日95%逆行</th></tr></thead><tbody>' + rows + "</tbody></table>"
        : '<div class="empty">样本不足（自选品种历史太短）</div>') + unb +
        '<div class="hint">口径：日级近似条件触发后按被拦方向模拟开仓的前向收盘收益；期望为负=闸门拦得值。品种范围为当前自选。' +
        (d.basis_note ? esc(d.basis_note) + "。" : "") + '</div>';
    } catch (e) {
      el.innerHTML = '<span style="color:var(--danger)">回测失败：' + esc(e.message) + "</span>";
    }
  });

  // 盾周报
  $("#btnShieldWeekly").addEventListener("click", async () => {
    $("#shieldWeeklyModal").classList.remove("hidden");
    const body = $("#weeklyBody");
    FA._lastWeekly = null;
    body.innerHTML = '<span class="typing">盾周报生成中（约 30-60 秒）…</span>';
    try {
      const d = await api("/api/ai/shield-weekly", { method: "POST" });
      body.innerHTML = md(d.report);
      FA._lastWeekly = d;
    } catch (e) {
      body.innerHTML = '<span style="color:var(--danger)">' + esc(e.message) + "</span>";
    }
  });
  $("#btnWeeklySave").addEventListener("click", async () => {
    if (!FA._lastWeekly) { alert("还没有生成周报"); return; }
    try {
      await api("/api/ai/review-save", { method: "POST", body: JSON.stringify({ report: FA._lastWeekly.report, stats: FA._lastWeekly.stats }) });
      alert("已存入飞书《AI 复盘报告》");
    } catch (e) { alert("保存失败：" + e.message); }
  });

  // 暴露给 tab 切换用
  FA.loadTrades = loadTrades;
  FA.loadPlans = loadPlans;
  FA.loadSignals = loadSignals;

  // ================================================================ 🎬 回放考试（历史伤疤模拟考）
  const _btnReplayQuiz = $("#btnReplayQuiz");
  if (_btnReplayQuiz) _btnReplayQuiz.addEventListener("click", loadReplayQuiz);
  async function loadReplayQuiz() {
    const modal = $("#replayModal"), body = $("#replayBody");
    if (!modal || !body) return;
    modal.classList.remove("hidden");
    body.innerHTML = '<span class="typing">从伤疤库出题中（拉日线，约 5-20 秒）…</span>';
    try {
      const d = await api("/api/replay/quiz");
      const bars = (d.prior_bars || []).map((l) => '<div style="font-family:monospace;font-size:12px">' + esc(l) + "</div>").join("");
      body.innerHTML =
        '<div style="margin-bottom:8px"><b>' + esc(d.name || d.symbol) + " " + esc(d.symbol) +
        "</b> · " + esc(d.date) + ' 开盘在即 <span class="muted small">（前 10 日 · 开高低收±持仓）</span></div>' +
        '<div style="background:var(--panel-2);border-radius:6px;padding:8px 10px;margin-bottom:10px">' + bars + "</div>" +
        '<div style="font-weight:600;margin-bottom:8px">' + esc(d.prompt) + "</div>" +
        '<div style="display:flex;gap:6px;margin-bottom:8px">' +
        '<button class="btn" data-rp-act="long">做多</button>' +
        '<button class="btn" data-rp-act="short">做空</button>' +
        '<button class="btn ghost" data-rp-act="watch">观望</button></div>' +
        '<textarea id="rpReason" rows="2" placeholder="理由（写清靠什么赚钱——这是判分重点）" style="width:100%;font-size:12px"></textarea>' +
        '<div id="rpResult"></div>';
      $$("#replayBody [data-rp-act]").forEach((b) => {
        b.addEventListener("click", async () => {
          const reason = $("#rpReason") ? $("#rpReason").value.trim() : "";
          if (!reason) { alert("先写理由——没有理由的选择不值得考"); return; }
          const res = $("#rpResult");
          res.innerHTML = '<span class="typing">揭晓中（AI 点评约 10-30 秒）…</span>';
          try {
            const r = await api("/api/replay/answer", { method: "POST",
              body: JSON.stringify({ quiz_id: d.quiz_id, action: b.getAttribute("data-rp-act"), reason }) });
            const sameTxt = r.same_as_actual ? "⚠️ 你和当时选了同方向" : r.your_action === "观望" ? "🛡️ 你选择观望——回避伤疤就是进步" : "✅ 你的方向与当时不同";
            res.innerHTML =
              '<div style="border-top:1px dashed var(--line-soft);margin-top:10px;padding-top:8px">' +
              '<div style="font-weight:700;color:var(--danger);margin-bottom:4px">📖 揭晓</div>' +
              '<div class="mini-note">' + esc(r.reveal.actual) + "</div>" +
              (r.reveal.day_bar ? '<div class="mini-note">' + esc(r.reveal.day_bar) + "</div>" : "") +
              (r.reveal.note ? '<div class="muted small">' + esc(r.reveal.note) + "</div>" : "") +
              '<div style="margin:6px 0"><b>' + sameTxt + "</b></div>" +
              (r.grade ? '<div class="md-block" style="background:var(--panel-2);border-radius:6px;padding:8px 10px">' + md(r.grade) + "</div>" : "") +
              '<button class="btn ghost sm" id="rpNext" style="margin-top:8px">🎬 下一题</button></div>';
            const nx = $("#rpNext");
            if (nx) nx.addEventListener("click", loadReplayQuiz);
          } catch (e) { res.innerHTML = '<span style="color:var(--danger)">揭晓失败：' + esc(e.message) + "</span>"; }
        });
      });
    } catch (e) {
      body.innerHTML = '<div class="empty">出题失败：' + esc(e.message) + "</div>";
    }
  }

  // ================================================================ 信号雷达 / 盘前自检（工作台）
  async function loadSignalsCard() {
    const el = $("#signalCardBody");
    if (!el) return;
    try {
      const d = await api("/api/trading-desk");
      const items = d.items || [];
      if (!items.length) {
        el.innerHTML = '<div class="empty">暂无信号（自选为空时走 Core16 兜底，稍候）</div>';
        return;
      }
      const dirChip = (dir, conf) => {
        if (dir === "long") return '<span class="badge bull">多 ' + conf + "</span>";
        if (dir === "short") return '<span class="badge bear">空 ' + conf + "</span>";
        return '<span class="badge neutral">观望 ' + conf + "</span>";
      };
      const accBadge = (it) => {
        // 只陈述样本量和区间。"显著差于抛硬币"的标签由后端给出（样本 ≥20 且区间上沿 <50%）；
        // 旧版"≥5 个样本、命中率<30% 就叫反指"是在拿噪声下结论。
        let s = "";
        if (it.sym_acc) {
          const ci = it.sym_ci ? "，95% 区间 " + it.sym_ci[0] + "–" + it.sym_ci[1] + "%" : "";
          const tip = it.anti
            ? "引擎在此品种的历史命中率显著差于抛硬币（" + it.sym_acc + ci + "）——这里的信号不要当依据"
            : "引擎在此品种的历史命中 " + it.sym_acc + ci + "；样本少时区间很宽，说明不了什么";
          s += it.anti
            ? ' <span style="color:var(--up);font-weight:700" title="' + esc(tip) + '">⚠️' + it.sym_acc + "</span>"
            : ' <span class="muted small" title="' + esc(tip) + '">🎯' + it.sym_acc + "</span>";
        }
        if (it.calibrated != null && it.calibrated <= it.confidence - 20) {
          s += ' <span style="color:var(--warn);font-size:10px" title="这个置信度档位的历史命中只有 ' + it.calibrated +
            '%——引擎在这一档明显高估自己">实测' + it.calibrated + "%</span>";
        }
        return s;
      };
      const rows = items.map((it) => {
        const cls = it.direction === "long" ? "bull" : it.direction === "short" ? "bear" : "neutral";
        const ev = (it.evidence && it.evidence[0]) || it.regime || "";
        const pos = it.position ? ' <span style="color:var(--accent)">●持</span>' : "";
        return '<tr data-sym="' + esc(it.symbol) + '" style="cursor:pointer">' +
          '<td><b>' + esc(it.ths_name || it.symbol) + "</b>" + pos + "</td>" +
          '<td class="r">' + dirChip(it.direction, it.confidence) + accBadge(it) + "</td>" +
          '<td class="r muted small" style="max-width:46%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis" title="' + esc(ev) + '">' + esc(ev) + "</td></tr>";
      }).join("");
      // 2026-12-15 起引擎的资金读数换了口径（价格按主力合约自己的日线、持仓成交按全品种合计）；之前攒下的历史命中是旧口径的信号测的
      const accNote = items.some((it) => it.sym_acc || it.calibrated != null)
        ? '<div class="muted small" style="padding:4px 2px">🎯 / ⚠️ 的历史命中是 2026-12-15 之前攒的（那时持仓按主连算）；之后引擎的资金读数换了口径，这份成绩不代表现在的信号。</div>'
        : "";
      el.innerHTML = '<table class="table" style="font-size:12px"><thead><tr><th>品种</th><th class="r">信号</th><th class="r">核心证据</th></tr></thead><tbody>' + rows + "</tbody></table>" + accNote;
      $$("#signalCardBody tr[data-sym]").forEach((tr) => {
        tr.addEventListener("click", () => FA.openPsych(tr.getAttribute("data-sym")));
      });
    } catch (e) {
      el.innerHTML = '<div class="empty">信号加载失败：' + esc(e.message) + "</div>";
    }
  }
  FA.loadSignalsCard = loadSignalsCard;
  // 盘前自检卡已从工作台移除——后端 /api/premarket-check 随叫随算，顶栏「盘前」按钮保留入口

  // 页面加载时初始调用 + 60s 自动刷新
  setTimeout(() => {
    if (FA.state.currentView === "work") { loadDesk(); loadSignalsCard(); }
  }, 1200);
  setInterval(() => { if (FA.state.currentView === "work") loadDesk(); }, 60000);
  setInterval(() => { if (FA.state.currentView === "work") loadSignalsCard(); }, 60000);
})();
