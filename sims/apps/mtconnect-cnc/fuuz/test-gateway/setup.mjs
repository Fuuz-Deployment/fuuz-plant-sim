#!/usr/bin/env node
// Seeds the test gateway's config.json: UI port 5800, config sync 60 s, auto-update off. No credentials are
// involved (the gateway keeps those in its own keystore after you pair it). Re-running keeps an existing file.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '.gatewaydata', 'appData');
fs.mkdirSync(dir, { recursive: true });
fs.mkdirSync(path.join(dir, '..', 'drivers'), { recursive: true });
const file = path.join(dir, 'config.json');
if (fs.existsSync(file)) { console.log('kept', file); process.exit(0); }
const config = { port: 5800, listenAddress: '0.0.0.0', autoUpdate: false, logLevel: 'info', logRetentionInDays: 7,
  statusSyncIntervalSeconds: 30, configSyncIntervalSeconds: 60,
  http: { keepAlive: { rejectUnauthorized: true } } };
fs.writeFileSync(file, JSON.stringify(config, null, 2) + '\n');
console.log('wrote', file);
