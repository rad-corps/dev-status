// git probes and pristine-clean for one location.
//
// Every command is run with cwd set to the working copy and arguments passed as
// an argv array, so branch names never touch a shell.
import { existsSync, statSync } from 'node:fs';
import { readFile, appendFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { run, runOut, stream, lines } from './exec.mjs';
import { isFresh } from './cache.mjs';
import { isLink, linkTarget, removeSafely } from './links.mjs';
import { readGitTargets, pickGitTarget } from './targets.mjs';
import { splitCommand } from './ssh.mjs';

// Fail fast instead of blocking on a credential prompt: `dev status` fetches
// every location on every run and must never hang waiting for input.
//
// GIT_SSH_COMMAND outranks core.sshCommand, so the batch options are added to
// the command git would have run anyway. Setting plain `ssh -o BatchMode=yes`
// instead threw away a repo's `core.sshCommand = ssh -i ~/.ssh/work_key`, and
// the fetch offered the wrong key.
function fetchEnv(sshCommand) {
    const plink = /plink(\.exe)?$/i.test(splitCommand(sshCommand)[0] || '');
    const batch = plink ? '-batch' : '-o BatchMode=yes -o ConnectTimeout=10';
    return { GIT_SSH_COMMAND: `${sshCommand} ${batch}`, GIT_TERMINAL_PROMPT: '0' };
}

// The ssh command git runs for this repo, in git's own order of precedence.
// GIT_SSH names a program without arguments, so it is quoted whole.
export async function sshCommandFor(loc, timeoutSeconds = 60) {
    if (process.env.GIT_SSH_COMMAND) return process.env.GIT_SSH_COMMAND;
    const configured = await gitOut(loc, ['config', '--get', 'core.sshCommand'], { timeoutSeconds });
    if (configured) return configured;
    if (process.env.GIT_SSH) return `"${process.env.GIT_SSH}"`;
    return 'ssh';
}

function git(loc, args, options = {}) {
    return run('git', args, { cwd: loc.path, ...options });
}

async function gitOut(loc, args, options = {}) {
    return runOut('git', args, { cwd: loc.path, ...options });
}

async function refExists(loc, ref, timeoutSeconds) {
    const result = await git(loc, ['rev-parse', '--verify', '--quiet', ref], { timeoutSeconds });
    return result.ok && result.stdout.length > 0;
}

// The repo's target settings and origin/HEAD, read together; which applies
// depends on the branch, so pickGitTarget() decides once that is known.
// origin/HEAD is the last resort and least trusted -- a repo can report
// origin/master while its real target is development.
async function readTargets(loc, timeoutSeconds) {
    const [settings, head] = await Promise.all([
        readGitTargets(loc, timeoutSeconds),
        gitOut(loc, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], { timeoutSeconds }),
    ]);
    return { settings, originHead: head ? head.replace(/^origin\//, '') : null };
}

// Porcelain codes for a path both sides changed: a merge, rebase or
// cherry-pick stopped on it.
const UNMERGED = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);

function countStatus(porcelain) {
    // tracked counts files, so one with both staged and unstaged changes is 1.
    const counts = { staged: 0, unstaged: 0, untracked: 0, tracked: 0, conflicts: 0 };
    for (const line of lines(porcelain)) {
        const code = line.slice(0, 2);
        if (UNMERGED.has(code)) counts.conflicts++;
        if (code === '??') counts.untracked++;
        else {
            counts.tracked++;
            if (code[0] !== ' ' && code[0] !== '?') counts.staged++;
            if (code[1] !== ' ' && code[1] !== '?') counts.unstaged++;
        }
    }
    counts.total = counts.tracked + counts.untracked;
    return counts;
}

// When the last fetch finished, from .git/FETCH_HEAD -- which every fetch and
// pull rewrites, whoever ran it. null for a repo never fetched, and for a linked
// worktree or submodule (.git is a file there), which then simply always fetches.
function lastFetchedAt(loc) {
    try {
        return statSync(path.join(loc.path, '.git', 'FETCH_HEAD')).mtimeMs;
    } catch {
        return null;
    }
}

export async function probe(loc, options = {}) {
    const { policy = { fetch: true }, timeoutSeconds = 60 } = options;
    const notes = [];

    const sshCommand = await sshCommandFor(loc, timeoutSeconds);
    let fetchedAt = lastFetchedAt(loc);
    let fetchError = null;
    if (policy.fetch && !isFresh(fetchedAt, policy)) {
        const fetched = await git(loc, ['fetch', '--prune', '--quiet'], {
            timeoutSeconds,
            env: fetchEnv(sshCommand),
        });
        // A failed fetch is not fatal: report it and fall back to whatever the
        // last successful fetch left behind. git's reason ("Permission denied
        // (publickey)") goes to the detail pane.
        if (fetched.ok) fetchedAt = Date.now();
        else {
            notes.push(fetched.timedOut ? '!fetch timeout' : '!fetch failed');
            fetchError = fetched.timedOut ? null : firstLines(fetched.stderr) || null;
        }
    }

    // Everything below is local and cheap, but each call still costs a process
    // spawn (~40ms on Windows), so the independent ones run together.
    const [rawBranch, porcelain, upstream, targetInfo, stashOut, repoUrl] = await Promise.all([
        gitOut(loc, ['rev-parse', '--abbrev-ref', 'HEAD'], { timeoutSeconds }),
        gitOut(loc, ['status', '--porcelain=v1'], { timeoutSeconds }),
        gitOut(loc, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], {
            timeoutSeconds,
        }),
        readTargets(loc, timeoutSeconds),
        gitOut(loc, ['stash', 'list'], { timeoutSeconds }),
        gitOut(loc, ['remote', 'get-url', 'origin'], { timeoutSeconds }),
    ]);
    if (rawBranch === null) {
        return { vcs: 'git', error: 'not a git repository', notes };
    }

    const detached = rawBranch === 'HEAD';
    let branch = rawBranch;
    if (detached) {
        const sha = await gitOut(loc, ['rev-parse', '--short', 'HEAD'], { timeoutSeconds });
        branch = sha || 'HEAD';
        notes.push('detached');
    }

    const dirty = countStatus(porcelain);
    if (dirty.conflicts) notes.push(`!${dirty.conflicts} conflict${dirty.conflicts === 1 ? '' : 's'}: x to resolve`);

    // Ahead/behind, with a fallback for branches that exist on the remote but
    // have no tracking config. A copied backup is one such case: asking for
    // @{upstream} there fails outright, yet origin/<branch> is present and the
    // comparison is perfectly meaningful.
    let ahead = null;
    let behind = null;
    let comparedTo = upstream;
    if (!comparedTo && !detached) {
        if (await refExists(loc, `refs/remotes/origin/${branch}`, timeoutSeconds)) {
            comparedTo = `origin/${branch}`;
            notes.push('no upstream');
        } else {
            notes.push('never pushed');
        }
    }
    if (comparedTo) {
        const counts = await gitOut(
            loc,
            ['rev-list', '--left-right', '--count', `HEAD...${comparedTo}`],
            { timeoutSeconds }
        );
        if (counts) {
            const [a, b] = counts.split(/\s+/).map(Number);
            ahead = Number.isFinite(a) ? a : null;
            behind = Number.isFinite(b) ? b : null;
        }
    }

    const { target, source, none } = pickGitTarget(
        targetInfo.settings,
        detached ? null : branch,
        targetInfo.originHead
    );

    // Pushed but not merged: commits on the remote branch that the target does
    // not already contain. Both refs are verified first -- a branch that has
    // never been pushed has no origin/<branch> and rev-list would otherwise
    // fail and take the whole row down with it.
    let unmerged = null;
    if (target && !detached && target !== branch) {
        const branchRef = `refs/remotes/origin/${branch}`;
        const targetRef = `refs/remotes/origin/${target}`;
        const [hasBranch, hasTarget] = await Promise.all([
            refExists(loc, branchRef, timeoutSeconds),
            refExists(loc, targetRef, timeoutSeconds),
        ]);
        if (!hasBranch) notes.push('not pushed');
        else if (!hasTarget) notes.push(`no origin/${target}`);
        else {
            const count = await gitOut(
                loc,
                ['rev-list', '--count', `origin/${target}..origin/${branch}`],
                { timeoutSeconds }
            );
            unmerged = count === null ? null : Number(count);
        }
    }

    const stashes = lines(stashOut).length;
    if (stashes > 0) notes.push(`${stashes} stash${stashes === 1 ? '' : 'es'}`);
    // Only nag when no target could be determined at all -- `none` is a
    // deliberate statement that this branch is the integration line.
    if (!target && !none) notes.push('no target');

    return {
        vcs: 'git',
        repoUrl,
        sshCommand,
        fetchError,
        branch,
        detached,
        upstream,
        comparedTo,
        dirty,
        ahead,
        behind,
        unmerged,
        stashes,
        target,
        targetSource: source,
        targetNone: none,
        notes,
        fetchedAt,
    };
}

