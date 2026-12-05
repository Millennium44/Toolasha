/**
 * Chat lines as the websocket sends them, for the lines no pane ever rendered.
 *
 * The game mounts the open chat tab's pane only, so a line that arrives on any
 * other tab is never in the DOM for `chat-history-extender.js` to record. The
 * socket carries every one of them, though: `chat_message_received` for each
 * new line and `init_character_data`'s per-channel backlogs on every login. This
 * module turns one of those messages into a *data line* — a compact record of
 * the message, kept in the same per-tab lists as the rendered markup — and
 * draws a data line back as a plain chat line Toolasha builds itself.
 *
 * ## The in-memory form
 *
 * A data line is a string, so every list operation `chat-history-persistence.js`
 * does (caps, merges, tombstones, the guild quarantine) applies to it unchanged:
 * {@link WIRE_LINE_PREFIX} followed by the entry as JSON, in a fixed key order so
 * one message is always one string. On disk it is not kept in `tabs` at all but
 * in a sibling `wire` map of plain objects; see that module's "Lines no pane
 * rendered" section for why.
 *
 * ## Drawing one
 *
 * Built with `createElement` and `textContent` only: the sender and the text
 * are what another player typed. The classes are the game's own prefixes
 * without their hashes, so everything that finds a chat line by class
 * (`ChatMessage_chatMessage`, `ChatMessage_name`, `CharacterName_name`,
 * `ChatMessage_timestamp`) finds this one, and the sender is re-wired by the
 * same restored-sender code a stored line goes through. The game's styling is
 * hashed and does not apply to the line itself, which is drawn plainly; its
 * links are the game's own chips (`chat-link-chips.js`), with the hashed classes
 * read off the page, or text when the page does not show them.
 */

import dataManager from '../../core/data-manager.js';
import { formatKMB } from '../../utils/formatters.js';
import { isDayFirstLocale } from '../../utils/locale-date-order.js';
import { buildLinkChip, gameClass } from './chat-link-chips.js';

/** What a data line opens with; no rendered line's markup can (it starts with `<`). */
export const WIRE_LINE_PREFIX = '\u0001mwi-wire:';

/** Every channel hrid the game sends. */
const CHANNEL_PREFIX = '/chat_channel_types/';

/**
 * Whispers. Every conversation shares this one channel and one Whisper tab
 * (read live 2026-11-30). A whisper's message names both ends (measured on the
 * test server the same day: sender `cId`/`sName`, recipient `rId`/`rName`, and
 * both characters' sockets receive the same message), so a whisper entry keeps
 * the recipient too, and a character records only a whisper it is an end of
 * ({@link whisperPartner}). One without a recipient is refused.
 */
export const WHISPER_CHANNEL = '/chat_channel_types/whisper';

/**
 * How the game draws a sender, as its message names it (read live on the test
 * server 2026-11-30): `specIcon` and `icon` are chat icon hrids
 * (`/chat_icons/holy_supporter`), drawn in that order before the name from
 * the chat icon sprite, and `color` a name color hrid (`/name_colors/coral`),
 * drawn as the name's `CharacterName_coral` class. No rank field was seen in a
 * message; the rank badge on a name is Toolasha's own (`leaderboard-rank-badges.js`),
 * which decorates every `CharacterName_name` element, a restored one included.
 */
const LOOK_FIELDS = [
    ['specIcon', /^\/chat_icons\/[a-z0-9_]+$/],
    ['icon', /^\/chat_icons\/[a-z0-9_]+$/],
    ['color', /^\/name_colors\/[a-z0-9_]+$/],
];

/** A player name as the game allows it. */
const PLAYER_NAME_RE = /^[A-Za-z0-9_]+$/;

/**
 * The other end of a whisper, for the character recording it: the recipient
 * when that character sent it, the sender when it received it, and null when
 * the whisper is neither's (another character's socket) or not a whisper.
 * @param {ReturnType<typeof wireEntryFrom>} entry
 * @param {string|number|null|undefined} characterId - The character recording it
 * @returns {{id: number, name: string}|null}
 */
