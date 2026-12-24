/**
 * Integration test for the download path in ../index.js.
 *
 * A local server plays GitHub: it 302s to a fresh signed URL, drops the socket
 * mid-body on the first attempts, then serves the rest with Range support —
 * the failure seen in the wild (`TypeError: terminated`).
 *
 * The real host module is imported and its real routes are invoked; only
 * `fetch` is rewritten to point at 127.0.0.1, and DSH_HOME at a temp dir, so
 * no release is actually downloaded and no files outside the temp dir change.
 *
 *   node plugin/test/download.test.mjs
 *   ELECTRON_RUN_AS_NODE=1 "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" \
 *     plugin/test/download.test.mjs        # same runtime the desktop Host uses
 */
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtemp, mkdir, readFile, writeFile, stat, rm as fsp_rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const PLUGIN = fileURLToPath(new URL('../index.js', import.meta.url))
// 版本必须比 /Applications 里装的那份**新**，否则插件按「已是最新」直接 409，
// 后面的下载路径一条都跑不到。默认渠道是 stable（正式版，收 rc、不收 alpha），
// 所以这里取已装版本的下一 patch 号加 `-rc.999`：既比已装的新，又符合默认渠道，
// 装的那份随更新往前走也不用改测试。
const INSTALLED = (() => {
  try {
    return execFileSync('/usr/bin/plutil', [
      '-extract', 'CFBundleShortVersionString', 'raw', '-o', '-',
      '/Applications/DeepSeek Harness.app/Contents/Info.plist',
    ], { encoding: 'utf8' }).trim()
  } catch {
    return ''
  }
})()
const VERSION = (() => {
  if (INSTALLED === '') return '0.2.3-rc.3'
  const [major, minor, patch] = INSTALLED.split('-')[0].split('.').map(Number)
  return `${major}.${minor}.${patch + 1}-rc.999`
})()
const BODY = randomBytes(3 * 1024 * 1024 + 12345)          // odd size on purpose
const SHA = createHash('sha256').update(BODY).digest('hex')

const home = await mkdtemp(join(tmpdir(), 'dmiu-test-'))
await mkdir(join(home, 'dsh-mac-intel-update'), { recursive: true })
process.env.DSH_HOME = home

// ── fake GitHub ────────────────────────────────────────────────────────────
let cutPlan = [1024 * 1024, 1536 * 1024]   // bytes to deliver before dropping, per attempt
let cutIndex = 0
let honorRange = true                       // false = proxy strips Range (always 200)
let trickle = 0                             // ms between 64 KB writes; 0 = as fast as possible
let requests = []
const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  requests.push({ path: url.pathname, range: req.headers.range ?? null })
  if (url.pathname === '/api/releases') {
    const base = `http://127.0.0.1:${server.address().port}`
    res.writeHead(200, { 'content-type': 'application/json' })
    const asset = (version, name) => ({
      name,
      ...(name === 'dsh-mac-intel-latest.dmg' ? { size: BODY.length } : {}),
      browser_download_url: `${base}/releases/download/intel-v${version}/${name}`,
    })
    res.end(JSON.stringify([
      // 更“新”的 alpha 必须被默认的 stable 渠道过滤掉，否则 latest 会指向它。
      {
        tag_name: 'intel-v99.0.0-alpha.1',
        published_at: '2026-12-03T00:00:00Z',
        html_url: `${base}/releases/tag/intel-v99.0.0-alpha.1`,
        draft: false,
        assets: [asset('99.0.0-alpha.1', 'dsh-mac-intel-latest.dmg'), asset('99.0.0-alpha.1', 'SHA256SUMS.txt')],
      },
      {
        tag_name: `intel-v${VERSION}`,
        published_at: '2026-12-02T00:00:00Z',
        html_url: `${base}/releases/tag/intel-v${VERSION}`,
        draft: false,
        assets: [asset(VERSION, 'dsh-mac-intel-latest.dmg'), asset(VERSION, 'SHA256SUMS.txt')],
      },
    ]))
    return
  }
  if (url.pathname === `/releases/download/intel-v${VERSION}/SHA256SUMS.txt`) {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(`${SHA}  dsh-mac-intel-latest.dmg\n`)
    return
  }
  if (url.pathname === `/releases/download/intel-v${VERSION}/dsh-mac-intel-latest.dmg`) {
    // GitHub hands out a fresh signed blob URL per request, like the real one.
    res.writeHead(302, { location: `/blob/${Date.now()}-${Math.random()}` })
    res.end()
    return
  }
  if (url.pathname.startsWith('/blob/')) {
    const asked = req.headers.range === undefined || !honorRange ? 0 : Number(/bytes=(\d+)-/.exec(req.headers.range)?.[1] ?? 0)
    const start = asked
    const slice = BODY.subarray(start)
    const cut = cutIndex < cutPlan.length ? cutPlan[cutIndex++] : null
    res.writeHead(start > 0 ? 206 : 200, {
      'content-type': 'application/octet-stream',
      'content-length': String(slice.length),
      'accept-ranges': 'bytes',
      ...(start > 0 ? { 'content-range': `bytes ${start}-${BODY.length - 1}/${BODY.length}` } : {}),
    })
    if (cut !== null) {
      res.write(slice.subarray(0, cut))          // promise more than we deliver…
      setTimeout(() => res.socket.destroy(), 60) // …then drop the socket
      return
    }
    if (trickle === 0) { res.end(slice); return }
    let at = 0
    const pump = () => {
      if (res.destroyed) return
      if (at >= slice.length) { res.end(); return }
      res.write(slice.subarray(at, at + 65536))
      at += 65536
      setTimeout(pump, trickle)
    }
    pump()
    return
  }
  res.writeHead(404); res.end()
})
await new Promise(r => server.listen(0, '127.0.0.1', r))
const PORT = server.address().port
console.log(`fake github on :${PORT}, blob size ${BODY.length} B`)

