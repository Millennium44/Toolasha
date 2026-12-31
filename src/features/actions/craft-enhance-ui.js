/**
 * The pieces the Craft & Enhance window's tables are drawn with: controls, a header, a row and an opened row.
 *
 * Laid out by the width of the window, not of the screen, so a narrow window on a desktop reads like a phone. A row
 * is one line when there is room and two when there is not (item, level and hide above, the figures below, under the
 * header's labels), so nothing scrolls sideways. The header stays in view, since it is what names the figures and what
 * sorts them. Everything pressed is at least 36 px high.
 *
 * A figure on a closed row never hides that something is wrong with it: a missing one reads "—", and one that is
 * estimated, counted at 0, partial or held to the market volume carries "*". Why is written out in the opened row.
 */

import { formatKMB } from '../../utils/formatters.js';
import { GAME_COLORS, styleGameButton } from '../../utils/game-look.js';
import { itemLabel } from '../../utils/overlay-format.js';

export const MUTED = 'rgba(232, 236, 245, 0.55)';
export const INK = '#e8ecf5';
export const GOOD = '#4ade80';
export const BAD = '#f87171';
export const WARN = '#ffb74d';

const CSS = `
.mwi-ce { container-type: inline-size; display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.mwi-ce-bar { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; min-width: 0; }
.mwi-ce-control { min-height: 36px; min-width: 36px; box-sizing: border-box; }
.mwi-ce-line { display: grid; align-items: center; column-gap: 6px; min-height: 36px;
  grid-template-columns: var(--ce-flag, 22px) minmax(130px, 2.2fr) 58px repeat(var(--ce-cols), minmax(62px, 1fr)) 36px; }
.mwi-ce-line.mwi-ce-with-mark {
  grid-template-columns: var(--ce-flag, 22px) minmax(130px, 2.2fr) 58px 22px repeat(var(--ce-cols), minmax(62px, 1fr)) 36px; }
.mwi-ce-mark { text-align: center; }
.mwi-ce-flag { min-height: 36px; }
.mwi-ce-flag > span { display: inline-block; width: 14px; height: 14px; line-height: 14px; font-size: 12px;
  border: 1px solid ${MUTED}; border-radius: 3px; }
.mwi-ce-flag[aria-pressed="true"] > span { border-color: #c4b5fd; color: #c4b5fd; }
.mwi-ce-flag:disabled { opacity: 0.4; cursor: default; }
.mwi-ce-row.mwi-ce-lit { background: rgba(167, 139, 250, 0.22); box-shadow: inset 3px 0 0 #c4b5fd; }
@media (pointer: coarse) { .mwi-ce { --ce-flag: 32px; } }
.mwi-ce-figures { display: contents; }
.mwi-ce-figure { text-align: right; white-space: nowrap; }
.mwi-ce-head { position: sticky; top: -8px; z-index: 1; background: ${GAME_COLORS.background}; }
.mwi-ce-row { border-bottom: 1px solid rgba(255, 255, 255, 0.07); }
.mwi-ce-row > .mwi-ce-line { cursor: pointer; }
.mwi-ce-row > .mwi-ce-line:hover { background: rgba(255, 255, 255, 0.05); }
.mwi-ce-bare { background: none; border: none; color: inherit; font: inherit; cursor: pointer; padding: 0; }
.mwi-ce-bare.mwi-ce-market { justify-self: stretch; display: flex; align-items: center; gap: 4px;
  min-width: 44px; min-height: 36px; padding: 0 4px; border: 1px solid rgba(255, 255, 255, 0.18); border-radius: 4px; }
.mwi-ce-bare.mwi-ce-market:hover { background: rgba(147, 197, 253, 0.15); border-color: #93c5fd; }
@media (pointer: coarse) { .mwi-ce-bare.mwi-ce-market { min-height: 40px; } }
.mwi-ce-cards { display: grid; gap: 6px; grid-template-columns: repeat(auto-fill, minmax(min(100%, 220px), 1fr)); }
.mwi-ce-card { border: 1px solid ${GAME_COLORS.border}; border-radius: 4px; padding: 6px 8px; min-width: 0; }
.mwi-ce-pair { display: flex; justify-content: space-between; gap: 8px; }
.mwi-ce-note { color: ${MUTED}; font-size: 11px; overflow-wrap: anywhere; }
@container (max-width: 680px) {
  .mwi-ce-line { grid-template-columns: var(--ce-flag, 22px) minmax(0, 1fr) auto 36px; }
  .mwi-ce-line > .mwi-ce-flag { grid-area: 1 / 1; }
  .mwi-ce-line > .mwi-ce-name { grid-area: 1 / 2; }
  .mwi-ce-line > .mwi-ce-level { grid-area: 1 / 3; }
  .mwi-ce-line > .mwi-ce-hide { grid-area: 1 / 4; }
  .mwi-ce-line.mwi-ce-with-mark { grid-template-columns: var(--ce-flag, 22px) minmax(0, 1fr) auto 22px 36px; }
  .mwi-ce-line.mwi-ce-with-mark > .mwi-ce-mark { grid-area: 1 / 4; }
  .mwi-ce-line.mwi-ce-with-mark > .mwi-ce-hide { grid-area: 1 / 5; }
  .mwi-ce-line > .mwi-ce-figures { grid-area: 2 / 1 / auto / -1; display: grid; column-gap: 4px; padding-bottom: 4px;
    grid-template-columns: repeat(var(--ce-narrow-cols), minmax(0, 1fr)); }
  .mwi-ce-figure.mwi-ce-wide { display: none; }
  .mwi-ce-head > .mwi-ce-flag, .mwi-ce-head > .mwi-ce-name, .mwi-ce-head > .mwi-ce-level, .mwi-ce-head > .mwi-ce-mark,
  .mwi-ce-head > .mwi-ce-hide { display: none; }
  .mwi-ce-head > .mwi-ce-figures { grid-area: 1 / 1 / auto / -1; align-items: center; padding-bottom: 0; }
  .mwi-ce-head .mwi-ce-figure { white-space: normal; min-width: 0; line-height: 1.15; font-size: 11px; }
}
`;

