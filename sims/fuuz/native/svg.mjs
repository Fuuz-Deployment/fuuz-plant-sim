/*
 * svg.mjs: the shared-ui kit charts (dashboards/kit.js angularGauge, dashboards/page.js trendSvg) as JSONata transforms
 * that return an SVG string, for the native canvas SVG element (SVGInput.inputSVG). No script on the page: the
 * element re-renders the transform when the form data it names changes.
 *
 * JSONata has no trigonometry, so everything that does not move (bands, ticks, labels) is drawn here at build time,
 * and the needle reads its direction from a table of unit vectors, one per degree.
 */
export const LIGHT = { surface: '#FFFFFF', grid: '#D0D0D0', axis: '#6B6B6B', label: '#424242', text: '#141414',
  series: ['#0072B2', '#CC7824', '#056130'], status: { ok: '#188B3F', warning: '#A8690B', error: '#D92C26', info: '#2677D9' } };
const t = LIGHT;
const q = s => JSON.stringify(s);
const f = n => +n.toFixed(2);

/* ── gauge (kit angularGauge: semi sweep, needle, status bands) ── */
export function gaugeTransform({ value, min = 0, max = 100, unit = '', label = '', ranges = [], decimals = 1 }) {
  const W = 260, H = 200, m = 8, tickPad = 24;
  const r = Math.max(30, Math.min((W - 2 * m) / 2 - tickPad, H - m - tickPad - 78)), cx = W / 2, cy = m + tickPad + r;
  const th = Math.max(8, Math.min(30, r * 0.2));
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const ang = x => -90 + 180 * (clamp(x, min, max) - min) / ((max - min) || 1);
  const polar = (R, deg) => { const a = (deg - 90) * Math.PI / 180; return [cx + R * Math.cos(a), cy + R * Math.sin(a)]; };
  const arc = (r0, r1, a0, a1) => {
    const large = Math.abs(a1 - a0) > 180 ? 1 : 0, p0 = polar(r1, a0), p1 = polar(r1, a1), q1 = polar(r0, a1), q0 = polar(r0, a0);
    return `M${f(p0[0])} ${f(p0[1])}A${r1} ${r1} 0 ${large} 1 ${f(p1[0])} ${f(p1[1])}L${f(q1[0])} ${f(q1[1])}A${r0} ${r0} 0 ${large} 0 ${f(q0[0])} ${f(q0[1])}Z`;
  };
  const step = (() => { const span = max - min; let s = 10 ** Math.floor(Math.log10(span / 5)); const e = span / 5 / s; if (e >= 7.5) { s *= 10; } else if (e >= 3.5) { s *= 5; } else if (e >= 1.5) { s *= 2; } return s; })();
  const ticks = []; for (let v = Math.ceil(min / step) * step; v <= max + 1e-9; v += step) { ticks.push(+v.toFixed(10)); }
  const valueSize = Math.max(16, Math.min(36, r * 0.3)), textY = cy + 24 + valueSize * 0.5;
  let fixed = '';
  for (const tv of ticks) { const [x, y] = polar(r + 16, ang(tv)); fixed += `<text x="${f(x)}" y="${f(y)}" text-anchor="middle" dominant-baseline="middle" font-size="11" fill="currentColor" fill-opacity="0.72">${tv}</text>`; }
  if (!ranges.length) { fixed += `<path d="${arc(r - th, r, -90, 90)}" fill="currentColor" fill-opacity="0.16"/>`; }
  for (const g of ranges) { fixed += `<path d="${arc(r - th, r, ang(g.from), ang(g.to))}" fill="${t.status[g.tone]}" stroke="none" stroke-width="1"/>`; }
  for (const tv of ticks) { const [x0, y0] = polar(r + 1, ang(tv)), [x1, y1] = polar(r + 6, ang(tv)); fixed += `<line x1="${f(x0)}" y1="${f(y0)}" x2="${f(x1)}" y2="${f(y1)}" stroke="currentColor" stroke-opacity="0.45" stroke-width="1"/>`; }
  if (label) { fixed += `<text x="${cx}" y="${f(textY + valueSize * 0.5 + 12)}" text-anchor="middle" font-size="12" fill="currentColor" fill-opacity="0.72">${label}</text>`; }
  const bandColor = ranges.map(g => `($v >= ${g.from} and $v <= ${g.to}) ? ${q(t.status[g.tone])} : `).join('') + q('currentColor');
  return `(
  $raw := ${value};
  $has := $type($raw) = "number";
  $v := $has ? $raw : ${min};
  $c := $v < ${min} ? ${min} : ($v > ${max} ? ${max} : $v);
  $a := $round(-90 + 180 * ($c - ${min}) / ${(max - min) || 1});
  $x := ($a - 90) * 0.017453292519943295;
  $u := { "c": 1 - $power($x, 2) / 2 + $power($x, 4) / 24 - $power($x, 6) / 720 + $power($x, 8) / 40320 - $power($x, 10) / 3628800 + $power($x, 12) / 479001600,
          "s": $x - $power($x, 3) / 6 + $power($x, 5) / 120 - $power($x, 7) / 5040 + $power($x, 9) / 362880 - $power($x, 11) / 39916800 + $power($x, 13) / 6227020800 };
  $n := function($x) { $formatNumber($x, "0.0") };
  $tip := { "x": ${cx} + ${f(r - th * 0.25)} * $u.c, "y": ${cy} + ${f(r - th * 0.25)} * $u.s };
  $b1 := { "x": ${cx} - 5 * $u.s, "y": ${cy} + 5 * $u.c }; $b2 := { "x": ${cx} + 5 * $u.s, "y": ${cy} - 5 * $u.c };
  $col := $has ? (${bandColor}) : ${q('currentColor')};
  "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 ${W} ${H}' width='100%' height='100%' preserveAspectRatio='xMidYMid meet' style='display:block;width:100%;height:100%;font-family:Roboto,Helvetica Neue,Arial,sans-serif'>"
  & "<text x='${cx}' y='${f(textY)}' text-anchor='middle' dominant-baseline='middle' font-size='${f(valueSize)}' font-weight='600' fill='" & $col & "' style='font-variant-numeric:tabular-nums'>"
  & ($has ? $formatNumber($raw, "${decimals ? '0.' + '0'.repeat(decimals) : '0'}") : "-")
  & ${unit ? q(`<tspan font-size='${f(Math.max(11, valueSize * 0.5))}' fill='currentColor' fill-opacity='0.72' font-weight='400' dx='3'>${unit}</tspan>`) : '""'} & "</text>"
  & ${q(fixed.replace(/"/g, "'"))}
  & ($has ? "<polygon points='" & $n($tip.x) & "," & $n($tip.y) & " " & $n($b1.x) & "," & $n($b1.y) & " " & $n($b2.x) & "," & $n($b2.y) & "' fill='currentColor'/>" : "")
  & "<circle cx='${cx}' cy='${cy}' r='7' fill='currentColor' stroke='none' stroke-width='2'/></svg>"
)`;
}

