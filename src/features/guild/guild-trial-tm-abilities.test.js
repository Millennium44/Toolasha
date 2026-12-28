/** @vitest-environment happy-dom */

/**
 * The unlearned abilities listed under TrialMaxxing's combat assignment box. The box and its placement rule are
 * written here from what it does: in the list form it stands directly after the tile grid, in the compact form
 * directly after the grid's last tile, and it is moved back whenever something else is there.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import guildTrialTmAbilities, { totalText } from './guild-trial-tm-abilities.js';
import { blockNearAnchor, placeTrialBlock } from './guild-trials.js';
import { settingsGroups } from '../../core/settings-schema.js';

const game = vi.hoisted(() => ({
    settings: {},
    settingListeners: {},
    events: {},
    observers: {},
    priceListeners: new Set(),
    characterData: null,
    switching: false,
    xpTable: true,
    marketRefuses: null,
    inventory: [],
    mode: 'ask',
    prices: {},
    opened: [],
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key, fallback) => (key in game.settings ? game.settings[key] : fallback),
        getSettingValue: (key, fallback) => fallback,
        onSettingChange: (key, callback) => {
            game.settingListeners[key] = callback;
            return () => delete game.settingListeners[key];
        },
        COLOR_ACCENT: '#fff',
    },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: (id, classNames, callback) => {
            game.observers[id] = { classNames, callback };
            return () => delete game.observers[id];
        },
    },
}));
vi.mock('../../core/data-manager.js', () => {
    const ability = (name) => ({ name });
    const details = {
        '/abilities/fireball': ability('Fireball'),
        '/abilities/heal': ability('Heal'),
        '/abilities/sweep': ability('Sweep'),
        '/abilities/toxic_pollen': ability('Toxic Pollen'),
        '/abilities/revive': ability('Revive'),
    };
    return {
        default: {
            get characterData() {
                return game.characterData;
            },
            get isCharacterSwitching() {
                return game.switching;
            },
            getInitClientData: () => ({
                abilityDetailMap: details,
                itemDetailMap: {},
                // Indexed by level, level 1 at 0 XP: learning an ability is its one book
                levelExperienceTable: game.xpTable ? [0, 0, 33, 76] : undefined,
            }),
            getInventory: () => game.inventory,
            getItemDetails: () => null,
            getCurrentCharacterId: () => 1,
            getCurrentCharacterName: () => null,
            on: (event, callback) => (game.events[event] = callback),
            off: (event) => delete game.events[event],
        },
    };
});
vi.mock('../../utils/market-data.js', async (importOriginal) => ({
    ...(await importOriginal()),
    getItemPriceInfo: (hrid, options) => {
        if (options.context !== 'profit' || options.side !== 'buy') throw new Error('not the buy price');
        const price = game.prices[hrid]?.[game.mode] ?? null;
        return { price, source: price === null ? null : 'book', estimated: false };
    },
    onProfitPriceInputsChange: (callback) => {
        game.priceListeners.add(callback);
        return () => game.priceListeners.delete(callback);
    },
}));
vi.mock('../../utils/marketplace-tabs.js', async (importOriginal) => {
    const open = (hrid, level) => game.opened.push([hrid, level]);
    open.canOpen = (hrid) => hrid !== game.marketRefuses;
    return { ...(await importOriginal()), navigateToMarketplace: open };
});

const icon = (id, attribute = 'href') =>
    `<svg role="img"><use ${attribute}="/static/media/abilities_sprite.abc.svg#${id}"></use></svg>`;

/** Its box's inside: two abilities twice over, another sheet's icons, and ids the game does not have */
const boxHtml = (...ids) =>
    '<div class="tm-combat-panel-head">Trial Badger</div>' +
    ids.map((id) => icon(id)).join('') +
    '<svg viewBox="0 0 24 24"><use href="/static/media/misc_sprite.svg#talisman_4"></use></svg>' +
    '<svg role="img"><use href="/static/media/items_sprite.svg#revive"></use></svg>' +
    icon('not_an_ability');

