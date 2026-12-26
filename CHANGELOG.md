# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.3.0] - 2026-12-27

### Added

- **DeepSeek Harness 桌面端（dsh 0.3.0-rc.5）流式实时公式渲染**：桌面端流式输出期间
  `$$...$$`（含块级与同行）、`$...$`、`\(...\)`、`\[...\]` 随 token 实时渲染，不再等消息流结束。
- **桌面端适配 host 端路由**：桌面 Host 进程不再尝试注册 Web 的 `/assets/index-*.js` exact 路由
  与 `tapIndex` 样式，改为检测桌面 Host 进程后走 `clientModules` 组合包拦截路径。

### 根因（Diagnosis · 桌面端 0.3.0-rc.5）

- 桌面端前端不是单个 `/assets/index-*.js`，而是 Electron 主进程按 `dsh-app://app/` 协议直出
  `dsh-web-frontend/dist`；客户端代码由 `dsh-client-modules` 以 `/plugins/??<id>/client.js,...,&rev=<hash>`
  组合包经 Host 的 `webServer` 下发。
- 公式渲染器位于组合包内的 `@deepseek-ai/dsh-client-ui-primitives`（`lib/client.js`）：
  - `parseGfm(text)`：`extensions: [gfm(gfmOptions), cjkFriendlyStrong()]`，
    `mdastExtensions: [gfmFromMarkdown(), windowsPathDestinations()]`；
  - `parseGfmWithMath(text)`：在 `extensions` 追加 `math(text)`、在 `mdastExtensions` **中间插入**
    `mathFromMarkdown()`；
  - `StreamingRenderer` 内唯一一处 `new IncrementalMarkdownParser(parseGfm)` —— 流式期间漏挂数学扩展，
    所以公式退化为纯文本；`renderSettled` 用 `parseGfmWithMath`；`extractMarkdownPlainText` 用 `parseGfm`。
- Web 0.2.x 的 `mdastExtensions` 是前缀包含（`[l7()]` ⊂ `[l7(), $b()]`），桌面端 0.3.x 的
  `mathFromMarkdown()` 插在中间（`[gfmFromMarkdown(), windowsPathDestinations()]` →
  `[gfmFromMarkdown(), mathFromMarkdown(), windowsPathDestinations()]`），旧的「逐项前缀」配对规则会漏配。

### 实现（Implementation）

- **`src/patch.ts`**：
  - 工厂配对由「逐项前缀」放宽为「多重子集 + 总项数严格更多」（`isListSubset`，按出现次数计数），
    同时兼容 Web 0.2.x 前缀形态与桌面端 0.3.x 中间插入形态；其余锚点、fail-safe 与幂等规则不变。
  - 仍不硬编码压缩名；桌面端 `parseGfm` / `parseGfmWithMath` / `IncrementalMarkdownParser` 均从原文捕获。
- **`src/index.ts`**：
  - 新增 `isDesktopHostProcess()`（`process.argv` 匹配 `dsh-desktop-host/lib/index.js`）与
    `installDesktopClientPatch(ctx, logger)`：
    - `ctx.inject(['clientModules'])`，读取 `cm.graph().batches`，仅当某 batch 含
      `@deepseek-ai/dsh-client-ui-primitives` 时启用；
    - 注册 `inner.webServer.register({ kind: 'prefix', path: '/plugins/', auth: 'anonymous', resource })`：
      `webServer` 最长前缀优先，`/plugins/` 比内建 `/plugins` 更具体，可抢占 `dsh-app://app/plugins/??...` 转发到
      Host 的请求；
    - `resource` 先 `cm.fetchBundle(request)` 拿原响应；仅当 `decodeURIComponent(request.url)` 含
      `dsh-client-ui-primitives/client.js` 时读取文本并 `applyStreamMathPatch`；改写成功返回新 Response
      （删除 `content-length`），未命中/失败/异常原样返回文本，其他组合包直接委托原响应；
    - `duplicate prefix route` 视为已接管（幂等），`inner.effect` 卸载时释放路由并复位模块级守卫；
    - 桌面模式跳过 Web 的 exact 资产路由与 `tapIndex` 样式注入，不触碰桌面虚拟滚动。
- **`src/client/index.ts`**：桌面端 0.3+ 的 `slots.register(options, component)` 为双参新接口，
  诊断面板按旧单参接口编写不兼容；增加能力检测与异常兜底，不兼容时跳过注册，不阻断客户端启动。
