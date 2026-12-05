/**
 * The device record a sync manifest carries. Worst failure: the record says every device reads the split layout
 * while one does not (a later release would then lock it out). Mild: the record restarts and the answer waits.
 */
import { describe, test, expect } from 'vitest';

import {
    DEVICE_SEEN_WINDOW_MS,
    MAX_DEVICES,
    allDevicesAtLeast,
    compareVersions,
    stampDevices,
    withoutDevices,
} from './sync-devices.js';

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse('2026-12-01T00:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();

describe('stampDevices', () => {
    test('with no record in the base (a new gist, an older build wrote last, an unread manifest) it starts one', () => {
        for (const base of [null, undefined, { toolashaSync: 1, chunks: 2 }, { devices: [], devicesSince: iso(T0) }]) {
            expect(stampDevices(base, { id: 'a', build: '3.98.0' }, T0)).toEqual({
                devices: { a: { build: '3.98.0', seenAt: iso(T0) } },
                devicesSince: iso(T0),
            });
        }
        // A record without its start time is not carried: it cannot say how long it has run
        expect(
            stampDevices({ devices: { b: { build: '3.98.0', seenAt: iso(T0) } } }, { id: 'a', build: '3.98.0' }, T0)
        ).toEqual({ devices: { a: { build: '3.98.0', seenAt: iso(T0) } }, devicesSince: iso(T0) });
    });

    test('three devices, mixed builds: each write carries the others and refreshes its own', () => {
        let manifest = { ...stampDevices(null, { id: 'a', build: '3.98.0' }, T0) };
        manifest = { ...stampDevices(manifest, { id: 'b', build: '3.99.1' }, T0 + DAY) };
        manifest = { ...stampDevices(manifest, { id: 'c', build: null }, T0 + 2 * DAY) };
        manifest = { ...stampDevices(manifest, { id: 'a', build: '3.100.0' }, T0 + 3 * DAY) };
        expect(manifest.devicesSince).toBe(iso(T0));
        expect(manifest.devices).toEqual({
            a: { build: '3.100.0', seenAt: iso(T0 + 3 * DAY) },
            b: { build: '3.99.1', seenAt: iso(T0 + DAY) },
            c: { build: null, seenAt: iso(T0 + 2 * DAY) },
        });
    });

    test('a device not seen for the window drops out; a damaged entry drops out and restarts the window', () => {
        const base = {
            devicesSince: iso(T0),
            devices: {
                stale: { build: '3.98.0', seenAt: iso(T0) },
                fresh: { build: '3.98.0', seenAt: iso(T0 + 20 * DAY) },
            },
        };
        const later = T0 + DEVICE_SEEN_WINDOW_MS + DAY;
        const stamped = stampDevices(base, { id: 'me', build: '3.98.0' }, later);
        expect(Object.keys(stamped.devices).sort()).toEqual(['fresh', 'me']);
        expect(stamped.devicesSince).toBe(iso(T0));

        const damaged = stampDevices(
            { ...base, devices: { ...base.devices, broken: { build: '3.98.0' } } },
            { id: 'me', build: '3.98.0' },
            later
        );
        expect(Object.keys(damaged.devices).sort()).toEqual(['fresh', 'me']);
        expect(damaged.devicesSince).toBe(iso(later));
    });

    test('past the cap the oldest go and the window starts again; the writer always stays', () => {
        const devices = {};
        for (let index = 0; index < MAX_DEVICES + 3; index += 1) {
            devices[`d${index}`] = { build: '3.98.0', seenAt: iso(T0 + index * 1000) };
        }
        const now = T0 + DAY;
        const stamped = stampDevices({ devices, devicesSince: iso(T0) }, { id: 'me', build: '3.98.0' }, now);
        expect(Object.keys(stamped.devices)).toHaveLength(MAX_DEVICES);
        expect(stamped.devices.me).toBeDefined();
        expect(stamped.devices.d0).toBeUndefined();
        expect(stamped.devices[`d${MAX_DEVICES + 2}`]).toBeDefined();
        expect(stamped.devicesSince).toBe(iso(now));
    });

    test('a reset (this write replaced other pushes) starts the record with the writer alone', () => {
        const base = stampDevices(null, { id: 'a', build: '3.98.0' }, T0);
        expect(stampDevices(base, { id: 'b', build: '3.98.0', reset: true }, T0 + DAY)).toEqual({
            devices: { b: { build: '3.98.0', seenAt: iso(T0 + DAY) } },
            devicesSince: iso(T0 + DAY),
        });
    });

    test('withoutDevices drops both fields and nothing else', () => {
        expect(withoutDevices({ toolashaSync: 1, chunks: 1, devices: {}, devicesSince: 'x' })).toEqual({
            toolashaSync: 1,
            chunks: 1,
        });
    });
});

describe('compareVersions', () => {
    test('numeric per part, missing parts as zero, anything else unreadable', () => {
        expect(compareVersions('3.100.0', '3.97.0')).toBeGreaterThan(0);
        expect(compareVersions('3.97.0', '3.97')).toBe(0);
        expect(compareVersions('3.96.9', '3.97.0')).toBeLessThan(0);
        expect(compareVersions(null, '3.97.0')).toBeNull();
        expect(compareVersions('3.97.0-beta', '3.97.0')).toBeNull();
    });
});

describe('allDevicesAtLeast', () => {
    const settled = (devices) => ({ devices, devicesSince: iso(T0) });
    const now = T0 + DEVICE_SEEN_WINDOW_MS + DAY;

    test('a missing record is unknown, never "all new" (an older build wrote last)', () => {
        expect(allDevicesAtLeast({ toolashaSync: 1, chunks: 1 }, '3.97.0', { now })).toBe(false);
        expect(allDevicesAtLeast(null, '3.97.0', { now })).toBe(false);
        expect(allDevicesAtLeast(settled({}), '3.97.0', { now })).toBe(false);
        expect(allDevicesAtLeast({ devices: { a: { build: '3.98.0' } } }, '3.97.0', { now })).toBe(false);
    });

    test('a record younger than the window is not enough, however new its devices', () => {
        const young = { devices: { a: { build: '3.98.0' } }, devicesSince: iso(now - DAY) };
        expect(allDevicesAtLeast(young, '3.97.0', { now })).toBe(false);
    });

    test('three devices: one below, or one whose build is unknown, says no; all at or above says yes', () => {
        const a = { build: '3.98.0', seenAt: iso(now) };
        const b = { build: '3.100.2', seenAt: iso(now) };
        expect(allDevicesAtLeast(settled({ a, b, c: { build: '3.96.0', seenAt: iso(now) } }), '3.97.0', { now })).toBe(
            false
        );
        expect(allDevicesAtLeast(settled({ a, b, c: { build: null, seenAt: iso(now) } }), '3.97.0', { now })).toBe(
            false
        );
        expect(allDevicesAtLeast(settled({ a, b, c: { build: '3.97.0', seenAt: iso(now) } }), '3.97.0', { now })).toBe(
            true
        );
    });
});
