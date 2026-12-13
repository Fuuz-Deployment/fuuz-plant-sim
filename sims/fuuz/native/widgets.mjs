/*
 * widgets.mjs: the HTML tab's remaining kit widgets (dashboards/kit.js, page.js) as JSONata transforms that return an
 * SVG string, for the native canvas SVG element. Like svg.mjs, the layout that never moves is computed here at build
 * time; the transform only reads the value rows ($components.<table>.data) and colors, sizes and labels from them.
 *
 *   statusPill    StatusPill: tone dot + label (state, lamp, health and stream cards)
 *   progressBar   value against a range, as a bar (batch / fill / utilisation)
 *   bitGrid       one pill per bit of a word (robot I/O, alarm words), alarm bits red when on
 *   conditionList MTConnect conditions: one pill per active condition, or "All conditions normal"
 *   unsCards      the MQTT Unified Namespace: one card per device with its latest metrics
 *   heatMap       GPU temperatures: one cell per GPU, rack by tray
 */
const q = s => JSON.stringify(s);
const FONT = 'font-family:Roboto,Helvetica Neue,Arial,sans-serif';
/* the kit's status palette (svg.mjs LIGHT.status) plus neutral */
export const TONES = { ok: '#188B3F', warning: '#A8690B', error: '#D92C26', info: '#2677D9', neutral: '#6B6B6B' };
/* the layout colors (devices.mjs GREEN, TEAL, AMBER, RED, BLUE, INDIGO, GREY) as kit tones */
const HEX_TONE = { '#2e7d32': 'ok', '#00897b': 'ok', '#ed6c02': 'warning', '#d32f2f': 'error', '#0288d1': 'info', '#3949ab': 'info', '#757575': 'neutral' };
export const toneOf = hex => TONES[HEX_TONE[String(hex || '').toLowerCase()] || 'info'];

/* XML-escape a value for SVG text */
const X = '$x := function($s) { $replace($replace($replace($string($s), "&", "&amp;"), "<", "&lt;"), ">", "&gt;") };';
/* kit toneOf for a label with no color in the layout: words that mean fault, warning, running */
const KW = `$kw := function($s) { (
    $l := $lowercase($string($s));
    $contains($l, /fault|alarm|error|trip|nok|estop|e-stop|offline|unreachable|fail|not ok/) ? ${q(TONES.error)}
    : $contains($l, /warn|hold|held|idle|stop|wait|standby|paused|suspend|manual|not allowed|blocked|charging|low/) ? ${q(TONES.warning)}
    : $contains($l, /run|ok|good|normal|execute|active|online|auto|healthy|connected|on|true|ready|complete|done/) ? ${q(TONES.ok)}
    : ${q(TONES.info)}
  ) };`;
const svgOpen = (w, h, align = 'xMinYMid') => `"<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 ${w} ${h}' width='100%' height='100%' preserveAspectRatio='${align} meet' style='display:block;width:100%;height:100%;${FONT}'>"`;
/* one pill as a JSONata string expression: $t text, $c color, at x / y (JSONata expressions), font size fs */
const pillExpr = (t, c, x, y, fs, soft = true) => `(
    $pt := $x(${t}); $pw := ${Math.round(fs * 2.4)} + $length($pt) * ${+(fs * 0.6).toFixed(2)};
    "<g transform='translate(" & (${x}) & "," & (${y}) & ")'><rect x='0.5' y='0.5' rx='${fs + 1}' ry='${fs + 1}' width='" & $pw & "' height='${fs * 2 + 2}' fill='" & ${c} & "' fill-opacity='${soft ? 0.12 : 0}' stroke='" & ${c} & "' stroke-opacity='0.45'/>"
    & "<circle cx='${fs}' cy='${fs + 1}' r='${Math.max(3, Math.round(fs / 3))}' fill='" & ${c} & "'/>"
    & "<text x='${Math.round(fs * 1.75)}' y='${fs + 1}' dominant-baseline='central' font-size='${fs}' font-weight='500' fill='" & ${c} & "'>" & $pt & "</text></g>"
  )`;

