/**
 * lock.js — 同一个 out 目录的跨进程锁。
 *
 * 口径：同一主机、同一本地文件系统、所有参与者运行同一版协议。
 *
 * 结构（见 2026-12 锁方案）：
 *  - L = out/.framedelta-lock/         主锁，owner.json + worker.json
 *  - R = out/.framedelta-lock-recovery/ 只串行化「确认死 owner → 删除 L」
 *
 * 关键约束：
 *  - 不再按 mtime 判 stale。同机 PID 仍存活就绝不接管，PID 复用只会导致等待/超时。
 *  - 只有持有 R 的进程能删除 L；取得 R 后必须重新读取 L，确认还是原来的死 owner。
 *  - 删掉 L 后、释放 R 前，不再执行任何可能触碰新 L 的操作。
 *  - R 永不自动回收；owner / worker 状态不完整也一律 fail-closed。
 *  - worker 状态机：idle → starting → running → idle；缺失 ≠ idle。
 */

import * as nodeFs from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

export const MAIN_LOCK_NAME = '.framedelta-lock';
export const RECOVERY_LOCK_NAME = '.framedelta-lock-recovery';
export const OWNER_FILE = 'owner.json';
export const WORKER_FILE = 'worker.json';

const OWNER_VERSION = 2;
const WORKER_VERSION = 1;
const DEFAULT_POLL_MS = 100;
const DEFAULT_TIMEOUT_MS = 16 * 60 * 1000;
const heldContext = new AsyncLocalStorage();
let tempSequence = 0;

/** 锁的错误；调用方/测试按 code 和路径诊断。 */
export class LockError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'LockError';
    this.code = code;
    Object.assign(this, details);
  }
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** PID 三态：只有 DEAD 才允许进入回收判断。 */
export function pidStatus(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return 'UNKNOWN';
  try {
    process.kill(pid, 0);
    return 'ALIVE';
  } catch (error) {
    if (error?.code === 'ESRCH') return 'DEAD';
    if (error?.code === 'EPERM') return 'ALIVE';
    return 'UNKNOWN';
  }
}

function optionsWithDefaults(options = {}) {
  return {
    fs: options.fs ? { ...nodeFs, ...options.fs } : nodeFs,
    hooks: options.hooks ?? {},
    clock: options.clock ?? { now: () => performance.now() },
    sleep: options.sleep ?? defaultSleep,
    host: options.host ?? hostname(),
    pid: options.pid ?? process.pid,
    token: options.token,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    pollMs: options.pollMs ?? DEFAULT_POLL_MS,
    pidStatus: options.pidStatus ?? pidStatus,
  };
}

function pathKey(path) {
  return process.platform === 'win32' ? path.toLowerCase() : path;
}

/**
 * 创建并规范化 out 目录。后续所有锁文件都建在真实路径下，
 * 同目录的 symlink / junction 别名因此落到同一把锁。
 */
export function canonicalOutDir(outDir, { fs: fsOverride } = {}) {
  const fs = fsOverride ? { ...nodeFs, ...fsOverride } : nodeFs;
  try {
    fs.mkdirSync(outDir, { recursive: true });
    const realpath = fs.realpathSync;
    const fn = typeof realpath.native === 'function' ? realpath.native : realpath;
    return fn(outDir);
  } catch (error) {
    throw new LockError('LOCK_IO', `cannot canonicalize output directory ${outDir}: ${error?.message ?? error}`, {
      cause: error,
      outDir,
    });
  }
}

function readJsonFile(fs, path) {
  let raw;
  try {
    raw = fs.readFileSync(path, 'utf8');
  } catch (error) {
    return { ok: false, reason: error?.code === 'ENOENT' ? 'missing' : 'unreadable', error };
  }
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch (error) {
    return { ok: false, reason: 'invalid', error };
  }
}

