/* fake-qdb.mjs — just enough of QuestDB's HTTP API for the collector: /exec (DDL, the plc_fact
   seed query) and /write (ILP, captured). mode 'down' answers 503 to everything. */
import http from 'node:http';

export async function startFakeQdb() {
  const st = { mode: 'ok', lines: [], execs: [], writes: 0 };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      if (st.mode === 'down') { res.writeHead(503); return res.end('down'); }
      if (url.pathname === '/exec') {
        const q = url.searchParams.get('query');
        st.execs.push(q);
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify(/max\(seq\)/.test(q)
          ? { columns: [{ name: 'workunit' }, { name: 'seq' }], dataset: [] }
          : { ddl: 'OK' }));
      }
      if (url.pathname === '/write') {
        st.writes++;
        st.lines.push(...body.split('\n').filter(Boolean));
        res.writeHead(204); return res.end();
      }
      res.writeHead(404); res.end();
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return {
    st,
    url: 'http://127.0.0.1:' + server.address().port,
    table: name => st.lines.filter(l => l.startsWith(name + ',') || l.startsWith(name + ' ')),
    close: () => new Promise(r => { server.closeAllConnections(); server.close(r); })
  };
}
