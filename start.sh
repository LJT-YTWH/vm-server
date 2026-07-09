#!/bin/bash

# ╔══════════════════════════════════════════════════════════╗
# ║       NMT-Node.js虚拟主机-2.2 一键启动脚本                 ║
# ║  ▸ 自动创建日志目录  ▸ 后台启动守护进程                    ║
# ║  ▸ 进程去重检测      ▸ 优雅关闭支持                        ║
# ╚══════════════════════════════════════════════════════════╝

# ============ 配置 ============
NODE_ENV=production
PORT=3000
SERVER_DIR=$(cd "$(dirname "$0")" && pwd)
LOG_DIR="$SERVER_DIR/logs"
PID_FILE="$SERVER_DIR/.daemon.pid"

# ============ 颜色输出 ============
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
ORANGE='\033[0;33m'
CYAN='\033[0;36m'
NC='\033[0m' # No Color

# ============ 函数定义 ============

# 创建日志目录
create_log_dir() {
  if [ ! -d "$LOG_DIR" ]; then
    mkdir -p "$LOG_DIR"
    echo -e "${GREEN}✅ 已创建日志目录: $LOG_DIR${NC}"
  fi
}

# 检查守护进程是否已运行
is_running() {
  if [ -f "$PID_FILE" ]; then
    local pid=$(cat "$PID_FILE")
    if kill -0 "$pid" 2>/dev/null; then
      return 0
    fi
  fi
  return 1
}

# 启动服务
start() {
  if is_running; then
    echo -e "${YELLOW}⚠️  NMT-Node.js虚拟主机-2.2 守护进程已在运行 (PID: $(cat "$PID_FILE"))${NC}"
    echo -e "${CYAN}   控制台地址: http://localhost:$PORT${NC}"
    return 1
  fi

  create_log_dir

  echo -e "${ORANGE}🚀 正在启动 NMT-Node.js虚拟主机-2.2...${NC}"

  # 启动守护进程（后台运行）
  cd "$SERVER_DIR" || exit 1

  nohup node daemon.js > "$LOG_DIR/daemon-stdout.log" 2>&1 &
  local daemon_pid=$!
  echo "$daemon_pid" > "$PID_FILE"

  # 等待服务器启动
  echo -ne "${CYAN}   等待服务器启动"
  for i in $(seq 1 10); do
    echo -n "."
    sleep 1
    # 检查进程是否存活
    if ! kill -0 "$daemon_pid" 2>/dev/null; then
      echo ""
      echo -e "${RED}❌ 守护进程启动失败！请检查日志: $LOG_DIR/daemon-stdout.log${NC}"
      rm -f "$PID_FILE"
      return 1
    fi
    # 检查端口是否可用
    if curl -s "http://localhost:$PORT/vm/health" > /dev/null 2>&1; then
      echo ""
      break
    fi
  done

  echo ""
  echo -e "${GREEN}✅ NMT-Node.js虚拟主机-2.2 已成功启动！${NC}"
  echo ""
  echo -e "${CYAN}╔══════════════════════════════════════════════════════════╗${NC}"
  echo -e "${CYAN}║  🖥️  NMT-Node.js虚拟主机-2.2 增强安全版                   ║${NC}"
  echo -e "${CYAN}╠══════════════════════════════════════════════════════════╣${NC}"
  echo -e "${CYAN}║  🌐 控制台地址: http://localhost:$PORT                     ║${NC}"
  echo -e "${CYAN}║  🔑 管理密钥:   qwerty                                    ║${NC}"
  echo -e "${CYAN}║  🐧 运行环境:   Linux 5.15.0-1063-aws (AWS)             ║${NC}"
  echo -e "${CYAN}║  📁 日志目录:   $LOG_DIR          ║${NC}"
  echo -e "${CYAN}║  📋 守护进程PID: $daemon_pid                               ║${NC}"
  echo -e "${CYAN}╚══════════════════════════════════════════════════════════╝${NC}"
  echo ""
  echo -e "${YELLOW}💡 提示:${NC}"
  echo -e "   • 浏览器访问 ${ORANGE}http://localhost:$PORT${NC} 打开管理面板"
  echo -e "   • 在面板中点击「创建虚拟机」按钮启动 VM"
  echo -e "   • 停止服务: ${ORANGE}bash start.sh stop${NC}"
  echo -e "   • 查看状态: ${ORANGE}bash start.sh status${NC}"
  echo -e "   • 查看日志: ${ORANGE}tail -f $LOG_DIR/daemon-stdout.log${NC}"
  echo ""
}

