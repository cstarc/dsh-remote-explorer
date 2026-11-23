/**
 * @file 桌面端整窗浮动桌面（body 级覆盖层 + webview 载体）
 * @description 桌面壳是单 OS 窗口，且主窗口标题栏控件（收起侧边栏/应用/编辑）渲染在
 *              比 shell.overlay（z-index 20）更高的层叠上下文里——slot 内的 React 盖
 *              不住它们。又因浏览器半 bundle 只 external `react`、不含 react-dom，
 *              用不了 createPortal。所以浮层用 **vanilla DOM 直接挂到 document.body**、
 *              给最高 z-index：完整盖住主窗口全部网页内容（含那排标题栏按钮），远程
 *              dsh 页面铺满整窗，观感即一个独立窗口；右上角原生的最小化/最大化/关闭
 *              由 Electron 绘制，永远浮在网页之上（盖不掉，也本就该留着）。
 *
 * 载体契约（与第一方 ui-sidebar-browser 的 ElectronWebViewImpl 同一时序）：
 * - webview 必须以 about:blank#<lease> 创建并带 partition，主进程 will-attach-webview
 *   才放行；首次 dom-ready 后才能 loadURL；关闭必须 release（泄漏会占住 partition）。
 *
 * 返回/关闭/停止全部走远程页面自己的 handoff pill（侧栏底部绿点+主机名）——不再自建
 * 顶栏。桌面端把 managerUrl 设成假意图 origin OVERLAY_INTENT_ORIGIN，于是 handoff 的
 * 三个动作变成可被本浮层拦截的意图信号（handoff 代码零改动、无需重新引导）：
 * - 「返回本地管理页」= window.open(managerUrl) → 被桌面壳 deny 并经 browserOpenRequested
 *   转发到 onOpenRequested → 收起浮层（会话保留）
 * - 「关闭/停止并返回」= location.href = managerUrl/#handoff-(disconnect|stop)=<id> →
 *   本浮层监听 webview 的 will-navigate 截获 → 执行 postDisconnect 后收起
 * 兜底：宿主 document 有焦点时（webview 尚未就绪/未夺焦）Esc 也可收起浮层。
 *
 * 已知取舍：应用重载后浮层不自动恢复（lease 是进程生命周期），从面板重开即可；
 * webview 夺焦后宿主收不到键盘事件，故 Esc 仅在加载阶段可靠，之后以 handoff pill 为准。
 */

import * as React from 'react';
import type { ReactNode } from 'react';
import { desktopBrowser } from './desktop-bridge.js';
import { installClipboardFallback } from './clipboard-fallback.js';
import { overlayTopInset, adaptOverlayRoot } from './overlay-inset.js';
import { createLogger } from '../util/logger.js';

const log = createLogger('remote-window');
import { postDisconnect, postRestart } from './api.js';
import type { RemoteExplorerLocaleKey } from './locales.js';

/**
 * 桌面浮层模式下交给 handoff 的假 managerUrl origin。
 *
 * 不是真实网络地址：handoff 的「返回」用它 window.open（被桌面壳 deny 并转发给
 * 浮层），「关闭/停止」用它做 location.href 目标（浮层监听 will-navigate 截获）。
 * 选 https 且非本机 dsh host，才能过桌面壳 guest 的 allowedNavigation 白名单。
 */
export const OVERLAY_INTENT_ORIGIN = 'https://dsh-remote-handoff.overlay';

/** 分屏开关的持久化键（用户偏好，跨会话记住） */
const SPLIT_MODE_KEY = 'dsh-remote-explorer:split-mode';

/** 分屏比例的持久化键（远程窗占右侧的比例） */
const SPLIT_RATIO_KEY = 'dsh-remote-explorer:split-ratio';

/** 默认分屏比例 */
const DEFAULT_SPLIT_RATIO = 0.5;

/** 比例上下限：两侧都至少留 20%，否则分屏没有操作意义 */
const MIN_SPLIT_RATIO = 0.2;
const MAX_SPLIT_RATIO = 0.8;

/**
 * 远端页面在分屏下的最小可读布局宽度（CSS px）。
 *
 * 远端界面（侧栏 + 对话区）有自己的最小宽度，容器窄于此就整体缩放而不是
 * 让内容溢出被裁。
 */
const MIN_REMOTE_LAYOUT_WIDTH = 960;

/** 浮层工具条位置的持久化键（相对浮层左上角的 px；缺省 = 贴右上角） */
const TOOLBAR_POS_KEY = 'dsh-remote-explorer:toolbar-pos';

/** 工具条距容器边缘的最小留白（px） */
const TOOLBAR_MARGIN = 8;

/** 工具条位置（相对浮层容器左上角，px） */
interface ToolbarPosition {
  /** 左偏移 */
  x: number;
  /** 上偏移 */
  y: number;
}

