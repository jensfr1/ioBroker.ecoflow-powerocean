/**
 * Protobuf-Decoder fuer EcoFlow-PowerOcean-MQTT-Nachrichten
 * (Topic /app/device/property/{SN}).
 *
 * Envelope: HeaderMessage { repeated Header header = 1 }
 * Header:   1=pdata, 6=enc_type (1 = XOR mit seq&0xFF), 8=cmd_func, 9=cmd_id, 14=seq
 * cmdFunc 96: cmdId 1 = EMS-Heartbeat (Phasen/MPPT), 7 = Batterie-Packs,
 *             33 = Energiefluss (Last/Netz/PV/Batterie/SoC)
 *
 * Feldnummern nach Reverse-Engineering aus foxthefox/ioBroker.ecoflow-mqtt und
 * Feberdin/ecoflow-powerocean-ha (beide MIT).
 */

type WireValue = number | bigint | Uint8Array;
type Fields = Map<number, WireValue[]>;

function readVarint(data: Uint8Array, pos: number): [number, number] {
    let result = 0;
    let shift = 0;
    while (pos < data.length) {
        const byte = data[pos];
        pos += 1;
        result += (byte & 0x7f) * 2 ** shift;
        if ((byte & 0x80) === 0) {
            break;
        }
        shift += 7;
    }
    return [result, pos];
}

function decodeFields(data: Uint8Array): Fields {
    const fields: Fields = new Map();
    let pos = 0;
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);

    while (pos < data.length) {
        let tag: number;
        [tag, pos] = readVarint(data, pos);
        const fieldNum = tag >>> 3;
        const wireType = tag & 0x07;
        let value: WireValue;

        if (wireType === 0) {
            [value, pos] = readVarint(data, pos);
        } else if (wireType === 1) {
            if (pos + 8 > data.length) {
                break;
            }
            value = view.getFloat64(pos, true);
            pos += 8;
        } else if (wireType === 2) {
            let length: number;
            [length, pos] = readVarint(data, pos);
            if (pos + length > data.length) {
                break;
            }
            value = data.subarray(pos, pos + length);
            pos += length;
        } else if (wireType === 5) {
            if (pos + 4 > data.length) {
                break;
            }
            value = view.getFloat32(pos, true);
            pos += 4;
        } else {
            break;
        }
        const list = fields.get(fieldNum);
        if (list) {
            list.push(value);
        } else {
            fields.set(fieldNum, [value]);
        }
    }
    return fields;
}

const num = (f: Fields, n: number, fallback = 0): number => {
    const v = f.get(n)?.[0];
    return typeof v === 'number' ? v : typeof v === 'bigint' ? Number(v) : fallback;
};

/**
 * Groesster Wert aus mehreren gleichartigen Feldern - fuer Sensorgruppen, bei
 * denen nur der waermste Punkt interessiert. Nicht vorhandene Felder werden
 * uebergangen statt als 0 zu zaehlen, sonst zoege ein fehlendes Feld das
 * Maximum nach unten.
 */
const maxOf = (f: Fields, nrs: number[]): number => {
    const werte = nrs.filter(n => f.has(n)).map(n => num(f, n));
    return werte.length ? Math.max(...werte) : 0;
};

const bytes = (f: Fields, n: number): Uint8Array => {
    const v = f.get(n)?.[0];
    return v instanceof Uint8Array ? v : new Uint8Array(0);
};

const xorDecrypt = (pdata: Uint8Array, seq: number): Uint8Array => {
    const key = seq & 0xff;
    return key === 0 ? pdata : pdata.map(b => b ^ key);
};

export interface DecodedPhase {
    vol: number;
    amp: number;
    actPwr: number;
    reactPwr: number;
    apparentPwr: number;
}

export interface DecodedPvString {
    vol: number;
    amp: number;
    pwr: number;
}

export interface DecodedEmsHeartbeat {
    pcsAPhase: DecodedPhase;
    pcsBPhase: DecodedPhase;
    pcsCPhase: DecodedPhase;
    frequencyHz: number;
    pvStrings: DecodedPvString[];
    emsBpPower: number;
    bpRemainWh: number;
    bpAliveNum: number;
}

export interface DecodedBatteryPack {
    packIndex: number;
    sn: string;
    soc: number;
    realSoc: number;
    soh: number;
    pwr: number;
    vol: number;
    amp: number;
    remainWh: number;
    cycles: number;
    tempEnv: number;
    tempMos: number;
    charging: boolean;
}

export interface DecodedEnergyStream {
    sysLoadPwr: number;
    sysGridPwr: number;
    mpptPwr: number;
    bpPwr: number;
    bpSoc: number;
}

