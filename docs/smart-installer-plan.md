# NxGen Smart Installer plan — from the standard Windows setup to the 12-step Smart Installer

Written 27 Nov 2026. Target: the 12-screen "NxGen Smart Installer" mock-up (Welcome → Installer
Verification → Deployment Type → Installation Location → System Scan → System Readiness → Prerequisites →
Installation Plan → Installing NxGen → Verification → Installation Evidence → Complete). Specification:
master specification §3 (deployment modes), §15 (installation process), §16 (installation validation
report), §17 (integrity checksums), §18 (startup validation), §19 (backup), §21 (IQ/OQ package).

## 0. Where we are today

| Piece | What it does now | File |
|---|---|---|
| Setup program | electron-builder **NSIS** wizard with the standard Windows pages (licence, folder, progress, finish), per-machine, plus one custom "Activation key" page | `apps/desktop/scripts/package.mjs`, `apps/desktop/build/installer.nsh` |
| Install actions | Copies the app; installs IDS peak silently if bundled; creates `C:\ProgramData\NxGen` and gives the **Users group Modify** on it; saves the activation key to `activation-key.txt` | `installer.nsh` |
| Database | Built-in PostgreSQL 16 created at the **first start of the app**, not during setup (random password, 127.0.0.1:47811) | `packages/local-postgres`, `apps/desktop/src/main.ts` |
| "Smart Installer step" | Runs at **every app start** before the service: Platform Instance identity, data folder, service files, migrations present, database reachable, trusted keys → `installation.json` + `installation-report.json`; bootstrap journal events | `apps/server/src/installer/*`, `apps/server/src/platform/platform-identity.service.ts`, `apps/server/src/audit/bootstrap-journal.ts` |
| Service | Runs as a child of the NxGen window, as the signed-in Windows user, only while the window is open | `apps/desktop/src/service.ts` |
| Activation | In the app after first start (key, `.nxreq`, `.nxlic`), then first administrator | `apps/web/src/components/ActivationWizard.tsx` |
| Signing | **No Authenticode certificate.** Licences and module packages are signed with the vendor Ed25519 key; the setup program is not signed at all | `tools/license-authority` |

So most of the *substance* behind the mock-up already exists (identity, checks, report, journal,
built-in database). What is missing is (a) a custom-branded wizard instead of NSIS pages, (b) doing
the real work — database, verification, evidence — **during installation** instead of at first start,
and (c) the evidence the mock-up promises (readiness report, manifests, evidence package).

## 1. How to build a custom installer UI — decision

| Option | Look of the mock-up | Effort | Notes |
|---|---|---|---|
| A. NSIS custom pages (nsDialogs) | No — Win32 controls only, no left step rail, no cards/badges | Low | What we have; a dead end for this design. |
| B. WiX v4 MSI + Burn bootstrapper with a WPF UI | Yes | High | Best for Group Policy/SCCM roll-out; new toolchain (C#/.NET, WiX), second UI codebase. |
| **C. Electron wizard in NxGen's own runtime, started by a tiny setup stub (recommended)** | Yes, exactly | Medium | One runtime, one UI stack (React + Tailwind, the web app's design system), Node does the real work. Same wizard can later drive a Linux `.deb`. Screens can be tested headless like the pH/TLC screens. |

**How option C works**

1. `NxGen-Setup-2.0.x.exe` is a small NSIS **stub with no pages**: requests administrator rights,
   extracts the payload (NxGen app, service, screens, PostgreSQL, camera helper, optional IDS peak,
   VC++ runtime) to a temporary folder, and runs `NxGen.exe --smart-installer`. The stub only unpacks
   and waits; it shows a single splash ("Preparing the NxGen Smart Installer…").
2. `NxGen.exe --smart-installer` opens a frameless 1000×640 window with the wizard. The wizard is a
   separate small React bundle (`apps/installer-ui`, Vite + Tailwind, same tokens as `apps/web`), not a
   Next.js route: it must work before any service or database exists.
