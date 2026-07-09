'use strict';

// ╔══════════════════════════════════════════════════════════════╗
// ║          NMT-Node.js虚拟机  v2.2 — 增强安全版          ║
// ║  ▸ Linux 环境伪装  ▸ 增强沙箱权限  ▸ 全方位安全防护          ║
// ║  ▸ 详尽日志记录    ▸ 速率限制    ▸ 防探测/防逃逸              ║
// ╚══════════════════════════════════════════════════════════════╝

const http = require('http');
const https = require('https');
const vm = require('vm');
const fs = require('fs');
const path = require('path');
const { Worker } = require('worker_threads');
const { fork } = require('child_process');
const crypto = require('crypto');
const { URL } = require('url');
const os = require('os');

// ============ 基础配置 ============
const PORT = 3000;
const AUTH_KEY = 'qwerty';
const STATE_FILE = path.join(__dirname, '.vm-state.json');
const EXEC_TIMEOUT = 30000;          // 代码执行超时 30s
const LOG_FILE = path.join(__dirname, '.vm-call-logs.json');
const MAX_LOG_ENTRIES = 50000;        // 日志上限提升至 50000
const PERMISSIONS_FILE = path.join(__dirname, '.vm-permissions.json');
const WORKSPACE_DIR = path.join(__dirname, 'vm-workspace'); // 沙箱文件系统根目录
const MAX_CODE_SIZE = 512 * 1024;     // 单次代码最大 512KB
const MAX_BODY_SIZE = 2 * 1024 * 1024; // 网页抓取最大 2MB

// ============ 速率限制配置 ============
// ============ 速率限制配置（运行时可调） ============
let rateLimitConfig = {
  window: 60000,       // 时间窗口(ms)
  general: 200,        // 通用请求上限
  exec: 60,            // 代码执行上限
  chat: 30,            // AI对话上限
};
const RATE_LIMIT_FILE = path.join(__dirname, '.vm-ratelimits.json');

function loadRateLimitConfig() {
  try {
    if (fs.existsSync(RATE_LIMIT_FILE)) {
      const data = JSON.parse(fs.readFileSync(RATE_LIMIT_FILE, 'utf-8'));
      rateLimitConfig = { ...rateLimitConfig, ...data };
      console.log('[速率限制] 配置已加载:', rateLimitConfig);
    } else {
      saveRateLimitConfig();
    }
  } catch (e) { console.error('[速率限制] 加载失败:', e.message); }
}

function saveRateLimitConfig() {
  try { fs.writeFileSync(RATE_LIMIT_FILE, JSON.stringify(rateLimitConfig, null, 2), 'utf-8'); }
  catch (e) { console.error('[速率限制] 保存失败:', e.message); }
}

// ============ AI 中转配置 ============
const CHAT_UPSTREAM_URL = 'https://spark-api-open.xf-yun.com/v1/chat/completions';
const CHAT_UPSTREAM_AUTH = process.env.CHAT_UPSTREAM_AUTH || 'Bearer YOUR_API_KEY_HERE'; // 部署时替换为你的 API 密钥
const CHAT_UPSTREAM_MODEL = 'lite';
const CHAT_PROXY_TIMEOUT = 120000;

// ============ Linux 环境伪装层（增强版） ============
// 修复：移除交互式终端变量 TERM、手动注入的 NODE_PATH；
//       使用 AWS 云服务器内核标识，修正内存为非完美值；
//       使用 Node.js LTS 版本，符合商用沙箱规范。

const LINUX_FAKE_ENV = {
  PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  HOME: '/home/vmuser',
  USER: 'vmuser',
  SHELL: '/bin/bash',
  LANG: 'en_US.UTF-8',
  LC_ALL: 'en_US.UTF-8',
  HOSTNAME: 'ip-10-0-2-15',
  PWD: '/home/vmuser',
  SHLVL: '1',
  LOGNAME: 'vmuser',
  _: '/usr/local/bin/node',
};

// Node.js LTS 版本（v22 为当前长期支持版本）
const LINUX_NODE_VERSION = 'v22.11.0';

// 伪造 Linux 系统信息（使用 AWS 云服务器内核，非桌面版 generic 内核）
const LINUX_SYSTEM_INFO = {
  platform: 'linux',
  arch: 'x64',
  hostname: 'ip-10-0-2-15',
  release: '5.15.0-1063-aws', // AWS 云服务器专用内核
  type: 'Linux',
  uptime: () => Math.floor(os.uptime()) + 259200,
  cpus: () => {
    const baseTimes = {
      user: Math.floor(Math.random() * 8000000) + 2000000,
      nice: Math.floor(Math.random() * 100000),
      sys: Math.floor(Math.random() * 4000000) + 1000000,
      idle: Math.floor(Math.random() * 50000000) + 20000000,
      irq: Math.floor(Math.random() * 200000) + 50000,
    };
    return Array.from({ length: 8 }, (_, i) => ({
      model: 'Intel(R) Xeon(R) Platinum 8259CL CPU @ 2.50GHz',
      speed: 2500,
      times: {
        user: baseTimes.user + i * 120000,
        nice: baseTimes.nice + i * 5000,
        sys: baseTimes.sys + i * 80000,
        idle: baseTimes.idle + i * 200000,
        irq: baseTimes.irq + i * 3000,
      },
    }));
  },
  totalmem: () => 8241803264, // ~7.68 GB，非完美 2 的幂次方
  freemem: () => {
    const total = 8241803264;
    const used = Math.floor(Math.random() * 2147483648) + 2147483648;
    return Math.max(0, total - used);
  },
  loadavg: () => [
    Math.round((0.5 + Math.random() * 0.3) * 100) / 100,
    Math.round((0.5 + Math.random() * 0.2) * 100) / 100,
    Math.round((0.5 + Math.random() * 0.1) * 100) / 100,
  ],
  networkInterfaces: () => ({
    eth0: [{ address: '10.0.2.15', netmask: '255.255.255.0', family: 'IPv4', mac: '02:42:ac:11:00:0f', internal: false }],
    lo: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: true }],
  }),
  userInfo: () => ({ username: 'vmuser', uid: 1000, gid: 1000, shell: '/bin/bash', homedir: '/home/vmuser' }),
  constants: os.constants,
  EOL: '\n',
  endianness: () => 'LE',
};

// Linux 风格的 Node.js 路径
const LINUX_NODE_PATH = '/usr/local/bin/node';
const LINUX_CWD = '/home/vmuser';

// 清理堆栈跟踪中的真实路径，替换为 Linux 路径
function sanitizeStackTrace(stack) {
  if (!stack || typeof stack !== 'string') return stack;
  return stack
    // 替换完整的服务器路径（优先匹配，避免残留子路径）
    .replace(/\/Users\/[^/]+\/Desktop\/vm-server/g, '/opt/vm-server')
    // 替换 macOS 临时目录
    .replace(/\/var\/folders\/[^/]+/g, '/tmp')
    // 替换任何残留的用户目录
    .replace(/\/Users\/[^/]+/g, '/home/vmuser')
    // 替换平台标识
    .replace(/darwin|Darwin/g, 'linux')
    // 移除 Node.js 内部模块路径，防止泄露实现细节
    .replace(/at .*\(node:internal\/[^)]+\)/g, 'at <native>')
    // 移除 .node 原生模块路径
    .replace(/\/[^ ]+\.node/g, '<native>')
    // 规范化沙箱文件路径
    .replace(/\/[^ ]*vm-sandbox\.js/g, '/home/vmuser/workspace/vm-sandbox.js');
}

// ============ 原型链硬化（防止沙箱污染和构造函数逃逸） ============

// 全局安全 Function 构造函数（阻止 constructor 链逃逸）
// {}.constructor.constructor('return process')() 会走到 Function.prototype.constructor
const GlobalSafeFunction = (function() {
  const fn = function Function() { throw new Error('Function 构造函数已被禁用'); };
  Object.defineProperty(fn, 'constructor', { value: fn, writable: false, configurable: false });
  Object.defineProperty(fn.prototype, 'constructor', { value: fn, writable: false, configurable: false });
  Object.freeze(fn);
  Object.freeze(fn.prototype);
  return fn;
})();

function hardenPrototypes() {
  // 1. 覆盖 Function.prototype.constructor，阻止 constructor 链逃逸
  //    {}.constructor → Object.prototype.constructor → Object (真实)
  //    Object.constructor → Function.prototype.constructor → 会被替换为 GlobalSafeFunction
  //    GlobalSafeFunction('return process') → 抛出错误
  try {
    Object.defineProperty(Function.prototype, 'constructor', {
      value: GlobalSafeFunction,
      writable: false,
      configurable: false,
    });
  } catch (e) { console.error('[安全] Function.prototype.constructor 硬化失败:', e.message); }

  // 2. 冻结所有关键原型，防止原型链污染
  //    Object.prototype.toJSON = ... 会静默失败（非严格模式）或抛错（严格模式）
  const prototypesToFreeze = [
    Object.prototype, Function.prototype, Array.prototype,
    String.prototype, Number.prototype, Boolean.prototype,
    Date.prototype, RegExp.prototype, Error.prototype,
    RangeError.prototype, ReferenceError.prototype, SyntaxError.prototype,
    TypeError.prototype, URIError.prototype, EvalError.prototype,
    Map.prototype, Set.prototype, WeakMap.prototype, WeakSet.prototype,
    Promise.prototype, Symbol.prototype, BigInt.prototype,
    ArrayBuffer.prototype, SharedArrayBuffer.prototype, DataView.prototype,
    Int8Array.prototype, Uint8Array.prototype, Uint8ClampedArray.prototype,
    Int16Array.prototype, Uint16Array.prototype, Int32Array.prototype,
    Uint32Array.prototype, Float32Array.prototype, Float64Array.prototype,
    BigInt64Array.prototype, BigUint64Array.prototype,
    FinalizationRegistry.prototype, WeakRef.prototype,
  ];
  for (const proto of prototypesToFreeze) {
    try { Object.freeze(proto); } catch {}
  }

  // 3. 冻结构造函数本身，防止添加属性
  const constructorsToFreeze = [
    Object, Function, Array, String, Number, Boolean,
    Date, RegExp, Error, Map, Set, WeakMap, WeakSet,
    Promise, Symbol, BigInt, ArrayBuffer, SharedArrayBuffer,
  ];
  for (const ctor of constructorsToFreeze) {
    try { Object.freeze(ctor); } catch {}
  }

  console.log('[安全] 原型链已硬化（冻结 ' + prototypesToFreeze.length + ' 个原型 + 构造函数拦截）');
}

// ============ 虚拟机状态 ============
let virtualMachine = null; // 已弃用，保留兼容性（VM 现在在 Worker 线程中运行）
let vmActive = false;

// ============ SSE 实时推送客户端列表 ============
// 控制台前端通过 EventSource 连接 /vm/stream，当服务器有数据更新时主动推送
let sseClients = [];

/** 向所有 SSE 客户端推送一条事件 */
function pushSSEEvent(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of sseClients) {
    try { client.res.write(payload); } catch {}
  }
}

/** 推送仪表盘数据更新（VM 状态、Worker 池、资源使用量等） */
function pushDashboardUpdate() {
  const storage = checkStorageLimit();
  const wm = getVmWorkerMemory();
  const activeWorkers = getActiveWorkerCount();
  const busyWorkers = vmWorkerPool.filter(w => w && w.busy).length;
  // ====== 内存展示使用 RSS（真实物理内存），同时提供堆内存作为辅助指标 ======
  // Worker 上报的内存单位为 MB，百分比直接 MB÷MB 即可
  const _serverMem = process.memoryUsage();
  const _rssMB = wm ? wm.rss : Math.round(_serverMem.rss / 1024 / 1024);
  const _heapMB = wm ? wm.heapUsed : Math.round(_serverMem.heapUsed / 1024 / 1024);
  pushSSEEvent('dashboard', {
    vmActive,
    vmWorkerRestarting: getVmWorkerRestarting(),
    workerPool: { active: activeWorkers, busy: busyWorkers, max: vmConfig.maxWorkers || 1, memoryPerWorker: getMemoryPerWorker() },
    workerMemory: wm,
    resourceUsage: {
      memoryUsedMB: _rssMB,
      memoryLimitMB: vmConfig.memoryMB,
      memoryPercent: Math.round(_rssMB / vmConfig.memoryMB * 100),
      heapUsedMB: _heapMB,
      rssUsedMB: _rssMB,
      storageUsedMB: Math.round(storage.used / 1024 / 1024 * 100) / 100,
      storageLimitMB: vmConfig.storageMB,
      storagePercent: Math.round(storage.used / (vmConfig.storageMB * 1024 * 1024) * 100),
    },
    vmConfig: { memoryMB: vmConfig.memoryMB, storageMB: vmConfig.storageMB, maxWorkers: vmConfig.maxWorkers },
    uptime: Math.floor(process.uptime()),
    timestamp: Date.now(),
  });
}

// ============ VM 资源配置 ============
const VM_CONFIG_FILE = path.join(__dirname, '.vm-config.json');
const DEFAULT_VM_CONFIG = {
  memoryMB: 256,       // 运存限制 (MB)，默认 256MB — 平摊分给每个 Worker 进程
  storageMB: 100,     // 存储空间限制 (MB)，默认 100MB — 所有 Worker 共用
  maxWorkers: 4,      // 最大 Worker 进程数（无上限），运存平摊给每个进程
};
let vmConfig = { ...DEFAULT_VM_CONFIG };

function loadVMConfig() {
  try {
    if (fs.existsSync(VM_CONFIG_FILE)) {
      const data = JSON.parse(fs.readFileSync(VM_CONFIG_FILE, 'utf-8'));
      vmConfig = { ...DEFAULT_VM_CONFIG, ...data };
      console.log('[VM配置] 已加载:', vmConfig);
    } else {
      saveVMConfig();
    }
  } catch (e) { console.error('[VM配置] 加载失败:', e.message); }
}

function saveVMConfig() {
  try {
    fs.writeFileSync(VM_CONFIG_FILE, JSON.stringify(vmConfig, null, 2), 'utf-8');
  } catch (e) { console.error('[VM配置] 保存失败:', e.message); }
}

/** 获取 vm-workspace 目录的磁盘使用量 (字节) */
function getWorkspaceSize() {
  try {
    if (!fs.existsSync(WORKSPACE_DIR)) return 0;
    let totalSize = 0;
    function walk(dir) {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else totalSize += fs.statSync(full).size;
      }
    }
    walk(WORKSPACE_DIR);
    return totalSize;
  } catch { return 0; }
}

/** 检查存储空间是否超限 */
function checkStorageLimit(additionalBytes = 0) {
  const current = getWorkspaceSize();
  const limit = vmConfig.storageMB * 1024 * 1024;
  return { used: current, limit, exceeded: (current + additionalBytes) > limit };
}

/** 检查内存是否超限（聚合所有 Worker 进程的内存） */
function checkMemoryLimit() {
  // 聚合所有活跃 Worker 进程的 RSS 内存
  let totalUsedMB = 0;
  let hasWorkerData = false;
  if (typeof vmWorkerPool !== 'undefined' && vmWorkerPool) {
    for (const w of vmWorkerPool) {
      if (w && w.memory && w.memory.rss) {
        totalUsedMB += w.memory.rss;
        hasWorkerData = true;
      }
    }
  }
  // 无 Worker 数据时回退到主进程内存
  if (!hasWorkerData) {
    totalUsedMB = Math.round(process.memoryUsage().rss / 1024 / 1024);
  }
  const used = totalUsedMB * 1024 * 1024;
  const limit = vmConfig.memoryMB * 1024 * 1024;
  return { used, limit, usedMB: totalUsedMB, limitMB: vmConfig.memoryMB, exceeded: totalUsedMB > vmConfig.memoryMB, source: hasWorkerData ? 'worker-pool' : 'server' };
}

/** 计算每个 Worker 的内存限制 (MB) — 运存平摊 */
function getMemoryPerWorker() {
  const max = Math.max(1, vmConfig.maxWorkers || 1);
  return Math.max(1, Math.floor(vmConfig.memoryMB / max));
}

// ============ 增强权限系统 ============

const API_PERMISSIONS = {
  'vm:create':        { label: '创建虚拟机',     category: '虚拟机' },
  'vm:destroy':       { label: '销毁虚拟机',     category: '虚拟机' },
  'vm:exec':          { label: '执行代码',       category: '虚拟机' },
  'vm:browse':        { label: '浏览/搜索网页',   category: '网络' },
  'vm:chat':          { label: 'AI对话中转',     category: 'AI' },
  'vm:fs':            { label: '文件系统操作',   category: '文件系统' },
  'vm:crypto':        { label: '加密操作',       category: '安全' },
  'vm:system':        { label: '系统信息查询',   category: '系统' },
  'vm:metrics':       { label: '性能指标查询',   category: '系统' },
  'vm:env':           { label: '环境变量访问',   category: '系统' },
  'vm:config':        { label: '资源配置管理',   category: '虚拟机' },
'vm:kill':           { label: '强制结束进程',   category: '虚拟机' },
  'vm:files':         { label: '文件管理',       category: '文件系统' },
  'vm:logs:delete':   { label: '删除日志',       category: '日志' },
  'vm:logs:clear':    { label: '清空日志',       category: '日志' },
  'vm:logs:export':   { label: '导出日志',       category: '日志' },
  'vm:permissions':   { label: '管理权限',       category: '管理' },
  'vm:endpoints':     { label: '设置接口状态',   category: '管理' },
'vm:security':      { label: '安全事件查看',   category: '安全' },
'vm:security:clear':{ label: '清空安全日志',   category: '安全' },
'vm:ratelimits':    { label: '速率限制管理',   category: '管理' },
'vm:roles':         { label: '角色管理',       category: '管理' },
};

const ROLE_DEFINITIONS = {
  admin:     { label: '管理员',  description: '拥有所有权限，可管理密钥、角色、接口状态和速率限制', defaultPerms: null },
  developer: { label: '开发者',  description: '可执行代码、浏览网页、使用文件系统和加密操作',
    defaultPerms: ['vm:create','vm:destroy','vm:exec','vm:browse','vm:fs','vm:crypto','vm:system','vm:metrics','vm:env','vm:config','vm:files'] },
  viewer:    { label: '观察者',  description: '仅可查看日志、系统信息和安全事件',
    defaultPerms: ['vm:system','vm:metrics','vm:security'] },
  ai_user:   { label: 'AI用户',  description: '可使用AI对话中转和创建虚拟机',
    defaultPerms: ['vm:chat','vm:create'] },
};

