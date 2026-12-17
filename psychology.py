"""心理博弈引擎（纯计算，无 IO、不调 AI）

分析底层逻辑：价格不是随机波动，是四方资金的博弈结果——
  产业（套保盘）/ 主力（机构大资金）/ 投机（短线热钱）/ 散户（情绪盘）
本引擎用最原始的价、量、持仓三要素推断四方立场与意图，
核心产出：行情阶段 → 散户在想什么、会做什么 → 主力会如何利用 → 你该顺应什么。

输入数据（由 app.py 提供）：
  quote   实时行情（last/change_pct/position 持仓量/volume）
  daily   日线 list[{date,open,high,low,close,volume,hold}]
  minute  当日 1 分钟线 list[{datetime,open,high,low,close,volume,position}]
"""

from __future__ import annotations

import re
from datetime import date, timedelta
from typing import Optional


def _f(v) -> Optional[float]:
    try:
        f = float(v)
        return f if f == f else None  # NaN -> None
    except (TypeError, ValueError):
        return None


def _minute_trading_day(dt) -> str:
    """分钟线标签（"2026-12-04 21:01:00"，北京时间、这一分钟的结束时刻）→ 它属于哪个交易日（"2026-12-07"）。
    和 app._trading_day 同口径：晚上 20:00 起归下一个自然日，周五夜盘、周六凌晨归下周一。
    新浪的标签是日历时间：周五 21:00 以后的线标周五、零点以后的线标周六，其实是同一个交易日。
    认不出日期的照旧拿标签的前 10 位当键。"""
    s = str(dt or "")
    m = re.fullmatch(r"(\d{4})-(\d{2})-(\d{2})", s[:10])
    if not m:
        return s[:10]
    try:
        d = date(int(m[1]), int(m[2]), int(m[3]))
    except ValueError:
        return s[:10]
    if s[11:16] >= "20:00":
        d += timedelta(days=1)
    while d.weekday() >= 5:
        d += timedelta(days=1)
    return d.isoformat()


def _minute_session(dt) -> str:
    """分钟线属于交易日的哪一节：夜盘（20:00 起到次日 03:00 之前，跨零点不换）记 N，日盘记 D。没有夜盘的品种全是 D。"""
    s = str(dt or "")
    hm = s[11:16]
    return _minute_trading_day(s) + ("N" if hm >= "20:00" or hm < "03:00" else "D")


def _rows_of_session(rows: list[dict]) -> list[dict]:
    """最后一根分钟线所在的「这一节」的线：夜盘 21:00 起、日盘 09:00 起，跨零点不换。"""
    key = _minute_session(rows[-1].get("datetime"))
    return [r for r in rows if _minute_session(r.get("datetime")) == key]


def _in_opening_hour(t: str) -> bool:
    """钟点在不在「刚开盘的第一个小时」里：日盘 9 点那一个小时、夜盘 21 点那一个小时。这一小时里的高低点是开盘区间，
    不算「打穿前低 / 前高」。以前只按 >= "10:00" 判：夜盘刚开盘那一小时算不进去，跨零点的品种零点以后的高地点又被整段漏掉。"""
    if t >= "21:00":
        return t < "22:00"
    return "03:00" <= t < "10:00"


# ---------------------------------------------------------------- 行情阶段剧本库
# 每个阶段回答四个问题：散户在想什么 / 散户会做什么 / 主力在做什么 /
# 最危险的幻想是什么 / 该顺应什么。这是本应用的世界观核心。

PLAYBOOKS = {
    "高位加速": {
        "label": "高位加速冲顶",
        "desc": "价格处区间高位且短期急涨，情绪最亢奋、故事最性感的阶段",
        "retail_thinking": [
            "「每天看着它涨，不买就像在亏钱」——踏空焦虑压倒风险意识",
            "「这次逻辑不一样，还能再涨 X%」——给追高找基本面上的一万个理由",
            "「回调就是上车机会」——把主力出货制造的回抽当成恩赐",
            "「群里都在晒单，我不买就 out 了」——社交攀比下的羊群接力：别人的浮盈不是你的机会，是你的对手盘",
        ],
        "retail_actions": [
            "FOMO 追多：越涨越买，仓位越加越大（最危险动作）",
            "回调挂多单等「上车」，接的往往是主力兑现的货",
            "空头止损后反手追多，成为最后一棒接力者",
        ],
        "main_force": (
            "高位急涨是主力兑现的最佳窗口：先用急拉吸引跟风盘进场，"
            "再在散户接力的位置分批出货。识别标志：放量滞涨（量放大但价不再创新高）、"
            "减仓上行（涨势靠空头回补而非新多）。若持仓大增且价格停滞后回落，警惕多头踩踏。"
        ),
        "fantasy": "「还能涨」的幻想。此处入场盈亏比全区间最差：上方空间被压缩，下方是整个涨幅的回吐空间。",
        "follow": "持仓者用移动止盈让利润奔跑、不主动加仓；空仓者禁止追高，等情绪退潮、缩量回调后再评估。",
        "trap_risk": 85,
    },
    "高位滞涨": {
        "label": "高位增仓滞涨",
        "desc": "价格高位横住但持仓持续增加——新钱在进场、老钱在对倒，多头正在拥挤",
        "retail_thinking": [
            "「横盘蓄势，马上要突破」——把出货平台解读成启动平台",
            "「持仓增加说明资金看好」——不知道高位增仓同样可能是空头主力进场",
            "「不等了，先买进去等突破」——提前埋伏在主力出货区",
        ],
        "retail_actions": [
            "提前埋伏多单等突破",
            "突破瞬间追多（恰是诱多经典的触发点）",
            "把止损放在平台下沿的显眼位置（扎堆扫损区）",
        ],
        "main_force": (
            "高位横盘+持仓增加是典型的对倒诱多结构：主力用小单推高、大单出货，"
            "维持「随时突破」的错觉。一旦跟风盘仓位饱和，一次增仓下行即可触发多杀多。"
            "真突破的确认是：缩量回踩不破平台+再度放量增仓上行。"
        ),
        "fantasy": "「蓄势待突破」的幻想。高位增仓滞涨里，突破失败的概率远高于成功。",
        "follow": "不提前埋伏；若持多单收紧止损至平台下沿；等方向用持仓量表决后再跟随。",
        "trap_risk": 75,
    },
    "高位回落": {
        "label": "高位回落",
        "desc": "价格从高位拐头向下，趋势可能反转的敏感窗口",
        "retail_thinking": [
            "「只是回调，趋势没坏」——用旧趋势的外推掩盖新信号",
            "「跌下来正好低接，摊低成本」——把出货当洗盘",
            "「跌这么多了，总该反弹吧」——用幅度代替逻辑",
        ],
        "retail_actions": [
            "逢低接多（接的是正在下落的主兑现盘）",
            "多单扛单不认错，等「回本再走」",
            "反弹时以为是反转重仓补多",
        ],
        "main_force": (
            "主力兑现后的回落不需要利空，只需要没有买盘。回抽常被用来确认出货完成度："
            "缩量弱反弹后再破位，是趋势反转的经典节奏。减仓下行=多头撤退，"
            "增仓下行=新空进场——后者下方空间通常更大。"
        ),
        "fantasy": "「回调上车」的幻想。从高位回落的每一次接多，都在为撤退的多头提供流动性。",
        "follow": "多头减仓/离场，不接飞刀；想反手做空也要等反弹衰竭信号，不追第一根大阴线。",
        "trap_risk": 65,
    },
    "趋势上行": {
        "label": "趋势上行中段",
        "desc": "价格站在大势分界上方、均线中枢抬升，资金仍在多头一侧",
        "retail_thinking": [
            "「涨太多了不敢买」——对正常趋势的恐高",
            "「我做空博个回调」——在多头趋势里找逆势的刺激",
            "「等深度回调再买」——趋势市里深度回调往往不来",
        ],
        "retail_actions": [
            "逆势摸顶空单（被趋势碾压）",
            "追在急涨点上、止损放太窄（被正常波动扫掉后行情继续）",
            "反复进出、赚小钱赔大钱， trend 吃不到",
        ],
        "main_force": (
            "趋势中段主力的任务是抬走散户的筹码：用震荡洗盘把不坚定多头洗下车，"
            "用逼空把空头止损盘变成燃料。增仓上行延续性最好；减仓上行则说明趋势进入兑现期。"
        ),
        "fantasy": "「到顶了」的摸顶幻想。趋势的终点无法预知，只能跟随。",
        "follow": "顺势持多或回调企稳后做多，止损放在结构位；不做逆势空单。",
        "trap_risk": 40,
    },
    "区间震荡": {
        "label": "区间震荡",
        "desc": "无趋势、无方向，存量资金在区间内高抛低吸",
        "retail_thinking": [
            "「突破在即，重仓埋伏」——震荡市里最贵的执念",
            "「到上沿了做空/到下沿了做多」——方向赌边界而非等确认",
            "「做三次小单练手感」——频繁交易给手续费打工",
        ],
        "retail_actions": [
            "频繁双向开仓，被来回双打",
            "区间边缘逆势赌反转",
            "突破瞬间追单（震荡市多数突破是假的）",
        ],
        "main_force": (
            "震荡区是主力的洗盘与建仓区：反复上下沿扫损收集筹码。"
            "成交缩量+持仓缓增=建仓期，放量+持仓大增=即将选方向。"
            "真正的突破会伴随持仓激增与量能连续放大，而非一根孤量。"
        ),
        "fantasy": "「马上要选择方向了，我先站队」的幻想。方向没出来之前，站队都是赌。",
        "follow": "降低频率：要么休息，要么只在区间边缘轻仓做回归；突破确认（持仓+量能双验证）后才顺势。",
        "trap_risk": 35,
    },
    "趋势下行": {
        "label": "趋势下行中段",
        "desc": "价格在大势分界下方、均线中枢下移，资金仍在空头一侧",
        "retail_thinking": [
            "「跌这么深了，空单该落袋了」——趋势未完先恐低",
            "「位置这么低，做多安全」——把低价当安全",
            "「跌不动了吧」——用感觉代替持仓量数据",
        ],
        "retail_actions": [
            "逢低抄底多单（逆资金方向）",
            "空单赚一点就跑，错过主跌段",
            "抄底被套后扛单、加仓摊平",
        ],
        "main_force": (
            # 两种持仓方向都要说得通。以前只写「空头主力持续增仓下压」：5 日是减仓下行的那天，
            # 同一页面上「5 日持仓 -17.6%」「空头获利兑现」和这句话对着干（2026-12-12 的 PTA）
            "下行趋势里空头占主动，但要看持仓往哪边走：增仓下行是新空还在进场、逼多头认输，"
            "每一次弱反弹都被用来加空；减仓下行是多头止损出清、空头获利离场，反弹靠回补、没有新多承接。"
            "趋势终结的信号不是「跌多了」，而是：减仓下行转增仓上行、放量长下影、"
            "持仓明显下降+价格不再创新低。"
        ),
        "fantasy": "「跌够了」的抄底幻想。空头趋势里接多，接的是仍在下落的刀。",
        "follow": "顺势持空或反弹衰竭后进空；禁止抄底多单；多单被套者正视止损而非摊平。",
        "trap_risk": 45,
    },
    "低位阴跌": {
        "label": "低位阴跌",
        "desc": "价格低位、缩量缓跌，多头持续离场但恐慌未至",
        "retail_thinking": [
            "「都在历史低位了还能跌哪去」——低位不等于底部",
            "「越跌越买，长期肯定回来」——用股票思维做期货杠杆",
            "「空头也赚够了，该反弹了」——替主力规划利润",
            "「都跌成这样了，国家总不会看着不管吧」——政策底幻想：托底托的是系统风险，不是你的多单",
            "「主力肯定在低位吸筹，我提前埋伏」——阴谋论叙事：你看到的『吸筹』，可能只是空头还没吃饱",
            "「已经亏这么多了，现在割就真亏了」——沉没成本绑架：账户里剩下的钱才是你的钱",
        ],
        "retail_actions": [
            "分批抄底、越套越补（保证金先于行情见底）",
            "空单提前止盈离场",
            "把反弹当反转，重仓打捞",
        ],
        "main_force": (
            "阴跌是消耗战：产业套保盘+空头主力持续压制，多头止损盘分段离场。"
            "阴跌的可怕在于它不给你像样的反弹去减仓。底部确认需要看到：持仓下降（多头认输出清）"
            "后的放量增仓反攻，或深度贴水+产业买保进场。"
        ),
        "fantasy": "「低位=安全」的幻想。低位的下半场，往往才是杠杆散户的坟墓。",
        "follow": "不抄底、不摸顶：空单跟随移动止盈；多仓等出清信号（持仓下降+放量反攻）出现后再谈。",
        "trap_risk": 70,
    },
    "低位恐慌": {
        "label": "低位恐慌加速",
        "desc": "低位放量急跌——多头踩踏、空头狂欢，情绪最绝望的阶段",
        "retail_thinking": [
            "「完了，要归零了」——恐慌盘在最低区交出筹码",
            "「早知道早点割」——割在地板上的冲动最强",
            "「空头这是送钱，满仓干」——追空在最差盈亏比的位置",
        ],
        "retail_actions": [
            "多单割在恐慌最低点（主力接走筹码）",
            "空头追空在踩踏末端（反弹一触即发）",
            "多翻空、空翻多来回被打",
        ],
        "main_force": (
            "恐慌加速段是主力收筹区：踩踏的多头止损单恰是买盘来源。"
            "巨量长下影+随后持仓骤降，是出清完成的标志。空头主力开始获利回补时，"
            "价格弹性极大——减仓上行式反弹随时出现。"
        ),
        "fantasy": "双向幻想：多头幻想「跌无可跌」满仓抄底，空头幻想「趋势永远」追空加仓。两者都是给对手盘送流动性。",
        "follow": "多头不再割在急跌里（等反弹减）、空头不追空（移动止盈锁利）；等巨量出清信号后再定方向。",
        "trap_risk": 85,
    },
    "低位企稳": {
        "label": "低位放量企稳",
        "desc": "低位出现放量反攻或持仓出清后的止跌结构——左侧转向的最早信号",
        "retail_thinking": [
            "「狼来了太多次，这次也是假反弹」——被骗次数多了反而不信真信号",
            "「反弹就是给我减亏/做空的机会」——把转向当反抽",
            "「等回踩确认再买」——合理，但常常等不到深回踩",
        ],
        "retail_actions": [
            "反弹开空（赌新低）",
            "犹豫不决错过启动第一段",
            "过早重仓抄底（左侧信号仍需右侧确认）",
        ],
        "main_force": (
            "主力在恐慌出清后的低位悄悄回补/建多：特征是价格不创新低+持仓先降后升+"
            "回调缩量。确认信号：放量增仓阳线站上前期反弹高点。"
        ),
        "fantasy": "「还会再破一次位」的踏空幻想让人错过右侧确认；但左侧重仓同样是幻想——信号没确认前仓位就该轻。",
        "follow": "小仓试探多单（左侧半仓原则）或等右侧确认（放量增仓突破反弹高点）后顺势加；空头止盈离场。",
        "trap_risk": 40,
    },
}

