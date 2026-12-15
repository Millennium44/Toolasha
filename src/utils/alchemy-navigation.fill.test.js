/** @vitest-environment happy-dom */

import { describe, test, expect, beforeEach, vi } from 'vitest';

vi.mock('../core/data-manager.js', () => ({ default: { getInventory: () => [], getCurrentCharacterId: () => 'c1' } }));
vi.mock('./action-panel-helper.js', () => ({
    findActionInput: (panel) => panel.querySelector('[class*="maxActionCountInput"] input'),
}));

const { fillAlchemyCount } = await import('./alchemy-navigation.js');

const panelHtml = (itemId, enhancement = '') => `
<div class="SkillActionDetail_alchemyComponent__1">
  <div class="SkillActionDetail_itemRequirements__1">
    <div class="Item_itemContainer__1"><svg><use href="/sprite.svg#${itemId}"></use></svg>
      ${enhancement ? `<div class="Item_enhancementLevel__1">${enhancement}</div>` : ''}</div>
  </div>
  <div class="SkillActionDetail_maxActionCountInput__1"><input type="text" value="" /></div>
</div>`;
const schedule = (fn, ms) => setTimeout(fn, Math.min(ms, 1));

describe('fillAlchemyCount', () => {
    beforeEach(() => {
        document.body.innerHTML = '';
    });

    test('fills the Repeat box once the panel shows the wanted item, rounding up, and presses nothing', async () => {
        document.body.innerHTML = panelHtml('elusiveness');
        const click = vi.fn();
        document.body.addEventListener('click', click);
        expect(await fillAlchemyCount('/items/elusiveness', 8.2, schedule)).toBe(true);
        expect(document.querySelector('input').value).toBe('9');
        expect(click).not.toHaveBeenCalled();
    });

    test('waits for a panel that mounts late', async () => {
        setTimeout(() => {
            document.body.innerHTML = panelHtml('elusiveness');
        }, 5);
        expect(await fillAlchemyCount('/items/elusiveness', 3, schedule)).toBe(true);
        expect(document.querySelector('input').value).toBe('3');
    });

    test('leaves the box alone for another item, an enhanced stack, a zero count or a cancelled wait', async () => {
        document.body.innerHTML = panelHtml('vampirism');
        expect(await fillAlchemyCount('/items/elusiveness', 3, schedule)).toBe(false);
        document.body.innerHTML = panelHtml('elusiveness', '+3');
        expect(await fillAlchemyCount('/items/elusiveness', 3, schedule)).toBe(false);
        document.body.innerHTML = panelHtml('elusiveness');
        expect(await fillAlchemyCount('/items/elusiveness', 0, schedule)).toBe(false);
        expect(await fillAlchemyCount('/items/elusiveness', 3, schedule, () => false)).toBe(false);
        expect(document.querySelector('input').value).toBe('');
    });
});
