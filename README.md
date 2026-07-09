# VM Server — NMT-Node.js 虚拟主机

> 一个基于 Node.js 的沙箱化代码执行平台，集成了守护进程监控、自动恢复、Linux 环境伪装和全方位安全防护。

<p align="center">
  <strong><a href="#中文文档">中文文档</a> ｜  <a href="#english-documentation">English Documentation</a></strong>
</p>

---

## ⚠️ 安全警告 / Security Warning

> ### 🔴 重要：请在使用前仔细阅读以下安全警告
>
> **本项目的沙箱机制基于 Node.js `vm` 模块和 `worker_threads` 实现。Node.js 的 `vm` 模块本身并不是一个安全沙箱，不能完全隔离恶意代码。**
>
> - **不要在生产环境中直接暴露给不受信任的用户**，除非你充分理解其安全风险
> - **默认管理密钥为 `qwerty`**，部署前**必须**修改为强密钥
> - 项目内置了多层安全防护（原型链硬化、Function 构造函数禁用、防逃逸检测等），但**没有任何沙箱是绝对安全的**
> - 如果需要运行真正不受信任的代码，建议在**独立的容器或虚拟机**（如 Docker、Firecracker）中运行本服务
> - 项目包含 Linux 环境伪装功能，这是为了沙箱内的代码无法探测真实宿主环境信息，**不应用于欺骗或误导用户**
> - AI 对话中转接口中可能包含硬编码的 API 密钥，部署前**必须**替换为你自己的密钥
>
> **使用者需自行承担因使用本项目而产生的所有风险。**

---

## 中文文档

### 项目简介

VM Server（NMT-Node.js 虚拟主机）是一个功能完整的 Node.js 沙箱化代码执行平台。它允许用户通过 HTTP API 在隔离的虚拟机环境中执行 JavaScript 代码，同时提供了完善的监控、恢复和安全防护机制。

### 功能特性

#### 核心功能
- **沙箱化代码执行** — 基于 Node.js `vm` 模块 + `worker_threads` 的双重隔离
- **沙箱文件系统** — 独立的工作空间目录，支持文件读写、目录操作
- **网页浏览代理** — 内置 URL 抓取和关键词搜索功能
- **AI 对话中转** — SSE 流式响应的 AI 对话代理
- **加密操作** — SHA-256、HMAC、AES-256-CBC、Base64 等加密工具

#### 安全防护
- **原型链硬化** — 冻结所有关键原型，防止原型链污染攻击
- **Function 构造函数禁用** — 阻止通过 `constructor` 链逃逸
- **Linux 环境伪装** — 完整伪造 `/proc`、`/etc`、`/sys` 系统文件，隐藏真实宿主信息
- **速率限制** — 可配置的 API 请求频率限制
- **角色权限系统** — 基于角色的访问控制（RBAC），支持自定义角色和权限
- **堆栈清理** — 自动清理错误堆栈中的真实路径信息

#### 运维监控
- **守护进程** — 服务器崩溃自动重启（指数退避策略）
- **虚拟机自动恢复** — 检测异常后自动重建虚拟机实例
- **看门狗** — 15 秒健康检查超时强制重启
- **内存监控** — 服务器 + Worker 双重内存监控，OOM 自动终止
- **心跳检测** — Worker 线程心跳机制，挂死自动重启
- **日志轮转** — 10MB/文件 × 5 个，自动轮转
- **崩溃报告** — 自动记录崩溃信息并持久化存储

### 架构设计

```
┌──────────────────────────────────────────────────────────┐
│                    start.sh (启动脚本)                     │
│                          │                                │
│                          ▼                                │
│                 daemon.js (守护进程 v2.2)                  │
│    ┌─────────────────────────────────────────────┐       │
│    │  • 健康检查 (3s)    • 看门狗 (5s)            │       │
│    │  • 指数退避重启     • 虚拟机自动恢复          │       │
│    │  • 内存监控         • 日志轮转               │       │
│    │  • 崩溃报告         • 资源监控               │       │
│    └──────────────────────┬──────────────────────┘       │
│                           │ spawn                        │
│                           ▼                              │
│                 server.js (主服务器)                      │
│    ┌─────────────────────────────────────────────┐       │
│    │  • HTTP API (端口 3000)                      │       │
│    │  • 角色权限系统 (RBAC)                        │       │
│    │  • 速率限制                                   │       │
│    │  • Linux 环境伪装层                           │       │
│    │  • 安全防护 (原型链硬化/防逃逸)                │       │
│    └──────────────────────┬──────────────────────┘       │
│                           │ fork/spawn                   │
│                           ▼                              │
│              vm-worker.js (Worker 线程)                   │
│    ┌─────────────────────────────────────────────┐       │
│    │  • 沙箱代码执行 (vm.Script)                   │       │
│    │  • 内存硬限制 (resourceLimits)                │       │
│    │  • 心跳通信                                   │       │
│    │  • Linux 系统文件伪装 (/proc, /etc)           │       │
│    │  • OOM 自动终止                               │       │
│    └─────────────────────────────────────────────┘       │
└──────────────────────────────────────────────────────────┘
```