// `withIgnored`: -x, ignore rules off, so ignored files go too. Without it git
// keeps ignored files and removes untracked ones only.
function cleanArgs(excludes, { dryRun, withIgnored }) {
    const args = ['clean', `-d${withIgnored ? 'x' : ''}${dryRun ? 'n' : 'f'}`];
    for (const exclude of excludes) args.push('-e', exclude);
    return args;
}

// Only "Would remove" lines name removals; git also reports nested repos it
// leaves alone ("Would skip repository bin/inner").
async function dryRun(loc, excludes, withIgnored, timeoutSeconds) {
    return lines(await gitOut(loc, cleanArgs(excludes, { dryRun: true, withIgnored }), { timeoutSeconds }))
        .filter(line => line.startsWith('Would remove '))
        .map(line => line.slice('Would remove '.length));
}

// What a clean removes for the chosen options, and how.
//
// Ignored-only cannot use `git clean -X`: with -X, an -e exclude counts as one
// more ignore rule, so the protected path becomes a candidate. With an
// svn checkout at bin/assets, `git clean -X -e bin/assets` lists the whole of bin/ -- checkout included --
// and a pathspec exclusion fares no better. So both lists come from safe dry
// runs: -x (everything) and plain (untracked). The difference is the ignored
// entries, at the granularity that respects excludes (bin/other/, never bin/),
// and those are deleted with removeSafely().
//
// git removes a link without following it, but an untracked link is usually a
// plugin installed from another repo, so links are kept like nested working
// copies: any link a dry run lists becomes an exclude. A one-segment name gets
// a leading slash so it matches only at the root (execFile passes it to git
// verbatim; no shell can rewrite it).
async function planRemovals(loc, timeoutSeconds, { untracked = false, ignored = false } = {}) {
    let excludes = loc.excludes;
    let everything = await dryRun(loc, excludes, true, timeoutSeconds);
    const links = everything
        .map(entry => entry.replace(/\/+$/, ''))
        .filter(rel => isLink(path.join(loc.path, rel)));
    if (links.length) {
        excludes = [...excludes, ...links.map(rel => (rel.includes('/') ? rel : `/${rel}`))];
        everything = await dryRun(loc, excludes, true, timeoutSeconds);
    }
    const untrackedList = await dryRun(loc, excludes, false, timeoutSeconds);
    const ignoredList = everything.filter(entry => !untrackedList.includes(entry));

    return {
        removals: [...(untracked ? untrackedList : []), ...(ignored ? ignoredList : [])],
        untrackedList,
        ignoredList,
        excludes,
        keptLinks: links.map(rel => ({ path: rel, target: linkTarget(path.join(loc.path, rel)), kind: 'untracked' })),
        // How the removals are carried out; null when there are none to make.
        method: untracked && ignored ? 'clean-x' : untracked ? 'clean' : ignored ? 'own' : null,
    };
}

