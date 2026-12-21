/* the shortcut files for each OS, with the paths passed in, and install / uninstall in a scratch folder */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { shortcutPlan, lnkScript, applyPlan, installShortcuts, uninstallShortcuts, shortcutsOnStart, readState, psArgs, BUNDLE_ID } from '../src/shortcuts.mjs';
import { png, ico, icns, drawIcon } from '../src/icon.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fuuz-sim-shortcuts-'));
const content = f => (typeof f.data === 'function' ? f.data() : f.data);
const byName = (plan, end) => plan.files.find(f => f.path.endsWith(end));

test('macOS: a stay-open applet in Applications that runs fuuz-sim and opens the dashboard on every click', () => {
  const exe = '/Users/pat/Apps/fuuz sim/fuuz-sim-darwin-arm64';
  const plan = shortcutPlan({ platform: 'darwin', launch: { command: exe, args: [] }, home: '/Users/pat/Library/Application Support/FuuzSim', dirs: { applications: '/Users/pat/Applications', desktop: '/Users/pat/Desktop' }, desktop: false });
  const app = '/Users/pat/Applications/Fuuz Kōjō.app';
  assert.deepEqual(plan.files, []);
  assert.equal(plan.applets.length, 1);
  assert.equal(plan.applets[0].path, app);
  assert.equal(typeof plan.applets[0].icon, 'function');
  const src = plan.applets[0].source;
  assert.ok(src.includes(`property openCmd : "'${exe}' 'open'"`), src);
  assert.ok(src.includes(`property serveCmd : "'${exe}' 'serve'"`));
  assert.ok(src.includes('property logFile : "/Users/pat/Library/Application Support/FuuzSim/fuuz-sim.log"'));
  assert.ok(src.includes('property dashboard : "http://localhost:4880"'));
  for (const h of ['on run', 'on reopen', 'on idle', 'on quit', 'continue quit', '/api/hub/quit']) { assert.ok(src.includes(h), h); }
  assert.deepEqual(plan.links, []);
  assert.deepEqual(plan.remove, [app]);
  const withAlias = shortcutPlan({ platform: 'darwin', launch: { command: exe, args: [] }, home: '/h', dirs: { applications: '/Users/pat/Applications', desktop: '/Users/pat/Desktop' }, desktop: true });
  assert.deepEqual(withAlias.links, [{ path: '/Users/pat/Desktop/Fuuz Kōjō', target: app }]);
});

test('macOS: quotes in the path survive the shell and AppleScript', () => {
  const plan = shortcutPlan({ platform: 'darwin', launch: { command: '/Users/o\'neil/"x"/fuuz-sim', args: [] }, home: '/h', dirs: { applications: '/a', desktop: '/d' } });
  assert.ok(plan.applets[0].source.includes(`property openCmd : "'/Users/o'\\\\''neil/\\"x\\"/fuuz-sim' 'open'"`), plan.applets[0].source.split('\n')[1]);
});

test('Windows: Start Menu and Desktop .lnk to `<exe> open`, with the .ico; the Desktop one is optional', () => {
  const exe = 'C:\\Users\\Pat\\Downloads\\fuuz-sim-win-x64.exe';
  const dirs = { startMenu: 'C:\\Users\\Pat\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs', desktop: 'C:\\Users\\Pat\\OneDrive\\Desktop' };
  const home = 'C:\\Users\\Pat\\AppData\\Local\\FuuzSim';
  const plan = shortcutPlan({ platform: 'win32', launch: { command: exe, args: [] }, home, dirs, desktop: true });
  assert.deepEqual(plan.lnks.map(l => l.path), [dirs.startMenu + '\\Fuuz Kōjō.lnk', dirs.desktop + '\\Fuuz Kōjō.lnk']);
  const icon = home + '\\icons\\fuuz-kojo.ico';
  for (const l of plan.lnks) { assert.equal(l.target, exe); assert.equal(l.args, 'open'); assert.equal(l.icon, icon); }
  assert.equal(plan.files[0].path, icon);
  const ps = lnkScript(plan.lnks);
  /* WScript works on a plain-ASCII copy (it would drop the ō); PowerShell moves it into place */
  assert.ok(ps.includes("$tmp = 'C:\\Users\\Pat\\OneDrive\\Desktop\\.fuuz-sim-shortcut-1.lnk'"));
  assert.ok(ps.includes('$s = $sh.CreateShortcut($tmp)'));
  assert.ok(ps.includes("Move-Item -LiteralPath $tmp -Destination 'C:\\Users\\Pat\\OneDrive\\Desktop\\Fuuz Kōjō.lnk' -Force"));
  assert.ok(!/CreateShortcut\('[^']*ō/.test(ps), 'WScript never sees the ō');
  assert.ok(ps.includes("$s.TargetPath = '" + exe + "'"));
  assert.ok(ps.includes("$s.Arguments = 'open'"));
  assert.ok(ps.includes("$s.IconLocation = '" + icon + ",0'"));
  assert.ok(ps.includes("New-Item -ItemType Directory -Force -Path '" + dirs.startMenu + "'"));
  assert.equal((ps.match(/\$s\.Save\(\)/g) || []).length, 2);
  assert.ok(ps.includes("\"SAVED \" + 'C:\\Users\\Pat\\OneDrive\\Desktop\\Fuuz Kōjō.lnk'"), 'saves only what changed, and says so');
  assert.deepEqual(shortcutPlan({ platform: 'win32', launch: { command: exe, args: [] }, home, dirs, desktop: false }).lnks.map(l => l.path), [dirs.startMenu + '\\Fuuz Kōjō.lnk']);
});