REGIME_ORDER = list(PLAYBOOKS.keys())


# ---------------------------------------------------------------- 主力动机与收割链
# 博弈的底层是动机：每一方的利润从哪里来、谁在为他买单。
# 主力的利润 = 对手盘的被迫行为（止损、追涨、爆仓）；没有对手盘的错误，就没有主力的利润。

FORCE_MOTIVES = {
    "高位加速": {
        "motive": "兑现利润：急拉不是为了持有，是为了制造足够多的跟风买盘当对手",
        "chain": "急拉引跟风 → 跟风盘接力抬轿 → 高位滞涨分批出货 → 跌破启动位后，跟风盘的止损单变成下跌燃料",
    },
    "高位滞涨": {
        "motive": "维持「随时突破」的幻觉，让散户提前埋伏、接走筹码",
        "chain": "横盘蓄势叙事 → 散户埋伏多单等突破 → 一次增仓下行破位 → 埋伏盘与突破追入盘同时被套，双杀",
    },
    "高位回落": {
        "motive": "兑现已经开始，回抽是为了测试下方还有多少接货盘",
        "chain": "回落 → 散户「跌多了」低接 → 缩量弱反弹（诱多回抽）→ 再破位 → 低接盘层层被套成新的抛压",
    },
    "趋势上行": {
        "motive": "抬走散户筹码：洗盘吓走不坚定者，趋势本身逼空头缴械",
        "chain": "震荡洗盘扫掉多单止损 → 散户下车 → 续涨 → 空头止损与追多盘共同助燃 → 直到跟风盘饱和",
    },
    "区间震荡": {
        "motive": "双向收「保费」：区间边缘收割赌突破的和赌回归的两组止损",
        "chain": "上沿假突破扫掉空单止损 → 回落 → 下沿假跌破扫掉多单止损 → 双向收割，直到持仓和量能决议方向",
    },
    "趋势下行": {
        "motive": "逼多认输：每一次反弹都是加空和出货的位置",
        "chain": "反弹给「企稳」希望 → 散户抄底 → 增仓下压 → 抄底盘止损引发连锁下跌，抄底者互为燃料",
        # 5 日是减仓下行时用这一条：那几天的新低是多头止损盘砸出来的，不是新空增仓压下来的
        "chain_cut": "反弹给「企稳」希望 → 散户抄底 → 空头回补完就停、没有新多接力 → 再破位，抄底盘止损又成了卖压",
    },
    "低位阴跌": {
        "motive": "消耗多头耐心：不给像样的反弹，逼出带血筹码",
        "chain": "阴跌磨人心 → 多头熬不住陆续割肉 → 持仓持续下降（多头出清）→ 筹码换手完成前，任何反弹都乏力",
    },
    "低位恐慌": {
        "motive": "收筹：踩踏盘的止损单正是最廉价的买盘来源",
        "chain": "巨量破位制造绝望 → 恐慌割肉集中释放 → 长下影收回（收筹完成）→ 空头开始回补，价格弹性剧增",
    },
    "低位企稳": {
        "motive": "悄悄回补/建多：制造「还会再破一次位」的错觉，让散户把筹码交在低位",
        "chain": "不再创新低 → 散户等「肯定有二次探底」 → 放量增仓启动 → 等回踩的人等不到，追在半山腰",
    },
}


# ---------------------------------------------------------------- 人性定律（散户行为的根）
# 散户买的不只是头寸，是心理舒适：抄底买「我是聪明人」的感觉，追涨买「不落后于人」的安全感，
# 扛单回避「我错了」的痛苦，割肉在最痛处是为了结束煎熬。以下是不变的定律。

HUMAN_NATURE = {
    "loss_aversion": "损失厌恶：亏 1 块的痛 ≈ 赚 2 块的乐 → 亏损单扛得住、盈利单拿不住",
    "disposition": "处置效应：急于卖盈（兑现「我对了」的快感）、拖延卖亏（回避「我错了」的痛）→ 盈亏比倒挂",
    "anchoring": "锚定效应：锚定成本价（回本就卖）、锚定历史高低点（跌了 60% 就「便宜」）→ 位置感错乱",
    "recency": "近因外推：三根阳线就相信牛市，三根阴线就看到崩盘 → 在情绪极值处做方向",
    "fomo": "踏空焦虑：每天看着涨 = 每天都在亏钱的错觉 → 在最差盈亏比处追入",
    "fair_world": "公平世界幻觉：「跌这么久总该涨了」——把市场当道德主体；市场没有欠任何人一个反弹",
    "confirmation": "确认偏误：持仓后只找支持自己方向的证据，AI 和盘面都成了自我说服的工具",
    "illusion_of_control": "控制幻觉：盈利归因于技术，亏损归因于运气 → 系统性错误从不被修正",
    "sunk_cost": "沉没成本谬误：「已经亏这么多了，现在走就白亏了」→ 用过去的投入绑架未来的决策，是扛单与摊平的共同心理根源",
    "overconfidence": "过度自信：连胜后加大仓位、觉得「这次看准了」→ 单笔风险恰在情绪最高点失控",
    "herding": "羊群效应：哪里放量涨就追哪里、人群的热度成了入场理由 → 买在拥挤度的顶点，成为接力的末棒",
}

# 各行情阶段激活的人性定律（散户画像的心理学标签）
NATURE_TAGS = {
    "高位加速": ["fomo", "recency", "fair_world"],
    "高位滞涨": ["confirmation", "anchoring"],
    "高位回落": ["anchoring", "loss_aversion", "disposition"],
    "趋势上行": ["illusion_of_control", "fair_world"],
    "区间震荡": ["illusion_of_control", "recency"],
    "趋势下行": ["fair_world", "anchoring"],
    "低位阴跌": ["loss_aversion", "disposition"],
    "低位恐慌": ["loss_aversion", "recency"],
    "低位企稳": ["confirmation", "fomo"],
}


# ---------------------------------------------------------------- 基础统计

def _ma(vals: list[float], n: int) -> Optional[float]:
    if len(vals) < n:
        return None
    return sum(vals[-n:]) / n


def trend_stats(daily: list[dict]) -> dict:
    """趋势与位置统计（只用价格与量仓，不涉及任何指标语言）"""
    rows = [r for r in daily[-120:] if _f(r.get("close"))]
    closes = [float(r["close"]) for r in rows]
    out = {
        "last": None,
        "pct60": None, "hi60": None, "lo60": None, "chg5": None, "chg20": None,
        "ma20": None, "ma20_prev": None, "ma20_rising": None,
        "above_ma20": None, "bias": "flat",
    }
    if len(closes) < 25:
        return out
    last = closes[-1]
    out["last"] = last
    win60 = closes[-60:] if len(closes) >= 60 else closes
    hi60, lo60 = max(win60), min(win60)
    out["pct60"] = round(sum(1 for c in win60 if c <= last) / len(win60) * 100, 1)
    out["hi60"], out["lo60"] = round(hi60, 2), round(lo60, 2)
    if len(closes) >= 6 and closes[-6]:
        out["chg5"] = round((last / closes[-6] - 1) * 100, 2)
    if len(closes) >= 21 and closes[-21]:
        out["chg20"] = round((last / closes[-21] - 1) * 100, 2)
    ma20 = _ma(closes, 20)
    ma20_prev = _ma(closes[:-3], 20)
    out["ma20"] = round(ma20, 2) if ma20 else None
    out["ma20_prev"] = round(ma20_prev, 2) if ma20_prev else None
    if ma20 and ma20_prev:
        out["ma20_rising"] = ma20 > ma20_prev
    if ma20:
        out["above_ma20"] = last > ma20
    # 大势偏向：位置+斜率+动量三票表决
    votes = 0
    if out["above_ma20"]:
        votes += 1
    elif out["above_ma20"] is False:
        votes -= 1
    if out["ma20_rising"]:
        votes += 1
    elif out["ma20_rising"] is False:
        votes -= 1
    if (out["chg20"] or 0) > 1:
        votes += 1
    elif (out["chg20"] or 0) < -1:
        votes -= 1
    out["bias"] = "up" if votes >= 2 else ("down" if votes <= -2 else "flat")
    return out


