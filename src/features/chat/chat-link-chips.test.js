/** @vitest-environment happy-dom */

/**
 * The game's link chips, drawn for chat lines kept from the socket. The markup
 * these tests expect is the game's own, captured live on the test server
 * 2026-11-28; its hashed class names and sprite URL come from the page.
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const nav = vi.hoisted(() => ({ navigateToMarketplace: vi.fn() }));
vi.mock('../../core/storage.js', () => ({ default: {} }));
vi.mock('../../utils/marketplace-tabs.js', () => ({ navigateToMarketplace: nav.navigateToMarketplace }));
vi.mock('../../utils/profile-command.js', () => ({
    openPlayerProfile: vi.fn(),
    VALID_PLAYER_NAME_RE: /^[A-Za-z0-9_]+$/,
}));
const ITEMS = {
    '/items/pearl': { name: 'Pearl' },
    '/items/philosophers_necklace': { name: "Philosopher's Necklace" },
    '/items/coin': { name: 'Coin' },
    '/items/wheat': { name: 'Wheat' },
};
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getItemDetails: (hrid) => ITEMS[hrid] || null,
        getActionDetails: (hrid) => (hrid === '/actions/combat/pirate_cove' ? { name: 'Pirate Cove' } : null),
    },
}));

import { handleRestoredClick } from './chat-history-persistence.js';
import { _resetLinkChipCache, buildLinkChip, gameShortNumber } from './chat-link-chips.js';
import { buildWireLineElement, wireEntryFrom, wireLineFrom } from './chat-wire-line.js';

const SPRITE = '/static/media/items_sprite.f58c9476.svg';

/** A page showing one of each chip the game draws, as the classes and sprite come from. */
function gamePage() {
    document.body.innerHTML =
        '<div id="game">' +
        '<div class="ChatMessage_linkContainer__18Kv3"><div class="MarketListingLink_marketListingLink__39mrT">' +
        '<span class="MarketListingLink_sell__SFcR8">Selling:</span>' +
        '<span class="MarketListingLink_buy__2Lo2i">Buying:</span>' +
        '<div class="MarketListingLink_iconContainer__JSPly"></div>' +
        '<span class="MarketListingLink_enhancementLevel__338sg">+1</span></div></div>' +
        '<div class="Item_itemContainer__x7kH1"><div><div><div class="Item_item__2De2O Item_clickable__3viV6 Item_inline__3eeJo">' +
        '<div class="Item_count__1HVvv">1</div><div class="Item_iconContainer__5z7j4">' +
        `<svg role="img" class="Icon_icon__2LtL_"><use href="${SPRITE}#coin" xlink:href="${SPRITE}#coin"></use></svg></div>` +
        '<div class="Item_enhancementLevel__9Qq1z">+1</div><div class="Item_name__2C42x">Coin</div></div></div></div></div>' +
        '<div class="PartyLink_partyLink__3yDta">Party</div><div class="GuildLink_guildLink__2K8DE">Guild</div>' +
        '</div>';
}

const sellPearl = {
    linkType: '/chat_link_types/market_listing',
    itemHrid: '/items/pearl',
    itemCount: 10,
    isSell: true,
    price: 2600000000,
};
const buyNecklace = {
    linkType: '/chat_link_types/market_listing',
    itemHrid: '/items/philosophers_necklace',
    itemEnhancementLevel: 20,
    itemCount: 1,
    isSell: false,
    price: 66000000000,
};
const coins = { linkType: '/chat_link_types/item', itemHrid: '/items/coin', itemCount: 4116000000 };
const party = {
    linkType: '/chat_link_types/party',
    partyActionHrid: '/actions/combat/pirate_cove',
    partyDifficultyTier: 2,
};

/** A trade line with these links, as a data line. */
const lineWith = (m, links) =>
    wireLineFrom(
        wireEntryFrom({
            id: 1,
            chan: '/chat_channel_types/trade',
            t: '2026-11-28T13:37:39.253Z',
            cId: 2,
            sName: 'Seller',
            m,
            linksMetadata: JSON.stringify(links),
        })
    );

