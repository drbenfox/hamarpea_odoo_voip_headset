# Yealink WH66 headset call control for the Odoo 18 softphone (WebHID)

## Goal
A small Odoo 18 module (suggested name: `hamarpea_voip_headset`) that lets the Yealink WH66 DECT headset and base control the Odoo VoIP softphone directly from the browser over WebHID, with no Yealink software:
ring, answer, reject, hang up, mute, hold, dial from the base keypad, keypad tones (DTMF) during a call, and the Teams button as a configurable action.

The protocol below was verified by hand on real hardware (2026-11-28). The reference implementation is
`wh66-hid-console.html`: its `handleTelephony()` / `simOut()` logic is the state machine to port.

## Priorities (how the front desk actually works)
Outgoing calls are made by click-to-call or the Odoo on-screen dialer. **The must-have is answering incoming calls from the headset button.**

**Phase 1, ship first:**
1. Incoming call → headset rings (`0x24`), even when the Odoo tab is in the background
2. Answer from the headset/base → Odoo answers, audio goes through the headset
3. Hang up from the headset; remote hang-up and Odoo-UI hang-up → headset goes idle
4. Reject from the base
5. Mute and hold in both directions (headset ↔ Odoo UI)
6. Click-to-call / on-screen dialer → headset goes off-hook (`0x01`), hang up from the headset
7. Reconnect after a replug or page reload without user action; a single "Connect headset" button for the first approval
8. Hard-coded WH66 profile + generic fallback

**Phase 2:** Headset Profiles model, Detect/Learn, Teams button action.
**Phase 3 (optional):** dialing from the base keypad, DTMF from the keypad.

Phase 1 practical checks:
- The browser's audio input/output for the softphone must be the WH66 (check Odoo's softphone audio settings or the Chrome default device); otherwise the call is answered but the audio plays through the PC speakers.
- Only the tab with the softphone should drive the headset (see Multi-tab below); the ring must not be lost if the secretary is working in another Odoo tab.

## Before writing code
- Read the installed Odoo 18 `voip` module source (`voip/static/src/...`). Find the softphone/call service:
  how incoming calls are signalled, and the methods for answer, reject, hang up, mute, hold, DTMF and dial.
  Patch with `@web/core/utils/patch` or a new service. Do not fork the core files.
- Confirm how call state changes can be observed (reactive store / events), so the output report is always
  **derived from Odoo's call state**. The headset only sends events; Odoo is the source of truth.

## Device
- vendorId `0x6993`, productId `0xb02b`, productName "Yealink WH66"
- Use only the HIDDevice whose `collections` include usagePage `0x0B` (telephony).
  A second device, "HID debug interface" (page 0xff01), must be ignored. Sending to it fails.
- Ignore report 1 (consumer page 0x0C, volume). The base emits volume bursts on its own when the audio link opens or closes.

## Input report 2 (2 bytes, little-endian 16-bit value `v = b0 | b1<<8`)
| bit | usage | behaviour | meaning |
|---|---|---|---|
| 0 | 0x0B/0x20 Hook | **state**, re-sent often | off-hook = 1 |
| 1 | 0x0B/0x97 | pulse | **answer** while ringing |
| 2 | 0x0B/0x2F Mute | pulse | toggle mute |
| 3 | 0x0B/0x21 Flash | pulse | toggle hold |
| 4 | 0x0B/0x24 Redial | pulse | (unused) |
| 5 | 0x0B/0x50 Speed dial | pulse | (unused) |
| 6 | 0x09/0x07 Button 7 | pulse | **reject** while ringing |
| 7–10 | keypad array | value | 1..10 = digits 0..9, 11 = `*`, 12 = `#` (12 exceeds the declared logical max; accept it) |

## Input report 155 (usage page 0xFF99, usage 0x04): the Teams button
- byte0 bit0 pulses 1 then 0. Trigger a configurable action, e.g. open the record of the current or last caller.

## Output report 2 (2 bytes: `[b0, 0x00]`)
| value | meaning |
|---|---|
| `0x00` | idle |
| `0x24` | incoming call (0x04 ring LED + 0x20 ringer sound). `0x04` alone is a silent light |
| `0x01` | call active (off-hook) |
| `0x03` | active + muted (headset says "muted") |
| `0x09` | active + on hold |
| `0x0B` | active + muted + on hold |

## Quirks (all verified)
1. **Packed reports:** one `inputreport` event can contain several report 2s: `[d0 d1] [02 d0 d1] [02 d0 d1]…`.
   Split them (after the first 2 bytes: while next byte == 0x02, take the next 2 bytes) and process in order.
2. **Act only on changes:** keep the previous `v`. Hook: act on 0→1 and 1→0 only. Pulses: act on the rising edge only.
3. **Answer** sends bit1 and then, about 2 ms later, hook=1. While ringing, treat **whichever comes first** as answer, and ignore the other.
4. **Hang-up** is preceded by a repeat of the current state (`[01 00]` then `[00 00]`). Change-only handling covers this.
5. **Dial from the base:** with no call, the base sends the whole number as a burst of keypad values (each followed by `[00 00]`), then hook 0→1.
   Collect the digits while idle (clear the buffer after about 10 s of no input, or on hang-up). On hook 0→1 with a non-empty buffer, place an Odoo outgoing call to that number and send `0x01`.
   Hook 0→1 with an empty buffer (a local call started on the base): ignore, or open the dialer.
6. A call started on the headset/base with no digits is **not** reported. Accept this.
7. Keypad presses during a call → Odoo DTMF.
8. Reject sends no hook change. Odoo must decline the call itself, then send `0x00`.

