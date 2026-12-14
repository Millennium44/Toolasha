/** @vitest-environment happy-dom */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const game = vi.hoisted(() => ({
    unregister: vi.fn(),
    gridCallback: null,
    openTab: vi.fn(),
    panel: null,
}));

vi.mock('../../core/config.js', () => ({
    default: { getSetting: vi.fn(() => true) },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: vi.fn((_name, _cls, cb) => {
            game.gridCallback = cb;
            return game.unregister;
        }),
    },
}));
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    consumablesPanel: () => game.panel,
    guildMemberSkills: () => null,
    marketUndercutAlerts: () => null,
}));

vi.mock('../../utils/toast.js', () => ({ showToast: vi.fn() }));

const ironCow = vi.hoisted(() => ({ on: false }));
vi.mock('../../utils/ironcow-valuation.js', async (importOriginal) => ({
    ...(await importOriginal()),
    isIronCowCharacter: () => ironCow.on,
}));

import config from '../../core/config.js';
import { showToast } from '../../utils/toast.js';
import feature, { injectButton, findConsumablesHeading, handleClick } from './combat-buy-supplies.js';

// The combat page's consumables block as the game draws it (2026-11-14, hashed class names):
// BattlePanel_combatConsumables > BattlePanel_label ("Consumables") + BattlePanel_combatConsumableGrid
function makeBlock({ heading = 'Consumables' } = {}) {
    const grid = document.createElement('div');
    grid.className = 'BattlePanel_combatConsumables__3Za2n';
    let label = null;
    if (heading !== null) {
        label = document.createElement('div');
        label.className = 'BattlePanel_label__x1y2z';
        label.textContent = heading;
        grid.appendChild(label);
    }
    const slots = document.createElement('div');
    slots.className = 'BattlePanel_combatConsumableGrid__q9w8e';
    grid.appendChild(slots);
    document.body.appendChild(grid);
    return { wrapper: grid, label, grid, slots };
}