let style;

/** The Trials tab with a tile grid of the given column count */
function trialsTab(columns = 2) {
    document.body.innerHTML =
        '<div class="GuildPanel_guildPanel__z"><div class="GuildPanel_trialsContent__g" id="content">' +
        `<div class="SkillActionGrid_skillActionGrid__s" id="grid" style="display:grid; grid-template-columns:${columns}">` +
        '<div class="GuildPanel_trialTile__t" id="t1"><div class="GuildPanel_tileName__d">Trial Badger</div></div>' +
        '<div class="GuildPanel_trialTile__t" id="t2"><div class="GuildPanel_tileName__d">Trial Swarm</div></div>' +
        '</div></div></div>';
}

/** Its draw: one box, placed by its rule, written only on change */
function drawBox(form, ids = ['fireball', 'heal', 'fireball']) {
    const grid = document.getElementById('grid');
    const host = form === 'list' ? grid.parentElement : grid;
    let panel = document.getElementById('tm-combat-assignment-panel');
    if (!panel) {
        panel = document.createElement('div');
        panel.id = 'tm-combat-assignment-panel';
        panel.className = 'tm-combat-assignment-panel';
        panel.dataset.form = form;
    }
    const html = boxHtml(...ids);
    if (panel.dataset.html !== html) {
        panel.innerHTML = html;
        panel.dataset.html = html;
    }
    const anchor = form === 'list' ? grid : document.getElementById('t2');
    if (panel.parentElement !== host || panel.previousElementSibling !== anchor) anchor.after(panel);
    return panel;
}

const list = () => document.querySelector('.mwi-tm-abilities');
const lines = () => [...(list()?.children || [])].map((el) => el.textContent);
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
    style = document.createElement('style');
    style.id = 'trial-maxing-style';
    document.head.appendChild(style);
    Object.assign(game, {
        settings: {},
        characterData: { characterAbilities: [{ abilityHrid: '/abilities/heal', level: 4 }] },
        switching: false,
        xpTable: true,
        marketRefuses: null,
        inventory: [],
        mode: 'ask',
        prices: { '/items/fireball': { ask: 1200, bid: 1000 }, '/items/sweep': { ask: 5000, bid: 4000 } },
        opened: [],
    });
    trialsTab();
});

afterEach(() => {
    guildTrialTmAbilities.cleanup();
    style.remove();
    document.body.innerHTML = '';
});