test('Windows: development launch (node + app.cjs) and quotes in PowerShell strings', () => {
  const plan = shortcutPlan({ platform: 'win32', launch: { command: 'C:\\Program Files\\nodejs\\node.exe', args: ["D:\\dev\\o'brien\\dist\\runtime\\app.cjs"] }, home: 'C:\\h', dirs: { startMenu: 'C:\\sm', desktop: 'C:\\d' } });
  assert.equal(plan.lnks[0].args, "D:\\dev\\o'brien\\dist\\runtime\\app.cjs open");
  assert.ok(lnkScript(plan.lnks).includes("$s.Arguments = 'D:\\dev\\o''brien\\dist\\runtime\\app.cjs open'"));
});

test('Linux: a .desktop entry in ~/.local/share/applications', () => {
  const plan = shortcutPlan({ platform: 'linux', launch: { command: '/home/pat/my apps/fuuz-sim-linux-x64', args: [] }, home: '/home/pat/.local/share/fuuz-sim', dirs: { applications: '/home/pat/.local/share/applications', desktop: '/home/pat/Desktop' } });
  const entry = byName(plan, 'fuuz-kojo.desktop');
  assert.equal(entry.path, '/home/pat/.local/share/applications/fuuz-kojo.desktop');
  const text = content(entry);
  assert.match(text, /^\[Desktop Entry\]\nType=Application\n/);
  assert.ok(text.includes('\nExec="/home/pat/my apps/fuuz-sim-linux-x64" open\n'));
  assert.ok(text.includes('\nIcon=/home/pat/.local/share/fuuz-sim/icons/fuuz-kojo.png\n'));
  assert.ok(text.includes('\nTerminal=false\n'));
  assert.equal(plan.files.length, 2);
});

