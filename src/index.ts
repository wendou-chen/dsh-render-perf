/**
 * @dsh-external/dsh-render-perf —— host 端。
 *
 * 职责：在不修改 npm 安装目录任何文件的前提下，拦截 DSH Web 前端 JS 资产的
 * HTTP 响应，在响应流中注入「公式渲染结果缓存 + 流式实时公式渲染」补丁（见 ./patch.ts）。
 *
 * 技术依据（已核对 dsh 0.1.6-alpha.1 源码）：
 *   - @deepseek-ai/dsh-host-webserver 的 match() 先查 exact 表、再走 fallback；
 *   - @deepseek-ai/dsh-host-frontend-static 只占据 fallback seat，且非 index
 *     资源本来就是公开的（无需认证）；
 *   ⇒ 注册 exact 路由 `/assets/index-<hash>.js` 可无冲突地截获并改写该资产。
 *
 * 卸载即净：路由通过 ctx.effect 绑定到本插件 fiber，卸载自动摘除，
 * 浏览器刷新即回到原始未打补丁的 bundle。
 */
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import z from '@deepseek-ai/schemastery'
import { applyPatch, applyStreamMathPatch } from './patch.js'
import { injectStyles, STYLE_ID } from './styles.js'

/** 稳定插件名。 */
export const name = '@dsh-external/dsh-render-perf'

/** 当前由本模块接管的资产路由 disposer（幂等守卫，避免 live reload 重复注册）。 */
let activeRouteDispose: (() => void) | null = null

/** 当前已注册的资产路由路径（apply 阶段同步守卫）。 */
let activeRoutePath: string | null = null

/** 桌面端（dsh 0.3+）客户端组合包里的公式渲染核心包。 */
const DESKTOP_PRIMITIVES_ID = '@deepseek-ai/dsh-client-ui-primitives'

/** 桌面端 /plugins 路由前缀：比 client-modules 的 /plugins 更长，按最长前缀优先命中。 */
const DESKTOP_PLUGINS_ROUTE = '/plugins/'

/** 桌面端路由模块级幂等守卫（live reload 下 apply 可能被重复调用）。 */
let activeDesktopRoute = false
let activeDesktopDispose: (() => void) | null = null

/**
 * 是否运行在 DeepSeek Harness 桌面端的 Host 子进程里。
 * 桌面主进程 spawn 的入口固定为 <runtime>/node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js。
 * @returns 桌面端 Host 进程返回 true。
 */
function isDesktopHostProcess(): boolean {
  return process.argv.some(
    (argv) => typeof argv === 'string' && /dsh-desktop-host[\\/]lib[\\/]index\.js$/.test(argv),
  )
}

/** 需要 webServer 服务就绪后才 apply。 */
export const inject = ['webServer']

/**
 * 插件配置 schema（schemastery）。
 *
 * 导出 Config 后，本插件才会在「设置 → 插件」里带出可配置项，
 * client 端注册的 `settings.plugin.item` 诊断面板也才有着落点。
 */
export const Config = z.object({
  /** 总开关。 */
  enabled: z.boolean().default(true),
  /** 手动指定 dsh-web-frontend 的 dist 目录（留空自动探测）。 */
  distDir: z.string().default(''),
  /** 补丁模式：element（默认，实测 515~601ms）/ html（可选的 innerHTML 变体，较慢）。 */
  mode: z.union([z.const('element'), z.const('html')]).default('element'),
})

/** 解析后的配置形态。 */
export interface ConfigShape {
  enabled: boolean
  distDir: string
  mode: 'element' | 'html'
}

interface LoggerLike {
  info?: (msg: string) => void
  warn?: (msg: string) => void
  error?: (msg: string) => void
}

/** dsh-web-frontend 相对 dsh 安装根的路径。 */
const FRONTEND_REL = ['@deepseek-ai', 'dsh-web-frontend'] as const

/**
 * 从 dsh CLI 入口（node_modules/@deepseek-ai/dsh/lib/bin.js）推导前端 dist 目录。
 * @param entry - 候选入口路径。
 * @returns dist 目录绝对路径，推导失败返回 undefined。
 */
