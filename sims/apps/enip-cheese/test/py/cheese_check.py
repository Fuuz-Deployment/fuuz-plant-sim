"""pycomm3 reads the Fuuz face tags and the controller info: python cheese_check.py host port slot tag1 tag2 ..."""
import json
import sys

from pycomm3 import LogixDriver

host, port, slot, tags = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4:]
out = {}
with LogixDriver(f"{host}:{port}/{slot}") as plc:
    info = plc.info
    out["info"] = {"product_name": info.get("product_name"), "product_code": info.get("product_code"), "name": info.get("name"),
                   "revision": info.get("revision"), "keyswitch": info.get("keyswitch")}
    for r in plc.read(*tags):
        out[r.tag] = {"value": r.value, "type": r.type, "error": r.error}
    w = plc.write(("HMI.VatHold", 4))
    out["write"] = {"error": w.error}
print(json.dumps(out, default=str))
