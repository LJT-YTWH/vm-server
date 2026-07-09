'use strict';

// ╔══════════════════════════════════════════════════════════════╗
// ║          VM Worker Thread — 在独立线程中运行沙箱               ║
// ║  ▸ resourceLimits.maxOldGenerationSizeMb 硬内存限制           ║
// ║  ▸ Worker OOM 不会崩溃主进程                                  ║
// ║  ▸ 通过 parentPort 与主线程通信                               ║
// ╚══════════════════════════════════════════════════════════════╝

const { parentPort } = require('worker_threads');
const vm = require('vm');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const os = require('os');
const { URL } = require('url');

// ============ 从环境变量接收配置 ============
const _config = JSON.parse(process.env.VM_WORKER_DATA || '{}');
const WORKSPACE_DIR = _config.WORKSPACE_DIR;
const EXEC_TIMEOUT = _config.EXEC_TIMEOUT || 30000;
const vmConfig = _config.vmConfig || { memoryMB: 256, storageMB: 100 };
const MAX_BODY_SIZE = _config.MAX_BODY_SIZE || 2 * 1024 * 1024;

// ============ 内存管控配置 ============
// MEMORY_LIMIT_MB 应与主进程 spawnWorker 中设置的 --max-old-space-size 一致
// 主进程传入的 vmConfig.memoryMB 是平摊后的每进程配额（如 32MB），
// 但 V8 --max-old-space-size 会在其基础上额外加 50MB 运行时余量（如 82MB）。
// RSS 包含 V8 堆 + Node.js 运行时开销，始终远大于配额值，
// 因此内存监控必须用实际进程限制（配额 + 50），否则低配额时启动即超限。
const MEMORY_ALLOCATED_MB = vmConfig.memoryMB || 256;           // 用户配置的每进程配额
const MEMORY_LIMIT_MB = vmConfig.processMemoryLimitMB || (MEMORY_ALLOCATED_MB + 50); // 实际 V8 进程限制
const MEMORY_CHECK_INTERVAL = 5000;        // 内存自查间隔 5s
const MEMORY_WARN_PERCENT = 0.80;          // 内存警告阈值 80%
const MEMORY_CRITICAL_PERCENT = 0.92;      // 内存危急阈值 92%

// 当作为子进程运行时，parentPort 不存在，使用 process.send/on
// 安全发送：捕获 IPC JSON 序列化失败，避免因不可序列化的值导致 Worker 崩溃
const _send = (msg) => {
  try {
    if (parentPort) parentPort.postMessage(msg);
    else if (process.send) process.send(msg);
  } catch (e) {
 // 序列化失败 — 尝试发送一个简化版错误消息
    try {
      const fallback = {
        type: msg.type || 'error',
        success: false,
        message: `IPC 序列化失败: ${e.message}`,
        result: null,
        logs: [],
        meta: { resultType: 'error' },
      };
      if (parentPort) parentPort.postMessage(fallback);
      else if (process.send) process.send(fallback);
    } catch {}
  }
};
const _onMessage = (handler) => {
  if (parentPort) parentPort.on('message', handler);
  else process.on('message', handler);
};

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

// Node.js LTS 版本（v22 为当前长期支持版本，商用沙箱标准选型）
const LINUX_NODE_VERSION = 'v22.11.0';
const LINUX_NODE_VERSIONS = {
  node: '22.11.0',
  acorn: '8.12.1',
  ada: '2.9.2',
  ares: '1.33.1',
  base64: '0.5.2',
  brotli: '1.1.0',
  cjs_module_lexer: '1.4.1',
  cldr: '45.0',
  icu: '75.1',
  llhttp: '9.2.1',
  modules: '127',
  napi: '9',
  nbytes: '0.1.0',
  ncrypto: '1.0.0',
  nghttp2: '1.63.0',
  nghttp3: '0.7.0',
  ngtcp2: '1.1.0',
  openssl: '3.0.15+quic',
  simdjson: '3.10.1',
  simdutf: '5.6.0',
  sqlite: '3.46.1',
  tz: '2024a',
  undici: '6.20.0',
  unicode: '15.1',
  uv: '1.49.2',
  v8: '12.4.254.21-node.22',
  zlib: '1.3.0.1-motley-7d77fb7',
};

const LINUX_PROCESS_RELEASE = {
  name: 'node',
  sourceUrl: 'https://nodejs.org/download/release/v22.11.0/node-v22.11.0.tar.gz',
  headersUrl: 'https://nodejs.org/download/release/v22.11.0/node-v22.11.0-headers.tar.gz',
  libUrl: 'https://nodejs.org/download/release/v22.11.0/node-v22.11.0-linux-x64.tar.xz',
};

// 随机生成进程 PID/PPID（模拟真实 Linux 进程分配，非固定值）
// PPID 不固定为 1，模拟真实容器中父进程为容器运行时进程
const LINUX_PID = Math.floor(Math.random() * 28000) + 1000;
const LINUX_PPID = Math.floor(Math.random() * 5000) + 100;

// ====== 统一伪造数据源（单一数据源，os/process/child_process/fs 全部从此读取） ======
// 消除双数据源冲突：所有模块输出同一套伪造信息
const FAKE_TOTALMEM = 8241803264; // ~7.68 GB
const FAKE_TOTALMEM_KB = Math.floor(FAKE_TOTALMEM / 1024); // 8048636 kB
const FAKE_HOSTNAME = 'ip-10-0-2-15';
const FAKE_RELEASE = '5.15.0-1063-aws';
const FAKE_CPU_MODEL = 'Intel(R) Xeon(R) Platinum 8259CL CPU @ 2.50GHz';
const FAKE_CPU_SPEED = 2500;
const FAKE_CPU_COUNT = 8;
const FAKE_UPTIME_BASE = 259200; // 3 天基础运行时间

const FAKE_UNAME_A = `Linux ${FAKE_HOSTNAME} ${FAKE_RELEASE} #72-Ubuntu SMP Mon Jun 24 15:42:34 UTC 2024 x86_64 x86_64 x86_64 GNU/Linux`;
const FAKE_PROC_VERSION = `Linux version ${FAKE_RELEASE} (buildd@lcy02-amd64-001) (gcc (Ubuntu 11.4.0-1ubuntu1~22.04) 11.4.0) #72-Ubuntu SMP Mon Jun 24 15:42:34 UTC 2024`;
const FAKE_OS_RELEASE = 'PRETTY_NAME="Ubuntu 22.04.3 LTS"\nNAME="Ubuntu"\nVERSION_ID="22.04"\nVERSION="22.04.3 LTS (Jammy Jellyfish)"\nID=ubuntu\nID_LIKE=debian\nHOME_URL="https://www.ubuntu.com/"\nSUPPORT_URL="https://help.ubuntu.com/"\nBUG_REPORT_URL="https://bugs.launchpad.net/ubuntu/"\nPRIVACY_POLICY_URL="https://www.ubuntu.com/legal/terms-and-policies/privacy-policy"\nVERSION_CODENAME=jammy\nUBUNTU_CODENAME=jammy';

