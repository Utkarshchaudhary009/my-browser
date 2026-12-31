$ErrorActionPreference = "Stop"

$HelperVersion = "1"
$ExtensionId = "hhfphjmljopljljpiinpehjjleiciafh"
$PinnedExtensionKey = "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA2Sj1UVNhAICkjFUNLOv/qkPlGTo0bZnXyAQKjnFjJ2N/XeOmX5woXEa5u9DpENtgfCsQwm7IrLjg1/dMMvDSYgU96aeXI7pvC3wVyyiAepZwd6/sudLvhy7db2e8/eUkNp+4sXyzcrMn882EmE6qDbHvJqyo0kEkrVibhj/MqHFesufmtNcXACaNKU0VvftBegL1sGeNPb3ByfChyWC5873GJlOpuFrMhKksf2VMXILj+KjgRUTj0F+K1JOk91t4G3OqhgxqcbrYKf5auMDFSvA7T3HOidq5fj6Q+zqSaHZmGHkN4x/IOM/Hy6N2NEcn1YJJrvMvKrR7STLJJceIAwIDAQAB"
$PinnedPublicKeyB64 = "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAlz9z4SNfSuBaiCONOa+kKtoonGKYL4IRAkmHqoDvebT6Dc5MyvHeYb1+kQf3O2G+y1gXULyo9VS2k9sEDTSVn1b0N0uyjtpfRCLq7YZNozkMhrVG8Tjy7bgIwj20l/vGDrrwKUPLAroLoGmqUw702liF4m08Q1ndxJdM9QxZRQ50WYSWRyhfSLuw+GlKerlEDpyqLi8JMwQ6gzUvGuyGosq4CprWveU91Fw8XDvPqiClN+b8eAAVTjamg+O5VXtQn0jCZVmPC5rCOIe2Nx2StqH70prS33ZJTSs3nnSVegNs/qc+pBcBQFnngahz/5WBL6fn6UxidlDK5Q2kx+uv5wIDAQAB"
$DefaultInstallDir = if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA "MyBrowser\extension" } else { "" }
$ManifestUrl = "https://github.com/Utkarshchaudhary009/my-browser/releases/latest/download/update.json"
$LatestReleaseApiUrl = "https://api.github.com/repos/Utkarshchaudhary009/my-browser/releases/latest"
$AllowedPrefix = "https://github.com/Utkarshchaudhary009/my-browser/releases/download/"
$AllowedHosts = @("github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com")
$AllowedApiHosts = @("api.github.com")
$MaxManifestBytes = 65536
$MaxApiBytes = 524288
$MaxZipBytes = 10485760
$MaxExtractedBytes = 25 * 1024 * 1024

function Write-NativeMessage($obj) {
  $json = ($obj | ConvertTo-Json -Compress -Depth 6)
  $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
  $stdout = [Console]::OpenStandardOutput()
  $lenBytes = [System.BitConverter]::GetBytes([uint32]$bytes.Length)
  $stdout.Write($lenBytes, 0, 4)
  $stdout.Write($bytes, 0, $bytes.Length)
  $stdout.Flush()
}

function Read-NativeMessage {
  $stdin = [Console]::OpenStandardInput()
  $lenBytes = New-Object byte[] 4
  $lenOffset = 0
  while ($lenOffset -lt 4) {
    $n = $stdin.Read($lenBytes, $lenOffset, 4 - $lenOffset)
    if ($n -le 0) { return $null }
    $lenOffset += $n
  }
  $length = [System.BitConverter]::ToUInt32($lenBytes, 0)
  if ($length -le 0 -or $length -gt 1048576) { throw "Invalid native message length" }
  $buf = New-Object byte[] $length
  $offset = 0
  while ($offset -lt $length) {
    $n = $stdin.Read($buf, $offset, $length - $offset)
    if ($n -le 0) { return $null }
    $offset += $n
  }
  $text = [System.Text.Encoding]::UTF8.GetString($buf)
  return ($text | ConvertFrom-Json)
}