export function whisperPartner(entry, characterId) {
    if (!entry || entry.chan !== WHISPER_CHANNEL || characterId == null || characterId === '') return null;
    const me = String(characterId);
    if (String(entry.cId) === me && String(entry.rId) !== me) return { id: entry.rId, name: entry.rName };
    if (String(entry.rId) === me && String(entry.cId) !== me) return { id: entry.cId, name: entry.sName };
    return null;
}

/**
 * Channels whose tab is never keyed `tab2:ch:<chan>`, because the mention
 * tracker that tags a tab with its channel has no name for them
 * (`mention-tracker.js` `getChannelFromTabName`): a line kept for one could
 * never be restored, and would only take room in the shared public record.
 */
const UNKEYED_CHANNELS = new Set(['/chat_channel_types/help']);

/** Longest data line kept, in characters; a stored line has the same bound. */
const MAX_WIRE_LINE_CHARS = 8 * 1024;

export const SKILL_HRID_TO_NAME = {
    '/skills/total_level': 'Total Level',
    '/skills/milking': 'Milking',
    '/skills/foraging': 'Foraging',
    '/skills/woodcutting': 'Woodcutting',
    '/skills/cheesesmithing': 'Cheesesmithing',
    '/skills/crafting': 'Crafting',
    '/skills/tailoring': 'Tailoring',
    '/skills/cooking': 'Cooking',
    '/skills/brewing': 'Brewing',
    '/skills/alchemy': 'Alchemy',
    '/skills/enhancing': 'Enhancing',
    '/skills/stamina': 'Stamina',
    '/skills/intelligence': 'Intelligence',
    '/skills/attack': 'Attack',
    '/skills/melee': 'Melee',
    '/skills/defense': 'Defense',
    '/skills/ranged': 'Ranged',
    '/skills/magic': 'Magic',
};

/**
 * Resolve a system message with systemMetadata into a human-readable string.
 * @param {string} messageKey - e.g. "systemChatMessage.characterLeveledUp"
 * @param {Object} meta - Parsed systemMetadata
 * @returns {string|null} Rendered string, or null if unrecognized
 */
export function resolveSystemMessage(messageKey, meta) {
    if (messageKey === 'systemChatMessage.characterLeveledUp') {
        const skillName = SKILL_HRID_TO_NAME[meta.skillHrid] || meta.skillHrid.split('/').pop().replace(/_/g, ' ');
        return `🎉 ${meta.name} reached ${skillName} ${meta.level}!`;
    }
    return null;
}

/**
 * Resolve a single linksMetadata link entry to a display string.
 * @param {Object} link
 * @returns {string}
 */
export function resolveLink(link) {
    if (link.linkType === '/chat_link_types/market_listing') {
        const itemDetails = dataManager.getItemDetails(link.itemHrid);
        const itemName = itemDetails?.name || link.itemHrid.split('/').pop().replace(/_/g, ' ');
        const enhancement = link.itemEnhancementLevel > 0 ? ` +${link.itemEnhancementLevel}` : '';
        const count = link.itemCount > 1 ? ` ×${link.itemCount}` : '';
        const price = formatKMB(link.price);
        const side = link.isSell ? 'Sell' : 'Buy';
        return `[${itemName}${enhancement}${count} @ ${price} ${side}]`;
    }
    if (link.linkType === '/chat_link_types/item') {
        const itemDetails = dataManager.getItemDetails(link.itemHrid);
        const itemName = itemDetails?.name || link.itemHrid.split('/').pop().replace(/_/g, ' ');
        const enhancement = link.itemEnhancementLevel > 0 ? ` +${link.itemEnhancementLevel}` : '';
        const count = link.itemCount > 1 ? ` ×${link.itemCount}` : '';
        return `[${itemName}${enhancement}${count}]`;
    }
    if (link.linkType === '/chat_link_types/ability') {
        const abilityDetails = dataManager.getInitClientData()?.abilityDetailMap?.[link.abilityHrid];
        const abilityName = abilityDetails?.name || link.abilityHrid.split('/').pop().replace(/_/g, ' ');
        return `[${abilityName} Lv.${link.abilityLevel}]`;
    }
    if (link.linkType === '/chat_link_types/skill') {
        const skillName = SKILL_HRID_TO_NAME[link.skillHrid] || link.skillHrid.split('/').pop().replace(/_/g, ' ');
        return `[${skillName} Lv.${link.skillLevel}]`;
    }
    if (link.linkType === '/chat_link_types/party') {
        const actionDetails = dataManager.getActionDetails(link.partyActionHrid);
        const zoneName = actionDetails?.name || link.partyActionHrid.split('/').pop().replace(/_/g, ' ');
        const tier = ` T${link.partyDifficultyTier ?? 0}`;
        return `[Party: ${zoneName}${tier}]`;
    }
    if (link.linkType === '/chat_link_types/collection') {
        const itemDetails = dataManager.getItemDetails(link.itemHrid);
        const itemName = itemDetails?.name || link.itemHrid.split('/').pop().replace(/_/g, ' ');
        return `[Collection: ${itemName} ×${formatKMB(link.itemCount)}]`;
    }
    if (link.linkType === '/chat_link_types/bestiary') {
        const monsterDetails = dataManager.getInitClientData()?.combatMonsterDetailMap?.[link.monsterHrid];
        const monsterName = monsterDetails?.name || link.monsterHrid.split('/').pop().replace(/_/g, ' ');
        return `[Bestiary: ${monsterName} ×${link.monsterCount}]`;
    }
    // Fallback: humanize the HRID
    return `[${link.linkType.split('/').pop().replace(/_/g, ' ')}]`;
}

