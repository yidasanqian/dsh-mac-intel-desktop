/**
 * 安装脚本模板的结构性检查。
 *
 * 0.3.0-rc.4 的更新事故：脚本先 `rm -rf` 旧 bundle 再往原路径 ditto，写到一半
 * 被 macOS 拒绝（一串 "Operation not permitted"），旧版本没了、新版本半残，
 * 应用起不来。这里把当时的错误形态固化成断言：渲染后的脚本必须先把新包复制到
 * 暂存目录、校验通过后才 rename 换入，失败要能保留/回滚旧版本。
 *
 *   node plugin/test/installer.test.mjs
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const templatePath = fileURLToPath(new URL('../installer.sh', import.meta.url))
const template = readFileSync(templatePath, 'utf8')

const rendered = template
  .replaceAll('@@LOG@@', '/tmp/dsh install.log')
  .replaceAll('@@APP@@', '/Applications/DeepSeek Harness.app')
  .replaceAll('@@DMG@@', '/tmp/dsh.dmg')
  .replaceAll('@@EXPECT@@', '0.3.0-rc.4')
  .replaceAll('@@RESULT@@', '/tmp/last-install.json')
  .replaceAll('@@UID@@', '501')
  .replaceAll('@@GID@@', '20')

// 占位符必须全部替换掉，漏一个脚本里就会留下字面量 @@...@@。
assert.ok(!/@@[A-Z]+@@/.test(rendered), '渲染后仍有未替换的占位符')

// 语法检查：bash -n 不执行脚本，只解析。
const dir = mkdtempSync(join(tmpdir(), 'dsh-installer-test-'))
try {
  const scriptFile = join(dir, 'install.sh')
  writeFileSync(scriptFile, rendered, { mode: 0o755 })
  execFileSync('/bin/bash', ['-n', scriptFile], { stdio: 'pipe' })
} finally {
  rmSync(dir, { recursive: true, force: true })
}

const indexOf = (needle) => {
  const at = rendered.indexOf(needle)
  assert.ok(at >= 0, `脚本里找不到：${needle}`)
  return at
}

// 不允许再出现「先删旧包」的写法：旧 bundle 在换入前必须一直在。
assert.ok(!/^\s*\/bin\/rm -rf "\$APP"\s*$/m.test(rendered), '不能在复制前 rm -rf 旧 bundle')

// 关键步骤顺序：暂存复制 → 校验 → 移走旧包 → 换入 → 失败回滚。
const stage = indexOf('mktemp -d "$APP_DIR/.dsh-install.XXXXXX"')
const ditto = indexOf('/usr/bin/ditto "$MNT/DeepSeek Harness.app" "$STAGE_APP"')
const verify = indexOf('codesign -v --deep --strict "$STAGE_APP"')
const moveOld = indexOf('/bin/mv "$APP" "$OLD"')
const moveNew = indexOf('/bin/mv "$STAGE_APP" "$APP"')
const rollback = indexOf('/bin/mv "$OLD" "$APP"')
assert.ok(stage < ditto && ditto < verify && verify < moveOld && moveOld < moveNew, '暂存→复制→校验→移走旧包→换入 的顺序不对')
assert.ok(moveNew < rollback, '换入失败后的回滚必须在换入之后')

// 旧包在新包就位前不能被删除：唯一一次 rm -rf "$OLD" 必须出现在换入之后。
const rmOld = indexOf('/bin/rm -rf "$OLD" "$STAGE_PARENT"')
assert.ok(rmOld > moveNew, '旧包只能在换入成功后删除')

// 升级成功后必须真的删旧包：删除后要检查还在不在，删不掉要在回执里带上。
const removeSection = rendered.slice(indexOf('echo "remove old bundle $OLD"'))
assert.ok(removeSection.includes('if [ -e "$OLD" ]; then'), '删完旧包要检查是否还在')
assert.ok(removeSection.includes('OLD_LEFT='), '旧包删不掉要记进回执')
assert.ok(rendered.includes('已更新到 ${NEW}${OLD_LEFT}'), '成功回执要带上旧包残留信息')
// 换入成功后置 SWAPPED=1，cleanup 兜底只在 SWAPPED=1 时才删旧包（失败时 OLD 是唯一副本，不能删）。
assert.ok(rendered.includes('SWAPPED=1'), '换入成功后要置 SWAPPED=1')
const cleanupBlock = rendered.slice(indexOf('cleanup() {'), indexOf('trap cleanup EXIT'))
assert.ok(cleanupBlock.includes('[ "$SWAPPED" -eq 1 ]'), 'cleanup 只能在换入成功后删旧包')
// 以前失败/中断留下的暂存目录和旧包也要在成功后被扫掉。
assert.ok(rendered.includes('"$APP_DIR/.dsh-install."*'), '要清扫遗留的暂存目录')
assert.ok(rendered.includes('.old."*".app'), '要清扫遗留的旧包')

// 校验项不能少：版本、文件数、运行时关键文件、签名。
for (const needle of ['CFBundleShortVersionString', 'SRC_COUNT', 'NEW_COUNT', 'primary-runtime/runtime.json', 'runtime/versions.json', 'codesign']) {
  assert.ok(rendered.includes(needle), `校验缺少：${needle}`)
}

// 失败分支都要留回执且不动旧版本（除了换入失败时回滚）。
assert.ok(rendered.includes('复制新版本失败（旧版本保持不动）'))
assert.ok(rendered.includes('已回滚到旧版本'))

console.log('installer: 结构检查通过')