/** Telemetrie der neuen PowerOcean-Generation (cmdFunc 254, cmdId 39). */
export interface DecodedPo2Telemetry {
    pvPowerW: number | null;
    gridPowerW: number | null;
    /** Hauslast, wie das Geraet sie selbst meldet (Feld 7.1/87.1). */
    housePowerW: number | null;
    /** Batterieleistung, positiv = Laden: Feld 7.4/87.4, sonst -65.20. */
    batteryPowerW: number | null;
    socPercent: number | null;
    remainingWh: number | null;
    /** Gesamtleistung des PCS-Blocks (Feld 4.1). */
    pcsTotalW: number | null;
    /** Delta-kodierte Phasenwerte, Index 1-3. */
    phases: Map<number, Partial<DecodedPhase>>;
    /** PV-String-Leistungen, Index -> Watt. */
    pvStrings: Map<number, number>;
    /** Netzspannung je Phase (Block 4.4), Index 1-3 -> Volt. */
    gridPhaseVoltages: Map<number, number>;
    /** Netzfrequenz aus dem Phase-A-Eintrag von 4.4 (0 bei Netzausfall). */
    gridFrequencyHz: number | null;
    /*
     * Statusfelder - kommen nur im vollen Snapshot (Antwort auf latestQuotas),
     * nie in den Teil-Updates. null heisst deshalb "nicht in diesem Rahmen",
     * nie "aus" oder 0. Zuordnung nach ecoflow-energy-ha (shuette42, MIT),
     * am 13.12.2026 an der eigenen Anlage gegengeprueft.
     */
    /** Arbeitsmodus 3.2: self_use | ai_schedule. */
    workMode: string | null;
    /** Systemzustand 3.3: running, idle, stop, maintain, init, startup_* ... */
    systemState: string | null;
    /** Steuermodus 3.10: was den Arbeitsmodus gerade uebersteuert, none = nichts. */
    controlMode: string | null;
    /** Backup-Reserve in % (Feld 10). */
    backupReservePercent: number | null;
    /** Obergrenze des Ladestands in % (Feld 92), deckelt die Reserve. */
    socCeilingPercent: number | null;
    /** Sturmwaechter an (Feld 21.1). */
    stormGuard: boolean | null;
    /** Energiesparmodus 67.1: deep | standard | off. */
    powerSavingMode: string | null;
    /** Einschaltschwelle des Energiesparmodus in W (67.2). */
    powerSavingEntryW: number | null;
    /** Ausschaltschwelle des Energiesparmodus in W (67.3). */
    powerSavingExitW: number | null;
}

/** 3.2 - eigene Nummerierung des Ocean 2 (die PowerOcean sendet 0/12). */
export const PO2_WORK_MODES: Record<number, string> = { 1: 'self_use', 2: 'ai_schedule' };

/** 3.3 - dieselben Werte wie ems_work_state der PowerOcean. */
export const PO2_SYSTEM_STATES: Record<number, string> = {
    0: 'none',
    1: 'init',
    2: 'idle',
    3: 'startup_ext_bp',
    4: 'startup_inner_bp',
    5: 'startup_pv',
    6: 'startup_grid',
    7: 'running',
    8: 'stop',
    9: 'maintain',
};

/** 3.10 - 0 ist ein echter Wert: keine Uebersteuerung aktiv. */
export const PO2_CONTROL_MODES: Record<number, string> = {
    0: 'none',
    1: 'soc_calibration',
    2: 'storm_guard',
    3: 'eco',
    4: 'task',
    5: 'schedule',
    6: 'ac_backup',
    7: 'grid_operator',
    8: 'remote',
    9: 'standby',
    10: 'frequency_response',
    11: 'third_party',
};

/** 67.1 - 0 ist ein echter Modus. */
export const PO2_POWER_SAVING_MODES: Record<number, string> = { 0: 'deep', 2: 'standard', 3: 'off' };

/** Deutsche Anzeigenamen fuer die Zustandsschluessel oben. */
export const PO2_LABELS_DE: Record<string, string> = {
    self_use: 'Eigenverbrauch',
    ai_schedule: 'KI-Zeitplan',
    none: 'keine',
    init: 'Initialisierung',
    idle: 'Leerlauf',
    startup_ext_bp: 'Anlauf (externe Batterie)',
    startup_inner_bp: 'Anlauf (Batterie)',
    startup_pv: 'Anlauf (PV)',
    startup_grid: 'Anlauf (Netz)',
    running: 'läuft',
    stop: 'gestoppt',
    maintain: 'Wartung',
    soc_calibration: 'SoC-Kalibrierung',
    storm_guard: 'Sturmwächter',
    eco: 'Eco',
    task: 'Aufgabe',
    schedule: 'Zeitplan',
    ac_backup: 'AC-Backup',
    grid_operator: 'Netzbetreiber',
    remote: 'Fernsteuerung',
    standby: 'Standby',
    frequency_response: 'Frequenzregelung',
    third_party: 'Drittanbieter',
    deep: 'Tief',
    standard: 'Standard',
    off: 'aus',
};

