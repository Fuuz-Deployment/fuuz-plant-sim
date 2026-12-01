/*
 * Independent OPC UA client: asyncua (python-opcua's successor, sims/.venv-test) over Basic256Sha256 /
 * SignAndEncrypt with a user name, as a real NX102 at unit 1.68 requires. Skipped without asyncua.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { start, sleep, python, runPy, OPERATOR, OBSERVER } from './lib.mjs';

const PY = python('asyncua');

const SCRIPT = `
import sys, json, asyncio, logging
from pathlib import Path
from asyncua import Client, ua
from asyncua.crypto.security_policies import SecurityPolicyBasic256Sha256
logging.disable(logging.CRITICAL)
url, pki, op_user, op_pw, ob_user, ob_pw = sys.argv[1:7]
OMRON = 'urn:OMRON:NxOpcUaServer:FactoryAutomation'

async def connect(user, pw):
    c = Client(url=url, timeout=10)
    c.application_uri = 'urn:plant-sims:omron-nx:asyncua-test'
    key, cert = Path(pki) / 'key.pem', Path(pki) / 'cert.der'
    await c.setup_self_signed_certificate(key, cert)
    await c.set_security(SecurityPolicyBasic256Sha256, str(cert), str(key), mode=ua.MessageSecurityMode.SignAndEncrypt)
    c.set_user(user); c.set_password(pw)
    await c.connect()
    return c

async def main():
    R = {}
    # endpoints as an anonymous discovery client sees them
    d = Client(url=url, timeout=10)
    eps = await d.connect_and_get_server_endpoints()
    R['policies'] = sorted({e.SecurityPolicyUri.split('#')[1] for e in eps})
    R['modes'] = sorted({e.SecurityMode.name for e in eps})
    R['tokens'] = sorted({t.TokenType.name for e in eps for t in e.UserIdentityTokens})
    c = await connect(op_user, op_pw)
    try:
        nsa = await c.get_namespace_array()
        R['ns'] = nsa.index(OMRON)
        ns = R['ns']
        ctrl = await c.nodes.objects.get_child([f'{ns}:DeviceSet', f'{ns}:Configuration', f'{ns}:Resources', f'{ns}:FlowWrap1'])
        R['ctrl'] = ctrl.nodeid.to_string()
        gv = await ctrl.get_child(f'{ns}:GlobalVars')
        names = [ (await n.read_browse_name()).Name for n in await gv.get_children() ]
        R['nvars'] = len(names)
        R['mode'] = await (await ctrl.get_child([f'{ns}:DeviceStatus', f'{ns}:Mode'])).read_value()
        R['error'] = await (await ctrl.get_child([f'{ns}:DeviceStatus', f'{ns}:ErrorStatus'])).read_value()
        types = {}
        for v in ['FW_State', 'FW_AlarmCode', 'FW_PackRate', 'FW_TotalCount', 'FW_EnergyTotal', 'FW_CycleTime', 'FW_AlarmText', 'FW_ShiftStart', 'Sts_Running', 'FW_AlarmWords']:
            dv = await c.get_node(ua.NodeId(v, ns)).read_data_value()
            types[v] = dv.Value.VariantType.name
        R['types'] = types
        R['pack'] = await c.get_node(ua.NodeId('FW_PackRate', ns)).read_value()
        R['words'] = await c.get_node(ua.NodeId('FW_AlarmWords', ns)).read_value()
        await c.get_node(ua.NodeId('SP_CutLength', ns)).write_value(ua.DataValue(ua.Variant(175.0, ua.VariantType.Float)))
        R['cut'] = await c.get_node(ua.NodeId('SP_CutLength', ns)).read_value()
        R['product'] = await (await c.nodes.server.get_child(['0:ServerStatus', '0:BuildInfo', '0:ProductName'])).read_value()
        R['maker'] = await (await c.nodes.server.get_child(['0:ServerStatus', '0:BuildInfo', '0:ManufacturerName'])).read_value()
    finally:
        await c.disconnect()
    o = await connect(ob_user, ob_pw)
    try:
        try:
            await o.get_node(ua.NodeId('SP_CutLength', R['ns'])).write_value(ua.DataValue(ua.Variant(150.0, ua.VariantType.Float)))
            R['observerWrite'] = 'Good'
        except ua.UaStatusCodeError as e:
            R['observerWrite'] = type(e).__name__
    finally:
        await o.disconnect()
    try:
        a = Client(url=url, timeout=10)
        await a.connect()
        R['anonymous'] = 'accepted'
        await a.disconnect()
    except Exception as e:
        R['anonymous'] = type(e).__name__
    print(json.dumps(R, default=str))

asyncio.run(main())
`;

test('asyncua: Basic256Sha256 SignAndEncrypt + user name; tree, types, Operator write, Observer refused, anonymous refused', { skip: PY ? false : 'python with asyncua not installed (sims/.venv-test)' }, async () => {
  const p = await start('omron-nx102-9000');
  const pki = path.join(p.tmp, 'asyncua-pki');
  fs.mkdirSync(pki, { recursive: true });
  try {
    await sleep(300);
    const out = await runPy(PY, SCRIPT, [`opc.tcp://127.0.0.1:${p.opcua.port}/`, pki, OPERATOR.userName, OPERATOR.password, OBSERVER.userName, OBSERVER.password], 120000);
    assert.deepEqual(out.policies, ['Aes128_Sha256_RsaOaep', 'Aes256_Sha256_RsaPss', 'Basic256Sha256']);
    assert.deepEqual(out.modes, ['Sign', 'SignAndEncrypt']);
    assert.ok(!out.tokens.includes('Anonymous') && out.tokens.includes('UserName'), out.tokens.join(','));
    assert.equal(out.ns, 4);
    assert.equal(out.ctrl, 'ns=4;s=FlowWrap1');
    assert.equal(out.nvars, 57);
    assert.equal(out.mode, 'RUN');
    assert.equal(out.error, 'NoError');
    assert.deepEqual(out.types, { FW_State: 'Int16', FW_AlarmCode: 'UInt16', FW_PackRate: 'Float', FW_TotalCount: 'UInt32', FW_EnergyTotal: 'Double', FW_CycleTime: 'Double', FW_AlarmText: 'String', FW_ShiftStart: 'DateTime', Sts_Running: 'Boolean', FW_AlarmWords: 'UInt16' });
    assert.equal(typeof out.pack, 'number');
    assert.equal(out.words.length, 4);
    assert.equal(out.cut, 175);
    assert.equal(p.sim.get('SP_CutLength').value, 175);
    assert.equal(out.product, 'NX102-9000');
    assert.equal(out.maker, 'OMRON Corporation');
    assert.equal(out.observerWrite, 'BadUserAccessDenied');
    assert.notEqual(out.anonymous, 'accepted');
  } finally { await p.stop(); }
});
