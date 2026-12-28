/** R4a scenes: the action panels */
import { command, DAY_MS, family, iso, press, remount, rest, SCENE_NOW, type } from './helpers-a.js';

/** One skill's page: its title, its consumables heading and one action's detail box, as far as the script reads them */
const skillPage = (skill, action) =>
    '<div class="GatheringProductionSkillPanel_gatheringProductionSkillPanel__lab">' +
    `<h1 class="GatheringProductionSkillPanel_title__3VihQ"><div>${skill}</div></h1>` +
    '<div class="GatheringProductionSkillPanel_consumablesContainer__lab">' +
    '<div class="GatheringProductionSkillPanel_label__lab">Consumables</div></div>' +
    (action
        ? '<div class="SkillActionDetail_skillActionDetail__lab SkillActionDetail_regularComponent__lab" style="background:#1e1f3a;padding:12px;max-width:420px">' +
          `<div class="SkillActionDetail_name__lab">${action}</div>` +
          '<div class="SkillActionDetail_itemRequirements__lab"><div class="Item_name__lab">Milk</div></div>' +
          '<div class="maxActionCountInput__lab"><input class="Input_input__lab" value="∞"></div></div>'
        : '') +
    '</div>';

const arrive = remount('.GatheringProductionSkillPanel_title__3VihQ');

const filter = family(
    {
        folder: 'actions',
        panel: 'actions/action-filter.js',
        name: 'filter',
        root: '.GatheringProductionSkillPanel_title__3VihQ',
        standing: true,
        read: 'labels',
        inputs: { body: skillPage('Milking') },
        open: arrive,
    },
    // Its toolbar names no item and no amount: one state
    { normal: { marks: ['Milking', 'Filter actions...'], minText: 20 } }
);

const budgetOpen = (amount) => async (open) => {
    await rest(open, 1500);
    await type(open, '#mwi-budget-calculator input', amount);
    await press(open, '#mwi-budget-calculator button', 'Calculate', 1500);
};

const budget = family(
    {
        folder: 'actions',
        panel: 'actions/budget-calculator.js',
        name: 'budget',
        root: '[data-toolasha-surface="modal"] > *',
        inputs: { body: skillPage('Cheesesmithing', 'Cheese') },
    },
    {
        normal: { marks: ['Budget Calculator', 'Milk', '50.0M'], minText: 60, open: budgetOpen('50m') },
        huge: { marks: ['Milk', '10.0T'], minText: 60, open: budgetOpen('100000t') },
    }
);

const buffs = family(
    {
        folder: 'actions',
        panel: 'actions/buff-board.js',
        name: 'buff-board',
        root: '#toolasha-buffBoard-panel',
        open: command('Buff Board'),
    },
    {
        empty: { marks: ['Nothing is boosting'], minText: 80 },
        normal: {
            marks: ['Milking', 'Community'],
            minText: 100,
            open: async (open) => {
                await command('Buff Board')(open);
                await type(open, '#toolasha-buffBoard-panel select', '/action_types/milking');
            },
        },
    }
);

/**
 * One state: under the huge fixture these boards show dashes and smaller costs than the normal one, nothing that says
 * the numbers are huge
 */
const craft = (name, commandName, marks) =>
    family(
        {
            folder: 'actions',
            panel: 'actions/craft-enhance-board.js',
            name,
            root: '#toolasha-craft-enhance-panel',
            open: command(commandName, 4000),
        },
        { normal: { marks, minText: 400 } }
    );

/** Runs in the page: the rows arrive as they are costed, and the status line says so until the last one has */
const costed = () =>
    new Promise((done, fail) => {
        let tries = 250;
        const look = () => {
            const panel = document.querySelector('#toolasha-production-arbitrage-panel');
            if (panel && !panel.textContent.includes('Costing recipes')) return done();
            if (--tries <= 0) return fail(new Error('the costing did not end'));
            setTimeout(look, 100);
        };
        look();
    });

const openArbitrage = async (open) => {
    await command('Production Arbitrage')(open);
    await open.run(costed);
};

const arbitrage = family(
    {
        folder: 'actions',
        panel: 'actions/production-arbitrage-board.js',
        name: 'arbitrage',
        root: '#toolasha-production-arbitrage-panel',
        open: openArbitrage,
    },
    {
        // Both finished status lines say `bounded`; the one shown while costing does not
        normal: { marks: ['bounded', 'Crushed Sunstone'], minText: 400 },
        // The finished board lists the top 150 by margin a day, all small here; losses in the Q were only seen while
        // costing, so no huge figure is left in the panel
        huge: { marks: ['bounded', 'Grandmaster Alchemy Charm', '154.0K'], minText: 100 },
    }
);

/** The loot log as the server reports it */
const lootLog = (entries) => ({
    type: 'loot_log_updated',
    lootLog: entries.map(([actionHrid, drops, actionCount], i) => ({
        characterActionId: 901100 + i,
        actionHrid,
        startTime: iso(SCENE_NOW - (i + 1) * DAY_MS),
        endTime: iso(SCENE_NOW - (i + 1) * DAY_MS + 3_600_000),
        totalActiveMillis: 3_600_000,
        actionCount,
        drops,
        xpGains: { '/skills/milking': actionCount * 30 },
    })),
});

const pivot = family(
    {
        folder: 'actions',
        panel: 'actions/loot-log-pivot-panel.js',
        name: 'loot-pivot',
        root: '#toolasha-lootLogPivot-panel',
        inputs: { settings: { lootLogPivot: true } },
        open: async (open) => {
            await rest(open, 1000);
            await command('Loot & XP Analytics', 1500)(open);
        },
    },
    {
        empty: { marks: ['Nothing recorded yet'], minText: 40 },
        normal: {
            marks: ['2 actions', 'Cow'],
            minText: 80,
            inputs: {
                messages: [
                    lootLog([
                        ['/actions/milking/cow', { '/items/milk': 100 }, 100],
                        ['/actions/milking/verdant_cow', { '/items/verdant_milk': 40 }, 40],
                    ]),
                ],
            },
        },
        huge: {
            marks: ['Cow', '10,000,000,000,000 actions'],
            minText: 80,
            inputs: { messages: [lootLog([['/actions/milking/cow', { '/items/milk': 1e13 }, 1e13]])] },
        },
    }
);

const openTea = (button) => async (open) => {
    await arrive(open);
    await press(open, '.mwi-tea-recommendation-buttons button', button, 2500);
};

const tea = family(
    {
        folder: 'actions',
        panel: 'actions/tea-recommendation.js',
        name: 'tea',
        root: '.mwi-tea-recommendation-popup',
        inputs: { body: skillPage('Milking') },
    },
    {
        normal: { marks: ['Milking', 'Tea'], minText: 60, open: openTea('XP') },
        huge: { marks: ['Milking', 'Q/hr'], minText: 60, open: openTea('Gold') },
    }
);

export default [
    ...filter,
    ...budget,
    ...buffs,
    ...craft('craft-enhance', 'Craft & Enhance', ['Craft & enhance', '140.1M']),
    ...craft('enhance-decompose', 'Enhance & Decompose', ['Buy or make it, enhance it, decompose it', 'Celestial']),
    ...arbitrage,
    ...pivot,
    ...tea,
];
