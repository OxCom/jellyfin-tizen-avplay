# Debugging on a TV

## Scripts

All scripts read `.env` (see [TESTING.md](TESTING.md)) and connect to `TV_ADDRESS` with `sdb`.

| Script | What it does |
|---|---|
| `scripts\debug.ps1` | Runs `sdb shell 0 debug <package id>.<app name>`, reads the debug port from the output and forwards it to `localhost:7011`. The port is the `-Port` parameter. Open `chrome://inspect` or `http://localhost:7011`. |
| `scripts\logs.ps1` | Streams `sdb dlog` and keeps lines tagged `[AVPlay...]` (`[AVPlay]`, `[AVPlayer]`, `[AVPlayTracks]`), `[Settings]` or `ConsoleMessage`. |

The `logs.ps1` filter matches every tag that starts with `AVPlay` plus `[Settings]`, and keeps
`ConsoleMessage` lines. `events()` returns all tags, including any the filter drops.

## Manual debug session

Without the scripts, in PowerShell. Replace the TV address and the app id with your own:

```powershell
$sdb = 'C:\tizen-studio\tools\sdb.exe'
$tv = '192.168.44.215:26101'
& $sdb connect $tv
& $sdb -s $tv shell 0 debug JfAVPlay01.JellyfinAVPlay 300
& $sdb -s $tv forward tcp:7011 tcp:7011
```

`shell 0 debug` restarts the app in debug mode and prints the inspector port. The forward above
assumes that port is 7011; if the output names another, forward that one to local 7011.

## tvjs

`tvjs` evaluates one JavaScript expression in the running app through the forwarded inspector
port and prints the result. Add it to your PowerShell profile. It needs Node.js and the `ws`
package (`npm install` in this repo provides it).

```powershell
function tvjs {
  param([string]$Expression, [int]$TimeoutMs = 2000)
  node -e "const W=require('ws');const ms=Number(process.argv[2])||2000;const w=new W('ws://127.0.0.1:7011/devtools/page/1');const t=setTimeout(()=>{console.error('tvjs: no answer in '+ms+' ms');process.exit(1)},ms);w.on('open',()=>w.send(JSON.stringify({id:1,method:'Runtime.evaluate',params:{expression:process.argv[1],returnByValue:true,awaitPromise:true}})));w.on('message',d=>{const m=JSON.parse(d);if(m.id!==1)return;clearTimeout(t);const r=m.result||{};if(r.exceptionDetails||r.wasThrown||!r.result){const x=r.exceptionDetails||{};console.error('tvjs: exception: '+((r.result&&r.result.description)||x.text||JSON.stringify(m)));process.exit(1)}const v=r.result.value;if(typeof v==='string')console.log(v);else if(v===undefined)console.log(r.result.description||r.result.type);else console.log(JSON.stringify(v,null,2));process.exit(0)});w.on('error',e=>{console.error('tvjs: '+e.message);process.exit(1)})" $Expression $TimeoutMs
}
```

`tvjs "<expression>" [timeoutMs]`. It exits as soon as the answer arrives, or after the timeout
(2 s by default) with `tvjs: no answer in <n> ms`. Strings print as-is, so text with line
breaks stays readable; other values print as indented JSON. An exception prints one line,
`tvjs: exception: <message>`, and exits with code 1. A Promise is awaited up to the timeout,
so a slow one needs a larger value, for example `tvjs "JellyfinTizen.diagnostics.probe()" 40000`.
The page answers late while it loads or while AVPlay saturates the network, so give such
calls 10000 or more. Run it from the repo folder so `require('ws')` finds the package.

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
