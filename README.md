# Crescent Pharma Compliance Platform

A single compliance platform for laboratory instruments (TLC, pH, spectrophotometer, vision, environmental and stability monitoring). It is designed to meet FDA 21 CFR Part 11, EU Annex 11, GAMP 5, GMP, ALCOA+ and CSV.

The full specification is in `docs/master-specification-v1.0.docx`.

## Structure

| Path | Stack | Purpose |
|---|---|---|
| `apps/web` | Next.js + React + TS | UI |
| `apps/server` | NestJS | API and Compliance Core (audit, e-signatures, licensing, etc.) |
| `apps/desktop` | Electron | Desktop shell for standalone mode |
| `packages/shared` | TypeScript | Types shared by all apps |
| `packages/licensing` | TypeScript | `.nxlic` format, Ed25519 verify, platform binding, fingerprint (shipped) |
| `tools/license-authority` | Node CLI | **Vendor-only** key generation and license issuing — never shipped |

## Licensing (offline activation)

Specs: License & Activation PRD V3.0 + Technical Architecture. Summary of the implementation:

- **License file** `.nxlic`: JSON envelope; Ed25519 signature over `NXGEN-LICENSE-v1\n` + canonical JSON (RFC 8785-compatible) of the payload, with a `keyId` for key rotation.
- **Binding**: primary = Platform Instance UID (`NXG-PLT-XXXX-XXXX`); secondary = weighted, hashed machine fingerprint (RAM/disk/NIC changes tolerated, motherboard swap → `REACTIVATION_REQUIRED`).
- **Activation code** `NXG-XXXX-XXXX-XXXX`: Crockford Base32 + Luhn check char; it selects the package, the signature is the trust anchor.
- **Workstation storage**: activated license is AES-256-GCM encrypted (bound to the platform UID) and **re-verified from its signature at every start**. Clock-rollback evidence is HMAC-protected.
- **Audit**: every activation step is recorded as `SYSTEM_LICENSE_SERVICE` in a hash-chained append-only log (interim until the Postgres audit engine).
- **Errors** `NX-LIC-E001…E010` per PRD, plus E011–E015 extensions (hardware changed, version scope, installation not verified, code mismatch, identity invalid).

### Try it locally

```bash
npm run build -w @crescent/shared -w @crescent/licensing
npm run dev:license -w @crescent/server   # simulates install + issues a dev license, prints the activation code
npm run dev:server                        # restart if it printed "new dev signing key"
npm run dev:web                           # http://localhost:3000 → enter the code
```

### Vendor workflow

```bash
npm run build -w @crescent/license-authority
node tools/license-authority/dist/cli.js keygen --out tools/license-authority/keys/prod --label "NxGen 2026"
# On the workstation (service function): POST /api/licensing/request  → NXR1… code / .nxreq file
node tools/license-authority/dist/cli.js issue --key <keyId>.private.pem --request site.nxreq \
  --customer-id CUST-001 --customer-name "Crescent Pharma" --modules ph,tlc --out site.nxlic
```

## Modules (signed `.nxmod` packages)

Instrument functions are separate modules installed into the core (Technical Architecture §3–§6, Option B).
The first is **pH** (`modules/ph`): pH meters that reach NxGen through the AICAN USB dongle (ESP-NOW → USB serial,
same JSON packets as the LabApp WebSocket app).

```bash
npm run build:modules                        # builds modules/ph/dist and modules/tlc/dist
node tools/license-authority/dist/cli.js module-pack \
  --key tools/license-authority/keys/<vendor>.private.pem \
  --dir modules/tlc/dist --out dist-modules/nxgen-tlc-1.0.0.nxmod     # same for ph
```

Install it in NxGen under **Modules → Choose .nxmod package** (IT Administrator or Super Administrator; reason and
electronic signature). The core checks the Ed25519 signature, every file's SHA-256, the licence entitlement and the
core version; runs the module's prefix-checked migrations (`ph_*` tables only); and re-verifies the files at every
start. Disabling a module hides it and blocks its instruments; its data is kept.

