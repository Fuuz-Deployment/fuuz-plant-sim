#!/usr/bin/env python3
# Writes the two explainers (HTML, Letter) and the listing's "how it works" image page.
import json, os, re, sys
sys.path.insert(0, os.path.dirname(__file__))
from diagram import diagram
from sims import SIMS, PENDING

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, 'out')
os.makedirs(OUT, exist_ok=True)
CSS = open(os.path.join(HERE, 'base.css')).read()
LOGO = open(os.path.join(HERE, '..', 'logo.svg')).read().replace('<?xml version="1.0"?>', '')
LISTINGS = {l['listing']: l for l in json.load(open(os.path.join(HERE, 'listings.json')))}
MARKET = 'https://marketplace.fuuz.com/apps/'
SUITE = 'https://github.com/Fuuz-Deployment/factory-simulation-suite'
VERSION = os.environ.get('SUITE_VERSION', '0.3.9')


def cubes_band():
    # a small cube cluster for the header band, the same motif as the marketplace covers
    import random
    r = random.Random(7)
    out = ['<svg class="cubes" viewBox="0 0 420 230" xmlns="http://www.w3.org/2000/svg">']
    w, h, pitch = 40, 46, 53
    acc = {(1, 2), (2, 4), (3, 3)}
    for row in range(6):
        for col in range(8):
            x = 40 + col * pitch + (26 if row % 2 else 0)
            y = -14 + row * h
            cx, cy = x + w / 2, y + 23
            d = ((cx - 260) / 190) ** 2 + ((cy - 115) / 140) ** 2
            if d > 1.05 or r.random() < 0.12:
                continue
            isacc = (row, col) in acc
            base = (249, 191, 51) if isacc else ((84, 40, 245) if r.random() < .2 else (102, 71, 223))
            op = 1 if isacc else max(.18, min(.9, 1 - d * .8))
            f = lambda k: 'rgb(%d,%d,%d)' % tuple(int(v * k) for v in base)
            out.append(f'<g opacity="{op:.2f}"><polygon points="{cx},{cy-23} {x+w},{cy-11.5} {cx},{cy} {x},{cy-11.5}" fill="{f(1)}"/>'
                       f'<polygon points="{x},{cy-11.5} {cx},{cy} {cx},{cy+23} {x},{cy+11.5}" fill="{f(.76)}"/>'
                       f'<polygon points="{cx},{cy} {x+w},{cy-11.5} {x+w},{cy+11.5} {cx},{cy+23}" fill="{f(.58)}"/></g>')
    out.append('</svg>')
    return ''.join(out)


def page_head(title):
    return f'<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>{title}</title><style>{CSS}</style></head><body>'


def band(eyebrow, title_html, lead):
    return (f'<header class="band">{cubes_band()}<div class="logo">{LOGO}</div><div class="eb">{eyebrow}</div>'
            f'<h1>{title_html}</h1><p>{lead}</p><div class="bar"></div></header>')


def slim(label):
    return f'<header class="slim"><div class="logo">{LOGO}</div><span>{label}</span><div class="bar"></div></header>'


def foot(n, total, name):
    return f'<div class="foot"><span>{name} · Factory Simulation Suite {VERSION}</span><span>fuuz.com · marketplace.fuuz.com · page {n} of {total}</span></div>'


