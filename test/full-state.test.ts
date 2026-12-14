import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildFullStateRequest, decodeMqttPayload } from '../src/lib/protobuf';

/**
 * Anfrage nach dem vollen Zustand und ihre Antwort. Aufgezeichnet an einer
 * RE11 am 14.12.2026 direkt nach der Anfrage auf get_reply; alle
 * Seriennummern laengengleich durch X ersetzt.
 */
describe('Anfrage nach dem vollen Zustand', () => {
    it('baut einen Header ohne Befehl: src/dest 32, seq, from="app"', () => {
        // gleiche Bytes wie build_full_state_request() der HA-Integration
        expect(Buffer.from(buildFullStateRequest(1_734_000_000_123)).toString('hex')).toBe(
            '0a101020182070fbf8d0d303ba0103617070',
        );
    });

    it('die Antwort enthaelt den Ladestand und den Status', () => {
        const hex = readFileSync(join(__dirname, 'fixtures', 'get-all-reply-2026-12-14.hex'), 'utf8').trim();
        const t = decodeMqttPayload(Buffer.from(hex, 'hex')).po2Telemetry;
        expect(t?.socPercent).toBe(49);
        expect(t?.workMode).toBe('self_use');
        expect(t?.backupReservePercent).toBe(50);
    });
});
