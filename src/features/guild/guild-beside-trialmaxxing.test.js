/** @vitest-environment happy-dom */

/**
 * The guild pages with another userscript on them (see `utils/trialmaxxing-dom.js`): its own guild tab built from
 * the game's class names, a fold button on the Trials tab holding a copy of the game's status row, and a
 * class that hands it the members table. The fixtures are its structure, written from what it draws.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { findTrialClockMs, findTrialsRoot, onTrialTab, readTrialTiles, textLines } from './guild-trials-scrape.js';
import { guildXPDisplay } from './guild-xp-display.js';

const game = vi.hoisted(() => ({ settings: {}, members: [], meta: {}, stats: {}, observers: {} }));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key, fallback) => (key in game.settings ? game.settings[key] : fallback),
        getSettingValue: (key, fallback) => fallback,
    },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: (id, classNames, callback) => {
            for (const name of [classNames].flat()) game.observers[name] = callback;
            return () => {};
        },
    },
}));
vi.mock('../../core/websocket.js', () => ({ default: { on: () => {}, off: () => {} } }));
vi.mock('../../core/data-manager.js', () => ({ default: { getCurrentCharacterName: () => null } }));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key, store, fallback) => fallback,
        tryGet: async () => ({ found: false, value: null }),
        set: async () => true,
    },
}));
vi.mock('../../utils/panel-geometry.js', () => ({
    saveCollapsed: async () => {},
    wasCollapsed: async () => false,
}));
vi.mock('../chat/chat-profile-link.js', () => ({ markAsProfileLink: () => {} }));
vi.mock('./guild-xp-tracker.js', () => ({
    guildXPTracker: {
        getMemberList: () => game.members,
        getMemberMeta: (id) => game.meta[id] || null,
        getCurrentWeekStartAt: () => '2026-07-31T00:00:00Z',
        getOwnGuildName: () => 'Milky Way',
        getOwnGuildID: () => 'guild-1',
        getMemberStats: (id) => game.stats[id] ?? { lastXPH: 0, lastDayXPH: 0 },
        getMemberXP: () => 0,
    },
}));

/** MutationObserver callbacks run as microtasks, and the header observer re-injects 50 ms later */
const settle = () => new Promise((resolve) => setTimeout(resolve, 80));

/** A trial card with its name and level, as the Trials tab draws it */
const card = (name) =>
    `<div class="GuildPanel_tile__c"><div class="GuildPanel_tileName__d">${name}</div>` +
    '<div class="GuildPanel_tileSummary__e">Lv.140</div></div>';

const gameTab =
    '<div class="TabPanel_tabPanel__1"><div class="GuildPanel_trialsTab__g"><div class="GuildPanel_trialsContent__g">' +
    '<div class="SkillActionGrid_skillActionGrid__s"><div class="GuildPanel_eventStatusRow__e">Skilling Trial</div></div>' +
    `<div class="SkillActionGrid_skillActionGrid__s">${card('Trial Chameleon')}</div>` +
    '</div></div></div>';

/** Its settings tab: the game's trials classes around its own content */
const theirTab =
    '<div class="TabPanel_tabPanel__1 tm-guild-tab-panel" id="tm-guild-tab-panel" hidden>' +
    '<div class="GuildPanel_trialsTab__g tm-subtabs-info"><div class="GuildPanel_trialsInfo__i">TrialMaxxing</div></div>' +
    `<div class="GuildPanel_trialsContent__g">${card('Trial Hedgehog')}<div>3 / 5</div></div></div>`;

const guildPanel = (...tabs) => {
    document.body.innerHTML = `<div class="GuildPanel_guildPanel__z"><div>${tabs.join('')}</div></div>`;
};

describe('its guild tab', () => {
    test('standing before or after the game’s tab in the document, it is never the trials root', () => {
        for (const tabs of [
            [gameTab, theirTab],
            [theirTab, gameTab],
        ]) {
            guildPanel(...tabs);
            const root = findTrialsRoot();
            expect(root.closest('#tm-guild-tab-panel')).toBeNull();
            expect(root.textContent).toContain('Trial Chameleon');
        }
    });

    test('alone, with the game on another tab, it gives no root', () => {
        guildPanel('<div class="TabPanel_tabPanel__1"><div>Members</div></div>', theirTab);
        expect(findTrialsRoot()).toBeNull();
    });

    test('its cards are not read off the whole guild panel either', () => {
        guildPanel(theirTab, `<div>${card('Trial Chameleon')}</div>`);
        const names = readTrialTiles(findTrialsRoot()).map((tile) => tile.name);
        expect(names).toEqual(['Trial Chameleon']);
    });
});