def capital_flow(daily: list[dict], price_chg5: Optional[float] = None, roll_bars: Optional[int] = None,
                 total: bool = False) -> dict:
    """资金博弈（日线级）：价/量/持仓三要素的八状态矩阵 + 中期资金流向。
    这是推断主力行为的核心证据——持仓量变化=真金白银的仓位表态。
    price_chg5：价格按主力合约自己的日线算时由调用方传进来（analyze）；不传就用这里的收盘价算。
    roll_bars：连续合约最近 roll_bars 根走完的日线是现在这个合约的（见 _since_roll；None = 不知道）——持仓只在这一段里比。
    total：daily 里的持仓、成交量已经是全品种所有月份合约加起来的（_tot_series）——没有换月那一跳，不按换月截段"""
    rows = [r for r in daily[-60:] if _f(r.get("close")) and _f(r.get("volume")) is not None]
    out = {
        "state5": None, "price_chg5": None, "oi_chg5": None,
        "oi_trend20": None, "vol_ratio": None, "score": 0, "bias": "中性",
        "factors": [],
    }
    if len(rows) < 21:
        return out
    closes = [float(r["close"]) for r in rows]
    vols = [float(r.get("volume") or 0) for r in rows]
    holds = [float(r["hold"]) for r in rows if _f(r.get("hold")) is not None]

    out["price_chg5"] = price_chg5 if price_chg5 is not None else (
        round((closes[-1] / closes[-6] - 1) * 100, 2) if closes[-6] else None)

    if not holds or sum(holds) == 0 or sum(vols) == 0:
        # 外盘数据源无持仓/成交量：降级为价格动量
        out["factors"].append("（数据源无持仓量，资金判断仅基于价格动量）")
        return out

    # 量能比只看走完的日线（最近 60 根）：照行情起的那一根（live）今天的量还没走完，算进去会把它压低一到两成，
    # 还会把窗口里一根走完的日线挤出去。算在持仓之前——刚换月那几天持仓类统计暂停，量能比照给
    done_vols = [float(r.get("volume") or 0) for r in daily
                 if not r.get("live") and _f(r.get("close")) and _f(r.get("volume")) is not None]
    v5 = sum(done_vols[-5:]) / 5
    v60 = sum(done_vols[-60:]) / 60
    out["vol_ratio"] = round(v5 / v60, 2) if v60 else None

    hold_all = [float(r.get("hold") or 0) for r in rows]
    # 换月保护：主连日线在主力合约切换日持仓会跳变（常 >40%），跨段比较无意义。
    # 从末尾向前找最后一个跳变点，只用其后同合约连续段做持仓统计。全品种合计没有换月这一跳，
    # 只拿它当数据不全的保险（哪个月份合约的日线缺了一段，合计会凭空少一截）
    seg_start = 0
    for i in range(len(hold_all) - 1, 0, -1):
        a, b = hold_all[i], hold_all[i - 1]
        if a > 0 and b > 0 and abs(a / b - 1) > 0.4:
            seg_start = i
            break
    if roll_bars is not None and not total:
        # 知道换月是哪一根（_since_roll）：那一根之前的持仓是老合约的。新浪的连续合约跟着持仓量最大的月份合约走，
        # 换过来那天持仓凭空多一截（2026-12-13 数过 48 个品种 220 个交易日里的 372 次换月：中位 +28%，最小的 +4%）——
        # 上面只认跳过 40% 的，多数换月认不出来，换月后 5 天里「5 日持仓」读的其实是这一跳
        # （12-11 的棉花写 +17.68%，全品种所有月份加起来是 +1.83%；豆粕 +14.62% 对 +1.45%）。
        # 0 也是一个答案（换月那天：主连的日线还没换成新合约），所以这里不能写成 if roll_bars
        seg_start = max(seg_start, sum(1 for r in rows if not r.get("live")) - roll_bars)
    seg = hold_all[seg_start:]
    if len(seg) < 6:
        out["factors"].append(
            "（全品种持仓近日有一次超过 40% 的跳变，像是数据不全，持仓类统计暂停）" if total
            else f"（主力合约近期换月（连续段仅 {len(seg)} 日），持仓类统计暂停）")
        out["state5"] = None
        return out
    # 持仓拥挤度：当前持仓在近 60 日的百分位（高位=拥挤，反转的燃料越充足）
    if seg[-1] > 0:
        out["oi_pct"] = round(sum(1 for h in hold_all if h <= seg[-1]) / len(hold_all) * 100, 1)
    # 5 日持仓：和「5 日涨跌」一样比 5 个交易日之前（6 个点）。以前取最后 5 个点、只比了 4 个交易日——
    # 2026-12-12 休市时对账：纯碱写 -18.13%，按 5 个交易日是 -30.34%；原油写 +50.91%，按 5 个是 +35.1%
    win5 = seg[-6:]
    out["oi_chg5"] = round((win5[-1] - win5[0]) / win5[0] * 100, 2) if win5[0] else None
    if len(seg) >= 21 and seg[-21]:
        out["oi_trend20"] = round((seg[-1] - seg[-21]) / seg[-21] * 100, 2)
    elif seg[0]:
        # 连续段不足 21 日：用段内可比范围
        out["oi_trend20"] = round((seg[-1] - seg[0]) / seg[0] * 100, 2)

    p5, o5 = out["price_chg5"], out["oi_chg5"]
    if p5 is not None and o5 is not None:
        up, adding = p5 > 0.3, o5 > 0.3
        if adding and up:
            out["state5"] = "增仓上行"
            out["factors"].append(f"5日涨 {p5:+.2f}% 且增仓 {o5:+.1f}%：新多资金主动进攻，趋势有真金背书")
        elif adding and not up:
            out["state5"] = "增仓下行"
            out["factors"].append(f"5日跌 {p5:+.2f}% 且增仓 {o5:+.1f}%：新空资金进场施压，勿急接飞刀")
        elif not adding and up:
            out["state5"] = "减仓上行"
            out["factors"].append(f"5日涨 {p5:+.2f}% 但减仓 {o5:+.1f}%：空头回补推涨，主力并未积极做多，涨势质量存疑")
        else:
            out["state5"] = "减仓下行"
            out["factors"].append(f"5日跌 {p5:+.2f}% 且减仓 {o5:+.1f}%：多头止损离场，空头获利兑现，跌势近尾声区")
    if out["oi_trend20"] is not None and abs(out["oi_trend20"]) >= 3:
        out["factors"].append(
            f"20日持仓{'增' if out['oi_trend20'] > 0 else '减'} {abs(out['oi_trend20']):.1f}%："
            f"中期资金{'持续进场（博弈升级）' if out['oi_trend20'] > 0 else '逐步撤离（博弈降温）'}")
    if out["vol_ratio"] is not None:
        if out["vol_ratio"] >= 1.5:
            out["factors"].append(f"量能为60日均量 {out['vol_ratio']} 倍：明显放量，关注度高")
        elif out["vol_ratio"] <= 0.7:
            out["factors"].append(f"量能仅为60日均量 {out['vol_ratio']} 倍：缩量，存量博弈")

    # 资金评分（-100~+100）：方向与持续性的粗刻度
    score = 0.0
    if out["state5"] == "增仓上行":
        score += 40
    elif out["state5"] == "增仓下行":
        score -= 40
    elif out["state5"] == "减仓上行":
        score += 10
    elif out["state5"] == "减仓下行":
        score -= 10
    if out["oi_trend20"] is not None:
        score += max(-20, min(20, out["oi_trend20"] * 2))
    out["score"] = int(max(-100, min(100, round(score))))
    out["bias"] = (
        "多头资金主导" if score >= 40 else "偏多" if score >= 15
        else "空头资金主导" if score <= -40 else "偏空" if score <= -15 else "资金分歧/中性"
    )
    return out


def _quote_day_range(day: str, last: Optional[float], hi: float, lo: float, quote) -> Optional[tuple]:
    """行情里的最高最低并进这个交易日的当日区间：返回 (高, 低)，不该并就返回 None。

    分钟线是每分钟抓几次快照拼出来的，极值总会漏掉一两个 tick；急跌急涨那几分钟还滞后几十秒（2026-12-11 13:34 的甲醇：
    行情最低 3135，分钟线 3145）。周五夜盘收市后量 15 个品种：行情的最高 7 个比分钟线高、8 个持平，最低 9 个更低、6 个持平，差 1~3 个 tick。
    行情是逐笔的，和页头的最高 / 最低是同一组数。
    三个前提：①行情的最后一笔和分钟线是同一个合约（差得超过 0.5% 的是换月那会儿，两边各说各的）；②行情的最后一笔就落在
    这个交易日里（别的交易日的是旧行情）；③每一头最多宽 1%，防行情里的坏数。quote 没有日期 / 最高最低（老快照、别的来源）就不并
    """
    if not quote:
        return None
    q_last, q_hi, q_lo = _f(quote.get("last")), _f(quote.get("high")), _f(quote.get("low"))
    if not q_last or not q_hi or not q_lo or q_hi < q_lo or not last:
        return None
    if abs(q_last / last - 1) > 0.005:
        return None
    if _minute_trading_day(f"{quote.get('date', '')} {quote.get('time', '')}") != day:
        return None
    return (max(hi, q_hi) if q_hi <= hi * 1.01 else hi, min(lo, q_lo) if q_lo >= lo * 0.99 else lo)


def _quote_day(quote) -> Optional[str]:
    """行情的最后一笔属于哪个交易日（"2026-12-14"；周五夜盘归下周一）。行情里没有日期 / 时间返回 None"""
    if not quote or not quote.get("date") or not quote.get("time"):
        return None
    return _minute_trading_day(f"{quote['date']} {quote['time']}")


def _same_contract(settle, prev_settle) -> bool:
    """行情里的昨结就是上一根走完的日线的结算价 → 行情和日线是同一个月份合约。
    换月那天对不上：新浪的连续合约在持仓量反超的那一晚换合约，行情和分钟线已经是新合约、日线还是老合约的
    （2026-12-11 的 PTA：分钟线从 21:01 那一根起是 TA2703，日线到 12-11 还是 TA2701；新合约昨结 5964，老合约结算 6086，
    现价 5714 对日线收盘 5952——差的 176 点是两个合约的价差，不是行情）"""
    s, p = _f(settle), _f(prev_settle)
    return s is not None and p is not None and s > 0 and abs(p / s - 1) <= 0.001


def _completed_daily(daily: list, day: Optional[str]) -> list:
    """行情所在交易日之前、已经走完的日线。认不出行情的交易日返回空"""
    if not day:
        return []
    return [r for r in daily if str(r.get("date") or "")[:10] < day]


def with_live_bar(daily: list, quote) -> tuple[list, Optional[dict], bool]:
    """日线只到昨收（新浪当天这一根收盘之后才放）：交易日里把行情照成「今天这一根」接在后面，
    行情阶段、资金状态才跟着盘面走。返回 (日线, 接上去的那一根 / None, 是不是正在换月)。
    2026-12-13 拿 16 个品种 3 天半的真实分钟线回放（日盘 728 个时刻、夜盘 480 个，认出换月的时刻不接）：不接的话，
    行情阶段在 28% / 30% 的时刻和接上去的不一样，方向研判在 16% / 24% 的时刻不一样——
    甲醇 12-09 夜盘跌下来，页面上到第二天下午都是「趋势上行」；豆粕 12-08 夜盘是新低，页面写「趋势上行」。
    不接的两种：
      · 行情的交易日不比日线最后一根新（当天这一根已经放出来了，日线里已经有它）；
      · 行情和日线不是同一个合约（换月那天，接上去等于把两个合约的价差算成今天的涨跌、持仓差算成增减仓）——这时 rolled = True。"""
    rows = [r for r in daily if _f(r.get("close")) is not None]
    day = _quote_day(quote)
    last = _f(quote.get("last")) if quote else None
    if not rows or day is None or last is None:
        return daily, None, False
    newest = day <= str(rows[-1].get("date") or "")[:10]
    same = _same_contract(rows[-1].get("settle"), quote.get("prev_settle"))
    if newest:
        return daily, None, False
    if not same:
        return daily, None, True

    def _or_last(k: str) -> float:
        v = _f(quote.get(k))
        return last if v is None else v

    live = {"date": day, "open": _or_last("open"), "high": _or_last("high"), "low": _or_last("low"), "close": last,
            "volume": _f(quote.get("volume")) or 0, "hold": _f(quote.get("position")), "settle": None, "live": True}
    return rows + [live], live, False


