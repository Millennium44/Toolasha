/** Shape checks on this half of the scenes: no browser, no game data */
import { describe, expect, test } from 'vitest';
import { SECOND_HALF as scenes } from './index.js';

describe('replay lab scenes, second half', () => {
    test('ids are unique', () => {
        const ids = scenes.map((scene) => scene.id);
        expect(new Set(ids).size).toBe(ids.length);
    });

    test('every scene names its panels and what only its state shows', () => {
        for (const scene of scenes) {
            expect(scene.panels.length, scene.id).toBeGreaterThan(0);
            expect(scene.id.startsWith(`${scene.folder}/`), scene.id).toBe(true);
            expect(scene.expect.root, scene.id).toBeTruthy();
            expect(scene.expect.min, scene.id).toBeGreaterThan(0);
            expect([...(scene.expect.has ?? []), ...(scene.expect.match ?? [])].length, scene.id).toBeGreaterThan(0);
        }
    });

    test('no state of a panel is accepted on the same proof as another', () => {
        const seen = new Map();
        const same = [];
        for (const scene of scenes) {
            const { has = [], match = [] } = scene.expect;
            const proof = JSON.stringify([scene.id.slice(0, scene.id.lastIndexOf('/')), has, match]);
            if (seen.has(proof)) same.push(`${scene.id} = ${seen.get(proof)}`);
            else seen.set(proof, scene.id);
        }
        expect(same).toEqual([]);
    });
});