- **`package.json`**：版本 `0.2.0` → `0.3.0`；`engines.dsh` 由 `>=0.2.1-rc.2 <0.3.0` 放宽为
  `>=0.2.1-rc.2 <0.4.0`（避免 0.3.0-rc.5 被兼容性门禁跳过）。
- **自检探针**（`research/`，不随仓库分发）：`probe_desktop_stream_patch.mjs` 覆盖真实 primitives
  client 与 17MB 组合包模拟、改名合成、node --check、幂等与反例。

### Verified (desktop 0.3.0-rc.5 / web 0.2.1-rc.5)

- `probe_desktop_stream_patch.mjs`：17/17 PASS（`parseGfm → parseGfmWithMath`、`new IncrementalMarkdownParser(parseGfmWithMath)`
  恰 1 处、旧引用 0 处、语法通过、幂等字节不变、改名合成命中、删完整工厂反例原样返回）。
- `probe_stream_patch_verify.mjs`：31/31 PASS（Web 0.2.1-rc.5 真实 bundle 与 6 类反例）。
- `node scripts/verify-patch.mjs --mode=element`：Web 补丁仍通过（`applied=true`、`streamApplied=true`、幂等）。
- **桌面端实机装配与真机验收（2026-12-27，dsh 0.3.0-rc.5 / DeepSeek Harness app）**：
  - 桌面 profile 建立 Junction + `cordis.patch.yml` 追加 `ext-render-perf` 后重启 DeepSeek Harness；
  - CDP 回读 `window.__DSH_BOOT__` 的 57 项 application batch，`fetch('dsh-app://app/' + batch.url)`
    组合包 6,659,867 字节：`new IncrementalMarkdownParser(parseGfmWithMath)` 存在、
    `new IncrementalMarkdownParser(parseGfm)` 不存在，`parseGfm` / `parseGfmWithMath` 定义均保留；
  - 在 Coding_tools 新建会话发送含 `$...$`、`\(...\)`、`$$...$$`、`\[...\]` 的提示，真实模型流式回答：
    30ms 采样 261 条，streaming 期间 146 条样本，其中 10 条 streaming 中 `.katex > 0`（最大 9 个公式同时在渲染），
    首条 `.katex` 出现在 streaming 开始后约 4.2s（t=7728ms，streaming t=3520ms 起），
    全程 `.katex-error` 0、console error 0；
  - 流式截图 `tests/proofs/desktop_stream_20261227-025357_1_live.png` 显示「深度求索中，用时 7 秒…」
    时行内与块级公式已渲染、正文仍在流出（本地证据目录不随仓库分发）。

### 已知边界（Known boundaries）

- **桌面端仅流式实时公式补丁生效**：桌面端公式渲染函数（`renderTexToReact`）形态与 Web 的 `ks`
  不同（模板字面量 + `(0, react_jsx_runtime.jsx)`），**公式结果缓存补丁（a2）在桌面端未适配**；
  若强行套用会被锚点校验拒绝并原样返回。
- **桌面端视口外渲染跳过样式未注入**：桌面端滚动体系自带虚拟化，本轮不注入 `content-visibility` 规则。
- **桌面端诊断面板跳过注册**：0.3+ `slots.register` 为双参新接口，旧单参诊断面板不兼容（仅 Web 可用）。
- **桌面端需重启生效**：桌面 Host 为 Electron 子进程，新插件需重启 DeepSeek Harness 后装配；
  不依赖 `dev_inject_plugin`（该工具面向 Web Host）。
