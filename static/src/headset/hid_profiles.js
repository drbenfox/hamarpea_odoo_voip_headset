/**
 * Headset profiles. A profile turns raw HID input reports into role updates
 * ({hook, answer, reject, mute, hold, key}) and a call state into output reports.
 */

export const TELEPHONY_PAGE = 0x0b;

const U = (page, usage) => ((page << 16) | usage) >>> 0;

export function hasTelephony(device) {
    return device.collections.some((c) => c.usagePage === TELEPHONY_PAGE);
}

export function keyChar(k) {
    if (k >= 1 && k <= 10) {
        return String(k - 1);
    }
    return k === 11 ? "*" : k === 12 ? "#" : "";
}

// ---------- Yealink WH66 (hard-coded, verified on hardware) ----------

const WH66 = {
    name: "Yealink WH66",
    matches: (d) => d.vendorId === 0x6993 && d.productId === 0xb02b,
    build() {
        return {
            name: this.name,
            decodeInput(reportId, bytes) {
                if (reportId === 155) {
                    return [{ teams: bytes[0] & 1 }];
                }
                if (reportId !== 2) {
                    return [];
                }
                // The base packs several report 2s into one event: [d0 d1] [02 d0 d1] ...
                const chunks = [[bytes[0], bytes[1] ?? 0]];
                for (let i = 2; i + 3 <= bytes.length && bytes[i] === 2; i += 3) {
                    chunks.push([bytes[i + 1], bytes[i + 2]]);
                }
                return chunks.map(([a, b]) => {
                    const v = a | (b << 8);
                    return {
                        hook: v & 1,
                        answer: (v >> 1) & 1,
                        mute: (v >> 2) & 1,
                        hold: (v >> 3) & 1,
                        reject: (v >> 6) & 1,
                        key: (v >> 7) & 0xf,
                    };
                });
            },
            encodeOutput({ phase, muted, held }) {
                let b = 0x00;
                if (phase === "ringing") {
                    b = 0x24;
                } else if (phase === "active") {
                    b = 0x01 | (muted ? 0x02 : 0) | (held ? 0x08 : 0);
                }
                return [{ reportId: 2, data: new Uint8Array([b, 0x00]) }];
            },
        };
    },
};

// ---------- Generic fallback (descriptor-driven, best effort) ----------

const IN_ROLES = {
    [U(0x0b, 0x20)]: "hook",
    [U(0x0b, 0x2f)]: "mute",
    [U(0x0b, 0x21)]: "hold",
};
const OUT_USAGES = {
    offHook: U(0x08, 0x17),
    muteLed: U(0x08, 0x09),
    ringLed: U(0x08, 0x18),
    holdLed: U(0x08, 0x20),
    ringer: U(0x0b, 0x9e),
};

function walkReports(collections, kind) {
    // Returns { reportId: { bits, map: {usage: bitOffset} } } for 1-bit variable items.
    const reports = {};
    const visit = (col) => {
        for (const rep of col[kind] || []) {
            const entry = (reports[rep.reportId] ||= { bits: 0, map: {} });
            for (const item of rep.items) {
                const count = item.reportCount;
                const size = item.reportSize;
                let usages = [];
                if (item.isRange) {
                    for (let u = item.usageMinimum; u <= item.usageMaximum; u++) {
                        usages.push(u);
                    }
                } else {
                    usages = item.usages || [];
                }
                if (!item.isArray && size === 1) {
                    for (let i = 0; i < count; i++) {
                        let u = usages[Math.min(i, usages.length - 1)];
                        if (u === undefined) {
                            continue;
                        }
                        if (!(u >>> 16)) {
                            u = U(col.usagePage, u);
                        }
                        entry.map[u >>> 0] ??= entry.bits + i;
                    }
                }
                entry.bits += size * count;
            }
        }
        (col.children || []).forEach(visit);
    };
    collections.forEach(visit);
    return reports;
}

const readBit = (bytes, bit) => ((bytes[bit >> 3] ?? 0) >> (bit & 7)) & 1;

const GENERIC = {
    name: "Generic USB telephony headset",
    matches: () => true,
    build(device) {
        const inputs = walkReports(device.collections, "inputReports");
        const outputs = walkReports(device.collections, "outputReports");
        return {
            name: this.name,
            decodeInput(reportId, bytes) {
                const rep = inputs[reportId];
                if (!rep) {
                    return [];
                }
                const update = {};
                for (const [usage, role] of Object.entries(IN_ROLES)) {
                    if (usage in rep.map) {
                        update[role] = readBit(bytes, rep.map[usage]);
                    }
                }
                return Object.keys(update).length ? [update] : [];
            },
            encodeOutput({ phase, muted, held }) {
                const want = {
                    offHook: phase === "active",
                    muteLed: phase === "active" && muted,
                    ringLed: phase === "ringing",
                    ringer: phase === "ringing",
                    holdLed: phase === "active" && held,
                };
                const out = [];
                for (const [reportId, rep] of Object.entries(outputs)) {
                    const data = new Uint8Array(Math.ceil(rep.bits / 8));
                    let touched = false;
                    for (const [key, usage] of Object.entries(OUT_USAGES)) {
                        if (usage in rep.map) {
                            touched = true;
                            if (want[key]) {
                                data[rep.map[usage] >> 3] |= 1 << (rep.map[usage] & 7);
                            }
                        }
                    }
                    if (touched) {
                        out.push({ reportId: Number(reportId), data });
                    }
                }
                return out;
            },
        };
    },
};

export function profileFor(device) {
    const def = [WH66, GENERIC].find((p) => p.matches(device));
    return def.build(device);
}
