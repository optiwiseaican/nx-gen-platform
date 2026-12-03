/**
 * The release manifest (master specification §17): every file of an NxGen release with its SHA-256,
 * signed with the vendor key that also signs licences and module packages. The Smart Installer's
 * "Installer Verification" screen checks the signature and then every file against it.
 */
import { createHash } from 'crypto';
import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative, sep } from 'path';
import { canonicalize, computeKeyId, signingMessage, signMessage, TrustedKey, verifyMessage } from '@crescent/licensing';

export const MANIFEST_FORMAT = 'NXMANIFEST-1';
export const MANIFEST_SIGNATURE_DOMAIN = 'NXGEN-RELEASE-MANIFEST-1';
export const MANIFEST_FILE = 'manifest.json';

export interface ManifestFile {
  /** Relative to the package root, always with forward slashes. */
  path: string;
  size: number;
  sha256: string;
}

export interface ManifestPayload {
  format: typeof MANIFEST_FORMAT;
  product: string;
  publisher: string;
  version: string;
  buildNumber: string;
  commit: string | null;
  builtAt: string;
  platform: string;
  files: ManifestFile[];
  migrations: string[];
}

export interface SignedManifest extends ManifestPayload {
  signature: { keyId: string; value: string };
}

export const sha256File = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');

/** Every file under root (sorted), excluding the manifest itself and anything the filter rejects. */
export function listFiles(root: string, keep: (relativePath: string) => boolean = () => true): ManifestFile[] {
  const out: ManifestFile[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      const st = statSync(full);
      if (st.isDirectory()) walk(full);
      else if (st.isFile()) {
        const rel = relative(root, full).split(sep).join('/');
        if (rel !== MANIFEST_FILE && keep(rel)) out.push({ path: rel, size: st.size, sha256: sha256File(full) });
      }
    }
  };
  walk(root);
  return out;
}

export function buildManifest(root: string, meta: Omit<ManifestPayload, 'format' | 'files'>, keep?: (p: string) => boolean): ManifestPayload {
  return { format: MANIFEST_FORMAT, ...meta, files: listFiles(root, keep) };
}

export function signManifest(payload: ManifestPayload, privateKeyPem: string, publicKeyPem: string): SignedManifest {
  const message = signingMessage(MANIFEST_SIGNATURE_DOMAIN, canonicalize(payload));
  return { ...payload, signature: { keyId: computeKeyId(publicKeyPem), value: signMessage(message, privateKeyPem) } };
}

export type ManifestVerdict =
  | { ok: true; manifest: SignedManifest; signedBy: TrustedKey; checked: number }
  | { ok: false; stage: 'PARSE' | 'KEY' | 'SIGNATURE' | 'FILES'; reason: string; manifest: SignedManifest | null; mismatches?: string[] };

/** Signature first, then the files: nothing in an unsigned manifest is believed. */
export function verifyManifest(text: string, trustedKeys: TrustedKey[], root: string | null): ManifestVerdict {
  let manifest: SignedManifest;
  try {
    manifest = JSON.parse(text) as SignedManifest;
    if (manifest?.format !== MANIFEST_FORMAT || !Array.isArray(manifest.files) || !manifest.signature?.keyId || !manifest.signature?.value)
      return { ok: false, stage: 'PARSE', reason: 'Not an NxGen release manifest.', manifest: null };
  } catch {
    return { ok: false, stage: 'PARSE', reason: 'The manifest is not valid JSON.', manifest: null };
  }
  const key = trustedKeys.find((k) => k.keyId === manifest.signature.keyId);
  if (!key) return { ok: false, stage: 'KEY', reason: `Signed with an unknown key (${manifest.signature.keyId}).`, manifest };
  const { signature, ...payload } = manifest;
  const message = signingMessage(MANIFEST_SIGNATURE_DOMAIN, canonicalize(payload));
  if (!verifyMessage(message, signature.value, key.publicKeyPem))
    return { ok: false, stage: 'SIGNATURE', reason: 'The signature does not match the manifest: it was changed after signing.', manifest };
  if (root === null) return { ok: true, manifest, signedBy: key, checked: 0 };
  const mismatches = fileMismatches(manifest.files, root);
  if (mismatches.length)
    return { ok: false, stage: 'FILES', reason: `${mismatches.length} of ${manifest.files.length} files differ from the signed manifest.`, manifest, mismatches };
  return { ok: true, manifest, signedBy: key, checked: manifest.files.length };
}

/** The files that are missing or differ from their manifest entry (size, then SHA-256). */
export function fileMismatches(files: ManifestFile[], root: string, skip: (relativePath: string) => boolean = () => false): string[] {
  const mismatches: string[] = [];
  for (const f of files) {
    if (skip(f.path)) continue;
    const full = join(root, ...f.path.split('/'));
    try {
      const st = statSync(full);
      if (st.size !== f.size || sha256File(full) !== f.sha256) mismatches.push(f.path);
    } catch {
      mismatches.push(`${f.path} (missing)`);
    }
  }
  return mismatches;
}

/** A manifest's content without judging its signature (an unsigned one comes from a local build). */
export function parseManifest(text: string): (ManifestPayload & { signature?: SignedManifest['signature'] }) | null {
  try {
    const m = JSON.parse(text) as ManifestPayload & { signature?: SignedManifest['signature'] };
    return m?.format === MANIFEST_FORMAT && Array.isArray(m.files) ? m : null;
  } catch {
    return null;
  }
}

/**
 * Electron reads .asar archives as folders; sizes and hashes must see the archive file itself.
 * Runs fn with that turned off (no effect in plain Node).
 */
export async function withoutAsar<T>(fn: () => Promise<T> | T): Promise<T> {
  const p = process as NodeJS.Process & { noAsar?: boolean };
  const before = p.noAsar;
  p.noAsar = true;
  try {
    return await fn();
  } finally {
    p.noAsar = before;
  }
}
