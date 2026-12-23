/** @vitest-environment happy-dom */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../core/config.js', () => ({
    default: { getSetting: vi.fn(() => true) },
}));

vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: vi.fn(() => () => {}),
        // Mirrors the real DOMObserver.onReady in its already-attached steady state
        onReady: vi.fn((name, callback) => {
            callback();
            return () => {};
        }),
    },
}));

const { default: collectableListingsSort } = await import('./collectable-listings-sort.js');
const { default: config } = await import('../../core/config.js');
const { getCleanupRegistryCensus } = await import('../../utils/cleanup-registry.js');

function buildRow({ status, hasCollect }) {
    const row = document.createElement('tr');
    const statusCell = document.createElement('td');
    statusCell.textContent = status;
    row.appendChild(statusCell);

    if (hasCollect) {
        const collectCell = document.createElement('td');
        const btn = document.createElement('button');
        btn.textContent = 'Collect';
        collectCell.appendChild(btn);
        row.appendChild(collectCell);
    } else {
        const linkCell = document.createElement('td');
        const btn = document.createElement('button');
        btn.textContent = 'Link';
        linkCell.appendChild(btn);
        row.appendChild(linkCell);
    }

    return row;
}

function buildTable(rowSpecs) {
    const table = document.createElement('table');
    table.className = 'MarketplacePanel_myListingsTable_xyz';
    const thead = document.createElement('thead');
    const headRow = document.createElement('tr');
    headRow.innerHTML = '<th>Status</th><th>Collect</th>';
    thead.appendChild(headRow);
    const tbody = document.createElement('tbody');
    for (const spec of rowSpecs) {
        tbody.appendChild(buildRow(spec));
    }
    table.appendChild(thead);
    table.appendChild(tbody);
    document.body.appendChild(table);
    return table;
}

beforeEach(() => {
    document.body.innerHTML = '';
    vi.clearAllMocks();
    config.getSetting.mockReturnValue(true);
});

afterEach(() => {
    collectableListingsSort.cleanup();
});

describe('collectableListingsSort._reorder()', () => {
    test('moves rows with a Collect button to the top, preserving relative order otherwise', () => {
        const table = buildTable([
            { status: 'Active', hasCollect: false },
            { status: 'Active', hasCollect: false },
            { status: 'Filled', hasCollect: true },
            { status: 'Active', hasCollect: false },
            { status: 'Filled', hasCollect: true },
        ]);

        collectableListingsSort._reorder(table);

        const statuses = Array.from(table.querySelectorAll('tbody tr')).map((r) => r.children[0].textContent);
        expect(statuses).toEqual(['Filled', 'Filled', 'Active', 'Active', 'Active']);
    });

    test('finds the rows to collect in a game set to another language, by the claims cell', () => {
        const table = buildTable([]);
        const tbody = table.querySelector('tbody');
        // The game's own row: the claims cell is always there, its button only when something waits
        const cell = (button) =>
            `<td><div class="MarketplacePanel_claimsContainer__29bqh"><div class="MarketplacePanel_claims__WmSFp"></div>${button}</div></td>`;
        tbody.innerHTML = `
            <tr><td>A</td>${cell('')}<td><button>链接</button></td><td><button>取消</button></td></tr>
            <tr><td>B</td>${cell('<button>收集</button>')}<td></td><td></td></tr>
            <tr><td>C</td>${cell('')}<td><button>链接</button></td><td><button>取消</button></td></tr>`;

        collectableListingsSort._reorder(table);

        expect([...tbody.querySelectorAll('tr')].map((row) => row.children[0].textContent)).toEqual(['B', 'A', 'C']);
    });

    test('does nothing when no row is collectable', () => {
        const table = buildTable([
            { status: 'Active', hasCollect: false },
            { status: 'Active', hasCollect: false },
        ]);
        const before = Array.from(table.querySelectorAll('tbody tr'));

        collectableListingsSort._reorder(table);

        const after = Array.from(table.querySelectorAll('tbody tr'));
        expect(after).toEqual(before);
    });

    test('does nothing when every row is collectable', () => {
        const table = buildTable([
            { status: 'Filled', hasCollect: true },
            { status: 'Filled', hasCollect: true },
        ]);
        const before = Array.from(table.querySelectorAll('tbody tr'));

        collectableListingsSort._reorder(table);

        const after = Array.from(table.querySelectorAll('tbody tr'));
        expect(after).toEqual(before);
    });

    test('is a no-op once already sorted (no further row movement)', () => {
        const table = buildTable([
            { status: 'Filled', hasCollect: true },
            { status: 'Active', hasCollect: false },
        ]);

        collectableListingsSort._reorder(table);
        const afterFirst = Array.from(table.querySelectorAll('tbody tr'));

        collectableListingsSort._reorder(table);
        const afterSecond = Array.from(table.querySelectorAll('tbody tr'));

        expect(afterSecond).toEqual(afterFirst);
    });

    test('yields to a manually-active column sort (▲/▼/# indicator present in the header)', () => {
        const table = buildTable([
            { status: 'Active', hasCollect: false },
            { status: 'Filled', hasCollect: true },
        ]);
        table.querySelector('thead th').textContent = 'Status ▲';
        const before = Array.from(table.querySelectorAll('tbody tr'));

        collectableListingsSort._reorder(table);

        const after = Array.from(table.querySelectorAll('tbody tr'));
        expect(after).toEqual(before);
    });

    test('resumes moving collectable rows to top once the manual sort indicator is cleared', () => {
        const table = buildTable([
            { status: 'Active', hasCollect: false },
            { status: 'Filled', hasCollect: true },
        ]);
        const statusHeader = table.querySelector('thead th');
        statusHeader.textContent = 'Status ▲';

        collectableListingsSort._reorder(table);
        expect(Array.from(table.querySelectorAll('tbody tr'))[0].children[0].textContent).toBe('Active');

        statusHeader.textContent = 'Status';
        collectableListingsSort._reorder(table);

        expect(Array.from(table.querySelectorAll('tbody tr'))[0].children[0].textContent).toBe('Filled');
    });

    test('yields to a saved drag order', () => {
        const table = buildTable([
            { status: 'Active', hasCollect: false },
            { status: 'Filled', hasCollect: true },
        ]);
        table.dataset.mwiManualListingOrder = 'true';

        collectableListingsSort._reorder(table);

        expect(Array.from(table.querySelectorAll('tbody tr'))[0].children[0].textContent).toBe('Active');
    });
});