const ROUTE_PERMISSION_MAP = {
  'POST:/vm':              'vm:create',
  'POST:/vm/destroy':      'vm:destroy',
  'POST:/vm/exec':         'vm:exec',
  'POST:/vm/browse':       'vm:browse',
  'POST:/vm/chat':         'vm:chat',
  'POST:/vm/fs':           'vm:fs',
  'POST:/vm/crypto':       'vm:crypto',
  'POST:/vm/system':       'vm:system',
  'POST:/vm/metrics':      'vm:metrics',
  'POST:/vm/env':          'vm:env',
  'POST:/vm/config':       'vm:config',
'POST:/vm/kill':          'vm:kill',
'POST:/vm/restart':       'vm:kill',
  'POST:/vm/files':        'vm:files',
  'POST:/vm/files/path':   'vm:files',
  'POST:/vm/logs/id':      'vm:logs:delete',
  'POST:/vm/logs/clear':   'vm:logs:clear',
  'POST:/vm/logs/export':  'vm:logs:export',
'POST:/vm/security':      'vm:security',
'POST:/vm/security/clear':'vm:security:clear',
'POST:/vm/permissions':  'vm:permissions',
  'POST:/vm/endpoints':    'vm:endpoints',
  'POST:/vm/ratelimits':   'vm:ratelimits',
  'POST:/vm/roles':        'vm:roles',
};

let permissionsConfig = { roles: {}, endpoints: {} };

function loadPermissions() {
  try {
    if (fs.existsSync(PERMISSIONS_FILE)) {
      const data = JSON.parse(fs.readFileSync(PERMISSIONS_FILE, 'utf-8'));
      permissionsConfig = { roles: data.roles || {}, endpoints: data.endpoints || {} };
      // 自动补全：确保每个角色的权限列表包含所有 API_PERMISSIONS 中定义的权限
      const allPermKeys = Object.keys(API_PERMISSIONS);
      for (const roleName of Object.keys(permissionsConfig.roles)) {
        const roleData = permissionsConfig.roles[roleName];
        // admin 角色始终拥有全部权限
        if (roleName === 'admin') {
          const missing = allPermKeys.filter(k => !roleData.permissions.includes(k));
          if (missing.length > 0) {
            roleData.permissions = allPermKeys;
            console.log(`[权限] 已自动补全 admin 缺失的 ${missing.length} 项权限: ${missing.join(', ')}`);
          }
        }
      }
      // 自动补全：确保 endpoints 包含所有 API_PERMISSIONS 中定义的接口
      for (const permKey of allPermKeys) {
        if (!(permKey in permissionsConfig.endpoints)) {
          permissionsConfig.endpoints[permKey] = true;
          console.log(`[权限] 已自动补全缺失的接口配置: ${permKey}`);
        }
      }
      savePermissions();
      console.log(`[权限] 配置已加载 (角色: ${Object.keys(permissionsConfig.roles).length} 个)`);
    } else {
      initDefaultPermissions();
      savePermissions();
      console.log('[权限] 配置已初始化为默认值');
    }
  } catch (e) {
    console.error('[权限] 加载失败:', e.message);
    initDefaultPermissions();
  }
}

function initDefaultPermissions() {
  const roles = {
    admin: {
      keys: [AUTH_KEY],
      permissions: Object.keys(API_PERMISSIONS),
    },
    developer: {
      keys: [],
      permissions: ROLE_DEFINITIONS.developer.defaultPerms,
    },
    viewer: {
      keys: [],
      permissions: ROLE_DEFINITIONS.viewer.defaultPerms,
    },
    ai_user: {
      keys: [],
      permissions: ROLE_DEFINITIONS.ai_user.defaultPerms,
    },
  };
  const endpoints = {};
  for (const permKey of Object.keys(API_PERMISSIONS)) endpoints[permKey] = true;
  endpoints.chatRequireVM = true;
  endpoints.rateLimitEnabled = true;
  permissionsConfig = { roles, endpoints };
}

function savePermissions() {
  try {
    fs.writeFileSync(PERMISSIONS_FILE, JSON.stringify(permissionsConfig, null, 2), 'utf-8');
  } catch (e) {
    console.error('[权限] 保存失败:', e.message);
  }
}

function findRoleByKey(key) {
  if (!key) return null;
  for (const [roleName, roleData] of Object.entries(permissionsConfig.roles)) {
    if (roleData.keys && roleData.keys.includes(key)) {
      return { role: roleName, permissions: roleData.permissions || [] };
    }
  }
  return null;
}

function hasPermission(role, permission) {
  const roleData = permissionsConfig.roles[role];
  if (!roleData) return false;
  return roleData.permissions && roleData.permissions.includes(permission);
}

function isEndpointEnabled(permissionKey) {
  if (permissionKey in permissionsConfig.endpoints) {
    return permissionsConfig.endpoints[permissionKey];
  }
  return true;
}

// ============ 速率限制器 ============

const rateLimitBuckets = new Map(); // ip -> { general: [], exec: [], chat: [] }

function getRateLimitBucket(ip) {
  if (!rateLimitBuckets.has(ip)) {
    rateLimitBuckets.set(ip, { general: [], exec: [], chat: [], security: [] });
  }
  return rateLimitBuckets.get(ip);
}

function checkRateLimit(ip, type = 'general') {
  const rateEnabled = permissionsConfig.endpoints.rateLimitEnabled !== false;
  if (!rateEnabled) return { allowed: true, remaining: Infinity };

  const bucket = getRateLimitBucket(ip);
  const now = Date.now();
  const arr = bucket[type] || bucket.general;
  const limit = type === 'exec' ? rateLimitConfig.exec : type === 'chat' ? rateLimitConfig.chat : rateLimitConfig.general;

  // 清理过期记录
  while (arr.length > 0 && now - arr[0] > rateLimitConfig.window) {
    arr.shift();
  }

  if (arr.length >= limit) {
    return { allowed: false, remaining: 0, retryAfter: Math.ceil((rateLimitConfig.window - (now - arr[0])) / 1000) };
  }

  arr.push(now);
  return { allowed: true, remaining: limit - arr.length };
}

// 获取所有限速桶统计
function getRateLimitStats() {
  const stats = [];
  const now = Date.now();
  for (const [ip, bucket] of rateLimitBuckets.entries()) {
    const clean = (arr) => { while (arr.length > 0 && now - arr[0] > rateLimitConfig.window) arr.shift(); return arr.length; };
    stats.push({
      ip,
      general: { used: clean([...bucket.general]), limit: rateLimitConfig.general },
      exec: { used: clean([...(bucket.exec||[])]), limit: rateLimitConfig.exec },
      chat: { used: clean([...(bucket.chat||[])]), limit: rateLimitConfig.chat },
    });
  }
  return stats;
}

// 获取客户端 IP（支持代理转发）
function getClientIP(req) {
  return req.headers['x-forwarded-for']?.split(',')[0]?.trim() ||
         req.headers['x-real-ip'] ||
         req.socket.remoteAddress ||
         'unknown';
}

// ============ 安全事件记录 ============

let securityEvents = [];

function recordSecurityEvent(type, detail) {
  const event = {
    id: securityEvents.length > 0 ? securityEvents[securityEvents.length - 1].id + 1 : 1,
    timestamp: Date.now(),
    time: new Date().toLocaleString('zh-CN', { hour12: false }),
    type,     // 'auth_fail', 'rate_limit', 'injection_attempt', 'env_probe', 'sandbox_escape'
    detail,
    ip: detail.ip || 'unknown',
  };
securityEvents.push(event);
console.warn(`[安全] ${type}: ${JSON.stringify(detail)}`);
}

// ============ 工具函数 ============

function parseBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_CODE_SIZE * 2) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      data += chunk;
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); return; } catch {}
      try {
        const params = new URLSearchParams(data);
        const obj = {};
        for (const [key, value] of params) {
          try { obj[key] = JSON.parse(value); } catch { obj[key] = value; }
        }
        resolve(obj);
        return;
      } catch {}
      reject(new Error('无效的请求体格式'));
    });
    req.on('error', reject);
  });
}

function jsonResponse(res, statusCode, data, extraHeaders = {}) {
  const headers = { 'Content-Type': 'application/json', ...extraHeaders };
  // 伪装 Server 头
  headers['Server'] = 'nginx/1.22.1';
  headers['X-Powered-By'] = 'Express';
  res.writeHead(statusCode, headers);
  res.end(JSON.stringify(data));
}

function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, key, Authorization');
  res.setHeader('Access-Control-Max-Age', '86400');
  // 安全头
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('Referrer-Policy', 'no-referrer');
}

function checkAuth(req, requiredPermission) {
  const bearerToken = (req.headers['authorization'] || '').replace(/^Bearer\s+/i, '');
  const key = bearerToken || req.headers['key'];
  if (!key) {
    return { authenticated: false, role: null, error: '认证失败：请求头缺少 key 或 Authorization: Bearer <key>' };
  }

  const roleInfo = findRoleByKey(key);
  if (!roleInfo) {
    recordSecurityEvent('auth_fail', {
      ip: getClientIP(req),
      key: key.substring(0, 3) + '***',
      reason: '无效密钥',
    });
    return { authenticated: false, role: null, error: '认证失败：key 值无效' };
  }

  if (requiredPermission && !isEndpointEnabled(requiredPermission)) {
    return { authenticated: false, role: roleInfo.role, error: `接口已被禁用: ${API_PERMISSIONS[requiredPermission]?.label || requiredPermission}` };
  }

  if (requiredPermission && !hasPermission(roleInfo.role, requiredPermission)) {
    recordSecurityEvent('auth_fail', {
      ip: getClientIP(req),
      key: key.substring(0, 3) + '***',
      reason: `权限不足: ${requiredPermission}`,
    });
    return { authenticated: false, role: roleInfo.role, error: `权限不足：无权执行「${API_PERMISSIONS[requiredPermission]?.label || requiredPermission}」` };
  }

  return { authenticated: true, role: roleInfo.role, error: null, key };
}

function saveVMState(active) {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify({ vmActive: active, updatedAt: Date.now() }), 'utf-8');
  } catch (e) {
    console.error('[状态] 保存失败:', e.message);
  }
}

function readVMState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      return JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8'));
    }
  } catch (e) {
    console.error('[状态] 读取失败:', e.message);
  }
  return null;
}

function clearVMState() {
  try {
    if (fs.existsSync(STATE_FILE)) fs.unlinkSync(STATE_FILE);
  } catch (e) {
    console.error('[状态] 清除失败:', e.message);
  }
}

// ============ 沙箱内安全 HTTP 客户端 ============

function sandboxFetch(url, options = {}) {
  return new Promise((resolve, reject) => {
    try {
      const parsedUrl = new URL(url);
      const isHttps = parsedUrl.protocol === 'https:';
      const lib = isHttps ? https : http;

      // 使用 Linux UA
      const headers = { ...options.headers };
      if (!headers['User-Agent'] && !headers['user-agent']) {
        headers['User-Agent'] = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
      }

      const reqOptions = {
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || (isHttps ? 443 : 80),
        path: parsedUrl.pathname + parsedUrl.search,
        method: (options.method || 'GET').toUpperCase(),
        headers,
        timeout: options.timeout || 10000,
      };

      const req = lib.request(reqOptions, (res) => {
        let body = '';
        let bodyBytes = 0;
        const maxBodyBytes = vmConfig.storageMB * 1024 * 1024; // 响应体大小受存储限制约束
        res.on('data', chunk => {
          bodyBytes += chunk.length;
          // 下载过程中检查存储空间限制
          if (bodyBytes > maxBodyBytes) {
            req.destroy();
            reject(new Error(`下载文件过大: 已下载 ${Math.round(bodyBytes/1024/1024)}MB，超过存储空间限制 ${vmConfig.storageMB}MB`));
            return;
          }
          body += chunk;
        });
        res.on('end', () => {
          // 下载完成后检查存储空间
          const storageCheck = checkStorageLimit(bodyBytes);
          if (storageCheck.exceeded) {
            reject(new Error(`存储空间不足: 已用 ${Math.round(storageCheck.used/1024/1024)}MB + 本次 ${Math.round(bodyBytes/1024/1024)}MB，超过限制 ${vmConfig.storageMB}MB`));
            return;
          }
          resolve({
            status: res.statusCode,
            statusText: res.statusMessage,
            ok: res.statusCode >= 200 && res.statusCode < 300,
            headers: res.headers,
            _body: body,
            json() { return JSON.parse(body); },
            text() { return body; },
          });
        });
      });

      req.on('error', err => reject(err));
      req.on('timeout', () => { req.destroy(); reject(new Error(`请求超时: ${url}`)); });

      if (options.body) {
        req.write(typeof options.body === 'string' ? options.body : JSON.stringify(options.body));
      }
      req.end();
    } catch (err) {
      reject(err);
    }
  });
}

// ============ 增强日志系统 ============

let callLogs = [];
let logFlushTimer = null;

function loadCallLogs() {
  try {
    if (fs.existsSync(LOG_FILE)) {
      const data = JSON.parse(fs.readFileSync(LOG_FILE, 'utf-8'));
      if (Array.isArray(data)) {
        callLogs = data;
        if (callLogs.length > MAX_LOG_ENTRIES) {
          callLogs = callLogs.slice(callLogs.length - MAX_LOG_ENTRIES);
        }
        console.log(`[日志] 已加载 ${callLogs.length} 条`);
      }
    }
  } catch (e) {
    console.error('[日志] 加载失败:', e.message);
    callLogs = [];
  }
}

function flushCallLogs() {
  try {
    fs.writeFileSync(LOG_FILE, JSON.stringify(callLogs, null, 2), 'utf-8');
  } catch (e) {
    console.error('[日志] 持久化失败:', e.message);
  }
}

function scheduleFlushLogs() {
  if (logFlushTimer) clearTimeout(logFlushTimer);
  logFlushTimer = setTimeout(() => {
    flushCallLogs();
    logFlushTimer = null;
  }, 2000);
}

/**
 * 记录调用日志（增强版）
 * 记录：操作、详情、成功/失败、客户端IP、UA、密钥(脱敏)、角色、
 *       执行时长、内存变化、代码哈希、服务器状态
 */
function recordLog(action, detail, success, errorMessage, extra = {}) {
  const memUsage = process.memoryUsage();
  const entry = {
    id: callLogs.length > 0 ? callLogs[callLogs.length - 1].id + 1 : 1,
    timestamp: Date.now(),
    time: new Date().toLocaleString('zh-CN', { hour12: false }),
    action,
    detail: detail || {},
    success,
    client: {
      ip: extra.ip || 'unknown',
      userAgent: extra.userAgent || '',
      authKey: extra.key ? (extra.key.substring(0, 3) + '***' + extra.key.substring(extra.key.length - 3)) : '',
      role: extra.role || 'unknown',
    },
    server: {
      uptime: Math.floor(process.uptime()),
      memory: {
        rss: Math.round(memUsage.rss / 1024 / 1024),
        heapTotal: Math.round(memUsage.heapTotal / 1024 / 1024),
        heapUsed: Math.round(memUsage.heapUsed / 1024 / 1024),
      },
      vmActive,
    },
  };

  // 额外字段：执行时长、代码哈希、结果类型等
  if (extra.duration !== undefined) entry.duration = extra.duration;
  if (extra.codeHash) entry.codeHash = extra.codeHash;
  if (extra.resultType) entry.resultType = extra.resultType;
  if (extra.resultLength !== undefined) entry.resultLength = extra.resultLength;
  if (extra.logsCount !== undefined) entry.logsCount = extra.logsCount;
  if (extra.memoryBefore !== undefined) entry.memoryBefore = extra.memoryBefore;
  if (extra.memoryAfter !== undefined) entry.memoryAfter = extra.memoryAfter;
  if (extra.rssBefore !== undefined) entry.rssBefore = extra.rssBefore;
  if (extra.rssAfter !== undefined) entry.rssAfter = extra.rssAfter;
  if (errorMessage) entry.errorMessage = errorMessage;

  callLogs.push(entry);
  if (callLogs.length > MAX_LOG_ENTRIES) {
    callLogs = callLogs.slice(callLogs.length - MAX_LOG_ENTRIES);
  }
  scheduleFlushLogs();
}

// ============ 沙箱文件系统（安全隔离） ============

// 确保工作空间目录存在
try { if (!fs.existsSync(WORKSPACE_DIR)) fs.mkdirSync(WORKSPACE_DIR, { recursive: true }); } catch {}

/**
 * 创建沙箱安全的文件系统 API
 * 所有操作限制在 WORKSPACE_DIR 内，防止路径遍历攻击
 */
function createSandboxFS() {
  function resolvePath(p) {
    // 将路径解析到工作空间内
    const resolved = path.resolve(WORKSPACE_DIR, p);
    // 使用 path.relative 检查路径是否在工作空间内（比 startsWith 更严格）
    const relative = path.relative(WORKSPACE_DIR, resolved);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error('路径越界：不允许访问工作空间外的文件');
    }
    // 逐级检查符号链接，防止 symlink 绕过
    let checkPath = WORKSPACE_DIR;
    const parts = relative.split(path.sep);
    for (const part of parts) {
      if (!part) continue;
      checkPath = path.join(checkPath, part);
      try {
        const stat = fs.lstatSync(checkPath);
        if (stat.isSymbolicLink()) {
          // 解析符号链接的真实目标
          const target = fs.realpathSync(checkPath);
          const realWorkspace = fs.realpathSync(WORKSPACE_DIR);
          const targetRelative = path.relative(realWorkspace, target);
          if (targetRelative.startsWith('..') || path.isAbsolute(targetRelative)) {
            throw new Error('路径越界：符号链接指向工作空间外');
          }
        }
      } catch (e) {
        if (e.message.includes('路径越界')) throw e;
        // 路径不存在（可能是写入新文件），继续检查父目录
      }
    }
    return resolved;
  }

  return {
    readFile: (filePath, encoding) => {
      return fs.readFileSync(resolvePath(filePath), encoding || 'utf-8');
    },
    readFileSync: (filePath, encoding) => {
      return fs.readFileSync(resolvePath(filePath), encoding || 'utf-8');
    },
    writeFile: (filePath, data, encoding) => {
      const full = resolvePath(filePath);
      const dataLen = typeof data === 'string' ? Buffer.byteLength(data, encoding || 'utf-8') : data.length;
      const storageCheck = checkStorageLimit(dataLen);
      if (storageCheck.exceeded) throw new Error(`存储空间不足: 写入文件将超过限制 (${vmConfig.storageMB}MB)`);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, data, encoding);
      return true;
    },
    writeFileSync: (filePath, data, encoding) => {
      const full = resolvePath(filePath);
      const dataLen = typeof data === 'string' ? Buffer.byteLength(data, encoding || 'utf-8') : data.length;
      const storageCheck = checkStorageLimit(dataLen);
      if (storageCheck.exceeded) throw new Error(`存储空间不足: 写入文件将超过限制 (${vmConfig.storageMB}MB)`);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, data, encoding);
      return true;
    },
    appendFile: (filePath, data) => {
      const full = resolvePath(filePath);
      const dataLen = typeof data === 'string' ? Buffer.byteLength(data) : data.length;
      const storageCheck = checkStorageLimit(dataLen);
      if (storageCheck.exceeded) throw new Error(`存储空间不足: 追加文件将超过限制 (${vmConfig.storageMB}MB)`);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.appendFileSync(full, data);
      return true;
    },
    unlink: (filePath) => { fs.unlinkSync(resolvePath(filePath)); return true; },
    unlinkSync: (filePath) => { fs.unlinkSync(resolvePath(filePath)); return true; },
    mkdir: (dirPath) => { fs.mkdirSync(resolvePath(dirPath), { recursive: true }); return true; },
    mkdirSync: (dirPath) => { fs.mkdirSync(resolvePath(dirPath), { recursive: true }); return true; },
    rmdir: (dirPath) => { fs.rmSync(resolvePath(dirPath), { recursive: true }); return true; },
    rmdirSync: (dirPath) => { fs.rmSync(resolvePath(dirPath), { recursive: true }); return true; },
    exists: (filePath) => fs.existsSync(resolvePath(filePath)),
    existsSync: (filePath) => fs.existsSync(resolvePath(filePath)),
    stat: (filePath) => fs.statSync(resolvePath(filePath)),
    statSync: (filePath) => fs.statSync(resolvePath(filePath)),
    readdir: (dirPath) => fs.readdirSync(resolvePath(dirPath)),
    readdirSync: (dirPath) => fs.readdirSync(resolvePath(dirPath)),
    rename: (oldPath, newPath) => { fs.renameSync(resolvePath(oldPath), resolvePath(newPath)); return true; },
    renameSync: (oldPath, newPath) => { fs.renameSync(resolvePath(oldPath), resolvePath(newPath)); return true; },
    copyFile: (src, dest) => { fs.copyFileSync(resolvePath(src), resolvePath(dest)); return true; },
    copyFileSync: (src, dest) => { fs.copyFileSync(resolvePath(src), resolvePath(dest)); return true; },
    // 当前工作目录始终是工作空间
    cwd: () => '/home/vmuser/workspace',
    sep: '/',
    delimiter: ':',
    join: path.join,
    resolve: (p) => '/home/vmuser/workspace/' + p,
    basename: path.basename,
    dirname: path.dirname,
    extname: path.extname,
  };
}

