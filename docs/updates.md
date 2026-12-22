<!-- update-contract: v1 -->
# Updates

The native binary and the Node.js package share the commands, the settings and the files on this page. Where they differ:

- **When the notice comes**: a native session shows what the last check found and then, once a day, starts the next check as a process of its own. A new release is therefore mentioned from the next session on, for at most one session a day. The Node.js package can show it in the session that is running.
- **`/update`** in a native session only looks. Install in a terminal with `gauss update`.
- **What an update replaces**: natively one file, `~/.local/bin/gauss`, in one step. The version before it stays beside it as `gauss.previous` until the next update; one that no longer starts is not kept, so the way back always works. An update never replaces a newer version that was installed meanwhile. A download is started once with `--version` before it is installed, so a program that cannot run on this computer never replaces one that can.
- **Automatic updates** run right after the daily check, not at the end of a session. Open sessions keep the version they started with.

The sections on folders, session markers and package managers below describe the Node.js package.

Gauss notifies interactive terminal users when a newer stable release is available and makes updating a single step. Automatic updates are opt-in and off by default.

## How update checks work

- **Source**: One anonymous `GET` to `/repos/michael-berardi/gauss/releases/latest` with fixed `User-Agent: gauss-update-check`. No version, machine identifier, or telemetry is sent.
- **Frequency**: Automatic checks use `~/.cache/gauss/update-check.json` (atomic, mode `0600`) for 24 hours. Explicit `update`, `--check` and `--skip` request fresh release information.
- **Non-blocking**: Checks run in the background with a 4-second timeout and never delay command startup. Failures are recorded in the cache with their cause and shown only by `gauss update --check`.
- **Automatic silence**: Disabled automatically when stdin, stdout or stderr is not a TTY, when `CI` is set, during print/headless runs (`-p`), when JSON output is requested, or when opted out.
- **Stable releases only**: Strictly newer `x.y.z` tags only; drafts, prereleases, and unparseable tags are ignored.

## In-session TUI banner and `/update`

When a newer stable release is available during an interactive terminal session (and not skipped), Gauss shows a single non-blocking update line directly above the prompt status band:

```text
↑ Update available: Gauss 0.7.1 (you have 0.7.0) · run /update
```

Type `/update` inside the session to pick **Update now**, **Skip**, or **Remind me later** (or run `/update now`, `/update check`, `/update skip`, `/update auto on|off|status`). Choosing **Update now** installs the verified release; the next session you start uses it.

## Commands

```sh
gauss update --check          # Exit 0 = up to date, 10 = update available, 1 = check failed
gauss update                  # Show the release summary and install the update
gauss update --skip           # Silence notices for the currently available version
gauss update --auto on        # Enable background auto-updates (persisted in config.json)
gauss update --auto off       # Disable background auto-updates and remove update.log
gauss update --auto status    # Report current auto-update setting
gauss update --rollback       # Switch back to the previous installed version
```

In a terminal, `gauss update` shows the new version and release notes and asks `Install <version> now? [Y/n]`. Answer **n** to defer. Outside a terminal, the explicit command installs without prompting. Use `--check` to report only.

After a successful direct install, Gauss asks once whether to install future updates automatically. The default is **no**. If enabled, Gauss starts a low-priority background updater only after an interactive session ends. A skipped release is not installed automatically. Open sessions never hold an update back: only another update or cleanup in progress defers it until a later eligible session ends. If another updater already installed that release, Gauss keeps the existing rollback copy. A failed attempt leaves the existing CLI in place, logs the cause and restores the notice on the next eligible session instead of retrying on every launch.

## Opting out

Disable update checks via environment variable:

```sh
export GAUSS_NO_UPDATE_CHECK=1
```

Or persist in `~/.config/gauss/config.json`:

```json
{
  "updates": {
    "check": false
  }
}
```

## Install safety and rollback

