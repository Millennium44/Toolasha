/**
 * Turning the Guild XP tracker setting back on mid-session seeds one sample from the live character data. The
 * data manager keeps that object's guild and member XP current, but its `currentTimestamp` stays the login's.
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
}));
vi.mock('../../core/data-manager.js', () => ({ default: dataManagerMock }));
const settings = vi.hoisted(() => ({ guildXPTracker: true, listeners: [] }));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => (key in settings ? settings[key] : true),
        onSettingChange: (key, callback) => {
            settings.listeners.push({ key, callback });
            return () => {
                settings.listeners = settings.listeners.filter((entry) => entry.callback !== callback);
            };
        },
    },
}));
vi.mock('../../utils/performance-monitor.js', () => ({ default: { startSpan: () => () => {} } }));

import { guildXPTracker } from './guild-xp-tracker.js';

const HOUR = 60 * 60 * 1000;
const LOGIN = Date.parse('2026-01-01T00:00:00Z');

const flush = async () => {
    for (const chain of guildXPTracker._saveChains.values()) await chain;
};
const flipSetting = async (value) => {
    settings.guildXPTracker = value;
    for (const entry of settings.listeners.filter((e) => e.key === 'guildXPTracker')) await entry.callback(value);
};
const ascending = (series) => series.every((sample, i) => i === 0 || sample.t > series[i - 1].t);
const neverDrops = (series) => series.every((sample, i) => i === 0 || sample.xp >= series[i - 1].xp);

describe('the sample seeded when XP tracking is switched back on', () => {
    beforeEach(() => {
        // Only the clock: the background-work queue the load runs on keeps its real timers
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date(LOGIN));
        storageMock.store.clear();
        settings.guildXPTracker = true;
        settings.listeners = [];
        guildXPTracker.disable();
        guildXPTracker._loadsPending = 0;
        guildXPTracker.ready = null;
    });

    afterEach(() => {
        guildXPTracker.disable();
        dataManagerMock.characterData = null;
        settings.guildXPTracker = true;
        vi.useRealTimers();
    });

    test('is dated now, so a session of earlier samples keeps its order and its rates', async () => {
        // Two members, one of them idle (the same XP throughout), and a guild that earns all session
        const login = {
            currentTimestamp: new Date(LOGIN).toISOString(),
            guild: { id: 7, name: 'Milky', experience: 1000, createdAt: 0 },
            guildCharacterMap: {
                101: { guildID: 7, guildExperience: 5 },
                102: { guildID: 7, guildExperience: 40 },
            },
            guildSharableCharacterMap: { 101: { name: 'Ada' }, 102: { name: 'Bo' } },
        };
        await guildXPTracker.initialize();
        dataManagerMock.characterData = login;
        await guildXPTracker._onCharacterInit(login);

        // The data manager replaces these on the same object as each message arrives
        const tick = async (hours, guildXP, adaXP) => {
            vi.setSystemTime(new Date(LOGIN + hours * HOUR));
            login.guild = { ...login.guild, experience: guildXP };
            login.guildCharacterMap = {
                101: { guildID: 7, guildExperience: adaXP },
                102: { guildID: 7, guildExperience: 40 },
            };
            await guildXPTracker._onGuildUpdated({ guild: login.guild });
            await guildXPTracker._onMembersUpdated({
                guildCharacterMap: login.guildCharacterMap,
                guildSharableCharacterMap: login.guildSharableCharacterMap,
            });
        };
        await tick(1, 2000, 20);
        await tick(2, 3000, 30);
        await flush();

        await flipSetting(false);
        // Earned while tracking was off: the live object moves, the histories do not
        vi.setSystemTime(new Date(LOGIN + 3 * HOUR));
        login.guild = { ...login.guild, experience: 4000 };
        login.guildCharacterMap = {
            101: { guildID: 7, guildExperience: 50 },
            102: { guildID: 7, guildExperience: 40 },
        };
        await guildXPTracker._onGuildUpdated({ guild: login.guild });
        // Member XP only moves with a roster message, which the tracker sees whatever the setting says
        await guildXPTracker._onMembersUpdated({
            guildCharacterMap: login.guildCharacterMap,
            guildSharableCharacterMap: login.guildSharableCharacterMap,
        });
        vi.setSystemTime(new Date(LOGIN + 4 * HOUR));
        await flipSetting(true);
        await flush();

        const guild = guildXPTracker.guildXPHistory.Milky;
        expect(guild.map((s) => s.xp)).toEqual([1000, 2000, 3000, 4000]);
        expect(guild[guild.length - 1].t).toBe(LOGIN + 4 * HOUR);
        expect(ascending(guild)).toBe(true);

        const ada = guildXPTracker.getMemberSeries('101');
        expect(ada.map((s) => s.xp)).toEqual([5, 20, 30, 50]);
        expect(ascending(ada)).toBe(true);
        // Dated when the roster carried it (hour 3), not when the setting came on (hour 4)
        expect(ada[ada.length - 1].t).toBe(LOGIN + 3 * HOUR);
        expect(guildXPTracker.getMemberStats('101').lastXPH).toBeCloseTo(20);

        // The next roster, two hours after the one seeded from: 10 XP over 2 h, not over the 1 h since the switch
        vi.setSystemTime(new Date(LOGIN + 5 * HOUR));
        await guildXPTracker._onMembersUpdated({
            guildCharacterMap: {
                101: { guildID: 7, guildExperience: 60 },
                102: { guildID: 7, guildExperience: 40 },
            },
            guildSharableCharacterMap: login.guildSharableCharacterMap,
        });
        await flush();
        expect(guildXPTracker.getMemberStats('101').lastXPH).toBeCloseTo(5);

        // What was saved reads the same way after a reload
        const savedGuild = storageMock.store.get('guildXP_Milky').Milky;
        const savedAda = storageMock.store.get('memberXP_7')[101];
        expect(savedGuild.find((s) => s.t === LOGIN).xp).toBe(1000);
        expect(savedAda.find((s) => s.t === LOGIN).xp).toBe(5);
        expect(ascending(savedGuild) && neverDrops(savedGuild)).toBe(true);
        expect(ascending(savedAda) && neverDrops(savedAda)).toBe(true);
    });

    test('leaves the members unseeded when no roster time is known, and still seeds the guild', async () => {
        const login = {
            currentTimestamp: new Date(LOGIN).toISOString(),
            guild: { id: 7, name: 'Milky', experience: 1000, createdAt: 0 },
            guildCharacterMap: { 101: { guildID: 7, guildExperience: 5 } },
            guildSharableCharacterMap: { 101: { name: 'Ada' } },
        };
        settings.guildXPTracker = false;
        await guildXPTracker.initialize();
        dataManagerMock.characterData = login;
        await guildXPTracker._onCharacterInit(login);
        guildXPTracker.memberMetaAt = null;

        vi.setSystemTime(new Date(LOGIN + 4 * HOUR));
        await flipSetting(true);
        await flush();

        expect(guildXPTracker.guildXPHistory.Milky).toEqual([{ t: LOGIN + 4 * HOUR, xp: 1000 }]);
        expect(guildXPTracker.getMemberSeries('101')).toEqual([]);
    });

    test('a member already sampled at the roster time is not sampled again behind it', async () => {
        const login = {
            currentTimestamp: new Date(LOGIN).toISOString(),
            guild: { id: 7, name: 'Milky', experience: 1000, createdAt: 0 },
            guildCharacterMap: { 101: { guildID: 7, guildExperience: 5 } },
            guildSharableCharacterMap: { 101: { name: 'Ada' } },
        };
        await guildXPTracker.initialize();
        dataManagerMock.characterData = login;
        await guildXPTracker._onCharacterInit(login);
        await flush();

        await flipSetting(false);
        vi.setSystemTime(new Date(LOGIN + 4 * HOUR));
        await flipSetting(true);
        await flush();

        expect(guildXPTracker.getMemberSeries('101')).toEqual([{ t: LOGIN, xp: 5 }]);
    });
});
