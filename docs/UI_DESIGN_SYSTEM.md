# OpenSurge Web UI 统一设计系统

本文是 OpenSurge Web UI 的视觉与交互契约。新增页面和组件不得再通过借用其他业务页面的 class 获得视觉样式。

## 参考来源与取舍

设计架构参考 MoviePilot Frontend V3 当前实现，重点吸收以下稳定做法：

- 在全局层定义 surface、圆角、阴影、控件和 motion token；
- 卡片、Sheet、弹窗等主要 surface 共用同一套契约；
- 默认卡片不带 elevation，只有明确可交互的卡片才 opt-in 上浮反馈；
- 主题只替换材质 token，不改变业务组件的尺寸和结构契约；
- 页面、Dialog、Popover、Bottom Sheet 使用统一的短时长动画和 easing；
- 输入、选择、按钮等控件由共享 defaults 管理，不允许页面自行创造新的控制高度、圆角或 focus ring。

不会照搬 MoviePilot 的以下实现：

- 页面内部的固定圆角、固定透明度、固定 blur、临时 `!important` 修补；
- Vuetify 依赖和 Vue 组件模型；
- 与 OpenSurge 信息密度、网络控制台使用场景无关的媒体卡片设计；
- 为追求玻璃效果而对每一层重复执行昂贵 backdrop blur。

OpenSurge 使用 React 原生组件和 CSS token 实现同一架构原则。

## 单一权威层

`web/src/design-system.css` 是共享视觉契约的唯一权威层，并在所有历史兼容 CSS 之后加载。

历史 CSS 在迁移期只允许保留：

- feature-specific layout；
- 旧页面结构兼容；
- 业务状态和响应式布局中尚未迁移的特殊规则。

不得再在历史文件中新增共享字体、卡片圆角、surface、按钮高度、focus、阴影或全局动画标准。新视觉规则必须进入 `design-system.css` 或共享 React primitive。

## Token 标准

### Typography

| Role | Size | Weight | 用途 |
| --- | ---: | ---: | --- |
| Page title | 24px / 32px | 650 | NAS 页面 H1 |
| Section title | 18px / 26px | 650 | NAS Panel 标题 |
| Card title | 14px | 650 | 卡片/状态标题 |
| Body | 13px | 400–550 | 正文 |
| Control | 13px | 600 | 按钮/输入控件 |
| Caption | 11px | 400–600 | 帮助、状态、表头 |
| Overline | 10px | 650 | 少量类别标识 |

字体族：`Inter, Noto Sans SC, system fallbacks`。

禁止在业务页面新增 7px、8px、9px 等不可读的普通文字。数据可视化内部若确有极小标签需求，应作为图表专用 token，而不是普通 UI 字号。

### Radius

| Role | Radius |
| --- | ---: |
| Surface / Panel / Card / Table | 12px |
| Form control / Button | 8px |
| Compact internal element | 6px |
| Pill / round indicator | 999px |

圆角差异必须来自组件语义，不允许来自 selector specificity 或页面历史。

### Spacing

统一步进：`4 / 8 / 12 / 16 / 20 / 24px`。

主面板间距为 24px。卡片组桌面间距为 16px，窄屏为 12px。同组指标卡共享列宽和行高，长文本换行并撑开整行。导入卡和设置卡在单列及多行布局中也保持组内等高。

### Controls

按钮、输入和选择控件桌面高度以 `40px` 为基准，窄屏触控高度为 `44px`。按钮和输入共享控制圆角与 focus ring。电源、指标及行内次要动作继续使用各自的紧凑形态。

### Alignment

对齐由交互语义决定，不允许每个页面凭视觉感觉自行选择：

- 确认、警告、操作结果等短内容 Dialog：标题、摘要和操作按钮居中；
- Dialog 中的风险清单、技术细节、代码、地址和规则仍左对齐；
- 编辑器、配置预览、命令面板、连接证据检查器等工作型窗口整体左对齐；
- 空状态、单值状态和短提示可以居中；表格、表单标签和可扫描的长文本默认左对齐。

禁止用全局 `dialog { text-align:center }` 之类规则覆盖工作型窗口。

### Application chrome stability

侧边栏展开或收起时，折叠按钮保持相同的垂直基线和清晰的焦点轮廓。移动端导航打开后聚焦关闭按钮，Tab 在抽屉内循环，Esc 关闭后焦点回到打开按钮。

### Motion

- NAS 页面内容按层依次进入，基础过渡 440ms，组间错时最多 170ms。
- 弹层开启使用 320ms，菜单抽屉滑入使用 350ms。
- 普通按钮悬停和焦点过渡使用 230ms，点击有 360ms 的缩放回弹与亮度反馈。
- 右下角网速采用双面积图。桌面默认展开，窄屏折叠为两项实时读数。新样本到达时图线与数值同步过渡。

系统启用 `prefers-reduced-motion` 时直接显示更新后的状态和数值。

## Surface 层级

### Page Header

页面入口表面，承担 H1、说明和主要动作。使用基础 surface，不额外发光或渐变。

### Panel

页面的主要结构分组。React primitive：`Panel`，CSS primitive：`.ui-panel`。

Panel / Page Header 采用统一的液态玻璃材质：半透明 surface、轻微高光/色彩 tint、单层 backdrop blur 与统一边框。嵌套 Card 只继承半透明材质和高光，不重复执行 backdrop blur，避免层层模糊和 GPU 开销。

### Card

Panel 内部的次级对象。使用 `.ui-card`。默认是静态表面：**不移动、不自动增加阴影**。