describe('combat buy supplies button', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        game.panel = { openTab: game.openTab };
        config.getSetting.mockReturnValue(true);
    });

    afterEach(() => {
        feature.disable();
        document.body.innerHTML = '';
    });

    test('the button takes the heading’s place, on its line, and the heading is hidden not removed', () => {
        const { grid, label, slots } = makeBlock();
        injectButton(grid);
        injectButton(grid);
        const buttons = grid.querySelectorAll('button');
        expect(buttons).toHaveLength(1);
        expect(buttons[0].textContent).toBe('Buy supplies');
        expect(buttons[0].title).toContain('Consumables panel');
        const holder = buttons[0].parentElement;
        expect(holder.className).toBe(label.className);
        expect(label.style.display).toBe('none');
        expect(label.nextElementSibling).toBe(holder);
        expect(holder.nextElementSibling).toBe(slots);
    });

    test('a block inside the guild trial view gets no button', () => {
        const trial = document.createElement('div');
        trial.className = 'GuildPanel_guildPanel__g';
        document.body.appendChild(trial);
        const { grid, label } = makeBlock();
        trial.appendChild(grid);
        injectButton(grid);
        expect(document.querySelector('button')).toBeNull();
        expect(label.style.display).toBe('');
    });

    test('a block that moves into the trial view loses its button and gets its heading back', () => {
        const { grid, label } = makeBlock();
        injectButton(grid);
        expect(grid.querySelector('button')).not.toBeNull();
        const trial = document.createElement('div');
        trial.className = 'GuildPanel_guildPanel__g';
        document.body.appendChild(trial);
        trial.appendChild(grid);
        injectButton(grid);
        expect(grid.querySelector('button')).toBeNull();
        expect(label.style.display).toBe('');
        expect(label.hasAttribute('data-mwi-combat-supplies-label-hidden')).toBe(false);
    });

    test('a heading is found by class, in any language', () => {
        const { grid } = makeBlock({ heading: '消耗品' });
        expect(findConsumablesHeading(grid)?.textContent).toBe('消耗品');
    });

    test('no heading in the block: no button is added anywhere', () => {
        const { grid } = makeBlock({ heading: null });
        injectButton(grid);
        expect(document.querySelector('button')).toBeNull();
    });

    test('a block that only contains the class text (not the game prefix) is left alone', () => {
        const { grid } = makeBlock();
        grid.className = 'GuildTrialBattlePanel_combatConsumablesX__a1b2c';
        injectButton(grid);
        expect(document.querySelector('button')).toBeNull();
    });

    test('a heading nested deeper than the block’s own children is not taken', () => {
        const { grid, label } = makeBlock();
        const inner = document.createElement('section');
        label.remove();
        inner.appendChild(label);
        grid.prepend(inner);
        injectButton(grid);
        expect(document.querySelector('button')).toBeNull();
    });

    test('disable takes the button out and shows the heading again', () => {
        config.getSetting.mockReturnValue(true);
        const { grid, label, slots } = makeBlock();
        feature.initialize();
        expect(grid.querySelector('button')).not.toBeNull();
        feature.disable();
        expect(grid.querySelector('button')).toBeNull();
        expect(label.style.display).toBe('');
        expect(label.hasAttribute('data-mwi-combat-supplies-label-hidden')).toBe(false);
        expect([...grid.children]).toEqual([label, slots]);
    });

    test('pressing the button opens the Consumables panel on the Combat tab', () => {
        const { grid } = makeBlock();
        injectButton(grid);
        document.querySelector('button').click();
        expect(game.openTab).toHaveBeenCalledTimes(1);
        expect(game.openTab).toHaveBeenCalledWith('combat');
    });

    test('pressing before the UI bundle has published the panel says the panel is still loading', () => {
        game.panel = null;
        expect(() => handleClick()).not.toThrow();
        expect(game.openTab).not.toHaveBeenCalled();
        expect(showToast).toHaveBeenCalledWith(expect.stringContaining('still loading'));
    });

    test('a panel that throws is logged, not raised into the page', () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        game.openTab.mockImplementationOnce(() => {
            throw new Error('boom');
        });
        const { grid } = makeBlock();
        injectButton(grid);
        expect(() => document.querySelector('button').click()).not.toThrow();
        expect(error).toHaveBeenCalled();
    });

    test('initialize sweeps existing grids and watches new ones; disable removes the buttons and leaves headings alone', () => {
        const first = makeBlock();
        feature.initialize();
        expect(document.querySelectorAll('button')).toHaveLength(1);

        const later = makeBlock();
        game.gridCallback(later.grid);
        expect(document.querySelectorAll('button')).toHaveLength(2);

        feature.disable();
        expect(game.unregister).toHaveBeenCalled();
        expect(document.querySelectorAll('button')).toHaveLength(0);
        expect(first.label.textContent).toBe('Consumables');
        expect(first.label.isConnected).toBe(true);
    });

    test('does nothing when the setting is off', () => {
        config.getSetting.mockReturnValue(false);
        makeBlock();
        feature.initialize();
        expect(document.querySelectorAll('button')).toHaveLength(0);
    });
});

describe('combat buy supplies on a character the game says cannot trade', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        game.panel = { openTab: game.openTab };
        config.getSetting.mockReturnValue(true);
    });

    afterEach(() => {
        ironCow.on = false;
        feature.disable();
        document.body.innerHTML = '';
    });

    test('adds no button for a game mode of ironcow, with the Toolasha mode never consulted', () => {
        ironCow.on = true;
        const { grid } = makeBlock();
        injectButton(grid);
        expect(document.querySelector('button')).toBeNull();
        expect(document.querySelector('[style*="display: none"]')).toBeNull();
    });

    test('a market character still gets it', () => {
        const { grid } = makeBlock();
        injectButton(grid);
        expect(document.querySelectorAll('button')).toHaveLength(1);
    });
});