function distFromEntry(entry: string): string | undefined {
  const normalized = resolve(entry)
  if (!existsSync(normalized)) return undefined
  // <...>/node_modules/@deepseek-ai/dsh/lib/bin.js
  const deepseekScope = dirname(dirname(dirname(normalized))) // => <...>/node_modules/@deepseek-ai
  const nodeModules = dirname(deepseekScope)                  // => <...>/node_modules
  const dist = join(nodeModules, ...FRONTEND_REL, 'dist')
  return existsSync(dist) ? dist : undefined
}

/**
 * 探测前端 dist 目录：显式配置 → 模块解析 → 进程入口推导 → 常见全局路径。
 * @param config - 插件配置。
 * @returns dist 目录绝对路径，全失败返回 undefined。
 */
function resolveDistDir(config: Partial<ConfigShape>): string | undefined {
  if (typeof config.distDir === 'string' && config.distDir !== '') {
    return existsSync(config.distDir) ? config.distDir : undefined
  }

  try {
    const resolved = import.meta.resolve('@deepseek-ai/dsh-web-frontend/package.json')
    const dist = join(dirname(fileURLToPath(resolved)), 'dist')
    if (existsSync(dist)) return dist
  } catch { /* 插件自身 node_modules 里通常解析不到，继续探测 */ }

  for (const argv of process.argv) {
    if (typeof argv !== 'string') continue
    if (!/[\\/]dsh[\\/]lib[\\/]bin\.js$/.test(argv)) continue
    const dist = distFromEntry(argv)
    if (dist !== undefined) return dist
  }

  const appData = process.env.APPDATA
  const guesses: string[] = []
  if (typeof appData === 'string' && appData !== '') {
    guesses.push(join(appData, 'npm', 'node_modules', '@deepseek-ai', 'dsh', 'node_modules', ...FRONTEND_REL, 'dist'))
    guesses.push(join(appData, 'npm', 'node_modules', ...FRONTEND_REL, 'dist'))
  }
  guesses.push(join(homedir(), '.dsh', 'profiles', 'web', 'node_modules', ...FRONTEND_REL, 'dist'))
  for (const guess of guesses) {
    if (existsSync(guess)) return guess
  }
  return undefined
}

/**
 * 桌面端（DeepSeek Harness app，dsh 0.3.x）：前端不是单个 `/assets/index-*.js`，
 * 而是 Electron 主进程从 app.asar 直出 index 与 /assets，客户端代码由 client-modules
 * 以 `/plugins/??<id>/client.js,...&rev=...` 组合包经 Host 的 webServer 下发。
 * 公式渲染器位于 @deepseek-ai/dsh-client-ui-primitives 的 lib/client.js
 * （解析器工厂与 Web 端同构：流式 parseGfm / 完成态 parseGfmWithMath）。
 *
 * 注册比 `/plugins` 更长的前缀路由 `/plugins/`（webServer 最长前缀优先命中），
 * 仅对含 primitives 的组合包响应应用流式实时公式补丁，其余请求原样委托 fetchBundle。
 * @param ctx - cordis 上下文（含 webServer 服务）。
 * @param logger - 插件日志器。
 */
