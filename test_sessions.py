"""交易时段模型、分钟线过滤、合约乘数表的回归（纯离线：不联网、不 import akshare）。
改了 app.py 的 _NIGHT_CLOSE / day_sessions / domestic_session_active / is_trading_time / _drop_off_session / CONTRACT_MULTIPLIER，
或者 psychology.intraday_flow 之后跑一次。

用法（项目根目录）：
    .venv\\Scripts\\python.exe test_sessions.py
表里的数是 2026-12-06 拿真实数据核出来的：71 个品种 12-02~12-05 的 1 分钟线（哪个钟点有线、哪个钟点没有）、
各品种合约页的交易单位。分钟线夹具是铜连续的真实几根——包括那根被新浪标成「下周一 00:00:00」的周五夜盘线。
最后一段会 import app（不启动服务），把带脏线的数据塞给 get_minute 走一遍。
"""
from __future__ import annotations

import asyncio
import io
import sys
from datetime import datetime

import pandas as pd

import psychology as psy

# ---- 2026-12-06 核过的两张表（独立抄一份在这里：app.py 里的表改错了这里会红）
NIGHT = {
    "SC": 150, "AU": 150, "AG": 150,
    "CU": 60, "AL": 60, "ZN": 60, "PB": 60, "NI": 60, "SN": 60, "SS": 60, "BC": 60, "AO": 60,
    "RB": 1380, "HC": 1380, "I": 1380, "J": 1380, "JM": 1380, "M": 1380, "Y": 1380, "P": 1380, "OI": 1380, "RM": 1380,
    "C": 1380, "A": 1380, "B": 1380, "CS": 1380, "TA": 1380, "MA": 1380, "EG": 1380, "EB": 1380, "PP": 1380, "L": 1380,
    "V": 1380, "PG": 1380, "FG": 1380, "SA": 1380, "UR": 1380, "PX": 1380, "PF": 1380, "PR": 1380, "SH": 1380,
    "BU": 1380, "RU": 1380, "NR": 1380, "LU": 1380, "FU": 1380, "BR": 1380, "CF": 1380, "SR": 1380, "CY": 1380, "SP": 1380,
    "AP": None, "CJ": None, "JD": None, "LH": None, "PK": None,
    "EC": None, "LC": None, "SI": None, "UR": None, "SF": None, "SM": None, "WR": None,
    "IF": None, "IH": None, "IC": None, "IM": None, "T": None, "TF": None, "TS": None, "TL": None,
}
MULT = {
    "RB": 10, "HC": 10, "I": 100, "J": 100, "JM": 60, "SF": 5, "SM": 5,
    "CU": 5, "AL": 5, "ZN": 5, "PB": 5, "NI": 1, "SN": 1, "SS": 5,
    "AU": 1000, "AG": 15, "SC": 1000, "FU": 10, "BU": 10, "RU": 10, "NR": 10, "LU": 10, "BR": 5,
    "SP": 10, "AO": 20, "BC": 5, "WR": 10,
    "M": 10, "Y": 10, "P": 10, "OI": 10, "RM": 10, "C": 10, "CS": 10, "A": 10, "B": 10,
    "JD": 5, "LH": 16,
    "CF": 5, "SR": 10, "AP": 10, "CJ": 5, "PK": 5, "CY": 5,
    "TA": 5, "MA": 10, "EG": 10, "EB": 5, "PP": 5, "L": 5, "V": 5, "PG": 20,
    "FG": 20, "SA": 20, "UR": 20, "PX": 5, "PF": 5, "PR": 15, "SH": 30,
    "LC": 1, "SI": 5,
    "IF": 300, "IH": 300, "IC": 200, "IM": 200, "T": 10000, "TF": 10000, "TS": 20000, "TL": 10000,
    "EC": 50,
}

_bad: list[str] = []
_n = 0


def check(cond: bool, msg: str) -> None:
    global _n
    _n += 1
    if not cond:
        _bad.append(msg)


