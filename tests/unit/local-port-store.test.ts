/**
 * @file session/local-port-store.ts 单元测试
 * @description 覆盖端口偏好的读写、读侧过滤（损坏 JSON / 非法端口 / 手工编辑）、
 *              区间校验与多会话互不影响。
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getPreferredLocalPort, rememberLocalPort } from '../../src/session/local-port-store.js';

/** 建一个用例独占的临时目录 */
function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), 'dsh-local-port-'));
}

/** 写一份原始落盘文件（模拟手工编辑） */
function writeRawStore(dir: string, content: unknown): void {
  writeFileSync(join(dir, 'remote-local-ports.json'), `${JSON.stringify(content)}\n`, 'utf8');
}

describe('getPreferredLocalPort', () => {
  it('文件不存在时返回 undefined', () => {
    const dir = makeTempDir();
    try {
      assert.equal(getPreferredLocalPort('s1', dir), undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('未记录的会话返回 undefined', () => {
    const dir = makeTempDir();
    try {
      rememberLocalPort('s1', 18_950, dir);
      assert.equal(getPreferredLocalPort('s2', dir), undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('损坏的 JSON 按空表处理', () => {
    const dir = makeTempDir();
    try {
      writeFileSync(join(dir, 'remote-local-ports.json'), '{ 这不是 JSON', 'utf8');
      assert.equal(getPreferredLocalPort('s1', dir), undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('缺少 ports 结构按空表处理', () => {
    const dir = makeTempDir();
    try {
      writeRawStore(dir, { version: 1 });
      assert.equal(getPreferredLocalPort('s1', dir), undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('读侧过滤非法端口（越界、非整数、字符串）', () => {
    const dir = makeTempDir();
    try {
      writeRawStore(dir, {
        version: 1,
        ports: {
          tooLow: 80,
          tooHigh: 70_000,
          notInteger: 18_950.5,
          asString: '18950',
          ok: 18_950,
        },
      });
      assert.equal(getPreferredLocalPort('tooLow', dir), undefined);
      assert.equal(getPreferredLocalPort('tooHigh', dir), undefined);
      assert.equal(getPreferredLocalPort('notInteger', dir), undefined);
      assert.equal(getPreferredLocalPort('asString', dir), undefined);
      assert.equal(getPreferredLocalPort('ok', dir), 18_950);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('rememberLocalPort', () => {
  it('记录后可读回', () => {
    const dir = makeTempDir();
    try {
      rememberLocalPort('s1', 18_950, dir);
      assert.equal(getPreferredLocalPort('s1', dir), 18_950);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('同一会话再次记录覆盖旧值', () => {
    const dir = makeTempDir();
    try {
      rememberLocalPort('s1', 18_950, dir);
      rememberLocalPort('s1', 19_001, dir);
      assert.equal(getPreferredLocalPort('s1', dir), 19_001);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('写入新会话时保留其他会话的条目', () => {
    const dir = makeTempDir();
    try {
      rememberLocalPort('s1', 18_950, dir);
      rememberLocalPort('s2', 18_951, dir);
      assert.equal(getPreferredLocalPort('s1', dir), 18_950);
      assert.equal(getPreferredLocalPort('s2', dir), 18_951);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('拒绝区间外端口（特权端口不记录）', () => {
    const dir = makeTempDir();
    try {
      rememberLocalPort('s1', 80, dir);
      assert.equal(getPreferredLocalPort('s1', dir), undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('拒绝 0（= 交给系统分配，不是可复用的偏好）', () => {
    const dir = makeTempDir();
    try {
      rememberLocalPort('s1', 0, dir);
      assert.equal(getPreferredLocalPort('s1', dir), undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
