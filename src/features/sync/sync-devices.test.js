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
    gistCleanable,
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
                devicesBasedOn: null,
            });
        }
        // A record without its start time is not carried: it cannot say how long it has run
        expect(
            stampDevices({ devices: { b: { build: '3.98.0', seenAt: iso(T0) } } }, { id: 'a', build: '3.98.0' }, T0)
        ).toEqual({
            devices: { a: { build: '3.98.0', seenAt: iso(T0) } },
            devicesSince: iso(T0),
            devicesBasedOn: null,
        });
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
            devicesBasedOn: null,
        });
    });

    test('the record names the version its write listed, and is carried only by the write that stamped it', () => {
        // A stamping write over v1: the record says so, and the manifest's own basedOn matches
        const stamped = stampDevices(null, { id: 'a', build: '3.98.0' }, T0, 'v1');
        expect(stamped.devicesBasedOn).toBe('v1');
        const written = { toolashaSync: 1, chunks: 2, basedOn: 'v1', ...stamped };
        expect(Object.keys(stampDevices(written, { id: 'b', build: '3.98.0' }, T0 + DAY, 'v2').devices).sort()).toEqual(
            ['a', 'b']
        );
        // An older build put that revision back over its own write v3: the record is kept, basedOn is not. Not
        // carried: the record never saw that build
        const putBack = { ...written, basedOn: 'v3' };
        expect(stampDevices(putBack, { id: 'b', build: '3.98.0' }, T0 + DAY, 'v4')).toEqual({
            devices: { b: { build: '3.98.0', seenAt: iso(T0 + DAY) } },
            devicesSince: iso(T0 + DAY),
            devicesBasedOn: 'v4',
        });
        // A record from before the field (3.98.0) over a gist that had a version: not carried, once
        const unmarked = { basedOn: 'v1', devices: { a: { build: '3.98.0', seenAt: iso(T0) } }, devicesSince: iso(T0) };
        expect(Object.keys(stampDevices(unmarked, { id: 'b', build: '3.98.0' }, T0 + DAY, 'v2').devices)).toEqual([
            'b',
        ]);
    });

    test('withoutDevices drops the three fields and nothing else', () => {
        expect(
            withoutDevices({ toolashaSync: 1, chunks: 1, devices: {}, devicesSince: 'x', devicesBasedOn: 'v1' })
        ).toEqual({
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

describe('gistCleanable', () => {
    const NEW = '3.110.1';
    const record = (builds, days = 8, extra = {}) => ({
        devices: Object.fromEntries(builds.map((build, i) => [`d${i}`, { build, seenAt: iso(T0 + days * DAY - i) }])),
        devicesSince: iso(T0),
        ...extra,
    });

    test.each([
        ['every device new for a week', record([NEW, '3.111.0', '4.0.0']), true],
        ['one device on 3.110.0', record([NEW, '3.110.0', NEW]), false],
        ['a build it cannot read', record([NEW, null]), false],
        ['a record younger than a week', record([NEW, NEW], 6), false],
        ['no record: an older build wrote last', { toolashaSync: 1 }, false],
        ['a record put back by an older build', record([NEW], 8, { basedOn: 'v3', devicesBasedOn: 'v1' }), false],
        ['no manifest', null, false],
    ])('%s', (_name, manifest, expected) => {
        expect(gistCleanable(manifest)).toBe(expected);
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

    test("a record an older build put back (its basedOn no longer the stamping write's) says no", () => {
        const a = { build: '3.99.0', seenAt: iso(now) };
        const record = { ...settled({ a }), basedOn: 'v1', devicesBasedOn: 'v1' };
        expect(allDevicesAtLeast(record, '3.97.0', { now })).toBe(true);
        expect(allDevicesAtLeast({ ...record, basedOn: 'v3' }, '3.97.0', { now })).toBe(false);
        expect(allDevicesAtLeast({ ...record, devicesBasedOn: undefined }, '3.97.0', { now })).toBe(false);
    });

    test('judged on a server time only: none, an unknown start, or a start after it says no', () => {
        const record = settled({ a: { build: '3.99.0', seenAt: iso(T0) } });
        expect(allDevicesAtLeast(record, '3.97.0')).toBe(false);
        expect(allDevicesAtLeast(record, '3.97.0', { now: null })).toBe(false);
        expect(allDevicesAtLeast({ ...record, devicesSince: null }, '3.97.0', { now })).toBe(false);
        // A start later than the time judged at (another clock's) is never old enough
        expect(allDevicesAtLeast({ ...record, devicesSince: iso(now + DAY) }, '3.97.0', { now })).toBe(false);
    });

    test('the window is sixty days: exactly sixty says yes, a minute short says no', () => {
        expect(DEVICE_SEEN_WINDOW_MS).toBe(60 * DAY);
        const record = settled({ a: { build: '3.99.0', seenAt: iso(T0) } });
        expect(allDevicesAtLeast(record, '3.97.0', { now: T0 + 60 * DAY })).toBe(true);
        expect(allDevicesAtLeast(record, '3.97.0', { now: T0 + 60 * DAY - 60_000 })).toBe(false);
        expect(allDevicesAtLeast(record, '3.97.0', { now: T0 + 31 * DAY })).toBe(false);
    });
});

describe('stampDevices with no server time', () => {
    test('stamps unknown times, and the next write with one fills them without losing a device', () => {
        const first = stampDevices(null, { id: 'a', build: '3.99.0' }, null);
        expect(first).toEqual({
            devices: { a: { build: '3.99.0', seenAt: null } },
            devicesSince: null,
            devicesBasedOn: null,
        });
        const next = stampDevices({ ...first }, { id: 'b', build: '3.99.0' }, T0, 'v1');
        expect(next.devicesSince).toBe(iso(T0));
        expect(next.devices).toEqual({
            a: { build: '3.99.0', seenAt: iso(T0) },
            b: { build: '3.99.0', seenAt: iso(T0) },
        });
        // A carried start is kept when this write has no time; its own seenAt is unknown
        const later = stampDevices({ basedOn: 'v1', ...next }, { id: 'c', build: '3.99.0' }, null, 'v2');
        expect(later.devicesSince).toBe(iso(T0));
        expect(later.devices.c.seenAt).toBeNull();
    });
});