/** Unbekannte Werte bleiben sichtbar statt zu verschwinden. */
const zustand = (tabelle: Record<number, string>, wert: number): string => tabelle[wert] ?? `unknown_${wert}`;

/** Batterie-Pack-Report der neuen Generation (cmdFunc 254, cmdId 46). */
export interface DecodedPo2BatteryPack {
    packIndex: number;
    sn: string;
    socPercent: number;
    realSoc: number;
    /** Verbleibende Energie in Wh (Feld 54) - nicht die Kapazitaet. */
    remainingWh: number;
    /** Mittlere Zelltemperatur in Grad C (Feld 21). */
    tempC: number;
    /** Niedrigste Zelltemperatur in Grad C (Feld 31). */
    tempMinCellC: number;
    /** Hoechste Zelltemperatur in Grad C (Feld 30). */
    tempMaxCellC: number;
    /** Waermster Punkt der Leistungselektronik in Grad C (Felder 23/24/32/33). */
    tempMosC: number;
    /** Hoechste Zellspannung in V (Feld 6). */
    cellVoltageV: number;
    /** Packspannung in V (Feld 9). */
    voltageV: number;
    /** Modulstrom in A: positiv = laden, negativ = entladen (Feld 10). */
    currentA: number;
    /** Modul-Leistung in W: positiv = laden, negativ = entladen. */
    powerW: number;
    /** Alterungszustand in %. */
    sohPercent: number;
    /** Bisherige Vollzyklen. */
    cycles: number;
}

export interface DecodedMessage {
    energyStream?: DecodedEnergyStream;
    emsHeartbeat?: DecodedEmsHeartbeat;
    batteryPacks: DecodedBatteryPack[];
    po2Telemetry?: DecodedPo2Telemetry;
    po2BatteryPacks: DecodedPo2BatteryPack[];
}

function decodePhase(raw: Uint8Array): DecodedPhase {
    const f = decodeFields(raw);
    return {
        vol: num(f, 1),
        amp: num(f, 2),
        actPwr: num(f, 3),
        reactPwr: num(f, 4),
        apparentPwr: num(f, 5),
    };
}

function decodeEmsHeartbeat(pdata: Uint8Array): DecodedEmsHeartbeat {
    const f = decodeFields(pdata);
    const pvStrings: DecodedPvString[] = [];
    for (const entryRaw of f.get(31) ?? []) {
        if (!(entryRaw instanceof Uint8Array)) {
            continue;
        }
        const entry = decodeFields(entryRaw);
        for (const pvRaw of entry.get(1) ?? []) {
            if (!(pvRaw instanceof Uint8Array)) {
                continue;
            }
            const pv = decodeFields(pvRaw);
            pvStrings.push({ vol: num(pv, 1), amp: num(pv, 2), pwr: num(pv, 3) });
        }
    }
    let frequencyHz = 0;
    const loadInfo = bytes(f, 15);
    if (loadInfo.length > 0) {
        frequencyHz = num(decodeFields(loadInfo), 3);
    }
    return {
        pcsAPhase: f.get(12) ? decodePhase(bytes(f, 12)) : { vol: 0, amp: 0, actPwr: 0, reactPwr: 0, apparentPwr: 0 },
        pcsBPhase: f.get(13) ? decodePhase(bytes(f, 13)) : { vol: 0, amp: 0, actPwr: 0, reactPwr: 0, apparentPwr: 0 },
        pcsCPhase: f.get(14) ? decodePhase(bytes(f, 14)) : { vol: 0, amp: 0, actPwr: 0, reactPwr: 0, apparentPwr: 0 },
        frequencyHz,
        pvStrings,
        emsBpPower: num(f, 59),
        bpRemainWh: num(f, 1),
        bpAliveNum: num(f, 58),
    };
}

function decodeBatteryPacks(pdata: Uint8Array): DecodedBatteryPack[] {
    const outer = decodeFields(pdata);
    const packs: DecodedBatteryPack[] = [];
    for (const packRaw of outer.get(1) ?? []) {
        if (!(packRaw instanceof Uint8Array)) {
            continue;
        }
        const f = decodeFields(packRaw);
        const snB64 = Buffer.from(bytes(f, 16)).toString('utf8');
        let sn = snB64;
        try {
            const decoded = Buffer.from(snB64, 'base64').toString('utf8');
            if (/^[\x20-\x7e]+$/.test(decoded) && decoded.length > 4) {
                sn = decoded;
            }
        } catch {
            /* Klartext-SN behalten */
        }
        const pack: DecodedBatteryPack = {
            packIndex: num(f, 15),
            sn,
            soc: num(f, 2),
            realSoc: num(f, 38),
            soh: num(f, 3),
            pwr: num(f, 1),
            vol: num(f, 9),
            amp: num(f, 10),
            remainWh: num(f, 54),
            cycles: num(f, 17),
            tempEnv: num(f, 25),
            tempMos: num(f, 19),
            charging: num(f, 50) === 1,
        };
        if (pack.packIndex > 0) {
            packs.push(pack);
        }
    }
    return packs;
}

