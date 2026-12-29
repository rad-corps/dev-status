#!/usr/bin/env node
'use strict';
//
// svn-exclude -- keep locally built binaries out of `svn status` and `svn commit .`
//
// Mechanism: `svn update --set-depth exclude <file>` drops a tracked node from the
// working copy's bookkeeping (presence = "excluded" in .svn/wc.db) while leaving
// the repository untouched.  The build then re-creates the file on disk as an
// *unversioned* file, which `svn commit .` never touches and which a matching
// global-ignores pattern (*.dll etc.) hides from `svn status`.  `svn update` does
// not bring an excluded node back; `svn update --force <path>` does.
//
// See `svn-exclude --help`.
//

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// node:sqlite is experimental in node 22; silence the banner, keep other warnings.
process.removeAllListeners('warning');
process.on('warning', (w) => { if (w.name !== 'ExperimentalWarning') { console.error(w.stack || w.message); } });

const HELP = `svn-exclude -- keep locally built binaries out of svn status / svn commit .

Usage:
  svn-exclude apply   [--dry-run] [PATH ...]      exclude build outputs from the working copy
  svn-exclude list                                show what is currently excluded
  svn-exclude restore [--dry-run] [--discard-local] (--all | PATH ...)
                                                  put excluded nodes back under version control

apply
  With no PATH, selects every tracked file that is locally modified (status M)
  and matches a build-output rule:
      <root>/*.dll|exe|pdb|lib     plugins/*.dll|pdb|lib
      kernels/*.clc                <root>/*.log
  Explicit PATHs are taken as given (modified or not).  Each file is copied
  aside, excluded (svn deletes it from disk), then copied back so the disk is
  unchanged; only svn's bookkeeping changes.  Refuses to run while any target
  is locked by a running process (e.g. the built app).

list
  Reads .svn/wc.db and prints every excluded node with whether a (now
  unversioned) file sits at that path.

restore
  \`svn update --force <path>\` per node.  A file on disk at that path is kept
  and becomes a local modification (svn prints E); \`svn revert\` it afterwards
  to get the repository version.  --discard-local deletes the on-disk file
  first so the repository version is fetched (A).  Needs network access.

Caveats
  * Excluded nodes are invisible to svn: \`svn update\` never refreshes them and
    \`svn merge\` SKIPS changes to them.  Run \`svn-exclude restore --all\` before
    merging branches or handing this working copy to someone else.
  * Anything the build re-creates is only hidden from \`svn status\` if a
    global-ignores pattern matches it (%APPDATA%\\Subversion\\config).
  * This is per working copy.  Re-run \`apply\` after building a configuration
    you had not built before (new files will show up as M again).
`;

const RULES = [
  { re: /^[^/]+\.(dll|exe|pdb|lib)$/i, why: 'root-level binary' },
  { re: /^plugins\/[^/]+\.(dll|pdb|lib)$/i, why: 'plugin binary' },
  { re: /^kernels\/[^/]+\.clc$/i, why: 'compute kernel deployed by the build' },
  { re: /^[^/]+\.log$/i, why: 'root-level log written at runtime' },
];

function die(msg, code = 1) {
  console.error(`svn-exclude: ${msg}`);
  process.exit(code);
}

function fwd(p) { return p.replace(/\\/g, '/'); }

function svn(args, cwd) {
  const r = spawnSync('svn', ['--non-interactive', ...args], { cwd, encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 });
  if (r.error) { die(`cannot run svn: ${r.error.message}`); }
  return r;
}

function wcRoot() {
  const r = svn(['info', '--show-item', 'wc-root'], process.cwd());
  if (r.status !== 0) { die(`not inside an svn working copy (${r.stderr.trim()})`); }
  return path.resolve(r.stdout.trim());
}

// root-relative path with forward slashes, from a user-supplied path
function relFromUser(root, p) {
  const rel = fwd(path.relative(root, path.resolve(p)));
  if (rel === '' || rel.startsWith('../') || path.isAbsolute(rel)) { die(`'${p}' is not inside the working copy ${root}`); }
  return rel;
}

