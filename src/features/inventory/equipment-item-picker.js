/** Searchable Equipment Watch choices, and the row a picked one collapses to, with the game's own item artwork. */
import { addStyles } from '../../utils/dom.js';
import { itemIcon } from '../../utils/overlay-format.js';

const CLASS_NAME = 'toolasha-equipment-item-picker';
const CSS = `
    .${CLASS_NAME} { display: flex; flex-direction: column; gap: 5px; min-width: 0; position: relative; }
    .${CLASS_NAME} input, .${CLASS_NAME} [role="listbox"] {
        box-sizing: border-box; width: 100%; min-width: 0;
        background: rgba(0, 0, 0, 0.35); color: #e8ecf5;
        border: 1px solid rgba(255, 255, 255, 0.12); border-radius: 3px; font: inherit;
    }
    .${CLASS_NAME} input { padding: 5px 7px; }
    .${CLASS_NAME} [role="listbox"] { max-height: 240px; overflow: auto; padding: 2px; }
    .${CLASS_NAME}-hidden {
        position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap;
    }
    .${CLASS_NAME}-picked {
        display: flex; align-items: center; gap: 6px; width: 100%; min-width: 0; min-height: 30px;
        padding: 3px 6px; cursor: pointer; text-align: left; font: inherit; font-size: 11px; font-weight: bold;
        background: rgba(0, 0, 0, 0.35); color: #e8ecf5; overflow-wrap: anywhere;
        border: 1px solid rgba(255, 255, 255, 0.12); border-radius: 3px;
    }
    .${CLASS_NAME}-picked:hover { background: rgba(100, 149, 237, 0.15); }
    .${CLASS_NAME}-picked:focus-visible { outline: 2px solid #9ec4ff; outline-offset: 1px; }
    .${CLASS_NAME} [role="option"] {
        display: flex; align-items: center; gap: 6px; min-height: 24px;
        padding: 3px 6px; cursor: pointer; overflow-wrap: anywhere;
    }
    .${CLASS_NAME} [role="option"]:hover { background: rgba(100, 149, 237, 0.15); }
    .${CLASS_NAME} [aria-selected="true"] { background: rgba(100, 149, 237, 0.3); font-weight: bold; }
    .${CLASS_NAME} [data-active="true"] { outline: 1px solid #9ec4ff; outline-offset: -1px; }
    .${CLASS_NAME} input:focus-visible, .${CLASS_NAME} [role="listbox"]:focus-visible {
        outline: 2px solid #9ec4ff; outline-offset: 1px;
    }
    @media (forced-colors: active) {
        .${CLASS_NAME} [aria-selected="true"] { background: Highlight; color: HighlightText; }
        .${CLASS_NAME} [data-active="true"] { outline-color: Highlight; }
    }
`;

/** The game's own picture of an item, hidden from screen readers since its name stands beside it */
function decorativeIcon(itemHrid) {
    const icon = itemIcon(itemHrid, 20);
    icon.setAttribute('aria-hidden', 'true');
    icon.setAttribute('focusable', 'false');
    return icon;
}

/**
 * The picked item on one line; pressing anywhere on it brings the search and list back.
 * @param {Object} options - What was picked and what to do about changing it
 * @param {string} options.slot - Stable equipment slot, used to preserve focus through redraws
 * @param {string} options.label - Accessible name of the choice being changed
 * @param {string} options.itemHrid - Picked item
 * @param {string} options.name - Its display name
 * @param {Function} options.onReopen - Show the search and list again
 * @returns {HTMLButtonElement}
 */
export function createPickedItem({ slot, label, itemHrid, name, onReopen }) {
    addStyles(CSS, `${CLASS_NAME}-styles`);
    const row = document.createElement('button');
    row.type = 'button';
    row.className = `${CLASS_NAME}-picked`;
    row.dataset.pickChange = 'true';
    row.dataset.panelControl = `${CLASS_NAME}-${slot}-picked`;
    row.setAttribute('aria-label', `${name}. Change ${label}`);
    row.title = 'Pick a different item';

    const text = document.createElement('span');
    text.textContent = name;
    text.style.flex = '1';
    const pencil = document.createElement('span');
    pencil.textContent = '\u270E';
    pencil.setAttribute('aria-hidden', 'true');
    pencil.style.fontSize = '14px';

    row.append(decorativeIcon(itemHrid), text, pencil);
    row.addEventListener('click', onReopen);
    return row;
}

/**
 * Create an inline list box. Filtering never changes the selected HRID or the enhancement level, and neither do
 * the arrow keys: they move the highlight, and a click, Enter or Space picks.
 * All listeners belong to these nodes, so rebuilding or closing the panel releases the picker.
 * @param {Object} options - Caller-owned form state and callbacks
 * @param {string} options.slot - Stable equipment slot, used to preserve focus through redraws
 * @param {string} options.label - Accessible name for the list and search
 * @param {{itemHrid: string, name: string}[]} options.items - Choices in caller-defined order
 * @param {string} options.value - Selected item HRID, or empty for no item
 * @param {string} options.query - Current search text
 * @param {Function} options.onSearch - Store search text without redrawing the panel
 * @param {Function} options.onChange - Pick an item HRID (empty clears selection), the same one again included
 * @param {string|null} [options.highlight] - HRID the arrow keys were last on, kept through redraws
 * @param {Function} [options.onHighlight] - Store the highlighted HRID
 * @param {Function|null} [options.onEscape] - Close the list keeping the earlier pick; without it Escape in the
 *   list returns to the search
 * @returns {HTMLElement} Search, list box and result count
 */
