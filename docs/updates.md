<!-- update-contract: v1 -->
# Updates

Gauss notifies interactive terminal users when a newer stable release is available and makes updating a single step. Automatic updates are opt-in and off by default.

## How update checks work

- **Source**: One anonymous `GET` to `/repos/michael-berardi/gauss/releases/latest` with fixed `User-Agent: gauss-update-check`. No version, machine identifier, or telemetry is sent.
- **Frequency**: At most once every 24 hours per machine, cached atomically in `~/.cache/gauss/update-check.json` (mode `0600`).
- **Non-blocking**: Checks run in the background with a 4-second timeout and never delay command startup. Failures are recorded in the cache with their cause and shown only by `gauss update --check`.
- **Automatic silence**: Disabled automatically when stdout/stderr is not a TTY, when `CI` is set, during print/headless runs (`-p`), when JSON output is requested, or when opted out.
- **Stable releases only**: Strictly newer `x.y.z` tags only; drafts, prereleases, and unparseable tags are ignored.

## Commands

```sh
gauss update --check          # Exit 0 = up to date, 10 = update available, 1 = check failed
gauss update                  # Show release summary and update instructions / install
gauss update --skip           # Silence notices for the currently available version
gauss update --auto on        # Enable background auto-updates (persisted in config.json)
gauss update --auto off       # Disable background auto-updates and remove update.log
gauss update --auto status    # Report current auto-update setting
gauss update --rollback       # Restore the single previous installation copy
```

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

- Release archives are verified against `SHA256SUMS` before replacing files; any checksum mismatch aborts before touching the active installation.
- Swaps are atomic and keep at most one rollback copy (`~/.local/share/gauss/app.previous`), which is cleaned up automatically after 7 days.
- Package-manager installs (`npm -g`, Homebrew) are detected so Gauss prints the package manager's upgrade command instead of overwriting managed files.
- Background update logs (`~/.cache/gauss/update.log`) are capped at 256 KB.

## Files and uninstall

To uninstall Gauss completely, remove:

- `~/.local/share/gauss/`
- `~/.config/gauss/`
- `~/.cache/gauss/`
- `~/.local/bin/gauss`, `~/.local/bin/gauss-claude`, `~/.local/bin/gauss-agy`
