#!/usr/bin/env node
/**
 * 等待 npm 上出现指定版本（直接查 registry packument，不走 npm CLI）。
 *
 * 用法：
 *   node scripts/wait-registry.mjs @scope/name 1.2.3 [timeoutSec]
 *
 * 退出码：0 = 已可见；1 = 超时/出错。
 */
const [pkg, version, timeoutArg] = process.argv.slice(2)
if (!pkg || !version) {
  console.error('用法: node scripts/wait-registry.mjs <pkg> <version> [timeoutSec]')
  process.exit(2)
}
const timeoutMs = Number(timeoutArg ?? 180) * 1000
const url = `https://registry.npmjs.org/${encodeURIComponent(pkg)}`
const started = Date.now()
let attempts = 0

while (Date.now() - started < timeoutMs) {
  attempts += 1
  try {
    const response = await fetch(url, { headers: { accept: 'application/vnd.npm.install-v1+json' } })
    if (response.ok) {
      const packument = await response.json()
      if (packument.versions && packument.versions[version]) {
        const seconds = ((Date.now() - started) / 1000).toFixed(1)
        console.log(`可见 ${pkg}@${version}（${attempts} 次查询，${seconds}s）`)
        process.exit(0)
      }
    }
  } catch {
    // 网络抖动：继续轮询
  }
  await new Promise(resolve => setTimeout(resolve, 3000))
}
console.error(`超时：${pkg}@${version} 在 ${timeoutMs / 1000}s 内未出现在 registry（可稍后手动确认）`)
process.exit(1)
