"""把电脑版的常量和「红线」结论导出成手机独立版（android/）的资源文件。

在电脑上、项目根目录运行：
    .venv\\Scripts\\python.exe android\\export_assets.py

产出两份（都在 android/app/src/main/assets/）：
  data.json      剧本 / 人性定律 / 品种档案 / 人设提示词等**代码常量**——进 git。
  redline.json   本机交易历史的**统计结论**：品种判停、失血时段、行为画像、规则挖掘、教练画像。
                 属于个人数据，不进 git（.gitignore），只打进自己手机用的安装包；只有聚合结果，没有逐笔明细。

改了 psychology.py 的剧本、app.py 的品种档案或人设之后，重新运行一次即可同步。
"""
from __future__ import annotations

import io
import json
import sys
from datetime import datetime
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
ASSETS = HERE / "app" / "src" / "main" / "assets"


def _dump(path: Path, obj) -> int:
    path.write_bytes(json.dumps(obj, ensure_ascii=False, indent=1).encode("utf-8"))
    return path.stat().st_size


def main() -> int:
    sys.path.insert(0, str(ROOT))
    if hasattr(sys.stdout, "buffer"):
        sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8", errors="replace")
    import app
    import psychology as psy

    today = datetime.now().strftime("%Y-%m-%d")
    data = {
        "version": 1,
        "exported_at": today,
        "playbooks": psy.PLAYBOOKS,
        "force_motives": psy.FORCE_MOTIVES,
        "human_nature": psy.HUMAN_NATURE,
        "nature_tags": psy.NATURE_TAGS,
        "trap_names": psy.TRAP_NAMES,
        "variety_profile": app.VARIETY_PROFILE,
        "prefix_cn": app._PREFIX_CN,
        "core_varieties": app.CORE_VARIETIES,
        # 手机版「搜品种」用的目录：主连代码 + 中文名 + 拼音首字母 / 全拼（与电脑版 main_list 的搜索口径一致）。
        # 不含金融期货：新浪的金融期货行情是另一种字段排布，手机版和电脑版的解析都只认商品期货那一种，
        # 列进去只会得到「没有实时行情」（电脑版目录里还留着中证1000，只是为了给同花顺导入的代码认名字）
        "directory": [
            {"sym": f"{p}0", "name": name, "py": app._py_initials(name), "pyf": app._py_full(name)}
            for p, name in sorted(app._PREFIX_CN.items(), key=lambda kv: (app._py_full(kv[1]), kv[0]))
            if p not in app._CFFEX_PREFIX
        ],
        "domestic_to_intl": app.DOMESTIC_TO_INTL,
        "intl_defs": app._INTL_DEFS,
        "night_close": app._NIGHT_CLOSE,
        # 整张表都导出（原来只导核心 16 个，别的品种在手机上算不了金额）：2026-12-06 按合约页逐个核过 71 个品种
        "multiplier": app.CONTRACT_MULTIPLIER,
        "signal_weights": app._SIGNAL_WEIGHTS,
        "intl_map": {k: list(v) for k, v in app._INTL_MAP.items()},
        "system_prompt": app.SYSTEM_PROMPT,
    }

    rp = app._risk_profile()
    watch = sorted(s for s in (app._MONITOR.get("watch") or []) if s)
    cfg = app.load_config()
    disc = cfg.get("discipline") or {}
    if not watch:
        watch = sorted(cfg.get("ths_symbol_map") or {})
    redline = {
        "exported_at": datetime.now().strftime("%Y-%m-%d %H:%M"),
        "based_on": rp.get("based_on"),
        "symbols": rp.get("symbols"),
        "bad_hours": rp.get("bad_hours"),
        "hour_stats": rp.get("hour_stats"),
        "rules": rp.get("rules"),
        "flaws": app._flaw_profile(),
        "not_supported": app._flaw_not_supported(),
        "mine_rules": app._mine_rules(),
        "profile_context": app._profile_context(),
        "flaw_context": app._flaw_context(),
        "signal_record": app._sig_record(),
        "watch": watch,
        "consts": {"hold_cut_min": app.HOLD_CUT_MIN, "stack_limit": app.STACK_LIMIT},
        # 手机版自检要用的两条纪律（电脑版实际在用的只有这两个；不含账户、密钥等任何敏感项）
        "discipline": {k: disc.get(k) for k in ("daily_max_trades", "cooling_min")},
    }

    ASSETS.mkdir(parents=True, exist_ok=True)
    n1 = _dump(ASSETS / "data.json", data)
    n2 = _dump(ASSETS / "redline.json", redline)
    # 输出只用 ASCII：build.bat 在 cmd（GBK 控制台）里调用它，中文会显示成乱码
    print(f"data.json      {n1:>8,} bytes  (code constants)")
    print(f"redline.json   {n2:>8,} bytes  (stats of {redline['based_on']} trades, not committed)")
    print(f"watch: {watch}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
