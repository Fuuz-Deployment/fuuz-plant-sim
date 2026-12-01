"""
Extract the DataItem vocabulary from the official MTConnect SysML model (XMI export of the normative information model,
github.com/mtconnect/mtconnect_sysml_model, MTConnectSysMLModel.xml).

    python -I sysml.py <MTConnectSysMLModel.xml>  > facts.json

Output: {"types": {TYPE: {"category", "introduced", "deprecated", "units", "class", "id",
                          "subTypes": {SUB: {"introduced", "deprecated"}}}},
         "units": {UNIT: {"introduced", "deprecated"}}, "subTypeEnum": {SUB: {...}}}
- category: the enumeration that owns the type literal (SampleEnum → SAMPLE, EventEnum → EVENT, ConditionEnum → CONDITION).
- introduced / deprecated: the model's <<normative>> / <<deprecated>> stereotypes on the literal (or the class).
- units: the default of the class's `units` property (UnitEnum literal).
- subTypes: classes '<Class>.<Sub>' that generalize the type's class and fix `subType`.
Read-only XML parsing; run with -I.
"""
import json
import sys
import xml.etree.ElementTree as ET

XMI = "{http://www.omg.org/spec/XMI/20131001}"


def local(tag):
    return tag.rsplit("}", 1)[-1]


def main(path):
    root = ET.parse(path).getroot()
    norm, depr = {}, {}
    by_id = {}
    for el in root.iter():
        i = el.get(XMI + "id")
        if i:
            by_id[i] = el
        ln = local(el.tag)
        if ln == "normative" and el.get("base_Element"):
            norm[el.get("base_Element")] = el
        elif ln == "deprecated" and el.get("base_Element") and el.get("version"):
            depr[el.get("base_Element")] = el.get("version")

    def life(i):
        n = norm.get(i)
        return {"introduced": n.get("introduced") if n is not None else None,
                "deprecated": (n.get("deprecated") if n is not None and n.get("deprecated") else depr.get(i))}

    enums = {}
    for el in root.iter():
        if el.get(XMI + "type") == "uml:Enumeration" and el.get("name") in ("SampleEnum", "EventEnum", "ConditionEnum", "UnitEnum", "DataItemSubTypeEnum"):
            enums[el.get("name")] = el
    lit_owner = {}
    lit_name = {}
    for en, el in enums.items():
        for lit in el:
            if local(lit.tag) == "ownedLiteral":
                lit_owner[lit.get(XMI + "id")] = en
                lit_name[lit.get(XMI + "id")] = lit.get("name")
    cat = {"SampleEnum": "SAMPLE", "EventEnum": "EVENT", "ConditionEnum": "CONDITION"}

    types = {}
    for lid, en in lit_owner.items():
        if en in cat:
            types[lit_name[lid]] = {"category": cat[en], **life(lid), "units": None, "class": None, "id": lid, "subTypes": {}}

    def prop_default(cls, name):
        for a in cls:
            if local(a.tag) == "ownedAttribute" and a.get("name") == name:
                for d in a:
                    if local(d.tag) == "defaultValue":
                        return d.get("instance") or d.get("value")
        return None

    classes = [el for el in root.iter() if el.get(XMI + "type") == "uml:Class" and el.get("name")]
    cls_type = {}
    for c in classes:
        t = prop_default(c, "type")
        if t in lit_owner and lit_owner[t] in cat:
            name = lit_name[t]
            cls_type[c.get(XMI + "id")] = name
            rec = types[name]
            rec["class"] = c.get("name")
            u = prop_default(c, "units")
            if u in lit_name:
                rec["units"] = lit_name[u]
            lc = life(c.get(XMI + "id"))
            for k in ("introduced", "deprecated"):
                if not rec[k] and lc[k]:
                    rec[k] = lc[k]
    for c in classes:
        if "." not in c.get("name"):
            continue
        sub = prop_default(c, "subType")
        if not sub:
            continue
        sub = lit_name.get(sub, sub)
        for g in c:
            if local(g.tag) == "generalization" and g.get("general") in cls_type:
                types[cls_type[g.get("general")]]["subTypes"][sub] = life(c.get(XMI + "id"))
    units = {lit_name[i]: life(i) for i, en in lit_owner.items() if en == "UnitEnum"}
    subs = {lit_name[i]: life(i) for i, en in lit_owner.items() if en == "DataItemSubTypeEnum"}
    json.dump({"types": types, "units": units, "subTypeEnum": subs}, sys.stdout, indent=1, sort_keys=True)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1]))