/**
 * The time a message's `t` names, in epoch milliseconds.
 *
 * The server sends nanoseconds (`2026-11-28T13:37:39.253853078Z`); the fraction
 * is cut to milliseconds first, since ISO parsing of a longer one is not
 * something every browser's `Date.parse` promises.
 * @param {string} t
 * @returns {number} NaN when it does not read
 */
export function parseWireTime(t) {
    if (typeof t !== 'string') return NaN;
    return Date.parse(t.replace(/(\.\d{3})\d+/, '$1'));
}

/**
 * A system message in words, or null when this build cannot say it.
 * @param {*} key - `m`, e.g. "systemChatMessage.characterLeveledUp"
 * @param {*} metaJSON - `systemMetadata`, a JSON string
 * @returns {string|null}
 */
function systemText(key, metaJSON) {
    if (typeof key !== 'string' || typeof metaJSON !== 'string') return null;
    try {
        const meta = JSON.parse(metaJSON);
        return meta && typeof meta === 'object' ? resolveSystemMessage(key, meta) : null;
    } catch {
        return null;
    }
}

/**
 * One socket message as a data-line entry, or null when it is not one to keep.
 *
 * Refused: anything without an id, a channel or a readable time; a whisper
 * that does not name both ends (see {@link WHISPER_CHANNEL}); a channel no tab is keyed by ({@link UNKEYED_CHANNELS});
 * a message that arrived deleted; a system message this build cannot put in
 * words; and, with
 * `expectedChan`, one whose own `chan` names another channel than the backlog it
 * came in — a backlog filed under the wrong channel must not put its lines in
 * that channel's record.
 *
 * @param {*} message - A `chat_message_received` message, or one backlog entry
 * @param {string} [expectedChan] - The channel the backlog it came in is for
 * @returns {{id: string, chan: string, t: string, cId: number, sName: string, m: string, sys: boolean,
 *   links: string, meta: string, rId?: number, rName?: string}|null} A whisper's carries `rId` and `rName`
 */
