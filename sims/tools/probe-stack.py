"""Probe every device of the running plant-sims stack through its host ports with independent clients.

    sims/.venv-test/Scripts/python.exe tools/probe-stack.py      (after: docker compose up -d)
"""
import asyncio, json, struct, sys, urllib.request

results = []
def ok(name, detail): results.append(('OK  ', name, detail))
def bad(name, detail): results.append(('FAIL', name, detail))

async def opcua(name, url, path_hint):
    from asyncua import Client
    try:
        async with Client(url=url, timeout=10) as c:
            ns = await c.get_namespace_array()
            objs = await c.nodes.objects.get_children()
            names = [(await o.read_browse_name()).Name for o in objs]
            app = await (await c.nodes.server.get_child(['0:ServerStatus', '0:BuildInfo', '0:ProductName'])).read_value()
            ok(name, f'{len(ns)} namespaces, objects={names[:6]}, product={app}')
    except Exception as e:
        bad(name, f'{type(e).__name__}: {e}')

def s7(name, port, slot):
    import snap7
    try:
        c = snap7.client.Client(); c.connect('127.0.0.1', 0, slot, port)
        i = c.get_cpu_info()
        db = c.db_read(1, 0, 4)
        ok(name, f'{i.ModuleTypeName.decode().strip()} | AS={i.ASName.decode().strip()} | {c.get_cpu_state()} | pdu {c.get_pdu_length()} | DB1.0..3={db.hex()}')
        c.disconnect()
    except Exception as e:
        bad(name, f'{type(e).__name__}: {e}')

def logix(name, port):
    try:
        from pycomm3 import LogixDriver
        with LogixDriver(f'127.0.0.1:{port}/0') as p:
            first = [t for t in p.tags if not t.startswith('Program:')][:3]
            vals = p.read(*first)
            vals = vals if isinstance(vals, list) else [vals]
            ok(name + ' pycomm3', f"{p.info.get('product_name')} rev {p.info['revision']['major']}.{p.info['revision']['minor']} | {len(p.tags)} tags | " + ', '.join(f'{v.tag}={v.value}' for v in vals))
    except Exception as e:
        bad(name + ' pycomm3', f'{type(e).__name__}: {e}')
    try:
        from pylogix import PLC
        with PLC() as comm:
            comm.IPAddress = '127.0.0.1'; comm.Port = port
            tl = comm.GetTagList()
            ok(name + ' pylogix', f'GetTagList status={tl.Status}, {len(tl.Value or [])} tags')
    except Exception as e:
        bad(name + ' pylogix', f'{type(e).__name__}: {e}')

def modbus(name, port):
    try:
        from pymodbus.client import ModbusTcpClient
        c = ModbusTcpClient('127.0.0.1', port=port); c.connect()
        uo = c.read_discrete_inputs(21000, count=8, device_id=1).bits[:8]
        r = c.read_holding_registers(0, count=4, device_id=1).registers
        ok(name, f'UO1..8={["1" if b else "0" for b in uo]} R[1..4]={r}')
        c.close()
    except Exception as e:
        bad(name, f'{type(e).__name__}: {e}')

def mtc(name, port, prefix=''):
    try:
        x = urllib.request.urlopen(f'http://127.0.0.1:{port}{prefix}/probe', timeout=8).read().decode()
        import re
        hdr = re.search(r'<Header[^>]*>', x).group(0)
        dev = re.search(r'<Device [^>]*>', x).group(0)
        cur = urllib.request.urlopen(f'http://127.0.0.1:{port}{prefix}/current', timeout=8).read().decode()
        ex = re.search(r'<Execution[^>]*>([^<]*)<', cur)
        ok(name, f"sender={re.search(r'sender=\"([^\"]*)', hdr).group(1)} version={re.search(r'version=\"([^\"]*)', hdr).group(1)} device={re.search(r'name=\"([^\"]*)', dev).group(1)} execution={ex.group(1) if ex else '?'}")
    except Exception as e:
        bad(name, f'{type(e).__name__}: {e}')

def omron_modbus(name, port):
    # Omron NJ/NX / CP2E Modbus server program: holding = D, coils = W bits, 32-bit lower word first
    try:
        from pymodbus.client import ModbusTcpClient
        c = ModbusTcpClient('127.0.0.1', port=port); c.connect()
        r = c.read_holding_registers(0, count=28, device_id=1).registers
        b = c.read_coils(16, count=8, device_id=1).bits[:8]
        rate = struct.unpack('<f', struct.pack('<HH', r[4], r[5]))[0]
        ok(name, f'FW_State={r[0]} AlarmCode={r[1]} PackRate={rate:.1f}ppm Total={r[24] | (r[25] << 16)} W1={["1" if x else "0" for x in b]}')
        c.close()
    except Exception as e:
        bad(name, f'{type(e).__name__}: {e}')

async def omron_opcua(name, url):
    # NJ/NX built-in OPC UA server: Basic256Sha256 SignAndEncrypt + user name (anonymous prohibited); preset test user
    import tempfile, pathlib
    from asyncua import Client, ua
    from asyncua.crypto.security_policies import SecurityPolicyBasic256Sha256
    try:
        c = Client(url=url, timeout=10)
        c.application_uri = 'urn:plant-sims:probe-stack'
        d = pathlib.Path(tempfile.gettempdir()) / 'plant-sims-probe-pki'
        await c.setup_self_signed_certificate(d / 'key.pem', d / 'cert.der')
        await c.set_security(SecurityPolicyBasic256Sha256, str(d / 'cert.der'), str(d / 'key.pem'), mode=ua.MessageSecurityMode.SignAndEncrypt)
        c.set_user('fuuzgw'); c.set_password('PlantSim2026')
        async with c:
            ns = (await c.get_namespace_array()).index('urn:OMRON:NxOpcUaServer:FactoryAutomation')
            prod = await (await c.nodes.server.get_child(['0:ServerStatus', '0:BuildInfo', '0:ProductName'])).read_value()
            rate = await c.get_node(ua.NodeId('FW_PackRate', ns)).read_value()
            oee = await c.get_node(ua.NodeId('FW_OEE', ns)).read_value()
            ok(name, f'{prod} ns={ns} FW_PackRate={rate:.1f} FW_OEE={oee}')
    except Exception as e:
        bad(name, f'{type(e).__name__}: {e}')

async def main():
    await opcua('opcua-food-plant :4841', 'opc.tcp://127.0.0.1:4841/UA/FoodPlant', 'ENT-ACME')
    await opcua('opcua-mes        :4842', 'opc.tcp://127.0.0.1:4842/UA/MES', 'JobManagement')
    s7('s7-1516          :102  ', 102, 1)
    s7('s7-1215c         :10242', 10242, 1)
    logix('logix-l83e       :44818', 44818)
    logix('logix-l330er     :44819', 44819)
    modbus('robot            :5502 ', 5502)
    mtc('cnc-fanuc-lathe  :5021 ', 5021)
    mtc('cnc-haas-vf2     :5022 ', 5022)
    mtc('cnc-haas-st20    :5023 ', 5023)
    mtc('cnc-mori-nhx5000 :5024 ', 5024)
    await omron_opcua('omron-nx102 ua   :4945 ', 'opc.tcp://127.0.0.1:4945/')
    omron_modbus('omron-nx102 mb   :5545 ', 5545)
    omron_modbus('omron-cp2e  mb   :5546 ', 5546)
asyncio.run(main())
for r in results: print(*r, sep='  ')
