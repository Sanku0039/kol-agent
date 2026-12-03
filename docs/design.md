# KOL Agent Design System

> **所有 UI 开发必须遵守本规范。** 本文档是 KOL Agent（本 fork）视觉与组件的唯一权威指南。
> 2026-12 定下的风格，代号「Bazaar ledger」：暖纸底色 + 深青结构 + 藏红花强调，呼应 PK / IN / BD 三个市场。

---

## 0. Token 真源（Single Source of Truth）

**Token 数值（hex / 像素 / 字体名）住在代码里，本文档不重复定义值。**

| 平台 | 文件 | 暴露 |
|---|---|---|
| Web | `client/src/index.css` | `:root` CSS 变量（如 `--bg-primary`、`--accent`、`--saffron`） |
| 字体 | `client/index.html` | Google Fonts：Plus Jakarta Sans（正文）、JetBrains Mono（数字）、Fraunces（品牌字标） |

**规则：** 改颜色只动 `index.css` 的 `:root`。在 `.jsx` 里看到 hex 字面量就是 bug，换成 `var(--xxx)`。唯一例外：Google 登录按钮（品牌规范要求的固定颜色）、`.platform-dot` 平台品牌色。

---

## 1. 设计哲学

| 原则 | 含义 |
|---|---|
| **像一本账** | 运营工具，核心是数字：发了多少、回了多少、每个用户花了多少钱。数字用等宽字体，对齐、能比较 |
| **Agent 可见** | Agent 每一步做了什么都要能看到（运行时间线、每步一句话），不在用户背后操作 |
| **结果先行** | 每页最上面是 KPI 条，下面才是表格和设置。ROI 页先看「每用户成本 vs ¥20 回本线」 |
| **暖而克制** | 亮色暖纸底，只有侧栏是深色。颜色只表达含义，不做装饰 |

### 反模式

- ❌ 回到紫色 / 暗色模板（`#6c5ce7` 系已全部移除）
- ❌ 用 emoji 当功能图标（按钮 / 状态用 SVG）
- ❌ 彩色背景上用浅色小字以外的灰字；状态文字用对应的深色 token
- ❌ 在 form 里用 placeholder 替代 label（WCAG 2.1 Level A 红线）
- ❌ 堆叠多层模态（最多一层 dialog + toast）

---

## 2. 颜色

### 2.1 表面分层（由深到浅）

```
var(--bg-primary)     页面底色（暖纸）
var(--bg-sunken)      KPI 小块、表头、展开行、邮件预览
var(--bg-secondary)   顶栏、modal、popover
var(--bg-card)        卡片（纯白）
var(--bg-card-hover)  行 hover / 选中
var(--bg-input)       输入框
```

侧栏是唯一的深色面：`--sidebar-bg` / `--sidebar-text` / `--sidebar-muted` / `--sidebar-hover` / `--sidebar-active` / `--sidebar-border`。

### 2.2 两个品牌色

| Token | 角色 | 用在哪 |
|---|---|---|
| `--accent`（深青）+ `-hover` / `-light` | 结构与操作 | 主按钮、链接、选中 tab、焦点框、hero KPI |
| `--saffron`（藏红花）+ `-bg` / `-ink` | 签名高亮 | Logo、侧栏选中指示条、页面标题上方短横、回本线、`badge-orange`、「已合作」等高亮 KPI |

文字放在 `--accent` 上用 `--on-accent`（白）。藏红花底上的文字用 `--saffron-ink`。

### 2.3 状态色

| 状态 | Token | 用法 |
|---|---|---|
| Success | `--success` / `--success-bg` / `--success-border` | 赚钱、发送成功、已合作 |
| Warning | `--warning` / `--warning-bg` / `--warning-border` | 配额紧张、国家没配 Gmail |
| Danger | `--danger` / `--danger-bg` / `--danger-border` | 不赚、失败、删除 |
| Info | `--info` / `--info-bg` / `--info-border` | 已发送、定时运行 |

状态色只表示状态。「赚 / 不赚」一律 success / danger，不用藏红花。

### 2.4 数据可视化

`--chart-1..8`（深青、藏红花、蓝、赭红、橄榄、紫、金、浅青），由 `client/src/utils/chartTokens.js` 读成字面量给 recharts。

- 漏斗类单序列图：全部 `--chart-1`，最后一步（已合作）用 `--chart-2` 点出来
- 多序列折线：按 palette 顺序
- 不用 3D / 阴影；标签带单位

---

## 3. 排版

| Token | 字体 | 用途 |
|---|---|---|
| `--font-sans` | Plus Jakarta Sans → 苹方 / 微软雅黑 | 全部正文与标题 |
| `--font-mono` | JetBrains Mono | 金额、计数、比率、时间戳（`.num`、`.kpi-value`、`.payoff-value`） |
| `--font-display` | Fraunces | 只用于品牌字标「KOL Agent」和登录页大标题 |

| 用途 | 规格 |
|---|---|
| 页面标题 `.page-header h2` | 26px / 700，上方自动带一条藏红花短横 |
| 区块标题 `.section-title` | 16px / 700 |
| 区块说明 `.section-hint` | 12px，`--text-muted` |
| 表单 label `.form-label` | 13px / 600 |
| 正文 | 14px |
| 表头 `th` | 12px / 600，`--bg-sunken` 底，不全大写 |

