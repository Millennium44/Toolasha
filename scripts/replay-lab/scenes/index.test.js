/** The one list holds every scene file there is, and no id twice */
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { SCENES } from './index.js';

describe('the scene index', () => {
    test('lists every scene file of the folder', async () => {
        const dir = fileURLToPath(new URL('.', import.meta.url));
        const listed = new Set(SCENES);
        for (const name of readdirSync(dir).filter((file) => file.endsWith('.js') && !file.endsWith('.test.js'))) {
            const { default: scenes = [] } = await import(/* @vite-ignore */ `./${name}`);
            for (const scene of scenes) expect(listed.has(scene), `${name}: ${scene.id}`).toBe(true);
        }
    });

    test('gives every scene an id of its own', () => {
        const ids = SCENES.map((scene) => scene.id);
        expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([]);
    });
});