/**
 * Wire-Typ je Feldnummer (erstes Vorkommen). decodeFields() macht aus Float und
 * Varint gleichermassen eine Zahl - wo der Typ zaehlt, steht er nur hier.
 */
function wireTypes(data: Uint8Array): Map<number, number> {
    const types = new Map<number, number>();
    let pos = 0;
    while (pos < data.length) {
        let tag: number;
        [tag, pos] = readVarint(data, pos);
        const fieldNum = tag >>> 3;
        const wireType = tag & 0x07;
        if (!types.has(fieldNum)) {
            types.set(fieldNum, wireType);
        }
        if (wireType === 0) {
            [, pos] = readVarint(data, pos);
        } else if (wireType === 1) {
            pos += 8;
        } else if (wireType === 2) {
            let length: number;
            [length, pos] = readVarint(data, pos);
            pos += length;
        } else if (wireType === 5) {
            pos += 4;
        } else {
            break;
        }
    }
    return types;
}

/**
 * Energiefluss der aelteren Generation (96/33) - oder undefined, wenn der Rahmen
 * keiner ist.
 *
 * Das Ocean 2 Plus (RE42) sendet unter derselben Kennung etwas ganz anderes:
 * zwei Seriennummern als Text in Feld 1 und 4, kleine Ganzzahlen in Feld 2 und
 * 5. Als Energiefluss gelesen setzte das etwa alle vier Sekunden Hauslast und
 * Batterie auf 0 W, das Netz auf 0 bis 3 W und den Ladestand auf genau 1 %
 * (ha-ecoflow-ocean2 #4). Ein echter Energiefluss traegt seine Leistungen als
 * Float (Wire-Typ 5); alles andere wird verworfen.
 */
function decodeEnergyStream(pdata: Uint8Array): DecodedEnergyStream | undefined {
    const types = wireTypes(pdata);
    const powers = [1, 2, 3, 4].filter(n => types.has(n));
    if (powers.length === 0 || !powers.every(n => types.get(n) === 5)) {
        return undefined;
    }
    const f = decodeFields(pdata);
    return {
        sysLoadPwr: num(f, 1),
        sysGridPwr: num(f, 2),
        mpptPwr: num(f, 3),
        bpPwr: num(f, 4),
        bpSoc: num(f, 5),
    };
}

