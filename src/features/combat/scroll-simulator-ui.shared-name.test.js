/**
 * @vitest-environment happy-dom
 *
 * A combat and a skilling loadout may share a name; the panel's action type icon says which is shown.
 */

import { describe, test, expect, afterEach, vi } from 'vitest';

const game = vi.hoisted(() => ({ snapshots: [], mount: null }));

vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: (_name, _class, callback) => {
            game.mount = callback;
            return () => {};
        },
    },
}));
vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => true, Z_FLOATING_PANEL: 1000, onSettingChange: () => () => {} },
}));
vi.mock('../../utils/panel-z-index.js', () => ({
    registerFloatingPanel: () => {},
    unregisterFloatingPanel: () => {},
    bringPanelToFront: () => {},
}));
vi.mock('./scroll-simulator.js', () => ({ default: {} }));
vi.mock('./loadout-snapshot.js', () => ({ default: { getAllSnapshots: () => game.snapshots } }));

const scrollSimulatorUI = (await import('./scroll-simulator-ui.js')).default;

const combat = { name: 'Main', actionTypeHrid: '/action_types/combat' };
const milking = { name: 'Main', actionTypeHrid: '/action_types/milking' };

/**
 * Show the loadout panel for one loadout and report whether the button was added.
 * @param {string} icon - The sprite fragment of the panel's action type icon
 * @returns {boolean}
 */
function buttonFor(icon) {
    const use = icon ? `<use href="/static/media/skills_sprite.abc.svg#${icon}"></use>` : '';
    document.body.innerHTML = `<div class="LoadoutsPanel_selectedLoadout__a">
        <div class="LoadoutsPanel_metadata__b">Name<svg>${use}</svg>Main<button>Edit</button></div>
        <div class="LoadoutsPanel_navButtons__c"></div></div>`;
    scrollSimulatorUI.initialize();
    game.mount(document.querySelector('[class*="LoadoutsPanel_navButtons"]'));
    return !!document.getElementById('toolasha-scroll-sim-btn');
}

describe('a combat and a skilling loadout sharing a name', () => {
    afterEach(() => scrollSimulatorUI.disable());

    test.each([
        ['combat first', [combat, milking]],
        ['skilling first', [milking, combat]],
    ])('the skilling one keeps the button and the combat one has none (%s)', (_order, snapshots) => {
        game.snapshots = snapshots;
        expect(buttonFor('milking')).toBe(true);
        scrollSimulatorUI.disable();
        expect(buttonFor('combat')).toBe(false);
    });

    test('with no icon to read, the button stays for the skilling loadout', () => {
        game.snapshots = [combat, milking];
        expect(buttonFor('')).toBe(true);
    });

    test('with no icon, a name only combat loadouts have gets no button', () => {
        game.snapshots = [combat];
        expect(buttonFor('')).toBe(false);
    });
});

test('back to the list and into a loadout again, the button leaves the list and keeps its place', () => {
    game.snapshots = [milking];
    document.body.innerHTML = '<div class="LoadoutsPanel_loadoutsPanel__p"><div></div><div></div></div>';
    const [row, body] = document.querySelector('[class*="LoadoutsPanel_loadoutsPanel"]').children;
    const names = () => [...row.children].map((child) => child.textContent);
    // The game keeps the row's node: it removes its own children and adds the next view's
    const show = (rowClass, bodyClass, own) => {
        for (const child of [...row.children]) if (child.dataset.game) child.remove();
        row.className = rowClass;
        body.className = bodyClass;
        for (const [text, className] of own) {
            const button = document.createElement('button');
            Object.assign(button, { textContent: text, className });
            button.dataset.game = '1';
            row.appendChild(button);
        }
        game.mount(body);
    };
    const loadout = () =>
        show('LoadoutsPanel_navButtons__c', 'LoadoutsPanel_buttonsContainer__d', [
            ['View All Loadouts', 'Button_button__x'],
            ['Delete Loadout', 'Button_button__x Button_warning__y'],
        ]);

    scrollSimulatorUI.initialize();
    loadout();
    expect(names()).toEqual(['View All Loadouts', 'Scroll Simulation', 'Delete Loadout']);
    show('LoadoutsPanel_newLoadoutInputs__e', 'LoadoutsPanel_characterLoadouts__f', [['Create Loadout', '']]);
    expect(names()).toEqual(['Create Loadout']);
    loadout();
    expect(names()).toEqual(['View All Loadouts', 'Scroll Simulation', 'Delete Loadout']);
    scrollSimulatorUI.disable();
});