export function wireEntryFrom(message, expectedChan) {
    if (!message || typeof message !== 'object') return null;
    const { id, chan, t } = message;
    if (id == null || id === '' || !/^[0-9A-Za-z_-]+$/.test(String(id))) return null;
    if (typeof chan !== 'string' || !chan.startsWith(CHANNEL_PREFIX)) return null;
    if (UNKEYED_CHANNELS.has(chan)) return null;
    if (expectedChan && chan !== expectedChan) return null;
    if (typeof t !== 'string' || !Number.isFinite(parseWireTime(t))) return null;
    if (message.isDeleted) return null;
    // A system line is kept only when it can be drawn in words; its raw key (`systemChatMessage.…`) is not
    // for players.
    if (message.isSystemMessage && systemText(message.m, message.systemMetadata) === null) return null;
    const cId = Number(message.cId);
    const entry = {
        id: String(id),
        chan,
        t,
        cId: Number.isFinite(cId) ? cId : 0,
        sName: typeof message.sName === 'string' ? message.sName : '',
        m: typeof message.m === 'string' ? message.m : '',
        sys: Boolean(message.isSystemMessage),
        links: typeof message.linksMetadata === 'string' ? message.linksMetadata : '',
        meta: typeof message.systemMetadata === 'string' ? message.systemMetadata : '',
    };
    // How the sender is drawn, kept only as the game's own hrids, and only when present.
    for (const [field, pattern] of LOOK_FIELDS) {
        if (typeof message[field] === 'string' && pattern.test(message[field])) entry[field] = message[field];
    }
    if (chan !== WHISPER_CHANNEL) return entry;
    // Both ends are needed to know whose conversation it is; a system line is never a whisper.
    const rId = Number(message.rId);
    const rName = message.rName;
    if (entry.sys || !entry.cId || !Number.isFinite(rId) || !rId || rId === entry.cId) return null;
    if (!PLAYER_NAME_RE.test(entry.sName) || typeof rName !== 'string' || !PLAYER_NAME_RE.test(rName)) return null;
    return { ...entry, rId, rName };
}

/**
 * The in-memory string of one entry, in a fixed key order.
 * @param {ReturnType<typeof wireEntryFrom>} entry
 * @returns {string|null} Null when the entry is too long to keep
 */
export function wireLineFrom(entry) {
    if (!entry) return null;
    const { id, chan, t, cId, sName, m, sys, links, meta } = entry;
    // Every other channel's line keeps exactly the string it had before whispers were kept.
    const fields = { id, chan, t, cId, sName, m, sys, links, meta };
    if (chan === WHISPER_CHANNEL) Object.assign(fields, { rId: entry.rId, rName: entry.rName });
    // Last, and only when present: a line without them is the string it always was.
    for (const [field] of LOOK_FIELDS) if (entry[field]) fields[field] = entry[field];
    const line = WIRE_LINE_PREFIX + JSON.stringify(fields);
    return line.length > MAX_WIRE_LINE_CHARS ? null : line;
}

/**
 * One message's data line, with the sender's look (chat icons, name color) the other copy of it carries and this
 * one lacks. Two receipts of a message fold into one line, and the copy kept may be one recorded without them (a
 * 3.95 build, a backlog that left them out); the line it folds with may have them. Nothing this copy carries is
 * changed, so folding the result with either copy again gives the result back.
 * @param {string} kept - The data line a merge keeps
 * @param {string} other - The other copy
 * @returns {string} `kept`, or a fresh line with the missing look fields filled in
 */
export function withWireLookFrom(kept, other) {
    if (kept === other) return kept;
    const entry = wireEntryOf(kept);
    const from = wireEntryOf(other);
    if (!entry || !from || entry.id !== from.id) return kept;
    let filled = null;
    for (const [field] of LOOK_FIELDS) {
        if (entry[field] || !from[field]) continue;
        filled = filled || { ...entry };
        filled[field] = from[field];
    }
    return filled ? (wireLineFrom(filled) ?? kept) : kept;
}

/**
 * Whether a stored string is a data line rather than rendered markup.
 * @param {*} line
 * @returns {boolean}
 */
export function isWireLine(line) {
    return typeof line === 'string' && line.startsWith(WIRE_LINE_PREFIX);
}

/** Bound on {@link wireEntryOf}'s memo. */
const ENTRY_MEMO_MAX = 4000;
/** @type {Map<string, object|null>} */
const entryMemo = new Map();
/** @type {WeakMap<object, number|null>} Entry → its parsed time; keyed by entry, so it goes with {@link entryMemo} */
const timeMemo = new WeakMap();

/**
 * Forget what {@link wireEntryOf} and {@link wireLineTime} memoized. The memos are pure functions of the line, so
 * a stale answer is not possible; this is for a feature reset to leave no module-level state behind.
 */
export function clearWireLineMemo() {
    entryMemo.clear();
}

/**
 * The entry a data line holds, validated as {@link wireEntryFrom} validates one.
 * @param {string} line
 * @returns {ReturnType<typeof wireEntryFrom>} Null for markup or a line that does not parse
 */