def T(day: int, hm: str) -> datetime:   # 2026-12：12-04 周五，12-05 周六，12-06 周日，12-07 周一，12-08 周二
    parts = [int(x) for x in hm.split(":")]
    return datetime(2026, 12, day, *parts)


def test_tables() -> None:
    import app

    check(app._NIGHT_CLOSE == NIGHT, f"夜盘表和核过的不一样：{ {k: v for k, v in NIGHT.items() if app._NIGHT_CLOSE.get(k, '缺') != v} }")
    check(set(app._NIGHT_CLOSE) == {k for k in NIGHT}, "夜盘表多出了没核过的品种")
    check(app.CONTRACT_MULTIPLIER == MULT, f"乘数表和核过的不一样：{ {k: v for k, v in MULT.items() if app.CONTRACT_MULTIPLIER.get(k, '缺') != v} }")
    known = set(app._PREFIX_CN) | set(app.VARIETY_PROFILE) | set(app.CORE_VARIETIES)
    check(not (known - set(app._NIGHT_CLOSE)), f"电脑版认识、夜盘表里却没有的品种（会被悄悄当成 23:00 收）：{sorted(known - set(app._NIGHT_CLOSE))}")
    check(not (known - set(app.CONTRACT_MULTIPLIER)), f"电脑版认识、乘数表里却没有的品种（会被悄悄按 10 算）：{sorted(known - set(app.CONTRACT_MULTIPLIER))}")
    # 这几处是原来写错 / 没收录的
    check(app.CONTRACT_MULTIPLIER["LC"] == 1 and app.CONTRACT_MULTIPLIER["SH"] == 30, "碳酸锂 1 吨/手、烧碱 30 吨/手")
    check(app._night_close_min("LC") is None and app._night_close_min("EC") is None, "碳酸锂、集运指数没有夜盘")
    check(app._night_close_min("ZC") == 1380, "表里没有的品种默认 23:00 收")


def test_day_sessions() -> None:
    import app

    commodity = ((540, 615), (630, 690), (810, 900))
    check(app.day_sessions("RB") == commodity and app.day_sessions("LC") == commodity and app.day_sessions("EC") == commodity
          and app.day_sessions("XX") == commodity, "商品期货（含没收录的）都是三节 09:00–10:15 / 10:30–11:30 / 13:30–15:00")
    for p in ("IF", "IH", "IC", "IM"):
        check(app.day_sessions(p) == ((570, 690), (780, 900)), f"{p} 09:30–11:30、13:00–15:00")
    for p in ("T", "TF", "TS"):
        check(app.day_sessions(p) == ((555, 690), (780, 915)), f"{p} 09:15–11:30、13:00–15:15")
    check(app.day_sessions("TL") == ((570, 690), (780, 915)), "TL 09:30–11:30、13:00–15:15")