def _own_series(own_daily, daily: list, quote) -> Optional[list]:
    """主力合约（连续合约背后那个月份合约）自己的日线，接上今天这一根。用不了返回 None，调用方照旧按连续合约算：
      · 没给，或者不到 25 根（新上市的合约）；
      · 比连续合约的日线旧（最后一根不是同一天）——两份不是同一个新鲜度，不混着用；
      · 行情和它不是同一个合约（with_live_bar 认为在换月：认错了合约，或者数据错位）"""
    if not own_daily:
        return None
    rows = [r for r in own_daily if _f(r.get("close")) is not None]
    cont = [r for r in daily if not r.get("live") and _f(r.get("close")) is not None]
    if len(rows) < 25 or not cont:
        return None
    if str(rows[-1].get("date") or "")[:10] < str(cont[-1].get("date") or "")[:10]:
        return None
    own, _, rolled = with_live_bar(rows, quote)
    return None if rolled else own


def _since_roll(daily: list, own: list) -> Optional[int]:
    """连续合约最近有几根走完的日线和主力合约自己的日线一模一样——就是换月后的第几根。
    新浪的连续合约是「持仓量最大的那个月份合约」的原样照抄：换过来之后两份日线是同一份，换过来之前连续合约那边是老合约的
    （收盘价、持仓量都不同）。换月那天行情已经是新合约、连续合约的日线还是老合约的 → 0。
    两边最后一根的日期对不上（哪一边的数据旧了）返回 None，不下结论。只看走完的 bar"""
    a = [r for r in daily if not r.get("live")]
    b = [r for r in own if not r.get("live")]
    if not a or not b:
        return None
    last_date = str(a[-1].get("date") or "")[:10]
    b = [r for r in b if str(r.get("date") or "")[:10] <= last_date]
    if not b or str(b[-1].get("date") or "")[:10] != last_date:
        return None
    k = 0
    for x, y in zip(reversed(a), reversed(b)):
        if (str(x.get("date") or "")[:10] != str(y.get("date") or "")[:10]
                or _f(x.get("close")) != _f(y.get("close")) or _f(x.get("hold")) != _f(y.get("hold"))):
            break
        k += 1
    return k


def _tot_series(tot, daily: list, quote) -> Optional[tuple[list, bool]]:
    """全品种合计的「日线」：每一根的持仓、成交量是这个品种所有月份合约当天加起来的（调用方算好放在 tot["rows"] 里），
    开高低收照连续合约的（资金那一节只用到成交量、持仓量；5 日涨跌由 analyze 传主力合约自己的）。
    今天盘中的合计（tot["position"]，各月份合约此刻的持仓加起来）接成今天这一根——合计不分合约，换月那天照样接得上。
    返回 (日线, 接没接今天这一根)；用不了返回 None，调用方照旧按连续合约算：
      · 没给，或者不到 21 根；
      · 合计比连续合约的日线旧（最后一根不是同一天：有一边还没更新，不混着用）；
      · 最近 61 根里有哪一天的合计缺着（窗口不齐）。"""
    rows = tot.get("rows") if tot else None
    base = [r for r in daily if not r.get("live") and _f(r.get("close")) is not None]
    if not rows or len(rows) < 21 or not base:
        return None
    by = {str(r.get("date") or "")[:10]: r for r in rows}
    out = []
    for r in base[-61:]:
        t = by.get(str(r.get("date") or "")[:10])
        h = _f(t.get("hold")) if t else None
        if h is None:
            return None
        out.append(dict(r, hold=h, volume=_f(t.get("volume")) or 0))
    live = False
    day, last, pos = _quote_day(quote), _f(quote.get("last")) if quote else None, _f(tot.get("position"))
    if day and last is not None and pos is not None and pos > 0 and day > str(out[-1].get("date") or "")[:10]:
        out.append({"date": day, "open": last, "high": last, "low": last, "close": last,
                    "volume": _f(tot.get("volume")) or 0, "hold": pos, "settle": None, "live": True})
        live = True
    return out, live


def _minute_oi(rows: list[dict], minute2: Optional[list]) -> list:
    """每一根分钟线上「主力 + 次主力」两个合约的持仓（没给 minute2 就是主力自己的）。次主力哪一分钟没有线，就沿用它上一根的持仓
    （没有成交持仓不会变）；一开头就没有的，拿它第一根的持仓往前补，不然它第一根出现的时候持仓凭空多一截"""
    if not minute2:
        return [_f(r.get("position")) for r in rows]
    by2 = {str(r.get("datetime") or ""): _f(r.get("position")) for r in minute2}
    extra: list = []
    last2, seen = None, False
    for r in rows:
        v = by2.get(str(r.get("datetime") or ""))
        if v is not None:
            last2, seen = v, True
        extra.append(last2 if seen else None)
    first = next((x for x in extra if x is not None), 0.0)
    out = []
    for r, x in zip(rows, extra):
        p = _f(r.get("position"))
        out.append(None if p is None else p + (x if x is not None else first))
    return out


def intraday_flow(minute: list[dict], quote: Optional[dict] = None, minute2: Optional[list] = None) -> dict:
    """日内量价仓结构（博弈的即时战场）：区间分位/短时动能/日内八状态/量能比。
    quote = 这个品种的实时行情（带日期、时间、最高、最低），有就把它的最高最低并进当日区间；没有只按分钟线算。
    minute2 = 持仓第二大的那个月份合约的分钟线（只用到时间和持仓）：给了的话，持仓的变化按「主力 + 它」两个合约加起来算（_minute_oi）。
    为什么：换月的时候主力往次主力移仓，只看主力自己的 15 分钟持仓会把移仓读成「减仓」——2026-12-17 拿 48 个品种最近 8 节逐分钟数过，
    换月里的品种 25%~38% 的时刻方向和两个合约一起算的不一样（PVC 38%、铅 38%、锌 36%、焦煤 36%），离换月远的不到 4%"""
    out = {
        "day_high": None, "day_low": None, "pos_pct": None, "vwap": None, "vwap_dev": None,
        "chg5m": None, "chg15m": None, "chg30m": None, "pos_chg15": None, "pos_chg30": None,
        "state": None, "vol_ratio": None, "streak": 0,
    }
    rows = [r for r in minute if _f(r.get("close"))]
    if len(rows) < 20:
        return out
    # 两套窗口，各有各的用处：
    #   交易日（夜盘归次日、跨零点不换日）——当日高低、区间分位、均价、量能比。和分时图、行情里的当日高低同一个口径；
    #     按日历日取的话，晚上把走完的日盘算进「今天」，跨零点的品种零点以后又把 21 点以后那一段丢掉
    #   当前这一节（夜盘 21:00 起 / 日盘 09:00 起）——时段节奏、日内模式、陷阱检测。这些规则看的是「这一节自己的走势结构」
    #     （开盘区间、早盘、V 反）；日盘里要是把前一段夜盘也接进来，早盘假跌破、V 反这些就都认不出来了
    day = _minute_trading_day(rows[-1].get("datetime"))
    today = [r for r in rows if _minute_trading_day(r.get("datetime")) == day]
    if len(today) < 5:
        today = rows[-240:]
    sess = _rows_of_session(rows)
    if len(sess) < 5:
        sess = rows[-240:]
    last = float(rows[-1]["close"])
    out["day_high"] = max(float(r["high"] or r["close"]) for r in today)
    out["day_low"] = min(float(r["low"] or r["close"]) for r in today)
    merged = _quote_day_range(day, last, out["day_high"], out["day_low"], quote)
    if merged:
        out["day_high"], out["day_low"] = merged
    rng = out["day_high"] - out["day_low"]
    out["pos_pct"] = round((last - out["day_low"]) / rng * 100, 1) if rng > 0 else 50.0
    vsum = sum(float(r.get("volume") or 0) for r in today)
    if vsum:
        out["vwap"] = round(sum(float(r["close"]) * float(r.get("volume") or 0) for r in today) / vsum, 2)
        out["vwap_dev"] = round((last / out["vwap"] - 1) * 100, 2)

    def _chg(n):
        if len(rows) >= n and float(rows[-n]["close"]):
            return round((last / float(rows[-n]["close"]) - 1) * 100, 2)
        return None

    out["chg5m"], out["chg15m"], out["chg30m"] = _chg(6), _chg(16), _chg(31)

    pos = _minute_oi(rows, minute2)
    pos_now = pos[-1]
    p15 = pos[-16] if len(rows) >= 16 else None
    p30 = pos[-31] if len(rows) >= 31 else None
    if pos_now is not None and p15 is not None:
        out["pos_chg15"] = round(pos_now - p15)
    if pos_now is not None and p30 is not None:
        out["pos_chg30"] = round(pos_now - p30)

    # 量能比：近15分钟均量 vs 当日均量
    vols_day = [float(r.get("volume") or 0) for r in today]
    avg_day = sum(vols_day) / max(1, len(vols_day))
    avg15 = sum(float(r.get("volume") or 0) for r in rows[-15:]) / 15
    out["vol_ratio"] = round(avg15 / avg_day, 2) if avg_day > 0 else None

    # 连续同向分钟线（情绪惯性的直观刻度）
    streak = 0
    if rows[-1].get("close") and rows[-1].get("open"):
        d = 1 if float(rows[-1]["close"]) >= float(rows[-1]["open"]) else -1
        for r in reversed(rows):
            if not (r.get("close") and r.get("open")):
                break
            if (1 if float(r["close"]) >= float(r["open"]) else -1) == d:
                streak += 1
            else:
                break
        out["streak"] = streak if d > 0 else -streak

    # 日内八状态
    c15, pc15 = out["chg15m"], out["pos_chg15"]
    if c15 is not None and pc15 is not None:
        if c15 > 0.03 and pc15 > 0:
            out["state"] = "增仓上行"
        elif c15 > 0.03 and pc15 < 0:
            out["state"] = "减仓上行"
        elif c15 < -0.03 and pc15 > 0:
            out["state"] = "增仓下行"
        elif c15 < -0.03 and pc15 < 0:
            out["state"] = "减仓下行"
        else:
            out["state"] = "量价均衡"

    # ---- 日内超短增强：时段节奏谱 + 模式识别（按当前这一节） ----
    out["rhythm"] = _session_rhythm(sess, out)
    out["pattern"] = _intraday_pattern(sess, out, last)
    return out


