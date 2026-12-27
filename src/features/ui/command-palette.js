/**
 * Command Palette
 *
 * One place that knows where everything is.
 *
 * The script has grown about a dozen panels and several hundred settings, and
 * they are reached from five unrelated places: a tab beside Inventory, a button
 * in the game's settings dialog, a button injected into the Labyrinth tab strip,
 * a double-click on an overlay tile, and the overlay's own gear. None of those
 * is wrong, and together they mean the answer to "where is the DPS panel" is
 * "somewhere". There was no index and no hotkey at all.
 *
 * So: Ctrl+K (Cmd+K on a Mac) opens a search box over everything, listing every
 * overlay row, every floating panel, every saved overlay layout and every
 * setting by its label. Type a few letters, press Enter. It is keyboard-first
 * because that is the only reason to have it — a palette you have to reach for
 * with the mouse is a menu, and there is already a menu.
 *
 * ## Not while you are typing
 *
 * The game has a chat box, and Ctrl+K in a chat box is not a request for a
 * palette. Every keystroke is checked against what has focus first, and an
 * input, a textarea or anything contenteditable declines it. The one exception
 * is the palette's own input, so the same chord that opened it closes it.
 *
 * ## Reaching panels in other bundles
 *
 * The production build is seven bundles and a module imported across a bundle
 * boundary is *copied*, state and all — so a palette that imported the Treasure
 * tracker would toggle a second, invisible copy of it while the real one stayed
 * shut.
 *
 * The palette therefore does not reach for panels at all any more. Each feature
 * registers what it offers into `utils/command-registry.js` — a shared module
 * that loads before every feature bundle — and this file reads that list. That
 * inverts the old arrangement, in which the palette held a hand-written array
 * of fifteen entries and every cross-bundle target also needed an accessor in
 * `bundle-bridge.js`; the practical effect of that tax was that a dozen good
 * panels were unreachable here for no reason but that nobody had written their
 * two lines.
 *
 * The property that survives — and is now actually enforced rather than merely
 * documented — is that a panel whose feature is switched off is simply not
 * offered: a feature registers from its `initialize()` and withdraws from its
 * `disable()`, and the feature registry only initializes what the settings have
 * switched on.
 */

import config from '../../core/config.js';
import { settingsGroups } from '../../core/settings-schema.js';
import { PANEL_Z_CAP } from '../../utils/panel-z-index.js';
import { registeredRows, listedRows } from '../../utils/overlay-rows.js';
import { registerCommand, unregisterCommand, registeredCommands } from '../../utils/command-registry.js';
import { showToast } from '../../utils/toast.js';
import { clickThroughReact } from '../../utils/react-click.js';
import { isTypingTarget } from '../../utils/dom.js';
import { isTrialMaxxingTab } from '../../utils/trialmaxxing-dom.js';
import { isIronCowCharacter } from '../../utils/ironcow-valuation.js';
import overlayPanel from './overlay-panel.js';
import pformancePanel from '../dev/pformance-panel.js';
import commandPaletteButtons from './command-palette-buttons.js';

const PALETTE_ID = 'toolasha-command-palette';

/** More than fits on screen anyway, and the cap is what keeps typing responsive */
const MAX_RESULTS = 60;

/** A failed verb gets one line in a toast, not a stack trace — the console has that */
const MAX_REASON_CHARS = 120;

/** How long to keep looking for the settings panel after asking the game for it */
const SETTINGS_WAIT_MS = 3000;
const SETTINGS_POLL_MS = 60;

const COLORS = {
    background: 'rgba(12, 15, 26, 0.98)',
    border: 'rgba(120, 160, 255, 0.35)',
    text: '#e8ecf5',
    textDim: 'rgba(232, 236, 245, 0.6)',
    accent: '#9ec4ff',
    selected: 'rgba(158, 196, 255, 0.16)',
};

/* ---------------------------------------------------------------------- *
 * The pure parts: what counts as a match, and what counts as typing.
 * Both are exported so they can be tested without a DOM, which is where
 * the mistakes in either actually live. What counts as typing now lives in
 * `utils/dom.js`, because the shared Escape-to-close handler asks the same
 * question; it is still exported here for the tests and callers that knew it
 * by this address.
 * ---------------------------------------------------------------------- */

export { isTypingTarget };

/**
 * How well a query matches a string, as a subsequence.
 *
 * Subsequence rather than substring because the useful queries are initials and
 * fragments — "dps" for "DPS Panel", "ovl" for "Overlay Panel", "cmbt sim" for
 * "Combat Simulator" — and a substring match finds none of those. A run of the
 * whole query in one piece still wins outright, because when somebody types the
 * name of the thing they want, that is the thing they want.
 *
 * @param {string} query - What was typed
 * @param {string} text - What it might match
 * @returns {number} Higher is better; -1 for no match at all
 */
