// Merge targets: what a branch is waiting to land on, so UNMERGED can count
// what has not landed yet.
//
// git keeps them in the repo's own config, so they travel with the checkout
// and need no entry in dev's config:
//   branch.<name>.dev-target   for one branch -- the most specific, wins
//   dev.target                 the repo's default for every other branch
// The value `none` says the branch IS an integration line (a maintenance
// branch, development itself) with nothing to be unmerged into. With neither
// set, origin/HEAD is the guess.
//
// svn keeps them in dev's config as overrides[path].target. UNMERGED is opt-in
// there, so no target simply means no count.
import { run, runOut, lines } from './exec.mjs';
import { readRawConfig, saveConfig, emptyRawConfig, normalise } from './config.mjs';

export const NONE = 'none';
const REPO_KEY = 'dev.target';
const branchKey = branch => `branch.${branch}.dev-target`;

// Both levels in one call. Section and variable names come back lowercased;
// the branch name (the subsection) keeps its case.
export async function readGitTargets(loc, timeoutSeconds) {
    const out = await runOut(
        'git',
        ['config', '--get-regexp', '^(dev\\.target|branch\\..+\\.dev-target)$'],
        { cwd: loc.path, timeoutSeconds }
    );
    const settings = { repo: null, branches: {} };
    for (const line of lines(out)) {
        const space = line.indexOf(' ');
        const key = space < 0 ? line : line.slice(0, space);
        const value = space < 0 ? '' : line.slice(space + 1).trim();
        if (!value) continue;
        if (key === REPO_KEY) settings.repo = value;
        else settings.branches[key.slice('branch.'.length, -'.dev-target'.length)] = value;
    }
    return settings;
}

// { target, source, none }: source is 'branch', 'repo' or 'origin/HEAD'.
// `none` is a deliberate "no target", as opposed to one nobody has set.
export function pickGitTarget(settings, branch, originHead) {
    const set = (value, source) =>
        value.toLowerCase() === NONE
            ? { target: null, source, none: true }
            : { target: value, source, none: false };
    if (branch && settings.branches[branch]) return set(settings.branches[branch], 'branch');
    if (settings.repo) return set(settings.repo, 'repo');
    if (originHead) return { target: originHead, source: 'origin/HEAD', none: false };
    return { target: null, source: null, none: false };
}

// Set or clear (value null) a git target, for one branch or the whole repo.
export async function setGitTarget(loc, { branch = null, value }) {
    const key = branch ? branchKey(branch) : REPO_KEY;
    const args = value === null ? ['config', '--unset', key] : ['config', key, value];
    const result = await run('git', args, { cwd: loc.path });
    // --unset exits 5 when there was nothing to unset, which is fine.
    if (!result.ok && !(value === null && !result.stderr)) {
        throw new Error(`git config ${key}: ${result.stderr || 'failed'}`);
    }
}

// Branches on origin, the likely targets first.
const LIKELY = ['main', 'master', 'development', 'develop', 'dev', 'trunk'];
export async function remoteBranches(loc, timeoutSeconds) {
    const out = await runOut(
        'git',
        ['for-each-ref', '--format=%(refname:short)', 'refs/remotes/origin/'],
        { cwd: loc.path, timeoutSeconds }
    );
    const names = lines(out)
        .filter(ref => ref.startsWith('origin/'))
        .map(ref => ref.slice('origin/'.length))
        .filter(name => name !== 'HEAD');
    const rank = name => {
        const i = LIKELY.indexOf(name);
        return i < 0 ? LIKELY.length : i;
    };
    return names.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

// A repo-relative svn URL from what reached us. Git bash's path conversion
// turns ^/trunk into ^C:/Program Files/Git/trunk before node sees it, quoted or
// not, so recover the part from trunk|branches|tags onward. A bare "trunk" or
// "branches/x" is accepted too.
export function svnTarget(value) {
    if (value.startsWith('^/') || /^[a-z]+:\/\//i.test(value)) return value;
    const rest = value.match(/(?:^|[\\/])((?:trunk|branches|tags)(?:[\\/].*)?)$/);
    if (!rest) {
        throw new Error(`'${value}' is not an svn location. Use e.g. ^/trunk or ^/branches/<name>.`);
    }
    return '^/' + rest[1].replace(/\\/g, '/');
}

// Set or clear (value null) an svn target in dev's config. Returns what was
// stored.
export async function setSvnTarget(loc, value) {
    const raw = (await readRawConfig()) || emptyRawConfig();
    raw.overrides = raw.overrides || {};
    // Keys are matched normalised, so reuse however the entry was spelt.
    const key = Object.keys(raw.overrides).find(k => normalise(k) === loc.key) || loc.path;
    const entry = { ...(raw.overrides[key] || {}) };
    let stored = null;
    if (value === null || value.toLowerCase() === NONE) delete entry.target;
    else entry.target = stored = svnTarget(value);
    if (Object.keys(entry).length) raw.overrides[key] = entry;
    else delete raw.overrides[key];
    await saveConfig(raw);
    return stored;
}
