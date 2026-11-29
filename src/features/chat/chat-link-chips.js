/**
 * The game's own link chips, drawn for a chat line kept from the socket.
 *
 * A line no pane rendered (`chat-wire-line.js`) carries its links as
 * `linksMetadata`, not markup. Drawn as text ("[Wheat ×14 @ 10.0M Sell]") they
 * look nothing like the game's lines, so the chips the game draws — a market
 * listing, an item, a party, a guild — are rebuilt here in the game's markup,
 * captured live on the test server 2026-11-28:
 *
 * - market listing: `MarketListingLink_marketListingLink` holding a
 *   `MarketListingLink_sell`/`_buy` label ("Selling:"/"Buying:"), the count, an
 *   icon in `MarketListingLink_iconContainer`, the name, an optional
 *   `MarketListingLink_enhancementLevel` ("+20"), then ", Price: " and the price
 *   in jade (sell) or ocean (buy);
 * - item: `Item_itemContainer > div > div > Item_item Item_clickable Item_inline`
 *   holding `Item_count`, `Item_iconContainer` and `Item_name`;
 * - party: `PartyLink_partyLink` reading "Party: <zone> (T<tier>)";
 * - guild: `GuildLink_guildLink` reading "Guild: <name>".
 *
 * The class names are CSS modules (`MarketListingLink_marketListingLink__39mrT`)
 * and the icon sprite's URL is hashed (`/static/media/items_sprite.<hash>.svg`);
 * both change with game builds, so neither is written here. Each is read off the
 * page at draw time — a rendered element carrying the class, or failing that a
 * stylesheet rule naming it; the sprite from any icon already drawn — and a
 * chip whose classes or sprite cannot be found is not drawn: the caller falls
 * back to the plain-text link. Everything is built with `createElement` and
 * `textContent`; nothing from a message is parsed as markup.
 */

import dataManager from '../../core/data-manager.js';

/** A CSS-module class the page uses, found once per page (a game build is a page load). @type {Map<string, string>} */
const classCache = new Map();

/** The item sprite's URL, once found. @type {string|null} */
let spriteCache = null;

/** Drop what was found on the page. Tests only. */
export function _resetLinkChipCache() {
    classCache.clear();
    spriteCache = null;
}

/**
 * The page's hashed class for a CSS-module name, e.g. `Item_name` →
 * `Item_name__2C42x`: from an element carrying it, else from a stylesheet rule.
 * @param {string} prefix - `Module_name`, without the hash
 * @returns {string|null}
 */
export function gameClass(prefix) {
    const cached = classCache.get(prefix);
    if (cached) return cached;
    const wanted = `${prefix}__`;
    let found = null;
    try {
        const el = document.querySelector(`[class*="${wanted}"]`);
        if (el) found = [...el.classList].find((name) => name.startsWith(wanted)) || null;
    } catch {
        found = null;
    }
    if (!found) found = classFromStyleSheets(wanted);
    if (found) classCache.set(prefix, found);
    return found;
}

/**
 * A class starting with `wanted` that some stylesheet rule names.
 * @param {string} wanted - `Module_name__`
 * @returns {string|null}
 */
function classFromStyleSheets(wanted) {
    const pattern = new RegExp(`\\.(${wanted.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[A-Za-z0-9_-]+)`);
    let sheets;
    try {
        sheets = [...(document.styleSheets || [])];
    } catch {
        return null;
    }
    for (const sheet of sheets) {
        let rules;
        try {
            // A cross-origin sheet refuses to list its rules
            rules = sheet.cssRules;
        } catch {
            continue;
        }
        for (const rule of rules || []) {
            const match = typeof rule.selectorText === 'string' && rule.selectorText.match(pattern);
            if (match) return match[1];
        }
    }
    return null;
}

/**
 * The item sprite's URL, without the `#icon` fragment, off an icon the page has drawn.
 * @returns {string|null}
 */
export function itemSpriteUrl() {
    if (spriteCache) return spriteCache;
    try {
        for (const use of document.querySelectorAll('svg use')) {
            const href = use.getAttribute('href') || use.getAttribute('xlink:href') || '';
            const at = href.indexOf('#');
            const url = at >= 0 ? href.slice(0, at) : href;
            if (/items_sprite[^/]*\.svg$/.test(url)) {
                spriteCache = url;
                return url;
            }
        }
    } catch {
        return null;
    }
    return null;
}

