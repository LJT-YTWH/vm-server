'use strict';

// ╔══════════════════════════════════════════════════════════════╗
// ║  打包脚本 — NMT-Node.js虚拟主机-2.2                           ║
// ║  ▸ 自动过滤日志文件、运行时状态、临时文件、测试文件            ║
// ║  ▸ 动态裁剪角色定义，只保留 ADMIN 角色（不修改原件）           ║
// ║  ▸ 所有功能完整保留                                            ║
// ╚══════════════════════════════════════════════════════════════╝

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

// ====== 配置 ======
const SOURCE_DIR = __dirname;
const OUTPUT_ZIP = path.join(path.dirname(SOURCE_DIR), 'NMT-Node.js虚拟主机-2.2.zip');

// 需要排除的文件/目录匹配规则
const EXCLUDE_PATTERNS = [
  // 日志
  /\.log$/i,
  /\.log\.\d+$/i,
  /^logs$/i,
  /^crash-reports\.json$/i,
  /^daemon-stdout\.log$/i,
  // 运行时状态文件（每次启动会自动重新生成）
  /^\.vm-config\.json$/i,
  /^\.vm-call-logs\.json$/i,
  /^\.vm-permissions\.json$/i,
  /^\.vm-state\.json$/i,
  /^\.vm-ratelimits\.json$/i,
  /^\.daemon\.pid$/i,
  // 测试文件
  /^isolation-test/i,
  /^processed-test-code/i,
  // 打包相关
  /^pack\.js$/i,
  /^\.pack-tmp$/i,
  /\.zip$/i,
  // 系统/依赖
  /^\.DS_Store$/i,
  /^node_modules$/i,
  /^\.git$/i,
  /^__MACOSX$/i,
];

// 需要在打包时动态修改内容的文件
const TRANSFORM_FILES = {
  'server.js': stripNonAdminRoles,
};

/**
 * 从 server.js 内容中移除非 ADMIN 角色，只保留 admin
 * 修改 ROLE_DEFINITIONS 和 initDefaultPermissions 两个位置
 */
function stripNonAdminRoles(content) {
  // 1. 裁剪 ROLE_DEFINITIONS：只保留 admin 行
  content = content.replace(
    /const ROLE_DEFINITIONS = \{[\s\S]*?\};/,
    `const ROLE_DEFINITIONS = {
  admin:     { label: '管理员',  description: '拥有所有权限，可管理密钥、角色、接口状态和速率限制', defaultPerms: null },
};`
  );

  // 2. 裁剪 initDefaultPermissions 中的 roles 对象：只保留 admin
  content = content.replace(
    /function initDefaultPermissions\(\) \{\s*const roles = \{[\s\S]*?\};/,
    `function initDefaultPermissions() {
  const roles = {
    admin: {
      keys: [AUTH_KEY],
      permissions: Object.keys(API_PERMISSIONS),
    },
  };`
  );

  return content;
}

/**
 * 判断文件/目录名是否应该被排除
 */
function shouldExclude(name) {
  return EXCLUDE_PATTERNS.some(p => p.test(name));
}

/**
 * 递归收集所有需要打包的文件
 */
function collectFiles(dir, base = '') {
  const results = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });

  for (const entry of entries) {
    if (shouldExclude(entry.name)) continue;

    const fullPath = path.join(dir, entry.name);
    const relPath = base ? path.join(base, entry.name) : entry.name;

    if (entry.isDirectory()) {
      results.push(...collectFiles(fullPath, relPath));
    } else if (entry.isFile()) {
      results.push({ fullPath, relPath });
    }
  }

  return results;
}

// ====== 主流程 ======
function main() {
  console.log('╔══════════════════════════════════════════════════════════════╗');
  console.log('║  打包脚本 — NMT-Node.js虚拟主机-2.2                          ║');
  console.log('╚══════════════════════════════════════════════════════════════╝');
  console.log('');

  // 1. 收集文件
  console.log('[1/4] 扫描源文件...');
  const files = collectFiles(SOURCE_DIR);
  console.log(`      共发现 ${files.length} 个文件`);

  // 2. 创建临时目录，写入处理后的文件（扁平结构，无包装目录）
  const tmpDir = path.join(SOURCE_DIR, '.pack-tmp');
  if (fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true });

  console.log('[2/4] 处理文件内容...');
  let transformedCount = 0;
  let copiedCount = 0;

  for (const { fullPath, relPath } of files) {
    const destPath = path.join(tmpDir, relPath);
    fs.mkdirSync(path.dirname(destPath), { recursive: true });

    const relPathNormalized = relPath.replace(/\\/g, '/');

    if (TRANSFORM_FILES[relPathNormalized]) {
      const original = fs.readFileSync(fullPath, 'utf-8');
      const transformed = TRANSFORM_FILES[relPathNormalized](original);
      fs.writeFileSync(destPath, transformed);
      transformedCount++;
      console.log(`      ✏  ${relPath} (已裁剪非ADMIN角色)`);
    } else {
      fs.copyFileSync(fullPath, destPath);
      copiedCount++;
    }
  }

  console.log(`      直接复制: ${copiedCount} 个, 动态修改: ${transformedCount} 个`);

  // 3. 删除旧 zip，打包（从临时目录内部执行，避免包装目录）
  if (fs.existsSync(OUTPUT_ZIP)) {
    fs.unlinkSync(OUTPUT_ZIP);
  }

  console.log('[3/4] 压缩中...');
  // 使用 zip 命令，-X 排除扩展属性（避免 __MACOSX），-r 递归，从 . 打包
  execSync(`cd "${tmpDir}" && zip -r -X "${OUTPUT_ZIP}" . -x "*.DS_Store" -x "__MACOSX*"`, { stdio: 'pipe' });

  // 4. 清理临时目录
  console.log('[4/4] 清理临时文件...');
  fs.rmSync(tmpDir, { recursive: true });

  // 验证
  const zipSize = fs.statSync(OUTPUT_ZIP).size;
  const zipSizeMB = (zipSize / 1024 / 1024).toFixed(2);

  console.log('');
  console.log('╔══════════════════════════════════════════════════════════════╗');
  console.log('║  ✅ 打包完成                                                  ║');
  console.log('╚══════════════════════════════════════════════════════════════╝');
  console.log(`  输出: ${OUTPUT_ZIP}`);
  console.log(`  大小: ${zipSizeMB} MB`);
  console.log(`  文件数: ${files.length}`);
  console.log('');
  console.log('  过滤规则:');
  console.log('    • 日志文件 (*.log, logs/, crash-reports.json)');
  console.log('    • 运行时状态 (.vm-*.json, .daemon.pid)');
  console.log('    • 测试文件 (isolation-test*, processed-test-code*)');
  console.log('    • 打包脚本自身 (pack.js)');
  console.log('    • 系统文件 (.DS_Store, __MACOSX, node_modules, .git)');
  console.log('');
  console.log('  内容修改 (仅打包时，原件不受影响):');
  console.log('    • server.js: ROLE_DEFINITIONS 只保留 admin');
  console.log('    • server.js: initDefaultPermissions 只保留 admin');
  console.log('    • 角色管理功能完整保留 (可创建/删除自定义角色)');
}

main();
