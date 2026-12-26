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
import time
from datetime import datetime, timedelta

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


def _run(start: str, n: int, o: float, h: float, l: float, c: float, v: float = 10) -> list[dict]:
    """从 start（"2026-12-04 21:01"）起连续 n 分钟的线，开高低收都一样（造一段平着走的行情）"""
    t0 = datetime.strptime(start, "%Y-%m-%d %H:%M")
    return [bar((t0 + timedelta(minutes=i)).strftime("%Y-%m-%d %H:%M:%S"), o, h, l, c, v, 194000) for i in range(n)]


def test_minute_trading_day() -> None:
    """分钟线标签 → 交易日。数字是 2026-12-08 凌晨拿黄金真实的分钟线和行情对的：零点以后标签是「2026-12-08 00:12:00」，
    行情日期也是日历日，开盘价却是前一晚 21:00 的——同一个交易日"""
    key = psy._minute_trading_day
    check(key("2026-12-04 09:01:00") == "2026-12-04" and key("2026-12-04 19:59:00") == "2026-12-04", "20 点以前算当天")
    check(key("2026-12-04 20:00:00") == "2026-12-07", "20:00 起算下一个交易日：周五晚上归下周一")
    check(key("2026-12-07 21:01:00") == "2026-12-08", "周一夜盘归周二")
    check(key("2026-12-05 00:01:00") == "2026-12-07" and key("2026-12-05 02:30:00") == "2026-12-07", "周六凌晨（周五夜盘的后半段）归下周一")
    check(key("2026-12-08 00:30:00") == "2026-12-08" and key("2026-12-08 02:30:00") == "2026-12-08", "周二凌晨不换日")
    check(key("") == "" and key(None) == "" and key("坏数据") == "坏数据" and key("2026-12-04") == "2026-12-04", "认不出钟点的照旧拿前 10 位当键")
    check(key("2026-13-01 21:00:00") == "2026-13-01" and key("2026-02-30 10:00:00") == "2026-02-30", "日期本身不对的也不归次日")


def test_engine_today_is_trading_day() -> None:
    """日内读数的「今天」按交易日取。按日历日取的两处错（2026-12-08 凌晨拿黄金真实分钟线回放过）：周五 22:30 的日内高点是日盘的
    806.92 而不是夜盘的 802.3；零点以后 21 点以后那一段全丢掉，日内区间只剩零点以后那几分钟"""
    day = _run("2026-12-04 09:01", 40, 100, 110, 99, 100)        # 周五日盘：冲过 110
    night = _run("2026-12-04 21:01", 40, 95, 96, 94, 95)         # 周五夜盘：在 95 一带
    small = _run("2026-12-05 00:01", 10, 95, 95.5, 94.5, 95.2)   # 周六凌晨：接着走
    mon = _run("2026-12-07 09:01", 40, 97, 98, 96, 97)           # 周一日盘

    got = psy.intraday_flow(day + night)
    check(got["day_high"] == 96 and got["day_low"] == 94, f"周五 22:40 的日内高低是夜盘以来的，不是日盘的：{got['day_high']} / {got['day_low']}")
    check(got["vwap"] == 95 and got["pos_pct"] == 50.0, f"均价按夜盘算：{got['vwap']} / {got['pos_pct']}")
    got = psy.intraday_flow(day + night + small)
    check(got["day_low"] == 94 and got["day_high"] == 96 and got["vwap"] == 95.04, f"过了零点还是同一段：{got['day_high']} / {got['day_low']} / {got['vwap']}")
    got = psy.intraday_flow(day + night + small + mon)
    check(got["day_low"] == 94 and got["day_high"] == 98, f"周一日盘连着周五夜盘算同一个交易日：{got['day_high']} / {got['day_low']}")
    got = psy.intraday_flow(mon + _run("2026-12-07 10:31", 40, 97.5, 98, 96.5, 97.5))
    check(got["day_high"] == 98 and got["day_low"] == 96, "没有夜盘的品种照旧：日盘两节是同一天")
    got = psy.intraday_flow(_run("2026-12-03 21:01", 40, 95, 96, 94, 95) + _run("2026-12-04 00:01", 10, 95, 95.5, 94.5, 95.2) + day)
    check(got["day_high"] == 110 and got["day_low"] == 94, f"周五日盘连着的是周四夜盘：{got['day_high']} / {got['day_low']}")


def test_traps_use_trading_day_and_minute_price() -> None:
    """陷阱检测同样按交易日取「今天」；「今天」不满 30 根时现价用分钟线的最新价（以前整数关口那一项拿的是日线收盘价——
    2026-12-08 00:22 黄金现价 808.04，提示里写的却是日线收盘 809.12「贴近 810」）"""
    ts, cap = {"last": 100.0}, {"oi_pct": None}

    def kinds(rows: list[dict]) -> list[str]:
        return sorted(t["type"] for t in psy.detect_traps(rows, ts, cap, {}, "观察期"))

    # 日盘：开盘区间 99–101，之后冲到 103 又回到 100.1 —— 只看日盘是「假突破」
    day = _run("2026-12-04 09:01", 30, 100, 101, 99, 100) + _run("2026-12-04 09:31", 30, 102, 103, 101.5, 102.5) \
        + _run("2026-12-04 10:01", 30, 100.2, 100.4, 100, 100.1)
    check("fake_break_up" in kinds(day), "只看日盘：冲高跌回是假突破")
    night = _run("2026-12-04 21:01", 40, 100.1, 100.3, 100, 100.1)
    check("fake_break_up" not in kinds(day + night), "到了夜盘，日盘那次假突破不再当成现在的")
    check("fake_break_up" not in kinds(day + night + _run("2026-12-05 00:01", 5, 100.1, 100.3, 100, 100.1)), "过了零点也是夜盘以来的")

    check(kinds(_run("2026-12-07 09:01", 12, 103.5, 103.6, 103.3, 103.4)) == [], "刚开盘 12 分钟：现价 103.4 离关口 100 有 3.4%，不该提示贴近（日线收盘是 100）")
    near = [t["evidence"] for t in psy.detect_traps(_run("2026-12-07 09:01", 12, 100.2, 100.3, 100.1, 100.2), ts, cap, {}, "观察期") if t["type"] == "round_zone"]
    check(len(near) == 1 and "现价 100.2 贴近整数关口 100" in near[0], f"贴近关口时写的是分钟线的最新价 100.2，不是日线收盘 100：{near}")


def _trap_kinds(rows: list[dict]) -> list[str]:
    return sorted(t["type"] for t in psy.detect_traps(rows, {"last": 100.0}, {"oi_pct": None}, {}, "观察期"))


def test_narrative_follows_open_interest() -> None:
    """趋势下行的剧本不能和页面上的「5 日持仓」对着干：5 日是减仓下行时，收割链换成出清的写法；
    方向研判里「陷阱指数」那一票只说规则做了什么（陷阱指数是按行情阶段定的分数，并没有持仓方向的数据）"""
    def close_at(i: int) -> float:
        if i < 130:
            return 100 + (i - 90) * 0.75
        return 130 if i < 145 else [128.5, 127, 125, 123.5, 122][i - 145]

    holds = {"cut": [1000, 960, 920, 880, 840, 800], "add": [1000, 1080, 1160, 1240, 1320, 1400]}   # 第 144 … 149 天的持仓（千手）

    def series(kind: str) -> list[dict]:
        return [{"date": f"d{i:03d}", "open": close_at(i), "high": close_at(i) + 0.5, "low": close_at(i) - 0.5,
                 "close": close_at(i), "volume": 1000, "hold": 1000000 if i < 144 else holds[kind][i - 144] * 1000}
                for i in range(150)]

    def snap_of(kind: str) -> dict:
        rows = series(kind)
        return psy.analyze("TA0", "PTA", {"last": 122, "change_pct": -6.15, "position": rows[-1]["hold"], "volume": 1000, "time": "15:00:00"}, rows, [])

    cut, add = snap_of("cut"), snap_of("add")
    got = [cut["regime"]["key"], cut["capital"]["state5"], add["capital"]["state5"]]
    check(got == ["趋势下行", "减仓下行", "增仓下行"], f"前置：行情阶段 / 5 日状态不对：{got}")
    fm = psy.FORCE_MOTIVES["趋势下行"]
    check(cut["playbook"]["harvest_chain"] == fm["chain_cut"] and "增仓下压" not in cut["playbook"]["harvest_chain"],
          f"减仓下行那天收割链要换成出清的写法：{cut['playbook']['harvest_chain']}")
    check(add["playbook"]["harvest_chain"] == fm["chain"], "增仓下行：照默认那条")
    for s in (cut, add):
        mf = s["playbook"]["main_force"]
        check("增仓下行" in mf and "减仓下行" in mf and "持续增仓下压" not in mf, "「主力在做什么」要把增仓、减仓两种情况都说到")
        check(any("加空或空头离场" in w for w in s["warnings"]) and not any("主力加空" in w for w in s["warnings"]),
              f"趋势下行的警告：{s['warnings']}")
    import app
    loud = dict(add)
    loud["parties"] = dict(add["parties"], retail=dict(add["parties"]["retail"], trap_risk=70))
    ev = app._signal_from_snapshot("TA0", loud, None)["evidence"]
    check(any("散户陷阱70/100（陷阱指数高，往反方向投一票）" in x for x in ev) and not any("拥挤" in x for x in ev),
          f"方向研判的证据不再断言散户挤在哪一边：{ev}")
    check(not any("陷阱指数高" in x for x in app._signal_from_snapshot("TA0", add, None)["evidence"]), "陷阱指数不到 60：没有这一票")


def test_live_bar_and_today_oi() -> None:
    """日线只到昨收：交易日里把行情照成「今天这一根」接在后面（同一个合约才接）；今日持仓比昨收；5 日持仓比 5 个交易日；
    量能比只看走完的日线。和 android/test_engine.js 的同一组数字"""
    from datetime import date, timedelta

    def series(n: int, end: str, hold=None, vol=None) -> list[dict]:
        last = date.fromisoformat(end)
        return [{"date": (last - timedelta(days=n - 1 - i)).isoformat(), "open": 100.0, "high": 101.0, "low": 99.0, "close": 100.0,
                 "volume": vol(i) if vol else 100, "hold": hold(i) if hold else 1000, "settle": 100.0} for i in range(n)]

    flat = series(70, "2026-12-10")
    q_live = {"date": "2026-12-11", "time": "10:00:00", "last": 90.0, "open": 99.0, "high": 100.0, "low": 89.0,
              "prev_settle": 100.0, "position": 1200.0, "volume": 50.0, "change_pct": -10.0}
    rows, live, rolled = psy.with_live_bar(flat, q_live)
    check(not rolled and len(flat) == 70 and len(rows) == 71 and live == {"date": "2026-12-11", "open": 99.0, "high": 100.0, "low": 89.0, "close": 90.0,
                                                                           "volume": 50.0, "hold": 1200.0, "settle": None, "live": True}, f"交易日里照行情另起一根：{live}")
    snap = psy.analyze("TA0", "PTA", q_live, flat, [])
    check(snap["live_bar"] is True and snap["roll"] is False, f"快照上的标记：{snap['live_bar']} / {snap['roll']}")
    # 不接的话 60 根收盘全是一样的，分位 100；接上去之后现价是这 60 天里最低的
    old = psy.analyze("TA0", "PTA", {"last": 90.0}, flat, [])
    check(old["trend"]["pct60"] == 100.0 and old["regime"]["key"] != snap["regime"]["key"], f"行情里没有日期：照旧（{old['regime']['key']}）")
    check(snap["trend"]["pct60"] == 1.7 and snap["trend"]["chg5"] == -10.0 and snap["regime"]["key"] == "低位恐慌",
          f"接上去之后行情阶段跟着盘面走：{snap['trend']['pct60']} / {snap['trend']['chg5']} / {snap['regime']['key']}")
    check(snap["capital"]["state5"] == "增仓下行" and snap["capital"]["vol_ratio"] == 1.0, f"资金状态算上今天这一根；量能比只看走完的日线：{snap['capital']}")
    check(snap["oi_chg_today"] == 200, f"今日持仓 = 现在的持仓 − 昨收的持仓：{snap['oi_chg_today']}")
    # 换月：行情已是新合约（昨结和日线最后一根的结算价对不上）→ 不接、不比，标出来
    q_roll = dict(q_live, prev_settle=95.0)
    rows, live, rolled = psy.with_live_bar(flat, q_roll)
    snap_roll = psy.analyze("TA0", "PTA", q_roll, flat, [])
    check(rolled and live is None and rows is flat, "换月那天不接")
    check(snap_roll["roll"] is True and snap_roll["live_bar"] is False and snap_roll["oi_chg_today"] is None and snap_roll["capital"]["price_chg5"] == 0.0,
          f"换月那天：日线读数还是老合约的、今日持仓不比：{snap_roll['roll']} / {snap_roll['oi_chg_today']} / {snap_roll['capital']['price_chg5']}")
    # 当天这一根已经放出来了（收盘后）：不再接；今日持仓比的是它之前那一根
    pub = series(71, "2026-12-11", hold=lambda i: 1100 if i == 70 else 1000)
    q_close = dict(q_live, time="15:00:00", last=100.0)
    rows, live, rolled = psy.with_live_bar(pub, q_close)
    snap_close = psy.analyze("TA0", "PTA", q_close, pub, [])
    check(not rolled and live is None and rows is pub and snap_close["live_bar"] is False and snap_close["oi_chg_today"] == 200,
          f"收盘后日线里已有今天这一根：{snap_close['live_bar']} / {snap_close['oi_chg_today']}")
    # 周五夜盘（归下周一）：日线到周五，夜盘的行情接上去；昨收 = 周五那一根
    q_night = dict(q_live, time="21:30:00", last=101.0, open=100.0, high=102.0, low=100.0, position=1150.0, volume=5.0)
    rows, live, rolled = psy.with_live_bar(pub, q_night)
    snap_night = psy.analyze("TA0", "PTA", q_night, pub, [])
    check(not rolled and live is not None and live["date"] == "2026-12-14" and snap_night["oi_chg_today"] == 50,
          f"周五夜盘归下周一：{live and live['date']} / {snap_night['oi_chg_today']}")
    # 行情里没有日期（测试、回放）：照旧比 daily[-2]
    snap_old = psy.analyze("TA0", "PTA", {"last": 90.0, "position": 1200.0}, pub, [])
    check(snap_old["live_bar"] is False and snap_old["roll"] is False and snap_old["oi_chg_today"] == 200,
          f"行情里没有日期：{snap_old['live_bar']} / {snap_old['oi_chg_today']}")
    # 和昨收差过 25%：当坏数弃用
    check(psy.analyze("TA0", "PTA", dict(q_live, position=5000.0), flat, [])["oi_chg_today"] is None, "持仓差过 25% 不比")
    # 5 日持仓比 5 个交易日（6 个点）：持仓每天 +10，最后是 1690
    rising = series(70, "2026-12-10", hold=lambda i: 1000 + 10 * i)
    got = psy.capital_flow(rising)["oi_chg5"]
    check(got == 3.05, f"5 日持仓 = (1690 − 1640) / 1640 = 3.05（以前取 4 个交易日是 2.42）：{got}")
    # 量能比只看走完的日线：最后 5 天放量一倍（(55×100 + 5×200) / 60 ≈ 108.3 → 1.85×），今天这一根（量 50）不算、也不挤走窗口里的一根
    heavy = series(70, "2026-12-10", vol=lambda i: 200 if i >= 65 else 100)
    _, lv, _ = psy.with_live_bar(heavy, q_live)
    got = [psy.capital_flow(heavy)["vol_ratio"], psy.capital_flow(heavy + [lv])["vol_ratio"]]
    check(got == [1.85, 1.85], f"量能比：{got}")
    check(psy._party_speculator({}, {"vol_ratio": 0.5, "chg15m": 0.0})["evidence"] == "量能仅 0.5× 日内均量，存量资金主导", "日内量能比的说法：是日内均量，不是日均")