## State machine (port from the console)
- Odoo incoming call → send `0x24`
- ringing + (bit1 rising OR hook 0→1) → Odoo answer → send `0x01`
- ringing + bit6 rising → Odoo reject → send `0x00`
- Odoo click-to-call starts → send `0x01` (the headset echoes hook=1; ignore it, since the call is already active)
- active + bit2 rising → Odoo toggle mute → send `0x01 | muted<<1 | held<<3`
- active + bit3 rising → Odoo toggle hold → send as above
- active + hook 1→0 → Odoo hang up → send `0x00`
- Odoo-side state change (remote hang-up, mute clicked in the UI, missed call, etc.) → re-send the output matching the new state
- Odoo-side ring ends unanswered → send `0x00`

## WebHID plumbing
- `navigator.hid.requestDevice()` needs a user click: add a "Connect headset" button (softphone settings or the systray).
  After the first approval, use `navigator.hid.getDevices()` on load, plus `connect`/`disconnect` events, to reconnect automatically.
  **Re-attach the `inputreport` listener on every (re)open.** A missing re-attach after replugging caused silent failures during testing.
- Chrome or Edge only, over HTTPS (Odoo.sh is fine). Feature-detect `'hid' in navigator` and do nothing on other browsers.
- Several Odoo tabs: make sure only one tab drives the headset (e.g. the tab with the softphone open, or a leader chosen over a `BroadcastChannel`).
- Make everything fail silently (log only). A headset problem must never break the softphone.

## Multi-headset design: profiles configurable without hex

The WH66 is the first supported device, not a hard-coded one. Build two layers.

### Layer 1: generic, descriptor-driven engine (JS)
- On open, walk `device.collections[].inputReports/outputReports[].items` and compute the **bit offset of each usage**
  (accumulate `reportSize * reportCount` per item, expanding ranges and arrays). Keep a map like
  `usage 0x000b0020 → {reportId, bitOffset, size, isRelative, isArray}`.
- Decode every input report into a set of *usage values*, then translate usages to **roles** using the active profile.
- Unpacking (quirk 1) is automatic: if `data.byteLength` is larger than the declared report length and the next byte equals the report ID, split. No setting needed.
- Change/rising-edge handling (quirk 2) is always on.
- Output: set the bit of each output usage the profile maps to a role (off-hook, mute, ring light, ringer, hold).

### Layer 2: Odoo model `hamarpea.voip.headset.profile`
Menu: **Settings › Technical › Phone › Headset Profiles**. Create the "Phone" menu under Technical if the voip module doesn't provide one.

Fields (all human-readable; hex is never typed by the user):
| field | type | notes |
|---|---|---|
| `name` | Char | "Yealink WH66" |
| `active`, `sequence` | | |
| `vendor_id`, `product_id` | Integer, readonly | filled by **Detect** (below); shown e.g. as "Yealink · 27027 / 45099", never edited |
| `product_name` | Char, readonly | from the device |
| `answer_control` | Selection | *Hook switch* / *Line busy key* / *Button 7* / *Flash* … (labels, not codes) |
| `reject_control` | Selection | *None* / *Button 7* / *Line busy key* / … |
| `mute_control` | Selection | default *Phone mute* |
| `hold_control` | Selection | default *Flash*; *None* allowed |
| `ring_with_sound` | Boolean | ring light + ringer (on) vs light only |
| `has_keypad` | Boolean | |
| `keypad_zero_value` | Integer, advanced | default 1 (WH66). Normally set by Learn |
| `dial_from_keypad` | Boolean | collect digits while idle, call on off-hook |
| `teams_button_action` | Selection | *None* / *Open caller's record* / *Open dialer* / *Call back last missed call* |
| `learned_map` | Json, technical, hidden | usage→role map written by Learn mode |
| `notes` | Text | |

Seed data: a **"Generic USB telephony headset"** fallback profile (answer = hook, reject = none, mute = phone mute, hold = flash) and a **"Yealink WH66"** profile matching this spec.
Device matching: exact vendor+product → profile, else the fallback.

### Detect & Learn (the no-hex UX)
Buttons on the profile form that open a small browser-side dialog (OWL component):
- **Detect connected headset**: calls `requestDevice`, fills vendor/product IDs and name, and stores a readable summary of the controls found (e.g. "Hook switch, Phone mute, Flash, Keypad, Ringer, Hold light").
- **Learn buttons**: a guided wizard. *"Click Ring, then press the button you'd use to ANSWER"* → it records which usage(s) changed and fills `answer_control`. The same for reject, mute, hold, the keypad (*"press 0"* → `keypad_zero_value`) and the Teams button. It confirms each step in plain language, and the result can be saved or discarded.
  When answering raises two usages (like the WH66's 0x97 + hook), store both and treat whichever comes first as answer.
- **Test call**: runs the simulator from `wh66-hid-console.html` inside Odoo with the profile applied, so the setup can be checked without a real call.

Selection labels map internally to HID usages (e.g. *Line busy key* = 0x0B/0x97), but only the labels are ever shown.

## Acceptance tests (on the Windows PC with the headset)
1. Incoming → rings → answer on headset → audio → hang up on headset → Odoo call ends
2. Incoming → reject (red on base) → Odoo declines
3. In a call: mute twice (prompts, and Odoo's mute state follows), hold twice (Odoo hold follows)
4. Mute and hold clicked in the Odoo UI → headset LED/prompt follows
5. Click-to-call from Odoo → headset off-hook → hang up on headset
6. Dial a number on the base keypad → Odoo places the call
7. DTMF during a call (e.g. an IVR menu)
8. Unplug and replug the base → still works without a page reload
9. Teams button → configured action
10. Remote party hangs up → headset returns to idle
11. Delete the WH66 profile, run Detect + Learn from scratch → it reproduces the WH66 mapping and tests 1–9 pass
12. Plug in the WH62 / WH64 → falls back to the generic profile; Learn creates a working profile for each
