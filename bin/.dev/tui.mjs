// Interactive `dev status`: the status table as a navigable list, with
// hotkeys to pull, clean, refresh and open a location.
//
// No dependencies: raw-mode stdin for keys, the alternate screen buffer and a
// full redraw on every change. Rows fill in as their probes finish, so the
// screen is usable before the slowest fetch returns.
import readline from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, statSync, lstatSync, readdirSync, watch, mkdtempSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runPool } from './pool.mjs';
import { paint } from './table.mjs';
import { saveCache } from './cache.mjs';
import { isLink, linkTarget, linkOnPath, removeSafely } from './links.mjs';
import { probeLocation, settle, toRow, isInteresting, groupByVcs, COLUMNS, visibleColumns, project } from './status.mjs';
import { CONFIG_PATH, readRawConfig, saveConfig, buildConfig, normalise, emptyRawConfig, tidyRoot } from './config.mjs';
import { vcsFor, describe, isBlocked, cleanTitle, keptSummary } from './clean.mjs';
import { NONE, readGitTargets, remoteBranches, setGitTarget, setSvnTarget } from './targets.mjs';
import { displayUrl } from './ssh.mjs';
import { fileDiff, layout, SPLIT_MIN_WIDTH } from './diff.mjs';
import * as git from './git.mjs';
import * as svn from './svn.mjs';

const ESC = '\x1b[';
const ALT_ON = `${ESC}?1049h`;
const ALT_OFF = `${ESC}?1049l`;
const CURSOR_HIDE = `${ESC}?25l`;
const CURSOR_SHOW = `${ESC}?25h`;
const INVERSE = `${ESC}7m`;
const RESET = `${ESC}0m`;
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;

const DETAIL_LINES = 7;

const KEYS = [
    ['↑↓ / j k', 'move'],
    ['PgUp PgDn Home End', 'jump'],
    ['space', 'on a row: mark / unmark it. On a file: pick / unpick it (a heading: all its files); i, delete, c, y, m and T then act on the picked files'],
    ['a', 'mark all / none'],
    ['p', 'pull: git pull --ff-only, svn update'],
    ['c', 'clean: revert tracked changes (preview; u / i add untracked / ignored; y confirms). On picked files, or the file under the cursor: revert just those under DIRTY, delete just those under UNTRACKED'],
    ['r', 'refresh, fetching now'],
    ['R', 'refresh every row'],
    ['→ / l', 'expand one level: the row shows its counts as headings; on a heading, its files or commits'],
    ['← / h', 'collapse one level: the section the cursor is in, else the row'],
    ['e', 'expand / collapse every row needing attention'],
    ['y', 'copy (yank) the full path of the picked files or the file under the cursor, else of the row; again: the other style (posix / Windows)'],
    ['w', 'on an svn row: TortoiseSVN status window'],
    ['o', 'open the folder in Explorer; on a file, open the file in its default app'],
    ['enter', 'open Claude Code in the working copy, in a new terminal tab (options.claudeCommand sets its flags)'],
    ['d', 'on a file: its diff against HEAD (git) / BASE (svn), here; side by side when wide (v switches), n / N next / previous change, ] / [ next / previous file'],
    ['D', 'on a file, or in the diff: the same diff in VS Code'],
    ['x', 'conflicts: resolve whole files as mine, theirs or as they stand; . marks every file of one type. Files picked under CONFLICTS come in marked'],
    ['m / T', 'on files under CONFLICTS (picked, or the one under the cursor): resolve as mine / theirs, after a y'],
    ['t', 'merge target: what the branch lands on, for UNMERGED (none = an integration line)'],
    ['s', 'roots:the directories scanned for working copies; add or remove'],
    ['v', 'columns: show, hide and reorder them (saved)'],
    ['delete', 'on untracked files or folders: delete them (asks first; a link loses only the link)'],
    ['i', 'ignore: git: an untracked item into the root .gitignore; svn: an untracked item into global-ignores (local; s: svn:ignore, shared), a modified file excluded from this working copy'],
    ['f', 'toggle: only rows needing attention'],
    ['esc', 'clear marks and picks / close a dialog'],
    ['?', 'this help'],
    ['q', 'quit'],
];
// A footer line: groups of [key, action] pairs. Keys are bright and actions
// dim, so each pair reads as one; a plain string is a prompt or a note.
function hints(...groups) {
    const pair = ([key, what]) => `${paint(paint(key, 'bold'), 'yellow')} ${paint(what, 'dim')}`;
    return groups
        .map(group => group.map(item => (typeof item === 'string' ? item : pair(item))).join('  '))
        .join('    ');
}
// q always leads, at the far left; ? help is pinned far right (footerLine).
const FOOTER = hints([
    ['q', 'quit'], ['→ ←', 'expand'], ['space', 'mark/pick'], ['p', 'pull'], ['c', 'clean'], ['r', 'refresh'], ['enter', 'claude'], ['y', 'copy path'],
    ['o', 'open'], ['d', 'diff'], ['i', 'ignore'], ['x', 'conflicts'], ['m T', 'mine/theirs'], ['t', 'target'], ['s', 'roots'], ['v', 'columns'], ['f', 'dirty-only'],
]);
// Pinned to the far right of the footer, whatever the width: the rest is cut
// short before it is.
const FOOTER_HELP = hints([['?', 'help']]);
function footerLine(width) {
    const help = strip(FOOTER_HELP).length;
    if (width <= help) return fit(FOOTER_HELP, width);
    const left = fit(FOOTER, Math.max(0, width - help - 2));
    return left + ' '.repeat(Math.max(1, width - strip(left).length - help)) + FOOTER_HELP;
}
// Items listed per section of an expanded row. 946 missing files is real.
const SECTION_LIMIT = 2000;

const strip = text => text.replace(ANSI, '');

// How long a row stays lit after a background refresh changed it.
const CHANGED_MS = 8000;

const clock = ms => new Date(ms).toTimeString().slice(0, 8);

// What a background refresh changed, as the status line says it: "AHEAD 1 → 0,
// UNMERGED 1 → 0". null when nothing visible did.
function describeChange(before, after) {
    if (after.missing || after.error || before.missing || before.error) {
        if (Boolean(after.missing) === Boolean(before.missing) && after.error === before.error) return null;
        return after.missing ? 'unmounted' : after.error ? after.error : 'available again';
    }
    const parts = [];
    if (before.branch !== after.branch) parts.push(`branch ${before.branch} → ${after.branch}`);
    const counts = {
        DIRTY: r => r.dirty?.tracked,
        UNTRACKED: r => r.dirty?.untracked,
        AHEAD: r => r.ahead,
        BEHIND: r => r.behind,
        UNMERGED: r => r.unmerged,
    };
    for (const [name, get] of Object.entries(counts)) {
        const was = get(before) ?? null;
        const now = get(after) ?? null;
        if (was !== now) parts.push(`${name} ${was ?? '-'} → ${now ?? '-'}`);
    }
    // Notes that the counts don't already cover: conflicts, a failed fetch.
    const notes = r => (r.notes || []).filter(note => !/^r\d+ of r\d+$/.test(note)).join(', ');
    if (parts.length === 0 && notes(before) !== notes(after)) parts.push(notes(after) || 'notes cleared');
    return parts.length ? parts.join(', ') : null;
}

// Cut a coloured string to `width` visible columns without splitting an escape.
function fit(text, width) {
    let out = '';
    let visible = 0;
    let last = 0;
    ANSI.lastIndex = 0;
    for (let m; (m = ANSI.exec(text)); ) {
        const plain = text.slice(last, m.index);
        if (visible + plain.length >= width) {
            return out + plain.slice(0, width - visible) + RESET;
        }
        out += plain + m[0];
        visible += plain.length;
        last = m.index + m[0].length;
    }
    return out + text.slice(last).slice(0, width - visible) + RESET;
}

const TARGET_SOURCE = {
    branch: 'set for this branch',
    repo: 'repo default',
    'origin/HEAD': 'guessed from origin/HEAD',
    config: 'dev config',
};

// A row's merge target, for the detail pane and the target panel.
function describeTarget(result) {
    const source = TARGET_SOURCE[result.targetSource] || result.targetSource;
    const from = source ? paint(` (${source})`, 'dim') : '';
    if (result.targetNone) return 'none: an integration line' + from;
    if (!result.target) return paint('none set; t to choose one', 'dim');
    if (result.target === result.branch) return result.target + from + paint('  itself: an integration line', 'dim');
    return result.target + from;
}

// How a row reaches its remote, for the detail pane: the transport, the
// host as ssh resolves it, and every key ssh would offer in order, with the
// command that chose them. Enough to see why a fetch was refused.
function describeAccess(access) {
    if (!access) return '-';
    if (access.transport !== 'ssh') {
        return access.transport + paint(access.transport === 'https' ? '  no ssh key: credentials come from the credential store' : '', 'dim');
    }
    const port = access.port && access.port !== '22' ? `:${access.port}` : '';
    const where = `ssh ${access.user ? `${access.user}@` : ''}${access.hostname || access.host}${port}`;
    const via = access.command && access.command !== 'ssh' ? paint(`  via ${access.command}`, 'dim') : '';
    if (access.error) return `${where}  ${paint(access.error, 'red')}${via}`;
    if (access.program === 'plink') return `${where}  ${paint('plink: keys from Pageant or the saved session', 'dim')}${via}`;
    const keys = access.keys.map(file => file.replace(os.homedir(), '~'));
    const offered = keys.length
        ? `key ${keys[0]}` + (keys.length > 1 ? paint(`, then ${keys.slice(1).join(', ')}`, 'dim') : '')
        : paint('no key file found', 'red');
    const agent = access.agent ? paint('  (agent keys first)', 'dim') : '';
    return `${where}  ${offered}${agent}${via}`;
}

function cellText(cell) {
    return cell === null || cell === undefined ? '' : String(cell.text ?? cell);
}

function placeholder(loc, note) {
    const dash = { text: '-', colour: 'dim' };
    return [loc.display, loc.vcs, dash, dash, dash, dash, dash, dash, dash, dash, dash, dash, note];
}