def _session_rhythm(today: list[dict], intra: dict) -> Optional[dict]:
    """时段节奏谱：把当前这一节切成 30 分钟块，找最大波动/最大量能/方向翻转的时段。「占总波幅」按交易日的总波幅算（和当日区间对得上）"""
    if len(today) < 30:
        return None
    blocks: dict[str, list] = {}
    for r in today:
        dt = str(r.get("datetime", ""))
        if len(dt) >= 16:
            # 分钟线标的是结束时刻：11:30 那一根走的是 11:29–11:30，算 11:00 起的那一块
            #（按标签切的话，11:30、15:00、23:00、02:30 各剩最后一根单独成块，方向只看那一分钟，白多出最多 2 次翻转）。
            # 取余是给跨零点那一根（标 00:00，走的是 23:59–24:00）用的，不然算成 −1 点
            t = (int(dt[11:13]) * 60 + int(dt[14:16]) - 1) % 1440
            key = f"{t // 60:02d}:" + ("00" if t % 60 < 30 else "30")
            blocks.setdefault(key, []).append(r)
    if not blocks:
        return None
    block_stats = []
    # 按交易日里的先后排：跨零点的夜盘，21 点那几块在最前、零点以后的接着、日盘在后
    #（按钟点字符串排会把 21 点的块甩到最后，「方向翻转」的次数会数错）
    for key, rs in sorted(blocks.items(), key=lambda kv: int(kv[0][:2]) - 24 if int(kv[0][:2]) >= 20 else int(kv[0][:2])):
        if not rs:
            continue
        rng = max(float(r.get("high") or r["close"]) for r in rs) - min(float(r.get("low") or r["close"]) for r in rs)
        vol = sum(float(r.get("volume") or 0) for r in rs)
        direction = 1 if float(rs[-1]["close"]) >= float(rs[0]["open"]) else -1
        block_stats.append({"t": key, "range": round(rng, 1), "vol": int(vol), "dir": direction})
    if not block_stats:
        return None
    max_rng = max(block_stats, key=lambda b: b["range"])
    max_vol = max(block_stats, key=lambda b: b["vol"])
    flips = sum(1 for i in range(1, len(block_stats)) if block_stats[i]["dir"] != block_stats[i - 1]["dir"])
    total_range = intra.get("day_high", 0) - intra.get("day_low", 0)
    # 换向次数 = 块数 − 1。满 4 块才下判断：翻转占到七成以上叫频繁，三成以下叫趋势（每半小时的方向延续得久，不管走了几段），其余适中。
    # 以前写死「≥ 4 次就是震荡市」——2026-12-08 拿 16 个品种 3 个交易日的真实分钟线回放，日盘走完 45 节里 41 节
    # 都成了「震荡市」；2 小时夜盘最多 3 次翻转，一节都叫不到。用整数比不用小数，安卓那边算出来一位不差
    n = len(block_stats)
    judge = None
    if n >= 4:
        judge = "频繁=震荡市" if flips * 10 >= (n - 1) * 7 else "少=趋势" if flips * 10 <= (n - 1) * 3 else "适中"
    parts = []
    if total_range:
        parts.append(f"{max_rng['t']} 时段波动最大（{max_rng['range']}点，占总波幅{max_rng['range'] / total_range * 100:.0f}%）")
    if judge:
        parts.append(f"方向翻转 {flips} 次（{judge}）")
    elif flips:
        parts.append(f"方向翻转 {flips} 次")
    return {
        "blocks": block_stats,
        "best_block": max_rng["t"],
        "best_range": max_rng["range"],
        "range_pct": round(max_rng["range"] / total_range * 100, 0) if total_range else None,
        "heaviest": max_vol["t"],
        "flips": flips,
        "label": "；".join(parts),
    }


def _intraday_pattern(today: list[dict], intra: dict, last: float) -> Optional[dict]:
    """日内超短模式识别：V 反 / 开盘驱动 / VWAP 衰减 / 尾盘异动"""
    if len(today) < 30 or not intra.get("vwap"):
        return None
    opens = today[:15]
    if not opens:
        return None
    open_price = float(opens[0]["open"])
    # V 反看的是这一节自己的高低（intra 里的日内高低按交易日算，可能来自前一段夜盘）
    day_hi = max(float(r.get("high") or r["close"]) for r in today)
    day_lo = min(float(r.get("low") or r["close"]) for r in today)
    vwap = intra["vwap"]
    out = {"tag": None, "evidence": "", "action": ""}
    # V 反：盘中大跌后从低点反弹超半程
    if day_lo and day_hi and open_price:
        bounce = last - day_lo
        drop = open_price - day_lo
        if drop > 0 and bounce > drop * 0.6 and last < open_price:
            out.update({"tag": "V-reversal",
                        "evidence": f"开盘 {open_price} → 低点 {day_lo}（跌 {drop:.0f} 点）→ 现价 {last}（反弹 {(bounce / drop * 100):.0f}%）",
                        "action": "V 反确认需站上 VWAP；未上 VWAP 的反弹=空头回补陷阱"})
    # 开盘驱动：早盘 9 点 / 10 点那半小时贡献了全天六成以上的波幅。文档里一直写的是「>60%」，代码里这个条件丢了——
    # 2026-12-08 拿 16 个品种 3 个交易日的真实分钟线回放，只看「最大的一块在早盘」的话，日盘 53% 的时刻都挂着这一条，加上六成是 27%。
    # 「早盘」只认 8–10 点的块——跨零点的夜盘零点以后也有「00:00 / 01:00 / 02:00」这样的块名，那不是早盘
    rhythm = intra.get("rhythm") or {}
    best_block = str(rhythm.get("best_block") or "")
    if not out["tag"] and best_block.endswith("00") and 8 <= int(best_block[:2]) <= 10 and (rhythm.get("range_pct") or 0) >= 60:
        best = next((b for b in rhythm.get("blocks") or [] if b.get("t") == best_block), {})
        pct = rhythm.get("range_pct") or 0
        # 「全天方向早盘已定、午后多为回抽」是经验说法。回放 3 个交易日 42 节，这样的 10 节里 6 节早盘和全天同向——样本小，只说观察
        out.update({"tag": "Open-Drive",
                    "evidence": f"早盘 {best_block} 贡献 {pct:.0f}% 波幅"
                                + (f"（方向：{'涨' if best['dir'] > 0 else '跌'}）" if best.get("dir") else ""),
                    "action": "开盘驱动日：早盘一段走完了大半波幅，全天方向多和它同向（回放过 3 个交易日，这样的 10 节里 6 节同向；样本小，不当定论）"})
    # VWAP 衰减：多次触碰 VWAP 无法穿越
    if not out["tag"] and intra.get("vwap_dev") is not None and abs(intra["vwap_dev"]) < 0.15 \
            and intra.get("chg15m") is not None and intra["chg15m"] * (1 if last > vwap else -1) < 0:
        out.update({"tag": "VWAP-Fade",
                    "evidence": f"现价 {last} 贴 VWAP {vwap}（偏离 {intra['vwap_dev']:+.2f}%）但 15 分钟动能 {intra['chg15m']:+.2f}% 反向",
                    "action": "VWAP 衰减模式：反复触碰不破=中枢吸/抛，突破方向即日内主方向"})
    # 尾盘异动：最后 30 分钟的每分钟均量到了之前每分钟均量的 2.5 倍以上。
    # 以前拿最后 30 根的总量去比每分钟均量——正常也有 30 倍，2026-12-08 拿黄金真实的分钟线回放，7 个时刻里 6 个都挂着这一条
    if not out["tag"] and len(today) >= 30:
        tail = today[-30:]
        tail_vol = sum(float(r.get("volume") or 0) for r in tail)
        body_vol = sum(float(r.get("volume") or 0) for r in today[:-30])
        if body_vol > 0 and tail_vol / len(tail) / (body_vol / max(1, len(today) - 30)) > 2.5:
            direction = "拉升" if float(tail[-1]["close"]) > float(tail[0]["open"]) else "下杀"
            out.update({"tag": "Late-Spike",
                        "evidence": f"尾盘 30 分钟每分钟均量到之前 2.5 倍以上，方向{direction}",
                        "action": "尾盘异动：次日开盘惯性延续概率高，注意隔夜跳空方向"})
    return out if out["tag"] else None


# ---------------------------------------------------------------- 行情阶段判定

def _regime(ts: dict, cap: dict) -> str:
    pct, chg5 = ts.get("pct60"), ts.get("chg5")
    oi5 = cap.get("oi_chg5")
    vr = cap.get("vol_ratio")
    bias = ts.get("bias", "flat")
    if pct is None:
        return "区间震荡"
    # 高位区
    if pct >= 85 and (chg5 or 0) >= 3:
        return "高位加速"
    if pct >= 78 and abs(chg5 or 0) < 1.5 and (oi5 or 0) >= 2:
        return "高位滞涨"
    if pct >= 70 and (chg5 or 0) <= -2:
        return "高位回落"
    # 低位区
    if pct <= 15 and (chg5 or 0) <= -3:
        return "低位恐慌"
    if pct <= 25 and (chg5 or 0) < -1 and (oi5 is None or oi5 > -2):
        return "低位阴跌"
    if pct <= 30 and (vr or 0) >= 1.3 and (chg5 or 0) >= 1:
        return "低位企稳"
    if pct <= 30 and abs(chg5 or 0) < 1.5:
        return "低位阴跌" if bias == "down" else "区间震荡"
    # 中位区按大势
    if bias == "up" and (chg5 or 0) > -2:
        return "趋势上行"
    if bias == "down" and (chg5 or 0) < 2:
        return "趋势下行"
    return "区间震荡"


# ---------------------------------------------------------------- 博弈周期（吸筹→洗盘→主升→出货→出清）

def cycle_stage(ts: dict, cap: dict) -> dict:
    """用价格分位 × 持仓拥挤度 × 增减仓组合，定位当前处于博弈生命周期的哪一段"""
    oi_pct = cap.get("oi_pct")
    p = ts.get("pct60")
    st = cap.get("state5")
    chg20 = ts.get("chg20") or 0
    if p is None or oi_pct is None or not st:
        return {"stage": "观察期", "desc": "数据不足，周期定位待定"}
    if p >= 65 and oi_pct >= 70 and st in ("减仓上行", "减仓下行"):
        return {"stage": "出货退潮期", "desc": "价格高位 + 持仓从峰值回落：主力兑现进行中，趋势进入倒计时，每一次反弹都是撤退窗口"}
    if p >= 60 and st == "增仓下行":
        return {"stage": "高位转空期", "desc": "高位增仓下行：新空进场 + 高位多头踩踏，反转结构基本成立"}
    if p >= 60 and st == "增仓上行":
        return {"stage": "主升博弈期", "desc": "高位仍有新多进场：趋势未死，但接力棒正从主力传向情绪盘"}
    if oi_pct >= 75 and abs(chg20) < 3:
        return {"stage": "洗盘对峙期", "desc": "持仓高位横盘：多空主力对峙，谁先认输谁就当燃料；突破方向需持仓与量能共同表决"}
    if p <= 35 and oi_pct <= 35:
        if st == "增仓上行":
            return {"stage": "启动吸筹期", "desc": "价格与关注度双低 + 新多开始进场：周期最早的启动信号，可信度取决于增仓的持续性"}
        return {"stage": "冰点吸筹期", "desc": "价格与持仓双低：无人问津，恰是耐心资金建仓的温床（等持仓缓增确认）"}
    if p <= 35 and st == "减仓下行":
        return {"stage": "出清末期", "desc": "低位减仓下跌：多头陆续缴械，筹码在换手；反转要等新资金进场信号，不是「跌够了」"}
    if p <= 35 and st == "增仓下行":
        return {"stage": "空头压制期", "desc": "低位仍在增仓下行：空头还没吃饱，接多 = 挡在新空资金的路上"}
    if st == "增仓上行" and p < 60:
        return {"stage": "趋势展开期", "desc": "中低位增仓上行：新多进攻，趋势展开中，回踩是常态而非反转"}
    return {"stage": "观察期", "desc": "各要素未形成典型周期结构，等资金表态"}


# ---------------------------------------------------------------- 陷阱检测（可辨认的具体结构）

