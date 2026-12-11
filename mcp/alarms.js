import { z } from 'zod';

export function alarmCommandResult(command) {
  if (!command) return { ok: false, pending: true, message: '尚未取得手机回传；查询原命令结果，不重发删除。' };
  let report;
  try { report = JSON.parse(command.result || '{}'); } catch { report = {}; }
  const detail = report?.steps?.[0]?.detail;
  const terminal = ['completed', 'failed'].includes(command.status);
  return {
    ...(detail || {}),
    ok: terminal && detail?.ok === true,
    command_id: command.id,
    status: command.status,
    pending: !terminal,
    ...(!terminal ? { next_step: '用 get_alarm_operation 查询此 command_id；不要重发删除。' } : {}),
    ...(terminal && !detail ? { error: report.error || 'alarm_feature_unavailable', message: '手机未返回闹钟管理结果，请确认已安装掌心窗 3.9.16 或以上。' } : {}),
  };
}

export function registerAlarmTools(server, { postCommand, waitCommand, commandStatus, defaultDevice }) {
  const reply = obj => ({ isError: !obj.ok && !obj.pending, structuredContent: obj, content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }] });
  async function send(device_id, action, params) {
    // Use the existing queue and the same single-step envelope in both Chat and Work.
    const steps = [{ action, ...params }];
    const queued = await postCommand({ action: 'run_sequence', device_id, steps, payload: { steps, stop_on_error: true }, stop_on_error: true });
    const id = queued?.command?.id;
    if (!id) return reply({ ok: false, error: 'alarm_command_not_queued', queued });
    let observed;
    try { observed = await waitCommand(id, 8); } catch {}
    return reply(alarmCommandResult(observed?.command || { id, status: 'pending' }));
  }
  const device = z.string().default(defaultDevice);
  server.registerTool('manage_system_alarms', {
    title: '整批整理系统闹钟',
    description: '掌心窗3.9.19+：一次任务交给手机本地完成整表读取、详情核对、多选删除和整表回读；Chat与Work共用。无需模型逐条翻屏或点击。手机必须保持解锁、系统时钟闹钟列表在前台，操作期间不要同时编辑；切走会停止。operation=scan仅整表读取，返回snapshot_id和alarm_refs；deduplicate在用户授权后核对时间、重复、标签、开关、铃声显示名、振动、一次性删除设置，每组保留第一条，缺失详情的条目保留并报告；delete_selected按最近scan的snapshot_id及alarm_refs删除指定项，允许不重复项。两种删除必须已有用户授权且confirmed=true，不另行逐条确认。返回pending就用get_alarm_operation查询同一command_id，绝不重新下发任务；只有verified=true才报告已验证删除数。结果依据界面可观察字段，不是系统数据库ID或后台接口。',
    inputSchema: { device_id: device, operation: z.enum(['scan', 'deduplicate', 'delete_selected']).default('scan'), confirmed: z.boolean().default(false), snapshot_id: z.string().optional(), alarm_refs: z.array(z.string()).min(1).max(100).optional() },
    annotations: { readOnlyHint: false, destructiveHint: true },
  }, ({ device_id, ...params }) => {
    if (params.operation !== 'scan' && !params.confirmed) return reply({ ok: false, error: 'user_authorization_required' });
    if (params.operation === 'delete_selected' && (!params.snapshot_id || !params.alarm_refs?.length)) return reply({ ok: false, error: 'snapshot_and_refs_required' });
    return send(device_id, 'alarm_batch', params);
  });
  server.registerTool('read_system_alarms', {
    title: '读取系统闹钟',
    description: '兼容旧版的逐步诊断入口。3.9.19+的整批整理应优先用manage_system_alarms。读取手机系统时钟的闹钟，不是 ChatGPT 定时任务。手机需解锁并打开 HyperOS 系统时钟的闹钟列表，掌心窗需 3.9.16+。operation=list 读已加载条目和开关、时间、重复、标签及引用；scroll_up/scroll_down 翻页再读；inspect 用 alarm_ref 读取详情的铃声、振动和备注，取消退出，不保存修改。返回 complete=false 时不能声称读完全部；重复组只是候选，缺失字段不能按默认值判断。不设置、启用、关闭或删除闹钟。Chat 与 Work 共用此入口。',
    inputSchema: { device_id: device, operation: z.enum(['list', 'scroll_up', 'scroll_down', 'inspect']).default('list'), alarm_ref: z.string().optional() },
    annotations: { readOnlyHint: false, destructiveHint: false },
  }, async ({ device_id, operation, alarm_ref }) => {
    if (operation === 'inspect' && !alarm_ref) return reply({ ok: false, error: 'alarm_ref_required' });
    const action = operation === 'inspect' ? 'alarm_inspect' : operation.startsWith('scroll_') ? 'alarm_scroll' : 'alarm_list';
    return send(device_id, action, operation === 'inspect' ? { alarm_ref } : operation.startsWith('scroll_') ? { direction: operation.slice(7) } : {});
  });
  server.registerTool('prepare_alarm_deletion', {
    title: '预览要删除的闹钟',
    description: '不删除闹钟。使用最近 read_system_alarms 返回的 snapshot_id 和具体 alarm_refs，预览这一批删除项及已加载保留项，返回 plan_id。允许用户指定删除不重复的闹钟，也可整理经核对的重复项；不要擅自扩大范围。先展示具体条目；用户已有明确授权覆盖这一批时，不要求再逐条确认。visible=false 的条目需先翻页重新读取。',
    inputSchema: { device_id: device, snapshot_id: z.string(), alarm_refs: z.array(z.string()).min(1).max(20), reason: z.string().default('用户指定删除') },
    annotations: { readOnlyHint: false, destructiveHint: false },
  }, ({ device_id, ...params }) => send(device_id, 'alarm_prepare_delete', params));
  server.registerTool('delete_system_alarms', {
    title: '删除已授权的系统闹钟',
    description: '执行 prepare_alarm_deletion 生成的具体 plan_id，真正从系统时钟删除条目，不是停用、延后或跳过下一次响铃。仅当用户授权覆盖这批具体条目时 confirmed=true；可以删除不重复的闹钟。执行前重新核对列表，变化则停止。手机保持解锁和时钟前台。超时或结果未知不等于成功，也不得重发或改用坐标补删；用 get_alarm_operation 查询原命令，必要时 read_system_alarms 回读。只在 verified=true 时报告已验证删除数量。',
    inputSchema: { device_id: device, plan_id: z.string(), confirmed: z.literal(true) },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  }, ({ device_id, ...params }) => send(device_id, 'alarm_delete', params));
  server.registerTool('get_alarm_operation', {
    title: '查询闹钟操作结果',
    description: '只读原闹钟管理 command_id 的服务器回传，不触发手机动作、不重复删除。pending/dispatched 时继续查询原命令；verified=false 不能声称删除成功。',
    inputSchema: { command_id: z.string() },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  }, async ({ command_id }) => {
    const observed = await commandStatus(command_id);
    const command = observed?.command;
    if (!command) return reply({ ok: false, error: 'command_not_found' });
    const steps = command.steps || command.payload?.steps;
    if (command.action !== 'run_sequence' || steps?.length !== 1 || !String(steps[0].action).startsWith('alarm_')) return reply({ ok: false, error: 'not_an_alarm_operation' });
    return reply(alarmCommandResult(command));
  });
}
