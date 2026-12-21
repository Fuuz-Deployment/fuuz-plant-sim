/*
 * The Kōjō style for every simulator UI, matching the Kōjō hub (binary/src/hub.html), which is the Fuuz platform
 * shell: variant P "amber + charcoal" from the shared kit, Roboto, and the Fuuz violet top bar.
 *
 * The vendored kit (./kit) is a byte copy of the shared-ui kit and must not be edited, so this file registers one
 * more token variant, 'F', next to the kit's 'P' and the app mounts <KitTheme variant="F">. 'F' is the kit's P
 * with the hub's density (14px body) and the hub's light-theme surfaces, so everything the kit draws (MUI parts,
 * --mes-* CSS variables, charts, pills, tables, the side nav) matches the Kōjō hub the simulators are shown in.
 *
 * The device drawings in ./views keep their own realistic hardware colors on purpose: they are illustrations
 * of the equipment, not chrome.
 */
import { MES_TOKENS } from '../kit/theme/DenseTheme';

export const VARIANT = 'F';

/* the hub's tokens for chrome outside the kit: the top bar is Fuuz violet with white ink and the amber accent in both
   themes, as in the hub; its controls are translucent white (hub .chip / .iconbtn) */
export const BRAND = {
  bar: '#4E25E2', barInk: '#FFFFFF', barAccent: '#FF9804',
  barMuted: 'rgba(255,255,255,.78)', barLine: 'rgba(255,255,255,.3)',
  barFill: 'rgba(255,255,255,.14)', barFillHover: 'rgba(255,255,255,.24)', barBorder: 'rgba(255,255,255,.6)',
  barFocus: '#FFFFFF',
  /* status dots on the violet bar (hub .chip .dot) */
  dotOn: '#4BF486', dotBad: '#FF7A82', dotMid: '#F9BF33', dotOff: '#9E9AB8', dotInfo: '#8CC8FF',
  primary: '#FF9804', primaryHover: '#FFAB33', onPrimary: '#1A1A1A'
};

/* the hub's navigation drawer (hub.html --nav*): dark charcoal in both themes, as in the platform */
export const NAV = {
  bg: '#1A1A1A', text: '#D2D2D2', muted: '#8C8C8C', hover: '#2B2B2B', active: '#3D3426', line: '#333333',
  ink: '#FFFFFF', head: '#232323', indicator: '#FF9804', focus: '#8CC8FF'
};

/* The kit's SideNav draws with --mes-* variables and the MUI text palette, so a wrapper re-points them at the drawer
   tokens (the vendored kit stays untouched): navVars on the wrapper element, navTheme on a nested ThemeProvider. */
export const navVars = {
  '--mes-bg-card': NAV.bg, '--mes-divider': NAV.line, '--mes-bg-hover': NAV.hover, '--mes-bg-selected': NAV.active,
  '--mes-indicator': NAV.indicator, '--mes-focus': NAV.focus, color: NAV.text,
  '& .MuiTypography-overline': { color: NAV.muted, fontWeight: 600, letterSpacing: '.08em' }
};
export const navTheme = outer => ({ ...outer, palette: { ...outer.palette, mode: 'dark', text: { ...outer.palette.text, primary: NAV.ink, secondary: NAV.text, disabled: NAV.muted } } });

export const FONTS = {
  body: "Roboto, 'Helvetica Neue', Helvetica, Arial, -apple-system, 'Segoe UI', system-ui, sans-serif",
  display: "Roboto, 'Helvetica Neue', Helvetica, Arial, -apple-system, 'Segoe UI', system-ui, sans-serif",
  mono: "'Roboto Mono', ui-monospace, Menlo, Consolas, monospace"
};

const clone = o => JSON.parse(JSON.stringify(o));

/* the hub's light surfaces (hub.html @media (prefers-color-scheme: light)), where they differ from the kit's P */
const LIGHT = {
  background: { tableHeader: '#EDEDED', rowAlt: '#F5F5F5', selected: '#FFE0A3' },
  divider: '#D0D0D0'
};

function registerKojoVariant() {
  if (MES_TOKENS.variants[VARIANT]) { return; }
  const V = clone(MES_TOKENS.variants.P);
  V.name = 'Kōjō (platform amber + charcoal, hub density)';
  V.source = 'binary/src/hub.html :root tokens: the kit variant P "amber + charcoal", Roboto, Fuuz violet top bar';
  const T = V.typography;
  T.fontFamily = FONTS.body;
  T.displayFamily = FONTS.display;
  T.monoFamily = FONTS.mono;
  /* the hub's density: 14px/20px body, 13px tables and supporting text */
  Object.assign(T.scale.body, { size: 14, lineHeight: 20 });
  Object.assign(T.scale.supporting, { size: 13, lineHeight: 19 });
  Object.assign(T.scale.table, { size: 13, lineHeight: 19 });
  Object.assign(T.scale.pageTitle, { size: 22, weight: 400, lineHeight: 28 });
  Object.assign(T.scale.sectionTitle, { size: 15, weight: 500, lineHeight: 22 });
  /* 4-6px corners, as the hub */
  V.shape.radius = { control: 4, chip: 4, card: 6, dialog: 8, pill: 999 };

  const light = V.themes.light;
  light.palette = { ...light.palette, divider: LIGHT.divider, background: { ...light.palette.background, ...LIGHT.background } };
  light.elevation[1].border = `1px solid ${LIGHT.divider}`;
  MES_TOKENS.variants[VARIANT] = V;
}

registerKojoVariant();
