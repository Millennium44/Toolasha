/** @vitest-environment happy-dom
 *
 * Whether the Account panel draws.
 *
 * The arithmetic is tested in `account-data.test.js`; what cannot be tested
 * there is that every section survives the data it is given. The panel catches
 * a failing draw and says so in place of the body, so the assertion that earns
 * its keep is that it never had to.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const store = vi.hoisted(() => ({ data: {} }));
const state = vi.hoisted(() => ({
    account: null,
    full: null,
    hidden: new Set(),
    failWrite: false,
    liveFacts: null,
    opened: [],
}));

vi.mock('../../core/config.js', () => ({ default: { Z_FLOATING_PANEL: 1100, getSetting: () => true } }));
vi.mock('../../core/storage.js', () => ({
    default: {
        ready: Promise.resolve(true),
        getJSON: async (key, _name, fallback) => store.data[key] ?? fallback,
        setJSON: async (key, value) => {
            store.data[key] = value;
        },
    },
}));
// The live half of the "Needs attention" section. Mocked rather than let
// through because the real module reaches the enhancement tracker, the notice
// log and the undercut watcher on import, none of which this panel is about.
vi.mock('../briefing/session-briefing.js', () => ({
    collectFacts: () => state.liveFacts,
    OPENERS: { tasks: () => state.opened.push('tasks') },
}));
vi.mock('./account-data.js', async () => {
    const actual = await vi.importActual('./account-data.js');
    return {
        ...actual,
        // Grouped by mode the way `readAccount` does, from the characters the test left, unless it set its own
        cachedAccount: () => withGroups(state.account),
        // What a real read would give after the hidden record changed
        refreshAccount: () => {
            if (state.full) {
                state.account = {
                    ...state.full,
                    characters: state.full.characters.filter((c) => !state.hidden.has(c.id)),
                    hiddenCount: state.hidden.size,
                };
                delete state.account.modeGroups;
            }
            return Promise.resolve(state.account);
        },
    };
});
vi.mock('../../utils/hidden-characters.js', () => ({
    hideCharacter: vi.fn(async (id) => {
        if (state.failWrite) return false;
        state.hidden.add(String(id));
        return true;
    }),
    showAllCharacters: vi.fn(async () => {
        if (state.failWrite) return false;
        state.hidden.clear();
        return true;
    }),
}));

const { accountPanel, registerAccountRow } = await import('./account-panel.js');
const { groupByMode } = await import('./account-data.js');

/**
 * The account with its mode groups, built from its characters and series as `readAccount` builds them.
 * @param {Object|null} account - What the test set up
 * @returns {Object|null}
 */
function withGroups(account) {
    if (!account || account.modeGroups) return account;
    const series = account.series || {};
    const shown = {};
    for (const character of account.characters) shown[character.id] = series[character.id] || [];
    return { ...account, modeGroups: groupByMode(account.characters, shown, account.at) };
}
const { registeredRows } = await import('../../utils/overlay-rows.js');

const NOW = 1_700_000_000_000;
const HOUR = 60 * 60 * 1000;

/**
 * An account with two characters, one of them idle.
 * @returns {Object}
 */
function sampleAccount() {
    return {
        at: NOW,
        currentId: 'a',
        characters: [
            {
                id: 'a',
                name: 'Main',
                named: true,
                networth: 1_000_000,
                networthAt: NOW - HOUR,
                lastSeen: NOW - HOUR,
                points: 5,
                queue: { state: 'busy', remainingSeconds: 3600, stale: false, ageMs: HOUR },
                isCurrent: true,
                mode: 'standard',
                modeGroup: 'standard',
            },
            {
                id: 'b',
                name: 'Alt',
                named: true,
                networth: 250_000,
                networthAt: NOW - 5 * HOUR,
                lastSeen: NOW - 5 * HOUR,
                points: 3,
                queue: { state: 'idle', remainingSeconds: 0, stale: false, ageMs: 5 * HOUR },
                isCurrent: false,
                mode: 'standard',
                modeGroup: 'standard',
            },
        ],
        series: {
            a: Array.from({ length: 10 }, (_, i) => ({ t: NOW - (9 - i) * HOUR, total: 775_000 + i * 25_000 })),
            b: [{ t: NOW - 10 * HOUR, total: 250_000 }],
        },
        briefings: {
            b: { characterId: 'b', characterName: 'Alt', at: NOW - 5 * HOUR, facts: { tasksReady: 4 } },
        },
    };
}

