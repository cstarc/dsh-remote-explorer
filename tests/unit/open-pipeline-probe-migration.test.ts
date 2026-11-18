/**
 * @file session/open-pipeline/probe.ts 探测阶段回归测试
 * @description 钉住探测阶段的两个关键契约：
 *
 * 1. 既有行为（防回归）：无凭据材料的全新 SSH 会话走「远端探测分配 web +
 *    反向端口」路径，材料落盘条件与端口语义不变；
 * 2. 新增僵尸迁移行为：落盘反向端口当前指向「TCP 可连但无 HTTP 响应」的
 *    监听（本机进程被杀后的 sshd 僵尸转发）时，探测阶段换新端口、标记
 *    reversePortChanged 触发 provision 阶段全量材料重写，并停止复用中的
 *    陈旧远端进程（其认的是旧端口，材料重写后由步骤 8 重启消费新端口）；
 *    端口空闲（refused）与健康持有（http 状态行）都不迁移。
 *
 * 传输替身按命令特征分流响应，覆盖 probeRemote → readProxySecret →
 * probeExistingSession → probeReverseHolderHealth → allocateRemotePorts →
 * stopRemoteDsh 的全部 exec 交互；无真实 SSH 连接。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { probeAndReadCredentials } from '../../src/session/open-pipeline/probe.ts';
import type { RemoteTransport } from '../../src/transport/types.ts';
import type { OpenSessionOptions } from '../../src/session/options.ts';

/** 替身会话的固定 id */
const SESSION_ID = 'test-session';

/** exec 结果的最小形状（probe 链路只用 stdout） */
interface ExecResult {
  stdout: string;
}

/** 替身会话需要应答的命令特征 → 响应 */
interface StubScript {
  /** 远端环境探测脚本（printf "HOME= 开头，双引号 printf） */
  envProbe: string;
  /** pid 文件读取（cat …/session.pid） */
  pidFile: string;
  /** 存活检查（kill -0） */
  processAlive: string;
  /** 启动日志读取（cat …/session.log，进程探测的日志校验步） */
  logFile: string;
  /** 凭据材料读取脚本（printf 'TOKEN= 开头，单引号 printf） */
  secretRead: string;
  /** 监听端口清单（ss -ltnH / netstat -ltn） */
  portList: string;
  /** 健康度探测命令（/dev/tcp 重定向） */
  healthProbe: string;
  /** 按监听端口反查 pid（ss/lsof，pid 文件失效时的兜底） */
  pidByPort: string;
}

/**
 * 生成替身脚本的固定特征（远端路径按 createRemotePaths 的拼接规则固定）。
 *
 * 家目录 /home/test ⇒ base /home/test/.dsh-remote-explorer，
 * 会话运行时 /home/test/.dsh-remote-explorer/sessions/<id>/.runtime。
 *
 * @param sessionId - 会话 id
 * @returns 特征串集合
 */
function stubScripts(sessionId: string): StubScript {
  // 家目录 /home/test + 缺省安装根（BASE_DIR_NAME = btsd321）；
  // quote() 对无特殊字符的路径原样返回，cat 命令里路径不带引号
  const base = '/home/test/.dsh-remote-explorer/btsd321';
  const runtime = `${base}/sessions/${sessionId}/.runtime`;
  return {
    envProbe: 'printf "HOME=%s',
    pidFile: `cat ${runtime}/pid 2>/dev/null`,
    processAlive: 'kill -0 ',
    logFile: `cat ${runtime}/dsh.log 2>/dev/null`,
    secretRead: "printf 'TOKEN=%s",
    portList: 'ss -ltnH',
    healthProbe: '/dev/tcp/127.0.0.1/',
    pidByPort: 'grep ":47184 "',
  };
}

/** 远端环境探测的最小可用应答（curl + tar 齐备，过 probeRemote 的工具硬校验） */
const ENV_OK = 'HOME=/home/test\nTOOL=curl\nTOOL=tar\nAVAIL=999999999\n';

/** 监听端口清单应答：陈旧进程 web 端口 47184 与被僵尸持有的旧反向端口 47820 均在监听 */
const PORTS_WITH_WEB = '127.0.0.1:47184\n127.0.0.1:47820\n';