function writeJsonAtomic(fs, dir, name, value, token) {
  const finalPath = join(dir, name);
  const tmpPath = join(dir, `.${name}.${process.pid}.${token}.${++tempSequence}.tmp`);
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(value), 'utf8');
    fs.renameSync(tmpPath, finalPath);
  } catch (error) {
    try { fs.rmSync(tmpPath, { force: true }); } catch { /* best effort */ }
    throw error;
  }
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidOwner(value) {
  return isRecord(value)
    && value.v === OWNER_VERSION
    && typeof value.token === 'string' && value.token.length > 0
    && Number.isSafeInteger(value.pid) && value.pid > 0
    && typeof value.host === 'string' && value.host.length > 0
    && Number.isFinite(value.startedAt);
}

function isValidWorker(value, owner) {
  if (!isRecord(value)
    || value.v !== WORKER_VERSION
    || value.token !== owner.token
    || value.host !== owner.host
    || !['idle', 'starting', 'running'].includes(value.state)) return false;
  if (value.state === 'running') return Number.isSafeInteger(value.pid) && value.pid > 0;
  return true;
}

function writeWorkerRecord(fs, lockDir, owner, host, state, workerPid = null) {
  writeJsonAtomic(fs, lockDir, WORKER_FILE, {
    v: WORKER_VERSION,
    token: owner.token,
    state,
    pid: state === 'running' ? workerPid : null,
    host,
    updatedAt: Date.now(),
  }, owner.token);
}

/**
 * 只看 L 的当前状态，不修改任何东西。
 * kind: missing | invalid | foreign-owner | owner-alive | owner-unknown
 *       | worker-unknown | worker-alive | recoverable
 */
function inspectMainLock(outDir, options) {
  const { fs, host, pidStatus: probe } = options;
  const lockDir = join(outDir, MAIN_LOCK_NAME);
  let stat;
  try {
    stat = fs.statSync(lockDir);
  } catch (error) {
    if (error?.code === 'ENOENT') return { kind: 'missing', lockDir };
    return {
      kind: 'invalid',
      lockDir,
      reason: `main lock cannot be inspected (${error?.code ?? error})`,
    };
  }
  if (!stat.isDirectory()) {
    return { kind: 'invalid', lockDir, reason: 'main lock path exists but is not a directory' };
  }

  const ownerRead = readJsonFile(fs, join(lockDir, OWNER_FILE));
  if (!ownerRead.ok) {
    return {
      kind: 'invalid',
      lockDir,
      reason: `main lock owner is missing or unreadable (${ownerRead.reason})`,
    };
  }
  const owner = ownerRead.value;
  if (!isValidOwner(owner)) {
    return {
      kind: 'invalid',
      lockDir,
      owner,
      reason: 'main lock owner is invalid, incomplete, or an unsupported legacy record',
    };
  }
  if (owner.host !== host) {
    return {
      kind: 'foreign-owner',
      lockDir,
      owner,
      reason: `main lock owner is on another host (${owner.host}); strict mode does not take it over`,
    };
  }
  const ownerStatus = probe(owner.pid);
  if (ownerStatus === 'ALIVE') {
    return {
      kind: 'owner-alive',
      lockDir,
      owner,
      reason: `main lock owner pid ${owner.pid} is alive`,
    };
  }
  if (ownerStatus !== 'DEAD') {
    return {
      kind: 'owner-unknown',
      lockDir,
      owner,
      reason: `main lock owner pid ${owner.pid} liveness is UNKNOWN`,
    };
  }

  const workerRead = readJsonFile(fs, join(lockDir, WORKER_FILE));
  if (!workerRead.ok) {
    return {
      kind: 'worker-unknown',
      lockDir,
      owner,
      reason: `worker file is missing or unreadable (${workerRead.reason})`,
    };
  }
  const worker = workerRead.value;
  if (!isValidWorker(worker, owner)) {
    return {
      kind: 'worker-unknown',
      lockDir,
      owner,
      worker,
      reason: 'worker file is invalid or does not match the owner token',
    };
  }
  if (worker.state === 'starting') {
    return {
      kind: 'worker-unknown',
      lockDir,
      owner,
      worker,
      reason: 'worker state is starting; registration may be incomplete',
    };
  }
  if (worker.state === 'running') {
    const workerStatus = probe(worker.pid);
    if (workerStatus === 'DEAD') return { kind: 'recoverable', lockDir, owner, worker };
    if (workerStatus === 'ALIVE') {
      return {
        kind: 'worker-alive',
        lockDir,
        owner,
        worker,
        reason: `worker pid ${worker.pid} is alive`,
      };
    }
    return {
      kind: 'worker-unknown',
      lockDir,
      owner,
      worker,
      reason: `worker pid ${worker.pid} liveness is UNKNOWN`,
    };
  }
  return { kind: 'recoverable', lockDir, owner, worker };
}

