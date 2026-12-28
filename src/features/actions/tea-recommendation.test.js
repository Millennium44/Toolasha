/** @vitest-environment happy-dom */
/**
 * Regression coverage for the "leans on an unpriced material" warning in the tea
 * recommendation popup.
 *
 * tea-optimizer.js's findOptimalTeas()/calculateSkillPerformance() compute a
 * `hasMissingPrices` flag whenever a counted action's gold score depends on an item with no
 * price data (treated as free rather than excluded — see actionHasUnpricedMaterials). Before
 * this fix nothing in the UI read that flag, so a gold recommendation could rest on a free-item
 * assumption with no visible sign of it.
 *
 * tea-recommendation.js builds its popup with direct DOM calls and has no happy-dom test file —
 * a full render test would mean standing up a DOM environment and mocking every dependency
 * (config, dataManager, domObserver, actionFilter, alchemyProfit) just to check one conditional.
 * shouldWarnUnpriced() is the pure decision this file makes wherever it draws the marker, so it
 * is extracted and tested directly instead.
 */
import { describe, test, expect } from 'vitest';

import {
    shouldWarnUnpriced,
    headlineValueText,
    goldDefinition,
    buildXpFloorSection,
    keepOnScreen,
} from './tea-recommendation.js';

describe('shouldWarnUnpriced', () => {
    test('warns for a gold recommendation that leans on an unpriced material', () => {
        expect(shouldWarnUnpriced('gold', true)).toBe(true);
    });

    test('does not warn for a gold recommendation with fully priced materials', () => {
        expect(shouldWarnUnpriced('gold', false)).toBe(false);
    });

    test('never warns for xp, even if the flag is somehow set', () => {
        expect(shouldWarnUnpriced('xp', true)).toBe(false);
    });

    test('treats a missing/undefined flag as false (older or partial results)', () => {
        expect(shouldWarnUnpriced('gold', undefined)).toBe(false);
    });
});

describe('headlineValueText', () => {
    test('a gold headline resting on missing prices reads n/a (estimated)', () => {
        expect(headlineValueText('gold', { avgScore: 1500, hasMissingPrices: true })).toBe('n/a (estimated)');
    });

    test('a fully priced gold headline shows the number', () => {
        expect(headlineValueText('gold', { avgScore: 1500, hasMissingPrices: false })).toBe('1.5K');
    });

    test('an xp headline never reads n/a, and no result reads 0', () => {
        expect(headlineValueText('xp', { avgScore: 1500, hasMissingPrices: true })).toBe('1.5K');
        expect(headlineValueText('gold', null)).toBe('0');
    });
});

/** @returns {string} */
const floorTitle = () => buildXpFloorSection({ status: 'no-gold', floorPercent: 90 }).firstChild.title;

describe('what the gold figure counts', () => {
    test('a skill: for the most profitable action, after sell tax and tea cost', () => {
        expect(goldDefinition(null)).toBe('For the most profitable action here, after sell tax and tea cost.');
        expect(goldDefinition(null, 'Milk')).toBe('For this action, after sell tax and tea cost.');
    });

    test('an alchemy item is taxed whatever the setting says', () => {
        expect(goldDefinition({ actionType: 'coinify' })).toContain('after any sell tax and tea cost');
    });

    test('the XP floor line says it too', () => {
        expect(floorTitle()).toContain('this one action or item, after any sell tax and tea cost');
    });
});

describe('keepOnScreen', () => {
    test('a popup flipped above the top of the window is held on it, with its own scroll', () => {
        const popup = document.createElement('div');

        expect(keepOnScreen(popup, -140)).toBe(8);
        expect(popup.style.maxHeight).toBe(`${window.innerHeight - 16}px`);
        expect(popup.style.overflowY).toBe('auto');
    });

    test('one that fits above the button is left as it is', () => {
        const popup = document.createElement('div');

        expect(keepOnScreen(popup, 200)).toBe(200);
        expect(popup.style.maxHeight).toBe('');
    });
});
