import { idsPeakName, windowsName } from '../real-host';
import { aclCommands, broadAccess, parseService, protectedFolders, readableLogFolders, registerCommands, SERVICE_SDDL, serviceSid } from '../windows-service';

describe('NxGen Windows service', () => {
  it('computes a service account SID the way Windows does', () => {
    // Published by Microsoft: the SID of NT SERVICE\TrustedInstaller.
    expect(serviceSid('TrustedInstaller')).toBe('S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464');
    expect(serviceSid('nxgen')).toBe(serviceSid('NxGen'));
  });

  it('registers the service under its own account with a quoted path, starting with Windows', () => {
    const exe = 'C:\\Program Files\\NxGen\\resources\\service\\NxGenService.exe';
    const [create, description, failure] = registerCommands(exe, false);
    expect(create.slice(0, 2)).toEqual(['create', 'NxGen']);
    expect(create[create.indexOf('binPath=') + 1]).toBe(`"${exe}"`);
    expect(create[create.indexOf('obj=') + 1]).toBe('NT SERVICE\\NxGen');
    expect(create[create.indexOf('start=') + 1]).toBe('auto');
    expect(description[0]).toBe('description');
    expect(failure.join(' ')).toContain('restart/5000');
    // An existing registration is pointed at the new program, not created twice.
    expect(registerCommands(exe, true)[0].slice(0, 2)).toEqual(['config', 'NxGen']);
  });

  it('lets a signed-in user start the service but not stop or change it', () => {
    const interactive = /\(A;;([A-Z]+);;;IU\)/.exec(SERVICE_SDDL)?.[1] ?? '';
    const rights = interactive.match(/../g) ?? [];
    expect(rights).toContain('RP'); // start
    expect(rights).not.toContain('WP'); // stop
    expect(rights).not.toContain('DC'); // change configuration
    expect(rights).not.toContain('SD'); // delete
  });

  it('reads sc output', () => {
    const query = 'SERVICE_NAME: NxGen \r\n        TYPE               : 10  WIN32_OWN_PROCESS  \r\n        STATE              : 4  RUNNING \r\n';
    const config = '        START_TYPE         : 2   AUTO_START\r\n        BINARY_PATH_NAME   : "C:\\Program Files\\NxGen\\resources\\service\\NxGenService.exe"\r\n        SERVICE_START_NAME : NT SERVICE\\NxGen\r\n';
    expect(parseService(query, config)).toEqual({ exists: true, state: 'RUNNING', account: 'NT SERVICE\\NxGen', startType: 'AUTO_START', binPath: '"C:\\Program Files\\NxGen\\resources\\service\\NxGenService.exe"' });
    expect(parseService(null, null).exists).toBe(false);
  });
});

describe('record folder permissions', () => {
  const standard = { programDataDir: 'C:\\ProgramData\\NxGen', data: 'C:\\ProgramData\\NxGen', backup: 'C:\\ProgramData\\NxGen\\backups' };
  const elsewhere = { programDataDir: 'C:\\ProgramData\\NxGen', data: 'D:\\NxGenData', backup: 'E:\\NxGenBackup' };
  const sid = serviceSid();

  it('gives each record folder to the service account, SYSTEM and Administrators only', () => {
    expect(protectedFolders(standard)).toEqual(['C:\\ProgramData\\NxGen', 'C:\\ProgramData\\NxGen\\backups']);
    expect(protectedFolders(elsewhere)).toEqual(['C:\\ProgramData\\NxGen', 'D:\\NxGenData', 'E:\\NxGenBackup']);
    const commands = aclCommands(elsewhere);
    for (const dir of protectedFolders(elsewhere)) {
      const own = commands.find((c) => c[0] === dir && c.includes('/inheritance:r'));
      expect(own).toEqual([dir, '/inheritance:r', '/grant:r', '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F', `*${sid}:(OI)(CI)M`, '/C', '/Q']);
      // What an earlier setup granted to ordinary users is removed from the folder and everything in it.
      const removed = commands.find((c) => c[0] === dir && c.includes('/remove:g'));
      expect(removed).toEqual(expect.arrayContaining(['*S-1-5-32-545', '*S-1-1-0', '*S-1-5-11', '/T']));
    }
  });

  it('never grants ordinary users anything that inherits into the records, and never write access', () => {
    for (const targets of [standard, elsewhere]) {
      const logs = readableLogFolders(targets);
      for (const c of aclCommands(targets)) {
        for (const grant of c.filter((a) => a.startsWith('*S-1-5-32-545:') || a.startsWith('*S-1-1-0:') || a.startsWith('*S-1-5-11:'))) {
          expect(grant).not.toMatch(/[MFW]\)?$/);
          if (/\(OI\)|\(CI\)/.test(grant)) expect(logs).toContain(c[0]);
        }
      }
    }
    expect(readableLogFolders(elsewhere)).toEqual(['C:\\ProgramData\\NxGen\\logs', 'D:\\NxGenData\\logs']);
  });

  it('recognises permissions that let ordinary users in', () => {
    // As the earlier setup left it: Users may modify.
    expect(broadAccess('O:BAG:SYD:AI(A;OICI;0x1301bf;;;BU)(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)')).toEqual(['Users (modify)']);
    expect(broadAccess('O:BAG:SYD:PAI(A;OICI;FA;;;WD)')).toEqual(['Everyone (modify)']);
    expect(broadAccess('O:BAG:SYD:PAI(A;OICI;0x1200a9;;;BU)(A;OICI;FA;;;SY)')).toEqual(['Users (read)']);
    // As this installer leaves it.
    expect(broadAccess(`O:BAG:SYD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1301bf;;;${sid})`)).toEqual([]);
    // A deny entry is not access.
    expect(broadAccess('D:PAI(D;OICI;FA;;;BU)(A;OICI;FA;;;SY)')).toEqual([]);
  });
});

describe('what Windows reports', () => {
  it('names Windows 11 by its build number', () => {
    expect(windowsName('Windows 10 Pro', 26100)).toBe('Windows 11 Pro');
    expect(windowsName('Windows 10 Pro', 22000)).toBe('Windows 11 Pro');
    expect(windowsName('Windows 10 Pro', 19045)).toBe('Windows 10 Pro');
    expect(windowsName('Windows 11 Enterprise', 22631)).toBe('Windows 11 Enterprise');
    expect(windowsName('Windows 10 Pro', null)).toBe('Windows 10 Pro');
  });

  it('shows the IDS entry by its own name, without repeating the version', () => {
    expect(idsPeakName('IDS peak 2.20.0.0', '2.20.0.0')).toBe('IDS peak');
    expect(idsPeakName('IDS peak', '2.20.0.0')).toBe('IDS peak');
    expect(idsPeakName('IDS peak comfortSDK 1.2.0', '1.2.0')).toBe('IDS peak comfortSDK');
    expect(idsPeakName(null, null)).toBeNull();
  });
});
