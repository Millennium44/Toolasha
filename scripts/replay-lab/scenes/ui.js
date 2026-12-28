/** R4a scenes: the overlay, the small combat and party windows, the palette and the large-text setting */
import { buildNewBattle } from '../../../src/__fixtures__/wire/new-battle.js';
import { buildBattleUpdated } from '../../../src/__fixtures__/wire/battle-updated.js';
import { command, family, inventoryPage, press, remount, rest, TILES, type } from './helpers-a.js';

const overlay = family(
    {
        folder: 'ui',
        panel: 'ui/overlay-panel.js',
        name: 'overlay',
        root: '#toolasha-overlay-panel',
        inputs: { body: inventoryPage(TILES) },
        open: command('Overlay', 1500),
    },
    {
        normal: {
            marks: ['Net Worth', '9.02T'],
            minText: 40,
            steps: [
                {
                    name: 'docked',
                    // A phone never docks: the panel floats there from the start
                    view: 'desktop',
                    run: rest,
                    expect: { root: '#toolasha-overlay-panel[data-docked="true"]', minText: 40, marks: ['Net Worth'] },
                },
                {
                    name: 'floating',
                    view: 'desktop',
                    run: (open) => press(open, '#toolasha-overlay-panel button[title^="Float over"]', null, 1500),
                    expect: {
                        root: '#toolasha-overlay-panel:not([data-docked="true"])',
                        minText: 40,
                        marks: ['Net Worth'],
                    },
                },
                {
                    name: 'folded',
                    run: (open) => press(open, '#toolasha-overlay-panel button[title^="Fold the overlay"]', null, 1500),
                    expect: { root: '#toolasha-overlay-panel[data-folded="true"]', minText: 5, marks: [] },
                },
            ],
        },
        huge: { marks: ['Net Worth', '700000240223.41Q'], minText: 40 },
    }
);

/** The fixture fight: one captured start and a few captured ticks after it */
const fight = (name) => {
    const start = buildNewBattle();
    if (name) {
        start.players[0].name = name;
        start.players[0].character.name = name;
    }
    // Two ticks of the captured shape with one attack and one hit between them, so damage has an owner
    const tick = (atkCounter, cHP, dmgCounter) => {
        const message = buildBattleUpdated(0);
        Object.assign(message.pMap[0], { atkCounter });
        message.mMap = { 0: { ...message.mMap[2], cHP, dmgCounter } };
        return message;
    };
    return [start, tick(10, 1600, 0), tick(11, 600, 1), tick(12, 300, 2)];
};

const WIDE_NAME = 'WMWMWMWMWMWMWMWMWMWM';

/** A window the command palette opens, with and without a fight behind it */
const combatWindow = (name, panel, commandName, id, marks, extra = {}) =>
    family(
        { folder: 'ui', panel, name, root: id, open: command(commandName, 1500), ...extra },
        {
            empty: { marks: [marks.empty], minText: 20 },
            normal: { marks: marks.normal, minText: 40, inputs: { ...extra.inputs, messages: fight() } },
            ...(marks.long
                ? { long: { marks: marks.long, minText: 40, inputs: { ...extra.inputs, messages: fight(WIDE_NAME) } } }
                : {}),
        }
    );

const dps = combatWindow('dps', 'ui/combat-panels.js', 'DPs: damage per second', '#toolasha-dpsPanel-panel', {
    empty: 'No attributed hits yet',
    normal: ['FixtureCharacter'],
    long: [WIDE_NAME],
});

const hurt = combatWindow(
    'ihurt',
    'ui/combat-panels.js',
    'IHurt: damage taken and healing',
    '#toolasha-deathsPanel-panel',
    { empty: 'No combat data yet', normal: ['FixtureCharacter'], long: [WIDE_NAME] }
);

const level = family(
    {
        folder: 'ui',
        panel: 'ui/combat-level-panel.js',
        name: 'combat-level',
        root: '#toolasha-combat-level-panel',
        open: command('Combat Level'),
    },
    {
        normal: { marks: ['Combat', '100'], minText: 80 },
        huge: { marks: ['Combat', '200'], minText: 80 },
    }
);

const loot = combatWindow('party-loot', 'ui/party-loot-panel.js', 'Party Loot', '#toolasha-partyLoot-panel', {
    empty: 'No run measured yet',
    normal: ['FixtureCharacter'],
    long: [WIDE_NAME],
});

const consumables = family(
    {
        folder: 'ui',
        panel: 'ui/consumables-panel.js',
        name: 'consumables',
        root: '#toolasha-consumables-panel',
        open: command('Consumables', 1500),
    },
    {
        empty: { marks: ['No consumable data yet'], minText: 30 },
        normal: {
            marks: ['Milking teas', 'Milking Tea'],
            minText: 40,
            inputs: { messages: fight() },
            open: async (open) => {
                await command('Consumables', 1500)(open);
                await type(open, '#toolasha-consumables-panel select', '/action_types/milking');
            },
        },
    }
);

const log = family(
    {
        folder: 'ui',
        panel: 'ui/combat-text.js',
        name: 'combat-log',
        root: '#toolasha-combatLog-panel',
        inputs: { settings: { combatText_scrolling: true } },
        open: command('Combat Log'),
    },
    {
        empty: { marks: ['Nothing seen yet'], minText: 20 },
        normal: {
            marks: ['⚔ dealt 1,000'],
            minText: 20,
            inputs: { settings: { combatText_scrolling: true }, messages: fight() },
        },
    }
);

const palette = family(
    {
        folder: 'ui',
        panel: 'ui/command-palette.js',
        name: 'palette',
        root: '#toolasha-command-palette',
        open: async (open) => {
            await rest(open);
            await open.run(() => {
                document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }));
            });
            await rest(open);
        },
    },
    // It lists commands and settings, not the character: one state
    { normal: { marks: ['Watchlist'], minText: 200 } }
);

const chat =
    '<div class="Chat_chat__lab" style="max-width:420px;background:#1e1f3a;padding:8px;font-size:14px">' +
    '<div class="Chat_chatChannel__lab"><div class="ChatMessage_chatMessage__lab">[12:00] FixtureCharacter: selling Cheese</div></div></div>';

const appearance = family(
    {
        folder: 'ui',
        panel: 'ui/text-appearance.js',
        name: 'large-text',
        root: '.Chat_chat__lab',
        standing: true,
        read: 'fonts',
        open: remount('.Chat_chat__lab'),
    },
    {
        normal: {
            marks: ['selling Cheese', '21px'],
            minText: 20,
            // Text settings are one set for the whole browser, stored apart from the character's
            inputs: {
                body: chat,
                records: {
                    settings: {
                        script_settingsMap_shared: {
                            ui_gameText: { id: 'ui_gameText', isTrue: true },
                            ui_gameTextScale: { id: 'ui_gameTextScale', value: '150' },
                        },
                    },
                },
            },
        },
    }
);

export default [...overlay, ...consumables, ...level, ...dps, ...hurt, ...log, ...loot, ...palette, ...appearance];
