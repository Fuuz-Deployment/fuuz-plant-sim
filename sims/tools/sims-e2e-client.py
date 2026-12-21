"""
sims-e2e-client.py: the Python clients of sims-e2e-client.cjs (inside the e2e client container).

  python3 sims-e2e-client.py eip '{"ip": "198.18.0.31", "slot": 0, "tags": [{"tag": "Line.Speed", "type": "REAL"}]}'
  python3 sims-e2e-client.py s7  '{"host": "host.docker.internal", "port": 102, "rack": 0, "slot": 1}'

EtherNet/IP: every tag read with pycomm3 (LogixDriver, <ip>/<slot>) and with pylogix (PLC, ProcessorSlot), on port 44818
as the Fuuz ethernetIpPlc driver dials it. S7: python-snap7 connects, reads the CPU state and identity.
Prints one line: PYRESULT <json>. Never raises.
"""
import json
import sys


def jsonable(v):
    if isinstance(v, (bytes, bytearray)):
        return v.hex()
    if isinstance(v, dict):
        return {str(k): jsonable(x) for k, x in v.items()}
    if isinstance(v, (list, tuple)):
        return [jsonable(x) for x in v]
    if isinstance(v, (int, float, str, bool)) or v is None:
        return v
    return str(v)


def eip(a):
    from pycomm3 import LogixDriver
    from pylogix import PLC
    names = [t["tag"] for t in a["tags"]]
    out = {"tags": [{"tag": n} for n in names], "identity": None}
    try:
        with LogixDriver(f"{a['ip']}/{a.get('slot', 0)}") as plc:
            info = plc.get_plc_info()
            out["identity"] = {"product": info.get("product_name"), "name": info.get("name")}
            res = plc.read(*names)
            res = res if isinstance(res, list) else [res]
            for t, x in zip(out["tags"], res):
                t["pycomm3"] = {"ok": not x.error, "value": jsonable(x.value), "error": x.error}
    except Exception as e:  # noqa: BLE001
        for t in out["tags"]:
            t.setdefault("pycomm3", {"ok": False, "error": f"{type(e).__name__}: {e}"})
    try:
        with PLC(a["ip"]) as c:
            c.ProcessorSlot = a.get("slot", 0)
            res = c.Read(names)
            res = res if isinstance(res, list) else [res]
            for t, x in zip(out["tags"], res):
                t["pylogix"] = {"ok": x.Status == "Success", "value": jsonable(x.Value), "error": None if x.Status == "Success" else x.Status}
    except Exception as e:  # noqa: BLE001
        for t in out["tags"]:
            t.setdefault("pylogix", {"ok": False, "error": f"{type(e).__name__}: {e}"})
    return out


def s7(a):
    import snap7
    checks = {}
    c = snap7.client.Client()
    try:
        c.connect(a["host"], a.get("rack", 0), a.get("slot", 1), a.get("port", 102))
        checks["connect"] = {"ok": bool(c.get_connected()), "value": a["host"] + ":" + str(a.get("port", 102)), "error": None}
        st = str(c.get_cpu_state())
        checks["cpu state"] = {"ok": "Run" in st, "value": st, "error": None if "Run" in st else st}
        i = c.get_cpu_info()
        checks["cpu info"] = {"ok": True, "value": bytes(i.ModuleTypeName).decode(errors="replace").strip("\x00 "), "error": None}
    except Exception as e:  # noqa: BLE001
        checks.setdefault("connect", {"ok": False, "error": f"{type(e).__name__}: {e}"})
    finally:
        try:
            c.disconnect()
        except Exception:  # noqa: BLE001
            pass
    return {"checks": checks}


try:
    r = {"eip": eip, "s7": s7}[sys.argv[1]](json.loads(sys.argv[2]))
except Exception as e:  # noqa: BLE001
    r = {"error": f"{type(e).__name__}: {e}"}
print("PYRESULT " + json.dumps(r))
