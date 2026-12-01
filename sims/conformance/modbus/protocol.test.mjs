/*
 * Modbus protocol conformance of the four Modbus sims, driven by pymodbus 3.x and raw MBAP frames (probe.py).
 *
 * Authorities (not vendored: Modbus Organization copyright; see SOURCES.md rows for area "modbus"):
 *   [AP]  MODBUS Application Protocol Specification V1.1b3 (2012-04-26)
 *         §4.1 p.5 PDU ≤ 253 bytes, TCP ADU ≤ 260 · §6.1-6.4 pp.11-17 quantities 1..2000 bits / 1..125 registers and
 *         the 01 → 03 → 02 → 04 checking order (state diagrams) · §6.12 p.30 FC16 1..123 · §6.21 pp.43-44 FC43/14 ·
 *         §7 pp.47-49 exception codes 01, 02, 03, 04, 06, 0A, 0B · §5.1 p.10 public codes (9 is unassigned)
 *   [TCP] MODBUS Messaging on TCP/IP Implementation Guide V1.0b (2006-10-24)
 *         §3.1.3 p.5 MBAP: transaction id and protocol id recopied by the server, length = following bytes,
 *         unit id recopied · §4.4.1.2 p.23 unit id: gateway routes by it, 0xFF (or 0) for a directly connected server
 *   [FENA] ABB FENA-01/-11/-21 user's manual 3AUA0000093568 Rev E (2018-03-14): p.99 two Modbus/TCP connections,
 *         pp.100-101 function codes 03, 06, 10h, 17h, 2Bh/0Eh, p.102 exception codes 01, 02, 03, 04, 06
 *   [LINK] Schneider Link150 user guide DOCA0110EN-08 (05/2025): p.54 response timeout 3 s (0.1-10 s),
 *         p.55 Modbus RTU devices need not be defined in the device list, p.56 serial local ID 1-247 and 255,
 *         p.60 32 connections
 * Behaviour the vendor documents do not state (Link150 0B vs 0A, FANUC / Productivity / EPMS gateway unit ids) is
 * checked against each app's own README / PROTOCOL.md, cited per sim below.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { SKIP, start, probe, hex, u16 } from './lib.mjs';

const rd = (fc, address, count, unit = 1) => ({ op: 'read', fc, unit, address, count });
const raw = (unit, pdu, o = {}) => ({ op: 'raw', unit, pdu, tid: o.tid ?? 0x1234, timeout: o.timeout ?? 2, length: o.length });
const req = (fc, a, q) => hex(fc, u16(a), u16(q));
const isExc = (r, fc, code) => r && r.pdu === hex(fc | 0x80, code);

/*
 * One profile per sim: a good register read, the documented function codes, a read that spans mapped and unmapped
 * addresses (with settings that make unmapped addresses an error, when the default reads them as 0), the largest
 * read the map allows, a register safe to write back, and the unit-id behaviour.
 */
