/**
 * Tests for WebSocket Hook Module
 *
 * Scoped to the message-processing pipeline (isGameSocket, handler registration,
 * dedup/skip-dedup logic, cleanup) — the pieces that are pure logic once a message
 * string arrives. install()/wrapWebSocketConstructor() patch the global WebSocket and
 * MessageEvent.prototype and are integration surface better exercised manually in the
 * userscript itself.
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('./profile-manager.js', () => ({
    setCurrentProfile: vi.fn(),
    evidenceFromSharedProfile: vi.fn(() => null),
    noteSharedClassEvidence: vi.fn(),
}));

vi.mock('./storage.js', () => ({
    default: {
        getJSON: vi.fn(async () => []),
        setJSON: vi.fn(async () => {}),
        // The read and write of the two mocks above as one step, or null when the record cannot be read
        update: vi.fn(async (key, mutate, storeName) => {
            const current = await storage.getJSON(key, storeName, null);
            if (current === UNREADABLE) return null;
            const value = mutate(current ?? undefined, current != null);
            await storage.setJSON(key, value, storeName, true);
            return { written: true, value };
        }),
        tryGet: vi.fn(async (key, storeName) => {
            const value = await storage.getJSON(key, storeName, null);
            return value === UNREADABLE ? null : { found: value != null, value };
        }),
        parseJSON: (raw, _key, fallback = null) => raw ?? fallback,
        onBeforeTeardown: vi.fn(),
    },
}));

const UNREADABLE = Symbol('unreadable');

const { default: webSocketHook } = await import('./websocket.js');
const { setCurrentProfile, evidenceFromSharedProfile, noteSharedClassEvidence } = await import('./profile-manager.js');
const storage = (await import('./storage.js')).default;

/** websocket.js's BATTLE_BRIDGE_MIN_INTERVAL_MS */
const BATTLE_INTERVAL_MS = 60 * 1000;

function msg(type, extra = {}) {
    return JSON.stringify({ type, ...extra });
}

/** A stand-in for one game connection — only its identity matters here. */
function gameSocket(url = 'wss://api.milkywayidle.com/ws') {
    return { url, send() {} };
}

beforeEach(() => {
    webSocketHook.messageHandlers.clear();
    webSocketHook.socketEventHandlers.clear();
    webSocketHook.processedMessages.clear();
    webSocketHook.recentActionCompleted.clear();
    // A prior test's client data would add writes to the next simulator snapshot and consume its failure mock.
    webSocketHook.pendingClientData = null;
    vi.clearAllMocks();
    storage.getJSON.mockImplementation(async () => []);
    storage.setJSON.mockImplementation(async () => {});
});

describe('isGameSocket', () => {
    test('recognizes the live and test API hosts', () => {
        expect(webSocketHook.isGameSocket({ url: 'wss://api.milkywayidle.com/ws' })).toBe(true);
        expect(webSocketHook.isGameSocket({ url: 'wss://api-test.milkywayidle.com/ws' })).toBe(true);
    });

    test('recognizes the CN mirror API hosts', () => {
        expect(webSocketHook.isGameSocket({ url: 'wss://api.milkywayidlecn.com/ws' })).toBe(true);
        expect(webSocketHook.isGameSocket({ url: 'wss://api-test.milkywayidlecn.com/ws' })).toBe(true);
        expect(webSocketHook.isGameSocket({ url: 'wss://api.milkywayidlecn.com/other' })).toBe(false);
    });

    test('rejects unrelated sockets and missing url/socket', () => {
        expect(webSocketHook.isGameSocket({ url: 'wss://example.com/ws' })).toBe(false);
        expect(webSocketHook.isGameSocket(null)).toBe(false);
        expect(webSocketHook.isGameSocket({})).toBe(false);
        // A url that is not a string is not a url
        expect(webSocketHook.isGameSocket({ url: 12 })).toBe(false);
    });

    test('accepts a socket from another realm', () => {
        // Another userscript replacing `window.WebSocket` with its own
        // constructor — a Tampermonkey sandbox and the page do not share
        // prototypes, so `instanceof WebSocket` would be silently false here
        // and the game's traffic would simply stop being seen
        class ForeignWebSocket {
            constructor(url) {
                this.url = url;
            }
            send() {}
        }

        expect(webSocketHook.isGameSocket(new ForeignWebSocket('wss://api.milkywayidle.com/ws'))).toBe(true);
    });
});

describe('on / off handler registration', () => {
    test('registers and invokes a handler for its message type', () => {
        const handler = vi.fn();
        webSocketHook.on('test_type', handler);
        webSocketHook.processMessage(msg('test_type', { foo: 'bar' }));
        // Handlers are invoked with the owning socket alongside the payload; a
        // message processed without one carries `socket: null`
        expect(handler).toHaveBeenCalledWith({ type: 'test_type', foo: 'bar' }, { socket: null });
    });

    test('does not register the same handler function twice', () => {
        const handler = vi.fn();
        webSocketHook.on('test_type', handler);
        webSocketHook.on('test_type', handler);
        webSocketHook.processMessage(msg('test_type'));
        expect(handler).toHaveBeenCalledTimes(1);
    });

    test('off() removes a handler so it no longer fires', () => {
        const handler = vi.fn();
        webSocketHook.on('test_type', handler);
        webSocketHook.off('test_type', handler);
        webSocketHook.processMessage(msg('test_type'));
        expect(handler).not.toHaveBeenCalled();
    });

    test('wildcard "*" handlers receive every message type', () => {
        const wildcard = vi.fn();
        webSocketHook.on('*', wildcard);
        webSocketHook.processMessage(msg('anything'));
        expect(wildcard).toHaveBeenCalledWith({ type: 'anything' }, { socket: null });
    });

    test('a handler that throws does not stop other handlers for the same type', () => {
        const throwing = () => {
            throw new Error('boom');
        };
        const ok = vi.fn();
        webSocketHook.on('test_type', throwing);
        webSocketHook.on('test_type', ok);
        expect(() => webSocketHook.processMessage(msg('test_type'))).not.toThrow();
        expect(ok).toHaveBeenCalled();
    });

    test('a rejecting async handler does not throw synchronously', async () => {
        webSocketHook.on('test_type', async () => {
            throw new Error('async boom');
        });
        expect(() => webSocketHook.processMessage(msg('test_type'))).not.toThrow();
        // Let the rejection's .catch() handler run
        await new Promise((r) => setTimeout(r, 0));
    });

    test('malformed JSON does not throw', () => {
        expect(() => webSocketHook.processMessage('not json{')).not.toThrow();
    });
});

