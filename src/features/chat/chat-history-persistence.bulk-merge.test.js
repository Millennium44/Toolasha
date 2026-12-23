/** @vitest-environment happy-dom */

/**
 * Merging many lines at once goes through an index instead of reading the whole list per line. The list has to come
 * out exactly as the one-at-a-time merge leaves it: this is saved chat, and a wrong match drops a line for good.
 */

import { describe, expect, test, vi } from 'vitest';

vi.mock('../../core/data-manager.js', () => ({
    default: { getCurrentCharacterId: () => '101', getBlockedCharacterMap: () => ({}) },
}));
vi.mock('../../core/storage.js', () => ({ default: {} }));
vi.mock('../../utils/marketplace-tabs.js', () => ({ navigateToMarketplace: vi.fn() }));

import { extractStoredMessageId, mergeMessage, mergeMessages } from './chat-history-persistence.js';
import { isWireLine, wireEntryFrom, wireLineFrom } from './chat-wire-line.js';

const CHAN = '/chat_channel_types/trade';
const BASE = new Date(2026, 10, 28, 13, 0, 0).getTime();

/** Small repeatable generator, so a failing round can be rerun */
function random(seed) {
    let state = seed;
    return () => {
        state = (state * 1103515245 + 12345) % 2147483648;
        return state / 2147483648;
    };
}

function wire({ id, seconds, text, sender, system = false, icon }) {
    const message = {
        id,
        chan: CHAN,
        t: new Date(BASE + seconds * 1000).toISOString(),
        cId: 5,
        sName: sender,
        m: text,
    };
    if (system) Object.assign(message, { isSystemMessage: true, sName: '' });
    if (icon) message.icon = icon;
    return wireLineFrom(wireEntryFrom(message, CHAN));
}

/** A rendered line as the game draws it; `dated: false` is the stamp with no date, `badge` a rank badge. */
function markup({ id, seconds, text, sender, system = false, dated = true, badge = false, link = false }) {
    const at = new Date(BASE + seconds * 1000);
    const pad = (n) => String(n).padStart(2, '0');
    const time = `${at.getHours()}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`;
    const stamp = dated ? `[${at.getMonth() + 1}/${at.getDate()} ${time}] ` : `[${time}] `;
    const name = system
        ? ''
        : '<span class="ChatMessage_name__1UZ8t"><div class="CharacterName_characterName__2FqyZ">' +
          `<div class="CharacterName_name__1amXp"><span>${sender}</span></div></div></span>`;
    return (
        `<div${id ? ` data-mwi-msg-id="${id}"` : ''} class="ChatMessage_chatMessage__xyz${badge ? ' ranked' : ''}">` +
        `<span class="ChatMessage_timestamp__q1">${stamp}</span>${name}<span>${system ? '' : ': '}${text}</span>` +
        `${link ? '<span class="ChatMessage_linkContainer__1">Cheese</span>' : ''}</div>`
    );
}

/** Lines drawn from a small pool, so ids, texts, senders and times collide in every way the merge tells apart. */
function lines(next, count) {
    const pick = (list) => list[Math.floor(next() * list.length)];
    return Array.from({ length: count }, () => {
        const n = Math.floor(next() * 14);
        const line = {
            id: String(100 + (next() < 0.9 ? n : Math.floor(next() * 14))),
            seconds: n + (next() < 0.2 ? pick([1, 2, 3]) : 0),
            text: pick(['hello', 'hello', `line ${n}`, 'wts cheese']),
            sender: pick(['Seller', 'Seller', 'Buyer']),
            system: next() < 0.1,
        };
        if (next() < 0.5) return wire({ ...line, icon: next() < 0.3 ? '/chat_icons/x' : undefined });
        return markup({
            ...line,
            id: next() < 0.45 ? line.id : null,
            dated: next() < 0.8,
            badge: next() < 0.3,
            link: next() < 0.15,
        });
    });
}

describe('merging many lines at once', () => {
    test('leaves the list the one-at-a-time merge leaves, over every kind of match', () => {
        const next = random(20261222);
        const seen = { same: 0, updated: 0, appended: 0, dropped: 0 };
        for (let round = 0; round < 1500; round += 1) {
            // A list as an older build may have left it: copies in it, not only what a merge would keep
            const held = lines(next, Math.floor(next() * 12));
            const incoming = lines(next, 2 + Math.floor(next() * 25));
            const expected = [...held];
            for (const line of incoming) {
                const before = expected.length;
                const outcome = mergeMessage(expected, line);
                seen[outcome] += 1;
                if (outcome === 'updated' && expected.length < before) seen.dropped += 1;
            }
            const list = [...held];
            expect(mergeMessages(list, incoming)).toBe(list);
            expect(list, `round ${round}`).toEqual(expected);
        }
        // Every way a merge can end was met, or the comparison above says little
        for (const [outcome, count] of Object.entries(seen)) expect(count, outcome).toBeGreaterThan(50);
    });

    test('a rendered line and its data line fold into one, whichever comes first', () => {
        const line = { seconds: 5, text: 'hello', sender: 'Seller' };
        for (const pair of [
            [wire({ ...line, id: '7' }), markup(line)],
            [markup(line), wire({ ...line, id: '7' })],
        ]) {
            const list = mergeMessages([], pair);
            expect(list).toHaveLength(1);
            expect(isWireLine(list[0])).toBe(false);
            expect(extractStoredMessageId(list[0])).toBe('7');
        }
    });

    test('folding a full tab reads each line a few times, not once per line before it', () => {
        const next = random(7);
        const tab = Array.from({ length: 400 }, (_, i) =>
            next() < 0.5
                ? wire({ id: String(i), seconds: i * 3, text: `line ${i}`, sender: 'Seller' })
                : markup({ seconds: i * 3, text: `line ${i}`, sender: 'Seller' })
        );
        const list = [];
        let reads = 0;
        const watched = new Proxy(list, {
            get(target, key, receiver) {
                if (typeof key === 'string' && /^\d+$/.test(key)) reads += 1;
                return Reflect.get(target, key, receiver);
            },
        });
        mergeMessages(watched, tab);
        expect(list).toHaveLength(400);
        expect(reads).toBeLessThan(400 * 6);
    });
});