def test_session_active() -> None:
    import app
    on = app.domestic_session_active

    # 螺纹：23:00 收。真实线 09:01 … 10:15 | 10:31 … 11:30 | 13:31 … 15:00 | 21:01 … 23:00（bar 的中点落在时段里）
    for hm, want in (("09:00:30", True), ("10:14:30", True), ("10:15:00", False), ("10:29:30", False), ("10:30:00", True),
                     ("11:29:30", True), ("11:30:00", False), ("13:30:00", True), ("14:59:30", True), ("15:00:00", False),
                     ("21:00:00", True), ("22:59:30", True), ("23:00:00", False)):
        check(on("RB", T(4, hm)) is want, f"螺纹周五 {hm} 应为 {want}")
    check(on("RB", T(5, "10:00")) is False and on("RB", T(6, "21:30")) is False and on("RB", T(5, "22:30")) is False,
          "螺纹周六日不开盘，周五晚上也不算周六")
    # 铜：01:00 收，跨零点
    for day, hm, want in ((4, "00:59:30", True), (4, "01:00:00", False), (4, "09:00", True), (4, "21:00:00", True),
                          (5, "00:30", True), (5, "00:59:30", True), (5, "01:00:00", False), (5, "09:30", False)):
        check(on("CU", T(day, hm)) is want, f"铜 12-{day:02d} {hm} 应为 {want}")
    check(on("SC", T(5, "02:29:30")) is True and on("SC", T(5, "02:30:00")) is False and on("SC", T(5, "02:40")) is False,
          "原油周六凌晨到 02:30")
    check(on("CU", T(8, "01:00:00")) is False, "周二凌晨 01:00 之后铜已经收了（周一夜盘）")
    # 没有夜盘的品种：晚上、小节休息、午间都不在交易
    for p in ("LC", "EC", "SI", "UR", "SF", "SM", "WR", "AP", "JD", "LH", "PK", "CJ"):
        check(on(p, T(4, "21:30")) is False and on(p, T(4, "10:20")) is False and on(p, T(4, "09:00")) is True,
              f"{p} 有日盘、没有夜盘")
    # 股指：09:30 开、小节不休息、15:00 收
    for hm, want in (("09:20", False), ("09:30", True), ("10:20", True), ("11:30:00", False), ("13:10", True), ("14:59:30", True), ("15:10", False)):
        check(on("IF", T(4, hm)) is want, f"股指周五 {hm} 应为 {want}")
    # 国债：T/TF/TS 09:15 开、15:15 收；TL 09:30 开
    check(on("T", T(4, "09:16")) is True and on("T", T(4, "09:14")) is False and on("T", T(4, "10:20")) is True
          and on("T", T(4, "13:10")) is True and on("T", T(4, "15:14:30")) is True and on("T", T(4, "15:15:00")) is False,
          "十年期国债 09:15–11:30、13:00–15:15")
    check(on("TF", T(4, "09:20")) is True and on("TS", T(4, "09:20")) is True, "五债、二债 09:15 开盘")
    check(on("TL", T(4, "09:20")) is False and on("TL", T(4, "09:30")) is True and on("TL", T(4, "15:10")) is True,
          "三十债 09:30 开盘、15:15 收")
    for p in ("IF", "IH", "IC", "IM", "T", "TF", "TS", "TL"):
        check(on(p, T(4, "21:30")) is False, f"{p} 没有夜盘")
    # 没收录的品种按商品期货 + 23:00 处理
    check(on("XX", T(4, "21:30")) is True and on("XX", T(5, "00:30")) is False, "没收录的品种默认有夜盘、23:00 收")


def test_is_trading_time() -> None:
    import app
    f = app.is_trading_time
    for day, hm, want in ((4, "08:50", False), (4, "09:00", True), (4, "10:20", True), (4, "13:10", True), (4, "15:10", True),
                          (4, "15:20", False), (4, "20:59", False), (4, "21:00", True), (5, "02:29", True), (5, "02:30", False),
                          (5, "10:00", False), (6, "21:30", False), (7, "00:30", False), (8, "00:30", True)):
        check(f(T(day, hm)) is want, f"大盘 12-{day:02d} {hm} 应为 {want}")


def bar(dt: str, o: float, h: float, l: float, c: float, v: float = 10, p: float = 194000) -> dict:
    return {"datetime": dt, "open": o, "high": h, "low": l, "close": c, "volume": v, "position": p}


# 铜连续 2026-12-05 周六凌晨真实的最后几根 + 新浪错标成「下周一 00:00:00」的那一根（其实是周四 23:59–24:00 的线）
CU_TAIL = [
    bar("2026-12-05 00:59:00", 94150, 94180, 94130, 94160, 7, 194476),
    bar("2026-12-05 01:00:00", 94160, 94210, 94150, 94210, 43, 194352),
    bar("2026-12-07 00:00:00", 93630, 93670, 93620, 93660, 31, 195620),
]