function removalCommand(plan) {
    if (plan.method === 'clean-x') return ['git', ...cleanArgs(plan.excludes, { withIgnored: true })].join(' ');
    if (plan.method === 'clean') return ['git', ...cleanArgs(plan.excludes, { withIgnored: false })].join(' ');
    if (plan.method === 'own') return 'delete the ignored entries (links removed, never followed)';
    return null;
}

// Independent check that the exclude patterns actually took effect.
//
// Where .gitignore ignores bin/, `git clean -xd` -- which deliberately
// disregards .gitignore -- lists `bin/` for wholesale removal, taking the svn
// working copy at bin/assets with it. An exclude that silently fails to match
// therefore costs a 40k-file checkout. Rather than trust pattern semantics,
// re-read the dry run and refuse if anything still slated for removal contains
// a path we promised to protect. This holds even if a future git, a stray
// core.excludesFile, or a typo breaks the pattern.
export function verifyProtection(loc, removals, excludes = loc.excludes) {
    const violations = [];
    for (const raw of removals) {
        const entry = raw.replace(/\/+$/, '');
        for (const promise of excludes) {
            const protectedPath = promise.replace(/^\/+/, '').replace(/\/+$/, '');
            if (protectedPath === entry || protectedPath.startsWith(entry + '/')) {
                violations.push({ entry: raw, protects: promise });
            }
        }
    }
    return violations;
}