const PROFILES = {
  'energy-link150': {
    doc: 'Link150 + 4 × PM5560 (apps/modbus-energy README "Gateway behaviour", PROTOCOL.md §1-2)',
    good: [3, 2999, 2],                     /* PM5560 register 3000, current A (float32) */
    supported: [3, 4, 6, 16, 43],
    unsupported: [9, 0x41],
    bits: true,
    span: [3, 3109, 4],                     /* 3110 frequency + two registers past the 3000-3111 block */
    unmapped: [3, 4999, 1],
    max: [3, 2999, 112],                    /* the whole 3000-3111 block */
    writeBack: null,                        /* every PM5560 register the sim serves is R or RWC (setup command only) */
    readOnly: [2999, 0],
    fc43: true
  },
  'energy-fena21': {
    doc: 'ACS880 + FENA-21 (apps/modbus-energy README "The drive"; [FENA])',
    good: [3, 50, 3],                       /* 400051-400053 status word, ACT1, ACT2 */
    supported: [3, 6, 16, 23, 43],
    unsupported: [1, 2, 4, 5, 15, 9],       /* [FENA] pp.100-101 lists only 03, 06, 10h, 17h, 2Bh */
    bits: false,
    span: [3, 105, 6],                      /* 01.06 … 01.11, across the unmapped 01.08 / 01.09 */
    unmapped: [3, 199, 1],
    max: [3, 50, 6],
    writeBack: 2,                           /* 400003 REF2 */
    fc43: true
  },
  'ai-datacenter': {
    doc: 'EPMS / BMS gateway (apps/ai-datacenter PROTOCOL.md §3, [DESIGN])',
    good: [4, 0, 23],
    supported: [3, 4, 6, 16],
    unsupported: [1, 2, 5, 15, 23, 43, 9],
    bits: false,
    span: [4, 20, 6], spanSettings: { unmapped: 'exception' },   /* site block is 0-22 */
    unmapped: [4, 50, 1], unmappedSettings: { unmapped: 'exception' },
    max: [4, 0, 125],
    writeBack: 1000                         /* CDU-A supply setpoint */
  },
  fanuc: {
    doc: 'R-30iB Plus HMI device (apps/modbus-fanuc-robot README, PROTOCOL.md §2.3, §8)',
    good: [3, 0, 10],
    supported: [1, 2, 3, 4, 5, 6, 15, 16],
    unsupported: [23, 43, 8, 22, 9],
    bits: true,
    span: [4, 6, 4], spanSettings: { unmapped: 'exception' },     /* GI[1..8] at 0-7 */
    unmapped: [4, 4500, 1], unmappedSettings: { unmapped: 'exception' },
    max: [3, 0, 125],
    writeBack: 9                            /* R[10] */
  },
  distillery: {
    doc: 'Productivity2000-style PLC (apps/modbus-distillery PROTOCOL.md §3)',
    good: [4, 0, 20],
    supported: [1, 2, 3, 4, 5, 6, 15, 16],
    unsupported: [23, 43, 8, 9],
    bits: true,
    span: 'end-of-input-map',
    unmapped: [4, 5000, 1],
    max: [4, 0, 125],
    writeBack: 0, writeWords: 2                /* SP_CookGrainKg, float32 setpoint */
  }
};

/* the end (exclusive) of the distillery's input-register map, from its own tags */
const WORDS = { float32: 2, int32: 2, uint32: 2, int16: 1, uint16: 1, bool: 1 };
const inputEnd = sim => Math.max(...sim.tags().filter(t => t.address?.table === 'input').map(t => +t.address.address + ((t.address.type || t.dataType) === 'string' ? Math.ceil((+t.address.length || 2) / 2) : WORDS[t.address.type || t.dataType] || 1) * (t.arrayLength || 1)));

