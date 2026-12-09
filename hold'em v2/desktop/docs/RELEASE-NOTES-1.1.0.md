# Poker Hand Tracker 1.1.0 (Windows x64) - consolidated release

This release consolidates the newest desktop application (the 1.0.3 line) with the Chrome extension source (visual card recognition,
stacked-index recognition, visual tracker session, practice fixtures) in one repository, and adds a way to point the installed
program at the team's backend without editing anything.

## What is in this release

| Deliverable | Contains |
| --- | --- |
| `PokerHandTracker-Setup.exe` | the **Windows desktop application only** (Python/Tk tracker, bundled runtime, no Python or Node needed). It does **not** contain the Chrome extension. |
| `HoldemTracker-Extension-1.1.0.zip` | the built Chrome extension (load unpacked in `chrome://extensions`, developer mode). Separate product; see its README. |
| `SHA256SUMS.txt` | checksums of both files |

## Changes since 1.0.3
* `PokerHandTracker.exe --set-backend https://...` saves the HTTPS backend address for the current user (validated; http to a remote host,
  addresses with a user name/password and empty values are refused and nothing is saved).
* The installer accepts `/ApiUrl=https://...` and runs that switch after installing, so a second computer needs no manual setup.
* The Railway deployment guide, variable template and database/migration steps are in the repository (`RAILWAY-DEPLOY.md`,
  `backend/railway.env.example`).
* The repository now contains the Chrome extension source (`extension/`).

## Backend address - read this
This installer was built **without** a backend address baked in, because the production Railway service had not been created when
it was built. After the backend exists, either install with `/ApiUrl=<address>` or type the address into the first-run window.
No Railway address, token or password is stored in the installer. The extension zip was built from the repository's committed
`extension/.env.production`, which still names the **previous** deployment; rebuild it against the new address
(`VITE_API_BASE_URL` in `extension/.env.production.local`, then `npm run build`) before using it with the new backend.

## Not verified
* Installation on a clean Windows machine (no spare machine/VM was available), live-table behaviour, and any connection to a Railway
  service that did not exist when this was built.
* The installer is **not code-signed**; SmartScreen will warn. Verify the checksum, then More info -> Run anyway.
* macOS is not part of this release.

The tracker is read-only: it never clicks, bets or automates anything.
