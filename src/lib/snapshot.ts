/**
 * Zusammenfuehren der dekodierten MQTT-Nachrichten zu einem Gesamtbild.
 *
 * Wichtig: Das Geraet sendet KEINE vollstaendigen Zustaende, sondern Bruchstuecke
 * in mehreren Nachrichtentypen. Phasen und PV-Strings kommen zusaetzlich
 * delta-kodiert (nur die geaenderten Felder). Deshalb muss der Vorzustand
 * erhalten und gemergt werden - ein blosses Ueberschreiben wuerde Werte auf 0
 * zuruecksetzen.
 *
 * Diese Datei ist bewusst frei von I/O, damit sie testbar bleibt.
 */
import type { DecodedMessage, DecodedPhase } from './protobuf';

/**
 * Phasenwerte. `null` bedeutet: seit Adapterstart noch nie uebertragen.
 * Das Geraet sendet die Felder delta-kodiert und einzeln - eine 0 hier waere
 * eine erfundene Messung, deshalb bleiben unbekannte Felder null und werden
 * gar nicht erst in einen State geschrieben.
 */
export interface PhaseValues {
    voltage: number | null;
    current: number | null;
    activePower: number | null;
    reactivePower: number | null;
    apparentPower: number | null;
}

export interface BatteryPack {
    packIndex: number;
    sn: string;
    soc: number;
    /** Mittlere Zelltemperatur in Grad C. */
    temperature: number;
    /** Niedrigste Zelltemperatur in Grad C (Ocean 2, Feld 31). */
    tempMinCell: number | null;
    /** Hoechste Zelltemperatur in Grad C (Ocean 2, Feld 30). */
    tempMaxCell: number | null;
    /** Waermster Punkt der Leistungselektronik in Grad C (Ocean 2). */
    tempMos: number | null;
    /** Packspannung in V - nur die aeltere Generation meldet sie. */
    voltage: number | null;
    /** Hoechste Zellspannung in V (Ocean 2, Feld 6). */
    cellVoltage: number | null;
    /** Modulstrom in A: positiv = laden, negativ = entladen. */
    current: number | null;
    /** Verbleibende Energie in Wh - nicht die Kapazitaet. */
    remainingWh: number;
    /** Modul-Leistung in W: positiv = laden, negativ = entladen. */
    powerW: number | null;
    /** Alterungszustand in %. */
    sohPercent: number | null;
    /** Bisherige Vollzyklen. */
    cycles: number | null;
}

export interface Snapshot {
    sn: string;
    /** Zeitpunkt der letzten verarbeiteten Nachricht (ms seit Epoche). */
    updatedAt: number;
    /** PV-Erzeugung in W. */
    pvPowerW: number | null;
    /** Batterieleistung in W: positiv = laden, negativ = entladen. */
    batteryPowerW: number | null;
    /** Ladestand in %. */
    batterySoc: number | null;
    /** Verbleibende Energie im Speicher in Wh. */
    batteryRemainingWh: number | null;
    /** Netzleistung in W: positiv = Bezug, negativ = Einspeisung. */
    gridPowerW: number | null;
    /** Wechselrichter-Ausgangsleistung (AC) in W. */
    inverterPowerW: number | null;
    /** Hauslast in W: vom Geraet gemeldet, sonst berechnet (computeHouseLoad). */
    housePowerW: number | null;
    /** True, sobald die Hauslast einmal gemessen kam - dann nie mehr rechnen. */
    housePowerMeasured: boolean;
    phases: {
        a: PhaseValues | null;
        b: PhaseValues | null;
        c: PhaseValues | null;
    };
    /** PV-String-Leistungen: Index -> Watt. */
    pvStrings: Map<number, number>;
    batteryPacks: Map<number, BatteryPack>;
    /** Netzspannung je Phase in V (Ocean 2, Block 4.4). */
    gridVoltages: { a: number | null; b: number | null; c: number | null };
    /** Netzfrequenz in Hz (Ocean 2, Phase A aus Block 4.4). */
    gridFrequencyHz: number | null;
    /**
     * Statusfelder des Ocean 2. Sie kommen nur im vollen Snapshot (Antwort auf
     * latestQuotas), deshalb bleibt zwischen zwei Snapshots der letzte Stand.
     */
    status: DeviceStatus;
}

