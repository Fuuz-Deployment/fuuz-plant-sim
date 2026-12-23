/*
 * shortcuts.mjs: `fuuz-sim install-shortcuts` and `uninstall-shortcuts`: the app shortcut, named
 * APP_NAME (brand.mjs). Each one opens the home page, starting fuuz-sim when it is not running.
 *
 *   macOS    ~/Applications/Fuuz Kōjō.app (Finder > Applications, Launchpad, Spotlight);
 *            with --desktop also a Desktop alias (a symlink to the app)
 *   Windows  Start Menu\Programs\Fuuz Kōjō.lnk and, unless --no-desktop, Desktop\Fuuz Kōjō.lnk
 *   Linux    ~/.local/share/applications/fuuz-kojo.desktop; with --desktop also ~/Desktop/fuuz-kojo.desktop
 *
 * Everything is in the user's own folders: no sudo, no admin. Installing again rewrites what
 * changed and leaves the rest. <home>/shortcuts.json records what was made, so the first start
 * makes them once and a later start does not put back what the user removed.
 *
 * shortcutPlan() is pure (paths are passed in) so the tests can check every OS from any OS.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const nodePath = path;
import { spawnSync } from 'node:child_process';
import { png, ico, icns } from './icon.mjs';
import { APP_NAME, APP_ID, BUNDLE_ID, LEGACY_BUNDLE_IDS, TAGLINE } from './brand.mjs';

export { APP_NAME, BUNDLE_ID };
const DESCRIPTION = TAGLINE + ': opens the ' + APP_NAME + ' home page';
const FILE = 'fuuz-' + APP_ID; /* fuuz-kojo.desktop, fuuz-kojo.ico */

/* the folders shortcuts go in, for this user */
export function shortcutDirs(platform = process.platform, env = process.env, home = os.homedir()) {
  if (platform === 'darwin') { return { applications: path.join(home, 'Applications'), desktop: path.join(home, 'Desktop') }; }
  if (platform === 'win32') {
    const appData = env.APPDATA || path.join(home, 'AppData', 'Roaming');
    return { startMenu: path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs'), desktop: windowsDesktop() || path.join(home, 'Desktop') };
  }
  return { applications: path.join(env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'applications'), desktop: path.join(home, 'Desktop') };
}

/* the Desktop as Windows has it (OneDrive may have moved it) */
function windowsDesktop() {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "[Environment]::GetFolderPath('Desktop')"], { encoding: 'utf8', windowsHide: true });
  return r.status === 0 ? r.stdout.trim() || null : null;
}