function Parse-Semver([string]$raw) {
  if (-not $raw) { return $null }
  $clean = $raw.Trim().TrimStart('v')
  if ($clean -notmatch '^([0-9]+)\.([0-9]+)\.([0-9]+)$') { return $null }
  return @([int]$Matches[1], [int]$Matches[2], [int]$Matches[3])
}

function Is-Newer([string]$current, [string]$latest) {
  $pc = Parse-Semver $current
  $pl = Parse-Semver $latest
  if (-not $pc -or -not $pl) { return $false }
  for ($i = 0; $i -lt 3; $i++) {
    if ($pl[$i] -ne $pc[$i]) { return ($pl[$i] -gt $pc[$i]) }
  }
  return $false
}

function Get-CurrentVersion([string]$installDir) {
  if (-not $installDir) { return "0.0.0" }
  $path = Join-Path $installDir "manifest.json"
  if (-not (Test-Path $path)) { return "0.0.0" }
  try {
    $json = Get-Content -Path $path -Raw -Encoding UTF8 | ConvertFrom-Json
    return [string]$json.version
  } catch {
    return "0.0.0"
  }
}

function Test-AllowedUrl([string]$url, [bool]$requirePrefix, [string[]]$allowedHosts = $AllowedHosts) {
  if (-not $url) { return $false }
  $uri = $null
  if (-not [Uri]::TryCreate($url, [UriKind]::Absolute, [ref]$uri)) { return $false }
  if ($uri.Scheme -ne "https" -or $uri.UserInfo) { return $false }
  if ($allowedHosts -notcontains $uri.Host) { return $false }
  if ($requirePrefix -and -not $url.StartsWith($AllowedPrefix)) { return $false }
  return $true
}

function Read-DerLength([byte[]]$bytes, [ref]$pos) {
  $b = $bytes[$pos.Value]
  $pos.Value++
  if (($b -band 0x80) -eq 0) { return [int]$b }
  $numBytes = $b -band 0x7f
  $len = 0
  for ($i = 0; $i -lt $numBytes; $i++) {
    $len = ($len -shl 8) -bor $bytes[$pos.Value]
    $pos.Value++
  }
  return $len
}

function New-RsaFromSpki([string]$spkiB64) {
  $der = [System.Convert]::FromBase64String(($spkiB64 -replace '\s+', ''))
  $pos = 0
  if ($der[$pos++] -ne 0x30) { throw "Invalid SPKI" }
  [void](Read-DerLength $der ([ref]$pos))
  if ($der[$pos++] -ne 0x30) { throw "Invalid SPKI algorithm" }
  $algLen = Read-DerLength $der ([ref]$pos)
  $pos += $algLen
  if ($der[$pos++] -ne 0x03) { throw "Invalid SPKI bitstring" }
  [void](Read-DerLength $der ([ref]$pos))
  if ($der[$pos++] -ne 0x00) { throw "Invalid SPKI padding" }
  if ($der[$pos++] -ne 0x30) { throw "Invalid RSAPublicKey" }
  [void](Read-DerLength $der ([ref]$pos))
  if ($der[$pos++] -ne 0x02) { throw "Invalid modulus" }
  $modLen = Read-DerLength $der ([ref]$pos)
  if ($der[$pos] -eq 0x00) { $pos++; $modLen-- }
  $modulus = New-Object byte[] $modLen
  [Array]::Copy($der, $pos, $modulus, 0, $modLen)
  $pos += $modLen
  if ($der[$pos++] -ne 0x02) { throw "Invalid exponent" }
  $expLen = Read-DerLength $der ([ref]$pos)
  $exponent = New-Object byte[] $expLen
  [Array]::Copy($der, $pos, $exponent, 0, $expLen)

  $rsaParams = New-Object System.Security.Cryptography.RSAParameters
  $rsaParams.Modulus = $modulus
  $rsaParams.Exponent = $exponent
  $rsa = [System.Security.Cryptography.RSA]::Create()
  try {
    $rsa.ImportParameters($rsaParams)
    return $rsa
  } catch {
    $rsa.Dispose()
    throw
  }
}