// Where `reset --hard` should land, using the same fallback chain the status
// probe uses for AHEAD. Without the origin/<branch> tier, a branch with
// no tracking config would reset to its own HEAD, so status would report
// 12 unpushed commits while clean silently kept them and warned about nothing.
// Returns null when the branch exists nowhere but locally; the caller then resets
// to HEAD rather than destroying commits it cannot restore from a remote.
async function resolveResetTarget(loc, timeoutSeconds) {
    const upstream = await gitOut(
        loc,
        ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'],
        { timeoutSeconds }
    );
    if (upstream) return upstream;

    const branch = await gitOut(loc, ['rev-parse', '--abbrev-ref', 'HEAD'], { timeoutSeconds });
    if (branch && branch !== 'HEAD') {
        if (await refExists(loc, `refs/remotes/origin/${branch}`, timeoutSeconds)) {
            return `origin/${branch}`;
        }
    }
    return null;
}

// git refuses to be sensible mid-rebase; cleaning here would strand the repo.
const IN_PROGRESS = [
    ['rebase-merge', 'rebase'],
    ['rebase-apply', 'rebase'],
    ['MERGE_HEAD', 'merge'],
    ['CHERRY_PICK_HEAD', 'cherry-pick'],
    ['REVERT_HEAD', 'revert'],
    ['BISECT_LOG', 'bisect'],
];

async function operationInProgress(loc, timeoutSeconds) {
    const gitDir = await gitOut(loc, ['rev-parse', '--absolute-git-dir'], { timeoutSeconds });
    if (!gitDir) return null;
    for (const [marker, label] of IN_PROGRESS) {
        if (existsSync(path.join(gitDir, marker))) return label;
    }
    return null;
}

// What a clean would destroy, without touching anything. options.untracked
// and options.ignored opt in to removing those; tracked changes always go.
export async function preview(loc, options = {}) {
    const { timeoutSeconds = 60 } = options;

    const plan = await planRemovals(loc, timeoutSeconds, options);
    const { removals, excludes, keptLinks } = plan;

    const resetTo = await resolveResetTarget(loc, timeoutSeconds);

    const tracked = lines(await gitOut(loc, ['status', '--porcelain=v1', '--untracked-files=no'], {
        timeoutSeconds,
    }));

    let unpushed = [];
    if (resetTo) {
        unpushed = lines(
            await gitOut(loc, ['log', '--oneline', '--no-decorate', `${resetTo}..HEAD`], {
                timeoutSeconds,
            })
        );
    }

    return {
        vcs: 'git',
        upstream: resetTo,
        removals,
        untrackedCount: plan.untrackedList.length,
        ignoredCount: plan.ignoredList.length,
        trackedChanges: tracked,
        unpushed,
        excludes: loc.excludes,
        keptLinks,
        violations: verifyProtection(loc, removals, excludes),
        inProgress: await operationInProgress(loc, timeoutSeconds),
        commands: [`git reset --hard ${resetTo || 'HEAD'}`, removalCommand(plan)].filter(Boolean),
    };
}

