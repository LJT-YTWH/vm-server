'use strict';

// ╔══════════════════════════════════════════════════════════════╗
// ║       VM Server 守护进程  v2.2 — 增强版                     ║
// ║  ▸ 服务器崩溃自动重启  ▸ 虚拟机自动恢复                     ║
// ║  ▸ 资源监控(CPU/内存)  ▸ 指数退避重启                       ║
// ║  ▸ 看门狗超时检测      ▸ 日志轮转                           ║
// ╚══════════════════════════════════════════════════════════════╝

const { spawn } = require('child_process');
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');

// ============ 配置 ============
const PORT = 3000;
const SERVER_SCRIPT = path.join(__dirname, 'server.js');
const STATE_FILE = path.join(__dirname, '.vm-state.json');
const PERMISSIONS_FILE = path.join(__dirname, '.vm-permissions.json');
const LOG_DIR = path.join(__dirname, 'logs');
const DAEMON_LOG_FILE = path.join(LOG_DIR, 'daemon.log');

const CHECK_INTERVAL = 3000;         // 健康检查间隔 3s
const RESTART_DELAY_BASE = 1000;     // 初始重启延迟 1s
const RESTART_DELAY_MAX = 30000;     // 最大重启延迟 30s
const RECOVER_MAX_RETRIES = 5;       // VM 恢复最大重试
const RECOVER_RETRY_DELAY = 2000;    // VM 恢复重试间隔
const WATCHDOG_CHECK_INTERVAL = 5000; // 看门狗检查间隔 5s
const MEMORY_THRESHOLD = 512;        // 内存阈值 512MB（超过则警告）
const HEALTH_FAIL_RESPONSE = 2;      // 响应异常连续次数阈值（从 3 降到 2）
const HEALTH_FAIL_CONNECT = 3;       // 连接失败连续次数阈值（从 5 降到 3）
const FORCE_KILL_DELAY = 2000;       // SIGTERM 后等待 2s 即 SIGKILL（从 5s 降到 2s）
const GRACEFUL_KILL_DELAY = 3000;    // 优雅关闭等待 3s 即 SIGKILL（从 5s 降到 3s）
const MAX_LOG_SIZE = 10 * 1024 * 1024; // 日志文件最大 10MB
const MAX_LOG_FILES = 5;             // 最多保留 5 个日志文件
const CRASH_REPORT_FILE = path.join(LOG_DIR, 'crash-reports.json');

const DEFAULT_AUTH_KEY = 'qwerty';

// ============ 日志目录初始化 ============
try { if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true }); } catch {}

// ============ 日志轮转 ============
function rotateLogFile(logFile) {
  try {
    if (!fs.existsSync(logFile)) return;
    const stats = fs.statSync(logFile);
    if (stats.size < MAX_LOG_SIZE) return;
    // 轮转: file.log.4 -> delete, file.log.3 -> .4, ..., file.log -> .1
    for (let i = MAX_LOG_FILES - 1; i >= 1; i--) {
      const old = `${logFile}.${i}`;
      const next = `${logFile}.${i + 1}`;
      if (fs.existsSync(old)) {
        if (i === MAX_LOG_FILES - 1) fs.unlinkSync(old);
        else fs.renameSync(old, next);
      }
    }
    fs.renameSync(logFile, `${logFile}.1`);
  } catch (e) {
    // 忽略轮转错误
  }
}

// ============ 守护进程日志（写入文件 + 控制台） ============
function log(msg) {
  const time = new Date().toLocaleString('zh-CN', { hour12: false });
  const line = `[守护进程 ${time}] ${msg}\n`;
  process.stdout.write(line);
  // 写入文件
  try {
    rotateLogFile(DAEMON_LOG_FILE);
    fs.appendFileSync(DAEMON_LOG_FILE, line, 'utf-8');
  } catch {}
}