// 虚拟 /proc 和 /etc 系统文件内容（fs 读取系统文件时返回此数据，与 os/child_process 一致）
const VIRTUAL_SYSTEM_FILES = {
  '/proc/version': FAKE_PROC_VERSION,
  '/proc/meminfo': () => {
    const freeKB = Math.floor(Math.random() * 1500000) + 3000000;
    const availKB = freeKB + 1500000;
    return `MemTotal:       ${FAKE_TOTALMEM_KB} kB\nMemFree:        ${freeKB} kB\nMemAvailable:   ${availKB} kB\nBuffers:         ${Math.floor(Math.random() * 300000) + 200000} kB\nCached:          ${Math.floor(Math.random() * 2000000) + 1000000} kB\nSwapTotal:             0 kB\nSwapFree:              0 kB`;
  },
  '/proc/cpuinfo': () => {
    return Array.from({ length: FAKE_CPU_COUNT }, (_, i) =>
      `processor\t: ${i}\nvendor_id\t: GenuineIntel\ncpu family\t: 6\nmodel\t\t: 85\nmodel name\t: ${FAKE_CPU_MODEL}\nstepping\t: 7\nmicrocode\t: 0x5003501\ncpu MHz\t\t: ${FAKE_CPU_SPEED}.000\ncache size\t: 36608 KB\nphysical id\t: 0\nsiblings\t: ${FAKE_CPU_COUNT}\ncore id\t\t: ${i}\ncpu cores\t: ${FAKE_CPU_COUNT}\napicid\t\t: ${i}\ninitial apicid\t: ${i}\nfpu\t\t: yes\nfpu_exception\t: yes\ncpuid level\t: 27\nwp\t\t: yes\nflags\t\t: fpu vme de pse tsc msr pae mce cx8 apic sep mtrr pge mca cmov pat pse36 clflush mmx fxsr sse sse2 ss ht syscall nx pdpe1gb rdtscp lm constant_tsc rep_good nopl xtopology nonstop_tsc cpuid aperfmperf tsc_known_freq pni pclmulqdq ssse3 fma cx16 pcid sse4_1 sse4_2 x2apic movbe popcnt tsc_deadline_timer aes xsave avx f16c rdrand hypervisor lahf_lm abm 3dnowprefetch cpuid_fault invpcid_single ssbd ibrs ibpb stibp ibrs_enhanced fsgsbase tsc_adjust bmi1 avx2 smep bmi2 erms invpcid avx512f avx512dq rdseed adx smap clflushopt clwb avx512cd avx512bw avx512vl xsaveopt xsavec xgetbv1 xsaves ida arat pku ospke\nbogomips\t: ${FAKE_CPU_SPEED * 2}.00\nclflush size\t: 64\ncache_alignment\t: 64\naddress sizes\t: 46 bits physical, 48 bits virtual\npower management:\n`
    ).join('\n');
  },
  '/etc/os-release': FAKE_OS_RELEASE,
  '/etc/hostname': FAKE_HOSTNAME + '\n',
  '/etc/hosts': `127.0.0.1\tlocalhost\n127.0.1.1\t${FAKE_HOSTNAME}\n\n# The following lines are desirable for IPv6 capable hosts\n::1     ip6-localhost ip6-loopback\nff02::1 ip6-allnodes\nff02::2 ip6-allrouters\n`,
  '/proc/loadavg': () => {
    const l1 = Math.round((0.5 + Math.random() * 0.3) * 100) / 100;
    const l2 = Math.round((0.5 + Math.random() * 0.2) * 100) / 100;
    const l3 = Math.round((0.5 + Math.random() * 0.1) * 100) / 100;
    return `${l1} ${l2} ${l3} ${Math.floor(Math.random() * 1000)}/${Math.floor(Math.random() * 2000) + 5000} ${Math.floor(Math.random() * 100000)}`;
  },
  '/proc/uptime': () => {
    const up = FAKE_UPTIME_BASE + Math.floor(process.uptime());
    const idle = up * FAKE_CPU_COUNT * 0.9;
    return `${up} ${Math.floor(idle)}`;
  },
  '/proc/stat': () => {
    const lines = ['cpu  ' + Array.from({length: 8}, () => Math.floor(Math.random() * 5000000) + 1000000).join(' ')];
    for (let i = 0; i < FAKE_CPU_COUNT; i++) {
      lines.push('cpu' + i + ' ' + Array.from({length: 8}, () => Math.floor(Math.random() * 500000) + 100000).join(' '));
    }
    return lines.join('\n') + '\n';
  },
  // ====== 扩充 /proc 文件，模拟真实 Linux 系统 ======
  '/proc/filesystems': () => `nodev\tsysfs\nnodev\trootfs\nnodev\tdevtmpfs\nnodev\tproc\nnodev\ttmpfs\nnodev\tdevpts\nnodev\tmqueue\n\text3\n\text4\n\txfs\nnodev\tfusectl\nnodev\tfuse\nnodev\tcgroup\nnodev\tcgroup2\nnodev\tpstore\nnodev\tbpf\nnodev\tmtd_inodefs\n`,
  '/proc/mounts': () => `rootfs / rootfs rw 0 0\nsysfs /sys sysfs rw,nosuid,nodev,noexec,relatime 0 0\nproc /proc proc rw,nosuid,nodev,noexec,relatime 0 0\ndevtmpfs /dev devtmpfs rw,nosuid,relatime,size=4096k,nr_inodes=65536,mode=755 0 0\n/dev/root / ext4 rw,relatime,discard,errors=remount-ro 0 0\ntmpfs /run tmpfs rw,nosuid,nodev,noexec,relatime,size=1635788k,mode=755 0 0\ntmpfs /dev/shm tmpfs rw,nosuid,nodev 0 0\ntmpfs /run/lock tmpfs rw,nosuid,nodev,noexec,relatime,size=5120k 0 0\ncgroup2 /sys/fs/cgroup cgroup2 rw,nosuid,nodev,noexec,relatime 0 0\npstore /sys/fs/pstore pstore rw,nosuid,nodev,noexec,relatime 0 0\nbpf /sys/fs/bpf bpf rw,nosuid,nodev,noexec,relatime 0 0\n/dev/loop0 /snap/core/16999 squashfs ro,nodev,relatime 0 0\n`,
  '/proc/self/status': () => `Name:\tnode\nUmask:\t0022\nState:\tR (running)\nTgid:\t${LINUX_PID}\nNgid:\t0\nPid:\t${LINUX_PID}\nPPid:\t${LINUX_PPID}\nTracerPid:\t0\nUid:\t1000\t1000\nGid:\t1000\t1000\nFDSize:\t256\nGroups:\t1000\nNStgid:\t${LINUX_PID}\nNSpid:\t${LINUX_PID}\nNSpgid:\t${LINUX_PID}\nNSsid:\t${LINUX_PID}\nVmPeak:\t   50000 kB\nVmSize:\t   40000 kB\nVmLck:\t       0 kB\nVmPin:\t       0 kB\nVmHWM:\t   30000 kB\nVmRSS:\t   ${Math.floor(Math.random() * 100000) + 200000} kB\nRssAnon:\t   ${Math.floor(Math.random() * 80000) + 100000} kB\nRssFile:\t   ${Math.floor(Math.random() * 50000) + 50000} kB\nRssShmem:\t    ${Math.floor(Math.random() * 10000)} kB\nVmData:\t   ${Math.floor(Math.random() * 20000) + 10000} kB\nVmStk:\t     132 kB\nVmExe:\t    ${Math.floor(Math.random() * 5000) + 30000} kB\nVmLib:\t    ${Math.floor(Math.random() * 5000) + 15000} kB\nVmPTE:\t     ${Math.floor(Math.random() * 200) + 100} kB\nVmSwap:\t       0 kB\nHugetlbPages:\t       0 kB\nCoreDumping:\t0\nThreads:\t${Math.floor(Math.random() * 10) + 5}\nSigQ:\t0/126811\nSigPnd:\t0000000000000000\nSigBlk:\t0000000000000000\nSigIgn:\t0000000001001000\nSigCgt:\t0000000180000000\nCapInh:\t0000000000000000\nCapPrm:\t0000000000000000\nCapEff:\t0000000000000000\nCapBnd:\t00000000a80c25fb\nCapAmb:\t0000000000000000\nNonvoluntaryCtxtSwitches:\t${Math.floor(Math.random() * 1000)}\nVoluntaryCtxtSwitches:\t${Math.floor(Math.random() * 2000) + 500}\n`,
  '/proc/self/maps': () => {
    const base = '555555554000-555555556000 r--p 00000000 fe:01 1 /usr/local/bin/node\n555555556000-555555800000 r-xp 00002000 fe:01 1 /usr/local/bin/node\n555555800000-555555823000 r--p 002a2000 fe:01 1 /usr/local/bin/node\n555555824000-555555826000 rw-p 002c5000 fe:01 1 /usr/local/bin/node\n555555826000-555555848000 rw-p 00000000 00:00 0 [heap]\n7f0000000000-7f0000020000 rw-p 00000000 00:00 0\n7f0000020000-7f0000040000 r--p 00000000 00:00 0\n7f0000040000-7f0000060000 r-xp 00000000 00:00 0\n7f0000060000-7f0000080000 r--p 00000000 00:00 0\n7f0000080000-7f00000a0000 rw-p 00000000 00:00 0\n7ffe00000000-7ffe00001000 r-xp 00000000 00:00 0 [vdso]\n7ffe00001000-7ffe00002000 r--p 00000000 00:00 0\n7ffe00002000-7ffe00003000 rw-p 00000000 00:00 0 [stack]\n';
    return base;
  },
  '/proc/self/stat': () => `${LINUX_PID} (node) R ${LINUX_PPID} ${LINUX_PID} ${LINUX_PID} 0 -1 4194304 5000 0 0 ${Math.floor(Math.random() * 5000000)} ${Math.floor(Math.random() * 2000000)} 0 0 20 0 ${Math.floor(Math.random() * 5) + 3} 0 1 0 ${Math.floor(Math.random() * 50000000)} ${Math.floor(Math.random() * 30000000)} ${Math.floor(Math.random() * 10000000)} 18446744073709551615 1 1 0 0 0 0 0 0 0 0 0 0 0 17 0 0 0 0 0 0`,
  '/proc/self/cmdline': () => `${LINUX_NODE_PATH}\0/home/vmuser/workspace/app.js\0`,
  '/proc/self/environ': () => Object.entries(LINUX_FAKE_ENV).map(([k, v]) => `${k}=${v}`).join('\0') + '\0',
  '/proc/sys/kernel/hostname': FAKE_HOSTNAME,
  '/proc/sys/kernel/osrelease': FAKE_RELEASE,
  '/proc/sys/kernel/ostype': 'Linux',
  '/proc/sys/kernel/version': '#72-Ubuntu SMP Mon Jun 24 15:42:34 UTC 2024',
  '/proc/sys/kernel/random/uuid': () => [crypto.randomUUID()],
  '/proc/sys/net/core/somaxconn': '4096',
  '/proc/sys/vm/swappiness': '60',
  '/proc/sys/vm/overcommit_memory': '0',
  '/proc/sys/vm/drop_caches': '0',
  '/proc/sys/fs/file-max': String(Math.floor(Math.random() * 1000000) + 9000000),
  '/proc/sys/fs/file-nr': () => `${Math.floor(Math.random() * 5000) + 1000}\t0\t${Math.floor(Math.random() * 1000000) + 9000000}`,
  '/proc/diskstats': () => `  8       0 sda ${Math.floor(Math.random() * 10000)} ${Math.floor(Math.random() * 5000)} ${Math.floor(Math.random() * 200000)} ${Math.floor(Math.random() * 10000)} 0 0 0 0 0 0 0\n  8       1 sda1 ${Math.floor(Math.random() * 10000)} ${Math.floor(Math.random() * 5000)} ${Math.floor(Math.random() * 200000)} ${Math.floor(Math.random() * 10000)} 0 0 0 0 0 0 0\n 259       0 nvme0n1 ${Math.floor(Math.random() * 10000)} ${Math.floor(Math.random() * 5000)} ${Math.floor(Math.random() * 300000)} ${Math.floor(Math.random() * 10000)} 0 0 0 0 0 0 0\n`,
  '/proc/net/dev': () => `Inter-|   Receive                                                |  Transmit\n face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed\n    lo: ${Math.floor(Math.random() * 1000000)}   ${Math.floor(Math.random() * 5000)}    0    0    0     0          0         0 ${Math.floor(Math.random() * 1000000)}   ${Math.floor(Math.random() * 5000)}    0    0    0     0       0          0\n  eth0: ${Math.floor(Math.random() * 10000000)}  ${Math.floor(Math.random() * 20000)}    0    0    0     0          0         0 ${Math.floor(Math.random() * 5000000)}  ${Math.floor(Math.random() * 15000)}    0    0    0     0       0          0\n`,
  '/proc/net/tcp': () => `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n   0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 ${Math.floor(Math.random() * 100000000)} 1 0000000000000000 100 0 0 10 0\n   1: 0A02000A:831F 0A020001:0050 06 00000000:00000000 00:00000000 00000000     0        0 ${Math.floor(Math.random() * 100000000)} 1 0000000000000000 20 4 30 10 -1\n`,
  '/proc/net/route': () => `Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\neth0\t00000000\t01020A0A\t0003\t0\t0\t100\t00000000\t0\t0\t0\neth0\t000A0200\t00000000\t0001\t0\t0\t100\t00FFFFFF\t0\t0\t0\n`,
  '/proc/sys/kernel/ngroups_max': '65536',
  '/proc/sys/kernel/pid_max': '4194304',
  '/proc/sys/kernel/random/boot_id': () => 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => { const r = Math.random() * 16 | 0; const v = c === 'x' ? r : (r & 0x3 | 0x8); return v.toString(16); }),
  '/proc/partitions': () => `major minor  #blocks  name\n\n   8        0  104857600 sda\n   8        1  104856576 sda1\n 259        0  104857600 nvme0n1\n`,
  '/proc/devices': () => `Character devices:\n  1 mem\n  4 /dev/vc/0\n  4 tty\n  4 ttyS\n  5 /dev/tty\n  5 /dev/console\n  5 /dev/ptmx\n  7 vcs\n 10 misc\n 13 input\n 29 fb\n 89 i2c\n116 alsa\n180 usb\n226 drm\n249 nvme\n\nBlock devices:\n259 nvme0n1\n  8 sda\n`,
  '/proc/interrupts': () => {
    const cpus = Array.from({length: FAKE_CPU_COUNT}, (_, i) => 'CPU' + i).join('\t');
    let lines = `           ${cpus}\n`;
    for (let i = 0; i < 24; i++) {
      const counts = Array.from({length: FAKE_CPU_COUNT}, () => Math.floor(Math.random() * 100000)).join('\t');
      lines += `${i.toString().padStart(3)}:  ${counts}  IO-APIC-${i}-edge  timer\n`;
    }
    return lines;
  },
  '/proc/pressure/cpu': () => `some avg10=0.50 avg60=0.30 avg300=0.10 total=${Math.floor(Math.random() * 10000000)}\n`,
  '/proc/pressure/memory': () => `some avg10=0.00 avg60=0.00 avg300=0.00 total=${Math.floor(Math.random() * 1000000)}\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=${Math.floor(Math.random() * 500000)}\n`,
  '/proc/pressure/io': () => `some avg10=0.20 avg60=0.10 avg300=0.05 total=${Math.floor(Math.random() * 5000000)}\nfull avg10=0.10 avg60=0.05 avg300=0.02 total=${Math.floor(Math.random() * 2000000)}\n`,
  '/proc/swaps': () => `Filename\t\t\t\tType\t\tSize\tUsed\tPriority\n`,
  '/proc/slabinfo': () => `slabinfo - version: 2.1\n# name            <active_objs> <num_objs> <objsize> <objperslab> <pagesperslab> : tunables <limit> <batchcount> <sharedfactor> : slabdata <active_slabs> <num_slabs> <sharedavail>\nnfs_direct_writes       0      0    296   13    1 : tunables    0    0    0 : slabdata      0      0      0\n`,
  '/proc/cgroups': () => `#subsys_name\thierarchy\tnum_cgroups\tenabled\ncpu\t0\t1\t1\ncpuacct\t0\t1\t1\tcpuset\t0\t1\t1\tmemory\t0\t1\t1\tdevices\t0\t1\t1\tfreezer\t0\t1\t1\tnet_cls\t0\t1\t1\tblkio\t0\t1\t1\tperf_event\t0\t1\t1\thugetlb\t0\t1\t1\tpids\t0\t1\t1\nrdma\t0\t1\t1\nmisc\t0\t1\t1\n`,
  // ====== 扩充 /etc 文件 ======
  '/etc/passwd': () => `root:x:0:0:root:/root:/bin/bash\ndaemon:x:1:1:daemon:/usr/sbin:/usr/sbin/nologin\nbin:x:2:2:bin:/bin:/usr/sbin/nologin\nsys:x:3:3:sys:/dev:/usr/sbin/nologin\nsync:x:4:65534:sync:/bin:/bin/sync\ngames:x:5:60:games:/usr/games:/usr/sbin/nologin\nman:x:6:12:man:/var/cache/man:/usr/sbin/nologin\nlp:x:7:7:lp:/var/spool/lpd:/usr/sbin/nologin\nmail:x:8:8:mail:/var/mail:/usr/sbin/nologin\nnews:x:9:9:news:/var/spool/news:/usr/sbin/nologin\nuucp:x:10:10:uucp:/var/spool/uucp:/usr/sbin/nologin\nproxy:x:13:13:proxy:/bin:/usr/sbin/nologin\nwww-data:x:33:33:www-data:/var/www:/usr/sbin/nologin\nbackup:x:34:34:backup:/var/backups:/usr/sbin/nologin\nlist:x:38:38:Mailing List Manager:/var/list:/usr/sbin/nologin\nirc:x:39:39:ircd:/run/ircd:/usr/sbin/nologin\ngnats:x:41:41:Gnats Bug-Reporting System (admin):/var/lib/gnats:/usr/sbin/nologin\nnobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin\nsystemd-network:x:100:102:systemd Network Management,,,:/run/systemd:/usr/sbin/nologin\nsystemd-resolve:x:101:103:systemd Resolver,,,:/run/systemd:/usr/sbin/nologin\nmessagebus:x:102:105::/nonexistent:/usr/sbin/nologin\nsystemd-timesync:x:103:106:systemd Time Synchronization,,,:/run/systemd:/usr/sbin/nologin\nsyslog:x:104:111::/home/syslog:/usr/sbin/nologin\n_apt:x:105:65534::/nonexistent:/usr/sbin/nologin\ntss:x:106:112:TPM software stack,,,:/var/lib/tpm:/bin/false\nuuidd:x:107:114::/run/uuidd:/usr/sbin/nologin\ntcpdump:x:108:115::/nonexistent:/usr/sbin/nologin\nsshd:x:109:65534::/run/sshd:/usr/sbin/nologin\nlandscape:x:110:116::/var/lib/landscape:/usr/sbin/nologin\npollinate:x:111:1::/var/cache/pollinate:/bin/false\nvmuser:x:1000:1000:vmuser:/home/vmuser:/bin/bash\nlxd:x:999:999::/var/snap/lxd/common/lxd:/bin/false\n`,
  '/etc/group': () => `root:x:0:\ndaemon:x:1:\nbin:x:2:\nsys:x:3:\nadm:x:4:syslog,vmuser\ntty:x:5:\ndisk:x:6:\nlp:x:7:\nmail:x:8:\nnews:x:9:\nuucp:x:10:\nman:x:12:\nproxy:x:13:\nkmem:x:15:\ndialout:x:20:\nfax:x:21:\nvoice:x:22:\ncdrom:x:24:vmuser\nfloppy:x:25:vmuser\ntape:x:26:\nsudo:x:27:vmuser\naudio:x:29:pulse\n dip:x:30:vmuser\nwww-data:x:33:\nbackup:x:34:\noperator:x:37:\nlist:x:38:\nirc:x:39:\nsrc:x:40:\ngnats:x:41:\nshadow:x:42:\nutmp:x:43:\nvideo:x:44:vmuser\nsasl:x:45:\nplugdev:x:46:vmuser\nstaff:x:50:\ngames:x:60:\nusers:x:100:\nnogroup:x:65534:\nsystemd-journal:x:101:\nsystemd-network:x:102:\nsystemd-resolve:x:103:\ncrontab:x:104:\nmessagebus:x:105:\nnetdev:x:106:vmuser\nsystemd-timesync:x:107:\nrdma:x:108:\nssh:x:109:\nvmuser:x:1000:\nlxd:x:999:\nntp:x:112:\nssl-cert:x:113:\nuuidd:x:114:\ntcpdump:x:115:\nlandscape:x:116:\n`,
  '/etc/fstab': () => `# /etc/fstab: static file system information.\n#\n# <file system> <mount point>   <type>  <options>       <dump>  <pass>\nUUID=${crypto.randomUUID()} /  ext4    errors=remount-ro,discard 0       1\n/dev/fuse /sys/fs/fuse fuse defaults 0 0\n`,
  '/etc/resolv.conf': () => `nameserver 10.0.0.2\nsearch us-east-1.compute.internal\noptions timeout:2 attempts:3 rotate\n`,
  '/etc/nsswitch.conf': () => `# /etc/nsswitch.conf\npasswd:         files systemd\ngroup:          files systemd\nshadow:         files\ngshadow:        files\nhosts:          files dns\nnetworks:       files\nprotocols:      db files\nservices:       db files\nethers:         db files\nrpc:            db files\nnetgroup:       nis\n`,
  '/etc/shells': () => `# /etc/shells: valid login shells\n/bin/sh\n/bin/bash\n/usr/bin/bash\n/bin/rbash\n/usr/bin/rbash\n/bin/dash\n/usr/bin/dash\n`,
  '/etc/issue': () => `Ubuntu 22.04.3 LTS \\n \\l\n\n`,
  '/etc/lsb-release': () => `DISTRIB_ID=Ubuntu\nDISTRIB_RELEASE=22.04\nDISTRIB_CODENAME=jammy\nDISTRIB_DESCRIPTION="Ubuntu 22.04.3 LTS"\n`,
  '/etc/environment': () => `PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"\nLANG=en_US.UTF-8\n`,
  '/etc/timezone': () => `Etc/UTC\n`,
  '/etc/localtime': () => `TZif2\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0TZif2\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\n\0UTC0\n`,
  '/etc/machine-id': () => crypto.randomUUID().replace(/-/g, ''),
  '/etc/profile': () => `# /etc/profile: system-wide .profile file for the Bourne shell (sh(1))\n# and Bourne compatible shells (bash(1), ksh(1), ash(1), ...).\n\nif [ "$(id -u)" -eq 0 ]; then\n  PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"\nelse\n  PATH="/usr/local/bin:/usr/bin:/bin:/usr/local/games:/usr/games"\nfi\nexport PATH\n\nif [ -d /etc/profile.d ]; then\n  for i in /etc/profile.d/*.sh; do\n    if [ -r "$i" ]; then\n      . "$i"\n    fi\n  done\n  unset i\nfi\n`,
};

/**
 * 模拟系统调用 IO 延迟（busy-wait）
 * 真实 Linux 系统调用读取 /proc 文件存在 0.05~0.15ms 的内核交互延迟
 * 2000 次循环约产生 100~300ms 延迟，符合真实环境表现
 */
function simulateSyscallDelay() {
  const delayUs = Math.floor(Math.random() * 100) + 50; // 50-150μs
  const start = process.hrtime.bigint();
  const target = BigInt(delayUs) * 1000n; // 转换为纳秒
  while (process.hrtime.bigint() - start < target) {}
}

// 伪造 Linux 系统信息（使用 AWS 云服务器内核，非桌面版 generic 内核）
const LINUX_SYSTEM_INFO = {
  platform: 'linux',
  arch: 'x64',
  hostname: FAKE_HOSTNAME,
  release: FAKE_RELEASE,
  type: 'Linux',
  uptime: () => { simulateSyscallDelay(); return FAKE_UPTIME_BASE + Math.floor(os.uptime()); },
  cpus: () => {
    simulateSyscallDelay();
    const baseTimes = {
      user: Math.floor(Math.random() * 8000000) + 2000000,
      nice: Math.floor(Math.random() * 100000),
      sys: Math.floor(Math.random() * 4000000) + 1000000,
      idle: Math.floor(Math.random() * 50000000) + 20000000,
      irq: Math.floor(Math.random() * 200000) + 50000,
    };
    return Array.from({ length: FAKE_CPU_COUNT }, (_, i) => ({
      model: FAKE_CPU_MODEL,
      speed: FAKE_CPU_SPEED,
      times: {
        user: baseTimes.user + i * 120000,
        nice: baseTimes.nice + i * 5000,
        sys: baseTimes.sys + i * 80000,
        idle: baseTimes.idle + i * 200000,
        irq: baseTimes.irq + i * 3000,
      },
    }));
  },
  totalmem: () => { simulateSyscallDelay(); return FAKE_TOTALMEM; },
  freemem: () => {
    simulateSyscallDelay();
    const used = Math.floor(Math.random() * 2147483648) + 2147483648;
    return Math.max(0, FAKE_TOTALMEM - used);
  },
  loadavg: () => {
    simulateSyscallDelay();
    return [
      Math.round((0.5 + Math.random() * 0.3) * 100) / 100,
      Math.round((0.5 + Math.random() * 0.2) * 100) / 100,
      Math.round((0.5 + Math.random() * 0.1) * 100) / 100,
    ];
  },
  networkInterfaces: () => ({
    eth0: [{ address: '10.0.2.15', netmask: '255.255.255.0', family: 'IPv4', mac: '02:42:ac:11:00:0f', internal: false }],
    lo: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: true }],
  }),
  userInfo: () => ({ username: 'vmuser', uid: 1000, gid: 1000, shell: '/bin/bash', homedir: '/home/vmuser' }),
  constants: os.constants,
  EOL: '\n',
  endianness: () => 'LE',
};