describe('what it lists', () => {
    test('each unlearned assigned ability once, by its icon, with the book’s cost and a total', () => {
        drawBox('list', ['fireball', 'heal', 'fireball', 'sweep']);
        guildTrialTmAbilities.initialize();
        expect(lines()).toEqual(['Fireballnot learned1.2K', 'Sweepnot learned5.0K', 'Total: 6.2K']);
        expect(list().previousElementSibling.id).toBe('tm-combat-assignment-panel');
        expect(list().closest('#tm-combat-assignment-panel')).toBeNull();
        // In the look of the game's own tiles
        expect(list().style.background).toContain('--color-midnight-500');
    });

    test('an icon that carries only xlink:href is read', () => {
        const panel = drawBox('list', []);
        panel.innerHTML = icon('sweep', 'xlink:href');
        guildTrialTmAbilities.initialize();
        expect(lines()[0]).toContain('Sweep');
    });

    test('an unpriced book says no price and makes the total partial, and a held one costs nothing', () => {
        game.inventory = [{ itemHrid: '/items/sweep', itemLocationHrid: '/item_locations/inventory', count: 3 }];
        drawBox('list', ['fireball', 'sweep', 'toxic_pollen']);
        guildTrialTmAbilities.initialize();
        expect(lines()).toEqual([
            'Fireballnot learned1.2K',
            'Sweepnot learnedyou have the book, read it',
            'Toxic Pollennot learnedno price',
            'Total so far: 1.2K',
        ]);
    });

    test('nothing priced is never a total of 0, and nothing left to buy has no total', () => {
        expect(totalText([{ held: false, cost: null }])).toBe('');
        expect(
            totalText([
                { held: true, cost: 0 },
                { held: false, cost: null },
            ])
        ).toBe('');
        expect(
            totalText([
                { held: false, cost: 1200 },
                { held: false, cost: null },
            ])
        ).toBe('Total so far: 1.2K');
        expect(totalText([{ held: true, cost: 0 }])).toBe('');
    });

    test('a starter ability is one book to learn, however many are held', () => {
        game.inventory = [{ itemHrid: '/items/fireball', itemLocationHrid: '/item_locations/market', count: 2 }];
        drawBox('list', ['fireball']);
        guildTrialTmAbilities.initialize();
        expect(lines()).toEqual(['Fireballnot learned1.2K', 'Total: 1.2K']);
    });

    test('a book the market refuses is no button and opens nothing', () => {
        game.marketRefuses = '/items/sweep';
        drawBox('list', ['sweep']);
        guildTrialTmAbilities.initialize();
        const row = list().querySelector('[data-ability="/abilities/sweep"]');
        expect(row.tagName).toBe('DIV');
        row.click();
        expect(game.opened).toEqual([]);
    });

    test('game data without the XP table draws nothing rather than a cost of 0', () => {
        game.xpTable = false;
        drawBox('list', ['fireball']);
        guildTrialTmAbilities.initialize();
        expect(list()).toBeNull();
    });

    test('nothing missing draws nothing', () => {
        drawBox('list', ['heal']);
        guildTrialTmAbilities.initialize();
        expect(list()).toBeNull();
    });

    test('abilities not loaded draw nothing, while an empty list of them is loaded', () => {
        drawBox('list', ['heal']);
        game.characterData = {};
        guildTrialTmAbilities.initialize();
        expect(list()).toBeNull();
        game.characterData = { characterAbilities: [] };
        game.events.character_initialized();
        expect(lines()[0]).toContain('Heal');
    });

    test('one press on a row opens that book on the market, once', () => {
        drawBox('list', ['fireball', 'sweep']);
        guildTrialTmAbilities.initialize();
        list().querySelector('[data-ability="/abilities/sweep"]').click();
        expect(game.opened).toEqual([['/items/sweep', 0]]);
    });
});

describe('when it comes and goes', () => {
    test('without TrialMaxxing nothing is drawn, and it starting after us is noticed', () => {
        style.remove();
        drawBox('list');
        guildTrialTmAbilities.initialize();
        expect(list()).toBeNull();
        document.head.appendChild(style);
        expect(game.observers.GuildTrialTmAbilities.classNames).toContain('tm-combat-assignment-panel');
        game.observers.GuildTrialTmAbilities.callback();
        expect(list()).not.toBeNull();
    });

    test('the box redrawn with other abilities redraws the list', () => {
        drawBox('list');
        guildTrialTmAbilities.initialize();
        drawBox('list', ['sweep']);
        game.observers.GuildTrialTmAbilities.callback();
        expect(lines()).toEqual(['Sweepnot learned5.0K', 'Total: 5.0K']);
    });

    test('the box going away takes the list with it', async () => {
        const panel = drawBox('list');
        guildTrialTmAbilities.initialize();
        panel.remove();
        await tick();
        expect(list()).toBeNull();
    });

    test('learning the ability, buying its book, a price change and the setting each redraw', () => {
        drawBox('list');
        guildTrialTmAbilities.initialize();

        game.mode = 'bid';
        for (const callback of game.priceListeners) callback();
        expect(lines()[0]).toBe('Fireballnot learned1.0K');

        game.inventory = [{ itemHrid: '/items/fireball', itemLocationHrid: '/item_locations/inventory', count: 1 }];
        game.events.items_updated();
        expect(lines()).toEqual(['Fireballnot learnedyou have the book, read it']);

        game.settings.guildTrialTmAbilities = false;
        game.settingListeners.guildTrialTmAbilities(false);
        expect(list()).toBeNull();
        game.settings.guildTrialTmAbilities = true;
        game.settingListeners.guildTrialTmAbilities(true);
        expect(list()).not.toBeNull();

        game.characterData.characterAbilities.push({ abilityHrid: '/abilities/fireball', level: 1 });
        game.events.abilities_updated();
        expect(list()).toBeNull();
    });

    test('a character switch draws nothing from the departing character', () => {
        drawBox('list');
        guildTrialTmAbilities.initialize();
        game.switching = true;
        guildTrialTmAbilities.refresh();
        expect(list()).toBeNull();
    });

    test('cleanup takes the list down and stops following', () => {
        drawBox('list');
        guildTrialTmAbilities.initialize();
        guildTrialTmAbilities.cleanup();
        expect(list()).toBeNull();
        expect(game.priceListeners.size).toBe(0);
        expect(Object.keys(game.observers)).toEqual([]);
        guildTrialTmAbilities.refresh();
        expect(list()).toBeNull();
    });
});