# 停止服务
stop() {
  if ! is_running; then
    echo -e "${YELLOW}⚠️  NMT-Node.js虚拟主机-2.2 未在运行${NC}"
    rm -f "$PID_FILE"
    return 0
  fi

  local pid=$(cat "$PID_FILE")
  echo -e "${ORANGE}🛑 正在停止 NMT-Node.js虚拟主机-2.2 (PID: $pid)...${NC}"

  # 发送 SIGTERM 信号（优雅关闭）
  kill -TERM "$pid" 2>/dev/null

  # 等待最多 8 秒
  for i in $(seq 1 8); do
    if ! kill -0 "$pid" 2>/dev/null; then
      break
    fi
    sleep 1
  done

  # 如果还在运行，强制 kill
  if kill -0 "$pid" 2>/dev/null; then
    echo -e "${YELLOW}⚠️  守护进程未响应，强制终止...${NC}"
    kill -9 "$pid" 2>/dev/null
    # 同时清理可能残留的 node server.js 进程
    pkill -f "node $SERVER_DIR/server.js" 2>/dev/null
  fi

  rm -f "$PID_FILE"
  echo -e "${GREEN}✅ NMT-Node.js虚拟主机-2.2 已停止${NC}"
}

# 重启服务
restart() {
  stop
  sleep 2
  start
}

# 查看状态
status() {
  if is_running; then
    local pid=$(cat "$PID_FILE")
    echo -e "${GREEN}✅ NMT-Node.js虚拟主机-2.2 正在运行 (PID: $pid)${NC}"

    # 检查健康状态
    if curl -s "http://localhost:$PORT/vm/health" > /dev/null 2>&1; then
      local health=$(curl -s "http://localhost:$PORT/vm/health")
      echo -e "${CYAN}   健康检查: $health${NC}"
    else
      echo -e "${RED}❌ 服务器无响应${NC}"
    fi
  else
    echo -e "${RED}❌ NMT-Node.js虚拟主机-2.2 未运行${NC}"
  fi
}

# 查看日志
show_logs() {
  if [ -f "$LOG_DIR/daemon-stdout.log" ]; then
    echo -e "${CYAN}📋 实时日志 (Ctrl+C 退出):${NC}"
    echo ""
    tail -f "$LOG_DIR/daemon-stdout.log"
  else
    echo -e "${YELLOW}⚠️  日志文件不存在: $LOG_DIR/daemon-stdout.log${NC}"
  fi
}

# 帮助信息
help() {
  echo -e "${CYAN}NMT-Node.js虚拟主机-2.2 一键启动脚本${NC}"
  echo ""
  echo -e "用法: bash start.sh [命令]"
  echo ""
  echo -e "命令:"
echo -e "  ${GREEN}start${NC}    启动 NMT-Node.js虚拟主机-2.2 (默认)"
echo -e "  ${GREEN}stop${NC}     停止 NMT-Node.js虚拟主机-2.2"
echo -e "  ${GREEN}restart${NC}  重启 NMT-Node.js虚拟主机-2.2"
  echo -e "  ${GREEN}status${NC}   查看运行状态"
  echo -e "  ${GREEN}logs${NC}     查看实时日志"
  echo -e "  ${GREEN}help${NC}     显示帮助信息"
  echo ""
  echo -e "示例:"
  echo -e "  bash start.sh            # 启动服务"
  echo -e "  bash start.sh stop       # 停止服务"
  echo -e "  bash start.sh status     # 查看状态"
}

# ============ 主入口 ============
case "$1" in
  start)   start ;;
  stop)    stop ;;
  restart) restart ;;
  status)  status ;;
  logs)    show_logs ;;
  help|-h|--help) help ;;
  "")      start ;;
  *)       echo -e "${RED}未知命令: $1${NC}"; help; exit 1 ;;
esac
