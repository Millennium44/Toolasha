/**
 * Two copies of one data line, one recorded without the sender's look (chat icons, name color) — by a 3.95
 * build, or a backlog that left it out — and one with it. Whichever copy a merge keeps, the line keeps the look,
 * no line is dropped or added, and merging again changes nothing (two tabs must not re-dirty each other).
 */

import { afterEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../core/storage.js', () => ({ default: { isQuotaExceeded: () => false } }));
vi.mock('../../core/data-manager.js', () => ({ default: { getCurrentCharacterId: () => '101' } }));
vi.mock('../../utils/character-key.js', () => ({ characterKey: (base) => `${base}_101` }));
vi.mock('../../utils/marketplace-tabs.js', () => ({ navigateToMarketplace: vi.fn() }));
vi.mock('../../utils/profile-command.js', () => ({
    openPlayerProfile: vi.fn(),
    VALID_PLAYER_NAME_RE: /^[A-Za-z0-9_]+$/,
}));
vi.mock('./chat-history-writer.js', async (importOriginal) => ({
    ...(await importOriginal()),
    defaultWriterEnvironment: () => null,
}));

import chatHistoryPersistence, { mergeLists } from './chat-history-persistence.js';
import { wireEntryFrom, wireEntryOf, wireLineFrom } from './chat-wire-line.js';

const CHAN = '/chat_channel_types/trade';
const TAB = `tab2:ch:${CHAN}`;

const message = (id, second, look = {}) => ({
    id,
    chan: CHAN,
    t: `2026-10-01T12:00:${String(second).padStart(2, '0')}.000Z`,
    cId: 5,
    sName: 'Ann',
    m: `hello ${id}`,
    ...look,
});

const line = (id, second, look) => wireLineFrom(wireEntryFrom(message(id, second, look)));

const ICONS = { specIcon: '/chat_icons/holy_supporter', icon: '/chat_icons/wizard' };
const COLOR = { color: '/name_colors/coral' };
const FULL = { ...ICONS, ...COLOR };

const looksOf = (list) =>
    list.map((html) => {
        const entry = wireEntryOf(html);
        return { id: entry.id, specIcon: entry.specIcon, icon: entry.icon, color: entry.color };
    });

afterEach(() => chatHistoryPersistence.reset());

describe('merging two copies of a data line', () => {
    test('keeps the look whichever side carries it, in either order', () => {
        const plain = [line('1', 1), line('2', 2), line('3', 3)];
        const dressed = [line('2', 2, FULL)];
        const one = mergeLists(plain, dressed, true);
        const other = mergeLists(dressed, plain, true);
        expect(one).toHaveLength(3);
        expect(other).toEqual(one);
        expect(looksOf(one)[1]).toEqual({ id: '2', ...FULL });
        // The lines nobody dressed are untouched
        expect(one[0]).toBe(line('1', 1));
        expect(one[2]).toBe(line('3', 3));
    });

    test('settles: merging the result with either copy again gives it back', () => {
        const merged = mergeLists([line('2', 2)], [line('2', 2, FULL)], true);
        expect(mergeLists(merged, [line('2', 2)], true)).toEqual(merged);
        expect(mergeLists([line('2', 2)], merged, true)).toEqual(merged);
        expect(mergeLists(merged, [line('2', 2, FULL)], true)).toEqual(merged);
    });

    test('three copies in one list fold into one carrying every field any of them had', () => {
        const base = [line('7', 7), line('7', 7, ICONS), line('8', 8), line('7', 7, COLOR)];
        const merged = mergeLists(base, [], true);
        expect(looksOf(merged)).toEqual([
            { id: '7', ...FULL },
            { id: '8', specIcon: undefined, icon: undefined, color: undefined },
        ]);
    });

    test('copies only the incoming side holds fold the same way', () => {
        const merged = mergeLists([line('1', 1)], [line('9', 9), line('9', 9, COLOR), line('9', 9, ICONS)], true);
        expect(looksOf(merged)).toEqual([
            { id: '1', specIcon: undefined, icon: undefined, color: undefined },
            { id: '9', ...FULL },
        ]);
    });

    test('a field both copies carry keeps the incoming value, as before', () => {
        const merged = mergeLists([line('4', 4, COLOR)], [line('4', 4, { color: '/name_colors/blue' })], true);
        expect(looksOf(merged)).toEqual([
            { id: '4', specIcon: undefined, icon: undefined, color: '/name_colors/blue' },
        ]);
    });
});

describe('recording a second receipt of a held data line', () => {
    test('takes the look it carries, once', () => {
        chatHistoryPersistence.enable(() => 150);
        expect(chatHistoryPersistence.recordWire(CHAN, [message('5', 5), message('6', 6)])).toBe(2);
        chatHistoryPersistence.dirtyTabs.clear();
        chatHistoryPersistence.recordWire(CHAN, [message('5', 5, FULL)]);
        const list = chatHistoryPersistence.tabs[TAB];
        expect(looksOf(list)).toEqual([
            { id: '5', ...FULL },
            { id: '6', specIcon: undefined, icon: undefined, color: undefined },
        ]);
        expect(chatHistoryPersistence.dirtyTabs.has(TAB)).toBe(true);

        // A plain receipt afterwards changes nothing and dirties nothing
        chatHistoryPersistence.dirtyTabs.clear();
        chatHistoryPersistence.recordWire(CHAN, [message('5', 5)]);
        expect(chatHistoryPersistence.tabs[TAB]).toEqual(list);
        expect(chatHistoryPersistence.dirtyTabs.has(TAB)).toBe(false);
    });
});