export default async function tui({ config, locations, cache, policy, flags, names = [], askForRoot = false }) {
    const out = process.stdout;
    const newRow = loc => ({ loc, result: null, busy: 'checking…', message: null, marked: false });
    const rows = locations.map(newRow);
    const state = { cursor: 0, sub: -1, scroll: 0, dirtyOnly: Boolean(flags.dirty), modal: null, status: '' };
    const { concurrency } = config.options;
    let closed = false;
    let resolveDone;
    const done = new Promise(resolve => (resolveDone = resolve));

    // ---- rendering --------------------------------------------------------

    // The columns shown, in order: options.columns, edited with v.
    const columns = () => visibleColumns(config.options);

    function visibleRows() {
        if (!state.dirtyOnly) return rows;
        return rows.filter(row => !row.result || row.busy || isInteresting(row.result));
    }

    // The mark column also says what the live refresh is doing: ↻ while a row
    // is being re-checked in the background, ● (cyan) for a few seconds after
    // it changed, alongside the changed row's PATH in cyan.
    function cellsFor(row) {
        const recent = row.changedAt && Date.now() - row.changedAt < CHANGED_MS;
        const mark = row.marked
            ? { text: '●', colour: 'yellow' }
            : row.polling
              ? { text: '↻', colour: 'dim' }
              : recent
                ? { text: '●', colour: 'cyan' }
                : ' ';
        if (!row.result) return [mark, ...project(placeholder(row.loc, { text: row.busy || '', colour: 'cyan' }), columns())];
        const cells = toRow(row.loc, row.result);
        if (row.busy) cells[cells.length - 1] = { text: row.busy, colour: 'cyan' };
        if (recent) cells[0] = { text: cellText(cells[0]), colour: 'cyan' };
        return [mark, ...project(cells, columns())];
    }

    function detailLines(row, width) {
        if (!row) return [];
        const { loc, result } = row;
        const label = text => paint(text.padEnd(8), 'dim');
        const lines = [paint(`${loc.name}`, 'bold') + paint(`  ${loc.path}`, 'dim')];
        if (result && !result.missing && !result.error) {
            lines.push(label('repo') + (displayUrl(result.repoUrl) || '-'));
            lines.push(label('access') + describeAccess(result.access));
            lines.push(label('branch') + `${result.branch}  ${paint('->', 'dim')} ${describeTarget(result)}`);
            const d = result.dirty || {};
            const dirty = loc.vcs === 'git'
                ? `${d.staged || 0} staged, ${d.unstaged || 0} unstaged, ${d.untracked || 0} untracked`
                : `${d.modified || 0} modified, ${d.untracked || 0} unversioned, ${d.missing || 0} missing`;
            lines.push(label('dirty') + dirty);
            const notes = [...(result.notes || []), ...(result.mrNote ? [result.mrNote] : [])];
            if (result.fetchError) notes.push(paint(`fetch: ${result.fetchError}`, 'red'));
            if (notes.length) lines.push(label('notes') + notes.join(', '));
        } else if (result) {
            lines.push(paint(result.missing ? 'not present (unmounted?)' : result.error, 'red'));
        }
        if (row.message) lines.push(label('last') + row.message);
        return lines.slice(0, DETAIL_LINES).map(line => fit(line, width));
    }

    function tableLines(shown, width, height) {
        // The mark column, then the chosen columns.
        const HEADERS = ['', ...columns()];
        const cells = shown.map(cellsFor);
        const widths = HEADERS.map((header, i) =>
            cells.reduce((max, row) => Math.max(max, cellText(row[i]).length), header.length)
        );

        // Too wide: give up TARGET, BRANCH, URL, then PATH, rather than cutting
        // NOTES off the right edge -- the notes say why a row needs attention.
        // A cut URL keeps its start, which names the host and organisation;
        // the detail pane has it whole.
        const total = () => widths.reduce((sum, w) => sum + w, 0) + 2 * (widths.length - 1);
        const shrink = [['TARGET', 12], ['BRANCH', 20], ['URL', 28], ['PATH', 16]];
        for (const [column, floor] of shrink.map(([name, floor]) => [HEADERS.indexOf(name), floor])) {
            if (column < 0) continue; // hidden
            const excess = total() - width;
            if (excess > 0) widths[column] = Math.max(Math.min(floor, widths[column]), widths[column] - excess);
        }
        const clip = (text, i) =>
            i < widths.length - 1 && text.length > widths[i] ? text.slice(0, widths[i] - 1) + '…' : text;

        const render = (row, highlight) => {
            const text = row
                .map((cell, i) => {
                    const t = clip(cellText(cell), i);
                    return i === row.length - 1 ? t : t.padEnd(widths[i]);
                })
                .join('  ');
            if (highlight) return INVERSE + fit(text.padEnd(width), width);
            return fit(
                row
                    .map((cell, i) => {
                        const t = clip(cellText(cell), i);
                        const padded = i === row.length - 1 ? t : t.padEnd(widths[i]);
                        return paint(padded, cell && typeof cell === 'object' ? cell.colour : undefined);
                    })
                    .join('  '),
                width
            );
        };

        // Flatten into screen lines: each row, then its expansion beneath it.
        // The cursor is on a row (state.sub -1) or on a line of its expansion.
        const body = [];
        let cursorStart = 0;
        let cursorEnd = 0;
        let focusLine = 0;
        shown.forEach((row, i) => {
            // A blank line between the git group and the svn group.
            if (i > 0 && shown[i - 1].loc.vcs !== row.loc.vcs) body.push('');
            const focused = i === state.cursor;
            if (focused) cursorStart = focusLine = body.length;
            body.push(render(cells[i], focused && state.sub < 0));
            if (row.expanded) {
                inlineLines(row, focused).forEach((line, j) => {
                    if (focused && j === state.sub) {
                        focusLine = body.length;
                        body.push(INVERSE + fit(strip(line).padEnd(width), width));
                    } else {
                        body.push(fit(line, width));
                    }
                });
            }
            if (focused) cursorEnd = body.length - 1;
        });

        if (state.sub < 0) {
            // On a row: keep it on screen, and as much of its expansion as fits.
            if (cursorStart < state.scroll) state.scroll = cursorStart;
            if (cursorEnd >= state.scroll + height) state.scroll = Math.min(cursorStart, cursorEnd - height + 1);
        } else {
            // Inside an expansion: scroll just enough to follow the cursor.
            if (focusLine < state.scroll) state.scroll = focusLine;
            if (focusLine >= state.scroll + height) state.scroll = focusLine - height + 1;
        }
        state.scroll = Math.max(0, Math.min(state.scroll, Math.max(0, body.length - height)));

        return [paint(fit(render(HEADERS, false), width), 'bold'), ...body.slice(state.scroll, state.scroll + height)];
    }

    // What an expanded row shows beneath itself, in a tree hung off the PATH
    // column: a heading per non-empty count, and under each heading opened
    // with → every item behind it (up to SECTION_LIMIT). Each entry is
    // { text, section, heading }; the cursor moves through them like any
    // other line.
    function inlineEntries(row, focused) {
        const gutter = '   ' + paint('│ ', focused ? 'cyan' : 'dim');
        const d = row.details;
        if (!d || d.loading) return [{ text: gutter + paint('loading…', 'dim') }];
        if (d.error) return [{ text: gutter + paint(`could not load details: ${d.error}`, 'red') }];

        const entries = [];
        const quiet = [];
        for (const part of sectionsFor(row, d.data)) {
            if (!part.items || part.items.length === 0) {
                quiet.push(`${part.title} ${part.items ? 0 : '-'}`);
                continue;
            }
            const section = part.title;
            const open = row.open.has(section);
            entries.push({
                text:
                    gutter + paint(`${open ? '▾' : '▸'} ${part.title} ${part.items.length}`, 'bold') +
                    (part.against ? paint(`  vs ${part.against}`, 'dim') : ''),
                section,
                heading: true,
            });
            if (!open) continue;
            for (const item of part.items.slice(0, SECTION_LIMIT)) {
                const picked = part.file && row.picked && row.picked.has(fileFor(row, section, item).key);
                entries.push({
                    text: gutter + (picked ? `  ${paint('●', 'yellow')} ` : '    ') + part.format(item),
                    section,
                    file: part.file ? item : null,
                });
            }
            if (part.items.length > SECTION_LIMIT) {
                entries.push({ text: gutter + paint(`    … ${part.items.length - SECTION_LIMIT} more`, 'dim'), section });
            }
        }
        if (quiet.length) entries.push({ text: gutter + paint(quiet.join('  ·  '), 'dim') });
        return entries;
    }

    function inlineLines(row, focused) {
        return inlineEntries(row, focused).map(entry => entry.text);
    }

    // title, blank, body, "more" marker, footer
    function modalLines(width, height) {
        // A dialog laid out to the screen (the diff view) redoes it to fit.
        if (state.modal.layout) state.modal.layout(width, height);
        const { title, lines, scroll, footer } = state.modal;
        const page = Math.max(1, height - 4);
        const body = lines.slice(scroll, scroll + page).map(line => fit(line, width));
        while (body.length < page) body.push('');
        const more = lines.length > scroll + page ? paint('  ↓ more', 'dim') : '';
        return [paint(fit(title, width), 'bold'), '', ...body, more, fit(footer, width)];
    }

    // Lines available to the table: the screen less the title, table header,
    // divider, detail pane, status line and footer.
    function tableHeightFor(height) {
        return Math.max(3, height - 1 - 1 - 1 - DETAIL_LINES - 2);
    }

    // Every place the cursor can rest, in screen order: each row, then each
    // line of its expansion.
    function positions(shown) {
        const out = [];
        shown.forEach((row, i) => {
            out.push([i, -1]);
            if (row.expanded) {
                const n = inlineLines(row, false).length;
                for (let j = 0; j < n; j++) out.push([i, j]);
            }
        });
        return out;
    }

    function render() {
        if (closed) return;
        const width = out.columns || 120;
        const height = out.rows || 30;
        const shown = visibleRows();
        if (state.cursor >= shown.length) state.cursor = Math.max(0, shown.length - 1);
        // An expansion can shrink or close under the cursor (refresh, collapse).
        const under = shown[state.cursor];
        if (!under || !under.expanded) state.sub = -1;
        else state.sub = Math.min(state.sub, inlineLines(under, false).length - 1);

        const busy = rows.filter(row => row.busy).length;
        const attention = rows.filter(row => row.result && isInteresting(row.result)).length;
        const marked = rows.filter(row => row.marked).length;
        const picked = rows.reduce((n, row) => n + (row.picked ? row.picked.size : 0), 0);
        const title =
            paint('dev status', 'bold') +
            paint(
                `  ${rows.length} locations, ${attention} needing attention` +
                    (busy ? `, ${busy} working…` : '') +
                    (marked ? `, ${marked} marked` : '') +
                    (picked ? `, ${picked} file${picked === 1 ? '' : 's'} picked` : '') +
                    (state.dirtyOnly ? '  [dirty only]' : ''),
                'dim'
            ) +
            liveLabel();

        let lines;
        if (state.modal) {
            lines = [fit(title, width), ...modalLines(width, height - 1)];
        } else {
            // title + table header + rows + blank + detail + status + footer
            const tableHeight = tableHeightFor(height);
            lines = [fit(title, width), ...tableLines(shown, width, tableHeight)];
            if (shown.length === 0) {
                lines.push(
                    paint(
                        (config.roots || []).length === 0 && config.locations.length === 0
                            ? '  no roots configured: press s to add a directory to scan'
                            : '  no working copies under the roots: press s to check them',
                        'yellow'
                    )
                );
            }
            while (lines.length < tableHeight + 2) lines.push('');
            lines.push(paint('─'.repeat(width), 'dim'));
            const detail = detailLines(shown[state.cursor], width);
            while (detail.length < DETAIL_LINES) detail.push('');
            lines.push(...detail);
            lines.push(fit(state.status, width));
            lines.push(footerLine(width));
        }

        // Clear before writing, not after: after a full-width line the cursor
        // still sits on the last column, so clearing there eats its last letter.
        const drawn = lines.slice(0, height);
        const clear = i => (i === drawn.length - 1 ? `${ESC}J` : `${ESC}K`);
        out.write(`${ESC}H` + drawn.map((line, i) => clear(i) + line).join('\r\n'));
    }

    // Redraw at most ten times a second: a pull reports every file it
    // writes, far faster than a full redraw is worth doing.
    let renderTimer = null;
    function renderSoon() {
        if (renderTimer) return;
        renderTimer = setTimeout(() => {
            renderTimer = null;
            render();
        }, 100);
    }

    // ---- live refresh -----------------------------------------------------
    //
    // The table keeps itself current while it is open, three ways:
    //  - watchers on each .git directory (refs, HEAD, index) and each .svn
    //    database catch a push, commit, checkout or update made in another
    //    terminal within a second;
    //  - every options.pollSeconds (10) each row is re-checked anyway, for
    //    edits in the working tree, which nothing watches;
    //  - those re-checks fetch when options.fetchTtlMinutes says the last
    //    fetch is stale, so other people's pushes arrive too.
    // A re-check that changes a row lights it up and names the change on the
    // status line. Rows busy with a pull, clean or resolve are left alone.

    const pollMs = config.options.pollSeconds * 1000;
    const watchers = new Map();
    let pollTimer = null;
    let polling = false;
    let lastPoll = null;

    function liveLabel() {
        if (!pollMs && watchers.size === 0) return '';
        const checking = rows.filter(row => row.polling).length;
        if (checking) return paint(`  ↻ checking ${checking}`, 'cyan');
        return lastPoll ? paint(`  live · checked ${clock(lastPoll)}`, 'dim') : paint('  live', 'dim');
    }

    async function backgroundProbe(row) {
        if (closed || row.busy || row.polling) return;
        row.polling = true;
        renderSoon();
        const result = settle(
            await probeLocation(row.loc, {
                config,
                cache,
                policy: { ...policy, refresh: false },
                mr: flags.mr,
            }).catch(err => ({ error: err.message }))
        );
        row.polling = false;
        // Our own git status can rewrite the index; don't let the watcher
        // take that for someone else's change.
        row.quietUntil = Date.now() + 1500;
        if (row.recheck) {
            row.recheck = false;
            setTimeout(() => backgroundProbe(row), 400);
        }
        // A pull or clean started meanwhile owns the row now.
        if (row.busy || closed) return renderSoon();

        const change = row.result ? describeChange(row.result, result) : null;
        row.result = result;
        if (change) {
            row.changedAt = Date.now();
            state.status = paint(`${clock(row.changedAt)}  ${row.loc.name}: ${change}`, 'cyan');
            if (row.expanded) {
                if (result.missing || result.error) collapse(row);
                else loadDetails(row, { quiet: true });
            }
            // Fade the highlight once it has had its moment.
            setTimeout(renderSoon, CHANGED_MS + 50);
        }
        renderSoon();
    }

    async function poll() {
        if (polling || closed) return;
        polling = true;
        try {
            await runPool(rows.filter(row => row.result && !row.busy), backgroundProbe, {
                concurrency: Math.min(4, concurrency),
            });
            lastPoll = Date.now();
            await saveCache(cache);
            renderSoon();
        } finally {
            polling = false;
            if (!closed && pollMs) pollTimer = setTimeout(poll, pollMs);
        }
    }

    // Which files under .git / .svn mean the status may have changed. git
    // writes through `<name>.lock` and renames it, so the final name is the
    // event that matters; objects and logs only ever accompany a ref change.
    function relevant(vcs, file) {
        if (!file) return vcs === 'git';
        const name = file.replace(/\\/g, '/');
        if (vcs === 'svn') return name === 'wc.db';
        return !/\.lock$/.test(name) && !/^(objects|logs)\//.test(name) && name !== 'FETCH_HEAD';
    }

    function watchRow(row) {
        const { loc } = row;
        const dir = path.join(loc.path, loc.vcs === 'git' ? '.git' : '.svn');
        let stat;
        try {
            stat = statSync(dir);
        } catch {
            return null;
        }
        // A worktree or submodule has a .git file, not a directory; the poll
        // covers it.
        if (!stat.isDirectory()) return null;
        let timer = null;
        try {
            const watcher = watch(dir, { recursive: loc.vcs === 'git' }, (event, file) => {
                if (closed || !relevant(loc.vcs, file)) return;
                // dev's own git status rewrites the index, so an index change
                // just after one of our probes is our own doing. Anything else
                // -- a ref moved by a push or commit -- is real.
                const name = (file || '').replace(/\\/g, '/');
                const ours = name === 'index' || loc.vcs === 'svn';
                if (ours && row.quietUntil && Date.now() < row.quietUntil) return;
                // Mid-probe, the result may predate this change: look again after.
                if (row.polling) {
                    row.recheck = true;
                    return;
                }
                clearTimeout(timer);
                // Settle first: one push or commit touches several files.
                timer = setTimeout(() => backgroundProbe(row), 400);
            });
            watcher.on('error', () => {});
            return { close: () => (clearTimeout(timer), watcher.close()) };
        } catch {
            return null;
        }
    }

    // One watcher per row on screen; called again whenever the rows change.
    function syncWatchers() {
        if (closed) return;
        const wanted = new Set(rows.map(row => row.loc.key));
        for (const [key, watcher] of watchers) {
            if (!wanted.has(key)) {
                watcher.close();
                watchers.delete(key);
            }
        }
        for (const row of rows) {
            if (watchers.has(row.loc.key) || !existsSync(row.loc.path)) continue;
            const watcher = watchRow(row);
            if (watcher) watchers.set(row.loc.key, watcher);
        }
    }

    function startLive() {
        if (closed) return;
        syncWatchers();
        if (pollMs) pollTimer = setTimeout(poll, pollMs);
        renderSoon();
    }

    function stopLive() {
        clearTimeout(pollTimer);
        for (const watcher of watchers.values()) watcher.close();
        watchers.clear();
    }

    // ---- terminal lifecycle ----------------------------------------------

    function enter() {
        out.write(ALT_ON + CURSOR_HIDE);
        process.stdin.setRawMode(true);
        process.stdin.resume();
    }

    function leave() {
        process.stdin.setRawMode(false);
        out.write(CURSOR_SHOW + ALT_OFF);
    }

    function quit() {
        if (closed) return;
        closed = true;
        stopLive();
        leave();
        process.stdin.pause();
        process.stdin.removeListener('keypress', onKey);
        out.removeListener('resize', render);
        resolveDone();
    }

    // ---- actions ----------------------------------------------------------

    function current() {
        return visibleRows()[state.cursor];
    }

    // Marked rows if any, otherwise the one under the cursor. Rows already
    // running something are left out.
    // Marks are consumed, so a second keypress cannot repeat the action on them.
    function targets() {
        const marked = rows.filter(row => row.marked);
        const chosen = marked.length ? marked : [current()].filter(Boolean);
        for (const row of marked) row.marked = false;
        return chosen.filter(row => !row.busy);
    }

    async function reprobe(row, overrides = {}) {
        row.busy = overrides.label || 'checking…';
        render();
        const result = await probeLocation(row.loc, {
            config,
            cache,
            policy: { ...policy, ...overrides.policy },
            mr: flags.mr,
        }).catch(err => ({ error: err.message }));
        row.result = settle(result);
        row.busy = null;
        row.quietUntil = Date.now() + 1500; // see backgroundProbe()
        // An open expansion describes the old result; bring it up to date.
        if (row.expanded) {
            if (row.result.missing || row.result.error) collapse(row);
            else loadDetails(row);
        }
        render();
    }

    async function refresh(list, label = 'fetching…') {
        if (list.length === 0) return;
        await runPool(list, row => reprobe(row, { label, policy: { fetch: true, refresh: true } }), {
            concurrency,
        });
        await saveCache(cache);
    }

    async function pull(list) {
        if (list.length === 0) return;
        state.status = `pulling ${list.length} location${list.length === 1 ? '' : 's'}…`;
        await runPool(
            list,
            async row => {
                if (!existsSync(row.loc.path)) {
                    row.message = paint('not present', 'dim');
                    return;
                }
                row.busy = 'pulling…';
                render();
                // The transfer has no time limit; its progress shows in the
                // row's NOTES instead, so a long pull is visibly alive.
                const result = await vcsFor(row.loc)
                    .pull(row.loc, {
                        timeoutSeconds: row.loc.timeoutSeconds || config.options.timeoutSeconds,
                        onProgress: text => {
                            row.busy = `pulling… ${text}`;
                            renderSoon();
                        },
                    })
                    .catch(err => ({ ok: false, message: err.message }));
                row.message = result.ok
                    ? paint(`pull: ${result.summary}`, 'green')
                    : paint(`pull failed: ${result.message}`, 'red');
                await reprobe(row);
            },
            { concurrency }
        );
        await saveCache(cache);
        const failed = list.filter(row => /failed/.test(strip(row.message || ''))).length;
        state.status = failed
            ? paint(`pull: ${failed} of ${list.length} failed - see the row details`, 'red')
            : paint(`pull: ${list.length} done`, 'green');
        render();
    }

    // Preview a clean of `list`. Untracked and ignored removal start off and
    // are toggled from the dialog with u and i, which re-runs the preview.
    async function clean(list, removal = { untracked: false, ignored: false }) {
        const present = list.filter(row => existsSync(row.loc.path));
        if (present.length === 0) return;

        for (const row of present) row.busy = 'inspecting…';
        state.status = 'previewing clean…';
        render();
        const timeoutSeconds = config.options.timeoutSeconds;
        const previews = await runPool(present, row => vcsFor(row.loc).preview(row.loc, { timeoutSeconds, ...removal }), {
            concurrency,
        });
        for (const row of present) row.busy = null;

        const plans = [];
        const lines = [];
        present.forEach((row, i) => {
            const preview = previews[i];
            if (!preview || preview.error) {
                lines.push(paint(`${row.loc.name}: could not inspect, skipping`, 'red'), '');
                return;
            }
            lines.push(...describe(row.loc, preview, removal, { untracked: 'u', ignored: 'i' }).split('\n'), '');
            row.cleanPreview = preview;
            if (!isBlocked(preview)) plans.push(row);
        });

        const onOff = on => (on ? 'on' : 'off');
        const toggles = [['u', `untracked: ${onOff(removal.untracked)}`], ['i', `ignored: ${onOff(removal.ignored)}`]];
        const onToggle = key => {
            const kind = key === 'u' ? 'untracked' : 'ignored';
            // The dialog on screen describes the old options until the new
            // preview arrives; don't let y confirm it in the meantime.
            if (state.modal) {
                state.modal.onConfirm = null;
                state.modal.footer = hints(['updating the preview…']);
            }
            clean(present, { ...removal, [kind]: !removal[kind] });
        };

        if (plans.length === 0) {
            state.modal = {
                title: `${cleanTitle(removal)}: nothing can run`,
                lines,
                scroll: 0,
                footer: hints(toggles, [['esc', 'close']]),
                onConfirm: null,
                onToggle,
            };
            state.status = '';
            render();
            return;
        }

        const skipped = present.length - plans.length;
        state.modal = {
            title: `${cleanTitle(removal)}: ${plans.length} location${plans.length === 1 ? '' : 's'}` +
                (skipped ? ` (${skipped} blocked, skipped)` : ''),
            lines,
            scroll: 0,
            footer: hints([['y', `clean ${plans.map(row => row.loc.name).join(', ')}`]], toggles, [['n / esc', 'cancel']]),
            onConfirm: () => runClean(plans, removal),
            onToggle,
        };
        state.status = '';
        render();
    }

    async function runClean(plans, removal) {
        // Innermost first, so a nested working copy is cleaned before the repo
        // that contains it -- the same order `dev clean` uses.
        const ordered = [...plans].sort((a, b) => b.loc.depth - a.loc.depth);
        let failures = 0;
        for (const row of ordered) {
            row.busy = 'cleaning…';
            render();
            const budget = Math.max(config.options.timeoutSeconds, 300);
            const result = await vcsFor(row.loc)
                .clean(row.loc, { timeoutSeconds: budget, ...removal })
                .catch(err => ({ ok: false, step: 'clean', message: err.message }));
            if (result.ok) {
                const kept = row.cleanPreview ? keptSummary(row.cleanPreview, removal, { untracked: 'c, u', ignored: 'c, i' }) : '';
                row.message = (kept ? paint(`clean: done · ${kept}`, 'yellow') : paint('clean: done', 'green')) +
                    (result.recovery
                        ? paint(`  discarded changes saved: git -C ${row.loc.display} stash apply ${result.recovery}`, 'dim')
                        : '');
            } else {
                failures++;
                row.message = paint(`clean: ${result.step} failed - ${result.message}`, 'red');
            }
            await reprobe(row);
        }
        state.status = failures
            ? paint(`clean: ${failures} of ${ordered.length} failed - see the row details`, 'red')
            : paint(`clean: ${ordered.length} done`, 'green');
        render();
    }

    // w on an svn row: TortoiseSVN's status window, which opens on its own;
    // nothing to wait for.
    function openTortoise(row) {
        if (row.loc.vcs !== 'svn') {
            state.status = paint('w opens TortoiseSVN: put the cursor on an svn row', 'yellow');
            return;
        }
        const child = spawn('TortoiseProc', ['/command:repostatus', `/path:${row.loc.path}`], {
            detached: true,
            stdio: 'ignore',
        });
        child.on('error', () => {
            row.message = paint('could not start TortoiseProc', 'red');
            render();
        });
        child.unref();
    }

    // A full path in both spellings. Windows: C:\src\x. posix, as git bash
    // takes it: /c/utils/x, and //server/share/x for a UNC path.
    function pathStyles(abs) {
        const windows = path.win32.resolve(abs);
        const drive = /^([A-Za-z]):\\?/.exec(windows);
        const rest = drive ? windows.slice(drive[0].length) : windows;
        const posix = (drive ? `/${drive[1].toLowerCase()}/` : '') + rest.replace(/\\/g, '/');
        return { windows, posix };
    }

    // The style to copy first: posix in a posix shell (git bash and the other
    // MSYS shells set MSYSTEM), else Windows.
    const FIRST_STYLE = process.env.MSYSTEM ? 'posix' : 'windows';

    // y: the full path of each picked file, else of the file under the
    // cursor, else of the row's working copy, to the clipboard (one per
    // line). y again at once copies the other style. clip reads UTF-16LE
    // (no BOM), so any name survives.
    function copyPath(row, files, previous) {
        if (!row) return;
        const paths = files.length ? files.map(file => file.abs) : [row.loc.path];
        const key = paths.join('\n');
        const again = previous && previous.key === key;
        const style = again ? (previous.style === 'posix' ? 'windows' : 'posix') : FIRST_STYLE;
        const other = style === 'posix' ? 'windows' : 'posix';
        const text = paths.map(abs => pathStyles(abs)[style]).join('\r\n');
        const result = spawnSync('clip', [], { input: Buffer.from(text, 'utf16le'), windowsHide: true });
        if (result.error || result.status !== 0) {
            state.status = paint(`could not copy: ${result.error ? result.error.message : 'clip failed'}`, 'red');
            return;
        }
        state.lastCopy = { key, style };
        state.status =
            paths.length === 1
                ? `${paint(`copied ${text}`, 'green')}  ${paint(`y again: ${other} ${pathStyles(paths[0])[other]}`, 'dim')}`
                : `${paint(`copied ${paths.length} ${style} paths`, 'green')}  ${paint(`y again: as ${other}`, 'dim')}`;
    }

    // Colour a status line by its change code: git's two columns or svn's one.
    function statusLine(line, vcs) {
        const code = vcs === 'git' ? line.slice(0, 2) : line.slice(0, 1);
        const colour = /\?/.test(code) ? 'dim' : /[D!]/.test(code) ? 'red' : /[AC]/.test(code) ? 'green' : 'yellow';
        return paint(line.slice(0, code.length), colour) + line.slice(code.length);
    }

    // The four counts as sections; items is null where the count is blank.
    function sectionsFor(row, d) {
        const { loc } = row;
        const why = {
            ahead: loc.vcs === 'svn' ? 'svn has no local commits' : 'no upstream to compare with',
            behind: loc.vcs === 'svn' ? 'up to date, or the server has not been queried' : 'no upstream to compare with',
            unmerged: 'no merge target',
        };
        // The status lines, split the way the table splits them.
        const isUntracked = line => (loc.vcs === 'git' ? line.startsWith('??') : line.startsWith('?'));
        const format = line => statusLine(line, loc.vcs);
        // Their items name files, which o opens and d diffs.
        const file = true;
        return [
            // svn only, and only when there are some: directories an update
            // never finished. A pull completes them; clean cannot.
            ...(d.incomplete && d.incomplete.length ? [{ title: 'INCOMPLETE', items: d.incomplete, format, file }] : []),
            // Only when there are some; x opens the panel that resolves them.
            ...(d.conflicts && d.conflicts.length ? [{ title: 'CONFLICTS', items: d.conflicts, format, file }] : []),
            { title: 'DIRTY', items: d.dirty.filter(line => !isUntracked(line)), format, file },
            { title: 'UNTRACKED', items: d.dirty.filter(isUntracked), format, file },
            ...['ahead', 'behind', 'unmerged'].map(key => ({
                title: key.toUpperCase(),
                items: d[key] ? d[key].items : null,
                against: d[key] ? d[key].against : null,
                why: why[key],
                format: line => line,
            })),
        ];
    }

    // Fetch what each count is made of. git answers locally; svn asks the
    // server for its revision lists, so the row shows "loading…" meanwhile.
    // A newer load supersedes an older one still in flight.
    // `quiet` keeps the current details on screen until the new ones arrive,
    // so a background refresh doesn't flash "loading…" or move the cursor.
    async function loadDetails(row, { quiet = false } = {}) {
        const token = {};
        row.detailsToken = token;
        if (!quiet || !row.details || row.details.error) row.details = { loading: true };
        render();
        const budget = row.loc.timeoutSeconds || config.options.timeoutSeconds;
        let details;
        try {
            details = { data: await vcsFor(row.loc).details(row.loc, row.result, { timeoutSeconds: budget }) };
        } catch (err) {
            details = { error: err.message };
        }
        if (row.detailsToken !== token) return;
        row.details = details;
        prunePicks(row);
        render();
    }

    // → opens one level at a time: a collapsed row shows its headings; on an
    // expanded row it steps onto the first heading; a closed heading opens to
    // its items; an open one steps onto its first item.
    function expand(row) {
        if (!row.result || row.result.missing || row.result.error) return;
        if (!row.expanded) {
            row.expanded = true;
            row.open = new Set();
            loadDetails(row);
            return;
        }
        if (row !== current()) return;
        if (state.sub < 0) {
            state.sub = 0;
            return;
        }
        const entry = inlineEntries(row, false)[state.sub];
        if (!entry || !entry.heading) return;
        if (!row.open.has(entry.section)) row.open.add(entry.section);
        else state.sub++;
    }

    // ← closes whatever the cursor is in, one level at a time: an item's
    // section (landing on its heading), an open heading, and otherwise the
    // row itself.
    function back(row) {
        if (!row) return;
        if (state.sub < 0 || !row.expanded) return collapse(row);
        const entries = inlineEntries(row, false);
        const entry = entries[state.sub];
        if (entry && entry.section && (!entry.heading || row.open.has(entry.section))) {
            row.open.delete(entry.section);
            state.sub = entries.findIndex(e => e.heading && e.section === entry.section);
            return;
        }
        collapse(row);
    }

    function collapse(row) {
        if (row === current()) state.sub = -1;
        row.expanded = false;
        row.open = null;
        row.details = null;
        row.detailsToken = null;
        row.picked = null;
    }

    // First probe of rows that have no result yet.
    function probeRows(list) {
        return runPool(
            list,
            async row => {
                const result = await probeLocation(row.loc, { config, cache, policy, mr: flags.mr }).catch(err => ({
                    error: err.message,
                }));
                row.result = settle(result);
                row.busy = null;
                row.quietUntil = Date.now() + 1500;
                render();
            },
            { concurrency }
        ).then(() => saveCache(cache));
    }

    // ---- roots panel ------------------------------------------------------
    //
    // The directories scanned for working copies, as `dev config roots`
    // manages them. Changes are saved at once and the table follows: new
    // working copies appear and are probed, ones no longer under a root go.

    // How many discovered working copies sit under `root`. Not isUnder():
    // a drive root normalises with its trailing separator (d:\).
    function countUnder(root) {
        const base = normalise(root).replace(/[\\/]+$/, '');
        return config.locations.filter(loc => loc.key === base || loc.key.startsWith(base + '\\')).length;
    }

    function drawRoots(modal) {
        const roots = config.roots || [];
        const width = Math.max(10, ...roots.map(r => r.length));
        const lines = [paint(`config: ${CONFIG_PATH}`, 'dim'), paint(`depth:  ${config.depth}`, 'dim'), ''];
        // The first-run explanation stays until there is a root.
        if (modal.intro && roots.length === 0) lines.push(`  ${modal.intro}`, '');
        else if (roots.length === 0) lines.push(paint('  no roots: nothing is scanned. a to add one.', 'yellow'));
        roots.forEach((root, i) => {
            const n = countUnder(root);
            const what = existsSync(root)
                ? `${n} working cop${n === 1 ? 'y' : 'ies'}`
                : 'not present (skipped until it is)';
            const text = `  ${root.padEnd(width)}   ${what}`;
            lines.push(i === modal.selected ? INVERSE + text + RESET : existsSync(root) ? text : paint(text, 'dim'));
        });
        if (modal.mode === 'add') lines.push('', `  add root: ${modal.input}${paint('▏', 'cyan')}`);
        if (modal.message) lines.push('', `  ${modal.message}`);
        modal.lines = lines;
        modal.footer =
            modal.mode === 'add'
                ? hints(['type a path'], [['enter', 'save'], ['esc', 'cancel']])
                : modal.mode === 'confirm'
                  ? hints([`remove ${roots[modal.selected]}?`], [['y', 'yes'], ['any other key', 'no']])
                  : hints([['↑↓', 'select'], ['a', 'add'], ['d', 'remove']], [['esc', 'close']]);
    }

    function openRoots() {
        const modal = { title: 'Roots', lines: [], scroll: 0, footer: '', selected: 0, mode: 'list', input: '', message: '' };
        modal.onKey = (str, key) => rootsKey(modal, str, key);
        drawRoots(modal);
        state.modal = modal;
    }

    function rootsKey(modal, str, key) {
        const roots = config.roots || [];
        modal.message = '';

        if (modal.mode === 'add') {
            if (key.name === 'escape') {
                modal.mode = 'list';
                modal.input = '';
            } else if (key.name === 'return') {
                // Quotes come along when a path is copied from Explorer.
                const root = tidyRoot(modal.input);
                modal.mode = 'list';
                modal.input = '';
                if (root) changeRoots(modal, 'add', root);
            } else if (key.name === 'backspace') {
                modal.input = modal.input.slice(0, -1);
            } else if (str && !key.ctrl && !key.meta && !/[\x00-\x1f\x7f]/.test(str)) {
                modal.input += str;
            }
        } else if (modal.mode === 'confirm') {
            modal.mode = 'list';
            if (str === 'y') changeRoots(modal, 'remove', roots[modal.selected]);
        } else if (key.name === 'escape' || key.name === 'left' || str === 'q' || str === 'h') {
            state.modal = null;
            return;
        } else if (key.name === 'down' || str === 'j') {
            modal.selected = Math.min(roots.length - 1, modal.selected + 1);
        } else if (key.name === 'up' || str === 'k') {
            modal.selected = Math.max(0, modal.selected - 1);
        } else if (str === 'a') {
            modal.mode = 'add';
        } else if ((str === 'd' || str === 'x' || key.name === 'delete') && roots.length) {
            modal.mode = 'confirm';
        }
        drawRoots(modal);
    }

    // Save the new root list, rebuild the config from it and bring the table
    // into line. Rows already present keep their results and expansions.
    async function changeRoots(modal, action, root) {
        // No config file yet (first run): this creates it.
        const raw = (await readRawConfig()) || emptyRawConfig();
        const roots = raw.roots || [];
        const key = normalise(root);
        if (action === 'add') {
            if (roots.some(r => normalise(r) === key)) {
                modal.message = paint(`${root} is already a root`, 'yellow');
                drawRoots(modal);
                render();
                return;
            }
            raw.roots = [...roots, root];
        } else {
            raw.roots = roots.filter(r => normalise(r) !== key);
        }
        await saveConfig(raw);

        Object.assign(config, await buildConfig(raw));
        modal.selected = Math.max(0, Math.min(modal.selected, config.roots.length - 1));

        let summary = action === 'add' ? `added ${root}` : `removed ${root}`;
        if (action === 'add' && !existsSync(root)) summary += ' (not present yet; scanned once it exists)';
        if (names.length) {
            // Started with named locations: the table keeps showing just those.
            summary += '; the table shows only the locations you named';
        } else {
            const wanted = groupByVcs(config.locations.filter(loc => loc.enabled));
            const byKey = new Map(rows.map(row => [row.loc.key, row]));
            const next = wanted.map(loc => {
                const existing = byKey.get(loc.key);
                if (existing) existing.loc = loc;
                return existing || newRow(loc);
            });
            const added = next.filter(row => !byKey.has(row.loc.key));
            const dropped = rows.length - (next.length - added.length);
            rows.splice(0, rows.length, ...next);
            syncWatchers();
            summary += `: ${added.length} working cop${added.length === 1 ? 'y' : 'ies'} added, ${dropped} dropped`;
            probeRows(added);
        }
        modal.message = paint(summary, 'green');
        state.status = paint(`roots: ${summary}`, 'green');
        drawRoots(modal);
        render();
    }

    // ---- columns panel ----------------------------------------------------
    //
    // Every column, the shown ones first in their order, then the hidden ones.
    // space toggles, J / K move a shown column right or left, 0 shows them all
    // in the default order. Each change is saved at once and the table behind
    // follows it. PATH and NOTES are pinned first and last.

    function columnOrder() {
        const shown = columns();
        const hidden = COLUMNS.map(c => c.name).filter(name => !shown.includes(name));
        return [...shown, ...hidden].map(name => ({ ...COLUMNS.find(c => c.name === name), shown: shown.includes(name) }));
    }

    function drawColumns(modal) {
        const list = columnOrder();
        modal.selected = Math.max(0, Math.min(modal.selected, list.length - 1));
        const width = Math.max(...list.map(c => c.name.length));
        const lines = [paint('shown left to right, then the hidden ones; saved as options.columns', 'dim'), ''];
        list.forEach((column, i) => {
            const box = column.locked ? '[·]' : column.shown ? '[x]' : '[ ]';
            const text = `  ${box} ${column.name.padEnd(width)}   ${column.about}${column.locked ? ' (always shown)' : ''}`;
            if (i === modal.selected) lines.push(INVERSE + text + RESET);
            else lines.push(column.shown && !column.locked ? text : paint(text, 'dim'));
        });
        if (modal.message) lines.push('', `  ${modal.message}`);
        modal.lines = lines;
        modal.footer = hints(
            [['↑↓', 'select'], ['space', 'show / hide'], ['J K', 'move right / left'], ['0', 'all, default order']],
            [['esc', 'close']]
        );
    }

    function openColumns() {
        const modal = { title: 'Columns', lines: [], scroll: 0, footer: '', selected: 0, message: '' };
        modal.onKey = (str, key) => columnsKey(modal, str, key);
        drawColumns(modal);
        state.modal = modal;
    }

    function columnsKey(modal, str, key) {
        const list = columnOrder();
        const current = list[modal.selected];
        // The shown columns between the pinned ones: what options.columns holds.
        const chosen = list.filter(c => c.shown && !c.locked).map(c => c.name);
        modal.message = '';

        if (key.name === 'escape' || key.name === 'return' || str === 'q' || str === 'v') {
            state.modal = null;
            return;
        } else if (key.name === 'down' || str === 'j') {
            modal.selected = Math.min(list.length - 1, modal.selected + 1);
        } else if (key.name === 'up' || str === 'k') {
            modal.selected = Math.max(0, modal.selected - 1);
        } else if (key.name === 'space' || str === ' ') {
            if (current.locked) modal.message = paint(`${current.name} is always shown`, 'yellow');
            else if (current.shown) saveColumns(modal, chosen.filter(name => name !== current.name));
            else {
                // It joins the end of the shown ones, just before NOTES; the
                // cursor follows it there.
                saveColumns(modal, [...chosen, current.name]);
                modal.selected = chosen.length + 1;
            }
        } else if ((str === 'J' || str === 'K') && current.shown && !current.locked) {
            const at = chosen.indexOf(current.name);
            const to = at + (str === 'J' ? 1 : -1);
            if (to >= 0 && to < chosen.length) {
                [chosen[at], chosen[to]] = [chosen[to], chosen[at]];
                saveColumns(modal, chosen);
                modal.selected += to - at;
            }
        } else if (str === '0') {
            saveColumns(modal, null);
        }
        drawColumns(modal);
    }

    // Apply the choice (null: the default, every column) and save it.
    async function saveColumns(modal, chosen) {
        if (chosen) config.options.columns = chosen;
        else delete config.options.columns;
        try {
            const raw = (await readRawConfig()) || emptyRawConfig();
            raw.options = { ...(raw.options || {}) };
            if (chosen) raw.options.columns = chosen;
            else delete raw.options.columns;
            await saveConfig(raw);
        } catch (err) {
            modal.message = paint(`not saved: ${err.message}`, 'red');
            drawColumns(modal);
            render();
        }
    }

    // ---- conflicts panel --------------------------------------------------
    //
    // The row's conflicted files, with whole-file choices for each: mine,
    // theirs, or the working file as it stands (after a fix by hand). Marks
    // pick several at once, and `.` marks every file of the cursor's type --
    // all the .dll files, say. Every resolve asks for a y first, since mine
    // and theirs throw the other version away.

    const RESOLUTIONS = {
        m: { choice: 'mine', what: 'keep my version, discard the incoming one' },
        t: { choice: 'theirs', what: 'take the incoming version, discard mine' },
        w: { choice: 'working', what: 'mark resolved as the file is now (fixed by hand)' },
    };

    const extensionOf = file => {
        const base = file.split(/[\\/]/).pop();
        const dot = base.lastIndexOf('.');
        return dot > 0 ? base.slice(dot).toLowerCase() : '';
    };

    async function openConflicts(row) {
        if (!row || !row.result || row.result.missing || row.result.error) return;
        // Files picked under CONFLICTS in the table come in marked.
        const picked = new Set(filesFor(row).filter(file => file.section === 'CONFLICTS').map(file => samePath(file.rel)));
        const modal = {
            title: `Conflicts: ${row.loc.name}`,
            lines: [],
            scroll: 0,
            footer: '',
            row,
            items: [],
            marks: new Set(),
            selected: 0,
            loading: true,
            busy: false,
            confirm: null,
            message: '',
        };
        modal.onKey = (str, key) => conflictsKey(modal, str, key);
        state.modal = modal;
        drawConflicts(modal);
        await loadConflicts(modal);
        if (picked.size) {
            for (const item of modal.items) if (picked.has(samePath(item.path))) modal.marks.add(item.path);
            const first = modal.items.findIndex(item => modal.marks.has(item.path));
            if (first >= 0) modal.selected = first;
            drawConflicts(modal);
            render();
        }
    }

    // A status path and a conflicts path, spelled alike for comparing.
    const samePath = rel => path.normalize(rel).replace(/[\\/]+$/, '').toLowerCase();

    async function loadConflicts(modal) {
        modal.loading = true;
        drawConflicts(modal);
        render();
        const { loc } = modal.row;
        modal.items = await vcsFor(loc)
            .conflicts(loc, { timeoutSeconds: loc.timeoutSeconds || config.options.timeoutSeconds })
            .catch(err => {
                modal.message = paint(`could not list conflicts: ${err.message}`, 'red');
                return [];
            });
        const still = new Set(modal.items.map(item => item.path));
        for (const mark of modal.marks) if (!still.has(mark)) modal.marks.delete(mark);
        modal.loading = false;
        drawConflicts(modal);
        render();
    }

    // Marked files, else the one under the cursor.
    function conflictTargets(modal) {
        if (modal.marks.size) return modal.items.filter(item => modal.marks.has(item.path));
        return modal.items[modal.selected] ? [modal.items[modal.selected]] : [];
    }

    function drawConflicts(modal) {
        const lines = [];
        for (const [key, { choice, what }] of Object.entries(RESOLUTIONS)) {
            lines.push(`  ${paint(key, 'bold')} ${choice.padEnd(9)}${paint(what, 'dim')}`);
        }
        lines.push('');
        if (modal.loading) lines.push(paint('  reading conflicts…', 'dim'));
        else if (modal.items.length === 0) lines.push(paint('  no conflicts left', 'green'));

        modal.selected = Math.max(0, Math.min(modal.selected, modal.items.length - 1));
        // Room under the list for a tree conflict's reason and its hint.
        const reasonRoom = modal.items.some(item => item.reason) ? 3 : 0;
        const page = Math.max(3, (out.rows || 30) - 1 - 4 - lines.length - 4 - reasonRoom);
        const first = Math.max(0, Math.min(modal.selected - Math.floor(page / 2), modal.items.length - page));
        const kindWidth = Math.max(4, ...modal.items.map(item => item.kind.length));
        modal.items.slice(first, first + page).forEach((item, k) => {
            const mark = modal.marks.has(item.path) ? paint('●', 'yellow') : ' ';
            const text = `${item.kind.padEnd(kindWidth)}  ${item.path}`;
            lines.push(` ${mark} ` + (first + k === modal.selected ? INVERSE + text + RESET : text));
        });
        if (first + page < modal.items.length) {
            lines.push(paint(`    … ${modal.items.length - first - page} more`, 'dim'));
        }
        const current = modal.items[modal.selected];
        if (current && current.reason) {
            lines.push('', paint(`  ${current.path}: ${current.reason}`, 'dim'));
            if (current.keepsMine) lines.push(paint('  m keeps your file, versioned again as M; w leaves it scheduled for deletion (D)', 'yellow'));
        }
        if (modal.message) lines.push('', `  ${modal.message}`);
        modal.lines = lines;

        const ext = current ? extensionOf(current.path) : '';
        modal.footer = modal.confirm
            ? hints([modal.confirm.prompt], [['y', 'yes'], ['any other key', 'no']])
            : modal.busy
              ? hints(['resolving…'])
              : hints(
                    [['space', 'mark'], ['a', 'all'], ...(ext ? [['.', `all *${ext}`]] : [])],
                    [['m', 'mine'], ['t', 'theirs'], ['w', 'working']],
                    [['r', 'reload'], ['esc', 'close']]
                );
    }

    function conflictsKey(modal, str, key) {
        if (modal.busy) return;
        if (modal.confirm) {
            const { run } = modal.confirm;
            modal.confirm = null;
            if (str === 'y') run();
            drawConflicts(modal);
            return;
        }
        modal.message = '';
        const page = Math.max(1, (out.rows || 30) - 12);
        const current = modal.items[modal.selected];
        if (key.name === 'escape' || key.name === 'left' || str === 'q' || str === 'h') {
            state.modal = null;
            return;
        } else if (key.name === 'down' || str === 'j') {
            modal.selected++;
        } else if (key.name === 'up' || str === 'k') {
            modal.selected = Math.max(0, modal.selected - 1);
        } else if (key.name === 'pagedown') {
            modal.selected += page;
        } else if (key.name === 'pageup') {
            modal.selected = Math.max(0, modal.selected - page);
        } else if (key.name === 'space' || str === ' ') {
            if (current) {
                if (modal.marks.has(current.path)) modal.marks.delete(current.path);
                else modal.marks.add(current.path);
                modal.selected++;
            }
        } else if (str === 'a') {
            const all = modal.items.every(item => modal.marks.has(item.path));
            modal.marks = new Set(all ? [] : modal.items.map(item => item.path));
        } else if (str === '.' && current) {
            const ext = extensionOf(current.path);
            const same = modal.items.filter(item => extensionOf(item.path) === ext);
            const all = same.every(item => modal.marks.has(item.path));
            for (const item of same) all ? modal.marks.delete(item.path) : modal.marks.add(item.path);
        } else if (str === 'r') {
            loadConflicts(modal);
        } else if (RESOLUTIONS[str] && !modal.loading) {
            askResolve(modal, RESOLUTIONS[str]);
        }
        drawConflicts(modal);
    }

    function askResolve(modal, { choice, what }) {
        const chosen = conflictTargets(modal);
        const able = chosen.filter(item => item.choices.includes(choice));
        if (able.length === 0) {
            modal.message = paint(
                chosen.length ? `${choice} does not apply to ${chosen.length === 1 ? 'this conflict' : 'these conflicts'}; try w` : 'nothing to resolve',
                'yellow'
            );
            return;
        }
        const skipped = chosen.length - able.length;
        const subject = able.length === 1 ? able[0].path : `${able.length} files`;
        // w on an unversioned-but-on-disk file clears the conflict and keeps
        // the D: the next incoming edit conflicts again, a commit deletes it.
        const trapped = choice === 'working' ? able.filter(item => item.keepsMine).length : 0;
        modal.confirm = {
            prompt:
                `resolve ${subject} as ${choice} (${what})?` +
                (skipped ? ` ${skipped} tree conflict(s) skipped.` : '') +
                (trapped ? ` ${trapped} will stay scheduled for deletion (D): m keeps them versioned instead.` : ''),
            run: () => runResolve(modal, able, choice),
        };
    }

    async function runResolve(modal, items, choice) {
        const { row } = modal;
        modal.busy = true;
        drawConflicts(modal);
        render();
        const result = await vcsFor(row.loc)
            .resolve(row.loc, items.map(item => item.path), choice, {
                timeoutSeconds: Math.max(config.options.timeoutSeconds, 300),
            })
            .catch(err => ({ ok: false, message: err.message }));
        modal.busy = false;
        const summary = `${items.length} file${items.length === 1 ? '' : 's'} as ${choice}`;
        modal.message = result.ok ? paint(`resolved ${summary}`, 'green') : paint(`resolve failed: ${result.message}`, 'red');
        row.message = modal.message;
        for (const item of items) modal.marks.delete(item.path);
        await loadConflicts(modal);
        reprobe(row, { policy: { fetch: false } });
    }

    // m / T in the table: resolve the picked files under CONFLICTS (or the
    // one under the cursor) as mine / theirs, without the conflicts panel.
    // Asks first, as the panel does; files the choice can't take (most svn
    // tree conflicts take only w) are left, and the dialog says so.
    async function resolveFromTable(row, choice) {
        const files = filesFor(row);
        if (files.length === 0 || files.some(file => file.section !== 'CONFLICTS')) {
            state.status = paint(`${choice === 'mine' ? 'm' : 'T'} resolves conflicts as ${choice}: put the cursor on a file (or pick some) under CONFLICTS`, 'yellow');
            render();
            return;
        }
        const { loc } = row;
        let items;
        try {
            items = await vcsFor(loc).conflicts(loc, { timeoutSeconds: loc.timeoutSeconds || config.options.timeoutSeconds });
        } catch (err) {
            state.status = paint(`could not list conflicts: ${err.message}`, 'red');
            render();
            return;
        }
        const byPath = new Map(items.map(item => [samePath(item.path), item]));
        const chosen = files.map(file => byPath.get(samePath(file.rel))).filter(Boolean);
        const able = chosen.filter(item => item.choices.includes(choice));
        const left = files.length - able.length;
        if (able.length === 0) {
            state.status = paint(
                chosen.length ? `${choice} does not apply to ${chosen.length === 1 ? 'this conflict' : 'these conflicts'}; x, then w` : 'no longer in conflict; r refreshes',
                'yellow'
            );
            render();
            return;
        }
        const { what } = Object.values(RESOLUTIONS).find(r => r.choice === choice);
        const lines = able.map(item => `  ${item.kind.padEnd(9)} ${item.path}`);
        if (left) {
            lines.push('', paint(`  ${left} left as they are: ${choice} does not apply to them, or they are no longer in conflict (x, then w)`, 'yellow'));
        }
        state.modal = {
            title: `Resolve ${able.length === 1 ? able[0].path : `${able.length} files`} as ${choice}?`,
            lines: [paint(`  ${what}`, 'dim'), '', ...lines],
            scroll: 0,
            footer: hints([['y', `resolve as ${choice}`], ['n / esc', 'cancel']]),
            onConfirm: async () => {
                row.busy = 'resolving…';
                render();
                const result = await vcsFor(loc)
                    .resolve(loc, able.map(item => item.path), choice, {
                        timeoutSeconds: Math.max(config.options.timeoutSeconds, 300),
                    })
                    .catch(err => ({ ok: false, message: err.message }));
                const summary = `${able.length} file${able.length === 1 ? '' : 's'} as ${choice}`;
                row.message = result.ok ? paint(`resolved ${summary}`, 'green') : paint(`resolve failed: ${result.message}`, 'red');
                reprobe(row, { policy: { fetch: false } });
            },
        };
        render();
    }

    // ---- target panel -----------------------------------------------------
    //
    // Pick the current row's merge target from a list: origin's branches for
    // git, ^/trunk or a typed URL for svn. Typing filters; tab switches a git
    // setting between the repo default and this branch only. Saved at once
    // (git config, or dev's config for svn) and the row re-checks.

    async function openTarget(row) {
        if (!row || !row.result || row.result.missing || row.result.error) return;
        const { loc, result } = row;
        const isGit = loc.vcs === 'git';
        const modal = {
            title: `Merge target: ${loc.name}`,
            lines: [],
            scroll: 0,
            footer: '',
            row,
            filter: '',
            selected: 0,
            scope: 'repo',
            branch: isGit && !result.detached ? result.branch : null,
            settings: null,
            branches: [],
            loading: isGit,
            message: '',
        };
        modal.onKey = (str, key) => targetKey(modal, str, key);
        drawTarget(modal);
        state.modal = modal;
        if (!isGit) return;

        const timeoutSeconds = config.options.timeoutSeconds;
        const [settings, branches] = await Promise.all([
            readGitTargets(loc, timeoutSeconds),
            remoteBranches(loc, timeoutSeconds),
        ]);
        Object.assign(modal, { settings, branches, loading: false });
        // Open on the level whose setting is in force.
        if (modal.branch && settings.branches[modal.branch]) modal.scope = 'branch';
        drawTarget(modal);
        render();
    }

    // What the panel's scope holds now: a value, null for unset, or undefined
    // while that is still being read.
    function currentSetting(modal) {
        const { loc } = modal.row;
        if (loc.vcs !== 'git') return loc.target ?? null;
        if (!modal.settings) return undefined;
        const value = modal.scope === 'branch' ? modal.settings.branches[modal.branch] : modal.settings.repo;
        return value ?? null;
    }

    function targetChoices(modal) {
        const { loc } = modal.row;
        const choices = [];
        if (loc.vcs === 'git') {
            const who = modal.scope === 'branch' ? `${modal.branch} is` : 'every branch is';
            choices.push({
                value: null,
                label: 'auto',
                hint: modal.scope === 'branch' ? 'clear: use the repo default' : 'clear: guess from origin/HEAD',
            });
            choices.push({ value: NONE, label: 'none', hint: `${who} an integration line: no UNMERGED` });
            // The branch itself and whatever is set now come first: in a big
            // repo they are otherwise lost among hundreds of feature branches.
            const current = currentSetting(modal);
            const first = [modal.branch, current].filter(name => name && modal.branches.includes(name));
            const ordered = [...new Set([...first, ...modal.branches])];
            for (const name of ordered) {
                choices.push({ value: name, label: name, hint: name === modal.branch ? 'itself: an integration line' : '' });
            }
        } else {
            choices.push({ value: null, label: 'none', hint: 'no UNMERGED (the svn default)' });
            choices.push({ value: '^/trunk', label: '^/trunk', hint: '' });
        }
        const filter = modal.filter.trim();
        if (!filter) return choices;
        const shown = choices.filter(c => c.label.toLowerCase().includes(filter.toLowerCase()));
        // Anything else as typed: an svn URL, or a git branch not fetched yet.
        if (!choices.some(c => c.label === filter)) shown.push({ value: filter, label: filter, hint: 'as typed' });
        return shown;
    }

    function drawTarget(modal) {
        const { loc, result } = modal.row;
        const label = text => paint(text.padEnd(9), 'dim');
        const lines = [label('branch') + result.branch, label('now') + describeTarget(result)];
        if (loc.vcs === 'git') {
            const option = (on, text) => (on ? paint(`[${text}]`, 'bold') : paint(` ${text} `, 'dim'));
            lines.push(
                label('set for') +
                    option(modal.scope === 'repo', 'the repo: every branch') +
                    (modal.branch ? '  ' + option(modal.scope === 'branch', `${modal.branch} only`) : '')
            );
        }
        lines.push('', `  filter: ${modal.filter}${paint('▏', 'cyan')}`, '');
        if (modal.loading) lines.push(paint('  reading branches…', 'dim'));

        const choices = targetChoices(modal);
        modal.selected = Math.max(0, Math.min(modal.selected, choices.length - 1));
        const current = currentSetting(modal);
        const isCurrent = value =>
            current !== undefined &&
            (value === current ||
                (value !== null && current !== null && value.toLowerCase() === NONE && current.toLowerCase() === NONE));
        // The list scrolls itself, keeping the selection in view; the dialog's
        // own scroll stays at the top so the lines above never go.
        const page = Math.max(3, (out.rows || 30) - 1 - 4 - lines.length - 3);
        const first = Math.max(0, Math.min(modal.selected - Math.floor(page / 2), choices.length - page));
        const visible = choices.slice(first, first + page);
        const width = Math.max(4, ...visible.map(c => c.label.length));
        visible.forEach((c, k) => {
            const mark = isCurrent(c.value) ? paint('●', 'green') : ' ';
            const text =
                first + k === modal.selected
                    ? INVERSE + `${c.label.padEnd(width)}  ${c.hint}` + RESET
                    : c.label.padEnd(width) + '  ' + paint(c.hint, 'dim');
            lines.push(` ${mark} ${text}`);
        });
        if (first + page < choices.length) {
            lines.push(paint(`    … ${choices.length - first - page} more; type to filter`, 'dim'));
        }
        if (modal.message) lines.push('', `  ${modal.message}`);
        modal.lines = lines;
        modal.footer = hints(
            ['type to filter'],
            [['↑↓', 'choose'], ['enter', 'set'], ...(loc.vcs === 'git' && modal.branch ? [['tab', 'repo / this branch']] : [])],
            [['esc', 'close']]
        );
    }

    function targetKey(modal, str, key) {
        modal.message = '';
        const choices = targetChoices(modal);
        const page = Math.max(1, (out.rows || 30) - 12);
        if (key.name === 'escape') {
            state.modal = null;
            return;
        } else if (key.name === 'return') {
            if (!modal.loading && choices[modal.selected]) applyTarget(modal, choices[modal.selected]);
        } else if (key.name === 'down') {
            modal.selected++;
        } else if (key.name === 'up') {
            modal.selected = Math.max(0, modal.selected - 1);
        } else if (key.name === 'pagedown') {
            modal.selected += page;
        } else if (key.name === 'pageup') {
            modal.selected = Math.max(0, modal.selected - page);
        } else if (key.name === 'tab') {
            if (modal.row.loc.vcs === 'git' && modal.branch) modal.scope = modal.scope === 'repo' ? 'branch' : 'repo';
        } else if (key.name === 'backspace') {
            modal.filter = modal.filter.slice(0, -1);
            modal.selected = 0;
        } else if (str && !key.ctrl && !key.meta && !/[\x00-\x1f\x7f]/.test(str)) {
            modal.filter += str;
            modal.selected = 0;
        }
        drawTarget(modal);
    }

    async function applyTarget(modal, choice) {
        const { row } = modal;
        const { loc } = row;
        const branch = loc.vcs === 'git' && modal.scope === 'branch' ? modal.branch : null;
        let summary;
        try {
            if (loc.vcs === 'git') {
                await setGitTarget(loc, { branch, value: choice.value });
                summary = choice.value === null ? 'cleared' : choice.value;
            } else {
                const stored = await setSvnTarget(loc, choice.value);
                // The svn probe reads its target from the location.
                loc.target = stored ?? undefined;
                summary = stored || 'none';
            }
        } catch (err) {
            modal.message = paint(err.message, 'red');
            drawTarget(modal);
            render();
            return;
        }
        state.modal = null;
        row.message = paint(`target${branch ? ` for ${branch}` : ''}: ${summary}`, 'green');
        // git answers from what was last fetched; svn has to ask the server
        // again, since its cached count was for the old target.
        reprobe(row, { policy: loc.vcs === 'git' ? { fetch: false } : {} });
    }

    function openExplorer(row) {
        spawn('explorer.exe', [row.loc.path], { detached: true, stdio: 'ignore' })
            .on('error', () => {})
            .unref();
    }

    // Claude Code in the row's working copy, as options.claudeCommand. The table
    // holds this terminal, so it gets a new Windows Terminal tab (in this
    // window, if dev runs in one), or a console window of its own without wt.
    // The tab keeps to dev's environment: the same wt profile (WT_PROFILE_ID),
    // and claude runs inside the same kind of shell -- git bash when MSYSTEM
    // says so, else PowerShell -- which stays open at a prompt after it exits.
    function openClaude(row) {
        const cwd = row.loc.path;
        const claude = config.options.claudeCommand;
        const fail = () => {
            row.message = paint('could not start claude', 'red');
            render();
        };
        const fallback = () => {
            spawn('cmd.exe', ['/d', '/c', 'start', '""', '/d', cwd, ...shellFor(claude)], {
                detached: true,
                stdio: 'ignore',
                windowsHide: true,
            }).on('error', fail).unref();
        };
        const profile = process.env.WT_PROFILE_ID ? ['-p', process.env.WT_PROFILE_ID] : [];
        spawn('wt.exe', ['-w', '0', 'new-tab', ...profile, '-d', cwd, '--title', `claude: ${row.loc.name}`, ...shellFor(claude)], {
            detached: true,
            stdio: 'ignore',
        }).on('error', fallback).unref();
        row.message = paint(`claude opened in ${row.loc.name}`, 'green');
    }

    // A command line running `command` in dev's own kind of shell, left open
    // afterwards. No ';' in it: wt takes that as the end of its subcommand.
    function shellFor(command) {
        if (process.env.MSYSTEM) {
            // Git's bin\bash.exe sets up the MSYS environment as Git Bash does.
            const roots = [
                process.env.EXEPATH,
                process.env.MSYSTEM_PREFIX && path.join(process.env.MSYSTEM_PREFIX, '..', 'bin'),
            ].filter(Boolean);
            const bash = roots.map(dir => path.join(dir, 'bash.exe')).find(file => existsSync(file)) || 'bash.exe';
            return [bash, '-l', '-i', '-c', `${command} || true && exec bash -l -i`];
        }
        const pwsh = spawnSync('where', ['pwsh'], { windowsHide: true }).status === 0 ? 'pwsh' : 'powershell';
        return [pwsh, '-NoLogo', '-NoExit', '-Command', command];
    }

    // The file under the cursor, when it is on an item of DIRTY, UNTRACKED,
    // CONFLICTS or INCOMPLETE: { rel, abs }, else null.
    function fileUnder(row) {
        if (!row || !row.expanded || state.sub < 0) return null;
        const entry = inlineEntries(row, false)[state.sub];
        if (!entry || !entry.file) return null;
        return fileFor(row, entry.section, entry.file);
    }

    // A section item as a file: { rel, abs, section, line, key }.
    function fileFor(row, section, item) {
        const line = strip(item);
        const rel = vcsFor(row.loc).statusPath(line).replace(/[\\/]+$/, '');
        return { rel, abs: path.join(row.loc.path, rel), section, line, key: `${section}\t${rel}` };
    }

    // space on a file picks it (or unpicks it); on a heading, every file in
    // that section. Picks belong to the row, and actions on files -- i,
    // delete, y -- take them in place of the file under the cursor.
    function pick(row, entry) {
        if (!row.picked) row.picked = new Map();
        const part = sectionsFor(row, row.details.data).find(p => p.title === entry.section);
        const files = entry.heading ? (part.items || []).map(item => fileFor(row, entry.section, item)) : [fileFor(row, entry.section, entry.file)];
        const all = files.every(file => row.picked.has(file.key));
        for (const file of files) {
            if (all) row.picked.delete(file.key);
            else row.picked.set(file.key, file);
        }
    }

    // After the details reload, picks of files no longer listed go.
    function prunePicks(row) {
        if (!row.picked || !row.picked.size) return;
        const data = row.details && row.details.data;
        if (!data) return;
        const keep = new Set();
        for (const part of sectionsFor(row, data)) {
            if (part.file && part.items) for (const item of part.items) keep.add(fileFor(row, part.title, item).key);
        }
        for (const key of row.picked.keys()) if (!keep.has(key)) row.picked.delete(key);
    }

    // Files and folders under a directory, without entering links.
    function countBeneath(dir) {
        let files = 0;
        let dirs = 0;
        const walk = d => {
            let entries;
            try {
                entries = readdirSync(d, { withFileTypes: true });
            } catch {
                return;
            }
            for (const entry of entries) {
                if (entry.isDirectory() && !entry.isSymbolicLink()) {
                    dirs++;
                    walk(path.join(d, entry.name));
                } else {
                    files++;
                }
            }
        };
        walk(dir);
        return { files, dirs };
    }

    // The files an action works on: those picked in the row (space on a
    // file), else the one under the cursor.
    function filesFor(row) {
        if (row && row.picked && row.picked.size) return [...row.picked.values()];
        const file = fileUnder(row);
        return file ? [file] : [];
    }

    // For a dialog: the one file, or how many and the first few.
    function naming(files) {
        if (files.length === 1) return files[0].rel;
        const shown = files.slice(0, 3).map(file => file.rel).join(', ');
        return `${files.length} items (${shown}${files.length > 3 ? ', …' : ''})`;
    }

    // Why a file can't be acted on because of links: never through one. A
    // link itself is fine (it loses only the link); nothing seen through one
    // -- svn lists a linked plugin's files as unversioned -- can be touched.
    function throughLink(row, file) {
        const through = linkOnPath(row.loc.path, file.rel);
        return through && path.normalize(through) !== path.normalize(file.rel) ? `${file.rel} is reached through the link ${through}` : null;
    }

    // Runs an action over files one by one: work(file) returns what it did
    // or throws. The row says how it went, then re-reads itself.
    function actOn(row, files, work) {
        return async () => {
            const done = [];
            const failed = [];
            for (const file of files) {
                try {
                    done.push(await work(file));
                } catch (err) {
                    failed.push(`${file.rel}: ${err.message}`);
                }
            }
            row.message = failed.length
                ? paint([...(done.length ? [`${done.length} done`] : []), ...failed].join(' / '), 'red')
                : paint(done.length === 1 ? done[0] : `${done.length} done: ${done.join(' / ')}`, 'green');
            reprobe(row, { policy: { fetch: false } });
        };
    }

    // What deleting an untracked item takes with it, as dialog lines, or
    // { refused } saying why it can't go. A link loses only the link; anything
    // reached through one is refused.
    function describeDeletion(row, file) {
        const refused = throughLink(row, file);
        if (refused) return { refused };
        let what;
        try {
            const stat = lstatSync(file.abs);
            if (isLink(file.abs)) what = `the link only (it points at ${linkTarget(file.abs)}, which is kept)`;
            else if (stat.isDirectory()) {
                const { files: count, dirs } = countBeneath(file.abs);
                what = `a folder: ${count} file${count === 1 ? '' : 's'}, ${dirs} folder${dirs === 1 ? '' : 's'} inside`;
            } else what = `a file, ${stat.size} bytes`;
        } catch {
            return { refused: `${file.rel}: not on disk` };
        }
        const lines = [`  ${file.abs}`, `    ${what}`];
        // A nested working copy is untracked by its parent, but has its own
        // history in it.
        const nested = !isLink(file.abs) && ['.git', '.svn'].find(name => existsSync(path.join(file.abs, name)));
        if (nested) lines.push(paint(`    It is a working copy of its own (${nested}): anything not pushed is lost.`, 'red'));
        return { lines };
    }

    // delete on UNTRACKED items: says what goes, then removes them on y.
    function deleteUntracked(row, files) {
        if (files.length === 0 || files.some(file => file.section !== 'UNTRACKED')) {
            state.status = paint('delete removes untracked files or folders: put the cursor on one (or pick some) under UNTRACKED', 'yellow');
            return;
        }
        const lines = [];
        for (const file of files) {
            const described = describeDeletion(row, file);
            if (described.refused) {
                state.status = paint(`${described.refused}; not deleting anything`, 'red');
                return;
            }
            lines.push(...described.lines);
        }
        state.modal = {
            title: `Delete ${naming(files)}?`,
            lines: [...lines, '', paint('  Deleted outright, not to the Recycle Bin.', 'yellow')],
            scroll: 0,
            footer: hints([['y', 'delete'], ['n / esc', 'cancel']]),
            onConfirm: actOn(row, files, async file => {
                removeSafely(file.abs);
                return `deleted ${file.rel}`;
            }),
        };
    }

    // c on picked files (or the one under the cursor): roll back just those.
    // DIRTY items are reverted -- git to HEAD, svn to BASE -- and UNTRACKED
    // ones deleted, after a dialog listing both. An add is only un-added: its
    // file stays, as untracked. CONFLICTS and INCOMPLETE are refused; x and a
    // pull are what deal with them.
    function cleanFiles(row, files) {
        if (row.busy) return;
        const other = files.find(file => file.section !== 'DIRTY' && file.section !== 'UNTRACKED');
        if (other) {
            const fix = other.section === 'CONFLICTS' ? 'x resolves it' : 'a pull completes it';
            state.status = paint(
                `${other.rel} is under ${other.section} (${fix}); c on files reverts DIRTY ones and deletes UNTRACKED ones`,
                'yellow'
            );
            return;
        }
        const revert = files.filter(file => file.section === 'DIRTY');
        const remove = files.filter(file => file.section === 'UNTRACKED');
        for (const file of revert) {
            const refused = throughLink(row, file);
            if (refused) {
                state.status = paint(`${refused}; not cleaning anything`, 'red');
                return;
            }
        }
        const removeLines = [];
        for (const file of remove) {
            const described = describeDeletion(row, file);
            if (described.refused) {
                state.status = paint(`${described.refused}; not cleaning anything`, 'red');
                return;
            }
            removeLines.push(...described.lines);
        }
        const isGit = row.loc.vcs === 'git';
        const lines = [];
        if (revert.length) {
            lines.push(`  Revert to ${isGit ? 'HEAD (staged and unstaged)' : 'BASE'}:`, ...revert.map(file => `    ${statusLine(file.line, row.loc.vcs)}`));
            const added = isGit ? /^(A|.A|R|C)/ : /^A/;
            if (revert.some(file => added.test(file.line))) {
                lines.push(paint('    Added files are only un-added: they stay on disk, as untracked.', 'dim'));
            }
            if (isGit) lines.push(paint('    The changes are saved under refs/dev-recovery first.', 'dim'));
            lines.push('');
        }
        if (remove.length) {
            lines.push('  Delete:', ...removeLines.map(line => '  ' + line), '', paint('  Deleted outright, not to the Recycle Bin.', 'yellow'));
        }
        state.modal = {
            title: `Clean ${naming(files)} in ${row.loc.name}?`,
            lines,
            scroll: 0,
            footer: hints([['y', 'clean just these'], ['n / esc', 'cancel']]),
            onConfirm: () => runCleanFiles(row, revert, remove),
        };
    }

    async function runCleanFiles(row, revert, remove) {
        row.busy = 'cleaning…';
        render();
        const done = [];
        const notes = [];
        let failed = null;
        if (revert.length) {
            const budget = Math.max(config.options.timeoutSeconds, 300);
            const result = await vcsFor(row.loc)
                .revertFiles(row.loc, revert.map(file => file.line), { timeoutSeconds: budget })
                .catch(err => ({ ok: false, message: err.message }));
            if (result.ok) done.push(`reverted ${revert.length === 1 ? revert[0].rel : `${revert.length} files`}`);
            else failed = `revert failed - ${result.message}`;
            if (result.recovery) notes.push(`discarded changes saved: git -C ${row.loc.display} checkout ${result.recovery} -- <file>`);
        }
        // Deleting goes ahead only if the revert did.
        if (!failed) {
            const gone = [];
            const kept = [];
            for (const file of remove) {
                try {
                    removeSafely(file.abs);
                    gone.push(file.rel);
                } catch (err) {
                    kept.push(`${file.rel}: ${err.code || err.message}`);
                }
            }
            if (gone.length) done.push(`deleted ${gone.length === 1 ? gone[0] : `${gone.length} items`}`);
            if (kept.length) failed = `could not delete ${kept.join(', ')}`;
        }
        row.busy = null;
        if (row.picked) row.picked.clear();
        row.message =
            (failed
                ? paint(`clean: ${[...done, failed].join(' / ')}`, 'red')
                : paint(`clean: ${done.join(', ')}`, 'green')) +
            (notes.length ? '  ' + paint(notes.join('  '), 'dim') : '');
        await reprobe(row, { policy: { fetch: false } });
    }

    // i: stop seeing items, after a dialog saying how. git: untracked items
    // get anchored entries in the root .gitignore, a change to commit. svn
    // never commits anything unless asked: untracked items go into
    // global-ignores (this machine only), with svn:ignore -- shared, and seen
    // by the build machine -- on s; modified tracked files (DLLs the build
    // rewrote) are excluded from this working copy (svn-exclude). Picked
    // files have to be all of one kind.
    function ignoreItems(row, files) {
        const svnRow = row && row.loc.vcs === 'svn';
        const kinds = new Set(files.map(file => file.section));
        const ok = files.length > 0 && kinds.size === 1 && (kinds.has('UNTRACKED') || (svnRow && kinds.has('DIRTY')));
        if (!ok) {
            state.status = paint(
                kinds.size > 1
                    ? 'i works on one kind at a time: pick items under UNTRACKED, or under DIRTY, not both'
                    : svnRow
                      ? 'i ignores items under UNTRACKED, or excludes modified files under DIRTY: put the cursor on one (or pick some)'
                      : 'i ignores untracked files or folders: put the cursor on one (or pick some) under UNTRACKED',
                'yellow'
            );
            return;
        }
        for (const file of files) {
            const refused = throughLink(row, file);
            if (refused) {
                state.status = paint(`${refused}; not ignoring anything`, 'red');
                return;
            }
            try {
                file.isDir = !isLink(file.abs) && lstatSync(file.abs).isDirectory();
            } catch {
                file.isDir = false;
            }
        }
        const title = naming(files);
        const list = files.map(file => `  ${file.abs}`);
        const config = `(global-ignores in ${svn.CONFIG_FILE})`;
        const nameOf = file => path.basename(file.rel);

        if (!svnRow) {
            state.modal = {
                title: `Ignore ${title}?`,
                lines: [
                    ...list,
                    '',
                    '  Adds, to .gitignore at the root:',
                    ...files.map(file => `    /${file.rel.replace(/\\/g, '/')}${file.isDir ? '/' : ''}`),
                    '',
                    paint('  That is a change of its own, to commit.', 'yellow'),
                ],
                scroll: 0,
                footer: hints([['y', 'ignore'], ['n / esc', 'cancel']]),
                onConfirm: actOn(row, files, async file => {
                    const result = await git.ignore(row.loc, file.rel, { isDir: file.isDir });
                    if (!result.ok) throw new Error(result.message);
                    return `ignored ${file.rel}: ${result.entry} in ${result.file}`;
                }),
            };
            return;
        }

        if (kinds.has('DIRTY')) {
            // svn-exclude handles plain modified files; anything else (added,
            // deleted, missing, a folder) is refused here rather than there.
            const odd = files.find(file => file.line[0] !== 'M' || file.isDir);
            if (odd) {
                state.status = paint(`${odd.rel}: only modified tracked files can be excluded (svn status ${odd.line[0].trim() || 'prop-only'})`, 'yellow');
                return;
            }
            const uncovered = [...new Set(files.map(nameOf).filter(name => !svn.globalIgnoreFor(name)))];
            state.modal = {
                title: `Exclude ${title} from this working copy?`,
                lines: [
                    ...list,
                    '',
                    '  svn-exclude takes them out of this working copy\'s bookkeeping and leaves',
                    '  the files on disk as they are. Nothing is committed: the repository, and the',
                    '  build machine committing them, are untouched.',
                    uncovered.length
                        ? `  Also adds ${uncovered.join(', ')} to global-ignores (this machine), so they stay hidden`
                        : '  Already hidden once excluded: global-ignores covers them',
                    `    ${config}`,
                    '',
                    paint('  svn update no longer refreshes them, and svn merge skips them: run', 'yellow'),
                    paint('  svn-exclude restore --all before merging branches here.', 'yellow'),
                ],
                scroll: 0,
                footer: hints([['y', 'exclude'], ['n / esc', 'cancel']]),
                // One svn-exclude run for all of them: it checks every file
                // (a running program holding one, say) before touching any.
                onConfirm: async () => {
                    const result = await svn.exclude(row.loc, files.map(file => file.rel));
                    if (result.ok) {
                        const patterns = [...new Set(files.map(file => svn.addGlobalIgnore(nameOf(file))))];
                        row.message = paint(`excluded ${title} (hidden by ${patterns.join(' ')} in global-ignores)`, 'green');
                    } else {
                        row.message = paint(`not excluded: ${result.message}`, 'red');
                    }
                    reprobe(row, { policy: { fetch: false } });
                },
            };
            return;
        }

        const names = [...new Set(files.map(nameOf))].join(', ');
        const parents = [...new Set(files.map(file => (path.dirname(file.rel) === '.' ? 'the root' : path.dirname(file.rel))))].join(', ');
        state.modal = {
            title: `Ignore ${title}?`,
            lines: [
                ...list,
                '',
                `  y  adds ${names} to global-ignores`,
                `     ${config}`,
                '     This machine only, nothing to commit; it hides those names in every svn',
                '     working copy here.',
                `  s  adds them to svn:ignore on ${parents}: a change to commit.`,
                paint('     svn:ignore is shared: once committed it applies to everyone\'s checkout,', 'red'),
                paint('     the build machine\'s included, whose svn add then skips whatever it', 'red'),
                paint('     matches; a build output it should commit would silently never be.', 'red'),
            ],
            scroll: 0,
            footer: hints([['y', 'global-ignores (local)'], ['s', 'svn:ignore (shared)'], ['n / esc', 'cancel']]),
            onConfirm: actOn(row, files, async file => `ignored ${file.rel}: ${svn.addGlobalIgnore(nameOf(file))} in global-ignores`),
            choices: {
                s: actOn(row, files, async file => {
                    const result = await svn.ignoreShared(row.loc, file.rel);
                    if (!result.ok) throw new Error(result.message);
                    return `ignored ${file.rel}: ${result.entry} in ${result.file} (commit it to share)`;
                }),
            },
        };
    }

    // o on a file: whatever Windows opens it with, as a double-click would. A
    // directory (an untracked one, say) opens in Explorer.
    function openFile(row, file) {
        if (!existsSync(file.abs)) {
            row.message = paint(`${file.rel}: not on disk`, 'red');
            return;
        }
        spawn('explorer.exe', [file.abs], { detached: true, stdio: 'ignore' })
            .on('error', () => {})
            .unref();
    }

    // The row's files a diff can step through with [ and ], in list order:
    // the items under INCOMPLETE, CONFLICTS, DIRTY and UNTRACKED, each once
    // (git lists a conflicted file under DIRTY too), less directories.
    function diffableFiles(row) {
        const data = row.details && row.details.data;
        if (!data) return [];
        const seen = new Set();
        const files = [];
        for (const part of sectionsFor(row, data)) {
            if (!part.file || !part.items) continue;
            for (const item of part.items) {
                const file = fileFor(row, part.title, item);
                if (seen.has(file.rel)) continue;
                seen.add(file.rel);
                if (existsSync(file.abs) && statSync(file.abs).isDirectory()) continue;
                files.push(file);
            }
        }
        return files;
    }

    // Puts the table cursor on `file`, opening its section, so closing a diff
    // stepped to another file leaves the cursor on that one.
    function cursorTo(row, file) {
        const i = visibleRows().indexOf(row);
        if (i < 0 || !row.expanded) return;
        row.open.add(file.section);
        const j = inlineEntries(row, false).findIndex(
            entry => entry.file && entry.section === file.section && fileFor(row, entry.section, entry.file).rel === file.rel
        );
        if (j >= 0) {
            state.cursor = i;
            state.sub = j;
        }
    }

    // d on a file: the diff read here, full screen -- HEAD (git) or BASE
    // (svn) against the working file, with a gutter of line numbers; side by
    // side on a wide screen (v switches). Scrolls like any dialog; n / N jump
    // between changes, ] / [ between the row's files, D hands it to VS Code.
    function showDiff(row, file) {
        if (existsSync(file.abs) && statSync(file.abs).isDirectory()) {
            row.message = paint(`${file.rel}: a directory; o opens it`, 'yellow');
            return;
        }
        const label = row.loc.vcs === 'git' ? 'HEAD' : 'BASE';
        const pageFor = height => Math.max(1, height - 4);
        const modal = { title: '', lines: [], scroll: 0, hunks: [], footer: '', file, files: [], text: null, error: null, split: null, about: '' };
        // Laid out again when the width, the view or the file changes.
        let laidFor = null;
        modal.layout = (width, height) => {
            const split = modal.split ?? width >= SPLIT_MIN_WIDTH;
            const files = modal.files;
            const at = files.findIndex(f => f.rel === modal.file.rel);
            const position = files.length > 1 && at >= 0 ? paint(`  file ${at + 1} of ${files.length}`, 'dim') : '';
            const key = `${width}:${split}`;
            if (modal.error) {
                modal.lines = [paint(`  no diff: ${modal.error}`, 'red')];
                modal.about = '';
            } else if (modal.text === null) {
                modal.lines = [paint('  diffing…', 'dim')];
                modal.about = '';
            } else if (laidFor !== key) {
                // Stay on the change being read when the view changes.
                const hunk = modal.hunks.filter(line => line <= modal.scroll).length - 1;
                laidFor = key;
                const view = layout(modal.text, width, { split });
                modal.lines = view.lines.length ? view.lines : [paint('  no differences', 'dim')];
                modal.hunks = view.hunks;
                if (hunk >= 0) modal.scroll = view.hunks[hunk] ?? 0;
                const counts = view.added || view.removed
                    ? `  ${paint(`+${view.added}`, 'green')} ${paint(`-${view.removed}`, 'red')}`
                    : '';
                modal.about = `  ${paint(`${label} → working copy`, 'dim')}${counts}`;
            }
            modal.title = `${row.loc.name}: ${modal.file.rel}${modal.about}${position}`;
            modal.footer = hints([
                ['↑↓ PgUp PgDn', 'scroll'],
                ['n N', 'next / previous change'],
                ...(files.length > 1 ? [['] [', 'next / previous file']] : []),
                ['v', split ? 'unified' : 'side by side'],
                ['D', 'VS Code'],
                ['esc', 'close'],
            ]);
            modal.scroll = Math.max(0, Math.min(modal.scroll, modal.lines.length - pageFor(height)));
        };
        // Reads `target`'s diff into the dialog; a later load supersedes it.
        const load = async target => {
            const token = {};
            // The files to step through, as the list stands now.
            Object.assign(modal, { token, file: target, files: diffableFiles(row), text: null, error: null, scroll: 0, hunks: [] });
            laidFor = null;
            render();
            let text = null;
            let error = null;
            try {
                text = await fileDiff(row.loc, target.rel, target.abs);
            } catch (err) {
                error = err.message;
            }
            if (modal.token !== token) return;
            Object.assign(modal, { text: text ?? '', error });
            render();
        };
        modal.onKey = (str, key) => {
            const page = pageFor((out.rows || 30) - 1);
            const last = Math.max(0, modal.lines.length - page);
            const to = n => (modal.scroll = Math.max(0, Math.min(last, n)));
            const name = key.name === 'space' ? ' ' : str || key.name;
            if (key.name === 'escape' || key.name === 'left' || name === 'q' || name === 'h') state.modal = null;
            else if (key.name === 'down' || name === 'j') to(modal.scroll + 1);
            else if (key.name === 'up' || name === 'k') to(modal.scroll - 1);
            else if (key.name === 'pagedown' || name === ' ') to(modal.scroll + page);
            else if (key.name === 'pageup' || name === 'b') to(modal.scroll - page);
            else if (key.name === 'home' || name === 'g') to(0);
            else if (key.name === 'end' || name === 'G') to(last);
            else if (name === 'n') {
                const next = modal.hunks.find(at => at > modal.scroll);
                if (next !== undefined) to(next);
            } else if (name === 'N' || name === 'p') {
                const prev = modal.hunks.filter(at => at < modal.scroll).pop();
                to(prev ?? 0);
            } else if (name === ']' || name === '[') {
                const files = modal.files;
                if (files.length === 0) return;
                const at = files.findIndex(f => f.rel === modal.file.rel);
                const next = name === ']' ? (at + 1) % files.length : (at <= 0 ? files.length : at) - 1;
                if (files[next].rel === modal.file.rel) return;
                cursorTo(row, files[next]);
                load(files[next]);
            } else if (name === 'v') {
                modal.split = !(modal.split ?? (out.columns || 120) >= SPLIT_MIN_WIDTH);
            } else if (name === 'D') diffInCode(row, modal.file);
        };
        state.modal = modal;
        load(file);
    }

    // D on a file (or in the diff view): VS Code's diff view, the committed copy (HEAD for git,
    // BASE for svn) on the left and the working file on the right. The
    // committed copy goes to a temp file named like the original so VS Code
    // picks the same highlighting; an added or deleted file diffs against an
    // empty one.
    async function diffInCode(row, file) {
        if (existsSync(file.abs) && statSync(file.abs).isDirectory()) {
            row.message = paint(`${file.rel}: a directory; o opens it`, 'yellow');
            render();
            return;
        }
        const committed = await vcsFor(row.loc).base(row.loc, file.rel.replace(/\\/g, '/'));
        const dir = mkdtempSync(path.join(os.tmpdir(), 'dev-diff-'));
        const { name, ext } = path.parse(file.rel);
        const label = row.loc.vcs === 'git' ? 'HEAD' : 'BASE';
        const left = path.join(dir, `${name}.${label}${ext}`);
        writeFileSync(left, committed);
        let right = file.abs;
        if (!existsSync(right)) {
            right = path.join(dir, `${name}.deleted${ext}`);
            writeFileSync(right, '');
        }
        // code is a .cmd, so it has to go through cmd; quote each path.
        const quote = p => `"${p}"`;
        spawn('cmd.exe', ['/d', '/s', '/c', `"code --diff ${quote(left)} ${quote(right)}"`], {
            detached: true,
            stdio: 'ignore',
            windowsHide: true,
            windowsVerbatimArguments: true,
        })
            .on('error', () => {
                row.message = paint('could not start VS Code (code)', 'red');
                render();
            })
            .unref();
    }

    // ---- keys --------------------------------------------------------------

    function onModalKey(str, key) {
        const modal = state.modal;
        // A dialog with its own keys (the roots panel) handles them itself.
        if (modal.onKey) {
            modal.onKey(str, key);
            render();
            return;
        }
        const page = Math.max(1, (out.rows || 30) - 1 - 4);
        const maxScroll = Math.max(0, modal.lines.length - page);
        if (key.name === 'escape' || key.name === 'left' || str === 'h' || str === 'n' || str === 'q') {
            state.modal = null;
        } else if ((str === 'u' || str === 'i') && modal.onToggle) {
            modal.onToggle(str);
        } else if (modal.choices && modal.choices[str]) {
            // A dialog offering more than y: each extra key confirms its own way.
            const choose = modal.choices[str];
            state.modal = null;
            choose();
        } else if (str === 'y' && modal.onConfirm) {
            const confirm = modal.onConfirm;
            state.modal = null;
            confirm();
        } else if (key.name === 'down' || str === 'j') {
            modal.scroll = Math.min(maxScroll, modal.scroll + 1);
        } else if (key.name === 'up' || str === 'k') {
            modal.scroll = Math.max(0, modal.scroll - 1);
        } else if (key.name === 'pagedown' || str === ' ') {
            modal.scroll = Math.min(maxScroll, modal.scroll + page);
        } else if (key.name === 'pageup') {
            modal.scroll = Math.max(0, modal.scroll - page);
        }
        render();
    }

    function onKey(str, key = {}) {
        if (closed) return;
        if (key.ctrl && key.name === 'c') return quit();
        if (state.modal) return onModalKey(str, key);
        // Only a y straight after a copy flips the style.
        const lastCopy = state.lastCopy;
        state.lastCopy = null;

        const shown = visibleRows();
        const page = Math.max(1, tableHeightFor(out.rows || 30) - 1);
        // Move by `delta` positions through rows and expanded lines alike.
        const step = delta => {
            const all = positions(shown);
            if (all.length === 0) return;
            const at = all.findIndex(([i, j]) => i === state.cursor && j === state.sub);
            const [i, j] = all[Math.max(0, Math.min(all.length - 1, (at < 0 ? 0 : at) + delta))];
            state.cursor = i;
            state.sub = j;
        };
        const toRow = i => {
            state.cursor = Math.max(0, Math.min(shown.length - 1, i));
            state.sub = -1;
        };
        const row = shown[state.cursor];

        switch (key.name === 'space' ? ' ' : str || key.name) {
            case 'q':
                return quit();
            case 'j':
                step(1);
                break;
            case 'k':
                step(-1);
                break;
            case ' ': {
                // In an expansion: pick the file (or a heading's files) and
                // move on down. On the row itself: mark it, as before.
                const entry = row && row.expanded && state.sub >= 0 ? inlineEntries(row, false)[state.sub] : null;
                const section = entry && entry.section && row.details && row.details.data
                    ? sectionsFor(row, row.details.data).find(p => p.title === entry.section)
                    : null;
                if (section && section.file && (entry.file || entry.heading)) {
                    pick(row, entry);
                    step(1);
                } else if (entry) {
                    state.status = paint('space picks files: put the cursor on one under DIRTY, UNTRACKED, CONFLICTS or INCOMPLETE', 'yellow');
                } else {
                    if (row) row.marked = !row.marked;
                    toRow(state.cursor + 1);
                }
                break;
            }
            case 'a': {
                const all = shown.every(r => r.marked);
                for (const r of shown) r.marked = !all;
                break;
            }
            case 'p':
                pull(targets());
                break;
            case 'c': {
                // Picked files, or the file under the cursor, clean on their
                // own; otherwise the marked rows, or this one, clean whole.
                const files = filesFor(row);
                if (files.length) cleanFiles(row, files);
                else clean(targets());
                break;
            }
            case 'r':
                refresh(targets());
                break;
            case 'R':
                refresh(rows.filter(r => !r.busy));
                break;
            case 'o': {
                const file = fileUnder(row);
                if (file) openFile(row, file);
                else if (row) openExplorer(row);
                break;
            }
            case 'y':
                copyPath(row, filesFor(row), lastCopy);
                break;
            case 's':
                openRoots();
                break;
            case 'v':
                openColumns();
                break;
            case 't':
                openTarget(row);
                break;
            case 'x':
                openConflicts(row);
                break;
            case 'm':
                if (row) resolveFromTable(row, 'mine');
                break;
            case 'T':
                if (row) resolveFromTable(row, 'theirs');
                break;
            case 'l':
                if (row) expand(row);
                break;
            case 'h':
                back(row);
                break;
            case 'e': {
                // Toggle as a group: collapse all if any are open.
                const open = rows.filter(r => r.expanded);
                if (open.length) open.forEach(collapse);
                else shown.filter(r => r.result && isInteresting(r.result)).forEach(expand);
                break;
            }
            case 'd':
            case 'D': {
                const file = fileUnder(row);
                if (file) (str === 'D' ? diffInCode : showDiff)(row, file);
                else state.status = paint(`${str} diffs a file: expand a row (→) and put the cursor on one`, 'yellow');
                break;
            }
            case 'w':
                if (row) openTortoise(row);
                break;
            case 'i':
                ignoreItems(row, filesFor(row));
                break;
            case 'f':
                state.dirtyOnly = !state.dirtyOnly;
                toRow(0);
                break;
            case '?':
                state.modal = {
                    title: 'Keys',
                    lines: KEYS.map(([k, what]) => `  ${paint(k.padEnd(20), 'bold')}${what}`),
                    scroll: 0,
                    footer: hints([['esc', 'close']]),
                    onConfirm: null,
                };
                break;
            default:
                switch (key.name) {
                    case 'down':
                        step(1);
                        break;
                    case 'up':
                        step(-1);
                        break;
                    case 'pagedown':
                        step(page);
                        break;
                    case 'pageup':
                        step(-page);
                        break;
                    case 'home':
                        toRow(0);
                        break;
                    case 'end':
                        step(Infinity);
                        break;
                    case 'right':
                        if (row) expand(row);
                        break;
                    case 'left':
                        back(row);
                        break;
                    case 'return':
                        if (row) openClaude(row);
                        break;
                    case 'escape':
                        for (const r of rows) {
                            r.marked = false;
                            r.picked = null;
                        }
                        break;
                    case 'delete':
                        deleteUntracked(row, filesFor(row));
                        break;
                    default:
                        return;
                }
        }
        render();
    }

    // ---- run --------------------------------------------------------------

    readline.emitKeypressEvents(process.stdin);
    process.stdin.on('keypress', onKey);
    out.on('resize', render);
    // Never leave the terminal in raw mode on the alternate screen.
    process.on('exit', () => {
        if (!closed) leave();
    });

    enter();
    render();

    // First run, or every root removed: ask for one straight away.
    if (askForRoot) {
        openRoots();
        state.modal.mode = 'add';
        state.modal.intro = paint(
            'No roots configured, so nothing to scan. Add a directory holding working copies, e.g. D:\\src',
            'yellow'
        );
        drawRoots(state.modal);
        render();
    }

    // Initial load: the same fetch policy as the plain table (--refresh,
    // --no-fetch and the TTL all apply). Live refresh starts once it is done.
    probeRows(rows).then(startLive);

    await done;
    // Probes still in flight would keep node alive until they time out.
    process.exit(process.exitCode || 0);
}