/**
 * A count or price in the game's short form, as its chips print them (live,
 * test server 2026-11-28): under 100,000 written out with no separator, then K
 * below ten million, M below ten billion, then B, each with at most one decimal
 * (cut, not rounded) and no trailing ".0" — 10000, 185.6K, 10M, 2600M, 98B.
 * @param {number} value
 * @returns {string}
 */
export function gameShortNumber(value) {
    const raw = Number(value) || 0;
    const num = Math.abs(raw);
    const sign = raw < 0 ? '-' : '';
    const units = [
        [1e10, 1e9, 'B'],
        [1e7, 1e6, 'M'],
        [1e5, 1e3, 'K'],
    ];
    for (const [from, divisor, suffix] of units) {
        if (num >= from) return `${sign}${String(Math.floor((num / divisor) * 10) / 10)}${suffix}`;
    }
    return `${sign}${Math.floor(num)}`;
}

/**
 * Element of `tag` with the given classes and text.
 * @param {string} tag
 * @param {Array<string>} classes
 * @param {string} [text]
 * @returns {Element}
 */
function el(tag, classes, text) {
    const node = document.createElement(tag);
    if (classes.length) node.className = classes.join(' ');
    if (text !== undefined) node.textContent = text;
    return node;
}

/**
 * Every class named, resolved, or null when any one cannot be.
 * @param {Array<string>} prefixes
 * @returns {Record<string, string>|null}
 */
function resolveAll(prefixes) {
    const out = {};
    for (const prefix of prefixes) {
        const name = gameClass(prefix);
        if (!name) return null;
        out[prefix] = name;
    }
    return out;
}

/**
 * The item a link names, when it is one the game knows and the icon can be drawn.
 * @param {*} link
 * @returns {{hrid: string, slug: string, name: string, level: number}|null}
 */
function itemOf(link) {
    const hrid = link?.itemHrid;
    if (typeof hrid !== 'string' || !/^\/items\/[a-z0-9_]+$/.test(hrid)) return null;
    let details = null;
    try {
        details = dataManager.getItemDetails?.(hrid) || null;
    } catch {
        details = null;
    }
    // An unknown hrid crashes the game's renderer when navigated to; such a link stays text
    if (!details) return null;
    const level = Number(link.itemEnhancementLevel);
    return {
        hrid,
        slug: hrid.slice('/items/'.length),
        name: typeof details.name === 'string' && details.name ? details.name : hrid.slice(7).replace(/_/g, ' '),
        level: Number.isFinite(level) && level > 0 ? Math.floor(level) : 0,
    };
}

/**
 * The game's item icon.
 * @param {string} iconClass - `Icon_icon`'s hashed class
 * @param {string} sprite - The sprite URL
 * @param {string} slug - The item's icon id
 * @param {string} label - `aria-label`
 * @returns {Element}
 */
function icon(iconClass, sprite, slug, label) {
    const svgNS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', label);
    svg.setAttribute('class', iconClass);
    svg.setAttribute('width', '100%');
    svg.setAttribute('height', '100%');
    const use = document.createElementNS(svgNS, 'use');
    use.setAttribute('href', `${sprite}#${slug}`);
    use.setAttributeNS('http://www.w3.org/1999/xlink', 'xlink:href', `${sprite}#${slug}`);
    use.setAttribute('width', '100%');
    use.setAttribute('height', '100%');
    svg.appendChild(use);
    return svg;
}

/**
 * Make a chip open its item in the marketplace, through the restored-link click
 * handler every restored line already has (`handleRestoredClick`).
 * @param {Element} node
 * @param {{hrid: string, level: number}} item
 */
function clickable(node, item) {
    node.classList.add('mwi-interactive');
    node.dataset.mwiRestoredItem = item.hrid;
    node.dataset.mwiRestoredEnh = String(item.level);
}

