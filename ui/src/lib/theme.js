import React from 'react';

/* The active theme ('dark' | 'light'). The <html data-theme> attribute is set by the toggle
 * BEFORE this context changes, so a child reading CSS tokens in its effect sees the new values. */
export const ThemeContext = React.createContext('dark');

export function initialTheme() {
  let t = null;
  try { t = new URLSearchParams(location.search).get('theme') || localStorage.getItem('plant-sim.theme'); } catch { /* storage blocked */ }
  t = t === 'light' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', t);
  return t;
}

export function applyTheme(t) {
  document.documentElement.setAttribute('data-theme', t);
  try { localStorage.setItem('plant-sim.theme', t); } catch { /* storage blocked */ }
}
