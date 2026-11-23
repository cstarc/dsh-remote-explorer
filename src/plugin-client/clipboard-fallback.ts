/**
 * @file 远程 webview 剪贴板兜底注入
 * @description 桌面壳对租用 webview 的会话权限一律拒绝（session 级
 *              setPermissionRequestHandler(false) / setPermissionCheckHandler(false)），
 *              远端 dsh 页面里的复制按钮全部走 navigator.clipboard.writeText，
 *              因而必然抛 NotAllowedError；dsh-web-frontend 的复制助手在
 *              writeText 存在但被拒时直接返回失败，不会回落到自己的 execCommand
 *              兜底。webview 没有 preload（壳的 will-attach-webview 强制清空），
 *              插件无法通过 IPC 代写剪贴板，唯一可控的缝是在 guest 主世界把
 *              writeText 包一层。
 *
 * 兜底机制：
 * - 先调原生 writeText（权限若被放行，行为与原版完全一致）；
 * - 原生拒绝后回落到临时 textarea + document.execCommand('copy')——legacy 路径
 *   不受 clipboard-sanitized-write 权限门限制，但仍要求用户激活：调用来自
 *   页面复制按钮的点击处理链，瞬时激活窗口仍然有效；
 * - 生成 DOM 期间保存并恢复用户原有选区，避免复制动作把选区弄丢。
 *
 * 注入时机与约束：
 * - 只能在 dom-ready（about:blank#lease 就绪 = attach 通过）之后调用；
 * - 每次主框架加载完成都要重放：重载/重启远端 dsh 会换文档，旧注入随文档消失；
 * - 注入脚本以窗口标志幂等，重复执行不会叠加包装。
 */

import { createLogger } from '../util/logger.js';

const log = createLogger('clipboard-fallback');

/**
 * 注入脚本的标志键：脚本首行先查它，避免同一文档被包装多次。
 *
 * 挂在 guest 的 window 上；宿主侧看不到，仅用于脚本内幂等。
 */
const INJECT_FLAG = '__dshRemoteExplorerClipboardFallback';

/**
 * 在 guest 主世界执行的兜底脚本。
 *
 * 纯字符串：执行环境是远端页面，不能引用本仓库任何模块；改写目标只有
 * navigator.clipboard.writeText 一个方法，其余剪贴板能力（图片写入等）保持原样。
 */
const CLIPBOARD_FALLBACK_SCRIPT = `(() => {
  var FLAG = '${INJECT_FLAG}';
  if (window[FLAG] === true) return;
  var clipboard = navigator.clipboard;
  var nativeWriteText = clipboard && clipboard.writeText;
  if (typeof nativeWriteText !== 'function') return;
  window[FLAG] = true;

  // legacy 兜底：临时 textarea + execCommand('copy')，并恢复调用前的选区
  var legacyCopy = (text) => {
    if (typeof document.execCommand !== 'function') return false;
    var area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.cssText = 'position:fixed;top:0;left:-9999px;opacity:0;';
    var selection = document.getSelection();
    var saved = selection !== null && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;
    document.body.appendChild(area);
    area.select();
    area.setSelectionRange(0, text.length);
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (error) { ok = false; }
    area.remove();
    if (saved !== null) {
      try { selection.removeAllRanges(); selection.addRange(saved); } catch (error) { /* 选区恢复失败不影响复制结果 */ }
    }
    return ok;
  };

  var writeText = (text) => {
    return Promise.resolve()
      .then(() => nativeWriteText.call(clipboard, text))
      .catch((error) => {
        if (legacyCopy(String(text))) return;
        throw error;
      });
  };

  try {
    Object.defineProperty(clipboard, 'writeText', {
      value: writeText,
      configurable: true,
      writable: true,
    });
  } catch (error) { /* 实例属性不可写时保持原状：复制仍走原生路径（仍会失败） */ }
})();`;

/** 可注入兜底的最小 webview 面（Electron webview 注入；旧版可能没有该方法） */
export interface ClipboardInjectableWebView {
  /**
   * 在 guest 主世界执行脚本（Electron webview 注入）。
   *
   * @param code - 脚本源码
   * @param userGesture - 是否由用户手势触发（本兜底只需注入，不执行复制，不传）
   */
  executeJavaScript?(code: string, userGesture?: boolean): Promise<unknown>;
}

/**
 * 向远程 webview 注入剪贴板兜底；幂等脚本保证重复调用无副作用。
 *
 * @param view - 已就绪的 webview（dom-ready 之后）
 */
export function installClipboardFallback(view: ClipboardInjectableWebView): void {
  const execute = view.executeJavaScript;
  if (typeof execute !== 'function') {
    // 旧版 Electron 没有 executeJavaScript：复制按钮维持原样（失败），不影响窗口
    log.debug('webview 无 executeJavaScript，跳过剪贴板兜底注入');
    return;
  }
  void execute.call(view, CLIPBOARD_FALLBACK_SCRIPT).catch((error: unknown) => {
    // 注入失败只影响复制能力，不能掀翻整窗浮层
    log.warn('剪贴板兜底注入失败', error instanceof Error ? error.message : String(error));
  });
}