function Test-Signature($manifest, [string]$publicKeyB64) {
  if (-not $publicKeyB64) { return @{ ok = $false; reason = "signing_key_not_configured" } }
  if (-not $manifest.sig) { return @{ ok = $false; reason = "unsigned_release" } }
  $rsa = $null
  try {
    $minHelper = if ($manifest.minHelperVersion) { [string]$manifest.minHelperVersion } else { "1" }
    $payload = "version=$($manifest.version)`nurl=$($manifest.url)`nsha256=$($manifest.sha256)`nminHelperVersion=$minHelper"
    $payloadBytes = [System.Text.Encoding]::UTF8.GetBytes($payload)
    $sigBytes = [System.Convert]::FromBase64String([string]$manifest.sig)
    $rsa = New-RsaFromSpki $publicKeyB64
    $valid = $rsa.VerifyData(
      $payloadBytes,
      $sigBytes,
      [System.Security.Cryptography.HashAlgorithmName]::SHA256,
      [System.Security.Cryptography.RSASignaturePadding]::Pkcs1
    )
    if (-not $valid) { return @{ ok = $false; reason = "invalid_signature" } }
    return @{ ok = $true; reason = "" }
  } catch {
    return @{ ok = $false; reason = "invalid_signature" }
  } finally {
    if ($rsa) { $rsa.Dispose() }
  }
}

function Fetch-Bytes([string]$url, [int]$maxBytes, [bool]$requirePrefix, [string[]]$allowedHosts = $AllowedHosts, [string]$acceptHeader = "") {
  if (-not (Test-AllowedUrl $url $requirePrefix $allowedHosts)) { throw "Blocked URL: $url" }
  Add-Type -AssemblyName System.Net.Http
  $handler = New-Object System.Net.Http.HttpClientHandler
  $client = $null
  try {
    $handler.AllowAutoRedirect = $false
    $client = New-Object System.Net.Http.HttpClient($handler)
    $client.Timeout = [TimeSpan]::FromSeconds(15)
    $client.DefaultRequestHeaders.UserAgent.ParseAdd("my-browser-updater/$HelperVersion")
    if ($acceptHeader) {
      $client.DefaultRequestHeaders.Accept.ParseAdd($acceptHeader)
    }
    $current = $url
    for ($hop = 0; $hop -lt 5; $hop++) {
      $resp = $client.GetAsync($current, [System.Net.Http.HttpCompletionOption]::ResponseHeadersRead).GetAwaiter().GetResult()
      try {
        if ([int]$resp.StatusCode -in @(301, 302, 303, 307, 308)) {
          $next = $resp.Headers.Location
          if (-not $next) { throw "Redirect missing Location header" }
          if (-not $next.IsAbsoluteUri) { $next = New-Object Uri([Uri]$current, $next) }
          $current = $next.AbsoluteUri
          if (-not (Test-AllowedUrl $current $false $allowedHosts)) { throw "Blocked redirect host: $current" }
          $resp.Dispose()
          $resp = $null
          continue
        }
        if (-not $resp.IsSuccessStatusCode) { throw "HTTP $([int]$resp.StatusCode)" }
        if ($null -ne $resp.Content.Headers.ContentLength -and $resp.Content.Headers.ContentLength -gt $maxBytes) {
          throw "Download exceeds allowed size limit"
        }
        $stream = $null
        $ms = $null
        try {
          $stream = $resp.Content.ReadAsStreamAsync().GetAwaiter().GetResult()
          $ms = New-Object System.IO.MemoryStream
          $buffer = New-Object byte[] 65536
          $total = [long]0
          while (($read = $stream.Read($buffer, 0, $buffer.Length)) -gt 0) {
            $total += $read
            if ($total -gt $maxBytes) { throw "Download exceeds allowed size limit" }
            $ms.Write($buffer, 0, $read)
          }
          [byte[]]$resultBytes = $ms.ToArray()
          return ,$resultBytes
        } finally {
          if ($ms) { $ms.Dispose() }
          if ($stream) { $stream.Dispose() }
        }
      } finally {
        if ($resp) { $resp.Dispose() }
      }
    }
    throw "Too many redirects"
  } finally {
    if ($client) { $client.Dispose() }
    if ($handler) { $handler.Dispose() }
  }
}

