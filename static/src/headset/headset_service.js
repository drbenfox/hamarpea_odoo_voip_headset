import { reactive } from "@odoo/owl";

import { CallService } from "@voip/core/call_service";
import { UserAgent } from "@voip/core/user_agent_service";

import { patch } from "@web/core/utils/patch";
import { registry } from "@web/core/registry";

import { HeadsetController } from "./headset_controller";

async function logAudioDevices(userAgent, stream) {
    try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        const input = stream?.getAudioTracks()[0]?.label || "unknown";
        const sinkId = userAgent.remoteAudio?.sinkId || "default";
        const output = devices.find((d) => d.kind === "audiooutput" && d.deviceId === sinkId)?.label || sinkId;
        console.info(`[headset] audio in: ${input} | out: ${output}`);
    } catch (e) {
        console.warn("[headset] audio device lookup failed:", e.message);
    }
}

// Mark sessions answered from anywhere (UI or headset): call.state stays "calling"
// until the microphone is granted, and must not read as "still ringing".
patch(UserAgent.prototype, {
    _onGetUserMediaSuccess(stream) {
        logAudioDevices(this, stream);
        return super._onGetUserMediaSuccess(...arguments);
    },

    async _onIncomingInvitation(inviteSession) {
        console.info(`[headset] incoming invite (session already present: ${Boolean(this.session)})`);
        return super._onIncomingInvitation(...arguments);
    },

    async acceptIncomingCall() {
        if (this.session) {
            this.session.headsetAnswered = true;
        }
        return super.acceptIncomingCall(...arguments);
    },
});

let pokeHeadset = null;

// UserAgent runs its SIP callbacks on the raw (non-reactive) object, so writes to
// `session` there never notify observers. Re-sync explicitly after state-changing methods.
function pokeAfter(proto, names) {
    for (const name of names) {
        const original = proto[name];
        if (typeof original !== "function") {
            continue;
        }
        proto[name] = function (...args) {
            const result = original.apply(this, args);
            pokeHeadset?.();
            Promise.resolve(result).finally(() => pokeHeadset?.());
            return result;
        };
    }
}

const PROFILE_FIELDS = [
    "name",
    "vendor_id",
    "product_id",
    "answer_control",
    "reject_control",
    "mute_control",
    "hold_control",
    "ring_with_sound",
    "teams_button_action",
];

async function loadProfiles(orm) {
    try {
        return await orm.searchRead("hamarpea.voip.headset.profile", [], PROFILE_FIELDS, {
            order: "sequence, id",
        });
    } catch (e) {
        console.warn("[headset] could not load profiles, using built-in defaults:", e.message);
        return [];
    }
}

let lastCall = null;

function deriveCallState(userAgent) {
    const session = userAgent.session;
    if (!session?.call) {
        return { phase: "idle" };
    }
    const { call } = session;
    // The call record is finalised a moment before the session is cleared.
    if (["aborted", "missed", "rejected", "terminated"].includes(call.state)) {
        return { phase: "idle" };
    }
    if (call.direction === "incoming" && call.state === "calling" && !session.headsetAnswered) {
        return { phase: "ringing" };
    }
    return {
        phase: "active",
        muted: Boolean(session.isMute),
        held: Boolean(session.isOnHold),
        ongoing: call.state === "ongoing",
    };
}

pokeAfter(UserAgent.prototype, [
    "_onIncomingInvitation",
    "_onIncomingInvitationCanceled",
    "_onBye",
    "_onReferAccepted",
    "_onOutgoingInvitationAccepted",
    "_onOutgoingInvitationRejected",
    "_onGetUserMediaSuccess",
    "_onGetUserMediaFailure",
    "acceptIncomingCall",
    "rejectIncomingCall",
    "hangup",
    "makeCall",
    "setHold",
]);
pokeAfter(CallService.prototype, ["start", "end", "miss", "reject", "abort"]);

export const headsetService = {
    dependencies: ["voip.user_agent", "orm", "action"],
    start(env, { "voip.user_agent": userAgent, orm, action }) {
        const status = reactive({ supported: "hid" in navigator, connected: false, name: "" });
        if (!status.supported) {
            return { status };
        }
        const observed = reactive(userAgent, () => onCallChange());
        const adapter = {
            getCallState() {
                const call = observed.session?.call;
                if (call) {
                    lastCall = { partner: call.partner, phoneNumber: call.phoneNumber };
                }
                return deriveCallState(observed);
            },
            teams(kind) {
                try {
                    if (kind === "open_dialer") {
                        userAgent.softphone.show();
                        userAgent.softphone.openNumpad();
                    } else if (kind === "open_record") {
                        const { partner, phoneNumber } = lastCall || {};
                        if (!partner?.id && !phoneNumber) {
                            console.info("[headset] Teams: no current or last caller");
                            return;
                        }
                        action.doAction({
                            type: "ir.actions.act_window",
                            res_model: "res.partner",
                            res_id: partner?.id || false,
                            views: [[false, "form"]],
                            target: "new",
                            context: partner?.id ? {} : { default_phone: phoneNumber },
                        });
                    } else if (kind === "callback_missed") {
                        const missed = Object.values(userAgent.voip.calls || {})
                            .filter((c) => c.direction === "incoming" && c.state === "missed")
                            .sort((a, b) => b.id - a.id)[0];
                        if (!missed) {
                            console.info("[headset] Teams: no missed call to call back");
                            return;
                        }
                        userAgent.makeCall({
                            phone_number: missed.phoneNumber,
                            partner: missed.partner,
                        });
                    }
                } catch (e) {
                    console.warn("[headset] Teams action failed:", e);
                }
            },
            answer: () => userAgent.acceptIncomingCall(),
            reject: () => userAgent.rejectIncomingCall(),
            hangup: () => userAgent.hangup(),
            toggleMute() {
                if (userAgent.session) {
                    userAgent.session.isMute = !userAgent.session.isMute;
                    userAgent.updateTracks();
                }
            },
            toggleHold() {
                if (userAgent.session) {
                    userAgent.setHold(!userAgent.session.isOnHold);
                }
            },
        };
        const controller = new HeadsetController(adapter, (s) => Object.assign(status, s));
        let scheduled = false;
        let lastLogged = "";
        function onCallChange() {
            // Reading through `observed` re-subscribes; sending is coalesced per tick.
            const state = adapter.getCallState();
            const call = observed.session?.call;
            const snapshot = `phase=${state.phase} session=${Boolean(observed.session)} dir=${call?.direction} state=${call?.state}`;
            if (snapshot !== lastLogged) {
                lastLogged = snapshot;
                console.info(`[headset] call state: ${snapshot}`);
            }
            if (!scheduled) {
                scheduled = true;
                queueMicrotask(() => {
                    scheduled = false;
                    controller.sync();
                });
            }
        }
        pokeHeadset = onCallChange;
        onCallChange();
        loadProfiles(orm)
            .then((records) => {
                controller.profileRecords = records;
                return controller.start();
            })
            .catch((e) => console.warn("[headset] start failed:", e));
        return { status, reconnect: () => controller.reconnect() };
    },
};

registry.category("services").add("hamarpea.voip_headset", headsetService);