function timeoutError(outDir, observed, reason) {
  const lockDir = join(outDir, MAIN_LOCK_NAME);
  const recoveryDir = join(outDir, RECOVERY_LOCK_NAME);
  const owner = observed?.owner;
  const worker = observed?.worker;
  const lines = [
    'timed out waiting for framedelta main lock',
    `reason: ${reason}`,
    `out: ${outDir}`,
    `main lock: ${lockDir}`,
    `recovery mutex: ${recoveryDir}`,
  ];
  if (owner) lines.push(`owner pid: ${owner.pid ?? '?'}`);
  if (worker) lines.push(`worker state: ${worker.state ?? '?'}, worker pid: ${worker.pid ?? '-'}`);
  return new LockError('LOCK_TIMEOUT', lines.join('\n'), {
    outDir,
    lockDir,
    recoveryDir,
    ownerPid: owner?.pid,
    workerPid: worker?.pid,
    workerState: worker?.state,
    reason,
  });
}

/**
 * 尝试清理一个已确认死亡的 owner。只有成功 mkdir(R) 的一方会继续。
 * 成功后不再碰 L；释放 R 后才回到外层重新竞争 L。
 */
async function attemptRecovery(outDir, options, observed) {
  const { fs, hooks } = options;
  const recoveryDir = join(outDir, RECOVERY_LOCK_NAME);
  try {
    fs.mkdirSync(recoveryDir);
  } catch (error) {
    if (error?.code === 'EEXIST') {
      return { recovered: false, reason: 'recovery mutex exists and is not auto-reclaimed' };
    }
    throw new LockError('LOCK_IO', `could not create recovery mutex at ${recoveryDir}: ${error?.message ?? error}`, {
      cause: error,
      outDir,
      recoveryDir,
    });
  }

  let outcome = null;
  let failure = null;
  try {
    // 诊断用，不参与任何判断。
    try {
      fs.writeFileSync(join(recoveryDir, 'holder.json'), JSON.stringify({
        pid: options.pid, host: options.host, startedAt: Date.now(),
      }), 'utf8');
    } catch { /* diagnostics only */ }

    await hooks.afterRecoveryMkdir?.();
    const again = inspectMainLock(outDir, options);
    if (again.kind === 'missing') {
      outcome = { recovered: true };
    } else if (again.kind === 'recoverable'
      && again.owner.token === observed.owner.token
      && again.owner.pid === observed.owner.pid
      && again.owner.host === observed.owner.host) {
      await hooks.afterRecoveryValidation?.();
      const lockDir = join(outDir, MAIN_LOCK_NAME);
      try {
        fs.rmSync(lockDir, { recursive: true, force: true });
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          throw new LockError('LOCK_IO', `could not remove stale main lock at ${lockDir}: ${error?.message ?? error}`, {
            cause: error,
            outDir,
            lockDir,
          });
        }
      }
      // 删除后只允许等待/释放 R；下方 finally 完成后外层重新竞争 L。
      await hooks.afterMainLockRemoval?.();
      outcome = { recovered: true };
    } else {
      outcome = {
        recovered: false,
        reason: again.reason ?? `main lock changed while recovery mutex was held (${again.kind})`,
        observed: again,
      };
    }
  } catch (error) {
    failure = error;
  }

  try {
    fs.rmSync(recoveryDir, { recursive: true, force: true });
  } catch (error) {
    if (error?.code !== 'ENOENT' && !failure) {
      failure = new LockError('LOCK_IO', `could not release recovery mutex at ${recoveryDir}: ${error?.message ?? error}`, {
        cause: error,
        outDir,
        recoveryDir,
      });
    }
  }
  if (failure) throw failure;
  return outcome;
}

