# Chop Pads

A Firefox extension that turns any YouTube video into a sampler. Chop up a song,
put the chops on your **0–9** keys, and play them like pads.

![pads](extension/icons/icon.svg)

## What it does

- **10 pads on the number keys.** Press an empty pad's key to drop a chop at the current
  time, then press it again to play from that point. Number-row and numpad keys both work.
- **Each chop has its own speed and pitch.** Pick a chop, then use `[` / `]` to change its
  speed (0.5×–2×) and Shift + ↑/↓ to shift its pitch up to ±12 semitones. Speed and pitch
  are independent: speeding up a chop doesn't make it sound higher unless you turn on **TAPE**,
  which links them like a record.
- **Real drums behind you.** Seven grooves played on a sampled acoustic kit: boom bap, rock,
  funk, half-time, shuffle, disco and lo-fi. Each drum has five velocity layers, and the
  timing and dynamics are nudged slightly so it sounds played rather than looped. There are
  fills every four bars, an open hi-hat that the closed hat chokes, a small room sound,
  tap tempo and a level fader.
- **Three play modes**
  - **1-SHOT**: plays from the chop until the next chop, then stops (the default, for chopping).
  - **HOLD**: plays only while you hold the key down.
  - **JUMP**: jumps to the chop and keeps playing.
- **Fine-tuning.** Shift + ←/→ nudges the selected chop's start by 50 ms (add Alt for 10 ms) and replays it.
- **Markers on the progress bar.** Each chop shows as an amber line with its number.
- **Saved per video.** Your chops come back, with their speed and pitch, when you reopen the same video.
- **Sharing.** *Copy link* gives you a URL like
  `https://www.youtube.com/watch?v=ID#chops=1:12.5,2:30.25:1.1:-2`. Open it with the extension
  installed and the chops load. *Paste* takes the same link, or just the list.
- **Export to WAV for GarageBand (or any DAW).** *EXPORT WAV* records every chop to its own
  24-bit stereo WAV and downloads them in one ZIP, with a `chops.txt` listing each chop's time,
  length, speed and pitch, the chop link and your drum tempo. See [Exporting](#exporting).
- **Works in fullscreen**, and on Shorts.

## Controls

| Key | Action |
| --- | --- |
| `0`–`9` | Play that chop (an empty pad is set to the current time) |
| `Shift` + `0`–`9` | Set / move that chop to the current time |
| `Shift` + `←` / `→` | Nudge the selected chop 50 ms (`Alt` for 10 ms) |
| `Shift` + `↑` / `↓` | Pitch the selected chop up / down a semitone |
| `[` / `]` | Slow down / speed up the selected chop (`Shift` for 0.01× steps) |
| `B` | Start / stop the drums |
| `Esc` | Stop the chop |
| Right-click a pad | Clear it |
| `Alt` + `Shift` + `P` | Turn the pads on / off |

While the pads are on, they take over YouTube's own 0–9 "jump to 0–90%" shortcuts.
Turn them off with OFF (or `Alt+Shift+P`) and YouTube's keys work normally again.
Keys typed into the search box or comments are never captured.

**How pitch works.** Speed uses Firefox's built-in time-stretching. Pitch sends the video's sound
through a small pitch shifter built from Web Audio delay lines. It only switches on the first
time you play a pitched chop, adds about 35 ms of delay to the sound while a chop is pitched,
and is skipped on videos whose audio the browser won't let extensions read.
Seeking with YouTube's own controls puts the speed and pitch back to normal.

## Exporting

Click **EXPORT WAV** in the SET row. Each chop is recorded from its start to the next chop
(16 seconds at most), at the original speed and pitch so you can rework it in your DAW.
The LCD shows the progress; **Esc** (or the same button, now **CANCEL**) stops it.

- **It records in real time, silently.** The video plays each chop while its sound is captured,
  so ten chops take roughly as long as their combined length. You won't hear it.
- **Starts land on the hit.** Recordings are lined up with the video's clock (measured to within
  half a millisecond in Firefox and Chromium), then snapped to the sharpest attack within ±30 ms.
- **Wait for ads to finish** before exporting; an ad that starts mid-export stops it.
- Exports work on videos whose sound the browser lets extensions read (normal YouTube playback).

**In GarageBand (Mac):** unzip, then drag the WAVs from Finder onto an audio track, or below the
tracks to make new ones. Set the project tempo to the song's (the Carl Carlton example is about
120 BPM), and cut, copy and arrange the regions on the grid.

Only export and release audio you have the rights to use: putting out a track with a sample in it
usually needs the sample cleared.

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
  audio.js        pitch shifter, drum sampler, sequencer
  patterns.js     drum grooves and fills
  export.js       24-bit WAV and ZIP writers
  drums/          the drum samples (see Credits)
  background.js   Alt+Shift+P command
  popup/          toolbar popup with status and key help
test/harness.html a fake YouTube page for testing content.js in any browser
```

- Lint: `npx web-ext lint --source-dir extension`
- Run in a fresh Firefox profile with auto-reload: `npx web-ext run --source-dir extension --url https://www.youtube.com`
- Package: `npx web-ext build --source-dir extension --artifacts-dir dist`
- Export timing check: `python3 test/make-clicks.py` makes `test/clicks.wav` (a click on
  every second); open `/test/harness.html?src=/test/clicks.wav` and run `await runExportCheck()`.
  Every chop should start on a click (offset ≈ 0 ms).
- Harness: `ffmpeg -f lavfi -i testsrc=duration=30:size=640x360:rate=30 -f lavfi -i sine=frequency=330:duration=30 -c:v libx264 -pix_fmt yuv420p -c:a aac -shortest test/sample.mp4`,
  then `python3 -m http.server 8731` and open <http://localhost:8731/test/harness.html>.

Chops are stored only in your browser (`browser.storage.local`). The extension sends nothing anywhere.

## Credits and license

The code is MIT licensed.

The drum sounds in `extension/drums/` are trimmed and re-encoded hits from
**AVL Drumkits 1.1** (the "Black Pearl" kit) by **Glen MacArthur**,
<http://www.bandshed.net/avldrumkits/>, licensed **CC BY-SA 3.0**.
They keep that license: see [`extension/drums/LICENSE-AVL-Drumkits.txt`](extension/drums/LICENSE-AVL-Drumkits.txt).
Music you make with them is yours to license however you like.
The copy used here came from the [oramics/sampled](https://github.com/oramics/sampled) collection.
