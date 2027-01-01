<h1 align="center">Jellyfin for Tizen</h1>
<h3 align="center">Part of the <a href="https://jellyfin.org">Jellyfin Project</a></h3>

---

<p align="center">
<img alt="Logo Banner" src="https://raw.githubusercontent.com/jellyfin/jellyfin-ux/master/branding/SVG/banner-logo-solid.svg?sanitize=true"/>
</p>

## Build Process
_Also look [Wiki](https://github.com/jellyfin/jellyfin-tizen/wiki)._

### Prerequisites
* Tizen Studio 4.6+ with IDE or Tizen Studio 4.6+ with CLI. See [Installing TV SDK](https://developer.samsung.com/smarttv/develop/getting-started/setting-up-sdk/installing-tv-sdk.html).
* Git
* Node.js 20+

### Getting Started

1. Install prerequisites.
2. Install Certificate Manager using Tizen Studio Package Manager. See [Installing Required Extensions](https://developer.samsung.com/smarttv/develop/getting-started/setting-up-sdk/installing-tv-sdk.html#Installing-Required-Extensions).
3. Setup Tizen certificate in Certificate Manager. See [Creating Certificates](https://developer.samsung.com/smarttv/develop/getting-started/setting-up-sdk/creating-certificates.html).
   > If you have installation problems with the Tizen certificate, try creating a Samsung certificate. In this case, you will also need a Samsung account.
4. Clone or download [Jellyfin Web repository](https://github.com/jellyfin/jellyfin-web).

   > It is recommended that the web version match the server version.

   ```sh
   git clone -b release-10.10.z https://github.com/jellyfin/jellyfin-web.git
   ```
   > Replace `release-10.10.z` with the name of the branch you want to build.

   > You can also use `git checkout` to switch branches.
5. Clone or download Jellyfin Tizen (this) repository.
   ```sh
   git clone https://github.com/jellyfin/jellyfin-tizen.git
   ```

### Build Jellyfin Web

```sh
cd jellyfin-web
npm ci --no-audit
USE_SYSTEM_FONTS=1 npm run build:production
```

> You should get `jellyfin-web/dist/` directory.

> `USE_SYSTEM_FONTS=1` is required to discard unused fonts and to reduce the size of the app. (Since Jellyfin Web 10.9)

> Use `npm run build:development` if you want to debug the app.

If any changes are made to `jellyfin-web/`, the `jellyfin-web/dist/` directory will need to be rebuilt using the command above.

### Prepare Interface

```sh
cd jellyfin-tizen
JELLYFIN_WEB_DIR=../jellyfin-web/dist npm ci --no-audit
```

> You should get `jellyfin-tizen/www/` directory.

> The `JELLYFIN_WEB_DIR` environment variable can be used to override the location of `jellyfin-web`.

> Add `DISCARD_UNUSED_FONTS=1` environment variable to discard unused fonts and to reduce the size of the app. (Until Jellyfin Web 10.9)  
> Don't use it with Jellyfin Web 10.9+. Instead, use `USE_SYSTEM_FONTS=1` environment variable when building Jellyfin Web.

If any changes are made to `jellyfin-web/dist/`, the `jellyfin-tizen/www/` directory will need to be rebuilt using the command above.

### Build WGT

> Make sure you select the appropriate Certificate Profile in Tizen Certificate Manager. This determines which devices you can install the widget on.

```sh
tizen build-web -e ".*" -e gulpfile.babel.js -e README.md -e "node_modules/*" -e "package*.json" -e "yarn.lock" -e "docs/*" -e "tests/*" -e "scripts/*" -e "src/manifest.json" -e "CLAUDE.md" -e "graphify-out" -e "graphify-out/*" -e ".superpowers/*" -e ".research/*"
tizen package -t wgt -o . -- .buildResult
```

> You should get `Jellyfin.wgt`.

## Deployment

### Deploy to Emulator

1. Run emulator.
2. Install package.
   ```sh
   tizen install -n Jellyfin.wgt -t T-samsung-5.5-x86
   ```
   > Specify target with `-t` option. Use `sdb devices` to list them.

### Deploy to TV

1. Run TV.
2. Activate Developer Mode on TV. See [Enable Developer Mode on the TV](https://developer.samsung.com/smarttv/develop/getting-started/using-sdk/tv-device.html#Connecting-the-TV-and-SDK).
3. Connect to TV with one of the following options:
   * Device Manager from `Tools -> Device Manager` in Tizen Studio.

   * sdb:
      ```sh
      sdb connect YOUR_TV_IP
      ```
4. If you are using a Samsung certificate, allow installs onto your TV using your certificate with one of the following options:
   > If you need to change or create a new Samsung certificate (see [Getting-Started](#getting-started) step 3), you will need to [re-build WGT](#build-wgt) once you have the Samsung certificate you'll use for the install.

   * Device Manager from `Tools -> Device Manager` in Tizen Studio:
      * Right-click on the connected device, and select `Permit to install applications`.

   * Tizen CLI:
      ```sh
      tizen install-permit -t UE65NU7400
      ```
      > Specify target with `-t` option. Use `sdb devices` to list them.

   * sdb:
      ```sh
      sdb push ~/SamsungCertificate/<PROFILE_NAME>/*.xml /home/developer
      ```
5. Install package.
   ```sh
   tizen install -n Jellyfin.wgt -t UE65NU7400
   ```
   > Specify target with `-t` option. Use `sdb devices` to list them.

## Fork: AVPlay build

This fork adds a Samsung AVPlay video player plugin (`src/`) that jellyfin-web loads through `NativeShell.getPlugins()`. It targets Tizen 2.3.0 and later (tested only on 2.3). The engine setting is on the jellyfin-web Playback page (user menu, Settings, Playback, "Client settings" section at the top); playback stays on HTML5 until you change the engine there. The upstream sections above still apply; the scripts below wrap them for a Windows machine with Tizen Studio.

### Install a release

Download the signed `.wgt` from the repository's Releases page and install it with `scripts\install.ps1 -Wgt C:\Downloads\Jellyfin.wgt` (needs `.env` with `TV_ADDRESS`, and `TIZEN_STUDIO` if Tizen Studio is not in `C:\tizen-studio`) or with Tizen Studio (`tizen install -n <file>.wgt -t <target>`). The app installs next to the official Jellyfin app only when `TIZEN_PACKAGE_ID` differs from the official id. It targets Tizen 2.3.0 and later (tested only on 2.3). The TV must accept the certificate the `.wgt` was signed with (see Deploy to TV above).

More: [docs/TESTING.md](docs/TESTING.md), [docs/RELEASE.md](docs/RELEASE.md), [docs/UPDATING.md](docs/UPDATING.md).

### Configuration

Copy `.env.example` to `.env` and fill in the values. `.env` is not committed. The package id, app name, display name and certificate profile are yours to choose; the repository never contains them. Format: `KEY=value`, optional `export ` prefix, optional surrounding quotes, `#` comment lines. A variable already set in the environment wins over `.env`.

`JELLYFIN_WEB_SRC` is the jellyfin-web clone (relative paths resolve against this repo). `JELLYFIN_WEB_DIR` keeps the upstream meaning (the built `dist/`) and is set by the scripts.

### Lazy image observer cleanup

jellyfin-web creates one `IntersectionObserver` per card list and never disconnects it. The TV runs the `intersection-observer` 0.12.2 polyfill. As far as we know, it keeps checking each observer's targets until `disconnect()`, even after their page is gone. The polyfill source has not been checked. `src/core/lazyCleanup.js` wraps the polyfill's `observe`, `unobserve` and `disconnect` on the first page event. After each page change it unobserves targets that left the document. It disconnects an observer only when the polyfill's own target list is readable and empty. Targets of hidden cached pages stay observed, so their images still load and unload as before. On a native `IntersectionObserver` the plugin does nothing.

Observers created before the first page event are not tracked, so at most the first page leaks. Cards re-rendered within one page, such as refreshed home sections, are swept at the next page change. The polyfill marker (`THROTTLE_TIMEOUT` or `POLL_INTERVAL`) and the polyfill internals used here are unverified until the TV check below.

To check it on the TV, open the inspector (`scripts/debug.ps1`) and change pages about 20 times. Then run `JellyfinTizen.lazyCleanup.stats()`. `observers` and `targets` should stay roughly flat while `swept` and `disconnected` grow. `installed: false` is normal before the first page change. After that, `installed: false` with `polyfill: true` means the cleanup disabled itself after an error. The log then has a `lazyCleanup` warning.

### Scripts

Run the `.ps1` files with `powershell -ExecutionPolicy Bypass -File scripts\<name>.ps1` if your execution policy blocks scripts.

| Script | Purpose |
|---|---|
| `scripts/build-www.sh` / `.ps1` | Clone or update jellyfin-web at `JELLYFIN_WEB_BRANCH`, build it, and prepare `www/` |
| `scripts/package-wgt.ps1` | `tizen build-web`, stamp the app id into `config.xml`, sign, write the `.wgt` to `dist-wgt/` and print its path |
| `scripts/install.ps1` | `sdb connect` to `TV_ADDRESS`, then `tizen install` |
| `scripts/uninstall.ps1` | Remove the app from the TV |
| `scripts/debug.ps1 [-Port 7011]` | Start the app in debug mode and forward its inspector port to `localhost` |
| `scripts/logs.ps1` | `sdb dlog` filtered to `[AVPlay*]`, `[Settings]` and `ConsoleMessage` |

Typical run: `build-www.ps1`, `package-wgt.ps1`, `install.ps1`. Run `npm test` and `npm run lint:es5` before packaging.

### CI

`.github/workflows/build.yml` runs tests, builds `www/`, and packages a signed `.wgt` on a runner that has the Tizen CLI on `PATH` or installs it from `TIZEN_CLI_URL` (`vars.PACKAGE_RUNNER`, default `self-hosted`). On a GitHub-hosted runner (`PACKAGE_RUNNER=ubuntu-latest`) set the repository variables `TIZEN_CLI_URL` (an `https://` URL of the Tizen Studio CLI installer for Ubuntu that you choose) and `TIZEN_CLI_SHA256` (its SHA-256); the package job downloads it, checks the hash and installs it. Without `TIZEN_CLI_URL` the runner must already have `tizen` on `PATH`. The package job uses bash: use a Linux or macOS runner (the `TIZEN_CLI_URL` install runs on Linux only) (Windows with Git Bash and `tizen` resolvable from bash is Unverified). On a pushed `v*` tag, or a manual run with a version, a separate `release` job attaches the `.wgt` to a GitHub Release (see [docs/RELEASE.md](docs/RELEASE.md)).

- Secrets: `TIZEN_AUTHOR_P12` (base64) and `TIZEN_AUTHOR_PASSWORD`. For Samsung TVs also set `TIZEN_DISTRIBUTOR_P12` and `TIZEN_DISTRIBUTOR_PASSWORD`.
- Variables: `TIZEN_PACKAGE_ID`, `TIZEN_APP_NAME`, `TIZEN_DISPLAY_NAME`.
- The package job runs on `main`/`master` pushes, tags and manual dispatch, never on pull requests.
- `tizen security-profiles add` takes the certificate passwords as command-line arguments, so they are visible in the process list while it runs. Run the package job only on a single-tenant, ephemeral runner.