/** 陈旧进程启动日志首行（令牌 43 位 base64url，remote-process 的解析契约） */
const RUNNING_LOG = 'dsh web: http://127.0.0.1:47184/?token=' + 'A'.repeat(43) + '\n';

/**
 * 构造按特征分流的传输替身。
 *
 * @param responses - 特征 → 响应；字符串每次调用都返回同一内容（探测链路
 *                    会对同一命令多次调用，如监听位清单），数组按调用次序
 *                    逐个返回、耗尽后为空（kill 后的探活翻转等）
 * @param spy - exec 调用收集器（可选）
 * @returns 传输替身
 */
function makeTransport(
  responses: Partial<Record<keyof StubScript, string | string[]>>,
  spy?: (command: string) => void,
): RemoteTransport {
  const scripted = new Map<string, string | string[]>(
    Object.entries(responses) as Array<[string, string | string[]]>,
  );
  return {
    hostAlias: 'myhost',
    platform: { os: 'linux', arch: 'x64' },
    async exec(command: string): Promise<ExecResult> {
      spy?.(command);
      const key = (Object.keys(stubScripts(SESSION_ID)) as (keyof StubScript)[])
        .find(k => command.includes(stubScripts(SESSION_ID)[k]));
      const value = key !== undefined ? scripted.get(key) : undefined;
      const stdout = Array.isArray(value) ? value.shift() ?? '' : value ?? '';
      return { stdout, stderr: '', exitCode: 0 };
    },
  } as unknown as RemoteTransport;
}

/** 空打开选项（替身路径不触发任何远端副作用之外的选项） */
function baseOptions(): OpenSessionOptions {
  return { hostAlias: 'myhost', remoteCwd: '/data' } as unknown as OpenSessionOptions;
}

// ─── 既有行为：全新 SSH 会话 ─────────────────────────────────────────────

test('全新 SSH 会话：远端探测分配 web + 反向端口并生成材料（既有行为不变）', async () => {
  const transport = makeTransport({
    envProbe: ENV_OK,
    secretRead: '',
    pidFile: '',
    processAlive: '',
    logFile: '',
    portList: '',
    healthProbe: 'PROBE_REFUSED\n',
  });
  const ctx = await probeAndReadCredentials(transport, SESSION_ID, baseOptions());
  assert.ok(ctx.secret, '全新会话应生成凭据材料');
  assert.equal(ctx.secretIsNew, true);
  assert.equal(ctx.reversePortChanged, false);
  assert.ok(ctx.webPort, '应分配 web 端口');
  assert.ok(ctx.secret.reversePort >= 47_000 && ctx.secret.reversePort < 49_000);
  assert.notEqual(ctx.webPort, ctx.secret.reversePort, 'web 与反向端口不得同号');
});

// ─── 僵尸迁移 ────────────────────────────────────────────────────────────

test('僵尸持有（TCP 可连无响应）：换新反向端口 + 标记重写 + 停陈旧进程', async () => {
  const skips: string[] = [];
  const execCommands: string[] = [];
  const transport = makeTransport({
    envProbe: ENV_OK,
    secretRead: 'TOKEN=oldtoken\nPORT=47820\nHOST=127.0.0.1\n',
    // pid 存活 → 日志校验（端口 47184 + 监听确认）→ 返回陈旧进程信息；
    // 停进程链：readPid（第二份）→ 存活确认（ALIVE）→ kill TERM →
    // 复查确认已退出（空）
    pidFile: ['35061\n', '35061\n'],
    processAlive: ['ALIVE\n', 'ALIVE\n', ''],
    logFile: RUNNING_LOG,
    portList: PORTS_WITH_WEB,
    pidByPort: '',
    // 第一次健康度探测：僵尸签名（后续监听位复核直接查清单，无需再探）
    healthProbe: 'PROBE_CONNECTED_NO_RESPONSE\n',
  }, command => { execCommands.push(command); });  const options = {
    ...baseOptions(),
    onStageSkip: (message: string) => { skips.push(message); },
  } as unknown as OpenSessionOptions;

  const ctx = await probeAndReadCredentials(transport, SESSION_ID, options);

  // 端口已迁移、材料重写已标记
  assert.equal(ctx.reversePortChanged, true);
  assert.notEqual(ctx.secret?.reversePort, 47_820);
  assert.ok(ctx.secret && ctx.secret.reversePort >= 47_000 && ctx.secret.reversePort < 49_000);
  assert.ok(ctx.webPort, '重启需要新 web 端口');
  assert.notEqual(ctx.webPort, ctx.secret?.reversePort);
  // 陈旧进程已停（processInfo 置空 ⇒ 步骤 8 走 launch 重启）
  assert.equal(ctx.processInfo, undefined);
  // 告警与停进程事实都可见
  assert.ok(skips.some(m => m.includes('僵尸转发占用')), '应有迁移告警');
  assert.ok(skips.some(m => m.includes('pid 35061')), '应告知旧进程已停止');
  // 确实发出了 TERM（stopRemoteDsh 的 kill 命令）
  assert.ok(
    execCommands.some(c => /^kill 35061\b/.test(c) || c.startsWith('kill 35061 ')),
    '应向陈旧进程发出停止信号',
  );
});