const text = () => accountPanel.panel?.textContent || '';

/**
 * The rows of the "Needs attention" card, in the order they are drawn.
 * @returns {Array<string>} Each row's text
 */
function attentionRows() {
    const card = [...(accountPanel.panel?.querySelectorAll('div') || [])].find(
        (node) => node.firstElementChild?.textContent === 'Needs attention'
    );
    return [...(card?.children || [])].map((node) => node.textContent);
}

beforeEach(() => {
    store.data = {};
    state.account = sampleAccount();
    state.full = null;
    state.hidden = new Set();
    state.failWrite = false;
    state.liveFacts = {};
    state.opened = [];
});

afterEach(() => {
    accountPanel.hide({ remember: false });
});

describe('drawing the account', () => {
    test('every section draws', () => {
        accountPanel.show({ remember: false });

        expect(text()).not.toContain('could not be drawn');
        expect(text()).toContain('Networth by game mode');
        expect(text()).toContain('Characters');
    });

    test('the total is the sum of the last known figures', () => {
        accountPanel.show({ remember: false });

        expect(text()).toContain('Standard (2 of 2 characters)');
        expect(text()).toContain('1.25M');
    });

    test('a newly recorded character’s balance is not drawn as growth', () => {
        // a flat at 100 for days; b (500) first recorded 12 h ago, so the account steps 100 -> 600
        state.account.characters[0].networth = 100;
        state.account.characters[1].networth = 500;
        state.account.series = {
            a: [
                { t: NOW - 48 * HOUR, total: 100 },
                { t: NOW, total: 100 },
            ],
            b: [{ t: NOW - 12 * HOUR, total: 500 }],
        };
        accountPanel.show({ remember: false });

        expect(text()).not.toContain('+500');
        expect(text()).toContain('Last 24h (over');
        expect(text()).toContain('Not enough history for a trend yet.');
    });

    test('the change rows show the precomputed full-history figures, not ones recomputed from the chart series', () => {
        state.account = withGroups(state.account);
        state.account.modeGroups[0].changes = {
            day: { delta: 24_000, percent: 2.4, from: 1_000_000, to: 1_024_000, spanMs: 24 * HOUR },
            week: { delta: 168_000, percent: 16.8, from: 1_000_000, to: 1_168_000, spanMs: 7 * 24 * HOUR },
        };
        accountPanel.show({ remember: false });

        expect(text()).toContain('+24.00K');
        expect(text()).toContain('+168.00K');
    });

    test('a busy queue with an untimed fight reads as a lower bound', () => {
        state.account.characters[0].queue = {
            state: 'busy',
            remainingSeconds: 600,
            stale: false,
            ageMs: HOUR,
            atLeast: true,
        };
        accountPanel.show({ remember: false });
        expect(text()).toContain('Busy ≥ 10m');
    });

    test('an alt whose queue has run out reads as idle', () => {
        accountPanel.show({ remember: false });
        expect(text()).toContain('Idle');
    });

    test('an alt whose enhancing is past its estimate says on hover how much longer it can run', () => {
        const queue = { state: 'overdue', remainingSeconds: null, longestLeft: 5 * 3600, stale: false, ageMs: HOUR };
        state.account.characters[1].queue = queue;
        accountPanel.show({ remember: false });
        const badge = [...document.querySelectorAll('[title]')].find((el) => el.textContent === 'Past estimate');
        expect(badge.title).toMatch(/up to 5h.* more/);
    });

    test("an alt past an enhancing run's likely end reads as probably done", () => {
        state.account.characters[1].queue = { ...state.account.characters[1].queue, probably: true };
        accountPanel.show({ remember: false });
        expect(text()).toContain('Probably done');
    });

    test('an alt stopped by the offline hour cap reads as at the offline limit, not idle', () => {
        state.account.characters[1].queue = { ...state.account.characters[1].queue, offlineCap: true };
        accountPanel.show({ remember: false });
        expect(text()).toContain('Offline limit');
    });

    test('a character with no networth history is counted out of the total, not into it', () => {
        state.account.characters.push({
            id: 'c',
            name: 'Fresh',
            named: false,
            networth: null,
            networthAt: null,
            lastSeen: null,
            points: 0,
            queue: { state: 'unknown', remainingSeconds: null, stale: false, ageMs: null },
            isCurrent: false,
            mode: 'standard',
            modeGroup: 'standard',
        });

        accountPanel.show({ remember: false });

        expect(text()).toContain('Standard (2 of 3 characters)');
        expect(text()).toContain('No queue snapshot');
    });

    test('Standard and Iron Cow get a total each, and nothing adds them together', () => {
        Object.assign(state.account.characters[1], { mode: 'ironcow', modeGroup: 'ironcow' });
        accountPanel.show({ remember: false });

        expect(text()).toContain('Standard (1 of 1 character)');
        expect(text()).toContain('Iron Cow (1 of 1 character)');
        expect(text()).not.toContain('1.25M');
        expect(text()).not.toContain('could not be drawn');
    });

    test('a character of unknown mode is listed apart and summed into nothing', () => {
        Object.assign(state.account.characters[1], { mode: null, modeGroup: 'unknown' });
        accountPanel.show({ remember: false });

        expect(text()).toContain('Standard (1 of 1 character)');
        expect(text()).toContain('Mode unknown (1 character)');
        expect(text()).toContain('Play each of these once to record its game mode.');
        expect(text()).not.toContain('1.25M');
    });

    test('the first frame, before any read has landed, is not an error', () => {
        state.account = null;
        accountPanel.show({ remember: false });

        expect(text()).toContain('Reading the account');
        expect(text()).not.toContain('could not be drawn');
    });
});

