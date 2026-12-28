// The Firefox driver's plain functions. No browser is started and no process is touched: the process table and the
// kill are stand-ins.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
    addressesInLog,
    assertTouch,
    compareOthers,
    createGuard,
    profilePrefs,
    userJs,
    waitingUpdate,
} from './browser-firefox.mjs';

const one = (pid, parent, started, name = 'firefox.exe') => ({ pid, parent, started, name });

/** The player's Firefox: a first process and two tabs */
const PLAYER = [one(100, 50, 10), one(101, 100, 11), one(102, 100, 12)];
/** What the lab started, later: the process spawned, the browser under it, a tab and a crash helper */
const LAB = [one(200, 7, 20), one(201, 200, 21), one(202, 201, 22), one(203, 201, 23, 'crashhelper.exe')];

/** This program's own id: what it spawns has it as parent */
const SELF = 7;

const guardOver = (table, before = PLAYER) => {
    const kill = vi.fn(() => true);
    const guard = createGuard({ before, list: () => table, kill, self: SELF });
    return { guard, kill };
};

describe('createGuard', () => {
    test('owns the process spawned and what is under it, by parent id', () => {
        const { guard } = guardOver([...PLAYER, ...LAB]);
        expect(guard.adopt(200)).toBe(true);
        expect([...guard.owned.keys()].sort()).toEqual([200, 201, 202, 203]);
        expect(guard.left().map((process) => process.pid)).toEqual([200, 201, 202, 203]);
    });

    test('refuses to stop a process it did not start', () => {
        const { guard, kill } = guardOver([...PLAYER, ...LAB]);
        guard.adopt(200);
        for (const pid of [100, 101, 102, 50, SELF, 999]) expect(() => guard.kill(pid)).toThrow(/did not start/);
        expect(kill).not.toHaveBeenCalled();
        expect(guard.kill(202)).toBe(true);
        expect(kill.mock.calls).toEqual([[202, 22]]);
        expect(guard.killed).toEqual([{ pid: 202, name: 'firefox.exe' }]);
    });

    test('owns nothing before the spawned process is adopted', () => {
        const { guard, kill } = guardOver([...PLAYER, ...LAB]);
        guard.claim();
        expect(() => guard.kill(200)).toThrow(/did not start/);
        expect(kill).not.toHaveBeenCalled();
    });

    test('does not adopt another process holding the id of the one spawned', () => {
        // The one spawned ended and the player's Firefox got its id for a new tab, started after the launch
        const { guard, kill } = guardOver([...PLAYER, one(200, 100, 30)]);
        expect(guard.adopt(200)).toBe(false);
        expect(() => guard.kill(200)).toThrow(/did not start/);
        expect(kill).not.toHaveBeenCalled();
    });

    test('never adopts a process that ran before the launch', () => {
        const { guard } = guardOver([...PLAYER], PLAYER);
        for (const pid of [100, 101]) expect(guard.adopt(pid)).toBe(false);
        expect(createGuard({ before: PLAYER, list: () => PLAYER, kill: vi.fn(), self: 50 }).adopt(100)).toBe(false);
        expect(guard.owned.size).toBe(0);
    });

    test('a child older than its parent belongs to an earlier holder of that id', () => {
        const { guard } = guardOver([...LAB, one(300, 200, 5)], []);
        guard.adopt(200);
        expect(guard.owned.has(300)).toBe(false);
    });

    test('leaves an id alone that another process holds now, and what that process starts', () => {
        const { guard, kill } = guardOver([...LAB]);
        guard.adopt(200);
        // Process 202 ended, its id went to a program of the player's, which started a child
        const reused = [LAB[0], LAB[1], one(202, 50, 90, 'notepad.exe'), one(400, 202, 91)];
        guard.claim(reused);
        expect(guard.owned.has(400)).toBe(false);
        expect(guard.kill(202, reused)).toBe(false);
        expect(() => guard.kill(400, reused)).toThrow(/did not start/);
        expect(kill).not.toHaveBeenCalled();
        expect(guard.left(reused).map((process) => process.pid)).toEqual([200, 201]);
    });

    test('still finds a child whose parent has ended', () => {
        const { guard } = guardOver([...LAB]);
        guard.adopt(200);
        guard.claim([one(204, 201, 24)]);
        expect(guard.owned.has(204)).toBe(true);
    });

    test('a process that ended by itself is not counted as killed', () => {
        const guard = createGuard({ before: [], list: () => LAB, kill: () => false, self: SELF });
        guard.adopt(200);
        expect(guard.kill(201)).toBe(false);
        expect(guard.kill(201, [])).toBe(false);
        expect(guard.killed).toEqual([]);
    });
});

describe('compareOthers', () => {
    test('says nothing when the same processes are there, new ones included', () => {
        expect(compareOthers(PLAYER, [...PLAYER, one(103, 100, 30)])).toEqual({
            roots: [100],
            processes: 3,
            gone: [],
            children: [],
        });
    });

    test('tells a closed tab from a browser that is gone', () => {
        expect(compareOthers(PLAYER, [PLAYER[0], PLAYER[1]])).toMatchObject({ gone: [], children: [102] });
        expect(compareOthers(PLAYER, [])).toMatchObject({ gone: [100], children: [101, 102] });
        // The same id, another process
        expect(compareOthers(PLAYER, [one(100, 50, 99)])).toMatchObject({ gone: [100] });
    });
});

