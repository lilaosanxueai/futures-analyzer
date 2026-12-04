"""安装包自检：assets 里的每个文件和工作区逐字节比对；再扫一遍密钥特征。用法：python check_apk.py <apk>"""
import io
import re
import sys
import zipfile
from pathlib import Path

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8", errors="replace")
APK = Path(sys.argv[1])
ASSETS = Path(__file__).resolve().parent / "app" / "src" / "main" / "assets"
PATTERNS = {
    "openai-style key": re.compile(r"sk-[A-Za-z0-9]{20,}"),
    "bearer token": re.compile(r"Bearer\s+[A-Za-z0-9._\-]{20,}"),
    "private key": re.compile(r"PRIVATE KEY"),
    "test key": re.compile(r"sk-test"),
    "feishu webhook": re.compile(r"open\.feishu\.cn/open-apis/bot/v2/hook/[a-z0-9\-]{20,}"),
}

z = zipfile.ZipFile(APK)
names = z.namelist()
in_apk = {n[len("assets/"):]: n for n in names if n.startswith("assets/") and not n.endswith("/")}
on_disk = sorted(p.name for p in ASSETS.iterdir() if p.is_file())
print("apk assets   :", sorted(in_apk))
missing = [f for f in on_disk if f not in in_apk]
extra = [f for f in in_apk if f not in on_disk]
bad = []
for f in on_disk:
    if f in in_apk and z.read(in_apk[f]) != (ASSETS / f).read_bytes():
        bad.append(f)
print("missing in apk:", missing)
print("extra in apk  :", extra)
print("differ        :", bad)

hits = {}
for n in names:
    data = z.read(n)
    for label, pat in PATTERNS.items():
        for m in pat.finditer(data.decode("utf-8", "ignore")):
            hits.setdefault(label, []).append(n)
print("secret hits   :", {k: sorted(set(v)) for k, v in hits.items()} or 0)
ok = not missing and not extra and not bad and not hits
print("RESULT        :", "PASS" if ok else "FAIL")
sys.exit(0 if ok else 1)