- **```math 围栏守卫不变**：两端流式期间仍按代码块显示，消息流结束后再渲染为公式。

## [0.2.0] - 2026-12-26

### Added

- **流式输出实时公式渲染（host 端，dsh 0.2.1-rc.5）**：DSH Web 流式回答期间即可渲染
  `$$...$$`（含块级与同行）、`$...$`、`\(...\)`、`\[...\]`，不再等消息流结束才显示公式。

### 根因（Diagnosis）

- 流式期间 `primitives.MarkdownText` 走增量 markdown 解析器（`LF` 只重解析末尾 2 个顶层节点），
  但其解析器工厂只挂了 GFM 语法扩展 + GFM mdast 扩展，**漏挂了数学语法扩展与 math mdast 扩展**，
  导致 `$...$`、`$$...$$`、`\(...\)`、`\[...\]` 全部退化为普通文本；
  直到 `streaming=false` 切到完整解析器（挂齐 `JF()` / `yb()` 语法扩展 + `$b()` mdast 扩展）
  才产出 `math` / `inlineMath` 节点交给 KaTeX 渲染。
- 数学节点渲染分支本身没有 `streaming` 守卫；唯一另一处 `!r.streaming && n==="math"` 守卫在
  代码块渲染器 `iU`，只管 ```` ```math ```` 围栏代码块，与 `$`/`\(`/`\[` 无关。

### 实现（Implementation）

- `src/patch.ts` 新增 `applyStreamMathPatch(source)`（并在 `applyPatch` 缓存补丁之后串接）：
  - **结构锚点**：扫描 `function NAME(ARG){return OUTER(INNER(ARG,{extensions:[...],mdastExtensions:[...]}),ARG)}`
    形态的解析器工厂，options 需满足严格简单形态（无嵌套花括号）；
  - **配对**：要求同 `inner`/`outer`、完整工厂的 extensions 长度严格更长、两列表均逐项前缀，
    且完整候选恰好 1 个；否则跳过（`stream-parser-pair-not-found`）；
  - **调用点**：只对 `new <Class>(<流式工厂>)` 恰好 1 处做编辑，仅把括号内参数名替换为完整工厂名
    （当前 bundle：`new LF(rw)` → `new LF(qF)`，等长替换，偏移 848203）；0 处且已存在
    `new <Class>(<完整工厂>)` 视为幂等命中；>1 处不修改（`stream-parser-ref-ambiguous`）；
  - **不硬编码压缩名**：`rw`/`qF`/`LF`/`JF` 等均从原文捕获，补丁逻辑不含这些字面量；
  - **不改流式解析器自身定义**：`rw` 还被 `SU`/`extractMarkdownPlainText` 复用，
    其纯文本转换不认识 math 节点会丢公式；只改增量解析器的构造参数，流式态 AST 与完成态一致。