export async function clean(loc, options = {}) {
    const { timeoutSeconds = 300 } = options;

    const inProgress = await operationInProgress(loc, timeoutSeconds);
    if (inProgress) {
        return { ok: false, step: 'guard', message: `${inProgress} in progress; finish or abort it first` };
    }

    // Re-verify immediately before destroying anything, against this run's own
    // dry output rather than the preview's. Not bypassable by --yes.
    const plan = await planRemovals(loc, timeoutSeconds, options);
    const violations = verifyProtection(loc, plan.removals, plan.excludes);
    if (violations.length > 0) {
        const detail = violations
            .map(v => `'${v.entry}' contains protected '${v.protects}'`)
            .join('; ');
        return { ok: false, step: 'guard', message: `exclusion did not take effect: ${detail}` };
    }

    // Safety rope. `reset --hard` destroys uncommitted tracked changes, and
    // unlike discarded commits they are NOT in the reflog -- unless they were
    // staged at some point, git never stored them at all, so there is nothing to
    // recover from afterwards. `stash create` builds a commit object holding the
    // current tree without touching the working tree or the stash list; parking
    // it under a real ref keeps it safe from gc and out of `git stash list`.
    const recovery = await saveRecovery(loc, timeoutSeconds);

    const resetTo = await resolveResetTarget(loc, timeoutSeconds);

    const reset = await git(loc, ['reset', '--hard', resetTo || 'HEAD'], { timeoutSeconds });
    if (!reset.ok) return { ok: false, step: 'reset', message: reset.stderr };

    if (plan.method === 'clean' || plan.method === 'clean-x') {
        const args = cleanArgs(plan.excludes, { withIgnored: plan.method === 'clean-x' });
        const cleaned = await git(loc, args, { timeoutSeconds });
        if (!cleaned.ok) return { ok: false, step: 'clean', message: cleaned.stderr };
    } else if (plan.method === 'own') {
        const failed = [];
        for (const entry of plan.ignoredList) {
            try {
                removeSafely(path.join(loc.path, entry.replace(/\/+$/, '')));
            } catch (err) {
                failed.push(`${entry}: ${err.code || err.message}`);
            }
        }
        if (failed.length) {
            return { ok: false, step: 'remove', message: `could not remove ${failed.slice(0, 5).join(', ')}`, recovery };
        }
    }

    return { ok: true, recovery };
}

// The current tracked changes as a commit under refs/dev-recovery/<time>, or
// null when there are none (or it could not be stored). See clean().
async function saveRecovery(loc, timeoutSeconds) {
    const dirty = await gitOut(loc, ['status', '--porcelain=v1', '--untracked-files=no'], { timeoutSeconds });
    if (!dirty) return null;
    const sha = await gitOut(loc, ['stash', 'create'], { timeoutSeconds });
    if (!sha) return null;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const ref = `refs/dev-recovery/${stamp}`;
    const stored = await git(loc, ['update-ref', ref, sha], { timeoutSeconds });
    return stored.ok ? ref : null;
}