def test_drop_off_session() -> None:
    import app
    drop = app._drop_off_session

    got = drop("CU0", CU_TAIL)
    check([r["datetime"] for r in got] == ["2026-12-05 00:59:00", "2026-12-05 01:00:00"], f"周末挂在最后的错标线要剔掉：{[r['datetime'] for r in got]}")

    # 周一开盘后它留在序列中间：一样剔掉，两头的真线都在
    mid = [bar("2026-12-05 00:59:00", 94150, 94180, 94130, 94160, 7, 194476), CU_TAIL[1], CU_TAIL[2],
           bar("2026-12-07 09:01:00", 94000, 94100, 93900, 94050, 300, 195000), bar("2026-12-07 09:02:00", 94050, 94120, 94000, 94100, 120, 195100)]
    got = drop("CU0", mid)
    check([r["datetime"][11:16] for r in got] == ["00:59", "01:00", "09:01", "09:02"], f"夹在中间的错标线也要剔：{[r['datetime'] for r in got]}")

    clean = [bar(f"2026-12-04 {m:02d}:{s:02d}:00", 1, 2, 0, 1.5) for m, s in ((9, 1), (9, 2), (10, 15), (10, 31), (11, 30), (13, 31), (15, 0), (21, 1), (23, 0))]
    check(drop("RB0", clean) == clean and drop("RB0", clean) is not None, "都在时段里的原样保留")
    check(drop("RB0", []) == [], "空列表")

    # 认不出时间的线剔掉
    got = drop("RB0", [clean[0], {"datetime": "", "close": 1}, {"datetime": "坏数据", "close": 1}, clean[1]])
    check(len(got) == 2 and got[0] is clean[0] and got[1] is clean[1], "认不出时间的线剔掉，前后的保留")

    # 最后一根可能正在形成：新浪要是按开始的钟点标（09:00 / 21:00），留着（12-04 周五，前一晚最后一根是周四 23:00）
    thu_close = bar("2026-12-03 23:00:00", 3040, 3044, 3039, 3043)
    for last in ("2026-12-04 09:00:00", "2026-12-04 21:00:00", "2026-12-04 10:30:00", "2026-12-04 13:30:00"):
        got = drop("RB0", [thu_close, bar(last, 3040, 3043, 3039, 3041)])
        check(len(got) == 2 and got[1]["datetime"] == last, f"刚开盘那一根正在形成的线 {last[11:]} 要留着")
    # 周六不开盘：标成周六 09:00 的线不是正在形成，照剔
    check(len(drop("RB0", [clean[-1], bar("2026-12-05 09:00:00", 3040, 3043, 3039, 3041)])) == 1, "周六 09:00 没有盘，这一根不留")
    # 但它后面有了别的线，它就不是「最后一根」了——09:00 这一根不是真线（日线第一根永远是 09:01）
    got = drop("RB0", [thu_close, bar("2026-12-04 09:00:00", 3040, 3043, 3039, 3041), bar("2026-12-04 09:01:00", 3041, 3044, 3040, 3043)])
    check([r["datetime"][11:16] for r in got] == ["23:00", "09:01"], "夹在中间的 09:00 不是真线，剔掉")
    # 标的时刻虽然「在时段里」、但不是某一节开盘的那一刻 → 不是正在形成的第一根，照剔
    #   （周日夜里的 21:00 不开盘；周一 00:30 对铜来说在夜盘里，但它前面是周六 01:00 的收盘线）
    got = drop("RB0", [clean[-1], bar("2026-12-06 21:00:00", 3040, 3043, 3039, 3041)])
    check(len(got) == 1, "周日夜里没有盘，标成周日 21:00 的线不留")
    got = drop("CU0", [CU_TAIL[0], CU_TAIL[1], bar("2026-12-07 00:30:00", 93630, 93670, 93620, 93660)])
    check(len(got) == 2, "周一 00:30 不是某一节的开盘，错标成这个时刻的线不留")
    # 12 个跨零点品种是同一回事
    for p in ("AL", "ZN", "PB", "NI", "SN", "SS", "BC", "AO", "AU", "AG", "SC"):
        check(len(drop(p + "0", CU_TAIL)) == 2, f"{p} 周末那根错标线也剔掉")

    # 5/15/30/60 分钟线：bar 标的是结束时刻，跨过小节休息的也算在时段里（新浪真实标签）
    wide = [bar("2026-12-04 10:00:00", 1, 2, 0, 1.5), bar("2026-12-04 11:15:00", 1, 2, 0, 1.5), bar("2026-12-04 14:15:00", 1, 2, 0, 1.5),
            bar("2026-12-04 15:00:00", 1, 2, 0, 1.5), bar("2026-12-04 10:45:00", 1, 2, 0, 1.5), bar("2026-12-04 23:00:00", 1, 2, 0, 1.5)]
    check(drop("RB0", wide) == wide, "螺纹 60 分钟线（10:00 / 11:15 / 14:15 / 15:00 / 22:00 / 23:00）和 30 分钟线 10:45 都是真线")
    bond = [bar("2026-12-04 10:00:00", 110, 110.3, 110, 110.2), bar("2026-12-04 11:30:00", 110, 110.3, 110, 110.2),
            bar("2026-12-04 15:00:00", 110, 110.3, 110, 110.2), bar("2026-12-04 15:15:00", 110, 110.3, 110, 110.2)]
    check(drop("T0", bond) == bond and len(drop("IF0", bond)) == 3, "国债 30 分钟线收到 15:15；股指 15:15 已经收盘，这一根不留")
    cu30 = [bar("2026-12-04 23:30:00", 93500, 93600, 93400, 93550), bar("2026-12-05 00:30:00", 93700, 93950, 93600, 93930),
            bar("2026-12-05 01:00:00", 94160, 94210, 94150, 94210), CU_TAIL[2]]
    got = drop("CU0", cu30)
    check([r["datetime"] for r in got] == [r["datetime"] for r in cu30[:3]], "铜 30 / 60 分钟线末尾的错标线同样剔掉，00:30 那根留着")

    # 没有夜盘的品种晚上的线、瓶片那根 23:01：都不在时段里
    lc_night = [bar("2026-12-04 15:00:00", 1, 2, 0, 1.5), bar("2026-12-04 21:31:00", 1, 2, 0, 1.5)]
    check(len(drop("LC0", lc_night)) == 1, "碳酸锂没有夜盘，21:31 的线不留")
    pr = [bar("2026-12-03 22:59:00", 6000, 6010, 5990, 6000), bar("2026-12-03 23:00:00", 6000, 6010, 5990, 6002),
          bar("2026-12-03 23:01:00", 6000, 6010, 5990, 6004)]
    check([r["datetime"][11:16] for r in drop("PR0", pr)] == ["22:59", "23:00"], "瓶片 12-03 晚上多出来的 23:01 那根不留")