for (const [name, P] of Object.entries(PROFILES)) {
  describe(`${name}: ${P.doc}`, { skip: SKIP }, () => {
    let s;
    before(async () => { s = await start(name); });
    after(async () => { await s?.stop(); });

    test('MBAP: transaction and protocol id recopied, length = PDU + 1, unit id echoed, byte count = 2 × quantity [TCP §3.1.3, AP §6.3]', async () => {
      const [fc, a, q] = P.good;
      const [r] = await probe(s.port, [raw(1, req(fc, a, q), { tid: 0xBEEF })]);
      assert.equal(r.tid, 0xBEEF);
      assert.equal(r.pid, 0);
      assert.equal(r.unit, 1);
      assert.equal(r.len, r.pdu.length / 2 + 1);
      assert.equal(r.pdu.slice(0, 4), hex(fc, q * 2));
      assert.equal(r.pdu.length / 2, 2 + q * 2);
    });

    test('pipelined requests on one connection: each answer carries its own transaction id, in order [TCP §3.1.3]', async () => {
      const [fc, a, q] = P.good;
      const [{ frames }] = await probe(s.port, [{ op: 'pipeline', frames: [1, 2, 3].map(t => ({ unit: 1, tid: 0x7000 + t, pdu: req(fc, a, q) })) }]);
      assert.deepEqual(frames.map(f => f.tid), [0x7001, 0x7002, 0x7003]);
    });

    test(`documented function codes answer; ${P.unsupported.join(', ')} → exception 01 [AP §7]`, async () => {
      const rs = await probe(s.port, P.unsupported.map(fc => raw(1, req(fc, 0, 1))));
      P.unsupported.forEach((fc, i) => assert.ok(isExc(rs[i], fc, 1), `FC ${fc}: ${JSON.stringify(rs[i])}`));
      const [fc, a, q] = P.good;
      const [ok] = await probe(s.port, [rd(fc, a, q)]);
      assert.ok(ok.ok, JSON.stringify(ok));
    });

    test('quantity 0 and 126 → 03; quantity is checked before the address (126 at an unmapped address is still 03) [AP §6.3/6.4 state diagrams]', async () => {
      const fc = P.good[0];
      const [unFc, unA] = [P.unmapped[0], P.unmapped[1]];
      const probes = [raw(1, req(fc, P.good[1], 0)), raw(1, req(fc, P.good[1], 126)), raw(1, req(unFc, unA, 126)), raw(1, req(fc, 0xFFFF, 0))];
      if (P.bits) { probes.push(raw(1, req(1, 0, 2001)), raw(1, req(1, 0, 0))); }
      if (P.supported.includes(16)) { probes.push(raw(1, hex(16, u16(0), u16(124), 248))); probes.push(raw(1, hex(16, u16(0), u16(2), 3, [0, 0, 0]))); }
      const rs = await probe(s.port, probes);
      assert.ok(isExc(rs[0], fc, 3), 'quantity 0: ' + JSON.stringify(rs[0]));
      assert.ok(isExc(rs[1], fc, 3), 'quantity 126: ' + JSON.stringify(rs[1]));
      assert.ok(isExc(rs[2], unFc, 3), 'quantity 126 at an unmapped address: ' + JSON.stringify(rs[2]));
      assert.ok(isExc(rs[3], fc, 3), 'quantity 0 at 65535: ' + JSON.stringify(rs[3]));
      let i = 4;
      if (P.bits) { assert.ok(isExc(rs[i++], 1, 3), 'FC01 quantity 2001'); assert.ok(isExc(rs[i++], 1, 3), 'FC01 quantity 0'); }
      if (P.supported.includes(16)) { assert.ok(isExc(rs[i++], 16, 3), 'FC16 quantity 124 (max 123)'); assert.ok(isExc(rs[i++], 16, 3), 'FC16 byte count ≠ 2 × quantity'); }
    });

    test('02 illegal data address: start + quantity past 65535, an unmapped address, a read spanning mapped and unmapped registers [AP §6.3, §7]', async () => {
      const fc = P.good[0];
      if (P.spanSettings || P.unmappedSettings) { s.sim.setSettings({ ...P.spanSettings, ...P.unmappedSettings }); }
      try {
        let span = P.span;
        if (span === 'end-of-input-map') { const end = inputEnd(s.sim); span = [4, end - 1, 3]; }
        const rs = await probe(s.port, [rd(fc, 0xFFFF, 2), rd(...P.unmapped), rd(...span), rd(span[0], span[1], 1)]);
        assert.equal(rs[0].exc, 2, 'past 65535: ' + JSON.stringify(rs[0]));
        assert.equal(rs[1].exc, 2, 'unmapped: ' + JSON.stringify(rs[1]));
        assert.equal(rs[2].exc, 2, 'spanning read: ' + JSON.stringify(rs[2]));
        assert.ok(rs[3].ok, 'the mapped first register alone reads: ' + JSON.stringify(rs[3]));
      } finally {
        if (P.spanSettings || P.unmappedSettings) { s.sim.setSettings(Object.fromEntries(Object.keys({ ...P.spanSettings, ...P.unmappedSettings }).map(k => [k, name === 'distillery' ? 'range' : 'zero']))); }
      }
    });

    test('largest read the map allows fits the PDU limit (≤ 253 bytes, MBAP length ≤ 254); an MBAP length over 254 gets no Modbus reply [AP §4.1]', async () => {
      const [fc, a, q] = P.max;
      const [r, big] = await probe(s.port, [raw(1, req(fc, a, q)), raw(1, req(fc, a, 1) + '00'.repeat(250), { length: 255, timeout: 1.5 })]);
      assert.equal(r.pdu.slice(0, 2), hex(fc), JSON.stringify(r).slice(0, 200));
      assert.ok(r.pdu.length / 2 <= 253 && r.len <= 254);
      assert.ok(big.noReply || big.closed, 'over-long ADU: ' + JSON.stringify(big));
    });

    test('a write echoes the request (FC06 / FC16 normal response) or is refused on a read-only register [AP §6.6, §6.12]', async () => {
      if (P.writeBack === null) {
        const [r6, r16] = await probe(s.port, [{ op: 'write', fc: 6, unit: 1, address: P.readOnly[0], values: [0] }, { op: 'write', fc: 16, unit: 1, address: P.readOnly[0], values: [0, 0] }]);
        assert.equal(r6.exc, 2, JSON.stringify(r6));
        assert.equal(r16.exc, 2, JSON.stringify(r16));
        return;
      }
      const a = P.writeBack, n = P.writeWords || 1;
      const [cur] = await probe(s.port, [rd(3, a, n)]);
      const v = cur.values;
      const [r16, r6] = await probe(s.port, [raw(1, hex(16, u16(a), u16(n), 2 * n, v.flatMap(u16))), ...(n === 1 ? [raw(1, hex(6, u16(a), u16(v[0])))] : [])]);
      assert.equal(r16.pdu, hex(16, u16(a), u16(n)), 'FC16 echo: address + quantity ' + JSON.stringify(r16));
      if (n === 1) { assert.equal(r6.pdu, hex(6, u16(a), u16(v[0])), 'FC06 echo ' + JSON.stringify(r6)); }
    });

    test(P.fc43 ? 'FC43/14: basic stream (objects 0-2), individual access to an unknown object → 02, unknown read code → 03, a higher level than conformity answers at the device level [AP §6.21]'
      : 'FC43 is not offered → 01', async () => {
      if (!P.fc43) { const [r] = await probe(s.port, [raw(1, hex(43, 14, 1, 0))]); assert.ok(isExc(r, 43, 1), JSON.stringify(r)); return; }
      const [basic, unknownObj, badCode, extended, restart] = await probe(s.port, [
        { op: 'devid', unit: 1, code: 1, object: 0 }, raw(1, hex(43, 14, 4, 0x55)), raw(1, hex(43, 14, 5, 0)), raw(1, hex(43, 14, 3, 0)), raw(1, hex(43, 14, 1, 0x50))]);
      assert.deepEqual(Object.keys(basic.objects).sort(), ['0', '1', '2']);
      assert.ok([0x81, 0x82, 0x83, 0x01, 0x02, 0x03].includes(basic.conformity));
      assert.ok(isExc(unknownObj, 43, 2), 'individual access to an unknown object: ' + JSON.stringify(unknownObj));
      assert.ok(isExc(badCode, 43, 3), 'read device id code 5: ' + JSON.stringify(badCode));
      assert.equal(extended.pdu.slice(0, 6), hex(43, 14, 3), 'code 03 (extended) is answered, at the device level: ' + JSON.stringify(extended));
      assert.equal(restart.pdu.slice(0, 2), hex(43), 'stream access from an unknown object restarts at object 0: ' + JSON.stringify(restart));
    });
  });
}

