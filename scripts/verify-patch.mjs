/**
 * 补丁自检脚本：对真实的前端 bundle 应用补丁并输出诊断信息。
 *
 * 校验项：
 *   1. 公式渲染缓存补丁（a2 函数）应用成功；
 *   2. 流式实时公式渲染补丁（解析器工厂重定向）应用成功；
 *   3. 二次应用幂等且字节不变。
 *
 * 用法：
 *   node scripts/verify-patch.mjs [bundle.js 路径]
 * 不传路径时自动探测 dsh 全局安装目录下的 dsh-web-frontend/dist。
 *
 * 退出码：0 = 两补丁均成功应用且幂等；1 = 未应用/流式断言失败（打印原因）；2 = 未探测到 bundle。
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { applyPatch } from '../lib/patch.js'

/**
 * 自动探测前端 bundle 路径。
 * @returns bundle 绝对路径，失败返回 undefined。
 */
function detectBundle() {
  for (const argv of process.argv.slice(2)) {
    if (/index-[A-Za-z0-9_-]+\.js$/.test(argv) && existsSync(argv)) return resolve(argv)
  }
  const appData = process.env.APPDATA
  if (typeof appData === 'string' && appData !== '') {
    const dist = join(appData, 'npm', 'node_modules', '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-web-frontend', 'dist')
    if (existsSync(join(dist, 'index.html'))) {
      const html = readFileSync(join(dist, 'index.html'), 'utf8')
      const matched = /assets\/(index-[A-Za-z0-9_-]+\.js)/.exec(html)
      if (matched !== null) return join(dist, 'assets', matched[1])
    }
  }
  return undefined
}

const target = detectBundle()
if (target === undefined) {
  console.error('verify-patch: 未能探测到前端 bundle，请显式传入路径')
  process.exit(2)
}

const src = readFileSync(target, 'utf8')
const modeArg = process.argv.find((a) => a.startsWith('--mode='))
const mode = modeArg === '--mode=element' ? 'element' : 'html'
const result = applyPatch(src, { mode })

console.log('bundle   :', target)
console.log('mode     :', mode)
console.log('bytes    :', src.length, '->', result.code.length, '(+' + (result.code.length - src.length) + ')')
console.log('applied  :', result.applied, '| reason:', result.reason ?? '-', '| function:', result.functionName ?? '-')
console.log('stream   :', result.streamApplied === true, '| reason:', result.streamReason ?? '-', '| parser:',
  (result.streamParser ?? '-') + ' -> ' + (result.fullParser ?? '-'))

if (!result.applied) process.exit(1)

// 流式实时公式渲染补丁断言：解析器调用点已重定向，流式工厂定义保持原样。
function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
const streamAssertOk = result.streamApplied === true &&
  typeof result.streamParser === 'string' &&
  typeof result.fullParser === 'string'
if (!streamAssertOk) {
  console.error('verify-patch: 流式实时公式渲染补丁未生效（' + String(result.streamReason) + '）')
  process.exit(1)
}
const streamRefRe = new RegExp('new\\s+[A-Za-z_$][\\w$]*\\s*\\(\\s*' + escapeRe(result.streamParser) + '\\s*\\)', 'g')
const fullRefRe = new RegExp('new\\s+[A-Za-z_$][\\w$]*\\s*\\(\\s*' + escapeRe(result.fullParser) + '\\s*\\)', 'g')
const streamDefRe = new RegExp('function\\s+' + escapeRe(result.streamParser) + '\\s*\\(')
const leftoverRefs = (result.code.match(streamRefRe) ?? []).length
const fullRefs = result.code.match(fullRefRe) ?? []
const streamDefKept = streamDefRe.test(result.code)
const bytesDelta = result.code.length - src.length
console.log('stream checks: leftoverRefs=' + leftoverRefs + ' fullRefs=' + fullRefs.length +
  ' streamDefKept=' + streamDefKept + ' bytesDelta=' + bytesDelta)
if (leftoverRefs !== 0 || fullRefs.length !== 1 || !streamDefKept) {
  console.error('verify-patch: 流式实时公式渲染补丁断言失败')
  process.exit(1)
}
const firstFullRef = fullRefs[0]
const refAt = result.code.search(fullRefRe)
console.log('\n--- stream ref ---\n' +
  result.code.slice(Math.max(0, refAt - 80), refAt + firstFullRef.length + 80))

const headAt = result.code.indexOf('__dshRPC')
console.log('\n--- head ---\n' + result.code.slice(Math.max(0, headAt - 90), headAt + 240))
const tailAt = result.code.indexOf('__dshRPC.set(__dshRPK,')
console.log('\n--- tail ---\n' + result.code.slice(Math.max(0, tailAt - 170), tailAt + 240))

const again = applyPatch(result.code, { mode })
const idempotent = again.applied && again.code === result.code
const streamIdempotent = again.streamApplied === true
console.log('\nidempotent:', idempotent, '(reason: ' + String(again.reason) + ')')
console.log('stream idempotent:', streamIdempotent, '(reason: ' + String(again.streamReason) + ')')

const out = join(process.env.TEMP ?? dirname(target), 'dsh-render-perf-patched.mjs')
writeFileSync(out, result.code)
console.log('patched  :', out, '(可用 node --check 做语法校验)')
process.exit(idempotent && streamIdempotent ? 0 : 1)
