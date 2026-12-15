/**
 * Alchemy Best Items — the Keep list tab.
 *
 * Every item an alchemy action can produce, with a Keep / Sell toggle that WRITES the saved
 * self-use keep list (the one the item tooltip's K chip edits), so outputs can be decided before
 * they ever turn up in a tooltip.
 *
 * The saved list holds marks, and what a mark means is the `selfUse_markMeaning` setting: under
 * the default `sell` meaning a mark means "sell this, keep the rest". The toggle shows the
 * effective choice and sets the mark that gives it, reading the meaning at the moment of the
 * press. The worst failure here is losing or inverting marks, so nothing is drawn as a toggle
 * until the current character's list has loaded, a write that did not save leaves the screen
 * as stored (no optimistic flip), and a character switch reloads before anything is pressed.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import { formatKMB } from '../../utils/formatters.js';
import { GAME_COLORS, setButtonVariant, styleGameButton } from '../../utils/game-look.js';
import selfUseWanted from '../market/self-use-wanted.js';
import alchemyLookup from '../market/alchemy-lookup.js';

/** The setting that decides what a mark means (self-use-wanted's MARK_MEANING_SETTING) */
const MARK_MEANING_KEY = 'selfUse_markMeaning';

/** How long typing in the search box settles before the list redraws */
const SEARCH_DEBOUNCE_MS = 200;

/** What the tab says when a press did not fully save */
const PRESS_FAILURES = {
    mark: 'Not saved: your keep list is unchanged.',
    choice: 'Not saved: your Retransmute / Ignore choice is unchanged.',
    clear: 'Your Keep / Sell mark was saved, but the earlier Retransmute / Ignore choice could not be cleared.',
    switched: 'The character changed: only the first character got the mark; nothing was written for this one.',
};

/** The Show filters and the effective choice each one lists */
const FILTER_CHOICE = { kept: 'keep', sold: 'sell', retransmute: 'retransmute', ignore: 'ignore' };

export const SORTS = {
    name: 'Name',
    kept: 'Kept / sold',
    owned: 'Owned',
    buy: 'Buy',
    sell: 'Sell (tax)',
};

/**
 * Whose marks are on screen.
 * @returns {string|null} The character id, null before login
 */
function currentCharacter() {
    return dataManager.getCurrentCharacterId?.() || null;
}

/**
 * What a mark means right now.
 * @returns {'sell'|'keep'}
 */
function markMeaning() {
    try {
        return selfUseWanted.getMarkMeaning?.() === 'keep' ? 'keep' : 'sell';
    } catch {
        return 'sell';
    }
}

/**
 * The mark that gives an effective choice under a meaning.
 * @param {boolean} keep - Keep (true) or Sell (false)
 * @param {'sell'|'keep'} meaning
 * @returns {boolean} Whether the item should carry a mark
 */
export function markFor(keep, meaning) {
    return meaning === 'sell' ? !keep : keep;
}

/**
 * A price, or a dash for none.
 * @param {number|null} value
 * @returns {string}
 */
function price(value) {
    return value === null || value === undefined || !Number.isFinite(value) ? '—' : formatKMB(value);
}

/**
 * A plain element.
 * @param {string} tag
 * @param {string} [css]
 * @param {string} [text]
 * @returns {HTMLElement}
 */
function el(tag, css = '', text = '') {
    const node = document.createElement(tag);
    if (css) node.style.cssText = css;
    if (text) node.textContent = text;
    return node;
}

const CELL = 'padding: 3px 6px; text-align: right; white-space: nowrap;';
const CELL_LEFT = 'padding: 3px 6px; text-align: left;';

/**
 * Phone layout. Six columns do not fit a 356 px dialog (the table measured 470 px, its Sell, Retransmute
 * and Ignore buttons past the edge), so at 600 px or narrower each row becomes a small card: the item on
 * its own line, the made-by note under it, the three figures side by side with their column names, and
 * the mark buttons wrapping on a line of their own. Desktop keeps the table; inline-style cells need the
 * !important.
 */