### 快速开始

#### 环境要求
- Node.js >= 16.0.0
- macOS / Linux / Windows（推荐 Linux 部署）

#### 安装与启动

```bash
# 克隆仓库
git clone https://github.com/YOUR_USERNAME/vm-server.git
cd vm-server

# 创建日志目录
mkdir -p logs

# 方式一：通过启动脚本（推荐）
bash start.sh start

# 方式二：直接启动守护进程
node daemon.js

# 方式三：直接启动服务器（无守护进程，不推荐生产使用）
node server.js
```

启动后访问 `http://localhost:3000` 即可打开 Web 管理控制台。

#### 启动脚本命令

```bash
bash start.sh start     # 启动服务
bash start.sh stop      # 停止服务
bash start.sh restart   # 重启服务
bash start.sh status    # 查看运行状态
bash start.sh logs      # 查看实时日志
bash start.sh help      # 显示帮助信息
```

### API 文档

访问 `http://localhost:3000/vm/docs` 获取完整的交互式 API 文档。

#### 主要 API 端点

| 方法 | 路径 | 说明 | 权限 |
|------|------|------|------|
| `GET` | `/vm/health` | 健康检查 | 无需认证 |
| `GET` | `/vm/status` | 虚拟机状态 | 无需认证 |
| `GET` | `/vm/docs` | API 文档 | 无需认证 |
| `GET` | `/vm/stream` | SSE 实时推送 | 无需认证 |
| `POST` | `/vm` | 创建虚拟机 | `vm:create` |
| `POST` | `/vm/exec` | 执行代码 | `vm:exec` |
| `POST` | `/vm/destroy` | 销毁虚拟机 | `vm:destroy` |
| `POST` | `/vm/browse` | 浏览/搜索网页 | `vm:browse` |
| `POST` | `/vm/chat` | AI 对话中转 | `vm:chat` |
| `POST` | `/vm/fs` | 文件系统操作 | `vm:fs` |
| `POST` | `/vm/crypto` | 加密操作 | `vm:crypto` |
| `POST` | `/vm/system` | 系统信息 | `vm:system` |
| `POST` | `/vm/metrics` | 性能指标 | `vm:metrics` |
| `POST` | `/vm/config` | 获取/修改配置 | `vm:config` |
| `POST` | `/vm/permissions` | 权限管理 | `vm:permissions` |
| `POST` | `/vm/roles` | 角色管理 | `vm:roles` |
| `POST` | `/vm/ratelimits` | 速率限制管理 | `vm:ratelimits` |
| `POST` | `/vm/security` | 安全日志 | `vm:security` |

#### 认证方式

所有需要认证的接口通过 HTTP Header 传递密钥：

```
key: your-api-key
```

#### 代码执行示例

```bash
curl -X POST http://localhost:3000/vm/exec \
  -H "Content-Type: application/json" \
  -H "key: qwerty" \
  -d '{"daima": "console.log(\"Hello from VM!\"); const x = 1 + 2; x;"}'
```

### 配置说明

#### 服务器配置 (`server.js`)

| 配置项 | 默认值 | 说明 |
|--------|--------|------|
| `PORT` | `3000` | HTTP 服务端口 |
| `AUTH_KEY` | `qwerty` | 管理员密钥（**部署时必须修改**） |
| `EXEC_TIMEOUT` | `30000` | 代码执行超时（毫秒） |
| `MAX_CODE_SIZE` | `512KB` | 单次代码最大体积 |
| `MAX_BODY_SIZE` | `2MB` | 网页抓取最大体积 |
| `MAX_LOG_ENTRIES` | `50000` | 调用日志上限 |

#### 速率限制（运行时可调）

| 配置项 | 默认值 | 说明 |
|--------|--------|------|
| `window` | `60000` | 时间窗口（毫秒） |
| `general` | `200` | 通用请求上限 |
| `exec` | `60` | 代码执行上限 |
| `chat` | `30` | AI 对话上限 |

#### 守护进程配置 (`daemon.js`)

| 配置项 | 默认值 | 说明 |
|--------|--------|------|
| `CHECK_INTERVAL` | `3000` | 健康检查间隔 |
| `RESTART_DELAY_BASE` | `1000` | 初始重启延迟 |
| `RESTART_DELAY_MAX` | `30000` | 最大重启延迟 |
| `WATCHDOG_CHECK_INTERVAL` | `5000` | 看门狗检查间隔 |
| `MEMORY_THRESHOLD` | `512` | 内存警告阈值（MB） |
| `MAX_LOG_SIZE` | `10MB` | 单个日志文件最大大小 |