describe('content-hash deduplication', () => {
    test('drops a byte-identical repeat of a message type not in the skip-dedup list', () => {
        const handler = vi.fn();
        webSocketHook.on('some_generic_type', handler);
        const message = msg('some_generic_type', { value: 1 });

        webSocketHook.processMessage(message);
        webSocketHook.processMessage(message);

        expect(handler).toHaveBeenCalledTimes(1);
    });

    test('a message with different content is not deduped even with the same type', () => {
        const handler = vi.fn();
        webSocketHook.on('some_generic_type', handler);

        webSocketHook.processMessage(msg('some_generic_type', { value: 1 }));
        webSocketHook.processMessage(msg('some_generic_type', { value: 2 }));

        expect(handler).toHaveBeenCalledTimes(2);
    });

    test('skip-dedup message types (e.g. action_completed) are processed every time', () => {
        const handler = vi.fn();
        webSocketHook.on('quests_updated', handler);
        const message = msg('quests_updated', { value: 1 });

        webSocketHook.processMessage(message);
        webSocketHook.processMessage(message);

        expect(handler).toHaveBeenCalledTimes(2);
    });

    test('item_marks_updated survives the hash when only a later mark changes', () => {
        // The game sends the whole list each time, so an unchanged first mark makes two
        // updates agree well past the dedup prefix — the second is the lock toggle itself
        const handler = vi.fn();
        webSocketHook.on('item_marks_updated', handler);
        const first = {
            id: 138,
            characterID: 30404,
            itemHrid: '/items/cheese',
            kind: 'lock',
            minEnhancementLevel: 0,
            maxEnhancementLevel: 1000,
        };
        const second = { ...first, id: 139, itemHrid: '/items/milk' };

        webSocketHook.processMessage(msg('item_marks_updated', { characterItemMarks: [first] }));
        webSocketHook.processMessage(msg('item_marks_updated', { characterItemMarks: [first, second] }));

        expect(handler).toHaveBeenCalledTimes(2);
    });

    test('character_blocks_updated survives the hash: a block repeated after an unblock is not dropped', () => {
        // Live 2026-11-30: block, unblock, block the same player again. The second block is byte-identical
        // to the first, and dropping it left the block list empty while the game hid the player.
        const handler = vi.fn();
        webSocketHook.on('character_blocks_updated', handler);
        const blocked = msg('character_blocks_updated', { blockedCharacterMap: { 27427: 'simonmysun' } });
        const empty = msg('character_blocks_updated', { blockedCharacterMap: {} });

        webSocketHook.processMessage(blocked);
        webSocketHook.processMessage(empty);
        webSocketHook.processMessage(blocked);
        webSocketHook.processMessage(empty);

        expect(handler).toHaveBeenCalledTimes(4);
        expect(handler.mock.calls[2][0].blockedCharacterMap).toEqual({ 27427: 'simonmysun' });
    });

    test('character_blocks_updated survives the hash when only a later entry changes', () => {
        // The whole list arrives each time; a long list agrees past the dedup prefix
        const handler = vi.fn();
        webSocketHook.on('character_blocks_updated', handler);
        const base = { 10001: 'AVeryLongCharacterNameOne', 10002: 'AVeryLongCharacterNameTwo', 10003: 'Third' };

        webSocketHook.processMessage(msg('character_blocks_updated', { blockedCharacterMap: base }));
        webSocketHook.processMessage(
            msg('character_blocks_updated', { blockedCharacterMap: { ...base, 27427: 'simonmysun' } })
        );

        expect(handler).toHaveBeenCalledTimes(2);
    });

    test.each(['combat_triggers_updated', 'all_combat_triggers_updated'])(
        '%s survives the hash, so a second trigger edit is not dropped',
        (type) => {
            // Two edits to one ability's triggers open with the same type, trigger type and
            // ability hrid; the changed condition sits past the 100-character prefix
            const handler = vi.fn();
            webSocketHook.on(type, handler);
            const base = {
                combatTriggerTypeHrid: '/combat_trigger_types/ability',
                abilityHrid: '/abilities/frost_surge',
                itemHrid: '',
            };
            const trigger = (value) => [
                {
                    dependencyHrid: '/combat_trigger_dependencies/targeted_enemy',
                    conditionHrid: '/combat_trigger_conditions/current_hp',
                    comparatorHrid: '/combat_trigger_comparators/greater_than_equal',
                    value,
                },
            ];

            webSocketHook.processMessage(msg(type, { ...base, combatTriggers: trigger(100) }));
            webSocketHook.processMessage(msg(type, { ...base, combatTriggers: trigger(5000) }));

            expect(handler).toHaveBeenCalledTimes(2);
        }
    );

    test('achievements_updated survives the hash when only a later achievement changes', () => {
        const handler = vi.fn();
        webSocketHook.on('achievements_updated', handler);
        const first = { achievementHrid: '/achievements/defeat_100_fly', isCompleted: true };

        webSocketHook.processMessage(msg('achievements_updated', { achievements: [first] }));
        webSocketHook.processMessage(
            msg('achievements_updated', {
                achievements: [first, { achievementHrid: '/achievements/defeat_100_jerry', isCompleted: true }],
            })
        );

        expect(handler).toHaveBeenCalledTimes(2);
    });

    test('chat_message_updated survives the hash, so an undelete is not dropped', () => {
        // Delete and undelete of one message agree until isDeleted, past the dedup prefix
        const handler = vi.fn();
        webSocketHook.on('chat_message_updated', handler);
        const base = { id: 2239150, chan: '/chat_channel_types/trade', sName: 'MillenniumTest', m: 'selling cheese' };

        webSocketHook.processMessage(msg('chat_message_updated', { message: { ...base, isDeleted: true } }));
        webSocketHook.processMessage(msg('chat_message_updated', { message: { ...base, isDeleted: false } }));

        expect(handler).toHaveBeenCalledTimes(2);
    });

    test('new_battle survives the hash, so every baseline is re-seeded', () => {
        // It seeds every monster and player baseline there is, and two
        // consecutive waves of the same zone open identically for well past a
        // hundred characters. Dropped, the next fight is diffed against the
        // last one's units
        const handler = vi.fn();
        webSocketHook.on('new_battle', handler);

        const battle = (id) =>
            JSON.stringify({
                type: 'new_battle',
                combatMonsterHrid: '/monsters/abyssal_imp',
                players: [{ character: { name: 'MillenniumTest' } }],
                battleId: id,
            });

        expect(battle(41).slice(0, 100)).toBe(battle(42).slice(0, 100));
        webSocketHook.processMessage(battle(41));
        webSocketHook.processMessage(battle(42));

        expect(handler).toHaveBeenCalledTimes(2);
    });

    test('guild_battle_updated survives the hash, which its first 100 chars would not', () => {
        // The trial spectator stream is the worst collision of the lot: every
        // tick opens with the same type, battle and tier, and only the health
        // past the hash window differs. Hashed, a whole trial is one tick
        const handler = vi.fn();
        webSocketHook.on('guild_battle_updated', handler);

        const tick = (hp) =>
            JSON.stringify({
                type: 'guild_battle_updated',
                battleId: 1,
                tier: 2,
                pMap: { 1: { cHP: 2612, mHP: 2612, cMP: 2180, mMP: 2180, isActive: true, leftCombat: false } },
                mMap: { 0: { cHP: hp, mHP: 618_000 } },
            });

        // The two differ, and they differ only well past the window
        expect(tick(454_807).slice(0, 100)).toBe(tick(453_402).slice(0, 100));

        webSocketHook.processMessage(tick(454_807));
        webSocketHook.processMessage(tick(453_402));

        expect(handler).toHaveBeenCalledTimes(2);
    });

    test('the whole guild-trial family survives the hash', () => {
        // `guild_skilling_updated` is the worst of them: the window ends exactly
        // where `currentProgress` begins, and only `actionCounter` — the last
        // field in the message — ever changes between ticks. The lifecycle four
        // are short enough to fit inside the window whole, so a second trial of
        // the same skill would silently drop its own start or end
        const cases = {
            guild_skilling_updated: (n) =>
                `{"type":"guild_skilling_updated","trialHrid":"/guild_skilling/crafting","tier":10,` +
                `"currentProgress":0.243,"targetWorkValue":88920,"actionCounter":${n}}`,
            new_guild_battle: (n) => `{"type":"new_guild_battle","battleId":1,"wave":1,"tier":${n},"players":[]}`,
            new_guild_skilling: (n) =>
                `{"type":"new_guild_skilling","trialHrid":"/guild_skilling/crafting","tier":${n}}`,
            end_guild_battle: (n) => `{"type":"end_guild_battle","battleId":${n},"trialHrid":"/guild_combat/badger"}`,
            end_guild_skilling: (n) =>
                `{"type":"end_guild_skilling","trialHrid":"/guild_skilling/crafting","tier":${n}}`,
        };

        for (const [type, build] of Object.entries(cases)) {
            const handler = vi.fn();
            webSocketHook.on(type, handler);

            webSocketHook.processMessage(build(1));
            webSocketHook.processMessage(build(1));
            webSocketHook.processMessage(build(2));

            expect(handler, type).toHaveBeenCalledTimes(3);
        }

        // And the reason the first of them needs it at all
        expect(cases.guild_skilling_updated(83).slice(0, 100)).toBe(cases.guild_skilling_updated(84).slice(0, 100));
    });

    test('action_completed uses a 50ms TTL dedup instead of the content hash', () => {
        const handler = vi.fn();
        webSocketHook.on('action_completed', handler);
        const message = msg('action_completed', { value: 1 });

        webSocketHook.processMessage(message);
        webSocketHook.processMessage(message); // duplicate within 50ms window -> dropped

        expect(handler).toHaveBeenCalledTimes(1);
    });

    test('loot_opened repeats within 50ms are deduped the same way as action_completed', () => {
        const handler = vi.fn();
        webSocketHook.on('loot_opened', handler);
        const message = msg('loot_opened', { chest: 'x' });

        webSocketHook.processMessage(message);
        webSocketHook.processMessage(message);

        expect(handler).toHaveBeenCalledTimes(1);
    });

    // Shape captured on the test server, 2026-12-22: the rows carry the zero timestamp, so two openings that pay
    // the same are byte-identical. Ten Labyrinth Refinement Chests opened 2.6 s apart reached Toolasha as four.
    const row = (itemHrid, count) => ({
        id: 0,
        characterID: 30404,
        itemLocationHrid: '/item_locations/inventory',
        itemHrid,
        enhancementLevel: 0,
        count,
        offlineCount: 0,
        hash: '',
        createdAt: '0001-01-01T00:00:00Z',
        updatedAt: '0001-01-01T00:00:00Z',
    });
    const opening = (...counts) =>
        msg('loot_opened', {
            openedItem: { ...row('/items/labyrinth_refinement_chest', 1), id: 5316932 },
            gainedItems: counts.map((count) => row('/items/labyrinth_refinement_shard', count)),
        });

    test('chests opened one after another that pay the same are each counted', () => {
        vi.useFakeTimers();
        try {
            const handler = vi.fn();
            webSocketHook.on('loot_opened', handler);
            for (let i = 0; i < 4; i++) {
                webSocketHook.processMessage(opening(1));
                webSocketHook.processMessage(opening(1)); // the same frame through the second path
                vi.advanceTimersByTime(2600);
            }
            expect(handler).toHaveBeenCalledTimes(4);
        } finally {
            vi.useRealTimers();
        }
    });

    test('two chests handled at once that differ only in the middle are both counted', () => {
        const handler = vi.fn();
        webSocketHook.on('loot_opened', handler);
        webSocketHook.processMessage(opening(1, 5));
        webSocketHook.processMessage(opening(2, 5));
        expect(handler).toHaveBeenCalledTimes(2);
    });

    test('a clock set back does not hold a repeat off until it catches up', () => {
        vi.useFakeTimers({ now: 1_000_000 });
        try {
            const handler = vi.fn();
            webSocketHook.on('loot_opened', handler);
            webSocketHook.processMessage(opening(1));
            vi.setSystemTime(400_000);
            webSocketHook.processMessage(opening(1));
            expect(handler).toHaveBeenCalledTimes(2);
        } finally {
            vi.useRealTimers();
        }
    });

    test('community_buffs_updated repeats with identical openings are processed every time', () => {
        // Two donations to the same buff differ only past the 100-char hash
        // window (expireTime/level) — the type must skip the content hash
        const handler = vi.fn();
        webSocketHook.on('community_buffs_updated', handler);
        const message = msg('community_buffs_updated', { communityBuffs: [{ id: 'stable', level: 5 }] });

        webSocketHook.processMessage(message);
        webSocketHook.processMessage(message);

        expect(handler).toHaveBeenCalledTimes(2);
    });

    test('guild_updated repeats with identical openings are processed every time', () => {
        const handler = vi.fn();
        webSocketHook.on('guild_updated', handler);
        const message = msg('guild_updated', { guild: { id: 'same-guild', name: 'Same Name', xp: 1 } });

        webSocketHook.processMessage(message);
        webSocketHook.processMessage(message);

        expect(handler).toHaveBeenCalledTimes(2);
    });

    test('the same payload from two different sockets is processed twice', () => {
        // A character switch overlaps two connections: the old socket is still
        // closing while the new one delivers the arriving character's opening
        // state. Two characters' first message of a type agree for far more than
        // a hundred characters, so a globally-keyed hash dropped the *new*
        // character's message as a duplicate of the old character's
        const handler = vi.fn();
        webSocketHook.on('some_generic_type', handler);
        const message = msg('some_generic_type', { value: 1 });

        webSocketHook.processMessage(message, gameSocket());
        webSocketHook.processMessage(message, gameSocket());

        expect(handler).toHaveBeenCalledTimes(2);
    });

    test('a repeat on the same socket is still dropped', () => {
        // The scoping must not cost the dedup its actual job: one physical frame
        // reaching two interception paths is still one message
        const handler = vi.fn();
        webSocketHook.on('some_generic_type', handler);
        const socket = gameSocket();
        const message = msg('some_generic_type', { value: 1 });

        webSocketHook.processMessage(message, socket);
        webSocketHook.processMessage(message, socket);

        expect(handler).toHaveBeenCalledTimes(1);
    });

    test('the TTL dedup is socket-scoped too, so a new socket loses no loot_opened', () => {
        // `loot_opened` and `action_completed` skip the content hash and use the
        // 50 ms TTL key instead — same cross-socket collision, same data loss,
        // and for loot_opened the lost message is a chest that paid out
        const handler = vi.fn();
        webSocketHook.on('loot_opened', handler);
        const message = msg('loot_opened', { chest: 'x' });

        const oldSocket = gameSocket();
        webSocketHook.processMessage(message, oldSocket);
        webSocketHook.processMessage(message, oldSocket); // genuine duplicate: dropped
        webSocketHook.processMessage(message, gameSocket()); // a different connection: kept

        expect(handler).toHaveBeenCalledTimes(2);
    });

    test('handlers are told which socket delivered the message', () => {
        const handler = vi.fn();
        const socket = gameSocket();
        webSocketHook.on('some_generic_type', handler);

        webSocketHook.processMessage(msg('some_generic_type', { value: 1 }), socket);

        expect(handler).toHaveBeenCalledWith({ type: 'some_generic_type', value: 1 }, { socket });
    });

    describe('content dedup window', () => {
        // 'some_generic_type' is not in SKIP_DEDUP_TYPES, so these go through the content dedup.
        const WINDOW = 1000;
        const blocks = (ids) =>
            msg('some_generic_type', { characterBlockMap: Object.fromEntries(ids.map((i) => [i, i])) });

        beforeEach(() => {
            vi.useFakeTimers();
            vi.setSystemTime(new Date('2026-11-30T12:00:00Z'));
        });
        afterEach(() => {
            vi.useRealTimers();
        });

        test('the same frame reaching processMessage twice in one task is one dispatch', () => {
            const handler = vi.fn();
            const socket = gameSocket();
            webSocketHook.on('some_generic_type', handler);
            const frame = blocks([1]);

            webSocketHook.processMessage(frame, socket); // the hooked getter
            vi.advanceTimersByTime(5);
            webSocketHook.processMessage(frame, socket); // the listener, or a re-dispatch

            expect(handler).toHaveBeenCalledTimes(1);
        });

        test('block, unblock, block again is three dispatches, not two', () => {
            const handler = vi.fn();
            const socket = gameSocket();
            webSocketHook.on('some_generic_type', handler);

            webSocketHook.processMessage(blocks([7]), socket);
            vi.advanceTimersByTime(3000);
            webSocketHook.processMessage(blocks([]), socket);
            vi.advanceTimersByTime(3000);
            webSocketHook.processMessage(blocks([7]), socket); // byte-identical to the first

            expect(handler).toHaveBeenCalledTimes(3);
        });

        test('an identical message past the window is a second event', () => {
            const handler = vi.fn();
            const socket = gameSocket();
            webSocketHook.on('some_generic_type', handler);

            webSocketHook.processMessage(blocks([7]), socket);
            vi.advanceTimersByTime(WINDOW);
            webSocketHook.processMessage(blocks([7]), socket); // exactly at the edge: still a repeat
            expect(handler).toHaveBeenCalledTimes(1);
            vi.advanceTimersByTime(1);
            webSocketHook.processMessage(blocks([7]), socket);

            expect(handler).toHaveBeenCalledTimes(2);
        });

        test('messages sharing a long prefix and both edges, differing in the middle, are both handled', () => {
            const handler = vi.fn();
            const socket = gameSocket();
            webSocketHook.on('some_generic_type', handler);
            const pad = 'x'.repeat(400);
            const a = msg('some_generic_type', { head: pad, mid: 'aaaa', tail: pad });
            const b = msg('some_generic_type', { head: pad, mid: 'bbbb', tail: pad });
            expect(a.slice(0, 100)).toBe(b.slice(0, 100));
            expect(a.length).toBe(b.length);

            webSocketHook.processMessage(a, socket);
            webSocketHook.processMessage(b, socket);

            expect(handler).toHaveBeenCalledTimes(2);
        });

        test('the same frame on two sockets is two dispatches', () => {
            const handler = vi.fn();
            webSocketHook.on('some_generic_type', handler);
            const frame = blocks([1]);

            webSocketHook.processMessage(frame, gameSocket());
            webSocketHook.processMessage(frame, gameSocket());

            expect(handler).toHaveBeenCalledTimes(2);
        });

        test('the map holds one entry per socket and type, however many messages come', () => {
            const socket = gameSocket();
            for (let i = 0; i < 500; i++) {
                webSocketHook.processMessage(msg('some_generic_type', { i }), socket);
                webSocketHook.processMessage(msg('other_generic_type', { i }), socket);
                vi.advanceTimersByTime(10);
            }
            expect(webSocketHook.processedMessages.size).toBe(2);
        });

        test('A, B, A inside the window is three dispatches', () => {
            const handler = vi.fn();
            const socket = gameSocket();
            webSocketHook.on('some_generic_type', handler);

            webSocketHook.processMessage(blocks([1]), socket);
            vi.advanceTimersByTime(100);
            webSocketHook.processMessage(blocks([]), socket);
            vi.advanceTimersByTime(100);
            webSocketHook.processMessage(blocks([1]), socket);

            expect(handler).toHaveBeenCalledTimes(3);
        });

        test('an echo of the latest frame collapses, including the echo of B after A, B', () => {
            const handler = vi.fn();
            const socket = gameSocket();
            webSocketHook.on('some_generic_type', handler);

            webSocketHook.processMessage(blocks([1]), socket);
            vi.advanceTimersByTime(5);
            webSocketHook.processMessage(blocks([1]), socket); // echo of A
            expect(handler).toHaveBeenCalledTimes(1);

            webSocketHook.processMessage(blocks([]), socket); // B
            vi.advanceTimersByTime(5);
            webSocketHook.processMessage(blocks([]), socket); // echo of B
            expect(handler).toHaveBeenCalledTimes(2);
        });

        test('a clock stepping backwards does not freeze the dedup', () => {
            const handler = vi.fn();
            const socket = gameSocket();
            webSocketHook.on('some_generic_type', handler);
            const now = vi.spyOn(performance, 'now');
            try {
                now.mockReturnValue(100000);
                webSocketHook.processMessage(blocks([1]), socket);
                now.mockReturnValue(100000 - 60000); // a minute back
                webSocketHook.processMessage(blocks([1]), socket);
                expect(handler).toHaveBeenCalledTimes(2);
            } finally {
                now.mockRestore();
            }
        });
    });
});

