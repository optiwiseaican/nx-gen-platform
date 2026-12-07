/**
 * Uninstalling a Smart Installer installation (Windows Settings → Apps → NxGen runs "NxGen.exe --uninstall").
 * Stops and removes the NxGen Windows service, then removes the program folder, the shortcuts and the Windows
 * entry. The controlled-data folder — database,
 * audit trail, licences, installation evidence — is never touched, and the dialog says so.
 *
 * A program cannot delete its own folder while it runs, so NxGen writes a small script, starts it with
 * administrator rights, and exits; the script waits for NxGen to close and then removes the program.
 */
import { app, dialog } from 'electron';
import { execFile } from 'child_process';
import { existsSync, writeFileSync } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { programDataDirectory, readInstallRecord } from '../service';
import { shortcutFiles, UNINSTALL_KEY } from './install-ops';
import { SERVICE_NAME } from './windows-service';

export interface UninstallPlan {
  appDir: string;
  dataDir: string;
  pid: number;
  shortcuts: string[];
}

/** The folder is only removed when it really is an NxGen program folder and holds no records. */
export function refusal(plan: UninstallPlan, exists: (p: string) => boolean = existsSync): string | null {
  const w = path.win32;
  const app = w.normalize(plan.appDir).replace(/\\+$/, '').toLowerCase();
  const data = w.normalize(plan.dataDir).replace(/\\+$/, '').toLowerCase();
  if (app.length <= 3 || w.dirname(app) === app) return 'The program folder is a drive root.';
  if (!exists(w.join(plan.appDir, 'NxGen.exe')) || !exists(w.join(plan.appDir, 'resources', 'server'))) return 'This folder does not look like an NxGen installation.';
  if (data === app || data.startsWith(`${app}\\`)) return `The data folder (${plan.dataDir}) is inside the program folder; it must be moved first so that no records are removed.`;
  return null;
}

export function uninstallScript(plan: UninstallPlan): string {
  const pgCtl = path.win32.join(plan.appDir, 'resources', 'postgres', 'bin', 'pg_ctl.exe');
  const pgData = path.win32.join(plan.dataDir, 'database', 'pgdata');
  return [
    '@echo off',
    'rem NxGen uninstall: removes the program, never the data folder.',
    ':wait',
    `tasklist /FI "PID eq ${plan.pid}" 2>nul | find " ${plan.pid} " >nul`,
    'if not errorlevel 1 goto sleep',
    'goto go',
    ':sleep',
    'ping -n 2 127.0.0.1 >nul',
    'goto wait',
    ':go',
    'rem The Windows service runs the database and the NxGen service: stop it (it closes both in order), wait, remove it.',
    `sc query ${SERVICE_NAME} >nul 2>&1`,
    'if errorlevel 1 goto nosvc',
    `sc stop ${SERVICE_NAME} >nul 2>&1`,
    'set NXWAIT=0',
    ':svcwait',
    `sc query ${SERVICE_NAME} | find "STOPPED" >nul`,
    'if not errorlevel 1 goto svcstopped',
    'set /a NXWAIT+=1',
    'if %NXWAIT% GEQ 120 goto svcstopped',
    'ping -n 2 127.0.0.1 >nul',
    'goto svcwait',
    ':svcstopped',
    `sc delete ${SERVICE_NAME} >nul 2>&1`,
    ':nosvc',
    `if exist "${pgCtl}" "${pgCtl}" stop -D "${pgData}" -m fast -w -t 60 >nul 2>&1`,
    ...plan.shortcuts.map((s) => `del /f /q "${s}" >nul 2>&1`),
    `reg delete "${UNINSTALL_KEY}" /f /reg:64 >nul 2>&1`,
    'ping -n 3 127.0.0.1 >nul',
    `if exist "${path.win32.join(plan.appDir, 'NxGen.exe')}" rmdir /s /q "${plan.appDir}"`,
    'del "%~f0" >nul 2>&1',
    '',
  ].join('\r\n');
}

export async function runUninstall(): Promise<void> {
  const appDir = path.dirname(process.execPath);
  const programData = programDataDirectory();
  const dataDir = readInstallRecord(programData)?.data ?? programData;
  const plan: UninstallPlan = { appDir, dataDir, pid: process.pid, shortcuts: shortcutFiles(process.env) };
  const why = process.platform !== 'win32' ? 'Uninstalling this way is for Windows installations.' : !app.isPackaged ? 'This is a development run, not an installation.' : refusal(plan);
  if (why) {
    dialog.showErrorBox('NxGen cannot be uninstalled from here', why);
    app.quit();
    return;
  }
  const choice = dialog.showMessageBoxSync({
    type: 'question',
    buttons: ['Uninstall', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    title: 'Uninstall NxGen',
    message: 'Remove NxGen from this computer?',
    detail: `The NxGen Windows service is stopped and removed, with the program in ${appDir}, its shortcuts and its entry in Windows.\n\nYour records are kept: ${dataDir} (database, audit trail, licences, installation evidence) is not touched. Installing NxGen again reuses it.`,
  });
  if (choice !== 0) {
    app.quit();
    return;
  }
  const script = path.join(os.tmpdir(), `nxgen-uninstall-${process.pid}.cmd`);
  writeFileSync(script, uninstallScript(plan));
  const quoted = `/c "${script}"`.replace(/'/g, "''");
  const started = await new Promise<Error | null>((resolve) =>
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `Start-Process -FilePath cmd.exe -ArgumentList '${quoted}' -Verb RunAs -WindowStyle Hidden`], { windowsHide: true }, (err) => resolve(err)),
  );
  if (started) dialog.showErrorBox('NxGen was not uninstalled', 'Administrator rights were not given, so nothing was removed.');
  app.quit();
}
