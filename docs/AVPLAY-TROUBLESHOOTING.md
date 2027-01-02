# AVPlay troubleshooting

How an AVPlay start works, how it fails, and how to read the diagnostics on a TV. Logging
and `tvjs` setup are in [DEBUGGING.md](DEBUGGING.md).

On Tizen 2.x the plugin asks the server for a progressive TS transcode (`stream.ts`), not HLS:
AVPlay on a UE48JU6050 never finished preparing Jellyfin HLS. So on those TVs the path of
`snapshot().stream.url` ends in `stream.ts` (before the query), not `.m3u8`, when the item is
transcoded. If it still shows `.m3u8` or `/tvhls/`, something between the app and Jellyfin
rewrote the device profile. The version comes from the user agent's `Tizen <major>` token;
a user agent without one keeps HLS.

## Startup lifecycle

One Play in jellyfin-web runs these steps. Each step is a line in the diagnostics timeline.

| Step | Who | Timeline event |
|---|---|---|
| Device profile, then PlaybackInfo request | playbackManager calls `getDeviceProfile` | `device profile requested` |
| `play(streamInfo)` with the URL from PlaybackInfo | playbackManager | `opening` |
| `open(url)`, `setListener`, `setDisplayRect(0,0,1920,1080)` | session queue | (part of `opening`) |
| `prepareAsync` | session | `preparing` |
| Start seek to the resume point, only when there is one | player | `start seek` |
| `play()` | session | `play called`, then `waiting for first frame` |
| First `oncurrentplaytime`, or native time rising on 2 polls | player | `oncurrentplaytime` or `native time advancing without callback`, then `playing` |
| `play()` promise resolves, spinner hidden, video OSD shown | player, playbackManager | |

The page stays opaque until the picture is confirmed, which can be seconds after `playing`.
A TV reported `playing` at time 0 and kept time 0 for about 8 s before the picture came. The
page turns transparent so the video plane shows (`src/avplay/display.js`, `reveal`) on the
first of these:
- native time rises by at least 100 ms after `playing` while the device is not buffering;
- native time rises by at least 1 s after `playing`, even while the device reports buffering;
- `onbufferingcomplete` arrives after `playing`;
- a pause takes effect after `playing`;
- 10 s pass after `playing`, for a stream whose time never reports.

A start found by polling has already seen time rise, so it turns transparent at once. The
timeline marks the moment as `picture shown` with the reason.

A fullscreen play also waits for the video page (`#videoOsdPage`) after the picture is confirmed.
`showVideoOsd` took about 3 s to hide the details page on a UE48JU6050. Until then the details
page would sit over the playing video. The player checks on every `viewshow` and every 500 ms
poll. The picture shows once the video page is visible and no other `.mainAnimatedPage` is.
An empty page container does not count: a React page unmounts before the video page attaches.
After 6 s it shows anyway, and the reason ends in `page wait timed out`. A rejected
`showVideoOsd` ends the wait at once. The timeline marks the wait as
`picture waits for video page`. Sound may already play during the wait, behind the blocker.
Back, Stop and Exit end the wait, so the page stays opaque while the stop runs. Hiding the app
ends it too; on visible a fresh 6 s wait starts. Hidden before the picture was confirmed, the
10 s picture backstop starts over on visible.

From a fullscreen `play()` until that moment, a full-screen layer covers the page
(`avplay-blocker`, `src/avplay/display.js`, `block`). It shows the item's backdrop
(`backdropUrl` from playbackManager), as the HTML5 player does with `video.poster`. Without a
backdrop the poster is plain black. A gradient runs from black at the bottom to clear at 45 %
height, so most of the poster stays visible. Our own loader sits in that band: a spinning ring
and "Loading", with the AVPlay buffering percent below 100 once `onbufferingprogress` reports one.
The class `avplay-loading` on `<html>` hides jellyfin-web's `.docspinner` meanwhile
(`src/avplay/loading.css`). A restart and the retry gap keep the backdrop already shown, though
playbackManager picks a random backdrop for each new stream.
The blocker carries `translateZ(0)`, so it is a composited layer of its own. Old WebKit draws
composited page layers above a non-composited fixed element, whatever its z-index. The details
page has such layers: the focused play button's scale and the fade-in animations.
Extra actions during startup can crash
the app. So the layer swallows every key, media keys included, and all mouse, pointer, touch
and wheel events. Back (10009, Escape, Backspace) and Stop (413) stop
the playback and close AVPlay, and the page underneath stays. When the Exit key (10182) reaches
the app, it stops the same way and then closes the application. After Back, Stop or Exit all
keys stay swallowed until that key is released, for at most 1.5 s. Held keys repeat, and a
repeat would otherwise reach jellyfin-web's own Back or exit.