- **TLC** (`modules/tlc`): plate analyses (`TLC-0001`…) on an approved TLC method and a usable instrument; original
  plate images (white / UV 254 / UV 366) stored once with SHA-256; Rf evaluation against the method's Rf windows
  (method parameters with unit `Rf`, e.g. `Paracetamol · 0.40–0.50 · Rf`); signed review and approval; instrument check.
- Contract a module may use: `packages/module-sdk` (core API v1).
- Device gateway: **Instruments → Connections** configures the dongle's serial port. During development,
  `POST /api/gateway/simulator/packets` feeds packets (refused when `NODE_ENV=production`; data is marked simulated).

## Getting started

```bash
npm install
cp .env.example .env
npm run db:up          # Postgres via Docker (or point DATABASE_URL at a local install)
npm run build -w @crescent/shared
npm run dev:server     # http://localhost:4000
npm run dev:web        # http://localhost:3000
npm run dev:desktop    # Electron window loading the web app
```

## Desktop app (local builds)

`npm run package:win` (on the Windows PC) builds `apps\desktop\release\NxGen-Setup-2.0.0.exe`. It installs NxGen
for all users of the PC (administrator rights once) with Start menu and desktop shortcuts, and it carries everything
NxGen needs: the service, the screens, the IDS camera helper and a **built-in PostgreSQL 16 database**. On first start
NxGen creates that database itself (random password, listening on 127.0.0.1:47811 only) in `C:\ProgramData\NxGen`,
which also holds the data folder (licence binding, installed modules). Every Windows user of the PC sees the same
NxGen data; uninstalling NxGen keeps that folder. Windows installations always use the built-in database: there is no
setting for an external server. Build the installer on the lab PC itself: it bundles `nxgen-camera.exe`, which
`tools/camera-helper/build.ps1` builds there against IDS peak.

`npm run package:mac` builds a Mac test app that uses the database server named in `.env` (e.g. the Aiven test
database); `NXGEN_BUNDLE_POSTGRES=1` gives it the built-in database instead.

Activation (master specification §11; lab PCs have no internet): the installer asks for the **activation key** from
AICAN and saves it in `C:\ProgramData\NxGen\activation-key.txt`. At the first start NxGen records its installation
(Smart Installer step: Platform Instance identity, checks, `data\platform\installation-report.json`) and shows the
activation screen with the key filled in: **Save Activation Request** → carry the `.nxreq` to AICAN →
`tools/license-portal` issues the `.nxlic` locked to that PC → **Select License File**. A build made with
`NXGEN_LICENSE_PORTAL_URL` activates online with the key alone instead (sites with internet).

## Smart Installer