def test_price_by_own_contract() -> None:
    """价格的读数按主力合约（连续合约背后那个月份合约）自己的日线算：主连的日线在换月处接着两个合约的价差；
    连续合约的持仓段从换月那一根起算（以前只认跳过 40% 的，2026-12-13 数的 372 次换月里中位才 +28%）。
    和 android/test_engine.js 的同一组数字。模拟的一次换月：老合约收 100、持仓 1000；新合约头几根收 86…90、持仓 1250（+25%）"""
    from datetime import date, timedelta

    end = date(2026, 12, 10)
    day = lambda k: (end - timedelta(days=k)).isoformat()   # k = 离 12-10 几天

    def row(k: int, close: float, hold: float) -> dict:
        return {"date": day(k), "open": close, "high": close + 1, "low": close - 1, "close": close,
                "volume": 100, "hold": hold, "settle": close}

    old = lambda n, after: [row(after + n - 1 - i, 100.0, 1000.0) for i in range(n)]         # 连续合约里老合约那一段（after = 它之后还有几根新合约的）
    new = lambda n: [row(n - 1 - i, 90.0 - (n - 1 - i), 1250.0) for i in range(n)]     # 连续合约换成新合约之后的头几根
    hist = lambda n, after: [row(after + n - 1 - i, 95.0 if i < n - 25 else 80.0, 200.0) for i in range(n)]   # 新合约自己更早的走势

    q = {"date": "2026-12-11", "time": "10:00:00", "last": 91.0, "open": 90.0, "high": 92.0, "low": 90.0,
         "prev_settle": 90.0, "position": 1300.0, "volume": 50.0, "change_pct": 1.11}

    # 换月后第 5 根走完的日线 + 今天这一根：5 日涨跌两边都在新合约里了、一样；可是主连的 60 根里 54 根是老合约（收 100）——
    # 照它算是「20 日跌 9%、10% 分位、大势下行、区间震荡」，按新合约自己的走势是「20 日涨 13.75%、51.7% 分位、大势上行、趋势上行」
    cont, own = old(65, 5) + new(5), hist(65, 5) + new(5)
    base = psy.analyze("TA0", "PTA", q, cont, [])
    check((base["trend"]["chg5"], base["trend"]["chg20"], base["trend"]["pct60"], base["trend"]["bias"], base["regime"]["key"], base["capital"]["price_chg5"])
          == (5.81, -9.0, 10.0, "down", "区间震荡", 5.81),
          f"不给主力合约自己的日线：照旧按主连算（{base['trend']['chg5']} / {base['trend']['chg20']} / {base['trend']['pct60']} / {base['trend']['bias']} / {base['regime']['key']}）")
    check(base["price_own"] is False and base["roll_bars"] is None, "没有合约自己的日线：price_own = False")
    snap = psy.analyze("TA0", "PTA", q, cont, [], own_daily=own)
    got = (snap["trend"]["chg5"], snap["trend"]["chg20"], snap["trend"]["pct60"], snap["trend"]["bias"], snap["regime"]["key"], snap["capital"]["price_chg5"],
           snap["capital"]["oi_chg5"], snap["capital"]["state5"], snap["capital"]["vol_ratio"], snap["capital"]["oi_trend20"])
    check(got == (5.81, 13.75, 51.7, "up", "趋势上行", 5.81, 4.0, "增仓上行", 1.0, 4.0),
          f"按合约自己的日线算价格；持仓只比换月之后的（(1300 − 1250) / 1250）：{got}")
    check(snap["price_own"] is True and snap["roll_bars"] == 5 and snap["roll"] is False and snap["live_bar"] is True,
          f"快照上的标记：{snap['price_own']} / {snap['roll_bars']} / {snap['roll']} / {snap['live_bar']}")
    check(snap["oi_chg_today"] == 50, f"今日持仓照旧按主连（现在这个合约）比：{snap['oi_chg_today']}")
    check("- 口径：价格的读数按主力合约自己的日线算（主连的日线 5 个交易日前换成现在这个合约，带着两个合约的价差）；持仓、成交按主连" in psy.to_context_text(snap),
          "给 AI 的上下文里写明口径")
    check(psy._since_roll(cont, own) == 5, "换月后的第几根：5")

    # 换月后不满 5 根（4 根走完的 + 今天这一根）：6 个点里还有老合约的，持仓类统计暂停、量能比照给。
    # 不暂停的话读的是 (1300 − 1000) / 1000 = +30%——那一跳是换月，不是增仓
    cont4, own4 = old(66, 4) + new(4), hist(66, 4) + new(4)
    base4 = psy.analyze("TA0", "PTA", q, cont4, [])
    check((base4["trend"]["chg5"], base4["trend"]["pct60"], base4["regime"]["key"], base4["capital"]["oi_chg5"], base4["capital"]["state5"])
          == (-9.0, 8.3, "低位恐慌", 30.0, "增仓下行"),
          f"只按主连：5 日涨跌读成 −9%（是价差）、低位恐慌；持仓读成增仓 30%（{base4['trend']['chg5']} / {base4['trend']['pct60']} / {base4['capital']['oi_chg5']}）")
    snap4 = psy.analyze("TA0", "PTA", q, cont4, [], own_daily=own4)
    check(snap4["roll_bars"] == 4 and snap4["capital"]["state5"] is None and snap4["capital"]["oi_chg5"] is None
          and any("连续段仅 5 日" in x for x in snap4["capital"]["factors"]) and snap4["capital"]["vol_ratio"] == 1.0,
          f"换月后不满 5 根：持仓不比、量能比照给：{snap4['capital']}")
    check((snap4["trend"]["chg5"], snap4["trend"]["pct60"], snap4["capital"]["price_chg5"]) == (13.75, 50.0, 13.75),
          f"价格还是按合约自己的：{snap4['trend']['chg5']} / {snap4['trend']['pct60']} / {snap4['capital']['price_chg5']}")
    check(snap4["follow"] == "资金方向不明——降低频率，等持仓量表态", f"资金结论：{snap4['follow']}")

    # 换月那天：行情已经是新合约，主连的日线还是老合约的（最后一根对不上）→ roll_bars = 0；价格照新合约自己的算、今天这一根接得上
    cont0, own0 = old(70, 0), hist(70, 1) + new(1)
    snap0 = psy.analyze("TA0", "PTA", q, cont0, [], own_daily=own0)
    check(psy._since_roll(cont0, own0) == 0 and (snap0["price_own"], snap0["roll"], snap0["roll_bars"], snap0["live_bar"]) == (True, True, 0, True),
          f"换月那天：{snap0['price_own']} / {snap0['roll']} / {snap0['roll_bars']} / {snap0['live_bar']}")
    check(snap0["trend"]["chg5"] == 13.75 and snap0["capital"]["state5"] is None and snap0["capital"]["vol_ratio"] == 1.0 and snap0["oi_chg_today"] is None
          and any("连续段仅 0 日" in x for x in snap0["capital"]["factors"]),
          f"换月那天：价格按新合约算，持仓那一节不比：{snap0['trend']['chg5']} / {snap0['capital']['factors']}")

    # 没换过月（或者换过 60 个交易日以上）：两份日线一模一样，读数和不给的时候完全相同
    flat = [{"date": day(69 - i), "open": 100.0, "high": 101.0, "low": 99.0, "close": 100.0, "volume": 100, "hold": 1000.0, "settle": 100.0} for i in range(70)]
    same = psy.analyze("TA0", "PTA", dict(q, prev_settle=100.0), flat, [], own_daily=flat)
    plain = psy.analyze("TA0", "PTA", dict(q, prev_settle=100.0), flat, [])
    check(same["trend"] == plain["trend"] and same["capital"] == plain["capital"] and same["price_own"] is True and same["roll_bars"] == 70
          and psy._since_roll(flat, flat) == 70, "没换过月：两份日线一样，读数一样")

    # 用不上的四种：都没给、不到 25 根、比主连的日线旧、和行情不是同一个合约——都照旧按主连算
    for name, bad in (("没给", None), ("不到 25 根", own[-24:]), ("比主连的旧", own[:-1]), ("不是行情那个合约", [dict(r, settle=100.0) for r in own])):
        s = psy.analyze("TA0", "PTA", q, cont, [], own_daily=bad)
        check(s["price_own"] is False and s["roll_bars"] is None and s["trend"] == base["trend"] and s["capital"] == base["capital"],
              f"主力合约自己的日线用不上（{name}）：照旧按主连算")
    check(psy._since_roll(cont, own[:-1]) is None and psy._since_roll(cont, []) is None, "最后一根的日期对不上：不下结论")

    # 直接喂给 capital_flow：知道换月是哪一根，持仓段就从那一根起
    rows, live, _ = psy.with_live_bar(cont4, q)
    got = [psy.capital_flow(rows, roll_bars=4)["state5"], psy.capital_flow(rows, roll_bars=None)["state5"], psy.capital_flow(rows, roll_bars=99)["state5"]]
    check(got == [None, "增仓下行", "增仓下行"], f"roll_bars：4 根 → 暂停；不知道 / 早就换过 → 照旧：{got}")


def test_oi_by_variety_total() -> None:
    """持仓、成交的读数按全品种所有月份合约合计算：主连的持仓是背后那一个合约的，换月过来那天凭空多一截、新合约的持仓刚从小变大。
    模拟一次换月：老合约持仓 100,000 每天少 1,000，新合约 20,000 每天多 1,000——主连从第 60 根起换成新合约；
    远月从第 40 根起每天多 2,750、涨到 60,000，再每天少 4,444（今天 15,000）。和 android/test_engine.js 的同一组数字"""
    from datetime import date, timedelta

    end = date(2026, 12, 14)               # 最后一根走完的日线
    day = lambda k: (end - timedelta(days=k)).isoformat()   # k = 离 12-14 几天
    n = 70
    old = lambda i: 100000.0 - 1000.0 * i
    new = lambda i: 20000.0 + 1000.0 * i

    def far(i: int) -> float:
        if i < 40:
            return 5000.0
        return 5000.0 + 2750.0 * (i - 39) if i <= 60 else 60000.0 - 4444.0 * (i - 60)

    def row(i: int, close: float, hold: float, volume: float = 1000) -> dict:
        return {"date": day(n - 1 - i), "open": close, "high": close + 1, "low": close - 1, "close": close,
                "volume": volume, "hold": hold, "settle": close}

    cont = [row(i, 100.0 if i < 60 else 90.0, old(i) if i < 60 else new(i)) for i in range(n)]
    # 全品种合计 = 老合约 + 新合约 + 远月：第 50 根 155,250、第 65 根 157,780、第 69 根 140,004
    rows = [{"date": day(n - 1 - i), "hold": old(i) + new(i) + far(i), "volume": 3000 if i >= 65 else 1000} for i in range(n)]
    q = {"date": "2026-12-15", "time": "10:30:00", "last": 91.8, "open": 90.0, "high": 92.0, "low": 90.0,
         "prev_settle": 90.0, "position": new(70), "volume": 500.0, "change_pct": 2.0}
    tot = {"rows": rows, "position": 135000.0, "volume": 15000.0, "next_share": 0.62}      # 今天盘中：30000 + 90000 + 15000；第二大月份的持仓是主力的 62%

    def nums(s: dict) -> tuple:
        c = s["capital"]
        return (c["oi_chg5"], c["oi_trend20"], c["oi_pct"], c["vol_ratio"], c["state5"], s["oi_chg_today"], c["score"])

    base = psy.analyze("RB0", "螺纹", q, cont, [])
    check(nums(base) == (5.88, 12.5, 100.0, 1.0, "增仓上行", 1000, 60) and base["capital"]["total"] is False,
          f"没有合计：照旧按主连——新合约自己的持仓在涨（(90000 − 85000) / 85000、100 分位）：{nums(base)}")
    mins = [bar(f"2026-12-15 09:{1 + i:02d}:00", 100, 100.2, 99.9, 100) for i in range(40)]      # 今天日盘开盘后 40 根分钟线
    snap = psy.analyze("RB0", "螺纹", q, cont, mins, tot=tot)
    # 窗口 = 第 11~69 根 + 今天这一根（60 个点）。5 日持仓 (135000 − 157780) / 157780 = −14.44%；
    # 20 日的另一个点是第 50 根 155,250 → −13.04%；不高于 135,000 的：第 11~42 根 32 个 + 今天 → 33 / 60 = 55.0%；
    # 量：最近 5 天每天 3000、之前 1000 → 3000 / ((5 × 3000 + 55 × 1000) / 60) = 2.57
    check(nums(snap) == (-14.44, -13.04, 55.0, 2.57, "减仓上行", -5004, -10), f"按全品种合计算：{nums(snap)}")
    check(snap["oi_total"] is True and snap["capital"]["total"] is True and snap["position"] == 90000.0 and snap["position_total"] == 135000.0,
          f"快照上的标记：{snap['oi_total']} / {snap['capital']['total']} / {snap['position']} / {snap['position_total']}")
    check(snap["trend"] == base["trend"] and snap["regime"]["key"] != base["regime"]["key"],
          f"价格的读数不受影响；行情阶段：{base['regime']['key']} → {snap['regime']['key']}")
    ctx = psy.to_context_text(snap)
    check("- 口径：持仓、成交的读数按全品种所有月份合约合计算" in ctx and "- 今日持仓较昨收 -5,004 手（全品种现 135,000）" in ctx,
          "给 AI 的上下文里写明口径")
    check(snap["cycle"]["stage"] != base["cycle"]["stage"], f"周期阶段跟着变：{base['cycle']['stage']} → {snap['cycle']['stage']}")
    check(snap["second_share"] == 0.62 and base["second_share"] is None and "- 日内的持仓变化是主力合约自己的：主力之外最大的月份合约持仓已有它的 62%，它的增减仓里带着移仓" in ctx,
          "第二大月份合约的持仓过主力的 35%：上下文里提醒日内的持仓变化带着移仓")
    low = psy.to_context_text(psy.analyze("RB0", "螺纹", q, cont, mins, tot=dict(tot, next_share=0.349)))
    check("带着移仓" not in low and "全品种持仓近日" not in low, "不到 35% 不提")

    # 今天盘中的合计没给（各月份合约的行情没拿到）：今天这一根不接，今日持仓不比，其余照合计算
    # （窗口整体往前挪一根 = 第 10~69 根：5 日比的是第 64 根 162,224，20 日的另一个点是第 49 根 152,500，分位的分子多出第 43 根和第 69 根自己）
    nolive = psy.analyze("RB0", "螺纹", q, cont, [], tot={"rows": rows, "position": None, "volume": None})
    check(nolive["oi_total"] is True and nolive["oi_chg_today"] is None and nolive["position_total"] is None
          and (nolive["capital"]["oi_chg5"], nolive["capital"]["oi_pct"], nolive["capital"]["oi_trend20"]) == (-13.7, 60.0, -8.19),
          f"没有今天盘中的合计：{nolive['oi_chg_today']} / {nolive['capital']['oi_chg5']} / {nolive['capital']['oi_pct']}")

    # 换月那天（行情的昨结和主连最后一根对不上）：主连的今天这一根不接、今日持仓不比；合计不分合约，照样接、照样比
    rollq = dict(q, prev_settle=95.0)
    r0 = psy.analyze("RB0", "螺纹", rollq, cont, [])
    r1 = psy.analyze("RB0", "螺纹", rollq, cont, [], tot=tot)
    check(r0["roll"] is True and r0["oi_chg_today"] is None and r1["roll"] is True and r1["oi_total"] is True and r1["oi_chg_today"] == -5004
          and (r1["capital"]["oi_chg5"], r1["capital"]["state5"]) == (-14.44, "减仓下行"),
          f"换月那天：主连不比（{r0['oi_chg_today']}），合计照比（{r1['oi_chg_today']}，{r1['capital']['state5']}）")

    # 合计和主力合约自己的日线一起给：口径那一行两样都写
    own = [row(i, 90.0, new(i)) for i in range(n)]
    both = psy.analyze("RB0", "螺纹", q, cont, [], own_daily=own, tot=tot)
    check(both["price_own"] is True and both["roll_bars"] == 10 and both["oi_total"] is True
          and "- 口径：价格的读数按主力合约自己的日线算（主连的日线 10 个交易日前换成现在这个合约，带着两个合约的价差）；持仓、成交按全品种所有月份合约合计" in psy.to_context_text(both),
          "价格按合约自己、持仓成交按合计：口径一行写全")

    # 用不上的四种：没给、不到 21 根、比主连的日线旧、最近 61 根里缺一天——都照旧按主连算
    for name, bad in (("没给", None), ("不到 21 根", {"rows": rows[-20:], "position": 135000.0}),
                      ("比主连的旧", {"rows": rows[:-1], "position": 135000.0}),
                      ("中间缺一天", {"rows": [r for r in rows if r["date"] != day(29)], "position": 135000.0})):
        s = psy.analyze("RB0", "螺纹", q, cont, [], tot=bad)
        check(s["oi_total"] is False and s["capital"] == base["capital"] and s["oi_chg_today"] == 1000,
              f"全品种合计用不上（{name}）：照旧按主连算")

    # 合计里有一次超过 40% 的跳变（像是哪个月份合约的日线缺了一段）：持仓类统计暂停，说法不是「换月」；量能比照给
    jumpy = {"rows": [dict(r, hold=300000.0) if r["date"] == day(1) else r for r in rows], "position": 135000.0, "volume": 15000.0}
    js = psy.analyze("RB0", "螺纹", q, cont, [], tot=jumpy)
    check(js["oi_total"] is True and js["capital"]["state5"] is None and js["capital"]["oi_chg5"] is None and js["capital"]["vol_ratio"] == 2.57
          and any("全品种持仓近日有一次超过 40% 的跳变" in x for x in js["capital"]["factors"]),
          f"合计里有一次跳变：持仓类统计暂停：{js['capital']['factors']}")

    # 直接喂给 capital_flow：按合计算的时候 roll_bars 不起作用（合计里没有换月那一跳，不用截段）
    series, live = psy._tot_series(tot, cont, q)
    check(live is True and len(series) == 62 and series[-1]["live"] is True and series[-1]["hold"] == 135000.0
          and series[0]["date"] == day(60) and series[0]["hold"] == 125000.0 and series[0]["close"] == 100.0,
          "合计的日线：连续合约最近 61 根 + 今天这一根，持仓、成交量换成合计的，价格照旧")
    check((psy.capital_flow(series, total=True)["oi_trend20"], psy.capital_flow(series)["oi_trend20"],
           psy.capital_flow(series, roll_bars=3, total=True)["oi_chg5"], psy.capital_flow(series, roll_bars=3)["oi_chg5"]) == (-13.04, -13.04, -14.44, None),
          "total = True：读数一样，roll_bars 不截段（不写 total，roll_bars = 3 就暂停）")
    check(psy._tot_series(None, cont, q) is None and psy._tot_series(tot, cont, q) == (series, True), "_tot_series：没给 → None")


