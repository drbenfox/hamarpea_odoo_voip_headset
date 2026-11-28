import { useState } from "@odoo/owl";

import { Softphone } from "@voip/softphone/softphone";

import { patch } from "@web/core/utils/patch";
import { useService } from "@web/core/utils/hooks";

patch(Softphone.prototype, {
    setup() {
        super.setup();
        this.headset = useService("hamarpea.voip_headset");
        this.headsetStatus = useState(this.headset.status);
    },

    get headsetTitle() {
        return this.headsetStatus.connected
            ? `Headset connected: ${this.headsetStatus.name} (click to reconnect)`
            : "Headset not connected (click to connect)";
    },

    onClickHeadset(ev) {
        ev.stopPropagation();
        this.headset.reconnect?.();
    },
});
