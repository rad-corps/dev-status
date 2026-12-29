// Symbolic links and junctions inside working copies.
//
// Plugins are often installed by linking their folders in from another repo:
// D:\game\plugins\weather -> D:\weather\plugin
// A clean must never follow such a link. Tested with svn 1.14 on Windows:
//
//  * `svn cleanup --remove-ignored` deletes a link's TARGET contents when the
//    link sits inside an ignored folder it removes.
//  * a versioned folder replaced by a link (install.ps1 offers to do exactly
//    that) is seen *through*: the target's files show up as unversioned, and
//    `svn cleanup --remove-unversioned` deletes them.
//  * a link that is itself the ignored item makes svn fail outright with
//    "Access is denied", part-way through a clean.
//
// git clean removes links without following them, but still uninstalls them.
// So links are kept, and nothing here ever descends into one. Node reports
// both symbolic links and junctions as isSymbolicLink() from lstat.
import { lstatSync, readdirSync, readlinkSync, rmdirSync, unlinkSync, chmodSync } from 'node:fs';
import path from 'node:path';

export function isLink(p) {
    try {
        return lstatSync(p).isSymbolicLink();
    } catch {
        return false;
    }
}

export function linkTarget(p) {
    try {
        return readlinkSync(p);
    } catch {
        return '?';
    }
}

// The first link on the way from `root` down to `rel` (inclusive), as a
// root-relative path, or null. `cache` remembers answers across calls.
export function linkOnPath(root, rel, cache = new Map()) {
    const parts = rel.split(/[\\/]+/).filter(Boolean);
    let sofar = '';
    for (const part of parts) {
        sofar = sofar ? `${sofar}/${part}` : part;
        if (!cache.has(sofar)) cache.set(sofar, isLink(path.join(root, sofar)));
        if (cache.get(sofar)) return sofar;
    }
    return null;
}

// Links anywhere beneath a real directory, without following any of them.
export function linksBeneath(dir) {
    const found = [];
    const walk = d => {
        let entries;
        try {
            entries = readdirSync(d, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            const p = path.join(d, entry.name);
            if (entry.isSymbolicLink()) found.push(p);
            else if (entry.isDirectory()) walk(p);
        }
    };
    if (!isLink(dir)) walk(dir);
    return found;
}

// Remove a link itself. A directory link or junction is removed with rmdir,
// which deletes the reparse point and never touches what it points at.
function removeLink(p) {
    try {
        unlinkSync(p);
    } catch (err) {
        if (err.code === 'EPERM' || err.code === 'EISDIR') rmdirSync(p);
        else throw err;
    }
}

function removeFile(p) {
    try {
        unlinkSync(p);
    } catch (err) {
        if (err.code !== 'EPERM') throw err;
        chmodSync(p, 0o666); // read-only files
        unlinkSync(p);
    }
}

// Recursive delete that removes links instead of entering them -- what
// `svn cleanup --remove-*` should have done.
export function removeSafely(p) {
    const stat = lstatSync(p);
    if (stat.isSymbolicLink()) return removeLink(p);
    if (!stat.isDirectory()) return removeFile(p);
    for (const entry of readdirSync(p)) removeSafely(path.join(p, entry));
    rmdirSync(p);
}