def test_night_session_rules() -> None:
    """「今天」改成交易日以后，夜盘当成一个交易时段来读；顺手修掉「尾盘异动」几乎每次都触发"""
    # 节奏谱按交易日里的先后排：21 点的块排在零点以后的块前面，方向翻转才数得对
    rhy = psy.intraday_flow(_run("2026-12-04 21:01", 29, 100, 101, 99.5, 101) + _run("2026-12-04 23:31", 29, 101, 101.5, 99, 99)
                            + _run("2026-12-05 00:31", 29, 101, 101.5, 99, 99))["rhythm"]
    check([b["t"] for b in rhy["blocks"]] == ["21:00", "23:30", "00:30"], f"节奏谱按先后排：{[b['t'] for b in rhy['blocks']]}")
    check(rhy["flips"] == 1, f"涨、跌、跌是翻转 1 次（按钟点字符串排会数成 2 次）：{rhy['flips']}")

    # 「早盘」只认 8–10 点的块：零点以后那一块波动最大，不叫「早盘 00:00」
    flat = _run("2026-12-04 21:01", 179, 100, 100.1, 99.9, 100)
    pat = psy.intraday_flow(flat + _run("2026-12-05 00:01", 30, 100, 105, 95, 100) + _run("2026-12-05 00:31", 30, 100, 100.1, 99.9, 100))["pattern"]
    check(pat is None, f"零点以后那一块波动最大，不算「早盘 00:00」：{pat}")
    pat = psy.intraday_flow(_run("2026-12-07 09:01", 29, 100, 105, 95, 100) + _run("2026-12-07 09:30", 121, 100, 100.2, 99.8, 100))["pattern"]
    check(pat is not None and pat["tag"] == "Open-Drive" and "早盘 09:00" in pat["evidence"], f"日盘 9 点那一块波动最大，照旧是开盘驱动：{pat}")

    # 「尾盘异动」：最后 30 分钟的每分钟均量到了之前每分钟均量的 2.5 倍以上才算
    #（以前拿 30 根的总量去比每分钟均量，正常也有 30 倍——2026-12-08 拿黄金真实的分钟线回放，7 个时刻里 6 个挂着这一条）
    body = _run("2026-12-07 09:01", 150, 100, 100.1, 99.9, 100) + _run("2026-12-07 13:31", 30, 100, 100.3, 99.7, 100)
    check(psy.intraday_flow(body + _run("2026-12-07 14:01", 30, 100, 100.1, 99.9, 100, 10))["pattern"] is None, "量能一直平平的，不挂「尾盘异动」")
    check(psy.intraday_flow(body + _run("2026-12-07 14:01", 30, 100, 100.1, 99.9, 100, 20))["pattern"] is None, "最后 30 分钟 2 倍，不到 2.5 倍，不触发")
    pat = psy.intraday_flow(body + _run("2026-12-07 14:01", 30, 100, 100.1, 99.9, 100, 40))["pattern"]
    check(pat is not None and pat["tag"] == "Late-Spike", f"最后 30 分钟每分钟均量到了 4 倍：{pat}")

    # 扫损：「刚开盘第一个小时里的高低点不算」对夜盘 21 点也成立；零点以后的钟点不再整段漏掉
    oh = psy._in_opening_hour
    check(oh("09:59") and oh("21:59") and not oh("10:00") and not oh("22:00") and not oh("00:40") and not oh("02:29"),
          "开盘第一个小时：日盘 9 点、夜盘 21 点；零点以后和 10 点以后都不算")
    night_open = _run("2026-12-04 21:01", 10, 100, 100.2, 99.9, 100) + [bar("2026-12-04 21:11:00", 100, 100.2, 99, 100, 100)] \
        + _run("2026-12-04 21:12", 139, 100, 100.2, 99.9, 100)
    check("sweep_low" not in _trap_kinds(night_open), "夜盘刚开盘第一个小时里的低点是开盘区间，不算扫损")
    after_mid = _run("2026-12-04 21:01", 219, 100, 100.2, 99.9, 100) + [bar("2026-12-05 00:40:00", 100, 100.2, 99, 100, 100)] \
        + _run("2026-12-05 00:41", 19, 100, 100.2, 99.9, 100)
    check("sweep_low" in _trap_kinds(after_mid), "零点以后放量打穿后收回，照样是扫损（以前 00:40 < 10:00，整段漏掉）")
    day_open = _run("2026-12-07 09:01", 10, 100, 100.2, 99.9, 100) + [bar("2026-12-07 09:11:00", 100, 100.2, 99, 100, 100)] \
        + _run("2026-12-07 09:12", 139, 100, 100.2, 99.9, 100)
    check("sweep_low" not in _trap_kinds(day_open), "日盘 9 点刚开盘的扫损照旧不算")
    day_late = _run("2026-12-07 09:01", 69, 100, 100.2, 99.9, 100) + [bar("2026-12-07 10:10:00", 100, 100.2, 99, 100, 100)] \
        + _run("2026-12-07 10:11", 19, 100, 100.2, 99.9, 100)
    check("sweep_low" in _trap_kinds(day_late), "日盘 10 点以后的扫损照旧算")


def test_two_windows() -> None:
    """日盘里两套窗口：当日高低、分位、均价按交易日算（连着前一段夜盘，和行情、分时图对得上）；
    时段节奏、日内模式、陷阱看当前这一节自己的走势（早盘假跌破、V 反照旧认得出来）。
    2026-12-08 拿 16 个核心品种的日盘回放对过：都按交易日取的话，48 个时刻里陷阱变了 37 处、日内模式变了 30 处；拆开以后陷阱一处没变"""
    key = psy._minute_session
    check(key("2026-12-04 09:01:00") == "2026-12-04D" and key("2026-12-04 15:00:00") == "2026-12-04D"
          and key("2026-12-04 19:59:00") == "2026-12-04D" and key("2026-12-04 03:00:00") == "2026-12-04D", "日盘的线属于当天的 D")
    check(key("2026-12-04 21:01:00") == "2026-12-07N" and key("2026-12-05 00:30:00") == "2026-12-07N" and key("2026-12-05 02:30:00") == "2026-12-07N",
          "周五夜盘和周六凌晨是同一个交易日的 N")
    check(key("2026-12-07 21:01:00") == "2026-12-08N" and key("2026-12-08 00:30:00") == "2026-12-08N" and key("2026-12-08 09:01:00") == "2026-12-08D",
          "周一夜盘归周二：夜盘是 N，日盘是 D")

    night = _run("2026-12-04 21:01", 120, 95, 96, 94, 95)           # 周五夜盘：在 95 一带，低点 94
    flat = _run("2026-12-07 09:01", 30, 100, 100.2, 99.9, 100)      # 周一日盘开盘区间 99.9–100.2
    dip = _run("2026-12-07 09:31", 10, 100, 100.2, 99.5, 99.6)      # 跌破下沿
    back = _run("2026-12-07 09:41", 20, 99.6, 100.1, 99.5, 100)     # 又收回
    day = flat + dip + back

    got = psy.intraday_flow(night + day)
    check(got["day_high"] == 100.2 and got["day_low"] == 94, f"当日高低按交易日算，连着周五夜盘：{got['day_high']} / {got['day_low']}")
    check(got["vwap"] == 96.64 and got["pos_pct"] == 96.8, f"均价、分位也按交易日：{got['vwap']} / {got['pos_pct']}")
    check([b["t"] for b in got["rhythm"]["blocks"]] == ["09:00", "09:30"], f"时段节奏只看日盘这一节（10:00 那一根走的是 09:59–10:00，归 09:30 那一块）：{[b['t'] for b in got['rhythm']['blocks']]}")

    fbd = [t["evidence"] for t in psy.detect_traps(night + day, {"last": 100.0}, {"oi_pct": None}, {}, "观察期") if t["type"] == "fake_break_down"]
    check(len(fbd) == 1 and "日内低点 99.5 曾跌破开盘区间下沿 99.9" in fbd[0], f"陷阱看的是日盘这一节：早盘跌破 99.5 后收回，和周五夜盘的 94 无关：{fbd}")

    v = flat + _run("2026-12-07 09:31", 10, 100, 100.2, 99, 99) + _run("2026-12-07 09:41", 20, 99, 99.8, 99, 99.7)
    pat = psy.intraday_flow(night + v)["pattern"]
    check(pat is not None and pat["tag"] == "V-reversal" and "开盘 100.0 → 低点 99.0" in pat["evidence"], f"V 反看的是日盘这一节的开盘和低点，不是周五夜盘的：{pat}")

    # 先涨 30 分钟，最后 30 分钟掉头跌 0.6%
    check("tail_reversal" in _trap_kinds(_run("2026-12-07 13:31", 30, 100, 101, 99.9, 101)
                                         + _run("2026-12-07 14:01", 15, 101, 101.1, 100.8, 101) + _run("2026-12-07 14:16", 15, 101, 101.1, 100.3, 100.4)),
          "日盘 14:30：趋势日尾盘反向，照旧")
    check("tail_reversal" not in _trap_kinds(_run("2026-12-04 21:01", 30, 100, 101, 99.9, 101)
                                             + _run("2026-12-04 21:31", 15, 101, 101.1, 100.8, 101) + _run("2026-12-04 21:46", 15, 101, 101.1, 100.3, 100.4)),
          "同样的形态放在夜盘 22:00 不触发：这条只验证过日盘的最后 45 分钟（以前按字符串比较，21:40 以后都算）")


# 各节 30 分钟块的（起点，块长）。分钟线标的是结束时刻，所以第一根标 09:01 / 21:01
_DAY_BLOCKS = (("09:01", 30), ("09:31", 30), ("10:01", 15), ("10:31", 30), ("11:01", 30), ("13:31", 30), ("14:01", 30), ("14:31", 30))
_NIGHT_BLOCKS = (("21:01", 30), ("21:31", 30), ("22:01", 30), ("22:31", 30))


def _swings(day: str, blocks: tuple, dirs: list[int]) -> list[dict]:
    """按块造一段行情：每块开盘 100，按 dirs 给的方向收在 101（1）或 99（-1），高低包住开收"""
    rows: list[dict] = []
    for (start, n), d in zip(blocks, dirs):
        close = 100 + d
        rows += _run(f"{day} {start}", n, 100, max(100, close) + 0.5, min(100, close) - 0.5, close, 10)
    return rows


def _rhythm_label(rows: list[dict]) -> str:
    return (psy.intraday_flow(rows)["rhythm"] or {}).get("label", "")


def test_rhythm_judgement() -> None:
    """时段节奏按块的起点切；「频繁 = 震荡市」不再写死「翻转 ≥ 4 次」。
    2026-12-08 拿 16 个品种 3 个交易日的真实分钟线回放：按老规矩，日盘走完 45 节里 41 节成了「震荡市」，
    2 小时夜盘最多 3 次翻转、一节都叫不到；改完日盘是震荡 13 / 趋势 7 / 适中 25，2 小时夜盘震荡 2 / 趋势 5 / 适中 32"""
    day = "2026-12-07"
    got = psy.intraday_flow(_swings(day, _DAY_BLOCKS, [1, -1, 1, -1, 1, -1, 1, -1]))["rhythm"]
    check([b["t"] for b in got["blocks"]] == ["09:00", "09:30", "10:00", "10:30", "11:00", "13:30", "14:00", "14:30"],
          f"日盘是 8 块：11:30、15:00 那最后一根并进前一块，不单独成块：{[b['t'] for b in got['blocks']]}")
    check(got["flips"] == 7 and got["label"].endswith("方向翻转 7 次（频繁=震荡市）"), f"8 块换向 7 次全翻：{got['label']}")

    head = "09:00 时段波动最大"
    for dirs, flips, want in (
        ([1, 1, 1, 1, 1, 1, 1, 1], 0, "方向翻转 0 次（少=趋势）"),
        ([1, 1, -1, -1, -1, 1, 1, 1], 2, "方向翻转 2 次（少=趋势）"),      # 2/7，不到三成
        ([1, 1, -1, -1, -1, 1, 1, -1], 3, "方向翻转 3 次（适中）"),
        ([1, -1, 1, -1, 1, 1, 1, 1], 4, "方向翻转 4 次（适中）"),          # 4/7：老规矩到这儿就叫震荡市了
        ([1, -1, 1, -1, 1, 1, 1, -1], 5, "方向翻转 5 次（频繁=震荡市）"),  # 5/7，过七成
    ):
        label = _rhythm_label(_swings(day, _DAY_BLOCKS, dirs))
        check(label.startswith(head) and label.endswith(f"；{want}"), f"日盘 {dirs}：{label}")

    night = "2026-12-04"
    head = "21:00 时段波动最大"
    got = psy.intraday_flow(_swings(night, _NIGHT_BLOCKS, [1, -1, 1, -1]))["rhythm"]
    check([b["t"] for b in got["blocks"]] == ["21:00", "21:30", "22:00", "22:30"], f"2 小时夜盘是 4 块，23:00 那一根不单独成块：{[b['t'] for b in got['blocks']]}")
    check(got["flips"] == 3 and got["label"] == f"{head}（2.0点，占总波幅67%）；方向翻转 3 次（频繁=震荡市）", f"夜盘 4 块全翻也叫震荡市了（老规矩最多 3 次，叫不到）：{got['label']}")
    check(_rhythm_label(_swings(night, _NIGHT_BLOCKS, [1, 1, 1, 1])).endswith("；方向翻转 0 次（少=趋势）"), "夜盘 4 块同向：趋势（老规矩一句不提）")
    check(_rhythm_label(_swings(night, _NIGHT_BLOCKS, [1, -1, 1, 1])) == f"{head}（2.0点，占总波幅67%）；方向翻转 2 次（适中）", "夜盘 4 块翻 2 次：适中")

    # 不满 4 块：3 次换向里翻 2 次就是一大半，说不上频繁还是少，只记次数
    check(_rhythm_label(_swings(night, _NIGHT_BLOCKS[:3], [1, -1, 1])) == f"{head}（2.0点，占总波幅67%）；方向翻转 2 次", "3 块只记次数，不下判断")
    check(_rhythm_label(_swings(night, _NIGHT_BLOCKS[:3], [1, 1, 1])) == f"{head}（2.0点，占总波幅100%）", "3 块没翻过：照旧不提")

    # 跨零点的夜盘：11 块，换向 10 次。翻 4 次是常态（真实数据里三个跨零点夜盘翻 4–5 次，老规矩都叫成了震荡市）
    crossing = (("21:01", 30), ("21:31", 30), ("22:01", 30), ("22:31", 30), ("23:01", 30), ("23:31", 30)), \
        (("00:01", 30), ("00:31", 30), ("01:01", 30), ("01:31", 30), ("02:01", 30))
    rows = _swings("2026-12-07", crossing[0], [1, -1, 1, -1, 1, 1]) + _swings("2026-12-08", crossing[1], [1, 1, 1, 1, 1])
    got = psy.intraday_flow(rows)["rhythm"]
    check(got["blocks"][-1]["t"] == "02:00" and len(got["blocks"]) == 11 and got["flips"] == 4, f"跨零点 11 块、翻 4 次：{[b['t'] for b in got['blocks']]} {got['flips']}")
    check(got["label"].endswith("方向翻转 4 次（适中）"), f"11 块翻 4 次是适中：{got['label']}")