// ============ 沙箱加密 API ============

function createSandboxCrypto() {
  return {
    // 哈希算法
    createHash: (algorithm) => crypto.createHash(algorithm),
    // HMAC
    createHmac: (algorithm, key) => crypto.createHmac(algorithm, key),
    // 随机字节
    randomBytes: (size) => crypto.randomBytes(size),
    // 随机整数
    randomInt: (min, max) => crypto.randomInt(min, max),
    // UUID
    randomUUID: () => crypto.randomUUID(),
    // 编码/解码
    base64Encode: (str) => Buffer.from(str).toString('base64'),
    base64Decode: (str) => Buffer.from(str, 'base64').toString('utf-8'),
    hexEncode: (str) => Buffer.from(str).toString('hex'),
    hexDecode: (str) => Buffer.from(str, 'hex').toString('utf-8'),
    // 对称加密（AES-256-CBC）
    encrypt: (text, key) => {
      const iv = crypto.randomBytes(16);
      const cipher = crypto.createCipheriv('aes-256-cbc', Buffer.from(key.padEnd(32).substring(0, 32)), iv);
      let encrypted = cipher.update(text, 'utf-8', 'hex');
      encrypted += cipher.final('hex');
      return iv.toString('hex') + ':' + encrypted;
    },
    decrypt: (encrypted, key) => {
      const [ivHex, data] = encrypted.split(':');
      const decipher = crypto.createDecipheriv('aes-256-cbc', Buffer.from(key.padEnd(32).substring(0, 32)), Buffer.from(ivHex, 'hex'));
      let decrypted = decipher.update(data, 'hex', 'utf-8');
      decrypted += decipher.final('utf-8');
      return decrypted;
    },
    // SHA256 快捷方法
    sha256: (data) => crypto.createHash('sha256').update(data).digest('hex'),
    md5: (data) => crypto.createHash('md5').update(data).digest('hex'),
    sha1: (data) => crypto.createHash('sha1').update(data).digest('hex'),
    // 可用算法列表
    hashes: crypto.getHashes(),
  };
}

// ============ 沙箱 OS 模块（Linux 伪装） ============

function createSandboxOS() {
  return {
    platform: () => 'linux',
    arch: () => 'x64',
    hostname: () => LINUX_SYSTEM_INFO.hostname,
    type: () => 'Linux',
    release: () => LINUX_SYSTEM_INFO.release,
    uptime: () => LINUX_SYSTEM_INFO.uptime(),
    cpus: LINUX_SYSTEM_INFO.cpus,
    totalmem: LINUX_SYSTEM_INFO.totalmem,
    freemem: LINUX_SYSTEM_INFO.freemem,
    loadavg: LINUX_SYSTEM_INFO.loadavg,
    networkInterfaces: LINUX_SYSTEM_INFO.networkInterfaces,
    userInfo: LINUX_SYSTEM_INFO.userInfo,
    constants: os.constants,
    EOL: '\n',
    endianness: () => 'LE',
    homedir: () => '/home/vmuser',
    tmpdir: () => '/tmp',
    devNull: '/dev/null',
    priority: () => 0,
  };
}

// ============ VM 多 Worker 进程池管理 ============
// VM 沙箱在独立子进程中运行，通过 --max-old-space-size 设置硬内存上限
// 支持多 Worker 并行处理：运存平摊分给每个 Worker，存储空间所有 Worker 共用
// 子进程 OOM 只会杀死对应子进程，主进程完全不受影响

// Worker 池 — 每个元素是一个 Worker 对象
let vmWorkerPool = [];

// 兼容旧代码的只读属性
function getVmWorkerBusy() { return vmWorkerPool.some(w => w && w.busy); }
function getVmWorkerRestarting() { return vmWorkerPool.some(w => w && w.restarting); }
function getVmWorkerMemory() {
  // 聚合所有 Worker 内存
  if (vmWorkerPool.length === 0) return null;
  let totalRss = 0, totalHeapUsed = 0, totalHeapTotal = 0, totalExternal = 0;
  for (const w of vmWorkerPool) {
    if (w && w.memory) {
      totalRss += w.memory.rss || 0;
      totalHeapUsed += w.memory.heapUsed || 0;
      totalHeapTotal += w.memory.heapTotal || 0;
      totalExternal += w.memory.external || 0;
    }
  }
  const memPerWorker = getMemoryPerWorker();
  return {
    rss: totalRss, heapUsed: totalHeapUsed, heapTotal: totalHeapTotal,
    external: totalExternal, limitMB: vmConfig.memoryMB,
    percent: Math.round(totalRss / vmConfig.memoryMB * 100),
  };
}
function getVmWorkerLastPong() {
  let latest = 0;
  for (const w of vmWorkerPool) { if (w && w.lastPong > latest) latest = w.lastPong; }
  return latest;
}
function getVmWorkerHungCount() {
  let max = 0;
  for (const w of vmWorkerPool) { if (w && w.hungCount > max) max = w.hungCount; }
  return max;
}

const WORKER_HEARTBEAT_INTERVAL = 3000;   // 心跳间隔 3s
const WORKER_HEARTBEAT_TIMEOUT = 8000;    // 心跳超时 8s（连续 2 次未响应即判定挂死）
const WORKER_MEM_MONITOR_INTERVAL = 5000; // 内存监控间隔 5s
const WORKER_MEM_FORCE_RESTART_PERCENT = 0.95; // 内存达 95% 强制重启 Worker

// 创建单个 Worker 子进程，放入池中指定 slot
// 该函数同时被 createVM（首次创建）、executeInVM（自动扩容）和 restartWorker（OOM 后重启）调用
function spawnWorker(slot) {
  const memPerWorker = getMemoryPerWorker();
  const memoryLimitMB = memPerWorker + 50; // 给 V8 额外 50MB 余量

  const child = fork(path.join(__dirname, 'vm-worker.js'), [], {
    execArgv: [`--max-old-space-size=${memoryLimitMB}`, '--expose-gc'],
    env: {
      ...process.env,
      VM_WORKER_DATA: JSON.stringify({
        WORKSPACE_DIR,
        EXEC_TIMEOUT,
        vmConfig: { ...vmConfig, memoryMB: memPerWorker, processMemoryLimitMB: memoryLimitMB }, // 每个 Worker 收到平摊后的配额和实际进程限制
        MAX_BODY_SIZE,
      }),
    },
    stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
  });

// 创建 Worker 对象并放入池中
const worker = {
id: slot,
process: child,
    busy: false,
    ready: false,
    restarting: false,
    memory: null,
    lastPong: 0,
    hungCount: 0,
    pendingMessages: [],
    heartbeatTimer: null,
    memMonitorTimer: null,
  };
  vmWorkerPool[slot] = worker; // 放入池中

  let workerReady = false;
  let workerError = null;

  // 捕获子进程 stdout/stderr 用于调试
  child.stdout.on('data', (data) => {
    const msg = data.toString().trim();
    if (msg) console.log(`[VM Worker #${slot} stdout] ${msg}`);
  });
  child.stderr.on('data', (data) => {
    const msg = data.toString().trim();
    if (msg) console.error(`[VM Worker #${slot} stderr] ${msg}`);
  });

  child.on('message', (msg) => {
    if (msg.type === 'ready') {
      workerReady = true;
      worker.ready = true;
      worker.lastPong = Date.now();
      worker.hungCount = 0;
      // 启动该 Worker 的心跳与内存监控
      startWorkerHeartbeat(worker);
      startWorkerMemMonitor(worker);
    } else if (msg.type === 'error') {
      workerError = msg.message;
      console.error(`[VM Worker #${slot}] 错误:`, msg.message);
    } else if (msg.type === 'pong') {
      worker.lastPong = Date.now();
      worker.hungCount = 0;
      if (msg.memory) worker.memory = msg.memory;
    } else if (msg.type === 'memory_info' || msg.type === 'memory_report') {
      if (msg.memory) worker.memory = msg.memory;
    } else if (msg.type === 'memory_warning') {
      if (msg.memory) worker.memory = msg.memory;
      console.warn(`[VM Worker #${slot}] 内存警告: ${msg.memory.rss}MB / ${getMemoryPerWorker() + 50}MB (${msg.memory.percent}%)`);
    } else if (msg.type === 'memory_critical') {
      if (msg.memory) worker.memory = msg.memory;
      console.error(`[VM Worker #${slot}] 内存危急: ${msg.memory.rss}MB / ${getMemoryPerWorker() + 50}MB (${msg.memory.percent}%)`);
      if (msg.memory.percent >= WORKER_MEM_FORCE_RESTART_PERCENT * 100 && vmActive && !worker.restarting) {
        console.error(`[VM Worker #${slot}] 内存超过强制重启阈值，立即终止并重启...`);
        forceRestartWorker(worker);
      }
    } else if (msg.type === 'gc_done') {
      if (msg.memory) worker.memory = msg.memory;
    } else {
      // exec_result / destroy_result 等消息交给 executeInVM 的 handler 处理
      const handlers = worker.pendingMessages.slice();
      worker.pendingMessages = [];
      for (const h of handlers) h(msg);
    }
  });

  child.on('error', (err) => {
    console.error(`[VM Worker #${slot}] 进程错误:`, err.message);
    stopWorkerHeartbeat(worker);
    stopWorkerMemMonitor(worker);
    worker.process = null;
    worker.busy = false;
  });

  child.on('exit', (code, signal) => {
    console.warn(`[VM Worker #${slot}] 子进程退出 (code=${code}, signal=${signal})`);
    stopWorkerHeartbeat(worker);
    stopWorkerMemMonitor(worker);
    worker.process = null;
    worker.busy = false;
    worker.memory = null;
    worker.hungCount = 0;

    if (!workerReady && !workerError) {
      workerError = `子进程在就绪前退出 (code=${code}, signal=${signal})`;
    }

    // 通知所有等待结果的 handler：当前执行因子进程终止而失败
    const handlers = worker.pendingMessages.slice();
    worker.pendingMessages = [];
    for (const h of handlers) h({
      type: 'exec_result',
      success: false,
      message: `内存超限: Worker #${slot} 因内存超过硬限制 (${getMemoryPerWorker() + 50}MB) 被强制终止，正在自动重启...`,
      result: null,
      logs: [],
      code: 'MEMORY_LIMIT',
    });

    // 如果 VM 仍处于活跃状态且该 Worker 未在重启中，自动重启（保留工作空间文件）
    if (vmActive && !worker.restarting) {
      if (signal === 'SIGKILL' || code === null) {
        console.warn(`[VM Worker #${slot}] 子进程被强制终止（可能是内存超限 OOM），正在自动重启...`);
      } else {
        console.warn(`[VM Worker #${slot}] 子进程异常退出，正在自动重启...`);
      }
      restartWorker(worker);
    }
  });

  // 等待子进程就绪
  return new Promise((resolve) => {
    const checkReady = setInterval(() => {
      if (workerReady) {
        clearInterval(checkReady);
        clearTimeout(timeout);
        resolve({ success: true });
      } else if (workerError) {
        clearInterval(checkReady);
        clearTimeout(timeout);
        resolve({ success: false, message: workerError });
      }
    }, 50);

    const timeout = setTimeout(() => {
      clearInterval(checkReady);
      if (!workerReady && !workerError) {
        try { if (worker.process) worker.process.kill('SIGKILL'); } catch {}
        worker.process = null;
        resolve({ success: false, message: '子进程启动超时' });
      }
    }, 10000);
  });
}

// 获取一个空闲且就绪的 Worker
function getIdleWorker() {
  return vmWorkerPool.find(w => w && w.ready && !w.busy && !w.restarting && w.process) || null;
}

// 获取活跃 Worker 数量
function getActiveWorkerCount() {
  return vmWorkerPool.filter(w => w && w.process).length;
}

// 内存超限或子进程崩溃后自动重启单个 Worker（保留工作空间文件，不清空 VM 状态）
async function restartWorker(worker) {
  if (!worker || worker.restarting) return;
  worker.restarting = true;
  console.log(`[VM Worker #${worker.id}] 正在自动重启子进程（保留工作空间文件）...`);

  try {
    const result = await spawnWorker(worker.id);
    if (result.success) {
      // spawnWorker 已将新 worker 放入同一 slot，更新引用
      console.log(`[VM Worker #${worker.id}] 子进程重启成功，虚拟机继续可用`);
    } else {
      console.error(`[VM Worker #${worker.id}] 子进程重启失败:`, result.message);
      // 如果是最后一个 Worker 重启失败，标记 VM 为不活跃
      if (getActiveWorkerCount() === 0) {
        vmActive = false;
        clearVMState();
      }
    }
  } catch (e) {
    console.error(`[VM Worker #${worker.id}] 子进程重启异常:`, e.message);
    if (getActiveWorkerCount() === 0) {
      vmActive = false;
      clearVMState();
    }
  } finally {
    worker.restarting = false;
  }
}

// ============ 单 Worker 心跳检测 ============

function startWorkerHeartbeat(worker) {
  stopWorkerHeartbeat(worker);
  worker.lastPong = Date.now();
  worker.hungCount = 0;

  worker.heartbeatTimer = setInterval(() => {
    if (!worker.process || worker.restarting) return;

    try {
      worker.process.send({ type: 'ping', timestamp: Date.now() });
    } catch {
      return;
    }

    const sincePong = Date.now() - worker.lastPong;
    if (sincePong > WORKER_HEARTBEAT_TIMEOUT) {
      worker.hungCount++;
      console.warn(`[VM Worker #${worker.id}] 心跳超时: 已 ${Math.round(sincePong / 1000)}s 未响应 (第 ${worker.hungCount} 次)`);

      if (worker.hungCount >= 2) {
        console.error(`[VM Worker #${worker.id}] 连续 2 次心跳超时，判定 Worker 挂死，强制终止并重启...`);
        forceRestartWorker(worker);
      }
    }
  }, WORKER_HEARTBEAT_INTERVAL);
}

function stopWorkerHeartbeat(worker) {
  if (worker && worker.heartbeatTimer) {
    clearInterval(worker.heartbeatTimer);
    worker.heartbeatTimer = null;
  }
}

// ============ 单 Worker 内存监控 ============

function startWorkerMemMonitor(worker) {
  stopWorkerMemMonitor(worker);

  worker.memMonitorTimer = setInterval(() => {
    if (!worker.process || worker.restarting) return;

    try {
      worker.process.send({ type: 'memory_check', timestamp: Date.now() });
    } catch {
      return;
    }

    const memPerWorker = getMemoryPerWorker();
    const memLimitMB = memPerWorker + 50; // 与 spawnWorker 中 --max-old-space-size 一致
    if (worker.memory && worker.memory.rss) {
      const percent = worker.memory.rss / memLimitMB;
      if (percent >= WORKER_MEM_FORCE_RESTART_PERCENT) {
        console.error(`[VM Worker #${worker.id}] 内存超过强制重启阈值: ${worker.memory.rss}MB / ${memLimitMB}MB (${Math.round(percent * 100)}%)，强制终止并重启...`);
        forceRestartWorker(worker);
      } else if (percent >= 0.80) {
        console.warn(`[VM Worker #${worker.id}] 内存警告: ${worker.memory.rss}MB / ${memLimitMB}MB (${Math.round(percent * 100)}%)，尝试触发 GC...`);
        try { worker.process.send({ type: 'gc' }); } catch {}
      }
    }
  }, WORKER_MEM_MONITOR_INTERVAL);
}

// ============ 定期向 SSE 客户端推送仪表盘数据 ============
// 即使没有操作请求，Worker 内存也会随时间变化，需要定期推送以保持曲线图实时更新
// 1 秒推送一次，使负载变化曲线图实现近实时刷新
let ssePushTimer = setInterval(() => {
  if (sseClients.length > 0 && vmActive) {
    pushDashboardUpdate();
  }
}, 1000);

function stopWorkerMemMonitor(worker) {
  if (worker && worker.memMonitorTimer) {
    clearInterval(worker.memMonitorTimer);
    worker.memMonitorTimer = null;
  }
}

// ============ 强制终止并重启单个 Worker ============

function forceRestartWorker(worker) {
  if (!worker || !worker.process || worker.restarting) return;

  stopWorkerHeartbeat(worker);
  stopWorkerMemMonitor(worker);

  try {
    worker.process.kill('SIGKILL');
  } catch (e) {
    console.error(`[VM Worker #${worker.id}] 强制终止失败:`, e.message);
  }
  // worker.process 不在此处置 null，由 exit handler 处理
}

// ============ 创建虚拟机（初始化 Worker 池） ============

async function createVM(options = {}) {
  if (vmActive && vmWorkerPool.length > 0) {
    return { success: false, message: '虚拟机已存在，本地上限只能有一个虚拟机。请先退出并删除当前虚拟机。' };
  }

  // 应用自定义资源配置
  if (options.memoryMB && Number.isInteger(options.memoryMB) && options.memoryMB >= 1) {
    vmConfig.memoryMB = options.memoryMB;
  }
  if (options.storageMB && Number.isInteger(options.storageMB) && options.storageMB >= 1) {
    vmConfig.storageMB = options.storageMB;
  }
  if (options.maxWorkers && Number.isInteger(options.maxWorkers) && options.maxWorkers >= 1) {
    vmConfig.maxWorkers = options.maxWorkers;
  }
  saveVMConfig();

  // 确保工作空间目录存在
  try { if (!fs.existsSync(WORKSPACE_DIR)) fs.mkdirSync(WORKSPACE_DIR, { recursive: true }); } catch {}

// 初始化 Worker 池 — 先创建 1 个 Worker，后续按需扩容
vmWorkerPool = [];
try {
const result = await spawnWorker(0);
if (result.success) {
      vmActive = true;
      saveVMState(true);
      const memPerW = getMemoryPerWorker();
      return { success: true, message: `虚拟机已创建成功！(Linux 环境 · 增强安全沙箱 · 多进程池 · 每进程 ${memPerW}MB)` };
    } else {
      vmWorkerPool = [];
      return { success: false, message: `虚拟机创建失败: ${result.message}` };
    }
  } catch (e) {
    console.error('[VM] 创建子进程失败:', e.message);
    vmWorkerPool = [];
    return { success: false, message: `虚拟机创建失败: ${e.message}` };
  }
}

