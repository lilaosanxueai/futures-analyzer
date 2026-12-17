"""JS 引擎对拍（第二步，Python）：在 test_parity.js 抓到的同一份行情输入上跑 psychology.analyze 和
app._signal_from_snapshot，与 JS 结果逐字段比较（数字按 1e-9 相对误差，文字必须完全一致）。

用法（项目根目录）：
    .venv\\Scripts\\python.exe android\\test_parity.py [品种代码…]     会先自动跑一遍 test_parity.js
改了 psychology.py / app._signal_from_snapshot / engine.js 之后都跑一次。
品种代码经白名单正则校验后写进 build/parity/syms.json 交给 Node 读取——子进程命令行是固定的，不带任何外部参数。
"""
from __future__ import annotations

import io
import json
import re
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
OUT = HERE / "build" / "parity"
MAX_REPORT = 12
SYMBOL_RE = re.compile(r"^[A-Z]{1,2}\d{0,4}$")


def _diff(a, b, path: str, out: list, limit: int):
    """a=Python, b=JS"""
    if len(out) >= limit:
        return
    if isinstance(a, bool) or isinstance(b, bool):
        if a is not b:
            out.append(f"{path}: bool {a!r} ≠ {b!r}")
    elif isinstance(a, (int, float)) and isinstance(b, (int, float)):
        if abs(a - b) > 1e-9 * max(1.0, abs(a), abs(b)):
            out.append(f"{path}: {a!r} ≠ {b!r}")
    elif isinstance(a, dict) and isinstance(b, dict):
        for k in sorted(set(a) | set(b)):
            if k not in a:
                out.append(f"{path}.{k}: JS 多出 {b[k]!r}")
            elif k not in b:
                out.append(f"{path}.{k}: JS 缺失（Python={a[k]!r}）")
            else:
                _diff(a[k], b[k], f"{path}.{k}", out, limit)
    elif isinstance(a, list) and isinstance(b, list):
        if len(a) != len(b):
            out.append(f"{path}: 长度 {len(a)} ≠ {len(b)}")
        for i, (x, y) in enumerate(zip(a, b)):
            _diff(x, y, f"{path}[{i}]", out, limit)
    elif a != b:
        out.append(f"{path}: {a!r} ≠ {b!r}")


def main() -> int:
    if hasattr(sys.stdout, "buffer"):
        sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8", errors="replace")
    syms = [s.strip().upper() for s in sys.argv[1:]]
    bad_syms = [s for s in syms if not SYMBOL_RE.match(s)]
    if bad_syms:
        print(f"品种代码不合法：{bad_syms}")
        return 2
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / "syms.json").write_text(json.dumps(syms), encoding="utf-8")

    # 固定命令行：node <脚本路径>，品种列表经文件传递
    r = subprocess.run(["node", str(HERE / "test_parity.js")], cwd=str(ROOT), capture_output=True, shell=False)
    sys.stdout.write(r.stdout.decode("utf-8", errors="replace"))
    if r.returncode != 0:
        sys.stdout.write(r.stderr.decode("utf-8", errors="replace"))
        return r.returncode

    sys.path.insert(0, str(ROOT))
    import app
    import psychology as psy

    inputs = json.loads((OUT / "inputs.json").read_text(encoding="utf-8"))
    js = json.loads((OUT / "js.json").read_text(encoding="utf-8"))
    rp = app._risk_profile()["symbols"]

    bad = 0
    for sym, inp in inputs.items():
        if "error" in inp:
            print(f"  {sym}: 输入不全（{inp['error']}），跳过")
            continue
        snap = psy.analyze(sym, inp["name"], inp["quote"], inp["daily"], inp["minute"], own_daily=inp.get("own"), tot=inp.get("tot"),
                           minute2=inp.get("minute2"))
        snap["intl_anchor"] = inp["intl"]
        snap["contract"] = inp.get("contract")
        sig = app._signal_from_snapshot(sym, snap, rp)
        diffs: list = []
        _diff(snap, js[sym]["snap"], "snap", diffs, MAX_REPORT)
        _diff(sig, js[sym]["signal"], "signal", diffs, MAX_REPORT)
        if diffs:
            bad += 1
            print(f"✗ {sym} {inp['name']}：{len(diffs)}{'+' if len(diffs) >= MAX_REPORT else ''} 处不一致")
            for d in diffs:
                print("    " + d)
        else:
            print(f"✓ {sym} {inp['name']}：快照 {len(json.dumps(snap, ensure_ascii=False))} 字 + 信号，逐字段一致（{sig['direction']} {sig['confidence']}）")
    print(("全部一致" if not bad else f"{bad} 个品种不一致") + f"（{len(js)} 个品种）")
    return 1 if bad else 0


if __name__ == "__main__":
    raise SystemExit(main())