def test_market_session_banner() -> None:
    """顶栏的时段提示（和安卓 sources.js 的 marketSession 同一套钟点，和 test_sources.js 里的 BANNER 对应）。
    以前一到 23 点就写「隔夜休市」、过了 01 点写「凌晨休市」、周五 23 点以后写「周末休市」——那几个小时里金属、黄金、白银、原油还在走
    （2026-12-08 周二 01:31 原油实盘走得好好的，安卓顶栏写着「凌晨休市」，电脑版是同一套逻辑）"""
    import app
    from datetime import datetime

    banner = (
        ("2026-12-07 21:30:00", "night", "夜盘交易中", "日盘 09:00", 41400),
        ("2026-12-07 23:30:00", "night", "夜盘跨零点", "夜盘收盘 01:00", 5400),     # 周一 23 点半：金属、黄金白银原油还在走
        ("2026-12-08 00:30:00", "night", "夜盘跨零点", "夜盘收盘 01:00", 1800),
        ("2026-12-08 01:31:00", "night", "夜盘后半段", "夜盘收盘 02:30", 3540),     # 黄金、白银、原油到 02:30
        ("2026-12-08 02:29:00", "night", "夜盘后半段", "夜盘收盘 02:30", 60),
        ("2026-12-08 02:30:00", "closed", "凌晨休市", "日盘 09:00", 23400),
        ("2026-12-07 02:30:00", "closed", "隔夜休市", "日盘 09:00", 23400),         # 周一凌晨没有夜盘
        ("2026-12-11 22:00:00", "night", "夜盘交易中", "周一日盘 09:00", 212400),   # 周五夜里：下一节是下周一的日盘
        ("2026-12-11 23:30:00", "night", "夜盘跨零点", "夜盘收盘 01:00", 5400),
        ("2026-12-12 00:30:00", "night", "夜盘跨零点", "夜盘收盘 01:00", 1800),     # 周六凌晨：周五夜盘归下周一的交易日，照走
        ("2026-12-12 01:31:00", "night", "夜盘后半段", "夜盘收盘 02:30", 3540),
        ("2026-12-12 02:30:00", "closed", "周末休市", "周一日盘 09:00", 196200),
        ("2026-12-12 10:00:00", "closed", "周末休市", "周一日盘 09:00", 169200),
        ("2026-12-13 10:00:00", "closed", "周末休市", "周一日盘 09:00", 82800),
        ("2026-12-08 09:30:00", "day", "日盘交易中", "小节休息 10:15", 2700),
        ("2026-12-08 10:20:00", "break", "小节休息", "日盘 10:30", 600),
        ("2026-12-08 12:00:00", "break", "午间休市", "日盘 13:30", 5400),
        ("2026-12-08 16:00:00", "closed", "已收盘", "夜盘 21:00", 18000),
    )
    for t, state, label, next_label, left in banner:
        got = app._market_session(datetime.strptime(t, "%Y-%m-%d %H:%M:%S"))
        check((got["state"], got["label"], got["next_label"], got["countdown_s"]) == (state, label, next_label, left),
              f"{t}：{got['label']} · {got['countdown_s']} 秒后 {got['next_label']}")


def test_open_drive_and_round_zone() -> None:
    """「开盘驱动」要早盘那块贡献六成以上的波幅（文档里一直写的是「>60%」，代码里这个条件丢了）；「整数关口」不再动不动就贴近。
    2026-12-08 拿 16 个品种 3 个交易日的真实分钟线回放：开盘驱动在日盘 53% 的时刻挂着（加上六成是 27%），
    整数关口日盘 31%、夜盘 45% 的时刻挂着（改完 6% / 9%）"""
    day = "2026-12-07"
    early = _run(f"{day} 09:01", 30, 100, 106.2, 99, 106)                       # 09:00 那一块：100 → 106，波幅 7.2
    mid = _run(f"{day} 09:31", 30, 106, 106.1, 105.9, 106) + _run(f"{day} 10:01", 15, 106, 106.1, 105.9, 106)

    def tail(close: float) -> list[dict]:
        return sum((_run(f"{day} {t}", 30, close, close + 0.1, close - 0.1, close) for t in ("11:01", "13:31", "14:01", "14:31")), [])

    got = psy.intraday_flow(early + mid + _run(f"{day} 10:31", 30, 106, 111.2, 105.8, 111) + tail(111))
    check(got["rhythm"]["best_block"] == "09:00" and got["rhythm"]["range_pct"] == 59.0, f"早盘那块最大，但只占全天波幅的 59%：{got['rhythm']['best_block']} {got['rhythm']['range_pct']}")
    check(got["pattern"] is None, f"不到六成，不挂「开盘驱动」（以前挂着）：{got['pattern']}")
    got = psy.intraday_flow(early + mid + _run(f"{day} 10:31", 30, 106, 109.7, 105.8, 109.5) + tail(109.5))
    check(got["rhythm"]["range_pct"] == 67.0 and got["pattern"] is not None and got["pattern"]["tag"] == "Open-Drive"
          and got["pattern"]["evidence"] == "早盘 09:00 贡献 67% 波幅（方向：涨）", f"占了六成多才是开盘驱动，写上这一段的方向：{got['pattern']}")

    def zone(last: float) -> list[str]:
        # 现价取的是分钟线的最新价（这一节有线的时候不看 ts 里的 last），所以把价格造在最后一根线上
        return [t["evidence"] for t in psy.detect_traps(_run(f"{day} 09:01", 12, last, last + 0.2, last - 0.9, last), {"last": last}, {"oi_pct": None}, {}, "观察期")
                if t["type"] == "round_zone"]

    for last, want in (
        (802.5, ["现价 802.5 贴近整数关口 800"]), (598.0, ["现价 598 贴近整数关口 600"]),      # 三位数的价格看整百
        (808.3, []), (810.0, []),                                                       # 黄金 808.3 不再贴近「810」
        (3396.0, ["现价 3396 贴近整数关口 3400"]), (3387.0, []),                          # 四位数看整百，离关口不到 6 点才算贴近
        (93960.0, ["现价 93960 贴近整数关口 94000"]), (93630.0, []),                      # 五位数看整千
        (103.4, []), (49.9, ["现价 49.9 贴近整数关口 50"]),                                # 贴近最宽 0.4%
    ):
        check(zone(last) == want, f"现价 {last}：{zone(last)}")


def test_double_kill_legs() -> None:
    """「日内双杀」要两条腿差不多长，开盘头 5 根里的极点不算一条腿。
    2026-12-11 暴跌日：16 个核心品种里 5 个（原油 / PTA / 甲醇 / 黄金 / 白银）开盘第一根冲了一下就是全天最高，之后一路下跌，
    却挂着「先冲高后跳水 = 双杀日，此日不宜恋战」。回放 16 个品种 103 节：某一刻挂着过双杀的 13 节里，这 5 节拿掉，其余 8 节保留"""
    day = "2026-12-07"
    flat = lambda c: (c, c, c, c)     # 一根平着的线

    def legs(n_flat: int, spike: tuple, tail: float) -> list[dict]:
        """150 根：先 n_flat 根平在 100，下一根是 spike（开 100、收 100，高 / 低由 spike 给），再平到 10:30，最后 60 根平在 tail"""
        head = _run(f"{day} 09:01", n_flat, *flat(100))
        t = (datetime.strptime(f"{day} 09:01", "%Y-%m-%d %H:%M") + timedelta(minutes=n_flat)).strftime("%Y-%m-%d %H:%M:%S")
        return head + [bar(t, 100, spike[0], spike[1], 100, 10, 194000)] + _run(f"{day} 09:{2 + n_flat:02d}", 89 - n_flat, *flat(100)) + _run(f"{day} 10:31", 60, *flat(tail))

    def dk(rows: list[dict]) -> list[str]:
        return [t["evidence"] for t in psy.detect_traps(rows, {"last": 100.0}, {"oi_pct": None}, {}, "观察期") if t["type"] == "double_kill"]

    # 开盘那一根冲到 106.4 就是最高（涨 6.4%），之后一路跌到 96.9（跌 3.1%）：开盘那一根不算一条腿
    check(dk(legs(0, (106.4, 99.9), 96.9)) == [], f"开盘第一根的冲高不算双杀：{dk(legs(0, (106.4, 99.9), 96.9))}")
    check(dk(legs(4, (103, 99.9), 97)) == [], f"头 5 根里的极点还不算：{dk(legs(4, (103, 99.9), 97))}")
    check(dk(legs(5, (103, 99.9), 97)) == ["日内先冲高至高 103，后跳水至低 97（高低点相差 85 分钟）"], f"第 6 根起的极点才算：{dk(legs(5, (103, 99.9), 97))}")
    check(dk(legs(6, (106.4, 99.9), 96.9)) == ["日内先冲高至高 106.4，后跳水至低 96.9（高低点相差 84 分钟）"], f"冲高之后跳水：{dk(legs(6, (106.4, 99.9), 96.9))}")
    check(dk(legs(6, (100.1, 97), 103)) == ["日内先跳水至低 97，后拉升至高 103（高低点相差 84 分钟）"], f"先跳水后拉升：{dk(legs(6, (100.1, 97), 103))}")
    # 短腿不到长腿的三分之一：早盘小跌 0.7%，之后一路涨 3%——是一波走完，不是双杀
    check(dk(legs(6, (100.1, 99.3), 103)) == [], f"两条腿差太多不算双杀：{dk(legs(6, (100.1, 99.3), 103))}")
    check(dk(legs(6, (100.1, 99.3), 102)) == ["日内先跳水至低 99.3，后拉升至高 102（高低点相差 84 分钟）"], f"跌 0.7%、涨 2%：过了三分之一，算：{dk(legs(6, (100.1, 99.3), 102))}")
    check(dk(legs(6, (100.5, 99.9), 99.5)) == [], f"两头都不到 0.6%：{dk(legs(6, (100.5, 99.9), 99.5))}")


def test_day_range_with_quote() -> None:
    """当日区间带上行情里的最高最低。分钟线的极值总会漏一两个 tick（2026-12-11 周五夜盘收市后量 15 个品种：行情的最高 7 个更高、
    8 个持平，最低 9 个更低、6 个持平，没有一个更靠里），急跌那几分钟还滞后几十秒（当天 13:34 的甲醇：行情最低 3135，分钟线 3145）。
    三个前提：同一个合约、同一个交易日、每一头最多宽 1%"""
    rows = _run("2026-12-07 09:01", 40, 100, 103, 99, 100)                 # 周一日盘，分钟线：高 103 / 低 99 / 最新 100

    def got(r: list[dict], quote) -> tuple:
        x = psy.intraday_flow(r, quote)
        return (x["day_high"], x["day_low"], x["pos_pct"])

    check(got(rows, None) == (103.0, 99.0, 25.0), f"没有行情只按分钟线：{got(rows, None)}")
    same = {"date": "2026-12-07", "time": "09:40:00", "last": 100, "high": 103.5, "low": 98.8}
    check(got(rows, same) == (103.5, 98.8, 25.5), f"同一个交易日：并进来：{got(rows, same)}")
    check(got(rows, dict(same, date="2026-12-04", time="14:30:00", high=110, low=95)) == (103.0, 99.0, 25.0), "别的交易日的行情是旧的，不并")
    check(got(rows, dict(same, date="", time="09:40:00")) == (103.0, 99.0, 25.0), "行情里没有日期：不并")
    check(got(rows, dict(same, last=102)) == (103.0, 99.0, 25.0), "行情和分钟线差 2%：换月那会儿不是同一个合约，不并")
    check(got(rows, dict(same, high=104.2, low=98.9)) == (103.0, 98.9, 26.8), f"高出 1% 以上的那一头不并（防坏数），低的那头照并：{got(rows, dict(same, high=104.2, low=98.9))}")
    check(got(rows, dict(same, high=None)) == (103.0, 99.0, 25.0) and got(rows, {}) == (103.0, 99.0, 25.0), "行情里没有最高 / 最低就不并")
    check(got(rows, dict(same, high=101, low=100.5)) == (103.0, 99.0, 25.0), "行情的区间在分钟线里面：不窄回去")
    # 周五夜盘的分钟线 + 周六凌晨的行情：同一个交易日（都归下周一）
    night = _run("2026-12-04 21:01", 40, 95, 96, 94, 95)
    check(got(night, {"date": "2026-12-05", "time": "00:10:00", "last": 95, "high": 96.2, "low": 93.8}) == (96.2, 93.8, 50.0),
          f"周五夜盘：{got(night, {'date': '2026-12-05', 'time': '00:10:00', 'last': 95, 'high': 96.2, 'low': 93.8})}")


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


# 新浪 hq 行情的真实一行（2026-12-04 收盘后的甲醇连续）：品种名、时间、开高低、买、卖、最新、结算、昨结、买卖量、持仓、成交量、交易所、品种名、日期
MA_HQ = ('var hq_str_nf_MA0="甲醇连续,230000,3322.000,3368.000,3295.000,0.000,3366.000,3367.000,3366.000,0.000,3387.000,170,335,'
         '773958.000,883865,郑,甲醇,2026-12-04,1,,,,,,,,,3331.000,0.000,0,0.000,0,0.000,0,0.000,0,0.000,0,0.000,0,0.000,0,0.000,0,0.000,0";\n')


def test_hq_layout() -> None:
    """新浪 hq 行情只认商品期货那一种排布。金融期货是另一种排布（第一项就是开盘价、没有时间位），
    照商品的位置读会得到「最新价 0、最低价 = 成交量」——宁可返回 None。夹具是 2026-12-06 收盘后的两行真实行情"""
    import app

    ma = MA_HQ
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
    check(q["date"] == "2026-12-04", f"日期取的是 [17]：{q.get('date')}")


def test_quote_uses_continuous_contract() -> None:
    """行情走连续合约（和分钟线 / 日线是同一个合约），不再按成交量另挑主力月份合约。
    2026-12-11 的 PTA：行情是 TA2701（成交量最大），分钟线 / 日线是 TA2703（持仓量最大），差 100 多个点，分时图的昨结线和最新价飘在价格线外面"""
    import app

    class _Resp:
        def __init__(self, text: str):
            self.content = text.encode("gbk")

    asked = []

    class _Client:
        async def get(self, url, params=None, headers=None):
            asked.append((params or {}).get("list"))
            return _Resp(MA_HQ)

    async def fake_dom(symbol):
        return "MA2701"          # 按成交量挑出来的主力月份

    async def no_ak(*args, **kwargs):
        raise AssertionError("不该走到 akshare")

    saved = (app._hq_client, app._dominant_contract, app.call_ak, app._quote_cache)
    app._hq_client, app._dominant_contract, app.call_ak, app._quote_cache = (lambda: _Client()), fake_dom, no_ak, {}
    try:
        got = asyncio.run(app.fetch_quote("MA0"))
    finally:
        app._hq_client, app._dominant_contract, app.call_ak, app._quote_cache = saved
    check(asked == ["nf_MA0"], f"行情只问了连续合约自己：{asked}")
    check(got.get("last") == 3366.0 and got.get("symbol") == "MA0" and "contract" not in got and got.get("date") == "2026-12-04", f"行情是连续合约的：{got}")


