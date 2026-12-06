"""生意社「现货价格与主力基差」表的整理（纯函数：不联网、不依赖 akshare）。

为什么要有它：电脑版的供需温度计原来取 ak.futures_spot_price(date)。2026-12 初生意社的页面加了「氢氧化锂」这一行，
akshare 1.18.94 认不出这个名字，那个函数对 12 月初起的日期都是重试 5 次、返回空表、不抛异常（更早的日期页面里没有这一行，
仍然能取）——基差从那以后静默消失（供给那一栏只剩库存）。
akshare 里另一个函数 futures_spot_price_previous(date) 走的是另一个页面，实测 2026-11-20 / 12-03 / 12-04 都拿得到全表，
这里整理它返回的表（中文列名）。

口径（拿 2026-11-20 / 12-03 / 12-04 的真实表对过）：
- 页面上的「主力合约基差」= 现货价格 − 主力合约结算价（铜 100303 − 91540 = 8763）；
- 玻璃（元/平方米 ×80）、鸡蛋（元/公斤 ×500）、生猪（元/公斤 ×1000）：页面上的基差是按折成期货单位的现货算的，
  表里的「现货价格」却还是原始单位——这几种把现货价折成期货单位再用；
- 烧碱：期货按折百报价，页面拿现货价 ÷ 0.32（32% 液碱折成 100%）= ×3.125 算基差，三个日期都对得上。
折算对不对不是靠这张表硬编码：折完的「现货 − 主力」必须和页面给的基差对得上（容差 1 个点或基差的 2%），
对不上就当现货价不可靠（spot = None），页面哪天换了算法也不会报出错的价格。

本 App 内部统一用 basis = 主力 − 现货（_variety_fundamentals / psychology._party_industry 原来的口径：负数 = 现货升水），
所以页面的基差和百分比在这里取负。点位跨品种不能比，所以百分比一并给出（basis_pct）；表里还有「180日内主力基差
最高 / 最低」，据此算 basis_pos：今天的基差在自己近半年区间里的位置（0 = 期货升水最深，100 = 现货升水最深）——
「现货升水算不算深」只能拿品种自己和自己的历史比（甲醇升水 11% 是常态，螺纹钢升水 3.5% 已近半年最高）。
"""
import math
import re
from typing import Callable, Optional

# 现货价要折成期货单位的品种：玻璃 元/平方米→元/吨 ×80，鸡蛋 元/公斤→元/500千克 ×500，生猪 元/公斤→元/吨 ×1000，
# 烧碱 32% 液碱→折百 ÷0.32（期货按折百报价）
UNIT_FACTOR = {"FG": 80.0, "JD": 500.0, "LH": 1000.0, "SH": 3.125}
# 表头、交易所分组、无数据：这些不是品种
_SKIP_NAMES = {"", "商品", "价格", "上海期货交易所", "郑州商品交易所", "大连商品交易所", "广州期货交易所", "暂无数据"}
_COLS = ("商品", "现货价格", "主力合约价格", "主力合约基差", "主力合约变动百分比")
# 180 日区间这两列可有可无：缺了只是算不出位置，不影响表里的其他数
_POS_LO, _POS_HI = "180日内主力基差最低", "180日内主力基差最高"


def _num(x) -> Optional[float]:
    if x is None:
        return None
    try:
        v = float(str(x).replace("%", "").replace(",", "").strip())
    except (TypeError, ValueError):
        return None
    return v if math.isfinite(v) else None


def code_of(name, mapper: Callable) -> Optional[str]:
    """商品名 → 品种代码。中文名交给 mapper（app.py 传 akshare 的 chinese_to_english）；「甲醇MA」这种带后缀的只取中文；
    没有中文的（PTA）用原名；认不出的（氢氧化锂）返回 None——只跳过那一行，别让一行毁掉整张表"""
    s = str(name if name is not None else "").strip()
    zh = "".join(re.findall(r"[\u4e00-\u9fa5]", s)) or s
    if zh in _SKIP_NAMES:
        return None
    try:
        code = mapper(zh)
    except Exception:
        code = None
    if not code and zh != zh.upper():     # 没有中文的名字（PTA）不分大小写再试一次
        try:
            code = mapper(zh.upper())
        except Exception:
            code = None
    code = str(code).strip().upper() if code else ""
    return code or None


def normalize_previous(df, mapper: Callable) -> dict:
    """futures_spot_price_previous 的返回 → {品种代码: {spot, dominant, basis, basis_pct, spot_ok}}

    basis = 主力 − 现货（页面基差取负）；basis_pct 是同口径的百分比；spot 是折成期货单位的现货价，
    折不准的（折完和页面基差对不上）或者表里没给基差的，spot 为 None（spot_ok = False）。
    basis_pos = 基差在自己近 180 日区间里的位置 0~100（表里没给区间就是没有这个键）。
    """
    out: dict = {}
    if df is None or any(c not in getattr(df, "columns", []) for c in _COLS):
        return out
    for _, r in df.iterrows():
        code = code_of(r["商品"], mapper)
        if not code:
            continue
        page_basis, page_pct = _num(r["主力合约基差"]), _num(r["主力合约变动百分比"])
        spot_raw, dom = _num(r["现货价格"]), _num(r["主力合约价格"])
        spot, spot_ok = None, False
        if page_basis is not None and spot_raw is not None and dom is not None:
            conv = spot_raw * UNIT_FACTOR.get(code, 1.0)
            # 折算后的「现货 − 主力」要和页面给的基差对得上（容差：1 个点，或基差的 2%）；对不上说明单位还没折对
            spot_ok = abs((conv - dom) - page_basis) <= max(1.0, abs(page_basis) * 0.02)
            if spot_ok:
                spot = conv
        row = {"dominant": dom, "spot": spot, "spot_ok": spot_ok}
        if page_basis is not None:
            row["basis"] = -page_basis
        if page_pct is not None:
            row["basis_pct"] = -page_pct
        lo, hi = _num(r.get(_POS_LO)), _num(r.get(_POS_HI))
        if page_basis is not None and lo is not None and hi is not None and hi > lo:
            # 今天的基差越出 180 日区间（创新高 / 新低）时夹到 0 / 100
            row["basis_pos"] = round(min(1.0, max(0.0, (page_basis - lo) / (hi - lo))) * 100)
        out[code] = row
    return out