/**
 * @param {string} tag - Element name
 * @param {string} [className] - Classes
 * @param {string} [text] - Text
 * @returns {HTMLElement}
 */
export function element(tag, className = '', text = '') {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
}

/**
 * The window's body, holding its own stylesheet, so nothing is left in the page when it closes.
 * @returns {HTMLElement}
 */
export function windowBody() {
    const root = element('div', 'mwi-ce');
    root.appendChild(element('style', '', CSS));
    return root;
}

/**
 * @param {string} label - Text
 * @param {Function} onClick - Handler
 * @param {boolean} [active=false] - Drawn pressed
 * @returns {HTMLButtonElement}
 */
export function controlButton(label, onClick, active = false) {
    const button = element('button', 'mwi-ce-control', label);
    button.type = 'button';
    styleGameButton(button, active ? 'primary' : 'quiet', true);
    button.addEventListener('click', onClick);
    return button;
}

/**
 * A button that stays pressed. Said by `aria-pressed` and a check mark too, not by its color alone.
 * @param {string} label - Text
 * @param {boolean} on - Whether it is pressed
 * @param {Function} onClick - Handler
 * @returns {HTMLButtonElement}
 */
export function toggleButton(label, on, onClick) {
    const button = controlButton(on ? `✓ ${label}` : label, onClick, on);
    button.setAttribute('aria-pressed', String(on));
    return button;
}

/**
 * @param {HTMLElement} input - A select or an input
 * @returns {HTMLElement} The same element
 */
export function styleField(input) {
    input.classList.add('mwi-ce-control');
    Object.assign(input.style, {
        padding: '2px 8px',
        borderRadius: '4px',
        border: '1px solid rgba(255,255,255,0.25)',
        background: GAME_COLORS.background,
        color: INK,
        fontSize: '12px',
        maxWidth: '100%',
    });
    return input;
}

/**
 * @param {Array<[string, string]>} options - `[value, label]` pairs
 * @param {string} value - The chosen value
 * @param {string} label - What it chooses, for a screen reader
 * @param {(value: string) => void} onPick - Handler
 * @returns {HTMLSelectElement}
 */