def test_dominant_contract_tracks_continuous() -> None:
    """席位数据查的月份合约 = 连续合约背后那一个：连续合约的行情就是它的原样照抄（成交量、持仓量一模一样）。
    以前按成交量挑：2026-12-11 的 PTA 挑到 TA2701（成交量最大、快到期），而页面其余部分按连续合约（TA2703）算，席位上的增减是移仓不是方向。
    三个数的比例取自 2026-12-12 凌晨的真实行情"""
    import app

    def hq(code: str, vol: int, oi: int) -> str:
        return f'var hq_str_nf_{code}="PTA{code[2:]},225959,5776.000,5792.000,5690.000,0.000,5710.000,5712.000,5714.000,0.000,5964.000,44,3,{oi},{vol},郑,PTA,2026-12-11,1";\n'

    real = hq("TA2701", 282889, 632959) + hq("TA2702", 80971, 216508) + hq("TA2703", 220255, 733731)     # 成交量最大的是 2701
    asked = []

    class _Resp:
        def __init__(self, text: str):
            self.content = text.encode("gbk")

    class _Client:
        def __init__(self, text: str):
            self.text = text

        async def get(self, url, params=None, headers=None):
            asked.append(url)
            return _Resp(self.text)

    async def resolve(text: str, sym: str = "TA0"):
        app._hq_client, app._dom_cache, app._mq_cache = (lambda: _Client(text)), {}, {}
        return await app._dominant_contract(sym), await app._dominant_contract(sym)

    saved = (app._hq_client, app._dom_cache, app._mq_cache)
    try:
        got = asyncio.run(resolve(real + hq("TA0", 220255, 733731)))          # 连续合约照抄的是 2703
        check(got == ("TA2703", "TA2703"), f"连续合约跟的是 TA2703，不是成交量最大的 TA2701：{got}")
        check(len(asked) == 1 and "nf_TA0" in asked[0], f"同一次请求里带着连续合约，第二次走缓存：{asked}")
        asked_codes = asked[0].split("list=")[1].split(",")
        want = ["nf_TA" + mo for mo in app._total_months()] + ["nf_TA0"]
        check(asked_codes == want, f"问的月份合约和全品种合计取日线的是同一批（当月往前 4 个月到往后 12 个月，{len(want) - 1} 个）：问了 {len(asked_codes)} 个")
        got = asyncio.run(resolve(real + hq("TA0", 282889, 632959)))          # 连续合约还在 2701 上（持仓量最大的是 2703）：照它自己走的算
        check(got[0] == "TA2701", f"连续合约跟的是 TA2701：{got}")
        got = asyncio.run(resolve(real))                                      # 没有连续合约的行情：退回持仓量最大的
        check(got[0] == "TA2703", f"认不出来时退回持仓量最大的：{got}")
        got = asyncio.run(resolve(real + hq("TA0", 0, 0)))                    # 连续合约没有持仓（死品种）
        check(got[0] == "TA2703", f"连续合约持仓为 0 时退回持仓量最大的：{got}")
        got = asyncio.run(resolve(""))
        check(got == (None, None), f"什么都没拿到：{got}")
        check(asyncio.run(resolve(real, "TA2703"))[0] is None and asyncio.run(resolve(real, "IF0"))[0] is None, "具体月份、金融期货不解析")
    finally:
        app._hq_client, app._dom_cache, app._mq_cache = saved


def test_variety_total() -> None:
    """电脑版的全品种合计：取哪些月份的日线、怎么加、此刻的持仓怎么加、哪几种情况不给（psychology.analyze 的 tot 那一头）"""
    import app
    from datetime import date, datetime as _dt, timedelta

    class _Clock:
        cur = _dt(2026, 12, 15, 19, 0, 0)

        @staticmethod
        def now():
            return _Clock.cur

    saved_dt = app.datetime
    app.datetime = _Clock
    try:
        got = app._total_months()
        check(len(got) == 17 and got[:3] == ["2608", "2609", "2610"] and got[4] == "2612" and got[-2:] == ["2711", "2712"], f"12 月：当月往前 4 个月到往后 12 个月：{got[0]} … {got[-1]}")
        _Clock.cur = _dt(2027, 1, 5, 9, 0, 0)
        check(app._total_months()[0] == "2609" and app._total_months()[-1] == "2801", f"1 月：往前数到去年的 9 月：{app._total_months()[0]}")
        _Clock.cur = _dt(2027, 4, 20, 9, 0, 0)
        check(app._total_months()[0] == "2612", f"4 月：往前数到去年的 12 月：{app._total_months()[0]}")
    finally:
        app.datetime = saved_dt

    end = date(2026, 12, 15)
    days = [(end - timedelta(days=k)).isoformat() for k in range(74, -1, -1)]          # 75 个日期，升序，最后一个是 12-15
    bar = lambda d, hold=10, volume=1: {"date": d, "close": 1.0, "hold": hold, "volume": volume}
    listed = "2608 2609 2610 2611 2612 2701 2702 2703 2704 2705 2706 2707 2708 2709 2710 2711".split()   # 16 个有数；2712 没上市
    months = {f"LU{mo}": [bar(d) for d in days] for mo in listed}
    months["LU2712"] = []
    months["LU2612"] = [bar(d) for d in days if d < "2026-11-30"] + [bar("2026-11-30", 3015, 29)]     # 停止交易的当月合约：日线停在 11-30
    asked = []
    rushed = []       # 被要求「马上重取一次」的合约

    async def fake_daily(code: str, ref: str, urgent: bool = False):
        asked.append(code)
        if urgent:
            rushed.append(code)
            months[code] = [bar(d) for d in days] if code == "LU2705" else months.get(code)   # 2705 重取就拿到了；别的重取还是老样子
        return months.get(code)

    saved = (app._month_daily, app._month_quotes, app._dom_cache, app._total_cache)
    app._month_daily, app._dom_cache, app._total_cache = fake_daily, {"LU": (0.0, "LU2702")}, {}

    async def sum_of(ref: str):
        app._total_cache = {}
        return await app._sum_months("LU", ref)

    try:
        rows = asyncio.run(sum_of("2026-12-15"))
        # 75 个日期只留最后 70 个：rows[0] 是 10-07。12-15 这一天 15 个合约各 10 手 = 150 手
        check(rows is not None and len(rows) == 70 and rows[-1] == {"date": "2026-12-15", "hold": 150.0, "volume": 15.0}
              and rows[0] == {"date": "2026-10-07", "hold": 160.0, "volume": 16.0},
              f"各月份合约按交易日加：70 个交易日，12-15 这一天 {rows[-1] if rows else None}；没上市的 2712 不碍事")
        check(len(asked) == 17 and asked[0] == "LU2608" and asked[-1] == "LU2712", f"17 个月份合约各取一次：{len(asked)}")
        # 停止交易的 2612：11-29 那天 10 手（16 个合约 160 手），11-30 它最后一根 3,015 手，往后哪一天都没有线（15 个合约 150 手）
        check(rows[53] == {"date": "2026-11-29", "hold": 160.0, "volume": 16.0} and rows[54] == {"date": "2026-11-30", "hold": 3165.0, "volume": 44.0}
              and rows[55] == {"date": "2026-12-01", "hold": 150.0, "volume": 15.0},
              f"哪一天没有线就不加：{rows[53]} / {rows[54]} / {rows[55]}")
        months["LU2707"] = [bar(d) for d in days[-30:]]            # 刚上市 30 天的合约：上市之前的日子不算它
        r2 = asyncio.run(sum_of("2026-12-15"))
        check(r2 is not None and (r2[-45]["hold"], r2[-30]["hold"], r2[-1]["hold"]) == (150.0, 160.0, 150.0),
              f"上市之前的日子不算它，上市那天起加进来（2612 那时还在，11-30 停了）：{(r2[-45]['hold'], r2[-30]['hold'], r2[-1]['hold']) if r2 else None}")
        months["LU2707"] = [bar(d) for d in days]
        months["LU2702"] = [bar(d) for d in days[:-1]]                    # 主力合约自己的日线还没有最新那一根
        check(asyncio.run(sum_of("2026-12-15")) is None, "主力合约的日线还没有最新那一根：不加（别的高几个数字加起来少它一截）")
        months["LU2702"] = [bar(d) for d in days]
        months["LU2703"] = None                                            # 有合约的日线从来没取到过
        check(asyncio.run(sum_of("2026-12-15")) is None, "有合约的日线取不到：不拿缺着的数当合计")
        months["LU2703"] = [bar(d) for d in days]
        short = {code: [bar(d) for d in days[-40:]] for code in months}
        months_backup = dict(months)
        months.clear()
        months.update(short)
        check(asyncio.run(sum_of("2026-12-15")) is None, "加起来不到 61 个交易日：不给")
        months.clear()
        months.update(months_backup)
        check(asyncio.run(sum_of("2026-12-16")) is None, "最后一根不是 ref：不给")

        # 「今天这一根」出来的时候各合约各走各的：还在交易、日线却没有 ref 那一根的合约 → 马上重取一次，还没有就不加（少一个月份加起来就少一截）；
        # 行情日期比 ref 早的（停止交易了）、行情那批里没有的，不算它
        prev = days[-2]
        alive = {"LU2702": (50000, 51747.0, "2026-12-15"), "LU2705": (300, 31064.0, "2026-12-15"), "LU2706": (1, 7.0, "2026-12-15")}

        async def sum_with(quotes):
            app._total_cache = {}
            return await app._sum_months("LU", "2026-12-15", prev, quotes)

        months["LU2705"] = [bar(x) for x in days[:-1]]            # 2705 还在交易，缓存里的日线还没有 12-15 这一根
        rushed.clear()
        check(asyncio.run(sum_with(alive)) is not None and rushed == ["LU2705"], f"还在交易、日线没有今天这一根：马上重取一次，这回拿到了：{rushed}")
        months["LU2705"] = [bar(x) for x in days]
        months["LU2706"] = [bar(x) for x in days[:-1]]            # 2706 重取了还是没有
        rushed.clear()
        r = asyncio.run(sum_with(alive))
        check(r is not None and rushed == ["LU2706"] and r[-1] == {"date": "2026-12-15", "hold": 150.0, "volume": 14.0},
              f"重取了还没有、可它只有 7 手（不到全品种的 1%）：当它今天没成交——持仓沿用上一根、成交算 0，合计照做：{r[-1] if r else None}")
        months["LU2706"] = [bar(x) for x in days[:-4]]            # 连着三天没有线、还在交易：三天都沿用（合计的曲线上不留小坑）
        r = asyncio.run(sum_with(alive))
        check(r is not None and [x["hold"] for x in r[-3:]] == [150.0] * 3 and [x["volume"] for x in r[-3:]] == [14.0] * 3,
              f"还在交易的合约连着几天没成交：这几天持仓都沿用上一根的：{[x['hold'] for x in r[-3:]] if r else None}")
        months["LU2706"] = [bar(x) for x in days[:-1]]
        base = 51747.0 + 31064.0                                   # 别的还在交易的合约的持仓
        check(asyncio.run(sum_with(dict(alive, LU2706=(1, base * 0.0111, "2026-12-15")))) is None, "缺着的合约占全品种持仓 1% 以上：照旧不给（少它一截不能当没有）")
        check(asyncio.run(sum_with(dict(alive, LU2706=(1, base * 0.009, "2026-12-15")))) is not None, "差一点不到 1%：不作废")
        months["LU2705"] = [bar(x) for x in days[:-1]]            # 两个都缺：每个都催一遍——以前碰到第一个缺的就回头，排在它后面的合约永远轮不到重取
        rushed.clear()
        r = asyncio.run(sum_with(alive))
        check(r is not None and rushed == ["LU2705", "LU2706"] and r[-1]["volume"] == 14.0,
              f"缺着的合约每个都催一遍（2705 催到了；2706 没有、可它只有 7 手：沿用上一根）：{rushed} / {r[-1] if r else None}")
        months["LU2705"] = [bar(x) for x in days]
        months["LU2706"] = [bar(x) for x in days[:-1]]
        check(asyncio.run(sum_with(dict(alive, LU2706=(1, 5.0, "2026-12-10")))) is not None, "它的行情是几天前的（停止交易了）：不算它")
        thin = dict(alive)
        thin.pop("LU2706")
        r = asyncio.run(sum_with(thin))
        check(r is not None and r[-1]["hold"] == 140.0, f"行情那批里没有它：没法判、不算它缺；它也不再交易，最后一天 140 手：{r[-1] if r else None}")
        months["LU2706"] = [bar(x) for x in days]

        async def fake_quotes(pfx: str):
            return {"LU0": (50000, 51747.0, "2026-12-15"), "LU2612": (29, 3015.0, "2026-11-30"),
                    "LU2701": (4000, 4496.0, "2026-12-15"), "LU2702": (50000, 51747.0, "2026-12-15")}

        app._month_quotes = fake_quotes
        daily = [bar(d) for d in days[-80:]]
        got = asyncio.run(app._variety_total("LU0", daily))
        check(got is not None and (got["position"], got["volume"]) == (4496.0 + 51747.0, 54000.0) and len(got["rows"]) == 70
              and got["next_share"] == 4496.0 / 51747.0 and got["next_code"] == "LU2701",
              f"此刻的合计：各月份合约的持仓加起来（{got['position'] if got else None}），连续合约自己不算、停止交易的 2612 不算；第二大月份 {got['next_code'] if got else None} 是主力的 {got['next_share'] if got else None}")
        n0 = len(asked)
        check(asyncio.run(app._variety_total("LU0", daily))["rows"] == got["rows"] and len(asked) == n0, "日线没出新的一根：合计不重做")

        async def stale_quotes(pfx: str):
            return {"LU2701": (1, 5.0, "2026-12-10")}

        app._month_quotes = stale_quotes
        got2 = asyncio.run(app._variety_total("LU0", daily))
        check(got2 is not None and got2["position"] is None and got2["volume"] is None, "有行情的合约都是几天前的：此刻的合计不给")

        async def no_quotes(pfx: str):
            return {}

        app._month_quotes = no_quotes
        app._total_cache = {}
        check(asyncio.run(app._variety_total("LU0", daily)) is None, "没有各月份合约的行情：不做新的合计（最后一根加全了没有没处对）")
        got3 = asyncio.run(app._variety_total("LU0", [bar(d) for d in days[-80:-1]] + [bar("2026-12-16")]))
        check(got3 is None and asyncio.run(app._variety_total("IF0", daily)) is None and asyncio.run(app._variety_total("LU2702", daily)) is None,
              "合计比连续合约的日线旧、金融期货、具体月份：都不给")

        # _month_daily 本尊：没上市的月份合约 akshare 抛 ValueError（空表上起列名）→ 记成空表、半小时内不再问；断网那一类才是「取不到」
        real_daily, real_get_daily, real_cache = saved[0], app.get_daily, app._daily_cache
        asked2 = []

        async def fake_get_daily(code: str, max_age: float = 60.0, probe: bool = False):
            asked2.append(code)
            if code == "LU2712":
                raise ValueError("Length mismatch: Expected axis has 0 elements, new values have 8 elements")
            if code == "LU2703":
                raise OSError("断网")
            return [bar(d) for d in days[:-5]]

        async def dead_network(code: str, max_age: float = 60.0, probe: bool = False):
            asked2.append(code)
            raise OSError("断网")

        async def never(code: str, max_age: float = 60.0, probe: bool = False):
            raise AssertionError("不该来取")

        app._month_daily, app.get_daily, app._daily_cache = real_daily, fake_get_daily, {}
        try:
            got = asyncio.run(app._month_daily("LU2712", "2026-12-15"))
            again = asyncio.run(app._month_daily("LU2712", "2026-12-15"))
            check(got == [] and again == [] and asked2 == ["LU2712"], f"没上市的月份：空表，不再问：{got} / {asked2}")
            check(asyncio.run(app._month_daily("LU2703", "2026-12-15")) is None, "取不到、以前也没有过：None（合计就不加）")
            rows2 = asyncio.run(app._month_daily("LU2702", "2026-12-15"))
            check(rows2 == [bar(d) for d in days[:-5]] and asked2[-1] == "LU2702", "取到了（日线到 12-10，比 ref 旧）")
            # 时间戳写两小时前，别写 0：事件循环的钟是开机以来的秒数，刚开机半小时内 0 也算「刚取的」（2026-12-16 开机 12 分钟后跑，这条假失败）
            app._daily_cache["LU2702"] = (time.monotonic() - 7200.0, rows2, 1800.0)                                     # 很久以前取的（真的 get_daily 会这样记）：要重取
            asked2.clear()
            app.get_daily = dead_network
            check(asyncio.run(app._month_daily("LU2702", "2026-12-15")) == rows2 and asked2 == ["LU2702"], "过期了要重取、这回断网：给上次取到的")
            app.get_daily = never
            old_rows = [bar(d) for d in days if d <= "2026-11-16"]
            app._daily_cache["LU2611"] = (time.monotonic() - 7200.0, old_rows, 1800.0)                                  # 铝 2611：日线停在 11-16，早就不交易了
            check(asyncio.run(app._month_daily("LU2611", "2026-12-15")) == old_rows, "停了交易的合约：不再重取")
        finally:
            app.get_daily, app._daily_cache = real_get_daily, real_cache
    finally:
        app._month_daily, app._month_quotes, app._dom_cache, app._total_cache = saved