// Roll back only the given tracked changes (porcelain v1 status lines) to
// HEAD, staged and unstaged alike. What HEAD doesn't have -- an added file,
// the new name of a rename or copy -- is only unstaged, and stays on disk as
// untracked, like an svn revert of an add; a rename's old name comes back.
// The whole tree goes under refs/dev-recovery first, as clean() does, so a
// file can be had back with `git checkout <recovery> -- <file>`.
export async function revertFiles(loc, statusLines, options = {}) {
    const { timeoutSeconds = 300 } = options;
    const restore = [];
    const unstage = [];
    for (const line of statusLines) {
        const code = line.slice(0, 2);
        const rel = statusPath(line);
        const old = statusOldPath(line);
        if (UNMERGED.has(code)) return { ok: false, message: `${rel} is in conflict: resolve it (x) instead` };
        if (code === '??' || code === '!!') return { ok: false, message: `${rel} is not tracked` };
        if (old) {
            if (code[0] === 'R') restore.push(old);
            unstage.push(rel);
        } else if (code[0] === 'A' || code[1] === 'A') {
            unstage.push(rel);
        } else {
            restore.push(rel);
        }
    }
    const recovery = await saveRecovery(loc, timeoutSeconds);
    const steps = [
        restore.length && ['restore', '--source=HEAD', '--staged', '--worktree', '--', ...restore],
        unstage.length && ['restore', '--staged', '--', ...unstage],
    ].filter(Boolean);
    for (const args of steps) {
        const result = await git(loc, args, { timeoutSeconds });
        if (!result.ok) return { ok: false, message: firstLines(result.stderr), recovery };
    }
    return { ok: true, recovery, unstaged: unstage };
}

// Fast-forward only: a pull that would need a merge commit stops and says so,
// rather than quietly creating one in a repo you weren't looking at.
// No time limit on the pull itself -- a large one can run for many minutes and
// is better watched than killed. git's own progress lines ("Receiving objects:
// 45% (1200/2700), 12.30 MiB | 2.10 MiB/s") go to onProgress as they change.
// fetchEnv() still makes a credential prompt fail rather than wait forever.
export async function pull(loc, options = {}) {
    const { timeoutSeconds = 60, onProgress = () => {} } = options;

    const [before, sshCommand] = await Promise.all([
        gitOut(loc, ['rev-parse', 'HEAD'], { timeoutSeconds }),
        sshCommandFor(loc, timeoutSeconds),
    ]);
    const pulled = await stream('git', ['pull', '--ff-only', '--progress'], {
        cwd: loc.path,
        env: fetchEnv(sshCommand),
        onProgress: (line, from) => {
            if (from === 'stderr') onProgress(line.replace(/^remote:\s*/, '').trim());
        },
    });
    if (!pulled.ok) {
        return { ok: false, message: firstLines(pulled.stderr) };
    }

    const after = await gitOut(loc, ['rev-parse', 'HEAD'], { timeoutSeconds });
    if (!before || before === after) return { ok: true, summary: 'already up to date' };

    const count = await gitOut(loc, ['rev-list', '--count', `${before}..${after}`], {
        timeoutSeconds,
    });
    const n = Number(count);
    return {
        ok: true,
        summary: `${n} new commit${n === 1 ? '' : 's'} (${before.slice(0, 7)}..${after.slice(0, 7)})`,
    };
}

// The part of git's error that says what went wrong, without its hints.
// --progress output is mixed in, each line redrawn with \r; keep only the
// last state of a line and drop the progress ones.
const PROGRESS = /^(remote:\s*)?(Enumerating|Counting|Compressing|Receiving|Resolving|Unpacking|Updating files|Total)\b/;
function firstLines(stderr) {
    return lines(stderr)
        .map(line => line.split('\r').filter(part => part.trim()).pop() || '')
        .filter(line => line && !/^hint:/.test(line) && !PROGRESS.test(line))
        .slice(0, 3)
        .join(' / ');
}

const LOG_FORMAT = '--format=%h %ad %<(12,trunc)%an %s';

function commits(loc, range, timeoutSeconds) {
    return gitOut(loc, ['log', LOG_FORMAT, '--date=short', '--no-decorate', range], { timeoutSeconds })
        .then(lines);
}

