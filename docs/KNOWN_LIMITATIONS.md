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
- **Startup timeouts.** `prepareAsync` and the first frame each fail after 20 s without buffering
  activity, and after 60 s in any case. A source slower than that fails the start.
- **Tizen 2.x transcodes to progressive TS, not HLS.** On a UE48JU6050 AVPlay never finished
  preparing Jellyfin HLS, while progressive TS played. On Tizen 2.x every preset therefore asks for
  `Protocol: http`, `Container: ts`. A seek, an audio track change or a subtitle change restarts
  the transcode on the server, so it takes a few seconds. A server-side proxy that rewrites the
  device profile back to HLS defeats this.
- **A pause over 30 s restarts a progressive transcode on resume.** The server drops a stream
  the paused player stops reading, so resume restarts it on the server at the same position.
  That takes a few seconds, like a seek, with the loading spinner on an opaque page. A dropped
  stream during playback restarts the same way, once per minute at most; a second failure within
  that minute ends playback with an error. A stream dropped while paused restarts on resume. A
  restart that brings no new stream within 20 s ends playback with a network error. During a
  restart, jellyfin-web first stops the old encoding on the server. A stop pressed in that short
  window can leave jellyfin-web treating the player as current until the next play. This is
  upstream `playbackmanager.js` behaviour.
- **Trickplay tile sheets are not size-capped.** `src/core/images.js` limits only
  `/Items/{id}/Images/` requests. Sheets from `/Videos/{id}/Trickplay/...` load at the size the
  server generated, which can be large while scrubbing.

## Fallback

- **An extra error dialog before the HTML5 retry.** When AVPlay cannot start an item and fallback
  is on, jellyfin-web's playback manager (release-12.z `playbackmanager.js`, `onPlaybackStopped` calling
  `showPlaybackInfoErrorMessage` after destroying the player) shows its PlaybackError dialog before
  the HTML5 retry starts. The player cannot suppress it. Read in the jellyfin-web source; not
  confirmed on a TV.
- **Up to about 2 minutes before the HTML5 retry.** One attempt can take up to 130 s: 60 s
  prepare, 10 s start seek and 60 s first frame, all with steady buffering; without buffering it
  is about 50 s. When a transcode that re-encoded the video (URL with `AllowVideoStreamCopy=false`
  or a `TranscodeReasons` value containing `Video`) failed with a timeout, jellyfin-web's retries
  of that item are skipped. Otherwise it tries up to 3 times before the fallback starts.
- **The HTML5 retry plays the item alone.** The queue, the chosen audio track and the chosen
  subtitle track are not carried over to the replay.

## Diagnostics

- **Log lines are capped at 4096 characters.** Longer strings are truncated in the log and in
  `events()`.
- **The debug interface is for `tvjs` only.** `window.jellyfinAVPlayDebug` exists only while
  `debug` is on. See [DEBUGGING.md](DEBUGGING.md).

## TV build differences

- **No SyncPlay.** The build removes `syncPlay/plugin` from `www/config.json`. jellyfin-web's
  legacy video page adds SyncPlay listeners for every play and never removes them. Each play
  therefore leaked the previous player page.
- **Blurhash placeholders are off by default.** On each page change the app sets the per-user
  setting to off if it has no value yet (`src/ui/tvDefaults.js`). Turn them back on in Display
  settings; the app never overwrites an existing value.
- **Image fade-in takes 1 ms** instead of 0.1 s or 0.5 s (`src/ui/tv.css`).
- **Buttons have no transitions.** Focus, hover and colour changes apply at once. A focused button
  still zooms.
- These CSS rules apply only in jellyfin-web's TV layout (`layout-tv` on `<html>`). A saved
  desktop or mobile layout skips them.
- If the TV cannot load `www/config.json`, jellyfin-web falls back to its bundled config, which
  still lists SyncPlay. The build cannot prevent that case.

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
