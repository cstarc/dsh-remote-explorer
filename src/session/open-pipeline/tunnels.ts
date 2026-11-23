/**
 * @file 打开流水线·隧道阶段
 * @description open() 流水线的第五阶段（setupTunnels）：启动本机 LLM 凭据
 *              代理、按传输类型挂反向转发（WSL 接 ReverseListener，SSH 走
 *              transport.forwardIn）、建正向隧道。
 *
 *              同时承载远端 dsh 进程启动（launch，open 流水线第四阶段的
 *              启动分支与重连重启共用）、SSH 反向转发挂接
 *              （attachReverseForward）与反向端口持有者健康度探测
 *              （probeReverseHolderHealth，探测阶段迁移决策共用）——
 *              三者都是「以传输实例为轴的隧道/进程接线」，收在同一文件。
 *
 * 原为 session-manager.ts 的 RemoteSession 私有静态方法与模块级私有函数，
 * 拆分后为同层导出。
 *
 * 分层：本文件属编排层（session/open-pipeline/ 子目录），向下使用能力层
 * （tunnel 正向转发与端口分配、credential 凭据代理）、同层模块
 * （wsl-reverse 的反向链路自检、proxy-env 的环境合并、remote-process 的
 * 进程启动）与传输层。
 */

import { LocalForward } from '../../tunnel/forward-local.js';
import { allocateRemotePorts } from '../../tunnel/port-allocator.js';
import { startRemoteDsh } from '../remote-process.js';
import { assertSafeEnvKeys, collectProxyEnv } from '../proxy-env.js';
import { cancellableWait } from '../cancellable-wait.js';
import { checkWslReverseLink } from '../wsl-reverse.js';
import { buildReverseHttpProbeCommand, parseReverseHttpProbeResult } from '../../transport/wsl-network.js';
import { RemoteError, toErrorMessage } from '../../util/errors.js';
import { createLogger } from '../../util/logger.js';
import type { ReverseHandle, RemoteTransport } from '../../transport/types.js';
import type { OpenSessionOptions } from '../options.js';
import type { ProvisionResult } from '../../provision/provisioner.js';
import type { TunnelProxyCredential } from '../../credential/tunnel-proxy.js';
import type { RemoteProcessInfo } from '../remote-process.js';
import type { ReverseListener } from '../../tunnel/reverse-listener.js';

const log = createLogger('open-pipeline-tunnels');

/**
 * 反向端口持有者健康度探测的超时（毫秒）。
 *
 * 探测结果决定「多视图降级」还是「僵尸迁移」，超时按保守（不迁移/重试）
 * 处理，不该久等。
 */
const REVERSE_HEALTH_PROBE_TIMEOUT_MS = 10_000;

/**
 * 反向端口持有者健康度。
 *
 * - `healthy`：远端向该端口发起的无令牌 HTTP 请求拿到了状态行——持有方是
 *   活着的凭据代理（本机对无令牌请求必回 401），即多视图并发场景；
 * - `zombie`：TCP 可建立但无 HTTP 响应——持有方占着监听但不工作（本机
 *   进程被杀后的 sshd 僵尸转发等），需要端口迁移；
 * - `free`：连接被拒——端口当前无人监听（单视图重连的正常空闲态）；
 * - `unknown`：探测命令本身失败——无法判定，保守按不健康但不自动迁移
 *   处理。
 */
export type ReverseHolderHealth = 'healthy' | 'zombie' | 'free' | 'unknown';

/**
 * 探测反向端口当前持有者的健康度。
 *
 * 判据与 WSL 反向链路自检同源（buildReverseHttpProbeCommand 纯函数与
 * 传输形态无关，SSH 远端同样可用）：从远端向 `127.0.0.1:<port>` 发无令牌
 * HTTP 请求，拿到任何 HTTP 状态行即证明持有方是健康的凭据代理；TCP 可连
 * 但无响应是僵尸转发的签名（健康代理对无令牌请求必回状态行）；连接被拒
 * 说明端口空闲。
 *
 * @param transport - 传输实例
 * @param port - 被占用的反向端口
 * @returns 健康度判定；探测命令失败时 'unknown'
 */
