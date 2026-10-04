import React, { useEffect, useRef } from 'react';

/* Small, MUI-shaped building blocks. Plain CSS (theme.css), no component library. */

const PATHS = {
  search: 'M15.5 14h-.79l-.28-.27A6.47 6.47 0 0 0 16 9.5 6.5 6.5 0 1 0 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z',
  chevronRight: 'M10 6 8.59 7.41 13.17 12l-4.58 4.59L10 18l6-6z',
  chevronDown: 'M16.59 8.59 12 13.17 7.41 8.59 6 10l6 6 6-6z',
  sun: 'M12 7a5 5 0 1 0 0 10 5 5 0 0 0 0-10zM2 13h2a1 1 0 0 0 0-2H2a1 1 0 0 0 0 2zm18 0h2a1 1 0 0 0 0-2h-2a1 1 0 0 0 0 2zM11 2v2a1 1 0 0 0 2 0V2a1 1 0 0 0-2 0zm0 18v2a1 1 0 0 0 2 0v-2a1 1 0 0 0-2 0zM5.99 4.58a1 1 0 0 0-1.41 1.41l1.06 1.06a1 1 0 0 0 1.41-1.41L5.99 4.58zm12.37 12.37a1 1 0 0 0-1.41 1.41l1.06 1.06a1 1 0 0 0 1.41-1.41l-1.06-1.06zm1.06-10.96a1 1 0 0 0-1.41-1.41l-1.06 1.06a1 1 0 0 0 1.41 1.41l1.06-1.06zM7.05 18.36a1 1 0 0 0-1.41-1.41l-1.06 1.06a1 1 0 0 0 1.41 1.41l1.06-1.06z',
  moon: 'M12 3a9 9 0 1 0 9 9c0-.46-.04-.92-.1-1.36a5.39 5.39 0 0 1-4.4 2.26 5.4 5.4 0 0 1-3.14-9.8c-.44-.06-.9-.1-1.36-.1z',
  download: 'M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z',
  warning: 'M1 21h22L12 2 1 21zm12-3h-2v-2h2v2zm0-4h-2v-4h2v4z',
  check: 'M9 16.17 4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z',
  back: 'M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2z'
};
export function Icon({ name, size = 18, title }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden={title ? undefined : true} role={title ? 'img' : undefined}>
      {title ? <title>{title}</title> : null}
      <path d={PATHS[name]} />
    </svg>
  );
}

export const Badge = ({ kind = 'neutral', children, title }) => <span className={'badge ' + kind} title={title}>{children}</span>;

export function StatusBadge({ status }) {
  if (status === 'existing') { return <Badge kind="existing" title="Already in mesIsa95">Existing</Badge>; }
  if (status === 'proposed') { return <Badge kind="proposed" title="Would be created in the MES in Phase F, only with approval">Proposed</Badge>; }
  return <Badge kind="unbound" title="No binding: the code is the profile key">Unbound</Badge>;
}

export const ModeBadge = ({ mode }) => (mode === 'mesDriven'
  ? <Badge kind="mes" title="Waits for LoadJob / LoadCutLine from the MES">MES-driven</Badge>
  : <Badge kind="auto" title="Schedules its own work">Autonomous</Badge>);

export function Banner({ kind = 'info', children }) {
  return <div className={'banner ' + kind} role={kind === 'error' ? 'alert' : 'status'}>{children}</div>;
}

export function Progress({ value, kind, label }) {
  const v = Math.max(0, Math.min(100, Number(value) || 0));
  return (
    <div className={'progress ' + (kind || '')} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(v)} aria-label={label}>
      <span style={{ width: v + '%' }} />
    </div>
  );
}

export function Segmented({ value, options, onChange, label }) {
  return (
    <div className="segmented" role="group" aria-label={label}>
      {options.map(o => (
        <button key={o.value} type="button" aria-pressed={o.value === value} onClick={() => onChange(o.value)} title={o.title}>{o.label}</button>
      ))}
    </div>
  );
}

export function Kpi({ k, v, unit, sub, alert }) {
  return (
    <div className={'card kpi' + (alert ? ' alert' : '')}>
      <div className="k">{k}</div>
      <div className="v">{v}{unit ? <small>{unit}</small> : null}</div>
      {sub ? <div className="sub">{sub}</div> : null}
    </div>
  );
}

export function Search({ value, onChange, placeholder, label }) {
  return (
    <div className="search">
      <Icon name="search" />
      <input className="input" type="search" value={value} placeholder={placeholder} aria-label={label || placeholder} onChange={e => onChange(e.target.value)} />
    </div>
  );
}

/* Modal dialog with one footer. Escape and the scrim cancel; focus starts on the safe action. */
export function Dialog({ title, children, onCancel, footer }) {
  const ref = useRef(null);
  useEffect(() => {
    const onKey = e => { if (e.key === 'Escape') { onCancel(); } };
    addEventListener('keydown', onKey);
    ref.current?.querySelector('[data-autofocus]')?.focus();
    return () => removeEventListener('keydown', onKey);
  }, [onCancel]);
  return (
    <div className="scrim" onMouseDown={e => { if (e.target === e.currentTarget) { onCancel(); } }}>
      <div className="dialog" role="dialog" aria-modal="true" aria-label={title} ref={ref}>
        <h2>{title}</h2>
        <div className="body">{children}</div>
        <div className="foot">{footer}</div>
      </div>
    </div>
  );
}