describe('what it adds inside the game’s cards', () => {
    /** Its projection under the tile's summary: the PROJECTED tier, level and points */
    const projection =
        '<div class="tm-proj"><div class="tm-proj-head">Projected <span class="tm-proj-tier">T21</span></div>' +
        '<div class="tm-proj-val"><b>L300</b> <i>+40%</i><s>·</s><b>9,999</b> pts</div></div>';

    /** A trials tab whose tile has a real level and points, or neither */
    function tab(summary) {
        document.body.innerHTML =
            '<div class="GuildPanel_guildPanel__z"><div class="GuildPanel_trialsContent__g">' +
            '<div class="GuildPanel_trialTile__t tm-trial-guidance-host">' +
            '<div class="GuildPanel_tileName__d">Trial Chameleon</div>' +
            `<div class="GuildPanel_tileSummary__e">${summary}</div></div></div></div>`;
        return document.querySelector('[class*="GuildPanel_trialsContent"]');
    }

    const addProjection = () =>
        document.querySelector('[class*="GuildPanel_tileSummary"]').insertAdjacentHTML('afterend', projection);

    /** Everything a card states, less the element */
    const read = (root) => readTrialTiles(root).map(({ element: _element, ...card }) => card);

    test.each([
        ['a real Lv.210', '<div>Lv.210</div><div>1,664 pts</div>', 12],
        ['no level at all', '<div>Signed up</div><div>840 pts</div>', null],
    ])('a projection added after the first read changes nothing on a card with %s', (_name, summary, tier) => {
        const root = tab(summary);
        const first = read(root);
        expect(first[0].tier).toBe(tier);

        addProjection();

        expect(read(root)).toEqual(first);
    });

    test('a projection standing before the game’s own figures is not read first', () => {
        const root = tab('<div>Lv.210</div>');
        document.querySelector('[class*="GuildPanel_tileName"]').insertAdjacentHTML('afterend', projection);
        const [card] = readTrialTiles(root);
        expect([card.tier, card.points]).toEqual([12, null]);
    });

    test.each([
        'tm-proj',
        'tm-trial-route-overlay',
        'tm-trial-status-badge',
        'tm-trial-note',
        'tm-trial-complete-frame',
        'tm-combat-assignment-panel',
        'tm-combat-assignment-hover',
        'tm-skilling-assignment-hover',
        'tm-trial-check-wrap',
        'tm-ub-wrap',
    ])('no clock, reading or line comes out of .%s', (name) => {
        const root = tab('<div>Lv.210</div>');
        root.insertAdjacentHTML('beforeend', `<div class="${name}"><div>12m 30s</div><div>3 / 5</div></div>`);
        expect(findTrialClockMs(root, 3_600_000)).toBeNull();
        expect(textLines(root)).toEqual(['Trial Chameleon', 'Lv.210']);
        expect(readTrialTiles(root)[0].readings).toEqual([]);
    });

    test.each(['tm-trials-indicator', 'tm-trials-intro', 'tm-setup-gate'])('nothing comes out of #%s', (id) => {
        const root = tab('<div>Lv.210</div>');
        root.insertAdjacentHTML('afterbegin', `<div id="${id}">Completed 12m 30s</div>`);
        expect(textLines(root)).toEqual(['Trial Chameleon', 'Lv.210']);
    });

    test('its n / m alone does not make the guild panel a trials root', () => {
        document.body.innerHTML =
            '<div class="GuildPanel_guildPanel__z"><div>Members</div><div class="tm-ub-wrap">3 / 5</div></div>';
        expect(findTrialsRoot()).toBeNull();
    });

    test('its selected tab, named TrialMaxxing, is not a trial tab', () => {
        document.body.innerHTML =
            '<div class="GuildPanel_guildPanel__z"><div role="tablist">' +
            '<button role="tab" aria-selected="true">Members</button>' +
            '<button role="tab" aria-selected="true" id="tm-guild-tab" class="Mui-selected">TrialMaxxing</button>' +
            '</div></div>';
        expect(onTrialTab(document.querySelector('[class*="GuildPanel"]'))).toBe(false);
    });
});