### 安全建议

1. **修改默认密钥** — 将 `AUTH_KEY` 从 `qwerty` 修改为强随机密钥
2. **替换 AI API 密钥** — 将 `CHAT_UPSTREAM_AUTH` 替换为你自己的 API 密钥
3. **限制网络访问** — 在生产环境中通过防火墙限制访问 IP
4. **使用反向代理** — 通过 Nginx 等反向代理提供 HTTPS 和额外安全层
5. **容器化部署** — 在 Docker 容器中运行以提供额外的隔离层
6. **定期检查日志** — 关注 `logs/crash-reports.json` 中的异常报告
7. **调整速率限制** — 根据实际使用场景调整速率限制参数

### 项目结构

```
vm-server/
├── server.js          # 主服务器（HTTP API + 沙箱 + 安全防护）
├── daemon.js          # 守护进程（监控 + 自动恢复）
├── vm-worker.js       # Worker 线程（沙箱代码执行）
├── console.html       # Web 管理控制台
├── start.sh           # 一键启动脚本
├── pack.js            # 打包脚本
├── package.json       # 项目元数据
├── LICENSE            # MIT 开源协议
├── .gitignore         # Git 忽略规则
├── logs/              # 日志目录（运行时生成）
│   ├── daemon.log             # 守护进程日志
│   ├── daemon-stdout.log      # 标准输出日志
│   └── crash-reports.json     # 崩溃报告
└── vm-workspace/      # 沙箱文件系统根目录（运行时生成）
```

---

## English Documentation

### Overview

VM Server (NMT-Node.js Virtual Machine Host) is a full-featured Node.js sandboxed code execution platform. It allows users to execute JavaScript code in an isolated virtual machine environment via HTTP API, with comprehensive monitoring, recovery, and security mechanisms.

### Features

#### Core Features
- **Sandboxed Code Execution** — Dual isolation via Node.js `vm` module + `worker_threads`
- **Sandboxed File System** — Independent workspace directory with file read/write and directory operations
- **Web Browsing Proxy** — Built-in URL fetching and keyword search
- **AI Chat Relay** — SSE streaming AI conversation proxy
- **Crypto Operations** — SHA-256, HMAC, AES-256-CBC, Base64 utilities

#### Security
- **Prototype Hardening** — Freezes all critical prototypes to prevent prototype pollution
- **Function Constructor Blocking** — Prevents escape via `constructor` chain
- **Linux Environment Emulation** — Fully emulates `/proc`, `/etc`, `/sys` system files to hide host info
- **Rate Limiting** — Configurable API request frequency limits
- **Role-Based Access Control** — RBAC with custom roles and permissions
- **Stack Trace Sanitization** — Automatically cleans real paths from error stacks

#### Operations & Monitoring
- **Daemon Process** — Auto-restart on crash with exponential backoff
- **VM Auto-Recovery** — Automatically rebuilds VM instance on anomaly detection
- **Watchdog** — Force restart on 15s health check timeout
- **Memory Monitoring** — Dual server + Worker memory monitoring with OOM auto-kill
- **Heartbeat Detection** — Worker thread heartbeat with auto-restart on hang
- **Log Rotation** — 10MB/file × 5 files, automatic rotation
- **Crash Reporting** — Automatic crash info recording with persistent storage

### Quick Start

#### Prerequisites
- Node.js >= 16.0.0
- macOS / Linux / Windows (Linux recommended for production)

#### Installation & Startup

```bash
# Clone the repository
git clone https://github.com/YOUR_USERNAME/vm-server.git
cd vm-server

# Create log directory
mkdir -p logs

# Option 1: Via startup script (recommended)
bash start.sh start

# Option 2: Start daemon directly
node daemon.js

# Option 3: Start server directly (no daemon, not recommended for production)
node server.js
```

After startup, visit `http://localhost:3000` to open the web management console.

#### Startup Script Commands

```bash
bash start.sh start     # Start the service
bash start.sh stop      # Stop the service
bash start.sh restart   # Restart the service
bash start.sh status    # Check running status
bash start.sh logs      # View real-time logs
bash start.sh help      # Show help
```

### API Documentation

Visit `http://localhost:3000/vm/docs` for the full interactive API documentation.

#### Main API Endpoints

