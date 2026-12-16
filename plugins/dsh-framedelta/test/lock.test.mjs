/**
 * lock.js 的并发契约。
 *
 * 这些测试用真实子进程和 IPC barrier 安排交错，不靠大量随机并发循环。
 * 代际目录方案已经放弃；这里锁住的核心是：
 *  - L 的恢复只能由持有 R 的进程在重新核对后执行；
 *  - 删除 L 之后、释放 R 之前不再碰 L，新进程可以先创建新 L；
 *  - owner / worker 任一状态不确定时 fail-closed；
 *  - 同进程重入明确报错，不自己等自己。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { fork, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import * as nodeFs from 'node:fs';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync,
  rmSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  MAIN_LOCK_NAME, OWNER_FILE, RECOVERY_LOCK_NAME, WORKER_FILE,
  canonicalOutDir, pidStatus, withOutLock,
} from '../lock.js';
import { runPython } from '../run.js';
import { findPython } from '../python.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const HOLDER = join(HERE, 'fixtures', 'lock-holder.mjs');
const HOST = hostname();
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'fd-lock-'));
}

async function waitUntil(predicate, timeoutMs = 5000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await delay(10);
  }
}

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value), 'utf8');
}

function deadPid() {
  const result = spawnSync(process.execPath, ['-e', '']);
  assert.equal(result.status, 0);
  assert.ok(Number.isInteger(result.pid) && result.pid > 0);
  return result.pid;
}

function seedMainLock(outDir, { owner = {}, worker = { state: 'idle' } } = {}) {
  const canonical = canonicalOutDir(outDir);
  const lockDir = join(canonical, MAIN_LOCK_NAME);
  const dead = deadPid();
  const ownerValue = {
    v: 2,
    token: 'dead-owner-token',
    pid: dead,
    host: HOST,
    startedAt: Date.now(),
    ...owner,
  };
  mkdirSync(lockDir, { recursive: true });
  writeJson(join(lockDir, OWNER_FILE), ownerValue);
  if (worker !== null) {
    if (typeof worker === 'string') writeFileSync(join(lockDir, WORKER_FILE), worker, 'utf8');
    else {
      writeJson(join(lockDir, WORKER_FILE), {
        v: 1,
        token: ownerValue.token,
        state: 'idle',
        pid: null,
        host: HOST,
        updatedAt: Date.now(),
        ...worker,
      });
    }
  }
  return { canonical, lockDir, ownerValue };
}

function startHolder(config) {
  const child = fork(HOLDER, [JSON.stringify(config)], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const label = `${config.label ?? 'holder'}:${child.pid}`;
  const events = [];
  const waiters = [];
  let closed = false;

  const exitPromise = new Promise((resolve) => {
    child.once('exit', (code, signal) => {
      closed = true;
      for (const waiter of waiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error(`${label} exited before event; events=${JSON.stringify(events)}`));
      }
      resolve({ code, signal });
    });
  });

  child.on('message', (message) => {
    events.push(message);
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i].predicate(message)) {
        const [waiter] = waiters.splice(i, 1);
        clearTimeout(waiter.timer);
        waiter.resolve(message);
      }
    }
  });

  function waitFor(predicate, timeoutMs = 10_000) {
    const existing = events.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        const index = waiters.indexOf(waiter);
        if (index >= 0) waiters.splice(index, 1);
        reject(new Error(`timeout waiting ${label}; expect=${String(predicate)}; events=${JSON.stringify(events)}`));
      }, timeoutMs);
      waiters.push(waiter);
    });
  }

  return {
    child,
    events,
    exitPromise,
    waitFor,
    send(message) { child.send(message); },
    async stop() {
      if (!closed) {
        try { child.kill(); } catch { /* already gone */ }
      }
      await exitPromise;
    },
  };
}

async function stopAll(holders, dir) {
  for (const holder of holders) {
    if (holder) await holder.stop();
  }
  if (dir) rmSync(dir, { recursive: true, force: true });
}

