import { randomBytes } from 'crypto';

/** What the installer says about itself. Publisher: decision 2 of docs/smart-installer-plan.md (decided 3 Dec 2026). */
export const PRODUCT_NAME = 'NxGen Compliance Platform';
export const PRODUCT_VERSION = '2.0.0';
export const PUBLISHER = 'CRESCENT SCIENTIFIC PVT. LTD.';
/** Set by the release build (esbuild define); "dev" when run from the repository. */
export const BUILD_NUMBER = process.env.NXGEN_BUILD_NUMBER || 'dev';

/** Installation ID of this run: NXI-<year>-<6 hex>, shown in every footer and used for the evidence folder. */
export const newInstallationId = (now = new Date()) => `NXI-${now.getFullYear()}-${randomBytes(3).toString('hex').toUpperCase()}`;
