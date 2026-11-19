/**
 * @file 本机会话端口偏好存储
 * @description 把「每个会话上一次成功监听的本机转发端口」落盘
 *              （`~/.dsh/remote-local-ports.json`），供下次打开同一
 *              （主机, 远端目录）会话时优先复用。
 *
 *              为什么需要它：远端页面的浏览器存储（localStorage / IndexedDB /
 *              Cache API）按 origin（`scheme://host:port`）隔离，本机转发端口
 *              一变，远端 dsh 界面就读不到上次的插件配置——表现为「重启后配置
 *              丢失」。端口固定 = origin 固定 = 浏览器存储可延续。
 *
 *              语义边界：
 *              - 只是**偏好**：端口被别的进程占用时由调用方（open-pipeline）
 *                直接报错终止（不静默回退，避免 origin 变化悄悄丢配置）
 *              - 只在本机落盘，不含任何凭据；读失败回落空表，写失败只告警不抛
 *              - 同步读-改-写：单次调用内没有 await，不存在交错丢更新
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { toErrorMessage } from '../util/errors.js';
import { createLogger } from '../util/logger.js';

const log = createLogger('local-port-store');

/** 落盘文件名（与 remote-sessions.json 等同目录） */
const STORE_FILE_NAME = 'remote-local-ports.json';

/** 默认落盘目录 */
const DEFAULT_BASE_DIR = join(homedir(), '.dsh');

/** 可用端口下界：1024 以下属特权端口，不参与偏好记录 */
const MIN_PORT = 1024;

/** 可用端口上界 */
const MAX_PORT = 65_535;

/** 落盘格式版本（结构不兼容变更时递增） */
const STORE_VERSION = 1;

/** 落盘文件结构 */
interface PortStoreFile {
  /** 格式版本 */
  version: 1;
  /** 会话 id → 上次成功监听的本机端口 */
  ports: Record<string, number>;
}

/**
 * 读取某会话偏好的本机端口。
 *
 * @param sessionId - 会话 id（由主机别名与远端目录计算，见 util/session-id.ts）
 * @param baseDir - 落盘目录（默认 `~/.dsh`；测试传临时目录）
 * @returns 可用端口；未记录或记录值非法时 undefined
 */
export function getPreferredLocalPort(sessionId: string, baseDir?: string): number | undefined {
  const port = readStore(baseDir ?? DEFAULT_BASE_DIR).ports[sessionId];
  return isUsablePort(port) ? port : undefined;
}

/**
 * 记录某会话成功监听的本机端口（读-改-写整表后原子落盘）。
 *
 * 写失败只告警不抛：端口偏好属于体验优化，不能因此阻断会话建立。
 *
 * @param sessionId - 会话 id
 * @param port - 实际监听端口（不在可用区间内则忽略）
 * @param baseDir - 落盘目录（默认 `~/.dsh`；测试传临时目录）
 */
export function rememberLocalPort(sessionId: string, port: number, baseDir?: string): void {
  if (!isUsablePort(port)) {
    log.warn(`拒绝记录不可用的本机端口 ${port}（会话 ${sessionId}）`);
    return;
  }
  const dir = baseDir ?? DEFAULT_BASE_DIR;
  try {
    const file = readStore(dir);
    if (file.ports[sessionId] === port) return;
    file.ports[sessionId] = port;
    writeStore(file, dir);
    log.info(`本机端口偏好已记录：${sessionId} → ${port}`);
  } catch (error) {
    // 落盘失败不影响本次会话；下次连接会重新分配，仅告警留痕
    log.warn(`记录本机端口偏好失败（不影响会话）：${toErrorMessage(error)}`);
  }
}

/**
 * 判断端口能否作为偏好端口（整数且落在可用区间内）。
 *
 * @param port - 待判定值（可能来自手工编辑的落盘 JSON，运行时形状未知）
 * @returns 合法返回 true
 */
function isUsablePort(port: unknown): port is number {
  return typeof port === 'number' && Number.isInteger(port) && port >= MIN_PORT && port <= MAX_PORT;
}

/**
 * 读取整张表（容错）。
 *
 * @param dir - 落盘目录
 * @returns 合法形状的表；文件缺失、损坏或形状不对时返回空表
 */
function readStore(dir: string): PortStoreFile {
  const filePath = join(dir, STORE_FILE_NAME);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
  } catch (error) {
    // 首次运行没有文件、手工编辑损坏都按空表处理；损坏时告警留诊断线索
    log.warn(`读取本机端口偏好失败（按空表处理）：${toErrorMessage(error)}`);
    return emptyStore();
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    log.warn('本机端口偏好文件形状不符（根不是对象），按空表处理');
    return emptyStore();
  }
  const rawPorts = (parsed as { ports?: unknown }).ports;
  if (typeof rawPorts !== 'object' || rawPorts === null || Array.isArray(rawPorts)) {
    log.warn('本机端口偏好文件缺少 ports 结构，按空表处理');
    return emptyStore();
  }
  const ports: Record<string, number> = {};
  for (const [sessionId, port] of Object.entries(rawPorts as Record<string, unknown>)) {
    if (isUsablePort(port)) ports[sessionId] = port;
  }
  return { version: STORE_VERSION, ports };
}

/** 空表 */
function emptyStore(): PortStoreFile {
  return { version: STORE_VERSION, ports: {} };
}

/**
 * 原子写入整张表。
 *
 * 先写同目录临时文件再 rename（同一文件系统内原子），并发读者不会看到半个
 * 文件；临时名带本机 pid，避免并发写互相覆盖。权限 0o600——内容不含凭据，
 * 但沿用同目录配置文件的权限习惯（Windows 上 mode 位无效，靠用户目录 ACL）。
 *
 * @param file - 待写入内容
 * @param dir - 落盘目录
 * @throws Error 写入失败（中文消息含路径）
 */
function writeStore(file: PortStoreFile, dir: string): void {
  mkdirSync(dir, { recursive: true });
  const finalPath = join(dir, STORE_FILE_NAME);
  const tmpPath = `${finalPath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(file, undefined, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  try {
    renameSync(tmpPath, finalPath);
  } catch (error) {
    // rename 失败要清掉临时文件，否则会在目录里累积
    try { rmSync(tmpPath, { force: true }); } catch { /* 清理失败无妨 */ }
    throw new Error(`写入本机端口偏好失败（${finalPath}）：${toErrorMessage(error)}`);
  }
}
