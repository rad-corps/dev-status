// dev config -- manage the roots to scan and the handful of per-repo exceptions.
//
// There is no location list to maintain. The config names roots; every git and
// svn working copy beneath them is found on each run.
import { existsSync } from 'node:fs';
import { parseArgs } from './args.mjs';
import {
    CONFIG_PATH,
    DEFAULT_DEPTH,
    DEFAULT_OPTIONS,
    PATH_STYLES,
    buildConfig,
    findLocation,
    loadConfig,
    normalise,
    tidyRoot,
    readRawConfig,
    saveConfig,
} from './config.mjs';
import { runOut } from './exec.mjs';
import { renderTable, paint } from './table.mjs';
import { NONE, readGitTargets, setGitTarget, setSvnTarget } from './targets.mjs';
import { COLUMNS, visibleColumns } from './status.mjs';

const SPEC = {
    root: { type: 'string' },
    depth: { type: 'string' },
    force: { type: 'bool' },
    'this-branch': { type: 'bool' },
};

async function currentRaw() {
    return (await readRawConfig()) || { roots: [], options: { ...DEFAULT_OPTIONS } };
}

async function init(argv) {
    const { flags } = parseArgs(argv, SPEC);

    if (existsSync(CONFIG_PATH) && !flags.force) {
        throw new Error(`${CONFIG_PATH} already exists. Pass --force to overwrite it.`);
    }

    const roots = flags.root ? flags.root.split(',').map(r => r.trim()).filter(Boolean) : [];
    if (roots.length === 0) throw new Error('Name the directories to scan: dev config init --root D:\\src,C:\\tools');
    const depth = flags.depth ? Number(flags.depth) : DEFAULT_DEPTH;

    const raw = { roots, depth, skip: [], overrides: {}, options: { ...DEFAULT_OPTIONS } };
    await saveConfig(raw);

    console.log(`Wrote ${CONFIG_PATH}`);
    console.log(`Scanning ${roots.join(', ')} to depth ${depth}:\n`);
    await show();
}

async function roots(argv) {
    const raw = await currentRaw();
    raw.roots = raw.roots || [];

    if (argv.length === 0) {
        console.log(raw.roots.join('\n') || '(none)');
        return;
    }

    const [action, ...rest] = argv;
    if (action === 'add') {
        for (const root of rest.map(tidyRoot)) {
            if (!raw.roots.some(r => normalise(r) === normalise(root))) raw.roots.push(root);
        }
    } else if (action === 'remove') {
        const drop = rest.map(normalise);
        raw.roots = raw.roots.filter(r => !drop.includes(normalise(r)));
    } else {
        throw new Error('Usage: dev config roots [add|remove <path>...]');
    }

    await saveConfig(raw);
    console.log(`roots: ${raw.roots.join(', ') || '(none)'}`);
}

async function resolveOne(nameOrPath) {
    return findLocation(await loadConfig(), nameOrPath);
}

async function pathStyle(argv) {
    const raw = await currentRaw();
    const [style] = argv;
    if (!style) {
        console.log(raw.options?.pathStyle || DEFAULT_OPTIONS.pathStyle);
        return;
    }
    if (!PATH_STYLES.includes(style)) {
        throw new Error(`Usage: dev config path-style [${PATH_STYLES.join('|')}]`);
    }
    raw.options = { ...(raw.options || {}), pathStyle: style };
    await saveConfig(raw);
    console.log(`path-style: ${style}`);
}

const COLUMNS_USAGE = `Usage: dev config columns                  list them, shown first
       dev config columns hide URL TARGET  hide some
       dev config columns show URL         show some (added before NOTES)
       dev config columns set REPO KEY ... exactly these, in this order
       dev config columns reset            every column, default order`;

// Which status columns show, and in what order (options.columns). The status
// view's v panel edits the same setting. PATH and NOTES are always shown.
async function columns(argv) {
    const raw = await currentRaw();
    const [action, ...names] = argv;
    const wanted = names.map(name => name.toUpperCase());
    const unknown = wanted.filter(name => !COLUMNS.some(c => c.name === name));
    if (unknown.length) throw new Error(`Unknown column ${unknown.join(', ')}. Columns: ${COLUMNS.map(c => c.name).join(', ')}.`);
    const locked = wanted.filter(name => COLUMNS.find(c => c.name === name).locked);
    if (locked.length && action !== 'set') throw new Error(`${locked.join(' and ')} always show${locked.length === 1 ? 's' : ''}.`);

    const current = visibleColumns(raw.options).filter(name => !COLUMNS.find(c => c.name === name).locked);
    let chosen;
    if (!action) chosen = undefined;
    else if (action === 'hide' && wanted.length) chosen = current.filter(name => !wanted.includes(name));
    else if (action === 'show' && wanted.length) chosen = [...current, ...wanted.filter(name => !current.includes(name))];
    else if (action === 'set' && wanted.length) chosen = wanted.filter(name => !locked.includes(name));
    else if (action === 'reset' && !wanted.length) chosen = null;
    else throw new Error(COLUMNS_USAGE);

    if (chosen !== undefined) {
        raw.options = { ...(raw.options || {}) };
        if (chosen) raw.options.columns = chosen;
        else delete raw.options.columns;
        await saveConfig(raw);
    }

    const shown = visibleColumns(raw.options);
    console.log(
        renderTable(
            ['COLUMN', 'SHOWN', 'ABOUT'],
            [
                ...shown.map(name => COLUMNS.find(c => c.name === name)),
                ...COLUMNS.filter(c => !shown.includes(c.name)),
            ].map(c => [
                shown.includes(c.name) ? c.name : { text: c.name, colour: 'dim' },
                c.locked ? { text: 'always', colour: 'dim' } : shown.includes(c.name) ? { text: 'yes', colour: 'green' } : { text: 'no', colour: 'dim' },
                { text: c.about, colour: 'dim' },
            ])
        )
    );
}