function decodePo2Telemetry(pdata: Uint8Array): DecodedPo2Telemetry {
    const f = decodeFields(pdata);
    const result: DecodedPo2Telemetry = {
        pvPowerW: null,
        gridPowerW: null,
        housePowerW: null,
        batteryPowerW: null,
        socPercent: null,
        remainingWh: null,
        pcsTotalW: null,
        phases: new Map(),
        pvStrings: new Map(),
        gridPhaseVoltages: new Map(),
        gridFrequencyHz: null,
        workMode: null,
        systemState: null,
        controlMode: null,
        backupReservePercent: null,
        socCeilingPercent: null,
        stormGuard: null,
        powerSavingMode: null,
        powerSavingEntryW: null,
        powerSavingExitW: null,
    };

    // Statusfelder des vollen Snapshots - nur setzen, was der Rahmen traegt.
    if (f.has(10)) {
        result.backupReservePercent = num(f, 10);
    }
    if (f.has(92)) {
        result.socCeilingPercent = num(f, 92);
    }
    const ems = f.get(3)?.[0];
    if (ems instanceof Uint8Array) {
        const e = decodeFields(ems);
        if (e.has(2)) {
            // 0 ist kein Modus - wie in ecoflow-energy-ha ausgelassen.
            const modus = num(e, 2);
            if (modus !== 0) {
                result.workMode = zustand(PO2_WORK_MODES, modus);
            }
        }
        if (e.has(3)) {
            result.systemState = zustand(PO2_SYSTEM_STATES, num(e, 3));
        }
        if (e.has(10)) {
            result.controlMode = zustand(PO2_CONTROL_MODES, num(e, 10));
        }
    }
    const sturm = f.get(21)?.[0];
    if (sturm instanceof Uint8Array) {
        // Nur 21.1 ist der Schalter aus der App; 21.2/21.3 sind ungeklaert.
        const s = decodeFields(sturm);
        if (s.has(1)) {
            result.stormGuard = num(s, 1) === 1;
        }
    }
    const sparen = f.get(67)?.[0];
    if (sparen instanceof Uint8Array) {
        const s = decodeFields(sparen);
        if (s.has(1)) {
            result.powerSavingMode = zustand(PO2_POWER_SAVING_MODES, num(s, 1));
        }
        if (s.has(2)) {
            result.powerSavingEntryW = num(s, 2);
        }
        if (s.has(3)) {
            result.powerSavingExitW = num(s, 3);
        }
    }

    // Feld 65 = Systemzusammenfassung: 4=PV, 7=Netz (~0 bei Nulleinspeisung, pos=Bezug),
    // 15/18=verbleibende Energie Wh, 17=System-SoC, 20=Batterieleistung (signiert).
    // ACHTUNG: 65.6 ist NICHT der Netzzaehler, sondern der WR-Ausgang (mirror von 65.5)!
    // Werte aus Block 65 bzw. 4 - nur gueltig, wenn der Flussblock schweigt.
    let pvRueckfall: number | null = null;
    let batterieRueckfall: number | null = null;
    let netzRueckfall: number | null = null;

    const summary = f.get(65)?.[0];
    if (summary instanceof Uint8Array) {
        const s = decodeFields(summary);
        // Nur Rueckfallebene - der Flussblock unten gewinnt, siehe dort.
        if (s.has(4)) {
            pvRueckfall = num(s, 4);
        }
        // 65.7 war frueher als Netzleistung eingeordnet - falsch, siehe Feld 4.13.
        if (s.has(17)) {
            result.socPercent = num(s, 17);
        }
        if (s.has(15)) {
            result.remainingWh = num(s, 15);
        }
        /*
         * 65.20 = Batterieleistung, signiert - negativ waehrend der Akku laedt.
         *
         * Frueher als Betrag eingeordnet und nur bei exakt 0 uebernommen. Gemessen
         * am 17.09.2026 ueber 17 aufeinanderfolgende Frames waehrend einer Ladung:
         * -871, -862, -852 W hier gegen +880, +830, +850 W in 7.4/87.4. Die
         * Betraege folgen einander im ueblichen Versatz zwischen den Bloecken, das
         * Vorzeichen ist durchgehend gedreht - dasselbe zeigen 13 Frames aus einer
         * fremden Anlage.
         *
         * Ohne diese Umkehr blieb die Leistung in Nachrichten, die nur Block 65
         * tragen, auf dem letzten Flusswert stehen: ein mit 5 kW ladender Akku
         * meldete weiter, was er beim letzten Flussblock tat. Der Flussblock
         * gewinnt weiterhin, wo beide da sind - er wird weiter unten gelesen und
         * bilanziert mit den drei anderen Werten desselben Augenblicks.
         */
        if (s.has(20)) {
            // 0 - x statt -x: ein ruhender Akku (Rohwert 0) ergaebe sonst -0.
            batterieRueckfall = 0 - num(s, 20);
        }
    }

    /*
     * Feld 7 (bzw. 87) = Energiefluss-Zusammenfassung, so wie die App ihn zeigt:
     * 1=Hauslast, 2=Netz, 3=PV, 4=Batterie (signiert: positiv = Laden).
     *
     * Dieser Block ist in sich bilanziert - PV minus Batterie minus Netz ergibt
     * exakt die Hauslast, und alle vier Werte stammen aus demselben Moment. Das
     * ist der entscheidende Unterschied zu Block 4, dessen Felder einzeln und zu
     * verschiedenen Zeitpunkten aktualisiert werden.
     *
     * Nachgewiesen am 29.07.2026 an zwei Anlagen: Feld 1 meldete 2100 W,
     * waehrend 4.1 + 4.13 nur 2018 W ergab; im Log einer dritten Anlage lagen
     * 490 W gegen 306 W. Die Bilanz stuetzt jeweils Feld 1.
     */
    /*
     * Beide Bloecke koennen gleichzeitig auftreten und dann leicht voneinander
     * abweichen (Block 7 hinkt offenbar einen Messzyklus hinterher, und ihm
     * fehlt haeufiger ein Feld). Deshalb feldweise zusammenfuehren, wobei 87
     * gewinnt: Im Log vom 28.07.2026 meldete Block 7 eine Hauslast von 550 W und
     * Block 87 gleichzeitig 560 W - die App zeigte 560 W.
     */
    // Der Flussblock gewinnt fuer PV, Netz und Batterie; 65.4, 4.13 und -65.20
    // fuellen nur, was er nicht traegt - siehe die Rueckfallebenen am Ende.
    for (const blockNr of [7, 87]) {
        const gen = f.get(blockNr)?.[0];
        if (!(gen instanceof Uint8Array)) {
            continue;
        }
        const g = decodeFields(gen);
        // Nur setzen, wenn das Feld wirklich vorhanden ist — sonst wuerde ein
        // fehlendes Feld den guten Wert mit 0 ueberschreiben.
        if (g.has(1)) {
            result.housePowerW = num(g, 1);
        }
        if (g.has(2)) {
            result.gridPowerW = num(g, 2);
        }
        if (g.has(3)) {
            result.pvPowerW = num(g, 3);
        }
        if (g.has(4)) {
            result.batteryPowerW = num(g, 4);
        }
    }

    // Feld 4 = PCS-Block: 1=Gesamtleistung, 3.1=Phasen (delta-kodiert),
    //                     13=Netzleistung, 14.1=PV-Strings
    const pcs = f.get(4)?.[0];
    if (pcs instanceof Uint8Array) {
        const p = decodeFields(pcs);
        if (p.has(1)) {
            result.pcsTotalW = num(p, 1);
        }
        /*
         * 4.13 ist die Netzleistung (positiv = Bezug, negativ = Einspeisung).
         *
         * Nachgewiesen am 27.07.2026: Beim Laden der Batterie aus dem Netz stand
         * hier 1719 W, waehrend der Wechselrichter (4.1) mit -1530 W zog und das
         * Haus rund 190 W brauchte - die Summe geht auf. Mit dem Ende der Ladung
         * fiel der Wert innerhalb weniger Sekunden auf 0.
         *
         * Frueher stand hier Feld 65.7. Das ist eine Einstellung, keine Messung:
         * An dieser Anlage (Nulleinspeisung) steht es dauerhaft auf 0, weshalb der
         * Fehler lange unbemerkt blieb - an einer Anlage mit 10-kW-Begrenzung
         * meldete es konstant 10000.
         */
        if (p.has(13)) {
            netzRueckfall = num(p, 13);
        }
        const phaseBlock = p.get(3)?.[0];
        if (phaseBlock instanceof Uint8Array) {
            for (const entryRaw of decodeFields(phaseBlock).get(1) ?? []) {
                if (!(entryRaw instanceof Uint8Array)) {
                    continue;
                }
                const e = decodeFields(entryRaw);
                const idx = num(e, 6);
                if (idx < 1 || idx > 3) {
                    continue;
                }
                const phase: Partial<DecodedPhase> = {};
                if (e.has(1)) {
                    phase.vol = num(e, 1);
                }
                if (e.has(2)) {
                    phase.amp = num(e, 2);
                }
                if (e.has(3)) {
                    phase.actPwr = num(e, 3);
                }
                if (e.has(4)) {
                    phase.reactPwr = num(e, 4);
                }
                if (e.has(5)) {
                    phase.apparentPwr = num(e, 5);
                }
                result.phases.set(idx, phase);
            }
        }
        /*
         * 4.4 = Netzphasen: je Eintrag 1=Spannung, 3=Frequenz, 5=Phasenindex.
         * Strom (2) und Leistung (4) folgen laut ecoflow-energy-ha nicht dem
         * Netzzaehler und werden nicht gelesen. Die Frequenz kommt aus dem
         * Phase-A-Eintrag, auch als 0 - so zeigt ein Netzausfall 0 Hz neben 0 V
         * statt der letzten Frequenz. Nur ohne Frequenz in Phase A springt die
         * erste andere Phase mit einem Wert ueber 0 ein.
         */
        const gridBlocks = (p.get(4) ?? []).filter((b): b is Uint8Array => b instanceof Uint8Array);
        if (gridBlocks.length > 0) {
            let freqA: number | null = null;
            let freqSonst: number | null = null;
            for (const entryRaw of gridBlocks.flatMap(b => decodeFields(b).get(1) ?? [])) {
                if (!(entryRaw instanceof Uint8Array)) {
                    continue;
                }
                const e = decodeFields(entryRaw);
                const idx = num(e, 5);
                if (idx < 1 || idx > 3) {
                    continue;
                }
                if (e.has(1)) {
                    result.gridPhaseVoltages.set(idx, num(e, 1));
                }
                if (e.has(3)) {
                    if (idx === 1) {
                        freqA ??= num(e, 3);
                    } else if (freqSonst === null && num(e, 3) > 0) {
                        freqSonst = num(e, 3);
                    }
                }
            }
            result.gridFrequencyHz = freqA ?? freqSonst;
        }
        const pvBlock = p.get(14)?.[0];
        if (pvBlock instanceof Uint8Array) {
            for (const entryRaw of decodeFields(pvBlock).get(1) ?? []) {
                if (!(entryRaw instanceof Uint8Array)) {
                    continue;
                }
                const e = decodeFields(entryRaw);
                const idx = num(e, 1);
                if (idx >= 1 && e.has(4)) {
                    result.pvStrings.set(idx, num(e, 4));
                }
            }
        }
    }

    /*
     * Rueckfallebenen. Der Flussblock gewinnt fuer alle vier Werte: Seine
     * Felder stammen aus einem Augenblick und bilanzieren zueinander, waehrend
     * 65.4 und 4.13 zwar feiner aufloesen (Block 87 rundet auf 10 W), aber
     * jeweils ihren eigenen Moment lesen. In der Aufzeichnung vom 27.07.2026
     * liegen 4.13 und 87.2 knapp 200 W auseinander, und nur mit dem
     * Flussblockwert geht die Bilanz des Rahmens auf.
     */
    if (result.pvPowerW === null && pvRueckfall !== null) {
        result.pvPowerW = pvRueckfall;
    }
    if (result.gridPowerW === null && netzRueckfall !== null) {
        result.gridPowerW = netzRueckfall;
    }
    if (result.batteryPowerW === null && batterieRueckfall !== null) {
        result.batteryPowerW = batterieRueckfall;
    }

    return result;
}