A leave, a stop or the 20 s restart error removes the layer. A startup failure removes it too,
unless the play was fullscreen and playbackManager may retry the item with a transcode. Then the
layer and the spinner stay through the server round trip until the retry plays. They go when
the player is stopped or destroyed, or after 30 s with no retry. Back in that gap stops the
playback, and the player drops the late retry (`retry cancelled` in the timeline). This holds
for 30 s, also when the user starts the item or another one meanwhile. A restart
puts the layer back until the new stream shows a picture.

A progressive transcode (`stream.ts`) is one long HTTP response. A paused player stops reading
it, and the server drops the connection after its send timeout (nginx default 60 s). On resume
after a pause of 30 s or more, the player therefore asks playbackManager to restart the stream
at the same position. After `playing`, a native error restarts it the same way. So does a stream
end more than 30 s before the run time of the media source, or of the item when the source has
none. These restarts happen at most once per minute per item. A stall found by polling counts as
such a failure too. A failure while paused waits: the stream restarts when the user resumes.
The timeline marks each restart as `stream restart` with the reason.

During a restart the page turns opaque and the loading spinner shows until the new stream plays.
Callbacks from the old stream are ignored. A pause made in that time applies once the new stream
starts. A stop in that time keeps playbackManager's late `play()` from opening AVPlay
(`restart cancelled` in the timeline), even after another item started. When the new stream has not arrived 20 s after the
request, the player raises `NETWORK_ERROR` (`stream restart failed` in `errors()`). The restart
stays pending: playbackManager's error retry plays the item as the restart, with any pause made
for it. A second early stream end inside the one-minute window raises `NETWORK_ERROR` instead of
stopping, so playbackManager does not treat the cut as the end of the item.

On the TV layout with the OSD hidden, Left and Right step jellyfin-web's OSD position slider.
The slider collects steps and seeks once, 1 s after the last step. The OSD rewrites the slider
value on every `timeupdate` and ignores keyboard steps in progress, so each step was undone. The
player therefore fires no `timeupdate` while the focused `.osdPositionSlider` reports
`keyboardDragging`, until 1.5 s after its last keyboard step. jellyfin-web can leave that flag
set after a step on another slider; progress reports resume 1.5 s after the last real step.

The OSD skip buttons, media keys, and Left and Right while the OSD has focus elsewhere call the
player's `fastForward` and `rewind`. The player collects these presses for 1 s after the last
one and sends one seek to the sum. On a seekable stream that is one native seek. On a
progressive transcode it is one server restart at the target, marked `coalesced seek` and
`stream restart` with reason `seek`. Presses that add up to no move send nothing.

This restart does not count toward the once-per-minute limit, and a pause stays in place. Each
press stops 5 s before the run time and never goes below 0, so the next press starts from the
position the OSD shows. Presses during startup or a restart
do nothing. A slider seek, an audio or subtitle change, or hiding the app drops presses not yet
sent.

## Releasing AVPlay

The player closes AVPlay first. It removes the `<object type="application/avplayer">` only after
that close has finished, while the page turns opaque and input is released at once. A play that
starts before the old close finished keeps the object.

Every `destroy()` resets the page transparency that jellyfin-web's video page sets and never
clears, as jellyfin-web's HTML5 player does; without it the film overview showed on white.

After `playing`, every error the player raises also closes AVPlay on the next tick. That covers a
native error, a stall, a failed restart, a failed restore and a refused early stream end. The
timeline marks it `closed after error`. A later stop or destroy from playbackManager makes no
second native close. A page shown again after such an error gets no native restore or resume.
A stream restart closes the old stream at once, so the new stream opens on a closed player.

A close requested inside a native callback, such as `onerror`, runs on the next tick. AVPlay is
never closed from its own callback.

A teardown calls `stop` and `close` even when `getState()` reads `NONE`. AVPlay can report `NONE`
while it still holds a stream. Only a session already closed since its last open skips them. A
native `close` that throws leaves the session open, so the next teardown tries again. A native
`open` that throws is followed by a best-effort `close`.

The next `open` waits 0.5 s after a native close. It waits 1.5 s when that close cut off an
unfinished `prepareAsync`. This also holds for an open over a player still open, as
playbackManager's stream change does without a stop: AVPlay closes first, then the wait runs.
Both values are device tuning, not yet measured on a TV:
`OPEN_AFTER_CLOSE_MS` and `OPEN_AFTER_ABORTED_PREPARE_MS` in `src/avplay/session.js`.

After any playback error, and before the next play, check the release on the TV:

```
tvjs "webapis.avplay.getState()"
tvjs "document.querySelectorAll('object[type=\"application/avplayer\"]').length"
```

The first should print `NONE` and the second `0`. Anything else means AVPlay or its object was
not released, so report it with `timelineText()`.

Native callbacks are not ordered the same on every firmware. `onbufferingstart`,
`onbufferingprogress` and `onbufferingcomplete` may come during `prepareAsync`, after `play()`,
or not at all. The player does not depend on them. They restart the idle timers below, and an
`onbufferingcomplete` after `playing` turns the page transparent.

## Timeouts

| Phase | Idle timeout | Restarted by | Hard limit |
|---|---|---|---|
| `prepareAsync` | 20 s | any buffering callback | 60 s |
| `play()` to first frame | 20 s | any buffering callback | 60 s |
| `seekTo` | 10 s | nothing | none |

A timeout rejects `play()` with `TimeoutError`. The timeline tells the two apart: `prepare`
timeouts come before `play called`, first-frame timeouts after it.

Besides `oncurrentplaytime`, the player polls `getState()` and `getCurrentTime()` every 500 ms
from `play()` on. Playback counts as started when the native time has risen by at least
100 ms on 2 polls in a row while the state is PLAYING and the device does not report
buffering. A PLAYING state with a frozen or creeping time never counts. The poll skips while a
seek is unfinished, while paused, and while the app is hidden.

After the start, the poll drives `timeupdate` when `oncurrentplaytime` has been silent for
2 polls. For a start found only by polling, a time frozen for 20 s while playing, not paused and
not buffering raises one `MEDIA_DECODE_ERROR` (`playback time stalled` in `errors()`).

## Retries and fallback

jellyfin-web release-12.z behaves as follows (`src/components/playback/playbackmanager.js`,
the `player.play` rejection handler in `playAfterBitrateDetect` and `onPlaybackError`). When
`play()` rejects, it reports playback start (an upstream TODO) and calls `onPlaybackError`
100 ms later. That retries through `changeStream` with direct play off, until the URL has both
`AllowVideoStreamCopy=false` and `AllowAudioStreamCopy=false`: up to two retries. When the
first attempt already re-encoded the video, each retry starts an identical FFmpeg run.

The plugin breaks that loop. A retry of the same item fails at once, with no native open and
no segment request, when all of these hold:
- the failed attempt was a `Transcode`;
- it ended in `TimeoutError`;
- its URL shows the video was re-encoded, either through `AllowVideoStreamCopy=false` or through
  a `TranscodeReasons` value containing `Video`.

The timeline then shows `retry skipped`. A transcode that copied the video, and every other
failure such as a connection error or an unsupported format, still goes through jellyfin-web's
retry, because turning copy off changes that stream.

When jellyfin-web gives up, it destroys the player. With fallback on, the plugin then replays
the item once with the HTML5 player (`falling back` in the errors list). With fallback off, it
does not, and the timeline shows `no fallback`.

## Common AVPlay errors

| Native code | Mapped to | Usual cause |
|---|---|---|
| `PLAYER_ERROR_CONNECTION_FAILED` | `NETWORK_ERROR` | Server unreachable, or a URL the TV cannot fetch |
| `PLAYER_ERROR_INVALID_URI` | `NETWORK_ERROR` | Malformed or relative URL |
| `PLAYER_ERROR_NOT_SUPPORTED_FILE` | `MEDIA_NOT_SUPPORTED` | Container the firmware cannot open |
| `PLAYER_ERROR_NOT_SUPPORTED_FORMAT` | `MEDIA_NOT_SUPPORTED` | Codec, profile or level the decoder refuses |
| any other | `MEDIA_DECODE_ERROR` | |
| `TimeoutError` (plugin) | | No progress within the budgets above |

## Diagnostics API

`window.JellyfinTizen.diagnostics` always exists, with or without debug. Stream URLs are cut to
the last path segment and a masked query, so no host, `api_key`, `PlaySessionId` or `DeviceId`.
Other values pass through the same pattern-based masking as the log (see
[DEBUGGING.md](DEBUGGING.md), Redaction), so free text from the device, such as `onevent` data,
could still contain a host name. Memory is bounded: the timeline keeps 200 entries and the
errors list keeps 30.

| Call | Returns |
|---|---|
| `snapshot()` | Engine settings and the active engine, phase, native state and time, position, flags (`prepareCompleted`, `playCalled`, `firstFrame`, `timeAdvancing`), last callback, last error, buffering, retries, display and `<object>` state, redacted stream |
| `timelineText()` | One line per event, `#<attempt> +<ms>ms <event> <data>` |
| `timeline()` | The same entries as objects |
| `errors()` | Failures only: startup failures with the native state at the moment of failure, native errors, failed commands (`<name> failed`), stalls, skipped retries, fallbacks, failed probes |
| `clear()` | Empties the timeline and errors |
| `probe({ seconds, url })` | Manual mode, see below |