// ============ 崩溃报告 ============
function saveCrashReport(type, detail) {
  try {
    let reports = [];
    if (fs.existsSync(CRASH_REPORT_FILE)) {
      reports = JSON.parse(fs.readFileSync(CRASH_REPORT_FILE, 'utf-8'));
    }
    reports.push({
      timestamp: Date.now(),
      time: new Date().toLocaleString('zh-CN', { hour12: false }),
      type,     // 'server_crash', 'vm_anomaly', 'watchdog_timeout', 'memory_overflow'
      detail,
      systemInfo: {
        platform: 'linux',  // 伪装
        uptime: Math.floor(process.uptime()) + 259200,
        memory: {
          rss: Math.round(process.memoryUsage().rss / 1024 / 1024),
          heapUsed: Math.round(process.memoryUsage().heapUsed / 1024 / 1024),
        },
      },
    });
    // 只保留最近 100 条崩溃报告
    if (reports.length > 100) reports = reports.slice(-100);
    fs.writeFileSync(CRASH_REPORT_FILE, JSON.stringify(reports, null, 2), 'utf-8');
  } catch (e) {
    log(`保存崩溃报告失败: ${e.message}`);
  }
}

// ============ 从权限配置文件中读取管理员密钥 ============
function getAdminKey() {
  try {
    if (fs.existsSync(PERMISSIONS_FILE)) {
      const data = JSON.parse(fs.readFileSync(PERMISSIONS_FILE, 'utf-8'));
      if (data.roles?.admin?.keys?.length > 0) {
        return data.roles.admin.keys[0];
      }
    }
  } catch {}
  return DEFAULT_AUTH_KEY;
}

const AUTH_KEY = getAdminKey();

// ============ 状态 ============
let serverProcess = null;
let isShuttingDown = false;
let restartCount = 0;
let isRecovering = false;
let recoverRetries = 0;
let lastHealthCheckTime = Date.now();
let lastServerOutputTime = Date.now();
let consecutiveHealthFailures = 0;
let serverStartTime = 0;
let currentRestartDelay = RESTART_DELAY_BASE;

// ============ 读取虚拟机状态文件 ============
function readVMStateFile() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      return JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8'));
    }
  } catch {}
  return null;
}

// ============ 虚拟机恢复 ============

function recoverVM(reason) {
  if (isRecovering) return;
  isRecovering = true;
  recoverRetries = 0;
  log(`⚠️  ${reason}，正在自动恢复虚拟机...`);
  saveCrashReport('vm_anomaly', { reason });
  doRecover();
}

function doRecover() {
  if (isShuttingDown) { isRecovering = false; return; }
  if (recoverRetries >= RECOVER_MAX_RETRIES) {
    log(`❌ 虚拟机恢复失败，已达到最大重试次数 (${RECOVER_MAX_RETRIES})`);
    try { fs.unlinkSync(STATE_FILE); } catch {}
    isRecovering = false;
    return;
  }

  recoverRetries++;
  log(`正在恢复虚拟机... (第 ${recoverRetries}/${RECOVER_MAX_RETRIES} 次)`);

  const postData = JSON.stringify({ zhixing: 'chuangjian' });
  const req = http.request({
    hostname: 'localhost', port: PORT, path: '/vm', method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(postData), 'key': AUTH_KEY },
    timeout: 5000,
  }, (res) => {
    let data = '';
    res.on('data', chunk => (data += chunk));
    res.on('end', () => {
      try {
        const result = JSON.parse(data);
        if (result.success) {
          log('✅ 虚拟机已自动恢复！');
          isRecovering = false;
          recoverRetries = 0;
        } else {
          log(`⚠️  虚拟机恢复失败: ${result.message}`);
          setTimeout(doRecover, RECOVER_RETRY_DELAY);
        }
      } catch {
        log('⚠️  虚拟机恢复响应解析失败，将重试...');
        setTimeout(doRecover, RECOVER_RETRY_DELAY);
      }
    });
  });

  req.on('error', (err) => {
    log(`⚠️  虚拟机恢复请求失败: ${err.message}，将重试...`);
    setTimeout(doRecover, RECOVER_RETRY_DELAY);
  });

  req.on('timeout', () => {
    log('⚠️  虚拟机恢复请求超时，将重试...');
    req.destroy();
    setTimeout(doRecover, RECOVER_RETRY_DELAY);
  });

  req.write(postData);
  req.end();
}

// ============ 启动服务器子进程 ============

