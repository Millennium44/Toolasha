/**
 * What's New — the once-per-update popup, and the conservative-defaults policy.
 *
 * Two jobs that share one piece of bookkeeping. The bookkeeping is a stored
 * record of which build spoke last and which setting IDs the user has already
 * been shown; the popup announces whatever is new since, and the policy — for
 * people who would rather their script never changed itself — forces any newly
 * arrived on-by-default switch off before the features read it.
 *
 * ## Why the policy runs before features initialise
 *
 * A switch turned off *after* startup has already run once. The whole promise
 * of "new settings start off" is that the new thing never happens, so the
 * entrypoint calls `applyPolicy()` between loading settings and initialising
 * features, and `maybeShow()` only after the page is up.
 *
 * ## Why the state is per character
 *
 * Settings themselves are per character, so "which settings have you been
 * shown" has to be too — a policy applied for one character and assumed for
 * another would leave the second character's new switches on.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import storage from '../../core/storage.js';
import settingsStorage from '../../core/settings-storage.js';
import { getAllSettingIds, getSettingDefinition } from '../../core/settings-schema.js';
import {
    SETTING_PRESETS,
    DEFAULT_PRESET_ID,
    COMBINABLE_PRESET_IDS,
    applyPresets,
    getPreset,
    captureBulkOwner,
    isBulkOwnerCurrent,
} from './setting-presets.js';
import {
    buildIdentity,
    identityChanged,
    describeUpdate,
    isDowngrade,
    newSettingIds,
    conservativeOverrides,
    REOFFERED_SETTINGS,
    reofferedSettingIds,
    unofferedSettingIds,
    markOffered,
} from './whats-new-core.js';
import { pricingRowsLocked, IRON_COW_SETTINGS, ownValuesOfCopied } from './iron-cow-mode.js';
import { registerFloatingPanel, unregisterFloatingPanel, bringPanelToFront } from '../../utils/panel-z-index.js';
import { applyTouchTarget } from '../../utils/touch-target.js';
import { openSettings } from '../ui/command-palette.js';
import { askChoice } from '../../utils/choice-dialog.js';
import { showToast } from '../../utils/toast.js';
import { scrollSimulator, toolashaRoot } from '../../utils/bundle-bridge.js';
import { filterChangelogSince } from './changelog-markers.js';
import {
    createPricingSideSelect,
    syncPricingSideSelect,
    applyPricingSideChoice,
} from '../../utils/pricing-side-select.js';
import forkChangelog from 'virtual:fork-changelog';
import forkOverview from 'virtual:fork-overview';
import { markToolashaSurface } from '../../utils/surface-marker.js';
import { GAME_COLORS, GAME_FRAME, styleGameButton } from '../../utils/game-look.js';
import { parseShorthandAmount } from '../../utils/number-parser.js';

/** The "apply the ticked presets" button's value in the first-run questions. */
const APPLY_TICKED = 'applyTicked';

/**
 * What the preset questions add to their button list: a button that applies Essentials plus whatever is ticked, and
 * the tick boxes for the presets that combine.
 * @returns {{buttons: Object[], checkboxes: Object[]}}
 */
function presetQuestionParts() {
    const essentials = getPreset('essentials');
    return {
        buttons: [
            { value: essentials.id, label: essentials.label, hint: essentials.description },
            {
                value: APPLY_TICKED,
                label: 'Apply ticked',
                needsTick: true,
                hint: 'Essentials plus every preset ticked above. Anything in none of them is switched off.',
            },
        ],
        checkboxes: COMBINABLE_PRESET_IDS.map((id) => getPreset(id)).map((preset) => ({
            value: preset.id,
            label: preset.label,
            hint: preset.description,
        })),
    };
}

/**
 * The preset ids an answer means: one preset's id, or the ticked boxes.
 * @param {string|null} answer
 * @param {Set<string>} checked
 * @returns {string[]|null} null when the answer is not a preset
 */
function answerPresetIds(answer, checked) {
    if (answer === APPLY_TICKED) {
        const ids = COMBINABLE_PRESET_IDS.filter((id) => checked.has(id));
        return ids.length > 0 ? ids : ['essentials'];
    }
    return answer && getPreset(answer) ? [answer] : null;
}

/**
 * @param {string[]} ids
 * @returns {string}
 */
function presetLabels(ids) {
    return ids.map((id) => getPreset(id)?.label || id).join(' + ');
}

const STATE_KEY_PREFIX = 'whatsNew_state';

/**
 * The new settings an earlier load recorded but never showed, and not new again on this load.
 *
 * `ids`/`off` are the ones this build has, to list now. `kept`/`keptOff` are the ones it does not have (an older
 * build, or a device behind this one): they stay on the record untouched, so the newer build lists them when it
 * returns, since by then they are known and would otherwise never be new again.
 * @param {Object} stored - The saved record
 * @param {Array<string>} schemaIds - This build's settings
 * @param {Array<string>} fresh - The settings new on this load
 * @returns {{ids: Array<string>, off: Array<string>, kept: Array<string>, keptOff: Array<string>}}
 */
function unshownCarry(stored, schemaIds, fresh) {
    const inSchema = new Set(schemaIds);
    const isFresh = new Set(fresh);
    const all = [
        ...new Set(
            (Array.isArray(stored?.unshownIds) ? stored.unshownIds : []).filter(
                (id) => typeof id === 'string' && !isFresh.has(id)
            )
        ),
    ];
    const storedOff = new Set(Array.isArray(stored?.unshownOff) ? stored.unshownOff : []);
    const ids = all.filter((id) => inSchema.has(id));
    const kept = all.filter((id) => !inSchema.has(id));
    return {
        ids,
        off: ids.filter((id) => storedOff.has(id)),
        kept,
        keptOff: kept.filter((id) => storedOff.has(id)),
    };
}

/**
 * Put text on the clipboard; the async API where it exists, a hidden textarea
 * and `execCommand` where it does not — the same fallback the diagnostics
 * section uses, kept local rather than shared because the two are small enough
 * that a shared module would cost more to find than to duplicate.
 * @param {string} text - What to copy
 * @returns {Promise<boolean>} True when something accepted the text
 */
async function writeToClipboard(text) {
    try {
        if (navigator?.clipboard?.writeText) {
            await navigator.clipboard.writeText(text);
            return true;
        }
    } catch {
        /* fall through to the textarea */
    }
    try {
        const area = document.createElement('textarea');
        area.value = text;
        area.setAttribute('readonly', '');
        area.style.cssText = 'position:fixed; top:-1000px; left:-1000px; opacity:0;';
        document.body.appendChild(area);
        area.select();
        const ok = document.execCommand ? document.execCommand('copy') : false;
        area.remove();
        return Boolean(ok);
    } catch {
        return false;
    }
}

/**
 * The first-run answer that opens the character picker instead of applying a
 * preset. A sentinel rather than a preset id so `getPreset` never matches it and
 * the copy path stays distinct from "apply this bundle".
 */
export const COPY_FROM_CHARACTER = '__copyFromCharacter';

/** The first-run answer that leaves every setting exactly as it is. */
export const NO_CHANGE = '__noChange';

// The game's own panel look: plain frame, white headings, quiet divider lines. `accent` is kept as a name for
// headings and links, but it is the plain text color now, not a hue.
const COLORS = {
    background: GAME_COLORS.background,
    border: GAME_COLORS.border,
    accent: GAME_COLORS.text,
    text: GAME_COLORS.text,
    dim: GAME_COLORS.textDim,
    body: 'rgba(231, 231, 231, 0.8)',
};