export function selectField(options, value, label, onPick) {
    const select = element('select', 'toolasha-select');
    for (const [key, text] of options) {
        const option = element('option', '', text);
        option.value = key;
        select.appendChild(option);
    }
    select.value = value;
    select.setAttribute('aria-label', label);
    select.addEventListener('change', () => onPick(select.value));
    return styleField(select);
}

/**
 * A gold figure as text: "—" when it is missing, never 0.
 * @param {number|null|undefined} value - Gold
 * @returns {string}
 */
export function goldText(value) {
    return Number.isFinite(value) ? formatKMB(Math.round(value)) : '—';
}

/**
 * @typedef {Object} Figure
 * @property {string} key - Column key
 * @property {string} text - What is drawn
 * @property {string} [color] - Text color
 * @property {boolean} [missing] - It has no value
 * @property {boolean} [marked] - Something about it needs reading: drawn with "*"
 * @property {string} [why] - Why it is missing or marked, on hover beside being in the opened row
 */

/**
 * @param {string} key - Column key
 * @param {number|null|undefined} value - Gold (or XP), null when it could not be worked out
 * @param {Object} [options] - Options
 * @param {boolean} [options.signed] - Color by sign
 * @param {boolean} [options.marked] - Mark it
 * @param {boolean} [options.muted] - Draw it muted
 * @param {string} [options.why] - Why it is missing or marked
 * @returns {Figure}
 */
export function goldFigure(key, value, { signed = false, marked = false, muted = false, why = '' } = {}) {
    if (!Number.isFinite(value)) return { key, text: '—', color: MUTED, missing: true, why };
    const color = muted ? MUTED : !signed ? INK : Math.round(value) >= 0 ? GOOD : BAD;
    return { key, text: goldText(value), color, marked, why };
}

/**
 * The traded-volume figure: "…" while it is looked up, "?" when it is not known, a measured 0 as 0, and what is not
 * quite one a day as "<1".
 * @param {string} key - Column key
 * @param {{known?: boolean, unitsPerDay?: number}|undefined} volume - The measured volume
 * @param {boolean} asked - Whether it is, or will be, looked up
 * @param {(unitsPerDay: number) => number} [shown] - What of it to show
 * @returns {Figure}
 */
export function volumeFigure(key, volume, asked, shown = (units) => units) {
    if (volume?.known) {
        const units = shown(volume.unitsPerDay);
        return { key, text: units > 0 && units < 1 ? '<1' : formatKMB(Math.round(units)), state: 'known' };
    }
    const state = volume ? 'unknown' : asked ? 'pending' : 'not-asked';
    return { key, text: state === 'pending' ? '…' : '?', color: MUTED, state };
}

/**
 * Tell a line how many figures it holds: all of them, and on two lines all but the `wide` ones.
 * @param {HTMLElement} line - A header or a row
 * @param {Array<{wide?: boolean}>} columns - The figure columns
 */
function sizeColumns(line, columns) {
    line.style.setProperty('--ce-cols', String(columns.length));
    line.style.setProperty('--ce-narrow-cols', String(columns.filter((column) => !column.wide).length));
}

const figureClass = (column) => `mwi-ce-figure${column.wide ? ' mwi-ce-wide' : ''}`;

/**
 * @param {Array<{key: string, label: string, sort?: boolean, wide?: boolean, title?: string}>} columns - The figure
 *   columns; a `wide` one is left to the opened row when a row takes two lines
 * @param {{sort: string, descending: boolean, onSort: (key: string) => void}} order - The order in force
 * @param {{label: string, title: string}|null} [mark] - A narrow column after Level, when the rows carry one
 * @returns {HTMLElement}
 */
