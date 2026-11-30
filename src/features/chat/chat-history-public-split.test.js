/**
 * One record per public channel, and the split of the record they all shared.
 *
 * Builds before the split kept every public channel in one record
 * (`toolasha_local_chatHistory_public`), which on a busy profile grew past a
 * megabyte and was rewritten whole by every game tab every few seconds. Each
 * channel now has its own record. The first load of a new build folds the old
 * record into them and leaves a slim copy behind for a rollback; these tests
 * hold that no line is lost on the way, and that the old record is only cut
 * once every copy has landed.
 */

import { beforeEach, describe, expect, test, vi } from 'vitest';

const shared = vi.hoisted(() => ({
    db: {},
    /** Keys whose reads answer "could not read" */
    unreadable: new Set(),
    /** Keys whose updates fail */
    refuse: new Set(),
    /** Called after an update lands, with its key */
    afterUpdate: null,
}));

const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

vi.mock('../../core/storage.js', () => ({
    default: {
        tryGetMany: async function (keys, store) {
            const reads = await Promise.all(keys.map((key) => this.tryGet(key, store)));
            if (reads.some((read) => read === null || read === undefined)) return null;
            return new Map(keys.map((key, i) => [key, reads[i]]));
        },
        tryGet: async (key) => {
            await tick();
            if (shared.unreadable.has(key)) return null;
            return key in shared.db ? { found: true, value: clone(shared.db[key]) } : { found: false, value: null };
        },
        set: async (key, value) => {
            await tick();
            shared.db[key] = clone(value);
            return true;
        },
        update: async (key, mutate) => {
            await tick();
            if (shared.refuse.has(key) || shared.unreadable.has(key)) return null;
            const found = key in shared.db;
            const next = mutate(found ? clone(shared.db[key]) : undefined, found);
            if (next === undefined) return { written: false, value: clone(shared.db[key]) };
            shared.db[key] = clone(next);
            shared.afterUpdate?.(key);
            return { written: true, value: clone(next) };
        },
        isQuotaExceeded: () => false,
        onBeforeTeardown: () => () => {},
    },
}));

vi.mock('../../utils/marketplace-tabs.js', () => ({ navigateToMarketplace: vi.fn() }));
vi.mock('../../utils/profile-command.js', () => ({
    openPlayerProfile: vi.fn(),
    VALID_PLAYER_NAME_RE: /^[A-Za-z0-9_]+$/,
}));

const BASE = 'toolasha_local_chatHistory';
const PUBLIC = `${BASE}_public`;
const pub = (name) => `${BASE}_public_${name}`;
const TRADE = 'tab2:ch:/chat_channel_types/trade';
const GENERAL = 'tab2:ch:/chat_channel_types/general';
const CHINESE = 'tab2:ch:/chat_channel_types/chinese';

function line(sender, text, second, id) {
    const stamp = `[10/1 12:${String(Math.floor(second / 60)).padStart(2, '0')}:${String(second % 60).padStart(2, '0')} PM] `;
    return (
        `<div class="ChatMessage_chatMessage__xyz"${id ? ` data-mwi-msg-id="${id}"` : ''}>` +
        `<span>${stamp}</span>` +
        '<span class="ChatMessage_name__1UZ8t ChatMessage_clickable__3Nt2s">' +
        '<div class="CharacterName_characterName__2FqyZ">' +
        `<div class="CharacterName_name__1amXp"><span>${sender}</span></div></div></span>` +
        `<span>: ${text}</span></div>`
    );
}

const texts = (list) => (list || []).map((html) => html.match(/<span>: (.*?)<\/span>/)?.[1]);
const stored = (key, tab) => texts(shared.db[key]?.tabs?.[tab]);

/** A data line as the pre-split record keeps it beside the markup. */
function wireEntry(id, chan, second, text) {
    const t = new Date(Date.UTC(2026, 9, 1, 12, 0, second)).toISOString();
    return { id: String(id), chan, t, cId: 7, sName: 'Wire', m: text, sys: false, links: '', meta: '', at: null };
}

async function openPage(characterId) {
    const page = { characterId };
    vi.resetModules();
    vi.doMock('../../core/data-manager.js', () => ({
        default: {
            getCurrentCharacterId: () => page.characterId,
            characterData: { character: { id: characterId }, guildCharacterMap: {} },
            getItemDetails: () => null,
        },
    }));
    vi.doMock('../../utils/character-key.js', () => ({ characterKey: (base) => `${base}_${page.characterId}` }));
    const module = await import('./chat-history-persistence.js');
    page.module = module;
    page.persistence = module.default;
    page.persistence.enable(() => 150);
    return page;
}