test('the icons are real PNG, ICO and ICNS files', () => {
  const p = png(32);
  assert.deepEqual([...p.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(p.readUInt32BE(16), 32);
  const i = ico([16, 32]);
  assert.equal(i.readUInt16LE(2), 1); assert.equal(i.readUInt16LE(4), 2);
  assert.equal(i.subarray(i.readUInt32LE(6 + 12), i.readUInt32LE(6 + 12) + 4).toString('latin1'), '\x89PNG');
  const n = icns();
  assert.equal(n.subarray(0, 4).toString(), 'icns');
  assert.equal(n.readUInt32BE(4), n.length);
  assert.ok(n.includes(Buffer.from('ic10')));
});

for (const platform of ['darwin', 'linux']) {
  test(platform + ': install is idempotent, the first start makes them once, uninstall removes them', { skip: platform === 'darwin' && process.platform !== 'darwin' && 'the macOS app is compiled with osacompile' }, () => {
    const root = tmp();
    try {
      const home = path.join(root, 'home'), dirs = { applications: path.join(root, 'Applications'), desktop: path.join(root, 'Desktop') };
      const launch = { command: path.join(root, 'bin', 'fuuz-sim'), args: [] };
      const opts = { home, launch, platform, dirs, runAfter: false };
      const first = installShortcuts({ ...opts, desktop: true });
      assert.ok(first.made.length >= 2);
      const again = installShortcuts({ ...opts, desktop: true });
      assert.equal(again.made.length, 0, 'nothing changed the second time');
      const shortcut = platform === 'darwin' ? path.join(dirs.applications, 'Fuuz Kōjō.app', 'Contents', 'MacOS', 'applet') : path.join(dirs.applications, 'fuuz-kojo.desktop');
      assert.ok(fs.existsSync(shortcut));
      if (process.platform !== 'win32') { assert.equal(fs.statSync(shortcut).mode & 0o111, 0o111, 'executable'); }
      if (platform === 'darwin') {
        assert.equal(fs.readlinkSync(path.join(dirs.desktop, 'Fuuz Kōjō')), path.join(dirs.applications, 'Fuuz Kōjō.app'));
        const plist = fs.readFileSync(path.join(dirs.applications, 'Fuuz Kōjō.app', 'Contents', 'Info.plist'), 'utf8');
        assert.match(plist, /<key>CFBundleIdentifier<\/key>\s*<string>com\.fuuz\.kojo<\/string>/);
        assert.match(plist, /<key>CFBundleName<\/key>\s*<string>Fuuz Kōjō<\/string>/);
        assert.equal(fs.readFileSync(path.join(dirs.applications, 'Fuuz Kōjō.app', 'Contents', 'Resources', 'applet.icns')).subarray(0, 4).toString(), 'icns');
      }
      assert.equal(shortcutsOnStart(opts), null, 'already made for this executable');
      const moved = { ...opts, launch: { command: path.join(root, 'elsewhere', 'fuuz-sim'), args: [] } };
      assert.ok(shortcutsOnStart(moved).made.length, 'remade when the executable moved');

      /* a Desktop file of the user's own with our name is not ours */
      fs.writeFileSync(path.join(root, 'keep.txt'), 'x');
      const r = uninstallShortcuts(moved);
      assert.ok(r.removed.length >= 2);
      assert.ok(!fs.existsSync(shortcut));
      assert.ok(!fs.existsSync(path.join(home, 'icons')));
      assert.equal(fs.readdirSync(dirs.desktop).length, 0);
      assert.equal(readState(home).installed, false);
      assert.equal(shortcutsOnStart(moved), null, 'not put back after an uninstall');
      assert.ok(fs.existsSync(path.join(root, 'keep.txt')));
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
}

test('macOS: uninstall leaves an app of the same name that is not ours', { skip: process.platform === 'win32' && 'POSIX paths' }, () => {
  const root = tmp();
  try {
    const dirs = { applications: path.join(root, 'Applications'), desktop: path.join(root, 'Desktop') };
    const other = path.join(dirs.applications, 'Fuuz Kōjō.app', 'Contents');
    fs.mkdirSync(other, { recursive: true });
    fs.writeFileSync(path.join(other, 'Info.plist'), '<plist><dict><key>CFBundleIdentifier</key><string>com.example.other</string></dict></plist>');
    fs.mkdirSync(dirs.desktop, { recursive: true });
    fs.writeFileSync(path.join(dirs.desktop, 'Fuuz Kōjō'), 'a file of the user');
    uninstallShortcuts({ home: path.join(root, 'home'), launch: { command: '/x', args: [] }, platform: 'darwin', dirs });
    assert.ok(fs.existsSync(path.join(other, 'Info.plist')));
    assert.ok(fs.existsSync(path.join(dirs.desktop, 'Fuuz Kōjō')));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('Windows: applyPlan hands the .lnk script to PowerShell', () => {
  const root = tmp();
  /* off Windows a Windows path is no place to write the icon to */
  const win = process.platform === 'win32';
  try {
    const plan = shortcutPlan({ platform: 'win32', launch: { command: 'C:\\f.exe', args: [] }, home: win ? root : 'C:\\h', dirs: { startMenu: 'C:\\sm', desktop: 'C:\\d' }, desktop: true, icons: win });
    let script = null;
    const r = applyPlan(plan, { runPowerShell: s => { script = s; return 'SAVED C:\\sm\\Fuuz Kōjō.lnk\r\nSAVED C:\\d\\Fuuz Kōjō.lnk\r\n'; }, runAfter: false });
    assert.deepEqual(applyPlan(plan, { runPowerShell: () => '', runAfter: false }).made, [], 'unchanged shortcuts are not counted');
    assert.ok(script.includes('CreateShortcut'));
    if (win) { assert.ok(fs.existsSync(plan.files[0].path)); }
    assert.deepEqual(r.made.filter(p => p.endsWith('.lnk')), ['C:\\sm\\Fuuz Kōjō.lnk', 'C:\\d\\Fuuz Kōjō.lnk']);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('the shortcuts are named from brand.mjs, and an install removes the ones an earlier name made', { skip: process.platform === 'win32' && 'POSIX paths' }, () => {
  assert.equal(BUNDLE_ID, 'com.fuuz.kojo');
  const root = tmp();
  try {
    const home = path.join(root, 'home'), dirs = { applications: path.join(root, 'apps'), desktop: path.join(root, 'Desktop') };
    const launch = { command: path.join(root, 'bin', 'fuuz-sim'), args: [] };
    fs.mkdirSync(home, { recursive: true }); fs.mkdirSync(dirs.applications, { recursive: true }); fs.mkdirSync(dirs.desktop, { recursive: true });
    const old = path.join(dirs.applications, 'fuuz-sim.desktop'), oldAlias = path.join(dirs.desktop, 'Fuuz Sim'), mine = path.join(dirs.desktop, 'Fuuz Sim notes');
    fs.writeFileSync(old, '[Desktop Entry]\nName=Fuuz Sim\n');
    fs.symlinkSync(old, oldAlias);
    fs.writeFileSync(mine, 'the user\'s own');
    fs.writeFileSync(path.join(home, 'shortcuts.json'), JSON.stringify({ installed: true, launch, desktop: true, paths: [old, oldAlias, mine.replace(' notes', ' gone')] }));
    const r = installShortcuts({ home, launch, platform: 'linux', dirs, desktop: false, runAfter: false });
    assert.deepEqual(r.removed.sort(), [old, oldAlias].sort());
    assert.ok(!fs.existsSync(old) && !fs.existsSync(oldAlias));
    assert.ok(fs.existsSync(mine));
    assert.match(fs.readFileSync(path.join(dirs.applications, 'fuuz-kojo.desktop'), 'utf8'), /\nName=Fuuz Kōjō\n/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('Windows: the shortcut script goes to PowerShell encoded, so Kōjō keeps its ō; output is UTF-8', () => {
  const a = psArgs("$s = 'Fuuz Kōjō.lnk'");
  assert.equal(a[a.length - 2], '-EncodedCommand');
  const text = Buffer.from(a[a.length - 1], 'base64').toString('utf16le');
  assert.match(text, /^\[Console\]::OutputEncoding = \[Text\.Encoding\]::UTF8\n/);
  assert.ok(text.includes("'Fuuz Kōjō.lnk'"));
});

test('first start after a rename: the shortcuts are remade under the new name, the old ones removed', { skip: process.platform === 'win32' && 'POSIX paths' }, () => {
  const root = tmp();
  try {
    const home = path.join(root, 'home'), dirs = { applications: path.join(root, 'apps'), desktop: path.join(root, 'Desktop') };
    const launch = { command: path.join(root, 'bin', 'fuuz-sim'), args: [] };
    fs.mkdirSync(home, { recursive: true }); fs.mkdirSync(dirs.applications, { recursive: true });
    const old = path.join(dirs.applications, 'fuuz-kojo-old.desktop');
    fs.writeFileSync(old, '[Desktop Entry]\nName=Fuuz Kojo\n');
    fs.writeFileSync(path.join(home, 'shortcuts.json'), JSON.stringify({ installed: true, launch, desktop: false, paths: [old] }));
    const r = shortcutsOnStart({ home, launch, platform: 'linux', dirs, runAfter: false });
    assert.ok(r, 'remade although the launch is the same');
    assert.equal(fs.existsSync(old), false);
    assert.match(fs.readFileSync(path.join(dirs.applications, 'fuuz-kojo.desktop'), 'utf8'), /\nName=Fuuz Kōjō\n/);
    assert.equal(shortcutsOnStart({ home, launch, platform: 'linux', dirs, runAfter: false }), null, 'then nothing until something changes');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('the icon is the Fuuz logo from fuuz-logo.svg over Kōjō; small sizes are the mark alone', () => {
  const at = (px, size, x, y) => { const o = (Math.round(y * size) * size + Math.round(x * size)) * 4; return [...px.subarray(o, o + 4)]; };
  const purple = c => c[2] > 180 && c[0] < 120 && c[3] === 255, white = c => c[0] > 200 && c[1] > 200 && c[2] > 200;
  const count = (px, size, y0, y1, f) => { let n = 0; for (let y = Math.floor(y0 * size); y < y1 * size; y++) { for (let x = 0; x < size; x++) { if (f(at(px, size, x / size, y / size))) { n++; } } } return n; };
  const big = drawIcon(128);
  assert.ok(count(big, 128, 0.25, 0.45, purple) > 20, 'the purple Fuuz mark is in the top row');
  assert.ok(count(big, 128, 0.25, 0.45, white) > 40, 'the white Fuuz word mark is in the top row');
  assert.ok(count(big, 128, 0.55, 0.75, white) > 60, 'Kōjō is below the rule');
  assert.equal(count(big, 128, 0.55, 0.75, purple), 0);
  const small = drawIcon(32);
  assert.ok(count(small, 32, 0.1, 0.9, purple) > 60, 'at 32 px the mark fills the icon');
  assert.deepEqual(drawIcon(64, { markOnly: true }).subarray(0, 4).length, 4);
});