TRAP_NAMES = {
    "sweep_low": "🩸 下影扫损",
    "sweep_high": "🩸 上影扫损",
    "fake_break_up": "🎭 假突破（冲高跌回）",
    "fake_break_down": "🎭 假跌破（打穿收回）",
    "double_kill": "⚔️ 日内双杀",
    "crowded": "🔥 持仓拥挤",
    "tail_reversal": "⏰ 尾盘反向（两点半效应）",
    "round_zone": "🎯 整数关口扫损区",
}


def detect_traps(minute: list, ts: dict, cap: dict, intra: dict, regime_key: str) -> list[dict]:
    """用当日分钟线 + 持仓结构检测具体陷阱形态。返回 [{type, name, evidence, note}]"""
    traps: list[dict] = []
    rows = [r for r in minute if _f(r.get("close"))]

    def _add(t, evidence, note):
        traps.append({"type": t, "name": TRAP_NAMES[t], "evidence": evidence, "note": note})

    last = ts.get("last")
    if rows:
        # 陷阱看的是当前这一节自己的走势结构（开盘区间、日内前低前高），不把前一段夜盘接进来——
        # 那样日盘里的「早盘假跌破」「V 反」就都认不出来了（2026-12-08 拿 16 个品种的日盘回放对过）
        today = _rows_of_session(rows)
        # 陷阱判定统一用日内最新成交价（ts.last 是日线收盘，与分钟线口径不一致）。
        # 放在「这一节满 30 根」的外面：刚开盘那半小时还不到 30 根，整数关口那一项以前拿的是日线收盘价
        if today and last:
            last = float(today[-1]["close"]) or last
        if len(today) >= 30 and last:
            now_t = str(today[-1].get("datetime", ""))[11:16]
            closes = [float(r["close"]) for r in today]
            day_high = max(float(r["high"] or r["close"]) for r in today)
            day_low = min(float(r["low"] or r["close"]) for r in today)
            hi_i = max(range(len(today)), key=lambda i: float(today[i]["high"] or today[i]["close"]))
            lo_i = min(range(len(today)), key=lambda i: float(today[i]["low"] or today[i]["close"]))
            hi_t = str(today[hi_i]["datetime"])[11:16]
            lo_t = str(today[lo_i]["datetime"])[11:16]
            opens = float(today[0]["open"] or today[0]["close"])
            ir = today[:30]
            ir_high = max(float(r["high"] or r["close"]) for r in ir)
            ir_low = min(float(r["low"] or r["close"]) for r in ir)

            def _vol_spike(idx, ratio=1.8):
                vols = [float(today[j].get("volume") or 0) for j in range(max(0, idx - 5), idx)]
                v_now = float(today[idx].get("volume") or 0)
                return vols and v_now > (sum(vols) / len(vols)) * ratio

            # T1 扫损：日内前低/前高被放量打穿后快速收回（止损被一笔收割）。刚开盘第一个小时里的高低点是开盘区间，不算
            if not _in_opening_hour(lo_t) and (last / day_low - 1) * 100 >= 0.35 and _vol_spike(lo_i):
                _add("sweep_low",
                     f"{lo_t} 放量打穿 {day_low:g} 后收回，现价 {last:g}（低点距开盘 -{(1 - day_low / opens) * 100:.2f}%）",
                     "打穿关键低点又快速收回 = 大概率一笔大单扫掉了下方扎堆的止损，随后收回——追空的和割肉的同时被收割")
            if not _in_opening_hour(hi_t) and (1 - last / day_high) * 100 >= 0.35 and _vol_spike(hi_i):
                _add("sweep_high",
                     f"{hi_t} 放量冲高 {day_high:g} 后回落，现价 {last:g}（高点距开盘 +{(day_high / opens - 1) * 100:.2f}%）",
                     "冲高打穿上方止损/触发追涨后快速回落 = 典型上影扫损：追多盘被留在山顶")

            # T2 假突破：突破开盘区间后明显跌回（无持仓配合的突破）
            if day_high > ir_high and last < ir_high and (1 - last / day_high) * 100 > 0.35:
                _add("fake_break_up",
                     f"日内高点 {day_high:g} 曾上破开盘区间上沿 {ir_high:g}，现价已跌回区间内（{last:g}）",
                     "冲高跌回 + 若持仓未同步大增 = 诱多：突破追入盘此刻被套，区间上沿是收割线而非支撑线")
            if day_low < ir_low and last > ir_low and (last / day_low - 1) * 100 > 0.35:
                _add("fake_break_down",
                     f"日内低点 {day_low:g} 曾跌破开盘区间下沿 {ir_low:g}，现价已收回区间内（{last:g}）",
                     "打穿收回 + 若伴随放量长下影 = 打掉割肉盘后收回：跌破追空者被反手收割，下方「支撑破了」是错觉")

            # T3 双杀：日内高低点显著分离、两条腿差不多长（双向收割日）。后两个条件是 2026-12-11 那个暴跌日补的：那天 16 个核心品种里
            # 5 个（原油 / PTA / 甲醇 / 黄金 / 白银）开盘第一根冲了一下就是全天的最高，之后一路下跌，也挂着「先冲高后跳水 = 双杀日，
            # 不宜恋战」。开盘头 5 根里的极点不算一条腿；短腿不到长腿三分之一的，是一波走完。
            # 回放 16 个品种 103 节：某一刻挂着过双杀的 13 节里，这 5 节该拿掉，其余 8 节两头都走了一波，保留
            up_leg, down_leg = day_high / opens - 1, 1 - day_low / opens
            if (up_leg > 0.006 and down_leg > 0.006 and abs(hi_i - lo_i) >= 30
                    and min(hi_i, lo_i) >= 5 and min(up_leg, down_leg) >= max(up_leg, down_leg) / 3):
                first, second = ("冲高", "跳水") if hi_i < lo_i else ("跳水", "拉升")
                _add("double_kill",
                     f"日内先{first}至{'高 ' + format(day_high, 'g') if hi_i < lo_i else '低 ' + format(day_low, 'g')}"
                     f"，后{second}至{'低 ' + format(day_low, 'g') if hi_i < lo_i else '高 ' + format(day_high, 'g')}"
                     f"（高低点相差 {abs(hi_i - lo_i)} 分钟）",
                     "双向打穿 = 双杀日：先扫一侧止损再反手扫另一侧，追单者两边挨打；此日不宜恋战，只做确认后的第二波")

            # T5 尾盘反向（用户验证过的「下午两点半效应」：趋势日尾盘常反向跳水）。只在日盘的最后 45 分钟里看：
            # 夜盘里这条没验证过，不触发。以前按 now_t >= "14:15" 判，字符串比较下 21:40 以后也算
            if "14:15" <= now_t < "16:00" and len(today) >= 40:
                tail = today[-30:]
                tail_chg = (tail[-1]["close"] / tail[0]["close"] - 1) * 100 if tail[0]["close"] else 0
                day_dir = 1 if last > opens else -1
                if abs(tail_chg) > 0.3 and tail_chg * day_dir < 0:
                    _add("tail_reversal",
                         f"尾盘 30 分钟 {tail_chg:+.2f}%，与日内方向（{'涨' if day_dir > 0 else '跌'}）相反",
                         "「两点半效应」：趋势日的尾盘反向急动高发——日内盈利单警惕尾盘回吐，勿在 14:30 后追加趋势单")

    # T4 拥挤：持仓拥挤度高位 + 单边阶段 → 一致预期反转时无人接盘
    oi_pct = cap.get("oi_pct")
    if oi_pct is not None and oi_pct >= 80 and regime_key in ("趋势上行", "趋势下行", "高位加速", "低位恐慌"):
        _add("crowded",
             f"持仓量处近 60 日 {oi_pct:.0f}% 分位（拥挤）+「{PLAYBOOKS[regime_key]['label']}」",
             "持仓拥挤 = 一致预期太满：方向延续时很爽，但反转时止损盘找不到对手盘，波动会被放大数倍——此时仓位纪律高于一切")

    # T6 整数关口：现价贴近散户止损扎堆区。关口取两位有效数字那一档（800 / 3400 / 94000；三位数的价格取整百——黄金 808 看的是 800，不是 810），
    # 贴近 = 离关口不到步长的 6%、最宽 0.4%。以前三位数取整十、贴近 0.4%：黄金在 800 上下每 10 个点就有一个「关口」，关口两边各 3 点多都算贴近，
    # 六成的价格都「贴近」。2026-12-08 回放 16 个品种，日盘 31%、夜盘 45% 的时刻挂着这一条；改完是 6% / 9%
    if last:
        digits = len(str(int(last)))
        step = 10 ** (digits - 1 if digits <= 3 else digits - 2)
        nearest = round(last / step) * step
        if nearest and abs(last - nearest) < min(0.06 * step, 0.004 * last):
            side = "下方" if nearest < last else "上方"
            _add("round_zone",
                 f"现价 {last:g} 贴近整数关口 {nearest:g}",
                 f"{side} {nearest:g} 一带是散户止损扎堆区：最易被一笔大单打穿后再收回（把止损放关口上的单子是在替人递刀）")

    return traps[:5]


# ---------------------------------------------------------------- 四方立场推断

def _party_industry(ts: dict, fund: Optional[dict] = None) -> dict:
    """产业资本：由价格周期位置推断套保盘行为；带公开读数时把它们当事实附在证据后面，不据此另立立场。

    为什么不立（2026-12-06）：fund["inventory"] 是交易所仓单不是库存（东财字段 ON_WARRANT_NUM），增减跟着注册 / 注销 /
    到期 / 交割走；basis = 主力 − 现货，basis_pos 是它在近 180 日区间里的位置（0~100，越高越升水）。回看 2025-11-03~
    2026-12-04（54 个品种、不换月窗口、同一合约收盘价）：深位现货升水之后 5 / 10 / 20 日的涨跌和其余品种没有可检出的
    差别，仓单两周大增的样本太少看不出方向——原来「现货升水 → 惜售偏多（high）」「暴累库 → 偏空」「快速去库 → 偏多」
    三条都没有依据，拿掉了。要恢复得先定规则、再拿更长的历史验证。"""
    pct = ts.get("pct60")
    pos_txt = f"价格处 60 日 {pct:.0f}% " if pct is not None else ""
    extra = ""      # 公开读数：当事实附在位置推断的后面
    if fund:
        chg = fund.get("inv_chg2w_pct")
        basis = fund.get("basis")
        f_ev = []
        if fund.get("inventory") is not None:
            f_ev.append(f"仓单 {fund['inventory']:,.0f}" + (f"（两周 {chg:+.1f}%）" if chg is not None else ""))
        if basis is not None:
            # 点位跨品种不可比：带上百分比（老快照没有这个字段就只写点位）和 180 日位置
            b_txt = f"基差 {basis:+.0f}（{'现货升水' if basis < 0 else '期货升水'}" + (f" {abs(fund['basis_pct']):.1f}%）" if fund.get("basis_pct") is not None else "）")
            if fund.get("basis_pos") is not None:
                b_txt += f"，处 180 日 {fund['basis_pos']:.0f}% 位置"
            f_ev.append(b_txt)
        if f_ev:
            extra = "；" + "；".join(f_ev)
    if pct is None:
        return {"stance": "未知", "evidence": f"数据不足{extra}", "intent": "—", "confidence": "low"}
    if pct >= 78:
        return {
            "stance": "卖保压制（偏空）",
            "evidence": f"价格处 60 日 {pct:.0f}% 高位，产业卖出保值意愿强{extra}",
            "intent": "每一次冲高都会遇到套保卖单，上方空间被实盘压制",
            "confidence": "medium",
        }
    if pct <= 22:
        return {
            "stance": "买保支撑（偏多）",
            "evidence": f"价格处 60 日 {pct:.0f}% 低位，下游买保与产业惜售渐成支撑{extra}",
            "intent": "下方接盘变实，深跌需要更强的空头理由",
            "confidence": "medium",
        }
    return {
        "stance": "按需套保（中性）",
        "evidence": f"价格处 60 日 {pct:.0f}% 中位，产业不构成主导力量{extra}",
        "intent": "跟随现货节奏常规套保",
        "confidence": "low",
    }


