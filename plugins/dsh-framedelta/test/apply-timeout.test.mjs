/**
 * apply() 超时后的生命周期契约。
 *
 * 旧实现：loadDefineTool() 卡住超过 20s → apply() 已经返回空 disposer；
 * 但原 registerAll 仍在跑，稍后返回时还会把工具注册进 ctx.tools，宿主再也拿不到它的清理句柄。
 * 这里用可注入的短 timeout + 慢模块稳定复现，不需要等真实的 20 秒。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../index.js';

function makeCtx() {
  const registered = [];
  const unregistered = [];
  const errors = [];
  const infos = [];
  return {
    registered,
    unregistered,
    errors,
    infos,
    ctx: {
      get() { return null; },
      tools: {
        register(tool) {
          registered.push(tool.name);
          return () => { unregistered.push(tool.name); };
        },
      },
      logger: {
        error(message) { errors.push(String(message)); },
        info(message) { infos.push(String(message)); },
      },
    },
  };
}

function withEnv(values, fn) {
  const saved = new Map();
  for (const key of Object.keys(values)) {
    saved.set(key, process.env[key]);
    if (values[key] === undefined) delete process.env[key];
    else process.env[key] = values[key];
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
}

test('apply 超时后迟到的 defineTool 不得再注册工具', { timeout: 15_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fd-apply-slow-'));
  const home = join(dir, 'home');
  mkdirSync(home);
  const slowDelay = 350;
  const slowModule = join(dir, 'slow-define-tool.mjs');
  writeFileSync(slowModule, `
await new Promise((resolve) => setTimeout(resolve, ${slowDelay}));
export function defineTool(definition) { return definition; }
`, 'utf8');
  const harness = makeCtx();
  try {
    await withEnv({ DSH_HOME: home, DSH_TOOLS_PATH: slowModule }, async () => {
      const started = Date.now();
      const disposer = await apply(harness.ctx, {}, { timeoutMs: 60 });
      const elapsed = Date.now() - started;
      assert.equal(typeof disposer, 'function', '超时后仍返回可调用的空 disposer');
      assert.ok(elapsed < slowDelay, `apply 应被短 timeout 提前结束，实际 ${elapsed}ms`);
      assert.deepEqual(harness.registered, [], '超时返回时尚未注册');
      assert.equal(harness.errors.length, 1, '超时错误进了宿主日志');
      assert.match(harness.errors[0], /timed out after 60ms/);

      // 等慢模块返回，旧实现会在这之后偷偷注册；新实现必须仍然没有注册。
      await new Promise((resolve) => setTimeout(resolve, slowDelay + 150));
      assert.deepEqual(harness.registered, [], '迟到完成不得再注册工具');
      disposer();
      assert.deepEqual(harness.unregistered, [], '空 disposer 没有可清理的工具');

      const state = JSON.parse(readFileSync(join(home, 'framedelta', 'last-apply.json'), 'utf8'));
      assert.equal(state.ok, false);
      assert.match(state.error, /timed out/);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('apply 在时限内完成：正常注册，返回的 disposer 能注销', { timeout: 10_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fd-apply-ok-'));
  const home = join(dir, 'home');
  mkdirSync(home);
  const fastModule = join(dir, 'fast-define-tool.mjs');
  writeFileSync(fastModule, 'export function defineTool(definition) { return definition; }\n', 'utf8');
  const harness = makeCtx();
  try {
    await withEnv({ DSH_HOME: home, DSH_TOOLS_PATH: fastModule }, async () => {
      const disposer = await apply(harness.ctx, {}, { timeoutMs: 1000 });
      assert.equal(typeof disposer, 'function');
      assert.deepEqual(harness.registered, ['framedelta']);
      assert.equal(harness.errors.length, 0);
      assert.ok(harness.infos.some((line) => line.includes('registered tool framedelta')));
      const state = JSON.parse(readFileSync(join(home, 'framedelta', 'last-apply.json'), 'utf8'));
      assert.equal(state.ok, true);
      assert.equal(state.tool, 'framedelta');
      disposer();
      assert.deepEqual(harness.unregistered, ['framedelta']);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