function makeHandle(outDir, options, owner) {
  const { fs, hooks, host, pid: ownerPid } = options;
  const lockDir = join(outDir, MAIN_LOCK_NAME);
  const recoveryDir = join(outDir, RECOVERY_LOCK_NAME);
  const ownerFile = join(lockDir, OWNER_FILE);
  let workerUnresolved = false;
  let workerState = 'idle';
  let workerPid = null;
  let releaseBlockedReason = null;
  let released = false;

  const ownsMainLock = () => {
    const current = readJsonFile(fs, ownerFile);
    return current.ok && isValidOwner(current.value)
      && current.value.token === owner.token
      && current.value.pid === ownerPid
      && current.value.host === owner.host;
  };
  const assertOwner = () => {
    if (!ownsMainLock()) {
      throw new LockError('LOCK_OWNERSHIP_LOST', `framedelta lock ${lockDir} is no longer owned by this process`, {
        outDir, lockDir, token: owner.token,
      });
    }
  };
  const publishWorker = async (state, childPid) => {
    assertOwner();
    writeWorkerRecord(fs, lockDir, owner, host, state, childPid);
  };

  return {
    outDir,
    lockDir,
    recoveryDir,
    token: owner.token,
    owner,
    hooks,
    get workerState() { return workerState; },
    get workerPid() { return workerPid; },
    get releaseBlockedReason() { return releaseBlockedReason; },

    /** idle → starting：在 spawn Python 之前调用。 */
    async workerStarting() {
      await hooks.beforeWorkerSpawn?.();
      await publishWorker('starting', null);
      workerState = 'starting';
      workerPid = null;
      workerUnresolved = true;
      await hooks.afterWorkerStarting?.();
    },

    /** starting → running：拿到子进程 PID 后立刻登记。 */
    async workerRunning(childPid) {
      if (!Number.isSafeInteger(childPid) || childPid <= 0) {
        workerUnresolved = true;
        throw new LockError('LOCK_WORKER_INVALID', `invalid worker pid: ${JSON.stringify(childPid)}`, {
          lockDir, workerState, workerPid: childPid,
        });
      }
      await publishWorker('running', childPid);
      workerState = 'running';
      workerPid = childPid;
      workerUnresolved = true;
    },

    /** 只在确认 worker 已退出（或从未启动成功）后调用；发布失败也不误称仍有活 worker。 */
    async workerIdle() {
      try {
        await publishWorker('idle', null);
      } finally {
        workerState = 'idle';
        workerPid = null;
        workerUnresolved = false;
      }
    },

    /** 无法确认 worker 退出时锁住释放路径。 */
    blockRelease(reason) {
      releaseBlockedReason = String(reason ?? 'worker exit could not be confirmed');
    },

    canRelease() {
      return !workerUnresolved && !releaseBlockedReason;
    },

    /** 释放主锁：只有 token/pid/host 都是自己的才删 L。 */
    async release() {
      if (released) return;
      await hooks.beforeMainLockRelease?.();
      if (workerUnresolved) {
        throw new LockError('LOCK_RELEASE_BLOCKED',
          `refusing to release main lock ${lockDir}: worker exit has not been confirmed`, {
            outDir, lockDir, workerState, workerPid,
          });
      }
      if (releaseBlockedReason) {
        throw new LockError('LOCK_RELEASE_BLOCKED',
          `refusing to release main lock ${lockDir}: ${releaseBlockedReason}`, {
            outDir, lockDir, workerState, workerPid,
          });
      }
      if (ownsMainLock()) {
        try {
          fs.rmSync(lockDir, { recursive: true, force: true });
        } catch (error) {
          if (error?.code !== 'ENOENT') {
            throw new LockError('LOCK_IO', `could not release main lock at ${lockDir}: ${error?.message ?? error}`, {
              cause: error, outDir, lockDir,
            });
          }
        }
      }
      // owner 不匹配时按 fail-closed 什么都不删；协议内不应发生。
      released = true;
    },
  };
}