export const KEEPLIST_NARROW_CSS = `
@media (max-width: 600px) {
    .mwi-keeplist-table { display: block; width: 100%; }
    .mwi-keeplist-table tr { display: flex; flex-wrap: wrap; align-items: baseline; }
    .mwi-keeplist-table tr.mwi-keeplist-head { display: none; }
    .mwi-keeplist-table td { white-space: normal !important; text-align: left !important; }
    .mwi-keeplist-table td.mwi-keeplist-item { flex: 1 1 100%; font-weight: 600; padding-bottom: 0 !important; }
    .mwi-keeplist-table td.mwi-keeplist-made { flex: 1 1 100%; padding-top: 0 !important; }
    .mwi-keeplist-table td[data-label]::before { content: attr(data-label) ': '; opacity: 0.6; }
    .mwi-keeplist-table td.mwi-keeplist-choice { flex: 1 1 100%; display: flex; flex-wrap: wrap; gap: 4px; }
}
`;

export class AlchemyKeepListPanel {
    /**
     * @param {Object} hooks
     * @param {(hrid: string) => number} hooks.heldOf - Copies held, less claims
     */
    constructor(hooks = {}) {
        this.hooks = hooks;
        this.root = null;
        /** The marks on screen and whose they are; null until a load for the current character resolved */
        this.marks = null;
        /** The saved Retransmute / Ignore choices on screen, by item (never the marks) */
        this.choices = {};
        this.owner = null;
        this.search = '';
        /** One line for the folded dialog's header, set by the last draw */
        this.summaryText = '';
        this.filter = 'all';
        this.sort = 'name';
        this.busy = new Set();
        this.message = '';
        this.unsubscribers = [];
        this.loadSeq = 0;
        this.searchTimer = null;
    }

    /**
     * Build the tab into a container (once per modal).
     * @param {HTMLElement} container
     */
    mount(container) {
        this.root = el('div', `color: ${GAME_COLORS.text}; font-size: 0.8rem;`);
        this.root.setAttribute('data-mwi-keeplist', 'true');
        const row = el('div', 'display: flex; gap: 10px; flex-wrap: wrap; align-items: center; margin-bottom: 6px;');
        const search = el(
            'input',
            `padding: 4px 8px; border-radius: 4px; border: 1px solid ${GAME_COLORS.inputBorder};
            background: ${GAME_COLORS.inputBackground}; color: #fff; font-size: 0.8rem; width: 180px;`
        );
        search.type = 'text';
        search.placeholder = 'Search items...';
        search.setAttribute('data-mwi-keeplist-search', 'true');
        search.addEventListener('input', () => {
            clearTimeout(this.searchTimer);
            this.searchTimer = setTimeout(() => {
                this.searchTimer = null;
                this.search = search.value.trim().toLowerCase();
                this.render();
            }, SEARCH_DEBOUNCE_MS);
        });
        row.appendChild(search);

        row.appendChild(el('span', `color: ${GAME_COLORS.textDim};`, 'Show:'));
        for (const [value, label] of [
            ['all', 'All'],
            ['kept', 'Kept'],
            ['sold', 'Sold'],
            ['retransmute', 'Retransmute'],
            ['ignore', 'Ignored'],
        ]) {
            const button = el('button', '', label);
            button.type = 'button';
            button.setAttribute('data-mwi-keeplist-filter', value);
            styleGameButton(button, 'quiet', true);
            button.addEventListener('click', () => {
                this.filter = value;
                this.render();
            });
            row.appendChild(button);
        }

        row.appendChild(el('span', `color: ${GAME_COLORS.textDim};`, 'Sort:'));
        const sort = el('select', 'font-size: 0.75rem; color: #fff; background: #333; border: 1px solid #555;');
        sort.setAttribute('data-mwi-keeplist-sort', 'true');
        for (const [value, label] of Object.entries(SORTS)) {
            const option = document.createElement('option');
            option.value = value;
            option.textContent = label;
            sort.appendChild(option);
        }
        sort.addEventListener('change', () => {
            this.sort = sort.value;
            this.render();
        });
        row.appendChild(sort);
        this.root.appendChild(row);

        this.meaningEl = el('div', `color: ${GAME_COLORS.textDim}; font-size: 0.72rem; margin-bottom: 4px;`);
        this.statusEl = el('div', `color: ${GAME_COLORS.textDim}; margin: 4px 0;`);
        this.statusEl.setAttribute('data-mwi-keeplist-status', 'true');
        this.tableEl = el('div');
        this.footerEl = el('div', 'display: flex; gap: 8px; align-items: center; margin-top: 8px;');
        const clear = el('button', '', 'Clear all marks');
        clear.type = 'button';
        clear.setAttribute('data-mwi-keeplist-clear', 'true');
        styleGameButton(clear, 'quiet', true);
        clear.addEventListener('click', () => this.clearAll());
        this.countEl = el('span', `color: ${GAME_COLORS.textDim}; margin-left: auto;`);
        this.footerEl.append(clear, this.countEl);
        this.root.append(this.meaningEl, this.statusEl, this.tableEl, this.footerEl);
        container.appendChild(this.root);
    }