/** The pre-split record: Trade and General, markup and data lines, a tombstone and an undelete. */
function preSplitRecord(savedAt = 5000) {
    return {
        v: 1,
        savedAt,
        tabs: {
            [TRADE]: [line('Tom', 'wts sword', 1, 't1'), line('Tom', 'wtb shield', 2, 't2')],
            [GENERAL]: Array.from({ length: 80 }, (_, i) => line('Gus', `general ${i}`, 100 + i, `g${i}`)),
        },
        wire: { [TRADE]: [wireEntry('t3', '/chat_channel_types/trade', 3, 'socket trade line')] },
        live: { [TRADE]: 2, [GENERAL]: 30 },
        deleted: ['gone1'],
        decidedAt: { gone1: 10, back1: 20 },
        at: { [TRADE]: 4000, [GENERAL]: 4500 },
    };
}

beforeEach(() => {
    shared.db = {};
    shared.unreadable = new Set();
    shared.refuse = new Set();
    shared.afterUpdate = null;
});

describe('one record per public channel', () => {
    test('a tab is filed by the channel hrid, so a Chinese label and an English one share a record', async () => {
        const { module } = await openPage('101');
        const context = { charKey: `${BASE}_101`, guildKey: null };
        expect(module.recordKeyFor(TRADE, context)).toBe(pub('trade'));
        expect(module.recordKeyFor(CHINESE, context)).toBe(pub('chinese'));
        // The 中文 room as the tracker names it in any language is one hrid; a tab named by its text stays private.
        expect(module.recordKeyFor('tab2:name:中文', context)).toBe(`${BASE}_101`);
        expect(module.publicRecordKey('/chat_channel_types/../x')).toBe(null);
        expect(pub('trade').startsWith('toolasha_local_')).toBe(true);
    });

    test('lines of two channels land in two records', async () => {
        const ada = await openPage('101');
        await ada.persistence.load();
        ada.persistence.record(TRADE, line('Tom', 'trade line', 1));
        ada.persistence.record(CHINESE, line('Li', '你好', 2));
        await ada.persistence.flush();
        expect(stored(pub('trade'), TRADE)).toEqual(['trade line']);
        expect(stored(pub('chinese'), CHINESE)).toEqual(['你好']);
        expect(shared.db[PUBLIC]).toBeUndefined();
    });

    test('an unreadable channel record costs that channel only', async () => {
        shared.db[pub('general')] = { v: 1, savedAt: 1, tabs: { [GENERAL]: [line('Gus', 'kept', 1)] }, live: {} };
        shared.unreadable.add(pub('trade'));
        const ada = await openPage('101');
        const snapshot = await ada.persistence.load();
        expect(ada.persistence.loaded).toBe(true);
        expect(texts(snapshot[GENERAL])).toEqual(['kept']);
        expect(snapshot[TRADE]).toBeUndefined();
    });
});

