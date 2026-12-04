// node cover.mjs  ->  ../dist/art/lms-cover.png (1600x900), the course card image on lms.fuuz.com.
// Same style as the other LMS course covers: logo, accent eyebrow, bold title, cube cluster; no lead line.
import { renderCover } from '../lib/covers.mjs';

console.log(renderCover({ eyebrow: 'Bootcamp 301', title: 'Bridging OT and IT|with Fuuz', seed: 37, big: true }, 'lms-cover'));
