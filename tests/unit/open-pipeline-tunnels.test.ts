/**
 * @file session/open-pipeline/tunnels.ts 单元测试
 * @description 覆盖反向端口挂接的失败处置矩阵：ssh2「Unable to bind」占用
 *              文案的识别（主 bug 判定点——旧正则漏匹配导致僵尸占用整次
 *              打开失败）、持有者健康度四态映射、健康持有（多视图并发）
 *              立即降级、僵死 sshd 持有的定点清理（断网类中断残留绑定，
 *              清理后同端口立即重挂）、非 sshd 持有不清理只退避、以及
 *              setupTunnels 失败路径的资源兜底回收（凭据代理 stop 必须被
 *              调用，否则其本机 HTTP 监听持有事件循环，进程挂起不退）。
 *
 * 全部用传输/凭据替身，无真实 SSH 连接；仅 forward 回退用例绑定真实
 * 本机回环端口（验证系统分配回退逻辑本身）。
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:net';
import {
  attachReverseForward,
  parseSshdListenPid,
  probeReverseHolderHealth,
  setupTunnels,
} from '../../src/session/open-pipeline/tunnels.js';
import type { RemoteTransport } from '../../src/transport/types.js';
import type { TunnelProxyCredential } from '../../src/credential/tunnel-proxy.js';
import type { OpenSessionOptions } from '../../src/session/options.js';

/** exec 结果的最小形状（替身只需 stdout） */
interface ExecResult {
  stdout: string;
}

/**
 * 构造只有 exec 的传输替身。
 *
 * @param execImpl - exec 的实现（入参为远端命令全文；返回 stdout 或抛错）
 * @returns 传输替身
 */
function makeTransport(
  execImpl: (cmd: string) => Promise<ExecResult>,
): RemoteTransport {
  return {
    hostAlias: 'myhost',
    exec: (cmd: string) => execImpl(cmd),
  } as unknown as RemoteTransport;
}

/**
 * 构造最小凭据代理替身（attachReverseForward 只用 reversePort 与
 * handleReverseConnection）。
 *
 * @param reversePort - 反向端口
 * @returns 凭据替身
 */
function makeCredential(reversePort: number): TunnelProxyCredential {
  return {
    reversePort,
    handleReverseConnection: () => { /* 替身无需处理 */ },
  } as unknown as TunnelProxyCredential;
}

/** 健康度探测的输出形态 → stdout 文本 */
const PROBE_STDOUT = {
  healthy: 'PROBE_HTTP=HTTP/1.1 401 Unauthorized\n',
  zombie: 'PROBE_CONNECTED_NO_RESPONSE\n',
  free: 'PROBE_REFUSED\n',
} as const;

// ─── probeReverseHolderHealth ────────────────────────────────────────────

describe('probeReverseHolderHealth', () => {
  it('拿到 HTTP 状态行 → healthy（健康凭据代理，对无令牌请求必回 401）', async () => {
    const transport = makeTransport(async () => ({ stdout: PROBE_STDOUT.healthy }));
    assert.equal(await probeReverseHolderHealth(transport, 47820), 'healthy');
  });

  it('TCP 可连但无 HTTP 响应 → zombie（僵尸转发签名）', async () => {
    const transport = makeTransport(async () => ({ stdout: PROBE_STDOUT.zombie }));
    assert.equal(await probeReverseHolderHealth(transport, 47820), 'zombie');
  });

  it('连接被拒 → free（端口空闲，单视图重连的正常态）', async () => {
    const transport = makeTransport(async () => ({ stdout: PROBE_STDOUT.free }));
    assert.equal(await probeReverseHolderHealth(transport, 47820), 'free');
  });

  it('探测命令本身失败 → unknown（保守，不自动迁移）', async () => {
    const transport = makeTransport(async () => { throw new Error('exec failed'); });
    assert.equal(await probeReverseHolderHealth(transport, 47820), 'unknown');
  });
});

// ─── attachReverseForward ────────────────────────────────────────────────

/**
 * 构造挂接选项替身并收集 onStageSkip 消息。
 *
 * @returns 选项与消息收集器
 */
function makeOptions(): {
  options: Pick<OpenSessionOptions, 'onStageSkip'>;
  skips: string[];
} {
  const skips: string[] = [];
  return {
    options: { onStageSkip: (message) => { skips.push(message); } },
    skips,
  };
}