# ---------------------------------------------------------------- 1. how it works
def how():
    h = [page_head('How the Factory Simulation Suite Works')]
    h.append('<div class="page">')
    h.append(band('Factory Simulation Suite · How it works', 'How the Suite <em>Works</em>',
                  'Plant equipment and business systems run in Docker on your computer and reach your Fuuz tenant through one '
                  'device gateway. Each simulator and its Fuuz package have their own Fuuz Marketplace listing, so every piece '
                  'is reviewed, versioned and updated on its own.'))
    h.append('<div class="body">')
    h.append('<section><h2>Three Kinds of <em>Listing</em></h2><div class="cols3">'
             '<div class="card"><div class="k">The suite</div><h3>Factory Simulation Suite</h3><p>The installers for Windows, macOS and Linux, '
             'the launch panel, the shared Fuuz device gateway (<code>sims-gateway</code>) and the plant-floor MQTT broker. '
             'You install it once. It carries no simulators.</p></div>'
             '<div class="card"><div class="k">Part 1 · runs on your computer</div><h3>A simulator</h3><p>One listing per machine or system, '
             'for example <b>Factory Sim OPC UA Food Plant</b>. It is a Docker container on its native protocol and port, with a '
             'web page to watch it run and to inject faults. The launch panel installs it.</p></div>'
             '<div class="card"><div class="k">Part 2 · installs into Fuuz</div><h3>Its Fuuz package</h3><p>One listing per simulator, '
             'for example <b>Factory Sim OPC UA Food Plant Package</b>. It adds the devices, subscriptions, flows and a live '
             'dashboard to your tenant, already bound to <code>sims-gateway</code>.</p></div>'
             '</div></section>')
    h.append(f'<section><h2>How the Pieces <em>Connect</em></h2>{diagram("light")}</section>')
    h.append('<section><h2>Set It Up in Four <em>Steps</em></h2><ol class="steps">'
             '<li><b>Run the installer</b> from the Factory Simulation Suite listing: <code>Install-Simulators.cmd</code> on Windows, '
             'a one-line <code>curl</code> command on macOS and Linux. It offers to install Docker if needed.</li>'
             '<li><b>Pick simulators or a bundle.</b> The list shows every simulator the Fuuz Marketplace has approved. The '
             'launch panel opens at <code>localhost:7990</code>.</li>'
             '<li><b>Pair the gateway once</b> at <code>localhost:5990</code>: sign in with your Fuuz email, password and domain, pick '
             'your tenant and click <b>Create/Log in user</b>. It shows up in Fuuz as <code>sims-gateway</code>.</li>'
             '<li><b>Install each simulator\'s Fuuz package</b> (Part 2) into that tenant from the Fuuz Marketplace. Its '
             'dashboard goes live right away.</li></ol></section>')
    h.append('</div>' + foot(1, 2, 'How the suite works') + '</div>')

    h.append('<div class="page">' + slim('How the suite works'))
    h.append('<div class="body">')
    h.append('<div class="cols"><section><h2>What Gets <em>Checked</em></h2>'
             '<p>Fuuz reviews every version of every listing before anyone can install it. Before the installer or the launch '
             'panel installs a simulator, it checks that:</p><ul class="tight">'
             '<li>the version is the one Fuuz approved, the listing\'s latest approved tag</li>'
             '<li>the release was built from the exact commit Fuuz approved for that version</li>'
             '<li>the compose file matches its SHA-256</li>'
             '<li>the Docker image is pinned by digest, so it can\'t change after review</li></ul>'
             '<p>A release that changed after approval is skipped with a warning. It never installs.</p></section>'
             '<section><h2>Updates and New <em>Simulators</em></h2>'
             '<p>Each simulator has its own version. When Fuuz approves a new one, the launch panel shows <b>Update</b> for that '
             'simulator only. A brand-new simulator appears in the panel and the installer as soon as its listing is approved, '
             'with no new suite release.</p>'
             '<p>Fuuz packages update the same way, from their own listings, inside your tenant.</p>'
             '<p>The panel keeps each simulator\'s descriptor once it has read it, so installed versions keep working offline.</p></section></div>')
    h.append('<section><h2>Bundles</h2><table><thead><tr><th>Bundle</th><th>For</th></tr></thead><tbody>'
             '<tr><td class="n"><code>bootcamp-301</code></td><td>Everything the Fuuz Bootcamp 301 integration courses use</td></tr>'
             '<tr><td class="n"><code>mes-developer</code></td><td>The Fuuz MES developer course</td></tr>'
             '<tr><td class="n"><code>discrete</code></td><td>Machining, robots, fastening, assembly and an MES</td></tr>'
             '<tr><td class="n"><code>process</code></td><td>Food, dairy, cheese, distilling, painting, packaging and a historian</td></tr>'
             '<tr><td class="n"><code>protocols</code></td><td>One simulator for each common plant protocol</td></tr>'
             '<tr><td class="n"><code>business</code></td><td>SAP ECC, SAP S/4HANA and SAP Gateway OData, with an MES</td></tr>'
             '<tr><td class="n"><code>facilities</code></td><td>Building management, an AI data center and energy meters</td></tr>'
             '</tbody></table><p class="note" style="margin-top:5px">A bundle installs its simulators (Part 1). Install the matching Fuuz packages (Part 2) '
             'from the marketplace; the companion sheet <b>Fuuz Packages for Each Simulator</b> lists them.</p></section>')
    h.append('<div class="cols"><section><h2>Still Shipping With the <em>Suite</em></h2>'
             '<p>Five simulators have their own repos and releases but no marketplace listing yet, because their Fuuz packages '
             'are still being built: <b>Historian</b>, <b>SAP ECC</b>, <b>SAP S/4HANA</b>, <b>ZPL label printer</b> and the '
             '<b>SAP Gateway OData</b> service. Until they are listed, the suite installs them itself.</p></section>'
             '<section><h2>What You <em>Need</em></h2><ul class="tight">'
             '<li>A 64-bit Windows 10 or 11, macOS or Linux computer, 8 GB of memory (16 GB for many simulators) and 10 GB free disk</li>'
             '<li>Docker (the installer can install it)</li>'
             '<li>A Fuuz tenant and a role that allows Gateway Access and installing packages</li></ul>'
             '<p class="note">Simulator ports listen only on your computer by default. Data goes only to your own tenant, through your gateway.</p></section></div>')
    h.append('<section class="card"><h3>Where to Go <em>Next</em></h3><p>Factory Simulation Suite on the Fuuz Marketplace: '
             '<a href="https://marketplace.fuuz.com/apps/factory-simulation-suite">marketplace.fuuz.com/apps/factory-simulation-suite</a>. '
             'Install guide, Windows, macOS and Linux details and troubleshooting: the listing\'s Documentation tab and '
             f'<a href="{SUITE}">{SUITE.replace("https://", "")}</a>.</p></section>')
    h.append('</div>' + foot(2, 2, 'How the suite works') + '</div></body></html>')
    return ''.join(h)


