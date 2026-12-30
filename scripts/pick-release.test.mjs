/**
 * sync.yml 的待构建版本选择规则。
 *
 * 回归用例来自 issue #3：2026-12-29 上游在两次同步之间连发 0.4.0-rc.2 与
 * 0.4.1-alpha.1，旧逻辑只看上游最新版，构建完 alpha.1 后 rc.2 被永久跳过
 * （更早的 0.4.0-alpha.3 也被同样跳过）。
 *
 *   node scripts/pick-release.test.mjs
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const jqFile = fileURLToPath(new URL('./pick-release.jq', import.meta.url))

function pick(upstream, built) {
  return execFileSync('jq', [
    '-rn',
    '--argjson', 'upstream', JSON.stringify(upstream),
    '--argjson', 'built', JSON.stringify(built),
    '-f', jqFile,
  ], { encoding: 'utf8' }).trim()
}

// 2026-12-30 的真实快照：上游比本仓库多出 rc.2 / alpha.3，以及仓库建立前的历史版本
const upstream = [
  'dsh-v0.4.1-alpha.1',
  'dsh-v0.4.0-rc.2',
  'dsh-v0.4.0-rc.1',
  'dsh-v0.4.0-alpha.3',
  'dsh-v0.4.0-alpha.2',
  'dsh-v0.3.0-rc.1',
  'dsh-v0.2.3-alpha.2',
  'dsh-v0.2.3-alpha.1',
  'dsh-v0.2.2-rc.5',
]
const built = [
  'intel-v0.4.1-alpha.1',
  'intel-v0.4.0-rc.1',
  'intel-v0.4.0-alpha.2',
  'intel-v0.3.0-rc.1',
  'intel-v0.2.3-alpha.2',
]

const cases = [
  // [说明, 上游 tag, 已构建 tag, 期望]
  ['最新版已构建时回填最新的缺失版本', upstream, built, 'dsh-v0.4.0-rc.2'],
  ['rc.2 构建后接着回填 alpha.3', upstream, ['intel-v0.4.0-rc.2', ...built], 'dsh-v0.4.0-alpha.3'],
  ['缺口补齐后不再派发', upstream, ['intel-v0.4.0-rc.2', 'intel-v0.4.0-alpha.3', ...built], ''],
  ['不追仓库建立前的上游历史版本', ['dsh-v0.2.3-alpha.2', 'dsh-v0.2.3-alpha.1', 'dsh-v0.2.2-rc.5'], ['intel-v0.2.3-alpha.2'], ''],
  ['本地还没有任何 Release 时只取上游最新版', upstream, [], 'dsh-v0.4.1-alpha.1'],
  ['上游没有 dsh-v* 时无输出', [], built, ''],
]

for (const [why, up, done, expected] of cases) {
  const actual = pick(up, done)
  assert.equal(actual, expected, `${why}：期望 ${expected || '（无）'}，实际 ${actual || '（无）'}`)
}

console.log(`pick-release: ${cases.length} 个用例通过`)
