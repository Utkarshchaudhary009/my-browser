param(
  [switch]$Uninstall
)

$ErrorActionPreference = "Stop"

$Repo = "Utkarshchaudhary009/my-browser"
$ExtensionId = "hhfphjmljopljljpiinpehjjleiciafh"
$HostName = "com.mybrowser.updater"
$BaseDir = Join-Path $env:LOCALAPPDATA "MyBrowser"
$ExtDir = Join-Path $BaseDir "extension"
$UpdaterDir = Join-Path $BaseDir "updater"
$ZipUrl = "https://github.com/$Repo/releases/latest/download/my-browser-extension.zip"
$Ps1Url = "https://raw.githubusercontent.com/$Repo/main/updater/my-browser-updater.ps1"
$CmdUrl = "https://raw.githubusercontent.com/$Repo/main/updater/my-browser-updater.cmd"
$MaxDownloadBytes = 25 * 1024 * 1024
$MaxExtractedBytes = 25 * 1024 * 1024
$AllowedHosts = @(
  "github.com",
  "raw.githubusercontent.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com"
)
$PinnedExtensionKey = "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA2Sj1UVNhAICkjFUNLOv/qkPlGTo0bZnXyAQKjnFjJ2N/XeOmX5woXEa5u9DpENtgfCsQwm7IrLjg1/dMMvDSYgU96aeXI7pvC3wVyyiAepZwd6/sudLvhy7db2e8/eUkNp+4sXyzcrMn882EmE6qDbHvJqyo0kEkrVibhj/MqHFesufmtNcXACaNKU0VvftBegL1sGeNPb3ByfChyWC5873GJlOpuFrMhKksf2VMXILj+KjgRUTj0F+K1JOk91t4G3OqhgxqcbrYKf5auMDFSvA7T3HOidq5fj6Q+zqSaHZmGHkN4x/IOM/Hy6N2NEcn1YJJrvMvKrR7STLJJceIAwIDAQAB"

function Test-AllowedDownloadUrl([string]$url) {
  $uri = $null
  if (-not [Uri]::TryCreate($url, [UriKind]::Absolute, [ref]$uri)) { return $false }
  if ($uri.Scheme -ne "https") { return $false }
  if ($uri.UserInfo) { return $false }
  if ($AllowedHosts -notcontains $uri.Host.ToLowerInvariant()) { return $false }
  return $true
}

