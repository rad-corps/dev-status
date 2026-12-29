// Minimal gh-style flag parser.
//
// spec maps canonical flag names to a descriptor:
//   { type: 'string' | 'bool', alias: '-x' }
// Long form is derived from the key (e.g. 'title' -> '--title').
// Returns { flags, positional } where flags is keyed by canonical name.
export function parseArgs(argv, spec) {
    const longLookup = {};
    const shortLookup = {};
    for (const [name, desc] of Object.entries(spec)) {
        longLookup[`--${name}`] = name;
        if (desc.alias) shortLookup[desc.alias] = name;
    }

    const flags = {};
    const positional = [];

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        let name;
        let inlineValue;

        if (arg.startsWith('--')) {
            const eq = arg.indexOf('=');
            if (eq !== -1) {
                name = longLookup[arg.slice(0, eq)];
                inlineValue = arg.slice(eq + 1);
            } else {
                name = longLookup[arg];
            }
        } else if (arg.startsWith('-') && arg.length > 1) {
            name = shortLookup[arg];
        } else {
            positional.push(arg);
            continue;
        }

        if (!name) {
            throw new Error(`Unknown flag: ${arg}`);
        }

        const desc = spec[name];
        if (desc.type === 'bool') {
            flags[name] = true;
        } else {
            flags[name] = inlineValue !== undefined ? inlineValue : argv[++i];
            if (flags[name] === undefined) {
                throw new Error(`Flag ${arg} requires a value`);
            }
        }
    }

    return { flags, positional };
}
