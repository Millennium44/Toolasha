/** @vitest-environment happy-dom */
import { describe, expect, test, vi } from 'vitest';

import { findTrialsRoot } from './guild-trials-scrape.js';

const mount = (html) => {
    document.body.innerHTML = html;
};
const find = (scope) => {
    const spy = vi.spyOn(scope, 'querySelector');
    const found = findTrialsRoot(scope);
    const scans = spy.mock.calls.length;
    spy.mockRestore();
    return { found, scans };
};

describe('findTrialsRoot', () => {
    test('a closed guild page costs one scan', () => {
        mount('<div class="Header_header__x"><div class="Inventory_items__x"></div></div>');
        const { found, scans } = find(document);
        expect(found).toBeNull();
        // Five before: one for each of the four named containers, then the panel
        expect(scans).toBe(1);
    });

    test.each([
        ['GuildPanel_trialsContent__1'],
        ['GuildPanel_trialsTab__1'],
        ['GuildPanel_inProgressTab__1'],
        ['GuildPanel_inProgressContent__1'],
    ])('the named container %s is still the answer', (className) => {
        mount(`<div class="GuildPanel_guildPanel__1"><div id="want" class="${className}"></div></div>`);
        expect(find(document).found.id).toBe('want');
    });

    test('the most specific name wins over an earlier one in the document', () => {
        mount(
            '<div class="GuildPanel_inProgressTab__1"></div><div id="want" class="GuildPanel_trialsContent__1"></div>'
        );
        expect(find(document).found.id).toBe('want');
    });

    test('the panel itself is returned with a tile summary or a reading, and not without either', () => {
        mount('<div id="want" class="GuildPanel_guildPanel__1"><div class="GuildPanel_tileSummary__1"></div></div>');
        expect(find(document).found.id).toBe('want');

        mount('<div id="want" class="GuildPanel_guildPanel__1">12 / 40</div>');
        expect(find(document).found.id).toBe('want');

        mount('<div class="GuildPanel_guildPanel__1">Members</div>');
        expect(find(document).found).toBeNull();
    });

    test('a named container inside an element scope is found', () => {
        mount('<div id="scope"><div id="want" class="GuildPanel_trialsTab__1"></div></div>');
        expect(find(document.getElementById('scope')).found.id).toBe('want');
    });
});
