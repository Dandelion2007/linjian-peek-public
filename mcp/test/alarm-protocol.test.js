import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
async function port(){const s=net.createServer();await new Promise(r=>s.listen(0,'127.0.0.1',r));const p=s.address().port;await new Promise(r=>s.close(r));return p;}
async function healthy(url){for(let i=0;i<100;i++){try{if((await fetch(url)).ok)return;}catch{}await new Promise(r=>setTimeout(r,50));}throw new Error('startup');}
test('real MCP and Python queue preserve alarm preview/deletion payloads and report exact receipts',async()=>{
 const dir=await mkdtemp(path.join(tmpdir(),'alarm-protocol-')),bp=await port(),mp=await port();
 const env={...process.env,LINJIAN_TOKEN:'local-test-only',LINJIAN_DATA_DIR:dir,LINJIAN_DEFAULT_DEVICE:'phone',LINJIAN_URL:`http://127.0.0.1:${bp}`};
 const py=spawn('python3',['linjian_server.py'],{cwd:path.resolve('../server'),env:{...env,PORT:String(bp)},stdio:'ignore'});
 const node=spawn(process.execPath,['server.js'],{env:{...env,PORT:String(mp)},stdio:'ignore'});
 const client=new Client({name:'alarm-test',version:'1'});
 async function request(route,body){const r=await fetch(env.LINJIAN_URL+route,{method:body?'POST':'GET',headers:{'X-Auth-Token':env.LINJIAN_TOKEN},body:body&&JSON.stringify(body)});assert.equal(r.ok,true);return r.json();}
 async function roundTrip(name,args,expected,detail){
  const promise=client.callTool({name,arguments:args});let command;
  for(let i=0;i<100;i++){command=(await request('/api/poll?device_id=phone')).command;if(command)break;await new Promise(r=>setTimeout(r,30));}
  assert.ok(command);assert.deepEqual(command.payload.steps,[expected]);
  await request('/api/device/report',{device_id:'phone',command_id:command.id,ok:detail.ok,result:JSON.stringify({ok:detail.ok,steps:[{action:expected.action,detail}]})});
  const result=await promise;assert.deepEqual(result.structuredContent.command_id,command.id);return {result,id:command.id};
 }
 try{
  await Promise.all([healthy(env.LINJIAN_URL+'/health'),healthy(`http://127.0.0.1:${mp}/health`)]);
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${mp}/mcp`)));
  const names=(await client.listTools()).tools.map(t=>t.name);for(const n of ['manage_system_alarms','read_system_alarms','prepare_alarm_deletion','delete_system_alarms','get_alarm_operation'])assert.ok(names.includes(n));
  const batch=await roundTrip('manage_system_alarms',{operation:'deduplicate',confirmed:true},{action:'alarm_batch',operation:'deduplicate',confirmed:true},{ok:true,verified:true,deleted_count:2,skipped:[]});
  const batchReceipt=await client.callTool({name:'get_alarm_operation',arguments:{command_id:batch.id}});assert.equal(batchReceipt.structuredContent.deleted_count,2);
  assert.equal((await request('/api/poll?device_id=phone')).command,null);
  await roundTrip('read_system_alarms',{}, {action:'alarm_list'}, {ok:true,snapshot_id:'s',complete:false,alarms:[]});
  const prepared=await roundTrip('prepare_alarm_deletion',{snapshot_id:'s',alarm_refs:['s:2'],reason:'ordinary alarm'},{action:'alarm_prepare_delete',snapshot_id:'s',alarm_refs:['s:2'],reason:'ordinary alarm'},{ok:true,plan_id:'p',changed:false});
  assert.equal(prepared.result.structuredContent.changed,false);
  const removed=await roundTrip('delete_system_alarms',{plan_id:'p',confirmed:true},{action:'alarm_delete',plan_id:'p',confirmed:true},{ok:true,verified:true,deleted_count:1});
  const receipt=await client.callTool({name:'get_alarm_operation',arguments:{command_id:removed.id}});assert.equal(receipt.structuredContent.deleted_count,1);
  assert.equal((await request('/api/poll?device_id=phone')).command,null);
 }finally{await client.close().catch(()=>{});py.kill();node.kill();await Promise.all([new Promise(r=>py.once('exit',r)),new Promise(r=>node.once('exit',r))]);await rm(dir,{recursive:true,force:true});}
});
