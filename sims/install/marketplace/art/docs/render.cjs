const { chromium } = require('playwright');
(async () => {
  const b = await chromium.launch(); const p = await b.newPage();
  for (const n of ['how-it-works','fuuz-packages']) {
    await p.goto('file://' + __dirname + '/out/' + n + '.html'); await p.evaluate(() => document.fonts.ready);
    await p.pdf({ path: __dirname + '/out/' + n + '.pdf', format: 'Letter', printBackground: true, preferCSSPageSize: true });
    // check overflow per page
    const of = await p.evaluate(() => [...document.querySelectorAll('.page')].map(pg => { const b = pg.querySelector('.body'); return [b.scrollHeight, b.clientHeight]; }));
    console.log(n, JSON.stringify(of));
  }
  const s = await b.newPage({ viewport: { width: 1600, height: 900 } });
  await s.goto('file://' + __dirname + '/out/shot-how-it-works.html'); await s.evaluate(() => document.fonts.ready);
  await s.screenshot({ path: __dirname + '/out/screenshot-4.png' });
  await b.close();
})();