// ── rewrite only the two hardcoded GitHub hosts ────────────────────────────
const realFetch = globalThis.fetch
globalThis.fetch = (input, init) => {
  const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  const local = raw
    .replace(`https://api.github.com/repos/yidasanqian/dsh-mac-intel-desktop/releases?per_page=10`, `http://127.0.0.1:${PORT}/api/releases`)
    .replace(`https://github.com/yidasanqian/dsh-mac-intel-desktop`, `http://127.0.0.1:${PORT}`)
  return realFetch(local, { ...init, redirect: 'follow' })
}

// ── fake cordis context: capture the routes the plugin registers ───────────
const routes = new Map()
const disposers = []
const ctx = {
  effect: (factory) => { const dispose = factory(); if (typeof dispose === 'function') disposers.push(dispose); return () => dispose?.() },
  webServer: { register: (route) => { routes.set(route.path, route.handler); return () => routes.delete(route.path) } },
}
const plugin = await import(pathToFileURL(PLUGIN).href)
plugin.apply(ctx)

async function call(url, method = 'POST') {
  const path = url.split('?')[0]
  const handler = routes.get(path)
  if (handler === undefined) throw new Error(`route not registered: ${path}`)
  let body = ''
  const res = {
    writeHead() {},
    end(chunk) { body += chunk ?? '' },
  }
  const req = { method, url, headers: { host: '127.0.0.1:64908' }, socket: { remoteAddress: '127.0.0.1' } }
  await handler(req, res)
  return JSON.parse(body)
}

const status = async () => {
  const res = await call('/dsh-mac-intel-update/api/status', 'GET')
  return res
}
const waitDone = async () => {
  for (let i = 0; i < 240; i += 1) {
    const s = await status()
    if (s.download.phase === 'ready' || s.download.phase === 'error') return s
    await new Promise(r => setTimeout(r, 250))
  }
  throw new Error('download did not settle')
}

// ── scenario 1: two mid-body drops, then completion via resume ─────────────
const checked = await call('/dsh-mac-intel-update/api/check?refresh=1')
console.log(`check: channel=${checked.channel} latest=${checked.latest?.version} size=${checked.latest?.size} available=${checked.updateAvailable}`)
// CI runner 上没装应用，installedVersion 为 null 时 updateAvailable 本来就是 false。
const channelOk = checked.channel === 'stable' && checked.latest?.version === VERSION
  && (INSTALLED === '' || checked.updateAvailable === true)

const started = await call(`/dsh-mac-intel-update/api/download?version=${VERSION}`)
console.log(`download acknowledged: phase=${started.download.phase} received=${started.download.receivedBytes}`)

const done = await waitDone()
const file = join(home, 'dsh-mac-intel-update', 'downloads', `dsh-mac-intel-latest-${VERSION}.dmg`)
const size = await stat(file).then(s => s.size).catch(() => 0)
const diskHash = size > 0 ? createHash('sha256').update(await readFile(file)).digest('hex') : null
const log = await readFile(join(home, 'dsh-mac-intel-update', 'download.log'), 'utf8').catch(() => '(no log)')

console.log('\n── scenario 1 result ──')
console.log(`phase=${done.download.phase} error=${done.download.error}`)
console.log(`file bytes=${size} expected=${BODY.length} shaMatch=${diskHash === SHA}`)
console.log(`blob requests: ${requests.filter(r => r.path.startsWith('/blob/')).map(r => r.range ?? 'none').join(' | ')}`)
console.log('download.log:\n' + log.trim().split('\n').map(l => '  ' + l).join('\n'))
const resumeOk = done.download.phase === 'ready' && size === BODY.length && diskHash === SHA
  && requests.filter(r => r.path.startsWith('/blob/')).filter(r => r.range !== null).length >= 2

