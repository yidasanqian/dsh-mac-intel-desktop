/**
 * 更新渠道的版本筛选规则。
 *
 * stable（正式版，默认）对齐官方桌面版更新策略：接受正式版本号与上游 rc
 * 预发布（0.3.0-rc.4），不收 alpha / beta 等其它预发布；latest 收所有构建。
 *
 *   node plugin/test/channel.test.mjs
 */
import assert from 'node:assert/strict'
import { matchesChannel } from '../index.js'

const cases = [
  // [版本, 渠道, 是否符合]
  ['0.3.0', 'stable', true],
  ['0.3.0', 'latest', true],
  ['0.3.0-rc.1', 'stable', true, '上游 rc 属于正式版渠道'],
  ['0.3.0-rc.5', 'latest', true],
  ['0.4.0-alpha.1', 'stable', false, 'alpha 不进正式版'],
  ['0.4.0-alpha.1', 'latest', true],
  ['0.4.0-beta.2', 'stable', false],
  ['0.4.0-rc.1.2', 'stable', false, '只认 rc.N'],
  ['0.4.0-rc', 'stable', false],
  ['0.4.0-rc.x', 'stable', false],
  ['v0.3.0-rc.4', 'stable', true, '允许 v 前缀'],
  ['0.4.0-test.1', 'stable', false],
  ['0.4.0-test.1', 'latest', true],
]

for (const [version, channel, expected, why] of cases) {
  assert.equal(
    matchesChannel(version, channel),
    expected,
    `${version} @ ${channel} 应为 ${expected}${why === undefined ? '' : `（${why}）`}`,
  )
}

console.log(`channel: ${cases.length} 个用例通过`)
