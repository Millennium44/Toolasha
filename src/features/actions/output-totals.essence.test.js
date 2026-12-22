/** @vitest-environment happy-dom
 *
 * Essence drops get a total on a translated client. An essence drops far more often than the rare cutoff, so
 * only its icon says what it is once the word "essence" is not on screen.
 */

import { describe, test, expect, afterEach, vi } from 'vitest';

vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => true, COLOR_TEXT_SECONDARY: '#999' },
}));

import outputTotals from './output-totals.js';

const drop = (item, count, rate) =>
    `<div class="SkillActionDetail_drop__a"><div>${count}</div>` +
    `<div><svg><use href="/static/media/items_sprite.0a1b.svg#${item}"></use></svg></div><div>${rate}</div></div>`;

describe('essence totals', () => {
    afterEach(() => {
        document.body.innerHTML = '';
    });

    test('an essence above 5% is totalled when its name is not English', () => {
        const panel = document.createElement('div');
        panel.innerHTML =
            '<div class="SkillActionDetail_dropTable__b"><div class="SkillActionDetail_outputItems__c">' +
            '<div>1.5</div></div></div>' +
            `<div class="SkillActionDetail_dropTable__b"><div>${drop('milking_essence', 1, '20%')}` +
            `${drop('milking_essence', 2, '20%')}</div></div>`;
        document.body.appendChild(panel);
        const input = document.createElement('input');
        input.value = '100';
        // happy-dom has no layout, so give the text the browser would report
        panel.querySelectorAll('*').forEach((el) => {
            Object.defineProperty(el, 'innerText', { configurable: true, writable: true, value: el.textContent });
        });

        outputTotals.updateOutputTotals(panel, input);

        const essence = panel.querySelectorAll('[class*="SkillActionDetail_dropTable"]')[1];
        expect(essence.querySelectorAll('.mwi-output-total').length).toBeGreaterThan(0);
    });
});