# ---------------------------------------------------------------- 2. packages per simulator
def packages():
    rows, group = [], None
    for g, sid, title, proto, slug, used in SIMS:
        if g != group:
            rows.append(f'<tr class="grp"><td colspan="4">{g}</td></tr>')
            group = g
        if slug:
            l = LISTINGS['factory-sim-' + slug]
            pkg = f'<a href="{MARKET}factory-pkg-{slug}"><b>{l["name"]} Package</b></a>'
            adds = l['adds'].replace(' device subscriptions',' subscriptions').replace(' device subscription',' subscription').replace(' data flows',' flows').replace(' data flow',' flow').replace(' and ',', ') + '; ' + l['dash']
        else:
            cls, label, what = PENDING[sid]
            pkg = f'<span class="pill {cls}">{label}</span>'
            adds = what
        sim = f'<a href="{MARKET}factory-sim-{slug}"><b>{title}</b></a>' if slug else f'<b>{title}</b>'
        rows.append(f'<tr><td>{sim}<br><span class="muted">{proto} · {sid}</span></td><td>{pkg}</td>'
                    f'<td>{adds}</td><td>{used}</td></tr>')
    table = ('<table><thead><tr><th style="width:27%">Simulator (Part 1)</th><th style="width:27%">Fuuz package (Part 2)</th>'
             '<th>What the package adds to your tenant</th><th style="width:15%">Used in</th></tr></thead><tbody>' + ''.join(rows) + '</tbody></table>')
    # split the table over two pages: first 3 groups on page 1
    split = next(i for i, r in enumerate(rows) if 'Controllers and messaging' in r)
    head = table[:table.index('<tbody>') + 7]
    t1 = head + ''.join(rows[:split]) + '</tbody></table>'
    t2 = head + ''.join(rows[split:]) + '</tbody></table>'

    h = [page_head('Fuuz Packages for Each Simulator'), '<div class="page">']
    h.append(band('Factory Simulation Suite · Fuuz packages', 'Fuuz Packages for Each <em>Simulator</em>',
                  'Every simulator (Part 1) runs on your computer. Its Fuuz package (Part 2) installs into your tenant from '
                  'the Fuuz Marketplace and gives you working devices, subscriptions, flows and a live dashboard, bound to '
                  'the suite\'s gateway <code style="background:#1B1442;color:#fff">sims-gateway</code>.'))
    h.append('<div class="body">')
    h.append('<div class="cols3">'
             '<div class="card"><div class="k">Before</div><p>Install the simulator with the suite\'s installer or launch panel, and '
             'pair <code>sims-gateway</code> with your tenant once.</p></div>'
             '<div class="card"><div class="k">Install</div><p>Open the package listing on the Fuuz Marketplace and install it into the '
             'same tenant. Give yourself the package\'s role.</p></div>'
             '<div class="card"><div class="k">Check</div><p>Open the package\'s dashboard: the simulator\'s values, states and '
             'alarms stream in live.</p></div></div>')
    h.append(t1)
    h.append('</div>' + foot(1, 2, 'Fuuz packages for each simulator') + '</div>')
    h.append('<div class="page">' + slim('Fuuz packages for each simulator') + '<div class="body">')
    h.append(t2)
    h.append('<section><h2>Other Fuuz Packages to Pair With <em>Them</em></h2>'
             '<p class="note" style="margin-bottom:6px">General Fuuz packages, not made for the simulators, that give the simulated equipment real work to do.</p>'
             '<table><thead><tr><th style="width:27%">Package</th><th>Try it with</th></tr></thead><tbody>'
             f'<tr><td><a href="{MARKET}mes-shop-floor"><b>MES · Shop Floor Package</b></a><br><span class="muted">Manufacturing execution system (MES)</span></td>'
             '<td>OPC UA MES, OPC UA Food Plant, Coil Line, Auto Assembly Plant and Aerospace Plant: work orders, counts and OEE from live equipment</td></tr>'
             f'<tr><td><a href="{MARKET}wms-warehouse"><b>WMS · Warehouse Package</b></a><br><span class="muted">Warehouse management</span></td>'
             '<td>AMR Fleet for robot missions, and SAP S/4HANA with embedded EWM for warehouse tasks</td></tr>'
             f'<tr><td><a href="{MARKET}all-units"><b>All Units</b></a>, <a href="{MARKET}si-units">SI Units</a> or <a href="{MARKET}imperial-units">Imperial Units</a></td>'
             '<td>Any simulator: units of measure and conversions for the values your apps read</td></tr>'
             f'<tr><td><a href="{MARKET}fuuz-vscode-extension"><b>Fuuz for VS Code</b></a><br><span class="muted">Developer tool</span></td>'
             '<td>Build and test flows and screens against the simulators\' devices from VS Code with your AI assistant</td></tr>'
             '</tbody></table></section>')
    h.append('<section class="card"><h3>Not Listed <em>Yet</em></h3><p>Historian, SAP ECC, SAP S/4HANA and the ZPL label printer get their '
             'Fuuz packages and both listings as soon as the packages are built. The SAP Gateway OData simulator has no package; '
             'build your own flows against its service. Until then all five install with the suite.</p></section>')
    h.append('</div>' + foot(2, 2, 'Fuuz packages for each simulator') + '</div></body></html>')
    return ''.join(h)