/* ── trend (page.js trendSvg: one series, area fill, monotone cubic, 4 grid lines, -Ns..now axis) ──
   points: a JSONata expression for [{ ms, v }] in time order */
export function trendTransform({ points, spanS = 120, min = null, max = null, H = 240 }) {
  const W = 640, L = 52, R = 12, T = 12, B = 26;
  return `(
  $p0 := $filter(${points}, function($e) { $type($e.ms) = "number" and $type($e.v) = "number" });
  $p0 := $type($p0) = "array" ? $p0 : ($exists($p0) ? [$p0] : []);
  $now := $count($p0) ? $p0[-1].ms : $millis();
  $first := $count($p0) ? $p0[0].ms : $now;
  $span := $max([20000, $min([${spanS * 1000}, ($now - $first) * 1.05])]);
  $pts := $filter($p0, function($e) { $e.ms >= $now - $span });
  $pts := $type($pts) = "array" ? $pts : ($exists($pts) ? [$pts] : []);
  $vs := $pts.v;
  $lo0 := $count($pts) ? $min([$vs${min != null ? `, ${min}` : ''}]) : 0;
  $hi0 := $count($pts) ? $max([$vs${max != null ? `, ${max}` : ''}]) : 1;
  $flat := $hi0 - $lo0 < 0.000000001;
  $hi1 := $flat ? $lo0 + $max([1, $abs($lo0) * 0.1]) : $hi0;
  $lo1 := $flat ? $lo0 - ($hi1 - $lo0) * 0.5 : $lo0;
  $pad := ($hi1 - $lo1) * 0.08; $lo := $lo1 - $pad; $hi := $hi1 + $pad;
  $X := function($x) { ${L} + ${W - L - R} * (1 - ($now - $x) / $span) };
  $Y := function($v) { ${T} + ${H - T - B} * (1 - ($v - $lo) / ($hi - $lo)) };
  $n := function($x) { $formatNumber($x, "0.0") };
  $lab := function($v) { $abs($hi - $lo) >= 20 ? $formatNumber($v, "0") : $formatNumber($v, "0.0") };
  $grid := $join([0..4].( $gv := $lo + ($hi - $lo) * $ / 4; $gy := $Y($gv);
    "<line x1='${L}' x2='${W - R}' y1='" & $n($gy) & "' y2='" & $n($gy) & "' stroke='currentColor' stroke-opacity='0.16' stroke-width='1' vector-effect='non-scaling-stroke'/><text x='${L - 8}' y='" & $n($gy + 4) & "' text-anchor='end' font-size='12' fill='currentColor' fill-opacity='0.72'>" & $lab($gv) & "</text>" ));
  $xs := $join([0..3].( $tx := ${L} + ${W - L - R} * $ / 3;
    "<text x='" & $n($tx) & "' y='${H - 6}' text-anchor='middle' font-size='12' fill='currentColor' fill-opacity='0.72'>" & ($ = 3 ? "now" : "-" & $string($round(($span / 1000) * (1 - $ / 3))) & "s") & "</text>" ));
  $xy := $append($map($pts, function($e) { { "x": $X($e.ms), "y": $Y($e.v) } }), $count($pts) ? [{ "x": ${W - R}, "y": $Y($pts[-1].v) }] : []);
  $xy := $filter($xy, function($e, $i) { $i = 0 or $e.x - $xy[$i - 1].x > 0.05 });
  $xy := $type($xy) = "array" ? $xy : ($exists($xy) ? [$xy] : []);
  $k := $count($xy);
  $line := $k < 2 ? "" : $k < 3
    ? "M" & $n($xy[0].x) & " " & $n($xy[0].y) & "L" & $n($xy[1].x) & " " & $n($xy[1].y)
    : (
      $dx := $map([0..$k - 2], function($i) { $xy[$i + 1].x - $xy[$i].x });
      $m := $map([0..$k - 2], function($i) { ($xy[$i + 1].y - $xy[$i].y) / $dx[$i] });
      $tg := $map([0..$k - 1], function($i) { $i = 0 ? $m[0] : ($i = $k - 1 ? $m[$k - 2] : ($m[$i - 1] * $m[$i] <= 0 ? 0 : ($m[$i - 1] + $m[$i]) / 2)) });
      "M" & $n($xy[0].x) & " " & $n($xy[0].y) & $join($map([0..$k - 2], function($i) { (
        $mi := $m[$i]; $s := $dx[$i] / 3;
        $al := $mi = 0 ? 0 : $tg[$i] / $mi; $be := $mi = 0 ? 0 : $tg[$i + 1] / $mi; $hh := $al * $al + $be * $be;
        $sc := $hh > 9 ? 3 / $sqrt($hh) : 1;
        $t0 := $mi = 0 ? 0 : $sc * $al * $mi; $t1 := $mi = 0 ? 0 : $sc * $be * $mi;
        "C" & $n($xy[$i].x + $s) & " " & $n($xy[$i].y + $t0 * $s) & " " & $n($xy[$i + 1].x - $s) & " " & $n($xy[$i + 1].y - $t1 * $s) & " " & $n($xy[$i + 1].x) & " " & $n($xy[$i + 1].y)
      ) }))
    );
  $area := $k < 2 ? "" : "<path d='" & $line & "L" & $n($xy[-1].x) & " ${H - B}L" & $n($xy[0].x) & " ${H - B}Z' fill='${t.series[0]}' opacity='0.14'/>";
  "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 ${W} ${H}' preserveAspectRatio='none' width='100%' height='100%' style='display:block;width:100%;height:100%;font-family:Roboto,Helvetica Neue,Arial,sans-serif'>"
  & $grid & "<line x1='${L}' x2='${W - R}' y1='${H - B}' y2='${H - B}' stroke='currentColor' stroke-opacity='0.45' stroke-width='1' vector-effect='non-scaling-stroke'/>" & $xs
  & $area & ($k < 2 ? "<text x='${(W + L) / 2}' y='${H / 2}' text-anchor='middle' font-size='13' fill='currentColor' fill-opacity='0.72'>Waiting for data</text>" : "<path d='" & $line & "' fill='none' stroke='${t.series[0]}' stroke-width='2' stroke-linejoin='round' vector-effect='non-scaling-stroke'/>")
  & "</svg>"
)`;
}