| 组件 | 尺寸基准 | 组内布局 |
| --- | ---: | --- |
| 指标卡 `MetricCard` | 96px 最小高度 | 标签、数值、说明按行对齐 |
| 设置卡 `.ui-setting-card` | 112px 最小高度 | 标题、控件、说明从上到下 |
| 导入卡 `.ui-import-card` | 同行等高 | 标题与底部主动作对齐 |
| 列表行 | 48px 最小高度 | 长值可换行，动作位置一致 |

`CardGrid` 根据内容区实际宽度切换为单列、双列或四列。指标组从 312px 起双列，从 1080px 起四列。并排导入卡和设置卡从 640px 起双列。设置卡从 1080px 起四列。三张摘要卡在内容区达到 640px 时同排显示。

### Interactive Card

只有整卡本身可以点击、导航或选择时，才增加 `.ui-interactive`。Hover 上浮约 4px，并提升 border/shadow。

表单卡、设置卡、状态卡不得因为名字中包含 `card` 就自动上浮。

### Raised / Overlay

Dialog、Command Palette、sticky action bar 等浮层使用 raised surface 和 stronger shadow。业务卡片不得模仿 overlay elevation。

## Shared React primitives

`web/src/components/Common.tsx` 提供：

- `PageHeader`
- `Panel`
- `CardGrid` 和 `MetricCard`
- `CopyValue`，复制未截断的原值
- `SectionHeader`
- `SectionTitle`（兼容旧页面，视觉契约映射到 `SectionHeader`）
- `FormField`
- `TableSurface`
- `ActionBar`
- `Switch`（原生按钮、`role="switch"`、受控状态、键盘操作与 disabled）
- `Empty`
- `Metric`
- `Service`
- `StatusDot`

新增页面优先组合这些 primitive，而不是复制 DOM + class。

普通操作按钮使用 `.ui-button`；提交使用 `.ui-button--primary`，移除或停止使用 `.ui-button--danger`。非 sticky 的操作组使用 `.ui-actions`（自动换行），不要借用 `.source-actions`。布尔设置使用 `Switch`，保存期间禁用可编辑控件，操作结果仍需依据持久化回读确认。

## Feature CSS 边界

业务页面允许定义：

- grid 列数；
- feature-specific responsive layout；
- 特定图表几何；
- 特殊信息结构。

业务页面禁止自行定义：

- 基础 surface 背景；
- 通用卡片圆角；
- 通用按钮高度；
- 通用输入框边框/focus；
- 页面/Section 字体等级；
- 通用 shadow；
- 通用 hover lift；
- 独立的全局 glass blur 标准。

例如 Cloudflare 页面可以定义 `cloudflare-target-fields` 的列布局，但不能借用 `source-card`，也不能自行给目标卡设置一套背景和圆角。

## Cross-feature class 禁止规则

以下模式禁止：

```tsx
<div className="source-card cloudflare-target-card" />
<section className="connectivity-overview">...</section>
```

如果一个视觉结构被两个业务功能共享，应提升为共享 primitive，而不是借用另一个业务域的 class。

## Cloudflare 作为迁移样板

Cloudflare Optimizer 是新设计系统的第一张完整样板页面：

- 摘要使用 `CardGrid` 和 `MetricCard`；
-主要分区使用 `Panel`；
- 标题使用 `SectionHeader`；
- 表单使用 `FormField` + `.ui-form-grid`；
- 目标编辑器使用静态 `.ui-card`；
- 结果使用 `TableSurface` + `.ui-table`；
- 保存区使用 `ActionBar`；
- 所有用户可见文本走 `t()`；
- 日期时间使用应用 locale，而不是浏览器默认 locale。
- Cloudflare 的普通用户配置按“域名、持续监控、强制刷新、测速模式”四个用户概念组织；域名使用一个多行编辑器，一行一个，可整批粘贴，空行忽略并自动去重；
- 持续监控只暴露检查间隔、延迟阈值和最大丢包，明确区分“当前 IP 轻量检查”和“完整优选”；质量下降时自动触发完整优选；
- 测速模式仍由 preset 管理候选数、并发、超时和下载预算，但页面使用只读表格展示当前 preset 的关键实际参数，既可核对行为又不把底层实现变成可任意组合的工程表单；

其他页面迁移时以这些组件契约为准，不复制 Cloudflare 的 feature layout class。

## QA 门槛

每次修改共享视觉层至少验证：

1. QNAP dark / light；
2. desktop / mobile；
3. PageHeader、Panel、Card、表单、Table、ActionBar；
4. hover / focus / disabled / reduced-motion；
5. 中英文；
6. 页面不得重新出现跨业务视觉 class 依赖；
7. computed style 中共享 surface/radius/type/control 必须来自统一 token；
8. 确认型 Dialog 与工作型 Dialog 的文字对齐符合 Alignment 规则；
9. 侧栏展开/收起前后折叠按钮保持同一垂直基线；
10. 普通业务正文不得回退到 7–9px 微字号，Caption 下限按 11px 标准执行；
11. 设备、规则库、规则集等历史页面的可见 surface / control 不得再出现旧绿色硬编码主题，状态色除外，统一从 `--ui-*` token 派生。

Multi-NAS CI 通过 Chromium 校验 320、390、768、1024、1440px 下的卡片几何、导航键盘操作和配置冲突流程。在 `web` 目录可运行 `OPENSURGE_TARGET=nas pnpm build`、`pnpm exec playwright install chromium` 和 `pnpm test:ui` 复现。