describe('attachReverseForward 的占用识别与健康度分流', () => {
  it('ssh2「Unable to bind」文案 + 健康持有 → 立即降级 undefined（旧正则漏匹配的修复点）', async () => {
    let forwardInCalls = 0;
    let probeCalls = 0;
    const transport = makeTransport(async () => {
      probeCalls += 1;
      return { stdout: PROBE_STDOUT.healthy };
    });
    (transport as { forwardIn?: unknown }).forwardIn = async () => {
      forwardInCalls += 1;
      // ssh2 的实际错误文案（node_modules/ssh2/lib/client.js）——不含
      // already in use / EADDRINUSE，旧正则匹配不到
      throw new Error('Unable to bind to 127.0.0.1:47820');
    };
    const { options, skips } = makeOptions();
    const handle = await attachReverseForward(
      transport, makeCredential(47820), options,
    );
    assert.equal(handle, undefined);
    // 立即降级：健康持有不会因等待而释放，只允许一次挂接 + 一次探测
    assert.equal(forwardInCalls, 1);
    assert.equal(probeCalls, 1);
    assert.ok(skips.some(m => m.includes('其他本机进程持有')), '应有多视图降级提示');
  });

  it('惯用占用文案「Address already in use」仍被识别 → 同样健康降级', async () => {
    const transport = makeTransport(async () => ({ stdout: PROBE_STDOUT.healthy }));
    (transport as { forwardIn?: unknown }).forwardIn = async () => {
      throw new Error('bind: Address already in use');
    };
    const { options } = makeOptions();
    const handle = await attachReverseForward(transport, makeCredential(47820), options);
    assert.equal(handle, undefined);
  });

  it('占用 + 僵死持有但持有者非 sshd → 不清理，退避重试', async () => {
    let forwardInCalls = 0;
    let probeCalls = 0;
    let killSeen = false;
    const transport = makeTransport(async (cmd) => {
      if (cmd.startsWith('ss -tlnp')) {
        // 持有者进程信息不可见（无 users:() 列）：解析不出 sshd pid，不得 kill
        return { stdout: 'LISTEN 0 128 127.0.0.1:47820 0.0.0.0:*\n' };
      }
      if (cmd.startsWith('kill ')) {
        killSeen = true;
        return { stdout: '' };
      }
      probeCalls += 1;
      return { stdout: PROBE_STDOUT.zombie };
    });
    (transport as { forwardIn?: unknown }).forwardIn = async () => {
      forwardInCalls += 1;
      if (forwardInCalls === 1) {
        throw new Error('Unable to bind to 127.0.0.1:47820');
      }
      // 第二次成功：模拟 sshd 释放竞态窗口关闭
      return { remotePort: 47820, close: async () => { /* 替身 */ } };
    };
    const { options } = makeOptions();
    const handle = await attachReverseForward(transport, makeCredential(47820), options);
    assert.ok(handle, '僵死占用应重试而不是降级');
    assert.equal(forwardInCalls, 2);
    assert.equal(probeCalls, 1);
    assert.equal(killSeen, false, '持有者非 sshd 时不得清理');
  });

  it('占用 + 僵死 sshd 持有 → 清理后同端口立即重挂成功（不等 keepalive、不退避）', async () => {
    let forwardInCalls = 0;
    let killPid = '';
    const transport = makeTransport(async (cmd) => {
      if (cmd.startsWith('ss -tlnp')) {
        return {
          stdout: 'LISTEN 0 128 127.0.0.1:47820 0.0.0.0:* users:(("sshd",pid=4321,fd=3))\n',
        };
      }
      if (cmd.startsWith('kill ')) {
        killPid = cmd.slice('kill '.length).trim();
        return { stdout: '' };
      }
      if (cmd.startsWith('ss -tln ')) {
        // 复核：kill 后端口已释放
        return { stdout: '' };
      }
      return { stdout: PROBE_STDOUT.zombie };
    });
    (transport as { forwardIn?: unknown }).forwardIn = async () => {
      forwardInCalls += 1;
      if (forwardInCalls === 1) {
        throw new Error('Unable to bind to 127.0.0.1:47820');
      }
      return { remotePort: 47820, close: async () => { /* 替身 */ } };
    };
    const { options } = makeOptions();
    const handle = await attachReverseForward(transport, makeCredential(47820), options);
    assert.ok(handle, '清理成功后应立即重挂');
    assert.equal(forwardInCalls, 2);
    assert.equal(killPid, '4321', '应精确 kill 解析出的 sshd 会话 pid');
  });

  it('清理后端口仍被监听 → 按未清理处理，退避重试', async () => {
    let forwardInCalls = 0;
    const transport = makeTransport(async (cmd) => {
      if (cmd.startsWith('ss -tlnp')) {
        return {
          stdout: 'LISTEN 0 128 127.0.0.1:47820 0.0.0.0:* users:(("sshd",pid=4321,fd=3))\n',
        };
      }
      if (cmd.startsWith('kill ')) return { stdout: '' };
      if (cmd.startsWith('ss -tln ')) {
        // 复核：kill 未生效，监听还在
        return { stdout: 'LISTEN 0 128 127.0.0.1:47820 0.0.0.0:*\n' };
      }
      return { stdout: PROBE_STDOUT.zombie };
    });
    (transport as { forwardIn?: unknown }).forwardIn = async () => {
      forwardInCalls += 1;
      if (forwardInCalls <= 2) {
        throw new Error('Unable to bind to 127.0.0.1:47820');
      }
      return { remotePort: 47820, close: async () => { /* 替身 */ } };
    };
    const { options } = makeOptions();
    const handle = await attachReverseForward(transport, makeCredential(47820), options);
    assert.ok(handle, '清理失败后应退避重试而不是失败');
    assert.equal(forwardInCalls, 3);
  });

  it('非占用错误维持既有重试语义：第一次失败第二次成功', async () => {
    let forwardInCalls = 0;
    const transport = makeTransport(async () => {
      throw new Error('不应触发健康度探测');
    });
    (transport as { forwardIn?: unknown }).forwardIn = async () => {
      forwardInCalls += 1;
      if (forwardInCalls === 1) {
        throw new Error('ECONNRESET');
      }
      return { remotePort: 47820, close: async () => { /* 替身 */ } };
    };
    const { options } = makeOptions();
    const handle = await attachReverseForward(transport, makeCredential(47820), options);
    assert.ok(handle);
    // 非占用错误不探测健康度（探测只对占用类错误有意义）
    assert.equal(forwardInCalls, 2);
  });
});

