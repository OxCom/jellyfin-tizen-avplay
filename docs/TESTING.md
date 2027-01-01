# Device testing

Automated tests run with `npm test`. They use mocks, so the AVPlay behavior on a real TV is only
checked by the scripts below. The owner runs them and fills in the results.

## Setup

Copy `.env.example` to `.env` and set:

| Variable | Meaning |
|---|---|
| `JELLYFIN_WEB_SRC` | path of the jellyfin-web clone to build |
| `JELLYFIN_WEB_BRANCH` | optional, jellyfin-web branch to build, default `release-12.z` |
| `TIZEN_PACKAGE_ID` | Tizen package id for the app |
| `TIZEN_APP_NAME` | application name |
| `TIZEN_DISPLAY_NAME` | name shown on the TV |
| `TIZEN_CERT_PROFILE` | Tizen certificate profile used to sign |
| `TV_ADDRESS` | TV IP address |
| `TIZEN_STUDIO` | Tizen Studio folder, default `C:\tizen-studio` |

The TV must be in developer mode with the PC address allowed.

## A2: first run on a TV

1. Run `scripts\build-www.ps1`, then `scripts\package-wgt.ps1` (writes to `dist-wgt`), then `scripts\install.ps1`.
2. Run `scripts\debug.ps1`, then run `tvjs "window.jellyfinAVPlayDebug"`.
   Expected: `undefined`, because debug is off.
   `tvjs` is your existing remote JavaScript tool; without it, open the URL printed by `scripts\debug.ps1` in Chrome and run the same JavaScript in its console.
3. Turn debug on:
   `tvjs "localStorage.setItem('jellyfin-tizen-playback', JSON.stringify({schema:1,engine:'avplay',preset:'automatic',fallback:true,debug:true})); location.reload()"`
4. Play the test movie from its details page.
5. Record each item below in the Results table.

`window.jellyfinAVPlayDebug` exists only while `debug` is true. It has `info()`, `events()`,
`capabilities()`, `tracks()` and `setEngine(id)`.

| Check | What to record |
|---|---|
| Picture and audio | picture visible (y/n), audio (y/n) |
| OSD | visible over the video (y/n) |
| Debug info | output of `tvjs "window.jellyfinAVPlayDebug.info()"` |
| Remote | play/pause and stop work (y/n) |
| Seeking | +10 s, -10 s, and a 10 min seek |
| Back to details | no audio afterwards (y/n) |
| Open/close | 20 times, any hang or leftover audio |
| Startup blocker | while the player starts: full-screen backdrop poster (y/n), black-to-clear gradient at the bottom (y/n), spinning ring with "Loading" or "Loading NN%" in that band (y/n), no second jellyfin-web spinner (y/n), arrows/Enter/Play do nothing (y/n), Back and Stop each stop and close (y/n), holding Back leaves the details page in place (y/n), Exit closes the app (y/n) |

## Open device questions

Answer each one with what the TV does.

| Question | Answer |
|---|---|
| Is the AVPlay picture visible behind the Jellyfin OSD? | |
| Is an `<object type="application/avplayer">` element needed for the picture? It is on by default. Turn it off with `tvjs "localStorage.setItem('jellyfin-tizen-avplay-object','0'); location.reload()"` and compare. `localStorage.removeItem('jellyfin-tizen-avplay-object')` turns it back on. | Without it (build 7): white screen after Play on UE48JU6050. |
| One Play on an HEVC 10-bit title (for example Cars): does `JellyfinTizen.diagnostics.timelineText()` reach `playing`, by `oncurrentplaytime` or by `native time advancing without callback`? How many FFmpeg runs does the server log show? | Build 8: no start, three FFmpeg runs about 23 s apart. |
| While AVPlay starts, does the page you started from stay visible with the spinner, and does Back stop the start and leave no player behind? Try from an item page and from search. After Back on a resumed item, is the resume point unchanged? | |
| Does `seekTo` answer in READY before `play` (resume position)? | |
| Does AVPlay call back for `seekTo` issued in IDLE (before prepare)? | |
| What happens on `stop` or `close` during `prepareAsync`? | |
| Does `tizen install -t <device name>` accept the name that `sdb devices` prints? | |
| Do the `tizen security-profiles` flags `-d` and `-dp` behave as the scripts assume? | |
| Do the scripts run under Windows PowerShell 5.1? | |
| Does the Client settings screen look right with jellyfin-web `.dialog` styling? | |
| Settings, Playback: does the "Client settings" section show at the top, take remote focus, and open the screen with OK? | |
| A failed AVPlay start: does the loading spinner go away and the error dialog close with OK/Back? | |
| Which jellyfin-web layers must be transparent so the video shows? (list the CSS selectors) | |
| Does the server accept `VideoBitDepth` and `Height` profile conditions? Check the server log or the PlaybackInfo response for a profile error. | |
| Does the reported position match the picture after resume on a non-HLS transcode (transcoding offset mapping)? | |
| After a mid-playback network error, does playback recover or stop cleanly, and is the position saved? | |
| How often does the server receive progress reports during playback (server dashboard or log)? | |
| At the natural end of a movie, is the item marked played and the position correct? | |
| Seeking on a progressive (non-HLS) transcode: does the server restart the stream at the right position? | |
| If AVPlay cannot start an item, does a Jellyfin error dialog appear before the HTML5 retry, and does the HTML5 retry play? | |
| Do AVPlay calls throw a security or privilege error (would need a `<tizen:privilege>` in `config.xml`)? | |
| Back within the first 5 s of AVPlay startup: does the server dashboard keep a phantom playing session? | |
| `ls www/src` after the first build shows only this repo's files? | |

## Results

| Test | Date | Result | Notes |
|---|---|---|---|
| | | | |

## A4: tracks, subtitles and long playback

Run after A2 passes. Record every row in the A4 results table.

| Case | Steps | What to record |
|---|---|---|
| Audio tracks | Play a file with two or more audio tracks, switch tracks from the OSD in DirectPlay and in a transcode | which track plays after the switch, whether the switch is offered in each mode |
| Subtitles, external SRT | Play a file with an external SRT, turn it on and off | text visible (y/n), timing matches speech (y/n) |
| Subtitles, external VTT | Same with an external VTT | text visible (y/n), timing matches speech (y/n) |
| Subtitles, embedded SRT/VTT | Same with an embedded text track | text visible (y/n), timing matches speech (y/n) |
| Resume | Stop at about 10 min, play again from the details page | position after resume, picture and audio in sync (y/n) |
| Next episode | Let an episode end with a next episode queued | next item starts (y/n), delay in seconds |
| Suspend and resume | Press Home during playback, return after 1 min | playback state, picture (y/n), audio (y/n), position |
| 30 min | Play 30 minutes without input | stutter, freeze, drift between picture and audio |
| 60 min | Play 60 minutes without input | stutter, freeze, drift between picture and audio |
| Full movie | Play one movie from start to end | item marked played (y/n), final position |
| 20x open and close | Open and stop 20 times in a row | any hang, leftover audio, black screen |

### A4 results

| Test | Date | Result | Notes |
|---|---|---|---|
| | | | |
