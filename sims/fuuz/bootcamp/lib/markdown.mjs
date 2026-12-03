/*
 * markdown.mjs: the small Markdown subset the course steps use, rendered to HTML at build time so the screen needs no
 * Markdown library (and no CDN). Deterministic; everything not listed is escaped text.
 *
 *   # .. ####          headings (h1 becomes h2: the step title is the page's h1)
 *   paragraphs         blank-line separated
 *   1. / - / *         ordered and unordered lists; a line indented 3+ spaces under an item continues it or, when it is
 *                      itself a list item, starts a nested list
 *   ``` lang           fenced code blocks
 *   > text             blockquote; "> **Note**", "> **Warning**", "> **Tip**" set a class
 *   | a | b |          tables (the second line is the |---| separator)
 *   `code` **bold** *italic* [text](url)   inline; external links open in a new tab
 */
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function inline(text) {
  const codes = [];
  let s = String(text).replace(/`([^`]+)`/g, (_, c) => { codes.push(c); return `\u0000${codes.length - 1}\u0000`; });
  s = esc(s);
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, t, u) => {
    const ext = /^https?:\/\//.test(u);
    return `<a href="${u}"${ext ? ' target="_blank" rel="noopener noreferrer"' : ''}>${t}</a>`;
  });
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>').replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>');
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${esc(codes[+i])}</code>`);
}

const LIST = /^(\s*)(\d+\.|[-*])\s+(.*)$/;

function renderList(lines, start) {
  const first = LIST.exec(lines[start]);
  const indent = first[1].length, ordered = /\d/.test(first[2]);
  const items = [];
  const deeper = l => l.trim() !== '' && /^\s*/.exec(l)[0].length > indent;
  let i = start;
  while (i < lines.length) {
    const m = LIST.exec(lines[i]);
    if (m && m[1].length === indent && /\d/.test(m[2]) === ordered) { items.push({ text: [m[3]], children: [] }); i++; continue; }
    if (!items.length) { break; }
    const it = items[items.length - 1];
    /* a blank line inside the list: the list goes on when the next line is indented under the item or is the next item */
    if (lines[i].trim() === '') {
      let j = i; while (j < lines.length && lines[j].trim() === '') { j++; }
      const n = j < lines.length ? LIST.exec(lines[j]) : null;
      if (j < lines.length && (deeper(lines[j]) || (n && n[1].length === indent && /\d/.test(n[2]) === ordered))) { i = j; continue; }
      break;
    }
    if (m && m[1].length > indent) { const sub = renderList(lines, i); it.children.push(sub.html); i = sub.end; continue; }
    /* a fenced code block indented under the item */
    const fence = /^(\s+)```\s*([\w-]*)\s*$/.exec(lines[i]);
    if (fence && fence[1].length > indent) {
      const pad = fence[1].length, body = [];
      i++;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) { body.push(lines[i].slice(Math.min(pad, /^\s*/.exec(lines[i])[0].length))); i++; }
      i++;
      it.children.push(`<pre${fence[2] ? ` data-lang="${fence[2]}"` : ''}><code>${esc(body.join('\n'))}</code></pre>`);
      continue;
    }
    if (!m && deeper(lines[i])) {
      /* text after a code block or nested list is a new paragraph in the item; otherwise it continues the item's text */
      if (it.children.length) { it.children.push(`<p>${inline(lines[i].trim())}</p>`); } else { it.text.push(lines[i].trim()); }
      i++; continue;
    }
    break;
  }
  const tag = ordered ? 'ol' : 'ul', n0 = ordered ? parseInt(first[2], 10) : 1;
  return { end: i, html: `<${tag}${ordered && n0 !== 1 ? ` start="${n0}"` : ''}>${items.map(it => `<li>${inline(it.text.join(' '))}${it.children.join('')}</li>`).join('')}</${tag}>` };
}

const cells = line => line.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map(c => c.trim().replace(/\\\|/g, '|'));

export function markdownToHtml(md) {
  const lines = String(md).replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === '') { i++; continue; }
    const fence = /^```\s*([\w-]*)\s*$/.exec(line);
    if (fence) {
      const body = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) { body.push(lines[i]); i++; }
      i++;
      out.push(`<pre${fence[1] ? ` data-lang="${fence[1]}"` : ''}><code>${esc(body.join('\n'))}</code></pre>`);
      continue;
    }
    const h = /^(#{1,4})\s+(.*)$/.exec(line);
    if (h) { const n = Math.max(2, h[1].length); out.push(`<h${n}>${inline(h[2])}</h${n}>`); i++; continue; }
    if (/^\s*\|/.test(line) && i + 1 < lines.length && /^\s*\|?\s*:?-{3,}/.test(lines[i + 1])) {
      const head = cells(line);
      i += 2;
      const rows = [];
      while (i < lines.length && /^\s*\|/.test(lines[i])) { rows.push(cells(lines[i])); i++; }
      out.push(`<table><thead><tr>${head.map(c => `<th>${inline(c)}</th>`).join('')}</tr></thead><tbody>${rows.map(r => `<tr>${r.map(c => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>`);
      continue;
    }
    if (/^>\s?/.test(line)) {
      const body = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) { body.push(lines[i].replace(/^>\s?/, '')); i++; }
      const kind = /^\*\*(Note|Warning|Tip)\*\*/.exec(body[0] || '');
      out.push(`<blockquote${kind ? ` class="${kind[1].toLowerCase()}"` : ''}>${markdownToHtml(body.join('\n'))}</blockquote>`);
      continue;
    }
    if (LIST.test(line)) { const l = renderList(lines, i); out.push(l.html); i = l.end; continue; }
    const para = [line.trim()];
    i++;
    while (i < lines.length && lines[i].trim() !== '' && !LIST.test(lines[i]) && !/^(#{1,4}\s|```|>|\s*\|)/.test(lines[i])) { para.push(lines[i].trim()); i++; }
    out.push(`<p>${inline(para.join(' '))}</p>`);
  }
  return out.join('\n');
}