export async function probeReverseHolderHealth(
  transport: RemoteTransport,
  port: number,
): Promise<ReverseHolderHealth> {
  try {
    const result = await transport.exec(
      buildReverseHttpProbeCommand('127.0.0.1', port),
      { allowNonZeroExit: true, timeoutMs: REVERSE_HEALTH_PROBE_TIMEOUT_MS },
    );
    const parsed = parseReverseHttpProbeResult(result.stdout);
    switch (parsed.outcome) {
      case 'http': return 'healthy';
      case 'connected-no-response': return 'zombie';
      case 'refused': return 'free';
    }
  } catch (error) {
    log.warn(
      `反向端口 ${port} 持有者健康度探测失败: ${toErrorMessage(error)}`,
      { port, hostAlias: transport.hostAlias },
    );
    return 'unknown';
  }
}

/**
 * 判断错误是否为 ssh2 对远端端口占用的报错。
 *
 * ssh2 的 forwardIn 在远端端口已被占用时只回 `Unable to bind to
 * <addr>:<port>`（lib/client.js 的错误文案），不含 `already in use` /
 * `EADDRINUSE` 等惯用词——靠通用正则识别会把「僵尸占用」漏成真实故障，
 * 整次打开失败（主 bug 的判定点），必须显式匹配。
 *
 * @param error - 待判定的错误
 * @returns 是否端口占用类错误
 */
function isSshBindConflict(error: unknown): boolean {
  return /unable to bind|already in use|address.*use|EADDRINUSE/i.test(toErrorMessage(error));
}

/**
 * 从 `ss -tlnp` 输出解析占用指定端口的 sshd 监听 pid。
 *
 * 目标形态（OpenSSH `-R` 转发的监听行，绑定地址随配置可能是
 * `127.0.0.1:48933` / `*:48933` / `[::]:48933`）：
 *
 * ```
 * LISTEN 0 128 127.0.0.1:48933 0.0.0.0:* users:(("sshd",pid=12345,fd=3))
 * ```
 *
 * OpenSSH 9.8+ 把每连接子进程拆分为 `sshd-session`，进程名按 `sshd` 前缀
 * 兼容匹配。持有者不是 sshd（远端用户自己的服务误占同端口）或解析不出
 * pid（非 root 下看不见其他用户进程、无 pnpm 之外的工具差异）时返回
 * null——调用方据此不动手。
 *
 * @param output - `ss -tlnp sport = :<port>` 的 stdout
 * @param port - 反向端口
 * @returns sshd 监听进程 pid；持有者非 sshd 或无监听时 null
 */
