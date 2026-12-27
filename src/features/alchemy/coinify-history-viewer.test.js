/** @vitest-environment happy-dom */

import { describe, test, expect, beforeEach } from 'vitest';
import { coinifyHistoryViewer } from './coinify-history-viewer.js';

/**
 * Builds the minimal modal DOM renderTable() expects: the table container,
 * controls, badges and pagination hosts it queries for by class.
 * @returns {HTMLElement}
 */
function buildModal() {
    const modal = document.createElement('div');
    modal.innerHTML = `
        <div class="mwi-coinify-history-controls"></div>
        <div class="mwi-coinify-history-badges"></div>
        <div class="mwi-coinify-history-table-container"></div>
        <div class="mwi-coinify-history-pagination"></div>
    `;
    document.body.appendChild(modal);
    return modal;
}

describe('coinify history viewer - icon-only header accessibility', () => {
    beforeEach(() => {
        document.body.innerHTML = '';
        coinifyHistoryViewer.modal = buildModal();
        coinifyHistoryViewer.sessions = [];
        coinifyHistoryViewer.filteredSessions = [];
        coinifyHistoryViewer.filters = {
            dateFrom: null,
            dateTo: null,
            selectedInputItems: [],
        };
    });

    test('Catalyst of Coinification column header exposes its label as an accessible name', () => {
        coinifyHistoryViewer.renderTable();

        const headers = Array.from(coinifyHistoryViewer.modal.querySelectorAll('thead th'));
        // Column order: Session Start, Input Item, Enh. Level, Attempts, Successes,
        // Success Rate, Expected, Coins Earned, Catalyst of Coinification, Prime Catalyst, Profit, (delete)
        const catalystHeader = headers[8];

        expect(catalystHeader.getAttribute('aria-label')).toBe('Catalyst of Coinification');
        expect(catalystHeader.title).toBe('Catalyst of Coinification');
        expect(catalystHeader.textContent.trim()).toBe('');
    });

    test('Prime Catalyst column header exposes its label as an accessible name', () => {
        coinifyHistoryViewer.renderTable();

        const headers = Array.from(coinifyHistoryViewer.modal.querySelectorAll('thead th'));
        const primeCatalystHeader = headers[9];

        expect(primeCatalystHeader.getAttribute('aria-label')).toBe('Prime Catalyst');
        expect(primeCatalystHeader.title).toBe('Prime Catalyst');
        expect(primeCatalystHeader.textContent.trim()).toBe('');
    });

    test('per-row delete button exposes an accessible name matching its tooltip', () => {
        const session = {
            id: 's1',
            startTime: Date.now(),
            inputItemHrid: '/items/coin',
            enhancementLevel: 0,
            totalAttempts: 10,
            totalSuccesses: 5,
            totalCoinsEarned: 100,
            catalystOfCoinificationUsed: 0,
            primeCatalystUsed: 0,
        };
        coinifyHistoryViewer.sessions = [session];
        coinifyHistoryViewer.filteredSessions = [session];
        // Pre-seed the profit cache so renderTable doesn't need to recompute
        // profit from full market/pricing data for this row.
        coinifyHistoryViewer.profitCache.set(session.id, {
            profit: 10,
            revenue: 100,
            inputUnpriced: true,
            netConsumed: 1,
            catalystCost: 0,
        });

        coinifyHistoryViewer.renderTable();

        const deleteBtn = coinifyHistoryViewer.modal.querySelector('tbody button[aria-label="Delete this session"]');
        expect(deleteBtn).not.toBeNull();
        expect(deleteBtn.title).toBe('Delete this session');
    });
});

/** A button at a known place; `scrollPage` moves it up and announces the scroll, as scrolling would */
function placeFollowAnchor(element, top = 100) {
    element.getBoundingClientRect = () => ({ top, bottom: top + 20, left: 10, right: 90, width: 80, height: 20 });
    return element;
}
function scrollFollowPage(element) {
    placeFollowAnchor(element, 60);
    document.dispatchEvent(new Event('scroll'));
}

describe('coinify history: a column filter popup follows its button', () => {
    afterEach(() => {
        coinifyHistoryViewer.closeActiveFilterPopup();
        document.body.innerHTML = '';
    });

    test('moves with a scroll, and not once closed', () => {
        document.body.innerHTML = '';
        const modal = document.createElement('div');
        modal.innerHTML = ['controls', 'badges', 'table-container', 'pagination']
            .map((part) => `<div class="mwi-coinify-history-${part}"></div>`)
            .join('');
        document.body.appendChild(modal);
        coinifyHistoryViewer.modal = modal;
        coinifyHistoryViewer.sessions = [];
        coinifyHistoryViewer.filteredSessions = [];
        coinifyHistoryViewer.filters = { dateFrom: null, dateTo: null, selectedInputItems: [] };
        coinifyHistoryViewer.renderTable();
        const button = placeFollowAnchor(modal.querySelector('thead button[data-filter-column]'));
        button.click();
        const popup = coinifyHistoryViewer.activeFilterPopup;
        expect(popup.style.top).toBe('125px');
        scrollFollowPage(button);
        expect(popup.style.top).toBe('85px');
        coinifyHistoryViewer.closeActiveFilterPopup();
        placeFollowAnchor(button, 10);
        document.dispatchEvent(new Event('scroll'));
        expect(popup.style.top).toBe('85px');
    });
});