export function createEquipmentItemPicker({
    slot,
    label,
    items,
    value,
    query,
    onSearch,
    onChange,
    highlight = null,
    onHighlight = () => {},
    onEscape = null,
}) {
    addStyles(CSS, `${CLASS_NAME}-styles`);
    const wrap = document.createElement('div');
    wrap.className = CLASS_NAME;
    wrap.style.fontSize = '11px';
    const id = `${CLASS_NAME}-${slot}`;

    const search = document.createElement('input');
    search.type = 'search';
    search.placeholder = 'Search equipment…';
    search.value = query;
    search.dataset.pickSearch = 'true';
    search.dataset.panelControl = `${id}-search`;
    search.setAttribute('aria-label', `Search ${label}`);
    search.setAttribute('aria-controls', id);

    const list = document.createElement('div');
    list.id = id;
    list.tabIndex = 0;
    list.dataset.pickItem = 'true';
    list.dataset.panelControl = id;
    list.setAttribute('role', 'listbox');
    list.setAttribute('aria-label', label);
    list.setAttribute('aria-describedby', `${id}-help`);

    const help = document.createElement('span');
    help.id = `${id}-help`;
    help.textContent =
        'Type to search. Use arrow keys to move and Enter to choose. ' +
        (onEscape ? 'Escape keeps the current item.' : 'Escape returns to search.');
    help.className = `${CLASS_NAME}-hidden`;

    const count = document.createElement('span');
    count.setAttribute('role', 'status');
    count.setAttribute('aria-live', 'polite');
    count.style.color = 'rgba(232, 236, 245, 0.6)';
    let selected = value;
    let wanted = highlight;
    let rows = [];
    let active = -1;

    const markActive = () => {
        rows.forEach((row, index) => {
            row.dataset.active = String(index === active);
        });
        if (rows[active]) list.setAttribute('aria-activedescendant', rows[active].id);
        else list.removeAttribute('aria-activedescendant');
    };
    const move = (index) => {
        if (!rows[index]) return;
        active = index;
        markActive();
        rows[index].scrollIntoView({ block: 'nearest' });
        wanted = rows[index].dataset.itemHrid;
        onHighlight(wanted);
    };
    const choose = (index) => {
        if (!rows[index]) return;
        move(index);
        selected = rows[index].dataset.itemHrid;
        for (const row of rows) row.setAttribute('aria-selected', String(row.dataset.itemHrid === selected));
        onChange(selected);
    };
    const escape = (event) => {
        event.preventDefault();
        if (onEscape) onEscape();
        else search.focus({ preventScroll: true });
    };
    const filter = () => {
        const term = search.value.trim().toLocaleLowerCase();
        const visible = items.filter((item) => item.name.toLocaleLowerCase().includes(term));
        const choices = term ? visible : [{ itemHrid: '', name: '-- Select Item --' }, ...visible];
        list.replaceChildren();
        rows = choices.map((item, index) => {
            const row = document.createElement('div');
            row.id = `${id}-option-${index}`;
            row.dataset.itemHrid = item.itemHrid;
            row.setAttribute('role', 'option');
            row.setAttribute('aria-selected', String(item.itemHrid === selected));
            if (item.itemHrid) row.appendChild(decorativeIcon(item.itemHrid));
            const name = document.createElement('span');
            name.textContent = item.name;
            row.appendChild(name);
            row.addEventListener('click', () => {
                list.focus({ preventScroll: true });
                choose(index);
            });
            list.appendChild(row);
            return row;
        });
        const on = choices.findIndex((item) => item.itemHrid === wanted);
        active =
            on >= 0
                ? on
                : Math.max(
                      0,
                      choices.findIndex((item) => item.itemHrid === selected)
                  );
        markActive();
        list.dataset.panelShape = JSON.stringify(choices.map((item) => item.itemHrid));
        count.textContent = visible.length
            ? `${visible.length} matching ${visible.length === 1 ? 'item' : 'items'}`
            : 'No matching equipment';
        // The count is for screen readers; that nothing matches is for everyone
        count.className = visible.length ? `${CLASS_NAME}-hidden` : '';
    };
    search.addEventListener('input', () => {
        onSearch(search.value);
        filter();
    });
    search.addEventListener('keydown', (event) => {
        event.stopPropagation();
        // Candidate navigation/confirmation belongs to the input method, not this picker.
        if (event.isComposing || event.keyCode === 229) return;
        // Only where there is a pick to go back to; the box otherwise clears itself
        if (event.key === 'Escape' && onEscape) {
            escape(event);
        } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            list.focus({ preventScroll: true });
            // Stepping into the list starts on the choice already made
            const kept = selected ? rows.findIndex((row) => row.dataset.itemHrid === selected) : -1;
            move(kept >= 0 ? kept : event.key === 'ArrowDown' ? 0 : rows.length - 1);
        }
    });
    list.addEventListener('keydown', (event) => {
        // Never also trigger a game hotkey, including when the list is empty.
        event.stopPropagation();
        if (event.isComposing || event.keyCode === 229) return;
        const steps = { ArrowDown: 1, ArrowUp: -1, PageDown: 10, PageUp: -10 };
        if (Object.hasOwn(steps, event.key) || ['Home', 'End', 'Enter', ' '].includes(event.key)) {
            event.preventDefault();
            const next =
                event.key === 'Home'
                    ? 0
                    : event.key === 'End'
                      ? rows.length - 1
                      : Math.min(rows.length - 1, Math.max(0, active + (steps[event.key] || 0)));
            if (event.key === 'Enter' || event.key === ' ') choose(next);
            else move(next);
        } else if (event.key === 'Escape') {
            escape(event);
        } else if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
            event.preventDefault();
            search.focus({ preventScroll: true });
            search.value += event.key;
            search.dispatchEvent(new Event('input', { bubbles: true }));
        }
    });
    filter();
    wrap.append(search, list, count, help);
    return wrap;
}
