import React, { useEffect, useRef, useContext } from 'react';
import * as echarts from 'echarts/core';
import { LineChart, BarChart, ScatterChart, CustomChart } from 'echarts/charts';
import { GridComponent, TooltipComponent, LegendComponent, DataZoomComponent, MarkAreaComponent, MarkLineComponent, AriaComponent } from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';
import { ThemeContext } from '../lib/theme.js';

/* Tree-shaken Apache ECharts, bundled from npm (no CDN). Every chart in the console goes through
 * this wrapper so axes, tooltips, legends and zoom look the same and follow the light/dark theme.
 * Never hand-drawn SVG. */
echarts.use([LineChart, BarChart, ScatterChart, CustomChart, GridComponent, TooltipComponent, LegendComponent, DataZoomComponent, MarkAreaComponent, MarkLineComponent, AriaComponent, CanvasRenderer]);

/* Read the live CSS tokens, so charts share the console's palette exactly. */
export function chartTokens() {
  const cs = getComputedStyle(document.documentElement);
  const v = n => cs.getPropertyValue(n).trim();
  return {
    text: v('--text'), text2: v('--text-2'), text3: v('--text-3'), border: v('--border'), surface: v('--surface'),
    accent: v('--accent'), ok: v('--ok'), warn: v('--warn'), bad: v('--bad'), info: v('--info'),
    okSoft: v('--ok-soft'), warnSoft: v('--warn-soft'), badSoft: v('--bad-soft'),
    state: s => v('--st-' + s),
    /* categorical series colours: the shared kit's chart series (variant P), checked on both grounds */
    series: document.documentElement.dataset.theme === 'light'
      ? ['#0072B2', '#CC7824', '#056130', '#B264F7', '#F20D80', '#6F5A06']
      : ['#56B4E9', '#CC7824', '#0CE471', '#A055F6', '#E40C4D', '#E4B90C'],
    font: v('--font') || "Roboto, 'Helvetica Neue', Helvetica, Arial, sans-serif"
  };
}

/* Themed axis styling; spread into every xAxis / yAxis. */
export function axisStyle(t) {
  return {
    axisLine: { lineStyle: { color: t.border } }, axisTick: { lineStyle: { color: t.border } },
    axisLabel: { color: t.text3, fontFamily: t.font, fontSize: 11 }, splitLine: { lineStyle: { color: t.border } },
    nameTextStyle: { color: t.text3, fontFamily: t.font, fontSize: 11 }
  };
}

/* Time-axis labels: dates at day boundaries ("Oct 6", not a bare "6"), clock times otherwise. */
export const TIME_LABELS = { year: '{yyyy}', month: '{MMM} {d}', day: '{MMM} {d}', hour: '{HH}:{mm}', minute: '{HH}:{mm}', second: '{HH}:{mm}:{ss}', millisecond: '{HH}:{mm}:{ss}', none: '{HH}:{mm}' };

/* Base option every chart starts from: MUI-style dark tooltip, legend at the top. */
export function baseOption(t) {
  return {
    animationDuration: 300,
    textStyle: { fontFamily: t.font, color: t.text2 },
    aria: { enabled: true },
    grid: { left: 48, right: 48, top: 40, bottom: 56, containLabel: false },
    legend: { top: 0, left: 0, textStyle: { color: t.text2, fontSize: 12 }, itemWidth: 14, itemHeight: 8, icon: 'roundRect' },
    tooltip: {
      trigger: 'axis', backgroundColor: 'rgba(33,33,33,0.94)', borderWidth: 0, padding: [8, 10],
      textStyle: { color: '#fff', fontSize: 12, fontFamily: t.font }, axisPointer: { type: 'line', lineStyle: { color: t.text3 } }
    }
  };
}

/* `replace`: component types whose count can change between updates (ECharts replaceMerge), so
   a removed series or panel really goes, while dataZoom keeps the user's zoom. */
export default function EChart({ option, height = 260, label, deps = [], replace }) {
  const el = useRef(null);
  const chart = useRef(null);
  const theme = useContext(ThemeContext);

  useEffect(() => {
    chart.current = echarts.init(el.current, null, { renderer: 'canvas' });
    const ro = new ResizeObserver(() => chart.current && chart.current.resize());
    ro.observe(el.current);
    return () => { ro.disconnect(); chart.current.dispose(); chart.current = null; };
  }, []);

  /* theme change → rebuild the option from fresh tokens (notMerge); data change → merge */
  const lastTheme = useRef(theme);
  useEffect(() => {
    if (!chart.current) { return; }
    const t = chartTokens();
    const opt = typeof option === 'function' ? option(t) : option;
    const themeChanged = lastTheme.current !== theme;
    lastTheme.current = theme;
    chart.current.setOption(opt, themeChanged ? { notMerge: true } : { lazyUpdate: true, ...(replace ? { replaceMerge: replace } : {}) });
  }, [theme, ...deps]);       // eslint-disable-line react-hooks/exhaustive-deps

  return <div ref={el} style={{ height, width: '100%' }} role="img" aria-label={label} />;
}
