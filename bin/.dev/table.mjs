// Aligned, optionally coloured table output.
//
// Colour follows the convention already used by scripts/tpcat and
// scripts/log_highlight, written here as \x1b escapes rather than raw bytes.
// It is suppressed when stdout is not a TTY (so `dev status | grep` and --json
// stay clean) and when NO_COLOR is set.

const ENABLED = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;

const CODES = {
    red: '\x1b[0;31m',
    green: '\x1b[0;32m',
    yellow: '\x1b[0;33m',
    cyan: '\x1b[0;36m',
    dim: '\x1b[2m',
    bold: '\x1b[1m',
};
const NC = '\x1b[0m';

export function paint(text, colour) {
    if (!ENABLED || !colour || !CODES[colour]) return text;
    return `${CODES[colour]}${text}${NC}`;
}

// A cell is either a plain string or { text, colour }. Widths are measured on
// the uncoloured text, so padding stays correct once escapes are added.
function cellText(cell) {
    return cell === null || cell === undefined ? '' : String(cell.text ?? cell);
}

function cellColour(cell) {
    return cell && typeof cell === 'object' ? cell.colour : undefined;
}

export function renderTable(headers, rows) {
    const widths = headers.map((header, i) => {
        const longest = rows.reduce((max, row) => Math.max(max, cellText(row[i]).length), 0);
        return Math.max(String(header).length, longest);
    });

    const out = [];
    out.push(
        paint(
            headers.map((header, i) => String(header).padEnd(widths[i])).join('  ').trimEnd(),
            'bold'
        )
    );

    for (const row of rows) {
        const cells = row.map((cell, i) => {
            const text = cellText(cell);
            // Pad before colouring so escape sequences never count toward width.
            const padded = i === row.length - 1 ? text : text.padEnd(widths[i]);
            return paint(padded, cellColour(cell));
        });
        out.push(cells.join('  ').trimEnd());
    }

    return out.join('\n');
}