describe('collectableListingsSort.initialize()', () => {
    test('does nothing when the setting is disabled', () => {
        config.getSetting.mockReturnValue(false);
        buildTable([
            { status: 'Active', hasCollect: false },
            { status: 'Filled', hasCollect: true },
        ]);

        collectableListingsSort.initialize();

        expect(collectableListingsSort.isInitialized).toBe(false);
    });

    test('reorders an already-present table on initialize', () => {
        const table = buildTable([
            { status: 'Active', hasCollect: false },
            { status: 'Filled', hasCollect: true },
        ]);

        collectableListingsSort.initialize();

        const statuses = Array.from(table.querySelectorAll('tbody tr')).map((r) => r.children[0].textContent);
        expect(statuses).toEqual(['Filled', 'Active']);
    });

    test('reorders when a row gains a Collect button in place (React reuses the <tr>, no add/remove)', async () => {
        const table = buildTable([
            { status: 'Active', hasCollect: false },
            { status: 'Active', hasCollect: false },
        ]);

        collectableListingsSort.initialize();

        // Simulate the game flipping the second listing to Filled: React mutates the existing
        // <tr>'s cells in place rather than replacing the row, so the tbody's own childList
        // never changes — only a subtree-scoped observer sees this.
        const secondRow = table.querySelectorAll('tbody tr')[1];
        secondRow.children[0].textContent = 'Filled';
        const collectCell = document.createElement('td');
        const btn = document.createElement('button');
        btn.textContent = 'Collect';
        collectCell.appendChild(btn);
        secondRow.replaceChild(collectCell, secondRow.children[1]);

        await Promise.resolve();
        await Promise.resolve();

        const statuses = Array.from(table.querySelectorAll('tbody tr')).map((r) => r.children[0].textContent);
        expect(statuses).toEqual(['Filled', 'Active']);
    });
});

describe('collectableListingsSort remounts', () => {
    test('a remounted table releases the previous mount observer instead of accumulating them', () => {
        const baseline = getCleanupRegistryCensus();
        const tables = [];
        for (let i = 0; i < 5; i++) {
            document.body.innerHTML = '';
            const table = buildTable([
                { status: 'Active', hasCollect: false },
                { status: 'Filled', hasCollect: true },
            ]);
            tables.push(table);
            collectableListingsSort._watchTable(table);
            // The same mount seen again (the catch-up and the class watcher both firing) adds nothing
            collectableListingsSort._watchTable(table);
        }

        const census = getCleanupRegistryCensus();
        expect(census.observers - baseline.observers).toBe(1);
        expect(census.cleanups - baseline.cleanups).toBe(0);
        expect(collectableListingsSort.currentTbody).toBe(tables[4].querySelector('tbody'));
    });

    test('cleanup releases the current mount observer', () => {
        const baseline = getCleanupRegistryCensus().observers;
        const table = buildTable([{ status: 'Active', hasCollect: false }]);
        collectableListingsSort._watchTable(table);
        expect(getCleanupRegistryCensus().observers).toBe(baseline + 1);

        collectableListingsSort.cleanup();
        expect(getCleanupRegistryCensus().observers).toBe(baseline);
        expect(collectableListingsSort.currentTbody).toBeNull();
    });
});
