# Keeping the fork current

Git commands are run by you.

1. Fetch and merge upstream:
   ```sh
   git fetch upstream
   git merge upstream/master
   ```
2. Resolve conflicts. Upstream files this fork changes: `tizen.js` and `gulpfile.babel.js` (plus `package.json`, `package-lock.json`, `.gitignore` and `README.md`). Keep the upstream change and re-apply the fork hooks: the plugin loading in `tizen.js` and the `src/` copy and injection steps in `gulpfile.babel.js`. In `package.json`, take upstream's changes but keep the fork's `es-check` devDependency and its `test` and `lint:es5` scripts. For `package-lock.json`, take upstream's, then run `npm install --ignore-scripts` to re-add the fork's dependencies.
3. Choose the jellyfin-web branch that matches your server version (`release-12.z` for a 12.x server). Set `JELLYFIN_WEB_BRANCH` in `.env` and in the repository variables.
4. Run `npm ci --ignore-scripts`, then `npm test` and `npm run lint:es5`. Fix failures before packaging.
5. Rebuild: `scripts\build-www.ps1`, then `scripts\package-wgt.ps1`. Or push a new `v*` tag, see [RELEASE.md](RELEASE.md).
6. Reinstall with `scripts\install.ps1`, or `tizen install` with the new `.wgt`. Reuse the same package id so the install replaces the previous build.
7. Set `TIZEN_APP_VERSION` for local builds, or the reinstalled app goes back to the committed `0.1.0`. Whether Tizen refuses a downgrade is not confirmed.
