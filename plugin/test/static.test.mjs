/**
 * GitHub API 不可用时的静态兜底：`releases.atom` 解析与渠道选版。
 *
 * 所有 `intel-v*` Release 都是 Pre-release，`/releases/latest` 会 302 到
 * `/releases`，所以兜底必须读 atom feed，并按渠道与 semver 取最高版本，
 * 下载地址用带 tag 的版本化路径。
 *
 *   node plugin/test/static.test.mjs
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, mkdir, rm as fsp_rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const PLUGIN = fileURLToPath(new URL('../index.js', import.meta.url))
const home = await mkdtemp(join(tmpdir(), 'dmiu-static-test-'))
await mkdir(join(home, 'dsh-mac-intel-update'), { recursive: true })
process.env.DSH_HOME = home

function entry(tag, updated) {
  return `  <entry>
    <id>tag:github.com,2008:Repository/1474503557/${tag}</id>
    <updated>${updated}</updated>
    <link rel="alternate" type="text/html" href="https://github.com/yidasanqian/dsh-mac-intel-desktop/releases/tag/${tag}"/>
    <title>${tag}</title>
    <content type="html">&lt;p&gt;由上游 deepseek-ai/deepseek-harness 的 dsh-v0.4.1-alpha.1 构建&lt;/p&gt;</content>
  </entry>`
}

// 第一条是最新发布的 rc.2（回填构建），但版本号最高的是 alpha.1；stable 渠道
// 过滤掉 alpha 后应选 rc.10（数字标识符按数值比较，不能选第一条或 rc.2）。
const FEED = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xml:lang="en-US">
  <id>tag:github.com,2008:https://github.com/yidasanqian/dsh-mac-intel-desktop/releases</id>
  <title>Release notes from dsh-mac-intel-desktop</title>
  <updated>2026-12-29T18:23:13Z</updated>
${entry('intel-v0.4.0-rc.2', '2026-12-29T18:23:13Z')}
${entry('intel-v0.4.0-rc.10', '2026-12-28T00:00:00Z')}
${entry('intel-v0.4.1-alpha.1', '2026-12-27T00:00:00Z')}
${entry('intel-v0.4.0-rc.1', '2026-12-26T00:00:00Z')}
${entry('dsh-v0.5.0', '2026-12-30T00:00:00Z')}
</feed>`

const requests = []
const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  requests.push(url.pathname)
  if (url.pathname === '/api/releases') {
    res.writeHead(500, { 'content-type': 'application/json' })
    res.end('{"message":"API rate limit exceeded"}')
    return
  }
  if (url.pathname === '/releases.atom') {
    res.writeHead(200, { 'content-type': 'application/atom+xml; charset=utf-8' })
    res.end(FEED)
    return
  }
  res.writeHead(404)
  res.end()
})
await new Promise(r => server.listen(0, '127.0.0.1', r))
const PORT = server.address().port

const realFetch = globalThis.fetch
globalThis.fetch = (input, init) => {
  const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  const local = raw
    .replace('https://api.github.com/repos/yidasanqian/dsh-mac-intel-desktop/releases?per_page=10', `http://127.0.0.1:${PORT}/api/releases`)
    .replace('https://github.com/yidasanqian/dsh-mac-intel-desktop', `http://127.0.0.1:${PORT}`)
  return realFetch(local, { ...init, redirect: 'follow' })
}

const routes = new Map()
const ctx = {
  effect: (factory) => { const dispose = factory(); return () => dispose?.() },
  webServer: { register: (route) => { routes.set(route.path, route.handler); return () => routes.delete(route.path) } },
}

async function call(url, method = 'POST') {
  const path = url.split('?')[0]
  const handler = routes.get(path)
  if (handler === undefined) throw new Error(`route not registered: ${path}`)
  let body = ''
  await handler(
    { method, url, headers: { host: '127.0.0.1:64908' }, socket: { remoteAddress: '127.0.0.1' } },
    { writeHead() {}, end(chunk) { body += chunk ?? '' } },
  )
  return JSON.parse(body)
}

try {
  const plugin = await import(pathToFileURL(PLUGIN).href)

  // 纯解析：所有 intel-v* tag 都要能解析出带 tag 的版本化下载地址。
  const parsed = plugin.releasesFromAtom(FEED)
  assert.equal(parsed.length, 4, `应解析出 4 个 intel-v* Release，实际 ${parsed.length}`)
  const alpha = parsed.find(item => item.version === '0.4.1-alpha.1')
  assert.ok(alpha !== undefined, '应解析出 0.4.1-alpha.1')
  assert.equal(alpha.tag, 'intel-v0.4.1-alpha.1')
  assert.equal(alpha.url, 'https://github.com/yidasanqian/dsh-mac-intel-desktop/releases/tag/intel-v0.4.1-alpha.1')
  assert.equal(alpha.assetUrl, 'https://github.com/yidasanqian/dsh-mac-intel-desktop/releases/download/intel-v0.4.1-alpha.1/dsh-mac-intel-latest.dmg')
  assert.equal(alpha.shaUrl, 'https://github.com/yidasanqian/dsh-mac-intel-desktop/releases/download/intel-v0.4.1-alpha.1/SHA256SUMS.txt')
  assert.equal(alpha.size, null)
  assert.equal(alpha.source, 'static')
  assert.equal(alpha.publishedAt, '2026-12-27T00:00:00Z')

  // 集成：API 500 时走 atom 兜底，渠道过滤与版本选择语义和 API 路径一致。
  plugin.apply(ctx)
  const stable = await call('/dsh-mac-intel-update/api/check?refresh=1')
  assert.equal(stable.checkError, null, `stable 检查不应报错：${stable.checkError}`)
  assert.equal(stable.latest?.version, '0.4.0-rc.10', `stable 应选 rc.10，实际 ${stable.latest?.version}`)
  assert.equal(stable.latest?.source, 'static')
  assert.equal(stable.latest?.url, 'https://github.com/yidasanqian/dsh-mac-intel-desktop/releases/tag/intel-v0.4.0-rc.10')

  const latest = await call('/dsh-mac-intel-update/api/channel?value=latest')
  assert.equal(latest.checkError, null, `latest 检查不应报错：${latest.checkError}`)
  assert.equal(latest.latest?.version, '0.4.1-alpha.1', `latest 应选 alpha.1，实际 ${latest.latest?.version}`)
  assert.equal(latest.latest?.url, 'https://github.com/yidasanqian/dsh-mac-intel-desktop/releases/tag/intel-v0.4.1-alpha.1')

  assert.ok(requests.includes('/releases.atom'), '兜底应请求 releases.atom')
  assert.ok(!requests.some(path => path.includes('/releases/latest')), '不应再依赖 releases/latest')
  console.log('static: atom 解析与兜底选版通过')
} finally {
  server.close()
  await fsp_rm(home, { recursive: true, force: true })
}
