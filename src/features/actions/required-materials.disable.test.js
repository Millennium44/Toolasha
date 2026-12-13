/**
 * @vitest-environment happy-dom
 *
 * Required Materials switched off with an action panel open: the lines go, and typing or clicking in the panel
 * does not bring them back.
 */
import { describe, test, expect, vi, afterEach } from 'vitest';

vi.mock('../../core/config.js', () => ({ default: { COLOR_LOSS: 'red', COLOR_PROFIT: 'green' } }));
vi.mock('../../core/data-manager.js', () => ({ default: { on: () => {}, off: () => {} } }));
vi.mock('../../utils/material-calculator.js', () => ({
    calculateMaterialRequirements: () => [{ isUpgradeItem: false, required: 10, queued: 0, missing: 4 }],
    isArtisanTeaOutOfStock: () => true,
}));
vi.mock('../../utils/action-panel-helper.js', async (importOriginal) => ({
    ...(await importOriginal()),
    findActionInput: (panel) => panel.querySelector('input'),
    onActionPanelsRefresh: () => () => {},
    onDetailPanel: () => () => {},
    resolveDetailPanel: () => ({ actionHrid: '/actions/crafting/furious_spear' }),
}));

const { default: requiredMaterials } = await import('./required-materials.js');

const lines = () => document.querySelectorAll('.mwi-required-materials, .mwi-artisan-warning');

afterEach(() => {
    requiredMaterials.disable();
    vi.useRealTimers();
    document.body.innerHTML = '';
});

describe('required materials switched off with a panel open', () => {
    test('a typed amount or a click does not bring the lines back, and switching on again does', () => {
        vi.useFakeTimers();
        document.body.innerHTML = `
            <div class="SkillActionDetail_skillActionDetail__x">
                <input value="10">
                <div class="SkillActionDetail_itemRequirements__x">
                    <span class="SkillActionDetail_inputCount__x">1</span>
                    <div class="Item_item__x"></div>
                </div>
            </div>`;
        const panel = document.body.firstElementChild;
        const input = panel.querySelector('input');
        requiredMaterials.initialize();
        expect(lines()).toHaveLength(2);

        // A click redraws a moment later, so one can still be waiting when the switch goes off
        panel.click();
        requiredMaterials.disable();
        expect(lines()).toHaveLength(0);

        input.dispatchEvent(new Event('input', { bubbles: true }));
        panel.click();
        vi.advanceTimersByTime(100);
        expect(lines()).toHaveLength(0);

        requiredMaterials.initialize();
        expect(lines()).toHaveLength(2);
    });
});
