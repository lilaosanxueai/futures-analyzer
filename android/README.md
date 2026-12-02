# 散户之盾 · 安卓独立版

不依赖电脑的手机 App：一个原生外壳（Java WebView）包着手机版页面，行情直接取新浪公开接口，AI 教练用你自己填的
DeepSeek Key。电脑关机、不在同一个 WiFi 都能用。分析引擎与电脑版 `psychology.py` 是同一套逻辑的 JS 移植（对拍过）。

## 能做 / 不能做

| 能做 | 不能做（这些都在电脑版） |
|---|---|
| 自选行情、资金方向、60 日位置、阶段剧本、四方立场、陷阱警告 | 读同花顺持仓 / 成交回报、实时盯防拦截 |
| **开仓前自检**：填方向、手里已有几笔同向仓、止损价 → 用你自己的成交数字给红/黄/绿灯，并记录在本机 | 冷静期、当日盈亏停手线（都要读真实持仓） |
| **手里的单（手动登记）**：开仓时点一下登记，之后拿过 30 分钟、同向叠到 3 笔、今天开到上限都会在顶部提醒；平仓时填价格，算出点数和金额 | 读真实持仓（登记的全靠你自己动手，不登记就不知道） |
| 方向研判（多 / 空 / 观望 + 证据 + 短中长） | 席位、库存 / 基差两票（手机版没有这两项数据源） |
| 红线：品种判停、21 点（整点提醒 + 开盘前 15 分钟预警）、叠加仓位、持时、行为画像（从电脑版导出） | 记账、模拟盘、晨夜报 |
| AI 教练对话（带上某个品种的快照） | 图片解读 |

自检的每一条判定后面都有数字（「33 笔合计 −7,480 元」这类），数据里没有的品种不下结论；止损会按合约乘数折成「每手最多亏多少元」。
它是提醒不是拦截——手机挡不住下单，但红灯之后硬开了，记录里会留下一笔。

## 手里的单（手动版的盾）

电脑版的盾读得到期货通的真实持仓，手机读不到，所以这里要你动一下手：在品种页自检卡填好方向、止损、手数，点「登记这笔开仓」。之后：

- **拿过 30 分钟**（`hold_cut_min`）：顶部和行情页的持仓行变红提醒——你拿过 30 分钟的单子合计亏得最多。
- **同向叠到 3 笔**（`stack_limit`）：顶部提醒；快叠满时，登记按钮下面会直接摆出你「越叠越亏」的分组数字。
- **今天开到 3 笔**（你电脑版里设的日内上限）：顶部提醒，自检里是红灯。
- 平仓时在行情页点「已平」填价格：算出点数、金额（点数 × 乘数 × 手数）和拿了几分钟；亏损平仓后的 30 分钟（冷静期）里再自检，会亮黄灯。
- 交易日口径与电脑版一致（北京时间 20:00 起算次日）。

记录只存在这台手机上（`localStorage`），删掉应用就没了；它不是账本，只是提醒的依据。

## 目录

```
android/
  app/src/main/
    AndroidManifest.xml            包名 com.shzd.app，minSdk 24，targetSdk 34，联网 + 振动两个权限
    java/com/shzd/app/MainActivity.java   外壳：把 https://app.shzd.local/ 映射到 assets/，/proxy 白名单转发
    res/                           图标、主题、应用名
    assets/                        网页层（就是手机上看到的全部界面）
      index.html style.css         骨架与样式
      boot-check.js                最先执行的环境自检（纯 ES5）：内核太旧时给人话提示，不白屏
      engine.js                    四方博弈引擎（psychology.py 的移植）+ 方向研判
      sources.js                   新浪行情解析、交易时段
      guard.js                     开仓前自检 + 手里的单的判定（纯函数）
      views.js app.js              页面模板 / 数据层与交互
      data.json                    剧本、品种档案、人设提示词等代码常量（export_assets.py 生成，进 git）
      redline.json                 你自己成交的统计结论 + 纪律设置（export_assets.py 生成，不进 git）
  export_assets.py                 从电脑版导出 data.json / redline.json（build.bat 会自动先跑它）
  test_parity.py / .js             JS 引擎与 Python 引擎对拍
  test_guard.js                    开仓前自检的逻辑测试（不需要网络）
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
.venv\Scripts\python.exe android\test_parity.py       :: 改过引擎时跑：16 个品种逐字段对拍，全部一致才继续
node android\test_guard.js                            :: 改过自检逻辑时跑
android\build.bat                                     :: 自动先导出常量和红线，再产出 android\dist\szd.apk
```

