/**
 * The installation plan (screen 8): the real actions the installer will perform for the choices made,
 * and the things it will never do. Pure.
 */
import type { InstallationPlan, InstallerChoices, PlanStep, ScanResult } from './types';

export const WILL_NOT = [
  'Disable antivirus or endpoint protection',
  'Disable the Windows Firewall or add firewall rules',
  'Delete unrelated software',
  'Delete existing customer files, records or backups',
  'Give Windows users direct access to the database, keys, licences or backups',
  'Send anything to the internet',
];

export function buildPlan(choices: InstallerChoices, scan: ScanResult, migrations: number | null): InstallationPlan {
  const type = choices.installationType;
  const installs = (id: string) => scan.prerequisites.some((p) => p.id === id && p.action === 'INSTALL');
  const steps: string[] = [];
  const add = (label: string, detail?: string) => steps.push(detail ? `${label}\u0000${detail}` : label);

  if (type === 'UPGRADE') {
    add('Back up the database and data', `A copy in ${choices.locations.backup}, before anything changes`);
    add('Remove the earlier NxGen program', 'Program folder and Windows entry; records are not touched');
  }
  if (type === 'REPAIR') add('Check every program file against the signed manifest', 'Only damaged or missing files are replaced');
  if (installs('VC_RUNTIME')) add('Install the Microsoft Visual C++ runtime', 'Silent; needed by the built-in database');
  if (installs('CAMERA')) add('Install the IDS camera software (IDS peak)', 'Silent; for the TLC lamp box camera');
  add(type === 'REPAIR' ? 'Replace damaged NxGen program files' : type === 'UPGRADE' ? 'Replace the NxGen program files' : 'Copy the NxGen application', choices.locations.application);
  add('Register the NxGen Windows service', 'Runs the database and the NxGen service under its own account (NT SERVICE\\NxGen); starts with Windows');
  if (type === 'NEW') add('Create the controlled-data and backup folders', `${choices.locations.data}; ${choices.locations.backup}`);
  add('Close the record folders to Windows users', 'Only the NxGen service account, SYSTEM and Administrators; users work through NxGen');
  add('Record the installation locations', 'install.json, where NxGen looks for its folders');
  if (installs('DATABASE_ENGINE')) {
    add('Create the NxGen database engine', 'PostgreSQL 16 cluster, random password, 127.0.0.1:47811 only');
    add('Create the NxGen database and apply the schema', migrations ? `${migrations} migrations` : 'all migrations');
  } else if (type === 'UPGRADE') add('Update the database schema', migrations ? `${migrations} migrations in total; only new ones are applied` : 'new migrations only');
  if (type === 'NEW') add('Create the Platform Instance identity', 'Unique to this computer; used by licensing and the audit trail');
  add(type === 'NEW' ? 'Install the licensing trust keys' : 'Verify the licensing trust keys', 'Public keys of the NxGen License Authority');
  add(type === 'NEW' ? 'Install the instrument gateway and camera helper' : 'Verify the instrument gateway and camera helper');
  add(type === 'NEW' ? 'Create shortcuts and the uninstall entry' : 'Refresh shortcuts and the uninstall entry');
  add('Start NxGen and verify the installation', 'Files, database, security, services; the result is recorded');
  add('Generate the installation evidence', `Reports and manifests in ${choices.locations.data}`);

  const plan: PlanStep[] = steps.map((s, i) => {
    const [label, detail] = s.split('\u0000');
    return { number: i + 1, label, ...(detail ? { detail } : {}) };
  });
  return { steps: plan, willNot: WILL_NOT };
}
