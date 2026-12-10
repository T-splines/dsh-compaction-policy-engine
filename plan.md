# plan — 开发路线与阶段计划

## 当前路线图（2026-12-06 更新）

### 阶段 A：v0.5.20（✅ 已发版并三方验绿）
- [x] `publish.yml` OIDC 探测安全加固（三仓库逐字同步，不打印 token 正文）
- [x] 设置页卡片（`settings.models.footer`）重构与校验/徽标修复（`.ccWrap.cccCard` 作用域隔离、暗色主按钮反色、2×2 网格、回退链卡片、脏状态栏、`maxTokens`/`headroomTokens` 校验）
- [x] 会话徽标弹层（`conversation.session.header.utilities`）浅色对比度与高度上限修复
- [x] 全 UI 视觉回归闭环（`npm run test:ui` / `npm run test:ui:watch`），覆盖暗/浅双主题与复杂回退链状态
- [x] 执行 `release-preflight.sh` 与 `release-ship.sh` 发布 `v0.5.20`（npm + GitHub Release 三方验绿）

### 阶段 B：v0.5.21（✅ 已发版并三方验绿）
- [x] P0-1：`lib/index.js` `compactNow` 补齐 `return await this.compactNowWithRetention(...)`
- [x] P0-2：`lib/index.js` `keepFromIdx === undefined` 时直接返回 `null`，避免退回 `super.compactNow`（`retain = 0`）
- [x] P0-3：`lib/index.js` 通过 `buildParentConfig()` + 单次调用 `receiver` 消除共享可变 `this.config` 并发竞态，并修复 `retainTokensForManual` 按目标解析（经 `toBasicConfig`）
- [x] P0-4：`lib/settings-file.js` 修复简易 YAML 解析器把行内 `[]`/`{}` 当字符串的问题
- [x] P0-5：`lib/index.js` 分离 `_fileSectionOrigin` 与 `_fileOrigin` 并引入 `_policyEpoch`，修复二次重载丢失 `settings.yaml` 及 1 秒轮询 `_patchEntry` 覆盖 `livePolicy`
- [x] 补齐 6 条回归单测，`npm test` 248/248 全绿
- [x] 执行 `release-ship.sh . --yes` 发布 `v0.5.21`

---

## 历史计划归档：预设接管（✅ 已完成，已于 v0.5.18 落地）

> 2026-12-01。背景：web/desktop 的四个内置预设（cordis / minimal / ptc / standard）各自声明
> `isolate: { compaction: true }` 的 compaction 组，里面是原版 `compaction-basic`；
> web-app 补丁又停用了宿主平面的 `command-compact` 与 `tool-result-pruner`。
> 结果：预设会话里自动压缩走宿主平面策略引擎（`agent/pre-step` 冒泡），`/compact` 却走
> realm 里的原版引擎（0.16 / 65536、无回退链），且宿主平面没有剪枝器 → 剪枝被跳过。

## 方案：启动时就地替换预设组里的引擎行（不落盘、不快照）

- 注册表对重复 id 抛错、定义不可变、没有"改定义"API；按 id 覆盖 `preset-*` 行只能整体替换
  `config.plugins`（快照，上游一改就漂移）——所以不走声明式覆盖。
- 新增宿主平面行 `compaction-control-presets`（`lib/presets.js`）：等 profile 树稳定后，遍历
  loader 里所有 `@deepseek-ai/dsh-agent-preset` 行，递归找 `isolate.compaction === true` 的组，
  把 `name === '@deepseek-ai/dsh-compaction-basic'` 的子行换成
  `{ id: compaction-control, name: '@magic6/dsh-compaction-policy-engine/engine' }`，
  经 `entry.update({ config })` 走 loader 自己的更新路径 → `AgentPreset` 没有
  `internal/update` 钩子 → `fiber.restart()` → 注销旧修订、注册新修订。
  注册表 / 挂载树 / 配置编辑器三者一致；每次启动按**已安装**的预设重新推导。
- **重新同步冲不掉（实现中发现）**：任何设置保存都会让 include 行用 bundle + patch 文件重新合成并更新
  每个条目（journal 先回放、文件落盘后被 reconcile 清掉），一次性内存改动必被打回原版。接管行在 root 上
  监听 loader 的 `loader/patch-context` waterfall，在预设行重启前重做替换；宿主平面引擎若仍遇到跑原版
  的预设 realm，触发 `reapply()` 并告警一次。
- 退出方式：profile patch 里 `- id: compaction-control-presets / disabled: true`。
- 已是本引擎（用户装了 examples/standard-with-policy）→ 跳过；没有 compaction 组 → 跳过；
  原版行带 `config` → 不搬运（策略文档为准）但打一行说明。
- 引擎侧：宿主平面实例在 `compactIfNeeded` / `compactPressure` 里检测
  `agent.ctx.get('compaction')` 是否为 realm 内的策略引擎（`Symbol.for` 品牌标记，跨模块副本安全），
  是则让路（返回 null）——同一步只有一个引擎行动，溢出重试次数不被翻倍。
- runtime 单元格新增 `presets: string[]`（已接管的预设 id），卡片与弹层显示"预设接管"。

## 验收

- [x] 单元：`takeOverPlugins` 对 rc.5 四种预设形状（standard 带 pruner、minimal 不带）、已接管、
      无组、原版带 config；`takeOverPresets` 用假 loader 验证 update 只发生在需要时、二次运行幂等。
- [x] 单元：让路守卫（realm 内是本引擎 → 宿主平面实例 `compactIfNeeded` 返回 null 且不量上下文）。
- [x] 单元：runtime `presets` 字段；客户端"预设接管"行。
- [x] 真实宿主（隔离 `dsh web`，临时 DSH_HOME，工作树插件；**并做一次设置保存（点掉预览版说明）后再测**）：日志出现
      `presets: standard taken-over`；标准会话里 `/compact` 由策略引擎处理（日志 FIRED/手动行带
      threshold=策略值、fallback 链），自动压缩每步只有一条 `[compact-debug]`。
- [x] e2e（headless）两场景不受影响（headless 无预设 → no-presets）。
- [x] 热生效在真实宿主里量过：卡片改 12000→9000、保存，同进程下一步门限即 9000tok，realm 引擎重注册也带新值。