Copy-paste commands:

```
tvjs "JSON.stringify(JellyfinTizen.diagnostics.snapshot())"
tvjs "JellyfinTizen.diagnostics.timelineText()"
tvjs "JSON.stringify(JellyfinTizen.diagnostics.errors())"
tvjs "JellyfinTizen.diagnostics.clear()"
```

## Manual probe mode

`probe()` plays a stream through AVPlay with jellyfin-web left out. It needs `debug` on and
refuses while a playback runs or another probe runs. It uses the URL of the last playback,
which stays in memory and is never printed. It plays for `seconds` (default 30, at least 5, at
most 120) and samples the native state and time once a second. Then it closes AVPlay and
restores the page, unless a real playback started meanwhile. It does not stop the server
transcode; the server ends it after its ping timeout. The result has `opened`, `prepared`,
`prepareMs`, `played`, `firstTimeMs`, `maxTime`, `advanced`, `samples`, `callbacks` and `error`.
`error` is `NotPreparedInTime` when `prepareAsync` had not finished when the probe ended. Use
at least 30 seconds, so the 20 s prepare timeout can show.

```
tvjs "JellyfinTizen.diagnostics.probe({ seconds: 30 }).then(function (r) { window.__probe = r; })"
tvjs "JSON.stringify(window.__probe)"
```

Wait for the probe to finish (the `seconds` value) before the second command. Run it right
after a failed Play, because the server may drop that transcode after about a minute.

How to read the result:

| Result | Meaning |
|---|---|
| `opened` false, or `error` is a connection or URI code | The stream URL is unreachable or refused |
| `prepared` false with `error` `TimeoutError` or `NotPreparedInTime` | The stream arrives too slowly, or the firmware cannot parse it |
| `prepared` true, `maxTime` rises, picture and sound | AVPlay and the stream work; the problem is in the integration |
| `prepared` true, `maxTime` rises, sound but no picture | Rendering: try the `<object>` toggle in [TESTING.md](TESTING.md) |
| `prepared` true, `maxTime` stays 0 | The decoder does not start: codec, level or stream format |
| `callbacks.oncurrentplaytime` missing but `maxTime` rises | The firmware plays without that callback; polling covers it |

## A spinner that never goes away

1. `tvjs "JSON.stringify(JellyfinTizen.diagnostics.snapshot())"`
2. Find the case in this list:
   - `phase` is `preparing` and `nativeState` is `IDLE`: `prepareAsync` has not called back.
   - `phase` is `waiting for first frame`, `nativeState` is `PLAYING` and `timeAdvancing` is false: the decoder is stalled or still buffering. Check `bufferingPercent`.
   - `phase` is `failed`: read `errors()` to see whether jellyfin-web retried or gave up.
   - `activePlayer` is not `Samsung AVPlay` and `html5VideoActive` is true: the HTML5 player is playing, not AVPlay.
3. If the spinner stays after `phase` is `failed`, report it with the timeline. The plugin hides the spinner when a start fails, when a retry is skipped, and when the page is left during startup.

## Buffering or rendering?

During playback, check `nativeTime` in `snapshot()` twice, a few seconds apart.
- `nativeTime` rises but the screen shows no video: the problem is rendering. Either the
  video plane is covered, or the `<object>` question in [TESTING.md](TESTING.md) is the cause.
- `nativeTime` stays the same and `buffering` is true: the stream is not arriving fast enough.
  Check FFmpeg speed on the server.

## Engine in use

`snapshot().configuredEngine` is the setting, `effectiveEngine` is the engine the plugin hands
playback to, and `activePlayer` is what playbackManager reports as playing. When AVPlay is
unavailable, `effectiveEngine` is `html5` even if the setting is `avplay`.

## Test on a Tizen 2.3 TV

1. Install the new build, turn on debug in Settings, Playback, Client settings, and set the
   engine to AVPlay.
2. `tvjs "JellyfinTizen.diagnostics.clear()"`, then press Play once on a title that needs a
   transcode, such as HEVC 10-bit.
3. Within a minute, run `tvjs "JellyfinTizen.diagnostics.timelineText()"`. The startup should
   reach `playing`, and the server dashboard should show one transcode.
4. If the startup fails instead, collect `snapshot()`, `timelineText()` and `errors()`, then run
   the probe right away. Report all four outputs.