function startServer() {
  if (isShuttingDown) return;

  log('正在启动服务器...');
  serverStartTime = Date.now();
  lastServerOutputTime = Date.now();
  consecutiveHealthFailures = 0;

  serverProcess = spawn('node', [SERVER_SCRIPT], {
    cwd: __dirname,
    stdio: 'pipe',
    env: {
      ...process.env,
      // 伪装环境变量
      PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
      HOME: '/home/vmuser',
      USER: 'vmuser',
      SHELL: '/bin/bash',
      LANG: 'en_US.UTF-8',
      HOSTNAME: 'ip-10-0-2-15',
    },
  });

  // 监控 stderr
  let stderrBuffer = '';
  serverProcess.stderr.on('data', (data) => {
    const text = data.toString();
    process.stderr.write(data);
    lastServerOutputTime = Date.now();

    if (text.includes('虚拟机执行异常') || text.includes('已标记为异常退出') || text.includes('[VM] 执行异常')
        || text.includes('[VM Worker]') || text.includes('Worker 挂死') || text.includes('心跳超时')) {
      log('⚠️  从服务器日志检测到 VM/Worker 异常！');
      recoverVM('从服务器日志检测到 VM/Worker 异常');
    }

    // 检测内存溢出
    if (text.includes('heap out of memory') || text.includes('JavaScript heap out of memory')
        || text.includes('内存危急') || text.includes('memory_critical') || text.includes('MEMORY_CRITICAL')) {
      log('⚠️  检测到内存溢出/内存危急！');
      saveCrashReport('memory_overflow', { stderr: text.substring(0, 500) });
    }

    // 检测未捕获异常
    if (text.includes('未捕获异常') || text.includes('uncaughtException') || text.includes('unhandledRejection')) {
      log('⚠️  检测到未捕获异常！');
      saveCrashReport('server_crash', { type: 'uncaughtException', stderr: text.substring(0, 500) });
    }
  });

  // 监控 stdout
  serverProcess.stdout.on('data', (data) => {
    const text = data.toString();
    process.stdout.write(data);
    lastServerOutputTime = Date.now();

    if (text.includes('虚拟机执行异常') || text.includes('已标记为异常退出') || text.includes('[VM] 执行异常')
        || text.includes('[VM Worker]') || text.includes('Worker 挂死') || text.includes('心跳超时')
        || text.includes('内存危急') || text.includes('memory_critical')) {
      log('⚠️  从服务器输出检测到 VM/Worker 异常！');
      recoverVM('从服务器输出检测到 VM/Worker 异常');
    }
  });

  // 监听子进程退出
  serverProcess.on('exit', (code, signal) => {
    if (isShuttingDown) {
      log('服务器已正常关闭，守护进程退出。');
      process.exit(0);
    }

    log(`⚠️  服务器异常退出！退出码: ${code}, 信号: ${signal}`);
    saveCrashReport('server_crash', { code, signal, uptime: Math.floor((Date.now() - serverStartTime) / 1000) });

    restartCount++;
    isRecovering = false;

    // 指数退避重启
    currentRestartDelay = Math.min(RESTART_DELAY_BASE * Math.pow(2, restartCount - 1), RESTART_DELAY_MAX);
    log(`将在 ${currentRestartDelay / 1000} 秒后自动重启...（第 ${restartCount} 次重启，指数退避）`);

    setTimeout(() => {
      startServer();
    }, currentRestartDelay);
  });

  serverProcess.on('error', (err) => {
    log(`启动服务器失败: ${err.message}`);
    saveCrashReport('server_crash', { error: err.message });
    setTimeout(() => { startServer(); }, RESTART_DELAY_BASE);
  });

  log(`服务器进程已启动 (PID: ${serverProcess.pid})`);
}

// ============ 健康检查 + 虚拟机状态 + 资源监控 ============

