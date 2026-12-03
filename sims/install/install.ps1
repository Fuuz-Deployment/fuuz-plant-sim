<#
  Fuuz equipment simulator installer for Windows 10 / 11.

  Installs one simulator and its own Fuuz device gateway in Docker, then opens the simulator's
  "Connect to Fuuz" page in the browser. Safe to run again: it picks up where it left off (after a
  restart, for example) and updates an installed simulator to the current images.

    install.ps1 -Sim enip-logix                 install (or update) the ControlLogix simulator
    install.ps1 -Sim enip-logix -Uninstall      stop and remove it (keeps the gateway pairing unless -RemoveData)
    install.ps1 -List                           the simulators you can install

  One-liner (what the Fuuz Marketplace shows), from a normal PowerShell window:
    & ([scriptblock]::Create((irm https://github.com/csFuuz/fuuz-simulators/releases/latest/download/install.ps1))) -Sim enip-logix

  What it does, in order: checks Windows, virtualization, memory, disk and ports; installs WSL 2 and
  Docker Desktop only if no Docker engine is found (asks first; may need one restart, after which it
  continues by itself); downloads the simulator's compose file to %LOCALAPPDATA%\FuuzSims\<sim>; starts
  the simulator and gateway; adds a Start menu shortcut; opens http://localhost:<port>/#connect.
  A log is written to %LOCALAPPDATA%\FuuzSims\install.log.
#>
[CmdletBinding()]
param(
  [string]$Sim,
  [switch]$Uninstall,
  [switch]$RemoveData,
  [switch]$List,
  [switch]$Yes,                    # do not ask (unattended); Docker Desktop's license is still shown
  [switch]$NoBrowser,
  [string]$BaseUrl = 'https://github.com/csFuuz/fuuz-simulators/releases/latest/download',
  [string]$ComposeFile             # use a local compose file instead of downloading one (testing)
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

# ── the simulators ─────────────────────────────────────────────────────────────────────────────
# ui: the simulator UI port (the Connect page); ports: every host port the compose publishes;
# short: the name in its Windows launcher, Install-<short>.cmd
$Sims = [ordered]@{
  'enip-logix' = @{ Title = 'Allen-Bradley ControlLogix (EtherNet/IP)'; Ui = 7031; Ports = @(7031, 7032, 44818, 44819, 5931); Short = 'ControlLogix' }
  'bms-building' = @{ Title = 'Building management system (Modbus TCP + OPC UA)'; Ui = 7111; Ports = @(7111, 5611, 4911, 5911); Short = 'BMS' }
}

$Root = Join-Path $env:LOCALAPPDATA 'FuuzSims'
$Log = Join-Path $Root 'install.log'
$ResumeKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\RunOnce'
$ResumeName = 'FuuzSimsInstall'

function Say([string]$m) { Write-Host $m }
function Step([string]$m) { Write-Host ''; Write-Host "==> $m" -ForegroundColor Cyan }
function Ok([string]$m) { Write-Host "    [ok] $m" -ForegroundColor Green }
function Warn([string]$m) { Write-Host "    [!]  $m" -ForegroundColor Yellow }
function Fail([string]$m) {
  Write-Host ''
  Write-Host "    [x]  $m" -ForegroundColor Red
  Write-Host "    The log is at $Log" -ForegroundColor DarkGray
  try { Stop-Transcript | Out-Null } catch { }
  if (-not $Yes) { Read-Host '    Press Enter to close' | Out-Null }
  exit 1
}
function Ask([string]$q, [bool]$default = $true) {
  if ($Yes) { return $default }
  $hint = if ($default) { '[Y/n]' } else { '[y/N]' }
  $a = Read-Host "    $q $hint"
  if ([string]::IsNullOrWhiteSpace($a)) { return $default }
  return $a.Trim().ToLower().StartsWith('y')
}

if ($List) {
  foreach ($k in $Sims.Keys) { Say ("  {0,-14} {1}" -f $k, $Sims[$k].Title) }
  exit 0
}
if (-not $Sim) { Say 'Which simulator? Run with -Sim <name>. -List shows them.'; exit 2 }
if (-not $Sims.Contains($Sim)) { Say "Unknown simulator '$Sim'. -List shows them."; exit 2 }
$Info = $Sims[$Sim]
$Dir = Join-Path $Root $Sim
$Project = "fuuz-sim-$Sim"
$Url = "http://localhost:$($Info.Ui)/#connect"
$Shortcut = Join-Path (Join-Path ([Environment]::GetFolderPath('Programs')) 'Fuuz Simulators') (($Info.Title -replace '[\\/:*?"<>|]', '-') + '.url')

New-Item -ItemType Directory -Force -Path $Root | Out-Null
try { Start-Transcript -Path $Log -Append | Out-Null } catch { }

Write-Host ''
Write-Host "  Fuuz equipment simulator: $($Info.Title)" -ForegroundColor White
Write-Host '  ------------------------------------------------------------'

# ── docker helpers ─────────────────────────────────────────────────────────────────────────────
$DockerBin = Join-Path $env:ProgramFiles 'Docker\Docker\resources\bin'
$DockerDesktopExe = Join-Path $env:ProgramFiles 'Docker\Docker\Docker Desktop.exe'
function Add-DockerPath { if ((Test-Path $DockerBin) -and ($env:Path -notlike "*$DockerBin*")) { $env:Path = "$DockerBin;$env:Path" } }
function Test-DockerCli { Add-DockerPath; return [bool](Get-Command docker -ErrorAction SilentlyContinue) }
function Test-DockerEngine {
  if (-not (Test-DockerCli)) { return $false }
  $null = & docker version --format '{{.Server.Version}}' 2>$null
  return ($LASTEXITCODE -eq 0)
}
function Wait-DockerEngine([int]$seconds = 300) {
  $t0 = Get-Date
  Write-Host -NoNewline '    waiting for Docker to start'
  while (((Get-Date) - $t0).TotalSeconds -lt $seconds) {
    if (Test-DockerEngine) { Write-Host ''; return $true }
    Write-Host -NoNewline '.'
    Start-Sleep -Seconds 3
  }
  Write-Host ''
  return $false
}
function Invoke-Compose([string[]]$a) {
  & docker compose -p $Project -f (Join-Path $Dir 'docker-compose.yml') @a
  if ($LASTEXITCODE -ne 0) { throw "docker compose $($a -join ' ') failed (exit $LASTEXITCODE)" }
}

# ── uninstall ──────────────────────────────────────────────────────────────────────────────────
if ($Uninstall) {
  Step "Removing $($Info.Title)"
  if (Test-DockerEngine) {
    if (Test-Path (Join-Path $Dir 'docker-compose.yml')) { Invoke-Compose @('down', '--remove-orphans') }
    # by the compose project label too, so this works when the install folder is already gone (an earlier uninstall)
    $label = "label=com.docker.compose.project=$Project"
    $left = @(& docker ps -aq --filter $label)
    if ($left.Count) { & docker rm -f @left | Out-Null }
    Ok 'containers removed'
    if ($RemoveData) {
      $vols = @(& docker volume ls -q --filter $label)
      if ($vols.Count) { & docker volume rm @vols | Out-Null }
      Ok 'gateway pairing and simulator settings deleted'
    } else { Say '    The gateway pairing and simulator settings are kept (Docker volumes). -RemoveData deletes them.' }
  } else { Warn 'Docker is not running: nothing to stop' }
  Remove-Item -Recurse -Force $Dir -ErrorAction SilentlyContinue
  Remove-Item -Force $Shortcut -ErrorAction SilentlyContinue
  if (-not (Get-ChildItem (Split-Path $Shortcut) -ErrorAction SilentlyContinue)) { Remove-Item (Split-Path $Shortcut) -ErrorAction SilentlyContinue }
  Ok 'removed'
  try { Stop-Transcript | Out-Null } catch { }
  exit 0
}

# ── 1. this computer ───────────────────────────────────────────────────────────────────────────
Step 'Checking this computer'
$os = Get-CimInstance Win32_OperatingSystem
$build = [int]$os.BuildNumber
if (-not [Environment]::Is64BitOperatingSystem) { Fail 'A 64-bit Windows is required.' }
if ($build -lt 19041) { Fail "Windows 10 version 2004 (build 19041) or newer is required; this is build $build. Run Windows Update and try again." }
Ok "$($os.Caption) (build $build)"

$memGb = [math]::Round($os.TotalVisibleMemorySize / 1MB, 1)
if ($memGb -lt 8) { Warn "$memGb GB of memory: 8 GB or more is recommended for Docker." } else { Ok "$memGb GB memory" }

$sysDrive = Get-PSDrive -Name ($env:SystemDrive.TrimEnd(':'))
$freeGb = [math]::Round($sysDrive.Free / 1GB, 1)
if ($freeGb -lt 10) { Fail "Only $freeGb GB free on $($env:SystemDrive). At least 10 GB is needed for Docker and the simulator." }
Ok "$freeGb GB free on $($env:SystemDrive)"

# ── 2. docker ──────────────────────────────────────────────────────────────────────────────────
Step 'Checking Docker'
if (Test-DockerEngine) {
  Ok ("Docker engine " + (& docker version --format '{{.Server.Version}}'))
} elseif ((Test-DockerCli) -and (Test-Path $DockerDesktopExe)) {
  Say '    Docker Desktop is installed but not running. Starting it...'
  Start-Process $DockerDesktopExe
  if (-not (Wait-DockerEngine)) { Fail 'Docker Desktop did not start. Open Docker Desktop from the Start menu, wait until it says "Engine running", then run this installer again.' }
  Ok 'Docker Desktop running'
} elseif (Test-DockerCli) {
  Fail 'A Docker command is installed but its engine is not running. Start your Docker engine (Docker Desktop, Rancher Desktop, Podman...) and run this installer again.'
} else {
  Say '    Docker is not installed. The simulator runs in Docker, so this installer can install Docker Desktop for you.'
  Say ''
  Say '    Docker Desktop is free for personal use, education, open-source projects and small businesses'
  Say '    (fewer than 250 employees AND less than USD 10 million annual revenue). Larger organizations need a'
  Say '    paid Docker subscription: https://www.docker.com/pricing/  Terms: https://docs.docker.com/subscription/desktop-license/'
  Say ''
  if (-not (Ask 'Install Docker Desktop and accept its license terms?')) { Fail 'Docker is required. Install Docker Desktop (or another Docker engine) and run this installer again.' }

  # virtualization (Docker runs a small Linux VM)
  $cs = Get-CimInstance Win32_ComputerSystem
  $cpu = Get-CimInstance Win32_Processor | Select-Object -First 1
  if (-not $cs.HypervisorPresent -and -not $cpu.VirtualizationFirmwareEnabled) {
    Fail 'Hardware virtualization is turned off. Turn on "Intel VT-x" / "AMD-V" (SVM) in this computer''s BIOS/UEFI settings, then run this installer again.'
  }
  Ok 'virtualization available'

  # WSL 2 (Docker Desktop's engine runs in it)
  $null = & wsl.exe --status 2>$null
  if ($LASTEXITCODE -ne 0) {
    Say '    Installing WSL 2 (Windows Subsystem for Linux). Windows will ask for permission.'
    $p = Start-Process wsl.exe -ArgumentList '--install', '--no-distribution' -Verb RunAs -Wait -PassThru
    if ($p.ExitCode -ne 0) { Fail "Installing WSL failed (exit $($p.ExitCode)). Run 'wsl --install' in an administrator PowerShell, restart, and run this installer again." }
    $restart = $true
  } else { Ok 'WSL available'; $restart = $false }

  $arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'amd64' }
  $exe = Join-Path $env:TEMP 'DockerDesktopInstaller.exe'
  Say '    Downloading Docker Desktop (about 600 MB)...'
  Invoke-WebRequest -UseBasicParsing -Uri "https://desktop.docker.com/win/main/$arch/Docker%20Desktop%20Installer.exe" -OutFile $exe
  Say '    Installing Docker Desktop. Windows will ask for permission; this takes a few minutes.'
  $p = Start-Process $exe -ArgumentList 'install', '--quiet', '--accept-license', '--backend=wsl-2' -Verb RunAs -Wait -PassThru
  Remove-Item $exe -Force -ErrorAction SilentlyContinue
  if ($p.ExitCode -ne 0) { Fail "The Docker Desktop installer stopped (exit $($p.ExitCode)). Install it from https://www.docker.com/products/docker-desktop/ and run this installer again." }
  Ok 'Docker Desktop installed'

  if ($restart) {
    # continue after the restart, by itself
    $self = $MyInvocation.MyCommand.Path
    $cmd = if ($self) { "powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$self`" -Sim $Sim" }
           else { "powershell.exe -NoProfile -ExecutionPolicy Bypass -Command `"& ([scriptblock]::Create((irm '$BaseUrl/install.ps1'))) -Sim $Sim`"" }
    Set-ItemProperty -Path $ResumeKey -Name $ResumeName -Value $cmd
    Say ''
    Warn 'Windows needs a restart to finish installing WSL. The installer continues by itself after you sign in again.'
    if (Ask 'Restart now?') { Restart-Computer -Force }
    try { Stop-Transcript | Out-Null } catch { }
    exit 0
  }

  Add-DockerPath
  Start-Process $DockerDesktopExe
  if (-not (Wait-DockerEngine 420)) { Fail 'Docker Desktop was installed but has not started yet. Open Docker Desktop, wait for "Engine running", then run this installer again.' }
  Ok 'Docker Desktop running'
}
Remove-ItemProperty -Path $ResumeKey -Name $ResumeName -ErrorAction SilentlyContinue

$null = & docker compose version 2>$null
if ($LASTEXITCODE -ne 0) { Fail 'Docker Compose v2 ("docker compose") is missing. Update Docker and run this installer again.' }
$osType = & docker info --format '{{.OSType}}' 2>$null
if ($osType -ne 'linux') { Fail 'Docker is in Windows-containers mode. Right-click the Docker icon, choose "Switch to Linux containers...", and run this installer again.' }

# ── 3. ports ───────────────────────────────────────────────────────────────────────────────────
Step 'Checking ports'
$mine = @(& docker ps -q --filter "label=com.docker.compose.project=$Project")
$busy = @()
foreach ($port in $Info.Ports) {
  $l = Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue
  if ($l -and $mine.Count -eq 0) { $busy += $port }
}
if ($busy.Count) { Fail ("Port(s) $($busy -join ', ') are already in use on this computer. Stop whatever uses them (another simulator or gateway?) and run this installer again.") }
Ok ("free: " + ($Info.Ports -join ', '))

# ── 4. files ───────────────────────────────────────────────────────────────────────────────────
Step 'Getting the simulator'
New-Item -ItemType Directory -Force -Path $Dir | Out-Null
$compose = Join-Path $Dir 'docker-compose.yml'
if ($ComposeFile) { Copy-Item -Force $ComposeFile $compose }
else {
  try { Invoke-WebRequest -UseBasicParsing -Uri "$BaseUrl/$Sim.compose.yml" -OutFile $compose }
  catch { Fail "Could not download $BaseUrl/$Sim.compose.yml : $($_.Exception.Message). Check the internet connection (and proxy) and try again." }
}
Ok $compose

# the network every simulator and gateway shares (fixed addresses the Fuuz packages use)
$null = & docker network inspect plant-floor 2>$null
if ($LASTEXITCODE -ne 0) {
  & docker network create --subnet 172.30.0.0/24 plant-floor | Out-Null
  if ($LASTEXITCODE -ne 0) { Fail 'Could not create the Docker network plant-floor (172.30.0.0/24). Another network may use that range: docker network ls' }
  Ok 'network plant-floor created'
} else { Ok 'network plant-floor' }

# ── 5. start ───────────────────────────────────────────────────────────────────────────────────
Step 'Starting the simulator and its gateway (the first time downloads about 1 GB)'
try { Invoke-Compose @('up', '-d', '--remove-orphans') } catch { Fail $_.Exception.Message }

Write-Host -NoNewline '    waiting for the simulator'
$up = $false
for ($i = 0; $i -lt 60; $i++) {
  try { $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 3 -Uri "http://localhost:$($Info.Ui)/api/health"; if ($r.StatusCode -eq 200) { $up = $true; break } } catch { }
  Write-Host -NoNewline '.'
  Start-Sleep -Seconds 2
}
Write-Host ''
if (-not $up) { Fail "The simulator did not answer on port $($Info.Ui). See: docker compose -p $Project logs" }
Ok 'simulator running'

# ── 6. shortcut ────────────────────────────────────────────────────────────────────────────────
New-Item -ItemType Directory -Force -Path (Split-Path $Shortcut) | Out-Null
Set-Content -Path $Shortcut -Value "[InternetShortcut]`r`nURL=$Url`r`n" -Encoding ASCII
Ok "Start menu: Fuuz Simulators > $($Info.Title)"

Write-Host ''
Write-Host '  Installed. Next: connect it to Fuuz. Your browser opens the steps at' -ForegroundColor Green
Write-Host "  $Url" -ForegroundColor Green
Write-Host ''
Write-Host "  Stop it:    docker compose -p $Project stop" -ForegroundColor DarkGray
Write-Host "  Remove it:  run this installer with -Uninstall" -ForegroundColor DarkGray
if (-not $NoBrowser) { Start-Process $Url }
try { Stop-Transcript | Out-Null } catch { }
