/**
 * The ways a character stops being in a guild without a character switch: a login for the same character that
 * names no guild (a reconnect after leaving or being removed while the socket was down), and the leave message.
 */
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const storageMock = vi.hoisted(() => {
    const store = new Map();
    return {
        store,
        tryGet: vi.fn(async (key) =>
            store.has(key) ? { found: true, value: structuredClone(store.get(key)) } : { found: false, value: null }
        ),
        get: vi.fn(async (key, _store, fallback = null) => (store.has(key) ? store.get(key) : fallback)),
        set: vi.fn(async (key, value, _store, _immediate, options) => {
            const stored = store.has(key) ? structuredClone(store.get(key)) : undefined;
            store.set(key, structuredClone(options?.fold ? (options.fold(stored, value) ?? value) : value));
            return true;
        }),
    };
});
vi.mock('../../core/storage.js', () => ({ default: storageMock }));
vi.mock('../../core/websocket.js', () => ({ default: { on: () => {}, off: () => {} } }));
const dataManagerMock = vi.hoisted(() => ({
    on: () => {},
    off: () => {},
    characterData: null,
    getInitClientData: () => null,
    getCurrentCharacterId: () => null,
}));
vi.mock('../../core/data-manager.js', () => ({ default: dataManagerMock }));
const settings = vi.hoisted(() => ({ guildXPTracker: true }));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => (key in settings ? settings[key] : true),
        onSettingChange: () => () => {},
    },
}));
vi.mock('../../utils/performance-monitor.js', () => ({ default: { startSpan: () => () => {} } }));

import { guildXPTracker } from './guild-xp-tracker.js';
import { buildRoster } from './guild-roster-view.js';
import { buildGuildLeftUpdated, buildGuildLeftCharacters } from '../../__fixtures__/wire/guild.js';

const HOUR = 60 * 60 * 1000;
const LOGIN = Date.parse('2026-01-01T00:00:00Z');

const flush = async () => {
    for (const chain of guildXPTracker._saveChains.values()) await chain;
};
const loginIn = (guildId, name, at, members) => ({
    currentTimestamp: new Date(at).toISOString(),
    guild: { id: guildId, name, experience: 1000, level: 12, createdAt: 0, currentWeekStartAt: 'w1' },
    guildCharacterMap: Object.fromEntries(
        members.map(([id, , xp]) => [id, { guildID: guildId, guildExperience: xp, joinTime: 'j' }])
    ),
    guildSharableCharacterMap: Object.fromEntries(members.map(([id, who]) => [id, { name: who, actionType: '' }])),
});
/** The roster rows the tile and panel draw, built the way `rosterSnapshot` builds them */
const rosterRows = () => {
    const meta = {};
    for (const member of guildXPTracker.getMemberList()) meta[member.characterID] = member;
    return buildRoster({ series: guildXPTracker.getAllMemberSeries(), meta, now: Date.now() });
};