test('端口空闲（refused 且无监听）：不迁移、复用既有进程与端口（单视图重连常态）', async () => {
  const skips: string[] = [];
  const transport = makeTransport({
    envProbe: ENV_OK,
    secretRead: 'TOKEN=oldtoken\nPORT=47820\nHOST=127.0.0.1\n',
    pidFile: '35061\n',
    processAlive: 'ALIVE\n',
    logFile: RUNNING_LOG,
    // 只有 web 端口在监听——旧反向端口 47820 确实无人监听 = 真空闲
    portList: '127.0.0.1:47184\n',
    pidByPort: '',
    healthProbe: 'PROBE_REFUSED\n',
  });
  const options = {
    ...baseOptions(),
    onStageSkip: (message: string) => { skips.push(message); },
  } as unknown as OpenSessionOptions;

  const ctx = await probeAndReadCredentials(transport, SESSION_ID, options);
  assert.equal(ctx.reversePortChanged, false);
  assert.equal(ctx.secret?.reversePort, 47_820);
  assert.equal(ctx.processInfo?.pid, 35061, '复用既有进程');
  assert.equal(ctx.webPort, undefined, '复用进程不需要新 web 端口');
  assert.equal(skips.length, 0, '正常路径不产生跳过告警');
});

test('监听在但探测被拒（RST 型僵尸转发）：同样迁移端口', async () => {
  const skips: string[] = [];
  const transport = makeTransport({
    envProbe: ENV_OK,
    secretRead: 'TOKEN=oldtoken\nPORT=47820\nHOST=127.0.0.1\n',
    pidFile: ['35061\n', '35061\n'],
    processAlive: ['ALIVE\n', 'ALIVE\n', ''],
    logFile: RUNNING_LOG,
    // 47820 仍在监听（sshd 僵尸转发持有），但对探测请求以 RST 拒绝
    portList: PORTS_WITH_WEB,
    pidByPort: '',
    healthProbe: 'PROBE_REFUSED\n',
  });
  const options = {
    ...baseOptions(),
    onStageSkip: (message: string) => { skips.push(message); },
  } as unknown as OpenSessionOptions;

  const ctx = await probeAndReadCredentials(transport, SESSION_ID, options);
  assert.equal(ctx.reversePortChanged, true, '监听在 + 非 healthy = 僵尸，应迁移');
  assert.notEqual(ctx.secret?.reversePort, 47_820);
  assert.equal(ctx.processInfo, undefined);
  assert.ok(skips.some(m => m.includes('僵尸转发占用')), '应有迁移告警');
});

test('健康持有（HTTP 状态行）：不迁移，留给挂接阶段降级（多视图并发）', async () => {
  const transport = makeTransport({
    envProbe: ENV_OK,
    secretRead: 'TOKEN=oldtoken\nPORT=47820\nHOST=127.0.0.1\n',
    pidFile: '35061\n',
    processAlive: 'ALIVE\n',
    logFile: RUNNING_LOG,
    portList: PORTS_WITH_WEB,
    pidByPort: '',
    healthProbe: 'PROBE_HTTP=HTTP/1.1 401 Unauthorized\n',
  });
  const ctx = await probeAndReadCredentials(transport, SESSION_ID, baseOptions());
  assert.equal(ctx.reversePortChanged, false);
  assert.equal(ctx.secret?.reversePort, 47_820);
  assert.equal(ctx.processInfo?.pid, 35061);
});