- **Updates while sessions are open (macOS/Linux):** each release lives in its own directory, `~/.local/share/gauss/versions/<version>/`, which never changes once it is live. The launchers in `~/.local/bin` point at the current version, and `~/.local/share/gauss/app` is a link to it; `install.json` beside them records the current and previous version. An update installs the new version beside the others and switches the links atomically. Open sessions keep running the version they started with (Node loads their code from that version's own directory), and new sessions start on the new one. A version is deleted only when it is neither current nor the rollback version and no live session runs from it. An installation from before this layout (a real `app` directory) is moved into `versions/` once no session runs from it any more. Gauss resolves the install path to its on-disk spelling first, so a `GAUSS_INSTALL_DIR` typed with different letter case on a case-insensitive file system (macOS) still finds the same installation and its running sessions.
- Direct updates require the running package and launcher to match the installer layout: `~/.local/share/gauss` (with `versions/` and `app`) and `~/.local/bin` on macOS/Linux, or `%LOCALAPPDATA%\Gauss\app` and `%LOCALAPPDATA%\Gauss\bin` on Windows. For custom paths, keep `GAUSS_INSTALL_DIR` and `GAUSS_BIN_DIR` set as at installation. `GAUSS_DATA_DIR` does not select an installation. A custom installation whose last path component is not `app` keeps its own state beside it, named after that component: `GAUSS_INSTALL_DIR=/opt/gauss-stable` uses `/opt/gauss-stable.versions/`, `/opt/gauss-stable.install.json` and `/opt/gauss-stable.install.*` markers, so sibling installations in one directory (for example `gauss-stable` and `gauss-preview`) never prune or switch each other's versions.
- Gauss downloads `SHA256SUMS` and `gauss-v<version>.tar.gz` from the corresponding GitHub release. It verifies SHA-256 before extraction, checks the package and launchers, and removes temporary files on success or failure. The `tar` utility used by the installer is required.
- Sessions can overlap with updates, rollbacks and cleanups. Only one update, rollback or cleanup runs at a time. On Windows, and for an installation still in the old single-directory layout, a session waits up to two seconds for a swap in progress before asking you to retry, and Windows updates still refuse to replace files while another session may be active. Gauss stages the release beside the app and uses same-filesystem renames. If activation fails, Gauss tries to restore both the active and previous copies. If restoration itself fails, the error identifies the preserved recovery paths.
- `gauss update --rollback` switches back to the previous version (on macOS/Linux; on Windows it restores the single previous copy), and skips the reverted version if automatic updates are on. On macOS/Linux, rollback and `install.sh` refuse to switch to a release older than 0.11.11, the first with versioned installs: older releases do not register their sessions, so their files could be cleaned up while they run. Keep the current version, or install the older one with a plain install (that release's own installer, into an empty `GAUSS_INSTALL_DIR`). A version that any launcher still points at is never deleted. If a rollback cannot be fully reversed after a failure, Gauss leaves every directory a launcher still uses in place and lists where each launcher points. Cleanup also runs at session startup for copies at least seven days old. Gauss moves the copy out of `app.previous` before deleting it. Interrupted deletions are retried on later sessions or updates only for recognized retired files. A recovery copy named `hold` is never automatically deleted. If `app.previous` is incomplete or unrecognized, inspect and move it aside before updating; Gauss won't erase it.
- For a recognized global npm or Homebrew install, an explicit update checks ownership before invoking the package manager. On Windows, Gauss runs the bundled `npm-cli.js` beside the current Node executable and checks that `npm root -g` owns the running package. If that Node installation omits npm, update Gauss directly with the package manager that installed it. Homebrew must report a keg containing the requested Gauss package version before Gauss reports success. Close other sessions first and manage rollback and automatic upgrades through the manager. Source checkouts, project dependencies and unknown layouts are never replaced by Gauss.
- Automatic updates and direct cleanup errors are recorded in `~/.cache/gauss/update.log` (256 KB maximum).

## Files and uninstall

To uninstall Gauss completely, remove:

- `~/.local/share/gauss/`
- `~/.config/gauss/`
- `~/.cache/gauss/`
- `~/.local/bin/gauss`, `~/.local/bin/gauss.previous`, `~/.local/bin/gauss-claude`, `~/.local/bin/gauss-agy`
