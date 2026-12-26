# AGENT.md — 卡毛雷达（银行卡羊毛与持卡优惠看板）

本文件面向后续接手维护的 AI Agent 与人类开发者，提供项目架构、数据源规则、数据协议、前端约定及自动化运维指引。

---

## 1. 项目定位与零成本架构

- **产品目标**：移动端优先（Mobile-First）的个人银行卡羊毛聚合与持卡匹配看板。用户勾选自己持有的银行与卡种（储蓄卡 / 信用卡）后，页面自动过滤并优先展示对应银行的最新实时线报与周期必薅活动，同时提供「已薅回血账本」与「每周薅毛日历」。
- **零成本静态架构**：
  - **后端采集**：GitHub Actions 每隔 2 天定时运行 `scripts/fetch_deals.py`，多源抓取最新银行卡羊毛，清洗防和谐谐音词、按银行/卡种/类别打标并去重，写入静态文件 `data/deals.json` 并自动 commit + push。
  - **前端展示**：纯原生 HTML5 + CSS3 + ES6 JavaScript（零框架、零构建工具、零外部 CDN 依赖），直接部署于 GitHub Pages。
  - **可选消息推送**：支持在 GitHub Repository Secrets 中配置 Bark / PushPlus / Server酱，每次定时更新完自动给手机推送精选新羊毛摘要。

---

## 2. 目录结构

```text
.
├── agent.md                           # 本文件：项目规范与开发指引
├── index.html                         # 移动端优先单页应用骨架（3 Tab：羊毛雷达 / 我的卡包 / 账本与日历）
├── css/
│   └── style.css                      # 亮色/暗黑双主题 CSS 变量系统、银行品牌色徽标与移动端卡片样式
├── js/
│   └── app.js                         # 数据加载、持卡过滤、分类筛选、已薅账本、云端触发更新与离线兜底
├── scripts/
│   ├── fetch_deals.py                 # 多源银行卡羊毛抓取、谐音词还原、银行/卡种分类、去重与可选推送脚本
│   └── requirements.txt               # Python 依赖（requests, beautifulsoup4）
├── data/
│   └── deals.json                     # 最新一期聚合数据（银行目录、实时线报、官方大促、周期必薅日历）
└── .github/
    └── workflows/
        └── update_deals.yml           # 每 2 天自动更新工作流（cron: '30 0 */2 * *' + workflow_dispatch）
```

---

## 3. 核心数据协议（`data/deals.json`）

顶层字段约定：
- `updated_at` (`string`): 北京时间更新时间戳，格式 `YYYY-MM-DD HH:MM`。
- `update_date` (`string`): 北京时间日期，格式 `YYYY-MM-DD`。
- `next_update_hint` (`string`): 自动更新周期说明（默认「每 2 天 08:30 自动巡检」）。
- `status` (`"success" | "partial"`): 抓取状态；单源失败时保留旧版有效线报并记录 `warnings`，严禁写空文件破坏前端。
- `sources` (`object`): 各数据源抓取状态与条数统计。
- `regions` (`array`): 全国 31 省/直辖市目录（含热门城市关键词），供前端地区设置弹窗与自动地域过滤使用。
- `banks` (`array`): 支持的 18 个发卡机构/支付渠道目录（国有六大行、主流股份行、地方城商行、云闪付、数字人民币），包含 `id`、`name`、`short_name`、`group`、`color`、`app_name`、`supports_debit`、`supports_credit`。
- `live_deals` (`array`): 实时抓回的银行卡羊毛线报与近期官方大促，单条结构：
  - `id`: 去重哈希 ID
  - `title`: 清洗防和谐词后的可读标题
  - `summary`: 参与路径/关键规则简述
  - `banks`: 命中的银行 ID 列表（如 `["abc"]`、`["cmb", "unionpay"]`）
  - `card_type`: `"credit" | "debit" | "both"`
  - `category`: `"lijian" | "dining" | "repay" | "travel" | "points"`
  - `region`: 地域 ID（`"national"` 表示全国通用，或省级 ID 如 `"guangdong"`、`"zhejiang"`）
  - `region_label`: 展示用地域标签（如 `"全国通用"`、`"广东·深圳"`、`"山东"`）
  - `value_hint`: 醒目价值标签（如 `"约 ¥15.8"`、`"1元购"`、`"满减优惠"`）
  - `estimated_yuan`: 估算省钱金额（数值，用于回血打卡默认填充）
  - `source`: 来源渠道名（如 `"实时线报"`、`"官方/资讯"`）
  - `url`: 原始线报或活动详情链接
  - `published_at`: 发布时间字符串（如 `"12-26 09:35"` 或 `"2026-12-25"`）
  - `is_new`: 是否为近 48 小时内新线报