// ── scenario 2: every attempt dies; UI text must name the cause ────────────
cutPlan = new Array(20).fill(200 * 1024)
cutIndex = 0
requests = []
await writeFile(join(home, 'dsh-mac-intel-update', 'downloads', `dsh-mac-intel-latest-${VERSION}.dmg.part`), '')
const second = await call(`/dsh-mac-intel-update/api/download?version=${VERSION}`)
console.log(`\nsecond download ack: phase=${second.download.phase}`)
const failed = await waitDone()
const keptPart = await stat(join(home, 'dsh-mac-intel-update', 'downloads', `dsh-mac-intel-latest-${VERSION}.dmg.part`))
  .then(s => s.size).catch(() => 0)
console.log('── scenario 2 result ──')
console.log(`phase=${failed.download.phase}`)
console.log(`error=${failed.download.error}`)
console.log(`kept .part bytes=${keptPart}`)
const failureOk = failed.download.phase === 'error'
  && /terminated/.test(failed.download.error ?? '')
  && /UND_ERR_SOCKET/.test(failed.download.error ?? '')
  && /已试 6 次/.test(failed.download.error ?? '')
  && keptPart > 0

// ── scenario 3: a proxy strips Range (server answers 200 + whole body) ─────
honorRange = false
cutPlan = []
cutIndex = 0
await call(`/dsh-mac-intel-update/api/download?version=${VERSION}`)
const third = await waitDone()
const thirdSize = await stat(file).then(s => s.size).catch(() => 0)
const thirdHash = thirdSize > 0 ? createHash('sha256').update(await readFile(file)).digest('hex') : null
console.log('\n── scenario 3 result (Range stripped) ──')
console.log(`phase=${third.download.phase} bytes=${thirdSize} shaMatch=${thirdHash === SHA}`)
const rangeStrippedOk = third.download.phase === 'ready' && thirdSize === BODY.length && thirdHash === SHA

// ── scenario 4: cancelling mid-transfer (channel switch / plugin dispose) ──
honorRange = true
trickle = 40                       // ~64 KB every 40 ms, slow enough to cancel into
await fsp_rm(join(home, 'dsh-mac-intel-update', 'downloads', `dsh-mac-intel-latest-${VERSION}.dmg`))
await call(`/dsh-mac-intel-update/api/download?version=${VERSION}`)
await new Promise(r => setTimeout(r, 400))
disposers[0]()                     // the plugin's "abort pending download" cleanup
const cancelled = await waitDone()
trickle = 0
console.log('\n── scenario 4 result (cancel) ──')
console.log(`phase=${cancelled.download.phase} error=${cancelled.download.error}`)
const cancelOk = cancelled.download.phase === 'error' && cancelled.download.error === '已取消下载'

// ── scenario 5: restart with no state file — the package on disk is adopted ──
// A fresh module instance has an empty in-memory download state, like the Host
// after a restart; the file is there, so the check must claim it instead of
// making the user fetch 290 MB again.
await writeFile(join(home, 'dsh-mac-intel-update', 'downloads', `dsh-mac-intel-latest-${VERSION}.dmg`), BODY)
await fsp_rm(join(home, 'dsh-mac-intel-update', 'download.json'), { force: true })
const routes2 = new Map()
const plugin2 = await import(`${pathToFileURL(PLUGIN).href}?fresh=5`)
plugin2.apply({ effect: (f) => { const d = f(); return () => d?.() }, webServer: { register: (r) => { routes2.set(r.path, r.handler); return () => {} } } })
async function call2(url, method = 'POST') {
  const path = url.split('?')[0]
  let body = ''
  await routes2.get(path)(
    { method, url, headers: { host: '127.0.0.1:64908' }, socket: { remoteAddress: '127.0.0.1' } },
    { writeHead() {}, end(chunk) { body += chunk ?? '' } })
  return JSON.parse(body)
}
const beforeCheck = await call2('/dsh-mac-intel-update/api/status', 'GET')
const afterCheck = await call2('/dsh-mac-intel-update/api/check?refresh=1')
console.log('\n── scenario 5 result (adopt after restart) ──')
console.log(`phase before check=${beforeCheck.download.phase} after check=${afterCheck.download.phase} bytes=${afterCheck.download.receivedBytes} expect=${BODY.length}`)
const adoptOk = beforeCheck.download.phase === 'idle'
  && afterCheck.download.phase === 'ready'
  && afterCheck.download.receivedBytes === BODY.length

