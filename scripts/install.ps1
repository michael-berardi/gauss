$ErrorActionPreference = "Stop"

$Repo = "michael-berardi/gauss"
$InstallRoot = if ($env:GAUSS_INSTALL_DIR) { $env:GAUSS_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA "Gauss\app" }
$BinDir = if ($env:GAUSS_BIN_DIR) { $env:GAUSS_BIN_DIR } else { Join-Path $env:LOCALAPPDATA "Gauss\bin" }

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  throw "Node.js >= 22 is required."
}
$Major = [int]((node -p "process.versions.node.split('.')[0]").Trim())
if ($Major -lt 22) {
  throw "Node.js >= 22 is required (found $(node -v))."
}

$Work = Join-Path ([System.IO.Path]::GetTempPath()) ("gauss-inst-" + [System.Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $Work | Out-Null

try {
  $Tag = $env:GAUSS_VERSION
  if (-not $Tag) {
    $Rel = Invoke-RestMethod -Headers @{ "User-Agent" = "gauss-installer" } "https://api.github.com/repos/$Repo/releases/latest"
    $Tag = $Rel.tag_name
  }
  $Archive = "gauss-$Tag.tar.gz"
  $BaseUrl = "https://github.com/$Repo/releases/download/$Tag"
  $ArchivePath = Join-Path $Work $Archive
  $SumsPath = Join-Path $Work "SHA256SUMS"

  Invoke-WebRequest -Uri "$BaseUrl/$Archive" -OutFile $ArchivePath
  Invoke-WebRequest -Uri "$BaseUrl/SHA256SUMS" -OutFile $SumsPath

  $Expected = (Get-Content $SumsPath | Where-Object { $_ -match "\s+\*?$([regex]::Escape($Archive))$" } | ForEach-Object { ($_ -split "\s+")[0] }) | Select-Object -First 1
  if (-not $Expected) { throw "$Archive missing from SHA256SUMS" }
  $Actual = (Get-FileHash -Algorithm SHA256 $ArchivePath).Hash.ToLower()
  if ($Actual -ne $Expected.ToLower()) { throw "SHA-256 mismatch (expected $Expected, got $Actual)" }

  $ExtractDir = Join-Path $Work "extract"
  New-Item -ItemType Directory -Path $ExtractDir | Out-Null
  tar -xzf $ArchivePath -C $ExtractDir

  New-Item -ItemType Directory -Force -Path (Split-Path $InstallRoot) | Out-Null
  New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
  $Prev = "$InstallRoot.previous"
  if (Test-Path $Prev) { Remove-Item -Recurse -Force $Prev }
  if (Test-Path $InstallRoot) { Move-Item $InstallRoot $Prev }
  Move-Item (Join-Path $ExtractDir "gauss") $InstallRoot

  foreach ($b in @("gauss", "gauss-claude", "gauss-agy")) {
    $Shim = Join-Path $BinDir "$b.cmd"
    Set-Content -Path $Shim -Value "@echo off`r`nnode `"$InstallRoot\bin\$b`" %*"
  }
  Write-Host "Installed gauss $Tag to $InstallRoot (shims in $BinDir)."
} finally {
  Remove-Item -Recurse -Force $Work -ErrorAction SilentlyContinue
}
