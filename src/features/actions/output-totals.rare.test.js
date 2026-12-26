/** @vitest-environment happy-dom
 *
 * Rare drops get an expected total whatever their chance, a tiny one does not read 0.0, and an item that is both
 * an output and a rare drop shows the two added together.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => true, COLOR_TEXT_SECONDARY: '#999' },
}));

import outputTotals from './output-totals.js';
import dataManager from '../../core/data-manager.js';

const drop = (item, count, rate = '') =>
    `<div class="SkillActionDetail_drop__a"><div>${count}</div>` +
    `<div><svg><use xlink:href="/static/media/items_sprite.0a1b.svg#${item}"></use></svg></div><div>${rate}</div></div>`;

/** Eternal Holy Cow as the panel draws it: outputs, essence, then rares that open at 12.835% */
function buildPanel(amount, outputs = drop('holy_milk', '1.5') + drop('eternal_milk', '1.5', '~10%')) {
    document.body.innerHTML =
        `<div id="panel"><div class="SkillActionDetail_dropTable__b">${outputs}</div>` +
        `<div class="SkillActionDetail_dropTable__b">${drop('milking_essence', '1', '~26.5%')}</div>` +
        '<div class="SkillActionDetail_dropTable__b">' +
        drop('eternal_milk', '1', '~12.835%') +
        drop('butter_of_proficiency', '1', '~0.0103%') +
        drop('large_meteorite_cache', '1', '~0.1738%') +
        `</div><input value="${amount}"></div>`;
    // happy-dom has no layout, so give the text the browser would report
    document.querySelectorAll('#panel div').forEach((el) => {
        Object.defineProperty(el, 'innerText', { configurable: true, writable: true, value: el.textContent });
    });
    return document.getElementById('panel');
}

const totals = (panel, index) =>
    [
        ...panel
            .querySelectorAll('[class*="SkillActionDetail_dropTable"]')
            [index].querySelectorAll('.mwi-output-total'),
    ].map((el) => el.textContent);
const run = (panel) => outputTotals.updateOutputTotals(panel, panel.querySelector('input'));
const one = (value) => value.toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const two = (value) => value.toLocaleString(undefined, { maximumSignificantDigits: 2 });

describe('rare drop totals', () => {
    beforeEach(() => {
        vi.spyOn(outputTotals, 'getActionHridFromPanel').mockReturnValue('/actions/milking/eternal_holy_cow');
        vi.spyOn(dataManager, 'getActionDetails').mockReturnValue({
            rareDropTable: [
                { itemHrid: '/items/eternal_milk' },
                { itemHrid: '/items/butter_of_proficiency' },
                { itemHrid: '/items/large_meteorite_cache' },
            ],
        });
    });

    afterEach(() => {
        vi.restoreAllMocks();
        document.body.innerHTML = '';
    });

    test('a rare table opening above 5% is totalled, tiny totals to two digits', () => {
        const panel = buildPanel(100);
        run(panel);
        expect(totals(panel, 2)).toEqual([one(12.835), two(0.0103), two(0.1738)]);
    });

    test('a count of one still reads a number for the rarest drop', () => {
        const panel = buildPanel(1);
        run(panel);
        expect(totals(panel, 2)[1]).toBe(two(0.000103));
        expect(totals(panel, 2)[1]).not.toBe(one(0));
    });

    test('an item that is both an output and a rare shows the sum under its output total', () => {
        const panel = buildPanel(100);
        run(panel);
        expect(totals(panel, 0)).toEqual([one(150), `${one(15)}\n+ ${one(12.835)} (${one(27.835)})`]);
        // Run again: the line is rebuilt, not stacked
        run(panel);
        expect(totals(panel, 0)[1]).toBe(`${one(15)}\n+ ${one(12.835)} (${one(27.835)})`);
    });

    test('a range output adds the rare total to its average', () => {
        const panel = buildPanel(100, drop('eternal_milk', '1 - 3'));
        run(panel);
        expect(totals(panel, 0)).toEqual([
            `${one(100)} - ${one(300)} (${one(200)})\n+ ${one(12.835)} (${one(212.835)})`,
        ]);
    });

    test('with no count the outputs and rares show the placeholder and nothing is added', () => {
        const panel = buildPanel('');
        run(panel);
        expect(totals(panel, 0)).toEqual(['∞', '∞']);
        expect(totals(panel, 2)).toEqual(['∞', '∞', '∞']);
    });

    test('an action that cannot be told falls back to the under-5% rule', () => {
        dataManager.getActionDetails.mockReturnValue(null);
        const panel = buildPanel(100);
        run(panel);
        expect(totals(panel, 2)).toEqual([]);
        expect(totals(panel, 0)).toEqual([one(150), one(15)]);
    });
});