function decodePo2BatteryPack(pdata: Uint8Array): DecodedPo2BatteryPack | null {
    const f = decodeFields(pdata);
    const pack = f.get(5)?.[0];
    if (!(pack instanceof Uint8Array)) {
        return null;
    }
    const p = decodeFields(pack);
    const sn = Buffer.from(bytes(p, 16)).toString('utf8');
    const packIndex = num(p, 15);
    if (packIndex < 1) {
        return null;
    }
    /*
     * Korrigiert am 31.07.2026 nach einem Hinweis von Sebastian
     * (ecoflow-energy-ha) und nachgemessen an der laufenden Anlage:
     *
     *   54  ist die Restenergie, NICHT die volle Kapazitaet. Gemessen 4114 Wh
     *       bei 81,5 % und 4137 Wh bei 82,0 % - macht rund 5046 Wh Vollkapazitaet.
     *       Als Kapazitaetsanzeige gelesen sinkt der Wert beim Entladen; am
     *       Schreibtisch faellt das nicht auf, im Betrieb ist es irrefuehrend.
     *   39  ist der SoH, nicht der SoC: ueber die gesamte Messung konstant 100,0,
     *       waehrend 38 sich bewegte. Das Paar 38/39 spiegelt 2/3.
     *    6  ist eine Zellspannung (3329 mV), keine Packspannung - sie folgt der
     *       Last. Das Teilen durch 10 war schon ein Warnzeichen: Ein float
     *       braucht keine Skalierung.
     *
     * Nachtrag vom 31.07.2026: Die Packspannung gibt es doch - in Feld 9. Sie
     * war uebersehen worden, weil 16,5 V fuer einen Hausspeicher unplausibel
     * niedrig wirken. Die Module sind aber 5S aufgebaut: 16,46 V geteilt durch
     * 3,311 V je Zelle ergibt genau 5 Zellen in Reihe. Bestaetigt ueber die
     * Leistungsbilanz - Feld 9 mal Feld 10 trifft Feld 1 auf 1 % genau, bei
     * beiden Modulen unabhaengig.
     *
     * Die Temperaturfelder wurden am 01.08.2026 ueber einen Lastversuch getrennt
     * (45 min Wallbox, bis 3,6 kW je Modul). Entscheidend ist nicht der
     * Absolutwert, sondern die Dynamik - bei einer sich insgesamt aufheizenden
     * Anlage korreliert jeder traege Sensor zufaellig mit der Last:
     *
     *   23/24/32/33  folgen der Last binnen einer Minute, 11-17 K Hub, bis
     *                7 K/min, und fallen ebenso schnell wieder ab. Das kann nur
     *                Leistungselektronik sein.
     *   31 <= 21 <= 30  gilt in beiden Modulen zu jedem Zeitpunkt beider
     *                Messreihen. Alle drei steigen ueber 45 min monoton um 4-6 K
     *                und ignorieren Lastwechsel - Zelltemperatur min/mittel/max.
     *   22/25        traege wie die Zellen, liegen aber bei 42-54 C. Vermutlich
     *                Kuehlkoerper oder Gehaeuse; nicht uebernommen.
     *   36           steht in beiden Modulen und ueber beide Messreihen konstant
     *                auf 33 - keine Temperatur, sondern ein fester Wert.
     */
    return {
        packIndex,
        sn,
        socPercent: num(p, 38),
        realSoc: num(p, 38),
        remainingWh: num(p, 54),
        tempC: num(p, 21),
        tempMinCellC: num(p, 31),
        tempMaxCellC: num(p, 30),
        tempMosC: maxOf(p, [23, 24, 32, 33]),
        cellVoltageV: num(p, 6) / 1000,
        voltageV: num(p, 9),
        currentA: num(p, 10),
        // 1 und 17 tragen dieselbe Bedeutung wie bei der aelteren Generation -
        // geprueft am 28.07.2026: 1122,59 W und 4 Zyklen an einem vier Wochen
        // alten System.
        powerW: num(p, 1),
        /*
         * Alterungszustand: Feld 39, nicht 3.
         *
         * Beide tragen auf einem gesunden Modul konstant 100, die Werte koennen
         * sie also nicht trennen - der Wire-Typ schon: 3 kommt als Varint, 39 als
         * Float. Geprueft an Rohframes dieser Anlage und an einem fremden
         * Mitschnitt ueber 98 Records. Das Paar 38/39 spiegelt 2/3 der aelteren
         * Generation, und 38 ist der Ladestand, der sich bewegt.
         */
        sohPercent: num(p, 39),
        cycles: num(p, 17),
    };
}

