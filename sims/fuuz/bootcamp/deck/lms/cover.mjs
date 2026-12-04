// node cover.mjs  ->  ../dist/art/lms-<key>.png (1600x900) for every course in courses.yaml and the path:
// the card images on lms.fuuz.com, in the same style as the other LMS course covers (logo, accent eyebrow, bold
// title, cube cluster; no lead line).
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from '../node_modules/yaml/dist/index.js';
import { renderCover } from '../lib/covers.mjs';

const plan = YAML.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'courses.yaml'), 'utf8'));
for (const c of [...plan.courses, { ...plan.path, key: 'path' }]) {
  console.log(renderCover({ eyebrow: c.eyebrow, title: c.artTitle, seed: c.seed, big: true }, c.cover || `lms-${c.key}`));
}
