# dsh-mac-intel-desktop

**中文** | [English](README.en.md)

**DSH Mac Desktop · Intel（x86_64）版** — 给 **Mac Intel** 机器用的 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）桌面版构建与分发，附更新器。

上游官方桌面版只发 `macos-arm64.dmg`，官网对 Intel 机型直接提示不支持。本仓库做一件事：在上游源码 tag 上构建 x86_64 包、发到 Release，再配更新入口。**非官方项目**，不改上游源码。要求 macOS 13+ / Intel。

## 安装

1. 从 [Releases](https://github.com/yidasanqian/dsh-mac-intel-desktop/releases/latest) 下载 `dsh-mac-intel-latest.dmg`，拖 `DeepSeek Harness.app` 进「应用程序」
2. 包是 ad-hoc 签名，首次打开前清隔离属性，否则被 Gatekeeper 拦：

```sh
sudo xattr -dr com.apple.quarantine "/Applications/DeepSeek Harness.app"
```

校验安装包：`shasum -a 256 -c SHA256SUMS.txt`

## 更新

未签名构建没有 Electron 自动更新源。三种入口读同一个 Release，任选其一：

**插件（推荐，图形化）。** 本插件收录在 [dsh-market](https://github.com/dsh-market/dsh-market)，DSH 不自带市场，先装它再装插件：

1. 没有市场：DSH → 插件 → 添加插件，输入 `dshmarket` 安装并启用
2. 插件市场 → 发现，搜 `dsh-mac-intel-update`，安装
3. 装好后 **设置 → 通用** 多出「更新渠道 · Mac Intel」一行

检查、下载校验、安装都在这一行里完成；安装要 macOS 管理员授权，插件不会绕过系统弹窗。下载缓存和日志在 `~/.dsh/dsh-mac-intel-update/`。

不走市场也行：DSH → 插件 → 添加插件 里输入 `github:yidasanqian/dsh-mac-intel-desktop#path:/plugin`，或选本地 [`plugin/`](plugin/) 目录。

**脚本。** 读 `releases.atom` 里所有 `intel-v*` Release，按版本号取最高，和 app 的 `CFBundleShortVersionString` 比对，有差异就下载、校验 SHA256、挂载、退出 app、替换 bundle、清 quarantine：

```sh
curl -fsSL https://raw.githubusercontent.com/yidasanqian/dsh-mac-intel-desktop/main/updater/dsh-mac-intel-update.sh -o /tmp/dsh-mac-intel-update.sh
chmod +x /tmp/dsh-mac-intel-update.sh && /tmp/dsh-mac-intel-update.sh          # 检查并安装
/tmp/dsh-mac-intel-update.sh --check                                          # 只检查
```

**每天自动提醒。** 只弹通知，不自动装：

```sh
git clone https://github.com/yidasanqian/dsh-mac-intel-desktop.git
cd dsh-mac-intel-desktop
./updater/install-agent.sh              # 每天 19:00 检查
./updater/install-agent.sh --uninstall
```

## 版本与构建

- 跟随上游 `dsh-v*` tag，含 `-rc` / `-alpha`；[sync.yml](.github/workflows/sync.yml) 每 2 小时比对一次，有新 tag 才派发 [build.yml](.github/workflows/build.yml)。push 不触发构建
- 上游发版到这里的包出现通常延迟 1–4 小时。`version.txt` 就是上游版本号
- 构建：`macos-15-intel` runner 上 checkout 上游 tag → 从 npm 取同版本 `@deepseek-ai/dsh-cua-macos` 的已签名 helper 注入 → `pnpm run package:desktop:mac:x64:unsigned` → 发 Release（含 `SHA256SUMS.txt` / `source.txt`）
- 手动构建：Actions → Build macOS Intel DMG → Run workflow，`source_ref` 填 tag，留空取上游最新

## 已知限制

- 未签名未公证，每次都换 ad-hoc 签名，企业 MDM 可能直接拒绝运行
- 单次构建 45–90 分钟，Intel runner 磁盘有限，上游变大可能构建失败（见日志）
- 只出 dmg，无 zip、无增量更新
- 上游是 developer preview，插件可能随版本失效

## 许可与商标

构建脚本 MIT（[LICENSE](LICENSE)）；打包的上游代码 MIT，版权归 DeepSeek（[NOTICE](NOTICE)）。"DeepSeek Harness" 是 DeepSeek 注册商标，本项目用允许的 "DSH" 缩写，不代表官方认可。
