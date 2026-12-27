/**
 * What this script has to know about TrialMaxxing, another userscript that works on the guild pages.
 *
 * It draws into the game's own elements and reuses the game's class names, so "the first element with
 * class X" is not always the game's. Everything about it that is relied on is named here:
 *
 * - its own guild tab (`tm-guild-tab`) and that tab's panel (`tm-guild-tab-panel`), which reuses the
 *   game's trials classes;
 * - its fold button on the Trials tab (`tm-trials-intro`), placed before the game's first row and holding
 *   a copy of the game's status row. Folded, its styles hide that first row, and it moves its button back
 *   whenever anything comes between the button and the row, so our blocks stand above the button;
 * - the class it puts on the members table (`tm-gm`): the rows become a grid with one track per header, it
 *   takes over every header click, sorts by the first number in a cell's text and places the cells by
 *   position on phones.
 *
 * - what it adds inside the trial tiles, the info row and the trials tab: projected tiers, levels and
 *   points, route and status marks, its roster lists and upload pills. None of it is the game's, and none
 *   of it may be read, or saved, as a card's name, level, tier, points, reading or clock.
 *
 * - its own list of who has not signed up (`.tm-trial-check-list[data-list="signup"]`), for which its styles
 *   hide ours and, folded, the row holding ours. It can read "everyone is signed up" with no roster to go on.
 *
 * - its box of this character's combat assignment on the Trials tab (`#tm-combat-assignment-panel`), with one
 *   sprite icon per assigned ability. In its list form it keeps the box directly after the tile grid, in its
 *   compact form directly after the grid's last tile, and moves it back when anything is between. So whatever is
 *   ours goes after the box, never before it.
 *
 * Without TrialMaxxing none of these exist and nothing here does anything.
 */

const MAIN_STYLE_ID = 'trial-maxing-style';
const TAB_ID = 'tm-guild-tab';
const TAB_PANEL_ID = 'tm-guild-tab-panel';
const INTRO_ID = 'tm-trials-intro';
const TABLE_CLASS = 'tm-gm';

/**
 * Every element it adds that can sit where the game's trial text is read. Not every `tm-` class: it also
 * puts classes of its own on the game's elements (a tile gets `tm-trial-guidance-host`).
 */
export const TRIALMAXXING_ADDED = [
    `#${TAB_ID}`,
    `#${TAB_PANEL_ID}`,
    `#${INTRO_ID}`,
    '#tm-trials-indicator',
    '#tm-setup-gate',
    '.tm-proj',
    '.tm-proj-total',
    '.tm-trial-route-overlay',
    '.tm-trial-status-badge',
    '.tm-trial-note',
    '.tm-trial-complete-frame',
    '.tm-combat-assignment-panel',
    '.tm-combat-assignment-hover',
    '.tm-skilling-assignment-hover',
    '.tm-trial-check-wrap',
    '.tm-trial-check-list',
    '.tm-ub-wrap',
    '.tm-ub-mpill',
    '.tm-ub-floating',
].join(', ');

const STYLE_ID = 'mwi-beside-trialmaxxing';
/** Sort value hidden at the start of a cell, or the mark in a header */
const HIDDEN_ATTR = 'data-mwi-sort-value';
const SORT_ICON = '.mwi-col-sort-icon';
const ASSIGNMENT_ID = 'tm-combat-assignment-panel';
/** Our list of unlearned abilities, which stands directly after its assignment box */
export const TM_ABILITIES_CLASS = 'mwi-tm-abilities';

/**
 * Whether TrialMaxxing runs on this page. It adds its style and a page object as it starts, on every page and
 * for every character, also one it is switched off for. Either script can start first, so ask when the answer
 * is needed and never keep it. Only the object's presence is looked at: nothing on it is called or read.
 * @returns {boolean} True once it has started here
 */
