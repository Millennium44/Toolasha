/**
 * The total ceilings, per kind of record.
 *
 * A public channel's record and a guild's hold one tab each and are capped at
 * {@link SHARED_MAX_TOTAL_CHARS}; a character's own record, several tabs, at
 * {@link MAX_TOTAL_CHARS}. Each record's ceiling is its own: one channel filling
 * up takes nothing from another.
 */

import { describe, expect, test, vi } from 'vitest';

vi.mock('../../core/storage.js', () => ({ default: {} }));
vi.mock('../../core/data-manager.js', () => ({ default: { getCurrentCharacterId: () => '101' } }));
vi.mock('../../utils/marketplace-tabs.js', () => ({ navigateToMarketplace: vi.fn() }));
vi.mock('../../utils/profile-command.js', () => ({
    openPlayerProfile: vi.fn(),
    VALID_PLAYER_NAME_RE: /^[A-Za-z0-9_]+$/,
}));

import {
    applyCaps,
    budgetFor,
    guildRecordKey,
    MAX_TOTAL_CHARS,
    mergeSharedRecord,
    publicRecordKey,
    SHARED_MAX_TOTAL_CHARS,
} from './chat-history-persistence.js';
import { wireEntryFrom, wireLineFrom } from './chat-wire-line.js';

const TRADE = 'tab2:ch:/chat_channel_types/trade';

/** A rendered line about `size` characters long, sent `second` seconds after noon. */
function markup(second, size = 1000) {
    const stamp = `[10/1 12:${String(Math.floor(second / 60)).padStart(2, '0')}:${String(second % 60).padStart(2, '0')} PM]`;
    const head = `<div class="ChatMessage_chatMessage__x"><span>${stamp}</span><span>: line ${second} `;
    return `${head}${'x'.repeat(Math.max(0, size - head.length - 13))}</span></div>`;
}

/** A data line about `size` characters long, sent `second` seconds after a fixed time. */
function dataLine(id, second, size = 300) {
    return wireLineFrom(
        wireEntryFrom({
            id,
            chan: '/chat_channel_types/trade',
            t: new Date(Date.UTC(2030, 0, 1, 0, 0, second)).toISOString(),
            cId: 1,
            sName: 'Tom',
            m: `data ${id} ${'y'.repeat(Math.max(0, size - 200))}`,
        })
    );
}

const sizeOf = (list) => list.reduce((sum, line) => sum + line.length, 0);

describe('budgets', () => {
    test('each kind of record has its ceiling', () => {
        expect(budgetFor(publicRecordKey('/chat_channel_types/trade'))).toBe(SHARED_MAX_TOTAL_CHARS);
        expect(budgetFor(guildRecordKey('g1'))).toBe(SHARED_MAX_TOTAL_CHARS);
        expect(budgetFor('toolasha_local_chatHistory_101')).toBe(MAX_TOTAL_CHARS);
        expect(SHARED_MAX_TOTAL_CHARS).toBe(400 * 1024);
        expect(MAX_TOTAL_CHARS).toBe(512 * 1024);
        // A full tab of rendered lines (150 older + 200 live at ~1k each) fits a shared record whole.
        expect(350 * 1100).toBeLessThan(SHARED_MAX_TOTAL_CHARS);
    });

    test('a public channel of data lines over its ceiling gives up its own oldest lines', () => {
        const lines = Array.from({ length: 300 }, (_, i) => dataLine(1000 + i, i, 2000));
        const written = mergeSharedRecord(
            undefined,
            { tabs: { [TRADE]: lines }, live: { [TRADE]: 200 }, at: 1 },
            150,
            budgetFor(publicRecordKey('/chat_channel_types/trade'))
        );
        const kept = written.wire[TRADE].map((entry) => entry.id);
        const size = sizeOf(lines.slice(lines.length - kept.length));
        expect(size).toBeLessThanOrEqual(SHARED_MAX_TOTAL_CHARS);
        expect(size).toBeGreaterThan(SHARED_MAX_TOTAL_CHARS - 2100);
        expect(kept).toEqual(lines.slice(lines.length - kept.length).map((_, i) => String(1300 - kept.length + i)));
    });

    test('a record written before the lower ceilings is not trimmed by the update: markup keeps its 1M', () => {
        // A character's record at the old ceiling, all rendered markup across several tabs.
        const tabs = {};
        for (let t = 0; t < 4; t += 1) {
            tabs[`tab2:name:T${t}`] = Array.from({ length: 125 }, (_, i) => markup(t * 200 + i, 2000));
        }
        const before = Object.values(tabs).reduce((sum, list) => sum + sizeOf(list), 0);
        expect(before).toBeGreaterThan(MAX_TOTAL_CHARS);
        expect(before).toBeLessThanOrEqual(1024 * 1024);
        const copy = JSON.parse(JSON.stringify(tabs));
        applyCaps(tabs, 150, null, budgetFor('toolasha_local_chatHistory_101'));
        expect(tabs).toEqual(copy);

        // A guild's, one tab of long rendered lines near the old ceiling.
        const guild = { 'tab2:ch:/chat_channel_types/guild': Array.from({ length: 340 }, (_, i) => markup(i, 3000)) };
        const guildCopy = JSON.parse(JSON.stringify(guild));
        applyCaps(guild, 150, { 'tab2:ch:/chat_channel_types/guild': 200 }, budgetFor(guildRecordKey('g1')));
        expect(guild).toEqual(guildCopy);
    });

    test('as markup gives way to data lines, the ceiling falls toward the new one', () => {
        // Little markup left: data lines live under the new ceiling, the markup keeps only its own room.
        const old = Array.from({ length: 20 }, (_, i) => markup(i, 1000));
        const data = Array.from({ length: 300 }, (_, i) => dataLine(5000 + i, 100 + i, 2000));
        const tabs = { [TRADE]: [...old, ...data] };
        applyCaps(tabs, 150, { [TRADE]: 200 }, SHARED_MAX_TOTAL_CHARS);
        const kept = tabs[TRADE];
        expect(sizeOf(kept)).toBeLessThanOrEqual(SHARED_MAX_TOTAL_CHARS + sizeOf(old));
        // The oldest go first, the markup among them.
        expect(kept.at(-1)).toBe(data.at(-1));
        expect(kept.some((line) => old.includes(line))).toBe(false);
    });

    test('in a record of one tab, the oldest line goes first whatever its form', () => {
        // Old rendered lines, then newer data lines: a data line is not given up before older markup.
        const old = Array.from({ length: 10 }, (_, i) => markup(i, 2000));
        const data = Array.from({ length: 30 }, (_, i) => dataLine(900 + i, i));
        const tabs = { [TRADE]: [...old, ...data] };
        const total = sizeOf(tabs[TRADE]);
        // A ceiling that, with the markup's room on top, falls 3000 short of the total.
        applyCaps(tabs, 150, { [TRADE]: 200 }, total - 3000 - sizeOf(old));
        expect(tabs[TRADE].slice(-30)).toEqual(data);
        expect(tabs[TRADE].length).toBe(40 - 2);
    });
});
