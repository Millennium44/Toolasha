/**
 * The "Get by transmuting" box at the top of the Best Items ranking: pick an item some other item transmutes into
 * and how many are wanted, and it says what to transmute (input and catalyst), how many of that to buy, the net
 * coins and the time, with the full table folded under it.
 *
 * Everything it says comes from the Item Dictionary's own section (`createTransmuteSection` in `box` mode), so the
 * two never disagree. The item and the amount last used are remembered per character on this device
 * (`toolasha_local_`); a "how many?" link in a row's breakdown fills the box with that output.
 */

import dataManager from '../../core/data-manager.js';
import storage from '../../core/storage.js';
import { coveredTransmuteTargets, coveredByTransmuteCalculator } from '../../utils/book-transmute.js';
import { createTransmuteSection } from '../abilities/book-transmute-section.js';
import { GAME_COLORS } from '../../utils/game-look.js';

/** The item and amount last used, per character, on this device */
export const BOX_KEY_PREFIX = 'toolasha_local_transmuteBox_';
const STORE = 'settings';
/** Typing in the amount redraws after this pause: a big table (a hundred inputs) takes a moment to cost */
const AMOUNT_DEBOUNCE_MS = 250;

/**
 * Whose remembered choice this is.
 * @returns {string} Character id, or `'default'` before login
 */
function currentOwner() {
    return dataManager.getCurrentCharacterId?.() || 'default';
}

/**
 * A whole positive amount, or null for none.
 * @param {*} value
 * @returns {number|null}
 */
function parseAmount(value) {
    if (value === '' || value === null || value === undefined) return null;
    const n = Math.floor(Number(value));
    return Number.isFinite(n) && n > 0 ? n : null;
}

export class TransmuteBox {
    constructor() {
        /** @type {HTMLElement|null} */
        this.root = null;
        this.itemHrid = null;
        /** null: nothing wanted (empty or 0) */
        this.amount = 1;
        this.section = null;
        /** The section's item, so a redraw for the same one keeps its table choices */
        this.sectionHrid = null;
        /** Bumped by every load and every pick, so a read that lands late never overrides a newer choice */
        this.loadToken = 0;
        /** The token of the read still out, or null */
        this.loading = null;
        /** The character the read still out is for */
        this.loadingOwner = null;
        /** Changes made while a read is out (an amount, a pick), merged into what it brings back: null when none */
        this.pending = null;
        this.amountTimer = null;
    }

    /**
     * Build the box into a host.
     * @param {HTMLElement} host
     * @returns {HTMLElement} The box
     */
    mount(host) {
        const root = document.createElement('div');
        root.setAttribute('data-mwi-transmute-box', 'true');
        root.style.cssText =
            'margin-bottom: 10px; padding: 8px 10px; border: 1px solid #444; border-radius: 4px; font-size: 0.8rem; color: #ddd;';
        const inputCss = `padding: 3px 6px; border-radius: 3px; border: 1px solid ${GAME_COLORS.inputBorder}; background: ${GAME_COLORS.inputBackground}; color: #fff; font-size: 0.8rem;`;

        const row = document.createElement('div');
        row.style.cssText = 'display: flex; flex-wrap: wrap; gap: 6px; align-items: center;';
        const label = document.createElement('span');
        label.style.fontWeight = 'bold';
        label.textContent = 'Get by transmuting:';
        row.appendChild(label);

        const search = document.createElement('input');
        search.type = 'text';
        search.placeholder = 'Search...';
        search.setAttribute('data-mwi-transmute-search', 'true');
        search.style.cssText = `${inputCss} width: 90px;`;
        search.addEventListener('input', () => this.fillPicker());
        row.appendChild(search);

        const picker = document.createElement('select');
        picker.setAttribute('data-mwi-transmute-item', 'true');
        picker.style.cssText = `${inputCss} max-width: 220px;`;
        picker.addEventListener('change', () => {
            if (picker.value) this.setItem(picker.value);
        });
        row.appendChild(picker);

        const want = document.createElement('span');
        want.textContent = 'want';
        row.appendChild(want);
        const amount = document.createElement('input');
        amount.type = 'number';
        amount.min = '0';
        amount.setAttribute('data-mwi-transmute-amount', 'true');
        amount.style.cssText = `${inputCss} width: 70px;`;
        amount.value = '1';
        const onAmount = () => {
            if (this.amountTimer) clearTimeout(this.amountTimer);
            this.amountTimer = setTimeout(() => {
                this.amountTimer = null;
                this.setAmount(amount.value);
            }, AMOUNT_DEBOUNCE_MS);
        };
        amount.addEventListener('input', onAmount);
        amount.addEventListener('change', () => {
            if (this.amountTimer) clearTimeout(this.amountTimer);
            this.amountTimer = null;
            this.setAmount(amount.value);
        });
        row.appendChild(amount);
        root.appendChild(row);

        const body = document.createElement('div');
        body.setAttribute('data-mwi-transmute-body', 'true');
        body.style.marginTop = '4px';
        root.appendChild(body);

        this.root = root;
        this.search = search;
        this.picker = picker;
        this.amountInput = amount;
        this.body = body;
        host.appendChild(root);
        this.fillPicker();
        this.render();
        return root;
    }