/** Legt einen spaeteren 254/39-Header ueber einen frueheren: nur Vorhandenes gewinnt. */
function mergePo2Telemetry(alt: DecodedPo2Telemetry, neu: DecodedPo2Telemetry): DecodedPo2Telemetry {
    const merged = { ...alt };
    for (const key of Object.keys(neu) as Array<keyof DecodedPo2Telemetry>) {
        const v = neu[key];
        if (v instanceof Map) {
            continue;
        }
        if (v !== null) {
            (merged as Record<string, unknown>)[key] = v;
        }
    }
    merged.phases = new Map(alt.phases);
    for (const [idx, ph] of neu.phases) {
        merged.phases.set(idx, { ...merged.phases.get(idx), ...ph });
    }
    merged.pvStrings = new Map([...alt.pvStrings, ...neu.pvStrings]);
    merged.gridPhaseVoltages = new Map([...alt.gridPhaseVoltages, ...neu.gridPhaseVoltages]);
    return merged;
}

function encodeVarint(value: number): number[] {
    const out: number[] = [];
    while (value > 0x7f) {
        out.push((value & 0x7f) | 0x80);
        value = Math.floor(value / 128);
    }
    out.push(value);
    return out;
}

function encodeFieldVarint(num: number, value: number): number[] {
    return [...encodeVarint(num << 3), ...encodeVarint(value)];
}