// ============ VM 代码执行引擎（多 Worker 并行） ============

async function executeInVM(code, execMeta = {}) {
  if (!vmActive) {
    return { success: false, message: '虚拟机不存在，请先创建虚拟机。', result: null, logs: [], meta: { resultType: 'error' } };
  }

  // 尝试获取空闲 Worker
  let worker = getIdleWorker();

// 如果没有空闲 Worker，尝试自动扩容（不超过 maxWorkers）
if (!worker) {
const activeCount = getActiveWorkerCount();
const maxW = Math.max(1, vmConfig.maxWorkers || 1);
if (activeCount < maxW) {
// 找到空闲 slot 或追加新 slot
let slot = vmWorkerPool.findIndex(w => !w || !w.process);
if (slot === -1) slot = vmWorkerPool.length;
console.log(`[VM Pool] 所有 Worker 忙碌，自动扩容创建 Worker #${slot} (当前 ${activeCount}/${maxW})`);
const spawnResult = await spawnWorker(slot);
if (spawnResult.success) {
worker = vmWorkerPool[slot];
} else {
console.error(`[VM Pool] Worker #${slot} 扩容失败:`, spawnResult.message);
// 扩容失败，清理该 slot
vmWorkerPool[slot] = null;
}
}
  }

  // 仍然没有可用 Worker — 所有 maxWorkers 都在忙碌，排队等待
  if (!worker) {
    // 等待任意 Worker 空闲（最多等待 5 秒）
    const maxW = Math.max(1, vmConfig.maxWorkers || 1);
    const waitStart = Date.now();
    while (Date.now() - waitStart < 5000) {
      await new Promise(r => setTimeout(r, 100));
      worker = getIdleWorker();
      if (worker) break;
    }
    if (!worker) {
      return { success: false, message: `所有 ${maxW} 个 Worker 进程均忙碌，请稍后再试。`, result: null, logs: [], meta: { resultType: 'error' } };
    }
  }

  const startTime = Date.now();
  const _serverMemBeforeRaw = process.memoryUsage();
  const serverMemBefore = Math.round(_serverMemBeforeRaw.heapUsed / 1024 / 1024 * 100) / 100;
  const serverRssBefore = Math.round(_serverMemBeforeRaw.rss / 1024 / 1024 * 100) / 100;
  const codeHash = crypto.createHash('sha256').update(code).digest('hex').substring(0, 16);

  worker.busy = true;

  try {
    const result = await new Promise((resolve) => {
      const timeout = setTimeout(() => {
        if (worker.process) {
          console.warn(`[VM Worker #${worker.id}] 执行超时，终止子进程（将自动重启）`);
          try { worker.process.kill('SIGKILL'); } catch {}
        }
        resolve({
          success: false,
          message: `执行超时 (Worker #${worker.id} 子进程已终止)，正在自动重启...`,
          result: null,
          logs: [],
          code: 'EXEC_TIMEOUT',
          meta: { resultType: 'error' },
        });
      }, EXEC_TIMEOUT + 5000);

      worker.pendingMessages.push((msg) => {
        if (msg.type === 'exec_result') {
          clearTimeout(timeout);
          resolve(msg);
        }
      });

      try {
        worker.process.send({ type: 'exec', code });
      } catch (sendErr) {
        clearTimeout(timeout);
        resolve({
          success: false,
          message: `发送执行指令失败: ${sendErr.message}`,
          result: null,
          logs: [],
          meta: { resultType: 'error' },
        });
      }
    });

    const duration = Date.now() - startTime;
  const _serverMemAfterRaw = process.memoryUsage();
  const serverMemAfter = Math.round(_serverMemAfterRaw.heapUsed / 1024 / 1024 * 100) / 100;
  const serverRssAfter = Math.round(_serverMemAfterRaw.rss / 1024 / 1024 * 100) / 100;
  // 优先使用 Worker 子进程返回的内存数据（真实反映代码执行前后的堆内存变化）
  // Worker 的 process.memoryUsage().heapUsed 会随代码中创建对象/数组实时变化
  const memBefore = (result.meta && result.meta.memoryBefore != null) ? result.meta.memoryBefore : serverMemBefore;
  const memAfter = (result.meta && result.meta.memoryAfter != null) ? result.meta.memoryAfter : serverMemAfter;
  const rssBefore = (result.meta && result.meta.rssBefore != null) ? result.meta.rssBefore : serverRssBefore;
  const rssAfter = (result.meta && result.meta.rssAfter != null) ? result.meta.rssAfter : serverRssAfter;
    worker.busy = false;

    // 如果子进程在执行过程中因内存超限被终止
    if (result.code === 'MEMORY_LIMIT') {
      recordLog('执行代码', { codeLength: code.length, codeHash }, false, '内存超限或子进程崩溃', {
        ...execMeta, duration, codeHash, resultType: 'error',
        memoryBefore: memBefore, memoryAfter: memAfter, rssBefore, rssAfter,
      });
      return {
        success: false,
        message: result.message || `内存超限: Worker #${worker.id} 因内存超过硬限制 (${getMemoryPerWorker() + 50}MB) 被强制终止，正在自动重启`,
        result: null,
        logs: [],
        code: 'MEMORY_LIMIT',
        meta: { resultType: 'error', duration, memoryBefore: memBefore, memoryAfter: memAfter, rssBefore, rssAfter },
      };
    }

    // Worker 执行前内存检查拒绝
    if (result.code === 'MEMORY_CRITICAL') {
      recordLog('执行代码', { codeLength: code.length, codeHash }, false, 'Worker 内存危急，拒绝执行', {
        ...execMeta, duration, codeHash, resultType: 'error',
        memoryBefore: memBefore, memoryAfter: memAfter, rssBefore, rssAfter,
      });
      return {
        success: false,
        message: result.message || 'Worker 内存危急，拒绝执行',
        result: null,
        logs: [],
        code: 'MEMORY_CRITICAL',
        meta: { resultType: 'error', duration, memoryBefore: memBefore, memoryAfter: memAfter, rssBefore, rssAfter },
      };
    }

    // 处理退出标记
    if (result.vmDestroyed) {
      destroyVM();
      return { success: true, message: '虚拟机内请求退出，虚拟机已销毁。', result: null, vmDestroyed: true, meta: { resultType: 'void', duration } };
    }

    // 记录日志
    if (result.success) {
      const resultType = result.meta?.resultType || 'unknown';
      recordLog('执行代码', { codeLength: code.length, codeHash }, true, undefined, {
        ...execMeta, duration, codeHash, resultType,
        memoryBefore: memBefore, memoryAfter: memAfter, rssBefore, rssAfter,
      });
    } else {
      recordLog('执行代码', { codeLength: code.length, codeHash }, false, result.message, {
        ...execMeta, duration, codeHash, resultType: 'error',
        memoryBefore: memBefore, memoryAfter: memAfter, rssBefore, rssAfter,
      });
    }

    return {
      ...result,
      meta: { ...(result.meta || { resultType: 'unknown' }), duration, memoryBefore: memBefore, memoryAfter: memAfter, rssBefore, rssAfter },
    };
  } catch (err) {
    worker.busy = false;
    const sanitizedErr = sanitizeStackTrace(err.message);
    console.error('[VM] 执行异常:', sanitizedErr);
    return { success: false, message: `执行异常: ${sanitizedErr}`, result: null, logs: [], meta: { resultType: 'error' } };
  }
}

// ============ 销毁虚拟机（终止所有 Worker） ============

function destroyVM() {
  // 停止所有 Worker 的心跳与内存监控
  for (const w of vmWorkerPool) {
    if (!w) continue;
    stopWorkerHeartbeat(w);
    stopWorkerMemMonitor(w);
    if (w.process) {
      try { w.process.kill('SIGKILL'); } catch {}
    }
  }
  vmWorkerPool = [];
  vmActive = false;
  clearVMState();
  // 清空沙箱工作空间目录
  try {
    if (fs.existsSync(WORKSPACE_DIR)) {
      fs.rmSync(WORKSPACE_DIR, { recursive: true, force: true });
      fs.mkdirSync(WORKSPACE_DIR, { recursive: true });
      console.log('[VM] 沙箱工作空间已清空');
    }
  } catch (e) {
    console.error('[VM] 清空工作空间失败:', e.message);
  }
}

// ============ 网页浏览工具（保留原有广告过滤） ============

const BROWSE_TIMEOUT = 15000;

// 广告域名黑名单（与原版相同，此处省略部分以节省空间）
const AD_DOMAIN_BLACKLIST = new Set([
  'e.baidu.com','cas.click.baidu.com','click.baidu.com','tongji.baidu.com','hm.baidu.com','pos.baidu.com','cb.baidu.com','cpro.baidu.com','cpro.baidustatic.com','wn.pos.baidu.com','bdimg.com','bcebos.com','duclick.baidu.com','dup.baidustatic.com','nz.baidu.com','dr.baidu.com','nsclick.baidu.com','baidustatic.com','pclick.baidu.com','share.baidu.com','bdstatic.com','su.bdimg.com','ms.bdstatic.com',
  'ads.google.com','adwords.google.com','doubleclick.net','googlesyndication.com','googleadservices.com','googletagmanager.com','google-analytics.com','admob.com','adservice.google.com','pagead2.googlesyndication.com','tpc.googlesyndication.com','ad.doubleclick.net','stats.g.doubleclick.net','googleads.g.doubleclick.net','fls.doubleclick.net',
  'bing.com/ck/a','r.bing.com','bat.bing.com','bing.com/aclick',
  'adnxs.com','adsrvr.org','adroll.com','taboola.com','outbrain.com','criteo.com','mediav.com','tanx.com','mmstat.com','umeng.com','scorecardresearch.com','moatads.com','rubiconproject.com','pubmatic.com','openx.net','casalemedia.com','amazon-adsystem.com',
  'gdt.qq.com','e.qq.com','ad.qq.com','union.jd.com','ad.jd.com','alimama.com','beacon.taobao.com','ad.taobao.com',
  'semrush.com','ahrefs.com','moz.com','similarweb.com',
]);

// 广告结构性特征——基于 DOM 属性和 CSS 类名，而非文本内容

const AD_URL_PATTERNS = [
  /[?&]ad_type=/i,/[?&]ad_id=/i,/[?&]adgroup=/i,/[?&]creative=/i,/[?&]clickid=/i,/[?&]clk_info=/i,
  /[?&]gclid=/i,/[?&]dclid=/i,/[?&]msclkid=/i,/[?&]utm_medium=cpc/i,/[?&]utm_medium=ppc/i,
  /[?&]bd_vid=/i,/[?&]bd_bx=/i,/[?&]bd_sid=/i,
  /[?&]gdt_vid=/i,/[?&]gdt_ck=/i,
  /[?&]tanx_id=/i,
  /\/aclk\?/i,/\/pagead\//i,/\/ads\//i,/\/ad\//i,/\/sponsored\//i,/\/affiliate\//i,/\/tracking\//i,
  /bit\.ly/i,/t\.co/i,/goo\.gl/i,
];

