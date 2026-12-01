"""Regenerate the i3X 1.0 OpenAPI document from the CESMII demo server source.

Usage (from sims/conformance):
  git -C .cache/i3X checkout <commit>
  .cache/i3x-venv/Scripts/python -I i3x/gen-openapi.py .cache/i3X/demo/server specs/i3x/openapi.json

The demo server is what https://api.i3x.dev/v1/openapi.json is generated from (spec/README.md,
"Illustrative Reference"). It needs a config.json next to app.py, so the server directory is copied to a
temp dir with config-example.json as config.json, title/version/root_path set as the live endpoint has them.
Only FastAPI's app.openapi() is called; no server is started.
"""
import json, os, shutil, sys, tempfile

src, out = os.path.abspath(sys.argv[1]), os.path.abspath(sys.argv[2])
tmp = tempfile.mkdtemp(prefix='i3x-openapi-')
dst = os.path.join(tmp, 'server')
shutil.copytree(src, dst)
cfg = json.load(open(os.path.join(dst, 'config-example.json'), encoding='utf-8'))
json.dump(cfg, open(os.path.join(dst, 'config.json'), 'w', encoding='utf-8'))
os.chdir(dst)
sys.path.insert(0, dst)
from app import app  # noqa: E402
doc = app.openapi()
with open(out, 'w', encoding='utf-8', newline='\n') as f:
    json.dump(doc, f, indent=2, sort_keys=False)
    f.write('\n')
shutil.rmtree(tmp, ignore_errors=True)
print(out, len(doc.get('paths', {})), 'paths')