    /**
     * The tab is shown: listen for changes made anywhere (a tooltip's K chip, the settings list,
     * another tab) and load this character's marks.
     * @returns {Promise<void>}
     */
    show() {
        if (this.unsubscribers.length === 0) {
            this.unsubscribers = [
                selfUseWanted.onChange(() => this.reload()),
                config.onSettingChange?.(MARK_MEANING_KEY, () => this.render()),
            ];
        }
        return this.reload();
    }

    /**
     * The tab is hidden or the modal closed: stop listening and drop the marks, so the next show
     * reads them afresh (another character may be on by then).
     */
    hide() {
        for (const unsubscribe of this.unsubscribers) {
            if (typeof unsubscribe === 'function') unsubscribe();
        }
        this.unsubscribers = [];
        clearTimeout(this.searchTimer);
        this.searchTimer = null;
        this.loadSeq++;
        this.marks = null;
        this.choices = {};
        this.owner = null;
        this.busy.clear();
    }

    /**
     * Forget the tab's DOM (the modal is going).
     */
    unmount() {
        this.hide();
        this.root?.remove();
        this.root = null;
    }

    /**
     * Read the current character's marks and redraw. A read overtaken by a newer one, or by a
     * character switch, is dropped.
     * @returns {Promise<void>}
     */
    async reload() {
        const seq = ++this.loadSeq;
        const owner = currentCharacter();
        if (owner !== this.owner) {
            // Never show (or press against) one character's marks under another
            this.marks = null;
            this.choices = {};
            this.owner = null;
        }
        this.render();
        if (!owner) return;
        let list;
        let entries = {};
        try {
            list = await selfUseWanted.load();
            entries = (await selfUseWanted.loadChoices?.()) ?? {};
        } catch (error) {
            console.error('[AlchemyKeepList] Loading the keep list failed:', error);
            if (seq === this.loadSeq) {
                this.message = 'Your keep list could not be read.';
                this.render();
            }
            return;
        }
        if (seq !== this.loadSeq || !this.root) return;
        // The character changed while the read was out: read the newcomer's own marks instead
        if (owner !== currentCharacter()) return this.reload();
        this.owner = owner;
        this.marks = new Set(Array.isArray(list) ? list : []);
        this.choices = {};
        // An entry applies only while the item's mark is as it was when the choice was made
        for (const [hrid, entry] of Object.entries(entries)) {
            if (entry?.mode && entry.basis === (this.marks.has(hrid) ? 'marked' : 'unmarked')) {
                this.choices[hrid] = entry.mode;
            }
        }
        this.render();
    }

    /**
     * Press Keep, Sell, Retransmute or Ignore on one item. Keep and Sell set the mark that gives that choice under
     * the meaning now (as they always did), then clear the item's Retransmute / Ignore entry; Retransmute and Ignore
     * write only that entry and leave the marks alone. The mark is written first and the entry cleared only if it
     * saved, so a failure between the two leaves what is stored, never a half-inverted choice.
     * @param {string} hrid
     * @param {'keep'|'sell'|'retransmute'|'ignore'} choice
     * @returns {Promise<void>}
     */
    async press(hrid, choice) {
        if (this.busy.has(hrid) || this.marks === null) return;
        const owner = currentCharacter();
        if (!owner || owner !== this.owner) {
            await this.reload();
            return;
        }
        const own = choice === 'retransmute' || choice === 'ignore';
        // Keep and Sell always write the mark: the cached marks may be stale, and the stored ones decide
        if (own && this.choices[hrid] === choice) return;
        const mark = own ? null : markFor(choice === 'keep', markMeaning());
        this.busy.add(hrid);
        this.message = '';
        this.render();
        let failure = null;
        try {
            if (own) {
                if (!(await selfUseWanted.setChoice(hrid, choice, owner))) failure = 'choice';
            } else if ((await selfUseWanted.setKept(hrid, mark, owner)) === null) {
                failure = 'mark';
            } else if (owner !== currentCharacter()) {
                // The mark landed for the character it was pressed on; the newcomer's record is never touched
                failure = 'switched';
            } else if (!(await selfUseWanted.setChoice(hrid, null, owner))) {
                failure = 'clear';
            }
        } catch (error) {
            console.error('[AlchemyKeepList] Saving a choice failed:', error);
            failure = failure || (own ? 'choice' : 'mark');
        }
        this.busy.delete(hrid);
        if (failure) this.message = PRESS_FAILURES[failure];
        // What is stored, not what was pressed
        await this.reload();
    }