// { rel: 'a/b.dll', item: 'modified' | 'normal' | 'added' | ... }
function statusMap(root) {
  const r = svn(['status', '--xml', '--ignore-externals'], root);
  if (r.status !== 0) { die(`svn status failed: ${r.stderr.trim()}`); }
  const map = new Map();
  const re = /<entry\s+path="([^"]*)">\s*<wc-status\b([^>]*)>/g;
  let m;
  while ((m = re.exec(r.stdout)) !== null) {
    const item = /\bitem="([^"]*)"/.exec(m[2]);
    map.set(fwd(m[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&')), item ? item[1] : 'unknown');
  }
  return map;
}

function excludedNodes(root) {
  const dbPath = path.join(root, '.svn', 'wc.db');
  const sql = "SELECT local_relpath AS p, kind AS k FROM nodes WHERE presence = 'excluded' AND op_depth = 0 ORDER BY local_relpath";
  try {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare(sql).all();
    db.close();
    return rows.map((r) => ({ rel: r.p, kind: r.k }));
  } catch (e) {
    // fall back to python's sqlite3 (node < 22.13 has no node:sqlite)
    const py = spawnSync('python', ['-c',
      `import sqlite3, json, sys\nc = sqlite3.connect('file:' + sys.argv[1] + '?mode=ro', uri=True)\nprint(json.dumps(c.execute(${JSON.stringify(sql)}).fetchall()))`,
      fwd(dbPath)], { encoding: 'utf8' });
    if (py.status !== 0) { die(`cannot read ${dbPath} (node:sqlite: ${e.message}; python: ${(py.stderr || '').trim()})`); }
    return JSON.parse(py.stdout).map(([p, k]) => ({ rel: p, kind: k }));
  }
}

function writeLockedBy(abs) {
  try { fs.closeSync(fs.openSync(abs, 'r+')); return null; } catch (e) { return e.code || String(e); }
}

function copyPreservingTime(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  const st = fs.statSync(src);
  fs.utimesSync(dst, st.atime, st.mtime);
}

function cmdList(root) {
  const nodes = excludedNodes(root);
  if (nodes.length === 0) { console.log('nothing is excluded in ' + root); return; }
  console.log(`excluded in ${root}:`);
  for (const n of nodes) {
    const abs = path.join(root, n.rel);
    const onDisk = fs.existsSync(abs) ? 'unversioned file on disk' : 'nothing on disk';
    console.log(`  ${n.rel}  [${n.kind}, ${onDisk}]`);
  }
  console.log(`${nodes.length} node(s).  Restore with: svn-exclude restore --all`);
}

function cmdApply(root, args) {
  const dryRun = args.includes('--dry-run');
  const given = args.filter((a) => !a.startsWith('--'));
  const status = statusMap(root);
  const already = new Set(excludedNodes(root).map((n) => n.rel));

  let plan;
  if (given.length > 0) {
    plan = given.map((p) => ({ rel: relFromUser(root, p), why: 'named on the command line' }));
  } else {
    plan = [];
    for (const [rel, item] of status) {
      if (item !== 'modified') { continue; }
      const rule = RULES.find((r) => r.re.test(rel));
      if (rule) { plan.push({ rel, why: rule.why }); }
    }
  }

  const problems = [];
  for (const t of plan) {
    t.abs = path.join(root, t.rel);
    t.item = status.get(t.rel) || 'normal';
    t.onDisk = fs.existsSync(t.abs);
    if (already.has(t.rel)) { problems.push(`${t.rel}: already excluded`); continue; }
    if (t.onDisk && fs.statSync(t.abs).isDirectory()) { problems.push(`${t.rel}: is a directory; this tool only handles files`); continue; }
    if (!['modified', 'normal'].includes(t.item)) { problems.push(`${t.rel}: status '${t.item}' -- only unmodified or modified tracked files can be excluded`); continue; }
    if (t.onDisk) {
      const lock = writeLockedBy(t.abs);
      if (lock) { problems.push(`${t.rel}: cannot get write access (${lock}) -- is a running program holding it?`); }
    }
  }
  if (problems.length > 0) {
    console.error('svn-exclude: not applying, fix these first:');
    for (const p of problems) { console.error('  ' + p); }
    process.exit(2);
  }
  if (plan.length === 0) { console.log('nothing to do: no modified tracked build outputs found (use --dry-run to see rules, or name paths)'); return; }

  console.log(`${dryRun ? 'would exclude' : 'excluding'} ${plan.length} file(s) in ${root}:`);
  for (const t of plan) { console.log(`  ${t.item === 'modified' ? 'M' : ' '} ${t.rel}  (${t.why})`); }
  if (dryRun) { return; }

  // svn refuses to exclude a locally modified file (it reports the misleading
  // "is not a committed directory"), so: copy aside, revert, exclude, copy back.
  const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'svn-exclude-'));
  const done = [];
  let failed = null;
  for (const t of plan) {
    const bak = path.join(backupDir, t.rel);
    if (t.onDisk) { copyPreservingTime(t.abs, bak); }
    let r;
    if (t.item === 'modified') {
      r = svn(['revert', t.rel], root);
      if (r.status !== 0) { failed = `${t.rel}: revert failed: ${(r.stderr || r.stdout).trim()}`; break; }
      t.reverted = true;
    }
    r = svn(['update', '--set-depth', 'exclude', t.rel], root);
    if (r.status !== 0) { failed = `${t.rel}: ${(r.stderr || r.stdout).trim()}`; break; }
    done.push(t.rel);
  }

  // put every backed-up file back where it was (excluded => deleted; reverted => pristine content)
  let leftover = false;
  for (const t of plan) {
    const bak = path.join(backupDir, t.rel);
    if (!t.onDisk) { continue; }
    if (fs.existsSync(bak) && (t.reverted || !fs.existsSync(t.abs))) {
      try { copyPreservingTime(bak, t.abs); } catch (e) { console.error(`  could not put back ${t.rel}: ${e.message}`); }
    }
    if (!fs.existsSync(t.abs) || (t.reverted && fs.statSync(t.abs).size !== fs.statSync(bak).size)) { leftover = true; }
  }
  if (!leftover) { fs.rmSync(backupDir, { recursive: true, force: true }); }

  console.log(`excluded ${done.length}/${plan.length}; files left on disk as unversioned copies.`);
  if (failed) {
    console.error(`svn-exclude: stopped at ${failed}`);
    if (leftover) { console.error(`  backups kept in ${backupDir}`); }
    process.exit(1);
  }
  console.log('svn update will no longer touch them; svn commit . will never include them.');
  console.log('Before merging branches in this working copy: svn-exclude restore --all');
}