function Fetch-Manifest {
  $bytes = Fetch-Bytes $ManifestUrl $MaxManifestBytes $false
  $json = [System.Text.Encoding]::UTF8.GetString($bytes) | ConvertFrom-Json
  $ver = ([string]$json.version).Trim().TrimStart('v')
  if (-not (Parse-Semver $ver)) { throw "Invalid version in update manifest" }
  $json.version = $ver
  return $json
}

function Fetch-GitHubLatestRelease {
  $bytes = Fetch-Bytes $LatestReleaseApiUrl $MaxApiBytes $false $AllowedApiHosts "application/vnd.github+json"
  $json = [System.Text.Encoding]::UTF8.GetString($bytes) | ConvertFrom-Json
  $ver = ([string]$json.tag_name).Trim().TrimStart('v')
  if (-not (Parse-Semver $ver)) { throw "Invalid version in GitHub release" }
  $notes = if ($null -ne $json.body) { (([string]$json.body).Trim() -replace '[\r\n]+', ' ') } else { "" }
  return @{
    version = $ver
    notes = $notes.Substring(0, [Math]::Min(140, $notes.Length))
  }
}

try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
  $msg = Read-NativeMessage
  if (-not $msg) {
    Write-NativeMessage @{ ok = $false; reason = "bad_request"; error = "Expected JSON object." }
    exit 0
  }

  $installDir = $DefaultInstallDir
  if (-not $installDir) {
    Write-NativeMessage @{ ok = $false; reason = "missing_env"; error = "LOCALAPPDATA is not set." }
    exit 0
  }
  $currentVersion = Get-CurrentVersion $installDir

  switch ([string]$msg.action) {
    "status" {
      Write-NativeMessage @{
        ok = $true
        helperVersion = $HelperVersion
        extensionId = $ExtensionId
        currentVersion = $currentVersion
        installDir = $installDir
        signingConfigured = [bool]$PinnedPublicKeyB64
      }
    }
    "check" {
      $manifest = $null
      try {
        $manifest = Fetch-Manifest
      } catch {
        if ($_.Exception.Message -ne "HTTP 404") { throw }
      }
      if ($null -eq $manifest) {
        $release = Fetch-GitHubLatestRelease
        Write-NativeMessage @{
          ok = $true
          helperVersion = $HelperVersion
          currentVersion = $currentVersion
          latestVersion = [string]$release.version
          updateAvailable = (Is-Newer $currentVersion ([string]$release.version))
          notes = [string]$release.notes
          signed = $false
          sigReason = "update_manifest_missing"
        }
      } else {
        $sigCheck = Test-Signature $manifest $PinnedPublicKeyB64
        $notes = if ($null -ne $manifest.notes) { [string]$manifest.notes } else { "" }
        Write-NativeMessage @{
          ok = $true
          helperVersion = $HelperVersion
          currentVersion = $currentVersion
          latestVersion = [string]$manifest.version
          updateAvailable = (Is-Newer $currentVersion ([string]$manifest.version))
          notes = $notes.Substring(0, [Math]::Min(140, $notes.Length))
          signed = [bool]$sigCheck.ok
          sigReason = [string]$sigCheck.reason
        }
      }
    }
    "update" {
      if (-not $PinnedPublicKeyB64) {
        Write-NativeMessage @{
          ok = $false
          reason = "signing_key_not_configured"
          error = "Update signing key is not pinned yet in this updater build."
        }
        exit 0
      }
      $manifest = Fetch-Manifest
      $sigCheck = Test-Signature $manifest $PinnedPublicKeyB64
      if (-not $sigCheck.ok) {
        Write-NativeMessage @{
          ok = $false
          reason = [string]$sigCheck.reason
          error = "Release signature missing or invalid. Refusing to install unsigned code."
        }
        exit 0
      }

      $latest = [string]$manifest.version
      if (-not (Is-Newer $currentVersion $latest)) {
        Write-NativeMessage @{ ok = $true; updated = $false; version = $currentVersion; currentVersion = $currentVersion }
        exit 0
      }

      $expectedSha = ([string]$manifest.sha256).Trim().ToLower()
      if ($expectedSha -notmatch '^[0-9a-f]{64}$') {
        Write-NativeMessage @{ ok = $false; reason = "invalid_sha256"; error = "Invalid SHA-256 in update manifest." }
        exit 0
      }

      $zipBytes = Fetch-Bytes ([string]$manifest.url) $MaxZipBytes $true
      $sha = [System.Security.Cryptography.SHA256]::Create()
      try {
        $actualSha = ([System.BitConverter]::ToString($sha.ComputeHash($zipBytes))).Replace("-", "").ToLowerInvariant()
      } finally {
        $sha.Dispose()
      }
      if ($actualSha -ne $expectedSha) {
        Write-NativeMessage @{ ok = $false; reason = "sha256_mismatch"; error = "Downloaded archive failed SHA-256 check." }
        exit 0
      }

      Add-Type -AssemblyName System.IO.Compression.FileSystem
      $parent = Split-Path -Parent $installDir
      New-Item -ItemType Directory -Force -Path $parent | Out-Null
      $stageDir = Join-Path $parent ".my-browser-stage-$PID"
      $backupDir = Join-Path $parent ".my-browser-backup-$PID"
      $tmpZip = Join-Path ([System.IO.Path]::GetTempPath()) "my-browser-$PID.zip"
      if (Test-Path $stageDir) { Remove-Item -Recurse -Force $stageDir }
      if (Test-Path $backupDir) { Remove-Item -Recurse -Force $backupDir }
      [System.IO.File]::WriteAllBytes($tmpZip, $zipBytes)
      New-Item -ItemType Directory -Force -Path $stageDir | Out-Null

      try {
        $zip = [System.IO.Compression.ZipFile]::OpenRead($tmpZip)
        try {
          $prefix = "my-browser-extension/"
          $fullStage = [System.IO.Path]::GetFullPath($stageDir)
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
              $parentDir = Split-Path -Parent $target
              New-Item -ItemType Directory -Force -Path $parentDir | Out-Null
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

        $newManifest = Get-Content -Path (Join-Path $stageDir "manifest.json") -Raw -Encoding UTF8 | ConvertFrom-Json
        if ([string]$newManifest.version -ne $latest) { throw "Extracted manifest version mismatch" }
        if ([string]$newManifest.key -ne $PinnedExtensionKey) { throw "Extracted manifest key mismatch" }

        $hadExisting = Test-Path $installDir
        try {
          if ($hadExisting) { Move-Item -Path $installDir -Destination $backupDir }
          Move-Item -Path $stageDir -Destination $installDir
        } catch {
          if ($hadExisting -and (Test-Path $backupDir) -and -not (Test-Path $installDir)) {
            Move-Item -Path $backupDir -Destination $installDir
          }
          throw
        }
        if (Test-Path $backupDir) { Remove-Item -Recurse -Force $backupDir }
        Write-NativeMessage @{ ok = $true; updated = $true; version = $latest; previousVersion = $currentVersion }
      } finally {
        if (Test-Path $tmpZip) { Remove-Item -Force $tmpZip }
        if (Test-Path $stageDir) { Remove-Item -Recurse -Force $stageDir }
      }
    }
    default {
      Write-NativeMessage @{ ok = $false; reason = "unknown_action"; error = "Unsupported action." }
    }
  }
} catch {
  Write-NativeMessage @{ ok = $false; reason = "updater_error"; error = $_.Exception.Message }
}