describe('saveCombatSimData side effects', () => {
    test('profile_shared stores the profile in memory and persists the profile list', async () => {
        const profileMessage = msg('profile_shared', {
            profile: { sharableCharacter: { id: 'char-1', name: 'Hero' } },
        });

        webSocketHook.processMessage(profileMessage);
        // saveCombatSimData is fire-and-forget async; flush microtasks
        await new Promise((r) => setTimeout(r, 0));

        expect(setCurrentProfile).toHaveBeenCalled();
        const savedProfile = setCurrentProfile.mock.calls[0][0];
        expect(savedProfile.characterID).toBe('char-1');
        expect(savedProfile.characterName).toBe('Hero');
        // Immediate: the GM copy an external page reads is written right after, and a
        // debounced IndexedDB write would leave the two disagreeing meanwhile.
        expect(storage.setJSON).toHaveBeenCalledWith('profile_list', expect.any(Array), 'combatExport', true);

        // class-inference.js's shared-profile fallback: the evidence this
        // profile shows is derived and cached under the player's name
        expect(evidenceFromSharedProfile).toHaveBeenCalledWith(savedProfile);
        expect(noteSharedClassEvidence).toHaveBeenCalledWith('Hero', evidenceFromSharedProfile.mock.results[0].value);
    });

    test('a profile with no character id is logged by its field names, never its contents', () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
            webSocketHook.processMessage(
                msg('profile_shared', { profile: { sharableCharacter: { name: 'Someone Else' }, combatLevel: 99 } })
            );
            const logged = JSON.stringify(error.mock.calls);
            expect(logged).toContain('sharableCharacter, combatLevel');
            expect(logged).not.toContain('Someone Else');
        } finally {
            error.mockRestore();
        }
    });

    test('a profile_shared message with no profile at all is ignored without throwing', async () => {
        const profileMessage = msg('profile_shared', {});
        expect(() => webSocketHook.processMessage(profileMessage)).not.toThrow();
        await new Promise((r) => setTimeout(r, 0));
        expect(setCurrentProfile).not.toHaveBeenCalled();
        expect(storage.setJSON).not.toHaveBeenCalled();
        expect(noteSharedClassEvidence).not.toHaveBeenCalled();
    });

    test('the "Unknown" placeholder name is never cached as class evidence', async () => {
        // sharableCharacter carries no name here, so characterName falls back
        // to the literal placeholder — caching it would risk mislabelling a
        // real future player who happens to share that name
        const profileMessage = msg('profile_shared', {
            profile: { sharableCharacter: { id: 'char-1' } },
        });
        webSocketHook.processMessage(profileMessage);
        await new Promise((r) => setTimeout(r, 0));

        expect(setCurrentProfile).toHaveBeenCalled();
        expect(noteSharedClassEvidence).not.toHaveBeenCalled();
    });

    test('each share re-reads the stored list, so a second tab does not clobber the first', async () => {
        // The list used to be cached on the hook after the first read, which meant a
        // second game tab wrote its own copy over whatever the other tab had shared.
        let onDisk = [];
        storage.getJSON.mockImplementation(async (key) => (key === 'profile_list' ? onDisk : null));
        storage.setJSON.mockImplementation(async (key, value) => {
            if (key === 'profile_list') onDisk = value;
        });

        webSocketHook.processMessage(
            msg('profile_shared', { profile: { sharableCharacter: { id: 'char-1', name: 'One' } } })
        );
        await new Promise((r) => setTimeout(r, 0));

        // Stands in for the other tab writing while this one holds no lock
        onDisk = [{ characterID: 'char-other', characterName: 'Other' }, ...onDisk];

        webSocketHook.processMessage(
            msg('profile_shared', { profile: { sharableCharacter: { id: 'char-2', name: 'Two' } } })
        );
        await new Promise((r) => setTimeout(r, 0));

        expect(storage.getJSON.mock.calls.filter((c) => c[0] === 'profile_list')).toHaveLength(2);
        expect(onDisk.map((p) => p.characterID)).toEqual(['char-2', 'char-other', 'char-1']);
    });

    test('a repeat share of the same character moves it to the front rather than duplicating', async () => {
        let onDisk = [];
        storage.getJSON.mockImplementation(async (key) => (key === 'profile_list' ? onDisk : null));
        storage.setJSON.mockImplementation(async (key, value) => {
            if (key === 'profile_list') onDisk = value;
        });

        for (const id of ['char-1', 'char-2', 'char-1']) {
            webSocketHook.processMessage(msg('profile_shared', { profile: { sharableCharacter: { id, name: id } } }));
            await new Promise((r) => setTimeout(r, 0));
        }

        expect(onDisk.map((p) => p.characterID)).toEqual(['char-1', 'char-2']);
    });

    test('two shares in the same tick both survive rather than the later one winning', async () => {
        // The handler reads the list, merges, then writes — across two awaits. Fired
        // back to back, both used to read the same empty list and the second write
        // dropped the first profile from IndexedDB and the GM copy alike.
        let onDisk = [];
        storage.getJSON.mockImplementation(async (key) => {
            await new Promise((r) => setTimeout(r, 0)); // a real IDB read is not instant
            return key === 'profile_list' ? onDisk : null;
        });
        storage.setJSON.mockImplementation(async (key, value) => {
            if (key === 'profile_list') onDisk = value;
        });

        webSocketHook.processMessage(
            msg('profile_shared', { profile: { sharableCharacter: { id: 'char-1', name: 'One' } } })
        );
        webSocketHook.processMessage(
            msg('profile_shared', { profile: { sharableCharacter: { id: 'char-2', name: 'Two' } } })
        );
        // Wait on the serialising chain itself rather than a fixed delay
        await webSocketHook._profileChain;

        expect(onDisk.map((p) => p.characterID).sort()).toEqual(['char-1', 'char-2']);
    });

    test('a list that cannot be read keeps the saved profiles, here and in the external copy', async () => {
        globalThis.GM_setValue = vi.fn();
        try {
            storage.getJSON.mockImplementation(async (key) => (key === 'profile_list' ? UNREADABLE : null));
            webSocketHook.processMessage(
                msg('profile_shared', { profile: { sharableCharacter: { id: 'char-9', name: 'Nine' } } })
            );
            await webSocketHook._profileChain;

            expect(storage.setJSON).not.toHaveBeenCalled();
            expect(globalThis.GM_setValue.mock.calls.filter(([key]) => key.startsWith('toolasha_profile'))).toEqual([]);
            // The profile is still the one in view
            expect(setCurrentProfile).toHaveBeenCalled();
        } finally {
            delete globalThis.GM_setValue;
        }
    });

    test('a write refused until the reload after a pull still reaches the external copy, beside the others', async () => {
        globalThis.GM_setValue = vi.fn();
        try {
            storage.getJSON.mockImplementation(async () => [{ characterID: 'char-1' }]);
            storage.update.mockImplementationOnce(async () => null);
            webSocketHook.processMessage(
                msg('profile_shared', { profile: { sharableCharacter: { id: 'char-9', name: 'Nine' } } })
            );
            await webSocketHook._profileChain;

            const [, copy] = globalThis.GM_setValue.mock.calls.find(([key]) => key === 'toolasha_profile_list');
            expect(JSON.parse(copy).map((profile) => profile.characterID)).toEqual(['char-9', 'char-1']);
        } finally {
            delete globalThis.GM_setValue;
        }
    });

    test('a stored profile list that is not an array is treated as empty, not thrown on', async () => {
        // A corrupted or hand-edited record; `.filter` on it used to throw and lose the share
        storage.getJSON.mockImplementation(async (key) => (key === 'profile_list' ? { not: 'an array' } : null));
        let written = null;
        storage.setJSON.mockImplementation(async (key, value) => {
            if (key === 'profile_list') written = value;
        });

        webSocketHook.processMessage(
            msg('profile_shared', { profile: { sharableCharacter: { id: 'char-1', name: 'One' } } })
        );
        await new Promise((r) => setTimeout(r, 0));

        expect(written.map((p) => p.characterID)).toEqual(['char-1']);
    });

    test('a profile_shared message with no resolvable character id is skipped without throwing', async () => {
        const profileMessage = msg('profile_shared', { profile: {} });
        expect(() => webSocketHook.processMessage(profileMessage)).not.toThrow();
        await new Promise((r) => setTimeout(r, 0));
        expect(setCurrentProfile).not.toHaveBeenCalled();
    });
});

