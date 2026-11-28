"""
Independent-client checks against the simulator, run by test/python.test.mjs.

  python logix_check.py <host> <port> <slot> <client: pycomm3|pylogix|pycomm3-wrongslot|pylogix-wrongslot>

Prints one JSON object: { check: { ok: bool, value?: ..., error?: str } }. Never raises.
"""
import json
import sys
import traceback

host, port, slot, which = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), sys.argv[4]
out = {}


def check(name, fn):
    try:
        v = fn()
        out[name] = {"ok": True, "value": v}
    except Exception as e:  # noqa: BLE001
        out[name] = {"ok": False, "error": f"{type(e).__name__}: {e}", "trace": traceback.format_exc()[-600:]}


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


def tagres(t):
    """pycomm3 Tag -> dict; raise on error"""
    if t.error:
        raise RuntimeError(t.error)
    return {"value": jsonable(t.value), "type": t.type}


if which.startswith("pycomm3"):
    from pycomm3 import LogixDriver

    path = f"{host}:{port}/{slot}"
    if which == "pycomm3-wrongslot":
        def wrong():
            with LogixDriver(path, init_tags=False) as plc:
                return jsonable(plc.read("Line.Speed").value)
        check("wrong_slot", wrong)
    else:
        plc = LogixDriver(path)
        check("open", lambda: plc.open())
        check("info", lambda: jsonable({k: plc.info.get(k) for k in ("vendor", "product_type", "product_code", "revision", "product_name", "keyswitch", "name", "serial")}))
        check("tag_count", lambda: len(plc.tags))
        check("tag_names", lambda: sorted(plc.tags.keys()))
        check("program_names", lambda: sorted(plc.info.get("programs", {}).keys()))
        check("udt_line", lambda: {"members": list(plc.data_types["LINE_STATUS"]["internal_tags"].keys()), "size": plc.data_types["LINE_STATUS"]["template"]["structure_size"]})
        check("udt_motor_type", lambda: jsonable(plc.tags["Motor"]["data_type_name"]) + ":" + str(plc.tags["Motor"]["dimensions"]))
        check("read_real", lambda: tagres(plc.read("Line.Speed")))
        check("read_int", lambda: tagres(plc.read("Line.CycleTime_ms")))
        check("read_sint", lambda: tagres(plc.read("HMI_Mode")))
        check("read_lint", lambda: tagres(plc.read("Line.ShiftProduced")))
        check("read_lreal", lambda: tagres(plc.read("Line.EnergyKWh")))
        check("read_string", lambda: tagres(plc.read("Recipe.Name")))
        check("read_member_bool", lambda: tagres(plc.read("Line.Running")))
        check("read_udt", lambda: tagres(plc.read("Line")))
        check("read_udt_array_elem", lambda: tagres(plc.read("Motor[2]")))
        check("read_elem_member", lambda: tagres(plc.read("Motor[2].Amps")))
        check("read_program", lambda: tagres(plc.read("Program:MainProgram.CycleCount")))
        check("read_big_array", lambda: len(tagres(plc.read("Trend_Buffer{500}"))["value"]))
        check("read_bool_array_elem", lambda: tagres(plc.read("Alarm[1]")))
        check("read_multi", lambda: [tagres(t) for t in plc.read("Line.State", "Line.GoodCount", "AI_Eng[0]", "Heartbeat")])
        check("write_real", lambda: (tagres(plc.write("Line.SpeedSP", 275.5)), tagres(plc.read("Line.SpeedSP"))["value"])[1])
        check("write_string", lambda: (tagres(plc.write("Recipe.Name", "PEPSI-1L")), tagres(plc.read("Recipe.Name"))["value"])[1])
        check("write_sint", lambda: (tagres(plc.write("HMI_Mode", 2)), tagres(plc.read("HMI_Mode"))["value"])[1])
        check("write_dint_bit", lambda: (tagres(plc.write("HMI_Cmd.2", True)), tagres(plc.read("HMI_Cmd"))["value"])[1])
        check("write_bool_array_bit", lambda: (tagres(plc.write("HMI_PB[5]", True)), tagres(plc.read("HMI_PB[5]"))["value"])[1])
        check("write_readonly", lambda: tagres(plc.write("AI_Eng[0]", 1.0)))
        check("write_type_mismatch", lambda: tagres(plc.write("Line.SpeedSP", "abc")))
        check("read_unknown", lambda: tagres(plc.read("NoSuchTag")))
        check("plc_time", lambda: str(plc.get_plc_time().value["datetime"]))
        check("close", lambda: plc.close())

elif which.startswith("pylogix"):
    from pylogix import PLC

    def res(r):
        if r.Status != "Success":
            raise RuntimeError(r.Status)
        return jsonable(r.Value)

    with PLC() as comm:
        comm.IPAddress = host
        comm.Port = port
        comm.ProcessorSlot = 3 if which == "pylogix-wrongslot" else slot
        comm.SocketTimeout = 8.0
        if which == "pylogix-wrongslot":
            check("wrong_slot", lambda: res(comm.Read("Line.Speed")))
        else:
            check("device_properties", lambda: jsonable({k: getattr(res and comm.GetDeviceProperties().Value, k) for k in ("ProductName", "ProductCode", "Revision", "Vendor", "DeviceType")}))
            check("read_real", lambda: res(comm.Read("Line.Speed")))
            check("read_string", lambda: res(comm.Read("Recipe.Name")))
            check("read_array", lambda: len(res(comm.Read("Trend_Buffer[0]", 500))))
            check("read_bool_array_elem", lambda: res(comm.Read("HMI_PB[5]")))
            check("read_bit_of_word", lambda: res(comm.Read("HMI_Cmd.2")))
            check("read_program", lambda: res(comm.Read("Program:MainProgram.CycleCount")))
            check("read_list", lambda: [res(x) if False else jsonable(x.Value) for x in comm.Read(["Line.State", "Line.GoodCount", "Motor[1].Speed"])])
            check("write_dint", lambda: (res(comm.Write("Line.GoodCount", 12345)), res(comm.Read("Line.GoodCount")))[1])
            check("write_bit_of_word", lambda: (res(comm.Write("HMI_Cmd.3", True)), res(comm.Read("HMI_Cmd")))[1])
            check("tag_list", lambda: sorted({t.TagName for t in res and comm.GetTagList(True).Value}))
            check("udt_def", lambda: sorted(comm.GetTagList(True) and list(comm.UDT.keys())))
            check("programs", lambda: res(comm.GetProgramsList()))
            check("plc_time", lambda: str(res(comm.GetPLCTime())))

print(json.dumps(out))
