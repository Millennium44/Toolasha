import { describe, test, expect, vi, beforeEach } from 'vitest';

const values = {};
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => values[key] === true,
        getSettingValue: (key, fallback) => (key in values ? values[key] : fallback),
        onSettingChange: () => {},
        offSettingChange: () => {},
    },
}));
vi.mock('../../utils/dom.js', () => ({ addStyles: () => {}, removeStyles: () => {} }));

const { buildCombatScaleCSS } = await import('./combat-panel-scale.js');

beforeEach(() => {
    for (const key of Object.keys(values)) delete values[key];
});

describe('buildCombatScaleCSS', () => {
    test('emits nothing when nothing is being overridden', () => {
        // Everything at its default has to be silent — a stylesheet full of
        // !important rules that restate the game's own layout is a stylesheet
        // that breaks the next time the game changes it
        expect(buildCombatScaleCSS()).toBe('');
    });

    test('scales each side on its own', () => {
        values.combatScalePlayers = 60;
        values.combatScaleMonsters = 130;
        const css = buildCombatScaleCSS();
        expect(css).toContain('BattlePanel_playersArea');
        expect(css).toMatch(/playersArea[^{]*{ zoom: 0\.6/);
        expect(css).toMatch(/monstersArea[^{]*{ zoom: 1\.3/);
    });

    test('a side left at 100 gets no rule at all', () => {
        values.combatScalePlayers = 50;
        const css = buildCombatScaleCSS();
        expect(css).toContain('playersArea');
        expect(css).not.toContain('monstersArea');
    });

    test('transform leaves its gap rather than pulling the panel up over the units', () => {
        values.combatScaleMethod = 'transform';
        values.combatScalePlayers = 50;
        values.combatScaleOrigin = 'top left';
        const css = buildCombatScaleCSS();
        expect(css).toContain('transform: scale(0.5)');
        expect(css).toContain('transform-origin: top left');
        // Stacked in the game, `margin-bottom: -40%` took both sides to no height
        expect(css).not.toContain('margin');
    });

    test.each(['side', 'stack'])('a forced layout (%s) scrolls the area its sides can outgrow', (layout) => {
        values.combatScaleLayout = layout;
        const area = buildCombatScaleCSS().match(/battleArea[^{]*\{([^}]*)\}/)?.[1];
        expect(area).toContain('overflow-y: auto');
    });

    test('clamps a scale nobody could have meant', () => {
        values.combatScalePlayers = 5000;
        expect(buildCombatScaleCSS()).toContain('zoom: 2');
        values.combatScalePlayers = -3;
        expect(buildCombatScaleCSS()).toBe('');
        values.combatScalePlayers = 'nonsense';
        expect(buildCombatScaleCSS()).toBe('');
    });

    test('leaves the layout alone unless asked', () => {
        values.combatScalePlayers = 50;
        expect(buildCombatScaleCSS()).not.toContain('flex-direction');
    });

    test('forces a layout when asked, in either direction', () => {
        values.combatScaleLayout = 'side';
        expect(buildCombatScaleCSS()).toContain('flex-direction: row');
        values.combatScaleLayout = 'stack';
        expect(buildCombatScaleCSS()).toContain('flex-direction: column');
    });

    test('the character panel height is opt-in and clamped', () => {
        expect(buildCombatScaleCSS()).not.toContain('vh');
        values.combatScalePanelHeight = 65;
        expect(buildCombatScaleCSS()).toContain('height: min(65vh, 100%)');
        values.combatScalePanelHeight = 500;
        expect(buildCombatScaleCSS()).toContain('height: min(100vh, 100%)');
    });

    test('the character panel never runs past the game area, where its last rows could not be scrolled to', () => {
        // The panel starts below the header, so a bare 100vh hung about 166 px off-screen, clipped by the game panel
        values.combatScalePanelHeight = 100;
        expect(buildCombatScaleCSS()).not.toMatch(/height:\s*100vh/);
    });

    test('targets classes by prefix, never by build hash', () => {
        // The original pinned BattlePanel_playersArea__vvwlB; those suffixes are
        // regenerated every game build, so the script would break silently
        values.combatScalePlayers = 50;
        values.combatScaleLayout = 'side';
        values.combatScalePanelHeight = 50;
        const css = buildCombatScaleCSS();
        expect(css).not.toMatch(/__[A-Za-z0-9]{5}/);
        expect(css).toContain('[class*="BattlePanel_combatUnitGrid"]');
    });
});
