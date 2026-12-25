/* the headers of a request a proxy passed on (tailscale serve, Tailscale Funnel, others), for the tests that give it a local Host */
const serve = { 'x-forwarded-host': 'localhost', 'x-forwarded-proto': 'https', 'x-forwarded-for': '100.64.0.9' };
export const PROXIED = {
  'tailscale serve': serve,
  'Tailscale Funnel': { ...serve, 'tailscale-funnel-request': '?1' },
  'X-Forwarded-For only': { 'x-forwarded-for': '100.64.0.9' },
  'X-Forwarded-Host only': { 'x-forwarded-host': 'localhost' },
  'X-Forwarded-Proto only': { 'x-forwarded-proto': 'https' },
  'Forwarded': { forwarded: 'for=100.64.0.9' },
  'Tailscale-User-Login only': { 'tailscale-user-login': 'someone@example.com' }
};
