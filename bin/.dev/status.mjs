// dev status -- one row per configured working copy.
import { existsSync } from 'node:fs';
import { parseArgs } from './args.mjs';
import { loadConfig, selectLocations, NO_ROOTS_HELP } from './config.mjs';
import { runPool } from './pool.mjs';
import { renderTable, paint } from './table.mjs';
import { run, lines } from './exec.mjs';
import { loadCache, saveCache } from './cache.mjs';
import * as gitVcs from './git.mjs';
import * as svnVcs from './svn.mjs';
import { accessFor, keyLabel, displayUrl } from './ssh.mjs';

const SPEC = {
    'no-fetch': { type: 'bool' },
    refresh: { type: 'bool' },
    dirty: { type: 'bool' },
    json: { type: 'bool' },
    mr: { type: 'bool' },
    plain: { type: 'bool' },
};

// Optional merge-request annotation, from whatever command options.mrCommand
// names -- dev knows nothing about any particular host. The command is an argv
// array run in the working copy, with {branch} replaced by the branch name. It
// prints the branch's open MR, if any; the first word of the first line is its
// number (`#42` or `42`). Empty output means none; a failure leaves no note.
// It is started directly, not through a shell, so name an executable: a bash
// script goes through its interpreter. With GitHub's CLI:
//   ["gh", "pr", "list", "--head", "{branch}", "--json", "number", "--jq", ".[].number"]
async function openMergeRequest(loc, branch, command, timeoutSeconds) {
    const [cmd, ...args] = command.map(part => part.replaceAll('{branch}', branch));
    const result = await run(cmd, args, { cwd: loc.path, timeoutSeconds });
    if (!result.ok) return null;
    const first = (lines(result.stdout)[0] || '').trim().split(/\s+/)[0];
    const match = first.match(/^#?(\d+)$/);
    return match ? `MR #${match[1]}` : 'no open MR';
}

const MR_HELP = `--mr needs a command that finds a branch's open merge request. Set options.mrCommand
in the config, an argv array with {branch} for the branch name, e.g.:
  "mrCommand": ["gh", "pr", "list", "--head", "{branch}", "--json", "number", "--jq", ".[].number"]`;

// Short repository name for the table; --json carries the full URL.
// Some hosts' URLs end in <space>.<repo>, and svn ones prefix it with the
// percent-encoded organisation: .../svn/acme%5EAcme.Game -> Acme.Game.
export function repoName(url) {
    if (!url) return null;
    let last = url.replace(/[\\/]+$/, '').split(/[\\/:]/).pop() || url;
    try {
        last = decodeURIComponent(last);
    } catch {
        // leave a malformed escape as it is
    }
    return last.replace(/\.git$/, '').replace(/^[^^]*\^/, '');
}

function num(value, colour) {
    if (value === null || value === undefined) return { text: '-', colour: 'dim' };
    if (value === 0) return { text: '0', colour: 'dim' };
    return { text: String(value), colour };
}

// The table's columns, shared with the interactive view. toRow() builds every
// one, in this order; visibleColumns() says which are shown, and where.
export const COLUMNS = [
    { name: 'PATH', about: 'working-copy root', locked: true },
    { name: 'VCS', about: 'git or svn' },
    { name: 'REPO', about: 'short repository name' },
    { name: 'KEY', about: 'ssh key the remote is reached with, or https' },
    { name: 'URL', about: 'remote URL' },
    { name: 'BRANCH', about: 'branch checked out (svn: path in the repo)' },
    { name: 'TARGET', about: 'what UNMERGED counts against' },
    { name: 'DIRTY', about: 'tracked changes: what clean reverts' },
    { name: 'UNTRACKED', about: 'untracked / unversioned files' },
    { name: 'AHEAD', about: 'commits not pushed' },
    { name: 'BEHIND', about: 'commits / revisions not pulled' },
    { name: 'UNMERGED', about: 'pushed but not merged into TARGET' },
    { name: 'NOTES', about: 'warnings and progress', locked: true },
];
export const HEADERS = COLUMNS.map(column => column.name);

// The columns to show, in order, from options.columns: the names between PATH
// and NOTES, which always stay first and last -- one says which row it is, the
// other why it needs attention and how a pull is getting on. Unset means all
// of them; unknown names are dropped, so a stale config cannot break the view.
export function visibleColumns(options = {}) {
    const movable = COLUMNS.filter(column => !column.locked).map(column => column.name);
    const chosen = Array.isArray(options.columns)
        ? [...new Set(options.columns.map(name => String(name).toUpperCase()))].filter(name => movable.includes(name))
        : movable;
    return ['PATH', ...chosen, 'NOTES'];
}

// A full row cut down to `columns`, in their order.
export function project(cells, columns) {
    return columns.map(name => cells[HEADERS.indexOf(name)]);
}

// DIRTY counts tracked changes -- what a plain `dev clean` reverts. UNTRACKED
// is everything unversioned and not ignored -- what `clean --untracked` removes.
function trackedCount(result) {
    return result.dirty ? result.dirty.tracked : null;
}

function untrackedCount(result) {
    return result.dirty ? result.dirty.untracked : null;
}

// What UNMERGED counts against, or '-' when nothing is: none set, `none`, or
// the branch itself all leave UNMERGED blank, and NOTES says "no target" for
// the one that wants attention. A guess from origin/HEAD is dim, with a `?`.
function targetCell(result, colour) {
    if (!result.target || result.target === result.branch) return { text: '-', colour: 'dim' };
    if (result.targetSource === 'origin/HEAD') return { text: `${result.target}?`, colour: 'dim' };
    return colour ? { text: result.target, colour } : result.target;
}

// KEY: the ssh key the remote is reached with (see ssh.mjs), or the transport
// when no key is involved (`https`, dim). Red when it is the reason a fetch
// failed, or when there is no key to offer at all.
function keyCell(result, colour) {
    const label = keyLabel(result.access);
    if (!label) return { text: '-', colour: 'dim' };
    const ssh = result.access.transport === 'ssh';
    if (label.startsWith('!') || label === 'no key') return { text: label.replace(/^!/, ''), colour: 'red' };
    if (ssh && (result.notes || []).some(n => n.startsWith('!fetch failed'))) return { text: label, colour: 'red' };
    if (!ssh) return { text: label, colour: 'dim' };
    return colour ? { text: label, colour } : label;
}

export function toRow(loc, result) {
    const dash = { text: '-', colour: 'dim' };
    if (result.missing) {
        return [loc.display, loc.vcs, dash, dash, dash, dash, dash, dash, dash, dash, dash, dash, { text: 'unmounted', colour: 'dim' }];
    }
    if (result.error) {
        return [loc.display, loc.vcs, '-', '-', '-', '-', '-', '-', '-', '-', '-', '-', { text: result.error, colour: 'red' }];
    }

    const notes = [...(result.notes || [])];
    if (result.mrNote) notes.push(result.mrNote);

    const warned = notes.some(n => n.startsWith('!'));
    const noteColour = warned ? 'red' : 'dim';
    const repo = repoName(result.repoUrl) || '-';
    const url = displayUrl(result.repoUrl) || '-';
    const untracked = untrackedCount(result);

    // Nothing to do here: the whole row goes green. A blank count ('-') does not
    // spoil it -- svn never has an AHEAD and most branches have no UNMERGED --
    // but a warning does, since a failed fetch means the zeros may be stale.
    // Untracked files do not spoil it either: on an svn checkout they are
    // nearly always build output. The count keeps its own colour, though, since
    // in a git repo an untracked file may be new work never added.
    const counts = [trackedCount(result), result.ahead, result.behind, result.unmerged];
    if (!warned && counts.every(n => !n)) {
        const green = n => ({ text: n === null ? '-' : String(n), colour: 'green' });
        return [
            ...[loc.display, loc.vcs, repo].map(text => ({ text, colour: 'green' })),
            keyCell(result, 'green'),
            ...[url, result.branch].map(text => ({ text, colour: 'green' })),
            targetCell(result, 'green'),
            green(counts[0]),
            untracked ? num(untracked, 'yellow') : green(untracked),
            ...counts.slice(1).map(green),
            { text: notes.join(', '), colour: 'green' },
        ];
    }

    return [
        loc.display,
        loc.vcs,
        repo === '-' ? { text: repo, colour: 'dim' } : repo,
        keyCell(result),
        url === '-' ? { text: url, colour: 'dim' } : url,
        result.branch,
        targetCell(result),
        num(counts[0], 'red'),
        num(untracked, 'yellow'),
        num(result.ahead, 'yellow'),
        num(result.behind, 'cyan'),
        num(result.unmerged, 'yellow'),
        { text: notes.join(', '), colour: noteColour },
    ];
}

// Footer note saying how old the network data is when any of it predates this
// run -- the table itself does not distinguish fetched rows from cached ones.
function freshness(paired, started, policy) {
    const reused = paired
        .map(entry => entry.result.fetchedAt)
        .filter(at => at && at < started);
    if (reused.length === 0) return '';
    const minutes = Math.round((started - Math.min(...reused)) / 60000);
    const age = minutes < 1 ? '<1m' : minutes < 120 ? `${minutes}m` : `${Math.round(minutes / 60)}h`;
    const how = policy.fetch ? 'cached' : 'cached, --no-fetch';
    return `\n${reused.length} from last fetch (${how}, oldest ${age}); --refresh to fetch all`;
}

// Notes that only inform: "no target" (UNMERGED simply has nothing to count
// against) and svn's "r42872 of r42941" (the repository's head, which on a
// branch nobody committed to since says nothing -- BEHIND is the real count).
// A row with only these is drawn green, so it must not be counted either.
const INFORMATIONAL_NOTE = /^(no target|r\d+ of r\d+)$/;

export function isInteresting(result) {
    if (result.missing || result.error) return true;
    // Untracked files alone do not count; see toRow().
    return (
        (trackedCount(result) || 0) > 0 ||
        (result.ahead || 0) > 0 ||
        (result.behind || 0) > 0 ||
        (result.unmerged || 0) > 0 ||
        (result.notes || []).some(note => !INFORMATIONAL_NOTE.test(note))
    );
}

// Probe one location, updating `cache` in place. Shared by the plain table and
// the interactive view.
export async function probeLocation(loc, { config, cache, policy, mr = false }) {
    if (!existsSync(loc.path)) return { missing: true };

    const vcs = loc.vcs === 'git' ? gitVcs : svnVcs;
    // A location may need longer than the global default -- a repo
    // with a 2 GB .git can take ~2 minutes over a catch-up fetch.
    const budget = loc.timeoutSeconds || config.options.timeoutSeconds;
    const result = await vcs.probe(loc, {
        policy,
        cached: cache[loc.key],
        timeoutSeconds: budget,
    });
    if (result.cacheEntry) cache[loc.key] = result.cacheEntry;
    delete result.cacheEntry;

    // How the remote is reached, and with which key. svn's ssh tunnel is
    // $SVN_SSH, else plain ssh.
    if (!result.error && result.repoUrl) {
        const sshCommand = result.sshCommand || (loc.vcs === 'svn' && process.env.SVN_SSH) || 'ssh';
        result.access = await accessFor(result.repoUrl, { sshCommand, timeoutSeconds: Math.min(budget, 10) });
    }

    const command = config.options.mrCommand;
    if (mr && command && loc.vcs === 'git' && !result.error && result.branch && !result.detached) {
        const note = await openMergeRequest(loc, result.branch, command, budget);
        if (note) result.mrNote = note;
    }
    return result;
}

// runPool captures a thrown probe as { error: Error }; flatten it for display.
export function settle(result) {
    if (result && result.error instanceof Error) return { error: result.error.message };
    return result || { error: 'no result' };
}

// git first, then svn, each by path.
export function groupByVcs(locations) {
    const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
    return [...locations].sort(
        (a, b) => order(a.vcs, b.vcs) || order(a.path.toLowerCase(), b.path.toLowerCase())
    );
}

export function fetchPolicy(config, flags) {
    return {
        fetch: !flags['no-fetch'],
        refresh: Boolean(flags.refresh),
        ttlMs: config.options.fetchTtlMinutes * 60 * 1000,
    };
}

export default async function status(argv) {
    const { flags, positional } = parseArgs(argv, SPEC);
    const interactive = !flags.plain && !flags.json && process.stdout.isTTY && process.stdin.isTTY;
    const config = await loadConfig({ allowEmpty: interactive });
    if (flags.mr && !config.options.mrCommand) throw new Error(MR_HELP);

    // Nothing to scan. In a terminal the view asks for a root; otherwise
    // there is no one to ask. A config from before roots existed lists its
    // working copies under `locations` instead, and that is not "nothing".
    const noRoots = (config.roots || []).length === 0 && config.locations.length === 0;
    if (noRoots && !interactive) throw new Error(`No roots are configured.\n${NO_ROOTS_HELP}`);

    const locations = groupByVcs(selectLocations(config, positional));
    const policy = fetchPolicy(config, flags);
    const cache = await loadCache();

    if (interactive) {
        const { default: tui } = await import('./tui.mjs');
        return tui({ config, locations, cache, policy, flags, names: positional, askForRoot: noRoots });
    }

    const started = Date.now();
    if (policy.fetch && !flags.json && process.stdout.isTTY) {
        process.stderr.write(`checking ${locations.length} locations...\n`);
    }

    const results = await runPool(
        locations,
        loc => probeLocation(loc, { config, cache, policy, mr: flags.mr }),
        { concurrency: config.options.concurrency }
    );

    await saveCache(cache);

    const paired = locations.map((loc, i) => ({ loc, result: settle(results[i]) }));

    if (flags.json) {
        console.log(JSON.stringify(
            paired.map(({ loc, result }) => ({
                name: loc.name,
                path: loc.path,
                vcs: loc.vcs,
                ...result,
            })),
            null,
            2
        ));
        return;
    }

    const shown = flags.dirty ? paired.filter(entry => isInteresting(entry.result)) : paired;

    if (shown.length === 0) {
        console.log('Everything clean.');
        return;
    }

    const columns = visibleColumns(config.options);
    console.log(
        renderTable(
            columns,
            shown.flatMap(({ loc, result }, i) => {
                const row = project(toRow(loc, result), columns);
                // A blank line between the git group and the svn group.
                return i > 0 && shown[i - 1].loc.vcs !== loc.vcs ? [[], row] : [row];
            })
        )
    );

    const needsAttention = paired.filter(entry => isInteresting(entry.result)).length;
    const elapsed = ((Date.now() - started) / 1000).toFixed(1);
    console.log(
        paint(
            `\n${paired.length} locations, ${needsAttention} needing attention  (${elapsed}s)` +
                freshness(paired, started, policy),
            'dim'
        )
    );
}
