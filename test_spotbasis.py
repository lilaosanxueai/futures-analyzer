"""现货 / 基差表整理的回归（纯离线：不联网、不 import akshare）。改了 spotbasis.py 或 app 里用它的那一段之后跑一次。

用法（项目根目录）：
    .venv\\Scripts\\python.exe test_spotbasis.py
夹具是生意社 2026-12-04 真实表里的 9 行（含「180日内主力基差」三列）——其中「氢氧化锂」是 12 月初新加进来、
把 akshare 那个老函数搞坏的那一行；生猪那一行的 180 日三列在夹具里留空，用来测「表里没给区间」。
最后一段会 import app（不启动服务），拿假的表走一遍 _variety_fundamentals → _fund_text → 信号 → 产业立场。
"""
from __future__ import annotations

import asyncio
import inspect
import io
import sys
from datetime import datetime, timedelta

import pandas as pd

import spotbasis

COLS = ["商品", "现货价格", "主力合约价格", "主力合约基差", "主力合约变动百分比",
        "180日内主力基差最高", "180日内主力基差最低", "180日内主力基差平均"]
# 真实表的 9 行（页面口径：基差 = 现货 − 主力）
ROWS = [
    ("铜", 100303, 91540, 8763, 8.74, 10635.00, -1070.00, 1615.12),
    ("螺纹钢", 3154, 3043, 111, 3.52, 117.50, -37.34, 44.89),
    ("玻璃", 12.25, 872, 108, 11.02, 128.00, -22.00, 73.86),
    ("鸡蛋", 7.88, 3138, 802, 20.36, 1685.00, -235.00, 832.65),
    ("生猪", 9.82, 9220, 600, 6.11, "", "", ""),
    ("烧碱", 560, 1542, 208, 11.89, 447.38, -35.25, 157.95),
    ("甲醇MA", 3774, 3344, 430, 11.39, 1659.00, -12.00, 424.39),
    ("氢氧化锂", 77000, 74140, 2860, 3.71, "", "", ""),
    ("PTA", 6817, 6072, 745, 10.93, 1068.75, 134.75, 529.69),
]
CODES = {"铜": "CU", "螺纹钢": "RB", "玻璃": "FG", "鸡蛋": "JD", "生猪": "LH", "烧碱": "SH", "甲醇": "MA", "PTA": "TA"}
# App 口径：basis = 主力 − 现货；玻璃 ×80 / 鸡蛋 ×500 / 生猪 ×1000 / 烧碱 ×3.125（折百）把现货价折成期货单位
# (现货, 主力, 基差, 基差百分比, 现货价折得对不对)
EXPECT = {
    "CU": (100303.0, 91540.0, -8763.0, -8.74, True),
    "RB": (3154.0, 3043.0, -111.0, -3.52, True),
    "FG": (980.0, 872.0, -108.0, -11.02, True),
    "JD": (3940.0, 3138.0, -802.0, -20.36, True),
    "LH": (9820.0, 9220.0, -600.0, -6.11, True),
    "SH": (1750.0, 1542.0, -208.0, -11.89, True),
    "MA": (3774.0, 3344.0, -430.0, -11.39, True),
    "TA": (6817.0, 6072.0, -745.0, -10.93, True),
}
# 基差（页面口径）在自己 180 日区间里的位置 0~100：螺纹钢升水 3.5% 已近半年最高，甲醇升水 11% 只在 26% 位置
EXPECT_POS = {"CU": 84, "RB": 96, "FG": 87, "JD": 54, "LH": None, "SH": 50, "MA": 26, "TA": 65}

_n = 0
_bad: list[str] = []


def check(cond: bool, msg: str) -> None:
    global _n
    _n += 1
    if not cond:
        _bad.append(msg)


def mapper(name: str) -> str:
    """学 akshare 的 chinese_to_english：认不出的名字直接抛错"""
    return CODES[name]


def table(rows=ROWS) -> pd.DataFrame:
    return pd.DataFrame([r + ("",) * (len(COLS) - len(r)) for r in rows], columns=COLS)