export function isTrialMaxxingInstalled() {
    try {
        if (typeof document !== 'undefined' && document.getElementById(MAIN_STYLE_ID)) return true;
        const page = typeof unsafeWindow !== 'undefined' ? unsafeWindow : globalThis;
        return Boolean(page?.__TRIAL_MAXING__);
    } catch {
        return false;
    }
}

/**
 * @param {Node|null|undefined} node - Any node
 * @returns {boolean} True for the root of something TrialMaxxing added
 */
export function isTrialMaxxingNode(node) {
    return Boolean(node?.matches?.(TRIALMAXXING_ADDED));
}

/**
 * @param {Element|null|undefined} el - Any element
 * @returns {boolean} True for, or inside, something TrialMaxxing added
 */
export function inTrialMaxxingAddition(el) {
    return Boolean(el?.closest?.(TRIALMAXXING_ADDED));
}

/**
 * @param {Element|null|undefined} el - Any element
 * @returns {boolean} True inside TrialMaxxing's own guild tab panel
 */
export function inTrialMaxxingTab(el) {
    return Boolean(el?.closest?.(`#${TAB_PANEL_ID}`));
}

/**
 * @param {Element} el - A button of the guild panel's tab strip
 * @returns {boolean} True for the tab TrialMaxxing appends
 */
export function isTrialMaxxingTab(el) {
    return el?.id === TAB_ID;
}

/**
 * @param {Element} el - An element of the game's
 * @returns {string} Its `textContent` without anything TrialMaxxing added inside it
 */
export function textOutsideTrialMaxxing(el) {
    if (!el.querySelector?.(TRIALMAXXING_ADDED)) return el.textContent || '';
    const copy = el.cloneNode(true);
    for (const added of copy.querySelectorAll(TRIALMAXXING_ADDED)) added.remove();
    return copy.textContent || '';
}

/**
 * The game's own trial status row, not the copy inside the fold button.
 * @param {Element} root - The trials root
 * @returns {Element|null} The row
 */
export function gameStatusRow(root) {
    const rows = root.querySelectorAll('[class*="GuildPanel_eventStatusRow"]');
    return Array.from(rows).find((row) => !row.closest(`#${INTRO_ID}`)) || null;
}

/**
 * @param {Element} root - The trials root
 * @returns {HTMLElement|null} The fold button on this tab
 */
export function trialMaxxingIntro(root) {
    return root.querySelector(`#${INTRO_ID}`);
}

/** Our blocks that stand above the fold button, top to bottom: opening it then never moves them */
const ABOVE_INTRO = ['.mwi-trial-signups', '[data-mwi-block="payout"]'];

/**
 * Stand our sign-up list and payout directly above the fold button, in that order, as wide as it is. Moves and
 * writes only what differs, so it can run on every pass. The button itself stays next to the game's first row,
 * where its owner puts it back.
 * @param {Element} root - The trials root
 * @param {HTMLElement|null} [added] - One of the two that is not on the page yet
 * @returns {boolean} False without the button: the caller places its block itself
 */
export function liftAboveTrialMaxxingIntro(root, added = null) {
    const intro = trialMaxxingIntro(root);
    const content = intro?.parentElement;
    if (!content) return false;
    followIntro(intro);
    let next = intro;
    for (const selector of [...ABOVE_INTRO].reverse()) {
        const block = added?.matches(selector) ? added : content.querySelector(selector);
        if (!block) continue;
        if (block.nextElementSibling !== next) next.before(block);
        sizeLikeIntro(block, intro);
        next = block;
    }
    return true;
}

/** Size a block standing beside the game's rows as the fold button is, or full width until that is sized */
function sizeLikeIntro(block, intro) {
    const box = trialMaxxingIntroBox(intro) || { width: '100%' };
    for (const [property, value] of Object.entries({ boxSizing: 'border-box', gridColumn: '1 / -1', ...box })) {
        if (block.style[property] !== value) block.style[property] = value;
    }
}

let introObserver = null;
let followedIntro = null;