describe('profilePrefs', () => {
    test('shuts the way out: a dead proxy, no way round it, 127.0.0.1 let through', () => {
        const prefs = profilePrefs(4321, false);
        expect(prefs['network.proxy.type']).toBe(1);
        expect(prefs['network.proxy.http_port']).toBe(4321);
        expect(prefs['network.proxy.ssl_port']).toBe(4321);
        expect(prefs['network.proxy.no_proxies_on']).toBe('127.0.0.1');
        expect(prefs['network.proxy.failover_direct']).toBe(false);
        expect(prefs['network.proxy.allow_bypass']).toBe(false);
        expect(prefs['media.peerconnection.enabled']).toBe(false);
        expect(prefs['app.update.disabledForTesting']).toBe(true);
    });

    test('a phone is a coarse pointer with touch events, a desktop a mouse that hovers', () => {
        const phone = profilePrefs(1, true);
        const desktop = profilePrefs(1, false);
        expect(phone['ui.primaryPointerCapabilities']).toBe(1);
        expect(desktop['ui.primaryPointerCapabilities']).toBe(6);
        expect(phone['dom.w3c_touch_events.legacy_apis.enabled']).toBe(true);
        expect(desktop['dom.w3c_touch_events.enabled']).toBe(0);
        expect(userJs({ 'a.b': true, c: 'd' })).toBe('user_pref("a.b", true);\nuser_pref("c", "d");\n');
    });
});

describe('assertTouch', () => {
    const phone = { name: 'phone', width: 412, height: 780, touch: true };
    const page = { width: 412, height: 780, touch: true, noHover: true, events: true };

    test('takes a phone page', () => {
        expect(() => assertTouch(page, phone)).not.toThrow();
    });

    test('stops on a page that is still a mouse page, and on the wrong size', () => {
        for (const wrong of [{ touch: false }, { noHover: false }, { events: false }, { width: 413 }]) {
            expect(() => assertTouch({ ...page, ...wrong }, phone)).toThrow(/not the asked screen/);
        }
    });

    test('stops on a desktop page that is a phone', () => {
        expect(() => assertTouch(page, { ...phone, touch: false })).toThrow(/touch, noHover, events/);
    });
});

describe('waitingUpdate', () => {
    let root;
    beforeEach(() => (root = mkdtempSync(join(tmpdir(), 'replay-lab-'))));
    afterEach(() => rmSync(root, { recursive: true, force: true }));

    const status = (text) => {
        const dir = join(root, 'Mozilla-abc', 'updates', 'HASH', 'updates', '0');
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'update.status'), text);
        return join(dir, 'update.status');
    };

    test('finds an update waiting to be applied, and no other', () => {
        expect(waitingUpdate(root)).toBeNull();
        status('succeeded\n');
        expect(waitingUpdate(root)).toBeNull();
        const file = status('pending\n');
        expect(waitingUpdate(root)).toBe(file);
        expect(waitingUpdate(join(root, 'none'))).toBeNull();
    });
});

describe('addressesInLog', () => {
    const socket = (text) => `[Parent 1: Socket Thread]: D/nsSocketTransport ${text}`;

    test('gives the port the connection went to: the proxy’s when there is one', () => {
        const log = [
            socket(
                'nsSocketTransport::Init [this=a1 host=example.com:443 origin=example.com:443 proxy=127.0.0.1:5000]'
            ),
            socket('nsSocketTransport::Init [this=a2 host=127.0.0.1:6000 origin=127.0.0.1:6000 proxy=:0]'),
            socket('nsSocketTransport::SendStatus [this=a1 status=4b0007]'),
            socket('  trying address: 127.0.0.1'),
            socket('nsSocketTransport::SendStatus [this=a2 status=4b0007]'),
            '[Parent 1: Main Thread]: D/nsSocketTransport STS dispatch [1]',
            socket('  trying address: 127.0.0.1'),
            socket('  trying address: 192.0.2.1'),
        ].join('\n');
        expect(addressesInLog(log)).toEqual([
            'TCP_CONNECT_ATTEMPT 127.0.0.1:5000',
            'TCP_CONNECT_ATTEMPT 127.0.0.1:6000',
            'TCP_CONNECT_ATTEMPT 192.0.2.1:6000',
        ]);
    });

    test('lists a name asked of the resolver and any UDP socket, not this computer’s own names', () => {
        const log = [
            'D/nsHostResolver Resolving host [localhost]<> type 0.',
            'D/nsHostResolver Resolving host [127.0.0.1]<> type 0.',
            'D/nsHostResolver Resolving host [printer.local]<> type 0.',
            'D/UDPSocket nsUDPSocket::Init [port=5353]',
        ].join('\n');
        expect(addressesInLog(log)).toEqual([
            'DNS_LOOKUP printer.local',
            'UDP_SOCKET UDPSocket nsUDPSocket::Init [port=5353]',
        ]);
    });

    test('an empty log lists nothing', () => {
        expect(addressesInLog('')).toEqual([]);
    });
});