export interface DeviceStatus {
    /** self_use | ai_schedule */
    workMode: string | null;
    /** running, idle, stop, maintain, init oder startup_... */
    systemState: string | null;
    /** Was den Arbeitsmodus gerade uebersteuert, none = nichts. */
    controlMode: string | null;
    backupReservePercent: number | null;
    socCeilingPercent: number | null;
    stormGuard: boolean | null;
    /** deep | standard | off */
    powerSavingMode: string | null;
    powerSavingEntryW: number | null;
    powerSavingExitW: number | null;
}

const EMPTY_STATUS: DeviceStatus = {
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

export function emptySnapshot(sn: string): Snapshot {
    return {
        sn,
        updatedAt: 0,
        pvPowerW: null,
        batteryPowerW: null,
        batterySoc: null,
        batteryRemainingWh: null,
        gridPowerW: null,
        inverterPowerW: null,
        housePowerW: null,
        housePowerMeasured: false,
        phases: { a: null, b: null, c: null },
        pvStrings: new Map(),
        batteryPacks: new Map(),
        gridVoltages: { a: null, b: null, c: null },
        gridFrequencyHz: null,
        status: { ...EMPTY_STATUS },
    };
}

const EMPTY_PHASE: PhaseValues = {
    voltage: null,
    current: null,
    activePower: null,
    reactivePower: null,
    apparentPower: null,
};

/**
 * Uebernimmt nur die tatsaechlich uebertragenen Felder (Delta-Kodierung).
 */
function mergePhase(previous: PhaseValues | null, partial: Partial<DecodedPhase>): PhaseValues {
    const base = previous ?? { ...EMPTY_PHASE };
    return {
        voltage: partial.vol ?? base.voltage,
        current: partial.amp ?? base.current,
        activePower: partial.actPwr ?? base.activePower,
        reactivePower: partial.reactPwr ?? base.reactivePower,
        apparentPower: partial.apparentPwr ?? base.apparentPower,
    };
}

/**
 * Vollstaendige Phase (alter Nachrichtentyp cmdFunc 96) uebernehmen.
 */
function fullPhase(p: DecodedPhase): PhaseValues {
    return {
        voltage: p.vol,
        current: p.amp,
        activePower: p.actPwr,
        reactivePower: p.reactPwr,
        apparentPower: p.apparentPwr,
    };
}

/**
 * Totzone um null, wie sie EcoFlow selbst anwendet.
 *
 * Der Zaehler misst auch im Leerlauf ein paar Watt in die eine oder andere
 * Richtung. Im Portal und in der App taucht das nie auf: Deren Verlaufsexport
 * enthaelt ausschliesslich 0 oder Betraege ab 30 W. Ohne diese Schwelle steht
 * im Objektbaum "7 W Bezug", waehrend die App daneben 0 W zeigt.
 */
const GRID_DEADBAND_W = 30;

function applyGridDeadband(watt: number): number {
    return Math.abs(watt) < GRID_DEADBAND_W ? 0 : watt;
}

/**
 * Hauslast berechnen - nur als Rueckfallebene.
 *
 * Das Geraet meldet die Hauslast selbst (Feld 7.1/87.1), und dieser Wert ist
 * dem hier berechneten vorzuziehen: Er stammt aus demselben Moment wie PV,
 * Batterie und Netz und bilanziert exakt mit ihnen.
 *
 * Die Rechnung hier addiert die beiden Quellen am Hausknoten - den
 * Wechselrichter-Ausgang und den Netzbezug. Sie liegt systematisch zu niedrig,
 * weil die Felder 4.1 und 4.13 unabhaengig voneinander aktualisiert werden und
 * damit aus verschiedenen Momenten stammen. Am 29.07.2026 standen so 2018 W
 * gerechnet gegen 2100 W gemeldet, im Log einer anderen Anlage 306 W gegen
 * 490 W.
 *
 * Fehlt auch der Wechselrichterwert, greift die Bilanz PV - Batterie + Netz.
 */
export function computeHouseLoad(s: Snapshot): number | null {
    if (s.inverterPowerW !== null && s.gridPowerW !== null) {
        return Math.max(0, Math.round(s.inverterPowerW + s.gridPowerW));
    }
    if (s.pvPowerW === null) {
        return null;
    }
    return Math.max(0, Math.round(s.pvPowerW - (s.batteryPowerW ?? 0) + (s.gridPowerW ?? 0)));
}

/**
 * Fuehrt eine dekodierte Nachricht in den Vorzustand ein und gibt den neuen
 * Gesamtzustand zurueck. `previous` wird dabei nicht veraendert.
 */
/**
 * Seriennummern-Praefixe, die Wechselrichterleistung (4.1) und Phasen-Wirkleistung
 * mit umgekehrtem Vorzeichen melden. Beim RE42 stand -4267 W, waehrend das Geraet
 * 4570 W ins Haus lieferte; ein RE41 meldete +375 W bei 455 W Hauslast, wie der
 * RE11. Gemessen von shuette42/ecoflow-energy-ha an je einer Anlage.
 */
const AC_SIGN_INVERTED = new Set(['RE42', 'RE43']);

export function mergeSnapshot(sn: string, previous: Snapshot | null, msg: DecodedMessage, now = Date.now()): Snapshot {
    const base = previous ?? emptySnapshot(sn);
    const s: Snapshot = {
        ...base,
        sn,
        updatedAt: now,
        phases: { ...base.phases },
        pvStrings: new Map(base.pvStrings),
        batteryPacks: new Map(base.batteryPacks),
        gridVoltages: { ...base.gridVoltages },
        status: { ...base.status },
    };

    /*
     * Sobald das Geraet die Hauslast einmal selbst gemeldet hat, wird sie nie
     * wieder gerechnet. Sonst wuerde jede Nachricht ohne dieses Feld den guten
     * Wert durch den zu niedrigen ersetzen, und die Anzeige springt im
     * Sekundentakt hin und her.
     */
    let hauslastGemessen = base.housePowerMeasured;

    // ── Aeltere Generation (cmdFunc 96) ────────────────────────────────────────
    if (msg.energyStream) {
        const es = msg.energyStream;
        s.batterySoc = es.bpSoc;
        s.batteryPowerW = es.bpPwr;
        s.pvPowerW = es.mpptPwr;
        s.gridPowerW = es.sysGridPwr;
        s.housePowerW = es.sysLoadPwr; // hier echter Messwert
        hauslastGemessen = true;
    }
    if (msg.emsHeartbeat) {
        const hb = msg.emsHeartbeat;
        s.phases = {
            a: fullPhase(hb.pcsAPhase),
            b: fullPhase(hb.pcsBPhase),
            c: fullPhase(hb.pcsCPhase),
        };
        hb.pvStrings.forEach((pv, i) => s.pvStrings.set(i + 1, pv.pwr));
        if (s.batteryPowerW === null && hb.emsBpPower !== 0) {
            s.batteryPowerW = hb.emsBpPower;
        }
        if (hb.bpRemainWh > 0) {
            s.batteryRemainingWh = hb.bpRemainWh;
        }
    }
    for (const pack of msg.batteryPacks) {
        s.batteryPacks.set(pack.packIndex, {
            packIndex: pack.packIndex,
            sn: pack.sn,
            soc: pack.realSoc || pack.soc,
            temperature: pack.tempEnv,
            // Die aeltere Generation meldet nur eine Temperatur
            tempMinCell: null,
            tempMaxCell: null,
            tempMos: null,
            voltage: pack.vol,
            cellVoltage: null,
            current: pack.amp,
            remainingWh: pack.remainWh,
            powerW: pack.pwr,
            sohPercent: pack.soh,
            cycles: pack.cycles,
        });
    }

    // ── Neue Generation (cmdFunc 254) ──────────────────────────────────────────
    if (msg.po2Telemetry) {
        const t = msg.po2Telemetry;
        if (t.pvPowerW !== null) {
            s.pvPowerW = t.pvPowerW;
        }
        if (t.gridPowerW !== null) {
            s.gridPowerW = applyGridDeadband(t.gridPowerW);
        }
        if (t.batteryPowerW !== null) {
            s.batteryPowerW = t.batteryPowerW;
        }
        // Ein leerer Akku meldet 0 % - ein echter Wert, kein Platzhalter. Block 65
        // kommt in jeder Aufzeichnung vollstaendig und traegt die 0 ausdruecklich
        // (ha-ecoflow-ocean2 #5).
        if (t.socPercent !== null) {
            s.batterySoc = t.socPercent;
        }
        if (t.remainingWh !== null) {
            s.batteryRemainingWh = t.remainingWh;
        }
        const acInverted = AC_SIGN_INVERTED.has(sn.slice(0, 4).toUpperCase());
        if (t.pcsTotalW !== null) {
            // 0 - x statt -x: ein ruhender Wechselrichter bliebe sonst -0
            s.inverterPowerW = acInverted ? 0 - t.pcsTotalW : t.pcsTotalW;
        }
        // Gemessen schlaegt gerechnet - siehe computeHouseLoad()
        if (t.housePowerW !== null) {
            s.housePowerW = Math.max(0, Math.round(t.housePowerW));
            hauslastGemessen = true;
        }

        // Phasen delta-kodiert: nur uebertragene Felder ueberschreiben
        const keys = [null, 'a', 'b', 'c'] as const;
        for (const [index, partial] of t.phases) {
            const key = keys[index];
            if (!key) {
                continue;
            }
            const p = acInverted && partial.actPwr !== undefined ? { ...partial, actPwr: 0 - partial.actPwr } : partial;
            s.phases[key] = mergePhase(s.phases[key], p);
        }
        for (const [index, power] of t.pvStrings) {
            s.pvStrings.set(index, power);
        }
        for (const [index, volt] of t.gridPhaseVoltages) {
            const key = keys[index];
            if (key) {
                s.gridVoltages[key] = volt;
            }
        }
        if (t.gridFrequencyHz !== null) {
            s.gridFrequencyHz = t.gridFrequencyHz;
        }
        // Nur uebernehmen, was der Rahmen traegt - null heisst "nicht dabei", nie "aus"
        for (const key of Object.keys(EMPTY_STATUS) as Array<keyof DeviceStatus>) {
            const value = t[key];
            if (value !== null) {
                (s.status as unknown as Record<string, unknown>)[key] = value;
            }
        }
    }
    for (const pack of msg.po2BatteryPacks) {
        s.batteryPacks.set(pack.packIndex, {
            packIndex: pack.packIndex,
            sn: pack.sn,
            soc: pack.realSoc || pack.socPercent,
            temperature: pack.tempC,
            tempMinCell: pack.tempMinCellC,
            tempMaxCell: pack.tempMaxCellC,
            tempMos: pack.tempMosC,
            voltage: pack.voltageV,
            cellVoltage: pack.cellVoltageV,
            current: pack.currentA,
            remainingWh: pack.remainingWh,
            powerW: pack.powerW,
            sohPercent: pack.sohPercent,
            cycles: pack.cycles,
        });
    }

    // Hauslast nur berechnen, wenn sie nicht schon gemessen vorliegt
    s.housePowerMeasured = hauslastGemessen;
    if (!hauslastGemessen) {
        s.housePowerW = computeHouseLoad(s);
    }
    return s;
}

const PHASE_KEYS = ['a', 'b', 'c'] as const;

/**
 * Summe eines Phasenwerts ueber alle vorhandenen Phasen.
 *
 * Liefert bewusst `null`, sobald eine vorhandene Phase den Wert noch nicht
 * gemeldet hat - eine Teilsumme waere zu niedrig und damit irrefuehrend.
 * Phasen, die es am System gar nicht gibt (Objekt null), werden uebersprungen,
 * damit einphasige Anlagen trotzdem eine Summe bekommen.
 */
export function sumPhases(s: Snapshot, key: keyof PhaseValues): number | null {
    const present = PHASE_KEYS.map(k => s.phases[k]).filter((p): p is PhaseValues => p !== null);
    if (present.length === 0) {
        return null;
    }
    let sum = 0;
    for (const phase of present) {
        const value = phase[key];
        if (value === null) {
            return null; // unvollstaendig -> lieber nichts als eine zu kleine Summe
        }
        sum += value;
    }
    return sum;
}

/**
 * Mittelwert eines Phasenwerts (sinnvoll fuer die Spannung, wo Summieren unsinnig waere).
 */
export function averagePhases(s: Snapshot, key: keyof PhaseValues): number | null {
    const present = PHASE_KEYS.map(k => s.phases[k]).filter((p): p is PhaseValues => p !== null);
    const values = present.map(p => p[key]).filter((v): v is number => v !== null);
    if (values.length === 0 || values.length !== present.length) {
        return null;
    }
    return values.reduce((a, b) => a + b, 0) / values.length;
}

/**
 * True, wenn die Nachricht ueberhaupt verwertbare Daten enthielt.
 */
export function hasPayload(msg: DecodedMessage): boolean {
    return Boolean(
        msg.energyStream ||
        msg.emsHeartbeat ||
        msg.po2Telemetry ||
        msg.batteryPacks.length > 0 ||
        msg.po2BatteryPacks.length > 0,
    );
}
