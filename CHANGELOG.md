# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