test('the settings row shows only while TrialMaxxing runs, asked each time', () => {
    const row = Object.values(settingsGroups)
        .map((group) => group.settings.guildTrialTmAbilities)
        .find(Boolean);
    expect(row.hidden).toBe(false);
    style.remove();
    expect(row.hidden).toBe(true);
});

describe('living beside it', () => {
    const shapes = [
        ['list', '100px'],
        ['list', '100px 100px'],
        ['compact', '100px'],
        ['compact', '100px 100px'],
    ];

    test.each(shapes)('%s form, grid of "%s": its box, our list and our trial box settle', async (form, columns) => {
        trialsTab(columns);
        const root = document.getElementById('content');
        const tile = document.getElementById('t1');
        const block = document.createElement('div');
        block.className = 'mwi-trial-info';

        /** One pass of each: ours re-places a trial box only when it reads as displaced */
        const round = async () => {
            drawBox(form);
            if (!block.isConnected || !blockNearAnchor(block, tile, root)) placeTrialBlock(root, tile, block);
            guildTrialTmAbilities.refresh();
            await tick();
        };

        guildTrialTmAbilities.initialize();
        for (let i = 0; i < 3; i++) await round();

        const records = [];
        const watch = new MutationObserver((batch) => records.push(...batch));
        watch.observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
        for (let i = 0; i < 4; i++) await round();
        watch.disconnect();

        expect(records).toEqual([]);
        const panel = document.getElementById('tm-combat-assignment-panel');
        expect(panel.nextElementSibling).toBe(list());
        expect(block.isConnected).toBe(true);
    });

    test('the box arriving after our trial box is already under the grid settles too', async () => {
        trialsTab('100px');
        const root = document.getElementById('content');
        const tile = document.getElementById('t1');
        const block = document.createElement('div');
        placeTrialBlock(root, tile, block);
        guildTrialTmAbilities.initialize();
        drawBox('list');
        guildTrialTmAbilities.refresh();

        expect(blockNearAnchor(block, tile, root)).toBe(true);
        const order = [...root.children].map((el) => (el === block ? 'trial' : el === list() ? 'ours' : el.id));
        expect(order).toEqual(['grid', 'tm-combat-assignment-panel', 'ours', 'trial']);
    });

    test('in its list form the list takes the width and left edge of the box', async () => {
        const panel = drawBox('list');
        guildTrialTmAbilities.initialize();
        panel.style.width = '300px';
        panel.style.marginLeft = '12px';
        await tick();
        expect(list().style.width).toBe('300px');
        expect(list().style.maxWidth).toBe('calc(100% - 12px)');
    });
});