export function parseSshdListenPid(output: string, port: number): number | null {
  for (const line of output.split('\n')) {
    const columns = line.trim().split(/\s+/);
    // 列形态：LISTEN <recv-q> <send-q> <local> <peer> users:(...)
    const local = columns[3];
    if (local === undefined || !local.endsWith(`:${port}`)) continue;
    const holder = line.match(/users:\(\("([^"]+)",pid=(\d+)/);
    if (holder === null) continue;
    const [, name, pidText] = holder;
    if (!name.startsWith('sshd')) continue;
    const pid = Number.parseInt(pidText, 10);
    if (Number.isInteger(pid) && pid > 0) return pid;
  }
  return null;
}

/**
 * 清理反向端口上的僵死 sshd 持有者（断网类中断的残留绑定）。
 *
 * 飞行模式/拔网线这类瞬断会把本机 SSH 客户端瞬间掐死，远端 sshd 为该连接
 * 开的会话子进程还占着反向端口监听，要等 TCP keepalive 超时（可达数十秒）
 * 才释放，期间挂接重试全部被拒。持有者只服务一个已死的客户端，定点清理
 * 安全且立竿见影：`ss` 找到监听持有者 → 校验进程名是 sshd（防误杀用户
 * 自己的服务）→ kill → 复核端口已释放。清理成功后同一端口可直接重挂，
 * 远端 dsh 的 patch 指向不变，无需重启远端进程。
 *
 * 安全边界：健康持有（另一活视图的凭据代理）在调用方已按 'healthy' 分流，
 * 走不到这里；本函数只对「TCP 可连但无响应 + 持有者是 sshd」的组合动手，
 * 其他一律不动（返回 false 走既有退避重试）。
 *
 * @param transport - 传输实例
 * @param port - 反向端口
 * @returns 是否清理成功（端口已释放）
 */
async function clearStaleSshdBinding(
  transport: RemoteTransport,
  port: number,
): Promise<boolean> {
  try {
    const listed = await transport.exec(`ss -tlnp sport = :${port}`, { allowNonZeroExit: true });
    const pid = parseSshdListenPid(listed.stdout, port);
    if (pid === null) {
      log.info(
        `反向端口 ${port} 的持有者不是 sshd 会话（或进程信息不可见），不清理`,
        { port, hostAlias: transport.hostAlias },
      );
      return false;
    }
    await transport.exec(`kill ${pid}`, { allowNonZeroExit: true });
    const after = await transport.exec(`ss -tln sport = :${port}`, { allowNonZeroExit: true });
    if (after.stdout.includes(`:${port}`)) {
      log.warn(
        `反向端口 ${port} 清理后仍被监听（kill 未生效或另有持有者），按未清理处理`,
        { port, hostAlias: transport.hostAlias },
      );
      return false;
    }
    return true;
  } catch (error) {
    log.warn(
      `反向端口 ${port} 僵死持有者清理失败: ${toErrorMessage(error)}`,
      { port, hostAlias: transport.hostAlias },
    );
    return false;
  }
}

/**
 * 建立隧道：启动凭据代理、挂反向转发、建正向隧道。
 *
 * 反向转发按传输类型分流：WSL 向会话持有的 ReverseListener 挂凭据
 * handler（监听在分配阶段已建立，这里只是接线，且挂接后立刻做反向链路
 * 自检）；SSH 维持 transport.forwardIn 不变。
 *
 * @param transport - 已连接的传输实例
 * @param options - 会话打开选项
 * @param processInfo - 远端进程信息
 * @param credential - 凭据代理实例；undefined 表示不带凭据路径
 * @param reverseListener - WSL 反向监听器（分配阶段绑定）；SSH 路径为 undefined
 * @returns 正向隧道与反向转发句柄（WSL 后者恒 undefined——监听器即句柄）
 * @throws RemoteError 隧道建立失败（失败路径会先停掉已启动的凭据代理，
 *         不把持有事件循环的监听泄漏给调用方）
 */
export async function setupTunnels(
  transport: RemoteTransport,
  options: OpenSessionOptions,
  processInfo: RemoteProcessInfo,
  credential: TunnelProxyCredential | undefined,
  reverseListener: ReverseListener | undefined,
): Promise<{ forward: LocalForward; reverseHandle: ReverseHandle | undefined }> {
  // 9. 起本机 LLM 代理并挂反向转发
  let reverseHandle: ReverseHandle | undefined;
  let forward: LocalForward | undefined;
  try {
    if (credential) {
      log.info('步骤9: 启动密钥代理');
      options.onStageStart?.('启动密钥代理');
      await credential.start();
      log.info('步骤9: 代理已启动，开始挂反向转发', { reversePort: credential.reversePort });

      if (reverseListener !== undefined) {
        // WSL：向会话持有的监听器挂凭据 handler。分配阶段绑定的监听对
        // 杂散连接一律销毁，挂接后到达的连接才被代理接管
        reverseListener.setHandler((connection) => {
          credential.handleReverseConnection(connection.stream);
        });
        log.info('步骤9: WSL 反向监听已挂接凭据代理', {
          hosts: reverseListener.hosts.join(','),
          port: reverseListener.port,
        });
        // 反向链路自检（可观测性是硬要求）：从 WSL 内探测反向端点，
        // 拿到任何 HTTP 状态码即证明链路通；不通则 warn + 面板可见
        await checkWslReverseLink(transport, credential, options);
      } else {
        reverseHandle = await attachReverseForward(transport, credential, options);
      }

      log.info('步骤9完成: 反向转发已挂载');
      const missing = credential.missingKeyEnvs;
      if (missing.length === 0) {
        options.onStageDone?.(
          `反向端口 ${credential.reversePort} → 本机代理（${credential.routeCount} 条路由）`,
        );
      } else {
        options.onStageDone?.(
          `反向端口 ${credential.reversePort} → 本机代理（${credential.routeCount} 条路由；`
          + `本机缺 key：${missing.join('、')}）`,
        );
      }
    }

    // 10. 建正向隧道。监听器跨重连存活，端口从此不再变化；
    //     转发失败告警经钩子上报（插件形态接日志缓冲；CLI 缺省直写 stderr）
    log.info('步骤10: 建立正向隧道');
    options.onStageStart?.('建立正向隧道');
    const hooks = {
      ...(options.onForwardError ? { onForwardError: options.onForwardError } : {}),
    };
    const requestedLocalPort = options.localPort ?? 0;
    forward = new LocalForward(transport, '127.0.0.1', processInfo.port, hooks);
    let localPort: number;
    try {
      localPort = await forward.listen(requestedLocalPort);
    } catch (error) {
      // 显式/偏好端口监听失败一律报错终止（用户明确要求，不再静默回退）：
      // 静默换端口会让远端页面按 origin 保存的浏览器配置悄悄失效，用户还以为
      // 端口在生效；端口冲突应当面暴露，让用户决定换端口还是先清占用
      throw new Error(requestedLocalPort === 0
        ? `本机端口自动分配失败（无可用端口）：${toErrorMessage(error)}`
        : `本机端口 ${requestedLocalPort} 监听失败：${toErrorMessage(error)}`);
    }
    log.info('步骤10完成: 正向隧道就绪', { localPort, remotePort: processInfo.port });
    options.onStageDone?.(`127.0.0.1:${localPort} → 远端 ${processInfo.port}`);

    return { forward, reverseHandle };
  } catch (error) {
    // 失败兜底：步骤 9/10 任何一步失败都要回收已建立的资源。凭据代理的
    // 本机 HTTP 监听持有事件循环——只 dispose 传输不放它，进程会挂着不退
    // （CLI 形态表现为「连接失败后命令不返回」，supervisor 卡在连接中）。
    // 正向隧道同理（close 幂等，未 listen 的实例关了也无害）
    log.warn(
      `隧道建立失败，回收已启动的资源: ${toErrorMessage(error)}`,
      { hostAlias: transport.hostAlias },
    );
    await forward?.close().catch(() => { /* 关闭失败不影响错误上抛 */ });
    await reverseHandle?.close().catch(() => { /* 关闭失败不影响错误上抛 */ });
    await credential?.stop();
    throw error;
  }
}

/**
 * 启动远端 dsh。
 *
 * 端口分配有固有竞态（探到空闲与实际绑定之间存在窗口），
 * 所以失败后换端口重试一次。
 *
 * 环境注入三层合并（后者覆盖前者同名键，**仅 SSH 有代理层**）：
 * `collectProxyEnv(options.proxy)`（面板代理显式值，`DSH_REMOTE_PROXY`
 * 环境变量兜底）< `options.extraEnv`（面板环境变量）< `credential.remoteEnv()`
 * （凭据占位键最高优先，防被用户 env 覆盖导致远端报 MISSING_CREDENTIAL）。
 * WSL 连接**无代理层**——即使宿主进程设了 `DSH_REMOTE_PROXY` 也不注入：
 * 该变量是为 SSH 远端装插件走代理设计的，WSL 内出网语义不同（NAT/镜像
 * 模式直连宿主网络），代理键塞进 WSL 进程只会得到错误路由。
 *
 * @param transport - 传输实例
 * @param provisioned - 引导结果
 * @param sessionId - 会话 id
 * @param options - 打开选项（进度回调、传输形态、代理、用户自定义 env 与 WSL 用户名）
 * @param port - 预分配的 web 端口
 * @param credential - 凭据策略；存在则占位凭据进环境
 * @returns 远端进程信息
 * @throws RemoteError('EXEC_FAILED') 用户 env 键名非法或启动失败
 */
export async function launch(
  transport: RemoteTransport,
  provisioned: ProvisionResult,
  sessionId: string,
  options: Pick<OpenSessionOptions, 'onStageStart' | 'onStageDone' | 'transportType' | 'proxy' | 'extraEnv' | 'wslUser' | 'remoteCwd'>,
  port: number,
  credential: TunnelProxyCredential | undefined,
): Promise<RemoteProcessInfo> {
  // 合并前先校验用户 env 的键名：remote-process.ts 的 envAssignments 把
  // 键名不经 quote 直接插值进 shell 命令，非法键名 = 命令注入；保留键
  // （DSH_HOME/DSH_AGENTS_HOME/PATH）被用户值覆盖会破坏会话隔离与技能共享契约
  assertSafeEnvKeys(options.extraEnv ?? {}, `主机 ${transport.hostAlias}`);
  const extraEnv: Record<string, string> = {
    // 代理层仅 SSH：WSL 连接切断 DSH_REMOTE_PROXY 兜底（见函数 JSDoc）。
    // 判定用 !== 'wsl' 而非 === 'ssh'：transportType 是可选字段（缺省语义
    // 'ssh'），CLI 的 SSH 连接不传该字段（undefined）——用 === 'ssh' 会把
    // CLI SSH 连接的代理兜底一并误切断
    ...(options.transportType !== 'wsl' ? collectProxyEnv(options.proxy) : {}),
    ...(options.extraEnv ?? {}),
    ...(credential ? credential.remoteEnv() : {}),
  };
  // 只打键名不打值：值可能含代理认证信息或敏感 token
  const injectedEnvKeys = Object.keys(extraEnv);
  if (injectedEnvKeys.length > 0) {
    log.info('将注入远端 dsh 的环境变量', {
      hostAlias: transport.hostAlias,
      keys: injectedEnvKeys.join(','),
    });
  }

  const tried: number[] = [port];
  let lastError: unknown;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    options.onStageStart?.(`启动远端 dsh（端口 ${port}）`);
    try {
      const info = await startRemoteDsh({ transport, paths: provisioned.paths }, {
        sessionId,
        dshBin: provisioned.dsh.dshBin,
        dshHome: provisioned.profile.dshHome,
        profileName: provisioned.profile.profileName,
        nodeBinDir: provisioned.node.binDir,
        // 远端工作目录参与启动脚本的 cd：远端 dsh 的 cwd 决定远端窗口的默认会话目录
        cwd: options.remoteCwd,
        port,
        ...(provisioned.profile.patchFile ? { patchFile: provisioned.profile.patchFile } : {}),
        ...(Object.keys(extraEnv).length > 0 ? { extraEnv } : {}),
        // WSL 用户名透传：远端 dsh 必须与 probe/安装用同一用户跑，否则
        // .runtime 材料（600 权限）属主错位，远端进程读不回凭据材料
        ...(options.wslUser !== undefined ? { wslUser: options.wslUser } : {}),
      });
      options.onStageDone?.(`pid ${info.pid}`);
      return info;
    } catch (error) {
      lastError = error;
      // 端口冲突是预期内的竞态，换端口重试；其他错误重试也无意义，但
      // 区分成本高于收益——第二次失败就会如实抛出
      if (attempt === 0) {
        const [next] = await allocateRemotePorts(transport, 1, { exclude: tried });
        tried.push(next!);
        port = next!;
      }
    }
  }

  throw new RemoteError(
    'EXEC_FAILED',
    `在主机 ${transport.hostAlias} 上启动远端 dsh 失败（已试端口 ${tried.join('、')}）：`
      + toErrorMessage(lastError),
    { cause: lastError, hostAlias: transport.hostAlias },
  );
}