export function headerLine(columns, { sort, descending, onSort }, mark = null) {
    const line = element('div', 'mwi-ce-line mwi-ce-head');
    line.style.cssText = `color: ${MUTED}; border-bottom: 1px solid rgba(255,255,255,0.2);`;
    sizeColumns(line, columns);
    line.append(
        element('span', 'mwi-ce-flag'),
        element('span', 'mwi-ce-name', 'Item'),
        element('span', 'mwi-ce-level', 'Level')
    );
    if (mark) {
        line.classList.add('mwi-ce-with-mark');
        const head = element('span', 'mwi-ce-mark', mark.label);
        head.title = mark.title;
        line.appendChild(head);
    }
    const figures = element('span', 'mwi-ce-figures');
    for (const column of columns) {
        if (column.sort === false) {
            const label = element('span', figureClass(column), column.label);
            if (column.title) label.title = column.title;
            figures.appendChild(label);
            continue;
        }
        const on = sort === column.key;
        const button = element('button', `mwi-ce-bare mwi-ce-control ${figureClass(column)}`);
        button.type = 'button';
        if (column.title) button.title = column.title;
        button.textContent = `${column.label}${on ? (descending ? ' ▼' : ' ▲') : ''}`;
        button.setAttribute('data-ce-sort', column.key);
        button.setAttribute('data-ce-focus', `sort:${column.key}`);
        button.addEventListener('click', () => onSort(column.key));
        figures.appendChild(button);
    }
    line.append(figures, element('span', 'mwi-ce-hide'));
    return line;
}

/**
 * One item. The whole line opens it; its name is the button the keyboard reaches.
 * @param {Object} args - What to draw
 * @param {string} args.id - The row's identity
 * @param {string} args.itemHrid - Item
 * @param {string} args.itemName - Its name
 * @param {string} [args.note] - Short text after the name
 * @param {boolean} [args.noteBad] - The note is a problem
 * @param {string} args.levelText - The level the figures are for
 * @param {string} [args.levelWhy] - Why the level is marked
 * @param {((level: number) => void)|null} [args.onLevel] - Makes the level a button that opens it on the
 *   Marketplace; it is handed the level the button shows when pressed
 * @param {{letter: string, sure: boolean, text: string}|null} [args.mark] - The narrow column after Level
 * @param {Array<Object>} args.columns - The figure columns
 * @param {Array<Figure>} args.figures - One per column
 * @param {boolean} args.open - Whether it is opened
 * @param {Function} args.onToggle - Open or close it
 * @param {Function|null} args.onHide - Hide the item; null while it cannot be saved
 * @param {{on: boolean, onPress: Function|null}} args.flag - The player's own highlight; `onPress` is null while it
 *   cannot be saved
 * @param {() => HTMLElement} args.details - Builds the opened part
 * @returns {HTMLElement}
 */
