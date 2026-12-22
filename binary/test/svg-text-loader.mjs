/* lets `node --test` import .svg files as text, the way build.mjs bundles them (esbuild loader 'text') */
import { register } from 'node:module';
register('data:text/javascript,' + encodeURIComponent(`
export async function load(url, context, next) {
  if (url.endsWith('.svg')) {
    const fs = await import('node:fs');
    return { format: 'module', shortCircuit: true, source: 'export default ' + JSON.stringify(fs.readFileSync(new URL(url), 'utf8')) + ';' };
  }
  return next(url, context);
}`));