    /**
     * Clear every mark of this character, after a confirm that says what that does now.
     * @returns {Promise<void>}
     */
    async clearAll() {
        if (this.marks === null) return;
        const owner = currentCharacter();
        if (!owner || owner !== this.owner) return;
        const meaning = markMeaning();
        const effect =
            meaning === 'sell'
                ? 'Every alchemy output will then count as kept (valued at what you would pay for it).'
                : 'Every alchemy output will then count as sold (valued after tax).';
        const ok = globalThis.confirm?.(
            `Clear all ${this.marks.size} marks and ${Object.keys(this.choices).length} Retransmute / Ignore choices ` +
                `for this character? ${effect} This cannot be undone.`
        );
        if (!ok) return;
        if (owner !== currentCharacter()) {
            await this.reload();
            return;
        }
        let saved = false;
        let choicesSaved = true;
        try {
            // Both carry the character the confirm was for: a switch in between clears nobody else's
            saved = await selfUseWanted.clear(owner);
            if (saved) choicesSaved = (await selfUseWanted.clearChoices?.(owner)) !== false;
        } catch (error) {
            console.error('[AlchemyKeepList] Clearing the keep list failed:', error);
        }
        this.message = !saved
            ? 'Not cleared: your keep list is unchanged.'
            : choicesSaved
              ? ''
              : 'Your marks were cleared, but the Retransmute / Ignore choices could not be.';
        await this.reload();
    }

    /**
     * The rows to draw: filtered, searched and sorted.
     * @param {Array<Object>} rows
     * @param {'sell'|'keep'} meaning
     * @returns {Array<Object>}
     */
    visibleRows(rows, meaning) {
        const kept = (hrid) => (meaning === 'sell' ? !this.marks.has(hrid) : this.marks.has(hrid));
        // The effective choice: a saved Retransmute / Ignore entry, else the mark's Keep or Sell
        const withState = rows.map((row) => {
            const choice = this.choices[row.hrid] ?? (kept(row.hrid) ? 'keep' : 'sell');
            return { ...row, choice, kept: choice === 'keep', owned: this.hooks.heldOf?.(row.hrid) ?? 0 };
        });
        const filtered = withState.filter(
            (row) =>
                (this.filter === 'all' || FILTER_CHOICE[this.filter] === row.choice) &&
                (!this.search || row.name.toLowerCase().includes(this.search))
        );
        // Unpriced rows sort last whichever way; names break ties
        const byNumber = (field) => (a, b) =>
            (a[field] === null) - (b[field] === null) ||
            (b[field] ?? 0) - (a[field] ?? 0) ||
            a.name.localeCompare(b.name);
        const sorters = {
            name: (a, b) => a.name.localeCompare(b.name),
            kept: (a, b) => Number(b.kept) - Number(a.kept) || a.name.localeCompare(b.name),
            owned: (a, b) => b.owned - a.owned || a.name.localeCompare(b.name),
            buy: byNumber('buy'),
            sell: byNumber('sell'),
        };
        return filtered.sort(sorters[this.sort] || sorters.name);
    }

