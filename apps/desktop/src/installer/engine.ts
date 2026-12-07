/**
 * The install engine (screen 9): runs the installation steps in order, reports each one's state, and on a
 * failure undoes what this run did, newest first. What a step really does on the computer is behind
 * InstallOps (install-ops.ts), so the order, the warnings and the rollback are unit-tested without Windows.
 *
 * Rollback never removes the controlled-data folder or anything in it: a failed run leaves it for the next
 * run to reuse (docs/smart-installer-plan.md §6.2, §10).
 */
import type { InstallerChoices, InstallProgress, InstallStep, ScanResult } from './types';

export interface InstallOps {
  /** Upgrade: copies the database and data folders into the backup folder before anything changes. */
  backupData(): Promise<string>;
  /** Upgrade: removes the earlier program (its own uninstaller, or the folder); never the data folder. */
  removeOldProgram(): Promise<string>;
  /** Silent IDS peak setup from the package; resolves with what happened. */
  installCamera(): Promise<string>;
  copyProgram(): Promise<string>;
  removeProgram(): Promise<void>;
  /** Registers the Windows service that runs the database and the NxGen service (not started yet). */
  registerService(): Promise<string>;
  unregisterService(): Promise<void>;
  /** Creates the folders and closes them to everyone but the service account, SYSTEM and Administrators. */
  createFolders(): Promise<string>;
  writeInstallRecord(): Promise<string>;
  removeInstallRecord(): Promise<void>;
  /** Starts the Windows service, which creates the database cluster when there is none. */
  createDatabase(): Promise<string>;
  /** Waits until the service has the database running. */
  startDatabase(): Promise<string>;
  /** Platform Instance identity, trust keys and the installation record (the service's own installer step). */
  initializePlatform(): Promise<string>;
  /** Waits until the NxGen service, which applies the database schema, answers. */
  startService(): Promise<string>;
  createShortcuts(): Promise<string>;
  removeShortcuts(): Promise<void>;
  registerUninstall(): Promise<string>;
  unregisterUninstall(): Promise<void>;
  /** Rollback: stops the service and the database this run started. */
  stopAll(): Promise<void>;
  log(line: string): void;
  logFile: string | null;
}

interface StepDef {
  id: string;
  label: string;
  run: () => Promise<string>;
  undo?: () => Promise<void>;
  /** A failure is a warning: the installation goes on (the camera software can be installed later). */
  optional?: boolean;
}

export function installSteps(ops: InstallOps, choices: InstallerChoices, scan: ScanResult): StepDef[] {
  const installs = (id: string) => scan.prerequisites.some((p) => p.id === id && p.action === 'INSTALL');
  const steps: StepDef[] = [];
  // An upgrade first secures the records, then takes the earlier program away. Neither can be undone by a
  // rollback: a failure after this point leaves the records and their backup, and the setup is run again.
  if (choices.installationType === 'UPGRADE')
    steps.push({ id: 'BACKUP', label: 'Back up the database and data', run: () => ops.backupData() }, { id: 'OLD_PROGRAM', label: 'Remove the earlier NxGen program', run: () => ops.removeOldProgram() });
  if (installs('CAMERA') && choices.installCamera) steps.push({ id: 'CAMERA', label: 'IDS camera software', run: () => ops.installCamera(), optional: true });
  steps.push(
    { id: 'PROGRAM', label: 'NxGen application', run: () => ops.copyProgram(), undo: () => ops.removeProgram() },
    { id: 'WINDOWS_SERVICE', label: 'NxGen Windows service', run: () => ops.registerService(), undo: () => ops.unregisterService() },
    { id: 'FOLDERS', label: 'Controlled-data and backup folders, closed to Windows users', run: () => ops.createFolders() },
    { id: 'RECORD', label: 'Installation locations', run: () => ops.writeInstallRecord(), undo: () => ops.removeInstallRecord() },
    { id: 'DATABASE_ENGINE', label: 'NxGen database engine', run: () => ops.createDatabase() },
    { id: 'DATABASE_START', label: 'Start the database', run: () => ops.startDatabase() },
    { id: 'PLATFORM', label: 'Platform Instance identity and trust keys', run: () => ops.initializePlatform() },
    { id: 'SERVICE', label: 'NxGen service and database schema', run: () => ops.startService() },
    { id: 'SHORTCUTS', label: 'Shortcuts', run: () => ops.createShortcuts(), undo: () => ops.removeShortcuts() },
    { id: 'UNINSTALL', label: 'Uninstall entry', run: () => ops.registerUninstall(), undo: () => ops.unregisterUninstall() },
  );
  return steps;
}

export async function runInstall(ops: InstallOps, choices: InstallerChoices, scan: ScanResult, onProgress: (p: InstallProgress) => void, now: () => Date = () => new Date()): Promise<InstallProgress> {
  const defs = installSteps(ops, choices, scan);
  const steps: InstallStep[] = defs.map((d) => ({ id: d.id, label: d.label, state: 'PENDING' }));
  const progress: InstallProgress = { state: 'RUNNING', steps, startedAt: now().toISOString(), finishedAt: null, warnings: 0, errors: 0, logFile: ops.logFile };
  const emit = () => onProgress({ ...progress, steps: steps.map((s) => ({ ...s })) });
  const done: StepDef[] = [];
  ops.log(`Installation started (${choices.installationType}) → ${choices.locations.application}; data ${choices.locations.data}; backup ${choices.locations.backup}`);

  for (const [i, def] of defs.entries()) {
    steps[i].state = 'RUNNING';
    emit();
    try {
      steps[i].detail = await def.run();
      steps[i].state = 'DONE';
      done.push(def);
      ops.log(`DONE    ${def.label}: ${steps[i].detail}`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      steps[i].detail = message;
      if (def.optional) {
        steps[i].state = 'WARNING';
        progress.warnings++;
        ops.log(`WARNING ${def.label}: ${message}`);
        continue;
      }
      steps[i].state = 'FAILED';
      progress.errors++;
      progress.error = `${def.label}: ${message}`;
      ops.log(`FAILED  ${def.label}: ${message}`);
      for (const s of steps.slice(i + 1)) s.state = 'SKIPPED';
      emit();
      // Undo, newest first. A failing undo is logged and the rest still run.
      await ops.stopAll().catch((e) => ops.log(`rollback: stopping NxGen failed: ${(e as Error).message}`));
      for (const d of done.reverse()) {
        if (!d.undo) continue;
        try {
          await d.undo();
          ops.log(`rollback: undone ${d.label}`);
        } catch (e) {
          ops.log(`rollback: ${d.label} could not be undone: ${(e as Error).message}`);
        }
      }
      progress.rolledBack = true;
      progress.state = 'FAILED';
      progress.finishedAt = now().toISOString();
      emit();
      return { ...progress, steps: steps.map((s) => ({ ...s })) };
    }
  }
  progress.state = 'DONE';
  progress.finishedAt = now().toISOString();
  ops.log(`Installation finished with ${progress.warnings} warning(s)`);
  emit();
  return { ...progress, steps: steps.map((s) => ({ ...s })) };
}