/**
 * 反向转发挂载尝试次数：桌面重启后旧通道的 sshd 端口释放有竞态窗口，
 * 3 次实测不够（ECONNRESET 风暴后 sshd 释放可达 20 秒），放宽到 5 次
 */
const REVERSE_ATTACH_ATTEMPTS = 5;
/** 第 n 次失败后的重试延时（毫秒）：逐级递增，覆盖 sshd 缓慢释放的窗口 */
const REVERSE_ATTACH_RETRY_MS = [2_000, 4_000, 6_000, 8_000];

/**
 * 把反向转发挂到指定传输上（SSH 路径）。
 *
 * 失败处置按错误形态与持有者健康度分流（探测判据见
 * {@link probeReverseHolderHealth}）：
 *
 * - **端口占用 + 健康持有**（多视图并发：另一视图的凭据代理先到先得，
 *   sshd 拒绝重复绑定）→ 立即降级返回 undefined 不阻断会话。健康持有
 *   不会因等待而释放，无意义重试只会白等 20 秒；占用类错误的识别必须
 *   覆盖 ssh2 的 `Unable to bind` 文案（{@link isSshBindConflict}）。
 * - **端口占用 + 僵死持有**（断网类中断留下的 sshd 残留绑定：TCP 可连
 *   但无响应）→ 定点清理持有者（{@link clearStaleSshdBinding}，仅限
 *   sshd 会话进程）后同端口立即重挂——远端 dsh 的 patch 指向不变，
 *   无需重启远端进程。
 * - **其余错误**（探测不明、sshd 禁 TcpForwarding、清理不成等）→ 维持
 *   既有重试语义（逐级退避共 5 次），耗尽后抛 CONNECT_FAILED 让上层
 *   重连逻辑接管。端口迁移（换端口重写材料）仍在 open 流水线的探测
 *   阶段完成（probeReverseHolderHealth 供其复用），挂接阶段只见已迁移
 *   后的干净端口。
 *
 * @param transport - 传输实例
 * @param credential - 凭据代理
 * @param options - 打开选项（进度回调）
 * @returns 反向转发句柄；仅多视图端口冲突降级时 undefined
 * @throws RemoteError 重试耗尽仍失败（降级情形已在循环内提前返回）
 */