describe('beside its features', () => {
    beforeEach(() => {
        game.settings = {
            guildXPDisplay: true,
            guildTrialSignupDisplay: true,
            guildMembersShowJoined: true,
            guildMembersShowGameMode: true,
            guildMembersShowLastXPH: true,
            guildMembersShowLastDayXPH: true,
        };
        game.observers = {};
        // Three joined in the same month, out of order, and one with no date
        const joined = { Ada: '2025-11-12', Bo: '2024-11-30', Cy: '2025-11-02', Di: null };
        game.members = Object.keys(joined).map((name) => ({ name, characterID: name }));
        game.meta = Object.fromEntries(
            Object.entries(joined).map(([name, day]) => [
                name,
                { name, joinTime: day && `${day}T12:00:00Z`, gameMode: 'ironcow', inactiveTime: null },
            ])
        );
        const hour = 3_600_000;
        game.meta.Ada.inactiveTime = new Date(Date.now() - 2 * hour).toISOString();
        game.meta.Bo.inactiveTime = new Date(Date.now() - 72 * hour).toISOString();
        game.meta.Cy.isOnline = true;
        game.stats = {
            Ada: { lastXPH: 900, lastDayXPH: 2_500_000 },
            Bo: { lastXPH: 12_000, lastDayXPH: 0 },
            Cy: { lastXPH: 3_000, lastDayXPH: 1_000 },
        };
        guildXPDisplay.initialized = false;
        guildXPDisplay.unregisterObservers = [];
        guildXPDisplay._activityCellCache = {};
        document.body.innerHTML = '';
    });

    afterEach(() => {
        guildXPDisplay.disable();
        document.body.innerHTML = '';
    });

    /**
     * The members table as the game draws one of its two views.
     * @param {'status'|'contributions'} view
     * @returns {HTMLTableElement}
     */
    function membersTable(view) {
        const heads = view === 'status' ? ['Name', 'Role', 'Activity', 'Status'] : ['Name', 'Guild Exp', 'Weekly XP'];
        const cell = (head, name) => {
            if (head === 'Name') return name;
            if (head === 'Role') return 'Member';
            return head === 'Status' ? 'Online' : '1';
        };
        const activity = (head) => (head === 'Activity' ? ' class="GuildPanel_activity__a"' : '');
        document.body.innerHTML =
            '<div class="GuildPanel_membersTab__m"><table class="GuildPanel_membersTable__t"><thead><tr>' +
            heads.map((head) => `<th${activity(head)}>${head}</th>`).join('') +
            '</tr></thead><tbody>' +
            game.members
                .map(
                    ({ name }) =>
                        `<tr>${heads.map((head) => `<td${activity(head)}>${cell(head, name)}</td>`).join('')}</tr>`
                )
                .join('') +
            '</tbody></table></div>';
        return document.querySelector('table');
    }

    function drawMembers(view) {
        const table = membersTable(view);
        guildXPDisplay.initialize();
        game.observers['GuildPanel_membersTable'](table);
        return table;
    }

    /** Names high to low by the first number in each cell of a column, which is how it sorts */
    function theirOrder(table, column) {
        const heads = Array.from(table.querySelectorAll('thead th'));
        const index = heads.findIndex((th) => th.dataset.name === column);
        const number = (text) => {
            const [, digits, suffix] = text.replace(/,/g, '').match(/(-?\d+(?:\.\d+)?)\s*([kmb])?/i);
            return Number(digits) * ({ k: 1e3, m: 1e6, b: 1e9 }[suffix?.toLowerCase()] || 1);
        };
        return Array.from(table.querySelectorAll('tbody tr'))
            .map((tr) => [tr.cells[0].textContent, number(tr.cells[index].textContent)])
            .sort((a, b) => b[1] - a[1])
            .map(([name]) => name);
    }

    const arrowText = (table) => table.querySelector('thead').textContent.replace(/[^▲△▼▽]/g, '');

    test('a class added after we drew hides our arrows and gives our columns a sort value', async () => {
        const table = drawMembers('contributions');
        expect(arrowText(table)).not.toBe('');
        const before = table.innerHTML;
        expect(before).not.toContain('data-mwi-sort-value');

        table.classList.add('tm-gm');
        await settle();

        expect(arrowText(table)).toBe('');
        expect(theirOrder(table, 'Last XP/h')).toEqual(['Bo', 'Cy', 'Ada', 'Di']);
        expect(theirOrder(table, 'Last day XP/h').slice(0, 2)).toEqual(['Ada', 'Cy']);
        // Longest idle first, online next to last, never seen last
        expect(theirOrder(table, 'Activity')).toEqual(['Bo', 'Ada', 'Cy', 'Di']);
        // It sorts a header reading exactly "activity" by icon alone, so ours must not read that
        const activity = table.querySelector('th[data-name="Activity"]');
        expect(activity.textContent.trim().toLowerCase()).not.toBe('activity');

        // And back again when it lets the table go
        table.classList.remove('tm-gm');
        await settle();

        expect(arrowText(table)).not.toBe('');
        expect(table.querySelector('[data-mwi-sort-value]')).toBeNull();
        expect(table.querySelectorAll('th.mwi-guild-xp')).toHaveLength(3);
    });

    test('Joined sorts by date, not by the month it starts with', async () => {
        const table = membersTable('status');
        table.classList.add('tm-gm');
        guildXPDisplay.initialize();
        game.observers['GuildPanel_membersTable'](table);
        await settle();

        expect(theirOrder(table, 'Joined')).toEqual(['Ada', 'Cy', 'Bo', 'Di']);
    });

    test('its class column and sort menu settle without a redraw loop', async () => {
        const table = drawMembers('status');
        table.classList.add('tm-gm');
        const th = document.createElement('th');
        th.className = 'tm-gm-cell';
        th.textContent = 'Class';
        table.querySelector('thead tr').children[1].after(th);
        for (const row of table.querySelectorAll('tbody tr')) {
            row.children[1].after(Object.assign(document.createElement('td'), { className: 'tm-gm-cell' }));
        }
        await settle();

        let mutations = 0;
        const counter = new MutationObserver((list) => (mutations += list.length));
        counter.observe(table, { childList: true, subtree: true, characterData: true });
        // It re-adds its class on every pass, which is an attribute mutation each time
        table.classList.add('tm-gm');
        await settle();
        counter.disconnect();

        expect(mutations).toBe(0);
        expect(theirOrder(table, 'Joined')).toEqual(['Ada', 'Cy', 'Bo', 'Di']);
    });

    test('its phone layout does not show our columns, and our hidden column leaves no empty track', async () => {
        const table = drawMembers('status');
        const cell = table.querySelector('td.GuildPanel_activity__a');
        expect(getComputedStyle(cell).display).toBe('none');
        expect(document.getElementById('mwi-beside-trialmaxxing')).toBeNull();

        table.classList.add('tm-gm');
        await settle();

        expect(getComputedStyle(cell).display).toBe('flex');
        const css = document.getElementById('mwi-beside-trialmaxxing').textContent;
        expect(css).toMatch(/max-width: 600px\) \{ table\.tm-gm \.mwi-guild-xp \{ display: none !important/);
        // Appended after the game's columns, so the places it counts are still the game's
        const heads = Array.from(table.querySelectorAll('thead th'));
        expect(heads.slice(0, 4).every((th) => !th.classList.contains('mwi-guild-xp'))).toBe(true);
    });

    describe('with the game’s container around the table', () => {
        const RealObserver = globalThis.MutationObserver;
        let calls;
        let theirs;

        beforeEach(() => {
            calls = 0;
            // A bounded stand-in: two watchers undoing each other stop here instead of hanging the run
            vi.stubGlobal(
                'MutationObserver',
                class extends RealObserver {
                    constructor(callback) {
                        super((...args) => {
                            if (++calls < 500) callback(...args);
                        });
                    }
                }
            );
        });

        afterEach(() => {
            theirs?.disconnect();
            vi.unstubAllGlobals();
        });

        /** The table inside its container, whose class name holds the table's */
        function wrapped(view) {
            const table = membersTable(view);
            const container = document.createElement('div');
            container.className = 'GuildPanel_membersTableContainer__c';
            table.replaceWith(container);
            container.appendChild(table);
            return { table, container };
        }

        const cell = (tag) => Object.assign(document.createElement(tag), { className: 'tm-gm-cell' });

        /** What it does on every pass: its class, a button column at the end, a Class column after Role */
        function decorate(table) {
            table.classList.add('tm-gm');
            const role = Array.from(table.querySelectorAll('thead th')).findIndex((th) => th.textContent === 'Role');
            for (const row of table.querySelectorAll('tr')) {
                const tag = row.parentElement.tagName === 'THEAD' ? 'th' : 'td';
                if (!row.querySelector(':scope > .qv')) row.appendChild(cell(tag)).classList.add('qv');
                const has = row.querySelector(':scope > .cls');
                if (role >= 0 && !has)
                    row.children[role].after(Object.assign(cell(tag), { className: 'tm-gm-cell cls' }));
                if (role < 0) has?.remove();
            }
        }

        function release(table) {
            theirs.disconnect();
            table.querySelectorAll('.tm-gm-cell').forEach((el) => el.remove());
            table.classList.remove('tm-gm');
        }

        function take(table) {
            let timer = null;
            theirs = new RealObserver(() => {
                timer ??= setTimeout(() => {
                    timer = null;
                    decorate(table);
                }, 10);
            });
            theirs.observe(document.body, { childList: true, subtree: true, characterData: true });
            decorate(table);
        }

        /** Mutations still arriving after things have had time to settle */
        async function restless(table) {
            await settle();
            await settle();
            let mutations = 0;
            const counter = new RealObserver((list) => (mutations += list.length));
            counter.observe(table, { childList: true, subtree: true, attributes: true, characterData: true });
            await settle();
            counter.disconnect();
            return mutations;
        }

        test.each(['container first', 'table first'])('it settles with the %s handed over', async (order) => {
            const { table, container } = wrapped('status');
            guildXPDisplay.initialize();
            const handed = order === 'table first' ? [table, container] : [container, table];
            for (const el of handed) game.observers['GuildPanel_membersTable'](el);
            expect(container._mwiTabObserver).toBeUndefined();
            expect(container._mwiBesideObserver).toBeUndefined();

            for (let round = 0; round < 2; round++) {
                take(table);
                expect(await restless(table)).toBe(0);
                expect(table.querySelector('[data-mwi-sort-value]')).not.toBeNull();
                release(table);
                expect(await restless(table)).toBe(0);
                expect(table.querySelector('[data-mwi-sort-value]')).toBeNull();
            }
            expect(table.querySelectorAll('th.mwi-guild-xp')).toHaveLength(2);
            expect(calls).toBeLessThan(100);
        });

        test('it settles across a switch of view while the table is taken', async () => {
            const { table, container } = wrapped('status');
            guildXPDisplay.initialize();
            for (const el of [container, table]) game.observers['GuildPanel_membersTable'](el);
            take(table);
            await settle();

            // The game re-uses the table: header text changes in place and the other cells go
            const heads = () => Array.from(table.querySelectorAll('thead th:not(.mwi-guild-xp):not(.tm-gm-cell)'));
            const [, second, third, fourth] = heads();
            second.firstChild.textContent = 'Guild Exp';
            third.firstChild.textContent = 'Weekly XP';
            third.className = '';
            const drop = Array.from(fourth.parentElement.children).indexOf(fourth);
            for (const row of table.querySelectorAll('tr')) row.children[drop].remove();

            expect(await restless(table)).toBe(0);
            expect(table.querySelector('th[data-name="Last XP/h"] ~ th[data-name="Last day XP/h"]')).not.toBeNull();
            expect(table.querySelector('td [data-mwi-sort-value]')).not.toBeNull();
            expect(calls).toBeLessThan(100);
        });
    });

    describe('its own list of who has not signed up', () => {
        afterEach(() => window.happyDOM.setViewport({ width: 1024 }));

        // happy-dom matches `:has(a b)` without looking at `b`, so the tab's `:has` is asked with a query of its
        // own, and the cascade between these `!important` display rules is decided here by their weight
        function matches(el, selector) {
            const [, list] = selector.match(/trialsTab"\]:has\((.+?)\) /);
            const tab = el.closest(TAB);
            return Boolean(tab.querySelector(list)) && el.matches(selector.replace(`:has(${list})`, ''));
        }

        /** Classes and attributes, which is all these selectors are weighed by */
        const weight = (selector) => selector.match(/\.[\w-]+|\[[^\]]*\]/g).length;

        const TAB = '[class*="GuildPanel_trialsTab"]';
        const THEIRS = `${TAB}:has(.tm-trial-check-list[data-list="signup"])`;
        /** What its styles hide while the list exists, at the weight of its rules (6, for both) */
        const theirRules = [
            { selector: `${THEIRS} .mwi-trial-signups[class][class]`, display: 'none' },
            {
                selector: `${THEIRS} [data-tm-intro="closed"] > [class*="SkillActionGrid"]:has(.mwi-trial-signups)`,
                display: 'none',
            },
        ];

        /** The rules of our style that apply at this width */
        function ourRules(width) {
            const css = document.getElementById('mwi-beside-trialmaxxing').textContent;
            const media = width > 600 ? '(min-width: 601px)' : '(max-width: 600px)';
            const block = css.split('@media ').find((part) => part.startsWith(media) && part.includes('trialsTab'));
            return Array.from(block.matchAll(/\n\s*(\[class[^{\n]+?)\s*\{ display: (\w+) !important; \}/g), (m) => ({
                selector: m[1],
                display: m[2],
            }));
        }

        function shown(el, rules) {
            const winner = rules
                .filter((rule) => matches(el, rule.selector))
                .sort((a, b) => weight(b.selector) - weight(a.selector))[0];
            return winner?.display !== 'none';
        }

        /**
         * The Trials tab with our sign-up list drawn, then its roster list.
         * @returns {boolean[]} Whether our list, and the game's row holding it, are shown
         */
        function draw({ names = false, collapsed = false, open = false }, intro, width = 1024) {
            guildPanel(gameTab);
            const tab = document.querySelector(TAB);
            const content = tab.firstElementChild;
            const row = content.firstElementChild;
            content.dataset.tmIntro = intro;
            content
                .querySelector('.GuildPanel_tileSummary__e')
                .after(Object.assign(document.createElement('div'), { textContent: '12 pts' }));
            guildXPDisplay.initialize();
            game.observers['GuildPanel_trialsTab']();

            // The other list of the pair is empty throughout, and must not count
            const body = names ? '<div class="tm-check-row">Ada</div>' : '<div class="tm-check-empty">All good</div>';
            tab.insertAdjacentHTML(
                'beforeend',
                '<div id="tm-trial-check"><section class="tm-trial-check-list" data-list="fix" data-collapsed="false" ' +
                    'data-tm-open="true"><div class="tm-check-empty">None</div></section>' +
                    '<section class="tm-trial-check-list" data-list="signup" ' +
                    `data-collapsed="${collapsed}" data-tm-open="${open}">${collapsed ? '' : body}</section></div>`
            );
            const rules = [...theirRules, ...ourRules(width)];
            expect(ourRules(width)).toHaveLength(2);
            return [shown(document.querySelector('.mwi-trial-signups'), rules), shown(row, rules)];
        }

        test.each(['open', 'closed'])('empty, ours shows again with the intro %s', (intro) => {
            expect(draw({}, intro)).toEqual([true, true]);
        });

        test.each([
            ['has names', { names: true }],
            ['is collapsed', { collapsed: true }],
        ])('when it %s its choice stands', (_name, list) => {
            expect(draw(list, 'open')[0]).toBe(false);
            expect(draw(list, 'closed')).toEqual([false, false]);
        });

        test('on a phone it counts only while its list is opened', () => {
            expect(draw({ open: false }, 'closed', 390)).toEqual([false, false]);
            expect(draw({ open: true }, 'closed', 390)).toEqual([true, true]);
        });
    });

    test('its Contributions view gets a wider members tab, its Status view and narrow screens do not', async () => {
        const table = drawMembers('contributions');
        const tab = document.querySelector('.GuildPanel_membersTab__m');
        table.classList.add('tm-gm');
        table.dataset.tmGmView = 'contributions';
        await settle();

        expect(getComputedStyle(tab).maxWidth).toBe('min(760px, 100%)');
        expect(getComputedStyle(table).maxWidth).not.toBe('min(760px, 100%)');

        // happy-dom keeps what it matched after a change below the element, so the Status view is asked of a copy
        const rule = document
            .getElementById('mwi-beside-trialmaxxing')
            .textContent.match(/\[class\*="GuildPanel_membersTab__"\]:has\([^)]*\)/)[0];
        expect(Array.from(document.querySelectorAll(rule))).toEqual([tab]);
        const status = tab.cloneNode(true);
        status.querySelector('table').dataset.tmGmView = 'status';
        expect(status.matches(rule)).toBe(false);
        window.happyDOM.setViewport({ width: 390 });
        document.body.appendChild(document.createElement('i'));
        expect(getComputedStyle(tab).maxWidth).not.toBe('min(760px, 100%)');
        window.happyDOM.setViewport({ width: 1024 });
    });

    test('the table’s container is what gets widened for our columns', () => {
        const table = membersTable('contributions');
        const container = document.createElement('div');
        container.className = 'GuildPanel_membersTableContainer__c';
        table.replaceWith(container);
        container.appendChild(table);
        guildXPDisplay.initialize();
        game.observers['GuildPanel_membersTable'](container);

        expect(container.style.maxWidth).toBe('1100px');
    });

    test('labels it read before we removed the arrows are read again without them', async () => {
        const table = drawMembers('contributions');
        const read = () => Array.from(table.querySelectorAll('thead th'), (th) => th.textContent.trim());
        let labels;
        // It rereads the headers after any change to the page, and reads them as it adds its class
        const reader = new MutationObserver(() => (labels = read()));
        reader.observe(document.body, { childList: true, subtree: true, characterData: true });
        table.classList.add('tm-gm');
        labels = read();
        expect(labels.join()).toContain('△');
        await settle();
        reader.disconnect();

        expect(labels.join()).not.toMatch(/[▲△▼▽]/);
    });

    test('headers drawn again while it has the table never wait a frame with arrows', async () => {
        const table = drawMembers('contributions');
        table.classList.add('tm-gm');
        await settle();
        // A hidden tab gets no animation frames, while its timers still read the headers
        vi.stubGlobal('requestAnimationFrame', () => 1);
        table.querySelector('thead th').firstChild.textContent = 'Member';
        await settle();
        vi.unstubAllGlobals();

        expect(table.querySelectorAll('th.mwi-guild-xp')).toHaveLength(3);
        const ours = Array.from(table.querySelectorAll('th.mwi-guild-xp'), (th) => th.textContent).join();
        expect(ours).not.toMatch(/[▲△▼▽]/);
    });

    test.each([
        ['folded', 'closed'],
        ['open', 'open'],
    ])('the sign-up list goes above its %s fold button, and above our payout', (_name, state) => {
        guildPanel(gameTab);
        const content = document.querySelector('[class*="GuildPanel_trialsContent"]');
        const status = content.querySelector('[class*="GuildPanel_eventStatusRow"]');
        const intro = Object.assign(document.createElement('button'), { id: 'tm-trials-intro' });
        intro.appendChild(status.cloneNode(true));
        content.prepend(intro);
        content.dataset.tmIntro = state;
        content
            .querySelector('.GuildPanel_tileSummary__e')
            .after(Object.assign(document.createElement('div'), { textContent: '12 pts' }));
        guildXPDisplay.initialize();
        game.observers['GuildPanel_trialsTab']();

        const block = document.querySelector('.mwi-trial-signups');
        expect(intro.contains(block)).toBe(false);
        expect(intro.previousElementSibling).toBe(block);
        // Outside the game's row the tab would center it
        expect(block.style.textAlign).toBe('left');

        // Drawn again with the payout there, it stays on top
        const payout = document.createElement('div');
        payout.dataset.mwiBlock = 'payout';
        intro.before(payout);
        game.observers['GuildPanel_trialsTab']();
        const again = document.querySelectorAll('.mwi-trial-signups');
        expect(again).toHaveLength(1);
        expect(payout.previousElementSibling).toBe(again[0]);
        expect(intro.previousElementSibling).toBe(payout);
    });
});
