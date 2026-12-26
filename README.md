# ⚡ DSH 渲染性能治理 (dsh-render-perf)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![DSH Web](https://img.shields.io/badge/DSH%20Web-0.2.1--rc.5-green.svg)](https://github.com/deepseek-ai/deepseek-harness)
[![DSH Desktop](https://img.shields.io/badge/DSH%20Desktop-0.3.0--rc.5-green.svg)](https://github.com/deepseek-ai/deepseek-harness)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-blue.svg)](https://www.typescriptlang.org/)
[![Bundled with tsdown](https://img.shields.io/badge/Bundler-tsdown%20(Rolldown)-orange.svg)](https://github.com/sxzz/tsdown)
[![Cordis Microkernel](https://img.shields.io/badge/Architecture-Cordis%20Fiber-purple.svg)](https://cordis.moe/)

**`dsh-render-perf`** 是专为 **DeepSeek Harness (DSH)** **Web 端**与**桌面端（DeepSeek Harness app）**打造的**公式渲染性能治理插件**。

它解决两个非常具体的痛点：

1. **公式密集的长会话（考研数学、论文推导、竞赛题解）每次点击切换都要卡上十几甚至几十秒**；
2. **流式输出期间公式不实时渲染**——回答一个字一个字输出时 `$...$` / `$$...$$` / `\(...\)` / `\[...\]`
   只能看到 LaTeX 源码，要等消息流结束才突然变成公式（v0.2.0 修复 Web 端，v0.3.0 适配桌面端）。

插件在**不修改 DSH 安装目录任何一个字节**的前提下，运行时给前端数学渲染函数注入结果缓存、
让流式增量解析器对齐完整解析器的数学扩展（Web 端拦截 `/assets/index-*.js`，桌面端拦截
`clientModules` 的 `/plugins/` 组合包），并把滚动视口外的消息块移出渲染流水线（Web 端）。

---

## 🔥 问题背景：不是浏览器卡，是每次都在重算

DSH Web 前端的 markdown 渲染器里，所有行内/块级公式都会调用同一个函数：

```js
function ks(t,r){let i;try{i=G4.renderToString(t,{displayMode:r,throwOnError:!0})}
 catch(s){try{i=G4.renderToString(t,{displayMode:r,strict:"ignore",throwOnError:!1})}
 catch{return u.jsx("span",{className:"katex-error",...})}}
 return[...new DOMParser().parseFromString(i,"text/html").body.childNodes].map(C8)}
```

每次调用都要完整走一遍：

1. **KaTeX 编译**：LaTeX 源码 → 语法树 → 布局 → HTML 字符串；
2. **DOMParser 解析**：HTML 字符串 → 真实 DOM 子树；
3. **递归转 React 元素**：每一个 DOM 节点都变成独立的 React element 对象（单个公式往往 70+ 个节点）。

而这个函数**没有任何缓存，也没有虚拟化**——整个前端 bundle 里 `content-visibility` 出现 0 次。

于是每次切换会话，就是把这棵公式 DOM 树从零重建一遍。

### 实测基线（真实会话，Chrome 151）

会话「高数1000题多代理刷题解析」：解压后 3.26 MB 文本，含 **1629 个块级公式 + 6484 个行内公式 = 8113 个 KaTeX 表达式**。

| 场景 | DOM 元素 | KaTeX 公式 | 主线程长任务 |
|---|---|---|---|
| 打开会话（首次） | 27,291 | 352 | **2006 ms** |
| 切走再切回（第 2 次） | 27,291 | 352 | **1832 ms** |
| 打开另一个较大会话 | 46,091 | 696 | 2330 + 1437 ms |

第二次与第一次几乎同耗时——**每次点击都在全量重建**。视图完整展开上万条公式时，就是 20~40 秒级别的冻结，以及随之飙升的 GPU 显存占用。

---

## ✨ 核心特性矩阵

### 1. 🧠 公式渲染结果缓存（治本 · host 端）

- 注册 `webServer` **exact 路由**拦截前端 JS 资产 `/assets/index-<hash>.js` 的响应，在**响应流中**为渲染函数注入缓存层；
- 缓存键 = `displayMode + LaTeX 源码`，**跨会话共享**，LRU 上限 20000 条；
- 命中时 **KaTeX 编译、DOMParser 解析、递归 React 元素构造三件事全部跳过**；
- 资产名从 `dist/index.html` **实时解析**，DSH 升级更换 hash 后自动适配。

### 2. ⚡ 流式输出实时公式渲染（v0.2.0 Web / v0.3.0 桌面端 · host 端）

- **问题**：流式输出时走增量 markdown 解析器（只重解析末尾若干顶层节点），
  但两端该解析器的工厂都只挂了 GFM 扩展，**漏挂了数学语法扩展与 math mdast 扩展**；
  于是流式期间 `$...$`、`$$...$$`、`\(...\)`、`\[...\]` 全部退化为普通文本，
  直到消息流结束切到完整解析器（Web：`qF`；桌面端：`parseGfmWithMath`）才产出 `math` / `inlineMath` 节点交给 KaTeX。
- **修复**：结构化定位「扩展列表为超集」的流式/完整解析器工厂对（不硬编码压缩名），
  把唯一一处增量解析器构造调用点的参数从流式工厂换成完整工厂：
  - **DSH Web 0.2.1-rc.5**：index bundle 中 `new LF(rw)` → `new LF(qF)`（等长替换 2 字符，经 `/assets/index-*.js` exact 路由注入）；
  - **DSH 桌面端 0.3.0-rc.5**（DeepSeek Harness app）：`@deepseek-ai/dsh-client-ui-primitives` 的
    `new IncrementalMarkdownParser(parseGfm)` → `new IncrementalMarkdownParser(parseGfmWithMath)`，
    经 `clientModules` 组合包 `/plugins/` 前缀路由注入。
- **效果**：流式期间与完成态使用**同一套数学扩展配置**，公式随输出实时渲染；
  不改流式解析器自身定义，`extractMarkdownPlainText` 等其它消费者不受影响；
- **范围**：不放开 ```` ```math ```` 围栏代码块的 `streaming` 守卫，流式期间仍按代码块显示，
  消息流结束后再渲染为公式（详见下方「已知边界」）。

### 3. 👁️ 视口外渲染跳过（降本 · Web 端）

- 对 `[data-chat-turn][data-chat-flow-key]` 应用 `content-visibility: auto` + `contain-intrinsic-size: auto 1200px`；
- 滚动视口外的 turn **不参与样式计算、布局、绘制与合成**，直接缓解 GPU 与显存压力；
- `contain-intrinsic-size` 用 `auto` 关键字记住上次实测尺寸，**滚动条零跳动**（实测 `scrollTop` 漂移 0 px）；
- 桌面端自带虚拟化滚动，本轮不注入该样式（见「已知边界」）。

### 4. 📊 设置中心实时诊断面板（client 端 · 仅 Web 0.2.x）

设置 → 插件 → 搜索 `render-perf` 即可展开，实时显示：

- 缓存命中次数 / 未命中次数（= 实际编译次数）/ 命中率
- 缓存条目 / 上限
- 视口外渲染跳过是否启用
- 当前页面公式数与 DOM 节点数

桌面端 0.3+ 的 `slots.register(options, component)` 是双参新接口，旧单参诊断面板不兼容，
客户端会检测并跳过注册（不阻断启动）。

**判读方法**：切换会话时 `misses` 不应增长，`hits` 持续增加即为缓存生效。也可在控制台直接读：

```js
__DSH_RENDER_PERF__   // { hits, misses, max, patched, mode, streamMath, cache }
```

其中 `streamMath: true` 表示流式实时公式渲染补丁也已同步生效（`false` 表示该子补丁失配，缓存补丁仍可用）。

### 5. 🛡️ Fail-safe 设计（绝不帮倒忙）

- 补丁采用**结构化锚点匹配**（函数名、参数名、结果变量、jsx 工厂名全部从原文捕获），对上游压缩变量名变化有较强容错；
- 任何一步匹配失败 → **原样返回未修改的产物** + 日志告警，页面行为等同未安装；
- 路由通过 `ctx.effect` 绑定插件 fiber，**卸载即净**；
- 提供自检脚本 `npm run verify`，随时确认当前 DSH 版本是否仍可注入。

### 6. 🔒 零侵入安装

- **不修改 `node_modules` 里任何文件**，只在 HTTP 响应流里做文章；
- Web 端可不写 profile patch、配合超级注入器热加载；桌面端在 profile 的 `cordis.patch.yml` 加入插件条目后重启 DeepSeek Harness 装配；
- 随插件卸载，一切回到原样。

---

## 📈 优化后实测

同一会话、同一测量口径（PerformanceObserver longtask）：

| 场景 | 优化前 | 优化后 | 变化 |
|---|---|---|---|
| **切走再切回（热，公式全命中缓存）** | 1832 ms | **455 ms** | **−75%** |
| 打开会话（冷 / 部分命中） | ~2000 ms | **535 ms** | **−73%** |
| 热切回时缓存 miss 增长 | — | **0** | 零重复编译 |
| JS 堆占用 | 110 MB | 72 MB | 下降 |

按 DOM 元素归一化：**每元素渲染成本 0.0671 ms → 0.0132 ms（约 5×）**。

### 正确性回归（全部通过）

| 检查项 | 结果 |
|---|---|
| `.katex` / `.katex-mathml` / `.katex-html` 数量 | 与基线一致 |
| MathML `<annotation>` 公式源码 | 完整保留 |
| 公式视觉渲染（积分号/根号/上下标/分数） | 一致 |
| 控制台 React key 警告 / 新增错误 | 无 |
| 滚动到顶后 `scrollTop` 漂移 | 0 px |
| 既有插件（公式点击复制 / render-guardian） | 不受影响 |

---

## 📦 安装与使用指南

### 方式一：使用 DSH 超级注入器（推荐 · 免重启热加载）

若您的 DSH 已经装载了 `dsh-super-injector`，可直接在终端或 Agent 中一键免重启热注入：

```powershell
# 1. 克隆仓库到本地目录
git clone https://github.com/wendou-chen/dsh-render-perf.git "D:/dsh-render-perf"
cd "D:/dsh-render-perf"

# 2. 安装依赖并编译产物（host + client 两端）
npm install
npm run build

# 3. 通过 DSH 工具执行热注入
dev_inject_plugin(dir: "D:/dsh-render-perf")
```

注入后**硬刷新一次浏览器页面**（`Ctrl+Shift+R`），使新资产与样式生效。

### 方式二：Profile 手动装配（Web 端 / 桌面端通用）

1. 在对应 Profile 的 `node_modules/@dsh-external/` 下建立 Windows Junction：

   ```powershell
   # Web 端（~/.dsh/profiles/web）
   cmd /c mklink /J "C:\Users\<YourUser>\.dsh\profiles\web\node_modules\@dsh-external\dsh-render-perf" "D:\dsh-render-perf"

   # 桌面端（DeepSeek Harness app，~/.dsh/profiles/desktop）
   cmd /c mklink /J "C:\Users\<YourUser>\.dsh\profiles\desktop\node_modules\@dsh-external\dsh-render-perf" "D:\dsh-render-perf"
   ```

2. 在对应 Profile 的 `cordis.patch.yml` 末尾追加（先备份原文件）：

   ```yaml
   - insert:
       - id: ext-render-perf
         name: '@dsh-external/dsh-render-perf'
   ```

   如需在 `package.json` 的 `dependencies` 中留档（可选）：

   ```json
   {
     "dependencies": {
       "@dsh-external/dsh-render-perf": "link:D:/dsh-render-perf"
     }
   }
   ```

3. 重启 DSH 服务（桌面端即重启 DeepSeek Harness app）即可生效。
   桌面端正常日志可见 `[dsh-render-perf] 已接管桌面端 /plugins/ 前缀路由`。

### 卸载

- **Web 端**：`dev_uninject_plugin(match: "dsh-render-perf")`，或从 `cordis.patch.yml` 删除 `ext-render-perf` 条目；卸载后刷新页面即回到原始未打补丁的前端。
- **桌面端**：从桌面 profile 的 `cordis.patch.yml` 删除 `ext-render-perf` 条目（可同时移除 Junction），重启 DeepSeek Harness。

---

## ⚙️ 配置项说明

| 字段 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `enabled` | `boolean` | `true` | 总开关，关闭时插件不注册任何路由与样式 |
| `distDir` | `string` | `''` | 手动指定 `dsh-web-frontend/dist` 目录；留空自动探测（进程入口推导 / 模块解析 / 常见全局路径） |
| `mode` | `'element' \| 'html'` | `element` | 补丁形态，见下 |

### 关于 `html` 模式（实测负优化，默认不启用）

`html` 模式把每个公式的子树交给 `dangerouslySetInnerHTML`，理论上省掉上百个 React 元素对象。**实测反而更慢**：

| 模式 | 热切回主线程长任务 |
|---|---|
| `element`（默认） | **455 ~ 601 ms** |
| `html` | 699 ~ 774 ms |

原因：数百次独立 `innerHTML` 赋值各自的解析与样式失效开销，超过了 React 批量建 DOM 的成本。该模式保留在代码中供不同 DSH 版本对比验证，默认不启用。

---

## 🔬 工作原理

### 补丁是怎么绕过安装目录进去的

`@deepseek-ai/dsh-host-webserver` 的路由匹配**先查 exact 路由表、再走 fallback**，而
`@deepseek-ai/dsh-host-frontend-static` 只占据 fallback seat。因此本插件注册一条 exact 路由：

```
GET /assets/index-<hash>.js
  → 读取原始产物（磁盘文件只读）
  → 应用补丁
  → 返回改写内容（cache-control: no-store，确保刷新即生效）
```

### 补丁一：公式渲染缓存（只包裹不重写）

在渲染函数体首部插入缓存查询，把结尾的 `return` 改成「写缓存后返回」：

```js
const __dshRPC = new Map(), __dshRPX = 20000, ...;

function ks(t, r) {
  const __dshRPK = (r ? 'D' : 'I') + t;          // 缓存键：displayMode + LaTeX
  const __dshRPH = __dshRPC.get(__dshRPK);
  if (__dshRPH !== void 0) { __dshRPS.hits++; return __dshRPH; }
  __dshRPS.misses++;

  /* ……原渲染逻辑与 KaTeX 错误分支原样保留…… */

  const __dshRPO = [...new DOMParser().parseFromString(i, "text/html").body.childNodes].map(C8);
  if (__dshRPC.size >= __dshRPX) __dshRPC.delete(__dshRPC.keys().next().value);
  __dshRPC.set(__dshRPK, __dshRPO);
  return __dshRPO;
}
```

### 补丁二：流式实时公式渲染（只换构造参数）

Web 0.2.1-rc.5 的 index bundle 里，流式解析器工厂与完整解析器工厂结构同构、扩展列表为前缀关系：

```js
// 流式：只有 GFM 扩展
function rw(e){return ew(s7(e,{extensions:[a7(),tw()],mdastExtensions:[l7()]}),e)}
// 完成态：GFM + 数学语法扩展 JF()/yb() + math mdast 扩展 $b()
function qF(e){return ew(s7(e,{extensions:[a7(),tw(),JF(),yb()],mdastExtensions:[l7(),$b()]}),e)}

// 流式增量解析器只调用 parse(text).children，两个工厂签名/返回完全同构
var vU = class { parser = new LF(rw); ... }   // 补丁前：流式期间没有 math 节点
var vU = class { parser = new LF(qF); ... }   // 补丁后：与完成态同一解析器
```

桌面端 0.3.0-rc.5 的 `@deepseek-ai/dsh-client-ui-primitives` 是同一结构的非压缩写法：

```js
function parseGfm(text){return recoverLocalImages(fromMarkdown(text,{extensions:[gfm(gfmOptions),cjkFriendlyStrong()],mdastExtensions:[gfmFromMarkdown(),windowsPathDestinations()]}),text)}
function parseGfmWithMath(text){return recoverLocalImages(fromMarkdown(text,{extensions:[gfm(gfmOptions),cjkFriendlyStrong(),math(text)],mdastExtensions:[gfmFromMarkdown(),mathFromMarkdown(),windowsPathDestinations()]}),text)}
// StreamingRenderer：parser = new IncrementalMarkdownParser(parseGfm)  → parseGfmWithMath
```

- 补丁按**结构锚点**扫描解析器工厂（`function NAME(ARG){return OUTER(INNER(ARG,{extensions:[...],mdastExtensions:[...]}),ARG)}`），
  严格校验 options 形态，要求完整工厂的 `extensions` 与 `mdastExtensions` 均为流式工厂的**多重子集**、
  总项数严格更多且完整候选唯一（`isListSubset`，不要求顺序，兼容 Web 0.2.x 的前缀形态与桌面端把 `mathFromMarkdown()` 插在中间的形态）；
- 只对唯一一处 `new <Class>(<流式工厂>)` 的括号内参数名做替换（等长替换，不改流式工厂定义）；
- 若 `new <Class>(<完整工厂>)` 已存在则视为幂等命中；锚点/配对/引用不满足时**原样返回**，
  `PatchResult` 通过 `streamApplied` / `streamReason` / `streamParser` / `fullParser` 留痕；
- 不改流式解析器自身定义：它还被 `extractMarkdownPlainText` 复用，纯文本转换不认识 `math` 节点会丢公式内容；
- 不触碰代码块渲染器的 `!streaming && lang==="math"` 守卫（```` ```math ```` 围栏流式期间仍按代码块显示）。

### 桌面端（dsh 0.3.x）是怎么接进去的

Electron 主进程按 `dsh-app://app/` 协议直出 `dsh-web-frontend/dist` 的 index 与 assets，
所以 Web 端的 `/assets/index-*.js` exact 路由在桌面端不生效。桌面端的客户端代码由
`dsh-client-modules`（服务名 `clientModules`）按 batch 组装成
`/plugins/??<id1>/client.js,<id2>/client.js&rev=<hash>` 组合包经 Host `webServer` 下发，
而 `webServer` 先匹配 exact、再按**最长前缀**匹配路由：

```
dsh-app://app/plugins/??...          （渲染器加载组合包）
  → Electron 转发到本地 Host webserver
  → 本插件注册的 prefix '/plugins/'（比内建 '/plugins' 长 1）优先命中
  → cm.fetchBundle(request) 取原始组合包
  → URL 解码含 dsh-client-ui-primitives/client.js 时才读取正文并 applyStreamMathPatch
  → 返回改写后的 Response（删除 content-length；cache-control 由桌面主进程强制 no-store）
```

- 仅当 `clientModules.graph().batches` 中存在含 `@deepseek-ai/dsh-client-ui-primitives` 的 batch 才注册路由；
- 其余 `/plugins/??...` 组合包原样委托 `fetchBundle`；补丁未命中/失败/异常时回退原样响应，绝不打断客户端加载；
- 桌面 Host 进程通过 `process.argv` 命中 `dsh-desktop-host/lib/index.js` 识别，此时不注册 Web 的 exact 资产路由、
  不调用 `tapIndex` 注入样式（避免干扰桌面端虚拟滚动）；
- `duplicate prefix route` 按幂等处理（live reload 重复 apply），路由通过 `inner.effect` 随插件 fiber 卸载释放。

### 为什么不做「让渲染进程常驻后台」

渲染进程**本来就是常驻的**；切换会话时销毁重建的是 React 组件树与 DOM，不是进程。所以正确方向是「别每次重算」+「视口外的别参与渲染」，而不是进程保活。

---

## 🧩 与 dsh-web-enhancements 的关系

**完全独立、零耦合、可叠加使用**，两者没有代码依赖：

| | [dsh-web-enhancements](https://github.com/wendou-chen/dsh-web-enhancements) | dsh-render-perf |
|---|---|---|
| 定位 | UI / 交互增强套件 | 渲染性能治理 |
| 形态 | client-only（DOM / Slot 注入） | host + client（HTTP 响应改写 + 样式注入） |
| 与 DSH 版本耦合度 | 低（走稳定 DOM 契约） | **高**（补丁锚定前端产物内部函数，需随版本适配） |
| 迭代节奏 | 跟随功能需求 | 跟随 DSH 前端渲染实现变化 |

之所以独立成库而**不并入增强套件**：补丁与 DSH 前端实现强绑定，需要独立的版本适配节奏与 fail-safe 策略；而增强套件走的是稳定 DOM 契约，两者生命周期完全不同。合并会让前者的版本适配牵动后者的发布。

两者同时安装没有任何冲突；`dsh-web-enhancements` 的公式点击复制、render-guardian 等特性在补丁生效后工作正常（已回归验证）。

---

## ⚠️ 已知边界

- **首次遇到的公式仍需编译一次**：缓存是进程内内存缓存，页面刷新后清空。刷新后第一次打开某会话会付一次编译成本（实测 535 ms），之后来回切换接近零编译。
- **跨会话切换仍要建 DOM**：缓存消除的是「编译」成本；React 在新挂载时仍要为新 fiber 创建 DOM 节点（剩余约 455 ms）。要进一步消除，需要前端源码级的 keep-alive 或虚拟化。
- **流式实时公式的未闭合中间态（v0.2.0）**：
  - **未闭合 `$$` 块**：解析器在 EOF 正常退出，`$$` 后一旦有内容就产出 `math` 节点；语法尚不完整时（如 `$$\n\frac{1}{`）
    KaTeX 走 lenient 回退会**短暂显示红字**，闭合后立即恢复为正常公式；
  - **未闭合同行 `$$x^2`**：`$$` 后同行内容被当作 fence meta，中间态 `math=""`（空显示），第二个 `$$` 出现后立刻变成 `math="x^2"`；
  - **未闭合 `$...$` / `\(...\)` / `\[...\]`**：tokenizer 在 EOF 走 fail 分支，不产出节点 → 保持源码文本，闭合瞬间变公式（不会红字）；
  - **```` ```math ```` 围栏代码块**：未放开 `streaming` 守卫，流式期间仍按代码块显示，消息流结束后才渲染为公式；
  - **单美元 `$` 边界**：`singleDollarTextMath` 默认开启（完成态既有行为），如 `$HOME`、`$5 到 $10` 会被判为行内数学，非本补丁引入；
  - **超长公式性能**：正在增长的公式每 token 触发一次 KaTeX 编译（缓存键随 LaTeX 变化），中间态条目受 20000 上限逐出；公式节点冻结后不再重渲染。
- **桌面端（DeepSeek Harness app，dsh 0.3.x）的适用边界**：
  - 流式实时公式渲染已通过 `clientModules` 的 `/plugins/` 前缀路由生效（`parseGfm → parseGfmWithMath`）；
  - **公式结果缓存补丁（a2）尚未适配桌面端**：桌面端渲染函数 `renderTexToReact` 写法不同（模板字面量 + `(0, react_jsx_runtime.jsx)`），
    不命中现有 `ks` 锚点，桌面端仅流式实时公式补丁生效；
  - **视口外渲染跳过样式未注入**：桌面端自带虚拟滚动，本轮不注入 `content-visibility` 规则；
  - **诊断面板不注册**：桌面端 0.3+ 的 `slots.register(options, component)` 为双参新接口，旧单参诊断面板不兼容而自动跳过（仅 Web 可用）；
  - **需要重启 DeepSeek Harness**：桌面 Host 是 Electron 子进程，新装或升级插件后需重启 app，不支持浏览器式热刷新；
  - **`dsh-render-perf` 需在桌面 profile 手动装配**（见上方安装指南方式二）。
- **DSH 升级后**：若上游改了渲染函数写法导致补丁失配，插件会告警并**原样返回未打补丁的产物**（页面正常，只是没有优化）。升级后建议跑一次自检：

  ```powershell
  node scripts/verify-patch.mjs --mode=element   # Web：element 模式（含流式补丁断言）
  node scripts/verify-patch.mjs --mode=html      # Web：html 模式
  ```

  自检输出需同时满足 `applied: true`、`stream: true`、`stream checks: leftoverRefs=0 fullRefs=1 streamDefKept=true`、
  `idempotent: true` 与 `stream idempotent: true`，退出码 0 才算通过（1=补丁未应用/流式断言失败，2=未探测到 bundle）。
  桌面端组合包可用 `applyStreamMathPatch` 单独校验（见 `research/probes/probe_desktop_stream_patch.mjs`）。

- **本插件是运行时补丁，不是官方方案**：上游若在 `ks()` 层实现缓存或改用虚拟滚动，本插件即可退役。如果你在用 DSH，欢迎顺手给上游提一个 issue。

---

## 📂 目录结构

```
dsh-render-perf/
├── LICENSE                   # MIT
├── CHANGELOG.md              # Keep a Changelog
├── README.md
├── package.json              # 模块元数据与 Peer 依赖声明
├── tsdown.config.ts          # 基于 Rolldown 的客户端打包配置 (window.__ModuleLoader__)
├── tsconfig.json             # TypeScript 编译配置 (ES2023 / NodeNext)
├── scripts/
│   └── verify-patch.mjs      # 补丁自检：缓存补丁 + 流式补丁断言 + 幂等校验
├── research/
│   └── probes/               # 诊断/验收探针（不随插件发布）
└── src/
    ├── index.ts              # Host 侧入口：Web 资产 exact 路由 + 桌面端 clientModules /plugins/ 前缀路由 + Config 契约
    ├── patch.ts              # 补丁引擎：公式缓存 + 流式实时公式渲染 + element/html 双模式 + fail-safe
    ├── styles.ts             # 视口渲染跳过样式与 index.html 幂等注入（Web）
    └── client/
        └── index.ts          # Client 侧：设置中心「渲染性能」诊断面板（Web 0.2.x；桌面 0.3+ 自动跳过）
```

---

## 📄 License

[MIT](LICENSE) © 2026 wendou-chen

> DSH (DeepSeek Harness) 是 DeepSeek 的开源项目。本插件为第三方社区增强，与 DeepSeek 官方无隶属关系。