export async function attachReverseForward(
  transport: RemoteTransport,
  credential: TunnelProxyCredential,
  options: Pick<OpenSessionOptions, 'onStageSkip'>,
): Promise<ReverseHandle | undefined> {
  const port = credential.reversePort;
  let lastError: unknown;
  for (let attempt = 1; attempt <= REVERSE_ATTACH_ATTEMPTS; attempt += 1) {
    try {
      const handle = await transport.forwardIn?.(port, (connection) => {
        credential.handleReverseConnection(connection.stream);
      });
      if (handle === undefined) {
        // 传输未实现 forwardIn（可选能力）。WSL 路径在 setupTunnels 已分流到
        // ReverseListener，走到这里说明编排接线错误——重试无意义，按挂接失败处理
        const message = `传输 ${transport.hostAlias} 不支持 forwardIn，反向端口 ${port} 无法挂接`
          + '（密钥代理将不可用）';
        log.error(message, { port, hostAlias: transport.hostAlias });
        options.onStageSkip?.(message);
        return undefined;
      }
      // 重试后的成功要留痕：说明确实发生了端口释放竞态，方便回溯
      if (attempt > 1) {
        log.info(`反向端口 ${port} 第 ${attempt} 次尝试挂接成功`, { hostAlias: transport.hostAlias });
      }
      return handle;
    } catch (error) {
      lastError = error;
      log.warn(
        `反向端口 ${port} 第 ${attempt}/${REVERSE_ATTACH_ATTEMPTS} 次挂接失败（主机 ${transport.hostAlias}）`
          + `: ${toErrorMessage(error)}`,
        { port, hostAlias: transport.hostAlias },
      );
      if (isSshBindConflict(error)) {
        // 端口占用：区分健康持有（多视图并发，预期情形）与僵死占用
        const holder = await probeReverseHolderHealth(transport, port);
        if (holder === 'healthy') {
          log.warn(
            `反向端口 ${port} 已由健康凭据代理持有（多视图并发），本视图降级不挂接`,
            { port, hostAlias: transport.hostAlias },
          );
          options.onStageSkip?.(
            `反向端口 ${port} 已由同一会话的其他本机进程持有（密钥代理由它维持），本视图不再挂接`,
          );
          return undefined;
        }
        if (holder === 'zombie') {
          // 僵死占用：TCP 可连但无响应——健康凭据代理对无令牌请求必回状态行，
          // 且兄弟视图先起代理后挂接（绑定出现时代理已就绪），所以「绑定在而
          // 不应答」就是死客户端的残留绑定。定点清理（仅限 sshd 会话进程）
          // 成功则同端口立即重挂：patch 指向不变，远端 dsh 无需重启，也不必
          // 等 keepalive。清理不了（非 sshd 持有/命令失败）走既有退避重试
          const cleared = await clearStaleSshdBinding(transport, port);
          if (cleared) {
            log.info(
              `反向端口 ${port} 僵死持有者已清理，立即重挂`,
              { port, hostAlias: transport.hostAlias },
            );
            continue;
          }
        }
        // 其他情形（free/unknown/清理不成）：占用可能随等待消失，维持既有
        // 退避重试；端口迁移仍由 open 流水线的探测阶段兜底
        if (attempt < REVERSE_ATTACH_ATTEMPTS) {
          await cancellableWait(REVERSE_ATTACH_RETRY_MS[attempt - 1]!);
        }
        continue;
      }
      // 最常见之外的其他错误（含 sshd 禁 TcpForwarding）：等一拍再试，
      // 而不是立刻降级成「无密钥代理」——那会让远端所有模型调用 no-response
      if (attempt < REVERSE_ATTACH_ATTEMPTS) {
        await cancellableWait(REVERSE_ATTACH_RETRY_MS[attempt - 1]!);
      }
    }
  }
  // 重试耗尽：健康持有已在循环内降级返回，剩余都是真实故障——抛错让
  // 上层重连逻辑接管（重连成功后再次尝试挂接；最终重开连接时由探测
  // 阶段完成端口迁移）
  const summary = `反向端口 ${port} 挂接失败（主机 ${transport.hostAlias}，已重试 ${REVERSE_ATTACH_ATTEMPTS} 次）`
    + `: ${toErrorMessage(lastError)}`;
  log.error(summary, { port, hostAlias: transport.hostAlias });
  options.onStageSkip?.(
    `反向端口 ${port} 挂接失败（已重试 ${REVERSE_ATTACH_ATTEMPTS} 次）：${toErrorMessage(lastError)}`
      + '——将触发整体重连重试',
  );
  throw new RemoteError(
    'CONNECT_FAILED',
    summary,
    { cause: lastError, hostAlias: transport.hostAlias },
  );
}