| Method | Path | Description | Permission |
|--------|------|-------------|------------|
| `GET` | `/vm/health` | Health check | No auth |
| `GET` | `/vm/status` | VM status | No auth |
| `GET` | `/vm/docs` | API docs | No auth |
| `GET` | `/vm/stream` | SSE real-time push | No auth |
| `POST` | `/vm` | Create VM | `vm:create` |
| `POST` | `/vm/exec` | Execute code | `vm:exec` |
| `POST` | `/vm/destroy` | Destroy VM | `vm:destroy` |
| `POST` | `/vm/browse` | Browse/search web | `vm:browse` |
| `POST` | `/vm/chat` | AI chat relay | `vm:chat` |
| `POST` | `/vm/fs` | File system ops | `vm:fs` |
| `POST` | `/vm/crypto` | Crypto operations | `vm:crypto` |
| `POST` | `/vm/system` | System info | `vm:system` |
| `POST` | `/vm/metrics` | Performance metrics | `vm:metrics` |
| `POST` | `/vm/config` | Get/set config | `vm:config` |
| `POST` | `/vm/permissions` | Permission management | `vm:permissions` |
| `POST` | `/vm/roles` | Role management | `vm:roles` |
| `POST` | `/vm/ratelimits` | Rate limit management | `vm:ratelimits` |
| `POST` | `/vm/security` | Security logs | `vm:security` |

#### Authentication

All authenticated endpoints require an API key via HTTP header:

```
key: your-api-key
```

#### Code Execution Example

```bash
curl -X POST http://localhost:3000/vm/exec \
  -H "Content-Type: application/json" \
  -H "key: qwerty" \
  -d '{"daima": "console.log(\"Hello from VM!\"); const x = 1 + 2; x;"}'
```

### Configuration

#### Server Configuration (`server.js`)

| Config | Default | Description |
|--------|---------|-------------|
| `PORT` | `3000` | HTTP service port |
| `AUTH_KEY` | `qwerty` | Admin key (**must change before deployment**) |
| `EXEC_TIMEOUT` | `30000` | Code execution timeout (ms) |
| `MAX_CODE_SIZE` | `512KB` | Max code size per request |
| `MAX_BODY_SIZE` | `2MB` | Max web fetch body size |
| `MAX_LOG_ENTRIES` | `50000` | Call log entry limit |

#### Rate Limits (Runtime-configurable)

| Config | Default | Description |
|--------|---------|-------------|
| `window` | `60000` | Time window (ms) |
| `general` | `200` | General request limit |
| `exec` | `60` | Code execution limit |
| `chat` | `30` | AI chat limit |

#### Daemon Configuration (`daemon.js`)

| Config | Default | Description |
|--------|---------|-------------|
| `CHECK_INTERVAL` | `3000` | Health check interval |
| `RESTART_DELAY_BASE` | `1000` | Initial restart delay |
| `RESTART_DELAY_MAX` | `30000` | Max restart delay |
| `WATCHDOG_CHECK_INTERVAL` | `5000` | Watchdog check interval |
| `MEMORY_THRESHOLD` | `512` | Memory warning threshold (MB) |
| `MAX_LOG_SIZE` | `10MB` | Max single log file size |

### Security Recommendations

1. **Change Default Key** — Replace `AUTH_KEY` from `qwerty` to a strong random key
2. **Replace AI API Key** — Replace `CHAT_UPSTREAM_AUTH` with your own API key
3. **Restrict Network Access** — Use firewall to restrict access IPs in production
4. **Use Reverse Proxy** — Add HTTPS and extra security via Nginx or similar
5. **Containerize** — Run in Docker for additional isolation
6. **Monitor Logs** — Watch `logs/crash-reports.json` for anomaly reports
7. **Adjust Rate Limits** — Tune rate limiting parameters for your use case

### Project Structure

```
vm-server/
├── server.js          # Main server (HTTP API + sandbox + security)
├── daemon.js          # Daemon process (monitoring + auto-recovery)
├── vm-worker.js       # Worker thread (sandboxed code execution)
├── console.html       # Web management console
├── start.sh           # One-click startup script
├── pack.js            # Packaging script
├── package.json       # Project metadata
├── LICENSE            # MIT License
├── .gitignore         # Git ignore rules
├── logs/              # Log directory (generated at runtime)
│   ├── daemon.log             # Daemon log
│   ├── daemon-stdout.log      # stdout log
│   └── crash-reports.json     # Crash reports
└── vm-workspace/      # Sandbox filesystem root (generated at runtime)
```

---

## License

This project is licensed under the **MIT License** — see the [LICENSE](LICENSE) file for details.

The MIT License was chosen as it is the de facto standard for the Node.js ecosystem, offering permissive terms that allow free use, modification, and distribution while providing basic liability protection.

---

## Contributing

Issues and Pull Requests are welcome!

## Code Generation

本项目核心代码由 AI 生成，经人工审查和调试后发布。如发现潜在问题，欢迎提交 Issue。

The core code of this project is AI-generated, then reviewed and debugged before release. If you spot any potential issues, please feel free to open an Issue.

## Disclaimer

This software is provided "as is" without any warranties. The authors are not responsible for any damages or liabilities arising from the use of this software. The sandbox mechanism is not a complete security boundary — use at your own risk.
