/**
 * @vitest-environment happy-dom
 *
 * Stock, teas and house buffs change what a craft needs while the action panel stays open with the same
 * amount typed, so the Required/Missing lines redraw on those events.
 */
import { describe, test, expect, vi, afterEach } from 'vitest';

const world = vi.hoisted(() => ({ handlers: {}, required: 100 }));

vi.mock('../../core/config.js', () => ({
    default: { COLOR_LOSS: 'red', COLOR_PROFIT: 'green', getSetting: () => true },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getActionDetails: () => null,
        on: (event, handler) => (world.handlers[event] ??= []).push(handler),
        off: (event, handler) => {
            world.handlers[event] = (world.handlers[event] || []).filter((h) => h !== handler);
        },
    },
}));
vi.mock('../../utils/material-calculator.js', () => ({
    calculateMaterialRequirements: () => [{ isUpgradeItem: false, required: world.required, queued: 0, missing: 0 }],
    isArtisanTeaOutOfStock: () => false,
}));
vi.mock('../../utils/action-panel-helper.js', async (importOriginal) => ({
    ...(await importOriginal()),
    resolveDetailPanel: () => ({ actionHrid: '/actions/crafting/furious_spear' }),
    onDetailPanel: () => () => {},
}));

const { default: requiredMaterials } = await import('./required-materials.js');

const emit = (event) => (world.handlers[event] || []).forEach((handler) => handler({}));

function openPanel() {
    document.body.innerHTML = `
        <div class="SkillActionDetail_skillActionDetail__x">
            <div class="SkillActionDetail_maxActionCountInput__y"><input value="10"></div>
            <div class="SkillActionDetail_itemRequirements__x">
                <span class="SkillActionDetail_inputCount__x">1</span>
                <div class="Item_item__x"></div>
            </div>
            <div class="SkillActionDetail_dropTable__z"><div class="SkillActionDetail_outputItems__w">
                <div><span>1.5</span> <span>~100%</span></div></div></div>
        </div>`;
    return document.body.firstElementChild;
}

afterEach(() => {
    requiredMaterials.disable();
    vi.useRealTimers();
    document.body.innerHTML = '';
});

describe('figures on an open panel follow data events', () => {
    test.each(['items_updated', 'consumables_updated', 'buffs_updated'])('required materials after %s', (event) => {
        vi.useFakeTimers();
        const panel = openPanel();
        world.required = 100;
        requiredMaterials.initialize();
        const line = () => panel.querySelector('.mwi-required-materials').textContent;
        expect(line()).toContain('100');

        world.required = 88;
        emit(event);
        vi.advanceTimersByTime(300);
        expect(line()).toContain('88');

        requiredMaterials.disable();
        expect(world.handlers[event]).toHaveLength(0);
    });
});