describe('the "Needs attention" section', () => {
    test('an alt’s recorded lines are shown under its name, with the age of the record', () => {
        accountPanel.show({ remember: false });

        expect(text()).not.toContain('could not be drawn');
        expect(text()).toContain('Needs attention');
        expect(text()).toContain('Tasks to claim');
        expect(text()).toContain('4 waiting');
        // The age of the snapshot, not of anything recomputed
        expect(text()).toContain('5h');
    });

    test('the character you are logged into is read from the game and marked as now', () => {
        state.liveFacts = { tasksReady: 1 };
        accountPanel.show({ remember: false });

        expect(text()).toContain('Main (here)');
        expect(text()).toContain('1 waiting');
        expect(text()).toContain('now');
    });

    test('a countdown recorded long enough ago to have run out is not shown at all', () => {
        // Recorded five hours ago with an hour of ale left
        state.account.briefings.b.facts = { consumable: { name: 'Ale', secondsLeft: 3600 } };
        state.liveFacts = { tasksReady: 1 };
        accountPanel.show({ remember: false });

        expect(text()).not.toContain('Ale');
        expect(text()).toContain('Nothing needs Alt.');
    });

    test('a countdown that is still running is restated as an instant, never as a duration', () => {
        state.account.briefings.b.facts = { consumable: { name: 'Ale', secondsLeft: 8 * 3600 } };
        accountPanel.show({ remember: false });

        expect(text()).toContain('Ale runs dry at');
        expect(text()).not.toContain('Ale in ');
    });

    test('quiet characters are one row, not a heading each', () => {
        state.account.briefings.b.facts = {};
        accountPanel.show({ remember: false });

        expect(text()).toContain('Nothing needs any of your characters.');
    });

    test('a character nobody has a snapshot for is named as unknown, not as fine', () => {
        state.account.characters.push({
            id: 'c',
            name: 'Fresh',
            named: true,
            networth: null,
            networthAt: null,
            lastSeen: null,
            points: 0,
            queue: { state: 'unknown', remainingSeconds: null, stale: false, ageMs: null },
            isCurrent: false,
        });

        accountPanel.show({ remember: false });

        expect(text()).toContain('No briefing recorded yet for Fresh.');
        expect(text()).not.toContain('Nothing needs Fresh');
    });

    test('the header names who to look at next, and what is worst about them', () => {
        // Alt has a full board that is already wasting; Main only has tasks
        // waiting, which is a reading
        state.account.briefings.b.facts = {
            taskSlots: { ok: true, isFull: true, msUntilWaste: 30 * 60_000, msUntilFull: 0 },
        };
        state.liveFacts = { tasksReady: 1 };

        accountPanel.show({ remember: false });

        expect(text()).toContain('Next: Alt — Task board: Full — tasks are being wasted');
    });

    test('the character you are already on is never the one you are sent to', () => {
        state.account.briefings.b.facts = {};
        state.liveFacts = { tasksReady: 3 };

        accountPanel.show({ remember: false });

        expect(text()).not.toContain('Next:');
    });

    test('the blocks are ordered worst first, not in character order', () => {
        // Main (first in every other list) has the milder problem
        state.account.briefings.b.facts = {
            taskSlots: { ok: true, isFull: true, msUntilWaste: 30 * 60_000, msUntilFull: 0 },
        };
        state.liveFacts = { tasksReady: 1 };

        accountPanel.show({ remember: false });

        // Read off the section's own rows rather than the panel's whole text —
        // every character is named in the networth card above it too
        const rows = attentionRows();
        const alt = rows.findIndex((line) => line.startsWith('Alt'));
        const main = rows.findIndex((line) => line.startsWith('Main (here)'));
        expect(alt).toBeGreaterThanOrEqual(0);
        expect(alt).toBeLessThan(main);
    });

    test('a never-recorded character is not ranked among the rest, however bad they are', () => {
        state.account.characters.push({
            id: 'c',
            name: 'Fresh',
            named: true,
            networth: null,
            networthAt: null,
            lastSeen: null,
            points: 0,
            queue: { state: 'unknown', remainingSeconds: null, stale: false, ageMs: null },
            isCurrent: false,
        });

        accountPanel.show({ remember: false });

        expect(text()).toContain('No briefing recorded yet for Fresh.');
        expect(text()).not.toContain('Next: Fresh');
    });

    test('the section says outright that it only learns anything when you switch here', () => {
        accountPanel.show({ remember: false });
        expect(text()).toContain('playing elsewhere does not update them');
    });

    test('only the current character’s lines are clickable — an alt’s would open your own board', () => {
        state.liveFacts = { tasksReady: 1 };
        accountPanel.show({ remember: false });

        const rows = [...accountPanel.panel.querySelectorAll('div')].filter((node) =>
            node.textContent.startsWith('Tasks to claim')
        );
        const clickable = rows.filter((node) => node.style.cursor === 'pointer');
        expect(clickable).toHaveLength(1);

        clickable[0].click();
        expect(state.opened).toEqual(['tasks']);
    });

    test('a live read that throws leaves the rest of the section standing', () => {
        state.account.briefings.a = { characterId: 'a', at: NOW - HOUR, facts: { tasksReady: 7 } };
        Object.defineProperty(state, 'liveFacts', {
            get() {
                throw new Error('the collector is gone');
            },
            configurable: true,
        });

        accountPanel.show({ remember: false });

        expect(text()).not.toContain('could not be drawn');
        // Fallen back to the current character's own snapshot
        expect(text()).toContain('7 waiting');

        delete state.liveFacts;
        Object.defineProperty(state, 'liveFacts', { value: {}, writable: true, configurable: true });
    });
});