export function wireEntryOf(line) {
    if (!isWireLine(line)) return null;
    const cached = entryMemo.get(line);
    if (cached !== undefined) return cached;
    let entry = null;
    try {
        const parsed = JSON.parse(line.slice(WIRE_LINE_PREFIX.length));
        entry = wireEntryFrom(
            parsed && {
                id: parsed.id,
                chan: parsed.chan,
                t: parsed.t,
                cId: parsed.cId,
                sName: parsed.sName,
                m: parsed.m,
                isSystemMessage: parsed.sys,
                linksMetadata: parsed.links,
                systemMetadata: parsed.meta,
                rId: parsed.rId,
                rName: parsed.rName,
                specIcon: parsed.specIcon,
                icon: parsed.icon,
                color: parsed.color,
            }
        );
    } catch {
        entry = null;
    }
    if (entryMemo.size >= ENTRY_MEMO_MAX) entryMemo.clear();
    entryMemo.set(line, entry);
    return entry;
}

/**
 * The data line a stored entry object (the on-disk form) stands for.
 * @param {*} stored - One element of a record's `wire` list
 * @returns {string|null}
 */
export function wireLineFromStored(stored) {
    if (!stored || typeof stored !== 'object') return null;
    return wireLineFrom(
        wireEntryFrom({
            id: stored.id,
            chan: stored.chan,
            t: stored.t,
            cId: stored.cId,
            sName: stored.sName,
            m: stored.m,
            isSystemMessage: stored.sys,
            linksMetadata: stored.links,
            systemMetadata: stored.meta,
            rId: stored.rId,
            rName: stored.rName,
            specIcon: stored.specIcon,
            icon: stored.icon,
            color: stored.color,
        })
    );
}

/**
 * When a data line was sent.
 * @param {string} line
 * @returns {number|null} Epoch milliseconds
 */
export function wireLineTime(line) {
    const entry = wireEntryOf(line);
    if (!entry) return null;
    // Every re-sort of a tab reads every line's time; parse each entry's `t` once.
    const known = timeMemo.get(entry);
    if (known !== undefined) return known;
    const time = parseWireTime(entry.t);
    const result = Number.isFinite(time) ? time : null;
    timeMemo.set(entry, result);
    return result;
}

/**
 * Parse a JSON string field the game sends, or null.
 * @param {string} json
 * @returns {*}
 */
function parseJSONField(json) {
    if (!json) return null;
    try {
        return JSON.parse(json);
    } catch {
        return null;
    }
}

/**
 * The text and links a data line would compare by: the sender, the message
 * prose with every `{{n}}` link placeholder taken out and its whitespace
 * collapsed — what `extractSenderAndBody` reads off a rendered line — and how
 * many links it names.
 * @param {string} line
 * @returns {{sender: string, body: string, linkCount: number, system: boolean, time: number}|null}
 */
export function wireLineFacts(line) {
    const entry = wireEntryOf(line);
    if (!entry) return null;
    const links = parseJSONField(entry.links);
    return {
        sentTo: sentWhisperRecipient(entry),
        sender: entry.sName,
        body: entry.m
            .replace(/\{\{\d+\}\}/g, '')
            .replace(/\s+/g, ' ')
            .trim(),
        linkCount: Array.isArray(links) ? links.length : 0,
        system: entry.sys || !entry.sName,
        time: parseWireTime(entry.t),
    };
}

/**
 * The recipient of a whisper this character sent, or null for any other message. The game draws such a line
 * with the recipient where the sender would be, so a rendered copy is paired with its data line by this name.
 * @param {{chan?: string, cId?: *, rId?: *, rName?: *}|null|undefined} message - A data line entry or a
 *   `chat_message_received` message
 * @returns {string|null}
 */
export function sentWhisperRecipient(message) {
    if (!message || message.chan !== WHISPER_CHANNEL || typeof message.rName !== 'string' || !message.rName) {
        return null;
    }
    const me = currentCharacterId();
    if (me == null || me === '') return null;
    return String(message.cId) === String(me) && String(message.rId) !== String(me) ? message.rName : null;
}