function cmdRestore(root, args) {
  const dryRun = args.includes('--dry-run');
  const discard = args.includes('--discard-local');
  const all = args.includes('--all');
  const given = args.filter((a) => !a.startsWith('--'));
  const excluded = excludedNodes(root);
  const excludedSet = new Set(excluded.map((n) => n.rel));

  let targets;
  if (all) {
    targets = excluded.map((n) => n.rel);
  } else if (given.length > 0) {
    targets = given.map((p) => relFromUser(root, p));
    const bad = targets.filter((t) => !excludedSet.has(t));
    if (bad.length > 0) { die(`not excluded: ${bad.join(', ')}  (see svn-exclude list)`); }
  } else {
    die('restore needs --all or at least one PATH');
  }
  if (targets.length === 0) { console.log('nothing is excluded'); return; }

  console.log(`${dryRun ? 'would restore' : 'restoring'} ${targets.length} node(s) in ${root}${discard ? ' (discarding local files)' : ' (local files kept as modifications)'}:`);
  for (const t of targets) { console.log('  ' + t); }
  if (dryRun) { return; }

  let ok = 0;
  for (const rel of targets) {
    const abs = path.join(root, rel);
    if (discard && fs.existsSync(abs)) { fs.rmSync(abs, { force: true }); }
    const r = svn(['update', '--force', rel], root);
    if (r.status !== 0) { console.error(`  ${rel}: FAILED ${(r.stderr || r.stdout).trim()}`); continue; }
    const line = r.stdout.split(/\r?\n/).find((l) => /^[A-Z] {4}/.test(l)) || '';
    const how = line.startsWith('E') ? 'restored, local file kept (E)' : line.startsWith('A') ? 'restored from repository (A)' : 'restored';
    console.log(`  ${rel}: ${how}`);
    ok += 1;
  }
  console.log(`restored ${ok}/${targets.length}.  svn status now shows kept local files as M; svn revert <path> to take the repository version.`);
  if (ok < targets.length) { process.exit(1); }
}

function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') { process.stdout.write(HELP); return; }
  const root = wcRoot();
  switch (cmd) {
    case 'apply': return cmdApply(root, rest);
    case 'list': return cmdList(root);
    case 'restore': return cmdRestore(root, rest);
    default: die(`unknown command '${cmd}'\n\n${HELP}`);
  }
}

main();