/* ── StatusPill: text and color are JSONata expressions ── */
export function statusPill({ text, color }) {
  return `(
  ${X}
  ${KW}
  $t := ${text};
  $c0 := ${color};
  $c := $exists($c0) and $c0 != "" ? $c0 : $kw($t);
  ${svgOpen(220, 30)} & ${pillExpr('$t', '$c', '1', '1', 13)} & "</svg>"
)`;
}
/* the pill for a value row: label from the map (row.state), color from the layout map, else the kit's words */
export function statePill(rowExpr, colors = {}) {
  return statusPill({ text: `( $r := ${rowExpr}; $exists($r) ? $r.state : "No data" )`,
    color: `( $r := ${rowExpr}; $exists($r) ? $lookup(${q(colors)}, $string($r.state)) : ${q(TONES.neutral)} )` });
}
export function lampPill(rowExpr, { on = 'On', off = 'Off', color } = {}) {
  return statusPill({ text: `( $r := ${rowExpr}; $exists($r) ? ($r.num != 0 ? ${q(on)} : ${q(off)}) : "No data" )`,
    color: `( $r := ${rowExpr}; $exists($r) and $r.num != 0 ? ${q(color ? toneOf(color) : TONES.ok)} : ${q(TONES.neutral)} )` });
}

/* ── progress bar: the value, a bar over the full width, the scale ── */
export function progressBar(rowExpr, { min = 0, max = 100, unit = '', dp = 1 }) {
  const isPct = unit === '%' && min === 0 && max === 100;
  const pic = dp ? '#,##0.' + '0'.repeat(dp) : '#,##0';
  const scale = isPct ? '' : `scale ${min}–${max}${unit ? ' ' + unit : ''}`;
  return `(
  ${X}
  $r := ${rowExpr};
  $n := $r.num;
  $has := $type($n) = "number";
  $p := $has ? ($n < ${min} ? 0 : ($n > ${max} ? 100 : 100 * ($n - ${min}) / ${(max - min) || 1})) : 0;
  ${svgOpen(300, 76)}
  & "<text x='0' y='26' font-size='26' fill='currentColor'>" & ($has ? $formatNumber($n, ${q(pic)}) : "—") & "<tspan font-size='14' fill-opacity='0.7' dx='4'>${unit}</tspan></text>"
  & "<rect x='0' y='40' width='${isPct ? 250 : 300}' height='10' rx='5' fill='currentColor' fill-opacity='0.12'/>"
  & "<rect x='0' y='40' width='" & $formatNumber($p * ${isPct ? 2.5 : 3}, "0.0") & "' height='10' rx='5' fill='${TONES.info}'/>"
  ${isPct ? `& "<text x='300' y='49' text-anchor='end' font-size='13' font-weight='600' fill='currentColor'>" & ($has ? $formatNumber($p, "0") & " %" : "") & "</text>"` : ''}
  & "<text x='0' y='70' font-size='12' fill='currentColor' fill-opacity='0.65'>" & $x(${q(scale ? scale + ' · ' : '')} & ($exists($r) ? "updated " & $r.updated : "waiting for data")) & "</text>"
  & "</svg>"
)`;
}

/* ── bit grid: names laid out here, colors per bit from the row's list ── */
export function bitGrid(rowExpr, { names = [], alarm = [] }, W = 560) {
  const fs = 12, h = fs * 2 + 2, gap = 6, cells = [];
  let x = 0, y = 0;
  names.forEach((nm, i) => {
    if (!nm) { return; }
    const w = Math.round(fs * 2.4 + nm.length * fs * 0.6);
    if (x + w > W) { x = 0; y += h + gap; }
    cells.push({ i, n: nm, x, y, a: alarm.includes(nm) ? 1 : 0 });
    x += w + gap;
  });
  const H = y + h + 2;
  return { height: H, transform: `(
  ${X}
  $r := ${rowExpr};
  $L := $exists($r.list) ? $eval($r.list) : null;
  $L := $type($L) = "array" ? $L : ($type($L) = "object" and $type($L.values) = "array" ? $L.values : null);
  $on := function($i) { $L[$i] = true or $L[$i] = 1 or $L[$i] = "1" or $L[$i] = "true" };
  $C := ${q(cells)};
  ${svgOpen(W, H, 'xMinYMin')}
  & ($type($L) = "array" ? $join($map($C, function($b) { (
      $c := $on($b.i) ? ($b.a = 1 ? ${q(TONES.error)} : ${q(TONES.ok)}) : ${q(TONES.neutral)};
      ${pillExpr('$b.n', '$c', '$b.x', '$b.y', fs)}
    ) }), "") : "<text x='0' y='${fs + 2}' font-size='13' fill='currentColor' fill-opacity='0.6'>Waiting for data</text>")
  & "</svg>"
)` };
}

