/*
 * a stand-in for cloudflared in the tunnel provider tests: `fake-cloudflared.mjs tunnel --no-autoupdate run`.
 * It records its arguments and whether TUNNEL_TOKEN came in FAKE_CF_OUT (one JSON line per start),
 * says it is connected the way cloudflared does, and stays up until stopped. With FAKE_CF_EXIT_FIRST=1
 * the first start exits after 200 ms (a crash, for the restart test).
 */
import fs from 'node:fs';

const out = process.env.FAKE_CF_OUT;
const prior = out && fs.existsSync(out) ? fs.readFileSync(out, 'utf8').split('\n').filter(Boolean).length : 0;
if (out) { fs.appendFileSync(out, JSON.stringify({ pid: process.pid, argv: process.argv.slice(2), token: process.env.TUNNEL_TOKEN || null }) + '\n'); }
console.error('INF Starting tunnel tunnelID=00000000-0000-0000-0000-000000000000');
setTimeout(() => console.error('INF Registered tunnel connection connIndex=0 location=test'), 50);
if (process.env.FAKE_CF_EXIT_FIRST === '1' && prior === 0) { setTimeout(() => process.exit(3), 200); }
process.on('SIGTERM', () => process.exit(0));
setInterval(() => {}, 1000);
