# Collects what is needed to see why an upgrade did not keep the Platform Instance.
# Run in a terminal opened "as administrator":
#   powershell -ExecutionPolicy Bypass -File apps\desktop\scripts\nxgen-diagnose.ps1
# Writes NxGen-diagnose.txt in the current folder. It reads only: file names, sizes, dates, permissions,
# the identity lines of the system journal and the installer/service logs. No keys, passwords or licences.
$ErrorActionPreference = 'Continue'
$root = Join-Path $env:ProgramData 'NxGen'
$out = Join-Path (Get-Location) 'NxGen-diagnose.txt'
function Section($title) { "`r`n===== $title =====" }
function Listing($dir) {
  if (!(Test-Path -LiteralPath $dir)) { return "(missing) $dir" }
  Get-ChildItem -LiteralPath $dir -Force -ErrorAction SilentlyContinue | ForEach-Object { '{0,-20} {1,10} {2}' -f $_.LastWriteTime.ToString('yyyy-MM-dd HH:mm:ss'), $(if ($_.PSIsContainer) { '<dir>' } else { $_.Length }), $_.FullName }
}
function Journal($file) {
  if (!(Test-Path -LiteralPath $file)) { return "(missing) $file" }
  Select-String -LiteralPath $file -Pattern 'PLATFORM_IDENTITY|LICENSE|LICENCE|ACTIVAT' -ErrorAction SilentlyContinue | ForEach-Object {
    try { $r = $_.Line | ConvertFrom-Json; '{0} {1} {2} {3} {4}' -f $r.timestamp, $r.action, $r.result, $r.platformInstanceId, $r.actor } catch { '(unreadable line)' }
  }
}
& {
  "NxGen diagnose $(Get-Date -Format s) on $env:COMPUTERNAME as $env:USERNAME"
  Section 'install.json'; Get-Content -LiteralPath (Join-Path $root 'install.json') -ErrorAction SilentlyContinue
  Section 'nxgen.env present?'; Test-Path -LiteralPath (Join-Path $root 'nxgen.env'); Get-ChildItem -Path 'C:\Users\*\AppData\Roaming\NxGen\nxgen.env' -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName }
  Section 'machine environment NXGEN_*'; [Environment]::GetEnvironmentVariables('Machine').GetEnumerator() | Where-Object { $_.Key -like 'NXGEN*' -or $_.Key -eq 'NODE_ENV' } | ForEach-Object { "$($_.Key)=$($_.Value)" }
  Section 'service'; sc.exe qc NxGen; sc.exe query NxGen
  foreach ($d in @('', 'data', 'data\platform', 'data\keys', 'data\licenses', 'data\license', 'data\audit', 'database', 'logs', 'backups')) { Section "now: $d"; Listing (Join-Path $root $d) }
  Section 'permissions: data\platform'; icacls.exe (Join-Path $root 'data\platform')
  Section 'permissions: data\platform\identity.json'; icacls.exe (Join-Path $root 'data\platform\identity.json')
  Section 'journal now'; Journal (Join-Path $root 'data\audit\system-audit.jsonl')
  Get-ChildItem -LiteralPath (Join-Path $root 'backups') -Directory -ErrorAction SilentlyContinue | ForEach-Object {
    foreach ($d in @('data', 'data\platform', 'data\keys', 'data\audit')) { Section "backup $($_.Name): $d"; Listing (Join-Path $_.FullName $d) }
    Section "backup $($_.Name): journal"; Journal (Join-Path $_.FullName 'data\audit\system-audit.jsonl')
    Section "backup $($_.Name): installation-report.json"; Get-Content -LiteralPath (Join-Path $_.FullName 'data\platform\installation-report.json') -ErrorAction SilentlyContinue | Select-Object -First 12
  }
  Get-ChildItem -LiteralPath (Join-Path $root 'logs') -File -ErrorAction SilentlyContinue | Where-Object { $_.Name -like 'installer-*.log' -or $_.Name -in 'service-host.log', 'service-wrapper.log' } | Sort-Object LastWriteTime | Select-Object -Last 4 | ForEach-Object { Section $_.FullName; Get-Content -LiteralPath $_.FullName -Tail 250 }
} *>&1 | Out-File -LiteralPath $out -Encoding utf8 -Width 400
"Written: $out"
