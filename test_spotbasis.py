"""现货 / 基差表整理的回归（纯离线：不联网、不 import akshare）。改了 spotbasis.py 或 app 里用它的那一段之后跑一次。

用法（项目根目录）：
    .venv\\Scripts\\python.exe test_spotbasis.py
夹具是生意社 2026-12-04 真实表里的 9 行——其中「氢氧化锂」是 12 月初新加进来、把 akshare 那个老函数搞坏的那一行。
最后一段会 import app（不启动服务），拿假的表走一遍 _variety_fundamentals → _fund_text → _signal_from_snapshot。
"""
from __future__ import annotations

import asyncio
import io
import sys
from datetime import datetime, timedelta

import pandas as pd

import spotbasis

COLS = ["商品", "现货价格", "主力合约价格", "主力合约基差", "主力合约变动百分比"]
# 真实表的 9 行（页面口径：基差 = 现货 − 主力）
ROWS = [
    ("铜", 100303, 91540, 8763, 8.74),
    ("螺纹钢", 3154, 3043, 111, 3.52),
    ("玻璃", 12.25, 872, 108, 11.02),
    ("鸡蛋", 7.88, 3138, 802, 20.36),
    ("生猪", 9.82, 9220, 600, 6.11),
    ("烧碱", 560, 1542, 208, 11.89),
    ("甲醇MA", 3774, 3344, 430, 11.39),
    ("氢氧化锂", 77000, 74140, 2860, 3.71),
    ("PTA", 6817, 6072, 745, 10.93),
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
    return pd.DataFrame(rows, columns=COLS)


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
        if ok:  # 现货价折对了的话，主力 − 现货 就是基差
            check(abs((dom - spot) - basis) <= max(1.0, abs(basis) * 0.02), f"{code} 主力 − 现货对不上基差")
    # 页面自己的百分比 = 基差 / 折算后的现货
    check(abs(out["FG"]["basis"] / out["FG"]["spot"] * 100 - out["FG"]["basis_pct"]) < 0.02, "玻璃的基差和百分比不同口径")
    check(abs(out["SH"]["basis"] / out["SH"]["spot"] * 100 - out["SH"]["basis_pct"]) < 0.02, "烧碱的基差和百分比不同口径")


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

    norm = spotbasis.normalize_previous(table(), mapper)
    calls: list[str] = []

    async def fake_spot_table(day: str):
        calls.append(day)
        return norm if len(calls) == 3 else None      # 前两天没有表、第三天才有：回溯逻辑得走通

    async def no_inventory(fn, *args, **kwargs):
        return pd.DataFrame()

    real = (app._spot_table, app._call_ak_side)
    app._spot_table, app._call_ak_side = fake_spot_table, no_inventory
    try:
        app._FUND_CACHE.clear()
        fund = asyncio.run(app._variety_fundamentals("RB2605"))
    finally:
        app._spot_table, app._call_ak_side = real
    days = [(datetime.now() - timedelta(days=i)).strftime("%Y%m%d") for i in range(3)]
    check(calls == days, f"回溯日期不对：{calls}")
    check(fund.get("spot_date") == days[2] and fund.get("basis") == -111.0 and fund.get("basis_pct") == -3.5
          and fund.get("spot") == 3154.0 and fund.get("dominant") == 3043.0, f"螺纹钢的供需读数：{fund}")

    txt = app._fund_text("RB0", fund)
    check("基差 -111（主力比现货低 3.5%），现货 3154 → 现货升水（产业惜售/现货紧）" in txt, f"螺纹钢注入文本：{txt}")
    glass = app._fund_text("FG0", {"basis": -108.0, "basis_pct": -11.02, "spot": 980.0})
    check("基差 -108（主力比现货低 11.0%），现货 980" in glass, f"玻璃注入文本：{glass}")
    soda = app._fund_text("SH0", {"basis": -208.0, "basis_pct": -11.89, "spot": 1750.0})
    check("基差 -208（主力比现货低 11.9%），现货 1750" in soda, f"烧碱（折百）：{soda}")
    nospot = app._fund_text("SH0", {"basis": -208.0, "basis_pct": -11.89, "spot": None})
    check("基差 -208（主力比现货低 11.9%） → 现货升水" in nospot and "，现货" not in nospot, f"现货价折不准时不报：{nospot}")
    old = app._fund_text("CU0", {"basis": -8763.0, "spot": 100303.0})
    check("基差 -8763，现货 100303" in old, f"没有百分比的旧数据：{old}")
    check(app._fund_text("CU0", {}) == "" and app._fund_text("CU0", {"spot": 1.0}) == "", "没有库存也没有基差：不给文字")

    # 信号：基差不再投票（那一票方向是反的，见函数里的注释）；库存照投；长期证据里照写数字和百分比
    for basis, pct in ((-111.0, -3.5), (8763.0, 8.74), (None, None)):
        for inv in (None, -5.0, 9.0):
            sig = app._signal_from_snapshot("RB0", {"fundamentals": {"basis": basis, "basis_pct": pct, "inv_chg2w_pct": inv}})
            evi = sig["evidence"]
            check(not any("基差" in e for e in evi), f"信号证据里不该有基差：{evi}")
            check(sum(e.startswith("库存2周") for e in evi) == (0 if inv is None else 1), f"库存那一票：{evi}")
            if inv is not None:
                check(("去库加速" in evi[-1]) == (inv < -3) and ("累库压力" in evi[-1]) == (inv > 3), f"库存方向：{evi}")
            long_txt = sig["timeframes"]["long"]["evidence"]
            if basis is None:
                check("基差" not in long_txt, f"没有基差却有字：{long_txt}")
            else:
                check(f"基差{basis:+.0f}" + (f"（{pct:+.1f}%）" if pct is not None else "") in long_txt, f"长期证据：{long_txt}")
    check(app._signal_from_snapshot("RB0", {})["direction"] == "watch", "空快照该是观望")

    # 产业立场（psychology._party_industry）：规则不动，证据里基差带上百分比；老快照没有百分比就只写点位
    import psychology as psy

    ts = {"pct60": 35}
    a = psy._party_industry(ts, {"inventory": 10058.0, "inv_chg2w_pct": 0.0, "basis": -111.0, "basis_pct": -3.5})
    check(a["stance"] == "惜售偏多（现货紧）" and "库存 10,058（两周 +0.0%）；基差 -111（现货升水 3.5%）" in a["evidence"],
          f"产业立场证据：{a['evidence']}")
    b = psy._party_industry(ts, {"basis": -111.0})
    check(b["stance"] == "惜售偏多（现货紧）" and "基差 -111（现货升水）" in b["evidence"], f"老快照没有百分比：{b['evidence']}")
    c = psy._party_industry(ts, {"inventory": 1.0, "inv_chg2w_pct": 30.0, "basis": 50.0, "basis_pct": 1.5})
    check(c["stance"] == "现货压力偏空" and "暴累，基差 +50（期货升水 1.5%） → 货卖不动" in c["evidence"], f"暴累库 + 期货升水：{c['evidence']}")
    d = psy._party_industry(ts, {"inventory": 1.0, "inv_chg2w_pct": 30.0, "basis": 50.0})
    check(d["stance"] == "现货压力偏空" and "暴累，基差 +50（期货升水） → 货卖不动" in d["evidence"], f"老快照的暴累库：{d['evidence']}")
    e = psy._party_industry(ts, {"inventory": 1.0, "inv_chg2w_pct": 30.0})
    check(e["stance"] == "现货压力偏空" and "基差" not in e["evidence"], f"没有基差的暴累库：{e['evidence']}")
    check(psy._party_industry(ts, {"basis": -1.0})["confidence"] == "high", "现货升水不分深浅都是 high（规则如此，没改）")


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
