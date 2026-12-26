/**
 * DSH Web 前端运行时补丁 —— 纯字符串变换，无副作用。
 *
 * 补丁一：公式渲染缓存（实测 2026-09-15，dsh 0.1.6-alpha.1）
 *   web-frontend 的 bundle 中，markdown 的 math/inlineMath 节点会调用
 *     function ks(t,r){ let i; try{ i = G4.renderToString(t,{displayMode:r,throwOnError:true}) } ... }
 *   每次调用都要走「KaTeX 编译 → DOMParser 解析 HTML → 递归把每个 DOM 节点
 *   转成 React 元素」。该函数无任何缓存，因此会话切换时整棵公式树被重建：
 *   实测「高数1000题多代理刷题解析 (1)」切走再切回耗时 1832ms（首次 2006ms）。
 *
 *   - 缓存：按 (displayMode, latex) 记住渲染结果，避免重复编译；
 *   - 批量建 DOM（html 模式）：把「递归 createElement 出上百个 React 元素」换成
 *     「一个 <span style="display:contents" dangerouslySetInnerHTML>」。
 *
 * 补丁二：流式输出实时公式渲染（实测 2026-12-26，dsh 0.2.1-rc.5 / 桌面端 0.3.0-rc.5）
 *   Web 0.2.1-rc.5 的 index bundle 与桌面端 0.3.0-rc.5 的 primitives client.js
 *   都存在同一结构：流式解析器工厂缺数学扩展、完成态解析器工厂齐全。
 *   流式输出时前端改用增量 markdown 解析器，只重解析末尾若干顶层节点；
 *   但它的解析器工厂只挂了 GFM 扩展，漏挂了数学语法扩展与 math mdast 扩展，
 *   导致流式期间 $...$ / $$...$$ / \(...\) / \[...\] 全部退化为纯文本，
 *   直到消息流结束切到完整解析器才渲染公式。
 *
 *   本补丁不改流式解析器自身的定义（它还被 extractMarkdownPlainText 复用，
 *   纯文本转换不认识 math 节点会丢公式），而是结构化定位「扩展列表为超集」
 *   的两个同构解析器工厂（流式 → 完整），把唯一一处
 *   `new 增量解析器(流式工厂)` 调用点的参数替换为完整工厂。
 *   只替换括号内的参数名，流式 AST 与完成态完全一致。
 *   （Web 0.2.x 是前缀包含；桌面端 0.3.x 的 mdastExtensions 是中间插入的
 *    超集，故用多重子集判断而非前缀判断。）
 *
 *   不放开 ```math 围栏代码块的 streaming 守卫（流式期间仍按代码块显示）。
 *
 * 所有补丁只做最小改写：函数名/参数名/结果变量/jsx 工厂名/解析器名全部从原文捕获，
 * 任何一步匹配失败都原样返回，绝不产出半截代码。
 */

/** 幂等标记：出现在 bundle 中即视为已打过补丁。 */
export const PATCH_MARKER = '__DSH_RENDER_PERF__'

/** 补丁模式：element = 缓存 React 元素数组（实测最快）；html = 缓存 HTML + 批量建 DOM。 */
export type PatchMode = 'html' | 'element'

/** 补丁选项。 */
export interface PatchOptions {
  /** 默认 element（实测 483ms vs html 模式 699~774ms）；html 为可选变体。 */
  mode?: PatchMode
}

/** 补丁结果。 */
export interface PatchResult {
  /** 最终要发给浏览器的代码（失败时等于入参）。 */
  code: string
  /** 是否处于「已打补丁」状态（含本来就打过的幂等命中）。 */
  applied: boolean
  /** 未应用时的原因，用于日志诊断。 */
  reason?: string
  /** 命中的函数名，便于排查上游改名。 */
  functionName?: string
  /** 实际采用的模式。 */
  mode?: PatchMode
  /** 流式实时公式渲染补丁是否生效（含幂等命中）；缓存补丁失败时不设置。 */
  streamApplied?: boolean
  /** 流式补丁的说明/失败原因，用于日志诊断。 */
  streamReason?: StreamPatchReason
  /** 被重定向的流式解析器工厂名（从原文捕获，便于排查上游改名）。 */
  streamParser?: string
  /** 重定向到的完整解析器工厂名（从原文捕获）。 */
  fullParser?: string
}

/**
 * 顶层声明：缓存表 + 上限 + wrapper 样式常量 + 浏览器侧统计对象。
 * @param mode - 实际采用的模式（写入统计对象便于诊断）。
 * @param streamMath - 流式实时公式渲染补丁是否同步生效。
 * @returns 顶层声明源码。
 */