describe('saveCombatSimData GM-storage bridge stamping', () => {
    // GM_setValue only exists in the Tampermonkey sandbox; stub it per-test so saveCombatSimData's
    // `hasGM` branch runs and so we can inspect exactly what got written.
    beforeEach(() => {
        globalThis.GM_setValue = vi.fn();
        webSocketHook.flushBattleBridge();
        webSocketHook.pendingBattleBridge = null;
        webSocketHook.lastBattleBridgeWriteAt = 0;
        webSocketHook.latestBattleBridge = null;
        // Singleton: a character left by an earlier test would route every battle to a per-character slot
        webSocketHook.bridgeCharacterId = null;
        webSocketHook.bridgeCharacterName = null;
    });

    afterEach(() => {
        webSocketHook.pendingBattleBridge = null;
        webSocketHook.flushBattleBridge();
        webSocketHook.latestBattleBridge = null;
        vi.useRealTimers();
        delete globalThis.GM_setValue;
    });

    function battleWrites(key = 'toolasha_new_battle') {
        return globalThis.GM_setValue.mock.calls.filter(([k]) => k === key).map(([, v]) => v);
    }

    function battleSlot(characterId) {
        return `toolasha_new_battle:${characterId}`;
    }

    // Callers run under fake timers, so the bridge's zero-delay write is advanced rather than awaited
    function loginAs(id, name) {
        webSocketHook.processMessage(msg('init_character_data', { character: { id, name } }));
        vi.advanceTimersByTime(0);
    }

    test("two tabs' battles stay in their own character's slot, so a sim opened for one is not overwritten", () => {
        vi.useFakeTimers();
        // Tab B (char-b) opens a simulator: its battle and snapshot are written
        loginAs('char-b', 'B');
        const fightB = msg('new_battle', { battleId: 1, players: [] });
        webSocketHook.processMessage(fightB);
        vi.advanceTimersByTime(0);
        webSocketHook.saveCombatSimSnapshot(
            { character: { id: 'char-b' } },
            { characterId: 'char-b', characterName: 'B' }
        );

        // Tab A's trailing timer fires afterwards (simulated: same hook, other character)
        loginAs('char-a', 'A');
        const fightA = msg('new_battle', { battleId: 2, players: [] });
        webSocketHook.processMessage(fightA);
        vi.advanceTimersByTime(BATTLE_INTERVAL_MS);

        expect(battleWrites(battleSlot('char-b'))).toEqual([fightB, fightB]);
        expect(battleWrites(battleSlot('char-a'))).toEqual([fightA]);
        // Throttled writes never reach the shared legacy slot; only the sim-open rewrite did
        expect(battleWrites()).toEqual([fightB]);
    });

    test('throttled writes leave the legacy shared slot alone, a simulator open writes it', () => {
        vi.useFakeTimers();
        loginAs('char-1', 'One');
        const fight = msg('new_battle', { battleId: 3, players: [] });
        webSocketHook.processMessage(fight);
        vi.advanceTimersByTime(0);
        expect(battleWrites(battleSlot('char-1'))).toEqual([fight]);
        expect(battleWrites()).toEqual([]);

        webSocketHook.saveCombatSimSnapshot({ character: { id: 'char-1' } }, { characterId: 'char-1' });
        expect(battleWrites()).toEqual([fight]);
        expect(metaWrite('toolasha_new_battle_meta')).toMatchObject({ characterId: 'char-1' });
    });

    test('keeps only the newest few characters battle slots, deleting the rest', () => {
        vi.useFakeTimers();
        const store = {};
        globalThis.GM_setValue = vi.fn((k, v) => {
            store[k] = v;
        });
        globalThis.GM_getValue = vi.fn((k, d) => (k in store ? store[k] : d));
        globalThis.GM_deleteValue = vi.fn((k) => {
            delete store[k];
        });
        try {
            for (let i = 1; i <= 8; i++) {
                loginAs(`char-${i}`, `C${i}`);
                webSocketHook.processMessage(msg('new_battle', { battleId: i, players: [] }));
                vi.advanceTimersByTime(BATTLE_INTERVAL_MS);
            }
            const slots = Object.keys(store).filter((k) => /^toolasha_new_battle:char-\d+$/.test(k));
            expect(slots.sort()).toEqual([3, 4, 5, 6, 7, 8].map((i) => battleSlot(`char-${i}`)));
            expect(store[`${battleSlot('char-1')}_meta`]).toBeUndefined();
            expect(JSON.parse(store.toolasha_new_battle_index)[0]).toBe('char-8');
        } finally {
            delete globalThis.GM_getValue;
            delete globalThis.GM_deleteValue;
        }
    });

    test('the battle slot index is written once per character, not on every battle write', () => {
        vi.useFakeTimers();
        const store = {};
        globalThis.GM_setValue = vi.fn((k, v) => {
            store[k] = v;
        });
        globalThis.GM_getValue = vi.fn((k, d) => (k in store ? store[k] : d));
        try {
            loginAs('char-1', 'C1');
            for (let i = 1; i <= 3; i++) {
                webSocketHook.processMessage(msg('new_battle', { battleId: i, players: [] }));
                vi.advanceTimersByTime(BATTLE_INTERVAL_MS);
            }
            expect(battleWrites(battleSlot('char-1'))).toHaveLength(3);
            const indexWrites = globalThis.GM_setValue.mock.calls.filter(([k]) => k === 'toolasha_new_battle_index');
            expect(indexWrites).toHaveLength(1);
        } finally {
            delete globalThis.GM_getValue;
        }
    });

    test('a run of fights writes the battle key once a minute, newest fight last, not once per fight', () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-10-01T12:00:00Z'));
        const fights = Array.from({ length: 12 }, (_, i) => msg('new_battle', { battleId: i + 1, players: [] }));

        // First fight is bridged on the next tick, as before
        webSocketHook.processMessage(fights[0]);
        vi.advanceTimersByTime(0);
        expect(battleWrites()).toEqual([fights[0]]);

        // Eleven more, five seconds apart: nothing until the minute is up
        for (const fight of fights.slice(1)) {
            vi.advanceTimersByTime(5000);
            webSocketHook.processMessage(fight);
        }
        expect(battleWrites()).toHaveLength(1);

        vi.advanceTimersByTime(5000);
        expect(battleWrites()).toEqual([fights[0], fights[11]]);
        // The meta key travels with every payload write, never on its own
        expect(globalThis.GM_setValue.mock.calls.filter(([k]) => k === 'toolasha_new_battle_meta')).toHaveLength(2);
    });

    test('a failed battle write keeps the battle and retries it', () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-10-01T12:00:00Z'));
        const fight = msg('new_battle', { battleId: 1, players: [] });
        globalThis.GM_setValue.mockImplementationOnce(() => {
            throw new Error('storage unavailable');
        });

        webSocketHook.processMessage(fight);
        vi.advanceTimersByTime(0);
        expect(battleWrites()).toEqual([fight]);
        expect(webSocketHook.pendingBattleBridge?.message).toBe(fight);

        vi.advanceTimersByTime(60_000);
        expect(battleWrites()).toEqual([fight, fight]);
        expect(webSocketHook.pendingBattleBridge).toBeNull();
    });

    test('a battle stamp carries when the battle arrived, unchanged by a simulator-open rewrite', () => {
        vi.useFakeTimers();
        vi.setSystemTime(1_000_000);
        /** The newest stamp written to a key */
        const lastMeta = (key) => {
            const calls = globalThis.GM_setValue.mock.calls.filter(([k]) => k === key);
            expect(calls.length).toBeGreaterThan(0);
            return JSON.parse(calls.at(-1)[1]);
        };
        loginAs('char-1', 'One');
        const fight = msg('new_battle', { battleId: 4, players: [] });
        webSocketHook.processMessage(fight);
        vi.advanceTimersByTime(0);
        expect(lastMeta(`${battleSlot('char-1')}_meta`)).toMatchObject({ battleReceivedAt: 1_000_000 });

        // An hour later a simulator opens: the battle is written again, with a new write time only
        vi.setSystemTime(1_000_000 + 3_600_000);
        webSocketHook.saveCombatSimSnapshot({ character: { id: 'char-1' } }, { characterId: 'char-1' });
        expect(lastMeta('toolasha_new_battle_meta')).toMatchObject({
            characterId: 'char-1',
            writtenAt: 1_000_000 + 3_600_000,
            battleReceivedAt: 1_000_000,
        });
        expect(lastMeta(`${battleSlot('char-1')}_meta`)).toMatchObject({ battleReceivedAt: 1_000_000 });
        // Other bridged stamps gain no field
        expect(lastMeta('toolasha_init_character_data_meta')).not.toHaveProperty('battleReceivedAt');
    });

    test("opening a simulator rewrites this tab's newest battle after another tab replaced it", () => {
        vi.useFakeTimers();
        loginAs('char-1', 'One');
        const fight = msg('new_battle', { battleId: 7, players: [] });
        webSocketHook.processMessage(fight);
        vi.advanceTimersByTime(0);
        expect(battleWrites(battleSlot('char-1'))).toEqual([fight]);

        // Another game tab's write lands on the shared key; nothing is held here now
        globalThis.GM_setValue('toolasha_new_battle', 'other tab');
        webSocketHook.saveCombatSimSnapshot({ character: {} }, { characterId: 'char-1' });

        expect(battleWrites()).toEqual(['other tab', fight]);
    });

    test("opening a simulator for another character does not write the previous character's battle", () => {
        vi.useFakeTimers();
        loginAs('char-a', 'A');
        const fight = msg('new_battle', { battleId: 5, players: [] });
        webSocketHook.processMessage(fight);
        vi.advanceTimersByTime(0);

        // Switched to B, which has not fought yet; another tab holds B's battle in the shared key
        loginAs('char-b', 'B');
        globalThis.GM_setValue('toolasha_new_battle', 'b battle');
        webSocketHook.saveCombatSimSnapshot({ character: {} }, { characterId: 'char-b' });

        expect(battleWrites()).toEqual(['b battle']);
    });

    test('a failed forced rewrite of the latest battle is retried', () => {
        vi.useFakeTimers();
        loginAs('char-1', 'One');
        const fight = msg('new_battle', { battleId: 8, players: [] });
        webSocketHook.processMessage(fight);
        vi.advanceTimersByTime(0);
        globalThis.GM_setValue.mockImplementationOnce(() => {
            throw new Error('storage unavailable');
        });

        webSocketHook.saveCombatSimSnapshot({ character: {} }, { characterId: 'char-1' });
        vi.advanceTimersByTime(60_000);

        expect(battleWrites(battleSlot('char-1'))).toEqual([fight, fight, fight]);
    });

    test('cleanup cancels a pending battle write', () => {
        vi.useFakeTimers();
        loginAs('char-1', 'One');
        webSocketHook.processMessage(msg('new_battle', { battleId: 1, players: [] }));
        vi.advanceTimersByTime(0);
        webSocketHook.processMessage(msg('new_battle', { battleId: 2, players: [] }));
        webSocketHook.cleanup();
        vi.advanceTimersByTime(120_000);

        expect(battleWrites(battleSlot('char-1'))).toHaveLength(1);
    });

    test('a failed battle meta write retries the battle and its meta together', () => {
        vi.useFakeTimers();
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const fight = msg('new_battle', { battleId: 9, players: [] });
        globalThis.GM_setValue.mockImplementation((key) => {
            if (key === 'toolasha_new_battle_meta' && !globalThis.GM_setValue.metaFailed) {
                globalThis.GM_setValue.metaFailed = true;
                throw new Error('storage unavailable');
            }
        });

        webSocketHook.processMessage(fight);
        vi.advanceTimersByTime(0);
        expect(webSocketHook.pendingBattleBridge?.message).toBe(fight);

        vi.advanceTimersByTime(60_000);
        expect(battleWrites()).toEqual([fight, fight]);
        expect(globalThis.GM_setValue.mock.calls.filter(([k]) => k === 'toolasha_new_battle_meta')).toHaveLength(2);
        expect(webSocketHook.pendingBattleBridge).toBeNull();
    });

    test('opening a simulator writes the held battle at once', () => {
        vi.useFakeTimers();
        webSocketHook.processMessage(msg('new_battle', { battleId: 1, players: [] }));
        vi.advanceTimersByTime(0);
        const held = msg('new_battle', { battleId: 2, players: [] });
        webSocketHook.processMessage(held);
        expect(battleWrites()).toHaveLength(1);

        webSocketHook.saveCombatSimSnapshot({ character: { id: 'c' } }, { characterId: 'c' });
        expect(battleWrites()).toEqual([expect.any(String), held]);

        // Nothing left behind for the trailing timer to write again
        vi.advanceTimersByTime(BATTLE_INTERVAL_MS);
        expect(battleWrites()).toHaveLength(2);
    });

    test('a held battle keeps the stamp of the character that fought it across a switch', async () => {
        vi.useFakeTimers();
        webSocketHook.processMessage(msg('init_character_data', { character: { id: 'char-a', name: 'A' } }));
        webSocketHook.processMessage(msg('new_battle', { battleId: 1, players: [] }));
        vi.advanceTimersByTime(0);
        webSocketHook.processMessage(msg('new_battle', { battleId: 2, players: [] }));
        webSocketHook.processMessage(msg('init_character_data', { character: { id: 'char-b', name: 'B' } }));
        globalThis.GM_setValue.mockClear();

        vi.advanceTimersByTime(BATTLE_INTERVAL_MS);
        // Held battle lands in char-a's slot, not char-b's, and carries char-a's stamp
        expect(battleWrites(battleSlot('char-a'))).toHaveLength(1);
        expect(battleWrites(battleSlot('char-b'))).toHaveLength(0);
        expect(metaWrite(`${battleSlot('char-a')}_meta`)).toMatchObject({ characterId: 'char-a', characterName: 'A' });
    });

    function metaWrite(key) {
        const call = globalThis.GM_setValue.mock.calls.find(([k]) => k === key);
        expect(call).toBeDefined();
        return JSON.parse(call[1]);
    }

    test('stamps toolasha_init_character_data with the writing character and a fresh writtenAt, payload untouched', async () => {
        const before = Date.now();
        const characterMessage = msg('init_character_data', { character: { id: 'char-42', name: 'Milky' } });

        webSocketHook.processMessage(characterMessage);
        await new Promise((r) => setTimeout(r, 0));

        // Payload key keeps its original raw-message shape (external Shykai sim reads it directly).
        expect(globalThis.GM_setValue).toHaveBeenCalledWith('toolasha_init_character_data', characterMessage);

        const meta = metaWrite('toolasha_init_character_data_meta');
        expect(meta).toEqual({
            characterId: 'char-42',
            characterName: 'Milky',
            writtenAt: expect.any(Number),
        });
        expect(meta.writtenAt).toBeGreaterThanOrEqual(before);
    });

    test('a simulator snapshot replaces the login payload synchronously, stamped for its owner', () => {
        const snapshot = { type: 'init_character_data', character: { id: 'char-live' }, characterItems: [] };

        const written = webSocketHook.saveCombatSimSnapshot(snapshot, {
            characterId: 'char-live',
            characterName: 'Live',
        });

        expect(written).toBe(true);
        expect(globalThis.GM_setValue).toHaveBeenCalledWith('toolasha_init_character_data', JSON.stringify(snapshot));
        expect(metaWrite('toolasha_init_character_data_meta')).toMatchObject({
            characterId: 'char-live',
            characterName: 'Live',
        });
    });

    test('a simulator snapshot without an owner is not written', () => {
        expect(webSocketHook.saveCombatSimSnapshot({ character: {} }, null)).toBe(false);
        expect(globalThis.GM_setValue).not.toHaveBeenCalled();
    });

    test('init_client_data alone does not write the client data to GM storage', async () => {
        webSocketHook.processMessage(msg('init_client_data', { levelExperienceTable: [1, 2] }));
        await new Promise((r) => setTimeout(r, 0));

        expect(globalThis.GM_setValue.mock.calls.filter(([k]) => k.startsWith('toolasha_init_client_data'))).toEqual(
            []
        );
    });

    test('opening a simulator writes the client data once, and again only when it changed', async () => {
        const store = {};
        globalThis.GM_setValue = vi.fn((k, v) => {
            store[k] = v;
        });
        globalThis.GM_getValue = vi.fn((k, d) => (k in store ? store[k] : d));
        const owner = { characterId: 1 };
        const clientWrites = () => globalThis.GM_setValue.mock.calls.filter(([k]) => k === 'toolasha_init_client_data');
        try {
            const first = msg('init_client_data', { levelExperienceTable: [1, 2] });
            webSocketHook.processMessage(first);
            webSocketHook.saveCombatSimSnapshot({ character: {} }, owner);
            expect(clientWrites().map(([, v]) => v)).toEqual([first]);
            expect(metaWrite('toolasha_init_client_data_meta')).toBeTruthy();

            // Same data arrives again (next login), simulator opened again: no rewrite
            webSocketHook.processMessage(msg('init_client_data', { levelExperienceTable: [1, 2] }));
            webSocketHook.saveCombatSimSnapshot({ character: {} }, owner);
            expect(clientWrites()).toHaveLength(1);

            // Changed data (game patch): rewritten
            const changed = msg('init_client_data', { levelExperienceTable: [1, 3] });
            webSocketHook.processMessage(changed);
            webSocketHook.saveCombatSimSnapshot({ character: {} }, owner);
            expect(clientWrites().map(([, v]) => v)).toEqual([first, changed]);
        } finally {
            delete globalThis.GM_getValue;
            webSocketHook.pendingClientData = null;
        }
    });

    test('a fingerprint whose payload is missing does not skip the client data write', () => {
        const message = msg('init_client_data', { levelExperienceTable: [1, 2] });
        const store = {};
        globalThis.GM_setValue = vi.fn((k, v) => {
            store[k] = v;
        });
        globalThis.GM_getValue = vi.fn((k, d) => (k in store ? store[k] : d));
        try {
            webSocketHook.processMessage(message);
            webSocketHook.saveCombatSimSnapshot({ character: {} }, { characterId: 1 });
            // The small fingerprint survived (synced) but the multi-MB payload did not
            delete store.toolasha_init_client_data;
            globalThis.GM_setValue.mockClear();

            webSocketHook.saveCombatSimSnapshot({ character: {} }, { characterId: 1 });
            expect(store.toolasha_init_client_data).toBe(message);
        } finally {
            delete globalThis.GM_getValue;
            webSocketHook.pendingClientData = null;
        }
    });

    describe('client data from the game cache when no init_client_data message arrived', () => {
        let store;
        const clientWrites = () => globalThis.GM_setValue.mock.calls.filter(([k]) => k === 'toolasha_init_client_data');
        beforeEach(() => {
            store = {};
            globalThis.GM_setValue = vi.fn((k, v) => {
                store[k] = v;
            });
            globalThis.GM_getValue = vi.fn((k, d) => (k in store ? store[k] : d));
        });
        afterEach(() => {
            delete globalThis.GM_getValue;
            delete globalThis.localStorageUtil;
        });

        test('writes the cached copy once on sim open, not on every open', () => {
            const cached = { type: 'init_client_data', versionTimestamp: 'v1', levelExperienceTable: [1, 2] };
            globalThis.localStorageUtil = { getInitClientData: vi.fn(() => cached) };

            webSocketHook.saveCombatSimSnapshot({ character: {} }, { characterId: 1 });
            expect(clientWrites().map(([, v]) => JSON.parse(v))).toEqual([cached]);
            expect(metaWrite('toolasha_init_client_data_meta')).toBeTruthy();

            webSocketHook.saveCombatSimSnapshot({ character: {} }, { characterId: 1 });
            expect(clientWrites()).toHaveLength(1);
        });

        test('rewrites when the cached version changed or the stored payload went missing', () => {
            const util = { getInitClientData: vi.fn(() => ({ versionTimestamp: 'v1', a: 1 })) };
            globalThis.localStorageUtil = util;
            webSocketHook.saveCombatSimSnapshot({ character: {} }, { characterId: 1 });

            util.getInitClientData.mockReturnValue({ versionTimestamp: 'v2', a: 2 });
            webSocketHook.saveCombatSimSnapshot({ character: {} }, { characterId: 1 });
            expect(clientWrites()).toHaveLength(2);

            delete store.toolasha_init_client_data;
            webSocketHook.saveCombatSimSnapshot({ character: {} }, { characterId: 1 });
            expect(clientWrites()).toHaveLength(3);
        });

        test('a copy without a version is fingerprinted by content', () => {
            globalThis.localStorageUtil = { getInitClientData: () => ({ levelExperienceTable: [1] }) };
            webSocketHook.saveCombatSimSnapshot({ character: {} }, { characterId: 1 });
            webSocketHook.saveCombatSimSnapshot({ character: {} }, { characterId: 1 });
            expect(clientWrites()).toHaveLength(1);
        });

        test('an empty or missing cache writes nothing; a received message wins over the cache', () => {
            globalThis.localStorageUtil = { getInitClientData: () => ({}) };
            webSocketHook.saveCombatSimSnapshot({ character: {} }, { characterId: 1 });
            expect(clientWrites()).toHaveLength(0);

            globalThis.localStorageUtil = { getInitClientData: () => ({ versionTimestamp: 'cache' }) };
            const received = msg('init_client_data', { levelExperienceTable: [9] });
            webSocketHook.processMessage(received);
            webSocketHook.saveCombatSimSnapshot({ character: {} }, { characterId: 1 });
            expect(clientWrites().map(([, v]) => v)).toEqual([received]);
            webSocketHook.pendingClientData = null;
        });
    });

    test('stamps toolasha_init_client_data and toolasha_new_battle with the last character seen on this tab', async () => {
        webSocketHook.processMessage(msg('init_character_data', { character: { id: 'char-7', name: 'Zog' } }));
        await new Promise((r) => setTimeout(r, 0));
        globalThis.GM_setValue.mockClear();

        webSocketHook.processMessage(msg('init_client_data', { levelExperienceTable: [] }));
        webSocketHook.saveCombatSimSnapshot({ character: {} }, { characterId: 'char-7' });
        expect(metaWrite('toolasha_init_client_data_meta')).toMatchObject({ characterId: 'char-7' });

        globalThis.GM_setValue.mockClear();
        webSocketHook.processMessage(msg('new_battle', { players: [] }));
        await new Promise((r) => setTimeout(r, 0));
        expect(metaWrite(`${battleSlot('char-7')}_meta`)).toMatchObject({ characterId: 'char-7' });
    });

    test('stamps toolasha_profile_list with the viewing (writer) character, not the profile being viewed', async () => {
        webSocketHook.processMessage(msg('init_character_data', { character: { id: 'char-viewer', name: 'Viewer' } }));
        await new Promise((r) => setTimeout(r, 0));
        globalThis.GM_setValue.mockClear();

        webSocketHook.processMessage(
            msg('profile_shared', { profile: { sharableCharacter: { id: 'char-other', name: 'Other' } } })
        );
        await new Promise((r) => setTimeout(r, 0));

        expect(metaWrite('toolasha_profile_list_meta')).toMatchObject({ characterId: 'char-viewer' });
    });

    test('a character switch updates the stamp used for subsequent writes', async () => {
        webSocketHook.processMessage(msg('init_character_data', { character: { id: 'char-a', name: 'A' } }));
        await new Promise((r) => setTimeout(r, 0));
        globalThis.GM_setValue.mockClear();

        webSocketHook.processMessage(msg('init_character_data', { character: { id: 'char-b', name: 'B' } }));
        await new Promise((r) => setTimeout(r, 0));

        expect(metaWrite('toolasha_init_character_data_meta')).toMatchObject({
            characterId: 'char-b',
            characterName: 'B',
        });
    });
});

