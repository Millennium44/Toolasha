/**
 * Which tabs keep a message as its data line once it renders.
 *
 * A data line is ~300 characters, the rendered markup ~1k. A tab keyed by its
 * channel keeps the data line, because every build that may read the record
 * (3.95.0 on) restores one there; a tab named by its text does not, because
 * those builds drop a data line there on their next write.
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

import chatHistoryPersistence from './chat-history-persistence.js';
import { isWireLine } from './chat-wire-line.js';

function markup(id, text) {
    return (
        `<div class="ChatMessage_chatMessage__x" data-mwi-msg-id="${id}"><span>[10/1 12:00:01 PM] </span>` +
        `<span class="ChatMessage_name__1"><div class="CharacterName_name__1"><span>Ann</span></div></span>` +
        `<span>: ${text}</span></div>`
    );
}

const message = (id, chan, text) => ({
    id,
    chan,
    t: '2026-10-01T12:00:01.000Z',
    cId: 5,
    sName: 'Ann',
    m: text,
});

afterEach(() => chatHistoryPersistence.reset());

describe('data lines kept over markup', () => {
    test.each([
        ['a public channel', 'trade'],
        ['Guild', 'guild'],
        ['Party, in the character’s own record', 'party'],
    ])('%s keeps the data line when the same message renders', (_, name) => {
        chatHistoryPersistence.enable(() => 150);
        // The character's guild, as a roster names it, and a login that confirms it.
        chatHistoryPersistence.guildOverride = 'g1';
        chatHistoryPersistence.noteLoginGuild('g1');
        const chan = `/chat_channel_types/${name}`;
        const tabKey = `tab2:ch:${chan}`;
        const options = name === 'guild' ? { guildId: 'g1' } : {};
        expect(chatHistoryPersistence.recordWire(chan, [message(500, chan, 'hello')], options)).toBe(1);
        chatHistoryPersistence.record(tabKey, markup('500', 'hello'));
        const list = chatHistoryPersistence.tabs[tabKey];
        expect(list).toHaveLength(1);
        expect(isWireLine(list[0])).toBe(true);
    });

    test('a line with no data form is kept as markup', () => {
        chatHistoryPersistence.enable(() => 150);
        const tabKey = 'tab2:ch:/chat_channel_types/trade';
        chatHistoryPersistence.record(tabKey, markup('600', 'rendered only'));
        expect(chatHistoryPersistence.tabs[tabKey]).toEqual([markup('600', 'rendered only')]);
    });

    test('a tab named by its text keeps the markup', () => {
        chatHistoryPersistence.enable(() => 150);
        const tabKey = 'tab2:name:Ann';
        chatHistoryPersistence.tabs = { [tabKey]: [] };
        chatHistoryPersistence.record(tabKey, markup('700', 'whispered'));
        expect(chatHistoryPersistence.tabs[tabKey]).toEqual([markup('700', 'whispered')]);
    });
});