/**
 * 读回工具条位置。
 *
 * @returns 位置；没拖过或数据损坏时 undefined（走默认的右上角布局）
 */
function readToolbarPos(): ToolbarPosition | undefined {
  try {
    const raw = localStorage.getItem(TOOLBAR_POS_KEY);
    if (raw === null) return undefined;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return undefined;
    const { x, y } = parsed as { x?: unknown; y?: unknown };
    if (typeof x !== 'number' || typeof y !== 'number') return undefined;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return undefined;
    return { x, y };
  } catch {
    // localStorage 不可用或内容损坏：用默认位置
    return undefined;
  }
}

/**
 * 记住工具条位置。
 *
 * @param pos - 当前位置
 */
function saveToolbarPos(pos: ToolbarPosition): void {
  try {
    localStorage.setItem(TOOLBAR_POS_KEY, JSON.stringify({ x: Math.round(pos.x), y: Math.round(pos.y) }));
  } catch { /* 记忆失败只影响下次打开，不影响本次 */ }
}

/**
 * 读回分屏偏好。
 *
 * @returns 是否分屏 + 归一后的比例
 */
function readSplitState(): { split: boolean; ratio: number } {
  try {
    const split = localStorage.getItem(SPLIT_MODE_KEY) === '1';
    const raw = Number.parseFloat(localStorage.getItem(SPLIT_RATIO_KEY) ?? '');
    const ratio = Number.isFinite(raw)
      ? Math.min(MAX_SPLIT_RATIO, Math.max(MIN_SPLIT_RATIO, raw))
      : DEFAULT_SPLIT_RATIO;
    return { split, ratio };
  } catch {
    // 隐私模式等场景 localStorage 不可用：不记忆，用默认整窗
    return { split: false, ratio: DEFAULT_SPLIT_RATIO };
  }
}

/**
 * 记住分屏偏好。
 *
 * @param split - 是否分屏
 * @param ratio - 远程窗占比
 */
function saveSplitState(split: boolean, ratio: number): void {
  try {
    localStorage.setItem(SPLIT_MODE_KEY, split ? '1' : '0');
    localStorage.setItem(SPLIT_RATIO_KEY, String(ratio));
  } catch { /* 记忆失败只影响下次默认值，不影响本次布局 */ }
}

/** Electron webview 元素的最小扩展面（loadURL/getURL 由 Electron 注入，DOM 标准类型没有） */
interface WebViewElement extends HTMLWebViewElement {
  /** 导航到指定 URL（返回 Promise，加载失败 reject） */
  loadURL(url: string): Promise<void>;
  /** 当前 URL */
  getURL(): string;
  /**
   * 设置 guest 页面的缩放系数（Electron webview 注入；旧版可能没有）。
   *
   * 分屏时用它整体缩小远端页面：远端界面有自己的最小布局宽度，硬挤窄会把
   * 右侧裁掉，缩放能让整页仍然完整可见。
   */
  setZoomFactor?(factor: number): void;
  /**
   * 在 guest 主世界执行脚本（Electron webview 注入；旧版可能没有）。
   *
   * 用于剪贴板兜底注入：壳拒绝租用 webview 的全部权限，页面复制按钮只能靠
   * guest 内的 writeText 包装恢复。
   */
  executeJavaScript?(code: string, userGesture?: boolean): Promise<unknown>;
}

/** Electron webview 的 will-navigate 事件（Electron 注入，DOM 标准类型没有） */
interface WillNavigateEvent extends Event {
  /** 即将导航到的 URL */
  url?: string;
}

/** 浮层目标：打开哪条会话 */
export interface RemoteWindowTarget {
  /** 会话 id（断开动作的目标） */
  sessionId: string;
  /** 隧道转发后的远端 dsh 界面地址（含远端访问令牌） */
  url: string;
  /** 主机别名（仅作诊断/日志，不再渲染成顶栏 pill） */
  hostAlias: string;
  /** 窗口 key：视图 id 优先，缺省用会话 id（同会话多窗口各开一个） */
  viewKey?: string;
}

/**
 * 已打开的浮层窗口：key = viewKey（视图 id，缺省 sessionId）。
 *
 * 多开语义：同会话多个视图各开各的窗口；不同会话也各开各的。窗口堆叠，
 * 点击置顶，Esc 关最近打开的一个。
 */
const windows = new Map<string, RemoteWindowTarget>();
/** 发布给 useSyncExternalStore 的不可变快照 */
let snapshot = new Map(windows);
/** 订阅者集合（面板按钮与浮层组件分属不同 slot，经本 store 通信） */
const listeners = new Set<() => void>();
/** 窗口 z-index 计数：点击置顶 */
let zTop = 2_147_483_000;

