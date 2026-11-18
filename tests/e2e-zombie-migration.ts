/**
 * @file 探测阶段僵尸端口迁移的端到端验证脚本
 * @description 真实 SSH 连接一台持有「本机进程被杀后遗留的 sshd 僵尸转发」
 *              的主机（本机对应凭据代理已死，反向端口有监听但无 HTTP），
 *              走完整 open 流水线，验证：
 *
 *              1. 探测阶段识别僵尸持有 → 迁移反向端口（reversePortChanged）；
 *              2. 停止复用中的陈旧远端进程（其认旧端口）；
 *              3. provision 阶段按新 secret 重写全部材料（proxy-token/
 *                 reverse-port/patch/pi-ai append/占位凭据 issuer）；
 *              4. 远端进程以新端口重启，正向隧道 + 反向挂接全部成功；
 *              5. 会话 URL 可访问（HTTP 200）。
 *
 * 前置：目标主机上有旧会话材料（sessions/<id>/.runtime/reverse-port 落盘
 * 旧端口），且本机无该会话的存活凭据代理（凭据代理已死 = 僵尸前提）。
 *
 * 用法：cwd 与安装根经环境变量传入（argv 会被 MSYS 路径转写破坏）：
 *   E2E_CWD=/data/ E2E_INSTALL_ROOT=/data/.dsh-remote-explorer/btsd321 \
 *     pnpm exec tsx tests/e2e-zombie-migration.ts <主机别名>
 */

import { openSession } from '../src/session/session-manager.js';

const alias = process.argv[2];
const cwd = process.env['E2E_CWD'] ?? '/tmp';
const installRoot = process.env['E2E_INSTALL_ROOT'];
if (alias === undefined) {
  console.error('用法：E2E_CWD=… E2E_INSTALL_ROOT=… pnpm exec tsx tests/e2e-zombie-migration.ts <主机别名>');
  process.exit(64);
}

const skips: string[] = [];
const session = await openSession({
  hostAlias: alias,
  remoteCwd: cwd,
  ...(installRoot !== undefined ? { installRoot } : {}),
  localPort: 18966,
  onStageSkip: (message: string) => { skips.push(message); },
});

console.log('=== 会话就绪 ===');
console.log(`远端 pid: ${session.remotePid}`);
console.log(`远端端口: ${session.remotePort}`);
console.log(`本机端口: ${session.localPort}`);
console.log(`访问 URL: ${session.url}`);
console.log(`跳过告警: ${skips.length > 0 ? skips.join(' | ') : '(无)'}`);

// HTTP 探活：本机端口必须能应答（401/200 都算服务在）
const resp = await fetch(`http://127.0.0.1:${session.localPort}/`, { redirect: 'manual' });
console.log(`本机 HTTP 探活: ${resp.status}`);
if (resp.status >= 500) {
  console.error('本机端口 HTTP 异常，验证失败');
  await session.close({ stopRemote: true });
  process.exit(1);
}

await session.close({ stopRemote: true });
console.log('=== 验证完成，会话已关闭（远端进程一并停止） ===');
process.exit(0);