function installDesktopClientPatch(ctx: any, logger: LoggerLike): void {
  ctx.inject(['clientModules'], (inner: any) => {
    try {
      const cm = inner.clientModules
      if (cm === undefined || cm === null || typeof cm.graph !== 'function' || typeof cm.fetchBundle !== 'function') {
        logger.warn?.('[dsh-render-perf] 桌面端 clientModules 服务不可用，流式实时公式补丁跳过')
        return
      }
      const graph = cm.graph()
      const batches: any[] = Array.isArray(graph?.batches) ? graph.batches : []
      const hasPrimitives = batches.some(
        (batch) => Array.isArray(batch?.entries) && batch.entries.includes(DESKTOP_PRIMITIVES_ID),
      )
      if (!hasPrimitives) {
        logger.info?.('[dsh-render-perf] 客户端组合包不含 ' + DESKTOP_PRIMITIVES_ID + '，不注册桌面端补丁路由')
        return
      }
      if (activeDesktopRoute) {
        logger.info?.('[dsh-render-perf] 桌面端 ' + DESKTOP_PLUGINS_ROUTE + ' 路由已由前一次 apply 接管，跳过重复注册')
        return
      }

      /**
       * `/plugins/` 前缀路由处理器：默认原样委托 clientModules.fetchBundle，
       * 仅对包含 primitives 客户端模块的组合包响应做流式解析器补丁。
       * @param request - Fetch Request（由 webServer serveResource 构造）。
       * @returns 原始或改写后的 Response。
       */
      const resource = async (request: any): Promise<Response> => {
        const response = await cm.fetchBundle(request)
        if (response.status !== 200) return response
        let decoded = String(request?.url ?? '')
        try {
          decoded = decodeURIComponent(decoded)
        } catch { /* 保留原串 */ }
        if (!decoded.includes('dsh-client-ui-primitives/client.js')) return response
        let text: string | undefined
        try {
          const body = await response.text()
          text = body
          const patched = applyStreamMathPatch(body)
          const headers = new Headers(response.headers)
          headers.delete('content-length')
          if (!patched.applied || patched.code === body) {
            logger.info?.('[dsh-render-perf] 桌面端组合包未应用流式补丁（' + String(patched.reason) + '）')
            return new Response(body, { status: 200, headers })
          }
          const how = patched.reason === 'stream-parser-already-patched'
            ? '已存在'
            : ('已重定向 ' + String(patched.streamParser) + ' → ' + String(patched.fullParser))
          logger.info?.('[dsh-render-perf] 桌面端组合包流式实时公式补丁生效（' + how + '）')
          return new Response(patched.code, { status: 200, headers })
        } catch (error) {
          logger.warn?.('[dsh-render-perf] 桌面端组合包补丁失败，回退原样响应: ' + String(error))
          if (text !== undefined) {
            return new Response(text, { status: 200, headers: response.headers })
          }
          return response
        }
      }

      let dispose: (() => void) | null = null
      try {
        dispose = inner.webServer.register({
          kind: 'prefix',
          path: DESKTOP_PLUGINS_ROUTE,
          auth: 'anonymous',
          resource,
        })
        activeDesktopRoute = true
        activeDesktopDispose = dispose
        logger.info?.('[dsh-render-perf] 已接管桌面端 ' + DESKTOP_PLUGINS_ROUTE + ' 前缀路由（组合包流式实时公式）')
      } catch (error) {
        if (String(error).includes('duplicate prefix route')) {
          logger.info?.('[dsh-render-perf] 桌面端路由已被占用，跳过: ' + DESKTOP_PLUGINS_ROUTE)
          activeDesktopRoute = true
          return
        }
        throw error
      }
      inner.effect(() => () => {
        if (activeDesktopDispose === dispose) {
          activeDesktopDispose = null
          activeDesktopRoute = false
        }
        dispose?.()
        logger.info?.('[dsh-render-perf] 已释放桌面端 ' + DESKTOP_PLUGINS_ROUTE + ' 路由')
      }, 'dsh-render-perf: desktop client-modules patch route')
    } catch (error) {
      logger.warn?.('[dsh-render-perf] 桌面端补丁安装失败（已忽略）: ' + String(error))
    }
  })
}

/**
 * 插件入口。
 * @param ctx - cordis 上下文（含 webServer 服务）。
 * @param config - 插件配置。
 */
