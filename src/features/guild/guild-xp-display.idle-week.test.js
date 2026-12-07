/** @vitest-environment happy-dom */

/**
 * The "Last 7 days" line under the Overview's idle list: counts, the no-checks line, the hover, and the setting.
 * Fixtures are the roster shape the tracker reads (not captured wire).
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const game = vi.hoisted(() => ({
    settings: {},
    observers: {},
    members: [],
    db: new Map(),
    guildId: 'g1',
}));

vi.mock('../../utils/panel-geometry.js', () => ({
    saveCollapsed: async () => {},
    wasCollapsed: async () => false,
}));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key, fallback) => (key in game.settings ? game.settings[key] : fallback),
        getSettingValue: (key, fallback) => fallback,
    },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: (id, classNames, callback) => {
            for (const name of [].concat(classNames)) game.observers[name] = callback;
            return () => {};
        },
    },
}));
vi.mock('../../core/websocket.js', () => ({ default: { on: () => {}, off: () => {} } }));
vi.mock('../../core/data-manager.js', () => ({ default: { getCurrentCharacterName: () => null } }));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key, _s, fallback) => fallback,
        tryGet: async (key) =>
            game.db.has(key)
                ? { found: true, value: structuredClone(game.db.get(key)) }
                : { found: false, value: null },
        set: async (key, value) => {
            game.db.set(key, structuredClone(value));
            return true;
        },
    },
}));
vi.mock('../chat/chat-profile-link.js', () => ({
    markAsProfileLink: (el, name) => {
        el.dataset.profileLink = name;
        return true;
    },
}));
vi.mock('../../utils/timer-registry.js', () => ({
    createTimerRegistry: () => ({ registerInterval: () => {}, registerTimeout: () => {}, clearAll: () => {} }),
}));
vi.mock('./guild-xp-tracker.js', () => ({
    guildXPTracker: {
        getMemberList: () => game.members,
        getOwnGuildName: () => 'Milky Way',
        getOwnGuildID: () => game.guildId,
        getGuildStats: () => ({ lastHourXPH: 0, lastXPH: 0, lastDayXPH: 0, chart: [] }),
        getTimeToLevel: () => null,
        getNextMemberSlotETA: () => null,
    },
}));

const MIN = 60 * 1000;
const MONDAY = Date.UTC(2026, 10, 30);
const { default: displayModule } = await import('./guild-xp-display.js');
const { idleWeekKey, bucketOf, mergeIdleWeeks, noteServerTime, resetIdleWeekState, recordIdleCheck } =
    await import('./guild-idle-week.js');

const grid = () => {
    document.body.innerHTML = '<div class="GuildPanel_dataGrid__x"></div>';
    return document.body.firstElementChild;
};
const seed = (entries) => {
    game.db.set(idleWeekKey('g1'), mergeIdleWeeks({ buckets: entries }, null));
};
const draw = async (el) => {
    game.observers['GuildPanel_dataGrid'](el);
    await vi.waitFor(() => expect(el.querySelector('[data-idle-week]')?.textContent).not.toBe(''));
    return el.querySelector('[data-idle-week]');
};

beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(MONDAY + 3 * 24 * 60 * MIN);
    resetIdleWeekState();
    game.settings = {};
    game.db.clear();
    game.guildId = 'g1';
    game.members = [
        { characterID: '1', name: 'Ada', actionType: '' },
        { characterID: '2', name: 'Bo', actionType: 'combat' },
    ];
    displayModule.initialize();
});
afterEach(() => {
    displayModule.cleanup();
    vi.useRealTimers();
});

describe('the Last 7 days line', () => {
    test('lists members idle at least once with their counts, and explains itself on hover', async () => {
        const b = bucketOf(MONDAY + 24 * 60 * MIN);
        seed({
            [b]: { s: ['1', '2'], i: ['1'] },
            [b + 1]: { s: ['1', '2'], i: ['1', '2'] },
            [b + 2]: { s: ['1', '2'], i: [] },
        });
        const line = await draw(grid());
        expect(line.textContent).toContain('Last 7 days · 3 checks');
        // One row per member, its cells in order: name, count, bar, last idle
        const rows = [...line.querySelectorAll('[data-idle-row]')].map((who) => {
            const count = who.nextElementSibling;
            const bar = count.nextElementSibling;
            return [
                who.textContent,
                count.textContent,
                bar.firstElementChild.style.width,
                bar.nextElementSibling.textContent,
            ];
        });
        expect(rows.map((row) => row.slice(0, 3))).toEqual([
            ['Ada', '2 / 3', '67%'],
            ['Bo', '1 / 3', '33%'],
        ]);
        expect(rows[0][3]).not.toBe('');
        expect(line.title).toContain('last 7 days');
        expect(line.title).toContain('not continuously');
    });

    test('a long list splits into two tables, left half first; a short one stays one table', async () => {
        const ids = ['1', '2', '3', '4', '5'];
        game.members = ids.map((id) => ({ characterID: id, name: `M${id}`, actionType: '' }));
        // Idle counts 5..1 so the order is M1..M5
        const b = bucketOf(MONDAY + 24 * 60 * MIN);
        const buckets = {};
        for (let k = 0; k < 5; k++) buckets[b + k] = { s: ids, i: ids.slice(0, 5 - k) };
        seed(buckets);
        const line = await draw(grid());
        const tables = [...line.querySelectorAll('[data-idle-week-table]')].map((t) =>
            [...t.querySelectorAll('[data-idle-row]')].map((el) => el.textContent)
        );
        expect(tables).toEqual([
            ['M1', 'M2', 'M3'],
            ['M4', 'M5'],
        ]);
        // Side by side: the columns stay a flex row, also after the Last 7 days fold is closed and opened again
        const columns = line.querySelector('[data-idle-week-columns]');
        expect(columns.style.display).toBe('flex');
        const head = line.querySelector('[data-fold-key="idleWeek"]');
        head.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        expect(columns.style.display).toBe('none');
        head.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        expect(columns.style.display).toBe('flex');
    });

    test('each listed name opens the member profile', async () => {
        const b = bucketOf(MONDAY + 24 * 60 * MIN);
        seed({ [b]: { s: ['1', '2'], i: ['1', '2'] } });
        const line = await draw(grid());
        const links = [...line.querySelectorAll('[data-profile-link]')].map((el) => [
            el.textContent,
            el.dataset.profileLink,
        ]);
        expect(links).toEqual([
            ['Ada', 'Ada'],
            ['Bo', 'Bo'],
        ]);
    });

    test('the list is height-capped like the idle list above it', async () => {
        const line = await draw(grid());
        expect(line.getAttribute('style')).toContain('max-height: 240px');
        expect(line.getAttribute('style')).toContain('overflow-y: auto');
    });

    test('the week is picked on the server-corrected clock', async () => {
        // This device says Sunday 23:00 UTC; the server says Monday 00:30, so a Monday check belongs to this week
        vi.setSystemTime(MONDAY - 60 * MIN);
        noteServerTime(new Date(MONDAY + 30 * MIN).toISOString());
        seed({ [bucketOf(MONDAY + 10 * MIN)]: { s: ['1'], i: ['1'] } });
        const line = await draw(grid());
        expect(line.textContent).toContain('Last 7 days · 1 check');
    });

    test('a check committed after the draw redraws the block (the write is debounced)', async () => {
        const el = grid();
        el.className = 'GuildPanel_dataGrid__x';
        const line = await draw(el);
        expect(line.textContent).toBe('Last 7 days: no idle checks yet.');
        await recordIdleCheck({
            guildId: 'g1',
            guildCharacterMap: { 1: { guildID: 'g1' }, 2: { guildID: 'g1' } },
            sharableMap: { 1: { name: 'Ada', actionType: '' }, 2: { name: 'Bo', actionType: 'combat' } },
        });
        await vi.waitFor(() => expect(el.querySelector('[data-idle-week] [data-idle-row]')?.textContent).toBe('Ada'));
    });

    test('no checks this week says so in one line', async () => {
        const line = await draw(grid());
        expect(line.textContent).toBe('Last 7 days: no idle checks yet.');
    });

    test('checks with nobody idle say so, and never-idle members are not listed', async () => {
        seed({ [bucketOf(MONDAY + 60 * MIN)]: { s: ['1', '2'], i: [] } });
        const line = await draw(grid());
        expect(line.textContent).toContain('Nobody was idle.');
        expect(line.textContent).not.toContain('Ada');
    });

    test('the setting off: no line, and nothing is read', async () => {
        game.settings = { guildIdleWeek: false };
        const el = grid();
        game.observers['GuildPanel_dataGrid'](el);
        await Promise.resolve();
        expect(el.textContent).toContain('Idle members');
        expect(el.querySelector('[data-idle-week]')).toBeNull();
    });

    test('a redraw during the read leaves one line, and a guild switch during it leaves none', async () => {
        seed({ [bucketOf(MONDAY + 60 * MIN)]: { s: ['1'], i: ['1'] } });
        const el = grid();
        game.observers['GuildPanel_dataGrid'](el);
        game.observers['GuildPanel_dataGrid'](el);
        await vi.waitFor(() => expect(el.querySelector('[data-idle-week]').textContent).not.toBe(''));
        expect(el.querySelectorAll('[data-idle-week]')).toHaveLength(1);

        const other = grid();
        game.observers['GuildPanel_dataGrid'](other);
        game.guildId = 'g2';
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(other.querySelector('[data-idle-week]').textContent).toBe('');
    });
});
