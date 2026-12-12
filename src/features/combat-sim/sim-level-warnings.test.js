/** @vitest-environment happy-dom */
import { describe, test, expect, vi } from 'vitest';

const game = vi.hoisted(() => ({ data: { itemDetailMap: {}, abilityDetailMap: {} } }));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        characterData: null,
        getCurrentCharacterId: () => 'me',
        getInitClientData: () => game.data,
        getItemDetails: () => null,
        getHouseRooms: () => null,
        getPartyMembers: () => ({ members: [], source: 'none', updatedAt: null }),
    },
}));

const { simLevelWarnings } = await import('./sim-level-warnings.js');
const { SimEditor } = await import('./sim-editor.js');

const gameData = {
    itemDetailMap: {
        '/items/holy_sword': {
            name: 'Holy Sword',
            equipmentDetail: { levelRequirements: [{ skillHrid: '/skills/attack', level: 80 }] },
        },
        '/items/plain_cape': { name: 'Plain Cape', equipmentDetail: { levelRequirements: [] } },
    },
    abilityDetailMap: { '/abilities/fireball': { name: 'Fireball' }, '/abilities/quick_aid': { name: 'Quick Aid' } },
    abilitySlotsLevelRequirementList: [0, 1, 20, 50, 90, 120],
};

const build = (over = {}) => ({
    attackLevel: 60,
    intelligenceLevel: 60,
    equipment: {
        '/equipment_types/main_hand': { hrid: '/items/holy_sword', enhancementLevel: 0 },
        '/equipment_types/back': { hrid: '/items/plain_cape', enhancementLevel: 0 },
    },
    abilities: [null, { hrid: '/abilities/quick_aid', level: 1 }],
    ...over,
});

describe('simLevelWarnings', () => {
    test('names gear above the level and says it still runs', () => {
        expect(simLevelWarnings(build(), gameData).gear).toBe(
            "Above this character's level, still simulated: Holy Sword (Attack 80, has 60)."
        );
    });

    test('says nothing when the level is enough', () => {
        expect(simLevelWarnings(build({ attackLevel: 80 }), gameData)).toEqual({ gear: '', abilities: '' });
    });

    test('names an ability in a slot Intelligence has not opened (slot 4 needs 120)', () => {
        const dto = build({
            abilities: [
                null,
                { hrid: '/abilities/quick_aid', level: 1 },
                null,
                null,
                { hrid: '/abilities/fireball', level: 5 },
            ],
        });
        expect(simLevelWarnings(dto, gameData).abilities).toBe(
            'In a slot Intelligence has not opened, still simulated: Fireball in slot 4 (Intelligence 120, has 60).'
        );
    });

    test('an imported build with no Intelligence level has nothing locked', () => {
        const dto = build({
            intelligenceUnknown: true,
            abilities: [null, null, null, null, { hrid: '/abilities/fireball', level: 5 }],
        });
        expect(simLevelWarnings(dto, gameData).abilities).toBe('');
    });
});

describe('the editor shows the lines and updates them when a skill level is typed', () => {
    test('typing a higher Attack level clears the gear line', () => {
        const editor = new SimEditor({ editorEl: document.createElement('div') });
        editor._editorEl.innerHTML = `<div data-level-warnings>${editor._levelWarningsHtml(build(), gameData)}</div>`;
        expect(editor._editorEl.querySelectorAll('[data-level-warning]')).toHaveLength(1);
        const dto = build({ attackLevel: 100 });
        editor._editorEl.querySelector('[data-level-warnings]').innerHTML = editor._levelWarningsHtml(dto, gameData);
        expect(editor._editorEl.querySelectorAll('[data-level-warning]')).toHaveLength(0);
    });

    test('typing Intelligence into a build that never carried it shows the locked slot at once', () => {
        game.data = gameData;
        const editor = new SimEditor({ editorEl: document.createElement('div') });
        const dto = build({
            attackLevel: 100,
            intelligenceLevel: 1,
            intelligenceUnknown: true,
            abilities: [null, null, null, null, { hrid: '/abilities/fireball', level: 5 }],
        });
        const el = editor._editorEl;
        el.innerHTML =
            `<div data-level-warnings>${editor._levelWarningsHtml(dto, gameData)}</div>` +
            '<input data-skill="intelligenceLevel" value="1">';
        expect(el.querySelectorAll('[data-level-warning]')).toHaveLength(0);

        editor._wireEditorEvents(el, dto);
        const input = el.querySelector('[data-skill]');
        input.value = '60';
        input.dispatchEvent(new Event('change'));

        expect(el.querySelector('[data-level-warnings]').textContent).toContain('Fireball in slot 4');
    });
});
