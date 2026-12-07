/*
 * charts.mjs: more shared-ui kit charts as JSONata → SVG transforms for the native SVG element (see svg.mjs):
 *   multiTrendTransform  several series over a history table, shared axis, legend, smooth or stepped lines
 *   timelineTransform    a state timeline: one bar, a segment per state, colored by status tone, share legend
 * Neutral colors are currentColor (theme-aware); series and status colors are the kit's.
 */
import { LIGHT as t } from './svg.mjs';

const arr = v => `$type(${v}) = "array" ? ${v} : ($exists(${v}) ? [${v}] : [])`;

/* rows { k, ms, v } in any order; series [{ key, label, color, dash, step, area, current }] — current is an
   expression for the live value, which carries a series that has not changed inside the window across it */
export function multiTrendTransform({ rows, series, spanS = 120, H = 240, W = 960, min = null, max = null }) {
  /* the SVG element sizes a chart from its viewBox ratio at the element's height, so W should match the card width */
  /* two or more series: the legend gets its own band above the plot, each entry spaced by its label's length */
  const L = 52, R = 12, T = series.length > 1 ? 30 : 12, B = 26;
  let lx = L + 8;
  const ser = JSON.stringify(series.map(s => { const x = lx; lx += 40 + String(s.label || s.key).length * 7;
    return { key: s.key, label: s.label, color: s.color, dash: s.dash || '', step: !!s.step, area: !!s.area, lx: x }; }));
  const cur = series.map(s => `"${s.key}": ${s.current || 'null'}`).join(', ');
  return `(
  $all := $filter(${rows}, function($e) { $type($e.ms) = "number" });
  $all := ${arr('$all')};
  $S := ${ser};
  $C := { ${cur} };
  $now := $count($all) ? $max($all.ms) : $millis();
  $first := $count($all) ? $min($all.ms) : $now;
  $span := $max([20000, $min([${spanS * 1000}, ($now - $first) * 1.05])]);
  $t0 := $now - $span;
  $pts := function($key) { (
    $r := $sort($filter($all, function($e) { $e.k = $key and $type($e.v) = "number" }), function($a, $b) { $a.ms > $b.ms });
    $r := ${arr('$r')};
    $in := $filter($r, function($e) { $e.ms >= $t0 });
    $in := ${arr('$in')};
    $pre := $filter($r, function($e) { $e.ms < $t0 });
    $pre := ${arr('$pre')};
    $c := $lookup($C, $key);
    $startV := $count($pre) ? $pre[-1].v : ($count($in) ? null : ($type($c) = "number" ? $c : null));
    $append($type($startV) = "number" ? [{ "ms": $t0, "v": $startV }] : [], $in)
  ) };
  $P := $map($S, function($s) { { "s": $s, "p": $pts($s.key) } });
  $vs := $append(${min != null ? `[${min}]` : '[]'}, $append(${max != null ? `[${max}]` : '[]'}, $P.p.v));
  $vs := ${arr('$vs')};
  $lo0 := $count($vs) ? $min($vs) : 0; $hi0 := $count($vs) ? $max($vs) : 1;
  $flat := $hi0 - $lo0 < 0.000000001;
  $hi1 := $flat ? $lo0 + $max([1, $abs($lo0) * 0.1]) : $hi0;
  $lo1 := $flat ? $lo0 - ($hi1 - $lo0) * 0.5 : $lo0;
  $pad := ($hi1 - $lo1) * 0.08; $lo := $lo1 - $pad; $hi := $hi1 + $pad;
  $X := function($x) { ${L} + ${W - L - R} * (1 - ($now - $x) / $span) };
  $Y := function($v) { ${T} + ${H - T - B} * (1 - ($v - $lo) / ($hi - $lo)) };
  $n := function($x) { $formatNumber($x, "0.0") };
  $lab := function($v) { $abs($hi - $lo) >= 20 ? $formatNumber($v, "#,##0") : $formatNumber($v, "0.0") };
  $spline := function($xy) { (
    $k := $count($xy);
    $k < 2 ? "" : $k < 3 ? "M" & $n($xy[0].x) & " " & $n($xy[0].y) & "L" & $n($xy[1].x) & " " & $n($xy[1].y) : (
      $dx := $map([0..$k - 2], function($i) { $xy[$i + 1].x - $xy[$i].x });
      $m := $map([0..$k - 2], function($i) { ($xy[$i + 1].y - $xy[$i].y) / $dx[$i] });
      $tg := $map([0..$k - 1], function($i) { $i = 0 ? $m[0] : ($i = $k - 1 ? $m[$k - 2] : ($m[$i - 1] * $m[$i] <= 0 ? 0 : ($m[$i - 1] + $m[$i]) / 2)) });
      "M" & $n($xy[0].x) & " " & $n($xy[0].y) & $join($map([0..$k - 2], function($i) { (
        $mi := $m[$i]; $s := $dx[$i] / 3;
        $al := $mi = 0 ? 0 : $tg[$i] / $mi; $be := $mi = 0 ? 0 : $tg[$i + 1] / $mi; $hh := $al * $al + $be * $be;
        $sc := $hh > 9 ? 3 / $sqrt($hh) : 1;
        $a0 := $mi = 0 ? 0 : $sc * $al * $mi; $a1 := $mi = 0 ? 0 : $sc * $be * $mi;
        "C" & $n($xy[$i].x + $s) & " " & $n($xy[$i].y + $a0 * $s) & " " & $n($xy[$i + 1].x - $s) & " " & $n($xy[$i + 1].y - $a1 * $s) & " " & $n($xy[$i + 1].x) & " " & $n($xy[$i + 1].y)
      ) }))
    )
  ) };
  $draw := function($s, $p) { (
    $xy0 := $map($p, function($e) { { "x": $X($e.ms), "y": $Y($e.v) } });
    $xy0 := ${arr('$xy0')};
    $xy1 := $count($xy0) ? $append($xy0, [{ "x": ${W - R}, "y": $xy0[-1].y }]) : [];
    $xy := $s.step
      ? $reduce($xy1, function($acc, $e) { $count($acc) = 0 ? [$e] : $append($acc, [{ "x": $e.x, "y": $acc[-1].y }, $e]) }, [])
      : $filter($xy1, function($e, $i) { $i = 0 or $e.x - $xy1[$i - 1].x > 0.05 });
    $xy := ${arr('$xy')};
    $d := $s.step ? ($count($xy) > 1 ? "M" & $join($map($xy, function($e) { $n($e.x) & " " & $n($e.y) }), "L") : "") : $spline($xy);
    $d = "" ? "" : (($s.area ? "<path d='" & $d & "L" & $n($xy[-1].x) & " ${H - B}L" & $n($xy[0].x) & " ${H - B}Z' fill='" & $s.color & "' opacity='0.14'/>" : "")
      & "<path d='" & $d & "' fill='none' stroke='" & $s.color & "' stroke-width='2' stroke-linejoin='round' vector-effect='non-scaling-stroke'" & ($s.dash ? " stroke-dasharray='" & $s.dash & "'" : "") & "/>")
  ) };
  $paths := $join($map($P, function($q) { $draw($q.s, $q.p) }));
  $grid := $join($map([0..4], function($g) { (
    $gv := $lo + ($hi - $lo) * $g / 4; $gy := $Y($gv);
    "<line x1='${L}' x2='${W - R}' y1='" & $n($gy) & "' y2='" & $n($gy) & "' stroke='currentColor' stroke-opacity='0.16' stroke-width='1' vector-effect='non-scaling-stroke'/><text x='${L - 8}' y='" & $n($gy + 4) & "' text-anchor='end' font-size='12' fill='currentColor' fill-opacity='0.72'>" & $lab($gv) & "</text>"
  ) }));
  $xs := $join($map([0..3], function($g) {
    "<text x='" & $n(${L} + ${W - L - R} * $g / 3) & "' y='${H - 6}' text-anchor='middle' font-size='12' fill='currentColor' fill-opacity='0.72'>" & ($g = 3 ? "now" : "-" & $string($round(($span / 1000) * (1 - $g / 3))) & "s") & "</text>" }));
  $legend := $count($S) < 2 ? "" : $join($map($S, function($s, $i) {
    "<line x1='" & $string($s.lx) & "' x2='" & $string($s.lx + 22) & "' y1='10' y2='10' stroke='" & $s.color & "' stroke-width='2'" & ($s.dash ? " stroke-dasharray='" & $s.dash & "'" : "") & "/><text x='" & $string($s.lx + 28) & "' y='14' font-size='12' fill='currentColor' fill-opacity='0.85'>" & $s.label & "</text>" }));
  "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 ${W} ${H}' preserveAspectRatio='none' width='100%' height='100%' style='display:block;width:100%;height:100%;font-family:Roboto,Helvetica Neue,Arial,sans-serif'>"
  & $grid & "<line x1='${L}' x2='${W - R}' y1='${H - B}' y2='${H - B}' stroke='currentColor' stroke-opacity='0.45' stroke-width='1' vector-effect='non-scaling-stroke'/>" & $xs
  & ($paths = "" ? "<text x='${(W + L) / 2}' y='${H / 2}' text-anchor='middle' font-size='13' fill='currentColor' fill-opacity='0.72'>Waiting for data</text>" : $paths) & $legend
  & "</svg>"
)`;
}

