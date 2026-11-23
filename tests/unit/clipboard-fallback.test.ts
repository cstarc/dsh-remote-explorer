/**
 * @file plugin-client/clipboard-fallback.ts 单元测试
 * @description 覆盖注入脚本的兜底行为：原生 writeText 成功时保持原路径；
 *              被权限拒绝时回落到 execCommand('copy') 并恢复用户选区；
 *              execCommand 也失败时把原错误抛回给页面；重复注入幂等。
 *              脚本通过 node:vm 在模拟的 guest 全局里执行，不依赖真实 Electron。
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { installClipboardFallback } from '../../src/plugin-client/clipboard-fallback.js';

/** 模拟的 textarea（只覆盖兜底脚本用到的面） */
interface FakeTextarea {
  /** textarea 当前值 */
  value: string;
  /** 临时样式串 */
  style: { cssText: string };
  /** 设置属性（readonly） */
  setAttribute(name: string, value: string): void;
  /** 选中文本 */
  select(): void;
  /** 设置选区 */
  setSelectionRange(start: number, end: number): void;
  /** 从 DOM 移除 */
  remove(): void;
}

/** 模拟的 guest document */
interface FakeDocument {
  /** 记录 execCommand 调用 */
  executedCommands: string[];
  /** 记录选区恢复次数 */
  restoredSelections: number;
  /** 是否支持并成功复制 */
  execCommand(command: string): boolean;
  /** 创建 textarea */
  createElement(tag: string): FakeTextarea;
  /** DOM body */
  body: { appendChild(node: unknown): void };
  /** 当前选区 */
  getSelection(): {
    rangeCount: number;
    getRangeAt(index: number): object;
    removeAllRanges(): void;
    addRange(range: object): void;
  };
}

/** 模拟的 guest 全局 */
interface GuestGlobal {
  /** guest window：脚本用它记幂等标志 */
  window: Record<string, unknown>;
  /** guest navigator：唯一被包装的对象 */
  navigator: { clipboard: { writeText: (text: string) => Promise<unknown> } };
  /** guest document */
  document: FakeDocument;
}

/**
 * 构造一份 guest 沙箱。
 *
 * @param execSucceeds - execCommand('copy') 是否成功
 * @param nativeWrite - 原生 writeText 的实现
 * @returns 沙箱与可断言的记录
 */
function createSandbox(
  execSucceeds: boolean,
  nativeWrite: (text: string) => Promise<unknown>,
): { sandbox: GuestGlobal; doc: FakeDocument } {
  const textarea: FakeTextarea = {
    value: '',
    style: { cssText: '' },
    setAttribute(_name: string, _value: string): void { /* 兜底脚本只设置 readonly，无需记录 */ },
    select(): void { /* 选区由 setSelectionRange 记录，这里无需额外状态 */ },
    setSelectionRange(_start: number, _end: number): void { /* 同上 */ },
    remove(): void { /* 元素移除不影响断言 */ },
  };
  const doc: FakeDocument = {
    executedCommands: [],
    restoredSelections: 0,
    execCommand(this: FakeDocument, command: string): boolean {
      this.executedCommands.push(command);
      return execSucceeds;
    },
    createElement(_tag: string): FakeTextarea {
      return textarea;
    },
    body: { appendChild(_node: unknown): void { /* 无需 DOM 树 */ } },
    getSelection(): {
      rangeCount: number;
      getRangeAt(index: number): object;
      removeAllRanges(): void;
      addRange(range: object): void;
    } {
      return {
        rangeCount: 1,
        getRangeAt(_index: number): object { return {}; },
        removeAllRanges(): void { doc.restoredSelections += 1; },
        addRange(_range: object): void { /* 无需记录恢复的 range */ },
      };
    },
  };
  const sandbox: GuestGlobal = {
    window: {},
    navigator: { clipboard: { writeText: nativeWrite } },
    document: doc,
  };
  return { sandbox, doc };
}

/**
 * 走公开 API 取出注入脚本（不直接导出脚本字符串）。
 *
 * @returns 注入脚本源码
 */
function captureInjectedScript(): string {
  let captured: string | undefined;
  installClipboardFallback({
    executeJavaScript(code: string): Promise<unknown> {
      captured = code;
      return Promise.resolve();
    },
  });
  if (captured === undefined) throw new Error('installClipboardFallback 未执行注入');
  return captured;
}

describe('installClipboardFallback', () => {
  it('webview 缺少 executeJavaScript 时不抛错', () => {
    assert.doesNotThrow(() => { installClipboardFallback({}); });
  });

  it('executeJavaScript 拒绝时只记录告警，不外抛', () => {
    assert.doesNotThrow(() => {
      installClipboardFallback({ executeJavaScript: () => Promise.reject(new Error('注入失败')) });
    });
  });

  it('原生 writeText 成功时不走 execCommand', async () => {
    const { sandbox, doc } = createSandbox(true, async () => '原生成功');
    vm.runInNewContext(captureInjectedScript(), sandbox);
    await sandbox.navigator.clipboard.writeText('hello');
    assert.deepEqual(doc.executedCommands, []);
    assert.equal(doc.restoredSelections, 0);
  });

  it('原生 writeText 被拒时回落到 execCommand 并恢复选区', async () => {
    const { sandbox, doc } = createSandbox(true, async () => { throw new Error('NotAllowedError'); });
    vm.runInNewContext(captureInjectedScript(), sandbox);
    await sandbox.navigator.clipboard.writeText('hello');
    assert.deepEqual(doc.executedCommands, ['copy']);
    assert.equal(doc.restoredSelections, 1);
  });

  it('execCommand 也失败时把原错误抛回页面', async () => {
    const { sandbox, doc } = createSandbox(false, async () => { throw new Error('NotAllowedError'); });
    vm.runInNewContext(captureInjectedScript(), sandbox);
    await assert.rejects(sandbox.navigator.clipboard.writeText('hello'), /NotAllowedError/);
    assert.deepEqual(doc.executedCommands, ['copy']);
  });

  it('重复注入保持幂等：第二次执行不破坏已包装的 writeText', async () => {
    const { sandbox, doc } = createSandbox(true, async () => { throw new Error('NotAllowedError'); });
    const script = captureInjectedScript();
    vm.runInNewContext(script, sandbox);
    vm.runInNewContext(script, sandbox);
    assert.deepEqual(Object.keys(sandbox.window), ['__dshRemoteExplorerClipboardFallback']);
    await sandbox.navigator.clipboard.writeText('hello');
    assert.deepEqual(doc.executedCommands, ['copy']);
  });
});