describe('a character that is no longer in its guild', () => {
    beforeEach(() => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date(LOGIN));
        storageMock.store.clear();
        settings.guildXPTracker = true;
        guildXPTracker.disable();
        guildXPTracker._loadsPending = 0;
        guildXPTracker.ready = null;
    });

    afterEach(() => {
        guildXPTracker.disable();
        vi.useRealTimers();
    });

    const twoMembers = [
        ['101', 'Ada', 5],
        ['102', 'Bo', 40],
    ];

    /** Log in to guild 7 and record an hour of member XP, so the members have a rate */
    const playInGuild = async () => {
        await guildXPTracker._onCharacterInit(loginIn(7, 'Milky', LOGIN, twoMembers));
        vi.setSystemTime(new Date(LOGIN + HOUR));
        await guildXPTracker._onMembersUpdated({
            guildCharacterMap: {
                101: { guildID: 7, guildExperience: 25 },
                102: { guildID: 7, guildExperience: 40 },
            },
            guildSharableCharacterMap: { 101: { name: 'Ada' }, 102: { name: 'Bo' } },
        });
        await flush();
        expect(rosterRows().map((row) => row.name)).toEqual(['Ada', 'Bo']);
    };

    test('a reconnect that names no guild lets go of the guild, roster and schedule held before it', async () => {
        const names = [];
        const off = guildXPTracker.onOwnGuildChange((name) => names.push(name));
        let metaChanges = 0;
        const offMeta = guildXPTracker.onMetaChanged(() => {
            metaChanges += 1;
        });
        await playInGuild();
        metaChanges = 0;

        // Same character, no teardown in between: the game just sends the login again
        vi.setSystemTime(new Date(LOGIN + 2 * HOUR));
        await guildXPTracker._onCharacterInit({ currentTimestamp: new Date(LOGIN + 2 * HOUR).toISOString() });
        off();
        offMeta();

        expect(guildXPTracker.getOwnGuildName()).toBeNull();
        expect(guildXPTracker.getOwnGuildID()).toBeNull();
        expect(guildXPTracker.getOwnGuildSnapshotID()).toBeNull();
        expect(guildXPTracker.getMemberList()).toEqual([]);
        expect(guildXPTracker.getMemberListAt()).toBeNull();
        expect(guildXPTracker.getCurrentWeekStartAt()).toBeNull();
        expect(guildXPTracker.getNextMemberSlotETA('Milky')).toBeNull();
        expect(names).toEqual(['Milky', null]);
        expect(metaChanges).toBe(1);
        // The guild's saved history is kept for if they go back
        expect(storageMock.store.get('memberXP_7')[101].map((s) => s.xp)).toEqual([5, 25]);
    });

    test('a first login with no guild holds nothing and cancels nothing', async () => {
        const epoch = guildXPTracker._epoch;
        await guildXPTracker._onCharacterInit({ guild: null });
        expect(guildXPTracker._epoch).toBe(epoch);
        expect(guildXPTracker.getOwnGuildName()).toBeNull();
        expect(rosterRows()).toEqual([]);
    });

    test.each([
        [
            'the leave message',
            async () => {
                await guildXPTracker._onGuildUpdated(buildGuildLeftUpdated());
                await guildXPTracker._onMembersUpdated(buildGuildLeftCharacters());
            },
        ],
        [
            'a reconnect that names no guild',
            async () => {
                await guildXPTracker._onCharacterInit({ guild: null });
            },
        ],
    ])('after %s the roster draws nobody from the guild left', async (_name, leave) => {
        await playInGuild();
        await leave();

        // With no roster held the rows fall back to every series in memory, so those must be gone too
        expect(guildXPTracker.getAllMemberSeries()).toEqual({});
        expect(rosterRows()).toEqual([]);
        expect(guildXPTracker.getMemberStats('101').lastXPH).toBe(0);
    });

    test('going back to the same guild picks its saved member history up again', async () => {
        await playInGuild();
        await guildXPTracker._onGuildUpdated(buildGuildLeftUpdated());
        await guildXPTracker._onMembersUpdated(buildGuildLeftCharacters());

        vi.setSystemTime(new Date(LOGIN + 3 * HOUR));
        await guildXPTracker._onGuildUpdated({ guild: { id: 7, name: 'Milky', experience: 1500 } });
        await guildXPTracker._onMembersUpdated({
            guildCharacterMap: {
                101: { guildID: 7, guildExperience: 65 },
                102: { guildID: 7, guildExperience: 40 },
            },
            guildSharableCharacterMap: { 101: { name: 'Ada' }, 102: { name: 'Bo' } },
        });
        await flush();

        expect(guildXPTracker.getMemberSeries('101').map((s) => s.xp)).toEqual([5, 25, 65]);
        expect(storageMock.store.get('memberXP_7')[101].map((s) => s.xp)).toEqual([5, 25, 65]);
        expect(rosterRows().map((row) => row.name)).toEqual(['Ada', 'Bo']);
    });
});