版本号在 `app/src/main/AndroidManifest.xml` 里改（`versionCode` 加 1）——清单里写着的版本号优先，构建脚本里不重复设。

## 安装到手机

把 `android\dist\szd.apk` 传到手机（微信文件传输助手、数据线、网盘都行），点开安装，允许「安装未知来源应用」。
打开后：右上角 ⚙ 勾选自选品种、填 DeepSeek Key（保存时会实测一次连接）。没有 Key 也能用行情、信号、红线。

## 手机上的操作

- **下拉刷新**：行情、信号、红线页停在顶部时往下拉，松手即刷新行情并重算。
- **品种页顶部的切换条**：点一下切到下一个自选品种，不用退回去再点卡片。
- **自检红灯时手机会震两下**（登记、结算时轻震一下）。
- 字体大小跟着系统走（85%~120%），系统里调大了字这里也会大一点。
- 行情每 8 秒更新时只改数字，列表不会闪、不会打断你正在滑动的位置。
- 自选里填了不存在的代码，那张卡会写「没有行情，代码可能不对」，其余品种照常。

想用数据线装：手机打开 USB 调试，连电脑后执行
`%USERPROFILE%\android-sdk\platform-tools\adb.exe install -r android\dist\szd.apk`。

## 签名密钥

`android\keystore\szd.jks` 第一次构建时生成，之后覆盖安装新版本必须用同一把钥匙——**丢了就只能卸载重装**
（应用里的自选、Key、对话会清掉）。请把它备份一份。不要提交到仓库。

## 更新红线 / 引擎

红线是你成交历史的统计结论的快照（页面上写着导出时间）。在电脑上有了新成交之后：`android\build.bat`（会自动重新导出）→ 覆盖安装。
改了 `psychology.py`、`app._signal_from_snapshot`、品种档案或人设提示词，也照这个顺序走，并顺手跑一遍 `test_parity.py`。

## 省电与流量

- 自选里有品种在交易时 8 秒刷一次行情；都休市后 60 秒一次。切到后台完全停。
- 盘面在动时快照 60 秒重算；收盘后半小时一次。日线首次每个品种约 120 KB（接口只提供全量历史，压缩后的大小），之后缓存在本机。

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

## 改刷新逻辑时的两条规矩

1. **失败后的自动重试必须带退避**。曾经 `ensureStale` 对算不出来的品种没有退避：自选里有一个坏代码，就会「失败 → 重绘 → 判它过期 → 再试」无限循环，页面直接卡死。
   现在 `st.snapFail[sym]` 记下失败时刻，交易中 1 分钟、收盘后 5 分钟内不再试。**改完刷新相关的代码，往自选里加一个 `ZZ0` 回归一下**：
   在浏览器控制台跑 `let n=0; setInterval(()=>n++,100)`，等几秒看 `n` 是否接近秒数的 10 倍。
2. **行情卡不整块重建**。刷新时 `app.js` 的 `patchCard` 只改卡片上带 `data-f` 的那几个文字节点（价格、涨跌幅、资金状态、分位）。
   给卡片加新字段时，要同时改 `views.marketFields`、`quoteCard` 里的 `data-f` 钩子和 `patchCard`，否则原地更新会漏掉它。