/**
 * Decode the handful of HTML entities the changelog carries. The source is
 * markdown that occasionally escapes angle brackets and quotes (e.g. the
 * "&lt;name&gt; has …" announcement shape), and this popup shows it as plain
 * text, so the escapes have to come back to the characters they stand for.
 * `&amp;` is decoded last so an escaped entity like `&amp;lt;` does not become
 * `<`.
 * @param {string} text
 * @returns {string}
 */
function decodeEntities(text) {
    return String(text)
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&#34;/g, '"')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&amp;/g, '&');
}

/**
 * Append one line's worth of inline-formatted content to a parent node, built
 * as real DOM nodes rather than injected HTML. `**bold**` becomes a bold span,
 * `` `code` `` is shown as its inner text with the backticks stripped, and HTML
 * entities are decoded. The changelog is build-embedded and therefore trusted,
 * but nodes are constructed anyway so no markdown is ever parsed as HTML.
 * @param {Node} parent
 * @param {string} text
 * @private
 */
function appendInline(parent, text) {
    const pattern = /\*\*([^*]+?)\*\*|`([^`]+?)`/g;
    let lastIndex = 0;
    let match;
    while ((match = pattern.exec(text)) !== null) {
        if (match.index > lastIndex) {
            parent.appendChild(document.createTextNode(decodeEntities(text.slice(lastIndex, match.index))));
        }
        if (match[1] !== undefined) {
            const strong = document.createElement('span');
            strong.style.fontWeight = '700';
            strong.textContent = decodeEntities(match[1]);
            parent.appendChild(strong);
        } else {
            parent.appendChild(document.createTextNode(decodeEntities(match[2])));
        }
        lastIndex = pattern.lastIndex;
    }
    if (lastIndex < text.length) {
        parent.appendChild(document.createTextNode(decodeEntities(text.slice(lastIndex))));
    }
}

/**
 * Render a slice of the embedded fork markdown into `root` as readable DOM.
 *
 * A tiny, dependency-free markdown-to-DOM pass: `##` section headings are
 * skipped (the "Unreleased — branch …" line is not for the reader), `###`
 * becomes an accented heading, `-` becomes a bullet, anything else non-blank is
 * a paragraph, and every text run is inline-formatted through `appendInline`.
 * Shared by the changelog and the newcomer overview.
 * @param {Node} root - Container to append rendered nodes to
 * @param {string} markdown - The embedded markdown to render
 */
