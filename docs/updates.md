<!-- update-contract: v1 -->
# Updates

- **When the notice comes**: a session shows what the last check found and then, once a day, starts the next check as a process of its own. A new release is therefore mentioned from the next session on, for at most one session a day.
- **What an update replaces**: one file, `~/.local/bin/gauss`, in one step. The version before it stays beside it as `gauss.previous` until the next update; one that no longer starts is not kept, so the way back always works. An update never replaces a newer version that was installed meanwhile. A download is started once with `--version` before it is installed, so a program that cannot run on this computer never replaces one that can.
- **Automatic updates** run right after the daily check. After a successful install, saved interactive sessions running the installed binary reload it at the next safe pause. No open command or helper is stopped.

Gauss notifies interactive terminal users when a newer stable release is available and makes updating a single step. Automatic updates are opt-in and off by default.

## How update checks work

- **Source**: One anonymous `GET` to `/repos/michael-berardi/gauss/releases/latest` with fixed `User-Agent: gauss-update-check`. No version, machine identifier, or telemetry is sent.
- **Frequency**: Automatic checks use `~/.cache/gauss/update-check.json` (atomic, mode `0600`) for 24 hours. Explicit `update`, `--check` and `--skip` request fresh release information.
- **Non-blocking**: Checks run in the background with a 4-second timeout and never delay command startup. Failures are recorded in the cache with their cause and shown only by `gauss update --check`.
- **Automatic silence**: Disabled automatically when stdin, stdout or stderr is not a TTY, when `CI` is set, during print/headless runs (`-p`), when JSON output is requested, or when opted out.
- **Stable releases only**: Strictly newer `x.y.z` tags only; drafts, prereleases, and unparseable tags are ignored.

## In a session

`/update` only looks. Install in a terminal with `gauss update`. For a manual replacement or a local build, use `/reload` or Ctrl-R inside Gauss.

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

After an install you confirmed, Gauss asks once whether to install future updates automatically. The default is **no**. A skipped release is not installed automatically. A failed automatic update leaves the installed program in place and writes the cause to `update.log`.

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

- Gauss downloads `SHA256SUMS` and `gauss-<version>-<system>-<processor>.tar.gz` from the GitHub release and verifies the checksum before unpacking. Temporary files are removed on success or failure. `curl` and `tar` are required.
- `GAUSS_BIN_DIR` names another folder than `~/.local/bin`; keep it set for later updates.
- `gauss update --rollback` swaps back to `gauss.previous` and skips the left version until a newer one comes.
- Automatic update errors are recorded in `~/.cache/gauss/update.log`.
- Version 2.2.0 is the first without the Node.js version. A folder `~/.local/share/gauss/app` or `versions/` that an earlier Node.js installation left can be deleted once no old session runs.

## Files and uninstall

To uninstall Gauss completely, remove:

- `~/.local/share/gauss/`
- `~/.config/gauss/`
- `~/.cache/gauss/`
- `~/.local/bin/gauss`, `~/.local/bin/gauss.previous`, `~/.local/bin/gauss-claude`, `~/.local/bin/gauss-agy`
