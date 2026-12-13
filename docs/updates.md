<!-- update-contract: v1 -->
# Updates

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

Type `/update` inside the session to pick **Update now**, **Skip**, or **Remind me later** (or run `/update now`, `/update check`, `/update skip`, `/update auto on|off|status`). Choosing **Update now** closes the session, releases the active-session lock, and runs the verified updater directly in the same terminal.

## Commands

```sh
gauss update --check          # Exit 0 = up to date, 10 = update available, 1 = check failed
gauss update                  # Show the release summary and install the update
gauss update --skip           # Silence notices for the currently available version
gauss update --auto on        # Enable background auto-updates (persisted in config.json)
gauss update --auto off       # Disable background auto-updates and remove update.log
gauss update --auto status    # Report current auto-update setting
gauss update --rollback       # Restore the single previous installation copy
```

In a terminal, `gauss update` shows the new version and release notes and asks `Install <version> now? [Y/n]`. Answer **n** to defer. Outside a terminal, the explicit command installs without prompting. Use `--check` to report only.

After a successful direct install, Gauss asks once whether to install future updates automatically. The default is **no**. If enabled, Gauss starts a low-priority background updater only after an interactive session ends. A skipped release is not installed automatically. If another session, update or cleanup is active, Gauss defers the automatic update until a later eligible session ends. If another updater already installed that release, Gauss keeps the existing rollback copy. A failed attempt leaves the existing CLI in place, logs the cause and restores the notice on the next eligible session instead of retrying on every launch.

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

- Direct updates require the running package and launcher to match the installer layout: `~/.local/share/gauss/app` and `~/.local/bin` on macOS/Linux, or `%LOCALAPPDATA%\Gauss\app` and `%LOCALAPPDATA%\Gauss\bin` on Windows. For custom paths, keep `GAUSS_INSTALL_DIR` and `GAUSS_BIN_DIR` set as at installation. `GAUSS_DATA_DIR` does not select an installation.
- Gauss downloads `SHA256SUMS` and `gauss-v<version>.tar.gz` from the corresponding GitHub release. It verifies SHA-256 before extraction, checks the package and launchers, and removes temporary files on success or failure. The `tar` utility used by the installer is required.
- Sessions can overlap, including during rollback cleanup. A session waits up to two seconds for a swap in progress before asking you to retry. Direct updates and rollbacks refuse to replace files if another session or writer may still be active. Gauss stages the release beside the app and uses same-filesystem renames. If activation fails, Gauss tries to restore both the active and previous copies. If restoration itself fails, the error identifies the preserved recovery paths.
- `gauss update --rollback` restores the single previous copy before the next successful agent session, and skips the reverted version if automatic updates are on. Cleanup also runs at session startup for copies at least seven days old. Gauss moves the copy out of `app.previous` before deleting it. Interrupted deletions are retried on later sessions or updates only for recognized retired files. A recovery copy named `hold` is never automatically deleted. If `app.previous` is incomplete or unrecognized, inspect and move it aside before updating; Gauss won't erase it.
- For a recognized global npm or Homebrew install, an explicit update checks ownership before invoking the package manager. On Windows, Gauss runs the bundled `npm-cli.js` beside the current Node executable and checks that `npm root -g` owns the running package. If that Node installation omits npm, update Gauss directly with the package manager that installed it. Homebrew must report a keg containing the requested Gauss package version before Gauss reports success. Close other sessions first and manage rollback and automatic upgrades through the manager. Source checkouts, project dependencies and unknown layouts are never replaced by Gauss.
- Automatic updates and direct cleanup errors are recorded in `~/.cache/gauss/update.log` (256 KB maximum).

## Files and uninstall

To uninstall Gauss completely, remove:

- `~/.local/share/gauss/`
- `~/.config/gauss/`
- `~/.cache/gauss/`
- `~/.local/bin/gauss`, `~/.local/bin/gauss-claude`, `~/.local/bin/gauss-agy`