/**
 * Whether a rendered sender element is the game's "to <recipient>" of a whisper this character sent. Read from
 * the `sentWhisper` class the game puts on it, never from the word "to", which is the English client's.
 * @param {Element|null|undefined} senderEl
 * @returns {boolean}
 */
export function isSentWhisperName(senderEl) {
    try {
        return Boolean(senderEl?.matches?.('[class*="ChatMessage_sentWhisper"]'));
    } catch {
        return false;
    }
}

/**
 * The whole names in a drawn sender. Character names are ASCII letters, digits and underscores, so anything
 * else (a space, the client's own word in any script) separates them: "to Anna" holds "Anna", never "Ann".
 * @param {string} text
 * @returns {Array<string>}
 */
function drawnNames(text) {
    return String(text ?? '')
        .split(/[^A-Za-z0-9_]+/)
        .filter(Boolean);
}

/**
 * Whether a rendered sender of a drawn line is the one a data line's sender (or sent-whisper recipient) names.
 * A sent whisper's drawn sender holds the recipient's name among the game's own word; a data line for one is
 * paired with it only by that recipient, and a plain sender never pairs with it.
 * @param {{sentTo?: string|null, sName?: string, sender?: string}} wire - `sentTo` is the recipient of a sent whisper
 * @param {{sentWhisper?: boolean, sender: string}} drawn
 * @returns {boolean}
 */
export function sameDrawnSender(wire, drawn) {
    if (wire.sentTo) return Boolean(drawn.sentWhisper) && drawnNames(drawn.sender).includes(wire.sentTo);
    if (drawn.sentWhisper) return false;
    return (wire.sName ?? wire.sender) === drawn.sender;
}

/**
 * The stamp a line sent at `time` is drawn with: `[M/D HH:MM:SS] `, day first
 * where the browser's locale puts it first — the slash layout the game draws,
 * which the stamp parser and the 24-hour stamp feature both read.
 * @param {number} time - Epoch milliseconds
 * @returns {string}
 */
export function wireStampText(time) {
    const date = new Date(time);
    const pad = (n) => String(n).padStart(2, '0');
    const month = date.getMonth() + 1;
    const day = date.getDate();
    const datePart = isDayFirstLocale() ? `${day}/${month}` : `${month}/${day}`;
    return `[${datePart} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}] `;
}

/**
 * A link's text, never throwing: game data may not be loaded.
 * @param {*} link
 * @returns {string}
 */
function linkText(link) {
    try {
        return resolveLink(link);
    } catch {
        return '[link]';
    }
}

/**
 * The item a link points at, when the marketplace can open it.
 * @param {*} link
 * @returns {{hrid: string, level: number}|null}
 */
function linkItem(link) {
    if (!link || typeof link.itemHrid !== 'string') return null;
    if (link.linkType !== '/chat_link_types/item' && link.linkType !== '/chat_link_types/market_listing') return null;
    try {
        // The same validation the restored-link re-wiring does: an unknown hrid crashes the game's renderer
        if (!dataManager.getItemDetails?.(link.itemHrid)) return null;
    } catch {
        return null;
    }
    const level = Number(link.itemEnhancementLevel);
    return { hrid: link.itemHrid, level: Number.isFinite(level) && level > 0 ? Math.floor(level) : 0 };
}

/**
 * Append a message's prose to `parent`, each `{{n}}` replaced by its link.
 * Links the prose never names are appended after it, as the game does not
 * drop them either.
 *
 * `parent` is the message element itself, as in the game's own line: each link
 * container is a direct child of the message, laid out inline-block, with the
 * text around it in spans, so stamp, name, chips and text flow and wrap as one
 * line. The game's rule for the container may name the message's hashed class,
 * which this line does not carry, so the display is set here as well.
 * @param {Element} parent
 * @param {string} text
 * @param {Array<*>} links
 */
