/** @vitest-environment happy-dom */

/**
 * The totals follow the Repeat box the way the game reads it: parseInt, so a typed decimal or exponent counts
 * only its whole leading digits.
 */

import { describe, test, expect, afterEach, vi } from 'vitest';

vi.mock('../../core/config.js', () => ({
    default: { getSetting: vi.fn(() => true), isFeatureEnabled: vi.fn(() => true) },
}));

import outputTotals from './output-totals.js';

/** An open detail panel with a Repeat box and one 1-per-action 100% output. */
function openPanel() {
    const panel = document.createElement('div');
    panel.className = 'SkillActionDetail_skillActionDetail__x';
    panel.innerHTML =
        '<div class="SkillActionDetail_maxActionCountInput__y"><input value=""></div>' +
        '<div class="SkillActionDetail_dropTable__z"><div class="SkillActionDetail_outputItems__w">' +
        '<div><span>1</span><span>100%</span></div></div></div>';
    document.body.appendChild(panel);
    return panel;
}

/** Type into the box and fire the event the game's React box would raise. */
function typeInto(input, text) {
    input.value = text;
    input.dispatchEvent(new Event('input', { bubbles: true }));
}

/** The total drawn after typing `text` into a fresh panel's Repeat box. */
function totalFor(text) {
    const panel = openPanel();
    outputTotals.attachToActionPanel(panel);
    typeInto(panel.querySelector('input'), text);
    return panel.querySelector('.mwi-output-total')?.textContent;
}

describe('output totals read the Repeat box like the game', () => {
    afterEach(() => {
        outputTotals.disable();
        document.body.innerHTML = '';
    });

    test.each([
        ['2.5', '2'],
        ['10k', '10'],
        ['1e3', '1'],
    ])('typing %j shows the total for the %s actions the game runs', (typed, runs) => {
        const expected = totalFor(runs);
        expect(expected).toBeTruthy();
        expect(totalFor(typed)).toBe(expected);
    });
});
