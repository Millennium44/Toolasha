/** R4a scenes: the alchemy windows */
import {
    CHARACTER_ID,
    DAY_MS,
    family,
    itemRow,
    LONGEST_KNOWN_ITEM,
    press,
    remount,
    rest,
    SCENE_NOW,
} from './helpers-a.js';

const tab = (name, selected) =>
    `<button role="tab" class="MuiTab-root" aria-selected="${selected}">` +
    `<span class="TabsComponent_badge__1Du26">${name}</span></button>`;

/** The alchemy page as far as the script reads it: its own tab strip and the selected action's box */
const PAGE =
    '<div class="AlchemyPanel_alchemyPanel__lab" style="max-width:560px">' +
    '<div class="AlchemyPanel_tabsComponentContainer__lab"><div class="TabsComponent_tabsContainer__lab">' +
    '<div role="tablist" style="display:flex">' +
    ['Coinify', 'Decompose', 'Transmute', 'Unrefine'].map((name, i) => tab(name, i === 2)).join('') +
    '</div></div></div>' +
    '<div class="SkillActionDetail_alchemyComponent__lab">' +
    '<div class="SkillActionDetail_primaryItemSelectorContainer__lab"><div class="ItemSelector_emptySlot__lab">Item</div></div>' +
    '<div class="SkillActionDetail_buttonsContainer__lab"><button>Start</button></div></div></div>';

const arrive = async (open) => {
    await remount('.AlchemyPanel_tabsComponentContainer__lab')(open);
    await remount('.SkillActionDetail_alchemyComponent__lab')(open);
};

const best = family(
    {
        folder: 'alchemy',
        panel: 'alchemy/alchemy-best-items.js',
        name: 'best-items',
        root: '.mwi-alchemy-best-items-modal',
        inputs: { body: PAGE },
        open: async (open) => {
            await arrive(open);
            await press(open, '[data-mwi-best-items-tab]', null, 5000);
        },
        steps: ['Coinify', 'Decompose'].map((type) => ({
            name: `${type} columns`,
            run: (open) => press(open, '.mwi-alchemy-best-items-modal button', type, 4000),
            expect: { root: '.mwi-alchemy-best-items-modal', minText: 300, marks: [`Best Items — ${type}`] },
        })),
    },
    {
        normal: { marks: ['Best Items — Transmute', "Philosopher's Stone"], minText: 300 },
        huge: { marks: ['Best Items — Transmute', '2.2Q'], minText: 300 },
    }
);

/** One recorded run of each kind, as the trackers store them */
const session = (kind, input, i, count, value, output) => ({
    id: `${kind}_${SCENE_NOW - i * DAY_MS}`,
    startTime: SCENE_NOW - i * DAY_MS,
    trackerVersion: 99,
    inputItemHrid: input,
    totalAttempts: count,
    totalSuccesses: Math.ceil(count / 2),
    totalCoinsEarned: count * value,
    results: { [output]: { count, totalValue: count * value, priceEach: value } },
});

const sessions = (input, count, value, output = '/items/cheese') => ({
    alchemyHistory: Object.fromEntries(
        ['transmute', 'coinify', 'decompose'].map((kind) => [
            `${kind}Sessions_${CHARACTER_ID}`,
            [session(kind, input, 1, count, value, output), session(kind, input, 2, count, value, output)],
        ])
    ),
});

const history = family(
    {
        folder: 'alchemy',
        panel: 'alchemy/alchemy-history-viewer.js',
        name: 'history',
        root: '.mwi-alchemy-history-modal',
        open: async (open) => {
            await arrive(open);
            await press(open, '[data-mwi-alchemy-history-tab]', null, 2000);
        },
        steps: ['Coinify', 'Decompose'].map((type) => ({
            name: `${type} tab`,
            run: (open) => press(open, '.mwi-alchemy-history-switcher button', type, 1500),
            expect: { root: '.mwi-alchemy-history-modal', minText: 60, marks: [`${type} History`] },
        })),
    },
    {
        empty: { marks: ['0 sessions', 'No transmute history recorded yet.'], minText: 60, inputs: { body: PAGE } },
        normal: {
            marks: ['Milk', 'x120 ='],
            minText: 120,
            inputs: { body: PAGE, records: sessions('/items/milk', 120, 500) },
        },
        huge: {
            marks: ['Milk', '10000000000000'],
            minText: 120,
            inputs: { body: PAGE, records: sessions('/items/milk', 1e13, 1e3) },
        },
        long: {
            marks: ['Grandmaster Cheesesmithing Charm'],
            minText: 120,
            inputs: { body: PAGE, records: sessions(LONGEST_KNOWN_ITEM, 120, 500) },
        },
    }
);

/** The walk is started from a custom tab's header; the scene calls what that press calls, with the tab's items */
const walk = (entries, tabName) => async (open) => {
    await rest(open, 1000);
    await open.run(
        ([entries, tabName]) => window.Toolasha.Actions.transmuteQueueWalk.start({ tabName, entries }),
        [entries, tabName]
    );
    await rest(open, 2500);
};

const queueWalk = family(
    {
        folder: 'alchemy',
        panel: 'alchemy/transmute-queue-walk.js',
        name: 'queue-walk',
        root: '#mwi-transmute-queue-walk',
        inputs: {
            body: PAGE,
            addItems: [itemRow(900501, '/items/sunstone', 40), itemRow(900502, LONGEST_KNOWN_ITEM, 2)],
        },
    },
    {
        empty: { marks: ['can be queued for alchemy'], minText: 30, open: walk([], 'Fixture Dairy') },
        normal: { marks: ['Step 1 of 1: Sunstone'], minText: 40, open: walk(['/items/sunstone'], 'Fixture Dairy') },
        long: {
            marks: ['Grandmaster Cheesesmithing Charm'],
            minText: 40,
            // The first screen offers the catalysts; the item's own step comes after it
            open: async (open) => {
                await walk([LONGEST_KNOWN_ITEM], 'MWMWMWMWMWMWMWMWMWMW')(open);
                await press(open, '#mwi-transmute-queue-walk button', 'Skip', 2000);
            },
        },
    }
);

const saved = (record) => ({
    body: PAGE,
    records: { settings: { [`alchemyProtectedCategories_${CHARACTER_ID}`]: record } },
});

const protection = family(
    {
        folder: 'alchemy',
        panel: 'alchemy/alchemy-action-protection.js',
        name: 'protection',
        root: '#mwi-alchemy-protection-popup',
        read: 'checked',
        inputs: { body: PAGE },
        open: async (open) => {
            await arrive(open);
            await press(open, '.mwi-alchemy-protection-btn', null, 1500);
        },
    },
    {
        empty: { marks: ['Transmute', 'ticked 0:'], minText: 30, inputs: saved({}) },
        normal: {
            marks: ['ticked 1: Food'],
            minText: 40,
            inputs: saved({ transmute: ['/item_categories/food'] }),
        },
    }
);

export default [...best, ...history, ...queueWalk, ...protection];
