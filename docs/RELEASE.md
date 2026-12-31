# Releasing the signed WGT

## Cut a release

1. Make sure `npm test` and `npm run lint:es5` pass on the commit to release.
2. Tag the commit with a version in `MAJOR.MINOR.PATCH` form and push the tag:
   ```sh
   git tag v1.2.3
   git push origin v1.2.3
   ```
3. The `build` workflow runs `test`, `www` and `package`. `package` writes `1.2.3` into the `version` attribute of `.buildResult/config.xml` (the committed `config.xml` is not changed) and signs the `.wgt`.
4. The `release` job creates the GitHub Release `v1.2.3` and attaches the `.wgt`. Re-running the workflow for the same tag replaces the asset only while the tag still points at the commit that run built. If the tag was moved, the job fails and the release stays as it is.

Without a tag, run the workflow by hand (Actions, `build`, Run workflow) and enter the version. The release `v<version>` is created at the selected commit. The run fails if that release or tag already exists; a manual run never overwrites one. The `release` job runs for manual dispatch only on the default branch; a dispatch from another branch still builds and signs but publishes nothing. An empty version only builds and uploads the `.wgt` as a workflow artifact.

CI names the file `Jellyfin-<version>-avplay.wgt`; a build without a release version uses `Jellyfin-<config.xml version>-build<run number>-avplay.wgt`. The artifact is the `.wgt` itself, not a zip. The app reports its version as `<version>-avplay` (jellyfin-web About, server Devices); `config.xml` keeps the digits-only version Tizen requires.

A version that is not three dot-separated numbers (`x.y.z`) fails the build, so `v1.2.3-rc1` is rejected. Tizen's numeric limits per part are not confirmed here.

The workflow uses a concurrency group per ref with cancel-in-progress, so a push to the same ref can cancel a manual release run that is still in progress.

## Repository settings

Secrets (names only):

- `TIZEN_AUTHOR_P12`: base64 of the author certificate
- `TIZEN_AUTHOR_PASSWORD`
- `TIZEN_DISTRIBUTOR_P12`, `TIZEN_DISTRIBUTOR_PASSWORD`: optional. Needed to install on Samsung TVs with a Samsung certificate.

Variables:

- `TIZEN_PACKAGE_ID`, `TIZEN_APP_NAME`, `TIZEN_DISPLAY_NAME`: your own values. They keep the app installable next to the official one.
- `JELLYFIN_WEB_BRANCH`: jellyfin-web branch to build, default `release-12.z`. Match it to your server version.
- `PACKAGE_RUNNER`: runner label for the `package` job, default `self-hosted`.
- `TIZEN_CLI_URL`, `TIZEN_CLI_SHA256` (optional): the Tizen Studio CLI installer for Ubuntu (`https://` only) and its SHA-256. Set both with `PACKAGE_RUNNER=ubuntu-latest` to package on a GitHub-hosted runner; the job fails if the hash differs.

Without `TIZEN_CLI_URL` the `package` job expects `tizen` on `PATH`. With it, a Linux runner installs the CLI from that URL. The hash pins the installer file only: if the installer downloads further packages from Samsung's servers, those are not pinned, and they provide the `tizen` binary that receives the signing passwords. For a full pin, point `TIZEN_CLI_URL` at an installer that needs no network, and keep the URL free of tokens, because variables appear in run logs. Use a single-tenant runner: the certificate passwords appear in the process list while `tizen security-profiles add` runs. Only the `release` job has `contents: write`.

Recommended owner setting, not configured by this repository: put the signing secrets in a GitHub environment with required reviewers and reference it from the `package` job, so no run can use them without approval.

## Local alternative

On a Windows machine with Tizen Studio and a filled `.env`:

```powershell
scripts\build-www.ps1
$env:TIZEN_APP_VERSION = '1.2.3'
scripts\package-wgt.ps1
```

The script prints the path of the `.wgt` in `dist-wgt\`. Attach it to a release by hand, or install it with `scripts\install.ps1` (add `-Wgt <path>` for a file outside `dist-wgt\`). `TIZEN_APP_VERSION` is optional; without it `config.xml` keeps its committed version.
