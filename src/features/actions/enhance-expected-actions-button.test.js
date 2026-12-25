/** @vitest-environment happy-dom
 *
 * The enhancing "E" button: the expected action count it fills, and every way it can end.
 * The panel markup follows the shapes the existing readers are tested against
 * (enhancement-display.ui-readers.test.js): a Target Level and a Protect From Level label beside
 * their inputs, the protection slot's sprite, the input tile's "+N" badge, the Repeat field.
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';

const state = vi.hoisted(() => ({
    enabled: true,
    paramsThrow: false,
    attemptsNoise: 0,
    params: {
        enhancingLevel: 120,
        houseLevel: 8,
        toolBonus: 12,
        speedBonus: 0,
        teas: { blessed: false },
        guzzlingBonus: 1,
        blessedTeaBonus: 0.01,
        conservation: 0,
    },
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => (key === 'enhanceSim_expectedActionsButton' ? state.enabled : false),
        getSettingValue: (_key, fallback) => fallback,
        toggleSetting: () => {},
        COLOR_XP_RATE: '#ffdd88',
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => ({ itemDetailMap: { '/items/sword': { itemLevel: 40 } } }),
        getItemDetails: () => null,
        getActionDetails: () => null,
        getCurrentActions: () => [],
        getPersonalBuffFlatBoost: () => 0,
    },
}));
vi.mock('../../utils/enhancement-config.js', () => ({
    getEnhancingParams: () => {
        if (state.paramsThrow) throw new Error('no params');
        return state.params;
    },
}));
vi.mock('../../api/marketplace.js', () => ({ default: { getPrice: () => null, on: () => {} } }));
vi.mock('../../utils/profit-helpers.js', () => ({ resolveItemPrice: () => ({ price: 0 }) }));
vi.mock('../../utils/enhancement-input-pricing.js', () => ({
    priceMaterial: () => ({ price: null, unpriced: true }),
    priceGuarded: () => ({ price: null, unpriced: true }),
    priceMirror: () => ({ price: null, unpriced: true }),
    priceBase: () => ({ price: null, unpriced: true }),
}));
vi.mock('../../utils/tester-shop.js', () => ({
    testerShopEnabled: () => false,
    testerGearPrice: () => null,
    MIRROR_HRID: '/items/philosophers_mirror',
}));
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    marketUndercutAlerts: () => null,
    marketDepthCap: () => null,
    guildMemberSkills: () => null,
    missingMaterialsButton: () => null,
}));
vi.mock('../../utils/enhancement-calculator.js', async (importOriginal) => {
    const original = await importOriginal();
    return {
        ...original,
        // Lets a test put float noise just above a whole number of attempts
        calculateEnhancement: (input) => {
            const result = original.calculateEnhancement(input);
            return state.attemptsNoise
                ? { ...result, attempts: Math.ceil(result.attempts) + state.attemptsNoise }
                : result;
        },
    };
});
vi.mock('../../utils/dom-observer-helpers.js', () => ({ createMutationWatcher: () => () => {} }));

import { calculateEnhancement } from '../../utils/enhancement-calculator.js';
import {
    computeExpectedActions,
    syncExpectedActionsButton,
    removeExpectedActionsButton,
    EXPECTED_ACTIONS_BUTTON_CLASS,
} from './enhance-expected-actions-button.js';

const SVG = 'http://www.w3.org/2000/svg';

/** What the calculator says for the same run, asked directly */
function direct({ start, target, protectFrom = 0 }) {
    const p = state.params;
    return calculateEnhancement({
        enhancingLevel: p.enhancingLevel,
        houseLevel: p.houseLevel,
        toolBonus: p.toolBonus,
        speedBonus: p.speedBonus,
        itemLevel: 40,
        startLevel: start,
        targetLevel: target,
        protectFrom,
        blessedTea: false,
        guzzlingBonus: p.guzzlingBonus,
        blessedTeaBonus: p.blessedTeaBonus,
        conservation: 0,
    }).attempts;
}

/**
 * An enhancing panel.
 * @param {Object} [o]
 * @param {number|null} [o.current] - Input tile's level (0 = no badge), null = no item tile
 * @param {string} [o.target] - Target Level input value
 * @param {string} [o.protectFrom] - Protect From Level input value
 * @param {string|null} [o.protection] - Protection slot sprite id, null = empty slot
 */
function panel({ current = 0, target = '10', protectFrom = '0', protection = null } = {}) {
    const el = document.createElement('div');
    const tile =
        current === null
            ? ''
            : `<div class="SkillActionDetail_primaryItemSelectorContainer__a"><div class="Item_item__b">` +
              (current > 0 ? `<div class="Item_enhancementLevel__c">+${current}</div>` : '') +
              `</div></div>`;
    el.innerHTML =
        tile +
        `<div class="SkillActionDetail_enhancingMaxLevelInputContainer__d"><div>Target Level</div><input type="number" value="${target}"></div>` +
        `<div class="SkillActionDetail_protectionMinLevelInputContainer__e"><div>Protect From Level</div><input type="number" value="${protectFrom}"></div>` +
        `<div class="SkillActionDetail_protectionItemInputContainer__f"></div>` +
        `<div class="SkillActionDetail_maxActionCountInput__g"><div>Repeat</div><input type="text" value="∞">` +
        `<button class="game">1</button><button class="game">∞</button></div>`;
    if (protection) {
        const svg = document.createElementNS(SVG, 'svg');
        const use = document.createElementNS(SVG, 'use');
        use.setAttribute('href', `/static/media/items_sprite.abc.svg#${protection}`);
        svg.appendChild(use);
        el.querySelector('[class*="protectionItemInputContainer"]').appendChild(svg);
    }
    document.body.appendChild(el);
    return el;
}