describe('socket lifecycle events', () => {
    test('onSocketEvent registers a handler invoked by emitSocketEvent', () => {
        const handler = vi.fn();
        webSocketHook.onSocketEvent('open', handler);
        const fakeEvent = {};
        const fakeSocket = {};
        webSocketHook.emitSocketEvent('open', fakeEvent, fakeSocket);
        expect(handler).toHaveBeenCalledWith(fakeEvent, fakeSocket);
    });

    test('offSocketEvent removes the handler', () => {
        const handler = vi.fn();
        webSocketHook.onSocketEvent('close', handler);
        webSocketHook.offSocketEvent('close', handler);
        webSocketHook.emitSocketEvent('close', {}, {});
        expect(handler).not.toHaveBeenCalled();
    });

    test('a throwing socket event handler does not prevent emitSocketEvent from returning', () => {
        webSocketHook.onSocketEvent('error', () => {
            throw new Error('boom');
        });
        expect(() => webSocketHook.emitSocketEvent('error', {}, {})).not.toThrow();
    });
});

describe('isMessageEventProcessed / markMessageEventProcessed', () => {
    test('marks an event object as processed so it is recognized on a second check', () => {
        const event = {};
        expect(webSocketHook.isMessageEventProcessed(event)).toBe(false);
        webSocketHook.markMessageEventProcessed(event);
        expect(webSocketHook.isMessageEventProcessed(event)).toBe(true);
    });

    test('handles non-object input without throwing', () => {
        expect(webSocketHook.isMessageEventProcessed(null)).toBe(false);
        expect(() => webSocketHook.markMessageEventProcessed(null)).not.toThrow();
    });
});

