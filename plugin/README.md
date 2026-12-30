# dsh-mac-intel-update

DSH 桌面版插件，给 [dsh-mac-intel-desktop](https://github.com/yidasanqian/dsh-mac-intel-desktop) 的未签名 Intel 构建补一个可用的更新入口。

## 它做什么

在 **设置 → 通用** 里新增一行「更新渠道 · Mac Intel」：

- 默认渠道是「正式版（含 rc）」：跟随上游正式版本号与 `-rc.N` 预发布，对齐官方桌面版的更新策略（官方 `stable` 渠道同样 `allowPrerelease = true`，只禁止降级）；行内下拉可切到「最新构建（含 alpha）」，连 `alpha` 预发布一起收。当前上游还没发无后缀正式版，所以正式版渠道实际跟的是最新的 `rc`
- 「检查更新」把最新版本和 `/Applications/DeepSeek Harness.app` 的 `CFBundleShortVersionString` 比对
- 「下载更新」把 dmg 流式下载到 `~/.dsh/dsh-mac-intel-update/downloads/`，并按 Release 的 `SHA256SUMS.txt` 校验。下载**支持断点续传**：断流、空闲超时、5xx 会自动重试，每次都从已落盘的字节继续；重试上限 6 次，仍失败会保留 `.part`，再点一次就接着下（有残留时按钮显示「继续下载」）
- 下载失败时界面会给出原因（含底层 socket 错误，例如 `terminated / UND_ERR_SOCKET: other side closed`）和已保留的字节数，并多出「手动下载」按钮，用系统浏览器打开该 Release 页自行下载
- 「安装并重启」弹 macOS 管理员授权，跑一个分离的 root 脚本：退出应用 → 挂载 dmg → 把新 bundle 复制到 `/Applications` 下的暂存目录并校验（版本、文件数、关键运行时文件、codesign）→ rename 原子换入、失败回滚旧版本 → 升级成功后删除旧 bundle 与遗留的暂存目录/旧包 → 清 quarantine → 以原用户身份重启。复制或校验失败时旧版本保持不动，不会留下半残的 bundle；旧包删不掉会写进日志和回执
- 升级成功后宿主重启时会删掉已经装上的那份 dmg（`downloads/` 里不再留 300 MB 旧包），并清掉 `download.json`
- 上次安装结果写进 `~/.dsh/dsh-mac-intel-update/last-install.json`，重启后界面显示回执
- 下载尝试、失败原因、校验结果逐行写进 `~/.dsh/dsh-mac-intel-update/download.log`

## 为什么需要它

这份 Intel 构建是 ad-hoc 签名、没有公证，上游打包脚本在 `unsigned` 模式下不写 `app-update.yml`，所以 Electron 内置更新通道和原生「更新渠道」都没有更新源。插件用 GitHub Releases 作为替代 feed。

## 安装

本插件收录在 [dsh-market](https://github.com/dsh-market/dsh-market)（DSH 不自带插件市场）：

1. 没有市场的话，先在 DSH → 插件 → 添加插件 里输入 `dshmarket` 安装并启用
2. 插件市场 → 发现 → 搜索 `dsh-mac-intel-update` → 安装
3. 装好后打开 **设置 → 通用**

不走市场也行：DSH → 插件 → 添加插件 里输入 `github:yidasanqian/dsh-mac-intel-desktop#path:/plugin`；自己改了代码想试本地版本，就选本目录。

版本号由 [`.github/workflows/release-plugin.yml`](../.github/workflows/release-plugin.yml) 维护：`plugin/` 有改动就自动 bump patch 位（预发布后缀丢弃）并推回 `main`。插件市场读仓库 HEAD 上的这份 `package.json` 比对已装版本，所以版本一涨，「已安装」页就会出现「有新版本」，点一下即可更新。这条版本线和桌面版 Release 的 `intel-v*` 无关：插件更新不代表 DSH 本体有更新。

只支持 **macOS Intel（darwin x64）**：`package.json` 里声明了 `os: ["darwin"]`、`cpu: ["x64"]`，host 半还会在运行时不匹配时把状态标成「仅 macOS Intel 桌面版可用」，不会执行任何写 `/Applications` 的操作。

## 安全边界

- 四个路由只接受本机页面转发来的请求（回环 TCP 对端、回环 Host、无代理头、`sec-fetch-site` 为空或 `same-origin`）
- 真正写 `/Applications` 前一定有 macOS 管理员授权弹窗，插件不绕过系统确认
- 检查走公开的 GitHub API（不可用时退回 `releases.atom`），不发送任何本机信息
- 插件停用或删除后，官方「更新渠道」那一行保持原样，脚本和 LaunchAgent 不受影响

## 卸载

DSH → 插件 → 移除本插件。已下载的 dmg 和日志可以手动删除：`rm -rf ~/.dsh/dsh-mac-intel-update`。