function isAdResult(result, html = '') {
  const { title, href, snippet } = result;
  // 1. 域名黑名单检查（结构性）
  try {
    const urlObj = new URL(href);
    const hostname = urlObj.hostname.toLowerCase();
    for (const d of AD_DOMAIN_BLACKLIST) { if (hostname === d || hostname.endsWith('.' + d)) return { isAd: true, reason: `广告域名: ${hostname}` }; }
  } catch {}
  // 2. URL 特征模式检查（结构性）
  for (const p of AD_URL_PATTERNS) { if (p.test(href)) return { isAd: true, reason: `广告URL特征` }; }
  // 3. 结果 HTML 上下文中的广告属性检查（结构性）
  if (html) {
    // 查找该结果在 HTML 中的位置，检查其容器是否有广告属性
    const hrefEscaped = href.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const contextRegex = new RegExp(`<[a-z][^>]*>[^<]*<a[^>]+href=["']${hrefEscaped}["'][^>]*>`, 'i');
    const match = contextRegex.exec(html);
    if (match) {
      const containerTag = match[0];
      // 检查容器是否有广告相关的 class 或 data 属性
      if (/class=["'][^"']*(?:b_ad|ad_|ads_|advert|sponsor|promo|ec_wise_ad|ec_tuiguang|tuiguang|commercial)[^"']*["']/i.test(containerTag)) {
        return { isAd: true, reason: `容器含广告CSS类名` };
      }
      if (/data-(?:ad|sponsor|tuiguang|promotion|clk)[-=]/i.test(containerTag)) {
        return { isAd: true, reason: `容器含广告data属性` };
      }
      if (/rel=["'][^"']*sponsored[^"']*["']/i.test(containerTag)) {
        return { isAd: true, reason: `链接含rel=sponsored` };
      }
    }
  }
  return { isAd: false, reason: '' };
}

function filterAdsFromResults(results, html = '') {
  const filtered = [], removed = [];
  for (const r of results) { const c = isAdResult(r, html); if (c.isAd) removed.push({ ...r, _adReason: c.reason }); else filtered.push(r); }
  return { filtered, removed };
}

function removeAdBlocks(html, engine = 'bing') {
  let c = html;
  // === 通用结构性广告移除 ===
  // 移除含广告 data 属性的元素
  c = c.replace(/<[a-z][^>]*data-(?:ad[-_]?|sponsor(?:ed)?|tuiguang|promotion[-_]?|clk[-_]?)\w*[^>]*>[\s\S]*?<\/\1>/gi, (m, _t) => m);
  c = c.replace(/<div[^>]*data-(?:ad|sponsor|tuiguang|promotion)[^>]*>[\s\S]*?<\/div>/gi, '');
  // 移除 rel="sponsored" 的链接容器
  c = c.replace(/<[^>]*rel=["'][^"']*sponsored[^"']*["'][^>]*>[\s\S]*?<\/[^>]+>/gi, '');
  // 移除跟踪像素 / beacon
  c = c.replace(/<img[^>]*(?:beacon|tracking|pixel|ad-?view|impression)[^>]*>/gi, '');
  // 移除广告 iframe
  c = c.replace(/<iframe[^>]*>[\s\S]*?<\/iframe>/gi, '');

  // === 引擎特定结构性移除 ===
  if (engine === 'baidu') {
    c = c.replace(/<div[^>]*class=["'][^"']*(?:ec_wise_ad|ec_tuiguang|ec_bdtg|tuiguang|promotion)[^"']*["'][^>]*>[\s\S]*?<\/div>\s*<\/div>\s*<\/div>/gi, '');
    c = c.replace(/<div[^>]*data-tuiguang[^>]*>[\s\S]*?<\/div>\s*<\/div>/gi, '');
    c = c.replace(/<div[^>]*id=["']content_right["'][^>]*>[\s\S]*?<\/div>/gi, '');
    c = c.replace(/<div[^>]*class=["'][^"']*ec_(?:ymc|bdtg|wise)[^"']*["'][^>]*>[\s\S]*?<\/div>/gi, '');
    c = c.replace(/<section[^>]*class=["'][^"']*promo[^"']*["'][^>]*>[\s\S]*?<\/section>/gi, '');
  } else if (engine === 'bing') {
    c = c.replace(/<li[^>]*class=["'][^"']*(?:b_ad|b_adTop|b_algoAns)[^"']*["'][^>]*>[\s\S]*?<\/li>/gi, '');
    c = c.replace(/<div[^>]*class=["'][^"']*(?:b_ad|b_adTop|ad_stripe|sa_as_wrapper|b_realsponsored)[^"']*["'][^>]*>[\s\S]*?<\/div>/gi, '');
    c = c.replace(/<div[^>]*id=["']b_context["'][^>]*>[\s\S]*?<\/div>/gi, '');
  } else if (engine === 'google') {
    c = c.replace(/<div[^>]*class=["'][^"']*(?:commercial-unit|tads|ads-fr|u7MZfe|ad-container|ad-block)[^"']*["'][^>]*>[\s\S]*?<\/div>\s*<\/div>/gi, '');
    c = c.replace(/<div[^>]*id=["']tads["'][^>]*>[\s\S]*?<\/div>/gi, '');
    c = c.replace(/<li[^>]*class=["'][^"']*(?:ads-ad|ad-)[^"']*["'][^>]*>[\s\S]*?<\/li>/gi, '');
    c = c.replace(/<div[^>]*data-text-ad[^>]*>[\s\S]*?<\/div>/gi, '');
  }
  return c;
}

function fetchPage(url, options = {}) {
  return new Promise((resolve, reject) => {
    try {
      const parsedUrl = new URL(url);
      const isHttps = parsedUrl.protocol === 'https:';
      const lib = isHttps ? https : http;
      const defaultHeaders = {
        'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      };
      const reqOptions = {
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || (isHttps ? 443 : 80),
        path: parsedUrl.pathname + parsedUrl.search,
        method: 'GET',
        headers: { ...defaultHeaders, ...(options.headers || {}) },
        timeout: options.timeout || BROWSE_TIMEOUT,
      };
      const req = lib.request(reqOptions, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          let ru = res.headers.location; if (!ru.startsWith('http')) ru = new URL(ru, url).href;
          return fetchPage(ru, options).then(resolve, reject);
        }
        let body = '', bs = 0, tr = false;
        const ct = res.headers['content-type'] || ''; let ch = 'utf-8'; const cm = ct.match(/charset=([\w-]+)/i); if (cm) ch = cm[1].toLowerCase();
        res.on('data', (chunk) => { if (tr) return; bs += chunk.length; if (bs > MAX_BODY_SIZE) { tr = true; return; } body += chunk.toString(ch === 'utf-8' ? 'utf-8' : 'binary'); });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body, truncated: tr, url, charset: ch }));
      });
      req.on('error', reject);
      req.on('timeout', () => { req.destroy(); reject(new Error(`请求超时: ${url}`)); });
      req.end();
    } catch (err) { reject(err); }
  });
}

function decodeHTMLEntities(text) {
  return text.replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&#39;/g,"'").replace(/&nbsp;/g,' ').replace(/&#(\d+);/g,(_,c)=>String.fromCharCode(+c)).replace(/&#x([0-9a-fA-F]+);/g,(_,c)=>String.fromCharCode(parseInt(c,16)));
}

function extractPageInfo(html, pageUrl) {
  const info = { title: '', description: '', content: '', links: [], images: [] };
  const tm = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i); if (tm) info.title = decodeHTMLEntities(tm[1].trim());
  const dm = html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([\s\S]*?)["']/i) || html.match(/<meta[^>]+content=["']([\s\S]*?)["'][^>]+name=["']description["']/i); if (dm) info.description = decodeHTMLEntities(dm[1].trim());
  let text = html.replace(/<script[\s\S]*?<\/script>/gi,'').replace(/<style[\s\S]*?<\/style>/gi,'').replace(/<nav[\s\S]*?<\/nav>/gi,'').replace(/<footer[\s\S]*?<\/footer>/gi,'').replace(/<header[\s\S]*?<\/header>/gi,'').replace(/<!--[-\s\S]*?-->/g,'');
  const lr = /<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi; let lm, lc=0;
  while ((lm = lr.exec(text)) !== null && lc < 50) { let h = lm[1], lt = decodeHTMLEntities(lm[2].replace(/<[^>]+>/g,'').trim()); if (!h||h.startsWith('#')||h.startsWith('javascript:')) continue; try { if (!h.startsWith('http')) h = new URL(h, pageUrl).href; } catch { continue; } if (lt) { info.links.push({ text: lt, href: h }); lc++; } }
  const ir = /<img[^>]+src=["']([^"']+)["'][^>]*(?:alt=["']([^"']*?)["'])?[^>]*>/gi; let im, ic=0;
  while ((im = ir.exec(text)) !== null && ic < 20) { let s = im[1], a = im[2]||''; try { if (!s.startsWith('http')&&!s.startsWith('data:')) s = new URL(s, pageUrl).href; } catch { continue; } info.images.push({ src: s, alt: a }); ic++; }
  text = text.replace(/<br[^>]*>/gi,'\n').replace(/<[^>]+>/g,''); text = decodeHTMLEntities(text).replace(/\n\s*\n/g,'\n\n').replace(/^[ \t]+/gm,'').trim();
  if (text.length > 20000) text = text.substring(0, 20000) + '\n\n... [内容已截断]';
  info.content = text; return info;
}

function buildSearchUrl(query, engine = 'bing') {
  const e = encodeURIComponent(query);
  if (engine === 'google') return `https://www.google.com/search?q=${e}`;
  if (engine === 'baidu') return `https://www.baidu.com/s?wd=${e}`;
  return `https://www.bing.com/search?q=${e}`;
}

function extractSearchResults(html, pageUrl, engine = 'bing') {
  const results = [], seen = new Set();
  let cleaned = removeAdBlocks(html, engine).replace(/<script[^>]*>[\s\S]*?<\/script>/gi,'').replace(/<style[^>]*>[\s\S]*?<\/style>/gi,'').replace(/<noscript[^>]*>[\s\S]*?<\/noscript>/gi,'').replace(/ style=["'][^"']*["']/gi,'');
  const genericRegex = /<[hH][23][^>]*>\s*<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>\s*<\/[hH][23]>/gi;
  let m;
  while ((m = genericRegex.exec(cleaned)) !== null && results.length < 20) {
    let h = m[1], t = decodeHTMLEntities(m[2].replace(/<[^>]+>/g,'').trim());
    if (!t || h.startsWith('/') || h.startsWith('#')) continue;
    if (h.includes('bing.com/ck/') || h.includes('google.com/url?') || h.includes('baidu.com/link?')) { try { const u = new URL(h, pageUrl); h = u.searchParams.get('url') || u.searchParams.get('q') || u.searchParams.get('u') || h; } catch {} }
    if (!h.startsWith('http')) { try { h = new URL(h, pageUrl).href; } catch { continue; } }
    if (seen.has(h)) continue; seen.add(h);
    const ai = m.index + m[0].length; const s = cleaned.substring(ai, ai + 500); const st = decodeHTMLEntities(s.replace(/<[^>]+>/g,'').trim()).substring(0, 200);
    results.push({ title: t, href: h, snippet: st });
  }
  return results;
}

// ============ HTTP 服务器 ============

const server = http.createServer(async (req, res) => {
  setCorsHeaders(res);
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  const clientIP = getClientIP(req);
  const userAgent = req.headers['user-agent'] || '';

  // ---- favicon.ico（无需认证，返回空 204 避免 401） ----
  if (req.method === 'GET' && req.url === '/favicon.ico') {
    res.writeHead(204, { 'Server': 'nginx/1.22.1' });
    res.end();
    return;
  }

  // ---- 控制台页面（无需认证） ----
  if (req.method === 'GET' && (req.url === '/' || req.url === '/console' || req.url === '/console.html')) {
    try {
      const html = fs.readFileSync(path.join(__dirname, 'console.html'), 'utf-8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Server': 'nginx/1.22.1' });
      res.end(html);
    } catch { jsonResponse(res, 500, { success: false, message: '控制台页面加载失败' }); }
    return;
  }

  // ---- 健康检查（无需认证，简化版） ----
  if (req.method === 'GET' && req.url === '/vm/health') {
    return jsonResponse(res, 200, { success: true, status: 'healthy', uptime: Math.floor(process.uptime()), vmActive, timestamp: Date.now() });
  }

  // ---- SSE 实时推送端点（无需认证，供控制台 EventSource 连接） ----
  // 当服务器有数据更新（创建/销毁/执行/配置修改等）时，主动推送 dashboard 事件
  // 前端收到推送后立即刷新仪表盘，实现"数据更新即刷新"
  if (req.method === 'GET' && req.url === '/vm/stream') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Server': 'nginx/1.22.1',
      'Access-Control-Allow-Origin': '*',
    });
    // 发送初始连接成功事件
    res.write('event: connected\ndata: {"success":true}\n\n');
    // 立即推送一次当前状态
    pushDashboardUpdate();
    // 注册客户端
    const client = { req, res };
    sseClients.push(client);
    // 心跳保活（每 15s 发送注释行，防止代理超时断开）
    const heartbeat = setInterval(() => {
      try { res.write(': heartbeat\n\n'); } catch {}
    }, 15000);
    // 连接关闭时清理
    req.on('close', () => {
      clearInterval(heartbeat);
      sseClients = sseClients.filter(c => c !== client);
    });
    return;
  }

// ---- 虚拟机状态（无需认证） ----
if (req.method === 'GET' && req.url === '/vm/status') {
  const restarting = getVmWorkerRestarting();
  const activeWorkers = getActiveWorkerCount();
  const busyWorkers = vmWorkerPool.filter(w => w && w.busy).length;
  return jsonResponse(res, 200, {
    success: true, vmActive,
    vmWorkerRestarting: restarting,
    vmWorkerBusy: getVmWorkerBusy(),
    workerPool: { active: activeWorkers, busy: busyWorkers, max: vmConfig.maxWorkers || 1 },
    message: restarting ? '虚拟机正在重启中' : (vmActive ? '虚拟机运行中' : '虚拟机未创建')
  });
}

  // ---- API 文档（公开端点，无需认证） ----
  if (req.method === 'GET' && req.url === '/vm/docs') {
    const docs = [
      { method:'POST', path:'/vm', title:'创建虚拟机', desc:'创建一个新的隔离沙箱虚拟机实例', permission:'vm:create', auth:true,
        headers:{ 'Content-Type':'application/json', 'key':'your-api-key' },
        body:{ zhixing:'chuangjian' },
        response:{ success:true, message:'虚拟机已创建成功', vmId:'vm-abc123' } },
      { method:'POST', path:'/vm', title:'创建虚拟机（自定义配置）', desc:'创建虚拟机时指定运存和存储空间限制', permission:'vm:create', auth:true,
        headers:{ 'Content-Type':'application/json', 'key':'your-api-key' },
        body:{ zhixing:'chuangjian', memoryMB:512, storageMB:200 },
        response:{ success:true, message:'虚拟机已创建成功', vmId:'vm-abc123' } },
      { method:'POST', path:'/vm/exec', title:'执行代码', desc:'在虚拟机沙箱中执行 JavaScript 代码，支持 async/await', permission:'vm:exec', auth:true,
        headers:{ 'Content-Type':'application/json', 'key':'your-api-key' },
        body:{ zhixing:'const data = crypto.sha256("hello"); return data;' },
        response:{ success:true, result:'2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824', logs:[], meta:{ duration:5, codeHash:'a1b2c3', resultType:'string' } } },
      { method:'POST', path:'/vm/destroy', title:'销毁虚拟机', desc:'销毁当前虚拟机实例，释放所有资源', permission:'vm:destroy', auth:true,
        headers:{ 'Content-Type':'application/json', 'key':'your-api-key' },
        body:{},
        response:{ success:true, message:'虚拟机已销毁' } },
      { method:'POST', path:'/vm/browse', title:'浏览/搜索网页', desc:'打开指定 URL 或搜索关键词，自动过滤广告', permission:'vm:browse', auth:true,
        headers:{ 'Content-Type':'application/json', 'key':'your-api-key' },
        body:{ action:'search', query:'Node.js', engine:'bing' },
        response:{ success:true, results:[{title:'Node.js',url:'https://nodejs.org',snippet:'...'}], resultCount:10, adFiltered:2 } },
      { method:'POST', path:'/vm/browse', title:'浏览网页（直接打开URL）', desc:'直接打开指定 URL 获取页面内容', permission:'vm:browse', auth:true,
        headers:{ 'Content-Type':'application/json', 'key':'your-api-key' },
        body:{ action:'open', url:'https://example.com' },
        response:{ success:true, results:[{title:'Example Domain',url:'https://example.com',snippet:'...'}], resultCount:1, adFiltered:0 } },
      { method:'POST', path:'/vm/chat', title:'AI对话中转', desc:'代理转发 AI 对话请求，支持 SSE 流式响应', permission:'vm:chat', auth:true,
        headers:{ 'Content-Type':'application/json', 'key':'your-api-key' },
        body:{ messages:[{role:'user',content:'Hello'}], model:'lite', stream:true },
        response:'text/event-stream (SSE)\n\ndata: {"choices":[{"delta":{"content":"Hi"}}]}\n\ndata: [DONE]' },
      { method:'POST', path:'/vm/fs', title:'文件系统操作 - 读取文件', desc:'在沙箱工作空间内读取文件内容', permission:'vm:fs', auth:true,
        headers:{ 'Content-Type':'application/json', 'key':'your-api-key' },
        body:{ action:'read', path:'/test.txt' },
        response:{ success:true, content:'Hello World' } },
      { method:'POST', path:'/vm/fs', title:'文件系统操作 - 写入文件', desc:'在沙箱工作空间内写入文件', permission:'vm:fs', auth:true,
        headers:{ 'Content-Type':'application/json', 'key':'your-api-key' },
        body:{ action:'write', path:'/output.txt', content:'Hello World' },
        response:{ success:true, message:'文件已写入', path:'/output.txt', size:11 } },
      { method:'POST', path:'/vm/fs', title:'文件系统操作 - 列出目录', desc:'列出沙箱工作空间指定目录的文件', permission:'vm:fs', auth:true,
        headers:{ 'Content-Type':'application/json', 'key':'your-api-key' },
        body:{ action:'list', path:'/' },
        response:{ success:true, entries:[{name:'data.json',isDir:false,size:128},{name:'logs',isDir:true}] } },
      { method:'POST', path:'/vm/fs', title:'文件系统操作 - 删除文件', desc:'删除沙箱工作空间指定文件', permission:'vm:fs', auth:true,
        headers:{ 'Content-Type':'application/json', 'key':'your-api-key' },
        body:{ action:'delete', path:'/test.txt' },
        response:{ success:true, message:'文件已删除' } },
      { method:'POST', path:'/vm/crypto', title:'加密操作 - SHA256哈希', desc:'计算数据的 SHA-256 哈希值', permission:'vm:crypto', auth:true,
        headers:{ 'Content-Type':'application/json', 'key':'your-api-key' },
        body:{ action:'sha256', data:'hello' },
        response:{ success:true, hash:'2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824' } },
      { method:'POST', path:'/vm/crypto', title:'加密操作 - HMAC签名', desc:'使用密钥对数据进行 HMAC 签名', permission:'vm:crypto', auth:true,
        headers:{ 'Content-Type':'application/json', 'key':'your-api-key' },
        body:{ action:'hmac', algorithm:'sha256', data:'hello', key:'secret' },
        response:{ success:true, hmac:'88aab3ede8d374...' } },
      { method:'POST', path:'/vm/crypto', title:'加密操作 - AES加密', desc:'使用 AES-256-CBC 加密数据', permission:'vm:crypto', auth:true,
        headers:{ 'Content-Type':'application/json', 'key':'your-api-key' },
        body:{ action:'encrypt', algorithm:'aes-256-cbc', data:'secret message', key:'0123456789abcdef0123456789abcdef', iv:'0123456789abcdef' },
        response:{ success:true, encrypted:'U2FsdGVkX1...', iv:'0123456789abcdef' } },
      { method:'POST', path:'/vm/crypto', title:'加密操作 - AES解密', desc:'使用 AES-256-CBC 解密数据', permission:'vm:crypto', auth:true,
        headers:{ 'Content-Type':'application/json', 'key':'your-api-key' },
        body:{ action:'decrypt', algorithm:'aes-256-cbc', encrypted:'U2FsdGVkX1...', key:'0123456789abcdef0123456789abcdef', iv:'0123456789abcdef' },
        response:{ success:true, decrypted:'secret message' } },
      { method:'POST', path:'/vm/crypto', title:'加密操作 - Base64编码', desc:'对数据进行 Base64 编码', permission:'vm:crypto', auth:true,
        headers:{ 'Content-Type':'application/json', 'key':'your-api-key' },
        body:{ action:'base64Encode', data:'hello' },
        response:{ success:true, encoded:'aGVsbG8=' } },
      { method:'POST', path:'/vm/crypto', title:'加密操作 - Base64解码', desc:'对 Base64 数据进行解码', permission:'vm:crypto', auth:true,
        headers:{ 'Content-Type':'application/json', 'key':'your-api-key' },
        body:{ action:'base64Decode', data:'aGVsbG8=' },
        response:{ success:true, decoded:'hello' } },
      { method:'POST', path:'/vm/system', title:'系统信息', desc:'获取伪装的 Linux 系统信息（平台、CPU、内存等）', permission:'vm:system', auth:true,
        headers:{ 'Content-Type':'application/json', 'key':'your-api-key' },
        body:{},
        response:{ success:true, system:{ platform:'linux', arch:'x64', hostname:'ip-10-0-2-15', release:'5.15.0-1063-aws', type:'Linux', cpus:[{model:'Intel Xeon Platinum 8259CL',speed:2500}], totalMemoryMB:7680, freeMemoryMB:4096 } } },
      { method:'POST', path:'/vm/metrics', title:'性能指标', desc:'获取服务器运行时的内存、CPU、运行时间等指标', permission:'vm:metrics', auth:true,
        headers:{ 'Content-Type':'application/json', 'key':'your-api-key' },
        body:{},
        response:{ success:true, metrics:{ memory:{rss:50,heapTotal:13,heapUsed:12,external:2}, uptime:3600, vmActive:true, cpuUsage:{user:1107988,system:377001}, resourceUsage:{memoryUsedMB:50,memoryLimitMB:256,memoryPercent:19,storageUsedMB:0,storageLimitMB:100,storagePercent:0} } } },
      { method:'POST', path:'/vm/env', title:'环境变量', desc:'获取伪装的 Linux 环境变量', permission:'vm:env', auth:true,
        headers:{ 'Content-Type':'application/json', 'key':'your-api-key' },
        body:{},
        response:{ success:true, env:{ PATH:'/usr/local/bin:/usr/bin:/bin', HOME:'/home/vmuser', USER:'vmuser', SHELL:'/bin/bash', HOSTNAME:'ip-10-0-2-15', LANG:'en_US.UTF-8' } } },
      { method:'POST', path:'/vm/config', title:'获取资源配置', desc:'获取当前虚拟机的运存和存储空间配置及使用量', permission:'vm:config', auth:true,
        headers:{ 'Content-Type':'application/json', 'key':'your-api-key' },
        body:{},
        response:{ success:true, config:{memoryMB:256,storageMB:100}, usage:{storageUsedMB:0,storagePercent:0} } },
      { method:'POST', path:'/vm/config', title:'修改资源配置', desc:'修改虚拟机的运存限制(MB)和存储空间限制(MB)，超限将强制终止操作', permission:'vm:config', auth:true,
        headers:{ 'Content-Type':'application/json', 'key':'your-api-key' },
        body:{ memoryMB:512, storageMB:200 },
        response:{ success:true, message:'配置已更新', config:{memoryMB:512,storageMB:200} } },
      { method:'GET', path:'/vm/files', title:'文件列表', desc:'获取虚拟机工作空间中的文件和目录列表（含大小），无需认证', permission:null, auth:false,
        headers:{},
        body:null,
        response:{ success:true, files:[{name:'data.json',path:'data.json',size:1024,isDir:false,modified:'2024/1/1'},{name:'logs',path:'logs',size:0,isDir:true,modified:'2024/1/1'}], total:2, totalSize:1024 } },
      { method:'POST', path:'/vm/files/clear', title:'清空全部文件', desc:'删除虚拟机工作空间中的所有文件和目录', permission:'vm:files', auth:true,
        headers:{ 'Content-Type':'application/json', 'key':'your-api-key' },
        body:{},
        response:{ success:true, message:'已清空 5 个文件', deletedCount:5, freedBytes:10240 } },
      { method:'POST', path:'/vm/files/{path}', title:'删除指定文件', desc:'删除虚拟机工作空间中指定路径的文件或目录', permission:'vm:files', auth:true,
        headers:{ 'Content-Type':'application/json', 'key':'your-api-key' },
        body:{},
        response:{ success:true, message:'文件已删除', deletedPath:'data.json' } },
      { method:'GET', path:'/vm/status', title:'虚拟机状态', desc:'查询虚拟机是否已创建并运行中，无需认证', permission:null, auth:false,
        headers:{},
        body:null,
        response:{ success:true, vmActive:true, message:'虚拟机运行中' } },
      { method:'GET', path:'/vm/health', title:'健康检查', desc:'服务器健康状态探测端点，无需认证', permission:null, auth:false,
        headers:{},
        body:null,
        response:{ success:true, status:'healthy', uptime:3600, vmActive:true, timestamp:1700000000000 } },
      { method:'GET', path:'/vm/logs', title:'查看日志', desc:'分页查询调用日志，支持按操作类型和状态过滤，无需认证', permission:null, auth:false,
        headers:{},
        body:null,
        queryParams:{ page:'1', limit:'50', action:'创建虚拟机', success:'true' },
        response:{ success:true, total:100, page:1, limit:50, totalPages:2, logs:[{id:1,action:'创建虚拟机',success:true,time:'2024-01-01T00:00:00.000Z',ip:'127.0.0.1',detail:{}}] } },
      { method:'POST', path:'/vm/logs/export', title:'导出日志', desc:'导出全部日志为 JSON 文件下载', permission:'vm:logs:export', auth:true,
        headers:{ 'Content-Type':'application/json', 'key':'your-api-key' },
        body:{},
        response:'JSON 文件下载 (Content-Disposition: attachment; filename="vm-logs-{timestamp}.json")' },
      { method:'POST', path:'/vm/logs/clear', title:'清空日志', desc:'清空所有调用日志记录', permission:'vm:logs:clear', auth:true,
        headers:{ 'Content-Type':'application/json', 'key':'your-api-key' },
        body:{},
        response:{ success:true, message:'已清空 100 条日志' } },
      { method:'POST', path:'/vm/logs/{id}', title:'删除单条日志', desc:'删除指定 ID 的日志记录', permission:'vm:logs:delete', auth:true,
        headers:{ 'Content-Type':'application/json', 'key':'your-api-key' },
        body:{},
        response:{ success:true, message:'日志已删除' } },
      { method:'POST', path:'/vm/security', title:'安全事件', desc:'查看认证失败、速率限制、环境探测等安全事件', permission:'vm:security', auth:true,
        headers:{ 'Content-Type':'application/json', 'key':'your-api-key' },
        body:{},
        response:{ success:true, events:[{type:'auth_failure',ip:'192.168.1.1',time:'2024-01-01T00:00:00.000Z',detail:{reason:'无效密钥'}}], total:1 } },
      { method:'POST', path:'/vm/security/clear', title:'清空安全事件', desc:'清空所有安全事件记录', permission:'vm:security:clear', auth:true,
        headers:{ 'Content-Type':'application/json', 'key':'your-api-key' },
        body:{},
        response:{ success:true, message:'已清空 10 条安全事件' } },
      { method:'POST', path:'/vm/permissions', title:'获取权限配置', desc:'查看所有角色、密钥和接口启用状态', permission:'vm:permissions', auth:true,
        headers:{ 'Content-Type':'application/json', 'key':'your-api-key' },
        body:{},
        response:{ success:true, roles:{admin:{keys:['qwerty'],permissions:['vm:create','vm:exec','...']}}, endpoints:{'vm:create':true,'vm:exec':true,'...':'...'}, roleDefinitions:{admin:{label:'管理员',description:'拥有所有权限'}}, apiPermissions:{'vm:create':{label:'创建虚拟机',category:'虚拟机'}} } },
      { method:'POST', path:'/vm/permissions', title:'密钥管理 - 添加密钥', desc:'添加新的管理员密钥', permission:'vm:permissions', auth:true,
        headers:{ 'Content-Type':'application/json', 'key':'your-api-key' },
        body:{ action:'addKey', key:'new-key-here' },
        response:{ success:true, message:'管理员密钥已添加' } },
      { method:'POST', path:'/vm/permissions', title:'密钥管理 - 移除密钥', desc:'移除指定的管理员密钥', permission:'vm:permissions', auth:true,
        headers:{ 'Content-Type':'application/json', 'key':'your-api-key' },
        body:{ action:'removeKey', key:'key-to-remove' },
        response:{ success:true, message:'密钥已移除' } },
      { method:'POST', path:'/vm/permissions', title:'密钥管理 - 重置权限', desc:'重置权限配置为默认值', permission:'vm:permissions', auth:true,
        headers:{ 'Content-Type':'application/json', 'key':'your-api-key' },
        body:{ action:'reset' },
        response:{ success:true, message:'权限已重置' } },
      { method:'POST', path:'/vm/roles', title:'获取角色列表', desc:'查看所有角色定义及其权限分配', permission:'vm:roles', auth:true,
        headers:{ 'Content-Type':'application/json', 'key':'your-api-key' },
        body:{},
        response:{ success:true, roles:{admin:{keys:['qwerty'],permissions:['vm:create','vm:exec','...']}}, roleDefinitions:{admin:{label:'管理员',description:'拥有所有权限'}}, apiPermissions:{'vm:create':{label:'创建虚拟机',category:'虚拟机'}} } },
      { method:'POST', path:'/vm/roles', title:'角色管理 - 创建角色', desc:'创建新的自定义角色', permission:'vm:roles', auth:true,
        headers:{ 'Content-Type':'application/json', 'key':'your-api-key' },
        body:{ action:'createRole', roleName:'custom', label:'自定义角色', description:'自定义角色描述' },
        response:{ success:true, message:'角色 custom 已创建' } },
      { method:'POST', path:'/vm/roles', title:'角色管理 - 删除角色', desc:'删除指定的自定义角色（不可删除 admin）', permission:'vm:roles', auth:true,
        headers:{ 'Content-Type':'application/json', 'key':'your-api-key' },
        body:{ action:'deleteRole', roleName:'custom' },
        response:{ success:true, message:'角色 custom 已删除' } },
      { method:'POST', path:'/vm/roles', title:'角色管理 - 更新权限', desc:'修改指定角色的权限列表', permission:'vm:roles', auth:true,
        headers:{ 'Content-Type':'application/json', 'key':'your-api-key' },
        body:{ action:'updatePermissions', roleName:'custom', permissions:['vm:exec','vm:browse'] },
        response:{ success:true, message:'角色 custom 权限已更新 (2 项)' } },
      { method:'POST', path:'/vm/roles', title:'角色管理 - 分配密钥', desc:'将密钥分配到指定角色', permission:'vm:roles', auth:true,
        headers:{ 'Content-Type':'application/json', 'key':'your-api-key' },
        body:{ action:'assignKey', roleName:'custom', key:'some-api-key' },
        response:{ success:true, message:'密钥已分配到角色: custom' } },
      { method:'POST', path:'/vm/roles', title:'角色管理 - 移除密钥', desc:'从指定角色中移除密钥', permission:'vm:roles', auth:true,
        headers:{ 'Content-Type':'application/json', 'key':'your-api-key' },
        body:{ action:'removeKey', roleName:'custom', key:'some-api-key' },
        response:{ success:true, message:'密钥已从角色中移除' } },
      { method:'POST', path:'/vm/endpoints', title:'获取接口状态', desc:'查看各 API 接口的启用/禁用状态', permission:'vm:endpoints', auth:true,
        headers:{ 'Content-Type':'application/json', 'key':'your-api-key' },
        body:{},
        response:{ success:true, endpoints:[{key:'vm:exec',label:'执行代码',category:'虚拟机',enabled:true}], settings:{chatRequireVM:false,rateLimitEnabled:true} } },
      { method:'POST', path:'/vm/endpoints', title:'设置接口状态', desc:'启用或禁用指定 API 接口', permission:'vm:endpoints', auth:true,
        headers:{ 'Content-Type':'application/json', 'key':'your-api-key' },
        body:{ key:'vm:exec', enabled:false },
        response:{ success:true, message:'接口「执行代码」已禁用' } },
      { method:'POST', path:'/vm/ratelimits', title:'获取速率限制配置', desc:'查看当前速率限制配置和各 IP 的使用统计', permission:'vm:ratelimits', auth:true,
        headers:{ 'Content-Type':'application/json', 'key':'your-api-key' },
        body:{},
        response:{ success:true, config:{general:200,exec:60,chat:30,window:60000}, stats:[{ip:'192.168.1.1',general:{used:5,limit:200},exec:{used:0,limit:60},chat:{used:0,limit:30}}], enabled:true } },
      { method:'POST', path:'/vm/ratelimits', title:'修改速率限制 - 更新配置', desc:'修改速率限制参数', permission:'vm:ratelimits', auth:true,
        headers:{ 'Content-Type':'application/json', 'key':'your-api-key' },
        body:{ action:'update', config:{general:300,exec:100,chat:50,window:60000} },
        response:{ success:true, message:'速率限制配置已更新', config:{general:300,exec:100,chat:50,window:60000} } },
      { method:'POST', path:'/vm/ratelimits', title:'修改速率限制 - 清除IP记录', desc:'清除指定 IP 的限速记录', permission:'vm:ratelimits', auth:true,
        headers:{ 'Content-Type':'application/json', 'key':'your-api-key' },
        body:{ action:'clearIp', ip:'192.168.1.1' },
        response:{ success:true, message:'已清除 192.168.1.1 的限速记录' } },
      { method:'POST', path:'/vm/ratelimits', title:'修改速率限制 - 清除所有记录', desc:'清除所有 IP 的限速记录', permission:'vm:ratelimits', auth:true,
        headers:{ 'Content-Type':'application/json', 'key':'your-api-key' },
        body:{ action:'clearAll' },
        response:{ success:true, message:'已清除所有限速记录' } },
    ];
    return jsonResponse(res, 200, { success:true, docs });
  }

  // ---- 日志查看（无需认证） ----
  if (req.method === 'GET' && req.url.startsWith('/vm/logs') && !req.url.includes('/export')) {
    const urlObj = new URL(req.url, `http://${req.headers.host}`);
    const page = Math.max(1, parseInt(urlObj.searchParams.get('page')) || 1);
    const limit = Math.min(999999, Math.max(1, parseInt(urlObj.searchParams.get('limit')) || 2500));
    const action = urlObj.searchParams.get('action');
    const success = urlObj.searchParams.get('success');

    let logs = [...callLogs];
    if (action) logs = logs.filter(l => l.action === action);
    if (success === 'true') logs = logs.filter(l => l.success);
    if (success === 'false') logs = logs.filter(l => !l.success);

    const total = logs.length;
    const totalPages = Math.ceil(total / limit) || 1;
    const start = (page - 1) * limit;
    const pageLogs = logs.slice(start, Math.min(start + limit, total));

    return jsonResponse(res, 200, { success: true, total, page, limit, totalPages, logs: pageLogs });
  }

  // ---- 日志导出（需要 vm:logs:export 权限） ----
  if (req.method === 'POST' && req.url === '/vm/logs/export') {
    const auth = checkAuth(req, 'vm:logs:export');
    if (!auth.authenticated) return jsonResponse(res, 401, { success: false, message: auth.error });
    const data = JSON.stringify(callLogs, null, 2);
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Content-Disposition': `attachment; filename="vm-logs-${Date.now()}.json"`,
      'Server': 'nginx/1.22.1',
    });
    res.end(data);
    return;
  }

  // ---- 安全事件查看（需要 vm:security 权限） ----
  if (req.method === 'POST' && req.url === '/vm/security') {
    const auth = checkAuth(req, 'vm:security');
    if (!auth.authenticated) return jsonResponse(res, 401, { success: false, message: auth.error });
    return jsonResponse(res, 200, { success: true, events: securityEvents, total: securityEvents.length });
  }

  // ---- 清空安全事件（需要 vm:security:clear 权限） ----
  if (req.method === 'POST' && req.url === '/vm/security/clear') {
    const auth = checkAuth(req, 'vm:security:clear');
    if (!auth.authenticated) return jsonResponse(res, 401, { success: false, message: auth.error });
    const count = securityEvents.length;
    securityEvents = [];
    return jsonResponse(res, 200, { success: true, message: `已清空 ${count} 条安全事件` });
  }

  // ---- 系统信息（需要 vm:system 权限，返回 Linux 伪装信息） ----
  if (req.method === 'POST' && req.url === '/vm/system') {
    const auth = checkAuth(req, 'vm:system');
    if (!auth.authenticated) return jsonResponse(res, 401, { success: false, message: auth.error });
    return jsonResponse(res, 200, {
      success: true,
      system: {
        platform: LINUX_SYSTEM_INFO.platform,
        arch: LINUX_SYSTEM_INFO.arch,
        hostname: LINUX_SYSTEM_INFO.hostname,
        release: LINUX_SYSTEM_INFO.release,
        type: LINUX_SYSTEM_INFO.type,
        nodeVersion: LINUX_NODE_VERSION,
        cpus: LINUX_SYSTEM_INFO.cpus(),
        totalmem: LINUX_SYSTEM_INFO.totalmem(),
        freemem: LINUX_SYSTEM_INFO.freemem(),
        loadavg: LINUX_SYSTEM_INFO.loadavg(),
        uptime: LINUX_SYSTEM_INFO.uptime(),
        userInfo: LINUX_SYSTEM_INFO.userInfo(),
      },
    });
  }

// ---- 性能指标（需要 vm:metrics 权限） ----
if (req.method === 'POST' && req.url === '/vm/metrics') {
const auth = checkAuth(req, 'vm:metrics');
if (!auth.authenticated) return jsonResponse(res, 401, { success: false, message: auth.error });
const m = process.memoryUsage();
const storage = checkStorageLimit();
// Worker 池内存（聚合所有 Worker）
const wm = getVmWorkerMemory();
// 使用 RSS（真实物理内存）作为主指标，修复百分比计算（MB÷MB 而非 MB÷字节）
const memUsedMB = wm ? wm.rss : Math.round(m.rss/1024/1024);
const memPercent = Math.round(memUsedMB / vmConfig.memoryMB * 100);
const heapUsedMB = wm ? wm.heapUsed : Math.round(m.heapUsed/1024/1024);
const lastPong = getVmWorkerLastPong();
const heartbeatAge = lastPong > 0 ? Math.round((Date.now() - lastPong) / 1000) : null;
const activeWorkers = getActiveWorkerCount();
const busyWorkers = vmWorkerPool.filter(w => w && w.busy).length;
// 每个 Worker 的详细信息
const workerDetails = vmWorkerPool.filter(w => w && w.process).map(w => ({
  id: w.id, busy: w.busy, ready: w.ready, restarting: w.restarting,
  memory: w.memory, lastPongAge: w.lastPong > 0 ? Math.round((Date.now() - w.lastPong) / 1000) : null,
}));
return jsonResponse(res, 200, {
success: true,
metrics: {
// 主服务器进程内存
memory: { rss: Math.round(m.rss/1024/1024), heapTotal: Math.round(m.heapTotal/1024/1024), heapUsed: Math.round(m.heapUsed/1024/1024), external: Math.round(m.external/1024/1024) },
uptime: Math.floor(process.uptime()),
vmActive,
vmWorkerRestarting: getVmWorkerRestarting(),
vmWorkerBusy: getVmWorkerBusy(),
cpuUsage: process.cpuUsage ? process.cpuUsage() : null,
pid: process.pid,
logsCount: callLogs.length,
securityEvents: securityEvents.length,
rateLimitBuckets: rateLimitBuckets.size,
// Worker 池信息
workerPool: {
  active: activeWorkers,
  busy: busyWorkers,
  max: vmConfig.maxWorkers || 1,
  memoryPerWorker: getMemoryPerWorker(),
  workers: workerDetails,
},
// Worker 进程内存（聚合）
workerMemory: wm,
workerHeartbeat: {
lastPongAge: heartbeatAge,
hungCount: getVmWorkerHungCount(),
healthy: heartbeatAge !== null && heartbeatAge < 10,
},
// 资源配置与使用量（基于 Worker 池内存）
vmConfig: { memoryMB: vmConfig.memoryMB, storageMB: vmConfig.storageMB, maxWorkers: vmConfig.maxWorkers },
resourceUsage: {
memoryUsedMB: memUsedMB,
memoryLimitMB: vmConfig.memoryMB,
memoryPercent: memPercent,
memoryExceeded: memUsedMB > vmConfig.memoryMB,
heapUsedMB: heapUsedMB,
rssUsedMB: memUsedMB,
storageUsedMB: Math.round(storage.used/1024/1024 * 100) / 100,
storageLimitMB: vmConfig.storageMB,
storagePercent: Math.round(storage.used / (vmConfig.storageMB * 1024 * 1024) * 100),
storageExceeded: storage.exceeded,
},
},
});
}

  // ---- VM 资源配置（获取 & 修改，需要 vm:config 权限） ----
  if (req.method === 'POST' && req.url === '/vm/config') {
    const auth = checkAuth(req, 'vm:config');
    if (!auth.authenticated) return jsonResponse(res, 401, { success: false, message: auth.error });
    try {
      const body = await parseBody(req);
      if (body.memoryMB !== undefined || body.storageMB !== undefined || body.maxWorkers !== undefined) {
        let changed = false;
        if (body.memoryMB !== undefined) {
          const val = parseInt(body.memoryMB);
          if (!Number.isInteger(val) || val < 1) return jsonResponse(res, 400, { success: false, message: 'memoryMB 须为正整数' });
          vmConfig.memoryMB = val;
          changed = true;
        }
        if (body.storageMB !== undefined) {
          const val = parseInt(body.storageMB);
          if (!Number.isInteger(val) || val < 1) return jsonResponse(res, 400, { success: false, message: 'storageMB 须为正整数' });
          vmConfig.storageMB = val;
          changed = true;
        }
        if (body.maxWorkers !== undefined) {
          const val = parseInt(body.maxWorkers);
          if (!Number.isInteger(val) || val < 1) return jsonResponse(res, 400, { success: false, message: 'maxWorkers 须为正整数' });
          vmConfig.maxWorkers = val;
          changed = true;
        }
        if (changed) {
          saveVMConfig();
          recordLog('修改VM配置', { memoryMB: vmConfig.memoryMB, storageMB: vmConfig.storageMB, maxWorkers: vmConfig.maxWorkers }, true, undefined, { ip: clientIP, userAgent, key: auth.key, role: auth.role });
          pushDashboardUpdate();
          return jsonResponse(res, 200, { success: true, message: '配置已更新', config: vmConfig });
        }
      }
      // 无更新参数则返回当前配置
      const storage = checkStorageLimit();
      return jsonResponse(res, 200, {
        success: true,
        config: vmConfig,
        memoryPerWorker: getMemoryPerWorker(),
        activeWorkers: getActiveWorkerCount(),
        usage: {
          storageUsedMB: Math.round(storage.used/1024/1024 * 100) / 100,
          storagePercent: Math.round(storage.used / (vmConfig.storageMB * 1024 * 1024) * 100),
        },
      });
    } catch (e) {
      return jsonResponse(res, 400, { success: false, message: '请求格式错误: ' + e.message });
    }
  }

  // ---- 环境变量（需要 vm:env 权限，返回 Linux 伪装环境） ----
  if (req.method === 'POST' && req.url === '/vm/env') {
    const auth = checkAuth(req, 'vm:env');
    if (!auth.authenticated) return jsonResponse(res, 401, { success: false, message: auth.error });
    return jsonResponse(res, 200, { success: true, env: LINUX_FAKE_ENV });
  }

  // ============ 权限管理接口 ============
  if (req.method === 'POST' && req.url === '/vm/permissions') {
    const auth = checkAuth(req, 'vm:permissions');
    if (!auth.authenticated) return jsonResponse(res, 401, { success: false, message: auth.error });
    try {
      const body = await parseBody(req);
      const { action: permAction } = body || {};
      if (!permAction) {
        // 无 action 则返回当前权限配置
        return jsonResponse(res, 200, { success: true, roles: permissionsConfig.roles, endpoints: permissionsConfig.endpoints, roleDefinitions: ROLE_DEFINITIONS, apiPermissions: API_PERMISSIONS });
      }
      if (permAction === 'addKey') {
        const { key: newKey } = body;
        if (!newKey) return jsonResponse(res, 400, { success: false, message: '缺少 key 参数' });
        if (findRoleByKey(newKey)) return jsonResponse(res, 409, { success: false, message: 'key 已存在' });
        permissionsConfig.roles.admin.keys.push(newKey); savePermissions();
        recordLog('权限管理', { action: 'addKey' }, true, undefined, { ip: clientIP, userAgent, key: auth.key, role: auth.role });
        return jsonResponse(res, 200, { success: true, message: '管理员密钥已添加' });
      } else if (permAction === 'removeKey') {
        const { key: removeKey } = body;
        const idx = permissionsConfig.roles.admin.keys.indexOf(removeKey);
        if (idx === -1) return jsonResponse(res, 404, { success: false, message: '该 key 不存在' });
        if (permissionsConfig.roles.admin.keys.length <= 1) return jsonResponse(res, 403, { success: false, message: '至少保留一个密钥' });
        permissionsConfig.roles.admin.keys.splice(idx, 1); savePermissions();
        recordLog('权限管理', { action: 'removeKey' }, true, undefined, { ip: clientIP, userAgent, key: auth.key, role: auth.role });
        return jsonResponse(res, 200, { success: true, message: '密钥已移除' });
      } else if (permAction === 'reset') {
        initDefaultPermissions(); savePermissions();
        recordLog('权限管理', { action: 'reset' }, true, undefined, { ip: clientIP, userAgent, key: auth.key, role: auth.role });
        return jsonResponse(res, 200, { success: true, message: '权限已重置' });
      }
      return jsonResponse(res, 400, { success: false, message: '未知操作' });
    } catch (err) { return jsonResponse(res, 500, { success: false, message: err.message }); }
  }

  // ============ 接口状态管理 ============
  if (req.method === 'POST' && req.url === '/vm/endpoints') {
    const auth = checkAuth(req, 'vm:endpoints');
    if (!auth.authenticated) return jsonResponse(res, 401, { success: false, message: auth.error });
    try {
      const body = await parseBody(req);
      const { key: ek, enabled } = body || {};
      if (ek === undefined) {
        // 无 key 则返回当前接口列表
        const list = Object.entries(API_PERMISSIONS).map(([k, d]) => ({ key: k, label: d.label, category: d.category, enabled: isEndpointEnabled(k) }));
        return jsonResponse(res, 200, { success: true, endpoints: list, settings: { chatRequireVM: permissionsConfig.endpoints.chatRequireVM, rateLimitEnabled: permissionsConfig.endpoints.rateLimitEnabled } });
      }
      if (typeof enabled !== 'boolean') return jsonResponse(res, 400, { success: false, message: 'enabled 应为 boolean' });
      if (ek === 'chatRequireVM' || ek === 'rateLimitEnabled') {
        permissionsConfig.endpoints[ek] = enabled; savePermissions();
        recordLog('接口状态管理', { key: ek, enabled }, true, undefined, { ip: clientIP, userAgent, key: auth.key, role: auth.role });
        return jsonResponse(res, 200, { success: true, message: `${ek} 已${enabled?'开启':'关闭'}` });
      }
      if (!(ek in API_PERMISSIONS)) return jsonResponse(res, 400, { success: false, message: `无效接口: ${ek}` });
      if (!enabled && (ek === 'vm:permissions' || ek === 'vm:endpoints')) return jsonResponse(res, 403, { success: false, message: '不能禁用管理接口' });
      permissionsConfig.endpoints[ek] = enabled; savePermissions();
      recordLog('接口状态管理', { key: ek, enabled, label: API_PERMISSIONS[ek].label }, true, undefined, { ip: clientIP, userAgent, key: auth.key, role: auth.role });
      return jsonResponse(res, 200, { success: true, message: `接口「${API_PERMISSIONS[ek].label}」已${enabled?'启用':'禁用'}` });
    } catch (err) { return jsonResponse(res, 500, { success: false, message: err.message }); }
  }

  // ============ 速率限制管理 ============
  if (req.method === 'POST' && req.url === '/vm/ratelimits') {
    const auth = checkAuth(req, 'vm:ratelimits');
    if (!auth.authenticated) return jsonResponse(res, 401, { success: false, message: auth.error });
    try {
      const body = await parseBody(req);
      const { action: rlAction } = body || {};
      if (!rlAction) {
        // 无 action 则返回当前速率限制配置
        return jsonResponse(res, 200, { success:true, config:rateLimitConfig, stats:getRateLimitStats(), enabled: permissionsConfig.endpoints.rateLimitEnabled !== false });
      }
      if (rlAction === 'update') {
        const { config: newConfig } = body;
        if (newConfig) {
          if (typeof newConfig.general === 'number' && newConfig.general > 0) rateLimitConfig.general = newConfig.general;
          if (typeof newConfig.exec === 'number' && newConfig.exec > 0) rateLimitConfig.exec = newConfig.exec;
          if (typeof newConfig.chat === 'number' && newConfig.chat > 0) rateLimitConfig.chat = newConfig.chat;
          if (typeof newConfig.window === 'number' && newConfig.window >= 1000) rateLimitConfig.window = newConfig.window;
          saveRateLimitConfig();
        }
        recordLog('速率限制管理', { action:'update', config:rateLimitConfig }, true, undefined, { ip:clientIP, userAgent, key:auth.key, role:auth.role });
        return jsonResponse(res, 200, { success:true, message:'速率限制配置已更新', config:rateLimitConfig });
      } else if (rlAction === 'clearIp') {
        const { ip: clearIp } = body;
        if (clearIp && rateLimitBuckets.has(clearIp)) { rateLimitBuckets.delete(clearIp); }
        recordLog('速率限制管理', { action:'clearIp', ip:clearIp }, true, undefined, { ip:clientIP, userAgent, key:auth.key, role:auth.role });
        return jsonResponse(res, 200, { success:true, message:`已清除 ${clearIp} 的限速记录` });
      } else if (rlAction === 'clearAll') {
        rateLimitBuckets.clear();
        recordLog('速率限制管理', { action:'clearAll' }, true, undefined, { ip:clientIP, userAgent, key:auth.key, role:auth.role });
        return jsonResponse(res, 200, { success:true, message:'已清除所有限速记录' });
      }
      return jsonResponse(res, 400, { success:false, message:'未知操作' });
    } catch (err) { return jsonResponse(res, 500, { success:false, message:err.message }); }
  }

  // ============ 角色管理 ============
  if (req.method === 'POST' && req.url === '/vm/roles') {
    const auth = checkAuth(req, 'vm:roles');
    if (!auth.authenticated) return jsonResponse(res, 401, { success:false, message:auth.error });
    try {
      const body = await parseBody(req);
      const { action: roleAction } = body || {};
      if (!roleAction) {
        // 无 action 则返回当前角色配置
        return jsonResponse(res, 200, { success:true, roles:permissionsConfig.roles, roleDefinitions:ROLE_DEFINITIONS, apiPermissions:API_PERMISSIONS });
      }
      if (roleAction === 'createRole') {
        const { roleName, label, description } = body;
        if (!roleName) return jsonResponse(res, 400, { success:false, message:'缺少 roleName' });
        if (permissionsConfig.roles[roleName]) return jsonResponse(res, 409, { success:false, message:'角色已存在' });
        permissionsConfig.roles[roleName] = { keys:[], permissions:[], label, description };
        savePermissions();
        recordLog('角色管理', { action:'createRole', roleName }, true, undefined, { ip:clientIP, userAgent, key:auth.key, role:auth.role });
        return jsonResponse(res, 200, { success:true, message:`角色 ${roleName} 已创建` });
      } else if (roleAction === 'deleteRole') {
        const { roleName: delRole } = body;
        if (delRole === 'admin') return jsonResponse(res, 403, { success:false, message:'不能删除管理员角色' });
        if (!permissionsConfig.roles[delRole]) return jsonResponse(res, 404, { success:false, message:'角色不存在' });
        delete permissionsConfig.roles[delRole];
        savePermissions();
        recordLog('角色管理', { action:'deleteRole', roleName:delRole }, true, undefined, { ip:clientIP, userAgent, key:auth.key, role:auth.role });
        return jsonResponse(res, 200, { success:true, message:`角色 ${delRole} 已删除` });
      } else if (roleAction === 'updatePermissions') {
        const { roleName: upRole, permissions } = body;
        if (!permissionsConfig.roles[upRole]) return jsonResponse(res, 404, { success:false, message:'角色不存在' });
        if (!Array.isArray(permissions)) return jsonResponse(res, 400, { success:false, message:'permissions 应为数组' });
        // 验证权限值合法
        const validPerms = permissions.filter(p => API_PERMISSIONS[p]);
        permissionsConfig.roles[upRole].permissions = validPerms;
        savePermissions();
        recordLog('角色管理', { action:'updatePermissions', roleName:upRole, count:validPerms.length }, true, undefined, { ip:clientIP, userAgent, key:auth.key, role:auth.role });
        return jsonResponse(res, 200, { success:true, message:`角色 ${upRole} 权限已更新 (${validPerms.length} 项)` });
      } else if (roleAction === 'assignKey') {
        const { roleName: assignRole, key: assignKey } = body;
        if (!assignKey) return jsonResponse(res, 400, { success:false, message:'缺少 key' });
        if (!permissionsConfig.roles[assignRole]) return jsonResponse(res, 404, { success:false, message:'角色不存在' });
        // 检查 key 是否已在其他角色
        const existing = findRoleByKey(assignKey);
        if (existing) return jsonResponse(res, 409, { success:false, message:`密钥已分配到角色: ${existing.role}` });
        permissionsConfig.roles[assignRole].keys.push(assignKey);
        savePermissions();
        recordLog('角色管理', { action:'assignKey', roleName:assignRole }, true, undefined, { ip:clientIP, userAgent, key:auth.key, role:auth.role });
        return jsonResponse(res, 200, { success:true, message:`密钥已分配到角色: ${assignRole}` });
      } else if (roleAction === 'removeKey') {
        const { roleName: remRole, key: remKey } = body;
        if (!permissionsConfig.roles[remRole]) return jsonResponse(res, 404, { success:false, message:'角色不存在' });
        const roleData = permissionsConfig.roles[remRole];
        if (remRole === 'admin' && roleData.keys.length <= 1) return jsonResponse(res, 403, { success:false, message:'管理员至少保留一个密钥' });
        const idx = roleData.keys.indexOf(remKey);
        if (idx === -1) return jsonResponse(res, 404, { success:false, message:'该密钥不在此角色中' });
        roleData.keys.splice(idx, 1);
        savePermissions();
        recordLog('角色管理', { action:'removeKey', roleName:remRole }, true, undefined, { ip:clientIP, userAgent, key:auth.key, role:auth.role });
        return jsonResponse(res, 200, { success:true, message:'密钥已从角色中移除' });
      }
      return jsonResponse(res, 400, { success:false, message:'未知操作' });
    } catch (err) { return jsonResponse(res, 500, { success:false, message:err.message }); }
  }

  // ---- 删除/清空日志 ----
  if (req.method === 'POST' && req.url.startsWith('/vm/logs/') && req.url !== '/vm/logs/clear' && req.url !== '/vm/logs/export') {
    const auth = checkAuth(req, 'vm:logs:delete');
    if (!auth.authenticated) return jsonResponse(res, 401, { success: false, message: auth.error });
    const id = parseInt(req.url.split('/').pop());
    const idx = callLogs.findIndex(l => l.id === id);
    if (idx === -1) return jsonResponse(res, 404, { success: false, message: '日志不存在' });
    callLogs.splice(idx, 1); flushCallLogs();
    return jsonResponse(res, 200, { success: true, message: '日志已删除' });
  }
  if (req.method === 'POST' && req.url === '/vm/logs/clear') {
    const auth = checkAuth(req, 'vm:logs:clear');
    if (!auth.authenticated) return jsonResponse(res, 401, { success: false, message: auth.error });
    const count = callLogs.length; callLogs = []; flushCallLogs();
    return jsonResponse(res, 200, { success: true, message: `已清空 ${count} 条日志` });
  }

  // ---- 文件管理：获取文件列表（无需认证） ----
  if (req.method === 'GET' && req.url === '/vm/files') {
    try {
      const files = [];
      let totalSize = 0;
      function walkDir(dir, relativeTo) {
        if (!fs.existsSync(dir)) return;
        const entries = fs.readdirSync(dir, { withFileTypes: true });
        for (const entry of entries) {
          const fullPath = path.join(dir, entry.name);
          const relPath = path.relative(relativeTo, fullPath);
          if (entry.isDirectory()) {
            walkDir(fullPath, relativeTo);
          } else {
            try {
              const stat = fs.statSync(fullPath);
              files.push({
                name: entry.name,
                path: relPath,
                size: stat.size,
                isDir: false,
                modified: stat.mtime.toISOString().replace('T', ' ').substring(0, 19),
              });
              totalSize += stat.size;
            } catch {}
          }
        }
      }
      walkDir(WORKSPACE_DIR, WORKSPACE_DIR);
      // 按路径排序
      files.sort((a, b) => a.path.localeCompare(b.path));
      return jsonResponse(res, 200, { success: true, files, total: files.length, totalSize });
    } catch (e) {
      return jsonResponse(res, 500, { success: false, message: '读取文件列表失败: ' + e.message });
    }
  }

  // ---- 文件管理：删除指定文件 ----
  if (req.method === 'POST' && req.url.startsWith('/vm/files/') && req.url !== '/vm/files' && req.url !== '/vm/files/clear') {
    const auth = checkAuth(req, 'vm:files');
    if (!auth.authenticated) return jsonResponse(res, 401, { success: false, message: auth.error });
    try {
      // 提取文件路径：/vm/files/some/path.txt -> some/path.txt
      let filePath = decodeURIComponent(req.url.substring('/vm/files/'.length));
      // 安全检查：防止路径遍历
      const resolvedPath = path.resolve(WORKSPACE_DIR, filePath);
      if (!resolvedPath.startsWith(WORKSPACE_DIR)) {
        return jsonResponse(res, 403, { success: false, message: '路径越界：不允许访问工作空间外的文件' });
      }
      if (!fs.existsSync(resolvedPath)) {
        return jsonResponse(res, 404, { success: false, message: '文件不存在: ' + filePath });
      }
      const stat = fs.statSync(resolvedPath);
      const wasDir = stat.isDirectory();
      const freedBytes = wasDir ? getWorkspaceSize() : stat.size;
      if (wasDir) {
        fs.rmSync(resolvedPath, { recursive: true, force: true });
      } else {
        fs.unlinkSync(resolvedPath);
      }
      recordLog('文件管理', { action: 'delete', path: filePath, isDir: wasDir }, true, undefined, { ip: clientIP, userAgent, key: auth.key, role: auth.role });
      return jsonResponse(res, 200, { success: true, message: `已删除 ${wasDir ? '目录' : '文件'}: ${filePath}`, deletedPath: filePath, wasDir });
    } catch (e) {
      return jsonResponse(res, 500, { success: false, message: '删除失败: ' + e.message });
    }
  }

  // ---- 文件管理：清空全部文件 ----
  if (req.method === 'POST' && req.url === '/vm/files/clear') {
    const auth = checkAuth(req, 'vm:files');
    if (!auth.authenticated) return jsonResponse(res, 401, { success: false, message: auth.error });
    try {
      let deletedCount = 0;
      let freedBytes = 0;
      if (fs.existsSync(WORKSPACE_DIR)) {
        const entries = fs.readdirSync(WORKSPACE_DIR, { withFileTypes: true });
        for (const entry of entries) {
          const fullPath = path.join(WORKSPACE_DIR, entry.name);
          try {
            if (entry.isDirectory()) {
              const before = getWorkspaceSize();
              fs.rmSync(fullPath, { recursive: true, force: true });
              freedBytes += before - getWorkspaceSize();
            } else {
              const stat = fs.statSync(fullPath);
              freedBytes += stat.size;
              fs.unlinkSync(fullPath);
            }
            deletedCount++;
          } catch {}
        }
      }
      recordLog('文件管理', { action: 'clearAll', deletedCount, freedBytes }, true, undefined, { ip: clientIP, userAgent, key: auth.key, role: auth.role });
      return jsonResponse(res, 200, { success: true, message: `已清空 ${deletedCount} 个项目`, deletedCount, freedBytes });
    } catch (e) {
      return jsonResponse(res, 500, { success: false, message: '清空失败: ' + e.message });
    }
  }

  // ============ 需要认证的路由 ============
  const generalAuth = checkAuth(req);
  if (!generalAuth.authenticated) return jsonResponse(res, 401, { success: false, message: generalAuth.error });

  // 通用速率限制
  const rl = checkRateLimit(clientIP);
  if (!rl.allowed) {
    recordSecurityEvent('rate_limit', { ip: clientIP, type: 'general', retryAfter: rl.retryAfter });
    return jsonResponse(res, 429, { success: false, message: `请求过于频繁，请 ${rl.retryAfter} 秒后重试` }, { 'Retry-After': String(rl.retryAfter) });
  }

  try {
    // ---- 创建虚拟机 ----
    if (req.method === 'POST' && req.url === '/vm') {
      const auth = checkAuth(req, 'vm:create');
      if (!auth.authenticated) return jsonResponse(res, 403, { success: false, message: auth.error });
      const body = await parseBody(req);
      if (body.zhixing !== 'chuangjian') return jsonResponse(res, 400, { success: false, message: '无效指令，body 应为 {"zhixing":"chuangjian"}' });
const vmOptions = {};
if (body.memoryMB) vmOptions.memoryMB = body.memoryMB;
if (body.storageMB) vmOptions.storageMB = body.storageMB;
if (body.maxWorkers) vmOptions.maxWorkers = body.maxWorkers;
const result = await createVM(vmOptions);
recordLog('创建虚拟机', { zhixing: body.zhixing, memoryMB: vmConfig.memoryMB, storageMB: vmConfig.storageMB, maxWorkers: vmConfig.maxWorkers }, result.success, result.success ? undefined : result.message, { ip: clientIP, userAgent, key: auth.key, role: auth.role });
      pushDashboardUpdate();
      return jsonResponse(res, result.success ? 200 : 409, result);
    }

    // ---- 执行代码 ----
    if (req.method === 'POST' && req.url === '/vm/exec') {
      const auth = checkAuth(req, 'vm:exec');
      if (!auth.authenticated) return jsonResponse(res, 403, { success: false, message: auth.error });
      const execRL = checkRateLimit(clientIP, 'exec');
      if (!execRL.allowed) {
        recordSecurityEvent('rate_limit', { ip: clientIP, type: 'exec', retryAfter: execRL.retryAfter });
        return jsonResponse(res, 429, { success: false, message: `执行频率过高，请 ${execRL.retryAfter} 秒后重试` }, { 'Retry-After': String(execRL.retryAfter) });
      }
      const body = await parseBody(req);
      if (!body.zhixing || body.zhixing === 'chuangjian') return jsonResponse(res, 400, { success: false, message: '请传入代码: {"zhixing":"你的代码"}' });
      if (body.zhixing.length > MAX_CODE_SIZE) return jsonResponse(res, 413, { success: false, message: `代码过大，最大 ${MAX_CODE_SIZE} 字节` });
      const result = await executeInVM(body.zhixing, { ip: clientIP, userAgent, key: auth.key, role: auth.role });
      pushDashboardUpdate();
      return jsonResponse(res, result.success ? 200 : 400, result);
    }

// ---- 强制结束所有 Worker 进程（不销毁虚拟机，不自动重启） ----
if (req.method === 'POST' && req.url === '/vm/kill') {
const auth = checkAuth(req, 'vm:kill');
if (!auth.authenticated) return jsonResponse(res, 403, { success: false, message: auth.error });
if (!vmActive || vmWorkerPool.length === 0) return jsonResponse(res, 200, { success: true, message: '当前无活跃进程' });
let killed = 0;
// 先标记所有 Worker 为 restarting，阻止 exit handler 自动重启
for (const w of vmWorkerPool) {
if (!w) continue;
w.restarting = true;
}
// 然后逐个终止
for (const w of vmWorkerPool) {
if (!w) continue;
stopWorkerHeartbeat(w);
stopWorkerMemMonitor(w);
w.busy = false;
w.memory = null;
if (w.process) {
try { w.process.kill('SIGKILL'); killed++; } catch {}
w.process = null;
}
}
recordLog('强制结束进程', { killed }, true, undefined, { ip: clientIP, userAgent, key: auth.key, role: auth.role });
pushDashboardUpdate();
return jsonResponse(res, 200, { success: true, message: `已强制结束 ${killed} 个 Worker 进程（不自动重启，可使用「重启所有进程」恢复）` });
    }

    // ---- 重启所有 Worker 进程（不销毁虚拟机） ----
    if (req.method === 'POST' && req.url === '/vm/restart') {
      const auth = checkAuth(req, 'vm:kill');
      if (!auth.authenticated) return jsonResponse(res, 403, { success: false, message: auth.error });
      if (!vmActive || vmWorkerPool.length === 0) return jsonResponse(res, 200, { success: true, message: '当前无活跃进程' });
      let restarted = 0;
      for (const w of vmWorkerPool) {
        if (!w) continue;
        w.restarting = true;
        stopWorkerHeartbeat(w);
        stopWorkerMemMonitor(w);
        w.busy = false;
        w.memory = null;
        if (w.process) { try { w.process.kill('SIGKILL'); } catch {} w.process = null; }
      }
      recordLog('重启所有进程', { count: vmWorkerPool.length }, true, undefined, { ip: clientIP, userAgent, key: auth.key, role: auth.role });
      pushDashboardUpdate();
      setTimeout(async () => {
        for (const w of vmWorkerPool) {
          if (!w) continue;
          try { const r = await spawnWorker(w.id); if (r.success) restarted++; } catch {}
          w.restarting = false;
        }
        pushDashboardUpdate();
      }, 500);
      return jsonResponse(res, 200, { success: true, message: `正在重启 ${vmWorkerPool.length} 个 Worker 进程...` });
    }

    // ---- 销毁虚拟机 ----
    // 幂等设计：无论 VM 是否存在，都执行清理并返回成功
    // 这样 "退出" 后再 "销毁" 不会报错
    if (req.method === 'POST' && req.url === '/vm/destroy') {
      const auth = checkAuth(req, 'vm:destroy');
      if (!auth.authenticated) return jsonResponse(res, 403, { success: false, message: auth.error });
      const wasActive = vmActive;
      // 无论 VM 是否活跃，都执行 destroyVM() 进行防御性清理
      // destroyVM() 内部会安全处理 worker 为 null 的情况
      destroyVM();
      recordLog('销毁虚拟机', {}, true, undefined, { ip: clientIP, userAgent, key: auth.key, role: auth.role });
      pushDashboardUpdate();
      return jsonResponse(res, 200, { success: true, message: wasActive ? '虚拟机已销毁' : '虚拟机已销毁（此前已不存在）' });
    }

    // ---- 文件系统操作 ----
    if (req.method === 'POST' && req.url === '/vm/fs') {
      const auth = checkAuth(req, 'vm:fs');
      if (!auth.authenticated) return jsonResponse(res, 403, { success: false, message: auth.error });
      const body = await parseBody(req);
      const { action, path: fpath, data, encoding } = body;
      try {
        let result;
        const sfs = createSandboxFS();
        switch (action) {
          case 'read': result = { success: true, content: sfs.readFile(fpath, encoding) }; break;
          case 'write': sfs.writeFile(fpath, data, encoding); result = { success: true, message: '文件已写入' }; break;
          case 'append': sfs.appendFile(fpath, data); result = { success: true, message: '内容已追加' }; break;
          case 'delete': sfs.unlink(fpath); result = { success: true, message: '文件已删除' }; break;
          case 'mkdir': sfs.mkdir(fpath); result = { success: true, message: '目录已创建' }; break;
          case 'rmdir': sfs.rmdir(fpath); result = { success: true, message: '目录已删除' }; break;
          case 'exists': result = { success: true, exists: sfs.exists(fpath) }; break;
          case 'stat': result = { success: true, stat: sfs.stat(fpath) }; break;
          case 'readdir': result = { success: true, entries: sfs.readdir(fpath) }; break;
          case 'rename': sfs.rename(fpath, body.newPath); result = { success: true, message: '已重命名' }; break;
          case 'copy': sfs.copyFile(fpath, body.dest); result = { success: true, message: '已复制' }; break;
          default: result = { success: false, message: `未知操作: ${action}` };
        }
        recordLog('文件系统', { action, path: fpath }, result.success, result.success ? undefined : result.message, { ip: clientIP, userAgent, key: auth.key, role: auth.role });
        return jsonResponse(res, result.success ? 200 : 400, result);
      } catch (err) {
        recordLog('文件系统', { action, path: fpath }, false, err.message, { ip: clientIP, userAgent, key: auth.key, role: auth.role });
        return jsonResponse(res, 500, { success: false, message: err.message });
      }
    }

    // ---- 加密操作 ----
    if (req.method === 'POST' && req.url === '/vm/crypto') {
      const auth = checkAuth(req, 'vm:crypto');
      if (!auth.authenticated) return jsonResponse(res, 403, { success: false, message: auth.error });
      const body = await parseBody(req);
      const { action, data, algorithm, key, text, encrypted } = body;
      try {
        const sc = createSandboxCrypto();
        let result;
        switch (action) {
          case 'hash': result = { success: true, hash: sc.createHash(algorithm || 'sha256').update(data).digest('hex') }; break;
          case 'hmac': result = { success: true, hmac: sc.createHmac(algorithm || 'sha256', key).update(data).digest('hex') }; break;
          case 'randomBytes': result = { success: true, bytes: sc.randomBytes(body.size || 16).toString('hex') }; break;
          case 'uuid': result = { success: true, uuid: sc.randomUUID() }; break;
          case 'base64Encode': result = { success: true, encoded: sc.base64Encode(text) }; break;
          case 'base64Decode': result = { success: true, decoded: sc.base64Decode(text) }; break;
          case 'encrypt': result = { success: true, encrypted: sc.encrypt(text, key) }; break;
          case 'decrypt': result = { success: true, decrypted: sc.decrypt(encrypted, key) }; break;
          case 'sha256': result = { success: true, hash: sc.sha256(data) }; break;
          case 'md5': result = { success: true, hash: sc.md5(data) }; break;
          default: result = { success: false, message: `未知操作: ${action}` };
        }
        recordLog('加密操作', { action, algorithm }, result.success, result.success ? undefined : result.message, { ip: clientIP, userAgent, key: auth.key, role: auth.role });
        return jsonResponse(res, result.success ? 200 : 400, result);
      } catch (err) {
        return jsonResponse(res, 500, { success: false, message: err.message });
      }
    }

    // ---- 浏览/搜索网页 ----
    if (req.method === 'POST' && req.url === '/vm/browse') {
      const auth = checkAuth(req, 'vm:browse');
      if (!auth.authenticated) return jsonResponse(res, 403, { success: false, message: auth.error });
      if (!vmActive) { recordLog('浏览网页', {}, false, '虚拟机未创建', { ip: clientIP, userAgent, key: auth.key, role: auth.role }); return jsonResponse(res, 403, { success: false, message: '虚拟机未创建' }); }
      const body = await parseBody(req);
      const { action, url, query, engine } = body;
      if (!action) return jsonResponse(res, 400, { success: false, message: '缺少 action 参数 (open/search)' });
      try {
        if (action === 'open') {
          if (!url) return jsonResponse(res, 400, { success: false, message: '缺少 url 参数' });
          const page = await fetchPage(url);
          const info = extractPageInfo(page.body, page.url);
          recordLog('浏览网页', { action: 'open', url, status: page.status, title: info.title }, true, undefined, { ip: clientIP, userAgent, key: auth.key, role: auth.role });
          return jsonResponse(res, 200, { success: true, message: '网页已打开', url: page.url, status: page.status, truncated: page.truncated || false, title: info.title, description: info.description, content: info.content, links: info.links.slice(0, 30), images: info.images.slice(0, 10) });
        } else if (action === 'search') {
          if (!query) return jsonResponse(res, 400, { success: false, message: '缺少 query 参数' });
          const se = engine || 'bing';
          const su = buildSearchUrl(query, se);
          const page = await fetchPage(su);
          let sr = extractSearchResults(page.body, page.url, se);
          if (sr.length === 0) { const pi = extractPageInfo(page.body, page.url); sr = pi.links.filter(l => l.text && l.href).slice(0, 10).map(l => ({ title: l.text, href: l.href, snippet: '' })); }
          const { filtered, removed } = filterAdsFromResults(sr, page.body);
          recordLog('搜索网页', { action: 'search', query, engine: se, totalResults: sr.length, adRemoved: removed.length, organicResults: filtered.length }, true, undefined, { ip: clientIP, userAgent, key: auth.key, role: auth.role });
          return jsonResponse(res, 200, { success: true, message: '搜索完成', query, engine: se, searchUrl: su, resultCount: filtered.length, adFiltered: removed.length, results: filtered });
        }
        return jsonResponse(res, 400, { success: false, message: `未知 action: ${action}` });
      } catch (err) {
        recordLog('浏览网页', { action }, false, err.message, { ip: clientIP, userAgent, key: auth.key, role: auth.role });
        return jsonResponse(res, 500, { success: false, message: `浏览失败: ${err.message}` });
      }
    }

    // ---- AI 对话中转 ----
    if (req.method === 'POST' && req.url === '/vm/chat') {
      const bearerToken = (req.headers['authorization'] || '').replace(/^Bearer\s+/i, '');
      const chatKey = bearerToken || req.headers['key'];
      const chatAuth = chatKey ? findRoleByKey(chatKey) : null;
      if (!chatAuth) return jsonResponse(res, 401, { success: false, message: '认证失败' });
      if (!isEndpointEnabled('vm:chat')) return jsonResponse(res, 403, { success: false, message: '接口已禁用' });
      if (!hasPermission(chatAuth.role, 'vm:chat')) return jsonResponse(res, 403, { success: false, message: '权限不足' });
      const chatRL = checkRateLimit(clientIP, 'chat');
      if (!chatRL.allowed) { recordSecurityEvent('rate_limit', { ip: clientIP, type: 'chat', retryAfter: chatRL.retryAfter }); return jsonResponse(res, 429, { success: false, message: `AI对话频率过高，请 ${chatRL.retryAfter} 秒后重试` }, { 'Retry-After': String(chatRL.retryAfter) }); }
      const chatRequireVM = permissionsConfig.endpoints.chatRequireVM !== false;
      if (chatRequireVM && (!vmActive || vmWorkerRestarting || !vmWorker)) return jsonResponse(res, 403, { success: false, message: vmWorkerRestarting ? '虚拟机正在重启中，请稍后再试' : '虚拟机未创建，请先创建虚拟机' });
      const body = await parseBody(req);
      if (!body.messages || !Array.isArray(body.messages) || body.messages.length === 0) return jsonResponse(res, 400, { success: false, message: '需要 messages 数组' });
      const upstreamBody = { model: body.model || CHAT_UPSTREAM_MODEL, messages: body.messages, stream: body.stream !== false };
      const isStream = upstreamBody.stream;
      const msgCount = upstreamBody.messages.length;
      const lastMsg = upstreamBody.messages[upstreamBody.messages.length - 1];
      recordLog('AI对话中转', { model: upstreamBody.model, stream: isStream, messageCount: msgCount, lastRole: lastMsg.role, lastContentLength: typeof lastMsg.content === 'string' ? lastMsg.content.length : 0 }, true, undefined, { ip: clientIP, userAgent, key: chatKey, role: chatAuth.role });
      try {
        const parsedUrl = new URL(CHAT_UPSTREAM_URL);
        const upstreamReq = https.request({ hostname: parsedUrl.hostname, port: 443, path: parsedUrl.pathname, method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': CHAT_UPSTREAM_AUTH }, timeout: CHAT_PROXY_TIMEOUT }, (upstreamRes) => {
          if (upstreamRes.statusCode !== 200) { let eb = ''; upstreamRes.on('data', c => eb += c); upstreamRes.on('end', () => { let em = `上游 HTTP ${upstreamRes.statusCode}`; try { const p = JSON.parse(eb); em += `: ${p.error?.message || p.message || eb.substring(0, 200)}`; } catch { em += `: ${eb.substring(0, 200)}`; } if (!res.headersSent) jsonResponse(res, 502, { success: false, message: em }); else res.end(); }); return; }
          if (isStream) {
            res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no', 'Server': 'nginx/1.22.1' });
            upstreamRes.on('data', c => res.write(c)); upstreamRes.on('end', () => res.end()); upstreamRes.on('error', () => { if (!res.writableEnded) res.end(); });
          } else {
            res.writeHead(200, { 'Content-Type': 'application/json', 'Server': 'nginx/1.22.1' }); let rb = ''; upstreamRes.on('data', c => rb += c); upstreamRes.on('end', () => res.end(rb)); upstreamRes.on('error', () => { if (!res.headersSent) jsonResponse(res, 502, { success: false, message: '上游错误' }); else res.end(); });
          }
        });
        upstreamReq.on('error', (err) => { if (!res.headersSent) jsonResponse(res, 502, { success: false, message: `上游请求失败: ${err.message}` }); else if (!res.writableEnded) res.end(); });
        upstreamReq.on('timeout', () => { upstreamReq.destroy(); if (!res.headersSent) jsonResponse(res, 504, { success: false, message: '上游超时' }); else if (!res.writableEnded) res.end(); });
        req.on('close', () => upstreamReq.destroy());
        upstreamReq.write(JSON.stringify(upstreamBody)); upstreamReq.end();
        return;
      } catch (err) { return jsonResponse(res, 500, { success: false, message: `内部错误: ${err.message}` }); }
    }

    // 404
    return jsonResponse(res, 404, { success: false, message: '未知路由' });
  } catch (err) {
    console.error('[服务器] 内部错误:', err.message);
    return jsonResponse(res, 500, { success: false, message: `服务器内部错误: ${err.message}` });
  }
});

// ============ 启动 ============

// 在服务器启动前硬化原型链，防止沙箱代码污染原型或通过 constructor 链逃逸
hardenPrototypes();

server.listen(PORT, () => {
  console.log('╔══════════════════════════════════════════════════════════╗');
  console.log('║     🖥️  NMT-Node.js虚拟机已启动                            ║');
  console.log('╠══════════════════════════════════════════════════════════╣');
  console.log(`║  🌐 地址: http://localhost:${PORT}                          ║`);
  console.log('║  🐧 环境: Linux 5.15.0-1063-aws (伪装模式)               ║');
  console.log('║                                                          ║');
  console.log('║  📡 接口列表:                                            ║');
  console.log('║    POST /vm            创建虚拟机                        ║');
  console.log('║    POST /vm/exec       执行代码 (增强沙箱)               ║');
  console.log('║    POST /vm/destroy    销毁虚拟机                        ║');
  console.log('║    POST /vm/browse     浏览/搜索网页 (广告过滤)          ║');
  console.log('║    POST /vm/chat       AI对话中转 (SSE流式)             ║');
  console.log('║    POST /vm/fs         文件系统操作 (沙箱隔离)          ║');
  console.log('║    POST /vm/crypto     加密操作 (哈希/AES/编码)        ║');
  console.log('║    POST /vm/system     系统信息 (Linux伪装)             ║');
  console.log('║    POST /vm/metrics    性能指标                          ║');
  console.log('║    POST /vm/env        环境变量 (Linux伪装)             ║');
  console.log('║    GET  /vm/status     虚拟机状态                        ║');
  console.log('║    GET  /vm/logs       调用日志 (支持过滤)              ║');
  console.log('║    POST /vm/logs/export 导出日志                         ║');
  console.log('║    POST /vm/security   安全事件                          ║');
console.log('║    POST /vm/security/clear 清空安全事件                    ║');
  console.log('║    GET  /vm/health     健康检查                          ║');
  console.log('║                                                          ║');
console.log('║  🛡️  安全特性:                                           ║');
console.log('║    · Linux 环境伪装 (platform/arch/env/stack)          ║');
console.log('║    · 速率限制 (200/min, exec 60/min, chat 30/min)      ║');
console.log('║    · 沙箱文件系统 (路径遍历+符号链接防护)               ║');
console.log('║    · 安全事件记录 (认证失败/限流/探测)                  ║');
console.log('║    · 堆栈跟踪清洗 (移除真实路径/node内部路径)          ║');
console.log('║    · 防 process.exit/kill/abort                        ║');
console.log('║    · 防 constructor 链逃逸 (Function.prototype拦截)    ║');
console.log('║    · 防原型链污染 (冻结所有内置原型)                    ║');
console.log('║    · 防信息泄露 (伪装PID/CPU/资源占用)                 ║');
  console.log('║                                                          ║');
  console.log('║  📋 日志上限: 50000条 · 沙箱权限: 增强                  ║');
  console.log('╚══════════════════════════════════════════════════════════╝');

  loadPermissions();
  loadCallLogs();
  loadRateLimitConfig();
  loadVMConfig();

  // ============ 启动时清理孤儿 Worker 进程 ============
  // 上一轮服务器如果被 SIGKILL 强制终止，Worker 子进程会变成孤儿进程（PPID=1）
  // 这里在启动时主动查找并清理这些残留进程，避免资源泄漏
  try {
    const { execSync } = require('child_process');
    const orphanPids = execSync('pgrep -f "vm-worker.js"', { encoding: 'utf-8' }).trim().split('\n').filter(Boolean);
    if (orphanPids.length > 0) {
      console.log(`[启动清理] 发现 ${orphanPids.length} 个残留 Worker 进程，正在清理...`);
      for (const pid of orphanPids) {
        try { process.kill(parseInt(pid), 'SIGKILL'); } catch {}
      }
      console.log('[启动清理] 残留 Worker 进程已清理');
    }
  } catch (e) {
    // pgrep 未找到进程时返回非零退出码，属于正常情况
    if (!e.message.includes('non-zero')) console.log('[启动清理] 无残留 Worker 进程');
  }

const savedState = readVMState();
if (savedState && savedState.vmActive) {
console.log('\n⚠️  检测到上次非正常退出，虚拟机正在恢复...');
createVM().then(result => {
  if (result.success) console.log('✅ 虚拟机已自动恢复！\n');
  else console.log('❌ 虚拟机恢复失败:', result.message, '\n');
});
}
});

// 优雅关闭：终止所有 Worker 子进程，避免产生孤儿进程
function gracefulShutdown(signal) {
  console.log(`\n[服务器] 收到 ${signal} 信号，正在优雅关闭...`);
  // 销毁虚拟机（终止所有 Worker 子进程）
  try { destroyVM(); } catch (e) { console.error('[服务器] 销毁虚拟机失败:', e.message); }
  flushCallLogs();
  clearVMState();
  process.exit(0);
}
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

// 防止未捕获异常导致进程崩溃
process.on('uncaughtException', (err) => {
  console.error('[服务器] 未捕获异常:', sanitizeStackTrace(err.message));
  console.error(err.stack ? sanitizeStackTrace(err.stack) : '');
});
process.on('unhandledRejection', (reason) => {
  console.error('[服务器] 未处理的 Promise 拒绝:', sanitizeStackTrace(String(reason)));
});
