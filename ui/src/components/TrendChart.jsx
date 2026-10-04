import React from 'react';
import EChart, { axisStyle, baseOption, TIME_LABELS } from './EChart.jsx';
import { STATES, label as stateLabel } from '../lib/states.js';
import { unit as fmtUnit, duration } from '../lib/format.js';

/*
 * Small multiples on one time axis (one ECharts instance, shared zoom and crosshair):
 *   optional state timeline (machine_state spans) on top,
 *   one panel per series: raw line, or rollup avg with its min–max band, or both (overlay),
 *   Bad samples drawn as red rings and Uncertain as amber rings, never dropped
 *     (a Bad sample with no value is ringed at the last good value),
 *   optional quality strip at the bottom: Bad / Uncertain counts per time bin (only when there are any).
 *
 * Lines are drawn sample-and-hold (step): the collector stores on change (deadband), so a value
 * holds until the next stored sample, and a rollup bucket with no samples means "no change".
 *
 * series: [{ key, label, unit, data: {res, rows}, overlay?: {res, rows} }]
 */
const PANEL = 132;
const GAP = 34;
const STATE_H = 22;
const QUAL_H = 40;

const isRaw = d => d && d.res === 'raw';
const fmtNum = v => (v === null || v === undefined || Number.isNaN(v) ? '–' : Math.abs(v) >= 1000 ? Math.round(v).toLocaleString('en-US') : String(Math.round(v * 100) / 100));

function qualityBins(series, from, to, bins = 120) {
  const w = (to - from) / bins;
  const bad = new Array(bins).fill(0);
  const unc = new Array(bins).fill(0);
  const add = (t, b, u) => { const i = Math.min(bins - 1, Math.max(0, Math.floor((t - from) / w))); bad[i] += b; unc[i] += u; };
  for (const s of series) {
    for (const d of [s.data, s.overlay]) {
      if (!d) { continue; }
      if (isRaw(d)) { d.rows.forEach(r => { if (r.quality !== 'Good') { add(r.t, r.quality === 'Bad' ? 1 : 0, r.quality === 'Uncertain' ? 1 : 0); } }); }
      else if (!s.overlay || d === s.overlay) { d.rows.forEach(r => { if (r.nBad || r.nUnc) { add(r.t, r.nBad, r.nUnc); } }); }
    }
  }
  return { bad: bad.map((v, i) => [from + (i + 0.5) * w, v || null]), unc: unc.map((v, i) => [from + (i + 0.5) * w, v || null]), any: bad.some(Boolean) || unc.some(Boolean) };
}

export function trendHeight({ panels, states, quality }) {
  return 40 + (states ? STATE_H + 18 : 0) + panels * (PANEL + GAP) + (quality ? QUAL_H + 12 : 0) + 40;
}

