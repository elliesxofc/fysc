# get-node.ps1 -- downloads a portable Node.js (the current LTS) into the "runtime\node" folder next to this file.
# Run by setup.bat / start.bat when Node.js isn't installed. No admin rights, nothing installed system-wide;
# the download is checked against the official SHASUMS256.txt from nodejs.org. Delete "runtime" to remove it again.
param([string]$Runtime = (Join-Path $PSScriptRoot 'runtime'))
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'   # the progress bar makes Invoke-WebRequest very slow in Windows PowerShell
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

try {
  $arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } elseif ([Environment]::Is64BitOperatingSystem) { 'x64' } else { 'x86' }
  Write-Host "Looking up the current Node.js LTS..."
  $index = Invoke-RestMethod 'https://nodejs.org/dist/index.json'
  $ver = ($index | Where-Object { $_.lts } | Select-Object -First 1).version
  if (-not $ver) { throw 'could not find the LTS version on nodejs.org' }
  $name = "node-$ver-win-$arch"
  $base = "https://nodejs.org/dist/$ver"
  $tmp = Join-Path $Runtime '_download'
  if (Test-Path $tmp) { Remove-Item -Recurse -Force $tmp }
  New-Item -ItemType Directory -Force $tmp | Out-Null

  Write-Host "Downloading Node.js $ver ($arch, about 30 MB)..."
  $zip = Join-Path $tmp "$name.zip"
  Invoke-WebRequest "$base/$name.zip" -OutFile $zip -UseBasicParsing

  Write-Host "Checking the download..."
  $sums = (Invoke-WebRequest "$base/SHASUMS256.txt" -UseBasicParsing).Content -split "`n"
  $want = ($sums | Where-Object { $_ -match [regex]::Escape("$name.zip") } | Select-Object -First 1) -split '\s+' | Select-Object -First 1
  $got = (Get-FileHash $zip -Algorithm SHA256).Hash.ToLower()
  if (-not $want -or $want.ToLower() -ne $got) { throw 'the download does not match the checksum from nodejs.org, so it was not used' }

  Write-Host "Unpacking..."
  Expand-Archive -Path $zip -DestinationPath $tmp -Force
  $dest = Join-Path $Runtime 'node'
  if (Test-Path $dest) { Remove-Item -Recurse -Force $dest }
  Move-Item (Join-Path $tmp $name) $dest
  Remove-Item -Recurse -Force $tmp
  Write-Host "Node.js $ver is ready in $dest"
} catch {
  Write-Host "Could not install Node.js by itself: $($_.Exception.Message)" -ForegroundColor Red
  if (Test-Path (Join-Path $Runtime '_download')) { Remove-Item -Recurse -Force (Join-Path $Runtime '_download') -ErrorAction SilentlyContinue }
  exit 1
}
