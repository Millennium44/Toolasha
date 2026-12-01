/**
 * One writer per shared chat history record.
 *
 * Several game tabs ("pages", each a fresh copy of the persistence module) over
 * one storage, one Web Lock manager and one BroadcastChannel bus, the way the
 * tabs of one browser profile share them on one origin. The lock manager and
 * the bus are doubles that keep the two properties the design rests on: a lock
 * is held by one requester at a time and passes to the next when released or
 * when its holder's request is aborted, and a message posted on a channel
 * reaches every other channel of the same name, never one of another name.
 */

import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const shared = vi.hoisted(() => ({ db: {}, opened: [], unreadable: new Set() }));

const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const settle = async () => {
    for (let i = 0; i < 10; i += 1) await tick();
};

vi.mock('../../core/storage.js', () => ({
    default: {
        tryGetMany: async function (keys, store) {
            const reads = await Promise.all(keys.map((key) => this.tryGet(key, store)));
            return new Map(keys.map((key, i) => [key, reads[i]]));
        },
        tryGet: async (key) => {
            await tick();
            if (shared.unreadable.has(key)) return null;
            return key in shared.db ? { found: true, value: clone(shared.db[key]) } : { found: false, value: null };
        },
        set: async (key, value) => {
            shared.opened.push(`set ${key}`);
            await tick();
            shared.db[key] = clone(value);
            return true;
        },
        update: async (key, mutate) => {
            shared.opened.push(`update ${key}`);
            await tick();
            if (shared.unreadable.has(key)) return null;
            const found = key in shared.db;
            const next = mutate(found ? clone(shared.db[key]) : undefined, found);
            if (next === undefined) return { written: false, value: clone(shared.db[key]) };
            shared.db[key] = clone(next);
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
const TRADE = 'tab2:ch:/chat_channel_types/trade';
const GUILD = 'tab2:ch:/chat_channel_types/guild';
const TRADE_KEY = `${BASE}_public_trade`;
const guildKey = (id) => `${BASE}_guild_${id}`;

function line(sender, text, second, id) {
    const stamp = `[10/1 12:00:${String(second).padStart(2, '0')} PM] `;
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
const writesTo = (key) => shared.opened.filter((entry) => entry.endsWith(` ${key}`)).length;

/** A Web Lock manager: one holder per name, the next in line on release or abort. */
function fakeLocks() {
    const queues = new Map();
    const held = new Map();
    const names = [];
    const run = async (name) => {
        const queue = queues.get(name) || [];
        if (held.get(name) || !queue.length) return;
        const request = queue.shift();
        held.set(name, true);
        try {
            request.resolve(await request.callback({ name }));
        } catch (error) {
            request.reject(error);
        } finally {
            held.set(name, false);
            queueMicrotask(() => run(name));
        }
    };
    return {
        names,
        request(name, options, callback) {
            names.push(name);
            return new Promise((resolve, reject) => {
                const request = { callback, resolve, reject };
                if (!queues.has(name)) queues.set(name, []);
                const queue = queues.get(name);
                queue.push(request);
                options?.signal?.addEventListener('abort', () => {
                    const at = queue.indexOf(request);
                    if (at < 0) return;
                    queue.splice(at, 1);
                    const error = new Error('aborted');
                    error.name = 'AbortError';
                    reject(error);
                });
                queueMicrotask(() => run(name));
            });
        },
    };
}

/** BroadcastChannels: a message reaches every other member of the same name. */
function fakeBus() {
    const members = new Map();
    return (name) => {
        const channel = {
            onmessage: null,
            postMessage(data) {
                const copy = clone(data);
                for (const other of members.get(name) || []) {
                    if (other !== channel && other.onmessage) queueMicrotask(() => other.onmessage({ data: copy }));
                }
            },
            close() {
                members.get(name)?.delete(channel);
            },
        };
        if (!members.has(name)) members.set(name, new Set());
        members.get(name).add(channel);
        return channel;
    };
}

/** One browser profile on one origin. */
function profile(host = 'test.milkywayidle.com') {
    return { host, locks: fakeLocks(), openChannel: fakeBus() };
}

async function openPage(characterId, guildId, env) {
    const page = { characterId, guildId };
    vi.resetModules();
    vi.doMock('../../core/data-manager.js', () => ({
        default: {
            getCurrentCharacterId: () => page.characterId,
            get characterData() {
                return {
                    character: { id: page.characterId },
                    guild: page.guildId ? { id: page.guildId } : null,
                    guildCharacterMap: page.guildId ? { [page.characterId]: { guildID: page.guildId } } : {},
                };
            },
            getItemDetails: () => null,
        },
    }));
    vi.doMock('../../utils/character-key.js', () => ({ characterKey: (base) => `${base}_${page.characterId}` }));
    const module = await import('./chat-history-persistence.js');
    page.module = module;
    page.persistence = module.default;
    page.persistence.writerEnvironment = () => env;
    page.persistence.enable(() => 150);
    await page.persistence.load();
    return page;
}

afterEach(() => {
    vi.useRealTimers();
});

beforeEach(() => {
    shared.db = {};
    shared.opened = [];
    shared.unreadable = new Set();
});

describe('one writer per record', () => {
    test('two tabs on one channel: one writes, the other hands its lines over and they still land', async () => {
        const env = profile();
        const ada = await openPage('101', null, env);
        const bob = await openPage('202', null, env);
        ada.persistence.record(TRADE, line('Tom', 'seen by ada', 1));
        await ada.persistence.flush();
        await settle();
        expect(ada.persistence.writers.holds(TRADE_KEY)).toBe(true);

        bob.persistence.record(TRADE, line('Tom', 'seen by bob only', 2));
        await bob.persistence.flush();
        await settle();
        expect(bob.persistence.writers.isWriter(TRADE_KEY)).toBe(false);
        // Bob did not write the record; Ada took his line.
        expect(shared.opened.filter((entry) => entry === `update ${TRADE_KEY}`)).toHaveLength(1);
        expect(bob.persistence.unwritten.has(TRADE)).toBe(true);
        await ada.persistence.flush();
        expect(stored(TRADE_KEY, TRADE)).toEqual(['seen by ada', 'seen by bob only']);
    });

    test('the writer closing hands the lock on, and the next tab writes what it only handed off', async () => {
        const env = profile();
        const ada = await openPage('101', null, env);
        const bob = await openPage('202', null, env);
        ada.persistence.record(TRADE, line('Tom', 'ada line', 1));
        await ada.persistence.flush();
        await settle();
        bob.persistence.record(TRADE, line('Tom', 'bob line', 2));
        await bob.persistence.flush();
        // Ada closes before her next write would have taken the hand-off: she lands her own lines and goes.
        ada.persistence.unwritten.clear();
        ada.persistence.tabs[TRADE] = ada.persistence.tabs[TRADE].filter((html) => !html.includes('bob line'));
        await ada.persistence.flushForTeardown();
        ada.persistence.reset();
        await settle();
        expect(bob.persistence.writers.holds(TRADE_KEY)).toBe(true);
        await settle();
        expect(stored(TRADE_KEY, TRADE)).toEqual(['ada line', 'bob line']);
        expect(bob.persistence.unwritten.size).toBe(0);
    });

    test('a tab that is not the writer writes its own copy as it leaves', async () => {
        const env = profile();
        const ada = await openPage('101', null, env);
        ada.persistence.record(TRADE, line('Tom', 'ada line', 1));
        await ada.persistence.flush();
        await settle();
        const bob = await openPage('202', null, env);
        bob.persistence.record(TRADE, line('Tom', 'bob only', 2));
        await bob.persistence.flush();
        // The writer never wrote again (its tab froze); Bob's page closes.
        ada.persistence.writers.channel.onmessage = null;
        await bob.persistence.flushPending({ leaving: true });
        expect(stored(TRADE_KEY, TRADE)).toEqual(['ada line', 'bob only']);
    });

    test('a hand-off that waits too long is written by the tab holding it', async () => {
        const env = profile();
        const ada = await openPage('101', null, env);
        ada.persistence.record(TRADE, line('Tom', 'ada line', 1));
        await ada.persistence.flush();
        await settle();
        ada.persistence.writers.channel.onmessage = null;
        const bob = await openPage('202', null, env);
        bob.persistence.record(TRADE, line('Tom', 'bob only', 2));
        await bob.persistence.flush();
        expect(stored(TRADE_KEY, TRADE)).toEqual(['ada line']);
        const { STALE_HANDOFF_MS } = await import('./chat-history-writer.js');
        bob.persistence.unwritten.set(TRADE, Date.now() - STALE_HANDOFF_MS - 1);
        await bob.persistence.flush();
        expect(stored(TRADE_KEY, TRADE)).toEqual(['ada line', 'bob only']);
    });

    test('a sole tab is its records’ writer before its first write, so a hidden page’s flush writes', async () => {
        const env = profile();
        const ada = await openPage('101', null, env);
        ada.persistence.record(TRADE, line('Tom', 'said before the tab was hidden', 1));
        // The lock is asked for when the tab turns dirty, not at the flush.
        await settle();
        expect(ada.persistence.writers.holds(TRADE_KEY)).toBe(true);
        await ada.persistence.flushPending();
        expect(stored(TRADE_KEY, TRADE)).toEqual(['said before the tab was hidden']);
        expect(ada.persistence.unwritten.size).toBe(0);
    });

    test('a character’s line does not pull a shared record’s write ahead of its 30 s', async () => {
        const ada = await openPage('101', null, null);
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
        try {
            ada.persistence.record(TRADE, line('Tom', 'trade line', 1));
            ada.persistence.record('tab2:ch:/chat_channel_types/party', line('Pal', 'party line', 2));
            await vi.advanceTimersByTimeAsync(6000);
            // The character's record went at 5 s; Trade waits for its own time.
            expect(shared.db[`${BASE}_101`]).toBeDefined();
            expect(writesTo(TRADE_KEY)).toBe(0);
            await vi.advanceTimersByTimeAsync(25000);
            expect(stored(TRADE_KEY, TRADE)).toEqual(['trade line']);
        } finally {
            vi.useRealTimers();
        }
    });

    test('without Web Locks every tab writes, as before', async () => {
        const ada = await openPage('101', null, null);
        const bob = await openPage('202', null, null);
        ada.persistence.record(TRADE, line('Tom', 'ada line', 1));
        bob.persistence.record(TRADE, line('Tom', 'bob line', 2));
        await Promise.all([ada.persistence.flush(), bob.persistence.flush()]);
        expect(writesTo(TRADE_KEY)).toBe(2);
        expect(stored(TRADE_KEY, TRADE)).toEqual(['ada line', 'bob line']);
    });
});

describe('when the writer or the page cannot be relied on', () => {
    test('a frozen writer: the hidden non-writer writes its own copy, so a kill without page close loses nothing', async () => {
        const env = profile();
        const ada = await openPage('101', 'g1', env);
        ada.persistence.record(GUILD, line('Ada', 'ada line', 1));
        await settle();
        await ada.persistence.flush();
        // Ada's tab is frozen: it holds the lock and takes nothing.
        ada.persistence.writers.channel.onmessage = null;
        const bob = await openPage('202', 'g1', env);
        bob.persistence.record(GUILD, line('Bob', 'bob line', 2));
        await bob.persistence.flush();
        expect(stored(guildKey('g1'), GUILD)).toEqual(['ada line']);
        // Hidden (what the extender sends on visibilitychange and a socket close), then killed with no page close.
        await bob.persistence.flushPending({ leaving: true });
        bob.persistence.reset();
        expect(stored(guildKey('g1'), GUILD)).toEqual(['ada line', 'bob line']);
    });

    test('a tab whose first read keeps failing still lands its shared lines on schedule, and writes no unread record', async () => {
        shared.unreadable.add(`${BASE}_101`);
        const env = profile();
        const ada = await openPage('101', null, env);
        expect(ada.persistence.loaded).toBe(false);
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
        try {
            ada.persistence.record(TRADE, line('Tom', 'said while unreadable', 1));
            await vi.advanceTimersByTimeAsync(31000);
            expect(ada.persistence.writers.holds(TRADE_KEY)).toBe(true);
            expect(stored(TRADE_KEY, TRADE)).toEqual(['said while unreadable']);
            expect(writesTo(`${BASE}_101`)).toBe(0);
        } finally {
            vi.useRealTimers();
        }
    });

    test('a hand-off still turns stale and is written when a sooner write took its timer', async () => {
        const env = profile();
        const ada = await openPage('101', null, env);
        ada.persistence.record(TRADE, line('Tom', 'ada line', 1));
        await settle();
        await ada.persistence.flush();
        ada.persistence.writers.channel.onmessage = null;
        const bob = await openPage('202', null, env);
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
        try {
            bob.persistence.record(TRADE, line('Tom', 'bob only', 2));
            const handedOff = bob.persistence.flush();
            await vi.advanceTimersByTimeAsync(50);
            await handedOff;
            expect(bob.persistence.unwritten.has(TRADE)).toBe(true);
            // A Party line's 5 s write takes the place of the 10-minute one the hand-off asked for.
            bob.persistence.record('tab2:ch:/chat_channel_types/party', line('Pal', 'party', 3));
            await vi.advanceTimersByTimeAsync(6000);
            expect(stored(TRADE_KEY, TRADE)).toEqual(['ada line']);
            const { STALE_HANDOFF_MS } = await import('./chat-history-writer.js');
            await vi.advanceTimersByTimeAsync(STALE_HANDOFF_MS);
            expect(stored(TRADE_KEY, TRADE)).toEqual(['ada line', 'bob only']);
        } finally {
            vi.useRealTimers();
        }
    });

    test('a deletion reaches disk at once, from the writer and from a tab that is not', async () => {
        const env = profile();
        const ada = await openPage('101', null, env);
        ada.persistence.record(TRADE, line('Tom', 'keep', 1, 'k1'));
        ada.persistence.record(TRADE, line('Tom', 'delete me', 2, 'd1'));
        await settle();
        await ada.persistence.flush();
        const bob = await openPage('202', null, env);
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
        try {
            // A fresh chat line keeps Trade's 30 s coalescing going; the deletion does not wait for it.
            ada.persistence.record(TRADE, line('Tom', 'fresh', 3, 'f1'));
            await ada.persistence.purgeMessageById(TRADE, 'd1');
            await vi.advanceTimersByTimeAsync(200);
            expect(shared.db[TRADE_KEY].deleted).toEqual(['d1']);
            expect(stored(TRADE_KEY, TRADE)).not.toContain('delete me');

            // Bob is not the writer; he writes the undelete himself, promptly.
            await bob.persistence.forgetDeletion(TRADE, 'd1');
            await vi.advanceTimersByTimeAsync(200);
            expect(shared.db[TRADE_KEY].deleted).toEqual([]);
        } finally {
            vi.useRealTimers();
        }
    });
});

describe('a shared record that cannot be written', () => {
    /** When each `update` of a key was opened, from the fake clock. */
    function attemptsOf(key, log) {
        return log.filter((entry) => entry.key === key).map((entry) => entry.at);
    }

    test.each([
        ['the writer', null],
        ['a stale hand-off', 'handoff'],
    ])('%s backs off, never loops, and leaves the character record alone', async (_, mode) => {
        const env = profile();
        let ada = null;
        if (mode === 'handoff') {
            ada = await openPage('101', null, env);
            ada.persistence.record(TRADE, line('Tom', 'ada line', 1));
            await settle();
            await ada.persistence.flush();
            ada.persistence.writers.channel.onmessage = null;
        }
        const bob = await openPage('202', null, env);
        const { default: storage } = await import('../../core/storage.js');
        const log = [];
        const update = storage.update;
        storage.update = async (key, mutate) => {
            log.push({ key, at: Date.now() });
            return update(key, mutate);
        };
        shared.unreadable.add(TRADE_KEY);
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
        try {
            bob.persistence.record(TRADE, line('Tom', 'bob line', 2));
            if (mode === 'handoff') {
                const handedOff = bob.persistence.flush();
                await vi.advanceTimersByTimeAsync(50);
                await handedOff;
                expect(bob.persistence.unwritten.has(TRADE)).toBe(true);
            }
            const ownBefore = writesTo(`${BASE}_202`);
            await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
            const attempts = attemptsOf(TRADE_KEY, log);
            // Tried, but a bounded number of times over half an hour, each wait at least as long as the last.
            expect(attempts.length).toBeGreaterThanOrEqual(2);
            expect(attempts.length).toBeLessThanOrEqual(10);
            const gaps = attempts.slice(1).map((at, i) => at - attempts[i]);
            for (const [i, gap] of gaps.entries()) {
                expect(gap).toBeGreaterThanOrEqual(30000);
                if (i > 0) expect(gap).toBeGreaterThanOrEqual(gaps[i - 1]);
            }
            expect(Math.max(...gaps)).toBeLessThanOrEqual(10 * 60 * 1000 + 1000);
            // The character's own record is not rewritten for every retry.
            expect(writesTo(`${BASE}_202`) - ownBefore).toBeLessThanOrEqual(1);

            // Readable again: the next retry lands it, and the backoff is gone.
            shared.unreadable.delete(TRADE_KEY);
            await vi.advanceTimersByTimeAsync(10 * 60 * 1000 + 1000);
            expect(stored(TRADE_KEY, TRADE)).toContain('bob line');
            expect(bob.persistence.sharedRetry.size).toBe(0);
        } finally {
            storage.update = update;
        }
    });

    test('a deletion that cannot be written does not retry at once, over and over', async () => {
        const bob = await openPage('202', null, null);
        bob.persistence.record(TRADE, line('Tom', 'doomed', 1, 'x1'));
        const { default: storage } = await import('../../core/storage.js');
        const log = [];
        const update = storage.update;
        storage.update = async (key, mutate) => {
            log.push({ key, at: Date.now() });
            return update(key, mutate);
        };
        shared.unreadable.add(TRADE_KEY);
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
        try {
            await bob.persistence.purgeMessageById(TRADE, 'x1');
            await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
            const attempts = attemptsOf(TRADE_KEY, log);
            expect(attempts.length).toBeGreaterThanOrEqual(1);
            expect(attempts.length).toBeLessThanOrEqual(5);
        } finally {
            storage.update = update;
        }
    });
});

describe('guild records', () => {
    test('two characters in one guild: one writer, and the other one’s lines still land', async () => {
        const env = profile();
        const ada = await openPage('101', 'g1', env);
        const bob = await openPage('202', 'g1', env);
        ada.persistence.record(GUILD, line('Ada', 'from ada', 1));
        await ada.persistence.flush();
        await settle();
        bob.persistence.record(GUILD, line('Bob', 'from bob', 2));
        await bob.persistence.flush();
        await settle();
        expect(bob.persistence.writers.isWriter(guildKey('g1'))).toBe(false);
        await ada.persistence.flush();
        expect(stored(guildKey('g1'), GUILD)).toEqual(['from ada', 'from bob']);
    });

    test('two characters in two guilds each write their own guild, neither waiting on the other', async () => {
        const env = profile();
        const ada = await openPage('101', 'g1', env);
        const cy = await openPage('303', 'g2', env);
        ada.persistence.record(GUILD, line('Ada', 'g1 line', 1));
        cy.persistence.record(GUILD, line('Cy', 'g2 line', 2));
        await Promise.all([ada.persistence.flush(), cy.persistence.flush()]);
        await settle();
        expect(ada.persistence.writers.holds(guildKey('g1'))).toBe(true);
        expect(cy.persistence.writers.holds(guildKey('g2'))).toBe(true);
        await Promise.all([ada.persistence.flush(), cy.persistence.flush()]);
        expect(stored(guildKey('g1'), GUILD)).toEqual(['g1 line']);
        expect(stored(guildKey('g2'), GUILD)).toEqual(['g2 line']);
        // Each lock is the record's own.
        expect(env.locks.names).toEqual(
            expect.arrayContaining([
                `toolasha-chat-history-writer:test.milkywayidle.com:${guildKey('g1')}`,
                `toolasha-chat-history-writer:test.milkywayidle.com:${guildKey('g2')}`,
            ])
        );
    });

    test('a character moving guild lets the old lock go and never writes new lines to the old guild', async () => {
        const env = profile();
        const ada = await openPage('101', 'g1', env);
        const bob = await openPage('202', 'g1', env);
        ada.persistence.record(GUILD, line('Ada', 'g1 before', 1));
        await ada.persistence.flush();
        await settle();
        bob.persistence.record(GUILD, line('Bob', 'bob in g1', 2));
        await bob.persistence.flush();

        // Ada moves to g2: her g1 lock goes to Bob, who is still in g1.
        ada.guildId = 'g2';
        ada.persistence.noteGuildRoster({ 101: { guildID: 'g2' } });
        await settle();
        expect(ada.persistence.writers.holds(guildKey('g1'))).toBe(false);
        expect(bob.persistence.writers.holds(guildKey('g1'))).toBe(true);
        ada.persistence.record(GUILD, line('Ada', 'g2 after', 3));
        await ada.persistence.flush();
        await settle();
        await ada.persistence.flush();
        await settle();
        expect(stored(guildKey('g1'), GUILD)).toEqual(expect.arrayContaining(['g1 before', 'bob in g1']));
        expect(stored(guildKey('g1'), GUILD)).not.toContain('g2 after');
        expect(stored(guildKey('g2'), GUILD)).toEqual(['g2 after']);
    });

    test('a non-writer moving guild drops its hand-off marker: no write loop for a guild with no lines', async () => {
        const env = profile();
        const ada = await openPage('101', 'g1', env);
        const bob = await openPage('202', 'g1', env);
        ada.persistence.record(GUILD, line('Ada', 'g1 before', 1));
        await ada.persistence.flush();
        await settle();
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
        try {
            bob.persistence.record(GUILD, line('Bob', 'bob in g1', 2));
            const handedOff = bob.persistence.flush();
            await vi.advanceTimersByTimeAsync(50);
            await handedOff;
            expect(bob.persistence.unwritten.has(GUILD)).toBe(true);
            // Bob moves to g2, which stays quiet: his g1 lines are held and written to g1.
            bob.guildId = 'g2';
            bob.persistence.noteGuildRoster({ 202: { guildID: 'g2' } });
            await vi.advanceTimersByTimeAsync(50);
            expect(stored(guildKey('g1'), GUILD)).toEqual(expect.arrayContaining(['g1 before', 'bob in g1']));
            const flush = vi.spyOn(bob.persistence, 'flush');
            const { STALE_HANDOFF_MS } = await import('./chat-history-writer.js');
            await vi.advanceTimersByTimeAsync(STALE_HANDOFF_MS + 60 * 1000);
            // Nothing is left to write for g2; the marker must not re-arm a write every second.
            expect(flush.mock.calls.length).toBeLessThanOrEqual(3);
            expect(bob.persistence.unwritten.has(GUILD)).toBe(false);
            expect(shared.db[guildKey('g2')]).toBeUndefined();
        } finally {
            vi.useRealTimers();
        }
    });

    test('a hand-off is taken only into the record it names in the writer’s own context', async () => {
        const env = profile();
        const ada = await openPage('101', 'g1', env);
        ada.persistence.record(GUILD, line('Ada', 'g1 line', 1));
        await ada.persistence.flush();
        await settle();
        // A payload naming g1 but carrying a public tab, and one naming a record Ada does not hold.
        ada.persistence._takeHandoff(guildKey('g1'), { tabs: { [TRADE]: [line('X', 'not guild', 2)] } });
        ada.persistence.writers._receive({
            type: 'chat-history-lines',
            host: 'test.milkywayidle.com',
            key: guildKey('g2'),
            tabs: { [GUILD]: [line('Y', 'g2 line', 3)] },
        });
        await ada.persistence.flush();
        expect(stored(guildKey('g1'), GUILD)).toEqual(['g1 line']);
        expect(ada.persistence.tabs[TRADE]).toBeUndefined();
    });
});

describe('origins', () => {
    test('the test server and the live game never share a writer or a hand-off', async () => {
        // One lock manager and one bus standing in for the browser: the names alone keep the hosts apart here,
        // and in a browser the origin does as well.
        const locks = fakeLocks();
        const openChannel = fakeBus();
        const testServer = { host: 'test.milkywayidle.com', locks, openChannel };
        const live = { host: 'www.milkywayidle.com', locks, openChannel };
        const ada = await openPage('101', null, testServer);
        const bob = await openPage('202', null, live);
        ada.persistence.record(TRADE, line('Tom', 'test line', 1));
        bob.persistence.record(TRADE, line('Tom', 'live line', 2));
        await Promise.all([ada.persistence.flush(), bob.persistence.flush()]);
        await settle();
        // Each is its own host's writer: neither waits on, nor hands lines to, the other.
        expect(ada.persistence.writers.holds(TRADE_KEY)).toBe(true);
        expect(bob.persistence.writers.holds(TRADE_KEY)).toBe(true);
        expect(locks.names).toEqual(
            expect.arrayContaining([
                `toolasha-chat-history-writer:test.milkywayidle.com:${TRADE_KEY}`,
                `toolasha-chat-history-writer:www.milkywayidle.com:${TRADE_KEY}`,
            ])
        );
        expect(ada.persistence.unwritten.size).toBe(0);
        expect(bob.persistence.unwritten.size).toBe(0);
        // A hand-off naming the other host is ignored even on a shared bus.
        ada.persistence.writers._receive({
            type: 'chat-history-lines',
            host: 'www.milkywayidle.com',
            key: TRADE_KEY,
            tabs: { [TRADE]: [line('Tom', 'live leak', 3)] },
        });
        expect(texts(ada.persistence.tabs[TRADE])).not.toContain('live leak');
    });

    test('nothing here uses Tampermonkey storage, which is shared across sites', () => {
        for (const file of ['chat-history-writer.js', 'chat-history-persistence.js']) {
            const source = readFileSync(new URL(`./${file}`, import.meta.url), 'utf8');
            expect(source).not.toMatch(/\bGM[_.]/);
        }
    });
});