describe('native WebSocket listener semantics (prototype wrapping removed)', () => {
    // The prototype patch used to wrap every addEventListener('message', ...) in a fresh
    // closure without patching removeEventListener, so callers could never remove a message
    // listener by its original reference, and re-registering one bypassed native duplicate
    // suppression. These pin the native semantics the removal restored (upstream 5824eca).
    function makeFakeWebSocket(url = 'wss://api.milkywayidle.com/ws') {
        const target = new EventTarget();
        return {
            url,
            addEventListener: target.addEventListener.bind(target),
            removeEventListener: target.removeEventListener.bind(target),
            dispatchEvent: target.dispatchEvent.bind(target),
        };
    }

    function makeMessageEvent(data) {
        return Object.assign(new Event('message'), { data });
    }

    test('the prototype-wrapping method itself is gone', () => {
        expect(webSocketHook.wrapWebSocketPrototype).toBeUndefined();
    });

    test('add then remove: listener does not fire after removal', () => {
        const socket = makeFakeWebSocket();
        const cb = vi.fn();
        socket.addEventListener('message', cb);
        socket.removeEventListener('message', cb);
        socket.dispatchEvent(makeMessageEvent('{}'));
        expect(cb).not.toHaveBeenCalled();
    });

    test('adding the same listener twice fires it only once', () => {
        const socket = makeFakeWebSocket();
        const cb = vi.fn();
        socket.addEventListener('message', cb);
        socket.addEventListener('message', cb);
        socket.dispatchEvent(makeMessageEvent('{}'));
        expect(cb).toHaveBeenCalledTimes(1);
    });

    test('non-MWI socket message does not reach processMessage', () => {
        const socket = makeFakeWebSocket('wss://unrelated.example.com/ws');
        const spy = vi.spyOn(webSocketHook, 'processMessage');
        socket.addEventListener('message', () => {});
        socket.dispatchEvent(makeMessageEvent('{"type":"test"}'));
        expect(spy).not.toHaveBeenCalled();
        spy.mockRestore();
    });

    test('one message dispatches once even with the page data-getter live', () => {
        // In the page, MessageEvent.prototype.data is hooked: reading .data on
        // an UNMARKED event makes the getter itself run processMessage and then
        // mark the event. The socket listener's old `typeof event.data` probe
        // did exactly that read before marking — so the getter dispatched, then
        // the listener dispatched again, and every skip-dedup type (this test's
        // battle_updated among them) reached each handler twice. This fake
        // getter reproduces the page's semantics; the handler must fire once.
        const socket = makeFakeWebSocket();
        webSocketHook.attachSocketListeners(socket);

        const raw = JSON.stringify({ type: 'battle_updated', pMap: { p: { cHP: 1 } } });
        const event = new Event('message');
        Object.defineProperty(event, 'data', {
            get() {
                if (!webSocketHook.isMessageEventProcessed(this)) {
                    webSocketHook.markMessageEventProcessed(this);
                    webSocketHook.processMessage(raw);
                }
                return raw;
            },
        });

        const calls = [];
        const handler = (payload) => calls.push(payload);
        webSocketHook.on('battle_updated', handler);
        try {
            socket.dispatchEvent(event);
        } finally {
            webSocketHook.off('battle_updated', handler);
            webSocketHook.attachedSockets.delete(socket);
        }

        expect(calls).toHaveLength(1);
    });
});

