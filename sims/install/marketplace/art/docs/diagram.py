# The "how it works" diagram as SVG, light (printed explainer) or dark (listing image).
def diagram(theme='light', W=720, H=318, part2_label='Part 2 · Fuuz package listings'):
    L = theme == 'light'
    ink = '#05050D' if L else '#FFFFFF'
    sub = '#423F63' if L else '#B3B2C1'
    zone = '#F2F1F7' if L else '#0C0A1C'
    zb = '#D9D9E0' if L else '#2E2A52'
    node = '#FFFFFF' if L else '#141031'
    nb = '#B3B2C1' if L else '#2E2A52'
    vio = '#4E25E2' if L else '#8F74FF'
    vfill = '#F2EEFE' if L else '#1B1442'
    green = '#1E9E5A' if L else '#4BF486'
    amber = '#B07D00' if L else '#F9BF33'
    o = []
    a = o.append
    a(f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {W} {H}" width="{W}" height="{H}" font-family="Inter, sans-serif">')
    a(f'<defs><marker id="ar{theme}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="{vio}"/></marker>'
      f'<marker id="ag{theme}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="{green}"/></marker></defs>')

    def zonebox(x, y, w, h, title, note):
        a(f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="12" fill="{zone}" stroke="{zb}"/>')
        a(f'<text x="{x+14}" y="{y+22}" font-size="9.5" font-weight="700" letter-spacing="1.3" fill="{vio}">{title.upper()}</text>')
        a(f'<text x="{x+14}" y="{y+37}" font-size="9.5" fill="{sub}">{note}</text>')

    def nodebox(x, y, w, h, title, lines, hl=False, dash=False):
        st = f' stroke-dasharray="4 3"' if dash else ''
        a(f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="9" fill="{vfill if hl else node}" stroke="{vio if hl else nb}"{st}/>')
        a(f'<text x="{x+11}" y="{y+19}" font-size="11" font-weight="700" font-family="Space Grotesk, Inter, sans-serif" fill="{ink}">{title}</text>')
        for i, t in enumerate(lines):
            a(f'<text x="{x+11}" y="{y+34+i*13}" font-size="9.2" fill="{sub}">{t}</text>')

    # zones
    zonebox(10, 10, 262, H - 20, 'Your computer', 'Docker on Windows, macOS or Linux')
    zonebox(292, 10, 196, H - 20, 'Fuuz Marketplace', 'Fuuz approves each version')
    zonebox(508, 10, 202, H - 20, 'Your Fuuz tenant', 'Cloud or on-premise')

    # computer
    nodebox(24, 58, 234, 62, 'Installer and launch panel', ['Pick simulators or a bundle; the panel at', 'localhost:7990 installs, updates and removes them'], hl=True)
    nodebox(24, 132, 234, 74, 'Simulators', ['One container each, on its native protocol', 'and port, with its own web page. Image pinned', 'by digest, from the simulator\'s own release'])
    nodebox(24, 218, 112, 82, 'sims-gateway', ['The Fuuz device', 'gateway, shared,', 'paired once at', 'localhost:5990'])
    nodebox(146, 218, 112, 82, 'MQTT broker', ['Shared plant-floor', 'broker for the', 'MQTT simulators'])

    # marketplace
    nodebox(304, 58, 172, 62, 'Factory Simulation Suite', ['Installers, launch panel,', 'gateway and broker'], hl=True)
    nodebox(304, 132, 172, 74, 'Part 1 · Simulators', ['One listing per simulator:', 'the approved version and', 'the commit it was built from'])
    nodebox(304, 218, 172, 82, part2_label.split(' · ')[0] + ' · Fuuz packages', ['One per simulator: devices,', 'subscriptions, flows and a', 'live dashboard for your', 'tenant'])

    # tenant
    nodebox(522, 58, 174, 62, 'Gateway sims-gateway', ['Status Ok once paired', '(one tenant per gateway)'])
    nodebox(522, 132, 174, 168, 'Installed Fuuz packages', ['Devices bound to sims-gateway', 'Device subscriptions', 'Data flows', 'A live dashboard per simulator', '', 'Build your own flows, screens', 'and apps on the same devices'])
    a(f'<text x="533" y="{132+34+5*13+14}" font-size="9.2" fill="{green}" font-weight="700"></text>')

    def arrow(x1, y1, x2, y2, label=None, lx=None, ly=None, col=None, mk=None, anchor='middle'):
        c = col or vio
        a(f'<path d="M{x1},{y1} L{x2},{y2}" stroke="{c}" stroke-width="1.5" fill="none" marker-end="url(#{mk or "ar"+theme})"/>')
        if label:
            a(f'<text x="{lx}" y="{ly}" font-size="8.6" font-weight="700" fill="{c}" text-anchor="{anchor}">{label}</text>')

    # suite -> installer
    arrow(304, 89, 260, 89, 'download', 282, 84)
    # part1 -> simulators
    arrow(304, 169, 260, 169, 'approved', 282, 164)
    # part2 -> tenant packages
    arrow(476, 259, 520, 259, 'install', 498, 254)
    # gateway -> tenant gateway (pairing / live data): route below then up
    a(f'<path d="M136,262 L146,262" stroke="none"/>')
    arrow(80, 206, 80, 216, col=green, mk='ag' + theme)
    # gateway to tenant: line along the bottom of the zones
    a(f'<path d="M80,300 L80,{H-4} L609,{H-4} L609,302" stroke="{green}" stroke-width="1.5" fill="none" marker-end="url(#ag{theme})"/>')
    a(f'<text x="398" y="{H-8}" font-size="8.6" font-weight="700" fill="{green}" text-anchor="middle">live data, through the paired gateway</text>')
    a('</svg>')
    return ''.join(o)