function appendProse(parent, text, links) {
    const used = new Set();
    const parts = String(text || '').split(/(\{\{\d+\}\})/);
    const appendLink = (link) => {
        // The game's own chip when the page shows what it needs; otherwise the link as text.
        const chip = buildLinkChip(link);
        if (chip) {
            const box = document.createElement('div');
            box.className = `${gameClass('ChatMessage_linkContainer') || 'ChatMessage_linkContainer'} mwi-wire-link`;
            box.style.display = 'inline-block';
            box.appendChild(chip);
            parent.appendChild(box);
            return;
        }
        const wrap = document.createElement('span');
        wrap.className = 'ChatMessage_linkContainer mwi-wire-link';
        const label = document.createElement('span');
        label.textContent = linkText(link);
        const item = linkItem(link);
        if (item) {
            label.className = 'mwi-interactive';
            label.dataset.mwiRestoredItem = item.hrid;
            label.dataset.mwiRestoredEnh = String(item.level);
        }
        wrap.appendChild(label);
        parent.appendChild(wrap);
    };
    for (const part of parts) {
        if (!part) continue;
        const placeholder = part.match(/^\{\{(\d+)\}\}$/);
        if (placeholder) {
            const index = Number(placeholder[1]);
            const link = links[index];
            if (link && typeof link === 'object') {
                used.add(index);
                appendLink(link);
            }
            continue;
        }
        const span = document.createElement('span');
        span.textContent = part;
        parent.appendChild(span);
    }
    links.forEach((link, index) => {
        if (!used.has(index) && link && typeof link === 'object') appendLink(link);
    });
}

/**
 * The character this page plays, or null.
 * @returns {string|number|null}
 */
function currentCharacterId() {
    try {
        return dataManager.getCurrentCharacterId?.() ?? null;
    } catch {
        return null;
    }
}

/**
 * A class list naming a game class both bare and with the page's hash, so the
 * game's styling applies and a `[class*="…"]` lookup finds it either way.
 * @param {string} prefix - `Module_name`
 * @param {string} [extra] - More classes
 * @returns {string}
 */
function withGameClass(prefix, extra = '') {
    const hashed = gameClass(prefix);
    return [prefix, hashed && hashed !== prefix ? hashed : '', extra].filter(Boolean).join(' ');
}

/**
 * The page's chat icon sprite file, read off an icon the game drew; null when
 * none is on the page.
 * @returns {string|null}
 */
function chatIconSprite() {
    try {
        for (const use of document.querySelectorAll('use')) {
            const href = use.getAttribute('href') || use.getAttribute('xlink:href') || '';
            if (href.includes('chat_icons_sprite')) return href.split('#')[0] || null;
        }
    } catch {
        return null;
    }
    return null;
}

/**
 * One chat icon as the game draws it before a name: a `CharacterName_chatIcon`
 * box holding the sprite symbol. Null when the page shows no chat icon to take
 * the sprite file from.
 * @param {string} symbol - The icon's name, `holy_supporter`
 * @returns {Element|null}
 */
function chatIconElement(symbol) {
    const sprite = chatIconSprite();
    if (!sprite || !/^[a-z0-9_]+$/.test(symbol)) return null;
    const box = document.createElement('div');
    box.className = withGameClass('CharacterName_chatIcon');
    const svgNs = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNs, 'svg');
    svg.setAttribute('class', withGameClass('Icon_icon'));
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'chat icon');
    svg.setAttribute('width', '100%');
    svg.setAttribute('height', '100%');
    const use = document.createElementNS(svgNs, 'use');
    use.setAttribute('href', `${sprite}#${symbol}`);
    svg.appendChild(use);
    box.appendChild(svg);
    return box;
}

/**
 * Draw a data line as a chat line, the way the game draws one: its hashed
 * classes read off the page, the sender's chat icons and name color when the
 * line kept them.
 * @param {string} line - A data line
 * @returns {Element|null} A `ChatMessage_chatMessage` element, not yet in the document; null for anything else
 */