    /**
     * Draw the list.
     */
    render() {
        if (!this.root) return;
        for (const button of this.root.querySelectorAll('[data-mwi-keeplist-filter]')) {
            setButtonVariant(
                button,
                button.getAttribute('data-mwi-keeplist-filter') === this.filter ? 'primary' : 'quiet'
            );
        }
        const meaning = markMeaning();
        this.meaningEl.textContent =
            meaning === 'sell'
                ? 'Marks mean "sell these, keep the rest" (Settings). Changes here are saved to your keep list.'
                : 'Marks mean "keep these, sell the rest" (Settings). Changes here are saved to your keep list.';
        this.tableEl.replaceChildren();
        this.countEl.textContent = '';
        this.summaryText = '';
        this.statusEl.textContent = this.message;
        const clear = this.root.querySelector('[data-mwi-keeplist-clear]');
        try {
            const rows = alchemyLookup.keepListRows();
            if (!rows || !currentCharacter()) {
                this.statusEl.textContent = 'Game data is not loaded yet: open a character first.';
                if (clear) clear.disabled = true;
                return;
            }
            if (this.marks !== null && this.owner !== currentCharacter()) {
                // Another character since these marks were read: never show or press them under it
                this.reload();
                return;
            }
            if (this.marks === null) {
                this.statusEl.textContent = 'Loading your keep list…';
                if (clear) clear.disabled = true;
                return;
            }
            if (clear) clear.disabled = this.marks.size === 0 && Object.keys(this.choices).length === 0;
            if (rows.length === 0) {
                this.statusEl.textContent = 'No item comes out of alchemy.';
                return;
            }
            const marked = rows.filter((row) => this.marks.has(row.hrid)).length;
            this.summaryText =
                meaning === 'sell'
                    ? `${marked} sold \u00b7 ${rows.length - marked} kept`
                    : `${marked} kept \u00b7 ${rows.length - marked} sold`;
            const visible = this.visibleRows(rows, meaning);
            this.countEl.textContent = `${visible.length} of ${rows.length} items`;
            if (visible.length === 0) {
                this.statusEl.textContent = [this.message, 'No item matches.'].filter(Boolean).join(' ');
                return;
            }
            this.tableEl.appendChild(this.table(visible));
        } catch (error) {
            console.error('[AlchemyKeepList] The list could not be drawn:', error);
            this.tableEl.replaceChildren(el('div', `color: ${GAME_COLORS.bad};`, 'The keep list could not be drawn.'));
        }
    }

    /**
     * The table of items.
     * @param {Array<Object>} rows
     * @returns {HTMLElement}
     */
    table(rows) {
        const table = el('table', 'width: 100%; border-collapse: collapse; font-size: 0.78rem;');
        table.className = 'mwi-keeplist-table';
        const head = el('tr', `color: ${GAME_COLORS.textDim};`);
        head.className = 'mwi-keeplist-head';
        for (const label of ['Item', 'Made by (alchemy)', 'Owned', 'Buy', 'Sell (tax)', 'Your choice']) {
            head.appendChild(el('th', label === 'Item' || label.startsWith('Made') ? CELL_LEFT : CELL, label));
        }
        table.appendChild(head);
        for (const row of rows) {
            const tr = el('tr', 'border-top: 1px solid rgba(255,255,255,0.06);');
            tr.setAttribute('data-mwi-keeplist-row', row.hrid);
            const madeBy = [];
            if (row.transmuteSources) madeBy.push(`Transmute ${row.transmuteSources}`);
            if (row.decomposeSources) madeBy.push(`Decompose ${row.decomposeSources}`);
            if (row.bonusDrop) madeBy.push('Bonus drop of any action');
            const nameCell = el('td', CELL_LEFT, row.name);
            nameCell.className = 'mwi-keeplist-item';
            const madeCell = el('td', `${CELL_LEFT} color: ${GAME_COLORS.textDim};`, madeBy.join(', '));
            madeCell.className = 'mwi-keeplist-made';
            tr.append(nameCell, madeCell);
            for (const [label, text] of [
                ['Owned', String(row.owned)],
                ['Buy', price(row.buy)],
                ['Sell', price(row.sell)],
            ]) {
                const cell = el('td', CELL, text);
                // The phone layout drops the header row, so each figure carries its own column name
                cell.setAttribute('data-label', label);
                tr.appendChild(cell);
            }
            const toggles = el('td', CELL);
            toggles.className = 'mwi-keeplist-choice';
            for (const [choice, label] of [
                ['keep', 'Keep'],
                ['sell', 'Sell'],
                ['retransmute', 'Retransmute'],
                ['ignore', 'Ignore'],
            ]) {
                // Retransmute only where the item can be transmuted, as on the Lookup's output buttons
                if (choice === 'retransmute' && !alchemyLookup.canRetransmuteItem?.(row.hrid)) continue;
                const button = el('button', '', label);
                button.type = 'button';
                button.setAttribute('data-mwi-keeplist-toggle', choice);
                button.setAttribute('aria-pressed', String(row.choice === choice));
                styleGameButton(button, 'quiet', true);
                button.style.padding = '1px 8px';
                setButtonVariant(button, row.choice === choice ? 'primary' : 'quiet');
                button.disabled = this.busy.has(row.hrid);
                button.addEventListener('click', () => this.press(row.hrid, choice));
                toggles.appendChild(button);
            }
            tr.appendChild(toggles);
            table.appendChild(tr);
        }
        return table;
    }
}
