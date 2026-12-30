# dsh-mac-intel-desktop

[中文](README.md) | **English**

**DSH Mac Desktop · Intel (x86_64)** — x86_64 builds of the [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH) desktop app for Intel Macs, plus an updater.

Upstream publishes a `macos-arm64.dmg` only, and its download page tells Intel users the chip is not supported. This repo does one thing: build the x86_64 DMG from upstream source tags, publish it as a release, and ship update entry points. **Unofficial**, no upstream code is modified. Requires macOS 13+ on Intel.

## Install

1. Download `dsh-mac-intel-latest.dmg` from [Releases](https://github.com/yidasanqian/dsh-mac-intel-desktop/releases/latest) and drag `DeepSeek Harness.app` into Applications
2. The bundle is ad-hoc signed — strip quarantine before the first launch or Gatekeeper blocks it:

```sh
sudo xattr -dr com.apple.quarantine "/Applications/DeepSeek Harness.app"
```

Verify the download: `shasum -a 256 -c SHA256SUMS.txt`

## Updating

An unsigned build has no Electron update feed. Three entry points read the same release — pick one:

**Plugin (recommended, graphical).** It is listed on [dsh-market](https://github.com/dsh-market/dsh-market), which DSH does not ship with, so install the market first:

1. Without the market: DSH → Plugins → Add plugin, enter `dshmarket`, install and enable it
2. Plugin market → Discover, search `dsh-mac-intel-update`, install it
3. A row named **Update channel · Mac Intel** then appears under **Settings → General**

Check, download, verify and install all happen in that row; installing asks for macOS administrator approval and the plugin does not bypass the system prompt. Downloads and logs live in `~/.dsh/dsh-mac-intel-update/`.

No market? Enter `github:yidasanqian/dsh-mac-intel-desktop#path:/plugin` in DSH → Plugins → Add plugin, or pick the local [`plugin/`](plugin/) directory.

**Script.** Reads every `intel-v*` release from `releases.atom`, picks the highest version, compares it with the app's `CFBundleShortVersionString`, and on mismatch downloads, verifies SHA256, mounts, quits the app, swaps the bundle and clears quarantine:

```sh
curl -fsSL https://raw.githubusercontent.com/yidasanqian/dsh-mac-intel-desktop/main/updater/dsh-mac-intel-update.sh -o /tmp/dsh-mac-intel-update.sh
chmod +x /tmp/dsh-mac-intel-update.sh && /tmp/dsh-mac-intel-update.sh          # check and install
/tmp/dsh-mac-intel-update.sh --check                                          # check only
```

**Daily reminder.** Notifies only, never installs silently:

```sh
git clone https://github.com/yidasanqian/dsh-mac-intel-desktop.git
cd dsh-mac-intel-desktop
./updater/install-agent.sh              # checks daily at 19:00
./updater/install-agent.sh --uninstall
```

## Versioning and builds

- Follows upstream `dsh-v*` tags, including `-rc` / `-alpha`; [sync.yml](.github/workflows/sync.yml) polls every 2 hours and dispatches [build.yml](.github/workflows/build.yml) only when a new tag shows up. Pushes never trigger a build
- Expect a 1–4 hour lag between an upstream release and the build here. `version.txt` is the upstream version
- Build: on a `macos-15-intel` runner, checkout the upstream tag → inject the signed Computer Use helper from the matching `@deepseek-ai/dsh-cua-macos` npm package → `pnpm run package:desktop:mac:x64:unsigned` → publish the release (with `SHA256SUMS.txt` / `source.txt`)
- Manual build: Actions → Build macOS Intel DMG → Run workflow, put a tag in `source_ref`; leave it empty for the newest upstream tag

## Known limitations

- Unsigned and un-notarized, every build gets a different ad-hoc signature; corporate MDM setups may refuse to run it
- A build takes 45–90 minutes, the Intel runner has limited disk, and upstream growth can fail a build (check the log)
- DMG only — no zip, no delta updates
- Upstream is a developer preview, so plugins may stop working across versions

## License and trademarks

Build scripts are MIT ([LICENSE](LICENSE)); bundled upstream code is MIT, copyright DeepSeek ([NOTICE](NOTICE)). "DeepSeek Harness" is a DeepSeek trademark — this project uses the permitted "DSH" abbreviation and claims no official endorsement.