describe('the overlay tile', () => {
    test('it registers with a way to open the panel', () => {
        registerAccountRow();

        const row = registeredRows().find((entry) => entry.key === 'accountView');
        expect(typeof row.onOpen).toBe('function');
    });

    test('it counts the characters that have stopped', () => {
        registerAccountRow();
        const row = registeredRows().find((entry) => entry.key === 'accountView');

        const container = document.createElement('div');
        row.render(container);

        expect(container.textContent).toContain('1 idle');
        expect(container.title).toContain('Alt');
    });

    test('the tile shows one figure per game mode and counts the unknown ones apart', () => {
        Object.assign(state.account.characters[1], { mode: 'ironcow', modeGroup: 'ironcow' });
        state.account.characters.push({
            ...state.account.characters[1],
            id: 'c',
            name: 'Who',
            mode: null,
            modeGroup: 'unknown',
        });
        registerAccountRow();
        const row = registeredRows().find((entry) => entry.key === 'accountView');

        const container = document.createElement('div');
        row.render(container);

        expect(container.textContent).toContain('Std 1.00M');
        expect(container.textContent).toContain('IC 250.00K');
        expect(container.textContent).toContain('1?');
        expect(container.textContent).not.toContain('1.25M');
        expect(container.title).toContain('Mode unknown, not added: 1 character(s)');
    });

    test('characters of unknown mode with no networth history leave it blank', () => {
        for (const character of state.account.characters) {
            Object.assign(character, { mode: null, modeGroup: 'unknown', networth: null, networthAt: null });
        }
        state.account.series = {};
        registerAccountRow();
        const row = registeredRows().find((entry) => entry.key === 'accountView');

        const container = document.createElement('div');
        row.render(container);

        expect(container.textContent).not.toContain('?');
        expect(container.textContent).not.toContain('idle');
    });

    test('it draws nothing rather than a zero when there is no history', () => {
        state.account = { at: NOW, currentId: 'a', characters: [] };
        registerAccountRow();
        const row = registeredRows().find((entry) => entry.key === 'accountView');

        const container = document.createElement('div');
        row.render(container);

        expect(container.textContent).not.toContain('idle');
    });
});