- **未放开 `iU` 的 streaming 守卫**：```` ```math ```` 围栏代码块在流式期间仍按代码块显示，
  消息流结束后再渲染为公式（与 DSH 既有意图一致，避免围栏代码每 token 重编 KaTeX）。
- **fail-safe**：锚点不匹配/配对不唯一/引用多处/options 形态变化时原样返回（`code` 与入参逐字节相同），
  缓存补丁保持可用；`PatchResult` 新增 `streamApplied` / `streamReason` / `streamParser` / `fullParser`。
- **诊断**：`__DSH_RENDER_PERF__` 统计对象新增 `streamMath: true|false`（不破坏原有
  `hits/misses/max/patched/mode/cache` 与设置面板）；`src/index.ts` 注入日志增加流式命中信息。
- **自检**：`scripts/verify-patch.mjs` 增加流式补丁断言（原调用点 0 处、新调用点恰 1 处、
  流式工厂定义原样、字节增量、二次 apply 幂等），退出码含义保持不变（0=全部成功且幂等 / 1=失败 / 2=未探测到 bundle）。
- `package.json` 版本号 `0.1.1` → `0.2.0`；README 增补流式实时公式渲染说明与边界。

### 已知边界（Known boundaries）

- **未闭合 `$$` 块**：micromark 在 EOF 时正常退出，输出 `$$` 后一旦有内容就产出 `math` 节点并调用 KaTeX；
  不完整语法（如 `$$\n\frac{1}{`）会经 `a2` 的 lenient 回退短暂显示红字，闭合后立即恢复正常公式。
- **未闭合同行 `$$x^2`**：`$$` 后同行内容被当作 math fence meta，中间态 `math=""`（空显示），第二个 `$$` 出现后立刻变 `math="x^2"`。
- **未闭合 `$...$` / `\(...\)` / `\[...\]`**：tokenizer 在 EOF 走 fail 分支，不产出节点 → 保持源码文本，闭合瞬间变公式（不会红字）。
- **单美元误判**：`singleDollarTextMath` 默认开启（完成态既有行为），如 `$HOME`、`$5 到 $10` 会被判为行内数学；非本补丁引入。
- **性能**：正在增长的公式每 token 触发一次 KaTeX 编译（缓存键随 LaTeX 变化），中间态条目受 20000 上限逐出；冻结后的公式不再重渲染。
- **桌面端不适用**：Electron 走自定义协议不经 webserver，本补丁仍仅 Web 生效。

### Verified (dsh 0.2.1-rc.5)

- `node scripts/verify-patch.mjs --mode=element` 与默认 `--mode=html` 均退出 0：
  `applied=true`、`streamApplied=true`（`rw -> qF`）、`leftoverRefs=0`、`fullRefs=1`、`streamDefKept=true`，
  二次 apply 字节不变且流式报告 `stream-parser-already-patched`。
- `research/probes/probe_stream_patch_verify.mjs`：31/31 PASS（真实 bundle 输出 `node --check` 通过、
  改名合成 bundle 命中、6 类反例 fail-safe 且字节不变、`src/patch.ts` 无硬编码压缩名）。

## [0.1.1] - 2026-11-03

### Fixed
- DSH 0.2.1-rc.5（patchReload=live）同一条 insert 被 apply 两次：第二次注册 exact 资产路由抛 "webserver: duplicate exact route"，导致整条插件启动失败。改为同步注册 + 模块级幂等守卫，重复 apply 直接复用首个路由。
- 新增 engines.dsh: ">=0.2.1-rc.2 <0.3.0"，避免 rc.3+ 兼容性门禁跳过。

### Verified (rc.5)
- 前端 bundle 补丁命中 a2 函数，资产响应含 __DSH_RENDER_PERF__；打开公式密集会话 miss=410，切走再切回 miss +0、hit +888（零重复编译）。
- 边界：Desktop 走 dsh-app:// 自定义协议、不经 webserver，本插件缓存仅在 Web 生效；桌面端请用 dsh-web-enhancements 的「长会话渲染优化」（content-visibility）。

## [0.1.0] - 2026-09-16

### Added

- **公式渲染结果缓存（host 端，不修改 DSH 安装目录）**：注册 `webServer` exact 路由拦截
  `/assets/index-<hash>.js` 响应，在响应流中为数学渲染函数注入 `(displayMode, LaTeX) → React 元素数组`
  的 LRU 缓存（上限 20000 条）。命中时跳过 KaTeX 编译、DOMParser 解析与递归 React 元素构造。
- **视口外渲染跳过（client 端样式 / host 端 tapIndex 注入）**：对 `[data-chat-turn][data-chat-flow-key]`
  应用 `content-visibility: auto` + `contain-intrinsic-size: auto 1200px`，让滚动视口外的 turn
  不参与样式计算、布局、绘制与合成。
- **设置中心诊断面板**：实时显示缓存命中/未命中次数、命中率、缓存条目、视口跳过状态与当前页面规模。
- **补丁自检脚本** `scripts/verify-patch.mjs`：对真实前端 bundle 应用补丁并做幂等与语法校验。
- **fail-safe 设计**：补丁锚点匹配失败时原样返回未修改产物并在日志告警，页面行为等同未安装。

### Performance

实测会话「公式密集型长会话」（34,414 DOM 元素 / 502 个 KaTeX 表达式，
Chrome 151 / PerformanceObserver longtask）：

| 场景 | 优化前 | 优化后 | 变化 |
|---|---|---|---|
| 切走再切回（热，公式全命中缓存） | 1832 ms | 455 ms | −75% |
| 打开会话（冷 / 部分命中） | ~2000 ms | 535 ms | −73% |
| 热切回时缓存 miss 增长 | — | 0 | 零重复编译 |
| JS 堆 | 110 MB | 72 MB | 下降 |

按 DOM 元素归一化：每元素渲染成本 0.0671 ms → 0.0132 ms（约 5×）。

### Notes

- 补丁模式默认为 `element`（缓存 React 元素数组）。另提供 `html` 模式
  （缓存 HTML 字符串 + `dangerouslySetInnerHTML`），实测**更慢**（699~774 ms），
  已在代码中保留但默认不启用。
- 跨会话切换时 React 仍需为新挂载的 fiber 创建 DOM 节点（剩余约 455 ms），
  要进一步消除需要前端源码级的 keep-alive 或虚拟化。
- Electron 桌面端走 `file://` 协议，不经 webserver，本插件不适用。