function hasHook(holder, name) {
  return holder.events.some((e) => e.type === 'hook' && e.name === name);
}

function entered(holder) {
  return holder.events.some((e) => e.type === 'enter');
}

async function expectTimeout(outDir, pattern, options = {}) {
  let ran = false;
  await assert.rejects(
    withOutLock(outDir, async () => { ran = true; }, {
      timeoutMs: 220,
      pollMs: 15,
      ...options,
    }),
    (error) => {
      assert.equal(error.code, 'LOCK_TIMEOUT');
      assert.match(error.message, pattern);
      return true;
    },
  );
  assert.equal(ran, false, 'timeout must not enter the critical section');
}

test('两个真实子进程同时抢主锁：一次只进一个', { timeout: 20_000 }, async () => {
  const dir = tempDir();
  const out = canonicalOutDir(join(dir, 'out'));
  const a = startHolder({ outDir: out, timeoutMs: 5000, pollMs: 15 });
  const b = startHolder({ outDir: out, timeoutMs: 5000, pollMs: 15 });
  try {
    await waitUntil(() => entered(a) || entered(b), 5000, 'first entrant');
    const first = entered(a) ? a : b;
    const second = first === a ? b : a;
    assert.equal(entered(first) && entered(second), false, '只有一个先进入');
    await delay(180);
    assert.equal(entered(second), false, '第一持锁期间第二不能进入');
    first.send({ type: 'release' });
    await first.waitFor((e) => e.type === 'done');
    await second.waitFor((e) => e.type === 'enter');
    second.send({ type: 'release' });
    await Promise.all([
      first.waitFor((e) => e.type === 'done'),
      second.waitFor((e) => e.type === 'done'),
    ]);
    assert.equal(a.events.filter((e) => e.type === 'enter').length, 1);
    assert.equal(b.events.filter((e) => e.type === 'enter').length, 1);
  } finally {
    await stopAll([a, b], dir);
  }
});

test('核心竞态：两个等待者同时回收死锁，R 串行且恢复者不误删新 L', { timeout: 30_000 }, async () => {
  const dir = tempDir();
  const out = canonicalOutDir(join(dir, 'out'));
  seedMainLock(out);
  const a = startHolder({
    label: 'A', outDir: out,
    hooks: ['afterRecoveryMkdir', 'afterMainLockRemoval'],
    timeoutMs: 10_000,
    pollMs: 15,
  });
  const b = startHolder({
    label: 'B', outDir: out,
    hooks: ['afterRecoveryMkdir', 'afterMainLockRemoval'],
    timeoutMs: 10_000,
    pollMs: 15,
  });
  try {
    await waitUntil(() => hasHook(a, 'afterRecoveryMkdir') || hasHook(b, 'afterRecoveryMkdir'), 5000, 'one recovery winner');
    const winners = [a, b].filter((h) => hasHook(h, 'afterRecoveryMkdir'));
    assert.equal(winners.length, 1, '只有一个进程能拿到 recovery mutex');
    const winner = winners[0];
    const loser = winner === a ? b : a;
    assert.equal(hasHook(loser, 'afterRecoveryMkdir'), false);

    winner.send({ type: 'resume', name: 'afterRecoveryMkdir' });
    await winner.waitFor((e) => e.type === 'hook' && e.name === 'afterMainLockRemoval');

    // winner 删了 L、但仍持有 R：正常的等待者可以立刻创建新的 L 并进入。
    await loser.waitFor((e) => e.type === 'enter');
    assert.equal(entered(winner), false, 'winner 还在恢复钩子里，不能进入临界区');
    assert.equal(loser.events.filter((e) => e.type === 'enter').length, 1);

    // 放行 winner 释放 R；不能对 loser 的新 L 做任何删除/改写。
    winner.send({ type: 'resume', name: 'afterMainLockRemoval' });
    await delay(250);
    assert.equal(entered(winner), false, 'winner 释放 R 后必须排在 loser 后面');
    assert.equal(entered(loser), true);

    loser.send({ type: 'release' });
    await loser.waitFor((e) => e.type === 'done');
    await winner.waitFor((e) => e.type === 'enter');
    winner.send({ type: 'release' });
    await winner.waitFor((e) => e.type === 'done');

    await Promise.all([
      winner.waitFor((e) => e.type === 'done'),
      loser.waitFor((e) => e.type === 'done'),
    ]);
    assert.equal(a.events.filter((e) => e.type === 'enter').length, 1);
    assert.equal(b.events.filter((e) => e.type === 'enter').length, 1);
  } finally {
    await stopAll([a, b], dir);
  }
});

