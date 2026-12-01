"""
Modbus probe for the conformance suite: pymodbus 3.x as the independent client, plus a raw MBAP socket for the
frames a client library will not build (bad quantities, unknown function codes, pipelined requests).

    python -I probe.py <port> <plan.json>      prints one JSON line: a result per probe, in plan order

Probe ops (all addresses 0-based wire addresses):
    {"op": "read",   "fc": 1|2|3|4, "unit": u, "address": a, "count": n}
    {"op": "write",  "fc": 5|6|15|16, "unit": u, "address": a, "values": [...]}
    {"op": "rw",     "unit": u, "read": [a, n], "write": a, "values": [...]}          FC23
    {"op": "devid",  "unit": u, "code": 1|2|4, "object": id}                         FC43 / MEI 14
    {"op": "raw",    "unit": u, "tid": t, "pdu": "hex", "timeout": s, "length": override MBAP length}
    {"op": "pipeline", "frames": [{"unit", "tid", "pdu"}], "timeout": s}           several requests in one write
    {"op": "sleep",  "s": seconds}
Results: {"ok": true, "values": [...]} | {"exc": code, "fc": fc} | {"noReply": true} | {"closed": true} |
raw: {"tid", "pid", "len", "unit", "pdu": "hex"}.
"""
import json
import socket
import struct
import sys
import time

from pymodbus.client import ModbusTcpClient
from pymodbus.exceptions import ModbusException

PORT = int(sys.argv[1])
PLAN = json.load(open(sys.argv[2], encoding='utf-8'))
HOST = '127.0.0.1'

client = ModbusTcpClient(HOST, port=PORT, timeout=PLAN.get('timeout', 5), retries=0)
client.connect()


def result(rr):
    if rr is None:
        return {'noReply': True}
    if rr.isError():
        return {'exc': getattr(rr, 'exception_code', None), 'fc': getattr(rr, 'function_code', None)}
    if hasattr(rr, 'registers') and rr.registers is not None and len(rr.registers):
        return {'ok': True, 'values': list(rr.registers)}
    if hasattr(rr, 'bits') and rr.bits is not None and len(rr.bits):
        return {'ok': True, 'values': [bool(b) for b in rr.bits]}
    return {'ok': True}


def guarded(fn):
    global client
    try:
        return result(fn())
    except ModbusException as e:
        # no (valid) reply within the timeout: reconnect so a late reply cannot pair with the next request
        client.close()
        time.sleep(0.1)
        client = ModbusTcpClient(HOST, port=PORT, timeout=PLAN.get('timeout', 5), retries=0)
        client.connect()
        return {'noReply': True, 'error': type(e).__name__}


def do_read(p):
    m = {1: client.read_coils, 2: client.read_discrete_inputs, 3: client.read_holding_registers, 4: client.read_input_registers}[p['fc']]
    r = guarded(lambda: m(p['address'], count=p['count'], device_id=p['unit']))
    if r.get('ok') and p['fc'] in (1, 2):
        r['values'] = r['values'][:p['count']]
    return r


def do_write(p):
    fc, a, v, u = p['fc'], p['address'], p['values'], p['unit']
    if fc == 5:
        return guarded(lambda: client.write_coil(a, bool(v[0]), device_id=u))
    if fc == 6:
        return guarded(lambda: client.write_register(a, v[0], device_id=u))
    if fc == 15:
        return guarded(lambda: client.write_coils(a, [bool(x) for x in v], device_id=u))
    return guarded(lambda: client.write_registers(a, v, device_id=u))


def do_rw(p):
    return guarded(lambda: client.readwrite_registers(read_address=p['read'][0], read_count=p['read'][1], write_address=p['write'], values=p['values'], device_id=p['unit']))


def do_devid(p):
    global client
    try:
        rr = client.read_device_information(read_code=p['code'], object_id=p.get('object', 0), device_id=p['unit'])
    except ModbusException as e:
        return {'noReply': True, 'error': type(e).__name__}
    if rr.isError():
        return {'exc': rr.exception_code}
    info = {str(k): (v.decode('latin1') if isinstance(v, bytes) else v) for k, v in rr.information.items()}
    return {'ok': True, 'conformity': rr.conformity, 'objects': info, 'code': rr.read_code}


def read_frames(s, n, timeout):
    """read n MBAP frames, or as many as arrive within the timeout"""
    s.settimeout(timeout)
    buf, out = b'', []
    deadline = time.time() + timeout
    while len(out) < n:
        while len(buf) >= 6 and len(buf) >= 6 + struct.unpack('>H', buf[4:6])[0]:
            ln = struct.unpack('>H', buf[4:6])[0]
            tid, pid = struct.unpack('>HH', buf[0:4])
            out.append({'tid': tid, 'pid': pid, 'len': ln, 'unit': buf[6], 'pdu': buf[7:6 + ln].hex()})
            buf = buf[6 + ln:]
        if len(out) >= n:
            break
        left = deadline - time.time()
        if left <= 0:
            break
        s.settimeout(left)
        try:
            d = s.recv(4096)
        except socket.timeout:
            break
        except OSError:
            out.append({'closed': True})
            break
        if not d:
            out.append({'closed': True})
            break
        buf += d
    return out


def frame(unit, tid, pdu, length=None):
    pdu = bytes.fromhex(pdu)
    return struct.pack('>HHHB', tid, 0, length if length is not None else len(pdu) + 1, unit) + pdu


def do_raw(p):
    s = socket.create_connection((HOST, PORT), timeout=2)
    try:
        s.sendall(frame(p['unit'], p.get('tid', 0x1234), p['pdu'], p.get('length')))
        got = read_frames(s, 1, p.get('timeout', 2))
    finally:
        s.close()
        time.sleep(0.1)
    return got[0] if got else {'noReply': True}


def do_pipeline(p):
    s = socket.create_connection((HOST, PORT), timeout=2)
    try:
        s.sendall(b''.join(frame(f['unit'], f['tid'], f['pdu']) for f in p['frames']))
        got = read_frames(s, len(p['frames']), p.get('timeout', 3))
    finally:
        s.close()
        time.sleep(0.1)
    return {'frames': got}


OPS = {'read': do_read, 'write': do_write, 'rw': do_rw, 'devid': do_devid, 'raw': do_raw, 'pipeline': do_pipeline,
       'sleep': lambda p: (time.sleep(p['s']), {'ok': True})[1]}
out = []
for probe in PLAN['probes']:
    try:
        out.append(OPS[probe['op']](probe))
    except Exception as e:  # report, do not stop the plan
        out.append({'error': f'{type(e).__name__}: {e}'})
client.close()
print(json.dumps(out))