- `recurring_deals` (`array`): 精选各大行固定周期必薅活动（每日 / 每周特定星期 / 每月重置），含 `schedule_type`（`"weekly" | "monthly" | "daily"`）、`weekdays`（如 `[5]` 表示每周五，前端按当前北京星期自动置顶高亮「今日专属」）。

---

## 4. 爬虫与数据清洗规范（`scripts/fetch_deals.py`）

1. **禁止绕过反爬/验证码**：绝不尝试破解 JS 挑战或 CAPTCHA（例如带 `probe.js` 校验的站点应跳过），仅抓取开放、允许直接访问的公开线报页与标准 RSS 源。
2. **多源容错策略**：
   - **源 A（一手羊毛线报）**：`0818tuan.com`（及备用镜像 `xianbaobaba.com`），抓取近 12~15 页最新线报，通过严格的银行关键词 + 活动特征过滤，剔除普通电商商品推广。
   - **源 B（官方与媒体银行大促）**：Google News 中文 RSS（`news.google.com/rss/search`），按主要银行分组检索近 14~21 天真实消费券/立减金/满减活动，严格排除「回收、套路、采购、招标、财报、招聘、获评、处罚」等噪音。
   - **源 C（周期必薅日历）**：内置高价值常驻银行固定活动库（周三5折、最红星期五、建行惠省钱、中信9分享兑、云闪付62VIP等），与实时线报形成互补。
3. **羊毛圈谐音词自动还原**：在解析实时线报标题时，统一把常见防和谐写法（如 `亓→元`、`奍→券`、`荭苞→红包`、`V.x/vx→微信`、`zfb→支付宝`、`狺佣咔→信用卡`、`储蓄咔→储蓄卡`、`亰東→京东`、`还歀→还款`、`佰條→白条`）清洗为易读中文。
4. **原子写入与缓存兜底**：新数据写 `.tmp` 后 `os.replace` 替换 `data/deals.json`；若某次运行实时源全部超时，则沿用旧版 `live_deals` 并将 `status` 标为 `partial`。

---

## 5. 前端开发与状态管理规范（`index.html`, `css/style.css`, `js/app.js`）

- **视觉设计体系（2.0 质感卡包风）**：
  - 亮色模式采用暖象牙白画布 + 墨黑激活态 + 黑金雷达总览卡；暗黑模式采用曜石黑金属质感 + 香槟金高亮，全局无粗糙 Emoji 控件，统一使用内联 SVG。
  - Tab 1 合并了状态与卡包摘要为一体式黑金「雷达总览卡」，新增横向「精选必看」高价值卡片滑轨、结账前秒查搜索与排序条（支持热门词快选、按预估金额/最新排序）、轻量化毛玻璃吸顶筛选条（含「待薅」收藏视图与忽略恢复），以及带银行品牌色左竖条与淡色晕染的票券式羊毛卡片（内置待薅收藏、`.ics` 原生日历提醒导出、一键复制分享文案、忽略隐藏）。
  - Tab 2 顶部内置 Apple Wallet 风格横向滑动「虚拟金属银行卡包」，点击任意实体卡可直接跳转筛选该行专属羊毛；同时支持配置备份与换机恢复（`CARDWOOL1:` 备份码与 JSON 文件）。
  - Tab 3 内置黑金回血主卡、奶茶自由进度条、「本月必领固定大毛」月度自动重置清单、8 格周历、「各银行回血排行」柱状条与带银行色标头像的打卡明细，底部采用悬浮毛玻璃胶囊导航坞（Floating Dock）。
