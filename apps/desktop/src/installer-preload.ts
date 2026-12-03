import { contextBridge, ipcRenderer } from 'electron';
import type { InstallerApi, ScanProgress } from './installer/types';

// The wizard screens see exactly this API as window.installer; every call is handled in wizard.ts.
const call = <T>(name: string, ...args: unknown[]) => ipcRenderer.invoke(`installer:${name}`, ...args) as Promise<T>;

const api: InstallerApi & { lockedLocations: (type: string) => Promise<unknown>; platform: NodeJS.Platform } = {
  platform: process.platform,
  getContext: () => call('getContext'),
  verifyPackage: () => call('verifyPackage'),
  checkLocations: (locations) => call('checkLocations', locations),
  lockedLocations: (type) => call('lockedLocations', type),
  browseFolder: (current, title) => call('browseFolder', current, title),
  scan: (choices) => call('scan', choices),
  onScanProgress: (listener) => {
    const handler = (_e: unknown, p: ScanProgress) => listener(p);
    ipcRenderer.on('installer:scanProgress', handler);
    return () => ipcRenderer.removeListener('installer:scanProgress', handler);
  },
  exportReadiness: (scan, choices) => call('exportReadiness', scan, choices),
  plan: (choices, scan) => call('plan', choices, scan),
  quit: () => call('quit'),
};

contextBridge.exposeInMainWorld('installer', api);
