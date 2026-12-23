#!/usr/bin/env node
/**
 * Wrap the body of a commit message, for scripts/commit-msg.sh.
 *
 *   node scripts/commit-msg-wrap.mjs <message-file>   (prints the wrapped message)
 *
 * Only a paragraph or bullet holding a line over the width is re-flowed. The subject, fenced and indented
 * code, quotes, tables and headings are left as written.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const WRAP_WIDTH = 90;

const BULLET = /^(\s*(?:[-*+]|\d+[.)])\s+)(.*)$/;
const TRAILER = /^(?:BREAKING CHANGE|[A-Z][A-Za-z-]*):\s/;
const VERBATIM = /^(?:[>|#]|\t| {4})/;
/** A word that would read as a bullet, heading, quote or table row if a wrapped line began with it */
const NOT_AT_LINE_START = /^(?:[-*+]$|\d+[.)]$|[#>|])/;

/**
 * Greedy fill of one block. A single word over the width (a URL) keeps its own line.
 * @param {string} first - Prefix of the first line
 * @param {string} rest - Prefix of the following lines
 * @param {string} text - The block's words
 * @param {number} width - Longest line wanted
 * @returns {string[]} Wrapped lines
 */
function fill(first, rest, text, width) {
    const words = [];
    for (const word of text.split(/\s+/).filter(Boolean)) {
        if (words.length && NOT_AT_LINE_START.test(word)) words[words.length - 1] += ` ${word}`;
        else words.push(word);
    }
    const out = [];
    let line = '';
    for (const word of words) {
        const prefix = out.length ? rest : first;
        if (line && prefix.length + line.length + 1 + word.length > width) {
            out.push(prefix + line);
            line = word;
        } else {
            line = line ? `${line} ${word}` : word;
        }
    }
    if (line) out.push((out.length ? rest : first) + line);
    return out;
}

/**
 * @param {string} message - Whole commit message
 * @param {number} [width] - Longest body line wanted
 * @returns {string} The message with over-long body paragraphs and bullets re-flowed
 */
export function wrapMessage(message, width = WRAP_WIDTH) {
    const [subject, ...body] = message.replace(/\r\n/g, '\n').split('\n');
    const out = [subject];
    let block = null;
    let fenced = false;

    const flush = () => {
        if (!block) return;
        if (block.lines.every((line) => line.length <= width)) out.push(...block.lines);
        else out.push(...fill(block.first, block.rest, block.text.join(' '), width));
        block = null;
    };

    for (const line of body) {
        const fence = /^\s*```/.test(line);
        if (fence || fenced) {
            flush();
            out.push(line);
            if (fence) fenced = !fenced;
            continue;
        }
        const bullet = BULLET.exec(line);
        const indent = line.length - line.trimStart().length;
        if (!line.trim()) {
            flush();
            out.push(line);
        } else if (bullet && indent < 4) {
            flush();
            const [, first, text] = bullet;
            block = { first, rest: ' '.repeat(first.length), text: [text], lines: [line] };
        } else if (block?.rest && indent > 0 && indent <= block.rest.length + 1) {
            block.text.push(line.trim());
            block.lines.push(line);
        } else if (indent > 0 || VERBATIM.test(line)) {
            flush();
            out.push(line);
        } else if (block && block.rest === '' && !TRAILER.test(line)) {
            block.text.push(line);
            block.lines.push(line);
        } else {
            flush();
            block = { first: '', rest: '', text: [line], lines: [line] };
        }
    }
    flush();
    return out.join('\n');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    try {
        process.stdout.write(wrapMessage(readFileSync(process.argv[2], 'utf8')));
    } catch (error) {
        console.error(`[commit-msg] ${error.message}`);
        process.exit(1);
    }
}