- **零构建原则**：保持原生 HTML/CSS/ES6，不引入 npm/webpack/外部 CDN，保证 GitHub Pages 直接推送即可生效且国内手机打开秒开。
- **`localStorage` 键名**：
  - `cardwool_theme_v1`: 亮色/暗黑主题偏好（`"light" | "dark"`）
  - `cardwool_wallet_v1`: 用户持卡配置，格式 `{ [bankId]: { debit: boolean, credit: boolean } }`
  - `cardwool_region_v1`: 用户常驻地区设置（`"all"` 不限地区，或省级 ID 如 `"guangdong"`，设置后自动展示「全国通用 + 本地专属」并屏蔽其他省市羊毛）
  - `cardwool_claimed_v1`: 已薅打卡账本，格式 `{ [claimKey]: { id, title, banks, amount, claimed_at, month } }`（月度固定活动按 `id@YYYY-MM` 存储，每月 1 日自动重置清单同时保留历史回血总额）
  - `cardwool_saved_v1`: 「稍后薅」收藏的羊毛 ID 数组
  - `cardwool_hidden_v1`: 用户忽略/屏蔽的单条实时线报 ID 数组
  - `cardwool_gh_pat_v1`: 可选本机 GitHub Fine-Grained Token（仅用于网页内一键触发 `workflow_dispatch`，绝不上传第三方）
- **本地双击预览兼容**：`js/app.js` 优先 `fetch('./data/deals.json')`（以及点击刷新时直连 `raw.githubusercontent.com` 绕过 Pages CDN 缓存）；若在 `file://` 协议下遭遇浏览器 CORS 拦截，自动回退到脚本尾部内嵌的 `FILE_PREVIEW_FALLBACK` 预览快照。
- **每次修改 `data/deals.json` 结构时**：需同步检查 `js/app.js` 的渲染逻辑与 `FILE_PREVIEW_FALLBACK` 兜底数据。

---

## 6. 定时更新与手机消息推送（可选）

- **自动更新**：`.github/workflows/update_deals.yml` 默认每 2 天北京时间 `08:30` 运行一次（`cron: '30 0 */2 * *'`），也可随时在 GitHub Actions 页面或网页内点「云端立即抓取」手动触发。
- **开启手机主动推送（零成本，可选）**：
  1. 在仓库 `Settings -> Secrets and variables -> Actions -> Secrets` 中按需添加任意一项：
     - `BARK_URL`：iOS Bark 推送地址前缀（如 `https://api.day.app/你的Key`）
     - `PUSHPLUS_TOKEN`：微信 PushPlus Token
     - `SERVERCHAN_KEY`：微信 Server酱 SendKey
  2. 可选在 `Variables` 中添加 `MY_BANKS`（逗号分隔银行 ID，如 `cmb,ccb,icbc,abc,unionpay`）与 `MY_REGION`（省级 ID，如 `guangdong`），推送时将优先汇总你持卡且本地/全国可用的新羊毛。

---

## 7. 本地开发与验证命令

```powershell
# 1. 运行爬虫抓取最新真实羊毛并生成 data/deals.json
python scripts/fetch_deals.py

# 2. 语法检查
python -m py_compile scripts/fetch_deals.py

# 3. 启动本地静态服务预览（手机视口 390x844 最佳）
python -m http.server 8000 --bind 127.0.0.1

# 4. 推送更新到 GitHub Pages（如遇 SOCKS5 代理 502 可加 HTTP/1.1）
git -c http.version=HTTP/1.1 push origin main
```