describe('the split of the pre-split record', () => {
    test('every line, live count and decision moves to its channel, and the old record is slimmed after', async () => {
        shared.db[PUBLIC] = preSplitRecord();
        const ada = await openPage('101');
        const snapshot = await ada.persistence.load();
        // Shown at once, before any copy has landed.
        expect(snapshot[TRADE]).toHaveLength(3);
        expect(snapshot[GENERAL]).toHaveLength(80);
        await expect(ada.persistence.migration).resolves.toBe(true);

        const trade = shared.db[pub('trade')];
        expect(stored(pub('trade'), TRADE)).toEqual(['wts sword', 'wtb shield']);
        expect(trade.wire[TRADE].map((entry) => entry.id)).toEqual(['t3']);
        expect(trade.live[TRADE]).toBe(2);
        const general = shared.db[pub('general')];
        expect(stored(pub('general'), GENERAL)).toEqual(Array.from({ length: 80 }, (_, i) => `general ${i}`));
        expect(general.live[GENERAL]).toBe(30);
        // The decisions name no channel, so each channel record has them all.
        for (const record of [trade, general]) {
            expect(record.deleted).toEqual(['gone1']);
            expect(record.decidedAt).toEqual({ gone1: 10, back1: 20 });
        }

        // The old record, for a build before the split: newest lines per tab, marked.
        const slim = shared.db[PUBLIC];
        expect(slim.split).toBe(true);
        expect(slim.v).toBe(1);
        expect(texts(slim.tabs[GENERAL])).toEqual(Array.from({ length: 50 }, (_, i) => `general ${i + 30}`));
        expect(texts(slim.tabs[TRADE])).toEqual(['wts sword', 'wtb shield']);
        expect(slim.wire[TRADE].map((entry) => entry.id)).toEqual(['t3']);
        expect(slim.deleted).toEqual(['gone1']);
        expect(JSON.stringify(slim).length).toBeLessThan(150 * 1024);
    });

    test('a tombstone moved over keeps a line another tab still holds out of the channel record', async () => {
        shared.db[PUBLIC] = preSplitRecord();
        const ada = await openPage('101');
        await ada.persistence.load();
        await ada.persistence.migration;
        const bob = await openPage('202');
        await bob.persistence.load();
        bob.persistence.record(TRADE, line('Tom', 'deleted earlier', 9, 'gone1'));
        await bob.persistence.flush();
        expect(stored(pub('trade'), TRADE)).not.toContain('deleted earlier');
    });

    test('the old record is not touched until every channel copy has landed', async () => {
        shared.db[PUBLIC] = preSplitRecord();
        const before = clone(shared.db[PUBLIC]);
        shared.refuse.add(pub('general'));
        const ada = await openPage('101');
        await ada.persistence.load();
        await expect(ada.persistence.migration).resolves.toBe(false);
        expect(shared.db[PUBLIC]).toEqual(before);
        // Trade's copy landed; it is a merge, so the next attempt adds nothing twice.
        expect(stored(pub('trade'), TRADE)).toEqual(['wts sword', 'wtb shield']);

        shared.refuse.clear();
        const bob = await openPage('202');
        await bob.persistence.load();
        await expect(bob.persistence.migration).resolves.toBe(true);
        expect(stored(pub('trade'), TRADE)).toEqual(['wts sword', 'wtb shield']);
        expect(shared.db[pub('general')].tabs[GENERAL]).toHaveLength(80);
        expect(shared.db[PUBLIC].split).toBe(true);
    });

    test('an older build writing the old record during the split keeps its lines, and the next load moves them', async () => {
        shared.db[PUBLIC] = preSplitRecord();
        // An older build's tab lands a write between the channel copies and the slimming.
        shared.afterUpdate = (key) => {
            if (key !== pub('general')) return;
            shared.afterUpdate = null;
            const record = shared.db[PUBLIC];
            record.tabs[TRADE] = [...record.tabs[TRADE], line('Old', 'from an older build', 50, 'o1')];
            record.savedAt = 6000;
        };
        const ada = await openPage('101');
        await ada.persistence.load();
        await expect(ada.persistence.migration).resolves.toBe(false);
        expect(shared.db[PUBLIC].split).toBeUndefined();
        expect(stored(PUBLIC, TRADE)).toContain('from an older build');

        const bob = await openPage('202');
        await bob.persistence.load();
        await expect(bob.persistence.migration).resolves.toBe(true);
        expect(stored(pub('trade'), TRADE)).toEqual(['wts sword', 'wtb shield', 'from an older build']);
        expect(shared.db[PUBLIC].split).toBe(true);
    });

    test('a split record is left alone, and an older build writing it again starts another split', async () => {
        shared.db[PUBLIC] = preSplitRecord();
        const ada = await openPage('101');
        await ada.persistence.load();
        await ada.persistence.migration;
        const slim = clone(shared.db[PUBLIC]);

        const bob = await openPage('202');
        await bob.persistence.load();
        expect(bob.persistence.migration).toBe(null);
        expect(shared.db[PUBLIC]).toEqual(slim);

        // A rollback's write: an older build merges into the slim record and drops the mark.
        const { split: _mark, ...rolledBack } = slim;
        rolledBack.tabs[TRADE] = [...rolledBack.tabs[TRADE], line('Old', 'written after a rollback', 60, 'r1')];
        rolledBack.savedAt = 9000;
        shared.db[PUBLIC] = rolledBack;
        const cy = await openPage('303');
        await cy.persistence.load();
        await expect(cy.persistence.migration).resolves.toBe(true);
        expect(stored(pub('trade'), TRADE)).toContain('written after a rollback');
        // Nothing doubled: the slim lines were already in the channel records.
        expect(shared.db[pub('general')].tabs[GENERAL]).toHaveLength(80);
    });

    test('an unreadable old record does not stop the load, and is neither split nor touched', async () => {
        shared.db[PUBLIC] = preSplitRecord();
        const before = clone(shared.db[PUBLIC]);
        shared.unreadable.add(PUBLIC);
        shared.db[pub('trade')] = { v: 1, savedAt: 1, tabs: { [TRADE]: [line('Tom', 'own record', 1)] }, live: {} };
        const ada = await openPage('101');
        const snapshot = await ada.persistence.load();
        expect(ada.persistence.loaded).toBe(true);
        expect(texts(snapshot[TRADE])).toEqual(['own record']);
        expect(ada.persistence.migration).toBe(null);
        expect(shared.db[PUBLIC]).toEqual(before);
    });
});
