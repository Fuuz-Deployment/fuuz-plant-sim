#!/usr/bin/env node
import { main } from './server.mjs';

main().catch(e => { console.error('[netctl] FATAL ' + e.message); process.exit(1); });