3. The Electron main process (`apps/desktop/src/installer/`) does every real action through a typed
   IPC API (`scan()`, `verifyPackage()`, `install(plan)`, `verify()`, `exportEvidence()`), reporting
   progress events. The renderer never touches the file system.
4. The stub exits with the wizard's result code, so silent/unattended installs work (§6.7).

## 2. The 12 screens mapped to real NxGen behaviour

The mock-up is followed screen by screen. Where it shows something NxGen does not have, the plan
shows what NxGen really does instead (marked ⚠).

| # | Screen | What it shows | What really happens |
|---|---|---|---|
| 1 | Welcome | Product, version 2.0.x, the six things the installer does; **Installation Type**: New (recommended) / Repair / Upgrade | Detects an existing NxGen (uninstall registry key of the old NSIS install, `installation.json`, `C:\ProgramData\NxGen`) and pre-selects the right type; New is disabled when NxGen is installed, Repair/Upgrade disabled when it is not. Installation ID `NXI-<year>-<6 hex>` is assigned here and shown in every footer. |
| 2 | Installer Verification | Publisher, installer version, digital signature, package integrity (SHA-256), manifest | **Package manifest** (§4.1) signature checked against the trusted vendor key built into the stub; every payload file's SHA-256 checked against it. Authenticode signature of the setup program checked with `Get-AuthenticodeSignature`. ⚠ Until we have a code-signing certificate this row shows **NOT SIGNED (warning)** — never a fake "Valid". Any manifest mismatch is a blocking failure. |
| 3 | Deployment Type | Standalone Laboratory Workstation (selected); Server, Client, Acquisition Node "coming soon" | Only Standalone is enabled (matches spec §3 today: everything on one PC, built-in database). The other three are shown disabled with "Coming soon". |
| 4 | Installation Location | Application folder, controlled-data folder, backup folder, each with required/recommended space, free space and PASS | Defaults `C:\Program Files\NxGen`, `C:\ProgramData\NxGen` (data + database), `C:\ProgramData\NxGen\backups`; Browse… on each. Checks: NTFS, local fixed disk (no network/USB/OneDrive path), free space vs. the real payload size and recommended data size, writable, not inside each other wrongly. Upgrade/Repair lock the data folder to the existing one. |
| 5 | System Scan | Live checklist with progress | Each check is a probe with PASS / WARNING / FAIL and a detail (§3). Runs in the main process; screen shows the current check ("Checking installed runtime components…"). |
| 6 | System Readiness | "READY FOR INSTALLATION" or the blockers; System, Required software, Security columns | Summary of §3: blocking failures disable Next; warnings need a tick "I have reviewed the warnings". "Export" saves the System Readiness Report (PDF + JSON) at this point too. |
| 7 | Prerequisites | Components, status, action (Install / Already installed) | Real list only (§5): built-in PostgreSQL 16, Microsoft Visual C++ 2015–2022 x64 runtime *if the PostgreSQL build needs it* (to confirm on Windows), IDS peak camera software (optional, only when the TLC camera is used). ⚠ The mock-up's ".NET Desktop Runtime 8" is not shown: NxGen does not use .NET. "All components are included in the verified package; no internet needed" — true for us. |
| 8 | Installation Plan | Numbered list of actions; "NxGen will not" box | Generated from the choices, real steps only (§6.2), e.g. *Install prerequisites · Copy NxGen application · Create controlled-data folders and permissions · Create NxGen database · Apply database schema (migrations 001–0nn) · Create Platform Instance identity · Install licensing trust keys · Install camera helper · Register NxGen services (if §7 decision 3) · Create shortcuts and uninstall entry · Start and verify*. "NxGen will not: disable antivirus, disable Windows Firewall, delete unrelated software, delete existing customer files" — and the code must honour it. ⚠ The mock-up's 18 separate "Identity / Authorization / Audit Trail … Service" installs are one NxGen service with those components; they are verified individually in step 10 instead. |
| 9 | Installing NxGen | Overall progress, per-step status, started / elapsed / warnings / errors | Executes the plan (§6.2) with a transaction-style rollback: on failure everything created in this run is removed, **nothing that existed before is touched**, and the screen shows the failed step, the log path and "Retry / Close". Close is disabled while a step runs. |
| 10 | Verification | Platform files, Database, Security, Platform services, overall PASS | Real checks against the installed system (§6.3): files vs. manifest, database service up, connection, schema version = latest migration, read/write test in a scratch table; folder ACLs; service starts; `/api/system/health`; audit write + read-back (hash chain intact); signature service self-test; licensing service answering `NOT_ACTIVE`; backup folder writable. Replaces today's first-start Smart Installer step for new installs. |
| 11 | Installation Evidence | List of generated documents; "Evidence package integrity VERIFIED"; Export Evidence Package | Generates the evidence set (§6.4) into `<data>\installation\<installation id>\`, then a manifest of their SHA-256 signed by the installation; Export copies a ZIP to a chosen folder/USB stick. |
| 12 | Complete | INSTALLATION VERIFIED; installation ID, Platform Instance, version, date; "Next step: complete initial configuration and IQ/OQ qualification"; View Installation Report; Finish | Adds an **Activation** panel (our flow): "Save activation request (.nxreq)" — possible now because the Platform Instance exists — and the optional activation key (replaces today's NSIS key page). Finish opens NxGen at the activation screen. |

## 3. System scan — the real checks and limits

| Check | PASS | WARNING | FAIL (blocks) |
|---|---|---|---|
| Operating system | Windows 10 22H2 or Windows 11, 64-bit | Windows 10 older than 22H2 | 32-bit, Windows 8.1 or older |
| Processor | x64, 4+ logical cores | 2–3 cores | ARM64 (no PostgreSQL/camera build yet) |
| Memory | 8 GB+ | 4–8 GB | < 4 GB |
| Application storage | free ≥ payload × 2 | — | free < payload + 500 MB |
| Data storage | free ≥ 100 GB | 20–100 GB | < 20 GB |
| Backup storage | separate physical disk | same disk as data | not writable |
| Administrator rights | elevated | — | not elevated |
| Ports | 47810 (service) and 47811 (database) free on 127.0.0.1 | — | in use by another program |
| Existing PostgreSQL | none on 47811 | other PostgreSQL present (informational) | — |
| Pending Windows restart | none | restart pending | — |
| System time | Windows Time synchronised | not synchronised or drift > 1 min (audit timestamps depend on it) | — |
| Power configuration | sleep disabled on AC | sleep enabled (meters and dongle stop being read while asleep) | — |
| Windows Security / Firewall / endpoint protection | reported as found (informational only; NxGen never changes them) | antivirus off | — |
| Serial (UART) adapters | dongle found (gateway's USB-UART detection) | none plugged in (informational) | — |
| IDS camera software | installed or not needed | camera chosen but IDS peak missing and not bundled | — |
| Previous NxGen | none (New) / found (Upgrade, Repair) | data folder found without program (offer "Reuse existing data") | version newer than this installer (downgrade) |

Every probe is a small function with an injected system interface, so each limit is unit-tested
without Windows (`apps/desktop/src/installer/checks/*.spec.ts`).

## 4. Integrity and signing

1. **Release manifest (spec §17).** The build writes `manifest.json`: every payload file with size and
   SHA-256, the version, build number, git commit, and the migrations list. It is signed with the vendor
   Ed25519 key we already use for licences and `.nxmod` packages (`tools/license-authority`, new
   `release-sign` command). The stub and the wizard carry the trusted public key. This gives a real
   "Package integrity" and "Manifest" check even before Authenticode exists.
2. **Code signing (Authenticode).** Needed for the "Digital Signature / Publisher" row, for Windows
   SmartScreen and for customers' IT. Requires buying a code-signing certificate (EV or OV, in the
   company's legal name) — decision 1. Until then the row is an honest warning.
3. **Startup validation (spec §18)** later reuses the same manifest: at every start the app re-checks
   critical files and refuses regulated functions (safe mode) if they changed.

## 5. What NxGen itself must change

1. **Database at install time.** Initialise the built-in PostgreSQL cluster, create the database and
   run all migrations during step 9 (reuse `LocalDatabase` and the migrator), so verification covers
   the database. First start then only starts it.
2. **Chosen locations.** Today `C:\ProgramData\NxGen` is fixed in code (`machineDirectory`). The
   installer writes `C:\ProgramData\NxGen\install.json` (always at this fixed path) naming the data,
   database and backup folders; the desktop app and service read it. Upgrade keeps it.
3. **Folder permissions.** Today every Windows user gets *Modify* on the whole data folder, so anyone
   can edit or delete database files and the audit journal — a 21 CFR Part 11 gap. Target: Administrators
   and the NxGen service account Full; Users Read only on `data\` and none on `database\`. This only
   works once the service runs as its own account (decision 3); until then keep today's rights and
   report them as a warning in the evidence.
4. **Install-time verification instead of first-start verification.** Keep `runSmartInstaller` as the
   start-up re-check after updates, but make the installer the place that creates the identity and the
   verified installation record (`source: SMART_INSTALLER`), with the evidence.
5. **Backup folder.** Created and verified now; scheduled backup and restore (spec §19) is separate work
   that will use it.
6. **Upgrade from today's NSIS installs.** Detect electron-builder's uninstall key
   (`HKLM\...\Uninstall\<NxGen GUID>`), back the database up with `pg_dump` into the backup folder, remove
   the old program files (never `C:\ProgramData\NxGen`), install, migrate, verify.

## 6. The install engine

1. **Modes.** *New*: everything. *Repair*: re-check files against the manifest, re-copy damaged or missing
   ones, re-register shortcuts/services, re-verify; never touches data or database contents. *Upgrade*:
   backup → stop NxGen → replace program → migrate → verify. *Uninstall* (from Windows "Apps"): removes
   the program, shortcuts and services; keeps the data folder and says so; offers to export the
   evidence first.
2. **Steps (step 9), each with undo:** extract → prerequisites (VC++ runtime, IDS peak, silent, exit
   codes 0/3010 accepted) → copy program → folders + ACLs → `install.json` → database cluster →
   database + migrations → Platform Instance identity → trust keys → camera helper → services (decision
   3) → shortcuts → uninstall entry (custom uninstaller) → start → handoff to verification.
3. **Verification (step 10)** runs against the real running service and database; a FAIL keeps the
   installation but marks it *not verified* (activation stays closed, as today), with Repair offered.
4. **Evidence (step 11)** — each as PDF (for the IQ binder) and JSON (machine-readable), in
   `<data>\installation\<NXI-…>\`:
   System Readiness Report · Installation Report (spec §16 fields) · Environment Baseline (OS, hardware,
   security products, time source, power) · Installed Component Manifest · File Verification Report ·
   Service Verification Report · Database Verification Report · Security Baseline Report (ACLs, ports,
   signing status) · Installation Journal (the bootstrap journal entries of this run, hash-chained) ·
   Evidence Manifest (SHA-256 of every file above, signed with the platform identity key).
   The journal entries are imported into the database audit trail at first start (already implemented).
5. **Logs.** `<data>\logs\installer-<NXI-…>.log`, linked from every failure message.
6. **Audit actor.** Installer events are recorded as `SYSTEM_INSTALLER` with the Windows user who ran
   setup and the machine name.
7. **Silent install for IT.** `NxGen-Setup.exe /S /answers=answers.json` runs the same engine without UI,
   same checks (warnings must be pre-accepted in the answers file), same evidence; exit code 0 / 1 / 3010.

## 7. Decisions needed before building

1. **Code-signing certificate** — buy one now (EV recommended; 1–3 weeks to issue), in which legal name?
2. **Publisher name** — the mock-up says "Crest Scientific Pvt. Ltd."; the app and licences say AICAN.
   Which goes on the installer, the certificate and the evidence reports?
3. **Run NxGen as Windows services** (service + database under a dedicated account, starting with
   Windows) instead of inside the window of whoever is signed in? Recommended: meters keep being read
   while nobody is signed in, and the data folder can be locked down (§5.3). It changes how the desktop
   app starts and is the largest single piece of work here.
4. **Minimum hardware and OS** — confirm the limits in §3 (especially the 100 GB data recommendation).
5. **Activation in the installer** — offer "Save activation request" and the key on the Complete screen
   (proposed), or keep activation entirely at first start?
6. **IDS peak** — bundle it in every installer, or only in TLC lab builds?

## 8. Status

**New installation built end to end (3 Dec 2026); not yet run on Windows.**

- `NxGen-Setup-<v>.exe` is electron-builder's *portable* target used as the stub: it unpacks to a temporary folder
  showing `build/installer-splash.bmp`, asks for administrator rights and starts NxGen, which sees
  `PORTABLE_EXECUTABLE_FILE` and opens the wizard. The standard NSIS setup is still built as
  `NxGen-Standard-Setup-<v>.exe`.
- Screens 1–12 (`apps/desktop/installer-ui/`). Engine `src/installer/engine.ts` (order, optional steps, rollback)
  over `install-ops.ts` (copy, folders + permissions, `install.json`, database, identity via the service's installer
  step, service start = schema, shortcuts, uninstall entry; verification of files / database / security / services),
  `evidence.ts` (nine JSON documents + evidence manifest, re-read and compared), `uninstall.ts`
  (`NxGen.exe --uninstall`). The app reads the data folder from `C:\ProgramData\NxGen\install.json`
  (`service.ts: machineDirectory`).
- `package.mjs` writes `manifest.json` (SHA-256 of every file) when the unpacked app is final. It is **not signed**
  on a build PC; the wizard shows publisher and manifest as warnings for such a local build and still checks every file.
- Tested on the development Mac: 36 unit tests (engine order/rollback, on-disk steps, evidence, uninstall script),
  and one real run of the engine in a scratch folder (database created, service started, 12 migrations, verification,
  evidence; a second run reused the data). Windows-only parts never run yet: the stub, PowerShell probes, `icacls`,
  `reg`, shortcuts, the IDS setup, the uninstall script.

Deliberately different from the earlier sections, for now: rollback never removes the data folder (not even one
created in the same run); the Visual C++ runtime is not carried, so a missing one is a warning; the activation key is
asked on screen 12 but the `.nxreq` is still saved in NxGen; evidence is JSON only and not signed with the platform key.

Upgrade (3 Dec 2026): backup by file copy of `database\` and `data\` into `<backup>\pre-upgrade-<id>\` (the
database must be stopped), then the earlier program folder and its Uninstall registry key are removed directly —
**not** with the NSIS uninstaller, which runs `taskkill /im NxGen.exe` and would close the wizard — then the
new-installation steps. After the old program is removed a failure cannot restore it; records and backup remain.
The build stores the setup uncompressed and prunes typings/source maps/readmes from the service's `node_modules`
to shorten unpacking (first Windows run: about three minutes on battery).

**Windows service and closed record folders (7 Dec 2026, decision 3 taken: yes) — not yet run on Windows.**
After the first complete Windows run (upgrade, `NXI-2026-198E40`, PASS_WITH_WARNING) an outside audit of the
installation listed eleven defects; five of them (database credentials, storage key, licence / identity / time-state
files, records and backups, installation evidence all modifiable by any Windows user) had one cause: NxGen ran as the
signed-in user, so the Users group had Modify on the data folder. Now:

- One Windows service `NxGen` (`service-wrapper/NxGenService.cs`, compiled by `package.mjs` with the C# compiler of
  Windows; C# 5 only) under the virtual account `NT SERVICE\NxGen`, automatic start, restart on failure, a signed-in
  user may start but not stop it. It runs `src/service-host.ts` (NxGen.exe as Node): database → installation check →
  NxGen service, reporting in `<data>\logs\service-state.json`; closing its standard input stops both in order.
  The cluster is created by the service, not by the elevated installer (initdb drops administrator rights and would
  have no access to the closed folder).
- `windows-service.ts`: `sc` and `icacls` arguments as pure functions. Each of ProgramData\NxGen, data and backup:
  inheritance off; SYSTEM and Administrators Full, the service SID Modify; grants to Users / Everyone / Authenticated
  Users removed recursively. Users: read on the top folder itself, `install.json` and the `logs` folders.
- Engine order: program → Windows service (registered) → folders + permissions → install.json → database (service
  started) → identity → service answering → shortcuts → uninstall entry. An upgrade stops an existing service first.
- `main.ts`: when `install.json` names a service the window only waits for 127.0.0.1:47810 (asks Windows to start
  the service once; shows what the service reported if it stays down). Installations without it (Mac test builds)
  start the database and service themselves as before.
- Verification reads the permissions back (Get-Acl → SDDL) and the service's account, start type and quoted path;
  every item records method, expected and actual. A local build's development licence keys are a warning.
- Also from the audit: Windows 11 named by build number (ProductName still says "Windows 10"); the IDS peak entry
  chosen by name then highest version; only manifest-listed files are installed (the build tool adds
  `resources\elevate.exe` after the manifest is written) and unlisted files are a verification failure; the port
  check passes when the ports are held by the installed NxGen. The standard NSIS setup is no longer built by default.
- To check on Windows: the service starts under the virtual account; the camera helper and the USB dongle work from
  the service (session 0); licence fingerprint unchanged for an activated installation; NxGen opened by a
  non-administrator.

Not built: Repair, silent mode, PDF evidence, release-manifest signing, Authenticode. Decision 2 taken (3 Dec 2026): the publisher is **CRESCENT SCIENTIFIC PVT. LTD.**; the installer does not mention AICAN
(the internal app id `com.aican.nxgen` is unchanged). Assumptions while the other decisions are open: no code signature (warning);
IDS peak installed when the package carries it.

## 9. Phases

| Phase | Content | Size | Result |
|---|---|---|---|
| 1 | Wizard shell and screens 1–8 with real read-only checks (scan, readiness, locations, verification of the manifest); design matched to the mock-up; runs in development on Mac/Windows without installing | 3–4 sessions | Every screen reviewable; checks unit-tested |
| 2 | Release manifest + vendor signature; setup stub; install engine for *New* (steps 9) incl. database at install time, `install.json`, rollback | 4 sessions | Fresh install on a clean Windows 11 VM |
| 3 | Verification (10), evidence package (11), Complete + activation request (12); remove first-start creation for new installs | 3 sessions | IQ-ready evidence from a real install |
| 4 | Upgrade (from today's NSIS installs and from Smart Installer installs), Repair, custom uninstaller, silent mode | 3 sessions | All four modes tested |
| 5 | Windows services + locked-down permissions (if decision 3) | 3–4 sessions | Service runs without a signed-in user |
| 6 | Authenticode signing in the build (when the certificate arrives) and startup validation (spec §18) | 1–2 sessions | Signed setup; safe mode on tampering |

**Testing.** Checks and engine steps: unit tests with a fake system interface. Screens: headless
renders compared with the mock-up. End-to-end: a clean Windows 11 VM snapshot per scenario — fresh;
fresh with low disk / no admin / ports busy; repair after deleting a program file; upgrade from the
current 2.0.0 NSIS install with data; uninstall keeps data; silent install. Windows runs must happen on
the lab PC or a Windows VM — the development Mac cannot run them.

## 10. Risks

- **No code-signing certificate**: SmartScreen warns on every download and customers' IT may block an
  unsigned installer; the mock-up's "Digital Signature: Valid" cannot be shown honestly until it exists.
- **Permissions**: until decision 3 the data folder stays writable by all users — must be stated in the
  Security Baseline report, not hidden.
- **Payload size**: the setup carries Electron, PostgreSQL and possibly IDS peak (~400–700 MB); the stub
  must extract to a folder with enough space and clean it up after.
- **Antivirus** may quarantine `nxgen-camera.exe` (PyInstaller) or slow extraction; signing helps, and the
  scan reports the antivirus product so support can whitelist.
- **Upgrade data safety**: always back up before migrating; never delete `C:\ProgramData\NxGen` in any mode.
