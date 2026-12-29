# dev

See every git and svn working copy on your machine in one terminal view: what
is uncommitted, unpushed or behind. Pull, clean and read diffs without leaving it.

Works with any git host. Windows; needs [Node](https://nodejs.org) and
[Git](https://git-scm.com), plus the `svn` command line for svn working copies.

## Install

1. Get it: `git clone https://github.com/rad-corps/dev-status.git C:\tools\dev`, or
   download the ZIP and unpack it somewhere permanent.
2. Run `install.bat`. It adds `bin\` to your user PATH and changes nothing else.
3. Open a new terminal and run `dev`. The first run asks for a directory to scan.

`uninstall.bat` takes it off your PATH.

## Use

| Key | |
|---|---|
| `→` / `←` | expand / collapse a row, then its files and commits |
| `space` | mark rows |
| `p` | pull (`git pull --ff-only`, `svn update`) |
| `d` | diff the file under the cursor |
| `c` | clean: revert tracked changes, after a preview |
| `enter` | open [Claude Code](https://claude.com/claude-code) there, if you have it |
| `s` | the directories scanned |
| `v` | choose columns |
| `?` | every key |

`dev -h` lists the commands and flags. Settings are in `bin\.dev\config.json`;
`config.example.json` beside it describes them all.

## Licence

MIT: see [LICENSE](LICENSE).
