/**
 * 变更类操作注册表（simpfun_action 的十个操作）。
 */
import { deleteSftpRecords } from './credentials.js';

/** power 的 action 取值。 */
const POWER_ACTIONS = ['start', 'stop', 'restart', 'kill'];

/** power action → 中文动作名（summarize 用）。 */
const POWER_ACTION_LABELS = {
  start: '开机',
  stop: '关机',
  restart: '重启',
  kill: '强制结束',
};

/** traffic_mode 的 action 取值。 */
const TRAFFIC_ACTIONS = ['set_reset_cd', 'auto_reset', 'manual_reset', 'disable_more_traffic', 'enable_more_traffic'];

/** 实例名/备份标签长度上限。 */
const NAME_TAG_MAX = 64;

/** 计划任务命令长度上限（与 tools/terminal.js 的终端命令上限一致）。 */
const COMMAND_MAX = 200;

/** 判断普通对象（非 null、非数组）。 */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 组装 request 选项；signal 存在时贯通取消。 */
function withSignal(opts, signal) {
  return signal ? { ...opts, signal } : opts;
}

/** traffic action → 中文动作短语（summarize 用）。 */
function trafficActionText(action, cd) {
  switch (action) {
    case 'set_reset_cd': return `设置流量间隔重置（${cd} 分钟）`;
    case 'auto_reset': return '切换流量为自动重置';
    case 'manual_reset': return '切换流量为手动重置';
    case 'disable_more_traffic': return '切换为 BGP 网络';
    case 'enable_more_traffic': return '启用单线网络';
    default: return '调整流量模式';
  }
}