def _party_institution(ts: dict, cap: dict, intra: dict) -> dict:
    """主力资金：以持仓量×价格的组合行为推断（证据最硬的一方）"""
    st = cap.get("state5")
    pct = ts.get("pct60") or 50
    ev = []
    if st:
        ev.append(f"日线{st}（5日价 {cap.get('price_chg5')}% / 持仓 {cap.get('oi_chg5')}%）")
    if cap.get("oi_trend20") is not None:
        ev.append(f"20日持仓{cap.get('oi_trend20'):+.1f}%")
    if intra.get("state") and intra["state"] != "量价均衡":
        ev.append(f"日内{intra['state']}（15分持仓 {intra.get('pos_chg15') or 0:+.0f}）")
    evidence = "；".join(ev) or "数据不足"

    if st == "增仓上行" and pct < 80:
        return {"stance": "多头进攻", "evidence": evidence,
                "intent": "新多持续进场推动趋势，逼空头回补；回调洗盘后倾向延续", "confidence": "high"}
    if st == "增仓上行" and pct >= 80:
        return {"stance": "高位多头拥挤（警惕）", "evidence": evidence,
                "intent": "涨势仍有钱推，但高位增量多为散户接力，主力随时转兑现", "confidence": "medium"}
    if st == "增仓下行" and pct > 20:
        return {"stance": "空头进攻", "evidence": evidence,
                "intent": "新空持续进场施压，逼多认输；反弹用于加空，勿接飞刀", "confidence": "high"}
    if st == "增仓下行" and pct <= 20:
        return {"stance": "低位空头拥挤（警惕）", "evidence": evidence,
                "intent": "空头仍在进攻但位置已低，获利回补随时引发暴力反弹", "confidence": "medium"}
    if st == "减仓上行":
        return {"stance": "空头回补（反弹质量差）", "evidence": evidence,
                "intent": "涨势靠空头止损而非新多，主力未积极做多，持续性存疑", "confidence": "medium"}
    if st == "减仓下行":
        return {"stance": "多头撤退 / 空头兑现", "evidence": evidence,
                "intent": "多头认输出清、空头开始获利了结，跌势进入尾声区但未反转", "confidence": "medium"}
    return {"stance": "无明确方向", "evidence": evidence,
            "intent": "持仓与价格未给出一致信号，等待资金表态", "confidence": "low"}


def _party_speculator(ts: dict, intra: dict) -> dict:
    """投机热钱：日内量能与短时动能的即时表态"""
    vr = intra.get("vol_ratio")
    c15 = intra.get("chg15m")
    streak = intra.get("streak") or 0
    if vr is None or c15 is None:
        return {"stance": "未知", "evidence": "日内数据不足", "intent": "—", "confidence": "low"}
    if vr >= 1.5 and c15 > 0.1:
            return {"stance": "放量追涨", "evidence": f"近15分钟量能 {vr}× 日内均量，15分 {c15:+.2f}%，连续 {abs(streak)} 根{'阳' if streak > 0 else '阴'}线",
                    "intent": "热钱短线进攻，情绪升温——他们在赚情绪的钱，也在制造情绪", "confidence": "medium"}
    if vr >= 1.5 and c15 < -0.1:
        return {"stance": "放量杀跌", "evidence": f"近15分钟量能 {vr}× 日内均量，15分 {c15:+.2f}%",
                "intent": "热钱砸盘/止损潮，短线恐慌放大波动", "confidence": "medium"}
    if vr <= 0.7:
        # 日内量能比 = 近 15 分钟均量 ÷ 本交易日至今的分钟均量。收市前那十几分钟天然缩量，这条在每一节快收的时候都会挂着
        return {"stance": "离场观望", "evidence": f"量能仅 {vr}× 日内均量，存量资金主导",
                "intent": "热钱不参与，波动缺乏燃料，追涨杀跌都难有延续", "confidence": "medium"}
    return {"stance": "正常参与", "evidence": f"量能 {vr}× 日内均量，15分 {c15:+.2f}%",
            "intent": "常规短线进出，无极端情绪", "confidence": "low"}


def _party_retail(regime_key: str, play: dict, ts: dict, cap: dict, intra: dict) -> dict:
    """散户：由行情阶段剧本 + 即时数据修正得出的群体心理画像（带人性定律标签）"""
    c15 = intra.get("chg15m") or 0
    thinking = list(play["retail_thinking"])
    actions = list(play["retail_actions"])
    # 即时情绪修正：日内急涨/急跌放大对应幻想
    if c15 >= 0.5:
        thinking.insert(0, f"「就在涨，现在不追就没了」——日内急涨 {c15:+.2f}% 正在实时制造踏空焦虑")
    elif c15 <= -0.5:
        thinking.insert(0, f"「跌成这样，博个反弹/割了吧」——日内急跌 {c15:+.2f}% 正在实时制造恐慌与抄底冲动")
    trap = play["trap_risk"]
    if abs(c15) >= 0.5:
        trap = min(100, trap + 5)
    # 人性定律：阶段基线 + 盘面信号动态激活（定律不止于剧本，还看此刻实际发生了什么）
    tags = list(NATURE_TAGS.get(regime_key, []))
    vr = intra.get("vol_ratio") or 0
    pos = intra.get("pos_pct")
    pct60 = ts.get("pct60")
    if vr >= 1.8 and (pos or 50) >= 78 and c15 > 0.15:
        for t in ("fomo", "herding"):        # 放量 + 日内高位 + 急涨：追涨温床
            if t not in tags:
                tags.append(t)
        trap = min(100, trap + 5)
    elif vr >= 1.8 and (pos or 50) <= 22 and c15 < -0.15:
        for t in ("herding", "loss_aversion"):  # 放量杀跌：跟风踩踏
            if t not in tags:
                tags.append(t)
    if (pct60 or 50) <= 25 and (ts.get("chg20") or 0) < -3 and "sunk_cost" not in tags:
        tags.append("sunk_cost")             # 深跌区仍想补仓摊平的冲动源
    if (pct60 or 50) >= 75 and (cap.get("oi_pct") or 0) >= 80 and "overconfidence" not in tags:
        tags.append("overconfidence")         # 高位 + 持仓拥挤：全民看多的自满期
    nature = [
        {"tag": t, "text": HUMAN_NATURE[t]}
        for t in tags
        if t in HUMAN_NATURE
    ]
    return {
        "stance": play["label"],
        "thinking": thinking,
        "actions": actions,
        "nature": nature,
        "trap_risk": trap,
        "confidence": "medium",
    }


# ---------------------------------------------------------------- 警告生成

def _warnings(regime_key: str, ts: dict, cap: dict, intra: dict) -> list[str]:
    out = []
    pct = ts.get("pct60")
    st5 = cap.get("state5")
    sti = intra.get("state")
    if regime_key == "高位加速":
        out.append("⛔ 禁止追多：高位急涨段入场=全区间最差盈亏比，你买到的大概率是主力的兑现盘")
    if regime_key == "高位滞涨":
        out.append("⛔ 禁止提前埋伏突破：高位增仓滞涨的「突破」多数是诱多；真突破需要缩量回踩+再放量增仓确认")
    if regime_key in ("低位阴跌", "低位恐慌") :
        out.append("⛔ 禁止抄底/摊平：低位不等于底部，空头仍在进攻时接多=逆资金方向；底部需要持仓出清+放量反攻确认")
    if regime_key == "高位回落":
        out.append("⚠ 多头勿扛单：高位回落中「等回本」的代价通常是更深的回撤；反弹是用来减仓的不是用来加仓的")
    if st5 == "减仓上行" and (pct or 50) >= 70:
        out.append("⚠ 反弹质量差：上行靠空头回补（减仓上行）而非新多，主力并未积极做多，追高谨慎")
    if sti == "增仓下行" and (intra.get("chg15m") or 0) < -0.2:
        out.append("⚠ 日内空头正在进攻（增仓下行）：此刻接多=和新空资金对赌，先让子弹飞")
    if sti == "增仓上行" and (intra.get("chg15m") or 0) > 0.2:
        out.append("ℹ 日内新多进场（增仓上行）：顺势方向偏多，但入场等回踩确认，不追急涨点")
    if regime_key == "趋势下行":
        out.append("⚠ 逆势多单=送流动性：趋势下行中每一次反弹都是加空或空头离场的位置，你的多单就是对手盘")
    if regime_key == "趋势上行":
        out.append("ℹ 顺势方向偏多：可回调企稳后跟进，止损放结构位；勿摸顶做空")
    return out[:4]


# ---------------------------------------------------------------- 主入口

