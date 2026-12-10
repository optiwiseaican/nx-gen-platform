/**
 * Screen 2, "Installer Verification": the release manifest's signature and every file's hash
 * (manifest.ts), plus the Authenticode signature of the setup program on Windows. The publisher
 * and version rows come from the manifest only once its signature is good.
 */
import { execFile } from 'child_process';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { promisify } from 'util';
import type { TrustedKey } from '@crescent/licensing';
import { fileMismatches, MANIFEST_FILE, parseManifest, verifyManifest } from './manifest';
import { PRODUCT_VERSION, PUBLISHER } from './product';
import type { PackageVerification, VerificationRow } from './types';

const run = promisify(execFile);

export interface AuthenticodeResult {
  status: 'VALID' | 'NOT_SIGNED' | 'INVALID' | 'UNAVAILABLE';
  signer: string | null;
  detail: string;
}

/** `Get-AuthenticodeSignature` on the setup program (Windows only). */
export async function authenticode(file: string | null, platform: NodeJS.Platform = process.platform): Promise<AuthenticodeResult> {
  if (platform !== 'win32' || !file) return { status: 'UNAVAILABLE', signer: null, detail: 'Code signatures are checked on Windows installations.' };
  try {
    const { stdout } = await run(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `$s = Get-AuthenticodeSignature -LiteralPath '${file.replace(/'/g, "''")}'; @{ status = [string]$s.Status; subject = $s.SignerCertificate.Subject; message = $s.StatusMessage } | ConvertTo-Json -Compress`],
      { windowsHide: true, timeout: 30_000 },
    );
    const r = JSON.parse(stdout) as { status: string; subject: string | null; message: string | null };
    const signer = r.subject ? (/CN=([^,]+)/.exec(r.subject)?.[1] ?? r.subject) : null;
    if (r.status === 'Valid') return { status: 'VALID', signer, detail: `Signed by ${signer}.` };
    if (r.status === 'NotSigned') return { status: 'NOT_SIGNED', signer: null, detail: 'The setup program carries no code signature (no code-signing certificate yet). The package contents are still checked against the signed manifest below.' };
    return { status: 'INVALID', signer, detail: r.message || `Signature status: ${r.status}.` };
  } catch (err) {
    return { status: 'UNAVAILABLE', signer: null, detail: `The signature could not be checked: ${(err as Error).message}` };
  }
}

export interface VerifyPackageOptions {
  packageDir: string | null;
  /** The setup program whose Authenticode signature is checked (null when run from an unpacked app). */
  setupFile: string | null;
  trustedKeys: TrustedKey[];
  /** A build made on site (npm run package:win) has no vendor signature on its manifest: shown as a warning. */
  localBuild?: boolean;
  platform?: NodeJS.Platform;
}