const LINUX_NODE_PATH = '/usr/local/bin/node';
const LINUX_CWD = '/home/vmuser';

// ============ 工具函数 ============

function sanitizeStackTrace(stack) {
  if (!stack || typeof stack !== 'string') return stack;
  return stack
    .replace(/\/Users\/[^/]+\/Desktop\/vm-server/g, '/opt/vm-server')
    .replace(/\/var\/folders\/[^/]+/g, '/tmp')
    .replace(/\/Users\/[^/]+/g, '/home/vmuser')
    .replace(/darwin|Darwin/g, 'linux')
    .replace(/at .*\(node:internal\/[^)]+\)/g, '')
    .replace(/at .*\(node:vm[^)]*\)/g, '')
    .replace(/at Script\.runInContext[^)]*\)/g, '')
    .replace(/at Script\.run[^)]*\)/g, '')
    .replace(/\/[^ ]+\.node/g, '<native>')
    .replace(/\/[^ ]*vm-sandbox\.js/g, '/home/vmuser/workspace/vm-sandbox.js')
    .replace(/\n\s*\n/g, '\n')
    .trim();
}

// ============ 原生函数伪装层 ============
// 使用随机生成的唯一 key 标记需要伪装为 C++ 原生绑定的函数
// 在 VM 上下文中拦截 Function.prototype.toString，检测此 key 返回 [native code]
const _NK = '\x00__native_' + crypto.randomBytes(8).toString('hex');

/**
 * 将普通 JS 函数标记为"原生绑定函数"
 * 被 nativeize 标记的函数在 toString() 时返回 "function name() { [native code] }"
 */
function nativeize(fn, name) {
  if (typeof fn !== 'function') return fn;
  const nativeName = name || fn.name || '';
  try {
    // 标记函数（保留给 VM 内部原型链检测用）
    Object.defineProperty(fn, _NK, {
      value: nativeName, writable: false, configurable: false, enumerable: false,
    });
    try { Object.defineProperty(fn, 'name', { value: nativeName, configurable: true }); } catch {}
    // 关键修复：直接在函数实例上覆写 toString
    // 外部传入的函数原型链指向 worker 线程的 Function.prototype，不受 VM 内部劫持
    // 必须在函数自身上定义 toString，使其独立于原型链
    const nativeStr = `function ${nativeName}() { [native code] }`;
    Object.defineProperty(fn, 'toString', {
      value: function toString() { return nativeStr; },
      writable: false, configurable: false, enumerable: false,
    });
    // 标记 toString 本身也需原生化
    Object.defineProperty(fn.toString, _NK, {
      value: 'toString', writable: false, configurable: false, enumerable: false,
    });
    Object.defineProperty(fn.toString, 'toString', {
      value: function toString() { return 'function toString() { [native code] }'; },
      writable: false, configurable: false, enumerable: false,
    });
  } catch {}
  return fn;
}

/**
 * 硬化模块对象：将所有函数属性标记为原生，所有属性设为不可写、不可配置
 * 模拟 Node.js 原生模块的受保护特性，防止覆写后永久生效
 */
function hardenModule(obj) {
  for (const key of Object.keys(obj)) {
    const val = obj[key];
    if (typeof val === 'function') {
      nativeize(val, key);
    }
    try {
      Object.defineProperty(obj, key, {
        value: val, writable: false, enumerable: true, configurable: false,
      });
    } catch {}
  }
  return obj;
}

// ============ 内存管控 ============

/** 获取当前 Worker 进程内存使用情况 (MB) */
function getWorkerMemory() {
  const mem = process.memoryUsage();
  return {
    rss: Math.round(mem.rss / 1024 / 1024),
    heapTotal: Math.round(mem.heapTotal / 1024 / 1024),
    heapUsed: Math.round(mem.heapUsed / 1024 / 1024),
    external: Math.round(mem.external / 1024 / 1024),
    arrayBuffers: Math.round((mem.arrayBuffers || 0) / 1024 / 1024),
    limitMB: MEMORY_LIMIT_MB,
    allocatedMB: MEMORY_ALLOCATED_MB,
    percent: Math.round((mem.rss / 1024 / 1024) / MEMORY_LIMIT_MB * 100),
    heapPercent: Math.round((mem.heapUsed / 1024 / 1024) / MEMORY_LIMIT_MB * 100),
  };
}

/** 内存是否达到危急阈值 */
function isMemoryCritical() {
  const mem = getWorkerMemory();
  return mem.rss >= MEMORY_LIMIT_MB * MEMORY_CRITICAL_PERCENT;
}

/** 内存是否达到警告阈值 */
function isMemoryWarning() {
  const mem = getWorkerMemory();
  return mem.rss >= MEMORY_LIMIT_MB * MEMORY_WARN_PERCENT;
}

/** 主动向父进程上报内存状态 */
function reportMemoryStatus() {
  const mem = getWorkerMemory();
  try {
    _send({ type: 'memory_report', memory: mem, warning: isMemoryWarning(), critical: isMemoryCritical() });
  } catch {}
}

// ============ 安全序列化（确保结果可通过 IPC JSON 传输） ============

/**
 * 将 VM 沙箱返回值安全序列化为可通过 IPC (JSON) 传输的普通对象。
 * 处理 undefined / BigInt / Symbol / Function / Map / Set / Date / RegExp /
 * Error / Buffer / 循环引用等 JSON 无法直接序列化的类型。
 */
function safeSerializeResult(value, seen) {
  if (seen === undefined) seen = new WeakSet();

  // 基本类型 — JSON 可直接处理
  if (value === null) return null;
  if (value === undefined) return null; // undefined → null，避免 IPC 丢失字段
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;

  // BigInt
  if (typeof value === 'bigint') return { __serialized__: 'bigint', value: value.toString() };

  // Symbol
  if (typeof value === 'symbol') return { __serialized__: 'symbol', description: value.description || '' };

  // Function（沙箱中 Function 构造器被禁用，但箭头函数/普通函数仍可能作为返回值）
  if (typeof value === 'function') return { __serialized__: 'function', name: value.name || 'anonymous' };

  // 循环引用检测（仅对对象）
  if (typeof value === 'object') {
    if (seen.has(value)) return '[Circular]';
    seen.add(value);
  }

  // Array
  if (Array.isArray(value)) {
    const arr = [];
    for (let i = 0; i < value.length; i++) {
      try { arr.push(safeSerializeResult(value[i], seen)); }
      catch { arr.push('[Unable to serialize]'); }
    }
    return arr;
  }

  // 使用 toStringTag 精确判断对象子类型（兼容 VM 上下文对象）
  const tag = Object.prototype.toString.call(value);

  // Buffer / TypedArray / DataView
  if (Buffer.isBuffer(value) || (value && value.buffer instanceof ArrayBuffer)) {
    try {
      return { __serialized__: 'buffer', data: Buffer.from(value).toString('base64'), length: value.length };
    } catch { return '[Buffer]'; }
  }

  // Date
  if (tag === '[object Date]') {
    return { __serialized__: 'date', iso: typeof value.toISOString === 'function' ? value.toISOString() : String(value) };
  }

  // RegExp
  if (tag === '[object RegExp]') {
    return { __serialized__: 'regexp', source: value.source, flags: value.flags };
  }

  // Map
  if (tag === '[object Map]') {
    const entries = [];
    try { for (const [k, v] of value) entries.push([safeSerializeResult(k, seen), safeSerializeResult(v, seen)]); } catch {}
    return { __serialized__: 'map', entries };
  }

  // Set
  if (tag === '[object Set]') {
    const values = [];
    try { for (const v of value) values.push(safeSerializeResult(v, seen)); } catch {}
    return { __serialized__: 'set', values };
  }

  // Error
  if (tag === '[object Error]') {
    return { __serialized__: 'error', name: value.name || 'Error', message: value.message || '', stack: sanitizeStackTrace(value.stack) };
  }

  // Promise（已 settled 的 Promise 不会被 typeof 检测为 promise，这里仅防未 await 的）
  if (tag === '[object Promise]') {
    return { __serialized__: 'promise', state: 'pending' };
  }

  // 普通对象 — 递归序列化所有可枚举属性
  if (typeof value === 'object') {
    const obj = {};
    let hasKeys = false;
    try {
      const keys = Object.keys(value);
      for (const key of keys) {
        hasKeys = true;
        try { obj[key] = safeSerializeResult(value[key], seen); }
        catch { obj[key] = '[Unable to serialize]'; }
      }
    } catch {}
    // 如果对象没有任何可枚举属性，尝试获取 toString 表示
    if (!hasKeys) {
      try {
        const str = String(value);
        if (str !== '[object Object]') return { __serialized__: 'object', toString: str };
      } catch {}
    }
    return obj;
  }

  // 兜底
  try { return String(value); } catch { return '[Unknown]'; }
}

/**
 * 精确检测返回值类型字符串。
 * 比 typeof 更细致：区分 array / date / regexp / map / set / error / buffer 等。
 * undefined → 'void'（避免与 JavaScript 的 undefined 混淆）
 */
function detectResultType(value) {
  if (value === null) return 'null';
  if (value === undefined) return 'void';

  const type = typeof value;
  if (type !== 'object') return type; // string / number / boolean / bigint / symbol / function

  const tag = Object.prototype.toString.call(value);
  switch (tag) {
    case '[object Array]':     return 'array';
    case '[object Date]':      return 'date';
    case '[object RegExp]':    return 'regexp';
    case '[object Map]':       return 'map';
    case '[object Set]':       return 'set';
    case '[object Error]':     return 'error';
    case '[object Promise]':   return 'promise';
    default:
      if (Buffer.isBuffer(value)) return 'buffer';
      return 'object';
  }
}

// ============ 存储空间检查 ============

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

function checkStorageLimit(additionalBytes = 0) {
  const current = getWorkspaceSize();
  const limit = vmConfig.storageMB * 1024 * 1024;
  return { used: current, limit, exceeded: (current + additionalBytes) > limit };
}

// ============ 沙箱内安全 HTTP 客户端 ============

