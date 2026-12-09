/**
 * 发布版本号的计算规则。
 *
 * 这是 release-plugin.yml 里那段内联 shell 的等长实现：workflow 改规则时
 * 这里必须一起改，否则测试给了假的安全感。测的是「下一次发布用哪个版本号」，
 * 不是 npm 的 semver 全语义——所以只覆盖仓库里实际会出现的那几种输入。
 *
 *   node plugin/test/version.test.mjs
 */
import assert from 'node:assert/strict'

/**
 * 从当前版本算出本次要发布的版本。
 * @param {string} current - package.json 里的 version。
 * @returns {string} patch 位 + 1，预发布后缀丢弃。
 */
function nextReleaseVersion(current) {
  const base = current.split('-')[0]
  const [major, minor, patch] = base.split('.')
  return `${major}.${minor}.${Number(patch) + 1}`
}

const cases = [
  // 常规发布：patch 自增
  ['0.2.1', '0.2.2'],
  ['0.2.9', '0.2.10', '十位进位不能变成 0.2.91'],
  ['1.0.0', '1.0.1'],
  // 预发布：后缀丢掉，回到正式线
  ['0.2.1-beta.3', '0.2.2'],
  ['0.2.1-rc.1', '0.2.2'],
  // 上游桌面版的版本号形状不影响插件：intel-v 前缀在 index.js 里剥，这里看不到
  ['0.1.0', '0.1.1'],
]

for (const [input, expected, why] of cases) {
  const actual = nextReleaseVersion(input)
  assert.equal(actual, expected, `${input} → ${actual}，期望 ${expected}${why === undefined ? '' : `（${why}）`}`)
}

// 发布版本必须严格大于当前版本，否则 npm 会以「版本已存在」失败。
function cmp(a, b) {
  const pa = a.split('-')[0].split('.').map(Number)
  const pb = b.split('-')[0].split('.').map(Number)
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i]
  }
  return 0
}
for (const [input] of cases) {
  const next = nextReleaseVersion(input)
  assert.ok(cmp(next, input.split('-')[0]) > 0, `${next} 必须大于 ${input} 的正式部分`)
}

console.log(`version: ${cases.length} 个用例通过`)
