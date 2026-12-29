/**
 * Chat History Persistence
 *
 * The history buffer that `chat-history-extender.js` keeps above live chat is
 * lost on every reload, because it is built from `cloneNode(true)` of nodes the
 * game has already thrown away. This module writes that markup to IndexedDB and
 * puts it back on the next load.
 *
 * ## When a message is recorded
 *
 * On render, not only on eviction. This used to record a message only when the
 * game pushed it out of the live list, on the theory that everything still in
 * the live list would come back from the server on the next load. It does not
 * always: a server restart (a game update, say) comes back with an empty or
 * short channel history, and a reload takes the page's copy with it. Every
 * message that was still on screen at that moment was lost — on a quiet
 * channel like Party, that can be every message since the page was opened.
 * So a message is recorded as soon as it is rendered, again (deduplicated —
 * see {@link messageIdentity}) when it is evicted, and a restore leaves out
 * whatever the game is already showing live.
 *
 * Rendering is not enough on its own, because the game mounts only the open
 * tab's pane: a line that arrives on Party or Trade while Global is open never
 * reaches the DOM. Normally the ~100-line backlog the server sends at login
 * hides that, but after a server restart the backlog is empty or short, and
 * every tab that was not being looked at came back nearly empty (issue #1147).
 * So every line is also recorded from the websocket — see "Lines no pane
 * rendered" below.
 *
 * What still cannot be saved is anything sent while the page was closed or
 * disconnected and gone from the server's backlog by the next login, and a
 * whisper that only ever arrived on the wire.
 *
 * ## Lines no pane rendered
 *
 * `chat-history-extender.js` hands every `chat_message_received` and every
 * backlog of `init_character_data` to {@link ChatHistoryPersistence#recordWire}.
 * Each message becomes a *data line* (`chat-wire-line.js`): a string in the same
 * per-tab list as the rendered markup, so the caps, merges, tombstones, the
 * guild quarantine and the record routing below treat it like any other line.
 * It is filed under `tab2:ch:<chan>` — the key the tab gets when the mention
 * tracker names its channel — and so it is restored only into a tab keyed that
 * way; a tab named by its text (every tab while the tracker is off) never shows
 * one, and Help, which the tracker cannot name, is not kept from the socket at
 * all. A whisper goes to the Whisper tab (`tab2:ch:/chat_channel_types/whisper`,
 * one tab for every conversation, read live 2026-11-30) of the character's own
 * record, and only when this character is one of its two ends
 * ({@link ChatHistoryPersistence#recordWhisper}). Party and Moderator lines
 * fall to the character's own record, as `tabScope` puts every channel it does
 * not know as public there.
 *
 * When the same message later renders, the rendered markup replaces the data
 * line: matched by the game's id when the rendered line carries one, and
 * otherwise by sender, prose and link count within two seconds of the stamp,
 * only when exactly one line matches (see {@link mergeMessage}); the matched
 * markup is given the id. A data line is never put in place of markup; when a
 * record is over its total budget data lines go first, down to
 * {@link WIRE_FLOOR_PER_TAB} per tab, and a system line pairs by id only. A line
 * the match cannot pair (two identical messages in one second, a system line
 * the game translated) may be shown twice; nothing is dropped on a guess.
 *
 * On disk data lines are kept out of `tabs`, in a sibling `wire` map of plain
 * objects per tab (and `legacyWire` beside `legacy`), each with `at`, its place
 * among the tab's markup, since a stamp drawn without a date cannot order the two
 * again on the next read. An older build reads
 * every `tabs` string as markup, and a data line holds text another player
 * typed. An older build ignores `wire` on read, so it neither crashes nor draws
 * anything odd; it drops the field on its next write of that record, so a
 * rollback costs the data lines only, never a rendered one. `RECORD_VERSION` is
 * unchanged for the same reason: an older build discards a record of another
 * version outright.
 *
 * ## Why the markup, and why the links have to be rebuilt
 *
 * A live message is made clickable by reading its React fiber props at clone
 * time — `props.onClick`, `props.goToMarketplaceHandler` — and keeping the
 * *function references* in a map. Functions do not serialize, so nothing that
 * comes back off disk can carry the game's own callbacks. Restored item links
 * are therefore re-wired to this script's own navigation
 * (`navigateToMarketplace`), resolved from the icon sprite the markup already
 * carries, and a link whose item cannot be resolved is left inert: it loses
 * `.mwi-interactive` too, because a pointer cursor over a dead link is worse
 * than a plain one.
 *
 * Player names this script itself decorated travel with the message: the name
 * attribute and the class that styles it are both kept, so the delegated
 * listener in `chat-profile-link.js` works on a restored message without
 * waiting for anything to re-decorate it. This used to claim that decorator
 * would re-link them wherever they appeared; it does not, because it skips any
 * node that already carries its class — which a restored one does.
 *
 * The *sender* name of an ordinary chat line is the game's own element
 * (`ChatMessage_name ChatMessage_clickable`), carries no attribute of ours, and
 * is clickable only through a React handler — so it dies with the session
 * exactly like an item link does, and is re-wired here the same way. The name
 * is read back out of the `CharacterName_name` text the markup already carries
 * rather than from anything saved, which is what lets messages stored long
 * before this existed come back clickable with no migration. A sender whose
 * name cannot be read or does not look like a player name loses
 * `ChatMessage_clickable` as well, for the same reason an unresolvable item
 * link loses `.mwi-interactive`: on a restored node that class is a promise
 * nothing can keep.
 *
 * ## Why it never leaves the device
 *
 * Every tab is persisted, whispers and private messages included — a deliberate
 * choice, made knowing this puts private conversations on disk. Disk is the
 * whole of it: the cross-device sync uploads to a GitHub gist, and a whisper
 * reaching a gist would be a real privacy failure. The key is prefixed
 * `toolasha_local_`, which `features/sync/sync-payload.js` strips from the
 * settings store on the upload path (`redactSettingsStore`) and again on the
 * import path (`applyPayload`), and which `utils/full-backup.js` strips from
 * every manual backup file as well.
 *
 * The `settings` store is used rather than a store of this feature's own,
 * because a new object store means a `dbVersion` bump and this database's
 * version is held in lockstep with the upstream script that shares it — see
 * `core/storage.js`. A store-level exclusion would also have been needed then,
 * since `buildPayloadJSON('everything')` walks every store `listStores()`
 * reports; keeping the record in `settings` puts it under the key-prefix
 * exclusion that already exists and is already applied on both paths.
 *
 * ## Which record a tab lives in
 *
 * Three kinds of record, all under {@link CHAT_HISTORY_KEY_BASE}:
 *
 * - `_public_<channel>` — one record per public channel ({@link tabScope}),
 *   named by the game's channel hrid ({@link publicRecordKey}), shared by every
 *   character this browser profile plays, since they all see the same lines.
 *   Builds before 2026-11-30 kept every public channel in one `_public` record,
 *   which grew past a megabyte and was rewritten whole by every game tab; it is
 *   split on the first load and left slim for a rollback (see
 *   {@link ChatHistoryPersistence#_migratePublic});
 * - `_guild_<guildId>` — Guild chat, one record per guild, so characters in the
 *   same guild share it and a character in another guild never reads it;
 * - `_<characterId>` — everything else: Party, whispers, Local, Mod, and any tab
 *   whose label cannot be told apart from a whisper partner's name.
 *
 * A shared record has several writers — one per open game tab — so it is never
 * overwritten: every write is a read-merge-write in one IndexedDB readwrite
 * transaction (`storage.update`), which IndexedDB serialises across every
 * connection on the origin. A deletion is kept in the record as a tombstone
 * (`deleted`), because a merge would otherwise put the line straight back from
 * whichever tab still holds it. Each deletion and undelete carries the time its
 * event arrived, and the record keeps the newest per id (`decidedAt`), so a game
 * tab that missed a later event cannot override it with an older one; a session
 * stops sending a decision once a write has landed it. The per-character record
 * keeps its one writer and is still written whole.
 *
 * Records written before the shared records existed hold public and Guild tabs in
 * the character's own record, and that is where they stay: the first load after
 * this existed takes them out of the character's working tabs and keeps them as
 * `legacy` — written back in the character's own record, shown to that character
 * alone, ahead of the shared record's lines for the tab, and never merged into
 * a shared record. Builds before the shared records trusted a tab's
 * `data-mention-channel` without checking it was unique, so a whisper with a
 * player named `Trade` or `Guild` may already be mixed into one of those lists,
 * and a Guild list names no guild at all; moving either into a record other
 * characters read would publish private lines. New lines go to the shared
 * records from the update onward, and the legacy lines age out under the
 * per-tab cap as they accumulate (see {@link ChatHistoryPersistence#_capLegacy}).
 *
 * ## Caps
 *
 * Markup for a dozen tabs at 150 messages each is not small, so three caps hold
 * the write down and every one of them trims oldest-first. The per-tab cap
 * counts lines older than the live backlog the game still shows (reported by
 * the extender, kept in the record's `live` map). See
 * {@link MAX_MESSAGE_CHARS}, {@link MAX_MESSAGES_PER_TAB} and
 * {@link MAX_TOTAL_CHARS} (a character's record) or {@link SHARED_MAX_TOTAL_CHARS}
 * (a public channel's or a guild's, one tab each). The total applies per record
 * ({@link budgetFor}), so one channel filling up takes nothing from another.
 *
 * ## Message identity and deletion
 *
 * A September 2026 patch (test server only as of this writing) lets a player
 * delete their own Trade/Recruit messages, on top of the moderator deletion
 * that already existed. Deletion arrives as `chat_message_updated`, carrying
 * `{ id, chan, isDeleted, deleteReason }` for the message it targets — no
 * text, no sender, nothing else. Removing the right stored message therefore
 * means keying by that `id`, which nothing here used before this patch: a
 * stored entry was, and still is, just an HTML string.
 *
 * Rather than change that shape (a new field would mean a `RECORD_VERSION`
 * bump and a migration for every existing record), the id rides *inside* the
 * markup: `chat-history-extender.js` stamps a live message's DOM node with
 * `data-mwi-msg-id` the moment it can correlate that node to the
 * `chat_message_received` websocket event that produced it, and
 * `serializeMessage` neither adds nor strips that attribute, so it survives
 * into storage as part of the HTML like any other attribute the game itself
 * wrote. {@link extractStoredMessageId} pulls it back out with a regex — a
 * full parse of every message in a tab on every deletion is more work than a
 * deletion (which can arrive in a burst, e.g. a moderator clearing a channel)
 * should cost.
 *
 * That correlation is only possible for a tab keyed `tab2:ch:<channel>` — an
 * aggregate channel like Trade or Global, where the websocket's `chan` field
 * names the same channel the open tab shows. A `tab2:name:<label>` tab
 * (whispers, or any tab the strip does not expose a channel for) has no such
 * 1:1 mapping — several whisper conversations can share one `chan` value — so
 * chat-history-extender does not attempt it there, and a message recorded
 * from one carries no id. So does every message recorded by a build before
 * this patch. {@link purgeMessageById} simply cannot find either kind: they
 * stay on disk until the ordinary caps age them out, same as before this
 * existed. That is a quiet miss, not a crash — deletion here is a courtesy on
 * top of a local cache, not a guarantee.
 *
 * An undelete (`chat_message_updated` with `isDeleted: false`) restores
 * nothing. The deleted message's markup is gone the moment it is purged;
 * there is nothing left to put back, and re-adding a message this script
 * never re-receives over the socket is not something an undelete event alone
 * can do.
 */

import dataManager from '../../core/data-manager.js';
import storage from '../../core/storage.js';
import { characterKey } from '../../utils/character-key.js';
import { chatStampToDate, leadingChatStampFields } from '../../utils/locale-date-order.js';
import { captureOwner, noteTeardown, stillOurs } from '../../utils/init-ownership.js';
import { navigateToMarketplace } from '../../utils/marketplace-tabs.js';
import { openPlayerProfile, VALID_PLAYER_NAME_RE } from '../../utils/profile-command.js';
import { RANK_BADGE_ATTR, RANK_BADGE_SELECTOR } from '../../utils/rank-badge-data.js';
import { stripOtherAdditions } from './chat-other-scripts.js';
import { stripShortTimes } from './chat-short-times.js';
import {
    isWireLine,
    WHISPER_CHANNEL,
    wireEntryFrom,
    clearWireLineMemo,
    wireEntryOf,
    isSentWhisperName,
    sameDrawnSender,
    wireLineFacts,
    wireLineFrom,
    wireLineFromStored,
    wireLineTime,
    whisperPartner,
    withWireLookFrom,
} from './chat-wire-line.js';
import { defaultWriterEnvironment, RecordWriters, STALE_HANDOFF_MS } from './chat-history-writer.js';

/**
 * Unscoped storage key. The `toolasha_local_` prefix is the load-bearing part:
 * it is what keeps this record out of a sync payload and out of a backup file.
 * Changing it without changing `LOCAL_ONLY_KEY_PREFIXES` in
 * `features/sync/sync-payload.js` would publish whispers to a gist.
 */
export const CHAT_HISTORY_KEY_BASE = 'toolasha_local_chatHistory';

/** The store the record lives in — deliberately not a new one; see the header. */
export const CHAT_HISTORY_STORE = 'settings';

/** Record shape version, so a future change can drop what it cannot read. */
const RECORD_VERSION = 1;

/**
 * Longest single message kept, in characters of serialized HTML.
 *
 * A chat line is a few hundred characters; anything past this is markup that
 * has grown a shape we did not expect, and storing it would let one message eat
 * the whole budget. Such a message is dropped rather than truncated — half a
 * message's HTML restores as broken markup, which is worse than its absence.
 */
export const MAX_MESSAGE_CHARS = 8 * 1024;

/**
 * Hard ceiling on messages kept per tab that are older than the game's live
 * backlog, whatever the user's max-history is. The lines the game is still
 * showing live are kept on top of this; see {@link MAX_LIVE_ALLOWANCE}.
 */
export const MAX_MESSAGES_PER_TAB = 150;

/**
 * Most live lines a tab's cap makes room for, and what a tab whose live count
 * is not known (never mounted this session, record from an older build) is
 * given. Together with {@link MAX_MESSAGES_PER_TAB} it is the absolute ceiling
 * a tab's record can reach: 150 older lines plus 200 live ones.
 */
export const MAX_LIVE_ALLOWANCE = 200;

/**
 * Ceiling on a character's own record (Party, whispers, Local, and every tab
 * named by its text), in characters summed across every tab. It is a bound,
 * not a target, and the trim that enforces it takes from the largest tab first
 * so one busy tab cannot starve the quiet ones. The record is local only
 * (never synced or backed up).
 *
 * Sized from line lengths: a rendered line with chat icons and a rank badge is
 * ~1k characters (measured 2026-10-01), a data line ~300. A tab holds at most
 * {@link MAX_MESSAGES_PER_TAB} + {@link MAX_LIVE_ALLOWANCE} = 350 lines, so a
 * full tab is ~105k as data lines or ~350k as markup; 512k keeps several full
 * conversations of data lines. Was 1M (~1,000 rendered lines) while every line
 * was markup, and rendered markup a record holds still keeps that room: see
 * {@link gradualCeiling}.
 */
export const MAX_TOTAL_CHARS = 512 * 1024;

/**
 * Ceiling on one public channel's record, and on one guild's. Each holds a
 * single tab, whose 350-line ceiling is ~350k as rendered markup and ~105k as
 * data lines; 400k fits a full tab of either, so the per-tab cap is what trims
 * it, and keeps the value well under the 1-2 MB the one public record reached.
 */
export const SHARED_MAX_TOTAL_CHARS = 400 * 1024;

/** The ceiling the pre-split public record and pre-shared character records were written under. */
const LEGACY_PUBLIC_MAX_CHARS = 1024 * 1024;

/**
 * The total ceiling a record is trimmed to, from its mix of forms.
 *
 * The lower ceilings ({@link MAX_TOTAL_CHARS}, {@link SHARED_MAX_TOTAL_CHARS})
 * are sized for data lines. A record written before them is mostly rendered
 * markup, under the old 1M ceiling, and trimming it to the new one on the first
 * write would take history the update itself never added, which a rollback
 * would miss too. So the rendered markup a record holds keeps its room, on top
 * of the new ceiling, up to the old one: a record of 1M markup keeps 1M, and
 * the ceiling falls toward the new one as markup ages out and data lines take
 * its place. Computed once per trim, before anything is cut.
 * @param {number} ceiling - The record kind's ceiling for data lines
 * @param {number} markupChars - Characters of rendered markup the record holds
 * @returns {number}
 */
function gradualCeiling(ceiling, markupChars) {
    if (ceiling >= LEGACY_PUBLIC_MAX_CHARS) return ceiling;
    return Math.min(LEGACY_PUBLIC_MAX_CHARS, ceiling + markupChars);
}

/** How long writes are coalesced before one hits storage. */
const WRITE_DEBOUNCE_MS = 5000;

/**
 * How long a shared record's lines (a public channel's, a guild's) are
 * coalesced: one tab per record writes it (see `chat-history-writer.js`), and
 * a page-close flush lands what is waiting either way.
 */
const SHARED_WRITE_DEBOUNCE_MS = 30000;

/** First wait before a shared record whose write failed is tried again; doubles each failure. */
const SHARED_RETRY_BASE_MS = 30000;
/** The longest that wait grows to. */
const SHARED_RETRY_MAX_MS = 10 * 60 * 1000;
/** No retry or stale write is armed sooner than this. */
const SHARED_RETRY_MIN_MS = 1000;

/**
 * How long lines from the socket alone are coalesced. They arrive for every
 * channel at once, and every game tab writes the shared public record, so they
 * wait longer than a rendered line; a page-close flush lands them either way.
 */
const WIRE_WRITE_DEBOUNCE_MS = 30000;

/** First wait before a socket line starts another read of a record the last read failed on; doubles each failure. */
const LOAD_RETRY_BASE_MS = 2000;
/** The longest that wait grows to. */
const LOAD_RETRY_MAX_MS = 60000;

/** Attributes stripped on the way in — stale handles into a dead session. */
/**
 * Handles that mean nothing in the next session and have to come off.
 *
 * `data-mwi-profile-name` is deliberately NOT among them, though it used to be.
 * It is a player's name — stable text, not a handle into this session's caches —
 * and `chat-profile-link.js` writes it beside the `mwi-chat-profile-name` class
 * that carries the styling. Stripping one and keeping the other left restored
 * messages looking exactly like links, cursor and all, whose click handler read
 * an empty name and returned; and the decorator skips any node already carrying
 * the class, so nothing ever put it back. The pair has to travel together.
 */
const STALE_ATTRIBUTES = [
    'data-mwi-uid',
    'data-mwi-hydrated',
    'data-mwi-profile-link',
    'data-mwi-key-names-linked',
    // A session-local flag (chat-history-extender's `_tagMessageId` /
    // `_handleMessageUpdated`): a message carrying it is never handed to
    // `record()` in the first place, so this only fires for a message this
    // build did not mean to skip — belt and braces, not the primary gate.
    'data-mwi-skip-store',
];

/**
 * Serialize one live/cloned chat message node for storage.
 *
 * The node is copied first: the handles that only mean something in this
 * session are removed from the copy, never from the node the buffer is
 * rendering. `data-processed` is deliberately *kept* — it is
 * `dungeon-tracker-chat-annotations.js`'s "already counted" marker, and a
 * restored key-counts line that still carries it is one that annotator skips.
 *
 * @param {Element} node - A `ChatMessage_chatMessage` element
 * @returns {string|null} HTML text, or null when the node is unusable or over
 *   {@link MAX_MESSAGE_CHARS}
 */
export function serializeMessage(node) {
    if (!node || node.nodeType !== 1) return null;

    let copy;
    try {
        copy = node.cloneNode(true);
    } catch {
        return null;
    }

    const all = [copy, ...copy.querySelectorAll('*')];
    for (const el of all) {
        for (const attribute of STALE_ATTRIBUTES) el.removeAttribute(attribute);
        el.classList?.remove('mwi-interactive');
    }
    // Annotations this script drew are rebuilt from stored runs on the next
    // pass; keeping them would double them up.
    copy.querySelectorAll('.dungeon-timer-annotation, .dungeon-timer-average').forEach((span) => span.remove());
    // A rank badge is a decoration of this session: its rank goes stale, and its digits would make the
    // same line badged and unbadged two different messages to {@link messageIdentity}.
    copy.querySelectorAll(RANK_BADGE_SELECTOR).forEach((badge) => badge.remove());
    // Another script's buttons and short stamp are its own to redraw.
    stripOtherAdditions(copy);
    // The chat column's short times and day lines belong to the page, not the record.
    stripShortTimes(copy);

    const html = copy.outerHTML;
    if (typeof html !== 'string' || !html || html.length > MAX_MESSAGE_CHARS) return null;
    return html;
}

/**
 * Elements removed from restored markup outright.
 *
 * The first five execute or load; `base` and `meta` rewrite how every URL
 * around them resolves; and the SMIL trio (`animate`, `animateTransform`,
 * `set`) is the one that gets missed — they run *after* a sanitizer has been
 * over the tree and put back the attribute it just took, so
 * `<svg><a><animate attributeName="href" to="javascript:…"/></a></svg>`
 * survives an attribute-only pass. Chat markup animates nothing, so there is
 * nothing to lose by removing them.
 */
const UNSAFE_ELEMENT_SELECTOR =
    'script, iframe, object, embed, link, style, base, meta, animate, animateTransform, set';

/**
 * Attributes naming something the browser fetches or navigates to.
 *
 * `xlink:href` is here because that is how the game's item icons reference the
 * sprite sheet, so it is the one attribute in restored markup that reliably
 * carries a URL; the values kept are the fragment references those icons use
 * (`#itemName`), which no scheme test can match.
 */
const URL_ATTRIBUTES = ['href', 'xlink:href', 'src', 'action', 'formaction', 'ping', 'srcdoc'];

/** Schemes that run code when the URL is followed, tested after {@link normalizeURL}. */
const SCRIPTABLE_SCHEME = /^(?:javascript|vbscript):/i;

/**
 * A URL attribute's value reduced to what the browser will actually resolve.
 *
 * Leading whitespace and C0 control characters are ignored by the URL parser
 * and stripped from anywhere inside the scheme, so a tab-split `javascript:`
 * and a newline-padded one both navigate — and both walk past a naive
 * `startsWith('javascript:')`.
 *
 * @param {string} value - Raw attribute value
 * @returns {string} The value with whitespace and control characters removed
 */
function normalizeURL(value) {
    return String(value || '').replace(/[\x00-\x20]/g, '');
}

