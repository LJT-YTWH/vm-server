#!/bin/bash
set -e

# ╔══════════════════════════════════════════════════════════════╗
# ║  VM Server — GitHub 发布脚本                                   ║
# ║  一键初始化 Git 仓库、创建 GitHub 远程仓库并推送                 ║
# ╚══════════════════════════════════════════════════════════════╝

# ============ 配置 ============
# Token 通过命令行参数传入，不硬编码在脚本中
GITHUB_TOKEN="$1"
if [ -z "$GITHUB_TOKEN" ]; then
    echo -e "${RED}❌ 请提供 GitHub Token 作为参数。${NC}"
    echo -e "   用法: bash publish-to-github.sh <your-github-token>"
    exit 1
fi
REPO_NAME="vm-server"
REPO_DESC="NMT-Node.js Virtual Machine Server — a secure sandboxed code execution platform with daemon process, health monitoring, and Linux environment emulation."
PROJECT_DIR="$(cd "$(dirname "$0")" && pwd)"

# ============ 颜色输出 ============
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
CYAN='\033[0;36m'
NC='\033[0m'

echo -e "${CYAN}╔══════════════════════════════════════════════════════════════╗${NC}"
echo -e "${CYAN}║  VM Server — GitHub 发布脚本                                   ║${NC}"
echo -e "${CYAN}╚══════════════════════════════════════════════════════════════╝${NC}"
echo ""

# ============ Step 1: 获取 GitHub 用户名 ============
echo -e "${YELLOW}[1/6] 获取 GitHub 用户信息...${NC}"
USER_RESPONSE=$(curl -s -H "Authorization: token ${GITHUB_TOKEN}" https://api.github.com/user)
GITHUB_USERNAME=$(echo "$USER_RESPONSE" | grep -o '"login": *"[^"]*"' | head -1 | sed 's/"login": *"//;s/"$//')

if [ -z "$GITHUB_USERNAME" ]; then
    echo -e "${RED}❌ 无法获取 GitHub 用户名，请检查 Token 是否有效。${NC}"
    echo "API 响应: $USER_RESPONSE"
    exit 1
fi

echo -e "${GREEN}  ✅ GitHub 用户: ${GITHUB_USERNAME}${NC}"
echo ""

# ============ Step 2: 检查并创建 GitHub 仓库 ============
echo -e "${YELLOW}[2/6] 检查 GitHub 仓库...${NC}"

# 检查仓库是否已存在
CHECK_RESPONSE=$(curl -s -o /dev/null -w "%{http_code}" \
    -H "Authorization: token ${GITHUB_TOKEN}" \
    "https://api.github.com/repos/${GITHUB_USERNAME}/${REPO_NAME}")

if [ "$CHECK_RESPONSE" = "200" ]; then
    echo -e "${YELLOW}  ⚠️  仓库 ${GITHUB_USERNAME}/${REPO_NAME} 已存在，将直接使用。${NC}"
else
    echo -e "${CYAN}  📦 正在创建新仓库 ${GITHUB_USERNAME}/${REPO_NAME}...${NC}"
    CREATE_RESPONSE=$(curl -s -X POST \
        -H "Authorization: token ${GITHUB_TOKEN}" \
        -H "Content-Type: application/json" \
        -d "{\"name\": \"${REPO_NAME}\", \"description\": \"${REPO_DESC}\", \"private\": false, \"has_issues\": true, \"has_projects\": true, \"has_wiki\": true}" \
        https://api.github.com/user/repos)

    # 验证创建是否成功
    REPO_URL=$(echo "$CREATE_RESPONSE" | grep -o '"html_url": *"[^"]*"' | head -1 | sed 's/"html_url": *"//;s/"$//')
    if [ -z "$REPO_URL" ]; then
        echo -e "${RED}❌ 创建仓库失败。API 响应:${NC}"
        echo "$CREATE_RESPONSE"
        exit 1
    fi
    echo -e "${GREEN}  ✅ 仓库已创建: ${REPO_URL}${NC}"
fi
echo ""

# ============ Step 3: 初始化 Git 仓库 ============
echo -e "${YELLOW}[3/6] 初始化 Git 仓库...${NC}"
cd "$PROJECT_DIR"

# 如果已有 .git 目录，先清理
if [ -d ".git" ]; then
    echo -e "${YELLOW}  ⚠️  已存在 .git 目录，移除旧的 Git 历史...${NC}"
    rm -rf .git
fi

git init
git branch -M main
echo -e "${GREEN}  ✅ Git 仓库已初始化 (main 分支)${NC}"
echo ""

# ============ Step 4: 添加文件并提交 ============
echo -e "${YELLOW}[4/6] 添加文件并提交...${NC}"

# 确保日志目录存在（但内容被 .gitignore 忽略）
mkdir -p logs
# 确保 vm-workspace 目录存在
mkdir -p vm-workspace
touch vm-workspace/.gitkeep

git add -A

# 显示将要提交的文件
echo -e "${CYAN}  📋 将要提交的文件:${NC}"
git status --short | while read line; do
    echo "    $line"
done

git commit -m "feat: initial release of VM Server v2.2

- Sandboxed code execution via Node.js vm module + worker_threads
- Daemon process with exponential backoff auto-restart
- VM auto-recovery on anomaly detection
- Watchdog timer (15s health check timeout)
- Dual memory monitoring (server + Worker) with OOM protection
- Linux environment emulation (/proc, /etc, /sys)
- Prototype chain hardening and anti-escape security
- Role-based access control (RBAC) with custom roles
- Configurable rate limiting
- Web management console
- Log rotation and crash reporting
- AI chat relay with SSE streaming
- Web browsing proxy
- Crypto utilities (SHA-256, HMAC, AES-256-CBC, Base64)
- MIT License"

echo -e "${GREEN}  ✅ 文件已提交${NC}"
echo ""

# ============ Step 5: 添加远程仓库并推送 ============
echo -e "${YELLOW}[5/6] 推送到 GitHub...${NC}"

# 移除可能存在的旧 remote
git remote remove origin 2>/dev/null || true

git remote add origin "https://${GITHUB_USERNAME}:${GITHUB_TOKEN}@github.com/${GITHUB_USERNAME}/${REPO_NAME}.git"
git push -u origin main

echo -e "${GREEN}  ✅ 代码已推送到 GitHub${NC}"
echo ""

# ============ Step 6: 完成 ============
REPO_URL="https://github.com/${GITHUB_USERNAME}/${REPO_NAME}"
echo -e "${GREEN}╔══════════════════════════════════════════════════════════════╗${NC}"
echo -e "${GREEN}║  ✅ 发布完成！                                                 ║${NC}"
echo -e "${GREEN}╠══════════════════════════════════════════════════════════════╣${NC}"
echo -e "${GREEN}║  📦 仓库地址: ${REPO_URL}${NC}"
echo -e "${GREEN}║  📄 协议: MIT License                                         ${NC}"
echo -e "${GREEN}║  🏷️  版本: v2.2.0                                             ${NC}"
echo -e "${GREEN}╚══════════════════════════════════════════════════════════════╝${NC}"
echo ""
echo -e "${YELLOW}💡 提示:${NC}"
echo -e "   • 访问 ${CYAN}${REPO_URL}${NC} 查看你的仓库"
echo -e "   • 建议在 GitHub 仓库设置中添加 Topics: vm, sandbox, nodejs, virtual-machine"
echo -e "   • 建议在 GitHub 仓库设置中修改默认分支保护规则"
echo -e "   • ⚠️  请确保已将代码中的硬编码密钥替换为安全值"
