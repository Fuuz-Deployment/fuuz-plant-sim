import React from 'react';

/* The active theme ('dark' | 'light'). The <html data-theme> attribute is set by the toggle
 * BEFORE this context changes, so a child reading CSS tokens in its effect sees the new values. */
export const ThemeContext = React.createContext('dark');

/* The theme the system asks for (prefers-color-scheme), as the Kojo hub follows it; dark when unknown. */
export function systemTheme() {
  try { return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'; } catch { return 'dark'; }
}

/* The user's explicit choice: ?theme=, else the toggle's saved choice; null when there is none. */
export function chosenTheme() {
  let t = null;
  try { t = new URLSearchParams(location.search).get('theme') || localStorage.getItem('plant-sim.theme'); } catch { /* storage blocked */ }
  return t === 'light' || t === 'dark' ? t : null;
}

/* ?theme, then the saved choice, then the system's preference. */
export function initialTheme() {
  const t = chosenTheme() || systemTheme();
  document.documentElement.setAttribute('data-theme', t);
  return t;
}

export function applyTheme(t) {
  document.documentElement.setAttribute('data-theme', t);
  try { localStorage.setItem('plant-sim.theme', t); } catch { /* storage blocked */ }
}
