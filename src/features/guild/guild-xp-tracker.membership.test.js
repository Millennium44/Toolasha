/**
 * The roster through the tracker's own handlers. Leaving and founding a guild use the captured messages. A join,
 * a leave and a rename of a guild-mate were never captured: those rosters are built on the assumption that each
 * message restates the whole roster.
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
import {
    buildGuildLeftUpdated,
    buildGuildLeftCharacters,
    buildGuildCreatedUpdated,
    buildGuildCreatedCharacters,
    FIXTURE_NEW_GUILD_NAME,
    FIXTURE_OWN_CHARACTER_ID,
} from '../../__fixtures__/wire/guild.js';
import { buildGuildMember } from '../../__fixtures__/wire/guild-members.js';

const HOUR = 60 * 60 * 1000;
const LOGIN = Date.parse('2026-01-01T00:00:00Z');

/** The roster rows the tile and panel draw, built the way `rosterSnapshot` builds them */
const rosterRows = () => {
    const meta = {};
    for (const member of guildXPTracker.getMemberList()) meta[member.characterID] = member;
    return buildRoster({ series: guildXPTracker.getAllMemberSeries(), meta, now: Date.now() });
};

/** A roster message holding these members, each as the game sends a guild character */
const roster = (members, at) => {
    const made = buildGuildCreatedCharacters({ currentTimestamp: new Date(at).toISOString() });
    const base = made.guildCharacterMap[FIXTURE_OWN_CHARACTER_ID];
    const shared = made.guildSharableCharacterMap[FIXTURE_OWN_CHARACTER_ID];
    return {
        ...made,
        guildCharacterMap: Object.fromEntries(
            members.map(([id, , xp]) => [
                id,
                { ...base, ...buildGuildMember({ characterID: id }), characterID: id, guildExperience: xp },
            ])
        ),
        guildSharableCharacterMap: Object.fromEntries(members.map(([id, name]) => [id, { ...shared, name }])),
    };
};
const login = (members, at) => {
    const { guild } = buildGuildCreatedUpdated();
    const { guildCharacterMap, guildSharableCharacterMap, currentTimestamp } = roster(members, at);
    return { currentTimestamp, guild, guildCharacterMap, guildSharableCharacterMap };
};
const names = () =>
    rosterRows()
        .map((row) => row.name)
        .sort();

describe('the roster as the membership changes', () => {
    beforeEach(async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date(LOGIN));
        storageMock.store.clear();
        guildXPTracker.disable();
        guildXPTracker._loadsPending = 0;
        guildXPTracker.ready = null;
        await guildXPTracker._onCharacterInit(
            login(
                [
                    [1, 'Ann', 100],
                    [2, 'Bob', 200],
                    [3, 'Cat', 300],
                ],
                LOGIN
            )
        );
    });

    afterEach(() => {
        guildXPTracker.disable();
        vi.useRealTimers();
    });

    const later = async (hours, members) => {
        vi.setSystemTime(new Date(LOGIN + hours * HOUR));
        await guildXPTracker._onMembersUpdated(roster(members, Date.now()));
    };

    test('a join, a leave and a rename are each shown under the current names, the rate following the id', async () => {
        await later(1, [
            [1, 'Ann', 150],
            [2, 'Bob', 260],
            [3, 'Cat', 300],
            [4, 'Dee', 0],
        ]);
        expect(names()).toEqual(['Ann', 'Bob', 'Cat', 'Dee']);
        expect(rosterRows().find((row) => row.name === 'Dee').delta7d).toBeNull();

        await later(2, [
            [1, 'Annie', 200],
            [3, 'Cat', 300],
            [4, 'Dee', 10],
        ]);
        expect(names()).toEqual(['Annie', 'Cat', 'Dee']);
        expect(rosterRows().find((row) => row.name === 'Annie').delta7d).toBe(100);
    });

    test('leaving and founding another guild carries nothing of the old roster over', async () => {
        await guildXPTracker._onMembersUpdated(buildGuildLeftCharacters());
        await guildXPTracker._onGuildUpdated(buildGuildLeftUpdated());
        expect(names()).toEqual([]);

        await guildXPTracker._onGuildUpdated(buildGuildCreatedUpdated());
        await guildXPTracker._onMembersUpdated(buildGuildCreatedCharacters());
        expect(guildXPTracker.getOwnGuildName()).toBe(FIXTURE_NEW_GUILD_NAME);
        expect(names()).toEqual(['FixtureFounder']);
        expect(Object.keys(guildXPTracker.getAllMemberSeries())).toEqual([String(FIXTURE_OWN_CHARACTER_ID)]);
    });
});
