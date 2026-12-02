# 散户之盾 · 安卓独立版

不依赖电脑的手机 App：一个原生外壳（Java WebView）包着手机版页面，行情直接取新浪公开接口，AI 教练用你自己填的
DeepSeek Key。电脑关机、不在同一个 WiFi 都能用。分析引擎与电脑版 `psychology.py` 是同一套逻辑的 JS 移植（对拍过）。

## 能做 / 不能做

| 能做 | 不能做（这些都在电脑版） |
|---|---|
| 自选行情、资金方向、60 日位置、阶段剧本、四方立场、陷阱警告 | 读同花顺持仓 / 成交回报、实时盯防拦截 |
| 方向研判（多 / 空 / 观望 + 证据 + 短中长） | 席位、库存 / 基差两票（手机版没有这两项数据源） |
| 红线：品种判停、21 点、叠加仓位、持时、行为画像（从电脑版导出） | 记账、模拟盘、晨夜报 |
| AI 教练对话（带上某个品种的快照） | 图片解读 |

## 目录

```
android/
  app/src/main/
    AndroidManifest.xml            包名 com.shzd.app，minSdk 24，targetSdk 34，只有联网权限
    java/com/shzd/app/MainActivity.java   外壳：把 https://app.shzd.local/ 映射到 assets/，/proxy 白名单转发
    res/                           图标、主题、应用名
    assets/                        网页层（就是手机上看到的全部界面）
      index.html style.css         骨架与样式
      engine.js                    四方博弈引擎（psychology.py 的移植）+ 方向研判
      sources.js                   新浪行情解析、交易时段
      views.js app.js              页面模板 / 数据层与交互
      data.json                    剧本、品种档案、人设提示词等代码常量（export_assets.py 生成，进 git）
      redline.json                 你自己成交的统计结论（export_assets.py 生成，不进 git）
  export_assets.py                 从电脑版导出 data.json / redline.json
  test_parity.py / .js             JS 引擎与 Python 引擎对拍
  devserver.py                     电脑上调试网页层用的小服务器（模拟外壳的 /proxy）
  make_icons.py                    生成启动图标
  build.bat                        不用 Gradle 打包签名
  dist/szd.apk                     产物（不进 git）
  keystore/szd.jks                 签名密钥（不进 git，务必备份）
```

## 构建（Windows）

前置：JDK 17 在 PATH 里；Android SDK 两件套——`build-tools\34.0.0`、`platforms\android-34`，
放在 `%ANDROID_SDK%`（没设就是 `%USERPROFILE%\android-sdk`）。不需要 Android Studio / Gradle。

```bat
.venv\Scripts\python.exe android\export_assets.py     :: 同步常量和红线（改了 psychology.py 或有新成交之后）
.venv\Scripts\python.exe android\test_parity.py       :: 改过引擎时跑：16 个品种逐字段对拍，全部一致才继续
android\build.bat                                     :: 产出 android\dist\szd.apk
```

## 安装到手机

把 `android\dist\szd.apk` 传到手机（微信文件传输助手、数据线、网盘都行），点开安装，允许「安装未知来源应用」。
打开后：右上角 ⚙ 勾选自选品种、填 DeepSeek Key（保存时会实测一次连接）。没有 Key 也能用行情、信号、红线。

想用数据线装：手机打开 USB 调试，连电脑后执行
`%USERPROFILE%\android-sdk\platform-tools\adb.exe install -r android\dist\szd.apk`。

## 签名密钥

`android\keystore\szd.jks` 第一次构建时生成，之后覆盖安装新版本必须用同一把钥匙——**丢了就只能卸载重装**
（应用里的自选、Key、对话会清掉）。请把它备份一份。不要提交到仓库。

## 更新红线 / 引擎

红线是你成交历史的统计结论的快照（页面上写着导出时间）。在电脑上有了新成交之后：
重新运行 `export_assets.py` → `build.bat` → 覆盖安装。改了 `psychology.py`、`app._signal_from_snapshot`、
品种档案或人设提示词，也照这个顺序走，并顺手跑一遍 `test_parity.py`。

## 在电脑上调试网页层

```bat
.venv\Scripts\python.exe android\devserver.py      :: http://127.0.0.1:8391/
```

开发者工具切到手机尺寸即可，行为与真机一致（同一个 `/proxy` 白名单；`/devkey` 直接借用电脑版配置的 DeepSeek Key，
省得手敲——这段只在 devserver.py 里，安装包里没有）。Ctrl+C 停止，没有开机自启。

## 安全边界

- 网页层只从自己的假域名加载，CSP 禁止任何外部脚本；`/proxy` 只放行 `hq.sinajs.cn`、`stock2.finance.sina.com.cn`、
  `api.deepseek.com` 三个域名（https、默认端口），POST 只允许 DeepSeek 的 `/chat/completions`。
- DeepSeek Key 只存在应用自己的 localStorage（`allowBackup=false`，不进云备份），不进安装包。
- `redline.json` 是个人成交统计，不进 git。