test('owner 尚未写入时等待方失败关闭；创建者恢复后仍只它进入', { timeout: 20_000 }, async () => {
  const dir = tempDir();
  const out = canonicalOutDir(join(dir, 'out'));
  const a = startHolder({
    outDir: out,
    hooks: ['afterMainMkdir'],
    timeoutMs: 5000,
    pollMs: 15,
  });
  let b = null;
  try {
    await a.waitFor((e) => e.type === 'hook' && e.name === 'afterMainMkdir');
    b = startHolder({ outDir: out, timeoutMs: 260, pollMs: 15 });
    const error = await b.waitFor((e) => e.type === 'error');
    assert.equal(error.code, 'LOCK_TIMEOUT');
    assert.match(error.message, /owner/i);
    assert.equal(entered(b), false);
    assert.equal(existsSync(join(out, MAIN_LOCK_NAME)), true, '等待方不能删除 owner 尚未发布的锁');

    a.send({ type: 'resume', name: 'afterMainMkdir' });
    await a.waitFor((e) => e.type === 'enter');
    assert.equal(entered(b), false);
    assert.equal(entered(a), true);
    a.send({ type: 'release' });
    await a.waitFor((e) => e.type === 'done');
    assert.equal(existsSync(join(out, MAIN_LOCK_NAME)), false);
  } finally {
    await stopAll([a, b], dir);
  }
});