async function setTarget(argv) {
    const { flags, positional } = parseArgs(argv, SPEC);
    const [nameOrPath, value] = positional;
    if (!nameOrPath || !value) {
        throw new Error(
            'Usage: dev config set-target <name|path> <branch>         the repo default (git) or the target (svn)\n' +
            '       dev config set-target <name|path> <branch> --this-branch   only the branch checked out now\n' +
            '       dev config set-target <name|path> none            an integration line: no UNMERGED\n' +
            '       dev config set-target <name|path> auto            clear it (git falls back to origin/HEAD)\n' +
            'Interactively: press t on a row in `dev status`.'
        );
    }

    const loc = await resolveOne(nameOrPath);
    const clear = value === 'auto';

    if (loc.vcs === 'svn') {
        if (flags['this-branch']) throw new Error('--this-branch is for git; an svn working copy has one branch.');
        const stored = await setSvnTarget(loc, clear ? null : value);
        console.log(`${loc.name}: ${stored ? `target set to ${stored}` : 'target cleared (no UNMERGED)'}`);
        return;
    }

    let branch = null;
    if (flags['this-branch']) {
        branch = await runOut('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: loc.path });
        if (!branch) throw new Error(`${loc.name}: no branch checked out (detached HEAD?)`);
    }
    await setGitTarget(loc, { branch, value: clear ? null : value });
    const scope = branch ? `branch ${branch}` : 'repo default';
    console.log(
        `${loc.name} (${scope}): ` +
            (clear ? 'cleared' : value.toLowerCase() === NONE ? 'none -- an integration line' : `target ${value}`)
    );
}

async function skip(argv) {
    const [nameOrPath] = argv;
    if (!nameOrPath) throw new Error('Usage: dev config skip <name|path>');

    const loc = await resolveOne(nameOrPath);
    const raw = await currentRaw();
    raw.skip = raw.skip || [];
    if (!raw.skip.some(s => normalise(s) === loc.key)) raw.skip.push(loc.path);
    await saveConfig(raw);
    console.log(`${loc.name}: skipped (${loc.path})`);
}

async function unskip(argv) {
    const [nameOrPath] = argv;
    if (!nameOrPath) throw new Error('Usage: dev config unskip <name|path>');

    // Resolve through the discovered set rather than normalising the argument
    // directly: a bare name is not a path, and normalise() would resolve it
    // against the current directory instead of matching the skip entry.
    const loc = await resolveOne(nameOrPath);

    const raw = await currentRaw();
    const before = (raw.skip || []).length;
    raw.skip = (raw.skip || []).filter(s => normalise(s) !== loc.key);

    if (raw.overrides) {
        for (const [key, value] of Object.entries(raw.overrides)) {
            if (normalise(key) === loc.key && value.enabled === false) delete value.enabled;
        }
    }

    await saveConfig(raw);
    console.log(
        before === raw.skip.length ? `${loc.name} was not skipped` : `${loc.name}: unskipped`
    );
}

async function show() {
    const raw = await currentRaw();
    const config = await buildConfig(raw);

    console.log(`${CONFIG_PATH}`);
    console.log(
        `roots: ${(config.roots || []).join(', ') || '(none)'}   depth: ${config.depth}\n`
    );

    for (const missing of config.missingRoots || []) {
        console.log(paint(`  ${missing} is not present -- skipped`, 'dim'));
    }

    if (config.locations.length === 0) {
        console.log('No working copies found. Add a root with: dev config roots add <path>');
        return;
    }

    // git targets live in each repo's config; read them all at once.
    const gitTargets = await Promise.all(
        config.locations.map(loc => (loc.vcs === 'git' && existsSync(loc.path) ? readGitTargets(loc) : null))
    );
    const targetCell = (loc, i) => {
        const auto = { text: loc.vcs === 'git' ? '(origin/HEAD)' : '-', colour: 'dim' };
        if (loc.vcs !== 'git') return loc.target || auto;
        const settings = gitTargets[i];
        if (!settings) return auto;
        const perBranch = Object.keys(settings.branches).length;
        const extra = perBranch ? ` +${perBranch} per-branch` : '';
        if (!settings.repo) return perBranch ? { text: `(origin/HEAD)${extra}`, colour: 'dim' } : auto;
        return settings.repo.toLowerCase() === NONE ? { text: `none${extra}`, colour: 'dim' } : settings.repo + extra;
    };

    console.log(
        renderTable(
            ['PATH', 'VCS', 'NAME', 'TARGET', 'PROTECTS'],
            config.locations.map((loc, i) => [
                loc.enabled ? loc.display : { text: loc.display, colour: 'dim' },
                loc.vcs,
                loc.name,
                targetCell(loc, i),
                loc.excludes.length
                    ? { text: loc.excludes.join(', '), colour: 'cyan' }
                    : { text: '-', colour: 'dim' },
            ])
        )
    );

    const skipped = config.locations.filter(loc => !loc.enabled);
    if (skipped.length > 0) {
        console.log(paint(`\nskipped: ${skipped.map(l => l.name).join(', ')}`, 'dim'));
    }
}

const COMMANDS = {
    init,
    roots,
    'set-target': setTarget,
    skip,
    unskip,
    'path-style': pathStyle,
    columns,
    show,
    list: show,
};

export default async function config(argv) {
    const [sub, ...rest] = argv;
    const command = COMMANDS[sub];
    if (!command) {
        throw new Error(
            `Unknown config command '${sub ?? ''}'. Use: ${Object.keys(COMMANDS).join(', ')}.`
        );
    }
    return command(rest);
}