/* rows { k, ms, s } (state text samples); current: an expression for the live state text */
export function timelineTransform({ rows, key, current, spanS = 120, W = 1280 }) {
  const H = 92, L = 12, R = 12, barY = 8, barH = 34;
  return `(
  $all := $filter(${rows}, function($e) { $type($e.ms) = "number" });
  $all := ${arr('$all')};
  $now := $count($all) ? $max($all.ms) : $millis();
  $first := $count($all) ? $min($all.ms) : $now;
  $span := $max([20000, $min([${spanS * 1000}, ($now - $first) * 1.05])]);
  $t0 := $now - $span;
  $r := $sort($filter($all, function($e) { $e.k = ${JSON.stringify(key)} and $exists($e.s) }), function($a, $b) { $a.ms > $b.ms });
  $r := ${arr('$r')};
  $pre := $filter($r, function($e) { $e.ms < $t0 });
  $pre := ${arr('$pre')};
  $in := $filter($r, function($e) { $e.ms >= $t0 });
  $in := ${arr('$in')};
  $cur := ${current};
  $startS := $count($pre) ? $pre[-1].s : ($count($in) ? $in[0].s : $cur);
  $ch := $append($exists($startS) ? [{ "ms": $t0, "s": $startS }] : [], $in);
  $ch := ${arr('$ch')};
  $segs := $map($ch, function($e, $i) { { "s": $e.s, "a": $e.ms, "b": $i < $count($ch) - 1 ? $ch[$i + 1].ms : $now } });
  $segs := ${arr('$segs')};
  $X := function($x) { ${L} + ${W - L - R} * (1 - ($now - $x) / $span) };
  $tone := function($x) { (
    $l := $lowercase($string($x));
    $contains($l, /fault|alarm|error|abort|trip|e-?stop/) ? "${t.status.error}"
    : $contains($l, /run|produc|execut|auto/) ? "${t.status.ok}"
    : $contains($l, /starv|block|hold|wait|idle|pause|slow/) ? "${t.status.warning}"
    : $contains($l, /stop|off|down/) ? "#8A8A8A"
    : "${t.status.info}"
  ) };
  $n := function($x) { $formatNumber($x, "0.0") };
  $bars := $join($map($segs, function($g) {
    "<rect x='" & $n($X($g.a)) & "' y='${barY}' width='" & $n($max([0.5, $X($g.b) - $X($g.a)])) & "' height='${barH}' fill='" & $tone($g.s) & "'><title>" & $g.s & "</title></rect>" }));
  $names := $distinct($segs.s);
  $names := ${arr('$names')};
  $share := function($nm) { $round(100 * $sum($map($filter($segs, function($g) { $g.s = $nm }), function($g) { $g.b - $g.a })) / $span) };
  $legend := $join($map($names, function($nm, $i) {
    "<rect x='" & $string(${L} + $i * 160) & "' y='${barY + barH + 18}' width='12' height='12' rx='2' fill='" & $tone($nm) & "'/><text x='" & $string(${L + 18} + $i * 160) & "' y='${barY + barH + 28}' font-size='12' fill='currentColor' fill-opacity='0.85'>" & $nm & " · " & $string($share($nm)) & "%</text>" }));
  "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 ${W} ${H}' preserveAspectRatio='none' width='100%' height='100%' style='display:block;width:100%;height:100%;font-family:Roboto,Helvetica Neue,Arial,sans-serif'>"
  & "<rect x='${L}' y='${barY}' width='${W - L - R}' height='${barH}' rx='4' fill='currentColor' fill-opacity='0.08'/>"
  & ($count($segs) ? $bars & $legend : "<text x='${W / 2}' y='${barY + barH / 2 + 4}' text-anchor='middle' font-size='13' fill='currentColor' fill-opacity='0.72'>Waiting for data</text>")
  & "<text x='${L}' y='${H - 2}' font-size='11' fill='currentColor' fill-opacity='0.6'>-" & $string($round($span / 1000)) & "s</text><text x='${W - R}' y='${H - 2}' text-anchor='end' font-size='11' fill='currentColor' fill-opacity='0.6'>now</text>"
  & "</svg>"
)`;
}

/* throughput caption: rate of a counter over the window, as markdown */
export function rateTransform({ rows, key, unit }) {
  return `(
  $r := $sort($filter(${rows}, function($e) { $e.k = ${JSON.stringify(key)} and $type($e.v) = "number" }), function($a, $b) { $a.ms > $b.ms });
  $r := ${arr('$r')};
  $count($r) < 2 ? "**–** ${unit}" : (
    $dt := ($r[-1].ms - $r[0].ms) / 60000;
    $dv := $r[-1].v - $r[0].v;
    "**" & $formatNumber($dt > 0 ? $dv / $dt : 0, "#,##0.0") & "** ${unit} · over the last " & $string($round($dt * 60)) & " s"
  )
)`;
}