/** Resize our blocks when the fold button is resized, without waiting for a redraw. Writes only to ours. */
function followIntro(intro) {
    if (followedIntro === intro) return;
    introObserver?.disconnect();
    introObserver = new MutationObserver(() => {
        for (const selector of ABOVE_INTRO) {
            const block = intro.parentElement?.querySelector(selector);
            if (block) sizeLikeIntro(block, intro);
        }
    });
    introObserver.observe(intro, { attributes: true, attributeFilter: ['style'] });
    followedIntro = intro;
}

/** Stop following the fold button. A feature still drawing follows it again on its next pass. */
export function unfollowTrialMaxxingIntro() {
    introObserver?.disconnect();
    introObserver = null;
    followedIntro = null;
}

/**
 * The width and left edge the fold button was given to line up with the trial tiles.
 * @param {HTMLElement} intro - The fold button
 * @returns {{width: string, marginLeft: string, maxWidth: string}|null} Null while it has not been sized
 */
export function trialMaxxingIntroBox(intro) {
    const { width, marginLeft } = intro.style;
    if (!width) return null;
    const left = marginLeft || '0px';
    // The limit keeps a figure measured on a wider screen from running off a narrow one
    return { width, marginLeft: left, maxWidth: `calc(100% - ${left})` };
}

/**
 * Show our sign-up list again, and the folded row holding it, while its own list is on screen saying nobody
 * is missing. A list with names, or closed so that it says nothing, keeps its choice. The repeated class is
 * there to outweigh its rules, which are `!important` too. Its styles still keep the rest of a folded row
 * out of sight.
 * @returns {string} CSS
 */
function signupListStyle() {
    const tab = '[class*="GuildPanel_trialsTab"]';
    const list = '.tm-trial-check-list[data-list="signup"]';
    const rules = (state) => {
        const empty = `${tab}:has(${list}${state} .tm-check-empty)`;
        return `
        ${empty} .mwi-trial-signups.mwi-trial-signups.mwi-trial-signups { display: block !important; }
        ${empty} [data-tm-intro="closed"] > [class*="SkillActionGrid"]:has(.mwi-trial-signups) { display: grid !important; }`;
    };
    // On a phone its lists open and close on their own mark, whatever the desktop one says
    return `
        @media (min-width: 601px) {${rules('[data-collapsed="false"]')} }
        @media (max-width: 600px) {${rules('[data-tm-open="true"]')} }`;
}

/**
 * With our columns its Contributions grid needs 60 + 150 + 7 x 70 = 700 px, plus the scrollbar and padding,
 * and the game holds the tab to 700 px. `__` keeps this off the table and its container, whose class names
 * start the same way.
 */
const WIDE_MEMBERS_TAB = `@media (min-width: 601px) {
        [class*="GuildPanel_membersTab__"]:has(table.${TABLE_CLASS}[data-tm-gm-view="contributions"]) { max-width: min(760px, 100%) !important; } }`;

/**
 * Add the style that lets our parts live beside its own. Inert without it.
 * @param {string} cssPrefix - Class of the columns we add to the members table
 */
