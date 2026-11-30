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

    test('a public channel over its ceiling gives up its own oldest lines', () => {
        const lines = Array.from({ length: 300 }, (_, i) => markup(i, 2000));
        const written = mergeSharedRecord(
            undefined,
            { tabs: { [TRADE]: lines }, live: { [TRADE]: 200 }, at: 1 },
            150,
            budgetFor(publicRecordKey('/chat_channel_types/trade'))
        );
        const kept = written.tabs[TRADE];
        const size = kept.reduce((sum, html) => sum + html.length, 0);
        expect(size).toBeLessThanOrEqual(SHARED_MAX_TOTAL_CHARS);
        expect(size).toBeGreaterThan(SHARED_MAX_TOTAL_CHARS - 2000);
        expect(kept).toEqual(lines.slice(lines.length - kept.length));
    });

    test('in a record of one tab, the oldest line goes first whatever its form', () => {
        // Old rendered lines, then newer data lines: a data line is not given up before older markup.
        const old = Array.from({ length: 10 }, (_, i) => markup(i, 2000));
        const data = Array.from({ length: 30 }, (_, i) =>
            wireLineFrom(
                wireEntryFrom({
                    id: 900 + i,
                    chan: '/chat_channel_types/trade',
                    t: new Date(Date.UTC(2030, 0, 1, 0, 0, i)).toISOString(),
                    cId: 1,
                    sName: 'Tom',
                    m: `data ${i} ${'y'.repeat(200)}`,
                })
            )
        );
        const tabs = { [TRADE]: [...old, ...data] };
        const total = tabs[TRADE].reduce((sum, line) => sum + line.length, 0);
        applyCaps(tabs, 150, { [TRADE]: 200 }, total - 3000);
        expect(tabs[TRADE].slice(-30)).toEqual(data);
        expect(tabs[TRADE].length).toBe(40 - 2);
    });
});
