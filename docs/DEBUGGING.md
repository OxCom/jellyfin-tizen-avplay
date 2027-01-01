# Debugging on a TV

## Scripts

All scripts read `.env` (see [TESTING.md](TESTING.md)) and connect to `TV_ADDRESS` with `sdb`.

| Script | What it does |
|---|---|
| `scripts\debug.ps1` | Runs `sdb shell 0 debug <package id>.<app name>`, reads the debug port from the output and forwards it to `localhost:7011`. The port is the `-Port` parameter. Open `chrome://inspect` or `http://localhost:7011`. |
| `scripts\logs.ps1` | Streams `sdb dlog` and keeps lines tagged `[AVPlay...]` (`[AVPlay]`, `[AVPlayer]`, `[AVPlayTracks]`), `[Settings]` or `ConsoleMessage`. |

The `logs.ps1` filter matches every tag that starts with `AVPlay` plus `[Settings]`, and keeps
`ConsoleMessage` lines. `events()` returns all tags, including any the filter drops.

## Debug logging

Logging is off by default. `warn` and `error` lines are always written. `debug` and `info` lines
need the `debug` setting.

Turn it on from the Client settings screen (Settings, Playback, "Client settings"), or with `tvjs`. This command also sets engine `avplay`,
preset `automatic` and fallback on, replacing the stored settings:

```
tvjs "localStorage.setItem('jellyfin-tizen-playback', JSON.stringify({schema:1,engine:'avplay',preset:'automatic',fallback:true,debug:true})); location.reload()"
```

Each line is written to the console as `[Tag] message data` and kept in a ring buffer of 500
entries. Older entries are dropped.

## The tvjs interface

`window.JellyfinTizen.diagnostics` is always present: startup timeline, errors, a state snapshot
and a manual AVPlay probe. See [AVPLAY-TROUBLESHOOTING.md](AVPLAY-TROUBLESHOOTING.md).

`window.jellyfinAVPlayDebug` exists only while `debug` is true. Without debug it is `undefined`.
The global appears or disappears when the player syncs it: at load, player construction, play and stop.
It does not change the instant debug is toggled in Client settings.
Read it as `window.jellyfinAVPlayDebug`, because a bare name throws a ReferenceError when absent.

| Call | Returns |
|---|---|
| `info()` | `state`, `generation`, `position`, `duration`, `src`, `preset` |
| `events()` | The ring buffer entries: `t`, `level`, `tag`, `msg` |
| `capabilities()` | For each AVPlay method the plugin lists, whether this firmware has it |
| `tracks()` | Output of `getTotalTrackInfo`, redacted, or `'unavailable'` |
| `setEngine(id)` | Writes the engine to the settings, for example `'avplay'` or `'html5'` |

Example: `tvjs "window.jellyfinAVPlayDebug.info()"`.

## Redaction

Every log line and every `events()`, `tracks()` and `info().src` value passes through
`JellyfinTizen.log.redact` or `redactUrl` before it is stored or printed.

- Object values under names ending in `token`, `key`, `secret`, `password`, `sessionid` or `deviceid`
  are replaced by `***`. So are `pw`, `cookie`, `set-cookie`, `Authorization` and
  `X-Emby-Authorization`.
- In strings, `name=value` and `name:value` pairs with those names are masked the same way.
  An `Authorization` header with the `MediaBrowser` or `Emby` scheme keeps its other parameters
  (Client, Device, Version) visible and masks only the sensitive ones such as Token and DeviceId.
  For other schemes the credential is masked and the scheme word stays.
- Bare `Bearer` and `Basic` credentials are masked.
- URLs are reduced to `.../<last path segment>?<redacted query>`. Host, earlier path segments and
  fragment are dropped.
- A string longer than 4096 characters is cut and ends with `…[+N chars]`.

Redaction is pattern-based. Known gaps: a pre-serialised string with
an array under a sensitive name (`{"token":["x1","x2"]}`) leaks part of the array, and
double-encoded separators (`%253D`) are not masked. Do not paste logs into public places without
reading them first.
