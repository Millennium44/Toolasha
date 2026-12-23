/**
 * Rollup plugin: look the language's built-ins up once per bundle instead of on every use.
 *
 * A userscript manager runs a script behind a scope object, so a bare `Math` or `Object` is a slow lookup each time it
 * is named (measured 2026-12-22 in Chrome with Tampermonkey: 300,000 `Math.imul` calls took 140 ms, under 1 ms with
 * `Math` a local). The finished bundle is wrapped in a function that takes them as parameters:
 *
 *     var ToolashaCore = (function (Math, …, undefined) { return (<the bundle>); })(typeof Math === 'undefined' ? …);
 *
 * The arguments are the same bare names, read in the same scope, so each parameter holds exactly what the code would have
 * found. (`globalThis.Math` is not the same thing: in a sandbox it can be the page's copy.)
 */

/**
 * What is captured. Only values nothing replaces while the page runs: timers, animation frames, `MutationObserver`,
 * `WebSocket`, `MessageEvent`, `fetch` and `XMLHttpRequest` are wrapped by Toolasha or by other scripts and must
 * stay live lookups. A test holds that list.
 */
export const CAPTURED_GLOBALS = [
    ...['Math', 'Object', 'Array', 'Number', 'String', 'Boolean', 'Map', 'Set', 'WeakMap', 'WeakSet', 'JSON', 'Date'],
    ...['Promise', 'Symbol', 'RegExp', 'Error', 'TypeError', 'Intl', 'BigInt', 'Reflect'],
    ...['parseInt', 'parseFloat', 'isNaN', 'isFinite', 'Infinity', 'NaN'],
    ...['Float64Array', 'Float32Array', 'Int32Array', 'Uint32Array', 'Int16Array', 'Uint16Array', 'Uint8Array'],
    ...['window', 'document', 'performance', 'console', 'Node', 'Element', 'HTMLElement'],
];

/**
 * Wrap one finished bundle.
 * @param {string} code - An `iife` bundle: one expression, or one `var Name = <expression>`, after its comments
 * @param {(code: string) => Object} parse - Parser returning an ESTree program with `start`/`end` offsets
 * @returns {string} The same bundle with the built-ins as parameters
 */
export function captureGlobals(code, parse) {
    const statements = parse(code).body.filter((node) => node.type !== 'EmptyStatement');
    const [statement] = statements;
    const expression =
        statement?.type === 'VariableDeclaration' && statement.declarations.length === 1
            ? statement.declarations[0].init
            : statement?.type === 'ExpressionStatement' && !statement.directive
              ? statement.expression
              : null;
    if (statements.length !== 1 || !expression) {
        throw new Error('captureGlobals: expected a bundle of one expression, so the built-ins would not be captured');
    }
    const values = CAPTURED_GLOBALS.map((name) => `typeof ${name}==='undefined'?void 0:${name}`);
    // `undefined` is a global lookup too; as a parameter nothing is passed for, it is itself
    const open = `(function(${CAPTURED_GLOBALS.join(',')},undefined){return (`;
    return (
        code.slice(0, expression.start) +
        open +
        code.slice(expression.start, expression.end) +
        `);})(${values.join(',')})` +
        code.slice(expression.end)
    );
}

/**
 * The plugin. List it after terser, which would otherwise fold the arguments back into the code.
 * @returns {import('rollup').Plugin}
 */
export default function captureGlobalsPlugin() {
    return {
        name: 'capture-globals',
        renderChunk(code) {
            return { code: captureGlobals(code, (source) => this.parse(source)), map: null };
        },
    };
}