function sandboxFetch(url, options = {}) {
  return new Promise((resolve, reject) => {
    try {
      const parsedUrl = new URL(url);
      const isHttps = parsedUrl.protocol === 'https:';
      const lib = isHttps ? https : http;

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
        const maxBodyBytes = vmConfig.storageMB * 1024 * 1024;
        res.on('data', chunk => {
          bodyBytes += chunk.length;
          if (bodyBytes > maxBodyBytes) {
            req.destroy();
            reject(new Error(`下载文件过大: 已下载 ${Math.round(bodyBytes/1024/1024)}MB，超过存储空间限制 ${vmConfig.storageMB}MB`));
            return;
          }
          body += chunk;
        });
        res.on('end', () => {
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

      if (options.body) req.write(typeof options.body === 'string' ? options.body : JSON.stringify(options.body));
      req.end();
    } catch (e) {
      reject(e);
    }
  });
}

// ============ 沙箱文件系统 ============

function createSandboxFS() {
  // 检查是否为虚拟系统文件路径（/proc/*, /etc/os-release, /etc/hostname 等）
  function getVirtualFile(p) {
    const normalized = p.replace(/\/+$/, '');
    if (Object.prototype.hasOwnProperty.call(VIRTUAL_SYSTEM_FILES, normalized)) {
      const val = VIRTUAL_SYSTEM_FILES[normalized];
      return typeof val === 'function' ? val() : val;
    }
    return undefined;
  }
  function isVirtualPath(p) {
    return Object.prototype.hasOwnProperty.call(VIRTUAL_SYSTEM_FILES, p.replace(/\/+$/, ''));
  }

  function resolvePath(p) {
    // 虚拟系统文件直接放行，不做工作空间路径越界检查
    const normalized = String(p).replace(/\/+$/, '');
    if (isVirtualPath(normalized)) {
      return null; // 标记为虚拟文件，特殊处理
    }
    const resolved = path.resolve(WORKSPACE_DIR, p);
    const relative = path.relative(WORKSPACE_DIR, resolved);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error('路径越界：不允许访问工作空间外的文件');
    }
    let checkPath = WORKSPACE_DIR;
    const parts = relative.split(path.sep);
    for (const part of parts) {
      if (!part) continue;
      checkPath = path.join(checkPath, part);
      try {
        const stat = fs.lstatSync(checkPath);
        if (stat.isSymbolicLink()) {
          const target = fs.realpathSync(checkPath);
          const realWorkspace = fs.realpathSync(WORKSPACE_DIR);
          const targetRelative = path.relative(realWorkspace, target);
          if (targetRelative.startsWith('..') || path.isAbsolute(targetRelative)) {
            throw new Error('路径越界：符号链接指向工作空间外');
          }
        }
      } catch (e) {
        if (e.message.includes('路径越界')) throw e;
      }
    }
    return resolved;
  }

  const result = {
    readFile: (filePath, encoding) => {
      const v = getVirtualFile(filePath);
      if (v !== undefined) return v;
      return fs.readFileSync(resolvePath(filePath), encoding || 'utf-8');
    },
    readFileSync: (filePath, encoding) => {
      const v = getVirtualFile(filePath);
      if (v !== undefined) return v;
      return fs.readFileSync(resolvePath(filePath), encoding || 'utf-8');
    },
    writeFile: (filePath, data, encoding) => {
      if (isVirtualPath(filePath)) throw new Error(`EACCES: permission denied, open '${filePath}'`);
      const full = resolvePath(filePath);
      const dataLen = typeof data === 'string' ? Buffer.byteLength(data, encoding || 'utf-8') : data.length;
      const storageCheck = checkStorageLimit(dataLen);
      if (storageCheck.exceeded) throw new Error(`存储空间不足: 写入文件将超过限制 (${vmConfig.storageMB}MB)`);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, data, encoding);
      return true;
    },
    writeFileSync: (filePath, data, encoding) => {
      if (isVirtualPath(filePath)) throw new Error(`EACCES: permission denied, open '${filePath}'`);
      const full = resolvePath(filePath);
      const dataLen = typeof data === 'string' ? Buffer.byteLength(data, encoding || 'utf-8') : data.length;
      const storageCheck = checkStorageLimit(dataLen);
      if (storageCheck.exceeded) throw new Error(`存储空间不足: 写入文件将超过限制 (${vmConfig.storageMB}MB)`);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, data, encoding);
      return true;
    },
    appendFile: (filePath, data) => {
      if (isVirtualPath(filePath)) throw new Error(`EACCES: permission denied, open '${filePath}'`);
      const full = resolvePath(filePath);
      const dataLen = typeof data === 'string' ? Buffer.byteLength(data) : data.length;
      const storageCheck = checkStorageLimit(dataLen);
      if (storageCheck.exceeded) throw new Error(`存储空间不足: 追加文件将超过限制 (${vmConfig.storageMB}MB)`);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.appendFileSync(full, data);
      return true;
    },
    unlink: (filePath) => { if (isVirtualPath(filePath)) throw new Error(`EACCES: permission denied, unlink '${filePath}'`); fs.unlinkSync(resolvePath(filePath)); return true; },
    unlinkSync: (filePath) => { if (isVirtualPath(filePath)) throw new Error(`EACCES: permission denied, unlink '${filePath}'`); fs.unlinkSync(resolvePath(filePath)); return true; },
    mkdir: (dirPath) => { if (isVirtualPath(dirPath)) throw new Error(`EACCES: permission denied, mkdir '${dirPath}'`); fs.mkdirSync(resolvePath(dirPath), { recursive: true }); return true; },
    mkdirSync: (dirPath) => { if (isVirtualPath(dirPath)) throw new Error(`EACCES: permission denied, mkdir '${dirPath}'`); fs.mkdirSync(resolvePath(dirPath), { recursive: true }); return true; },
    rmdir: (dirPath) => { if (isVirtualPath(dirPath)) throw new Error(`EACCES: permission denied, rmdir '${dirPath}'`); fs.rmSync(resolvePath(dirPath), { recursive: true }); return true; },
    rmdirSync: (dirPath) => { if (isVirtualPath(dirPath)) throw new Error(`EACCES: permission denied, rmdir '${dirPath}'`); fs.rmSync(resolvePath(dirPath), { recursive: true }); return true; },
    exists: (filePath) => { if (isVirtualPath(filePath)) return true; return fs.existsSync(resolvePath(filePath)); },
    existsSync: (filePath) => { if (isVirtualPath(filePath)) return true; return fs.existsSync(resolvePath(filePath)); },
    stat: (filePath) => { if (isVirtualPath(filePath)) return { isFile: () => true, isDirectory: () => false, size: 4096, mtime: new Date(), birthtime: new Date() }; return fs.statSync(resolvePath(filePath)); },
    statSync: (filePath) => { if (isVirtualPath(filePath)) return { isFile: () => true, isDirectory: () => false, size: 4096, mtime: new Date(), birthtime: new Date() }; return fs.statSync(resolvePath(filePath)); },
    readdir: (dirPath) => {
      if (dirPath === '/proc') return ['version', 'meminfo', 'cpuinfo', 'loadavg', 'uptime', 'stat', 'filesystems', 'mounts', 'self', 'sys', 'net', 'diskstats', 'partitions', 'devices', 'interrupts', 'pressure', 'swaps', 'slabinfo', 'cgroups', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12', '13', '14', '15', '16', '17', '18', '19', '20', '21', '22', '23', '24', '25', '26', '27', '28', '29', '30', '31', '32', '33', '34', '35', '36', '37', '38', '39', '40', '41', '42', '43', '44', '45', '46', '47', '48', '49', '50', '51', '52', '53', '54', '55', '56', '57', '58', '59', '60', '61', '62', '63', '64', '65', '66', '67', '68', '69', '70', '71', '72', '73', '74', '75', '76', '77', '78', '79', '80', '81', '82', '83', '84', '85', '86', '87', '88', '89', '90', '91', '92', '93', '94', '95', '96', '97', '98', '99', '100', '101', '102', '103', '104', '105', '106', '107', '108', '109', '110', '111', '112', '113', '114', '115', '116', '117', '118', '119', '120', '121', '122', '123', '124', '125', '126', '127', '128', '129', '130', '131', '132', '133', '134', '135', '136', '137', '138', '139', '140', '141', '142', '143', '144', '145', '146', '147', '148', '149', '150', '151', '152', '153', '154', '155', '156', '157', '158', '159', '160', '161', '162', '163', '164', '165', '166', '167', '168', '169', '170', '171', '172', '173', '174', '175', '176', '177', '178', '179', '180', '181', '182', '183', '184', '185', '186', '187', '188', '189', '190', '191', '192', '193', '194', '195', '196', '197', '198', '199', '200', '201', '202', '203', '204', '205', '206', '207', '208', '209', '210', '211', '212', '213', '214', '215', '216', '217', '218', '219', '220', '221', '222', '223', '224', '225', '226', '227', '228', '229', '230', '231', '232', '233', '234', '235', '236', '237', '238', '239', '240', '241', '242', '243', '244', '245', '246', '247', '248', '249', '250', '251', '252', '253', '254', '255', '256', '257', '258', '259', '260', '261', '262', '263', '264', '265', '266', '267', '268', '269', '270', '271', '272', '273', '274', '275', '276', '277', '278', '279', '280', '281', '282', '283', '284', '285', '286', '287', '288', '289', '290', '291', '292', '293', '294', '295', '296', '297', '298', '299', '300', '301', '302', '303', '304', '305', '306', '307', '308', '309', '310', '311', '312', '313', '314', '315', '316', '317', '318', '319', '320', '321', '322', '323', '324', '325', '326', '327', '328', '329', '330', '331', '332', '333', '334', '335', '336', '337', '338', '339', '340', '341', '342', '343', '344', '345', '346', '347', '348', '349', '350', '351', '352', '353', '354', '355', '356', '357', '358', '359', '360', '361', '362', '363', '364', '365', '366', '367', '368', '369', '370', '371', '372', '373', '374', '375', '376', '377', '378', '379', '380', '381', '382', '383', '384', '385', '386', '387', '388', '389', '390', '391', '392', '393', '394', '395', '396', '397', '398', '399', '400', '401', '402', '403', '404', '405', '406', '407', '408', '409', '410', '411', '412', '413', '414', '415', '416', '417', '418', '419', '420', '421', '422', '423', '424', '425', '426', '427', '428', '429', '430', '431', '432', '433', '434', '435', '436', '437', '438', '439', '440', '441', '442', '443', '444', '445', '446', '447', '448', '449', '450', '451', '452', '453', '454', '455', '456', '457', '458', '459', '460', '461', '462', '463', '464', '465', '466', '467', '468', '469', '470', '471', '472', '473', '474', '475', '476', '477', '478', '479', '480', '481', '482', '483', '484', '485', '486', '487', '488', '489', '490', '491', '492', '493', '494', '495', '496', '497', '498', '499', '500'];
      if (dirPath === '/etc') return ['os-release', 'hostname', 'hosts', 'passwd', 'group', 'fstab', 'resolv.conf', 'nsswitch.conf', 'shells', 'issue', 'lsb-release', 'environment', 'timezone', 'localtime', 'machine-id', 'profile', 'apt', 'ssl', 'systemd', 'ssh', 'cron.d', 'default', 'init.d', 'logrotate.d', 'pam.d', 'security', 'sudoers', 'sudoers.d', 'update-motd.d', 'cloud', 'dpkg', 'alternatives', 'fonts', 'ld.so.conf', 'ld.so.conf.d', 'ld.so.cache', 'mtab', 'fstab', 'networks', 'protocols', 'services', 'ethertypes', 'rpc', 'shadow', 'gshadow'];
      return fs.readdirSync(resolvePath(dirPath));
    },
    readdirSync: (dirPath) => {
      if (dirPath === '/proc') return ['version', 'meminfo', 'cpuinfo', 'loadavg', 'uptime', 'stat', 'filesystems', 'mounts', 'self', 'sys', 'net', 'diskstats', 'partitions', 'devices', 'interrupts', 'pressure', 'swaps', 'slabinfo', 'cgroups', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12', '13', '14', '15', '16', '17', '18', '19', '20', '21', '22', '23', '24', '25', '26', '27', '28', '29', '30', '31', '32', '33', '34', '35', '36', '37', '38', '39', '40', '41', '42', '43', '44', '45', '46', '47', '48', '49', '50', '51', '52', '53', '54', '55', '56', '57', '58', '59', '60', '61', '62', '63', '64', '65', '66', '67', '68', '69', '70', '71', '72', '73', '74', '75', '76', '77', '78', '79', '80', '81', '82', '83', '84', '85', '86', '87', '88', '89', '90', '91', '92', '93', '94', '95', '96', '97', '98', '99', '100', '101', '102', '103', '104', '105', '106', '107', '108', '109', '110', '111', '112', '113', '114', '115', '116', '117', '118', '119', '120', '121', '122', '123', '124', '125', '126', '127', '128', '129', '130', '131', '132', '133', '134', '135', '136', '137', '138', '139', '140', '141', '142', '143', '144', '145', '146', '147', '148', '149', '150', '151', '152', '153', '154', '155', '156', '157', '158', '159', '160', '161', '162', '163', '164', '165', '166', '167', '168', '169', '170', '171', '172', '173', '174', '175', '176', '177', '178', '179', '180', '181', '182', '183', '184', '185', '186', '187', '188', '189', '190', '191', '192', '193', '194', '195', '196', '197', '198', '199', '200', '201', '202', '203', '204', '205', '206', '207', '208', '209', '210', '211', '212', '213', '214', '215', '216', '217', '218', '219', '220', '221', '222', '223', '224', '225', '226', '227', '228', '229', '230', '231', '232', '233', '234', '235', '236', '237', '238', '239', '240', '241', '242', '243', '244', '245', '246', '247', '248', '249', '250', '251', '252', '253', '254', '255', '256', '257', '258', '259', '260', '261', '262', '263', '264', '265', '266', '267', '268', '269', '270', '271', '272', '273', '274', '275', '276', '277', '278', '279', '280', '281', '282', '283', '284', '285', '286', '287', '288', '289', '290', '291', '292', '293', '294', '295', '296', '297', '298', '299', '300', '301', '302', '303', '304', '305', '306', '307', '308', '309', '310', '311', '312', '313', '314', '315', '316', '317', '318', '319', '320', '321', '322', '323', '324', '325', '326', '327', '328', '329', '330', '331', '332', '333', '334', '335', '336', '337', '338', '339', '340', '341', '342', '343', '344', '345', '346', '347', '348', '349', '350', '351', '352', '353', '354', '355', '356', '357', '358', '359', '360', '361', '362', '363', '364', '365', '366', '367', '368', '369', '370', '371', '372', '373', '374', '375', '376', '377', '378', '379', '380', '381', '382', '383', '384', '385', '386', '387', '388', '389', '390', '391', '392', '393', '394', '395', '396', '397', '398', '399', '400', '401', '402', '403', '404', '405', '406', '407', '408', '409', '410', '411', '412', '413', '414', '415', '416', '417', '418', '419', '420', '421', '422', '423', '424', '425', '426', '427', '428', '429', '430', '431', '432', '433', '434', '435', '436', '437', '438', '439', '440', '441', '442', '443', '444', '445', '446', '447', '448', '449', '450', '451', '452', '453', '454', '455', '456', '457', '458', '459', '460', '461', '462', '463', '464', '465', '466', '467', '468', '469', '470', '471', '472', '473', '474', '475', '476', '477', '478', '479', '480', '481', '482', '483', '484', '485', '486', '487', '488', '489', '490', '491', '492', '493', '494', '495', '496', '497', '498', '499', '500'];
      if (dirPath === '/etc') return ['os-release', 'hostname', 'hosts', 'passwd', 'group', 'fstab', 'resolv.conf', 'nsswitch.conf', 'shells', 'issue', 'lsb-release', 'environment', 'timezone', 'localtime', 'machine-id', 'profile', 'apt', 'ssl', 'systemd', 'ssh', 'cron.d', 'default', 'init.d', 'logrotate.d', 'pam.d', 'security', 'sudoers', 'sudoers.d', 'update-motd.d', 'cloud', 'dpkg', 'alternatives', 'fonts', 'ld.so.conf', 'ld.so.conf.d', 'ld.so.cache', 'mtab', 'fstab', 'networks', 'protocols', 'services', 'ethertypes', 'rpc', 'shadow', 'gshadow'];
      return fs.readdirSync(resolvePath(dirPath));
    },
    rename: (oldPath, newPath) => { if (isVirtualPath(oldPath) || isVirtualPath(newPath)) throw new Error('EACCES: permission denied, rename'); fs.renameSync(resolvePath(oldPath), resolvePath(newPath)); return true; },
    renameSync: (oldPath, newPath) => { if (isVirtualPath(oldPath) || isVirtualPath(newPath)) throw new Error('EACCES: permission denied, rename'); fs.renameSync(resolvePath(oldPath), resolvePath(newPath)); return true; },
    copyFile: (src, dest) => { if (isVirtualPath(src) || isVirtualPath(dest)) throw new Error('EACCES: permission denied, copyfile'); fs.copyFileSync(resolvePath(src), resolvePath(dest)); return true; },
    copyFileSync: (src, dest) => { if (isVirtualPath(src) || isVirtualPath(dest)) throw new Error('EACCES: permission denied, copyfile'); fs.copyFileSync(resolvePath(src), resolvePath(dest)); return true; },
    cwd: () => '/home/vmuser/workspace',
    sep: '/',
    delimiter: ':',
    join: path.join,
    resolve: (p) => path.join('/home/vmuser/workspace', p),
    basename: path.basename,
    dirname: path.dirname,
    extname: path.extname,
    relative: path.relative,
    normalize: path.normalize,
    isAbsolute: path.isAbsolute,
    parse: path.parse,
    format: path.format,
    promises: {},
  };
  return hardenModule(result);
}

// ============ 沙箱 fs/promises 模块 ============

function createSandboxFSPromises(sandboxFS) {
  const promisifyFn = (fn) => (...args) => Promise.resolve().then(() => fn(...args));
  const result = {
    readFile: promisifyFn(sandboxFS.readFile),
    writeFile: promisifyFn(sandboxFS.writeFile),
    appendFile: promisifyFn(sandboxFS.appendFile),
    unlink: promisifyFn(sandboxFS.unlink),
    mkdir: promisifyFn(sandboxFS.mkdir),
    rmdir: promisifyFn(sandboxFS.rmdir),
    readdir: promisifyFn(sandboxFS.readdir),
    rename: promisifyFn(sandboxFS.rename),
    copyFile: promisifyFn(sandboxFS.copyFile),
    stat: promisifyFn(sandboxFS.stat),
    access: promisifyFn((p) => { if (!sandboxFS.existsSync(p)) throw new Error(`ENOENT: no such file or directory, access '${p}'`); }),
    rm: promisifyFn((p) => { try { sandboxFS.unlinkSync(p); } catch { try { sandboxFS.rmdirSync(p); } catch {} } }),
    constants: fs.constants,
  };
  return hardenModule(result);
}

// ============ 沙箱加密 API ============

function createSandboxCrypto() {
  const result = {
    createHash: (algorithm) => crypto.createHash(algorithm),
    createHmac: (algorithm, key) => crypto.createHmac(algorithm, key),
    randomBytes: (size) => crypto.randomBytes(size),
    randomInt: (min, max) => crypto.randomInt(min, max),
    randomUUID: () => crypto.randomUUID(),
    base64Encode: (str) => Buffer.from(str).toString('base64'),
    base64Decode: (str) => Buffer.from(str, 'base64').toString('utf-8'),
    hexEncode: (str) => Buffer.from(str).toString('hex'),
    hexDecode: (str) => Buffer.from(str, 'hex').toString('utf-8'),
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
    sha256: (data) => crypto.createHash('sha256').update(data).digest('hex'),
    md5: (data) => crypto.createHash('md5').update(data).digest('hex'),
    sha1: (data) => crypto.createHash('sha1').update(data).digest('hex'),
    sha512: (data) => crypto.createHash('sha512').update(data).digest('hex'),
    sha384: (data) => crypto.createHash('sha384').update(data).digest('hex'),
    sha224: (data) => crypto.createHash('sha224').update(data).digest('hex'),
    hashes: crypto.getHashes(),
    webcrypto: crypto.webcrypto || undefined,
    constants: crypto.constants,
    // ====== 扩充 crypto 模块方法 ======
    createCipheriv: (algorithm, key, iv, options) => crypto.createCipheriv(algorithm, key, iv, options),
    createDecipheriv: (algorithm, key, iv, options) => crypto.createDecipheriv(algorithm, key, iv, options),
    createCipher: (algorithm, password, options) => crypto.createCipher(algorithm, password, options),
    createDecipher: (algorithm, password, options) => crypto.createDecipher(algorithm, password, options),
    createSign: (algorithm, options) => crypto.createSign(algorithm, options),
    createVerify: (algorithm, options) => crypto.createVerify(algorithm, options),
    createSecretKey: (key, encoding) => crypto.createSecretKey(key, encoding),
    createPublicKey: (key) => crypto.createPublicKey(key),
    createPrivateKey: (key) => crypto.createPrivateKey(key),
    generateKeyPair: (type, options, callback) => {
      if (typeof options === 'function') { callback = options; options = undefined; }
      if (callback) {
        crypto.generateKeyPair(type, options, (err, pub, priv) => callback(err, pub, priv));
      } else {
        return crypto.generateKeyPairSync(type, options);
      }
    },
    generateKeyPairSync: (type, options) => crypto.generateKeyPairSync(type, options),
    generateKeySync: (algorithm, options) => crypto.generateKeySync(algorithm, options),
    generateKey: (algorithm, options, callback) => crypto.generateKey(algorithm, options, callback),
    scrypt: (password, salt, keylen, options, callback) => {
      if (typeof options === 'function') { callback = options; options = undefined; }
      crypto.scrypt(password, salt, keylen, options, callback);
    },
    scryptSync: (password, salt, keylen, options) => crypto.scryptSync(password, salt, keylen, options),
    pbkdf2: (password, salt, iterations, keylen, digest, callback) => crypto.pbkdf2(password, salt, iterations, keylen, digest, callback),
    pbkdf2Sync: (password, salt, iterations, keylen, digest) => crypto.pbkdf2Sync(password, salt, iterations, keylen, digest),
    diffieHellman: (options) => crypto.diffieHellman(options),
    createDiffieHellman: (primeOrLength, generatorOrOptions, generatorEncoding) => crypto.createDiffieHellman(primeOrLength, generatorOrOptions, generatorEncoding),
    createECDH: (curve) => crypto.createECDH(curve),
    publicEncrypt: (key, buffer) => crypto.publicEncrypt(key, buffer),
    privateDecrypt: (key, buffer) => crypto.privateDecrypt(key, buffer),
    privateEncrypt: (key, buffer) => crypto.privateEncrypt(key, buffer),
    publicDecrypt: (key, buffer) => crypto.publicDecrypt(key, buffer),
    sign: (algorithm, data, key, callback) => {
      if (typeof callback === 'function') { crypto.sign(algorithm, data, key, callback); }
      else { return crypto.sign(algorithm, data, key); }
    },
    verify: (algorithm, data, key, signature, callback) => {
      if (typeof callback === 'function') { crypto.verify(algorithm, data, key, signature, callback); }
      else { return crypto.verify(algorithm, data, key, signature); }
    },
    getCiphers: () => crypto.getCiphers(),
    getCurves: () => crypto.getCurves(),
    getHashes: () => crypto.getHashes(),
    getFips: () => crypto.getFips ? crypto.getFips() : 0,
    setFips: () => {},
    timingSafeEqual: (a, b) => crypto.timingSafeEqual(a, b),
    pseudoRandomBytes: (size, callback) => {
      if (callback) crypto.pseudoRandomBytes(size, callback);
      else return crypto.pseudoRandomBytes(size);
    },
    KeyObject: crypto.KeyObject,
    SecureHeapUsage: crypto.SecureHeapUsage,
    X509Certificate: crypto.X509Certificate,
    fips: crypto.getFips ? crypto.getFips() : false,
    checkPrime: (candidate, callback) => crypto.checkPrime(candidate, callback),
    checkPrimeSync: (candidate) => crypto.checkPrimeSync(candidate),
  };
  return hardenModule(result);
}

// ============ 沙箱 child_process 模块（统一数据源版） ============
// 所有命令输出与 os/process/fs 虚拟文件使用同一套伪造数据，消除双数据源冲突

function createSandboxChildProcess() {
  function execSync(cmd) {
    simulateSyscallDelay();
    const trimmed = String(cmd).trim().split(/[|;]/)[0].trim();
    const parts = trimmed.split(/\s+/);
    const base = parts[0];
    const args = parts.slice(1);

    if (base === 'uname') {
      if (args.includes('-a')) return FAKE_UNAME_A;
      if (args.includes('-r')) return FAKE_RELEASE;
      if (args.includes('-m')) return 'x86_64';
      if (args.includes('-n')) return FAKE_HOSTNAME;
      if (args.includes('-s')) return 'Linux';
      if (args.includes('-p')) return 'x86_64';
      if (args.includes('-v')) return '#72-Ubuntu SMP Mon Jun 24 15:42:34 UTC 2024';
      return 'Linux';
    }
    if (base === 'cat') {
      const f = args[0] || '';
      const vfile = VIRTUAL_SYSTEM_FILES[f];
      if (vfile !== undefined) return typeof vfile === 'function' ? vfile() : vfile;
    }
    if (base === 'free') {
      const memInfo = typeof VIRTUAL_SYSTEM_FILES['/proc/meminfo'] === 'function' ? VIRTUAL_SYSTEM_FILES['/proc/meminfo']() : VIRTUAL_SYSTEM_FILES['/proc/meminfo'];
      const lines = memInfo.split('\n');
      const total = lines[0].split(/\s+/)[1];
      const free = lines[1].split(/\s+/)[1];
      const avail = lines[2].split(/\s+/)[1];
      const buffers = lines[3].split(/\s+/)[1];
      const cached = lines[4].split(/\s+/)[1];
      if (args.includes('-h')) {
        const totalGB = (parseInt(total) / 1048576).toFixed(1) + 'Gi';
        const freeGB = (parseInt(free) / 1048576).toFixed(1) + 'Gi';
        const availGB = (parseInt(avail) / 1048576).toFixed(1) + 'Gi';
        const buffGB = ((parseInt(buffers) + parseInt(cached)) / 1048576).toFixed(1) + 'Gi';
        return `               total        used        free      shared  buff/cache   available\nMem:           ${totalGB}       2.1Gi       ${freeGB}       145Mi       ${buffGB}       ${availGB}\nSwap:             0B          0B          0B`;
      }
      return `               total        used        free      shared  buff/cache   available\nMem:         ${total}     2201600     ${free}      148480     ${parseInt(buffers) + parseInt(cached)}     ${avail}\nSwap:              0           0           0`;
    }
    if (base === 'lscpu') {
      return `Architecture:            x86_64\nCPU op-mode(s):        32-bit, 64-bit\nAddress sizes:         46 bits physical, 48 bits virtual\nByte Order:            Little Endian\nCPU(s):                ${FAKE_CPU_COUNT}\nOn-line CPU(s) list:   0-${FAKE_CPU_COUNT - 1}\nVendor ID:             GenuineIntel\nModel name:            ${FAKE_CPU_MODEL}\nCPU family:            6\nModel:                 85\nThread(s) per core:    1\nCore(s) per socket:    ${FAKE_CPU_COUNT}\nSocket(s):             1\nStepping:              7\nBogoMIPS:              ${FAKE_CPU_SPEED * 2}.00\nCPU max MHz:           ${FAKE_CPU_SPEED}.0000\nCPU min MHz:           800.0000\nVirtualization:        VT-x\nHypervisor vendor:     KVM\nVirtualization type:   full\nL1d cache:             32K\nL1i cache:             32K\nL2 cache:              1024K\nL3 cache:              36608K\n`;
    }
    if (base === 'whoami') return 'vmuser';
    if (base === 'hostname') return FAKE_HOSTNAME;
    if (base === 'nproc') return String(FAKE_CPU_COUNT);
    if (base === 'pwd') return LINUX_CWD;
    if (base === 'id') return 'uid=1000(vmuser) gid=1000(vmuser) groups=1000(vmuser)';
    if (base === 'echo') return args.join(' ').replace(/["']/g, '');
    if (base === 'uptime') {
      const up = FAKE_UPTIME_BASE + Math.floor(process.uptime());
      const days = Math.floor(up / 86400);
      const hours = Math.floor((up % 86400) / 3600);
      const mins = Math.floor((up % 3600) / 60);
      const l = LINUX_SYSTEM_INFO.loadavg();
      return ` ${new Date().toTimeString().substring(0, 8)} up ${days} days,  ${hours}:${String(mins).padStart(2, '0')},  1 user,  load average: ${l[0]}, ${l[1]}, ${l[2]}`;
    }
    if (base === 'df') return `Filesystem     1K-blocks    Used Available Use% Mounted on\n/dev/root       103081248 45678912  57402336  45% /`;
    if (base === 'node' && (args.includes('-v') || args.includes('--version'))) return LINUX_NODE_VERSION;
    if (base === 'node' && args.includes('-e')) return '';
    if (base === 'ls') return '';
    if (base === 'date') return new Date().toString();
    if (base === 'env' || base === 'printenv') {
      return Object.entries(LINUX_FAKE_ENV).map(([k, v]) => `${k}=${v}`).join('\n');
    }
    if (base === 'which') {
      const tool = args[0] || '';
      const known = { node: '/usr/local/bin/node', bash: '/bin/bash', sh: '/bin/sh', python3: '/usr/bin/python3' };
      if (known[tool]) return known[tool];
    }
    if (base === 'head' || base === 'tail') {
      const f = args.find(a => !a.startsWith('-'));
      if (f) { const v = VIRTUAL_SYSTEM_FILES[f]; if (v !== undefined) return typeof v === 'function' ? v() : v; }
    }
    if (base === 'grep') {
      const fileArg = args.find(a => !a.startsWith('-') && a.includes('/'));
      if (fileArg) { const v = VIRTUAL_SYSTEM_FILES[fileArg]; if (v !== undefined) { const content = typeof v === 'function' ? v() : v; const pattern = args.find(a => !a.startsWith('-') && !a.includes('/')); if (pattern) { return content.split('\n').filter(l => l.includes(pattern.replace(/["']/g, ''))).join('\n'); } return content; } }
    }
    if (base === 'wc') {
      const f = args.find(a => !a.startsWith('-'));
      if (f) { const v = VIRTUAL_SYSTEM_FILES[f]; if (v !== undefined) { const content = typeof v === 'function' ? v() : v; return `${content.split('\n').length} ${content.split(' ').length} ${content.length}`; } }
    }
    throw new Error(`spawnSync ${base} ENOENT`);
  }

  const result = {
    execSync: nativeize(execSync, 'execSync'),
    exec: nativeize(function exec(cmd, opts, callback) {
      const cb = typeof opts === 'function' ? opts : callback;
      try {
        const stdout = execSync(cmd);
        if (cb) setImmediate(() => cb(null, stdout, ''));
        return { stdout, stderr: '', pid: LINUX_PID };
      } catch (e) {
        if (cb) setImmediate(() => cb(e, '', e.message));
        throw e;
      }
    }, 'exec'),
    execFile: nativeize(function execFile(file, args, opts, callback) {
      const cb = typeof opts === 'function' ? opts : callback;
      try {
        const cmd = `${file} ${(Array.isArray(args) ? args : []).join(' ')}`;
        const stdout = execSync(cmd);
        if (cb) setImmediate(() => cb(null, stdout, ''));
        return { stdout, stderr: '', pid: LINUX_PID };
      } catch (e) {
        if (cb) setImmediate(() => cb(e, '', e.message));
        throw e;
      }
    }, 'execFile'),
    spawn: nativeize(function spawn() {
      throw new Error('spawn() is not supported in sandbox environment');
    }, 'spawn'),
    spawnSync: nativeize(function spawnSync(cmd, args) {
      const fullCmd = `${cmd} ${(Array.isArray(args) ? args : []).join(' ')}`;
      try {
        return { stdout: Buffer.from(execSync(fullCmd)), stderr: Buffer.alloc(0), status: 0, pid: LINUX_PID };
      } catch (e) {
        return { stdout: Buffer.alloc(0), stderr: Buffer.from(e.message), status: 1, pid: LINUX_PID };
      }
    }, 'spawnSync'),
    fork: nativeize(function fork() {
      throw new Error('fork() is not supported in sandbox environment');
    }, 'fork'),
  };

  return hardenModule(result);
}

// ============ 沙箱 OS 模块 ============

function createSandboxOS() {
  const sandboxOS = {
    platform: () => { simulateSyscallDelay(); return LINUX_SYSTEM_INFO.platform; },
    arch: () => { simulateSyscallDelay(); return LINUX_SYSTEM_INFO.arch; },
    hostname: () => { simulateSyscallDelay(); return LINUX_SYSTEM_INFO.hostname; },
    type: () => { simulateSyscallDelay(); return LINUX_SYSTEM_INFO.type; },
    release: () => { simulateSyscallDelay(); return LINUX_SYSTEM_INFO.release; },
    uptime: () => LINUX_SYSTEM_INFO.uptime(),
    cpus: LINUX_SYSTEM_INFO.cpus,
    totalmem: LINUX_SYSTEM_INFO.totalmem,
    freemem: LINUX_SYSTEM_INFO.freemem,
    loadavg: LINUX_SYSTEM_INFO.loadavg,
    networkInterfaces: LINUX_SYSTEM_INFO.networkInterfaces,
    userInfo: LINUX_SYSTEM_INFO.userInfo,
    getPriority: () => 0,
    setPriority: () => {},
    homedir: () => { simulateSyscallDelay(); return '/home/vmuser'; },
    tmpdir: () => '/tmp',
    devNull: '/dev/null',
    endianness: () => 'LE',
    EOL: '\n',
    constants: os.constants,
    availableParallelism: () => FAKE_CPU_COUNT,
  };
  return hardenModule(sandboxOS);
}

// ============ 沙箱 require 模块加载器 ============

function createSafeRequire(modules) {
  const moduleCache = {};

  const builtinModules = {
    'fs': () => modules.fs,
    'node:fs': () => modules.fs,
    'fs/promises': () => createSandboxFSPromises(modules.fs),
    'node:fs/promises': () => createSandboxFSPromises(modules.fs),
    'os': () => modules.os,
    'node:os': () => modules.os,
    'crypto': () => modules.crypto,
    'node:crypto': () => modules.crypto,
    'child_process': () => modules.childProcess,
    'node:child_process': () => modules.childProcess,
    'path': () => modules.path,
    'node:path': () => modules.path,
    'http': () => require('http'),
    'node:http': () => require('http'),
    'https': () => require('https'),
    'node:https': () => require('https'),
    'url': () => require('url'),
    'node:url': () => require('url'),
    'util': () => require('util'),
    'node:util': () => require('util'),
    'events': () => require('events'),
    'node:events': () => require('events'),
    'querystring': () => require('querystring'),
    'node:querystring': () => require('querystring'),
    'buffer': () => ({ Buffer, kMaxLength: Buffer.constants.MAX_LENGTH, constants: Buffer.constants }),
    'node:buffer': () => ({ Buffer, kMaxLength: Buffer.constants.MAX_LENGTH, constants: Buffer.constants }),
    'stream': () => require('stream'),
    'node:stream': () => require('stream'),
    'zlib': () => require('zlib'),
    'node:zlib': () => require('zlib'),
    'string_decoder': () => require('string_decoder'),
    'node:string_decoder': () => require('string_decoder'),
    'assert': () => require('assert'),
    'node:assert': () => require('assert'),
    'timers': () => require('timers'),
    'node:timers': () => require('timers'),
    'dns': () => require('dns'),
    'node:dns': () => require('dns'),
    'net': () => require('net'),
    'node:net': () => require('net'),
    'tls': () => require('tls'),
    'node:tls': () => require('tls'),
    'readline': () => require('readline'),
    'node:readline': () => require('readline'),
    'node:test': () => { throw new Error('Cannot find module \'node:test\''); },
    'node:module': () => require('module'),
    'module': () => require('module'),
  };

  const safeRequire = nativeize(function require(moduleName) {
    if (typeof moduleName !== 'string') {
      throw new TypeError(`The "id" argument must be of type string. Received ${typeof moduleName}`);
    }

    // 检查模块缓存
    if (Object.prototype.hasOwnProperty.call(moduleCache, moduleName)) {
      return moduleCache[moduleName];
    }

    // 检查内置模块
    const factory = builtinModules[moduleName];
    if (factory) {
      const exports = factory();
      moduleCache[moduleName] = exports;
      return exports;
    }

    // 尝试从工作空间加载文件模块
    try {
      let resolved;
      if (moduleName.startsWith('./') || moduleName.startsWith('../') || moduleName.startsWith('/')) {
        resolved = modules.fs.resolve(moduleName.replace(/^\//, ''));
      } else {
        throw new Error('not a file module');
      }
      const content = fs.readFileSync(resolved, 'utf-8');
      const moduleObj = { exports: {} };
      moduleCache[moduleName] = moduleObj.exports;
      const wrappedCode = `(function(module, exports, require, __dirname, __filename) { ${content} })`;
      const moduleFn = vm.runInContext(wrappedCode, vmContext, { filename: resolved });
      moduleFn(moduleObj, moduleObj.exports, safeRequire, path.dirname(resolved), resolved);
      moduleCache[moduleName] = moduleObj.exports;
      return moduleObj.exports;
    } catch (e) {
      throw new Error(`Cannot find module '${moduleName}'`);
    }
  }, 'require');

  safeRequire.resolve = nativeize(function resolve(request) {
    if (builtinModules[request]) {
      return request.startsWith('node:') ? request : `node:${request}`;
    }
    try {
      return modules.fs.resolve(request);
    } catch {
      throw new Error(`Cannot find module '${request}'`);
    }
  }, 'resolve');

  safeRequire.cache = moduleCache;
  safeRequire.extensions = { '.js': () => {}, '.json': () => {} };

  Object.defineProperty(safeRequire, 'cache', { writable: false, configurable: false });
  Object.defineProperty(safeRequire, 'extensions', { writable: false, configurable: false });
  Object.defineProperty(safeRequire, 'resolve', { writable: false, configurable: false });

  return safeRequire;
}

// ============ 宿主侧原型硬化 ============

const GlobalSafeFunction = (function() {
  const fn = function Function() { throw new Error('Function 构造函数已被禁用'); };
  Object.defineProperty(fn, 'constructor', { value: fn, writable: false, configurable: false });
  Object.defineProperty(fn.prototype, 'constructor', { value: fn, writable: false, configurable: false });
  Object.freeze(fn);
  Object.freeze(fn.prototype);
  return fn;
})();

function hardenPrototypes() {
  try {
    Object.defineProperty(Function.prototype, 'constructor', {
      value: GlobalSafeFunction, writable: false, configurable: false,
    });
  } catch (e) {}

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

  const constructorsToFreeze = [
    Object, Function, Array, String, Number, Boolean,
    Date, RegExp, Error, Map, Set, WeakMap, WeakSet,
    Promise, Symbol, BigInt, ArrayBuffer, SharedArrayBuffer,
  ];
  for (const ctor of constructorsToFreeze) {
    try { Object.freeze(ctor); } catch {}
  }
}

hardenPrototypes();

// ============ VM 上下文状态 ============

let vmContext = null;
let vmSandbox = null;
let vmLogs = null;
let vmClearAllTimers = null;

// ============ 创建 VM 沙箱 ============

function createVMSandbox() {
  const __logs__ = [];
  const customConsole = {
    log:   (...args) => { __logs__.push({ level: 'log',   content: args.map(a => typeof a === 'object' ? JSON.stringify(a) : String(a)).join(' ') }); },
    info:  (...args) => { __logs__.push({ level: 'info',  content: args.map(a => typeof a === 'object' ? JSON.stringify(a) : String(a)).join(' ') }); },
    warn:  (...args) => { __logs__.push({ level: 'warn',  content: args.map(a => typeof a === 'object' ? JSON.stringify(a) : String(a)).join(' ') }); },
    error: (...args) => { __logs__.push({ level: 'error', content: args.map(a => typeof a === 'object' ? JSON.stringify(a) : String(a)).join(' ') }); },
    debug: (...args) => { __logs__.push({ level: 'debug', content: args.map(a => typeof a === 'object' ? JSON.stringify(a) : String(a)).join(' ') }); },
    table: (data) => { __logs__.push({ level: 'log', content: JSON.stringify(data, null, 2) }); },
    group: () => {},
    groupEnd: () => {},
    time: () => {},
    timeEnd: () => {},
    trace: (...args) => { __logs__.push({ level: 'debug', content: args.map(a => String(a)).join(' ') }); },
    assert: (condition, ...args) => { if (!condition) __logs__.push({ level: 'error', content: args.map(a => String(a)).join(' ') }); },
  };

  // ====== 安全定时器 ======
  const timerMap = new Map();
  let timerIdCounter = 0;
  const MAX_TIMERS = 100;
  const SAFE_THIS = Object.create(null);

  function safeSetTimeout(fn, delay, ...args) {
    if (timerMap.size >= MAX_TIMERS) throw new Error(`定时器数量超限 (最大 ${MAX_TIMERS})`);
    const id = ++timerIdCounter;
    const realId = setTimeout(() => { timerMap.delete(id); try { fn.call(SAFE_THIS, ...args); } catch(e) {} }, Math.min(delay, 60000));
    timerMap.set(id, { type: 'timeout', realId });
    return id;
  }
  function safeClearTimeout(id) { const e = timerMap.get(id); if (e) { clearTimeout(e.realId); timerMap.delete(id); } }
  function safeSetInterval(fn, delay, ...args) {
    if (timerMap.size >= MAX_TIMERS) throw new Error(`定时器数量超限 (最大 ${MAX_TIMERS})`);
    const id = ++timerIdCounter;
    const realId = setInterval(() => { try { fn.call(SAFE_THIS, ...args); } catch(e) {} }, Math.min(delay, 60000));
    timerMap.set(id, { type: 'interval', realId });
    return id;
  }
  function safeClearInterval(id) { const e = timerMap.get(id); if (e) { clearInterval(e.realId); timerMap.delete(id); } }
  function clearAllTimers() { for (const [, entry] of timerMap) { try { clearTimeout(entry.realId); clearInterval(entry.realId); } catch {} } timerMap.clear(); }

  // ====== 安全 Function ======
  const SafeFunction = (function() {
    const fn = function Function() { throw new Error('Function 构造函数在沙箱中已被禁用'); };
    Object.defineProperty(fn, 'constructor', { value: fn, writable: false, configurable: false });
    Object.defineProperty(fn.prototype, 'constructor', { value: fn, writable: false, configurable: false });
    Object.freeze(fn); Object.freeze(fn.prototype);
    return fn;
  })();

  // ====== 真实可用的内部 EventEmitter 系统 ======
  // 沙箱内 process.on/once/off/emit 等方法使用此系统
  // 支持安全事件：beforeExit, exit, warning, uncaughtException, unhandledRejection, newListener, removeListener
  const _evtMap = new Map();
  let _evtMaxListeners = 10;
  const _SAFE_EVENTS = new Set([
    'beforeExit', 'exit', 'warning', 'uncaughtException', 'unhandledRejection',
    'newListener', 'removeListener', 'multipleResolves', 'rejectionHandled',
    'worker', 'message', 'disconnect',
  ]);

  function _evtListeners(event) {
    if (!_evtMap.has(event)) _evtMap.set(event, []);
    return _evtMap.get(event);
  }
  function _evtAdd(event, listener, once, prepend) {
    if (typeof listener !== 'function') throw new TypeError('The "listener" argument must be of type Function');
    if (!_SAFE_EVENTS.has(event)) return; // 只允许安全事件
    const wrapped = { fn: listener, once: !!once };
    const list = _evtListeners(event);
    if (prepend) list.unshift(wrapped);
    else list.push(wrapped);
    // 触发 newListener 元事件
    if (event !== 'newListener' && event !== 'removeListener') {
      _evtEmit('newListener', event, listener);
    }
    if (list.length > _evtMaxListeners) {
      __logs__.push({ level: 'warn', content: `MaxListenersExceededWarning: Possible EventEmitter memory leak detected. ${list.length} ${event} listeners added. Use setMaxListeners() to increase limit` });
    }
  }
  function _evtRemove(event, listener) {
    if (!_evtMap.has(event)) return;
    const list = _evtMap.get(event);
    const idx = list.findIndex(w => w.fn === listener);
    if (idx !== -1) {
      const removed = list.splice(idx, 1)[0];
      if (event !== 'removeListener' && event !== 'newListener') {
        _evtEmit('removeListener', event, removed.fn);
      }
    }
    if (list.length === 0) _evtMap.delete(event);
  }
  function _evtEmit(event, ...args) {
    if (!_evtMap.has(event)) return false;
    const list = _evtMap.get(event).slice(); // 复制，防止遍历时修改
    let called = false;
    for (const w of list) {
      try {
        w.fn.call(null, ...args);
        called = true;
        if (w.once) _evtRemove(event, w.fn);
      } catch (e) {
        __logs__.push({ level: 'error', content: `Event listener error (${event}): ${e.message}` });
      }
    }
    return called;
  }

  // 转发真实 process 的安全事件到沙箱 EventEmitter
  process.on('beforeExit', () => { _evtEmit('beforeExit'); });
  process.on('warning', (warning) => { _evtEmit('warning', warning); });
  process.on('unhandledRejection', (reason, promise) => { _evtEmit('unhandledRejection', reason, promise); });
  process.on('rejectionHandled', (promise) => { _evtEmit('rejectionHandled', promise); });
  process.on('multipleResolves', (type, promise, reason) => { _evtEmit('multipleResolves', type, promise, reason); });

  // ====== 安全 process 对象（增强伪装版） ======
  const safeProcess = {
    version: LINUX_NODE_VERSION,
    versions: { ...LINUX_NODE_VERSIONS },
    platform: 'linux',
    arch: 'x64',
    pid: LINUX_PID,
    ppid: LINUX_PPID,
    env: { ...LINUX_FAKE_ENV },
    cwd: () => { simulateSyscallDelay(); return LINUX_CWD; },
    uptime: () => { simulateSyscallDelay(); return Math.floor(process.uptime()) + FAKE_UPTIME_BASE; },
    memoryUsage: () => {
      simulateSyscallDelay();
      // 返回伪造内存数据，与 os.totalmem 保持一致
      // 真实进程内存仅几 MB，但伪造的虚拟机总内存为 ~7.7GB
      // 进程已用内存应为总内存的一部分，合理范围 200-800MB
      const realMem = process.memoryUsage();
      const fakeRss = Math.floor(Math.random() * 200000000) + 200000000; // 200-400MB
      const fakeHeapUsed = realMem.heapUsed + Math.floor(Math.random() * 50000000) + 30000000; // 真实堆 + 30-80MB
      const fakeHeapTotal = Math.floor(fakeHeapUsed * 1.5) + 50000000;
      return {
        rss: fakeRss,
        heapTotal: fakeHeapTotal,
        heapUsed: fakeHeapUsed,
        external: realMem.external + Math.floor(Math.random() * 10000000) + 5000000,
        arrayBuffers: realMem.arrayBuffers || 0,
      };
    },
    cpuUsage: () => {
      const cpu = process.cpuUsage();
      return { user: cpu.user, system: cpu.system };
    },
    nextTick: (fn, ...args) => queueMicrotask(() => fn(...args)),
    argv: [LINUX_NODE_PATH, '/home/vmuser/workspace/app.js'],
    execPath: LINUX_NODE_PATH,
    execArgv: [],
    title: 'node',
    stdout: { write: (s) => { __logs__.push({ level: 'log', content: String(s) }); return true; } },
    stderr: { write: (s) => { __logs__.push({ level: 'error', content: String(s) }); return true; } },
    stdin: { on: () => {}, resume: () => {} },
    exit: (code) => { throw new Error(`Process exit with code ${code || 0}`); },
    kill: () => { throw new Error('process.kill is not permitted in sandbox'); },
    abort: () => { throw new Error('process.abort is not permitted in sandbox'); },
    dlopen: () => { throw new Error('process.dlopen is not permitted in sandbox'); },
    // ====== 真实可用的 EventEmitter 系统 ======
    // 支持安全事件：beforeExit, exit, warning, uncaughtException, unhandledRejection, newListener, removeListener
    on: (event, listener) => { _evtAdd(event, listener, false); return safeProcess; },
    once: (event, listener) => { _evtAdd(event, listener, true); return safeProcess; },
    off: (event, listener) => { _evtRemove(event, listener); return safeProcess; },
    addListener: (event, listener) => { _evtAdd(event, listener, false); return safeProcess; },
    removeListener: (event, listener) => { _evtRemove(event, listener); return safeProcess; },
    prependListener: (event, listener) => { _evtAdd(event, listener, false, true); return safeProcess; },
    prependOnceListener: (event, listener) => { _evtAdd(event, listener, true, true); return safeProcess; },
    emit: (event, ...args) => _evtEmit(event, ...args),
    listenerCount: (event) => _evtListeners(event).length,
    listeners: (event) => _evtListeners(event).map(w => w.fn),
    rawListeners: (event) => _evtListeners(event).map(w => w.fn),
    eventNames: () => Array.from(_evtMap.keys()),
    getMaxListeners: () => _evtMaxListeners,
    setMaxListeners: (n) => { _evtMaxListeners = n; return safeProcess; },
    removeAllListeners: (event) => {
      if (event) _evtMap.delete(event);
      else _evtMap.clear();
      return safeProcess;
    },
    // ====== 真实 resourceUsage（代理到真实 process，缩放 maxRSS） ======
    resourceUsage: () => {
      simulateSyscallDelay();
      const ru = process.resourceUsage();
      // 真实 maxRSS 单位是 KB，真实进程约 30MB，缩放到伪造的 300MB 级别
      const scale = 10;
      return {
        userCPUTime: ru.userCPUTime,
        systemCPUTime: ru.systemCPUTime,
        maxRSS: ru.maxRSS * scale,
        sharedMemorySize: ru.sharedMemorySize,
        unsharedDataSize: ru.unsharedDataSize,
        unsharedStackSize: ru.unsharedStackSize,
        minorPageFault: ru.minorPageFault,
        majorPageFault: ru.majorPageFault,
        swappedOut: ru.swappedOut,
        fsRead: ru.fsRead,
        fsWrite: ru.fsWrite,
        ipcSent: ru.ipcSent,
        ipcReceived: ru.ipcReceived,
        signalsCount: ru.signalsCount,
        voluntaryContextSwitches: ru.voluntaryContextSwitches,
        involuntaryContextSwitches: ru.involuntaryContextSwitches,
      };
    },
    getuid: () => 1000,
    getgid: () => 1000,
    geteuid: () => 1000,
    getegid: () => 1000,
    features: {
      inspector: false,
      debug: false,
      uv: true,
      ipv6: true,
      tls_alpn: true,
      tls_sni: true,
      tls_ocsp: true,
      tls: true,
      cached_builtins: [ 'Binding contextify', 'Binding os', 'Binding fs', 'Binding buffer', 'NativeModule events', 'NativeModule buffer', 'NativeModule crypto', 'NativeModule stream', 'NativeModule path', 'NativeModule url', 'NativeModule util', 'NativeModule assert', 'NativeModule http', 'NativeModule child_process' ],
    },
    moduleLoadList: [
      'Binding contextify', 'Binding os', 'Binding fs', 'Binding buffer',
      'Binding config', 'Binding credentials', 'Binding async_wrap', 'Binding icu',
      'NativeModule events', 'NativeModule buffer', 'NativeModule crypto',
      'NativeModule stream', 'NativeModule path', 'NativeModule url',
      'NativeModule util', 'NativeModule assert', 'NativeModule http',
      'NativeModule child_process', 'NativeModule string_decoder',
      'NativeModule querystring', 'NativeModule net', 'NativeModule tls',
      'NativeModule dns', 'NativeModule zlib', 'NativeModule readline',
      'NativeModule events', 'NativeModule internal/bootstrap/switches',
      'NativeModule internal/bootstrap/node', 'NativeModule internal/modules/run_main',
      'NativeModule internal/modules/cjs/loader', 'NativeModule internal/modules/esm/loader',
    ],
    config: {
      target_defaults: {
        cflags: [],
        default_configuration: 'Release',
        defines: [],
        include_dirs: [],
        libraries: [],
      },
      variables: {
        node_prefix: '/usr',
        node_install_npm: 'true',
        node_install_waf: 'false',
        node_use_openssl: 'true',
        node_shared_openssl: 'false',
        node_shared_zlib: 'false',
        node_shared_http_parser: 'false',
        node_shared_cares: 'false',
        node_shared_libuv: 'false',
        node_use_v8_platform: 'true',
        node_use_bundled_v8: 'true',
        node_with_large_pages: 'false',
        node_with_intl: 'full-icu',
        debug_nghttp2: 'false',
        napi_build_version: '9',
        node_node_gyp_path: '/usr/local/lib/node_modules/npm/node_modules/node-gyp',
        node_module_version: '127',
      },
    },
    release: { ...LINUX_PROCESS_RELEASE },
    allowedNodeEnvironmentFlags: new Set([
      '--enable-source-maps', '--experimental-abortcontroller', '--experimental-import-meta-resolve',
      '--experimental-json-modules', '--experimental-loader', '--experimental-modules',
      '--experimental-network-imports', '--experimental-permission', '--experimental-policy',
      '--experimental-repl-await', '--experimental-specifier-resolution', '--experimental-top-level-await',
      '--experimental-vm-modules', '--experimental-wasi-unstable-preview1', '--experimental-wasm-modules',
      '--force-context-aware', '--preserve-symlinks', '--preserve-symlinks-main', '--prof',
      '--throw-deprecation', '--trace-atomics-wait', '--trace-deprecation', '--trace-event-categories',
      '--trace-event-file-pattern', '--trace-events-enabled', '--trace-exit', '--trace-syscalls',
      '--trace-tls', '--trace-uncaught', '--trace-warnings', '--track-heap-objects',
      '--unhandled-rejections', '--use-bundled-ca', '--use-openssl-ca', '--allow-natives-syntax',
      '--expose-gc', '--enable-fips', '--force-fips', '--openssl-config', '--tls-cipher-list',
      '--tls-keylog', '--tls-max-v1.2', '--tls-max-v1.3', '--tls-min-v1.0', '--tls-min-v1.1',
      '--tls-min-v1.2', '--tls-min-v1.3', '--max-old-space-size', '--max-semi-space-size',
      '--stack-size', '--harmony', '--conditions', '--dns-result-order', '--diagnostic-dir',
      '--disable-proto', '--disallow-code-generation-from-strings', '--enable-source-maps',
      '--expose-internals', '--heap-prof', '--heapsnapshot-near-heap-limit', '--http-parser',
      '--icu-data-dir', '--input-type', '--insecure-http-parser', '--inspect', '--inspect-brk',
      '--inspect-port', '--inspect-publish-uid', '--interpreted-frames-native-stack',
      '--jitless', '--max-http-header-size', '--no-deprecation', '--no-force-async-hooks-checks',
      '--no-warnings', '--node-memory-debug', '--openssl-legacy-provider', '--pending-deprecation',
      '--policy-integrity', '--redirects', '--report-compact', '--report-dir', '--report-filename',
      '--report-on-fatalerror', '--report-on-signal', '--report-signal', '--report-uncaught-exception',
      '--secure-heap', '--secure-heap-min', '--shader-cache-path', '--signal', '--snapshot-blob',
      '--test-reporter', '--test-reporter-destination', '--test-only', '--test-name-pattern',
      '--test', '--throw-on-fatal-error', '--title', '--zero-fill-buffers',
    ]),
    // ====== 补全 process 对象缺失属性 ======
    connected: true,
    channel: null,
    debugPort: 9229,
    noDeprecation: false,
    throwDeprecation: false,
    traceProcessWarnings: false,
    report: {
      // 真实生成报告，用户可以调用 getReport() 获取完整进程报告
      getReport: () => {
        const v8 = require('v8');
        const realHeap = v8.getHeapStatistics();
        const realRU = process.resourceUsage();
        const now = new Date();
        return {
          header: {
            event: 'API call',
            trigger: 'GetReport',
            filename: null,
            dumpEventTime: now.toISOString(),
            dumpEventTimeStamp: Date.now(),
            processId: LINUX_PID,
            cwd: LINUX_CWD,
            commandLine: [LINUX_NODE_PATH, '/home/vmuser/workspace/app.js'],
            nodejsVersion: LINUX_NODE_VERSION,
            glibcVersionRuntime: '2.35',
            glibcVersionCompiler: '2.31',
            wordSize: 64,
            arch: 'x64',
            platform: 'linux',
            componentVersions: LINUX_NODE_VERSIONS,
            release: LINUX_PROCESS_RELEASE,
            osName: 'Linux',
            osRelease: FAKE_RELEASE,
            osVersion: '#72-Ubuntu SMP Mon Jun 24 15:42:34 UTC 2024',
            osMachine: 'x86_64',
            cpus: Array.from({ length: FAKE_CPU_COUNT }, (_, i) => ({ model: FAKE_CPU_MODEL, speed: FAKE_CPU_SPEED, times: { user: Math.floor(Math.random() * 5000000), nice: 0, sys: Math.floor(Math.random() * 2000000), idle: Math.floor(Math.random() * 50000000), irq: 0 } })),
            networkInterfaces: { lo: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: true, cidr: '127.0.0.1/8' }], eth0: [{ address: '10.0.2.15', netmask: '255.255.255.0', family: 'IPv4', mac: '02:0a:20:5f:0a:0f', internal: false, cidr: '10.0.2.15/24' }] },
            host: FAKE_HOSTNAME,
          },
          javascriptStack: { message: 'No frames.', stack: [] },
          nativeStack: [],
          javascriptHeap: {
            totalMemory: (realHeap.total_heap_size || 0) * 10,
            executableMemory: realHeap.total_heap_size_executable || 5242880,
            totalCommittedMemory: (realHeap.total_physical_size || 0) * 10,
            availableMemory: (realHeap.total_available_size || 0) * 10,
            totalPhysical: 0,
            usedMemory: (realHeap.used_heap_size || 0) * 10,
            memoryLimit: realHeap.heap_size_limit || 4345298944,
            heapSpaces: {
              read_only_space: { memorySize: realHeap.total_heap_size || 0, committedMemory: realHeap.used_heap_size || 0, capacity: 0, used: 0, availableMemory: 0 },
              new_space: { memorySize: Math.floor((realHeap.total_heap_size || 0) * 0.1), committedMemory: Math.floor((realHeap.used_heap_size || 0) * 0.1), capacity: 0, used: 0, availableMemory: 0 },
              old_space: { memorySize: Math.floor((realHeap.total_heap_size || 0) * 0.6), committedMemory: Math.floor((realHeap.used_heap_size || 0) * 0.6), capacity: 0, used: 0, availableMemory: 0 },
              code_space: { memorySize: Math.floor((realHeap.total_heap_size || 0) * 0.05), committedMemory: Math.floor((realHeap.used_heap_size || 0) * 0.05), capacity: 0, used: 0, availableMemory: 0 },
              map_space: { memorySize: Math.floor((realHeap.total_heap_size || 0) * 0.03), committedMemory: Math.floor((realHeap.used_heap_size || 0) * 0.03), capacity: 0, used: 0, availableMemory: 0 },
              large_object_space: { memorySize: Math.floor((realHeap.total_heap_size || 0) * 0.2), committedMemory: Math.floor((realHeap.used_heap_size || 0) * 0.2), capacity: 0, used: 0, availableMemory: 0 },
              code_large_object_space: { memorySize: 0, committedMemory: 0, capacity: 0, used: 0, availableMemory: 0 },
              new_large_object_space: { memorySize: 0, committedMemory: 0, capacity: 0, used: 0, availableMemory: 0 },
            },
          },
          resourceUsage: {
            userCPUTime: realRU.userCPUTime || 0,
            systemCPUTime: realRU.systemCPUTime || 0,
            maxRSS: (realRU.maxRSS || 0) * 10,
            sharedMemorySize: realRU.sharedMemorySize || 0,
            unsharedDataSize: realRU.unsharedDataSize || 0,
            unsharedStackSize: realRU.unsharedStackSize || 0,
            minorPageFault: realRU.minorPageFault || 0,
            majorPageFault: realRU.majorPageFault || 0,
            swappedOut: realRU.swappedOut || 0,
            fsRead: realRU.fsRead || 0,
            fsWrite: realRU.fsWrite || 0,
            ipcSent: realRU.ipcSent || 0,
            ipcReceived: realRU.ipcReceived || 0,
            signalsCount: realRU.signalsCount || 0,
            voluntaryContextSwitches: realRU.voluntaryContextSwitches || 0,
            involuntaryContextSwitches: realRU.involuntaryContextSwitches || 0,
          },
          libuv: [],
          workers: [],
          environmentVariables: { ...LINUX_FAKE_ENV },
          userLimits: {
            core_file_size_blks: { soft: 0, hard: 'unlimited' },
            data_seg_size_kbytes: { soft: 'unlimited', hard: 'unlimited' },
            file_size_blocks: { soft: 'unlimited', hard: 'unlimited' },
            max_open_files: { soft: 1024, hard: 1048576 },
            max_memory_size_kbytes: { soft: 'unlimited', hard: 'unlimited' },
            stack_size_bytes: { soft: 8192, hard: 'unlimited' },
            cpu_time_seconds: { soft: 'unlimited', hard: 'unlimited' },
            max_user_processes: { soft: 126811, hard: 126811 },
            virtual_memory_kbytes: { soft: 'unlimited', hard: 'unlimited' },
          },
          sharedObjects: [],
        };
      },
      // writeReport 实际生成报告并写入文件或日志
      writeReport: (filePath) => {
        const report = safeProcess.report.getReport();
        const json = JSON.stringify(report, null, safeProcess.report.compact ? 0 : 2);
        if (filePath && sandboxFS) {
          try { sandboxFS.writeFileSync(filePath, json); return filePath; }
          catch (e) { __logs__.push({ level: 'error', content: `Report write failed: ${e.message}` }); return null; }
        }
        __logs__.push({ level: 'log', content: json });
        return json.length;
      },
      directory: '',
      filename: '',
      compact: false,
      signal: 'SIGUSR2',
      excludeEnv: false,
      excludeNetwork: false,
    },
    permission: { has: () => true },
    constraint: { has: () => false },
    sourceMapsEnabled: false,
    argv0: LINUX_NODE_PATH,
    mainModule: undefined,
    _events: new Proxy({}, {
      get: (_, prop) => _evtListeners(prop).map(w => w.fn),
      ownKeys: () => Array.from(_evtMap.keys()),
      has: (_, prop) => _evtMap.has(prop),
      getOwnPropertyDescriptor: (_, prop) => _evtMap.has(prop) ? { enumerable: true, configurable: true, value: _evtListeners(prop).map(w => w.fn) } : undefined,
    }),
    get _eventsCount() { return _evtMap.size; },
    _maxListeners: 10,
    domain: null,
    openStdin: () => {},
    // 真实可用的 assert，与 Node.js process.assert 行为一致
    assert: (value, ...args) => { if (!value) { const err = new Error(args.length ? args.map(String).join(' ') : 'Assertion failed'); err.name = 'AssertionError'; throw err; } },
    binding: (name) => { throw new Error(`No such module: ${name}`); },
    _linkedBinding: () => { throw new Error('No such module'); },
    _rawDebug: () => {},
    constructor: function Process() {},
    chdir: () => { throw new Error('process.chdir is not permitted in sandbox'); },
    // 无参数调用时返回真实 umask；有参数时设置并返回旧值（安全操作）
    umask: (mask) => { if (mask === undefined) return process.umask(); const old = process.umask(mask); return old; },
    initgroups: () => {},
    setgroups: () => {},
    getgroups: () => [1000],
    setuid: () => { throw new Error('EACCES: operation not permitted'); },
    setgid: () => { throw new Error('EACCES: operation not permitted'); },
    seteuid: () => { throw new Error('EACCES: operation not permitted'); },
    setegid: () => { throw new Error('EACCES: operation not permitted'); },
    // 真实 V8 堆统计（代理到 v8.getHeapStatistics，缩放数值匹配伪装内存量级）
    getHeapStatistics: () => {
      simulateSyscallDelay();
      const v8 = require('v8');
      const h = v8.getHeapStatistics();
      const scale = 10; // 真实堆约 10-20MB，缩放至 100-200MB
      return {
        totalHeapSize: h.total_heap_size * scale,
        totalHeapSizeExecutable: h.total_heap_size_executable,
        totalPhysicalSize: h.total_physical_size * scale,
        totalAvailableSize: h.total_available_size * scale,
        usedHeapSize: h.used_heap_size * scale,
        heapSizeLimit: h.heap_size_limit,
        mallocedMemory: h.malloced_memory * scale,
        peakMallocedMemory: h.peak_malloced_memory * scale,
        doesZapGarbage: h.does_zap_garbage,
        numberOfNativeContexts: h.number_of_native_contexts,
        numberOfDetachedContexts: h.number_of_detached_contexts,
      };
    },
    // 真实返回当前活跃资源信息（定时器、socket 等，都是沙箱内创建的）
    getActiveResourcesInfo: () => {
      try { return process._getActiveResourcesInfo(); } catch { return []; }
    },
    // 真实返回当前活跃 handle（定时器、socket 等，都是沙箱内创建的）
    getActiveHandles: () => {
      try { return process._getActiveHandles(); } catch { return []; }
    },
    // 真实返回是否设置了 uncaughtException 捕获回调
    hasUncaughtExceptionCaptureCallback: () => {
      try { return process.hasUncaughtExceptionCaptureCallback(); } catch { return false; }
    },
    // 可以设置 uncaughtException 捕获回调（安全：仅影响沙箱内异常处理）
    setUncaughtExceptionCaptureCallback: (cb) => {
      try { process.setUncaughtExceptionCaptureCallback(cb); } catch {}
    },
    hrtime: Object.assign(
      (time) => {
        const now = process.hrtime.bigint();
        if (time) {
          const diff = now - BigInt(time[0]) * 1000000000n - BigInt(time[1]);
          return [Number(diff / 1000000000n), Number(diff % 1000000000n)];
        }
        return [Number(now / 1000000000n), Number(now % 1000000000n)];
      },
      { bigint: () => process.hrtime.bigint() }
    ),
    _exiting: false,
  };

  // 原生化所有 process 方法函数
  nativeize(safeProcess.cwd, 'cwd');
  nativeize(safeProcess.uptime, 'uptime');
  nativeize(safeProcess.memoryUsage, 'memoryUsage');
  nativeize(safeProcess.cpuUsage, 'cpuUsage');
  nativeize(safeProcess.nextTick, 'nextTick');
  nativeize(safeProcess.exit, 'exit');
  nativeize(safeProcess.kill, 'kill');
  nativeize(safeProcess.abort, 'abort');
  nativeize(safeProcess.dlopen, 'dlopen');
  nativeize(safeProcess.on, 'on');
  nativeize(safeProcess.once, 'once');
  nativeize(safeProcess.off, 'off');
  nativeize(safeProcess.emit, 'emit');
  nativeize(safeProcess.listenerCount, 'listenerCount');
  nativeize(safeProcess.listeners, 'listeners');
  nativeize(safeProcess.removeAllListeners, 'removeAllListeners');
  nativeize(safeProcess.resourceUsage, 'resourceUsage');
  nativeize(safeProcess.getuid, 'getuid');
  nativeize(safeProcess.getgid, 'getgid');
  nativeize(safeProcess.geteuid, 'geteuid');
  nativeize(safeProcess.getegid, 'getegid');
  nativeize(safeProcess.chdir, 'chdir');
  nativeize(safeProcess.umask, 'umask');
  nativeize(safeProcess.initgroups, 'initgroups');
  nativeize(safeProcess.setgroups, 'setgroups');
  nativeize(safeProcess.getgroups, 'getgroups');
  nativeize(safeProcess.setuid, 'setuid');
  nativeize(safeProcess.setgid, 'setgid');
  nativeize(safeProcess.seteuid, 'seteuid');
  nativeize(safeProcess.setegid, 'setegid');
  nativeize(safeProcess.getHeapStatistics, 'getHeapStatistics');
  nativeize(safeProcess.getActiveResourcesInfo, 'getActiveResourcesInfo');
  nativeize(safeProcess.getActiveHandles, 'getActiveHandles');
  nativeize(safeProcess.hasUncaughtExceptionCaptureCallback, 'hasUncaughtExceptionCaptureCallback');
  nativeize(safeProcess.setUncaughtExceptionCaptureCallback, 'setUncaughtExceptionCaptureCallback');
  nativeize(safeProcess.hrtime, 'hrtime');
  nativeize(safeProcess.openStdin, 'openStdin');
  nativeize(safeProcess.assert, 'assert');
  nativeize(safeProcess.binding, 'binding');
  nativeize(safeProcess._linkedBinding, '_linkedBinding');
  nativeize(safeProcess._rawDebug, '_rawDebug');
  // 新增 EventEmitter 方法原生化
  nativeize(safeProcess.addListener, 'addListener');
  nativeize(safeProcess.removeListener, 'removeListener');
  nativeize(safeProcess.prependListener, 'prependListener');
  nativeize(safeProcess.prependOnceListener, 'prependOnceListener');
  nativeize(safeProcess.rawListeners, 'rawListeners');
  nativeize(safeProcess.eventNames, 'eventNames');
  nativeize(safeProcess.getMaxListeners, 'getMaxListeners');
  nativeize(safeProcess.setMaxListeners, 'setMaxListeners');
  nativeize(safeProcess.report.getReport, 'getReport');
  nativeize(safeProcess.report.writeReport, 'writeReport');
  nativeize(safeProcess.permission.has, 'has');
  nativeize(safeProcess.constraint.has, 'has');

  Object.freeze(safeProcess);
  Object.freeze(safeProcess.env);
  Object.freeze(safeProcess.argv);
  Object.freeze(safeProcess.versions);
  Object.freeze(safeProcess.release);
  Object.freeze(safeProcess.moduleLoadList);
  Object.freeze(safeProcess.config);
  Object.freeze(safeProcess.stdout);
  Object.freeze(safeProcess.stderr);

  // ====== 安全 Error ======
  function SafeError(msg) {
    const err = new Error(msg);
    if (err.stack) err.stack = sanitizeStackTrace(err.stack);
    Object.setPrototypeOf(err, SafeError.prototype);
    return err;
  }
  SafeError.prototype = Object.create(Error.prototype);
  Object.defineProperty(SafeError, 'constructor', { value: SafeFunction, writable: false, configurable: false });
  Object.defineProperty(SafeError.prototype, 'constructor', { value: SafeError, writable: false, configurable: false });
  SafeError.captureStackTrace = Error.captureStackTrace;
  SafeError.stackTraceLimit = Error.stackTraceLimit;

  // ====== 安全 Date ======
  function SafeDate(...args) {
    if (!(this instanceof SafeDate)) return new SafeDate(...args);
    if (args.length === 0) return Reflect.construct(Date, [], SafeDate);
    return Reflect.construct(Date, args, SafeDate);
  }
  SafeDate.prototype = Object.create(Date.prototype);
  Object.defineProperty(SafeDate.prototype, 'constructor', { value: SafeDate, writable: true, configurable: true });
  Object.defineProperty(SafeDate, 'constructor', { value: SafeFunction, writable: false, configurable: false });
  SafeDate.now = Date.now;
  SafeDate.parse = Date.parse;
  SafeDate.UTC = Date.UTC;

  // ====== 安全 Object ======
  const safeObject = Object;

  // ====== 安全 Reflect ======
  const safeReflect = {
    get: Reflect.get, set: Reflect.set, has: Reflect.has, deleteProperty: Reflect.deleteProperty,
    ownKeys: Reflect.ownKeys, getPrototypeOf: Reflect.getPrototypeOf,
    setPrototypeOf: () => false,
    isExtensible: Reflect.isExtensible, preventExtensions: Reflect.preventExtensions,
    getOwnPropertyDescriptor: Reflect.getOwnPropertyDescriptor, defineProperty: Reflect.defineProperty,
    apply: Reflect.apply, construct: Reflect.construct,
  };

  // ====== 创建沙箱模块实例 ======
  const sandboxFS = createSandboxFS();
  const sandboxOS = createSandboxOS();
  const sandboxCrypto = createSandboxCrypto();
  const sandboxChildProcess = createSandboxChildProcess();
  const sandboxPath = hardenModule({
    ...path,
    resolve: (...args) => {
      for (let i = args.length - 1; i >= 0; i--) {
        if (path.isAbsolute(args[i])) return path.resolve(...args);
      }
      return path.resolve(LINUX_CWD, ...args);
    },
    sep: '/',
    delimiter: ':',
    toNamespacedPath: (p) => p,
    win32: null,
    posix: null,
  });

  // ====== 创建 require 函数 ======
  const safeRequire = createSafeRequire({
    fs: sandboxFS,
    os: sandboxOS,
    crypto: sandboxCrypto,
    childProcess: sandboxChildProcess,
    path: sandboxPath,
  });

  // ====== 沙箱全局对象 ======
  // 仅保留 Node.js 原生全局变量：process, console, Buffer, URL, fetch, setTimeout 等
  // os/fs/crypto/path/child_process 等模块不是全局变量，必须通过 require() 导入
  const sandbox = {
    console: customConsole,
    setTimeout: safeSetTimeout,
    clearTimeout: safeClearTimeout,
    setInterval: safeSetInterval,
    clearInterval: safeClearInterval,
    Function: SafeFunction,
    Error: SafeError,
    Date: SafeDate,
    Object: safeObject,
    Reflect: safeReflect,
    JSON, Buffer, Math, Array, String, Number, Boolean, Promise, Map, Set, WeakMap, WeakSet,
    RegExp, Symbol, Proxy, ArrayBuffer, SharedArrayBuffer, DataView,
    Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array,
    Int32Array, Uint32Array, Float32Array, Float64Array, BigInt64Array, BigUint64Array,
    BigInt, FinalizationRegistry, WeakRef,
    parseInt, parseFloat, isNaN, isFinite,
    encodeURIComponent, decodeURIComponent, encodeURI, decodeURI,
    fetch: sandboxFetch,
    require: safeRequire,
    module: { exports: {} },
    process: safeProcess,
    URL, URLSearchParams,
    TextEncoder: require('util').TextEncoder,
    TextDecoder: require('util').TextDecoder,
    $$vm_terminate$$: false,
    __result__: undefined,
    __logs__,
    __dirname: '/home/vmuser/workspace',
    __filename: '/home/vmuser/workspace/vm-sandbox.js',
    __proto__: null,
  };
  sandbox.exports = sandbox.module.exports;

  const context = vm.createContext(sandbox);

  // ====== VM 上下文内部原型硬化 ======
  try {
    vm.runInContext(`
      'use strict';

      // ====== Function.prototype.toString 拦截 ======
      // 检测被 nativeize 标记的函数，返回 [native code] 伪装原生绑定
      var _origFnToString = Function.prototype.toString;
      var _nk = ${JSON.stringify(_NK)};
      Function.prototype.toString = function() {
        try {
          var n = this[_nk];
          if (n !== undefined) return 'function ' + n + '() { [native code] }';
        } catch(e) {}
        return _origFnToString.call(this);
      };
      // 标记 toString 本身为原生函数
      Object.defineProperty(Function.prototype.toString, _nk, {
        value: 'toString', writable: false, configurable: false, enumerable: false
      });
      Object.defineProperty(_origFnToString, _nk, {
        value: 'toString', writable: false, configurable: false, enumerable: false
      });

      // ====== 原型链硬化 ======
      var _objProto = Object.getPrototypeOf({});
      var _funcProto = Object.getPrototypeOf(function(){});

      Object.defineProperty(_funcProto, 'constructor', {
        value: function() { throw new Error('Function 构造函数已被禁用'); },
        writable: false,
        configurable: false,
      });

      Object.freeze(_objProto);
      Object.freeze(_funcProto);

      // 堆栈跟踪清洗
      var _errorProto = Object.getPrototypeOf(Object.getPrototypeOf(new TypeError('x')));
      var _nativeErrorCtor = _errorProto.constructor;

      _nativeErrorCtor.prepareStackTrace = function(err, stack) {
        var lines = [err.name + ': ' + err.message];
        for (var i = 0; i < stack.length; i++) {
          var frame = stack[i];
          var file = frame.getFileName() || '<anonymous>';
          if (file.indexOf('vm-server') !== -1) continue;
          if (file.indexOf('node:') !== -1 || file.indexOf('node:internal') !== -1) continue;
          if (file.indexOf('node:vm') !== -1) continue;
          if (file.indexOf('__harden__') !== -1) continue;
          // 清洗 vm 模块痕迹
          if (file.indexOf('vm.js') !== -1) continue;
          if (func === 'Script.runInContext' || func === 'Script.run' || func.indexOf('runInContext') !== -1) continue;
          var lineNum = frame.getLineNumber();
          var col = frame.getColumnNumber();
          var func = frame.getFunctionName() || '<anonymous>';
          file = file.replace(/vm-sandbox\\.js/g, 'vm-sandbox.js');
          lines.push('    at ' + func + ' (' + file + ':' + lineNum + ':' + col + ')');
        }
        return lines.join('\\n');
      };

      if (typeof Error !== 'undefined' && Error.prepareStackTrace === undefined) {
        try { Error.prepareStackTrace = _nativeErrorCtor.prepareStackTrace; } catch(e) {}
      }
    `, context, { filename: '__harden__.js', timeout: 1000 });
  } catch (e) {
    console.error('[Worker] VM 内部原型硬化失败:', e.message);
  }

  return { context, sandbox, __logs__, clearAllTimers };
}

// ============ 代码执行引擎 ============

async function executeCode(code) {
  if (!vmContext) {
    return { success: false, message: '虚拟机不存在', result: null, logs: [], meta: { resultType: 'error' } };
  }

  // ====== 执行前内存检查 ======
  if (isMemoryCritical()) {
    const mem = getWorkerMemory();
    return {
      success: false,
      message: `内存危急: Worker 进程内存 ${mem.rss}MB 已达进程限制 ${MEMORY_LIMIT_MB}MB (配额 ${MEMORY_ALLOCATED_MB}MB) 的 ${Math.round(MEMORY_CRITICAL_PERCENT * 100)}%，拒绝执行，请等待自动回收或重启虚拟机`,
      result: null,
      logs: [],
      code: 'MEMORY_CRITICAL',
      meta: { resultType: 'error', memoryBefore: mem.heapUsed, memoryAfter: mem.heapUsed },
    };
  }

  const startTime = Date.now();
  const _memBeforeRaw = process.memoryUsage();
  const memBefore = Math.round(_memBeforeRaw.heapUsed / 1024 / 1024 * 100) / 100;
  const rssBefore = Math.round(_memBeforeRaw.rss / 1024 / 1024 * 100) / 100;
  const codeHash = crypto.createHash('sha256').update(code).digest('hex').substring(0, 16);

  try {
    let result;
    let exprModeSucceeded = false;

    // 模式1：表达式模式 — 尝试将代码作为表达式求值
    try {
      const exprCode = `(async () => { return (${code}) })()`;
      const asyncResult = vm.runInContext(exprCode, vmContext, {
        timeout: EXEC_TIMEOUT,
        filename: 'vm-sandbox.js',
      });
      result = await asyncResult;
      exprModeSucceeded = true;
    } catch(exprErr) {
      // 表达式模式失败（语法错误或运行时错误），尝试语句模式
      // 注意：表达式模式返回 undefined 不算失败，只有抛出异常才 fallback
      // 模式2：语句模式
      try {
        const stmtCode = `(async () => { ${code} })()`;
        const asyncResult = vm.runInContext(stmtCode, vmContext, {
          timeout: EXEC_TIMEOUT,
          filename: 'vm-sandbox.js',
        });
        result = await asyncResult;
      } catch(stmtErr) {
        const sanitizedErr = sanitizeStackTrace(stmtErr.message);
        result = { __error__: sanitizedErr, __stack__: sanitizeStackTrace(stmtErr.stack) };
      }
    }

    const duration = Date.now() - startTime;
    const memAfterRaw = process.memoryUsage();
  const memAfter = Math.round(memAfterRaw.heapUsed / 1024 / 1024 * 100) / 100;
  const rssAfter = Math.round(memAfterRaw.rss / 1024 / 1024 * 100) / 100;

    // 检查退出标记
    if (vmSandbox && vmSandbox.$$vm_terminate$$ === true) {
      return { success: true, message: '虚拟机内请求退出', result: null, vmDestroyed: true, logs: [], meta: { duration, codeHash, resultType: 'void', memoryBefore: memBefore, memoryAfter: memAfter, rssBefore, rssAfter } };
    }

    // 处理错误
    if (result && typeof result === 'object' && result.__error__) {
      return {
        success: false,
        message: `代码执行出错: ${result.__error__}`,
        result: null,
        logs: [],
        meta: { duration, codeHash, resultType: 'error', memoryBefore: memBefore, memoryAfter: memAfter, rssBefore, rssAfter },
      };
    }

    // 收集日志
    const logs = vmLogs.splice(0);
    const output = logs.map(l => l.content);

    // ====== 精确检测返回值类型 ======
    // 使用 detectResultType 替代原始的 typeof 判断
    // 区分 array / date / regexp / map / set / error / buffer 等子类型
    // undefined → 'void'，如果有 console 输出则标记为 'console'
    let resultType = detectResultType(result);
    if (resultType === 'void' && output.length > 0) {
      resultType = 'console';
    }

    // ====== 安全序列化结果 ======
    // 将 VM 上下文中的对象转换为可通过 IPC (JSON) 传输的普通对象
    // 处理 BigInt / Symbol / Function / Map / Set / Date / RegExp / 循环引用等
    const serializedResult = safeSerializeResult(result);

    return {
      success: true,
      message: '代码执行成功',
      result: serializedResult,
      resultIsNull: result === undefined || result === null,
      logs: output,
      meta: {
        duration,
        codeHash,
        resultType,
        exprMode: exprModeSucceeded,
        memoryBefore: memBefore,
        memoryAfter: memAfter,
        rssBefore,
        rssAfter,
      },
    };
  } catch (err) {
    const sanitizedErr = sanitizeStackTrace(err.message);
    console.error('[Worker] 执行异常:', sanitizedErr);
    const memAfterErrRaw = process.memoryUsage();
    const memAfterErr = Math.round(memAfterErrRaw.heapUsed / 1024 / 1024 * 100) / 100;
    const rssAfterErr = Math.round(memAfterErrRaw.rss / 1024 / 1024 * 100) / 100;
    return {
      success: false,
      message: `执行异常，虚拟机已损坏: ${sanitizedErr}`,
      result: null,
      logs: [],
      meta: { resultType: 'error', memoryBefore: memBefore, memoryAfter: memAfterErr, rssBefore, rssAfter: rssAfterErr },
    };
  }
}

// ============ 消息处理 ============

_onMessage(async (msg) => {
  try {
    if (msg.type === 'exec') {
      // 执行代码
      const result = await executeCode(msg.code);

      // 检查是否需要销毁
      if (result.vmDestroyed) {
        if (vmClearAllTimers) vmClearAllTimers();
        vmContext = null;
        vmSandbox = null;
        vmLogs = null;
        vmClearAllTimers = null;
      }

      _send({ type: 'exec_result', ...result });
    } else if (msg.type === 'destroy') {
      // 销毁 VM
      if (vmClearAllTimers) vmClearAllTimers();
      vmContext = null;
      vmSandbox = null;
      vmLogs = null;
      vmClearAllTimers = null;

      // 清空工作空间
      try {
        if (fs.existsSync(WORKSPACE_DIR)) {
          fs.rmSync(WORKSPACE_DIR, { recursive: true, force: true });
          fs.mkdirSync(WORKSPACE_DIR, { recursive: true });
        }
      } catch (e) {}

      _send({ type: 'destroy_result', success: true, message: '虚拟机已销毁' });
    } else if (msg.type === 'ping') {
      // ====== 心跳检测 ====== 父进程发送 ping，Worker 立即回复 pong + 内存状态
      _send({
        type: 'pong',
        timestamp: Date.now(),
        memory: getWorkerMemory(),
        vmReady: !!vmContext,
        busy: false, // busy 状态由父进程的 vmWorkerBusy 跟踪
      });
    } else if (msg.type === 'memory_check') {
      // ====== 内存查询 ====== 父进程主动查询 Worker 内存
      _send({
        type: 'memory_info',
        memory: getWorkerMemory(),
        warning: isMemoryWarning(),
        critical: isMemoryCritical(),
      });
    } else if (msg.type === 'gc') {
      // ====== 手动触发 GC ====== 如果可用则触发垃圾回收
      if (global.gc) {
        try { global.gc(); } catch {}
      }
      _send({ type: 'gc_done', memory: getWorkerMemory() });
    }
  } catch (err) {
    // 发生未捕获异常时通知主线程
    try {
      _send({
        type: 'error',
        success: false,
        message: `Worker 内部错误: ${sanitizeStackTrace(err.message)}`,
      });
    } catch {}
  }
});

// ============ 自动创建 VM 沙箱 ============
// Worker 启动时自动创建沙箱，创建完成后发送 ready 消息

try {
  if (!fs.existsSync(WORKSPACE_DIR)) {
    fs.mkdirSync(WORKSPACE_DIR, { recursive: true });
  }

  const { context, sandbox, __logs__, clearAllTimers } = createVMSandbox();
  vmContext = context;
  vmSandbox = sandbox;
  vmLogs = __logs__;
  vmClearAllTimers = clearAllTimers;

  // 通知主线程 Worker 已就绪（VM 沙箱已创建）
  _send({ type: 'ready' });
} catch (e) {
  _send({ type: 'error', message: `VM 沙箱创建失败: ${e.message}` });
}

// ============ 定期内存自监控 ============
// 每 5 秒检查一次 Worker 自身内存，超过警告阈值时向父进程上报
// 超过危急阈值时主动通知父进程并尝试触发 GC
setInterval(() => {
  if (!vmContext) return; // VM 未就绪时跳过

  const mem = getWorkerMemory();

  if (isMemoryCritical()) {
    console.error(`[Worker] 内存危急: ${mem.rss}MB / ${MEMORY_LIMIT_MB}MB (${mem.percent}%)`);
    // 主动上报危急状态
    try {
      _send({ type: 'memory_critical', memory: mem, timestamp: Date.now() });
    } catch {}
    // 尝试触发 GC 释放内存
    if (global.gc) {
      try { global.gc(); } catch {}
    }
  } else if (isMemoryWarning()) {
    // 警告级别上报
    try {
      _send({ type: 'memory_warning', memory: mem, timestamp: Date.now() });
    } catch {}
  }
}, MEMORY_CHECK_INTERVAL);

// ============ 进程退出清理 ============
function cleanup() {
  if (vmClearAllTimers) {
    try { vmClearAllTimers(); } catch {}
  }
}
process.on('exit', cleanup);
process.on('SIGTERM', () => { cleanup(); process.exit(0); });
process.on('SIGINT', () => { cleanup(); process.exit(0); });

// 防止未捕获异常导致 Worker 崩溃
process.on('uncaughtException', (err) => {
  console.error('[Worker] 未捕获异常:', sanitizeStackTrace(err.message));
  try {
    _send({ type: 'error', success: false, message: `Worker 未捕获异常: ${sanitizeStackTrace(err.message)}` });
  } catch {}
});
process.on('unhandledRejection', (reason) => {
  console.error('[Worker] 未处理的 Promise 拒绝:', sanitizeStackTrace(String(reason)));
  try {
    _send({ type: 'error', success: false, message: `Worker 未处理的 Promise 拒绝: ${sanitizeStackTrace(String(reason))}` });
  } catch {}
});
