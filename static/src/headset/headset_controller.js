import { hasTelephony, profileFor, TELEPHONY_PAGE } from "./hid_profiles";

const ANSWER_GUARD_MS = 800;
const RETRY_OPEN_MS = 30000;

const hex = (u8) => [...u8].map((b) => b.toString(16).padStart(2, "0")).join(" ");
const rising = (cur, prev, role) => cur[role] && !prev[role];

/**
 * Bridges a WebHID telephony headset and a call adapter:
 *   adapter.getCallState() -> {phase: idle|ringing|active, muted, held, ongoing}
 *   adapter.answer/reject/hangup/toggleMute/toggleHold()
 * Odoo is the source of truth: output reports are always derived from getCallState().
 */
export class HeadsetController {
    constructor(adapter, onStatusChange = () => {}) {
        this.adapter = adapter;
        this.onStatusChange = onStatusChange;
        this.device = null;
        this.profile = null;
        this.handler = null;
        this.raw = {};
        this.teamsPrev = 0;
        this.profileRecords = [];
        this.lastSent = null;
        this.sendChain = Promise.resolve();
        this.answerGuardUntil = 0;
        this.retryTimer = null;
    }

    get supported() {
        return "hid" in navigator;
    }

    async start() {
        if (!this.supported) {
            return;
        }
        navigator.hid.addEventListener("connect", () => this.adoptAll());
        navigator.hid.addEventListener("disconnect", (e) => {
            if (e.device === this.device || e.device.productId === this.device?.productId) {
                this.release();
            }
        });
        await this.adoptAll();
    }

    async requestAccess() {
        if (!this.supported) {
            return;
        }
        try {
            await navigator.hid.requestDevice({ filters: [{ usagePage: TELEPHONY_PAGE }] });
        } catch (e) {
            console.warn("[headset] requestDevice:", e.message);
        }
        await this.adoptAll();
    }

    async reconnect() {
        if (!this.supported) {
            return;
        }
        const old = this.device;
        if (old) {
            this.release(false);
            this.onStatusChange({ connected: false, name: "" });
            try {
                await old.close();
            } catch (e) {
                console.warn("[headset] close:", e.message);
            }
        }
        await this.adoptAll();
        if (!this.device) {
            await this.requestAccess();
        }
    }

    async adoptAll() {
        try {
            for (const d of await navigator.hid.getDevices()) {
                await this.adopt(d);
            }
        } catch (e) {
            console.warn("[headset] getDevices:", e.message);
        }
    }

    adopt(device) {
        // Serialised, never dropped: the WH66's two HID interfaces connect back to back.
        this.adoptQueue = (this.adoptQueue || Promise.resolve()).catch(() => {}).then(() => this._adopt(device));
        return this.adoptQueue;
    }

    async _adopt(device) {
        if (this.device?.opened || !hasTelephony(device)) {
            return;
        }
        try {
            if (!device.opened) {
                await device.open();
            }
        } catch (e) {
            // Typically: already open in another tab. Retry later.
            console.warn(`[headset] open failed for "${device.productName}":`, e.message);
            this.scheduleRetry();
            return;
        }
        this.release(false);
        this.device = device;
        this.profile = profileFor(device, this.profileRecords);
        this.raw = {};
        this.teamsPrev = 0;
        this.lastSent = null;
        // Re-attach on every (re)open.
        this.handler = (e) => this.onInput(e);
        device.addEventListener("inputreport", this.handler);
        const st = this.profile.settings;
        console.info(`[headset] connected: ${device.productName} (${this.profile.name})`);
        console.info(
            `[headset] profile ${this.profile.fromRecord ? "from Odoo" : "built-in default"}: answer=${st.answer_control} reject=${st.reject_control} mute=${st.mute_control} hold=${st.hold_control} ring_sound=${st.ring_with_sound} teams=${st.teams_button_action}`
        );
        this.onStatusChange({ connected: true, name: device.productName });
        this.sync();
    }

    release(notify = true) {
        if (this.device) {
            console.info(`[headset] disconnected: ${this.device.productName}`);
        }
        if (this.device && this.handler) {
            this.device.removeEventListener("inputreport", this.handler);
        }
        this.device = null;
        this.handler = null;
        this.profile = null;
        this.lastSent = null;
        if (notify) {
            this.onStatusChange({ connected: false, name: "" });
            this.scheduleRetry();
        }
    }

