/** @vitest-environment happy-dom */

/**
 * The guild sign-up block, and the two class names it used to depend on.
 *
 * Not a test of the whole module — the charts and the sortable columns are
 * their own problem. This is about the failure mode that took the trials
 * feature off the screen without a word: an injection hung off a class name
 * nobody has verified against a live client, plus a second unverified class
 * name used as a *precondition* rather than as a place to put something.
 *
 * Both are invisible when they go wrong. Nothing throws, nothing is logged, and
 * the feature simply is not there — which is indistinguishable, from the
 * player's side, from a feature that was never written.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { _resetGameNumberSeparators } from '../../utils/number-parser.js';

const game = vi.hoisted(() => ({
    settings: {},
    observers: {},
    wsHandlers: {},
    members: [],
    meta: {},
    currentWeek: '2026-07-31T00:00:00Z',
    /** panel-geometry's collapsed flags, by key */
    collapsed: {},
}));

vi.mock('../../utils/panel-geometry.js', () => ({
    saveCollapsed: async (key, collapsed) => {
        game.collapsed[key] = Boolean(collapsed);
    },
    wasCollapsed: async (key) => Boolean(game.collapsed[key]),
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
            const names = Array.isArray(classNames) ? classNames : [classNames];
            for (const name of names) game.observers[name] = callback;
            return () => {
                for (const name of names) delete game.observers[name];
            };
        },
    },
}));
vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (type, handler) => {
            game.wsHandlers[type] = handler;
        },
        off: (type) => delete game.wsHandlers[type],
    },
}));
vi.mock('../../core/data-manager.js', () => ({ default: { getCurrentCharacterName: () => null } }));
vi.mock('../../core/storage.js', () => ({
    default: {
        // Resolves a tick late on purpose: the fold preference arrives from
        // IndexedDB after the block has drawn, which is the race under test
        get: async (key, store, fallback) => {
            await Promise.resolve();
            return game.stored?.[key] ?? fallback;
        },
        tryGet: async () => ({ found: false, value: null }),
        set: async (key, value) => {
            (game.stored ??= {})[key] = value;
            return true;
        },
    },
}));
vi.mock('../chat/chat-profile-link.js', () => ({ markAsProfileLink: () => {} }));
vi.mock('../../utils/timer-registry.js', () => ({
    createTimerRegistry: () => ({ registerInterval: () => {}, registerTimeout: () => {}, clearAll: () => {} }),
}));
vi.mock('./guild-xp-tracker.js', () => ({
    guildXPTracker: {
        getMemberList: () => game.members,
        getMemberListAt: () => game.membersAt ?? null,
        getMemberMeta: (id) => game.meta[id] || null,
        getCurrentWeekStartAt: () => game.currentWeek,
        getOwnGuildName: () => 'Milky Way',
        getOwnGuildID: () => 'guild-1',
        getGuildStats: () => game.guildStats ?? { lastHourXPH: 0, lastXPH: 0, lastDayXPH: 0, chart: [] },
        getTimeToLevel: () => game.timeToLevel ?? null,
        getNextMemberSlotETA: () => game.nextSlotETA ?? null,
        getMemberStats: (id) => game.memberStats?.[id] ?? { lastXPH: 0, lastDayXPH: 0 },
        getMemberXP: (id) => game.memberXP?.[id] ?? 0,
        getAllGuildHistories: () => game.guildHistories ?? {},
    },
}));

/**
 * Re-imported per test, not held from module load.
 *
 * The remembered fold lives in two module-level bindings — the boolean and the
 * memoised promise that hydrates it once per page load. Memoising is right for
 * the page (the first render has to have something to await, and a boolean
 * latch left the fold unapplied on every reload), but it means the FIRST test
 * to draw the block fixes the answer for the whole file: a later test that puts
 * `guildTrialSignupsCollapsed: true` in storage gets the earlier test's `false`
 * back, because nothing reads storage a second time. A fresh module per test is
 * a fresh page load, which is what each test is written as.
 */
let guildXPDisplay;

/**
 * A member who has signed up for neither trial this week.
 * @param {string} name - Character name
 * @returns {Object} A member and its meta, registered with the fake tracker
 */
function unsignedMember(name) {
    const characterID = name.toLowerCase();
    const meta = {
        name,
        characterID,
        joinTime: '2026-07-01T00:00:00Z',
        signupWeekStartAt: null,
        signedUpSkillingTrialHrid: '',
        signedUpCombatTrialHrid: '',
    };
    game.members.push({ characterID });
    game.meta[characterID] = meta;
    return meta;
}