def test_intraday_oi_pair() -> None:
    """日内的持仓变化按「主力 + 次主力」两个合约算：换月里主力每分钟少 300、次主力每分钟多 400，只看主力是「减仓上行」，
    两个一起是「增仓上行」。和 android/test_engine.js 的同一组数字"""
    from datetime import date, timedelta

    end = date(2026, 12, 14)
    rows = [bar(f"2026-12-15 09:{1 + i:02d}:00", 100.0, 100.2, 99.9, 100.0 if i < 25 else 101.5, 10, 194000.0 - 300.0 * i) for i in range(40)]
    flat = [{"date": (end - timedelta(days=69 - i)).isoformat(), "open": 100.0, "high": 100.2, "low": 99.9, "close": 100.0,
             "volume": 10, "hold": 194000.0, "settle": 100.0} for i in range(70)]

    def second(a: int, b: int, pos) -> list:
        return [{"datetime": rows[a + k]["datetime"], "position": float(pos(a + k))} for k in range(b - a)]

    q = {"date": "2026-12-15", "time": "09:40:00", "last": 101.5, "open": 100.0, "high": 101.5, "low": 99.9,
         "prev_settle": 100.0, "position": 182300.0, "volume": 400.0, "change_pct": 1.5}
    tot = {"next_code": "RB2705", "next_share": 0.4}       # 没给 rows：合计用不上，只拿它说次主力是谁

    def of(s: dict) -> tuple:
        i = s["intraday"]
        return (i["pos_chg15"], i["pos_chg30"], i["state"], s["intra_pair"], s["second_code"])

    solo = psy.analyze("RB0", "螺纹", q, flat, rows, tot=tot)
    check(of(solo) == (-4500, -9000, "减仓上行", False, None), f"只看主力：15 分钟少 4,500：{of(solo)}")
    up = second(0, 40, lambda i: 50000 + 400 * i)
    pair = psy.analyze("RB0", "螺纹", q, flat, rows, tot=tot, minute2=up)
    check(of(pair) == (1500, 3000, "增仓上行", True, "RB2705"), f"次主力每分钟多 400：两个一起 15 分钟多 1,500——换月里的样子：{of(pair)}")
    gap = psy.analyze("RB0", "螺纹", q, flat, rows, minute2=up[:10] + up[39:])
    check(of(gap) == (7500, 3000, "增仓上行", True, None), f"中间缺线：沿用上一根：{of(gap)}")
    late = psy.analyze("RB0", "螺纹", q, flat, rows, minute2=second(20, 40, lambda i: 50000 + 400 * i))
    check(of(late) == (1500, -1400, "增仓上行", True, None), f"一开头缺线：拿第一根往前补：{of(late)}")
    none = psy.analyze("RB0", "螺纹", q, flat, rows, minute2=[])
    still = psy.analyze("RB0", "螺纹", q, flat, rows, tot=tot, minute2=second(0, 40, lambda i: 12345))
    check(of(none) == (-4500, -9000, "减仓上行", False, None) and of(still) == (-4500, -9000, "减仓上行", True, "RB2705"),
          f"没给线；次主力持仓没变：{of(none)} / {of(still)}")
    text = psy.to_context_text
    check("- 日内的持仓变化是主力和次主力 RB2705 两个合约加起来的（它的持仓已有主力的 40%）：两者之间的移仓抵掉了，别的月份合约没算" in text(pair),
          "给教练的快照文字：两个合约一起算的说法")
    check("- 日内的持仓变化是主力合约自己的：主力之外最大的月份合约持仓已有它的 40%，它的增减仓里带着移仓" in text(solo), "没给次主力的线：还是老说法")
    check("日内的持仓变化是主力合约自己的" not in text(psy.analyze("RB0", "螺纹", q, flat, rows, tot={"next_code": "RB2705", "next_share": 0.3}, minute2=up)),
          "一起算了就不再说「主力合约自己的」")


def test_daily_bar_flicker() -> None:
    """日线「今天这一根」出来的时候来回摇摆（2026-12-16 收盘后每分钟看一次：甲醇 16:06 第一次出现，到 16:56 在有没有之间翻了 20 多次）：
    见过的一根不再丢（_merge_daily）；还在交易的合约都有今天这一根，合计才算加全（_lacks_ref）"""
    import app

    d = lambda date, close, hold: {"date": date, "close": close, "hold": hold}
    full = [d("2026-12-11", 2990, 960000), d("2026-12-14", 2988, 953000), d("2026-12-15", 3003, 953776), d("2026-12-16", 3056, 1038776)]
    old, back = full[:3], full[:2]            # 上一次见到了 12-15；这一次节点又只给到 12-14
    check(app._merge_daily(back, old) == old, "新的比旧的短：把见过、这次没有的那一根接回来")
    check(app._merge_daily(full, old) == full and app._merge_daily(old, old) == old, "新的更长、一样长：原样")
    check(app._merge_daily(full[:1], full) == full, "上次比这次多三根：都接回来")
    check(app._merge_daily(full, None) == full and app._merge_daily(None, old) is None and app._merge_daily([], old) == [], "没有旧的、新的没有")

    ref, prev = "2026-12-16", "2026-12-15"
    rows = lambda *dates: [d(x, 1, 10) for x in dates]
    quotes = {"LU2701": (4000, 4496.0, "2026-12-16"), "LU2612": (29, 3015.0, "2026-11-30"), "LU2704": (1, 3.0, "2026-12-16 21:05:00")}
    got = [app._lacks_ref(x, ref, prev, quotes, c) for c, x in (
        ("LU2701", rows("2026-12-15", "2026-12-16")),      # 齐了
        ("LU2612", rows("2026-12-11", "2026-12-14")),      # 停了好几天了：前一天没有线
        ("LU2702", None),                                  # 没上市
        ("LU2703", []),                                    # 刚上市、一根都还没有
        ("LU2705", rows("2026-12-11", "2026-12-15")),      # 行情那批里没有它：没法判
    )]
    check(got == [False] * 5, f"有了的、早就停了的、没上市的、刚上市的、没法判的：都不算：{got}")
    lag = rows("2026-12-11", "2026-12-15")
    check(app._lacks_ref(lag, ref, prev, quotes, "LU2701"), "还在交易、日线没有今天这一根：算它")
    check(not app._lacks_ref(lag, ref, prev, dict(quotes, LU2701=(1, 5.0, "2026-12-15")), "LU2701"), "行情日期比 ref 早：停止交易了，不算它")
    check(app._lacks_ref(lag, ref, prev, dict(quotes, LU2701=(1, 5.0, "2026-12-17 01:00:00")), "LU2701"), "跨零点的凌晨：行情日期照样不比 ref 早")
    check(not app._lacks_ref(lag, ref, prev, {}, "LU2701") and not app._lacks_ref(lag, "2026-12-16", "", quotes, "LU2701"), "行情那批是空的、没给前一天：不下结论")


def test_refetch_really_fetches() -> None:
    """「马上重取一次」要真的发请求：只把网络层换掉（app.call_ak），get_daily 走真缓存。
    2026-12-21 才发现：收盘后存进去的保鲜期是 30 分钟，以前拿 max_age=60 去调 get_daily——它认的是存进去的那个——一个请求都没发，
    拿回来的还是旧的那一份；各月份合约只能等自己的保鲜期到了才更新，这半小时里全品种合计做不成、读数掉回主连的口径。
    以前的单测把 get_daily 整个换成假函数，没过真缓存层，没看出来"""
    import app
    import pandas as pd

    df = lambda *ds: pd.DataFrame([{"date": d, "open": 1.0, "high": 1.0, "low": 1.0, "close": 1.0, "hold": 10.0, "volume": 5.0} for d in ds])
    serving, calls = {"today": False}, []

    async def fake_call_ak(fn, **kw):
        calls.append(kw.get("symbol"))
        return df("2026-12-15", "2026-12-18", *(["2026-12-21"] if serving["today"] else []))

    saved = (app.call_ak, dict(app._daily_cache), dict(app._urgent_at))
    app.call_ak, app._daily_cache, app._urgent_at = fake_call_ak, {}, {}
    ref, prev, code = "2026-12-21", "2026-12-18", "MA2705"
    alive = {code: (300, 31064.0, "2026-12-21")}

    async def run():
        await app.get_daily(code, max_age=1800.0)                 # 收盘后取过一次：那时今天这一根还没出
        now = asyncio.get_event_loop().time()
        app._daily_cache[code] = (now - 120.0, app._daily_cache[code][1], app._daily_cache[code][2])
        serving["today"] = True                                     # 新浪这边今天这一根出来了
        n0 = len(calls)
        plain = await app._month_daily(code, ref)
        check(plain[-1]["date"] == "2026-12-18" and len(calls) == n0, "平时取：保鲜期内不重取，还是旧的那份")
        check(app._lacks_ref(plain, ref, prev, alive, code), "它还缺着今天这一根")
        rushed = await app._month_daily(code, ref, True)
        check(rushed[-1]["date"] == "2026-12-21" and len(calls) == n0 + 1, f"紧急重取：真发出去 1 个请求，拿到今天这一根（发出去 {len(calls) - n0} 个）")
        again = await app._month_daily(code, ref, True)
        check(again[-1]["date"] == "2026-12-21" and len(calls) == n0 + 1, "一分钟内再催：不重复发")
        check(not app._lacks_ref(again, ref, prev, alive, code), "不缺了")
        # 新浪那一头又把它收回去（各节点不同步）：缓存里见过的一根不丢，不用再催
        serving["today"] = False
        app._urgent_at.clear()
        n1 = len(calls)
        kept = await app._month_daily(code, ref, True)
        check(kept[-1]["date"] == "2026-12-21" and len(calls) == n1 + 1, "新浪没给了、重取之后：见过的一根还在（_merge_daily）")
        # 缓存里那一根还没出、新浪也还没给：催了发出去请求，拿回来的还没有
        app._daily_cache[code] = (now - 120.0, [r for r in plain], 1800.0)
        app._urgent_at.clear()
        n2 = len(calls)
        still = await app._month_daily(code, ref, True)
        check(still[-1]["date"] == "2026-12-18" and len(calls) == n2 + 1 and app._lacks_ref(still, ref, prev, alive, code),
              "新浪还没给：催了发出去 1 个请求，拿回来的还没有今天这一根——合计照旧不做")

    try:
        asyncio.run(run())
    finally:
        app.call_ak, app._daily_cache, app._urgent_at = saved


def test_hold_today_bar() -> None:
    """收盘后「今天这一根」出来了、各月份合约的日线还没到齐：当它还没出来（_hold_today_bar）——日线只取到上一版合计的最后一根，
    合计用那一版，行情照成今天这一根接在后面（和盘中一个算法）。不这么做的话读数掉回主连的口径（持仓分位、5 日持仓、资金状态全变），
    等各月份合约到齐了再跳回来"""
    import app
    from datetime import date, timedelta

    end = date(2026, 12, 21)
    days, cur = [], end                                                  # 往回数 130 个交易日（跳过周六周日），升序，最后一个是 12-21
    while len(days) < 130:
        if cur.weekday() < 5:
            days.append(cur.isoformat())
        cur -= timedelta(days=1)
    days.reverse()
    bar = lambda d, hold: {"date": d, "open": 100.0, "high": 101.0, "low": 99.0, "close": 100.0, "hold": hold, "volume": 5.0, "settle": 99.5}
    daily = [bar(d, 1000 - 5 * i) for i, d in enumerate(days)]                             # 主连的持仓在减
    own = [bar(d, 700 - i) for i, d in enumerate(days)]
    prev_rows = [{"date": d, "hold": 20000 + 40 * i, "volume": 150.0} for i, d in enumerate(days[:-1])]   # 全品种的持仓在增
    close_quote = {"date": "2026-12-21", "time": "15:00:00", "last": 100.0, "prev_settle": 99.5, "position": 25200.0, "volume": 0.0}
    night_quote = dict(close_quote, time="21:30:00")                                       # 夜盘开下来了：行情的交易日是 12-22

    async def never(pfx, ref, prev=None, quotes=None):
        raise AssertionError("上一版合计还在保鲜期内，不该重做")

    async def rebuild(pfx, ref, prev=None, quotes=None):
        asked.append(ref)
        return prev_rows

    async def fake_quotes(pfx: str):
        return {"LU2702": (5000, 25200.0, "2026-12-21")}

    asked = []
    saved = (app._total_cache, app._sum_months, app._month_quotes)
    app._sum_months, app._month_quotes = never, fake_quotes
    try:
        app._total_cache = {}
        check(asyncio.run(app._hold_today_bar("LU0", close_quote, daily, own)) == (daily, own, None), "刚启动、没有上一版合计：原样")
        app._total_cache = {"LU": ("2026-12-18", time.monotonic() - 10.0, prev_rows)}
        check(asyncio.run(app._hold_today_bar("LU0", night_quote, daily, own)) == (daily, own, None), "行情已经是别的交易日了（夜盘开下来了）：不管")
        check(asyncio.run(app._hold_today_bar("LU0", close_quote, daily[:-1], own)) == (daily[:-1], own, None), "日线没有比上一版合计更新的一根：不是这个毛病")
        cut, own_cut, tot = asyncio.run(app._hold_today_bar("LU0", close_quote, daily, own))
        check(cut == daily[:-1] and own_cut == own[:-1] and tot["rows"] == prev_rows and (tot["position"], tot["volume"]) == (25200.0, 5000.0),
              f"日线、主力合约自己的日线都只取到上一版合计的最后一根（{cut[-1]['date']}），合计用那一版，此刻的持仓照今天的行情加：{tot['position'] if tot else None}")
        app._sum_months = rebuild
        app._total_cache = {"LU": ("2026-12-18", time.monotonic() - 7200.0, prev_rows)}
        cut2, _, tot2 = asyncio.run(app._hold_today_bar("LU0", close_quote, daily, own))
        check(cut2 == daily[:-1] and tot2["rows"] == prev_rows and asked == ["2026-12-18"], f"上一版合计过了保鲜期：按它那一根重做一遍（不是按今天的）：{asked}")
        new = psy.analyze("LU0", "低硫燃料油", close_quote, cut, [], own_daily=own_cut, tot=tot)
        old = psy.analyze("LU0", "低硫燃料油", close_quote, daily, [])                         # 以前的做法：合计做不成 → 按主连算
        pre = psy.analyze("LU0", "低硫燃料油", dict(close_quote, time="14:59:00"), daily[:-1], [], own_daily=own[:-1], tot=tot)
        check(new["capital"]["total"] and not old["capital"]["total"], "新做法还按全品种合计算；以前掉回主连的持仓")
        check("增仓" in new["capital"]["state5"] and "减仓" in old["capital"]["state5"],
              f"同一根收盘：新做法 {new['capital']['state5']}（全品种在增仓），以前 {old['capital']['state5']}（只有一个合约的持仓在减）")
        check(new["capital"] == pre["capital"] and new["regime"] == pre["regime"] and new["trend"] == pre["trend"],
              "和收盘前最后一刻（今天这一根还没出来）的读数一模一样：收盘后不跳")
    finally:
        app._total_cache, app._sum_months, app._month_quotes = saved