const button = (p) => p.querySelector(`.${EXPECTED_ACTIONS_BUTTON_CLASS}`);
const repeat = (p) => p.querySelector('[class*="maxActionCountInput"] input');

beforeEach(() => {
    document.body.innerHTML = '';
    state.enabled = true;
    state.paramsThrow = false;
    state.attemptsNoise = 0;
});

describe('the count it computes', () => {
    test('from the current level to the target, rounded up, never below 1', () => {
        const p = panel({ current: 3, target: '9' });
        const result = computeExpectedActions(p, '/items/sword');
        const expected = direct({ start: 3, target: 9 });
        expect(result).toMatchObject({ ok: true, current: 3, target: 9 });
        expect(result.count).toBe(Math.max(1, Math.ceil(expected)));
        // Starting above +0 is cheaper than starting from +0
        expect(result.count).toBeLessThan(Math.ceil(direct({ start: 0, target: 9 })));
    });

    test('float noise just above a whole number does not add an attempt (the bill rounds the same way)', () => {
        const whole = Math.ceil(direct({ start: 3, target: 9 }));
        state.attemptsNoise = 1e-11;
        const result = computeExpectedActions(panel({ current: 3, target: '9' }), '/items/sword');
        expect(result.count).toBe(whole);
    });

    test('no badge reads as +0', () => {
        const result = computeExpectedActions(panel({ current: 0, target: '5' }), '/items/sword');
        expect(result.count).toBe(Math.ceil(direct({ start: 0, target: 5 })));
    });

    test('with a protection item, protection starts at the Protect From Level', () => {
        const p = panel({ current: 0, target: '12', protectFrom: '7', protection: 'cheese_sword' });
        const result = computeExpectedActions(p, '/items/sword');
        expect(result.count).toBe(Math.ceil(direct({ start: 0, target: 12, protectFrom: 7 })));
        expect(result.count).not.toBe(Math.ceil(direct({ start: 0, target: 12 })));
    });

    test('with a protection item, a Protect From Level of 0 or 1 means never protect (as the panel table)', () => {
        for (const level of ['0', '1']) {
            const p = panel({ current: 0, target: '12', protectFrom: level, protection: 'cheese_sword' });
            expect(computeExpectedActions(p, '/items/sword').count).toBe(Math.ceil(direct({ start: 0, target: 12 })));
        }
    });

    test('with no protection item there is no protection, whatever the level says', () => {
        const p = panel({ current: 0, target: '12', protectFrom: '5', protection: null });
        expect(computeExpectedActions(p, '/items/sword').count).toBe(Math.ceil(direct({ start: 0, target: 12 })));
    });

    test('a Protect From Level above the target never fires', () => {
        const p = panel({ current: 0, target: '6', protectFrom: '9', protection: 'cheese_sword' });
        expect(computeExpectedActions(p, '/items/sword').count).toBe(Math.ceil(direct({ start: 0, target: 6 })));
    });
});

describe('every way it can end without a count', () => {
    test('target at or below the current level', () => {
        const equal = computeExpectedActions(panel({ current: 5, target: '5' }), '/items/sword');
        expect(equal.ok).toBe(false);
        expect(equal.reason).toContain('not above');
        expect(computeExpectedActions(panel({ current: 8, target: '3' }), '/items/sword').ok).toBe(false);
    });

    test('no item selected', () => {
        expect(computeExpectedActions(panel({ current: null }), '/items/sword').ok).toBe(false);
        expect(computeExpectedActions(panel({ current: 0 }), null).ok).toBe(false);
        expect(computeExpectedActions(panel({ current: 0 }), '/items/not_in_the_game').reason).toContain('Select');
    });

    test('an empty or out-of-range Target Level', () => {
        expect(computeExpectedActions(panel({ target: '' }), '/items/sword').ok).toBe(false);
        expect(computeExpectedActions(panel({ target: '25' }), '/items/sword').ok).toBe(false);
    });

    test("a Philosopher's Mirror fills one action per level", () => {
        const p = panel({ current: 3, target: '6', protection: 'philosophers_mirror' });
        expect(computeExpectedActions(p, '/items/sword')).toMatchObject({ ok: true, count: 3, target: 6 });
        syncExpectedActionsButton(p, '/items/sword');
        button(p).click();
        expect(repeat(p).value).toBe('3');
    });

    test('a mirror below Protect From says those attempts are ordinary', () => {
        const p = panel({ current: 3, target: '6', protectFrom: '5', protection: 'philosophers_mirror' });
        const result = computeExpectedActions(p, '/items/sword');
        expect(result).toMatchObject({ ok: true, count: 3 });
        expect(result.headline).toContain('if none below +5 fails');
    });

    test("a Philosopher's Mirror on a +0 item, which the game never runs", () => {
        const p = panel({ current: 0, target: '10', protection: 'philosophers_mirror' });
        const result = computeExpectedActions(p, '/items/sword');
        expect(result.ok).toBe(false);
        expect(result.reason).toContain('Mirror');
    });

    test('a calculator failure', () => {
        const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
        state.paramsThrow = true;
        const result = computeExpectedActions(panel({ current: 0, target: '10' }), '/items/sword');
        expect(result.ok).toBe(false);
        expect(result.reason).toContain('could not work out');
        spy.mockRestore();
    });
});