/* quoting for each target */
const sh = s => "'" + String(s).replace(/'/g, "'\\''") + "'";
const ps = s => "'" + String(s).replace(/'/g, "''") + "'";
const desktopArg = s => (/[\s"'\\$`]/.test(s) ? '"' + String(s).replace(/(["`$\\])/g, '\\$1') + '"' : s);
const winArg = s => (/[\s"]/.test(s) ? '"' + String(s).replace(/"/g, '\\"') + '"' : s);
const xml = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/*
 * What to make on one OS. launch = how to run this fuuz-sim ({ command, args }: the executable, or
 * node + app.cjs while developing); dirs from shortcutDirs(); home = fuuz-sim's data folder (the
 * icon files live there). Returns:
 *   files   [{ path, data, mode? }]   written when different
 *   applets [{ path, source, icon }]  macOS AppleScript apps (osacompile), see appletSource
 *   links   [{ path, target }]        symlinks (macOS Desktop alias)
 *   lnks    [{ path, target, args, icon, workdir, description }]  Windows shortcuts (lnkScript)
 *   remove  paths uninstall deletes (bundles as whole folders)
 *   after   commands to run after installing, best effort
 */
export function shortcutPlan({ platform, launch, home, dirs, desktop, icons = true }) {
  const plan = { files: [], links: [], lnks: [], applets: [], remove: [], after: [] };
  const run = [launch.command, ...(launch.args || []), 'open'];
  const path = platform === 'win32' ? nodePath.win32 : nodePath.posix;
  const iconDir = path.join(home, 'icons');
  if (platform === 'darwin') {
    const app = path.join(dirs.applications, APP_NAME + '.app');
    plan.applets.push({ path: app, source: appletSource({ command: run.map(sh).join(' '), logFile: path.join(home, 'fuuz-sim.log') }), icon: icons ? () => icns() : null });
    plan.remove.push(app);
    if (desktop) { const alias = path.join(dirs.desktop, APP_NAME); plan.links.push({ path: alias, target: app }); plan.remove.push(alias); }
    plan.after.push(['/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister', ['-f', app]]);
    return plan;
  }
  if (platform === 'win32') {
    const icon = path.join(iconDir, FILE + '.ico');
    if (icons) { plan.files.push({ path: icon, data: () => ico() }); }
    const lnk = p => ({ path: p, target: launch.command, args: [...(launch.args || []), 'open'].map(winArg).join(' '), icon, workdir: home,
      /* a .lnk's description goes through WScript's ANSI strings too, which drop the ō: the tagline, without the name */
      description: TAGLINE + ': opens the dashboard' });
    plan.lnks.push(lnk(path.join(dirs.startMenu, APP_NAME + '.lnk')));
    if (desktop !== false) { plan.lnks.push(lnk(path.join(dirs.desktop, APP_NAME + '.lnk'))); }
    plan.remove.push(...plan.lnks.map(l => l.path), iconDir);
    return plan;
  }
  const icon = path.join(iconDir, FILE + '.png');
  if (icons) { plan.files.push({ path: icon, data: () => png(256) }); }
  const entry = ['[Desktop Entry]', 'Type=Application', 'Version=1.0', 'Name=' + APP_NAME, 'Comment=' + DESCRIPTION, 'Exec=' + run.map(desktopArg).join(' '),
    'Icon=' + icon, 'Terminal=false', 'Categories=Development;Utility;', 'StartupNotify=false', ''].join('\n');
  plan.files.push({ path: path.join(dirs.applications, FILE + '.desktop'), data: entry, mode: 0o755 });
  plan.remove.push(path.join(dirs.applications, FILE + '.desktop'), iconDir);
  if (desktop) { plan.files.push({ path: path.join(dirs.desktop, FILE + '.desktop'), data: entry, mode: 0o755 }); plan.remove.push(path.join(dirs.desktop, FILE + '.desktop')); }
  plan.after.push(['update-desktop-database', [dirs.applications]]);
  return plan;
}

const as = v => '"' + String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';

/*
 * The macOS app: a stay-open AppleScript applet, because macOS ends whatever an app leaves running
 * when it exits (a launchd job it registers included), and a second click on a running app only
 * brings it forward. So the app runs fuuz-sim and stays in the Dock while it does: a click opens
 * the dashboard (run, reopen), Quit stops fuuz-sim, and the app quits when fuuz-sim stops. When
 * fuuz-sim already runs (started in a terminal), a click opens the dashboard and the app leaves.
 * command = the shell words that run `fuuz-sim open`.
 */
export function appletSource({ command, logFile, port = 4880 }) {
  const serve = command.replace(/ 'open'$/, " 'serve'");
  return `-- ${APP_NAME}: made by \`fuuz-sim install-shortcuts\`; \`fuuz-sim uninstall-shortcuts\` removes it.
property openCmd : ${as(command)}
property serveCmd : ${as(serve)}
property dashboard : ${as('http://localhost:' + port)}
property logFile : ${as(logFile)}
global serverPid

on hubUp()
	try
		do shell script "/usr/bin/curl -sf -m 2 -o /dev/null " & dashboard & "/api/hub/info"
		return true
	on error
		return false
	end try
end hubUp

on run
	set serverPid to ""
	if hubUp() then
		do shell script openCmd & " > /dev/null 2>&1"
		quit
	else
		set serverPid to do shell script serveCmd & " >> " & quoted form of logFile & " 2>&1 & echo $!"
	end if
end run

on reopen
	if hubUp() then
		do shell script openCmd & " > /dev/null 2>&1 &"
	else if serverPid is "" then
		run
	end if
end reopen

on idle
	if serverPid is not "" then
		try
			do shell script "kill -0 " & serverPid
		on error
			set serverPid to ""
			quit
		end try
	end if
	return 5
end idle

on quit
	try
		if serverPid is not "" then
			try
				do shell script "/usr/bin/curl -sf -m 5 -o /dev/null -X POST " & dashboard & "/api/hub/quit"
			end try
			repeat 40 times
				try
					do shell script "kill -0 " & serverPid
					delay 0.25
				on error
					exit repeat
				end try
			end repeat
		end if
	end try
	continue quit
end quit
`;
}

const APPLET_SOURCE = 'fuuz-sim.applescript';

/* compile the applet next to its place, give it our id, name and icon, sign it ad hoc, swap it in */
function buildApplet(a, plan) {
  const run = (cmd, args) => { const r = spawnSync(cmd, args, { encoding: 'utf8' }); if (r.status !== 0) { throw new Error(cmd + ' ' + args[0] + ': ' + ((r.stderr || r.stdout || r.error?.message || 'exit ' + r.status) + '').trim()); } };
  if (fs.existsSync(a.path) && !isOurApp(a.path)) { throw new Error(a.path + ' exists and is not the ' + APP_NAME + ' app: move it away first'); }
  fs.mkdirSync(path.dirname(a.path), { recursive: true });
  const tmp = a.path.replace(/\.app$/, '') + ' (new ' + process.pid + ').app';
  const src = path.join(os.tmpdir(), 'fuuz-sim-applet-' + process.pid + '.applescript');
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.writeFileSync(src, a.source);
  try {
    run('osacompile', ['-s', '-o', tmp, src]);
    const res = path.join(tmp, 'Contents', 'Resources');
    if (a.icon) { fs.writeFileSync(path.join(res, 'applet.icns'), a.icon()); fs.rmSync(path.join(res, 'Assets.car'), { force: true }); }
    fs.writeFileSync(path.join(res, APPLET_SOURCE), a.source);
    const plist = path.join(tmp, 'Contents', 'Info.plist');
    for (const [k, v] of [['CFBundleIdentifier', BUNDLE_ID], ['CFBundleName', APP_NAME], ['CFBundleDisplayName', APP_NAME], ['CFBundleIconFile', 'applet']]) { run('plutil', ['-replace', k, '-string', v, plist]); }
    spawnSync('plutil', ['-remove', 'CFBundleIconName', plist], { stdio: 'ignore' });
    spawnSync('codesign', ['--force', '--deep', '--sign', '-', tmp], { stdio: 'ignore' });
    if (fs.existsSync(a.path)) { removeOurs(a.path, plan); }
    fs.renameSync(tmp, a.path);
  } finally { fs.rmSync(src, { force: true }); fs.rmSync(tmp, { recursive: true, force: true }); }
}

function isOurApp(p) {
  let plist;
  try { plist = fs.readFileSync(path.join(p, 'Contents', 'Info.plist'), 'utf8'); } catch { return false; }
  return [BUNDLE_ID, ...LEGACY_BUNDLE_IDS].some(id => plist.includes('<string>' + id + '</string>'));
}

/* the PowerShell that makes the Windows shortcuts (WScript.Shell: no admin) */
export function lnkScript(lnks) {
  /* WScript.Shell opens and saves a .lnk by an ANSI path, which has no ō (Kōjō): it works on a plain-ASCII
     copy next to it, and PowerShell (Unicode) moves that into place */
  return ['$ErrorActionPreference = "Stop"', '$ProgressPreference = "SilentlyContinue"', '$sh = New-Object -ComObject WScript.Shell', ...lnks.flatMap((l, i) => [
    'New-Item -ItemType Directory -Force -Path ' + ps(path.win32.dirname(l.path)) + ' | Out-Null',
    '$tmp = ' + ps(path.win32.join(path.win32.dirname(l.path), '.fuuz-sim-shortcut-' + i + '.lnk')),
    'if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force }',
    'if (Test-Path -LiteralPath ' + ps(l.path) + ') { Copy-Item -LiteralPath ' + ps(l.path) + ' -Destination $tmp -Force }',
    '$s = $sh.CreateShortcut($tmp)',
    '$was = if (Test-Path -LiteralPath $tmp) { $s.TargetPath, $s.Arguments, $s.WorkingDirectory, $s.IconLocation, $s.Description, $s.WindowStyle -join "|" } else { "" }',
    '$s.TargetPath = ' + ps(l.target), '$s.Arguments = ' + ps(l.args), '$s.WorkingDirectory = ' + ps(l.workdir),
    '$s.IconLocation = ' + ps(l.icon + ',0'), '$s.Description = ' + ps(l.description),
    /* 7 = minimised: `fuuz-sim open` only hands over to the running app, or starts it in a window of its own */
    '$s.WindowStyle = 7',
    'if ($was -ne ($s.TargetPath, $s.Arguments, $s.WorkingDirectory, $s.IconLocation, $s.Description, $s.WindowStyle -join "|")) { $s.Save(); Move-Item -LiteralPath $tmp -Destination ' + ps(l.path) + ' -Force; "SAVED " + ' + ps(l.path) + ' }',
    'if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force }'
  ]), 'exit 0'].join('\n');
}

const same = (f, data) => { try { return fs.readFileSync(f).equals(Buffer.from(data)); } catch { return false; } };

/* make what the plan says; returns { made, unchanged } (paths) */
export function applyPlan(plan, opts = {}) {
  const { runPowerShell = runPs, runAfter = true } = opts;
  const made = [], unchanged = [];
  for (const f of plan.files) {
    const data = typeof f.data === 'function' ? f.data() : f.data;
    fs.mkdirSync(path.dirname(f.path), { recursive: true });
    if (same(f.path, data)) { unchanged.push(f.path); } else { fs.writeFileSync(f.path, data); made.push(f.path); }
    if (f.mode) { fs.chmodSync(f.path, f.mode); }
  }
  for (const l of plan.links) {
    let cur = null;
    try { cur = fs.readlinkSync(l.path); } catch { /* none */ }
    if (cur === l.target) { unchanged.push(l.path); continue; }
    if (cur !== null || fs.existsSync(l.path)) { removeOurs(l.path, plan); }
    fs.mkdirSync(path.dirname(l.path), { recursive: true });
    fs.symlinkSync(l.target, l.path);
    made.push(l.path);
  }
  for (const a of plan.applets) {
    if (same(path.join(a.path, 'Contents', 'Resources', APPLET_SOURCE), a.source) && isOurApp(a.path)) { unchanged.push(a.path); continue; }
    (opts.buildApplet || buildApplet)(a, plan);
    made.push(a.path);
  }
  if (plan.lnks.length) {
    const out = String(runPowerShell(lnkScript(plan.lnks)) ?? '');
    for (const l of plan.lnks) { if (out.split(/\r?\n/).includes('SAVED ' + l.path)) { made.push(l.path); } else { unchanged.push(l.path); } }
  }
  if (runAfter) { for (const [cmd, a] of plan.after) { try { spawnSync(cmd, a, { stdio: 'ignore', windowsHide: true }); } catch { /* best effort */ } } }
  return { made, unchanged };
}

/* remove only what is ours: a Desktop entry that is not our symlink is left alone */
function removeOurs(p, plan) {
  let st;
  try { st = fs.lstatSync(p); } catch { return false; }
  const link = plan.links.find(l => l.path === p);
  if (link && !st.isSymbolicLink()) { return false; }
  if (p.endsWith('.app') && st.isDirectory() && !isOurApp(p)) { return false; }
  fs.rmSync(p, { recursive: true, force: true });
  return true;
}

export function removePlan(plan) {
  return plan.remove.filter(p => removeOurs(p, plan));
}

/* -EncodedCommand (UTF-16LE) and UTF-8 output: Windows PowerShell reads stdin and writes stdout in the console's
   code page, which turns the ō of Kōjō in a shortcut's name into something else */
export const psArgs = script => ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand',
  Buffer.from('[Console]::OutputEncoding = [Text.Encoding]::UTF8\n' + script, 'utf16le').toString('base64')];
function runPs(script) {
  const r = spawnSync('powershell.exe', psArgs(script), { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) { throw new Error('making the Windows shortcuts failed: ' + ((r.stderr || '') + (r.stdout || '') || r.error?.message || 'exit ' + r.status).trim()); }
  return r.stdout;
}

/* ── the commands, and the first start ── */

const stateFile = home => path.join(home, 'shortcuts.json');
export const readState = home => { try { return JSON.parse(fs.readFileSync(stateFile(home), 'utf8')); } catch { return null; } };

export function installShortcuts({ home, launch, platform = process.platform, dirs = shortcutDirs(platform), desktop = platform === 'win32', ...opts }) {
  const plan = shortcutPlan({ platform, launch, home, dirs, desktop });
  /* what an earlier install made under another name (the app was renamed) goes */
  const prev = readState(home);
  const stale = (prev?.paths || []).filter(p => !plan.remove.includes(p));
  const gone = stale.length ? removePlan({ ...plan, remove: stale, links: [...plan.links, ...stale.filter(p => !/\.(app|lnk|desktop)$/.test(p)).map(p => ({ path: p, target: null }))] }) : [];
  const r = applyPlan(plan, opts);
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(stateFile(home), JSON.stringify({ installed: true, at: new Date().toISOString(), launch, desktop, dirs, paths: plan.remove }, null, 2));
  return { ...r, removed: gone, paths: plan.remove };
}

export function uninstallShortcuts({ home, launch, platform = process.platform, dirs = shortcutDirs(platform) }) {
  const prev = readState(home);
  /* remove what the plan would make with and without the Desktop one, plus anything recorded */
  const plan = shortcutPlan({ platform, launch, home, dirs, desktop: true });
  for (const p of prev?.paths || []) { if (!plan.remove.includes(p)) { plan.remove.push(p); } }
  if (platform === 'darwin') { plan.links = plan.links.concat((prev?.paths || []).filter(p => !p.endsWith('.app')).map(p => ({ path: p, target: null }))); }
  const removed = removePlan(plan);
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(stateFile(home), JSON.stringify({ installed: false, at: new Date().toISOString() }, null, 2));
  return { removed };
}

/* at start: make them the first time, and remake them when the executable moved; never after an uninstall */
export function shortcutsOnStart({ home, launch, ...opts }) {
  const s = readState(home);
  if (s && !s.installed) { return null; }
  if (s && JSON.stringify(s.launch) === JSON.stringify(launch)) {
    /* the same launch: nothing to do unless the names changed (a rename, such as Kōjō → Kōjō) */
    const platform = opts.platform || process.platform;
    const want = shortcutPlan({ platform, launch, home, dirs: s.dirs || opts.dirs || shortcutDirs(platform), desktop: s.desktop }).remove;
    if ([...want].sort().join('\n') === [...(s.paths || [])].sort().join('\n')) { return null; }
  }
  return installShortcuts({ home, launch, ...(s ? { desktop: s.desktop } : {}), ...opts });
}