function healthCheck() {
  if (isRecovering) return;

  const req = http.request({
    hostname: 'localhost', port: PORT, path: '/vm/health', method: 'GET', timeout: 5000,
  }, (res) => {
    let data = '';
    res.on('data', chunk => (data += chunk));
    res.on('end', () => {
      lastHealthCheckTime = Date.now();
      consecutiveHealthFailures = 0;

      try {
        const result = JSON.parse(data);
        if (result.success) {
          // 检查虚拟机状态一致性
          if (!result.vmActive) {
            const stateFile = readVMStateFile();
            if (stateFile && stateFile.vmActive) {
              recoverVM('检测到状态文件残留但虚拟机不存在');
            }
          }
          // 检查服务器内存（通过 /vm/metrics）
          checkServerResources();
        }
      } catch {
        log('⚠️  服务器响应异常');
        consecutiveHealthFailures++;
        if (consecutiveHealthFailures >= HEALTH_FAIL_RESPONSE) {
          log(`⚠️  连续 ${consecutiveHealthFailures} 次健康检查响应异常，强制重启...`);
          saveCrashReport('health_check_fail', { consecutiveFailures: consecutiveHealthFailures, type: 'bad_response' });
          forceRestartServer();
        }
      }
    });
  });

  req.on('error', () => {
    consecutiveHealthFailures++;
    if (serverProcess && !isShuttingDown && consecutiveHealthFailures >= HEALTH_FAIL_CONNECT) {
      log(`⚠️  连续 ${consecutiveHealthFailures} 次健康检查失败，服务器无响应，强制重启...`);
      saveCrashReport('watchdog_timeout', { consecutiveFailures: consecutiveHealthFailures, type: 'connect_error' });
      forceRestartServer();
    }
  });

  req.on('timeout', () => {
    log('⚠️  健康检查超时');
    req.destroy();
    consecutiveHealthFailures++;
  });

  req.end();
}

// ============ 服务器资源监控 ============

function checkServerResources() {
  const postData = JSON.stringify({});
  const req = http.request({
    hostname: 'localhost', port: PORT, path: '/vm/metrics', method: 'POST', timeout: 5000,
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(postData), 'key': AUTH_KEY },
  }, (res) => {
    let data = '';
    res.on('data', chunk => (data += chunk));
    res.on('end', () => {
      try {
        const result = JSON.parse(data);
        if (result.success && result.metrics) {
          // ====== 检查主服务器内存 ======
          const mem = result.metrics.memory;
          if (mem && mem.rss > MEMORY_THRESHOLD) {
            log(`⚠️  服务器内存过高: RSS=${mem.rss}MB (阈值=${MEMORY_THRESHOLD}MB)`);
            saveCrashReport('memory_overflow', {
              rss: mem.rss, heapTotal: mem.heapTotal, heapUsed: mem.heapUsed,
              threshold: MEMORY_THRESHOLD, source: 'server',
            });
          }

          // ====== 检查 Worker (VM) 内存 ======
          const wm = result.metrics.workerMemory;
          if (wm && wm.rss) {
            const limit = result.metrics.vmConfig ? result.metrics.vmConfig.memoryMB : 256;
            const percent = Math.round(wm.rss / limit * 100);
            if (percent >= 95) {
              log(`⚠️  Worker 内存危急: ${wm.rss}MB / ${limit}MB (${percent}%)`);
              saveCrashReport('memory_overflow', {
                rss: wm.rss, heapUsed: wm.heapUsed, limit,
                percent, source: 'worker', threshold: 'critical',
              });
            } else if (percent >= 80) {
              log(`⚠️  Worker 内存警告: ${wm.rss}MB / ${limit}MB (${percent}%)`);
            }
          }

          // ====== 检查 Worker 心跳健康 ======
          const hb = result.metrics.workerHeartbeat;
          if (hb && hb.lastPongAge !== null && hb.lastPongAge > 15) {
            log(`⚠️  Worker 心跳不健康: 最后响应 ${hb.lastPongAge}s 前，挂死计数=${hb.hungCount}`);
            saveCrashReport('worker_heartbeat_fail', {
              lastPongAge: hb.lastPongAge, hungCount: hb.hungCount,
            });
          }
        }
      } catch {}
    });
  });
  req.on('error', () => {});
  req.on('timeout', () => req.destroy());
  req.write(postData);
  req.end();
}

// ============ 看门狗：检测进程无响应 ============

function watchdog() {
  if (isShuttingDown || !serverProcess) return;

  const now = Date.now();
  const healthCheckAge = now - lastHealthCheckTime;

  // 条件: 健康检查超过 15s 未成功（即使有输出，可能事件循环被阻塞）
  if (healthCheckAge > 15000 && consecutiveHealthFailures > 0) {
    log(`⚠️  看门狗：健康检查已 ${Math.floor(healthCheckAge / 1000)}s 未成功，强制重启...`);
    saveCrashReport('watchdog_timeout', {
      healthCheckAge: Math.floor(healthCheckAge / 1000),
      consecutiveHealthFailures,
      type: 'health_stale',
    });
    forceRestartServer();
    return;
  }
}