表格默认 `tabular-nums`；需要等宽时给单元格加 `className="num"`。

---

## 4. 间距与圆角

间距按 4 / 8 / 12 / 16 / 24 / 32 阶梯。卡片 padding 22×24，页面 32×36（手机 20×16）。

| Token | 用途 |
|---|---|
| `--radius-sm`（9px） | 按钮、输入框、KPI 小块 |
| `--radius`（14px） | 卡片 |
| `--radius-lg`（20px） | modal、登录卡 |
| `999px` | 徽章、chip、分段 tab |

阴影：`--shadow-sm`（卡片）、`--shadow`（登录卡、tooltip）、`--shadow-lg`（modal、toast、菜单）。

---

## 5. 组件

### 5.1 按钮

```jsx
<button className="btn btn-primary">运行一次</button>   {/* 一屏最多 1 个 */}
<button className="btn btn-secondary">保存</button>
<button className="btn btn-danger btn-sm">删除</button>
<button className="btn-icon" aria-label={t('common.close')} title={t('common.close')}>✕</button>
```

### 5.2 KPI 条

```jsx
<div className="kpi-grid">
  <div className="kpi hero">      {/* 每组最多一个 hero：最重要的那个数 */}
    <div className="kpi-label">找到</div>
    <div className="kpi-value">1,432</div>
    <div className="kpi-sub">有联系方式 858</div>
  </div>
  <div className="kpi highlight">…</div>  {/* 藏红花底：结果类数字，如已合作 */}
  <div className="kpi good">…</div>       {/* 数字变绿 */}
  <div className="kpi bad">…</div>        {/* 数字变红 */}
</div>
```

### 5.3 分段 tab（市场切换）

```jsx
<div role="tablist" className="seg-tabs">
  <button role="tab" className="seg-tab" aria-selected={on}>巴基斯坦</button>
</div>
```

### 5.4 Agent 运行时间线

`<ol className="timeline">` + `<li className={\`timeline-step ${status}\`}>`，status 为 `done / running / waiting / error / pending / skipped`，圆点颜色随状态变化，`running` 会脉动（尊重 `prefers-reduced-motion`）。见 `AgentPage.jsx` 的 `RunSteps`。

### 5.5 就绪 chip

```jsx
<div className="chip-row">
  <span className="chip ok"><span className="chip-dot" />YouTube API · 正常</span>
  <span className="chip bad"><span className="chip-dot" />发件 Gmail · 缺失</span>
</div>
```

### 5.6 回本线条形图（ROI 招牌组件）

`DealResults.jsx` 的 `PayoffBars`：全部 / P1 / P2 / P3 每行一条，同一刻度，藏红花竖线是固定的 ¥20 回本线；线左边绿色 = 赚，越过线红色 = 不赚。回本线数值来自服务端 `TARGET_CNY`，前端不可改。

### 5.7 徽章

`badge-purple`（深青，进行中）、`badge-green`、`badge-orange`（藏红花）、`badge-red`、`badge-blue`、`badge-gray`。类名沿用历史命名，颜色以 token 为准。

### 5.8 错误与边界

API 失败用 `<ErrorCard error onRetry />`，不留空白或永久 spinner。路由级 `<ErrorBoundary>` 已包在 `App.jsx`。

---

## 6. 页面布局

```
┌────────────────────────────────────────────────────────┐
│ 侧栏 248px（深青）  │ 顶栏：Agent 状态 chip | 语言        │
│ Logo + YouTube PK IN BD                                │
│ 工作台   KOL Agent  │ 页面：藏红花短横 + 标题 + 说明     │
│ 外联流程 发现 1      │       KPI 条                     │
│         邮件外联 2   │       卡片 / 表格                │
│         达人库 3     │                                  │
│ 结果     ROI / 数据分析                                 │
│ （底部）设置 · 用户   │                                  │
└────────────────────────────────────────────────────────┘
```

- ≤768px：侧栏收成 64px 图标栏
- ≤600px：侧栏变抽屉，顶栏出现汉堡按钮
- 登录页（`LoginPage`）：左侧深青品牌面板（标语 + 4 步流程），右侧登录卡；≤960px 隐藏品牌面板。演示模式下登录卡多一个「进入演示」按钮

模态：遮罩 `var(--overlay)`，ESC / 点遮罩关闭，标题栏 ✕ 带 `aria-label`，宽 480-680px，更宽用 drawer。

---

## 7. 国际化

- 用户可见文字一律 `t('key')`，`client/src/messages.js` 的 `en` 和 `zh` 两个字典**都要加**；默认中文，语言存在 `localStorage.kol_agent_lang`
- 占位 `{{var}}`，变量名 snake_case
- 侧栏分组：`nav.group_work / group_flow / group_results`；登录页品牌面板：`auth.brand_*`；回本线：`deals.payoff_*`

## 8. 无障碍

1. icon 按钮带 `aria-label` + `title`
2. 每个 input 有关联 label（`htmlFor` / `aria-label` / `.sr-only`）
3. 键盘焦点统一藏红花外框（`:focus-visible`）
4. 状态不只靠颜色：赚 / 不赚同时有文字徽章
5. 动画尊重 `prefers-reduced-motion`

## 9. 动效

`transition: 0.15s`（hover）、`fadeIn 0.25s`（页面进入）、`pulse`（运行中的步骤）。不用弹簧 / bounce。长任务（>500ms）必须有进度反馈。
