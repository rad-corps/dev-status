// Config loading, discovery and nesting derivation.
//
// Locations are DISCOVERED, not listed: the config names a few roots to scan and
// the tool finds every git and svn working copy beneath them on each run. A full
// scan of a couple of roots at depth 3 costs ~40ms, so there is no cache and no
// staleness -- what clean protects is always what is actually on disk right now.
//
// That matters most for nesting. D:\game\bin\assets and D:\game_old\bin\assets
// are svn working copies inside git repos whose .gitignore ignores bin/, so a
// plain `git clean -xdf` in either parent deletes the whole checkout. Because the
// relationship is derived from the scan, a newly cloned nested checkout is
// protected the first time dev runs, with nothing to remember and nothing to edit.
import { readFile, writeFile } from 'node:fs/promises';
import { readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

// DEV_CONFIG points the tool at an alternative config. Intended for testing the
// destructive paths against a scratch repo instead of real work.
export const CONFIG_PATH = process.env.DEV_CONFIG || path.win32.join(HERE, 'config.json');
export const EXAMPLE_PATH = path.win32.join(HERE, 'config.example.json');

export const DEFAULT_OPTIONS = {
    concurrency: 16,
    timeoutSeconds: 60,
    fetchTtlMinutes: 10,
    pollSeconds: 10,
    pathStyle: 'windows',
    claudeCommand: 'claude',
};
export const PATH_STYLES = ['windows', 'posix'];
export const DEFAULT_DEPTH = 3;

// Never descend into these. Bare .git/.svn contain no working copies, and
// node_modules is a deep tree that never holds one either.
const SKIP_DIRS = new Set([
    '.git',
    '.svn',
    'node_modules',
    '$RECYCLE.BIN',
    'System Volume Information',
]);

// Local state that lives inside a tracked repo but cannot be recovered from the
// remote. `git clean -xdf` there would otherwise delete a tool's machine-local
// config.json, dev's own included -- the roots that decide what clean even looks at.
// bin/.dev is where the standalone package (pack.mjs) keeps dev.
const SELF_PROTECTED = ['scripts/.dev', 'scripts/.tcl', 'bin/.dev'];

// Comparison key for path containment. Windows paths are case-insensitive and
// may be written with either separator or a trailing slash; resolve() collapses
// separators and strips any trailing one.
function normalise(p) {
    return path.win32.resolve(p).toLowerCase();
}

// How a path is shown: as-is (D:\game\bin), or git-bash style (/d/game/bin),
// which can also be pasted straight into a bash command line unquoted.
export function displayPath(p, style) {
    if (style !== 'posix') return p;
    const drive = p.match(/^([A-Za-z]):[\\/]*(.*)$/);
    const rest = (drive ? drive[2] : p).split(/[\\/]+/).filter(Boolean).join('/');
    if (drive) return `/${drive[1].toLowerCase()}${rest ? '/' + rest : ''}`;
    return /^[\\/]{2}/.test(p) ? `//${rest}` : rest;
}

function isUnder(child, parent) {
    return child !== parent && child.startsWith(parent + path.win32.sep);
}

function markerFor(dir) {
    if (existsSync(path.win32.join(dir, '.git'))) return 'git';
    if (existsSync(path.win32.join(dir, '.svn'))) return 'svn';
    return null;
}

// Walk to a bounded depth collecting working-copy markers. Descent continues
// through a match, because the checkouts most at risk are the ones nested inside
// another repo.
export async function discover(root, maxDepth = DEFAULT_DEPTH) {
    const found = [];

    async function walk(dir, depth) {
        const vcs = markerFor(dir);
        if (vcs) found.push({ path: dir, vcs });
        if (depth >= maxDepth) return;

        let entries;
        try {
            entries = await readdir(dir, { withFileTypes: true });
        } catch {
            return; // unreadable or vanished mid-scan; not worth failing the run
        }

        for (const entry of entries) {
            if (!entry.isDirectory() || SKIP_DIRS.has(entry.name)) continue;
            await walk(path.win32.join(dir, entry.name), depth + 1);
        }
    }

    await walk(path.win32.resolve(root), 0);
    return found;
}

function nameFor(entry, taken) {
    const base = path.win32.basename(entry.path).toLowerCase();
    if (!taken.has(base)) return base;

    // A nested checkout often shares a basename with another -- both
    // D:\game\bin\game and D:\game_old\bin\game are just "game". Qualify
    // with the top-level directory so they come out as game-svn and
    // game_old-svn rather than game-svn and game-svn2.
    const parts = entry.path.split(/[\\/]+/).filter(Boolean);
    const top = (parts.length > 1 ? parts[1] : base).toLowerCase();
    const qualified = `${top}-${entry.vcs}`;
    if (!taken.has(qualified)) return qualified;

    let n = 2;
    while (taken.has(`${qualified}${n}`)) n++;
    return `${qualified}${n}`;
}

export async function readRawConfig() {
    if (!existsSync(CONFIG_PATH)) return null;
    let raw;
    try {
        raw = JSON.parse(await readFile(CONFIG_PATH, 'utf8'));
    } catch (err) {
        throw new Error(`Could not parse ${CONFIG_PATH}: ${err.message}`);
    }

    // The format from before roots: an explicit `locations` list, with targets
    // that opted every svn branch in to UNMERGED. Nothing in it is worth
    // migrating, so it is replaced with a fresh config and set up again.
    if (!Array.isArray(raw.roots)) {
        raw = emptyRawConfig();
        await saveConfig(raw);
        process.stderr.write(
            `Replaced ${CONFIG_PATH}: it was in the old format (a locations list, no roots).\n`
        );
    }
    return raw;
}

export async function saveConfig(raw) {
    await writeFile(CONFIG_PATH, JSON.stringify(raw, null, 2) + '\n', 'utf8');
}

// A root as typed, tidied for storing: an uppercase drive letter (paths found
// under a root inherit its spelling, so d:\ would show every path as d:\...),
// and a bare drive given its separator -- on Windows `T:` alone means the
// current directory on T:, which is never what is meant here.
export function tidyRoot(root) {
    let r = root.trim().replace(/^"(.*)"$/, '$1');
    // git-bash style, as path-style posix shows paths: /d/game -> D:\game.
    // (Typed into the TUI it reaches us as-is; on a command line git bash has
    // already converted it.)
    r = r.replace(/^\/([a-z])(?=\/|$)\/?/i, (_, drive) => `${drive}:\\`);
    r = r.replace(/^([a-z]):/, (_, drive) => `${drive.toUpperCase()}:`);
    if (/^[A-Za-z]:$/.test(r)) r += '\\';
    return r;
}

export const NO_ROOTS_HELP =
    'Add a directory to scan for working copies:\n' +
    '  dev                          (in a terminal: asks for one)\n' +
    '  dev config roots add D:\\src';

// A fresh config file's contents, as `dev config init` writes it.
export function emptyRawConfig() {
    return { roots: [], depth: DEFAULT_DEPTH, skip: [], overrides: {}, options: { ...DEFAULT_OPTIONS } };
}

// `allowEmpty` returns an empty config instead of failing when there is no
// config file, for the status view, which then asks for a root.
export async function loadConfig({ allowEmpty = false } = {}) {
    const raw = await readRawConfig();
    if (!raw) {
        if (allowEmpty) return buildConfig(emptyRawConfig());
        throw new Error(`No config at ${CONFIG_PATH}\n${NO_ROOTS_HELP}`);
    }
    const config = await buildConfig(raw);
    if (!allowEmpty && config.roots.length === 0 && config.locations.length === 0) {
        throw new Error(`No roots are configured.\n${NO_ROOTS_HELP}`);
    }
    return config;
}

export async function buildConfig(raw) {
    const options = { ...DEFAULT_OPTIONS, ...(raw.options || {}) };
    const depth = raw.depth ?? DEFAULT_DEPTH;
    const roots = Array.isArray(raw.roots) ? raw.roots : [];

    const overrides = {};
    for (const [key, value] of Object.entries(raw.overrides || {})) {
        overrides[normalise(key)] = value;
    }
    const skip = (Array.isArray(raw.skip) ? raw.skip : []).map(normalise);

    const seen = new Set();
    const entries = [];
    const missingRoots = [];

    for (const root of roots) {
        if (!existsSync(root)) {
            // An unmounted VeraCrypt volume is an expected state, not an error.
            missingRoots.push(root);
            continue;
        }
        for (const entry of await discover(root, depth)) {
            const key = normalise(entry.path);
            if (seen.has(key)) continue;
            seen.add(key);
            entries.push(entry);
        }
    }

    // Escape hatch for a working copy that lives outside every root.
    for (const entry of raw.locations || []) {
        if (!entry || typeof entry.path !== 'string') continue;
        const key = normalise(entry.path);
        if (seen.has(key) || !existsSync(entry.path)) continue;
        seen.add(key);
        entries.push({ path: entry.path, vcs: entry.vcs || markerFor(entry.path) });
        if (entry.target !== undefined || entry.keep || entry.enabled !== undefined) {
            overrides[key] = { ...entry, ...(overrides[key] || {}) };
        }
    }

    // Sort by path so names are assigned deterministically run to run.
    entries.sort((a, b) => {
        const x = a.path.toLowerCase();
        const y = b.path.toLowerCase();
        return x < y ? -1 : x > y ? 1 : 0;
    });

    const taken = new Set();
    const locations = entries
        .filter(entry => entry.vcs === 'git' || entry.vcs === 'svn')
        .map(entry => {
            const key = normalise(entry.path);
            const override = overrides[key] || {};
            const name = override.name || nameFor(entry, taken);
            taken.add(name);

            const skipped =
                override.enabled === false || skip.some(s => key === s || isUnder(key, s));

            return {
                name,
                path: entry.path,
                vcs: entry.vcs,
                // svn's merge target (opt-in; absent means no UNMERGED). git
                // targets live in the repo's own config -- see targets.mjs.
                target: typeof override.target === 'string' ? override.target : undefined,
                enabled: !skipped,
                keep: Array.isArray(override.keep) ? override.keep : [],
                timeoutSeconds: override.timeoutSeconds,
                key,
                display: displayPath(entry.path, options.pathStyle),
            };
        });

    deriveNesting(locations);
    return { locations, options, roots, depth, missingRoots };
}

function relativePattern(loc, target) {
    // Repo-relative with NO leading slash. Both '/bin/assets' and 'bin/assets'
    // anchor correctly when git receives them verbatim, but a leading slash is
    // rewritten by MSYS path conversion if the pattern ever reaches git through
    // a shell -- in which case it silently matches nothing and the nested
    // working copy is deleted wholesale. The unanchored-looking form is immune,
    // and a pattern containing an interior slash is still root-anchored, so it
    // does not over-match (bin/assets spares bin/assets but not src/tools/bin).
    return path.win32.relative(loc.path, target).split(path.win32.sep).join('/');
}

// Populate `children` (locations living inside this one) and `excludes`
// (repo-relative paths that keep `git clean` away from them).
export function deriveNesting(locations) {
    for (const loc of locations) {
        const children = locations.filter(other => isUnder(other.key, loc.key));
        loc.children = children;
        // How many locations contain this one. Used to clean the innermost
        // working copy first.
        loc.depth = locations.filter(other => isUnder(loc.key, other.key)).length;

        const derived = children.map(child => relativePattern(loc, child.path));

        // Anything under this location that holds a tool's own state.
        const self = SELF_PROTECTED.filter(rel =>
            existsSync(path.win32.join(loc.path, rel.split('/').join(path.win32.sep)))
        );

        loc.excludes = [...new Set([...derived, ...self, ...loc.keep])];
    }
}

// Separators removed, for recognising a path whose backslashes the shell ate:
// unquoted in bash, D:\my_game reaches us as D:my_game.
function flatten(p) {
    return p.replace(/[\\/]+/g, '').toLowerCase();
}

// A location by name or path. Paths may be Windows-style, posix-style (git bash
// has already turned /d/game into D:/game by the time it reaches node), or
// missing their backslashes.
export function findLocation(config, nameOrPath) {
    const key = normalise(nameOrPath);
    const match = config.locations.find(loc => loc.name === nameOrPath || loc.key === key);
    if (match) return match;

    const flat = flatten(nameOrPath);
    const loose = config.locations.filter(loc => flatten(loc.path) === flat);
    if (loose.length === 1) return loose[0];

    const known = config.locations.map(loc => loc.name).join(', ');
    throw new Error(`Unknown location '${nameOrPath}'. Known: ${known}.`);
}

export function selectLocations(config, names) {
    if (!names || names.length === 0) return config.locations.filter(loc => loc.enabled);
    return names.map(name => findLocation(config, name));
}

export { normalise, isUnder };