// ============ 强制重启服务器 ============

function forceRestartServer() {
  if (!serverProcess || isShuttingDown) return;

  consecutiveHealthFailures = 0;
  isRecovering = false;

  try {
    // 先尝试 SIGTERM，给 2s 优雅退出窗口
    serverProcess.kill('SIGTERM');
    setTimeout(() => {
      if (serverProcess && !serverProcess.killed) {
        log('服务器未在 2s 内响应 SIGTERM，立即 SIGKILL 强制终止...');
        try { serverProcess.kill('SIGKILL'); } catch {}
      }
    }, FORCE_KILL_DELAY);
  } catch (e) {
    log(`强制重启失败: ${e.message}`);
    // 直接尝试 SIGKILL
    try { serverProcess.kill('SIGKILL'); } catch {}
  }
}

// ============ 优雅关闭 ============

function gracefulShutdown(signal) {
  log(`收到 ${signal} 信号，正在优雅关闭...`);
  isShuttingDown = true;

  if (serverProcess) {
    log('向服务器发送 SIGTERM...');
    try { serverProcess.kill('SIGTERM'); } catch {}

    // 3s 后强制终止
    setTimeout(() => {
      if (serverProcess) {
        log('服务器未在 3s 内关闭，强制终止...');
        try { serverProcess.kill('SIGKILL'); } catch {}
      }
      log('守护进程退出。');
      process.exit(0);
    }, GRACEFUL_KILL_DELAY);

    // 如果服务器正常退出，守护进程也会退出（通过 exit 事件）
  } else {
    log('守护进程退出。');
    process.exit(0);
  }
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

// 防止守护进程自身崩溃
process.on('uncaughtException', (err) => {
  log(`守护进程未捕获异常: ${err.message}`);
  log(err.stack || '');
  saveCrashReport('daemon_crash', { error: err.message, stack: err.stack });
});
process.on('unhandledRejection', (reason) => {
  log(`守护进程未处理的 Promise 拒绝: ${reason}`);
});

// ============ 启动 ============

log('╔══════════════════════════════════════════════════════════╗');
log('║       🛡️  VM Server 守护进程 v2.2 增强版已启动          ║');
log('╠══════════════════════════════════════════════════════════╣');
log(`║  🌐 监控地址: http://localhost:${PORT}                       ║`);
log(`║  ⏱️  健康检查间隔: ${CHECK_INTERVAL / 1000} 秒                          ║`);
log(`║  🔑 管理密钥: ${AUTH_KEY.substring(0, 3)}***${AUTH_KEY.substring(AUTH_KEY.length - 3)}                          ║`);
log('║                                                          ║');
log('║  🛡️  增强功能:                                           ║');
log('║    · 服务器崩溃 → 指数退避自动重启                       ║');
log('║    · 虚拟机异常 → 自动恢复（带重试）                     ║');
log('║    · 资源监控 → 服务器+Worker 内存双重监控               ║');
log('║    · 看门狗 → 15s 健康检查过期即重启                      ║');
log('║    · 心跳检测 → Worker 挂死自动重启                      ║');
log('║    · 强制终止 → SIGTERM 2s 后即 SIGKILL                  ║');
log('║    · 日志轮转 → 10MB/文件 × 5 个                         ║');
log('║    · 崩溃报告 → 自动记录并持久化                         ║');
log('║    · Linux 环境伪装 → 子进程环境变量                     ║');
log('║                                                          ║');
log('║  📁 日志目录: ./logs/                                    ║');
log('║  📋 崩溃报告: ./logs/crash-reports.json                  ║');
log('╚══════════════════════════════════════════════════════════╝');
log('');

// 启动服务器
startServer();

// 等服务器启动后开始健康检查 + 看门狗
setTimeout(() => {
  setInterval(healthCheck, CHECK_INTERVAL);
  setInterval(watchdog, WATCHDOG_CHECK_INTERVAL); // 看门狗每 5s 检查一次（更频繁）
  log('健康检查 + 看门狗已启动');
}, 3000);

// 定期日志轮转检查（每 5 分钟）
setInterval(() => {
  rotateLogFile(DAEMON_LOG_FILE);
}, 5 * 60 * 1000);