export default function TrendChart({ series, from, to, states, quality = true, label }) {
  const bins = quality ? qualityBins(series, from, to) : null;
  const qb = bins && bins.any ? bins : null;
  const height = trendHeight({ panels: series.length, states: !!states, quality: !!qb });

  const option = t => {
    const grids = [];
    const xAxes = [];
    const yAxes = [];
    const out = [];
    let top = 40;
    const x = (i, showLabels) => ({ type: 'time', gridIndex: i, min: from, max: to, ...axisStyle(t), axisLabel: { ...axisStyle(t).axisLabel, show: showLabels, hideOverlap: true, formatter: TIME_LABELS }, splitLine: { show: false } });
    const lastPanel = series.length - 1 + (states ? 1 : 0);

    if (states) {
      grids.push({ left: 72, right: 24, top, height: STATE_H });
      xAxes.push(x(0, false));
      yAxes.push({ type: 'category', gridIndex: 0, data: ['State'], ...axisStyle(t), axisTick: { show: false }, axisLine: { show: false }, axisLabel: { ...axisStyle(t).axisLabel, fontSize: 11 } });
      out.push({
        id: 'state', name: '_state', type: 'custom', xAxisIndex: 0, yAxisIndex: 0,
        data: states.map(s => ({ value: [s.from, s.to, 0, STATES.indexOf(s.state)], state: s.state, reason: s.reason, itemStyle: { color: t.state(STATES.includes(s.state) ? s.state : 'Idle') } })),
        renderItem: (params, api) => {
          const a = api.coord([api.value(0), 0]);
          const b = api.coord([api.value(1), 0]);
          const h = api.size([0, 1])[1] * 0.8;
          const rect = { x: a[0], y: a[1] - h / 2, width: Math.max(1, b[0] - a[0]), height: h };
          const c = params.coordSys;
          const clipped = { x: Math.max(rect.x, c.x), y: rect.y, width: Math.min(rect.x + rect.width, c.x + c.width) - Math.max(rect.x, c.x), height: rect.height };
          return clipped.width > 0 ? { type: 'rect', shape: clipped, style: api.style() } : null;
        },
        encode: { x: [0, 1], y: 2 },
        tooltip: { trigger: 'item', formatter: p => '<b>' + stateLabel(p.data.state) + '</b>' + (p.data.reason ? ' · ' + p.data.reason : '') + '<br/>' + new Date(p.value[0]).toLocaleString() + '<br/>for ' + duration(p.value[1] - p.value[0]) + ' (sim)' }
      });
      top += STATE_H + 18;
    }

    series.forEach((s, k) => {
      const gi = grids.length;
      const color = t.series[k % t.series.length];
      grids.push({ left: 72, right: 24, top, height: PANEL });
      xAxes.push(x(gi, gi === lastPanel && !qb));
      yAxes.push({ type: 'value', gridIndex: gi, scale: true, ...axisStyle(t), name: s.label + (s.unit ? ' (' + fmtUnit(s.unit) + ')' : ''),
        nameLocation: 'end', nameGap: 10, nameTextStyle: { ...axisStyle(t).nameTextStyle, align: 'left', color: t.text2, fontSize: 12 },
        axisLabel: { ...axisStyle(t).axisLabel, formatter: fmtNum }, splitNumber: 3 });
      const roll = isRaw(s.data) ? s.overlay : s.data;
      const raw = isRaw(s.data) ? s.data : null;
      if (roll && roll.rows.length) {
        out.push({ id: k + ':lo', name: '_lo' + k, type: 'line', xAxisIndex: gi, yAxisIndex: gi, data: roll.rows.map(r => [r.t, r.min]), stack: 'band' + k, step: 'end', symbol: 'none', lineStyle: { opacity: 0 }, silent: true, tooltip: { show: false } });
        out.push({ id: k + ':band', name: 'Min–max', type: 'line', xAxisIndex: gi, yAxisIndex: gi, data: roll.rows.map(r => [r.t, r.max !== null && r.min !== null ? r.max - r.min : null]), stack: 'band' + k, step: 'end', symbol: 'none', lineStyle: { opacity: 0 }, areaStyle: { color, opacity: 0.16 }, color, silent: true, tooltip: { show: false } });
        out.push({ id: k + ':avg', name: s.label + (raw ? ' · avg' : ''), type: 'line', xAxisIndex: gi, yAxisIndex: gi, data: roll.rows.map(r => [r.t, r.avg]), step: 'end', showSymbol: false, color, lineStyle: { width: raw ? 2.5 : 1.75 }, connectNulls: false, z: 3 });
        const badB = roll.rows.filter(r => r.nBad || r.nUnc);
        if (badB.length) {
          out.push({ id: k + ':rbad', name: 'Bad', type: 'scatter', xAxisIndex: gi, yAxisIndex: gi, data: badB.filter(r => r.nBad).map(r => ({ value: [r.t, r.avg ?? r.min], nBad: r.nBad, n: r.n })), symbol: 'emptyCircle', symbolSize: 9, itemStyle: { color: t.bad, borderWidth: 2 }, z: 5,
            tooltip: { trigger: 'item', formatter: p => 'Bad samples: <b>' + p.data.nBad + '</b> of ' + p.data.n + '<br/>' + new Date(p.value[0]).toLocaleString() } });
          out.push({ id: k + ':runc', name: 'Uncertain', type: 'scatter', xAxisIndex: gi, yAxisIndex: gi, data: badB.filter(r => r.nUnc && !r.nBad).map(r => ({ value: [r.t, r.avg ?? r.min], nUnc: r.nUnc, n: r.n })), symbol: 'emptyCircle', symbolSize: 8, itemStyle: { color: t.warn, borderWidth: 2 }, z: 5,
            tooltip: { trigger: 'item', formatter: p => 'Uncertain samples: <b>' + p.data.nUnc + '</b> of ' + p.data.n } });
        }
      }
      if (raw) {
        let last = null;
        const line = [];
        const bad = [];
        const unc = [];
        raw.rows.forEach(r => {
          if (r.quality === 'Bad') { line.push([r.t, null]); bad.push({ value: [r.t, r.v ?? last], hasValue: r.v !== null && r.v !== undefined, q: r.q }); return; }
          if (r.v !== null && r.v !== undefined) { last = r.v; }
          line.push([r.t, r.v]);
          if (r.quality === 'Uncertain') { unc.push({ value: [r.t, r.v], q: r.q }); }
        });
        out.push({ id: k + ':raw', name: s.label + (roll ? ' · raw' : ''), type: 'line', xAxisIndex: gi, yAxisIndex: gi, data: line, showSymbol: false, color: roll ? t.text3 : color,
          lineStyle: { width: roll ? 1 : 1.5, opacity: roll ? 0.7 : 1 }, connectNulls: false, step: 'end', sampling: line.length > 4000 ? 'lttb' : undefined, z: 2 });
        if (bad.length) {
          out.push({ id: k + ':bad', name: 'Bad', type: 'scatter', xAxisIndex: gi, yAxisIndex: gi, data: bad, symbol: 'emptyCircle', symbolSize: 9, itemStyle: { color: t.bad, borderWidth: 2 }, z: 5,
            tooltip: { trigger: 'item', formatter: p => '<b>Bad sample</b> (q ' + p.data.q + ')<br/>' + new Date(p.value[0]).toLocaleString() + '<br/>' + (p.data.hasValue ? 'value ' + fmtNum(p.value[1]) + ', not trusted' : 'no value; ringed at the last good value') } });
        }
        if (unc.length) {
          out.push({ id: k + ':unc', name: 'Uncertain', type: 'scatter', xAxisIndex: gi, yAxisIndex: gi, data: unc, symbol: 'emptyCircle', symbolSize: 8, itemStyle: { color: t.warn, borderWidth: 2 }, z: 5,
            tooltip: { trigger: 'item', formatter: p => '<b>Uncertain sample</b><br/>' + new Date(p.value[0]).toLocaleString() + '<br/>value ' + fmtNum(p.value[1]) } });
        }
      }
      top += PANEL + GAP;
    });

    if (qb) {
      const gi = grids.length;
      grids.push({ left: 72, right: 24, top: top - 12, height: QUAL_H });
      xAxes.push(x(gi, true));
      yAxes.push({ type: 'value', gridIndex: gi, minInterval: 1, splitNumber: 1, ...axisStyle(t), name: 'Quality', nameLocation: 'middle', nameGap: 44, nameRotate: 0,
        nameTextStyle: { ...axisStyle(t).nameTextStyle, fontSize: 11 }, axisLabel: { ...axisStyle(t).axisLabel, fontSize: 10 } });
      out.push({ id: 'q:bad', name: 'Bad', type: 'bar', stack: 'q', xAxisIndex: gi, yAxisIndex: gi, data: qb.bad, color: t.bad, barMaxWidth: 8, barMinHeight: 2 });
      out.push({ id: 'q:unc', name: 'Uncertain', type: 'bar', stack: 'q', xAxisIndex: gi, yAxisIndex: gi, data: qb.unc, color: t.warn, barMaxWidth: 8 });
    }

    const all = xAxes.map((_, i) => i);
    return {
      ...baseOption(t),
      grid: grids, xAxis: xAxes, yAxis: yAxes, series: out,
      legend: { ...baseOption(t).legend, data: ['Min–max', 'Bad', 'Uncertain'].filter(n => out.some(o => o.name === n)) },
      axisPointer: { link: [{ xAxisIndex: 'all' }], lineStyle: { color: t.text3 } },
      tooltip: {
        ...baseOption(t).tooltip,
        formatter: ps => {
          const arr = Array.isArray(ps) ? ps : [ps];
          const tAt = arr[0]?.axisValue ?? arr[0]?.value?.[0];
          const list = arr.filter(p => !String(p.seriesName).startsWith('_') && p.seriesType === 'line' && p.seriesName !== 'Min–max' && p.value && p.value[1] !== null && p.value[1] !== undefined);
          const flags = arr.filter(p => p.seriesType === 'scatter' && (p.seriesName === 'Bad' || p.seriesName === 'Uncertain'));
          const st = states && tAt !== undefined ? states.find(s => tAt >= s.from && tAt < s.to) : null;
          if (!list.length && !st && !flags.length) { return ''; }
          return '<div style="font-weight:500;margin-bottom:4px">' + new Date(tAt).toLocaleString() + ' <span style="opacity:.6">sim</span></div>'
            + (st ? '<div style="margin-bottom:4px">State <b>' + stateLabel(st.state) + '</b>' + (st.reason ? ' · ' + st.reason : '') + '</div>' : '')
            + list.map(p => p.marker + p.seriesName + ': <b>' + fmtNum(p.value[1]) + '</b>').join('<br/>')
            + flags.map(p => '<br/>' + p.marker + '<b>' + p.seriesName + '</b> sample' + (p.data?.nBad ? 's: ' + p.data.nBad : p.data?.nUnc ? 's: ' + p.data.nUnc : '')).join('');
        }
      },
      dataZoom: [
        { type: 'inside', xAxisIndex: all, filterMode: 'none' },
        { type: 'slider', xAxisIndex: all, height: 18, bottom: 8, filterMode: 'none', borderColor: t.border, fillerColor: 'rgba(128,128,128,0.15)',
          textStyle: { color: t.text3, fontSize: 10 }, handleStyle: { color: t.surface, borderColor: t.text3 }, showDataShadow: false }
      ]
    };
  };
  return (
    <>
      <EChart option={option} height={height} label={label} deps={[series, from, to, states]} replace={['series', 'grid', 'xAxis', 'yAxis']} />
      {bins && !bins.any ? <div className="faint" style={{ fontSize: 12, padding: '0 16px 8px' }}>Every sample in this range is Good quality.</div> : null}
    </>
  );
}