def test_normalize() -> None:
    out = spotbasis.normalize_previous(table(), mapper)
    check(set(out) == set(EXPECT), f"品种集合不对：{sorted(out)}")   # 「氢氧化锂」认不出 → 只跳过这一行
    for code, (spot, dom, basis, pct, ok) in EXPECT.items():
        r = out.get(code) or {}
        check(r.get("spot") == spot, f"{code} 现货 {r.get('spot')} ≠ {spot}")
        check(r.get("dominant") == dom, f"{code} 主力 {r.get('dominant')} ≠ {dom}")
        check(r.get("basis") == basis, f"{code} 基差 {r.get('basis')} ≠ {basis}")
        check(r.get("basis_pct") == pct, f"{code} 基差百分比 {r.get('basis_pct')} ≠ {pct}")
        check(r.get("spot_ok") is ok, f"{code} spot_ok {r.get('spot_ok')} ≠ {ok}")
        check(r.get("basis_pos") == EXPECT_POS[code], f"{code} 180 日位置 {r.get('basis_pos')} ≠ {EXPECT_POS[code]}")
        if ok:  # 现货价折对了的话，主力 − 现货 就是基差
            check(abs((dom - spot) - basis) <= max(1.0, abs(basis) * 0.02), f"{code} 主力 − 现货对不上基差")
    # 页面自己的百分比 = 基差 / 折算后的现货
    check(abs(out["FG"]["basis"] / out["FG"]["spot"] * 100 - out["FG"]["basis_pct"]) < 0.02, "玻璃的基差和百分比不同口径")
    check(abs(out["SH"]["basis"] / out["SH"]["spot"] * 100 - out["SH"]["basis_pct"]) < 0.02, "烧碱的基差和百分比不同口径")
    # 180 日三列可有可无：缺了只是没有位置，别的照旧
    nopos = spotbasis.normalize_previous(table().drop(columns=COLS[5:]), mapper)
    check(all("basis_pos" not in r for r in nopos.values()) and
          {k: {a: b for a, b in r.items() if a != "basis_pos"} for k, r in out.items()} == nopos, "缺 180 日列时别的不该变")
    # 今天的基差越出 180 日区间（创新高）→ 夹到 100
    hi = spotbasis.normalize_previous(table([("螺纹钢", 3154, 3000, 154, 5.13, 117.50, -37.34, 44.89)]), mapper)
    check(hi["RB"]["basis_pos"] == 100 and hi["RB"]["basis"] == -154.0, f"基差创新高：{hi['RB']}")


def test_numeric_ok() -> None:
    for bad in ("abc", None, "", "暂无数据", float("nan"), float("inf"), "1,2x"):
        check(spotbasis._num(bad) is None, f"_num({bad!r}) 该是 None")
    check(spotbasis._num("8.74%") == 8.74, "_num 该认百分号")
    check(spotbasis._num("91,540") == 91540, "_num 该认千分位")
    check(spotbasis._num(100) == 100.0 and spotbasis._num(12.25) == 12.25, "_num 数字原样")


def test_object_dtype() -> None:
    """read_html 读出来常是字符串列、带百分号：结果要和数字列一模一样"""
    df = table().astype(str)
    df["主力合约变动百分比"] = df["主力合约变动百分比"] + "%"
    check(spotbasis.normalize_previous(df, mapper) == spotbasis.normalize_previous(table(), mapper), "字符串表和数字表的结果不一致")


def test_skip_and_missing() -> None:
    rows = [
        ("商品", "价格", "", "", ""),
        ("上海期货交易所", "", "", "", ""),
        ("铜", 100303, 91540, "暂无数据", ""),      # 表里没给基差
        ("玻璃", 980, 872, 108, 11.02),             # 假如页面哪天改成现货已折算：对不上单位 → 现货价不报
        ("新品种", 5, 100, 100, 3),                 # 没见过的品种
    ]
    out = spotbasis.normalize_previous(table(rows), lambda n: {"铜": "CU", "玻璃": "FG", "新品种": "ZZ", "上海期货交易所": "SHX"}.get(n))
    check(set(out) == {"CU", "FG", "ZZ"}, f"该跳过表头和交易所分组：{sorted(out)}")
    check(out["CU"] == {"dominant": 91540.0, "spot": None, "spot_ok": False}, f"没有基差的行：{out['CU']}")
    check(out["FG"]["spot"] is None and out["FG"]["spot_ok"] is False and out["FG"]["basis"] == -108, f"单位对不上的玻璃：{out['FG']}")
    check(out["ZZ"] == {"dominant": 100.0, "spot": None, "spot_ok": False, "basis": -100.0, "basis_pct": -3.0}, f"新品种：{out['ZZ']}")
    # 整张表拿不到 / 缺列：空字典，不抛
    check(spotbasis.normalize_previous(None, mapper) == {}, "None 该给空字典")
    check(spotbasis.normalize_previous(table().drop(columns=["主力合约基差"]), mapper) == {}, "缺列该给空字典")
    # mapper 自己抛错 / 返回空：都当成认不出
    boom = lambda n: (_ for _ in ()).throw(KeyError(n))
    check(spotbasis.code_of("铜", boom) is None and spotbasis.code_of("铜", lambda n: "") is None, "mapper 抛错或返回空：None")
    check(spotbasis.code_of("  ", mapper) is None and spotbasis.code_of(None, mapper) is None, "空名字：None")
    check(spotbasis.code_of("pta", mapper) == "TA" and spotbasis.code_of("PTA", mapper) == "TA", "英文名不分大小写")
    check(spotbasis.code_of("甲醇MA", mapper) == "MA" and spotbasis.code_of(" xyz ", lambda n: n) == "XYZ", "带后缀的取中文；代码转大写")