function renderForkMarkdown(root, markdown) {
    const lines = String(markdown).split('\n');
    for (const raw of lines) {
        const line = raw.replace(/\s+$/, '');
        if (!line.trim()) continue; // spacing comes from element margins
        if (/^##\s/.test(line)) continue; // the "Unreleased — branch …" heading is not shown
        const heading = line.match(/^###\s+(.+)/);
        if (heading) {
            const el = document.createElement('div');
            Object.assign(el.style, {
                fontWeight: '700',
                color: COLORS.accent,
                margin: '10px 0 4px',
                fontSize: '12.5px',
            });
            appendInline(el, heading[1]);
            root.appendChild(el);
            continue;
        }
        const bullet = line.match(/^-\s+(.+)/);
        if (bullet) {
            const el = document.createElement('div');
            Object.assign(el.style, { margin: '2px 0', color: COLORS.body, lineHeight: '1.4' });
            el.appendChild(document.createTextNode('• '));
            appendInline(el, bullet[1]);
            root.appendChild(el);
            continue;
        }
        const paragraph = document.createElement('div');
        Object.assign(paragraph.style, { margin: '4px 0', color: COLORS.body, lineHeight: '1.4' });
        appendInline(paragraph, line);
        root.appendChild(paragraph);
    }
}

/** How many changelog entries the popup shows on one page. */
const CHANGELOG_PAGE_SIZE = 30;

/**
 * The one line `sliceForkChangelog` (build time) or `filterChangelogSince`
 * (run time) appends when entries were left out — matched loosely, the same
 * way `changelog-markers.js` matches it, because the load-bearing part is the
 * count and the sentence's opening, not its exact wording.
 */
const OMISSION_RE = /\n\n((?:\d+|One) more changes? (?:are|is) not shown here[^\n]*)$/;

/**
 * Split the (already run-time filtered) changelog markdown into whole `###`
 * entries, so the popup can hand out thirty at a time instead of one long
 * scroll.
 *
 * The head — whatever comes before the first entry, normally just the
 * "## Unreleased" heading `renderForkMarkdown` skips anyway — and the
 * omission paragraph are pulled out separately rather than treated as entries
 * of their own, because neither belongs to a single page: the head only makes
 * sense ahead of the first entry, and the omission line describes everything
 * past what shipped, not past whichever page happens to be showing.
 * @param {string} markdown - Changelog markdown, already filtered for what
 *   this player has not seen
 * @returns {{head: string, entries: Array<string>, omission: string}}
 */
function splitChangelogEntries(markdown) {
    const lines = String(markdown).split('\n');
    const starts = [];
    for (let i = 0; i < lines.length; i++) {
        if (/^###\s/.test(lines[i])) starts.push(i);
    }
    if (starts.length === 0) return { head: String(markdown).trim(), entries: [], omission: '' };

    const head = lines.slice(0, starts[0]).join('\n').trim();
    const entries = starts.map((from, i) =>
        lines
            .slice(from, starts[i + 1] ?? lines.length)
            .join('\n')
            .trim()
    );

    // The omission paragraph, when there is one, rides at the tail of the last
    // entry's text — nothing marks where the entry ends and the paragraph
    // after it begins except the blank line between them — so it is peeled off
    // there rather than found as an entry of its own.
    const last = entries[entries.length - 1];
    const omissionMatch = OMISSION_RE.exec(last);
    let omission = '';
    if (omissionMatch) {
        omission = omissionMatch[1];
        entries[entries.length - 1] = last.slice(0, omissionMatch.index).trim();
    }
    return { head, entries, omission };
}

/**
 * The markdown for one page: the head only on page 1, that page's slice of
 * entries, and the omission line only on the last page.
 * @param {{head: string, entries: Array<string>, omission: string}} parsed
 * @param {number} page - 1-based page number, clamped into range
 * @param {number} pageSize
 * @returns {string}
 */
function changelogPage(parsed, page, pageSize) {
    const { head, entries, omission } = parsed;
    const totalPages = Math.max(1, Math.ceil(entries.length / pageSize));
    const clamped = Math.min(Math.max(1, page), totalPages);
    const slice = entries.slice((clamped - 1) * pageSize, clamped * pageSize);
    const parts = [];
    if (clamped === 1 && head) parts.push(head);
    parts.push(...slice);
    if (clamped === totalPages && omission) parts.push(omission);
    return parts.join('\n\n');
}

/**
 * What switching a re-offered setting on does for this particular player, when that depends on
 * saved state. Without it the popup could say "nothing changes" to someone it changes things for.
 * @param {string} id - The setting id of an entry on `REOFFERED_SETTINGS`
 * @returns {string|null}
 */
function reofferDetail(id) {
    if (id !== 'simulateScrollEffects') return null;
    const count = scrollSimulator()?.getSelectedScrollCount?.();
    if (!count) return null;
    return (
        `${count} scroll${count === 1 ? '' : 's'} already selected: switching this on applies ` +
        `${count === 1 ? 'it' : 'them'} to your figures right away.`
    );
}

class WhatsNew {
    constructor() {
        this.panel = null;
        this._pending = null;
        this._keyHandler = null;
        // The last update's popup contents, so the settings-panel button can
        // reopen it after it was dismissed (kept in memory for this session,
        // persisted below so it survives a refresh).
        this._shownData = null;
        // The new settings this load recorded as unshown: {key, ids}, cleared once a popup draws them
        this._unshown = null;
    }

    /**
     * Put text on the clipboard. A method rather than a bare module call so a
     * test can replace it, the same way `_pickSourceCharacter` is replaced
     * elsewhere in this file.
     * @param {string} text - What to copy
     * @returns {Promise<boolean>} True when something accepted the text
     * @private
     */
    _writeClipboard(text) {
        return writeToClipboard(text);
    }

    /** @private */
    _stateKey() {
        return `${STATE_KEY_PREFIX}_${dataManager.getCurrentCharacterId() || 'default'}`;
    }

    /**
     * Where the last shown popup's contents are cached for reopening. Global, not
     * per-character: the changelog and a build's new settings are the same for
     * every character, and "reopen the update notes" wants the latest either way.
     * @private
     */
    _snapshotKey() {
        return `${STATE_KEY_PREFIX}_lastShown`;
    }

    /**
     * Remember an update's popup contents so {@link reopen} can show them again —
     * in memory now, and persisted (the Set flattened to an array) for later
     * sessions. Called whether or not the popup is actually shown, so the reopen
     * button works even for someone who has the after-update popup turned off.
     * @private
     */
    _rememberShown(data) {
        this._shownData = data;
        const serial = {
            headline: data.headline,
            forkChanged: Boolean(data.forkChanged),
            newIds: Array.isArray(data.newIds) ? data.newIds : [],
            reoffered: Array.isArray(data.reoffered) ? data.reoffered : [],
            turnedOff: [...(data.turnedOff || [])],
            isNewcomer: Boolean(data.isNewcomer),
            sinceVersion: data.sinceVersion || null,
        };
        storage
            .setJSON(this._snapshotKey(), serial, 'settings')
            .catch((error) => console.error('[WhatsNew] Saving the update snapshot failed:', error));
    }

    /** Load the persisted last-shown popup contents, or null. @private */
    async _loadShownSnapshot() {
        const stored = await storage.getJSON(this._snapshotKey(), 'settings', null);
        if (!stored) return null;
        return {
            headline: stored.headline || "Toollennium — what's new",
            forkChanged: Boolean(stored.forkChanged),
            newIds: Array.isArray(stored.newIds) ? stored.newIds : [],
            reoffered: Array.isArray(stored.reoffered) ? stored.reoffered : [],
            turnedOff: new Set(stored.turnedOff || []),
            isNewcomer: Boolean(stored.isNewcomer),
            sinceVersion: stored.sinceVersion || null,
        };
    }

    /**
     * Reopen the update popup on demand — the after-update popup is one-shot and a
     * stray click dismisses it, so this is the way back to the changelog and the
     * update's new settings. Prefers the last shown contents (this session, or the
     * persisted snapshot); with none — nothing has updated since install, or the
     * popup is turned off and none was ever cached — it still opens on the bundled
     * changelog so the button is never dead.
     */
    async reopen() {
        try {
            const data = this._shownData || (await this._loadShownSnapshot());
            this._buildPanel(
                data || {
                    headline: "Toollennium — what's new",
                    forkChanged: false,
                    newIds: [],
                    reoffered: [],
                    turnedOff: new Set(),
                    isNewcomer: false,
                    sinceVersion: null,
                }
            );
        } catch (error) {
            console.error('[WhatsNew] Reopening the update popup failed:', error);
        }
    }

    /** @private */
    _identity() {
        return buildIdentity(toolashaRoot() || {});
    }

    /**
     * Reconcile the stored record with this build. Runs before features
     * initialise, because the conservative policy has to land before anything
     * reads the settings it changes.
     */
    async applyPolicy() {
        try {
            // The settings read this load fell back to defaults. This method's own reads can still succeed a
            // moment later, but every decision below (the newDefaultsOff switch, the preset offer) would then
            // be made against the shipped defaults instead of the player's settings, and recorded as done.
            if (config.characterSettingsLoaded === false) {
                console.warn('[WhatsNew] The saved settings were not read this load; skipping reconciliation');
                return;
            }
            const current = this._identity();
            // A setting this page does not offer (`hidden`: no row in Settings) is left out altogether: not listed,
            // not switched off and not recorded as known, so it is new on the first load that offers it
            const offeredSchemaIds = getAllSettingIds().filter((id) => !getSettingDefinition(id)?.hidden);
            // `tryGet`, not `getJSON`: a timed-out or failed read answers the
            // `null` fallback, which is indistinguishable from "never stored"
            // and would hand a player with years of settings the fresh-install
            // dialog while storage was merely not answering.
            const stateKey = this._stateKey();
            const probed = await storage.tryGet(stateKey, 'settings');
            if (probed === null) {
                console.warn('[WhatsNew] Could not read the update state; skipping reconciliation this load');
                return;
            }
            const stored = probed.found ? storage.parseJSON(probed.value, stateKey, null) : null;

            // First run of the what's-new system. Two very different people
            // land here: a genuinely fresh install, and somebody arriving from
            // another build of Toolasha — usually the upstream fork, which
            // saves its settings under the same keys. The saved map's keys are
            // a fingerprint of the schema that wrote it, so the settings this
            // fork added are computable even though the other script never ran
            // a line of our code.
            if (!stored) {
                const storedRead = await config.tryStoredSettingIds();
                if (!storedRead.readable) {
                    // Same rule as the state read above: "could not read" is
                    // not "nothing saved", and nothing is recorded so the
                    // next good load reconciles normally.
                    console.warn(
                        '[WhatsNew] Could not read the saved settings; skipping the first-run offer this load'
                    );
                    return;
                }
                const storedIds = storedRead.ids;
                // Whether there is another character to copy settings from — the
                // one-click "make this alt like my main" a fresh character wants.
                const canCopy = (await config.getKnownCharacterCount()) > 1;
                if (!storedIds || storedIds.length === 0) {
                    // Nothing saved at all: a genuinely fresh install. Nobody
                    // has opinions yet, so the useful question is not "which of
                    // these 40 new switches" but "what kind of player are you".
                    await this._offerFirstRunPreset(current, canCopy);
                } else {
                    const inherited = newSettingIds(offeredSchemaIds, storedIds);
                    if (inherited.length > 0) {
                        await this._offerFirstRunChoice(inherited, current, canCopy);
                    } else if (canCopy) {
                        // A fresh alt that inherited a complete settings map has
                        // nothing new to reconcile, but "set me up like my main"
                        // is still the thing it wants — so offer just that.
                        await this._offerCopyOnly(current);
                    }
                }
                // Everything on the re-offer list counts as offered: a first run (or a fresh alt)
                // already has the current default, so there is nothing to look at again
                await this._saveState(current, offeredSchemaIds, markOffered(null, REOFFERED_SETTINGS));
                return;
            }

            const fresh = newSettingIds(offeredSchemaIds, stored.knownIds || []);
            const changed = identityChanged(stored, current);
            // Settings that existed before and are worth another look: shown once, only to someone who
            // has them off, and never switched on here. A state from before this field has offered none.
            const unoffered = unofferedSettingIds(REOFFERED_SETTINGS, stored.offeredIds);
            const reoffer = reofferedSettingIds(REOFFERED_SETTINGS, stored.offeredIds, (id) =>
                Boolean(config.getSetting(id, getSettingDefinition(id)?.default ?? false))
            );
            // New settings an earlier load recorded but never showed: the page closed or reloaded between this
            // reconcile and the popup (a dev build's second reload lands there often). They are listed again;
            // the policy above is never applied to them twice, and "kept off" is carried as it was.
            const carried = unshownCarry(stored, offeredSchemaIds, fresh);
            if (!changed && fresh.length === 0 && unoffered.length === 0 && carried.ids.length === 0) return;

            // An older build of the same fork than the one that last ran: nothing was updated, so a version
            // change alone says nothing. Settings this build genuinely has not seen are still announced.
            const downgraded = isDowngrade(stored, current);

            let turnedOff = [];
            if (fresh.length > 0 && config.getSetting('whatsNew_newDefaultsOff')) {
                const candidates = conservativeOverrides(fresh, getSettingDefinition);
                if (candidates.length > 0) {
                    // Only a setting the player has never changed is held back: one they set themselves is
                    // their choice, whatever this reconcile thinks is new. A stamp record that cannot be
                    // read holds nothing back, since leaving a new default on is the milder mistake.
                    const playerSet = await config.tryPlayerChangedSettingIds();
                    if (playerSet.readable) {
                        const inUse = await this._sharedIdsInUse(candidates);
                        turnedOff = candidates.filter((id) => !playerSet.ids.has(id) && !inUse.has(id));
                    }
                }
                for (const id of turnedOff) config.setSetting(id, false);
            }

            const shownNew = [...carried.ids, ...fresh];
            const shownOff = new Set([...carried.off, ...turnedOff]);
            // A re-offer alone (nothing new, same build) still speaks; a mark with nothing to show does not
            if ((changed && !downgraded) || shownNew.length > 0 || reoffer.length > 0) {
                this._pending = {
                    // Only a re-offer to speak of on a build that did not change: "New in <version>" would
                    // claim an update that did not happen
                    headline:
                        (!changed || downgraded) && shownNew.length === 0
                            ? 'Settings worth another look'
                            : describeUpdate(stored, current),
                    forkChanged: Boolean(stored.fork && stored.fork !== current.fork),
                    newIds: shownNew,
                    reoffered: reoffer,
                    turnedOff: shownOff,
                    isNewcomer: false,
                    // What the changelog gets filtered against. Only within one
                    // fork: forks share version numbers, so "3.46.0" from another
                    // build names no point in this fork's history and would order
                    // against our markers as if it did.
                    sinceVersion: stored.fork === current.fork ? stored.version || null : null,
                };
            }

            // Recorded now rather than after the popup, so a closed tab cannot
            // re-run the policy and flip a switch the user turned back on, or
            // offer the same setting a second time
            // The known list only grows: an older build's smaller schema must not shrink it, or the next
            // upgrade would announce every setting in between as new (and, with new defaults off, switch
            // them off). The version still moves, so the changelog filter follows the build that ran.
            // The new settings stay listed as unshown until a popup has drawn them (maybeShow clears them), and
            // the ones this build lacks are kept for the build that has them
            const unshown = {
                ids: [...carried.kept, ...shownNew],
                off: [...carried.keptOff, ...shownNew.filter((id) => shownOff.has(id))],
            };
            await this._saveState(
                current,
                [...new Set([...(stored.knownIds || []), ...offeredSchemaIds])],
                markOffered(stored.offeredIds, REOFFERED_SETTINGS),
                unshown,
                stateKey
            );
            this._unshown = shownNew.length ? { key: stateKey, ids: shownNew } : null;
        } catch (error) {
            console.error('[WhatsNew] Reconciling the update state failed:', error);
        }
    }

    /**
     * The device-wide settings among `ids` that another character has already run with. This record is per
     * character, so an alt that has not been opened for a while finds them new; switching one off for it
     * would switch it off for every character. A record that cannot be read counts as in use: leaving a new
     * default on is the milder mistake.
     * @param {Array<string>} ids - Settings about to be switched off
     * @returns {Promise<Set<string>>} The ones to leave alone
     * @private
     */
    async _sharedIdsInUse(ids) {
        const sharedIds = new Set(settingsStorage.sharedSettingIds());
        const shared = ids.filter((id) => sharedIds.has(id));
        if (shared.length === 0) return new Set();

        // The last two are not characters: the cached popup, and the record of a run with nobody logged in
        const notOthers = [this._stateKey(), this._snapshotKey(), `${STATE_KEY_PREFIX}_default`];
        const keys = await storage.tryGetAllKeys('settings');
        if (!Array.isArray(keys)) return new Set(shared);

        const known = new Set();
        for (const key of keys) {
            if (!String(key).startsWith(`${STATE_KEY_PREFIX}_`) || notOthers.includes(key)) continue;
            const probed = await storage.tryGet(key, 'settings');
            if (probed === null) return new Set(shared);
            const record = probed.found ? storage.parseJSON(probed.value, key, null) : null;
            for (const id of Array.isArray(record?.knownIds) ? record.knownIds : []) known.add(id);
        }
        return new Set(shared.filter((id) => known.has(id)));
    }

    /**
     * The one-time choice for someone arriving with another build's settings.
     *
     * A returning user already has opinions saved, so the safe answer is to
     * touch nothing — "Keep my current settings" is the default and the primary
     * button. The presets follow it, for the person who would rather start from
     * a known configuration than reconcile a fork's worth of new switches by
     * hand. The two kinds of answer are not symmetric, and the message says so:
     * keeping changes nothing, whereas a preset overwrites what is there — which
     * is why `applyPreset` snapshots first, so Restore in the Toolasha tab can
     * walk it back.
     *
     * Awaited before features initialise, deliberately: "keep my current
     * settings" is only true if the new features never run — a feature switched
     * off after startup has already announced itself. The page underneath is the
     * game, which works fine while this waits; closing the dialog counts as
     * keeping things as they were, because the person who dismisses a dialog
     * unread is exactly the person who did not ask for new behaviour.
     *
     * @param {Array<string>} inherited - Setting IDs this fork adds over the
     *   build whose settings were found
     * @param {{fork: string, version: string}} current - This build
     * @private
     */
    async _offerFirstRunChoice(inherited, current, canCopy = false) {
        const candidates = conservativeOverrides(inherited, getSettingDefinition);
        const inUse = await this._sharedIdsInUse(candidates);
        const conservative = candidates.filter((id) => !inUse.has(id));
        const parts = presetQuestionParts();
        const checked = new Set();
        const answer = await askChoice({
            checkboxes: parts.checkboxes,
            checked,
            title: `Welcome to ${current.fork}`,
            message:
                `This build has ${inherited.length} setting${inherited.length === 1 ? '' : 's'} that did not exist ` +
                `in the version your settings came from. ${conservative.length} of them switch new behaviour on by ` +
                'default.\n\n' +
                'Keeping your settings changes nothing. A preset replaces your current settings — you can undo it ' +
                'later with Restore in the Toollennium tab.',
            choices: [
                {
                    value: 'keepCurrent',
                    label: 'Keep my current settings',
                    tone: 'primary',
                    hint:
                        'Change nothing — leave every setting exactly where it is now. New features stay off ' +
                        'until you turn them on.',
                },
                ...(canCopy ? [this._copyChoice()] : []),
                ...parts.buttons,
                ...SETTING_PRESETS.filter((preset) => preset.id === DEFAULT_PRESET_ID).map((preset) => ({
                    value: preset.id,
                    label: preset.label,
                    hint: preset.description,
                })),
            ],
        });

        // Copying from another character resolves the whole question — the copied
        // map is the answer, so nothing below runs. A cancelled pick falls
        // through to the safe "keep current" path.
        if (answer === COPY_FROM_CHARACTER && (await this._offerCopyFromCharacter(current))) {
            return;
        }

        // A real preset id — and only a real preset id — takes the preset path.
        // `keepCurrent` and dismissal (null) both fall through to the safe path,
        // because the user asked for either "no change" or nothing at all.
        const chosenIds = answerPresetIds(answer, checked);
        if (chosenIds) {
            const owner = captureBulkOwner();
            const applied = await applyPresets(chosenIds);
            // The character changed mid-write and nothing was written: announce nothing
            if (!isBulkOwnerCurrent(owner)) return;
            // A null result means nothing was written (the undo snapshot could not be saved); fall to the
            // keep-current path below rather than announcing a switch that did not happen
            if (applied) {
                this._pending = {
                    headline: `Switched to ${current.fork} ${current.version} — ${presetLabels(chosenIds)} preset`,
                    forkChanged: true,
                    newIds: [],
                    turnedOff: new Set(),
                    isNewcomer: true,
                };
                return;
            }
        }

        // The safe path: keep every current value, and hold the conservative
        // policy so genuinely-new on-by-default switches stay off until asked
        // for. Dismissal lands here too — the person who closes a dialog unread
        // is exactly the person who least wants their config touched — but a
        // plain dismissal (Escape, or a click outside) must not turn anything
        // on, including the policy switch itself. Every other way of landing
        // here — clicking "Keep my current settings", or backing out of a
        // "Copy from another character" pick — is a choice the person actually
        // made, so it still persists the policy the same as before.
        if (answer !== null) {
            config.setSetting('whatsNew_newDefaultsOff', true);
        }
        for (const id of conservative) config.setSetting(id, false);

        // The full popup still follows after startup, live switches and all —
        // the choice was wholesale, and the list is where it gets refined
        this._pending = {
            headline: `Switched to ${current.fork} ${current.version}`,
            forkChanged: true,
            newIds: inherited,
            turnedOff: new Set(conservative),
            isNewcomer: true,
        };
    }

    /**
     * The first thing a brand-new install is asked.
     *
     * On a fresh install every switch is at its default, which is very nearly
     * "everything on" — hundreds of features arriving at once for somebody who
     * has not yet decided which parts of the game they play. A preset is a
     * one-click answer to that, and the settings panel keeps the same buttons
     * for whenever they change their mind.
     *
     * Awaited before features initialise for the same reason the inherited-
     * settings question is: a feature switched off after startup has already
     * run once. Dismissing the dialog — Escape, or clicking away — is "No
     * change": every setting is left exactly as it is. That is the safe answer
     * both for a fresh install (whose defaults are already what "no change"
     * means) and for a character that reached this from the settings-panel
     * button with settings worth keeping.
     *
     * @param {{fork: string, version: string}} current - This build
     * @param {boolean} [canCopy=false] - Whether another character can be copied from
     * @private
     */
    async _offerFirstRunPreset(current, canCopy = false) {
        try {
            const defaults = getPreset(DEFAULT_PRESET_ID);
            const parts = presetQuestionParts();
            const checked = new Set();
            const answer = await askChoice({
                checkboxes: parts.checkboxes,
                checked,
                title: `Welcome to ${current.fork}`,
                message:
                    'Toollennium ships several hundred features. Pick a starting point (tick several to combine them) and the rest stay out of your ' +
                    'way — you can change any of it, or apply a different preset, from the Toollennium tab in ' +
                    'Settings.',
                choices: [
                    { value: DEFAULT_PRESET_ID, label: defaults.label, hint: defaults.description, tone: 'primary' },
                    {
                        value: NO_CHANGE,
                        label: 'No change',
                        hint: 'Close without changing anything — leave every setting exactly as it is now.',
                    },
                    ...(canCopy ? [this._copyChoice()] : []),
                    ...parts.buttons,
                ],
            });

            // Copying from another character settles it, whether or not it
            // succeeds — a cancelled pick means "no change", not "reset me".
            if (answer === COPY_FROM_CHARACTER) {
                await this._offerCopyFromCharacter(current);
                return;
            }

            const chosenIds = answerPresetIds(answer, checked);
            if (chosenIds) {
                const owner = captureBulkOwner();
                const applied = await applyPresets(chosenIds);
                if (!isBulkOwnerCurrent(owner)) return;
                // Nothing was written when the undo snapshot failed: fall through to the "no change" announcement
                if (applied) {
                    this._pending = {
                        headline: `Installed ${current.fork} ${current.version} — ${presetLabels(chosenIds)} preset`,
                        forkChanged: false,
                        newIds: [],
                        turnedOff: new Set(),
                        isNewcomer: true,
                    };
                    return;
                }
            }

            // "No change", or a dismissal: apply nothing. The overview still
            // follows for a first-timer, but not one setting is touched.
            this._pending = {
                headline: `${current.fork} ${current.version}`,
                forkChanged: false,
                newIds: [],
                turnedOff: new Set(),
                isNewcomer: true,
            };
        } catch (error) {
            console.error('[WhatsNew] Offering the first-run preset failed:', error);
        }
    }

    /**
     * The "copy from another character" option, shared by every first-run
     * prompt.
     * @private
     */
    _copyChoice() {
        return {
            value: COPY_FROM_CHARACTER,
            label: 'Copy from another character',
            hint: 'Use the settings from one of your other characters — the quickest way to set up an alt.',
        };
    }

    /**
     * Pick a character to copy from, and copy it. A no-op that returns false when
     * there is nothing to copy or the pick is cancelled, so the caller can fall
     * back to its own safe answer.
     *
     * @param {{fork: string, version: string}} current - This build, for the headline
     * @returns {Promise<boolean>} True when settings were copied
     * @private
     */
    async _offerCopyFromCharacter(current) {
        const candidates = await config.charactersWithSettings();
        if (!candidates.length) {
            return false;
        }
        const sourceId = await this._pickSourceCharacter(candidates);
        if (!sourceId) {
            return false;
        }
        const result = await config.copySettingsFromCharacter(sourceId, IRON_COW_SETTINGS, ownValuesOfCopied);
        if (!result?.success) {
            if (result?.notKept) showToast(result.error, { kind: 'error', duration: 0 });
            return false;
        }
        const source = candidates.find((character) => String(character.id) === String(sourceId));
        this._pending = {
            headline: `Set up as ${current.fork} ${current.version} — copied from ${source?.name || sourceId}`,
            forkChanged: false,
            newIds: [],
            turnedOff: new Set(),
            isNewcomer: true,
        };
        return true;
    }

    /**
     * The minimal prompt for a fresh alt that already has a full settings map:
     * keep what it has, or copy from another character.
     * @param {{fork: string, version: string}} current - This build
     * @private
     */
    async _offerCopyOnly(current) {
        const answer = await askChoice({
            title: `Welcome to ${current.fork}`,
            message: 'Set this character up from one of your other characters, or keep what it has now.',
            choices: [
                {
                    value: 'keep',
                    label: 'Keep current settings',
                    tone: 'primary',
                    hint: 'Leave this character exactly as it is.',
                },
                this._copyChoice(),
            ],
        });
        if (answer === COPY_FROM_CHARACTER) {
            await this._offerCopyFromCharacter(current);
        }
    }

    /**
     * A scrollable list of characters to copy settings from — one row each,
     * because an account can have well over a hundred and a wall of choice-dialog
     * buttons would not fit. Resolves to the chosen id, or null on cancel/escape.
     *
     * @param {Array<{id: string, name: string}>} candidates
     * @returns {Promise<string|null>}
     * @private
     */
    _pickSourceCharacter(candidates) {
        return new Promise((resolve) => {
            const backdrop = document.createElement('div');
            Object.assign(backdrop.style, {
                position: 'fixed',
                inset: '0',
                background: 'rgba(0,0,0,0.55)',
                zIndex: String(config.Z_FLOATING_PANEL + 1),
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
            });

            const dialog = document.createElement('div');
            Object.assign(dialog.style, {
                minWidth: '300px',
                maxWidth: '420px',
                // Capped against the visible viewport rather than the layout one,
                // so the dialog does not size as though the mobile on-screen
                // keyboard were not covering part of the screen. Adapted from
                // MWITools src/features/mobile-viewport-fix.js, CC-BY-NC-SA-4.0,
                // see third-party/mwitools/.
                maxHeight: 'calc(var(--toolasha-visual-viewport-height, 100vh) * 0.7)',
                display: 'flex',
                flexDirection: 'column',
                ...GAME_FRAME,
                color: COLORS.text,
                fontSize: '13px',
                padding: '14px 16px 12px',
            });

            const heading = document.createElement('div');
            heading.textContent = 'Copy settings from';
            Object.assign(heading.style, { fontWeight: 'bold', color: COLORS.accent, marginBottom: '8px' });
            dialog.appendChild(heading);

            let settled = false;
            const finish = (value) => {
                if (settled) return;
                settled = true;
                document.removeEventListener('keydown', onKeyDown, true);
                backdrop.remove();
                resolve(value);
            };
            const onKeyDown = (event) => {
                if (event.key !== 'Escape') return;
                event.stopPropagation();
                event.preventDefault();
                finish(null);
            };

            const list = document.createElement('div');
            Object.assign(list.style, { overflowY: 'auto', flex: '1', margin: '0 -2px' });
            for (const character of candidates) {
                const row = document.createElement('button');
                row.textContent = character.name || character.id;
                styleGameButton(row, 'quiet');
                Object.assign(row.style, {
                    display: 'block',
                    width: '100%',
                    textAlign: 'left',
                    fontSize: '13px',
                    padding: '6px 10px',
                    margin: '3px 2px',
                    height: 'auto',
                    minHeight: '1.875rem',
                });
                row.addEventListener('click', () => finish(String(character.id)));
                list.appendChild(row);
            }
            dialog.appendChild(list);

            const cancel = document.createElement('button');
            cancel.textContent = 'Cancel';
            styleGameButton(cancel, 'quiet');
            Object.assign(cancel.style, {
                marginTop: '10px',
                alignSelf: 'flex-end',
                padding: '5px 14px',
                height: 'auto',
                minHeight: '1.875rem',
            });
            cancel.addEventListener('click', () => finish(null));
            dialog.appendChild(cancel);

            backdrop.appendChild(dialog);
            backdrop.addEventListener('mousedown', (event) => {
                if (event.target === backdrop) finish(null);
            });
            document.addEventListener('keydown', onKeyDown, true);
            markToolashaSurface(backdrop, 'modal');
            document.body.appendChild(backdrop);
        });
    }

    /**
     * Re-open the first-run setup for the current character, on demand.
     *
     * The first-run prompt is one-shot per character, and a stray click outside
     * it counts as a dismissal — so a button in the settings panel that re-opens
     * it is the recoverable way back, on this character or any other alt. Offers
     * the presets and "copy from another character"; the changelog popup that
     * follows reflects whatever was applied.
     */
    async promptSetup() {
        try {
            const current = this._identity();
            const canCopy = (await config.getKnownCharacterCount()) > 1;
            await this._offerFirstRunPreset(current, canCopy);
            this.maybeShow();
        } catch (error) {
            console.error('[WhatsNew] Manual setup failed:', error);
        }
    }

    /**
     * Take the settings this popup listed off the record's unshown list. One read-merge-write, so a tab that
     * recorded new settings of its own in between keeps them; a record of another character is never touched.
     * @private
     */
    _clearUnshown(listed) {
        const unshown = this._unshown;
        this._unshown = null;
        if (!unshown) return;
        // Only what this popup lists: a later popup (the setup button) may show a different list
        const drawn = new Set(listed || []);
        const shown = new Set(unshown.ids.filter((id) => drawn.has(id)));
        if (shown.size === 0) return;
        storage
            .update(
                // Always set; the fallback names the key family for the sync coverage scan
                unshown.key ?? this._stateKey(),
                (current) => {
                    const record = storage.parseJSON(current ?? null, unshown.key, null);
                    if (!record || !Array.isArray(record.unshownIds) || record.unshownIds.length === 0)
                        return undefined;
                    const left = record.unshownIds.filter((id) => !shown.has(id));
                    const leftOff = (Array.isArray(record.unshownOff) ? record.unshownOff : []).filter((id) =>
                        left.includes(id)
                    );
                    return { ...record, unshownIds: left, unshownOff: leftOff };
                },
                'settings'
            )
            .catch((error) => console.error('[WhatsNew] Clearing the unshown settings failed:', error));
    }

    /** @private */
    async _saveState(identity, schemaIds, offeredIds = [], unshown = null, key = null) {
        // Immediate: this sits on the startup path before features initialise,
        // and riding the 3-second write debounce held the whole start for it
        await storage.setJSON(
            // The key the record was read under: a character switch during startup must not move it. The
            // fallback (never taken by applyPolicy) also names the key family for the sync coverage scan
            key ?? this._stateKey(),
            // `offeredIds`: the re-offered settings already shown, as keys: a plain id (round 1) or `id#N`
            // (round N; see REOFFERED_SETTINGS). Round N is always saved with every earlier round, so a build
            // that knows only plain ids sees each one as offered, and its markOffered keeps the `#N` keys it
            // does not know. Only a build from before `offeredIds` existed drops the field when it rewrites
            // the record, which at worst offers a setting that is still off once more.
            // `unshownIds`: new settings recorded but not yet drawn in a popup, and `unshownOff` the ones of them
            // the policy turned off. A build without these fields drops them when it rewrites the record, which at
            // worst loses one listing; it never re-applies the policy.
            {
                ...identity,
                knownIds: schemaIds,
                offeredIds,
                unshownIds: unshown?.ids || [],
                unshownOff: unshown?.off || [],
                seenAt: Date.now(),
            },
            'settings',
            true
        );
    }

    /** Show the popup, where there is something to show and it is wanted. */
    maybeShow() {
        if (!this._pending) return;
        // Remembered before the opt-out check, so the reopen button can show the
        // notes even for someone who has the after-update popup turned off.
        this._rememberShown(this._pending);
        // Delivered (or opted out of): the next load need not list them again
        this._clearUnshown(this._pending.newIds);
        if (!config.getSetting('whatsNew_showPopup', true)) {
            this._pending = null;
            return;
        }
        try {
            this._buildPanel(this._pending);
        } catch (error) {
            console.error('[WhatsNew] Building the update popup failed:', error);
        }
        this._pending = null;
    }

    /** @private */
    _buildPanel({ headline, forkChanged, newIds, reoffered = [], turnedOff, isNewcomer, sinceVersion }) {
        this.close();

        // What the changelog box shows: the entries newer than the build this
        // player was running, when the shipped slice carries enough release
        // markers to tell — and the whole slice, exactly as before, when it
        // does not. See `changelog-markers.js` for which case is which.
        const changelogText = filterChangelogSince(forkChangelog, sinceVersion).text.trim();

        const panel = document.createElement('div');
        panel.id = 'toolasha-whats-new';
        Object.assign(panel.style, {
            position: 'fixed',
            top: '50%',
            left: '50%',
            transform: 'translate(-50%, -50%)',
            zIndex: config.Z_FLOATING_PANEL,
            width: 'min(560px, 92vw)',
            // See the copy-from-character dialog above for why this is the
            // visible viewport rather than the layout one.
            maxHeight: 'calc(var(--toolasha-visual-viewport-height, 100vh) * 0.82)',
            display: 'flex',
            flexDirection: 'column',
            ...GAME_FRAME,
            color: COLORS.text,
            fontFamily: "'Segoe UI', sans-serif",
            fontSize: '13px',
        });

        const header = document.createElement('div');
        Object.assign(header.style, {
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            padding: '10px 14px',
            borderBottom: `1px solid ${COLORS.border}`,
        });
        const title = document.createElement('div');
        title.innerHTML =
            `<span style="font-weight:700; font-size:14px; color:${COLORS.accent};">Toollennium — what's new</span>` +
            `<div style="font-size:11px; color:${forkChanged ? '#ffa500' : COLORS.dim}; margin-top:2px;">${headline}</div>`;
        const close = document.createElement('button');
        close.textContent = '×';
        Object.assign(close.style, {
            background: 'none',
            border: 'none',
            color: COLORS.dim,
            fontSize: '22px',
            cursor: 'pointer',
            lineHeight: '1',
        });
        applyTouchTarget(close);
        close.addEventListener('click', () => this.close());
        close.addEventListener('mouseover', () => (close.style.color = COLORS.text));
        close.addEventListener('mouseout', () => (close.style.color = COLORS.dim));
        header.appendChild(title);
        header.appendChild(close);
        panel.appendChild(header);

        const body = document.createElement('div');
        Object.assign(body.style, { overflowY: 'auto', padding: '10px 14px', flex: '1' });

        if (newIds.length > 0) {
            const section = document.createElement('div');
            section.innerHTML = `<div style="font-weight:700; color:${COLORS.accent}; margin-bottom:6px;">New settings</div>`;
            if (turnedOff.size > 0) {
                const note = document.createElement('div');
                note.textContent =
                    `${turnedOff.size} of these would normally start on, and start off because ` +
                    `"New settings start turned off" is enabled.`;
                Object.assign(note.style, { fontSize: '11px', color: '#ffa500', marginBottom: '6px' });
                section.appendChild(note);
            }
            for (const id of newIds) {
                const row = this._settingRow(id, turnedOff.has(id));
                if (row) section.appendChild(row);
            }
            body.appendChild(section);
        }

        // Settings that are not new but may be worth switching on now. Their switches are live like the
        // rows above; showing them changes nothing.
        const worthALook = reoffered
            .map((id) => {
                const row = this._settingRow(id, false);
                const detail = row ? reofferDetail(id) : null;
                if (detail) {
                    const line = document.createElement('div');
                    line.className = 'toolasha-whats-new-reoffer-detail';
                    line.textContent = detail;
                    Object.assign(line.style, { fontSize: '11px', color: '#ffa500', marginTop: '2px' });
                    row.firstElementChild?.appendChild(line);
                }
                return row;
            })
            .filter(Boolean);
        if (worthALook.length > 0) {
            const section = document.createElement('div');
            section.className = 'toolasha-whats-new-reoffered';
            section.style.marginTop = newIds.length > 0 ? '10px' : '0';
            section.innerHTML = `<div style="font-weight:700; color:${COLORS.accent}; margin-bottom:2px;">Worth another look</div>`;
            const note = document.createElement('div');
            note.textContent =
                'Not new, and still off. Nothing was changed for you; switch one on to try it. ' +
                'Anything already chosen for it applies as soon as it is on.';
            Object.assign(note.style, { fontSize: '11px', color: COLORS.dim, marginBottom: '6px' });
            section.appendChild(note);
            for (const row of worthALook) section.appendChild(row);
            body.appendChild(section);
        }

        // A fresh install, or someone arriving from another build (upstream
        // Toolasha included), gets the at-a-glance tour before the changelog —
        // the changelog answers "what changed", which means nothing to someone
        // who has not seen the thing it changed.
        if ((isNewcomer || forkChanged) && forkOverview?.trim()) {
            const overview = document.createElement('div');
            const heading = document.createElement('div');
            Object.assign(heading.style, {
                fontWeight: '700',
                color: COLORS.accent,
                margin: '4px 0 6px',
                fontSize: '14px',
            });
            heading.textContent = 'Toollennium — at a glance';
            overview.appendChild(heading);
            const box = document.createElement('div');
            Object.assign(box.style, {
                fontSize: '12px',
                background: 'rgba(255,255,255,0.03)',
                border: `1px solid ${COLORS.border}`,
                borderRadius: '6px',
                padding: '8px 10px',
                marginBottom: '12px',
            });
            renderForkMarkdown(box, forkOverview.trim());
            overview.appendChild(box);
            body.appendChild(overview);
        }

        if (changelogText) {
            const log = document.createElement('div');
            const heading = document.createElement('div');
            Object.assign(heading.style, {
                display: 'flex',
                alignItems: 'baseline',
                justifyContent: 'space-between',
                gap: '8px',
                margin: '10px 0 6px',
            });
            const headingLabel = document.createElement('span');
            Object.assign(headingLabel.style, { fontWeight: '700', color: COLORS.accent, fontSize: '14px' });
            headingLabel.textContent = 'Changelog';
            heading.appendChild(headingLabel);

            // A plain-text copy, for pasting into a bug report or a message to
            // someone who has not seen this build's notes — the markdown box
            // above is for reading, not for lifting text back out of.
            const copyChangelog = document.createElement('button');
            copyChangelog.type = 'button';
            copyChangelog.className = 'toolasha-whats-new-copy-changelog';
            copyChangelog.textContent = 'Copy changelog';
            styleGameButton(copyChangelog, 'quiet', true);
            copyChangelog.addEventListener('click', async () => {
                const ok = await this._writeClipboard(changelogText);
                copyChangelog.textContent = ok ? 'Copied ✓' : 'Copy failed';
                setTimeout(() => {
                    copyChangelog.textContent = 'Copy changelog';
                }, 2000);
            });
            heading.appendChild(copyChangelog);
            log.appendChild(heading);
            const box = document.createElement('div');
            Object.assign(box.style, {
                fontSize: '12px',
                color: COLORS.body,
                background: 'rgba(255,255,255,0.03)',
                border: `1px solid ${COLORS.border}`,
                borderRadius: '6px',
                padding: '8px 10px',
            });
            log.appendChild(box);

            // Paginated over the *filtered* text, not the raw slice — the copy
            // button above still copies the whole `changelogText`, page or no
            // page, because a bug report wants everything the player has not
            // seen, not whatever thirty entries happened to be on screen.
            const parsed = splitChangelogEntries(changelogText);
            const totalPages = Math.max(1, Math.ceil(parsed.entries.length / CHANGELOG_PAGE_SIZE));
            // A fresh local per popup build, not instance state — reopening the
            // popup calls `_buildPanel` again and always starts a new one, so
            // the page resets to 1 every time it opens without anything having
            // to remember to reset it.
            let page = 1;

            if (totalPages > 1) {
                const pager = document.createElement('div');
                Object.assign(pager.style, {
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: '10px',
                    margin: '8px 0 2px',
                });
                const prev = document.createElement('button');
                prev.type = 'button';
                prev.className = 'toolasha-whats-new-page-prev';
                prev.textContent = '‹ Prev';
                const pageLabel = document.createElement('span');
                pageLabel.className = 'toolasha-whats-new-page-label';
                Object.assign(pageLabel.style, { fontSize: '11px', color: COLORS.dim });
                const next = document.createElement('button');
                next.type = 'button';
                next.className = 'toolasha-whats-new-page-next';
                next.textContent = 'Next ›';
                for (const button of [prev, next]) styleGameButton(button, 'quiet', true);
                pager.appendChild(prev);
                pager.appendChild(pageLabel);
                pager.appendChild(next);
                log.appendChild(pager);

                const renderPage = () => {
                    box.innerHTML = '';
                    renderForkMarkdown(box, changelogPage(parsed, page, CHANGELOG_PAGE_SIZE));
                    pageLabel.textContent = `Page ${page} of ${totalPages}`;
                    prev.disabled = page <= 1;
                    next.disabled = page >= totalPages;
                    for (const button of [prev, next]) {
                        button.style.opacity = button.disabled ? '0.4' : '1';
                        button.style.cursor = button.disabled ? 'default' : 'pointer';
                    }
                    // The changelog box does not scroll on its own — the popup
                    // body does — so a page change has to reset that scroll, or
                    // "Next" from partway down page 1 lands partway down page 2.
                    body.scrollTop = 0;
                };
                prev.addEventListener('click', () => {
                    if (page <= 1) return;
                    page -= 1;
                    renderPage();
                });
                next.addEventListener('click', () => {
                    if (page >= totalPages) return;
                    page += 1;
                    renderPage();
                });
                renderPage();
            } else {
                renderForkMarkdown(box, changelogPage(parsed, 1, CHANGELOG_PAGE_SIZE));
            }

            body.appendChild(log);
        }

        panel.appendChild(body);

        const footer = document.createElement('div');
        Object.assign(footer.style, {
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            padding: '8px 14px',
            borderTop: `1px solid ${COLORS.border}`,
            fontSize: '11px',
            color: COLORS.dim,
        });
        // The opt-out lives on the popup itself: the moment someone decides
        // they never want to see it again is the moment it is on screen
        const optOut = document.createElement('label');
        optOut.style.cursor = 'pointer';
        const optOutBox = document.createElement('input');
        optOutBox.type = 'checkbox';
        optOutBox.checked = !config.getSetting('whatsNew_showPopup', true);
        optOutBox.style.marginRight = '5px';
        optOutBox.addEventListener('change', () => config.setSetting('whatsNew_showPopup', !optOutBox.checked));
        optOut.appendChild(optOutBox);
        optOut.appendChild(document.createTextNode("Don't show this after updates"));
        const ok = document.createElement('button');
        ok.textContent = 'Close';
        styleGameButton(ok, 'primary');
        ok.addEventListener('click', () => this.close());
        footer.appendChild(optOut);
        footer.appendChild(ok);
        panel.appendChild(footer);

        document.body.appendChild(panel);
        registerFloatingPanel(panel);
        bringPanelToFront(panel);
        this.panel = panel;

        // Escape closes it, captured because the game listens for Escape too
        // and would close whatever is behind this as well
        this._keyHandler = (event) => {
            if (event.key !== 'Escape') return;
            event.stopPropagation();
            event.preventDefault();
            this.close();
        };
        document.addEventListener('keydown', this._keyHandler, true);

        // Focused so Enter and Tab work from the keyboard, and so the popup
        // takes focus away from whatever was behind it
        ok.focus();
    }

    /**
     * One new setting, with its real control — flipping it here is flipping it,
     * not a preview of somewhere else it could be flipped.
     * @private
     */
    _settingRow(id, wasTurnedOff) {
        const definition = getSettingDefinition(id);
        if (!definition) return null;

        const row = document.createElement('div');
        Object.assign(row.style, {
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: '10px',
            padding: '5px 0',
            borderBottom: `1px solid ${COLORS.border}`,
        });

        const label = document.createElement('div');
        label.innerHTML =
            `<div>${definition.label}${wasTurnedOff ? ' <span style="color:#ffa500; font-size:10px;">(kept off)</span>' : ''}</div>` +
            (definition.help ? `<div style="font-size:11px; color:${COLORS.dim};">${definition.help}</div>` : '');
        label.style.flex = '1';
        row.appendChild(label);

        const type = definition.type || 'checkbox';
        let control = null;
        // A checkbox with a Defaults... button in Settings is still a switch here
        if (type === 'checkbox' || type === 'checkboxWithButton') {
            control = document.createElement('input');
            control.type = 'checkbox';
            control.checked = Boolean(config.getSetting(id, definition.default ?? false));
            control.addEventListener('change', () => config.setSetting(id, control.checked));
        } else if (type === 'number') {
            control = document.createElement('input');
            control.type = definition.shorthand ? 'text' : 'number';
            if (definition.min !== undefined) control.min = definition.min;
            if (definition.max !== undefined) control.max = definition.max;
            control.value = config.getSettingValue(id, definition.default ?? 0);
            control.style.width = '70px';
            control.addEventListener('change', () => {
                if (!definition.shorthand) {
                    // A cleared box or a lone "-" reads back as '' and Number('') is 0, which switched off any
                    // rule whose 0 means off; typed values also bypass the input's min and max. Same rule as
                    // the Settings panel: keep the stored value, clamp what is kept
                    const typed = parseFloat(control.value);
                    if (!Number.isFinite(typed)) {
                        control.value = config.getSettingValue(id, definition.default ?? 0);
                        return;
                    }
                    let clamped = typed;
                    if (definition.min !== undefined) clamped = Math.max(definition.min, clamped);
                    if (definition.max !== undefined) clamped = Math.min(definition.max, clamped);
                    control.value = clamped;
                    config.setSetting(id, clamped);
                    return;
                }
                const parsed = parseShorthandAmount(control.value);
                if (parsed === null) {
                    control.style.borderColor = '#e05252';
                    control.title = 'Use digits or K/M/B, e.g. 3m';
                    return;
                }
                control.style.borderColor = '';
                control.title = '';
                control.value = String(parsed);
                config.setSetting(id, parsed);
            });
        } else if (type === 'select' && Array.isArray(definition.options)) {
            control = document.createElement('select');
            control.classList.add('toolasha-select');
            for (const option of definition.options) {
                const el = document.createElement('option');
                el.value = option.value ?? option;
                el.textContent = option.label ?? option;
                control.appendChild(el);
            }
            control.value = config.getSettingValue(id, definition.default ?? '');
            control.addEventListener('change', () => config.setSetting(id, control.value));
        } else if (type === 'pricingSide') {
            // Same live dropdown the Settings panel, skill toolbar and alchemy
            // Best Items build — it owns no state of its own, so this row is a
            // view over the pricing mode and that side's tick, not a fourth copy
            const side = definition.side === 'sell' ? 'sell' : 'buy';
            const locked = pricingRowsLocked();
            control = createPricingSideSelect(side, {
                onChoose: (choice) => {
                    // Pointer-events are turned off below while locked, but a
                    // keyboard or a script can still reach the element
                    if (pricingRowsLocked()) return;
                    applyPricingSideChoice(side, choice);
                    // Every dropdown built from the same helper is a view over
                    // the same settings — the Settings panel resyncs its own
                    // through its own change listener, but the other pricingSide
                    // row in this very popup has no listener of its own
                    for (const select of document.querySelectorAll('select[data-mwi-pricing-side]')) {
                        syncPricingSideSelect(select);
                    }
                },
            });
            if (locked) {
                control.disabled = true;
                control.style.opacity = '0.5';
                control.style.cursor = 'not-allowed';
                control.title = 'Locked by Iron Cow Mode — no marketplace, no pricing to choose';
            }
        } else {
            control = document.createElement('button');
            control.type = 'button';
            control.textContent = 'Open in Settings';
            Object.assign(control.style, {
                background: 'none',
                border: 'none',
                padding: '0',
                color: COLORS.accent,
                fontSize: '11px',
                cursor: 'pointer',
                textDecoration: 'underline',
            });
            control.addEventListener('mouseenter', () => (control.style.color = COLORS.dim));
            control.addEventListener('mouseleave', () => (control.style.color = COLORS.accent));
            control.addEventListener('click', () => {
                this.close();
                openSettings('', id);
            });
        }
        if (control.tagName !== 'SPAN' && control.tagName !== 'BUTTON') {
            Object.assign(control.style, {
                background: 'rgba(255,255,255,0.05)',
                color: COLORS.text,
                border: `1px solid ${COLORS.border}`,
                borderRadius: '3px',
            });
        }
        row.appendChild(control);
        return row;
    }

    close() {
        if (this._keyHandler) {
            document.removeEventListener('keydown', this._keyHandler, true);
            this._keyHandler = null;
        }
        if (this.panel) {
            unregisterFloatingPanel(this.panel);
            this.panel.remove();
            this.panel = null;
        }
    }
}

const whatsNew = new WhatsNew();
export default whatsNew;
export { renderForkMarkdown };
