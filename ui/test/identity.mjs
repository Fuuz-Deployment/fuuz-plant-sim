import assert from 'node:assert/strict';
import {createMock} from '../mock/server.mjs';
import {launch} from './browser.mjs';
import {fileURLToPath} from 'node:url';
const browser=await launch();
if(!browser){if(process.env.REQUIRE_BROWSER==='1')throw Error('Chromium required');console.log('identity: SKIPPED, browser unavailable');process.exit(0);}
const mock=createMock({staticDir:fileURLToPath(new URL('../dist',import.meta.url))});const base=await mock.listen(0);
/* the label the mock's /host reports (MOCK_HOST_LABEL or its default), so the test and the mock never disagree */
const hostLabel=(await (await fetch(base+'/api/sim/host')).json()).hostLabel;assert.ok(hostLabel,'mock reports a host label');
try {
 for(const theme of ['light','dark']) {
  const page=await browser.newPage({viewport:{width:1366,height:768}});
  await page.goto(base+'/?theme='+theme+'#floor');await page.locator('.area .tile').first().waitFor();
  assert.match(await page.title(),/Plant Simulator/);
  const banner=page.getByRole('complementary',{name:'Simulator identity and local hardware'});
  assert.match(await banner.innerText(),/LIVE PRODUCTION SIMULATOR/);assert.ok((await banner.innerText()).includes(hostLabel),'banner names the host: '+hostLabel);
  await page.evaluate(()=>window.scrollTo(0,document.body.scrollHeight));assert.equal(Math.round((await banner.boundingBox()).y),0);
  await page.evaluate(()=>window.scrollTo(0,0));await page.selectOption('#refresh','0');assert.equal(await page.locator('.sim-state').innerText(),'View frozen');
  await page.selectOption('#refresh','live');await page.waitForFunction(()=>document.querySelector('.sim-state')?.textContent==='Running');
  await page.getByRole('tab',{name:'Floor',exact:true}).focus();await page.keyboard.press('ArrowRight');await page.waitForFunction(()=>document.getElementById('tab-workunit')?.getAttribute('aria-selected')==='true');assert.equal(await page.getByRole('tab',{name:'WorkUnit',exact:true}).getAttribute('aria-selected'),'true');
  await page.goto(base+'/?theme='+theme+'#plant/steel-processing?size=M');await page.getByRole('button',{name:/^Apply Steel processing/}).click();
  const dialog=page.getByRole('dialog');await dialog.waitFor();const b=await banner.boundingBox(),d=await dialog.boundingBox();assert.ok(d.y>=b.y+b.height,'dialog must not cover banner');
  assert.ok(await banner.evaluate(el=>{const r=el.getBoundingClientRect();return el.contains(document.elementFromPoint(r.x+20,r.y+20));}),'banner unobscured');await page.getByRole('button',{name:'Cancel',exact:true}).click();
  await page.close();console.log('PASS '+theme+' identity, sticky scroll, frozen/live, keyboard tabs and dialog separation');
 }
 const page=await browser.newPage({viewport:{width:1024,height:768}});
 await page.route('**/api/sim/host',r=>r.fulfill({status:404,body:'not available'}));await page.goto(base+'/#floor');await page.getByText('Hardware details unavailable',{exact:true}).waitFor();await page.locator('.area .tile').first().waitFor();assert.match(await page.locator('.sim-host').innerText(),/Local simulator host/);console.log('PASS absent /host does not block console');
 await page.unroute('**/api/sim/host');await page.route('**/api/sim/host',r=>r.fulfill({json:{hostLabel:'Engineering laboratory demonstration workstation with an intentionally long hardware label',hostname:'SIM-DEMO',os:'Linux',cpu:'Multi-socket processor with long manufacturer model description',cores:64,memoryBytes:128*1024**3,uptimeSec:90061}}));await page.reload();await page.getByText(/Engineering laboratory demonstration workstation/).waitFor();
 for(const width of [1920,1440,1366,1024,768,390]){await page.setViewportSize({width,height:1080});assert.ok(await page.locator('.sim-banner').evaluate(el=>el.scrollWidth<=el.clientWidth),'banner must fit '+width);assert.ok((await page.locator('.sim-banner').boundingBox()).height<500,'banner leaves content room '+width);}
 console.log('PASS long hardware wraps at HMI, desktop, laptop, tablet and phone');await page.close();
} finally {await browser.close();await mock.close();}
