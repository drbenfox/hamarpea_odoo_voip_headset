import { useState } from "@odoo/owl";

import { Softphone } from "@voip/softphone/softphone";

import { patch } from "@web/core/utils/patch";
import { useService } from "@web/core/utils/hooks";

const CHROME_MIC_SETTINGS = "chrome://settings/content/microphone";

patch(Softphone.prototype, {
    setup() {
        super.setup();
        this.headset = useService("hamarpea.voip_headset");
        this.headsetNotification = useService("notification");
        this.headsetStatus = useState(this.headset.status);
    },

    get headsetTitle() {
        const state = this.headsetStatus.connected
            ? `Headset connected: ${this.headsetStatus.name}. Click to reconnect.`
            : "Headset not connected. Click to connect.";
        return (
            `${state}\n\nSetup (once per PC):\n` +
            "1. Windows Control Panel > Sound: set the headset as the default Playback and Recording device.\n" +
            "2. Chrome (chrome://settings/content/microphone): select the headset microphone."
        );
    },

    onClickHeadsetHelp(ev) {
        ev.stopPropagation();
        navigator.clipboard?.writeText(CHROME_MIC_SETTINGS).catch(() => {});
        this.headsetNotification.add(
            `Copied ${CHROME_MIC_SETTINGS}. Paste it into a new Chrome tab and select the headset microphone. Also set the headset as the default Playback and Recording device in Windows Control Panel > Sound.`,
            { title: "Headset setup", type: "info", sticky: true }
        );
    },

    onClickHeadset(ev) {
        ev.stopPropagation();
        this.headset.reconnect?.();
    },
});