export async function verifyPackage(o: VerifyPackageOptions): Promise<PackageVerification> {
  const platform = o.platform ?? process.platform;
  if (!o.packageDir) {
    const dev = (label: string, value: string): VerificationRow => ({ label, value, status: 'WARNING', detail: 'Development preview: run from the repository, not from an installation package.' });
    return {
      publisher: dev('Publisher', PUBLISHER),
      version: dev('Installer version', PRODUCT_VERSION),
      signature: dev('Digital signature', 'Not available'),
      integrity: dev('Package integrity', 'Not available'),
      manifest: dev('Manifest', 'Not available'),
      ok: false,
      development: true,
    };
  }
  const manifestPath = join(o.packageDir, MANIFEST_FILE);
  const sig = await authenticode(o.setupFile, platform);
  const signature: VerificationRow =
    sig.status === 'VALID'
      ? { label: 'Digital signature', value: 'Valid', status: 'PASS', detail: sig.detail }
      : sig.status === 'NOT_SIGNED'
        ? { label: 'Digital signature', value: 'Not signed', status: 'WARNING', detail: sig.detail }
        : sig.status === 'INVALID'
          ? { label: 'Digital signature', value: 'Invalid', status: 'FAIL', detail: sig.detail }
          : { label: 'Digital signature', value: 'Not checked', status: 'INFO', detail: sig.detail };

  if (!existsSync(manifestPath)) {
    const missing: VerificationRow = { label: 'Manifest', value: 'Missing', status: 'FAIL', detail: `${MANIFEST_FILE} is not in ${o.packageDir}. The setup unpacks its files there and removes them when it closes: if NxGen-Setup was started a second time, or the first window was still open, the files of this window were removed. Close every NxGen Smart Installer window, then start NxGen-Setup once. If it happens again, the package is incomplete: get it again from Crescent Scientific.` };
    return {
      publisher: { label: 'Publisher', value: 'Unverified', status: 'FAIL', detail: 'Only a signed manifest names the publisher.' },
      version: { label: 'Installer version', value: PRODUCT_VERSION, status: 'INFO' },
      signature,
      integrity: { label: 'Package integrity', value: 'Not checked', status: 'FAIL', detail: 'No manifest to check the files against.' },
      manifest: missing,
      ok: false,
      development: false,
    };
  }
  const text = readFileSync(manifestPath, 'utf8');
  const unsignedLocal = o.localBuild ? parseManifest(text) : null;
  if (unsignedLocal && !unsignedLocal.signature) {
    const mismatches = await fileMismatches(unsignedLocal.files, o.packageDir);
    const versionOk = unsignedLocal.version === PRODUCT_VERSION;
    const why = 'This package was built on site (local build), so its manifest carries no publisher signature. A release from Crescent Scientific is signed.';
    return {
      publisher: { label: 'Publisher', value: `${unsignedLocal.publisher} (not verified)`, status: 'WARNING', detail: why },
      version: { label: 'Installer version', value: `${unsignedLocal.version} (build ${unsignedLocal.buildNumber})`, status: versionOk ? 'PASS' : 'FAIL', detail: versionOk ? undefined : `The manifest is for version ${unsignedLocal.version}, but this installer is ${PRODUCT_VERSION}.` },
      signature,
      integrity: mismatches.length
        ? { label: 'Package integrity', value: 'Files differ', status: 'FAIL', detail: `${mismatches.length} of ${unsignedLocal.files.length} files differ from the manifest: ${mismatches.slice(0, 5).join(', ')}${mismatches.length > 5 ? ', …' : ''}` }
        : { label: 'Package integrity', value: 'SHA-256 verified', status: 'PASS', detail: `${unsignedLocal.files.length} files match the manifest.` },
      manifest: { label: 'Manifest', value: 'Not signed (local build)', status: 'WARNING', detail: `${unsignedLocal.files.length} files, ${unsignedLocal.migrations.length} database migrations, built ${unsignedLocal.builtAt}.` },
      ok: versionOk && !mismatches.length && signature.status !== 'FAIL',
      development: false,
    };
  }
  const verdict = await verifyManifest(text, o.trustedKeys, o.packageDir);
  if (!verdict.ok) {
    const reason = verdict.reason;
    const unsigned = verdict.stage === 'PARSE' || verdict.stage === 'KEY' || verdict.stage === 'SIGNATURE';
    return {
      publisher: { label: 'Publisher', value: unsigned ? 'Unverified' : verdict.manifest!.publisher, status: unsigned ? 'FAIL' : 'PASS', detail: unsigned ? 'Only a signed manifest names the publisher.' : undefined },
      version: { label: 'Installer version', value: unsigned ? PRODUCT_VERSION : verdict.manifest!.version, status: unsigned ? 'INFO' : 'PASS' },
      signature,
      integrity: { label: 'Package integrity', value: verdict.stage === 'FILES' ? 'Files differ' : 'Not checked', status: 'FAIL', detail: verdict.stage === 'FILES' ? `${reason} ${verdict.mismatches!.slice(0, 5).join(', ')}${verdict.mismatches!.length > 5 ? ', …' : ''}` : 'The files are only checked against a manifest whose signature is good.' },
      manifest: { label: 'Manifest', value: unsigned ? 'Not trusted' : 'Signed', status: unsigned ? 'FAIL' : 'PASS', detail: unsigned ? reason : undefined },
      ok: false,
      development: false,
    };
  }
  const m = verdict.manifest;
  const versionOk = m.version === PRODUCT_VERSION;
  return {
    publisher: { label: 'Publisher', value: m.publisher, status: 'PASS', detail: `Signed with ${verdict.signedBy.label} (${verdict.signedBy.keyId}).` },
    version: { label: 'Installer version', value: `${m.version} (build ${m.buildNumber})`, status: versionOk ? 'PASS' : 'FAIL', detail: versionOk ? undefined : `The manifest is for version ${m.version}, but this installer is ${PRODUCT_VERSION}.` },
    signature,
    integrity: { label: 'Package integrity', value: `SHA-256 verified`, status: 'PASS', detail: `${verdict.checked} files match the signed manifest.` },
    manifest: { label: 'Manifest', value: 'All required components present', status: 'PASS', detail: `${m.files.length} files, ${m.migrations.length} database migrations, built ${m.builtAt}.` },
    ok: versionOk && signature.status !== 'FAIL',
    development: false,
  };
}
