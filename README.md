# Chop Pads

A Firefox extension that turns any YouTube video into a sampler. Chop up a song,
put the chops on your **0–9** keys, and play them like pads.

![pads](extension/icons/icon.svg)

## What it does

- **10 pads on the number keys.** Press an empty pad's key to drop a chop at the current
  time, then press it again to play from that point. Number-row and numpad keys both work.
- **Three play modes**
  - **One-shot**: plays from the chop until the next chop, then stops (the default, for chopping).
  - **Hold**: plays only while you hold the key down.
  - **Jump**: jumps to the chop and keeps playing.
- **Fine-tuning.** Shift + ←/→ nudges the last chop by 50 ms (add Alt for 10 ms) and replays it.
- **Speed and pitch.** Set the speed from 0.5× to 2×. Untick *Keep pitch* to get a vinyl-style
  pitch shift.
- **Markers on the progress bar.** Each chop shows as a coloured line with its number.
- **Saved per video.** Your chops come back when you reopen the same video.
- **Sharing.** *Copy link* gives you a URL like
  `https://www.youtube.com/watch?v=ID#chops=1:12.5,2:30.25`. Open it with the extension
  installed and the chops load. *Paste* takes the same link, or just `1:12.5,2:30.25`.
- **Works in fullscreen**, and on Shorts.

## Controls

| Key | Action |
| --- | --- |
| `0`–`9` | Play that chop (an empty pad is set to the current time) |
| `Shift` + `0`–`9` | Set / move that chop to the current time |
| `Shift` + `←` / `→` | Nudge the last chop 50 ms (`Alt` for 10 ms) |
| `Esc` | Stop |
| Right-click a pad | Clear it |
| `Alt` + `Shift` + `P` | Turn the pads on / off |

While the pads are on, they take over YouTube's own 0–9 "jump to 0–90%" shortcuts.
Turn them off with ✕ (or `Alt+Shift+P`) and YouTube's keys work normally again.
Keys typed into the search box or comments are never captured.

## Install

### Try it now (temporary)
1. Download `chop-pads-x.y.z.xpi` from [Releases](../../releases), or clone this repo.
2. In Firefox, open `about:debugging#/runtime/this-firefox`.
3. Click **Load Temporary Add-on…** and pick the `.xpi` (or `extension/manifest.json`).

A temporary add-on stays installed until you restart Firefox.

### Keep it installed
Regular Firefox only installs add-ons that Mozilla has signed. You can either:
- **Sign it yourself, for free.** Create API keys at
  [addons.mozilla.org](https://addons.mozilla.org/developers/addon/api/key/), then run
  `npx web-ext sign --source-dir extension --channel unlisted --api-key ... --api-secret ...`.
  This gives you a signed `.xpi` that installs permanently in any Firefox.
- **Or** use Firefox Developer Edition, Nightly or ESR. Set `xpinstall.signatures.required` to
  `false` in `about:config`, then open the `.xpi`.

## Development

```
extension/        the add-on (Manifest V2, no build step)
  content.js      pads, keyboard handling, UI (in a shadow DOM), storage
  background.js   Alt+Shift+P command
  popup/          toolbar popup with status and key help
test/harness.html a fake YouTube page for testing content.js in any browser
```

- Lint: `npx web-ext lint --source-dir extension`
- Run in a fresh Firefox profile with auto-reload: `npx web-ext run --source-dir extension --url https://www.youtube.com`
- Package: `npx web-ext build --source-dir extension --artifacts-dir dist`
- Harness: `ffmpeg -f lavfi -i testsrc=duration=30:size=640x360:rate=30 -f lavfi -i sine=frequency=330:duration=30 -c:v libx264 -pix_fmt yuv420p -c:a aac -shortest test/sample.mp4`,
  then `python3 -m http.server 8731` and open <http://localhost:8731/test/harness.html>.

Chops are stored only in your browser (`browser.storage.local`). The extension sends nothing anywhere.

## License

MIT
