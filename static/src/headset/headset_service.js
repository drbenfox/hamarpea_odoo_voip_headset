import { reactive } from "@odoo/owl";

import { UserAgent } from "@voip/core/user_agent_service";

import { patch } from "@web/core/utils/patch";
import { registry } from "@web/core/registry";

import { HeadsetController } from "./headset_controller";

// Mark sessions answered from anywhere (UI or headset): call.state stays "calling"
// until the microphone is granted, and must not read as "still ringing".
patch(UserAgent.prototype, {
    async acceptIncomingCall() {
        if (this.session) {
            this.session.headsetAnswered = true;
        }
        return super.acceptIncomingCall(...arguments);
    },
});

function deriveCallState(userAgent) {
    const session = userAgent.session;
    if (!session?.call) {
        return { phase: "idle" };
    }
    const { call } = session;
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

export const headsetService = {
    dependencies: ["voip.user_agent"],
    start(env, { "voip.user_agent": userAgent }) {
        const status = reactive({ supported: "hid" in navigator, connected: false, name: "" });
        if (!status.supported) {
            return { status };
        }
        const observed = reactive(userAgent, () => onCallChange());
        const adapter = {
            getCallState: () => deriveCallState(observed),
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
        function onCallChange() {
            // Reading through `observed` re-subscribes; sending is coalesced per tick.
            adapter.getCallState();
            if (!scheduled) {
                scheduled = true;
                queueMicrotask(() => {
                    scheduled = false;
                    controller.sync();
                });
            }
        }
        onCallChange();
        controller.start().catch((e) => console.warn("[headset] start failed:", e));
        return { status, reconnect: () => controller.reconnect() };
    },
};

registry.category("services").add("hamarpea.voip_headset", headsetService);
