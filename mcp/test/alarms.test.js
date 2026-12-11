import test from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { registerAlarmTools, alarmCommandResult } from '../alarms.js';

test('selected alarm references, nonduplicate deletion, preview, authorization and read-only receipts', async () => {
  const registered = new Map(), commands = [];
  let status = 'completed', detail = { ok: true, snapshot_id: 'snapshot-A', alarms: [] };
  registerAlarmTools({ registerTool: (name, config, run) => registered.set(name, { config, run }) }, {
    defaultDevice: 'phone',
    postCommand: async command => { commands.push(command); return { command: { id: 'command-A' } }; },
    waitCommand: async id => ({ command: { id, status, result: JSON.stringify({ steps: [{ detail }] }) } }),
    commandStatus: async id => ({ command: { id, status, action: 'run_sequence', payload: { steps: [{ action: 'alarm_delete' }] }, result: JSON.stringify({ steps: [{ detail }] }) } }),
  });
  const call = async (name, args) => { const t=registered.get(name);return t.run(z.object(t.config.inputSchema).parse(args)); };
  const rejected=await call('manage_system_alarms', {operation:'deduplicate'});
  assert.equal(rejected.structuredContent.error,'user_authorization_required');
  assert.equal(commands.length,0);
  const missing=await call('manage_system_alarms', {operation:'delete_selected',confirmed:true});
  assert.equal(missing.structuredContent.error,'snapshot_and_refs_required');
  assert.equal(commands.length,0);
  await call('manage_system_alarms', {operation:'scan'});
  assert.deepEqual(commands.at(-1).steps,[{action:'alarm_batch',operation:'scan',confirmed:false}]);
  await call('manage_system_alarms', {operation:'deduplicate',confirmed:true});
  assert.deepEqual(commands.at(-1).steps,[{action:'alarm_batch',operation:'deduplicate',confirmed:true}]);
  await call('manage_system_alarms', {operation:'delete_selected',confirmed:true,snapshot_id:'s',alarm_refs:['s:30']});
  assert.equal(commands.at(-1).steps[0].alarm_refs[0],'s:30');
  await call('read_system_alarms', {});
  assert.equal(commands.at(-1).steps[0].action, 'alarm_list');
  await call('read_system_alarms', { operation: 'inspect', alarm_ref: 'snapshot-A:2' });
  assert.deepEqual(commands.at(-1).steps, [{ action: 'alarm_inspect', alarm_ref: 'snapshot-A:2' }]);
  await call('prepare_alarm_deletion', { snapshot_id: 'snapshot-A', alarm_refs: ['snapshot-A:2'], reason: '删除不重复的指定闹钟' });
  assert.equal(commands.at(-1).steps[0].action, 'alarm_prepare_delete');
  assert.deepEqual(commands.at(-1).payload.steps[0].alarm_refs, ['snapshot-A:2']);
  assert.equal(commands.some(c=>c.steps[0].action==='alarm_delete'), false);
  await assert.rejects(call('delete_system_alarms', { plan_id: 'plan-A', confirmed: false }));
  status='dispatched';detail={};
  const pending=await call('delete_system_alarms', { plan_id: 'plan-A', confirmed: true });
  assert.equal(pending.structuredContent.pending, true);
  assert.equal(pending.structuredContent.command_id, 'command-A');
  assert.match(pending.content[0].text, /不要重发删除/);
  const count=commands.length;
  status='completed';detail={ok:true,verified:true,deleted_count:1};
  const receipt=await call('get_alarm_operation',{command_id:'command-A'});
  assert.equal(commands.length,count);
  assert.equal(receipt.structuredContent.deleted_count,1);
  assert.equal(registered.get('get_alarm_operation').config.annotations.readOnlyHint,true);
  assert.equal(registered.get('delete_system_alarms').config.annotations.destructiveHint,true);
});

test('old client or uncertain deletion never becomes a reported success',()=>{
  assert.equal(alarmCommandResult({id:'x',status:'completed',result:'{}'}).ok,false);
  assert.match(alarmCommandResult({id:'x',status:'failed',result:'{}'}).error,/unavailable/);
  const r=alarmCommandResult({id:'x',status:'completed',result:JSON.stringify({steps:[{detail:{ok:false,verified:false,delete_submitted:true}}]})});
  assert.equal(r.ok,false);assert.equal(r.verified,false);
  assert.equal(alarmCommandResult({id:'p',status:'dispatched',result:JSON.stringify({steps:[{detail:{ok:true}}]})}).ok,false);
});