/* ───────────────────────── unit-id handling, per each sim's documented behaviour ───────────────────────── */

describe('unit ids', { skip: SKIP }, () => {
  test('Link150: units 1-4 route to the meters; unit 0 (broadcast) gets no reply; an absent unit → 0B after the 3 s response timeout; 0A when configured; an unplugged meter → 0B [TCP §4.4.1.2, AP §7 p.49, LINK p.54-55, app README]', async () => {
    const s = await start('energy-link150');
    try {
      const rs = await probe(s.port, [
        ...[1, 2, 3, 4].map(u => raw(u, req(3, 89, 1))),
        raw(0, req(3, 89, 1), { timeout: 1.5 }),
        raw(255, req(3, 89, 1), { timeout: 5 })
      ]);
      for (let i = 0; i < 4; i++) { assert.equal(rs[i].pdu, hex(3, 2, u16(15235)), `unit ${i + 1}: PM5560 product id`); assert.equal(rs[i].unit, i + 1, 'unit id echoed'); }
      assert.ok(rs[4].noReply, 'broadcast: ' + JSON.stringify(rs[4]));
      assert.ok(isExc(rs[5], 3, 0x0B), 'unit 255 (nothing on the bus): ' + JSON.stringify(rs[5]));
      const t0 = Date.now();
      const [miss] = await probe(s.port, [raw(9, req(3, 89, 1), { timeout: 5 })]);
      assert.ok(isExc(miss, 3, 0x0B) && Date.now() - t0 >= 3000, `unit 9 → 0B after ≥ 3 s: ${JSON.stringify(miss)} in ${Date.now() - t0} ms`);
      s.sim.setSettings({ missingUnit: 'exception0A' });
      const t1 = Date.now();
      const [path] = await probe(s.port, [raw(9, req(3, 89, 1))]);
      assert.ok(isExc(path, 3, 0x0A) && Date.now() - t1 < 2500, '0A at once: ' + JSON.stringify(path));
      const units = s.sim.cfg.settings.units.map(u => (u.unit === 3 ? { ...u, present: false } : u));
      s.sim.setSettings({ missingUnit: 'exception0B', units, serialTimeoutMs: 500 });
      const [off] = await probe(s.port, [raw(3, req(3, 89, 1))]);
      assert.ok(isExc(off, 3, 0x0B), 'unplugged meter: ' + JSON.stringify(off));
    } finally { await s.stop(); }
  });

  test('FENA-21: a directly connected server answers unit ids 0, 1, 7 and 255 alike [TCP §4.4.1.2, app README "any unit id answers"]', async () => {
    const s = await start('energy-fena21');
    try {
      const rs = await probe(s.port, [0, 1, 7, 255].map(u => raw(u, req(3, 0, 1))));
      rs.forEach((r, i) => { assert.equal(r.pdu.slice(0, 4), hex(3, 2), JSON.stringify(r)); assert.equal(r.unit, [0, 1, 7, 255][i]); });
    } finally { await s.stop(); }
  });

  test('EPMS gateway: 0, 1, 255 = consolidated map; 11 = CDU-A rebased to 0; an empty unit id gets no reply [app PROTOCOL.md §3]', async () => {
    const s = await start('ai-datacenter');
    try {
      const rs = await probe(s.port, [raw(0, req(4, 10, 1)), raw(1, req(4, 10, 1)), raw(255, req(4, 10, 1)), raw(1, req(4, 100, 1)), raw(11, req(4, 0, 1)), raw(99, req(4, 0, 1), { timeout: 1.5 })]);
      assert.equal(rs[0].pdu, rs[1].pdu); assert.equal(rs[2].pdu, rs[1].pdu);
      assert.equal(rs[4].pdu, rs[3].pdu, 'CDU-A status at unit 11 address 0 = unit 1 address 100');
      assert.ok(rs[5].noReply, JSON.stringify(rs[5]));
    } finally { await s.stop(); }
  });

  for (const name of ['fanuc', 'distillery']) {
    test(`${name}: any unit id answers by default; strict drops other ids without a reply [app PROTOCOL.md]`, async () => {
      const s = await start(name);
      try {
        const rs = await probe(s.port, [0, 1, 2, 255].map(u => raw(u, req(3, 0, 1))));
        rs.forEach(r => assert.equal(r.pdu.slice(0, 4), hex(3, 2), JSON.stringify(r)));
        s.sim.setSettings({ unitIdPolicy: 'strict' });
        const [one, two] = await probe(s.port, [raw(1, req(3, 0, 1)), raw(2, req(3, 0, 1), { timeout: 1.5 })]);
        assert.equal(one.pdu.slice(0, 4), hex(3, 2));
        assert.ok(two.noReply, JSON.stringify(two));
      } finally { await s.stop(); }
    });
  }
});