// ─── parseSshdListenPid ──────────────────────────────────────────────────

describe('parseSshdListenPid', () => {
  it('sshd 持有 → 解析出 pid', () => {
    const output = 'LISTEN 0 128 127.0.0.1:48933 0.0.0.0:* users:(("sshd",pid=12345,fd=3))\n';
    assert.equal(parseSshdListenPid(output, 48933), 12345);
  });

  it('sshd-session（OpenSSH 9.8+ 拆分子进程）持有 → 同样解析出 pid', () => {
    const output = 'LISTEN 0 128 127.0.0.1:48933 0.0.0.0:* users:(("sshd-session",pid=99,fd=3))\n';
    assert.equal(parseSshdListenPid(output, 48933), 99);
  });

  it('非 sshd 持有 → null（不得清理用户自己的服务）', () => {
    const output = 'LISTEN 0 128 127.0.0.1:48933 0.0.0.0:* users:(("python3",pid=7,fd=6))\n';
    assert.equal(parseSshdListenPid(output, 48933), null);
  });

  it('端口不匹配的行不误读 → null', () => {
    const output = 'LISTEN 0 128 127.0.0.1:4893 0.0.0.0:* users:(("sshd",pid=1,fd=3))\n';
    assert.equal(parseSshdListenPid(output, 48933), null);
  });

  it('无 users 列（非 root 看不见其他用户进程）→ null', () => {
    const output = 'LISTEN 0 128 127.0.0.1:48933 0.0.0.0:*\n';
    assert.equal(parseSshdListenPid(output, 48933), null);
  });
});

// ─── setupTunnels 失败兜底 ───────────────────────────────────────────────

describe('setupTunnels 失败兜底回收', () => {
  it('凭据代理启动失败 → 错误上抛且 stop() 被调用（否则本机监听泄漏挂住进程）', async () => {
    let stopCalled = false;
    const credential = {
      start: async () => { throw new Error('端口被占'); },
      stop: async () => { stopCalled = true; },
    } as unknown as TunnelProxyCredential;
    const transport = makeTransport(async () => ({ stdout: '' }));
    const options = {} as OpenSessionOptions;
    await assert.rejects(
      setupTunnels(transport, options, { port: 47184 } as never, credential, undefined),
      /端口被占/,
    );
    assert.equal(stopCalled, true, '失败路径必须停掉凭据代理');
  });

  it('本机偏好端口被占 → 报错终止，不再静默回退系统分配端口', async () => {
    // 真实占住一个回环端口，模拟「偏好端口被别的进程占用」
    const occupier: Server = createServer();
    await new Promise<void>((resolve) => { occupier.listen(0, '127.0.0.1', resolve); });
    const occupiedPort = (occupier.address() as { port: number }).port;
    try {
      const transport = makeTransport(async () => ({ stdout: '' }));
      (transport as { forwardIn?: unknown }).forwardIn = async () => ({
        remotePort: 47184, close: async () => { /* 替身 */ },
      });
      const options = {
        localPort: occupiedPort,
      } as unknown as OpenSessionOptions;
      // 用户明确要求：监听失败必须报错（错误消息含端口与原因），不静默换端口
      await assert.rejects(
        setupTunnels(transport, options, { port: 47184 } as never, undefined, undefined),
        new RegExp(`本机端口 ${occupiedPort} 监听失败`),
      );
    } finally {
      await new Promise<void>((resolve) => { occupier.close(() => { resolve(); }); });
    }
  });
});