    scheduleRetry() {
        if (this.retryTimer) {
            return;
        }
        console.info(`[headset] will retry connecting in ${RETRY_OPEN_MS / 1000}s`);
        this.retryTimer = setTimeout(async () => {
            this.retryTimer = null;
            if (!this.device) {
                await this.adoptAll();
            }
        }, RETRY_OPEN_MS);
    }

    // ---------- input ----------

    onInput(e) {
        try {
            const bytes = new Uint8Array(e.data.buffer, e.data.byteOffset, e.data.byteLength);
            if (e.reportId !== 1) {
                console.info(`[headset] in r${e.reportId} [${hex(bytes)}]`);
            }
            for (const update of this.profile.decodeInput(e.reportId, bytes)) {
                if ("teams" in update) {
                    this.onTeams(update.teams);
                    continue;
                }
                const prevRaw = this.raw;
                this.raw = { ...prevRaw, ...update };
                this.handleRoles(this.logical(this.raw), this.logical(prevRaw));
            }
        } catch (err) {
            console.warn("[headset] input error:", err);
        }
    }

    logical(raw) {
        const c = this.profile.controls;
        const pick = (role) => (role ? raw[role] || 0 : 0);
        return {
            hook: raw.hook || 0,
            answer: pick(c.answer),
            reject: pick(c.reject),
            mute: pick(c.mute),
            hold: pick(c.hold),
        };
    }

    onTeams(value) {
        const pressed = value && !this.teamsPrev;
        this.teamsPrev = value;
        const action = this.profile.settings.teams_button_action;
        if (!pressed) {
            return;
        }
        if (action === "none") {
            console.info("[headset] ignored: Teams button (no action configured)");
            return;
        }
        console.info(`[headset] action: Teams button -> ${action}`);
        this.adapter.teams?.(action);
    }

    handleRoles(cur, prev) {
        const state = this.adapter.getCallState();
        const act = (name, fn) => {
            console.info(`[headset] action: ${name} (phase=${state.phase})`);
            return fn();
        };
        const skip = (why) => console.info(`[headset] ignored: ${why} (phase=${state.phase})`);
        const pressed = (role) => rising(cur, prev, role);
        // Answer: whichever of "answer key" / "hook 0->1" comes first wins.
        if (state.phase === "ringing") {
            if (pressed("answer") || pressed("hook")) {
                this.answerGuardUntil = Date.now() + ANSWER_GUARD_MS;
                return act("answer", () => this.adapter.answer());
            }
            if (pressed("reject")) {
                return act("reject", () => this.adapter.reject());
            }
            if (pressed("mute") || pressed("hold")) {
                skip("mute/hold while ringing");
            }
            return;
        }
        if (state.phase !== "active") {
            if (pressed("hook")) {
                skip("off-hook with no Odoo call (local call on the base)");
            } else if (pressed("mute") || pressed("hold")) {
                skip("mute/hold with no call");
            }
            return;
        }
        if (prev.hook && !cur.hook) {
            return act("hang up", () => this.adapter.hangup());
        }
        if (pressed("hook")) {
            return skip("hook echo, call already active");
        }
        if (pressed("mute") || pressed("hold")) {
            if (Date.now() < this.answerGuardUntil) {
                return skip("mute/hold right after answer");
            }
            if (!state.ongoing) {
                return skip("mute/hold before the call is connected");
            }
            if (pressed("mute")) {
                act("toggle mute", () => this.adapter.toggleMute());
            }
            if (pressed("hold")) {
                act("toggle hold", () => this.adapter.toggleHold());
            }
        }
    }

    // ---------- output ----------

    sync() {
        if (!this.device?.opened) {
            return;
        }
        const state = this.adapter.getCallState();
        const reports = this.profile.encodeOutput(state);
        const key = JSON.stringify(reports.map((r) => [r.reportId, [...r.data]]));
        if (key === this.lastSent) {
            return;
        }
        this.lastSent = key;
        const device = this.device;
        this.sendChain = this.sendChain.then(async () => {
            for (const { reportId, data } of reports) {
                try {
                    await device.sendReport(reportId, data);
                    console.info(`[headset] out r${reportId} [${hex(data)}] phase=${state.phase}`);
                } catch (e) {
                    this.lastSent = null;
                    console.warn("[headset] send failed:", e.message);
                }
            }
        });
    }
}
