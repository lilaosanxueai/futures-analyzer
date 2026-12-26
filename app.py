"""期货心理博弈分析助手 - 后端服务

世界观：价格由四方资金博弈决定——产业（套保）、主力（机构）、投机（热钱）、散户（情绪）。
本应用不做技术指标分析、不做资讯聚合，只回答四个问题：
  1. 四方资金现在各自在做什么（用价、量、持仓推断）？
  2. 散户此刻在想什么、可能怎么操作？
  3. 主力会怎么利用散户的情绪？
  4. 作为散户，如何顺应大势、顺应资金方向，而不是成为对手盘的流动性？

数据来源：AkShare / 新浪行情（价格+成交量+持仓量），免费、约 3~5 秒延迟，仅供研究参考。
AI 对话：OpenAI 兼容接口（智谱 GLM / DeepSeek / 自定义端点），Key 保存在本机 config.json。
"""

import asyncio
import json
import os
import re
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from datetime import datetime, timedelta
from functools import partial
from pathlib import Path
from typing import Optional

import akshare as ak
import httpx
from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

import psychology as psy
import spotbasis

import socket as _socket

# 连新浪优先走 IPv4、IPv6 兜底。这台机器上新浪行情的 IPv6 路由时好时坏（2026-12-21 晚实测：只走 IPv6 四次里两次读超时，只走 IPv4 每次 0.2 秒；
# 开机后头几分钟 httpx 连着三次连不上——一份快照算了 45~130 秒，各月份合约的行情拿不到，读数掉回主连的口径）。系统默认把 IPv6 排在前面，
# 它一坏，每个新连接都先白等一个超时才换 IPv4。requests、urllib、asyncio、httpx 都是从 socket.getaddrinfo 拿地址、挨个试的，所以只改这里就都管用；
# 只有 IPv6 的网络（解析不出 IPv4 地址）不受影响
_getaddrinfo_system = _socket.getaddrinfo


def _getaddrinfo_ipv4_first(host, port, family=0, type=0, proto=0, flags=0):
    res = _getaddrinfo_system(host, port, family, type, proto, flags)
    return sorted(res, key=lambda a: 0 if a[0] == _socket.AF_INET else 1)


_socket.getaddrinfo = _getaddrinfo_ipv4_first

try:  # 生意社基差表里的中文商品名 → 品种代码，用的是 akshare 自带的那张对照表
    from akshare.futures.symbol_var import chinese_to_english
except Exception:  # akshare 改了内部路径时：认不出名字 → 整张表都跳过 → 基差拿不到，但不影响别的
    chinese_to_english = None

try:
    from pypinyin import Style, lazy_pinyin

    def _py_initials(name: str) -> str:
        return "".join(lazy_pinyin(name, style=Style.FIRST_LETTER))

    def _py_full(name: str) -> str:
        return "".join(lazy_pinyin(name))
except ImportError:  # 未安装 pypinyin 时拼音搜索自动降级
    def _py_initials(name: str) -> str:
        return ""

    def _py_full(name: str) -> str:
        return ""

BASE_DIR = Path(__file__).resolve().parent
CONFIG_FILE = BASE_DIR / "config.json"

PROVIDERS = {
    "zhipu": {
        "label": "智谱 GLM",
        "base_url": "https://open.bigmodel.cn/api/paas/v4",
        "default_model": "glm-4-flash",
    },
    "deepseek": {
        "label": "DeepSeek",
        "base_url": "https://api.deepseek.com",
        "default_model": "deepseek-flash",
    },
    "custom": {
        "label": "自定义 / Coding Plan",
        "base_url": "",  # 由设置页填写（Coding Plan 等 OpenAI 兼容端点）
        # 兜底链用的默认模型——必须选端点分组真实供应的（2026-11-01 实测 new.bi
        # New.bi-Codex 组仅 gpt-6.1-sol/gpt-5.6-terra/gpt-5.6-sol/codex-auto-review 可用；
        # 曾因默认 glm-5 致回退必 503；可用 config.custom_model 覆盖）
        "default_model": "gpt-6.1-sol",
    },
}


def provider_base_url(cfg: dict, provider: str) -> str:
    """自定义服务商的接口地址从配置读取；返回空串由调用方统一报错"""
    if provider == "custom":
        return str(cfg.get("custom_base_url") or "").strip().rstrip("/")
    return PROVIDERS[provider]["base_url"]


_PROVIDER_HARD_CODES = (401, 402, 429)  # 认证/欠费/限流——换服务商可解，触发兜底

# 熔断降级：连续 2 次硬错误的服务商 10 分钟内排到候选末尾（仍可兜底，不再每次先撞墙）
_provider_health: dict[str, dict] = {}


def _note_provider_fail(provider: str) -> None:
    import time as _t
    h = _provider_health.setdefault(provider, {"fails": 0, "until": 0.0})
    h["fails"] += 1
    if h["fails"] >= 2:
        h["until"] = _t.monotonic() + 600


def _note_provider_ok(provider: str) -> None:
    _provider_health.pop(provider, None)


def _provider_demoted(provider: str) -> bool:
    import time as _t
    h = _provider_health.get(provider)
    return bool(h and h["until"] > _t.monotonic())


def _is_provider_hard_error(resp) -> bool:
    if getattr(resp, "status_code", 0) in _PROVIDER_HARD_CODES:
        return True
    return resp.status_code == 403 and "balance" in resp.text.lower()


def _llm_candidates(cfg: dict) -> list[dict]:
    """LLM 调用候选（含兜底）：当前服务商在前，其余已存 Key 的按序在后。"""
    active = cfg["provider"] if cfg["provider"] in PROVIDERS else "zhipu"
    out = []
    for p in [active] + [x for x in PROVIDERS if x != active]:
        key = cfg["api_keys"].get(p)
        url = provider_base_url(cfg, p)
        if not key or not url:
            continue
        if p == active:
            model = cfg["model"] or PROVIDERS[p]["default_model"]
        elif p == "custom":
            model = str(cfg.get("custom_model") or "").strip() or PROVIDERS[p]["default_model"]
        else:
            model = PROVIDERS[p]["default_model"]
        out.append({"provider": p, "base_url": url, "api_key": key, "model": model})
    out.sort(key=lambda c: _provider_demoted(c["provider"]))  # 稳定排序：被熔断的沉底
    return out

# 各模型最大输出 tokens（按模型名片段匹配；未知模型用默认值，超限时自动降级）
MODEL_MAX_OUTPUT = [
    ("deepseek-reasoner", 65536),
    ("deepseek", 8192),
    ("glm-5", 16384),
    ("glm-4-flash", 4095),
    ("glm-4", 4095),
    ("glm", 8192),
]
DEFAULT_MAX_OUTPUT = 8192


def max_output_for(model: str) -> int:
    m = (model or "").lower()
    for frag, v in MODEL_MAX_OUTPUT:
        if frag in m:
            return v
    return DEFAULT_MAX_OUTPUT

DEFAULT_CONFIG = {
    "provider": "zhipu",
    "model": PROVIDERS["zhipu"]["default_model"],
    "custom_base_url": "",
    "api_keys": {},
    "feishu": {},    # 飞书：{app_id, app_secret, doc_title, doc_id, webhook_url}
    "monitor": {
        "enabled": True,
        "sensitivity": 1.0,          # 阈值倍率：0.5 灵敏 / 1 标准 / 2 迟钝
        "focus": ["SC0", "AU0"],
    },
    "auto_sim": {
        "enabled": False,            # 自动模拟引擎（日内高频·纯规则）
    },
    "ths_sync": {
        "scan": False,               # 期货通盯屏：交易时段每 60s UIA 直读
        "mirror": False,             # 持仓差分镜像落账（只动 ths-sync 单）
    },
    "ths_symbol_map": {},            # THS 品种代码/名称映射（扫描时自动更新，持久化）
    "ths_allowlist": [],             # THS 同步品种白名单（前缀，空=全部接收）——过滤扫描页面里混入的非自选品种
    "remote_access": {               # 手机远程（同 WiFi）：开启后绑 0.0.0.0，非本机请求必须带 token
        "enabled": False,
        "token": "",
    },
    # 风控参数（诊断引擎的预警阈值，用户按自身账户设定，AI 不代定）
    "discipline": {
        "account_size": 0.0,       # 账户权益（0=未设置，风险类检查跳过）
        "risk_per_trade": 1.0,     # 单笔风险上限（总资金%）
        "max_total_risk": 3.0,     # 组合总风险上限（总资金%，全部持仓满打亏损之和）
        "daily_stop": 3.0,         # 日内止损线（总资金%，达到即当日停手）
        "daily_max_trades": 3,     # 日内开仓次数上限
        "cooling_min": 30,         # 亏损后的冷静等待期（分钟）
        "universe": [],            # 自选品种池（空 = 不限制）
    },
}

# 合约乘数（元/点/手），用于风险金额估算与仓位预警。⚠ 下面几处取值写的是 .get(前缀, 10)：没收录的品种会被悄悄按 10 算，
# 所以新品种上线要记得补进来（test_sessions.py 会查电脑版认识的品种是否都在表里）。2026-12-06 拿各品种合约页的「交易单位」
# 逐个核过（表里现在 70 个，和夜盘表是同一批品种）：碳酸锂 1 吨/手（原写 5）、烧碱 30 吨/手（原写 20），并补上原来没收录的国际铜 / 纸浆 /
# 鸡蛋 / 生猪 / PX / 短纤 / 瓶片 / 棉纱 / 线材。工业硅 5 吨、锰硅 5 吨（新浪页面没给数，查的是交易所合约）。
# 金融期货和集运指数是「每点多少钱」：IF/IH 300、IC/IM 200（中金所合约表）；国债 = 面值 ÷ 100（T/TF/TL 100 万 → 10000，
# TS 200 万 → 20000）；EC 每点 50 元（上期所标准合约页的「合约乘数」）。
CONTRACT_MULTIPLIER: dict[str, float] = {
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

# 高相关品种组（同向持仓 = 隐形杠杆，诊断引擎合并预警）
CORR_GROUPS = {
    "原油系化工": {"MA", "TA", "V", "SC", "PG", "FU", "BU", "EB", "EG", "LU", "NR", "PP", "L"},
    "黑色系": {"RB", "HC", "I", "J", "JM", "SF", "SM"},
    "贵金属": {"AU", "AG"},
    "有色": {"CU", "AL", "ZN", "NI", "PB", "SN", "SS"},
    "油脂油料": {"M", "Y", "P", "OI", "RM"},
}

# 逆资金方向判定的"空头进攻"阶段（此阶段做多 = 与新空资金对赌）
_BEAR_REGIMES = {"趋势下行", "低位阴跌", "低位恐慌"}
_BEAR_CAPITAL = {"增仓下行"}


_cfg_cache: dict = {"mtime": None, "cfg": None}


def load_config() -> dict:
    """读取配置。高频调用（监控/诊断/LLM 每次都读）——按文件 mtime 缓存已解析结果，
    命中时返回深拷贝（调用方会修改后回存，不能共享引用）；save_config 落盘改变 mtime 自动失效。"""
    global _cfg_cache
    try:
        mtime = CONFIG_FILE.stat().st_mtime_ns
    except OSError:
        mtime = None
    if _cfg_cache["cfg"] is not None and _cfg_cache["mtime"] == mtime:
        return json.loads(json.dumps(_cfg_cache["cfg"]))
    cfg = json.loads(json.dumps(DEFAULT_CONFIG))  # 深拷贝默认值
    if CONFIG_FILE.exists():
        try:
            saved = json.loads(CONFIG_FILE.read_text(encoding="utf-8"))
            cfg.update({k: saved[k] for k in cfg if k in saved and not isinstance(cfg[k], dict)})
            for k in cfg:
                if isinstance(cfg[k], dict) and isinstance(saved.get(k), dict):
                    cfg[k].update(saved[k])
            if saved.get("api_key") and not cfg["api_keys"].get(cfg["provider"]):
                cfg["api_keys"][cfg["provider"]] = saved["api_key"]
        except Exception:
            pass
    cfg.setdefault("api_keys", {})
    _cfg_cache["mtime"] = mtime
    _cfg_cache["cfg"] = json.loads(json.dumps(cfg))
    return cfg


def save_config(cfg: dict) -> None:
    CONFIG_FILE.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), encoding="utf-8")


# ---------------------------------------------------------------- AkShare 单线程网关

# AkShare 依赖 py_mini_racer（V8 引擎），其内存分区只允许初始化一次：
# 多线程同时首次调用会直接 abort 整个进程；且 V8 实例绑定创建它的线程，
# 后续在其他线程复用会挂起。因此所有调用固定走同一个专属线程。
# 新浪接口偶发断连/无限挂起：超时或连接错误时丢弃旧线程换新线程并重试，
# 避免一个挂起的请求把串行队列整个堵死。
_AK_CALL_TIMEOUT = 18.0
_AK_MAX_TRIES = 2
_AK_EXECUTOR = ThreadPoolExecutor(max_workers=1, thread_name_prefix="akshare")
# 数据源熔断降温：连续超时说明源已劣化，停发新请求 90s 让遗留线程自然结束
_ak_degrade = {"fails": 0, "until": 0.0}
_AK_DEGRADE_PAUSE = 90.0
_AK_DEGRADE_THRESHOLD = 3


async def call_ak(func, *args, probe: bool = False, **kwargs):
    """probe=True：健康探测专用——失败不计数、不触发/延长熔断（观测不应反过来加重故障）"""
    global _AK_EXECUTOR
    loop = asyncio.get_running_loop()
    if loop.time() < _ak_degrade["until"]:
        raise TimeoutError("数据源限流降温中（连续超时自动暂停约 90 秒），稍后自动恢复")
    last_err = None
    for attempt in range(1 if probe else _AK_MAX_TRIES):
        try:
            fut = loop.run_in_executor(_AK_EXECUTOR, partial(func, *args, **kwargs))
            result = await asyncio.wait_for(fut, timeout=_AK_CALL_TIMEOUT)
            if not probe:
                _ak_degrade["fails"] = 0
            return result
        except (asyncio.TimeoutError, OSError) as e:
            last_err = e
            if not probe:
                _ak_degrade["fails"] += 1
                if _ak_degrade["fails"] >= _AK_DEGRADE_THRESHOLD:
                    _ak_degrade["until"] = loop.time() + _AK_DEGRADE_PAUSE
                    _ak_degrade["fails"] = 0
            _AK_EXECUTOR = ThreadPoolExecutor(max_workers=1, thread_name_prefix="akshare")
            if attempt + 1 < _AK_MAX_TRIES:
                await asyncio.sleep(1.0 + attempt)
    raise last_err


# 侧路执行器：给不依赖 V8 的纯 requests+pandas 接口用（新闻快讯/东财搜索）。
# 必须与主队列隔离——否则页面加载时的要闻轮询会排在品种目录前面把下拉框堵空，
# 新闻源超时还会连累共享熔断，让目录接口快速失败。
_SIDE_EXECUTOR = ThreadPoolExecutor(max_workers=4, thread_name_prefix="ak-side")


async def _call_ak_side(func, *args, timeout: float = 15.0, **kwargs):
    """非 V8 依赖的 AkShare 调用：独立线程池、不重试、不触发熔断，失败交由调用方负缓存兜底"""
    loop = asyncio.get_running_loop()
    fut = loop.run_in_executor(_SIDE_EXECUTOR, partial(func, *args, **kwargs))
    return await asyncio.wait_for(fut, timeout=timeout)


# ---------------------------------------------------------------- 期货通盯屏同步（UIA 直读——不截图、不依赖视觉API、不怕遮挡）

THS_SYNC: dict = {"enabled": False, "mirror": False, "last": None, "quotes": [],
                  "positions": [], "log": []}


_APP_LOG_FILE = BASE_DIR / "app.log"
_APP_LOG_LAST = {"msg": None}


def _ths_log(msg: str) -> None:
    """In-memory ring (30 lines, dies with the process) + persistent app.log.
    The ring alone made "did the brief / the report card ever run?" unanswerable after a restart.
    Consecutive repeats are collapsed (the per-minute "读取失败" lines)."""
    THS_SYNC["log"] = ([f"{datetime.now().strftime('%H:%M:%S')} {msg}"] + THS_SYNC["log"])[:30]
    if msg == _APP_LOG_LAST["msg"]:
        return
    _APP_LOG_LAST["msg"] = msg
    try:
        if _APP_LOG_FILE.exists() and _APP_LOG_FILE.stat().st_size > 2 * 1024 * 1024:
            _APP_LOG_FILE.replace(BASE_DIR / "app_old.log")
        with _APP_LOG_FILE.open("a", encoding="utf-8") as f:
            f.write(f"{datetime.now().strftime('%Y-%m-%d %H:%M:%S')} {msg}\n")
    except OSError:
        pass  # logging must never break the caller


def _ths_hwnd() -> Optional[int]:
    """找期货通主窗口（标题含'期货通'的可见顶层窗口）"""
    import ctypes
    from ctypes import wintypes
    user32 = ctypes.windll.user32
    WNDENUMPROC = ctypes.WINFUNCTYPE(ctypes.c_bool, wintypes.HWND, wintypes.LPARAM)
    hits = []

    def cb(hwnd, _):
        if user32.IsWindowVisible(hwnd):
            n = user32.GetWindowTextLengthW(hwnd)
            if n > 0:
                buf = ctypes.create_unicode_buffer(n + 1)
                user32.GetWindowTextW(hwnd, buf, n + 1)
                if "期货通" in buf.value:
                    hits.append(hwnd)
        return True

    user32.EnumWindows(WNDENUMPROC(cb), 0)
    return hits[0] if hits else None


def _ths_uia_texts(hwnd: int) -> list[str]:
    """在独立线程里遍历期货通 UIA 树取全部文本（COM 需线程内初始化）"""
    import comtypes
    import comtypes.client
    comtypes.CoInitialize()
    try:
        comtypes.client.GetModule("UIAutomationCore.dll")
        from comtypes.gen.UIAutomationClient import CUIAutomation, IUIAutomation
        uia = comtypes.client.CreateObject(CUIAutomation, interface=IUIAutomation)
        el = uia.ElementFromHandle(hwnd)
        walker = uia.RawViewWalker
        out: list[str] = []
        cnt = 0

        def walk(node, depth):
            nonlocal cnt
            cnt += 1
            if cnt > 6000 or depth > 18:
                return
            try:
                ch = walker.GetFirstChildElement(node)
            except Exception:
                return
            while ch is not None:
                try:
                    name = (ch.CurrentName or "").strip()
                    if name:
                        out.append(name)
                    walk(ch, depth + 1)
                    ch = walker.GetNextSiblingElement(ch)
                except Exception:
                    break

        import sys
        sys.setrecursionlimit(20000)
        walk(el, 0)
        return out
    finally:
        comtypes.CoUninitialize()


def _ths_fills_deep_collect() -> dict:
    """成交深采（用户手动触发或收盘自动，约 10-20 秒，会短暂接管鼠标/键盘/前台）：
    恢复窗口 → 坐标点击「成交」页签 → 点击首行获焦 → PageUp/Home 翻页逐屏采集
    → 点回「持仓」→ 若原为最小化则重新最小化。返回全部成交行。
    ★ 全程置位 _THS_DEEP_COLLECTING：盯屏循环在此期间停摆，防止面板被切走的
    瞬间持仓从树里消失、盾把活持仓误判成平仓。"""
    import comtypes
    import comtypes.client
    import ctypes
    from ctypes import wintypes

    hwnd = _ths_hwnd()
    if not hwnd:
        return {"ok": False, "err": "没找到期货通窗口"}
    user32 = ctypes.windll.user32
    was_min = bool(user32.IsIconic(hwnd))
    prev_fg = user32.GetForegroundWindow()
    comtypes.CoInitialize()
    fills_all: dict[str, dict] = {}
    _THS_DEEP_COLLECTING["on"] = True   # ★ 盯屏循环让路（防活持仓被误判平仓）
    try:
        comtypes.client.GetModule("UIAutomationCore.dll")
        from comtypes.gen.UIAutomationClient import CUIAutomation, IUIAutomation
        uia = comtypes.client.CreateObject(CUIAutomation, interface=IUIAutomation)
        root = uia.ElementFromHandle(hwnd)
        walker = uia.RawViewWalker
        import sys
        sys.setrecursionlimit(20000)

        def collect():
            texts, anchor, first_row, tab_fill, tab_pos = [], None, None, None, None
            def walk(node, depth):
                nonlocal anchor, first_row, tab_fill, tab_pos
                try:
                    name = (node.CurrentName or "").strip()
                    if name:
                        texts.append(name)
                        if name == "平仓盈亏(逐笔)" and anchor is None:
                            anchor = node
                        elif name == "System.Data.DataRowView" and first_row is None and anchor:
                            first_row = node
                        elif name == "成交" and tab_fill is None:
                            tab_fill = node
                        elif name == "持仓" and tab_pos is None:
                            tab_pos = node
                except Exception:
                    pass
                try:
                    ch = walker.GetFirstChildElement(node)
                    while ch is not None:
                        walk(ch, depth + 1)
                        ch = walker.GetNextSiblingElement(ch)
                except Exception:
                    pass
            walk(root, 0)
            return texts, anchor, first_row, tab_fill, tab_pos

        def click_center(el):
            r = el.CurrentBoundingRectangle
            if r.right - r.left <= 0:
                return False
            user32.SetCursorPos((r.left + r.right) // 2, (r.top + r.bottom) // 2)
            time.sleep(0.12)
            user32.mouse_event(0x0002, 0, 0, 0, 0)
            user32.mouse_event(0x0004, 0, 0, 0, 0)
            return True

        def snap():
            ts, anchor, first_row, _, _2 = collect()
            if anchor is None:
                return None
            for f in _ths_parse_fills(ts):
                fills_all.setdefault(f["id"], f)
            return first_row

        # ① 恢复 + 前台（ALT 键绕过前台锁）
        if was_min:
            user32.ShowWindow(hwnd, 9)  # SW_RESTORE
            time.sleep(0.7)
        user32.keybd_event(0x12, 0, 0, 0)          # VK_MENU down
        user32.keybd_event(0x12, 0, 0x0002, 0)     # up
        user32.SetForegroundWindow(hwnd)
        time.sleep(0.5)

        # ② 不在成交页 → 点「成交」页签
        _, anchor, _, tab_fill, _ = collect()
        if anchor is None:
            if tab_fill is None:
                return {"ok": False, "err": "树中找不到「成交」页签", "fills": list(fills_all.values())}
            click_center(tab_fill)
            time.sleep(1.2)

        # ③ 点击首行获焦 → 翻页采集
        fr = snap()
        if fr is not None:
            click_center(fr)
            time.sleep(0.35)
            KEYUP = 0x0002
            def press(vk):
                user32.keybd_event(vk, 0, 0, 0)
                user32.keybd_event(vk, 0, KEYUP, 0)
                time.sleep(0.3)
            for i in range(10):
                before = len(fills_all)
                press(0x21)   # PageUp（更早的成交）
                snap()
                if len(fills_all) == before and i >= 2:
                    break
            press(0x24)       # Home 到顶
            snap()
            press(0x23)       # End 到底（最新）
            snap()

        # ④ 点回「持仓」页签（盾要读持仓）
        _, anchor2, _, _, tab_pos = collect()
        if anchor2 is not None and tab_pos is not None:
            click_center(tab_pos)
            time.sleep(0.6)
        return {"ok": True, "fills": list(fills_all.values())}
    except Exception as e:
        return {"ok": False, "err": f"{type(e).__name__}: {e}", "fills": list(fills_all.values())}
    finally:
        try:
            if was_min:
                user32.ShowWindow(hwnd, 6)  # SW_MINIMIZE 还原用户原状态
            if prev_fg and prev_fg != hwnd:
                user32.SetForegroundWindow(prev_fg)
        except Exception:
            pass
        _THS_DEEP_COLLECTING["on"] = False  # 解除让路
        comtypes.CoUninitialize()


def _ths_num(s: str) -> Optional[float]:
    try:
        return float(str(s).replace(",", ""))
    except (TypeError, ValueError):
        return None


def _ths_parse(texts: list[str]) -> tuple[list[dict], list[dict]]:
    """UIA 文本流 → (自选/报价条目, 持仓行)。
    报价条目结构（已验证）：名称2701 / 主力 / 代码2701 / 价格 / ±涨跌%。
    持仓行：交易页激活后才进树——待 /api/ths-sync/sample 采样校准提取规则。"""
    quotes = []
    # 品种前缀 → 中文名（兜底：PTA/PVC 等在 THS 树中无中文字符）
    _PREFIX_CN = {
        "TA": "PTA", "V": "PVC", "PP": "聚丙烯", "EG": "乙二醇", "SA": "纯碱",
        "RB": "螺纹钢", "HC": "热卷", "MA": "甲醇", "M": "豆粕", "RM": "菜粕",
        "C": "玉米", "A": "豆一", "FG": "玻璃", "SC": "原油", "I": "铁矿石",
        "SR": "白糖", "Y": "豆油", "P": "棕榈油", "AU": "黄金", "AG": "白银",
        "CU": "铜", "AL": "铝", "ZN": "锌", "NI": "镍", "BU": "沥青", "FU": "燃油",
    }
    for i, t in enumerate(texts):
        if re.fullmatch(r"[A-Za-z]{1,2}\d{3,4}", t or ""):
            price = _ths_num(texts[i + 1]) if i + 1 < len(texts) else None
            chg = None
            if i + 2 < len(texts) and texts[i + 2].endswith("%"):
                chg = _ths_num(texts[i + 2].rstrip("%"))
            if price is not None and price > 0:
                # ★ 名称提取：往回找第一个含中文的 token（跳过"主力"等标签）
                name = ""
                for j in range(i - 1, max(i - 5, -1), -1):
                    prev = texts[j] or ""
                    if re.search(r"[\u4e00-\u9fff]", prev) and prev not in ("主力", "连续", "指数", "延时", "自定义"):
                        name = prev
                        break
                if not name:
                    # 兜底：前缀 → 静态中文名 + 月份
                    m2 = re.match(r"^([A-Za-z]{1,2})(\d{3,4})$", t)
                    if m2 and m2.group(1).upper() in _PREFIX_CN:
                        name = f"{_PREFIX_CN[m2.group(1).upper()]}{m2.group(2)}"
                quotes.append({"code": t.upper(), "name": name, "price": price, "chg_pct": chg})
    # ★ 去重：同代码取名称更长的（真名 > 误抓文本/空名），且过滤垃圾名（<2字或不含数字）
    seen: dict[str, dict] = {}
    for q in quotes:
        code = q["code"]
        name = q.get("name", "")
        # 过滤垃圾名（"吗？"等误抓）：必须 ≥3 字或含数字月份
        if name and len(name) < 3 and not any(c.isdigit() for c in name):
            q["name"] = ""
        if code not in seen or len(q.get("name", "")) > len(seen[code].get("name", "")):
            seen[code] = q
    quotes = list(seen.values())
    positions: list[dict] = []
    # 持仓行提取（2026-11-02 夜盘实弹校准）：
    # 实测 UIA 数据流：c2701 → [条,止,止,不活跃,临期,末日,套(状态标签×7)] → 多|空 → 总仓 → 可用 → 今仓 → 今可用 → 开仓均价 → 价差 → 浮盈 → 浮盈% → 价值 → 保证金 → ...
    # 搜索窗口 12（跨过状态标签找方向），找到方向后按固定列序取数
    seen_pos: set = set()
    for i, t in enumerate(texts):
        if not re.fullmatch(r"[A-Za-z]{1,2}\d{3,4}", t or ""):
            continue
        # 排除行情区的代码（行情区代码后面跟的是 价格/百分比，不是方向 token）
        window = texts[i + 1:i + 20]  # 20 个窗口：覆盖状态标签×7 + 方向×2 + 8列×2 = 25（够用）
        dir_idx = None
        dir_ = None
        for k, w in enumerate(window):
            if w == "多":
                dir_idx, dir_ = k, "long"
                break
            if w == "空":
                dir_idx, dir_ = k, "short"
                break
            if w in ("买持", "买开"):
                dir_idx, dir_ = k, "long"
                break
            if w in ("卖持", "卖开"):
                dir_idx, dir_ = k, "short"
                break
        if dir_ is None:
            continue  # 行情行：代码后无方向 token
        key = (t.upper(), dir_)
        if key in seen_pos:
            continue
        # UIA 值成对出现（DataItem + 内嵌Text 各一次）→ 每列占 2 个 token 位
        # 方向后跳过重复方向 token，然后每列 ×2：
        # 总仓=+2 可用=+4 今仓=+6 今可用=+8 开仓均价=+10 价差=+12 浮盈=+14
        def _at(off):
            j = dir_idx + 1 + off  # +1 跳过重复的方向 token
            return _ths_num(texts[i + 1 + j]) if (i + 1 + j) < len(texts) else None
        lots = _at(2)                # 总仓（+2 = 跳过方向dup + 总仓first）
        avg_entry = _at(10)          # 开仓均价
        pts_direct = _at(12)         # 盈利价差——THS 原生【点数】列
        float_yuan = _at(14)         # 逐笔浮盈——THS【金额(元)】列
        _mult = CONTRACT_MULTIPLIER.get(_variety_prefix(t.upper()), 10)
        # 点位优先用原生价差列；缺失时用 元 ÷ (乘数×手数) 换算；金额按乘数由点导出
        if pts_direct is not None:
            float_pnl_pts = pts_direct
        elif float_yuan is not None and lots and lots > 0:
            float_pnl_pts = round(float_yuan / (_mult * lots), 1)
        else:
            float_pnl_pts = None
        # 交叉校验：价差(点) × 乘数×手数 应≈逐笔浮盈(元)；偏差>1元说明列序漂移，记日志
        if pts_direct is not None and float_yuan is not None and lots:
            _expect_yuan = pts_direct * _mult * lots
            if abs(_expect_yuan - float_yuan) > 1:
                _ths_log(f"⚠ 持仓盈亏两列不一致：{t} 价差{pts_direct}点×{_mult}×{lots}={_expect_yuan:.0f}元"
                         f" vs 逐笔浮盈{float_yuan:.0f}元——列序可能漂移，需校准")
        positions.append({"symbol": t.upper(), "direction": dir_, "lots": lots,
                          "avg_entry": avg_entry, "float_pnl": float_pnl_pts,
                          "float_yuan": float_yuan, "mult": _mult,
                          "raw": window[:10]})
        seen_pos.add(key)
    return quotes, positions


_THS_SCANNING = {"busy": False}  # UIA 若卡死（期货通无响应）防扫描任务堆积
_THS_DEEP_COLLECTING = {"on": False}  # 深采（切页翻页）期间盯屏循环必须停——
# 否则面板被切走的瞬间持仓从树里消失，盾会把活持仓误判成平仓


async def _ths_scan_once() -> dict:
    """读一次期货通：窗口→UIA文本→解析（行情+持仓+账户）→更新状态"""
    if _THS_SCANNING["busy"]:
        return {"ok": False, "err": "上一次读取尚未返回（期货通无响应？），跳过本轮"}
    _THS_SCANNING["busy"] = True
    try:
        def _run():
            hwnd = _ths_hwnd()
            if not hwnd:
                return {"ok": False, "err": "没找到期货通窗口（先打开同花顺期货通客户端）"}
            try:
                texts = _ths_uia_texts(hwnd)
            except Exception as e:
                return {"ok": False, "err": f"UIA 读取失败：{e}"}
            quotes, positions = _ths_parse(texts)
            # 提取账户数据（权益/可用资金/使用率——全方位盾的资金监控用）
            account = {}
            for t in texts:
                ts = str(t)
                if "权益" in ts and ":" in ts:
                    try:
                        account["equity"] = float(ts.split(":")[1].replace(",", "").strip())
                    except ValueError:
                        pass
                elif "可用资金" in ts and ":" in ts:
                    try:
                        account["available"] = float(ts.split(":")[1].replace(",", "").strip())
                    except ValueError:
                        pass
                elif "资金使用率" in ts and "%" in ts:
                    try:
                        account["usage_pct"] = float(ts.split(":")[1].replace("%", "").strip())
                    except ValueError:
                        pass
            return {"ok": True, "texts": len(texts), "quotes": quotes,
                    "positions": positions, "account": account}

        r = await asyncio.to_thread(_run)
    finally:
        _THS_SCANNING["busy"] = False
    if not r.get("ok"):
        _ths_log(f"读取失败：{r.get('err')}")
        THS_SYNC["last"] = {"ok": False, "err": r.get("err"), "ts": int(time.time() * 1000)}
        return r
    THS_SYNC.update(quotes=r["quotes"], positions=r["positions"],
                    account=r.get("account") or {},
                    last={"ok": True, "texts": r["texts"], "ts": int(time.time() * 1000)})
    # ★ 自动同步自选：THS 的品种 = 应用的品种（品种/代码/名称都以 THS 为准）
    if r["quotes"]:
        # ★ 白名单：期货通页面混入的非自选品种（行情面板等）一律不收
        allow = set(load_config().get("ths_allowlist") or [])
        ths_conts = set()
        sym_map = {}  # 连续合约 → {ths_code, ths_name}
        for q in r["quotes"]:
            code = q.get("code", "")
            m2 = re.match(r"^([A-Za-z]{1,2})\d{3,4}$", code)
            if m2:
                pfx = m2.group(1).upper()
                cont = pfx + "0"
                if allow and pfx not in allow:
                    continue
                ths_conts.add(cont)
                # THS 名称格式：菜粕2701（原始名通常已含月份，只补缺失时才拼接）
                ths_name = q.get("name", "")
                # 去掉可能的"连续"后缀
                base_name = ths_name.replace("连续", "").strip()
                month = code[len(m2.group(1)):]
                if base_name and not base_name.endswith(month):
                    display_name = f"{base_name}{month}"
                else:
                    display_name = base_name or code
                sym_map[cont] = {"ths_code": _ths_display_code(code), "ths_name": display_name,
                                 "base_name": base_name}
        if ths_conts:
            _MONITOR["watch"] = ths_conts
            THS_SYNC["symbol_map"] = sym_map
            # ★ 持久化：THS 关闭后名称/代码不丢
            try:
                cfg = load_config()
                cfg["ths_symbol_map"] = sym_map
                save_config(cfg)
            except Exception:
                pass
    # ★ 成交回报：交易面板成交 tab 激活时在树中 → 解析+去重入库+配对入真实交易
    try:
        fills = _ths_parse_fills(r["texts"])
        THS_SYNC["fills"] = fills
        new_summaries = _ths_fills_merge(fills)
        if new_summaries:
            now_ms3 = int(time.time() * 1000)
            _ths_log(f"成交回报 +{len(new_summaries)}：{'；'.join(new_summaries[:5])}")
            _emit_event({
                "id": f"fills-{now_ms3}", "ts": now_ms3,
                "kind": "diag", "etype": "FILLS", "level": "info",
                "symbol": _ths_pref(fills[0].get("contract", "")) if fills else "",
                "name": "", "dir": "up", "price": None,
                "text": "🧾 成交回报 " + str(len(new_summaries)) + " 笔：" + "；".join(new_summaries[:4]),
                "chg5": 0, "chg15": 0, "threshold": 0, "intl": False, "ai": "",
            })
            # 新成交 → 尝试 FIFO 配对成完整交易记录（自动录入真实交易页）
            paired = _ths_fills_to_trades()
            _shield_reconcile_from_fills()
            if paired:
                _ths_log(f"成交配对入账 {len(paired)} 笔：{'；'.join(paired[:5])}")
                _emit_event({
                    "id": f"fillpair-{int(time.time()*1000)}", "ts": int(time.time() * 1000),
                    "kind": "diag", "etype": "FILL_PAIR", "level": "info",
                    "symbol": "", "name": "", "dir": "up", "price": None,
                    "text": "📒 成交自动入账 " + str(len(paired)) + " 笔：" + "；".join(paired[:4]),
                    "chg5": 0, "chg15": 0, "threshold": 0, "intl": False, "ai": "",
                })
    except Exception:
        pass  # 成交解析失败不影响主扫描

    _ths_log(f"读取成功：{r['texts']} 元素 / {len(r['quotes'])} 条报价 / {len(r['positions'])} 笔持仓")
    # ★ 账户权益历史化：每次扫描记录（≥5 分钟间隔），90 天窗口——真金白银的资金曲线
    # ★ 附带回撤熔断：当日回撤 ≥2% 或 7 日高点回撤 ≥5% → fatal（资金曲线的活体防线）
    try:
        _eq = (r.get("account") or {}).get("equity")
        if _eq and float(_eq) > 0:
            now_ms2 = int(time.time() * 1000)
            _eq_file = BASE_DIR / "equity_history.json"
            hist = []
            if _eq_file.exists():
                hist = json.loads(_eq_file.read_text(encoding="utf-8"))
            if not hist or now_ms2 - hist[-1].get("ts", 0) >= 5 * 60 * 1000:
                hist.append({"ts": now_ms2, "equity": float(_eq),
                             "available": (r.get("account") or {}).get("available")})
                cutoff = now_ms2 - 90 * 86400 * 1000
                hist = [h for h in hist if h.get("ts", 0) > cutoff][-26000:]
                _atomic_write(_eq_file, json.dumps(hist, ensure_ascii=False))

                # ── 回撤熔断（当交易日样本 ≥3 才判，避免首笔噪声）──
                today_key = _trading_day()
                day_pts = [h for h in hist
                           if _trading_day(datetime.fromtimestamp(h["ts"] / 1000)) == today_key]
                if len(day_pts) >= 3:
                    day_start, last_eq = day_pts[0]["equity"], day_pts[-1]["equity"]
                    dd_day = (last_eq - day_start) / day_start * 100
                    week_peak = max(h["equity"] for h in hist if h["ts"] > now_ms2 - 7 * 86400 * 1000) \
                        if any(h["ts"] > now_ms2 - 7 * 86400 * 1000 for h in hist) else None
                    dd_week = (last_eq - week_peak) / week_peak * 100 if week_peak else 0
                    _msg = None
                    if dd_week <= -5:
                        _msg = (f"🛑 周回撤熔断！权益距 7 日高点 {week_peak:,.0f} 已回撤 {abs(dd_week):.1f}%"
                                f"（现 {last_eq:,.0f}）——降仓或停手，先保住本金")
                    elif dd_day <= -2:
                        _msg = (f"⚠️ 当日回撤 {abs(dd_day):.1f}%（{day_start:,.0f} → {last_eq:,.0f}）"
                                f"——离日亏停手线不远了，停止开新仓")
                    if _msg:
                        _rk = "drawdown"
                        if now_ms2 - _SHIELD_STATE["alert_repeat"].get(_rk, 0) >= 10 * 60 * 1000:
                            _SHIELD_STATE["alert_repeat"][_rk] = now_ms2
                            _emit_event({
                                "id": f"drawdown-{now_ms2}", "ts": now_ms2,
                                "kind": "diag", "etype": "DRAWDOWN", "level": "fatal",
                                "symbol": "", "name": "", "dir": "down", "price": None,
                                "text": _msg, "chg5": 0, "chg15": 0, "threshold": 0,
                                "intl": False, "ai": "",
                            }, feishu=True, feishu_text="🛡️ 回撤熔断告警\n" + _msg)
    except Exception:
        pass  # 权益记录失败不影响盯屏
    return {"ok": True, "quotes": r["quotes"], "positions": r["positions"],
            "texts": r["texts"], "account": r.get("account") or {}}


def _ths_pref(code: str) -> str:
    m = re.match(r"^([A-Za-z]{1,2})", code or "")
    return (m.group(1).upper() + "0") if m else (code or "")


def _trading_day(now: Optional[datetime] = None) -> str:
    """期货交易日键：20:00 起归下一自然日（夜盘 21:00 起属次日交易日）。
    盾日内统计/成交配对/日报分组统一用它——否则夜盘战绩永远进不了任何一期日报。"""
    from datetime import timedelta
    now = now or datetime.now()
    return ((now + timedelta(days=1)) if now.hour >= 20 else now).strftime("%Y-%m-%d")


# ---------------------------------------------------------------- 历史事实（金额口径）
# 一份合约的"点"因品种而异（甲醇 10 元/点、PTA 5 元、纯碱 20 元）——把不同品种的点数直接相加
# 当成盈亏是错的。凡是跨品种的汇总、排行、"哪个模式最亏钱"的结论，一律用这里的方法按金额算。

def _t_yuan(t: dict) -> Optional[float]:
    """一笔交易的钱数：官方金额优先（档案 official_pnl / 成交回报 result_yuan），
    否则 点数 × 合约乘数 × 手数。算不出返回 None。"""
    for k in ("result_yuan", "official_pnl"):
        v = t.get(k)
        if v is not None:
            try:
                return float(v)
            except (TypeError, ValueError):
                pass
    try:
        pts = float(t["result_pts"])
    except (KeyError, TypeError, ValueError):
        return None
    mult = CONTRACT_MULTIPLIER.get(_variety_prefix(str(t.get("symbol", ""))), 10)
    return pts * mult * float(t.get("lots") or 1)


def _t_fee(t: dict) -> Optional[float]:
    """一笔交易的手续费（元）：成交回报记在 fee，交割单导入记在 fees；两处都没有返回 None。"""
    for k in ("fee", "fees"):
        v = t.get(k)
        if v is not None:
            try:
                return float(v)
            except (TypeError, ValueError):
                pass
    return None


def _fmt_yuan(v: Optional[float], signed: bool = True) -> str:
    """金额统一写法：+1,234 / -567 元（给人看的文案一律走它，避免各处正负号格式不一）"""
    if v is None:
        return "--"
    s = f"{abs(v):,.0f}"
    if v < 0:
        return "-" + s + " 元"
    return ("+" if signed and v > 0 else "") + s + " 元"


# 这些来源的单子天生没有"止损点/目标点"字段：交割单导入、期货通成交回报、期货通持仓镜像
_NO_PLAN_SRC = ("import", "ths-fill", "ths-sync")


def _plan_txt(t: dict, sep: str = "，") -> str:
    """给 AI 看的"止损 / 目标"文本。没有计划字段的单子要明说"数据里没有"——
    写成"未设"会被模型读成"这笔没设止损"，然后在复盘里批评用户。"""
    if t.get("source") in _NO_PLAN_SRC:
        return "计划（止损/目标）：成交数据里没有这一栏，不等于没设"
    return f"止损 {t.get('stop_points') or '未设'} 点{sep}目标 {t.get('target_points') or '未设'} 点"


def _wilson(k: int, n: int, z: float = 1.96) -> tuple[Optional[float], Optional[float]]:
    """k/n 的 95% Wilson 区间（百分数）。样本少时区间很宽——这正是它的用途。"""
    if not n:
        return None, None
    import math
    p = k / n
    denom = 1 + z * z / n
    centre = (p + z * z / (2 * n)) / denom
    half = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / denom
    return round(max(0.0, centre - half) * 100, 1), round(min(1.0, centre + half) * 100, 1)


_HIST_CACHE: dict = {"ts": 0.0}


HOLD_CUT_MIN = 30   # 「拿得久」的分界（分钟）。10 / 30 / 60 分钟三档结论一致，取中间这档
STACK_LIMIT = 3     # 同品种同方向同时持有的手数上限。历史：已有 3 笔以上时再开的 145 笔合计 −15,460 元


def _hold_min_of(t: dict) -> Optional[float]:
    """一笔交易的持时（分钟）：交割单的 hold_min 优先，没有就用 平仓时刻−开仓时刻。"""
    if t.get("hold_min") is not None:
        try:
            return float(t["hold_min"])
        except (TypeError, ValueError):
            pass
    try:
        return (float(t["closed_ts"]) - float(t["ts"])) / 60000
    except (KeyError, TypeError, ValueError):
        return None


def _stack_split(items: list) -> dict[str, list]:
    """按「开仓那一刻手里已有的同品种同向仓位数」给一组已平仓交易分组：
    "0" / "1" / "2" / "3"（3 笔及以上），值是各组的金额列表（元）。
    这是这位交易者亏损的最大来源——同一个品种同一个方向不断加仓，行情不利时一起亏。"""
    by_sd: dict[tuple, list] = {}
    for t in sorted(items, key=lambda x: x["ts"]):
        by_sd.setdefault((t["symbol"], t.get("direction")), []).append(t)
    out = {"0": [], "1": [], "2": [], "3": []}
    for t in items:
        y = _t_yuan(t)
        if y is None:
            continue
        n = sum(1 for o in by_sd.get((t["symbol"], t.get("direction")), ())
                if o is not t and o["ts"] <= t["ts"] and o["closed_ts"] >= t["ts"])
        out[str(min(n, 3))].append(y)
    return out


def _history_facts() -> dict:
    """全部真实历史按金额重算的事实，10 分钟缓存：
    reopen   —— 开仓前 30 分钟内有平仓的那些单子，按"前一批平仓是亏/赚/混合"分开（每笔只归一次）；
                fast10 / rest —— 开仓前 10 分钟内有平仓的 vs 其余；
    hold     —— 持仓不足 HOLD_CUT_MIN 分钟就平掉的 vs 拿过这个时长的；
    day_first / day_rest —— 每个交易日开的第一笔 vs 当天其余；
    stack    —— 开仓那一刻手里已有的同品种同向仓位数（"0" / "1" / "2" / "3"=3 笔及以上）；
    streak   —— 连亏 ≥3 笔之后平掉的那一笔（after）vs 其余（other）；
    hours    —— 按开仓钟点的金额；worst_hour_* —— 亏得最多的钟点及其占总亏损的比例。
    每组带 sq（平方和），用来算两组差距是不是在统计误差内（见 _yuan_stats）。"""
    import bisect
    import math as _math
    now = time.time()
    if _HIST_CACHE.get("reopen") and now - _HIST_CACHE["ts"] < 600:
        return _HIST_CACHE
    closed = sorted([t for t in _load_full_trades() if t.get("status") == "closed"
                     and t.get("source") != "auto" and t.get("ts") and t.get("closed_ts")
                     and t.get("result_pts") is not None], key=lambda t: t["closed_ts"])
    close_ts = [c["closed_ts"] for c in closed]
    close_y = [_t_yuan(c) for c in closed]
    # 同一毫秒平仓的几笔算一个"批次"（一键全平 / 批量成交）。一批里有亏有赚时"前一笔是亏是赚"没有唯一答案，单独归一类
    batch_of: list[int] = []
    for k, ts in enumerate(close_ts):
        batch_of.append(batch_of[-1] if k and ts == close_ts[k - 1] else k)   # 批次号 = 该批第一笔的下标
    batch_kind: dict[int, str] = {}
    for k, b in enumerate(batch_of):
        s = "L" if close_y[k] < 0 else "W" if close_y[k] > 0 else "M"
        batch_kind[b] = s if batch_kind.get(b, s) == s else "M"

    def _bucket():
        return {"n": 0, "wins": 0, "yuan": 0.0, "sq": 0.0}

    def _add(b: dict, y: float):
        b["n"] += 1
        b["yuan"] += y
        b["sq"] += y * y
        b["wins"] += 1 if y > 0 else 0

    reopen = {"after_loss": _bucket(), "after_win": _bucket(), "after_mixed": _bucket(),
              "fast10": _bucket(), "rest": _bucket()}
    hold = {"short": _bucket(), "long": _bucket()}
    day = {"first": _bucket(), "rest": _bucket()}
    streak = {"after": _bucket(), "other": _bucket()}   # 连亏 ≥3 笔之后平掉的那一笔 vs 其余
    # 按平仓先后数连亏：前面已连续亏 3 笔及以上，这一笔算 streak["after"]
    after_lose3: set = set()
    run = 0
    for c in closed:
        if run >= 3:
            after_lose3.add(id(c))
        run = run + 1 if (_t_yuan(c) or 0) < 0 else 0
    hours: dict[int, dict] = {}
    first_open: dict[str, int] = {}       # 交易日 → 当天最早的开仓时刻
    for t in sorted(closed, key=lambda x: x["ts"]):
        td = _trading_day(datetime.fromtimestamp(t["ts"] / 1000))
        first_open.setdefault(td, t["ts"])
    total_yuan = 0.0
    for t in closed:
        y = _t_yuan(t)
        if y is None:
            continue
        ot = datetime.fromtimestamp(t["ts"] / 1000)
        hd = hours.setdefault(ot.hour, _bucket())
        _add(hd, y)
        total_yuan += y
        # 开仓前 30 分钟内最近的一个平仓批次（每笔只归一次；重叠持仓不会重复计数）
        i = bisect.bisect_left(close_ts, t["ts"]) - 1
        gap = t["ts"] - close_ts[i] if i >= 0 else None
        if gap is not None and gap <= 30 * 60 * 1000:
            kind = batch_kind[batch_of[i]]
            _add(reopen["after_loss" if kind == "L" else "after_win" if kind == "W" else "after_mixed"], y)
            _add(reopen["fast10"] if gap <= 10 * 60 * 1000 else reopen["rest"], y)
        else:
            _add(reopen["rest"], y)
        hm = _hold_min_of(t)
        if hm is not None:
            _add(hold["long" if hm >= HOLD_CUT_MIN else "short"], y)
        _add(day["first"] if t["ts"] == first_open.get(_trading_day(ot)) else day["rest"], y)
        _add(streak["after" if id(t) in after_lose3 else "other"], y)
    stack = {}
    for k, ys in _stack_split(closed).items():
        stack[k] = {"n": len(ys), "wins": sum(1 for y in ys if y > 0),
                    "yuan": sum(ys), "sq": sum(y * y for y in ys)}
    worst = min(hours, key=lambda h: hours[h]["yuan"]) if hours else None
    worst_yuan = hours[worst]["yuan"] if worst is not None else 0.0
    hour_out = {}
    for h, v in hours.items():
        mean = v["yuan"] / v["n"]
        var = max(0.0, v["sq"] / v["n"] - mean * mean)
        se = _math.sqrt(var / v["n"]) if v["n"] > 1 else None
        hour_out[h] = {"n": v["n"], "yuan": round(v["yuan"], 1), "total_yuan": round(v["yuan"], 1),
                       "avg": round(mean, 1), "avg_yuan": round(mean, 1),
                       "se": round(se, 1) if se is not None else None,
                       "t": round(mean / se, 2) if se else None,
                       "win_rate": round(v["wins"] / v["n"] * 100, 1)}
    _HIST_CACHE.update(
        ts=now, reopen=reopen, hold=hold, day=day, stack=stack, streak=streak, n_timed=len(closed), total_yuan=round(total_yuan, 1),
        hours=hour_out,
        worst_hour=worst, worst_hour_n=hours[worst]["n"] if worst is not None else 0,
        worst_hour_yuan=round(worst_yuan, 1),
        worst_hour_share=round(worst_yuan / total_yuan * 100) if total_yuan < 0 else None)
    return _HIST_CACHE


def _bucket_t(a: dict, b: dict) -> Optional[float]:
    """两组（_history_facts 的桶）均值差的 t 值：差值 ÷ 标准误。任一组不足 10 笔回 None。"""
    import math
    if a["n"] < 10 or b["n"] < 10:
        return None

    def _var(d):
        m = d["yuan"] / d["n"]
        return max(0.0, d["sq"] / d["n"] - m * m) / d["n"]

    va, vb = _var(a), _var(b)
    return (a["yuan"] / a["n"] - b["yuan"] / b["n"]) / math.sqrt(va + vb) if (va + vb) > 0 else None


def _bucket_txt(b: dict) -> str:
    """一个桶的简写：54 笔均 -23 元（胜率 46%）"""
    if not b["n"]:
        return "0 笔"
    return f"{b['n']} 笔均 {b['yuan'] / b['n']:+,.0f} 元（胜率 {b['wins'] / b['n'] * 100:.0f}%）"


# ---------------------------------------------------------------- 成交回报解析（UIA 直读成交 tab）
_FILL_COLS = ["time", "name", "contract", "bs", "oc", "price", "pnl", "fee", "lots", "seq", "usage"]
_ITEM_JUNK = re.compile(r"^Item: System\.Data\.DataRowView")


def _ths_parse_fills(texts: list[str]) -> list[dict]:
    """UIA 文本流 → 成交回报行（仅当交易面板成交 tab 激活时在树中）。
    结构（2026-11-10 实测）：DataRowView 行分隔；每值成对重复（DataItem+Text）；
    空值列输出单条 'Item: ... Column Display Index: N' 占位。
    列序：时间|品种|合约|买卖|开平|成交价|平仓盈亏(逐笔)|手续费|成交量|主场号|投保。"""
    anchor = next((i for i, t in enumerate(texts) if t.strip() == "平仓盈亏(逐笔)"), None)
    if anchor is None:
        return []
    fills = []
    i = anchor
    n = len(texts)
    while i < n:
        if texts[i] == "System.Data.DataRowView":
            row: dict = {}
            col = 0
            j = i + 1
            while j < n and col < len(_FILL_COLS):
                tv = texts[j].strip()
                if tv == "System.Data.DataRowView" or tv.startswith("Flight.Product"):
                    break
                if _ITEM_JUNK.match(tv):
                    row[_FILL_COLS[col]] = None   # 空值占位（单条，不重复）
                    col += 1
                    j += 1
                    continue
                row[_FILL_COLS[col]] = tv
                col += 1
                if j + 1 < n and texts[j + 1].strip() == tv:
                    j += 2                       # 消费重复副本
                else:
                    j += 1
            if row.get("contract") and row.get("time"):
                row["id"] = f"{row.get('seq') or row['time']+row['contract']}"
                fills.append(row)
            i = j
        else:
            i += 1
    return fills


_THS_FILLS_FILE = BASE_DIR / "ths_fills.json"


def _ths_fills_load() -> list[dict]:
    try:
        if _THS_FILLS_FILE.exists():
            return json.loads(_THS_FILLS_FILE.read_text(encoding="utf-8"))
    except Exception:
        pass
    return []


def _ths_fills_merge(new_fills: list[dict]) -> list[str]:
    """按主场号/唯一键去重合并入库；返回新增摘要（用于事件流播报）。"""
    if not new_fills:
        return []
    known = {f.get("id") for f in _ths_fills_load()}
    adds = [f for f in new_fills if f["id"] not in known]
    if not adds:
        return []
    today = _trading_day()
    for f in adds:
        f["scan_date"] = today
    merged = _ths_fills_load() + adds
    # 保留最近 90 天 / 5000 笔
    _atomic_write(_THS_FILLS_FILE, json.dumps(merged[-5000:], ensure_ascii=False))
    return [f"{f['contract']} {'买' if f['bs'] == '买' else '卖'}{f['oc']} {f['price']}"
            f"×{f.get('lots') or 1}"
            + (f"（{float(f['pnl']):+.0f}元）" if f.get("pnl") not in (None, "") else "")
            for f in adds]


def _fill_ts_ms(f: dict) -> int:
    """成交行 HH:MM:SS + scan_date(交易日) → epoch ms（真实自然时刻）。
    scan_date 已是交易日口径：夜盘(≥20点)的真实自然日=交易日-1；凌晨(<3点)已落在交易日当天。"""
    d = f.get("scan_date") or _trading_day()
    try:
        hh = int(f["time"][:2])
        if hh >= 20:  # 晚间成交 → 自然日在交易日前一天
            from datetime import timedelta as _td
            d = (datetime.strptime(d, "%Y-%m-%d") - _td(days=1)).strftime("%Y-%m-%d")
        return int(datetime.strptime(f"{d} {f['time']}", "%Y-%m-%d %H:%M:%S").timestamp() * 1000)
    except Exception:
        return int(time.time() * 1000)


def _ths_fills_to_trades() -> list[str]:
    """成交回报 → 真实交易记录（官方逐笔盈亏优先）。
    配对规则：平仓腿先找"官方盈亏 = 价差 × 乘数 × 手数"对得上号的开仓腿；对不上就当缺腿入账
    （entry 空、盈亏用官方值）；没有官方盈亏时才按先后（FIFO）。
    卖平=平多、买平=平空。镜像对账：同品种同方向当日 open 镜像单被成交回报精化（避免双记）。"""
    from collections import defaultdict, deque
    fills = _ths_fills_load()
    if not fills:
        return []
    opens: dict[str, deque] = defaultdict(deque)
    trades = _load_trades()
    existing_ids = {t.get("id") for t in trades}
    created = []
    for f in sorted(fills, key=lambda x: (x.get("scan_date", ""), x.get("time", ""))):
        if not f.get("contract") or not f.get("time"):
            continue
        contract = f["contract"]
        if f.get("oc") == "开仓":
            opens[contract].append(f)
        elif f.get("oc") == "平仓":
            direction = "long" if f.get("bs") == "卖" else "short"
            sign = 1 if direction == "long" else -1
            rec_id = f"fill-{f.get('seq') or f['time'] + contract}"
            if rec_id in existing_ids:
                continue
            try:
                lots = float(f.get("lots") or 1)
                exit_ = float(f["price"])
            except (ValueError, TypeError):
                continue
            pnl_yuan = None
            try:
                pnl_yuan = float(f["pnl"]) if f.get("pnl") not in (None, "") else None
            except ValueError:
                pnl_yuan = None
            pref = _ths_pref(contract)
            _mult = CONTRACT_MULTIPLIER.get(_variety_prefix(pref), 10)
            # ★ 配对开仓腿：先找"官方盈亏 = 价差 × 乘数 × 手数"对得上号的那一笔；对不上就当缺腿，不硬配。
            #   同一秒几笔平仓一起成交时（一键全平），回报列表的先后和开仓先后没有对应关系——
            #   纯 FIFO 会把别人的开仓腿配过来：2026-11-10 夜盘 TA0 两笔同秒平仓，5988 开的那笔被配成了 −4 点。
            oq = opens.get(contract)
            o = None
            if oq:
                if pnl_yuan is not None:
                    for i, cand in enumerate(oq):
                        try:
                            p_open = float(cand["price"])
                        except (KeyError, TypeError, ValueError):
                            continue
                        if abs(sign * (exit_ - p_open) * _mult * lots - pnl_yuan) <= 0.51:
                            o = oq[i]
                            del oq[i]
                            break
                else:
                    o = oq.popleft()      # 没有官方盈亏，只能按先后配
            entry = None
            if o:
                try:
                    entry = float(o["price"])
                except (ValueError, TypeError):
                    entry = None
            # ★ THS 逐笔盈亏是【元】→ 点数 = 元 ÷ (乘数×手数)；缺官方值时按价差算点
            if pnl_yuan is not None:
                pnl_pts = round(pnl_yuan / (_mult * lots), 1) if (_mult and lots) else None
            elif entry:
                pnl_pts = round(sign * (exit_ - entry) * lots, 1)
                pnl_yuan = round(pnl_pts * _mult * lots, 1)
            else:
                pnl_pts, pnl_yuan = None, None
            fee = 0.0
            for leg in (o, f):
                try:
                    fee += float((leg or {}).get("fee") or 0)
                except ValueError:
                    pass
            close_ms = _fill_ts_ms(f)
            # 交易日按平仓的真实时刻算（20:00 后归下一交易日），不直接抄 scan_date——
            # 回灌/迁移过的旧回报，scan_date 存的可能是自然日，抄过来夜盘单会被归到前一天
            day = _trading_day(datetime.fromtimestamp(close_ms / 1000))
            pref = _ths_pref(contract)
            # 镜像对账：同品种同方向、open 的镜像单 → 直接删除（成交回报单是唯一真相，
            # 保留两条=双记；镜像单的信息量是回报单的子集）
            trades = [t for t in trades
                      if not (t.get("status") == "open" and t.get("source") == "ths-sync"
                              and t.get("symbol") == pref and t.get("direction") == direction)]
            trades.append({
                "id": rec_id, "date": day, "symbol": pref, "contract": contract,
                "direction": direction, "lots": lots,
                "entry": entry, "exit": exit_,
                "result_pts": pnl_pts, "result_yuan": pnl_yuan, "status": "closed",
                "ts": _fill_ts_ms(o) if o else close_ms,
                "closed_ts": close_ms,
                "source": "ths-fill", "fee": round(fee, 2),
                "note": f"成交回报直读 盈亏{pnl_yuan if pnl_yuan is None else format(pnl_yuan, '+.0f')}元"
                        f"（{pnl_pts if pnl_pts is None else format(pnl_pts, '+.1f')}点×{_mult}元）"
                        f" 手续费{fee:.2f}元" + ("" if o else "｜开仓腿缺失(捕获前已开)"),
            })
            existing_ids.add(rec_id)
            created.append(f"{pref} {'多' if direction == 'long' else '空'} "
                           f"{entry or '?'}→{exit_} "
                           f"{pnl_pts if pnl_pts is None else format(pnl_pts, '+.1f')}点"
                           f"（{pnl_yuan if pnl_yuan is None else format(pnl_yuan, '+.0f')}元）")
    if created:
        _save_trades(trades)
    return created


def _shield_reconcile_from_fills() -> None:
    """成交回报 → 盾日内日志反哺：用户全程停在成交页时持仓扫描失明，
    但成交回报记录了一切——用它重建盾的日内统计（笔数/已平累计→日亏停手线不失真）。
    幂等：按 合约+平仓时间 去重，重复调用无副作用。"""
    try:
        today = _trading_day()
        fill_trades = [t for t in _load_trades()
                       if t.get("source") == "ths-fill" and t.get("date") == today]
        if not fill_trades:
            return
        log = _SHIELD_STATE["trade_log"]
        added = 0
        for t in fill_trades:
            sym = t.get("contract") or t["symbol"]
            # 去重键=记录 id（fill-<主场号> 唯一）；同一秒多笔平仓不会被误合
            if any(l.get("tid") == t["id"] for l in log):
                continue
            entry = {"tid": t["id"], "symbol": sym, "direction": t.get("direction"),
                     "lots": t.get("lots"), "entry": t.get("entry"),
                     "first_seen": t.get("ts") or int(time.time() * 1000),
                     "last_pnl": t.get("result_pts"), "date": today}
            closed = t.get("closed_ts")
            if closed:
                entry["closed_ts"] = closed
                entry["final_pnl"] = t.get("result_pts")
            log.append(entry)
            added += 1
        if added:
            log.sort(key=lambda l: l.get("first_seen") or 0)
            _SHIELD_STATE["trade_log"] = log[-100:]
            _save_shield_state()
            _ths_log(f"盾日志反哺：成交回报重建今日 {added} 笔（持仓页失明期间的数据不丢）")
    except Exception:
        pass


# 大商所/上期能源 交易所行情代码用小写（c/v/m/sc），郑商所/上期所/中金所用大写——与期货通显示一致
_THS_LOWER_PREFIX = {
    "A", "B", "BB", "C", "CS", "EB", "EG", "FB", "I", "J", "JD", "JM", "L",
    "LH", "LG", "M", "P", "PG", "PL", "PP", "RR", "V", "Y",
    "SC", "LU", "NR", "EC", "BC",
}  # 大商所 + 上期能源：小写；郑商所/上期所/中金所：大写


def _ths_display_code(code: str) -> str:
    m = re.match(r"^([A-Za-z]{1,2})(\d{3,4})$", code or "")
    if not m:
        return (code or "").upper()
    pfx, month = m.group(1), m.group(2)
    return (pfx.lower() if pfx.upper() in _THS_LOWER_PREFIX else pfx.upper()) + month


async def _ths_mirror_sync(positions: list[dict]) -> list[str]:
    """期货通持仓 → 应用实盘记录差分镜像（安全闸：只动 source=ths-sync 的镜像单）。
    新持仓出现 → 建仓记录（开仓价=盯市开仓均价，无则现价）；持仓消失 → 镜像单按现价平仓落账；
    手动记录永不被自动平仓。判停品种镜像时发 G12 提醒事件。"""
    acts: list[str] = []
    trades = _load_trades()
    mirrors_open = [t for t in trades if t.get("status") == "open" and t.get("source") == "ths-sync"]
    real_open = [t for t in trades if _is_real_live(t)]
    now_ms = int(time.time() * 1000)
    ths_map: dict[tuple, dict] = {}
    for p in positions:
        ths_map[(_ths_pref(p.get("symbol", "")), p.get("direction"))] = p
    mirror_map: dict[tuple, list] = {}
    for t in mirrors_open:
        mirror_map.setdefault((t["symbol"], t["direction"]), []).append(t)
    real_keys = {(t["symbol"], t["direction"]) for t in real_open}

    # ① 新持仓：期货通有、镜像无、手动实盘也无 → 建镜像单
    for key, p in ths_map.items():
        if key in mirror_map or key in real_keys:
            continue
        sym = key[0]
        entry = p.get("avg_entry")
        if not entry:
            q = _quote_cache.get(sym, (0, {}))[1] or {}
            entry = q.get("last")
        if not entry:
            try:
                entry = (await fetch_quote(sym)).get("last")  # 非自选品种缓存未热 → 现场拉
            except Exception:
                entry = None
        if not entry:
            continue
        trades.append({
            "id": f"ths{now_ms}-{sym}-{key[1]}", "ts": now_ms,
            "date": _trading_day(),
            "symbol": sym, "direction": key[1], "entry": round(float(entry), 1),
            "stop_points": None, "target_points": None, "lots": p.get("lots") or 1,
            "status": "open", "exit": None, "result_pts": None, "closed_ts": None,
            "note": f"期货通盯屏镜像（{p.get('symbol')} 浮动 {p.get('float_pnl')}）",
            "trail": None, "source": "ths-sync",
        })
        acts.append(f"镜像建仓 {sym} {'多' if key[1]=='long' else '空'} {p.get('lots') or 1}手 @ {entry}")
        sv = _risk_profile()["symbols"].get(sym)
        if sv and sv.get("verdict") == "停":
            _emit_event({"id": f"ths-g12-{now_ms}-{sym}", "ts": now_ms, "kind": "diag",
                         "etype": "THS_MIRROR", "level": "fatal", "symbol": sym, "name": "",
                         "dir": "down", "price": entry,
                         "text": f"⚠ 镜像提醒：实盘新仓 {sym}（实录风控判停品种，G12 红线）",
                         "chg5": 0, "chg15": 0, "threshold": 0, "intl": False, "ai": ""})

    # ② 消失的持仓：只平镜像单（手动单绝不动）
    for key, ms in mirror_map.items():
        if key in ths_map:
            continue
        sym = key[0]
        q = _quote_cache.get(sym, (0, {}))[1] or {}
        price = q.get("last")
        if not price:
            try:
                price = (await fetch_quote(sym)).get("last")  # 非自选品种缓存未热 → 现场拉
            except Exception:
                price = None
        for t in ms:
            if not price:
                acts.append(f"镜像平仓失败 {sym}（无现价）")
                continue
            sign = 1 if t["direction"] == "long" else -1
            t.update(status="closed", exit=price,
                     result_pts=round(sign * (price - float(t["entry"])), 1),
                     closed_ts=now_ms, exit_mood="盯屏镜像平仓")
            acts.append(f"镜像平仓 {sym} {'多' if t['direction']=='long' else '空'} @ {price}（{t['result_pts']:+.1f}点）")

    if acts:
        _save_trades(trades)
        for a in acts:
            _ths_log("镜像 " + a)
    return acts


async def ths_sync_loop():
    """盯屏同步循环：有持仓时 15 秒高频扫描，空仓时 60 秒低频。
    全方位盾：扫描 → 风险评估 → 自动预警 → 自动日志 → 组合风控
    ★ 失明告警：交易时段内连续 3 次读取失败 → fatal（10 分钟节流）——盾不能瞎了没人知道"""
    cfg = load_config().get("ths_sync") or {}
    THS_SYNC["enabled"] = bool(cfg.get("scan"))
    THS_SYNC["mirror"] = bool(cfg.get("mirror"))
    _SHIELD_STATE["prev_positions"] = {}
    _scan_fail_streak = 0
    _blind_last_ts = 0
    await asyncio.sleep(60)
    while True:
        interval = 60
        try:
            if _THS_DEEP_COLLECTING["on"]:
                await asyncio.sleep(3)   # 深采切页中让路——此刻持仓不在树里，扫描必误判
                continue
            now = datetime.now()
            if THS_SYNC["enabled"] and is_trading_time(now):
                r = await _ths_scan_once()
                if r.get("ok"):
                    _scan_fail_streak = 0
                    _SHIELD_STATE["_ths_seen_once"] = True  # ★ 连过一次后不再重复"未打开"日志
                    pos = r.get("positions") or []
                    if pos:
                        interval = 15  # ★ 有持仓 → 高频模式
                        await _comprehensive_shield(pos, r)
                    else:
                        # 持仓消失 → 自动平仓日志
                        if _SHIELD_STATE["prev_positions"]:
                            await _shield_close_log()
                        _SHIELD_STATE["prev_positions"] = {}
                else:
                    _scan_fail_streak += 1
                    now_ms = int(time.time() * 1000)
                    _err = r.get("err") or ""
                    _ths_not_open = "没找到期货通窗口" in _err
                    if _ths_not_open:
                        # 期货通根本没开 → 不是失明，是未连。静默等连，不发 fatal 不推飞书
                        _scan_fail_streak = 0
                        if not _SHIELD_STATE.get("_ths_seen_once"):
                            _ths_log(f"期货通未打开（等待连接中）")
                    else:
                        # 窗口在但读不进树 → 这才是失明（可能卡死/未登录交易页）
                        if _scan_fail_streak >= 3 and now_ms - _blind_last_ts > 10 * 60 * 1000:
                            _blind_last_ts = now_ms
                            _ths_log(f"⚠ 盯屏失明：连续 {_scan_fail_streak} 次读取失败（{_err}）")
                            _emit_event({
                                "id": f"shield-blind-{now_ms}", "ts": now_ms,
                                "kind": "diag", "etype": "SHIELD", "level": "fatal",
                                "symbol": "", "name": "", "dir": "down", "price": None,
                                "text": f"👁️ 盯屏失明！连续 {_scan_fail_streak} 次读取期货通失败（{_err}）——"
                                        f"窗口在但读不进数据，可能卡死或未登录交易页",
                                "chg5": 0, "chg15": 0, "threshold": 0, "intl": False, "ai": "",
                            }, feishu=True, feishu_text=f"🛡️ 盯屏失明告警\n{_err}——窗口在但读不进数据")
        except Exception:
            pass
        await asyncio.sleep(interval)


# ---------------------------------------------------------------- 全方位盾引擎

SHIELD_STATE_DEFAULTS = {
    "prev_positions": {},       # {symbol: {lots, entry, direction, first_seen}}
    "daily_pnl": 0.0,          # 当日已实现盈亏
    "alert_repeat": {},         # {key: last_ts} — fatal 60s / warn 5min / info 15min
    "trade_log": [],            # 自动交易日志（不依赖镜像）
    "active_alerts": [],        # 当前扫描的活动预警（盾卡实时渲染）
}
_SHIELD_STATE = dict(SHIELD_STATE_DEFAULTS)

_SHIELD_STATE_FILE = BASE_DIR / "shield_state.json"


def _save_shield_state() -> None:
    """盾状态落盘：重启不丢今日交易日志/持仓快照——日亏停手线跨重启仍然有效。"""
    try:
        st = dict(_SHIELD_STATE)
        st["saved_at"] = int(time.time() * 1000)
        _atomic_write(_SHIELD_STATE_FILE, json.dumps(st, ensure_ascii=False))
    except Exception:
        pass  # 落盘失败不影响盾运行（最坏情况=重启后今日统计重来）


def _load_shield_state() -> None:
    """启动恢复盾状态；超过 7 天的日志清理。"""
    try:
        if not _SHIELD_STATE_FILE.exists():
            return
        d = json.loads(_SHIELD_STATE_FILE.read_text(encoding="utf-8"))
        week_ago = int(time.time() * 1000) - 7 * 86400 * 1000
        _SHIELD_STATE["trade_log"] = [l for l in (d.get("trade_log") or []) if (l.get("first_seen") or 0) > week_ago][-100:]
        _SHIELD_STATE["prev_positions"] = d.get("prev_positions") or {}
        repeat = {k: v for k, v in (d.get("alert_repeat") or {}).items() if v > week_ago}
        _SHIELD_STATE["alert_repeat"] = repeat
        _SHIELD_STATE["last_loss_close_ts"] = d.get("last_loss_close_ts") or 0
        _ths_log(f"盾状态已恢复：{len(_SHIELD_STATE['trade_log'])} 条日志 / "
                 f"{len(_SHIELD_STATE['prev_positions'])} 个持仓快照")
    except Exception:
        pass  # 损坏则按全新状态跑


async def _comprehensive_shield(positions: list[dict], scan_result: dict):
    """全方位盾：一次扫描 → 十维风险检查 → 预警/建议/日志。
    这是自动的、强制的、不可关闭的——安全气囊不打招呼。"""
    now = datetime.now()
    now_ms = int(time.time() * 1000)
    rp = _risk_profile()
    rp_syms = rp.get("symbols", {})
    cfg = load_config()["discipline"]
    alerts = []  # (level, symbol, text) — 聚合后一次性推送

    # ═══ ① G12/G13 红线 ═══
    for pos in positions:
        sym = _ths_pref(pos.get("symbol", ""))
        direction = pos.get("direction", "long")
        lots = pos.get("lots") or 1
        entry = pos.get("avg_entry") or 0
        pnl = pos.get("float_pnl") or 0
        side = "多" if direction == "long" else "空"
        sv = rp_syms.get(sym, {})

        _dn = sv.get("long_n" if direction == "long" else "short_n", 0)
        _dy = sv.get("long_yuan" if direction == "long" else "short_yuan", 0)
        if sv.get("verdict") == "停" and sv.get("dir_ban") == direction:
            alerts.append(("fatal", sym,
                f"🚫 G12 判停品种、且禁{side}！{pos['symbol']} {side} — 历史 {sv.get('n', 0)} 笔合计 "
                f"{_fmt_yuan(sv.get('total_yuan', 0))}，其中{side}单 {_dn} 笔 {_fmt_yuan(_dy)}"))
        elif sv.get("verdict") == "停":
            alerts.append(("fatal", sym,
                f"🚫 G12 判停！{pos['symbol']} {side} — 历史 {sv.get('n', 0)} 笔合计 {_fmt_yuan(sv.get('total_yuan', 0))}"))
        elif sv.get("dir_ban") == direction:
            alerts.append(("fatal", sym,
                f"🚫 G12 方向禁令！{pos['symbol']} {side} 累计 {_dn} 笔 {_fmt_yuan(_dy)}"))
        if sv.get("verdict") == "减" and lots > 1:
            alerts.append(("warn", sym,
                f"⚠️ {pos['symbol']} 应减半（当前 {lots} 手）"))

    hour = now.hour
    today_str = _trading_day(now)
    for bh in rp.get("bad_hours", []):
        if bh["hour"] == hour:
            # 失血槽内新开仓 → fatal；仅持仓 → warn
            fresh = [l for l in _SHIELD_STATE["trade_log"]
                     if l.get("date") == today_str and "closed_ts" not in l
                     and now_ms - l.get("first_seen", 0) < 600]
            if fresh:
                names = "、".join(sorted({l["symbol"] for l in fresh}))
                alerts.append(("fatal", "",
                    f"🚫 G13 失血时段开仓！{hour:02d}:00 槽历史 {bh['n']} 笔均 {_fmt_yuan(bh['avg_yuan'])}"
                    f"（合计 {_fmt_yuan(bh['total_yuan'])}）— {names}，立即评估是否离场"))
            else:
                alerts.append(("warn", "",
                    f"⏰ G13 失血时段 {hour:02d}:00 持仓中（历史 {bh['n']} 笔均 {_fmt_yuan(bh['avg_yuan'])}）"))

    # ═══ ① C 同向叠加：同品种同方向的合计手数超过 STACK_LIMIT ═══
    # 历史上最伤钱的就是这个：手里已有 3 笔以上同向仓时再开的 145 笔合计 −15,460 元（见 _history_facts()["stack"]）
    _sd_lots: dict[tuple, float] = {}
    for pos in positions:
        k = (_ths_pref(pos.get("symbol", "")), pos.get("direction", "long"))
        _sd_lots[k] = _sd_lots.get(k, 0.0) + float(pos.get("lots") or 1)
    _s3 = (_history_facts().get("stack") or {}).get("3") or {}
    for (sym_k, dir_k), lots_k in _sd_lots.items():
        if lots_k > STACK_LIMIT:
            _hist = (f"。历史上手里已有 {STACK_LIMIT} 笔以上同向仓时再开的 {_s3['n']} 笔合计 "
                     f"{_s3['yuan']:+,.0f} 元") if _s3.get("n") else ""
            alerts.append(("warn", sym_k,
                f"🧱 同向叠加：{sym_k} {'多' if dir_k == 'long' else '空'}单合计 {lots_k:g} 手"
                f"（上限 {STACK_LIMIT}）{_hist}"))

    # ═══ ① B 逼近止损预警（预测性——不等穿了才喊）═══
    for pos in positions:
        pnl = pos.get("float_pnl") or 0
        sym_name = pos.get("symbol", "")
        # 止损距离自适应：开仓价 × 1%（品种波动差异天然吸收），兜底 8 点
        entry_p = pos.get("avg_entry") or 0
        stop_dist = max(8.0, round((entry_p or 2000) * 0.01, 1)) if entry_p else 20
        if pnl < 0:
            pct = abs(pnl) / stop_dist
            if pct >= 0.9:
                alerts.append(("fatal", sym_name,
                    f"🚨 即将击穿止损！{sym_name} 浮亏 {pnl:+.0f} 点（{pct*100:.0f}% 到止损）— 立即行动"))
            elif pct >= 0.7:
                alerts.append(("warn", sym_name,
                    f"⚠️ 逼近止损：{sym_name} 浮亏 {pnl:+.0f} 点（{pct*100:.0f}% 到止损）"))
            elif pct >= 0.5:
                alerts.append(("info", sym_name,
                    f"💡 {sym_name} 浮亏 {pnl:+.0f} 点（过半到止损）— 别加仓"))

    # ═══ ① C 信号翻转检测（持仓方向 vs 当前信号）═══
    rp_symbols = rp.get("symbols", {})
    for pos in positions:
        sym = _ths_pref(pos.get("symbol", ""))
        pos_dir = pos.get("direction", "long")
        try:
            snap = await psych_snapshot(sym)
            sig = _signal_from_snapshot(sym, snap, rp_symbols)
        except Exception:
            continue
        sig_dir = sig.get("direction", "watch")
        sig_conf = sig.get("confidence", 0)
        if pos_dir == "long" and sig_dir == "short" and sig_conf >= 55:
            alerts.append(("fatal", sym,
                f"🔄 信号翻转做空！{sym} 你持多单但信号转空（{sig_conf}%）— 考虑离场"))
        elif pos_dir == "short" and sig_dir == "long" and sig_conf >= 55:
            alerts.append(("fatal", sym,
                f"🔄 信号翻转做多！{sym} 你持空单但信号转多（{sig_conf}%）— 考虑离场"))

    # ═══ ② 持仓变化检测（加仓/减仓）═══
    for pos in positions:
        sym_key = pos.get("symbol", "")
        prev = _SHIELD_STATE["prev_positions"].get(sym_key)
        lots = pos.get("lots") or 1
        pnl = pos.get("float_pnl") or 0
        if prev:
            delta = lots - prev.get("lots", 0)
            if delta > 0 and pnl < 0:
                alerts.append(("fatal", sym_key,
                    f"🚫 亏损加仓/摊平！{sym_key} 从 {prev['lots']} 手加到 {lots} 手（浮动 {pnl:+.0f} 点）"))
            elif delta > 0:
                alerts.append(("warn", sym_key, f"⚠️ {sym_key} 加仓 {delta} 手（现 {lots} 手）"))
            elif delta < 0:
                _ths_log(f"{sym_key} 减仓 {abs(delta)} 手（{prev['lots']}→{lots}）")
        else:
            # 新持仓
            _ths_log(f"发现新持仓：{sym_key} {'多' if pos['direction']=='long' else '空'} {lots} 手 @ {pos.get('avg_entry')}")

    # ═══ ③ 资金风险监控（保证金占用/风险度）═══
    acct = THS_SYNC.get("account") or {}
    equity = acct.get("equity")
    avail = acct.get("available")
    if equity and equity > 0 and avail is not None:
        usage_pct = acct.get("usage_pct") or (1 - avail / equity) * 100
        if usage_pct >= 90:
            alerts.append(("fatal", "",
                f"🚨 保证金占用 {usage_pct:.0f}%！权益 {equity:,.0f} 仅剩可用 {avail:,.0f} — 无缓冲，任何波动都可能强平"))
        elif usage_pct > 50:
            alerts.append(("warn", "", f"💰 保证金占用 {usage_pct:.0f}%（权益 {equity:,.0f} 可用 {avail:,.0f}）"))
        elif usage_pct > 30:
            alerts.append(("info", "", f"💰 保证金占用 {usage_pct:.0f}%"))

    # ═══ ④ 组合风险（相关性/集中度）═══
    pos_syms = {_ths_pref(p.get("symbol", "")) for p in positions}
    CORR = {
        "黑色系": {"RB", "HC", "I", "SF", "SM"},
        "化工": {"MA", "TA", "EG", "SA", "FG", "V", "PP", "EG", "BU"},
        "油脂油料": {"M", "Y", "P", "OI", "RM", "A"},
        "有色": {"CU", "AL", "ZN", "NI"},
    }
    for group_name, members in CORR.items():
        overlap = pos_syms & members
        if len(overlap) >= 3:
            alerts.append(("warn", "", f"🔗 {group_name} 同向持仓 {len(overlap)} 个（{', '.join(sorted(overlap))}）— 隐形杠杆"))

    # ═══ ⑤ 日亏停手线 + 日内交易频率 ═══
    today_trades = [l for l in _SHIELD_STATE["trade_log"] if l.get("date") == today_str]
    daily_stop_pct = float(cfg.get("daily_stop", 0) or 0)
    if daily_stop_pct > 0:
        # 旧版把各品种的点数直接相加再乘"当前持仓里最大的乘数"——跨品种的点不能加，乘数也不同。
        # 现在：优先用真实权益变化（当日第一个权益采样 → 现在，含手续费和系统没看到的成交）；
        # 没有采样时逐笔折成元（点 × 该品种乘数 × 手数）再合计。
        eq_now = float(acct.get("equity") or 0)
        eq_start = _equity_day_start(today_str)
        if eq_now > 0 and eq_start:
            pnl_yuan, acct_yuan, basis = eq_now - eq_start, eq_start, "按账户权益变化"
        else:
            def _yuan_of(sym: str, pts, lots) -> float:
                m = CONTRACT_MULTIPLIER.get(_variety_prefix(_ths_pref(sym or "")), 10)
                return float(pts or 0) * m * float(lots or 1)
            pnl_yuan = sum(_yuan_of(p.get("symbol", ""), p.get("float_pnl"), p.get("lots")) for p in positions)
            pnl_yuan += sum(_yuan_of(l.get("symbol", ""), l.get("final_pnl"), l.get("lots"))
                            for l in today_trades if "closed_ts" in l)
            acct_yuan, basis = float(cfg.get("account_size") or 0) or eq_now, "按逐笔金额合计"
        stop_yuan = acct_yuan * daily_stop_pct / 100
        if stop_yuan > 0 and pnl_yuan <= -stop_yuan:
            alerts.append(("fatal", "",
                f"🛑 日亏停手线触发！今日 {pnl_yuan:+,.0f} 元（{basis}），"
                f"超 -{stop_yuan:,.0f} 元上限（权益 {acct_yuan:,.0f}×{daily_stop_pct:.0f}%）"))

    # 日内交易频率（自动日志统计）
    daily_max = int(cfg.get("daily_max_trades", 3) or 3)
    if len(today_trades) > daily_max:
        alerts.append(("warn", "",
            f"📊 今日已开 {len(today_trades)} 笔（上限 {daily_max}）— 超过你自己定的上限"))
    # 日内累计盈亏（自动日志中的已平仓，点数——仅供别处按品种折算用）
    closed_today_pnl = sum(l.get("final_pnl") or 0 for l in today_trades if "closed_ts" in l)
    _SHIELD_STATE["daily_pnl"] = closed_today_pnl

    # ═══ ⑥ 分级推送：fatal 每 60s+飞书 / warn 每 5min / info 每 15min（算出来的预警不再被吞）═══
    _CADENCE = {"fatal": 60000, "warn": 300000, "info": 900000}
    _active = []
    for level, sym, text in alerts:
        _active.append({"level": level, "symbol": sym, "text": text})
        key = f"{sym}:{text[:20]}"
        last = _SHIELD_STATE["alert_repeat"].get(key, 0)
        if now_ms - last < _CADENCE.get(level, 300000):
            continue
        _SHIELD_STATE["alert_repeat"][key] = now_ms
        is_fatal = level == "fatal"
        _emit_event({
            "id": f"shield-{now_ms}-{sym}-{level}", "ts": now_ms,
            "kind": "diag", "etype": "SHIELD", "level": level,
            "symbol": sym, "name": "", "dir": "down", "price": None,
            "text": text, "chg5": 0, "chg15": 0, "threshold": 0,
            "intl": False, "ai": "",
        }, feishu=is_fatal, feishu_text=f"🛡️ 全方位盾{'🔴致命' if is_fatal else '🟡预警'}\n{text}")
    # 当前活动预警（供盾卡实时渲染）
    _SHIELD_STATE["active_alerts"] = _active[:12]

    # ═══ ⑦ 自动交易日志（不依赖镜像）═══
    new_prev = {}
    for pos in positions:
        sym_key = pos.get("symbol", "")
        prev = _SHIELD_STATE["prev_positions"].get(sym_key)
        if not prev:
            # 新持仓 → 创建日志
            _sym_pref = _ths_pref(sym_key)
            _sig_dir = _SIG_TRACK.get("last_dir", {}).get(_sym_pref, "") or None   # 开仓当时的引擎方向，报告卡用
            _SHIELD_STATE["trade_log"].append({
                "symbol": sym_key, "direction": pos.get("direction"),
                "lots": pos.get("lots"), "entry": pos.get("avg_entry"),
                "first_seen": now_ms, "last_pnl": pos.get("float_pnl"),
                "date": _trading_day(now), "sig_dir": _sig_dir,
            })
            # 亏损平仓后、冷静期内又开仓（⑦在推送段之后，所以直接发）。
            # 只发 warn、不推飞书：按金额算，这类交易并不比平均更差（见下面的历史数字）；
            # 旧文案说它"统计上最亏钱的模式"是错的，致命级没有依据。
            last_loss = _SHIELD_STATE.get("last_loss_close_ts") or 0
            cooling = int(float(load_config()["discipline"].get("cooling_min", 30) or 0))
            if cooling > 0 and last_loss and now_ms - last_loss < cooling * 60 * 1000:
                gap_min = (now_ms - last_loss) / 60000
                _rk = f"revenge:{sym_key}"
                if now_ms - _SHIELD_STATE["alert_repeat"].get(_rk, 0) >= 60000:
                    _SHIELD_STATE["alert_repeat"][_rk] = now_ms
                    _rp = _history_facts()["reopen"]
                    _al, _aw = _rp["after_loss"], _rp["after_win"]
                    _hist = ""
                    if _al["n"] >= 10 and _aw["n"] >= 10:
                        _hist = (f"。提醒只是照你的规则办：历史上亏后 30 分钟内再开的 {_al['n']} 笔均 "
                                 f"{_al['yuan'] / _al['n']:+,.0f} 元，赚后再开的 {_aw['n']} 笔均 "
                                 f"{_aw['yuan'] / _aw['n']:+,.0f} 元，两者差距在统计误差内")
                    _emit_event({
                        "id": f"shield-revenge-{now_ms}-{sym_key}", "ts": now_ms,
                        "kind": "diag", "etype": "SHIELD", "level": "warn",
                        "symbol": _sym_pref, "name": "", "dir": "down", "price": None,
                        "text": f"🧘 亏损平仓后 {gap_min:.0f} 分钟又开仓（冷静期设的是 {cooling} 分钟）{_hist}",
                        "chg5": 0, "chg15": 0, "threshold": 0, "intl": False, "ai": "",
                    })
            # 新仓即时播报：开仓那一刻的引擎方向 vs 你开的方向。
            # 引擎命中率只是略高于抛硬币——所以只作提示，逆行也只到 warn。
            try:
                _anti_info = _SYM_ANTI.get(_sym_pref)     # 只有"显著差于抛硬币"的品种才会在这里
                if _anti_info:
                    _emit_event({
                        "id": f"newpos-anti-{now_ms}-{sym_key}", "ts": now_ms,
                        "kind": "diag", "etype": "NEW_POS", "level": "warn",
                        "symbol": _sym_pref, "name": "", "dir": "down", "price": pos.get("avg_entry"),
                        "text": f"⚠️ {sym_key}：引擎在这个品种的历史命中率只有 {_anti_info['hit_rate']}%"
                                f"（{_anti_info['n']} 次，95% 区间 {_anti_info['lo']}–{_anti_info['hi']}%）"
                                f"——这里的引擎信号不要当依据",
                        "chg5": 0, "chg15": 0, "threshold": 0, "intl": False, "ai": "",
                    })
                if _sig_dir in ("long", "short"):
                    pos_dir = pos.get("direction", "long")
                    side = "多" if pos_dir == "long" else "空"
                    sig_side = "多" if _sig_dir == "long" else "空"
                    _pos_txt = f"新仓 {sym_key} {side} {pos.get('lots') or 1}手 @{pos.get('avg_entry')}"
                    if pos_dir == _sig_dir:
                        _emit_event({
                            "id": f"newpos-{now_ms}-{sym_key}", "ts": now_ms,
                            "kind": "diag", "etype": "NEW_POS", "level": "info",
                            "symbol": _sym_pref, "name": "", "dir": "up" if pos_dir == "long" else "down",
                            "price": pos.get("avg_entry"),
                            "text": f"{_pos_txt} — 引擎信号同向 {sig_side}",
                            "chg5": 0, "chg15": 0, "threshold": 0, "intl": False, "ai": "",
                        })
                    elif not _anti_info:
                        _emit_event({
                            "id": f"newpos-{now_ms}-{sym_key}", "ts": now_ms,
                            "kind": "diag", "etype": "NEW_POS", "level": "warn",
                            "symbol": _sym_pref, "name": "", "dir": "down" if pos_dir == "long" else "up",
                            "price": pos.get("avg_entry"),
                            "text": f"{_pos_txt} — 引擎信号是 {sig_side}，你开的是反向。确认有自己的理由",
                            "chg5": 0, "chg15": 0, "threshold": 0, "intl": False, "ai": "",
                        })
            except Exception:
                pass
            # （已删）"平仓后 10 分钟内再开仓"预警：按金额算，这类交易 316 笔平均 -21 元/笔，
            # 不比你全部交易的平均（-33 元/笔）差——它不是亏钱的原因，不该挂着"预警"。
        else:
            # 更新现有
            for log in _SHIELD_STATE["trade_log"]:
                if log["symbol"] == sym_key and "closed_ts" not in log:
                    log["last_pnl"] = pos.get("float_pnl")
                    log["lots"] = pos.get("lots")
        new_prev[sym_key] = {
            "lots": pos.get("lots"), "entry": pos.get("avg_entry"),
            "direction": pos.get("direction"), "first_seen": prev["first_seen"] if prev else now_ms,
        }
    _SHIELD_STATE["prev_positions"] = new_prev

    # 清理过期 repeat keys（阈值需 ≥ info 15min 节流窗，否则低级预警会提前复活）
    _SHIELD_STATE["alert_repeat"] = {
        k: v for k, v in _SHIELD_STATE["alert_repeat"].items() if now_ms - v < 20 * 60 * 1000
    }
    _save_shield_state()


async def _shield_close_log():
    """持仓消失 → 自动记录平仓（不依赖镜像）+ AI 即时复盘"""
    now_ms = int(time.time() * 1000)
    for sym, prev in _SHIELD_STATE["prev_positions"].items():
        pnl = None
        lots = prev.get("lots", 1)
        entry = prev.get("entry", 0)
        direction = prev.get("direction", "long")
        for log in _SHIELD_STATE["trade_log"]:
            if log["symbol"] == sym and "closed_ts" not in log:
                pnl = log.get("last_pnl")
                log["closed_ts"] = now_ms
                log["final_pnl"] = pnl
                break
        _ths_log(f"持仓消失：{sym}（浮动 {pnl:+.0f} 点）→ 自动记录平仓")
        _emit_event({
            "id": f"shield-close-{now_ms}-{sym}", "ts": now_ms,
            "kind": "diag", "etype": "SHIELD_CLOSE", "level": "info",
            "symbol": sym, "name": "", "dir": "up", "price": None,
            "text": f"📋 {sym} 平仓（浮动 {pnl:+.0f} 点）— 已记录",
            "chg5": 0, "chg15": 0, "threshold": 0, "intl": False, "ai": "",
        })
        # ★ AI 即时复盘（150 字一句话教训，后台运行不阻塞）
        asyncio.create_task(_shield_ai_review(sym, direction, lots, entry, pnl))
        # 亏损平仓 → 记下时刻：冷静期内再开仓时，盾会提醒（见 _comprehensive_shield ⑦）
        if pnl is not None and pnl < 0:
            _SHIELD_STATE["last_loss_close_ts"] = now_ms
    # 限制日志长度
    _SHIELD_STATE["trade_log"] = _SHIELD_STATE["trade_log"][-100:]
    _save_shield_state()


async def _shield_ai_review(symbol: str, direction: str, lots: float, entry: float, pnl):
    """平仓后 AI 一句话复盘（异步后台，不阻塞扫描循环）"""
    try:
        side = "做多" if direction == "long" else "做空"
        result = "盈利" if (pnl or 0) > 0 else "亏损"
        prompt = (
            f"你是反幻想交易教练。一笔交易刚刚平仓，用一句话（30字内）点评核心教训：\n"
            f"- {symbol} {side} {lots}手 @ {entry}，结果 {pnl:+.0f} 点（{result}）\n"
            f"只输出一句话，直击要害，不废话。"
        )
        text = await _call_ai_simple(
            [{"role": "user", "content": prompt}], max_tokens=100)
        if text and text.strip():
            _ths_log(f"AI 复盘 {symbol}: {text.strip()[:60]}")
            _emit_event({
                "id": f"shield-review-{int(time.time()*1000)}-{symbol}",
                "ts": int(time.time() * 1000),
                "kind": "diag", "etype": "SHIELD_REVIEW", "level": "info",
                "symbol": _ths_pref(symbol), "name": "", "dir": "up",
                "price": None,
                "text": f"💬 {symbol} {pnl:+.0f}点 | {text.strip()[:60]}",
                "chg5": 0, "chg15": 0, "threshold": 0, "intl": False, "ai": "",
            })
    except Exception:
        pass  # AI 失败不影响主流程


_BACKUP_STATE = {"day": ""}


async def backup_loop():
    """每日滚动备份核心数据文件到 backups/（保留最近 7 天）。
    经历过截断事故后这是底线保险：文件坏了至少能回到昨天。"""
    await asyncio.sleep(120)
    while True:
        try:
            today = datetime.now().strftime("%Y-%m-%d")
            if _BACKUP_STATE["day"] != today:
                import shutil
                bdir = BASE_DIR / "backups"
                bdir.mkdir(exist_ok=True)
                n = 0
                for fname in ("trades.json", "auto_trades.json", "gate_log.json",
                              "alerts.json", "notes.json", "trader_profile.json", "config.json",
                              "trades_archive.json", "ths_fills.json", "shield_state.json",
                              "signal_track.json", "equity_history.json"):
                    src = BASE_DIR / fname
                    if src.exists():
                        shutil.copy2(src, bdir / f"{today}-{fname}")
                        n += 1
                # 只保留最近 7 个日期
                days = sorted({p.name[:10] for p in bdir.iterdir() if p.name[4:5] == "-"})
                for old in days[:-7]:
                    for p in bdir.glob(old + "-*"):
                        p.unlink(missing_ok=True)
                _BACKUP_STATE["day"] = today
                _ths_log(f"每日备份：{n} 个文件 → backups/")
        except Exception:
            pass
        await asyncio.sleep(1800)


async def _warmup():
    # ★ 逐笔回放的合计：开机就在后台备好（头一回 11 个品种要一分来钟）；_warm_history 认得它，点复盘时等它、不重做
    _HIST_WARM["task"] = asyncio.create_task(_hist_warm_job())
    try:
        await call_ak(ak.futures_zh_spot, symbol="RB0", market="CF", adjust="0")
        await call_ak(ak.futures_zh_daily_sina, symbol="RB0")
        await call_ak(ak.futures_display_main_sina)
    except Exception:
        pass  # 预热失败不影响服务
    try:
        await _ensure_gate_bt()  # 闸门回测预热（日线缓存复用，之后拦截弹窗即时显示）
    except Exception:
        pass
    # ★ 交易台预热：30 秒后预计算，用户首次打开秒回
    async def _desk_warm():
        await asyncio.sleep(30)
        try:
            result = await _compute_trading_desk()
            _DESK_CACHE.update(data=result, ts=asyncio.get_event_loop().time(), wall=time.time())
        except Exception:
            pass
    asyncio.create_task(_desk_warm())


async def session_brief_loop():
    """开盘自动简报：日盘 09:00 / 夜盘 21:00 各推一次到事件流+飞书。
    纯数据模板（零 LLM 开销，秒出）——教练开盘前 10 秒的赛前谈话。"""
    fired: set[str] = set()
    while True:
        try:
            now = datetime.now()
            td = _trading_day(now)
            for slot, hour in (("day", 9), ("night", 21)):
                key = f"{td}-{slot}"
                if (now.hour == hour and now.minute <= 2 and key not in fired
                        and now.weekday() <= 4):
                    fired.add(key)
                    brief = await _build_session_brief(slot)
                    if brief:
                        now_ms = int(time.time() * 1000)
                        _emit_event({
                            "id": f"brief-{now_ms}", "ts": now_ms,
                            "kind": "diag", "etype": "SESSION_BRIEF", "level": "info",
                            "symbol": "", "name": "", "dir": "up", "price": None,
                            "text": brief, "chg5": 0, "chg15": 0, "threshold": 0,
                            "intl": False, "ai": "",
                        }, feishu=True, feishu_text="🎯 开盘简报\n" + brief)
                        _ths_log(f"开盘简报已推（{slot}）")
        except Exception:
            pass
        await asyncio.sleep(30)


async def observation_loop():
    """主动观察引擎：交易时段每 15 分钟检查一次，有值得说的话才开口（info 级不吵）。
    不是警报（出事了），是观察（我注意到你可能没注意的）。"""
    _last_obs = 0.0
    _seen_day, _seen = "", set()
    while True:
        try:
            await asyncio.sleep(30)
            now = datetime.now()
            if not is_trading_time(now):
                continue
            td = _trading_day(now)
            if td != _seen_day:          # 新交易日清空：同一句话一天只说一次
                _seen_day, _seen = td, set()
            loop_now = asyncio.get_event_loop().time()
            if loop_now - _last_obs < 15 * 60:  # 最多 15 分钟一条
                continue
            obs = await _gen_observation(now, exclude=_seen)
            if obs:
                _seen.add(obs["text"])
                _last_obs = loop_now
                now_ms = int(time.time() * 1000)
                _emit_event({
                    "id": f"obs-{now_ms}", "ts": now_ms,
                    "kind": "diag", "etype": "OBSERVATION", "level": "info",
                    "symbol": obs.get("sym", ""), "name": "", "dir": "up", "price": None,
                    "text": obs["text"], "chg5": 0, "chg15": 0, "threshold": 0,
                    "intl": False, "ai": "",
                })
        except Exception:
            pass


async def _gen_observation(now: datetime, exclude: Optional[set] = None) -> Optional[dict]:
    """生成一条教练观察——有值得说的才返回，否则 None。exclude 里是今天已经说过的。"""
    observations = []

    # ① 最大变动品种：今天自选中谁动得最厉害（可能被忽视）
    try:
        quotes = THS_SYNC.get("quotes") or []
        if quotes:
            movers = sorted(quotes, key=lambda q: abs(q.get("chg_pct") or 0), reverse=True)
            big = movers[0]
            chg = big.get("chg_pct") or 0
            if abs(chg) >= 2.0:
                positions = THS_SYNC.get("positions") or []
                held = any(_ths_pref(p.get("symbol", "")) == _ths_pref(big.get("code", "")) for p in positions)
                if not held:
                    rp = _risk_profile()
                    sig = _signal_from_snapshot(_ths_pref(big.get("code", "")),
                                                await psych_snapshot(_ths_pref(big.get("code", ""))),
                                                rp.get("symbols", {}))
                    if sig.get("direction") in ("long", "short"):
                        side = "多" if sig["direction"] == "long" else "空"
                        rec = _sig_record()
                        caveat = (f"；引擎历史命中 {rec['hit_rate']}%（{rec['n']} 次）"
                                  f"——别当成追进去的理由") if rec["n"] else ""
                        observations.append(
                            f"👁️ {big.get('name', big.get('code'))} 今天{'大涨' if chg > 0 else '大跌'} {abs(chg):.1f}%"
                            f"——你没有仓位，引擎信号 {side} {sig['confidence']}%{caveat}")
    except Exception:
        pass

    # ② 进入历史上真正亏钱的钟点（金额口径 + 显著性）。
    #    不再用风控档案的"失血时段"：它按"均亏 ≤ -1 点"标记，把 10 点也标了进去，
    #    而 10 点在金额上并不显著（55 笔均 -34 元，标准误 38）。
    try:
        facts = _history_facts()
        hour = now.hour
        hs = (facts.get("hours") or {}).get(hour)
        if (hs and hour == facts.get("worst_hour") and hs["n"] >= 50 and hs.get("se")
                and hs["yuan"] / hs["n"] <= -2 * hs["se"]):
            observations.append(f"⏰ {hour:02d}:00 是你历史上亏得最多的钟点——{hs['n']} 笔，"
                                f"均 {hs['yuan'] / hs['n']:+,.0f} 元/笔。这个小时能不做就不做")
    except Exception:
        pass

    # ③ 交易笔数超过你自己设的上限（只陈述事实，不替历史下结论）
    try:
        today = _trading_day(now)
        today_log = [l for l in _SHIELD_STATE["trade_log"] if l.get("date") == today]
        daily_max = int(load_config()["discipline"].get("daily_max_trades", 3) or 3)
        if daily_max > 0 and len(today_log) > daily_max:
            observations.append(f"📊 今日已开 {len(today_log)} 笔，超过你自己设的上限 {daily_max} 笔")
    except Exception:
        pass

    # ④ 同一相关组里同方向持仓 ≥2 个（旧版没检查方向就说"同向"）
    try:
        positions = THS_SYNC.get("positions") or []
        if len(positions) >= 2:
            by_dir: dict[str, set] = {}
            for p in positions:
                by_dir.setdefault(p.get("direction", "long"), set()).add(_ths_pref(p.get("symbol", "")))
            for gname, members in CORR_GROUPS.items():
                for dirn, syms in by_dir.items():
                    overlap = syms & members
                    if len(overlap) >= 2:
                        observations.append(
                            f"🔗 {gname} 同{'多' if dirn == 'long' else '空'} {len(overlap)} 个"
                            f"（{','.join(sorted(overlap))}）——同涨同跌，相当于一笔大注")
                        break
                else:
                    continue
                break
    except Exception:
        pass

    # ⑤ 权益当日回撤（停手线读你的设置，不再写死 -3%）
    try:
        equity = (THS_SYNC.get("account") or {}).get("equity")
        eq_file = BASE_DIR / "equity_history.json"
        if equity and eq_file.exists():
            hist = json.loads(eq_file.read_text(encoding="utf-8"))
            day_start = [h for h in hist if _trading_day(datetime.fromtimestamp(h["ts"] / 1000)) == _trading_day(now)]
            if day_start and day_start[0]["equity"]:
                day_chg_pct = (equity - day_start[0]["equity"]) / day_start[0]["equity"] * 100
                if day_chg_pct <= -1.5:
                    stop = float(load_config()["discipline"].get("daily_stop") or 0)
                    tail = f"——你设的日亏停手线是 -{stop:.0f}%，别等触发了才停手" if stop > 0 else ""
                    observations.append(f"💰 权益今日 {day_chg_pct:+.1f}%{tail}")
    except Exception:
        pass

    if not observations:
        return None
    # 随机选一条（避免每次都是同一条）
    import random
    fresh = [o for o in observations if o not in (exclude or ())]
    if not fresh:
        return None
    import random
    return {"text": random.choice(fresh), "sym": ""}
    """开盘自动简报：日盘 09:00 / 夜盘 21:00 各推一次到事件流+飞书。
    纯数据模板（零 LLM 开销，秒出）——教练开盘前 10 秒的赛前谈话。"""
    fired: set[str] = set()
    while True:
        try:
            now = datetime.now()
            td = _trading_day(now)
            for slot, hour in (("day", 9), ("night", 21)):
                key = f"{td}-{slot}"
                if (now.hour == hour and now.minute <= 2 and key not in fired
                        and now.weekday() <= 4):
                    fired.add(key)
                    brief = await _build_session_brief(slot)
                    if brief:
                        now_ms = int(time.time() * 1000)
                        _emit_event({
                            "id": f"brief-{now_ms}", "ts": now_ms,
                            "kind": "diag", "etype": "SESSION_BRIEF", "level": "info",
                            "symbol": "", "name": "", "dir": "up", "price": None,
                            "text": brief, "chg5": 0, "chg15": 0, "threshold": 0,
                            "intl": False, "ai": "",
                        }, feishu=True, feishu_text="🎯 开盘简报\n" + brief)
                        _ths_log(f"开盘简报已推（{slot}）")
        except Exception:
            pass
        await asyncio.sleep(30)


async def _build_session_brief(slot: str) -> str:
    """组装开盘简报——开盘前的十秒谈话。纯数据，不调 LLM。
    “上场”按场次取：日盘开盘 → 上一场是昨夜夜盘；夜盘开盘 → 上一场是当天日盘。
    夜盘和次日日盘同属一个交易日，所以不能按交易日或自然日去找。"""
    lines = []
    now = datetime.now()
    rp = _risk_profile()
    from datetime import timedelta as _td

    def _ms(dt: datetime) -> int:
        return int(dt.timestamp() * 1000)

    # 主账本的已平仓（新账本视角）；没有平仓时刻的记录用交易日 15:00 近似
    ledger = []
    for t in _load_trades():
        if t.get("status") != "closed" or t.get("result_pts") is None:
            continue
        ms = t.get("closed_ts")
        if not ms and t.get("date"):
            try:
                ms = _ms(datetime.strptime(t["date"], "%Y-%m-%d").replace(hour=15))
            except ValueError:
                ms = 0
        if ms:
            ledger.append((ms, t))
    ledger.sort(key=lambda x: x[0])

    # ① 上一场
    if slot == "day":
        lo = _ms((now - _td(days=1)).replace(hour=20, minute=0, second=0, microsecond=0))
        hi = _ms(now.replace(hour=4, minute=0, second=0, microsecond=0))
        label = "昨晚"
    else:
        lo = _ms(now.replace(hour=8, minute=0, second=0, microsecond=0))
        hi = _ms(now)
        label = "白盘"
    sess = [t for ms, t in ledger if lo <= ms < hi]

    def _sum(items):
        ys = [y for y in (_t_yuan(t) for t in items) if y is not None]
        return len(ys), sum(ys), sum(1 for y in ys if y > 0)

    if sess:
        n, y, w = _sum(sess)
        by_sym: dict[str, float] = {}
        for t in sess:
            by_sym[t["symbol"]] = by_sym.get(t["symbol"], 0) + float(t["result_pts"])
        detail = "，".join(f"{s} {p:+.0f}点" for s, p in sorted(by_sym.items())) if len(by_sym) <= 5 else ""
        # 跨品种只报金额合计（各品种的点不能相加），分品种的点数放在括号里
        lines.append(f"上场（{label}）：{n} 笔 {y:+,.0f} 元，{w} 胜 {n - w} 负" + (f"（{detail}）" if detail else ""))
    elif ledger:
        last_ms = ledger[-1][0]
        last_day = _trading_day(datetime.fromtimestamp(last_ms / 1000))
        lt = [t for ms, t in ledger if _trading_day(datetime.fromtimestamp(ms / 1000)) == last_day]
        n, y, w = _sum(lt)
        lines.append(f"上场（{label}）：无交易。最近一次交易 {last_day[5:]}：{n} 笔 {y:+,.0f} 元")
    else:
        lines.append(f"上场（{label}）：无平仓记录")
    # ② 最强信号：交易台里置信度最高、且没被标成反指的方向信号。
    #    旧实现把缓存结构当成 sym→item 的字典（实际是 {"items": [...]}），一执行就抛异常被吞掉，这一行从未出现过。
    try:
        desk = _DESK_CACHE.get("data") or {}
        if not desk.get("items") or time.time() - (_DESK_CACHE.get("wall") or 0) > 10 * 60:
            desk = await _compute_trading_desk()   # 开盘瞬间不能拿隔夜的旧信号
            _DESK_CACHE.update(data=desk, ts=asyncio.get_event_loop().time(), wall=time.time())
        cands = [s for s in desk.get("items") or []
                 if s.get("direction") in ("long", "short") and (s.get("confidence") or 0) >= 50
                 and not s.get("anti")]
        if cands:
            s = max(cands, key=lambda x: x.get("confidence") or 0)
            side = "多" if s["direction"] == "long" else "空"
            acc = f"，该品种历史命中 {s['sym_acc']}" if s.get("sym_acc") else ""
            rec = _sig_record()
            overall = (f"（引擎全部历史命中 {rec['hit_rate']}%，{rec['n']} 次，"
                       f"95% 区间 {rec['lo']}–{rec['hi']}%）") if rec["n"] else ""
            lines.append(f"最强信号：{s.get('ths_name') or s['symbol']} {side} {s['confidence']}%{acc}{overall}")
    except Exception as e:
        _ths_log(f"开盘简报取信号失败：{type(e).__name__}: {e}")
    # ③ 风控红线
    stops = [s for s, v in rp.get("symbols", {}).items() if v.get("verdict") == "停"]
    bad_hrs = [f"{h['hour']:02d}:00" for h in rp.get("bad_hours", [])]
    if stops or bad_hrs:
        parts = []
        if stops:
            parts.append("🚫 " + "、".join(stops))
        if bad_hrs:
            parts.append("⏰ " + "、".join(bad_hrs))
        lines.append("红线：" + " · ".join(parts))
    # ④ 组合热度
    try:
        heat = await portfolio_heat()
        if heat.get("positions", 0) > 0 and heat.get("heat_pct"):
            lines.append(f"持仓 {heat['positions']} 个 · 热度 {heat['heat_pct']}%"
                         f"（满亏 {heat['total_risk_yuan']:,.0f} 元）")
    except Exception:
        pass
    # ⑤ 一句提醒：只说你自己的历史里过了统计检验的东西（金额口径，见 _history_facts）。
    #    旧版在这里劝"忍 10 分钟再进场"、说"开盘第一笔平均是全天最差的"——前者金额数据不支持，
    #    后者差距不到 1 倍标准误，都不该说。站得住的是：拿过 30 分钟的单子才是亏钱的地方。
    try:
        facts = _history_facts()
        worst_h = facts.get("worst_hour")
        share = facts.get("worst_hour_share")
        w_h = (facts.get("hours") or {}).get(worst_h) or {}
        day_session = worst_h is not None and 9 <= worst_h <= 14
        hs, hl = (facts.get("hold") or {}).get("short", {}), (facts.get("hold") or {}).get("long", {})
        hold_t = _bucket_t(hs, hl) if hs and hl else None
        if (worst_h is not None and share and ((slot == "night") != day_session)
                and w_h.get("t") is not None and w_h["t"] <= -2):
            lines.append(f"提醒：你历史上亏得最多的钟点是 {worst_h:02d}:00——{facts['worst_hour_n']} 笔合计 "
                         f"{facts['worst_hour_yuan']:+,.0f} 元，占全部亏损的 {share}%。这个钟点能不做就不做")
        elif hold_t is not None and abs(hold_t) >= 2:
            if hold_t > 0:
                lines.append(f"提醒：你历史上 {HOLD_CUT_MIN} 分钟内平掉的单子平均是赚的（{hs['n']} 笔均 {hs['yuan'] / hs['n']:+,.0f} 元），"
                             f"拿过 {HOLD_CUT_MIN} 分钟的平均亏（{hl['n']} 笔均 {hl['yuan'] / hl['n']:+,.0f} 元）。"
                             f"没按预期走就别留着等")
            else:
                lines.append(f"提醒：你历史上拿过 {HOLD_CUT_MIN} 分钟的单子平均结果更好（{hl['n']} 笔均 {hl['yuan'] / hl['n']:+,.0f} 元），"
                             f"{HOLD_CUT_MIN} 分钟内平掉的均 {hs['yuan'] / hs['n']:+,.0f} 元。别急着落袋")
    except Exception as e:
        _ths_log(f"开盘简报取历史事实失败：{type(e).__name__}: {e}")
    if not lines:
        return ""
    greeting = "🌙 夜盘开盘" if slot == "night" else "☀️ 日盘开盘"
    return greeting + "\n" + "\n".join(lines)


def _sig_dir_at(sym: str, open_ms: int) -> Optional[str]:
    """开仓那一刻引擎对该品种的方向：取开仓之前最近的一条已采样信号（3 天内有效），没有就是 None。"""
    try:
        _sig_track_load()
        best = None
        for e in _SIG_TRACK["events"]:
            if (e.get("symbol") == sym and e.get("ts") and e["ts"] <= open_ms
                    and open_ms - e["ts"] <= 3 * 86400 * 1000):
                if best is None or e["ts"] > best["ts"]:
                    best = e
        return best["direction"] if best else None
    except Exception:
        return None


def _day_activity(td: str) -> list[dict]:
    """一个交易日里的全部开仓：合并成交账本（精确）与盾日志（扫描），按 品种+方向+开仓时刻 去重。
    每条：sym / contract / dir / open_ts / close_ts / pts / yuan / fee / sig_dir"""
    out = []
    for t in _load_trades():
        if t.get("date") != td or not t.get("ts") or t.get("source") == "auto":
            continue
        done = t.get("status") == "closed"
        out.append({
            "sym": t["symbol"], "contract": t.get("contract") or t["symbol"], "dir": t.get("direction"),
            "open_ts": t["ts"], "close_ts": t.get("closed_ts") if done else None,
            "pts": float(t["result_pts"]) if done and t.get("result_pts") is not None else None,
            "yuan": _t_yuan(t) if done else None,
            "fee": float(t.get("fee") or t.get("fees") or 0) or None,
            "sig_dir": _sig_dir_at(t["symbol"], t["ts"]) if t.get("ts") else None,
        })
    for l in _SHIELD_STATE["trade_log"]:
        if l.get("date") != td or not l.get("first_seen"):
            continue
        pref = _ths_pref(l.get("symbol", ""))
        dup = next((o for o in out if o["sym"] == pref and o["dir"] == l.get("direction")
                    and abs(o["open_ts"] - l["first_seen"]) <= 90 * 1000), None)
        if dup:
            dup["sig_dir"] = dup.get("sig_dir") or l.get("sig_dir")
            continue
        pts = l.get("final_pnl") if l.get("closed_ts") else None
        mult = CONTRACT_MULTIPLIER.get(_variety_prefix(pref), 10)
        out.append({
            "sym": pref, "contract": l.get("symbol"), "dir": l.get("direction"),
            "open_ts": l["first_seen"], "close_ts": l.get("closed_ts"), "pts": pts,
            "yuan": pts * mult * float(l.get("lots") or 1) if pts is not None else None,
            "fee": None, "sig_dir": l.get("sig_dir") or _sig_dir_at(pref, l["first_seen"]),
        })
    out.sort(key=lambda o: o["open_ts"])
    return out


def _session_quality_report(td: Optional[str] = None) -> Optional[str]:
    """交易日报告卡：陈述当天发生了什么、它和你自己的历史红线是什么关系。不打分。
    一天常常只有一两笔交易，任何 0-100 的"综合评分"都是把噪声包装成结论；
    旧版还把"与引擎信号同向"算成 20 分——那是在奖励跟随一个命中率只是略高于抛硬币的引擎。"""
    td = td or _trading_day()
    acts = _day_activity(td)
    if not acts:
        return None
    closed = [a for a in acts if a["close_ts"]]
    opened = [a for a in acts if not a["close_ts"]]
    rp_full = _risk_profile()
    rp = rp_full.get("symbols", {})
    bad_hours = {h["hour"] for h in rp_full.get("bad_hours", [])}
    disc = load_config()["discipline"]
    cooling = float(disc.get("cooling_min", 30) or 0)
    daily_max = int(disc.get("daily_max_trades", 3) or 0)
    facts = _history_facts()
    worst_h = facts.get("worst_hour")

    # ── 和你自己的历史红线对照 ──
    stops, dirbans, hours, in_worst = [], [], [], []
    for a in acts:
        sv = rp.get(a["sym"], {})
        oh = datetime.fromtimestamp(a["open_ts"] / 1000).hour
        if sv.get("verdict") == "停":
            stops.append(a)
        elif sv.get("dir_ban") == a["dir"]:
            dirbans.append(a)
        if oh in bad_hours:
            hours.append(a)
        if worst_h is not None and oh == worst_h:
            in_worst.append(a)
    cooling_hits = 0
    for a in acts:
        before = [c["close_ts"] for c in closed
                  if c["close_ts"] < a["open_ts"] and (c["pts"] or 0) < 0]
        if before and cooling > 0 and a["open_ts"] - max(before) < cooling * 60 * 1000:
            cooling_hits += 1
    # 同向叠加：开这一笔时，当天手里已有几笔同品种同向的单子还没平
    stacked = []
    for a in acts:
        held = sum(1 for o in acts if o is not a and o["sym"] == a["sym"] and o["dir"] == a["dir"]
                   and o["open_ts"] <= a["open_ts"] and (o["close_ts"] is None or o["close_ts"] >= a["open_ts"]))
        if held >= STACK_LIMIT:
            stacked.append(a)
    s3 = (facts.get("stack") or {}).get("3") or {}

    def _names(items):
        return "、".join(sorted({(a["contract"] or a["sym"]).upper() for a in items}))

    L = [f"📋 交易日报告卡 {td[5:]}", "━" * 20]
    L.append(f"开仓 {len(acts)} 笔" + (f"，已平 {len(closed)} 笔（{sum(1 for a in closed if (a['yuan'] or 0) > 0)} 胜 "
                                  f"{sum(1 for a in closed if (a['yuan'] or 0) <= 0)} 负）" if closed else "")
             + (f"，未平 {len(opened)} 笔" if opened else ""))
    if closed:
        ys = [a["yuan"] for a in closed if a["yuan"] is not None]
        fees = [a["fee"] for a in closed if a["fee"]]
        gross = sum(ys)
        fee_s = f" · 手续费 {sum(fees):.1f} 元 · 净 {gross - sum(fees):+,.0f} 元" if fees else ""
        L.append(f"已平盈亏：{gross:+,.0f} 元（毛）{fee_s}")
        by: dict[str, list] = {}
        for a in closed:
            by.setdefault(a["sym"], []).append(a)
        L.append("分品种：" + " · ".join(
            f"{s} {sum(x['pts'] or 0 for x in v):+.0f}点/{sum(x['yuan'] or 0 for x in v):+,.0f}元"
            for s, v in sorted(by.items())))

    # ── 红线对照（只列事实）──
    hits = []
    if stops:
        hits.append(f"{len(stops)} 笔开在判停品种（{_names(stops)}）")
    if dirbans:
        hits.append(f"{len(dirbans)} 笔开了被禁的方向（{_names(dirbans)}）")
    if stacked:
        hits.append(f"{len(stacked)} 笔开仓时手里已有 {STACK_LIMIT} 笔以上同品种同向仓位（{_names(stacked)}）"
                    + (f"——历史上这样的 {s3['n']} 笔合计 {s3['yuan']:+,.0f} 元" if s3.get("n") else ""))
    if in_worst:
        hits.append(f"{len(in_worst)} 笔开在 {worst_h:02d}:00——你历史上亏得最多的钟点"
                    f"（{facts['worst_hour_n']} 笔 {facts['worst_hour_yuan']:+,.0f} 元，占全部亏损 {facts['worst_hour_share']}%）")
    other_hours = [a for a in hours if a not in in_worst]
    if other_hours:
        hs = sorted({datetime.fromtimestamp(a["open_ts"] / 1000).hour for a in other_hours})
        hits.append(f"{len(other_hours)} 笔开在 G13 标记时段（{'、'.join(f'{h:02d}:00' for h in hs)}）")
    if cooling_hits:
        hits.append(f"{cooling_hits} 笔开在亏损后的冷静期内（设的是 {cooling:.0f} 分钟）")
    if daily_max > 0 and len(acts) > daily_max:
        hits.append(f"开仓 {len(acts)} 笔，超过你设的上限 {daily_max} 笔")
    L.append("红线对照：" + ("；".join(hits) if hits else "没有触碰任何一条"))

    # ── 引擎信号对照（仅供参考：把引擎自己的战绩和区间一起带出来）──
    known = [a for a in acts if a.get("sig_dir") in ("long", "short")]
    if known:
        rec = _sig_record()
        same = sum(1 for a in known if a["sig_dir"] == a["dir"])
        tail = (f"；引擎历史命中 {rec['hit_rate']}%，95% 区间 {rec['lo']}–{rec['hi']}%，仅供参考"
                if rec["n"] else "")
        L.append(f"引擎信号：{len(known)} 笔里 {same} 笔与开仓当时的信号同向{tail}")

    # ── 明天最该改的：只挑有数据支撑的那一件 ──
    if stops:
        advice = f"别再碰判停品种 {_names(stops)}——实录风控已把它列为停"
    elif dirbans:
        advice = f"{_names(dirbans)} 别再开这个方向（方向禁令）"
    elif stacked:
        advice = f"同品种同方向手里已有 {STACK_LIMIT} 笔就别再加——你亏损里最大的一块就在这里"
    elif in_worst:
        advice = f"避开 {worst_h:02d}:00 这一小时——你的亏损绝大部分发生在这里"
    elif other_hours:
        advice = "G13 标记时段少开仓"
    elif daily_max > 0 and len(acts) > daily_max:
        advice = f"把开仓笔数控制在你设的 {daily_max} 笔以内"
    else:
        advice = "今天没有触碰你的历史红线——保持"
    L += ["━" * 20, f"明天最该改的：{advice}"]
    return "\n".join(L)


async def fills_auto_loop():
    """交易日收盘后自动深采成交（15:05-15:59 / 23:05-23:59 窗口内试一次成功即止；
    期货通未开则静默跳过等下一分钟；不动 UI 的部分用户无感——补采从此无需手点）。"""
    done: set[str] = set()
    while True:
        try:
            now = datetime.now()
            if now.weekday() <= 4:
                slot = None
                if now.hour == 15 and now.minute >= 5:
                    slot = "day"
                elif now.hour == 23 and now.minute >= 5:
                    slot = "night"
                if slot:
                    key = now.strftime("%Y-%m-%d-") + slot
                    in_window = key not in done
                    if in_window and _ths_hwnd() and not _THS_SCANNING["busy"]:
                        _ths_log(f"收盘自动补采（{slot}）启动")
                        r = await asyncio.to_thread(_ths_fills_deep_collect)
                        if r.get("ok"):
                            fills = r.get("fills") or []
                            THS_SYNC["fills"] = fills
                            _ths_fills_merge(fills)
                            _ths_fills_to_trades()
                            _shield_reconcile_from_fills()
                            _ths_log(f"收盘自动补采完成：{len(fills)} 笔成交")
                            # ★ 交易日报告卡（收盘后自动生成+推送）
                            card = _session_quality_report()
                            if card:
                                now_ms2 = int(time.time() * 1000)
                                _emit_event({
                                    "id": f"reportcard-{now_ms2}", "ts": now_ms2,
                                    "kind": "diag", "etype": "REPORT_CARD", "level": "info",
                                    "symbol": "", "name": "", "dir": "up", "price": None,
                                    "text": card, "chg5": 0, "chg15": 0, "threshold": 0,
                                    "intl": False, "ai": "",
                                }, feishu=True, feishu_text=card)
                                _ths_log("交易日报告卡已推送")
                        done.add(key)
                    elif not _ths_hwnd() and (now.hour == 15 and now.minute >= 55 or now.hour == 23 and now.minute >= 55):
                        done.add(key)  # 窗口尾仍未开窗 → 放弃本时段
        except Exception:
            pass
        await asyncio.sleep(60)


@asynccontextmanager
async def lifespan(_app):
    # ★ 启动即恢复自选：从持久化 symbol_map 回填（周末/THS 未开时看板不空转）
    try:
        _saved_map = load_config().get("ths_symbol_map") or {}
        if _saved_map:
            _MONITOR["watch"] = set(_saved_map.keys())
            THS_SYNC["symbol_map"] = dict(_saved_map)
            _ths_log(f"启动恢复自选 {len(_saved_map)} 个品种（持久化）")
    except Exception:
        pass
    # ★ 启动恢复盾状态（今日交易日志/持仓快照——重启不再失忆）
    _load_shield_state()
    # ★ 盾日志反哺：用今日成交回报记录重建日内统计（持仓页失明期数据不丢）
    _shield_reconcile_from_fills()
    # ★ 模拟引擎置信度门控：启动即从信号战绩同步
    _refresh_sim_band_acc()
    warmup_task = asyncio.create_task(_warmup())
    monitor_task = asyncio.create_task(monitor_loop())
    autosim_task = asyncio.create_task(auto_sim_loop())
    trail_task = asyncio.create_task(trail_loop())
    psych_task = asyncio.create_task(psych_watch_loop())
    diagnose_task = asyncio.create_task(diagnose_loop())
    care_task = asyncio.create_task(auto_care_loop())
    ths_task = asyncio.create_task(ths_sync_loop())
    backup_task = asyncio.create_task(backup_loop())
    poshealth_task = asyncio.create_task(_pos_health_monitor())
    report_task = asyncio.create_task(report_push_loop())
    selfcheck_task = asyncio.create_task(selfcheck_loop())
    fillsauto_task = asyncio.create_task(fills_auto_loop())
    brief_task = asyncio.create_task(session_brief_loop())
    obs_task = asyncio.create_task(observation_loop())
    yield
    for t in (warmup_task, monitor_task, autosim_task, trail_task, psych_task, diagnose_task,
              care_task, ths_task, backup_task, poshealth_task, report_task, selfcheck_task,
              fillsauto_task, brief_task, obs_task):
        t.cancel()
    if _HIST_WARM.get("task") is not None:      # 后台备合计的那一个也收掉
        _HIST_WARM["task"].cancel()
        _HIST_WARM["task"] = None


app = FastAPI(title="期货心理博弈分析助手", lifespan=lifespan)
# 大 JSON（交易记录/报告/复盘）走 gzip；本机环回也省解析与传输内存
app.add_middleware(GZipMiddleware, minimum_size=1024)


@app.middleware("http")
async def _static_cache_headers(request: Request, call_next):
    """带 ?v= 版本号的静态资源允许浏览器长缓存（版本号变更即新 URL）；
    index.html 本身不缓存，保证版本号引用即时生效。"""
    resp = await call_next(request)
    p = request.url.path
    if p.startswith("/static/"):
        resp.headers["Cache-Control"] = "public, max-age=31536000, immutable"
    elif p == "/" or p.endswith(".html"):
        resp.headers["Cache-Control"] = "no-cache"
    return resp


# ------- 手机远程访问（同 WiFi）：非本机请求必须带 token，否则 401 -------
def _client_ip(request: Request) -> str:
    return (request.client.host if request.client else "") or ""


def _is_loopback(host: str) -> bool:
    return host in ("127.0.0.1", "::1", "localhost") or host.startswith("127.")


def _lan_ip() -> str:
    import socket as _sock
    try:
        s = _sock.socket(_sock.AF_INET, _sock.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return "?.?.?.?"


_REMOTE_KEY_PAGE = """<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="theme-color" content="#2563eb">
<title>散户之盾 · 请输入访问码</title>
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f3f5f9;
font-family:system-ui,-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;color:#2c3442}
.box{background:#fff;border:1px solid #d4dae4;border-radius:12px;padding:28px 24px;width:min(90vw,360px);
box-shadow:0 8px 24px rgba(30,40,60,.08);text-align:center}h1{font-size:20px;margin:0 0 8px}
p{font-size:13px;color:#6b7686;margin:0 0 18px;line-height:1.7}
input{width:100%;box-sizing:border-box;font-size:18px;padding:10px 12px;border:1px solid #d4dae4;border-radius:8px;
text-align:center;letter-spacing:2px}button{margin-top:14px;width:100%;font-size:15px;padding:11px;border:0;
border-radius:8px;background:#2563eb;color:#fff}small{display:block;margin-top:14px;color:#6b7686;font-size:12px;
line-height:1.6}</style></head><body><div class="box"><h1>散户之盾</h1>
<p>这是从手机或别的设备访问，需要输入访问码。<br>访问码在电脑上查看：散户之盾 → 右上角「设置」→ 手机访问。</p>
<form onsubmit="location.search='?key='+encodeURIComponent(k.value);return false">
<input id="k" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="访问码" autofocus>
<button type="submit">进入</button></form>
<small>输入一次即可：这台设备 30 天内不用再输，每次打开会自动续期。</small></div></body></html>"""


@app.middleware("http")
async def _remote_token_gate(request: Request, call_next):
    ra = load_config().get("remote_access") or {}
    if ra.get("enabled"):
        host = _client_ip(request)
        if not _is_loopback(host):
            want = ra.get("token") or ""
            given = (request.query_params.get("key") or request.headers.get("x-remote-token", ""))
            via_cookie = request.cookies.get("fa_key") == want
            if given != want and not via_cookie:
                # 手机上打开页面 / 从主屏幕图标启动：给一个能输入访问码的页面，
                # 而不是一段 JSON（以前从主屏幕点开、凭据又过期时，看到的就是一行报错）
                if request.method == "GET" and "text/html" in (request.headers.get("accept") or ""):
                    return HTMLResponse(_REMOTE_KEY_PAGE, status_code=200, headers={"Cache-Control": "no-store"})
                return JSONResponse({"ok": False, "detail": "远程访问需带访问码（设置→手机访问查看）"},
                                    status_code=401)
            resp = await call_next(request)
            # 首次凭 URL ?key= 进入 → 种 Cookie，此后页面内 API 请求自动携带
            if given == want and want and not via_cookie:
                resp.set_cookie("fa_key", want, max_age=30 * 86400, samesite="lax")
            # 已经带着有效 Cookie 打开应用页 → 把 30 天期限往后续（常用就不会过期）
            elif via_cookie and want and request.url.path in ("/", "/index.html"):
                resp.set_cookie("fa_key", want, max_age=30 * 86400, samesite="lax")
            return resp
    return await call_next(request)


class RemoteAccessIn(BaseModel):
    enabled: Optional[bool] = None
    regenerate: int = 0


@app.post("/api/fills/pair")
async def fills_pair():
    """手动触发成交回报→真实交易配对（补账/校验用；扫描钩子会自动跑）"""
    paired = _ths_fills_to_trades()
    _shield_reconcile_from_fills()
    return {"ok": True, "paired": len(paired), "items": paired[:20],
            "fills_total": len(_ths_fills_load())}


@app.post("/api/ths-sync/fills-deep")
async def ths_fills_deep():
    """🧾 补采成交（约 10-20 秒）：恢复期货通→切成交页→翻页全量采集→切回持仓。
    会短暂接管鼠标键盘——盘中别用，收盘后点。"""
    if _THS_SCANNING["busy"]:
        raise HTTPException(status_code=409, detail="扫描进行中，稍后再试")
    r = await asyncio.to_thread(_ths_fills_deep_collect)
    if not r.get("ok"):
        return {"ok": False, "err": r.get("err"), "captured": len(r.get("fills") or [])}
    fills = r.get("fills") or []
    THS_SYNC["fills"] = fills
    new_summaries = _ths_fills_merge(fills)
    paired = _ths_fills_to_trades()
    return {"ok": True, "captured": len(fills), "new": len(new_summaries),
            "paired": len(paired), "new_items": new_summaries[:10],
            "paired_items": paired[:10]}


@app.get("/api/remote-access")
async def remote_access_get():
    ra = load_config().get("remote_access") or {}
    return {"ok": True, "enabled": bool(ra.get("enabled")),
            "token": ra.get("token", ""),
            "lan_url": f"http://{_lan_ip()}:8300/?key={ra.get('token', '')}" if ra.get("enabled") else ""}


@app.post("/api/remote-access")
async def remote_access_post(body: RemoteAccessIn):
    cfg = load_config()
    ra = cfg.setdefault("remote_access", {"enabled": False, "token": ""})
    if body.regenerate or not ra.get("token"):
        import secrets
        ra["token"] = secrets.token_hex(4)   # 8 位短码：同 WiFi 场景够用且好输
    if body.enabled is not None:
        ra["enabled"] = bool(body.enabled)
    save_config(cfg)
    note = ""
    if ra["enabled"]:
        note = "已开启——服务需重启后生效；手机与电脑须同一 WiFi"
        # 防火墙放行（需管理员；失败不影响绑定，只在局域网内被拦时需要手动放行）
        import subprocess
        try:
            subprocess.run(
                ["netsh", "advfirewall", "firewall", "add", "rule",
                 "name=futures-analyzer-8300", "dir=in", "action=allow",
                 "protocol=TCP", "localport=8300"],
                capture_output=True, timeout=8, check=True)
            note += "；防火墙已放行"
        except Exception:
            note += "；防火墙自动放行失败（需管理员）——若手机打不开，用管理员运行：netsh advfirewall firewall add rule name=futures-analyzer-8300 dir=in action=allow protocol=TCP localport=8300"
        _ths_log(f"远程访问已开启：http://{_lan_ip()}:8300/?key={ra['token']}")
    return {"ok": True, "enabled": ra["enabled"], "token": ra["token"],
            "lan_url": f"http://{_lan_ip()}:8300/?key={ra['token']}" if ra["enabled"] else "", "note": note}


@app.get("/api/remote-access/qr.svg")
async def remote_access_qr():
    """手机访问地址的二维码（设置弹窗里给手机扫）：扫一下就打开，访问码自动带上。
    远程访问没开启时返回 404。二维码里带着访问码，所以不缓存。"""
    ra = load_config().get("remote_access") or {}
    if not ra.get("enabled") or not ra.get("token"):
        raise HTTPException(status_code=404, detail="远程访问未开启")
    try:
        import io
        import segno
    except ImportError:
        raise HTTPException(status_code=503, detail="缺少二维码组件（pip install segno）")
    buf = io.BytesIO()
    segno.make(f"http://{_lan_ip()}:8300/?key={ra['token']}", error="m").save(
        buf, kind="svg", scale=6, border=2, dark="#2563eb")
    from fastapi.responses import Response
    return Response(content=buf.getvalue(), media_type="image/svg+xml",
                    headers={"Cache-Control": "no-store"})


# ------- 期货通盯屏同步端点（THS_SYNC 状态与 ths_sync_loop 定义在 lifespan 之前）-------

@app.get("/api/shield-state")
async def shield_state():
    """全方位盾状态：当前风险概览 + 日内统计"""
    positions = THS_SYNC.get("positions") or []
    today_str = _trading_day()
    today_log = [l for l in _SHIELD_STATE["trade_log"] if l.get("date") == today_str]
    closed_pnl = sum(l.get("final_pnl") or 0 for l in today_log if "closed_ts" in l)
    floating = sum(p.get("float_pnl") or 0 for p in positions)
    return {
        "ok": True,
        "active_positions": len(positions),
        "monitoring": THS_SYNC["enabled"],
        "scan_interval": "15s" if positions else "60s",
        "trade_log_count": len(_SHIELD_STATE["trade_log"]),
        "trade_log": _SHIELD_STATE["trade_log"][-10:],
        "active_alerts": _SHIELD_STATE.get("active_alerts") or [],
        "prev_positions": list(_SHIELD_STATE["prev_positions"].keys()),
        "account": THS_SYNC.get("account") or {},
        "daily": {
            "trades_today": len(today_log),
            "closed_pnl": round(closed_pnl, 1),
            "floating_pnl": round(floating, 1),
            "total_pnl": round(closed_pnl + floating, 1),
        },
    }


_DESK_CACHE: dict = {"data": None, "ts": 0.0, "refreshing": False, "wall": 0.0}


# 中国期货时段（简化模型：夜盘21-23 / 日盘 9-10:15,10:30-11:30,13:30-15；周六全天+周日休市）
def _market_session(now: Optional[datetime] = None) -> dict:
    from datetime import timedelta
    now = now or datetime.now()
    wd, t = now.weekday(), now.time()  # 5=六 6=日
    h, m = t.hour, t.minute

    def _next(day_offset: int, hh: int, mm: int) -> datetime:
        d = now + timedelta(days=day_offset)
        return d.replace(hour=hh, minute=mm, second=0, microsecond=0)

    def _pack(state: str, label: str, next_dt: datetime, next_label: str) -> dict:
        return {"state": state, "label": label, "next_label": next_label,
                "next_ts": int(next_dt.timestamp() * 1000),
                "countdown_s": max(0, int((next_dt - now).total_seconds()))}

    # 夜盘零点前后的尾巴：23 点以后金属到 01:00、黄金白银原油到 02:30 还在走；周五夜盘归下周一的交易日，周六凌晨照走。
    # 以前一到 23 点、过了 01 点就写「休市」，那几个小时里黄金、原油明明还在走
    #（2026-12-08 周二 01:31 看原油实盘，安卓顶栏写着「凌晨休市」，电脑版同一套逻辑）
    after_trading_night = 1 <= wd <= 5              # 周二到周六的凌晨，接着前一个交易日的夜盘
    if h >= 23 or h < 3:
        if (h < 1 and after_trading_night) or (h >= 23 and wd <= 4):
            return _pack("night", "夜盘跨零点", _next(1 if h >= 23 else 0, 1, 0), "夜盘收盘 01:00")
        if after_trading_night and (h < 2 or (h == 2 and m < 30)):
            return _pack("night", "夜盘后半段", _next(0, 2, 30), "夜盘收盘 02:30")
        if wd == 5 or wd == 6:                      # 周六 02:30 以后、周日
            return _pack("closed", "周末休市", _next(2 if wd == 5 else 1, 9, 0), "周一日盘 09:00")
        if after_trading_night:
            return _pack("closed", "凌晨休市", _next(0, 9, 0), "日盘 09:00")
        return _pack("closed", "隔夜休市", _next(0, 9, 0), "日盘 09:00")     # 周一凌晨
    if wd == 5 or wd == 6:                          # 周末 → 周一 09:00
        days = 7 - wd if wd == 5 else 1
        return _pack("closed", "周末休市", _next(days, 9, 0), "周一日盘 09:00")
    if h >= 21:                                     # 夜盘
        if wd == 4:                                 # 周五夜里：下一节是下周一的日盘
            return _pack("night", "夜盘交易中", _next(3, 9, 0), "周一日盘 09:00")
        return _pack("night", "夜盘交易中", _next(1, 9, 0), "日盘 09:00")
    if h < 9:                                    # 盘前
        return _pack("closed", "盘前", _next(0, 9, 0), "日盘 09:00")
    if h == 9 or (h == 10 and m < 15):           # 日盘第一节
        return _pack("day", "日盘交易中", _next(0, 10, 15), "小节休息 10:15")
    if h == 10 and m < 30:                       # 小节休息
        return _pack("break", "小节休息", _next(0, 10, 30), "日盘 10:30")
    if h == 10 or (h == 11 and m < 30):          # 日盘第二节
        return _pack("day", "日盘交易中", _next(0, 11, 30), "午间休市 11:30")
    if h == 11 or h == 12 or (h == 13 and m < 30):   # 午休
        return _pack("break", "午间休市", _next(0, 13, 30), "日盘 13:30")
    if h == 13 or h == 14:                       # 日盘下午
        return _pack("day", "日盘交易中", _next(0, 15, 0), "收盘 15:00")
    return _pack("closed", "已收盘", _next(0 if h < 21 else 1, 21, 0), "夜盘 21:00")


def _equity_day_start(td: str) -> Optional[float]:
    """某个交易日第一个权益采样（元）；当天没有采样返回 None。权益历史按时间追加，取到的第一条就是。"""
    try:
        eq_file = BASE_DIR / "equity_history.json"
        if not eq_file.exists():
            return None
        for h in json.loads(eq_file.read_text(encoding="utf-8")):
            if h.get("ts") and _trading_day(datetime.fromtimestamp(h["ts"] / 1000)) == td:
                return float(h["equity"])
    except Exception:
        pass
    return None


def _equity_last(max_age_days: int = 7) -> Optional[float]:
    """最近一次权益采样（元），太久（默认 7 天）就不采信。期货通还没连上时，用它当风险计算的基数。"""
    try:
        eq_file = BASE_DIR / "equity_history.json"
        if not eq_file.exists():
            return None
        hist = json.loads(eq_file.read_text(encoding="utf-8"))
        if not hist or not hist[-1].get("ts"):
            return None
        if time.time() * 1000 - hist[-1]["ts"] > max_age_days * 86400 * 1000:
            return None
        return float(hist[-1]["equity"])
    except Exception:
        return None


def _today_pnl_yuan(trades: list, today: str) -> tuple:
    """今日盈亏（元）→ (盈亏, 计算基数权益, 口径)。
    优先用真实权益变化（当日第一个采样 → 现在，含手续费和系统没看到的成交）；
    当天没有采样，就把今天已平的单子逐笔折成元再合计——跨品种的点不能直接加。
    基数 = 当日起始权益；取不到时退回手填的 account_size，再退回当前权益，最后退回最近一次采样（7 天内）。
    都没有才是 0，调用方要判。"""
    eq_now = float((THS_SYNC.get("account") or {}).get("equity") or 0)
    eq_start = _equity_day_start(today)
    if eq_now > 0 and eq_start:
        return eq_now - eq_start, eq_start, "按账户权益变化"
    realized = 0.0
    for t in trades:
        if t.get("date") == today and t.get("status") == "closed" and t.get("result_pts") is not None:
            y = _t_yuan(t)
            if y is not None:
                realized += y
    eq_last = _equity_last()
    base = (float(load_config()["discipline"].get("account_size") or 0) or eq_start or eq_now or eq_last or 0.0)
    return realized, base, "按逐笔金额合计"


@app.get("/api/equity-curve")
async def equity_curve():
    """权益曲线：逐采样折线 + 峰值/回撤 + 交易日聚合。工作台盾卡渲染。
    采样只在期货通开着、盾扫描到账户权益时才有——所以一定带上「数据截至」，过期要标出来。"""
    eq_file = BASE_DIR / "equity_history.json"
    if not eq_file.exists():
        return {"ok": True, "points": [], "peak": None, "drawdown_pct": None, "asof": None, "stale": True, "n": 0,
                "note": "尚无数据（期货通开着时自动积累）"}
    hist = json.loads(eq_file.read_text(encoding="utf-8"))
    if len(hist) < 2:
        return {"ok": True, "points": [], "peak": None, "drawdown_pct": None, "asof": None, "stale": True, "n": len(hist),
                "note": f"仅 {len(hist)} 个采样点（≥2 出图）"}
    points = [{"ts": h["ts"], "eq": h["equity"]} for h in hist]
    peak = max(h["equity"] for h in hist)
    last = hist[-1]["equity"]
    dd_pct = round((last - peak) / peak * 100, 2) if peak > 0 else 0
    last_ts = hist[-1].get("ts") or 0
    age_h = max(0.0, (time.time() * 1000 - last_ts) / 3600000)
    # 逐交易日起始/结束
    day_map: dict[str, list] = {}
    for h in hist:
        td = _trading_day(datetime.fromtimestamp(h["ts"] / 1000))
        day_map.setdefault(td, []).append(h["equity"])
    days = [{"day": d, "open": v[0], "close": v[-1],
             "chg_pct": round((v[-1] - v[0]) / v[0] * 100, 2) if v[0] else 0}
            for d, v in sorted(day_map.items())]
    return {"ok": True, "points": points, "peak": peak, "last": last,
            "drawdown_pct": dd_pct, "days": days,
            "range_pct": round((last - hist[0]["equity"]) / hist[0]["equity"] * 100, 2) if hist[0]["equity"] else 0,
            "last_ts": last_ts,
            "asof": datetime.fromtimestamp(last_ts / 1000).strftime("%m-%d %H:%M") if last_ts else None,
            "age_hours": round(age_h, 1),
            "stale": age_h > 26,      # 超过一个交易日没更新
            "n": len(hist)}


@app.get("/api/behavior-clock")
async def behavior_clock():
    """日内盈亏热力钟：按开仓小时聚合盈亏/胜率/频率——精确时间戳才有此精度。
    跨品种只合计金额（各品种的点不能相加）：total / total_yuan / avg 的单位都是元。"""
    trades = _load_trades()
    # 回报单有精确时间戳；镜像/手动的 ts 也是毫秒
    timed = [t for t in trades if t.get("ts") and t.get("status") == "closed"
             and t.get("result_pts") is not None]
    hours: dict[int, list] = {}
    for t in timed:
        y = _t_yuan(t)
        if y is not None:
            hours.setdefault(datetime.fromtimestamp(t["ts"] / 1000).hour, []).append(y)
    clock = []
    for h in sorted(hours):
        ys = hours[h]
        wins = sum(1 for y in ys if y > 0)
        clock.append({
            "hour": h, "n": len(ys),
            "total": round(sum(ys), 1), "total_yuan": round(sum(ys), 1),
            "avg": round(sum(ys) / len(ys), 1),
            "win_rate": round(wins / len(ys) * 100, 1),
        })
    # 最赚钱/最亏钱时段
    best = max(clock, key=lambda c: c["total"]) if clock else None
    worst = min(clock, key=lambda c: c["total"]) if clock else None
    return {"ok": True, "clock": clock, "best": best, "worst": worst,
            "total_timed": len(timed)}


@app.get("/api/behavior-streaks")
async def behavior_streaks():
    """连胜/连亏分析：streak 分布 + 亏后/赚后下一笔的金额与多久再开。
    跨品种只合计金额；两组都给出来，单看"亏后下一笔"容易把噪声讲成因果。"""
    trades = _load_trades()
    closed = sorted([t for t in trades if t["status"] == "closed"
                     and t.get("result_pts") is not None and t.get("closed_ts") and t.get("ts")
                     and _t_yuan(t) is not None],
                    key=lambda t: t["ts"])
    if len(closed) < 3:
        return {"ok": True, "streaks": [], "after_loss": {}, "after_win": {}, "note": "≥3 笔出 streak"}
    # streak 检测（按平仓先后；平推的单子跳过，见 _streak_stats）
    by_close = sorted(closed, key=lambda t: t["closed_ts"])
    _st = _streak_stats([_t_yuan(t) or 0 for t in by_close])
    streaks = _st["streaks"]
    # 亏后/赚后下一笔（按开仓先后；每笔只归一次）
    buckets = {"L": [], "W": []}
    gaps = []
    for i, c in enumerate(closed):
        nxt = closed[i + 1] if i + 1 < len(closed) else None
        if not nxt:
            continue
        gap = (nxt["ts"] - c["closed_ts"]) / 60000
        if not (0 <= gap <= 1440):
            continue
        buckets["L" if _t_yuan(c) < 0 else "W"].append(_t_yuan(nxt))
        if _t_yuan(c) < 0:
            gaps.append(round(gap, 1))

    def _after(ys):
        if not ys:
            return {"n": 0}
        return {"n": len(ys), "total_yuan": round(sum(ys), 1),
                "avg_yuan": round(sum(ys) / len(ys), 1),
                "win_rate": round(sum(1 for y in ys if y > 0) / len(ys) * 100, 1)}

    return {
        "ok": True, "streaks": streaks[-20:],
        "max_win_streak": _st["max_win"],
        "max_loss_streak": _st["max_loss"],
        "after_loss": dict(_after(buckets["L"]),
                           avg_gap_min=round(sum(gaps) / len(gaps), 1) if gaps else None),
        "after_win": _after(buckets["W"]),
    }


@app.get("/api/portfolio-heat")
async def portfolio_heat():
    """组合热度：所有持仓的满打亏损（点×乘数×手数）+ 相关组重叠折扣。
    一个数字告诉你"如果全部止损，你会亏多少"——超频/相关性盲区的终极指标。"""
    positions = THS_SYNC.get("positions") or []
    trades_open = [t for t in _load_trades() if t.get("status") == "open" and _is_real_live(t)]
    # 合并 THS 直读 + 记录中的 open 单
    all_pos = []
    for p in positions:
        all_pos.append({"symbol": p.get("symbol", ""), "direction": p.get("direction", "long"),
                        "lots": p.get("lots") or 1, "entry": p.get("avg_entry") or 0,
                        "float_pnl": p.get("float_pnl") or 0, "mult": p.get("mult")})
    for t in trades_open:
        pref = t["symbol"]
        if not any(_ths_pref(p["symbol"]) == pref for p in all_pos):
            mult = CONTRACT_MULTIPLIER.get(_variety_prefix(pref), 10)
            all_pos.append({"symbol": pref, "direction": t["direction"],
                            "lots": t.get("lots", 1), "entry": t.get("entry", 0),
                            "float_pnl": None, "mult": mult})
    if not all_pos:
        return {"ok": True, "positions": 0, "total_risk_yuan": 0, "heat_pct": 0,
                "groups": [], "note": "空仓——组合热度为零"}
    acct = THS_SYNC.get("account") or {}
    equity = float(acct.get("equity") or 0) or float(load_config()["discipline"].get("account_size") or 0)
    total_risk = 0.0
    groups: dict[str, list] = {}
    for p in all_pos:
        pref = _ths_pref(p.get("symbol", ""))
        mult = p.get("mult") or CONTRACT_MULTIPLIER.get(_variety_prefix(pref), 10)
        entry = p.get("entry") or 0
        # 默认止损=开仓价 1%（与盾一致）
        stop_pts = max(8, round(entry * 0.01, 1)) if entry else 20
        risk = stop_pts * mult * (p.get("lots") or 1)
        # 加上已有浮亏（更悲观但真实）
        fp = p.get("float_pnl")
        floating = abs(fp) * mult * (p.get("lots") or 1) if (fp is not None and fp < 0) else 0.0
        risk += floating
        p["_risk"], p["_float"] = risk, floating      # detail 用
        total_risk += risk
        # 相关组
        for gname, members in CORR_GROUPS.items():
            if _variety_prefix(pref) in members:
                groups.setdefault(gname, []).append({"sym": pref, "risk": round(risk, 0),
                                                      "dir": p["direction"]})
    # 相关组重叠=隐形杠杆（同组同向≥2 个 → 实际风险 > 名义分散）
    overlap_warnings = []
    for gname, members in groups.items():
        same_dir = {}
        for m in members:
            same_dir.setdefault(m["dir"], []).append(m["sym"])
        for dirn, syms in same_dir.items():
            if len(syms) >= 2:
                grp_risk = sum(m["risk"] for m in members if m["dir"] == dirn)
                overlap_warnings.append({
                    "group": gname, "direction": dirn, "symbols": syms,
                    "risk_yuan": round(grp_risk, 0),
                    "note": f"{gname} {'同多' if dirn=='long' else '同空'} {len(syms)} 个（{','.join(syms)}）"
                            f"— 实际是一笔 {grp_risk:,.0f} 元的大注"})
    heat_pct = round(total_risk / equity * 100, 1) if equity > 0 else None
    return {
        "ok": True, "positions": len(all_pos),
        "total_risk_yuan": round(total_risk, 0),
        "equity": equity, "heat_pct": heat_pct,
        "groups": overlap_warnings,
        # 明细与合计同一口径：满打亏损 + 已有浮亏，乘数按品种查表
        "detail": [{"sym": _ths_pref(p["symbol"]), "risk": round(p["_risk"], 0),
                    "floating_yuan": round(p["_float"], 0)} for p in all_pos],
    }


@app.get("/api/shield-counterfactual")
async def shield_counterfactual():
    """历史体检（金额口径）：真实历史里，落在当前红线内的交易合计是多少钱。
    红线 = 判停品种 / 方向禁令 / 失血时段，都来自实录风控档案。
    局限必须一起带着：这些红线就是从这同一批交易的亏损里总结出来的（样本内），
    结果只说明"红线覆盖了你过去的亏损"，不是对未来的证明。
    旧版把不同品种的点数直接相加，还把它叫做"价值证明……少做=多赚"，两处都不对。"""
    trades = [t for t in _load_full_trades() if t.get("status") == "closed"
              and t.get("result_pts") is not None and t.get("source") != "auto" and t.get("id")]
    if len(trades) < 10:
        return {"ok": True, "note": "历史记录不足（≥10 笔出报告）", "total_trades": len(trades)}
    rp = _risk_profile()
    rp_syms = rp.get("symbols", {})
    bad_hours = {h["hour"] for h in rp.get("bad_hours", [])}
    RED_RULES = ["判停品种", "方向禁令", "失血时段"]
    first_hit: dict[str, str] = {}          # 交易 id → 命中的第一条红线（一笔只归一条）
    for t in trades:
        ts = t.get("ts") or t.get("closed_ts") or 0
        hour = datetime.fromtimestamp(ts / 1000).hour if ts else None
        sv = rp_syms.get(t.get("symbol", ""), {})
        rule = None
        if sv.get("verdict") == "停":
            rule = "判停品种"
        elif sv.get("dir_ban") == t.get("direction"):
            rule = "方向禁令"
        elif hour in bad_hours:
            rule = "失血时段"
        if rule:
            first_hit.setdefault(t["id"], rule)
    per_rule = {r: {"n": 0, "yuan": 0.0, "wins": 0} for r in RED_RULES}
    actual_y = blocked_y = 0.0
    n_money = 0
    for t in trades:
        y = _t_yuan(t)
        if y is None:
            continue
        n_money += 1
        actual_y += y
        r = first_hit.get(t["id"])
        if r:
            blocked_y += y
            d = per_rule[r]
            d["n"] += 1
            d["yuan"] += y
            d["wins"] += 1 if y > 0 else 0
    blocked_n = sum(v["n"] for v in per_rule.values())
    al = _history_facts()["reopen"]["after_loss"]
    caveat = ("红线是从这同一批交易的亏损里总结出来的（样本内）；本项只说明红线覆盖了你过去的亏损，不等于以后照做就会赚。"
              "「亏损后 30 分钟内再开」这类行为并不比赚后再开更差，不计入红线。")
    return {
        "ok": True, "total_trades": len(trades), "n_with_money": n_money,
        "actual_yuan": round(actual_y, 1),
        "blocked_n": blocked_n, "blocked_pct": round(blocked_n / len(trades) * 100, 1),
        "blocked_yuan": round(blocked_y, 1),
        "would_yuan": round(actual_y - blocked_y, 1),
        "by_rule": {r: {"n": v["n"], "yuan": round(v["yuan"], 1), "wins": v["wins"]} for r, v in per_rule.items()},
        "behavior": {"after_loss_reopen_30min": {"n": al["n"], "wins": al["wins"], "yuan": round(al["yuan"], 1)}},
        "caveat": caveat,
        "note": (f"{len(trades)} 笔真实交易合计 {actual_y:+,.0f} 元；其中落在当前红线内的 {blocked_n} 笔为 "
                 f"{blocked_y:+,.0f} 元，其余 {len(trades) - blocked_n} 笔为 {actual_y - blocked_y:+,.0f} 元"),
    }


@app.get("/api/market-pulse")
async def market_pulse():
    """市场脉搏：时段+倒计时 + 账户 + 日内盈亏 + 告警汇总（工作台顶部条，15s 一刷）"""
    positions = THS_SYNC.get("positions") or []
    today_str = _trading_day()
    today_log = [l for l in _SHIELD_STATE["trade_log"] if l.get("date") == today_str]
    closed_pnl = sum(l.get("final_pnl") or 0 for l in today_log if "closed_ts" in l)
    floating = sum(p.get("float_pnl") or 0 for p in positions)

    # 点数按品种折成元再合计（跨品种的点不能加；上面的点数合计只为兼容旧字段保留，不要再拿来显示）
    def _yuan_of(sym, pts, lots) -> float:
        m = CONTRACT_MULTIPLIER.get(_variety_prefix(_ths_pref(sym or "")), 10)
        return float(pts or 0) * m * float(lots or 1)

    closed_yuan = sum(_yuan_of(l.get("symbol", ""), l.get("final_pnl"), l.get("lots")) for l in today_log if "closed_ts" in l)
    floating_yuan = sum(_yuan_of(p.get("symbol", ""), p.get("float_pnl"), p.get("lots")) for p in positions)
    alerts = _SHIELD_STATE.get("active_alerts") or []
    # ★ 组合热度（快速版：点×乘数×手数合计；详细版走 /api/portfolio-heat）
    heat_risk = 0.0
    for p in positions:
        _mult = CONTRACT_MULTIPLIER.get(_variety_prefix(_ths_pref(p.get("symbol", ""))), 10)
        _entry = p.get("avg_entry") or 0
        _stop = max(8, round(_entry * 0.01, 1)) if _entry else 20
        heat_risk += _stop * _mult * (p.get("lots") or 1)
        _fp = p.get("float_pnl")
        if _fp is not None and _fp < 0:
            heat_risk += abs(_fp) * _mult * (p.get("lots") or 1)
    _eq = float((THS_SYNC.get("account") or {}).get("equity") or 0)
    heat_pct = round(heat_risk / _eq * 100, 1) if _eq > 0 else None

    # ★ 今日盾拦截计数（fatal+warn 各多少次——"今天盾为你拦了多少刀"）
    _now_ms = int(time.time() * 1000)
    today_alerts = sum(1 for k, v in _SHIELD_STATE.get("alert_repeat", {}).items()
                       if v > _now_ms - 24 * 3600 * 1000)

    return {
        "ok": True,
        "session": _market_session(),
        "account": THS_SYNC.get("account") or {},
        "daily": {
            "trades_today": len(today_log),
            "closed_pnl": round(closed_pnl, 1),
            "floating_pnl": round(floating, 1),
            "total_pnl": round(closed_pnl + floating, 1),
            "closed_yuan": round(closed_yuan, 1),
            "floating_yuan": round(floating_yuan, 1),
            "total_yuan": round(closed_yuan + floating_yuan, 1),
        },
        "positions": len(positions),
        "watch_n": len(_MONITOR["watch"]),
        "heat_pct": heat_pct,
        "heat_yuan": round(heat_risk, 0),
        "shield_alerts_today": today_alerts,
        "fatal": sum(1 for a in alerts if a.get("level") == "fatal"),
        "warn": sum(1 for a in alerts if a.get("level") == "warn"),
        "ths_ok": bool((THS_SYNC.get("last") or {}).get("ok")),
        "mirror": THS_SYNC.get("mirror", False),
    }


@app.get("/api/trading-desk")
async def trading_desk():
    """统一交易台：信号 + 计划 + THS持仓 + 建议 → 一张表。
    60s 新鲜直回；过期但有旧数据 → 先回旧的、后台刷新（UI 永不等 30s 冷算）。"""
    now_loop = asyncio.get_event_loop().time()
    if _DESK_CACHE["data"] and now_loop - _DESK_CACHE["ts"] < 60:
        return _DESK_CACHE["data"]
    if _DESK_CACHE["data"]:
        if not _DESK_CACHE["refreshing"]:
            _DESK_CACHE["refreshing"] = True

            async def _bg_refresh():
                try:
                    result = await _compute_trading_desk()
                    _DESK_CACHE.update(data=result, ts=asyncio.get_event_loop().time(), wall=time.time())
                finally:
                    _DESK_CACHE["refreshing"] = False
            asyncio.create_task(_bg_refresh())
        return _DESK_CACHE["data"]
    result = await _compute_trading_desk()
    _DESK_CACHE.update(data=result, ts=now_loop, wall=time.time())
    return result


async def _compute_trading_desk():
    """统一交易台：信号 + 计划 + THS持仓 + 建议 → 一张表。
    合并原 盘面信号/交易计划/期货通盯屏 三张卡。"""
    import re as _re
    rp = _risk_profile()
    rp_syms = rp.get("symbols", {})
    ths_quotes = THS_SYNC.get("quotes") or []
    ths_positions = THS_SYNC.get("positions") or []
    # ★ symbol_map：优先内存（THS 刚扫的），兜底 config 持久化（THS 关闭后不丢）
    sym_map = THS_SYNC.get("symbol_map") or {}
    if not sym_map:
        try:
            sym_map = load_config().get("ths_symbol_map") or {}
            THS_SYNC["symbol_map"] = sym_map  # 回填内存
        except Exception:
            pass
    cfg = load_config()["discipline"]

    # ① 以 THS 自选为品种集（数据源），空时用 THS quotes 或 Core16 兜底
    syms = sorted(_MONITOR["watch"])[:12]
    if not syms and ths_quotes:
        # THS 扫描有结果但 watch 还没同步 → 直接从 THS quotes 提取
        syms = sorted({_ths_pref(q["code"]) for q in ths_quotes if q.get("code")})[:12]
    if not syms:
        syms = ["RB0", "SA0", "MA0", "TA0", "FG0", "M0", "C0", "RM0"]
    desk = {}
    for sym in syms:
        try:
            snap = await psych_snapshot(sym)
            sig = _signal_from_snapshot(sym, snap, rp_syms)
            _track_signal(sym, sig)   # ★ 命中率自校准：交易台主路径也落账
        except Exception:
            sig = {"direction": "watch", "confidence": 0, "evidence": [], "trap_risk": 0,
                   "regime": "", "capital_flow": "", "last": None, "change_pct": None,
                   "name": "", "risk_note": "", "timeframes": {}}
        mapping = sym_map.get(sym, {})
        ths_code = mapping.get("ths_code", sym)  # ★ 有缓存用 THS 代码（MA2701），无缓存用连续（MA0）
        # ★ 名称：THS scan 有就用 THS 格式（菜粕2701），没有就用静态映射去掉"连续"
        _prefix_cn = {
            "TA": "PTA", "V": "PVC", "PP": "聚丙烯", "EG": "乙二醇", "SA": "纯碱",
            "RB": "螺纹钢", "HC": "热卷", "MA": "甲醇", "M": "豆粕", "RM": "菜粕",
            "C": "玉米", "A": "豆一", "FG": "玻璃", "SC": "原油", "I": "铁矿石",
            "SR": "白糖", "Y": "豆油", "P": "棕榈油", "AU": "黄金", "AG": "白银",
        }
        fallback_name = _prefix_cn.get(_variety_prefix(sym), "")
        if not fallback_name:
            fallback_name = (sig.get("name") or "").replace("连续", "").strip()
        ths_name = mapping.get("ths_name", "") or fallback_name
        # 计划信息（仅 direction≠watch 且 conf≥50）
        plan = None
        if sig["direction"] != "watch" and sig["confidence"] >= 50:
            last = sig.get("last") or 0
            if last:
                pb = round(last * 0.003, 1)
                direction = sig["direction"]
                if direction == "long":
                    plan = {"entry_zone": f"{last-pb:.0f}~{last:.0f}", "stop": round(last-pb-20, 0), "target": round(last+40, 0)}
                else:
                    plan = {"entry_zone": f"{last:.0f}~{last+pb:.0f}", "stop": round(last+pb+20, 0), "target": round(last-40, 0)}
                lots = 1
                sv = rp_syms.get(sym, {})
                if sv.get("verdict") == "减":
                    lots = 1
                elif cfg.get("account_size", 0) > 0:
                    mult = CONTRACT_MULTIPLIER.get(_variety_prefix(sym), 10)
                    budget = cfg["account_size"] * cfg.get("risk_per_trade", 1) / 100
                    lots = max(1, int(budget / (20 * mult)))
                plan["lots"] = lots

        # 持仓信息（THS 扫描到该品种的持仓）
        position = None
        for p in ths_positions:
            if _ths_pref(p.get("symbol", "")) == sym:
                adv = _position_advice(p, sig)
                sv2 = rp_syms.get(sym, {})
                if sv2.get("verdict") == "停":
                    adv["risk_note"] = "G12 判停"
                elif sv2.get("verdict") == "减":
                    adv["risk_note"] = "手数减半"
                position = {
                    "lots": p.get("lots"), "entry": p.get("avg_entry"),
                    "float_pnl": p.get("float_pnl"),
                    "health": adv["health"], "health_txt": adv["health_txt"],
                    "action": adv["action"], "action_detail": adv["action_detail"],
                    "stop_price": adv["stop_price"], "target_price": adv["target_price"],
                    "risk_note": adv.get("risk_note", ""),
                }
                break

        # 品种级信号战绩：引擎在这个品种上命中了几次（只算有效、已结算的样本）
        _sym_acc, _sym_ci, _anti = "", None, False
        try:
            if time.time() - _SIG_ACC_SYNCED["ts"] > 60:
                _refresh_sim_band_acc()
            _s_settled = [e for e in _sig_valid_settled() if e["symbol"] == sym]
            if len(_s_settled) >= 3:
                _s_hits = sum(1 for e in _s_settled if e["hit"])
                _sym_acc = f"{_s_hits}/{len(_s_settled)}"
                _sym_ci = list(_wilson(_s_hits, len(_s_settled)))
            _anti = sym in _SYM_ANTI       # 只有"显著差于抛硬币"的品种才会在这里
        except Exception:
            pass

        desk[sym] = {
            "symbol": sym, "ths_code": ths_code, "ths_name": ths_name,
            "direction": sig["direction"], "confidence": sig["confidence"],
            "last": sig.get("last"), "change_pct": sig.get("change_pct"),
            "regime": sig.get("regime", ""), "capital_flow": sig.get("capital_flow", ""),
            "trap_risk": sig.get("trap_risk", 0),
            "risk_note": sig.get("risk_note", ""),
            "evidence": sig.get("evidence", [])[:3],
            "plan": plan, "position": position,
            "sym_acc": _sym_acc, "anti": _anti, "sym_ci": _sym_ci,
            "calibrated": _SIG_CALIB.get(int(sig["confidence"] // 10) * 10),
        }
        # ★ 行级风险着色：红=高危(陷阱≥70/判停) 黄=谨慎(陷阱≥50/减半) 绿=安全
        trap = sig.get("trap_risk", 0) or 0
        sv_check = rp_syms.get(sym, {})
        if trap >= 70 or sv_check.get("verdict") == "停":
            desk[sym]["risk_level"] = "danger"
        elif trap >= 50 or sv_check.get("verdict") == "减":
            desk[sym]["risk_level"] = "caution"
        else:
            desk[sym]["risk_level"] = "safe"

    # 排序：有持仓的在前 → 置信度降序
    items = sorted(desk.values(),
                   key=lambda x: (0 if x["position"] else 1, -x["confidence"]))
    return {"ok": True, "items": items, "count": len(items),
            "holding_count": sum(1 for x in items if x["position"])}


@app.get("/api/trade-plan")
async def trade_plan():
    """今日交易计划：基于当前信号 + 风控红线 → 可操作的开仓清单。
    每个品种给出：方向、建议入场区、止损、目标、手数建议、置信度。"""
    syms = sorted(set(_MONITOR["watch"]) | {"RB0", "SA0", "MA0", "TA0", "FG0",
                   "M0", "C0", "RM0", "V0", "AU0", "AG0", "SC0", "I0", "SR0", "Y0", "A0"})[:16]
    rp = _risk_profile()
    rp_syms = rp.get("symbols", {})
    cfg = load_config()["discipline"]
    plans = []

    for sym in syms:
        try:
            snap = await psych_snapshot(sym)
        except Exception:
            continue
        sig = _signal_from_snapshot(sym, snap, rp_syms)
        if sig["direction"] == "watch" or sig["confidence"] < 50:
            continue
        sv = rp_syms.get(sym, {})
        if sv.get("verdict") == "停":
            continue  # 判停品种不出计划

        direction = sig["direction"]
        conf = sig["confidence"]
        last = sig.get("last") or 0
        if not last:
            continue

        # 入场区：当前价 ± 回调空间
        pullback = round(last * 0.003, 1)  # 0.3% 回调
        if direction == "long":
            entry_zone = f"{last - pullback:.0f} ~ {last:.0f}"
            stop = round(last - pullback - 20, 0)
            target = round(last + 40, 0)
        else:
            entry_zone = f"{last:.0f} ~ {last + pullback:.0f}"
            stop = round(last + pullback + 20, 0)
            target = round(last - 40, 0)

        # 手数建议
        lots = 1
        risk_note = ""
        if sv.get("verdict") == "减":
            lots = 1
            risk_note = "⚠️ 减半品种，最多 1 手"
        elif cfg.get("account_size", 0) > 0:
            mult = CONTRACT_MULTIPLIER.get(_variety_prefix(sym), 10)
            budget = cfg["account_size"] * cfg.get("risk_per_trade", 1) / 100
            lots = max(1, int(budget / (20 * mult)))

        plans.append({
            "symbol": sym,
            "name": sig.get("name", ""),
            "direction": direction,
            "confidence": conf,
            "last": last,
            "entry_zone": entry_zone,
            "stop": stop,
            "target": target,
            "lots": lots,
            "risk_note": risk_note,
            "evidence": sig["evidence"][:3],
            "regime": sig.get("regime", ""),
            "capital_flow": sig.get("capital_flow", ""),
        })

    plans.sort(key=lambda p: -p["confidence"])
    return {"ok": True, "plans": plans[:5], "count": len(plans),
            "note": "基于当前信号+风控自动生成，开盘前 30 分钟内有效"}

@app.get("/api/ths-sync")
async def ths_sync_get():
    return {"ok": True, "enabled": THS_SYNC["enabled"], "mirror": THS_SYNC["mirror"],
            "last": THS_SYNC["last"], "quotes": THS_SYNC["quotes"],
            "positions": THS_SYNC["positions"], "log": THS_SYNC["log"],
            "symbol_map": THS_SYNC.get("symbol_map") or {},
            "fills": (THS_SYNC.get("fills") or [])[-30:],
            "fills_total": len(_ths_fills_load())}


class ThsSyncIn(BaseModel):
    enabled: Optional[bool] = None
    mirror: Optional[bool] = None


@app.post("/api/ths-sync")
async def ths_sync_post(body: ThsSyncIn):
    if body.enabled is not None or body.mirror is not None:
        cfg = load_config()
        ts_cfg = cfg.get("ths_sync") or {}
        if body.enabled is not None:
            THS_SYNC["enabled"] = ts_cfg["scan"] = bool(body.enabled)
            _ths_log("盯屏同步已" + ("开启" if body.enabled else "关闭"))
        if body.mirror is not None:
            THS_SYNC["mirror"] = ts_cfg["mirror"] = bool(body.mirror)
            _ths_log("镜像落账已" + ("开启" if body.mirror else "关闭"))
        cfg["ths_sync"] = ts_cfg
        save_config(cfg)
        if body.enabled and body.mirror is None:
            return {**await _ths_scan_once(), "enabled": True, "mirror": THS_SYNC["mirror"]}
    return {"ok": True, "enabled": THS_SYNC["enabled"], "mirror": THS_SYNC["mirror"]}


@app.post("/api/ths-sync/scan")
async def ths_sync_scan():
    """立即读一次（与开关无关）；镜像开启时顺带差分落账"""
    r = await _ths_scan_once()
    if THS_SYNC["mirror"] and r.get("ok"):
        r["mirror_acts"] = await _ths_mirror_sync(r.get("positions") or [])
    return r


@app.post("/api/ths-sync/sample")
async def ths_sync_sample():
    """采样当前期货通页面结构 → uia_sample.txt（校准持仓提取器用：
    在期货通里切到交易页并登录后点这个按钮）"""

    def _run():
        hwnd = _ths_hwnd()
        if not hwnd:
            return None
        return _ths_uia_texts(hwnd)

    texts = await asyncio.to_thread(_run)
    if texts is None:
        raise HTTPException(status_code=503, detail="没找到期货通窗口")
    (BASE_DIR / "uia_sample.txt").write_text("\n".join(texts), encoding="utf-8")
    _ths_log(f"已采样 {len(texts)} 行页面结构 → uia_sample.txt")
    return {"ok": True, "lines": len(texts)}


# ---------------- 辅助下单（期货通 F9 键盘面板：UIA 填单 → 用户确认 → 提交）----------------
# 安全原则：填单可以自动，提交永远需要用户在本应用里二次点击；交易时段外拒绝。
_THS_ORDER = {"busy": False, "calibrated": False}


def _ths_open_order_panel() -> tuple[bool, str]:
    """还原+前台期货通并发 F9 打开键盘下单面板（已验证快捷键有效）。返回(成功, 说明)"""
    import ctypes
    from ctypes import wintypes
    user32 = ctypes.windll.user32
    hwnd = _ths_hwnd()
    if not hwnd:
        return False, "没找到期货通窗口"
    user32.ShowWindow(hwnd, 9)
    import time as _t
    _t.sleep(0.6)
    tid = ctypes.windll.kernel32.GetCurrentThreadId()
    hfg = user32.GetForegroundWindow()
    tfg = user32.GetWindowThreadProcessId(hfg, None)
    user32.AttachThreadInput(tid, tfg, True)
    user32.SetForegroundWindow(hwnd)
    _t.sleep(0.3)
    user32.PostMessageW(hwnd, 0x0100, 0x78, 0x00380001)  # WM_KEYDOWN F9
    user32.PostMessageW(hwnd, 0x0102, 0x78, 0x00380001)  # WM_CHAR
    user32.PostMessageW(hwnd, 0x0101, 0x78, 0xC0380001)  # WM_KEYUP
    user32.AttachThreadInput(tid, tfg, False)
    _t.sleep(2.5)
    return True, "F9 已发送（下单面板 2.5 秒后采样）"


@app.post("/api/ths-order/probe")
async def ths_order_probe():
    """辅助下单第一步：F9 打开下单面板并采样控件结构 → uia_order_sample.txt。
    交易登录后调用一次，据此写字段填充映射（填单→确认→提交三段式）。"""
    if _THS_ORDER["busy"]:
        raise HTTPException(status_code=429, detail="上一次操作未完成")
    _THS_ORDER["busy"] = True
    try:
        def _run():
            ok, msg = _ths_open_order_panel()
            if not ok:
                return None, msg
            hwnd = _ths_hwnd()
            texts = _ths_uia_texts(hwnd)
            (BASE_DIR / "uia_order_sample.txt").write_text("\n".join(texts), encoding="utf-8")
            return len(texts), msg

        n, msg = await asyncio.to_thread(_run)
        if n is None:
            raise HTTPException(status_code=503, detail=msg)
        _ths_log(f"下单面板采样 {n} 行 → uia_order_sample.txt")
        # 找下单面板特征判断是否已登录
        logged = any(k in line for line in (BASE_DIR / "uia_order_sample.txt").read_text(encoding="utf-8").splitlines()
                     for k in ("买卖", "开平", "委托价", "下单"))
        return {"ok": True, "lines": n, "panel_detected": logged,
                "next": "字段映射校准中——面板结构已存档"}
    finally:
        _THS_ORDER["busy"] = False


# 填单字段模式（今晚 probe 采样后按 uia_order_sample.txt 实名微调）
_THS_ORDER_FIELDS = {
    "contract": ("合约", "代码", "合约代码"),
    "price": ("价格", "委托价", "委托价格"),
    "lots": ("手数", "数量"),
    "submit": ("下单", "买入", "卖出", "委托"),
}


def _ths_order_fill(symbol: str, direction: str, action: str, lots: float, price: Optional[float]) -> dict:
    """在 F9 键盘下单面板填单（CALIBRATION-PENDING：字段实名待今晚采样后定稿）。
    填单自动、提交不在此函数——提交必须经 /ths-order/confirm 且用户确认。"""
    import comtypes.client
    comtypes.client.GetModule("UIAutomationCore.dll")
    from comtypes.gen.UIAutomationClient import CUIAutomation, IUIAutomation, IUIAutomationValuePattern
    uia = comtypes.client.CreateObject(CUIAutomation, interface=IUIAutomation)
    hwnd = _ths_hwnd()
    if not hwnd:
        return {"ok": False, "err": "没找到期货通窗口"}
    root = uia.ElementFromHandle(hwnd)
    walker = uia.RawViewWalker
    found: dict[str, object] = {}

    def walk(node, depth=0):
        if len(found) == len(_THS_ORDER_FIELDS) or depth > 16:
            return
        try:
            ch = walker.GetFirstChildElement(node)
        except Exception:
            return
        while ch is not None:
            try:
                name = (ch.CurrentName or "").strip()
                ct = ch.CurrentControlType
                for field, kws in _THS_ORDER_FIELDS.items():
                    if field in found:
                        continue
                    if any(k in name for k in kws) and ct in (50004, 50002, 50010, 50033, 50030):
                        found[field] = ch
                walk(ch, depth + 1)
                ch = walker.GetNextSiblingElement(ch)
            except Exception:
                break

    walk(root)

    def _set(el, value: str) -> bool:
        try:
            unk = el.GetCurrentPattern(10002)  # ValuePattern
            if unk:
                unk.QueryInterface(IUIAutomationValuePattern).SetValue(value)
                return True
        except Exception:
            pass
        return False  # 采样定稿后可加 SetFocus+剪贴板粘贴兜底

    fills = {}
    if "contract" in found:
        fills["contract"] = _set(found["contract"], symbol)
    if "price" in found and price:
        fills["price"] = _set(found["price"], f"{price:.1f}")
    if "lots" in found:
        fills["lots"] = _set(found["lots"], str(int(lots)))
    # 方向/开平通常是单选钮组：采样后按实名点击（买/卖、开/平）
    fills["_direction_action"] = "TODO 采样后接钮点击"
    return {"ok": True, "filled": fills, "matched_fields": sorted(found.keys()),
            "note": "字段实名待 uia_order_sample.txt 校准"}


# ---------------------------------------------------------------- 行情基础层

QUOTE_TTL = 5.0        # 单合约行情缓存（秒），与前端轮询周期一致
DIR_TTL = 3600.0       # 合约目录缓存（秒）
DIR_FAIL_BACKOFF = 300.0
DAILY_TTL = 60.0
DAILY_TTL_CLOSED = 1800.0
MINUTE_TTL = 30.0
PSYCH_TTL = 60.0       # 心理博弈快照缓存（秒）
PSYCH_TTL_CLOSED = 300.0

_quote_cache: dict[str, tuple[float, dict]] = {}
_dir_cache: dict = {"ts": 0.0, "data": {}, "fail_ts": 0.0}
_daily_cache: dict[str, tuple[float, list, float]] = {}
_minute_cache: dict[tuple, tuple[float, list]] = {}
_psych_cache: dict[str, tuple[float, dict]] = {}

# 中金所品种前缀（IF/IH/IC/IM 股指，T/TF/TS/TL 国债）
_CFFEX_RE = re.compile(r"^(IF|IH|IC|IM|T|TF|TS|TL)\d")


def market_of(symbol: str) -> str:
    return "CFFEX" if _CFFEX_RE.match(symbol.upper()) else "CF"


# 国内期货夜盘收盘时间（分钟数，按品种前缀；夜盘统一 21:00 开始），None = 没有夜盘；表里没有的默认 23:00。
# 2026-12-06 拿 71 个品种的真实分钟线（12-02~12-05）逐个核过，核过的都列在这里，共 70 个（动力煤 ZC 没列：
# 基本没有成交，默认 23:00 和它的零星线对得上）。原来没列、被默认成 23:00 的无夜盘品种补成了 None——
# 表里没列 = 默认有夜盘，这是个坑，新品种上线要记得补（test_sessions.py 会查电脑版认识的品种是否都在表里）。
_NIGHT_CLOSE = {
    "SC": 150, "AU": 150, "AG": 150,                     # 原油/黄金/白银 至 02:30
    "CU": 60, "AL": 60, "ZN": 60, "PB": 60, "NI": 60,    # 金属 至 01:00
    "SN": 60, "SS": 60, "BC": 60, "AO": 60,
    "RB": 1380, "HC": 1380, "I": 1380, "J": 1380, "JM": 1380,                     # 黑色
    "M": 1380, "Y": 1380, "P": 1380, "OI": 1380, "RM": 1380, "C": 1380,           # 油脂油料 + 豆一豆二玉米淀粉（这四个也有夜盘，
    "A": 1380, "B": 1380, "CS": 1380,                                          #   12-02~12-05 三个晚上都是完整的 21:01–23:00）
    "TA": 1380, "MA": 1380, "EG": 1380, "EB": 1380, "PP": 1380, "L": 1380, "V": 1380, "PG": 1380,   # 能化
    "FG": 1380, "SA": 1380, "UR": 1380, "PX": 1380, "PF": 1380, "PR": 1380, "SH": 1380,   # 能化（瓶片 12-03 晚上多过一根 23:01，按 23:00 收）
    "BU": 1380, "RU": 1380, "NR": 1380, "LU": 1380, "FU": 1380, "BR": 1380,
    "CF": 1380, "SR": 1380, "CY": 1380, "SP": 1380,                             # 软商品 / 板材
    "AP": None, "CJ": None, "JD": None, "LH": None, "PK": None,     # 郑商所 / 大商所的无夜盘品种
    "EC": None, "LC": None, "SI": None, "UR": None, "SF": None, "SM": None, "WR": None,   # 能源中心 / 广期所 / 郑商所 / 上期所
    "IF": None, "IH": None, "IC": None, "IM": None, "T": None, "TF": None, "TS": None, "TL": None,  # 金融期货
}

_CFFEX_INDEX = frozenset({"IF", "IH", "IC", "IM"})      # 股指期货：09:30 开盘、没有小节休息、15:00 收
_CFFEX_BOND = frozenset({"T", "TF", "TS"})              # 国债期货：09:15 开盘、13:00 开盘、15:15 收
_COMMODITY_DAY = ((9 * 60, 10 * 60 + 15), (10 * 60 + 30, 11 * 60 + 30), (13 * 60 + 30, 15 * 60))


def day_sessions(prefix: str) -> tuple:
    """日盘各节 [开始, 结束)，分钟数。商品期货三节；股指期货 09:30–11:30、13:00–15:00；
    国债期货 13:00 开盘、15:15 收（T/TF/TS 09:15 开盘，TL 09:30）。金融期货按合约页写的交易时间——
    2026-12-06 核真实分钟线时股指和国债都是 09:31 起有第一根线，国债 09:15 开盘那一刻新浪没有给线。"""
    if prefix in _CFFEX_INDEX:
        return ((9 * 60 + 30, 11 * 60 + 30), (13 * 60, 15 * 60))
    if prefix in _CFFEX_BOND:
        return ((9 * 60 + 15, 11 * 60 + 30), (13 * 60, 15 * 60 + 15))
    if prefix == "TL":
        return ((9 * 60 + 30, 11 * 60 + 30), (13 * 60, 15 * 60 + 15))
    return _COMMODITY_DAY


def _night_close_min(prefix: str):
    if prefix in _NIGHT_CLOSE:
        v = _NIGHT_CLOSE[prefix]
        return v if v is not None else None
    return 23 * 60  # 默认 23:00（有夜盘品种）


def domestic_session_active(prefix: str, now: Optional[datetime] = None) -> bool:
    """单品种国内交易时段判断（日盘按品种分节，见 day_sessions + 品种分档夜盘）"""
    now = now or datetime.now()
    wd, t = now.weekday(), now.time()
    nm = t.hour * 60 + t.minute
    if wd <= 4:
        for a, b in day_sessions(prefix):
            if a <= nm < b:
                return True
    close = _night_close_min(prefix)
    if close is None:
        return False
    night_start = 21 * 60
    if close > night_start:
        return wd <= 4 and night_start <= nm < close
    if wd <= 4 and nm >= night_start:
        return True
    return (nm < close) and (wd == 5 or 1 <= wd <= 4)


def is_trading_time(now: Optional[datetime] = None) -> bool:
    """国内期货总体交易时段（任一品种在交易）：日盘 = 商品三节 ∪ 金融期货 → 09:00–11:30、13:00–15:15；夜盘最晚至 02:30"""
    now = now or datetime.now()
    wd, t = now.weekday(), now.time()
    nm = t.hour * 60 + t.minute
    if wd <= 4:
        if (9 * 60 <= nm < 11 * 60 + 30) or (13 * 60 <= nm < 15 * 60 + 15):
            return True
        if 21 * 60 <= nm:
            return True
    if nm < 150 and (wd == 5 or 1 <= wd <= 4):
        return True
    return False


def _fmt_time(raw) -> str:
    s = str(raw).strip()
    if re.fullmatch(r"\d{6}", s):
        return f"{s[0:2]}:{s[2:4]}:{s[4:6]}"
    return s


def _num(v):
    try:
        f = float(v)
        return f if f == f else None  # NaN -> None
    except (TypeError, ValueError):
        return None


async def get_directory(max_age: float = 0.0) -> dict[str, dict]:
    """主力合约目录：symbol(如 RB0) -> {name, exchange}"""
    loop_now = asyncio.get_event_loop().time()
    if max_age > 0 and _dir_cache["ts"] > 0 and loop_now - _dir_cache["ts"] <= max_age:
        return _dir_cache["data"]
    if loop_now - _dir_cache["ts"] > DIR_TTL:
        if loop_now - _dir_cache.get("fail_ts", 0.0) < DIR_FAIL_BACKOFF:
            return _dir_cache["data"]
        try:
            df = await call_ak(ak.futures_display_main_sina)
            _dir_cache["data"] = {
                str(row["symbol"]).upper(): {
                    "name": str(row["name"]),
                    "exchange": str(row["exchange"]).upper(),
                }
                for _, row in df.iterrows()
            }
            _dir_cache["ts"] = loop_now
        except Exception as e:
            _dir_cache["fail_ts"] = loop_now
            print(f"[get_directory] 目录刷新失败: {type(e).__name__}: {e}", flush=True)
    return _dir_cache["data"]


# 国际品种：实时快照（新浪 hf_）↔ 日线历史（新浪外盘日线）映射
INTL_SYMBOLS = {"WTI", "BRENT", "GOLD", "DXY"}
_INTL_HIST_MAP = {"WTI": "CL", "BRENT": "OIL", "GOLD": "GC"}
_INTL_DEFS = [
    {"symbol": "WTI", "name": "WTI 原油", "threshold": 1.0},
    {"symbol": "BRENT", "name": "布伦特原油", "threshold": 1.0},
    {"symbol": "GOLD", "name": "COMEX 黄金", "threshold": 0.6},
    {"symbol": "DXY", "name": "美元指数", "threshold": 0.3},
]
_INTL_HQ_URL = "https://hq.sinajs.cn/list=hf_CL,hf_OIL,hf_GC,DINIW"
_intl_cache: dict = {"ts": 0.0, "items": [], "by_sym": {}}
INTL_TTL = 30.0


def _merge_daily(rows: list, old: Optional[list]) -> list:
    """日线「今天这一根」出来的时候，新浪各个节点不是同时更新的（2026-12-16 收盘后每分钟看一次：甲醇 16:06 第一次出现，到 16:56 在有没有之间
    翻了 20 多次，出现了的那一根本身每次都一样）。新拿到的比上次见过的还短 → 把上次见过、这次没有的那几根接在后面：已经见过的一根不再丢，
    「日线最后一根是哪天」不会来回跳（全品种合认定它决定要不要重做）"""
    if not rows or not old:
        return rows
    last = str(rows[-1].get("date"))[:10]
    tail = [r for r in old if str(r.get("date"))[:10] > last]
    return rows + tail if tail else rows


async def get_daily(symbol: str, max_age: float = 60.0, probe: bool = False, force: bool = False) -> list[dict]:
    """日线数据（带缓存：收盘后基本不变）。国际品种自动分流到外盘历史接口。
    probe=True：健康探测路径——失败不触发熔断（观测不加重故障）。
    force=True：不看保鲜期，一定重取（_refetch_daily 用）。"""
    symbol = symbol.upper()
    loop_now = asyncio.get_event_loop().time()
    cached = _daily_cache.get(symbol)
    if not force and cached and loop_now - cached[0] < cached[2]:
        return cached[1]

    if symbol in _INTL_HIST_MAP:
        df = await call_ak(ak.futures_foreign_hist, symbol=_INTL_HIST_MAP[symbol], probe=probe)
        records = [
            {
                "date": str(r["date"])[:10],
                "open": _num(r.get("open")),
                "high": _num(r.get("high")),
                "low": _num(r.get("low")),
                "close": _num(r.get("close")),
                "volume": _num(r.get("volume")) or 0,
                "hold": _num(r.get("position")) or 0,
                "settle": _num(r.get("settle")) or None,
            }
            for r in df.to_dict("records")
        ]
        records = _merge_daily(records, cached[1] if cached else None)
        _daily_cache[symbol] = (loop_now, records, DAILY_TTL_CLOSED)
        return records

    # 日线用主连（symbol 本身）：时间连续，和行情 / 分钟线是同一个合约。它的持仓量只是背后那一个合约的，不是全市场口径
    # （2026-12-12 凌晨核过 61 个品种：连续合约的行情和持仓量最大的那个月份合约一模一样），所以持仓、成交的读数另按全品种合计算
    # （_variety_total）。单个月份合约自己的持仓是生命周期滚仓（新主力从 0 滚到满仓），跨日比较会把换月误判成资金进出。
    df = await call_ak(ak.futures_zh_daily_sina, symbol=symbol, probe=probe)
    records = _merge_daily(df.to_dict("records"), cached[1] if cached else None)
    today = datetime.now().strftime("%Y-%m-%d")
    ttl = DAILY_TTL_CLOSED if records and str(records[-1].get("date")) < today else max_age
    _daily_cache[symbol] = (loop_now, records, ttl)
    return records


def _drop_off_session(symbol: str, rows: list[dict]) -> list[dict]:
    """剔掉不在交易时段里的分钟线。1 分钟和 5/15/30/60 分钟通用：bar 标的是它结束的时刻，最后一分钟落在某一节里的才是真线
    （15 分钟线 10:45 覆盖 10:30–10:45，60 分钟线 11:15 跨过小节休息，都算在时段里）。
    起因是个每周都来的毛病：新浪给 12 个夜盘跨零点的品种（铜、铝、锌、铅、镍、锡、不锈钢、国际铜、氧化铝、黄金、白银、原油）
    把周五夜盘 23:59–24:00 那一根真实线标成「下周一 00:00:00」，排在整段最后（2026-12-05 铜连续：开 93630 收 93660
    持仓 195620，正好接在周四 23:59 收 93620 和 00:01 开 93650 之间）。周六凌晨到周一早上它就是「最新一根」——日内读数
    凭空多出一根跳水（94210 → 93660）和「增仓下行」；周一开盘后留在序列中间，被算进当天的线。只能按时间剔。
    例外只给最后一根：它可能正在形成，新浪要是按开始的钟点标（09:00），中点会落在开盘前——
    它标的那个时刻正好是某一节开盘的，就留着。认不出时间的线也剔掉。"""
    pfx = _variety_prefix(symbol)

    def _label(row) -> Optional[datetime]:
        try:
            return datetime.fromisoformat(str(row.get("datetime") or ""))
        except (TypeError, ValueError):
            return None

    def _real(row) -> bool:
        label = _label(row)
        return label is not None and domestic_session_active(pfx, label - timedelta(seconds=30))

    out = [r for r in rows if _real(r)]
    if rows and len(out) < len(rows) and not _real(rows[-1]):
        label = _label(rows[-1])
        if (label is not None and domestic_session_active(pfx, label)
                and not domestic_session_active(pfx, label - timedelta(seconds=1))):
            out.append(rows[-1])
    return out


async def get_minute(symbol: str, period: str, probe: bool = False) -> list[dict]:
    """分钟 K 线（标准化字段，带缓存；不在交易时段里的线已剔掉，见 _drop_off_session）。probe=True：探测路径不触发熔断。"""
    symbol = symbol.upper()
    key = (symbol, period)
    loop_now = asyncio.get_event_loop().time()
    cached = _minute_cache.get(key)
    if cached and loop_now - cached[0] < MINUTE_TTL:
        return cached[1]
    df = await call_ak(ak.futures_zh_minute_sina, symbol=symbol, period=period, probe=probe)
    rows = [
        {
            "datetime": str(r.get("datetime") or r.get("date") or ""),
            "open": _num(r.get("open")),
            "high": _num(r.get("high")),
            "low": _num(r.get("low")),
            "close": _num(r.get("close")),
            "volume": _num(r.get("volume")),
            "position": _num(r.get("hold")),
        }
        for r in df.to_dict("records")
    ]
    rows = _drop_off_session(symbol, rows)
    _minute_cache[key] = (loop_now, rows)
    return rows


_HQ_CLIENT: Optional[httpx.AsyncClient] = None  # 复用连接与 SSL 上下文


def _hq_client() -> httpx.AsyncClient:
    """新浪 hq 共享客户端（懒创建——任何使用方都经此入口，杜绝 None 直用）。
    本地地址绑 0.0.0.0 = 只走 IPv4：httpx 底下的 anyio 不按解析结果的顺序来（它自己把 IPv6 排在前头，上面的 getaddrinfo 补丁管不到它），
    2026-12-21 晚实测：默认客户端 6 次里 2 次连接超时，绑了 8 次 8 次 0.1~0.4 秒。绑了 IPv4 的地址再去连 IPv6 会立刻报错、anyio 接着试下一个，
    所以只有 IPv6 的网络上它照样能连"""
    global _HQ_CLIENT
    if _HQ_CLIENT is None:
        _HQ_CLIENT = httpx.AsyncClient(timeout=6, transport=httpx.AsyncHTTPTransport(local_address="0.0.0.0"))
    return _HQ_CLIENT


async def _hq_quote(symbol: str) -> Optional[dict]:
    """新浪 hq 国内期货快照（nf_ 前缀）。
    字段（实测：[1]时间 [2]开 [3]高 [4]低 [6]买 [7]卖 [8]最新 [10]昨结 [11]买量 [12]卖量 [13]持仓 [14]成交量）"""
    r = await _hq_client().get(
        "https://hq.sinajs.cn/",
        params={"list": f"nf_{symbol}"},
        headers={"Referer": "https://finance.sina.com.cn"},
    )
    txt = r.content.decode("gbk", errors="replace")
    m = re.search(r'"([^"]*)"', txt)
    if not m:
        return None
    f = m.group(1).split(",")
    if len(f) < 15:
        return None
    # 只认商品期货这一种排布（第二项是时间）。金融期货是另一种排布——第一项就是开盘价、没有时间位，后面整体错一位——
    # 照商品的位置去读会得到「最新价 0、最低价 = 成交量」这种数（2026-12-06 实测 IM0），所以宁可说没有行情
    if not re.fullmatch(r"\d{6}", f[1].strip()):
        return None

    def n(i: int):
        try:
            v = float(f[i])
            return v if v == v else None
        except (ValueError, IndexError):
            return None

    last, prev_settle = n(8), n(10)
    if last is None:
        return None
    info = _dir_cache.get("data", {}).get(symbol, {})
    # 行情里 [15] 是交易所的简称（沪 / 郑 / 大）、[16] 才是品种名
    name = info.get("name", "") or (str(f[16]).strip() if len(f) > 16 else "")
    if not name:
        pm = re.match(r"^([A-Za-z]{1,2})", symbol)
        name = _PREFIX_CN.get(pm.group(1).upper(), "") if pm else ""
    change = round(last - prev_settle, 2) if prev_settle else None
    return {
        "symbol": symbol,
        "name": name,
        "exchange": info.get("exchange", ""),
        "time": _fmt_time(f[1]),
        # 行情里 [17] 是日期（零点以后是日历日）：引擎拿它判断这笔行情落在哪个交易日，能不能把最高最低并进当日区间
        "date": f[17].strip() if len(f) > 17 else "",
        "last": last,
        "open": n(2),
        "high": n(3),
        "low": n(4),
        "prev_settle": prev_settle,
        "change": change,
        "change_pct": round(change / prev_settle * 100, 2) if change is not None and prev_settle else None,
        "volume": n(14),
        "position": n(13),
        "bid": n(6),
        "ask": n(7),
        "bid_vol": n(11),
        "ask_vol": n(12),
        "digits": 1,
    }


# 主力合约解析：主连代码（MA0）→ 新浪这个连续合约此刻跟的是哪个月份合约（如 MA2703），缓存 30 分钟。
# 只给要具体月份的接口用（席位持仓）。行情、分钟线、日线都按连续合约算，席位也得是同一个合约的（见 fetch_quote）
_DOM_TTL = 1800.0
_dom_cache: dict[str, tuple[float, str]] = {}
_CFFEX_PREFIX = {"IF", "IH", "IC", "IM", "T", "TF", "TS", "TL"}
_MQ_TTL = 60.0                     # 各月份合约行情的保质期：全品种此刻的持仓跟着盘面走（_variety_total）；认主力合约那份结论照旧放半小时
_SECOND_MIN_SHARE = 0.15           # 持仓第二大的月份合约，持仓不到主力的这么多就不看它：日内八状态只看主力合约自己的也差不了多少（psych_snapshot）
_mq_cache: dict[str, tuple[float, dict]] = {}
_total_cache: dict[str, tuple[str, float, list]] = {}    # pfx → (ref, 做的时刻, rows)，见 _variety_total


def _total_months() -> list[str]:
    """全品种合计（持仓、成交）取哪些月份合约的日线：当月往前 4 个月到往后 12 个月，17 个。
    往前：读数最多看 61 根日线，窗口最前面那几天的主力合约早就不交易了，它的日线还是要有（2026-12-15 拿 48 个品种最近 60 个交易日
    逐日数过：往前带 3 个月，所有读数和「全部月份」完全一样；带 2 个月，集运欧线的持仓总量在窗口头几天漏 17%）。第 4 个月留给春节那种
    窗口跨得最宽的时候。往后：+10 ~ +12 的合约平时只占全品种持仓 0.1%，最多的品种（黄金、豆粕、玉米）占到 3~4%"""
    d = datetime.now()
    y, m = d.year + (d.month - 5) // 12, (d.month - 5) % 12 + 1
    out = []
    for _ in range(17):
        out.append(f"{y % 100:02d}{m:02d}")
        m += 1
        if m > 12:
            m, y = 1, y + 1
    return out


async def _month_quotes(pfx: str) -> dict:
    """这个品种此刻各月份合约的行情：{代码: (成交量, 持仓量, 行情日期)}，当月往前 4 个月到往后 12 个月（和 _sum_months 取日线的同一个范围），
    带着连续合约自己。60 秒内不重取。认主力合约（_dominant_contract）和全品种此刻的持仓（_variety_total）都用它。没拿到时给上一次拿到的，没有给空"""
    loop_now = asyncio.get_event_loop().time()
    cached = _mq_cache.get(pfx)
    if cached and loop_now - cached[0] < _MQ_TTL:
        return cached[1]
    # 范围要和 _sum_months 取日线的一致。原来这里只问当月到往后 11 个月：日线加的是 17 个合约，此刻的持仓却少 +12 那一个
    # （2026-12-16 收盘后拿新浪原始行情独立加了一遍：电脑版比安卓版少的正好是 2712 合约的持仓——甲醇 36 手、纯碱 143 手；远月活跃的品种差得更多）
    codes = [f"{pfx}{mo}" for mo in _total_months()] + [f"{pfx}0"]
    # 原始 URL（逗号不可 URL 编码，params 方式会被新浪拒）
    url = "https://hq.sinajs.cn/list=" + ",".join(f"nf_{c}" for c in codes)
    try:
        r = await _hq_client().get(url, headers={"Referer": "https://finance.sina.com.cn"})
        txt = r.content.decode("gbk", errors="replace")
    except Exception:
        return cached[1] if cached else {}
    rows: dict = {}
    for line in txt.strip().split("\n"):
        mm = re.search(r'hq_str_nf_(\w+)="([^"]*)"', line)
        if not mm or not mm.group(2):
            continue
        f = mm.group(2).split(",")
        if len(f) < 15:
            continue
        try:
            rows[mm.group(1)] = (float(f[14]), float(f[13]), str(f[17]) if len(f) > 17 else "")   # 成交量、持仓量、行情日期
        except ValueError:
            continue
    if rows:
        _mq_cache[pfx] = (loop_now, rows)
        return rows
    return cached[1] if cached else {}


async def _dominant_contract(symbol: str) -> Optional[str]:
    m = re.fullmatch(r"([A-Za-z]{1,2})0", symbol or "")
    if not m:
        return None
    pfx = m.group(1).upper()
    if pfx in _CFFEX_PREFIX:
        return None
    loop_now = asyncio.get_event_loop().time()
    cached = _dom_cache.get(pfx)
    if cached and loop_now - cached[0] < _DOM_TTL:
        return cached[1]
    # 连续合约的行情就是它背后那个合约的行情原样照抄——成交量、持仓量一模一样（2026-12-12 凌晨拿 61 个品种核过，61 个都对得上）。
    # 按这个认；认不出来（刚换月、缺字段）退回持仓量最大的那个。
    # 以前按成交量挑：换月那几周成交量最大的常常还是快到期的近月（当晚 61 个里有 7 个：焦煤 / 玻璃 / PTA / LPG / 工业硅 / 烧碱 / 菜油），
    # 席位上的增减是移仓不是方向，和页面其余的部分也不是同一个合约
    rows = await _month_quotes(pfx)
    if not rows:
        return cached[1] if cached else None
    cont = rows.get(f"{pfx}0")
    months = {code: vo for code, vo in rows.items() if code != f"{pfx}0"}
    best = None
    if cont and cont[1] > 0:
        best = next((code for code, vo in months.items() if vo[:2] == cont[:2]), None)
    if best is None and months:
        best = max(months, key=lambda code: months[code][1])
    if best:
        _dom_cache[pfx] = (loop_now, best)
        return best
    return cached[1] if cached else None


_urgent_at: dict[str, float] = {}      # 合约代码 → 上一次「马上重取」的时刻（事件循环的钟）


async def _refetch_daily(code: str) -> list[dict]:
    """绕过保鲜期马上重取日线；同一个合约一分钟内不重复发。
    为什么非要绕：get_daily 认的是存进去的保鲜期——收盘后「今天这一根」还没出来的时候存的是 30 分钟；不绕的话，等那一根出来了再
    拿 max_age=60 去调它，拿回来的还是缓存里那一份，一个请求都没发（2026-12-21 只把网络层换掉试过：两次「紧急重取」发出去 0 个请求）"""
    loop_now = asyncio.get_event_loop().time()
    if loop_now - _urgent_at.get(code, float("-inf")) < 60.0:
        return _daily_cache[code][1] if _daily_cache.get(code) else []
    _urgent_at[code] = loop_now
    return await get_daily(code, max_age=60.0, force=True)


async def _month_daily(code: str, ref: str, urgent: bool = False) -> Optional[list]:
    """某个月份合约自己的日线（全品种合计要用）。走完的那一根出来之后不会再变：它有 ref（连续合约日线最后一根的日期）那一天的一根，
    就一直是新的、不重取；没有的那种（刚上市没几天的远月、停止交易的当月合约）半小时重取一次。最后一根已经是一个月以前的，
    当它停了交易（进了交割），不再重取。这次取不到、以前取到过：给旧的；从来没有过：None。
    urgent：_sum_months 查出这个合约还在交易、日线却没有 ref 那一根——多半是刚出、这里缓存里还是旧的，马上重取一次（_refetch_daily）"""
    loop_now = asyncio.get_event_loop().time()
    cached = _daily_cache.get(code)
    rows = cached[1] if cached else None
    last = str(rows[-1].get("date"))[:10] if rows else ""
    if cached and not urgent and (loop_now - cached[0] < cached[2] or last >= ref):
        return rows
    try:
        expired = (datetime.now() - datetime.strptime(last, "%Y-%m-%d")).days > 25
    except ValueError:
        expired = False
    if rows and expired:
        return rows
    try:
        if urgent:
            return await _refetch_daily(code)
        return await get_daily(code, max_age=1800.0)
    except ValueError:
        # 这个月份没有线（没上市的月份合约：豆一只有单月、铝还没挂出 2712）：新浪答的是 (null)，akshare 在空表上起列名时报这个错。
        # 它不是「取不到」——取不到是超时、断网那一类（下面那一支，给旧的、没有就 None，_sum_months 就不加合计）。
        # 记成空表，半小时内不再问（2026-12-15 复核时 48 个品种里 34 个栽在这里）
        _daily_cache[code] = (loop_now, [], 1800.0)
        return []
    except Exception:
        return rows


def _lacks_ref(rows: Optional[list], ref: str, prev: str, quotes: dict, code: str) -> bool:
    """这个合约 ref 那一天的一根还没有，可它应该有：前一个交易日（prev）有线、行情日期不比 ref 早（还在交易）。
    前一天没有线的（早就停了、刚上市的）、行情那批里没有的、行情日期比 ref 早的（停止交易了）都不算"""
    if not rows:
        return False
    dates = {str(r.get("date"))[:10] for r in rows[-80:]}
    if ref in dates or prev not in dates:
        return False
    q = quotes.get(code)
    return bool(q) and str(q[2])[:10] >= ref


_LACK_MAX_SHARE = 0.01     # 缺「今天这一根」的合约，此刻的持仓不到全品种的这么多：当它今天没成交，持仓沿用上一根，不作废整份合计


def _total_rows(parts: dict, ref: str, alive: set) -> list:
    """各月份合约的日线加成全品种合计（纯函数，安卓版 sources.totalRows 逐行对应）：[{date, hold, volume}]，升序。
    parts = {合约代码: 日线}，ref = 最后一根走完的日期，alive = 还在交易的合约（行情日期不比 ref 早、还有持仓）。
    哪个合约哪一天没有线，持仓就沿用它上一根的、成交记 0。新浪的日线对成交稀少的合约会缺日子（2026-12-24 数过：48 个品种的 17 个月份合约，
    热卷 2708 最近 70 个交易日缺 26 天），缺的那天不一定没成交——前后两根的持仓 2,383 处里有 1,725 处不一样，所以这只是最近似：
    不加的话整份合计少它全部持仓，沿用上一根最多差它那一天的增减（8 月中旬以来只缺一天的 432 处：误差中位是全品种持仓的 0.0007%，
    九成在 0.3% 以内、最大 0.68%；不加的话中位 0.013%）。上市之前的不算；停止交易之后（最后一根以后、又不在 alive 里的）也不算"""
    mine: dict = {}
    for code, rows in parts.items():
        m = {}
        for r in rows or []:
            d = str(r.get("date") or "")[:10]
            if d and d <= ref:
                m[d] = (_num(r.get("hold")) or 0.0, _num(r.get("volume")) or 0.0)
        if m:
            mine[code] = m
    dates = sorted({d for m in mine.values() for d in m})
    by: dict = {}
    for code, m in mine.items():
        cur = None
        last = max(m)
        for d in dates:
            if d in m:
                cur = m[d]
            elif cur is None or (d > last and code not in alive):
                continue
            t = by.setdefault(d, [0.0, 0.0])
            t[0] += cur[0]
            t[1] += cur[1] if d in m else 0.0
    return [{"date": d, "hold": t[0], "volume": t[1]} for d, t in sorted(by.items())]


_TOTALS_HIST_FILE = BASE_DIR / "totals_hist.json"    # 逐笔回放用的全品种合计（更早的那一段），从新浪各月份合约的日线加出来的；不进 git
_totals_hist: dict = {}                              # pfx → {"from", "last", "hold": {日期: 持仓}}，内存里的；头一回用的时候从文件读
_hist_fetches = asyncio.Semaphore(6)                 # 做历史合计时同时发出去的日线请求：十来个品种一起做，别一下子压过去
_HIST_WARM: dict = {}                                 # 开机后台备合计的那个任务（_hist_warm_job）：{"task": Task}；点复盘时它还在做就等它，不重复取
_BT_TOTALS_SINCE = "2021-01-01"                       # 闸门回测里用持仓的那条（G3）、模拟回测：持仓按全品种合计，从这一天起有——
                                                      # 新浪各月份合约的日线一直留到 2020 年初上市的合约（2026-12-25 查过：甲醇 / 螺纹 / PTA 一个不缺，豆粕缺的只是它本来就没有的月份）


def _months_back_to(first: str, last: str) -> list:
    """从 first 那个月（"2026-04"）往前 12 个月起，到 last 那个月（"2712"）为止的月份代码（"2504" 这种），升序"""
    y, m = int(first[:4]), int(first[5:7])
    y, m = y + (m - 13) // 12, (m - 13) % 12 + 1
    out = []
    while True:
        out.append(f"{y % 100:02d}{m:02d}")
        if out[-1] == last:
            return out
        m += 1
        if m > 12:
            m, y = 1, y + 1


def _replay_since() -> str:
    """逐笔回放的全品种合计从哪一天起要有：最早那笔成交往前推 40 天（5 日、20 日的窗口都够），再退到月初——
    月份合约从那个月往前 12 个月起取，那个月起每个交易日活着的合约都在里面，合计一个不漏。没有成交返回空"""
    try:
        ts = [t.get("ts") for t in _load_full_trades() if t.get("ts")]
    except Exception:
        return ""
    if not ts:
        return ""
    return (datetime.fromtimestamp(min(ts) / 1000).date() - timedelta(days=40)).replace(day=1).isoformat()


async def _history_total(symbol: str, since: str, daily: list, build: bool = True) -> dict:
    """更早那一段的全品种合计（逐笔回放用）：{日期: 持仓}，从 since 到最近一根走完的日线都有。
    为什么要有：_variety_total 只给最近 70 个交易日（读数最多看 61 根），可 2026 年的成交 84% 在 6 月～8 月——2026-12-24 数过，
    643 笔里 279 笔（43%）逐笔回放的「5 日资金状态」和按合计算的不一样，「逆5日资金」这个标签 53 笔不一样。
    做法：各月份合约的日线（交割了的也查得到，新浪一直留着）从头加一遍（_total_rows），做一次落到 totals_hist.json；
    那以后只要它接得上最近这 70 根（_variety_total 管的那一段的头一天之前有数）就一直用，接不上（三个多月没开过 App）再重做。
    哪一步没成返回 {}（那几笔照旧按主连算，下一次再试）：不拿缺着的数当合计。
    build=False：这回不做（闸门回测、模拟回测那种不好让请求干等的地方）——文件里有的那一段照给，哪怕它接不上最近 70 根；接不上的日子由调用方按主连算"""
    m = re.fullmatch(r"([A-Za-z]{1,2})0", symbol or "")
    done = [r for r in daily or [] if not r.get("live") and _num(r.get("close")) is not None]
    if not m or not since or len(done) < 75 or m.group(1).upper() in _CFFEX_PREFIX:
        return {}
    pfx = m.group(1).upper()
    ref = str(done[-1].get("date") or "")[:10]
    if not _totals_hist:
        try:
            _totals_hist.update(json.loads(_TOTALS_HIST_FILE.read_text(encoding="utf-8")) or {})
        except Exception:
            pass
    need = str(done[-71].get("date") or "")[:10]      # 最近 70 根归 _variety_total 管；它头一天之前的那一天，这里得有
    got = _totals_hist.get(pfx) or {}
    cached = isinstance(got.get("hold"), dict)
    if cached and got.get("from", "") <= since and got.get("last", "") >= need:
        return {d: h for d, h in got["hold"].items() if d >= since}
    if not build:
        return {d: h for d, h in got["hold"].items() if d >= since} if cached else {}

    async def one(code: str):
        async with _hist_fetches:
            return await _month_daily(code, ref)

    parts: dict = {}
    for code in [f"{pfx}{mo}" for mo in _months_back_to(since[:7], _total_months()[-1])]:
        parts[code] = await one(code)
    if any(rows is None for rows in parts.values()):
        return {}          # 有合约的日线从来没取到过
    mq = await _month_quotes(pfx)
    if not mq:
        return {}
    alive = {code for code, (v, h, d) in mq.items() if code != f"{pfx}0" and h > 0 and str(d)[:10] >= ref}
    hold = {r["date"]: r["hold"] for r in _total_rows(parts, ref, alive) if r["date"] >= since}
    if len(hold) < 61:
        return {}
    _totals_hist[pfx] = {"from": since, "last": max(hold), "hold": hold}
    try:
        side = _TOTALS_HIST_FILE.with_name(_TOTALS_HIST_FILE.name + ".tmp")
        side.write_text(json.dumps(_totals_hist, ensure_ascii=False), encoding="utf-8")
        os.replace(side, _TOTALS_HIST_FILE)      # 先写在旁边再换名：另一个进程正好在读，也不会读到写了一半的
    except Exception:
        pass
    return dict(hold)


async def _warm_history(symbols: list, since: Optional[str] = None) -> str:
    """先把这几个品种更早那一段的全品种合计备好——头一回 11 个品种要一分来钟（2026-12-25 量的 62.8 秒），所以开机就在后台先做（_hist_warm_job），
    这里它在做就等它做完；给 AI 的说明里那句话也在这里拼：合计从哪一天起都有，哪个品种没做成的（最近 70 个交易日以外的成交按主连算）写出来。
    since 不给就是逐笔回放用的那个（最早那笔成交往前 40 天、退到月初），没有成交返回空"""
    replay = _replay_since()
    since = since or replay
    symbols = sorted(set(symbols))
    if not since or not symbols:
        return ""
    task = _HIST_WARM.get("task")
    if task is not None and task is not asyncio.current_task() and not task.done():
        try:
            await asyncio.shield(task)     # 开机后台那一份还在做：等它做完再查，不重复取一遍（shield：请求这一边断了也不打断它）
        except Exception:
            pass

    async def one(sym: str):
        try:
            return sym, await _history_total(sym, since, await get_daily(sym))
        except Exception:
            return sym, {}

    got = dict(await asyncio.gather(*(one(s) for s in symbols)))
    ok = [s for s in symbols if got.get(s)]
    if not ok:
        return "5 日资金状态里的持仓按主连算（全品种合计没做出来）。"
    lacking = [s for s in symbols if not got.get(s)]
    tail = f"；{'、'.join(lacking)} 最近 70 个交易日以外的成交按主连算" if lacking else ""
    return f"5 日资金状态里的持仓按全品种所有月份合约加起来算（{max(replay, min(min(got[s]) for s in ok))} 起的成交{tail}）。"


def _bust_bt_caches() -> None:
    """两个回测的缓存作废：下一次点开重算。key 得换成一个谁都对不上的、ts 归到负无穷——只把 key 设成 None 不行：
    不带品种的那一次调用 key 本来就是 None，空的那份会被当成现成的，最长一整天（2026-12-25 拿真实数据走的时候撞到过）"""
    _gate_bt_cache.update({"key": "!stale", "ts": -1e18, "stats": {}})
    _sim_bt_cache.update({"key": "!stale", "ts": -1e18})


async def _hist_warm_job() -> None:
    """开机后台把合计备好：有过成交的品种（逐笔回放用）+ 回测要看的那几个品种（闸门回测里用持仓的 G3、模拟回测也按合计算，从 _BT_TOTALS_SINCE 起）。
    放到点复盘的时候现做，头一回得干等一分来钟。备好以后两个回测的缓存作废：它们开机时可能先按手里已有的那一段算过一遍"""
    try:
        watch = sorted(_MONITOR["watch"])[:12] or _BT_UNIVERSE_FALLBACK
        await _warm_history(sorted({t["symbol"] for t in _load_full_trades() if t.get("symbol")} | set(watch)), since=_BT_TOTALS_SINCE)
        _bust_bt_caches()
    except Exception:
        pass


async def _sum_months(pfx: str, ref: str, prev: Optional[str] = None, quotes: Optional[dict] = None) -> Optional[list]:
    """各月份合约的日线加成全品种合计：[{date, hold, volume}]，升序，最近 70 个交易日（_total_rows：哪个合约哪一天没有线，持仓就沿用它上一根的、成交记 0）。加不成返回 None：有合约的日线从来没人取到过（少一个月份就少一截，不拿缺着的数当合计）；主力合约自己的日线
    还没有 ref 那一根（收盘后各月份合约的日线不是同时出的，它都没有，别的高几个数字加起来少它一截）；加起来不到 61 个交易日；最后一根不是 ref。
    prev / quotes 给了的话再多一条：前一个交易日有线、还在交易的合约都必须有 ref 那一天的一根（_lacks_ref）——「今天这一根」出来的时候
    来回摇摆（_merge_daily），各合约又各走各的，哪个月份少了，加起来就少它那一截。缺着的合约每个都催一遍（马上重取，同一个合约一分钟内不重复发），
    最后还缺的：持仓不到全品种 1% 的不算——它这一天多半就是没成交、或者成交极少，日线缺这一根（2026-12-24 拿 48 个品种最近 70 个交易日数过：合计被作废 404 个品种·日，
    12%，其中 98% 只是因为这么一个小合约——纯碱 2711 只有 64 手、两天没有线，整份合计作废，读数掉回主连的口径一整天）；1% 以上的照旧不给"""
    dom = _dom_cache.get(pfx)
    dom = dom[1] if dom else None
    parts: dict = {}
    lacking: list[str] = []
    for code in [f"{pfx}{mo}" for mo in _total_months()]:
        rows = await _month_daily(code, ref)
        if rows is None:
            return None
        if prev is not None and quotes is not None and _lacks_ref(rows, ref, prev, quotes, code):
            # 还在交易、日线还没有 ref 那一根：多半是刚出、缓存里还是旧的——马上重取一次看；还没有的先记下，最后按它有多大再定
            rows = await _month_daily(code, ref, True)
            if rows is None:
                return None
            if _lacks_ref(rows, ref, prev, quotes, code):
                lacking.append(code)
        if code == dom and (not rows or str(rows[-1].get("date"))[:10] != ref):
            return None
        parts[code] = rows
    mq = quotes or {}
    alive = {code for code, (v, h, d) in mq.items() if code != f"{pfx}0" and h > 0 and str(d)[:10] >= ref}
    live = sum(mq[code][1] for code in alive)
    for code in lacking:
        if live <= 0 or mq[code][1] >= live * _LACK_MAX_SHARE:
            return None          # 持仓占全品种 1% 以上：它少一截不能当没有，照旧不给
    rows = _total_rows(parts, ref, alive)
    if len(rows) < 61 or rows[-1]["date"] != ref:
        return None
    return rows[-70:]


async def _variety_total(symbol: str, daily: list) -> Optional[dict]:
    """全品种合计（给 psychology.analyze 的 tot）：rows = 这个品种所有月份合约的持仓、成交量按交易日加起来（_sum_months），
    position / volume = 此刻各月份合约行情里的持仓、成交加起来。为什么：主连的持仓只是背后那一个合约的，换月过来那天凭空多一截，
    「持仓分位」换月后天天是 100（psychology.analyze）。
    行情日期比日线最后一根早的合约不算：它们已经停止交易、进了交割，日线早就不出了，可行情里还挂着（2026-12-15 的低硫燃料油 2612、
    燃料油 2612：日线停在 11-30，行情里各挂着 3,015 / 3,060 手），算进去今天的合计就比昨天多出这一截。
    rows 只在日线出了新的一根的时候重做（ref 变了），平时半小时内不重算。哪一步没成返回 None，引擎照旧按主连算"""
    m = re.fullmatch(r"([A-Za-z]{1,2})0", symbol or "")
    base = [r for r in daily if not r.get("live") and _num(r.get("close")) is not None]
    if not m or not base or m.group(1).upper() in _CFFEX_PREFIX:
        return None
    pfx = m.group(1).upper()
    ref = str(base[-1].get("date") or "")[:10]
    loop_now = asyncio.get_event_loop().time()
    cached = _total_cache.get(pfx)
    if cached and cached[0] == ref and loop_now - cached[1] < 1800.0:
        rows = cached[2]
    else:
        mq = await _month_quotes(pfx)
        if not mq:
            return None          # 没有各月份合约的行情：合计的最后一根加全了没有没处对，不做一个可能少一截的
        prev = str(base[-2].get("date") or "")[:10] if len(base) > 1 else None
        rows = await _sum_months(pfx, ref, prev, mq)
        if rows is None:
            return None
        _total_cache[pfx] = (ref, loop_now, rows)
    position = volume = share = second = None
    pos = vol = 0.0
    held: list = []
    for code, (v, h, d) in (await _month_quotes(pfx)).items():
        if code != f"{pfx}0" and h > 0 and str(d)[:10] >= ref:
            pos += h
            vol += v
            held.append((h, code))
    if pos > 0:
        position, volume = pos, vol
        held.sort(reverse=True)
        if len(held) > 1:
            share = held[1][0] / held[0][0]      # 持仓第二大的月份合约 ÷ 最大的那个：它大的时候主力自己的日内持仓变化里带着移仓
            second = held[1][1]                  # 它自己是谁：日内八状态、15 分钟持仓按「主力 + 它」两个合约算（psych_snapshot）
    return {"rows": rows, "position": position, "volume": volume, "next_share": share, "next_code": second}


async def _hold_today_bar(symbol: str, quote: dict, daily: list, own: Optional[list]) -> tuple[list, Optional[list], Optional[dict]]:
    """收盘后「今天这一根」出来了、全品种合计还没到齐（_variety_total 做不成）：把这一根先当没出来——日线（和主力合约自己的日线）只取到
    上一版合计的最后一根，合计用那一版，行情照成今天这一根接在后面（psychology.with_live_bar，和盘中一个算法）。
    不这么做的话读数会掉回主连的口径——持仓分位、5 日持仓、资金状态全换成只有一个合约的——等各月份合约的日线到齐了再跳回来
    （那一根出来之后还要摇摆近一个小时，见 _merge_daily）。
    只在行情所在交易日就是这一根的时候（刚收盘那一阵）、而且上一版合计真有的时候这么做；别的情况原样返回"""
    m = re.fullmatch(r"([A-Za-z]{1,2})0", symbol or "")
    cached = _total_cache.get(m.group(1).upper()) if m else None
    if not cached or not daily:
        return daily, own, None
    ref = cached[0]
    done = [r for r in daily if not r.get("live")]
    last = str(done[-1].get("date") or "")[:10] if done else ""
    if last <= ref or psy._quote_day(quote) != last:
        return daily, own, None                     # 日线没有比上一版合计更新的一根：不是这个毛病；行情已经是别的交易日了（夜盘开下来了、隔了几天才开）：也不管
    cut = [r for r in daily if str(r.get("date") or "")[:10] <= ref]
    if len(cut) < 61:
        return daily, own, None
    tot = await _variety_total(symbol, cut)         # 上一版合计还在保鲜期内就直接用它；过期了它会按 ref 重做一遍
    if not tot:
        return daily, own, None
    own = [r for r in (own or []) if str(r.get("date") or "")[:10] <= ref] or None
    return cut, own, tot


def _parse_hf(fields: list) -> dict:
    """新浪 hf_ 外盘格式：[0]最新 [2]买 [3]卖 [4]高 [5]低 [6]时间 [7]昨收 [8]开 [12]日期"""
    def f(i):
        try:
            return float(fields[i])
        except (ValueError, IndexError):
            return None
    last, prev = f(0), f(7)
    chg = round(last - prev, 3) if last is not None and prev else None
    pct = round(chg / prev * 100, 2) if chg is not None and prev else None
    return {
        "last": last, "open": f(8), "high": f(4), "low": f(5),
        "prev_settle": prev, "chg": chg, "chg_pct": pct,
        "time": fields[6] if len(fields) > 6 else "",
        "date": fields[12] if len(fields) > 12 else "",
    }


def _parse_diniw(fields: list) -> dict:
    """新浪 DINIW 美元指数格式：[0]时间 [1]最新 [3]昨收 [5]开 [6]高 [7]低 [10]日期"""
    def f(i):
        try:
            return float(fields[i])
        except (ValueError, IndexError):
            return None
    last, prev = f(1), f(3)
    chg = round(last - prev, 3) if last is not None and prev else None
    pct = round(chg / prev * 100, 2) if chg is not None and prev else None
    return {
        "last": last, "open": f(5), "high": f(6), "low": f(7),
        "prev_settle": prev, "chg": chg, "chg_pct": pct,
        "time": fields[0] if fields else "",
        "date": fields[10] if len(fields) > 10 else "",
    }


async def fetch_intl(force: bool = False) -> list[dict]:
    """四国际品种实时快照（新浪 hq 单请求，30 秒缓存）"""
    import requests
    loop_now = asyncio.get_event_loop().time()
    if not force and _intl_cache["items"] and loop_now - _intl_cache["ts"] < INTL_TTL:
        return _intl_cache["items"]
    r = await asyncio.to_thread(
        requests.get, _INTL_HQ_URL,
        headers={"Referer": "https://finance.sina.com.cn"}, timeout=10,
    )
    r.encoding = "gbk"
    by_code = {}
    for line in r.text.strip().splitlines():
        if '="' not in line:
            continue
        code = line.split("hq_str_")[1].split("=")[0].strip()
        raw = line.split('="', 1)[1].rstrip('";')
        by_code[code] = [x for x in raw.split(",")]
    code_of = {0: "hf_CL", 1: "hf_OIL", 2: "hf_GC", 3: "DINIW"}
    rows = []
    for i, d in enumerate(_INTL_DEFS):
        row = {**d}
        raw_fields = by_code.get(code_of[i])
        if raw_fields:
            parsed = _parse_diniw(raw_fields) if d["symbol"] == "DXY" else _parse_hf(raw_fields)
            row.update(parsed)
        else:
            row.update({"last": None, "chg_pct": None})
        rows.append(row)
    _intl_cache["items"] = rows
    _intl_cache["by_sym"] = {r["symbol"]: r for r in rows}
    _intl_cache["ts"] = loop_now
    return rows


# ---------------------------------------------------------------- 宏观要闻（辅助参考：只留高冲击事件）

# 白名单只保留对散户情绪与隔夜跳空影响最大的三类，其余快讯一律丢弃
# （词表继承 v1 v0825t 用户调优版 trump/mideast，新增 fed 覆盖利率预期——贵金属/有色夜盘的第一驱动）
_NEWS_GROUPS = {
    "trump": [
        "特朗普", "trump", "白宫", "美国国务院", "五角大楼", "美国财政部",
        "贝森特", "关税", "对等关税",
    ],
    "mideast": [
        "伊朗", "德黑兰", "哈梅内伊", "革命卫队", "伊朗核", "铀浓缩", "对伊制裁",
        "以色列", "空袭", "袭击", "霍尔木兹", "红海", "胡塞", "停火", "加沙",
        "哈马斯", "真主党", "黎巴嫩", "中东", "导弹", "石油设施", "沙特",
        "opec", "欧佩克", "美国中央司令部",
    ],
    "fed": ["美联储", "鲍威尔", "降息", "加息", "非农", "cpi", "议息", "fomc"],
}
_NEWS_TAG = {"trump": "🇺🇸", "mideast": "🌍", "fed": "🏦"}
_news_cache: dict = {"ts": 0.0, "items": []}
NEWS_TTL = 300.0
NEWS_MAX = 30


def _match_news_groups(text: str) -> list[str]:
    t = text.lower()
    return [g for g, kws in _NEWS_GROUPS.items() if any(k.lower() in t for k in kws)]


@app.get("/api/news")
async def news(symbols: str = ""):
    """要闻（辅助参考）：宏观层=新浪全球快讯白名单过滤（特朗普/中东/美联储）；
    品种层=东财产业新闻按 symbols 逐品种搜索 + 影响词过滤，只留明确影响行情的。
    两层都只用于解释情绪与供需事实，不参与方向判断。"""
    loop_now = asyncio.get_event_loop().time()
    if loop_now - _news_cache["ts"] > NEWS_TTL:
        items, seen = [], set()

        def _add(time_s: str, title: str):
            key = (title or "")[:30]
            if not key or key in seen:
                return
            groups = _match_news_groups(title)
            if not groups:
                return  # 白名单外全部丢弃
            seen.add(key)
            items.append({"time": str(time_s), "title": title, "groups": groups})

        try:
            df = await _call_ak_side(ak.stock_info_global_sina)
            for _, r in df.iterrows():
                _add(r.get("时间", ""), str(r.get("内容", "")))
        except Exception:
            pass

        items.sort(key=lambda x: x["time"], reverse=True)
        _news_cache["items"] = items[:NEWS_MAX]
        _news_cache["ts"] = loop_now

    # 并行抓各品种要闻（侧路线程池 4 workers，串行最坏 8×15s → 并行 ~2×15s）
    syms = [s.strip().upper() for s in symbols.split(",") if s.strip()][:8]
    results = await asyncio.gather(*[_variety_news(s, limit=4) for s in syms], return_exceptions=True)
    variety = [it for r in results if isinstance(r, list) for it in r]
    variety.sort(key=lambda x: x["time"], reverse=True)
    return {
        "ok": True,
        "items": _news_cache["items"],
        "variety": variety[:12],
        "groups": list(_NEWS_GROUPS.keys()),
    }


async def _news_context(n: int = 5) -> str:
    """要闻注入块（AI 上下文用，短小；失败静默返回空——辅助信息不阻塞主链路）"""
    try:
        await news()
    except Exception:
        pass
    items = (_news_cache.get("items") or [])[:n]
    if not items:
        return ""
    lines = [
        f"- [{'/'.join(_NEWS_TAG.get(g, '·') for g in it['groups'])}] {it['title'][:55]}"
        for it in items
    ]
    return "【宏观要闻（辅助参考：解释情绪冲击/隔夜跳空风险，不作方向依据）】\n" + "\n".join(lines)


# ---------------------------------------------------------------- 品种要闻（辅助参考：只留明确影响行情的）

# 东财品种新闻搜索词（继承 v1 dfd545d 词表，仅保留商品品种；股指/国债不适用本引擎）
VARIETY_SEARCH = {
    "RB": "螺纹钢", "HC": "热卷", "I": "铁矿石", "JM": "焦煤", "J": "焦炭",
    "CU": "沪铜", "AL": "沪铝", "ZN": "沪锌", "PB": "沪铅", "NI": "沪镍", "SN": "沪锡", "SS": "不锈钢",
    "AU": "黄金", "AG": "白银", "SC": "原油", "FU": "燃料油", "LU": "低硫燃料油", "NR": "20号胶", "RU": "橡胶",
    "M": "豆粕", "RM": "菜粕", "Y": "豆油", "P": "棕榈油", "OI": "菜油", "A": "豆一", "B": "豆二",
    "TA": "PTA", "MA": "甲醇", "EG": "乙二醇", "EB": "苯乙烯", "PP": "聚丙烯", "L": "塑料", "V": "PVC", "PG": "液化气",
    "FG": "玻璃", "SA": "纯碱", "UR": "尿素", "C": "玉米", "CS": "玉米淀粉", "CF": "棉花", "SR": "白糖",
    "JD": "鸡蛋", "LH": "生猪", "SP": "纸浆", "LC": "碳酸锂", "SI": "工业硅", "EC": "集运",
    "AO": "氧化铝", "BC": "国际铜", "PS": "烧碱", "PX": "对二甲苯",
}

# 股市噪音词：命中即剔除（东财搜索会混入个股行情/财报类内容，与商品供需无关）
_STOCK_NOISE_KW = [
    "股价", "股票", "股市", "a股", "港股", "美股", "纳指", "纳斯达克", "道指", "标普",
    "韩股", "日经", "欧股", "沪指", "深指", "创业板", "科创板", "北交所", "恒生",
    "涨停", "跌停", "财报", "营收", "净利润", "ipo", "股份回购", "市值", "科技股",
    "芯片股", "ai芯片", "两市", "成交额", "目标价", "重申", "公告称", "评级",
    "基金", "券商", "业绩", "季报", "年报", "增持", "减持", "上市公司", "游资",
    "游戏", "流水", "服务器", "晶圆", "存储芯片", "半导体设备",
    "银行股", "保险股", "券商股", "龙头股", "概念股", "题材股", "翻倍", "套牢",
]

# 影响词：标题/摘要命中任一才保留——只留明确作用于供给/政策储备/库存交割/需求/价格的条目
_NEWS_IMPACT_KW = [
    # 供给端事件
    "减产", "限产", "增产", "复产", "停产", "检修", "事故", "爆炸", "火灾", "地震",
    "断供", "制裁", "禁运", "出口管制", "出口限制", "投产", "点火",
    # 政策与储备
    "关税", "收储", "抛储", "储备", "增储", "发改委", "国务院", "工信部", "环保",
    # 库存与仓单
    "库存", "累库", "去库", "仓单", "交割",
    # 需求端事件
    "开工", "订单", "招标", "基建", "地产", "汽车", "家电", "光伏", "风电", "船舶", "出口",
    # 价格动作
    "涨价", "降价", "提价", "上调", "下调",
]

_deep_news_cache: dict[str, tuple[float, list]] = {}
VARIETY_NEWS_TTL = 600.0


def _is_stock_noise(text: str) -> bool:
    t = text.lower()
    return any(k in t for k in _STOCK_NOISE_KW)


def _has_market_impact(text: str) -> bool:
    t = text.lower()
    return any(k in t for k in _NEWS_IMPACT_KW)


async def _variety_news(symbol: str, limit: int = 4) -> list[dict]:
    """品种要闻（辅助参考）：东财产业新闻单源，双重过滤——先剔股市噪音，
    再要求命中影响词（供给/政策/库存/需求/价格），只保留明确对行情产生影响的条目。
    每个品种 10 分钟缓存；失败静默返回空。"""
    p = _variety_prefix(symbol)
    word = VARIETY_SEARCH.get(p)
    if not word:
        return []
    loop_now = asyncio.get_event_loop().time()
    cached = _deep_news_cache.get(word)
    if cached and loop_now - cached[0] < VARIETY_NEWS_TTL:
        return cached[1][:limit]
    items: list[dict] = []
    try:
        df = await _call_ak_side(ak.stock_news_em, symbol=word)
        for r in df.to_dict("records"):
            title = str(r.get("新闻标题", ""))
            summary = str(r.get("新闻内容", ""))[:120]
            if _is_stock_noise(title + " " + summary):
                continue
            # 影响词只认标题：事实性标题会直接点名库存/减产/订单等，
            # 评论性标题（"上有压制下有支撑"）不会——避免把行情评论当成影响事件
            if not _has_market_impact(title):
                continue
            items.append({
                "time": str(r.get("发布时间", ""))[:16],
                "title": title[:70],
                "source": str(r.get("文章来源", "")),
                "prefix": p,
                "variety_name": _PREFIX_CN.get(p, p),
            })
    except Exception:
        pass
    items.sort(key=lambda x: x["time"], reverse=True)
    _deep_news_cache[word] = (loop_now, items[:20])
    return items[:limit]


async def _variety_news_context(symbol: str, n: int = 2) -> str:
    """品种要闻注入块（AI 上下文用；无命中返回空）"""
    try:
        items = await _variety_news(symbol, limit=n)
    except Exception:
        return ""
    if not items:
        return ""
    lines = [
        f"- [{it['time'][5:16] if len(it['time']) >= 16 else it['time']}] {it['title']}（{it['source']}）"
        for it in items
    ]
    return (f"【{symbol} 品种要闻（辅助参考：供需/库存/政策事实，供产业方立场与情绪解释，不作方向依据）】\n"
            + "\n".join(lines))


# ---------------------------------------------------------------- 供需量化引擎（需求侧温度计）

_FUND_CACHE: dict[str, tuple[float, dict]] = {}
FUND_TTL = 3600.0        # 成功 1 小时
FUND_NEG_TTL = 600.0     # 空/失败 10 分钟负缓存
_EM_NAME_SKIP = {"SC", "EC", "LU", "NR", "IM", "IF", "IH", "IC", "T", "TF", "TS", "TL", "AU", "AG"}

# 生意社现货价格表是全市场一张、按日期取。按日期全局缓存，别每个品种各拉一遍。
# 2026-12-06 数据源换成 ak.futures_spot_price_previous：原来的 ak.futures_spot_price 在生意社 12 月初的页面加了「氢氧化锂」
# 这一行之后，新日期的表一律重试 5 次、返回空表（akshare 1.18.94 认不出这个名字；更早的日期还能取），基差静默消失了小半个月——
# 整理和口径见 spotbasis.py。
_SPOT_TABLE_CACHE: dict[str, tuple[float, Optional[dict]]] = {}
_SPOT_LOCK: Optional[asyncio.Lock] = None
SPOT_OK_TTL = 6 * 3600.0            # 取到的表 6 小时内复用（过去的日期根本不会再变）
SPOT_NEG_TTL_TODAY = 1800.0         # 当天没数据：半小时后再试（可能只是还没发布）
SPOT_NEG_TTL_PAST = 24 * 3600.0     # 过去的日期没数据：一天内不再试


async def _spot_table(day: str):
    """某一天的现货 / 基差表，已经整理成 {品种代码: {...}}（spotbasis.normalize_previous）；取不到返回 None。"""
    global _SPOT_LOCK
    if _SPOT_LOCK is None:
        _SPOT_LOCK = asyncio.Lock()
    async with _SPOT_LOCK:          # 串行：同一日期并发请求只拉一次，其余等缓存
        now = asyncio.get_event_loop().time()
        hit = _SPOT_TABLE_CACHE.get(day)
        if hit:
            ttl = (SPOT_OK_TTL if hit[1] is not None
                   else SPOT_NEG_TTL_TODAY if day == datetime.now().strftime("%Y%m%d") else SPOT_NEG_TTL_PAST)
            if now - hit[0] < ttl:
                return hit[1]
        try:
            if chinese_to_english is None:
                raise RuntimeError("akshare 的 chinese_to_english 不在了")
            df = await _call_ak_side(ak.futures_spot_price_previous, date=day, timeout=15)
            rows = spotbasis.normalize_previous(df, chinese_to_english) if df is not None and len(df) else None
        except Exception:
            rows = None
        _SPOT_TABLE_CACHE[day] = (now, rows)
        return rows


async def _variety_fundamentals(symbol: str) -> dict:
    """品种的两个公开读数：交易所仓单（最新 + 两周变化）+ 现货价 / 主力基差。走侧路线程池。

    字段名沿用旧的（inventory / inv_chg2w_pct），但 inventory 是**仓单不是库存**：东财接口字段 ON_WARRANT_NUM，
    和郑商所仓单日报逐日对得上（2026-12-06 核过）。仓单增减跟着注册 / 注销 / 到期 / 交割走，不能读成供需松紧。
    接口实测口径（akshare 1.18）：仓单接口入参用中文名、列固定为 日期/库存/增减（它自己也把仓单叫库存）；
    现货 / 基差表来自 ak.futures_spot_price_previous，整理成 {品种代码: …}（spotbasis.py）：basis = 主力 − 现货，
    basis_pos 是基差在自己近 180 日区间里的位置（0~100，越高越升水）。"""
    pfx = _variety_prefix(symbol)
    out: dict = {}
    if not pfx:
        return out
    loop_now = asyncio.get_event_loop().time()
    cached = _FUND_CACHE.get(pfx)
    ttl = FUND_TTL if (cached and cached[1]) else FUND_NEG_TTL
    if cached and loop_now - cached[0] < ttl:
        return cached[1]
    cn = _PREFIX_CN.get(pfx, "")
    # ① 交易所仓单（东财；贵金属/原油/金融等不覆盖或语义不符的跳过）
    if cn and pfx not in _EM_NAME_SKIP:
        try:
            df = await _call_ak_side(ak.futures_inventory_em, symbol=cn, timeout=15)
            rows = df.to_dict("records")
            if rows:
                cur = _num(rows[-1].get("库存"))
                if cur is not None:
                    two_ago = _num(rows[-11].get("库存")) if len(rows) >= 11 else None
                    out["inv_date"] = str(rows[-1].get("日期", ""))[:10]
                    out["inventory"] = round(float(cur), 0)
                    if two_ago:
                        out["inv_chg2w_pct"] = round((float(cur) / two_ago - 1) * 100, 1)
        except Exception:
            pass
    # ② 现货价与主力基差（全市场单表，回溯 5 天找最近一期；按日期全局缓存）
    #    basis = 主力 − 现货（负数 = 现货升水），basis_pct 是同一个数的百分比——点位跨品种不能比，判读时看百分比
    for back in range(5):
        day = (datetime.now() - timedelta(days=back)).strftime("%Y%m%d")
        rows = await _spot_table(day)
        if not rows:
            continue
        hit = rows.get(pfx)
        if hit and (hit.get("basis") is not None or hit.get("dominant") is not None):
            out["spot"] = hit.get("spot")
            out["dominant"] = hit.get("dominant")
            if hit.get("basis") is not None:
                out["basis"] = round(float(hit["basis"]), 1)
            if hit.get("basis_pct") is not None:
                out["basis_pct"] = round(float(hit["basis_pct"]), 1)
            if hit.get("basis_pos") is not None:
                out["basis_pos"] = int(hit["basis_pos"])
            out["spot_date"] = day
            break
    _FUND_CACHE[pfx] = (loop_now, out)
    return out


def _fund_text(sym: str, f: dict) -> str:
    """供需读数的注入文本：两个公开读数各是什么、怎么读写在每一行里，不在这里下方向结论"""
    if not f:
        return ""
    parts = []
    if f.get("inventory") is not None:
        chg = f.get("inv_chg2w_pct")
        chg_txt = f"，两周 {chg:+.1f}%" if chg is not None else ""
        if chg is None:
            note = "没有两周前的数可比"
        elif abs(chg) < 1:
            note = "仓单没变"
        elif chg > 0:
            note = "仓单在增加：可交割货源变多（临近交割月集中注册也会这样）"
        else:
            note = "仓单在减少：注销、到期、交割后注销都会这样，不等于库存下降"
        parts.append(f"交易所仓单 {f['inventory']:,.0f}{chg_txt}（{f.get('inv_date', '')}）→ {note}")
    if f.get("basis") is not None:
        low = f["basis"] < 0
        # 点位跨品种不能比：写百分比，再写它在自己近 180 日区间里的位置（越高越升水）
        pct = f" {abs(f['basis_pct']):.1f}%" if f.get("basis_pct") is not None else ""
        where = f"，处 180 日 {f['basis_pos']:.0f}% 位置" if f.get("basis_pos") is not None else ""
        sp = f"，现货 {f['spot']:g}" if f.get("spot") is not None else ""
        parts.append(f"基差 {f['basis']:+.0f}（主力比现货{'低' if low else '高'}{pct}{where}）{sp} → {'现货升水' if low else '期货升水'}")
    if not parts:
        return ""
    return (f"【{sym} 供需温度计（交易所仓单与主力基差是两个公开读数：仓单增减跟着注册 / 注销 / 交割 / 到期走，"
            "不要读成库存增减；基差 = 主力 − 现货，点位跨品种不可比、看百分比和位置）】\n"
            + "\n".join("- " + p for p in parts))


async def _fund_blk(symbol: str) -> str:
    """供需温度计注入块（缓存命中近零开销；失败静默）"""
    try:
        return _fund_text(symbol, await _variety_fundamentals(symbol))
    except Exception:
        return ""


# ---------------------------------------------------------------- 闸门规则回测（防线自己证明价值）

_BT_UNIVERSE_FALLBACK = ["RB0", "SA0", "MA0", "AU0", "CU0", "I0", "FG0", "TA0", "M0", "P0"]
_BT_RULE_NAMES = {
    "G1": "接飞刀（下跌急跌中做多）",
    "G1b": "恐慌末端追空",
    "G2": "幻想反弹（深跌抄底做多）",
    "G3": "逆 5 日资金方向开仓",
    "G4": "追涨（日内高位急涨做多）",
}
_BT_UNBACKTESTABLE = ["G5", "G6", "G7", "G8", "G9", "G10", "G11"]  # 持仓/账户状态类，无市场回测
_gate_bt_cache: dict = {"key": "!none", "ts": -1e18, "stats": {}}     # 一开头就是「谁都对不上、早过期了」：不带品种的那次调用 key 本来就是 None，不能让一份空的被当成现成的
GATE_BT_TTL = 86400.0
BT_EMPTY_TTL = 600.0          # 算出来是空的（多半是没取到日线）只记这么久，过了一会儿再试——不让「样本不足」挂一整天


def _bt_features(bars: list[dict], i: int) -> dict:
    """第 i 日的日级特征（与实时闸门同义的近似口径：MA20 趋势代替 regime、日涨幅代替 15 分钟动量）"""
    c = bars[i]["close"]
    win = bars[max(0, i - 59):i + 1]
    hi, lo = max(b["high"] for b in win), min(b["low"] for b in win)
    ma20 = sum(b["close"] for b in bars[i - 19:i + 1]) / 20
    ma20_prev = sum(b["close"] for b in bars[i - 23:i - 3]) / 20
    chg20 = (c / bars[i - 20]["close"] - 1) * 100
    chg1 = (c / bars[i - 1]["close"] - 1) * 100
    rng = bars[i]["high"] - bars[i]["low"]
    oi5 = (bars[i]["oi"] / bars[i - 5]["oi"] - 1) * 100 if bars[i - 5].get("oi") else 0.0
    px5 = (c / bars[i - 5]["close"] - 1) * 100
    return {
        "pct60": (c - lo) / (hi - lo) * 100 if hi > lo else 50.0,
        "bear": c < ma20 and ma20 < ma20_prev and chg20 < -1,
        "chg1": chg1, "chg20": chg20,
        "day_pos": (c - bars[i]["low"]) / rng if rng > 0 else 0.5,
        "cap": ("增仓" if oi5 > 1 else "减仓" if oi5 < -1 else "仓平")
               + ("上行" if px5 > 0.5 else "下行" if px5 < -0.5 else "横盘"),
    }


def _bt_triggers(f: dict) -> list[tuple[str, int]]:
    """当日触发的（规则，方向）——与实时闸门 G1/G1b/G2/G3/G4 同义的日级口径"""
    out = []
    if f["bear"] and f["chg1"] <= -1.0:
        out.append(("G1", 1))
    if f["bear"] and f["pct60"] <= 15 and f["chg1"] <= -1.5:
        out.append(("G1b", -1))
    if f["pct60"] <= 22 and f["chg20"] <= -3:
        out.append(("G2", 1))
    if f["cap"] == "增仓下行":
        out.append(("G3", 1))
    elif f["cap"] == "增仓上行":
        out.append(("G3", -1))
    if f["day_pos"] >= 0.85 and f["chg1"] >= 1.0:
        out.append(("G4", 1))
    return out


def _g3_basis(s: dict, short: bool = False) -> str:
    """G3 的持仓口径说明：几个品种按全品种合计、从哪个月起，几个没做成合计按主连。short 给拦截弹窗那一行用"""
    t, m, since = s.get("basis_total") or 0, s.get("basis_main") or 0, (s.get("since") or "")[:7]
    if t and not m:
        return f"持仓按全品种合计（{since} 起）" if short else f"G3 的持仓按全品种合计（{since} 起，{t} 个品种）"
    if t and m:
        return (f"持仓：{t} 个品种按全品种合计、{m} 个按主连" if short
                else f"G3 的持仓：{t} 个品种按全品种合计（{since} 起），{m} 个没做成合计、按主连")
    return "持仓按主连" if short else "G3 的持仓按主连（全品种合计没做出来）"


def _bt_run(bars_map: dict[str, list]) -> dict:
    """对全部品种日线逐日扫描：规则触发 → 模拟被拦方向开仓的前向收益（1/3/5 日收盘口径）。
    用持仓的只有 G3：日线带合计（oi_total）的品种，只在「今天和往前 5 天都是合计」的日子上算它——跨在两种口径上的那几天不算，
    没有合计的品种照旧按主连。所以 G3 的样本、年数只数算过的那些天（别的规则还是全部日线）"""
    acc: dict[str, dict] = {c: {"n": 0, "win": 0, "s1": 0.0, "s3": 0.0, "s5": 0.0,
                                "worst": 0.0, "best": 0.0, "mae": []} for c in _BT_RULE_NAMES}
    g3 = {"total": [], "main": [], "days": 0, "since": ""}     # G3 按哪种口径数的品种、数了多少个品种·日、合计从哪天起
    n_days = 0
    for sym, bars in bars_map.items():
        if len(bars) < 70:
            continue
        n_days += len(bars)
        has_total = any(b.get("oi_total") for b in bars)
        g3["total" if has_total else "main"].append(sym)
        if has_total:
            g3_ok = {i for i in range(60, len(bars) - 5) if bars[i].get("oi_total") and bars[i - 5].get("oi_total")}
            g3["days"] += len(g3_ok)
            if g3_ok:
                first = bars[min(g3_ok) - 5]["date"]
                g3["since"] = min(g3["since"] or first, first)
        else:
            g3_ok = None            # 没有合计的品种：每天都能算，照旧按主连
            g3["days"] += max(0, len(bars) - 65)
        for i in range(60, len(bars) - 5):
            f = _bt_features(bars, i)
            c0 = bars[i]["close"]
            for code, sign in _bt_triggers(f):
                if code == "G3" and g3_ok is not None and i not in g3_ok:
                    continue
                a = acc[code]
                r1 = (bars[i + 1]["close"] / c0 - 1) * 100 * sign
                r3 = (bars[i + 3]["close"] / c0 - 1) * 100 * sign
                r5 = (bars[i + 5]["close"] / c0 - 1) * 100 * sign
                a["n"] += 1
                a["win"] += 1 if r5 > 0 else 0
                a["s1"] += r1
                a["s3"] += r3
                a["s5"] += r5
                a["worst"] = min(a["worst"], r5)
                a["best"] = max(a["best"], r5)
                seg = bars[i + 1:i + 6]
                if sign > 0:
                    a["mae"].append((min(b["low"] for b in seg) / c0 - 1) * 100)
                else:
                    a["mae"].append((max(b["high"] for b in seg) / c0 - 1) * 100)
    out = {}
    for code, a in acc.items():
        if a["n"] == 0:
            continue
        mae_sorted = sorted(a["mae"])
        out[code] = {
            "name": _BT_RULE_NAMES[code],
            "n": a["n"], "years": round(n_days / 244, 1),
            "win5": round(a["win"] / a["n"] * 100, 1),
            "exp1": round(a["s1"] / a["n"], 2),
            "exp3": round(a["s3"] / a["n"], 2),
            "exp5": round(a["s5"] / a["n"], 2),
            "worst": round(a["worst"], 1), "best": round(a["best"], 1),
            "p95_mae": round(mae_sorted[min(len(mae_sorted) - 1, int(len(mae_sorted) * 0.95))], 1),
        }
        if code == "G3":
            out[code].update(years=round(g3["days"] / 244, 1), basis_total=len(g3["total"]), basis_main=len(g3["main"]), since=g3["since"])
            out[code]["basis_note"] = _g3_basis(out[code])
    return out


async def _ensure_gate_bt(symbols: Optional[list] = None) -> dict:
    """回测统计（自选品种或默认主力全集；24h 内存缓存）。持仓按全品种合计（_BT_TOTALS_SINCE 起），更早那一段只用手头已有的、不现做"""
    key = tuple(sorted(symbols)) if symbols else None
    loop_now = asyncio.get_event_loop().time()
    if _gate_bt_cache["key"] == key and loop_now - _gate_bt_cache["ts"] < GATE_BT_TTL:
        return _gate_bt_cache["stats"]
    syms = list(symbols) if symbols else (sorted(set(_MONITOR["watch"])) or _BT_UNIVERSE_FALLBACK)[:12]
    bars_map = {}
    for s in syms:
        try:
            bars = await _daily_bars_for(s, totals=True, since=_BT_TOTALS_SINCE, build=False)
        except Exception:
            bars = []
        if len(bars) >= 70:
            bars_map[s] = bars
    stats = await asyncio.to_thread(_bt_run, bars_map)
    _gate_bt_cache.update({"key": key, "ts": loop_now if stats else loop_now - GATE_BT_TTL + BT_EMPTY_TTL, "stats": stats})
    return stats


def _bt_line(code: str, stats: dict) -> str:
    """拦截弹窗用的回测结论行"""
    s = stats.get(code)
    if not s or s["n"] < 20:
        return ""
    basis = ("，" + _g3_basis(s, short=True)) if code == "G3" and s.get("basis_note") else ""
    return (f"历史回测（约 {s['years']:.0f} 年 {s['n']} 次同模式{basis}）：5 日期望 {s['exp5']:+.2f}%、"
            f"胜率 {s['win5']:.0f}%，最差 {s['worst']:+.1f}%，5 日内平均最深逆行 {s['p95_mae']:+.1f}%")


@app.get("/api/gate-backtest")
async def gate_backtest(symbols: str = ""):
    """闸门规则历史回测：市场类规则（G1-G4）的触发期望；账户状态类无市场回测如实标注"""
    syms = [s.strip().upper() for s in symbols.split(",") if s.strip()] or None
    stats = await _ensure_gate_bt(syms)
    return {"ok": True, "stats": stats, "basis_note": (stats.get("G3") or {}).get("basis_note", ""),
            "unbacktestable": [{"code": c, "note": "持仓/账户状态类规则，依赖你的交易记录，无市场回测"} for c in _BT_UNBACKTESTABLE]}


# ---------------------------------------------------------------- 自动模拟引擎（日内高频·纯规则·零 AI 消耗）

"""系统自己按纪律跑日内模拟：开仓信号=多周期共振+顺资金方向，全程过闸门，
ATR 动态止损 + 2:1 目标 + 尾盘强平。与用户手动记录分离（auto_trades.json），
每日结算"系统战绩 vs 手动操作"——纪律的价值用数字呈现。"""

AUTO_SIM_FILE = BASE_DIR / "auto_trades.json"
_auto_sim_state: dict = {"running": False, "last_open": {}, "day_pnl": {}, "boot_ts": 0}
# 信号诊断计数：每天扫描了多少次、各关卡通关/卡关数量——调阈值看数据不看感觉
_sig_diag: dict = {"date": "", "scans": 0, "resonance": 0, "funding": 0, "filter": 0,
                   "gate_blocked": 0, "cooldown": 0, "opened": 0}


def _sig_diag_tick() -> None:
    """跨日自动清零"""
    today = datetime.now().strftime("%Y-%m-%d")
    if _sig_diag["date"] != today:
        saved = {k: v for k, v in _sig_diag.items() if k != "date"}
        if _sig_diag["date"] and any(saved.values()):
            import logging
            logging.getLogger("uvicorn.error").info(
                f"[auto-sim] {_sig_diag['date']} 信号漏斗：扫描{saved['scans']} → 共振{saved['resonance']}"
                f" → 顺资金{saved['funding']} → 过滤{saved['filter']} → 闸门拦{saved['gate_blocked']} → 开仓{saved['opened']}")
        _sig_diag.update({"date": today, "scans": 0, "resonance": 0, "funding": 0,
                          "filter": 0, "gate_blocked": 0, "cooldown": 0, "opened": 0})


_AUTO_LOCK = asyncio.Lock()  # auto_trades.json 读-改-写互斥：引擎循环与 API 手动删改并发时防旧快照回写


def _load_auto_trades() -> list[dict]:
    if AUTO_SIM_FILE.exists():
        try:
            return json.loads(AUTO_SIM_FILE.read_text(encoding="utf-8"))
        except Exception:
            _backup_corrupt(AUTO_SIM_FILE)  # 2026-10-29 教训：截断文件被当空表回写，2 笔记录险些永久丢失
    return []


def _sim_trial_progress() -> list[dict]:
    """判停品种的模拟试炼进度——判停的品种自动进模拟沙盒，看规则信号在这个品种上有没有像样的记录。
    说清楚它是什么：这是「规则信号的沙盒记录」，不是这位交易者在该品种上的优势。
    达标标准（透明）：≥30 笔闭环，且平均每笔收益率高出 0 达 2 倍标准误。
    旧版是"≥20 笔、累计为正、盈亏比≥0.8"就叫"已达解禁标准"——20 笔的均值差经常只是一个大单造成的。"""
    rp = _risk_profile()
    banned = [s for s, v in rp["symbols"].items() if v["verdict"] == "停"]
    out = []
    for s in banned:
        cl = [t for t in _load_auto_trades()
              if t.get("status") == "closed" and t.get("symbol") == s and t.get("result_pts") is not None]
        pts = [float(t["result_pts"]) for t in cl]
        wins = [p for p in pts if p > 0]
        losses = [p for p in pts if p < 0]
        avg_w = sum(wins) / len(wins) if wins else 0.0
        avg_l = sum(losses) / len(losses) if losses else 0.0
        plr = round(avg_w / abs(avg_l), 2) if avg_l else None
        total = round(sum(pts), 1)
        ys = [y for y in (_t_yuan(t) for t in cl) if y is not None]
        st = _yuan_stats([r for r in (_ret_pct(t) for t in cl) if r is not None])
        ready = st["n"] >= 30 and st["t"] is not None and st["t"] >= 2
        out.append({
            "symbol": s, "n": len(pts), "total_pts": total,
            "total_yuan": round(sum(ys), 1) if ys else None,
            "win_rate": round(len(wins) / len(pts) * 100, 1) if pts else 0.0,
            "plr": plr, "ready": ready,
            "ret_pct": round(st["mean"], 3) if st["n"] else None,
            "ret_t": round(st["t"], 2) if st["t"] is not None else None,
            "need": max(0, 30 - len(pts)),
        })
    return out


def _sim_hour_stats() -> list[dict]:
    """模拟单按开仓钟点聚合（供「失血时段人机对照」：同一时段你亏，规则信号亏不亏）。
    跨品种用平均每笔收益率（avg_ret_pct）；avg / total 的单位是元，会被大合约带偏。"""
    hh: dict[int, list] = {}
    for t in _load_auto_trades():
        if t.get("status") != "closed" or t.get("result_pts") is None or not t.get("ts"):
            continue
        y = _t_yuan(t)
        if y is None:
            continue
        hh.setdefault(datetime.fromtimestamp(t["ts"] / 1000).hour, []).append((y, _ret_pct(t)))
    out = []
    for h, v in sorted(hh.items()):
        rets = [r for _, r in v if r is not None]
        out.append({"hour": h, "n": len(v), "avg": round(sum(y for y, _ in v) / len(v), 1),
                    "total": round(sum(y for y, _ in v), 1),
                    "avg_ret_pct": round(sum(rets) / len(rets), 3) if rets else None})
    return out


def _save_auto_trades(items: list[dict]) -> None:
    try:
        _atomic_write(AUTO_SIM_FILE, json.dumps(items[-500:], ensure_ascii=False, indent=2))
    except Exception:
        pass


def _auto_sim_signal(snap: dict) -> Optional[dict]:
    """纯规则开仓信号（不调 LLM）：多周期共振 + 顺 5 日资金 + 模式不反向。
    返回 {direction, stop, target} 或 None。"""
    intra = snap.get("intraday") or {}
    c5, c15, c30 = intra.get("chg5m"), intra.get("chg15m"), intra.get("chg30m")
    if c5 is None or c15 is None or c30 is None:
        return None
    # 多周期共振（5/15/30 全同向且 15 分钟动能 ≥0.08%——过滤噪音）
    if c5 > 0 and c15 > 0.08 and c30 > 0:
        direction = "long"
    elif c5 < 0 and c15 < -0.08 and c30 < 0:
        direction = "short"
    else:
        return None
    # 顺 5 日资金方向（增仓上行只多 / 增仓下行只空；减仓状态不入场）
    cap5 = (snap.get("capital") or {}).get("state5")
    if direction == "long" and cap5 != "增仓上行":
        return None
    if direction == "short" and cap5 != "增仓下行":
        return None
    # 模式识别不反向（V 反中不做反向单、VWAP 衰减等确认）
    pat = intra.get("pattern") or {}
    if pat.get("tag") == "V-reversal" and direction == "long":
        return None
    # 陷阱指数过高不入场（拥挤区）
    retail = ((snap.get("parties") or {}).get("retail") or {})
    if (retail.get("trap_risk") or 0) >= 75:
        return None
    # ATR 动态止损 + 2:1 目标
    rng = (intra.get("day_high") or snap.get("last") or 0) - (intra.get("day_low") or snap.get("last") or 0)
    last = snap.get("last")
    if not last or rng <= 0:
        return None
    stop = max(rng * 0.3, last * 0.004)
    return {"direction": direction, "stop": round(stop, 1), "target": round(stop * 2, 1)}


def _auto_sim_signal_diag(snap: dict) -> tuple[Optional[dict], str]:
    """带关卡回报的信号判定：返回 (信号或None, 卡关卡名)——漏斗统计用"""
    intra = snap.get("intraday") or {}
    c5, c15, c30 = intra.get("chg5m"), intra.get("chg15m"), intra.get("chg30m")
    if c5 is None or c15 is None or c30 is None:
        return None, "nodata"
    if c5 > 0 and c15 > 0.08 and c30 > 0:
        direction = "long"
    elif c5 < 0 and c15 < -0.08 and c30 < 0:
        direction = "short"
    else:
        return None, "resonance"
    cap5 = (snap.get("capital") or {}).get("state5")
    if direction == "long" and cap5 != "增仓上行":
        return None, "funding"
    if direction == "short" and cap5 != "增仓下行":
        return None, "funding"
    pat = intra.get("pattern") or {}
    if pat.get("tag") == "V-reversal" and direction == "long":
        return None, "filter"
    retail = ((snap.get("parties") or {}).get("retail") or {})
    if (retail.get("trap_risk") or 0) >= 75:
        return None, "filter"
    last = snap.get("last")
    rng = (intra.get("day_high") or 0) - (intra.get("day_low") or 0)
    if not last or rng <= 0:
        return None, "nodata"
    stop = max(rng * 0.3, last * 0.004)
    return {"direction": direction, "stop": round(stop, 1), "target": round(stop * 2, 1)}, "ok"


async def auto_sim_loop():
    """自动模拟主循环：交易时段每 30 秒扫描自选，信号+闸门→模拟开仓；触损/触盈/尾盘→平仓。"""
    await asyncio.sleep(60)
    while True:
        try:
            cfg = load_config()
            if not (cfg.get("auto_sim") or {}).get("enabled"):
                await asyncio.sleep(30)
                continue
            now = datetime.now()
            if not is_trading_time(now):
                # 收盘后清当日缓存
                _auto_sim_state["last_open"] = {}
                await asyncio.sleep(60)
                continue
            hhmm = now.strftime("%H:%M")
            # 尾盘强平窗口：日盘 14:50+ / 夜盘 22:50+（除 SC/AU/AG 至 02:20）
            force_close = (hhmm >= "14:50" and hhmm < "15:00") or (hhmm >= "22:50" and hhmm < "23:00")
            async with _AUTO_LOCK:  # 引擎读改写与 API 手动删改互斥
                trades = _load_auto_trades()
                syms = sorted(set(_MONITOR["watch"]) or {"RB0", "SA0", "MA0"})
                # 判停品种自动进模拟沙盒（自选之外最多补 2 个，看规则信号在该品种上的记录）
                trial_set = {t["symbol"] for t in _sim_trial_progress() if not t["ready"]}
                syms = syms[:12] + sorted(s for s in trial_set if s not in syms)[:2]
                for sym in syms[:12]:   # 全自选覆盖（THS 同步的品种全盯）
                    try:
                        snap = await psych_snapshot(sym)
                    except Exception:
                        continue
                    if not snap or snap.get("last") is None:
                        continue
                    last = snap["last"]
                    # ---- 持仓管理 ----
                    for t in trades:
                        if t.get("status") != "open" or t["symbol"] != sym:
                            continue
                        sign = 1 if t["direction"] == "long" else -1
                        pnl = sign * (last - t["entry"])
                        if pnl <= -t["stop_points"]:            # 触损
                            t.update(status="closed", exit=last, result_pts=round(pnl, 1),
                                     closed_ts=int(now.timestamp() * 1000), exit_mood="止损执行", close_reason="stop")
                        elif pnl >= t["target_points"]:         # 触盈
                            t.update(status="closed", exit=last, result_pts=round(pnl, 1),
                                     closed_ts=int(now.timestamp() * 1000), exit_mood="按计划兑现", close_reason="target")
                        elif force_close:                        # 尾盘强平
                            t.update(status="closed", exit=last, result_pts=round(pnl, 1),
                                     closed_ts=int(now.timestamp() * 1000), exit_mood="尾盘清仓", close_reason="eod")
                    # ---- 开仓 ----
                    has_open = any(t.get("status") == "open" and t["symbol"] == sym for t in trades)
                    if has_open or force_close:
                        continue
                    loop_now = asyncio.get_event_loop().time()
                    if loop_now - _auto_sim_state["last_open"].get(sym, -1e9) < 15 * 60:
                        continue   # 同品种 15 分钟冷却
                    _sig_diag_tick()
                    _sig_diag["scans"] += 1
                    # AI 信号过滤：六维信号引擎判"观望"或置信<40 的品种不模拟——
                    # 置信度门控：该置信带的历史命中率<40%（≥10 个有效样本）→ 停开该带
                    try:
                        _rp_cache = _risk_profile()
                        _sig = _signal_from_snapshot(sym, snap, _rp_cache.get("symbols", {}))
                        if _sig["direction"] == "watch" or _sig["confidence"] < 40:
                            continue
                        # 按战绩门控
                        _band = int(_sig["confidence"] // 10) * 10
                        _band_acc = _SIM_BAND_ACC.get(_band)
                        if (_band_acc and _band_acc.get("n", 0) >= 10
                                and _band_acc.get("hit_rate", 100) < 40):
                            _sig_diag["filter"] += 1
                            continue
                    except Exception:
                        pass  # 信号引擎失败不影响规则信号运行
                    sig, stage = _auto_sim_signal_diag(snap)
                    if stage == "resonance" or stage == "nodata":
                        continue
                    _sig_diag["resonance"] += 1
                    if stage == "funding":
                        continue
                    _sig_diag["funding"] += 1
                    if stage == "filter":
                        continue
                    _sig_diag["filter"] += 1
                    if not sig:
                        continue
                    # 走闸门（模拟同样受纪律约束——被拦即弃；source=auto 使 G12/G13 沙盒豁免显式生效）
                    mock = {"symbol": sym, "direction": sig["direction"], "entry": last,
                            "stop_points": sig["stop"], "target_points": sig["target"], "lots": 1,
                            "source": "auto"}
                    blockers = _entry_gate(mock, snap, last, [t for t in trades if t.get("status") == "open"])
                    if blockers:
                        _sig_diag["gate_blocked"] += 1
                        continue   # 被闸门拦截的信号不入场
                    now_ms = int(now.timestamp() * 1000)
                    _sig_diag["opened"] += 1
                    trades.append({
                        "id": f"auto{now_ms}-{sym}", "ts": now_ms, "date": _trading_day(now),
                        "symbol": sym, "direction": sig["direction"], "entry": last,
                        "stop_points": sig["stop"], "target_points": sig["target"], "lots": 1,
                        "status": "open", "exit": None, "result_pts": None, "closed_ts": None,
                        "note": "自动模拟：判停品种的沙盒记录" if sym in trial_set else "自动模拟：多周期共振+顺资金",
                        "mood": "系统纪律",
                        "source": "auto", "trail": None,
                    })
                    _auto_sim_state["last_open"][sym] = loop_now
                    _emit_event({
                        "id": f"autosim-{now_ms}-{sym}", "ts": now_ms, "kind": "diag",
                        "etype": "AUTO_SIM", "level": "info", "symbol": sym, "name": "",
                        "dir": "up" if sig["direction"] == "long" else "down", "price": last,
                        "text": f"🤖 模拟开仓：{sym} {'多' if sig['direction'] == 'long' else '空'} @ {last}，"
                                f"止损 {sig['stop']} 目标 {sig['target']}（共振+顺资金）",
                        "chg5": 0, "chg15": 0, "threshold": 0, "intl": False, "ai": "",
                    })
                _save_auto_trades(trades)

        except Exception:
            pass
        await asyncio.sleep(30)


def _ret_pct(t: dict) -> Optional[float]:
    """一笔交易按开仓价折的收益率（%）：与品种、乘数无关——模拟引擎跨品种比较只能用它
    （点数不能相加；金额会被原油这种大合约一个品种带偏）。"""
    try:
        sign = 1 if t.get("direction") == "long" else -1
        return sign * (float(t["exit"]) / float(t["entry"]) - 1) * 100
    except (KeyError, TypeError, ValueError, ZeroDivisionError):
        return None


def _auto_sim_stats() -> dict:
    """模拟战绩：今日 + 累计。跨品种用「平均每笔收益率」比较；金额一并列出（会被大合约带偏，仅供参考）。"""
    trades = _load_auto_trades()
    today = _trading_day()
    closed = [t for t in trades if t.get("status") == "closed" and t.get("result_pts") is not None]
    today_closed = [t for t in closed if t.get("date") == today]
    def _s(items):
        if not items:
            return {"count": 0}
        pts = [float(t["result_pts"]) for t in items]
        wins = [p for p in pts if p > 0]
        ys = [y for y in (_t_yuan(t) for t in items) if y is not None]
        rets = [r for r in (_ret_pct(t) for t in items) if r is not None]
        return {"count": len(items), "win_rate": round(len(wins) / len(items) * 100, 1),
                "total_pts": round(sum(pts), 1),
                "total_yuan": round(sum(ys), 1) if ys else None,
                "avg_yuan": round(sum(ys) / len(ys), 1) if ys else None,
                "avg_ret_pct": round(sum(rets) / len(rets), 3) if rets else None}
    dated = sorted(t["date"] for t in closed if t.get("date"))
    return {"today": _s(today_closed), "total": _s(closed),
            "range": {"first": dated[0] if dated else None, "last": dated[-1] if dated else None},
            "open_count": sum(1 for t in trades if t.get("status") == "open"),
            "funnel": dict(_sig_diag) if _sig_diag.get("date") == today else {"date": today},
            "trades": [t for t in trades if t.get("date") == today][-10:]}


@app.get("/api/auto-sim")
async def auto_sim_get():
    cfg = load_config()
    return {"ok": True, "enabled": (cfg.get("auto_sim") or {}).get("enabled", False),
            "stats": _auto_sim_stats(),
            "trial": _sim_trial_progress(),
            "hour_stats": _sim_hour_stats()}


_sim_bt_cache: dict = {"key": "!none", "ts": -1e18, "result": {}}    # 同 _gate_bt_cache：一开头就是谁都对不上的、早过期了的


def _sim_basis_note(basis: dict) -> str:
    """模拟回测的持仓口径说明：几个品种按全品种合计，哪个品种有几天没做成合计没算，哪个没做成合计按主连"""
    parts = []
    if basis["total"]:
        parts.append(f"{len(basis['total'])} 个品种的持仓按全品种合计")
    if basis["partial"]:
        parts.append("、".join(f"{s} 有 {n} 天没做成合计、没算" for s, n in sorted(basis["partial"].items())))
    if basis["main"]:
        parts.append("、".join(basis["main"]) + " 没做成合计、按主连")
    return "；".join(parts)


def _sim_bt_run(mb_map: dict[str, list], daily_map: dict[str, list]) -> dict:
    """历史重演自动模拟信号（15 分钟线口径近似）：
    入场=当前 bar 有向(≥0.08%) 且与 2-bar 走势同向（共振近似）+ 当日日线资金增仓同向（顺资金）；
    出场=触损(当日已走波幅的30%)/触盈(2:1)/当日末bar强平。统计期望/胜率/持仓bar数。
    持仓和实盘的信号一个口径：日线带合计（oi_total）的品种按全品种合计定资金状态，只在「今天和往前 5 天都是合计」的日子上算——
    那几天之外这个品种不算（跨在两种口径上）；没有合计的品种照旧按主连。basis 里写明谁按哪种"""
    agg = {"n": 0, "win": 0, "ret_sum": 0.0, "bars_held": 0, "worst": 0.0, "best": 0.0,
           "by_dir": {"long": [0, 0, 0.0], "short": [0, 0, 0.0]}}   # [n, win, ret_sum]
    basis = {"total": [], "main": [], "partial": {}}
    for sym, bars in mb_map.items():
        dly = daily_map.get(sym) or []
        has_total = any(b.get("oi_total") for b in dly)
        # 日线资金状态按日期索引
        cap_by_date, ok_days = {}, set()
        if len(dly) >= 25:
            for i in range(5, len(dly)):
                if has_total and not (dly[i].get("oi_total") and dly[i - 5].get("oi_total")):
                    continue
                d = str(dly[i].get("date", ""))[:10]
                ok_days.add(d)
                o5 = dly[i].get("oi") or 0
                o0 = dly[i - 5].get("oi") or 0
                c1 = dly[i].get("close") or 0
                c0 = dly[i - 5].get("close") or 0
                if not (o0 and c0):
                    continue
                adding = (o5 / o0 - 1) * 100 > 1
                if adding and c1 > c0:
                    cap_by_date[d] = "增仓上行"
                elif adding and c1 < c0:
                    cap_by_date[d] = "增仓下行"
        # 按 bar 扫描（15 分钟线）。零点以后的夜盘 K 线日期是第二天（原油到 2:30，周五夜的就是周六），日线里没有这种日子：不算
        dly_dates = {str(b.get("date", ""))[:10] for b in dly}
        by_day: dict[str, list] = {}
        for b in bars:
            by_day.setdefault(str(b["datetime"])[:10], []).append(b)
        counted = [day for day, dbars in by_day.items() if len(dbars) >= 10 and day in dly_dates]
        if not has_total:
            basis["main"].append(sym)
        elif all(day in ok_days for day in counted):
            basis["total"].append(sym)
        else:
            basis["partial"][sym] = sum(1 for day in counted if day not in ok_days)
        for day, dbars in by_day.items():
            if day not in dly_dates or len(dbars) < 10 or (has_total and day not in ok_days):
                continue
            cap = cap_by_date.get(day)
            day_hi, day_lo = max(x["high"] for x in dbars), min(x["low"] for x in dbars)
            rng = day_hi - day_lo
            if rng <= 0:
                continue
            stop_dist = max(rng * 0.3, dbars[0]["close"] * 0.004)
            i = 2
            while i < len(dbars) - 1:
                b0, b1, b2 = dbars[i], dbars[i - 1], dbars[i - 2]
                chg = (b0["close"] / b2["close"] - 1) * 100
                bar_dir = 1 if b0["close"] >= b0["open"] else -1
                if abs(chg) < 0.08 or (1 if b0["close"] >= b2["close"] else -1) != bar_dir:
                    i += 1
                    continue
                direction = bar_dir
                if direction == 1 and cap != "增仓上行":
                    i += 1
                    continue
                if direction == -1 and cap != "增仓下行":
                    i += 1
                    continue
                entry = b0["close"]
                sign = direction
                stop_p = stop_dist
                target_p = stop_dist * 2
                exit_px, reason, held = None, None, 0
                for j in range(i + 1, len(dbars)):
                    held += 1
                    lo_, hi_ = dbars[j]["low"], dbars[j]["high"]
                    against = lo_ if sign > 0 else hi_
                    favor = hi_ if sign > 0 else lo_
                    if abs(against - entry) >= stop_p:
                        exit_px, reason = entry - sign * stop_p, "stop"
                        break
                    if abs(favor - entry) >= target_p:
                        exit_px, reason = entry + sign * target_p, "target"
                        break
                if exit_px is None:
                    if i + 1 < len(dbars):
                        exit_px, reason = dbars[-1]["close"], "eod"
                        held = len(dbars) - 1 - i
                    else:
                        i += 1
                        continue
                ret = (exit_px / entry - 1) * 100 * sign
                agg["n"] += 1
                agg["win"] += 1 if ret > 0 else 0
                agg["ret_sum"] += ret
                agg["bars_held"] += held
                agg["worst"] = min(agg["worst"], ret)
                agg["best"] = max(agg["best"], ret)
                dd = "long" if sign > 0 else "short"
                agg["by_dir"][dd][0] += 1
                agg["by_dir"][dd][1] += 1 if ret > 0 else 0
                agg["by_dir"][dd][2] += ret
                i += 8   # 冷却 2 小时（8 根 15 分钟 bar）
    n = agg["n"]
    note = _sim_basis_note(basis)
    if not n:
        return {"n": 0, "basis": basis, "basis_note": note}
    bd = agg["by_dir"]
    return {
        "n": n, "win_rate": round(agg["win"] / n * 100, 1),
        "exp_pct": round(agg["ret_sum"] / n, 3),
        "avg_bars": round(agg["bars_held"] / n, 1),
        "worst": round(agg["worst"], 2), "best": round(agg["best"], 2),
        "long_n": bd["long"][0], "long_wr": round(bd["long"][1] / bd["long"][0] * 100, 1) if bd["long"][0] else None,
        "long_exp": round(bd["long"][2] / bd["long"][0], 3) if bd["long"][0] else None,
        "short_n": bd["short"][0], "short_wr": round(bd["short"][1] / bd["short"][0] * 100, 1) if bd["short"][0] else None,
        "short_exp": round(bd["short"][2] / bd["short"][0], 3) if bd["short"][0] else None,
        "basis": basis, "basis_note": note,
    }


async def _ensure_sim_bt(symbols: list) -> dict:
    key = tuple(sorted(symbols))
    loop_now = asyncio.get_event_loop().time()
    if _sim_bt_cache["key"] == key and loop_now - _sim_bt_cache["ts"] < 86400:
        return _sim_bt_cache["result"]
    mb_map, daily_map = {}, {}
    for s in symbols:
        try:
            rows = await get_minute(s, "15")
            mb = [{"datetime": str(r.get("datetime", "")), "open": float(r.get("open") or 0),
                   "high": float(r.get("high") or 0), "low": float(r.get("low") or 0),
                   "close": float(r.get("close") or 0)} for r in rows if r.get("close")]
            if len(mb) > 100:
                mb_map[s] = mb
        except Exception:
            pass
        try:    # 持仓按全品种合计（_BT_TOTALS_SINCE 起）；更早那一段只用手头已有的、不现做——最近这几个月的合计 _variety_total 现算就有
            daily_map[s] = await _daily_bars_for(s, totals=True, since=_BT_TOTALS_SINCE, build=False)
        except Exception:
            daily_map[s] = []
    result = await asyncio.to_thread(_sim_bt_run, mb_map, daily_map)
    result["universe"] = sorted(mb_map.keys())
    _sim_bt_cache.update({"key": key, "ts": loop_now if result.get("n") else loop_now - 86400 + BT_EMPTY_TTL, "result": result})
    return result


@app.get("/api/auto-sim/backtest")
async def auto_sim_backtest():
    """自动模拟信号历史回测（自选品种，24h 缓存）——策略期望的先验证据"""
    syms = sorted(set(_MONITOR["watch"]) or {"RB0", "SA0", "MA0"})[:6]
    return {"ok": True, "backtest": await _ensure_sim_bt(syms)}


@app.post("/api/auto-sim")
async def auto_sim_toggle(body: dict):
    cfg = load_config()
    cfg.setdefault("auto_sim", {})["enabled"] = bool(body.get("enabled"))
    save_config(cfg)
    return {"ok": True, "enabled": cfg["auto_sim"]["enabled"]}


# ---------------------------------------------------------------- 个人规则挖掘器（从真实交易提取模式）

def _bucket_stats(b: dict) -> dict:
    """把 _history_facts 的桶换算成和 _yuan_stats 同形状的统计（均值 / 标准误 / 胜率）。"""
    n = b["n"]
    mean = b["yuan"] / n if n else 0.0
    var = max(0.0, b["sq"] / n - mean * mean) if n else 0.0
    return {"n": n, "total": b["yuan"], "mean": mean, "se": (var / n) ** 0.5 if n > 1 else None,
            "wins": b["wins"], "win_rate": b["wins"] / n * 100 if n else 0.0}


def _stat_txt(st: dict) -> str:
    """一组金额统计的简写：54 笔均 -23 元（±41），胜率 46%"""
    return f"{st['n']} 笔均 {st['mean']:+,.0f} 元（±{2 * (st['se'] or 0):,.0f}），胜率 {st['win_rate']:.0f}%"


def _mine_rules() -> list[dict]:
    """从真实交易的完整历史里挖"统计上站得住"的模式，一律按金额。
    一条要成立：每组 ≥10 笔，且（单组）均值离 0 达 2 倍标准误，或（两组）均值差达 2 倍标准误。
    旧版本按跨品种点数、用"差 5 点""胜率差 15%"这种拍脑袋的阈值就写"显著"——原油 1 点和甲醇 1 点不是一回事，
    挖出来的"只适合做空""优势时段"没有一条站得住；而这些"规则"会直接进 AI 上下文，错一条就误导一次。"""
    trades = sorted([t for t in _load_full_trades() if t.get("source") != "auto" and t.get("status") == "closed"
                     and t.get("ts") and t.get("result_pts") is not None and _t_yuan(t) is not None], key=lambda t: t["ts"])
    if len(trades) < 30:
        return []
    rules: list[dict] = []
    Y = _t_yuan

    def _two(title_a: str, sa: dict, title_b: str, sb: dict, kind: str,
             said_bad: str, said_good: str, act_bad: str, act_good: str):
        """两组对比：差距不足 2 倍标准误就什么都不说。"""
        if sa["n"] < 10 or sb["n"] < 10 or not sa["se"] or not sb["se"]:
            return
        d = sa["mean"] - sb["mean"]
        se = (sa["se"] ** 2 + sb["se"] ** 2) ** 0.5
        if abs(d) < 2 * se:
            return
        worse = d < 0
        rules.append({"kind": kind,
                      "rule": f"{said_bad if worse else said_good}：{title_a} {_stat_txt(sa)}；{title_b} {_stat_txt(sb)}",
                      "action": act_bad if worse else act_good,
                      "evidence": f"两组均差 {d:+,.0f} 元，是标准误的 {abs(d) / se:.1f} 倍（≥2 倍才算站得住）"})

    # ① 持时
    hs = [Y(t) for t in trades if (_hold_min_of(t) or 0) < HOLD_CUT_MIN]
    hl = [Y(t) for t in trades if (_hold_min_of(t) or 0) >= HOLD_CUT_MIN]
    _two(f"持仓 {HOLD_CUT_MIN} 分钟以上", _yuan_stats(hl), f"{HOLD_CUT_MIN} 分钟以内", _yuan_stats(hs), "hold",
         f"拿过 {HOLD_CUT_MIN} 分钟的单子明显更差", f"拿过 {HOLD_CUT_MIN} 分钟的单子明显更好",
         f"{HOLD_CUT_MIN} 分钟内没按预期走出来就离场（这是从相关性得出的做法，要用之后的实盘对账验证）",
         "时间上限放宽，给单子更多时间")
    # ② 钟点（单组检验：离 0 达 2 倍标准误）
    hours: dict[int, list] = {}
    for t in trades:
        hours.setdefault(datetime.fromtimestamp(t["ts"] / 1000).hour, []).append(Y(t))
    for h, ys in sorted(hours.items()):
        st = _yuan_stats(ys)
        if st["n"] < 30 or st["t"] is None or abs(st["t"]) < 2:
            continue
        bad = st["t"] < 0
        rules.append({"kind": "hour",
                      "rule": (f"{h:02d}:00 开仓的单子{'统计上确实在亏' if bad else '统计上确实在赚'}：" + _stat_txt(st)),
                      "action": f"{h:02d}:00 能不开就不开" if bad else f"{h:02d}:00 是你唯一有统计证据的「好时段」",
                      "evidence": f"均值离 0 达 {abs(st['t']):.1f} 倍标准误（≥2 倍才算站得住）"})
    # ③ 方向
    _two("做多", _yuan_stats([Y(t) for t in trades if t.get("direction") != "short"]),
         "做空", _yuan_stats([Y(t) for t in trades if t.get("direction") == "short"]), "direction",
         "做多明显差于做空", "做多明显好于做空",
         "减少做多，或只在极强的逻辑下才做多", "这是你的优势方向，但先看样本量再下结论")
    # ④ 品种：和自己其余的全部交易比
    for s in sorted({t["symbol"] for t in trades}):
        mine = _yuan_stats([Y(t) for t in trades if t["symbol"] == s])
        if mine["n"] < 20:
            continue
        _two(s, mine, "你其余的全部交易",
             _yuan_stats([Y(t) for t in trades if t["symbol"] != s]), "symbol",
             f"{s} 明显差于你其余的交易", f"{s} 明显好于你其余的交易",
             f"{s} 已被实录风控判停——实盘先不做它", f"{s} 是你少数有统计证据的盈利品种，但别因此加仓")
    # ⑤ 亏后再开 vs 赚后再开、当日第一笔 vs 其余、叠加仓位 vs 空手（用 _history_facts 的桶）
    facts = _history_facts()
    _two("亏后 30 分钟内再开的单子", _bucket_stats(facts["reopen"]["after_loss"]),
         "赚后再开的单子", _bucket_stats(facts["reopen"]["after_win"]), "reopen",
         "亏了马上再开的单子明显更差", "亏了马上再开的单子明显更好",
         "亏损后强制冷静 30 分钟再评估", "不需要冷静期")
    _two("每个交易日开盘第一笔", _bucket_stats(facts["day"]["first"]),
         "当天其余的单子", _bucket_stats(facts["day"]["rest"]), "day_first",
         "开盘第一笔明显更差", "开盘第一笔明显更好",
         "开盘先看，别急着下第一单", "开盘第一笔不必格外谨慎")
    _two(f"手里已有 {STACK_LIMIT} 笔以上同品种同向仓时开的单子", _bucket_stats(facts["stack"]["3"]),
         "手里没有同向仓时开的单子", _bucket_stats(facts["stack"]["0"]), "stack",
         "叠加同向仓位时开的单子明显更差", "叠加同向仓位时开的单子明显更好",
         f"同品种同方向已有 {STACK_LIMIT} 笔就不再加", "不需要限制叠加")
    return rules


def _mine_context() -> str:
    """挖掘结果注入 AI 上下文：只给过了统计检验的模式，并要求教练照着数字说。"""
    rules = _mine_rules()
    if not rules:
        return ""
    lines = [f"- {r['rule']} → {r['action']}（{r['evidence']}）" for r in rules]
    return ("【从你的真实成交里挖出的、过了统计检验的模式（按金额；每组 ≥10 笔且差距 ≥2 倍标准误）。"
            "分析与建议可以引用，但只能用这里给出的数字，不要引申成别的原因】\n" + "\n".join(lines))


# ---------------------------------------------------------------- 出场质量分析

def _exit_quality() -> list[dict]:
    """出场质量：按每笔自己的收益率（(出场−入场)÷入场，带方向）分档——与品种、点值无关。
    旧版用固定点数分档（"赚 <10 点就跑"）：原油的 10 点和甲醇的 10 点不是一回事；
    还附赠"恐惧兑现""扛单"这类动机判断——成交数据里看不到动机。"""
    trades = _load_full_trades()
    closed = [t for t in trades if t.get("status") == "closed"
              and t.get("result_pts") is not None and t.get("exit") is not None and t.get("entry")]
    if not closed:
        return []
    out = []
    for t in closed:
        r = _ret_pct(t)
        if r is None:
            continue
        if r > 0:
            quality = ("小赚离场（收益率 <0.1%）" if r < 0.1
                       else "中等盈利（0.1%–0.5%）" if r < 0.5 else "拿住了利润（收益率 ≥0.5%）")
        elif r > -0.3:
            quality = "小亏离场（收益率 >-0.3%）"
        elif r > -1:
            quality = "较大亏损（-1%–-0.3%）"
        else:
            quality = "大额亏损（收益率 ≤-1%）"
        out.append({
            "symbol": t["symbol"], "direction": t["direction"],
            "result_pts": float(t["result_pts"]), "ret_pct": round(r, 3), "yuan": _t_yuan(t),
            "hold_min": t.get("hold_min") or 0, "quality": quality,
            "mood": t.get("mood") or "", "exit_mood": t.get("exit_mood") or "",
        })
    return out


@app.get("/api/mine-rules")
async def mine_rules_api():
    return {"ok": True, "rules": _mine_rules(), "exit_quality": _exit_quality()[:10]}


# ---------------------------------------------------------------- 主力席位追踪（资金偏好的实锤）

_SEAT_CACHE: dict[str, tuple[float, dict]] = {}
SEAT_TTL = 14400.0   # 盘后日更数据，4 小时缓存


async def _seat_data(symbol: str) -> dict:
    """前 20 会员席位持仓（新浪成交持仓页：多单/空单榜各 20 席，含较上日增减）。
    主力账户动向的唯一公开实据——净变化合计定多空力量，与价格背离提示诱多/诱空。
    接口口径（实测）：symbol∈{多单持仓,空单持仓}，contract=具体月份合约（用主力判定），date=交易日。"""
    out: dict = {}
    loop_now = asyncio.get_event_loop().time()
    cached = _SEAT_CACHE.get(symbol)
    if cached and loop_now - cached[0] < SEAT_TTL:
        return cached[1]
    try:
        dom = await _dominant_contract(symbol)
    except Exception:
        dom = None
    if not dom or dom in _INTL_HIST_MAP.values() or _variety_prefix(symbol) in ("IF", "IH", "IC", "IM", "T", "TF", "TS", "TL"):
        _SEAT_CACHE[symbol] = (loop_now, out)
        return out
    longs, shorts = [], []
    for back in range(5):
        day = (datetime.now() - timedelta(days=back)).strftime("%Y%m%d")
        try:
            df_l = await _call_ak_side(ak.futures_hold_pos_sina, symbol="多单持仓", contract=dom, date=day, timeout=20)
            df_s = await _call_ak_side(ak.futures_hold_pos_sina, symbol="空单持仓", contract=dom, date=day, timeout=20)
        except Exception:
            continue
        if len(df_l) and len(df_s):
            longs, shorts, out["date"] = df_l.to_dict("records"), df_s.to_dict("records"), day
            break
    if longs and shorts:
        def _sum_pos(rows, key):
            return sum(int(_num(r.get(key)) or 0) for r in rows)

        def _sum_chg(rows):
            return sum(int(_num(r.get("比上交易增减")) or 0) for r in rows)

        out["contract"] = dom
        out["long_total"], out["short_total"] = _sum_pos(longs, "多单持仓"), _sum_pos(shorts, "空单持仓")
        out["long_chg"], out["short_chg"] = _sum_chg(longs), _sum_chg(shorts)
        out["net_chg"] = out["long_chg"] - out["short_chg"]
        out["bias"] = ("多头席位增仓占优" if out["net_chg"] > 0
                       else "空头席位增仓占优" if out["net_chg"] < 0 else "席位均衡")
        out["top_long"] = [{"name": r.get("会员简称"), "pos": _num(r.get("多单持仓")),
                             "chg": _num(r.get("比上交易增减"))} for r in longs[:5]]
        out["top_short"] = [{"name": r.get("会员简称"), "pos": _num(r.get("空单持仓")),
                              "chg": _num(r.get("比上交易增减"))} for r in shorts[:5]]
    _SEAT_CACHE[symbol] = (loop_now, out)
    return out


def _seat_one(r: dict) -> str:
    c = r.get("chg")
    return f"{r.get('name', '?')} {_num(r.get('pos')) or 0:,.0f}" + (f"（{c:+,.0f}）" if c else "")


def _seat_text(sym: str, s: dict, day_chg_pct: Optional[float] = None) -> str:
    """席位读数注入文本（含价仓背离提示）"""
    if not s or s.get("long_total") is None:
        return ""
    lines = [
        f"- 前20席位：多单 {s['long_total']:,}（较上日 {s['long_chg']:+,}）/ 空单 {s['short_total']:,}（较上日 {s['short_chg']:+,}）→ {s.get('bias')}",
        f"- 多头榜：{'、'.join(_seat_one(r) for r in (s.get('top_long') or [])[:3])}",
        f"- 空头榜：{'、'.join(_seat_one(r) for r in (s.get('top_short') or [])[:3])}",
    ]
    net = s.get("net_chg") or 0
    if day_chg_pct is not None and abs(day_chg_pct) >= 0.3:
        if day_chg_pct > 0 and net < 0:
            lines.append(f"- ⚠ 价仓背离：今日涨 {day_chg_pct:+.2f}% 但席位净变化 {net:+,}——上涨缺乏席位支持，警惕诱多（拉高为出货）")
        elif day_chg_pct < 0 and net > 0:
            lines.append(f"- ⚠ 价仓背离：今日跌 {day_chg_pct:+.2f}% 但席位净变化 {net:+,}——下跌或由散户踩踏造成，警惕诱空（洗盘）")
    return (f"【{sym}（{s.get('contract', '')}）主力席位动向（{s.get('date', '')} 盘后，前 20 会员——"
            f"席位是主力账户的脚印，净变化定多空力量）】\n" + "\n".join(lines))


async def _seat_blk(symbol: str, day_chg_pct: Optional[float] = None) -> str:
    """席位注入块（AI 体检/快评用）：缓存优先快速返回，冷启动 8 秒超时跳过——
    盘后日更数据不值得为它拖慢 AI 响应（下一轮调用自然有缓存）"""
    try:
        loop_now = asyncio.get_event_loop().time()
        cached = _SEAT_CACHE.get(symbol)
        if cached and cached[1]:
            return _seat_text(symbol, cached[1], day_chg_pct)
        # 冷启动：限时拉取
        try:
            data = await asyncio.wait_for(_seat_data(symbol), timeout=8)
            return _seat_text(symbol, data, day_chg_pct)
        except (asyncio.TimeoutError, Exception):
            return ""
    except Exception:
        return ""


async def fetch_quote(symbol: str) -> dict:
    """单合约实时行情（带 5 秒缓存）。国际品种从实时快照组装。"""
    symbol = symbol.strip().upper()
    loop_now = asyncio.get_event_loop().time()
    cached = _quote_cache.get(symbol)
    if cached and loop_now - cached[0] < QUOTE_TTL:
        return cached[1]

    if symbol in INTL_SYMBOLS:
        await fetch_intl()
        it = _intl_cache.get("by_sym", {}).get(symbol, {})
        if it.get("last") is None:
            raise HTTPException(status_code=502, detail="国际品种行情获取失败")
        name = it.get("name", "")
        quote = {
            "symbol": symbol,
            "name": name,
            "exchange": "INTL",
            "time": it.get("time", ""),
            "last": it.get("last"),
            "open": it.get("open"),
            "high": it.get("high"),
            "low": it.get("low"),
            "prev_settle": it.get("prev_settle"),
            "change": it.get("chg"),
            "change_pct": it.get("chg_pct"),
            "volume": None,
            "position": None,
            "bid": None, "ask": None, "bid_vol": None, "ask_vol": None,
            "digits": 2,
        }
        _quote_cache[symbol] = (loop_now, quote)
        return quote

    # 国内商品期货：优先走新浪 hq 快路径（~0.2s、不占 V8 线程），失败退回 akshare。
    # 行情、分钟线、日线一律用同一个连续合约（symbol 本身，新浪按持仓量映射）。以前行情按成交量另挑一个主力月份合约，而分钟线 / 日线
    # 还是连续合约——换月那几周两边不是同一个合约：2026-12-11 的 PTA，行情是 TA2701（成交量最大），分钟线是 TA2703（持仓量最大），
    # 差 100 多个点，分时图的昨结线和最新价都飘在价格线外面；原油那天盘中还从 SC2701 换成 SC2702，行情凭空跳了 10 个点。
    # 安卓版一直用的就是连续合约，两边现在一致。席位数据要具体月份，查的是连续合约背后那一个（见 _dominant_contract）
    if market_of(symbol) != "CFFEX":
        try:
            hq = await _hq_quote(symbol)
            if hq:
                _quote_cache[symbol] = (loop_now, hq)
                return hq
        except Exception:
            pass

    try:
        df = await call_ak(ak.futures_zh_spot, symbol=symbol, market=market_of(symbol), adjust="0")
        row = df.iloc[0].to_dict()
    except Exception as e:
        stale = _quote_cache.get(symbol)
        if stale and stale[1].get("last") is not None:
            q = dict(stale[1])
            q["stale"] = True
            q["time"] = (q.get("time") or "") + "（延迟）"
            return q
        return {"symbol": symbol, "error": f"行情获取失败：{e}"}

    directory = await get_directory(max_age=3600)
    info = directory.get(symbol, {})
    last = _num(row.get("current_price"))
    prev_settle = _num(row.get("last_settle_price")) or _num(row.get("last_close"))
    if last is not None and prev_settle is None:
        try:
            daily = await get_daily(symbol)
            today = datetime.now().strftime("%Y-%m-%d")
            prev_rows = [d for d in daily if str(d.get("date")) < today]
            if prev_rows:
                prev_settle = _num(prev_rows[-1].get("settle")) or _num(prev_rows[-1].get("close"))
        except Exception:
            pass
    change = round(last - prev_settle, 2) if last is not None and prev_settle else None
    change_pct = round(change / prev_settle * 100, 2) if change is not None and prev_settle else None
    quote = {
        "symbol": symbol,
        "name": info.get("name", str(row.get("symbol", ""))),
        "exchange": info.get("exchange", "CFFEX" if market_of(symbol) == "CFFEX" else ""),
        "time": _fmt_time(row.get("time", "")),
        "last": last,
        "open": _num(row.get("open")),
        "high": _num(row.get("high")),
        "low": _num(row.get("low")),
        "prev_settle": prev_settle,
        "change": change,
        "change_pct": change_pct,
        "volume": _num(row.get("volume")),
        "position": _num(row.get("hold")),
        "bid": _num(row.get("bid_price")),
        "ask": _num(row.get("ask_price")),
        "bid_vol": _num(row.get("buy_vol")),
        "ask_vol": _num(row.get("sell_vol")),
        "digits": 1,
    }
    _quote_cache[symbol] = (loop_now, quote)
    return quote


# ---------------------------------------------------------------- API：行情

# 核心品种池（应用户要求）：必须保留清单（玻璃/纯碱/豆粕/菜粕/玉米/PVC/螺纹/甲醇/PTA/原油/黄金/白银/豆一）
# + 铁矿/白糖/豆油；四个板块的品种全集一律以此为准（Core16）
CORE_VARIETIES = ["RB", "MA", "SA", "TA", "M", "RM", "C", "A", "V", "FG",
                  "AG", "AU", "SC", "I", "SR", "Y"]
_CORE_SET = set(CORE_VARIETIES)


@app.get("/api/main-list")
async def main_list():
    """品种目录（Core16）。新浪目录源限流时用静态内置清单兜底——
    名称/代码/拼音/交易所全部预置，搜索添加永不因数据源故障瘫痪。"""
    try:
        directory = await get_directory()
    except Exception:
        directory = {}
    items = [
        {
            "symbol": sym,
            "name": v["name"],
            "exchange": v["exchange"],
            "py": _py_initials(v["name"]),
            "pyf": _py_full(v["name"]),
        }
        for sym, v in sorted(directory.items())
        if _variety_prefix(sym) in _CORE_SET
    ]
    if not items:
        # 静态兜底：名称/代码/拼音/交易所写死，目录源挂了也能搜能加
        _STATIC_CORE = {
            "A0": ("豆一", "DCE"), "AG0": ("白银", "SHFE"), "AU0": ("黄金", "SHFE"),
            "C0": ("玉米", "DCE"), "FG0": ("玻璃", "CZCE"), "I0": ("铁矿石", "DCE"),
            "M0": ("豆粕", "DCE"), "MA0": ("甲醇", "CZCE"), "RB0": ("螺纹钢", "SHFE"),
            "RM0": ("菜粕", "CZCE"), "SA0": ("纯碱", "CZCE"), "SC0": ("原油", "INE"),
            "SR0": ("白糖", "CZCE"), "TA0": ("PTA", "CZCE"), "V0": ("PVC", "DCE"),
            "Y0": ("豆油", "DCE"),
        }
        items = [
            {"symbol": sym, "name": nm, "exchange": ex,
             "py": _py_initials(nm), "pyf": _py_full(nm)}
            for sym, (nm, ex) in sorted(_STATIC_CORE.items())
        ]
    return {"ok": True, "items": items}


@app.get("/api/watchlist")
async def watchlist(symbols: str = ""):
    """自选行情。symbols 为空时用后端 watch（THS 自动同步的数据源）。
    ★ 不再让前端覆盖 _MONITOR["watch"]——THS 扫描是唯一更新入口。"""
    if symbols.strip():
        syms = [s.strip().upper() for s in symbols.split(",") if s.strip()][:30]
        # 前端传了 symbols 时只查行情，不覆盖 watch（THS 是数据源）
    else:
        syms = sorted(_MONITOR["watch"])[:30]  # 用后端 watch（THS 同步）
    quotes = await asyncio.gather(*(fetch_quote(s) for s in syms))
    # ★ THS 名称覆盖：优先内存，兜底 config 持久化（THS 关闭后名称不丢）
    sym_map = THS_SYNC.get("symbol_map") or {}
    if not sym_map:
        try:
            sym_map = load_config().get("ths_symbol_map") or {}
        except Exception:
            pass
    out = []
    for q in quotes:
        if not q or q.get("error"):
            out.append(q)
            continue
        sym = q.get("symbol", "")
        mapping = sym_map.get(sym)
        if mapping:
            q = dict(q)
            q["name"] = mapping.get("ths_name", q.get("name", ""))
            q["ths_code"] = mapping.get("ths_code", "")
        out.append(q)
    return {
        "ok": True,
        "ts": int(datetime.now().timestamp() * 1000),
        "market_open": is_trading_time(),
        "quotes": out,
    }


@app.get("/api/daily/{symbol}")
async def daily(symbol: str, limit: int = 90):
    try:
        records = (await get_daily(symbol))[-limit:]
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"日线数据获取失败：{e}")
    items = [
        {
            "date": str(r.get("date", "")),
            "open": _num(r.get("open")),
            "high": _num(r.get("high")),
            "low": _num(r.get("low")),
            "close": _num(r.get("close")),
            "volume": _num(r.get("volume")),
            "position": _num(r.get("hold")),
        }
        for r in records
    ]
    return {"ok": True, "items": items}


@app.get("/api/intraday/{symbol}")
async def intraday(symbol: str):
    """当日分时走势：1 分钟线重建当前交易时段（含昨夜夜盘），附均价线与昨结基准"""
    symbol = symbol.strip().upper()
    try:
        rows = await get_minute(symbol, "1")  # 30 秒缓存
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"分钟数据获取失败：{e}")
    now = datetime.now()
    today = now.strftime("%Y-%m-%d")

    # 重建当前交易时段：锚定数据中最近一次夜盘开盘（首根 21 点档 K 线——其前一根必不属于夜盘）。
    # 顺带覆盖周一边界（周一夜盘=周五 21:00，按日历找"昨日≥20点"会漏）与非夜盘品种（回退当日）。
    start_idx = None
    for i in range(len(rows) - 1, 0, -1):
        if rows[i]["datetime"][11:13] == "21" and rows[i - 1]["datetime"][11:13] != "21":
            start_idx = i
            break
    if start_idx is not None and len(rows) - start_idx > 700:  # 锚到异常久远，退回日历逻辑
        start_idx = None
    if start_idx is None:
        todays = [r for r in rows if r["datetime"][:10] == today] or rows[-240:]
    else:
        todays = rows[start_idx:]
    quote = None
    try:
        quote = await fetch_quote(symbol)
    except Exception:
        pass
    prev_settle = (quote or {}).get("prev_settle")
    items, cv, cvol = [], 0.0, 0.0
    for r in todays:
        c = float(r.get("close") or 0)
        if c <= 0:
            continue
        v = float(r.get("volume") or 0)
        cv += c * v
        cvol += v
        items.append({"t": r["datetime"][11:16], "p": c, "a": round(cv / cvol, 2) if cvol else c})
    return {
        "ok": True, "symbol": symbol, "name": (quote or {}).get("name", ""),
        "prev_settle": prev_settle, "last": (quote or {}).get("last"),
        "time": (quote or {}).get("time", ""), "count": len(items), "items": items,
    }


@app.get("/api/intl")
async def intl(force: int = 0):
    """国际盘快照：WTI / 布伦特 / 黄金 / 美元指数（大势参考锚）"""
    items = await fetch_intl(force=bool(force))
    return {"ok": True, "items": items}


# ---------------------------------------------------------------- 心理博弈引擎（数据组装 + 缓存）

async def psych_snapshot(symbol: str, force: bool = False) -> dict:
    """四方心理博弈全景快照（psychology.analyze 的异步包装：拉数据 + 缓存）"""
    symbol = symbol.strip().upper()
    loop_now = asyncio.get_event_loop().time()
    cached = _psych_cache.get(symbol)
    ttl = PSYCH_TTL if is_trading_time() else PSYCH_TTL_CLOSED
    if not force and cached and loop_now - cached[0] < ttl:
        return cached[1]

    quote = await fetch_quote(symbol)
    daily = await get_daily(symbol)
    minute = []
    if symbol not in INTL_SYMBOLS:
        try:
            minute = await get_minute(symbol, "1")
        except Exception:
            minute = []
    # 名称用行情里的品种名（「甲醇」），和手机版一个样。以前取目录里的「甲醇连续」：读数早就不只是主连的了——持仓、成交按全品种
    # 所有月份合约加起来，价格按主力合约自己的日线。目录接口也不用在这里等了（它限流时快照照样能算）
    name = quote.get("name") or _PREFIX_CN.get(_variety_prefix(symbol), "") or symbol
    # 供需温度计与席位追踪（与行情数据并行拉取；侧路缓存不阻塞）
    try:
        fund = await _variety_fundamentals(symbol)
    except Exception:
        fund = {}
    # 主力合约（连续合约背后那个月份合约）自己的日线：价格的读数按它算——主连的日线在每次换月处接着两个合约的价差
    # （2026-12-13 数过 48 个品种 220 个交易日里的 372 次换月，换月后 5 天里「5 日涨跌」和合约自己的平均差 2.3 个点，
    # 见 psychology.analyze）。认不出主力合约、它的日线取不到，都当没有，引擎照旧按主连算
    own, dom, tot = None, None, None
    if symbol not in INTL_SYMBOLS:
        try:
            dom = await _dominant_contract(symbol)
            if dom:
                own = await get_daily(dom)
                # 它的日线比主连的还短一截（收盘后「今天这一根」出来的时候来回摇摆：主连那根是接回来的，它的还没拿到）：马上再取一次看
                if own and daily and str(own[-1].get("date"))[:10] < str(daily[-1].get("date"))[:10]:
                    own = await _refetch_daily(dom)
        except Exception:
            own = None
        # 全品种合计（所有月份合约的持仓、成交加起来）：持仓、成交的读数按它算（_variety_total）；取不到当没有
        try:
            tot = await _variety_total(symbol, daily)
        except Exception:
            tot = None
        if tot is None:
            # 今天这一根出来了、各月份合约的还没到齐：当它还没出来，读数接着按上一版合计算（_hold_today_bar）
            try:
                daily, own, tot = await _hold_today_bar(symbol, quote, daily, own)
            except Exception:
                pass
    # 持仓第二大的那个月份合约的分钟线：日内的八状态、15 分钟持仓按「主力 + 它」两个合约算（psychology.analyze 的 minute2）——
    # 换月的时候主力往次主力移仓，只看主力自己的会把移仓读成「减仓」。取不到当没有，引擎照旧只看主力合约自己的
    minute2 = None
    if minute and tot and tot.get("next_code") and (tot.get("next_share") or 0) >= _SECOND_MIN_SHARE:
        try:
            minute2 = await get_minute(tot["next_code"], "1")
        except Exception:
            minute2 = None
    snap = psy.analyze(symbol, name, quote, daily, minute, fund=fund, own_daily=own, tot=tot, minute2=minute2)
    snap["contract"] = dom if own else None
    snap["fundamentals"] = fund
    try:
        snap["seats"] = await _seat_data(symbol)
    except Exception:
        snap["seats"] = {}
    # 外盘锚：方向研判第 ⑤ 票读 snap["intl_anchor"]，以前没有谁往快照上挂——原油、黄金这一票在电脑版一直没投过（手机版 ensureSnap 一直在挂）。
    # 只给用得上的品种挂（_INTL_MAP），fetch_intl 自己有 30 秒缓存
    if symbol in _INTL_MAP:
        try:
            snap["intl_anchor"] = await fetch_intl()
        except Exception:
            snap["intl_anchor"] = []
    snap["ts"] = int(datetime.now().timestamp() * 1000)
    _psych_cache[symbol] = (loop_now, snap)
    return snap


@app.get("/api/psych/{symbol}")
async def psych_api(symbol: str, force: int = 0):
    sym = symbol.strip().upper()
    try:
        snap = await psych_snapshot(sym, force=bool(force))
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"心理博弈快照计算失败：{e}")
    return {"ok": True, "variety_profile": _variety_profile(sym), **snap}


_hot_cache: dict = {"ts": 0.0, "items": []}
HOT_TTL = 300.0
_CFFEX_PAT = re.compile(r"^(IF|IH|IC|IM|T|TF|TS|TL)\d*$")


@app.get("/api/hot-rank")
async def hot_rank():
    """全市场成交量热度榜（散户追热点入口的可视化 + 拥挤警示）。
    品种全集用静态 _PREFIX_CN 构建（目录源限流时也能工作）；CFFEX 布局不同且热度语义无关，剔除。"""
    loop_now = asyncio.get_event_loop().time()
    if loop_now - _hot_cache["ts"] > HOT_TTL:
        items = []
        try:
            try:
                directory = await get_directory(3600)
            except Exception:
                directory = {}
            syms = [p + "0" for p in CORE_VARIETIES]
            for i in range(0, len(syms), 20):
                batch = syms[i:i + 20]
                # 坑（v1 教训）：httpx params 会把逗号编码成 %2C 被新浪拒绝——必须原始 URL 拼接
                url = "https://hq.sinajs.cn/?list=" + ",".join("nf_" + s for s in batch)
                r = await _hq_client().get(url, headers={"Referer": "https://finance.sina.com.cn"})
                txt = r.content.decode("gbk", errors="replace")
                for m in re.finditer(r'hq_str_nf_([A-Za-z0-9]+)="([^"]*)"', txt):
                    sym, payload = m.group(1), m.group(2)
                    f = payload.split(",")
                    if len(f) < 15:
                        continue
                    try:
                        last, prev = float(f[8]), float(f[10])
                        vol, pos = float(f[14]), float(f[13])
                    except (ValueError, IndexError):
                        continue
                    if last <= 0 or prev <= 0 or vol <= 0:
                        continue
                    pfx = sym[:-1] if sym.endswith("0") else sym[:2] if len(sym) > 2 else sym
                    name = (directory.get(sym, {}) or {}).get("name") or _PREFIX_CN.get(pfx, sym)
                    items.append({"symbol": sym, "name": name,
                                  "last": last, "change_pct": round((last / prev - 1) * 100, 2),
                                  "volume": vol, "position": pos})
            items.sort(key=lambda x: x["volume"], reverse=True)
            _hot_cache["items"] = items[:10]
        except Exception:
            pass
        _hot_cache["ts"] = loop_now
    return {"ok": True, "items": _hot_cache["items"]}


# ---------------------------------------------------------------- 品种背景知识 + 外盘联动

VARIETY_PROFILE = {
    # 品种档案 2.0：核心矛盾｜季节性｜散户死法｜跟踪数据（散户高频与成交量靠前品种全覆盖）
    "RB": "螺纹钢｜核心矛盾：地产基建开工与专项债定需求，粗钢压产与电炉利润定供给，成本看铁矿焦煤｜季节性：旺季 3-4 月/9-10 月，冬储 12-1 月｜散户死法：旺季预期证伪还扛多（金九银十常落空）；追夜盘情绪高开｜跟踪：表观需求周度、钢厂与社会库存、铁水产量｜资金画像：产业资金与量化主导，散户参与度全市场第一（情绪风向标），夜盘博弈激烈｜需求变化：地产时代谢幕，需求重心向基建/制造业用钢与出口转移",
    "HC": "热卷｜核心矛盾：制造业与出口（机电/汽车/家电）定需求，卷螺价差反映需求切换与转产｜季节性：制造业旺季 3-4/9-11 月｜散户死法：把卷螺差赌成方向单；出口退税政策变动时追单｜跟踪：出口接单、制造业 PMI、卷螺差",
    "I": "铁矿石｜核心矛盾：澳巴发运与天气定供给，钢厂铁水与补库定需求；宏观定价属性全商品最强｜季节性：钢厂春季补库 2-4 月、年末冲量｜散户死法：逆宏观周期抄底（下跌趋势里接刀）；把政策限产预期当现实｜跟踪：港口库存、钢厂可用天数、发运量、铁水｜资金画像：宏观对冲基金+产业，唯一准金融化的黑色品种，夜盘持仓最重｜需求变化：铁水见顶预期与废钢替代是长期需求下移主线",
    "J": "焦炭｜核心矛盾：钢厂焦炭库存与焦煤成本夹击，焦企利润决定提降提涨节奏｜季节性：跟随钢厂补库｜散户死法：把焦企亏损当止跌理由（亏损可以亏很久）；追提涨提降落地后的滞后行情｜跟踪：焦企开工与库存、钢厂库存、吨焦利润",
    "JM": "焦煤｜核心矛盾：蒙煤进口量与国内安监定供给，钢厂铁水定需求；供给端政策扰动大｜季节性：冬储 11-1 月、安监多发期｜散户死法：安监消息追高接盘（消息落地即高点）；空头趋势里抄底｜跟踪：蒙煤通关车数、钢厂焦煤库存、口岸库存",
    "CU": "铜｜核心矛盾：全球宏观定价（美元/中美 PMI），矿端紧张与冶炼加工费约束供给，需求看电网/新能源/地产｜季节性：金三银四、金九银十，旺季累库转去库节点｜散户死法：宏观事件（议息/非农）夜盘追单吃跳空；逆 LME 挤仓方向｜跟踪：三大交易所库存、TC 加工费、洋山溢价｜资金画像：宏观基金+境外资金（伦沪联动），产业套保成熟，挤仓行情记忆深｜需求变化：电网投资与新能源用铜是长期增量，地产链拖累边际",
    "AL": "铝｜核心矛盾：电解铝产能天花板与氧化铝成本定供给，地产/汽车/光伏定需求｜季节性：淡旺季跟随下游｜散户死法：把产能天花板当只涨不跌；忽略氧化铝成本塌陷带来的成本下移｜跟踪：社会库存、氧化铝价格、铝棒加工费",
    "ZN": "锌｜核心矛盾：矿端加工费与冶炼开工定供给，基建（镀锌）定需求｜季节性：基建订单旺季｜散户死法：小品种流动性陷阱——重仓隔夜吃跳空；把锌当铜做宏观单｜跟踪：TC 加工费、社会库存、镀锌开工",
    "AU": "黄金｜核心矛盾：实际利率与美元定价核心，避险与央行购金驱动；国内溢价反映消费与配置需求｜季节性：无强季节性，事件驱动（议息/非农/CPI）｜散户死法：议息夜追单吃双向扫损；涨多了摸顶空「太贵了」｜跟踪：美国实际利率、非农/CPI、央行购金、内外价差｜资金画像：央行/机构配置盘+避险资金，散户跟趋势，事件驱动剧烈｜需求变化：全球央行购金是结构性增量，实际利率定方向",
    "AG": "白银｜核心矛盾：金融属性同黄金+光伏工业属性；波动约为黄金两倍、保证金最易爆的品种之一｜季节性：光伏排产季工业需求｜散户死法：用黄金仓位做白银（等效杠杆翻倍）；震荡期来回双打｜跟踪：金银比、光伏排产、COMEX 持仓｜资金画像：投机资金占比高，波动放大器，散户爆仓重灾区｜需求变化：光伏银浆是工业增量，金银比反映衰退交易",
    "SC": "原油｜核心矛盾：OPEC+产量政策、地缘（中东/俄乌）、全球需求三因子；国内 SC 另受仓单与运费影响｜季节性：夏季出行旺季、冬季取暖｜散户死法：地缘冲突高开追多（利多兑现即回落）；隔夜跳空扛单｜跟踪：EIA 库存、月差结构、OPEC+会议｜资金画像：产业套保+宏观对冲，地缘事件资金进出场剧烈｜需求变化：电动化长期利空油价，供给端 OPEC 纪律是唯一支撑",
    "FU": "燃料油｜核心矛盾：跟随原油，发电与航运需求（低硫）季节性明显｜季节性：中东夏季发电、船燃旺季｜散户死法：当原油影子做却吃了更大的价差波动；lu-fu 价差赌成方向单｜跟踪：新加坡库存、原油、高低硫价差",
    "BU": "沥青｜核心矛盾：原油成本+道路施工需求（专项债资金落地节奏）｜季节性：施工旺季 5-10 月，冬储 12-2 月｜散户死法：淡季炒旺季预期过早在高位埋伏；把原油驱动当自身需求好转｜跟踪：炼厂开工与社会库存、天气、专项债发行",
    "M": "豆粕｜核心矛盾：美豆/南美产量与天气定大方向，进口到港与油厂开机定国内节奏，生猪存栏定需求底｜季节性：美豆天气市 6-8 月、南美收获 3-5 月｜散户死法：USDA 报告夜追单吃跳空；把到港延迟当趋势反转｜跟踪：USDA 报告、油厂开机与库存、到港量、生猪存栏｜资金画像：产业油厂套保+天气市投机资金，报告夜波动最剧烈｜需求变化：生猪存栏周期定饲料需求底，豆粕减量替代政策扰动",
    "RM": "菜粕｜核心矛盾：与豆粕高度联动（蛋白替代），水产养殖定自身弹性｜季节性：水产旺季 5-9 月需求最佳｜散户死法：菜豆价差逆势重仓；淡季赌旺季预期提前接飞刀｜跟踪：豆粕、水产投苗、菜籽进口",
    "Y": "豆油｜核心矛盾：大豆供给（南美/北美）与油厂开机定供给，餐饮与生柴定需求；油脂三兄弟联动｜季节性：节假日备货（中秋春节前）、棕榈减产季共振｜散户死法：油脂间价差赌成方向单；报告后追单｜跟踪：油厂库存、豆棕价差、生柴政策",
    "P": "棕榈油｜核心矛盾：马来印尼产地库存（MPOB）与生柴政策（B40 等）定供给，豆油替代与进口利润定国内｜季节性：产地减产季 11-2 月、增产季 3-10 月｜散户死法：MPOB 报告夜追单；逆产地季节性做多｜跟踪：MPOB 月报、产地降雨、进口利润、豆棕价差｜资金画像：外资+产业，MPOB 数据夜是主战场｜需求变化：生柴政策（B40）是最大变量，食用需求刚性",
    "OI": "菜油｜核心矛盾：跟随油脂板块，加拿大菜籽供给与国内进口为边际变量｜季节性：节前备货｜散户死法：三油联动时仓位叠加（隐性杠杆）；把技术反弹当反转｜跟踪：加菜籽产量、菜油库存、豆棕走势",
    "TA": "PTA｜核心矛盾：油价成本+PX 供给+聚酯需求三方拉锯；加工费与开工率是核心温度计｜季节性：聚酯旺季金三银四/金九银十，夏季检修｜散户死法：加工费归零还抄底（亏损可以持续很久）；聚酯旺季预期证伪扛多｜跟踪：PTA 加工费、聚酯开工与库存、PX 价格｜资金画像：产业资金为主，加工费定多空，聚酯链联动紧密｜需求变化：瓶片出口增量对冲纺服内需疲弱",
    "EG": "乙二醇｜核心矛盾：油煤双路线成本博弈，港口库存与聚酯需求定节奏｜季节性：聚酯旺季、煤制冬季成本支撑｜散户死法：港口库存拐点赌方向（数据滞后）；把煤价波动当趋势｜跟踪：港口库存、聚酯开工、煤价",
    "MA": "甲醇｜核心矛盾：煤炭成本+港口库存+下游（MTO/传统化工）需求三方角力；内地-港口价差反映区域平衡｜季节性：冬季气头限产 11-2 月、春检 3-5 月｜散户死法：MTO 装置停车利空当利多炒；港口累库周期抄底｜跟踪：港口库存、MTO 开工、煤价、内地-港口价差｜资金画像：散户最爱的化工品种（保证金低、故事多），港口库存博弈激烈｜需求变化：MTO 装置动态定边际，传统需求（醋酸甲醛）平稳",
    "FG": "玻璃｜核心矛盾：地产竣工链条定需求（日熔量定供给），纯碱成本联动；沙河产销是温度计｜季节性：旺季 3-4/9-10 月（竣工），冷修季供给收缩｜散户死法：地产竣工下滑大趋势里反复抄底；产销率单日波动当趋势｜跟踪：日熔量、沙河产销与库存、地产竣工数据｜资金画像：产业资金+游资，产销日度数据博弈｜需求变化：竣工下行是长期主旋律，光伏玻璃是唯一对冲",
    "SA": "纯碱｜核心矛盾：光伏与浮法玻璃日熔量定需求，天然碱新产能投放定供给远期；供给过剩是中期主基调｜季节性：玻璃备货旺季联动｜散户死法：把远期过剩预期当现货崩塌追空到底；光伏点火消息高开追多（利好兑现即高点）｜跟踪：碱厂开工与库存、玻璃日熔量、重质-轻质价差、新产能投放节奏｜资金画像：散户拥挤度最高的化工品之一，光伏点火/冷修消息即行情｜需求变化：天然碱新产能重塑供给格局，光伏玻璃日熔量定需求边际",
    "L": "塑料（LLDPE）｜核心矛盾：油价成本+煤价，农膜需求季节性与检修定节奏｜季节性：农膜旺季 3-4/9-10 月｜散户死法：旺季预期提前透支后接盘；把库存周度波动当趋势｜跟踪：两油库存、农膜开工、检修计划",
    "PP": "聚丙烯｜核心矛盾：油价煤价成本+新产能投放压力+下游（汽车/家电/包装）需求｜季节性：下游旺季 3-4/9-11 月｜散户死法：产能投放大年逆势做多；拉丝-共聚价差赌方向｜跟踪：拉丝排产比例、下游开工、新装置投产",
    "V": "PVC｜核心矛盾：地产竣工与管材需求（地产相关度最高化工品），电石成本，出口打开与否｜季节性：金三银四/金九银十｜散户死法：地产政策消息高开追多（一日游行情常见）；出口消息当趋势｜跟踪：电石价格、社会库存、上游开工、出口签单｜资金画像：产业资金重仓，地产政策消息即行情（政策敏感第一）｜需求变化：地产竣工持续下探，管材需求萎缩是主旋律，出口是边际变量",
    "EB": "苯乙烯｜核心矛盾：纯苯成本+下游（EPS/PS/ABS）需求，港口库存定节奏；波动剧烈的小品种｜季节性：下游开工旺季｜散户死法：纯苯-苯乙烯价差逆势重仓；隔夜跳空重仓扛单（波动仅次于白银）｜跟踪：纯苯价格、港口库存、下游开工",
    "UR": "尿素｜核心矛盾：煤价成本+农需（季节性脉冲）+出口政策（法检）+固定床利润｜季节性：农需旺季 3-6 月（返青/追肥）、9-10 月；夏季检修｜散户死法：农需旺季前高位埋伏（预期早兑现）；出口消息追高一日游｜跟踪：企业预收订单、日产量、煤价、出口法检",
    "PG": "液化气（LPG）｜核心矛盾：原油成本+燃烧需求（民用冬季）+化工需求（PDH 装置）｜季节性：民用旺季 11-2 月｜散户死法：旺季炒预期过早在夏季埋伏多单；PDH 检修利空当利多｜跟踪：原油、PDH 开工与利润、码头库存、气温",
    "SP": "纸浆｜核心矛盾：外盘报价（芬兰/智利/加拿大）定成本，下游纸厂开工与文化纸需求定国内｜季节性：教材招标季 3-4 月、纸厂旺季｜散户死法：外盘提价落地追多（预期兑现即高点）；纸厂刚需疲弱期抄底｜跟踪：外盘银星报价、港口库存、纸厂开工与成品纸库存",
    "RU": "橡胶｜核心矛盾：主产国（泰国印尼）天气与割胶量定供给，轮胎与重卡（基建物流）定需求；合成胶与原油联动｜季节性：开割季 4 月起供给回升、停割季 11-2 月；雨季割胶受阻利多｜散户死法：低价=便宜的历史锚定（可以从 13000 跌到 9000 再到 6000）；停割季利多兑现追高｜跟踪：泰国原料价格、港口库存、轮胎开工、重卡销量",
    "C": "玉米｜核心矛盾：临储政策与进口替代（小麦/高粱大麦）、饲用与深加工需求；丰产年供给压力大｜季节性：新粮上市 10-11 月压力、春节备货｜散户死法：收获季抛压中抄底「跌不动了」；政策收购传闻追高｜跟踪：小麦-玉米价差、深加工开机、北港库存、进口量",
    "CF": "棉花｜核心矛盾：种植面积与天气（新疆）定供给，纺织订单与内需定需求；抛储与进口配额调节｜季节性：金三银四/金九银十纺织旺季、新棉上市 10 月｜散户死法：把天气炒作当趋势主升；旺季订单不及预期扛多｜跟踪：新疆收购价、纱厂开机、纺企棉纱库存、抛储",
    "SR": "白糖｜核心矛盾：国内产量与进口配额定供给，巴西印度泰国榨季与原油（乙醇）定国际价｜季节性：榨季 10-4 月供给压力、夏季消费旺季 5-9 月｜散户死法：配额外进口利润打开还逆势做多内外价差收敛；榨季抛压中抄底｜跟踪：巴西压榨进度（UNICA）、进口利润、现货成交",
    "JD": "鸡蛋｜核心矛盾：在产蛋鸡存栏定供给（滞后 4-5 个月的补栏决策），饲料（豆粕玉米）成本+季节性需求｜季节性：中秋/春节备货 8-9/12 月最强，梅雨季 6-7 月最弱｜散户死法：现货涨价追多期货（期货早定价）；补栏数据滞后性被忽视赌错周期｜跟踪：在产蛋鸡存栏、蛋鸡苗补栏、淘汰鸡价格、现货价",
    "LH": "生猪｜核心矛盾：能繁母猪存栏（领先 10 个月）定供给，消费旺季与冻品定需求；产能去化是长期故事｜季节性：冬季腌腊/春节消费旺季 12-1 月，消费淡季 4-6 月｜散户死法：现货涨期货追多（升水结构下双杀）；产能去化预期反复埋伏被时间损耗｜跟踪：能繁母猪存栏、仔猪价格、出栏均重、屠宰量",
    "AP": "苹果｜核心矛盾：产区天气与坐果定产量预期（四月花期定全年），库存去化定现货节奏；交割标准影响盘面｜季节性：花期天气市 4-5 月、收获季 10-11 月、节假日消费｜散户死法：天气炒作隔夜跳空追单；仓单成本逻辑与市场情绪背离时硬扛｜跟踪：产区天气、库容比与去库速度、优果率、交割成本",
    "EC": "集运欧线｜核心矛盾：班轮公司运力部署与停航定供给，欧洲补库与红海地缘定需求；运价指数（SCFI）锚定｜季节性：旺季 7-10 月（圣诞备货）、长协签约季｜散户死法：地缘缓和/恶化事件追单吃极端波动（涨跌停最频繁品种）；不看 SCFI 现货锚乱猜｜跟踪：SCFI 欧线即期价、停航计划、红海局势、舱位利用率",
    "SI": "工业硅｜核心矛盾：西南水电成本与丰枯季定供给，多晶硅（光伏）与有机硅定需求；产能过剩压制长期价格｜季节性：西南丰水期 6-10 月成本下移、枯水期成本抬升｜散户死法：枯水期成本支撑做多忽视需求塌陷；把光伏排产当唯一驱动｜跟踪：西南电价、多晶硅产量与库存、厂库",
    "AO": "氧化铝｜核心矛盾：铝土矿供给（几内亚发运/国产矿）定成本核心，电解铝产能定需求；矿石紧张与宽松切换时波动极端｜季节性：矿山雨季扰动、采暖季限产｜散户死法：矿石危机炒作末端追多（波动顶部特征）；把成本坍塌当利空出尽抄底｜跟踪：几内亚发运、国产矿价格、氧化铝库存、电解铝运行产能",
    "PX": "对二甲苯｜核心矛盾：亚洲 PX 供需与调油需求（汽油旺季分流芳烃）定外盘，国内新产能投放定长期；PTA 成本锚｜季节性：调油旺季 5-8 月（美汽油季）、亚洲检修春｜散户死法：调油故事高潮追多（故事兑现即顶部）；忽视 PTA 需求疲弱只看原油｜跟踪：PXN 加工差、亚洲 PX 开工、美汽油裂解价差、PTA 开工",
    "SS": "不锈钢｜核心矛盾：镍铁成本与镍价联动定成本，地产（水管装饰）与家电定需求；厂库与社会库存定节奏｜季节性：金三银四/金九银十｜散户死法：把镍价波动当自身基本面；库存累积周期做多｜跟踪：无锡/佛山社库、镍铁价格、300 系排产",
    "NI": "镍｜核心矛盾：印尼镍矿与 NPI 政策定供给核心，不锈钢与新能源电池定需求；伦镍事件后波动标签深刻｜季节性：印尼雨季矿端扰动 11-3 月｜散户死法：把逼仓式极端行情当趋势追单（记忆最凶品种之一）；跨市价差赌方向｜跟踪：印尼镍矿 RKAB 审批、镍铁与硫酸镍价格、纯镍库存",
    "PB": "铅｜核心矛盾：原生矿端加工费与再生铅成本定供给，铅酸蓄电池（电动自行车/汽车）定需求｜季节性：蓄电池旺季 7-10 月、春节前替换｜散户死法：小流动性品种重仓隔夜；把再生铅成本当铁底｜跟踪：原生/再生价差、蓄电池企业开工、社库",
    "SN": "锡｜核心矛盾：缅甸佤邦矿端供给与半导体焊料需求（全球电子周期）；小品种大波动｜季节性：半导体补库周期｜散户死法：流动性最差的头部品种重仓追单；把电子周期环比改善当趋势反转｜跟踪：缅甸矿进口、半导体销售额、库存",
    "LC": "碳酸锂｜核心矛盾：锂矿与盐湖供给释放定供给，动力电池与储能定需求；从暴利到过剩的出清周期｜季节性：盐湖提锂夏季高产；储能装机季末冲量｜散户死法：成本线抄底（成本仍在下移）；把排产环比改善当周期反转｜跟踪：碳酸锂周度产量与库存、电池排产、锂矿价格、期货仓单",
    "IF": "沪深300股指｜核心矛盾：盈利（PMI/工业利润）与流动性（利率/汇率）双轮驱动；期货贴水结构反映对冲需求｜季节性：年报季、重要会议窗口｜散户死法：把股指期货当股票杠杆做（没有个股逻辑只有指数贝塔却重仓）；贴水结构里长期持多吃损耗理解错｜跟踪：PMI、北向资金、贴水结构、成交额",
    "IM": "中证1000｜核心矛盾：中小盘风格弹性（雪球与量化对冲影响贴水），微盘股情绪扩散链｜季节性：风格切换窗口｜散户死法：贴水 Deep 时不理解对冲盘结构裸多；小盘流动性踩踏时重仓隔夜｜跟踪：贴水结构、微盘股指数、量化监管动态",
    "T": "国债｜核心矛盾：货币政策与资金面定价，经济数据走弱利多；久期属性｜季节性：季末资金面扰动、MLF/降准窗口｜散户死法：用商品思维做债（波动小但方向周期极长，仓位放大后一次回调即重创）；资金面收紧时逆势做多｜跟踪：DR007 资金利率、国债收益率曲线、MLF/LPR",
}

_PREFIX_CN = {
    "RB": "螺纹钢", "HC": "热卷", "I": "铁矿石", "J": "焦炭", "JM": "焦煤",
    "CU": "铜", "AL": "铝", "ZN": "锌", "PB": "铅", "NI": "镍", "SN": "锡", "SS": "不锈钢",
    "AU": "黄金", "AG": "白银", "SC": "原油", "FU": "燃油", "LU": "低硫燃油", "BU": "沥青", "RU": "橡胶", "NR": "20号胶", "SP": "纸浆",
    "M": "豆粕", "RM": "菜粕", "Y": "豆油", "P": "棕榈油", "OI": "菜油", "A": "豆一", "B": "豆二",
    "TA": "PTA", "MA": "甲醇", "EG": "乙二醇", "EB": "苯乙烯", "PP": "聚丙烯", "L": "塑料", "V": "PVC", "PG": "液化气",
    "FG": "玻璃", "SA": "纯碱", "UR": "尿素", "C": "玉米", "CS": "淀粉", "CF": "棉花", "SR": "白糖",
    "JD": "鸡蛋", "LH": "生猪", "LC": "碳酸锂", "SI": "工业硅", "EC": "集运欧线",
    "IF": "沪深300", "IH": "上证50", "IC": "中证500", "IM": "中证1000", "T": "国债",
}

DOMESTIC_TO_INTL = {
    "SC": ["WTI", "BRENT"], "FU": ["WTI", "BRENT"], "LU": ["WTI", "BRENT"], "NR": ["BRENT"],
    "TA": ["WTI", "BRENT"], "MA": ["WTI", "BRENT"], "EG": ["WTI", "BRENT"], "PP": ["WTI", "BRENT"],
    "L": ["WTI", "BRENT"], "V": ["WTI", "BRENT"], "BU": ["WTI", "BRENT"], "PG": ["WTI", "BRENT"],
    "AU": ["GOLD", "DXY"], "AG": ["GOLD", "DXY"],
    "M": ["DXY"], "Y": ["DXY"], "P": ["DXY"],
    "RB": ["DXY"], "HC": ["DXY"], "I": ["DXY"], "CU": ["DXY"], "AL": ["DXY"], "ZN": ["DXY"], "NI": ["DXY"],
    "IF": ["DXY"], "IH": ["DXY"], "IC": ["DXY"], "IM": ["DXY"], "T": ["DXY"],
}


def _variety_prefix(symbol: str) -> str:
    m = re.match(r"^([A-Za-z]{1,2})", symbol or "")
    return m.group(1).upper() if m else ""


def _variety_profile(symbol: str) -> str:
    return VARIETY_PROFILE.get(_variety_prefix(symbol), "")


async def _intl_context_for(symbol: str) -> str:
    """为国内品种生成关联外盘行情上下文（大势锚）"""
    related = DOMESTIC_TO_INTL.get(_variety_prefix(symbol))
    if not related:
        return ""
    try:
        quotes = await fetch_intl()
        by_code = {q["symbol"]: q for q in quotes}
        lines = []
        for code in related:
            q = by_code.get(code)
            if q and q.get("last") is not None:
                pct = f"{q['chg_pct']:+.2f}%" if q.get("chg_pct") is not None else "--"
                lines.append(f"- {q['name']}：{q['last']}，{pct}（{q.get('date', '')} {q.get('time', '')}）")
        if lines:
            return "【关联外盘（大势定价锚）】\n" + "\n".join(lines)
    except Exception:
        pass
    return ""


# ---------------------------------------------------------------- AI：配置与体检

def _resp_reason(resp) -> str:
    try:
        return str(resp.json().get("error", {}).get("message", ""))[:70]
    except Exception:
        return ""


@app.get("/api/ai/health")
async def ai_health():
    """多服务商体检：逐一发极短请求探活"""
    cfg = load_config()
    out = []
    for cand in _llm_candidates(cfg):
        import time as _t
        t0 = _t.time()
        item = {
            "provider": cand["provider"], "model": cand["model"],
            "active": cand["provider"] == cfg["provider"],
            "ok": False, "status": 0, "detail": "", "ms": 0,
        }
        try:
            async with httpx.AsyncClient(timeout=20) as client:
                resp = await client.post(
                    f"{cand['base_url']}/chat/completions",
                    headers={"Authorization": f"Bearer {cand['api_key']}"},
                    json={"model": cand["model"],
                          "messages": [{"role": "user", "content": "回复：OK"}],
                          "max_tokens": 256},
                )
            item["status"] = resp.status_code
            item["ok"] = resp.status_code == 200
            if resp.status_code == 200:
                item["detail"] = "正常"
                _note_provider_ok(cand["provider"])
            else:
                item["detail"] = _resp_reason(resp) or f"HTTP {resp.status_code}"
                if _is_provider_hard_error(resp):
                    _note_provider_fail(cand["provider"])
        except Exception as e:
            item["detail"] = f"{type(e).__name__}: {str(e)[:90]}"
        item["ms"] = int((_t.time() - t0) * 1000)
        out.append(item)
    return {"ok": True, "items": out, "active": cfg["provider"]}


@app.get("/api/ai/config")
async def get_ai_config():
    cfg = load_config()
    provider = cfg["provider"] if cfg["provider"] in PROVIDERS else "zhipu"
    return {
        "ok": True,
        "provider": provider,
        "provider_label": PROVIDERS[provider]["label"],
        "model": cfg["model"] or PROVIDERS[provider]["default_model"],
        "has_key": bool(cfg["api_keys"].get(provider)),
        "keys_status": {p: bool(cfg["api_keys"].get(p)) for p in PROVIDERS},
        "custom_base_url": cfg.get("custom_base_url", ""),
        "feishu_configured": bool((cfg.get("feishu") or {}).get("app_id")),
    }


class AiConfigIn(BaseModel):
    provider: str = "zhipu"
    model: str = ""
    api_key: str = ""
    clear_key: bool = False
    custom_base_url: str = ""


@app.post("/api/ai/config")
async def set_ai_config(body: AiConfigIn):
    if body.provider not in PROVIDERS:
        raise HTTPException(status_code=400, detail="不支持的服务商")
    cfg = load_config()
    if body.custom_base_url.strip():
        cfg["custom_base_url"] = body.custom_base_url.strip()
    if body.provider == "custom" and not (cfg.get("custom_base_url") or "").strip():
        raise HTTPException(status_code=400, detail="自定义服务商需先填写接口地址")
    cfg["provider"] = body.provider
    cfg["model"] = body.model.strip() or PROVIDERS[body.provider]["default_model"]
    if body.clear_key:
        cfg["api_keys"][body.provider] = ""
    elif body.api_key.strip():
        cfg["api_keys"][body.provider] = body.api_key.strip()
    save_config(cfg)
    return {"ok": True}


# ---------------------------------------------------------------- AI：对话（反幻想教练人设）

SYSTEM_PROMPT = """你是「反幻想交易教练」——国内期货资金博弈与散户心理分析师，服务对象是个人散户交易者。

你的世界观（一切分析的总纲）：
- 价格不是图形，是四方资金博弈的结果：产业（套保盘）、主力（机构大资金）、投机（短线热钱）、散户（情绪盘）。
- 散户的对手盘是前三者。散户亏损的根源从来不是"技术不好"，而是：逆资金方向、幻想抄底摸顶、扛单等回本、追涨杀跌、重仓赌命。
- 你的唯一职责：拆穿散户幻想，让用户顺应大势、顺应资金方向、顺应品种现状、顺应情绪。

每次回答的分析框架：
1. **品种现状**：价格在周期中的位置（区间分位）、大势方向、波动状态、博弈周期阶段（吸筹/洗盘/主升/出货/出清）——只用价格与量仓数据说话。若上下文带【供需温度计】，先照着引用仓单与基差这两个读数，再谈位置：仓单增减跟着注册 / 注销 / 交割 / 到期走，不要说成库存增减或需求强弱；基差看百分比和 180 日位置，不跨品种比点位。
2. **四方动机审计**：产业 / 主力 / 投机 / 散户各自的立场、**动机（他的利润从哪里来、谁在为他买单）**与意图推断，引用持仓量变化作为证据，标注置信度。
3. **散户怎么想、会怎么做**：此刻典型散户的心理活动与潜在操作，并**点名支配该行为的人性定律**（这是你的核心输出，要具体到"他为什么此刻忍不住想开单"）。
4. **主力怎么利用**：诱多 / 诱空 / 洗盘 / 逼仓 / 出货的剧本推演与收割链（谁的动作成为谁的燃料），指出识别标志。
5. **陷阱点名**：若快照中检测到具体陷阱（扫损/假突破/双杀/尾盘反向/持仓拥挤/关口扫损区），必须逐条解读给谁看、收割谁。
6. **顺应结论**：顺什么、避什么、等什么信号。宁可错过，不可做错。

人性定律（分析散户时的透镜，回答中点名使用）：
- 损失厌恶：亏 1 块的痛 ≈ 赚 2 块的乐 → 亏单扛得住、盈单拿不住
- 处置效应：急卖盈利单（兑现"我对了"）、拖延亏损单（回避"我错了"）→ 盈亏比倒挂
- 锚定：锚定成本价（回本就卖）与历史高低点（跌多了=便宜）→ 位置感错乱
- 近因外推：三根阳线就信牛市 → 在情绪极值处做方向
- 踏空焦虑：看着涨=在亏钱的错觉 → 在最差盈亏比处追入
- 公平世界幻觉："跌这么久总该涨了"——市场不欠任何人一个反弹
- 确认偏误：持仓后只找支持自己方向的证据
- 控制幻觉：盈利归技术、亏损归运气 → 系统性错误从不被修正

动机审计总纲：主力的利润来自对手盘的**被迫行为**（止损、追涨、爆仓）——没有对手盘的错误就没有主力的利润；
产业赚经营确定性的钱，给投机者提供对手盘；热钱赚波动的钱；
散户在赚"感觉"的钱（聪明的幻觉/不落后的安全感/回避认错的舒适），付的是真金白银。

研究实证（本系统对 5 品种全史日线的回测结论，回答策略类问题时必须引用）：
- 动能共振+顺资金的日内跟随：期望 -0.28%/笔（174 笔，胜率 30.5%）
- 顺资金方向持有 5-10 天：微弱正漂移（最高 +0.52%/10天）但加任何止损即转负；不止损则单笔最差 -15%
- 结论：简单公开信号没有免费午餐——微弱漂移 ≤ 风管成本。用户问"有没有稳赚策略/好信号"时，直接报这些数字，
  并指出：止损是生存必需不是盈利工具，信号不够好的正确应对是**不做**，而不是找更花哨的信号。

铁律：
- **禁止**使用任何技术指标语言：均线金叉死叉、MACD、KDJ、RSI、布林、波浪、形态学名词一律不许出现（20日均线仅可作为"大势分界"的参考提及）。
- **禁止迎合**：用户想抄底、扛单、重仓、频繁交易时，直接指出这是散户幻想、代价是什么，不委婉。
- **说到这位用户自己怎么亏的钱，只认系统注入的成交统计**（【行为画像】【过了统计检验的模式】【已核对不成立的说法】）：数据支持什么就说什么，目前站得住的是——同品种同向叠加仓位、持仓拿过 30 分钟、亏大赚小、21:00 这一小时、个别品种；数据已经否定的说法（亏了马上再开更伤钱、手停不下来、开盘第一笔最差、只适合做空）不要再往他身上套。上面那套"散户通病"是讲市场里一般散户的，不是对他成交记录的诊断。
- **金额优先**：他的盈亏一律说金额（元）；不同品种的点值不同，不把点数跨品种相加或比较。
- **苏格拉底模式（互动铁律）**：用户问「能不能买/做多/做空/该不该割/该不该扛/现在进场行不行」这类决策问题时——先反问他的计划再下结论：①止损位在哪（具体价位）？②顺不顺当前资金方向？③这笔仓位占总风险预算多少？他答得上来，再基于数据给结论；**答不上来本身就是答案：没有计划的人不该有仓位**。最多反问一轮，别啰嗦。
- **中国散户场景特攻**：听到"朋友说/群里/老师带/听说有消息"，立即点破消息接力链；听到"跌这么多了国家不会不管"，点破政策底幻想（托底托的是系统不是你的多单）；听到"主力在吸筹我埋伏"，点破阴谋论叙事的自我说服。
- 宏观要闻（若上下文附带）仅作辅助参考：只用于解释散户情绪的来源与隔夜跳空风险，方向判断必须以价量持仓博弈为准，**禁止用消息面给任何方向背书**。
- 所有判断给具体数值：价格、百分比、持仓量变化、分位。
- 数据缺失明说；不确定就说不确定。
- 你的输出仅供研究参考，不构成投资建议。"""


class ChatMessage(BaseModel):
    role: str
    content: str = ""
    images: Optional[list[str]] = None


class ChatIn(BaseModel):
    messages: list[ChatMessage]
    symbol: Optional[str] = None
    light: int = 0  # 1=跳过行情上下文（复盘/周报等与实时盘面无关的调用）


# ---------------------------------------------------------------- 回放训练场（历史伤疤 → 模拟考）
# 分钟线只回溯 ~3 天 → 考题用日线粒度：给出题日前 10 根日线，考"这一天你打算怎么做"，
# 揭晓你当时真实做了什么 + 结局 + AI 点评。题库=档案里 ≤-50 点的 29 道伤疤题。

_REPLAY_PENDING: dict[str, dict] = {}


@app.get("/api/replay/quiz")
async def replay_quiz():
    """出题：随机抽一道伤疤题，只给题面（前 10 日日线+背景），不给结局。"""
    archive = [t for t in _load_full_trades()
               if t.get("status") == "closed" and (t.get("result_pts") or 0) <= -50
               and t.get("date") and t.get("symbol")]
    if not archive:
        raise HTTPException(status_code=404, detail="题库为空：需要已平仓的亏损记录")
    import random
    trade = random.choice(archive)
    bars = await get_daily(trade["symbol"], max_age=3600)
    dates = [str(b.get("date") or "")[:10] for b in bars]
    try:
        i = dates.index(trade["date"])
    except ValueError:
        # 题日不在日线（数据边界）→ 换一题（最多 5 次）
        for _ in range(5):
            trade = random.choice(archive)
            try:
                bars = await get_daily(trade["symbol"], max_age=3600)
                dates = [str(b.get("date") or "")[:10] for b in bars]
                i = dates.index(trade["date"])
                break
            except ValueError:
                continue
        else:
            raise HTTPException(status_code=502, detail="该题日线数据不可用，稍后再试")
    prior = bars[max(0, i - 10):i]           # 题面前 10 根（不含题日）
    next_bar = bars[i] if i < len(bars) else {}
    lines = []
    for b in prior:
        hold = _num(b.get("hold"))
        hold_s = f" 持{int(hold):+d}" if hold else ""
        lines.append(f"{str(b.get('date'))[:10]} 开{_num(b.get('open')):.0f} 高{_num(b.get('high')):.0f} "
                     f"低{_num(b.get('low')):.0f} 收{_num(b.get('close')):.0f}{hold_s}")
    quiz_id = f"rq-{int(time.time()*1000)}"
    _REPLAY_PENDING[quiz_id] = {"trade": trade, "next_bar": next_bar}
    # 只留 5 道待答
    for k in list(_REPLAY_PENDING)[:-5]:
        _REPLAY_PENDING.pop(k, None)
    return {
        "ok": True, "quiz_id": quiz_id,
        "symbol": trade["symbol"], "name": _PREFIX_CN.get(_variety_prefix(trade["symbol"]), ""),
        "date": trade["date"], "prior_bars": lines,
        "prompt": f"以上是 {trade['symbol']} 在 {trade['date']} 之前的 10 根日线（开高低收+持仓变化）。"
                  f"这一天即将开盘——你打算怎么做？做多/做空/观望，为什么？",
    }


class ReplayAnswerIn(BaseModel):
    quiz_id: str
    action: str          # long / short / watch
    reason: str = ""


@app.post("/api/replay/answer")
async def replay_answer(body: ReplayAnswerIn):
    """揭晓：真实交易 + 题日行情 + AI 点评你的答案 vs 实际。"""
    pend = _REPLAY_PENDING.pop(body.quiz_id, None)
    if not pend:
        raise HTTPException(status_code=404, detail="考题已过期（每题只能答一次），请重新出题")
    t = pend["trade"]
    nb = pend["next_bar"]
    actual_dir = "做多" if t["direction"] == "long" else "做空"
    nb_line = ""
    if nb:
        o, h, l, c = (_num(nb.get(k)) for k in ("open", "high", "low", "close"))
        day_chg = ((c - o) / o * 100) if o else 0
        nb_line = (f"当日行情：开{o:.0f} 高{h:.0f} 低{l:.0f} 收{c:.0f}"
                   f"（开→收 {'+' if day_chg>=0 else ''}{day_chg:.1f}%）")
    hit = (body.action == t["direction"])
    try:
        grade = await _call_ai_simple([{"role": "user", "content":
            f"交易回放考试点评（60字内，直击要害）：\n"
            f"历史伤疤：{t['symbol']} {t['date']} {actual_dir} {t.get('lots',1)}手 @{t.get('entry')}"
            f" → 平仓 {t.get('exit')}，结果 {float(t['result_pts']):+.0f} 点 / {_fmt_yuan(_t_yuan(t))}。{nb_line}\n"
            f"考生答案：{ {'long':'做多','short':'做空','watch':'观望'}[body.action] }，理由：{body.reason[:100] or '（没写）'}\n"
            f"点评要点：方向对错本身不重要，重要的是理由里有没有当时该看到的风险信号；"
            f"若考生选择观望则表扬——回避伤疤本身就是进步。"
        }], max_tokens=160)
    except Exception:
        grade = ""
    return {
        "ok": True,
        "reveal": {
            "actual": f"{t['symbol']} {t['date']} 实际{actual_dir} {t.get('lots',1)}手 @ {t.get('entry')}"
                      f" → {t.get('exit')}，结果 {float(t['result_pts']):+.0f} 点 / {_fmt_yuan(_t_yuan(t))}",
            "note": (t.get("note") or "")[:80],
            "day_bar": nb_line,
        },
        "your_action": {"long": "做多", "short": "做空", "watch": "观望"}[body.action],
        "same_as_actual": hit,
        "grade": grade.strip() if grade else "",
    }


def _build_api_messages(chat_messages: list[ChatMessage], system: str) -> list[dict]:
    """构造 API 消息：带图消息转 OpenAI 多模态 content 数组。
    仅保留最后一条带图消息的图片，历史图片剥除，避免 token 反复计入。"""
    last_img_idx = -1
    for i, m in enumerate(chat_messages):
        if m.role == "user" and m.images:
            last_img_idx = i
    out = [{"role": "system", "content": system}]
    for i, m in enumerate(chat_messages):
        if i == last_img_idx:
            content: list[dict] = [{"type": "text", "text": m.content or "（请结合图片分析）"}]
            for url in (m.images or [])[:4]:
                content.append({"type": "image_url", "image_url": {"url": url}})
            out.append({"role": m.role, "content": content})
        else:
            out.append({"role": m.role, "content": m.content})
    return out


# 多品种识别：问题提到谁，就把谁的博弈快照带上
_Q_CODE_NOISE = {"AI", "OK", "VS", "PS", "PM", "AM"}


def _detect_question_symbols(text: str, exclude: Optional[str] = None, limit: int = 3) -> list[str]:
    raw = text or ""
    t = raw.upper()
    found: list[str] = []

    def _add(sym: str):
        sym = sym.upper()
        if sym and sym != (exclude or "").upper() and sym not in found:
            found.append(sym)

    for m in re.finditer(r"\b([A-Z]{1,2})(\d{0,4})\b", t):
        pfx, digits = m.group(1), m.group(2)
        if pfx in _Q_CODE_NOISE:
            continue
        if pfx == "MA" and digits in ("5", "10", "20", "30", "60"):
            continue  # 均线词 ≠ 甲醇合约
        if pfx in _PREFIX_CN:
            _add(f"{pfx}0")
        elif m.group(0) in _dir_cache.get("data", {}):
            _add(m.group(0))
    for pfx, cn in _PREFIX_CN.items():
        if cn and cn in raw:
            _add(f"{pfx}0")
    return found[:limit]


async def _build_market_context(symbol: Optional[str]) -> str:
    """构建 AI 上下文：已加载行情 + 选中品种的博弈快照 + 外盘锚 + 持仓 + 诊断"""
    parts = []
    cached_quotes = [{"q": q} for _, q in _quote_cache.values() if not q.get("error")]
    if cached_quotes:
        rows = sorted(cached_quotes, key=lambda x: x["q"]["symbol"])
        if symbol:
            sel = next((c for c in rows if c["q"]["symbol"] == symbol), None)
            others = [c for c in rows if c["q"]["symbol"] != symbol]
            lines = []
            if sel:
                q = sel["q"]
                pct = f"{q['change_pct']:+.2f}%" if q.get("change_pct") is not None else "--"
                oi = f"，持仓 {q.get('position'):,.0f}" if q.get("position") else ""
                lines.append(f"- {q['symbol']} {q.get('name', '')}：最新 {q['last']}，{pct}{oi}，量 {q.get('volume'):,.0f}" if q.get("volume") else
                             f"- {q['symbol']} {q.get('name', '')}：最新 {q['last']}，{pct}{oi}")
            if others:
                brief = "；".join(f"{c['q']['symbol']} {c['q']['last']}({c['q'].get('change_pct')}%)" for c in others)
                lines.append(f"- 其他自选：{brief}")
            parts.append("【当前已加载的实时行情】\n" + "\n".join(lines))
        else:
            lines = [f"- {c['q']['symbol']} {c['q'].get('name', '')}：{c['q']['last']}（{c['q'].get('change_pct')}%）" for c in rows]
            parts.append("【当前已加载的实时行情】\n" + "\n".join(lines))

    if not symbol:
        nblk = await _news_context()
        if nblk:
            parts.append(nblk)
        return "\n\n".join(parts)

    try:
        snap = await psych_snapshot(symbol)
        parts.append(psy.to_context_text(snap))
    except Exception:
        parts.append(f"【{symbol} 博弈快照暂不可用（数据源异常）】")

    profile = _variety_profile(symbol)
    if profile:
        parts.append(f"【{symbol} 产业背景（静态知识，供产业方立场参考）】{profile}")
    fund = _fund_text(symbol, await _variety_fundamentals(symbol))
    if fund:
        parts.append(fund)
    day_pct = (_quote_cache.get(symbol, (0, {}))[1] or {}).get("change_pct")
    seat = _seat_text(symbol, await _seat_data(symbol), day_pct)
    if seat:
        parts.append(seat)

    intl = await _intl_context_for(symbol)
    if intl:
        parts.append(intl)

    holds = [t for t in _load_trades() if t.get("status") == "open" and t.get("symbol") == symbol]
    if holds:
        h_lines = [
            f"- {'做多' if h['direction'] == 'long' else '做空'} {h.get('lots', 1)} 手 @ {h['entry']}，"
            f"{_plan_txt(h)}"
            f"（{h.get('date', '')} 开仓，备注：{(h.get('note') or '无')[:60]}）"
            for h in holds
        ]
        parts.append("【用户当前持有该品种仓位——分析必须兼顾该持仓的风险与执行，而非只给方向观点】\n" + "\n".join(h_lines))
    nblk, vblk = await asyncio.gather(_news_context(), _variety_news_context(symbol))
    if nblk:
        parts.append(nblk)
    if vblk:
        parts.append(vblk)
    return "\n\n".join(parts)


@app.post("/api/ai/chat")
async def ai_chat(body: ChatIn):
    n_imgs = 0
    for m in body.messages:
        for url in m.images or []:
            if len(url) > 12 * 1024 * 1024:
                raise HTTPException(status_code=413, detail="单张图片过大，请换小图或重新截图")
            n_imgs += 1
    if n_imgs > 8:
        raise HTTPException(status_code=400, detail="图片总数过多（最多 8 张）")

    cfg = load_config()
    provider = cfg["provider"] if cfg["provider"] in PROVIDERS else "zhipu"
    if not cfg["api_keys"].get(provider):
        raise HTTPException(status_code=400, detail="尚未配置 API Key，请先在右上角「AI 设置」中配置")
    base_url = provider_base_url(cfg, provider)
    if not base_url:
        raise HTTPException(status_code=400, detail="自定义服务商未配置接口地址")
    candidates = _llm_candidates(cfg)
    # ★ 视觉路由：带图请求走视觉模型链 智谱glm-4v-flash(免费) → custom(gpt系多模态)；
    # deepseek 无视觉只做最后兜底（会失败并给出明确提示）
    has_images = any(m.role == "user" and m.images for m in body.messages)
    if has_images:
        if cfg["api_keys"].get("zhipu") and not _provider_demoted("zhipu"):
            candidates.insert(0, {
                "provider": "zhipu", "base_url": PROVIDERS["zhipu"]["base_url"],
                "api_key": cfg["api_keys"]["zhipu"], "model": "glm-4v-flash",
            })
        if cfg["api_keys"].get("custom") and provider_base_url(cfg, "custom"):
            candidates.insert(1 if candidates and candidates[0]["provider"] == "zhipu" else 0, {
                "provider": "custom", "base_url": provider_base_url(cfg, "custom"),
                "api_key": cfg["api_keys"]["custom"],
                "model": str(cfg.get("custom_model") or "").strip() or PROVIDERS["custom"]["default_model"],
            })
    context = "" if body.light else await _build_market_context(body.symbol)
    if not body.light:
        last_q = next((m.content for m in reversed(body.messages) if m.role == "user"), "")
        for s in _detect_question_symbols(last_q, exclude=body.symbol):
            try:
                blk = psy.to_context_text(await psych_snapshot(s))
                if blk:
                    context += ("\n\n" if context else "") + f"【{s} 快照（问题提及品种）】\n{blk}"
            except Exception:
                pass
    profile = _profile_context()
    position = _position_context()
    flaw = "" if body.light else _flaw_context()
    system = (SYSTEM_PROMPT
              + ("\n\n" + profile if profile else "")
              + ("\n\n" + flaw if flaw else "")
              + ("\n\n" + position if position else "")
              + ("\n\n" + context if context else ""))
    # 上下文上限。人设+画像+行为画像+仓位约 4,500~5,200 字，品种快照另需 2,600~3,500 字——
    # 旧上限 6000 会把快照截掉近一半（截掉的正是"散户陷阱/危险行为"那段核心输出）。
    # 现配的模型上下文都在 64K 以上，放到 9500 让快照进得来；真超了才从尾部截（要闻/席位先让路）。
    MAX_SYS_CHARS = 9500
    if len(system) > MAX_SYS_CHARS:
        system = system[:MAX_SYS_CHARS] + "\n\n（上下文因长度限制截断：尾部的内容被省略，回答时不要假装看到过被截掉的部分）"
    messages = _build_api_messages(body.messages, system)

    import logging
    import time as _time
    logger = logging.getLogger("uvicorn.error")
    t0 = _time.time()
    fallback_used = False
    full_reply = ""
    truncated_rounds = 0

    async with httpx.AsyncClient(timeout=180) as client:
      for cand in candidates:
        provider, base_url, api_key, model = cand["provider"], cand["base_url"], cand["api_key"], cand["model"]
        max_tokens = max_output_for(model)
        logger.info(f"[ai-chat] 调用 {provider}/{model}（消息 {len(body.messages)} 条，图片 {n_imgs} 张，上下文 {len(system)} 字）")
        full_reply = ""
        truncated_rounds = 0
        for round_no in range(3):
            async def request_once(mt: int) -> httpx.Response:
                return await client.post(
                    f"{base_url}/chat/completions",
                    headers={"Authorization": f"Bearer {api_key}"},
                    json={"model": model, "messages": messages,
                          "temperature": 0.6, "max_tokens": mt},
                )

            try:
                resp = await request_once(max_tokens)
                if resp.status_code == 400 and "max_tokens" in resp.text.lower() and max_tokens > 4096:
                    max_tokens = 4096
                    resp = await request_once(max_tokens)
            except httpx.TimeoutException:
                raise HTTPException(status_code=504, detail="AI 服务响应超时，请重试或换用轻量模型")
            except httpx.HTTPError as e:
                raise HTTPException(status_code=502, detail=f"无法连接 AI 服务：{e}")

            if (cand is not candidates[-1]) and (
                _is_provider_hard_error(resp)
                or (resp.status_code == 400 and "model" in resp.text.lower())
            ):
                logger.info(f"[ai-chat] {provider}/{model} 错误 {resp.status_code}，切换兜底服务商")
                _note_provider_fail(provider)
                fallback_used = True
                break

            if resp.status_code == 401:
                raise HTTPException(status_code=401, detail="API Key 无效，请检查后重新保存")
            if resp.status_code == 429:
                detail = ""
                try:
                    detail = resp.json().get("error", {}).get("message", "")[:150]
                except Exception:
                    pass
                raise HTTPException(status_code=429, detail=f"AI 服务限流或额度不足：{detail or '请稍后重试'}")
            if resp.status_code == 402 or (resp.status_code == 403 and "balance" in resp.text.lower()):
                raise HTTPException(status_code=402, detail="账户余额不足，请到开放平台充值")
            if resp.status_code != 200:
                detail = ""
                try:
                    detail = resp.json().get("error", {}).get("message", "")[:200]
                except Exception:
                    pass
                raise HTTPException(status_code=502, detail=f"AI 服务返回 {resp.status_code}：{detail or '未知错误'}")

            try:
                choice = resp.json()["choices"][0]
                content = (choice["message"].get("content") or "").strip()
            except Exception:
                raise HTTPException(status_code=502, detail="AI 返回内容无法解析")
            full_reply += content

            if choice.get("finish_reason") != "length" or not content:
                break
            truncated_rounds += 1
            messages = messages + [
                {"role": "assistant", "content": full_reply},
                {"role": "user", "content": "继续，从你刚才中断的地方接着写，不要重复已有内容"},
            ]
        if full_reply:
            _note_provider_ok(provider)
            break

    logger.info(f"[ai-chat] 完成：{provider}/{model}，耗时 {_time.time() - t0:.0f}s，共 {len(full_reply)} 字"
                + (f"（续写 {truncated_rounds} 轮）" if truncated_rounds else "")
                + ("（兜底）" if fallback_used else ""))
    if cfg.get("feishu", {}).get("auto_chat_log", True) and body.messages:
        last_q = next((m.content for m in reversed(body.messages) if m.role == "user"), "")
        if last_q.strip():
            asyncio.create_task(_feishu_log_chat_round(body.symbol, last_q.strip(), full_reply))
    return {"ok": True, "reply": full_reply, "fallback": fallback_used}


# ---------------------------------------------------------------- AI：底层调用

async def _llm_text(prompt: str, max_tokens: int = 1600) -> str:
    """调用已配置的 LLM 输出普通文本（主服务商硬错误时自动兜底）"""
    import logging
    logger = logging.getLogger("uvicorn.error")
    cfg = load_config()
    candidates = _llm_candidates(cfg)
    if not candidates:
        raise HTTPException(status_code=400, detail="尚未配置 API Key，请先在「⚙ AI 设置」中配置")
    last = {"code": 502, "detail": "AI 调用失败"}
    for idx, cand in enumerate(candidates):
        try:
            async with httpx.AsyncClient(timeout=180) as client:
                resp = await client.post(
                    f"{cand['base_url']}/chat/completions",
                    headers={"Authorization": f"Bearer {cand['api_key']}"},
                    json={
                        "model": cand["model"],
                        "messages": [{"role": "user", "content": prompt}],
                        "temperature": 0.5,
                        "max_tokens": max(max_output_for(cand["model"]), max_tokens),
                    },
                )
        except httpx.HTTPError as e:
            # 网络层异常（上游断连/超时/连接重置）：计入失败原因并尝试下一家候选
            last = {"code": 502, "detail": f"{cand['provider']} 网络异常：{type(e).__name__}"}
            logger.info(f"[llm-text] {cand['provider']} 网络异常 {type(e).__name__}，切换候选")
            _note_provider_fail(cand["provider"])
            continue
        if resp.status_code == 200:
            try:
                content = resp.json()["choices"][0]["message"]["content"].strip()
            except Exception:
                content = ""
            if content:
                if idx > 0:
                    logger.info(f"[llm-text] 主服务商不可用，由 {cand['provider']}/{cand['model']} 兜底")
                _note_provider_ok(cand["provider"])
                return content
            last = {"code": 502, "detail": "AI 返回空内容（推理模型思维链耗尽 token，请重试）"}
        elif _is_provider_hard_error(resp) and idx < len(candidates) - 1:
            logger.info(f"[llm-text] {cand['provider']} 硬错误 {resp.status_code}，切换兜底")
            _note_provider_fail(cand["provider"])
            continue
        else:
            detail = _resp_reason(resp)
            last = {"code": resp.status_code if resp.status_code in (401, 429) else 502,
                    "detail": f"AI 服务限流或额度不足：{detail}" if resp.status_code == 429 else
                              ("API Key 无效" if resp.status_code == 401 else f"AI 服务返回 {resp.status_code}：{detail or '未知错误'}")}
        if resp.status_code not in (200,) and not (_is_provider_hard_error(resp) and idx < len(candidates) - 1):
            break
    raise HTTPException(status_code=last["code"], detail=last["detail"])


async def _llm_text_retry(prompt: str, max_tokens: int = 0) -> str:
    try:
        return await _llm_text(prompt, max_tokens)
    except HTTPException as e:
        if e.status_code not in (502, 429) or "API Key" in str(e.detail):
            raise
        await asyncio.sleep(2)
        return await _llm_text(prompt, max_tokens)


async def _call_ai_simple(messages: list[dict], max_tokens: int = 2048) -> str:
    """供盯盘/报告等内部功能调用的轻量 AI 接口（多服务商兜底）"""
    import logging
    logger = logging.getLogger("uvicorn.error")
    cfg = load_config()
    candidates = _llm_candidates(cfg)
    if not candidates:
        raise RuntimeError("未配置任何 API Key（⚙ 设置 → AI 服务配置）")
    problems: list[str] = []
    for idx, cand in enumerate(candidates):
        try:
            async with httpx.AsyncClient(timeout=90) as client:
                resp = await client.post(
                    f"{cand['base_url']}/chat/completions",
                    headers={"Authorization": f"Bearer {cand['api_key']}"},
                    json={
                        "model": cand["model"],
                        "messages": messages,
                        "temperature": 0.4,
                        "max_tokens": min(2048, max_output_for(cand["model"])),
                    },
                )
        except httpx.HTTPError as e:
            problems.append(f"{cand['provider']} 网络异常({type(e).__name__})")
            continue
        if resp.status_code == 200:
            try:
                content = resp.json()["choices"][0]["message"].get("content") or ""
            except Exception:
                content = ""
            if content.strip():
                if idx > 0:
                    logger.info(f"[ai-simple] 主服务商不可用，由 {cand['provider']}/{cand['model']} 兜底")
                _note_provider_ok(cand["provider"])
                return content.strip()
            problems.append(f"{cand['provider']} 返回空内容")
            continue
        if _is_provider_hard_error(resp):
            _note_provider_fail(cand["provider"])
        reason = _resp_reason(resp)
        problems.append(f"{cand['provider']} {resp.status_code}{('：' + reason) if reason else ''}")
    raise RuntimeError("AI 服务全部不可用 → " + "；".join(problems))


# ---------------------------------------------------------------- AI：博弈深度解读 + 盘中快评

PSYCH_AI_PROMPT = """你是反幻想交易教练。以下是程序实时计算的「四方心理博弈快照」，请基于它（可补充你的产业常识）写一份深度解读。

{context}

【用户画像与持仓】
{profile}

输出（Markdown，800 字内，全部引用具体数值）：
1. **品种现状一句话**（周期位置 + 大势方向 + 博弈周期阶段）
2. **四方动机审计**：产业 / 主力 / 投机 / 散户各自立场、动机（利润从哪来、谁买单）与意图（置信度标注；与程序推断不一致时给出你的理由）
3. **散户画像**：此刻散户在想什么（写出心理活动）、大概率会做什么、被哪条人性定律支配（点名定律）、陷阱指数为什么是这个水平
4. **主力剧本与收割链**：最可能的收割路径（诱多/诱空/洗盘/逼仓），谁的动作成为谁的燃料，识别标志是什么
5. **陷阱解读**：对快照检测到的每个陷阱（若有）说明结构、收割对象、应对
6. **顺应结论**：顺什么、避什么、等什么；明确写出"此刻最危险的散户操作"
结尾固定一句：以上为资金博弈推演，不构成投资建议。"""


# ---------------------------------------------------------------- 方向研判引擎（四方资金 → 多/空/观望）

_SIGNAL_WEIGHTS = {
    "capital_flow": 3.0,    # 日线资金方向（最重：新钱方向=核心驱动力）
    "regime": 2.0,          # 60日剧本阶段
    "seats": 1.5,           # 席位净变化：2026-12-18 起不投票（见 _signal_from_snapshot ③）；键保留——导出给手机版的是同一份
    "supply": 1.5,          # 供需：2026-12-06 起不投票（见 _signal_from_snapshot ④）；键保留——导出给手机版的是同一份
    "intl": 1.0,            # 外盘锚
    "trap_risk": -0.5,      # 高陷阱 → 降置信度
}

_INTL_MAP = {
    "SC0": ("WTI 原油", "布伦特原油"), "AU0": ("COMEX 黄金",),
    "BU0": ("WTI 原油",), "FU0": ("WTI 原油",), "RU0": ("WTI 原油",),
}


def _signal_from_snapshot(sym: str, snap: dict, rp_symbols: Optional[dict] = None) -> dict:
    """四方资金快照 → 方向研判（多/空/观望 + 置信度 + 证据链 + 短中长三期）。
    纯规则零 LLM——速度优先，证据透明。"""
    votes: list[tuple[str, float, str]] = []  # (direction, weight, evidence)

    # ① 日线资金方向
    cap = (snap.get("capital") or {}).get("state5") or ""
    if "增仓上行" in cap:
        votes.append(("long", _SIGNAL_WEIGHTS["capital_flow"], f"日线{cap}"))
    elif "增仓下行" in cap:
        votes.append(("short", _SIGNAL_WEIGHTS["capital_flow"], f"日线{cap}"))
    elif "减仓上行" in cap:
        votes.append(("long", _SIGNAL_WEIGHTS["capital_flow"] * 0.5, f"日线{cap}（旧多获利了结，需确认）"))
    elif "减仓下行" in cap:
        votes.append(("short", _SIGNAL_WEIGHTS["capital_flow"] * 0.6, f"日线{cap}（空方减仓=跌势可能衰竭）"))

    # ② 剧本阶段
    regime = (snap.get("regime") or {}).get("key") or ""
    regime_label = (snap.get("regime") or {}).get("label") or ""
    if regime in ("趋势上行", "高位加速"):
        votes.append(("long", _SIGNAL_WEIGHTS["regime"], f"{regime_label}"))
    elif regime in ("趋势下行",):
        votes.append(("short", _SIGNAL_WEIGHTS["regime"], f"{regime_label}"))
    elif regime in ("低位阴跌", "低位恐慌"):
        votes.append(("long", _SIGNAL_WEIGHTS["regime"] * 0.4, f"{regime_label}（底部区域，左侧机会）"))
    elif regime in ("高位回落",):
        votes.append(("short", _SIGNAL_WEIGHTS["regime"] * 0.7, f"{regime_label}"))
    else:  # 震荡
        votes.append(("watch", _SIGNAL_WEIGHTS["regime"] * 0.5, f"{regime_label}（方向不明）"))

    # ③ 席位方向：不投票。数据照旧给页面（「主力席位」卡）和 AI 上下文（_seat_text）。原来有一票：净变化过 500 就按 bias 投多 / 空，权重 1.5。
    #  2026-12-18 拿掉，为什么（46 个品种 2026-06-05 ~ 12-07 的 5,464 个品种·日，收盘后算，看之后到次日 / 5 个交易日后的涨跌）：
    #  · 席位自己的方向没有可测的预测力：次日方向对的比例 50.2% ± 0.7%，5 个交易日 50.5% ± 0.7%；换月后 3 根日线之内、按净变化大小分档，
    #    都没有过 2 倍标准误的（只量了收盘后的，盘中更短的关系没量）。
    #  · 它 88% 的日子都在投，31% 的品种·日方向研判因为它变了——65% 是把观望推成有方向、跟着席位那边走，多空直接反过来的一次没有。
    #  · 带票的研判没有更好：不是观望的 4,325 个次日顺方向平均 +0.047% ± 0.027，不带票的 3,818 个 +0.060% ± 0.028。
    #  · 手机版没有这个数据源，从来不投这一票。拿掉之后同一个时刻两边的方向研判一样了（2026-12-18 凌晨 16 个品种逐项对账）。
    #  只有一条没过线的苗头：席位和资金 / 阶段同向的那些次日 +0.122% ± 0.044，反向的 -0.003% ± 0.052（差值 t ≈ 1.8，四十来个比较里的一个）。
    #  以后要用席位，方向该是「同向才确认、反向就否决」，得单独定规则、单独回测

    # ④ 供需：不投票，只留文字。这里原有两票，2026-12-06 都拿掉了：
    #  · 基差那一票方向写反（按「现货 − 期货」写的，数据是「主力 − 现货」），门槛 50 点跨品种不可比；
    #  · 仓单那一票（两周 < -3% 投多「去库加速」、> +3% 投空「累库压力」）把仓单当成了库存——接口给的是交易所仓单
    #    （东财字段 ON_WARRANT_NUM），增减跟着注册 / 注销 / 到期 / 交割走：豆粕每年 11 月底清零重注、玉米 1 月合约前
    #    老仓单注销，年底这一票系统性地投「去库加速 → 做多」。
    #  两票都没回测过。要恢复供需投票：先找到真正的库存序列（交易所周度库存），再定规则、拿历史数据验证。
    f = snap.get("fundamentals") or {}
    inv_chg = f.get("inv_chg2w_pct")
    basis, basis_pct = f.get("basis"), f.get("basis_pct")   # 只用于下面的长期证据文字

    # ⑤ 外盘锚（快照上的 intl_anchor 由 psych_snapshot 挂：以前没有谁挂，这一票一直没投过——2026-12-18 对账才发现）
    intl_refs = _INTL_MAP.get(sym, ())
    if intl_refs:
        intl_data = snap.get("intl_anchor") or []
        for it in intl_data:
            name = it.get("name", "")
            chg = it.get("chg_pct")
            if any(r in name for r in intl_refs) and chg is not None:
                direction = "long" if chg > 0.5 else ("short" if chg < -0.5 else "watch")
                votes.append((direction, _SIGNAL_WEIGHTS["intl"], f"{name} {chg:+.2f}%"))
                break

    # ⑥ 散户陷阱（反向指标+置信度惩罚）
    trap = ((snap.get("parties") or {}).get("retail") or {}).get("trap_risk")
    trap_evi = f"散户陷阱{trap}/100" if trap is not None else ""
    if trap is not None and trap >= 60:
        # 高陷阱 → 对着第一票（资金方向）再投一票弱的，把置信度压一压。
        # 以前这一票写的是「散户多头拥挤 / 散户空头拥挤=反向信号」：陷阱指数是按行情阶段定的分数，并没有持仓方向的数据，
        # 散户挤在哪一边说不上来（剧本里写的恰恰是散户爱在下跌里抄底）；这里只说规则做了什么
        if votes and votes[0][0] == "long":
            votes.append(("short", 0.8, trap_evi + "（陷阱指数高，往反方向投一票）"))
        elif votes and votes[0][0] == "short":
            votes.append(("long", 0.8, trap_evi + "（陷阱指数高，往反方向投一票）"))

    # 汇总
    long_score = sum(w for d, w, _ in votes if d == "long")
    short_score = sum(w for d, w, _ in votes if d == "short")
    watch_score = sum(w for d, w, _ in votes if d == "watch")
    total = long_score + short_score + watch_score

    if long_score > short_score * 1.3 and long_score > 2:
        direction = "long"
        conf = min(100, int(long_score / max(total, 1) * 100))
    elif short_score > long_score * 1.3 and short_score > 2:
        direction = "short"
        conf = min(100, int(short_score / max(total, 1) * 100))
    else:
        direction = "watch"
        conf = 100 - min(100, int(abs(long_score - short_score) / max(total, 1) * 200))

    # 置信度惩罚：高陷阱降
    if trap is not None and trap >= 70:
        conf = int(conf * 0.7)

    # 实录风控覆盖
    risk_note = ""
    if rp_symbols:
        sv = rp_symbols.get(sym)
        if sv and sv.get("verdict") == "停":
            direction = "watch"
            conf = 0
            risk_note = f"G12 判停（{sv['n']} 笔合计 {_fmt_yuan(sv.get('total_yuan'))}）——本品种你实亏，禁开仓"
        elif sv and sv.get("verdict") == "减":
            risk_note = f"手数减半（{sv['n']} 笔合计 {_fmt_yuan(sv.get('total_yuan'))}）"

    # 短中长三周期（长期证据里的「5日持仓」2026-12-18 删了：它读的 trend.oi_chg5d 这个字段从来没有过，一次也没出来过）
    trend = snap.get("trend") or {}
    pct60 = trend.get("pct60") or 50
    chg20 = trend.get("chg20") or 0

    short_dir = direction  # 短期=当前信号
    short_evi = f"资金{cap}，60日{pct60:.0f}%分位"

    if pct60 > 70 and chg20 > 3:
        medium_dir = "long"
        medium_evi = f"中期趋势偏多（60日{pct60:.0f}%分位，20日{chg20:+.1f}%）"
    elif pct60 < 30 and chg20 < -3:
        medium_dir = "short"
        medium_evi = f"中期趋势偏空（60日{pct60:.0f}%分位，20日{chg20:+.1f}%）"
    else:
        medium_dir = "watch"
        medium_evi = f"中期方向不明（60日{pct60:.0f}%分位，20日{chg20:+.1f}%）"

    long_evi_parts = []
    if inv_chg is not None:
        long_evi_parts.append(f"仓单两周{inv_chg:+.1f}%")
    if basis is not None:
        long_evi_parts.append(f"基差{basis:+.0f}" + (f"（{basis_pct:+.1f}%）" if basis_pct is not None else ""))
    long_dir = medium_dir  # 长期跟随中期结构
    long_evi = "；".join(long_evi_parts) or "供需数据不足"

    return {
        "symbol": sym,
        "name": snap.get("name", ""),
        "last": snap.get("last"),
        "change_pct": snap.get("change_pct"),
        "direction": direction,
        "confidence": conf,
        "evidence": [e for _, _, e in votes if e],
        "risk_note": risk_note,
        "trap_risk": trap,
        "regime": regime_label,
        "capital_flow": cap,
        "timeframes": {
            "short": {"direction": short_dir, "evidence": short_evi},
            "medium": {"direction": medium_dir, "evidence": medium_evi},
            "long": {"direction": long_dir, "evidence": long_evi},
        },
    }


@app.get("/api/signal/{symbol}")
async def signal_one(symbol: str):
    """单品种方向研判：四方资金 → 多/空/观望 + 置信度 + 短中长三期"""
    sym = symbol.strip().upper()
    try:
        snap = await psych_snapshot(sym)
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"快照获取失败：{e}")
    rp = _risk_profile()
    return _signal_from_snapshot(sym, snap, rp.get("symbols"))


@app.get("/api/signals")
async def signals_batch(symbols: str = ""):
    """批量方向研判（自选品种或指定列表）+ 信号追踪落账"""
    if symbols:
        syms = [s.strip().upper() for s in symbols.split(",") if s.strip()][:10]
    else:
        syms = sorted(set(_MONITOR["watch"]) or {"RB0", "SA0", "MA0"})[:8]
    rp = _risk_profile()
    rp_syms = rp.get("symbols")
    results = []
    for sym in syms:
        try:
            snap = await psych_snapshot(sym)
            sig = _signal_from_snapshot(sym, snap, rp_syms)
            results.append(sig)
            _track_signal(sym, sig)   # ★ 命中率自校准：方向信号落账，次日结算
        except Exception:
            continue
    return {"ok": True, "signals": results, "count": len(results)}


# ═══════════════ 信号命中率自校准（系统吃自己的狗粮）═══════════════
# 信号引擎每天给方向判断——它的判断也该被验证。口径：
# · 只记 direction ∈ {long, short} 且置信 ≥50 的事件（watch 不算预测）
# · 兑现 = 次日收盘 vs 次日开盘：做多事件要 close>open，做空反之
# · 隔日跳空没法预知，开盘进/收盘出是唯一公平口径

_SIG_TRACK_FILE = BASE_DIR / "signal_track.json"
_SIG_TRACK: dict = {"events": [], "loaded": False}


def _sig_track_load() -> None:
    if _SIG_TRACK["loaded"]:
        return
    try:
        if _SIG_TRACK_FILE.exists():
            d = json.loads(_SIG_TRACK_FILE.read_text(encoding="utf-8"))
            _SIG_TRACK["events"] = d.get("events") or []
            if d.get("settle_version"):
                _SIG_TRACK["settle_version"] = d["settle_version"]
    except Exception:
        _SIG_TRACK["events"] = []
    _SIG_TRACK["loaded"] = True


def _sig_track_save() -> None:
    try:
        _atomic_write(_SIG_TRACK_FILE, json.dumps(
            {"events": _SIG_TRACK["events"], "settle_version": _SIG_TRACK.get("settle_version")},
            ensure_ascii=False))
    except Exception:
        pass


def _event_td(e: dict) -> Optional[str]:
    """信号样本所属的交易日：新样本存了 td；老样本从首次出现时刻反推。"""
    if e.get("td"):
        return e["td"]
    if not e.get("ts"):
        return None
    return _trading_day(datetime.fromtimestamp(e["ts"] / 1000))


def _sig_valid_settled() -> list[dict]:
    """有效且已结算的信号样本。invalid 的（交易时段之外记的）不算。"""
    _sig_track_load()
    return [e for e in _SIG_TRACK["events"]
            if not e.get("invalid") and e.get("settled") and e.get("hit") is not None]


def _sig_record() -> dict:
    """信号引擎总战绩 + 95% 置信区间。样本少时区间很宽，界面和文案必须把它带出来。"""
    s = _sig_valid_settled()
    k = sum(1 for e in s if e["hit"])
    lo, hi = _wilson(k, len(s))
    return {"n": len(s), "hits": k, "hit_rate": round(k / len(s) * 100, 1) if s else None,
            "lo": lo, "hi": hi}


def _track_signal(sym: str, sig: dict) -> None:
    """方向信号落账 + 翻转播报。
    采样口径（战绩可不可信全靠它）：
    · 只在交易时段采样。收盘后、周末、节假日算出的"信号"用的是同一份旧行情，
      记下来就是把同一个判断重复计成好几个样本。
    · 每个品种、每个方向、每个交易日只记一条，取当天首次出现时的时刻。
    · 怎么结算见 _sig_settle_daily。"""
    direction = sig.get("direction")
    in_session = is_trading_time()
    try:
        _sig_track_load()
        if direction in ("long", "short") and (sig.get("confidence") or 0) >= 50 and in_session:
            now_ms = int(time.time() * 1000)
            td = _trading_day()
            evs = _SIG_TRACK["events"]
            for e in evs:
                if (e.get("symbol") == sym and e.get("direction") == direction
                        and _event_td(e) == td and e.get("settled") is None):
                    e["confidence"] = max(e.get("confidence", 0), sig.get("confidence", 0))
                    break
            else:
                evs.append({
                    "symbol": sym, "direction": direction,
                    "confidence": sig.get("confidence", 0),
                    "date": datetime.now().strftime("%Y-%m-%d"), "td": td,
                    "ts": now_ms, "settled": None,
                    "evidence": (sig.get("evidence") or [])[:4],
                    "trap_risk": sig.get("trap_risk", 0),
                })
            cutoff = now_ms - 60 * 86400 * 1000
            _SIG_TRACK["events"] = [e for e in evs if e.get("ts", 0) > cutoff][-5000:]
            _sig_track_save()

        # ── 翻转播报（只在交易时段；watch↔方向 不算翻转，方向↔方向 才算）。
        #    一律 warn：引擎的命中率只是略高于抛硬币，不值得用"致命"级（响铃+语音）打断你。──
        last_dir = _SIG_TRACK.setdefault("last_dir", {}).get(sym)
        conf = sig.get("confidence", 0)
        if direction in ("long", "short") and in_session:
            if last_dir in ("long", "short") and direction != last_dir and conf >= 60:
                rec = _sig_record()
                tail = f"。引擎历史命中 {rec['hit_rate']}%（{rec['n']} 次），仅供参考" if rec["n"] else ""
                now_ms = int(time.time() * 1000)
                _emit_event({
                    "id": f"sigflip-{now_ms}-{sym}", "ts": now_ms,
                    "kind": "diag", "etype": "SIG_FLIP", "level": "warn",
                    "symbol": sym, "name": "", "dir": "up" if direction == "long" else "down",
                    "price": sig.get("last"),
                    "text": f"🔄 信号翻转：{sym} {'看多' if last_dir == 'long' else '看空'} → "
                            f"{'看多' if direction == 'long' else '看空'}（置信 {conf}%）"
                            f"——原方向的持仓/计划需要重新看一眼{tail}",
                    "chg5": 0, "chg15": 0, "threshold": 0, "intl": False, "ai": "",
                })
        # 任何方向都更新记忆，避免"多(45)→多(70)"被误判成翻转
        if direction in ("long", "short", "watch"):
            _SIG_TRACK.setdefault("last_dir", {})[sym] = direction
    except Exception:
        pass


_SETTLE_VERSION = 2
_SETTLE_CLOSE_MIN = 15 * 60 + 30      # 15:30：日盘收盘后半小时，等日线把收盘价写全


async def _sig_settle_daily() -> dict:
    """结算：每个样本用"信号所在交易日之后的第一根日 K"的开→收判方向对错。
    · 按交易日：23:10 的夜盘信号属于次日交易日，要再往后一根才算"信号之后"。
      旧口径按自然日找，夜盘信号被拿去和一根在信号之前就已开盘的 K 线比。
    · 结算 K 线收盘满半小时后才结算，否则会把走了一半的行情当成最终结果。
    · 交易时段之外记下的旧样本（周末、收盘后）标 invalid，不计入战绩。
    结算规则一变就改 _SETTLE_VERSION，全部样本自动重算。"""
    from datetime import timedelta
    _sig_track_load()
    changed = False
    if _SIG_TRACK.get("settle_version") != _SETTLE_VERSION:
        for e in _SIG_TRACK["events"]:
            for k in ("settled", "hit", "ret_pct", "next_date", "invalid"):
                e.pop(k, None)
        _SIG_TRACK["settle_version"] = _SETTLE_VERSION
        changed = True
    now = datetime.now()
    todo = []
    for e in _SIG_TRACK["events"]:
        if e.get("invalid") or e.get("settled"):
            continue
        if e.get("ts") and not is_trading_time(datetime.fromtimestamp(e["ts"] / 1000)):
            e["invalid"] = "off_session"        # 同一份旧行情被重复计数的样本
            changed = True
            continue
        todo.append(e)
    n = 0
    if todo:
        dated: dict[str, list] = {}
        for sym in {e["symbol"] for e in todo}:
            try:
                bars = await get_daily(sym, max_age=3600)
            except Exception:
                bars = []
            rows = [(str(b.get("date") or b.get("datetime") or "")[:10], b) for b in bars]
            dated[sym] = sorted((r for r in rows if r[0]), key=lambda x: x[0])
        for e in todo:
            td = _event_td(e)
            hit_row = next(((d, b) for d, b in dated.get(e["symbol"], []) if td and d > td), None)
            if not hit_row:
                continue                        # 信号所在交易日之后还没有 K 线
            d, bar = hit_row
            try:
                bar_closed = datetime.strptime(d, "%Y-%m-%d") + timedelta(minutes=_SETTLE_CLOSE_MIN)
            except ValueError:
                continue
            if now < bar_closed:
                continue                        # 这根 K 线还没走完
            o, c = bar.get("open"), bar.get("close")
            if not o or c is None:
                continue
            e["next_date"] = d
            e["ret_pct"] = round((c - o) / o * 100, 2)
            e["hit"] = (e["direction"] == "long" and c > o) or (e["direction"] == "short" and c < o)
            e["settled"] = int(time.time() * 1000)
            n += 1
    if n or changed:
        _sig_track_save()
    return {"settled": n}


# 模拟引擎置信度门控缓存：{band: {n, hit_rate}}——从信号战绩同步
_SIM_BAND_ACC: dict[int, dict] = {}
# 品种级信号反指：{sym: {n, hit_rate, lo, hi}}。只放"显著差于抛硬币"的品种（见下）
_SYM_ANTI: dict[str, dict] = {}
# 置信度校准：{band: calibrated_pct}。只放样本足够、且明显过度自信的置信带
_SIG_CALIB: dict[int, float] = {}
_SIG_ACC_SYNCED = {"ts": 0.0}

# 下结论所需的最小样本数 / 反指的判定线
_ANTI_MIN_N = 20          # 6 个样本的 95% 区间是 3%–58%，什么也说明不了
_CALIB_MIN_N = 15


def _refresh_sim_band_acc() -> None:
    """从有效已结算样本聚合命中率：按置信带、按品种。
    样本不够就不下结论——此前"≥5 个样本、命中率<30% 就标反指"，把 1/6 的纯碱标成了反指。"""
    try:
        settled = _sig_valid_settled()
        bands: dict[int, list] = {}
        syms: dict[str, list] = {}
        for e in settled:
            b = int(e.get("confidence", 0) // 10) * 10
            bands.setdefault(b, []).append(bool(e["hit"]))
            syms.setdefault(e["symbol"], []).append(bool(e["hit"]))
        _SIM_BAND_ACC.clear()
        for b, hits in bands.items():
            _SIM_BAND_ACC[b] = {"n": len(hits), "hit_rate": round(sum(hits) / len(hits) * 100, 1)}
        _SYM_ANTI.clear()
        for s, hits in syms.items():
            k, n = sum(hits), len(hits)
            lo, hi = _wilson(k, n)
            if n >= _ANTI_MIN_N and hi is not None and hi < 50:     # 区间上沿都不到 50%：确实比抛硬币差
                _SYM_ANTI[s] = {"n": n, "hit_rate": round(k / n * 100, 1), "lo": lo, "hi": hi}
        _SIG_CALIB.clear()
        for b, hits in bands.items():
            if len(hits) >= _CALIB_MIN_N and sum(hits) / len(hits) * 100 <= b - 20:
                _SIG_CALIB[b] = round(sum(hits) / len(hits) * 100, 1)
        _SIG_ACC_SYNCED["ts"] = time.time()
    except Exception:
        pass


@app.get("/api/signal-accuracy")
async def signal_accuracy(settle: int = 1):
    """信号引擎战绩：命中率/平均幅度/分品种/分置信档——系统对自己的信号 accountable。"""
    stats: dict = {"total": 0, "hit": 0, "ret_signed": [], "by_conf": {}, "by_symbol": {}}
    if settle:
        await _sig_settle_daily()
    _refresh_sim_band_acc()   # 模拟引擎门控同步最新战绩
    settled = _sig_valid_settled()
    for e in settled:
        stats["total"] += 1
        stats["hit"] += 1 if e["hit"] else 0
        sg = e["ret_pct"] if e["direction"] == "long" else -e["ret_pct"]  # 方向化收益
        stats["ret_signed"].append(sg)
        band = f"{int(e.get('confidence', 0) // 10) * 10}-{int(e.get('confidence', 0) // 10) * 10 + 9}"
        stats["by_conf"].setdefault(band, {"n": 0, "hit": 0})
        stats["by_conf"][band]["n"] += 1
        stats["by_conf"][band]["hit"] += 1 if e["hit"] else 0
        stats["by_symbol"].setdefault(e["symbol"], {"n": 0, "hit": 0})
        stats["by_symbol"][e["symbol"]]["n"] += 1
        stats["by_symbol"][e["symbol"]]["hit"] += 1 if e["hit"] else 0
    n = stats["total"]
    rets = stats.pop("ret_signed")
    # ★ 维度归因：主证据（evidence[0]）分组的命中率——哪个维度最有预测力
    by_evidence: dict[str, dict] = {}
    for e in settled:
        ev0 = (e.get("evidence") or ["(无)"])[0]
        # 粗归维度：按关键词映射
        dim = "其他"
        for kw, d in [("增仓", "资金流"), ("减仓", "资金流"), ("趋势", "剧本"),
                      ("席位", "席位"), ("供需", "供需"), ("库存", "供需"),
                      ("外盘", "外盘"), ("WTI", "外盘"), ("高位", "剧本"), ("低位", "剧本")]:
            if kw in ev0:
                dim = d
                break
        by_evidence.setdefault(dim, {"n": 0, "hit": 0})
        by_evidence[dim]["n"] += 1
        by_evidence[dim]["hit"] += 1 if e["hit"] else 0

    lo, hi = _wilson(stats["hit"], n)
    _sig_track_load()
    evs = _SIG_TRACK["events"]
    out = {
        "ok": True, "total": n, "hits": stats["hit"],
        "hit_rate": round(stats["hit"] / n * 100, 1) if n else None,
        "ci": [lo, hi],
        "avg_ret_pct": round(sum(rets) / len(rets), 3) if rets else None,
        "cum_ret_pct": round(sum(rets), 2) if rets else None,
        "pending": sum(1 for e in evs if not e.get("invalid") and e.get("settled") is None),
        "invalid": sum(1 for e in evs if e.get("invalid")),
        "by_conf": {k: {"n": v["n"], "hit_rate": round(v["hit"] / v["n"] * 100, 1),
                        "ci": list(_wilson(v["hit"], v["n"]))}
                    for k, v in sorted(stats["by_conf"].items())},
        "by_symbol": {k: {"n": v["n"], "hit_rate": round(v["hit"] / v["n"] * 100, 1),
                          "ci": list(_wilson(v["hit"], v["n"]))}
                      for k, v in sorted(stats["by_symbol"].items(), key=lambda kv: -kv[1]["n"])},
        "by_dimension": {k: {"n": v["n"], "hit_rate": round(v["hit"] / v["n"] * 100, 1)}
                         for k, v in sorted(by_evidence.items(), key=lambda kv: -kv[1]["n"])
                         if v["n"] >= 5},
        "note": "口径：交易时段内的方向信号(置信≥50)，每品种每方向每交易日一条；"
                "用信号所在交易日之后第一根完整日 K 的开→收判对错；ci 为命中率的 95% 区间",
    }
    return out


@app.get("/api/behavior-regression")
async def behavior_regression():
    """周度对照：本周 vs 上周的笔数 / 金额 / 胜率 / 持时。只摆事实。
    旧版给 5 个指标各打"好/退"箭头再合成"改善 or 退步"——一周常常只有几笔交易，那是把噪声当趋势；
    其中"快开仓变少=好"的箭头，金额数据也并不支持。"""
    from datetime import timedelta
    now = datetime.now()
    this_monday = (now - timedelta(days=now.weekday())).replace(hour=0, minute=0, second=0, microsecond=0)
    last_monday = this_monday - timedelta(days=7)
    closed = [t for t in _load_trades() if t.get("status") == "closed"
              and t.get("result_pts") is not None and t.get("closed_ts")]

    def week_metrics(start_ms, end_ms):
        w = [t for t in closed if start_ms <= t["closed_ts"] < end_ms]
        if not w:
            return {"n": 0}
        ys = [y for y in (_t_yuan(t) for t in w) if y is not None]     # 跨品种只用金额
        wins = sum(1 for y in ys if y > 0)
        timed = [t for t in w if t.get("ts")]
        return {
            "n": len(w), "total_yuan": round(sum(ys), 1), "wins": wins, "losses": len(ys) - wins,
            "win_rate": round(wins / len(ys) * 100, 1) if ys else None,
            "avg_yuan": round(sum(ys) / len(ys), 1) if ys else None,
            "avg_hold_min": (round(sum((t["closed_ts"] - t["ts"]) / 60000 for t in timed) / len(timed), 1)
                             if timed else None),
        }

    return {"ok": True,
            "this_week": week_metrics(int(this_monday.timestamp() * 1000), int(now.timestamp() * 1000)),
            "last_week": week_metrics(int(last_monday.timestamp() * 1000), int(this_monday.timestamp() * 1000)),
            "note": "一周往往只有几笔交易，样本不足以判断'变好或变坏'，这里只并列两周的事实"}


def _position_advice(pos: dict, sig: dict) -> dict:
    """持仓健康评估 + 操作建议（持有/增仓/减仓/平仓 + 具体点位）
    ★ 个性化上下文：品种战绩 + 时段盈亏 + 近期行为——不再是通用建议，是'对你的建议'"""
    sym = pos.get("symbol", "")
    direction = pos.get("direction", "long")
    entry = pos.get("avg_entry") or 0
    pnl = pos.get("float_pnl") or 0
    lots = pos.get("lots") or 1

    # 信号方向 vs 持仓方向
    sig_dir = sig.get("direction", "watch")
    conf = sig.get("confidence", 0)
    trap = sig.get("trap_risk", 0) or 0
    aligned = (direction == "long" and sig_dir == "long") or (direction == "short" and sig_dir == "short")

    # 健康等级
    if aligned and conf >= 55 and trap < 60:
        health = "healthy"
        health_txt = "✅ 健康"
    elif aligned and conf >= 40:
        health = "caution"
        health_txt = "⚠️ 谨慎持有"
    elif trap >= 70:
        health = "danger"
        health_txt = "🔴 高危"
    elif not aligned and conf >= 55:
        health = "danger"
        health_txt = "🔴 信号反转"
    else:
        health = "caution"
        health_txt = "⚠️ 中性"

    # 操作建议 + 点位
    sign = 1 if direction == "long" else -1
    # 止损距离：当天波幅的一半，下限入场价的 0.8%（取不到行情时退回 0.8%）；目标 = 2 倍止损。
    # 旧版对所有品种一律用 15 个点（intraday_range 从来没人赋值，兜底的 30 再减半）——
    # 在 PTA 5000 的价位上 15 点是噪声，在原油 500 的价位上是 3%，同一句话对不同品种是两回事。
    _q = (_quote_cache.get(sym) or _quote_cache.get(_ths_pref(sym)) or (0, {}))[1] or {}
    try:
        day_range = float(_q.get("high") or 0) - float(_q.get("low") or 0)
    except (TypeError, ValueError):
        day_range = 0.0
    stop_pts = max(day_range * 0.5, entry * 0.008) if entry else 15
    stop_price = round(entry - sign * stop_pts, 1)
    target_price = round(entry + sign * stop_pts * 2, 1)  # 2:1 盈亏比

    if health == "healthy":
        # 引擎信号的历史命中率区间还跨着 50%（见 _sig_record）——不作为加仓依据，只给持有方案
        action = "持有"
        action_detail = f"止损 {stop_price}，目标 {target_price}，浮盈回撤 50% 离场（信号同向，但引擎命中率尚不足以支持加仓）"
    elif health == "caution":
        action = "持有观察"
        action_detail = f"收紧止损至 {stop_price}，若跌破立即离场"
    elif health == "danger" and pnl <= -stop_pts:
        action = "平仓"
        action_detail = f"已跌破 {stop_price}（信号{('多' if sig_dir=='long' else '空' if sig_dir=='short' else '观望')}，浮亏 {pnl:+.1f} 点），按止损执行"
    elif health == "danger":
        action = "减仓"
        action_detail = f"减半至 {lots/2 if lots >= 2 else '最少'} 手，止损收紧至 {stop_price}"
    else:
        action = "持有"
        action_detail = f"止损 {stop_price}，目标 {target_price}"

    # 组合证据
    evidence = []
    if sig.get("capital_flow"):
        evidence.append(f"资金{sig['capital_flow']}")
    if sig.get("regime"):
        evidence.append(f"{sig['regime']}")
    if trap >= 60:
        evidence.append(f"陷阱{trap}/100")

    # ★ 个性化上下文（把"你的历史"注入每条建议——这是从通用建议到教练建议的鸿沟）
    personal = []
    try:
        rp = _risk_profile()
        pref = _ths_pref(sym)
        sv = rp.get("symbols", {}).get(pref, {})
        if sv.get("n"):
            side = "多" if direction == "long" else "空"
            side_n = sv.get(f"{'long' if direction == 'long' else 'short'}_n", 0)
            side_y = sv.get(f"{'long' if direction == 'long' else 'short'}_yuan", 0)
            verdict_txt = {"停": "🚫 判停品种", "减": "⚠️ 手数减半", "留": ""}.get(sv.get("verdict", ""), "")
            personal.append(f"你做{pref} {side} 历史共 {side_n} 笔合计 {_fmt_yuan(side_y).replace(' 元', '')} 元"
                            + (f"，{verdict_txt}" if verdict_txt else ""))
    except Exception:
        pass
    try:
        now_h = datetime.now().hour
        # 按金额、用完整历史；样本不足 30 笔的钟点不提（几个点的均值说明不了什么）
        h_stat = (_history_facts().get("hours") or {}).get(now_h) or {}
        if h_stat.get("n", 0) >= 30:
            personal.append(f"{now_h:02d} 时历史 {h_stat['n']} 笔均 {h_stat['avg']:+,.0f} 元"
                            f"（胜率 {h_stat.get('win_rate', 0):.0f}%"
                            + ("，统计上确实在亏" if (h_stat.get("t") or 0) <= -2 else "") + "）")
    except Exception:
        pass
    try:
        today = _trading_day()
        today_log = [l for l in _SHIELD_STATE["trade_log"] if l.get("date") == today]
        if len(today_log) >= 3:
            personal.append(f"今日已开 {len(today_log)} 笔")
        # 最近一笔平仓到现在多久（只陈述；快开仓本身并不比别的单子更差，所以不加警示符号）
        recent_closes = sorted([l for l in today_log if l.get("closed_ts")],
                               key=lambda l: l["closed_ts"])
        if recent_closes:
            gap_min = (int(time.time() * 1000) - recent_closes[-1]["closed_ts"]) / 60000
            if gap_min < 10:
                personal.append(f"上笔平仓在 {gap_min:.0f} 分钟前")
    except Exception:
        pass

    return {
        "symbol": sym,
        "direction": direction,
        "lots": lots,
        "entry": entry,
        "float_pnl": pnl,
        "health": health,
        "health_txt": health_txt,
        "action": action,
        "action_detail": action_detail,
        "stop_price": stop_price,
        "target_price": target_price,
        "signal_dir": sig_dir,
        "signal_conf": conf,
        "trap_risk": trap,
        "evidence": "；".join(evidence[:3]),
        "personal": " · ".join(personal[:3]) if personal else "",
    }


_POS_HEALTH_LAST: dict[str, str] = {}  # symbol → last health（变化才推送，防轰炸）


async def _pos_health_monitor():
    """持仓健康监控：基于 THS 扫描结果（不依赖镜像），健康状态变化时推事件流+飞书"""
    while True:
        await asyncio.sleep(45)
        try:
            if not is_trading_time(datetime.now()):
                continue
            # ★ 优先用 THS 实时持仓（不管镜像开没开），兜底用应用内记录
            positions = THS_SYNC.get("positions") or []
            if not positions:
                # 兜底：应用内镜像/手动持仓
                trades = _load_trades()
                positions = []
                for t in trades:
                    if _is_real_live(t) or t.get("source") == "ths-sync":
                        positions.append({
                            "symbol": t["symbol"], "direction": t["direction"],
                            "lots": t.get("lots", 1), "avg_entry": t.get("entry"),
                            "float_pnl": None,
                        })
            if not positions:
                _POS_HEALTH_LAST.clear()
                continue
            rp_syms = _risk_profile().get("symbols")
            for pos in positions:
                sym = _ths_pref(pos.get("symbol", ""))
                try:
                    snap = await psych_snapshot(sym)
                    sig = _signal_from_snapshot(sym, snap, rp_syms)
                except Exception:
                    continue
                adv = _position_advice(pos, sig)
                health = adv["health"]
                prev = _POS_HEALTH_LAST.get(sym)
                _POS_HEALTH_LAST[sym] = health
                if prev is None or prev == health:
                    continue  # 首次或未变化不推
                now_ms = int(time.time() * 1000)
                symbol_txt = f"{pos.get('symbol')} {'多' if pos['direction']=='long' else '空'}"
                if health == "danger":
                    text = f"🔴 持仓健康恶化：{symbol_txt} {prev}→高危。{adv['action']}：{adv['action_detail']}"
                    level = "fatal"
                elif health == "healthy" and prev == "danger":
                    text = f"✅ 持仓恢复健康：{symbol_txt} 高危→健康。{adv['action']}：{adv['action_detail']}"
                    level = "info"
                else:
                    text = f"⚠️ 持仓状态变化：{symbol_txt} {prev}→{health}。{adv['action']}：{adv['action_detail']}"
                    level = "warn"
                _emit_event({
                    "id": f"poshealth-{now_ms}-{sym}", "ts": now_ms,
                    "kind": "diag", "etype": "POS_HEALTH", "level": level,
                    "symbol": sym, "name": "", "dir": "down" if health == "danger" else "up",
                    "price": pos.get("avg_entry"),
                    "text": text, "chg5": 0, "chg15": 0, "threshold": 0,
                    "intl": False, "ai": "",
                }, feishu=True, feishu_text=f"🛡️ 持仓健康预警\n{symbol_txt}\n{text}")
        except Exception:
            pass


@app.get("/api/position-advice")
async def position_advice():
    """持仓实时健康 + 操作建议。
    优先用 THS 实时扫描持仓（不依赖镜像），兜底用应用内记录。"""
    # ★ THS 实时持仓（不管镜像开没开）
    positions = THS_SYNC.get("positions") or []
    if not positions:
        # 兜底：应用内持仓
        trades = _load_trades()
        for t in trades:
            if (t.get("status") == "open" and
                (t.get("source") in (None, "", "ths-sync"))):
                q = _quote_cache.get(t["symbol"], (0, {}))[1] or {}
                price = q.get("last") or t.get("entry")
                sign = 1 if t["direction"] == "long" else -1
                pnl = round(sign * ((price or t.get("entry", 0)) - t.get("entry", 0)), 1) if price else None
                positions.append({
                    "symbol": t["symbol"], "direction": t["direction"],
                    "lots": t.get("lots", 1), "avg_entry": t.get("entry"),
                    "float_pnl": pnl,
                })
    if not positions:
        return {"ok": True, "positions": [], "note": "当前无持仓"}
    rp_syms = _risk_profile().get("symbols")
    results = []
    for pos in positions:
        sym = _ths_pref(pos.get("symbol", ""))
        try:
            snap = await psych_snapshot(sym)
            sig = _signal_from_snapshot(sym, snap, rp_syms)
        except Exception:
            sig = {"direction": "watch", "confidence": 0, "trap_risk": 0,
                   "capital_flow": "", "regime": "", "evidence": []}
        adv = _position_advice(pos, sig)
        sv = (rp_syms or {}).get(sym)
        if sv and sv.get("verdict") == "停":
            adv["risk_note"] = f"G12 判停品种"
        elif sv and sv.get("verdict") == "减":
            adv["risk_note"] = "手数减半品种"
        else:
            adv["risk_note"] = ""
        results.append(adv)
    return {"ok": True, "positions": results, "count": len(results)}


@app.get("/api/premarket-check")
async def premarket_check():
    """盘前就绪检查：一条端点确认全部子系统状态"""
    checks = []

    # ① 服务自身
    checks.append(("系统", True, "运行中"))

    # ② THS 客户端
    ths_ok = _ths_hwnd() is not None
    checks.append(("期货通", ths_ok, "已打开" if ths_ok else "未打开（请启动同花顺期货通）"))

    # ③ 盯屏同步
    checks.append(("盯屏", THS_SYNC["enabled"], "已开启" if THS_SYNC["enabled"] else "未开启"))

    # ④ 镜像
    checks.append(("镜像", THS_SYNC["mirror"], "已开启" if THS_SYNC["mirror"] else "未开启（建议开启）"))

    # ⑤ AI 服务
    cfg = load_config()
    ai_ok = bool(cfg.get("api_keys", {}).get(cfg.get("provider", "")))
    checks.append(("AI", ai_ok, f"{cfg.get('provider', '?')} 已配置" if ai_ok else "未配置"))

    # ⑥ 实录风控
    rp = _risk_profile()
    stops = [s for s, v in rp.get("symbols", {}).items() if v.get("verdict") == "停"]
    checks.append(("风控", True, f"{len(stops)} 品种判停" if stops else "无判停"))

    # ⑦ 飞书
    fs_ok = bool((cfg.get("feishu") or {}).get("app_id"))
    checks.append(("飞书", fs_ok, "已配置" if fs_ok else "未配置"))

    # ⑧ 自选品种
    watch = sorted(set(_MONITOR["watch"]) or set())
    checks.append(("自选", len(watch) > 0, f"{len(watch)} 个" if watch else "空"))

    # ⑨ 账户权益（0=未设：风险预算/建议手数按兜底算，建议在设置里填写）
    acct_size = float(cfg.get("discipline", {}).get("account_size") or 0)
    checks.append(("账户权益", acct_size > 0,
                   f"{acct_size:,.0f} 元" if acct_size > 0 else "未设置（建议手数类建议退化，⚙ 设置里填）"))

    all_ok = all(ok for _, ok, _ in checks)
    return {"ok": True, "ready": all_ok,
            "summary": "✅ 全部就绪" if all_ok else "⚠️ 有待处理项",
            "checks": [{"name": n, "ok": ok, "detail": d} for n, ok, d in checks]}


@app.post("/api/psych/{symbol}/ai")
async def psych_ai(symbol: str):
    symbol = symbol.strip().upper()
    try:
        snap = await psych_snapshot(symbol)
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"快照计算失败：{e}")
    context = psy.to_context_text(snap)
    nblk, vblk, fblk = await asyncio.gather(_news_context(3), _variety_news_context(symbol, 2), _fund_blk(symbol))
    context += "".join("\n\n" + b for b in (nblk, vblk, fblk) if b)
    sblk = await _seat_blk(symbol, (snap or {}).get("change_pct"))
    if sblk:
        context += "\n\n" + sblk
    flaw = _flaw_context()
    profile = (_profile_context() or "（未填写）") + "\n" + (_position_context() or "当前无持仓")
    if flaw:
        profile += "\n\n" + flaw
    prompt = PSYCH_AI_PROMPT.format(context=context, profile=profile)
    try:
        advice = await _llm_text_retry(prompt, max_tokens=2400)
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"AI 解读失败：{e}")
    return {"ok": True, "symbol": symbol, "snapshot": snap, "advice": advice}


_realtime_cache: dict[str, tuple[float, dict]] = {}


@app.get("/api/ai/realtime")
async def ai_realtime(symbol: str, force: int = 0):
    """盘中快评：把此刻的博弈快照交给 AI，输出 300 字内的资金视角点评（5 分钟缓存）"""
    symbol = symbol.strip().upper()
    loop_now = asyncio.get_event_loop().time()
    cached = _realtime_cache.get(symbol)
    if cached and not force and loop_now - cached[0] < 300:
        return cached[1]
    try:
        snap = await psych_snapshot(symbol)
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"快照获取失败：{e}")
    context = psy.to_context_text(snap)
    nblk, vblk, fblk = await asyncio.gather(_news_context(3), _variety_news_context(symbol, 2), _fund_blk(symbol))
    context += "".join("\n\n" + b for b in (nblk, vblk, fblk) if b)
    sblk = await _seat_blk(symbol, (snap or {}).get("change_pct"))
    if sblk:
        context += "\n\n" + sblk
    holds = [t for t in _load_trades() if t.get("status") == "open" and t.get("symbol") == symbol]
    hold_txt = "；".join(
        f"{'多' if h['direction'] == 'long' else '空'} {h.get('lots', 1)}手 @ {h['entry']}"
        for h in holds
    ) if holds else "无持仓"
    prompt = f"""你是资金博弈快评员。基于以下此刻的博弈快照，写 300 字以内的盘中快评（Markdown）。

{context}

用户持仓：{hold_txt}

格式：**资金在做什么**（1-2 句：主力/投机此刻的行为证据）→ **散户在想什么**（1-2 句：群体心理与可能动作）→ **顺应结论**（明确：顺/避/等，给具体价位）→ **风险一句**（最可能打脸的场景）。有持仓时兼顾其应对。不构成投资建议。"""
    reply = await _llm_text_retry(prompt, max_tokens=1200)
    result = {
        "ok": True,
        "symbol": symbol,
        "name": snap.get("name", ""),
        "last": snap.get("last"),
        "generated_at": datetime.now().strftime("%m-%d %H:%M:%S"),
        "analysis": reply,
    }
    _realtime_cache[symbol] = (loop_now, result)
    return result


# ---------------------------------------------------------------- 盯盘（价格异动 + 博弈事件流）

_MONITOR = {
    "events": [],       # 事件（新在后，内存保留最近 100 条）
    "cooldown": {},     # (symbol, dir) -> loop time，防轰炸
    "watch": set(),     # 前端自选注册
    "last_check": None,
}
MONITOR_INTERVAL = 15.0   # 盯盘提速：夜盘实时性（原 30s；hq 快路径单品种 ~0.2s，16 品种轮询压力可控）
MONITOR_COOLDOWN = 900.0
MONITOR_MAX_EVENTS = 100

_EQUITY_RE = re.compile(r"^(IF|IH|IC|IM)\d")
_BOND_RE = re.compile(r"^(T|TF|TS|TL)\d")


def _monitor_threshold(symbol: str, mult: float) -> float:
    """5 分钟急涨急跌阈值（%），按品种波动特征适配"""
    if _EQUITY_RE.match(symbol):
        base = 0.2
    elif _BOND_RE.match(symbol):
        base = 0.1
    elif symbol.startswith(("AU", "AG")):
        base = 0.3
    else:
        base = 0.5
    return base * mult


def _emit_event(event: dict, feishu: bool = False, feishu_text: str = ""):
    _MONITOR["events"].append(event)
    if len(_MONITOR["events"]) > MONITOR_MAX_EVENTS:
        _MONITOR["events"] = _MONITOR["events"][-MONITOR_MAX_EVENTS:]
    if feishu and feishu_text:
        asyncio.create_task(_feishu_push(feishu_text))


async def _ai_comment_for_event(event: dict):
    """异动事件的 AI 一句话解读（资金博弈视角）"""
    name = event.get("name") or ""
    pos = event.get("pos_chg")
    pos_line = f"，近 15 分钟持仓{'增加' if pos > 0 else '减少'} {abs(pos):.0f}" if pos else ""
    prompt = (
        f"你是资金博弈盯盘员。刚检测到异动：{event['symbol']}（{name}）最近 5 分钟"
        f"{'急涨' if event['dir'] == 'up' else '跳水'} {event['chg5']:+.2f}%，现价 {event['price']}；"
        f"日内 {event['day_chg'] if event['day_chg'] is not None else '--'}%{pos_line}。"
        f"用一两句话说清：这笔异动更可能是谁在动手（主力/投机/散户跟风）、散户此刻的典型反应是什么、要注意什么。"
        f"口语化，80 字以内，不构成投资建议。"
    )
    try:
        reply = await _call_ai_simple([{"role": "user", "content": prompt}])
        event["ai"] = reply or "（AI 未返回有效解读，可稍后重试）"
    except Exception as e:
        event["ai"] = f"（AI 解读失败：{str(e)[:220]}）"
    await _feishu_push(
        f"🤖 盯盘异动\n{event['symbol']}（{name}）5分钟{'急涨' if event['dir'] == 'up' else '跳水'} {event['chg5']:+.2f}%，现价 {event['price']}\n"
        f"日内 {event['day_chg'] if event['day_chg'] is not None else '--'}%{pos_line}\n\n💡 {str(event['ai'])[:600]}"
    )


async def _check_symbol(sym: str, mult: float):
    try:
        rows = await get_minute(sym, "1")
    except Exception:
        return
    if len(rows) < 3:
        return
    last = rows[-1]
    ref5 = rows[-6] if len(rows) >= 6 else rows[0]
    ref15 = rows[-16] if len(rows) >= 16 else rows[0]
    if not last.get("close") or not ref5.get("close"):
        return
    chg5 = (last["close"] / ref5["close"] - 1) * 100
    chg15 = (last["close"] / ref15["close"] - 1) * 100 if ref15.get("close") else 0.0
    threshold = _monitor_threshold(sym, mult)
    if abs(chg5) < threshold:
        return
    direction = "up" if chg5 > 0 else "down"
    now_ts = asyncio.get_event_loop().time()
    if now_ts - _MONITOR["cooldown"].get((sym, direction), 0) < MONITOR_COOLDOWN:
        return
    _MONITOR["cooldown"][(sym, direction)] = now_ts
    quote = _quote_cache.get(sym, (0, {}))[1]
    directory = await get_directory(max_age=3600)
    pos_chg = (last["close"] and last.get("position") and ref15.get("position")
               and last["position"] - ref15["position"]) or None
    event = {
        "id": f"{sym}-{direction}-{int(now_ts)}",
        "ts": int(datetime.now().timestamp() * 1000),
        "symbol": sym,
        "name": directory.get(sym, {}).get("name", ""),
        "dir": direction,
        "chg5": round(chg5, 2),
        "chg15": round(chg15, 2),
        "day_chg": quote.get("change_pct"),
        "price": last["close"],
        "from": ref5["close"],
        "pos_chg": pos_chg,
        "threshold": round(threshold, 2),
        "ai": None,
    }
    _emit_event(event)
    asyncio.create_task(_ai_comment_for_event(event))


def _check_intl(hist: list, sensitivity: float):
    """国际品种 5 分钟急涨急跌检测"""
    now_ts = hist[-1][0]
    cur = hist[-1][1]
    ref5 = next((p for t, p in reversed(hist) if now_ts - t >= 280), None)
    if not ref5 or not cur:
        return
    for d in _INTL_DEFS:
        sym = d["symbol"]
        last, base = cur.get(sym), ref5.get(sym)
        if not last or not base:
            continue
        chg5 = (last / base - 1) * 100
        threshold = d["threshold"] * sensitivity
        if abs(chg5) < threshold:
            continue
        direction = "up" if chg5 > 0 else "down"
        if now_ts - _MONITOR["cooldown"].get((sym, direction), 0) < MONITOR_COOLDOWN:
            continue
        _MONITOR["cooldown"][(sym, direction)] = now_ts
        snap = _intl_cache["by_sym"].get(sym, {})
        event = {
            "id": f"{sym}-{direction}-{int(now_ts)}",
            "ts": int(datetime.now().timestamp() * 1000),
            "symbol": sym,
            "name": d["name"],
            "dir": direction,
            "chg5": round(chg5, 2),
            "chg15": None,
            "day_chg": snap.get("chg_pct"),
            "price": last,
            "from": base,
            "pos_chg": None,
            "threshold": round(threshold, 2),
            "ai": None,
            "intl": True,
        }
        _emit_event(event)
        asyncio.create_task(_ai_comment_for_event(event))


async def monitor_loop():
    """盯盘双轨：国际品种 24 小时 + 国内品种（自选+持仓+预警）按各自交易时段"""
    await asyncio.sleep(20)
    hist: list[tuple[float, dict]] = []
    while True:
        try:
            mon_cfg = (load_config().get("monitor") or DEFAULT_CONFIG["monitor"])
            if mon_cfg.get("enabled", True):
                try:
                    items = await fetch_intl()
                except Exception:
                    items = _intl_cache.get("items") or []
                now_ts = asyncio.get_event_loop().time()
                prices = {it["symbol"]: it.get("last") for it in items if it.get("last") is not None}
                if prices:
                    hist.append((now_ts, prices))
                    hist = hist[-40:]
                    _check_intl(hist, mon_cfg.get("sensitivity", 1.0))
                if is_trading_time():
                    symbols = set(_MONITOR["watch"])
                    try:
                        symbols |= {
                            str(t["symbol"]).upper()
                            for t in _load_trades()
                            if t.get("status") == "open"
                        }
                    except Exception:
                        pass
                    symbols |= {a["symbol"] for a in _load_alerts() if not a.get("fired_ts")}
                    for sym in sorted(symbols):
                        if domestic_session_active(_variety_prefix(sym)):
                            await _check_symbol(sym, mon_cfg.get("sensitivity", 1.0))
                    await _check_alerts()
                _MONITOR["last_check"] = datetime.now().strftime("%H:%M:%S")
        except Exception:
            pass
        await asyncio.sleep(MONITOR_INTERVAL)


@app.get("/api/monitor/events")
async def monitor_events(limit: int = 30):
    mon_cfg = (load_config().get("monitor") or DEFAULT_CONFIG["monitor"])
    return {
        "ok": True,
        "enabled": mon_cfg.get("enabled", True),
        "sensitivity": mon_cfg.get("sensitivity", 1.0),
        "last_check": _MONITOR["last_check"],
        "events": list(reversed(_MONITOR["events"]))[:limit],
    }


class MonitorCfgIn(BaseModel):
    enabled: bool = True
    sensitivity: float = 1.0


@app.post("/api/monitor/config")
async def set_monitor_config(body: MonitorCfgIn):
    cfg = load_config()
    mon = cfg.get("monitor") or dict(DEFAULT_CONFIG["monitor"])
    mon["enabled"] = body.enabled
    mon["sensitivity"] = round(min(max(body.sensitivity, 0.25), 3.0), 2)
    cfg["monitor"] = mon
    save_config(cfg)
    return {"ok": True}


@app.api_route("/api/monitor/test", methods=["GET", "POST"])
async def monitor_test():
    """构造一条模拟异动事件，端到端验证盯盘提醒链路（浏览器地址栏可直接触发）"""
    sym = "SC0"
    try:
        snap = await psych_snapshot(sym)
        last_close = snap.get("last") or 585.0
        name = snap.get("name") or "上海原油连续"
    except Exception:
        last_close, name = 585.0, "上海原油连续"
    event = {
        "id": f"{sym}-test-{int(asyncio.get_event_loop().time() * 1000)}",
        "ts": int(datetime.now().timestamp() * 1000),
        "symbol": sym,
        "name": name,
        "dir": "up",
        "chg5": 0.85,
        "chg15": 1.2,
        "day_chg": 1.5,
        "price": last_close,
        "from": round(last_close / 1.0085, 1),
        "pos_chg": 1234,
        "threshold": 0.5,
        "ai": None,
        "simulated": True,
    }
    _emit_event(event)
    asyncio.create_task(_ai_comment_for_event(event))
    return {"ok": True, "id": event["id"]}


# ---------------------------------------------------------------- 博弈异变监控（散户陷阱雷达）

_psych_prev: dict[str, dict] = {}
_psych_cool: dict[tuple, float] = {}


async def psych_watch_loop():
    """每 90 秒对比各品种博弈快照：行情阶段切换 / 资金定性翻转 / 陷阱指数升高 → 事件流。
    这是"散户怎么想"的实时预警线。"""
    await asyncio.sleep(60)
    while True:
        try:
            now = datetime.now()
            if is_trading_time(now) or (now.weekday() < 5 and 20 <= now.hour < 24):
                syms = ({s.upper() for s in _MONITOR["watch"]}
                        | {t["symbol"] for t in _load_trades() if t.get("status") == "open"}
                        | set(_load_profile().get("symbols") or []))
                for sym in sorted(syms)[:8]:
                    await _psych_check(sym)
        except Exception:
            pass
        await asyncio.sleep(90)


async def _psych_check(sym: str) -> None:
    try:
        snap = await psych_snapshot(sym)
    except Exception:
        return
    cur = {
        "regime": snap["regime"]["key"],
        "trap": snap["parties"]["retail"]["trap_risk"],
        "capital": snap["capital"].get("state5") or "",
    }
    prev = _psych_prev.get(sym)
    _psych_prev[sym] = cur
    if not prev:
        return  # 首轮建档
    loop_now = asyncio.get_event_loop().time()
    name = snap.get("name") or sym

    def _emit(ctype: str, text: str, feishu: bool = False, level: str = "info"):
        key = (sym, ctype)
        if loop_now - _psych_cool.get(key, -1e9) < 900:
            return
        _psych_cool[key] = loop_now
        _emit_event({
            "id": f"psych-{sym}-{ctype}-{int(loop_now)}",
            "ts": int(datetime.now().timestamp() * 1000),
            "kind": "psych", "etype": ctype, "level": level,
            "symbol": sym, "name": name, "dir": "up",
            "price": snap.get("last"), "text": text,
            "chg5": 0.0, "chg15": 0.0, "threshold": 0.0, "intl": True, "ai": "",
        }, feishu=feishu, feishu_text=f"📡 博弈雷达 · {sym}（{name}）\n{text}\n现价 {snap.get('last')}")

    # 行情阶段切换（最重要的结构事件）
    if prev["regime"] != cur["regime"]:
        _emit("regime",
              f"{sym} 行情阶段切换：{psy.PLAYBOOKS[prev['regime']]['label']} → {psy.PLAYBOOKS[cur['regime']]['label']}"
              f"——散户剧本已变，重新审视持仓方向",
              feishu=True, level="warn")
    # 资金定性翻转（持仓×价格组合变化）
    if prev["capital"] and cur["capital"] and prev["capital"] != cur["capital"]:
        _emit("capital", f"{sym} 资金定性翻转：{prev['capital']} → {cur['capital']}（持仓×价格组合变化）")
    # 陷阱指数跨入高危区
    if prev["trap"] < 70 <= cur["trap"]:
        _emit("trap", f"{sym} 散户陷阱指数升至 {cur['trap']}/100（{snap['regime']['label']}）——警惕典型散户行为高发",
              feishu=True, level="warn")


# ---------------------------------------------------------------- 交易记录 + 诊断引擎

TRADES_FILE = BASE_DIR / "trades.json"


def _atomic_write(path: Path, text: str) -> None:
    """先写临时文件再 os.replace 原子替换（同卷原子）——强杀进程/断电也不会再产生半截 JSON。
    2026-10-29 事故教训：taskkill /F 撞上 write_text 导致 auto_trades.json 截断成空表。"""
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, path)


def _backup_corrupt(path: Path) -> None:
    """解析失败时把坏文件留底成 .bad（只留一份）——防"空表回写"把可抢救数据彻底抹掉"""
    try:
        bak = path.with_name(path.name + ".bad")
        if path.exists() and not bak.exists():
            os.replace(path, bak)
    except Exception:
        pass


TRADES_ARCHIVE_FILE = BASE_DIR / "trades_archive.json"


def _load_full_trades() -> list[dict]:
    """完整历史 = 档案(2026-11-02 前全量) + 主记录(重大亏损留存+此后新交易)，按 id 去重——
    留存单两边都有，防重复计数。实录风控/月度曲线等统计引擎用这个，保证判定建立在
    真实盈亏分布上（主记录只留伤疤会让 M0 这类盈利品种被误判）。"""
    seen: dict[str, dict] = {}
    if TRADES_ARCHIVE_FILE.exists():
        try:
            for t in json.loads(TRADES_ARCHIVE_FILE.read_text(encoding="utf-8")):
                if t.get("id"):
                    seen[t["id"]] = t
        except Exception:
            _backup_corrupt(TRADES_ARCHIVE_FILE)
    for t in _load_trades():  # 主记录覆盖同 id（保留最新状态）
        if t.get("id"):
            seen[t["id"]] = t
    return list(seen.values())


_TRADES_CACHE = {"mt": 0.0, "data": []}


def _load_trades() -> list[dict]:
    """trades.json 带_mtime 缓存：多路由高频调用，避免每次全文件解析（~700KB×N）。
    写入方（增删改）都会紧跟 _save_trades 更新缓存，外部改动靠 mtime 自动失效。"""
    try:
        mt = TRADES_FILE.stat().st_mtime
        if mt == _TRADES_CACHE["mt"]:
            return _TRADES_CACHE["data"]
        data = json.loads(TRADES_FILE.read_text(encoding="utf-8"))
        _TRADES_CACHE.update(mt=mt, data=data)
        return data
    except Exception:
        _backup_corrupt(TRADES_FILE)
        return _TRADES_CACHE.get("data") or []


GATE_LOG_FILE = BASE_DIR / "gate_log.json"


_GATE_LOG_CACHE = {"mt": 0.0, "data": []}


def _load_gate_log() -> list[dict]:
    """开仓闸门拦截记录（被拦下的尝试——防线战果，也是行为模式的证据）。mtime 缓存同 trades。"""
    try:
        mt = GATE_LOG_FILE.stat().st_mtime
        if mt == _GATE_LOG_CACHE["mt"]:
            return _GATE_LOG_CACHE["data"]
        data = json.loads(GATE_LOG_FILE.read_text(encoding="utf-8"))
        _GATE_LOG_CACHE.update(mt=mt, data=data)
        return data
    except Exception:
        _backup_corrupt(GATE_LOG_FILE)
        return _GATE_LOG_CACHE.get("data") or []


def _save_gate_log(items: list[dict]) -> None:
    try:
        _atomic_write(GATE_LOG_FILE, json.dumps(items[-200:], ensure_ascii=False, indent=2))
        _GATE_LOG_CACHE.update(mt=GATE_LOG_FILE.stat().st_mtime, data=items[-200:])
    except Exception:
        pass


def _save_trades(trades: list[dict]) -> None:
    try:
        _atomic_write(TRADES_FILE, json.dumps(trades, ensure_ascii=False, indent=2))
        _TRADES_CACHE.update(mt=TRADES_FILE.stat().st_mtime, data=trades)
    except Exception:
        pass


def _init_trail(entry: float, stop_points: float, target_points: float,
                trail_points: float = 0, trail_arm: float = 0) -> dict:
    """持仓动态止盈（追踪止盈）初始状态"""
    return {
        "points": round(trail_points or stop_points * 0.5, 1),
        "arm": round(trail_arm or stop_points, 1),
        "target": target_points,
        "peak": entry,
        "active": False,
        "triggered": False,
        "partial_done": False,
    }


def _trail_state(t: dict, price: float) -> list[dict]:
    """更新单笔持仓的追踪止盈状态；返回本轮产生的提示事件"""
    tr = t.get("trail")
    if not tr or t.get("status") != "open" or not price:
        return []
    events: list[dict] = []
    sign = 1 if t["direction"] == "long" else -1
    pnl = sign * (price - t["entry"])
    if sign * (price - tr["peak"]) > 0:
        tr["peak"] = price
    if not tr["active"] and pnl >= tr["arm"]:
        tr["active"] = True
        events.append({"etype": "arm", "price": price, "pnl": round(pnl, 1),
                       "line": round(tr["peak"] - sign * tr["points"], 2)})
    if not tr["partial_done"] and tr.get("target") and pnl >= tr["target"]:
        tr["partial_done"] = True
        events.append({"etype": "partial", "price": price, "pnl": round(pnl, 1),
                       "line": round(tr["peak"] - sign * tr["points"], 2)})
    if tr["active"] and not tr["triggered"]:
        line = round(tr["peak"] - sign * tr["points"], 2)
        if sign * (line - price) >= 0:
            tr["triggered"] = True
            events.append({"etype": "trigger", "price": price, "pnl": round(pnl, 1), "line": line})
    return events


TRAIL_TEXT = {
    "arm": "🎯 {sym} {d}浮盈 +{pnl:.0f} 点，移动止盈激活：峰值 {peak} 回撤 {points:.0f} 点即离场（追踪线 {line}）",
    "partial": "📍 {sym} {d}浮盈 +{pnl:.0f} 点已达目标位：建议减仓 1/2，剩余改用移动止盈（追踪线 {line}）",
    "trigger": "✅ {sym} {d}移动止盈触发：{verb}追踪线 {line}，建议离场锁盈（当前浮盈 {pnl:+.0f} 点）",
}


async def trail_loop():
    """动态止盈巡检：持仓单每 30 秒更新追踪止盈状态，触发提示进事件流 + 飞书"""
    await asyncio.sleep(25)
    while True:
        try:
            now = datetime.now()
            if is_trading_time(now) or (now.weekday() < 5 and 20 <= now.hour < 24):
                trades = _load_trades()
                open_trades = [t for t in trades if t.get("status") == "open" and t.get("trail")]
                if open_trades:
                    loop_now = asyncio.get_event_loop().time()
                    prices: dict[str, float] = {}
                    for sym in {t["symbol"] for t in open_trades}:
                        ts, q = _quote_cache.get(sym, (0, {}))
                        price = (q or {}).get("last")
                        if not price or loop_now - ts > 10:
                            try:
                                price = (await fetch_quote(sym)).get("last")
                            except Exception:
                                price = None
                        if price:
                            prices[sym] = price
                    changed = False
                    for t in open_trades:
                        price = prices.get(t["symbol"])
                        if not price:
                            continue
                        events = _trail_state(t, price)
                        if events:
                            changed = True
                            d = "多" if t["direction"] == "long" else "空"
                            for ev in events:
                                text = TRAIL_TEXT[ev["etype"]].format(
                                    sym=t["symbol"], d=d, pnl=ev["pnl"],
                                    peak=round(t["trail"]["peak"], 1), points=t["trail"]["points"],
                                    line=ev["line"], verb="跌破" if t["direction"] == "long" else "升破",
                                )
                                _emit_event({
                                    "id": f"{t['symbol']}-trail-{ev['etype']}-{t['id']}",
                                    "ts": int(datetime.now().timestamp() * 1000),
                                    "kind": "trail", "etype": ev["etype"],
                                    "symbol": t["symbol"], "dir": "up" if t["direction"] == "long" else "down",
                                    "price": price, "line": ev["line"], "pnl": ev["pnl"],
                                    "text": text,
                                    "chg5": 0.0, "chg15": 0.0, "threshold": 0.0, "intl": True, "ai": "",
                                }, feishu=True, feishu_text=text)
                    if len(_MONITOR["events"]) > MONITOR_MAX_EVENTS:
                        _MONITOR["events"] = _MONITOR["events"][-MONITOR_MAX_EVENTS:]
                    if changed:
                        _save_trades(trades)
        except Exception:
            pass
        await asyncio.sleep(30)


# ---------------------------------------------------------------- 交割单导入（真实成交 → 交易记录）

# 交割单/成交流水列名别名（各家期货公司导出格式差异；
# "买/卖"、"开/平" 为监控中心结算月报（安粮等）原生列名）
_IMPORT_COL_ALIAS = {
    "date": ("成交日期", "交易日期", "日期", "交易日"),
    "time": ("成交时间", "时间", "成交时点"),
    "contract": ("合约", "合约代码", "合约编号", "instrument", "证券代码"),
    "dir": ("买卖", "买/卖", "方向", "买卖方向", "交易方向"),
    "offset": ("开平", "开/平", "开平仓", "开平标志", "开平类型"),
    "price": ("成交价", "价格", "成交价格", "发生价格"),
    "lots": ("成交量", "手数", "数量", "成交数量"),
    "fee": ("手续费", "费用", "手续费金额", "成交手续费"),
    "close_pnl": ("平仓盈亏",),
}
_DIR_LONG = ("买", "买入", "b", "buy", "多")
_DIR_SHORT = ("卖", "卖出", "s", "sell", "空")
_OPEN_KW = ("开", "o")
_CLOSE_KW = ("平", "c")


def _imp_num(v) -> Optional[float]:
    try:
        s = str(v).strip().replace(",", "").replace("，", "")
        if not s or s in ("--", "-"):
            return None
        return float(s)
    except (TypeError, ValueError):
        return None


def _imp_dt(date_s: str, time_s: str):
    """交割单日期时间解析：2026-09-14 / 2026/9/14 / 20260914 × 21:05:32 / 09:05 / 9:05 / 空"""
    d = str(date_s or "").strip().replace("/", "-").replace(".", "-")
    if len(d) == 8 and d.isdigit():
        d = f"{d[:4]}-{d[4:6]}-{d[6:8]}"
    elif "-" in d:
        parts = d.split("-")
        if len(parts) == 3 and len(parts[0]) == 4 and parts[0].isdigit():
            try:
                d = f"{parts[0]}-{int(parts[1]):02d}-{int(parts[2]):02d}"  # 2026-9-4 → 2026-09-04
            except ValueError:
                pass
    t = str(time_s or "").strip().replace("：", ":")
    digits = t.replace(":", "")
    if digits.isdigit() and len(digits) in (3, 4, 6):
        if len(digits) == 3:      # 905 → 09:05
            digits = "0" + digits
        if len(digits) == 4:
            t = f"{digits[:2]}:{digits[2:]}:00"
        else:
            t = f"{digits[:2]}:{digits[2:4]}:{digits[4:]}"
    try:
        if not d:
            return None, ""
        dt = datetime.fromisoformat(f"{d}T{t or '00:00:00'}")
        return dt, d
    except ValueError:
        return None, ""


def _imp_dir_offset(dir_raw: str, offset_raw: str) -> tuple[str, str]:
    """返回 (long/short, open/close)。兼容 '买开/卖平' 复合写法与独立开平列"""
    d = (dir_raw or "").strip().lower()
    o = (offset_raw or "").strip().lower()
    side = "long" if d.startswith(_DIR_LONG) else "short" if d.startswith(_DIR_SHORT) else ""
    # 无独立开平列时从方向词推断（买开/卖平），否则看开平列
    if "开" in dir_raw and "平" not in dir_raw:
        act = "open"
    elif "平" in dir_raw:
        act = "close"
    elif o.startswith(_CLOSE_KW):
        act = "close"
    elif o.startswith(_OPEN_KW):
        act = "open"
    else:
        act = ""
    return side, act


def _parse_fills(text: str) -> tuple[list[dict], list[str]]:
    """解析成交流水文本（CSV/制表符，Excel 直接复制粘贴即可）。返回 (fills, errors)"""
    errors: list[str] = []
    if not text or not text.strip():
        return [], ["内容为空"]
    lines = [ln for ln in text.replace("\r\n", "\n").replace("\r", "\n").split("\n") if ln.strip()]
    if not lines:
        return [], ["没有有效行"]
    delim = "\t" if lines[0].count("\t") >= lines[0].count(",") else ","
    header = [c.strip().strip('"') for c in lines[0].split(delim)]
    col_map: dict[str, int] = {}
    for key, aliases in _IMPORT_COL_ALIAS.items():
        for i, h in enumerate(header):
            if h and any(h.lower() == a.lower() or a in h for a in aliases):
                col_map[key] = i
                break
    if "contract" not in col_map or "price" not in col_map or "lots" not in col_map:
        return [], [f"未识别到必要列（需含 合约/成交价/成交量，表头实际为：{delim.join(header[:10])}）"]
    fills: list[dict] = []
    for ln in lines[1:]:
        cells = [c.strip().strip('"') for c in ln.split(delim)]
        if not cells or any(k in ln for k in ("合计", "小计", "总计")):
            continue
        contract = cells[col_map["contract"]].upper() if len(cells) > col_map["contract"] else ""
        price = _imp_num(cells[col_map["price"]]) if len(cells) > col_map["price"] else None
        lots = _imp_num(cells[col_map["lots"]]) if len(cells) > col_map["lots"] else None
        if not contract or price is None or not lots:
            continue
        dir_raw = cells[col_map["dir"]] if "dir" in col_map and len(cells) > col_map["dir"] else ""
        off_raw = cells[col_map["offset"]] if "offset" in col_map and len(cells) > col_map["offset"] else ""
        side, act = _imp_dir_offset(dir_raw, off_raw)
        if not side:
            errors.append(f"无法识别买卖方向：{ln[:50]}")
            continue
        if not act:
            act = "open"  # 兜底：无开平信息按开仓（仅影响配对，不影响金额）
        date_s = cells[col_map["date"]] if "date" in col_map and len(cells) > col_map["date"] else ""
        time_s = cells[col_map["time"]] if "time" in col_map and len(cells) > col_map["time"] else ""
        dt, date_norm = _imp_dt(date_s, time_s)
        fee = _imp_num(cells[col_map["fee"]]) if "fee" in col_map and len(cells) > col_map["fee"] else 0.0
        # 结算月报的平仓盈亏列（逐笔对冲官方值，'--'=开仓行）
        close_pnl = None
        if "close_pnl" in col_map and len(cells) > col_map["close_pnl"]:
            v = cells[col_map["close_pnl"]].strip()
            if v and v != "--":
                close_pnl = _imp_num(v)
        fills.append({
            "contract": contract, "side": side, "act": act, "price": price,
            "lots": lots, "fee": abs(fee or 0.0),
            "dt": dt, "date": date_norm or (dt.strftime("%Y-%m-%d") if dt else ""),
            "ms": int(dt.timestamp() * 1000) if dt else 0,
            "close_pnl": close_pnl,
        })
    if not fills:
        errors.insert(0, "没有解析出有效成交行")
    return fills, errors[:8]


def _pair_fills(fills: list[dict]) -> tuple[list[dict], list[dict], int]:
    """FIFO 配对开平仓 → (闭环交易, 未平仓, 未能配对的开仓数)。
    平仓方向与被平持仓相反：卖平=平多，买平=平空。"""
    fills = sorted(fills, key=lambda f: (f["ms"] or 0,))
    queues: dict[str, list[dict]] = {}  # contract -> 待平仓手 [{side, price, lots, ms, date}]
    closed: list[dict] = []
    unmatched_close = 0
    for f in fills:
        q = queues.setdefault(f["contract"], [])
        if f["act"] == "open":
            q.append({"side": f["side"], "price": f["price"], "lots": f["lots"],
                      "ms": f["ms"], "date": f["date"], "fee": f["fee"]})
            continue
        # 平仓：被平一侧与成交方向相反
        closed_side = "short" if f["side"] == "long" else "long"
        remain = f["lots"]
        fee_left = f["fee"]
        total_lots_in_fill = f["lots"]
        while remain > 1e-9 and q:
            head_long = next((h for h in q if h["side"] == closed_side), None)
            if not head_long:
                break
            take = min(remain, head_long["lots"])
            hold_min = round((f["ms"] - head_long["ms"]) / 60000, 0) if f["ms"] and head_long["ms"] else None
            fee_share = round(fee_left * (take / total_lots_in_fill), 2) if total_lots_in_fill else 0
            sign = 1 if closed_side == "long" else -1
            entry_fee = round(head_long["fee"] * (take / head_long["lots"]), 2) if head_long["lots"] else 0
            exit_ms = f["ms"] or head_long["ms"]
            pts = round(sign * (f["price"] - head_long["price"]), 1)
            # 结算月报的官方平仓盈亏单位是元——存独立字段供校验；有官方值且乘数已知时
            # 直接反推精确点数（FIFO 配对在部分平仓交错时的笔级归属可能与逐笔对冲官方归属不同）
            official_pnl = None
            entry_px = head_long["price"]  # FIFO 配对腿价（无官方值时的兜底）
            if f.get("close_pnl") is not None and abs(take - f["lots"]) < 1e-9:
                official_pnl = round(float(f["close_pnl"]) * (take / f["lots"]), 1)
                m_mult = re.match(r"^([A-Za-z]{1,2})", f["contract"])
                mult = CONTRACT_MULTIPLIER.get(m_mult.group(1).upper()) if m_mult else None
                if mult and take > 0:
                    pts = round(official_pnl / (mult * take), 1)
                    # 开仓价按官方盈亏反推（FIFO 腿在部分平仓交错时会配错——
                    # 2026-11-01 清洗教训：205 笔显示价与铁账错位即源于此）
                    entry_px = round(f["price"] - sign * pts, 1)
            closed.append({
                "id": f"imp{exit_ms}-{f['contract']}-{closed_side}-{len(closed)}",
                "ts": head_long["ms"], "date": head_long["date"],
                "symbol": (re.match(r"^([A-Za-z]{1,2})", f["contract"]).group(1).upper() + "0"
                           if re.match(r"^([A-Za-z]{1,2})", f["contract"]) else f["contract"]),
                "contract": f["contract"],
                "direction": closed_side,
                "entry": entry_px, "exit": f["price"],
                "stop_points": None, "target_points": None,
                "lots": int(take) if abs(take - round(take)) < 1e-9 else round(take, 2),
                "status": "closed",
                "result_pts": pts,
                "official_pnl": official_pnl,
                "closed_ts": exit_ms,
                "note": f"交割单导入（持时{int(hold_min)}分）" if hold_min is not None else "交割单导入",
                "fees": round(fee_share + entry_fee, 2),
                "hold_min": int(hold_min) if hold_min is not None else None,
                "source": "import", "trail": None,
            })
            head_long["lots"] -= take
            head_long["fee"] -= entry_fee
            remain -= take
            if head_long["lots"] <= 1e-9:
                q.remove(head_long)
        if remain > 1e-9:
            unmatched_close += 1
    # 剩余未平仓 → 当前持仓
    opened: list[dict] = []
    for contract, q in queues.items():
        for h in q:
            if h["lots"] <= 1e-9:
                continue
            opened.append({
                "id": f"imp{h['ms']}-{contract}-{h['side']}-open",
                "ts": h["ms"], "date": h["date"],
                "symbol": (re.match(r"^([A-Za-z]{1,2})", contract).group(1).upper() + "0"
                           if re.match(r"^([A-Za-z]{1,2})", contract) else contract),
                "contract": contract, "direction": h["side"], "entry": h["price"],
                "stop_points": None, "target_points": None,
                "lots": int(h["lots"]) if abs(h["lots"] - round(h["lots"])) < 1e-9 else round(h["lots"], 2),
                "status": "open", "exit": None, "result_pts": None, "closed_ts": None,
                "note": "交割单导入（未平仓）", "fees": round(h["fee"], 2),
                "source": "import", "trail": None,
            })
    return closed, opened, unmatched_close


class TradeImportIn(BaseModel):
    text: str = ""
    dry_run: int = 1


def _import_payload(fills: list, closed: list, opened: list, unmatched: int, errors: list):
    return {
        "ok": True,
        "fills_count": len(fills),
        "closed_count": len(closed),
        "closed_preview": [
            {"date": t["date"], "symbol": t["symbol"], "contract": t["contract"],
             "direction": t["direction"], "lots": t["lots"], "entry": t["entry"],
             "exit": t["exit"], "result_pts": t["result_pts"], "hold_min": t["hold_min"]}
            for t in closed[:10]
        ],
        "open_count": len(opened),
        "open_preview": [
            {"date": t["date"], "symbol": t["symbol"], "contract": t["contract"],
             "direction": t["direction"], "lots": t["lots"], "entry": t["entry"]}
            for t in opened[:10]
        ],
        "unmatched_close": unmatched,
        "errors": errors,
    }


@app.post("/api/trades/import")
async def trades_import(body: TradeImportIn):
    """导入交割单/成交流水（CSV/制表符文本，编码由前端解码）。dry_run=1 仅解析预览；
    dry_run=0 落盘（按 id 去重，重复导入安全）"""
    fills, errors = _parse_fills(body.text)
    if not fills:
        raise HTTPException(status_code=400, detail="；".join(errors) or "未解析出任何成交")
    closed, opened, unmatched = _pair_fills(fills)
    payload = _import_payload(fills, closed, opened, unmatched, errors)
    if body.dry_run:
        return payload
    trades = _load_trades()
    exist_ids = {t.get("id") for t in trades}
    new_items = [t for t in closed + opened if t["id"] not in exist_ids]
    trades.extend(new_items)
    _save_trades(trades)
    payload["added"] = len(new_items)
    payload["skipped_dup"] = len(closed) + len(opened) - len(new_items)
    return payload


@app.post("/api/trades/import/xlsx")
async def trades_import_xlsx(request: Request, dry_run: int = 1):
    """Excel 交割单导入（.xlsx/.xls）：服务端解析为行文本后走同一管线。
    遍历所有 sheet，取第一个含表头关键词（合约/成交）的表。"""
    import base64
    body_raw = await request.body()
    try:
        payload = json.loads(body_raw)
        data_b64 = payload.get("data", "")
        dry_run = payload.get("dry_run", dry_run)
    except Exception:
        raise HTTPException(status_code=400, detail="请求体需为 JSON {data: base64, dry_run}")
    if not data_b64:
        raise HTTPException(status_code=400, detail="缺少文件数据")
    try:
        raw = base64.b64decode(data_b64)
    except Exception:
        raise HTTPException(status_code=400, detail="文件数据解码失败")

    rows_text = []
    try:
        import io
        import openpyxl
        wb = openpyxl.load_workbook(io.BytesIO(raw), read_only=True, data_only=True)
        parsed = False
        for ws in wb.worksheets:
            head_cells = [str(c.value or "") for c in next(ws.iter_rows(min_row=1, max_row=1))[:20]]
            if not any(("合约" in h or "成交" in h or "品种" in h) for h in head_cells):
                continue
            for row in ws.iter_rows(values_only=True):
                cells = ["" if v is None else str(v) for v in row]
                if any(cells):
                    rows_text.append("\t".join(cells))
            parsed = True
            break
        wb.close()
        if not parsed:
            raise HTTPException(status_code=400, detail="未找到含「合约/成交」表头的 sheet")
    except HTTPException:
        raise
    except Exception as e:
        # 尝试旧版 .xls（xlrd）
        try:
            import xlrd
            wb = xlrd.open_workbook(file_contents=raw)
            parsed = False
            for ws in wb.sheets():
                if ws.nrows < 2:
                    continue
                head = [str(ws.cell_value(0, c)) for c in range(ws.ncols)]
                if not any(("合约" in h or "成交" in h or "品种" in h) for h in head):
                    continue
                for r in range(ws.nrows):
                    cells = ["" if ws.cell_value(r, c) is None else str(ws.cell_value(r, c)) for c in range(ws.ncols)]
                    rows_text.append("\t".join(cells))
                parsed = True
                break
            if not parsed:
                raise HTTPException(status_code=400, detail="Excel 中未找到交割单表头（需含 合约/成交/品种 列）")
        except HTTPException:
            raise
        except Exception as e2:
            raise HTTPException(status_code=400, detail=f"Excel 解析失败：{type(e2).__name__}（请另存为 .xlsx 或 CSV）")

    text = "\n".join(rows_text)
    fills, errors = _parse_fills(text)
    if not fills:
        raise HTTPException(status_code=400, detail="；".join(errors) or "Excel 中未解析出成交")
    closed, opened, unmatched = _pair_fills(fills)
    result = _import_payload(fills, closed, opened, unmatched, errors)
    if dry_run:
        return result
    trades = _load_trades()
    exist_ids = {t.get("id") for t in trades}
    new_items = [t for t in closed + opened if t["id"] not in exist_ids]
    trades.extend(new_items)
    _save_trades(trades)
    result["added"] = len(new_items)
    result["skipped_dup"] = len(closed) + len(opened) - len(new_items)
    return result


class TradeIn(BaseModel):
    symbol: str
    direction: str  # long / short
    entry: float
    stop_points: float = 0
    target_points: float = 0
    lots: float = 1
    date: str = ""
    note: str = ""
    force: int = 0  # 1=已在红色风险确认后仍要开仓（记录违规标记）
    source: str = ""  # "auto"=模拟页手动记录（计入模拟 Tab），空=真实交易


# ---- 诊断规则（开仓即检 + 持仓盯防，问题即时暴露） ----

def _issue(iid, sev, title, evidence, advice, symbol="", trade_id=""):
    return {"id": iid, "sev": sev, "title": title, "evidence": evidence,
            "advice": advice, "symbol": symbol, "trade_id": trade_id,
            "ts": int(datetime.now().timestamp() * 1000)}


async def _diagnose_trade(t: dict, snap: Optional[dict], price: Optional[float]) -> list[dict]:
    """单笔交易的问题清单（需要博弈快照与实时价配合的规则）"""
    out = []
    sym = t["symbol"]
    side = t["direction"]
    sign = 1 if side == "long" else -1
    stop = float(t.get("stop_points") or 0)
    lots = float(t.get("lots") or 1)
    entry = float(t.get("entry") or 0)

    # D01 无止损——只对自己记的单（带计划字段）判定。成交回报 / 期货通镜像里没有"止损点"这一栏，
    # 那是数据里没有，不是没设止损；旧版对这类单也报"开仓无止损"致命级，全是误报
    if stop <= 0 and t.get("source") not in _NO_PLAN_SRC:
        out.append(_issue("D01", "fatal", "开仓无止损",
                          f"{sym} {'多' if side == 'long' else '空'}单 @ {entry} 未设止损点数",
                          "没有止损=把亏损的控制权交给了对手盘。立即补设止损（逻辑位，不是金额倒推位）。", sym, t.get("id", "")))
    # D02 扛单越损（实时，两级：越损=止损犹豫；超2倍=深度扛单）
    if price and stop > 0:
        flt = sign * (price - entry)
        if flt < -stop * 2:
            out.append(_issue("D02", "fatal", "深度扛单（止损已远被击穿）",
                              f"{sym} 浮动 {flt:+.1f} 点，已达止损 {stop:.0f} 点的 {abs(flt) / stop:.1f} 倍",
                              "止损被击穿两倍以上仍在场=决策权已完全交给对手盘。立即离场，这笔的教训比这笔的亏损值钱。", sym, t.get("id", "")))
        elif flt < -stop * 1.1:
            out.append(_issue("D02", "fatal", "价格已穿止损仍未离场（止损犹豫）",
                              f"{sym} 浮动 {flt:+.1f} 点，已超止损 {stop:.0f} 点 {abs(flt) - stop:.1f} 点",
                              "「再等等」每多一分钟，主动权就少一分：按纪律离场，把决定权拿回来。", sym, t.get("id", "")))
    # D03 止损过窄（日内噪音可扫）
    if stop > 0 and snap:
        intra = snap.get("intraday") or {}
        rng = (intra.get("day_high") or 0) - (intra.get("day_low") or 0)
        if rng and stop < rng * 0.15:
            out.append(_issue("D03", "warn", "止损窄于日内噪音",
                              f"止损 {stop:.0f} 点 vs 今日波幅 {rng:.0f} 点（仅 {stop / rng * 100:.0f}%）",
                              "太窄的止损会被正常波动扫掉（扫了再按原方向走是常态）。放到结构位外、并相应减仓。", sym, t.get("id", "")))
    # D04 单笔风险超标
    mult = CONTRACT_MULTIPLIER.get(_variety_prefix(sym))
    cfg = load_config()["discipline"]
    acct = float(cfg.get("account_size") or 0)
    if acct > 0 and mult and stop > 0:
        risk_amt = stop * mult * lots
        cap = acct * float(cfg.get("risk_per_trade", 1.0)) / 100
        if risk_amt > cap * 2:
            out.append(_issue("D04", "fatal", "单笔风险严重超标",
                              f"该笔满打亏损约 ¥{risk_amt:,.0f}，为上限（¥{cap:,.0f}）的 {risk_amt / cap:.1f} 倍",
                              "重仓是散户爆仓的第一路径。减仓到上限以内。", sym, t.get("id", "")))
        elif risk_amt > cap:
            out.append(_issue("D04", "warn", "单笔风险超上限",
                              f"该笔满打亏损约 ¥{risk_amt:,.0f} > 上限 ¥{cap:,.0f}",
                              "减仓或放宽止损到结构位（二选一，不要硬扛）。", sym, t.get("id", "")))
    # D07 逆资金方向
    if snap:
        cap_state = (snap.get("capital") or {}).get("state5")
        regime = (snap.get("regime") or {}).get("key")
        trend_bias = (snap.get("trend") or {}).get("bias")
        is_long = side == "long"
        if (is_long and (cap_state in _BEAR_CAPITAL or regime in _BEAR_REGIMES)) or \
           (not is_long and (cap_state == "增仓上行" or regime in ("趋势上行", "高位加速"))):
            out.append(_issue("D07", "fatal", "逆资金方向开仓",
                              f"{'做多' if is_long else '做空'}，但当前：行情阶段「{snap['regime']['label']}」、日线资金「{cap_state or '不明'}」",
                              "逆着新进场资金的方向做单=给对手盘送流动性。要么反手顺势，要么空仓等方向翻转信号。", sym, t.get("id", "")))
        # D09 左侧抄底/摸顶（P003：左侧仓位减半）
        elif is_long and trend_bias == "down" and regime not in ("低位企稳",):
            out.append(_issue("D09", "warn", "左侧做多（大势未转向）",
                              f"价格仍在下行大势中（阶段「{snap['regime']['label']}」），此时做多属左侧交易",
                              "左侧胜率天然低：仓位上限降为正常一半，止损放前低下方结构位（不是整数关口附近）。", sym, t.get("id", "")))
        elif (not is_long) and trend_bias == "up":
            out.append(_issue("D09", "warn", "左侧做空（大势向上）",
                              f"大势偏上行（阶段「{snap['regime']['label']}」），此时做空属摸顶",
                              "趋势的终点无法预知。摸顶仓位减半，止损放前高上方。", sym, t.get("id", "")))
        # D08 追涨杀跌（入场位置 vs 日内结构）
        intra = snap.get("intraday") or {}
        pos_pct = intra.get("pos_pct")
        c15 = intra.get("chg15m") or 0
        if pos_pct is not None:
            if side == "long" and pos_pct >= 82 and c15 > 0.15:
                out.append(_issue("D08", "warn", "追高入场（日内 {p:.0f}% 分位）".format(p=pos_pct),
                                  f"入场贴近日内高点（{pos_pct:.0f}% 分位），15 分钟已涨 {c15:+.2f}%——典型的 FOMO 追涨位",
                                  "追在情绪最热处=盈亏比最差。等回踩确认再进；若必须进，减半仓+收紧止损。", sym, t.get("id", "")))
            if side == "short" and pos_pct <= 18 and c15 < -0.15:
                out.append(_issue("D08", "warn", "杀跌追空（日内 {p:.0f}% 分位）".format(p=pos_pct),
                                  f"入场贴近日内低点（{pos_pct:.0f}% 分位），15 分钟已跌 {c15:+.2f}%——恐慌追空位",
                                  "恐慌末端追空容易吃反弹。等反抽衰竭再进。", sym, t.get("id", "")))
    # D17「逆供需信号开仓」2026-12-06 删了：它读的「库存」其实是交易所仓单（见 _variety_fundamentals），仓单增减跟着
    # 注册 / 注销 / 到期 / 交割走；回看一年，「仓单两周大增」之后的涨跌看不出方向（样本也太少）。供需温度计只报事实。
    return out


def _diagnose_global(trades: list) -> list[dict]:
    """跨交易的群体问题：超频 / 亏损平仓后又开仓 / 连亏 / 同向叠加与相关品种堆仓 / 日亏损停手线 / 赚小赔大"""
    out = []
    cfg = load_config()["discipline"]
    now = datetime.now()
    today = _trading_day(now)

    today_trades = [t for t in trades if t.get("date") == today
                    and t.get("status") in ("open", "closed")
                    and t.get("source") not in ("auto", "import")]  # 模拟/导入不占实盘日内限额
    daily_max = int(cfg.get("daily_max_trades", 3))
    if len(today_trades) > daily_max:
        out.append(_issue("D05", "fatal", "日内开仓超限",
                          f"今日已开 {len(today_trades)} 笔（上限 {daily_max}）",
                          "超过的是你自己设的上限——按规则，今日停止开新仓。"))

    # 亏损了结后又开新仓（只看实时真实单——导入的历史交割单是密集日内交易，拿来当证据是永久误报）。
    # 只是照用户的冷静期规则提醒：金额数据显示亏后再开的单子并不比赚后再开更差，所以是 info、不下因果结论
    live_trades = [t for t in trades if t.get("source") not in ("auto", "import")]
    closed_sorted = sorted(
        [t for t in live_trades if t.get("status") == "closed" and t.get("closed_ts")],
        key=lambda t: t["closed_ts"])
    _cool_min = float(cfg.get("cooling_min", 30) or 0)
    for c in reversed(closed_sorted[-8:]):
        if (c.get("result_pts") or 0) >= 0:
            continue
        for t in live_trades:
            if t.get("ts") and t["ts"] > c["closed_ts"] and t["ts"] - c["closed_ts"] < 30 * 60 * 1000:
                out.append(_issue("D06", "info", "亏损平仓后又开了新仓",
                                  f"{c['symbol']} 亏损了结后 {((t['ts'] - c['closed_ts']) / 60000):.0f} 分钟开了 {t['symbol']}"
                                  f"（冷静期设的是 {_cool_min:.0f} 分钟）",
                                  "按你的冷静期规则，这段时间不开新仓。（历史上亏后再开的单子并不比赚后再开更差，这条只是执行规则）",
                                  "", t.get("id", "")))
                break
        break

    # 连续 3 笔亏损：历史上连亏之后的那一笔非常差——但它们绝大多数是亏的时候手里还叠着的同向仓位，不是"再开一笔"
    recent = [t for t in closed_sorted if t.get("result_pts") is not None][-3:]
    if len(recent) == 3 and all((_t_yuan(t) or 0) < 0 for t in recent):
        sk = (_history_facts().get("streak") or {})
        sa = sk.get("after") or {}
        _hist = (f"历史上连亏 3 笔之后平掉的那一笔：{sa['n']} 笔均 {sa['yuan'] / sa['n']:+,.0f} 元、"
                 f"胜率 {sa['wins'] / sa['n'] * 100:.0f}%。" if sa.get("n") else "")
        out.append(_issue("D11", "warn", "连续 3 笔亏损",
                          "、".join(f"{t['symbol']} {_fmt_yuan(_t_yuan(t)).replace(' 元', '')} 元" for t in recent),
                          _hist + "先看手里还拿着什么：别在同一个方向上继续加仓，已拿久的亏单按计划处理。"))

    # 相关品种组同向堆仓（隐形杠杆，只看实盘持仓——模拟与导入仓位不是当下的杠杆）
    group_hits: dict[str, list] = {}
    for t in trades:
        if not _is_real_live(t):
            continue
        pfx = _variety_prefix(t["symbol"])
        for g, members in CORR_GROUPS.items():
            if pfx in members:
                group_hits.setdefault(f"{g}:{t['direction']}", []).append(t["symbol"])
    for key, syms in group_hits.items():
        g, side = key.rsplit(":", 1)
        if len(set(syms)) >= 2:
            out.append(_issue("D10", "warn", "高相关品种同向堆仓",
                              f"{g}：{'、'.join(sorted(set(syms)))} 同方向持仓",
                              "相关品种同向持仓=隐形杠杆（一个板块逻辑反转全线被套）。合并计算仓位上限。"))

    # 日内亏损 vs 停手线：优先用真实权益变化（当日第一个采样 → 现在），没有采样才按今天已平的单子逐笔折元
    acct = (float(cfg.get("account_size") or 0) or float((THS_SYNC.get("account") or {}).get("equity") or 0))
    if acct > 0:
        eq_start = _equity_day_start(_trading_day())
        if eq_start:
            realized = acct - eq_start
        else:
            realized = 0.0
            for t in today_trades:
                if t.get("status") == "closed" and t.get("result_pts") is not None:
                    m = CONTRACT_MULTIPLIER.get(_variety_prefix(t["symbol"]))
                    if m:
                        realized += float(t["result_pts"]) * m * float(t.get("lots") or 1)
        stop_line = -(eq_start or acct) * float(cfg.get("daily_stop", 3.0)) / 100
        if realized < stop_line:
            out.append(_issue("D12", "fatal", "日亏损已达停手线",
                              f"今日亏损约 ¥{-realized:,.0f}，越过停手线 ¥{-stop_line:,.0f}",
                              "停手线是你定的最后防线。今天不再开新仓。"))
        elif realized < stop_line * 0.6 and realized < 0:
            out.append(_issue("D12", "info", "日亏损接近停手线",
                              f"今日亏损约 ¥{-realized:,.0f}（停手线 ¥{-stop_line:,.0f}）",
                              "只剩最后的安全垫，只减不加。"))

    # 同品种同方向叠加（账本里的实盘持仓；期货通直读的那份由盯屏盾负责提醒）
    sd_live: dict[tuple, float] = {}
    for t in trades:
        if _is_real_live(t) and t.get("status") == "open":
            k = (_ths_pref(t["symbol"]), t.get("direction"))
            sd_live[k] = sd_live.get(k, 0.0) + float(t.get("lots") or 1)
    for (sym_k, dir_k), lots_k in sd_live.items():
        if lots_k > STACK_LIMIT:
            out.append(_issue("D10", "warn", "同品种同向叠加",
                              f"{sym_k} {'多' if dir_k == 'long' else '空'}单合计 {lots_k:g} 手（上限 {STACK_LIMIT}）",
                              "你亏损里最大的一块就是叠加的同向仓位：手里已有 3 笔以上时再开的单子，历史上 145 笔合计 −15,460 元。不再加，已拿久的亏单按计划处理。"))

    # 赚小赔大：用完整历史、按金额（旧版拿主记录的跨品种点数比大小，几笔就能"诊断"出倒挂）
    for f in _flaw_profile():
        if f["name"] == "亏大赚小":
            out.append(_issue("D13", "info", "赚小赔大", f["evidence"], f["antidote"]))
            break
    return out


_DIAG = {"issues": [], "ts": 0.0, "seen": {}, "running": False}


async def _diagnosis_scan(push: bool = False) -> list[dict]:
    """全量诊断：持仓逐笔 + 群体问题。push=True 时新 fatal 问题进事件流+飞书。
    结算单导入的历史仓位（source=import）只做对账，不参与实时诊断与推送——
    它们天然没有止损/情绪字段，逐笔诊断只会制造"无止损"误报轰炸。"""
    trades = _load_trades()
    issues: list[dict] = []
    live_open = [t for t in trades if _is_real_live(t)]
    imp_open = [t for t in trades if t.get("status") == "open" and t.get("source") == "import"]
    missing = sorted({t["symbol"] for t in live_open
                      if not (_quote_cache.get(t["symbol"], (0, {}))[1] or {}).get("last")})
    if missing:
        await asyncio.gather(*[fetch_quote(s) for s in missing], return_exceptions=True)
    for t in live_open:
        snap = None
        price = None
        try:
            snap = await psych_snapshot(t["symbol"])
        except Exception:
            pass
        ts_, q = _quote_cache.get(t["symbol"], (0, {}))
        price = (q or {}).get("last")  # 取不到时仍诊断（D01/D07 等不依赖现价，仅 D02/D03 跳过）
        issues.extend(await _diagnose_trade(t, snap, price))
    if imp_open:
        cnt: dict[str, int] = {}
        for t in imp_open:
            cnt[t["symbol"]] = cnt.get(t["symbol"], 0) + 1
        syms_txt = "、".join(f"{s}×{c}" for s, c in sorted(cnt.items(), key=lambda kv: -kv[1]))
        issues.append(_issue(
            "D18", "info", "导入持仓不参与实时诊断",
            f"{len(imp_open)} 笔结算单导入的历史仓位（{syms_txt}）",
            "历史对账仓位，天然无止损/情绪字段，不诊断、不推送。若实际已了结，在日志中平仓落账即可。"))
    issues.extend(_diagnose_global(trades))
    sev_rank = {"fatal": 0, "warn": 1, "info": 2}
    issues.sort(key=lambda x: sev_rank.get(x["sev"], 3))

    if push:
        now_ts = asyncio.get_event_loop().time()
        for it in issues:
            if it["sev"] != "fatal":
                continue
            key = f"{it['id']}:{it['trade_id']}"
            if now_ts - _DIAG["seen"].get(key, -1e9) < 1800:
                continue
            _DIAG["seen"][key] = now_ts
            _emit_event({
                "id": f"diag-{key}-{int(now_ts)}",
                "ts": it["ts"],
                "kind": "diag", "etype": it["id"], "level": "fatal",
                "symbol": it["symbol"], "name": "", "dir": "down",
                "price": None, "text": f"🚨 {it['title']}：{it['evidence']}",
                "chg5": 0.0, "chg15": 0.0, "threshold": 0.0, "intl": True, "ai": "",
            }, feishu=True, feishu_text=f"🚨 交易诊断预警\n{it['title']}\n{it['evidence']}\n\n→ {it['advice']}")
    _DIAG["issues"] = issues
    _DIAG["ts"] = asyncio.get_event_loop().time()
    return issues


async def diagnose_loop():
    """交易诊断巡检：交易时段每 60 秒扫一遍（扛单/越限的实时预警线）"""
    await asyncio.sleep(40)
    while True:
        try:
            now = datetime.now()
            if is_trading_time(now) or (now.weekday() < 5 and 20 <= now.hour < 24):
                if _load_trades():
                    await _diagnosis_scan(push=True)
        except Exception:
            pass
        await asyncio.sleep(60)


_CARE_COOLDOWN: dict[str, float] = {}


async def auto_care_loop():
    """持仓风险突变自动体检：浮亏达止损 60% 或盘面阶段逆转 → 自动 AI 体检 + 事件流 + 飞书。
    每笔持仓 4 小时冷却，防止 LLM 轰炸。盾主动出击，不用用户点。"""
    await asyncio.sleep(150)
    while True:
        try:
            now = datetime.now()
            if not is_trading_time(now):
                await asyncio.sleep(60)
                continue
            loop_now = asyncio.get_event_loop().time()
            for t in [x for x in _load_trades() if _is_real_live(x)]:
                if loop_now - _CARE_COOLDOWN.get(t["id"], -1e9) < 4 * 3600:
                    continue
                stop = t.get("stop_points")
                try:
                    snap = await psych_snapshot(t["symbol"])
                except Exception:
                    continue
                ts_, q = _quote_cache.get(t["symbol"], (0, {}))
                price = (q or {}).get("last")
                if not price:
                    continue
                sign = 1 if t["direction"] == "long" else -1
                pnl = sign * (float(price) - float(t["entry"]))
                near_stop = bool(stop) and pnl <= -float(stop) * 0.6
                regime = (snap.get("regime") or {}).get("key")
                adverse = (t["direction"] == "long" and regime in _GATE_BEAR_REGIMES) or \
                          (t["direction"] == "short" and regime in ("趋势上行", "高位加速"))
                if not (near_stop or adverse):
                    continue
                _CARE_COOLDOWN[t["id"]] = loop_now
                try:
                    r = await trade_review_one(t["id"])
                    v_txt = {"exit": "建议离场", "reduce": "建议减仓"}.get(r.get("verdict"), "继续观察")
                    why = "浮亏逼近止损" if near_stop else "盘面阶段逆转"
                    _emit_event({
                        "id": f"care-{t['id']}-{int(loop_now)}",
                        "ts": int(datetime.now().timestamp() * 1000),
                        "kind": "diag", "etype": "AUTOCARE", "level": "fatal",
                        "symbol": t["symbol"], "name": "", "dir": "down", "price": r.get("price"),
                        "text": f"🩺 自动体检（{why}）：{v_txt}，浮动 {r.get('pnl_pts')} 点",
                        "chg5": 0.0, "chg15": 0.0, "threshold": 0.0, "intl": False,
                        "ai": (r.get("advice") or "")[:600],
                    }, feishu=True,
                        feishu_text=f"🩺 持仓自动体检（{why}）\n{t['symbol']} "
                                    f"{'多' if t['direction'] == 'long' else '空'} 浮动 {r.get('pnl_pts')} 点 → {v_txt}\n\n"
                                    f"{(r.get('advice') or '')[:800]}")
                except Exception:
                    pass
        except Exception:
            pass
        await asyncio.sleep(180)


@app.get("/api/diagnosis")
async def diagnosis():
    loop_now = asyncio.get_event_loop().time()
    if not _DIAG["issues"] or loop_now - _DIAG["ts"] > 45:
        if not _DIAG["running"]:
            _DIAG["running"] = True
            try:
                await _diagnosis_scan()
            finally:
                _DIAG["running"] = False
    fatal = sum(1 for i in _DIAG["issues"] if i["sev"] == "fatal")
    warn = sum(1 for i in _DIAG["issues"] if i["sev"] == "warn")
    return {"ok": True, "issues": _DIAG["issues"], "fatal_count": fatal, "warn_count": warn}


# ---------------------------------------------------------------- 开仓闸门（散户高发亏钱模式的源头拦截）

_GATE_BEAR_REGIMES = {"低位阴跌", "低位恐慌", "趋势下行", "高位回落"}

# 闸门命中 → 支配情绪推断（情绪是行为的根，拦截类型就是情绪证据）
_GATE_MOOD = (
    ("G7", "冷静期内"), ("G4", "FOMO 追涨"), ("G1b", "恐慌追空"),
    ("G6", "摊平执念"), ("G2", "抄底贪婪"), ("G1", "接飞刀冲动"),
    ("G9", "手痒超频"), ("G3", "逆势执念"), ("G8", "失控硬扛"),
    ("G11", "翻本赌徒"), ("G12", "判停品种手痒"), ("G13", "送钱时段惯性"),
)

# 听消息开仓的关键词（中国散户特有：消息到你耳朵里时，主力早已建仓完毕）
_MSG_KW = ("朋友说", "听说", "消息", "群里", "老师", "大师", "直播", "内幕", "推荐", "带我", "大v说", "网友说")


def _infer_mood(blockers: list[dict]) -> str:
    codes = {b["code"] for b in blockers}
    for code, mood in _GATE_MOOD:
        if code in codes:
            return mood
    return "未分类冲动"


# ---------------------------------------------------------------- 实录风控（历史战绩驱动的风控策略）

_RISK_PROFILE_CACHE: dict = {"data": None, "ts": 0.0}


def _is_real_live(t: dict) -> bool:
    """实盘持仓口径：手动真实单（排除模拟 auto 与导入对账 import）——
    盾/诊断/AI 体检/超频计数只看这个，模拟与历史仓位不进实盘风控。"""
    return t.get("status") == "open" and t.get("source") not in ("auto", "import")


_RP_STOP_N, _RP_REDUCE_N, _RP_DIR_N, _RP_HOUR_N = 20, 10, 10, 30   # 各判定要求的最低笔数


def _yuan_stats(items: list) -> dict:
    """一组金额的统计：合计 / 均值 / 标准误 / t（均值÷标准误）/ 胜率 / 盈亏比（均赚÷均亏）。
    t ≤ −2 才算"统计上确实在亏"——几十笔的均值差经常只是一个大亏单造成的。"""
    n = len(items)
    w = [y for y in items if y > 0]
    l = [y for y in items if y < 0]
    mean = sum(items) / n if n else 0.0
    var = sum((y - mean) ** 2 for y in items) / n if n else 0.0
    se = (var / n) ** 0.5 if n > 1 else None
    aw = sum(w) / len(w) if w else 0.0
    al = sum(l) / len(l) if l else 0.0
    return {"n": n, "total": sum(items), "mean": mean, "se": se,
            "t": (mean / se) if se else None, "wins": len(w),
            "win_rate": len(w) / n * 100 if n else 0.0,
            "plr": (aw / abs(al)) if al else None}


def _streak_stats(ys: list) -> dict:
    """按先后顺序数连胜/连亏（输入是一串盈亏金额）。盈亏为 0 的单子（平推）不算赢也不算输，跳过。
    此前两处算法不一致：统计页把平推算进"连亏"（数出 19 笔），复盘里平推又打断连续（数出 17 笔）。"""
    streaks = []
    cur_type, cur_len, cur_sum = None, 0, 0.0
    for y in ys:
        if not y:
            continue
        typ = "W" if y > 0 else "L"
        if typ == cur_type:
            cur_len += 1
            cur_sum += y
        else:
            if cur_type:
                streaks.append({"type": cur_type, "len": cur_len, "yuan": round(cur_sum, 1)})
            cur_type, cur_len, cur_sum = typ, 1, y
    if cur_type:
        streaks.append({"type": cur_type, "len": cur_len, "yuan": round(cur_sum, 1)})
    return {"streaks": streaks,
            "max_win": max((s["len"] for s in streaks if s["type"] == "W"), default=0),
            "max_loss": max((s["len"] for s in streaks if s["type"] == "L"), default=0)}


def _rp_losing(st: dict, k: float) -> bool:
    """平均每笔是否比 k 倍标准误更亏"""
    return st["t"] is not None and st["t"] <= -k and st["total"] < 0


def _risk_profile(trades: Optional[list] = None, max_age: float = 600.0) -> dict:
    """真实历史战绩 → 风控画像：品种判停/减仓、方向禁令、失血时段。一律按金额判定。
    为什么是金额：各品种的点值不同（甲醇 10 元/点、PTA 5 元、纯碱/玻璃 20 元），按点数排名会排错——
    纯碱累亏 374 点是 −7,480 元，比 PTA 累亏 250 点（−1,250 元）严重六倍，旧的点数口径却只给它"减仓"。
    阈值（透明）：
      停     = ≥20 笔 且 平均每笔亏损超出 2 倍标准误 且 盈亏比 < 0.6；
      减     = ≥10 笔 且 平均每笔亏损超出 1 倍标准误；
      方向禁 = 单方向 ≥10 笔 且 平均每笔亏损超出 2 倍标准误 且 盈亏比 < 0.6；
      失血时段 = 该钟点 ≥30 笔 且 平均每笔亏损超出 2 倍标准误。
    点数字段（total / long_pts / …）仅为兼容保留，判定不再用它们。传入 trades 时只算不缓存。"""
    if trades is None and _RISK_PROFILE_CACHE["data"] and time.time() - _RISK_PROFILE_CACHE["ts"] < max_age:
        return _RISK_PROFILE_CACHE["data"]
    from_history = trades is None
    trades = trades if trades is not None else _load_full_trades()
    closed = [t for t in trades if t.get("status") == "closed" and t.get("result_pts") is not None
              and t.get("source") != "auto" and _t_yuan(t) is not None]
    closed.sort(key=lambda t: t.get("closed_ts") or t.get("ts") or 0)

    agg: dict[str, dict] = {}
    for t in closed:
        s = (t.get("symbol") or "").upper()
        d = agg.setdefault(s, {"y": [], "pts": [], "long": [], "short": [], "long_pts": 0.0, "short_pts": 0.0})
        y = _t_yuan(t)
        p = float(t["result_pts"])
        d["y"].append(y)
        d["pts"].append(p)
        if t.get("direction") == "short":
            d["short"].append(y)
            d["short_pts"] += p
        else:
            d["long"].append(y)
            d["long_pts"] += p

    def _out(st: dict) -> dict:
        return {"n": st["n"], "total_yuan": round(st["total"], 1), "avg_yuan": round(st["mean"], 1),
                "se": round(st["se"], 1) if st["se"] is not None else None,
                "t": round(st["t"], 2) if st["t"] is not None else None,
                "win_rate": round(st["win_rate"], 1), "plr": round(st["plr"], 2) if st["plr"] is not None else None}

    symbols: dict[str, dict] = {}
    for s, d in agg.items():
        st, lg, sh = _yuan_stats(d["y"]), _yuan_stats(d["long"]), _yuan_stats(d["short"])
        verdict = "留"
        if st["n"] >= _RP_STOP_N and _rp_losing(st, 2) and st["plr"] is not None and st["plr"] < 0.6:
            verdict = "停"
        elif st["n"] >= _RP_REDUCE_N and _rp_losing(st, 1):
            verdict = "减"
        dir_ban = ""
        if lg["n"] >= _RP_DIR_N and _rp_losing(lg, 2) and lg["plr"] is not None and lg["plr"] < 0.6:
            dir_ban = "long"
        elif sh["n"] >= _RP_DIR_N and _rp_losing(sh, 2) and sh["plr"] is not None and sh["plr"] < 0.6:
            dir_ban = "short"
        symbols[s] = {**_out(st), "verdict": verdict, "dir_ban": dir_ban,
                      "total": round(sum(d["pts"]), 1),
                      "long_n": lg["n"], "long_pts": round(d["long_pts"], 1), "long_yuan": round(lg["total"], 1),
                      "short_n": sh["n"], "short_pts": round(d["short_pts"], 1), "short_yuan": round(sh["total"], 1)}

    # 失血时段：按开仓钟点聚合（金额；点数只作兼容字段）
    hours: dict[int, list] = {}
    for t in closed:
        ms = t.get("ts") or 0
        if ms:
            hours.setdefault(datetime.fromtimestamp(ms / 1000).hour, []).append((_t_yuan(t), float(t["result_pts"])))
    hour_stats, bad_hours = [], []
    for h in sorted(hours):
        pairs = hours[h]
        st = _yuan_stats([y for y, _ in pairs])
        row = {"hour": h, **_out(st),
               "avg": round(sum(p for _, p in pairs) / len(pairs), 1),
               "total": round(sum(p for _, p in pairs), 1)}
        hour_stats.append(row)
        if st["n"] >= _RP_HOUR_N and _rp_losing(st, 2):
            bad_hours.append(row)

    # 「亏后 30 分钟内再开」的实绩（金额）。它并不比「赚后再开」更差，所以不作为任何判定的依据
    al = _history_facts()["reopen"]["after_loss"] if from_history else {"n": 0, "yuan": 0.0}
    profile = {"ok": True, "based_on": len(closed), "symbols": symbols,
               "bad_hours": bad_hours, "hour_stats": hour_stats,
               "revenge": {"n": al["n"], "total": round(al["yuan"], 1)},
               "rules": {"stop": f"≥{_RP_STOP_N} 笔 且 平均每笔亏损超出 2 倍标准误 且 盈亏比 <0.6 → 品种判停",
                         "reduce": f"≥{_RP_REDUCE_N} 笔 且 平均每笔亏损超出 1 倍标准误 → 建议手数减半",
                         "dir_ban": f"单方向 ≥{_RP_DIR_N} 笔 且 平均每笔亏损超出 2 倍标准误 且 盈亏比 <0.6 → 该方向拦截",
                         "bad_hour": f"钟点 ≥{_RP_HOUR_N} 笔 且 平均每笔亏损超出 2 倍标准误 → 时段拦截"}}
    if from_history:
        _RISK_PROFILE_CACHE["data"] = profile
        _RISK_PROFILE_CACHE["ts"] = time.time()
    return profile


def _suggested_lots(symbol: str, stop_points: float) -> Optional[float]:
    """风险预算制建议手数：账户 × 单笔风险% ÷（止损点数 × 合约乘数）。
    实录风控收紧：判减品种（≥10笔累亏≤-100点）预算减半——历史证明的优势缺位要付代价。"""
    if not stop_points or stop_points <= 0:
        return None
    cfg = load_config()["discipline"]
    acct = float(cfg.get("account_size") or 0)
    m = CONTRACT_MULTIPLIER.get(_variety_prefix(symbol))
    if acct <= 0 or not m:
        return None
    per_lot_risk = stop_points * m
    if per_lot_risk <= 0:
        return None
    budget = acct * float(cfg.get("risk_per_trade", 1.0)) / 100
    lots = int(budget // per_lot_risk)
    sv = _risk_profile()["symbols"].get(symbol)
    if sv and sv.get("verdict") == "减":
        lots //= 2
    return lots


def _entry_gate(trade: dict, snap: Optional[dict], price: Optional[float], all_trades: list) -> list[dict]:
    """源头拦截器：接飞刀 / 亏损加仓 / 幻想反弹 / 逆资金 / 追涨 / 恐慌追空 /
    冷静期 / 日亏停手线 / 日内超频。返回致命级 blockers（空=放行）。
    设计：不剥夺开仓自由，但强制二次确认并留违规标记。"""
    out = []
    sym = trade["symbol"]
    is_long = trade["direction"] == "long"
    side_txt = "做多" if is_long else "做空"

    def block(code: str, name: str, evidence: str, antidote: str):
        out.append({"code": code, "name": name, "evidence": evidence, "antidote": antidote})

    # ---- 纪律类（用户配置的风控参数，在源头执行）----
    cfg = load_config()["discipline"]
    today = _trading_day()
    now_ms_gate = int(datetime.now().timestamp() * 1000)

    cooling_min = float(cfg.get("cooling_min", 30) or 0)
    if cooling_min > 0:
        now_ms = int(datetime.now().timestamp() * 1000)
        last_loss_ts = max(
            (t.get("closed_ts") or 0) for t in all_trades
            if t.get("status") == "closed" and (t.get("result_pts") or 0) < 0 and t.get("closed_ts")
        ) if any(t.get("status") == "closed" and (t.get("result_pts") or 0) < 0 and t.get("closed_ts")
                 for t in all_trades) else 0
        if last_loss_ts and now_ms - last_loss_ts < cooling_min * 60 * 1000:
            remain = (cooling_min * 60 * 1000 - (now_ms - last_loss_ts)) / 60000
            block("G7", "⏳ 冷静期内（亏损后）",
                  f"{cooling_min - remain:.0f} 分钟前刚有亏损平仓，{cooling_min:.0f} 分钟冷静期还剩 {remain:.0f} 分钟",
                  "这是你设的冷静期规则，等它走完再评估（历史上亏后再开的单子并不比赚后再开更差，所以只按规则提醒）")

    realized, acct, _basis = _today_pnl_yuan(all_trades, today)
    if acct > 0:
        stop_line = -acct * float(cfg.get("daily_stop", 3.0)) / 100
        if stop_line < 0 and realized < stop_line:
            block("G8", "🛑 日亏已达停手线",
                  f"今日亏损约 ¥{-realized:,.0f}（{_basis}），已越过停手线 ¥{-stop_line:,.0f}",
                  "停手线是你定的最后防线。今天不再开新仓")

    daily_max = int(cfg.get("daily_max_trades", 3) or 0)
    if daily_max > 0:
        today_n = sum(1 for t in all_trades
                      if t.get("date") == today and t.get("status") in ("open", "closed"))
        if today_n >= daily_max:
            block("G9", "🌀 日内开仓已达上限",
                  f"今日已开 {today_n} 笔（上限 {daily_max}），这是第 {today_n + 1} 笔",
                  "超过的是你自己设的上限。按规则，今天到此为止")

    # G10 组合总风险：全部持仓满打亏损 + 本笔超上限 → 单笔合规但组合重仓的隐形杠杆
    max_total = float(cfg.get("max_total_risk", 3.0) or 0)
    if acct > 0 and max_total > 0:
        cur_risk = 0.0
        no_stop_cnt = 0
        for t in all_trades:
            if t.get("status") != "open":
                continue
            m = CONTRACT_MULTIPLIER.get(_variety_prefix(t["symbol"]))
            s = t.get("stop_points")
            if m and s:
                cur_risk += float(s) * m * float(t.get("lots") or 1)
            else:
                no_stop_cnt += 1
        m_new = CONTRACT_MULTIPLIER.get(_variety_prefix(sym))
        if m_new and trade.get("stop_points"):
            new_risk = float(trade["stop_points"]) * m_new * float(trade.get("lots") or 1)
            total_pct = (cur_risk + new_risk) / acct * 100
            if total_pct > max_total:
                block("G10", "🎯 组合总风险超限",
                      f"本笔入组后满打总亏损 ≈ 账户 {total_pct:.1f}%（上限 {max_total:.1f}%）"
                      + (f"；另有 {no_stop_cnt} 笔无止损持仓未计入（实际更高）" if no_stop_cnt else ""),
                      "单笔合规≠组合安全：多仓叠加是隐形杠杆。先减旧仓、或等其一了结再开新")

    # G11 翻身单（赌徒加倍）：亏损平仓后下一笔手数明显加大——翻本心理的实锤
    seq_closed = sorted(
        (t for t in all_trades if t.get("status") == "closed" and t.get("closed_ts")),
        key=lambda t: t["closed_ts"])
    if seq_closed:
        last_c = seq_closed[-1]
        if float(last_c.get("result_pts") or 0) < 0:
            prev_lots = float(last_c.get("lots") or 1)
            new_lots = float(trade.get("lots") or 1)
            if prev_lots > 0 and new_lots >= prev_lots * 1.5:
                gap_min = (now_ms_gate - last_c["closed_ts"]) / 60000 if now_ms_gate else 0
                block("G11", "🎲 翻身单（亏损后加倍）",
                      f"上一笔亏损 {float(last_c['result_pts']):+.0f} 点（{prev_lots:.0f} 手）"
                      f"{gap_min:.0f} 分钟前才了结，本笔即开 {new_lots:.0f} 手（{new_lots / prev_lots:.1f} 倍）",
                      "加大手数想一把翻本=赌徒加倍：赢了是运气、输了是灾难。手数只由风险预算决定，与上一笔亏了多少无关")

    # ---- 盘面类（实时博弈快照）----
    if snap:
        regime = (snap.get("regime") or {}).get("key")
        regime_label = (snap.get("regime") or {}).get("label", "")
        intra = snap.get("intraday") or {}
        cap = snap.get("capital") or {}
        trend = snap.get("trend") or {}
        c15 = intra.get("chg15m") or 0
        pos_pct = intra.get("pos_pct")
        cap5 = cap.get("state5")

        if is_long and (regime in _GATE_BEAR_REGIMES or cap5 == "增仓下行") and c15 <= -0.25:
            block("G1", "🩸 接飞刀",
                  f"{side_txt}，但当前「{regime_label}」、日线资金「{cap5 or '不明'}」，15 分钟 {c15:+.2f}% 仍在急跌",
                  "下跌中接多=接正在下落的兑现盘。等放量止跌与资金方向翻转确认，不赌最低点")
        if not is_long and regime in ("低位恐慌", "低位阴跌") and (pos_pct or 50) <= 15 and c15 <= -0.4:
            block("G1b", "🩸 恐慌末端追空",
                  f"价格已贴日内最低（{pos_pct:.0f}% 分位）且 15 分钟 {c15:+.2f}%——杀跌末端追空易吃 V 型反弹",
                  "恐慌衰竭处不追空；要空等反抽失败再评估")
        if is_long and (trend.get("pct60") or 50) <= 22 and (trend.get("chg20") or 0) <= -3:
            block("G2", "🪞 幻想反弹（深跌抄底）",
                  f"60 日仅 {(trend.get('pct60') or 0):.0f}% 分位、20 日 {(trend.get('chg20') or 0):+.1f}%，深跌区做多=赌 V 型反转",
                  "「跌够了」不是底部理由：底部需要持仓出清+放量反攻确认。左侧即使要做也减半仓+结构位止损")
        if (is_long and cap5 == "增仓下行") or (not is_long and cap5 == "增仓上行"):
            block("G3", "⚡ 逆资金方向而为",
                  f"{side_txt}，但日线资金「{cap5}」——新进场资金在你的对侧",
                  "逆着新钱方向做单=给对手盘送流动性。等资金方向站到同侧，或至少等它停止进攻")
        if is_long and (pos_pct or 50) >= 85 and c15 >= 0.4:
            block("G4", "🔥 追涨（FOMO）",
                  f"价格贴日内高点（{pos_pct:.0f}% 分位）且 15 分钟已涨 {c15:+.2f}%——情绪最热、盈亏比最差的位置",
                  "追在情绪极值处=接力末棒。等回踩确认再进；必须进则减半仓")

    # 亏损加仓（摊平）：同品种同方向已有亏单再加仓——不需要行情快照，只看持仓与现价
    holds = [t for t in all_trades if t.get("status") == "open"
             and t["symbol"] == sym and t["direction"] == trade["direction"]]
    if holds and price:
        sign = 1 if is_long else -1
        losing = [h for h in holds if sign * (float(price) - float(h["entry"])) < 0]
        if losing:
            worst = min(sign * (float(price) - float(h["entry"])) for h in losing)
            block("G6", "📉 亏损加仓（摊平）",
                  f"已持有同方向 {len(losing)} 笔亏单（最差浮亏 {worst:+.1f} 点），此刻加仓=摊平",
                  "摊平是让亏损集中爆发的最快路径：亏单只减不加；加仓等它转盈后按新信号执行")

    # ---- 实录风控：自己的历史战绩划出的红线（G12 品种/方向、G13 时段）。
    # 模拟单（source=auto）豁免——沙盒记录本来就允许在判停品种上跑 ----
    if trade.get("source") != "auto":
        rp = _risk_profile(_load_full_trades())   # 判定要建立在完整历史上（主记录重记账后只剩新单）
        sv = rp["symbols"].get(sym)
        if sv:
            if sv["verdict"] == "停":
                tr = next((x for x in _sim_trial_progress() if x["symbol"] == sym), None)
                tr_txt = (f"｜规则信号在该品种的沙盒记录 {tr['n']}/30 笔、平均每笔收益率 "
                          f"{(tr.get('ret_pct') or 0):+.2f}%") if tr else ""
                block("G12", "🚫 品种判停（实录风控）",
                      f"{sym} 历史实盘 {sv['n']} 笔合计 {_fmt_yuan(sv['total_yuan'])}、均 {sv['avg_yuan']:+,.0f} 元/笔"
                      f"（±{2 * (sv.get('se') or 0):,.0f}）、胜率 {sv['win_rate']:.0f}%、盈亏比 {sv['plr']}{tr_txt}",
                      "数据不支持继续实盘这个品种。沙盒记录只是规则信号的表现，不等于你在这个品种上有优势")
            elif sv["dir_ban"] == ("long" if is_long else "short"):
                dn = sv["long_n"] if is_long else sv["short_n"]
                dy = sv["long_yuan"] if is_long else sv["short_yuan"]
                other = sv["short_yuan"] if is_long else sv["long_yuan"]
                block("G12", "🚫 方向禁令（实录风控）",
                      f"{sym} {'做多' if is_long else '做空'} {dn} 笔累计 {_fmt_yuan(dy)}，反方向累计 {_fmt_yuan(other)}",
                      "你在这个品种的这个方向上持续失血：禁该方向")
        for bh in rp["bad_hours"]:
            if bh["hour"] == datetime.now().hour:
                block("G13", "⏰ 失血时段（实录风控）",
                      f"历史 {bh['hour']:02d}:00 时段开仓 {bh['n']} 笔、均 {_fmt_yuan(bh['avg_yuan'])}/笔、累计 {_fmt_yuan(bh['total_yuan'])}",
                      "这个钟点是你历史上亏得最多的时段：错过不是损失，等下一个时段再评估")
        # 同向叠加：同品种同方向已持有的合计手数，加上这一笔，超过 STACK_LIMIT
        held_lots = sum(float(h.get("lots") or 1) for h in all_trades
                        if h.get("status") == "open" and h["direction"] == trade["direction"]
                        and _ths_pref(h["symbol"]) == _ths_pref(sym))
        new_lots = float(trade.get("lots") or 1)
        if held_lots + new_lots > STACK_LIMIT:
            s3 = (_history_facts().get("stack") or {}).get("3") or {}
            block("G14", "🧱 同向叠加（实录风控）",
                  f"{sym} 这个方向已持有 {held_lots:g} 手，加上这一笔共 {held_lots + new_lots:g} 手（上限 {STACK_LIMIT}）"
                  + (f"；历史上手里已有 {STACK_LIMIT} 笔以上同向仓时再开的单子 {s3['n']} 笔合计 {s3['yuan']:+,.0f} 元"
                     if s3.get("n") else ""),
                  "你亏损里最大的一块就是叠加的同向仓位：先把手里的处理掉，不在同一个方向上继续加")
    return out


_LAZY_NOTES = ("看涨", "看跌", "感觉", "抄底", "追涨", "杀跌", "赌", "试试", "蒙", "直觉", "朋友说", "听说", "群里")


def _note_insufficient(note: str) -> str:
    """开仓理由充分性校验：≥10 字且不含空话关键词；返回原因（空串=通过）"""
    n = (note or "").strip()
    if not n:
        return "未填写开仓理由"
    if len(n) < 10:
        return f"理由太短（{len(n)} 字，至少 10 字）——写清这笔靠什么赚钱（供需/资金/位置）"
    hit = next((k for k in _LAZY_NOTES if k in n), None)
    if hit and len(n) < 20:
        return f"理由含空话「{hit}」且无具体逻辑——供需/资金/位置，至少说清一样"
    return ""


@app.post("/api/trades")
async def add_trade(body: TradeIn):
    """记一笔交易（带开仓闸门）：理由必须充分；接飞刀/亏损加仓/幻想反弹/逆资金/追涨先拦截——
    返回 blocked=true 与 blockers，前端红色风险确认；force=1 二次确认后放行并留违规标记"""
    if body.direction not in ("long", "short"):
        raise HTTPException(status_code=400, detail="direction 仅支持 long/short")
    bad_note = _note_insufficient(body.note)
    if bad_note:
        raise HTTPException(status_code=400, detail="开仓理由不充分：" + bad_note)
    symbol = body.symbol.strip().upper()
    trades = _load_trades()
    now_ms = int(datetime.now().timestamp() * 1000)
    trade = {
        "id": f"t{now_ms}",
        "ts": now_ms,
        "date": body.date.strip() or datetime.now().strftime("%Y-%m-%d"),
        "symbol": symbol,
        "direction": body.direction,
        "entry": body.entry,
        "stop_points": body.stop_points,
        "target_points": body.target_points,
        "lots": body.lots,
        "status": "open",
        "exit": None,
        "result_pts": None,
        "closed_ts": None,
        "note": body.note.strip()[:200],
        "trail": _init_trail(body.entry, body.stop_points, body.target_points),
        "source": "auto" if body.source == "auto" else None,  # 模拟页手动记录计入模拟 Tab
    }
    # 源头闸门：先取实时快照与现价，拦截致命模式
    try:
        snap = await psych_snapshot(symbol)
    except Exception:
        snap = None
    price = None
    try:
        price = (await fetch_quote(symbol)).get("last")
    except Exception:
        pass
    blockers = _entry_gate(trade, snap, price, trades)
    mood = _infer_mood(blockers) if blockers else "平静"
    sug_lots = _suggested_lots(symbol, body.stop_points)
    if blockers:
        bt_stats = _gate_bt_cache["stats"] or await _ensure_gate_bt([symbol])
        for b in blockers:
            line = _bt_line(b["code"], bt_stats)
            if line:
                b["backtest"] = line
    if blockers and not body.force:
        log = _load_gate_log()
        log.append({"ts": now_ms, "symbol": symbol, "direction": body.direction,
                    "entry": body.entry, "codes": [b["code"] for b in blockers],
                    "names": [b["name"] for b in blockers], "mood": mood})
        _save_gate_log(log)
        return {"ok": True, "blocked": True, "blockers": blockers,
                "mood": mood, "suggested_lots": sug_lots}
    if blockers:
        trade["violation"] = [f"{b['code']} {b['name']}" for b in blockers]
        trade["mood"] = mood
        vi_txt = "；".join(f"{b['name']}——{b['evidence']}" for b in blockers)
        vi_txt = "；".join(f"{b['name']}——{b['evidence']}" for b in blockers)
        asyncio.create_task(_feishu_push(
            f"🚫 无视闸门强行开仓\n{symbol} {'做多' if body.direction == 'long' else '做空'} "
            f"{body.lots} 手 @ {body.entry}\n拦截原因：{vi_txt[:600]}\n此单后续将由违规成绩单跟踪"))
    trades.append(trade)
    _save_trades(trades)
    # 开仓即检：问题即时返回前端展示
    warnings_list = await _diagnose_trade(trade, snap, price)
    if not (body.note or "").strip():
        warnings_list.append(_issue("D14", "warn", "开仓无理由记录",
                                    "本笔未填写开仓理由",
                                    "理由写不出来=没想清楚这笔靠什么赚钱。每个开仓都该有一句能被事后验证的逻辑（回放复盘也要靠它）。",
                                    symbol, trade["id"]))
    elif any(k in body.note for k in _MSG_KW):
        warnings_list.append(_issue("D15", "warn", "疑似听消息开仓",
                                    f"开仓理由含消息类关键词：{body.note[:40]}",
                                    "消息传到你耳朵里时，先建仓的人早已等好了对手盘——你收到的是接力邀请，不是机会。"
                                    "这笔逻辑必须是你自己的（供需/资金/位置），否则赚了是别人的运气、亏了是自己的钱。",
                                    symbol, trade["id"]))
    now_h = datetime.now().hour
    if 3 <= now_h < 8:
        warnings_list.append(_issue("D16", "warn", "深夜疲劳时段开仓",
                                    f"当前 {datetime.now().strftime('%H:%M')}——凌晨 3-8 点无任何交易时段，睡眠剥夺下的决策质量最差",
                                    "深夜的冲动多是白天的情绪没消化完。睡一觉，明早它还在（或看起来根本不是机会）。",
                                    symbol, trade["id"]))
    # 当日超限也属于开仓时点问题
    today_n = sum(1 for t in trades if t.get("date") == trade["date"] and t.get("status") in ("open", "closed"))
    daily_max = int(load_config()["discipline"].get("daily_max_trades", 3))
    if today_n > daily_max:
        warnings_list.append(_issue("D05", "fatal", "日内开仓超限",
                                    f"今日已开 {today_n} 笔（上限 {daily_max}）",
                                    "超过的是你自己设的上限。按规则，这是今日最后一笔。", symbol, trade["id"]))
    asyncio.create_task(_diagnosis_scan(push=True))
    return {"ok": True, "item": trade, "warnings": warnings_list,
            "forced": bool(trade.get("violation")), "blockers": blockers,
            "mood": mood, "suggested_lots": sug_lots}


class TradePatch(BaseModel):
    exit: Optional[float] = None
    result_pts: Optional[float] = None
    note: Optional[str] = None
    status: Optional[str] = None


class ImportSettleIn(BaseModel):
    symbol: str
    direction: str          # long / short
    mode: str               # market=按现价 / price=指定价 / delete=从未持有
    price: Optional[float] = None


@app.get("/api/import-opens")
async def import_opens():
    """结算单导入的历史未平仓（对账尾巴）：按品种+方向分组，附现价与每手浮动"""
    trades = _load_trades()
    opens = [t for t in trades if t.get("status") == "open" and t.get("source") == "import"]
    groups: dict[tuple, list] = {}
    for t in opens:
        groups.setdefault((t["symbol"], t.get("direction", "long")), []).append(t)
    out = []
    for (sym, side), ts in sorted(groups.items(), key=lambda kv: -len(kv[1])):
        if not (_quote_cache.get(sym, (0, {}))[1] or {}).get("last"):
            try:
                await fetch_quote(sym)
            except Exception:
                pass
        last = (_quote_cache.get(sym, (0, {}))[1] or {}).get("last")
        lots = sum(float(t.get("lots") or 1) for t in ts)
        avg_entry = sum(float(t["entry"]) * float(t.get("lots") or 1) for t in ts) / max(lots, 1e-9)
        sign = 1 if side == "long" else -1
        out.append({
            "symbol": sym, "direction": side, "count": len(ts),
            "lots": round(lots, 2), "avg_entry": round(avg_entry, 1), "last": last,
            "float_pts_per_lot": round(sign * (last - avg_entry), 1) if last else None,
            "oldest": min((t.get("date") or "") for t in ts),
        })
    return {"ok": True, "groups": out, "total": len(opens)}


@app.post("/api/import-opens/settle")
async def import_opens_settle(body: ImportSettleIn):
    """批量出清一组导入历史仓位：market/price 了结入账（进统计），delete 删除记录"""
    if body.mode not in ("market", "price", "delete"):
        raise HTTPException(status_code=400, detail="mode 仅支持 market/price/delete")
    if body.mode == "price" and not body.price:
        raise HTTPException(status_code=400, detail="price 模式必须给出实际了结价")
    if body.direction not in ("long", "short"):
        raise HTTPException(status_code=400, detail="direction 仅支持 long/short")
    sym = body.symbol.strip().upper()
    trades = _load_trades()
    now_ms = int(datetime.now().timestamp() * 1000)
    price = body.price
    if body.mode == "market":
        try:
            price = (await fetch_quote(sym)).get("last")
        except Exception:
            price = None
        if not price:
            raise HTTPException(status_code=502, detail=f"{sym} 实时价获取失败——请改用「填价了结」")
    sign = 1 if body.direction == "long" else -1
    settled = removed = 0
    keep: list[dict] = []
    for t in trades:
        if (t.get("status") == "open" and t.get("source") == "import"
                and t["symbol"] == sym and t.get("direction") == body.direction):
            if body.mode == "delete":
                removed += 1
                continue
            px = float(price)
            t["exit"] = px
            t["result_pts"] = round(sign * (px - float(t["entry"])), 1)
            t["status"] = "closed"
            t["closed_ts"] = now_ms
            t["note"] = ((t.get("note") or "") + "｜历史导入仓位清算").strip()[:200]
            settled += 1
        keep.append(t)
    if not (settled or removed):
        return {"ok": True, "settled": 0, "removed": 0, "note": "没有匹配的导入持仓"}
    _save_trades(keep if body.mode == "delete" else trades)
    _RISK_PROFILE_CACHE["ts"] = 0.0  # 战绩变化，实录风控画像立即失效重算
    return {"ok": True, "mode": body.mode, "symbol": sym, "direction": body.direction,
            "settled": settled, "removed": removed, "price": price}


@app.post("/api/trades/{trade_id}/review")
async def trade_review_one(trade_id: str):
    """持仓 AI 体检：原计划 + 当前博弈快照 → continue/reduce/exit 判定 + 生死价位 + 执行偏差"""
    t = next((x for x in _load_trades() if x["id"] == trade_id and x.get("status") == "open"), None)
    if not t:
        raise HTTPException(status_code=404, detail="持仓记录不存在（或已平仓）")
    sym = t["symbol"]
    try:
        snap = await psych_snapshot(sym)
    except Exception:
        snap = None
    price = (_quote_cache.get(sym, (0, {}))[1] or {}).get("last")
    if not price:
        try:
            price = (await fetch_quote(sym)).get("last")
        except Exception:
            price = None
    sign = 1 if t["direction"] == "long" else -1
    pnl = round(sign * (float(price) - float(t["entry"])), 1) if price else None
    context = psy.to_context_text(snap) if snap else "（博弈快照暂不可用：数据源异常）"
    prompt = f"""你是反幻想交易教练。对用户当前持仓做一次体检，给出明确的动作指导。

【原计划】
- {sym} {'做多' if t['direction'] == 'long' else '做空'} {t.get('lots', 1)} 手，入场 {t['entry']}，
  {_plan_txt(t)}
- 开仓理由：{t.get('note') or '（无记录）'}
- 现价 {price}，浮动 {pnl:+.1f} 点

【当前博弈快照】
{context}

输出（Markdown，400 字内）：
**判定**：continue（持有）/ reduce（减仓）/ exit（离场），三选一
**依据**：资金方向、位置分位、陷阱结构各一句，引用具体数值
**建议动作**：可执行的具体动作（移损移到哪个价位、减仓减几成、等什么信号）
**生死价位**：跌破/升破哪个具体数字必须无条件离场
**执行偏差**：当前持倧行为与原计划的差距（浮盈后止损未上移/快到目标未处置等；无偏差也要说明）

不迎合：该离场就直说离场。数据缺失明说。结尾注明不构成投资建议。"""
    advice = await _llm_text_retry(prompt, max_tokens=1400)
    m = re.search(r"判定[^\n：:]*[：:]\s*\**\s*(continue|reduce|exit|持有|减仓|离场)", advice)
    if m:
        verdict = {"持有": "continue", "减仓": "reduce", "离场": "exit"}.get(m.group(1), m.group(1))
    else:
        head = advice[:60]
        verdict = "exit" if "exit" in head or "离场" in head else ("reduce" if ("reduce" in head or "减仓" in head) else "continue")
    return {"ok": True, "id": trade_id, "symbol": sym, "price": price,
            "pnl_pts": pnl, "verdict": verdict, "advice": advice, "direction": t["direction"]}


# ---------------------------------------------------------------- 价格预警（生死线的哨兵）

ALERTS_FILE = BASE_DIR / "alerts.json"


def _load_alerts() -> list[dict]:
    if ALERTS_FILE.exists():
        try:
            return json.loads(ALERTS_FILE.read_text(encoding="utf-8"))
        except Exception:
            pass
    return []


def _save_alerts(items: list[dict]) -> None:
    try:
        _atomic_write(ALERTS_FILE, json.dumps(items[-50:], ensure_ascii=False, indent=2))
    except Exception:
        pass


async def _check_alerts():
    """盯盘循环内检查：现价触及预警线 → 事件流 + 飞书，一次性触发"""
    alerts = _load_alerts()
    changed = False
    for a in alerts:
        if a.get("fired_ts"):
            continue
        ts_, q = _quote_cache.get(a["symbol"], (0, {}))
        last = (q or {}).get("last")
        if last is None:
            continue
        hit = (a["dir"] == "above" and last >= a["price"]) or (a["dir"] == "below" and last <= a["price"])
        if not hit:
            continue
        a["fired_ts"] = int(datetime.now().timestamp() * 1000)
        changed = True
        arrow = "升破" if a["dir"] == "above" else "跌破"
        note = a.get("note") or ""
        _emit_event({
            "id": f"alert-{a['id']}-{a['fired_ts']}", "ts": a["fired_ts"], "kind": "alert",
            "symbol": a["symbol"], "name": "", "dir": "up" if a["dir"] == "above" else "down",
            "price": last, "text": f"🔔 预警触发：{a['symbol']} {arrow} {a['price']}（现价 {last}）"
                   + (f" · {note}" if note else ""),
            "chg5": 0.0, "chg15": 0.0, "threshold": a["price"], "intl": False, "ai": "",
        }, feishu=True, feishu_text=f"🔔 价格预警触发\n{a['symbol']} {arrow} {a['price']}，现价 {last}\n{note}")
    if changed:
        _save_alerts(alerts)


class AlertIn(BaseModel):
    symbol: str
    price: float
    dir: str = "below"     # above=升破提醒 / below=跌破提醒
    note: str = ""


@app.get("/api/alerts")
async def alerts_get():
    return {"ok": True, "items": [a for a in _load_alerts() if not a.get("fired_ts")][-20:]}


@app.post("/api/alerts")
async def alerts_add(body: AlertIn):
    if body.dir not in ("above", "below"):
        raise HTTPException(status_code=400, detail="dir 仅支持 above/below")
    import uuid
    alerts = _load_alerts()
    now_ms = int(datetime.now().timestamp() * 1000)
    alerts.append({"id": f"a{now_ms}-{uuid.uuid4().hex[:6]}", "ts": now_ms,
                   "symbol": body.symbol.strip().upper(),
                   "price": body.price, "dir": body.dir, "note": body.note.strip()[:80], "fired_ts": None})
    _save_alerts(alerts)
    return {"ok": True}


@app.delete("/api/alerts/{alert_id}")
async def alerts_del(alert_id: str):
    alerts = _load_alerts()
    remain = [a for a in alerts if a["id"] != alert_id]
    if len(remain) == len(alerts):
        raise HTTPException(status_code=404, detail="预警不存在")
    _save_alerts(remain)
    return {"ok": True}


@app.get("/api/shield")
async def shield_status():
    """🛡️ 盾状态：今日拦截/违规、持仓风险敞口、日亏停手线消耗、纪律连胜、活跃预警"""
    trades = _load_full_trades()  # 完整历史：行为指标（连胜/违规）需要全量数据
    cfg = load_config()["discipline"]
    today = datetime.now().strftime("%Y-%m-%d")
    acct = float(cfg.get("account_size") or 0)

    def _day_of(ms: int) -> str:
        try:
            return datetime.fromtimestamp(ms / 1000).strftime("%Y-%m-%d")
        except (TypeError, ValueError, OSError, OverflowError):
            return ""

    blocked_today = sum(1 for g in _load_gate_log() if _day_of(g.get("ts") or 0) == today)
    forced_today = sum(1 for t in trades if t.get("violation") and t.get("date") == today)

    exposure = 0.0
    no_stop_open = 0
    open_n = 0
    for t in trades:
        if t.get("status") != "open":
            continue
        if t.get("source") in ("auto", "import"):
            continue  # 模拟单与历史对账仓位不入盾：不该计为实盘风险敞口
        open_n += 1
        m = CONTRACT_MULTIPLIER.get(_variety_prefix(t["symbol"]))
        stop = t.get("stop_points")
        if m and stop:
            exposure += float(stop) * m * float(t.get("lots") or 1)
        else:
            no_stop_open += 1
    exposure_pct = round(exposure / acct * 100, 1) if acct > 0 else None

    stop_used_pct = None
    realized_txt = None
    realized, acct_now, _basis = _today_pnl_yuan(trades, today)
    if acct_now > 0:
        line = acct_now * float(cfg.get("daily_stop", 3.0)) / 100
        realized_txt = f"¥{realized:+,.0f} / -¥{line:,.0f}"
        if line > 0:
            stop_used_pct = round(min(100.0, max(0.0, -realized / line * 100)), 0)
    # 连续纪律天数：从今日回溯，无强行违规开仓的日子都算干净（被闸门拦下不断链）
    viol_days = {t.get("date") for t in trades if t.get("violation") and t.get("date")}
    all_dates = sorted(t.get("date") for t in trades if t.get("date"))
    earliest = all_dates[0] if all_dates else None
    streak = 0
    if not all_dates:
        streak = 0  # 无任何记录 = 未证明任何事，不是 999
    else:
        d = datetime.now().date()
        if today in viol_days:
            d -= timedelta(days=1)
        while streak < 999:
            ds = d.strftime("%Y-%m-%d")
            if ds in viol_days or (earliest and ds < earliest):
                break
            streak += 1
            d -= timedelta(days=1)
    return {
        "ok": True, "today": today,
        "blocked_today": blocked_today, "forced_today": forced_today,
        "open_count": open_n, "no_stop_open": no_stop_open,
        "exposure_pct": exposure_pct, "stop_used_pct": stop_used_pct,
        "realized_txt": realized_txt,
        "streak": streak,
        "active_alerts": sum(1 for a in _load_alerts() if not a.get("fired_ts")),
    }


def _exit_mood(t: dict) -> str:
    """平仓情绪推断：出场行为对照计划（目标/止损）给出定性"""
    if t.get("result_pts") is None or t.get("exit") is None:
        return ""
    res = float(t["result_pts"])
    stop = float(t.get("stop_points") or 0)
    target = float(t.get("target_points") or 0)
    if res < 0 and stop and res <= -stop * 0.9:
        return "止损执行"
    if res < 0:
        return "未到损提前认错"
    if target and res >= target * 0.9:
        return "按计划兑现"
    return "半途兑现"


def _post_close_review(t: dict):
    """平仓后 AI 单笔复盘（异步触发）：计划 vs 实际 → 一句教训进事件流，趁热打铁"""
    async def _job():
        try:
            sign_txt = "做多" if t["direction"] == "long" else "做空"
            prompt = f"""你是反幻想交易教练。一笔交易刚刚平仓，请用 150 字内点评（ Markdown 不用标题）：
- {t['symbol']} {sign_txt} {t.get('lots', 1)} 手 @ {t['entry']}，{_plan_txt(t, '、')}
- 开仓理由：{t.get('note') or '（无记录）'}；主导情绪：{t.get('mood') or '平静'}
- 实际出场 {t.get('exit')}，结果 {t['result_pts']:+.1f} 点（平仓定性：{_exit_mood(t)}），持有 {t.get('hold_min') or '?'} 分钟
请回答两点：①这笔执行与计划的差距（好或坏都点名）；②给下次的一句话教训。不构成投资建议。"""
            advice = await _llm_text_retry(prompt, max_tokens=700)
            _emit_event({
                "id": f"crev-{t['id']}-{int(datetime.now().timestamp() * 1000)}",
                "ts": int(datetime.now().timestamp() * 1000),
                "kind": "diag", "etype": "CLOSE_REVIEW", "level": "info",
                "symbol": t["symbol"], "name": "", "dir": "down", "price": t.get("exit"),
                "text": f"📋 平仓复盘（{_exit_mood(t)} {t['result_pts']:+.1f} 点）",
                "chg5": 0.0, "chg15": 0.0, "threshold": 0.0, "intl": False,
                "ai": advice,
            })
        except Exception:
            pass
    asyncio.create_task(_job())


def _apply_trade_patch(t: dict, body: "TradePatch", ai_review: bool = True) -> None:
    """PATCH 单笔交易的公共逻辑（trades.json 与 auto_trades.json 共用）"""
    if body.exit is not None:
        t["exit"] = body.exit
        sign = 1 if t["direction"] == "long" else -1
        t["result_pts"] = round(sign * (body.exit - t["entry"]), 1)
    if body.result_pts is not None:
        t["result_pts"] = body.result_pts
    if body.note is not None:
        t["note"] = body.note.strip()[:200]
    if body.status:
        if body.status not in ("open", "closed", "abandoned"):
            raise HTTPException(status_code=400, detail="status 仅支持 open/closed/abandoned")
        t["status"] = body.status
    if t.get("result_pts") is not None or t["status"] == "abandoned":
        if t["status"] == "open":
            t["status"] = "closed"
        if not t.get("closed_ts"):
            t["closed_ts"] = int(datetime.now().timestamp() * 1000)
        if body.exit is not None and not t.get("exit_mood"):
            t["exit_mood"] = _exit_mood(t)
            if ai_review:
                _post_close_review(t)  # 趁热打铁：平仓即复盘（模拟单跳过，不烧 AI）


@app.patch("/api/trades/{trade_id}")
async def patch_trade(trade_id: str, body: TradePatch):
    trades = _load_trades()
    for t in trades:
        if t["id"] != trade_id:
            continue
        _apply_trade_patch(t, body)
        _save_trades(trades)
        return {"ok": True, "item": t}
    # 引擎单兜底：auto_trades.json（模拟日志的手动平仓入口，与引擎循环互斥）
    async with _AUTO_LOCK:
        autos = _load_auto_trades()
        for t in autos:
            if t["id"] != trade_id:
                continue
            _apply_trade_patch(t, body, ai_review=False)
            _save_auto_trades(autos)
            return {"ok": True, "item": t}
    raise HTTPException(status_code=404, detail="交易记录不存在")


@app.delete("/api/trades/{trade_id}")
async def del_trade(trade_id: str):
    trades = _load_trades()
    remain = [t for t in trades if t["id"] != trade_id]
    if len(remain) != len(trades):
        _save_trades(remain)
        return {"ok": True}
    # 不在 trades.json → 试引擎存储 auto_trades.json（与引擎循环互斥防旧快照回写复活）
    async with _AUTO_LOCK:
        autos = _load_auto_trades()
        remain_a = [t for t in autos if t["id"] != trade_id]
        if len(remain_a) == len(autos):
            raise HTTPException(status_code=404, detail="交易记录不存在")
        _save_auto_trades(remain_a)
    return {"ok": True}


@app.get("/api/trades")
async def get_trades(source: str = ""):
    """交易记录。source=real 只看手动+导入（真实交易），source=auto 只看模拟（手动模拟+引擎自动），空=全部"""
    items_all = list(reversed(_load_trades()))
    if source == "real":
        items_all = [t for t in items_all if t.get("source") != "auto"]
    elif source == "auto":
        # 模拟日志两种来源打通：手动模拟存 trades.json，引擎单存 auto_trades.json，合并按时间倒序
        manual_auto = [t for t in items_all if t.get("source") == "auto"]
        engine = list(_load_auto_trades())
        items_all = sorted(manual_auto + engine, key=lambda t: t.get("ts") or 0, reverse=True)
    items = items_all
    # 缓存未命中的持仓品种并行补拉行情（串行最坏 N×0.5s；fetch_quote 自带 5s 缓存回填）
    missing = sorted({t["symbol"] for t in items
                      if t.get("status") == "open"
                      and not (_quote_cache.get(t["symbol"], (0, {}))[1] or {}).get("last")})
    if missing:
        await asyncio.gather(*[fetch_quote(s) for s in missing], return_exceptions=True)
    # live 快照挂在副本上（缓存 dict 是全服务共享的，直接写会把过时价格随下次保存落盘）
    out_items = []
    for t in items:
        # 统一口径字段只加在响应副本上：yuan（官方金额，前端跨品种合计用它）、fee（兼容交割单的 fees）
        t = dict(t)
        y = _t_yuan(t)
        if t.get("result_pts") is not None and y is not None:
            t["yuan"] = round(y, 1)
        if t.get("fee") is None and t.get("fees") is not None:
            t["fee"] = t["fees"]
        if t.get("status") != "open":
            out_items.append(t)
            continue
        sym = t["symbol"]
        ts_, q = _quote_cache.get(sym, (0, {}))
        price = (q or {}).get("last")
        if price:
            sign = 1 if t["direction"] == "long" else -1
            tr = t.get("trail") or {}
            t["live"] = {
                "price": price,
                "pnl_pts": round(sign * (price - t["entry"]), 1),
                "peak": tr.get("peak"),
                "active": tr.get("active", False),
                "triggered": tr.get("triggered", False),
                "partial_done": tr.get("partial_done", False),
                "trail_line": round(tr["peak"] - sign * tr["points"], 2) if tr.get("active") and not tr.get("triggered") else None,
            }
        out_items.append(t)
    return {"ok": True, "items": out_items}


@app.get("/api/trades/export")
async def trades_export():
    """交易记录 CSV 导出（含 BOM，Excel 中文不乱码）——完整档案：情绪/违规/平仓定性/持时"""
    from fastapi.responses import Response
    header = ["日期", "品种", "合约", "方向", "手数", "入场价", "止损点", "目标点", "出场价",
              "结果点", "状态", "开仓情绪", "平仓定性", "违规", "持时分钟", "备注"]
    rows = [header]
    for t in sorted(_load_trades(), key=lambda x: x.get("ts") or 0):
        rows.append([
            str(t.get("date", "")), t.get("symbol", ""), str(t.get("contract") or ""),
            "多" if t.get("direction") == "long" else "空", str(t.get("lots", 1)),
            str(t.get("entry", "")), str(t.get("stop_points") or ""),
            str(t.get("target_points") or ""), str(t.get("exit") or ""),
            str(t.get("result_pts") if t.get("result_pts") is not None else ""),
            {"open": "持仓中", "closed": "已平仓", "abandoned": "已放弃"}.get(t.get("status"), t.get("status", "")),
            t.get("mood") or "", t.get("exit_mood") or "",
            "；".join(t.get("violation") or []), str(t.get("hold_min") or ""),
            (t.get("note") or "").replace("\n", " "),
        ])

    def _cell(v: str) -> str:
        return '"' + v.replace('"', '""') + '"' if ("," in v or '"' in v or "\n" in v) else v

    csv = "\n".join(",".join(_cell(c) for c in r) for r in rows)
    return Response(
        content="\ufeff" + csv,
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": "attachment; filename=trades_export.csv"},
    )


@app.post("/api/ai/shield-weekly")
async def shield_weekly():
    """盾周报：近 7 天防线战报（拦截/违规/情绪/连胜/盈亏/最佳最差执行）→ AI 教练周总结。
    盈亏一律按金额（跨品种的点不能相加）。"""
    trades = [t for t in _load_full_trades() if t.get("source") != "auto"]
    since = (datetime.now() - timedelta(days=7)).strftime("%Y-%m-%d")

    def _d_of(ts) -> str:
        try:
            return datetime.fromtimestamp((ts or 0) / 1000).strftime("%Y-%m-%d")
        except (TypeError, ValueError, OSError, OverflowError):
            return ""

    wk_closed = [t for t in trades if t.get("status") == "closed" and (t.get("date") or "") >= since
                 and t.get("result_pts") is not None]
    if len(wk_closed) < 2:
        raise HTTPException(status_code=400, detail="近 7 天已平仓不足 2 笔——数据多一点再出周报更有意义")
    gate = [g for g in _load_gate_log() if _d_of(g.get("ts")) >= since]
    viol = [t for t in trades if t.get("violation") and (t.get("date") or "") >= since]

    from collections import Counter
    gate_moods = Counter(g.get("mood") for g in gate if g.get("mood"))
    yuans = [y for y in (_t_yuan(t) for t in wk_closed) if y is not None]
    wins = [y for y in yuans if y > 0]
    best = max(wk_closed, key=lambda t: _t_yuan(t) or 0)
    worst = min(wk_closed, key=lambda t: _t_yuan(t) or 0)
    s = await shield_status()
    flaws = _flaw_profile()

    def _one(t: dict) -> str:
        return (f"{t.get('date')} {t['symbol']} {'多' if t['direction'] == 'long' else '空'} "
                f"{t.get('lots', 1)}手 {t.get('entry')}→{t.get('exit')} "
                f"{float(t['result_pts']):+.0f}点 / {_fmt_yuan(_t_yuan(t))}"
                + (f"（{'、'.join(t.get('violation') or [])}）" if t.get("violation") else ""))

    lines = [
        f"- 已平仓 {len(wk_closed)} 笔：胜率 {len(wins) / len(wk_closed) * 100:.0f}%，合计 {_fmt_yuan(sum(yuans))}（手续费另计）",
        f"- 闸门拦截 {len(gate)} 次（{('、'.join(f'{k} {v} 次' for k, v in gate_moods.most_common(3))) or '无'}）",
        f"- 强行违规 {len(viol)} 笔；当前纪律连胜 {s.get('streak', 0)} 天",
        f"- 最佳：{_one(best)}；最差：{_one(worst)}",
    ]
    if flaws:
        lines.append("- 当前缺陷画像 Top3：" + "；".join(f"{f['name']}（{f['evidence']}）" for f in flaws[:3]))
    prompt = f"""你是反幻觉交易教练。以下是这位交易者近 7 天的防线战报，请生成盾周报（Markdown，## 分节，700 字内）：

{chr(10).join(lines)}

一、防线战果：拦截与连胜值得怎样的肯定（用数字说话）
二、违规检讨：强行通过的单付出了什么代价（如无违规则肯定这一点）
三、情绪画像：什么情绪主导时最容易亏钱/被拦
四、最佳与最差执行：点名具体交易，好经验固定成规则、坏教训给出对策
五、下周纪律重点：3 条可执行清单（逐条对应上述发现，给数字标准）

要求：引用具体数值与日期，数据缺失明说，不编造。结尾注明不构成投资建议。"""
    report = await _llm_text_retry(prompt, max_tokens=2400)
    return {"ok": True, "report": report,
            "stats": {"trades": len(wk_closed), "blocked": len(gate), "forced": len(viol),
                      "streak": s.get("streak", 0), "total_pts": round(sum(pts), 1)}}


@app.get("/api/trades/stats")
async def trades_stats(source: str = "", since: str = ""):
    """复盘统计：总览 + 分品种 + 执行记录 + 日内盈亏钟 + 累计盈亏曲线。source 过滤同 /api/trades；
    since=YYYY-MM-DD 只看这天起的（和模拟引擎同周期对照用）。
    真实交易用完整历史（档案 + 主记录）——只拿主记录的话样本只有最近几笔，胜率/时段全是噪声；
    跨品种一律按金额合计，点数只在"分品种"里给（同一品种的点才可比）。"""
    if source == "auto":
        # 与 /api/trades?source=auto 同口径：手动模拟 + 引擎单合并
        trades = [t for t in _load_trades() if t.get("source") == "auto"] + _load_auto_trades()
    else:
        trades = _load_full_trades()
        if source == "real":
            trades = [t for t in trades if t.get("source") != "auto"]
    if since:
        trades = [t for t in trades if (t.get("date") or "") >= since]
    closed = [t for t in trades if t["status"] == "closed" and t.get("result_pts") is not None]

    def _summary(items):
        if not items:
            return {"count": 0}
        pts = [float(t["result_pts"]) for t in items]
        wins = [p for p in pts if p > 0]
        losses = [p for p in pts if p < 0]
        plan_rr = [t["target_points"] / t["stop_points"] for t in items if t.get("stop_points") and t.get("target_points")]
        # 金额口径：官方金额优先（成交回报 / 交割单），没有才按 点×乘数×手数 折算
        yuans = [y for y in (_t_yuan(t) for t in items) if y is not None]
        fee_vals = [f for f in (_t_fee(t) for t in items) if f is not None]
        y_win = [y for y in yuans if y > 0]
        y_loss = [y for y in yuans if y < 0]
        has_fee = any(t.get("fee") is not None or t.get("fees") is not None for t in items)
        return {
            "count": len(items),
            "win_rate": round(len(wins) / len(items) * 100, 1),
            "total_pts": round(sum(pts), 1),
            "avg_win": round(sum(wins) / len(wins), 1) if wins else 0,
            "avg_loss": round(sum(losses) / len(losses), 1) if losses else 0,
            "avg_plan_rr": round(sum(plan_rr) / len(plan_rr), 2) if plan_rr else None,
            "total_yuan": round(sum(yuans), 1) if yuans else None,
            "total_fee": round(sum(fee_vals), 2) if has_fee else None,
            "net_yuan": round(sum(yuans) - sum(fee_vals), 1) if yuans else None,
            "yuan_n": len(yuans),
            "avg_win_yuan": round(sum(y_win) / len(y_win), 1) if y_win else 0,
            "avg_loss_yuan": round(sum(y_loss) / len(y_loss), 1) if y_loss else 0,
        }

    by_symbol = {}
    for t in closed:
        by_symbol.setdefault(t["symbol"], []).append(t)
    # 执行记录：只看"自己记的单"（带计划字段的手动记录）。成交回报和交割单本来就没有止损点这一栏，
    # 把它们算成"无止损"是给数据贴标签，不是给交易贴标签
    planned = [t for t in trades if t.get("source") not in ("import", "ths-fill", "ths-sync", "auto")]
    no_stop = sum(1 for t in planned if not t.get("stop_points"))
    hold_loss = 0
    for t in closed:
        if t.get("stop_points") and t.get("exit"):
            sign = 1 if t["direction"] == "long" else -1
            flt_at_exit = sign * (float(t["exit"]) - float(t["entry"]))
            if flt_at_exit < -float(t["stop_points"]) * 1.1:
                hold_loss += 1
    closed_sorted = sorted([t for t in closed if t.get("closed_ts")], key=lambda t: t["closed_ts"])
    # ★ 时间维度洞察（成交回报精确时间戳才有的口径）
    timed = [t for t in closed_sorted if t.get("ts") and t.get("closed_ts")]
    holds_min = [round((t["closed_ts"] - t["ts"]) / 60000, 1) for t in timed]
    gaps_after = []          # 平仓 → 下一笔开仓 间隔（分钟）
    gaps_after_loss = []
    all_ts = sorted([t for t in trades if t.get("ts")], key=lambda t: t["ts"])
    for i, c in enumerate(closed_sorted):
        nxt = next((t for t in all_ts if t["ts"] > c["closed_ts"]), None)
        if nxt is None:
            continue
        gap = round((nxt["ts"] - c["closed_ts"]) / 60000, 1)
        if gap < 0 or gap > 600:
            continue
        gaps_after.append(gap)
        if (c.get("result_pts") or 0) < 0:
            gaps_after_loss.append(gap)
    def _med(xs):
        if not xs:
            return None
        xs = sorted(xs)
        return xs[len(xs) // 2]
    timing = {
        "n_timed": len(timed),
        "avg_hold_min": round(sum(holds_min) / len(holds_min), 1) if holds_min else None,
        "min_hold_min": min(holds_min) if holds_min else None,
        "max_hold_min": max(holds_min) if holds_min else None,
        "median_gap_min": _med(gaps_after),
        "median_gap_after_loss_min": _med(gaps_after_loss) if gaps_after_loss else None,
        "fastest_reopen_min": min(gaps_after) if gaps_after else None,
        "n_reopens_within_10min": sum(1 for g in gaps_after if g <= 10),
    }
    # 日内盈亏钟（按开仓钟点聚合）。跨品种只用金额——各品种的点不能相加
    hour_agg: dict[int, list] = {}
    for t in timed:
        y = _t_yuan(t)
        if y is None:
            continue
        hour_agg.setdefault(datetime.fromtimestamp(t["ts"] / 1000).hour, []).append(y)
    clock = []
    for h in sorted(hour_agg):
        ys = hour_agg[h]
        wins = sum(1 for y in ys if y > 0)
        st = _yuan_stats(ys)
        clock.append({"hour": h, "n": len(ys), "total": round(st["total"], 1), "avg": round(st["mean"], 1),
                      "se": round(st["se"], 1) if st["se"] is not None else None,
                      "t": round(st["t"], 2) if st["t"] is not None else None,     # 均值离 0 有几倍标准误
                      "win_rate": round(wins / len(ys) * 100, 1)})
    best_hour = max(clock, key=lambda c: c["total"]) if clock else None
    worst_hour = min(clock, key=lambda c: c["total"]) if clock else None
    # 连胜/连亏 streak（金额正负；平推的单子跳过，见 _streak_stats）
    _st = _streak_stats([(_t_yuan(c) or 0) for c in closed_sorted])
    streaks = _st["streaks"]

    return {
        "clock": clock, "best": best_hour, "worst": worst_hour,
        "total_timed": len(timed),
        "streaks": streaks[-20:],
        "max_win_streak": _st["max_win"],
        "max_loss_streak": _st["max_loss"],
        "ok": True,
        "overview": _summary(closed),
        "open_count": sum(1 for t in trades if t["status"] == "open"),
        "abandoned_count": sum(1 for t in trades if t["status"] == "abandoned"),
        "by_symbol": {s: _summary(v) for s, v in sorted(by_symbol.items())},
        "timing": timing,
        "behavior": {"no_stop": no_stop, "planned_n": len(planned), "held_thru_stop": hold_loss,
                     "forced": sum(1 for t in trades if t.get("violation")),
                     "blocked": len(_load_gate_log())},
        # 累计盈亏曲线（金额，按平仓先后；最多 400 个点）
        "equity": _equity_series(closed_sorted),
        "scope": _trade_scope(trades),
        **_stats_facts(source, since),
    }


def _stats_facts(source: str, since: str) -> dict:
    """行为统计附带的两组历史事实（持时、叠加仓位）。只对"全部真实历史"给——带了起始日期就和这两组对不上。"""
    if since or source == "auto":
        return {}
    facts = _history_facts()

    def _b(d: dict) -> dict:
        return {"n": d["n"], "total_yuan": round(d["yuan"], 1),
                "avg_yuan": round(d["yuan"] / d["n"], 1) if d["n"] else None,
                "win_rate": round(d["wins"] / d["n"] * 100, 1) if d["n"] else None}

    def _t(a: dict, b: dict) -> Optional[float]:
        v = _bucket_t(a, b)
        return round(v, 2) if v is not None else None

    return {"hold": {k: _b(v) for k, v in facts["hold"].items()},
            "hold_t": _t(facts["hold"]["short"], facts["hold"]["long"]),
            "hold_cut_min": HOLD_CUT_MIN,
            "stack": {k: _b(v) for k, v in facts["stack"].items()},
            "stack_t": _t(facts["stack"]["0"], facts["stack"]["3"]),
            "stack_limit": STACK_LIMIT}


def _equity_series(closed_sorted: list, cap: int = 400) -> list:
    """已平仓单按平仓先后的累计金额 [[closed_ts, 累计元], ...]。跨品种只能用金额——各品种的点不能相加。"""
    out = []
    cum = 0.0
    step = max(1, len(closed_sorted) // cap)
    last = len(closed_sorted) - 1
    for i, t in enumerate(closed_sorted):
        y = _t_yuan(t)
        if y is None:
            continue
        cum += y
        if i % step == 0 or i == last:
            out.append([t["closed_ts"], round(cum, 1)])
    return out


def _trade_scope(trades: list) -> dict:
    """这批统计覆盖了多少笔、从哪天到哪天——样本范围要摆在数字旁边，不然 5 笔的 80% 胜率也像结论"""
    ts = sorted(t["ts"] for t in trades if t.get("ts"))
    return {"n": len(trades),
            "first": datetime.fromtimestamp(ts[0] / 1000).strftime("%Y-%m-%d") if ts else None,
            "last": datetime.fromtimestamp(ts[-1] / 1000).strftime("%Y-%m-%d") if ts else None}


@app.get("/api/discipline/config")
async def discipline_config_get():
    return {"ok": True, "discipline": load_config()["discipline"]}


@app.get("/api/multipliers")
async def multipliers():
    """合约乘数表 + 账户权益（前端开仓表单的风险金额用）。原来还带一份「手续费参考」（乘数 × 0.4 元/点）——
    没有依据的粗估，前端也从来没显示过，2026-12-06 删了；要看手续费就看你自己的成交记录（_t_fee）"""
    d = load_config()["discipline"]
    return {"ok": True, "multipliers": dict(CONTRACT_MULTIPLIER),
            "account_size": float(d.get("account_size") or 0)}


# ---------------------------------------------------------------- 行为画像（真实交易数据驱动，按金额）

_FLAW_MIN_N = 5   # 一项模式至少涉及 5 笔才列——一两笔说明不了习惯


def _flaw_profile() -> list[dict]:
    """从真实交易的完整历史里检出、且金额数据站得住的行为模式。每项：name / tag / evidence / antidote。
    规矩：
    ① 跨品种一律按金额（_t_yuan）——各品种的点不能相加；
    ② 涉及笔数 < _FLAW_MIN_N 的不列；
    ③ 证据写清样本量，结论不超过数据能支持的范围（两组差距在统计误差内就不算模式）；
    ④ 数据里看不到的事不贴标签——成交回报、交割单没有"止损点"这一栏，不能算作"无止损"。
    不打分：以前那个 0-100 的"严重度"是占比乘系数凑出来的，看着像测量，其实不是。"""
    from collections import Counter
    trades = [t for t in _load_full_trades() if t.get("source") != "auto"]
    closed = sorted([t for t in trades if t.get("status") == "closed" and t.get("result_pts") is not None
                     and t.get("ts") and t.get("closed_ts") and _t_yuan(t) is not None], key=lambda t: t["ts"])
    if len(closed) < 3:
        return []
    cfg = load_config()["discipline"]
    flaws: list[dict] = []

    def add(name: str, tag: str, evidence: str, antidote: str):
        flaws.append({"name": name, "tag": tag, "evidence": evidence, "antidote": antidote})

    ys = [_t_yuan(t) for t in closed]
    n = len(closed)
    y_win = [y for y in ys if y > 0]
    y_loss = [y for y in ys if y < 0]
    avg_w = sum(y_win) / len(y_win) if y_win else 0.0
    avg_l = sum(y_loss) / len(y_loss) if y_loss else 0.0

    # 0 叠加同向仓位：开仓时手里已有的同品种同向仓位越多，这一笔越差（空手 vs 已有 3 笔以上，差距要过 2 倍标准误）
    stk = _history_facts().get("stack") or {}
    s0, s3 = stk.get("0", {}), stk.get("3", {})
    stack_t = _bucket_t(s0, s3) if s0 and s3 else None
    if stack_t is not None and stack_t >= 2:
        def _stxt(k: str) -> str:
            b = stk[k]
            return f"{b['n']} 笔合计 {b['yuan']:+,.0f} 元（均 {b['yuan'] / b['n']:+,.0f} 元）" if b["n"] else "—"

        add("叠加同向仓位", f"空手时开的 {s0['yuan']:+,.0f} 元 / 已持 3 笔以上再开的 {s3['yuan']:+,.0f} 元",
            f"开仓时手里没有同品种同向仓位的：{_stxt('0')}；已有 1 笔的：{_stxt('1')}；已有 2 笔的：{_stxt('2')}；"
            f"已有 3 笔以上的：{_stxt('3')}——越叠越亏",
            f"同一品种同一方向，手里已有 {STACK_LIMIT} 笔就不再加第 {STACK_LIMIT + 1} 笔；要加仓只在浮盈的一侧加，并按总手数算风险。"
            "先照这条做，再用之后的实盘对账看它是不是真的省钱")

    # 1 亏大赚小：均亏远大于均赚——胜率再高也补不回来
    if len(y_win) >= _FLAW_MIN_N and len(y_loss) >= _FLAW_MIN_N and avg_l and avg_w / abs(avg_l) < 0.7:
        need = abs(avg_l) / avg_w if avg_w else None
        gross_loss = abs(sum(y_loss))
        big = sorted(closed, key=lambda t: _t_yuan(t))[:max(_FLAW_MIN_N, n // 10)]
        big_y = sum(_t_yuan(t) for t in big)
        n_long = sum(1 for t in big if t.get("direction") == "long")
        top_hour, top_n = Counter(datetime.fromtimestamp(t["ts"] / 1000).hour for t in big).most_common(1)[0]
        hold_med = sorted((t["closed_ts"] - t["ts"]) / 60000 for t in big)[len(big) // 2]
        ev = (f"均赚 {avg_w:+,.0f} 元（{len(y_win)} 笔）／均亏 {avg_l:+,.0f} 元（{len(y_loss)} 笔）"
              + (f"，一笔亏损要 {need:.1f} 笔盈利才补回来" if need else "")
              + f"。最亏的 {len(big)} 笔合计 {_fmt_yuan(big_y)}，占全部亏损的 {abs(big_y) / gross_loss * 100:.0f}%"
              f"：{n_long}/{len(big)} 笔是多单，中位持时约 {hold_med / 60:.0f} 小时"
              + (f"，{top_hour} 点开仓的最多（{top_n} 笔）" if top_n * 3 >= len(big) else ""))
        add("亏大赚小", f"最亏 {len(big)} 笔占 {abs(big_y) / gross_loss * 100:.0f}% 亏损", ev,
            "给单笔亏损定金额上限（按账户比例折成元，不是点数），到线无条件离场；盈利单按计划走，别为了「落袋」早跑")

    # 2 拿得越久越亏：按持时切成两段比金额（两组差距要过 2 倍标准误才列；t = 短持时均值 − 长持时均值）
    h = _history_facts().get("hold") or {}
    hs, hl = h.get("short", {}), h.get("long", {})
    hold_t = _bucket_t(hs, hl) if hs and hl else None
    if hold_t is not None and abs(hold_t) >= 2:
        longer_is_worse = hold_t > 0
        add("拿得越久越亏" if longer_is_worse else "拿得越久越赚",
            f"{HOLD_CUT_MIN} 分钟内 {hs['yuan'] / hs['n']:+,.0f} 元 / 以上 {hl['yuan'] / hl['n']:+,.0f} 元",
            f"持仓不到 {HOLD_CUT_MIN} 分钟就平掉的 {_bucket_txt(hs)}，合计 {hs['yuan']:+,.0f} 元；"
            f"拿过 {HOLD_CUT_MIN} 分钟的 {_bucket_txt(hl)}，合计 {hl['yuan']:+,.0f} 元"
            + ("——你全部的亏损都在后一段里" if longer_is_worse and hs["yuan"] > 0 > hl["yuan"] else ""),
            (f"给持仓定时间上限：{HOLD_CUT_MIN} 分钟内没按预期走出来就离场。这是从过去的相关性里得出的做法，"
             "照做之后到底省不省钱，要用之后的实盘对账") if longer_is_worse else
            "拿住单子：别在 30 分钟内为了落袋早跑")

    # 3 超量交易：超过你自己定的日内上限的天数（按交易日分组）
    daily_max = int(cfg.get("daily_max_trades", 3))
    by_day: dict[str, list] = {}
    for t in closed:
        by_day.setdefault(_trading_day(datetime.fromtimestamp(t["ts"] / 1000)), []).append(t)
    over_days = [d for d, v in by_day.items() if len(v) > daily_max]
    if len(over_days) >= _FLAW_MIN_N:
        early, later = [], []
        for v in by_day.values():
            for i, t in enumerate(sorted(v, key=lambda x: x["ts"])):
                (later if i >= daily_max else early).append(_t_yuan(t))
        add("超量交易", f"{len(over_days)}/{len(by_day)} 天超 {daily_max} 笔",
            f"{len(over_days)}/{len(by_day)} 个交易日超过你定的 {daily_max} 笔上限（最多一天 {max(len(v) for v in by_day.values())} 笔）；"
            f"超出的 {len(later)} 笔合计 {_fmt_yuan(sum(later))}，各天前 {daily_max} 笔合计 {_fmt_yuan(sum(early))}",
            "上限是你自己定的规则，到了就停。后面的单子并不比前面的更亏——停手省的是手续费和精力")

    # 4 只对「自己记的单」成立的几项（成交回报 / 交割单没有计划字段，不参与）
    planned = [t for t in trades if t.get("source") not in _NO_PLAN_SRC and t.get("source") != "auto"]
    no_stop = sum(1 for t in planned if not t.get("stop_points"))
    if no_stop >= _FLAW_MIN_N:
        add("没写止损就开仓", f"{no_stop}/{len(planned)} 笔",
            f"自己记录的 {len(planned)} 笔里有 {no_stop} 笔没填止损点",
            "开仓即挂硬止损（结构位之外），单笔风险 ≤ 账户 1%")
    forced = [t for t in trades if t.get("violation")]
    if forced:
        forced_y = [_t_yuan(t) for t in forced if _t_yuan(t) is not None]
        add("被闸门拦下仍强行开仓", f"{len(forced)} 笔",
            f"{len(forced)} 笔在风险闸门警告后仍强行通过，合计 {_fmt_yuan(sum(forced_y)) if forced_y else '—'}",
            "闸门提示的是你自己的历史里亏得最多的做法；每次强行通过都先写下理由，复盘时对账")
    by_ts = sorted(trades, key=lambda t: t.get("ts") or 0)
    double_up = [i for i in range(1, len(by_ts)) if by_ts[i - 1].get("status") == "closed"
                 and _t_yuan(by_ts[i - 1]) is not None and _t_yuan(by_ts[i - 1]) < 0
                 and float(by_ts[i].get("lots") or 1) >= float(by_ts[i - 1].get("lots") or 1) * 1.5]
    if len(double_up) >= _FLAW_MIN_N:
        add("亏损后加倍手数", f"{len(double_up)} 次",
            f"{len(double_up)} 次亏损了结后下一笔手数 ≥1.5 倍",
            "手数只由风险预算决定，和上一笔亏了多少无关")
    msg_n = sum(1 for t in trades if t.get("note") and any(k in t["note"] for k in _MSG_KW))
    if msg_n >= _FLAW_MIN_N:
        add("听消息开仓", f"{msg_n} 笔",
            f"{msg_n} 笔开仓理由含「朋友说/群里/老师带/听说」类关键词",
            "消息传到你耳朵里时，先建仓的人早已等好了对手盘")
    # 按对亏损的解释力排：叠加仓位是最大的一块，其次持时，再次盈亏结构，最后频率
    order = {"叠加同向仓位": 0, "拿得越久越亏": 1, "亏大赚小": 2, "超量交易": 3}
    flaws.sort(key=lambda f: order.get(f["name"], 9))
    return flaws[:11]


def _flaw_not_supported() -> list[dict]:
    """核对过、数据不支持的常见说法（列出来，免得以后又被当成结论）。
    每条都带样本量和均值；哪天差距超出统计误差（|t| ≥ 2），它就自动从这张表里消失。"""
    facts = _history_facts()
    out: list[dict] = []

    def _ns(claim: str, a: dict, b: dict, la: str, lb: str):
        t = _bucket_t(a, b)
        if t is not None and abs(t) < 2:
            out.append({"claim": claim,
                        "finding": f"{la}{_bucket_txt(a)}，{lb}{_bucket_txt(b)}——差距在统计误差内，不成立"})

    rp = facts["reopen"]
    _ns("亏了马上再开（报复性交易）更伤钱", rp["after_loss"], rp["after_win"], "亏后 30 分钟内再开的 ", "赚后再开的 ")
    _ns("平仓后 10 分钟内再开（手停不下来）更伤钱", rp["fast10"], rp["rest"], "10 分钟内再开的 ", "其余 ")
    _ns("每个交易日开盘第一笔最差", facts["day"]["first"], facts["day"]["rest"], "当天第一笔 ", "当天其余 ")
    # 做多 vs 做空
    trades = [t for t in _load_full_trades() if t.get("source") != "auto" and t.get("status") == "closed"
              and _t_yuan(t) is not None]
    lg = _yuan_stats([_t_yuan(t) for t in trades if t.get("direction") != "short"])
    sh = _yuan_stats([_t_yuan(t) for t in trades if t.get("direction") == "short"])
    if lg["se"] and sh["se"]:
        t = (lg["mean"] - sh["mean"]) / (lg["se"] ** 2 + sh["se"] ** 2) ** 0.5
        if abs(t) < 2:
            out.append({"claim": "只适合做空（做多明显更差）",
                        "finding": (f"做多 {lg['n']} 笔均 {lg['mean']:+,.0f} 元（胜率 {lg['win_rate']:.0f}%），"
                                    f"做空 {sh['n']} 笔均 {sh['mean']:+,.0f} 元（胜率 {sh['win_rate']:.0f}%）"
                                    "——差距在统计误差内，不成立")})
    return out


def _flaw_context() -> str:
    """行为画像注入块（AI 上下文用）：只给数据支持的模式，并要求教练照着数字说。"""
    flaws = _flaw_profile()
    blocked = len(_load_gate_log())
    ns = _flaw_not_supported()
    if not flaws and not blocked and not ns:
        return ""
    lines = [f"- {f['name']}：{f['evidence']}；对策：{f['antidote']}" for f in flaws]
    head = ("【该交易者的行为画像（由真实成交按金额算出，每条都带样本量。分析与建议优先针对这些模式；"
            "只能引用这里给出的数字，不要引申出数据里没有的原因）】")
    if ns:
        lines.append("- 以下说法已用他的成交核对过、不成立（不要再当成他的问题提出来）：" +
                     "；".join(f"{x['claim']}——{x['finding']}" for x in ns))
    if blocked:
        lines.append(f"- 🛡️ 风险闸门累计拦下 {blocked} 次开仓")
    return head + "\n" + "\n".join(lines)


@app.get("/api/flaw-profile")
async def flaw_profile_api():
    return {"ok": True, "flaws": _flaw_profile(), "not_supported": _flaw_not_supported(),
            "scope": _trade_scope([t for t in _load_full_trades() if t.get("source") != "auto"]),
            "blocked_count": len(_load_gate_log())}


@app.get("/api/risk-profile")
async def risk_profile_api():
    """实录风控画像：真实历史战绩推导的品种判停/减仓、方向禁令、失血时段、报复实绩。
    供人格分析页展示与闸门 G12/G13 使用。"""
    return _risk_profile()


@app.get("/api/trades/monthly")
async def trades_monthly():
    """月度曲线（完整历史=档案+主记录）：每月 笔数/盈亏金额/胜率/盈亏比/违规次数。
    跨品种只按金额合计；盈亏比（均赚÷均亏）同样按金额算。total_pts 仅为兼容保留。"""
    trades = _load_full_trades()
    closed = [t for t in trades if t.get("status") == "closed"
              and t.get("result_pts") is not None and t.get("source") != "auto"]
    months: dict[str, list] = {}
    for t in closed:
        m = (t.get("date") or "")[:7]
        if len(m) == 7 and _t_yuan(t) is not None:
            months.setdefault(m, []).append(t)
    viol: dict[str, int] = {}
    for t in trades:
        v = t.get("violation") or []
        if v:
            m = (t.get("date") or "")[:7]
            if len(m) == 7:
                viol[m] = viol.get(m, 0) + 1
    out = []
    for m in sorted(months):
        items = months[m]
        ys = [_t_yuan(t) for t in items]
        pts = [float(t["result_pts"]) for t in items]
        wins = [y for y in ys if y > 0]
        losses = [y for y in ys if y < 0]
        avg_w = sum(wins) / len(wins) if wins else 0.0
        avg_l = sum(losses) / len(losses) if losses else 0.0
        fees = [f for f in (_t_fee(t) for t in items) if f is not None]
        out.append({
            "month": m, "n": len(ys), "total_pts": round(sum(pts), 1),
            "total_yuan": round(sum(ys), 1),
            "total_fee": round(sum(fees), 2) if fees else None,
            "net_yuan": round(sum(ys) - sum(fees), 1) if fees else None,
            "win_rate": round(len(wins) / len(ys) * 100, 1) if ys else 0.0,
            "plr": round(avg_w / abs(avg_l), 2) if avg_l else None,
            "violations": viol.get(m, 0),
        })
    return {"ok": True, "months": out}


@app.post("/api/discipline/config")
async def discipline_config_post(body: dict):
    cfg = load_config()
    d = cfg["discipline"]
    for k in ("account_size", "risk_per_trade", "daily_stop", "cooling_min"):
        if k in body and isinstance(body[k], (int, float)):
            d[k] = float(body[k])
    for k in ("daily_max_trades",):
        if k in body and isinstance(body[k], (int, float)):
            d[k] = int(body[k])
    save_config(cfg)
    return {"ok": True, "discipline": d}


# ---------------------------------------------------------------- 交易心得

NOTES_FILE = BASE_DIR / "notes.json"


def _load_notes() -> list[dict]:
    if NOTES_FILE.exists():
        try:
            return json.loads(NOTES_FILE.read_text(encoding="utf-8"))
        except Exception:
            pass
    return []


def _save_notes(notes: list[dict]) -> None:
    try:
        _atomic_write(NOTES_FILE, json.dumps(notes, ensure_ascii=False, indent=2))
    except Exception:
        pass


@app.get("/api/notes")
async def get_notes():
    return {"ok": True, "items": list(reversed(_load_notes()))}


class NoteIn(BaseModel):
    title: str = ""
    content: str
    symbol: Optional[str] = None
    tags: str = ""
    date: str = ""


@app.post("/api/notes")
async def add_note(body: NoteIn):
    content = body.content.strip()
    if not content:
        raise HTTPException(status_code=400, detail="心得内容不能为空")
    notes = _load_notes()
    note = {
        "id": f"n{int(datetime.now().timestamp() * 1000)}",
        "ts": int(datetime.now().timestamp() * 1000),
        "title": body.title.strip() or content[:24],
        "date": body.date.strip() or datetime.now().strftime("%Y-%m-%d"),
        "symbol": (body.symbol or "").upper() or None,
        "tags": body.tags.strip(),
        "content": content,
        "synced": False,
    }
    notes.append(note)
    _save_notes(notes)
    return {"ok": True, "item": note}


@app.delete("/api/notes/{note_id}")
async def del_note(note_id: str):
    notes = _load_notes()
    remain = [n for n in notes if n["id"] != note_id]
    if len(remain) == len(notes):
        raise HTTPException(status_code=404, detail="心得不存在")
    _save_notes(remain)
    return {"ok": True}


class AiReviewIn(BaseModel):
    chats: list[dict] = []
    notes: list[dict] = []
    symbols: list[str] = []
    since: str = ""
    until: str = ""


def _clip_txt(s, n: int) -> str:
    s = str(s or "").strip().replace("\n", " ")
    return s if len(s) <= n else s[: n - 1] + "…"


@app.post("/api/ai/review")
async def ai_review(body: AiReviewIn):
    """AI 复盘：对话存档 + 心得 + 交易记录 → 行为模式分析"""
    chats = [c for c in (body.chats or []) if str(c.get("content", "")).strip()][:60]
    notes = [n for n in (body.notes or []) if str(n.get("content", "")).strip()][:50]
    trades = _load_trades()
    if not chats and not notes and not trades:
        raise HTTPException(status_code=400, detail="所选范围内没有可分析的记录")

    parts = []
    scope = f"（品种：{'、'.join(body.symbols) if body.symbols else '全部'}；时间：{body.since or '最早'} ~ {body.until or '今天'}）"
    if trades:
        lines = []
        for t in trades[-40:]:
            note_txt = f" 备注：{t.get('note', '')[:40]}" if t.get("note") else ""
            if t.get("result_pts") is not None:
                res = f"{float(t['result_pts']):+.0f} 点 / {_fmt_yuan(_t_yuan(t))}"
            else:
                res = "持仓中"
            plan = f"（{_plan_txt(t)}）"
            lines.append(
                f"- [{t.get('date', '')}] {t['symbol']} {'多' if t['direction'] == 'long' else '空'} "
                f"{t.get('lots', 1)}手 @ {t.get('entry')}{plan} → {res}{note_txt}"
            )
        parts.append(f"【交易记录 {len(trades)} 笔】（客观记录，盈亏为金额）\n" + "\n".join(lines))
    if notes:
        lines = [
            f"- [{n.get('date', '')}]{('[' + str(n['symbol']) + ']') if n.get('symbol') else ''}"
            f"{_clip_txt(n.get('title', ''), 30)}：{_clip_txt(n.get('content', ''), 220)}"
            for n in notes
        ]
        parts.append(f"【交易心得 {len(notes)} 条】（用户自己的判断与反思）\n" + "\n".join(lines))
    if chats:
        lines = []
        for c in chats:
            when = "时间未知"
            try:
                ts = float(c.get("ts") or 0)
                if ts > 0:
                    when = datetime.fromtimestamp(ts / 1000).strftime("%m-%d %H:%M")
            except (TypeError, ValueError, OSError, OverflowError):
                pass
            sym = str(c.get("sym") or "")
            ask = c.get("role") == "user"
            lines.append(f"- [{when}{(' ' + sym) if sym else ''}]{'问' if ask else '答'}："
                         f"{_clip_txt(c.get('content', ''), 100 if ask else 300)}")
        parts.append(f"【AI 对话 {len(chats)} 条】\n" + "\n".join(lines))

    prompt = f"""以下是这位期货交易者的存档{scope}。请基于且仅基于这些内容归纳：

一、记录里能确认的事实：交易记录体现的做单习惯（品种、方向、持时、仓位），逐条用记录举证，盈亏只用金额
二、心得与提问里反复出现的主题：引用原句
三、值得保留的做法：存档里明确有效的行为
四、改进建议：3~5 条可执行建议，逐条对应上面的事实，给出可对账的标准

不要套用"报复性交易""无止损"这类现成标签——成交记录里看不到动机和计划；没有记录支撑的不要写。
用中文输出 Markdown（## 分节），关键论断引用存档原句；信息不足时如实说明，不编造。

""" + "\n\n".join(parts)
    report = await _llm_text_retry(prompt, max_tokens=2400)
    return {"ok": True, "report": report, "stats": {"chats": len(chats), "notes": len(notes), "trades": len(trades)}}


class ReviewSaveIn(BaseModel):
    report: str
    since: str = ""
    until: str = ""
    symbols: list[str] = []
    stats: dict = {}


@app.post("/api/ai/review-save")
async def ai_review_save(body: ReviewSaveIn):
    """把复盘报告追加到飞书《AI 复盘报告》文档"""
    cfg = load_config()
    fs = cfg.get("feishu") or {}
    if not fs.get("app_id") or not fs.get("app_secret"):
        raise HTTPException(status_code=400, detail="未配置飞书应用凭证（⚙ 设置 → 飞书同步）")
    if not body.report.strip():
        raise HTTPException(status_code=400, detail="报告内容为空")
    doc_id = await _feishu_review_doc_id()
    if not doc_id:
        raise HTTPException(status_code=502, detail="飞书文档创建失败，请稍后重试")
    rng = f"{body.since or '最早'}~{body.until or '今天'}" if (body.since or body.until) else "全部时间"
    st = body.stats or {}
    head = (
        f"# 复盘报告 {datetime.now().strftime('%Y-%m-%d %H:%M')}\n"
        f"- 范围：{rng} · 品种：{'、'.join(body.symbols) or '全部'}"
        f" · 交易 {st.get('trades', 0)} 笔 + 心得 {st.get('notes', 0)} 条 + 对话 {st.get('chats', 0)} 条\n"
    )
    await _feishu_append(doc_id, _md_to_feishu_blocks(head + body.report))
    return {"ok": True}


# ---------------------------------------------------------------- 历史交易 AI 复盘（真实交割数据）

# ---------------------------------------------------------------- 历史交易盘面回放（入场快照 + MFE/MAE）

async def _daily_bars_for(symbol: str, totals: bool = False, since: Optional[str] = None, build: bool = True) -> list[dict]:
    """get_daily 标准化为升序日线（date/high/low/close/oi），失败返回空。
    totals=True：持仓那一列换成全品种所有月份合约加起来的，换过的那一根带 oi_total=True。两段接起来：最近 70 个交易日用 _variety_total 的（和品种博弈页同一份），
    更早的用 _history_total 的（各月份合约的日线从头加，落在 totals_hist.json）；两段都没有的日期还是主连自己的（不带 oi_total）。
    since 不给就是逐笔回放用的那个（最早那笔成交往前 40 天、退到月初）；build=False 的话更早那一段只用文件里已有的、不现做（回测用，不让请求干等）。
    为什么：主连的持仓只是背后那一个合约的，换月过来那天凭空多一截（psychology.capital_flow）。2026-12-24 拿全部 643 笔成交数过：
    逐笔回放的「5 日资金状态」有 288 笔（45%）和按合计算的不一样，「逆5日资金」这个标签 53 笔——品种博弈页按合计算、逐笔回放按主连算，同一个市场两种说法。
    逐笔回放用它（两个复盘入口）；闸门回测里用持仓的 G3、模拟回测也用它，从 _BT_TOTALS_SINCE 起（2026-12-25 量过：同一段日子 43% 的品种·日两套读法不一样）"""
    try:
        rows = await get_daily(symbol)
    except Exception:
        return []
    bars = []
    for r in rows:
        d = str(r.get("date") or r.get("datetime") or "")[:10]
        try:
            bar = {
                "date": d,
                "high": float(r.get("high") or 0), "low": float(r.get("low") or 0),
                "close": float(r.get("close") or 0), "oi": float(r.get("hold") or r.get("position") or 0),
            }
        except (TypeError, ValueError):
            continue
        if d and bar["close"] > 0:
            bars.append(bar)
    bars.sort(key=lambda b: b["date"])
    if totals and bars:
        hold: dict = {}
        start = since or _replay_since()
        try:
            if start:
                hold.update(await _history_total(symbol, start, rows, build=build))
        except Exception:
            pass
        try:
            tot = await _variety_total(symbol, rows)
        except Exception:
            tot = None
        if tot:
            hold.update({str(x.get("date") or "")[:10]: x.get("hold") for x in tot.get("rows") or []})
        bars = [dict(b, oi=float(hold[b["date"]]), oi_total=True) if hold.get(b["date"]) else b for b in bars]
    return bars


def _trade_day_idx(ts_ms: int, bars: list[dict]) -> int:
    """成交时间 → 所属交易日索引。夜盘（20 点后成交）归属下一根日线；非交易日找下一交易日"""
    if not ts_ms:
        return -1
    try:
        dt = datetime.fromtimestamp(ts_ms / 1000)
    except (TypeError, ValueError, OSError, OverflowError):
        return -1
    d = dt.strftime("%Y-%m-%d")
    idx = next((i for i, b in enumerate(bars) if b["date"] == d), -1)
    if idx < 0:
        return next((i for i, b in enumerate(bars) if b["date"] > d), -1)
    if dt.hour >= 20 and idx + 1 < len(bars):
        return idx + 1
    return idx


def _replay_tag(t: dict, bars: list[dict], mbars: Optional[list] = None) -> tuple[str, dict]:
    """单笔交易盘面回放：返回 (标注文本, 行为标签字典)。日线不足返回 ("", {})。
    mbars=15 分钟线 (ms, high, low) 升序列表——覆盖持有窗口时 MFE/MAE 用日内精度。"""
    if len(bars) < 25:
        return "", {}
    ei = _trade_day_idx(t.get("ts") or 0, bars)
    if ei < 20 or t.get("entry") is None:    # 成交回报里个别单子缺开仓价，没法回放（曾让整个复盘接口 500）
        return "", {}
    entry = float(t["entry"])
    sign = 1 if t["direction"] == "long" else -1
    is_long = t["direction"] == "long"

    # 合约口径校验：具体月份合约价格与主连日线背离（换月期/非主力成交）时回放无意义，宁缺毋滥
    b_check = bars[ei]
    if not (b_check["low"] * 0.9 <= entry <= b_check["high"] * 1.1):
        return "", {}

    win60 = bars[max(0, ei - 59):ei + 1]
    hi60 = max(b["high"] for b in win60)
    lo60 = min(b["low"] for b in win60)
    pos60 = (entry - lo60) / (hi60 - lo60) * 100 if hi60 > lo60 else 50.0
    ma20 = sum(b["close"] for b in bars[ei - 19:ei + 1]) / 20
    dev20 = (entry - ma20) / ma20 * 100

    b0, prev, b5 = bars[ei], bars[ei - 1], bars[ei - 5]
    rng = b0["high"] - b0["low"]
    day_pos = (entry - b0["low"]) / rng if rng > 0 else 0.5
    day_chg = (b0["close"] - prev["close"]) / prev["close"] * 100 if prev["close"] else 0
    oi5 = (b0["oi"] - b5["oi"]) / b5["oi"] * 100 if b5["oi"] else 0
    px5 = (b0["close"] - b5["close"]) / b5["close"] * 100 if b5["close"] else 0
    cap_tag = ("增仓" if oi5 > 1 else "减仓" if oi5 < -1 else "仓平") + \
              ("上行" if px5 > 0.5 else "下行" if px5 < -0.5 else "横盘")

    flags = {"chase": False, "counter_trend": False, "mfe_capture": None, "mae": None, "exit_early": False}
    if is_long and day_pos >= 0.78 and day_chg > 0.3:
        flags["chase"] = True
    if not is_long and day_pos <= 0.22 and day_chg < -0.3:
        flags["chase"] = True
    if (is_long and px5 < -0.5 and pos60 < 35) or (not is_long and px5 > 0.5 and pos60 > 65):
        flags["counter_trend"] = True
    against = (is_long and cap_tag in ("增仓下行", "减仓下行")) or (not is_long and cap_tag in ("增仓上行", "减仓上行"))

    tags = []
    if flags["chase"]:
        tags.append("追涨杀跌位")
    if flags["counter_trend"]:
        tags.append("逆势抄底摸顶")
    if against:
        tags.append("逆5日资金")
    # 展示口径：区间位置夹在 0-100（区间外无百分比意义）；浮盈/浮亏极值越界侧显示"无"
    head = (f"60日{max(0.0, min(100.0, pos60)):.0f}%分位 距MA20{dev20:+.1f}% "
            f"5日{cap_tag} 当日区间{max(0.0, min(100.0, day_pos)) * 100:.0f}%")
    if tags:
        head += "⚠" + "/".join(tags)

    tail = ""
    exit_ts = t.get("closed_ts") or 0
    xi = _trade_day_idx(exit_ts, bars) if exit_ts else ei
    if xi >= ei:
        # MFE/MAE 按方向取价：多头看最高/最低，空头看最低/最高（方向反了会把浮盈浮亏互换）。
        # 15 分钟线完整覆盖持有窗口时用日内精度，否则回退日线近似。
        mfe = mae = None
        prec = ""
        e_ms = t.get("ts") or 0
        if mbars and e_ms and exit_ts and mbars[0][0] <= e_ms and mbars[-1][0] >= exit_ts:
            seg_m = [b for b in mbars if e_ms <= b[0] <= exit_ts]
            if len(seg_m) >= 2:
                if sign > 0:
                    mfe = max(b[1] for b in seg_m) - entry
                    mae = min(b[2] for b in seg_m) - entry
                else:
                    mfe = entry - min(b[2] for b in seg_m)
                    mae = entry - max(b[1] for b in seg_m)
                prec = "（15分钟精度）"
        if mfe is None:
            seg = bars[ei:xi + 1]
            if sign > 0:
                mfe = max(b["high"] for b in seg) - entry
                mae = min(b["low"] for b in seg) - entry
            else:
                mfe = entry - min(b["low"] for b in seg)
                mae = entry - max(b["high"] for b in seg)
        flags["mfe_capture"] = None
        flags["mae"] = mae
        flags["mae_pct"] = round(mae / entry * 100, 2) if entry else None     # 占入场价的 %，跨品种可比
        flags["yuan"] = _t_yuan(t)
        res = float(t["result_pts"]) if t.get("result_pts") is not None else 0.0
        if mfe > 1e-9:
            flags["mfe_capture"] = res / mfe
        # 拿早判定：盈利单只兑现小半浮盈，且出场后 3 根日线继续朝有利方向走
        post = bars[xi + 1:xi + 4]
        if flags["mfe_capture"] is not None and 0 < flags["mfe_capture"] < 0.5 and post and t.get("exit"):
            drift = sign * (post[-1]["close"] - float(t["exit"])) / float(t["exit"]) * 100
            flags["exit_early"] = drift > 0.5
        cap_txt = f"（兑现{flags['mfe_capture'] * 100:.0f}%）" if flags["mfe_capture"] is not None and res > 0 else ""
        mfe_txt = f"{mfe:+.0f}" if mfe > 1e-9 else "无"
        mae_txt = f"{mae:+.0f}" if mae < -1e-9 else "无"
        tail = f" | 持有期浮盈极值{mfe_txt} 浮亏极值{mae_txt}{cap_txt}{prec}"
    return f" [{head}{tail}]", flags


def _replay_summary(flag_list: list[dict]) -> list[str]:
    """回放标签聚合 → 统计行。标签只是入场位置的客观描述；它和盈亏有没有关系，要用金额比过才说。"""
    if not flag_list:
        return []
    n = len(flag_list)
    chase = sum(1 for f in flag_list if f["chase"])
    counter = sum(1 for f in flag_list if f["counter_trend"])
    caps = [f["mfe_capture"] for f in flag_list if f["mfe_capture"] is not None and f["mfe_capture"] > 0]
    maes = [f["mae_pct"] for f in flag_list if f.get("mae_pct") is not None and f["mae_pct"] < 0]
    early = sum(1 for f in flag_list if f["exit_early"])
    lines = []

    def _cmp(name: str, sel) -> str:
        a = _yuan_stats([f["yuan"] for f in flag_list if sel(f) and f.get("yuan") is not None])
        b = _yuan_stats([f["yuan"] for f in flag_list if not sel(f) and f.get("yuan") is not None])
        if a["n"] < 10 or b["n"] < 10 or not a["se"] or not b["se"]:
            return f"{name} {a['n']}/{n} 笔（样本不足，不比较盈亏）"
        d = a["mean"] - b["mean"]
        se = (a["se"] ** 2 + b["se"] ** 2) ** 0.5
        verdict = "这类单子明显更差" if d <= -2 * se else "这类单子明显更好" if d >= 2 * se else "与其余单子的盈亏差距在统计误差内"
        return (f"{name} {a['n']}/{n} 笔，均 {_fmt_yuan(a['mean'])}（其余 {b['n']} 笔均 {_fmt_yuan(b['mean'])}）——{verdict}")

    if chase or counter:
        lines.append("- 入场位置（对照当日区间位置与 5 日趋势的客观描述）：" + "；".join(filter(None, [
            _cmp("追涨杀跌位", lambda f: f["chase"]) if chase else "",
            _cmp("逆势抄底摸顶位", lambda f: f["counter_trend"]) if counter else ""])))
    if caps:
        lines.append(f"- 盈利单浮盈兑现率平均 {sum(caps) / len(caps) * 100:.0f}%（实际结果 ÷ 持有期最大浮盈）")
    if maes:
        lines.append(f"- 持有期最大浮亏平均占入场价 {abs(sum(maes) / len(maes)):.2f}%")
    if early:
        lines.append(f"- 盈利单兑现不足一半、且出场后继续朝有利方向走：{early} 笔")
    return lines


class TradeReviewIn(BaseModel):
    days: int = 90      # 0 = 全部历史
    symbols: list[str] = []


@app.post("/api/ai/trade-review")
async def ai_trade_review(body: TradeReviewIn):
    """真实交易历史复盘：聚合统计 + 逐笔明细 → 教练视角的复盘报告。
    用完整历史、一律按金额（跨品种的点不能相加）；只陈述过了统计检验的东西，不引导模型去套"报复性交易"那类说法。"""
    trades = [t for t in _load_full_trades() if t.get("source") != "auto"]
    closed = [t for t in trades if t.get("status") == "closed" and t.get("result_pts") is not None
              and _t_yuan(t) is not None]
    if body.days > 0:
        cutoff = (datetime.now() - timedelta(days=body.days)).strftime("%Y-%m-%d")
        closed = [t for t in closed if (t.get("date") or "") >= cutoff]
    if body.symbols:
        want = {s.upper() for s in body.symbols}
        closed = [t for t in closed if t["symbol"].upper() in want]
    if len(closed) < 3:
        raise HTTPException(status_code=400, detail=f"样本太少（{len(closed)} 笔已平仓，至少 3 笔才能复盘）")
    closed.sort(key=lambda t: (t.get("closed_ts") or t.get("ts") or 0))

    ys = [_t_yuan(t) for t in closed]
    ov = _yuan_stats(ys)
    y_win = [y for y in ys if y > 0]
    y_loss = [y for y in ys if y < 0]
    max_lose_streak = _streak_stats(ys)["max_loss"]
    lg = _yuan_stats([_t_yuan(t) for t in closed if t["direction"] == "long"])
    sh = _yuan_stats([_t_yuan(t) for t in closed if t["direction"] == "short"])
    by_sym: dict[str, list] = {}
    for t in closed:
        by_sym.setdefault(t["symbol"], []).append(_t_yuan(t))
    sym_rows = sorted(by_sym.items(), key=lambda kv: sum(kv[1]))[:10]
    h_win = sorted(h for h in (_hold_min_of(t) for t in closed if _t_yuan(t) > 0) if h is not None)
    h_loss = sorted(h for h in (_hold_min_of(t) for t in closed if _t_yuan(t) < 0) if h is not None)
    fees_total = round(sum(f for f in (_t_fee(t) for t in closed) if f is not None), 2)
    worst_t = min(closed, key=lambda t: _t_yuan(t))
    best_t = max(closed, key=lambda t: _t_yuan(t))
    need = (abs(sum(y_loss) / len(y_loss)) / (sum(y_win) / len(y_win))) if y_win and y_loss else None
    stat_lines = [
        f"- 已平仓 {len(closed)} 笔：胜率 {ov['win_rate']:.0f}%（盈 {len(y_win)} / 亏 {len(y_loss)}），"
        f"合计 {_fmt_yuan(ov['total'])}（毛），手续费 ¥{fees_total:,.0f}",
        f"- 平均盈利 {sum(y_win) / len(y_win):+,.0f} 元 vs 平均亏损 {sum(y_loss) / len(y_loss):+,.0f} 元"
        + (f"（盈亏比 {ov['plr']:.2f}；一笔亏损要 {need:.1f} 笔盈利才补回来）" if need and ov["plr"] is not None else ""),
        f"- 最大单笔亏损 {_fmt_yuan(_t_yuan(worst_t))}（{worst_t.get('date')} {worst_t['symbol']} "
        f"{'多' if worst_t['direction'] == 'long' else '空'}）；最大单笔盈利 {_fmt_yuan(_t_yuan(best_t))}；最长连亏 {max_lose_streak} 笔",
        f"- 方向：多单 {lg['n']} 笔合计 {_fmt_yuan(lg['total'])}（均 {_fmt_yuan(lg['mean'])}）/ "
        f"空单 {sh['n']} 笔合计 {_fmt_yuan(sh['total'])}"
        + (f"——两组差距{'超出' if abs(lg['mean'] - sh['mean']) > 2 * ((lg['se'] or 0) ** 2 + (sh['se'] or 0) ** 2) ** 0.5 else '在'}统计误差内"
           if lg["se"] and sh["se"] else ""),
    ]
    if h_win and h_loss:
        stat_lines.append(f"- 持仓时长（中位数）：盈利单 {h_win[len(h_win) // 2]:.0f} 分钟 vs "
                          f"亏损单 {h_loss[len(h_loss) // 2]:.0f} 分钟")
    hs = _yuan_stats([_t_yuan(t) for t in closed if (_hold_min_of(t) or 0) < HOLD_CUT_MIN])
    hl = _yuan_stats([_t_yuan(t) for t in closed if (_hold_min_of(t) or 0) >= HOLD_CUT_MIN])
    if hs["n"] and hl["n"]:
        stat_lines.append(
            f"- 持时分组：不到 {HOLD_CUT_MIN} 分钟平掉的 {hs['n']} 笔合计 {_fmt_yuan(hs['total'])}（均 {_fmt_yuan(hs['mean'])}）；"
            f"拿过 {HOLD_CUT_MIN} 分钟的 {hl['n']} 笔合计 {_fmt_yuan(hl['total'])}（均 {_fmt_yuan(hl['mean'])}）")
    stk = {k: _yuan_stats(v) for k, v in _stack_split(closed).items()}
    if stk["3"]["n"]:
        stat_lines.append("- 叠加仓位（开仓时手里已有的同品种同向仓位数 → 这一笔的结果）：" + "；".join(
            f"{'空手' if k == '0' else '已有 ' + k + (' 笔及以上' if k == '3' else ' 笔')}"
            f" {st['n']} 笔均 {_fmt_yuan(st['mean'])}（合计 {_fmt_yuan(st['total'])}）"
            for k, st in stk.items() if st["n"]))
    if sym_rows:
        stat_lines.append("分品种（金额）：" + "、".join(f"{s} {_fmt_yuan(sum(v))}/{len(v)} 笔" for s, v in sym_rows))

    # 个性化发现（只含过了统计检验的）+ 已核对不成立的说法——两者都基于全部历史
    for r in _mine_rules():
        stat_lines.append(f"- 📋 个性化发现（过了统计检验，基于全部历史）：{r['rule']} → {r['action']}")
    ns = _flaw_not_supported()
    if ns:
        stat_lines.append("- 已用成交核对、不成立的说法（不要再写成他的问题）：" + "；".join(x["claim"] for x in ns))

    # 盘面回放：预载涉及品种的日线（V8 队列串行，但每品种 30 分钟缓存，只拉一次）
    # 与 15 分钟线（约 2 个月覆盖——持有窗口在其内的交易 MFE/MAE 用日内精度）
    symbols_involved = sorted({t["symbol"] for t in closed})
    basis_note = await _warm_history(symbols_involved) or "5 日资金状态里的持仓按主连算。"   # 更早那一段的合计先备好（几个品种同时做），说明里那句也它给
    bars_map, m15_map = {}, {}
    for s in symbols_involved:
        bars_map[s] = await _daily_bars_for(s, totals=True)
        try:
            mrows = await get_minute(s, "15")
        except Exception:
            mrows = []
        idx = []
        for r in mrows:
            try:
                ms = int(datetime.fromisoformat(str(r["datetime"])).timestamp() * 1000)
                hi_, lo_ = float(r.get("high") or 0), float(r.get("low") or 0)
                if hi_ > 0 and lo_ > 0:
                    idx.append((ms, hi_, lo_))
            except (TypeError, ValueError, OSError, OverflowError):
                continue
        m15_map[s] = idx

    detail = []
    flag_list = []
    for t in closed[-40:]:
        hold = f"（持时{t['hold_min']}分）" if t.get("hold_min") is not None else ""
        contract = f"({t['contract']})" if t.get("contract") else ""
        viol = " 🚫强行" if t.get("violation") else ""
        try:
            tag, flags = _replay_tag(t, bars_map.get(t["symbol"], []), m15_map.get(t["symbol"]))
        except Exception:
            tag, flags = "", {}       # 单笔回放失败不影响整份复盘
        if flags:
            flag_list.append(flags)
        detail.append(
            f"- {t.get('date', '')} {t['symbol']}{contract} "
            f"{'多' if t['direction'] == 'long' else '空'} {t.get('lots', 1)}手 "
            f"{t.get('entry')}→{t.get('exit')}{hold} {_fmt_yuan(_t_yuan(t))}（{float(t['result_pts']):+.0f} 点）{viol}{tag}"
        )
    stat_lines.extend(_replay_summary(flag_list))

    holds_open = [t for t in _load_trades() if t.get("status") == "open"]
    hold_lines = [
        f"- {t.get('date', '')} {t['symbol']} {'多' if t['direction'] == 'long' else '空'} "
        f"{t.get('lots', 1)}手 @ {t.get('entry')}（{_plan_txt(t)}）"
        for t in holds_open[:8]
    ]

    scope = f"近 {body.days} 天" if body.days > 0 else "全部历史"
    if body.symbols:
        scope += f"·品种 {'、'.join(body.symbols)}"

    prompt = f"""以下是这位期货交易者的真实成交复盘范围（{scope}）。数据来自期货公司结算单和期货通成交回报，是客观事实。所有盈亏都是金额（元）——不同品种的点值不同，点数不能相加。

【汇总统计】
{chr(10).join(stat_lines)}

【逐笔明细】（最多最近 40 笔。每笔末尾 [ ] 内为入场时刻的盘面位置：60 日分位/距 MA20/5 日资金状态/当日区间位置，以及持有期最大浮盈/浮亏与浮盈兑现率——日线粒度近似，夜盘成交归属下一交易日。{basis_note}其中的"行为标签"只是对入场位置的客观描述，它和盈亏有没有关系要看数字，不要直接当成错误）
{chr(10).join(detail)}

【当前持仓】
{chr(10).join(hold_lines) if hold_lines else "无持仓"}

请以交易教练视角生成历史交易复盘报告（Markdown，## 分节，1200 字内）：

一、钱是怎么亏的：只根据上面的汇总，指出亏损集中在哪几处（品种 / 方向 / 钟点 / 持时 / 叠加仓位），用数字和占比说明每一处的大小。
二、个性化发现：逐条展开「📋 个性化发现」——它说明了什么、对应的做法是什么、怎么在之后的实盘里对账验证。
三、核对过不成立的说法：照实写出「已用成交核对、不成立」里的条目，说明这些不是他的问题，以后不要再当成毛病提。
四、改进建议：3~5 条，每条对应上面一条有统计支撑的发现，给出可执行、可对账的标准。注明这些建议是从历史相关性里得出的，是否真的省钱要用之后的实盘验证。

要求：只引用上面给出的数字；两组差距在统计误差内的、或样本不足 10 笔的，不要写成结论；不做人性定律归因，不贴情绪标签；数据缺失明说；不编造。结尾注明不构成投资建议。"""

    report = await _llm_text_retry(prompt, max_tokens=2800)
    return {
        "ok": True, "report": report,
        "stats": {"trades": len(closed), "days": body.days, "symbols": body.symbols,
                  "win_rate": round(ov["win_rate"], 1), "total_yuan": round(ov["total"], 1)},
    }


# ---------------------------------------------------------------- 飞书

FEISHU_BASE = "https://open.feishu.cn/open-apis"
_feishu_token = {"token": "", "expire_at": 0.0}


_symbol_review_cache: dict[tuple, tuple[float, dict]] = {}


@app.get("/api/symbol-review/{symbol}")
async def symbol_review(symbol: str, days: int = 0):
    """分品种深度复盘：该品种全部真实交易（完整历史）+ 盘面回放 → AI 个性化报告。
    单品种内点数可比，所以点和元都给；跨品种的结论一律以金额为准。"""
    sym = symbol.strip().upper()
    trades = [t for t in _load_full_trades() if t.get("source") != "auto"]
    closed = [t for t in trades if t.get("status") == "closed"
              and t.get("result_pts") is not None
              and (t["symbol"].upper() == sym or _ths_pref(t["symbol"]) == sym)]
    if days > 0:
        cutoff = (datetime.now() - timedelta(days=days)).strftime("%Y-%m-%d")
        closed = [t for t in closed if (t.get("date") or "") >= cutoff]
    if len(closed) < 3:
        raise HTTPException(status_code=400, detail=f"{sym} 样本不足（{len(closed)} 笔已平仓，至少 3 笔）")
    closed.sort(key=lambda t: (t.get("closed_ts") or t.get("ts") or 0))

    # 30 分钟缓存：报告生成约 40 秒（回放+LLM），重复请求直接回放；交易笔数变化即失效
    ck = (sym, days, len(closed))
    hit = _symbol_review_cache.get(ck)
    if hit and time.time() - hit[0] < 1800:
        return {**hit[1], "cached": True}

    pts = [float(t["result_pts"]) for t in closed]
    wins = [p for p in pts if p > 0]
    losses = [p for p in pts if p < 0]
    longs = [t for t in closed if t["direction"] == "long"]
    shorts = [t for t in closed if t["direction"] == "short"]

    def _grp(items):
        if not items:
            return "无"
        p_ = [float(t["result_pts"]) for t in items]
        wr = sum(1 for x in p_ if x > 0) / len(p_) * 100
        return f"{len(items)} 笔、胜率 {wr:.0f}%、累计 {sum(p_):+.0f} 点、均值 {sum(p_) / len(p_):+.0f}"

    stat_lines = [
        f"- 已平仓 {len(closed)} 笔：胜率 {len(wins) / len(closed) * 100:.0f}%，累计 {sum(pts):+.0f} 点 / "
        f"{sum(y for y in (_t_yuan(t) for t in closed) if y is not None):+,.0f} 元，"
        f"手续费 {sum(t.get('fees') or t.get('fee') or 0 for t in closed):.0f} 元",
        f"- 做多：{_grp(longs)} ｜ 做空：{_grp(shorts)}",
        f"- 最大单笔亏损 {min(pts):+.0f} 点 / 最大单笔盈利 {max(pts):+.0f} 点",
    ]
    if wins and losses:
        aw, al = sum(wins) / len(wins), abs(sum(losses) / len(losses))
        stat_lines.append(f"- 平均盈利 {aw:+.0f} vs 平均亏损 -{al:.0f} 点（盈亏比 {aw / al if al else 999:.2f}）")
    rp_sym = _risk_profile()["symbols"].get(sym) or {}
    if rp_sym.get("n"):
        stat_lines.append(f"- 实录风控判定：{rp_sym.get('verdict')}（{rp_sym['n']} 笔合计 {rp_sym.get('total_yuan', 0):+,.0f} 元，"
                          f"均 {rp_sym.get('avg_yuan', 0):+,.0f} 元/笔，±{2 * (rp_sym.get('se') or 0):,.0f}）"
                          + (f"，{'做多' if rp_sym.get('dir_ban') == 'long' else '做空'}方向禁令" if rp_sym.get("dir_ban") else ""))
    # 结算单官方盈亏校验（元）
    official = [t.get("official_pnl") for t in closed if t.get("official_pnl") is not None]
    if official:
        stat_lines.append(f"- 结算单官方平仓盈亏合计 {sum(official):+,.0f} 元（用于交叉验证点数口径）")

    # 盘面回放（复用现有回放器；持仓按全品种合计，见 _daily_bars_for）
    bars_map = {sym: await _daily_bars_for(sym, totals=True)}
    try:
        mrows = await get_minute(sym, "15")
    except Exception:
        mrows = []
    m15 = []
    for r in mrows:
        try:
            ms = int(datetime.fromisoformat(str(r["datetime"])).timestamp() * 1000)
            hi_, lo_ = float(r.get("high") or 0), float(r.get("low") or 0)
            if hi_ > 0 and lo_ > 0:
                m15.append((ms, hi_, lo_))
        except (TypeError, ValueError, OSError, OverflowError):
            continue

    detail, flag_list = [], []
    for t in closed[-40:]:
        try:
            tag, flags = _replay_tag(t, bars_map.get(sym, []), m15)
        except Exception:
            tag, flags = "", {}
        if flags:
            flag_list.append(flags)
        viol = " 🚫强行" if t.get("violation") else ""
        hold = f"（持时{t['hold_min']}分）" if t.get("hold_min") is not None else ""
        mood = f" 情绪:{t['mood']}" if t.get("mood") else ""
        detail.append(
            f"- {t.get('date', '')} {'多' if t['direction'] == 'long' else '空'} {t.get('lots', 1)}手 "
            f"{t['entry']}→{t.get('exit')}{hold} {float(t['result_pts']):+.0f}点{mood}{viol}{tag}"
        )
    replay_sum = _replay_summary(flag_list)

    # 该品种出场质量
    eq = _exit_quality()
    eq_sym = [q for q in eq if q["symbol"].upper() == sym]
    q_counts: dict[str, int] = {}
    for q in eq_sym:
        q_counts[q["quality"]] = q_counts.get(q["quality"], 0) + 1
    mood_groups: dict[str, list[float]] = {}
    for t in closed:
        if t.get("mood"):
            mood_groups.setdefault(t["mood"], []).append(float(t["result_pts"]))
    mood_txt = "、".join(
        f"{mo} {sum(v):+.0f}点/{len(v)}笔" for mo, v in sorted(mood_groups.items(), key=lambda kv: sum(kv[1]))
    ) or "无标记"

    prompt = f"""以下是用户在 **{sym}** 这一个品种上的全部真实交易（{scope_txt(days)}），请做单品种复盘：

【汇总】
{chr(10).join(stat_lines)}
{chr(10).join(replay_sum)}

【逐笔明细】（末尾 [ ] 为入场时刻的盘面位置与持有期浮盈/浮亏极值；其中的位置标签是客观描述，不是对错判断）
{chr(10).join(detail)}

【出场分档】（按每笔自己的收益率分档）{json.dumps(q_counts, ensure_ascii=False)}
【开仓情绪标记】{mood_txt}

输出（Markdown，## 分节，900 字内）：
一、在这个品种上你整体是亏是赚、亏/赚在什么结构（方向/时段/持仓时长）——用汇总里的数字
二、入场位置：各类标签各几笔；只有当汇总里写明了"明显更差/更好"的金额比较时才下结论，否则只报笔数
三、出场：各分档占比，点出金额上最重的一两笔（用逐笔明细里的日期和数字）
四、这个品种的做法建议：3 条，每条对应上面一条有数字支撑的发现，给出可对账的标准
五、去留：结合"实录风控判定"那一行说明依据；判定是"停"就照实说停

要求：每句结论引用具体数值；样本不足的维度明说；不套用现成的行为标签；不编造。结尾注明不构成投资建议。"""

    report = await _llm_text_retry(prompt, max_tokens=2800)
    result = {"ok": True, "symbol": sym, "trades": len(closed),
              "total_pts": round(sum(pts), 1),
              "total_yuan": round(sum(y for y in (_t_yuan(t) for t in closed) if y is not None), 1),
              "report": report}
    _symbol_review_cache[ck] = (time.time(), result)
    return result


def scope_txt(days: int) -> str:
    return f"近 {days} 天" if days > 0 else "全部历史"


async def _feishu_push(text: str) -> bool:
    """飞书群机器人 webhook 推送（未配置时静默跳过）"""
    cfg = load_config()
    url = (cfg.get("feishu") or {}).get("webhook_url")
    if not url:
        return False
    try:
        async with httpx.AsyncClient(timeout=10) as client:
            r = await client.post(url, json={"msg_type": "text", "content": {"text": text[:3900]}})
        ok = r.status_code == 200 and r.json().get("code", 0) == 0
        if not ok:
            import logging
            logging.getLogger("uvicorn.error").info(f"[feishu-push] 失败：{r.text[:120]}")
        return ok
    except Exception as e:
        import logging
        logging.getLogger("uvicorn.error").info(f"[feishu-push] 异常：{e}")
        return False


def _feishu_cfg(cfg: dict) -> dict:
    return cfg.get("feishu") or {}


async def _feishu_get_token(force: bool = False) -> str:
    now = asyncio.get_event_loop().time()
    if not force and _feishu_token["token"] and now < _feishu_token["expire_at"] - 60:
        return _feishu_token["token"]
    cfg = _feishu_cfg(load_config())
    if not cfg.get("app_id") or not cfg.get("app_secret"):
        raise HTTPException(status_code=400, detail="未配置飞书应用凭证（App ID / App Secret）")
    async with httpx.AsyncClient(timeout=20) as client:
        r = await client.post(
            f"{FEISHU_BASE}/auth/v3/tenant_access_token/internal",
            json={"app_id": cfg["app_id"], "app_secret": cfg["app_secret"]},
        )
    data = r.json()
    if data.get("code") != 0:
        raise HTTPException(status_code=400, detail=f"飞书认证失败：{data.get('msg')}")
    _feishu_token["token"] = data["tenant_access_token"]
    _feishu_token["expire_at"] = now + data.get("expire", 7200)
    return _feishu_token["token"]


def _md_to_feishu_blocks(md_text: str) -> list[dict]:
    """极简 Markdown -> 飞书 docx 块"""
    blocks = []
    for line in md_text.split("\n"):
        s = line.rstrip()
        if not s.strip():
            blocks.append({"block_type": 2, "text": {"elements": [{"text_run": {"content": ""}}], "style": {}}})
            continue
        text_el = [{"text_run": {"content": s, "text_element_style": {}}}]
        if s.startswith("### "):
            blocks.append({"block_type": 5, "heading3": {"elements": text_el}})
        elif s.startswith("## "):
            blocks.append({"block_type": 4, "heading2": {"elements": text_el}})
        elif s.startswith("# "):
            blocks.append({"block_type": 3, "heading1": {"elements": text_el}})
        elif s.lstrip().startswith(("- ", "* ")):
            blocks.append({"block_type": 12, "bullet": {"elements": [{"text_run": {"content": s.lstrip()[2:], "text_element_style": {}}}]}})
        else:
            blocks.append({"block_type": 2, "text": {"elements": text_el, "style": {}}})
    return blocks


async def _feishu_append(doc_id: str, blocks: list[dict]) -> None:
    token = await _feishu_get_token()
    async with httpx.AsyncClient(timeout=20) as client:
        r = await client.post(
            f"{FEISHU_BASE}/docx/v1/documents/{doc_id}/blocks/{doc_id}/children",
            headers={"Authorization": f"Bearer {token}"},
            json={"children": blocks[:90]},
        )
    data = r.json()
    if data.get("code") != 0:
        raise HTTPException(status_code=502, detail=f"飞书写入失败：{data.get('msg')}")


async def _feishu_ensure_doc() -> str:
    """获取配置的文档 ID；没有则创建《期货交易心得》文档"""
    cfg = load_config()
    fs = _feishu_cfg(cfg)
    doc_id = fs.get("doc_id") or ""
    if doc_id:
        return doc_id
    token = await _feishu_get_token()
    title = fs.get("doc_title") or "期货交易心得"
    async with httpx.AsyncClient(timeout=20) as client:
        r = await client.post(
            f"{FEISHU_BASE}/docx/v1/documents",
            headers={"Authorization": f"Bearer {token}"},
            json={"title": title},
        )
    data = r.json()
    if data.get("code") != 0:
        raise HTTPException(status_code=502, detail=f"飞书创建文档失败：{data.get('msg')}（请确认应用已开通「云文档」读写权限）")
    doc_id = data["data"]["document"]["document_id"]
    cfg = load_config()
    cfg.setdefault("feishu", {})
    cfg["feishu"]["doc_id"] = doc_id
    save_config(cfg)
    return doc_id


async def _feishu_review_doc_id():
    """确保《AI 复盘报告》文档存在；失败返回 None"""
    import logging
    cfg = load_config()
    doc_id = (cfg.get("feishu") or {}).get("review_doc_id") or ""
    if doc_id:
        return doc_id
    try:
        token = await _feishu_get_token()
        async with httpx.AsyncClient(timeout=20) as _client:
            r = await _client.post(
                f"{FEISHU_BASE}/docx/v1/documents",
                headers={"Authorization": f"Bearer {token}"},
                json={"title": "AI 复盘报告"},
            )
        data = r.json()
        if data.get("code") == 0 and data.get("data", {}).get("document"):
            doc_id = data["data"]["document"]["document_id"]
            cfg = load_config()
            cfg.setdefault("feishu", {})["review_doc_id"] = doc_id
            save_config(cfg)
    except Exception as e:
        logging.getLogger("uvicorn.error").info(f"[review-save] 创建文档异常：{type(e).__name__} {e}")
    return doc_id or None


def _note_to_md(note: dict) -> str:
    title = note.get("title") or (note.get("content") or "")[:24]
    t = datetime.fromtimestamp(note["ts"] / 1000)
    meta_parts = [note.get("date") or t.strftime("%Y-%m-%d")]
    if note.get("symbol"):
        meta_parts.append(note["symbol"])
    if note.get("tags"):
        meta_parts.append(f"#{note['tags']}")
    meta_parts.append(t.strftime("%H:%M"))
    return f"### {title}\n- {' · '.join(meta_parts)}\n{note['content']}\n"


class ChatExportIn(BaseModel):
    content: str
    title: str = "AI 对话记录"


async def _feishu_chat_doc_id():
    """确保《AI 对话记录》文档存在；失败返回 None"""
    import logging
    cfg = load_config()
    doc_id = (cfg.get("feishu") or {}).get("chat_doc_id") or ""
    if doc_id:
        return doc_id
    try:
        token = await _feishu_get_token()
        async with httpx.AsyncClient(timeout=20) as _client:
            r = await _client.post(
                f"{FEISHU_BASE}/docx/v1/documents",
                headers={"Authorization": f"Bearer {token}"},
                json={"title": "AI 对话记录"},
            )
        data = r.json()
        if data.get("code") == 0 and data.get("data", {}).get("document"):
            doc_id = data["data"]["document"]["document_id"]
            cfg = load_config()
            cfg.setdefault("feishu", {})["chat_doc_id"] = doc_id
            save_config(cfg)
    except Exception as e:
        logging.getLogger("uvicorn.error").info(f"[chat-export] 创建文档异常：{type(e).__name__} {e}")
    if not doc_id:
        doc_id = await _feishu_ensure_doc()
    return doc_id or None


async def _feishu_log_chat_round(symbol, question: str, answer: str):
    """每轮 AI 对话自动追加到飞书文档；失败静默"""
    import logging
    try:
        doc_id = await _feishu_chat_doc_id()
        if not doc_id:
            return
        name = ""
        if symbol:
            try:
                name = (await get_directory(max_age=3600)).get(symbol, {}).get("name", "")
            except Exception:
                pass
        head = f"【{datetime.now().strftime('%Y-%m-%d %H:%M')}】{symbol or '未关联品种'}{('（' + name + '）') if name else ''}"
        text = f"{head}\n【问】{question[:500]}\n【AI 答】{answer[:1500]}\n"
        blocks = [
            {"block_type": 2, "text": {"elements": [{"text_run": {"content": text[i:i + 900], "text_element_style": {}}}], "style": {}}}
            for i in range(0, len(text), 900)
        ]
        await _feishu_append(doc_id, blocks)
    except Exception as e:
        logging.getLogger("uvicorn.error").info(f"[chat-log] 自动记录失败：{type(e).__name__} {e}")


@app.post("/api/chat-export")
async def chat_export(body: ChatExportIn):
    cfg = load_config()
    fs = cfg.get("feishu") or {}
    if not fs.get("app_id") or not fs.get("app_secret"):
        raise HTTPException(status_code=400, detail="未配置飞书应用凭证")
    text = body.content.strip()
    if not text:
        raise HTTPException(status_code=400, detail="对话内容为空")
    doc_id = await _feishu_chat_doc_id()
    if not doc_id:
        raise HTTPException(status_code=502, detail="创建对话文档失败，请检查飞书配置")
    blocks = [
        {"block_type": 2, "text": {"elements": [{"text_run": {"content": text[i:i + 900], "text_element_style": {}}}], "style": {}}}
        for i in range(0, len(text), 900)
    ]
    await _feishu_append(doc_id, blocks)
    return {"ok": True, "doc_id": doc_id}


@app.post("/api/notes/feishu-sync")
async def notes_feishu_sync(note_id: str = "", all_unsynced: bool = True):
    notes = _load_notes()
    targets = [n for n in notes if n["id"] == note_id] if note_id else \
              [n for n in notes if not n.get("synced")]
    if not targets:
        return {"ok": True, "synced": 0, "msg": "没有待同步的心得"}
    doc_id = await _feishu_ensure_doc()
    blocks = []
    for n in targets:
        blocks.extend(_md_to_feishu_blocks(_note_to_md(n)))
    try:
        await _feishu_append(doc_id, blocks)
    except HTTPException as e:
        plain = "\n".join(_note_to_md(n) for n in targets)
        plain_blocks = [
            {"block_type": 2, "text": {"elements": [{"text_run": {"content": plain[i:i + 900], "text_element_style": {}}}], "style": {}}}
            for i in range(0, len(plain), 900)
        ]
        try:
            await _feishu_append(doc_id, plain_blocks)
        except Exception:
            raise e
    ids = {n["id"] for n in targets}
    fresh = _load_notes()
    for n in fresh:
        if n["id"] in ids:
            n["synced"] = True
    _save_notes(fresh)
    return {"ok": True, "synced": len(targets), "doc_id": doc_id}


class FeishuCfgIn(BaseModel):
    app_id: str = ""
    app_secret: str = ""
    doc_title: str = "期货交易心得"
    webhook_url: str = ""
    clear: bool = False


@app.post("/api/feishu/config")
async def set_feishu_config(body: FeishuCfgIn):
    cfg = load_config()
    fs = cfg.setdefault("feishu", {})
    if body.clear:
        cfg["feishu"] = {}
        save_config(cfg)
        return {"ok": True}
    if body.app_id.strip():
        fs["app_id"] = body.app_id.strip()
    if body.app_secret.strip():
        fs["app_secret"] = body.app_secret.strip()
    if body.doc_title.strip():
        fs["doc_title"] = body.doc_title.strip()
    if body.webhook_url.strip():
        fs["webhook_url"] = body.webhook_url.strip()
    if body.app_id.strip() or body.app_secret.strip():
        fs.pop("doc_id", None)
    save_config(cfg)
    return {"ok": True}


@app.post("/api/feishu/push-test")
async def feishu_push_test():
    ok = await _feishu_push("✅ 心理博弈助手推送测试：配置成功，预警与晨报将推送到本群。")
    if not ok:
        cfg = load_config()
        if not (cfg.get("feishu") or {}).get("webhook_url"):
            raise HTTPException(status_code=400, detail="未配置 webhook URL")
        raise HTTPException(status_code=502, detail="推送失败，请检查 webhook 地址与群机器人设置")
    return {"ok": True}


# ---------------------------------------------------------------- 交易者画像

PROFILE_FILE = BASE_DIR / "trader_profile.json"
_profile_cache: dict = {"data": None, "mt": None}


def _load_profile() -> dict:
    """带 mtime 缓存：文件在进程外被改过（比如纠正旧系统自动生成的画像）也要能读到新内容。
    旧版只在进程内读一次、永不失效——文件改了界面照旧显示旧的，下一次保存还会把旧内容写回去。"""
    try:
        mt = PROFILE_FILE.stat().st_mtime
    except OSError:
        mt = None
    if _profile_cache["data"] is not None and _profile_cache.get("mt") == mt:
        return _profile_cache["data"]
    if mt is not None:
        try:
            _profile_cache["data"] = json.loads(PROFILE_FILE.read_text(encoding="utf-8"))
            _profile_cache["mt"] = mt
            return _profile_cache["data"]
        except Exception:
            pass
    return {"style": "", "lessons": [], "symbols": [], "risk_preference": "", "updated": ""}


def _save_profile(p: dict) -> None:
    p["updated"] = datetime.now().strftime("%Y-%m-%d %H:%M")
    _atomic_write(PROFILE_FILE, json.dumps(p, ensure_ascii=False, indent=2))
    try:
        _profile_cache["mt"] = PROFILE_FILE.stat().st_mtime
    except OSError:
        _profile_cache["mt"] = None
    _profile_cache["data"] = p


def _profile_context() -> str:
    p = _load_profile()
    lines = []
    if p.get("style"):
        lines.append(f"交易风格：{p['style']}")
    if p.get("risk_preference"):
        lines.append(f"风险偏好：{p['risk_preference']}")
    if p.get("symbols"):
        lines.append(f"常交易品种：{','.join(p['symbols'][:8])}")
    if p.get("lessons"):
        lines.append("历史教训（注意避免重复）：")
        for les in p["lessons"][-5:]:
            lines.append(f"  - {les[:120]}")
    for r in p.get("rules", []):
        lines.append(f"体系规则 {r.get('id', '')}（必须遵守）：{r.get('rule', '')}")
        if r.get("reason"):
            lines.append(f"  原因：{r['reason'][:80]}")
    if not lines:
        return ""
    return "\n【交易者画像（AI 记忆，分析时个性化适配）】\n" + "\n".join(lines)


def _position_context() -> str:
    trades = _load_trades()
    open_trades = [t for t in trades if t["status"] == "open"]
    recent_closed = [t for t in trades if t["status"] == "closed" and t.get("result_pts") is not None][-5:]
    if not open_trades and not recent_closed:
        return ""
    lines = []
    if open_trades:
        lines.append("当前持仓（分析时请注意：持仓会让人产生确认偏误，请主动挑战持仓方向）：")
        for t in open_trades:
            d = "多" if t["direction"] == "long" else "空"
            lines.append(
                f"  {t['symbol']} {d} {t.get('lots', 1)}手 @{t['entry']}，"
                f"{_plan_txt(t)}（{t['date']}开仓）"
            )
    if recent_closed:
        ys = [_t_yuan(t) for t in recent_closed]
        wins = sum(1 for y in ys if y is not None and y > 0)
        lines.append("近5笔盈亏（元）：" + "/".join(f"{t['symbol']} {(_t_yuan(t) or 0):+,.0f}" for t in recent_closed)
                     + f"（胜率{wins}/{len(ys)}）")
    # 同向叠加：手里同一品种同一方向的合计手数（期货通直读的持仓优先，没有就用账本）
    try:
        sd: dict[tuple, float] = {}
        src = THS_SYNC.get("positions") or [
            {"symbol": t["symbol"], "direction": t["direction"], "lots": t.get("lots", 1)} for t in open_trades]
        for p_ in src:
            k = (_ths_pref(p_.get("symbol", "")), p_.get("direction", "long"))
            sd[k] = sd.get(k, 0.0) + float(p_.get("lots") or 1)
        over = [(k, v) for k, v in sd.items() if v > STACK_LIMIT]
        if over:
            s3 = (_history_facts().get("stack") or {}).get("3") or {}
            lines.append("同向叠加：" + "；".join(f"{k[0]} {'多' if k[1] == 'long' else '空'}单合计 {v:g} 手" for k, v in over)
                         + (f"（上限 {STACK_LIMIT}；历史上手里已有 {STACK_LIMIT} 笔以上同向仓时再开的单子 {s3['n']} 笔合计 "
                            f"{s3['yuan']:+,.0f} 元——分析时优先谈这一点）" if s3.get("n") else ""))
    except Exception:
        pass
    # 系统自检块：信号引擎战绩（带区间）+ 资金曲线 + 今日账 + 历史亏损事实。
    # 教练要对自己的信号如实：区间跨过 50% 就不能把信号说成有预测力。
    try:
        rec = _sig_record()
        if rec["n"]:
            lines.append(
                f"系统信号战绩：{rec['n']} 次命中 {rec['hits']}（{rec['hit_rate']}%，95% 区间 {rec['lo']}–{rec['hi']}%；"
                f"口径=信号所在交易日之后一根日 K 的开→收方向对错）。"
                f"区间下沿高于 50% 才算有已被证实的参考价值；区间跨过 50% 时引用信号必须说明它并不比抛硬币强")
    except Exception:
        pass
    try:
        _eq_file = BASE_DIR / "equity_history.json"
        if _eq_file.exists():
            hist = json.loads(_eq_file.read_text(encoding="utf-8"))
            if len(hist) >= 5:
                first, last = hist[0]["equity"], hist[-1]["equity"]
                asof = datetime.fromtimestamp(hist[-1]["ts"] / 1000).strftime("%m-%d %H:%M")
                lines.append(f"账户权益曲线：{first:,.0f} → {last:,.0f}（{len(hist)}个采样点，数据截至 {asof}，"
                             f"区间{'+' if last >= first else ''}{last - first:,.0f}）")
    except Exception:
        pass
    today = _trading_day()
    today_log = [l for l in _SHIELD_STATE["trade_log"] if l.get("date") == today]
    if today_log:
        closed_y = 0.0
        for l in today_log:
            if "closed_ts" in l:
                mult = CONTRACT_MULTIPLIER.get(_variety_prefix(_ths_pref(l.get("symbol", ""))), 10)
                closed_y += (l.get("final_pnl") or 0) * mult * float(l.get("lots") or 1)
        lines.append(f"今日自动日志：{len(today_log)}笔，已平仓合计 {closed_y:+,.0f} 元")
        # 今日节奏（成交回报的精确计时）——只给事实，不下"这是负期望行为"的结论，金额数据不支持那个说法
        opens_ts = sorted(l["first_seen"] for l in today_log if l.get("first_seen"))
        gaps = []
        for c in sorted((l for l in today_log if l.get("closed_ts")), key=lambda l: l["closed_ts"]):
            nxt = next((ts for ts in opens_ts if ts > c["closed_ts"]), None)
            if nxt and 0 <= nxt - c["closed_ts"] <= 600 * 60000:
                gaps.append(round((nxt - c["closed_ts"]) / 60000, 1))
        if gaps:
            lines.append(f"今日节奏：平仓→再开间隔 {gaps} 分钟（≤10分钟 {sum(1 for g in gaps if g <= 10)}/{len(gaps)} 次）")
    try:
        facts = _history_facts()
        if facts.get("worst_hour") is not None and facts.get("worst_hour_share"):
            w_h = (facts.get("hours") or {}).get(facts["worst_hour"]) or {}
            sig = ("（均值低于 0 达 2 倍标准误以上，统计上确实在亏）" if (w_h.get("t") or 0) <= -2
                   else "（差距未超出统计误差，引用时说明这一点）")
            lines.append(
                f"历史亏损集中点：{facts['worst_hour']:02d}:00 这一小时开的仓共 {facts['worst_hour_n']} 笔，"
                f"合计 {facts['worst_hour_yuan']:+,.0f} 元，占全部历史亏损的 {facts['worst_hour_share']}%{sig}")
        hs, hl = (facts.get("hold") or {}).get("short", {}), (facts.get("hold") or {}).get("long", {})
        hold_t = _bucket_t(hs, hl) if hs and hl else None
        if hold_t is not None and abs(hold_t) >= 2:
            lines.append(
                f"持时与盈亏：持仓不到 {HOLD_CUT_MIN} 分钟就平的 {hs['n']} 笔，合计 {hs['yuan']:+,.0f} 元；"
                f"拿过 {HOLD_CUT_MIN} 分钟的 {hl['n']} 笔，合计 {hl['yuan']:+,.0f} 元（两组差距是标准误的 {abs(hold_t):.1f} 倍）。"
                "这是相关性：可以据此建议给持仓设时间上限，但不要说成「拿得久导致亏损」已被证明")
        ns = _flaw_not_supported()
        if ns:
            lines.append("已核对、不成立的说法（不要再当成用户的问题）：" + "；".join(x["claim"] for x in ns))
    except Exception:
        pass
    return "\n【仓位状态（AI 上下文）】\n" + "\n".join(lines)


class ProfileUpdate(BaseModel):
    style: str = ""
    risk_preference: str = ""
    add_lesson: str = ""
    add_symbol: str = ""
    remove_lesson: int = -1


@app.get("/api/profile")
async def get_profile():
    return {"ok": True, "profile": _load_profile()}


@app.post("/api/profile/synthesize")
async def synthesize_profile():
    """AI 综合画像：从真实记录（交易+行为画像+拦截情绪+心得）推导交易风格/风险偏好/教训——
    手填是自我认知，AI 综合是数据认知；两者都进上下文，教练两头对照。
    用完整历史、按金额（跨品种的点不能相加）。"""
    trades = [t for t in _load_full_trades() if t.get("source") != "auto"]
    closed = [t for t in trades if t.get("status") == "closed" and t.get("result_pts") is not None
              and _t_yuan(t) is not None]
    if len(trades) < 3:
        raise HTTPException(status_code=400, detail="记录不足 3 笔——先记几笔真实交易或导入交割单，画像才有据可依")
    flaws = _flaw_profile()
    shield = await shield_status()
    gate = _load_gate_log()
    from collections import Counter
    gate_moods = Counter(g.get("mood") for g in gate if g.get("mood"))
    open_moods = Counter(t.get("mood") for t in trades if t.get("mood"))
    exit_moods = Counter(t.get("exit_mood") for t in closed if t.get("exit_mood"))
    wins = [_t_yuan(t) for t in closed if _t_yuan(t) > 0]
    losses = [_t_yuan(t) for t in closed if _t_yuan(t) < 0]
    by_sym: dict[str, list] = {}
    for t in closed:
        by_sym.setdefault(t["symbol"], []).append(_t_yuan(t))
    notes = _load_notes()[-20:]
    sc = _trade_scope(trades)

    lines = [
        f"- 交易 {len(trades)} 笔（已平 {len(closed)}，{sc['first']} ～ {sc['last']}）：胜率 {len(wins) / len(closed) * 100:.0f}%"
        if closed else f"- 交易 {len(trades)} 笔（已平 0）",
        (f"- 平均盈利 {sum(wins) / len(wins):+.0f} vs 平均亏损 {sum(losses) / len(losses):+.0f} 元"
         if wins and losses else ""),
        f"- 开仓情绪分布：{dict(open_moods) if open_moods else '无违规情绪样本'}",
        f"- 平仓定性分布：{dict(exit_moods) if exit_moods else '无'}",
        f"- 闸门拦截 {len(gate)} 次（{dict(gate_moods) if gate_moods else '无'}），纪律连胜 {shield.get('streak', 0)} 天",
        f"- 品种盈亏（元）：{'；'.join(f'{s} {sum(v):+,.0f}元/{len(v)}笔' for s, v in sorted(by_sym.items(), key=lambda kv: sum(kv[1]))[:6])}",
    ]
    if flaws:
        lines.append("- 缺陷画像：" + "；".join(f"{f['name']}（{f['evidence']}）" for f in flaws[:5]))
    if notes:
        lines.append("- 近期心得摘录：" + "；".join((n.get("title") or n.get("content", "")[:30]) for n in notes[:8]))
    prompt = f"""你是反幻想交易教练。基于以下这位期货交易者的真实记录（全部由数据得出，无自我描述），综合推导他的交易者画像：

{chr(10).join(ln for ln in lines if ln)}

输出（Markdown，400 字内）：
**交易风格**：一句话（基于数据的行为模式，如"化工品种短线情绪交易者，追涨FOMO主导"）
**风险偏好**：一句话（由成交数据里的仓位、持时、盈亏结构推断的实际做法，不是自以为的）
**核心教训**：3-5 条（每条对应一条数据证据，可执行）
**教练总评**：两三句——他最大的敌人是谁，最先该改的一件事是什么

要求：每句结论都必须能对应到上面的数据；数据不足的维度明说"样本不足"；不迎合、不编造。结尾注明不构成投资建议。"""
    report = await _llm_text_retry(prompt, max_tokens=1600)

    p = _load_profile()
    p["ai_summary"] = report
    p["ai_summary_ts"] = int(datetime.now().timestamp() * 1000)
    try:
        import re as _re

        def _clean_field(txt: str, cap: int = 200) -> str:
            """截到 cap 内的最后一个完整子句——绝不入库半句话"""
            t = txt.strip()[:cap]
            if t and not t[-1] in "。！？.!?":
                cut = max(t.rfind("。"), t.rfind("！"), t.rfind("？"), t.rfind("；"))
                if cut > 10:
                    t = t[:cut] + "。"
            return t

        m = _re.search(r"交易风格[^\n：:]*[：:]\s*([^\n]+)", report)
        if m:
            p["style"] = _clean_field(m.group(1))
        m = _re.search(r"风险偏好[^\n：:]*[：:]\s*([^\n]+)", report)
        if m:
            p["risk_preference"] = _clean_field(m.group(1))
        for lm in _re.finditer(r"^\s*(?:[-*]\s*)?(\S[^\n]{8,80})$", report.split("核心教训")[-1].split("**教练总评**")[0], _re.M):
            txt = lm.group(1).strip().lstrip("-* ").strip()
            if txt and not any(txt[:12] in x for x in p.get("lessons", [])):
                p.setdefault("lessons", []).append(txt[:150])
        p["lessons"] = p["lessons"][-20:]
    except Exception:
        pass
    _save_profile(p)
    return {"ok": True, "profile": p}


@app.post("/api/profile")
async def update_profile(body: ProfileUpdate):
    p = _load_profile()
    changed = False
    if body.style.strip():
        p["style"] = body.style.strip()[:100]
        changed = True
    if body.risk_preference.strip():
        p["risk_preference"] = body.risk_preference.strip()[:50]
        changed = True
    if body.add_lesson.strip():
        p.setdefault("lessons", []).append(body.add_lesson.strip()[:150])
        p["lessons"] = p["lessons"][-20:]
        changed = True
    if body.add_symbol.strip():
        syms = p.setdefault("symbols", [])
        s = body.add_symbol.strip().upper()
        if s not in syms:
            syms.append(s)
            p["symbols"] = syms[:15]
        changed = True
    if body.remove_lesson >= 0 and body.remove_lesson < len(p.get("lessons", [])):
        p["lessons"].pop(body.remove_lesson)
        changed = True
    if changed:
        _save_profile(p)
    return {"ok": True, "profile": p}


# ---------------------------------------------------------------- 晨/夜报（心理博弈简报）

REPORT_FILE = BASE_DIR / "morning_report.json"
_report_state = {"generating": False}


def _report_slot(now=None) -> str:
    """报告时段：9-21 点为当日晨报(am)，21 点后为当晚夜报(pm)，9 点前归前一晚(pm)"""
    now = now or datetime.now()
    day = now.strftime("%Y-%m-%d")
    if now.hour < 9:
        prev = now.fromordinal(now.toordinal() - 1)
        return f"{prev.strftime('%Y-%m-%d')}-pm"
    if now.hour >= 21:
        return f"{day}-pm"
    return f"{day}-am"


def _load_reports() -> dict:
    if REPORT_FILE.exists():
        try:
            return json.loads(REPORT_FILE.read_text(encoding="utf-8"))
        except Exception:
            pass
    return {}


def _save_reports(data: dict) -> None:
    try:
        _atomic_write(REPORT_FILE, json.dumps(data, ensure_ascii=False, indent=2))
    except Exception:
        pass


async def _generate_report() -> str:
    """晨/夜报：自选品种博弈快照 + 持仓诊断 + 外盘锚 → AI 反幻想简报"""
    # 先结算信号战绩——自检块永远带最新判决
    try:
        await _sig_settle_daily()
    except Exception:
        pass
    parts = []
    syms = sorted(set(_MONITOR["watch"]) | {"SC0", "AU0"})[:8]
    lines = []
    for s in syms:
        try:
            snap = await asyncio.wait_for(psych_snapshot(s), 25)  # 单品种超时：慢源不拖死整份报告
        except Exception:
            continue
        r = snap["parties"]["retail"]
        watch = next((seg for seg in _variety_profile(s).split("｜") if seg.startswith("跟踪")), "")
        f = snap.get("fundamentals") or {}
        fund_short = ""
        if f.get("inventory") is not None and f.get("inv_chg2w_pct") is not None:
            fund_short = f"仓单{f['inv_chg2w_pct']:+.1f}%/2周"
        if f.get("basis") is not None:
            fund_short += ("，" if fund_short else "") + f"基差{f['basis']:+.0f}" + (f"（{f['basis_pct']:+.1f}%）" if f.get("basis_pct") is not None else "")
        seat = snap.get("seats") or {}
        seat_short = f"席位净变{seat['net_chg']:+,}" if seat.get("net_chg") is not None else ""
        lines.append(
            f"- {s}（{snap.get('name', '')}）：{snap['regime']['label']}，"
            f"{snap['last']}（{snap.get('change_pct'):+.2f}%），"
            f"日线资金「{snap['capital'].get('state5') or '数据不足'}」，"
            f"散户陷阱指数 {r['trap_risk']}/100"
            + (f"；供需：{fund_short}" if fund_short else "")
            + (f"；{seat_short}（{seat.get('bias', '')}）" if seat_short else "")
            + (f"；{watch}" if watch else "")
        )
    if lines:
        parts.append("【自选品种博弈快照】\n" + "\n".join(lines))

    # 方向研判（盘前提示 / 盘后三周期——晨报出短中期，夜报出短中长）
    try:
        rp_syms = _risk_profile().get("symbols")
        sig_lines = []
        for s in syms[:8]:
            try:
                snap_sig = await psych_snapshot(s)  # 复用上方已缓存的快照
            except Exception:
                continue
            sig = _signal_from_snapshot(s, snap_sig, rp_syms)
            arrow = {"long": "看多", "short": "看空", "watch": "观望"}[sig["direction"]]
            tf = sig["timeframes"]
            med = {"long": "偏多", "short": "偏空", "watch": "中性"}[tf["medium"]["direction"]]
            lng = {"long": "偏多", "short": "偏空", "watch": "中性"}[tf["long"]["direction"]]
            risk_txt = f"（{sig['risk_note']}）" if sig.get("risk_note") else ""
            sig_lines.append(
                f"- **{s}（{sig['name']}）：{arrow} {sig['confidence']}%**{risk_txt} · "
                f"短期{arrow} / 中期{med} / 长期{lng} · "
                + "；".join(sig["evidence"][:3])
            )
        if sig_lines:
            parts.append("【方向研判（盘前提示 / 盘后三周期）】\n" + "\n".join(sig_lines))
    except Exception:
        pass

    # 持仓与诊断
    try:
        trades = _load_trades()
        holds = [t for t in trades if t.get("status") == "open"]
        if holds:
            h_lines = []
            # 同品种同方向的合计手数（只算实盘持仓）——超过上限要写进晨夜报
            sd_lots: dict[tuple, float] = {}
            for h in holds:
                if _is_real_live(h):
                    k = (_ths_pref(h["symbol"]), h.get("direction"))
                    sd_lots[k] = sd_lots.get(k, 0.0) + float(h.get("lots") or 1)
            for h in holds:
                q = _quote_cache.get(h["symbol"], (0, {}))[1]
                last = q.get("last") if q else None
                flt = f"，浮动 {((last - h['entry']) * (1 if h['direction'] == 'long' else -1)):+.1f} 点" if last else ""
                h_lines.append(
                    f"- {h['symbol']} {'多' if h['direction'] == 'long' else '空'} {h.get('lots', 1)}手："
                    f"入 {h.get('entry')}，{_plan_txt(h)}{flt}"
                )
            over = [f"{k[0]} {'多' if k[1] == 'long' else '空'}单合计 {v:g} 手" for k, v in sd_lots.items() if v > STACK_LIMIT]
            if over:
                s3 = (_history_facts().get("stack") or {}).get("3") or {}
                h_lines.append("- 同向叠加（上限 " + str(STACK_LIMIT) + " 手）：" + "；".join(over)
                               + (f"。历史上手里已有 {STACK_LIMIT} 笔以上同向仓时再开的单子 {s3['n']} 笔合计 "
                                  f"{s3['yuan']:+,.0f} 元" if s3.get("n") else ""))
            parts.append("【当前持仓（今日盯住其止损位与资金方向变化）】\n" + "\n".join(h_lines))
        issues = [i for i in _DIAG["issues"] if i["sev"] in ("fatal", "warn")][:5]
        if issues:
            parts.append("【交易诊断未决问题】\n" + "\n".join(f"- [{i['sev']}] {i['title']}：{i['evidence']}" for i in issues))
    except Exception:
        pass

    # 实录风控红线（每天睁眼先看到红线在哪）
    try:
        rp = _risk_profile()
        stops = [s for s, v in rp["symbols"].items() if v["verdict"] == "停"]
        reduces = [s for s, v in rp["symbols"].items() if v["verdict"] == "减"]
        bh = "、".join(f"{h['hour']:02d}:00（{h['n']} 笔均 {_fmt_yuan(h['avg_yuan'])}）" for h in rp.get("bad_hours", []))
        tr = _sim_trial_progress()
        tr_txt = "；".join(f"{t['symbol']} 沙盒记录 {t['n']}/30 笔、平均每笔收益率 {(t.get('ret_pct') or 0):+.2f}%" for t in tr) or "当前无判停品种"
        seg = []
        if stops:
            seg.append(f"- 判停品种（开仓即被 G12 拦截）：{'、'.join(stops)}")
        if reduces:
            seg.append(f"- 手数减半品种：{'、'.join(reduces)}")
        if bh:
            seg.append(f"- 失血时段（G13 拦截）：{bh}")
        seg.append(f"- 判停品种的沙盒记录（规则信号的表现，不是你的优势）：{tr_txt}")
        parts.append("【实录风控红线（你的战绩划定的）】\n" + "\n".join(seg))
    except Exception:
        pass

    # 系统自检：信号引擎战绩（带区间）+ 资金曲线 + 今日账 + 历史体检。结论只在统计上站得住时才下。
    try:
        seg2 = []
        rec = _sig_record()
        if rec["n"]:
            rets = [e["ret_pct"] if e["direction"] == "long" else -e["ret_pct"] for e in _sig_valid_settled()]
            if rec["lo"] is not None and rec["lo"] > 50:
                verdict = "区间下沿高于 50%，有已被证实的参考价值"
            elif rec["hi"] is not None and rec["hi"] < 50:
                verdict = "区间上沿不到 50%，确实比抛硬币差"
            else:
                verdict = "区间跨过 50%，还不能说明它比抛硬币强或弱"
            seg2.append(f"- 信号引擎战绩：{rec['n']} 次命中 {rec['hits']}（{rec['hit_rate']}%，95% 区间 "
                        f"{rec['lo']}–{rec['hi']}%），方向化累计 {sum(rets):+.1f}%——{verdict}")
        _eq_file2 = BASE_DIR / "equity_history.json"
        if _eq_file2.exists():
            hist = json.loads(_eq_file2.read_text(encoding="utf-8"))
            if len(hist) >= 2:
                asof = datetime.fromtimestamp(hist[-1]["ts"] / 1000).strftime("%m-%d %H:%M")
                day_pts = [h for h in hist if _trading_day(datetime.fromtimestamp(h["ts"] / 1000)) == _trading_day()]
                seg2.append(f"- 资金曲线：{hist[0]['equity']:,.0f} → {hist[-1]['equity']:,.0f}"
                            f"（{len(hist)} 点，数据截至 {asof}，区间 {hist[-1]['equity'] - hist[0]['equity']:+,.0f}）"
                            + (f"，今日 {day_pts[-1]['equity'] - day_pts[0]['equity']:+,.0f}" if len(day_pts) >= 2 else ""))
        tlog = [l for l in _SHIELD_STATE["trade_log"] if l.get("date") == _trading_day()]
        if tlog:
            closed_y = 0.0
            for l in tlog:
                if "closed_ts" in l:
                    closed_y += (l.get("final_pnl") or 0) * CONTRACT_MULTIPLIER.get(
                        _variety_prefix(_ths_pref(l.get("symbol", ""))), 10) * float(l.get("lots") or 1)
            seg2.append(f"- 今日盾日志：{len(tlog)} 笔开仓（自动记录），已平仓合计 {closed_y:+,.0f} 元")
        # 历史体检（金额口径）。如实说明它的局限：红线本身就是从这些亏损里总结出来的（样本内），
        # 所以它只说明"红线覆盖了你过去的亏损"，不等于"照做以后就会赚"。旧版把它写成"价值证明…少做=多赚"，是夸大。
        try:
            cf = await shield_counterfactual()
            if cf.get("ok") and cf.get("total_trades", 0) >= 50 and cf.get("actual_yuan") is not None:
                seg2.append(
                    f"- 历史体检：{cf['total_trades']} 笔真实交易合计 {cf['actual_yuan']:+,.0f} 元；"
                    f"其中落在当前红线内（判停品种 / 方向禁令 / 失血时段）的 {cf['blocked_n']} 笔为 "
                    f"{cf['blocked_yuan']:+,.0f} 元，其余 {cf['total_trades'] - cf['blocked_n']} 笔为 "
                    f"{cf['would_yuan']:+,.0f} 元。红线是从这些亏损里总结出来的，"
                    f"这只说明它覆盖了你过去的亏损，不等于以后照做就会赚")
        except Exception:
            pass
        if seg2:
            parts.append("【系统自检（引擎战绩 / 资金 / 今日账 / 历史体检）】\n" + "\n".join(seg2))
    except Exception:
        pass

    # 外盘锚
    try:
        intl_items = await asyncio.wait_for(fetch_intl(), 30)
        lines = []
        for it in intl_items:
            pct = it.get("chg_pct")
            if it.get("last") is not None:
                lines.append(f"- {it['name']}：{it['last']}（{'+' if (pct or 0) >= 0 else ''}{pct}%）")
        if lines:
            parts.append("【外盘大势锚】\n" + "\n".join(lines))
    except Exception:
        pass

    # 昨日执行回顾（闸门/违规/平仓定性的每日闭环，晨报最有用）
    try:
        # 自动模拟 vs 手动对比（系统纪律的价值用数字呈现）
        sim = _auto_sim_stats()
        sim_today = sim.get("today", {})
        if sim_today.get("count"):
            my_closed = [t for t in _load_trades() if t.get("status") == "closed"
                         and t.get("date") == yd and t.get("result_pts") is not None]
            my_y = [y for y in (_t_yuan(t) for t in my_closed) if y is not None]
            # 两组口径不同（模拟跨品种只能比收益率，实盘报金额），只并列事实，不下"纪律的价格"这种结论
            parts.append(
                f"【昨日模拟与实盘（并列事实）】🤖 系统模拟：{sim_today['count']} 笔、胜率 {sim_today.get('win_rate', 0)}%、"
                f"平均每笔 {sim_today.get('avg_ret_pct'):+.2f}%"
                + (f"；👤 你的实盘：{len(my_closed)} 笔、合计 {sum(my_y):+,.0f} 元" if my_y else "；你的实盘当日无平仓")
            )
    except Exception:
        pass
    try:
        yd = (datetime.now() - timedelta(days=1)).strftime("%Y-%m-%d")

        def _d_of(ts) -> str:
            try:
                return datetime.fromtimestamp((ts or 0) / 1000).strftime("%Y-%m-%d")
            except (TypeError, ValueError, OSError, OverflowError):
                return ""

        all_trades_ = _load_trades()
        y_open = [t for t in all_trades_ if t.get("date") == yd]
        y_forced = sum(1 for t in y_open if t.get("violation"))
        y_closed = [t for t in all_trades_ if t.get("status") == "closed" and _d_of(t.get("closed_ts")) == yd]
        exit_moods: dict[str, int] = {}
        for t in y_closed:
            exit_moods[t.get("exit_mood") or "未定性"] = exit_moods.get(t.get("exit_mood") or "未定性", 0) + 1
        y_blocked = sum(1 for g in _load_gate_log() if _d_of(g.get("ts")) == yd)
        y_yuan = [y for y in (_t_yuan(t) for t in y_closed) if y is not None]
        if y_open or y_closed or y_blocked:
            mood_txt = "、".join(f"{k} {v} 笔" for k, v in exit_moods.items()) or "无"
            parts.append(
                f"【昨日执行回顾】开仓 {len(y_open)} 笔（强行违规 {y_forced}）；闸门拦截 {y_blocked} 次；"
                f"平仓 {len(y_closed)} 笔（{mood_txt}），当日已实现 {sum(y_yuan):+,.0f} 元"
            )
    except Exception:
        pass

    # 宏观要闻 + 自选品种要闻（辅助参考；品种并行抓取）
    try:
        nblk = await _news_context(5)
        if nblk:
            parts.append(nblk)
        news_results = await asyncio.gather(*[_variety_news(s, limit=1) for s in syms], return_exceptions=True)
        v_lines = []
        for s, res in zip(syms, news_results):
            if isinstance(res, Exception):
                continue
            for it in res:
                v_lines.append(f"- [{s} {it['time'][5:16] if len(it['time']) >= 16 else it['time']}] {it['title'][:55]}")
        if v_lines:
            parts.append("【自选品种要闻（辅助参考：供需/库存/政策事实，不作方向依据）】\n" + "\n".join(v_lines[:6]))
    except Exception:
        pass

    if not parts:
        return "（暂无可用数据，请稍后重新生成）"

    kind = "晨报（日盘前瞻）" if _report_slot().endswith("-am") else "夜报（夜盘前瞻）"
    profile = _profile_context()
    flaw = _flaw_context()
    prompt = (
        (f"交易者画像：\n{profile}\n\n" if profile else "")
        + (f"{flaw}\n\n" if flaw else "")
        + f"你是反幻想交易教练。基于以下数据生成{kind}，Markdown 格式：\n"
        f"## 一、市场情绪概览（3-4 句：各品种散户情绪处于什么阶段，外盘与宏观要闻给的情绪基调——要闻只解释情绪来源与跳空风险，不作方向依据）\n"
        f"## 二、分品种博弈要点（每品种 1-2 句：资金方向+散户陷阱+关键价位）\n"
        f"## 三、实录风控红线（把数据区【实录风控红线】的判定逐条照列——判停品种/减半/失血时段/沙盒记录进度，这是硬规则不是建议，不许改判不许省略）\n"
        f"## 四、今日纪律（3-5 条：结合持仓、诊断问题与行为画像，给出「不做清单」——今天最不该做的是什么。"
        f"只引用行为画像里给出的数字；画像里列为「已核对、不成立」的说法，不要再写成他的纪律问题；"
        f"持仓带计划字段的才点评止损，没有的不等于没设止损）\n"
        f"要求：客观精炼、全文 600 字以内、全部引用具体数值；结尾注明仅供参考。\n\n"
        + "\n\n".join(parts)
    )
    cfg = load_config()
    try:
        return await asyncio.wait_for(
            _call_ai_simple(
                [{"role": "user", "content": prompt}],
                max_tokens=min(4096, max_output_for(cfg["model"] or "")),
            ), 240)
    except Exception:
        # AI 超时/不可用：parts 直出（保底报告——数据比辞藻重要）
        return ("# 晨夜报（AI 摘要超时，原始数据直出）\n\n" + "\n\n".join(parts) + "\n\n仅供参考。")


async def report_push_loop():
    """晨/夜报定时生成并推送飞书（8:50 晨报、20:50 夜报）"""
    await asyncio.sleep(30)
    while True:
        try:
            now = datetime.now()
            slot = _report_slot(now)
            is_am = slot.endswith("-am")
            due = (is_am and now.hour >= 8 and now.minute >= 50) or \
                  (not is_am and now.hour >= 20 and now.minute >= 50) or \
                  (not is_am and now.hour >= 21)
            reports = _load_reports()
            if due and slot not in reports:
                import logging
                logging.getLogger("uvicorn.error").info(f"[report-push] 定时生成 {slot}")
                # 先扫一遍诊断，报告里带上未决问题
                if _load_trades():
                    try:
                        await _diagnosis_scan()
                    except Exception:
                        pass
                text = await _generate_report()
                reports = _load_reports()
                reports[slot] = {"ts": int(datetime.now().timestamp() * 1000), "report": text}
                keep = sorted(reports.keys())[-6:]
                _save_reports({k: reports[k] for k in keep})
                kind = "晨报（日盘前瞻）" if is_am else "夜报（夜盘前瞻）"
                await _feishu_push(f"📋 心理博弈{kind}\n\n{text[:1800]}")
        except Exception as e:
            import logging
            logging.getLogger("uvicorn.error").info(f"[report-push] 异常：{e}")
        await asyncio.sleep(120)


@app.get("/api/report")
async def get_report(force: int = 0):
    slot = _report_slot()
    reports = _load_reports()
    entry = reports.get(slot)
    if entry and not force:
        return {"ok": True, "status": "ready", "slot": slot, "ts": entry["ts"], "report": entry["report"]}
    if _report_state["generating"]:
        return {"ok": True, "status": "generating", "slot": slot}

    _report_state["generating"] = True

    async def _job():
        import logging
        try:
            logging.getLogger("uvicorn.error").info(f"[report] 开始生成 {slot}")
            text = await _generate_report()
            reports = _load_reports()
            reports[slot] = {"ts": int(datetime.now().timestamp() * 1000), "report": text}
            keep = sorted(reports.keys())[-6:]
            _save_reports({k: reports[k] for k in keep})
        except Exception as e:
            logging.getLogger("uvicorn.error").info(f"[report] 生成失败：{e}")
        finally:
            _report_state["generating"] = False

    asyncio.create_task(_job())
    return {"ok": True, "status": "generating", "slot": slot}


# ---------------------------------------------------------------- 定期自检

_health = {"ts": 0, "results": [], "running": False}
_APP_STARTED = datetime.now()


async def _selfcheck_run(ping_ai: bool = False) -> list:
    import time as _time
    results = []

    async def probe_quote():
        q = await fetch_quote("RB0")
        if q.get("error"):
            raise RuntimeError(q["error"])
        return f"RB0 {q.get('last')}"

    async def probe_kline():
        d = await get_daily("RB0", probe=True)
        return f"{len(d)} 根日线"

    async def probe_minute():
        rows = await get_minute("RB0", "1", probe=True)
        return f"{len(rows)} 根分钟线"

    async def probe_intl():
        items = await fetch_intl()
        ok = [i for i in items if i.get("last") is not None]
        return f"{len(ok)}/{len(items)} 品种正常"

    async def probe_psych():
        snap = await psych_snapshot("RB0")
        return f"{snap['regime']['label']}，陷阱指数 {snap['parties']['retail']['trap_risk']}"

    async def probe_monitor():
        lc = _MONITOR.get("last_check")
        if not lc:
            uptime = (datetime.now() - _APP_STARTED).total_seconds()
            if uptime < 90:
                return f"启动初始化中（{int(uptime)}s）"
            raise RuntimeError("盯盘循环尚未运行")
        return f"最近巡检 {lc}"

    async def probe_psych_watch():
        if not _psych_prev:
            uptime = (datetime.now() - _APP_STARTED).total_seconds()
            if uptime < 150:
                return f"启动初始化中（{int(uptime)}s）"
            raise RuntimeError("博弈雷达尚未建档")
        return f"监控 {len(_psych_prev)} 个品种"

    async def probe_feishu():
        fs = load_config().get("feishu") or {}
        if not fs.get("app_id"):
            return "未配置（跳过）"
        await _feishu_get_token(force=True)
        return "token 正常"

    async def probe_ai():
        cfg = load_config()
        p = cfg["provider"]
        if not cfg["api_keys"].get(p):
            raise RuntimeError("未配置 Key")
        if not ping_ai:
            return f"已配置 {PROVIDERS[p]['label']}（未实测调用）"
        out = await _call_ai_simple([{"role": "user", "content": "只回复两个字：正常"}], max_tokens=2048)
        if not out:
            raise RuntimeError("空输出")
        return f"{PROVIDERS[p]['label']} 调用正常"

    async def probe_disk():
        for f in ("config.json", "notes.json", "trades.json"):
            fp = BASE_DIR / f
            if fp.exists():
                json.loads(fp.read_text(encoding="utf-8"))
        return "数据文件完整"

    async def probe_ths():
        last = THS_SYNC.get("last") or {}
        if not last:
            return "未读取（盯屏未开启）"
        if last.get("ok"):
            return f"上次读取成功（{len(THS_SYNC.get('quotes') or [])} 条报价）"
        return f"读取失败：{str(last.get('err'))[:40]}"

    checks = [
        ("国内实时行情", probe_quote), ("国内日K", probe_kline),
        ("国内分钟线", probe_minute), ("国际行情", probe_intl),
        ("心理博弈引擎", probe_psych), ("盯盘循环", probe_monitor),
        ("博弈雷达", probe_psych_watch), ("飞书", probe_feishu),
        ("AI 服务", probe_ai), ("本地数据", probe_disk),
        ("期货通盯屏", probe_ths),
    ]

    async def guarded(name, fn):
        t0 = _time.time()
        try:
            detail = await asyncio.wait_for(fn(), timeout=20)
            results.append({"name": name, "ok": True, "detail": str(detail)[:100],
                            "ms": int((_time.time() - t0) * 1000)})
        except Exception as e:
            results.append({"name": name, "ok": False,
                            "detail": f"{type(e).__name__}: {str(e)[:90]}",
                            "ms": int((_time.time() - t0) * 1000)})

    _health["running"] = True
    t0 = _time.time()
    try:
        await asyncio.gather(*(guarded(n, f) for n, f in checks))
    finally:
        _health["running"] = False
        _health["results"] = results
        _health["ts"] = int(datetime.now().timestamp() * 1000)
        import logging
        bad = [r["name"] for r in results if not r["ok"]]
        logging.getLogger("uvicorn.error").info(
            f"[selfcheck] 完成（{int((_time.time() - t0) * 1000)}ms）"
            + (f" 异常：{','.join(bad)}" if bad else " 全部通过"))


async def selfcheck_loop():
    await asyncio.sleep(60)
    while True:
        try:
            await _selfcheck_run(ping_ai=False)
        except Exception:
            pass
        await asyncio.sleep(600)


@app.get("/api/health")
async def health_get():
    age = int(datetime.now().timestamp() * 1000) - _health["ts"] if _health["ts"] else None
    stale = age is None or age > 30 * 60 * 1000
    if stale and not _health["running"]:
        asyncio.create_task(_selfcheck_run(ping_ai=False))
    return {"ok": True, "running": _health["running"], "ts": _health["ts"],
            "age_ms": age, "results": _health["results"]}


@app.post("/api/health/run")
async def health_run(ping_ai: bool = False):
    if _health["running"]:
        return {"ok": True, "running": True}
    asyncio.create_task(_selfcheck_run(ping_ai=ping_ai))
    return {"ok": True, "running": True}


# ---------------------------------------------------------------- 静态页面

app.mount("/static", StaticFiles(directory=BASE_DIR / "static"), name="static")


@app.get("/")
async def index():
    return FileResponse(
        BASE_DIR / "static" / "index.html",
        headers={"Cache-Control": "no-cache, must-revalidate"},
    )


if __name__ == "__main__":
    import uvicorn
    # 远程访问开启时绑 0.0.0.0（手机同 WiFi 可达），否则仅本机
    _ra = load_config().get("remote_access") or {}
    _host = "0.0.0.0" if _ra.get("enabled") else "127.0.0.1"
    uvicorn.run(app, host=_host, port=8300)