def analyze(symbol: str, name: str, quote: dict, daily: list, minute: list, fund: Optional[dict] = None,
            own_daily: Optional[list] = None, tot: Optional[dict] = None, minute2: Optional[list] = None) -> dict:
    """四方心理博弈全景快照（纯计算）。
    own_daily：主力合约（连续合约背后那个月份合约）自己的日线。给了且用得上，价格的读数——5 日 / 20 日涨跌、60 日分位和区间、
    20 日均线、大势偏向——按它算。新浪的连续合约每次换月都把两个合约的价差接进日线里：2026-12-13 数过 48 个品种最近 220 个交易日里的
    372 次换月，价差中位 0.84%、九成以内 6.4%；换月后 5 个交易日里「5 日涨跌」和合约自己的平均差 2.3 个点、11% 方向相反，
    「60 日分位」平均差 10 个点，行情阶段 34% 不一样（12-11 的豆粕写「-9.19%、低位恐慌」，豆粕 2705 自己是 -0.48%、48% 分位；
    甲醇写 -5.83%，甲醇 2703 自己是 +3.21%）；换月 60 个交易日以后两份日线算出来完全一样。
    tot：全品种合计——{"rows": 每个交易日一行 {date, hold, volume}（所有月份合约当天加起来）， "position" / "volume": 今天盘中的合计}。
    给了且用得上（_tot_series），持仓、成交的读数——5 日 / 20 日持仓、持仓分位、量能比、今日持仓——按它算。主连的持仓是背后那一个合约的：
    换月过来那天凭空多一截，新合约的持仓刚从小变大，「持仓分位」在换月后天天是 100；2026-12-15 数过同样这 10,560 个品种·日，
    换月后 1~5 个交易日「5 日持仓」和合计平均差 34 个点、48% 增减方向相反，换月前后以外的日子也有 30% 的「5 日状态」不一样
    （12-11 的豆粕持仓分位 100，合计是 23；棉花 20 日持仓 +129%，合计是 +3.6%）。
    两样都没有、或都用不上，照旧按连续合约算；只知道换月是哪一根的时候持仓只在那之后比（capital_flow 的 roll_bars）。
    minute2：持仓第二大的那个月份合约的分钟线（数据层照 tot["next_code"] 去取；它的持仓不到主力的 15% 时不用取）。给了的话，日内的
    15 分钟持仓、日内八状态按「主力 + 它」两个合约算（intraday_flow），快照带 intra_pair / second_code"""
    # 日线只到昨收：交易日里把行情照成「今天这一根」接在后面，行情阶段、资金状态跟着盘面走（换月那天不接，见 with_live_bar）
    daily, live, rolled = with_live_bar(daily, quote)
    own = _own_series(own_daily, daily, quote)
    roll_bars = _since_roll(daily, own) if own is not None else None
    tot_res = _tot_series(tot, daily, quote)
    ts = trend_stats(own if own is not None else daily)
    if tot_res is not None:
        cap = capital_flow(tot_res[0], price_chg5=ts.get("chg5"), total=True)
    elif own is not None:
        cap = capital_flow(daily, price_chg5=ts.get("chg5"), roll_bars=roll_bars)
    else:
        cap = capital_flow(daily)
    cap["total"] = tot_res is not None
    intra = intraday_flow(minute, quote, minute2)
    regime_key = _regime(ts, cap)
    play = PLAYBOOKS[regime_key]

    # 今日持仓变化：实时持仓 vs 昨收的持仓 = 行情所在交易日之前、最后一根走完的日线的持仓。
    # 以前取 daily[-2]：新浪当天这一根收盘之后才放，日线最后一根本来就是昨天的——比的是两个交易日前的持仓
    # （2026-12-12 休市时对账：PTA 写「-8,995 手」，比的是 12-10 的持仓；玉米写 +88,341，比昨收是 +15,695）。
    # 换月那天行情和日线不是同一个合约，不比；和昨收差过 25% 的也当坏数弃用。
    # 全品种合计不分合约，没有换月那回事：今天各月份合约的持仓加起来，比昨天走完的合计
    oi_now = _f(quote.get("position"))
    if tot_res is not None:
        oi_ref, series, same = _f(tot.get("position")), tot_res[0], True
    else:
        oi_ref, series, same = oi_now, daily, False
    oi_chg_today = None
    if oi_ref is not None:
        day = _quote_day(quote)
        if day:
            base = _completed_daily(series, day)
            prev_holds = [_f(r.get("hold")) for r in base[-1:]]
            same = bool(base) and (tot_res is not None or _same_contract(base[-1].get("settle"), quote.get("prev_settle")))
        else:
            prev_holds = [_f(r.get("hold")) for r in series[-3:-1]]     # 行情里没有日期（测试、回放）：照旧
            same = True
        prev_holds = [h for h in prev_holds if h is not None]
        if prev_holds and same and prev_holds[-1] > 0 and abs(oi_ref / prev_holds[-1] - 1) <= 0.25:
            oi_chg_today = round(oi_ref - prev_holds[-1])

    parties = {
        "industry": _party_industry(ts, fund),
        "institution": _party_institution(ts, cap, intra),
        "speculator": _party_speculator(ts, intra),
        "retail": _party_retail(regime_key, play, ts, cap, intra),
    }

    fm = FORCE_MOTIVES.get(regime_key, {})
    # 趋势下行里 5 日是减仓下行：收割链换成出清的写法（默认那条写的是「增仓下压」，和页面上的「5 日持仓」对不上）
    cut = regime_key == "趋势下行" and cap.get("state5") == "减仓下行"
    harvest_chain = fm.get("chain_cut", "") if cut and fm.get("chain_cut") else fm.get("chain", "")
    cyc = cycle_stage(ts, cap)
    traps = detect_traps(minute, ts, cap, intra, regime_key)

    follow_map = {
        "增仓上行": "资金方向偏多——顺应多头，回调企稳做多",
        "增仓下行": "资金方向偏空——顺应空头，反弹衰竭做空",
        "减仓上行": "涨势缺真金——只持有不顺势加仓，不追高",
        "减仓下行": "跌势近尾声但未反转——空头锁利、多头等出清信号",
    }
    follow = follow_map.get(cap.get("state5"), "资金方向不明——降低频率，等持仓量表态")

    # 警告分层：先具体陷阱（有价位有时间的），后阶段泛化警告
    trap_warn_ids = {"sweep_low", "sweep_high", "fake_break_up", "fake_break_down", "double_kill", "tail_reversal", "crowded"}
    trap_warnings = [f"{t['name']}：{t['evidence']}——{t['note']}" for t in traps if t["type"] in trap_warn_ids]
    warnings = (trap_warnings + _warnings(regime_key, ts, cap, intra))[:5]

    snap = {
        "symbol": symbol,
        "name": name or "",
        "last": _f(quote.get("last")),
        "change_pct": _f(quote.get("change_pct")),
        "position": oi_now,
        "oi_chg_today": oi_chg_today,
        # 正在换月：行情（和分钟线）已经是新合约，连续合约的日线还是老合约的——当天这一根没接，价格那一部分按主连算的读数还是老合约的
        "roll": rolled,
        # 价格的读数含不含今天盘中：按合约自己的日线算时看那一份（换月那天主连接不上、合约自己的接得上）
        "live_bar": bool(own[-1].get("live")) if own is not None else bool(live),
        # 价格的读数是不是按主力合约自己的日线算的；连续合约最近几根走完的日线是现在这个合约的（None = 不知道）
        "price_own": own is not None,
        "roll_bars": roll_bars,
        # 持仓、成交的读数是不是按全品种所有月份合约合计算的（capital.total 同一个意思）；今天盘中合计的持仓
        "oi_total": tot_res is not None,
        # 今天盘中的全品种合计持仓（oi_total 为假时调用方给了也只是记一笔，没拿来算）
        "position_total": _f(tot.get("position")) if tot else None,
        # 主力之外最大的那个月份合约，此刻的持仓是主力的几成（调用方从各月份合约的行情里算，放在 tot["next_share"]；None = 不知道）。
        # 日内的持仓变化还是主力合约自己的（分钟线只有它一个合约的），这个数大的时候它的增减仓里带着移仓
        "second_share": _f(tot.get("next_share")) if tot else None,
        "intra_pair": bool(minute2),                 # 日内的持仓变化是「主力 + 次主力」两个合约一起算的
        "second_code": (tot or {}).get("next_code") if minute2 else None,
        "volume": _f(quote.get("volume")),
        "time": quote.get("time", ""),
        "regime": {"key": regime_key, "label": play["label"], "desc": play["desc"]},
        "cycle": cyc,
        "traps": traps,
        "trend": ts,
        "capital": cap,
        "intraday": intra,
        "parties": parties,
        "playbook": {
            "main_force": play["main_force"],
            "force_motive": fm.get("motive", ""),
            "harvest_chain": harvest_chain,
            "fantasy": play["fantasy"],
            "follow": play["follow"],
            "risk": play.get("desc", ""),
        },
        "follow": follow,
        "warnings": warnings,
        "ts": None,  # 由调用方填
    }
    # 一句话结论
    pct = ts.get("pct60")
    snap["conclusion"] = (
        f"{play['label']}（60日{pct:.0f}%分位）"
        f"{'，' + cap['state5'] if cap.get('state5') else ''}"
        f"，{cyc['stage']}——散户陷阱指数 {parties['retail']['trap_risk']}/100，{follow}"
    )
    return snap


def to_context_text(snap: dict) -> str:
    """快照 → AI 上下文文字（紧凑、数值化）"""
    s = snap
    t, cap, intra = s["trend"], s["capital"], s["intraday"]
    lines = [
        f"【{s['symbol']}（{s['name']}）心理博弈快照（{s.get('time', '')}）】",
        f"- 行情阶段：{s['regime']['label']}——{s['regime']['desc']}",
        f"- 现价 {s['last']}（{s['change_pct']:+.2f}%），60日区间 {t.get('lo60')}~{t.get('hi60')}"
        f"（{t.get('pct60')}% 分位）；5日 {t.get('chg5') or 0:+.2f}% / 20日 {t.get('chg20') or 0:+.2f}%；"
        f"大势偏向：{ {'up': '上行', 'down': '下行', 'flat': '震荡'}[t.get('bias', 'flat')] }（20日中枢 {t.get('ma20')}）",
        f"- 资金博弈（日线）：{cap.get('state5') or '数据不足'}；20日持仓 {cap.get('oi_trend20') or 0:+.1f}%；"
        f"量能 {cap.get('vol_ratio') or 0}× 60日均量；资金评分 {cap['score']:+d}（{cap['bias']}）",
    ]
    if s.get("price_own") and s.get("roll_bars") is not None and s["roll_bars"] <= 60:
        lines.insert(3, "- 口径：价格的读数按主力合约自己的日线算（主连的日线 {} 个交易日前换成现在这个合约，带着两个合约的价差）{}".format(
            s["roll_bars"],
            "；持仓、成交按全品种所有月份合约合计" if s.get("oi_total")
            else "；持仓、成交按主连" + ("，换月中：这一节还是老合约的、今天这一根没接" if s.get("roll") else "")))
    elif s.get("oi_total"):
        lines.insert(3, "- 口径：持仓、成交的读数按全品种所有月份合约合计算")
    for f in cap.get("factors", [])[:4]:
        lines.append(f"  - {f}")
    if intra.get("day_high"):
        lines.append(
            f"- 日内结构：区间 {intra['day_low']}~{intra['day_high']}（{intra.get('pos_pct')}% 分位），"
            f"VWAP {intra.get('vwap')}（偏离 {intra.get('vwap_dev') or 0:+.2f}%）；"
            f"15分 {intra.get('chg15m') or 0:+.2f}%，持仓15分 {intra.get('pos_chg15') or 0:+.0f}"
            f"（{intra.get('state') or '数据不足'}）；量能 {intra.get('vol_ratio') or 0}× 日内均量"
        )
        sh = s.get("second_share")
        if s.get("intra_pair") and s.get("second_code"):
            how = f"（它的持仓已有主力的 {sh * 100:.0f}%）" if sh is not None else ""
            lines.append(f"- 日内的持仓变化是主力和次主力 {s['second_code']} 两个合约加起来的{how}：两者之间的移仓抵掉了，别的月份合约没算")
        elif sh is not None and sh >= 0.35:
            lines.append(f"- 日内的持仓变化是主力合约自己的：主力之外最大的月份合约持仓已有它的 {sh * 100:.0f}%，它的增减仓里带着移仓")
    oi_t = s.get("oi_chg_today")
    if oi_t is not None:
        now = s.get("position_total") if s.get("oi_total") else s.get("position")
        lines.append(f"- 今日持仓较昨收 {oi_t:+,.0f} 手（全品种现 {now:,.0f}）" if s.get("oi_total")
                     else f"- 今日持仓较昨收 {oi_t:+,.0f} 手（现 {now:,.0f}）")
    p = s["parties"]
    lines.append(
        f"- 四方推断：产业[{p['industry']['stance']}]（{p['industry']['evidence']}）；"
        f"主力[{p['institution']['stance']}]（{p['institution']['evidence']}→{p['institution']['intent']}）；"
        f"投机[{p['speculator']['stance']}]（{p['speculator']['evidence']}）"
    )
    r = p["retail"]
    nature_txt = "；".join(n["text"] for n in (r.get("nature") or [])[:3])
    lines.append(
        f"- 散户画像：{r['stance']}，陷阱指数 {r['trap_risk']}/100；典型想法：{' / '.join(r['thinking'][:2])}；"
        f"可能操作：{' / '.join(r['actions'][:2])}"
        + (f"\n  激活的人性定律：{nature_txt}" if nature_txt else "")
    )
    lines.append(f"- 博弈周期：{s['cycle']['stage']}——{s['cycle']['desc']}")
    if s["playbook"].get("force_motive"):
        lines.append(f"- 主力动机：{s['playbook']['force_motive']}\n  收割链：{s['playbook']['harvest_chain']}")
    if s.get("traps"):
        for t in s["traps"]:
            lines.append(f"- 陷阱[{t['name']}]：{t['evidence']} → {t['note']}")
    lines.append(f"- 主力剧本：{s['playbook']['main_force']}")
    lines.append(f"- 程序结论：{s['conclusion']}")
    if s.get("warnings"):
        lines.append("- 程序警告：" + "；".join(s["warnings"]))
    return "\n".join(lines)