function encodeFieldBytes(num: number, value: number[]): number[] {
    return [...encodeVarint((num << 3) | 2), ...encodeVarint(value.length), ...value];
}

/**
 * Anfrage nach dem kompletten Geraetezustand; die Antwort kommt auf
 * .../thing/property/get_reply. Ein Header ohne pdata, cmdFunc und cmdId:
 * src=32, dest=32, seq, from="app" - so fragt auch die EcoFlow-App. Reine
 * Leseanfrage.
 *
 * Wozu: Den System-Ladestand (65.17) sendet das Geraet sonst nur, wenn er
 * sich aendert; ruht die Batterie an der Notstromreserve, kommt er stundenlang
 * nicht. Gemessen an einer RE11 am 14.12.2026: ohne Anfrage 40 s lang nichts,
 * mit Anfrage sofort 49 %, dazu die Statusfelder des vollen Snapshots.
 */
export function buildFullStateRequest(seq: number): Uint8Array {
    const header = [
        ...encodeFieldVarint(2, 32),
        ...encodeFieldVarint(3, 32),
        ...encodeFieldVarint(14, seq % 0x80000000),
        ...encodeFieldBytes(23, [0x61, 0x70, 0x70]),
    ];
    return Uint8Array.from(encodeFieldBytes(1, header));
}

/** Dekodiert eine rohe MQTT-Payload (property-Topic oder get_reply). */
export function decodeMqttPayload(raw: Uint8Array): DecodedMessage {
    const result: DecodedMessage = { batteryPacks: [], po2BatteryPacks: [] };
    const outer = decodeFields(raw);
    for (const headerRaw of outer.get(1) ?? []) {
        if (!(headerRaw instanceof Uint8Array)) {
            continue;
        }
        const h = decodeFields(headerRaw);
        const cmdFunc = num(h, 8);
        const cmdId = num(h, 9);
        const encType = num(h, 6);
        const seq = num(h, 14);
        let pdata = bytes(h, 1);
        if (pdata.length === 0) {
            continue;
        }
        if (encType === 1) {
            pdata = xorDecrypt(pdata, seq);
        }
        if (cmdFunc === 96 && cmdId === 1) {
            result.emsHeartbeat = decodeEmsHeartbeat(pdata);
        } else if (cmdFunc === 96 && cmdId === 7) {
            result.batteryPacks.push(...decodeBatteryPacks(pdata));
        } else if (cmdFunc === 96 && cmdId === 33) {
            result.energyStream = decodeEnergyStream(pdata);
        } else if (cmdFunc === 254 && cmdId === 39) {
            // Ein Rahmen kann mehrere 254/39-Header buendeln (voller Snapshot):
            // zusammenfuehren statt den vorigen zu ueberschreiben.
            const t = decodePo2Telemetry(pdata);
            result.po2Telemetry = result.po2Telemetry ? mergePo2Telemetry(result.po2Telemetry, t) : t;
        } else if (cmdFunc === 254 && cmdId === 46) {
            const pack = decodePo2BatteryPack(pdata);
            if (pack) {
                result.po2BatteryPacks.push(pack);
            }
        }
    }
    return result;
}