// The items behind each count in a probe result -- what `dev status` expands
// a row into. Everything here is local; the probe has already fetched.
export async function details(loc, result, options = {}) {
    const { timeoutSeconds = 60 } = options;
    const { comparedTo, branch, target, unmerged } = result;

    const [dirty, ahead, behind, unmergedList] = await Promise.all([
        gitOut(loc, ['status', '--porcelain=v1'], { timeoutSeconds }).then(lines),
        comparedTo ? commits(loc, `${comparedTo}..HEAD`, timeoutSeconds) : null,
        comparedTo ? commits(loc, `HEAD..${comparedTo}`, timeoutSeconds) : null,
        unmerged !== null && unmerged !== undefined
            ? commits(loc, `origin/${target}..origin/${branch}`, timeoutSeconds)
            : null,
    ]);

    return {
        dirty,
        conflicts: dirty.filter(line => UNMERGED.has(line.slice(0, 2))),
        ahead: ahead && { against: comparedTo, items: ahead },
        behind: behind && { against: comparedTo, items: behind },
        unmerged: unmergedList && { against: `origin/${target}`, items: unmergedList },
    };
}

// ---- conflicts -------------------------------------------------------------
//
// "Mine" is the version from my side of the operation. In a merge or
// cherry-pick that is git's --ours; in a rebase the sides are swapped -- ours
// is the branch being rebased onto, and my commits are --theirs.
async function rebasing(loc, timeoutSeconds) {
    const dirs = await gitOut(loc, ['rev-parse', '--git-path', 'rebase-merge', '--git-path', 'rebase-apply'], {
        timeoutSeconds,
    });
    return lines(dirs).some(dir => existsSync(path.resolve(loc.path, dir)));
}

// Which side deleted the path, from its porcelain code: D first is "us", D
// second is "them".
const deletedBy = code => ({ ours: code[0] === 'D', theirs: code[1] === 'D' });

export async function conflicts(loc, options = {}) {
    const { timeoutSeconds = 60 } = options;
    const porcelain = await gitOut(loc, ['status', '--porcelain=v1'], { timeoutSeconds });
    return lines(porcelain)
        .filter(line => UNMERGED.has(line.slice(0, 2)))
        .map(line => ({
            path: line.slice(3),
            code: line.slice(0, 2),
            kind: line[0] === 'D' || line[1] === 'D' ? 'delete' : line.slice(0, 2) === 'AA' ? 'both added' : 'content',
            choices: ['mine', 'theirs', 'working'],
        }));
}

// Resolve `paths` with one choice and stage the result, which is what tells
// git the conflict is over. `working` stages the file as it stands, after a
// fix by hand. A side that deleted the file resolves to removing it.
export async function resolve(loc, paths, choice, options = {}) {
    const { timeoutSeconds = 300 } = options;
    if (paths.length === 0) return { ok: true };
    const codes = new Map((await conflicts(loc, { timeoutSeconds })).map(c => [c.path, c.code]));

    let side = null;
    if (choice === 'mine' || choice === 'theirs') {
        const swap = await rebasing(loc, timeoutSeconds);
        side = (choice === 'mine') !== swap ? 'ours' : 'theirs';
    } else if (choice !== 'working') {
        throw new Error(`unknown choice '${choice}'`);
    }

    const remove = [];
    const checkout = [];
    const add = [];
    for (const rel of paths) {
        const code = codes.get(rel);
        if (!code) continue; // already resolved
        if (side && deletedBy(code)[side]) remove.push(rel);
        else if (side) checkout.push(rel);
        else if (existsSync(path.join(loc.path, rel))) add.push(rel);
        else remove.push(rel);
    }

    const steps = [
        checkout.length && ['checkout', `--${side}`, '--', ...checkout],
        [...checkout, ...add].length && ['add', '--', ...checkout, ...add],
        remove.length && ['rm', '--quiet', '--', ...remove],
    ].filter(Boolean);
    for (const args of steps) {
        const result = await git(loc, args, { timeoutSeconds });
        if (!result.ok) return { ok: false, message: firstLines(result.stderr) };
    }
    return { ok: true };
}