def test_engine_sees_no_fake_drop() -> None:
    """那根错标线当「最新一根」时日内读数是假跳水；剔掉以后恢复正常（数字是铜连续 12-05 的真实行情）"""
    import app

    lead = [bar(f"2026-12-05 00:{m:02d}:00", 94100 + m, 94150 + m, 94050 + m, 94110 + m, 40 + m, 193900 + m * 20) for m in range(25, 57)]
    rows = lead + CU_TAIL[:2]
    good = psy.intraday_flow(rows)
    bad = psy.intraday_flow(rows + [CU_TAIL[2]])
    check(good["chg5m"] is not None and abs(good["chg5m"]) < 0.15, f"剔掉之后 5 分钟涨跌正常：{good['chg5m']}")
    check(bad["chg5m"] is not None and bad["chg5m"] < -0.5, f"不剔的话 5 分钟「跌」{bad['chg5m']}%（94210 → 93660）")
    check(app._drop_off_session("CU0", rows + [CU_TAIL[2]]) == rows
          and psy.intraday_flow(app._drop_off_session("CU0", rows + [CU_TAIL[2]]))["chg5m"] == good["chg5m"], "过滤之后算出来的和干净数据一样")


def test_get_minute_filters() -> None:
    import app

    async def run() -> list[dict]:
        saved_call, saved_fetch = app.call_ak, app.ak.futures_zh_minute_sina
        app._minute_cache.pop(("CU0", "1"), None)

        async def fake_call(fn, **kw):
            return pd.DataFrame([{"datetime": r["datetime"], "open": str(r["open"]), "high": str(r["high"]), "low": str(r["low"]),
                                   "close": str(r["close"]), "volume": str(r["volume"]), "hold": str(r["position"])} for r in CU_TAIL])

        app.call_ak = fake_call
        try:
            return await app.get_minute("CU0", "1")
        finally:
            app.call_ak, app.ak.futures_zh_minute_sina = saved_call, saved_fetch
            app._minute_cache.pop(("CU0", "1"), None)

    got = asyncio.run(run())
    check([r["datetime"] for r in got] == ["2026-12-05 00:59:00", "2026-12-05 01:00:00"], f"get_minute 缓存进去的已经剔掉了错标线：{[r['datetime'] for r in got]}")
    check(got[1]["close"] == 94210.0 and got[1]["position"] == 194352.0, "字段照旧（close / position）")