/**
 * The trials tab, with or without the two class names in question.
 * @param {Object} [options] - `{container, statusRow}`
 * @returns {Element} The panel root
 */
function buildTab({ container = 'GuildPanel_trialsContent__a', statusRow = true } = {}) {
    document.body.innerHTML = '';

    const panel = document.createElement('div');
    panel.className = 'GuildPanel_guildPanel__z';

    const tab = document.createElement('div');
    tab.className = container;

    if (statusRow) {
        const status = document.createElement('div');
        status.className = 'GuildPanel_eventStatusRow__b';
        status.textContent = 'In progress — 42:15 remaining';
        tab.appendChild(status);
    }

    const card = document.createElement('div');
    card.className = 'GuildPanel_tile__c';
    card.innerHTML =
        '<div class="GuildPanel_tileName__d">Trial Chameleon</div>' +
        '<div class="GuildPanel_tileSummary__e">Lv.140</div>';
    tab.appendChild(card);

    panel.appendChild(tab);
    document.body.appendChild(panel);
    return panel;
}

/** The injected block, if it is there. @returns {Element|null} */
const block = () => document.querySelector('.mwi-trial-signups');

beforeEach(async () => {
    vi.resetModules();
    ({ guildXPDisplay } = await import('./guild-xp-display.js'));
    game.settings = { guildXPDisplay: true, guildTrialSignupDisplay: true };
    game.observers = {};
    game.wsHandlers = {};
    game.members = [];
    game.membersAt = null;
    game.meta = {};
    game.stored = {};
    game.guildStats = { lastHourXPH: 0, lastXPH: 0, lastDayXPH: 0, chart: [] };
    game.timeToLevel = null;
    game.nextSlotETA = null;
    game.memberStats = {};
    game.memberXP = {};
    game.guildHistories = {};
    game.collapsed = {};
    guildXPDisplay.initialized = false;
    guildXPDisplay.unregisterObservers = [];
    document.body.innerHTML = '';
});

afterEach(() => {
    guildXPDisplay.disable();
    document.body.innerHTML = '';
});

describe('folding the Overview blocks', () => {
    function drawOverview() {
        game.settings = { guildXPDisplay: true, guildIdleDisplay: true };
        game.guildStats = { lastHourXPH: 500, lastXPH: 500, lastDayXPH: 400, chart: [] };
        game.members = [{ characterID: 'ada', name: 'Ada', actionType: '', isOnline: true }];
        guildXPDisplay.initialize();
        const grid = buildOverviewGrid();
        game.observers['GuildPanel_dataGrid'](grid);
        return grid;
    }
    const header = (grid, key) => grid.querySelector(`[data-fold-key="${key}"]`);
    const body = (grid, key) => grid.querySelector(`[data-fold-body="${key}"]`);

    test('every Toolasha block has a fold header, and all start open', () => {
        const grid = drawOverview();
        for (const key of ['lastHour', 'lastDay', 'week', 'idle']) {
            expect(header(grid, key)).not.toBeNull();
            expect(body(grid, key).style.display).toBe('');
        }
    });

    test('a click on a header folds its block, shows the summary, and remembers it on this device', () => {
        const grid = drawOverview();
        header(grid, 'lastDay').dispatchEvent(new MouseEvent('click', { bubbles: true }));
        expect(body(grid, 'lastDay').style.display).toBe('none');
        expect(header(grid, 'lastDay').querySelector('[data-fold-summary]').style.display).toBe('');
        expect(header(grid, 'lastDay').textContent).toContain('400');
        expect(game.collapsed['guildOverview:lastDay']).toBe(true);
        // The other blocks are untouched
        expect(body(grid, 'lastHour').style.display).toBe('');

        header(grid, 'lastDay').dispatchEvent(new MouseEvent('click', { bubbles: true }));
        expect(body(grid, 'lastDay').style.display).toBe('');
        expect(game.collapsed['guildOverview:lastDay']).toBe(false);
    });

    test('a folded chart block lets go of its fixed height, and gets it back when opened', () => {
        const grid = drawOverview();
        const block = header(grid, 'week').closest('.GuildPanel_dataBlock__3qVhK');
        expect(block.style.height).toBe('240px');
        header(grid, 'week').dispatchEvent(new MouseEvent('click', { bubbles: true }));
        expect(block.style.height).toBe('auto');
        header(grid, 'week').dispatchEvent(new MouseEvent('click', { bubbles: true }));
        expect(block.style.height).toBe('240px');
    });

    test('a fold remembered from an earlier visit is applied once it has been read', async () => {
        game.collapsed = { 'guildOverview:idle': true };
        const grid = drawOverview();
        // The redraw after the read replaces the blocks, so look them up again
        await vi.waitFor(() =>
            expect(game.observers['GuildPanel_dataGrid'] && body(document, 'idle')?.style.display).toBe('none')
        );
        expect(grid.isConnected).toBe(true);
    });

    test('a fold survives the redraw a guild update causes', () => {
        const grid = drawOverview();
        header(grid, 'week').dispatchEvent(new MouseEvent('click', { bubbles: true }));
        game.observers['GuildPanel_dataGrid'](grid);
        expect(body(grid, 'week').style.display).toBe('none');
    });
});

