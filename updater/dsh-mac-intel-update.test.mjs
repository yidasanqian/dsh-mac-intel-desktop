/**
 * updater/dsh-mac-intel-update.sh 的离线测试。
 *
 * 用 PATH 里的假 curl/defaults/hdiutil 替代真实网络与挂载：feed 从本地文件读，
 * 下载只记录请求 URL，不会下载 300 MB，也不会碰 /Applications。
 *
 *   node updater/dsh-mac-intel-update.test.mjs
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT = fileURLToPath(new URL('./dsh-mac-intel-update.sh', import.meta.url))
const FEED_URL = 'https://feed.example.test/releases.atom'
const RELEASE_BASE = 'https://dl.example.test/releases/download'

const tmp = mkdtempSync(join(tmpdir(), 'dsh-updater-test-'))
const bin = join(tmp, 'bin')
mkdirSync(bin)

writeFileSync(join(bin, 'curl'), `#!/bin/sh
set -u
url=""
out=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    --max-time) shift 2 ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
printf '%s\\n' "$url" >> "$CURL_LOG"
if [ "$url" = "$FEED_URL" ]; then
  cat "$FEED_FILE"
  exit 0
fi
case "$url" in
  *.dmg)
    [ -n "$out" ] && printf 'dummy-dmg' > "$out"
    exit 0
    ;;
esac
exit 1
`, { mode: 0o755 })
// 让 local_version 始终返回空，测试不依赖本机是否装了 app。
writeFileSync(join(bin, 'defaults'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
writeFileSync(join(bin, 'hdiutil'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })

function entry(tag, updated) {
  return `  <entry>
    <id>tag:github.com,2008:Repository/1474503557/${tag}</id>
    <updated>${updated}</updated>
    <link rel="alternate" type="text/html" href="https://github.com/yidasanqian/dsh-mac-intel-desktop/releases/tag/${tag}"/>
    <title>${tag}</title>
  </entry>`
}

function feedOf(entries) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xml:lang="en-US">
${entries.map(([tag, updated]) => entry(tag, updated)).join('\n')}
</feed>
`
}

let runIndex = 0
function run(args, feedText) {
  runIndex += 1
  const feedFile = join(tmp, `feed-${runIndex}.atom`)
  const curlLog = join(tmp, `curl-${runIndex}.log`)
  const home = join(tmp, `home-${runIndex}`)
  mkdirSync(home)
  writeFileSync(feedFile, feedText)
  writeFileSync(curlLog, '')
  const result = spawnSync('/bin/bash', [SCRIPT, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: home,
      PATH: `${bin}:${process.env.PATH}`,
      DSH_MAC_INTEL_FEED_URL: FEED_URL,
      DSH_MAC_INTEL_RELEASE_BASE: RELEASE_BASE,
      FEED_URL,
      FEED_FILE: feedFile,
      CURL_LOG: curlLog,
    },
  })
  const stateFile = join(home, '.dsh-mac-intel-desktop', 'state.env')
  const state = existsSync(stateFile) ? readFileSync(stateFile, 'utf8') : ''
  const requests = readFileSync(curlLog, 'utf8').split('\n').filter(Boolean)
  return { result, state, requests }
}

function remoteOf(state) {
  return /^remote=(.*)$/m.exec(state)?.[1] ?? ''
}

try {
  // 1. 回填构建让发布时间顺序与版本号顺序不一致：不能只取 feed 第一条。
  const feedA = feedOf([
    ['intel-v0.4.0-rc.2', '2026-12-29T18:23:13Z'],
    ['intel-v0.4.1-alpha.1', '2026-12-27T00:00:00Z'],
    ['intel-v0.4.0-rc.10', '2026-12-26T00:00:00Z'],
    ['intel-v0.4.0-rc.1', '2026-12-25T00:00:00Z'],
    ['dsh-v0.9.0', '2026-12-30T00:00:00Z'],
  ])
  const a = run(['--check'], feedA)
  assert.equal(a.result.status, 10, `--check 有新版本应退出 10，实际 ${a.result.status}：${a.result.stderr}`)
  assert.equal(remoteOf(a.state), '0.4.1-alpha.1', `应选版本号最高的 alpha.1，实际 ${remoteOf(a.state)}`)
  assert.deepEqual(a.requests, [FEED_URL], '--check 只应请求 atom feed')

  // 2. semver：release > prerelease，预发布数字标识符按数值比较（rc.10 > rc.2）。
  const feedB = feedOf([
    ['intel-v0.4.0-rc.10', '2026-12-29T00:00:00Z'],
    ['intel-v0.4.0-rc.2', '2026-12-28T00:00:00Z'],
    ['intel-v0.4.0', '2026-12-27T00:00:00Z'],
  ])
  const b = run(['--check'], feedB)
  assert.equal(b.result.status, 10, `--check 应退出 10：${b.result.stderr}`)
  assert.equal(remoteOf(b.state), '0.4.0', `release 应高于同核心的预发布，实际 ${remoteOf(b.state)}`)

  const feedRc = feedOf([
    ['intel-v0.4.0-rc.2', '2026-12-29T00:00:00Z'],
    ['intel-v0.4.0-rc.10', '2026-12-28T00:00:00Z'],
    ['intel-v0.4.0-rc.1', '2026-12-27T00:00:00Z'],
  ])
  const rc = run(['--check'], feedRc)
  assert.equal(rc.result.status, 10, `--check 应退出 10：${rc.result.stderr}`)
  assert.equal(remoteOf(rc.state), '0.4.0-rc.10', `rc.10 应高于 rc.2，实际 ${remoteOf(rc.state)}`)

  // 3. 没有 intel-v* Release 时给出带 feed 地址的错误。
  const feedEmpty = feedOf([['dsh-v0.9.0', '2026-12-30T00:00:00Z']])
  const empty = run(['--check'], feedEmpty)
  assert.equal(empty.result.status, 1, `无可用 Release 应退出 1，实际 ${empty.result.status}`)
  assert.match(empty.result.stderr, /取不到远端版本号/)
  assert.ok(empty.result.stderr.includes(FEED_URL), `错误信息应包含 feed 地址：${empty.result.stderr}`)

  // 4. 下载地址是带 tag 的版本化路径，不再经过 /releases/latest。
  const d = run(['--yes'], feedA)
  assert.equal(d.result.status, 1, 'hdiutil 失败应退出 1')
  assert.match(d.result.stderr, /挂载 dmg 失败/)
  assert.ok(d.requests.includes(FEED_URL), '应先请求 atom feed')
  assert.ok(d.requests.includes(`${RELEASE_BASE}/intel-v0.4.1-alpha.1/dsh-mac-intel-latest.dmg`), `dmg 地址不对：${d.requests.join(', ')}`)
  assert.ok(d.requests.includes(`${RELEASE_BASE}/intel-v0.4.1-alpha.1/SHA256SUMS.txt`), `SHA256SUMS 地址不对：${d.requests.join(', ')}`)
  assert.ok(d.requests.every(url => !url.includes('/releases/latest/')), '不应再请求 /releases/latest')

  console.log('updater: 离线选版与版本化下载地址测试通过')
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