export function fuzzyScore(query, text) {
    const needle = String(query || '')
        .toLowerCase()
        .trim();
    const hay = String(text || '').toLowerCase();
    if (!needle) return 0;
    if (!hay) return -1;

    const direct = hay.indexOf(needle);
    if (direct >= 0) return 500 + needle.length * 6 - Math.min(direct, 100) + (direct === 0 ? 20 : 0);

    let score = 0;
    let from = 0;
    let previous = -2;

    for (const character of needle) {
        // A space in the query is a gap the text does not have to contain
        if (character === ' ') continue;

        const at = hay.indexOf(character, from);
        if (at < 0) return -1;

        // Runs are worth more than scattered letters, and the start of a word is
        // worth more than the middle of one — "cs" should find "Combat Sim"
        // rather than "Consumables"
        score += at === previous + 1 ? 6 : 1;
        if (at === 0 || /[\s:\-/(]/.test(hay[at - 1])) score += 4;

        previous = at;
        from = at + 1;
    }
    return score;
}

/**
 * The score a query earns from a command's help text: only the whole query, read as one piece, counts, and
 * always below any match on the name. A button a setting adds is often named only in its help ("Merged
 * crafting walk"), so typing what the button says finds its setting; letters scattered through a long help
 * text would match nearly anything, so they never do.
 *
 * @param {string} query - What was typed
 * @param {string} [detail] - The command's lower-cased help text
 * @returns {number} 0.5 when the help holds the query, -1 otherwise
 */
function detailScore(query, detail) {
    const needle = String(query || '')
        .toLowerCase()
        .trim();
    return needle.length >= 3 && detail && detail.includes(needle) ? 0.5 : -1;
}

/**
 * The commands a query leaves, best first.
 *
 * An empty query keeps the original order, which is the order the sections were
 * built in — panels, then rows, then layouts, then settings — because that is
 * roughly least to most numerous and a palette that opens onto four hundred
 * settings is a palette nobody reads.
 *
 * Ties keep their original order, so repeating a query does not shuffle the
 * list under a selection that has already moved.
 *
 * @param {Array<Object>} commands - Every command, each with `search` and, for a setting, `detail` (its help)
 * @param {string} query - What was typed
 * @param {number} [limit] - Most to return
 * @returns {Array<Object>} Matching commands
 */
export function filterCommands(commands, query, limit = MAX_RESULTS) {
    const list = commands || [];
    if (!String(query || '').trim()) return list.slice(0, limit);

    return list
        .map((command, index) => {
            const named = fuzzyScore(query, command.search || command.label);
            return { command, index, score: named >= 0 ? named : detailScore(query, command.detail) };
        })
        .filter((entry) => entry.score >= 0)
        .sort((a, b) => b.score - a.score || a.index - b.index)
        .slice(0, limit)
        .map((entry) => entry.command);
}

/**
 * Whether this keystroke is the palette's chord.
 *
 * Ctrl+K and Cmd+K both, rather than one per platform: the script runs in a
 * browser, and a Mac user pressing Ctrl+K meant it.
 *
 * @param {KeyboardEvent} event - The keystroke
 * @returns {boolean}
 */
export function isPaletteHotkey(event) {
    if (!event || event.altKey || event.shiftKey) return false;
    if (!event.ctrlKey && !event.metaKey) return false;
    return (event.key || '').toLowerCase() === 'k';
}

/**
 * What a verb's toast should read, given whatever its `run()` resolved to.
 *
 * A verb is asked for a short phrase and the phrase is prefixed with the
 * command's own name, so the toast reads "Recompute lab sims: 3 stale rooms
 * queued" — the answer alone is ambiguous once two verbs are in play and the
 * toast can outlive the keystroke that caused it.
 *
 * A verb that returns nothing is not treated as a failure. It has done its job
 * and merely declined to describe it, which is a smaller sin than the palette
 * inventing a result; "done" is the honest floor.
 *
 * @param {string} label - The command's name, as listed
 * @param {*} result - Whatever `run()` resolved to
 * @returns {string} A single line, ready to toast
 */
export function verbResult(label, result) {
    const said = typeof result === 'string' ? result.trim() : '';
    return said ? `${label}: ${said}` : `${label}: done`;
}

/**
 * One line describing why something threw.
 *
 * A toast is two or three lines of room and a stack trace is not what is wanted
 * there — the console already has the whole error, logged beside this. What the
 * player needs is enough to tell "the feature is off" from "the network went
 * away", so: the message, first line only, trimmed to a length that will not
 * push the dismiss button off the edge.
 *
 * @param {*} error - Whatever was thrown or rejected with
 * @returns {string} A short reason, never empty
 */
export function oneLineReason(error) {
    const raw = error?.message ?? (typeof error === 'string' ? error : '');
    const first = String(raw).split('\n')[0].trim();
    if (!first) return 'no reason given';
    return first.length > MAX_REASON_CHARS ? `${first.slice(0, MAX_REASON_CHARS - 1)}…` : first;
}

/* ---------------------------------------------------------------------- *
 * Where the things the palette offers actually live.
 * ---------------------------------------------------------------------- */

/**
 * The palette's own entries, registered when it starts.
 *
 * Everything else in the Panel section is registered by the feature that owns
 * it — see `utils/command-registry.js` — and these are here because the
 * palette is what owns them, or because nothing else initializes the owner.
 * None is a panel with a toggle: two are navigation walks written in this
 * file, and the other two call diagnostics.
 *
 * `Health report` and `PFormance` are deliberately unconditional. A
 * diagnostic is most wanted when something is wrong, which is exactly the
 * state in which a feature-gated entry would be missing. PFormance has no
 * settings gate of its own and, unlike every other panel, is not in the
 * entrypoint's feature list — nothing else ever calls its `initialize()`, so
 * without this call its command never registers at all. `initialize()` only
 * registers the command below; the panel itself still opens on demand.
 */
function registerOwnCommands() {
    registerCommand({ name: 'Settings', hint: "Toollennium's settings tab", run: () => openSettings() });
    registerCommand({
        name: 'Guild Trials',
        // Not a panel: the figures are drawn into the game's guild page, and
        // this is the only signpost to them there is
        hint: 'Trial pace and payout, on the guild In Progress tab',
        run: () => openGuildTrials(),
    });
    registerCommand({
        name: 'Health report',
        // Reached through the page, like every other cross-bundle target here:
        // `window.Toolasha.debug.health` is set by the entrypoint, and importing
        // the entrypoint to call it would be a cycle.
        hint: 'What did not start, and the storage and startup facts',
        run: () => openHealthReport(),
    });
    // Same `ui.js` bundle as this file, so imported directly rather than
    // through the bridge — see the module comment on cross-bundle targets.
    pformancePanel.initialize();
}

/**
 * The names {@link registerOwnCommands} puts up, withdrawn together.
 *
 * `PFormance` is withdrawn by name rather than through `pformancePanel.disable()`:
 * that call also removes the panel from the page, and this list is unwound by
 * `cleanup()`, which the feature registry runs as the teardown half of every
 * character switch. A diagnostic the user opened — from the palette or from the
 * settings button, which does not go through the palette at all — must not
 * vanish because they changed character while watching it.
 */
const OWN_COMMANDS = ['Settings', 'Guild Trials', 'Health report', 'Performance'];

/**
 * Hidden settings the settings panel still draws a control for: a mode is a chip in the presets block
 * (setting-presets `MODE_PRESETS`), carrying the same `data-setting-id` a row does. Duplicated rather than
 * imported, for the bundle rule in the module note; `command-palette.settings.test.js` holds the two together.
 */
export const CHIP_SETTING_IDS = new Set(['ironCow_enabled']);

/**
 * Every setting the panel draws, flattened. A `hidden` setting has no row (the panel skips it, and its control,
 * if any, lives elsewhere), so picking one typed its label into the search box, filtered every row away and
 * revealed nothing; only the mode chips are kept. The same goes for an `ironCowOnly` setting on any other
 * character. Read when the palette opens, so it follows the character on screen.
 *
 * @returns {Array<{id: string, label: string, group: string, help: string}>}
 */
export function settingEntries() {
    const found = [];
    for (const group of Object.values(settingsGroups || {})) {
        for (const [id, definition] of Object.entries(group?.settings || {})) {
            if (!definition?.label) continue;
            if (definition.hidden && !CHIP_SETTING_IDS.has(id)) continue;
            // The panel draws an Iron Cow row only for an Iron Cow character (settings-ui `ironCowOnly`)
            if (definition.ironCowOnly && !isIronCowCharacter()) continue;
            found.push({ id, label: definition.label, group: group.title || 'Settings', help: definition.help || '' });
        }
    }
    return found;
}

/**
 * Find a navigation-bar entry — main or minor — by its label.
 *
 * Main entries (Settings, Guild, …) live in `NavigationBar_nav__` elements and
 * minor ones in `NavigationBar_minorNavigationLink`; both are searched because
 * the game has moved entries between the two across updates and this file has
 * been caught out by it before (see the module note on `openSettings` below).
 * The double underscore in `NavigationBar_nav__` matters: without it, the
 * substring also matches the containers `NavigationBar_navigationBarContainer`,
 * `NavigationBar_navigationBar` and `NavigationBar_navigationLinks`, whose
 * `textContent` includes every label on the bar, so the *first* one found —
 * a container — would look like a match and nothing would ever get clicked.
 *
 * The sidebar can also hang a count badge off a label ("Guild2", "Labyrinth5"),
 * so a trailing digit run is stripped before comparing. The label's own
 * `NavigationBar_label` child is preferred when present, since that is
 * usually just the word itself with no badge in it at all; the entry's full
 * `textContent` is the fallback for entries that carry no such child.
 *
 * @param {string} label - Case-insensitive label to match (e.g. "Guild")
 * @returns {Element|null} The clickable nav entry, or null
 */
function findNavEntry(label) {
    const target = String(label || '')
        .trim()
        .toLowerCase();
    const normalize = (text) =>
        String(text || '')
            .trim()
            .toLowerCase()
            .replace(/\d+$/, '')
            .trim();

    const links = document.querySelectorAll(
        '[class*="NavigationBar_nav__"], [class*="NavigationBar_minorNavigationLink"]'
    );
    for (const link of links) {
        const labelChild = link.querySelector('[class*="NavigationBar_label"]');
        const text = labelChild ? labelChild.textContent : link.textContent;
        if (normalize(text) === target) return link;
    }
    return null;
}

/**
 * Open the game's settings, switch to the Toolasha tab, and land on a setting.
 *
 * There is no programmatic way in — the panel is the game's, drawn from its own
 * navigation and mounted by React when that link is followed — so this clicks
 * the same link a player would and then waits for the tab this script injects
 * to appear, which is the moment the Toolasha panel exists in the DOM at all.
 *
 * Filling the search box narrows several hundred rows to one, but a filtered
 * list is not the same as an answer: the row may sit inside a group the player
 * collapsed months ago, or below the fold. So the three steps compose — filter,
 * then expand whatever the row is inside, then scroll it to the middle and
 * flash it — and they run in that order because each one changes what the next
 * has to look at.
 *
 * @param {string} [search] - Text to put in the settings search box
 * @param {string} [settingId] - Which row to expand to, scroll to and flash
 * @returns {Promise<void>}
 */
export async function openSettings(search = '', settingId = '') {
    try {
        // Settings moved out of the minor-links list into the main nav's
        // NavigationBar_nav entries; the old selector found nothing, so a
        // palette pick left the page where it was and the queued waits below
        // only resolved once the player opened Settings by hand. The click
        // goes through the fiber handler in case the nav ignores a synthetic one.
        const settingsLink = findNavEntry('settings');
        if (settingsLink) clickThroughReact(settingsLink, { reactFirst: true });

        const tab = await waitFor('#toolasha-settings-tab');
        tab?.click();

        if (!search && !settingId) return;

        if (search) {
            const box = await waitFor('.toolasha-search-input');
            if (box) {
                box.value = search;
                // The panel filters from its own input listener, so the list is
                // already narrowed by the time this returns
                box.dispatchEvent(new Event('input', { bubbles: true }));
                box.focus();
            }
        }

        if (settingId) await revealSetting(settingId);
    } catch (error) {
        console.error('[CommandPalette] Opening settings failed:', error);
    }
}

/**
 * The class the trials feature tags every block it injects with.
 *
 * Duplicated rather than imported: `guild-trials.js` is in this same bundle
 * today, but the palette's rule is that it reaches features through the page
 * and through `window.Toolasha` and never through an import that could be
 * copied across a bundle boundary. A class name is a fact about the DOM, which
 * is the surface both of them already share.
 */
const TRIAL_BLOCK_SELECTOR = '.mwi-trial-info';

/**
 * Whether `el` sits inside a floating dialog — a modal, popup, popover,
 * tooltip or overlay — rather than in the page itself.
 *
 * Duplicated from `guild-trials-scrape.js`'s `inFloatingDialog` for the same
 * reason {@link TRIAL_BLOCK_SELECTOR} is: this file reaches other features
 * through the page, never through an import that could be copied across a
 * bundle boundary.
 *
 * @param {Element} el - Element to test
 * @returns {boolean} Whether `el` is inside a floating dialog
 */
function inFloatingDialog(el) {
    const dialogClasses = ['Modal_', 'Dialog', 'Popup', 'Popover', 'Tooltip', 'Overlay'];
    for (let node = el; node; node = node.parentElement) {
        if (node.getAttribute?.('role') === 'dialog') return true;
        if (node.getAttribute?.('aria-modal') === 'true') return true;

        const className = typeof node.className === 'string' ? node.className : '';
        if (className && dialogClasses.some((fragment) => className.includes(fragment))) return true;
    }
    return false;
}

/**
 * The guild panel's own tab strip — Overview, Members, Trials and the rest.
 *
 * Found by role, never by the shared Tabs component's class: that class
 * prefix is carried by the strip's wrapper (`TabsComponent_tabsContainer`)
 * and by its panels container as well as by the tabs themselves, so a
 * substring match lands on the wrapper first — and the wrapper's own
 * `textContent` contains every tab's label, so `pattern.test(...)` on it
 * matched too. That is what made this entry click the wrapper instead of a
 * tab and leave the page sitting on whatever it already showed. Two other
 * `role="tablist"` strips are refused: one inside a floating dialog (the
 * trial stats modal reuses the same Tabs component for its per-member tabs)
 * and one inside a tab's own content.
 *
 * Duplicated from `guild-trials.js`'s `guildPanelTabList` for the same
 * cross-bundle reason as {@link inFloatingDialog} above.
 *
 * @param {Element} panel - The guild panel
 * @returns {Element|null} The `role="tablist"` element, or null
 */
function guildPanelTabList(panel) {
    for (const list of panel?.querySelectorAll?.('[role="tablist"]') || []) {
        if (inFloatingDialog(list)) continue;
        const content = list.closest('[class*="TabsComponent_tabPanelsContainer"]');
        if (content && panel.contains(content)) continue;
        return list;
    }
    return null;
}

/**
 * Show the player the guild trial analysis, wherever it currently is.
 *
 * There is no trials *panel* to toggle. The pace, the ETA and the payout
 * projection are drawn into the game's own guild page, under the trial cards —
 * which is a perfectly good place for them and a completely undiscoverable one,
 * since nothing anywhere says they exist. Hence this entry: it walks the same
 * path a player would (guild page, In Progress tab — not the Trials tab beside
 * it, which is the sign-up sheet) and then lights up the block, so one keystroke
 * both answers "where is it" and proves it is there.
 *
 * The blocks only exist while the game is showing trial cards, and readings are
 * only taken while that tab is open — so when nothing has been drawn, this says
 * so rather than leaving the player on a page wondering what was meant to
 * happen. That case is not a failure: it is the feature's actual contract.
 *
 * @returns {Promise<boolean>} Whether a trial block was found and lit
 */
export async function openGuildTrials() {
    try {
        // Guild is a main NavigationBar_nav entry, not a minor link — the old
        // selector only checked the minor-links list, matched nothing, and left
        // the click a no-op, so waitFor below always timed out with the guild
        // page never opened. Found and clicked the same way openSettings does.
        const guildLink = findNavEntry('guild');
        if (guildLink) clickThroughReact(guildLink, { reactFirst: true });

        const panel = await waitFor('[class*="GuildPanel"]');
        if (!panel) {
            showToast('Could not open the guild page — the trial figures live under its Trials tab.', {
                kind: 'warn',
            });
            return false;
        }

        // The guild page has *both* a "Trials" tab and an "In Progress" tab, and
        // they are not the same thing: Trials is the setup sheet — tiers, points,
        // who signed up — and In Progress is where the pool bar and the pace are.
        // Somebody asking the palette for the trial figures wants the live one,
        // so In Progress is preferred and Trials is only the fallback.
        const tabList = guildPanelTabList(panel);
        const tabs = tabList
            ? [...tabList.querySelectorAll('[role="tab"]')].filter(
                  // The "TrialMaxxing" tab answers to "trial" where the game's own labels are not English
                  (tab) => tab.closest('[role="tablist"]') === tabList && !isTrialMaxxingTab(tab)
              )
            : [];
        const named = (pattern) => tabs.find((tab) => pattern.test((tab.textContent || '').trim()));
        const trialsTab = named(/in\s*progress/i) || named(/trial/i);
        trialsTab?.click();

        const block = await waitFor(TRIAL_BLOCK_SELECTOR);
        if (!block) {
            showToast(
                'No trial figures yet — they are drawn under the cards on the In Progress tab while a trial ' +
                    'is running. The Trials tab beside it has the tiers and sign-ups.',
                { kind: 'info' }
            );
            return false;
        }

        block.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
        for (const injected of document.querySelectorAll(TRIAL_BLOCK_SELECTOR)) flash(injected);
        return true;
    } catch (error) {
        console.error('[CommandPalette] Opening the guild trials failed:', error);
        return false;
    }
}

/**
 * Build the health report and open its panel, from wherever the palette runs.
 *
 * The report assembler lives in the entrypoint, published as
 * `window.Toolasha.debug.health` — reached through the page like every other
 * cross-bundle target here, because importing the entrypoint to call it would
 * be a cycle. It logs the report and opens the panel itself; this only invokes
 * it, and says so when the global is not there rather than throwing.
 *
 * @returns {Promise<boolean>} Whether the report was built
 */
export async function openHealthReport() {
    try {
        const health = window.Toolasha?.debug?.health;
        if (typeof health !== 'function') {
            showToast('The health report is not available yet — try again once Toollennium has finished loading.', {
                kind: 'warn',
            });
            return false;
        }
        await health();
        return true;
    } catch (error) {
        console.error('[CommandPalette] Opening the health report failed:', error);
        return false;
    }
}

/** How long the flash stays up before fading — long enough to find, short enough not to nag */
const FLASH_MS = 1400;
const FLASH_FADE_MS = 260;

/**
 * Put one setting in front of the eye: expanded, on screen, and briefly lit.
 *
 * Matched on `data-setting-id` rather than the label, because that attribute is
 * what both an ordinary setting row and the mode chips in the presets block
 * carry — a setting that is drawn as a chip rather than a row is still findable
 * by the same call.
 *
 * @param {string} settingId - The schema id of the setting to reveal
 * @returns {Promise<HTMLElement|null>} The element revealed, or null
 */
export async function revealSetting(settingId) {
    if (!settingId) return null;
    const element = await waitFor(`[data-setting-id="${settingId}"]`);
    if (!element) return null;

    expandFor(element);
    element.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
    flash(element);
    return element;
}

/**
 * Open whatever is holding an element shut, for this visit only.
 *
 * The panel persists its collapsed groups when the *header* is clicked; nothing
 * is clicked here, so a group opened to show one setting is collapsed again the
 * next time the panel is drawn. That is deliberate — arriving from the palette
 * should not silently rearrange a layout somebody chose.
 *
 * @param {HTMLElement} element - The row or chip being revealed
 */
function expandFor(element) {
    const group = element.closest?.('.toolasha-settings-group');
    if (!group) return;

    group.classList.remove('collapsed');
    // A search that did not match this row would have hidden it; the palette
    // asked for this one by name, so it wins over the filter
    if (group.style.display === 'none') group.style.display = 'block';
    if (element.style.display === 'none') element.style.display = 'flex';
}

/**
 * A brief highlight, then back to exactly the styles that were there.
 *
 * Inline rather than a class: the flash belongs to the palette, and the
 * settings panel's stylesheet has no business knowing that something might
 * arrive from a hotkey.
 *
 * @param {HTMLElement} element - What to light up
 */
function flash(element) {
    const before = {
        transition: element.style.transition,
        boxShadow: element.style.boxShadow,
        background: element.style.backgroundColor,
    };

    element.dataset.toolashaFlash = 'on';
    element.style.transition = `box-shadow ${FLASH_FADE_MS}ms ease, background-color ${FLASH_FADE_MS}ms ease`;
    element.style.boxShadow = `0 0 0 2px ${COLORS.accent}, 0 0 18px rgba(158, 196, 255, 0.45)`;
    element.style.backgroundColor = 'rgba(158, 196, 255, 0.18)';

    setTimeout(() => {
        element.style.boxShadow = before.boxShadow;
        element.style.backgroundColor = before.background;
        setTimeout(() => {
            element.style.transition = before.transition;
            delete element.dataset.toolashaFlash;
        }, FLASH_FADE_MS);
    }, FLASH_MS);
}

/**
 * Wait for an element the game or another feature is about to draw.
 *
 * Polled rather than observed: this runs at most twice per palette use, for a
 * few seconds, and a MutationObserver over the whole page for the same answer
 * costs more than it saves.
 *
 * @param {string} selector - What to wait for
 * @returns {Promise<HTMLElement|null>} The element, or null if it never arrives
 */
function waitFor(selector) {
    return new Promise((resolve) => {
        const deadline = Date.now() + SETTINGS_WAIT_MS;
        const look = () => {
            const found = document.querySelector(selector);
            if (found) return resolve(found);
            if (Date.now() > deadline) return resolve(null);
            setTimeout(look, SETTINGS_POLL_MS);
        };
        look();
    });
}

class CommandPalette {
    constructor() {
        this.initialized = false;
        this.backdrop = null;
        this.input = null;
        this.listEl = null;
        this.commands = [];
        this.results = [];
        this.selected = 0;
        this.onKeyDown = (event) => this._onGlobalKeyDown(event);
        this.onFocusIn = (event) => this._onFocusIn(event);
    }

    initialize() {
        if (this.initialized) return;
        if (!config.getSetting('commandPalette')) return;
        this.initialized = true;

        registerOwnCommands();

        // Captured, so the chord is seen before the game's own key handling and
        // before anything that stops propagation on its way up
        document.addEventListener('keydown', this.onKeyDown, true);

        // The two touch openers (sidebar entry, Settings-page button); a failure must not cost the hotkey
        try {
            commandPaletteButtons.start(() => this.open());
        } catch (error) {
            console.error('[Command Palette] Starting the touch openers failed:', error);
        }
    }

    cleanup() {
        try {
            for (const name of OWN_COMMANDS) unregisterCommand(name);
            document.removeEventListener('keydown', this.onKeyDown, true);
            commandPaletteButtons.stop();
            this.close();
            this.initialized = false;
        } catch (error) {
            console.error('[Command Palette] Disable failed part-way:', error);
        } finally {
            this.initialized = false;
        }
    }

    /** Whether the palette is on screen */
    get isOpen() {
        return Boolean(this.backdrop);
    }

    /**
     * @param {KeyboardEvent} event - A keystroke anywhere on the page
     */
    _onGlobalKeyDown(event) {
        if (!isPaletteHotkey(event)) return;

        // The palette's own box takes text, so the general rule would lock the
        // chord out of the thing it opened
        const insideSelf = this.isOpen && this.backdrop.contains(event.target);
        if (!insideSelf && isTypingTarget(event.target)) return;

        event.preventDefault();
        event.stopPropagation();
        this.toggle();
    }

    /** Open if closed, close if open */
    toggle() {
        if (this.isOpen) this.close();
        else this.open();
    }

    /** Draw the palette and take focus */
    open() {
        if (this.isOpen) return;

        this.commands = this._buildCommands();
        this._build();
        this._render('');

        // Saved layouts are a storage read and the palette is not going to wait
        // for one before drawing; they join the list a moment later. The list they join is this opening's:
        // a read that lands after a close and a reopen must not add them to the reopened list a second time
        const list = this.commands;
        this._addLayoutCommands(list).catch((error) => {
            console.error('[CommandPalette] Reading the saved layouts failed:', error);
        });
    }

    /** Take the palette down and give focus back */
    close() {
        if (!this.backdrop) return;

        document.removeEventListener('focusin', this.onFocusIn, true);
        this.backdrop.remove();
        this.backdrop = null;
        this.input = null;
        this.listEl = null;
        this.results = [];
        this.selected = 0;
    }

    /**
     * Everything the palette can do, in the order it should be offered.
     * @returns {Array<Object>} Commands
     */
    _buildCommands() {
        const commands = [];

        // Verbs sit in their own group rather than under "Panel", which would be
        // a lie in the one place the palette is telling you what a keystroke is
        // about to do
        const offered = registeredCommands();
        for (const entry of offered) {
            const group = entry.kind === 'verb' ? 'Action' : 'Panel';
            // The hint is searchable too: it says in plain words what the panel shows, which the name may not
            // (the "DPs" panel is found by typing "damage per second")
            commands.push(this._command(group, entry.name, entry.hint, entry.run, entry.hint, entry.kind));
        }

        // A tile with an `onOpen` is offered too, so a panel with a tile needs no command of its own. One
        // that has both is listed once: a command names the tiles it covers (`row`), and a tile whose name
        // equals an offered command's is the same entry under another group. Both only while that command
        // is offered, so a switched-off feature's tile entry comes back as it always did.
        const covered = new Set(offered.flatMap((entry) => entry.row || []));
        const named = new Set(offered.map((entry) => entry.name));

        // A retired row is offered only while it is on, as it is in the picker
        for (const row of listedRows(overlayPanel.settings, registeredRows())) {
            if (typeof row.onOpen !== 'function') continue;
            if (covered.has(row.key) || named.has(row.name)) continue;
            commands.push(this._command('Overlay row', row.name, 'Open what this tile summarises', () => row.onOpen()));
        }

        for (const setting of settingEntries()) {
            commands.push(
                this._command(
                    'Setting',
                    setting.label,
                    setting.group,
                    () => openSettings(setting.label, setting.id),
                    setting.group
                )
            );
            // What its help says, so the text on a button the setting adds finds it
            commands[commands.length - 1].detail = setting.help.toLowerCase();
        }

        return commands;
    }

    /**
     * @param {string} group - Which section it belongs to
     * @param {string} label - What it reads as
     * @param {string} hint - The dim text on the right
     * @param {Function} run - What selecting it does
     * @param {string} [extra] - Further text the query may match
     * @param {'panel'|'verb'} [kind='panel'] - Whether picking it is awaited and reported on
     * @returns {Object} A command
     */
    _command(group, label, hint, run, extra = '', kind = 'panel') {
        return { group, label, hint, run, kind, search: `${label} ${group} ${extra}`.toLowerCase() };
    }

    /**
     * Add the saved overlay layouts, once storage has answered.
     * @param {Array<Object>} forList - The command list of the opening that asked; another opening's is left alone
     * @returns {Promise<void>}
     */
    async _addLayoutCommands(forList = this.commands) {
        const names = await overlayPanel.listLayouts();
        if (!this.isOpen || this.commands !== forList || !names.length) return;

        // Ahead of the settings, which are the long tail — a palette is judged
        // by what it offers before you have typed anything
        const layouts = names.map((name) =>
            this._command('Overlay layout', `Layout: ${name}`, 'Switch the overlay to this arrangement', () =>
                overlayPanel.applyNamedLayout(name)
            )
        );
        const firstSetting = this.commands.findIndex((command) => command.group === 'Setting');
        const at = firstSetting < 0 ? this.commands.length : firstSetting;
        this.commands = [...this.commands.slice(0, at), ...layouts, ...this.commands.slice(at)];

        // A row moved to by hand stays highlighted; the layouts must not put Enter on another command
        const index = this.selected;
        const moved = index > 0 ? this.results[index] : null;
        this._render(this.input?.value || '');
        if (!moved) return;
        // Pushed past the result limit, the highlight holds its place in the list rather than returning to the top
        const found = this.results.indexOf(moved);
        this._select(found < 0 ? index : found);
    }

    _build() {
        this.backdrop = document.createElement('div');
        this.backdrop.id = PALETTE_ID;
        Object.assign(this.backdrop.style, {
            position: 'fixed',
            inset: '0',
            background: 'rgba(0, 0, 0, 0.45)',
            // Above every floating panel, including one that has just been
            // raised to the cap — the palette is what opens those panels, and
            // one that opens behind them is one you cannot use twice
            zIndex: String(PANEL_Z_CAP + 1),
            display: 'flex',
            alignItems: 'flex-start',
            justifyContent: 'center',
        });
        this.backdrop.addEventListener('mousedown', (event) => {
            if (event.target === this.backdrop) this.close();
        });

        const box = document.createElement('div');
        Object.assign(box.style, {
            marginTop: '12vh',
            width: 'min(560px, 92vw)',
            // The palette opens a text input immediately, so the mobile keyboard
            // is up for as long as it is — capped against the visible viewport
            // rather than the layout one so the result list does not end up
            // partly hidden behind the keyboard. Adapted from MWITools
            // src/features/mobile-viewport-fix.js, CC-BY-NC-SA-4.0, see
            // third-party/mwitools/.
            maxHeight: 'calc(var(--toolasha-visual-viewport-height, 100vh) * 0.7)',
            display: 'flex',
            flexDirection: 'column',
            background: COLORS.background,
            border: `1px solid ${COLORS.border}`,
            borderRadius: '10px',
            boxShadow: '0 16px 56px rgba(0, 0, 0, 0.7)',
            color: COLORS.text,
            overflow: 'hidden',
        });

        this.input = document.createElement('input');
        this.input.type = 'text';
        this.input.placeholder = 'Search panels, overlay rows, layouts and settings…';
        this.input.setAttribute('aria-label', 'Command palette');
        Object.assign(this.input.style, {
            background: 'transparent',
            border: 'none',
            borderBottom: `1px solid ${COLORS.border}`,
            color: COLORS.text,
            fontSize: '15px',
            outline: 'none',
            padding: '12px 14px',
            width: '100%',
        });
        this.input.addEventListener('input', () => this._render(this.input.value));
        this.input.addEventListener('keydown', (event) => this._onInputKeyDown(event));

        this.listEl = document.createElement('div');
        Object.assign(this.listEl.style, { overflowY: 'auto', padding: '4px 0' });

        box.append(this.input, this.listEl);
        this.backdrop.appendChild(box);
        document.body.appendChild(this.backdrop);

        // Focus stays here for as long as the palette is up: it is a keyboard
        // tool, and the game happily takes focus back on its own
        document.addEventListener('focusin', this.onFocusIn, true);
        this.input.focus();
    }

    /**
     * @param {FocusEvent} event - Focus moving anywhere on the page
     */
    _onFocusIn(event) {
        if (!this.backdrop || this.backdrop.contains(event.target)) return;
        this.input?.focus();
    }

    /**
     * @param {KeyboardEvent} event - A keystroke in the palette's own box
     */
    _onInputKeyDown(event) {
        const keys = {
            Escape: () => this.close(),
            ArrowDown: () => this._move(1),
            ArrowUp: () => this._move(-1),
            Enter: () => this._run(this.selected),
            Home: () => this._select(0),
            End: () => this._select(this.results.length - 1),
        };
        // Keys belong to the input method while it is composing: its Enter commits text, not a command
        const handler = event.isComposing || event.keyCode === 229 ? null : keys[event.key];
        if (!handler) {
            // Ordinary typing still must not reach the game, which listens for
            // single keys of its own
            event.stopPropagation();
            return;
        }

        event.preventDefault();
        event.stopPropagation();
        handler();
    }

    /**
     * @param {number} delta - -1 for up, 1 for down
     */
    _move(delta) {
        if (!this.results.length) return;
        // Wraps, because a list this short is faster to reach from the other end
        const next = (this.selected + delta + this.results.length) % this.results.length;
        this._select(next);
    }

    /**
     * @param {number} index - Which result to highlight
     */
    _select(index) {
        if (!this.results.length) return;
        this.selected = Math.max(0, Math.min(index, this.results.length - 1));
        this._paintSelection();
    }

    /** Show which row is selected, and keep it on screen */
    _paintSelection() {
        const rows = this.listEl?.children || [];
        for (let i = 0; i < rows.length; i++) {
            rows[i].style.background = i === this.selected ? COLORS.selected : 'transparent';
        }
        rows[this.selected]?.scrollIntoView?.({ block: 'nearest' });
    }

    /**
     * @param {number} index - Which result to run
     * @returns {Promise<void>} Settles once a verb has reported; immediately for a panel
     */
    async _run(index) {
        const command = this.results[index];
        if (!command) return;

        // Closed first: most of these open a panel, and a palette still sitting
        // over the panel it just summoned is one more keystroke to dismiss. A
        // verb closes first too — it is not going to draw anything to look at,
        // and leaving the palette up while it works would only invite a second
        // press of the same key
        this.close();

        if (command.kind !== 'verb') {
            try {
                command.run();
            } catch (error) {
                console.error(`[CommandPalette] "${command.label}" failed:`, error);
            }
            return;
        }

        // A verb has nothing on screen to stand for it, so the toast is not a
        // nicety — it is the entire result of the keystroke. Both branches
        // always say something: a verb that quietly did nothing and a verb that
        // threw look identical from the player's chair, and that was the bug
        try {
            const result = await command.run();
            showToast(verbResult(command.label, result));
        } catch (error) {
            console.error(`[CommandPalette] "${command.label}" failed:`, error);
            showToast(`${command.label} failed: ${oneLineReason(error)}`, { kind: 'error' });
        }
    }

    /**
     * @param {string} query - What has been typed so far
     */
    _render(query) {
        if (!this.listEl) return;

        this.results = filterCommands(this.commands, query);
        this.selected = 0;
        this.listEl.replaceChildren();

        if (!this.results.length) {
            const empty = document.createElement('div');
            empty.textContent = 'Nothing matches that.';
            Object.assign(empty.style, { color: COLORS.textDim, padding: '14px', fontSize: '13px' });
            this.listEl.appendChild(empty);
            return;
        }

        this.results.forEach((command, index) => this.listEl.appendChild(this._row(command, index)));
        this._paintSelection();
    }

    /**
     * @param {Object} command - What to draw
     * @param {number} index - Its place in the results
     * @returns {HTMLElement}
     */
    _row(command, index) {
        const row = document.createElement('div');
        row.setAttribute('role', 'option');
        row.dataset.commandLabel = command.label;
        Object.assign(row.style, {
            display: 'flex',
            alignItems: 'baseline',
            gap: '8px',
            cursor: 'pointer',
            fontSize: '13px',
            padding: '6px 14px',
        });

        const tag = document.createElement('span');
        tag.textContent = command.group;
        Object.assign(tag.style, {
            color: COLORS.accent,
            fontSize: '10px',
            textTransform: 'uppercase',
            letterSpacing: '0.04em',
            flex: '0 0 96px',
        });

        const label = document.createElement('span');
        label.textContent = command.label;
        label.style.flex = '1 1 auto';

        const hint = document.createElement('span');
        hint.textContent = command.hint || '';
        Object.assign(hint.style, {
            color: COLORS.textDim,
            fontSize: '11px',
            flex: '0 1 auto',
            textAlign: 'right',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            maxWidth: '40%',
        });

        row.append(tag, label, hint);
        row.addEventListener('mousemove', () => this._select(index));
        row.addEventListener('click', () => this._run(index));
        return row;
    }
}

const commandPalette = new CommandPalette();

export default commandPalette;
export { PALETTE_ID };