describe('link chips', () => {
    beforeEach(() => {
        _resetLinkChipCache();
        nav.navigateToMarketplace.mockClear();
    });
    afterEach(() => {
        document.body.innerHTML = '';
        _resetLinkChipCache();
    });

    test('prices and counts use the game short form', () => {
        // As the game's own chips print them (live, test server 2026-11-28)
        expect(gameShortNumber(10)).toBe('10');
        expect(gameShortNumber(10000)).toBe('10000');
        expect(gameShortNumber(99999)).toBe('99999');
        expect(gameShortNumber(185600)).toBe('185.6K');
        expect(gameShortNumber(10000000)).toBe('10M');
        expect(gameShortNumber(2600000000)).toBe('2600M');
        expect(gameShortNumber(4116000000)).toBe('4116M');
        expect(gameShortNumber(98000000000)).toBe('98B');
        expect(gameShortNumber(66000000000)).toBe('66B');
    });

    test("a restored line's link containers are direct children of the message, inline-block, before its text", () => {
        gamePage();
        const line = buildWireLineElement(lineWith('{{0}}{{1}} cheap', [buyNecklace, coins]));
        const kids = [...line.children];
        const boxes = kids.filter((kid) => kid.classList.contains('ChatMessage_linkContainer__18Kv3'));
        expect(boxes).toHaveLength(2);
        for (const box of boxes) expect(box.style.display).toBe('inline-block');
        expect(kids.indexOf(boxes[1])).toBeLessThan(kids.length - 1);
        const text = kids[kids.length - 1];
        expect(text.tagName).toBe('SPAN');
        expect(text.textContent).toBe(' cheap');
        expect(kids.indexOf(boxes[0])).toBeGreaterThan(kids.findIndex((kid) => kid.querySelector('[data-name]')));
        // No space before the comma after the enhancement level: "…Necklace+20, Price: 66B"
        expect(boxes[0].textContent).toContain('+20, Price: 66B');
        expect(boxes[0].textContent).not.toMatch(/\s,/);
    });

    test('a sell listing is the game chip, with no enhancement for level 0', () => {
        gamePage();
        const chip = buildLinkChip(sellPearl);
        expect([...chip.classList]).toEqual(['MarketListingLink_marketListingLink__39mrT', 'mwi-interactive']);
        expect(chip.textContent).toBe('Selling:10Pearl, Price: 2600M');
        expect(chip.querySelector('.MarketListingLink_sell__SFcR8').textContent).toBe('Selling:');
        expect(chip.querySelector('.MarketListingLink_iconContainer__JSPly svg').getAttribute('class')).toBe(
            'Icon_icon__2LtL_'
        );
        expect(chip.querySelector('use').getAttribute('href')).toBe(`${SPRITE}#pearl`);
        expect(chip.querySelector('[class*="enhancementLevel"]')).toBeNull();
        expect(chip.lastElementChild.style.color).toBe('var(--color-jade-300)');
        expect(chip.dataset.mwiRestoredItem).toBe('/items/pearl');
    });

    test('a buy listing of an enhanced item shows its level and the buy color', () => {
        gamePage();
        const chip = buildLinkChip(buyNecklace);
        expect(chip.textContent).toBe("Buying:1Philosopher's Necklace+20, Price: 66B");
        expect(chip.querySelector('.MarketListingLink_buy__2Lo2i')).not.toBeNull();
        expect(chip.querySelector('.MarketListingLink_enhancementLevel__338sg').textContent).toBe('+20');
        expect(chip.lastElementChild.style.color).toBe('var(--color-ocean-300)');
        expect(chip.dataset.mwiRestoredEnh).toBe('20');
    });

    test('an item, a party and a guild link are the game chips', () => {
        gamePage();
        const item = buildLinkChip(coins);
        expect([...item.classList]).toEqual(['Item_itemContainer__x7kH1', 'mwi-interactive']);
        expect(item.querySelector('.Item_item__2De2O.Item_clickable__3viV6.Item_inline__3eeJo')).not.toBeNull();
        expect(item.querySelector('.Item_count__1HVvv').textContent).toBe('4116M');
        expect(item.querySelector('.Item_name__2C42x').textContent).toBe('Coin');
        expect(item.querySelector('use').getAttribute('href')).toBe(`${SPRITE}#coin`);

        const partyChip = buildLinkChip(party);
        expect(partyChip.className).toBe('PartyLink_partyLink__3yDta');
        expect(partyChip.textContent).toBe('Party: Pirate Cove (T2)');

        const guild = buildLinkChip({ linkType: '/chat_link_types/guild', guildName: 'Cows' });
        expect(guild.className).toBe('GuildLink_guildLink__2K8DE');
        expect(guild.textContent).toBe('Guild: Cows');
    });

    test('classes found only in a stylesheet are used too', () => {
        document.body.innerHTML = `<svg><use href="${SPRITE}#coin"></use></svg>`;
        const style = document.createElement('style');
        style.textContent = '.PartyLink_partyLink__Zz9 { color: red; }';
        document.head.appendChild(style);
        try {
            expect(buildLinkChip(party)?.className).toBe('PartyLink_partyLink__Zz9');
        } finally {
            style.remove();
        }
    });

    test('with no sprite or no classes on the page, a link is drawn as text', () => {
        // Classes but no icon drawn anywhere: no sprite to point at.
        gamePage();
        document.querySelectorAll('svg').forEach((svg) => svg.remove());
        expect(buildLinkChip(sellPearl)).toBeNull();
        _resetLinkChipCache();
        // A sprite but none of the chip's classes.
        document.body.innerHTML = `<svg><use href="${SPRITE}#coin"></use></svg>`;
        expect(buildLinkChip(sellPearl)).toBeNull();
        expect(buildLinkChip(party)).toBeNull();

        const line = buildWireLineElement(lineWith('{{0}} cheap', [sellPearl]));
        expect(line.textContent).toContain('[Pearl ×10 @');
        expect(line.querySelector('[class*="MarketListingLink"]')).toBeNull();
        // An unknown link type stays text whatever the page shows.
        gamePage();
        expect(buildLinkChip({ linkType: '/chat_link_types/somethingNew' })).toBeNull();
    });

    test('a chip in a restored line opens the marketplace, and typed text stays text', () => {
        gamePage();
        const line = buildWireLineElement(lineWith('<b>wts</b> {{0}} & {{1}}', [buyNecklace, coins]));
        const host = document.createElement('div');
        host.addEventListener('click', handleRestoredClick, true);
        host.appendChild(line);
        document.body.appendChild(host);

        expect(line.querySelector('b')).toBeNull();
        expect(line.textContent).toContain('<b>wts</b>');
        const boxes = line.querySelectorAll('.ChatMessage_linkContainer__18Kv3');
        expect(boxes).toHaveLength(2);

        boxes[0].querySelector('use').dispatchEvent(new MouseEvent('click', { bubbles: true }));
        expect(nav.navigateToMarketplace).toHaveBeenLastCalledWith('/items/philosophers_necklace', 20);
        boxes[1].querySelector('.Item_name__2C42x').dispatchEvent(new MouseEvent('click', { bubbles: true }));
        expect(nav.navigateToMarketplace).toHaveBeenLastCalledWith('/items/coin', 0);
    });
});