/** 变更操作注册表：键即 operation id（免审批名单 autoApprovedOperations 的粒度）。 */
export const ACTION_REGISTRY = {
  power: {
    id: 'power',
    label: '电源操作',
    validate(raw) {
      if (raw === undefined) return 'power 操作缺少参数 action（start/stop/restart/kill）';
      if (!isPlainObject(raw)) return 'power 操作的 params 必须是对象';
      const { action } = raw;
      if (!POWER_ACTIONS.includes(action)) {
        return action === undefined
          ? 'power 操作缺少参数 action（start/stop/restart/kill）'
          : 'power 操作的 action 必须是 start/stop/restart/kill 之一';
      }
      return null;
    },
    summarize(instanceId, params) {
      const label = POWER_ACTION_LABELS[(params ?? {}).action] ?? '执行电源操作';
      return `将实例 ${instanceId} ${label}`;
    },
    request(deps, instanceId, params, signal) {
      return deps.api.get(`/api/ins/${instanceId}/power`, withSignal({ query: { action: params.action } }, signal));
    },
    afterSuccess(_ctx, _instanceId, params) {
      return `已请求执行电源操作 action=${params.action}（${POWER_ACTION_LABELS[params.action]}）。`
        + '服务端 msg 可能与本次请求动作不一致；最终状态请以 simpfun_instance 的实例状态和终端日志为准。';
    },
  },

  traffic_mode: {
    id: 'traffic_mode',
    label: '流量模式切换',
    validate(raw) {
      if (raw === undefined) return 'traffic_mode 操作缺少参数 action（set_reset_cd/auto_reset/manual_reset/disable_more_traffic/enable_more_traffic）';
      if (!isPlainObject(raw)) return 'traffic_mode 操作的 params 必须是对象';
      const { action, cd } = raw;
      if (!TRAFFIC_ACTIONS.includes(action)) {
        return action === undefined
          ? 'traffic_mode 操作缺少参数 action（set_reset_cd/auto_reset/manual_reset/disable_more_traffic/enable_more_traffic）'
          : 'traffic_mode 操作的 action 必须是 set_reset_cd/auto_reset/manual_reset/disable_more_traffic/enable_more_traffic 之一';
      }
      if (cd !== undefined && !Number.isInteger(cd)) {
        return 'traffic_mode 操作的 cd 必须是整数（重置间隔分钟数）';
      }
      if (action === 'set_reset_cd' && cd === undefined) {
        return 'set_reset_cd 需要参数 cd（重置间隔分钟数，整数）';
      }
      return null;
    },
    summarize(instanceId, params) {
      const p = params ?? {};
      return `将实例 ${instanceId} ${trafficActionText(p.action, p.cd)}`;
    },
    request(deps, instanceId, params, signal) {
      return deps.api.request('PATCH', `/api/ins/${instanceId}/traffic`, withSignal({
        form: { action: params.action, ...(params.cd !== undefined ? { cd: params.cd } : {}) },
      }, signal));
    },
  },

  set_main_port: {
    id: 'set_main_port',
    label: '设置主端口',
    validate(raw) {
      if (raw === undefined) return 'set_main_port 操作缺少参数 portId（端口内部 ID，整数，可用 simpfun_instance 查看 allocations 列表）';
      if (!isPlainObject(raw)) return 'set_main_port 操作的 params 必须是对象';
      const { portId } = raw;
      if (!Number.isInteger(portId)) {
        return portId === undefined
          ? 'set_main_port 操作缺少参数 portId（端口内部 ID，整数，可用 simpfun_instance 查看 allocations 列表）'
          : 'set_main_port 操作的 portId 必须是整数（端口内部 ID）';
      }
      return null;
    },
    summarize(instanceId, params) {
      return `将实例 ${instanceId} 的主端口切换为端口内部 ID ${params.portId}（可用 simpfun_instance 查看 allocations 列表）`;
    },
    request(deps, instanceId, params, signal) {
      return deps.api.request('PUT', `/api/ins/${instanceId}/allocation`, withSignal({
        form: { port_id: params.portId },
      }, signal));
    },
  },

  rename_instance: {
    id: 'rename_instance',
    label: '实例改名',
    validate(raw) {
      if (raw === undefined) return 'rename_instance 操作缺少参数 name（实例名，1–64 个字符）';
      if (!isPlainObject(raw)) return 'rename_instance 操作的 params 必须是对象';
      const { name } = raw;
      if (typeof name !== 'string' || name.trim().length === 0) {
        return 'rename_instance 操作缺少参数 name（实例名，1–64 个字符）';
      }
      if (name.length > NAME_TAG_MAX) {
        return `实例名 name 长度不能超过 ${NAME_TAG_MAX} 个字符（当前 ${name.length} 个）`;
      }
      return null;
    },
    summarize(instanceId, params) {
      return `将实例 ${instanceId} 改名为 ${params.name}`;
    },
    request(deps, instanceId, params, signal) {
      // 重命名实例请求体为 multipart/form-data（在线文档 api-399559127 已更新为 multipart；
      // 本地知识库该页仍是旧版 urlencoded、未同步在线更新，勿据此回退）。
      return deps.api.request('POST', `/api/ins/${instanceId}/rename`, withSignal({
        form: { name: params.name },
        formEncoding: 'multipart',
      }, signal));
    },
  },

  backup_create: {
    id: 'backup_create',
    label: '创建备份',
    validate(raw) {
      if (raw === undefined) return 'backup_create 操作缺少参数 tag（备份标签，1–64 个字符）';
      if (!isPlainObject(raw)) return 'backup_create 操作的 params 必须是对象';
      const { tag } = raw;
      if (typeof tag !== 'string' || tag.trim().length === 0) {
        return 'backup_create 操作缺少参数 tag（备份标签，1–64 个字符）';
      }
      if (tag.length > NAME_TAG_MAX) {
        return `备份标签 tag 长度不能超过 ${NAME_TAG_MAX} 个字符（当前 ${tag.length} 个）`;
      }
      return null;
    },
    summarize(instanceId, params) {
      return `为实例 ${instanceId} 创建备份（标签 ${params.tag}）`;
    },
    request(deps, instanceId, params, signal) {
      return deps.api.request('POST', `/api/ins/${instanceId}/backup`, withSignal({
        form: { tag: params.tag },
      }, signal));
    },
  },

  schedule_create: {
    id: 'schedule_create',
    label: '创建计划任务',
    validate(raw) {
      if (raw === undefined) return 'schedule_create 操作缺少参数 command（命令原文或 <POWER_ON>/<POWER_OFF>/<RESTART>）与 time（北京时间）';
      if (!isPlainObject(raw)) return 'schedule_create 操作的 params 必须是对象';
      const { command, time, interval } = raw;
      if (typeof command !== 'string' || command.trim().length === 0) {
        return 'schedule_create 操作缺少参数 command（要定时执行的命令原文，或特殊值 <POWER_ON> 开机 / <POWER_OFF> 关机 / <RESTART> 重启）';
      }
      if (command.length > COMMAND_MAX) {
        return `schedule_create 操作的 command 长度不能超过 ${COMMAND_MAX} 个字符（当前 ${command.length} 个）`;
      }
      if (typeof time !== 'string' || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(time.trim())) {
        return 'schedule_create 操作的 time 必须是北京时间（UTC+8）字符串，格式 YYYY-MM-DD HH:mm（如 2026-01-01 09:30）';
      }
      if (interval !== undefined && (!Number.isFinite(interval) || interval < 0)) {
        return 'schedule_create 操作的 interval 必须是非负数字（重复间隔秒数，不传为单次执行）';
      }
      return null;
    },
    summarize(instanceId, params) {
      const repeated = params.interval !== undefined ? `，每 ${params.interval} 秒重复` : '，单次';
      return `为实例 ${instanceId} 创建计划任务（${params.command}，${params.time} 北京时间${repeated}）`;
    },
    request(deps, instanceId, params, signal) {
      return deps.api.request('POST', `/api/ins/${instanceId}/delaysend`, withSignal({
        form: {
          command: params.command,
          time: params.time.trim(),
          ...(params.interval !== undefined ? { interval: params.interval } : {}),
        },
      }, signal));
    },
  },

  schedule_delete: {
    id: 'schedule_delete',
    label: '删除计划任务',
    validate(raw) {
      if (raw === undefined) return 'schedule_delete 操作缺少参数 planId（计划 id，整数，可用 simpfun_schedule 查看）';
      if (!isPlainObject(raw)) return 'schedule_delete 操作的 params 必须是对象';
      const { planId } = raw;
      if (!Number.isInteger(planId)) {
        return planId === undefined
          ? 'schedule_delete 操作缺少参数 planId（计划 id，整数，可用 simpfun_schedule 查看）'
          : 'schedule_delete 操作的 planId 必须是整数（计划 id）';
      }
      return null;
    },
    summarize(instanceId, params) {
      return `删除实例 ${instanceId} 的计划任务 #${params.planId}`;
    },
    request(deps, instanceId, params, signal) {
      return deps.api.request('DELETE', `/api/ins/${instanceId}/delaysend`, withSignal({
        form: { scheduler_id: params.planId },
      }, signal));
    },
  },

  cancel_task: {
    id: 'cancel_task',
    label: '取消任务',
    validate(raw) {
      if (raw === undefined) return 'cancel_task 操作缺少参数 taskId（任务编号，整数，可用 simpfun_tasks 查看）';
      if (!isPlainObject(raw)) return 'cancel_task 操作的 params 必须是对象';
      const { taskId } = raw;
      if (!Number.isInteger(taskId)) {
        return taskId === undefined
          ? 'cancel_task 操作缺少参数 taskId（任务编号，整数，可用 simpfun_tasks 查看）'
          : 'cancel_task 操作的 taskId 必须是整数（任务编号）';
      }
      return null;
    },
    summarize(instanceId, params) {
      return `取消实例 ${instanceId} 的任务 #${params.taskId}`;
    },
    request(deps, instanceId, params, signal) {
      return deps.api.request('POST', `/api/ins/${instanceId}/tasks`, withSignal({
        form: { task_id: params.taskId },
      }, signal));
    },
  },

  reset_sftp_password: {
    id: 'reset_sftp_password',
    label: '重置 SFTP 密码',
    validate(raw) {
      if (raw === undefined) return null;
      if (!isPlainObject(raw)) return 'reset_sftp_password 操作的 params 必须是对象（本操作无需参数，可省略）';
      return null;
    },
    summarize(instanceId) {
      return `重置实例 ${instanceId} 的 SFTP 密码（旧密码立即失效；新密码不回显，插件的 SFTP 工具会自动使用新密码）`;
    },
    request(deps, instanceId, _params, signal) {
      return deps.api.request('POST', `/api/ins/${instanceId}/sftp`, withSignal({}, signal));
    },
    async afterSuccess(ctx) {
      const deleted = await deleteSftpRecords(ctx);
      return deleted.length > 0
        ? `已清除 ${deleted.length} 条 SFTP 连接缓存记录，下次 SFTP 操作将自动获取新密码。新密码原文不回显：需要手动连接时可用插件的 SFTP 工具或到简幻欢官方面板查看。`
        : '没有需要清除的 SFTP 连接缓存记录；下次 SFTP 操作将自动获取新密码。需要手动连接时可到简幻欢官方面板查看新密码。';
    },
  },

  fix_permission_and_charset: {
    id: 'fix_permission_and_charset',
    label: '权限和文件名修复',
    validate(raw) {
      if (raw === undefined) return null;
      if (!isPlainObject(raw)) return 'fix_permission_and_charset 操作的 params 必须是对象或省略';
      if (Object.keys(raw).length > 0) return 'fix_permission_and_charset 操作不接受额外参数（params 可省略或传空对象）';
      return null;
    },
    summarize(instanceId) {
      return `对实例 ${instanceId} 执行权限和文件名修复；仅当已出现文件权限或文件名乱码问题时执行。`;
    },
    request(deps, instanceId, _params, signal) {
      // 工具箱修复端点文档依据：本地知识库 pages/api-331028670.md（urlencoded {action}；200 仅 {code}）。
      // 在线同名页已被"删除文件"内容覆盖（在线漂移、在线错误），勿按在线页理解本端点。
      return deps.api.request('POST', `/api/ins/${instanceId}/toolbox`, withSignal({
        form: { action: 'fix_permission_and_charset' },
      }, signal));
    },
  },
};

/** 全部操作 id（simpfun_action 的 operation 枚举）。 */
export const ACTION_OPERATION_IDS = Object.freeze(Object.keys(ACTION_REGISTRY));