describe('hiding a character', () => {
    const press = async (node) => {
        node.click();
        await new Promise((resolve) => setTimeout(resolve, 0));
    };
    const control = (label) => [...accountPanel.panel.querySelectorAll('a')].find((a) => a.textContent === label);

    beforeEach(() => {
        state.full = sampleAccount();
        accountPanel.show({ remember: false });
    });

    test('the logged-in character has no button, the other has one', () => {
        expect([...accountPanel.panel.querySelectorAll('a')].filter((a) => a.textContent === '✕')).toHaveLength(1);
    });

    test('takes two presses, and "No" hides nothing', async () => {
        await press(control('✕'));
        expect(text()).toContain('Its history is kept');
        await press(control('No'));
        expect(state.hidden.size).toBe(0);
        expect(text()).toContain('Alt');
    });

    test('Yes hides it from the list and the total, which says how many are hidden', async () => {
        await press(control('✕'));
        await press(control('Yes'));

        expect(state.hidden.has('b')).toBe(true);
        expect(text()).not.toContain('Alt');
        expect(text()).toContain('Standard (1 of 1 character)');
        expect(text()).toContain('1 hidden, not counted.');
        expect(text()).toContain('1 hidden · Show');
    });

    test('Show brings everyone back', async () => {
        state.hidden.add('b');
        accountPanel.render?.();
        await press(control('Show'));

        expect(state.hidden.size).toBe(0);
        expect(text()).toContain('Alt');
        expect(text()).not.toContain('hidden ·');
    });

    test('a failed write changes nothing on screen', async () => {
        state.failWrite = true;
        await press(control('✕'));
        await press(control('Yes'));

        expect(text()).toContain('Alt');
        expect(text()).not.toContain('hidden');
    });
});
