import React from 'react';
import SimulatorBanner from './SimulatorBanner.jsx';
import '../theme.css';
import '@fontsource/roboto/400.css';
import '@fontsource/roboto/600.css';
const hardware={hostLabel:'Demo workstation · fixture',hostDescription:'Story data, not a connected host',hostname:'SIM-DEMO',os:'Linux',cpu:'Example 16-core processor',cores:16,memoryBytes:32*1024**3,uptimeSec:90061};
const observation={paused:false};
const base={host:{data:hardware,error:null},plantName:'Steel processing',paused:false,tf:10,refresh:'live',observation,mock:true};
const Example=props=><><SimulatorBanner {...base} {...props}/><main style={{padding:24}}><h1>Simulator identity states</h1><p>Fixture for loading, failure, stale, and long hardware metadata. No production connection.</p><div style={{height:1400}}>Scroll to verify the identity remains visible.</div></main></>;
export const Running=()=> <Example/>;
export const Paused=()=> <Example paused/>;
export const Frozen=()=> <Example refresh={0}/>;
export const Disconnected=()=> <Example error="Network unavailable"/>;
export const Loading=()=> <Example host={{data:null,error:null}} observation={null} paused={undefined}/>;
export const MissingHost=()=> <Example host={{data:null,error:'HTTP 404'}}/>;
export const PartialHost=()=> <Example host={{data:{hostname:'Legacy simulator'},error:null}}/>;
export const LastKnownHost=()=> <Example host={{data:hardware,error:'Refresh unavailable'}}/>;
export const Stale=()=> <Example/>; // Static observation becomes stale after 15 seconds.
export const LongHardware=()=> <Example host={{data:{...hardware,hostLabel:'Manufacturing demonstration workstation in the engineering laboratory',hostDescription:'Local hardware running a simulated physical facility for operator training and demonstration',cpu:'Example multi-socket workstation processor with a deliberately long manufacturer model name'},error:null}}/>;