/** @param {*} link @returns {Element|null} */
function marketChip(link) {
    const item = itemOf(link);
    const sprite = itemSpriteUrl();
    if (!item || !sprite) return null;
    const side = link.isSell ? 'MarketListingLink_sell' : 'MarketListingLink_buy';
    const prefixes = ['MarketListingLink_marketListingLink', side, 'MarketListingLink_iconContainer', 'Icon_icon'];
    if (item.level > 0) prefixes.push('MarketListingLink_enhancementLevel');
    const cls = resolveAll(prefixes);
    if (!cls) return null;

    const chip = el('div', [cls.MarketListingLink_marketListingLink]);
    chip.appendChild(el('span', [cls[side]], link.isSell ? 'Selling:' : 'Buying:'));
    chip.appendChild(document.createTextNode(gameShortNumber(link.itemCount ?? 1)));
    const iconBox = el('div', [cls.MarketListingLink_iconContainer]);
    iconBox.appendChild(icon(cls.Icon_icon, sprite, item.slug, 'item icon'));
    chip.appendChild(iconBox);
    chip.appendChild(document.createTextNode(item.name));
    if (item.level > 0) chip.appendChild(el('span', [cls.MarketListingLink_enhancementLevel], `+${item.level}`));
    chip.appendChild(document.createTextNode(', Price: '));
    const price = el('span', [], gameShortNumber(link.price));
    price.style.color = link.isSell ? 'var(--color-jade-300)' : 'var(--color-ocean-300)';
    chip.appendChild(price);
    clickable(chip, item);
    return chip;
}

/** @param {*} link @returns {Element|null} */
function itemChip(link) {
    const item = itemOf(link);
    const sprite = itemSpriteUrl();
    if (!item || !sprite) return null;
    const count = Number(link.itemCount);
    const showCount = Number.isFinite(count) && count > 1;
    const prefixes = [
        'Item_itemContainer',
        'Item_item',
        'Item_clickable',
        'Item_inline',
        'Item_iconContainer',
        'Item_name',
        'Icon_icon',
    ];
    if (showCount) prefixes.push('Item_count');
    if (item.level > 0) prefixes.push('Item_enhancementLevel');
    const cls = resolveAll(prefixes);
    if (!cls) return null;

    const container = el('div', [cls.Item_itemContainer]);
    const outer = el('div', []);
    const inner = el('div', []);
    const body = el('div', [cls.Item_item, cls.Item_clickable, cls.Item_inline]);
    if (showCount) body.appendChild(el('div', [cls.Item_count], gameShortNumber(count)));
    const iconBox = el('div', [cls.Item_iconContainer]);
    iconBox.appendChild(icon(cls.Icon_icon, sprite, item.slug, item.name));
    body.appendChild(iconBox);
    if (item.level > 0) body.appendChild(el('div', [cls.Item_enhancementLevel], `+${item.level}`));
    body.appendChild(el('div', [cls.Item_name], item.name));
    inner.appendChild(body);
    outer.appendChild(inner);
    container.appendChild(outer);
    clickable(container, item);
    return container;
}

/** @param {*} link @returns {Element|null} */
function partyChip(link) {
    if (typeof link.partyActionHrid !== 'string') return null;
    const cls = resolveAll(['PartyLink_partyLink']);
    if (!cls) return null;
    let zone = null;
    try {
        zone = dataManager.getActionDetails?.(link.partyActionHrid)?.name || null;
    } catch {
        zone = null;
    }
    const name = zone || link.partyActionHrid.split('/').pop().replace(/_/g, ' ');
    return el('div', [cls.PartyLink_partyLink], `Party: ${name} (T${link.partyDifficultyTier ?? 0})`);
}

/** @param {*} link @returns {Element|null} */
function guildChip(link) {
    // The field the guild's name travels in was not captured live; both spellings the game uses elsewhere
    const name = typeof link.guildName === 'string' ? link.guildName : link.name;
    if (typeof name !== 'string' || !name) return null;
    const cls = resolveAll(['GuildLink_guildLink']);
    if (!cls) return null;
    return el('div', [cls.GuildLink_guildLink], `Guild: ${name}`);
}

const CHIPS = {
    '/chat_link_types/market_listing': marketChip,
    '/chat_link_types/item': itemChip,
    '/chat_link_types/party': partyChip,
    '/chat_link_types/guild': guildChip,
};

/**
 * One `linksMetadata` link as the game's own chip, or null when it is a type
 * not drawn here or the page does not show what the chip needs (its classes,
 * the icon sprite, the item); the caller then draws it as text.
 * @param {*} link
 * @returns {Element|null}
 */
export function buildLinkChip(link) {
    const build = link && typeof link === 'object' ? CHIPS[link.linkType] : null;
    if (!build) return null;
    try {
        return build(link);
    } catch {
        return null;
    }
}
