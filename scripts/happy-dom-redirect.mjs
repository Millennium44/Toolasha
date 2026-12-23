/** Preloaded in every test worker by vitest.config.js: `happy-dom` resolves to the packed copy named in the env. */
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';

const file = process.env.TOOLASHA_HAPPY_DOM_BUNDLE;
if (file) {
    const url = pathToFileURL(file).href;
    registerHooks({
        resolve(specifier, context, nextResolve) {
            return specifier === 'happy-dom'
                ? { url, format: 'module', shortCircuit: true }
                : nextResolve(specifier, context);
        },
    });
}