function declaration(mode: PatchMode, streamMath: boolean): string {
  return 'const __dshRPC=new Map(),__dshRPX=20000,__dshRPStyle={display:"contents"},' +
    '__dshRPS={hits:0,misses:0,max:20000,patched:true,mode:"' + mode + '",streamMath:' +
    (streamMath ? 'true' : 'false') + '};' +
    'globalThis.' + PATCH_MARKER + '=__dshRPS;__dshRPS.cache=__dshRPC;\n'
}

/**
 * 函数体首部的缓存查询语句。
 * @param argLatex - 原函数第一个参数（LaTeX 源码）。
 * @param argDisplay - 原函数第二个参数（是否 displayMode）。
 * @param jsxFactory - 原文中的 jsx 工厂变量名。
 * @param mode - 补丁模式。
 * @returns 注入源码。
 */
function headCode(argLatex: string, argDisplay: string, jsxFactory: string, mode: PatchMode): string {
  const key = 'const __dshRPK=(' + argDisplay + "?'D':'I')+" + argLatex + ',__dshRPH=__dshRPC.get(__dshRPK);'
  if (mode === 'html') {
    return key + 'if(__dshRPH!==void 0){__dshRPS.hits++;return ' + jsxFactory +
      '.jsx("span",{style:__dshRPStyle,dangerouslySetInnerHTML:{__html:__dshRPH}})}__dshRPS.misses++;'
  }
  return key + 'if(__dshRPH!==void 0){__dshRPS.hits++;return __dshRPH}__dshRPS.misses++;'
}

/**
 * 结尾 return 的替换文本（同时负责写缓存）。
 * @param varHtml - 原函数中承载 renderToString 结果的变量名。
 * @param mapper - 原函数中把 DOM 节点递归转成 React 元素的转换器名。
 * @param jsxFactory - 原文中的 jsx 工厂变量名。
 * @param mode - 补丁模式。
 * @returns 替换源码（含结尾 `}`）。
 */
function tailCode(varHtml: string, mapper: string, jsxFactory: string, mode: PatchMode): string {
  const evict = 'if(__dshRPC.size>=__dshRPX)__dshRPC.delete(__dshRPC.keys().next().value);'
  if (mode === 'html') {
    return evict + '__dshRPC.set(__dshRPK,' + varHtml + ');return ' + jsxFactory +
      '.jsx("span",{style:__dshRPStyle,dangerouslySetInnerHTML:{__html:' + varHtml + '}})}'
  }
  return 'const __dshRPO=[...new DOMParser().parseFromString(' + varHtml + ',"text/html").body.childNodes].map(' + mapper + ');' +
    evict + '__dshRPC.set(__dshRPK,__dshRPO);return __dshRPO}'
}

/**
 * 函数头锚点：function 名(参数A,参数B){
 * 捕获组：1=函数名 2=参数A(LaTeX) 3=参数B(display)
 */
