<#
  Fuuz equipment simulator installer for Windows 10 / 11.

  Installs simulators in Docker, all sharing one Fuuz device gateway (sims-gateway), then opens the
  simulator's "Connect to Fuuz" page in the browser. Safe to run again: it picks up where it left off
  (after a restart, for example) and updates an installed simulator to the current images.

    install.ps1 -Sim enip-logix                 install (or update) the ControlLogix simulator (and the gateway, the first time)
    install.ps1 -Sim all                        install (or update) every simulator, one after the other (16 GB memory recommended)
    install.ps1 -Sim opcua-mes,enip-logix       install (or update) several simulators
    install.ps1 -Bundle bootcamp-301            install (or update) a ready-made set of simulators (-List shows the bundles)
    install.ps1                                 asks which simulators or bundle to install, from a list
    install.ps1 -Sim panel                      install (or repair) only the launch panel (http://localhost:7990): every
                                                simulator of the release, live, with Install, Remove and Update buttons
    install.ps1 -Sim enip-logix -Reset          put the simulator back to its first-start settings (the gateway stays paired)
    install.ps1 -Sim historian -WipeData        delete the data a simulator's database holds (it starts again empty; settings kept)
    install.ps1 -Sim enip-logix -Uninstall      stop and remove it (keeps its settings unless -RemoveData)
    install.ps1 -Sim all -Uninstall -RemoveData -RemoveImages
                                                remove every simulator and the gateway, their data and their images (start over)
    install.ps1 -Sim gateway                    install (or repair) only the shared gateway
    install.ps1 -UpdateGateway                  pull the latest Fuuz gateway (it never updates itself in Docker)
    install.ps1 -Status                         what is installed and running
    install.ps1 -List                           the simulators you can install
    install.ps1 -Sim enip-logix -Port 8080      the launch panel's port (default 7990, asked the first time): the one web port
                                                every simulator's page is reachable on (http://localhost:<port>/probe/<UI port>/)
    install.ps1 -RemoteAccess                   open the simulators, the gateway and the panel to other computers (a Fuuz
                                                gateway or OPC UA client on another machine, an instructor's browser, Tailscale)
    install.ps1 -LocalOnly                      back to this computer only (the default)
    (-Port, -RemoteAccess and -LocalOnly are remembered for later runs and the launch panel's installs; alone, the last
    two re-apply every installed simulator)

  Network: everything publishes its ports on this computer's loopback (127.0.0.1) only. A Fuuz gateway installed here
  (the shared sims-gateway) reaches the simulators over the Docker network plant-floor at their usual addresses and
  ports, and browsers and tools on this computer use localhost. Other computers reach nothing until -RemoteAccess.

  -Sim also takes 'all': every simulator when installing, every installed simulator with -Reset, -WipeData and -Uninstall. -RemoveImages also frees the disk
  space of the images (several GB with many simulators). Resetting or removing the gateway's data unpairs it.

  One-liner (what the Fuuz Marketplace shows), from a normal PowerShell window:
    & ([scriptblock]::Create((irm https://github.com/Fuuz-Deployment/factory-simulation-suite/releases/latest/download/install.ps1))) -Sim enip-logix

  What it does, in order: checks Windows, virtualization, memory, disk and ports; installs WSL 2 and
  Docker Desktop only if no Docker engine is found (asks first; may need one restart, after which it
  continues by itself); starts the shared gateway (%LOCALAPPDATA%\FuuzSims\gateway) if it is not running;
  downloads the simulator's compose file to %LOCALAPPDATA%\FuuzSims\<sim>; starts the simulator; adds
  Start menu shortcuts (and, if you say yes the first time, desktop shortcuts to the launch panel, the gateway and its console);
  opens http://localhost:<port>/#connect.
  A log is written to %LOCALAPPDATA%\FuuzSims\install.log.
#>
[CmdletBinding()]
param(
  [string[]]$Sim,                  # one or more simulators: -Sim a,b (an array at a PowerShell prompt) or -Sim "a,b"
  [string[]]$Bundle,                 # one or more bundles (comma-separated), from the release's catalog.json
  [switch]$NoPanel,                # do not install the launch panel
  [switch]$Uninstall,
  [switch]$RemoveData,
  [switch]$RemoveImages,
  [switch]$Reset,
  [switch]$WipeData,               # empty the simulator's database volumes (compose label fuuz.sims.database-volumes)
  [switch]$UpdateGateway,
  [switch]$Status,
  [switch]$List,
  [switch]$Yes,                    # do not ask (unattended); Docker Desktop's license is still shown
  [switch]$NoBrowser,
  [int]$Port,                      # the launch panel's port (remembered)
  [switch]$RemoteAccess,           # publish every port on all interfaces (SIMS_BIND=0.0.0.0, remembered)
  [switch]$LocalOnly,              # publish on this computer only again (SIMS_BIND=127.0.0.1, the default)
  [switch]$DesktopShortcuts,       # add desktop shortcuts to the launch panel, the gateway and its console (asked the first time; remembered)
  [switch]$NoDesktopShortcuts,     # remove them, and don't add them again (remembered)
  [string]$BaseUrl = 'https://github.com/Fuuz-Deployment/factory-simulation-suite/releases/latest/download',
  [string]$ComposeFile,            # use a local simulator compose file instead of downloading one (testing)
  [string]$GatewayComposeFile,     # use a local gateway compose file instead of downloading one (testing)
  [string]$BrokerComposeFile,      # use a local broker compose file instead of downloading one (testing)
  [string]$PanelComposeFile        # use a local launch panel compose file instead of downloading one (testing)
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

# Run as a scriptblock (the one-liner), `exit` would close the user's own PowerShell window, and with it the output. So the
# one-liner runs this script again as a file in a child PowerShell, in the same window, and returns its exit code.
if (-not $PSCommandPath -and -not $env:FUUZ_SIMS_CHILD) {
  $tmp = Join-Path $env:TEMP 'FuuzSims-install.ps1'
  Set-Content -Path $tmp -Value $MyInvocation.MyCommand.ScriptBlock.ToString() -Encoding UTF8
  $pass = @()
  foreach ($k in $PSBoundParameters.Keys) {
    $v = $PSBoundParameters[$k]
    if ($v -is [System.Management.Automation.SwitchParameter]) { if ($v) { $pass += "-$k" } } else { $pass += "-$k"; $pass += (@($v) -join ',') }   # a list (-Sim a,b) goes on as "a,b"
  }
  $env:FUUZ_SIMS_CHILD = '1'
  try { & (Get-Process -Id $PID).Path -NoProfile -ExecutionPolicy Bypass -File $tmp @pass } finally { Remove-Item Env:FUUZ_SIMS_CHILD -ErrorAction SilentlyContinue }
  $global:LASTEXITCODE = $LASTEXITCODE
  return
}
# -Sim a,b typed at a PowerShell prompt is an array (Windows PowerShell refuses to bind one to a [string] parameter);
# -File and the .cmd launchers pass the text "a,b". Either way the rest of the script works with one comma-separated
# string, so both parameters are re-declared as [string] here. The same for -Bundle.
[string]$Sim = (@((@($Sim) -join ',').ToLower() -split '[,\s]+' | Where-Object { $_ }) -join ',')
[string]$Bundle = (@((@($Bundle) -join ',') -split '[,\s]+' | Where-Object { $_ }) -join ',')

# ── the simulators ─────────────────────────────────────────────────────────────────────────────
# ui: the simulator UI port (the Connect page); ports: every host port the compose publishes;
# short: the name in its Windows launcher, Install-<short>.cmd
$Sims = [ordered]@{
  'ai-datacenter' = @{ Title = 'AI data center (GB200 NVL72 pod)'; Ui = 7081; Ports = @(7081, 5581, 9481, 9491, 8481, 6881); Short = 'AIDataCenter' }
  'bms-building' = @{ Title = 'Building management system (Modbus TCP + OPC UA)'; Ui = 7111; Ports = @(7111, 5611, 4911); Short = 'BMS' }
  'coil-line' = @{ Title = 'Steel coil processing line (OPC UA)'; Ui = 7131; Ports = @(7131, 4850, 4851); Short = 'CoilLine' }
  'ecoat-line' = @{ Title = 'E-coat paint line (OPC UA)'; Ui = 7132; Ports = @(7132, 4870); Short = 'EcoatLine' }
  'enip-cheese' = @{ Title = 'Cheese plant (ControlLogix EtherNet/IP)'; Ui = 7092; Ports = @(7092, 44892); Short = 'CheesePlant' }
  'enip-logix' = @{ Title = 'Allen-Bradley ControlLogix (EtherNet/IP)'; Ui = 7031; Ports = @(7031, 7032, 44818, 44819); Short = 'ControlLogix' }
  'historian' = @{ Title = 'Plant historian (QuestDB)'; Ui = 9124; Ports = @(9124, 8824, 9224, 7124, 7127); Short = 'Historian'; Health = '/'; Open = '/' }
  'i3x-packaging' = @{ Title = 'i3X packaging line (CESMII i3X)'; Ui = 7071; Ports = @(7071, 8071); Short = 'i3XPackaging' }
  'modbus-distillery' = @{ Title = 'Bourbon distillery (Modbus TCP)'; Ui = 7093; Ports = @(7093, 5593); Short = 'Distillery' }
  'modbus-energy' = @{ Title = 'Energy meters and drive (Modbus TCP)'; Ui = 7065; Ports = @(7065, 5565, 7066, 5566); Short = 'Energy' }
  'modbus-fanuc-robot' = @{ Title = 'FANUC robot (Modbus TCP)'; Ui = 7061; Ports = @(7061, 5502); Short = 'FanucRobot' }
  'mqtt-amr-fleet' = @{ Title = 'AMR fleet (VDA 5050 over MQTT)'; Ui = 7053; Ports = @(7053, 8053); Short = 'AMRFleet'; Needs = @('broker') }
  'mqtt-auto-plant' = @{ Title = 'Automotive assembly plant (MQTT)'; Ui = 7094; Ports = @(1885, 7094); Short = 'AutoPlant' }
  'mqtt-factory' = @{ Title = 'MQTT factory (Sparkplug B, UNS)'; Ui = 7051; Ports = @(7051); Short = 'MqttFactory'; Needs = @('broker') }
  'mtconnect-cnc' = @{ Title = 'CNC machines (MTConnect)'; Ui = 7021; Ports = @(7021, 5021, 7022, 5022, 7023, 5023, 7024, 5024); Short = 'MTConnectCNC' }
  'omron-nx' = @{ Title = 'Omron NX / NJ / CP2E (OPC UA + Modbus TCP)'; Ui = 7045; Ports = @(7045, 5545, 4945, 7046, 5546); Short = 'Omron' }
  'opcua-aerospace' = @{ Title = 'Aerostructures plant (OPC UA)'; Ui = 7091; Ports = @(7091, 4891); Short = 'Aerospace' }
  'opcua-food-plant' = @{ Title = 'Food plant (OPC UA)'; Ui = 7011; Ports = @(7011, 4841); Short = 'FoodPlant' }
  'opcua-mes' = @{ Title = 'MES (OPC UA)'; Ui = 7012; Ports = @(7012, 4842); Short = 'MES' }
  'openprotocol-torque' = @{ Title = 'Torque controller (Open Protocol)'; Ui = 7101; Ports = @(7101, 4545); Short = 'Torque' }
  's7-siemens' = @{ Title = 'Siemens S7 PLCs (S7comm + OPC UA)'; Ui = 7041; Ports = @(7041, 102, 4941, 7042, 10242, 4942); Short = 'SiemensS7' }
  'sap-ecc' = @{ Title = 'SAP ECC 6.0'; Ui = 7121; Ports = @(7121, 8121, 3321); Short = 'SAPECC' }
  'sap-odata-mock' = @{ Title = 'SAP Gateway OData (production orders)'; Ui = 8122; Ports = @(8122); Short = 'SAPOData'; Health = '/health'; Open = '/sap/opu/odata/sap/ZPP_PRODORD_SRV/$metadata' }
  'sap-s4hana' = @{ Title = 'SAP S/4HANA'; Ui = 7123; Ports = @(7123, 8123); Short = 'SAPS4HANA' }
  'zpl-printer' = @{ Title = 'ZPL label printer'; Ui = 7126; Ports = @(7126, 9126); Short = 'ZPLPrinter' }
}

# ── the shared gateway (gateway.compose.yml): the Fuuz device gateway, its console and its proxy ──
$GatewayPort = if ($env:GATEWAY_PORT) { [int]$env:GATEWAY_PORT } else { 5990 }
$ConsolePort = if ($env:CONSOLE_PORT) { [int]$env:CONSOLE_PORT } else { 4860 }
$Gw = @{ Title = 'Fuuz sims gateway'; Project = 'fuuz-sims-gateway'; Ports = @($GatewayPort, $ConsolePort)
         Url = "http://localhost:$GatewayPort"; Console = "http://localhost:$ConsolePort/ui" }
# the shared MQTT broker (broker.compose.yml), started with the first simulator that needs it (Needs = 'broker')
$Broker = @{ Title = 'Plant-floor MQTT broker'; Project = 'fuuz-sims-broker'; Ports = @(1883, 9001) }

# the launch panel (panel.compose.yml): installed with the first simulator; installs, removes and updates them later
$PanelPortFromEnv = $env:PANEL_PORT    # set in the environment: wins over the saved one
$PanelPort = if ($env:PANEL_PORT) { [int]$env:PANEL_PORT } else { 7990 }
$Panel = @{ Title = 'Simulator launch panel'; Project = 'fuuz-sims-panel'; Ports = @($PanelPort); Url = "http://localhost:$PanelPort/#/launch"; Health = "http://localhost:$PanelPort/health" }

# The release's simulators and bundles (catalog.json, made from each simulator's descriptor): a simulator added to the
# release installs without a new installer. The table above is the fallback when the release can't be read.
$Bundles = [ordered]@{}
if (-not $ComposeFile -and -not $Status) {
  try {
    $cat = Invoke-RestMethod -UseBasicParsing -TimeoutSec 20 -Uri "$BaseUrl/catalog.json"
    if (@($cat.sims).Count) {
      $fromRelease = [ordered]@{}
      foreach ($c in @($cat.sims)) {
        if ("$($c.id)" -notmatch '^[a-z0-9]+(-[a-z0-9]+)*$') { continue }
        $e = @{ Title = "$($c.title)"; Ui = [int]$c.ui; Ports = @($c.ports | ForEach-Object { [int]$_ }); Short = "$($c.short)" }
        if (@($c.needs).Count) { $e.Needs = @($c.needs | ForEach-Object { "$_" }) }
        if ($c.health) { $e.Health = "$($c.health)"; $e.Open = "$($c.open)" }
        $fromRelease[$c.id] = $e
      }
      $Sims = $fromRelease
    }
    foreach ($b in @($cat.bundles)) { if ($b.id) { $Bundles["$($b.id)"] = @{ Title = "$($b.title)"; Description = "$($b.description)"; Sims = @($b.sims | ForEach-Object { "$_" }) } } }
  } catch { }
}

# The Fuuz Marketplace's approved simulators (SIMS_MARKETPLACE, default https://marketplace.fuuz.com; empty = off). Each
# lives in its own repo (Fuuz-Deployment/factory-sim-<name>, also its listing id); the listing's latest approved tag is
# the version, and that release's sim.json (made by the SDK's fuuz-sim-build) describes it. An approved simulator
# replaces the release table's entry of the same id; its compose file comes from its own release, checked against the
# SHA-256 in its sim.json (the compose pins its image by digest). sim.json's commit must be the one the listing's record
# says Fuuz approved for that version, so a release changed after approval is skipped. Bundles follow what each
# simulator's sim.json names.
$Market = if ($null -ne $env:SIMS_MARKETPLACE) { $env:SIMS_MARKETPLACE } else { 'https://marketplace.fuuz.com' }
$MarketOwner = if ($env:SIMS_MARKET_OWNER) { $env:SIMS_MARKET_OWNER } else { 'Fuuz-Deployment' }
if ($Market -and -not $ComposeFile -and -not $Status) {
  try {
    $listings = Invoke-RestMethod -UseBasicParsing -TimeoutSec 20 -Uri "$($Market.TrimEnd('/'))/api/listings"
    foreach ($l in @($listings.listings)) {
      $lid = "$($l.id)"; $tag = "$($l.latest.tag)"
      if ($lid -notmatch '^factory-sim-[a-z0-9]+(-[a-z0-9]+)*$') { continue }
      if ($tag -notmatch '^v(\d+\.\d+\.\d+)$') { continue }
      $ver = $Matches[1]
      $base = "https://github.com/$MarketOwner/$lid/releases/download/$tag"
      try { $s = Invoke-RestMethod -UseBasicParsing -TimeoutSec 20 -Uri "$base/sim.json" } catch { continue }   # a package-only release
      $id = "$($s.id)"
      if ($id -notmatch '^[a-z0-9]+(-[a-z0-9]+)*$' -or "$($s.version)" -ne $ver -or "$($s.compose.file)" -ne "$id.compose.yml" -or "$($s.compose.sha256)" -notmatch '^[0-9a-fA-F]{64}$') { continue }
      $approved = $null
      try { $rec = Invoke-RestMethod -UseBasicParsing -TimeoutSec 20 -Uri "$($Market.TrimEnd('/'))/api/listings/$lid"; $recv = if ($rec.listing) { $rec.listing.versions } else { $rec.versions }; $approved = @($recv | Where-Object { "$($_.tag)" -eq $tag })[0].commit } catch { }
      if ("$($s.commit)" -notmatch '^[0-9a-f]{40}$' -or "$($s.commit)" -cne "$approved") {
        Write-Host "    [!]  $lid ${tag}: its release is not the commit Fuuz approved, so it is skipped" -ForegroundColor Yellow; continue
      }
      $e = @{ Title = "$($s.title)"; Ui = [int]$s.ui; Ports = @($s.ports | ForEach-Object { [int]$_ }); Short = "$($s.short)"; Base = $base; Sha = "$($s.compose.sha256)".ToLower() }
      if (@($s.needs).Count) { $e.Needs = @($s.needs | ForEach-Object { "$_" }) }
      if ($s.health) { $e.Health = "$($s.health)"; $e.Open = "$($s.open)" }
      $Sims[$id] = $e
      $named = @($s.bundles | ForEach-Object { "$_" })
      foreach ($b in @($Bundles.Keys)) {
        $list = @($Bundles[$b].Sims | Where-Object { $_ -ne $id })
        if ($named -contains $b) { $list += $id }
        $Bundles[$b].Sims = $list
      }
    }
  } catch { }
}

$Root = Join-Path $env:LOCALAPPDATA 'FuuzSims'
$Log = Join-Path $Root 'install.log'

# ── this computer's choices, kept between runs (settings.env): the panel's port and where ports are published ──────
$Settings = Join-Path $Root 'settings.env'
$FirstRun = -not (Test-Path $Settings)
function Get-Saved([string]$k) {
  if (-not (Test-Path $Settings)) { return $null }
  $l = @(Get-Content $Settings | Where-Object { $_ -match "^$k=([0-9.]+)\s*$" } | Select-Object -Last 1)
  if ($l.Count -and $l[0] -match "^$k=([0-9.]+)") { return $Matches[1] } else { return $null }
}
if ($Port) { $PanelPort = $Port } elseif (-not $PanelPortFromEnv -and (Get-Saved 'PANEL_PORT')) { $PanelPort = [int](Get-Saved 'PANEL_PORT') }
if ($PanelPort -lt 1024 -or $PanelPort -gt 65535) { Write-Host "    -Port: a port number from 1024 to 65535, not $PanelPort" -ForegroundColor Red; exit 2 }
$SimsBind = if ($RemoteAccess) { '0.0.0.0' } elseif ($LocalOnly) { '127.0.0.1' } elseif ($env:SIMS_BIND) { $env:SIMS_BIND } elseif (Get-Saved 'SIMS_BIND') { Get-Saved 'SIMS_BIND' } else { '127.0.0.1' }
if ($SimsBind -notmatch '^\d{1,3}(\.\d{1,3}){3}$') { Write-Host "    SIMS_BIND must be an IPv4 address (127.0.0.1, or 0.0.0.0 for every interface), not '$SimsBind'" -ForegroundColor Red; exit 2 }
function Set-PanelPort([int]$n) {
  $script:PanelPort = $n
  $script:Panel = @{ Title = 'Simulator launch panel'; Project = 'fuuz-sims-panel'; Ports = @($n); Url = "http://localhost:$n/#/launch"; Health = "http://localhost:$n/health" }
  $env:PANEL_PORT = "$n"
}
Set-PanelPort $PanelPort
$env:SIMS_BIND = $SimsBind             # docker compose reads both (every compose: ${SIMS_BIND:-127.0.0.1}; the panel: ${PANEL_PORT})
# desktop shortcuts: '1' add, '0' none, $null not asked yet
$DesktopChoice = if ($DesktopShortcuts) { '1' } elseif ($NoDesktopShortcuts) { '0' } else { Get-Saved 'DESKTOP_SHORTCUTS' }
function Save-Settings {
  New-Item -ItemType Directory -Force -Path $Root | Out-Null
  $lines = @('# written by install.ps1: -Port, -RemoteAccess / -LocalOnly, -DesktopShortcuts', "PANEL_PORT=$PanelPort", "SIMS_BIND=$($env:SIMS_BIND)")
  if ($DesktopChoice) { $lines += "DESKTOP_SHORTCUTS=$DesktopChoice" }
  Set-Content -Path $Settings -Encoding ASCII -Value $lines
}
function Show-Access {
  if ($env:SIMS_BIND -eq '127.0.0.1') { Say '    Network: this computer only (127.0.0.1). -RemoteAccess opens the simulators to other computers.' }
  else {
    Warn "Network: remote access is on: the simulators, the gateway and the panel answer other computers on $($env:SIMS_BIND) (-LocalOnly closes them)."
    Warn 'Anyone who reaches this computer can then change the simulators. The panel answers other computers only with PANEL_ALLOWED_HOSTS and PANEL_TOKEN set.'
    # a Docker engine of its own inside WSL (DOCKER_HOST=tcp://…), not Docker Desktop: its ports reach Windows' localhost
    # only, behind WSL's NAT, so other computers get nothing on this computer's LAN or Tailscale address
    if ("$env:DOCKER_HOST" -like 'tcp://*') {
      Warn "Docker is reached at $env:DOCKER_HOST. If that is an engine inside WSL rather than Docker Desktop, other computers reach the ports only through WSL mirrored networking (networkingMode=mirrored in .wslconfig) or a port proxy per port (netsh interface portproxy, as administrator)."
    }
  }
}
$ResumeKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\RunOnce'
$ResumeName = 'FuuzSimsInstall'
$Menu = Join-Path ([Environment]::GetFolderPath('Programs')) 'Factory Simulation Suite'
$OldMenu = Join-Path ([Environment]::GetFolderPath('Programs')) 'Fuuz Simulators'   # before release 0.3.4; it held only these shortcuts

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
function Done { try { Stop-Transcript | Out-Null } catch { }; exit 0 }
# run a native command with its error output hidden. Windows PowerShell 5.1 turns redirected error output into a
# terminating error under $ErrorActionPreference = 'Stop', so it is relaxed for the call; $LASTEXITCODE is kept.
function Quiet {
  $eap = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  try { $exe, $rest = $args; & $exe @rest 2>$null } finally { $ErrorActionPreference = $eap }
}

if ($List) {
  Say '  Simulators:'
  foreach ($k in $Sims.Keys) { Say ("    {0,-20} {1}" -f $k, $Sims[$k].Title) }
  if ($Bundles.Count) { Say '  Bundles (-Bundle <id>):'; foreach ($k in $Bundles.Keys) { Say ("    {0,-20} {1}: {2}" -f $k, $Bundles[$k].Title, ($Bundles[$k].Sims -join ', ')) } }
  Say ("  {0,-22} {1} (installed with the first simulator)" -f 'gateway', $Gw.Title)
  Say ("  {0,-22} {1}, {2} (installed with the first simulator)" -f 'panel', $Panel.Title, $Panel.Url)
  exit 0
}
# no simulator named: ask, from a numbered list of the bundles and the simulators
function Select-Sims {
  if ($Yes) { Say 'Which simulators? -Sim <name>[,<name>], -Sim all, or -Bundle <bundle>. -List shows them.'; exit 2 }
  $bids = @($Bundles.Keys); $ids = @($Sims.Keys)
  Write-Host ''; Write-Host '  Install which simulators?' -ForegroundColor White
  if ($bids.Count) {
    Write-Host ''; Write-Host '  Bundles'
    for ($i = 0; $i -lt $bids.Count; $i++) { $b = $Bundles[$bids[$i]]; Say ("   b{0,-3} {1,-36} {2} simulators: {3}" -f ($i + 1), $b.Title, $b.Sims.Count, ($b.Sims -join ', ')) }
  }
  Write-Host ''; Write-Host '  Simulators'
  for ($i = 0; $i -lt $ids.Count; $i++) { Say ("   {0,-4} {1,-20} {2}" -f ($i + 1), $ids[$i], $Sims[$ids[$i]].Title) }
  Write-Host ''
  $a = Read-Host '    Numbers (e.g. 1 4 7), a bundle (b1), names, or all'
  $out = @()
  foreach ($w in @("$a" -split '[,\s]+' | Where-Object { $_ })) {
    $n = 0
    if ($w -eq 'all') { return 'all' }
    elseif ($w -match '^b(\d+)$' -and [int]$Matches[1] -ge 1 -and [int]$Matches[1] -le $bids.Count) { $out += $Bundles[$bids[[int]$Matches[1] - 1]].Sims }
    elseif ([int]::TryParse($w, [ref]$n) -and $n -ge 1 -and $n -le $ids.Count) { $out += $ids[$n - 1] }
    elseif ($Sims.Contains($w)) { $out += $w }
    elseif ($Bundles.Contains($w)) { $out += $Bundles[$w].Sims }
    else { Say "Unknown: $w. -List shows them."; exit 2 }
  }
  if (-not $out.Count) { Say 'Nothing picked.'; exit 2 }
  return (@($out | Select-Object -Unique) -join ',')
}
$Action = if ($UpdateGateway) { 'update-gateway' } elseif ($Status) { 'status' } elseif ($Uninstall) { 'uninstall' } elseif ($Reset) { 'reset' } elseif ($WipeData) { 'wipe-data' } else { 'install' }
# -RemoteAccess / -LocalOnly / -Port with nothing to install: apply them to what is installed
if ($Action -eq 'install' -and -not $Sim -and -not $Bundle -and ($RemoteAccess -or $LocalOnly -or $Port -or $DesktopShortcuts -or $NoDesktopShortcuts)) { $Action = 'access' }
if ($Action -eq 'install' -and $Bundle) {
  foreach ($b in @($Bundle -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ })) {
    if (-not $Bundles.Contains($b)) { $why = if (-not $Bundles.Count) { " This release lists no bundles (could not read $BaseUrl/catalog.json)." } else { '' }; Say "Unknown bundle '$b'.$why -List shows them."; exit 2 }
    $Sim = (@(@($Sim -split ',' | Where-Object { $_ }) + $Bundles[$b].Sims) -join ',')
  }
}
if ($Action -eq 'install' -and -not $Sim) { $Sim = Select-Sims }
if ($Action -in 'install', 'uninstall', 'reset', 'wipe-data') {
  if (-not $Sim) { Say 'Which simulator? Run with -Sim <name>. -List shows them.'; exit 2 }
  if ($Action -eq 'wipe-data' -and $Sim -in 'gateway', 'broker', 'panel') { Say "-WipeData is for a simulator (or all). The gateway's queue is in its console: $Sim keeps no database."; exit 2 }
  if ($Sim -match ',') {
    # a list holds simulators; an uninstall list may also name the gateway, panel and broker
    $bad = @($Sim -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ -and -not $Sims.Contains($_) -and -not ($Action -eq 'uninstall' -and $_ -in 'gateway', 'panel', 'broker') })
    if ($bad.Count) { Say "Unknown simulator '$($bad -join "', '")'. -List shows them."; exit 2 }
  } else {
    $ok = $Sims.Contains($Sim) -or $Sim -eq 'all' -or $Sim -eq 'gateway' -or $Sim -eq 'panel' -or ($Sim -eq 'broker' -and $Action -ne 'install')
    if (-not $ok) { Say "Unknown simulator '$Sim'. -List shows them."; exit 2 }
  }
}
# the simulators this install run starts: one, a comma-separated list, or all of them
$Targets = @()
if ($Action -eq 'install' -and $Sim -notin 'gateway', 'panel') {
  $Targets = if ($Sim -eq 'all') { @($Sims.Keys) } else { @($Sim -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ } | Select-Object -Unique) }
}
if ($ComposeFile -and $Targets.Count -gt 1) { Say '-ComposeFile is for one simulator.'; exit 2 }

New-Item -ItemType Directory -Force -Path $Root | Out-Null
try { Start-Transcript -Path $Log -Append | Out-Null } catch { }

Write-Host ''
$heading = if ($Sims.Contains($Sim)) { "Fuuz equipment simulator: $($Sims[$Sim].Title)" } elseif ($Targets.Count -gt 1) { "Fuuz equipment simulators: $($Targets.Count) to install" } else { 'Fuuz equipment simulators' }
Write-Host "  $heading" -ForegroundColor White
Write-Host '  ------------------------------------------------------------'

# ── docker helpers ─────────────────────────────────────────────────────────────────────────────
$DockerBin = Join-Path $env:ProgramFiles 'Docker\Docker\resources\bin'
$DockerDesktopExe = Join-Path $env:ProgramFiles 'Docker\Docker\Docker Desktop.exe'
function Add-DockerPath { if ((Test-Path $DockerBin) -and ($env:Path -notlike "*$DockerBin*")) { $env:Path = "$DockerBin;$env:Path" } }
function Test-DockerCli { Add-DockerPath; return [bool](Get-Command docker -ErrorAction SilentlyContinue) }
function Test-DockerEngine {
  if (-not (Test-DockerCli)) { return $false }
  $null = Quiet docker version --format '{{.Server.Version}}'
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
function Need-Docker { if (-not (Test-DockerEngine)) { Fail 'Docker is not running. Start Docker Desktop, wait for "Engine running", and try again.' } }

# a compose project: the gateway, or one simulator
function Get-Project([string]$id) {
  if ($id -eq 'gateway') {
    return @{ Id = 'gateway'; Title = $Gw.Title; Name = $Gw.Project; Dir = (Join-Path $Root 'gateway'); Asset = 'gateway.compose.yml'; Local = $GatewayComposeFile; Ports = $Gw.Ports
              Shortcuts = @(@{ Name = 'Fuuz sims gateway'; Url = $Gw.Url }, @{ Name = 'Fuuz sims gateway console'; Url = $Gw.Console }) }
  }
  if ($id -eq 'panel') {
    return @{ Id = 'panel'; Title = $Panel.Title; Name = $Panel.Project; Dir = (Join-Path $Root 'panel'); Asset = 'panel.compose.yml'; Local = $PanelComposeFile; Ports = $Panel.Ports
              Health = $Panel.Health; Shortcuts = @(@{ Name = 'Factory Simulation Suite launch panel'; Url = $Panel.Url }) }
  }
  if ($id -eq 'broker') {
    return @{ Id = 'broker'; Title = $Broker.Title; Name = $Broker.Project; Dir = (Join-Path $Root 'broker'); Asset = 'broker.compose.yml'; Local = $BrokerComposeFile; Ports = $Broker.Ports; Shortcuts = @() }
  }
  $i = $Sims[$id]
  # Health / Open: for the few without the simulator UI (its Connect to Fuuz page) on Ui
  $health = if ($i.Health) { $i.Health } else { '/api/health' }
  $open = if ($i.Open) { $i.Open } else { '/#connect' }
  # Base / Sha: a marketplace simulator's own release and its compose file's SHA-256 (none for the release's own)
  return @{ Id = $id; Title = $i.Title; Name = "fuuz-sim-$id"; Dir = (Join-Path $Root $id); Asset = "$id.compose.yml"; Local = $ComposeFile; Ports = $i.Ports; Ui = $i.Ui
            Base = $i.Base; Sha = $i.Sha
            Health = "http://localhost:$($i.Ui)$health"; Connect = -not $i.Open; Needs = @($i.Needs | Where-Object { $_ })
            Shortcuts = @(@{ Name = ($i.Title -replace '[\\/:*?"<>|]', '-'); Url = "http://localhost:$($i.Ui)$open" }) }
}
function Get-Shared { return @('broker', 'panel', 'gateway') }       # removed after the simulators, in this order
# the shared projects the installed simulators still need
function Get-Needed { return @(Get-Installed | ForEach-Object { $Sims[$_].Needs } | Where-Object { $_ } | Sort-Object -Unique) }
# start a shared project (the gateway, the broker) unless it is already running
function Start-Shared([string]$id, [string]$what) {
  $sp = Get-Project $id
  if ((Test-Path (Join-Path $sp.Dir 'docker-compose.yml')) -and (Test-Running $sp) -and -not (Test-Stopped $sp)) {
    Step $sp.Title
    # the broker takes the release's compose while it runs (compose recreates it only when that changed); the paired
    # gateway is left alone (-Sim gateway repairs it)
    if ($id -eq 'broker') { Get-Compose $sp; Ensure-Network; Start-Project $sp } else { Ok 'running' }
    return $false
  }
  Step "Starting the $what"
  Test-Ports $sp
  Get-Compose $sp                     # the current stack definition (a failed or older install may have left another)
  Ensure-Network
  Start-Project $sp
  if ($sp.Shortcuts.Count) { Add-Shortcuts $sp }
  return $true
}
function Compose($p, [string[]]$a) {
  & docker compose -p $p.Name -f (Join-Path $p.Dir 'docker-compose.yml') @a | Out-Host    # shown, never a function's result
  if ($LASTEXITCODE -ne 0) { throw "docker compose $($a -join ' ') failed (exit $LASTEXITCODE)" }
}
function Get-Label($p) { "label=com.docker.compose.project=$($p.Name)" }
# a project's volumes: the ones Compose labeled, and any named <project>_<volume> that was made another way (restored
# from a backup, an older Docker), which Compose then uses without labeling
function Get-ProjectVolumes($p) { @(@(& docker volume ls -q --filter (Get-Label $p)) + @(& docker volume ls -q | Where-Object { "$_".StartsWith("$($p.Name)_") }) | Where-Object { $_ } | Sort-Object -Unique) }
function Test-Running($p) { return (@(& docker ps -q --filter (Get-Label $p)).Count -gt 0) }
# a container of the project that is not running (after a Docker restart, say): the stack needs `up` again. A one-off
# container that finished its job (restart "no", exit code 0, such as the gateway's init) does not count: re-applying the
# stack for it would recreate the paired gateway whenever the release's compose file differs from the installed one
function Test-Stopped($p) {
  $ids = @(& docker ps -aq --filter (Get-Label $p) --filter status=exited --filter status=created --filter status=dead)
  if (-not $ids.Count) { return $false }
  $why = @(& docker inspect -f '{{.State.Status}} {{.State.ExitCode}} {{.HostConfig.RestartPolicy.Name}}' @ids)
  return (@($why | Where-Object { $_ -notmatch '^exited 0 (no)?$' }).Count -gt 0)
}
# installed = Docker has containers for it (compose project fuuz-sim-<id>), the same test the launch panel uses. The panel
# keeps its compose files in its own volume, so a folder under $Root says nothing: the panel may have removed the simulator
# since, or installed it without one
function Get-Installed {
  # {{.Labels}}, not {{.Label "…"}}: Windows PowerShell 5.1 drops the inner double quotes when it passes the template to
  # docker (`function "com" not defined`), and the list came back empty
  $projects = @(& docker ps -a --filter 'label=com.docker.compose.project' --format '{{.Labels}}' | ForEach-Object { if ("$_" -match '(?:^|,)com\.docker\.compose\.project=([^,]+)') { $Matches[1] } } | Sort-Object -Unique)
  return @($Sims.Keys | Where-Object { $projects -contains "fuuz-sim-$_" })
}
# what -Sim all -Uninstall removes: the installed simulators, and the ones the launch panel removed earlier (its Remove
# keeps the data) or an older install left a folder or Start menu shortcut for. Their volumes count only with -RemoveData
function Get-Leftover([bool]$data) {
  $installed = @(Get-Installed)
  $vols = @()
  if ($data) { $vols = @(@(& docker volume ls --filter 'label=com.docker.compose.project' --format '{{.Labels}}' | ForEach-Object { if ("$_" -match '(?:^|,)com\.docker\.compose\.project=([^,]+)') { $Matches[1] } }) + @(& docker volume ls -q | ForEach-Object { if ("$_" -match '^(fuuz-sim-[a-z0-9-]+)_') { $Matches[1] } }) | Sort-Object -Unique) }
  return @($Sims.Keys | Where-Object {
    $p = Get-Project $_
    ($installed -contains $_) -or ($vols -contains $p.Name) -or (Test-Path $p.Dir) -or
      @($p.Shortcuts | Where-Object { Test-Path (Join-Path $Menu "$($_.Name).url") }).Count
  })
}
# before acting on an installed simulator: its compose file, from the release when the launch panel installed it
function Use-Installed($p) {
  if (-not @(& docker ps -aq --filter (Get-Label $p)).Count) { Warn "$($p.Id) is not installed"; return $false }
  if (-not (Test-Path (Join-Path $p.Dir 'docker-compose.yml'))) { Get-Compose $p }
  return $true
}
# the image ids a project's containers run, to remove the ones an update or uninstall leaves behind
function Get-ProjectImages($p) {
  $c = @(& docker ps -aq --filter (Get-Label $p))
  if (-not $c.Count) { return @() }
  return @(& docker inspect -f '{{.Image}}' @c | Sort-Object -Unique)    # the image id each container runs, not its tag
}
function Remove-Images([string[]]$ids) {
  $freed = 0
  foreach ($id in ($ids | Sort-Object -Unique)) {
    $size = Quiet docker image inspect -f '{{.Size}}' $id
    $null = Quiet docker image rm $id      # refused while another container still uses it: fine
    if ($LASTEXITCODE -eq 0 -and $size) { $freed += [int64]$size }
  }
  return $freed
}
# the volumes a project keeps database data in: a service names them in its label fuuz.sims.database-volumes
# (comma separated compose volume names), so a simulator added later only needs the label
function Get-DatabaseVolumes($p) {
  $out = @()
  foreach ($c in @(& docker ps -aq --filter (Get-Label $p))) {
    $labels = (& docker inspect -f '{{json .Config.Labels}}' $c) | ConvertFrom-Json
    $v = $labels.'fuuz.sims.database-volumes'
    if ($v) { $out += @($v -split ',' | ForEach-Object { "$($p.Name)_$($_.Trim())" } | Where-Object { $_ -notmatch '_$' }) }
  }
  return @($out | Sort-Object -Unique)
}
# the sign-in a simulator's own page asks for (a database console, say): its compose label fuuz.sims.sign-in
function Get-SignIn($p) {
  $f = Join-Path $p.Dir 'docker-compose.yml'
  if (-not (Test-Path $f)) { return $null }
  $m = Select-String -Path $f -Pattern '^\s*fuuz\.sims\.sign-in:\s*"?([^"]+?)"?\s*$' | Select-Object -First 1
  if ($m) { return $m.Matches[0].Groups[1].Value }
  return $null
}
# bytes in a volume (read through a throwaway busybox, the image the gateway stack already has)
function Get-VolumeSize([string]$v) {
  $k = Quiet docker run --rm -v "$($v):/v:ro" busybox:1.37 du -sk /v
  if ($LASTEXITCODE -eq 0 -and "$k" -match '^(\d+)') { return [int64]$Matches[1] * 1KB }
  return [int64]0
}
function Format-Size([int64]$b) { if ($b -ge 1GB) { '{0:N1} GB' -f ($b / 1GB) } else { '{0:N0} MB' -f ($b / 1MB) } }

# The release's SHA256SUMS, read once: file name -> sha256. A download is checked against it when the release has one;
# a file the list does not name (a local compose file, an older release) is not checked.
$script:Sums = $null
function Get-Sums {
  if ($null -eq $script:Sums) {
    $script:Sums = @{}
    try {
      $t = (Invoke-WebRequest -UseBasicParsing -TimeoutSec 20 -Uri "$BaseUrl/SHA256SUMS").Content
      if ($t -is [byte[]]) { $t = [Text.Encoding]::UTF8.GetString($t) }
      foreach ($l in ($t -split "`n")) { if ($l -match '^([0-9a-fA-F]{64})\s+\*?(\S+)\s*$') { $script:Sums[$Matches[2]] = $Matches[1].ToLower() } }
    } catch { }
  }
  return $script:Sums
}
function Get-Compose($p) {
  New-Item -ItemType Directory -Force -Path $p.Dir | Out-Null
  $compose = Join-Path $p.Dir 'docker-compose.yml'
  if ($p.Local) { Copy-Item -Force $p.Local $compose }
  else {
    $from = if ($p.Base) { $p.Base } else { $BaseUrl }
    try { Invoke-WebRequest -UseBasicParsing -Uri "$from/$($p.Asset)" -OutFile "$compose.download" }
    catch { Remove-Item -Force "$compose.download" -ErrorAction SilentlyContinue; Fail "Could not download $from/$($p.Asset) : $($_.Exception.Message). Check the internet connection (and proxy) and try again." }
    $want = if ($p.Sha) { $p.Sha } else { (Get-Sums)[$p.Asset] }
    if ($want -and (Get-FileHash -Algorithm SHA256 -LiteralPath "$compose.download").Hash.ToLower() -ne $want) {
      Remove-Item -Force "$compose.download" -ErrorAction SilentlyContinue
      Fail "$($p.Asset) does not match the release's checksum (SHA256SUMS): the download was damaged or changed on the way. Nothing was installed from it. Try again, and if it repeats, report it."
    }
    Move-Item -Force "$compose.download" $compose
  }
  Ok $compose
}
function Test-Ports($p) {
  if (Test-Running $p) { Ok ("in use by this install: " + ($p.Ports -join ', ')); return }
  $busy = @($p.Ports | Where-Object { Get-NetTCPConnection -State Listen -LocalPort $_ -ErrorAction SilentlyContinue })
  if ($busy.Count) { Fail ("Port(s) $($busy -join ', ') are already in use on this computer. Stop whatever uses them (an older simulator or gateway?) and run this installer again.") }
  Ok ("free: " + ($p.Ports -join ', '))
}
function Wait-Http([string]$url, [string]$what, [int]$tries = 60) {
  Write-Host -NoNewline "    waiting for $what"
  for ($i = 0; $i -lt $tries; $i++) {
    # any HTTP answer below 500 counts (a sign-in page too), read from the headers alone: QuestDB's / holds the connection
    # open, so Invoke-WebRequest (which reads the whole body, and throws on a 4xx) never sees it
    $code = 0; $req = [System.Net.HttpWebRequest]::Create($url); $req.Timeout = 3000; $req.AllowAutoRedirect = $false
    try { $res = $req.GetResponse(); $code = [int]$res.StatusCode }
    catch [System.Net.WebException] { if ($_.Exception.Response) { $code = [int]$_.Exception.Response.StatusCode } }
    catch { }
    finally { $req.Abort() }
    if ($code -gt 0 -and $code -lt 500) { Write-Host ''; return $true }
    Write-Host -NoNewline '.'
    Start-Sleep -Seconds 2
  }
  Write-Host ''
  return $false
}
function Add-Shortcuts($p) {
  if (Test-Path $OldMenu) { Remove-Item -Recurse -Force $OldMenu -ErrorAction SilentlyContinue }   # moved to the new name
  New-Item -ItemType Directory -Force -Path $Menu | Out-Null
  foreach ($s in $p.Shortcuts) { Set-Content -Path (Join-Path $Menu "$($s.Name).url") -Value "[InternetShortcut]`r`nURL=$($s.Url)`r`n" -Encoding ASCII }
  Ok ("Start menu: Factory Simulation Suite > " + (($p.Shortcuts | ForEach-Object { $_.Name }) -join ', '))
}
# desktop shortcuts to the launch panel, the gateway and its console (Internet shortcuts: they open in the default browser)
$Desktop = [Environment]::GetFolderPath('Desktop')
function Get-DesktopShortcuts { return @(@{ Id = 'panel'; Name = 'Factory Simulation Suite'; Url = $Panel.Url }, @{ Id = 'gateway'; Name = 'Fuuz Gateway (sims-gateway)'; Url = $Gw.Url },
                                        @{ Id = 'gateway'; Name = 'Fuuz Gateway Console (sims-gateway)'; Url = $Gw.Console }) }
function Sync-DesktopShortcuts {   # after an install: add them (only for what is installed), or remove them when turned off
  if (-not $DesktopChoice -or -not $Desktop) { return }
  $names = @(); $removed = 0
  foreach ($s in Get-DesktopShortcuts) {
    $f = Join-Path $Desktop "$($s.Name).url"
    if ($DesktopChoice -eq '1' -and (Test-Path (Join-Path $Root $s.Id))) {
      Set-Content -Path $f -Value "[InternetShortcut]`r`nURL=$($s.Url)`r`n" -Encoding ASCII; $names += $s.Name
    } elseif (Test-Path $f) { Remove-Item -Force $f -ErrorAction SilentlyContinue; $removed++ }
  }
  if ($names.Count) { Ok ("Desktop: " + ($names -join ', ')) }
  if ($removed) { Ok 'Desktop shortcuts removed' }
}
function Remove-Shortcuts($p) {
  foreach ($s in Get-DesktopShortcuts) { if ($s.Id -eq $p.Id -and $Desktop) { Remove-Item -Force (Join-Path $Desktop "$($s.Name).url") -ErrorAction SilentlyContinue } }
  foreach ($s in $p.Shortcuts) { Remove-Item -Force (Join-Path $Menu "$($s.Name).url") -ErrorAction SilentlyContinue }
  if (-not (Get-ChildItem $Menu -ErrorAction SilentlyContinue)) { Remove-Item $Menu -ErrorAction SilentlyContinue }
  if (Test-Path $OldMenu) { Remove-Item -Recurse -Force $OldMenu -ErrorAction SilentlyContinue }
}
function Ensure-Network {
  $null = Quiet docker network inspect plant-floor
  if ($LASTEXITCODE -ne 0) {
    $null = Quiet docker network create --subnet 172.30.0.0/24 plant-floor
    if ($LASTEXITCODE -ne 0) { $null = Quiet docker network inspect plant-floor }    # created by another installer meanwhile?
    if ($LASTEXITCODE -ne 0) { Fail 'Could not create the Docker network plant-floor (172.30.0.0/24). Another network may use that range: docker network ls' }
    Ok 'network plant-floor created'
  } else { Ok 'network plant-floor' }
}

# start (or update) a project: compose up, then drop the images the old containers ran
function Start-Project($p) {
  $before = Get-ProjectImages $p
  try { Compose $p @('up', '-d', '--remove-orphans') } catch { Fail $_.Exception.Message }
  $now = Get-ProjectImages $p
  $old = @($before | Where-Object { $now -notcontains $_ })
  if ($old.Count) { $f = Remove-Images $old; if ($f) { Ok "removed the previous images ($(Format-Size $f))" } }
}

function Remove-Project($p, [bool]$data, [bool]$images) {
  Step "Removing $($p.Title)"
  $imgs = Get-ProjectImages $p
  if ((Test-Path (Join-Path $p.Dir 'docker-compose.yml')) -and @(& docker ps -aq --filter (Get-Label $p)).Count) { try { Compose $p @('down', '--remove-orphans') } catch { Warn $_.Exception.Message } }
  # by the compose project label too, so this works when the install folder is already gone (an earlier uninstall)
  $left = @(& docker ps -aq --filter (Get-Label $p))
  if ($left.Count) { & docker rm -f @left | Out-Null }
  Ok 'containers removed'
  if ($data) {
    $vols = @(Get-ProjectVolumes $p)
    if ($vols.Count) { & docker volume rm @vols | Out-Null }
    if ($p.Id -eq 'gateway') { Ok 'gateway pairing deleted (pair it again after the next install)' } elseif ($p.Id -eq 'broker') { Ok 'retained broker messages deleted' } else { Ok 'simulator settings deleted' }
  } elseif ($p.Id -eq 'gateway') { Say '    The gateway pairing is kept (Docker volumes). -RemoveData deletes it.' }
  else { Say '    The simulator settings are kept (Docker volumes). -RemoveData deletes them.' }
  if ($images) { $f = Remove-Images $imgs; Ok "images removed ($(Format-Size $f) freed)" }
  Remove-Item -Recurse -Force $p.Dir -ErrorAction SilentlyContinue
  Remove-Shortcuts $p
}

# ── -RemoteAccess / -LocalOnly / -Port alone: save them and re-apply every installed project ───────────
if ($Action -eq 'access') {
  Save-Settings
  # -DesktopShortcuts / -NoDesktopShortcuts alone: only the shortcuts change, no container is touched
  if (-not ($RemoteAccess -or $LocalOnly -or $Port)) {
    Step 'Shortcuts'
    Sync-DesktopShortcuts
    Done
  }
  Need-Docker
  $env:SIMS_RELEASE_BASE = $BaseUrl
  $failed = @()
  foreach ($id in @('gateway', 'broker', 'panel') + @(Get-Installed)) {
    $p = Get-Project $id
    if (-not (Test-Running $p)) { continue }   # only what runs: a stopped or never-started one picks the setting up when it starts
    Step $p.Title
    Get-Compose $p                    # the release's compose: one installed before SIMS_BIND publishes on every interface
    Ensure-Network
    try { Compose $p @('up', '-d', '--remove-orphans') } catch { Warn "$($p.Title): $($_.Exception.Message)"; $failed += $p.Title; continue }
    if ($id -eq 'panel') { Add-Shortcuts $p }
  }
  Sync-DesktopShortcuts             # a new panel port, or -DesktopShortcuts / -NoDesktopShortcuts with it
  Show-Access
  Say "    Launch panel: $($Panel.Url)"
  if ($failed.Count) { Warn "Not updated: $($failed -join ', '). See: docker compose -p <project> logs"; try { Stop-Transcript | Out-Null } catch { }; exit 1 }
  Done
}

# ── status ─────────────────────────────────────────────────────────────────────────────────────
if ($Action -eq 'status') {
  Need-Docker
  Show-Access
  foreach ($id in @('gateway', 'panel', 'broker') + @($Sims.Keys)) {
    $p = Get-Project $id
    $rows = @(& docker ps -a --filter (Get-Label $p) --format '{{.State}} {{.Names}}' | Where-Object { $_ -notmatch '-(init|[a-z-]*sysctl)-[0-9]+$' })   # not the one-shot setup containers
    if (-not $rows.Count) { if ($id -eq 'gateway') { Say ("  {0,-16} not installed" -f $id) }; continue }
    $up = @($rows | Where-Object { $_ -like 'running *' }).Count
    $where = switch ($id) { 'gateway' { "$($Gw.Url)  console $($Gw.Console)" } 'broker' { 'mqtt://localhost:1883' } 'panel' { $Panel.Url } default { $p.Shortcuts[0].Url } }
    Say ("  {0,-16} {1}/{2} running   {3}" -f $id, $up, $rows.Count, $where)
    $db = @(Get-DatabaseVolumes $p)
    $si = Get-SignIn $p
    if ($si) { Say ("  {0,-16} sign in: {1}" -f '', $si) }
    if ($db.Count) { $b = 0; foreach ($v in $db) { $b += Get-VolumeSize $v }; Say ("  {0,-16} database {1} (-Sim {2} -WipeData empties it)" -f '', (Format-Size $b), $id) }
  }
  $imgs = @(& docker images --format '{{.Repository}}:{{.Tag}}  {{.Size}}' | Where-Object { $_ -match 'plant-sim-|native-app-device-gateway' })
  if ($imgs.Count) { Say ''; Say '  images:'; $imgs | ForEach-Object { Say "    $_" } }
  Done
}

# ── update the gateway (Docker images never update themselves) ─────────────────────────────────
if ($Action -eq 'update-gateway') {
  Need-Docker
  $p = Get-Project 'gateway'
  Step 'Updating the Fuuz sims gateway'
  Get-Compose $p                       # the current stack definition too (console, proxy)
  Ensure-Network
  $img = (& docker compose -p $p.Name -f (Join-Path $p.Dir 'docker-compose.yml') config --images | Where-Object { $_ -match 'device-gateway' } | Select-Object -First 1)
  $was = Quiet docker image inspect -f '{{.Id}}' $img
  $before = Get-ProjectImages $p
  try { Compose $p @('pull') } catch { Fail $_.Exception.Message }
  $now = Quiet docker image inspect -f '{{.Id}}' $img
  if ($was -and $was -ne $now) {
    # the drivers volume holds the old image's drivers, and a named volume is only filled from the image when empty
    try { Compose $p @('rm', '-sf', 'console', 'gateway') } catch { Warn $_.Exception.Message }
    $null = Quiet docker volume rm "$($p.Name)_gateway-drivers"
    Ok 'new gateway version: its drivers are refreshed'
  } elseif ($was) { Ok 'the gateway image is already the latest' }
  Start-Project $p
  $old = @($before | Where-Object { (Get-ProjectImages $p) -notcontains $_ })
  if ($old.Count) { $null = Remove-Images $old }
  if (-not (Wait-Http $Gw.Url 'the gateway')) { Fail "The gateway did not answer on $($Gw.Url). See: docker compose -p $($p.Name) logs gateway" }
  Ok "gateway running: $($Gw.Url) (the pairing is kept)"
  Done
}

# ── uninstall ──────────────────────────────────────────────────────────────────────────────────
if ($Action -eq 'uninstall') {
  if (-not (Test-DockerEngine)) { Warn 'Docker is not running: nothing to stop' }
  else {
    $ids = if ($Sim -eq 'all') { @(Get-Leftover $RemoveData.IsPresent) + @(Get-Shared) }
           else { $l = @($Sim -split ',' | Select-Object -Unique); @($l | Where-Object { $Sims.Contains($_) }) + @($l | Where-Object { -not $Sims.Contains($_) }) }
    $still = @(Get-Installed | Where-Object { $ids -notcontains $_ })
    if ($Sim -ne 'all' -and $ids -contains 'gateway' -and $still.Count) { Warn "Simulators still use the gateway: $($still -join ', '). They keep running but cannot reach Fuuz." }
    if ($Sim -ne 'all' -and $ids -contains 'broker' -and @($still | Where-Object { $Sims[$_].Needs }).Count) { Warn 'Installed simulators still publish to the broker; they keep running but their MQTT data stops.' }
    foreach ($id in $ids) {
      $p = Get-Project $id
      $there = (Test-Path $p.Dir) -or @(& docker ps -aq --filter (Get-Label $p)).Count -or ($RemoveData -and @(Get-ProjectVolumes $p).Count)
      if ($there -or $Sim -ne 'all' -or $Sims.Contains($id)) { Remove-Project $p $RemoveData.IsPresent $RemoveImages.IsPresent }
    }
    # a simulator's uninstall leaves the broker if no other installed simulator needs it, so remove it too
    if ($Sim -ne 'all' -and @($ids | Where-Object { $Sims.Contains($_) -and $Sims[$_].Needs }).Count -and (Get-Needed) -notcontains 'broker' -and (Test-Path (Get-Project 'broker').Dir)) {
      Remove-Project (Get-Project 'broker') $RemoveData.IsPresent $RemoveImages.IsPresent
    }
    if (-not $RemoveImages -and $Sim -eq 'all') { Say '    The images are kept (faster to reinstall). -RemoveImages deletes them.' }
  }
  Ok 'removed'
  Done
}

# ── reset ──────────────────────────────────────────────────────────────────────────────────────
if ($Action -eq 'reset') {
  Need-Docker
  $ids = if ($Sim -eq 'all') { @(Get-Installed) } else { @($Sim -split ',' | Select-Object -Unique) }
  if ($Sim -eq 'gateway' -and -not (Ask 'Reset the gateway? This deletes its pairing, queue and proxy settings; pair it again in Fuuz afterwards.' $false)) { Done }
  foreach ($id in $ids) {
    $p = Get-Project $id
    if (-not (Use-Installed $p)) { continue }
    Step "Resetting $($p.Title)"
    try { Compose $p @('down', '-v', '--remove-orphans') } catch { Fail $_.Exception.Message }
    Ensure-Network
    Start-Project $p
    $url = switch ($id) { 'gateway' { $Gw.Url } 'broker' { $null } default { $p.Health } }
    if ($url -and -not (Wait-Http $url $id)) { Fail "$id did not come back. See: docker compose -p $($p.Name) logs" }
    Ok 'back to its first-start settings'
  }
  if ($Sim -eq 'all') { Say '    The gateway was not reset (it stays paired). -Sim gateway -Reset unpairs it.' }
  Done
}

# ── wipe a simulator's database (when it has grown too big) ────────────────────────────────────
if ($Action -eq 'wipe-data') {
  Need-Docker
  $ids = if ($Sim -eq 'all') { @(Get-Installed) } else { @($Sim -split ',' | Select-Object -Unique) }
  $any = $false
  foreach ($id in $ids) {
    $p = Get-Project $id
    if (-not (Use-Installed $p)) { continue }
    $vols = @(Get-DatabaseVolumes $p)
    if (-not $vols.Count) { if ($Sim -ne 'all') { Say "    $($p.Title) keeps no database: nothing to wipe. (-Reset puts it back to its first-start settings.)" }; continue }
    $any = $true
    $size = [int64]0; foreach ($v in $vols) { $size += Get-VolumeSize $v }
    Step "Wiping the database of $($p.Title) ($(Format-Size $size))"
    if (-not (Ask "Delete everything its database holds? It starts again empty; its settings are kept." $true)) { Say '    Skipped.'; continue }
    try { Compose $p @('down', '--remove-orphans') } catch { Fail $_.Exception.Message }
    $null = Quiet docker volume rm @vols
    if ($LASTEXITCODE -ne 0) { Warn "could not delete $($vols -join ', ') (in use?)" }
    Ensure-Network
    Start-Project $p
    if (-not (Wait-Http $p.Health $id)) { Fail "$id did not come back. See: docker compose -p $($p.Name) logs" }
    Ok "database wiped ($(Format-Size $size) freed); it fills again from now"
  }
  if ($Sim -eq 'all' -and -not $any) { Say '    None of the installed simulators keeps a database.' }
  Done
}

# ── 1. this computer ───────────────────────────────────────────────────────────────────────────
Step 'Checking this computer'
$os = Get-CimInstance Win32_OperatingSystem
$build = [int]$os.BuildNumber
if (-not [Environment]::Is64BitOperatingSystem) { Fail 'A 64-bit Windows is required.' }
if ($build -lt 19041) { Fail "Windows 10 version 2004 (build 19041) or newer is required; this is build $build. Run Windows Update and try again." }
Ok "$($os.Caption) (build $build)"

$memGb = [math]::Round($os.TotalVisibleMemorySize / 1MB, 1)
if ($memGb -lt 8) { Warn "$memGb GB of memory: 8 GB or more is recommended for Docker." }
elseif ($Targets.Count -gt 5 -and $memGb -lt 16) { Warn "$memGb GB of memory: 16 GB or more is recommended to run $($Targets.Count) simulators at once." }
else { Ok "$memGb GB memory" }

$sysDrive = Get-PSDrive -Name ($env:SystemDrive.TrimEnd(':'))
$freeGb = [math]::Round($sysDrive.Free / 1GB, 1)
$needGb = 10 + [math]::Max(0, $Targets.Count - 1)    # about 1 GB per extra simulator image
if ($freeGb -lt $needGb) { Fail "Only $freeGb GB free on $($env:SystemDrive). At least $needGb GB is needed for Docker and the simulators." }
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
  $null = Quiet wsl.exe --status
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
    $self = if ($env:FUUZ_SIMS_CHILD) { $null } else { $PSCommandPath }    # the one-liner's copy in TEMP is not kept
    $cmd = if ($self) { "powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$self`" -Sim $Sim" }
           else { "powershell.exe -NoProfile -ExecutionPolicy Bypass -Command `"& ([scriptblock]::Create((irm '$BaseUrl/install.ps1'))) -Sim '$Sim'`"" }
    Set-ItemProperty -Path $ResumeKey -Name $ResumeName -Value $cmd
    Say ''
    Warn 'Windows needs a restart to finish installing WSL. The installer continues by itself after you sign in again.'
    if (Ask 'Restart now?') { Restart-Computer -Force }
    Done
  }

  Add-DockerPath
  Start-Process $DockerDesktopExe
  if (-not (Wait-DockerEngine 420)) { Fail 'Docker Desktop was installed but has not started yet. Open Docker Desktop, wait for "Engine running", then run this installer again.' }
  Ok 'Docker Desktop running'
}
Remove-ItemProperty -Path $ResumeKey -Name $ResumeName -ErrorAction SilentlyContinue

$cv = Quiet docker compose version --short
if ($LASTEXITCODE -ne 0) { Fail 'Docker Compose v2 ("docker compose") is missing. Update Docker and run this installer again.' }
# the gateway stack restarts its console with the gateway (depends_on restart: true): Compose 2.17 or newer
if ("$cv" -match '^v?(\d+)\.(\d+)' -and ([int]$Matches[1] -lt 2 -or ([int]$Matches[1] -eq 2 -and [int]$Matches[2] -lt 17))) { Fail "Docker Compose $cv is too old (2.17 or newer is needed). Update Docker Desktop and run this installer again." }
$osType = Quiet docker info --format '{{.OSType}}'
if ($osType -ne 'linux') { Fail 'Docker is in Windows-containers mode. Right-click the Docker icon, choose "Switch to Linux containers...", and run this installer again.' }

# ── the first install asks the two network choices (later runs keep them; -Port / -RemoteAccess change them) ──
if ($FirstRun -and -not $Yes -and -not $Port -and -not $RemoteAccess -and -not $LocalOnly -and -not $PanelPortFromEnv) {
  Step 'Network'
  Say '    The launch panel serves every simulator''s page on one port of this computer.'
  $a = Read-Host "    Port for the launch panel [$PanelPort]"
  if (-not [string]::IsNullOrWhiteSpace($a)) {
    $n = 0
    if (-not [int]::TryParse($a.Trim(), [ref]$n) -or $n -lt 1024 -or $n -gt 65535) { Fail "Pick a port from 1024 to 65535, not '$a'." }
    Set-PanelPort $n
  }
  Say '    The simulators answer only this computer, which is all a Fuuz gateway installed here needs. Remote access opens'
  Say '    them to other computers too (a gateway or client on another machine, an instructor checking this one).'
  if (Ask 'Allow remote access?' $false) { $env:SIMS_BIND = '0.0.0.0' }
}
if (-not $DesktopChoice -and -not $Yes) {
  Step 'Shortcuts'
  Say '    The Start menu gets a Factory Simulation Suite folder either way.'
  $script:DesktopChoice = if (Ask 'Add desktop shortcuts to the launch panel, the Fuuz gateway and its console?' $true) { '1' } else { '0' }
}
Save-Settings

# ── 3. the shared gateway ──────────────────────────────────────────────────────────────────────
$gp = Get-Project 'gateway'
if ($Sim -eq 'gateway' -and (Test-Running $gp)) { Step $gp.Title; Get-Compose $gp; Ensure-Network; Start-Project $gp }    # repair
elseif (Start-Shared 'gateway' 'shared Fuuz gateway (the first time downloads about 700 MB)') { }
else { Ok "$($Gw.Url) (update it with -UpdateGateway)" }
if (-not (Wait-Http $Gw.Url 'the gateway' 90)) { Fail "The gateway did not answer on $($Gw.Url). See: docker compose -p $($gp.Name) logs" }
Ok "gateway running: $($Gw.Url)"
Show-Access

# ── the launch panel (every simulator of the release, live; Install, Remove and Update later without this installer) ──
$env:SIMS_RELEASE_BASE = $BaseUrl      # where the panel reads the catalog and the composes: this installer's release
$PanelOk = $false
if (-not $NoPanel -or $Sim -eq 'panel') {
  $pp = Get-Project 'panel'
  $there = [bool]$pp.Local
  if (-not $there) { try { $null = Invoke-WebRequest -UseBasicParsing -TimeoutSec 20 -Uri "$BaseUrl/$($pp.Asset)"; $there = $true } catch { } }
  if (-not $there) { Warn "This release has no launch panel ($($pp.Asset))." }
  else {
    if (Test-Running $pp) { Step $pp.Title; Get-Compose $pp; Ensure-Network; Start-Project $pp; Add-Shortcuts $pp }    # every run: the release's panel (an update when it has a newer one)
    else {
      if (Get-NetTCPConnection -State Listen -LocalPort $PanelPort -ErrorAction SilentlyContinue) {    # another program has the panel's port
        Warn "Port $PanelPort, the launch panel's, is in use by another program."
        if ($Yes) { Fail 'Pick another port for the launch panel: run this installer again with -Port <port>.' }
        $a = Read-Host '    Another port for the launch panel'
        $n = 0
        if (-not [int]::TryParse("$a".Trim(), [ref]$n) -or $n -lt 1024 -or $n -gt 65535) { Fail "Not a port number: '$a'. Run this installer again with -Port <port>." }
        Set-PanelPort $n; Save-Settings
      }
      $null = Start-Shared 'panel' 'launch panel'
    }
    if (Wait-Http $Panel.Health 'the launch panel' 30) { Ok "launch panel: $($Panel.Url)"; $PanelOk = $true }
    else { Warn "The launch panel did not answer. See: docker compose -p $($pp.Name) logs" }
  }
}
Sync-DesktopShortcuts

if ($Sim -eq 'panel') {
  if (-not $PanelOk) { Fail 'The launch panel did not start.' }
  Write-Host ''
  Write-Host "  Launch panel: $($Panel.Url)" -ForegroundColor Green
  if (-not $NoBrowser) { Start-Process $Panel.Url }
  Done
}

if ($Sim -eq 'gateway') {
  Write-Host ''
  Write-Host "  Gateway installed. Pair it in Fuuz as sims-gateway: $($Gw.Url)" -ForegroundColor Green
  Write-Host "  Console (Fuuz connection / proxy, WAN cut): $($Gw.Console)" -ForegroundColor Green
  if (-not $NoBrowser) { Start-Process $Gw.Url }
  Done
}

# ── 4. the simulators ──────────────────────────────────────────────────────────────────────────
# Install-Sim starts one simulator and leaves its project in $script:Installed; it stops the run on a port clash (Fail),
# and leaves $null when the simulator started but did not answer, so an install of several goes on with the others.
# (Called with | Out-Null: the helpers' pipeline output must not become its result.)
function Install-Sim([string]$id) {
  $script:Installed = $null
  $p = Get-Project $id
  if ($Targets.Count -gt 1) { Step "$($p.Title) ($id)" }
  foreach ($n in $p.Needs) { if ($n -eq 'broker') { $null = Start-Shared 'broker' 'shared plant-floor MQTT broker' } }
  Step 'Checking ports'
  Test-Ports $p

  Step 'Getting the simulator'
  Get-Compose $p
  Ensure-Network

  Step 'Starting the simulator'
  Start-Project $p
  # 0.2.0 and earlier ran a gateway per simulator: that gateway is gone (--remove-orphans); drop its volumes too
  foreach ($v in 'gateway-data', 'gateway-drivers') { $null = Quiet docker volume rm "$($p.Name)_$v"; if ($LASTEXITCODE -eq 0) { Ok "removed the old per-simulator gateway's $v" } }
  if (-not (Wait-Http $p.Health 'the simulator')) {
    if ($Targets.Count -gt 1) { Warn "$($p.Title) did not answer on port $($p.Ui). See: docker compose -p $($p.Name) logs"; return }
    Fail "The simulator did not answer on port $($p.Ui). See: docker compose -p $($p.Name) logs"
  }
  Ok 'simulator running'
  Add-Shortcuts $p
  $script:Installed = $p
}

if ($Targets.Count -gt 1) {
  $started = @(); $failed = @()
  foreach ($id in $Targets) { Install-Sim $id | Out-Null; if ($script:Installed) { $started += $script:Installed } else { $failed += $id } }
  Write-Host ''
  Write-Host "  Installed $($started.Count) of $($Targets.Count) simulators:" -ForegroundColor Green
  foreach ($p in $started) { Write-Host ("    {0,-44} {1}" -f $p.Title, $p.Shortcuts[0].Url) -ForegroundColor Green }
  if ($failed.Count) { Warn "Did not answer: $($failed -join ', '). Run this installer again with -Sim $($failed -join ',') to retry." }
  Write-Host ''
  Write-Host "  Next: pair the gateway once in Fuuz as sims-gateway: $($Gw.Url)" -ForegroundColor Green
  Write-Host '  Then open each simulator''s page above and follow its Connect to Fuuz steps (install its package).' -ForegroundColor Green
  if ($PanelOk) { Write-Host "  Launch panel (all of them live; install, remove and update more): $($Panel.Url)" -ForegroundColor Green }
  Write-Host ''
  Write-Host "  Gateway console: $($Gw.Console)" -ForegroundColor DarkGray
  Write-Host "  Status:          run this installer with -Status" -ForegroundColor DarkGray
  Write-Host "  Remove them:     run this installer with -Sim all -Uninstall (add -RemoveImages to free the disk space)" -ForegroundColor DarkGray
  if (-not $NoBrowser) { if ($PanelOk) { Start-Process $Panel.Url } else { Start-Process $Gw.Url } }
  Done
}

Install-Sim $Targets[0] | Out-Null
$p = $script:Installed
$Url = $p.Shortcuts[0].Url
Write-Host ''
if ($p.Connect) { Write-Host '  Installed. Next: connect it to Fuuz. Your browser opens the steps at' -ForegroundColor Green }
else { Write-Host '  Installed. It answers at' -ForegroundColor Green }
Write-Host "  $Url" -ForegroundColor Green
$signIn = Get-SignIn $p
if ($signIn) { Write-Host "  Sign in:    $signIn" -ForegroundColor Green }
Write-Host ''
Write-Host "  Gateway:    $($Gw.Url)  (one for every simulator; console $($Gw.Console))" -ForegroundColor DarkGray
if ($PanelOk) { Write-Host "  Panel:      $($Panel.Url)  (install, remove and update simulators)" -ForegroundColor DarkGray }
Write-Host "  Reset it:   run this installer with -Reset" -ForegroundColor DarkGray
Write-Host "  Remove it:  run this installer with -Uninstall (add -RemoveImages to free the disk space)" -ForegroundColor DarkGray
if (-not $NoBrowser) { Start-Process $Url }
Done