export function itemRow({
    id,
    itemHrid,
    itemName,
    note = '',
    noteBad = false,
    levelText,
    levelWhy = '',
    onLevel = null,
    mark = null,
    columns,
    figures,
    open,
    onToggle,
    onHide,
    flag,
    details,
}) {
    const row = element('div', 'mwi-ce-row');
    row.setAttribute('data-ce-row', id);
    const line = element('div', 'mwi-ce-line');
    sizeColumns(line, columns);
    line.addEventListener('click', onToggle);

    const name = element('button', 'mwi-ce-bare mwi-ce-control mwi-ce-name');
    name.type = 'button';
    name.style.cssText = 'text-align: left; color: #93c5fd; min-width: 0;';
    name.setAttribute('aria-expanded', String(open));
    name.setAttribute('data-ce-focus', `row:${id}`);
    name.append(element('span', '', open ? '▾ ' : '▸ '), itemLabel(itemHrid, itemName));
    if (note) {
        const extra = element('span', '', ` ${note}`);
        extra.setAttribute('data-ce-item-note', 'true');
        extra.style.cssText = `font-size: 11px; color: ${noteBad ? BAD : MUTED};`;
        name.appendChild(extra);
    }

    const level = levelCell(levelText, levelWhy, onLevel, itemName);

    const values = element('span', 'mwi-ce-figures');
    columns.forEach((column, index) => {
        const figure = figures[index];
        const cell = element('span', figureClass(column));
        cell.setAttribute('data-ce-figure', column.key);
        const value = element('span', 'mwi-ce-value', `${figure.text}${figure.marked ? '*' : ''}`);
        value.style.color = figure.color ?? INK;
        if (figure.missing) value.setAttribute('data-ce-missing', 'true');
        if (figure.marked) value.setAttribute('data-ce-marked', 'true');
        if (figure.state) value.setAttribute('data-ce-volume', figure.state);
        if (figure.why) value.title = figure.why;
        cell.appendChild(value);
        values.appendChild(cell);
    });

    const hide = element('button', 'mwi-ce-bare mwi-ce-control mwi-ce-hide', '✕');
    hide.type = 'button';
    hide.style.color = MUTED;
    hide.disabled = !onHide;
    hide.title = onHide ? `Hide ${itemName}` : 'The hidden list has not been read, so nothing can be hidden yet';
    hide.setAttribute('aria-label', `Hide ${itemName}`);
    hide.setAttribute('data-ce-hide', itemHrid);
    hide.addEventListener('click', (event) => {
        // Not the row's own click: hiding an item must not open it
        event.stopPropagation();
        onHide?.();
    });

    const flagButton = element('button', 'mwi-ce-bare mwi-ce-flag');
    flagButton.type = 'button';
    flagButton.appendChild(element('span', '', flag.on ? '\u2713' : ''));
    flagButton.disabled = !flag.onPress;
    flagButton.title = !flag.onPress
        ? 'The saved marks have not been read, so rows cannot be marked yet'
        : flag.on
          ? 'Marked. Press to unmark'
          : 'Mark this row';
    flagButton.setAttribute('aria-label', `Mark ${itemName} ${levelText.replace('*', '')}`);
    flagButton.setAttribute('aria-pressed', String(flag.on));
    flagButton.setAttribute('data-ce-flag', id);
    flagButton.setAttribute('data-ce-focus', `flag:${id}`);
    flagButton.addEventListener('click', (event) => {
        // Not the row's own click: marking a row must not open it
        event.stopPropagation();
        flag.onPress?.();
    });
    if (flag.on) row.classList.add('mwi-ce-lit');

    line.append(flagButton, name, level);
    if (mark) {
        line.classList.add('mwi-ce-with-mark');
        const cell = element('span', 'mwi-ce-mark', mark.letter);
        cell.setAttribute('data-ce-buy-mark', mark.sure ? mark.letter : `${mark.letter}?`);
        // Said by the letter and in words, not by color
        cell.setAttribute('role', 'img');
        const label = `${mark.letter === 'B' ? 'Buy it' : mark.sure ? 'Craft it' : 'Craft it, not compared'}: ${mark.text}`;
        cell.setAttribute('aria-label', label);
        cell.title = mark.text;
        cell.style.color = mark.sure ? INK : MUTED;
        if (mark.letter === 'B') cell.style.fontWeight = '700';
        line.appendChild(cell);
    }
    line.append(values, hide);
    row.appendChild(line);
    if (open) {
        const more = details();
        more.setAttribute('data-ce-details', id);
        row.appendChild(more);
    }
    return row;
}

/**
 * The level a closed row shows. With `onLevel` it is a button (at least 36 px each way, inside the level column)
 * that opens that level on the Marketplace.
 * @param {string} levelText - The level as drawn, "+5" or "+5*"
 * @param {string} levelWhy - Why it is marked
 * @param {((level: number) => void)|null} onLevel - Handler
 * @param {string} itemName - For the label
 * @param {string} id - The row's id, for keeping keyboard focus through a redraw
 * @returns {HTMLElement}
 */
function levelCell(levelText, levelWhy, onLevel, itemName, id) {
    const text = element('span', onLevel ? '' : 'mwi-ce-level', levelText);
    text.setAttribute('data-ce-shown-level', levelText);
    if (levelWhy) text.title = levelWhy;
    if (!onLevel) return text;

    const button = element('button', 'mwi-ce-bare mwi-ce-control mwi-ce-level mwi-ce-market');
    button.type = 'button';
    button.style.cssText = 'text-align: left; white-space: nowrap;';
    const mark = element('span', '', ' \u2197');
    mark.setAttribute('aria-hidden', 'true');
    mark.style.cssText = 'color: #93c5fd; font-size: 17px; line-height: 1;';
    button.append(text, mark);
    const shown = parseInt(levelText.slice(1), 10);
    button.setAttribute('data-ce-market', String(shown));
    // By row alone: the level shown can change when a volume lands, and focus stays with the row's button
    button.setAttribute('data-ce-focus', `market:${id}`);
    button.setAttribute('aria-label', `Open ${itemName} +${shown} on the Marketplace`);
    button.title = [`Open +${shown} on the Marketplace`, levelWhy].filter(Boolean).join('\n');
    button.addEventListener('click', (event) => {
        // Not the row's own click: going to the market must not open the row
        event.stopPropagation();
        onLevel(Number(button.getAttribute('data-ce-market')));
    });
    return button;
}

