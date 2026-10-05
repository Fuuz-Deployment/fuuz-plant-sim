import React from 'react';
import {MachineTile} from '../tabs/Floor.jsx';
import {STATES} from '../lib/states.js';
import '../theme.css';
import '@fontsource/roboto/400.css';
import '@fontsource/roboto/500.css';
import '@fontsource/roboto-mono/400.css';
const now=Date.parse('2026-10-05T12:00:00Z');
function States({theme}) {
 document.documentElement.dataset.theme=theme;
 return <main style={{padding:24}}><h1>Machine state and severity fixtures</h1><div className="tiles" style={{gridTemplateColumns:'repeat(3,minmax(0,1fr))'}}>{STATES.map((state,i)=><MachineTile key={state} now={now} exception m={{code:`SIM-${i+1}`,name:'Demonstration machine',state,stateSince:'2026-10-05T11:58:00Z',reason:'DEMO_REASON',speed:12,speedUnit:'m/min',mode:'mesDriven',goodCount:124,scrapCount:2,alarms:[1,2,3,4,5].map(severity=>({code:`DEMO_${severity}`,severity,since:'2026-10-05T11:59:00Z'}))}}/>)}</div></main>;
}
export const Light=()=> <States theme="light"/>;
export const Dark=()=> <States theme="dark"/>;