export function ensureTrialMaxxingStyle(cssPrefix) {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
        table.${TABLE_CLASS} > * > tr > [class*="GuildPanel_activity"] { display: flex !important; }
        @media (max-width: 600px) { table.${TABLE_CLASS} .${cssPrefix} { display: none !important; } }
        ${WIDE_MEMBERS_TAB}
        ${signupListStyle()}`;
    document.head.appendChild(style);
}

/** Remove the style added beside TrialMaxxing */
export function removeTrialMaxxingStyle() {
    document.getElementById(STYLE_ID)?.remove();
}

/** Put a hidden value at the start of an element, change it, or (null) take it out */
function setHidden(el, value) {
    let span = el.querySelector(`:scope > [${HIDDEN_ATTR}]`);
    if (value === null) {
        span?.remove();
        return;
    }
    if (!span) {
        span = document.createElement('span');
        span.setAttribute(HIDDEN_ATTR, '');
        span.setAttribute('aria-hidden', 'true');
        span.style.cssText =
            'position:absolute; width:1px; height:1px; overflow:hidden; clip-path:inset(50%); ' +
            'white-space:nowrap; user-select:none;';
        el.insertAdjacentElement('afterbegin', span);
    }
    if (span.textContent !== value) span.textContent = value;
}

/**
 * Bring the members table in line with whether TrialMaxxing has it. Safe to call on every mutation: it
 * writes only what differs, so it does not feed the observers (its or ours) that watch the table.
 *
 * With the class on: our sort arrows, which no click reaches, are emptied (their glyphs would otherwise
 * also show in its sort menu), and each of our cells starts with its sort value for it to read. With the
 * class gone, both are undone.
 *
 * @param {Element} el - The members table, or anything in or around it: the state is read off the table
 *   itself, so two callers can never disagree and undo each other's writes forever
 * @param {string} cssPrefix - Class of the columns we added
 */
export function syncTrialMaxxingTable(el, cssPrefix) {
    const tableEl = el.closest('table') || el.querySelector('table');
    if (!tableEl) return;
    const theirs = tableEl.classList.contains(TABLE_CLASS);
    if (theirs) ensureTrialMaxxingStyle(cssPrefix);

    for (const icon of tableEl.querySelectorAll(`thead ${SORT_ICON}`)) {
        if (theirs && icon.firstChild) {
            icon._mwiArrows = icon.innerHTML;
            icon.innerHTML = '';
            icon.style.display = 'none';
        } else if (!theirs && !icon.firstChild && icon._mwiArrows) {
            icon.innerHTML = icon._mwiArrows;
            icon.style.display = 'inline-flex';
        }
    }

    const headers = Array.from(tableEl.querySelector('thead tr')?.children || []);
    const rows = Array.from(tableEl.querySelector('tbody')?.children || []);
    headers.forEach((th, index) => {
        if (!th.classList.contains(cssPrefix)) return;
        // It sorts a column named "activity" by the icon alone; the invisible mark makes ours another name
        if (th.dataset.name === 'Activity') setHidden(th, theirs ? '\u200b' : null);
        for (const row of rows) {
            const cell = row.children[index];
            if (!cell?.classList.contains(cssPrefix) || typeof cell._sortValue !== 'number') continue;
            const value = Number.isFinite(cell._sortValue) ? cell._sortValue : -1;
            // The semicolon keeps a following "M..." from being read as a millions suffix
            setHidden(cell, theirs ? `${value};` : null);
        }
    });
}

/** @returns {HTMLElement|null} Its combat assignment box, while it is on the page */
export function combatAssignmentPanel() {
    return document.getElementById(ASSIGNMENT_ID);
}

/**
 * The sprite fragments of the ability icons in its assignment box, in order. Read off the icons and never the
 * text, so any language works. Other sheets (gear, talismans) are not abilities and are left out.
 * @param {Element} panel - The box
 * @returns {string[]} e.g. `['fireball', 'heal']`, unchecked against the game's abilities
 */
export function assignedAbilityFragments(panel) {
    const fragments = [];
    for (const use of panel.querySelectorAll('svg[role="img"] > use')) {
        const href = use.getAttribute('href') || use.getAttribute('xlink:href') || '';
        const [sheet, fragment] = href.split('#');
        if (sheet.includes('abilities_sprite') && fragment) fragments.push(fragment);
    }
    return fragments;
}

/**
 * @param {Element} el - An element of the game's
 * @returns {Element} The last of its assignment box and our list following `el`, or `el` without them. A block of
 *   ours goes after this: between `el` and the box it would be pushed out again, every time.
 */
export function pastCombatAssignment(el) {
    let last = el;
    let next = last.nextElementSibling;
    while (next && (next.id === ASSIGNMENT_ID || next.classList.contains(TM_ABILITIES_CLASS))) {
        last = next;
        next = last.nextElementSibling;
    }
    return last;
}
