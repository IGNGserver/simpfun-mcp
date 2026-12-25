/**
 * 任务队列与计划任务渲染。纯函数，便于测试。
 */

/** 任务 status → 中文标签。 */
const TASK_STATUS_LABELS = {
  '-2': '正在执行',
  '-1': '等待执行',
  '0': '已完成',
  '1': '任务出错',
};

/** 渲染任务状态（未知值原样展示）。 */
export function taskStatusLabel(status) {
  const label = TASK_STATUS_LABELS[String(status)];
  return label !== undefined ? label : `未知状态 ${JSON.stringify(status)}`;
}

/** 队列计数段（任务列表/总体队列共用字段名）。 */
function queueLines(data) {
  const num = (value) => (typeof value === 'number' ? value : JSON.stringify(value) ?? '?');
  // 字段序与文档一致（api-500274350 总体队列 / api-177911453 任务列表，两端点均含这六项）；
  // num_first_waiting(_pro) 的文档语义是"第一个独立等待任务编号"（每队列任务编号，非计数权重）。
  return [
    `正在执行：${num(data.running)}`,
    `等待执行：${num(data.waiting)}`,
    `第一个独立等待任务编号：${num(data.num_first_waiting)}`,
    `Pro 队列正在执行：${num(data.running_pro)}`,
    `Pro 队列等待执行：${num(data.waiting_pro)}`,
    `Pro 队列第一个独立等待任务编号：${num(data.num_first_waiting_pro)}`,
  ];
}

/** 渲染任务列表。 */
export function renderTaskList(data) {
  if (data === null || typeof data !== 'object') return '任务列表数据格式异常（非对象）。';
  const list = Array.isArray(data.list) ? data.list : [];
  if (list.length === 0) return '该实例当前没有任务记录。';
  const lines = list.map((task) => {
    if (task === null || typeof task !== 'object') return '（一条格式异常的任务记录）';
    const id = task.id !== undefined ? `#${task.id}` : '#?';
    const comment = typeof task.comment === 'string' && task.comment !== '' ? task.comment : '（无名称）';
    const createTime = typeof task.create_time === 'string' ? `，下发时间 ${task.create_time}（UTC）` : '';
    return `${id} ${taskStatusLabel(task.status)}：${comment}${createTime}`;
  });
  return ['实例任务列表：', ...lines, '', ...queueLines(data),
    '任务编号可传入 simpfun_action 的 cancel_task（取消任务）。'].join('\n');
}

/** 渲染总体队列（平台维度计数，无需实例 ID）。 */
export function renderTotalQueue(data) {
  if (data === null || typeof data !== 'object') return '总体队列数据格式异常（非对象）。';
  return ['平台总体队列：', ...queueLines(data), '（总体队列为平台维度计数，无需实例 ID。）'].join('\n');
}

/** 渲染计划任务列表。 */
export function renderScheduleList(data) {
  if (data === null || typeof data !== 'object') return '计划任务数据格式异常（非对象）。';
  const list = Array.isArray(data.list) ? data.list : [];
  if (list.length === 0) return '该实例当前没有计划任务。';
  const lines = list.map((plan) => {
    if (plan === null || typeof plan !== 'object') return '（一条格式异常的计划记录）';
    const id = plan.id !== undefined ? `#${plan.id}` : '#?';
    const command = typeof plan.command === 'string' ? plan.command : JSON.stringify(plan.command) ?? '?';
    const time = typeof plan.scheduled_time === 'string' ? `，计划时间 ${plan.scheduled_time}（UTC）` : '';
    const repeated = plan.repeated === true
      ? (typeof plan.interval === 'number' ? `，每 ${plan.interval} 秒重复` : '，重复执行')
      : '，单次';
    return `${id} ${command}${time}${repeated}`;
  });
  return ['实例计划任务（delaysend）：', ...lines, '', '计划 id 可传入 simpfun_action 的 schedule_delete（删除计划）；'
    + '创建计划用 simpfun_action 的 schedule_create（time 为北京时间 YYYY-MM-DD HH:mm，'
    + 'command 可为命令原文或 <POWER_ON>/<POWER_OFF>/<RESTART>）。'].join('\n');
}