function Download-File([string]$url, [string]$outPath, [long]$maxBytes) {
  if (-not (Test-AllowedDownloadUrl $url)) { throw "Blocked download URL: $url" }
  Add-Type -AssemblyName System.Net.Http
  $handler = New-Object System.Net.Http.HttpClientHandler
  $client = $null
  $resp = $null
  try {
    $handler.AllowAutoRedirect = $false
    $client = New-Object System.Net.Http.HttpClient($handler)
    $client.Timeout = [TimeSpan]::FromSeconds(60)
    $current = $url
    for ($hop = 0; $hop -lt 5; $hop++) {
      $resp = $client.GetAsync($current, [System.Net.Http.HttpCompletionOption]::ResponseHeadersRead).GetAwaiter().GetResult()
      if ([int]$resp.StatusCode -in @(301, 302, 303, 307, 308)) {
        $next = $resp.Headers.Location
        $resp.Dispose()
        $resp = $null
        if ($null -eq $next) { throw "Redirect missing Location header" }
        if (-not $next.IsAbsoluteUri) { $next = New-Object Uri([Uri]$current, $next) }
        $current = $next.AbsoluteUri
        if (-not (Test-AllowedDownloadUrl $current)) { throw "Blocked redirect host: $current" }
        continue
      }
      break
    }
    if ($null -eq $resp) { throw "Too many redirects downloading $url" }
    if (-not $resp.IsSuccessStatusCode) { throw "HTTP $([int]$resp.StatusCode) downloading $url" }
    if ($null -ne $resp.Content.Headers.ContentLength -and $resp.Content.Headers.ContentLength -gt $maxBytes) {
      throw "Download exceeds allowed size limit"
    }
    $inStream = $null
    $outStream = $null
    try {
      $inStream = $resp.Content.ReadAsStreamAsync().GetAwaiter().GetResult()
      $outStream = [System.IO.File]::Open($outPath, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
      $buffer = New-Object byte[] 65536
      $total = [long]0
      while (($read = $inStream.Read($buffer, 0, $buffer.Length)) -gt 0) {
        $total += $read
        if ($total -gt $maxBytes) { throw "Download exceeds allowed size limit" }
        $outStream.Write($buffer, 0, $read)
      }
    } finally {
      if ($outStream) { $outStream.Dispose() }
      if ($inStream) { $inStream.Dispose() }
    }
  } finally {
    if ($resp) { $resp.Dispose() }
    if ($client) { $client.Dispose() }
    if ($handler) { $handler.Dispose() }
  }
}

$RegKeys = @(
  "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HostName",
  "HKCU:\Software\Chromium\NativeMessagingHosts\$HostName",
  "HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\$HostName",
  "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$HostName"
)

if ($Uninstall) {
  foreach ($key in $RegKeys) {
    if (Test-Path $key) { Remove-Item -Recurse -Force $key }
  }
  if (Test-Path $BaseDir) { Remove-Item -Recurse -Force $BaseDir }
  Write-Host "Removed My Browser extension folder and updater host."
  exit 0
}

[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
New-Item -ItemType Directory -Force -Path $UpdaterDir | Out-Null

Download-File $Ps1Url (Join-Path $UpdaterDir "my-browser-updater.ps1") $MaxDownloadBytes
Download-File $CmdUrl (Join-Path $UpdaterDir "my-browser-updater.cmd") $MaxDownloadBytes

$TmpZip = Join-Path ([System.IO.Path]::GetTempPath()) "my-browser-install-$PID.zip"
$StageDir = Join-Path $BaseDir ".stage-$PID"
if (Test-Path $StageDir) { Remove-Item -Recurse -Force $StageDir }

try {
  Download-File $ZipUrl $TmpZip $MaxDownloadBytes
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  New-Item -ItemType Directory -Force -Path $StageDir | Out-Null
  $zip = [System.IO.Compression.ZipFile]::OpenRead($TmpZip)
  try {
    $prefix = "my-browser-extension/"
    $fullStage = [System.IO.Path]::GetFullPath($StageDir)
    $totalExtracted = [long]0
    $buffer = New-Object byte[] 65536
    foreach ($entry in $zip.Entries) {
      if (-not $entry.FullName.StartsWith($prefix)) { throw "Unexpected ZIP layout" }
      if ((($entry.ExternalAttributes -shr 16) -band 0xF000) -eq 0xA000) { throw "ZIP symlink entry rejected" }
      $rel = $entry.FullName.Substring($prefix.Length)
      if (-not $rel) { continue }
      if ((($rel.Replace('\', '/') -split '/') -contains '..') -or $rel.StartsWith("/") -or $rel.StartsWith("\")) { throw "Unsafe ZIP entry" }
      $target = [System.IO.Path]::GetFullPath((Join-Path $fullStage $rel))
      if (-not $target.StartsWith($fullStage + [System.IO.Path]::DirectorySeparatorChar)) { throw "ZIP path traversal" }
      if ($entry.FullName.EndsWith("/")) {
        New-Item -ItemType Directory -Force -Path $target | Out-Null
      } else {
        $parent = Split-Path -Parent $target
        New-Item -ItemType Directory -Force -Path $parent | Out-Null
        $inStream = $entry.Open()
        $outStream = $null
        try {
          $outStream = [System.IO.File]::Open($target, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
          while (($read = $inStream.Read($buffer, 0, $buffer.Length)) -gt 0) {
            $totalExtracted += $read
            if ($totalExtracted -gt $MaxExtractedBytes) { throw "Extracted archive exceeds size limit" }
            $outStream.Write($buffer, 0, $read)
          }
        } finally {
          if ($outStream) { $outStream.Dispose() }
          if ($inStream) { $inStream.Dispose() }
        }
      }
    }
  } finally {
    $zip.Dispose()
  }

  $StageManifest = Join-Path $StageDir "manifest.json"
  if (-not (Test-Path $StageManifest)) { throw "Extracted extension is missing manifest.json" }
  $ParsedManifest = Get-Content -Path $StageManifest -Raw -Encoding UTF8 | ConvertFrom-Json
  if ([string]$ParsedManifest.key -ne $PinnedExtensionKey) { throw "Extracted manifest public key mismatch" }
  if (-not ([string]$ParsedManifest.version -match '^\d+\.\d+\.\d+$')) { throw "Extracted manifest has invalid version" }

  $BackupDir = "$ExtDir.prev"
  if (Test-Path $BackupDir) { Remove-Item -Recurse -Force $BackupDir }
  if (Test-Path $ExtDir) { Move-Item -Path $ExtDir -Destination $BackupDir }
  Move-Item -Path $StageDir -Destination $ExtDir
  if (Test-Path $BackupDir) { Remove-Item -Recurse -Force $BackupDir }
} finally {
  if (Test-Path $TmpZip) { Remove-Item -Force $TmpZip }
  if (Test-Path $StageDir) { Remove-Item -Recurse -Force $StageDir }
}

$ManifestPath = Join-Path $UpdaterDir "$HostName.json"
$HostManifest = @{
  name = $HostName
  description = "My Browser auto-updater"
  path = (Join-Path $UpdaterDir "my-browser-updater.cmd")
  type = "stdio"
  allowed_origins = @("chrome-extension://$ExtensionId/")
} | ConvertTo-Json -Depth 4
[System.IO.File]::WriteAllText($ManifestPath, $HostManifest, (New-Object System.Text.UTF8Encoding($false)))

foreach ($key in $RegKeys) {
  New-Item -Path $key -Force | Out-Null
  Set-ItemProperty -Path $key -Name "(default)" -Value $ManifestPath
}

Write-Host ""
Write-Host "Installed My Browser + 1-click auto-updater!"
Write-Host "One-time step:"
Write-Host "  1. Open chrome://extensions"
Write-Host "  2. Enable Developer mode (top-right)"
Write-Host "  3. Click Load unpacked and select: $ExtDir"
Write-Host ""
Write-Host "After that, updates happen automatically (or click Update now in Options)."