/** 通知全部订阅者 */
function publish(): void {
  snapshot = new Map(windows);
  for (const listener of [...listeners]) listener();
}

/** store 的 useSyncExternalStore 订阅面 */
function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** store 快照（引用稳定，未变时返回同一对象） */
function getWindows(): Map<string, RemoteWindowTarget> {
  return snapshot;
}

/** 窗口 key：视图 id 优先，缺省用会话 id（旧调用方兼容） */
function keyOf(target: RemoteWindowTarget): string {
  return target.viewKey ?? target.sessionId;
}

/**
 * 打开整窗浮层（桌面端调用）。
 *
 * @param next - 目标会话；同 key 幂等，不同 key 各开各的窗口
 */
export function openRemoteWindow(next: RemoteWindowTarget): void {
  log.info('打开远程窗口', { sessionId: next.sessionId, hostAlias: next.hostAlias, viewKey: keyOf(next) });
  windows.set(keyOf(next), next);
  publish();
}

/**
 * 会话重启后刷新已打开的浮层窗口。
 *
 * 同一会话可能开了多个视图窗口：全部换成新地址（令牌随重启更换，旧地址会
 * 401）。没打开的会话不会硬拉起来。
 *
 * @param next - 新目标（sessionId 用于判同）
 */
export function refreshRemoteWindow(next: RemoteWindowTarget): void {
  let changed = false;
  for (const [key, win] of windows) {
    if (win.sessionId !== next.sessionId) continue;
    windows.set(key, { ...win, url: next.url });
    changed = true;
  }
  if (changed) publish();
}

/**
 * 收起窗口：target 精确命中窗口 key（视图 id）时收起该窗口；命中某窗口的
 * 会话 id 时收起该会话的全部视图窗口。双命中是因为开窗路径有两个入口——
 * 行按钮开窗以视图 id 为 key，连接就绪后的自动开窗历史上以会话 id 为 key——
 * 断开按钮（行 id = 视图 id）与主机级断开（只有会话 id）都要能收干净。
 */
export function closeRemoteWindow(target: string): void {
  let changed = false;
  for (const [key, win] of windows) {
    if (key === target || win.sessionId === target) {
      windows.delete(key);
      changed = true;
    }
  }
  if (changed) publish();
}

/** Esc 兜底：关闭最近打开的一个窗口 */
export function closeTopWindow(): void {
  const keys = [...windows.keys()];
  if (keys.length > 0) closeRemoteWindow(keys[keys.length - 1]!);
}

/** 浮层 props（locale 面由 slots 框架注入） */
export interface RemoteWindowOverlayProps {
  /** 命名空间绑定的翻译函数 */
  t: (key: RemoteExplorerLocaleKey) => string;
}

/** 把未知异常归一成展示文本 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 整窗浮层入口（注册在 shell.overlay；渲染 null，真正 DOM 挂 body 由 effect 管理）。
 *
 * @param props - locale 注入面
 * @returns 恒 null（浮层不在 slot 树里渲染，见文件头）
 */