/**
 * One level's figures in an opened row.
 * @param {Object} args - What to draw
 * @param {string} args.title - Heading
 * @param {number} args.level - The level
 * @param {Array<[string, string]>} args.pairs - `[label, value]` lines
 * @param {string[]} args.notes - What has to be said about them
 * @param {(() => void)|null} [args.onMarket] - Adds a "Marketplace" button for this card's level
 * @param {string} [args.rowId] - The row's id, for that button's focus key
 * @returns {HTMLElement}
 */
export function levelCard({ title, level, pairs, notes, onMarket = null, rowId = '' }) {
    const card = element('div', 'mwi-ce-card');
    card.setAttribute('data-ce-card', String(level));
    const heading = element('div', '', title);
    heading.style.fontWeight = '600';
    card.appendChild(heading);
    for (const [label, value] of pairs) {
        const pair = element('div', 'mwi-ce-pair');
        const name = element('span', '', label);
        name.style.color = MUTED;
        pair.append(name, element('span', '', value));
        card.appendChild(pair);
    }
    card.append(...noteLines(notes));
    if (onMarket) {
        const open = controlButton('Marketplace', onMarket);
        open.setAttribute('data-ce-card-market', String(level));
        open.setAttribute('data-ce-focus', `card-market:${rowId}:${level}`);
        open.setAttribute('aria-label', `Open +${level} on the Marketplace`);
        card.appendChild(open);
    }
    return card;
}

/**
 * @param {string[]} notes - Sentences; empty ones are skipped and a repeated one is said once
 * @returns {HTMLElement[]}
 */
export function noteLines(notes) {
    return [...new Set(notes.filter(Boolean).flatMap((note) => note.split('\n')))].map((note) =>
        element('div', 'mwi-ce-note', note)
    );
}

/**
 * The foot of a table with hidden items: how many, and the way back for each and for all.
 * @param {Object} args - What to draw
 * @param {Array<{itemHrid: string, itemName: string}>} args.items - The hidden items
 * @param {boolean} args.open - Whether they are listed
 * @param {Function} args.onToggle - List them or not
 * @param {(itemHrids: string[]) => void} args.onShow - Bring items back
 * @returns {HTMLElement}
 */
export function hiddenFoot({ items, open, onToggle, onShow }) {
    const foot = element('div');
    foot.setAttribute('data-ce-hidden', String(items.length));
    const toggle = element(
        'button',
        'mwi-ce-bare mwi-ce-control',
        `${items.length} hidden · ${open ? 'Close' : 'Show'}`
    );
    toggle.type = 'button';
    toggle.style.color = MUTED;
    toggle.setAttribute('aria-expanded', String(open));
    toggle.setAttribute('data-ce-hidden-toggle', 'true');
    toggle.setAttribute('data-ce-focus', 'hidden');
    toggle.addEventListener('click', onToggle);
    foot.appendChild(toggle);
    if (!open) return foot;
    const list = element('div', 'mwi-ce-bar');
    for (const { itemHrid, itemName } of items) {
        const back = controlButton('', () => onShow([itemHrid]));
        back.append(itemLabel(itemHrid, itemName), element('span', '', ' ↺'));
        back.setAttribute('aria-label', `Show ${itemName} again`);
        back.setAttribute('data-ce-unhide', itemHrid);
        list.appendChild(back);
    }
    const all = controlButton('Show all again', () => onShow(items.map((item) => item.itemHrid)));
    all.setAttribute('data-ce-unhide-all', 'true');
    list.appendChild(all);
    foot.appendChild(list);
    return foot;
}