/* ── MTConnect conditions ── */
export function conditionList(rowExpr) {
  return `(
  ${X}
  $r := ${rowExpr};
  $L := $exists($r.list) ? $eval($r.list) : null;
  $L := $type($L) = "array" ? $L : ($type($L) = "object" ? [$L] : []);
  ${svgOpen(560, 150, 'xMinYMin')}
  & (
    $not($exists($r)) ? "<text x='0' y='16' font-size='13' fill='currentColor' fill-opacity='0.6'>Waiting for the first snapshot</text>"
    : $count($L) = 0 ? ${pillExpr('"All conditions normal"', q(TONES.ok), '1', '2', 15)}
      & "<text x='2' y='56' font-size='12' fill='currentColor' fill-opacity='0.65'>updated " & $r.updated & "</text>"
    : $join($map($L, function($c, $i) { $i < 4 ? (
        $col := $c.level = "Fault" ? ${q(TONES.error)} : ${q(TONES.warning)};
        ${pillExpr('$c.level', '$col', '0', '$i * 36 + 1', 13)}
        & "<text x='110' y='" & ($i * 36 + 15) & "' dominant-baseline='central' font-size='13' fill='currentColor' fill-opacity='0.8'>"
        & $x($join([$c.type, $c.nativeCode, $c.text][$ != null and $ != ""], " · ")) & "</text>"
      ) : "" }), "")
  )
  & "</svg>"
)`;
}

/* ── the Unified Namespace: one card per device (area / device / metric rows), up to max metrics each ── */
export function unsCards(rowsExpr, { max = 8, cols = 4 } = {}) {
  const W = 1000, gap = 12, cw = (W - gap * (cols - 1)) / cols, ch = 46 + max * 19;
  return `(
  ${X}
  $R := $filter(${rowsExpr}, function($e) { $substring($e.id, 0, 4) = "uns:" });
  $R := $type($R) = "array" ? $R : ($exists($R) ? [$R] : []);
  $P := $map($R, function($e) { ( $p := $split($substringAfter($e.id, "uns:"), "/"); { "area": $p[0], "dev": $p[1], "m": $join($p[[2..99]], "/"), "v": $e.value, "u": $e.updated } ) });
  $D := $distinct($P.dev);
  $D := $sort($type($D) = "array" ? $D : ($exists($D) ? [$D] : []));
  $rows := $ceil($count($D) / ${cols});
  $H := $max([60, $rows * ${ch + gap}]);
  "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 ${W} " & $H & "' width='100%' height='100%' preserveAspectRatio='xMinYMin meet' style='display:block;width:100%;height:100%;${FONT}'>"
  & ($count($D) = 0 ? "<text x='0' y='20' font-size='14' fill='currentColor' fill-opacity='0.6'>Waiting for UNS messages</text>" : "")
  & $join($map($D, function($dn, $i) { (
      $x0 := ($i % ${cols}) * ${cw + gap}; $y0 := $floor($i / ${cols}) * ${ch + gap};
      $M := $sort($filter($P, function($p) { $p.dev = $dn }), function($a, $b) { $a.m > $b.m });
      $M := $type($M) = "array" ? $M : [$M];
      "<g transform='translate(" & $x0 & "," & $y0 & ")'><rect x='0.5' y='0.5' width='${cw - 1}' height='${ch - 1}' rx='6' fill='currentColor' fill-opacity='0.04' stroke='currentColor' stroke-opacity='0.15'/>"
      & "<text x='14' y='24' font-size='16' font-weight='500' fill='currentColor'>" & $x($dn) & "</text>"
      & "<text x='${cw - 14}' y='24' text-anchor='end' font-size='12' fill='currentColor' fill-opacity='0.6'>" & $x($M[0].area) & " · " & $count($M) & "</text>"
      & $join($map($M, function($m, $j) { $j < ${max} ? (
          /* the value keeps its room; a long metric path is cut from the left (its last parts say most), full path on hover */
          $vs := $substring($string($m.v), 0, 18);
          $room := $max([4, $floor((${cw - 28} - 10 - $length($vs) * 7.4) / 6.7)]);
          $nm := $length($m.m) > $room ? "…" & $substring($m.m, $length($m.m) - $room + 1) : $m.m;
          "<text x='14' y='" & (52 + $j * 19) & "' font-size='12.5' fill='currentColor' fill-opacity='0.7'><title>" & $x($m.m) & "</title>" & $x($nm) & "</text>"
          & "<text x='${cw - 14}' y='" & (52 + $j * 19) & "' text-anchor='end' font-size='12.5' font-weight='500' fill='currentColor'>" & $x($vs) & "</text>"
        ) : "" }), "")
      & "</g>"
    ) }), "")
  & "</svg>"
)`;
}

