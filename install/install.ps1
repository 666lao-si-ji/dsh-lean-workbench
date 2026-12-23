param(
  [string]$InstallRoot = (Join-Path $env:USERPROFILE '.dsh-lean-workbench'),
  [string]$DshProfile = '',
  [string]$DshHome = '',
  [switch]$RestorePrivate,
  [switch]$SkipVaultDeps,
  [switch]$SkipBetterSidebar,
  [switch]$NoStart
)

$ErrorActionPreference = 'Stop'
$Owner = '666lao-si-ji'
$App = Join-Path $InstallRoot 'app'
$Req = Join-Path $App 'dsh-requirement-memory'
$Private = Join-Path $InstallRoot 'private'
function Need($what) { throw ('Lean Workbench installer: ' + $what) }
function Run([string]$exe, [string[]]$a) { & $exe @a; if ($LASTEXITCODE -ne 0) { Need ('command failed (' + $LASTEXITCODE + '): ' + $exe + ' ' + ($a -join ' ') ) } }
if (-not (Get-Command git -ErrorAction SilentlyContinue)) { Need 'git is required; install Git for Windows first' }
New-Item -ItemType Directory -Force -Path $InstallRoot | Out-Null
if (-not (Test-Path (Join-Path $App '.git'))) { Run git @('clone','--depth','1',('https://github.com/' + $Owner + '/dsh-lean-workbench.git'),$App) } else { Run git @('-C',$App,'pull','--ff-only') }
if (-not (Test-Path (Join-Path $Req '.git'))) { Run git @('clone','--depth','1',('https://github.com/' + $Owner + '/dsh-requirement-memory.git'),$Req) } else { Run git @('-C',$Req,'pull','--ff-only') }

# Locate the DSH desktop profile. Explicit -DshProfile always wins.
if (-not $DshProfile) { $DshProfile = [string]$env:DSH_PROFILE_DIR }
if (-not $DshHome) { $DshHome = [string]$env:DSH_HOME }
$candidates = @()
if ($DshHome) { $candidates += (Join-Path $DshHome 'profiles\desktop'); $candidates += (Join-Path $DshHome 'data\profiles\desktop') }
foreach ($b in @($env:LOCALAPPDATA,$env:APPDATA,$env:USERPROFILE)) { if ($b) { $candidates += (Join-Path $b '.dsh\data\profiles\desktop'); $candidates += (Join-Path $b '.dsh\profiles\desktop') } }
if (-not $DshProfile) { foreach ($c in $candidates) { if (Test-Path (Join-Path $c 'package.json')) { $DshProfile = $c; break } } }
if (-not $DshProfile -or -not (Test-Path (Join-Path $DshProfile 'package.json'))) { Need 'cannot locate DSH desktop profile; pass -DshProfile <dir containing package.json> and -DshHome <DSH data dir>' }
$DshProfile = (Resolve-Path $DshProfile).Path
if (-not $DshHome) { $DshHome = Split-Path (Split-Path $DshProfile -Parent) -Parent }
$Modules = Join-Path $DshProfile 'node_modules'
New-Item -ItemType Directory -Force -Path $Modules | Out-Null
Write-Host ('Install root : ' + $InstallRoot)
Write-Host ('DSH profile  : ' + $DshProfile)
Write-Host ('DSH data home: ' + $DshHome)

# Use the Python bundled with DSH when available (3.12 is needed by fastembed).
$Python = $env:WB_VAULT_PYTHON
if (-not $Python) {
  $runs = Join-Path $DshHome 'dsh-runtimes'
  if (Test-Path $runs) { $found = Get-ChildItem -Path $runs -Filter python.exe -Recurse -ErrorAction SilentlyContinue | Where-Object { $_.Directory.Name -eq 'python' -and $_.Directory.Parent.Name -eq 'dependencies' } | Sort-Object @{Expression={if ($_.FullName -match 'primary') {0} else {1}}},FullName | Select-Object -First 1; if ($found) { $Python = $found.FullName } }
}
if (-not $Python) { $Python = 'python' }
$Node = Get-ChildItem -Path (Join-Path $DshHome 'dsh-runtimes') -Filter node.exe -Recurse -ErrorAction SilentlyContinue | Where-Object { $_.Directory.Name -eq 'bin' -and $_.Directory.Parent.Name -eq 'node' } | Sort-Object @{Expression={if ($_.FullName -match 'primary') {0} else {1}}},FullName | Select-Object -First 1
if ($Node) { $NodeExe = $Node.FullName } else { $NodeExe = 'node' }