test('owner PID 仍存活时，锁目录再旧也不按 mtime 接管', { timeout: 10_000 }, async () => {
  const dir = tempDir();
  const out = canonicalOutDir(join(dir, 'out'));
  try {
    const { lockDir } = seedMainLock(out, { owner: { pid: process.pid } });
    const old = new Date('2000-01-01T00:00:00Z');
    utimesSync(lockDir, old, old);
    await expectTimeout(out, /alive/i);
    assert.equal(existsSync(lockDir), true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('owner/worker 状态矩阵：只有可证明的状态才能回收', { timeout: 30_000 }, async (t) => {
  await t.test('idle + owner 死亡：可回收', async () => {
    const dir = tempDir();
    const out = canonicalOutDir(join(dir, 'out'));
    const { lockDir } = seedMainLock(out);
    let ran = false;
    try {
      await withOutLock(out, async () => { ran = true; }, { timeoutMs: 800, pollMs: 10 });
      assert.equal(ran, true);
      assert.equal(existsSync(lockDir), false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  await t.test('running + worker PID 已死：可回收', async () => {
    const dir = tempDir();
    const out = canonicalOutDir(join(dir, 'out'));
    const dead = deadPid();
    seedMainLock(out, { worker: { state: 'running', pid: dead } });
    let ran = false;
    try {
      await withOutLock(out, async () => { ran = true; }, { timeoutMs: 800, pollMs: 10 });
      assert.equal(ran, true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  const denied = [
    ['worker 缺失', { worker: null }, /worker/i],
    ['worker JSON 损坏', {}, /worker/i],
    ['worker starting', { worker: { state: 'starting', pid: null } }, /starting|worker/i],
    ['worker state 未知', { worker: { state: 'weird', pid: null } }, /worker/i],
    ['worker token 不匹配', { worker: { token: 'other', state: 'idle', pid: null } }, /worker|token/i],
    ['running 但缺 PID', { worker: { state: 'running', pid: null } }, /worker/i],
    ['owner 缺失', {}, /owner/i],
    ['owner host 不是本机', { owner: { host: 'elsewhere.example' } }, /host|owner/i],
  ];

  for (const [label, options, pattern] of denied) {
    await t.test(label, async () => {
      const dir = tempDir();
      const out = canonicalOutDir(join(dir, 'out'));
      try {
        const seeded = seedMainLock(out, options);
        if (label === 'worker JSON 损坏') writeFileSync(join(seeded.lockDir, WORKER_FILE), '{bad json', 'utf8');
        if (label === 'owner 缺失') rmSync(join(seeded.lockDir, OWNER_FILE), { force: true });
        await expectTimeout(out, pattern);
        assert.equal(existsSync(seeded.lockDir), true, '无法确认时不得删除主锁');
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });
  }

  await t.test('PID 探活 UNKNOWN：失败关闭', async () => {
    const dir = tempDir();
    const out = canonicalOutDir(join(dir, 'out'));
    try {
      const { lockDir } = seedMainLock(out);
      await expectTimeout(out, /owner|unknown/i, { pidStatus: () => 'UNKNOWN' });
      assert.equal(existsSync(lockDir), true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

test('running 的活 worker 阻止回收；worker 退出后才可回收', { timeout: 20_000 }, async () => {
  assert.equal(pidStatus(process.pid), 'ALIVE');
  const dead = deadPid();
  assert.equal(pidStatus(dead), 'DEAD');
  assert.equal(pidStatus(0), 'UNKNOWN');

  const dir = tempDir();
  const out = canonicalOutDir(join(dir, 'out'));
  const live = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore', windowsHide: true,
  });
  try {
    await waitUntil(() => pidStatus(live.pid) === 'ALIVE', 3000, 'live worker');
    const { lockDir } = seedMainLock(out, { worker: { state: 'running', pid: live.pid } });
    await expectTimeout(out, /worker|alive/i);
    assert.equal(existsSync(lockDir), true);

    live.kill();
    await once(live, 'exit');
    await waitUntil(() => pidStatus(live.pid) === 'DEAD', 3000, 'dead worker');
    let ran = false;
    await withOutLock(out, async () => { ran = true; }, { timeoutMs: 800, pollMs: 10 });
    assert.equal(ran, true);
    assert.equal(existsSync(lockDir), false);
  } finally {
    if (live.exitCode === null) live.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('recovery mutex 遗留：等待至超时，不自动删 R 或 L', { timeout: 10_000 }, async () => {
  const dir = tempDir();
  const out = canonicalOutDir(join(dir, 'out'));
  try {
    const { lockDir } = seedMainLock(out);
    const recoveryDir = join(out, RECOVERY_LOCK_NAME);
    mkdirSync(recoveryDir);
    await expectTimeout(out, /recovery/i);
    assert.equal(existsSync(lockDir), true);
    assert.equal(existsSync(recoveryDir), true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('同进程重入报 LOCK_REENTRANT；释放中的目录别名映射到同一把锁', { timeout: 15_000 }, async (t) => {
  const dir = tempDir();
  try {
    const out = join(dir, 'out');
    await withOutLock(out, async () => {
      await assert.rejects(
        withOutLock(out, async () => {}, { timeoutMs: 1000, pollMs: 15 }),
        (error) => error.code === 'LOCK_REENTRANT',
      );
    });
    assert.equal(existsSync(join(canonicalOutDir(out), MAIN_LOCK_NAME)), false);

    const real = join(dir, 'real-out');
    const alias = join(dir, 'alias-out');
    mkdirSync(real);
    try {
      symlinkSync(real, alias, process.platform === 'win32' ? 'junction' : 'dir');
    } catch (error) {
      if (['EPERM', 'EACCES', 'ENOTSUP', 'UNKNOWN'].includes(error.code)) {
        t.skip?.(`directory alias unavailable: ${error.code}`);
        return;
      }
      throw error;
    }
    assert.equal(canonicalOutDir(real), canonicalOutDir(alias));
    await withOutLock(real, async () => {
      await assert.rejects(
        withOutLock(alias, async () => {}, { timeoutMs: 1000, pollMs: 15 }),
        (error) => error.code === 'LOCK_REENTRANT',
      );
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('release 前 token 不匹配：不删除锁目录', { timeout: 10_000 }, async () => {
  const dir = tempDir();
  const out = join(dir, 'out');
  try {
    const canonical = canonicalOutDir(out);
    const lockDir = join(canonical, MAIN_LOCK_NAME);
    await withOutLock(out, async (lock) => {
      const ownerFile = join(lock.lockDir, OWNER_FILE);
      const owner = JSON.parse(readFileSync(ownerFile, 'utf8'));
      owner.token = 'someone-else';
      writeFileSync(ownerFile, JSON.stringify(owner), 'utf8');
    });
    assert.equal(existsSync(lockDir), true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('owner 发布失败：不进入临界区、清理自己刚建的 L、把错误抛出', { timeout: 10_000 }, async () => {
  const dir = tempDir();
  const out = join(dir, 'out');
  try {
    const canonical = canonicalOutDir(out);
    const lockDir = join(canonical, MAIN_LOCK_NAME);
    let ran = false;
    const brokenFs = {
      ...nodeFs,
      writeFileSync(file, ...args) {
        if (String(file).includes(OWNER_FILE) && String(file).endsWith('.tmp')) {
          const error = new Error('injected disk full while writing owner');
          error.code = 'ENOSPC';
          throw error;
        }
        return nodeFs.writeFileSync(file, ...args);
      },
    };
    await assert.rejects(
      withOutLock(out, async () => { ran = true; }, {
        timeoutMs: 500, pollMs: 15, fs: brokenFs,
      }),
      /owner|disk full|initialize/i,
    );
    assert.equal(ran, false);
    assert.equal(existsSync(lockDir), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('runPython 在锁内登记 worker：运行中写 running+PID，退出后回到 idle', { timeout: 30_000 }, async (t) => {
  const found = await findPython({ timeoutMs: 5000 });
  if (!found.cmd) {
    t.skip('no Python with numpy + Pillow on this machine');
    return;
  }
  const dir = tempDir();
  const out = canonicalOutDir(join(dir, 'out'));
  try {
    const script = join(dir, 'slow_probe.py');
    writeFileSync(script, 'import time\ntime.sleep(0.45)\n', 'utf8');
    let observed = null;
    await withOutLock(out, async (lock) => {
      const workerFile = join(lock.lockDir, WORKER_FILE);
      const running = runPython({
        script,
        input: 'ignored',
        outDir: out,
        key: null,
        fps: null,
        maxFrames: null,
        config: { python: found.cmd },
        env: process.env,
        lock,
      });
      await waitUntil(() => {
        try {
          const value = JSON.parse(readFileSync(workerFile, 'utf8'));
          if (value.state === 'running' && Number.isInteger(value.pid)) {
            observed = value;
            return true;
          }
        } catch { /* not published yet */ }
        return false;
      }, 5000, 'worker running record');
      assert.equal(observed.token, lock.token);
      assert.equal(pidStatus(observed.pid), 'ALIVE');
      await running;
      const after = JSON.parse(readFileSync(workerFile, 'utf8'));
      assert.equal(after.state, 'idle');
      assert.equal(pidStatus(observed.pid), 'DEAD');
    }, { timeoutMs: 10_000, pollMs: 15 });
    assert.equal(existsSync(join(out, MAIN_LOCK_NAME)), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