describe('handler dispatch snapshots (upstream 03204a5)', () => {
    test('a message handler that off()s itself does not make the next handler get skipped', () => {
        const calls = [];
        const first = () => {
            calls.push('first');
            webSocketHook.off('snap_type', first);
        };
        const second = () => calls.push('second');

        webSocketHook.on('snap_type', first);
        webSocketHook.on('snap_type', second);
        webSocketHook.processMessage(msg('snap_type'));

        expect(calls).toEqual(['first', 'second']);
    });

    test('a socket event handler that offSocketEvent()s itself does not skip the next one', () => {
        const calls = [];
        const first = () => {
            calls.push('first');
            webSocketHook.offSocketEvent('open', first);
        };
        const second = () => calls.push('second');

        webSocketHook.onSocketEvent('open', first);
        webSocketHook.onSocketEvent('open', second);
        webSocketHook.emitSocketEvent('open', {}, {});

        expect(calls).toEqual(['first', 'second']);
    });
});

describe('reading past a broken foreign MessageEvent hook', () => {
    beforeEach(() => {
        webSocketHook.nativeDataGet = undefined;
        webSocketHook.notedForeignHookFailure = false;
    });

    test('a seeded native getter recovers the data and says so once', () => {
        webSocketHook.nativeDataGet = function () {
            return this._raw;
        };
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const event = { _raw: msg('items_updated') };

        const first = webSocketHook.readDataBypassingForeignHooks(event, new Error('foreign hook threw'));
        const second = webSocketHook.readDataBypassingForeignHooks(event, new Error('again'));

        expect(first).toBe(event._raw);
        expect(second).toBe(event._raw);
        expect(warn).toHaveBeenCalledTimes(1);
        warn.mockRestore();
    });

    test('with no native getter obtainable it yields undefined rather than throwing', () => {
        webSocketHook.nativeDataGet = null; // already tried, nothing found

        expect(webSocketHook.readDataBypassingForeignHooks({}, new Error('x'))).toBeUndefined();
    });

    test('a native getter that itself fails on this event yields undefined', () => {
        webSocketHook.nativeDataGet = function () {
            throw new Error('not a MessageEvent');
        };
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        expect(webSocketHook.readDataBypassingForeignHooks({}, new Error('x'))).toBeUndefined();
        warn.mockRestore();
    });
});

/**
 * Whether the hook was in place before the handshake finished.
 *
 * This is the only evidence there is that the one-shot `init_character_data`
 * was missed rather than merely late: the payload arrives once, immediately
 * after the socket opens, and nothing replays it. DataManager's startup
 * recovery will only reload a page for which this says yes, so a false positive
 * here is a reload nobody asked for and a false negative is a script that stays
 * dead for the session.
 */
describe('attachedAfterSocketOpen', () => {
    /** A socket-shaped object with a readyState, the way attach sees one. */
    function socketAt(readyState) {
        return { url: 'wss://api.milkywayidle.com/ws', send() {}, readyState, addEventListener() {} };
    }

    beforeEach(() => {
        webSocketHook.attachedAfterSocketOpen = false;
    });

    test('starts false: nothing has been attached to yet', () => {
        expect(webSocketHook.attachedAfterSocketOpen).toBe(false);
    });

    test('attaching during the handshake leaves it false', () => {
        // The constructor-wrapper path: readyState CONNECTING, so every frame
        // this connection will ever deliver still passes through us
        webSocketHook.attachSocketListeners(socketAt(0));
        expect(webSocketHook.attachedAfterSocketOpen).toBe(false);
    });

    test('attaching to an already-open socket sets it', () => {
        // The MessageEvent.data path: the first frame we are asked to read is
        // already not the first frame the game received
        webSocketHook.attachSocketListeners(socketAt(1));
        expect(webSocketHook.attachedAfterSocketOpen).toBe(true);
    });

    test('a later clean attach does not clear a miss that already happened', () => {
        webSocketHook.attachSocketListeners(socketAt(1));
        webSocketHook.attachSocketListeners(socketAt(0));
        expect(webSocketHook.attachedAfterSocketOpen).toBe(true);
    });

    test('a socket that does not belong to the game never sets it', () => {
        webSocketHook.attachSocketListeners({
            url: 'wss://example.com/ws',
            send() {},
            readyState: 1,
            addEventListener() {},
        });
        expect(webSocketHook.attachedAfterSocketOpen).toBe(false);
    });

    test('a socket-shaped object with no readyState is not read as a miss', () => {
        // isGameSocket is duck-typed on purpose, so a foreign wrapper standing
        // in for a socket need not expose one. Guessing here would reload a
        // page that was never broken.
        webSocketHook.attachSocketListeners({ url: 'wss://api.milkywayidle.com/ws', send() {}, addEventListener() {} });
        expect(webSocketHook.attachedAfterSocketOpen).toBe(false);
    });
});