# better-sidebar is the host that renders both native pages.
if (-not $SkipBetterSidebar -and -not (Test-Path (Join-Path $Modules 'dsh-better-sidebar\package.json'))) {
  $DepRoot = Split-Path (Split-Path (Split-Path $NodeExe -Parent) -Parent) -Parent
  $Pnpm = Join-Path $DepRoot 'pnpm\bin\pnpm.mjs'
  if (-not (Test-Path $Pnpm)) { Need 'dsh-better-sidebar is missing and bundled pnpm was not found; install it from the DSH plugin market, then rerun' }
  Write-Host 'Installing dsh-better-sidebar@0.35.1 ...'
  Run $NodeExe @($Pnpm,'add','dsh-better-sidebar@0.35.1','--dir',$DshProfile)
}

# Copy the two independent plugin packages into the profile (same layout as pnpm link installs).
foreach ($pair in @(@($App,'dsh-lean-workbench'),@($Req,'dsh-requirement-memory'))) {
  $dest = Join-Path $Modules $pair[1]
  if (Test-Path $dest) { Remove-Item -LiteralPath $dest -Recurse -Force }
  New-Item -ItemType Directory -Force -Path $dest | Out-Null
  Get-ChildItem -LiteralPath $pair[0] -Force | Where-Object { $_.Name -notin @('.git','install','test','tests') } | ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination $dest -Recurse -Force }
}

# Update only DSH's profile manifest; no global npm/pnpm config is changed.
$PkgPath = Join-Path $DshProfile 'package.json'
$pkg = Get-Content -LiteralPath $PkgPath -Raw -Encoding UTF8 | ConvertFrom-Json
foreach ($name in @('dsh-lean-workbench','dsh-requirement-memory')) { if (-not $pkg.dependencies.PSObject.Properties[$name]) { $rel = if ($name -eq 'dsh-requirement-memory') { 'app/dsh-requirement-memory' } else { 'app' }; $pkg.dependencies | Add-Member -NotePropertyName $name -NotePropertyValue ('file:' + (Join-Path $InstallRoot $rel)) } }
$bundles = [System.Collections.ArrayList]@($pkg.dsh.profile.bundles)
foreach ($name in @('dsh-better-sidebar','dsh-lean-workbench','dsh-requirement-memory')) { if ($bundles -notcontains $name) { [void]$bundles.Add($name) } }
$pkg.dsh.profile.bundles = @($bundles)
$utf8 = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($PkgPath, ($pkg | ConvertTo-Json -Depth 30) + [Environment]::NewLine, $utf8)