/* ── GPU heat map: temperature per GPU (kit HMCOL temp stops), throttling GPUs outlined ── */
const HM_STOPS = [[30, '#1e3a8a'], [45, '#2563eb'], [60, '#03caaf'], [75, '#facc15'], [85, '#f97316'], [92, '#ef4444']];
export function heatMap(tempsRow, thrRow, { racks = 4, trays = 18, perTray = 4 } = {}) {
  const n = trays * perTray, cw = 11, ch = 26, gap = 4, L = 42, T = 18;
  const W = L + trays * (perTray * cw + gap), H = T + racks * (ch + 8) + 30;
  let fixed = '';
  for (let t = 0; t < trays; t += 3) { fixed += `<text x='${L + t * (perTray * cw + gap) + 2}' y='11' font-size='9' fill='currentColor' fill-opacity='0.6'>ct${String(t + 1).padStart(2, '0')}</text>`; }
  for (let r = 0; r < racks; r++) { fixed += `<text x='0' y='${T + r * (ch + 8) + ch / 2 + 4}' font-size='11' font-weight='600' fill='currentColor' fill-opacity='0.7'>R${String(r + 1).padStart(2, '0')}</text>`; }
  const ly = T + racks * (ch + 8) + 10;
  HM_STOPS.forEach(([v, c], i) => { fixed += `<rect x='${L + i * 64}' y='${ly}' width='14' height='10' fill='${c}'/><text x='${L + i * 64 + 18}' y='${ly + 9}' font-size='10' fill='currentColor' fill-opacity='0.7'>≤ ${v} °C</text>`; });
  fixed += `<rect x='${L + 6 * 64}' y='${ly}' width='14' height='10' fill='none' stroke='currentColor' stroke-width='1.4'/><text x='${L + 6 * 64 + 18}' y='${ly + 9}' font-size='10' fill='currentColor' fill-opacity='0.7'>throttling</text>`;
  const col = HM_STOPS.map(([v, c]) => `$v <= ${v} ? ${q(c)} : `).join('') + q(HM_STOPS[HM_STOPS.length - 1][1]);
  return { height: H, transform: `(
  $T := ${tempsRow}; $Th := ${thrRow};
  $V := $exists($T.list) ? $eval($T.list) : [];
  $Z := $exists($Th.list) ? $eval($Th.list) : [];
  $V := $type($V) = "array" ? $V : [];
  "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 ${W} ${H}' width='100%' height='100%' preserveAspectRatio='xMinYMin meet' style='display:block;width:100%;height:100%;${FONT}'>"
  & ${q(fixed)}
  & ($count($V) = 0 ? "<text x='${L}' y='${T + 20}' font-size='13' fill='currentColor' fill-opacity='0.6'>Waiting for the first GPU snapshot</text>" : "")
  & $join($map($V, function($v, $i) { $i < ${racks * n} ? (
      $r := $floor($i / ${n}); $k := $i % ${n}; $tr := $floor($k / ${perTray});
      $x := ${L} + $tr * ${perTray * cw + gap} + ($k % ${perTray}) * ${cw};
      $y := ${T} + $r * ${ch + 8};
      $c := $type($v) = "number" ? (${col}) : "none";
      "<rect x='" & $x & "' y='" & $y & "' width='${cw - 1.5}' height='${ch}' rx='2' fill='" & $c & "'"
      & ($type($v) = "number" ? "" : " stroke='${TONES.error}' stroke-dasharray='2 2'")
      & "><title>R" & ($r + 1) & " ct" & ($tr + 1) & " GPU " & ($k % ${perTray}) & ": " & ($type($v) = "number" ? $string($round($v)) & " °C" : "no data") & "</title></rect>"
      & ($Z[$i] = 2 ? "<rect x='" & ($x + 1) & "' y='" & ($y + 1) & "' width='${cw - 3.5}' height='${ch - 2}' rx='2' fill='none' stroke='currentColor' stroke-width='1.4'/>" : "")
    ) : "" }), "")
  & "</svg>"
)` };
}