def shot():
    # 1600x900 dark listing image of the diagram
    return (page_head('How it works') + '<style>body{background:#07061a;width:1600px;height:900px;overflow:hidden;color:#fff}'
            '.w{position:absolute;inset:0;background:radial-gradient(ellipse 900px 600px at 1100px 380px,#1d1356 0%,#0b0926 70%,#07061a 100%)}'
            '.t{position:absolute;left:80px;top:64px}.t .eb{display:flex;align-items:center;gap:14px;font:700 20px/1 Inter;letter-spacing:.14em;text-transform:uppercase;color:#F9BF33}'
            '.t .eb:before{content:"";width:44px;height:3px;border-radius:2px;background:#F9BF33}.t h1{font:700 52px/1.1 Inter;letter-spacing:-.025em;margin-top:14px}'
            '.d{position:absolute;left:80px;top:220px;width:1440px}.d svg{width:1440px;height:auto}'
            '.bar{position:absolute;left:0;right:0;bottom:0;height:12px;background:linear-gradient(90deg,#4E25E2,#5779D2 50%,#4BF486)}</style>'
            '<div class="w"></div><div class="t"><div class="eb">How it works</div><h1>Suite, Simulators and Fuuz Packages</h1></div>'
            f'<div class="d">{diagram("dark")}</div><div class="bar"></div></body></html>')


for name, fn in [('how-it-works', how), ('fuuz-packages', packages), ('shot-how-it-works', shot)]:
    open(os.path.join(OUT, name + '.html'), 'w').write(fn())
    print('wrote', name)
