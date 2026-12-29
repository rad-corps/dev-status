// The d key's diff, read in the TUI rather than VS Code: a file's changes
// against HEAD (git) / BASE (svn), and that diff laid out for the screen with
// a gutter of old and new line numbers.
import { mkdtempSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { run } from './exec.mjs';
import { paint } from './table.mjs';
import * as git from './git.mjs';
import * as svn from './svn.mjs';

const TAB = 4;

// The diff's text: the VCS's own diff first (it knows about line endings,
// renames and properties), else -- an untracked or unversioned file, or one
// the VCS has nothing to say about -- the committed copy against the file on
// disk with git diff --no-index, each missing side as an empty file.
export async function fileDiff(loc, rel, abs) {
    const vcs = loc.vcs === 'git' ? git : svn;
    const slashed = rel.replace(/\\/g, '/');
    const native = await vcs.diff(loc, slashed);
    if (native) return native;

    const dir = mkdtempSync(path.join(os.tmpdir(), 'dev-diff-'));
    try {
        const left = path.join(dir, 'base');
        writeFileSync(left, await vcs.base(loc, slashed));
        let right = abs;
        if (!existsSync(right)) {
            right = path.join(dir, 'gone');
            writeFileSync(right, '');
        }
        // Exits 1 when the files differ: the diff is still on stdout.
        const result = await run('git', ['diff', '--no-index', '--no-color', '--no-ext-diff', '--', left, right]);
        return result.stdout;
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

function expandTabs(text) {
    let out = '';
    for (const ch of text) out += ch === '\t' ? ' '.repeat(TAB - (out.length % TAB)) : ch;
    return out;
}

// Wraps `text` to `width` columns; always at least one (maybe empty) piece.
function wrap(text, width) {
    if (width < 1 || text.length <= width) return [text];
    const pieces = [];
    for (let i = 0; i < text.length; i += width) pieces.push(text.slice(i, i + width));
    return pieces;
}

// Lines the hunks say nothing new about: file headers, which the title
// covers. Others before or between hunks (Binary files differ, a mode
// change, svn's property changes) are kept as notes.
const HEADER = /^(diff --git|index |--- |\+\+\+ |Index: |====)/;

// The diff as { items, added, removed, biggest }: items are notes
// ({ note }) and hunks ({ header, context, rows }), each row
// { type: '+' | '-' | ' ' | '\\', old, new, text }.
function parse(text) {
    const items = [];
    let hunk = null;
    let oldNo = 0;
    let newNo = 0;
    let added = 0;
    let removed = 0;
    let biggest = 1;
    for (const line of text.replace(/\r/g, '').split('\n')) {
        const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(line);
        if (m) {
            oldNo = +m[1];
            newNo = +m[2];
            hunk = { header: `@@ -${m[1]} +${m[2]} @@`, context: m[3], rows: [] };
            items.push(hunk);
            continue;
        }
        const sign = line[0];
        if (hunk && sign === '+') {
            hunk.rows.push({ type: '+', new: newNo++, text: line.slice(1) });
            added++;
        } else if (hunk && sign === '-') {
            hunk.rows.push({ type: '-', old: oldNo++, text: line.slice(1) });
            removed++;
        } else if (hunk && sign === ' ') {
            hunk.rows.push({ type: ' ', old: oldNo++, new: newNo++, text: line.slice(1) });
        } else if (hunk && sign === '\\') {
            hunk.rows.push({ type: '\\', text: line });
        } else if (line !== '') {
            // Past the hunks: the next file's headers, or svn's property changes.
            if (/^(diff --git|Index: |Property changes on: )/.test(line)) hunk = null;
            if (!HEADER.test(line)) items.push({ note: line });
        }
        biggest = Math.max(biggest, oldNo, newNo);
    }
    return { items, added, removed, biggest };
}

// Wide enough for side by side: two sides of a readable width.
export const SPLIT_MIN_WIDTH = 160;

// The diff as screen lines fitted to `width`, long lines wrapped:
// { lines, hunks, added, removed }, hunks being the index of each @@ line,
// for n / N. Unified keeps the +/- signs; split puts the committed copy on
// the left and the working file on the right, a change's removed and added
// lines side by side.
export function layout(text, width, { split = false } = {}) {
    const { items, added, removed, biggest } = parse(text);
    const lines = [];
    const hunks = [];
    const numWidth = String(biggest).length;
    const blank = ' '.repeat(numWidth);
    const num = n => (n === undefined ? blank : String(n).padStart(numWidth));
    const bar = paint(' │ ', 'dim');

    // One side: a number column, then the text, wrapped to textWidth.
    const cells = (no, body, colour, textWidth) =>
        wrap(expandTabs(body), textWidth).map((piece, i) => ({
            text: paint(i === 0 ? num(no) : blank, 'dim') + bar + paint(piece.padEnd(textWidth), colour),
        }));

    const unified = hunk => {
        // "old new │ " then the line, sign and all.
        const textWidth = Math.max(10, width - (numWidth * 2 + 4) - 1);
        for (const row of hunk.rows) {
            if (row.type === '\\') {
                lines.push(paint(' '.repeat(numWidth * 2 + 4) + row.text, 'dim'));
                continue;
            }
            const colour = row.type === '+' ? 'green' : row.type === '-' ? 'red' : undefined;
            wrap(expandTabs(row.type + row.text), textWidth).forEach((piece, i) => {
                const gutter = i === 0 ? `${num(row.old)} ${num(row.new)}` : `${blank} ${blank}`;
                lines.push(paint(gutter, 'dim') + bar + paint(piece, colour));
            });
        }
    };

    const sideBySide = hunk => {
        // "old │ text ┃ new │ text"
        const side = Math.floor((width - 3) / 2);
        const textWidth = Math.max(10, side - numWidth - 3);
        const empty = ' '.repeat(numWidth + 3 + textWidth);
        const pair = (left, right) => {
            for (let i = 0; i < Math.max(left.length, right.length); i++) {
                lines.push((left[i]?.text ?? empty) + paint(' ┃ ', 'dim') + (right[i]?.text ?? ''));
            }
        };
        const rows = hunk.rows;
        for (let i = 0; i < rows.length; ) {
            const row = rows[i];
            if (row.type === ' ') {
                pair(cells(row.old, row.text, undefined, textWidth), cells(row.new, row.text, undefined, textWidth));
                i++;
            } else if (row.type === '\\') {
                lines.push(paint(row.text, 'dim'));
                i++;
            } else {
                // A change: its removed lines against its added ones.
                const gone = [];
                const come = [];
                while (i < rows.length && rows[i].type === '-') gone.push(rows[i++]);
                while (i < rows.length && rows[i].type === '+') come.push(rows[i++]);
                for (let k = 0; k < Math.max(gone.length, come.length); k++) {
                    pair(
                        gone[k] ? cells(gone[k].old, gone[k].text, 'red', textWidth) : [],
                        come[k] ? cells(come[k].new, come[k].text, 'green', textWidth) : []
                    );
                }
            }
        }
    };

    for (const item of items) {
        if (item.note !== undefined) {
            lines.push(paint(item.note, 'yellow'));
            continue;
        }
        if (lines.length) lines.push('');
        hunks.push(lines.length);
        lines.push(paint(item.header, 'cyan') + paint(item.context, 'dim'));
        (split ? sideBySide : unified)(item);
    }
    return { lines, hunks, added, removed };
}