export function buildWireLineElement(line) {
    const entry = wireEntryOf(line);
    if (!entry) return null;
    const el = document.createElement('div');
    el.className = withGameClass('ChatMessage_chatMessage', 'mwi-wire-line');
    el.dataset.mwiWire = '1';
    el.dataset.mwiMsgId = entry.id;
    el.dataset.mwiRestored = '1';

    const stamp = document.createElement('span');
    stamp.className = withGameClass('ChatMessage_timestamp');
    stamp.textContent = wireStampText(parseWireTime(entry.t));
    el.appendChild(stamp);

    const links = parseJSONField(entry.links);
    const linkList = Array.isArray(links) ? links : [];

    if (entry.sys || !entry.sName) {
        const meta = parseJSONField(entry.meta);
        let text = null;
        if (meta && typeof meta === 'object') {
            try {
                text = resolveSystemMessage(entry.m, meta);
            } catch {
                text = null;
            }
        }
        // An unknown system message's key is not for players (such a line is not kept at all; see wireEntryFrom)
        if (text === null && entry.sys) return null;
        const body = document.createElement('span');
        body.className = 'mwi-wire-system';
        body.textContent = text ?? entry.m;
        el.appendChild(body);
        return el;
    }

    // A whisper this character sent: the game draws "to <recipient>" in the sender's place, with no icons
    // (read live on the test server 2026-11-30), and the line and the name carry `ChatMessage_sentWhisper`.
    if (entry.chan === WHISPER_CHANNEL && entry.rName && String(entry.cId) === String(currentCharacterId())) {
        el.className = `${el.className} ${withGameClass('ChatMessage_sentWhisper')}`;
        const to = document.createElement('span');
        to.className = [
            withGameClass('ChatMessage_name'),
            withGameClass('ChatMessage_sentWhisper'),
            withGameClass('ChatMessage_clickable'),
        ].join(' ');
        // The recipient, for the restored-sender link to open (see `senderNameFrom`).
        to.dataset.name = entry.rName;
        to.textContent = `to ${entry.rName}`;
        el.appendChild(to);
        const colon = document.createElement('span');
        colon.textContent = ': ';
        el.appendChild(colon);
        appendProse(el, entry.m, linkList);
        return el;
    }

    const sender = document.createElement('span');
    sender.className = `${withGameClass('ChatMessage_name')} ${withGameClass('ChatMessage_clickable')}`;
    const nameWrap = document.createElement('div');
    nameWrap.className = withGameClass('CharacterName_characterName');
    for (const hrid of [entry.specIcon, entry.icon]) {
        const icon = hrid ? chatIconElement(hrid.split('/').pop()) : null;
        if (icon) nameWrap.appendChild(icon);
    }
    const name = document.createElement('div');
    const color = entry.color ? entry.color.split('/').pop() : null;
    name.className = withGameClass('CharacterName_name', color ? withGameClass(`CharacterName_${color}`) : '');
    name.dataset.name = entry.sName;
    const nameText = document.createElement('span');
    nameText.textContent = entry.sName;
    name.appendChild(nameText);
    nameWrap.appendChild(name);
    sender.appendChild(nameWrap);
    el.appendChild(sender);

    const separator = document.createElement('span');
    separator.textContent = ': ';
    el.appendChild(separator);
    appendProse(el, entry.m, linkList);
    return el;
}

/**
 * Every backlog an `init_character_data` carries, by channel: the public rooms'
 * `chatHistoryByChannelMap` and the Guild, Party and Moderator lists. The
 * whisper list is left out (see {@link WHISPER_CHANNEL}).
 *
 * The map's keys are taken as channel hrids, or as the bare name after
 * `/chat_channel_types/`; each entry must name that same channel itself.
 *
 * @param {*} data - The `init_character_data` payload
 * @returns {Array<{chan: string, entries: Array<*>}>}
 */
export function backlogsOf(data) {
    if (!data || typeof data !== 'object') return [];
    const out = [];
    const byChannel = data.chatHistoryByChannelMap;
    if (byChannel && typeof byChannel === 'object') {
        for (const [key, entries] of Object.entries(byChannel)) {
            if (!Array.isArray(entries)) continue;
            const chan = key.startsWith(CHANNEL_PREFIX) ? key : `${CHANNEL_PREFIX}${key}`;
            if (chan === WHISPER_CHANNEL) continue;
            out.push({ chan, entries });
        }
    }
    for (const [field, name] of [
        ['guildChatHistory', 'guild'],
        ['partyChatHistory', 'party'],
        ['moderatorChatHistory', 'moderator'],
    ]) {
        if (Array.isArray(data[field])) out.push({ chan: `${CHANNEL_PREFIX}${name}`, entries: data[field] });
    }
    return out;
}
