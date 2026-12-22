/* opcua-pki.ts: trust any client certificate in memory (the simulators' default), nothing written to the store */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { trustAnyClientCertificate, trustAnyVerdict } from '../src/index.ts';

const CODES = { Good: { name: 'Good' }, BadCertificateUntrusted: { name: 'BadCertificateUntrusted' }, BadCertificateTimeInvalid: { name: 'BadCertificateTimeInvalid' }, BadCertificateInvalid: { name: 'BadCertificateInvalid' }, BadSecurityChecksFailed: { name: 'BadSecurityChecksFailed' } };

/* a stand-in for node-opcua's OPCUACertificateManager: verifyCertificate answers from a table; the store's own
   checkCertificate / trustCertificate / rejectCertificate record that they were called (they write files) */
function fakeStore(verdicts) {
  const writes = [];
  return {
    writes,
    untrustUnknownCertificate: true,
    async verifyCertificate(cert, options) { assert.equal(options.acceptCertificateWithValidIssuerChain, true); return verdicts[String(Array.isArray(cert) ? cert[0] : cert)] ?? 'BadCertificateUntrusted'; },
    checkCertificate() { writes.push('checkCertificate'); return Promise.resolve(CODES.Good); },
    async trustCertificate(c) { writes.push('trust ' + c); },
    async rejectCertificate(c) { writes.push('reject ' + c); }
  };
}

test('verdicts: an unknown certificate, or one with no CRL, is Good; every other verdict keeps its status', () => {
  assert.equal(trustAnyVerdict('BadCertificateUntrusted', CODES), CODES.Good);
  assert.equal(trustAnyVerdict('BadCertificateRevocationUnknown', CODES), CODES.Good);
  assert.equal(trustAnyVerdict('Good', CODES), CODES.Good);
  assert.equal(trustAnyVerdict('BadCertificateTimeInvalid', CODES), CODES.BadCertificateTimeInvalid);
  assert.equal(trustAnyVerdict('BadSecurityChecksFailed', CODES), CODES.BadSecurityChecksFailed);
  assert.equal(trustAnyVerdict('SomethingNew', CODES), CODES.BadCertificateInvalid, 'an unknown verdict is refused');
});

test('checkCertificate accepts many distinct unknown certificates without writing any (promise form)', async () => {
  const cm = trustAnyClientCertificate(fakeStore({}), CODES);
  assert.equal(cm.untrustUnknownCertificate, false, 'a trust-status lookup must not file it in pki/rejected');
  for (let i = 0; i < 200; i++) { assert.equal(await cm.checkCertificate(Buffer.from('client-' + i)), CODES.Good); }
  assert.deepEqual(cm.writes, []);
});

test('checkCertificate keeps the callback form, and refuses what the store refuses', async () => {
  const cm = trustAnyClientCertificate(fakeStore({ expired: 'BadCertificateTimeInvalid', forged: 'BadSecurityChecksFailed' }), CODES);
  const viaCallback = c => new Promise((res, rej) => { assert.equal(cm.checkCertificate(c, (e, s) => (e ? rej(e) : res(s))), undefined); });
  assert.equal(await viaCallback(Buffer.from('new')), CODES.Good);
  assert.equal(await viaCallback(Buffer.from('expired')), CODES.BadCertificateTimeInvalid);
  assert.equal(await cm.checkCertificate([Buffer.from('forged'), Buffer.from('issuer')]), CODES.BadSecurityChecksFailed);
  assert.deepEqual(cm.writes, []);
});

test('a store error reaches the caller', async () => {
  const cm = trustAnyClientCertificate({ untrustUnknownCertificate: true, async verifyCertificate() { throw new Error('store broken'); } }, CODES);
  await assert.rejects(cm.checkCertificate(Buffer.from('x')), /store broken/);
  await assert.rejects(new Promise((res, rej) => cm.checkCertificate(Buffer.from('x'), (e, s) => (e ? rej(e) : res(s)))), /store broken/);
});
