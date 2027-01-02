# dsh-compaction-policy-engine

[English](https://github.com/T-splines/dsh-compaction-policy-engine/blob/main/README.en.md) | **简体中文**

**DeepSeek Harness 的按模型上下文压缩策略——三层阈值、热加载与摘要模型选择，构建在官方压缩引擎之上。**

官方 `@deepseek-ai/dsh-compaction-basic` 已经支持阈值、摘要模型，以及通过 `modelPolicies`
给精确 `(provider, model)` 覆盖。本插件是它的子类，在它之上再加一层：

- **供应商层**——一条规则覆盖该 provider 后面的所有模型，不必逐个枚举模型 id；
- **逐字段继承**——模型层只覆盖 `threshold`，`retain`、`maxTokens`、摘要路由仍从供应商层或
  全局层继承；
- **比例与绝对 token 双单位**，按路由声明的窗口换算；
- **热加载 + 设置面板 + 会话徽标**；
- **摘要回退链**与上下文策略提示词。

选区、工具配对平衡、摘要框架、落盘事务全部沿用官方实现。如果你只需要少量精确
`(provider, model)` 覆盖，官方 `modelPolicies` 已经够用；本插件面向的是跨很多路由的分层策略。

- [为什么需要它](#为什么需要它)
- [差异点](#差异点)
- [安装与挂载](#安装与挂载)
- [配置](#配置)
- [策略如何解析](#策略如何解析)
- [设置面板](#设置面板)
- [行为保证](#行为保证)
- [测试](#测试)
- [兼容与迁移](#兼容与迁移)

## 为什么需要它

官方引擎的 `modelPolicies` 是精确 `(provider, model)` 对。当一个网关暴露很多模型 id，或者
多条路由共享同一套策略时，逐个枚举既啰嗦又脆弱：新加的模型会静默落回全局阈值，直到有人补上
一行。本插件允许一条供应商层规则覆盖该 provider 的所有模型，并按
`models[] → providers{} → default` 逐字段解析。

```
models[]  →  providers{}  →  default
```

模型层可以只覆盖 `threshold`，`retain`、`maxTokens`、`headroomTokens` 和摘要路由继续从供应商
层或全局层继承。

## 差异点

- **三层策略、逐字段。** `models[]` → `providers{}` → `default`；改一个字段不需要抄整层，
  一条供应商行覆盖该 provider 后面的所有模型。
- **比例或绝对 token 两种单位。** `threshold` / `retain` 按路由声明的窗口换算；
  `thresholdTokens` / `retainTokens` 是绝对预算。换算写回父类时使用
  `(tokens + 0.5) / window`，保证精确回到声明的数；路由没有声明窗口时**拒绝猜**，
  在真正需要策略的那一步报错并点名路由。
- **热加载（配置，不含代码）。** 引擎读的是 companion 行（`compaction-control-settings`）
  的活配置：宿主把该行的 `config:` 解析成 volatile 单元格，面板保存时单元格就地更新，
  **策略修改**在下一次压缩生效，不需要重启、不经文件、不猜路径。`settings.yaml` 与 patch
  文件的轮询只在 companion 行缺席时兜底。但这只覆盖配置：**升级插件版本必须重启 DSH**，
  已加载的模块不会被替换（见[热加载范围](#热加载范围)）。
- **部分文档合并。** `settings.yaml` 的 `compaction-control:` 段与挂载行 `config:` **逐字段**
  合并（映射递归、数组整体替换），面板保存不会悄悄抹掉 profile 里的 `models[]` 层。
- **设置面板。** 编辑全局层或某个供应商层，切换单位时不留下两个键，空隙过小时给出红字提示；
  会话头徽标显示当前触发点和「上一次摘要实际由哪条路由写」。
- **摘要回退链。** `summarizationFallback` 在主摘要路由失败时按序尝试其它路由，避免一条坏
  路由让整个压缩停摆。
- **上下文策略提示词。** companion 注册一段系统提示：上下文管理是自动的，模型无法测量自己的
  用量，不得因为自认为「上下文快满了」而停止、缩短或移交工作。
- **手动 `/compact` 是持久工作。** 客户端断线/重连不会杀死一次 20–40 秒的压缩事务；无法开始
  时如实报告原因，不把空锁说成「已有压缩在跑」。
- **全面释放 DSH `0.4.0` 压缩引擎能力。** 原生支持 `<recent-messages>` 近期引用模式（`retainTail: false`，可配 `quoteRatio` / `quoteTokens` / `quoteBeforeSummary` / `includeFailedToolCalls`）与经典尾部原文保留模式（`retainTail: true`）双模式切换；摘要模型支持直连官方辅助模型（`summarizationModel: auxiliary`）；并在折叠高级区暴露 `minSummaryTokens`、`maxSummaryOmissions`、`maxPressureFailures`、`summaryToolResultLimits` 等全部 0.4.0 调优项。
- **有测试。** 262 个 `node --test` 用例，分布在 16 个文件，覆盖真实 bundle 渲染、三层解析、
  DSH 0.4.0 引用模式与辅助模型路由、单位换算、补丁文件解析和手动压缩保留量。

## 安装与挂载

要求：DSH `0.4.0`（`>=0.4.0-0 <0.4.1-0`）、Node.js 20+。

### 从 npm 安装

```bash
dsh plugin --profile web add @magic6/dsh-compaction-policy-engine
```

> ⚠️ **装完 / 升级完，必须重启 DSH 才会生效。**
>
> `dsh plugin add` 只把包写到磁盘；正在运行的进程不会重新加载模块
> （`dsh-app-boot`：*"Package contents and loaded modules are not reloaded."*）。
> 重启之前，设置页显示的版本号已经是新的，但跑的仍是旧代码——**版本号不能用来判断是否生效**。
> 从 `< 0.5.10` 升级尤其明显：旧 bundle 的引擎是 `disabled: true`，不重启就等于没有压缩，
> 触发点还停在官方默认的 80%。
>
> 重启后确认：`DSH_COMPACT_DEBUG=1` 下日志里应出现 `[compact-debug]` 行，压缩成功时出现
> `[compaction] FIRED`。

npm 包里包含 `examples/standard-with-policy` 供参考；下面的 preset 覆盖规则仍然适用。
web 小节里的 `$PWD` 命令假设使用源码检出。

### 从源码安装

```bash
git clone https://github.com/T-splines/dsh-compaction-policy-engine.git
cd dsh-compaction-policy-engine
dsh plugin --profile web add "$PWD"
```

包本身是 bundle，**装上即接管压缩**：

- 把官方 `compaction-basic` 行设为 `disabled: true`；
- **启用**引擎行（`compaction-control`）；
- companion 行（`compaction-control-settings`）始终启用，负责设置卡片与上下文提示词；
  它**不**认领 `ctx.compaction`。

卸载插件时这三件事一起消失：`compaction-basic` 的覆盖随 bundle 走，官方引擎自动恢复。
**不会出现「卸掉插件后什么都不压缩」的状态**，这一点有 e2e 守着（见 `e2e/` 的 `fired` 场景）。

### 为什么必须自己关官方引擎

`ctx.compaction` 是**单槽服务**，不是两个引擎之间的约定：

```js
super(ctx, "compaction")   // 第二个 -> 'service "compaction" has been registered at …'
```

同一 context 里放第二个引擎**不会**退化成「低阈值赢」，而是在构造时抛错、那一行根本不挂载。
所以「留着官方引擎当兜底」不成立——要么关掉它，要么本插件无法启动。

> **上一版（≤0.5.9）出厂把引擎设成 `disabled: true`**，理由是「替换官方引擎属于部署决策」。
> 那条推理默认官方引擎**正在运行**；而 `dsh-web-app`（`web` / `desktop` profile）本来就把宿主
> 平面的 `compaction-basic` 停了。两边都没开 → 设置卡片正常渲染、阈值读得回来、压缩一次都不触发。
> Win11 上一个会话就是这样涨到 158k token，随后四次压缩全被上游拒绝。见 CHANGELOG 0.5.10。

### 先确定挂载平面

`ctx.compaction` 是**按 realm 解析的单槽服务**。`isolate: compaction: true` 让每个预设 realm
各有一份：预设会话里同时存在「宿主平面一个 + 预设内一个」，而 `/compact`（`command-compact`）
只认 realm 里的那一个。dsh-web-app 的四个内置预设（cordis / minimal / ptc / standard）都在隔离的
compaction 组里放原版 `compaction-basic`，并把宿主平面的 `command-compact` 与
`tool-result-pruner` 停掉——所以只把引擎挂在宿主平面时，预设会话的**自动**压缩走策略
（`agent/pre-step` 冒泡），`/compact` 却走原版引擎（0.16 / 65536、无回退链），剪枝也被跳过。

| profile | agent 的压缩引擎属于谁 | 需要做什么 |
|:--|:--|:--|
| `headless` | 宿主平面（没有预设） | 无。bundle 已接管 |
| `web` / `desktop` | **预设 realm** | 无。bundle 的 `compaction-control-presets` 行每次启动接管所有预设（见下） |

#### headless（宿主平面）

无。装上就生效，bundle 已经写好了那两行。要改门槛就改 `config:`：

```yaml
# $DSH_HOME/profiles/<profile>/cordis.patch.yml
- id: compaction-control
  config:
    default:
      threshold: 0.42
      retain: 0.08
```

loader 认的键是 **`disabled`**，不是 `disable`；写错不会报错，会被静态配置静默丢掉
（看起来停用了，其实还启用）。

#### web / desktop（预设 realm）：启动时接管

bundle 里的 `compaction-control-presets` 行（`lib/presets.js`）等宿主树稳定后，遍历 loader 里所有
`@deepseek-ai/dsh-agent-preset` 行，找到 `isolate.compaction: true` 的组，把其中
`name: '@deepseek-ai/dsh-compaction-basic'` 的那一行换成 `compaction-control`（本包的 `./engine`，
`config.preset` 记下所属预设），再经 loader 自己的 `entry.update()` 走 `AgentPreset` 的正常
重注册——注册表、挂载树、配置编辑器看到的是同一份定义。

- **不落盘、不快照。** 每次启动都按**已安装**的预设重新推导；dsh 升级改了预设，下一次启动自动
  跟上。日志一行一个预设：`presets: preset-standard taken-over (compaction-basic → compaction-control)`。
- **重新同步冲不掉。** 任何设置保存都会让 include 行重新应用整份组合（bundle + patch 文件），
  内存里的改动本来会被原版声明覆盖（2026-12-01 实测：点掉"预览版说明"就把四个预设全部打回
  原版，之后新建的标准会话 `/compact` 走了原版引擎）。接管行挂在 loader 的
  `loader/patch-context` waterfall 上，在预设行重启前把替换重做一遍；宿主平面引擎若仍遇到跑
  原版的预设 realm，会再触发一次接管并告警。
- **同一步只有一个引擎行动。** 预设 realm 里有了自己的策略引擎后，宿主平面那份仍听得见
  `agent/pre-step`（事件冒泡不受隔离影响）；它检测到 agent 的 realm 已是策略引擎就让路——不
  重复测量，不把溢出重试次数翻倍。
- **看得见。** 设置卡片与徽标弹层多一行"预设接管：standard, minimal, …"（headless 显示"无
  预设"）；每次 `/compact` 在日志里有一行 `manual request … preset=standard`，说明是哪个引擎接的。
- **退出。** profile patch 里写 `- id: compaction-control-presets / disabled: true`。
- 自己声明的预设同样适用，只要它的 compaction 组隔离了 `compaction` 并跑原版引擎；组里原版行
  带的 `config` 不会搬到策略引擎（策略文档为准），日志会点名。想手工接管或换别的引擎，仍可
  覆盖预设声明，[`examples/standard-with-policy`](examples/standard-with-policy/cordis.patch.yml)
  是这种写法的样例——接管行遇到已换成 `compaction-control` 的预设会跳过。

两种静默坏组合：

- 宿主平面挂了引擎，同一 realm 里原版 `compaction-basic` 还在 → 第二个引擎注册失败，
  只有一行 warning（`dsh: warning: 1 entry did not activate`），策略静默失效；
- 原版停用了却没有挂任何替代引擎 → 接缝无人认领，会话静默停止压缩，一路涨到被上游拒绝。
  **这正是 0.5.9 及更早版本在 `web` / `desktop` 上的默认行为**，已由 bundle 自身修掉。

「停用旧的」和「启用新的」必须写在同一个组合里，一起 review。

### 热加载范围

设置面板写 `compaction-control-settings` 行的 `config:`（profile 的 `cordis.patch.yml`）。
引擎注入 companion 行提供的 `compactionControlPolicy` 服务，读的就是宿主解析后的这份配置
（volatile 单元格，面板保存即就地更新），所以面板修改在下一次压缩生效，不需要重启。
companion 行缺席时，引擎每秒轮询 `settings.yaml` 与 patch 文件作为兜底。**引擎挂载行**
（`compaction-control`）的 `config:` 在插件加载时读取，改它需要重启。

设置页卡片与会话头徽标都显示**引擎实际上报的策略**（来源与数值）；上报的数值与保存的
文档不一致、或引擎没有上报时，两处都会明说——2026-11-30 之前，"保存了但没送达"在界面上
和"已生效"长得一模一样。

**这两个文件在哪**：引擎按宿主自己的顺序解析 DSH home —— 先取运行中宿主报告的
`profileContext.home`（挂载任何插件行之前就已提供），再取非空的 `$DSH_HOME`（支持 `~`），
最后是 `os.homedir()/.dsh`，与 `@deepseek-ai/dsh-home-paths` 同序；**不读 `HOME`**。
0.5.15 之前，Windows 桌面版上这两个变量都没有（Windows 没有 `HOME`，桌面版也不导出
`DSH_HOME`），路径退化成相对的 `.dsh/…`，策略文件从未被读到，引擎静默跑在内置基线 0.8 上，
而设置卡片走 loader、仍显示 42%。现在若所有候选文件都不存在，会打一行
`[compaction] WARNING … no profile patch layer found (tried …)`。

> ⚠️ **升级插件本身必须重启 DSH。**
>
> 热加载只覆盖配置文档，**不覆盖代码**。DSH 的加载器把已安装的模块留在进程里：
> `dsh-app-boot` 的 `refresh()` 原文是 *"Package contents and loaded modules are not
> reloaded."*，设置豁免的路径也写着 *"Existing plugin instances are not reloaded by
> this operation."*。所以 `dsh plugin add <包>@<新版本>` 之后：
>
> - 磁盘上的版本号已经是新的（设置页、`package.json` 都会显示新版本），
> - 但**正在运行的进程里仍是旧代码**，压缩走的是旧逻辑。
>
> 这种错配特别难看出来，因为版本号是对的。判断依据只能是行为：重启后看日志里有没有
> `[compact-debug]` 行（需要 `DSH_COMPACT_DEBUG=1`）与 `[compaction] FIRED`。
>
> 具体到本插件，`< 0.5.10` 的 bundle 带着 `disabled: true`，升级后不重启会**继续没有
> 压缩**，而且触发的仍是官方引擎的 80% 默认值——看起来像"新版本没生效"，实际是旧代码
> 还在跑。

### 阈值语义

官方引擎的触发点是

```
floor(min(W × threshold, W − O − headroomTokens))
```

其中 `W` 是路由声明的窗口，`O` 是输出预留，`headroomTokens` 默认 65,536。`measured`
**包含固定的系统提示词和工具清单**。在工具很多的部署里，`threshold: 0.5` 可能意味着
「系统提示词之外再攒约 23K 就压」，不是「对话到一半才压」。

本插件的 `threshold` / `retain` 映射到官方的 `thresholdRatio` / `retainRatio`；
`headroomTokens` 与 `maxTokens` 是逐层字段。默认 0.8 是官方引擎默认值，除非 headroom 上限
先到，否则不会比原版更早触发。会话头徽标显示的是 `窗口 × threshold` 的快速预览；因为
`W − O − headroomTokens` 可能更低，把它当作触发点的**上界**。

## 配置

策略写在 `compaction-control-settings` 行的 `config:`（面板编辑的就是它）；旧 profile 的
`$DSH_HOME/settings.yaml` `compaction-control:` 段仍会被读取，格式如下。

```yaml
compaction-control:
  default:
    threshold: 0.42           # 出厂补丁默认 0.42（引擎基线为 DSH 0.4.0 官方默认 0.9）
    retainTail: false         # false = DSH 0.4.0 <recent-messages> 近期引用模式；true = 经典尾部原文保留
    quoteRatio: 0.16          # 引用模式：附带近期消息比例
    quoteTokens: 32768        # 引用模式：近期消息 token 上限
    summarizationModel: auto  # auto = 当前模型 | auxiliary = 官方辅助模型 | "provider/model"
    summarizationFallback: [] # 主摘要失败后按序尝试的 "provider/model" 路由
    headroomTokens: 32768     # 阈值下方预留的空间（DSH 0.4.0 默认 32768）
    maxTokens: 65536          # 摘要长度上限（DSH 0.4.0 默认 65536）
    minSummaryTokens: 16384   # 摘要最小目标预算（必须 <= maxTokens）
    maxSummaryOmissions: 3    # 省略段落重试次数
    maxPressureFailures: 3    # 压缩压力失败重试次数（兼容旧键 compactionRetries）
    maxOverflowRetries: 1

  providers:
    some-provider:
      threshold: 0.5

  models:
    - provider: local
      model: model-262k
      threshold: 0.9

  auto: true
```

### 两种保留模式（DSH 0.4.0）

- **近期引用模式（`retainTail: false`，0.6.0 默认）**：跟随 DSH 0.4.0 新引擎，在摘要中附带 `<recent-messages>` 近期对话摘录，通过 `quoteRatio`（默认 `0.16`）、`quoteTokens`（默认 `32768`）、`quoteBeforeSummary`、`includeFailedToolCalls` 精细控制。
- **经典尾部原文模式（`retainTail: true`）**：原样保留尾部原文对话，按 `retain` / `retainTokens` 控制。若旧配置未显式写 `retainTail` 但写了 `retain` / `retainTokens`，插件会自动推断为 `retainTail: true` 平滑兼容。

### 两种单位

每个预算字段都有比例与绝对 token 两种写法，**同一层只能写一种**：

| 比例 | 绝对 token | 语义 |
|:--|:--|:--|
| `threshold` | `thresholdTokens` | 到达这个量就压 |
| `retain` | `retainTokens` | 经典尾部模式保留最近这么多内容 |

同一层两种都写时 token 形式生效，并打一行 `[compaction] WARNING` 点名被遮蔽的键。整段拒绝
会让面板刚保存的值看起来被静默忽略，所以选择「生效 + 告警」。

### 其它策略字段

以下字段在 `default`、`providers{}` 层或 `models[]` 层都有效：

| 字段 | 默认值 | 含义 |
|:--|:--|:--|
| `summarizationModel` | `auto` | `auto` 复用会话当前路由；`auxiliary` 调用 DSH 0.4.0 官方辅助模型；也可写明确的 `provider/model` |
| `summarizationFallback` | `[]` | 主摘要失败后按序尝试的 `provider/model` 路由 |
| `headroomTokens` | `32768`（0.4.0 官方默认） | 阈值下方预留的 token，给摘要留出比被压区间更小的空间 |
| `maxTokens` | `65536`（0.4.0 官方默认） | 生成摘要的长度上限 |
| `minSummaryTokens` | `16384` | 摘要最小预算下限（须 `<= maxTokens`） |
| `maxSummaryOmissions` | `3` | 摘要省略段重试上限 |
| `maxPressureFailures` | `3` | 压力仍高于阈值时的额外摘要尝试（兼容旧键 `compactionRetries`） |
| `maxOverflowRetries` | `1` | 确认上下文溢出后的重试次数；`0` 关闭恢复 |
| `summaryToolResultLimits` | 官方默认 | 控制摘要输入中工具结果的截断上限（`headChars + 39 + tailChars <= thresholdChars`） |

`auto` 是根级开关，不是层字段：设为 `false` 只关闭自动压缩，手动 `/compact` 仍然可用。

**空隙要够大。** 摘要是结构化总结，实测下限约 3.2K token；`threshold − retain < 8192` 时摘要
不可能比被压缩的区间更小，父类会拒绝。面板把「可压缩空间」标红提示；小窗口下小空隙可能无法
避免，所以是告警而不是加载失败。

## 策略如何解析

- `models[]` → `providers{}` → `default`，**逐字段**解析，按 `(provider, model, window)` 缓存。
  会话中途换模型，下一次门限判断立刻使用新策略。
- 引擎在门限检查时读取**当时**的路由，而不是会话启动时的路由。
- 路由没声明窗口时，绝对 token 预算无法兑现：字段进入 `deferred`，真正需要策略的那一步报错
  并点名路由。
- 配置错误（比例越界、`retain >= threshold`、未知字段、`models[]` 重复目标、
  `summarizationModel` 残缺）在插件加载期失败，消息定位到字段。

## 设置面板

Models 页脚 → **Compaction policy** 卡片：

- 选择层：全局默认或某个供应商路由；
- 切换**保留模式**（DSH 0.4.0 近期引用模式 vs 经典尾部原文模式），按所选模式动态显示 `quoteRatio` / `quoteTokens` 或 `retain` / `retainTokens`；
- 摘要模型支持直接选择「跟随当前模型 (`auto`)」、「官方辅助模型 (`auxiliary`)」或指定 `provider/model`；
- 折叠式**高级参数（DSH 0.4.0）**抽屉：按需展开调整 `minSummaryTokens`、`maxSummaryOmissions`、`maxPressureFailures`、`quoteBeforeSummary`、`includeFailedToolCalls` 等精细参数；
- 编辑每个预算字段；**数值形状即单位**（`0.2` 比例，`200000` token），非法值标红并禁用保存；
- 切换单位时在同一批操作里 `unset` 被替换的键，文档不会同时留下两种单位；
- 新增/移除供应商覆盖；移除会把用户层里的所有字段 unset，包括卡片不渲染的字段；
- 会话头徽标显示当前触发点（`比例 · token`）、引用/保留预算、来源层（`models[]` / `providers{}` / `default` / 引擎默认），以及上一次摘要实际使用的路由。

`models[]` 仍然只能手写 `settings.yaml`：settings 写入器对数组是整体替换，列表编辑器会在每次
输入时重写整张表。徽标仍会报告会话命中了 `models[]`。

非环回浏览器拿到的是 DSH 的内存态视图（`status: 'unavailable'`、`writable: false`），卡片会
明说，而不是把插件默认值当成部署策略。

## 行为保证

- **配置错误在启动时炸，不在第一次压缩时炸。** 例外是需要路由窗口的绝对预算：在真正需要策略
  的那一步报错并点名路由。
- **覆盖导致 `retain >= threshold` 时报错**，不悄悄缩小 retain。
- **不劫持压缩语义。** 选区、工具配对、事务落盘一行没改。
- **手动压缩是持久工作。** `/compact` 不因客户端断线而取消；只有 agent 自己的维护信号能取消。
  Stop 仍然有效。
- **失败原因不谎报。** 闸门被占时先有界重试一次；始终不释放时明说「上一次活动还在收尾，
  锁是空的」。
- **上下文策略。** companion 声明：上下文由 harness 自动管理，模型无法测量自身用量，不得因为
  自认为快满而停止或缩短工作。profile 没有 `systemPrompt` 服务时不注册。

## 测试

```bash
npm test
```

262 个用例，分布在 16 个文件，包括：

- `v04.test.js` — DSH `0.4.0` 近期引用模式、智能 `retainTail` 推断、`auxiliary` 官方辅助模型解析与回退去重、高级参数校验与隔离 `DSH_HOME` 验证；
- `manual-compaction.test.js` — 闸门重试、UI 信号中断、真实失败、诚实消息，以及对已安装官方包
  的契约断言；
- `context-policy.test.js` — 提示词段落注册与无服务时的降级；
- `policy.test.js` — 三层解析、逐字段合并、两种单位、换算、告警、overlay 文档规则；
- `engine.test.js` — 接缝注册、`inject` 继承、`Config` 必须自有、按目标切换、窗口换算、
  无窗口拒绝、`settings.yaml` 段存在时 profile 的 `models[]` 仍生效；
- `settings-file.test.js` — 补丁/settings 解析与即时编辑；
- `fallback.test.js`、`patch-file.test.js`、`settings.test.js`、`summary-prefix.test.js`、
  `unstated-threshold.test.js` — 摘要回退、补丁 entry 形状、settings 合并、摘要框架与
  未声明阈值告警；
- `client-policy.test.js` / `client.test.js` — 面板计算、双保留模式、高级抽屉、单位切换、供应商层、会话徽标、
  非法值拦截、内联 bundle 一致性、引擎上报行（双单位 token 优先）、预设接管行；
- `presets.test.js` — 预设接管的纯变换、`!!js` 节点、已接管、非隔离组、
  原版带 config、假 loader 只更新一次且幂等、树不稳定超时仍接管、`loader/patch-context`
  钩子在重新同步时重做替换、`reapply()`；
- `realm-deferral.test.js` — 宿主平面引擎对 realm 内策略引擎让路（且不测量）、原版/自身/
  无 ctx 不让路、品牌跨模块副本、runtime 的 `preset`/`presets`、接管事件触发重发布、
  原版 realm 触发一次 reapply。

## 支持的平台

测试套件在下面这些环境里**实际跑过并通过**，不是「应该能跑」：

| 平台 | 版本 | 结果 | 验证方式 |
|:--|:--|:--|:--|
| macOS | arm64 | ✅ 262/262 + 6/6 E2E | 本机全量 `npm test` 与隔离 DSH `0.4.0-rc.2` E2E（含 V4 冷读门禁，0.6.0） |
| Windows | 11 22631 x64 | ✅ 239/239 | 真机全量，桌面版运行时 node 24.21 + pnpm（0.5.18） |
| Linux | ubuntu-latest x64 | ✅ CI | GitHub Actions（Node 20 / 22） |

Windows 一行是 2026-11-25 才加上的：在那之前 CI 只跑 `ubuntu-latest`，
而用户主要在 Windows 上用。第一次在真机跑就抓出两个 Windows 独有的测试
失败（见 CHANGELOG）。现在 `.github/workflows/ci.yml` 里有一个
`windows-latest` 任务，这类问题不会再漏过去。

> 只列跑过测试的平台。没在这里出现 ≠ 不支持，只是还没人验证过 ——
> 如果你在别的平台跑通了，欢迎提 PR 把这一行补上。

## 端到端自测

单元测试里引擎和 meter 都是假的，只能证明策略解析对了。仓库里另有一层端到端验证：

```bash
npm run test:e2e      # 等价于 e2e/run.sh
```

它起一个**独立 `DSH_HOME`**、建临时 profile、从 npm（或工作树）装这个包，让一个假
provider 声明很大的 `contextWindow`、用**绝对 token 数**把门槛压到几轮对话就能跨过，
然后真的等 `gate=wait` 翻成 `gate=FIRE`。

断言不只看「压缩触发了没有」，还看 **`source=` 是哪一层**、`thresholdTokens` 是否等于
配置值、压缩后 `measured` 有没有真的落回门槛之下。细节见
[e2e/README.md](e2e/README.md)。

> 这一层在 0.5.9 抓到了三个单元测试测不出的 bug，其中两个是「诊断本身在撒谎」。
> 加场景的验收标准同样写在那份 README 里：**它必须在旧版本上会红**。

## 兼容与迁移

- DSH `0.4.0`（`engines.dsh`：`>=0.4.0-0 <0.4.1-0`）、Node.js 20+。如需在 DSH `0.2.x` / `0.3.x` 上使用，请安装 `0.5.25`。
- **0.5.0 从 `dsh-compaction-control` 改名。** entry id 保持不变：
  `compaction-control`（引擎）、`compaction-control-settings`（companion），以及
  `compaction-control:` 设置命名空间。把 profile/preset 里的 `name:` 改成
  `@magic6/dsh-compaction-policy-engine`（引擎行加 `/engine`）即可。
- 仍然是官方 `BasicCompactionEngine` 的子类，不需要改 `node_modules`。

## 反馈与支持

如果这个插件帮到了你，欢迎去 [GitHub 仓库](https://github.com/T-splines/dsh-compaction-policy-engine) 点个 ⭐ Star 支持一下；发现 bug 或有改进建议也欢迎直接开 issue —— 不用先确认是不是自己的配置问题，贴上来我们一起看：

- 🐞 **[Bug report](https://github.com/T-splines/dsh-compaction-policy-engine/issues/new?template=bug_report.yml)**
  —— 行为不对、崩溃、该 fallback 没 fallback、压缩触发异常。
- ❓ **[Config question](https://github.com/T-splines/dsh-compaction-policy-engine/issues/new?template=config_question.yml)**
  —— 能跑，但行为和配置不一致。

提 issue 时如果方便，附上这几样，通常当天就能定位：

1. 插件版本与 DSH 版本；
2. 操作系统（各平台的临时目录与路径拼接差异很大，别省）；
3. 原始的 `code` 和 `message`，不要转述；
4. 设置面板显示的生效值，以及它来自 `settings.yaml` 还是 profile patch。

安全相关问题请不要开公开 issue，按 [SECURITY.md](SECURITY.md) 私下报。

## 许可

MIT，见 [LICENSE](LICENSE)。