/**
 * Strip everything scriptable from one restored element, in place.
 *
 * Attribute-only sanitizing is not enough on its own — see
 * {@link UNSAFE_ELEMENT_SELECTOR} — so the elements go first and the
 * attributes second, over what is left.
 *
 * @param {Element} el - Parsed message element, still inside its template
 */
function sanitizeRestoredMarkup(el) {
    el.querySelectorAll(UNSAFE_ELEMENT_SELECTOR).forEach((bad) => bad.remove());

    for (const node of [el, ...el.querySelectorAll('*')]) {
        for (const attribute of [...(node.attributes || [])]) {
            const name = attribute.name;
            if (/^on/i.test(name)) {
                node.removeAttribute(name);
                continue;
            }
            const lower = name.toLowerCase();
            if (lower === 'srcdoc') {
                // A whole document's worth of markup that no pass over *this*
                // tree can reach, because it is parsed in the frame instead.
                node.removeAttribute(name);
                continue;
            }
            if (URL_ATTRIBUTES.includes(lower) && SCRIPTABLE_SCHEME.test(normalizeURL(attribute.value))) {
                node.removeAttribute(name);
                continue;
            }
            // An inline `url()` is a request to a third party the moment the
            // node is laid out — a read receipt on restored scrollback, fired
            // without a click. Colors and spacing are why chat markup carries
            // `style` at all, so only the ones with a fetch in them go.
            if (lower === 'style' && /url\s*\(/i.test(attribute.value || '')) node.removeAttribute(name);
        }
    }
}

/**
 * Parse stored HTML back into an element, with the parts that could execute
 * removed.
 *
 * The markup came from the game's own React render, so it should hold nothing
 * scriptable — but it has been round-tripped through storage since, and
 * `innerHTML` re-parses whatever is handed to it. `<script>` inserted this way
 * does not run; an `onerror` on an `<img>` does. Both go, along with the
 * element and URL forms an `on*` sweep alone would walk straight past — see
 * {@link sanitizeRestoredMarkup}.
 *
 * @param {string} html - Stored message markup
 * @returns {Element|null} The message element, or null when it does not parse
 */
export function parseStoredMessage(html) {
    if (typeof html !== 'string' || !html) return null;

    let template;
    try {
        template = document.createElement('template');
        template.innerHTML = html;
    } catch {
        return null;
    }

    const el = template.content.firstElementChild;
    if (!el) return null;

    sanitizeRestoredMarkup(el);
    // Records written before the serializer dropped badges still carry one, with whatever rank it had then
    // (and shown even with badges switched off). The badge module redraws a current one if it has one.
    el.querySelectorAll(RANK_BADGE_SELECTOR).forEach((badge) => badge.remove());
    // Likewise for another script's buttons, whose clicks nothing would answer without it.
    stripOtherAdditions(el);
    stripShortTimes(el);

    // Mark it as scrollback from a previous session. The dungeon tracker scans
    // every `ChatMessage_chatMessage` in the document, buffer included, and
    // banks runs from pairs of "Key counts" lines — so without this a restored
    // key count pairs with this session's first live one and invents a run
    // spanning the reload. `data-processed` is preserved by the serializer for
    // lines already counted, but a reset clears that marker from the whole
    // document; this one is a property of where the node came from, so it
    // survives.
    //
    // Every node the tracker's own query would match is marked, not just the
    // root: it queries `[class*="ChatMessage_chatMessage"]` over the whole
    // document, which finds a nested one too, and a nested one carrying no mark
    // is a restored line the tracker reads as live.
    el.dataset.mwiRestored = '1';
    for (const nested of el.querySelectorAll('[class*="ChatMessage_chatMessage"]')) {
        nested.dataset.mwiRestored = '1';
    }

    return el;
}

/**
 * The item an icon element draws, read off its sprite reference.
 *
 * Same handle the rest of the codebase uses (`utils/marketplace-autofill.js`,
 * `features/alchemy/alchemy-success-stamp.js`): item icons carry the sprite id
 * on `xlink:href`, and only some also carry a plain `href`.
 *
 * Exported for chat-history-extender.js's id correlator, which reads the same
 * sprite reference off a rendered item link to compare against a queued
 * `chat_message_received`'s `linksMetadata.itemHrid` — see that module's
 * `linkIdentitiesFromDom`.
 *
 * @param {Element} container - An `Item_itemContainer` element
 * @returns {string|null} Item HRID, or null when no item sprite is drawn
 */
export function itemHridFrom(container) {
    const use = container.querySelector('svg use[href], svg use[xlink\\:href]');
    const href = use?.getAttribute('href') || use?.getAttribute('xlink:href') || '';
    const slug = href.match(/#(.+)$/)?.[1];
    return slug ? `/items/${slug}` : null;
}

/**
 * The game's sender-name element on a chat line — the one it makes clickable.
 * Exported for chat-history-extender.js's id correlator, which needs the same
 * exact sender-name extraction {@link senderNameFrom} does to match a live
 * node's content against a queued `chat_message_received` — see that
 * module's "Message identity and deletion" section.
 */
export const SENDER_SELECTOR = '[class*="ChatMessage_name"]';

/** The name itself, inside the sender element; a rank badge or icon sits beside it. */
const CHARACTER_NAME_SELECTOR = '[class*="CharacterName_name"]';

/**
 * The class prefix behind the sender's pointer cursor. A CSS module, so the
 * live class is `ChatMessage_clickable__<hash>` and only the prefix is stable.
 */
const CLICKABLE_CLASS_PREFIX = 'ChatMessage_clickable';

/**
 * The player name a restored sender element shows.
 *
 * Read from the markup, never from a stored attribute: `CharacterName_name`'s
 * text is the name and nothing strips it, so this works on records written
 * before any of this code existed. `data-name` is preferred where the game
 * wrote one (it does on some surfaces) because it is the name without whatever
 * decoration sits around the text.
 *
 * @param {Element} sender - A `ChatMessage_name` element
 * @returns {string} The name, or '' when the markup does not yield one
 */
export function senderNameFrom(sender) {
    const inner = sender.querySelector(CHARACTER_NAME_SELECTOR) || sender;
    const raw = inner.getAttribute?.('data-name') || inner.textContent || '';
    // The fallback path can pick up the separator the game draws after the name.
    return raw.trim().replace(/:$/, '').trim();
}

/**
 * Re-wire the sender name of a restored message to this script's own profile open.
 *
 * The live element's clickability is a React handler, which no serialization can
 * carry — so a restored sender is a name styled as a link with nothing behind it.
 * Marking is an attribute rather than a listener, so a node re-processed (or
 * cloned into another buffer) cannot accumulate handlers.
 *
 * @param {Element} el - A restored message element
 * @returns {number} How many sender names were made clickable
 */
function rewireRestoredSender(el) {
    let senders;
    try {
        senders = el.querySelectorAll(SENDER_SELECTOR);
    } catch {
        return 0;
    }

    let wired = 0;
    for (const sender of senders) {
        try {
            const name = senderNameFrom(sender);
            if (name && VALID_PLAYER_NAME_RE.test(name)) {
                sender.dataset.mwiRestoredSender = name;
                wired += 1;
                continue;
            }
            // Nothing can honour the click, so nothing may advertise one.
            delete sender.dataset.mwiRestoredSender;
            for (const cls of [...sender.classList]) {
                if (cls.startsWith(CLICKABLE_CLASS_PREFIX)) sender.classList.remove(cls);
            }
        } catch (error) {
            console.error('[ChatHistoryPersistence] Could not re-wire a sender name:', error);
        }
    }
    return wired;
}

/**
 * Re-wire the clickable parts of a restored message.
 *
 * Fails soft by design: a game update will eventually change this markup, and
 * when it does the only correct outcome is a message that still reads as text.
 * So every step is best-effort, nothing throws out of here, and an item link
 * that cannot be resolved — unknown sprite, sprite naming an item this build's
 * game data does not know — is left without `.mwi-interactive` rather than
 * given a cursor it cannot honour.
 *
 * @param {Element} el - A restored message element, not yet in the document
 * @returns {number} How many links were made clickable, sender name included
 */
export function rewireRestoredMessage(el) {
    if (!el) return 0;

    let wired = rewireRestoredSender(el);
    let containers;
    try {
        containers = el.querySelectorAll('[class*="Item_itemContainer"]');
    } catch {
        return wired;
    }

    for (const container of containers) {
        try {
            const hrid = itemHridFrom(container);
            // `getItemDetails` is the same validation `utils/item-navigation.js`
            // does before handing an HRID to the game: an unknown one crashes
            // the game's own renderer, so an unresolvable link stays inert.
            if (!hrid || !dataManager.getItemDetails?.(hrid)) continue;

            const level = parseInt(
                container.querySelector('[class*="Item_enhancementLevel"]')?.textContent?.replace(/\D/g, ''),
                10
            );
            const enhancementLevel = Number.isFinite(level) ? level : 0;

            // The clickable target is the element the player sees, which is the
            // container itself; the handler is this script's own navigation,
            // not the game callback the live node had.
            container.dataset.mwiRestoredItem = hrid;
            container.dataset.mwiRestoredEnh = String(enhancementLevel);
            container.classList.add('mwi-interactive');
            wired += 1;
        } catch (error) {
            console.error('[ChatHistoryPersistence] Could not re-wire an item link:', error);
        }
    }

    return wired;
}

/**
 * Handle a click inside a restored message. Attached once per buffer by
 * `chat-history-extender.js`; a click on anything not re-wired does nothing.
 *
 * The sender name goes through `openPlayerProfile` — the same helper the
 * delegated listener in `chat-profile-link.js` calls, so the click behaviour is
 * shared rather than duplicated. What is deliberately *not* reused is that
 * module's `markAsProfileLink`: it recolors the name to this script's link
 * blue (restored lines would stop matching live ones) and it is gated on
 * `chat_profileLink`, which turns off decorating names the game left plain.
 * Putting back a sender the game itself made clickable is not that feature, so
 * it is not that feature's setting to switch off; the history buffer's own
 * setting already gates all of this.
 *
 * @param {Event} event
 */
export function handleRestoredClick(event) {
    const sender = event.target?.closest?.('[data-mwi-restored-sender]');
    if (sender) {
        openPlayerProfile(sender.dataset.mwiRestoredSender, { logPrefix: 'ChatHistoryPersistence' });
        return;
    }

    const target = event.target?.closest?.('[data-mwi-restored-item]');
    if (!target) return;

    const hrid = target.dataset.mwiRestoredItem;
    const enhancementLevel = parseInt(target.dataset.mwiRestoredEnh, 10) || 0;
    try {
        navigateToMarketplace(hrid, enhancementLevel);
    } catch (error) {
        console.error('[ChatHistoryPersistence] Marketplace navigation failed:', error);
    }
}

/**
 * Prefix every key this module will accept, and the marker of the key format.
 *
 * The generation number is load-bearing rather than decorative. Two earlier
 * formats named a *slot* instead of a tab: `idx:<n>` named a position in the
 * tab strip, and `tab:<label>` claimed to name the tab but was resolved by
 * index alignment against a strip that renders one container for *every* tab —
 * so in practice every tab's history went under the first button's name. A
 * record under either is an unattributable mixture of whichever tabs the player
 * used, whispers included, and nothing on disk says which message came from
 * where. They cannot be migrated; see {@link dropForeignKeys}.
 *
 * Bumping the prefix rather than reusing `tab:` is what makes that drop safe:
 * a key written by an older build can never be mistaken for one written by this
 * one, so no record can mix content across the change.
 */
export const TAB_KEY_PREFIX = 'tab2:';

/**
 * Copy a stored `{tabKey: [html]}` map without keys this build cannot have
 * written.
 *
 * The only survivors are {@link TAB_KEY_PREFIX} keys, which are produced by one
 * function (`chatTabKey` in `chat-history-extender.js`) and name the tab that
 * was open when the message was recorded. Everything else is a slot-named
 * record from an older format: restoring one puts whatever it holds into
 * whichever tab happens to be open, which is a whisper in Global. A tab whose
 * history is missing is recoverable; a private conversation in a public tab's
 * scrollback is not.
 *
 * This is deliberately a format test and not a one-shot migration flag. It is
 * idempotent, needs nothing remembered on disk, and can only ever discard keys
 * that no current writer produces — so there is no later run of it that can eat
 * good data. The drop reaches storage on the next flush, because the working
 * record is what this returns.
 *
 * @param {Record<string, Array<string>>} tabs - Not mutated
 * @returns {Record<string, Array<string>>} A fresh map holding only current-format keys
 */
export function dropForeignKeys(tabs) {
    return Object.fromEntries(Object.entries(tabs || {}).filter(([key]) => String(key).startsWith(TAB_KEY_PREFIX)));
}

/**
 * Pull a stored message's `data-mwi-msg-id` back out of its serialized HTML,
 * without parsing it — see the "Message identity and deletion" section above
 * for why the id lives inside the markup instead of a field of its own.
 *
 * @param {string} html - One stored message, as {@link serializeMessage} produced it
 * @returns {string|null} The id, or null when the message carries none
 */
export function extractStoredMessageId(html) {
    if (typeof html !== 'string') return null;
    // A data line names its id in its entry; see "Lines no pane rendered".
    if (isWireLine(html)) return wireEntryOf(html)?.id ?? null;
    // Every merge of a tab looks up ids line by line, so each string is only searched once.
    const cached = idMemo.get(html);
    if (cached !== undefined) return cached;
    const match = html.match(/\sdata-mwi-msg-id="([^"]*)"/);
    const id = match ? match[1] : null;
    if (idMemo.size >= LINE_MEMO_MAX) idMemo.clear();
    idMemo.set(html, id);
    return id;
}

/** Bound on the per-line memos below: a little over every tab of every record a page holds. */
const LINE_MEMO_MAX = 8000;

/** @type {Map<string, string|null>} Markup → its `data-mwi-msg-id` */
const idMemo = new Map();

/** An id as the game sends it, safe to write into an attribute. */
const MESSAGE_ID_RE = /^[0-9A-Za-z_-]+$/;

/**
 * Stored markup with the game's message id written onto its root element, so a
 * later deletion finds it; unchanged when it already carries one.
 * @param {string} html
 * @param {string|null} id
 * @returns {string}
 */
function withMessageId(html, id) {
    if (!id || !MESSAGE_ID_RE.test(id) || isWireLine(html) || extractStoredMessageId(html)) return html;
    return html.replace(/^<([A-Za-z][A-Za-z0-9-]*)/, `<$1 data-mwi-msg-id="${id}"`);
}

/** @type {Map<string, object|null>} Markup → {@link markupFacts} */
const factsMemo = new Map();
/** The year {@link factsMemo}'s times were read in: a stamp carries no year, so they are read against "now". */
let factsMemoYear = null;

/**
 * Forget every module-level memo of a stored line. They are pure functions of the line, except the times in
 * {@link factsMemo} (see there); a feature reset leaves none of them behind.
 */
function clearLineMemos() {
    idMemo.clear();
    factsMemo.clear();
    factsMemoYear = null;
    identityMemo.clear();
    stampMemo.clear();
    clearWireLineMemo();
}

/** A link inside a rendered line; its text is not part of the prose the socket sends. */
const LINK_CONTAINER_SELECTOR = '[class*="ChatMessage_linkContainer"]';

/**
 * What a rendered line says, in the terms a data line can be compared by: the
 * sender, the prose after the name with every link and rank badge taken out and
 * whitespace collapsed (the same reading `chat-history-extender.js`'s id
 * correlator makes of a live node), how many links it shows, and when its stamp
 * says it was sent. A line with no sender element is a system line.
 * @param {string} html - Stored markup
 * @returns {{sender: string, body: string, linkCount: number, system: boolean, time: number|null}|null}
 */
function markupFacts(html) {
    if (typeof html !== 'string' || !html || isWireLine(html)) return null;
    // A page open across New Year reads a stamp's year differently afterwards; a memo from before is dropped.
    const year = new Date().getFullYear();
    if (factsMemoYear !== year) {
        factsMemo.clear();
        factsMemoYear = year;
    }
    const cached = factsMemo.get(html);
    if (cached !== undefined) return cached;
    let facts = null;
    try {
        // A template's content is inert: nothing in it loads or runs, and it is never put in the page.
        const template = document.createElement('template');
        template.innerHTML = html;
        const el = template.content.firstElementChild;
        if (el) {
            const senderEl = el.querySelector(SENDER_SELECTOR);
            const sender = senderEl ? senderNameFrom(senderEl) : '';
            const sentWhisper = isSentWhisperName(senderEl);
            const linkCount = el.querySelectorAll(LINK_CONTAINER_SELECTOR).length;
            el.querySelectorAll(`${LINK_CONTAINER_SELECTOR}, ${RANK_BADGE_SELECTOR}`).forEach((node) => node.remove());
            const text = el.textContent || '';
            const at = sender ? text.indexOf(sender) : -1;
            const body =
                at >= 0
                    ? text
                          .slice(at + sender.length)
                          .replace(/^\s*:\s*/, '')
                          .replace(/\s+/g, ' ')
                          .trim()
                    : '';
            const time = stampTime(html, new Date());
            facts = {
                sender,
                sentWhisper,
                body,
                linkCount,
                system: !sender,
                time,
                tod: time === null ? timeOfDayOf(html) : null,
            };
        }
    } catch {
        facts = null;
    }
    if (factsMemo.size >= LINE_MEMO_MAX) factsMemo.clear();
    factsMemo.set(html, facts);
    return facts;
}

/** Day periods a stamp may carry, before or after the time; see `chat-24hr-timestamps.js`. */
const DAY_PERIODS = 'AM|PM|上午|下午|午前|午後|오전|오후';
const PM_PERIODS = new Set(['PM', '下午', '午後', '오후']);

/**
 * A stamp with no date (`[1:37:39 PM]`, `[13:37:39]`, `[下午1:37:39]`), which
 * the game also draws and the date-reading stamp parser does not read.
 */
const TIME_OF_DAY_RE = new RegExp(
    String.raw`^\s*\[\s*(?:(${DAY_PERIODS})\s*)?(\d{1,2}):(\d{2}):(\d{2})\s*(${DAY_PERIODS})?\s*\]`,
    'i'
);

/**
 * The time of day a line's stamp names when it names no date, in seconds since
 * local midnight. Only for pairing a rendered line with a data line, and for
 * telling a restore when the live pane starts: nothing else reads it.
 * @param {string} html - Stored markup
 * @returns {number|null}
 */
function timeOfDayOf(html) {
    const text = messageIdentity(html);
    const match = text && text.match(TIME_OF_DAY_RE);
    if (!match) return null;
    let hour = Number(match[2]);
    const minute = Number(match[3]);
    const second = Number(match[4]);
    const period = (match[1] || match[5] || '').toUpperCase();
    if (period) {
        const pm = PM_PERIODS.has(period);
        if (pm && hour !== 12) hour += 12;
        if (!pm && hour === 12) hour = 0;
    }
    if (hour > 23 || minute > 59 || second > 59) return null;
    return hour * 3600 + minute * 60 + second;
}

/**
 * When a line was sent, as a restore's gate on data lines reads it: a data
 * line's own time, a rendered line's full stamp, or, for a stamp with no date,
 * that time of day at its most recent past occurrence.
 * @param {string} html
 * @param {number} [now] - Epoch milliseconds
 * @returns {number|null} Epoch milliseconds
 */
export function lineGateTime(html, now = Date.now()) {
    const time = stampTime(html, new Date(now));
    if (time !== null) return time;
    const tod = timeOfDayOf(html);
    if (tod === null) return null;
    const date = new Date(now);
    date.setHours(Math.floor(tod / 3600), Math.floor(tod / 60) % 60, tod % 60, 0);
    // A minute of slack for a clock a little behind the game's, as the dated reading allows.
    if (date.getTime() > now + 60000) date.setDate(date.getDate() - 1);
    return date.getTime();
}

/** How far a rendered line's stamp may be from a data line's time for the two to be one message. */
const WIRE_MATCH_WINDOW_MS = 2000;

/**
 * Whether a data line and a rendered line say the same thing at the same time:
 * the same sender, prose and link count, stamped within
 * {@link WIRE_MATCH_WINDOW_MS}. A system line never matches this way.
 * @param {ReturnType<typeof wireLineFacts>} wire
 * @param {ReturnType<typeof markupFacts>} markup
 * @returns {boolean}
 */
function factsMatch(wire, markup) {
    if (!wire || !markup || !Number.isFinite(wire.time)) return false;
    if (typeof markup.time === 'number') {
        if (Math.abs(wire.time - markup.time) > WIRE_MATCH_WINDOW_MS) return false;
    } else if (typeof markup.tod === 'number') {
        // A stamp with no date says only the time of day; the data line's own time is read the same way.
        const date = new Date(wire.time);
        const wireTod =
            date.getHours() * 3600 + date.getMinutes() * 60 + date.getSeconds() + date.getMilliseconds() / 1000;
        const apart = Math.abs(wireTod - markup.tod);
        if (Math.min(apart, 86400 - apart) * 1000 > WIRE_MATCH_WINDOW_MS) return false;
    } else {
        return false;
    }
    // A system line says nothing the two forms share but the time, and two system lines a second apart (a
    // burst of level-ups) are told apart by nothing at all: such a line pairs by its id or not at all.
    if (wire.system || markup.system) return false;
    return sameDrawnSender(wire, markup) && wire.body === markup.body && wire.linkCount === markup.linkCount;
}

/**
 * Where in a tab's list the other form of one message is: the data line a
 * rendered line replaces, or the rendered line a data line is already shown
 * as. By id first; then, for a line without one, by {@link factsMatch} — and
 * only when exactly one line in the list matches, since a second candidate
 * means the two cannot be told apart.
 * @param {Array<string>} list
 * @param {string} line - Markup or a data line
 * @param {LineIndex|null} [index] - Narrows which lines are looked at; the answer is the same without one
 * @returns {number} Index into `list`, or -1
 */
function counterpartIndex(list, line, index = null) {
    const wire = isWireLine(line);
    const id = extractStoredMessageId(line);
    if (id) {
        for (const i of index ? index.withId(id) : list.keys()) {
            if (isWireLine(list[i]) === wire) continue;
            if (extractStoredMessageId(list[i]) === id) return i;
        }
    }
    // Content is the fallback for a rendered line that has no id, so only such a line is a candidate.
    if (!wire && id) return -1;
    const wireFacts = wire ? wireLineFacts(line) : null;
    const lineFacts = wire ? null : markupFacts(line);
    if (wire ? !wireFacts : !lineFacts) return -1;
    let found = -1;
    for (const i of index ? index.saying(wire ? wireFacts.body : lineFacts.body, !wire) : list.keys()) {
        const other = list[i];
        if (isWireLine(other) === wire) continue;
        const matched = wire
            ? !extractStoredMessageId(other) && factsMatch(wireFacts, markupFacts(other))
            : factsMatch(wireLineFacts(other), lineFacts);
        if (!matched) continue;
        if (found >= 0) return -1;
        found = i;
    }
    return found;
}

/**
 * Where in one list a message's other copies can be, so merging many lines into it does not read every line once
 * per line: a load folds each stored tab line by line, and so does every write.
 *
 * It only narrows the search. An entry says a line at that place once matched; {@link mergeMessageInto} and
 * {@link counterpartIndex} still test the line there now, so a line replaced since is never mistaken. A line that
 * changes is noted again, and lines removed from the middle rebuild the index.
 */
class LineIndex {
    /** @param {Array<string>} list - The list every lookup is about; the merge using this index is its only writer */
    constructor(list) {
        this.list = list;
        this.rebuild();
    }

    rebuild() {
        /** @type {Map<string, Set<number>>} */
        this.identities = new Map();
        /** @type {Map<string, Set<number>>} */
        this.ids = new Map();
        // What lines say is only read once a line has to be matched by it: that parses markup
        this.wires = { waiting: [], bodies: new Map() };
        this.markups = { waiting: [], bodies: new Map() };
        for (let i = 0; i < this.list.length; i += 1) this.note(i);
    }

    /**
     * Take in the line now at a place.
     * @param {number} i
     */
    note(i) {
        const line = this.list[i];
        const add = (map, key) => {
            if (!key) return;
            const places = map.get(key);
            if (places) places.add(i);
            else map.set(key, new Set([i]));
        };
        const id = extractStoredMessageId(line);
        add(this.identities, messageIdentity(line));
        add(this.ids, id);
        if (isWireLine(line)) this.wires.waiting.push(i);
        else if (!id) this.markups.waiting.push(i);
    }

    /**
     * Places a line with this identity may be, last first.
     * @param {string} identity
     * @returns {Array<number>}
     */
    withIdentity(identity) {
        return [...(this.identities.get(identity) || [])].sort((a, b) => b - a);
    }

    /**
     * Places a line with this message id may be, first first.
     * @param {string} id
     * @returns {Array<number>}
     */
    withId(id) {
        return [...(this.ids.get(id) || [])].sort((a, b) => a - b);
    }

    /**
     * Places a line of one form with this body may be. {@link factsMatch} never pairs two lines whose bodies differ.
     * @param {string} body
     * @param {boolean} wire - Data lines, or rendered lines with no id
     * @returns {Iterable<number>}
     */
    saying(body, wire) {
        const side = wire ? this.wires : this.markups;
        for (const i of side.waiting) {
            const facts = wire ? wireLineFacts(this.list[i]) : markupFacts(this.list[i]);
            if (!facts) continue;
            const places = side.bodies.get(facts.body);
            if (places) places.add(i);
            else side.bodies.set(facts.body, new Set([i]));
        }
        side.waiting = [];
        return side.bodies.get(body) || [];
    }
}

/**
 * What makes two stored messages the same message: their visible text, with
 * the markup and whitespace runs taken out.
 *
 * A message is now recorded more than once over its life — when it is
 * rendered (see `chat-history-extender.js`'s `_recordLive`), again when the
 * game evicts it, and again whenever the game re-renders a tab's backlog. The
 * markup differs between those sightings (an id stamped on one and not the
 * other, a dungeon-tracker marker, a decorated player name), but the text a
 * player reads — timestamp, sender and message — does not. Two genuinely
 * different messages with the same text to the second from the same sender
 * collapse into one; that is the price, and it is a small one next to showing
 * every message twice.
 *
 * Always computed from {@link serializeMessage} output, never from a live
 * node's `textContent`, so entity escaping is the same on both sides of any
 * comparison.
 *
 * @param {string} html - One message, as {@link serializeMessage} produced it
 * @returns {string|null} The identity, or null when the markup carries no text
 */
export function messageIdentity(html) {
    if (typeof html !== 'string' || !html) return null;
    // A data line is its message id: two receipts of one message are one line, and no rendered line's text
    // can read the same (a stamp comes first). Its rendered form is paired with it by `counterpartIndex`.
    if (isWireLine(html)) {
        const id = wireEntryOf(html)?.id;
        return id ? `wire:${id}` : null;
    }
    // `record()` compares a new message against every one a tab holds, and a
    // tab switch records a whole backlog at once; the same strings come round
    // again and again, so they are only stripped once.
    const cached = identityMemo.get(html);
    if (cached !== undefined) return cached;
    const text = html
        .replace(RANK_BADGE_MARKUP_RE, ' ')
        .replace(/<[^>]*>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    if (identityMemo.size >= IDENTITY_MEMO_MAX) identityMemo.clear();
    identityMemo.set(html, text || null);
    return text || null;
}

/**
 * A rank badge as stored by builds that serialized it: a span holding an icon and the rank, no nested span.
 * Stripped before {@link messageIdentity} reads the text, so those records still match the same line unbadged.
 */
const RANK_BADGE_MARKUP_RE = new RegExp(String.raw`<span\b[^>]*\s${RANK_BADGE_ATTR}\b[^>]*>[\s\S]*?<\/span>`, 'g');

/** Memo of each identity's parsed stamp fields; bounded like {@link identityMemo}. @type {Map<string, object|null>} */
const stampMemo = new Map();

/**
 * When a stored line was sent, from the stamp its text opens with.
 *
 * The stamp carries no year; {@link chatStampToDate} places it in the recent
 * past relative to `now`, so December lines read in January land in last year
 * and sort before January's.
 *
 * @param {string} html - One stored message
 * @param {Date} now - The instant the year is inferred against
 * @returns {number|null} Epoch milliseconds, or null when the line opens with no stamp this can read
 */
function stampTime(html, now) {
    // A data line carries the server's own time; it sorts among rendered lines by the same clock.
    if (isWireLine(html)) return wireLineTime(html);
    const identity = messageIdentity(html);
    if (!identity) return null;
    let fields = stampMemo.get(identity);
    if (fields === undefined) {
        fields = leadingChatStampFields(identity);
        if (stampMemo.size >= IDENTITY_MEMO_MAX) stampMemo.clear();
        stampMemo.set(identity, fields);
    }
    if (!fields) return null;
    const date = chatStampToDate(fields, now);
    return date ? date.getTime() : null;
}

/**
 * A tab's lines in the order they were sent, by the stamp each opens with.
 *
 * Stored order is not always send order: builds before rank badges were left
 * out of the identity recorded a re-rendered backlog's old lines a second time
 * at the end, and {@link mergeLists} places a line one side lacks by anchors,
 * which interleaves two lists that each hold lines the other lacks. A restore
 * draws stored order as is, and `liveBoundary` in `chat-history-extender.js` assumes it is send order.
 *
 * The sort is stable, so lines sharing a stamp (to the second) keep the order
 * they had — the order they were seen in, which the restore boundary in
 * `chat-history-extender.js` relies on for same-stamp lines. A line with no
 * readable stamp takes the stamp of the line before it, so it stays just after
 * that line; one with none before it stays at the front. An already ordered
 * list is returned as is.
 *
 * @param {Array<string>} list - Not mutated
 * @param {Date} [now] - The instant stamps' years are inferred against
 * @returns {Array<string>} `list` itself when already ordered, otherwise a fresh list
 */
export function orderByStamp(list, now = new Date()) {
    if (!Array.isArray(list) || list.length < 2) return list;
    let carried = -Infinity;
    let ordered = true;
    const keyed = list.map((html, index) => {
        const time = stampTime(html, now);
        if (time !== null) {
            if (time < carried) ordered = false;
            carried = time;
        }
        return { html, key: carried, index };
    });
    if (ordered) return list;
    keyed.sort((a, b) => {
        if (a.key !== b.key) return a.key < b.key ? -1 : 1;
        return a.index - b.index;
    });
    return keyed.map((entry) => entry.html);
}

/** Bound on {@link messageIdentity}'s memo: a little over one full tab set's worth of messages. */
const IDENTITY_MEMO_MAX = 4000;

/** @type {Map<string, string|null>} */
const identityMemo = new Map();

/**
 * A live-line count made safe to add to the cap.
 * @param {*} count
 * @returns {number} 0..{@link MAX_LIVE_ALLOWANCE}; the allowance itself when not a number
 */
function clampLive(count) {
    if (typeof count !== 'number' || !Number.isFinite(count)) return MAX_LIVE_ALLOWANCE;
    return Math.max(0, Math.min(Math.floor(count), MAX_LIVE_ALLOWANCE));
}

/**
 * The live counts a stored record carries.
 * @param {*} record - Whatever the read returned
 * @returns {Record<string, number>}
 */
function liveFromRecord(record) {
    const stored = record && record.v === RECORD_VERSION && record.live;
    if (!stored || typeof stored !== 'object') return {};
    const live = {};
    for (const [key, count] of Object.entries(stored)) {
        if (typeof count === 'number' && Number.isFinite(count)) live[key] = clampLive(count);
    }
    return live;
}

/**
 * Apply the three caps to a `{tabKey: [html]}` map, oldest-first, in place.
 *
 * Per-tab count first (cheap, and the cap the user's setting talks about), then
 * the total: the total's victim is always the oldest message of whichever tab
 * is currently largest, so a chatty channel is trimmed before a quiet one loses
 * anything.
 *
 * The per-tab cap counts lines *older than the game's live backlog*: a tab's
 * list may hold `perTab` such lines plus the lines the game is still showing
 * live, because those are recorded as they render and would otherwise eat the
 * cap — with the game keeping L lines live, only `perTab - L` older ones would
 * survive a reload. `liveCounts` says how many each tab has live; a tab absent
 * from it gets {@link MAX_LIVE_ALLOWANCE}, so a tab that is not mounted never
 * loses history it cannot account for. Omit `liveCounts` for a plain cap.
 *
 * @param {Record<string, Array<string>>} tabs - Mutated
 * @param {number} perTab - Message cap per tab, not counting live lines
 * @param {Record<string, number>|null} [liveCounts] - Live lines per tab key
 * @returns {Record<string, Array<string>>} The same object
 */
export function applyCaps(tabs, perTab = MAX_MESSAGES_PER_TAB, liveCounts = null, maxTotal = MAX_TOTAL_CHARS) {
    const base = Math.max(1, Math.min(perTab || MAX_MESSAGES_PER_TAB, MAX_MESSAGES_PER_TAB));

    let total = 0;
    let markupChars = 0;
    for (const key of Object.keys(tabs)) {
        let list = tabs[key];
        if (!Array.isArray(list)) {
            delete tabs[key];
            continue;
        }
        // Everything this module writes is a non-empty string, but a record
        // read back off disk is whatever is on disk — and one entry that is not
        // a string makes `html.length` throw out of here, which is the eviction
        // handler on the recording path and an unhandled rejection on the load
        // path. A corrupt record costs its own contents, nothing else.
        if (list.some((html) => typeof html !== 'string')) {
            list = list.filter((html) => typeof html === 'string');
            tabs[key] = list;
        }
        const limit = liveCounts ? base + clampLive(liveCounts[key]) : base;
        if (list.length > limit) capTab(list, limit);
        if (!list.length) {
            delete tabs[key];
            continue;
        }
        for (const html of list) {
            total += html.length;
            if (!isWireLine(html)) markupChars += html.length;
        }
    }
    const ceiling = gradualCeiling(maxTotal, markupChars);

    // Lines no pane rendered (see "Lines no pane rendered") come out of the budget first, the oldest of
    // whichever tab holds most of them, down to a floor per tab: a dozen unopened channels filling from the
    // socket must not trim the history of the tabs the player reads, and those tabs must not empty the
    // channels nobody opened either. Past the floors, the rule below takes from the largest tab.
    if (total > ceiling && Object.keys(tabs).length > 1) total = trimWireLines(tabs, total, ceiling);

    // Guard the loop as well as the budget: an empty map cannot get smaller, and
    // a run of zero-length entries must not spin.
    let guard = 0;
    while (total > ceiling && guard++ < 100000) {
        let biggestKey = null;
        let biggestSize = -1;
        for (const [key, list] of Object.entries(tabs)) {
            if (!list.length) continue;
            const size = list.reduce((sum, html) => sum + html.length, 0);
            if (size > biggestSize) {
                biggestSize = size;
                biggestKey = key;
            }
        }
        if (!biggestKey) break;
        total -= tabs[biggestKey].shift().length;
        if (!tabs[biggestKey].length) delete tabs[biggestKey];
    }

    return tabs;
}

/** Data lines a tab keeps whatever the total budget, before the budget trims by tab size alone. */
export const WIRE_FLOOR_PER_TAB = 50;

/**
 * Take data lines out of a capped map until it fits {@link MAX_TOTAL_CHARS},
 * oldest first from the tab holding the most of them, never below
 * {@link WIRE_FLOOR_PER_TAB} in a tab.
 * @param {Record<string, Array<string>>} tabs - Mutated
 * @param {number} total - Characters the map holds now
 * @returns {number} Characters it holds after
 */
function trimWireLines(tabs, total, maxTotal) {
    const wireSize = {};
    const wireCount = {};
    for (const [key, list] of Object.entries(tabs)) {
        const lines = list.filter(isWireLine);
        if (lines.length <= WIRE_FLOOR_PER_TAB) continue;
        wireSize[key] = lines.reduce((sum, line) => sum + line.length, 0);
        wireCount[key] = lines.length;
    }
    let guard = 0;
    while (total > maxTotal && guard++ < 100000) {
        let biggestKey = null;
        for (const [key, size] of Object.entries(wireSize)) {
            if (biggestKey === null || size > wireSize[biggestKey]) biggestKey = key;
        }
        if (biggestKey === null) break;
        const list = tabs[biggestKey];
        const at = list.findIndex(isWireLine);
        if (at < 0) {
            delete wireSize[biggestKey];
            continue;
        }
        const [removed] = list.splice(at, 1);
        total -= removed.length;
        wireSize[biggestKey] -= removed.length;
        wireCount[biggestKey] -= 1;
        if (wireCount[biggestKey] <= WIRE_FLOOR_PER_TAB) delete wireSize[biggestKey];
        if (!list.length) delete tabs[biggestKey];
    }
    return total;
}

/**
 * Cut a tab's list to `limit` lines, oldest first, in place — except that a data
 * line within {@link WIRE_MATCH_WINDOW_MS} of a rendered line the cut would take
 * goes in its place. The two are as old as each other, and the data line may be
 * that line's own unpaired twin (a system line pairs by id only); a rendered line
 * is not given up for it.
 * @param {Array<string>} list - Mutated; in send order
 * @param {number} limit
 */
function capTab(list, limit) {
    const excess = list.length - limit;
    if (excess <= 0) return;
    if (!list.some(isWireLine)) {
        list.splice(0, excess);
        return;
    }
    const drop = new Set();
    for (let i = 0; i < excess; i += 1) drop.add(i);
    let next = excess;
    for (let i = 0; i < excess; i += 1) {
        if (isWireLine(list[i])) continue;
        const time = stampTime(list[i], new Date());
        if (time === null) continue;
        while (next < list.length) {
            const other = list[next];
            const otherTime = stampTime(other, new Date());
            if (otherTime !== null && otherTime > time + WIRE_MATCH_WINDOW_MS) break;
            next += 1;
            if (isWireLine(other) && otherTime !== null && Math.abs(otherTime - time) <= WIRE_MATCH_WINDOW_MS) {
                drop.delete(i);
                drop.add(next - 1);
                break;
            }
        }
    }
    const kept = list.filter((_, i) => !drop.has(i));
    list.splice(0, list.length, ...kept);
}

/**
 * Put one message into a tab's list: update it in place when the list already
 * holds it (see {@link messageIdentity}), append it otherwise.
 *
 * The copy carrying the game's id is kept over one that lacks it: the id is
 * what a later deletion finds it by.
 *
 * @param {Array<string>} list - Mutated
 * @param {string} html - As produced by {@link serializeMessage}
 * @param {LineIndex|null} [index] - The list's index, for merging many lines; see {@link mergeMessages}
 * @returns {'same'|'updated'|'appended'} What happened to the list
 */
export function mergeMessage(list, html, index = null) {
    const outcome = mergeMessageInto(list, html, index);
    // An append or a replacement can break the order {@link orderedLists} vouches for; only a deletion cannot.
    if (outcome !== 'same') orderedLists.delete(list);
    return outcome;
}

/**
 * Put several messages into a tab's list, in turn: what {@link mergeMessage} does for each, without reading the
 * whole list for every one of them.
 * @param {Array<string>} list - Mutated
 * @param {Array<string>} lines
 * @returns {Array<string>} `list`
 */
export function mergeMessages(list, lines) {
    const index = lines.length > 1 ? new LineIndex(list) : null;
    for (const html of lines) mergeMessage(list, html, index);
    return list;
}

/**
 * Lists a recording step verified to be in send order (see {@link orderByStamp}), with the year the stamps were
 * read in. {@link mergeMessage} forgets a list on any change but a deletion, which cannot break the order, so a
 * list still present here is ordered except for what its own caller appended since.
 * @type {WeakMap<Array<string>, number>}
 */
const orderedLists = new WeakMap();

/**
 * {@link orderByStamp} for a list whose lines were all appended by the caller since it was last in
 * {@link orderedLists}: a list that was in send order and gets only later lines stays in send order, so the
 * one pass over every stamp is only made when that is not certain. The answer is the one `orderByStamp` gives.
 * @param {Array<string>} list - Not mutated
 * @param {number} priorLength - Its length when it was last verified (what the new lines were appended after)
 * @param {boolean} wasOrdered - Whether it was in {@link orderedLists} for this year before the new lines
 * @returns {Array<string>}
 */
function orderAfterAppend(list, priorLength, wasOrdered) {
    const now = new Date();
    const year = now.getFullYear();
    let ordered = null;
    if (wasOrdered && list.length >= priorLength) {
        // The key a line sorts by is the latest stamp at or before it; the new lines must not stamp earlier.
        let carried = -Infinity;
        for (let i = priorLength - 1; i >= 0 && carried === -Infinity; i -= 1) {
            const time = stampTime(list[i], now);
            if (time !== null) carried = time;
        }
        let fits = true;
        for (let i = priorLength; i < list.length && fits; i += 1) {
            const time = stampTime(list[i], now);
            if (time === null) continue;
            if (time < carried) fits = false;
            else carried = time;
        }
        if (fits) ordered = list;
    }
    if (!ordered) ordered = orderByStamp(list, now);
    orderedLists.set(ordered, year);
    return ordered;
}

/**
 * @param {number} length
 * @yields {number} Every place in a list of this length, last first
 */
function* lastToFirst(length) {
    for (let i = length - 1; i >= 0; i -= 1) yield i;
}

function mergeMessageInto(list, html, index) {
    const identity = messageIdentity(html);
    if (identity) {
        for (const i of index ? index.withIdentity(identity) : lastToFirst(list.length)) {
            if (messageIdentity(list[i]) !== identity) continue;
            if (list[i] === html) return 'same';
            if (isWireLine(html)) {
                // Another receipt of a held data line: only the sender's look it carries and the held one lacks
                const filled = withWireLookFrom(list[i], html);
                if (filled === list[i]) return 'same';
                list[i] = filled;
                index?.note(i);
                return 'updated';
            }
            if (extractStoredMessageId(list[i]) && !extractStoredMessageId(html)) return 'same';
            list[i] = html;
            index?.note(i);
            dropWireTwins(list, i, index);
            return 'updated';
        }
    }
    // The other form of the same message: a rendered line takes a data line's place, keeping its id;
    // a data line already shown as markup is not added, and gives the markup its id.
    const at = counterpartIndex(list, html, index);
    if (at >= 0) {
        const held = list[at];
        if (isWireLine(html)) {
            const named = withMessageId(held, extractStoredMessageId(html));
            if (named === held) return 'same';
            list[at] = named;
            index?.note(at);
            return 'updated';
        }
        list[at] = withMessageId(html, extractStoredMessageId(held));
        index?.note(at);
        dropWireTwins(list, at, index);
        return 'updated';
    }
    list.push(html);
    index?.note(list.length - 1);
    return 'appended';
}

/**
 * Take out any data line for the message the markup at `at` now shows.
 * @param {Array<string>} list - Mutated
 * @param {number} at - A rendered line
 * @param {LineIndex|null} index
 */
function dropWireTwins(list, at, index) {
    const id = extractStoredMessageId(list[at]);
    if (!id || isWireLine(list[at])) return;
    const twin = (i) => i !== at && isWireLine(list[i]) && extractStoredMessageId(list[i]) === id;
    if (index && !index.withId(id).some(twin)) return;
    let dropped = false;
    for (let i = list.length - 1; i >= 0; i -= 1) {
        if (!twin(i)) continue;
        list.splice(i, 1);
        dropped = true;
    }
    if (dropped) index?.rebuild();
}

/**
 * Drop every data line whose message a rendered line in the list already shows
 * (by id), and every later receipt of one data line.
 * @param {Array<string>} list - Not mutated
 * @returns {Array<string>} `list` itself when nothing was dropped
 */
function foldWireLines(list) {
    if (!list.some(isWireLine)) return list;
    const shown = new Set();
    for (const html of list) {
        if (isWireLine(html)) continue;
        const id = extractStoredMessageId(html);
        if (id) shown.add(id);
    }
    const seen = new Set();
    let dropped = false;
    const out = list.filter((html) => {
        if (!isWireLine(html)) return true;
        const id = extractStoredMessageId(html);
        if (!id || shown.has(id) || seen.has(id)) {
            dropped = true;
            return false;
        }
        seen.add(id);
        return true;
    });
    return dropped ? out : list;
}

/**
 * Merge one tab's list into another without losing either's order.
 *
 * Every line of `incoming` the base already holds is an anchor. A line the base
 * lacks goes just before the next anchor after it — so an old line another tab
 * has since trimmed goes back to the front, where the cap takes it again, and a
 * line between two shared ones stays between them — or, with no anchor after
 * it, at the end: after whatever another tab wrote meanwhile, which is the
 * order the writes landed in. With no anchor at all the lists are disjoint, and
 * `incomingNewer` decides which goes first. Duplicates fold as
 * {@link mergeMessage} folds them. The result is then put in send order by
 * {@link orderByStamp}, with that merged order as the tie-break and for lines
 * whose stamp cannot be read.
 *
 * @param {Array<string>} base - Not mutated
 * @param {Array<string>} incoming - Not mutated
 * @param {boolean} [incomingNewer=true] - Order for two lists that share no line
 * @returns {Array<string>} A fresh list
 */
export function mergeLists(base, incoming, incomingNewer = true) {
    const out = [];
    const index = new Map();
    // A message's two forms (a data line and its rendered markup) share the game's id, not their text. Only
    // the two forms are paired by it: two rendered lines are two lines unless their text agrees, since an id
    // a content match put on markup can be wrong, and pairing two markups by it would drop a real line.
    const idIndex = { wire: new Map(), markup: new Map() };
    for (const html of base || []) {
        if (typeof html !== 'string') continue;
        const identity = messageIdentity(html);
        if (identity && index.has(identity)) {
            // A second receipt of a data line: the one kept takes the sender's look if only this one has it
            out[index.get(identity)] = withWireLookFrom(out[index.get(identity)], html);
            continue;
        }
        if (identity) index.set(identity, out.length);
        const id = extractStoredMessageId(html);
        const byForm = isWireLine(html) ? idIndex.wire : idIndex.markup;
        if (id && !byForm.has(id)) byForm.set(id, out.length);
        out.push(html);
    }

    const before = new Map();
    const added = new Set();
    /** Later receipts of a data line only `incoming` holds, by identity: the look they carry is filled in below */
    const laterCopies = new Map();
    let waiting = [];
    let anchored = false;
    for (const html of incoming || []) {
        if (typeof html !== 'string' || !html) continue;
        const identity = messageIdentity(html);
        let at = identity ? index.get(identity) : undefined;
        if (at === undefined) {
            const id = extractStoredMessageId(html);
            if (id) at = (isWireLine(html) ? idIndex.markup : idIndex.wire).get(id);
        }
        if (at !== undefined) {
            anchored = true;
            if (waiting.length) {
                before.set(at, [...(before.get(at) || []), ...waiting]);
                waiting = [];
            }
            out[at] = preferredForm(out[at], html);
            continue;
        }
        if (identity) {
            if (added.has(identity)) {
                if (isWireLine(html)) laterCopies.set(identity, [...(laterCopies.get(identity) || []), html]);
                continue;
            }
            added.add(identity);
        }
        waiting.push(html);
    }

    let merged = [];
    if (!anchored && !incomingNewer) merged.push(...waiting);
    out.forEach((html, i) => {
        if (before.has(i)) merged.push(...before.get(i));
        merged.push(html);
    });
    if (anchored || incomingNewer) merged.push(...waiting);
    if (laterCopies.size) {
        merged = merged.map((html) => {
            const copies = isWireLine(html) ? laterCopies.get(messageIdentity(html)) : null;
            return copies ? copies.reduce(withWireLookFrom, html) : html;
        });
    }
    // Anchors keep each side's order, not the two sides' order against each other: a line only one side holds
    // lands after every line the base holds before the next anchor, newer or not. The stamps settle that.
    return settleForms(orderByStamp(merged));
}

/**
 * A merged list with each message in one form: data lines a rendered line in
 * the list already shows are dropped (by id, then, for markup with no id, by
 * what it says, through {@link mergeMessage}). The lists merged may each hold
 * one form of a message the other holds in the other form, and anchors only
 * pair lines whose text or id agree.
 * @param {Array<string>} list - In send order; not mutated
 * @returns {Array<string>}
 */
function settleForms(list) {
    const folded = foldWireLines(list);
    if (!folded.some(isWireLine)) return folded;
    if (!folded.some((html) => !isWireLine(html) && !extractStoredMessageId(html))) return folded;
    // In list order, so whichever form comes first keeps the place: a later rendered line takes its data
    // line's place, a later data line folds into the markup before it.
    return mergeMessages([], folded);
}

/**
 * Which of two copies of one message a merge keeps: rendered markup over a data
 * line, then (as before data lines) a copy carrying the game's id over one
 * without, then the incoming copy.
 * @param {string} held
 * @param {string} incoming
 * @returns {string}
 */
function preferredForm(held, incoming) {
    if (held === incoming) return held;
    if (isWireLine(incoming) && !isWireLine(held)) return withMessageId(held, extractStoredMessageId(incoming));
    if (isWireLine(held) && !isWireLine(incoming)) return withMessageId(incoming, extractStoredMessageId(held));
    if (extractStoredMessageId(held) && !extractStoredMessageId(incoming)) return held;
    // Two data lines of one message: the incoming one, with the sender's look the held one carries if it lacks it
    return withWireLookFrom(incoming, held);
}

/** Message ids a shared record remembers as deleted, newest last. */
const MAX_TOMBSTONES = 500;

/** The last time {@link decisionTime} handed out. */
let lastDecisionTime = 0;

/**
 * The time a moderation event arrived, for ordering it against others.
 *
 * Wall-clock milliseconds, so game tabs on one machine compare, but never
 * repeated within one page: a deletion and its undelete arriving in the same
 * millisecond still read in the order they came.
 * @returns {number}
 */
function decisionTime() {
    lastDecisionTime = Math.max(Date.now(), lastDecisionTime + 1);
    return lastDecisionTime;
}

/**
 * Whether one moderation decision supersedes another for the same id: the later
 * one, and at the same instant the deletion.
 * @param {{deleted: boolean, at: number}} a
 * @param {{deleted: boolean, at: number}} b
 * @returns {boolean}
 */
function newerDecision(a, b) {
    return a.at > b.at || (a.at === b.at && a.deleted && !b.deleted);
}

/**
 * The deletion tombstones a stored record carries.
 * @param {*} record
 * @returns {Array<string>}
 */
function tombstonesFrom(record) {
    const stored = record && record.v === RECORD_VERSION && Array.isArray(record.deleted) ? record.deleted : [];
    return stored.filter((id) => typeof id === 'string' && id);
}

/**
 * Two tombstone lists as one, oldest dropped past {@link MAX_TOMBSTONES}.
 * @param {Array<string>} a
 * @param {Array<string>} b
 * @returns {Array<string>}
 */
function unionTombstones(a, b) {
    const seen = new Set();
    const out = [];
    for (const id of [...(a || []), ...(b || [])]) {
        if (typeof id !== 'string' || !id || seen.has(id)) continue;
        seen.add(id);
        out.push(id);
    }
    return out.slice(-MAX_TOMBSTONES);
}

/**
 * When each id's newest moderation decision was taken, as a stored record holds it.
 * @param {*} record
 * @returns {Record<string, number>}
 */
function decidedAtFrom(record) {
    const stored =
        record && record.v === RECORD_VERSION && record.decidedAt && typeof record.decidedAt === 'object'
            ? record.decidedAt
            : {};
    const out = {};
    for (const [id, at] of Object.entries(stored)) {
        if (id && typeof at === 'number' && Number.isFinite(at)) out[id] = at;
    }
    return out;
}

/**
 * Apply moderation decisions to a record's tombstones, the newest decision per id winning.
 *
 * Every decision carries the time the game tab saw its event, and the record
 * keeps the time of the newest one it applied per id (`decidedAt`). A decision
 * older than that is ignored: a game tab that missed a later undelete cannot
 * put back an old deletion, and one that missed a later deletion cannot undo it
 * with an old undelete. At the same instant a deletion wins. A tombstone stored
 * with no time (a record written before the times were kept) counts as time 0.
 *
 * Undeletes keep their time too, up to {@link MAX_TOMBSTONES} of the newest, so
 * an old deletion still loses to them once their tombstone is gone.
 *
 * @param {Array<string>} storedDeleted - The record's tombstones, oldest first
 * @param {Record<string, number>} storedAt - The record's `decidedAt`
 * @param {Array<{id: string, deleted: boolean, at: number}>} [decisions]
 * @returns {{deleted: Array<string>, decidedAt: Record<string, number>}}
 */
export function applyDecisions(storedDeleted, storedAt, decisions) {
    const decidedAt = { ...storedAt };
    const deleted = new Set(storedDeleted);
    const ordered = (decisions || [])
        .filter((d) => d && typeof d.id === 'string' && d.id && typeof d.at === 'number' && Number.isFinite(d.at))
        .sort((a, b) => a.at - b.at || Number(a.deleted) - Number(b.deleted));
    for (const decision of ordered) {
        const prior = decidedAt[decision.id] ?? (deleted.has(decision.id) ? 0 : -Infinity);
        if (decision.at < prior || (decision.at === prior && !decision.deleted)) continue;
        decidedAt[decision.id] = decision.at;
        // Re-added at the end: the newest tombstone is the last the cap drops.
        deleted.delete(decision.id);
        if (decision.deleted) deleted.add(decision.id);
    }
    const kept = [...deleted].slice(-MAX_TOMBSTONES);
    const undone = Object.entries(decidedAt)
        .filter(([id]) => !deleted.has(id))
        .sort((a, b) => b[1] - a[1])
        .slice(0, MAX_TOMBSTONES);
    const out = {};
    for (const id of kept) if (decidedAt[id] !== undefined) out[id] = decidedAt[id];
    for (const [id, at] of undone) out[id] = at;
    return { deleted: kept, decidedAt: out };
}

/**
 * Remove every message a tombstone names, in place.
 * @param {Record<string, Array<string>>} tabs - Mutated
 * @param {Set<string>} deleted
 */
function dropDeleted(tabs, deleted) {
    if (!deleted.size) return;
    for (const [key, list] of Object.entries(tabs)) {
        const kept = list.filter((html) => !deleted.has(extractStoredMessageId(html)));
        if (kept.length) tabs[key] = kept;
        else delete tabs[key];
    }
}

/**
 * A shared record with one writer's lines merged in: what `storage.update`
 * writes, computed from what the transaction read.
 *
 * Live counts take the larger of the stored and the incoming figure. Several
 * game tabs show the same channel, and the game keeps about the same backlog in
 * each; the larger one never trims history a tab still needs, and the figure is
 * bounded by {@link MAX_LIVE_ALLOWANCE} whatever it says.
 *
 * `at` remembers, per tab, the newest time a writer merged into it. It is only
 * consulted for two lists that share no line (see {@link mergeLists}): a
 * character's record from last week merged in after this week's lines goes
 * first, not last.
 *
 * Deletions and undeletes arrive as `decisions`, each with the time its event
 * was seen; see {@link applyDecisions} for how a stale one is kept from
 * overriding a newer one.
 *
 * @param {*} stored - The record as read, or undefined
 * @param {{tabs: Record<string, Array<string>>, live?: Record<string, number>,
 *   decisions?: Array<{id: string, deleted: boolean, at: number}>, at: number}} incoming
 * @param {number} perTab - Message cap per tab
 * @returns {{v: number, savedAt: number, tabs: Record<string, Array<string>>, live: Record<string, number>,
 *   deleted: Array<string>, decidedAt: Record<string, number>, at: Record<string, number>}}
 */
export function mergeSharedRecord(stored, incoming, perTab = MAX_MESSAGES_PER_TAB, maxTotal = MAX_TOTAL_CHARS) {
    const live = liveFromRecord(stored);
    for (const [key, count] of Object.entries(incoming.live || {})) {
        if (typeof count === 'number' && Number.isFinite(count)) live[key] = Math.max(live[key] ?? 0, clampLive(count));
    }
    const tabs = tabsFromRecord(stored, perTab, live, maxTotal);

    const storedAt =
        stored && stored.v === RECORD_VERSION && stored.at && typeof stored.at === 'object' ? stored.at : {};
    const at = {};
    for (const [key, value] of Object.entries(storedAt)) {
        if (typeof value === 'number' && Number.isFinite(value)) at[key] = value;
    }
    const incomingAt = Number(incoming.at) || 0;
    for (const [key, list] of Object.entries(incoming.tabs || {})) {
        if (!String(key).startsWith(TAB_KEY_PREFIX) || !Array.isArray(list)) continue;
        tabs[key] = mergeLists(tabs[key] || [], list, incomingAt >= (at[key] ?? 0));
        at[key] = Math.max(at[key] ?? 0, incomingAt);
        if (!tabs[key].length) delete tabs[key];
    }

    // An undelete takes its id back out: the line may be recorded again.
    const { deleted, decidedAt } = applyDecisions(
        unionTombstones(tombstonesFrom(stored), []),
        decidedAtFrom(stored),
        incoming.decisions
    );
    dropDeleted(tabs, new Set(deleted));
    applyCaps(tabs, perTab, live, maxTotal);

    const keptAt = {};
    for (const key of Object.keys(tabs)) if (at[key] !== undefined) keptAt[key] = at[key];
    const disk = splitForDisk(tabs);
    return {
        v: RECORD_VERSION,
        savedAt: Date.now(),
        tabs: disk.tabs,
        ...(disk.wire ? { wire: disk.wire } : {}),
        live: liveForRecord(live, tabs),
        deleted,
        decidedAt,
        at: keptAt,
    };
}

/**
 * Whether a tab keeps a message in its data-line form when it renders, instead
 * of replacing it with the rendered markup.
 *
 * Only where every build that may read the record (3.95.0 on, a rollback
 * included) restores a data line: a tab keyed by its channel (`tab2:ch:`),
 * which is where those builds look for one. Except Whisper: those builds
 * refuse a whisper data line and drop it on their next write, so a rendered
 * whisper stays markup. A message rendered before its data
 * line arrived stays markup too; nothing is converted on a guess.
 * @param {string} tabKey
 * @returns {boolean}
 */
function keepsDataForm(tabKey) {
    const prefix = `${TAB_KEY_PREFIX}ch:`;
    const key = String(tabKey || '');
    return key.startsWith(prefix) && key.slice(prefix.length) !== WHISPER_CHANNEL;
}

/**
 * A stored record's tombstones and undeletes as decisions another record can
 * apply: a tombstone with no time counts as time 0, as {@link applyDecisions}
 * reads one.
 * @param {*} record
 * @returns {Array<{id: string, deleted: boolean, at: number}>}
 */
function decisionsFromRecord(record) {
    const decidedAt = decidedAtFrom(record);
    const deleted = tombstonesFrom(record);
    const tombstoned = new Set(deleted);
    const out = deleted.map((id) => ({ id, deleted: true, at: decidedAt[id] ?? 0 }));
    for (const [id, at] of Object.entries(decidedAt)) {
        if (!tombstoned.has(id)) out.push({ id, deleted: false, at });
    }
    return out;
}

/**
 * The pre-split public record cut down to what a build from before the split
 * needs to show some history: each tab's newest lines, the tombstones, marked
 * `split`. See {@link ChatHistoryPersistence#_migratePublic}.
 * @param {*} stored - The record as the transaction read it
 * @returns {object}
 */
function slimPublicRecord(stored) {
    const tabs = tabsFromRecord(stored, MAX_MESSAGES_PER_TAB, liveFromRecord(stored), LEGACY_PUBLIC_MAX_CHARS);
    for (const [tabKey, list] of Object.entries(tabs)) {
        if (list.length > SLIM_PUBLIC_LINES_PER_TAB) tabs[tabKey] = list.slice(-SLIM_PUBLIC_LINES_PER_TAB);
    }
    let total = Object.values(tabs).reduce((sum, list) => sum + list.reduce((n, line) => n + line.length, 0), 0);
    let guard = 0;
    while (total > SLIM_PUBLIC_MAX_CHARS && guard++ < 100000) {
        let biggest = null;
        for (const [tabKey, list] of Object.entries(tabs)) {
            if (list.length && (biggest === null || list.length > tabs[biggest].length)) biggest = tabKey;
        }
        if (biggest === null) break;
        total -= tabs[biggest].shift().length;
        if (!tabs[biggest].length) delete tabs[biggest];
    }
    const disk = splitForDisk(tabs);
    const storedAt = stored.at && typeof stored.at === 'object' ? stored.at : {};
    const at = {};
    for (const tabKey of Object.keys(tabs)) if (typeof storedAt[tabKey] === 'number') at[tabKey] = storedAt[tabKey];
    return {
        v: RECORD_VERSION,
        savedAt: Date.now(),
        split: true,
        tabs: disk.tabs,
        ...(disk.wire ? { wire: disk.wire } : {}),
        live: liveForRecord(liveFromRecord(stored), tabs),
        deleted: tombstonesFrom(stored),
        decidedAt: decidedAtFrom(stored),
        at,
    };
}

/**
 * Read-merge-write a shared record in one transaction.
 *
 * The call into storage is made before this function's first `await`, so a
 * page-close listener that calls it still opens its transaction in time. A
 * storage without `update` (a test double) gets a read and a write instead —
 * not atomic across tabs, and nothing the real storage does.
 *
 * @param {string} key
 * @param {(current: *) => *} mutate - Synchronous; the value to write
 * @returns {Promise<{written: boolean, value: *}|null>} What is stored, or null when nothing could be
 */
async function updateRecord(key, mutate) {
    if (typeof storage.update === 'function') {
        try {
            return await storage.update(key, mutate, CHAT_HISTORY_STORE);
        } catch (error) {
            console.error('[ChatHistoryPersistence] Could not update a shared chat history record:', error);
            return null;
        }
    }
    const read = await readStoredRecord(key);
    if (!read.ok) return null;
    try {
        const value = mutate(read.record ?? undefined);
        if (value === undefined) return { written: false, value: read.record };
        return (await storage.set(key, value, CHAT_HISTORY_STORE, true)) === true ? { written: true, value } : null;
    } catch (error) {
        console.error('[ChatHistoryPersistence] Could not update a shared chat history record:', error);
        return null;
    }
}

/**
 * The record every public channel shared before each channel had its own: what
 * builds before the split read and write. A new build reads it once to fold it
 * into the per-channel records and then leaves a slim copy behind for those
 * builds; see {@link ChatHistoryPersistence#_migratePublic}.
 */
export const PUBLIC_RECORD_KEY = `${CHAT_HISTORY_KEY_BASE}_public`;

/** The game's channel hrid prefix. */
const CHANNEL_HRID_PREFIX = '/chat_channel_types/';

/**
 * The record of one public channel, named by the game's channel hrid (never by
 * the tab's label, which is in the player's language): every character on this
 * browser profile that shows the channel shares it.
 * @param {string} chan - `/chat_channel_types/<name>`
 * @returns {string|null} Null for something that is not a channel hrid
 */
export function publicRecordKey(chan) {
    if (typeof chan !== 'string' || !chan.startsWith(CHANNEL_HRID_PREFIX)) return null;
    const name = chan.slice(CHANNEL_HRID_PREFIX.length);
    return /^[a-z0-9_]+$/.test(name) ? `${CHAT_HISTORY_KEY_BASE}_public_${name}` : null;
}

/**
 * Whether a record key is one public channel's record.
 * @param {string} key
 * @returns {boolean}
 */
export function isPublicChannelKey(key) {
    return typeof key === 'string' && key.startsWith(`${CHAT_HISTORY_KEY_BASE}_public_`);
}

/**
 * How many of each tab's newest lines the slim legacy record keeps for builds
 * before the split, and the most characters it may hold in all.
 */
const SLIM_PUBLIC_LINES_PER_TAB = 50;
const SLIM_PUBLIC_MAX_CHARS = 150 * 1024;

/**
 * The record of one guild's chat.
 * @param {string|number} guildId
 * @returns {string}
 */
export function guildRecordKey(guildId) {
    return `${CHAT_HISTORY_KEY_BASE}_guild_${guildId}`;
}

/**
 * The total ceiling of the record a key names: a public channel's or a guild's
 * record {@link SHARED_MAX_TOTAL_CHARS}, a character's {@link MAX_TOTAL_CHARS}.
 * @param {string} key - Record key
 * @returns {number}
 */
export function budgetFor(key) {
    if (isPublicChannelKey(key) || String(key).startsWith(`${CHAT_HISTORY_KEY_BASE}_guild_`)) {
        return SHARED_MAX_TOTAL_CHARS;
    }
    return MAX_TOTAL_CHARS;
}

/** The game's guild channel. */
const GUILD_CHANNEL = '/chat_channel_types/guild';

/**
 * Channels every character sees the same lines in. Party, Whisper and Moderator
 * are not here: Party and Whisper are the character's own, and Moderator is not
 * known well enough to share — kept per character until it is. `global` is not a
 * channel the game has (the shared room is `general`); it stays only so a record
 * already keyed by it is still read as public, never migrated or deleted.
 */
const PUBLIC_CHANNELS = new Set(
    [
        'general',
        'global',
        'trade',
        'beginner',
        'recruit',
        'help',
        'ironcow',
        'english',
        'chinese',
        'russian',
        'korean',
        'japanese',
        'portuguese',
        'spanish',
        'french',
        'german',
        'vietnamese',
    ].map((name) => `/chat_channel_types/${name}`)
);

/**
 * Which kind of record a tab's history belongs in.
 *
 * Only a `tab2:ch:` key is shared: its channel was named by the tab's
 * `data-mention-channel`, which `chatTabKey` trusts only when no other tab in
 * the strip carries the same one. A `tab2:name:` key is just the button's text,
 * which a whisper with a player called `Help`, `Trade` or `Guild` reads the same
 * as the channel, so it stays with the character: sharing it would put a
 * private conversation in every character's tab, or every guildmate's. The
 * cost is that a public room named only by its text (the language rooms, Help,
 * and every tab while the mention tracker is off) is kept per character, as all
 * history was before the shared records.
 *
 * @param {string} tabKey - From `chatTabKey`
 * @returns {'public'|'guild'|'character'}
 */
export function tabScope(tabKey) {
    const key = String(tabKey || '');
    const channelPrefix = `${TAB_KEY_PREFIX}ch:`;
    if (!key.startsWith(channelPrefix)) return 'character';
    const channel = key.slice(channelPrefix.length);
    if (channel === GUILD_CHANNEL) return 'guild';
    return PUBLIC_CHANNELS.has(channel) ? 'public' : 'character';
}

/** Every public channel's record key; what a load reads. */
const PUBLIC_CHANNEL_KEYS = [...PUBLIC_CHANNELS].map((chan) => publicRecordKey(chan));

/**
 * The logged-in character's guild id, or null when it is not known.
 *
 * Read from `init_character_data` as the data manager holds it: the character's
 * own `guildCharacterMap` row (the same `guildID` the guild XP tracker keys its
 * records by), then `guild.id`. A `characterData` belonging to someone else —
 * it is replaced after `character_switched` fires — answers null rather than
 * the departing character's guild.
 *
 * @returns {string|null}
 */
export function currentGuildId() {
    try {
        const characterId = dataManager.getCurrentCharacterId?.();
        const data = dataManager.characterData;
        if (!characterId || !data) return null;
        const owner = data.character?.id;
        if (owner != null && String(owner) !== String(characterId)) return null;
        const guildId = data.guildCharacterMap?.[characterId]?.guildID ?? data.guild?.id ?? null;
        return guildId == null || guildId === '' ? null : String(guildId);
    } catch {
        return null;
    }
}

/**
 * Where each record a session reads and writes lives. Fixed when the session's
 * read starts, so a write after a character switch still names the character
 * it was recorded for.
 * @typedef {{charKey: string, guildKey: string|null}} RecordContext
 */

/**
 * The record a tab's history is written to.
 * @param {string} tabKey
 * @param {RecordContext} context
 * @returns {string}
 */
export function recordKeyFor(tabKey, context) {
    const scope = tabScope(tabKey);
    if (scope === 'public') return publicRecordKey(String(tabKey).slice(`${TAB_KEY_PREFIX}ch:`.length));
    if (scope === 'guild' && context.guildKey) return context.guildKey;
    return context.charKey;
}

/**
 * Split a `{tabKey: [html]}` map by the record each tab is written to.
 * @param {Record<string, Array<string>>} tabs - Lists are shared, not copied
 * @param {RecordContext} context
 * @returns {Record<string, Record<string, Array<string>>>}
 */
function groupByRecord(tabs, context) {
    const groups = {};
    for (const [tabKey, list] of Object.entries(tabs || {})) {
        const key = recordKeyFor(tabKey, context);
        if (!groups[key]) groups[key] = {};
        groups[key][tabKey] = list;
    }
    return groups;
}

/**
 * The legacy lines a character's own record holds back: public and Guild tabs
 * written before the shared records existed, which are never merged into one;
 * see {@link ChatHistoryPersistence#load}. Reads `legacy`, and `guildLegacy`
 * (the same thing, from an earlier revision of this change that held only Guild).
 * @param {*} record - The character's record as read
 * @param {number} perTab - Message cap per tab
 * @returns {Record<string, Array<string>>}
 */
function legacyFrom(record, perTab) {
    if (!record || record.v !== RECORD_VERSION) return {};
    const held = {};
    for (const [field, wire] of [
        [record.legacy, record.legacyWire],
        [record.guildLegacy, null],
    ]) {
        if (!field || typeof field !== 'object') continue;
        const view = { v: RECORD_VERSION, tabs: field, ...(wire ? { wire } : {}) };
        for (const [tabKey, list] of Object.entries(tabsFromRecord(view, perTab, {}))) {
            if (tabScope(tabKey) === 'character' || !list.length) continue;
            held[tabKey] = mergeLists(held[tabKey] || [], list, true);
        }
    }
    return held;
}

/**
 * How long, after a Guild pane drops its whole backlog, lines are held back
 * until the roster names the guild; see {@link ChatHistoryPersistence#beginGuildTransition}.
 * Well past the gap between the game's re-render and its roster message (both
 * come from the same server update), short enough that a re-render that was no
 * guild change at all (a reconnect) delays nothing noticeable.
 */
const GUILD_QUARANTINE_MS = 15000;

/**
 * Wait for a promise to settle, whichever way, without letting it throw here.
 * @param {Promise<*>|null} promise
 * @returns {Promise<void>}
 */
async function settleQuietly(promise) {
    if (!promise) return;
    try {
        await promise;
    } catch {
        // Its own caller reports it; a reader only needs it to have finished.
    }
}

/**
 * Read the stored record, telling "nothing stored" apart from "could not read".
 *
 * `storage.get` answers a failed request, an aborted transaction and a missing
 * connection with its default, which is exactly what "nothing stored" looks
 * like — and a writer that takes one for the other replaces the history with
 * whatever it holds. `storage.tryGet` answers those with `null`; so does a
 * read that throws here.
 *
 * @param {string} key - The character's record key
 * @returns {Promise<{ok: boolean, record: *}>} `ok` false when the read cannot be trusted
 */
async function readStoredRecord(key) {
    try {
        const read = await storage.tryGet(key, CHAT_HISTORY_STORE);
        if (!read) return { ok: false, record: null };
        return { ok: true, record: read.found ? read.value : null };
    } catch (error) {
        console.error('[ChatHistoryPersistence] Could not read stored chat history:', error);
        return { ok: false, record: null };
    }
}

/**
 * `readStoredRecord` for several keys of the store on one readonly transaction.
 *
 * The caller treats any unreadable record as the whole read not having been made, which is exactly
 * the all-or-nothing answer of `tryGetMany`; every entry then comes back `ok: false`, as a failed single read does.
 *
 * @param {Array<string>} keys - Record keys
 * @returns {Promise<Array<{ok: boolean, record: *}>>} One read per key, in order
 */
async function readStoredRecords(keys) {
    try {
        const reads = await storage.tryGetMany(keys, CHAT_HISTORY_STORE);
        if (!reads) return keys.map(() => ({ ok: false, record: null }));
        return keys.map((key) => {
            const read = reads.get(key);
            if (!read) return { ok: false, record: null };
            return { ok: true, record: read.found ? read.value : null };
        });
    } catch (error) {
        console.error('[ChatHistoryPersistence] Could not read stored chat history:', error);
        return keys.map(() => ({ ok: false, record: null }));
    }
}

/**
 * The tabs of a stored record this build can use, or an empty map.
 * @param {*} record - Whatever the read returned
 * @param {number} perTab - Message cap per tab
 * @param {Record<string, number>} live - Live lines per tab key
 * @returns {Record<string, Array<string>>}
 */
function tabsFromRecord(record, perTab, live, maxTotal = MAX_TOTAL_CHARS) {
    // A record from a version we do not understand is discarded rather than
    // half-read; the cost is one session's history.
    const stored = record && record.v === RECORD_VERSION && record.tabs ? record.tabs : {};
    const tabs = dropForeignKeys(stored);
    // Data lines are kept beside the markup on disk (see "Lines no pane rendered") and rejoin it here at the
    // place each was written from; a data line whose message was rendered since folds into that markup.
    const wire = wireFrom(record);
    for (const key of Object.keys(wire)) {
        if (!Array.isArray(tabs[key])) tabs[key] = [];
    }
    // Builds before rank badges were left out of the identity stored one line
    // up to once per badge state it was seen in. Folded here, those copies stop
    // rendering twice and stop holding the cap against older history.
    for (const [key, list] of Object.entries(tabs)) {
        if (!Array.isArray(list)) continue;
        const lines = joinForms(list, wire[key]).filter((html) => typeof html === 'string');
        const unique = mergeMessages([], lines);
        // Those copies, and merges before this build ordered by stamp, also left lines out of send order; read
        // back in order here, a record heals on its next write.
        tabs[key] = orderByStamp(unique);
    }
    return applyCaps(tabs, perTab, live, maxTotal);
}

/**
 * The data lines a stored record keeps beside its markup, as in-memory lines per tab.
 * @param {*} record - Whatever the read returned
 * Each comes with `at`, how many of its tab's markup lines were before it when
 * it was written: a stamp the game draws without a date cannot place a data
 * line among the markup again, so the place is kept.
 * @param {*} record - Whatever the read returned
 * @param {string} [field='wire'] - `wire`, or `legacyWire` for the legacy lines
 * @returns {Record<string, Array<{line: string, at: number|null}>>}
 */
function wireFrom(record, field = 'wire') {
    const stored = record && record.v === RECORD_VERSION ? record[field] : null;
    if (!stored || typeof stored !== 'object') return {};
    const out = {};
    const channelPrefix = `${TAB_KEY_PREFIX}ch:`;
    for (const [key, list] of Object.entries(dropForeignKeys(stored))) {
        // A data line lives only under its own channel's key; one filed anywhere else is not trusted.
        if (!Array.isArray(list) || !key.startsWith(channelPrefix)) continue;
        const chan = key.slice(channelPrefix.length);
        const items = [];
        for (const entry of list) {
            const line = wireLineFromStored(entry);
            if (!line || wireEntryOf(line)?.chan !== chan) continue;
            const at = Number.isInteger(entry.at) && entry.at >= 0 ? entry.at : null;
            items.push({ line, at });
        }
        if (items.length) out[key] = items;
    }
    return out;
}

/**
 * A tab's markup with its data lines put back where they were written, each
 * before the markup line it preceded; one with no place, or a place past the
 * end, goes last.
 * @param {Array<string>} markup - Not mutated
 * @param {Array<{line: string, at: number|null}>} [items]
 * @returns {Array<string>}
 */
function joinForms(markup, items) {
    if (!items || !items.length) return markup;
    const before = new Map();
    const after = [];
    for (const { line, at } of items) {
        if (at === null || at >= markup.length) {
            after.push(line);
            continue;
        }
        if (!before.has(at)) before.set(at, []);
        before.get(at).push(line);
    }
    const out = [];
    markup.forEach((html, i) => {
        if (before.has(i)) out.push(...before.get(i));
        out.push(html);
    });
    out.push(...after);
    return out;
}

/**
 * A `{tabKey: [line]}` map in its on-disk form: the markup under `tabs`, the
 * data lines as plain objects under `wire`. Never puts a data line in `tabs`,
 * which an older build would parse as markup.
 * @param {Record<string, Array<string>>} tabs - Not mutated
 * @returns {{tabs: Record<string, Array<string>>, wire: Record<string, Array<object>>|null}}
 */
function splitForDisk(tabs) {
    const markup = {};
    const wire = {};
    for (const [key, list] of Object.entries(tabs || {})) {
        if (!Array.isArray(list)) continue;
        for (const line of list) {
            if (typeof line !== 'string' || !line) continue;
            if (isWireLine(line)) {
                const entry = wireEntryOf(line);
                // Its place among the markup, which is all a dateless stamp leaves to order it by; see `wireFrom`.
                if (entry) (wire[key] = wire[key] || []).push({ ...entry, at: (markup[key] || []).length });
                continue;
            }
            (markup[key] = markup[key] || []).push(line);
        }
    }
    return { tabs: markup, wire: Object.keys(wire).length ? wire : null };
}

/**
 * The live counts to write beside a record: only for tabs it holds.
 * @param {Record<string, number>} live
 * @param {Record<string, Array<string>>} tabs
 * @returns {Record<string, number>}
 */
function liveForRecord(live, tabs) {
    const out = {};
    for (const key of Object.keys(tabs)) {
        if (typeof live[key] === 'number') out[key] = live[key];
    }
    return out;
}

/**
 * The records of preserved chat — the character's own and the shared ones — and
 * the reads and writes over them.
 *
 * ## The working record is not the record until the first read has merged
 *
 * Messages are recorded as soon as they render, which is before the read of
 * what is already on disk comes back — the backlog a pane shows when its
 * handler attaches is recorded synchronously, and the read never is. Until
 * `load()` has folded that read in, {@link ChatHistoryPersistence#tabs} holds
 * only this session's lines, and writing it would replace the character's
 * whole record — every older message and every other tab — with them. So
 * nothing writes `tabs` as the record until `loaded` is set:
 *
 * - the coalescing timer does nothing, and `load()` schedules the write once it
 *   has merged;
 * - an explicit flush (disable, character switch, page hide, socket close)
 *   reads the record itself, merges a copy of what this session recorded into
 *   it, and writes that — see {@link ChatHistoryPersistence#_mergeIntoStored};
 * - a read that fails, is unreadable (`storage.tryGet` answering null) or never
 *   returns means nothing is written at all. What
 *   this session recorded stays in memory, where a later successful read
 *   still merges it; it is lost only if the page ends first, and the record on
 *   disk is untouched either way.
 */
class ChatHistoryPersistence {
    constructor() {
        /** @type {Record<string, Array<string>>|null} Working record, null until loaded or first recorded */
        this.tabs = null;
        /** @type {Record<string, Array<string>>|null} What the last read found on disk; what a restore renders */
        this.snapshot = null;
        this.enabled = false;
        this.writeTimer = null;
        /** When the pending write timer fires; see {@link ChatHistoryPersistence#_scheduleWrite}. */
        this.writeDueAt = 0;
        this.loadPromise = null;
        /** @type {Set<() => void>} Called once per successful read; see {@link ChatHistoryPersistence#onLoaded} */
        this.loadListeners = new Set();
        /** Whether `tabs` has had the stored record merged into it; see the class doc. */
        this.loaded = false;
        /** Whether `tabs` holds something no write has been issued for yet. */
        this.dirty = false;
        /**
         * The last session's final write, while it is still landing. Survives
         * `reset()` on purpose: it is the next session's reads that wait on it.
         * @type {Promise<boolean>|null}
         */
        this.finalFlush = null;
        /**
         * How many lines each tab last showed live: the cap's allowance. Written
         * beside the record (`live`) so a tab that is not mounted next session
         * keeps what it had. Reported by the extender through
         * {@link ChatHistoryPersistence#setLiveCount}.
         * @type {Record<string, number>}
         */
        this.liveCounts = {};
        this.getMaxHistory = () => MAX_MESSAGES_PER_TAB;
        /** @type {RecordContext|null} Which records this session reads and writes; set when its read starts */
        this.context = null;
        /** @type {Set<string>} Tabs recorded into or purged since their record was last written */
        this.dirtyTabs = new Set();
        /**
         * Deletions and undeletes this session saw for the shared records that no
         * write has landed yet, per tab: the newest decision per id, with the time
         * its event arrived. See {@link applyDecisions}.
         * @type {Map<string, Map<string, {deleted: boolean, at: number}>>}
         */
        this.decisions = new Map();
        /**
         * Public and Guild lines from before the shared records: kept in the
         * character's own record (`legacy`) and shown only to that character,
         * ahead of the shared record's lines. Never in `tabs`, so no write puts
         * them in a shared record. Per tab, oldest first.
         * @type {Record<string, Array<string>>|null}
         */
        this.legacy = null;
        /**
         * Guild lines recorded since the Guild pane dropped its whole backlog and
         * before the roster said which guild that is: held here, out of the
         * working record, so a guild change cannot put the new guild's lines in
         * the old guild's write. See {@link ChatHistoryPersistence#beginGuildTransition}.
         * @type {{lines: Record<string, Array<string>>, timer: *}|null}
         */
        this.guildQuarantine = null;
        /**
         * A guild left mid-session: its lines and decisions, per record key, until
         * a write lands them there. See {@link ChatHistoryPersistence#noteGuildRoster}.
         * @type {Map<string, {tabs: Record<string, Array<string>>, live: Record<string, number>,
         *   decisions: Array<{id: string, deleted: boolean, at: number}>}>}
         */
        this.heldGuildWrites = new Map();
        /** @type {string|null} The guild the socket last named for this character, over `characterData`'s */
        this.guildOverride = null;
        /** @type {Record<string, number>} Live allowances the shared records hold, as last read or written */
        this.sharedLive = {};
        /**
         * Whether the socket has said which guild this session's Guild lines belong to since the last login
         * or reconnect: a login whose guild is this session's, or a roster naming the character's guild. Until
         * it has, Guild lines from the socket are held in {@link ChatHistoryPersistence#guildWireHold}.
         */
        this.guildConfirmed = false;
        /** Counts each login and roster that decided the guild; a quarantine checks none came since it began. */
        this.guildDecisions = 0;
        /** @type {Record<string, Array<string>>|null} Guild data lines held until the guild is confirmed */
        this.guildWireHold = null;
        /**
         * The writer locks and the hand-off channel for the shared records; see `chat-history-writer.js`.
         * @type {RecordWriters|null}
         */
        this.writers = null;
        /** What the page offers for coordinating writers; replaced by tests. */
        this.writerEnvironment = defaultWriterEnvironment;
        /**
         * Shared tabs whose lines this tab handed to another tab's writer and has not written itself, with when
         * the first of them was handed off.
         * @type {Map<string, number>}
         */
        this.unwritten = new Map();
        /** @type {Map<string, number>} When each dirty shared tab first had something to write */
        this.sharedDirtySince = new Map();
        /** Whether the next timer write is owed now (a lock was just granted) rather than coalescing */
        this.writeOwed = false;
        /** @type {Map<string, {failures: number, at: number}>} Shared records backing off after a failed write */
        this.sharedRetry = new Map();
        /** Whether the character's own record has something no landed write holds (set until the first read or write) */
        this.ownStale = true;
        /** @type {object|null} The own record's last write, while storage has not said it landed */
        this.ownWrite = null;
        /** @type {Promise<boolean>|null} The split of the pre-split public record this session started, if any */
        this.migration = null;
        /** Reads in a row that failed, and the earliest time a socket line may start another; see `_noteLoadFailed`. */
        this.loadFailures = 0;
        this.loadRetryAt = 0;
    }

    /**
     * Where this session's records are, as of now.
     * @returns {RecordContext}
     */
    _contextNow() {
        const guildId = this.guildOverride ?? currentGuildId();
        return {
            charKey: characterKey(CHAT_HISTORY_KEY_BASE),
            guildKey: guildId ? guildRecordKey(guildId) : null,
        };
    }

    /**
     * Apply the caps to the working record one record's tabs at a time: the
     * total is a per-record budget, and the working record holds several.
     */
    _capMemory() {
        if (!this.tabs) return;
        const context = this.context || this._contextNow();
        const perTab = this.getMaxHistory();
        // A shared tab's record keeps the larger allowance of the game tabs showing
        // it; the working record keeps the same, or a tab switch would restore
        // fewer lines than are stored.
        const live = { ...this.liveCounts };
        for (const [tabKey, count] of Object.entries(this.sharedLive)) {
            live[tabKey] = Math.max(live[tabKey] ?? 0, count);
        }
        for (const [recordKey, group] of Object.entries(groupByRecord(this.tabs, context))) {
            const keys = Object.keys(group);
            applyCaps(group, perTab, live, budgetFor(recordKey));
            for (const key of keys) {
                if (group[key]) this.tabs[key] = group[key];
                else delete this.tabs[key];
            }
        }
        this._capLegacy(live, perTab);
    }

    /**
     * Age the legacy lines out. They count against the same caps as the lines
     * that replace them: per tab, the lines the shared tab holds plus the legacy
     * ones may not exceed what the per-tab cap allows (oldest go first, and the
     * legacy ones are the oldest), and the character record's total budget is
     * shared between its own tabs and the legacy ones. A tab whose shared record
     * holds the whole allowance has no legacy lines left. Called from every cap
     * and once after the first read; changes reach disk with the next write of
     * the character's record, which is written whole.
     * @param {Record<string, number>} [liveCounts] - Live lines per tab, as {@link _capMemory} works them out
     * @param {number} [perTab] - Message cap per tab
     */
    _capLegacy(liveCounts = this.liveCounts, perTab = this.getMaxHistory()) {
        if (!this.legacy || !this.tabs) return;
        const identityOf = (html) => messageIdentity(html) ?? html;
        for (const [tabKey, held] of Object.entries(this.legacy)) {
            const merged = mergeLists(held, this.tabs[tabKey] || [], true);
            const live = { ...liveCounts };
            const sharedLive = this.sharedLive[tabKey];
            if (typeof sharedLive === 'number') live[tabKey] = Math.max(live[tabKey] ?? 0, sharedLive);
            applyCaps({ [tabKey]: merged }, perTab, live);
            const kept = new Set(merged.map(identityOf));
            const survivors = held.filter((html) => kept.has(identityOf(html)));
            if (survivors.length === held.length) continue;
            if (survivors.length) this.legacy[tabKey] = survivors;
            else delete this.legacy[tabKey];
        }
        // The character record's budget: its own tabs first, the oldest legacy lines giving way.
        const context = this.context || this._contextNow();
        const own = groupByRecord(this.tabs, context)[context.charKey] || {};
        let total = 0;
        let markupChars = 0;
        for (const list of [...Object.values(own), ...Object.values(this.legacy)]) {
            for (const html of list) {
                total += html.length;
                if (!isWireLine(html)) markupChars += html.length;
            }
        }
        const ceiling = gradualCeiling(MAX_TOTAL_CHARS, markupChars);
        let guard = 0;
        while (total > ceiling && Object.keys(this.legacy).length && guard++ < 100000) {
            let biggestKey = null;
            let biggestSize = -1;
            for (const [key, list] of Object.entries(this.legacy)) {
                const size = list.reduce((n, html) => n + html.length, 0);
                if (size > biggestSize) {
                    biggestSize = size;
                    biggestKey = key;
                }
            }
            total -= this.legacy[biggestKey].shift().length;
            if (!this.legacy[biggestKey].length) delete this.legacy[biggestKey];
        }
        if (!Object.keys(this.legacy).length) this.legacy = null;
    }

    /**
     * Learn the character's guild from a `guild_characters_updated` roster.
     *
     * `characterData` is the login's copy and does not follow a guild change, so
     * the socket's word is kept over it. Only the character's own row counts — a
     * roster delta about another member says nothing about this one. A change
     * while a session is running writes the old guild's lines under the old
     * guild first, then drops them from the working record: the next guild's
     * record must not receive them.
     *
     * @param {Record<string, {guildID?: string|number}>|null|undefined} guildCharacterMap
     * @returns {boolean} Whether a running session's context moved to another guild
     */
    noteGuildRoster(guildCharacterMap) {
        if (!this.enabled || !guildCharacterMap || typeof guildCharacterMap !== 'object') return false;
        const characterId = dataManager.getCurrentCharacterId?.();
        const guildId = characterId ? guildCharacterMap[characterId]?.guildID : null;
        if (guildId == null || guildId === '') return false;
        this.guildOverride = String(guildId);

        const context = this.context;
        const guildKey = guildRecordKey(this.guildOverride);
        this.guildConfirmed = true;
        this.guildDecisions += 1;
        if (!context) {
            // No record context yet: the first read takes this guild, and so do the lines held for it.
            this._releaseWireHold();
            return false;
        }
        if (context.guildKey === guildKey) {
            // The roster says the guild did not change: what was held back is this guild's.
            this._releaseQuarantine();
            this._releaseWireHold();
            return false;
        }
        // Taken before the old guild's lines are: the working record holds nothing recorded since the
        // transition became uncertain, so what is held for the old guild is what it had before.
        const quarantined = this._takeQuarantine();

        // The old guild's lines and moderation decisions, taken before the context
        // moves and held until a write lands them in the old guild's record: the
        // working record drops them below, and a write that failed then would
        // have nothing left to retry with.
        if (this.tabs && context.guildKey) {
            const tabs = {};
            const live = {};
            for (const [tabKey, list] of Object.entries(this.tabs)) {
                if (tabScope(tabKey) !== 'guild') continue;
                tabs[tabKey] = [...list];
                if (typeof this.liveCounts[tabKey] === 'number') live[tabKey] = this.liveCounts[tabKey];
            }
            const decisions = this._decisionsFor(context.guildKey, context);
            if (Object.keys(tabs).length || decisions.length) {
                this._holdGuildWrite(context.guildKey, { tabs, live, decisions });
                this._writeHeldGuild(context.guildKey).catch(() => {});
            }
        } else if (this.tabs) {
            // With no guild, a guild tab was the character's own (old lines no
            // guild is known for): held as such, not dropped and not handed to
            // the guild just joined.
            for (const [tabKey, list] of Object.entries(this.tabs)) {
                if (tabScope(tabKey) !== 'guild' || !list.length) continue;
                this.legacy = this.legacy || {};
                this.legacy[tabKey] = mergeLists(this.legacy[tabKey] || [], list, true);
                this.dirty = true;
                this.ownStale = true;
            }
        }
        for (const tabKey of Object.keys(this.tabs || {})) {
            if (tabScope(tabKey) !== 'guild') continue;
            delete this.tabs[tabKey];
            if (this.snapshot) delete this.snapshot[tabKey];
            delete this.liveCounts[tabKey];
            this.dirtyTabs.delete(tabKey);
            this.decisions.delete(tabKey);
            // What it only handed to the old guild's writer is in the held write now, not owed to the new guild.
            this.unwritten.delete(tabKey);
            this.sharedDirtySince.delete(tabKey);
        }
        // The old guild's record is no longer this tab's to write: its lock goes to a tab still in that guild.
        if (context.guildKey) this.writers?.release(context.guildKey);
        this.context = { ...context, guildKey };
        // Recorded after the Guild pane replaced its lines and before this roster: the new guild's.
        for (const [tabKey, list] of Object.entries(quarantined)) {
            if (!this.tabs) this.tabs = {};
            this.tabs[tabKey] = mergeLists([], list, true);
            this.dirtyTabs.add(tabKey);
            this.dirty = true;
        }
        // Held since the last login because no guild was confirmed; the roster names it now.
        this._releaseWireHold();
        if (this.dirty) this._scheduleWrite();
        return true;
    }

    /**
     * A login or reconnect named the character's guild: Guild lines from the
     * socket are this session's guild's only when it is the guild the records
     * are for. Otherwise they are held until a roster says which guild it is.
     * @param {string|number|null|undefined} guildId - The guild the `init_character_data` names
     */
    noteLoginGuild(guildId) {
        if (!this.enabled) return;
        const context = this.context || this._contextNow();
        const key = guildId == null || guildId === '' ? null : guildRecordKey(guildId);
        this.guildConfirmed = key !== null && key === context.guildKey;
        this.guildDecisions += 1;
        if (this.guildConfirmed) this._releaseWireHold();
    }

    /** Put the Guild data lines held for want of a confirmed guild into the working record, for the guild now. */
    _releaseWireHold() {
        const held = this.guildWireHold;
        this.guildWireHold = null;
        if (!held) return;
        let released = false;
        for (const [tabKey, list] of Object.entries(held)) {
            if (!list.length) continue;
            if (!this.tabs) this.tabs = {};
            if (!this.tabs[tabKey]) this.tabs[tabKey] = [];
            mergeMessages(this.tabs[tabKey], list);
            this.tabs[tabKey] = orderByStamp(this.tabs[tabKey]);
            this.dirtyTabs.add(tabKey);
            released = true;
        }
        if (!released) return;
        this.dirty = true;
        this._capMemory();
        this._scheduleWrite(WIRE_WRITE_DEBOUNCE_MS);
    }

    /**
     * The Guild pane just dropped its whole backlog, and the roster that names
     * the guild behind the new one has not come: the guild may have changed.
     *
     * Lines recorded for Guild tabs from here are held back in a quarantine
     * instead of the working record, because the working record is still keyed
     * to the old guild and the roster would hand it, with the old guild's
     * lines, to the old guild's write. When the roster names another guild they
     * go to it; when it names the same one, or says nothing for
     * {@link GUILD_QUARANTINE_MS}, they join the current guild's tab. A page
     * that closes while they are held loses them: they are the game's own
     * backlog, which it sends again, plus a few seconds of chat.
     */
    beginGuildTransition() {
        if (!this.enabled || this.guildQuarantine) return;
        // The guild may have changed: socket lines wait for the socket to say which it is now.
        const confirmedBefore = this.guildConfirmed;
        const decision = this.guildDecisions;
        this.guildConfirmed = false;
        const ticket = captureOwner(this);
        this.guildQuarantine = {
            lines: {},
            timer: setTimeout(() => {
                if (!stillOurs(ticket)) return;
                this._releaseQuarantine();
                // No roster or login has spoken since (a reconnect re-rendering the pane, say): the guild the
                // session had confirmed still stands, as it does for the pane's own lines just released. One that
                // was not confirmed before stays unconfirmed.
                if (confirmedBefore && this.guildDecisions === decision) {
                    this.guildConfirmed = true;
                    this._releaseWireHold();
                }
            }, GUILD_QUARANTINE_MS),
        };
    }

    /**
     * Stop quarantining and hand back what was held.
     * @returns {Record<string, Array<string>>} Per Guild tab, oldest first; empty when nothing was held
     */
    _takeQuarantine() {
        const held = this.guildQuarantine;
        if (!held) return {};
        clearTimeout(held.timer);
        this.guildQuarantine = null;
        return held.lines;
    }

    /** Put the quarantined lines in the current guild's working tabs, to be written with the next write. */
    _releaseQuarantine() {
        const lines = this._takeQuarantine();
        let released = false;
        for (const [tabKey, list] of Object.entries(lines)) {
            if (!list.length) continue;
            if (!this.tabs) this.tabs = {};
            if (!this.tabs[tabKey]) this.tabs[tabKey] = [];
            mergeMessages(this.tabs[tabKey], list);
            this.dirtyTabs.add(tabKey);
            released = true;
        }
        if (!released) return;
        this.dirty = true;
        this._capMemory();
        this._scheduleWrite();
    }

    /**
     * Bring the guild the context just moved to into the working record.
     *
     * {@link ChatHistoryPersistence#noteGuildRoster} drops the old guild's tabs;
     * the new guild's stored lines are not in the working record until this reads
     * them, and a restore of the Guild tab shows only what the working record
     * holds. Stored lines go ahead of anything already recorded since the move.
     * A read that fails, or that a later move or a character switch overtook,
     * changes nothing.
     *
     * @returns {Promise<void>}
     */
    async loadGuildRecord() {
        // A move during the first read: that read only knows the old guild's key, so wait for it and then
        // read the new guild's record here
        if (this.enabled && !this.loaded && this.loadPromise) {
            try {
                await this.loadPromise;
            } catch {
                // The load reports its own failure; with nothing loaded the guard below stops this read
            }
        }
        if (!this.enabled || !this.loaded || !this.tabs || !this.context?.guildKey) return;
        const ticket = captureOwner(this);
        const context = this.context;
        const key = context.guildKey;
        const read = await readStoredRecord(key);
        if (!stillOurs(ticket) || !read.ok || this.context?.guildKey !== key || !this.tabs) return;

        const perTab = this.getMaxHistory();
        const storedLive = liveFromRecord(read.record);
        Object.assign(this.sharedLive, storedLive);
        this.liveCounts = { ...storedLive, ...this.liveCounts };
        for (const [tabKey, list] of Object.entries(
            tabsFromRecord(read.record, perTab, this.liveCounts, budgetFor(key))
        )) {
            if (recordKeyFor(tabKey, context) !== key) continue;
            this.tabs[tabKey] = mergeLists(list, this.tabs[tabKey] || [], true);
            if (this.snapshot) this.snapshot[tabKey] = [...this.tabs[tabKey]];
        }
        this._capMemory();
    }

    /**
     * Tell the cap how many lines a tab's game pane is showing live.
     *
     * Called by the extender once per mutation batch and at restore. Takes
     * effect at the next cap; it neither dirties the record nor schedules a
     * write — the figure rides along with the next write that happens anyway.
     *
     * @param {string} tabKey
     * @param {number} count - Live message nodes in that tab's pane
     */
    setLiveCount(tabKey, count) {
        if (!this.enabled || !tabKey || !tabKey.startsWith(TAB_KEY_PREFIX)) return;
        this.liveCounts[tabKey] = clampLive(count);
    }

    /**
     * The allowance the cap currently holds for a tab, or null when none is known.
     *
     * Read by the extender at restore: before the game's backlog has rendered,
     * the saved allowance is the number of stored lines that will turn out to
     * overlap it.
     *
     * @param {string} tabKey
     * @returns {number|null}
     */
    liveCountFor(tabKey) {
        const own = this.liveCounts[tabKey];
        const shared = this.sharedLive[tabKey];
        // A shared tab is capped with the larger of the two (see `_capMemory`), so that is its allowance.
        if (typeof shared === 'number') return typeof own === 'number' ? Math.max(own, shared) : shared;
        return typeof own === 'number' ? own : null;
    }

    /**
     * Turn persistence on for a session.
     * @param {() => number} getMaxHistory - Reads the user's per-tab cap
     */
    enable(getMaxHistory) {
        this.enabled = true;
        if (typeof getMaxHistory === 'function') this.getMaxHistory = getMaxHistory;
        if (!this.writers) {
            this.writers = new RecordWriters(this.writerEnvironment?.() ?? null, {
                onGranted: (key) => this._onWriterGranted(key),
                onHandoff: (key, payload) => this._takeHandoff(key, payload),
            });
        }
    }

    /**
     * Be told when a read of the record succeeds.
     *
     * Fired from the owning session's read only — not for a failed read, and
     * not for a stale tail after a teardown. It exists because a read can
     * succeed for a caller (a deletion's purge) that has nothing to do with
     * the tabs a failed read left empty.
     *
     * @param {() => void} fn
     * @returns {() => void} Unsubscribe
     */
    onLoaded(fn) {
        this.loadListeners.add(fn);
        return () => this.loadListeners.delete(fn);
    }

    /**
     * Read the record, and answer with what was on disk.
     *
     * The answer is a *snapshot*, fixed at the read, and is what tells a
     * caller the read succeeded. A restore renders the working record instead
     * ({@link ChatHistoryPersistence#messagesFor}), which also holds what was
     * recorded since; it leaves out what its tab is showing live or already
     * holds in its buffer, so a message evicted during the read is not
     * rendered a second time above the buffer's clone of it.
     *
     * Never awaited on the path that makes chat usable: callers fire it and
     * fill their buffer when it lands.
     *
     * Reads three records — the character's, the public one and its guild's —
     * and answers with their tabs as one map, the character's legacy lines
     * (public and Guild tabs a record written before the shared records held)
     * ahead of the shared lines for the same tab. Those lines are not moved into
     * a shared record; see the file header.
     *
     * @returns {Promise<Record<string, Array<string>>>} What was stored, oldest first per tab
     */
    async load() {
        if (!this.enabled) return {};
        if (this.loadPromise) return this.loadPromise;

        // Whose read this is, fixed before it starts. `reset()` — the teardown
        // `chat-history-extender.disable()` runs on a character switch — nulls
        // `tabs`, `snapshot` and `loadPromise`, but it cannot cancel a read
        // already in flight with IndexedDB. Resumed afterwards, the tail below
        // put the DEPARTING character's messages back into `this.tabs`, and
        // `enable()` on the arriving character's re-initialise does not clear
        // them: their own load then folded the leftover in as "recorded while
        // the read was in flight", and the first eviction wrote the pair under
        // `characterKey()`, which by then names them. One character's chat,
        // whispers included, rendered in another's tabs and written over their
        // record for good.
        const ticket = captureOwner(this);
        // Taken now, synchronously: the keys are this character's and this
        // guild's now, and the flush to wait for is the one that was in flight
        // when this began.
        const context = this._contextNow();
        this.context = context;
        const ownKeys = [context.charKey];
        if (context.guildKey) ownKeys.push(context.guildKey);
        const prior = this.finalFlush;
        const loading = (async () => {
            await settleQuietly(prior);
            // The character's and the guild's records are one read, all or nothing, as before. Each public
            // channel's record, and the pre-split record, is read on its own: one of them unreadable (Firefox
            // losing a large value's file) costs that channel's history, not every tab's.
            // All in one transaction when every one reads; only when that fails are they read apart.
            const sharedKeys = [...PUBLIC_CHANNEL_KEYS, PUBLIC_RECORD_KEY];
            let batch = await readStoredRecords([...ownKeys, ...sharedKeys]);
            if (batch.some((read) => !read.ok)) {
                batch = await Promise.all([...ownKeys, ...sharedKeys].map((key) => readStoredRecord(key)));
            }
            const ownReads = batch.slice(0, ownKeys.length);
            const channelReads = batch.slice(ownKeys.length, ownKeys.length + PUBLIC_CHANNEL_KEYS.length);
            const legacyRead = batch[batch.length - 1];
            const keys = [...ownKeys];
            const reads = [...ownReads];
            PUBLIC_CHANNEL_KEYS.forEach((key, i) => {
                if (!channelReads[i].ok) {
                    console.warn(`[ChatHistoryPersistence] Could not read ${key}; that channel restores without it.`);
                    return;
                }
                keys.push(key);
                reads.push(channelReads[i]);
            });
            // Before the first thing this tail touches. The generation is what
            // catches the switch: `disable()` runs on `character_switching`,
            // which fires before `getCurrentCharacterId()` moves, so an id
            // comparison alone would still read as this character's.
            if (!stillOurs(ticket)) return {};
            // A failed read is not an empty record. Treating it as one made
            // the next write replace whatever is on disk with this session's
            // lines; left unloaded, every write goes through a fresh read.
            if (reads.some((read) => !read.ok)) {
                // Not cached: a tab mounted or a deletion purged after storage
                // recovers has to read again, or history stays unrestored and
                // the purge never reaches disk for the rest of the session. A
                // purge that arrives during the outage finds nothing loaded
                // and is not remembered; only later ones reach disk.
                // Only this read's own promise is dropped — a newer load
                // already in `loadPromise` belongs to someone else.
                if (this.loadPromise === loading) this.loadPromise = null;
                this._noteLoadFailed();
                return {};
            }
            this.loadFailures = 0;
            this.loadRetryAt = 0;
            const records = Object.fromEntries(keys.map((key, i) => [key, reads[i].record]));
            const perTab = this.getMaxHistory();

            // A character's own record held every tab before the shared records existed. Its public and
            // Guild tabs are NOT moved into them: builds before this one trusted a tab's channel without
            // checking it was unique, so a whisper may be mixed into one of those lists, and a Guild list
            // names no guild. They are kept apart as `legacy` - written back in the character's own record,
            // shown to that character alone - and the working record leaves them out, so the next write of
            // the character's tabs drops them from `tabs` (they are in `legacy` in the same write).
            const own = records[context.charKey];
            // Grouped by the context as it stands now, not as the read began: a guildless character who joined a
            // guild during the read (`noteGuildRoster`) has a Guild tab in their own record that was in place at
            // the start and is not now. Grouped by the old context it was neither legacy nor loaded, and the next
            // write of the character's record dropped it.
            const outOfPlace = groupByRecord(
                tabsFromRecord(own, perTab, liveFromRecord(own), LEGACY_PUBLIC_MAX_CHARS),
                this.context || context
            );
            delete outOfPlace[context.charKey];
            const legacy = legacyFrom(own, perTab);
            for (const tabs of Object.values(outOfPlace)) {
                for (const [tabKey, list] of Object.entries(tabs)) {
                    legacy[tabKey] = mergeLists(legacy[tabKey] || [], list, true);
                }
            }
            // Lines a guild join during the read already moved into `legacy` (the Guild lines recorded before the
            // join, see `noteGuildRoster`): folded in, never written over. They were recorded after the stored ones.
            for (const [tabKey, list] of Object.entries(this.legacy || {})) {
                if (Array.isArray(list) && list.length) legacy[tabKey] = mergeLists(legacy[tabKey] || [], list, true);
            }
            this.legacy = Object.keys(legacy).length ? legacy : null;
            // The character's own record still holds them in `tabs` until it is written.
            if (Object.keys(outOfPlace).length) this.dirty = true;
            // Read a moment ago: only what was waiting before the read, or was just moved into `legacy`, is unwritten.
            this.ownStale = this.dirty;

            // What this session has reported wins over what was stored.
            const storedLive = {};
            for (const key of keys) Object.assign(storedLive, liveFromRecord(records[key]));
            this.liveCounts = { ...storedLive, ...this.liveCounts };
            this.sharedLive = {};
            for (const key of keys) {
                if (key !== context.charKey) Object.assign(this.sharedLive, liveFromRecord(records[key]));
            }
            // A guild change during the read moved the context on; the old
            // guild's record is no longer this session's to show.
            const current = this.context || context;
            const loaded = {};
            for (const key of keys) {
                for (const [tabKey, list] of Object.entries(
                    tabsFromRecord(records[key], perTab, this.liveCounts, budgetFor(key))
                )) {
                    if (recordKeyFor(tabKey, current) === key) loaded[tabKey] = list;
                }
            }
            // The record every public channel shared before the split, still unsplit (never split, or written by
            // an older build since): shown with the channels' own lines now, and folded into their records below.
            const legacyPublic = legacyRead.ok ? legacyRead.record : null;
            const unsplit =
                legacyPublic && legacyPublic.v === RECORD_VERSION && !legacyPublic.split ? legacyPublic : null;
            if (unsplit) {
                const legacyLive = liveFromRecord(unsplit);
                for (const [tabKey, count] of Object.entries(legacyLive)) {
                    if (tabScope(tabKey) !== 'public') continue;
                    this.sharedLive[tabKey] = Math.max(this.sharedLive[tabKey] ?? 0, count);
                    if (this.liveCounts[tabKey] === undefined) this.liveCounts[tabKey] = count;
                }
                for (const [tabKey, list] of Object.entries(
                    tabsFromRecord(unsplit, perTab, legacyLive, LEGACY_PUBLIC_MAX_CHARS)
                )) {
                    if (tabScope(tabKey) !== 'public') continue;
                    loaded[tabKey] = mergeLists(list, loaded[tabKey] || [], true);
                }
            }
            // Taken before the merge below, which writes into `loaded` itself —
            // a snapshot taken after it held what was recorded during the read,
            // and a restore rendered those a second time.
            this.snapshot = Object.fromEntries(Object.entries(loaded).map(([key, list]) => [key, [...list]]));
            for (const [tabKey, list] of Object.entries(this.legacy || {})) {
                this.snapshot[tabKey] = mergeLists(list, this.snapshot[tabKey] || [], true);
            }

            // Anything recorded while the read was in flight belongs after what
            // was on disk, not instead of it.
            const pending = this.tabs;
            this.tabs = loaded;
            this.loaded = true;
            if (pending) {
                for (const [key, list] of Object.entries(pending)) {
                    // Through the dedupe, not a blind append: a message
                    // recorded live during the read may already be on disk from
                    // the last session, which also recorded it live.
                    if (!this.tabs[key]) this.tabs[key] = [];
                    mergeMessages(this.tabs[key], list);
                    // A backlog recorded from the socket during the read holds lines older than ones on disk
                    // (a tab nobody was looking at); appended, they would sit after newer history.
                    this.tabs[key] = orderByStamp(this.tabs[key]);
                    if (!this.tabs[key].length) delete this.tabs[key];
                }
                this._capMemory();
            }
            this._capLegacy();
            // The timer stood down while the read was open; this is the write
            // it was holding back.
            if (this.dirty) this._scheduleWrite();
            if (unsplit) {
                this.migration = this._migratePublic(unsplit).catch((error) => {
                    console.error('[ChatHistoryPersistence] Could not split the public chat history record:', error);
                    return false;
                });
            }

            for (const fn of [...this.loadListeners]) {
                try {
                    fn();
                } catch (error) {
                    console.error('[ChatHistoryPersistence] Load listener failed:', error);
                }
            }
            return this.snapshot;
        })();
        this.loadPromise = loading;

        return this.loadPromise;
    }

    /**
     * A tab's messages in the working record, once the first read has merged.
     *
     * What a restore after a tab switch renders. The snapshot `load()` answers
     * with is fixed at the first read, so it lacks every line this session
     * evicted since — and a switch empties the buffer that was showing them.
     *
     * @param {string} tabKey
     * @returns {Array<string>|null} A copy, oldest first; null before the first read has merged
     */
    messagesFor(tabKey) {
        if (!this.loaded || !this.tabs) return null;
        const held = this.legacy?.[tabKey];
        // Older than anything the shared record holds; shown with it in sent order, never written into it.
        if (held) return mergeLists(held, this.tabs[tabKey] || [], true);
        return [...(this.tabs[tabKey] || [])];
    }

    /**
     * Append one message to a tab's record and schedule a write.
     * @param {string} tabKey - Stable-ish identity of the chat tab
     * @param {string} html - As produced by {@link serializeMessage}
     * @param {{preTransition?: boolean}} [options] - `preTransition`: a line of the guild the pane showed
     *   before the batch that began {@link ChatHistoryPersistence#beginGuildTransition}, so not held back by it
     */
    record(tabKey, html, options = {}) {
        if (!this.enabled || !tabKey || !html) return;
        // Belt and braces beside `chatTabKey`: only a key in the current
        // format names a tab rather than a slot, and nothing else may enter the
        // record — a key this build would not write is one a restore has to
        // throw away again.
        if (!tabKey.startsWith(TAB_KEY_PREFIX)) return;
        if (this.guildQuarantine && tabScope(tabKey) === 'guild' && !options.preTransition) {
            const lines = this.guildQuarantine.lines;
            if (!lines[tabKey]) lines[tabKey] = [];
            mergeMessage(lines[tabKey], html);
            return;
        }
        if (!this.tabs) this.tabs = {};
        if (!this.tabs[tabKey]) this.tabs[tabKey] = [];

        // A rendered line whose message the socket already gave as a data line stays a data line (~300
        // characters against ~1k of markup): see {@link keepsDataForm}.
        if (keepsDataForm(tabKey)) {
            const id = extractStoredMessageId(html);
            if (id && this.tabs[tabKey].some((line) => isWireLine(line) && extractStoredMessageId(line) === id)) return;
        }

        // The same message is offered more than once — on render, again on
        // eviction, again whenever the game re-renders a tab's backlog — so a
        // message already held is updated in place rather than appended.
        const outcome = mergeMessage(this.tabs[tabKey], html);
        if (outcome === 'same') return;
        if (outcome === 'appended') this._capMemory();
        this.dirtyTabs.add(tabKey);
        this.dirty = true;
        this._scheduleWrite(tabScope(tabKey) === 'character' ? WRITE_DEBOUNCE_MS : SHARED_WRITE_DEBOUNCE_MS);
    }

    /**
     * Record lines straight off the socket, for every channel whether or not its
     * tab is mounted; see "Lines no pane rendered" in the file header.
     *
     * Synchronous from the caller's receipt to the working record, so no switch
     * can land in between; the caller checks the payload is this character's.
     * Each entry goes under `tab2:ch:<chan>` and through the same quarantine,
     * caps and routing as a rendered line. A guild backlog is taken only when
     * `guildId` names the guild this session's records are for: a login's
     * backlog belongs to the guild of that login, and this session may have
     * moved on.
     *
     * @param {string} chan - The channel the entries are for
     * @param {Array<*>} entries - `chat_message_received` messages or backlog entries
     * @param {{guildId?: string|number|null}} [options] - The guild the entries came with, for a guild backlog
     * @returns {number} How many lines the working record took in
     */
    recordWire(chan, entries, options = {}) {
        if (!this.enabled || typeof chan !== 'string' || !Array.isArray(entries) || !entries.length) return 0;
        // A whisper belongs in its conversation's tab, not the channel's: see {@link recordWhisper}.
        if (chan === WHISPER_CHANNEL) return 0;
        const tabKey = `${TAB_KEY_PREFIX}ch:${chan}`;
        if (tabScope(tabKey) === 'guild' && 'guildId' in options) {
            const context = this.context || this._contextNow();
            if (options.guildId == null || context.guildKey !== guildRecordKey(options.guildId)) return 0;
        }
        const lines = [];
        for (const message of entries) {
            const line = wireLineFrom(wireEntryFrom(message, chan));
            if (line) lines.push(line);
        }
        return this._takeWireLines(tabKey, lines, options);
    }

    /**
     * Record a whisper straight off the socket, in the Whisper tab of the
     * character's own record.
     *
     * Every conversation is one Whisper tab, keyed `tab2:ch:/chat_channel_types/whisper`
     * (read live on the test server 2026-11-30: the tab reads `Whisper` and the
     * mention tracker tags it with that channel). Both characters' sockets
     * receive one whisper (measured the same day), and each game tab records it
     * for its own character only: a whisper naming neither end as this character
     * ({@link whisperPartner}) is refused, and the session's record must be this
     * character's. The caller has already refused a deleted line, a blocked
     * sender, a switch and another character's socket.
     *
     * @param {*} message - A `chat_message_received` whisper
     * @param {string|number|null|undefined} characterId - The character this session records for
     * @returns {number} How many lines the working record took in (0 or 1)
     */
    recordWhisper(message, characterId) {
        if (!this.enabled) return 0;
        const entry = wireEntryFrom(message, WHISPER_CHANNEL);
        if (!whisperPartner(entry, characterId)) return 0;
        // A session whose read began for another character, or with no record yet, is not this whisper's.
        const context = this.context || this._contextNow();
        if (context.charKey !== characterKey(CHAT_HISTORY_KEY_BASE)) return 0;
        const line = wireLineFrom(entry);
        return line ? this._takeWireLines(`${TAB_KEY_PREFIX}ch:${WHISPER_CHANNEL}`, [line], {}) : 0;
    }

    /**
     * Put data lines into a tab of the working record, through the guild hold
     * and quarantine, the caps and the write schedule; the common half of
     * {@link recordWire} and {@link recordWhisper}.
     * @param {string} tabKey
     * @param {Array<string>} lines - Data lines
     * @param {{guildId?: string|number|null}} options
     * @returns {number} How many lines the working record took in
     */
    _takeWireLines(tabKey, lines, options) {
        if (!lines.length) return 0;

        // A live Guild line while no guild is confirmed (a reconnect naming another guild, a pane that just
        // replaced its backlog): held, never filed under a guild the socket has not named.
        if (tabScope(tabKey) === 'guild' && !('guildId' in options) && !this.guildConfirmed) {
            if (!this.guildWireHold) this.guildWireHold = {};
            const held = this.guildWireHold[tabKey] || [];
            let taken = 0;
            for (const line of lines) if (mergeMessage(held, line) !== 'same') taken += 1;
            const limit = MAX_MESSAGES_PER_TAB + MAX_LIVE_ALLOWANCE;
            if (held.length > limit) held.splice(0, held.length - limit);
            this.guildWireHold[tabKey] = held;
            return taken;
        }

        const quarantined = this.guildQuarantine && tabScope(tabKey) === 'guild';
        let list;
        if (quarantined) {
            const held = this.guildQuarantine.lines;
            if (!held[tabKey]) held[tabKey] = [];
            list = held[tabKey];
        } else {
            if (!this.tabs) this.tabs = {};
            if (!this.tabs[tabKey]) this.tabs[tabKey] = [];
            list = this.tabs[tabKey];
        }
        let taken = 0;
        let appendedOnly = true;
        const priorLength = list.length;
        const wasOrdered = orderedLists.get(list) === new Date().getFullYear();
        const index = lines.length > 1 ? new LineIndex(list) : null;
        for (const line of lines) {
            const outcome = mergeMessage(list, line, index);
            if (outcome !== 'same') taken += 1;
            if (outcome === 'updated') appendedOnly = false;
        }
        if (!taken) return 0;
        // A backlog holds lines older than some already held; a restore draws the list in order. Lines that only
        // came after the last one, on a list already in order, are not worth another pass over every stamp.
        const ordered = orderAfterAppend(list, priorLength, wasOrdered && appendedOnly);
        if (quarantined) {
            this.guildQuarantine.lines[tabKey] = ordered;
            return taken;
        }
        this.tabs[tabKey] = ordered;
        this._capMemory();
        this.dirtyTabs.add(tabKey);
        this.dirty = true;
        this._scheduleWrite(WIRE_WRITE_DEBOUNCE_MS);
        // A record that no pane ever mounted for would otherwise never be read, and never written but at page close.
        // While reads keep failing, not on every message: see {@link ChatHistoryPersistence#_noteLoadFailed}.
        if (!this.loaded && !this.loadPromise && Date.now() >= this.loadRetryAt) {
            this.load().catch((error) => {
                this._noteLoadFailed();
                console.error('[ChatHistoryPersistence] Could not read chat history for socket lines:', error);
            });
        }
        return taken;
    }

    /**
     * The id of the data line a rendered line without one stands for, when
     * exactly one in its tab matches it; see {@link counterpartIndex}. Lets the
     * extender stamp the id on the live node, so a deletion finds it and the
     * buffer drops the data line it was drawn from.
     * @param {string} tabKey
     * @param {string} html - The rendered line, as {@link serializeMessage} produced it
     * @returns {string|null}
     */
    wireIdFor(tabKey, html) {
        if (!this.enabled || !tabKey || typeof html !== 'string' || isWireLine(html)) return null;
        if (extractStoredMessageId(html)) return null;
        // Wherever a data line for the tab may be: the quarantine, the hold or the working record. An empty
        // list in one says nothing about the others.
        const places = [this.guildQuarantine?.lines[tabKey], this.guildWireHold?.[tabKey], this.tabs?.[tabKey]];
        for (const list of places) {
            if (!list || !list.some(isWireLine)) continue;
            const at = counterpartIndex(list, html);
            if (at >= 0 && isWireLine(list[at])) return extractStoredMessageId(list[at]);
        }
        return null;
    }

    /**
     * Write now if a write is waiting, and otherwise do nothing.
     *
     * For the moments the page or the socket is going away: the coalescing
     * timer in {@link _scheduleWrite} would otherwise take the last few
     * seconds of chat down with the page. `immediate` because a page being
     * hidden or unloaded is exactly when storage's own debounce cannot be
     * relied on to get another turn.
     *
     * @returns {Promise<boolean>} Whether a write was attempted and accepted
     */
    flushPending(options = {}) {
        if (!this.dirty && !(options.leaving && this.unwritten.size)) return Promise.resolve(false);
        return this.flush(true, options);
    }

    /**
     * The last write of a session that is ending, remembered so the next
     * session's reads wait for it — see {@link ChatHistoryPersistence#finalFlush}.
     *
     * Called before `reset()`: whatever the write needs is taken synchronously
     * inside {@link flush}, so the reset on the caller's next line cannot reach
     * it. A write that is already waiting on an earlier final flush (a merge
     * whose read waits behind it) is chained, not raced.
     *
     * @returns {Promise<boolean>} Whether the final write was accepted
     */
    flushForTeardown() {
        const write = this.enabled && this.tabs ? this.flush(true, { leaving: true }) : Promise.resolve(false);
        const tracked = (async () => {
            try {
                return await write;
            } catch {
                return false;
            } finally {
                if (this.finalFlush === tracked) this.finalFlush = null;
            }
        })();
        this.finalFlush = tracked;
        return tracked;
    }

    /**
     * Coalesce the burst of evictions a busy channel produces into one write.
     * Stands down until the first read has merged — `load()` reschedules.
     */
    _scheduleWrite(delay = WRITE_DEBOUNCE_MS) {
        // When each shared tab first had something to write; see the timer's deferral in `flush`.
        if (this.enabled) {
            const context = this.context || this._contextNow();
            const now = Date.now();
            for (const tabKey of this.dirtyTabs) {
                if (!this.sharedDirtySince.has(tabKey) && recordKeyFor(tabKey, context) !== context.charKey) {
                    this.sharedDirtySince.set(tabKey, now);
                }
            }
        }
        this._claimWriters();
        const due = Date.now() + delay;
        // A write already due sooner covers this one; a rendered line brings a slower socket-only write forward.
        if (this.writeTimer && this.writeDueAt <= due) return;
        if (this.writeTimer) clearTimeout(this.writeTimer);
        this.writeDueAt = due;
        this.writeTimer = setTimeout(() => {
            this.writeTimer = null;
            const owed = this.writeOwed;
            this.writeOwed = false;
            // Not loaded (its first read keeps failing: an unreadable record): the merge path still lands the
            // shared lines, each a read-merge-write of its own record, and writes nothing it could not read.
            if (this.loaded) this.flush(false, { timer: !owed });
            else if (this.tabs) this.flush(false, { timer: !owed, sharedOnly: true });
        }, delay);
    }

    /**
     * Write the record now.
     * @param {boolean} [immediate=false] - Skip storage's own write debounce
     * @returns {Promise<boolean>} Whether the write was attempted and accepted
     */
    async flush(immediate = false, options = {}) {
        if (!this.enabled || !this.tabs) return false;
        const leaving = options.leaving === true;
        if (this.writeTimer) {
            clearTimeout(this.writeTimer);
            this.writeTimer = null;
        }

        // A recorder that keeps writing into a full quota just fails on every
        // flush; chat history is the most disposable thing in the database, so
        // it stands down first.
        if (storage.isQuotaExceeded?.()) return false;

        if (!this.loaded) return this._mergeIntoStored(immediate, leaving, options.sharedOnly === true);

        // Everything up to the writes is synchronous: the page-close listener
        // and a guild change both rely on the writes being issued, against this
        // context, before this returns.
        const context = this.context;
        this._capMemory();
        const groups = groupByRecord(this.tabs, context);
        const sharedKeys = new Set();
        for (const tabKey of this.dirtyTabs) {
            const key = recordKeyFor(tabKey, context);
            if (key !== context.charKey) sharedKeys.add(key);
        }
        // On the coalescing timer, a shared record dirty for less than its own coalescing time waits for it: a
        // character's line, due sooner, must not pull every shared record's write forward with it.
        const deferred = new Set();
        let deferUntil = Infinity;
        if (options.timer && !leaving) {
            const nowAt = Date.now();
            for (const key of [...sharedKeys]) {
                let since = Infinity;
                for (const tabKey of this.dirtyTabs) {
                    if (recordKeyFor(tabKey, context) === key)
                        since = Math.min(since, this.sharedDirtySince.get(tabKey) ?? 0);
                }
                if (nowAt - since >= SHARED_WRITE_DEBOUNCE_MS) continue;
                // A deletion or undelete goes to disk promptly; it is not chat that can wait.
                if (this._decisionsFor(key, context).length) continue;
                sharedKeys.delete(key);
                deferUntil = Math.min(deferUntil, since + SHARED_WRITE_DEBOUNCE_MS);
                for (const tabKey of this.dirtyTabs) {
                    if (recordKeyFor(tabKey, context) === key) deferred.add(tabKey);
                }
            }
        }
        // Lines this tab only handed to another tab's writer: written by this tab as it leaves, or once they
        // have waited too long (see `_mayWrite`).
        const now = Date.now();
        for (const [tabKey, since] of this.unwritten) {
            const key = recordKeyFor(tabKey, context);
            // Nothing of it left to land in a shared record: a marker kept would re-arm a write every second.
            if (key === context.charKey || (!this.tabs[tabKey]?.length && !this.decisions.get(tabKey)?.size)) {
                this.unwritten.delete(tabKey);
                continue;
            }
            if (!leaving && now - since < STALE_HANDOFF_MS) continue;
            if (key !== context.charKey) sharedKeys.add(key);
        }
        // Cleared before the await so a line recorded while the write is in
        // flight marks the record dirty again; restored if the write fails.
        const dirtyTabs = this.dirtyTabs;
        this.dirtyTabs = new Set(deferred);
        this.dirty = deferred.size > 0;
        for (const tabKey of dirtyTabs) if (!deferred.has(tabKey)) this.sharedDirtySince.delete(tabKey);
        if (deferred.size) this._scheduleWrite(Math.max(0, deferUntil - Date.now()));
        const ticket = captureOwner(this);

        // The character's own record has one writer and is written whole, as it
        // always was: on every flush but one the coalescing timer ran for a shared
        // record alone (a retry, a stale hand-off), with nothing of the character's
        // changed since its last write. A failing shared record must not rewrite it
        // on every retry.
        // Nor may a tab that is leaving with nothing new in it: another tab may have taken this character over
        // since (the game keeps one connection per character), and this copy, read before that, would replace
        // the party and whisper lines the other tab has saved. A write still queued in storage is new: the next
        // session's read would not see it.
        const ownChanged =
            this.ownStale || [...dirtyTabs].some((tabKey) => recordKeyFor(tabKey, context) === context.charKey);
        const writes = [];
        if (ownChanged || (leaving ? this.ownWrite : !options.timer)) {
            const ownTabs = { ...(groups[context.charKey] || {}) };
            this.ownStale = false;
            const write = {};
            this.ownWrite = write;
            writes.push(
                (async () => {
                    const ok = await this._writeOwn(context.charKey, ownTabs, immediate);
                    if (this.ownWrite === write) this.ownWrite = null;
                    if (!ok && stillOurs(ticket)) this.ownStale = true;
                    return ok;
                })()
            );
        }
        const nowAt = Date.now();
        const sharedWrites = [];
        for (const key of sharedKeys) {
            if (!groups[key] && !this._decisionsFor(key, context).length) continue;
            this.writers?.want(key);
            // On the timer, a record whose last write failed waits out its backoff (see `_noteSharedWrite`); an
            // explicit flush or leaving tries it anyway. Its lines stay waiting.
            const retry = this.sharedRetry.get(key);
            if (options.timer && !leaving && retry && retry.at > nowAt) {
                for (const tabKey of dirtyTabs) {
                    if (recordKeyFor(tabKey, context) === key) this.dirtyTabs.add(tabKey);
                }
                this.dirty = true;
                continue;
            }
            // A moderation decision is written by every tab that saw it, writer or not: it is small, and a
            // deleted line must not wait on another tab to leave disk.
            if (leaving || this._decisionsFor(key, context).length || this._mayWrite(key, context)) {
                const write = this._writeShared(key, groups[key] || {}, context, ticket);
                sharedWrites.push([key, write]);
                writes.push(write);
            } else {
                this._handOff(key, groups[key] || {}, context);
            }
        }
        for (const key of this.heldGuildWrites.keys()) writes.push(this._writeHeldGuild(key));

        const accepted = (await Promise.all(writes)).every(Boolean);
        if (!stillOurs(ticket)) return accepted;
        for (const [key, write] of sharedWrites) this._noteSharedWrite(key, await write);
        if (!accepted) {
            this.dirty = true;
            for (const tabKey of dirtyTabs) this.dirtyTabs.add(tabKey);
        }
        // Only now, with every write settled: the next look at what is still waiting.
        this._scheduleRetry(context);
        return accepted;
    }

    /**
     * Keep a shared record's write outcome: a failure backs the record off,
     * doubling from {@link SHARED_RETRY_BASE_MS} to {@link SHARED_RETRY_MAX_MS};
     * a success clears it.
     * @param {string} key - Record key
     * @param {boolean} ok
     */
    _noteSharedWrite(key, ok) {
        if (ok) {
            this.sharedRetry.delete(key);
            return;
        }
        const failures = (this.sharedRetry.get(key)?.failures ?? 0) + 1;
        const wait = Math.min(SHARED_RETRY_BASE_MS * 2 ** Math.min(failures - 1, 20), SHARED_RETRY_MAX_MS);
        this.sharedRetry.set(key, { failures, at: Date.now() + wait });
    }

    /**
     * Arm the next write for what still waits on a shared record without new
     * lines to bring it: a backed-off record's retry, and a hand-off turning
     * stale (an earlier, sooner timer may have stood in for the one
     * `_handOff` asked for). Never sooner than a record's backoff allows.
     * @param {RecordContext} context
     */
    _scheduleRetry(context) {
        if (!this.enabled || !context) return;
        const waiting = new Map();
        const note = (key, due) => waiting.set(key, Math.min(waiting.get(key) ?? Infinity, due));
        for (const tabKey of this.dirtyTabs) {
            const key = recordKeyFor(tabKey, context);
            if (this.sharedRetry.has(key)) note(key, this.sharedRetry.get(key).at);
        }
        for (const [tabKey, since] of this.unwritten) note(recordKeyFor(tabKey, context), since + STALE_HANDOFF_MS);
        let due = Infinity;
        for (const [key, at] of waiting) due = Math.min(due, Math.max(at, this.sharedRetry.get(key)?.at ?? 0));
        if (due === Infinity) return;
        this._scheduleWrite(Math.max(SHARED_RETRY_MIN_MS, due - Date.now()));
    }

    /**
     * Queue for the writer lock of every shared record a dirty tab files into,
     * as soon as the tab is dirty rather than at the flush: a sole game tab is
     * then its records' writer by the time anything is written, and a flush on a
     * hidden page (which is not a leaving one) writes instead of handing lines to
     * no one. Before the first read has landed too: a session whose read keeps
     * failing still writes its shared lines on its schedule (see `_scheduleWrite`).
     */
    _claimWriters() {
        if (!this.writers || !this.enabled) return;
        const context = this.context || this._contextNow();
        for (const tabKey of this.dirtyTabs) {
            const key = recordKeyFor(tabKey, context);
            if (key !== context.charKey) this.writers.want(key);
        }
    }

    /**
     * Whether this tab writes a shared record now: it is the record's writer
     * (see `chat-history-writer.js`), or it has held lines for the record
     * unwritten for {@link STALE_HANDOFF_MS}.
     * @param {string} key - Record key
     * @param {RecordContext} context
     * @returns {boolean}
     */
    _mayWrite(key, context) {
        if (!this.writers || this.writers.isWriter(key)) return true;
        const now = Date.now();
        for (const [tabKey, since] of this.unwritten) {
            if (recordKeyFor(tabKey, context) === key && now - since >= STALE_HANDOFF_MS) return true;
        }
        return false;
    }

    /**
     * Hand a shared record's lines to the tab that writes it, and keep them as
     * this tab's to write when it leaves, takes the lock, or waits too long.
     * @param {string} key - Record key
     * @param {Record<string, Array<string>>} tabs - This session's lines for that record
     * @param {RecordContext} context
     */
    _handOff(key, tabs, context) {
        const decisions = this._decisionsFor(key, context);
        this.writers.handOff(key, {
            tabs: Object.fromEntries(Object.entries(tabs).map(([tabKey, list]) => [tabKey, [...list]])),
            live: liveForRecord(this.liveCounts, tabs),
            decisions,
        });
        const now = Date.now();
        for (const tabKey of [...Object.keys(tabs), ...decisions.map((d) => d.tabKey)]) {
            if (!this.unwritten.has(tabKey)) this.unwritten.set(tabKey, now);
        }
        // Not given up on: the next flush that finds it stale, or the page leaving, writes it.
        this._scheduleWrite(STALE_HANDOFF_MS);
    }

    /**
     * Another tab's lines for a record this tab writes: merged into the working
     * record and written with the next write. Only tabs that file into that
     * record in this tab's own context are taken, so a hand-off can never put a
     * line in another guild's or another channel's record.
     * @param {string} key - Record key
     * @param {{tabs?: *, live?: *, decisions?: *}} payload
     */
    _takeHandoff(key, payload) {
        if (!this.enabled || !this.context) return;
        const context = this.context;
        if (key === context.charKey) return;
        let took = false;
        for (const [tabKey, list] of Object.entries(payload?.tabs || {})) {
            if (!String(tabKey).startsWith(TAB_KEY_PREFIX) || !Array.isArray(list)) continue;
            if (recordKeyFor(tabKey, context) !== key) continue;
            const lines = list.filter((line) => typeof line === 'string' && line && line.length <= MAX_MESSAGE_CHARS);
            if (!lines.length) continue;
            if (!this.tabs) this.tabs = {};
            this.tabs[tabKey] = mergeLists(this.tabs[tabKey] || [], lines, true);
            this.dirtyTabs.add(tabKey);
            took = true;
        }
        for (const [tabKey, count] of Object.entries(payload?.live || {})) {
            if (recordKeyFor(tabKey, context) !== key || typeof count !== 'number' || !Number.isFinite(count)) continue;
            this.sharedLive[tabKey] = Math.max(this.sharedLive[tabKey] ?? 0, clampLive(count));
        }
        for (const decision of Array.isArray(payload?.decisions) ? payload.decisions : []) {
            const { tabKey, id, deleted, at } = decision || {};
            if (typeof tabKey !== 'string' || recordKeyFor(tabKey, context) !== key) continue;
            if (typeof id !== 'string' || !id || typeof at !== 'number' || !Number.isFinite(at)) continue;
            this._noteDecision(tabKey, id, Boolean(deleted), at);
            this.dirtyTabs.add(tabKey);
            took = true;
        }
        if (!took) return;
        this.dirty = true;
        this._capMemory();
        this._scheduleWrite(SHARED_WRITE_DEBOUNCE_MS);
    }

    /**
     * This tab became a record's writer: what it only handed off is its to write now.
     * @param {string} key - Record key
     */
    _onWriterGranted(key) {
        if (!this.enabled || !this.context) return;
        let owed = false;
        for (const tabKey of this.unwritten.keys()) {
            if (recordKeyFor(tabKey, this.context) !== key) continue;
            this.dirtyTabs.add(tabKey);
            owed = true;
        }
        if (!owed) return;
        this.dirty = true;
        // Owed now, not after the coalescing time: these lines have waited on another tab already.
        this.writeOwed = true;
        this._scheduleWrite(0);
    }

    /**
     * Write the character's own record whole.
     * @param {string} key
     * @param {Record<string, Array<string>>} tabs
     * @param {boolean} immediate - Skip storage's own write debounce
     * @returns {Promise<boolean>} Whether the write was accepted
     */
    async _writeOwn(key, tabs, immediate) {
        try {
            const disk = splitForDisk(tabs);
            const legacy = this.legacy ? splitForDisk(this.legacy) : null;
            // `set` reports a refused write by resolving false, not by throwing.
            return (
                (await storage.set(
                    key,
                    {
                        v: RECORD_VERSION,
                        savedAt: Date.now(),
                        tabs: disk.tabs,
                        ...(disk.wire ? { wire: disk.wire } : {}),
                        live: liveForRecord(this.liveCounts, tabs),
                        ...(legacy ? { legacy: legacy.tabs } : {}),
                        ...(legacy?.wire ? { legacyWire: legacy.wire } : {}),
                    },
                    CHAT_HISTORY_STORE,
                    immediate
                )) === true
            );
        } catch (error) {
            console.error('[ChatHistoryPersistence] Could not write chat history:', error);
            return false;
        }
    }

    /**
     * Keep a left guild's lines for its record until a write lands them, folded
     * into whatever is already held for it.
     * @param {string} key - The old guild's record key
     * @param {{tabs: Record<string, Array<string>>, live: Record<string, number>,
     *   decisions: Array<{id: string, deleted: boolean, at: number}>}} snapshot
     */
    _holdGuildWrite(key, snapshot) {
        const held = this.heldGuildWrites.get(key);
        if (!held) {
            this.heldGuildWrites.set(key, snapshot);
            return;
        }
        const tabs = { ...held.tabs };
        for (const [tabKey, list] of Object.entries(snapshot.tabs)) {
            tabs[tabKey] = mergeLists(tabs[tabKey] || [], list, true);
        }
        const live = { ...held.live };
        for (const [tabKey, count] of Object.entries(snapshot.live)) {
            live[tabKey] = Math.max(live[tabKey] ?? 0, count);
        }
        this.heldGuildWrites.set(key, { tabs, live, decisions: [...held.decisions, ...snapshot.decisions] });
    }

    /**
     * Write what is held for a left guild into its record; forgotten once landed,
     * and kept, with a write scheduled, when it is not.
     * @param {string} key - The old guild's record key
     * @returns {Promise<boolean>} Whether it landed (true when nothing was held)
     */
    async _writeHeldGuild(key) {
        const held = this.heldGuildWrites.get(key);
        if (!held) return true;
        const ticket = captureOwner(this);
        const incoming = { tabs: held.tabs, live: held.live, decisions: held.decisions, at: Date.now() };
        const result = await updateRecord(key, (stored) =>
            mergeSharedRecord(stored, incoming, MAX_MESSAGES_PER_TAB, budgetFor(key))
        );
        if (result) {
            // Something held since this was sent is newer, and waits for its own write.
            if (this.heldGuildWrites.get(key) === held) this.heldGuildWrites.delete(key);
            return true;
        }
        if (stillOurs(ticket)) {
            this.dirty = true;
            this._scheduleWrite();
        }
        return false;
    }

    /**
     * The moderation decisions no write has landed yet for the tabs that live in
     * one record, the newest per id.
     * @param {string} key - Record key
     * @param {RecordContext} context
     * @returns {Array<{tabKey: string, id: string, deleted: boolean, at: number}>}
     */
    _decisionsFor(key, context) {
        const byId = new Map();
        for (const [tabKey, ids] of this.decisions) {
            if (recordKeyFor(tabKey, context) !== key) continue;
            for (const [id, decision] of ids) {
                const held = byId.get(id);
                if (!held || newerDecision(decision, held)) byId.set(id, { tabKey, id, ...decision });
            }
        }
        return [...byId.values()];
    }

    /**
     * Remember a deletion or an undelete for a shared tab, unless a newer one for
     * the same id is already held.
     * @param {string} tabKey
     * @param {string} id
     * @param {boolean} deleted
     * @param {number} at - When its event arrived
     */
    _noteDecision(tabKey, id, deleted, at) {
        const ids = this.decisions.get(tabKey) || new Map();
        const held = ids.get(id);
        if (held && !newerDecision({ deleted, at }, held)) return;
        ids.delete(id);
        ids.set(id, { deleted, at });
        // Bounded like the record's own tombstones; the oldest go first.
        while (ids.size > MAX_TOMBSTONES) ids.delete(ids.keys().next().value);
        this.decisions.set(tabKey, ids);
    }

    /**
     * Forget the decisions a write landed, so later writes stop resending them.
     * One replaced since it was sent is newer than what landed, and stays.
     * @param {Array<{tabKey: string, id: string, deleted: boolean, at: number}>} sent
     */
    _acknowledge(sent) {
        for (const { tabKey, id, deleted, at } of sent) {
            const ids = this.decisions.get(tabKey);
            const held = ids?.get(id);
            if (!held || held.deleted !== deleted || held.at !== at) continue;
            ids.delete(id);
            if (!ids.size) this.decisions.delete(tabKey);
        }
    }

    /**
     * Read-merge-write one shared record, then take what the other game tabs
     * had written into the working record, so a restore shows it and the next
     * merge carries less.
     *
     * The transaction is opened before this function's first `await`.
     *
     * @param {string} key - Record key
     * @param {Record<string, Array<string>>} tabs - This session's lines for that record
     * @param {RecordContext} context
     * @param {*} ticket - The owning session, from `captureOwner`
     * @returns {Promise<boolean>} Whether the write was accepted
     */
    async _writeShared(key, tabs, context, ticket) {
        const decisions = this._decisionsFor(key, context);
        const incoming = {
            tabs: Object.fromEntries(Object.entries(tabs).map(([tabKey, list]) => [tabKey, [...list]])),
            live: liveForRecord(this.liveCounts, tabs),
            decisions,
            at: Date.now(),
        };
        const result = await updateRecord(key, (stored) =>
            mergeSharedRecord(stored, incoming, MAX_MESSAGES_PER_TAB, budgetFor(key))
        );
        if (!result) return false;
        // On the record now, with their times; resent later, they would only race a newer decision.
        if (stillOurs(ticket)) this._acknowledge(decisions);
        // What this tab had only handed off for the record is on it now.
        if (stillOurs(ticket) && this.context === context) {
            for (const tabKey of [...this.unwritten.keys()]) {
                if (recordKeyFor(tabKey, context) === key) this.unwritten.delete(tabKey);
            }
        }
        // A switch or a guild change since the write was issued: the working
        // record is no longer the one these lines belong to.
        if (stillOurs(ticket) && this.context === context && this.tabs) this._adopt(key, result.value, context);
        return true;
    }

    /**
     * Fold a shared record as written back into the working record.
     * @param {string} key - Record key
     * @param {*} written - The record `storage.update` wrote
     * @param {RecordContext} context
     */
    _adopt(key, written, context) {
        Object.assign(this.sharedLive, liveFromRecord(written));
        const stored = { ...(written && written.tabs && typeof written.tabs === 'object' ? written.tabs : {}) };
        // The data lines it holds beside them, back in their places; the merge below folds the two forms.
        for (const [tabKey, items] of Object.entries(wireFrom(written))) {
            stored[tabKey] = joinForms(Array.isArray(stored[tabKey]) ? stored[tabKey] : [], items);
        }
        const deleted = new Set(tombstonesFrom(written));
        const tabKeys = new Set([...Object.keys(stored), ...Object.keys(this.tabs)]);
        for (const tabKey of tabKeys) {
            if (recordKeyFor(tabKey, context) !== key) continue;
            const merged = mergeLists(stored[tabKey] || [], this.tabs[tabKey] || [], true).filter(
                (html) => !deleted.has(extractStoredMessageId(html))
            );
            if (merged.length) this.tabs[tabKey] = merged;
            else delete this.tabs[tabKey];
        }
        this._capMemory();
    }

    /**
     * A flush that arrives before the first read has merged: read the record
     * now, merge a copy of what this session recorded into it, and write that.
     *
     * Everything this needs is taken before the first await — the key, the
     * lines, the cap — because the caller is usually `disable()`, which resets
     * this instance on the very next line and, on a character switch, is
     * followed by the id `characterKey()` reads moving on. A read that fails
     * or never comes back writes nothing: the record on disk is never
     * replaced by one that was not read first.
     *
     * @param {boolean} immediate - Skip storage's own write debounce
     * @returns {Promise<boolean>} Whether the write was attempted and accepted
     */
    async _mergeIntoStored(immediate, leaving = false, sharedOnly = false) {
        const context = this.context || this._contextNow();
        const key = context.charKey;
        const perTab = this.getMaxHistory();
        const sessionLive = { ...this.liveCounts };
        const groups = groupByRecord(this.tabs, context);
        const pending = Object.entries(groups[key] || {}).map(([tabKey, list]) => [tabKey, [...list]]);
        // An earlier session's final write, captured before this one's own
        // flush is tracked — waiting on itself would never finish.
        const prior = this.finalFlush;
        // `dirty` is deliberately left set on this path whatever happens: the
        // working record is still unmerged, and the load that merges it is
        // what schedules the write that clears it.
        this.dirty = true;
        const ticket = captureOwner(this);

        // Shared records are a merge whichever path writes them, so they need no
        // read of their own first; issued now, before the first await, which is
        // also what lets the page-close flush land them. An earlier session's
        // final write to the same record opened its transaction earlier, and
        // IndexedDB commits them in that order.
        const shared = [];
        for (const [recordKey, tabs] of Object.entries(groups)) {
            if (recordKey === key) continue;
            // Another tab writes this record; this one writes its copy only on the way out.
            if (!leaving && this.writers && !this.writers.isWriter(recordKey)) continue;
            // Backing off after a failed write, as in `flush`.
            const retry = this.sharedRetry.get(recordKey);
            if (sharedOnly && !leaving && retry && retry.at > Date.now()) continue;
            const incoming = {
                tabs: Object.fromEntries(Object.entries(tabs).map(([tabKey, list]) => [tabKey, [...list]])),
                live: liveForRecord(sessionLive, tabs),
                decisions: this._decisionsFor(recordKey, context),
                at: Date.now(),
            };
            const write = updateRecord(recordKey, (stored) =>
                mergeSharedRecord(stored, incoming, MAX_MESSAGES_PER_TAB, budgetFor(recordKey))
            );
            shared.push(
                (async () => {
                    const ok = Boolean(await write);
                    if (stillOurs(ticket)) this._noteSharedWrite(recordKey, ok);
                    return ok;
                })()
            );
        }
        for (const heldKey of this.heldGuildWrites.keys()) shared.push(this._writeHeldGuild(heldKey));
        // The schedule of a session whose read has not landed writes the shared records only; the character's
        // own record waits for that read, or for an explicit flush.
        const own = sharedOnly ? true : this._mergeOwnIntoStored(key, pending, perTab, sessionLive, prior, immediate);
        const results = await Promise.all([own, ...shared]);
        // Settled: a record backing off gets its retry armed, never a zero-delay loop.
        if (stillOurs(ticket)) this._scheduleRetry(context);
        return results.every(Boolean);
    }

    /**
     * The character's own half of {@link ChatHistoryPersistence#_mergeIntoStored}.
     * @param {string} key - The character's record key
     * @param {Array<[string, Array<string>]>} pending - Its tabs' lines, copied
     * @param {number} perTab - Message cap per tab
     * @param {Record<string, number>} sessionLive - Live counts this session reported
     * @param {Promise<boolean>|null} prior - An earlier session's final write
     * @param {boolean} immediate - Skip storage's own write debounce
     * @returns {Promise<boolean>} Whether the write was attempted and accepted
     */
    async _mergeOwnIntoStored(key, pending, perTab, sessionLive, prior, immediate) {
        await settleQuietly(prior);
        const read = await readStoredRecord(key);
        if (!read.ok) {
            console.error('[ChatHistoryPersistence] Could not read chat history to merge into; not writing.');
            return false;
        }

        const live = { ...liveFromRecord(read.record), ...sessionLive };
        const tabs = tabsFromRecord(read.record, perTab, live);
        for (const [tabKey, list] of pending) {
            if (!tabs[tabKey]) tabs[tabKey] = [];
            mergeMessages(tabs[tabKey], list);
            if (!tabs[tabKey].length) delete tabs[tabKey];
        }
        applyCaps(tabs, perTab, live);

        try {
            const disk = splitForDisk(tabs);
            return (
                (await storage.set(
                    key,
                    {
                        v: RECORD_VERSION,
                        savedAt: Date.now(),
                        tabs: disk.tabs,
                        ...(disk.wire ? { wire: disk.wire } : {}),
                        live: liveForRecord(live, tabs),
                        // Not this path's to drop; only a load reads them.
                        ...(read.record?.legacy ? { legacy: read.record.legacy } : {}),
                        ...(read.record?.legacyWire ? { legacyWire: read.record.legacyWire } : {}),
                        ...(read.record?.guildLegacy ? { guildLegacy: read.record.guildLegacy } : {}),
                    },
                    CHAT_HISTORY_STORE,
                    immediate
                )) === true
            );
        } catch (error) {
            console.error('[ChatHistoryPersistence] Could not write chat history:', error);
            return false;
        }
    }

    /**
     * Remove one message from a tab's stored record by the game's own id, and
     * schedule the write. The caller (chat-history-extender's
     * `chat_message_updated` handler) is the only one that knows a tab key
     * from a bare channel hrid — see {@link tabKeyForChannel} there.
     *
     * Only a message recorded with an id can be found this way — see the
     * "Message identity and deletion" section at the top of this file for
     * which ones that is. Everything else is a silent no-op: there is no
     * corruption to report, just nothing here that names the message.
     *
     * @param {string} tabKey - `tab2:ch:<channel>`
     * @param {string|number} id - The game's message id
     * @returns {Promise<boolean>} Whether a stored message was found and removed
     */
    async purgeMessageById(tabKey, id) {
        if (!this.enabled || !tabKey || id == null) return false;
        // When the event arrived, taken before the read below: an undelete that
        // lands during that read is newer than this deletion, and must stay so.
        const at = decisionTime();
        // Always load, not just await a read someone else already started.
        // A deletion can arrive before any chat container has ever called
        // `restore()` — the game is still mounting its chat UI, say — in
        // which case `loadPromise` is null and `this.tabs` is too: the old
        // guard here returned straight away, leaving whatever was on disk
        // from an earlier session untouched. The deletion tombstone
        // (chat-history-extender.js's `DeletedMessageIds`) can paper over
        // that for the 60 seconds it lasts, by keeping a late `restore()`
        // from re-inserting the message — but the record on disk itself was
        // never touched, and a session that starts more than 60 seconds
        // after this runs would restore it anyway. `load()` is safe to call
        // unconditionally: it no-ops if disabled, and returns the in-flight
        // promise if a read is already running, the same race `load()`'s own
        // "pending" merge exists to survive, just from the other direction.
        await this.load();
        if (!this.tabs) return false;

        const key = String(id);
        // A shared record can hold the line though this tab never saw it — another
        // game tab recorded it — and a merge would put back whatever was only
        // filtered here, so the deletion is written down as a tombstone too.
        const shared = tabScope(tabKey) !== 'character';
        if (shared) {
            this._noteDecision(tabKey, key, true, at);
            this.dirtyTabs.add(tabKey);
            this.dirty = true;
            // Promptly: a deleted line should leave disk now, not with the next coalesced write.
            this._scheduleWrite(0);
        }
        const held = this.legacy?.[tabKey];
        let purgedHeld = false;
        if (held) {
            const kept = held.filter((html) => extractStoredMessageId(html) !== key);
            if (kept.length !== held.length) {
                purgedHeld = true;
                if (kept.length) this.legacy[tabKey] = kept;
                else delete this.legacy[tabKey];
                if (!Object.keys(this.legacy).length) this.legacy = null;
                // Held in the character's own record.
                this.dirty = true;
                this.ownStale = true;
                this._scheduleWrite();
            }
        }
        const wireHeld = this.guildWireHold?.[tabKey];
        if (wireHeld) this.guildWireHold[tabKey] = wireHeld.filter((html) => extractStoredMessageId(html) !== key);
        const quarantined = this.guildQuarantine?.lines[tabKey];
        if (quarantined) {
            this.guildQuarantine.lines[tabKey] = quarantined.filter((html) => extractStoredMessageId(html) !== key);
        }
        if (!this.tabs[tabKey]) return purgedHeld;

        const before = this.tabs[tabKey].length;
        this.tabs[tabKey] = this.tabs[tabKey].filter((html) => extractStoredMessageId(html) !== key);
        if (this.tabs[tabKey].length === before) return purgedHeld;

        if (!this.tabs[tabKey].length) delete this.tabs[tabKey];
        this.dirtyTabs.add(tabKey);
        this.dirty = true;
        this._scheduleWrite();
        return true;
    }

    /**
     * Take a deletion back: a moderator's undelete. Nothing is restored — the
     * markup is gone — but the tombstone must go, or the line could never be
     * recorded again: every merge of a shared record would filter it out.
     *
     * Reads the records first when no tab has called `load()` yet, as
     * {@link ChatHistoryPersistence#purgeMessageById} does: with no working
     * record, a flush has nothing to write and the decision would be dropped
     * with the session, leaving the tombstone in the shared record for good.
     * When already loaded it takes effect before this returns.
     *
     * @param {string} tabKey - `tab2:ch:<channel>`
     * @param {string|number} id - The game's message id
     * @returns {Promise<void>}
     */
    async forgetDeletion(tabKey, id) {
        if (!this.enabled || !tabKey || id == null || tabScope(tabKey) === 'character') return;
        // When the event arrived, taken before any read: a deletion that lands during it is newer.
        const at = decisionTime();
        if (!this.loaded) {
            try {
                await this.load();
            } catch (error) {
                console.error('[ChatHistoryPersistence] Could not read chat history for an undelete:', error);
                return;
            }
        }
        if (!this.enabled || !this.tabs) return;
        this._noteDecision(tabKey, String(id), false, at);
        this.dirtyTabs.add(tabKey);
        this.dirty = true;
        this._scheduleWrite(0);
    }

    /**
     * Fold the record every public channel shared before the split into each
     * channel's own record, then leave a slim copy of it behind.
     *
     * Each channel's lines, its live count and every tombstone and undelete the
     * old record holds (they name no channel, so each channel record gets them
     * all) go in with one read-merge-write per channel record; merges are by
     * message identity, so running this twice, or in two game tabs at once,
     * adds nothing twice. Only once every channel write has landed is the old
     * record cut down, and only when it is still the record this split read
     * (same `savedAt`, not already split): an older build's tab that wrote it in
     * between keeps its lines there, and the next load splits again.
     *
     * The slim copy keeps each tab's newest {@link SLIM_PUBLIC_LINES_PER_TAB}
     * lines and is marked `split`, for a build from before the split (a
     * rollback), which reads only this record and would otherwise show an empty
     * public history. Nothing here updates it afterwards. An older build's write
     * drops the mark, which is what tells this build to split again.
     *
     * Not gated on being a record's writer: it runs once per upgrade, and a merge is safe from any tab.
     *
     * @param {*} record - The pre-split record as this load read it
     * @returns {Promise<boolean>} Whether every channel record took its lines and the old record was settled
     */
    async _migratePublic(record) {
        // Shared records are not one character's: the highest the setting allows, never this one's own cap.
        const live = liveFromRecord(record);
        const tabs = tabsFromRecord(record, MAX_MESSAGES_PER_TAB, live, LEGACY_PUBLIC_MAX_CHARS);
        const decisions = decisionsFromRecord(record);
        const storedAt = record.at && typeof record.at === 'object' ? record.at : {};
        const byKey = {};
        for (const [tabKey, list] of Object.entries(tabs)) {
            if (tabScope(tabKey) !== 'public') continue;
            const key = publicRecordKey(tabKey.slice(`${TAB_KEY_PREFIX}ch:`.length));
            if (!key) continue;
            if (!byKey[key]) byKey[key] = {};
            byKey[key][tabKey] = list;
        }
        const writes = Object.entries(byKey).map(([key, group]) => {
            const tabKey = Object.keys(group)[0];
            const at = Number(storedAt[tabKey]) || Number(record.savedAt) || 0;
            const incoming = { tabs: group, live: liveForRecord(live, group), decisions, at };
            return updateRecord(key, (stored) =>
                mergeSharedRecord(stored, incoming, MAX_MESSAGES_PER_TAB, budgetFor(key))
            );
        });
        const landed = (await Promise.all(writes)).every(Boolean);
        if (!landed) return false;
        const settled = await updateRecord(PUBLIC_RECORD_KEY, (stored) => {
            if (!stored || stored.v !== RECORD_VERSION || stored.split) return undefined;
            if (stored.savedAt !== record.savedAt) return undefined;
            return slimPublicRecord(stored);
        });
        // Settled when this cut it, or another tab already had; not when it changed under the split.
        return Boolean(settled && (settled.written || settled.value?.split === true));
    }

    /**
     * Note that a read of the record failed, and push back the next retry that a socket line starts on its own.
     * Doubles from {@link LOAD_RETRY_BASE_MS} up to {@link LOAD_RETRY_MAX_MS}; a successful read (or a reset)
     * clears it. A tab's mount and a deletion's purge call `load()` themselves and are never held back by it.
     */
    _noteLoadFailed() {
        this.loadFailures = Math.min(this.loadFailures + 1, 30);
        const wait = Math.min(LOAD_RETRY_BASE_MS * 2 ** (this.loadFailures - 1), LOAD_RETRY_MAX_MS);
        this.loadRetryAt = Date.now() + wait;
    }

    /** Drop the session's state. Storage is left alone — a disable is not a wipe. */
    reset() {
        // First, and before the clearing itself: a read still in flight has to
        // be refused even if something below throws part-way.
        noteTeardown(this);
        if (this.writeTimer) {
            clearTimeout(this.writeTimer);
            this.writeTimer = null;
        }
        this.writeDueAt = 0;
        this.tabs = null;
        this.snapshot = null;
        this.loadPromise = null;
        this.loaded = false;
        this.dirty = false;
        this.liveCounts = {};
        this.enabled = false;
        this.getMaxHistory = () => MAX_MESSAGES_PER_TAB;
        this.context = null;
        this.dirtyTabs = new Set();
        this.decisions = new Map();
        this.legacy = null;
        if (this.guildQuarantine) clearTimeout(this.guildQuarantine.timer);
        this.guildQuarantine = null;
        this.heldGuildWrites = new Map();
        this.guildOverride = null;
        this.sharedLive = {};
        this.guildConfirmed = false;
        this.guildDecisions = 0;
        this.guildWireHold = null;
        this.loadFailures = 0;
        this.loadRetryAt = 0;
        this.writers?.close();
        this.writers = null;
        this.unwritten = new Map();
        this.sharedDirtySince = new Map();
        this.writeOwed = false;
        this.sharedRetry = new Map();
        this.ownStale = true;
        this.ownWrite = null;
        // The split itself runs on to its end; it is storage only, and the next session must not wait on it.
        this.migration = null;
        clearLineMemos();
    }
}

const chatHistoryPersistence = new ChatHistoryPersistence();
export default chatHistoryPersistence;
