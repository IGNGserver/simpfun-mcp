/**
 * volatile 配置读取助手：volatile 字段是稳定引用，每次操作前读快照、不跨操作复用。
 * 普通配置对象（测试与旧调用方）原样返回，不改变形态。
 */

/** 读取单个配置字段快照：volatile 引用调用 `.get()`，普通值原样返回。 */
export function readVolatile(value) {
  if (value && typeof value === 'object' && typeof value.get === 'function') {
    return value.get();
  }
  return value;
}

/** 读取整份配置的操作级快照：逐字段展开 volatile 引用；快照不跨操作复用。 */
export function readVolatileConfig(config) {
  const snapshot = {};
  for (const [key, value] of Object.entries(config ?? {})) {
    snapshot[key] = readVolatile(value);
  }
  return snapshot;
}

/** 判断配置字段是否为 volatile 引用（用于只在 volatile 场景才注册的事件监听）。 */
export function isVolatileRef(value) {
  return Boolean(value) && typeof value === 'object' && typeof value.get === 'function';
}