async function acquireLock(outDir, options) {
  const { fs, hooks, clock, sleep, timeoutMs, pollMs } = options;
  const lockDir = join(outDir, MAIN_LOCK_NAME);
  const deadline = clock.now() + timeoutMs;
  let lastObserved = null;
  let lastReason = 'main lock is busy';

  for (;;) {
    if (clock.now() > deadline) throw timeoutError(outDir, lastObserved, lastReason);

    let created = false;
    try {
      fs.mkdirSync(lockDir);
      created = true;
    } catch (error) {
      if (error?.code !== 'EEXIST') {
        throw new LockError('LOCK_IO', `could not create main lock at ${lockDir}: ${error?.message ?? error}`, {
          cause: error, outDir, lockDir,
        });
      }
    }

    if (created) {
      const owner = {
        v: OWNER_VERSION,
        token: options.token ?? randomUUID(),
        pid: options.pid,
        host: options.host,
        startedAt: Date.now(),
      };
      try {
        await hooks.afterMainMkdir?.();
        writeJsonAtomic(fs, lockDir, OWNER_FILE, owner, owner.token);
        writeWorkerRecord(fs, lockDir, owner, options.host, 'idle', null);
        await hooks.afterOwnerPublished?.({ owner });
      } catch (error) {
        // 还没交出 handle，也没启动 worker：只回收自己刚建的目录。
        try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch { /* best effort */ }
        if (error instanceof LockError) throw error;
        throw new LockError('LOCK_INIT_FAILED',
          `could not initialize main lock at ${lockDir}: ${error?.message ?? error}`, {
            cause: error, outDir, lockDir,
          });
      }
      return makeHandle(outDir, options, owner);
    }

    const observed = inspectMainLock(outDir, options);
    lastObserved = observed;
    if (observed.kind === 'missing') continue;

    if (observed.kind === 'recoverable') {
      const recovery = await attemptRecovery(outDir, options, observed);
      if (recovery.recovered) continue;
      lastReason = recovery.reason ?? 'recovery mutex is busy';
      if (recovery.observed) lastObserved = recovery.observed;
    } else {
      lastReason = observed.reason ?? observed.kind;
    }

    if (clock.now() > deadline) throw timeoutError(outDir, lastObserved, lastReason);
    await sleep(pollMs);
  }
}

/**
 * 在 outDir 上持有主锁执行 fn(lock)。
 *
 * 同进程的并发调用（两个独立调用栈）可以排队；嵌套重入同一 out 直接报 LOCK_REENTRANT，
 * 不自己等自己。handle 上带 worker 状态方法，runPython 负责调用它们。
 */
export async function withOutLock(outDir, fn, options = {}) {
  const opts = optionsWithDefaults(options);
  let canonical;
  try {
    canonical = canonicalOutDir(outDir, { fs: opts.fs });
  } catch (error) {
    throw error instanceof LockError ? error : new LockError('LOCK_IO', String(error?.message ?? error), { cause: error });
  }

  const key = pathKey(canonical);
  const held = heldContext.getStore();
  if (held?.has(key)) {
    throw new LockError('LOCK_REENTRANT',
      `reentrant framedelta lock acquisition on ${canonical} is not allowed`, { outDir: canonical });
  }

  const handle = await acquireLock(canonical, opts);
  const nextHeld = new Set(held ?? []);
  nextHeld.add(key);

  let value;
  let primaryError = null;
  try {
    value = await heldContext.run(nextHeld, () => fn(handle));
  } catch (error) {
    primaryError = error;
  }

  let releaseError = null;
  try {
    await handle.release();
  } catch (error) {
    releaseError = error;
  }

  if (primaryError) {
    if (releaseError) primaryError.message += `\n[framedelta lock cleanup] ${releaseError.message}`;
    throw primaryError;
  }
  if (releaseError) throw releaseError;
  return value;
}
