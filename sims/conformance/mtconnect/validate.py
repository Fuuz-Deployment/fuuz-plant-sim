"""
Validate MTConnect response documents against the official XSDs vendored in sims/conformance/specs/mtconnect.

    python -I validate.py <specs-dir> <doc.xml> [<doc.xml> ...]

Prints one JSON object: {"ok": true} when the xmlschema package is importable, then per file
{"file", "schema", "valid", "errors": [..]}. The schema is chosen from the document's root namespace
(urn:mtconnect.org:MTConnect<Part>:<version>), never from its schemaLocation, so the agent cannot pick its own.
Schemas 1.3+ declare vc:minVersion='1.1', so every schema is loaded with the XSD 1.1 validator (1.2 is
plain XSD 1.0, which XSD 1.1 accepts). Run with -I so nothing next to the inputs is imported.
"""
import json
import os
import re
import sys


def load(specs, name):
    """The XSD 1.1 schema; if the official file does not compile (MTConnectStreams_2.0.xsd and MTConnectAssets_2.0.xsd
    restrict AbsTimeSeriesType, an element-only type, with simpleContent, which xmlschema rejects as a schema error),
    the official XSD 1.0 rendition of the same version (<name>_1.0.xsd) from the same repository revision."""
    from xmlschema import XMLSchema10, XMLSchema11
    try:
        return XMLSchema11(os.path.join(specs, name)), name, None
    except Exception as e:
        alt = name.replace(".xsd", "_1.0.xsd")
        if not os.path.exists(os.path.join(specs, alt)):
            raise
        first = str(e).splitlines()[0]
        return XMLSchema10(os.path.join(specs, alt)), alt, "%s does not compile (%s); validated with %s" % (name, first, alt)


def main(argv):
    try:
        import xmlschema  # noqa: F401
        from xmlschema import XMLSchema11
    except Exception as e:  # pragma: no cover - reported to the caller, which skips
        print(json.dumps({"ok": False, "reason": "python package xmlschema not importable: %s" % e}))
        return 0
    specs = argv[1]
    cache = {}
    out = []
    import xml.etree.ElementTree as ET
    for f in argv[2:]:
        rec = {"file": f, "schema": None, "valid": False, "errors": []}
        try:
            root = ET.parse(f).getroot()
            m = re.match(r"^\{urn:mtconnect\.org:MTConnect(Devices|Streams|Assets|Error):(\d+\.\d+)\}", root.tag)
            if not m:
                rec["errors"].append("root element %s is not in an MTConnect namespace" % root.tag)
                out.append(rec)
                continue
            name = "MTConnect%s_%s.xsd" % (m.group(1), m.group(2))
            rec["schema"] = name
            path = os.path.join(specs, name)
            if not os.path.exists(path):
                rec["errors"].append("no vendored schema %s" % name)
                out.append(rec)
                continue
            if name not in cache:
                cache[name] = load(specs, name)
            schema, used, note = cache[name]
            rec["schema"] = used
            if note:
                rec["note"] = note
            errs = []
            for e in schema.iter_errors(f):
                where = e.path or ""
                msg = re.sub(r"\[[^\]]{160,}\]", "[...]", str(e.reason or e.message))
                errs.append(("%s: %s" % (where, msg)).strip())
                if len(errs) >= 25:
                    errs.append("... (more errors truncated)")
                    break
            rec["errors"] = errs
            rec["valid"] = not errs
        except Exception as e:
            rec["errors"].append("%s: %s" % (type(e).__name__, e))
        out.append(rec)
    print(json.dumps({"ok": True, "xmlschema": __import__("xmlschema").__version__, "results": out}))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
