/** 自有异步任务终结与安全失败报告。 */

import { createFailure, failureFromError } from './errors.js';
import { safeGet, safeText } from './safe-text.js';

function contextOf(options) {
  return {
    operation: safeGet(options, 'operation'), instanceId: safeGet(options, 'instanceId'),
    code: safeGet(options, 'code'), domain: safeGet(options, 'domain'),
    secrets: safeGet(options, 'secrets'), sink: safeGet(options, 'sink'),
  };
}

/** 安全投影后报告一次；日志同步抛错和异步拒绝均终结。 */
export function reportFailure(error, options = {}) {
  try {
    const context = contextOf(options);
    const errorCode = safeGet(error, 'code');
    const spec = typeof errorCode === 'string' && errorCode.startsWith('SIMPFUN_')
      ? createFailure(error, context) : failureFromError(error, context);
    if (context.code !== undefined) spec.code = createFailure({ code: context.code }).code;
    if (context.domain !== undefined) spec.domain = createFailure({ domain: context.domain }).domain;
    if (context.operation !== undefined) spec.operation = safeText(context.operation, { limit: 80, singleLine: true, secrets: context.secrets });
    if (context.instanceId !== undefined) spec.instanceId = safeText(context.instanceId, { limit: 40, singleLine: true, secrets: context.secrets });
    const sink = context.sink === undefined ? failure => console.error('[simpfun-agent] ' + failure.message) : context.sink;
    if (typeof sink === 'function') {
      try { Promise.resolve(sink(spec)).catch(() => {}); } catch { /* 日志失败已终结。 */ }
    }
    return spec;
  } catch { return undefined; }
}

/** 在同一 Promise 中消费工作、错误处理器和最终清理的同步异常及拒绝。 */
export async function runDetached(work, options = {}) {
  const context = contextOf(options);
  try {
    return await work();
  } catch (error) {
    const onError = safeGet(options, 'onError');
    if (typeof onError === 'function') {
      try { await onError(error); } catch (handlerError) { reportFailure(handlerError, context); }
    } else {
      reportFailure(error, context);
    }
  } finally {
    const onFinally = safeGet(options, 'onFinally');
    if (typeof onFinally === 'function') {
      try { await onFinally(); } catch (cleanupError) { reportFailure(cleanupError, context); }
    }
  }
}
