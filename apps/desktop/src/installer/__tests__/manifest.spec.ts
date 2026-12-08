import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { generateSigningKeyPair } from '@crescent/licensing';
import { buildManifest, signManifest, verifyManifest } from '../manifest';

describe('release manifest', () => {
  const root = mkdtempSync(join(tmpdir(), 'nxgen-manifest-'));
  const vendor = generateSigningKeyPair();
  const other = generateSigningKeyPair();
  const trusted = [{ keyId: vendor.keyId, publicKeyPem: vendor.publicKeyPem, label: 'test' }];
  const meta = { product: 'NxGen', publisher: 'CRESCENT SCIENTIFIC PVT. LTD.', version: '2.0.0', buildNumber: '1', commit: null, builtAt: '2026-11-27T00:00:00Z', platform: 'win32', migrations: ['001'] };
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  beforeAll(() => {
    mkdirSync(join(root, 'resources', 'server'), { recursive: true });
    writeFileSync(join(root, 'NxGen.exe'), 'exe');
    writeFileSync(join(root, 'resources', 'server', 'main.js'), 'console.log(1)');
  });

  it('lists every file with its hash, signs, and verifies the files on disk', async () => {
    const signed = signManifest(buildManifest(root, meta), vendor.privateKeyPem, vendor.publicKeyPem);
    expect(signed.files.map((f) => f.path)).toEqual(['NxGen.exe', 'resources/server/main.js']);
    const v = await verifyManifest(JSON.stringify(signed), trusted, root);
    expect(v).toMatchObject({ ok: true, checked: 2 });
  });

  it('refuses an unknown key, a changed manifest and a changed file, in that order', async () => {
    const signed = signManifest(buildManifest(root, meta), vendor.privateKeyPem, vendor.publicKeyPem);
    const foreign = signManifest(buildManifest(root, meta), other.privateKeyPem, other.publicKeyPem);
    expect(await verifyManifest(JSON.stringify(foreign), trusted, root)).toMatchObject({ ok: false, stage: 'KEY' });
    const edited = { ...signed, version: '9.9.9' };
    expect(await verifyManifest(JSON.stringify(edited), trusted, root)).toMatchObject({ ok: false, stage: 'SIGNATURE' });
    writeFileSync(join(root, 'NxGen.exe'), 'tampered');
    expect(await verifyManifest(JSON.stringify(signed), trusted, root)).toMatchObject({ ok: false, stage: 'FILES', mismatches: ['NxGen.exe'] });
    rmSync(join(root, 'resources', 'server', 'main.js'));
    expect(await verifyManifest(JSON.stringify(signed), trusted, root)).toMatchObject({ ok: false, stage: 'FILES', mismatches: ['NxGen.exe', 'resources/server/main.js (missing)'] });
    expect(await verifyManifest('{"nope":1}', trusted, root)).toMatchObject({ ok: false, stage: 'PARSE' });
  });
});