describe('closeActiveGameSocket', () => {
    /**
     * A socket-shaped object that records the close and, like a real one,
     * fires its close listener.
     */
    function liveSocket(readyState = 1) {
        const listeners = new Map();
        return {
            url: 'wss://api.milkywayidle.com/ws',
            send() {},
            readyState,
            closes: 0,
            closeArgs: null,
            addEventListener(type, handler) {
                listeners.set(type, handler);
            },
            close(...args) {
                this.closes += 1;
                this.closeArgs = args;
                this.readyState = 3;
                listeners.get('close')?.({ type: 'close' });
            },
        };
    }

    beforeEach(() => {
        webSocketHook.activeGameSocket = null;
        webSocketHook.attachedSockets = new WeakSet();
    });

    test('closes the game socket the hook is listening to', () => {
        const socket = liveSocket();
        webSocketHook.attachSocketListeners(socket);

        expect(webSocketHook.closeActiveGameSocket()).toBe(true);
        expect(socket.closes).toBe(1);
    });

    test('sends nothing: a plain close, no code and no reason', () => {
        const socket = liveSocket();
        const send = vi.spyOn(socket, 'send');
        webSocketHook.attachSocketListeners(socket);

        webSocketHook.closeActiveGameSocket();

        expect(socket.closeArgs).toEqual([]);
        expect(send).not.toHaveBeenCalled();
    });

    test('a closed socket stops being the active one, so nothing closes twice', () => {
        const socket = liveSocket();
        webSocketHook.attachSocketListeners(socket);

        expect(webSocketHook.closeActiveGameSocket()).toBe(true);
        expect(webSocketHook.activeGameSocket).toBeNull();
        expect(webSocketHook.closeActiveGameSocket()).toBe(false);
        expect(socket.closes).toBe(1);
    });

    test('no socket at all is a false, not a throw', () => {
        expect(webSocketHook.closeActiveGameSocket()).toBe(false);
    });

    test('a socket closed here is marked as closed by Toolasha, others are not', () => {
        const socket = liveSocket();
        const other = liveSocket();
        webSocketHook.attachSocketListeners(other);
        webSocketHook.attachSocketListeners(socket);

        let markedAtCloseEvent = null;
        webSocketHook.onSocketEvent('close', (_event, closed) => {
            markedAtCloseEvent = webSocketHook.wasClosedByToolasha(closed);
        });
        webSocketHook.closeActiveGameSocket();

        // Already marked when the close event is emitted, not only afterwards
        expect(markedAtCloseEvent).toBe(true);
        expect(webSocketHook.wasClosedByToolasha(socket)).toBe(true);
        expect(webSocketHook.wasClosedByToolasha(other)).toBe(false);
        expect(webSocketHook.wasClosedByToolasha(undefined)).toBe(false);
    });

    test('a close that throws does not leave the socket marked', () => {
        const socket = liveSocket();
        socket.close = () => {
            throw new Error('nope');
        };
        webSocketHook.attachSocketListeners(socket);
        vi.spyOn(console, 'error').mockImplementation(() => {});

        expect(webSocketHook.closeActiveGameSocket()).toBe(false);
        expect(webSocketHook.wasClosedByToolasha(socket)).toBe(false);
    });

    test('a socket still connecting is left alone', () => {
        const socket = liveSocket(0);
        webSocketHook.attachSocketListeners(socket);

        expect(webSocketHook.closeActiveGameSocket()).toBe(false);
        expect(socket.closes).toBe(0);
    });

    test('a socket already closing is left alone', () => {
        const socket = liveSocket(2);
        webSocketHook.attachSocketListeners(socket);

        expect(webSocketHook.closeActiveGameSocket()).toBe(false);
        expect(socket.closes).toBe(0);
    });

    test('a foreign wrapper with no readyState is taken at its word', () => {
        const socket = liveSocket();
        delete socket.readyState;
        webSocketHook.attachSocketListeners(socket);

        expect(webSocketHook.closeActiveGameSocket()).toBe(true);
        expect(socket.closes).toBe(1);
    });

    test('a socket that is not the game', () => {
        webSocketHook.attachSocketListeners({ ...liveSocket(), url: 'wss://example.com/ws' });
        expect(webSocketHook.closeActiveGameSocket()).toBe(false);
    });

    test('the newest game socket is the one that would be closed', () => {
        const first = liveSocket();
        const second = liveSocket();
        webSocketHook.attachSocketListeners(first);
        webSocketHook.attachSocketListeners(second);

        expect(webSocketHook.closeActiveGameSocket()).toBe(true);
        expect(second.closes).toBe(1);
        expect(first.closes).toBe(0);
    });

    test("a departing socket's close does not clear the arriving one", () => {
        // A character switch: the new socket attaches before the old one has
        // finished closing, and the stale close must not leave us with nothing
        const departing = liveSocket();
        const arriving = liveSocket();
        webSocketHook.attachSocketListeners(departing);
        webSocketHook.attachSocketListeners(arriving);

        departing.close();

        expect(webSocketHook.activeGameSocket).toBe(arriving);
    });

    test('a close that throws is reported, not propagated', () => {
        const socket = liveSocket();
        socket.close = () => {
            throw new Error('InvalidStateError');
        };
        const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
        webSocketHook.attachSocketListeners(socket);

        expect(webSocketHook.closeActiveGameSocket()).toBe(false);
        expect(errors).toHaveBeenCalled();
        errors.mockRestore();
    });
});

describe('battle bridge written only when a simulator can use it', () => {
    let store;
    let listeners;

    beforeEach(() => {
        vi.useFakeTimers();
        store = {};
        listeners = {};
        globalThis.GM_setValue = vi.fn((k, v) => {
            store[k] = v;
        });
        globalThis.GM_getValue = vi.fn((k, d) => (k in store ? store[k] : d));
        globalThis.GM_addValueChangeListener = vi.fn((key, listener) => {
            listeners[key] = listener;
        });
        Object.assign(webSocketHook, {
            battleRequestsWatched: false,
            pendingBattleBridge: null,
            latestBattleBridge: null,
            bridgeCharacterId: 'char-a',
            bridgeCharacterName: 'A',
        });
    });

    afterEach(() => {
        webSocketHook.cleanup();
        vi.useRealTimers();
        delete globalThis.GM_setValue;
        delete globalThis.GM_getValue;
        delete globalThis.GM_addValueChangeListener;
    });

    /** Ten minutes of fights; returns the last message */
    function fight() {
        let last;
        for (let i = 0; i < 20; i++) {
            last = msg('new_battle', { battleId: 100 + i, players: [] });
            webSocketHook.processMessage(last);
            vi.advanceTimersByTime(30 * 1000);
        }
        return last;
    }

    const slot = 'toolasha_new_battle:char-a';
    const ask = (characterId, remote = true) =>
        listeners.toolasha_new_battle_request('', null, JSON.stringify({ characterId }), remote);
    const tearDown = () => storage.onBeforeTeardown.mock.calls[0][0]('pagehide');

    test('fights write nothing; opening a simulator writes the newest one under its owner', () => {
        const last = fight();
        expect(globalThis.GM_setValue).not.toHaveBeenCalled();

        webSocketHook.saveCombatSimSnapshot({ character: { id: 'char-a' } }, { characterId: 'char-a' });

        expect(store[slot]).toBe(last);
        expect(store.toolasha_new_battle).toBe(last);
        expect(JSON.parse(store[`${slot}_meta`])).toMatchObject({ characterId: 'char-a' });
    });

    test.each([
        ['an import asking for this character', () => ask('char-a'), true],
        ['the page closing', () => tearDown(), true],
        [
            'a change of character',
            () => webSocketHook.processMessage(msg('init_character_data', { character: { id: 'char-b' } })),
            true,
        ],
        ['an import asking for another character', () => ask('char-b'), false],
        ["this tab's own change event", () => ask('char-a', false), false],
    ])('%s', (_name, act, written) => {
        const last = fight();
        act();
        expect(store[slot]).toBe(written ? last : undefined);
        expect(store.toolasha_new_battle).toBeUndefined();
    });

    test('a later battle of this character in the slot is never replaced', () => {
        fight();
        store[slot] = 'newer, from another tab';
        store[`${slot}_meta`] = JSON.stringify({ characterId: 'char-a', battleReceivedAt: Date.now() });
        tearDown();
        expect(globalThis.GM_setValue).not.toHaveBeenCalled();
        ask('char-a');
        expect(store[slot]).toBe('newer, from another tab');
    });

    test('a request for a slot already current renews the stamp and leaves the battle', () => {
        const last = fight();
        ask('char-a');
        const first = JSON.parse(store[`${slot}_meta`]);
        globalThis.GM_setValue.mockClear();
        vi.advanceTimersByTime(1000);
        ask('char-a');
        expect(globalThis.GM_setValue.mock.calls.map(([k]) => k)).toEqual([`${slot}_meta`]);
        expect(JSON.parse(store[`${slot}_meta`])).toEqual({ ...first, writtenAt: first.writtenAt + 1000 });
        expect(store[slot]).toBe(last);
    });

    test('a failed write leaves no timer rewriting the store', () => {
        fight();
        vi.spyOn(console, 'error').mockImplementation(() => {});
        globalThis.GM_setValue.mockImplementationOnce(() => {
            throw new Error('quota');
        });
        webSocketHook.saveCombatSimSnapshot({ character: {} }, { characterId: 'char-a' });
        expect(vi.getTimerCount()).toBe(0);
    });
});