def test_signal_sync_with_phone() -> None:
    """电脑版的方向研判和手机版（engine.signalFromSnapshot）是同一套票：资金、阶段、外盘、陷阱。
    2026-12-18 凌晨拿 16 个品种逐项对账，数据层、引擎两边一致，差的就两样：
      · 席位那一票——手机版没这个数据源从来不投；电脑版投着，16 个品种里 4 个方向被它翻转。回测没有可测的预测力，拿掉了；
      · 外盘那一票——电脑版读 snap["intl_anchor"]，可没有谁往快照上挂，从来没投过。现在 psych_snapshot 挂了。
    顺带：名称用行情里的品种名（和手机版一个样），不再等目录接口；长期证据里的「5日持仓」读的字段从来没有过，删了"""
    import app

    base = {"name": "豆粕", "capital": {"state5": "减仓下行"}, "regime": {"key": "区间震荡", "label": "区间震荡（方向不明）"},
            "trend": {"pct60": 50, "chg20": 0}, "parties": {"retail": {"trap_risk": 30}}, "fundamentals": {}, "seats": {}}
    a = app._signal_from_snapshot("M0", base, None)
    seats = {"net_chg": -12847, "bias": "空头席位增仓占优", "long_total": 1.0, "short_total": 2.0}
    b = app._signal_from_snapshot("M0", dict(base, seats=seats), None)
    check(a == b and b["direction"] == "watch" and b["confidence"] == 0, f"席位净变化再大也不投票（2026-12-18 对账那天的豆粕：手机版观望 0、电脑版做空 76）：{b['direction']}{b['confidence']} {b['evidence']}")
    c = app._signal_from_snapshot("M0", dict(base, trend={"pct60": 50, "chg20": 0, "oi_chg5d": 12.5}), None)
    check(c["timeframes"]["long"]["evidence"] == "供需数据不足", "长期证据里不再有读不到的「5日持仓」")
    f = app._signal_from_snapshot("M0", dict(base, fundamentals={"inv_chg2w_pct": 44.7, "basis": -346, "basis_pct": -10.8}), None)
    check(f["timeframes"]["long"]["evidence"] == "仓单两周+44.7%；基差-346（-10.8%）", f"仓单、基差只留文字（手机版没这个数据，写「供需数据不足」）：{f['timeframes']['long']['evidence']}")
    g = app._signal_from_snapshot("AU0", dict(base, intl_anchor=[{"name": "美元指数", "chg_pct": -0.39}, {"name": "COMEX 黄金", "chg_pct": 1.63}]), None)
    check("COMEX 黄金 +1.63%" in g["evidence"], f"快照上挂了外盘锚，黄金就投外盘这一票：{g['evidence']}")

    # psych_snapshot 的接线：只把取数的函数换成假的
    from datetime import date, timedelta
    end = date(2026, 12, 18)
    days, cur = [], end
    while len(days) < 130:
        if cur.weekday() < 5:
            days.append(cur.isoformat())
        cur -= timedelta(days=1)
    days.reverse()
    daily = [{"date": d, "open": 100.0, "high": 101.0, "low": 99.0, "close": 100.0, "hold": 1000.0 + 10 * i, "volume": 100.0, "settle": 100.0} for i, d in enumerate(days)]
    quote = {"symbol": "AU0", "name": "黄金", "last": 796.5, "position": 170562.0, "volume": 120000.0, "date": "2026-12-18", "time": "02:30:00", "prev_settle": 790.0}
    intl_calls = []

    async def fake_quote(s):
        return dict(quote, name="螺纹钢") if s == "RB0" else dict(quote)

    async def fake_daily(code, max_age=60.0, probe=False, force=False):
        return daily

    async def fake_minute(code, period="1"):
        return []

    async def fake_fund(s):
        return {}

    async def fake_dom(s):
        return None

    async def fake_total(s, d):
        return None

    async def fake_seats(s):
        return dict(seats)

    async def fake_intl(force=False):
        intl_calls.append(1)
        return [{"name": "COMEX 黄金", "chg_pct": 1.63}]

    async def no_directory(**kw):
        raise AssertionError("算快照不该再等目录接口")

    names = ("fetch_quote", "get_daily", "get_minute", "_variety_fundamentals", "_dominant_contract", "_variety_total", "_seat_data", "fetch_intl", "get_directory")
    saved = {n: getattr(app, n) for n in names}
    cache = dict(app._psych_cache)
    for n, fn in (("fetch_quote", fake_quote), ("get_daily", fake_daily), ("get_minute", fake_minute), ("_variety_fundamentals", fake_fund),
                  ("_dominant_contract", fake_dom), ("_variety_total", fake_total), ("_seat_data", fake_seats), ("fetch_intl", fake_intl), ("get_directory", no_directory)):
        setattr(app, n, fn)
    app._total_cache = {}
    try:
        for sym in ("AU0", "RB0"):
            app._psych_cache.pop(sym, None)
        snap = asyncio.run(app.psych_snapshot("AU0", force=True))
        sig = app._signal_from_snapshot("AU0", snap, None)
        check(snap["name"] == "黄金" and snap["intl_anchor"] == [{"name": "COMEX 黄金", "chg_pct": 1.63}] and len(intl_calls) == 1,
              f"黄金：名称用行情里的品种名，快照上挂了外盘锚：{snap['name']} / {snap.get('intl_anchor')}")
        check("COMEX 黄金 +1.63%" in sig["evidence"] and not any("席位" in x for x in sig["evidence"]), f"走完 psych_snapshot 的方向研判：{sig['evidence']}")
        snap2 = asyncio.run(app.psych_snapshot("RB0", force=True))
        check(snap2["name"] == "螺纹钢", f"螺纹钢的快照叫螺纹钢：{snap2['name']}")
        check("intl_anchor" not in snap2 and len(intl_calls) == 1, f"用不上外盘的品种不取外盘（外盘一共取了 {len(intl_calls)} 次）")
    finally:
        for n, fn in saved.items():
            setattr(app, n, fn)
        app._psych_cache.clear()
        app._psych_cache.update(cache)


def test_ipv4_first() -> None:
    """连新浪优先走 IPv4。这台机器上新浪行情的 IPv6 路由时好时坏（2026-12-21 晚实测：只走 IPv6 四次里两次超时，只走 IPv4 每次 0.2 秒；
    开机后头几分钟一份快照算了 45~130 秒，各月份合约的行情拿不到，读数掉回主连的口径）"""
    import socket
    import app

    fams = [a[0] for a in socket.getaddrinfo("localhost", 80, type=socket.SOCK_STREAM)]
    both = socket.AF_INET in fams and socket.AF_INET6 in fams
    check((fams.index(socket.AF_INET) < fams.index(socket.AF_INET6)) if both else True,
          f"IPv4、IPv6 都解析得出来的时候 IPv4 排在前面（localhost：{[f.name for f in fams]}）")
    check(socket.getaddrinfo is app._getaddrinfo_ipv4_first and app._getaddrinfo_ipv4_first("127.0.0.1", 80, type=socket.SOCK_STREAM)[0][4][0] == "127.0.0.1",
          "app 一导入就把系统的 getaddrinfo 换成了 IPv4 优先的那个，只有 IPv4 的地址照常解析")
    pool = app._hq_client()._transport._pool
    check(pool._local_address == "0.0.0.0", "新浪行情的客户端本地地址绑 0.0.0.0（httpx 底下不按解析顺序来，绑它才是真的只走 IPv4）")


def test_replay_oi_by_total() -> None:
    """逐笔回放的「5 日资金状态」里的持仓按全品种合计算（_daily_bars_for(totals=True)，只有合计取得到的那些天）。
    2026-12-21 拿 9 月以来的 106 笔成交数过：35 笔（33%）的 5 日资金状态不一样，全是增减方向反过来的。闸门回测、模拟回测要整段同一个口径，还按主连"""
    import app
    import re
    from datetime import date, timedelta

    end = date(2026, 12, 21)
    days, cur = [], end
    while len(days) < 130:
        if cur.weekday() < 5:
            days.append(cur.isoformat())
        cur -= timedelta(days=1)
    days.reverse()
    bar = lambda d, close, hold: {"date": d, "open": close, "high": close + 5, "low": close - 5, "close": close, "hold": hold, "volume": 100.0}
    daily = [bar(d, 3000.0 + i, 100000.0 - 400.0 * i) for i, d in enumerate(days)]                 # 主连的持仓在减
    tot_rows = [{"date": d, "hold": 500000.0 + 3000.0 * i, "volume": 1.0} for i, d in enumerate(days) if i >= 60]   # 合计只有最近 70 根、在增

    async def fake_daily(code, max_age=60.0, probe=False, force=False):
        return daily

    async def fake_total(sym, rows):
        return {"rows": tot_rows, "position": None, "volume": None, "next_share": None, "next_code": None}

    async def broken(sym, rows):
        raise OSError("断网")

    async def no_history(sym, since, rows):
        return {}

    saved = (app.get_daily, app._variety_total, app._history_total, app._replay_since)
    app.get_daily, app._variety_total = fake_daily, fake_total
    app._history_total, app._replay_since = no_history, (lambda: "")   # 更早那一段的合计另有单测（test_history_total）：这里不碰成交记录、不发请求
    try:
        plain = asyncio.run(app._daily_bars_for("MA0"))
        mixed = asyncio.run(app._daily_bars_for("MA0", totals=True))
        check(plain[-1]["oi"] == 100000.0 - 400.0 * 129 and mixed[-1]["oi"] == 500000.0 + 3000.0 * 129, "默认还是主连的持仓；要合计的就换成合计的")
        check(mixed[60]["oi"] == 500000.0 + 3000.0 * 60 and mixed[59]["oi"] == 100000.0 - 400.0 * 59 and len(mixed) == len(plain)
              and [b["close"] for b in mixed] == [b["close"] for b in plain], "合计取得到的那 70 根换，更早的还是主连的；根数、收盘价不动")
        app._variety_total = broken
        check(asyncio.run(app._daily_bars_for("MA0", totals=True)) == plain, "合计取不到：原样")
        app._variety_total = fake_total
        at = lambda hm: int(datetime.combine(date.fromisoformat(days[-3]), datetime.strptime(hm, "%H:%M").time()).timestamp() * 1000)
        trade = {"ts": at("10:30"), "closed_ts": at("14:00"), "entry": daily[-3]["close"], "exit": daily[-3]["close"] + 3, "direction": "long", "symbol": "MA0"}
        old, _ = app._replay_tag(trade, plain)
        new, _ = app._replay_tag(trade, mixed)
        check("5日减仓" in old and "5日增仓" in new, f"同一笔成交：按主连是减仓、按全品种合计是在增仓——{re.search('5日.+? 当日', old).group(0) if old else ''} 对 {re.search('5日.+? 当日', new).group(0) if new else ''}")
    finally:
        app.get_daily, app._variety_total, app._history_total, app._replay_since = saved


def test_history_total() -> None:
    """逐笔回放的全品种合计从头做（_history_total）：从最早那笔成交往前 40 天（退到月初）起，各月份合约的日线——交割了的也查得到——
    从头加一遍，做一次落到 totals_hist.json；接得上最近 70 根就一直用（不发请求），接不上再重做；有合约的日线从来没取到过就不做、不落盘。
    2026-12-24 拿全部 643 笔成交数过：279 笔（43%）的 5 日资金状态和按合计算的不一样（上一版只盖最近 70 个交易日）。
    开机就在后台先备好（_warmup → _hist_warm_job）：头一回 11 个品种要一分来钟，它在做的时候点复盘，等它、不重复取"""
    import app
    import json
    import tempfile
    from datetime import date, timedelta
    from pathlib import Path

    end = date(2026, 12, 21)
    days, cur = [], end
    while len(days) < 270:
        if cur.weekday() < 5:
            days.append(cur.isoformat())
        cur -= timedelta(days=1)
    days.reverse()                                     # 270 个交易日，2025 年 11 月底 ~ 2026-12-21
    later, cur = [], end
    while len(later) < 81:
        if cur.weekday() < 5:
            later.append(cur.isoformat())
        cur += timedelta(days=1)
    later = later[1:]                                  # 12-21 之后的 80 个交易日
    bar = lambda d, hold=10: {"date": d, "close": 1.0, "high": 1.0, "low": 1.0, "hold": hold, "volume": 1.0}
    daily = [bar(d, 999) for d in days]
    months = app._months_back_to("2026-04", "2712")
    check(months[:3] == ["2504", "2505", "2506"] and months[8:10] == ["2512", "2601"] and months[-3:] == ["2710", "2711", "2712"] and len(months) == 33,
          f"从那个月往前 12 个月到当前范围的最后一个月：{months[0]} … {months[-1]}，{len(months)} 个")
    books, holds = {}, {}
    for j, mo in enumerate(months):
        books[f"LU{mo}"] = days[:150 + 8 * j] if mo <= "2603" else days[60 + 6 * (j - 12):]     # 交割了的线拖到后面某一天停；还活着的越晚上市起点越后
        holds[f"LU{mo}"] = 3 + j
    hole = days[-6]
    books["LU2705"] = [d for d in books["LU2705"] if d != hole]                        # 2705 这一天没有线、可它还在交易
    asked, fail = [], {"code": ""}

    async def fake_daily(code, ref, urgent=False):
        asked.append(code)
        if code == fail["code"]:
            return None
        return [bar(d, holds[code]) for d in books[code]]

    async def fake_quotes(pfx):
        return {"LU0": (1, 1.0, days[-1]), "LU2705": (1, 100.0, days[-1]), "LU2701": (1, 50.0, days[-1])}

    def fake_trades():
        return [{"ts": int(datetime(2026, 6, 1, 10, 0).timestamp() * 1000), "symbol": "LU0"}]

    def strict(d):                                                                      # 只把有线的那一天的加起来
        return float(sum(holds[c] for c in books if d in books[c]))

    saved = (app._month_daily, app._month_quotes, app._total_months, app._load_full_trades, app._TOTALS_HIST_FILE, app.get_daily, app._variety_total,
             app.call_ak, app._ensure_gate_bt, app._compute_trading_desk, app._BT_TOTALS_SINCE, app._MONITOR["watch"])
    tmp = Path(tempfile.mkdtemp()) / "totals_hist.json"
    app._month_daily, app._month_quotes, app._load_full_trades = fake_daily, fake_quotes, fake_trades
    app._total_months, app._TOTALS_HIST_FILE = (lambda: months[-17:]), tmp
    app._totals_hist.clear()
    app._HIST_WARM["task"] = None
    try:
        since = app._replay_since()
        check(since == "2026-04-01", f"最早一笔成交 6 月 1 日：往前 40 天再退到月初 = {since}")
        app._BT_TOTALS_SINCE, app._MONITOR["watch"] = since, {"LU0"}     # 开机那一份连回测的品种一起做：这里回测的品种只有 LU0
        check(asyncio.run(app._history_total("LU0", "", daily)) == {} and asyncio.run(app._history_total("IF0", since, daily)) == {}
              and asyncio.run(app._history_total("LU0", since, daily[:50])) == {} and not asked,
              "没说起从哪天、金融期货、日线不够长：不做，也不发请求")
        got = asyncio.run(app._history_total("LU0", since, daily))
        exp = {d: strict(d) for d in days if d >= since}
        exp[hole] += holds["LU2705"]                    # 2705 这一天没有线、还在交易：沿用上一根的
        check(got == exp and len(got) > 150 and got[days[-1]] == strict(days[-1]),
              f"从 {since} 到最近一根走完的每一天都有（{len(got)} 天）；最后一根 {got.get(days[-1])}（各合约那一根加起来 {strict(days[-1])}）")
        check(got[hole] == strict(hole) + holds["LU2705"], f"2705 在 {hole} 没有线、还在交易：持仓沿用上一根的（{got.get(hole)}）")
        dead = "LU2603"
        last_dead = books[dead][-1]
        check(got[last_dead] == strict(last_dead) and got[days[days.index(last_dead) + 1]] == strict(days[days.index(last_dead) + 1])
              and strict(last_dead) - strict(days[days.index(last_dead) + 1]) == holds[dead],
              f"交割了的合约（{dead}）最后一根以后就不加了：{got.get(last_dead)} → {got.get(days[days.index(last_dead) + 1])}")
        check(asked == [f"LU{mo}" for mo in months], f"33 个月份合约各取一次，从 2504 到 2712：{len(asked)} 个，{asked[:2]} … {asked[-1:]}")
        on_disk = tmp.read_text(encoding="utf-8")
        check(json.loads(on_disk)["LU"]["from"] == since and json.loads(on_disk)["LU"]["hold"][days[-1]] == strict(days[-1]), "落到 totals_hist.json")

        app._totals_hist.clear()                        # 下一次启动：内存里是空的，从文件读
        asked.clear()
        again = asyncio.run(app._history_total("LU0", since, daily))
        check(again == got and not asked, f"文件里有、接得上最近 70 根：直接用，一个请求都不发（发了 {len(asked)} 个）")

        later_bars = daily + [bar(d) for d in later]
        asked.clear()
        stale = asyncio.run(app._history_total("LU0", since, later_bars, build=False))
        check(stale == again and not asked, "接不上了、可这回不现做（回测那种不好让请求干等的地方）：文件里有的那一段照给，不发请求")
        older = asyncio.run(app._history_total("LU0", "2025-01-01", daily, build=False))
        check(older == again and not asked, "要从更早算起、可这回不现做：有的那一段照给，不发请求")

        asked.clear()
        asyncio.run(app._history_total("LU0", since, later_bars))
        check(len(asked) == 33, f"日线往前走了 80 个交易日、接不上了（三个多月没开 App）：重做一遍（发了 {len(asked)} 个请求）")

        app._totals_hist.clear()
        tmp.unlink()
        asked.clear()
        fail["code"] = "LU2510"
        check(asyncio.run(app._history_total("LU0", since, daily)) == {} and not tmp.exists() and len(asked) == 33,
              f"有合约的日线从来没取到过：不做，不落盘（不拿缺着的数当合计）；问了 {len(asked)} 个")
        fail["code"] = ""

        async def fake_get(code, max_age=60.0, probe=False, force=False):
            return daily

        async def fake_total(sym, rows):
            return {"rows": [{"date": d, "hold": 1000.0, "volume": 1.0} for d in days[-70:]], "position": None, "volume": None, "next_share": None, "next_code": None}

        app.get_daily, app._variety_total = fake_get, fake_total
        mixed = asyncio.run(app._daily_bars_for("LU0", totals=True))
        check(mixed[0]["oi"] == 999.0 and mixed[days.index(since)]["oi"] == strict(since) and mixed[-71]["oi"] == strict(days[-71])
              and mixed[-70]["oi"] == 1000.0 and len(mixed) == len(days),
              f"逐笔回放的日线：{since} 之前的还是主连的，{since} 起到最近 70 根之前是更早那一段的合计，最近 70 根是 _variety_total 的："
              f"{mixed[0]['oi']} / {mixed[days.index(since)]['oi']} / {mixed[-71]['oi']} / {mixed[-70]['oi']}")
        note = asyncio.run(app._warm_history(["LU0", "V0", "LU0"]))
        check("2026-04-01 起的成交" in note and "V0 最近 70 个交易日以外的成交按主连算" in note,
              f"给 AI 的那句话：合计从哪天起都有、哪个品种没做成的写出来：{note}")

        # 开机后台那一份：_warmup 一开头就起；它在做的时候点复盘，等它、不重复取；它自己不会等自己
        app._totals_hist.clear()
        tmp.unlink()
        gate, hits = asyncio.Event(), {"n": 0}

        async def counting(code, ref, urgent=False):
            hits["n"] += 1
            if hits["n"] == 1:
                await gate.wait()                 # 第一个合约的日线卡住：后台那一份还在做
            return await fake_daily(code, ref, urgent)

        app._month_daily = counting

        async def boot():
            async def no_ak(*a, **k):
                raise OSError("没网")

            async def no_bt():
                return None

            async def no_desk():
                return {}

            ak_saved = (app.call_ak, app._ensure_gate_bt, app._compute_trading_desk)
            app.call_ak, app._ensure_gate_bt, app._compute_trading_desk = no_ak, no_bt, no_desk
            try:
                await app._warmup()
            finally:
                (app.call_ak, app._ensure_gate_bt, app._compute_trading_desk) = ak_saved
            job = app._HIST_WARM["task"]
            check(isinstance(job, asyncio.Task) and not job.done(), f"开机预热起了一个后台任务（{type(job).__name__}）")
            caller = asyncio.create_task(app._warm_history(["LU0"]))
            await asyncio.sleep(0.05)
            check(hits["n"] == 1 and not caller.done(), f"后台那一份还在做：点复盘的等它，自己不先取（取了 {hits['n']} 次）")
            gate.set()
            note = await asyncio.wait_for(caller, 10)
            check(hits["n"] == 33 and "2026-04-01 起的成交" in note and job.done() and job.exception() is None,
                  f"等它做完：33 个合约各取一次（取了 {hits['n']} 次），没有重复；后台那一份自己没卡住、没出错")
            check(tmp.exists() and json.loads(tmp.read_text(encoding="utf-8"))["LU"]["from"] == since, "后台做完的也落到 totals_hist.json")
            check(app._gate_bt_cache["stats"] == {} and app._sim_bt_cache["key"] != ("LU0",), "备好以后两个回测的缓存作废（它们开机时可能先按手里已有的那一段算过）")

            async def fake_bars(s, totals=False, since=None, build=True):
                calls.append((s, since, build))
                return []

            calls, bars_saved = [], app._daily_bars_for
            app._daily_bars_for = fake_bars
            try:
                check((await app._ensure_gate_bt()) == {} and calls == [("LU0", app._BT_TOTALS_SINCE, False)],
                      "作废以后不带品种的那一次会重算、不现做合计——不是把空的那份当成现成的（只把 key 设成 None 就会这样）")
            finally:
                app._daily_bars_for = bars_saved
            app._HIST_WARM["task"] = None

        asyncio.run(boot())
        app._month_daily = fake_daily
    finally:
        (app._month_daily, app._month_quotes, app._total_months, app._load_full_trades, app._TOTALS_HIST_FILE,
         app.get_daily, app._variety_total, app.call_ak, app._ensure_gate_bt, app._compute_trading_desk,
         app._BT_TOTALS_SINCE, app._MONITOR["watch"]) = saved
        app._totals_hist.clear()
        app._HIST_WARM["task"] = None
        try:
            tmp.unlink()
        except OSError:
            pass