    /**
     * Every covered item, narrowed by the search text; the picked one is always kept.
     * @returns {void}
     */
    fillPicker() {
        if (!this.picker) return;
        const query = (this.search?.value || '').trim().toLowerCase();
        const targets = coveredTransmuteTargets(dataManager.getInitClientData()?.itemDetailMap);
        const matches = (t) => !query || t.name.toLowerCase().includes(query);
        const shown = targets.filter((t) => matches(t) || t.hrid === this.itemHrid);
        this.picker.textContent = '';
        const placeholder = document.createElement('option');
        placeholder.value = '';
        placeholder.textContent = targets.length
            ? query && !targets.some(matches)
                ? 'No match'
                : 'Choose an item…'
            : 'Nothing to choose';
        this.picker.appendChild(placeholder);
        for (const target of shown) {
            const option = document.createElement('option');
            option.value = target.hrid;
            option.textContent = target.name;
            this.picker.appendChild(option);
        }
        this.picker.value = this.itemHrid && shown.some((t) => t.hrid === this.itemHrid) ? this.itemHrid : '';
    }

    /**
     * Read this character's last item and amount. A pick made while the read was out wins over it.
     * @returns {Promise<void>}
     */
    async load() {
        const owner = currentOwner();
        // Changes made while a read is out are merged into what it brings back. A read that replaces one still out
        // for the same character takes them over; any other starts with none
        if (!this.isLoading() || this.loadingOwner !== owner) this.pending = null;
        const token = ++this.loadToken;
        this.loading = token;
        this.loadingOwner = owner;
        let saved = null;
        try {
            saved = await storage.get(BOX_KEY_PREFIX + owner, STORE, null);
        } catch (error) {
            console.error('[AlchemyBestItems] Could not read the transmuting box:', error);
        }
        // A read another read replaced leaves the newer read's held changes alone
        if (token !== this.loadToken) return;
        this.loading = null;
        const pending = this.pending;
        this.pending = null;
        if (owner !== currentOwner()) return;
        const itemDetailMap = dataManager.getInitClientData()?.itemDetailMap;
        const hrid = typeof saved?.itemHrid === 'string' ? saved.itemHrid : null;
        // Another character's choice never carries over: what is not saved for this one starts empty
        this.itemHrid = hrid && coveredByTransmuteCalculator(hrid, itemDetailMap) ? hrid : null;
        this.amount = saved && 'amount' in saved ? parseAmount(saved.amount) : 1;
        // What the player did while the read was out wins, field by field, and only then is anything written
        if (pending && 'itemHrid' in pending) this.itemHrid = pending.itemHrid;
        if (pending && 'amount' in pending) this.amount = pending.amount;
        if (pending) this.save();
        if (this.amountInput) this.amountInput.value = this.amount === null ? '' : String(this.amount);
        this.fillPicker();
        this.render();
    }

