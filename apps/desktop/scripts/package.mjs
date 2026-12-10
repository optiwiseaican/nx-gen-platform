// Builds the NxGen desktop app for the computer it runs on:
//   macOS (Apple Silicon): NxGen.app and a .dmg        npm run package:mac
//   Windows (x64):         npm run package:win
//     NxGen-Setup-<v>.exe           the Smart Installer: a stub that unpacks NxGen and opens its own
//                                   installation wizard (docs/smart-installer-plan.md)
//   The earlier standard Windows setup (NSIS pages) is no longer built: it runs NxGen as the signed-in user
//   with the record folders open to every Windows user. NXGEN_STANDARD_SETUP=1 still builds it for a test.
// Everything is assembled in a temporary folder, so running dev servers are not disturbed.
// Windows builds must be made on Windows: the camera helper (nxgen-camera.exe, IDS peak) and the
// service's native modules are built for the machine they are packaged on.
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import { build as esbuild } from 'esbuild';
import { build as electronBuilder } from 'electron-builder';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { basename, dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';

const target = process.argv[2];
if (target !== 'mac' && target !== 'win') throw new Error('Usage: node scripts/package.mjs mac|win');
if (target === 'mac' && process.platform !== 'darwin') throw new Error('The Mac app is built on a Mac.');
if (target === 'win' && process.platform !== 'win32') throw new Error('The Windows installer is built on the Windows PC (it bundles the IDS camera helper built there).');

const desktop = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repo = resolve(desktop, '..', '..');
// The real path: on macOS the temp folder sits behind a symlink, which packaging refuses.
const stage = mkdtempSync(join(realpathSync(tmpdir()), `nxgen-${target}-`));
const run = (cmd, args, cwd = repo, env = process.env) => execFileSync(cmd, args, { cwd, env, stdio: 'inherit' });
// npm and tsc through Node itself: on Windows they are .cmd files, which cannot be started without a shell.
const npmCli = process.env.npm_execpath && basename(process.env.npm_execpath).startsWith('npm-cli')
  ? process.env.npm_execpath
  : join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
const npm = (args, cwd = repo, opts = {}) => execFileSync(process.execPath, [npmCli, ...args], { cwd, stdio: 'inherit', ...opts });
// Directory links: junctions on Windows need no administrator rights.
const linkDir = (to, at) => symlinkSync(to, at, process.platform === 'win32' ? 'junction' : 'dir');
const step = (s) => console.log(`\n== ${s}`);

step('Shared packages');
npm(['run', 'build', '-w', '@crescent/licensing', '-w', '@crescent/module-sdk', '-w', '@crescent/local-postgres']);

step('Service');
const server = join(stage, 'server');
const serverSrc = join(repo, 'apps', 'server');
run(process.execPath, [join(repo, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', 'tsconfig.build.json', '--outDir', join(server, 'dist'), '--incremental', 'false', '--noEmit', 'false'], serverSrc);
if (!existsSync(join(server, 'dist', 'main.js'))) throw new Error('The service did not build to dist/main.js');
cpSync(join(serverSrc, 'src', 'database', 'migrations'), join(server, 'dist', 'database', 'migrations'), { recursive: true });
mkdirSync(join(server, 'config'));
for (const f of ['trusted-license-keys.json', 'trusted-license-keys.dev.json']) {
  if (existsSync(join(serverSrc, 'config', f))) cpSync(join(serverSrc, 'config', f), join(server, 'config', f));
}

step('Service dependencies');
const packs = join(stage, 'packs');
mkdirSync(packs);
const packed = {};
for (const [name, dir] of [['@crescent/licensing', 'packages/licensing'], ['@crescent/module-sdk', 'packages/module-sdk']]) {
  const out = npm(['pack', '--pack-destination', packs, '--silent'], join(repo, dir), { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim().split(/\r?\n/).pop();
  packed[name] = `file:${join(packs, out)}`;
}
const serverPkg = JSON.parse(readFileSync(join(serverSrc, 'package.json'), 'utf8'));
writeFileSync(join(server, 'package.json'), JSON.stringify({ name: 'nxgen-service', version: '2.0.0', private: true, main: 'dist/main.js', dependencies: { ...serverPkg.dependencies, ...packed } }, null, 2));
npm(['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--no-package-lock'], server);
// Files Node never loads (typings, source maps, readmes): about half of the service's files. Fewer files make
// the setup unpack and copy faster, and give the antivirus less to scan. Licence files stay.
{
  const unused = /\.(ts|mts|cts|map|md|markdown)$/i;
  let removed = 0;
  const prune = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) prune(full);
      else if (entry.isFile() && unused.test(entry.name) && !/^licen[sc]e/i.test(entry.name)) {
        rmSync(full);
        removed++;
      }
    }
  };
  prune(join(server, 'node_modules'));
  console.log(`Removed ${removed} files the service never loads (typings, source maps, readmes)`);
}

step('Screens');
const webSrc = join(repo, 'apps', 'web');
const webCopy = join(stage, 'web-build');
const skip = new Set(['.next', 'out', 'node_modules', 'tsconfig.tsbuildinfo']);
cpSync(webSrc, webCopy, { recursive: true, filter: (src) => src === webSrc || !skip.has(basename(src)) || dirname(src) !== webSrc });
linkDir(join(repo, 'node_modules'), join(stage, 'node_modules'));
if (existsSync(join(webSrc, 'node_modules'))) linkDir(join(webSrc, 'node_modules'), join(webCopy, 'node_modules'));
const webEnv = { ...process.env };
delete webEnv.NEXT_PUBLIC_API_URL; // the screens and API share one address in the app
run(process.execPath, [join(repo, 'node_modules', 'next', 'dist', 'bin', 'next'), 'build'], webCopy, webEnv);
cpSync(join(webCopy, 'out'), join(stage, 'web'), { recursive: true });
rmSync(webCopy, { recursive: true, force: true });

// The lamp box camera helper. IDS peak has no macOS build, so only the Windows app carries it.
let cameraHelper = null;
let idsPeak = null;
if (target === 'win') {
  step('Camera helper');
  const helperSrc = join(repo, 'tools', 'camera-helper');
  const exe = join(helperSrc, 'dist', 'nxgen-camera.exe');
  // Rebuild when the helper changed since the last build (or it was never built).
  if (!existsSync(exe) || statSync(join(helperSrc, 'nxgen_camera.py')).mtimeMs > statSync(exe).mtimeMs) {
    try {
      run('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(helperSrc, 'build.ps1')], helperSrc);
    } catch {
      throw new Error('Building nxgen-camera.exe failed. It needs Python 3.10+ on PATH and IDS peak installed; see tools/camera-helper/README.md.');
    }
  }
  if (!existsSync(exe)) throw new Error(`Not found after the build: ${exe}`);
  cameraHelper = join(stage, 'camera-helper');
  mkdirSync(cameraHelper);
  cpSync(exe, join(cameraHelper, 'nxgen-camera.exe'));
  cpSync(join(helperSrc, 'sim'), join(cameraHelper, 'sim'), { recursive: true });

  // IDS peak (camera driver and runtime) inside the installer, when tools/camera-helper/ids-peak/install.json
  // names the IDS setup: installer.nsh runs it silently. Without it, build/ids-peak.nsh stays empty.
  const idsDir = join(helperSrc, 'ids-peak');
  const idsConfig = join(idsDir, 'install.json');
  const idsNsh = join(desktop, 'build', 'ids-peak.nsh');
  const nsisString = (v) => String(v).replace(/\$/g, '$$$$').replace(/"/g, '$\\"');
  if (existsSync(idsConfig)) {
    const ids = JSON.parse(readFileSync(idsConfig, 'utf8'));
    if (!ids.setup || !existsSync(join(idsDir, ids.setup))) throw new Error(`IDS peak setup not found: ${join(idsDir, String(ids.setup))}`);
    if (!ids.installedCheck) throw new Error('install.json needs "installedCheck" (a path that exists once IDS peak is installed)');
    idsPeak = join(stage, 'ids-peak');
    mkdirSync(idsPeak);
    cpSync(join(idsDir, ids.setup), join(idsPeak, ids.setup));
    cpSync(idsConfig, join(idsPeak, 'install.json')); // read by the Smart Installer
    writeFileSync(
      idsNsh,
      [
        '; Generated by package.mjs from tools/camera-helper/ids-peak/install.json',
        `!define NXGEN_IDS_SETUP "${nsisString(ids.setup)}"`,
        `!define NXGEN_IDS_ARGS "${nsisString(ids.arguments ?? '')}"`,
        `!define NXGEN_IDS_CHECK "${nsisString(ids.installedCheck)}"`,
        '',
      ].join('\r\n'),
    );
    console.log(`IDS peak setup included: ${ids.setup} (${ids.arguments ?? 'no arguments'})`);
  } else {
    writeFileSync(idsNsh, '; IDS peak is not included (no tools/camera-helper/ids-peak/install.json)\r\n');
  }
}

// The built-in database (PostgreSQL 16): always in the Windows app; a Mac build carries it only when asked
// (NXGEN_BUNDLE_POSTGRES=1), since Mac test builds normally use the server named in their settings.
let postgres = null;
if (target === 'win' || process.env.NXGEN_BUNDLE_POSTGRES === '1') {
  step('Built-in database');
  const pkg = { win: 'windows-x64', mac: 'darwin-arm64' }[target];
  const native = join(repo, 'node_modules', '@embedded-postgres', pkg, 'native');
  if (!existsSync(join(native, 'bin'))) throw new Error(`PostgreSQL binaries not found: ${native} (run npm install)`);
  postgres = join(stage, 'postgres');
  for (const dir of ['bin', 'lib', 'share']) cpSync(join(native, dir), join(postgres, dir), { recursive: true, verbatimSymlinks: true });
}

step('Smart Installer screens');
run(process.execPath, [join(desktop, 'scripts', 'build-installer-ui.mjs')], desktop);
const installerUi = join(desktop, 'dist', 'installer-ui');
if (!existsSync(join(installerUi, 'index.html'))) throw new Error('The Smart Installer screens did not build');

step('App window');
const buildNumber = process.env.NXGEN_BUILD_NUMBER ?? new Date().toISOString().slice(0, 10).replace(/-/g, '') + '.1';

const appDir = join(stage, 'app');
await esbuild({
  entryPoints: [join(desktop, 'src', 'main.ts'), join(desktop, 'src', 'preload.ts'), join(desktop, 'src', 'installer-preload.ts')],
  outdir: appDir,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  external: ['electron'],
  define: {
    'process.env.NXGEN_LOCAL_BUILD': '"1"',
    // The License Portal this build activates against (key-only activation); empty → licence files only.
    'process.env.NXGEN_BUILD_PORTAL_URL': JSON.stringify(process.env.NXGEN_LICENSE_PORTAL_URL ?? ''),
    // Shown by the Smart Installer and written into the release manifest.
    'process.env.NXGEN_BUILD_NUMBER': JSON.stringify(buildNumber),
  },
  logLevel: 'warning',
});
// The release manifest (master specification §17): every file of the unpacked app with its SHA-256. The Smart
// Installer checks the package against it before installing and the installed program after. A build made here
// carries no vendor signature (the publisher's signing key is not on a build PC); the installer says so.
let manifestWritten = false;
const writeManifest = (appOutDir) => {
  const files = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      const st = statSync(full);
      if (st.isDirectory()) walk(full);
      else if (st.isFile()) {
        const rel = full.slice(appOutDir.length + 1).split(/[\\/]/).join('/');
        if (rel !== 'manifest.json') files.push({ path: rel, size: st.size, sha256: createHash('sha256').update(readFileSync(full)).digest('hex') });
      }
    }
  };
  walk(appOutDir);
  let commit = null;
  try {
    commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  } catch {
    commit = null;
  }
  const migrations = readdirSync(join(server, 'dist', 'database', 'migrations')).filter((f) => f.endsWith('.sql')).sort();
  const manifest = { format: 'NXMANIFEST-1', product: 'NxGen Compliance Platform', publisher: 'CRESCENT SCIENTIFIC PVT. LTD.', version: '2.0.0', buildNumber, commit, builtAt: new Date().toISOString(), platform: target === 'win' ? 'win32' : 'darwin', files, migrations };
  writeFileSync(join(appOutDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`Release manifest: ${files.length} files`);
};

// What the NxGen Windows service runs: the same build settings as the app window, as a plain script beside
// the app (resources\service-host\service-host.js), started by NxGen.exe as Node.
const serviceHost = join(stage, 'service-host');
await esbuild({
  entryPoints: [join(desktop, 'src', 'service-host.ts')],
  outdir: serviceHost,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  define: {
    'process.env.NXGEN_LOCAL_BUILD': '"1"',
    'process.env.NXGEN_BUILD_PORTAL_URL': JSON.stringify(process.env.NXGEN_LICENSE_PORTAL_URL ?? ''),
  },
  logLevel: 'warning',
});

// The Windows service itself (resources\service\NxGenService.exe): a small program Windows can start and
// stop, compiled here with the C# compiler that is part of Windows (.NET Framework 4).
let serviceWrapper = null;
if (target === 'win') {
  step('Windows service');
  const csc = join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  if (!existsSync(csc)) throw new Error(`The C# compiler of Windows was not found: ${csc} (.NET Framework 4 is part of Windows 10 and 11)`);
  serviceWrapper = join(stage, 'service');
  mkdirSync(serviceWrapper);
  const exe = join(serviceWrapper, 'NxGenService.exe');
  try {
    run(csc, ['/nologo', '/optimize+', '/target:exe', '/platform:anycpu', `/out:${exe}`, '/reference:System.ServiceProcess.dll', join(desktop, 'service-wrapper', 'NxGenService.cs')], desktop);
  } catch {
    throw new Error('Compiling service-wrapper/NxGenService.cs failed; the compiler messages are above.');
  }
  if (!existsSync(exe)) throw new Error(`Not found after compiling: ${exe}`);
}

const electronVersion = JSON.parse(readFileSync(join(repo, 'node_modules', 'electron', 'package.json'), 'utf8')).version;
writeFileSync(join(appDir, 'package.json'), JSON.stringify({ name: 'nxgen', productName: 'NxGen', version: '2.0.0', description: 'NxGen Compliance Platform', author: 'CRESCENT SCIENTIFIC PVT. LTD.', main: 'main.js' }, null, 2));

step(target === 'mac' ? 'Mac app' : 'Windows installer');
const output = join(desktop, 'release');
try {
  rmSync(output, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
} catch (err) {
  throw new Error(`Cannot replace ${output}: a file in it is in use. Close the NxGen setup / Smart Installer and NxGen if they are open (and an Explorer window showing that folder), then run the build again. (${err.code ?? err.message})`);
}
// Plain copies: packaging tools skip nested node_modules when given as resources.
const copyResources = (resources) => {
  cpSync(server, join(resources, 'server'), { recursive: true, verbatimSymlinks: true });
  cpSync(join(stage, 'web'), join(resources, 'web'), { recursive: true });
  cpSync(join(server, 'config'), join(resources, 'config'), { recursive: true });
  cpSync(installerUi, join(resources, 'installer-ui'), { recursive: true });
  cpSync(serviceHost, join(resources, 'service-host'), { recursive: true });
  if (serviceWrapper) cpSync(serviceWrapper, join(resources, 'service'), { recursive: true });
  if (cameraHelper) cpSync(cameraHelper, join(resources, 'camera-helper'), { recursive: true });
  if (idsPeak) cpSync(idsPeak, join(resources, 'ids-peak'), { recursive: true });
  if (postgres) cpSync(postgres, join(resources, 'postgres'), { recursive: true, verbatimSymlinks: true });
};
const platformConfig =
  target === 'mac'
    ? {
        mac: { target: [{ target: 'dmg', arch: ['arm64'] }], icon: join(desktop, 'build', 'icon.png'), category: 'public.app-category.productivity', identity: null },
        dmg: { title: 'NxGen' },
        afterPack: async ({ appOutDir }) => {
          copyResources(join(appOutDir, 'NxGen.app', 'Contents', 'Resources'));
          // Apple Silicon needs every app to carry a signature; this one is local to this Mac.
          execFileSync('codesign', ['--force', '--deep', '--sign', '-', join(appOutDir, 'NxGen.app')], { stdio: 'inherit' });
        },
      }
    : {
        win: { target: [{ target: 'portable', arch: ['x64'] }, ...(process.env.NXGEN_STANDARD_SETUP === '1' ? [{ target: 'nsis', arch: ['x64'] }] : [])], icon: join(desktop, 'build', 'icon.png') },
        // NxGen-Setup: unpacks to a temporary folder (showing the splash), starts NxGen there with administrator
        // rights, and NxGen opens as the Smart Installer (main.ts: PORTABLE_EXECUTABLE_FILE). No Windows setup pages.
        portable: {
          artifactName: 'NxGen-Setup-${version}.${ext}',
          requestExecutionLevel: 'admin',
          splashImage: join(desktop, 'build', 'installer-splash.bmp'),
        },
        nsis: {
          artifactName: 'NxGen-Standard-Setup-${version}.${ext}',
          oneClick: false,
          // For all users of the lab PC (asks for administrator rights once): one database and data folder in
          // C:\ProgramData\NxGen, which installer.nsh opens to every user of the computer.
          perMachine: true,
          allowToChangeInstallationDirectory: true,
          include: join(desktop, 'build', 'installer.nsh'),
          createDesktopShortcut: true,
          createStartMenuShortcut: true,
          shortcutName: 'NxGen',
        },
        afterPack: async ({ appOutDir }) => copyResources(join(appOutDir, 'resources')),
        // The manifest is written when the first setup file is about to be made: only then is the unpacked app
        // final (after afterPack, electron-builder still edits NxGen.exe: icon, version, fuses).
        artifactBuildStarted: async () => {
          if (manifestWritten) return;
          const unpacked = join(output, 'win-unpacked');
          if (!existsSync(join(unpacked, 'NxGen.exe'))) throw new Error(`The unpacked app is not where the manifest expects it: ${unpacked}`);
          writeManifest(unpacked);
          manifestWritten = true;
        },
      };
await electronBuilder({
  projectDir: appDir,
  publish: 'never',
  config: {
    appId: 'com.aican.nxgen',
    productName: 'NxGen',
    electronVersion,
    electronDist: join(repo, 'node_modules', 'electron', 'dist'),
    npmRebuild: false,
    // Not compressed: the setup then unpacks without the slow decompression step (several times faster to start
    // on a lab PC), at the price of a larger setup file. It travels by USB stick, not by download.
    compression: 'store',
    directories: { output, buildResources: join(desktop, 'build') },
    files: ['**/*'],
    ...platformConfig,
  },
});
// A setup without the manifest cannot be installed from: the build says so here, not the wizard on a lab PC.
if (target === 'win' && !(manifestWritten && existsSync(join(output, 'win-unpacked', 'manifest.json')))) throw new Error(`The release manifest was not written to ${join(output, 'win-unpacked')}: the setup file in ${output} is incomplete; do not use it.`);
rmSync(stage, { recursive: true, force: true });
const ext = target === 'mac' ? '.dmg' : '.exe';
console.log(`\nBuilt: ${readdirSync(output).filter((f) => f.endsWith(ext)).map((f) => join(output, f)).join(', ')}`);