def test_app_chain() -> None:
    import app
    import psychology as psy

    norm = spotbasis.normalize_previous(table(), mapper)
    calls: list[str] = []

    async def fake_spot_table(day: str):
        calls.append(day)
        return norm if len(calls) == 3 else None      # 前两天没有表、第三天才有：回溯逻辑得走通

    async def no_receipts(fn, *args, **kwargs):
        return pd.DataFrame()

    real = (app._spot_table, app._call_ak_side)
    app._spot_table, app._call_ak_side = fake_spot_table, no_receipts
    try:
        app._FUND_CACHE.clear()
        fund = asyncio.run(app._variety_fundamentals("RB2605"))
    finally:
        app._spot_table, app._call_ak_side = real
    days = [(datetime.now() - timedelta(days=i)).strftime("%Y%m%d") for i in range(3)]
    check(calls == days, f"回溯日期不对：{calls}")
    check(fund.get("spot_date") == days[2] and fund.get("basis") == -111.0 and fund.get("basis_pct") == -3.5
          and fund.get("basis_pos") == 96 and fund.get("spot") == 3154.0 and fund.get("dominant") == 3043.0, f"螺纹钢的读数：{fund}")
    check(set(fund) == {"spot", "dominant", "basis", "basis_pct", "basis_pos", "spot_date"}, f"读数里的键：{sorted(fund)}")

    rb = dict(fund, inventory=10058.0, inv_chg2w_pct=0.0, inv_date="2026-12-04")
    txt = app._fund_text("RB0", rb)
    check("- 交易所仓单 10,058，两周 +0.0%（2026-12-04）→ 仓单没变" in txt, f"仓单行：{txt}")
    check("- 基差 -111（主力比现货低 3.5%，处 180 日 96% 位置），现货 3154 → 现货升水" in txt, f"基差行：{txt}")
    glass = app._fund_text("FG0", {"basis": -108.0, "basis_pct": -11.02, "spot": 980.0, "basis_pos": 87})
    check("基差 -108（主力比现货低 11.0%，处 180 日 87% 位置），现货 980 → 现货升水" in glass, f"玻璃注入文本：{glass}")
    soda = app._fund_text("SH0", {"basis": -208.0, "basis_pct": -11.89, "spot": 1750.0})
    check("基差 -208（主力比现货低 11.9%），现货 1750 → 现货升水" in soda, f"烧碱（折百）：{soda}")
    nospot = app._fund_text("SH0", {"basis": -208.0, "basis_pct": -11.89, "spot": None})
    check("基差 -208（主力比现货低 11.9%） → 现货升水" in nospot and "，现货" not in nospot, f"现货价折不准时不报：{nospot}")
    old = app._fund_text("CU0", {"basis": -8763.0, "spot": 100303.0})
    check("基差 -8763（主力比现货低），现货 100303 → 现货升水" in old, f"没有百分比的旧数据：{old}")
    check(app._fund_text("CU0", {}) == "" and app._fund_text("CU0", {"spot": 1.0}) == "", "没有仓单也没有基差：不给文字")
    # 仓单增减只说方向和常见原因，不再翻译成累库 / 去库 / 需求
    down = app._fund_text("C0", {"inventory": 88449.0, "inv_chg2w_pct": -33.2, "inv_date": "2026-12-04"})
    check("→ 仓单在减少：注销、到期、交割后注销都会这样，不等于库存下降" in down, f"仓单减少：{down}")
    up = app._fund_text("SA0", {"inventory": 1266.0, "inv_chg2w_pct": 60.0, "inv_date": "2026-12-04"})
    check("→ 仓单在增加：可交割货源变多（临近交割月集中注册也会这样）" in up, f"仓单增加：{up}")
    flat = app._fund_text("SA0", {"inventory": 1266.0})
    check("→ 没有两周前的数可比" in flat, f"没有两周前的数：{flat}")
    check(not any(w in down + up + flat + txt for w in ("累库", "去库", "需求", "库存平稳")), "注入文本里不该再出现供需松紧的判读")

    # 信号：供需不投票（基差那一票方向写反、仓单那一票把仓单当库存，见函数里的注释）；文字照留
    for basis, pct in ((-111.0, -3.5), (8763.0, 8.74), (None, None)):
        for inv in (None, -33.2, 9.0):
            sig = app._signal_from_snapshot("RB0", {"fundamentals": {"basis": basis, "basis_pct": pct, "inv_chg2w_pct": inv}})
            evi = sig["evidence"]
            check(not any(("基差" in e) or ("库存" in e) or ("去库" in e) or ("累库" in e) for e in evi), f"信号证据里不该有供需：{evi}")
            check(sig["direction"] == "watch", f"只有基差 / 仓单时不该有方向：{evi}")
            long_txt = sig["timeframes"]["long"]["evidence"]
            want = []
            if inv is not None:
                want.append(f"仓单两周{inv:+.1f}%")
            if basis is not None:
                want.append(f"基差{basis:+.0f}" + (f"（{pct:+.1f}%）" if pct is not None else ""))
            check(("；".join(want) or "供需数据不足") == long_txt, f"长期证据：{long_txt}")
    check(app._signal_from_snapshot("RB0", {})["direction"] == "watch", "空快照该是观望")

    # 产业立场（psychology._party_industry）：立场只由价格位置定，仓单 / 基差当事实附在后面——
    # 回看 2025-11~2026-12，深位现货升水之后的涨跌和别的品种没有可检出的差别，所以「升水 → 惜售偏多」「仓单大增 → 偏空」都不立
    ts = {"pct60": 35}
    a = psy._party_industry(ts, {"inventory": 10058.0, "inv_chg2w_pct": 0.0, "basis": -111.0, "basis_pct": -3.5, "basis_pos": 96})
    check(a["stance"] == "按需套保（中性）" and a["confidence"] == "low", f"深位升水也不另立立场：{a}")
    check(a["evidence"] == "价格处 60 日 35% 中位，产业不构成主导力量；仓单 10,058（两周 +0.0%）；基差 -111（现货升水 3.5%），处 180 日 96% 位置",
          f"事实附在后面：{a['evidence']}")
    high = psy._party_industry({"pct60": 78}, {"inventory": 1.0, "inv_chg2w_pct": 45.0, "basis": 50.0, "basis_pct": 1.5, "basis_pos": 90})
    check(high["stance"] == "卖保压制（偏空）" and high["evidence"] ==
          "价格处 60 日 78% 高位，产业卖出保值意愿强；仓单 1（两周 +45.0%）；基差 +50（期货升水 1.5%），处 180 日 90% 位置", f"仓单大增也不另立立场：{high}")
    low = psy._party_industry({"pct60": 20}, {"inventory": 1.0, "inv_chg2w_pct": -33.2})
    check(low["stance"] == "买保支撑（偏多）" and low["evidence"] == "价格处 60 日 20% 低位，下游买保与产业惜售渐成支撑；仓单 1（两周 -33.2%）", f"仓单减少：{low}")
    b = psy._party_industry(ts, {"basis": -111.0})
    check(b["stance"] == "按需套保（中性）" and b["evidence"] == "价格处 60 日 35% 中位，产业不构成主导力量；基差 -111（现货升水）", f"老快照：{b}")
    check(psy._party_industry({}, {"basis": -1.0})["evidence"] == "数据不足；基差 -1（现货升水）", "没有位置只有基差")
    for fund in ({"basis": -1.0, "basis_pos": 100}, {"inventory": 1.0, "inv_chg2w_pct": 99.0}, {"basis": 1.0, "basis_pos": 0}):
        r = psy._party_industry(ts, fund)
        check(r["stance"] == "按需套保（中性）" and "偏多" not in r["stance"] and "偏空" not in r["stance"], f"读数不该带方向：{r}")
    # 不带读数时的文字一个字都不能变——手机版引擎（engine.js）移植的就是这一段，对拍靠它
    plain = psy._party_industry(ts, None)
    check(plain["evidence"] == "价格处 60 日 35% 中位，产业不构成主导力量" and plain["confidence"] == "low", f"不带读数：{plain}")

    # D17「逆供需信号开仓」已删：仓单大增 + 期货升水时做多不再出提示
    issues = asyncio.run(app._diagnose_trade({"id": "t1", "symbol": "RB0", "direction": "long"},
                                             {"fundamentals": {"inventory": 1.0, "inv_chg2w_pct": 45.0, "basis": 50.0}}, 3000.0))
    check(not any(i["id"] == "D17" for i in issues) and '_issue("D17"' not in inspect.getsource(app._diagnose_trade),
          f"D17 该删干净：{[i['id'] for i in issues]}")


def main() -> int:
    if hasattr(sys.stdout, "buffer"):
        sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8", errors="replace")
    for name, fn in sorted(globals().items()):
        if name.startswith("test_") and callable(fn):
            try:
                fn()
            except Exception as e:
                _bad.append(f"{name} 抛错：{type(e).__name__}: {e}")
            print(f"  {name}：累计 {_n} 项")
    for msg in _bad:
        print("✗ " + msg)
    print(("全部通过" if not _bad else f"{len(_bad)} 处不对") + f"（{_n} 项检查）")
    return 1 if _bad else 0


if __name__ == "__main__":
    raise SystemExit(main())