export function RemoteWindowOverlay(props: RemoteWindowOverlayProps): ReactNode {
  const { t } = props;

  const windows = React.useSyncExternalStore(subscribe, getWindows);
  /** 每个窗口的清理函数：发布只挂载/卸载增量，已开窗口的 webview 不重建 */
  const cleanups = React.useRef(new Map<string, () => void>());

  const mountWindow = (target: RemoteWindowTarget): (() => void) => {
    const viewKey = keyOf(target);
    log.info('远程窗口浮层启动', { sessionId: target.sessionId, viewKey });
    const bridge = desktopBrowser();
    let disposed = false;
    let lease: string | undefined;
    let offOpenRequested: (() => void) | undefined;
    /** webview 实例：工具条的重启/分屏要在 acquire 之后才拿得到 */
    let webview: WebViewElement | undefined;
    /** 分屏状态（从 localStorage 恢复，整窗/分屏随用户切换） */
    const initialSplit = readSplitState();
    let splitMode = initialSplit.split;
    let splitRatio = initialSplit.ratio;
    /** 拖拽期间挂上的 window 监听：卸载时兜底解绑 */
    let endDrag: (() => void) | undefined;
    /** 工具条位置；undefined = 还没拖过（默认贴右上角） */
    let toolbarPos = readToolbarPos();
    /** 工具条拖动期间的 window 监听（卸载时兜底解绑） */
    let endToolbarDrag: (() => void) | undefined;

    // ---- body 级容器：最高 z-index 盖住主窗口一切网页内容 ----
    // 浮层从 top:0 铺满整窗，不再用 top 让位——改为在浮层内部顶部放一条不透明
    // 遮蔽条盖住 caption 行。caption 行里有网页内渲染的控件（侧栏开关、品牌图标
    // /New Session 按钮、可拖拽区），远程会话中它们操作的是宿主窗口界面、不该
    // 可见可点；右上角的最小化/最大化/关闭按钮由 Electron 原生绘制、永远在网页
    // 之上，会自然盖在遮蔽条上面，仍然可见可用。
    //
    // 遮蔽条高度来自 overlayTopInset：优先吃 dsh 本体发布在根元素上的 CSS 变量
    // --dsh-frame-chrome-top（语义即 chrome 顶部带宽，且全屏归零）→ 回退
    // --dsh-frame-top-clearance → 平台标记硬编码。写成 CSS var() 链而非读 JS
    // 计算值：var() 会随全屏切换自动重算，JS 读到的是挂载瞬间的快照，用户切
    // 全屏就失效。
    //
    // webview 与状态层用 top 偏移到遮蔽条底部（不能用 padding-top：绝对定位
    // 子元素的包含块是内边距盒，padding 移不动 inset:0 的子元素）。
    const topInset = overlayTopInset(adaptOverlayRoot(document.documentElement));
    const container = document.createElement('div');
    container.style.cssText = 'position:fixed;left:0;right:0;bottom:0;top:0;z-index:2147483647;'
      + 'background:var(--dsw-alias-bg-base,#101014);';
    // caption 遮蔽条：不透明、全宽、盖住 caption 行中网页内渲染的控件。
    // Electron 原生 caption 按钮画在网页之上，会自然盖在此条上面（仍可见可用）。
    // 高度用 var() 链随全屏切换自动归零——全屏时无原生控件也无 caption 行。
    //
    // -webkit-app-region: drag 让遮蔽条成为窗口拖拽区——与原 caption 行行为一致：
    // 原来被遮蔽的 caption 行本身就是可拖拽区（dsh .frame::before 带 app-region: drag，
    // macOS topStrip 带 data-window-drag）。不加这条属性时，鼠标在遮蔽条上拖动会
    // 命中被遮蔽的底层按钮（toggle/New Session），弹出禁止点击光标——不符合用户习惯。
    // Electron 原生 caption 按钮画在更上层且自带 no-drag，不受此声明影响。
    //
    // 背景色按平台区分：
    // - Windows：caption 行原背景是 --dsw-specific-sidebar-fill（见 dsh AppFrame.module.css
    //   .frame::before），遮蔽条用同色与原 caption 行无缝衔接
    // - macOS：frame 透明（靠窗口 vibrancy），sidebarCol 是半透明渐变——纯色无法匹配
    //   vibrancy，用 --dsw-alias-bg-base 让远端界面从顶部起一体（视觉上 caption 行
    //   变成了内容区底色，比色差更自然）
    // 用 CSS var() 链回退：优先 sidebar-fill（Windows），缺失时回退 bg-base（macOS/网页）
    const captionBar = document.createElement('div');
    captionBar.style.cssText = `position:absolute;left:0;right:0;top:0;height:${topInset};`
      + 'background:var(--dsw-specific-sidebar-fill,var(--dsw-alias-bg-base,#101014));'
      + 'z-index:2;-webkit-app-region:drag;';
    // 状态层（加载/错误/断开中）：不透明、压在 webview 之上（z-index:1），
    // 居中文字；就绪后隐藏让位给 webview。webview 本身全程可见——Electron 的
    // guest view 在 display:none 下 attach 拿不到真实尺寸、之后显示也不重新
    // 布局（实测只渲染顶部一条、下面全白），所以绝不能用隐藏 webview 来做加载态。
    // top 偏移到遮蔽条底部（caption 行下方），不覆盖 caption 遮蔽条。
    const status = document.createElement('div');
    status.style.cssText = `position:absolute;left:0;right:0;bottom:0;top:${topInset};z-index:1;display:flex;`
      + 'align-items:center;justify-content:center;color:#e5e5e5;font-size:13px;'
      + 'font-family:inherit;text-align:center;padding:24px;white-space:pre-wrap;'
      + 'background:var(--dsw-alias-bg-base,#101014);';
    status.textContent = t('overlayLoading');
    // ---- 分屏：容器只占右侧一段，左边露出宿主界面（本地窗口与远程窗口同屏） ----
    // 远程页面在 webview 内自适应宽度，宿主界面在左侧仍可完整操作；拖动分隔条
    // 调比例，偏好落 localStorage。
    /** 左侧拖拽分隔条（只在分屏时可点） */
    const handle = document.createElement('div');
    handle.title = t('overlaySplitHint');
    handle.style.cssText = 'position:absolute;left:0;top:0;bottom:0;width:6px;margin-left:-3px;'
      + 'cursor:col-resize;z-index:4;-webkit-app-region:no-drag;display:none;';
    handle.addEventListener('mousedown', (event) => {
      event.preventDefault();
      const onMove = (moveEvent: MouseEvent): void => {
        splitRatio = Math.min(
          MAX_SPLIT_RATIO,
          Math.max(MIN_SPLIT_RATIO, 1 - moveEvent.clientX / window.innerWidth),
        );
        applyLayout();
      };
      const onUp = (): void => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        endDrag = undefined;
        saveSplitState(splitMode, splitRatio);
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
      endDrag = onUp;
    });
    container.appendChild(handle);

    /**
     * 把 webview 的盒子按容器当前度量写成显式 px，并按宽度整体缩放。
     *
     * 为什么不能只靠 inset：容器（浮层）改变宽度后，Electron 的 guest 表面并非
     * 总会跟着重排——实测分屏后远端页面仍按整窗宽度排版，右半边直接被裁掉。
     * 显式写宽高能强制 guest 重算尺寸；再叠加 zoom-to-fit，窄窗下整页完整可见。
     */
    function syncWebviewBox(): void {
      const view = webview;
      if (view === undefined) return;
      const barHeight = Math.round(captionBar.getBoundingClientRect().height);
      const rect = container.getBoundingClientRect();
      const width = Math.max(1, Math.round(rect.width));
      const height = Math.max(1, Math.round(rect.height - barHeight));
      view.style.left = '0';
      view.style.top = `${barHeight}px`;
      view.style.right = 'auto';
      view.style.bottom = 'auto';
      view.style.width = `${width}px`;
      view.style.height = `${height}px`;
      const zoom = Math.max(0.5, Math.min(1, width / MIN_REMOTE_LAYOUT_WIDTH));
      try {
        view.setZoomFactor?.(Number(zoom.toFixed(3)));
      } catch { /* 旧版 webview 没有该 API：只失去缩放，不影响布局 */ }
    }

    /** 容器尺寸变化时同步 webview（分屏开关、拖分界、窗口缩放都走这里） */
    const resizeObserver = typeof ResizeObserver === 'undefined'
      ? undefined
      : new ResizeObserver(() => { syncWebviewBox(); applyToolbarPos(); });
    resizeObserver?.observe(container);

    /**
     * 分屏时把宿主应用挤到左侧。
     *
     * 只把浮层搬到右边是不够的：宿主界面仍按整窗宽度排版，右边那截就被浮层
     * 盖住了。把 React 挂载点 `#root` 的宽度收到剩余比例，宿主自己的 grid
     * （侧栏 + 中间列）会像缩小窗口一样重排，本地界面完整可见且可点。
     *
     * 不碰 React 管理的子节点，只改挂载点的内联宽高，卸载时清掉。
     */
    function applyHostWidth(): void {
      const root = document.getElementById('root');
      if (root === null) return;
      if (!splitMode) {
        root.style.width = '';
        root.style.height = '';
        root.style.overflow = '';
        return;
      }
      root.style.width = `${(1 - splitRatio) * 100}%`;
      root.style.height = '100%';
      root.style.overflow = 'hidden';
    }

    /**
     * 摆放工具条。
     *
     * 没拖过时走 CSS（贴右上角，随容器宽度自适应）；拖过之后用 px 定位，并在
     * 分屏切换 / 窗口缩放 / 拖到边界时夹回容器内——否则会飘到看不见的地方。
     */
    function applyToolbarPos(): void {
      const rect = container.getBoundingClientRect();
      if (toolbarPos === undefined) {
        toolbar.style.left = 'auto';
        toolbar.style.right = '14px';
        toolbar.style.top = `calc(${topInset} + 10px)`;
        return;
      }
      const barHeight = Math.round(captionBar.getBoundingClientRect().height);
      const size = toolbar.getBoundingClientRect();
      const minY = barHeight + 4;
      const maxX = Math.max(TOOLBAR_MARGIN, rect.width - size.width - TOOLBAR_MARGIN);
      const maxY = Math.max(minY, rect.height - size.height - TOOLBAR_MARGIN);
      toolbarPos = {
        x: Math.min(Math.max(TOOLBAR_MARGIN, toolbarPos.x), maxX),
        y: Math.min(Math.max(minY, toolbarPos.y), maxY),
      };
      toolbar.style.left = `${Math.round(toolbarPos.x)}px`;
      toolbar.style.top = `${Math.round(toolbarPos.y)}px`;
      toolbar.style.right = 'auto';
    }

    /** 应用分屏布局（整窗 = left:0；分屏 = 左侧让出 (1-ratio)） */
    function applyLayout(): void {
      container.style.left = splitMode ? `${(1 - splitRatio) * 100}%` : '0';
      handle.style.display = splitMode ? 'block' : 'none';
      splitButton.textContent = splitMode ? t('overlayUnsplit') : t('overlaySplit');
      applyHostWidth();
      syncWebviewBox();
      applyToolbarPos();
    }

    // ---- 浮层工具条：分屏 / 重启远端 ----
    // 放在 caption 遮蔽条里（宿主 caption 控件已被盖住，这条带子本来就只用于拖窗）：
    // 远程页面铺满整窗时，这是用户唯一还能点到「本机侧动作」的地方——重启远端不必
    // 退回管理页，也不必退出应用。全屏时遮蔽条高度归零，工具条随之隐藏（全屏本就不
    // 该有 chrome，返回/停止仍走远端 handoff pill）。
    // 放出口令：caption 遮蔽条与宿主自己的「应用/编辑」菜单同一区域，而且那条
    // 带子的底色是半透明的——按钮放进去既看不出边界，又像和宿主控件重叠。
    // 改成浮层右上角一枚实心胶囊：让位到 caption 下方、Electron 原生窗口按钮
    // 左侧，对比度、可点面积和层级都明确。
    const toolbar = document.createElement('div');
    toolbar.style.cssText = `position:absolute;right:14px;top:calc(${topInset} + 10px);`
      + 'display:flex;align-items:center;gap:4px;padding:4px;z-index:5;'
      + 'border-radius:10px;background:rgba(24,24,28,0.92);'
      + 'border:1px solid rgba(255,255,255,0.14);'
      + 'box-shadow:0 6px 20px rgba(0,0,0,0.35);'
      + 'backdrop-filter:blur(6px);-webkit-app-region:no-drag;';
    container.appendChild(toolbar);

    // 握把：明示「可以拖」，并且拖动只从工具条本体（按钮以外）开始，避免
    // 按住按钮时被当成拖动。位置落 localStorage，下次打开沿用。
    const toolbarGrip = document.createElement('span');
    toolbarGrip.textContent = '⠿';
    toolbarGrip.title = t('overlayToolbarDragHint');
    toolbarGrip.style.cssText = 'padding:0 2px 0 4px;opacity:0.55;cursor:grab;'
      + 'font-size:12px;line-height:16px;-webkit-app-region:no-drag;';
    toolbar.insertBefore(toolbarGrip, toolbar.firstChild);
    toolbar.style.cursor = 'grab';

    toolbar.addEventListener('mousedown', (event) => {
      if (event.button !== 0) return;
      // 点在按钮上：那是点击，不是拖动
      const pressed = event.target as HTMLElement | null;
      if (pressed !== null && pressed.closest('button') !== null) return;
      event.preventDefault();
      const rect = container.getBoundingClientRect();
      const box = toolbar.getBoundingClientRect();
      // 首次拖动：把默认（CSS 定位）换算成 px，拖动不会跳一下
      toolbarPos ??= { x: box.left - rect.left, y: box.top - rect.top };
      const offsetX = event.clientX - box.left;
      const offsetY = event.clientY - box.top;
      toolbar.style.cursor = 'grabbing';
      const onMove = (move: MouseEvent): void => {
        const nextRect = container.getBoundingClientRect();
        const size = toolbar.getBoundingClientRect();
        const barHeight = Math.round(captionBar.getBoundingClientRect().height);
        const minY = barHeight + 4;
        toolbarPos = {
          x: Math.min(
            Math.max(TOOLBAR_MARGIN, move.clientX - nextRect.left - offsetX),
            Math.max(TOOLBAR_MARGIN, nextRect.width - size.width - TOOLBAR_MARGIN),
          ),
          y: Math.min(
            Math.max(minY, move.clientY - nextRect.top - offsetY),
            Math.max(minY, nextRect.height - size.height - TOOLBAR_MARGIN),
          ),
        };
        applyToolbarPos();
      };
      const onUp = (): void => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        endToolbarDrag = undefined;
        toolbar.style.cursor = 'grab';
        if (toolbarPos !== undefined) saveToolbarPos(toolbarPos);
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
      endToolbarDrag = onUp;
    });

    /**
     * 工具条按钮：caption 条本身是拖拽区，按钮必须声明 no-drag 才能点。
     *
     * @param label - 文案（同时作 title）
     * @param onClick - 点击回调
     * @returns 按钮元素
     */
    const toolButton = (label: string, onClick: () => void): HTMLButtonElement => {
      const button = document.createElement('button');
      button.type = 'button';
      button.title = label;
      button.textContent = label;
      button.style.cssText = 'all:unset;cursor:pointer;padding:4px 10px;border-radius:7px;'
        + 'font:inherit;font-size:12px;line-height:16px;font-weight:600;color:#f0f0f0;'
        + 'background:rgba(255,255,255,0.08);border:1px solid rgba(255,255,255,0.12);'
        + '-webkit-app-region:no-drag;';
      // 悬停高亮：胶囊浮在远端页面上，必须让用户看得出这是可点的本机控件
      button.addEventListener('mouseenter', () => {
        button.style.background = 'rgba(255,255,255,0.2)';
        button.style.borderColor = 'rgba(255,255,255,0.28)';
      });
      button.addEventListener('mouseleave', () => {
        button.style.background = 'rgba(255,255,255,0.08)';
        button.style.borderColor = 'rgba(255,255,255,0.12)';
      });
      button.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        onClick();
      });
      return button;
    };

    const splitButton = toolButton(t('overlaySplit'), () => {
      splitMode = !splitMode;
      applyLayout();
      saveSplitState(splitMode, splitRatio);
    });
    toolbar.appendChild(splitButton);
    toolbar.appendChild(toolButton(t('overlayRestart'), () => { runRestart(target.sessionId); }));

    container.appendChild(captionBar);
    container.appendChild(status);
    document.body.appendChild(container);
    applyLayout();
    applyToolbarPos();

    /** 显示状态文字（不透明层盖住 webview，避免意图导航失败页闪现） */
    const showStatus = (message: string): void => {
      status.textContent = message;
      status.style.display = 'flex';
    };
    /** 就绪：隐藏状态层，露出已铺满的 webview */
    const showWebview = (): void => {
      status.style.display = 'none';
    };

    /** 执行「关闭/停止并返回」：先盖住 webview，断开成功后收起浮层 */
    const runStop = (sessionId: string, stop: boolean): void => {
      showStatus(stop ? t('overlayStoppingRemote') : t('overlayStopping'));
      void postDisconnect(sessionId, stop)
        .then(() => { closeRemoteWindow(viewKey); })
        .catch((error: unknown) => {
          if (!disposed) showStatus(`${messageOf(error)}\n${t('overlayReturnHint')}`);
        });
    };

    /**
     * 重启远端 dsh 并在原 webview 里换成新地址。
     *
     * 令牌随重启更换，旧 url 会 401，所以必须 loadURL 新地址；本机端口不变，
     * 不会影响其它已经打开的页面。
     */
    // 用函数声明而不是 const 箭头：工具条按钮在上面就引用了它（声明提升）
    function runRestart(sessionId: string): void {
      showStatus(t('overlayRestarting'));
      void postRestart(sessionId)
        .then((session) => {
          if (disposed) return;
          const nextUrl = session.url;
          if (nextUrl === undefined) {
            showStatus(t('overlayRestartFailed'));
            return;
          }
          const view = webview;
          if (view === undefined) { showWebview(); return; }
          view.loadURL(nextUrl)
            .then(() => {
              if (disposed) return;
              // 新文档同样要重新注入剪贴板兜底
              installClipboardFallback(view);
              showWebview();
            })
            .catch((error: unknown) => {
              if (!disposed) {
                showStatus(`${t('overlayRestartFailed')}：${messageOf(error)}\n${t('overlayReturnHint')}`);
              }
            });
        })
        .catch((error: unknown) => {
          if (!disposed) {
            showStatus(`${t('overlayRestartFailed')}：${messageOf(error)}\n${t('overlayReturnHint')}`);
          }
        });
    }

    /**
     * 解析并执行一个意图 URL；非意图 origin 返回 false（放行给远程页面自身导航）。
     *
     * @param url - onOpenRequested / will-navigate 带来的 URL
     * @returns 是否已消费为意图
     */
    const handleIntentUrl = (url: string): boolean => {
      if (!url.startsWith(OVERLAY_INTENT_ORIGIN)) return false;
      const match = /#handoff-(disconnect|stop)=([^&]+)/.exec(url);
      if (match !== null) {
        runStop(decodeURIComponent(match[2] ?? ''), match[1] === 'stop');
        return true;
      }
      // 裸 origin（来自 handoff「返回本地管理页」的 window.open）= 回退主窗口
      closeRemoteWindow(viewKey);
      return true;
    };

    // 点击窗口任意处置顶（多窗口堆叠时盖住其它窗口）
    container.addEventListener('mousedown', () => {
      container.style.zIndex = String(++zTop);
    });

    if (bridge === undefined) {
      // 防御性兜底：浏览器端不会调 openRemoteWindow，这里只保证不崩、可 Esc 退出
      log.warn('bridge 不可用，显示错误状态');
      showStatus(`${t('overlayLeaseFailed')}\n${t('overlayReturnHint')}`);
    } else {
      // 1. 预约 lease。分区键优先用会话 id：同一（主机, 远端目录）的远端页面
      //    在浏览器里共享一份存储（localStorage/IndexedDB/Cache），配合固定的
      //    本机端口（origin 稳定），跨重连与 app 重启都能读回插件配置。桌面壳若
      //    拒绝同会话的第二个 lease（多视图多开），回退到按窗口独立的 key，保住
      //    多开能力——那个窗口的存储边界退回旧行为。
      log.info('开始 acquire lease...');
      const stableWorkspace = `dsh-remote-explorer:${target.sessionId}`;
      const windowWorkspace = `dsh-remote-explorer:${viewKey}`;
      void bridge.acquire(stableWorkspace)
        .catch((error: unknown) => {
          log.warn('稳定分区 lease 获取失败，回退按窗口分区', messageOf(error));
          return bridge.acquire(windowWorkspace);
        })
        .then((result) => {
          log.info('lease 获取成功', { lease: result.lease, partition: result.partition });
          if (disposed) { void bridge.release(result.lease).catch(() => {}); return; }
          lease = result.lease;
          // 2. handoff「返回」经 window.open 被桌面壳转发到这里
          offOpenRequested = bridge.onOpenRequested(result.lease, (url) => { handleIntentUrl(url); });
          // 3. 创建 webview（about:blank#<lease> + partition，主进程据此校验放行）
          const element = document.createElement('webview') as unknown as WebViewElement;
          webview = element;
          element.setAttribute('src', `about:blank#${result.lease}`);
          element.setAttribute('partition', result.partition);
          // 尺寸一律由 syncWebviewBox() 写成显式 px：inset 自适应在容器变化后
          // 不一定让 guest 重排（见该函数注释）。这里只定定位方式。
          element.style.cssText = 'position:absolute;left:0;top:0;border:none;';
          // 4. 首次 dom-ready（about:blank#lease 就绪 = attach 通过）后 loadURL
          element.addEventListener('dom-ready', () => {
            if (element.dataset.loaded === '1') return;
            element.dataset.loaded = '1';
            log.info('webview dom-ready，开始 loadURL', target.url);
            element.loadURL(target.url)
              .then(() => {
                log.info('loadURL 成功，显示 webview');
                // 页面就绪后注入剪贴板兜底（壳拒绝 guest 的 clipboard 权限）
                installClipboardFallback(element);
                if (!disposed) showWebview();
              })
              .catch((error: unknown) => {
                log.error('loadURL 失败', messageOf(error));
                if (!disposed) showStatus(`${t('overlayLeaseFailed')}：${messageOf(error)}\n${t('overlayReturnHint')}`);
              });
          });
          // 每次加载完成都重放一次尺寸与缩放（导航可能重置 guest 的 zoom），
          // 并重放剪贴板兜底：重载/导航会换文档，旧注入随文档消失
          element.addEventListener('did-finish-load', () => {
            syncWebviewBox();
            installClipboardFallback(element);
          });
          // 5. handoff「关闭/停止并返回」经 location.href 触发主框架导航，这里截获
          element.addEventListener('will-navigate', (event) => {
            const url = (event as WillNavigateEvent).url ?? element.getURL();
            handleIntentUrl(url);
          });
          container.appendChild(element);
          syncWebviewBox();
        })
        .catch((error: unknown) => {
          log.error('acquire 失败', messageOf(error));
          if (!disposed) showStatus(`${t('overlayLeaseFailed')}：${messageOf(error)}\n${t('overlayReturnHint')}`);
        });
    }

    return () => {
      disposed = true;
      endDrag?.();
      endToolbarDrag?.();
      resizeObserver?.disconnect();
      // 浮层关闭时恢复宿主应用的整窗宽度（分屏状态下尤其不能漏）
      const hostRoot = document.getElementById('root');
      if (hostRoot !== null) {
        hostRoot.style.width = '';
        hostRoot.style.height = '';
        hostRoot.style.overflow = '';
      }
      offOpenRequested?.();
      // lease 校验只认签发者，泄漏会占住 workspace partition——失败也只吞
      if (lease !== undefined && bridge !== undefined) {
        void bridge.release(lease).catch(() => { /* 窗口销毁竞态，主进程侧随窗口回收 */ });
      }
      container.remove();
    };
  };

  // 挂载/卸载增量：发布时只处理新增与移除的 key，已开窗口原样保留
  React.useEffect(() => {
    for (const win of windows.values()) {
      if (!cleanups.current.has(keyOf(win))) cleanups.current.set(keyOf(win), mountWindow(win));
    }
    for (const [key, cleanup] of cleanups.current) {
      if (!windows.has(key)) { cleanup(); cleanups.current.delete(key); }
    }
  }, [windows, t]);

  // Esc 关闭最近打开的窗口（仅宿主 document 有焦点时生效；webview 夺焦后以 handoff pill 为准）
  React.useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') closeTopWindow();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return null;
}
