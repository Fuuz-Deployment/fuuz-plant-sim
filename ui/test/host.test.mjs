import assert from 'node:assert/strict';
import { hostDetails, memoryLabel, uptimeLabel, simulatorStatus } from '../src/lib/host.js';

const host = hostDetails({hostLabel:'Demo workstation',hostDescription:'Local hardware',hostname:'SIM-PC',os:'Windows 11',cpu:'Example CPU',cores:16,memory:{totalBytes:32*1024**3},uptimeSec:90061,dockerVersion:'27.0'});
assert.equal(host.label,'Demo workstation');assert.equal(host.hostname,'SIM-PC');assert.equal(memoryLabel(host.memoryBytes),'32 GiB RAM');assert.equal(uptimeLabel(host.uptime),'1d 1h');assert.equal(host.docker,'27.0');
assert.equal(hostDetails({hostname:'fallback-host'}).label,'fallback-host');
assert.equal(hostDetails(null).label,null);assert.equal(hostDetails({memory:'unknown',cores:'unknown'}).memoryBytes,null);assert.equal(hostDetails({uptimeSec:0}).uptime,0);
assert.equal(hostDetails({os:{type:'Linux',release:'6.8'},cpu:{model:'ARM CPU',logicalCores:8}}).os,'Linux 6.8');
const base={paused:false,timeFactor:10,refresh:'live',error:null,receivedAt:10000,now:12000,hasState:true};
assert.equal(simulatorStatus(base).text,'Running');assert.equal(simulatorStatus({...base,paused:true}).text,'Paused');
assert.equal(simulatorStatus({...base,refresh:0}).text,'View frozen');assert.equal(simulatorStatus({...base,error:'offline'}).text,'Connection lost');
assert.equal(simulatorStatus({...base,now:26000}).text,'State stale');assert.equal(simulatorStatus({...base,refresh:60000,now:60000}).text,'Running');
assert.equal(simulatorStatus({...base,refresh:60000,now:81000}).text,'State stale');assert.equal(simulatorStatus({...base,hasState:false}).text,'Connecting');
assert.equal(simulatorStatus({...base,paused:undefined}).text,'Connecting');
console.log('PASS hardware fields, missing/partial metadata, units, uptime, running/paused/frozen/disconnected/stale state and polling intervals.');
assert.deepEqual((({label,os,cores,docker})=>({label,os,cores,docker}))(hostDetails({hostLabel:'Rig',dockerEngine:'27.1',container:{hostname:'c1',os:{type:'Linux',release:'6.8'},cpu:{model:'X',cores:8},memory:{totalBytes:8*1024**3},uptimeSec:90}})),{label:'Rig',os:'Linux 6.8',cores:8,docker:'27.1'});