// ── scenario 6: a persisted ready state is restored without any check ──────
await writeFile(join(home, 'dsh-mac-intel-update', 'download.json'), JSON.stringify({
  phase: 'ready', version: VERSION, percent: 100, receivedBytes: BODY.length,
  totalBytes: BODY.length,
  path: join(home, 'dsh-mac-intel-update', 'downloads', `dsh-mac-intel-latest-${VERSION}.dmg`),
  sha256: SHA, error: null,
}))
const routes3 = new Map()
const plugin3 = await import(`${pathToFileURL(PLUGIN).href}?fresh=6`)
plugin3.apply({ effect: (f) => { const d = f(); return () => d?.() }, webServer: { register: (r) => { routes3.set(r.path, r.handler); return () => {} } } })
let body3 = ''
await routes3.get('/dsh-mac-intel-update/api/status')({ method: 'GET', url: '/dsh-mac-intel-update/api/status', headers: { host: '127.0.0.1:64908' }, socket: { remoteAddress: '127.0.0.1' } }, { writeHead() {}, end(c) { body3 += c ?? '' } })
await new Promise(r => setTimeout(r, 300))          // restore runs off the startup promise
let body3b = ''
await routes3.get('/dsh-mac-intel-update/api/status')({ method: 'GET', url: '/dsh-mac-intel-update/api/status', headers: { host: '127.0.0.1:64908' }, socket: { remoteAddress: '127.0.0.1' } }, { writeHead() {}, end(c) { body3b += c ?? '' } })
const restored = JSON.parse(body3b)
console.log('\n── scenario 6 result (restore persisted state) ──')
console.log(`phase=${restored.download.phase} bytes=${restored.download.receivedBytes}`)
const restoreOk = restored.download.phase === 'ready' && restored.download.receivedBytes === BODY.length

// ── scenario 7: after a successful upgrade the installed package is removed ──
// 升级成功后宿主重启：download.json 里还记着已经装上的那一版安装包，插件要把它
// 和 download.json 一起删掉，不能把 300 MB 的旧包留在 downloads 里。
let cleanupOk = true
if (INSTALLED !== '') {
  const installedDmg = join(home, 'dsh-mac-intel-update', 'downloads', `dsh-mac-intel-latest-${INSTALLED}.dmg`)
  await writeFile(installedDmg, BODY)
  await writeFile(join(home, 'dsh-mac-intel-update', 'download.json'), JSON.stringify({
    phase: 'ready', version: INSTALLED, percent: 100, receivedBytes: BODY.length,
    totalBytes: BODY.length, path: installedDmg, sha256: SHA, error: null,
  }))
  const routes4 = new Map()
  const plugin4 = await import(`${pathToFileURL(PLUGIN).href}?fresh=7`)
  plugin4.apply({ effect: (f) => { const d = f(); return () => d?.() }, webServer: { register: (r) => { routes4.set(r.path, r.handler); return () => {} } } })
  await new Promise(r => setTimeout(r, 300))
  let body4 = ''
  await routes4.get('/dsh-mac-intel-update/api/status')({ method: 'GET', url: '/dsh-mac-intel-update/api/status', headers: { host: '127.0.0.1:64908' }, socket: { remoteAddress: '127.0.0.1' } }, { writeHead() {}, end(c) { body4 += c ?? '' } })
  const afterUpgrade = JSON.parse(body4)
  const dmgGone = await stat(installedDmg).then(() => false).catch(() => true)
  const stateGone = await stat(join(home, 'dsh-mac-intel-update', 'download.json')).then(() => false).catch(() => true)
  console.log('\n── scenario 7 result (remove package after upgrade) ──')
  console.log(`phase=${afterUpgrade.download.phase} dmgGone=${dmgGone} downloadJsonGone=${stateGone}`)
  cleanupOk = afterUpgrade.download.phase === 'idle' && dmgGone && stateGone
}

server.close()
console.log(`\nRESULT channel=${channelOk ? 'PASS' : 'FAIL'} resume=${resumeOk ? 'PASS' : 'FAIL'} cause+kept=${failureOk ? 'PASS' : 'FAIL'} rangeStripped=${rangeStrippedOk ? 'PASS' : 'FAIL'} cancel=${cancelOk ? 'PASS' : 'FAIL'} adopt=${adoptOk ? 'PASS' : 'FAIL'} restore=${restoreOk ? 'PASS' : 'FAIL'} cleanup=${cleanupOk ? 'PASS' : 'FAIL'}`)
process.exitCode = channelOk && resumeOk && failureOk && rangeStrippedOk && cancelOk && adoptOk && restoreOk && cleanupOk ? 0 : 1