`NxGen-Setup-2.0.0.exe` is the 12-step NxGen Smart Installer (`docs/smart-installer-plan.md`): a stub that unpacks
NxGen to a temporary folder (splash picture, administrator rights) and starts it; NxGen then opens as the
installation wizard instead of the application (also `NxGen --smart-installer`). There are no Windows setup pages.
What it does on a new installation: checks the package against its manifest, scans the computer, copies the program
(only files the manifest lists), registers the Windows service `NxGen`, creates the data and backup folders and closes
them to Windows users, records them in `C:\ProgramData\NxGen\install.json`, starts the service — which creates and
starts the built-in database, creates the Platform Instance identity and starts the NxGen service (which applies the
schema) — creates the shortcuts and the Windows "Apps" entry, verifies files / database / security / services, and writes the evidence
documents (JSON, with a SHA-256 manifest) to `<data>\installation\<installation id>\`. A failed step undoes what the
run installed; the data folder is never removed. Log: `C:\ProgramData\NxGen\logs\installer-<id>.log`.
Uninstall: Windows Settings → Apps → NxGen (`NxGen.exe --uninstall`): the Windows service is stopped and removed with
the program; the data folder is kept.

**Windows service and permissions.** The database and the NxGen service run in one Windows service, `NxGen`
(`resources\service\NxGenService.exe`, compiled from `apps/desktop/service-wrapper/NxGenService.cs` by the build;
it runs `service-host.js`), under its own account `NT SERVICE\NxGen`, starting with Windows and restarted by Windows
if it ends. The NxGen window starts nothing itself. The record folders (database, `data\` with keys, licences and
identity, backups, installation evidence) are open only to that account, SYSTEM and Administrators; Windows users may
read `install.json` and the `logs` folders, nothing else. Logs: `<data>\logs\service-host.log`, `service.log`,
`service-state.json`; `C:\ProgramData\NxGen\logs\service-wrapper.log`. An administrator stops or starts it in
Services (or `sc stop NxGen` / `sc start NxGen`).

Upgrade (NxGen already installed, by either setup): the wizard copies `database\` and `data\` to
`<backup>\pre-upgrade-<id>\`, removes the earlier program folder and its Windows entry, then installs as above; the
records stay where they are. Close NxGen first.

Not built yet: Repair, silent install, PDF
evidence, a signed release manifest and a code-signed setup (a build made on site shows both as
warnings, and trusts the development licence keys). The setup file is not compressed (about 0.5 GB) so that it unpacks
quickly. The earlier standard Windows setup is no longer built (it leaves the record folders open to every Windows
user); `NXGEN_STANDARD_SETUP=1 npm run package:win` still builds it for a test.

- `npm run dev:installer` builds the screens (`apps/desktop/installer-ui` → `dist/installer-ui`) and opens the wizard
  from the repository on this computer; it stops after the plan (screen 8) and nothing is installed. On macOS the
  scan is a development preview (several checks report "Unknown").
- The checks (`apps/desktop/src/installer/checks.ts`, `locations.ts`, `plan.ts`) are pure given a `Host`
  (`host.ts`); `real-host.ts` answers from Windows (one PowerShell script) or Node. The install engine (`engine.ts`:
  order, warnings, rollback) runs steps from `install-ops.ts`; `evidence.ts`, `uninstall.ts`.
  Tests: `npm test -w @crescent/desktop`.
- The screens can be opened in a plain browser with a mock computer: `npx vite apps/desktop/installer-ui` then
  `?screen=6&mock=warnings` (`mock=blocked`, `mock=existing`, `screen=9&mock=installfail`).
- Smoke test in Electron: `NXGEN_INSTALLER_SMOKE_SHOT=/tmp/s.png NXGEN_INSTALLER_SCREEN=6 npx electron . --smart-installer`
  in `apps/desktop` prints the real scan and saves a screenshot.

Building the Windows installer (on the lab PC, one time):

1. Install Node.js 22, Git, Python 3.10+ (tick "Add python.exe to PATH") and IDS peak; check the camera in IDS peak
   Cockpit, then close Cockpit. Turn on **Developer Mode** (Settings → System → For developers): electron-builder
   unpacks its Windows tools from an archive with symbolic links, which Windows only allows in Developer Mode or as
   administrator ("Cannot create symbolic link : A required privilege is not held by the client").
2. `git clone …` (not into OneDrive), `npm install`, and copy `apps/server/config/trusted-license-keys.dev.json` from
   the development Mac (it holds the public key the portal signs with).
3. `npm run build -w @crescent/shared -w @crescent/licensing -w @crescent/module-sdk`, then
   `npm run package:win` → `apps\desktop\release\NxGen-Setup-2.0.0.exe` (the Smart Installer) and
   `NxGen-Standard-Setup-2.0.0.exe` (no portal address: offline activation).

Installing: run the setup and follow the 12 steps (the activation key is asked on the last one); open NxGen → Save Activation Request → licence file
from AICAN → Select License File → create the first administrator → install the TLC module under **Modules → Choose .nxmod package**. The real camera is used
(`NXGEN_CAMERA=ids`); to test without one put `NXGEN_CAMERA=simulator` in `C:\ProgramData\NxGen\nxgen.env`. Logs:
service `%APPDATA%\NxGen\logs\service.log`, database `C:\ProgramData\NxGen\database\postgres.log`.