def test_backtest_totals_basis() -> None:
    """闸门回测里用持仓的 G3、模拟回测：持仓按全品种合计，和实盘的信号一个口径（2026-12-25 拿自选 8 个品种数过：同一段日子 43% 的品种·日
    两套读法不一样，模拟回测 188 → 239 笔）。带合计的品种只在「今天和往前 5 天都是合计」的日子上算，跨在两种口径上的不算；
    没有合计的照旧按主连，并且写明谁按哪种"""
    import app
    from datetime import date, timedelta

    days, cur = [], date(2026, 6, 1)
    while len(days) < 100:
        if cur.weekday() < 5:
            days.append(cur.isoformat())
        cur += timedelta(days=1)
    n = len(days)
    up, down = (lambda k: 1000.0 * (1 + 0.01 * k)), (lambda k: 1000.0 * (1 - 0.01 * k))

    def bar(k: int, hold: float) -> dict:
        return {"date": days[k], "high": 110.0, "low": 90.0, "close": 100.0 * (1 - 0.01 * k), "oi": hold}      # 价格一天跌 1%

    def series(start: int = 0) -> list:
        """start 起是合计（持仓一天比一天多）、带 oi_total；之前是主连（持仓一天比一天少）。start=0 整段都是合计"""
        return [dict(bar(k, up(k)), oi_total=True) if k >= start else bar(k, down(k)) for k in range(n)]

    whole, stitched, main_only = series(0), series(70), [bar(k, down(k)) for k in range(n)]
    s_total = app._bt_run({"LU0": whole})
    s_mix = app._bt_run({"LU0": stitched, "RB0": main_only})
    n_i = n - 65                                      # 能触发的那一段：第 60 根到倒数第 6 根
    st = s_total["G3"]
    check(st["n"] == n_i and st["basis_total"] == 1 and st["basis_main"] == 0 and st["years"] == round(n_i / 244, 1) and st["since"] == days[55]
          and st["basis_note"] == f"G3 的持仓按全品种合计（{days[55][:7]} 起，1 个品种）",
          f"整段都是合计：G3 每天都算（{st['n']} 次），年数只数算过的那些天，合计从 {st['since']} 起；{st['basis_note']}")
    check("G3" not in app._bt_run({"LU0": main_only}), "按主连持仓一天比一天少：没有「增仓」，G3 一次都不触发（和以前一样）")
    g3 = s_mix["G3"]
    check(g3["n"] == 20 and g3["since"] == days[70] and g3["basis_total"] == 1 and g3["basis_main"] == 1 and g3["years"] == round(55 / 244, 1),
          f"一半合计一半主连：合计那头只有「今天和往前 5 天都是合计」的 20 天算 G3（算了 {g3['n']} 次，从 {g3['since']} 起，年数 {g3['years']}），"
          f"跨在两种口径上的那 5 天不算；主连那头不触发")
    check(g3["basis_note"] == f"G3 的持仓：1 个品种按全品种合计（{days[70][:7]} 起），1 个没做成合计、按主连", f"写明谁按哪种：{g3['basis_note']}")
    check(s_mix["G1"]["n"] == 2 * s_total["G1"]["n"] and s_mix["G1"]["years"] == round(2 * n / 244, 1),
          "只看价格的规则（G1）：两套持仓一个样，还是全部日线")
    line = app._bt_line("G3", s_mix)
    check("持仓：1 个品种按全品种合计、1 个按主连" in line and "5 日期望" in line, f"拦截弹窗那一行写明口径：{line}")
    check("持仓" not in app._bt_line("G1", s_mix), "只看价格的规则不提持仓")

    # 模拟回测：15 分钟线两天，后一天和往前 5 天都是合计，前一天跨在两种口径上
    sd, cur = [], date(2026, 7, 1)
    while len(sd) < 30:
        if cur.weekday() < 5:
            sd.append(cur.isoformat())
        cur += timedelta(days=1)

    def dbar(k: int, hold: float, marked: bool) -> dict:
        b = {"date": sd[k], "high": 110.0, "low": 90.0, "close": 100.0 * (1 + 0.005 * k), "oi": hold}      # 价格一天涨 0.5%
        return dict(b, oi_total=True) if marked else b

    def dseries(start: int) -> list:
        return [dbar(k, up(k), True) if k >= start else dbar(k, down(k), False) for k in range(30)]

    def minutes(day: int, m: int) -> list:
        return [{"datetime": sd[day] + " 09:00:00", "open": 100.0 + 0.2 * j, "high": 100.05 + 0.2 * j, "low": 99.95 + 0.2 * j,
                 "close": 100.0 + 0.2 * j} for j in range(m)]

    mb0, mb1 = minutes(17, 20), minutes(20, 12)
    r_all = app._sim_bt_run({"LU0": mb0 + mb1}, {"LU0": dseries(0)})
    r_cut = app._sim_bt_run({"LU0": mb0 + mb1}, {"LU0": dseries(15)})
    r0 = app._sim_bt_run({"LU0": mb0}, {"LU0": dseries(0)})
    r1 = app._sim_bt_run({"LU0": mb1}, {"LU0": dseries(15)})
    r_main = app._sim_bt_run({"LU0": mb0 + mb1}, {"LU0": [dbar(k, down(k), False) for k in range(30)]})
    check(r0["n"] > 0 and r1["n"] > 0 and r_all["n"] == r0["n"] + r1["n"] and r_all["basis"] == {"total": ["LU0"], "main": [], "partial": {}}
          and r_all["basis_note"] == "1 个品种的持仓按全品种合计",
          f"整段都是合计：两天都算（{r_all['n']} 笔 = {r0['n']} + {r1['n']}），写明按合计")
    check(r_cut["n"] == r1["n"] and r_cut["basis"]["partial"] == {"LU0": 1} and r_cut["basis_note"] == "LU0 有 1 天没做成合计、没算",
          f"前一天跨在两种口径上：不算（{r_cut['n']} 笔，只有后一天的）；写明有 1 天没算")
    saturday = [{"datetime": "2026-07-04 00:00:00", "open": 100.0 + 0.2 * j, "high": 100.05 + 0.2 * j, "low": 99.95 + 0.2 * j,
                 "close": 100.0 + 0.2 * j} for j in range(12)]
    r_ph = app._sim_bt_run({"LU0": mb0 + saturday}, {"LU0": dseries(0)})
    check(r_ph["n"] == r0["n"] and r_ph["basis"] == {"total": ["LU0"], "main": [], "partial": {}},
          "零点以后的夜盘 K 线（原油到 2:30，周五夜的是周六）：日线里没有这种日子，不算，也不算成「没做成合计」")
    check(r_main == {"n": 0, "basis": {"total": [], "main": ["LU0"], "partial": {}}, "basis_note": "LU0 没做成合计、按主连"},
          "没有合计：照旧按主连（持仓一天比一天少，一笔信号都没有），写明按主连")

    # 逐笔回放的日线：换过合计的那几根带 oi_total，别的不带
    async def fake_hist(sym, since, rows, build=True):
        return {days[k]: 5000.0 + k for k in range(80, 90)}

    async def fake_tot(sym, rows):
        return {"rows": [{"date": days[k], "hold": 7000.0 + k} for k in range(90, 100)]}

    async def fake_get(sym, *a, **k):
        return [{"date": days[k], "high": 1.0, "low": 1.0, "close": 100.0 + k, "hold": 10.0 + k} for k in range(100)]

    saved = (app._history_total, app._variety_total, app.get_daily, app._replay_since)
    app._history_total, app._variety_total, app.get_daily, app._replay_since = fake_hist, fake_tot, fake_get, (lambda: days[0])
    try:
        mixed = asyncio.run(app._daily_bars_for("LU0", totals=True, since=days[0], build=False))
        check([b["date"] for b in mixed if b.get("oi_total")] == days[80:100] and "oi_total" not in mixed[79]
              and (mixed[79]["oi"], mixed[80]["oi"], mixed[90]["oi"], mixed[99]["oi"]) == (89.0, 5080.0, 7090.0, 7099.0),
              f"更早那一段（80 ~ 89）和最近 10 根（90 ~ 99）带 oi_total，再往前的主连不带：{mixed[79]['oi']} / {mixed[80]['oi']} / {mixed[90]['oi']} / {mixed[99]['oi']}")
        plain = asyncio.run(app._daily_bars_for("LU0"))
        check(all("oi_total" not in b for b in plain) and plain[80]["oi"] == 90.0, "不要合计：和以前一样")
    finally:
        (app._history_total, app._variety_total, app.get_daily, app._replay_since) = saved

    # 两个回测的缓存：算出来是空的只记 10 分钟（没取到日线不至于「样本不足」挂一整天），算出来了记一天；作废以后下一次一定重算
    saved_bt = (app._daily_bars_for, app.get_minute, app._MONITOR["watch"], dict(app._gate_bt_cache), dict(app._sim_bt_cache))
    calls = []
    state = {"bars": []}

    async def fake_bars(s, totals=False, since=None, build=True):
        calls.append(("bars", s))
        return state["bars"]

    async def fake_minute(s, period):
        calls.append(("minute", s))
        return state.get("mb", [])

    app._daily_bars_for, app.get_minute, app._MONITOR["watch"] = fake_bars, fake_minute, {"LU0"}
    try:
        app._bust_bt_caches()
        check(asyncio.run(app._ensure_gate_bt()) == {} and len(calls) == 1, "作废以后第一次：重算")
        asyncio.run(app._ensure_gate_bt())
        check(len(calls) == 1, "算出来是空的：10 分钟内还是它，不重算")
        app._gate_bt_cache["ts"] -= 700
        asyncio.run(app._ensure_gate_bt())
        check(len(calls) == 2, "过了 10 分钟：再试一次（不让「样本不足」挂一整天）")
        app._bust_bt_caches()
        state["bars"] = whole
        res = asyncio.run(app._ensure_gate_bt())
        n_calls = len(calls)
        app._gate_bt_cache["ts"] -= 700
        check(asyncio.run(app._ensure_gate_bt()) is res and "G1" in res and len(calls) == n_calls, "算出来了：记一天，过一会儿再点还是它")
        state["bars"] = []
        app._bust_bt_caches()
        asyncio.run(app._ensure_sim_bt(["LU0"]))
        n_calls = len(calls)
        asyncio.run(app._ensure_sim_bt(["LU0"]))
        check(len(calls) == n_calls, "模拟回测空的：10 分钟内不重算")
        app._sim_bt_cache["ts"] -= 700
        asyncio.run(app._ensure_sim_bt(["LU0"]))
        check(len(calls) == n_calls + 2, "模拟回测空的：过了 10 分钟再试（分钟线、日线各取一次）")
        app._bust_bt_caches()
        state["bars"], state["mb"] = dseries(0), mb1 * 10          # 模拟回测要 100 根以上的 15 分钟线才收这个品种
        res = asyncio.run(app._ensure_sim_bt(["LU0"]))
        n_calls = len(calls)
        app._sim_bt_cache["ts"] -= 700
        check(asyncio.run(app._ensure_sim_bt(["LU0"])) is res and res["n"] > 0 and len(calls) == n_calls, "模拟回测算出来了：记一天")
    finally:
        (app._daily_bars_for, app.get_minute, app._MONITOR["watch"]) = saved_bt[:3]
        app._gate_bt_cache.update(saved_bt[3])
        app._sim_bt_cache.update(saved_bt[4])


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