// The working-copy path a porcelain v1 status line names: the new name of a
// rename or copy, unquoted where git quoted it (spaces in older gits, control
// and non-ASCII characters as octal escapes).
export function statusPath(line) {
    let rel = line.slice(3);
    if (/^[RC]/.test(line) && rel.includes(' -> ')) rel = rel.slice(rel.lastIndexOf(' -> ') + 4);
    return unquote(rel);
}

// The old name of a rename or copy line, else null.
function statusOldPath(line) {
    const rel = line.slice(3);
    if (!/^[RC]/.test(line) || !rel.includes(' -> ')) return null;
    return unquote(rel.slice(0, rel.lastIndexOf(' -> ')));
}

function unquote(rel) {
    if (!rel.startsWith('"')) return rel;
    const bytes = [];
    const simple = { n: 10, t: 9, r: 13, '"': 34, '\\': 92, a: 7, b: 8, f: 12, v: 11 };
    for (let i = 1; i < rel.length - 1; i++) {
        if (rel[i] !== '\\') {
            bytes.push(...Buffer.from(rel[i]));
        } else if (/[0-7]/.test(rel[i + 1])) {
            bytes.push(parseInt(rel.slice(i + 1, i + 4), 8));
            i += 3;
        } else {
            bytes.push(simple[rel[i + 1]] ?? rel.charCodeAt(i + 1));
            i++;
        }
    }
    return Buffer.from(bytes).toString('utf8');
}

// A file as last committed (HEAD), as raw bytes; empty when HEAD has no such
// file (added, untracked) so a diff against it shows the whole file as new.
export function base(loc, rel) {
    return new Promise(resolve => {
        execFile('git', ['show', `HEAD:./${rel}`], { cwd: loc.path, encoding: 'buffer', maxBuffer: 256 * 1024 * 1024, windowsHide: true },
            (err, stdout) => resolve(err ? Buffer.alloc(0) : stdout));
    });
}

// The file's changes against HEAD (staged and unstaged together) as a unified
// diff, through git's own filters so autocrlf doesn't make every line differ.
// Empty when git has nothing to say (an untracked file); null when it failed.
export async function diff(loc, rel, options = {}) {
    const result = await git(loc, ['-c', 'core.quotepath=off', 'diff', '--no-color', '--no-ext-diff', 'HEAD', '--', rel], options);
    return result.ok ? result.stdout : null;
}

// Ignores an untracked file or folder: an entry for exactly that path, anchored
// at the root, appended to the root .gitignore (made if missing). Glob
// characters are escaped so the entry matches the name literally (the leading
// / already keeps a # or ! from meaning anything); a real folder gets a
// trailing / so a file of that name is not hidden. Returns { ok, file, entry } or { ok: false, message }.
export async function ignore(loc, rel, { isDir = false } = {}) {
    const slashed = rel.replace(/\\/g, '/');
    const entry = '/' + slashed.replace(/[\\*?[]/g, '\\$&').replace(/ $/, '\\ ') + (isDir ? '/' : '');
    const file = path.join(loc.path, '.gitignore');
    let text = '';
    try {
        text = await readFile(file, 'utf8');
    } catch {}
    if (!text.split(/\r?\n/).includes(entry)) {
        // Keep the file's own line endings, and start on a fresh line.
        const eol = text.includes('\r\n') ? '\r\n' : '\n';
        await appendFile(file, (text && !/\n$/.test(text) ? eol : '') + entry + eol, 'utf8');
    }
    // A later ! rule, say, could still let it through.
    const check = await git(loc, ['check-ignore', '-q', '--', slashed]);
    if (!check.ok) return { ok: false, message: `added ${entry} to .gitignore, but git still does not ignore it (a later ! rule?)` };
    return { ok: true, file: '.gitignore', entry };
}
