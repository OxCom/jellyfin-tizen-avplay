# Known limitations

## Playback

- **No fractional playback rate.** The plugin offers no fractional rate. Not confirmed on a TV: that AVPlay rejects one.
- **ASS, SSA and PGS subtitles are burned in by the server.** The plugin has no client-side renderer
  for them, so the profile asks the server to burn them in for every preset.
- **Native audio track switching only in DirectPlay, and only with a verified track mapping.** In
  every other case jellyfin-web restarts the stream on the server with the chosen track. That
  works, but the switch takes several seconds instead of being instant.
- **Anamorphic H.264 is transcoded on the Legacy and Compatibility presets.** This is reported in jellyfin-web
  PR #7339 (AVPlay mis-applies the anamorphic aspect on direct play), so those files go through the
  server. Not confirmed on this TV.
- **No HLS direct-play entry on the Legacy and Compatibility presets.** Those presets drop
  jellyfin-web's HLS direct-play entry, so remote HLS sources probably go through the server. Not
  confirmed on a TV.
- **20 second first-frame timeout.** If AVPlay reports no playback time within 20 s of `play`, the
  start counts as failed. A very slow source can trip it.

## Fallback

- **An extra error dialog before the HTML5 retry.** When AVPlay cannot start an item and fallback
  is on, jellyfin-web's playback manager (release-12.z `playbackmanager.js`, `onPlaybackStopped` calling
  `showPlaybackInfoErrorMessage` after destroying the player) shows its PlaybackError dialog before
  the HTML5 retry starts. The player cannot suppress it. Read in the jellyfin-web source; not
  confirmed on a TV.
- **Up to about 2 minutes before the HTML5 retry.** A timeout-type failure (a source that never
  prepares or never shows a frame) is tried 3 times, each attempt taking up to about 50 s (20 s
  prepare, 10 s start seek, 20 s first frame), before the fallback starts.
- **The HTML5 retry plays the item alone.** The queue, the chosen audio track and the chosen
  subtitle track are not carried over to the replay.

## Diagnostics

- **Log lines are capped at 4096 characters.** Longer strings are truncated in the log and in
  `events()`.
- **The debug interface is for `tvjs` only.** `window.jellyfinAVPlayDebug` exists only while
  `debug` is on. See [DEBUGGING.md](DEBUGGING.md).

## Not yet verified on a device

- **Whether an `<object type="application/avplayer">` element is needed** for the picture. The
  plugin creates one by default, because without it a 2015 TV showed a white screen where the
  video should be. Setting the `jellyfin-tizen-avplay-object` toggle to `'0'` turns it off. See
  the open device questions in [TESTING.md](TESTING.md).
- **Newer firmware.** `capabilities()` reports whether `getSubState` and `getVideoSize` exist, but
  no code path uses them yet. `onerrormsg` and a UHD display path are not implemented, and the
  display is fixed at 1920x1080. The Legacy, Compatibility and Modern presets all exist as
  device-profile code, none tested on a device. Automatic picks Legacy below Tizen 3 and Modern
  otherwise. The app targets Tizen 2.3 and up; only Tizen 2.3 has been in the owner's hands.
- **The `VideoBitDepth` and `Height` profile conditions.** They are not used by jellyfin-web, and
  whether the server accepts them is unconfirmed.
