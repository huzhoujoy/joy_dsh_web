/**
 * 隔离单测：/restart cancel 聊天命令取消时携带服务端分配的 opId。
 * 服务端状态机 fail-closed：缺 opId / 不匹配都拒绝；聊天入口必须把当前在途
 * 操作的 opId 透传给 cancelPendingRestart，不能再发无归属的取消请求。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname);
const { registerChatCommand } = await import(
  pathToFileURL(path.join(ROOT, '..', '@goodandready', 'dsh-smart-restart@0.1.20', 'reference', 'chat-command.js')).href
);

function makeEnv({ activeOpId = 'op-abc' } = {}) {
  const calls = [];
  const captured = {};
  const ctx = {
    inject: (_deps, cb) => cb({
      commands: {
        register: (def) => {
          captured.handler = def.handler;
          return () => {};
        },
      },
    }),
  };
  const deps = {
    executeRestartPipeline: async () => 'restart',
    getRestartStatus: async () => ({}),
    getActiveRestart: () => (activeOpId ? { opId: activeOpId } : null),
    live: () => ({}),
    cancelPendingRestart: (source, opId) => {
      calls.push({ source, opId });
      return { ok: true, cancelled: true };
    },
  };
  registerChatCommand(ctx, deps);
  return { captured, calls };
}

test('cancel 携带当前在途操作的 opId', async () => {
  const { captured, calls } = makeEnv({ activeOpId: 'op-abc' });
  await captured.handler({ rawInput: 'cancel' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opId, 'op-abc');
  assert.match(calls[0].source, /chat command/);
});

test('无在途操作时 opId 为 undefined，交由状态机 fail-closed', async () => {
  const { captured, calls } = makeEnv({ activeOpId: null });
  await captured.handler({ rawInput: 'cancel' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opId, undefined);
});
