# Installation, updates & uninstall

Three ways to run OpenBridge, plus how to check which version you have,
upgrade it, and remove it cleanly. All of them need the same prerequisites:

- **Node.js 20 or newer** (`node --version`) — Node.js 22.5+ is required for offline `opencode.db` SQLite credential discovery (Node 20 uses `auth.json`, env vars, or the live OpenCode service)
- **OpenCode CLI, signed in** (`opencode auth login` — at least one provider)
- **Claude Code CLI** (`claude --version`)

| Method | Best for | Installs anything? |
| --- | --- | --- |
| `npx` | Trying it out, one-off runs | No — downloads to npm's cache |
| `npm install -g` | Everyday use | Yes — a global `openbridge` command |
| Local clone + `npm link --force` | Developing on OpenBridge itself | A symlink to your clone |

---

## Method 1 — `npx` via GitHub (no installation)

OpenBridge is not currently published to the npm registry, so use the
`github:` spec to run the latest GitHub version directly.

```bash
npx github:d-kavinraja/openbridge claude
```

List your connected providers and models the same way, and check which
version npx would run:

```bash
npx github:d-kavinraja/openbridge --list
npx github:d-kavinraja/openbridge --version
```

`npx` caches git fetches by commit. If a run still shows an old version,
npx is serving its cache — delete the `_npx` cache folder (`~/.npm/_npx`,
or `%LOCALAPPDATA%\npm-cache\_npx` on Windows) and run the command again.

## Method 2 — Global install with `npm`

Install once, then start Claude Code through OpenBridge from anywhere:

```bash
npm install -g github:d-kavinraja/openbridge
openbridge claude
```

### Check your version

```bash
openbridge --version          # the CLI you actually run
npm list -g openbridge        # the globally installed package
```

For the latest released version, see the
[GitHub Releases page](https://github.com/d-kavinraja/openbridge/releases).

### Update to a newer version

Re-run the install — npm replaces the global copy with the current GitHub
version:

```bash
npm install -g github:d-kavinraja/openbridge
openbridge --version               # verify the upgrade
```

After upgrading, exit any Claude Code session started by the old OpenBridge
process and launch a fresh `openbridge claude`. Claude Code fixes its context
window at process start, so `/clear` and `/model` cannot apply a corrected
launch window to an already-running session. Verify the new session with
`/context`; see [context window stuck at 32.8k](troubleshooting.md#context-window-stuck-at-328k).

### Uninstall cleanly

```bash
npm uninstall -g openbridge
```

OpenBridge also keeps a small state file with your per-session model picks
at `~/.cache/openbridge/state.json` (it respects `XDG_CACHE_HOME`; on
Windows that is `%USERPROFILE%\.cache\openbridge`). Uninstalling the
package does not delete it. To clear your saved per-session model history
as well:

```bash
# macOS / Linux
rm -rf ~/.cache/openbridge

# Windows (PowerShell)
Remove-Item -Recurse -Force "$env:USERPROFILE\.cache\openbridge"
```

A fresh `openbridge claude` afterwards simply recreates the folder.

## Method 3 — Local clone + `npm link` (run from source)

For developing on OpenBridge, or running an unreleased checkout:

```bash
git clone https://github.com/d-kavinraja/openbridge.git
cd openbridge
npm install
npm link --force
```

`npm link --force` puts this checkout's `openbridge` command on your
`PATH` (globally, via a symlink/junction), replacing any previous global
install. On macOS/Linux it may need `sudo`; on Windows use an elevated
shell. Note that npm warns `--force` disables its safety protections, so
only use it in a clone you trust (your own).

Verify and run:

```bash
openbridge --version
openbridge --list
openbridge claude
```

### Update your local clone

```bash
cd openbridge
git pull origin main
npm install
npm link --force
```

### Remove the local-clone install

```bash
npm unlink -g openbridge
```

Then delete the cloned `openbridge` folder if you no longer need it. The
rollback is symmetric: re-run the clone commands above and `npm link --force`
restores the source install.

---

## Which method should I pick?

- **Just want to try it?** `npx github:d-kavinraja/openbridge claude` — nothing installed.
- **Use it every day?** `npm install -g github:d-kavinraja/openbridge`, then
  update by re-running the same command whenever a release lands.
- **Contributing or debugging?** Clone + `npm link --force`, update with
  `git pull origin main`, and remove with `npm unlink -g openbridge`.

Something failed along the way? See [Troubleshooting](troubleshooting.md)
and [Contributing](../CONTRIBUTING.md) for running the full `node:test` suite
(`npm test`, zero runtime dependencies).