export function apply(ctx: any, config: Partial<ConfigShape> = {}): void {
  const logger: LoggerLike = ctx.logger ? ctx.logger('render-perf') : console

  if (config.enabled === false) {
    logger.info?.('[dsh-render-perf] 已禁用，未注册任何路由')
    return
  }

  // 桌面端（DeepSeek Harness app / dsh 0.3+）：/assets 与 index 由 Electron 从 app.asar 直出，
  // 公式渲染器在 client-modules 的 /plugins 组合包里，走独立接管路径。
  if (isDesktopHostProcess()) {
    installDesktopClientPatch(ctx, logger)
    return
  }

  // ① 视口外 turn 渲染跳过：把样式注入 index.html（幂等，随 fiber 卸载摘除）
  ctx.effect(() => {
    const dispose = ctx.webServer.tapIndex((html: string) => injectStyles(html))
    logger.info?.('[dsh-render-perf] 已注入视口渲染跳过样式 #' + STYLE_ID)
    return () => {
      dispose()
      logger.info?.('[dsh-render-perf] 已摘除 index.html 样式 tap')
    }
  }, 'dsh-render-perf: viewport render skip styles')

  // ② 公式渲染缓存 + 流式实时公式渲染：拦截前端 JS 资产响应（下面继续）
  const distDir = resolveDistDir(config)
  if (distDir === undefined) {
    logger.warn?.('[dsh-render-perf] 未能定位 dsh-web-frontend/dist，插件不生效（可用 distDir 配置项手动指定）')
    return
  }

  let assetName: string | undefined
  try {
    const html = readFileSync(join(distDir, 'index.html'), 'utf8')
    const matched = /assets\/(index-[A-Za-z0-9_-]+\.js)/.exec(html)
    assetName = matched?.[1]
  } catch (error) {
    logger.warn?.('[dsh-render-perf] 读取 index.html 失败: ' + String(error))
    return
  }

  if (assetName === undefined) {
    logger.warn?.('[dsh-render-perf] index.html 中未找到 index-*.js 资产条目，插件不生效')
    return
  }

  const assetFile = join(distDir, 'assets', assetName)
  const routePath = '/assets/' + assetName
  let patchedBody: string | undefined

  /**
   * 惰性读取并打补丁（资产在进程生命周期内不会变，读一次即可）。
   * @returns 要发给浏览器的 JS 文本。
   */
  const body = (): string => {
    if (patchedBody !== undefined) return patchedBody
    const raw = readFileSync(assetFile, 'utf8')
    const result = applyPatch(raw, { mode: config.mode ?? 'element' })
    if (result.applied) {
      const how = result.reason === 'already-patched' ? '已存在补丁标记' : ('命中函数 ' + String(result.functionName))
      const streamHow = result.streamApplied
        ? ('流式解析器 ' + String(result.streamParser) + ' → ' + String(result.fullParser) +
          (result.streamReason === 'stream-parser-already-patched' ? '（已存在）' : '（已重定向）'))
        : ('未应用（' + String(result.streamReason ?? '-') + '）')
      logger.info?.('[dsh-render-perf] 渲染性能补丁已注入 ' + assetName +
        '（公式缓存：' + how + '；流式实时公式：' + streamHow + '）')
    } else {
      logger.warn?.('[dsh-render-perf] 补丁未应用（' + String(result.reason) + '），已回退为原样返回前端产物')
    }
    patchedBody = result.code
    return patchedBody
  }

  /**
   * exact 路由处理：直接返回改写后的 JS，并禁止缓存以确保刷新即生效。
   * @param _req - 请求对象（未使用）。
   * @param res - 响应对象。
   */
  const handler = async (_req: any, res: any): Promise<void> => {
    try {
      const payload = body()
      res.writeHead(200, {
        'content-type': 'text/javascript; charset=utf-8',
        'cache-control': 'no-store',
      })
      res.end(payload)
    } catch (error) {
      logger.warn?.('[dsh-render-perf] 资产响应失败: ' + String(error))
      try {
        res.writeHead(500)
        res.end()
      } catch { /* 响应已发出，忽略 */ }
    }
  }

  // DSH 0.2.1-rc.5 在 patchReload=live 时会把同一条 patch insert 应用两次（apply 被调用两次）。
  // 同步注册路由 + 模块级守卫：第一个 fiber 接管，第二个 AI 直接跳过，避免 duplicate exact route。
  if (activeRoutePath === routePath) {
    logger.info?.('[dsh-render-perf] 路由已由前一次 apply 接管，跳过重复注册: ' + routePath)
    return
  }
  let disposeRoute: (() => void) | null = null
  try {
    disposeRoute = ctx.webServer.register({ kind: 'exact', path: routePath, handler })
    activeRoutePath = routePath
    activeRouteDispose = disposeRoute
    logger.info?.('[dsh-render-perf] 已接管 ' + routePath + '（dist: ' + distDir + '）')
  } catch (error) {
    if (String(error).includes('duplicate exact route')) {
      logger.info?.('[dsh-render-perf] 路由已被占用，跳过: ' + routePath)
      activeRoutePath = routePath
      return
    }
    throw error
  }

  ctx.effect(() => {
    return () => {
      if (activeRouteDispose === disposeRoute) {
        activeRouteDispose = null
        activeRoutePath = null
      }
      disposeRoute?.()
      logger.info?.('[dsh-render-perf] 已释放 ' + routePath)
    }
  }, 'dsh-render-perf: patched frontend asset route')
}
