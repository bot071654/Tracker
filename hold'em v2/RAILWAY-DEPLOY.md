# Deploying the shared backend on Railway

One Railway project holds **two services**: a PostgreSQL database and the API (`backend/`, FastAPI). Every Windows copy of
Poker Hand Tracker signs in to that API over HTTPS; only the API ever has the database password. Nothing in this repository
contains a Railway URL, token or password, and none should ever be committed.

This guide has not been run against a new Railway account yet. It was prepared before the account existed; the steps below are
the ones that worked for the earlier deployment (see BUILD-DESKTOP.md, "Deploying on Railway"). Treat anything you see differ in
the Railway dashboard as the truth and tell whoever maintains this.

## 1. Create the project (browser, you)

1. Create/sign in to your Railway account and add billing (a paid plan is needed for an always-on service).
2. New Project -> **Provision PostgreSQL**. Keep its default name, `Postgres` (the variable references below use that name).
3. New -> **Empty Service**, name it `holdem-api`.

## 2. Variables on the `holdem-api` service

Copy the names from `backend/railway.env.example` into the service's Variables tab. The `${{Postgres.*}}` references are resolved
by Railway; you type no password. Required: the six `POSTGRES_*` variables and `AUTO_MIGRATE=1`.

| Variable | Value | Why |
| --- | --- | --- |
| `POSTGRES_HOST/PORT/DATABASE/USER/PASSWORD` | `${{Postgres.PGHOST}}` etc. | the API connects to the database; **only this service has them** |
| `POSTGRES_SSLMODE` | `require` | encrypted database connection |
| `AUTO_MIGRATE` | `1` | the API applies `backend/migrations` when it starts and refuses to start if one fails |
| `LEGACY_ANONYMOUS_API` | `0` | turns off the old unauthenticated endpoints |
| `CORS_ALLOW_ORIGINS` | `none` | desktop-only service; no browser origin is allowed |
| `REGISTRATION_ENABLED` | `0` | there is no public sign-up; you create users |

Do **not** add any variable to the Windows app; it has none.

## 3. Deploy (PowerShell, from the project folder)

```powershell
npm install -g @railway/cli
railway login                      # opens your browser; sign in there
railway link                       # choose the project and the holdem-api service
python -m backend.make_deploy_bundle "$env:TEMP\holdem-api-bundle"
railway up "$env:TEMP\holdem-api-bundle" --path-as-root --service holdem-api --detach
```

The bundle is the minimum the API imports (no desktop app, tests, extension, logs or `.env`). Under the service's Settings ->
Networking choose **Generate Domain**; that `https://<name>.up.railway.app` address is the backend URL. Set the service's
health-check path to `/api/v1/health`. Run a single instance (the login rate limiter is in memory).

Verify (no sign-in needed; replace the host):

```powershell
Invoke-RestMethod https://<your-service>.up.railway.app/api/v1/health
```

It must return `ok: True, database: True` and a `schema_version` number. `ok: False` with "has not been migrated" means the first
start has not finished migrating; wait and retry, and read the deploy logs if it stays.

## 4. Create the accounts

There is no public sign-up. Create each person once (the password is prompted, never put on a command line):

```powershell
railway run --service holdem-api -- python -m backend.manage create-user person@example.com
```

(Run it from the bundle folder with `PYTHONPATH` pointing at it, or any checkout of this repository.) Other commands:
`set-password`, `disable-user`, `enable-user`, `revoke-sessions`, `list-users`.

## 5. Connect the Windows app

Three equivalent ways, none needs a source edit:

* **At install time:** `PokerHandTracker-Setup.exe /ApiUrl=https://<your-service>.up.railway.app` (add `/VERYSILENT` to hide the wizard).
  The installed program validates the address (HTTPS only) and saves it for that Windows user.
* **From a build that has it inside:** `powershell -ExecutionPolicy Bypass -File desktop\build\build_windows.ps1 -ApiUrl https://<...>`.
* **By hand in the app:** the first-run sign-in window has a "Backend address" box.

Then check the whole path from the installed program (credentials come from environment variables, never the command line):

```powershell
$env:POKER_TRACKER_CHECK_EMAIL = "person@example.com"; $env:POKER_TRACKER_CHECK_PASSWORD = Read-Host "Password"
& "$env:LOCALAPPDATA\Programs\Poker Hand Tracker\PokerHandTracker.exe" --backend-check "$env:TEMP\backend-check.txt"
Get-Content "$env:TEMP\backend-check.txt"
```

Every line should read `PASS`, ending in `BACKEND CHECK PASSED`.

## Backups

Railway does not back up a database for you on every plan. Take a dump before any migration you did not write yourself
(`pg_dump` against the connection details in the Postgres service) and keep it **outside** this repository (`backups/` is git-ignored).
