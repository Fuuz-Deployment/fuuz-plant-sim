#!/usr/bin/env node
/*
 * npm run dev:mock — the mock control API plus Vite (hot reload), with /api/sim/* proxied to the
 * mock. Open the URL Vite prints. MOCK_PORT (4951) and VITE_PORT (5174) override the ports.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMock } from './server.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const mock = createMock();
const url = await mock.listen(Number(process.env.MOCK_PORT || 4951));
console.log('[mock] control API on ' + url);
process.env.SIM_URL = url;

const { createServer } = await import('vite');
const vite = await createServer({ configFile: path.join(HERE, '..', 'vite.config.js'), root: path.join(HERE, '..') });
await vite.listen();
vite.printUrls();

const stop = async () => { await vite.close(); await mock.close(); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
