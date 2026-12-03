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
  let i = start;
  while (i < lines.length) {
    const m = LIST.exec(lines[i]);
    if (m && m[1].length === indent && /\d/.test(m[2]) === ordered) { items.push({ text: [m[3]], children: [] }); i++; continue; }
    if (m && m[1].length > indent && items.length) {
      const sub = renderList(lines, i);
      items[items.length - 1].children.push(sub.html);
      i = sub.end; continue;
    }
    if (!m && lines[i].trim() !== '' && /^\s{3,}/.test(lines[i]) && items.length) { items[items.length - 1].text.push(lines[i].trim()); i++; continue; }
    break;
  }
  const tag = ordered ? 'ol' : 'ul';
  return { end: i, html: `<${tag}>${items.map(it => `<li>${inline(it.text.join(' '))}${it.children.join('')}</li>`).join('')}</${tag}>` };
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
