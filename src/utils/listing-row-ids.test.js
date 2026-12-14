/** @vitest-environment happy-dom */
import { afterEach, describe, expect, test } from 'vitest';
import { listingIdsByRow } from './listing-row-ids.js';
import { installRowKeys, removeRowKeys } from '../__fixtures__/react-row-keys.js';

afterEach(() => {
    removeRowKeys();
    document.body.innerHTML = '';
});

function table(n) {
    document.body.innerHTML = `<table><tbody>${'<tr></tr>'.repeat(n)}</tbody></table>`;
    const tbody = document.querySelector('tbody');
    return { tbody, rows: [...tbody.querySelectorAll('tr')] };
}

describe('listingIdsByRow', () => {
    test('reads each row key as a string id, leaving unkeyed rows out', () => {
        const { tbody, rows } = table(3);
        installRowKeys(tbody, [
            [rows[0], '165152484'],
            [rows[1], null],
            [rows[2], '165152485'],
        ]);
        const ids = listingIdsByRow(tbody);
        expect(ids.get(rows[0])).toBe('165152484');
        expect(ids.has(rows[1])).toBe(false);
        expect(ids.get(rows[2])).toBe('165152485');
    });

    test('ignores a non-numeric key and an absent React root', () => {
        const { tbody, rows } = table(1);
        expect(listingIdsByRow(tbody).size).toBe(0);
        installRowKeys(tbody, [[rows[0], 'row-0']]);
        expect(listingIdsByRow(tbody).size).toBe(0);
    });
});