    /**
     * Save the item and amount for this character.
     * @returns {void}
     */
    save() {
        const owner = currentOwner();
        try {
            Promise.resolve(
                storage.set(BOX_KEY_PREFIX + owner, { itemHrid: this.itemHrid, amount: this.amount }, STORE)
            ).catch((error) => console.error('[AlchemyBestItems] Could not save the transmuting box:', error));
        } catch (error) {
            console.error('[AlchemyBestItems] Could not save the transmuting box:', error);
        }
    }

    /**
     * Show an item in the box (a pick, or a "how many?" link).
     * @param {string} itemHrid
     * @param {Object} [options]
     * @param {boolean} [options.scroll] - Bring the box into view
     * @returns {boolean} Whether the item is one the box covers
     */
    setItem(itemHrid, { scroll = false } = {}) {
        if (!coveredByTransmuteCalculator(itemHrid, dataManager.getInitClientData()?.itemDetailMap)) return false;
        this.itemHrid = itemHrid;
        if (this.search && this.search.value) this.search.value = '';
        this.fillPicker();
        this.render();
        // A pick beats a saved choice still being read: merged when the read lands, written then
        if (this.isLoading()) this.pending = { ...this.pending, itemHrid };
        else this.save();
        if (scroll) this.root?.scrollIntoView?.({ block: 'nearest' });
        return true;
    }

    /**
     * The amount wanted changed.
     * @param {*} value - What the field holds
     * @returns {void}
     */
    setAmount(value) {
        this.amount = parseAmount(value);
        this.section?.update(this.amount);
        // Mid-read: kept for the merge, never written over the stored item
        if (this.isLoading()) this.pending = { ...this.pending, amount: this.amount };
        else this.save();
    }

    /**
     * Whether a read of the saved choice is still out.
     * @returns {boolean}
     */
    isLoading() {
        return this.loading !== null && this.loading === this.loadToken;
    }

    /**
     * Draw the body: the section for the picked item, or why there is none.
     * @returns {void}
     */
    render() {
        if (!this.body) return;
        const muted = (text) => {
            this.dropSection();
            this.body.innerHTML = '';
            const note = document.createElement('div');
            note.setAttribute('data-mwi-transmute-note', 'true');
            note.style.color = '#999';
            note.textContent = text;
            this.body.appendChild(note);
        };
        const itemDetailMap = dataManager.getInitClientData()?.itemDetailMap;
        if (coveredTransmuteTargets(itemDetailMap).length === 0) {
            muted('No item can be made by transmuting (the game data has not loaded).');
            return;
        }
        if (!this.itemHrid) {
            muted('Pick an item to see what to transmute for it and how many to buy.');
            return;
        }
        if (this.section && this.sectionHrid === this.itemHrid && this.body.contains(this.section.element)) {
            this.section.update(this.amount);
            return;
        }
        this.dropSection();
        this.body.innerHTML = '';
        const section = createTransmuteSection({ targetHrid: this.itemHrid, mode: 'box' });
        if (!section) {
            muted('Nothing transmutes into this item.');
            return;
        }
        this.section = section;
        this.sectionHrid = this.itemHrid;
        this.body.appendChild(section.element);
        section.update(this.amount);
    }

    /**
     * Stop the shown section's work (it is being replaced, or the modal closed).
     * @returns {void}
     */
    dropSection() {
        this.section?.dispose();
        this.section?.element.remove();
        this.section = null;
        this.sectionHrid = null;
    }

    /**
     * The modal closed or the feature went off: stop every listener and timer. `load` draws again.
     * @returns {void}
     */
    dispose() {
        this.loadToken++;
        this.loading = null;
        this.pending = null;
        if (this.amountTimer) clearTimeout(this.amountTimer);
        this.amountTimer = null;
        this.dropSection();
    }
}
