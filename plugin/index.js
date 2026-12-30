/**
 * dsh-mac-intel-update — Host half.
 *
 * 桌面版是未签名构建，Electron 内置的更新通道没有 feed（`app-update.yml`
 * 不存在），所以「设置 → 通用」里那条官方「更新渠道」读不到更新源。本插件
 * 用同一位置补一条能用的渠道：固定跟随本仓库（dsh-mac-intel-desktop）的
 * 最新 Release。
 *
 * 流程：
 *   1. 检查：GitHub Releases API 取最新的 `intel-v*` Release，和
 *      `/Applications/DeepSeek Harness.app` 的 CFBundleShortVersionString 比对；
 *      API 不可用时退回 `releases.atom`，同样按渠道与版本号选最高版本。
 *   2. 下载：流式写入 `~/.dsh/dsh-mac-intel-update/downloads/`，按
 *      SHA256SUMS.txt 校验（按哈希比对，不依赖文件名）。断流/超时/5xx 用
 *      Range 从已落盘的字节续传重试，失败保留 `.part` 供下次继续；每次尝试
 *      和失败原因都写进 `download.log`。
 *   3. 安装：生成一份 root 安装脚本，用 `osascript ... with administrator
 *      privileges` 弹系统授权后以 nohup 分离运行。脚本等应用退出、挂载 dmg、
 *      把新 bundle 复制到 /Applications 下的暂存目录并校验（版本、文件数、
 *      关键运行时文件、codesign），通过后 rename 原子换入（失败回滚旧版本）、
 *      升级成功后删除旧 bundle 与残留暂存目录、清 quarantine、以原用户身份重启
 *      应用，并把结果写进 `last-install.json`；下次宿主启动时由界面回执，并把
 *      已经装上的那份 dmg 删掉。
 *
 * 安全：只接受本机页面发来的 POST（回环 TCP 对端 + 同名 Host + 无代理头 +
 * sec-fetch-site 为空或 same-origin）。真正动手前还有 macOS 管理员授权这一道
 * 人为确认。
 *
 * @module dsh-mac-intel-update
 */
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, readFileSync } from 'node:fs'
import { promises as fsp } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, sep } from 'node:path'

/** 没有 web carrier 就没有路由。 */
export const inject = ['webServer']

const REPO = 'yidasanqian/dsh-mac-intel-desktop'
const APP_NAME = 'DeepSeek Harness'
const APP_PATH = `/Applications/${APP_NAME}.app`
const RELEASE_VERSION_PREFIX = 'intel-v'
const DMG_NAME = 'dsh-mac-intel-latest.dmg'
const ATOM_RELEASES = `https://github.com/${REPO}/releases.atom`
const API_RELEASES = `https://api.github.com/repos/${REPO}/releases?per_page=10`
const UA = `dsh-mac-intel-update/${JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version}`

const ROUTE_PREFIX = '/dsh-mac-intel-update/api'
const ROUTE_STATUS = `${ROUTE_PREFIX}/status`
const ROUTE_CHECK = `${ROUTE_PREFIX}/check`
const ROUTE_DOWNLOAD = `${ROUTE_PREFIX}/download`
const ROUTE_INSTALL = `${ROUTE_PREFIX}/install`
const ROUTE_CHANNEL = `${ROUTE_PREFIX}/channel`

const DSH_HOME = process.env.DSH_HOME ?? join(homedir(), '.dsh')
const STATE_DIR = join(DSH_HOME, 'dsh-mac-intel-update')
const DOWNLOAD_DIR = join(STATE_DIR, 'downloads')
const CACHE_FILE = join(STATE_DIR, 'cache.json')
const CONFIG_FILE = join(STATE_DIR, 'config.json')
const LAST_INSTALL_FILE = join(STATE_DIR, 'last-install.json')
const DOWNLOAD_STATE_FILE = join(STATE_DIR, 'download.json')
const LOG_FILE = join(STATE_DIR, 'install.log')
const DOWNLOAD_LOG = join(STATE_DIR, 'download.log')
/** 可选渠道：`stable` 跟随正式版与上游 rc，`latest` 连 alpha 一起跟。 */
const CHANNELS = new Set(['stable', 'latest'])
/**
 * 默认渠道与官方桌面版一致：stable，且该渠道默认接受预发布（上游的 rc）。
 * 官方 `selectUpdateChannel()` 对 stable 同样设 `allowPrerelease = true`，
 * 只是不允许降级。
 */
const DEFAULT_CHANNEL = 'stable'
/** 一次下载最多尝试几次；每次都从已落盘的字节继续，不会从头再来。 */
const DOWNLOAD_ATTEMPTS = 6
/** 相邻两次尝试的退避基数，第 n 次等 n 倍。 */
const DOWNLOAD_RETRY_BASE_MS = 1_500
/** 连续这么久没收任何字节就掐掉本次尝试，转入下一次重试。 */
const DOWNLOAD_IDLE_TIMEOUT_MS = 60_000

/** 检查结果缓存；`checking` 只在内存里，不落盘。 */
const EMPTY_CHECK = {
  version: null,
  tag: null,
  publishedAt: null,
  url: null,
  assetUrl: null,
  shaUrl: null,
  size: null,
  source: null,
  channel: DEFAULT_CHANNEL,
  checkedAt: null,
  error: null,
  checking: false,
}

/**
 * @typedef {typeof EMPTY_CHECK} CheckState
 */

/** 下载状态：`idle | downloading | verifying | ready | error`。 */
let download = { phase: 'idle', version: null, percent: 0, receivedBytes: 0, totalBytes: 0, path: null, sha256: null, error: null }
/** 安装交接状态：`idle | scheduled | error`。 */
let install = { phase: 'idle', version: null, startedAt: null, error: null }

