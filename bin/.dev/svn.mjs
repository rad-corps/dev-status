// svn probes and pristine-clean for one location.
//
// Two deliberate differences from git:
//
//  * There is no local-commit stage, so the "unpushed" column is always blank.
//  * "Pushed but not merged" is measured with `svn log -q --stop-on-copy`, not
//    `svn mergeinfo`. mergeinfo is unusable here: trunk carries no reciprocal
//    mergeinfo, so `--show-revs eligible` reports the entire inherited trunk
//    history -- 4012 revisions for DEMO_AFAC_26, against the 5 revisions
//    actually committed on that branch.
import os from 'node:os';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { writeFile, unlink } from 'node:fs/promises';
import { existsSync, statSync, readFileSync, writeFileSync, mkdirSync, mkdtempSync, copyFileSync, rmSync, openSync, closeSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { run, runOut, stream, lines } from './exec.mjs';
import { isFresh } from './cache.mjs';
import { linkOnPath, linksBeneath, linkTarget, removeSafely } from './links.mjs';

function svn(loc, args, options = {}) {
    return run('svn', args, { cwd: loc.path, ...options });
}

async function svnOut(loc, args, options = {}) {
    return runOut('svn', args, { cwd: loc.path, ...options });
}

function infoItem(loc, item, timeoutSeconds) {
    return svnOut(loc, ['info', '--show-item', item], { timeoutSeconds });
}

// `!` means missing for a file but "incomplete" for a directory that is still
// there: an update or checkout was cut off before it finished. Nothing in it is
// a local change -- revert cannot touch it, only another update completes it --
// so it is kept out of the dirty counts and reported on its own.
export function isIncomplete(root, statusLine) {
    return statusLine[0] === '!' && existsSync(path.join(root, statusLine.slice(8)));
}

// A status line that is an entry, not a header: externals add "Performing
// status on external item", changelists "--- Changelist 'name':", tree
// conflicts an indented "> local ..." description, and any conflict a closing
// "Summary of conflicts:" with indented counts. Real entries have the path at
// column 8.
const NOT_ENTRY = /^(Performing status|--- Changelist|Summary of conflicts|\s+>|  [A-Z][a-z-]* conflicts: )/;
function isEntry(line) {
    return line.length >= 9 && !NOT_ENTRY.test(line);
}

// The kind of conflict on a status line, or null: text in the first column,
// properties in the second, tree in the seventh.
function conflictKind(line) {
    if (!isEntry(line)) return null;
    if (line[6] === 'C') return 'tree';
    if (line[0] === 'C') return 'text';
    if (line[1] === 'C') return 'property';
    return null;
}

function countStatus(statusText, root) {
    const counts = { modified: 0, untracked: 0, missing: 0, incomplete: 0, conflicts: 0 };
    for (const line of lines(statusText)) {
        if (!isEntry(line)) continue;
        if (conflictKind(line)) counts.conflicts++;
        const code = line[0];
        const props = line[1];
        if (code === '?') counts.untracked++;
        else if (isIncomplete(root, line)) counts.incomplete++;
        else if (code === '!') counts.missing++;
        else if ((code !== ' ' && code !== 'I' && code !== 'X') || (props && props !== ' ')) counts.modified++;
    }
    counts.tracked = counts.modified + counts.missing;
    counts.total = counts.tracked + counts.untracked;
    return counts;
}

function countRevisions(log) {
    return log === null ? null : lines(log).filter(line => /^r\d+/.test(line)).length;
}

// The server half of the probe: three independent queries, run together.
//
// Behind is counted in REVISIONS, not files, so the column means the same thing
// as it does for git. `svn status -u` might report 1700 out-of-date files
// where the honest answer is 272 revisions. The log is requested
// alongside HEAD rather than after it; when the working copy is already at HEAD
// the range is invalid and the log fails, which is fine -- behind is then 0.
//
// Only feature/maintenance branches have a meaningful "not yet in trunk" count.
async function queryServer(loc, { revision, url, isBranch }, timeoutSeconds) {
    const [head, log, branchLog] = await Promise.all([
        svnOut(loc, ['info', '-r', 'HEAD', '--show-item', 'revision'], { timeoutSeconds }),
        svnOut(loc, ['log', '-q', '-r', `${revision + 1}:HEAD`, '.'], { timeoutSeconds }),
        isBranch
            ? svnOut(loc, ['log', '-q', '--stop-on-copy', url], { timeoutSeconds })
            : Promise.resolve(null),
    ]);
    if (head === null) return null;

    const headRevision = Number(head);
    return {
        at: Date.now(),
        revision,
        url,
        isBranch,
        headRevision,
        behind: headRevision > revision ? countRevisions(log) : 0,
        unmerged: isBranch ? countRevisions(branchLog) : null,
    };
}

export async function probe(loc, options = {}) {
    const { policy = { fetch: true }, cached = null, timeoutSeconds = 60 } = options;
    const notes = [];

    const [relativeUrl, rawRevision, url, repoUrl, statusText] = await Promise.all([
        infoItem(loc, 'relative-url', timeoutSeconds),
        infoItem(loc, 'revision', timeoutSeconds),
        infoItem(loc, 'url', timeoutSeconds),
        infoItem(loc, 'repos-root-url', timeoutSeconds),
        svnOut(loc, ['status'], { timeoutSeconds }),
    ]);
    if (relativeUrl === null) {
        return { vcs: 'svn', error: 'not an svn working copy', notes };
    }

    const revision = rawRevision ? Number(rawRevision) : null;
    const dirty = countStatus(statusText, loc.path);
    if (dirty.incomplete) notes.push('!incomplete: pull to finish');
    if (dirty.conflicts) notes.push(`!${dirty.conflicts} conflict${dirty.conflicts === 1 ? '' : 's'}: x to resolve`);

    // UNMERGED is opt-in for svn: only a branch given an explicit target gets
    // one. The count is every revision committed since the branch was copied,
    // which only means "waiting to land" for a feature branch. Integration
    // lines (^/branches/development) and maintenance branches copied from one
    // another never merge back, and counting their history says nothing.
    const isBranch = relativeUrl.startsWith('^/branches/') && typeof loc.target === 'string' && Boolean(url);

    // A cached answer only holds for the revision and URL it was computed
    // against; `svn update` or `svn switch` invalidates it.
    let server = null;
    const reusable =
        cached &&
        cached.revision === revision &&
        cached.url === url &&
        cached.isBranch === isBranch &&
        isFresh(cached.at, policy);
    if (reusable) {
        server = cached;
    } else if (policy.fetch && revision !== null) {
        server = await queryServer(loc, { revision, url, isBranch }, timeoutSeconds);
        if (server === null) notes.push('!svn unreachable');
    }

    const headRevision = server ? server.headRevision : null;
    if (revision && headRevision && headRevision > revision) {
        notes.push(`r${revision} of r${headRevision}`);
    }

    return {
        vcs: 'svn',
        repoUrl,
        branch: relativeUrl,
        url,
        revision,
        headRevision,
        dirty,
        ahead: null, // svn commits go straight to the server
        behind: server ? server.behind : null,
        unmerged: server ? server.unmerged : null,
        stashes: 0,
        target: isBranch ? loc.target : null,
        targetSource: isBranch ? 'config' : null,
        notes,
        fetchedAt: server ? server.at : null,
        cacheEntry: server,
    };
}

// Sort `svn status --no-ignore` into what a pristine clean does with each
// entry. Pristine here never uses `svn revert -R .` or `svn cleanup
// --remove-*`: both follow links (see links.mjs), and svn cleanup cannot
// exclude a nested working copy. Instead:
//
//   keptLinks  links, kept as they are. svn looks straight through a link
//              that replaced a versioned folder, so entries beneath one
//              describe the link's target, not this working copy: skipped.
//   protected  nested working copies (and anything containing one): skipped.
//   reverts    structural changes (A/D/R) are reverted recursively -- svn
//              refuses otherwise -- unless a link lies beneath them, which
//              blocks the clean. Everything else svn lists path by path, so
//              those revert at --depth empty and never reach a link.
//   untracked  unversioned (?) entries, and
//   ignored    ignored (I) entries: each deleted by removeSafely() only when
//              its option is given. An unversioned folder goes whole, ignored
//              files inside it included -- svn reports only its top.
function classify(loc, statusText, { untracked = false, ignored = false } = {}) {
    const cache = new Map();
    const childRels = loc.children.map(child => path.relative(loc.path, child.path).split(path.sep).join('/'));
    const result = { keptLinks: new Map(), protectedPaths: [], shallow: [], deep: [], untracked: [], ignored: [], blocked: [], incomplete: [] };

    for (const line of lines(statusText)) {
        if (!isEntry(line)) continue;
        const code = line[0];
        const props = line[1];
        const rel = line.slice(8);
        const slashed = rel.split(path.sep).join('/');
        if (code === 'X') continue; // an external: its own working copy
        // Not a local change, and revert cannot fix it; see isIncomplete().
        if (isIncomplete(loc.path, line)) {
            result.incomplete.push(rel);
            continue;
        }

        if (childRels.some(child => child === slashed || child.startsWith(slashed + '/') || slashed.startsWith(child + '/'))) {
            result.protectedPaths.push(rel);
            continue;
        }

        const via = linkOnPath(loc.path, rel, cache);
        if (via) {
            const kind = via === slashed && (code === '?' || code === 'I') ? 'unversioned' : 'replaces a versioned folder';
            if (!result.keptLinks.has(via)) result.keptLinks.set(via, kind);
            else if (kind !== 'unversioned') result.keptLinks.set(via, kind);
            continue;
        }

        if (code === '?') result.untracked.push(rel);
        else if (code === 'I') result.ignored.push(rel);
        else if ('ADR'.includes(code)) {
            const beneath = linksBeneath(path.join(loc.path, rel));
            if (beneath.length) result.blocked.push(`${rel} (${code}) contains links: ${beneath.join(', ')}`);
            else result.deep.push(rel);
        } else if (code !== ' ' || (props && props !== ' ')) {
            result.shallow.push(rel);
        }
    }
    // A recursive revert of a folder covers everything beneath it, and svn
    // fails on a path that revert has already dealt with.
    const covered = rel => result.deep.some(dir => rel.startsWith(dir + path.sep));
    result.deep = result.deep.filter(rel => !covered(rel));
    result.shallow = result.shallow.filter(rel => !covered(rel));
    result.removals = [...(untracked ? result.untracked : []), ...(ignored ? result.ignored : [])];
    return result;
}

function describeLinks(loc, keptLinks) {
    return [...keptLinks].map(([rel, kind]) => ({
        path: rel,
        target: linkTarget(path.join(loc.path, rel)),
        kind,
    }));
}

export async function preview(loc, options = {}) {
    const { timeoutSeconds = 60 } = options;

    const statusText = await svnOut(loc, ['status', '--no-ignore'], { timeoutSeconds });
    const plan = classify(loc, statusText || '', options);
    const nestedLinks = plan.removals.flatMap(rel => linksBeneath(path.join(loc.path, rel)));

    return {
        vcs: 'svn',
        removals: plan.removals,
        untrackedCount: plan.untracked.length,
        ignoredCount: plan.ignored.length,
        trackedChanges: [...plan.deep, ...plan.shallow],
        incomplete: plan.incomplete,
        unpushed: [],
        keptLinks: describeLinks(loc, plan.keptLinks),
        nestedLinks: nestedLinks.length,
        excludes: plan.protectedPaths,
        blockedByLinks: plan.blocked,
        commands: [
            'svn cleanup .',
            'svn revert, per changed path (links never followed)',
            plan.removals.length || options.untracked || options.ignored
                ? `delete ${[options.untracked && 'unversioned', options.ignored && 'ignored'].filter(Boolean).join(' + ')} entries (links removed, never followed)`
                : null,
        ].filter(Boolean),
    };
}

// svn revert over a list of paths, via --targets so the command line cannot
// overflow on a large working copy.
async function revertPaths(loc, rels, depth, timeoutSeconds) {
    if (rels.length === 0) return { ok: true };
    const list = path.join(os.tmpdir(), `dev-revert-${process.pid}-${Date.now()}.txt`);
    await writeFile(list, rels.join('\n') + '\n', 'utf8');
    try {
        return await svn(loc, ['revert', '--depth', depth, '--targets', list], { timeoutSeconds });
    } finally {
        await unlink(list).catch(() => {});
    }
}

export async function clean(loc, options = {}) {
    const { timeoutSeconds = 300 } = options;

    // Release any stale write lock first: a locked working copy makes `revert`
    // fail outright, and that is the usual reason a pristine attempt stops
    // half-done.
    const unlocked = await svn(loc, ['cleanup', '.'], { timeoutSeconds });
    if (!unlocked.ok) return { ok: false, step: 'cleanup', message: unlocked.stderr };

    // Re-read rather than trust the preview: the working copy may have changed.
    const before = classify(loc, (await svnOut(loc, ['status', '--no-ignore'], { timeoutSeconds })) || '', options);
    if (before.blocked.length) {
        return { ok: false, step: 'guard', message: `refusing: ${before.blocked.join('; ')}` };
    }

    for (const [rels, depth] of [[before.deep, 'infinity'], [before.shallow, 'empty']]) {
        const reverted = await revertPaths(loc, rels, depth, timeoutSeconds);
        if (!reverted.ok) return { ok: false, step: 'revert', message: reverted.stderr };
    }

    // Reverting an add leaves its files behind as unversioned, so list the
    // removals afresh.
    const after = classify(loc, (await svnOut(loc, ['status', '--no-ignore'], { timeoutSeconds })) || '', options);
    const failed = [];
    for (const rel of after.removals) {
        try {
            removeSafely(path.join(loc.path, rel));
        } catch (err) {
            failed.push(`${rel}: ${err.code || err.message}`);
        }
    }
    if (failed.length) {
        return { ok: false, step: 'remove', message: `could not remove ${failed.slice(0, 5).join(', ')}` };
    }

    return { ok: true };
}

// Revert only the given changes (svn status lines). A/D/R entries revert
// recursively -- svn refuses otherwise -- and are refused when a link lies
// beneath them; everything else at --depth empty, so no link is followed.
// Reverting an add leaves its files on disk as unversioned.
export async function revertFiles(loc, statusLines, options = {}) {
    const { timeoutSeconds = 300 } = options;
    const deep = [];
    const shallow = [];
    for (const line of statusLines) {
        const code = line[0];
        const rel = statusPath(line);
        if (code === '?' || code === 'I') return { ok: false, message: `${rel} is not versioned` };
        if (code === 'C' || line[1] === 'C' || line[6] === 'C') return { ok: false, message: `${rel} is in conflict: resolve it (x) instead` };
        if ('ADR'.includes(code)) {
            const beneath = linksBeneath(path.join(loc.path, rel));
            if (beneath.length) return { ok: false, message: `${rel} contains links (${beneath.join(', ')}); not reverting anything` };
            deep.push(rel);
        } else {
            shallow.push(rel);
        }
    }
    // As in classify(): a recursive revert covers what is beneath it, and svn
    // fails on a path already dealt with.
    const covered = rel => deep.some(dir => rel.startsWith(dir + path.sep));
    for (const [rels, depth] of [[deep.filter(rel => !covered(rel)), 'infinity'], [shallow.filter(rel => !covered(rel)), 'empty']]) {
        const reverted = await revertPaths(loc, rels, depth, timeoutSeconds);
        if (!reverted.ok) return { ok: false, message: lines(reverted.stderr).slice(0, 3).join(' / ') };
    }
    return { ok: true };
}

// A byte count as people read it: 512 B, 3.4 MB, 1.2 GB.
export function formatBytes(n) {
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    while (n >= 1024 && i < units.length - 1) {
        n /= 1024;
        i++;
    }
    return `${i === 0 ? n : n.toFixed(1)} ${units[i]}`;
}

// --accept postpone leaves any conflict in the working copy to resolve later
// instead of prompting, which would hang the run.
//
// The update itself has no time limit: killing it part way leaves directories
// marked incomplete, which only another update repairs. onProgress hears how
// far it has got instead -- files so far, their size on disk, the latest one.
export async function pull(loc, options = {}) {
    const { timeoutSeconds = 60, onProgress = () => {} } = options;

    const before = Number(await infoItem(loc, 'revision', timeoutSeconds));
    let files = 0;
    let bytes = 0;
    // svn names a file before it is written, so each one is measured when the
    // next is announced.
    let previous = null;
    const measure = rel => {
        try {
            const stat = statSync(path.join(loc.path, rel));
            if (stat.isFile()) bytes += stat.size;
        } catch {
            // deleted
        }
    };
    const updated = await stream('svn', ['update', '--non-interactive', '--accept', 'postpone', '.'], {
        cwd: loc.path,
        onProgress: (line, from) => {
            // "A    path": text, props, lock and tree-conflict columns, then the
            // path. "Updating '.':" and the closing summary are not entries.
            const entry = from === 'stdout' && line.match(/^[ADUCGER ][ADUCGER ][ B][ C] (.+)$/);
            if (!entry || !entry[0].slice(0, 2).trim()) return;
            if (previous) measure(previous);
            previous = entry[1];
            files++;
            onProgress(`${files} file${files === 1 ? '' : 's'}, ${formatBytes(bytes)} · ${entry[1]}`);
        },
    });
    if (!updated.ok) {
        return { ok: false, message: lines(updated.stderr).slice(0, 3).join(' / ') };
    }

    const after = Number(await infoItem(loc, 'revision', timeoutSeconds));

    // "Summary of conflicts:" is followed by indented lines such as
    // "  Text conflicts: 2".
    const out = lines(updated.stdout);
    const at = out.findIndex(line => /^Summary of conflicts/.test(line));
    const conflicts = at < 0 ? [] : out.slice(at + 1).filter(l => /^\s/.test(l)).map(l => l.trim());
    if (conflicts.length > 0) {
        return { ok: false, message: `r${before} -> r${after}, CONFLICTS: ${conflicts.join(', ')}` };
    }

    // An interrupted update has already recorded the new revision, so
    // finishing it moves nothing -- but files still arrive.
    if (before === after) {
        return {
            ok: true,
            summary: files ? `r${after}: ${files} file${files === 1 ? '' : 's'} fetched to complete it` : 'already up to date',
        };
    }
    return { ok: true, summary: `r${before} -> r${after}` };
}

// `svn log --xml` entries as one line each: r123 2026-08-04 author  message.
function logLines(xml) {
    if (!xml) return [];
    const out = [];
    const entry = /<logentry\s+revision="(\d+)">([\s\S]*?)<\/logentry>/g;
    for (let m; (m = entry.exec(xml)); ) {
        const field = name => (m[2].match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`)) || [])[1] || '';
        const msg = decodeXml(field('msg')).split(/\r?\n/).find(line => line.trim()) || '';
        out.push(`r${m[1]} ${field('date').slice(0, 10)} ${decodeXml(field('author')).padEnd(12).slice(0, 12)} ${msg}`);
    }
    return out;
}

function decodeXml(text) {
    return text
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&amp;/g, '&');
}

// The items behind each count in a probe result. Unlike git, the revision
// lists come from the server, since svn keeps no local copy of them.
export async function details(loc, result, options = {}) {
    const { timeoutSeconds = 60 } = options;
    const { revision, headRevision, url, unmerged, branch } = result;

    const [statusText, behind, branchLog] = await Promise.all([
        svnOut(loc, ['status'], { timeoutSeconds }),
        revision && headRevision && headRevision > revision
            ? svnOut(loc, ['log', '--xml', '-r', `HEAD:${revision + 1}`, '.'], { timeoutSeconds })
            : null,
        unmerged !== null && unmerged !== undefined && url
            ? svnOut(loc, ['log', '--xml', '--stop-on-copy', url], { timeoutSeconds })
            : null,
    ]);

    // Externals are reported with a header line and an X per item; neither is
    // a change in this working copy.
    const changed = lines(statusText).filter(line => isEntry(line) && /^[^ XP]/.test(line));

    return {
        dirty: changed.filter(line => !isIncomplete(loc.path, line)),
        conflicts: lines(statusText).filter(line => conflictKind(line)),
        incomplete: changed.filter(line => isIncomplete(loc.path, line)),
        ahead: null,
        behind: behind === null ? null : { against: `r${headRevision}`, items: logLines(behind) },
        unmerged: branchLog === null
            ? null
            : { against: `revisions committed on ${branch} since it was copied`, items: logLines(branchLog) },
    };
}

// ---- conflicts -------------------------------------------------------------
//
// What `svn resolve --accept` calls each choice. A tree conflict (a file
// edited here but moved or deleted there, say) has no whole-file version to
// pick, so it can only be marked resolved as the working copy stands -- with
// the one exception below.
const ACCEPT = { mine: 'mine-full', theirs: 'theirs-full', working: 'working' };

// The exception: a tree conflict whose local side has taken the file out of
// svn -- deleted, or unversioned -- while the file is still on disk, and whose
// incoming side brings the file (an edit or an add). A locally built DLL ends
// up here when something unversions it (`svn delete --keep-local`, or an
// excluded file brought back by a sticky-depth update such as
// `svn up --set-depth infinity`) and the build machine then commits a new one.
// svn marks it D, and "working" is a trap: it clears the C but leaves the D,
// so the next incoming edit conflicts again ("local file delete, incoming file
// edit", which no --accept can take as mine) and a commit would delete the
// file from the repository. "mine" here is keepMine() instead: the file is
// versioned again, holding the local copy, and shows as M.
const KEEPABLE = /^local file (delete|unversioned), incoming file (edit|add)\b/;

// The "local ..., incoming ..." line svn prints under a tree conflict.
const TREE_REASON = /^\s+>\s+(.*)$/;

function isFile(abs) {
    try {
        return statSync(abs).isFile();
    } catch {
        return false;
    }
}

export async function conflicts(loc, options = {}) {
    const { timeoutSeconds = 60 } = options;
    const all = lines(await svnOut(loc, ['status'], { timeoutSeconds }));
    const found = [];
    all.forEach((line, i) => {
        const kind = conflictKind(line);
        if (!kind) return;
        const rel = line.slice(8);
        const reason = kind === 'tree' ? (TREE_REASON.exec(all[i + 1] || '') || [])[1] || '' : '';
        const keepsMine = kind === 'tree' && line[0] === 'D' && KEEPABLE.test(reason) && isFile(path.join(loc.path, rel));
        found.push({
            path: rel,
            kind,
            reason,
            keepsMine,
            choices: kind !== 'tree' ? ['mine', 'theirs', 'working'] : keepsMine ? ['mine', 'working'] : ['working'],
        });
    });
    return found;
}

async function accept(loc, paths, how, timeoutSeconds) {
    const list = path.join(os.tmpdir(), `dev-resolve-${process.pid}-${Date.now()}.txt`);
    await writeFile(list, paths.join('\n') + '\n', 'utf8');
    try {
        const result = await svn(loc, ['resolve', '--accept', how, '--targets', list], { timeoutSeconds });
        return result.ok ? { ok: true } : { ok: false, message: lines(result.stderr).slice(0, 3).join(' / ') };
    } finally {
        await unlink(list).catch(() => {});
    }
}

// Resolve `paths` with one choice. The conflict copies (.mine, .rOLD, .rNEW)
// go with them, so mine and theirs cannot be undone.
export async function resolve(loc, paths, choice, options = {}) {
    const { timeoutSeconds = 300 } = options;
    if (!ACCEPT[choice]) throw new Error(`unknown choice '${choice}'`);
    if (paths.length === 0) return { ok: true };
    if (choice !== 'mine') return accept(loc, paths, ACCEPT[choice], timeoutSeconds);
    const keep = new Set((await conflicts(loc, { timeoutSeconds })).filter(item => item.keepsMine).map(item => item.path));
    const text = paths.filter(rel => !keep.has(rel));
    const tree = paths.filter(rel => keep.has(rel));
    if (text.length) {
        const result = await accept(loc, text, ACCEPT.mine, timeoutSeconds);
        if (!result.ok) return result;
    }
    return tree.length ? keepMine(loc, tree, timeoutSeconds) : { ok: true };
}

// Whether a running program holds the file open (an exe and its DLLs): it
// then cannot be written, so revert could not put the repository copy down nor
// keepMine put the local one back. A read-only file is not asked.
function isHeld(abs) {
    try {
        if ((statSync(abs).mode & 0o200) === 0) return false;
        closeSync(openSync(abs, 'r+'));
        return false;
    } catch (err) {
        return ['EBUSY', 'EPERM', 'EACCES'].includes(err.code);
    }
}

// The fix for a KEEPABLE conflict, which `svn resolve` alone cannot make:
// copy each file aside, resolve as working (which leaves it scheduled for
// deletion), revert that schedule (which writes the repository copy over it),
// then copy the local file back. If putting one back fails, its copy is left
// where it was set aside and the message says where.
async function keepMine(loc, rels, timeoutSeconds) {
    const held = rels.filter(rel => isHeld(path.join(loc.path, rel)));
    if (held.length) {
        const more = held.length > 3 ? ` and ${held.length - 3} more` : '';
        return { ok: false, message: `in use (close the program holding it): ${held.slice(0, 3).join(', ')}${more}` };
    }
    const aside = mkdtempSync(path.join(os.tmpdir(), 'dev-keep-mine-'));
    const copyOf = i => path.join(aside, String(i));
    const list = path.join(aside, 'targets.txt');
    try {
        rels.forEach((rel, i) => copyFileSync(path.join(loc.path, rel), copyOf(i)));
    } catch (err) {
        rmSync(aside, { recursive: true, force: true });
        return { ok: false, message: `could not copy aside: ${err.message}` };
    }
    await writeFile(list, rels.join('\n') + '\n', 'utf8');

    const resolved = await svn(loc, ['resolve', '--accept', 'working', '--targets', list], { timeoutSeconds });
    if (!resolved.ok) {
        // Nothing on disk has changed yet.
        rmSync(aside, { recursive: true, force: true });
        return { ok: false, message: lines(resolved.stderr).slice(0, 3).join(' / ') };
    }
    const reverted = await svn(loc, ['revert', '--targets', list], { timeoutSeconds });

    // Put every file back whatever revert did: it may have written some.
    const lost = [];
    rels.forEach((rel, i) => {
        const abs = path.join(loc.path, rel);
        try {
            copyFileSync(copyOf(i), abs);
            if (!readFileSync(abs).equals(readFileSync(copyOf(i)))) lost.push(rel);
        } catch {
            lost.push(rel);
        }
    });
    if (lost.length) {
        return { ok: false, message: `could not put back ${lost.slice(0, 3).join(', ')}: copies are in ${aside} (numbered in list order, see targets.txt)` };
    }
    rmSync(aside, { recursive: true, force: true });
    if (!reverted.ok) {
        return { ok: false, message: `revert failed, local files kept: ${lines(reverted.stderr).slice(0, 2).join(' / ')}` };
    }
    return { ok: true };
}

// The working-copy path an svn status line names, relative to the root.
export function statusPath(line) {
    return line.slice(8);
}

// A file as last updated (BASE), as raw bytes; empty when it has no BASE
// (added, unversioned) so a diff against it shows the whole file as new.
export function base(loc, rel) {
    return new Promise(resolve => {
        execFile('svn', ['cat', '-r', 'BASE', rel], { cwd: loc.path, encoding: 'buffer', maxBuffer: 256 * 1024 * 1024, windowsHide: true },
            (err, stdout) => resolve(err ? Buffer.alloc(0) : stdout));
    });
}

// The file's changes against BASE as a unified diff, by svn's own diff
// (never a configured diff-cmd). Empty when there are none; null when svn
// refused (an unversioned file). An @ in the name needs a trailing @, or svn
// reads what follows it as a peg revision.
export async function diff(loc, rel, options = {}) {
    const target = rel.includes('@') ? `${rel}@` : rel;
    const result = await svn(loc, ['diff', '--internal-diff', '--', target], options);
    return result.ok ? result.stdout : null;
}

// The svn ways to stop seeing a file, from local to shared:
//
//  * exclude: a tracked file the build rewrites (DLLs, say, which the build
//    machine commits) leaves this working copy's bookkeeping via svn-exclude;
//    the repository is untouched. Once excluded it is unversioned, so it needs
//    a global-ignores pattern too to stay out of svn status.
//  * global-ignores: a name pattern in this user's Subversion config. Local to
//    this machine, but it hides the name in every working copy here.
//  * svn:ignore: a versioned property, committed and so seen by everyone --
//    the build machine's svn add included, which then skips what it matches.

const SVN_EXCLUDE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'svn-exclude.cjs');
export const CONFIG_FILE = path.join(process.env.APPDATA || os.homedir(), 'Subversion', 'config');
// svn's own global-ignores, for a config that has never set it: writing the
// setting replaces these, so they are kept.
const DEFAULT_GLOBAL_IGNORES = '*.o *.lo *.la *.al .libs *.so *.so.[0-9]* *.a *.pyc *.pyo __pycache__ *.rej *~ #*# .#* .*.swp .DS_Store [Tt]humbs.db';

// A name as a pattern matching only itself: glob characters bracketed. For
// global-ignores, which splits on whitespace, a space can only be a ?.
function literalPattern(name, { spaces = false } = {}) {
    const pattern = name.replace(/[*?[]/g, '[$&]');
    return spaces ? pattern.replace(/\s/g, '?') : pattern;
}

// svn's glob (apr_fnmatch, case-sensitive): * ? and [...] with ranges and !/^.
function globRegExp(glob) {
    let re = '';
    for (let i = 0; i < glob.length; i++) {
        const c = glob[i];
        if (c === '*') re += '.*';
        else if (c === '?') re += '.';
        else if (c === '[' && glob.indexOf(']', i + 2) > 0) {
            const end = glob.indexOf(']', i + 2);
            let set = glob.slice(i + 1, end);
            if (/^[!^]/.test(set)) set = '^' + set.slice(1);
            re += `[${set.replace(/[\\\]]/g, '\\$&')}]`;
            i = end;
        } else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
    return new RegExp(`^${re}$`);
}

// The config as lines, and where global-ignores sits in [miscellany]: its
// first line and how many lines (an ini value can continue on indented
// lines). Missing pieces come back as -1.
function readConfig() {
    let text = '';
    try {
        text = readFileSync(CONFIG_FILE, 'utf8');
    } catch {}
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    const all = text.split(/\r?\n/);
    let section = -1;
    let at = -1;
    let count = 0;
    for (let i = 0; i < all.length; i++) {
        const header = /^\s*\[([^\]]+)\]/.exec(all[i]);
        if (header) {
            if (section >= 0 && header[1].trim() !== 'miscellany') break;
            if (header[1].trim() === 'miscellany') section = i;
            continue;
        }
        if (section >= 0 && at < 0 && /^global-ignores\s*[=:]/.test(all[i])) {
            at = i;
            count = 1;
            while (at + count < all.length && /^[ \t]+\S/.test(all[at + count])) count++;
        }
    }
    const value = at >= 0 ? all.slice(at, at + count).join(' ').replace(/^global-ignores\s*[=:]/, '') : DEFAULT_GLOBAL_IGNORES;
    return { all, eol, section, at, count, patterns: value.split(/\s+/).filter(Boolean) };
}

// The global-ignores pattern that hides this name, if any.
export function globalIgnoreFor(name) {
    return readConfig().patterns.find(pattern => globRegExp(pattern).test(name)) || null;
}

// Adds a name to global-ignores. Returns the pattern now covering it.
export function addGlobalIgnore(name) {
    const covered = globalIgnoreFor(name);
    if (covered) return covered;
    const config = readConfig();
    const pattern = literalPattern(name, { spaces: true });
    const line = `global-ignores = ${[...config.patterns, pattern].join(' ')}`;
    const { all } = config;
    if (config.at >= 0) all.splice(config.at, config.count, line);
    else if (config.section >= 0) all.splice(config.section + 1, 0, line);
    else all.push('[miscellany]', line);
    mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
    writeFileSync(CONFIG_FILE, all.join(config.eol));
    return pattern;
}

// Takes tracked files out of this working copy, keeping them on disk: the
// work is svn-exclude's, which checks them all first and refuses while
// a running program holds any of them.
export async function exclude(loc, rels) {
    const result = await run(process.execPath, [SVN_EXCLUDE, 'apply', ...[].concat(rels)], { cwd: loc.path, timeoutSeconds: 300 });
    if (result.ok) return { ok: true };
    const why = lines(result.stderr).filter(line => !/not applying, fix these first/.test(line));
    return { ok: false, message: why.map(line => line.trim()).slice(0, 3).join(' / ') || 'svn-exclude failed' };
}

// Shared: the name added to svn:ignore on the folder holding it, which svn
// status then shows as a property change to commit.
// Returns { ok, file, entry } or { ok: false, message }.
export async function ignoreShared(loc, rel) {
    const parent = path.dirname(rel) || '.';
    const entry = literalPattern(path.basename(rel));
    const current = await svn(loc, ['propget', 'svn:ignore', parent]);
    // W200017: the property is not set yet.
    if (!current.ok && !/W200017/.test(current.stderr)) return { ok: false, message: lines(current.stderr).slice(0, 2).join(' / ') };
    const entries = lines(current.ok ? current.stdout : '').map(line => line.trim()).filter(Boolean);
    const where = parent === '.' ? 'svn:ignore on the root' : `svn:ignore on ${parent}`;
    if (entries.includes(entry)) return { ok: true, file: where, entry };
    const value = path.join(os.tmpdir(), `dev-ignore-${process.pid}-${Date.now()}.txt`);
    await writeFile(value, [...entries, entry].join('\n') + '\n', 'utf8');
    try {
        const result = await svn(loc, ['propset', 'svn:ignore', '-F', value, parent]);
        return result.ok ? { ok: true, file: where, entry } : { ok: false, message: lines(result.stderr).slice(0, 2).join(' / ') };
    } finally {
        await unlink(value).catch(() => {});
    }
}