const FUNC_RE = /function\s+([A-Za-z_$][\w$]*)\(([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*)\)\{/g

/**
 * 函数体特征锚点（紧跟在 `{` 之后）：let 变量;try{变量=KaTeX对象.renderToString(
 * 用于在众多同形态函数中确认「就是数学渲染函数」。
 */
const BODY_RE = /^let\s+([A-Za-z_$][\w$]*);try\{\1=([A-Za-z_$][\w$]*)\.renderToString\(/

/** 结尾锚点：return[...new DOMParser().parseFromString(<var>,"text/html").body.childNodes].map(<mapper>)} */
const TAIL_RE = /return\[\.\.\.new DOMParser\(\)\.parseFromString\(([A-Za-z_$][\w$]*),["']text\/html["']\)\.body\.childNodes\]\.map\(([A-Za-z_$][\w$]*)\)\}/

/** jsx 工厂锚点：<factory>.jsx("span",{className:"katex-error" —— 从 KaTeX 错误分支提取。 */
const JSX_RE = /([A-Za-z_$][\w$]*)\.jsx\(\s*["']span["']\s*,\s*\{\s*className\s*:\s*["']katex-error["']/

/**
 * 在 bundle 中定位数学渲染函数：函数头匹配 {@link FUNC_RE}，且函数体紧跟
 * KaTeX renderToString 特征（{@link BODY_RE}），避免误伤其他同类签名的函数。
 *
 * @param source - bundle 源码。
 * @returns 命中信息（含匹配位置），未命中返回 null。
 */
function findMathRenderFunction(source: string): { match: RegExpExecArray } | null {
  const re = new RegExp(FUNC_RE.source, 'g')
  let m: RegExpExecArray | null
  while ((m = re.exec(source)) !== null) {
    const after = source.slice(m.index + m[0].length)
    if (BODY_RE.test(after)) return { match: m }
  }
  return null
}

/* ============================ 流式实时公式渲染补丁 ============================ */

/** 流式补丁原因码（用于日志与自检断言）。 */
export type StreamPatchReason =
  | 'stream-parser-patched'
  | 'stream-parser-already-patched'
  | 'stream-parser-anchor-not-found'
  | 'stream-parser-pair-not-found'
  | 'stream-parser-ref-not-found'
  | 'stream-parser-ref-ambiguous'
  | 'stream-parser-ambiguous'

/** 流式补丁结果。 */
export interface StreamPatchResult {
  /** 最终代码；未应用时与入参逐字节相同。 */
  code: string
  /** 是否处于「已打流式补丁」状态（含幂等命中）。 */
  applied: boolean
  /** 命中/失败原因。 */
  reason: StreamPatchReason
  /** 被重定向的流式解析器工厂名（从原文捕获）。 */
  streamParser?: string
  /** 重定向到的完整解析器工厂名（从原文捕获）。 */
  fullParser?: string
}

/**
 * 解析器工厂结构锚点：
 *   function NAME(ARG){return OUTER(INNER(ARG,{...options...}),ARG)}
 * 捕获组：1=函数名 2=文本参数 3=外层包装函数 4=micromark 风格 parse 函数 5=options 对象原文。
 */
const PARSER_FACTORY_RE =
  /function\s+([A-Za-z_$][\w$]*)\s*\(\s*([A-Za-z_$][\w$]*)\s*\)\s*\{\s*return\s+([A-Za-z_$][\w$]*)\s*\(\s*([A-Za-z_$][\w$]*)\s*\(\s*\2\s*,\s*(\{[^{}]*\})\s*\)\s*,\s*\2\s*\)\s*\}/g

/** options 严格形态：仅 extensions + mdastExtensions 两个数组字段，不含嵌套花括号。 */
const PARSER_OPTS_RE =
  /^\{\s*extensions\s*:\s*\[([^\]]*)\]\s*,\s*mdastExtensions\s*:\s*\[([^\]]*)\]\s*\}$/

/** 解析器工厂的捕获信息。 */
interface ParserFactory {
  name: string
  arg: string
  outer: string
  inner: string
  exts: string[]
  mdasts: string[]
}

/** 正则字面量转义。 */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 按顶层逗号切分列表（忽略括号内的逗号，如 foo(a,b)）。
 * @param list - 方括号内的原文。
 * @returns 切分结果；括号不配对时返回 null（fail-safe）。
 */
function splitTopLevel(list: string): string[] | null {
  const items: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < list.length; i++) {
    const ch = list[i]
    if (ch === '(' || ch === '[' || ch === '{') {
      depth++
    } else if (ch === ')' || ch === ']' || ch === '}') {
      depth--
      if (depth < 0) return null
    } else if (ch === ',' && depth === 0) {
      items.push(list.slice(start, i).trim())
      start = i + 1
    }
  }
  if (depth !== 0) return null
  items.push(list.slice(start).trim())
  return items.filter((item) => item.length > 0)
}

/**
 * 判断 small 是否为 big 的多重子集（每个元素在 big 中出现的次数足够）。
 *
 * 不要求顺序/前缀：桌面端 dsh 0.3.x 的 mdastExtensions 把 mathFromMarkdown()
 * 插在中间（[gfmFromMarkdown(), windowsPathDestinations()] →
 * [gfmFromMarkdown(), mathFromMarkdown(), windowsPathDestinations()]），
 * 前缀判断会漏配。
 */
function isListSubset(small: string[], big: string[]): boolean {
  if (small.length > big.length) return false
  const counts = new Map<string, number>()
  for (const item of big) counts.set(item, (counts.get(item) ?? 0) + 1)
  for (const item of small) {
    const left = counts.get(item) ?? 0
    if (left <= 0) return false
    counts.set(item, left - 1)
  }
  return true
}

/**
 * 扫描 bundle 中的 markdown 解析器工厂（options 必须满足严格简单形态）。
 * @param source - bundle 源码。
 * @returns 候选工厂列表。
 */
function findParserFactories(source: string): ParserFactory[] {
  const re = new RegExp(PARSER_FACTORY_RE.source, 'g')
  const list: ParserFactory[] = []
  let m: RegExpExecArray | null
  while ((m = re.exec(source)) !== null) {
    const om = PARSER_OPTS_RE.exec(m[5] as string)
    if (om === null) continue
    const exts = splitTopLevel(om[1] as string)
    const mdasts = splitTopLevel(om[2] as string)
    if (exts === null || mdasts === null) continue
    list.push({
      name: m[1] as string,
      arg: m[2] as string,
      outer: m[3] as string,
      inner: m[4] as string,
      exts,
      mdasts,
    })
  }
  return list
}

/**
 * 找出所有 `new <Class>(factoryName)` 调用点。
 * @param source - bundle 源码。
 * @param factoryName - 工厂函数名。
 * @returns 命中数组（含 index 与匹配文本）。
 */
function findFactoryRefs(source: string, factoryName: string): RegExpExecArray[] {
  const re = new RegExp(
    'new\\s+([A-Za-z_$][\\w$]*)\\s*\\(\\s*' + escapeRegExp(factoryName) + '\\s*\\)',
    'g',
  )
  const out: RegExpExecArray[] = []
  let m: RegExpExecArray | null
  while ((m = re.exec(source)) !== null) out.push(m)
  return out
}

/**
 * 流式实时公式渲染补丁：把增量解析器构造参数从「流式解析器工厂」换成
 * 「扩展列表严格包含它的完整解析器工厂」。
 *
 * 不硬编码任何压缩名：候选工厂、配对、调用点全部从原文结构化捕获。
 * 任何不满足（候选缺失 / 配对不唯一 / 引用多处 / options 形态变化）都原样返回。
 *
 * @param source - 前端 bundle 源码。
 * @returns 补丁结果；`applied=false` 时 `code` 与入参逐字节相同。
 */
export function applyStreamMathPatch(source: string): StreamPatchResult {
  const factories = findParserFactories(source)
  if (factories.length === 0) {
    return { code: source, applied: false, reason: 'stream-parser-anchor-not-found' }
  }

  // 配对：同 inner/outer，完整工厂两个列表均为流式工厂的超集且总项数严格更多。
  // 兼容不同版本：Web 0.2.x 的列表是前缀包含；桌面端 0.3.x 的 mdastExtensions 是中间插入。
  const pairs: Array<{ stream: ParserFactory; full: ParserFactory }> = []
  for (const a of factories) {
    const fullMatches: ParserFactory[] = []
    for (const b of factories) {
      if (a === b) continue
      if (a.inner !== b.inner || a.outer !== b.outer) continue
      if (b.exts.length + b.mdasts.length <= a.exts.length + a.mdasts.length) continue
      if (!isListSubset(a.exts, b.exts) || !isListSubset(a.mdasts, b.mdasts)) continue
      fullMatches.push(b)
    }
    if (fullMatches.length === 1) {
      pairs.push({ stream: a, full: fullMatches[0] as ParserFactory })
    }
  }
  if (pairs.length === 0) {
    return { code: source, applied: false, reason: 'stream-parser-pair-not-found' }
  }

  interface StreamEdit {
    index: number
    length: number
    text: string
    stream: ParserFactory
    full: ParserFactory
  }
  const edits: StreamEdit[] = []
  let alreadyPatched: { stream: ParserFactory; full: ParserFactory } | null = null
  let ambiguousRef = false

  for (const pair of pairs) {
    const refs = findFactoryRefs(source, pair.stream.name)
    if (refs.length > 1) {
      ambiguousRef = true
      continue
    }
    if (refs.length === 1) {
      const ref = refs[0] as RegExpExecArray
      const paramRe = new RegExp('(\\(\\s*)' + escapeRegExp(pair.stream.name) + '(\\s*\\))')
      const pm = paramRe.exec(ref[0])
      if (pm === null) continue // 理论不可达（引用正则已限定括号内为工厂名）
      edits.push({
        index: ref.index + pm.index + (pm[1] as string).length,
        length: pair.stream.name.length,
        text: pair.full.name,
        stream: pair.stream,
        full: pair.full,
      })
      continue
    }
    // 0 处引用：若已存在 new <Class>(完整工厂) → 视为幂等命中；否则引用缺失。
    const already = findFactoryRefs(source, pair.full.name)
    if (already.length > 0 && alreadyPatched === null) {
      alreadyPatched = pair
    }
  }

  if (ambiguousRef) {
    return { code: source, applied: false, reason: 'stream-parser-ref-ambiguous' }
  }
  if (edits.length > 1) {
    return { code: source, applied: false, reason: 'stream-parser-ambiguous' }
  }
  if (edits.length === 1) {
    if (alreadyPatched !== null) {
      return { code: source, applied: false, reason: 'stream-parser-ambiguous' }
    }
    const edit = edits[0] as StreamEdit
    const code = source.slice(0, edit.index) + edit.text + source.slice(edit.index + edit.length)
    return {
      code,
      applied: true,
      reason: 'stream-parser-patched',
      streamParser: edit.stream.name,
      fullParser: edit.full.name,
    }
  }
  if (alreadyPatched !== null) {
    return {
      code: source,
      applied: true,
      reason: 'stream-parser-already-patched',
      streamParser: alreadyPatched.stream.name,
      fullParser: alreadyPatched.full.name,
    }
  }
  return { code: source, applied: false, reason: 'stream-parser-ref-not-found' }
}

/**
 * 对前端 bundle 源码应用运行时补丁（公式渲染缓存 + 流式实时公式渲染）。
 *
 * @param source - dist/assets/index-*.js 的完整文本。
 * @param options - 补丁选项（模式）。
 * @returns 补丁结果；`applied=false` 时 `code` 与入参逐字节相同。
 */
export function applyPatch(source: string, options: PatchOptions = {}): PatchResult {
  const mode: PatchMode = options.mode ?? 'element'

  if (source.includes(PATCH_MARKER)) {
    // 已打过整体补丁：不改动，仅纯扫描报告流式补丁状态。
    const stream = applyStreamMathPatch(source)
    return {
      code: source,
      applied: true,
      reason: 'already-patched',
      mode,
      streamApplied: stream.applied,
      streamReason: stream.reason,
      streamParser: stream.streamParser,
      fullParser: stream.fullParser,
    }
  }

  const fm = findMathRenderFunction(source)
  if (fm === null) {
    return { code: source, applied: false, reason: 'anchor-not-found' }
  }

  const fnName = fm.match[1] as string
  const argLatex = fm.match[2] as string
  const argDisplay = fm.match[3] as string
  const afterBrace = fm.match.index + fm.match[0].length // 函数体 '{' 之后的位置

  const rest = source.slice(afterBrace)
  const tm = TAIL_RE.exec(rest)
  if (tm === null) {
    return { code: source, applied: false, reason: 'tail-not-found', functionName: fnName }
  }

  const tailStart = afterBrace + tm.index
  const tailEnd = tailStart + tm[0].length
  const varHtml = tm[1] as string
  const mapper = tm[2] as string

  // jsx 工厂名从 KaTeX 错误分支提取（html 模式必需）
  const body = source.slice(afterBrace, tailEnd)
  const jm = JSX_RE.exec(body)
  if (jm === null) {
    return { code: source, applied: false, reason: 'jsx-factory-not-found', functionName: fnName }
  }
  const jsxFactory = jm[1] as string

  // 预先探测流式补丁状态，把 true/false 写入统计对象（之后再落地）。
  const streamProbe = applyStreamMathPatch(source)

  let code =
    source.slice(0, fm.match.index) +          // 函数声明之前
    declaration(mode, streamProbe.applied) +    // 顶层缓存声明
    source.slice(fm.match.index, afterBrace) +  // function ks(t,r){
    headCode(argLatex, argDisplay, jsxFactory, mode) + // 缓存命中查询
    source.slice(afterBrace, tailStart) +       // 原函数中段（渲染 + 错误分支）原样保留
    tailCode(varHtml, mapper, jsxFactory, mode) + // 写缓存 + 返回
    source.slice(tailEnd)                       // 函数之后的 bundle 其余部分

  // 缓存补丁插入了声明并改写了渲染函数，偏移已变化：对 code 重新扫描落地流式补丁。
  let streamResult: StreamPatchResult = streamProbe
  if (streamProbe.applied && streamProbe.reason === 'stream-parser-patched') {
    const applied = applyStreamMathPatch(code)
    if (applied.applied) {
      code = applied.code
      streamResult = applied
    } else {
      // 理论上不应发生：保留缓存补丁结果（最小安全状态），记录失败原因。
      streamResult = applied
    }
  }

  return {
    code,
    applied: true,
    functionName: fnName,
    mode,
    streamApplied: streamResult.applied,
    streamReason: streamResult.reason,
    streamParser: streamResult.streamParser,
    fullParser: streamResult.fullParser,
  }
}