# Locate runtime + Python for explicit Cordis config rows.
$PythonFwd = $Python.Replace('\','/')
$Fwd = $InstallRoot.Replace('\','/')
$AppFwd = $App.Replace('\','/')
$Deps = Join-Path $InstallRoot 'runtime\deps'
$Models = Join-Path $InstallRoot 'runtime\models'
$Ledger = Join-Path $App 'workbench\data\requirement-memory'
$Db = Join-Path $App 'workbench\data\vault\context-vault.sqlite3'
$PatchPath = Join-Path $DshProfile 'cordis.patch.yml'
$patch = if (Test-Path $PatchPath) { Get-Content -LiteralPath $PatchPath -Raw -Encoding UTF8 } else { '' }
if ($patch -notmatch '(?m)^\s*name:\s*dsh-lean-workbench\s*$') { $patch = $patch.TrimEnd() + "`n- id: lean-workbench`n  name: dsh-lean-workbench`n  config:`n    home: '$Fwd'`n    runtimeDir: '$AppFwd/runtime'`n    pythonPath: '$PythonFwd'`n" }
if ($patch -notmatch '(?m)^\s*name:\s*dsh-requirement-memory\s*$') { $patch = $patch.TrimEnd() + "`n- id: requirement-memory`n  name: dsh-requirement-memory`n  config:`n    workspaceRoot: '$AppFwd'`n    ledgerDir: '$AppFwd/workbench/data/requirement-memory'`n    depsDir: '$Fwd/runtime/deps'`n    modelsDir: '$Fwd/runtime/models'`n    dbPath: '$AppFwd/workbench/data/vault/context-vault.sqlite3'`n    pythonPath: '$PythonFwd'`n" }
[System.IO.File]::WriteAllText($PatchPath, $patch.TrimEnd() + [Environment]::NewLine, $utf8)
New-Item -ItemType Directory -Force -Path $Ledger,(Split-Path $Db -Parent),$Deps,$Models | Out-Null

# Local semantic runtime: one-time download; subsequent searches run offline on CPU.
if (-not $SkipVaultDeps) {
  Write-Host 'Installing pinned local embedding dependencies (may take several minutes) ...'
  Run $Python @('-m','pip','install','--disable-pip-version-check','--target',$Deps,'-r',(Join-Path $Req 'engine\requirements.txt'))
  $oldPy = [string]$env:PYTHONPATH; $oldOff = [string]$env:HF_HUB_OFFLINE; $oldModels = [string]$env:WB_VAULT_MODELS; $oldDeps = [string]$env:WB_VAULT_DEPS; $env:PYTHONPATH = $Deps; $env:HF_HUB_OFFLINE = '0'; $env:WB_VAULT_MODELS = $Models; $env:WB_VAULT_DEPS = $Deps
  try { Run $Python @((Join-Path $Req 'engine\context_vault.py'),'warmup') } finally { $env:PYTHONPATH = $oldPy; $env:HF_HUB_OFFLINE = $oldOff; $env:WB_VAULT_MODELS = $oldModels; $env:WB_VAULT_DEPS = $oldDeps }
}

if (-not $NoStart) {
  $env:DSH_HOME = $DshHome; $env:WB_VAULT_PYTHON = $Python
  try { Invoke-RestMethod -Uri 'http://127.0.0.1:8788/api/health' -TimeoutSec 2 | Out-Null } catch {
    Start-Process -FilePath $Python -ArgumentList ('"' + (Join-Path $App 'runtime\control_center.py') + '" --serve --port 8788') -WorkingDirectory (Join-Path $App 'runtime') -WindowStyle Hidden
  }
  $ok = $false; for ($i=0; $i -lt 30; $i++) { Start-Sleep -Milliseconds 350; try { $h = Invoke-RestMethod -Uri 'http://127.0.0.1:8788/api/health' -TimeoutSec 1; if ($h.ok) { $ok = $true; break } } catch {} }
  if (-not $ok) { Write-Warning 'Control center did not answer yet; open DSH and check the Lean Workbench tab / runtime logs.' }
}

# Private memories are opt-in and never public. Existing GitHub sign-in is used read-only.
if ($RestorePrivate) {
  if (Test-Path (Join-Path $Private '.git')) { Run git @('-C',$Private,'pull','--ff-only') } else { Run git @('clone','--depth','1',('https://github.com/' + $Owner + '/dsh-lean-workbench-private.git'),$Private) }
  Write-Host ('Private memory checkout ready at ' + $Private + '. Copy only the data folders you want into ' + (Join-Path $App 'workbench\data') + '; never commit them to the public repo.')
}
Write-Host 'DONE. Reload/restart DSH if hot reload did not pick up the bundle; open the right sidebar and choose Lean Workbench or Requirement Memory.'