def test_hq_layout() -> None:
    """新浪 hq 行情只认商品期货那一种排布。金融期货是另一种排布（第一项就是开盘价、没有时间位），
    照商品的位置读会得到「最新价 0、最低价 = 成交量」——宁可返回 None。夹具是 2026-12-06 收盘后的两行真实行情"""
    import app

    ma = 'var hq_str_nf_MA0="甲醇连续,230000,3322.000,3368.000,3295.000,0.000,3366.000,3367.000,3366.000,0.000,3387.000,170,335,773958.000,883865,郑,甲醇,2026-12-04,1,,,,,,,,,3331.000,0.000,0,0.000,0,0.000,0,0.000,0,0.000,0,0.000,0,0.000,0,0.000,0,0.000,0";\n'
    im = ('var hq_str_nf_IM0="6332.000,6375.000,6019.000,6026.200,290874,1795411266.400,288484.000,6026.200,0.000,6913.400,5656.600,0.000,0.000,'
          '6294.800,6285.000,264945.000,6026.000,1,0.000,0,0.000,0,0.000,0,0.000,0,0.000,0,6027.400,1,0.000,0,0.000,0,0.000,0,0.000,0,2026-12-04,15:00:00,100,1,,,,,,,,,6172.471,中证1000指数期货连续";\n')

    class _Resp:
        def __init__(self, text: str):
            self.content = text.encode("gbk")

    class _Client:
        async def get(self, url, params=None, headers=None):
            return _Resp({"nf_MA0": ma, "nf_IM0": im}[params["list"]])

    saved = app._hq_client
    app._hq_client = lambda: _Client()
    try:
        q = asyncio.run(app._hq_quote("MA0"))
        none = asyncio.run(app._hq_quote("IM0"))
    finally:
        app._hq_client = saved
    check(none is None, f"金融期货那种排布不该硬读：{none}")
    check(q is not None and q["last"] == 3366.0 and q["open"] == 3322.0 and q["high"] == 3368.0 and q["low"] == 3295.0, f"甲醇的价：{q}")
    check(q["prev_settle"] == 3387.0 and q["change"] == -21.0 and q["change_pct"] == -0.62, f"涨跌按昨结算：{q}")
    check(q["volume"] == 883865.0 and q["position"] == 773958.0 and q["bid"] == 3366.0 and q["ask"] == 3367.0 and q["time"] == "23:00:00", f"量仓买卖时间：{q}")
    check(q["name"] == "甲醇", f"品种名取的是 [16]，不是 [15] 的交易所简称：{q['name']}")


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