describe('the button', () => {
    test('sits after the game buttons beside the Repeat field, titled with the figure', () => {
        const p = panel({ current: 2, target: '8' });
        syncExpectedActionsButton(p, '/items/sword');
        const btn = button(p);
        expect(btn.textContent).toBe('E');
        expect(btn.previousElementSibling.textContent).toBe('∞');
        expect(btn.disabled).toBe(false);
        const count = Math.ceil(direct({ start: 2, target: 8 }));
        expect(btn.title).toBe(`Expected ${count} actions from +2 to +8`);
    });

    test('pressing it fills the Repeat field through an input event', () => {
        const p = panel({ current: 2, target: '8' });
        syncExpectedActionsButton(p, '/items/sword');
        const events = [];
        repeat(p).addEventListener('input', () => events.push(repeat(p).value));
        button(p).click();
        expect(repeat(p).value).toBe(String(Math.ceil(direct({ start: 2, target: 8 }))));
        expect(events).toHaveLength(1);
    });

    test('a press works the count out from the panel as it is then, not as last drawn', () => {
        const p = panel({ current: 0, target: '5' });
        syncExpectedActionsButton(p, '/items/sword');
        p.querySelector('[class*="enhancingMaxLevelInputContainer"] input').value = '9';
        button(p).click();
        expect(repeat(p).value).toBe(String(Math.ceil(direct({ start: 0, target: 9 }))));
    });

    test('a press that now has no answer fills nothing and disables the button', () => {
        const p = panel({ current: 0, target: '5' });
        syncExpectedActionsButton(p, '/items/sword');
        p.querySelector('[class*="enhancingMaxLevelInputContainer"] input').value = '';
        button(p).click();
        expect(repeat(p).value).toBe('∞');
        expect(button(p).disabled).toBe(true);
    });

    test('disabled with a reason when the target is not above the current level', () => {
        const p = panel({ current: 6, target: '4' });
        syncExpectedActionsButton(p, '/items/sword');
        expect(button(p).disabled).toBe(true);
        expect(button(p).title).toContain('not above');
        button(p).click();
        expect(repeat(p).value).toBe('∞');
    });

    test('disabled with a reason when no item is selected', () => {
        const p = panel({ current: null });
        syncExpectedActionsButton(p, null);
        expect(button(p).disabled).toBe(true);
        expect(button(p).title).toContain('Select an item');
    });

    test('taking a mirror out of the slot and syncing enables the button with a count', () => {
        const p = panel({ current: 0, target: '8', protection: 'philosophers_mirror' });
        syncExpectedActionsButton(p, '/items/sword');
        expect(button(p).disabled).toBe(true);
        p.querySelector('[class*="protectionItemInputContainer"]').innerHTML = '';
        syncExpectedActionsButton(p, '/items/sword');
        expect(button(p).disabled).toBe(false);
        button(p).click();
        expect(repeat(p).value).toBe(String(Math.ceil(direct({ start: 0, target: 8 }))));
    });

    test('syncing again keeps one button', () => {
        const p = panel({ current: 0, target: '5' });
        syncExpectedActionsButton(p, '/items/sword');
        syncExpectedActionsButton(p, '/items/sword');
        expect(p.querySelectorAll(`.${EXPECTED_ACTIONS_BUTTON_CLASS}`)).toHaveLength(1);
    });

    test('the setting off takes it away; the panel without a Repeat field has none', () => {
        const p = panel({ current: 0, target: '5' });
        syncExpectedActionsButton(p, '/items/sword');
        state.enabled = false;
        syncExpectedActionsButton(p, '/items/sword');
        expect(button(p)).toBeNull();

        state.enabled = true;
        const bare = document.createElement('div');
        document.body.appendChild(bare);
        syncExpectedActionsButton(bare, '/items/sword');
        expect(button(bare)).toBeNull();
    });

    test('removeExpectedActionsButton clears it (the Current Action tab)', () => {
        const p = panel({ current: 0, target: '5' });
        syncExpectedActionsButton(p, '/items/sword');
        removeExpectedActionsButton(p);
        expect(button(p)).toBeNull();
    });
});