let check = { ...EMPTY_CHECK }
/** 用户选择的更新渠道；持久化在 `config.json`。 */
let settings = { channel: DEFAULT_CHANNEL }
let checkTask = null
let downloadTask = null
let downloadAbort = null
let versionCache = null

/**
 * 读一个 JSON 文件；不存在、损坏、形状不对都回 null。
 * @param {string} file - 文件路径。
 * @returns {Promise<any>} 解析结果。
 */
async function readJson(file) {
  try {
    const text = await fsp.readFile(file, 'utf8')
    const parsed = JSON.parse(text)
    return parsed !== null && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

/**
 * 原子写 JSON：临时文件 + rename，读者要么见旧完整文件、要么见新完整文件。
 * @param {string} file - 文件路径。
 * @param {unknown} value - 要写入的值。
 * @returns {Promise<void>}
 */
async function writeJson(file, value) {
  await fsp.mkdir(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  await fsp.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  await fsp.rename(tmp, file)
}

/** 带 HTTP 状态码的业务失败。 */
class RouteError extends Error {
  /**
   * @param {number} status - 响应状态码。
   * @param {string} message - 给用户看的原因。
   */
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

/**
 * 把错误连同 cause 链压成一句：`terminated / UND_ERR_SOCKET: other side closed`。
 * undici 的断流、DNS、代理失败都只把真正的原因写在 `cause` 里，只取
 * `error.message` 会让界面只剩下一个光秃秃的单词。
 * @param {unknown} error - 捕获到的错误。
 * @returns {string} 给用户看的一句话，最长 300 字。
 */
function messageOf(error) {
  if (error === null || error === undefined) return '未知错误'
  if (!(error instanceof Error)) return String(error).slice(0, 300)
  const seen = new Set()
  const parts = []
  for (let node = error; node !== null && node !== undefined && parts.length < 4; node = node.cause) {
    if (typeof node !== 'object' || seen.has(node)) break
    seen.add(node)
    const code = typeof node.code === 'string' ? `${node.code}: ` : ''
    const text = `${code}${typeof node.message === 'string' ? node.message : ''}`.trim()
    if (text !== '' && !parts.includes(text)) parts.push(text)
  }
  const text = parts.length > 0 ? parts.join(' / ') : String(error)
  return text.length > 300 ? `${text.slice(0, 300)}…` : text
}

/** 追加一行下载日志；写失败不影响下载本身。 */
async function logDownload(text) {
  try {
    await fsp.mkdir(STATE_DIR, { recursive: true })
    await fsp.appendFile(DOWNLOAD_LOG, `${new Date().toISOString()} ${text}\n`, 'utf8')
  } catch {
    /* 日志失败不影响下载 */
  }
}

/**
 * 读文件最后一条非空行，用于把日志里的失败原因摆到界面上。
 * @param {string} file - 路径。
 * @returns {Promise<string>} 最后一行（最多 200 字）；读不到回空串。
 */
async function lastLogLine(file) {
  try {
    const text = await fsp.readFile(file, 'utf8')
    const lines = text.split('\n').map(line => line.trim()).filter(line => line !== '')
    if (lines.length === 0) return ''
    const line = lines[lines.length - 1]
    return line.length > 200 ? `${line.slice(0, 200)}…` : line
  } catch {
    return ''
  }
}

/**
 * 文件当前字节数；不存在回 0。
 * @param {string} file - 路径。
 * @returns {Promise<number>} 字节数。
 */
async function fileSizeOf(file) {
  try {
    return (await fsp.stat(file)).size
  } catch {
    return 0
  }
}

/**
 * 从 `bytes 100-199/200` 里取总长度。
 * @param {string | null} header - content-range。
 * @returns {number | null} 总字节数。
 */
function totalFromContentRange(header) {
  const match = /\/(\d+)\s*$/.exec(typeof header === 'string' ? header : '')
  return match === null ? null : Number(match[1])
}

/**
 * 升级成功后删掉已经装上的安装包：版本已经进了 /Applications，dmg 再留着只是
 * 白占 300 MB 磁盘。只删 downloads 目录里我们自己下的文件（download.json 是
 * 磁盘上的数据，先确认路径在 DOWNLOAD_DIR 里再动手），不碰别处。
 * @param {string} file - 安装包路径。
 * @param {string} version - 该安装包对应的版本。
 * @returns {Promise<void>}
 */
async function discardInstalledPackage(file, version) {
  if (typeof file !== 'string' || !file.startsWith(`${DOWNLOAD_DIR}${sep}`)) return
  const installed = readInstalledVersion()
  if (installed === null || compareVersions(version, installed) > 0) return
  await fsp.rm(file, { force: true }).catch(() => {})
  await fsp.rm(`${file}.part`, { force: true }).catch(() => {})
  await logDownload(`removed package ${version} after successful install`)
}

/** 本进程里已经认领过的本地包路径；同一份文件不重复算哈希。 */
let adoptAttempted = null

/**
 * 认领磁盘上已经下好的包。`download` 只在内存里，宿主重启后文件还在、状态
 * 却回落成 idle，界面就会催着重下 290 MB。大小和远端 SHA 都对得上才认。
 * @returns {Promise<void>}
 */
async function adoptExistingDownload() {
  if (downloadTask !== null || download.phase !== 'idle' || check.version === null) return
  const installed = readInstalledVersion()
  const dest = join(DOWNLOAD_DIR, `${DMG_NAME.replace(/\.dmg$/, '')}-${check.version}.dmg`)
  if (installed !== null && compareVersions(check.version, installed) <= 0) {
    // 这个版本已经装上了：上次升级成功后留下的安装包没有用了，删掉。
    await discardInstalledPackage(dest, check.version)
    return
  }
  if (adoptAttempted === dest) return
  const size = await fileSizeOf(dest)
  if (size === 0) return
  if (check.size !== null && check.size > 0 && size !== check.size) return
  adoptAttempted = dest
  download = { phase: 'verifying', version: check.version, percent: 100, receivedBytes: size, totalBytes: size, path: null, sha256: null, error: null }
  try {
    const expected = await fetchExpectedSha(check)
    if (expected === null) {
      // 拿不到远端哈希就不认领：不能让「已下载并校验」变成一句空话。
      download = { phase: 'idle', version: null, percent: 0, receivedBytes: 0, totalBytes: 0, path: null, sha256: null, error: null }
      await logDownload(`local package ${size}B not adopted: no remote sha`)
      return
    }
    const actual = await sha256File(dest)
    if (actual !== expected) {
      await fsp.rm(dest, { force: true }).catch(() => {})
      await logDownload(`discarded local package ${size}B: sha ${actual} != ${expected}`)
      download = { phase: 'error', version: check.version, percent: 0, receivedBytes: 0, totalBytes: check.size ?? 0, path: null, sha256: null, error: '本地安装包校验不通过，已删除，请重新下载' }
      return
    }
    download = { phase: 'ready', version: check.version, percent: 100, receivedBytes: size, totalBytes: size, path: dest, sha256: actual, error: null }
    await writeJson(DOWNLOAD_STATE_FILE, download).catch(() => {})
    await logDownload(`adopted local package ${size}B (${actual})`)
  } catch (error) {
    download = { phase: 'idle', version: null, percent: 0, receivedBytes: 0, totalBytes: 0, path: null, sha256: null, error: null }
    await logDownload(`local package ${size}B not adopted: ${messageOf(error)}`)
  }
}

/**
 * 从 `download.json` 把上次下载完成的包认回来（宿主重启后）。只核对文件还在、
 * 字节数没变，不重算 290 MB 的哈希；要完整校验时走 {@link adoptExistingDownload}。
 * @param {any} saved - download.json 的内容。
 * @returns {Promise<void>}
 */
async function restoreDownload(saved) {
  if (saved === null || typeof saved !== 'object') return
  if (saved.phase !== 'ready' || typeof saved.path !== 'string' || typeof saved.version !== 'string') return
  const installed = readInstalledVersion()
  if (installed !== null && compareVersions(saved.version, installed) <= 0) {
    // 升级已经成功（这个版本或更新的版本已在 /Applications 里）：旧包删掉，
    // download.json 也清掉，免得下次启动又认回一份已经不存在的包。
    await discardInstalledPackage(saved.path, saved.version)
    await fsp.rm(DOWNLOAD_STATE_FILE, { force: true }).catch(() => {})
    return
  }
  const size = await fileSizeOf(saved.path)
  if (size === 0 || size !== saved.receivedBytes) return
  download = {
    phase: 'ready',
    version: saved.version,
    percent: 100,
    receivedBytes: size,
    totalBytes: size,
    path: saved.path,
    sha256: typeof saved.sha256 === 'string' ? saved.sha256 : null,
    error: null,
  }
}

/**
 * 一次传输。从 `offset` 续传；服务器不认 Range（回 200）时改成整段重写。
 * @param {{ url: string, file: string, offset: number, sizeHint: number | null, signal: AbortSignal, onProgress: (received: number, total: number | null) => void }} input - 传输参数。
 * @returns {Promise<number>} 落盘后的文件总字节数。
 */
async function transferOnce({ url, file, offset, sizeHint, signal, onProgress }) {
  const idle = new AbortController()
  const idleReason = `空闲超过 ${Math.round(DOWNLOAD_IDLE_TIMEOUT_MS / 1000)} 秒`
  let timer = setTimeout(() => idle.abort(new Error(idleReason)), DOWNLOAD_IDLE_TIMEOUT_MS)
  const keepAlive = () => {
    clearTimeout(timer)
    timer = setTimeout(() => idle.abort(new Error(idleReason)), DOWNLOAD_IDLE_TIMEOUT_MS)
  }
  try {
    const headers = { 'user-agent': UA, accept: 'application/octet-stream' }
    if (offset > 0) headers.range = `bytes=${offset}-`
    const response = await fetch(url, { headers, signal: AbortSignal.any([signal, idle.signal]) })
    // 416：要的起点已经在文件尾，说明上次其实下完了。
    if (response.status === 416) return offset
    if (!response.ok) {
      const error = new Error(`HTTP ${response.status}`)
      error.status = response.status
      throw error
    }
    if (response.body === null) throw new Error('响应没有 body')
    const partial = response.status === 206
    const append = partial && offset > 0
    const total = partial
      ? (totalFromContentRange(response.headers.get('content-range')) ?? sizeHint ?? null)
      : (Number(response.headers.get('content-length')) || sizeHint || null)
    let received = append ? offset : 0
    onProgress(received, total)
    const handle = await fsp.open(file, append ? 'a' : 'w')
    try {
      for await (const chunk of response.body) {
        let written = 0
        while (written < chunk.length) {
          const { bytesWritten } = await handle.write(chunk, written, chunk.length - written)
          written += bytesWritten
          received += bytesWritten
        }
        keepAlive()
        onProgress(received, total)
      }
    } finally {
      await handle.close()
    }
    return received
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 断点续传 + 重试：每次尝试都从已落盘的字节继续，断流/超时/5xx 重试，
 * 4xx（404、403 之类）不重试。
 * @param {{ url: string, file: string, sizeHint: number | null, signal: AbortSignal }} input - 下载参数。
 * @returns {Promise<{ bytes: number, attempts: number }>} 落盘字节数与尝试次数。
 */
async function downloadWithRetry({ url, file, sizeHint, signal }) {
  let lastError = null
  let attempts = 0
  for (let attempt = 1; attempt <= DOWNLOAD_ATTEMPTS; attempt += 1) {
    attempts = attempt
    if (signal.aborted) throw signal.reason ?? new Error('已取消下载')
    const offset = await fileSizeOf(file)
    if (sizeHint !== null && sizeHint > 0 && offset >= sizeHint) return { bytes: offset, attempts }
    try {
      await logDownload(`attempt ${attempt}: from ${offset}B${sizeHint === null ? '' : ` of ${sizeHint}B`}`)
      const bytes = await transferOnce({
        url,
        file,
        offset,
        sizeHint,
        signal,
        onProgress: (received, total) => {
          download.receivedBytes = received
          download.totalBytes = total ?? sizeHint ?? 0
          download.percent = total !== null && total > 0 ? Math.min(99, Math.floor((received / total) * 100)) : 0
        },
      })
      return { bytes, attempts }
    } catch (error) {
      lastError = error
      if (signal.aborted) throw signal.reason ?? error
      const status = typeof error?.status === 'number' ? error.status : null
      await logDownload(`attempt ${attempt} failed: ${messageOf(error)}`)
      if (status !== null && status !== 408 && status !== 429 && status < 500) break
      if (attempt < DOWNLOAD_ATTEMPTS) {
        await new Promise(resolve => setTimeout(resolve, DOWNLOAD_RETRY_BASE_MS * attempt))
      }
    }
  }
  const error = lastError ?? new Error('下载失败')
  error.attempts = attempts
  throw error
}

/**
 * 失败文案：原因 + 试了几次 + 还留着多少（重试可续传）。
 * @param {unknown} error - 失败原因。
 * @param {number} kept - 已保留的字节数。
 * @param {number} attempts - 尝试次数。
 * @returns {string} 一句话。
 */
function describeDownloadFailure(error, kept, attempts) {
  const parts = [messageOf(error)]
  if (attempts > 0) parts.push(`已试 ${attempts} 次`)
  if (kept > 0) parts.push(`已保留 ${(kept / (1024 * 1024)).toFixed(1)} MB，重试可续传`)
  const text = parts.join('；')
  return text.length > 300 ? `${text.slice(0, 300)}…` : text
}

/** host 是否跑在 DSH 桌面壳里。 */
function isDesktopHost() {
  return Boolean(process.versions?.electron) || process.env.DSH_SHELL === '1'
}

/**
 * 读已安装应用的版本；优先 plutil，失败时退回 Info.plist 文本解析。
 * @returns {string | null} CFBundleShortVersionString。
 */
function readInstalledVersion() {
  const now = Date.now()
  if (versionCache !== null && now - versionCache.at < 15_000) return versionCache.value
  let value = null
  try {
    value = execFileSync('/usr/bin/plutil', [
      '-extract', 'CFBundleShortVersionString', 'raw', '-o', '-',
      join(APP_PATH, 'Contents/Info.plist'),
    ], { encoding: 'utf8', timeout: 3_000 }).trim() || null
  } catch {
    try {
      const plist = readFileSync(join(APP_PATH, 'Contents/Info.plist'), 'utf8')
      value = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/.exec(plist)?.[1]?.trim() ?? null
    } catch {
      value = null
    }
  }
  versionCache = { at: now, value }
  return value
}

/**
 * 拆一个能比较的版本号（semver 子集：主版本 + 预发布标识）。
 * @param {string} raw - 版本号，允许前缀 v。
 * @returns {{ major: number, minor: number, patch: number, pre: string[] }} 结构化版本。
 */
function parseVersion(raw) {
  const cleaned = String(raw ?? '').trim().replace(/^v/, '')
  const [core, ...rest] = cleaned.split('-')
  const [major, minor, patch] = core.split('.').map(part => Number.parseInt(part, 10) || 0)
  return { major, minor, patch, pre: rest.length > 0 ? rest.join('-').split('.') : [] }
}

/**
 * 按 semver 优先级比较两个版本。
 * @param {string} left - 左版本。
 * @param {string} right - 右版本。
 * @returns {number} 负数表示 left 更旧，0 相同，正数表示 left 更新。
 */
function compareVersions(left, right) {
  const a = parseVersion(left)
  const b = parseVersion(right)
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1
  }
  if (a.pre.length === 0 && b.pre.length === 0) return 0
  if (a.pre.length === 0) return 1
  if (b.pre.length === 0) return -1
  const length = Math.max(a.pre.length, b.pre.length)
  for (let index = 0; index < length; index += 1) {
    const x = a.pre[index]
    const y = b.pre[index]
    if (x === undefined) return -1
    if (y === undefined) return 1
    const nx = /^\d+$/.test(x)
    const ny = /^\d+$/.test(y)
    if (nx && ny) {
      const delta = Number(x) - Number(y)
      if (delta !== 0) return delta < 0 ? -1 : 1
      continue
    }
    if (nx) return -1
    if (ny) return 1
    if (x !== y) return x < y ? -1 : 1
  }
  return 0
}

/**
 * 一个 GitHub Release 是否可用作更新源。
 * @param {any} release - Releases API 的一项。
 * @returns {object | null} 规范化后的发布信息。
 */
function releaseFromApi(release) {
  if (release === null || typeof release !== 'object') return null
  const tag = String(release.tag_name ?? '')
  if (!tag.startsWith(RELEASE_VERSION_PREFIX) || release.draft === true) return null
  const version = tag.slice(RELEASE_VERSION_PREFIX.length)
  if (version === '') return null
  const assets = Array.isArray(release.assets) ? release.assets : []
  const dmg = assets.find(asset => asset?.name === DMG_NAME)
  if (dmg === undefined || typeof dmg.browser_download_url !== 'string') return null
  const sums = assets.find(asset => asset?.name === 'SHA256SUMS.txt')
  return {
    version,
    tag,
    publishedAt: typeof release.published_at === 'string' ? release.published_at : null,
    url: typeof release.html_url === 'string' ? release.html_url : `https://github.com/${REPO}/releases/tag/${tag}`,
    assetUrl: dmg.browser_download_url,
    shaUrl: typeof sums?.browser_download_url === 'string' ? sums.browser_download_url : null,
    size: Number.isFinite(dmg.size) ? dmg.size : null,
    source: 'api',
  }
}

/** 拉 Releases API。 */
async function fetchReleases() {
  const response = await fetch(API_RELEASES, {
    headers: { accept: 'application/vnd.github+json', 'user-agent': UA, 'x-github-api-version': '2022-11-28' },
    signal: AbortSignal.timeout(15_000),
  })
  if (!response.ok) throw new Error(`GitHub API HTTP ${response.status}`)
  const data = await response.json()
  if (!Array.isArray(data)) throw new Error('GitHub API 返回格式异常')
  return data
}

/**
 * 从 `releases.atom` 解析所有 `intel-v*` Release（含预发布）。
 * @param {string} xml - atom feed 文本。
 * @returns {object[]} 规范化后的发布信息列表。
 */
export function releasesFromAtom(xml) {
  const releases = []
  for (const block of String(xml ?? '').split('<entry').slice(1)) {
    const href = /<link\b[^>]*\bhref="([^"]+\/releases\/tag\/[^"]+)"/.exec(block)?.[1]
    if (href === undefined) continue
    const tag = href.slice(href.lastIndexOf('/') + 1)
    if (!tag.startsWith(RELEASE_VERSION_PREFIX)) continue
    const version = tag.slice(RELEASE_VERSION_PREFIX.length)
    if (version === '') continue
    const updated = /<updated>([^<]+)<\/updated>/.exec(block)?.[1]
    releases.push({
      version,
      tag,
      publishedAt: updated ?? null,
      url: href,
      assetUrl: `https://github.com/${REPO}/releases/download/${tag}/${DMG_NAME}`,
      shaUrl: `https://github.com/${REPO}/releases/download/${tag}/SHA256SUMS.txt`,
      size: null,
      source: 'static',
    })
  }
  return releases
}

/**
 * API 不可用时的兜底：`releases.atom`。
 * feed 里所有 `intel-v*`（含预发布）都解析出来，再按渠道过滤、按版本号取最高，
 * 语义与 API 路径一致；下载走带 tag 的版本化地址，不经过 `/releases/latest`。
 * @param {string} channel - `stable` 或 `latest`。
 * @returns {Promise<object | null>} 规范化后的发布信息；渠道无匹配时为 null。
 */
async function latestFromStatic(channel) {
  const response = await fetch(ATOM_RELEASES, {
    headers: { 'user-agent': UA, accept: 'application/atom+xml' },
    signal: AbortSignal.timeout(15_000),
  })
  if (!response.ok) throw new Error(`releases.atom HTTP ${response.status}`)
  const releases = releasesFromAtom(await response.text())
  let release = null
  for (const candidate of releases) {
    if (!matchesChannel(candidate.version, channel)) continue
    if (release === null || compareVersions(candidate.version, release.version) > 0) release = candidate
  }
  return release
}

/**
 * 发布是否符合当前渠道。
 * - `stable`（正式版）：正式版本号，或上游 rc 预发布（`x.y.z-rc.N`）；
 *   alpha / beta 等其它预发布不收。官方 stable 渠道同样接受预发布，默认渠道
 *   对齐官方策略。
 * - `latest`（最新构建）：所有构建，含 alpha。
 * @param {string} version - 版本号，允许前缀 v。
 * @param {string} channel - 渠道 id。
 * @returns {boolean} 符合时为 true。
 */
export function matchesChannel(version, channel) {
  if (channel !== 'stable') return true
  const { pre } = parseVersion(version)
  if (pre.length === 0) return true
  return pre.length === 2 && pre[0] === 'rc' && /^\d+$/.test(pre[1])
}

/** 执行一次远端检查（60 秒内的结果直接复用）。 */
async function performCheck() {
  if (checkTask !== null) return checkTask
  const channel = settings.channel
  checkTask = (async () => {
    check = { ...check, channel, checking: true }
    try {
      let release = null
      try {
        const releases = await fetchReleases()
        for (const item of releases) {
          const candidate = releaseFromApi(item)
          if (candidate === null || !matchesChannel(candidate.version, channel)) continue
          if (release === null || compareVersions(candidate.version, release.version) > 0) release = candidate
        }
        if (release === null) {
          if (channel === 'stable') {
            // 正式渠道没有匹配版本不算失败，界面会显示「正式版暂无发布」。
            check = { ...EMPTY_CHECK, channel, checkedAt: new Date().toISOString(), error: null, checking: false }
            await writeJson(CACHE_FILE, check).catch(() => {})
            return
          }
          throw new Error('仓库里还没有 intel-v* Release')
        }
      } catch (apiError) {
        release = await latestFromStatic(channel)
        if (release === null) {
          check = { ...EMPTY_CHECK, channel, checkedAt: new Date().toISOString(), error: null, checking: false }
          await writeJson(CACHE_FILE, check).catch(() => {})
          return
        }
      }
      check = { ...release, channel, checkedAt: new Date().toISOString(), error: null, checking: false }
      await writeJson(CACHE_FILE, check).catch(() => {})
      await adoptExistingDownload().catch(() => {})
    } catch (error) {
      check = { ...check, channel, checkedAt: new Date().toISOString(), error: messageOf(error), checking: false }
    } finally {
      checkTask = null
    }
  })()
  return checkTask
}

/** 读 SHA256SUMS.txt 里的首个哈希；拿不到回 null。 */
async function fetchExpectedSha(state) {
  if (typeof state.shaUrl !== 'string') return null
  const response = await fetch(state.shaUrl, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(20_000) })
  if (!response.ok) return null
  const text = await response.text()
  const match = /[a-f0-9]{64}/i.exec(text)
  return match === null ? null : match[0].toLowerCase()
}

/**
 * 计算文件 SHA256。
 * @param {string} file - 文件路径。
 * @returns {Promise<string>} 小写十六进制摘要。
 */
function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(file)
    stream.on('data', chunk => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

/** 状态快照；不含网络请求。 */
async function snapshot() {
  const installed = readInstalledVersion()
  const available = installed !== null && check.version !== null && compareVersions(check.version, installed) > 0
  const lastInstall = await readJson(LAST_INSTALL_FILE)
  return {
    ok: true,
    platform: process.platform,
    supported: process.platform === 'darwin' && process.arch === 'x64',
    desktop: isDesktopHost(),
    appPath: APP_PATH,
    appInstalled: installed !== null,
    installedVersion: installed,
    channel: settings.channel,
    channels: [...CHANNELS],
    latest: check.version === null ? null : {
      version: check.version,
      tag: check.tag,
      publishedAt: check.publishedAt,
      url: check.url,
      size: check.size,
      source: check.source,
    },
    updateAvailable: available,
    checkedAt: check.checkedAt,
    checking: check.checking,
    checkError: check.error,
    download: {
      phase: download.phase,
      version: download.version,
      percent: download.percent,
      receivedBytes: download.receivedBytes,
      totalBytes: download.totalBytes,
      error: download.error,
    },
    install: {
      phase: install.phase,
      version: install.version,
      startedAt: install.startedAt,
      error: install.error,
      last: lastInstall !== null && typeof lastInstall.ok === 'boolean' ? lastInstall : null,
    },
    repoUrl: `https://github.com/${REPO}/releases`,
  }
}

/**
 * 后台下载 + 校验；调用方立即拿到 202，后续用 status 轮询进度。
 * @param {string | null} version - 用户确认的版本，必须和当前检查结果一致。
 */
async function startDownload(version) {
  if (process.platform !== 'darwin' || process.arch !== 'x64') throw new RouteError(409, '仅 macOS Intel 可用')
  if (downloadTask !== null) throw new RouteError(409, '已有下载在进行')
  if (check.version === null) throw new RouteError(409, '请先检查更新')
  if (version !== null && version !== undefined && version !== check.version) throw new RouteError(409, '版本信息已变化，请重新检查更新')
  const installed = readInstalledVersion()
  if (installed !== null && compareVersions(check.version, installed) <= 0) throw new RouteError(409, '当前已是最新版本')
  const state = check
  const dest = join(DOWNLOAD_DIR, `${DMG_NAME.replace(/\.dmg$/, '')}-${state.version}.dmg`)
  const tmp = `${dest}.part`
  // 上次没下完的部分直接接着用：界面一打开就显示已有进度。
  const already = await fileSizeOf(tmp)
  download = { phase: 'downloading', version: state.version, percent: 0, receivedBytes: already, totalBytes: state.size ?? 0, path: null, sha256: null, error: null }
  const controller = new AbortController()
  downloadAbort = controller
  downloadTask = (async () => {
    let attempts = 0
    try {
      await fsp.mkdir(DOWNLOAD_DIR, { recursive: true })
      await logDownload(`start ${state.version} from ${already}B (${state.assetUrl})`)
      let expected = null
      // 一轮 = 传输（内部含重试）+ 校验；校验不过就丢掉重下一轮，最多两轮。
      for (let round = 1; round <= 2; round += 1) {
        const result = await downloadWithRetry({ url: state.assetUrl, file: tmp, sizeHint: state.size, signal: controller.signal })
        attempts += result.attempts
        download.phase = 'verifying'
        download.receivedBytes = result.bytes
        expected = await fetchExpectedSha(state)
        if (expected === null) throw new Error('远端没有可用的 SHA256SUMS.txt')
        const actual = await sha256File(tmp)
        if (actual === expected) {
          await fsp.rename(tmp, dest)
          await logDownload(`verified ${actual} after ${attempts} attempt(s)`)
          // 只保留这一版安装包，历史下载和断点残留一起清掉。
          try {
            const entries = await fsp.readdir(DOWNLOAD_DIR)
            await Promise.all(entries
              .filter(name => (name.endsWith('.dmg') || name.endsWith('.part')) && join(DOWNLOAD_DIR, name) !== dest)
              .map(name => fsp.rm(join(DOWNLOAD_DIR, name), { force: true }).catch(() => {})))
          } catch {
            /* 清理失败不影响本次下载 */
          }
          download = { phase: 'ready', version: state.version, percent: 100, receivedBytes: result.bytes, totalBytes: download.totalBytes, path: dest, sha256: actual, error: null }
          // 落盘，宿主重启后还能认回这份包，不用重下 290 MB。
          await writeJson(DOWNLOAD_STATE_FILE, download).catch(() => {})
          return
        }
        // 续传过的文件可能拼错，整份丢掉再下一轮（只给一次机会）。
        await logDownload(`sha mismatch (round ${round}): got ${actual}`)
        await fsp.rm(tmp, { force: true }).catch(() => {})
        if (round === 2) break
        download = { ...download, phase: 'downloading', percent: 0, receivedBytes: 0, totalBytes: state.size ?? 0 }
      }
      throw new Error('SHA256 校验不通过，已删除残缺的安装包')
    } catch (error) {
      // 失败的 .part 留着：下次「重试下载」从断点继续，不重新拉几百 MB。
      const kept = await fileSizeOf(tmp)
      const aborted = controller.signal.aborted
      const tried = typeof error?.attempts === 'number' ? error.attempts : attempts
      await logDownload(`stopped: ${aborted ? 'download aborted' : messageOf(error)} (kept ${kept}B)`)
      download = {
        phase: 'error',
        version: state.version,
        percent: 0,
        receivedBytes: kept,
        totalBytes: download.totalBytes ?? state.size ?? 0,
        path: null,
        sha256: null,
        error: aborted ? '已取消下载' : describeDownloadFailure(error, kept, tried),
      }
    } finally {
      downloadAbort = null
      downloadTask = null
    }
  })()
  return snapshot()
}

/** bash 单引号字面量。 */
function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}

/** AppleScript 双引号字符串转义。 */
function appleScriptQuote(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

/** 双引号 shell 字符串转义。 */
function shellDoubleQuote(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\$/g, '\\$').replace(/`/g, '\\`')
}

/**
 * 生成 root 安装脚本。模板放在 installer.sh 里，方便直接 review 和做
 * `bash -n`；所有需要 sudo 的动作都在这里，由 osascript 以管理员权限分离
 * 运行，所以应用退出不会打断它。
 * @param {{ version: string, dmg: string, resultFile: string, logFile: string }} input - 安装参数。
 * @returns {string} bash 脚本。
 */
function renderInstaller(input) {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0
  const gid = typeof process.getgid === 'function' ? process.getgid() : 0
  const template = readFileSync(new URL('./installer.sh', import.meta.url), 'utf8')
  return template
    .replaceAll('@@LOG@@', shellDoubleQuote(input.logFile))
    .replaceAll('@@APP@@', shellDoubleQuote(APP_PATH))
    .replaceAll('@@DMG@@', shellDoubleQuote(input.dmg))
    .replaceAll('@@EXPECT@@', shellDoubleQuote(input.version))
    .replaceAll('@@RESULT@@', shellDoubleQuote(input.resultFile))
    .replaceAll('@@UID@@', String(uid))
    .replaceAll('@@GID@@', String(gid))
}

/**
 * 下载完成后，把安装交给管理员权限的分离脚本。
 */
async function scheduleInstall() {
  if (process.platform !== 'darwin' || process.arch !== 'x64') throw new RouteError(409, '仅 macOS Intel 可用')
  const appInstalled = readInstalledVersion()
  if (appInstalled === null) throw new RouteError(409, `未检测到 ${APP_PATH}`)
  if (download.phase !== 'ready' || download.path === null || download.version === null) throw new RouteError(409, '更新包尚未下载并校验完成')
  if (compareVersions(download.version, appInstalled) <= 0) throw new RouteError(409, '当前已是最新版本')
  if (install.phase === 'scheduled') throw new RouteError(409, '安装已经在进行')
  await fsp.mkdir(STATE_DIR, { recursive: true })
  await fsp.mkdir(DOWNLOAD_DIR, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const scriptFile = join(STATE_DIR, `install-${stamp}.sh`)
  await fsp.writeFile(scriptFile, renderInstaller({
    version: download.version,
    dmg: download.path,
    resultFile: LAST_INSTALL_FILE,
    logFile: LOG_FILE,
  }), { mode: 0o755 })
  install = { phase: 'scheduled', version: download.version, startedAt: new Date().toISOString(), error: null }
  // 不能用 nohup：`do shell script` 没有控制终端，macOS 的 nohup 直接以
  // "can't detach from console: Inappropriate ioctl for device" 退出，脚本
  // 一次都没跑起来。子 shell 加显式 fd 重定向就够：父进程退出后脚本被
  // launchd 领养，应用被杀时也不会跟着走。
  const command = `( /bin/bash ${shellQuote(scriptFile)} </dev/null >> ${shellQuote(LOG_FILE)} 2>&1 & )`
  const script = `do shell script "${appleScriptQuote(command)}" with administrator privileges`
  let child
  try {
    child = spawn('/usr/bin/osascript', ['-e', script], { detached: true, stdio: ['ignore', 'ignore', 'pipe'] })
  } catch (error) {
    install = { phase: 'error', version: download.version, startedAt: null, error: messageOf(error) }
    throw error
  }
  let stderr = ''
  child.stderr?.on('data', (chunk) => { stderr += String(chunk) })
  child.on('exit', (code) => {
    if (code === 0) return
    // 走到这里说明应用还活着：管理员授权被取消或 osascript 失败。
    install = { phase: 'error', version: download.version, startedAt: null, error: stderr.trim() !== '' ? messageOf(stderr.trim()) : '管理员授权被取消' }
  })
  child.unref()
  // 脚本要是没起来，应用就不会被退出，界面会永远停在「已请求管理员授权」。
  // 30 秒后宿主还活着就说明这一步没成：把安装日志的尾巴摆到界面上，按钮也
  // 恢复可用，不用去翻 ~/.dsh。
  const watchdog = setTimeout(() => {
    if (install.phase !== 'scheduled') return
    lastLogLine(LOG_FILE).then((line) => {
      if (install.phase !== 'scheduled') return
      install = {
        phase: 'error',
        version: download.version,
        startedAt: null,
        error: line === '' ? '安装脚本没有启动，详见 install.log' : `安装脚本没有启动：${line}`,
      }
    }).catch(() => {})
  }, 30_000)
  watchdog.unref?.()
  return snapshot()
}

/**
 * 只接受本机页面发来的请求：回环 TCP 对端、回环 Host、无代理头，
 * `sec-fetch-site` 为空或 same-origin。
 * @param {import('node:http').IncomingMessage} req - 请求。
 * @returns {boolean} 可信时为 true。
 */
function trustedRequest(req) {
  const address = req.socket.remoteAddress
  if (address !== '127.0.0.1' && address !== '::1' && address !== '::ffff:127.0.0.1') return false
  const site = req.headers['sec-fetch-site']
  if (site !== undefined && site !== 'same-origin') return false
  if (req.headers.forwarded !== undefined
    || req.headers['x-forwarded-for'] !== undefined
    || req.headers['x-real-ip'] !== undefined) return false
  const host = req.headers.host
  if (typeof host !== 'string') return false
  const name = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':')[0]
  return name === '127.0.0.1' || name === 'localhost' || name === '[::1]' || name === '::1'
}

/** 统一 JSON 响应。 */
function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

/** 包一层：方法校验 + 本机来源校验 + 错误兜底。 */
function handler(method, action) {
  return async (req, res) => {
    if (req.method !== method) {
      res.writeHead(405, { allow: method })
      res.end()
      return
    }
    if (!trustedRequest(req)) {
      sendJson(res, 403, { ok: false, error: '只接受本机页面发来的请求' })
      return
    }
    try {
      await action(req, res)
    } catch (error) {
      sendJson(res, error instanceof RouteError ? error.status : 500, { ok: false, error: messageOf(error) })
    }
  }
}

/** 从 query 里读一个参数。 */
function queryOf(req, name) {
  const url = new URL(req.url ?? '/', 'http://localhost')
  return url.searchParams.get(name)
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx - host 上下文。
 */
export function apply(ctx) {
  // 渠道选择和上次检查结果都落盘，重启后先显示缓存，再按需刷新。
  Promise.all([readJson(CONFIG_FILE), readJson(CACHE_FILE), readJson(DOWNLOAD_STATE_FILE)]).then(([saved, cached, savedDownload]) => {
    if (saved !== null && typeof saved.channel === 'string' && CHANNELS.has(saved.channel)) settings = { ...settings, channel: saved.channel }
    void restoreDownload(savedDownload)
    if (cached === null) return
    const restored = { ...EMPTY_CHECK, ...cached }
    if (restored.channel !== settings.channel) return
    if (typeof restored.version === 'string' && restored.version !== '') check = { ...restored, checking: false, error: null }
  }).catch(() => {})

  ctx.effect(() => () => {
    downloadAbort?.abort()
    versionCache = null
  }, 'dsh-mac-intel-update: abort pending download')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTE_STATUS,
    handler: handler('GET', async (_req, res) => {
      sendJson(res, 200, await snapshot())
    }),
  }), 'dsh-mac-intel-update: status route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTE_CHECK,
    handler: handler('POST', async (req, res) => {
      if (queryOf(req, 'refresh') !== '1' && check.checkedAt !== null) {
        const age = Date.now() - Date.parse(check.checkedAt)
        if (Number.isFinite(age) && age < 60_000) {
          sendJson(res, 200, await snapshot())
          return
        }
      }
      await performCheck()
      sendJson(res, 200, await snapshot())
    }),
  }), 'dsh-mac-intel-update: check route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTE_DOWNLOAD,
    handler: handler('POST', async (req, res) => {
      const version = queryOf(req, 'version')
      const state = await startDownload(version)
      sendJson(res, 202, state)
    }),
  }), 'dsh-mac-intel-update: download route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTE_CHANNEL,
    handler: handler('POST', async (req, res) => {
      const value = queryOf(req, 'value')
      if (typeof value !== 'string' || !CHANNELS.has(value)) {
        sendJson(res, 400, { ok: false, error: '不支持的更新渠道' })
        return
      }
      if (settings.channel !== value) {
        // 等正在跑的检查结束，避免旧渠道的结果覆盖新选择。
        if (checkTask !== null) await checkTask.catch(() => {})
        settings = { ...settings, channel: value }
        await writeJson(CONFIG_FILE, settings).catch(() => {})
        downloadAbort?.abort()
        downloadAbort = null
        download = { phase: 'idle', version: null, percent: 0, receivedBytes: 0, totalBytes: 0, path: null, sha256: null, error: null }
        install = { phase: 'idle', version: null, startedAt: null, error: null }
        check = { ...EMPTY_CHECK, channel: value }
        await performCheck()
      }
      sendJson(res, 200, await snapshot())
    }),
  }), 'dsh-mac-intel-update: channel route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTE_INSTALL,
    handler: handler('POST', async (req, res) => {
      const version = queryOf(req, 'version')
      if (download.version !== null && version !== null && version !== download.version) {
        sendJson(res, 409, { ok: false, error: '下载的版本和确认的版本不一致，请重新下载' })
        return
      }
      const state = await scheduleInstall()
      sendJson(res, 202, state)
    }),
  }), 'dsh-mac-intel-update: install route')

  ctx.logger?.('dsh-mac-intel-update')?.info('routes ready at %s', ROUTE_PREFIX)
}
