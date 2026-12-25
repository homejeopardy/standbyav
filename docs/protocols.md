# Standby AV protocols

How Standby AV talks to phones, crew cue-light phones and wireless projector screens.
Anything that speaks these (for example the Standby AV Mac app) can take either side.

Contents: [The relay](#1-the-relay) · [Phone remote](#2-phone-remote) ·
[Wireless projectors](#3-wireless-projectors) · [Limits and numbers](#4-limits-and-numbers)

---

## 1. The relay

Every message between devices goes through public MQTT brokers over secure WebSockets.
The devices can be on different networks (even mobile data); nothing is hosted by us.

| | |
|---|---|
| Brokers (both used at once) | `wss://broker.hivemq.com:8884/mqtt` and `wss://broker.emqx.io:8084/mqtt` |
| WebSocket subprotocol | `mqtt` |
| MQTT | 3.1.1 (protocol level 4), clean session, keep-alive 30 s (PINGREQ every 20 s), random client id `sav-xxxxxxxx` |
| QoS | 0 for everything (subscribe and publish), no retained messages |
| Reconnect | 3 s after a socket closes |
| Topic | `standby-av/v1/<ROOM>/<type>` |
| Payload | one UTF-8 JSON object |

**Rooms.** `<ROOM>` is 8 capital letters from `ABCDEFGHJKLMNPQRSTUVWXYZ` (no I or O).
Each feature has its own room, kept per computer in `localStorage`:

| Feature | Room | Kept in |
|---|---|---|
| Phone remote | `<CODE>` | `sav-remote` `{on, room, control}` |
| Cue lights | `L<CODE>` | `sav-lights` |
| Wireless projectors | `<CODE>` (a different code) | `sav-wireless` `{room}` |

Anyone who knows a room code can join the room. "New code" makes a new one.

**Every payload** gets two fields added by the sender:

- `mid`: a random id (16 base-36 chars). Receivers drop a `mid` they've seen (the last 400), so the
  same message arriving from both brokers counts once, and a device ignores its own echo.
- `ts`: the sender's `Date.now()` in ms.

**Size.** We never publish a payload over **32 KB** (`Relay.MAX`; bigger ones are refused and
logged). The brokers accept more, but their exact limits for public use aren't published, so we keep
well clear. Anything that can be big (the cue list) is split into parts; media never goes over MQTT.

**Subscriptions.** A device subscribes to `standby-av/v1/<ROOM>/` + each of its filters:
the computer to `#` (remote) or `p/+/up` (wireless); a phone to `state`, `cues` and `script`;
a wireless screen to `p/<projector id>/down`.

---

## 2. Phone remote

Page: `remote.html?room=<ROOM>` (the QR code in Settings → Phone remote).
Computer side: `js/remote.js`. Phone side: `remote.html`.

### Phone → computer

**`hello`** every 5 s, on joining, and when the page comes back to the front:

```json
{ "phone": "k3j9x0ab", "sig": "1x7f0k2" }
```

`phone` is a random id kept by the phone. `sig` is the signature of the cue list the phone has
(`""` if none). The computer answers with `state` at once, and with the cue list if `sig` differs.
A phone not heard from for 15 s no longer counts as joined.

**`cmd`**: `{ "phone": "…", "action": "<action>", … }`

| action | extra fields | does |
|---|---|---|
| `go` | | GO (same as the GO button: fires the standby cue) |
| `pause` | | pause everything, or carry on if everything is paused (old phones) |
| `pauseAll` / `resumeAll` | | pause everything / carry on |
| `fadeAll` | | fade out all (the show's fade-all time) |
| `panic` | | panic: quick fade of everything (the phone makes you hold the button ½ s) |
| `prev` / `next` | | move the standby one cue up / down the cue list on screen |
| `standby` | `id` | stand by that cue. A cue inside a group stands by its top-level group; a cue in another cue list switches the computer to that list |
| `list` | `li` | switch the computer's cue list on screen to list number `li` (0-based) |
| `pauseCue` / `resumeCue` / `stopCue` | `iid` | pause / carry on / stop (with its own fade-out) one playing cue; `iid` comes from `state.playing` |
| `startMusic` / `stopMusic` | | Mac app only: start the pre-show music / fade out the pre-show or interval music. Starting does nothing if some is on |
| `cues` | | send the cue list again (allowed in watch-only mode) |
| `script` | | send the script again (allowed in watch-only mode) |
| `addCue` | `id` (a UUID the phone picks), `line`, `kind` (`memo`, `sound`, `video`), `name`, `notes`, `script` | add a cue on that script line. Sent again until the cue shows up in the list; the same `id` is only added once |
| `placeCue` | `id`, `line` (left out = take it out of the script), `script` | put a cue on a script line |
| `removeCue` | `id` | take away a cue that was added from a phone |

`script` in those is the signature of the script the phone sees; they're ignored if it isn't the current one.
Only the Mac app has scripts (0.6.7 on). The website sends no `state.script`, and the phone then shows no Script tab.

With "Its buttons work" off (watch-only), the computer ignores every action except `cues`;
`state.control` is then `false` and the phone greys its buttons out.
Commands are also ignored when no show is open.

### Computer → phone

**`state`** whenever anything shown changes (checked 4 times a second), and at least every 0.5 s
while something plays or an auto-follow counts down, otherwise every 3 s:

```json
{
  "open": true,
  "show": "Into the Woods",
  "list": "Act 2",          // the cue list on screen, "" if the show has one list
  "li": 1,                  // its index
  "sig": "1x7f0k2",         // signature of the current cue list (see "cues")
  "standby": { "id": "…", "num": "12", "title": "Storm", "notes": "Wait for the bow" },   // or null at the end. "gone": true = GO has fired it and it stays here until a cue is chosen
  "next": { "id": "…", "num": "13", "title": "Rain" },                                  // or null
  "playing": [
    { "iid": "…", "id": "…", "num": "11", "title": "Overture", "k": "sound", "c": "#C04040",
      "el": 12.3, "tot": 95.0, "loop": false, "paused": false, "delay": false, "stopping": false }
  ],
  "paused": false,          // anything paused
  "auto": 2.4,              // seconds until the standby cue starts by itself, or null
  "control": true,          // false = watch only
  "script": "9k2l1a",       // Mac app only: signature of the script, "" if the show has none
  "music": { "on": true, "interval": false, "name": "Jazzy Christmas" },   // Mac app only, and only if the show has pre-show music or some is on
  "edit": true              // Mac app only: cues can be added (not locked, not watch only)
}
```

`el` is seconds elapsed (or of delay, when `delay` is true), `tot` the total if known, else `null`.
The phone counts `el` and `auto` on by itself between messages. With no show open: `{ "open": false, "control": … }`.

**`script`** (Mac app only), when a phone's `hello` has an `ssig` that isn't the current one, or on `cmd`
`script`: `{ "sig": "9k2l1a", "part": 0, "of": 3, "lines": ["…", …] }`, at most 24 KB of lines a part.
In `cues`, a cue placed in the script has `s`, its line number (from 0).

**`cues`**: the whole show's cue lists, sent when they change (checked every second), when a
phone's `hello` has an old `sig`, and on `cmd cues`. Split into parts of at most 24 KB of cues:

```json
{ "sig": "1x7f0k2", "part": 0, "of": 3, "lists": ["Act 1", "Act 2"],
  "cues": [ { "i": "id", "l": 0, "n": "12", "t": "Storm", "k": "group", "d": 0, "g": 1, "c": "#C04040",
              "len": 95.0, "a": "auto", "f": 1, "x": 1 } ] }
```

| field | meaning |
|---|---|
| `i` | cue id |
| `l` | cue list index |
| `n`, `t` | number, title (as the list shows it) |
| `k` | kind: sound, video, group, fade, wait, memo, mic, midi, midifile, script, start, stop, pause, devamp, goto, arm |
| `d` | depth: 0 = top level, 1 = inside a group, … |
| `g` | 1 = a group (its children follow it, with a bigger `d`) |
| `c` | the cue's own colour (missing = the kind's colour) |
| `len` | length in seconds, or a word ("loop", "stays up", "live"); missing if unknown |
| `a` | continue: "auto" (auto-continue) or "follow" (auto-follow); missing = waits for GO |
| `f`, `x` | 1 = flagged, 1 = disarmed |

Cues are in order, depth first, every list one after another. `sig` is FNV-1a (32-bit, base 36) of
the JSON of `[lists, all cues]`. A phone keeps the parts of one `sig` until it has all `of` of
them, then replaces its list. If parts go missing it asks again (`cmd cues`, at most every 3 s).

### Flow

```
phone                          relay                         computer
  | hello {phone, sig:""}  ------------------------------->   |
  |   <------------------------------------------  state      |
  |   <------------------------------------------  cues 0/2   |
  |   <------------------------------------------  cues 1/2   |
  | cmd {action:"standby", id}  -------------------------->   |  standby moves
  |   <------------------------------------------  state      |
  | cmd {action:"go"}  ----------------------------------->   |  GO
```

---

## 3. Wireless projectors

A projector whose screen is **Wireless** is shown by another device that opens
`projector.html?room=<ROOM>&p=<projector id>` (QR code and link in Projection, under that projector).
Computer side: `js/wireless.js` (called by `js/projection.js`). Screen side: `js/wireless-screen.js`,
drawing with the same `js/projector.js` as a projector window on the main computer.

Two paths:

1. **The relay** (always): hello, signalling, the layout, and what to show (frames).
   Enough for text, colour, spotlight and test-grid cues.
2. **A direct WebRTC link** (when the network allows): faster frames, a clock, and the
   **media files**. Pictures and videos need it (or must already be saved on the screen).

Several screens can open the same projector's link; several projectors can be wireless at once.

Each wireless projector **sends pictures** one of two ways (the operator picks, per projector):

| `send` | how | good for |
|---|---|---|
| `files` (default, and for shows saved before this existed) | the media files are copied to the screen once (data channel `media`) and it plays them itself | the sharpest picture; keeps working if the link drops once copied |
| `stream` | the computer draws each box and sends it as a **live WebRTC video track**; no files are sent | any phone (iPhones that won't play copied videos); slightly softer, ~0.2 s behind, needs the direct link the whole time |

See [Live stream](#live-stream-send-stream) below.

### Relay topics

| Topic (after the room) | Direction | Messages (field `t`) |
|---|---|---|
| `p/<projector id>/up` | screen → computer | `hello`, `sig`, `bye` |
| `p/<projector id>/down` | computer → screens | `layout`, `frame`, `sig` |

Every screen message carries `dev`: a random id the screen keeps for the life of the browser tab
(`sessionStorage`, so a reload keeps it; two tabs are two screens).

### Screen → computer (relay)

**`hello`** on connecting, every 4 s, on resize, on full-screen changes and when the page comes back:

```json
{ "t": "hello", "dev": "…", "w": 1920, "h": 1080, "dpr": 1, "fs": true,
  "ua": "Mozilla/5.0 …", "sess": "…", "have": ["c108b9b9f24843e39c170aed.mp4", "…"] }
```

`w`×`h` is the page's size in CSS pixels (the whole screen when full screen). The computer uses
it as the projector's size, so the mapping editor takes that shape. `sess` is the WebRTC session
the screen is in (`""` if none). `have` lists up to 100 media ids already saved on the screen.
A screen not heard from for 20 s (and with no direct link) is forgotten.

**`bye`** `{ "t": "bye", "dev" }` when the page closes.

### Computer → screens (relay or direct link)

**`layout`**: the projector and its boxes. Sent when it changes (at most 20 a second while a corner
is dragged), to a new screen at once, and over the relay at least every 5 s:

```json
{ "t": "layout", "ep": "…", "rev": 7, "show": "Into the Woods",
  "output": { "id": "…", "name": "Projector 2" }, "send": "files",
  "surfaces": [ { "id": "…", "name": "Box 1", "corners": [[0,0],[1,0],[1,1],[0,1]],
                  "masks": [ { "points": [[0.4,0.4],[0.6,0.4],[0.6,0.6]] } ],
                  "brightness": 1, "blend": { "l": 0, "r": 0.1, "t": 0, "b": 0, "curve": 2.2 } } ] }
```

Corners and mask points are fractions of the screen (0–1, top left first, clockwise), so they map
onto whatever screen shows it. `output: null` means this projector isn't wireless in the open show
any more (or was deleted). `ep` is a random id per computer page load; `rev` counts up within it.
A screen ignores an older `rev`, and resets its counters when `ep` changes.
`send` is `"files"` or `"stream"` (missing = `"files"`); changing it changes the layout (new `rev`).

**`frame`**: what the projector shows right now.

```json
{ "t": "frame", "ep": "…", "seq": 1042, "at": 1797828384988.4, "bo": 0,
  "boxes": [ { "id": "<surface id>", "grid": false, "items": [ { …item… } ] } ] }
```

- `at`: the computer's clock (`performance.timeOrigin + performance.now()`, ms since 1970) when the
  frame was made. Times in items are true at `at`.
- `bo`: blackout, 0–1.
- `seq` counts up; a screen ignores a frame whose `seq` isn't newer (within one `ep`).
- When: whenever anything changes (blackout, an item, opacity to 0.001, …) at most 30 a second
  over the direct link, and every 0.5 s while a video or moving text runs, otherwise every 1 s.
  Over the relay (only while a screen of that projector has no direct link): at most 8 a second,
  else every 2 s.

An **item** is one picture in a box, bottom first. Fields left out are unset:

| field | meaning |
|---|---|
| `iid` | id of this run of the cue (stays the same while it's up) |
| `content` | `media`, `text`, `colour`, `spot` (camera cues aren't sent to wireless screens) |
| `media` | media id of the picture or video (content `media`) |
| `isMovie`, `playing` | a video; whether it's playing now |
| `pos` | video position in seconds at `at`; `rate` its speed. While `playing`: position now = `pos + (now − at)/1000 × rate` |
| `lo`, `hi` | the video's start and end points (seconds) |
| `run` | false while the cue is paused |
| `t` | seconds since the cue started, at `at` (moving text); goes on while `run` |
| `opacity` | 0–1 |
| `fit` | `fit`, `fill`, `stretch` |
| `text`, `textSize` (fraction of screen height), `textColor`, `align`, `bg`, `motion` (`none`, `roll`, `crawl`, `type`), `time`, `loop` | text cues |
| `colour` | colour cues |
| `spot {x,y,size}`, `soft` | spotlight cues |
| `view {zoom,x,y}`, `rotate`, `flipH`, `flipV` | position of the picture in its box |
| `bright`, `contrast`, `sat`, `tint`, `tintAmt`, `blur`, `invert`, `sepia`, `hue`, `shape`, `vignette`, `crop {t,r,b,l}` | picture effects |

The screen draws items with `js/projector.js` exactly as a projector window does. Media it hasn't
got yet is left out (and the screen says so).

**`sig`** (signalling, relay only), always with `dev` (the screen it's for) and `sess`:

| direction | fields |
|---|---|
| computer → screen | `sdp` (the offer `{type:"offer", sdp}`), or `ice` (a candidate, `RTCIceCandidate.toJSON()`), or `failed: true` |
| screen → computer | `sdp` (the answer), or `ice` |

### Making the direct link

```
screen                                  relay                                 computer
  | hello {dev, sess:""}  ------------------------------------------------>    |
  |   <------------------------------------  layout, frame (relay, at once)    |
  |   <-------------------------------  sig {dev, sess:S, sdp: offer}          |  new RTCPeerConnection,
  |   <-------------------------------  sig {dev, sess:S, ice} …               |  channels "ctl" + "media"
  | sig {sess:S, sdp: answer}  ------------------------------------------->    |
  | sig {sess:S, ice} …  ------------------------------------------------->    |
  |==================== WebRTC data channels open ============================|
  |   <======================  layout, frame, manifest (ctl)                   |
  | have {files} (ctl)  ===================================================>   |
  |   <======================  file, chunks…, end (media)                      |
```

- The **computer offers**, to every screen that says hello without a working link. ICE server:
  `stun:stun.l.google.com:19302` only (no TURN). Candidates trickle over the relay, both ways;
  ones that arrive before the remote description are held until it's set.
- Each offer has a new `sess`. A screen getting an offer drops any older connection. Messages with
  another `sess` are ignored.
- **Failure:** no open `ctl` channel 15 s after the offer, or `connectionState` `failed`: the computer
  closes it, sends `sig {failed:true}`, and offers again after 30 s. Both sides then say, in plain
  words, that the network blocks device-to-device traffic and to use the booth router or a phone
  hotspot. Frames keep coming over the relay, so text, colour and spotlight still work.
- A screen whose `hello` shows a different `sess` than the computer's (it reloaded) gets a new
  offer (not within 8 s of the last one). If the computer reloads, screens are offered again on
  their next hello.

### Data channel `ctl` (ordered, reliable; JSON text)

| message | direction | |
|---|---|---|
| `layout`, `frame` | computer → screen | as above |
| `ping {a}` | screen → computer | `a` = screen clock (`performance.timeOrigin + performance.now()`) |
| `pong {a, b}` | computer → screen | `b` = computer clock when answered |
| `manifest {files: [{id, size, type, name}]}` | computer → screen | every media file this projector's cues use, in cue order. Sent when the link opens and whenever the list changes (checked every second) |
| `have {files: {id: bytes}}` | screen → computer | answer to `manifest`. `bytes` = `size` if saved whole, or how much is saved of a file that was cut off (a multiple of 1 MB) |
| `got {id, bytes}` | screen → computer | after each 1 MB is saved: total saved so far |
| `done {id, size}` | screen → computer | file put together, checked and saved |
| `fail {id, why}` | screen → computer | damaged, or couldn't save (e.g. out of space). The computer tries again (up to 5 times per screen) |
| `status {w, h, dpr, fs}` | screen → computer | size or full screen changed |
| `streams {w, h, fps, boxes: {mid: box id}}` | computer → screen | live stream only: which video track is which box. See below |
| `status {w, h, dpr, fs, stream: {w, h, fps, err?}}` | screen → computer | live stream only: what the screen receives, sent whenever it changes |

**Clock.** The screen pings 8 times, ½ s apart, then every 10 s. For each pong:
`rtt = now − a`, offset sample = `b − (a + rtt/2)`. It keeps the last 10 and uses the one with the
smallest `rtt`. Computer time = screen time + offset. Without a direct link it estimates the offset
from relay frames as the largest `at − (screen time on arrival)` of the last 20 (latency makes it
low, never high).

**Video sync.** The screen works out where each playing video should be from `pos`, `at` and the
clock. If it's off by more than 0.6 s it jumps there (plus 0.1 s, for the time a jump takes);
between 0.025 and 0.6 s it plays up to 12 % faster or slower until it's back in step. A paused
video is put exactly at `pos` (to 0.04 s).

### Data channel `media` (ordered, reliable)

One file at a time per screen, in manifest order, only the files the screen hasn't got:

1. text `{"t":"file","id","size","type","name","from"}`: starting (or carrying on from byte `from`).
2. binary chunks, each: `[1 byte: n][n bytes: media id, ASCII][8 bytes: byte offset, float64 big-endian][up to 16 384 bytes of the file]`.
   Chunks come in order; one that doesn't follow on makes the screen drop the file in progress and
   send `have` again.
3. text `{"t":"end","id"}`.

**Saving and carrying on.** The screen saves every 1 MB ("piece") to IndexedDB as it arrives
(database `sav-screen`, store `parts`, key `<id>|<piece number>`), then sends `got`. At `end` it
puts the pieces together, checks the length and (for files up to 64 MB) that the SHA-256 of the
file starts with the media id's first 24 hex digits, saves it in store `media` (key = media id),
deletes the pieces and sends `done`. (Since v11 the page shows a file as soon as it is checked, saves it after, and deletes the pieces last; `status` carries `saved` (files kept on the device for good), `saving` and `saveErr`.) After a reload or a dropped link, `have` reports the whole
pieces saved, and the computer carries on from there. Files already saved are never sent again.

**Flow control.** The computer reads 1 MB at a time and sends 16 KB chunks while the channel's
`bufferedAmount` is under 1 MB (else it waits for `bufferedamountlow` at 256 KB), and never gets
more than 8 MB ahead of what the screen has acknowledged (`got`). Frames go on `ctl`, so a GO isn't
stuck behind a big file.

### Live stream (`send: "stream"`)

When a projector's layout says `send: "stream"`, the screen gets **no files** (the `manifest` is
empty) and **draws no items**. Instead:

**Computer (operator) side, which does all the work:**

1. For each box of the projector, keep a canvas the shape of **the screen** (not of the box: a box's
   content is laid out over the whole screen and then corner-pinned, exactly as in a projector
   window). Size: the linked screen's `w × h × dpr` in real pixels, scaled down so the long side is
   at most **1280** (16:9 → 1280×720), even numbers. With several screens on one projector, use the
   biggest. Re-check when a screen's `hello`/`status` changes size.
2. Draw each box into its canvas, unwarped, **30 times a second**, from the same per-item state a
   `frame` carries: black background, then the items bottom first with their `opacity`,
   fit/fill/stretch, `view` (zoom, x, y), `rotate`, `flipH`/`flipV`, colour filters, `tint`
   (blend mode *color*, `tintAmt`), `vignette`, `shape`/`crop`, text (still, roll, crawl, type),
   colour and spotlight; then the **box's `brightness` and the blackout** as a black layer of
   opacity `1 − (1 − bo) × brightness`. Video positions follow the cue as in a projector window.
   Live camera cues can be streamed too. **Not** drawn into the stream: corner pins, masks and soft
   edges (the screen still applies those from the layout) and the test grid (the screen draws it
   from `frame`).
3. Send each canvas as a video track (Chrome: `canvas.captureStream(30)`) on the **existing**
   RTCPeerConnection, one `sendonly` transceiver per box:
   - The **computer always offers**, also for these changes. If the projector is already in
     stream mode when the link is made, the transceivers go into the first offer. Otherwise (the
     operator switches to stream, or adds a box) add transceivers and send a **new offer with the
     same `sess`** over the relay (`sig {dev, sess, sdp: offer}`); the screen answers it on the same
     connection, without dropping the data channels. Only offer from `signalingState` `stable`;
     if no answer comes in 8 s, send the same offer again.
   - Transceivers are reused, never removed: a box that goes away (or switching back to `files`)
     sets its sender's track to `null` (`replaceTrack(null)`, no new offer) and leaves the map.
   - Codec: H.264 preferred (`setCodecPreferences`, the others after it), since phones decode
     it in hardware. VP8 works too.
   - Encoder (`sender.setParameters` after the answer): `maxBitrate` ≈ 5 Mbps for 1280×720,
     scaled by pixel count and kept within 1.5–6 Mbps; `maxFramerate` 30;
     `scaleResolutionDownBy` 1; `degradationPreference` `"balanced"` where the browser takes it.
4. After every negotiation (and whenever it changes) send on `ctl`:

   ```json
   { "t": "streams", "w": 1280, "h": 720, "fps": 30, "boxes": { "1": "<box id>", "2": "<box id>" } }
   ```

   `boxes` maps each transceiver's **`mid`** (as a string) to the box (surface) id it carries.
   Only transceivers with a track are listed; `{}` means nothing is streamed. `w`, `h`, `fps` are
   what is being sent (for information).
5. `frame`s still go out (they carry the test grid, and `bo` for information), but each box has
   **`items: []`** and **`on`**: `1` if anything is up in that box, else `0`. The screen shows a
   box's video only while `on` is 1, so an empty box stays see-through and the grid still shows.

**Screen side (already in projector.html; nothing else is needed):** on `ontrack` it keeps each video
track by its transceiver `mid`; with the `streams` map it shows the track as the box's whole picture
(a muted, `playsinline`, autoplaying `<video>` with `srcObject`, stretched over the screen, then
corner-pinned, masked and soft-edged like any box). It applies no blackout or brightness of its own
(they're in the picture). If the browser won't start the video it shows "Tap to start the
pictures". Every second it reads `getStats()` (`inbound-rtp` video: `frameWidth`, `frameHeight`,
`framesDecoded`) and shows "Live stream: receiving 1280×720 · 30 fps", or the problem, and sends it
back as `status {…, stream: {w, h, fps, err?}}` (`err`: `"needs the direct link"`,
`"waiting for the video…"`, `"no pictures arriving"`, `"needs a tap on the screen to start the
pictures"`).

A live stream needs the direct link the whole time: with no link (network blocks it) the screen
says so and shows nothing. There's no relay fallback for pictures in stream mode.

**Media ids** are the first 24 hex digits of the file's SHA-256 plus its extension in lower case,
e.g. `c108b9b9f24843e39c170aed.mp4` (the same ids the show and GitHub sync use).

---

## 4. Limits and numbers

| | |
|---|---|
| Relay payload | ≤ 32 KB (the cue list is split into ≤ 24 KB parts) |
| Phone `state` | on change, ≥ every 0.5 s while playing, else every 3 s |
| Phone `hello` | every 5 s; a phone counts as joined for 15 s |
| Screen `hello` | every 4 s; forgotten after 20 s |
| Frames | ≤ 30/s direct, ≤ 8/s relay; refreshed every 0.5 s (moving) / 1 s (still) direct, 2 s relay |
| Layout | ≤ 20/s while editing; relay refresh every 5 s |
| Direct link | 15 s to connect, then retried every 30 s; STUN only |
| Media | 16 KB chunks, 1 MB pieces, 8 MB window, 1 MB / 256 KB buffer marks |
| Live stream | one video track per box; ≤ 1280 px long side, 30 fps, ~5 Mbps at 1280×720 (1.5–6 Mbps), H.264 preferred |
| Message ids | 400 remembered per room for dropping duplicates |