describe('time to the next guild level', () => {
    const MIN = 60_000;
    test.each([
        [119.5 * MIN, '2 hours'],
        [59.5 * MIN, '1 hour'],
        [359.5 * MIN, '6 hours'],
        [89.5 * MIN, '1 hour 30 minutes'],
        [60 * MIN, '1 hour'],
        [0.5 * MIN, '1 minute'],
        [0, '< 1 minute'],
    ])('%d ms reads "%s"', (ms, text) => {
        game.timeToLevel = ms;
        guildXPDisplay.initialize();
        const grid = buildOverviewGrid();
        const block = grid.querySelector('.GuildPanel_dataBlock__3qVhK');
        game.observers['GuildPanel_dataGrid'](grid);
        expect(block.lastElementChild.textContent).toBe(text);
    });
});

describe('the trial sign-up block', () => {
    test('a remembered fold is applied even though it loads after the first draw', async () => {
        // The production report: the tooltip promises "remembered across
        // reloads", but the async read landed after the block was drawn and
        // nothing re-applied it — every reload came back unfolded
        game.stored = { guildTrialSignupsCollapsed: true };
        unsignedMember('Ada');
        guildXPDisplay.initialize();

        buildTab();
        game.observers['GuildPanel_trialsContent']();

        await vi.waitFor(() => {
            const body = block().children[1];
            expect(body.style.display).toBe('none');
            expect(block().textContent).toContain('▸');
        });
    });

    test('is drawn when the tab is called what it was assumed to be called', () => {
        unsignedMember('Ada');
        guildXPDisplay.initialize();

        buildTab();
        game.observers['GuildPanel_trialsContent']();

        expect(block()).toBeTruthy();
        expect(block().textContent).toContain('Ada');
    });

    test('and when it is called something else entirely', () => {
        // The bug in one line: the tab container has never been verified, and
        // one wrong guess withheld the block with nothing logged anywhere
        unsignedMember('Ada');
        guildXPDisplay.initialize();

        buildTab({ container: 'GuildPanel_whateverTheyCallItNow__q' });
        game.observers['GuildPanel_tileSummary']();

        expect(block()).toBeTruthy();
        expect(block().textContent).toContain('Ada');
    });

    test('a missing status row is a placement problem, not a reason to withhold it', () => {
        // Who has not signed up does not depend on the game drawing a status
        // line above the cards
        unsignedMember('Ada');
        guildXPDisplay.initialize();

        buildTab({ statusRow: false });
        game.observers['GuildPanel_tileSummary']();

        expect(block()).toBeTruthy();

        // Placed above the first card, which is where the status row would have been
        const card = document.querySelector('[class*="GuildPanel_tile__"]');
        expect(block().compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    test('it goes under the status row when there is one', () => {
        unsignedMember('Ada');
        guildXPDisplay.initialize();

        buildTab();
        game.observers['GuildPanel_tileSummary']();

        expect(block().previousElementSibling.className).toContain('GuildPanel_eventStatusRow');
    });

    test('the In Progress tab is not the sign-up sheet’s tab', () => {
        // Reported: the roster appeared over the In Progress tab after the trial
        // advanced a tier — which is precisely when that tab redraws and the
        // observer fires again. Both tabs are trial cards under one panel, so
        // the root finder cannot tell them apart and this has to ask.
        unsignedMember('Ada');
        guildXPDisplay.initialize();

        document.body.innerHTML =
            '<div class="GuildPanel_guildPanel__z"><div class="GuildPanel_inProgress__p">' +
            '<div class="GuildPanel_tile__c"><div class="GuildPanel_tileName__d">Trial Chameleon</div>' +
            '<div class="ProgressBar_text__f">506,273 / 669,500</div></div></div></div>';
        game.observers['GuildPanel_tileSummary']();

        expect(block()).toBeNull();
    });

    test('switching to In Progress takes the block away with it', () => {
        unsignedMember('Ada');
        guildXPDisplay.initialize();

        buildTab();
        game.observers['GuildPanel_tileSummary']();
        expect(block()).toBeTruthy();

        document.body.innerHTML =
            '<div class="GuildPanel_guildPanel__z"><div class="GuildPanel_inProgress__p">' +
            '<div class="GuildPanel_tile__c"><div class="GuildPanel_tileName__d">Trial Chameleon</div>' +
            '<div class="ProgressBar_text__f">506,273 / 669,500</div></div></div></div>';
        game.observers['GuildPanel_tileSummary']();

        expect(block()).toBeNull();
    });

    test('a guild page with no trial cards on it is not drawn into', () => {
        // The members tab is a guild panel too, and the fallback root is the
        // panel — so "is there a card" has to be what decides
        unsignedMember('Ada');
        guildXPDisplay.initialize();

        document.body.innerHTML = '<div class="GuildPanel_guildPanel__z"><table></table></div>';
        game.observers['GuildPanel_tileSummary']();

        expect(block()).toBeNull();
    });

    test('everybody signed up says so rather than drawing an empty list', () => {
        const ada = unsignedMember('Ada');
        ada.signupWeekStartAt = game.currentWeek;
        ada.signedUpSkillingTrialHrid = '/guild_trials/milking';
        ada.signedUpCombatTrialHrid = '/guild_trials/chameleon';

        guildXPDisplay.initialize();
        buildTab();
        game.observers['GuildPanel_tileSummary']();

        expect(block().textContent).toContain('All signed up');
        expect(block().textContent).not.toContain('Ada');
    });

    test('the box has the fill of the game’s tiles', () => {
        unsignedMember('Ada');
        guildXPDisplay.initialize();
        buildTab();
        game.observers['GuildPanel_tileSummary']();

        expect(block().style.background).toContain('--color-midnight-500');
        expect(block().style.borderRadius).toContain('--radius-sm');
    });

    test('drawing twice leaves one block, not two', () => {
        unsignedMember('Ada');
        guildXPDisplay.initialize();

        buildTab();
        game.observers['GuildPanel_tileSummary']();
        game.observers['GuildPanel_tileSummary']();

        expect(document.querySelectorAll('.mwi-trial-signups')).toHaveLength(1);
    });

    test('the setting still switches it off', () => {
        game.settings.guildTrialSignupDisplay = false;
        unsignedMember('Ada');
        guildXPDisplay.initialize();

        buildTab();
        game.observers['GuildPanel_tileSummary']();

        expect(block()).toBeNull();
    });
});

/**
 * The Overview grid, close enough to the game's real markup for _renderOverview
 * to find the "Exp to Next Level" block it appends the time-to-level line to.
 * @returns {Element} The dataGrid root
 */
function buildOverviewGrid() {
    document.body.innerHTML = '';
    const grid = document.createElement('div');
    grid.className = 'GuildPanel_dataGrid__x';
    grid.innerHTML =
        '<div class="GuildPanel_dataBlock__3qVhK"><div class="GuildPanel_label__-A63g">Exp to Next Level</div></div>';
    document.body.appendChild(grid);
    return grid;
}

describe('guildXPDisplay decoupled from guildIdleDisplay and the member columns', () => {
    test('idle list renders on Overview with guildXPDisplay off, no XP/hr block does', () => {
        game.settings = { guildXPDisplay: false, guildIdleDisplay: true };
        game.members = [{ characterID: 'ada', name: 'Ada', actionType: '', isOnline: true }];
        guildXPDisplay.initialize();

        const grid = buildOverviewGrid();
        game.observers['GuildPanel_dataGrid'](grid);

        expect(grid.textContent).toContain('Idle members');
        expect(grid.textContent).toContain('Ada');
        expect(grid.textContent).not.toContain('XP/h');
        expect(grid.querySelector(`.${'mwi-guild-xp'}__bar`)).toBeNull();
    });

    test('the idle list says when the game last sent the roster (E63)', () => {
        game.settings = { guildXPDisplay: false, guildIdleDisplay: true };
        game.members = [{ characterID: 'ada', name: 'Ada', actionType: '', isOnline: true }];
        const at = new Date(2026, 11, 13, 9, 7).getTime();
        game.membersAt = at;
        guildXPDisplay.initialize();

        const grid = buildOverviewGrid();
        game.observers['GuildPanel_dataGrid'](grid);

        const asOf = grid.querySelector('[data-idle-as-of]');
        expect(asOf?.textContent).toContain('as of');
        expect(asOf.textContent).toContain(new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
        game.membersAt = null;
    });

    test('with guildXPDisplay off the idle list is gone too once its own setting is off', () => {
        game.settings = { guildXPDisplay: false, guildIdleDisplay: false };
        game.members = [{ characterID: 'ada', name: 'Ada', actionType: '', isOnline: true }];
        guildXPDisplay.initialize();

        const grid = buildOverviewGrid();
        game.observers['GuildPanel_dataGrid'](grid);

        expect(grid.textContent).not.toContain('Idle members');
    });

    test('guildXPDisplay on: the XP/hr stats block still renders (unchanged behavior)', () => {
        game.settings = { guildXPDisplay: true, guildIdleDisplay: true };
        game.guildStats = { lastHourXPH: 500, lastXPH: 500, lastDayXPH: 400, chart: [] };
        game.members = [{ characterID: 'ada', name: 'Ada', actionType: '', isOnline: true }];
        guildXPDisplay.initialize();

        const grid = buildOverviewGrid();
        game.observers['GuildPanel_dataGrid'](grid);

        expect(grid.textContent).toContain('Last hour XP/h');
        expect(grid.textContent).toContain('Idle members');
    });

    test('a member column setting on renders that column with guildXPDisplay off', () => {
        game.settings = {
            guildXPDisplay: false,
            guildMembersShowJoined: true,
            guildMembersShowLastXPH: true,
            guildMembersShowLastDayXPH: true,
        };
        game.members = [{ characterID: 'ada', name: 'Ada' }];
        game.meta.ada = { name: 'Ada', joinTime: '2026-01-01T00:00:00Z' };

        document.body.innerHTML = '';
        const table = document.createElement('table');
        table.className = 'GuildPanel_membersTable__t';
        table.innerHTML =
            '<thead><tr><th>Name</th><th>Role</th><th>Activity</th></tr></thead>' +
            '<tbody><tr><td>Ada</td><td>Member</td><td>Online</td></tr></tbody>';
        document.body.appendChild(table);

        guildXPDisplay.initialize();
        game.observers['GuildPanel_membersTable'](table);

        // Status tab (has an Activity column) — Joined is drawn, independent of guildXPDisplay
        expect(table.querySelector('thead').textContent).toContain('Joined');

        // Last XP/h and Last day XP/h are Contributions-tab-only columns and never
        // reached the Status tab branch, so re-render as the Contributions tab to
        // prove they stay off with guildXPDisplay off
        document.body.innerHTML = '';
        const contribTable = document.createElement('table');
        contribTable.className = 'GuildPanel_membersTable__t';
        contribTable.innerHTML =
            '<thead><tr><th>Name</th><th>Role</th><th>Guild Exp</th></tr></thead>' +
            '<tbody><tr><td>Ada</td><td>Member</td><td>1,000</td></tr></tbody>';
        document.body.appendChild(contribTable);
        game.observers['GuildPanel_membersTable'](contribTable);

        expect(contribTable.querySelector('thead').textContent).not.toContain('Last XP/h');
        expect(contribTable.querySelector('thead').textContent).not.toContain('Last day XP/h');
    });

    test('guildXPDisplay on: Last XP/h and Last day XP/h columns render on the Contributions tab', () => {
        game.settings = { guildXPDisplay: true, guildMembersShowLastXPH: true, guildMembersShowLastDayXPH: true };
        game.members = [{ characterID: 'ada', name: 'Ada' }];
        game.meta.ada = { name: 'Ada' };
        game.memberStats.ada = { lastXPH: 500, lastDayXPH: 400 };

        document.body.innerHTML = '';
        const table = document.createElement('table');
        table.className = 'GuildPanel_membersTable__t';
        table.innerHTML =
            '<thead><tr><th>Name</th><th>Role</th><th>Guild Exp</th></tr></thead>' +
            '<tbody><tr><td>Ada</td><td>Member</td><td>1,000</td></tr></tbody>';
        document.body.appendChild(table);

        guildXPDisplay.initialize();
        game.observers['GuildPanel_membersTable'](table);

        expect(table.querySelector('thead').textContent).toContain('Last XP/h');
        expect(table.querySelector('thead').textContent).toContain('Last day XP/h');
    });

    test('a leaderboard rank chip after the name does not hide the member XP columns', () => {
        game.settings = { guildXPDisplay: true, guildMembersShowLastXPH: true, guildMembersShowLastDayXPH: true };
        game.members = [
            { characterID: 'orvel', name: 'Orvel' },
            { characterID: 'ada', name: 'Ada' },
        ];
        game.meta.orvel = { name: 'Orvel' };
        game.meta.ada = { name: 'Ada' };
        game.memberStats.orvel = { lastXPH: 777, lastDayXPH: 555 };
        game.memberStats.ada = { lastXPH: 500, lastDayXPH: 400 };

        document.body.innerHTML = '';
        const table = document.createElement('table');
        table.className = 'GuildPanel_membersTable__t';
        // Shape assumed: the chip is a sibling span right after the name element, inside the name cell
        table.innerHTML =
            '<thead><tr><th>Name</th><th>Role</th><th>Guild Exp</th></tr></thead>' +
            '<tbody><tr><td><div class="CharacterName_name__x" data-name="Orvel">Orvel</div>' +
            '<span data-toolasha-rank-badge="gold"><svg><use href="#trophy"></use></svg>20</span></td>' +
            '<td>Member</td><td>1,000</td></tr>' +
            '<tr><td><span>Ada</span><span data-toolasha-rank-badge="gold">37</span></td><td>Member</td><td>900</td></tr>' +
            '</tbody>';
        document.body.appendChild(table);

        guildXPDisplay.initialize();
        game.observers['GuildPanel_membersTable'](table);

        const rows = table.querySelectorAll('tbody tr');
        expect(rows[0].textContent).toContain('777');
        expect(rows[0].textContent).toContain('555');
        expect(rows[1].textContent).toContain('500');
        expect(rows[1].textContent).toContain('400');
    });
});

describe('_parseWeeklyXP — locale-grouped figures', () => {
    afterEach(() => {
        localStorage.removeItem('i18nextLng');
        _resetGameNumberSeparators();
    });

    test('en-US comma grouping, with K/M suffixes', () => {
        localStorage.setItem('i18nextLng', 'en-US');
        _resetGameNumberSeparators();
        expect(guildXPDisplay._parseWeeklyXP('1,234')).toBe(1234);
        expect(guildXPDisplay._parseWeeklyXP('12K')).toBe(12_000);
    });

    test('de-DE period grouping — the bug this replaces', () => {
        // A hardcoded `[\d,.]+` already tolerates comma/period swapped roles
        // (both are in the class either way), so this pins that the fix keeps
        // it working, not that it was broken.
        localStorage.setItem('i18nextLng', 'de-DE');
        _resetGameNumberSeparators();
        expect(guildXPDisplay._parseWeeklyXP('1.234')).toBe(1234);
    });
});

describe('Overview rates with little behind them', () => {
    function draw(stats) {
        game.settings = { guildXPDisplay: true, guildIdleDisplay: false };
        game.guildStats = { lastHourXPH: 0, lastXPH: 0, lastDayXPH: 0, chart: [], ...stats };
        guildXPDisplay.initialize();
        const grid = buildOverviewGrid();
        game.observers['GuildPanel_dataGrid'](grid);
        return grid;
    }
    const value = (grid, key) => grid.querySelector(`[data-fold-body="${key}"]`).textContent;

    test('fewer than two readings is drawn as unknown, not as 0 XP/h', () => {
        const grid = draw({ lastSpanMs: 0, daySpanMs: 0 });

        expect(value(grid, 'lastHour')).toBe('—');
        expect(value(grid, 'lastDay')).toBe('—');
    });

    test('a measured idle guild still reads 0', () => {
        const grid = draw({ lastSpanMs: 30 * 60 * 1000, daySpanMs: 30 * 60 * 1000 });

        expect(value(grid, 'lastHour')).toBe('0');
        expect(value(grid, 'lastDay')).toBe('0');
    });

    test('a rate over a few seconds says so on both tiles', () => {
        const grid = draw({ lastHourXPH: 12000, lastDayXPH: 12000, hourSpanMs: 3000, daySpanMs: 3000 });

        expect(grid.textContent).toContain('Last hour XP/h (over 1 minute)');
        expect(grid.textContent).toContain('Last day XP/h (over 1 minute)');
    });

    test('a last pair days apart says how far apart', () => {
        const grid = draw({ lastXPH: 40, lastSpanMs: 3 * 24 * 60 * 60 * 1000, daySpanMs: 0 });

        expect(grid.textContent).toContain('Last XP/h (over 3 days)');
    });
});
