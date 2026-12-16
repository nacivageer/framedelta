/**
 * run.js 的缓存与接线契约：不依赖 Python、不依赖素材。
 *
 * 用法
 *   node --test plugins/dsh-framedelta/test/run-cache.test.mjs
 *
 * 为什么单测：显式 `out` 的复用以前只看 digest.json 的 mtime，改 key/fps/maxFrames
 * 会静默返回旧产物；默认缓存键以前不带脚本指纹，升级后也会命中旧结果。这两条都
 * 没有用户可见的报错，只能靠「换参数 / 换脚本后必须换目录或重跑」钉住。
 *
 * 2026-12-10 交叉审计 #2/#3/#5 之后，这里还钉三件事：
 *  - 显式 `out` 换输入不能复用（戳里要有输入指纹，digest.source 也要对得上）；
 *  - 戳要和它描述的 digest 绑（旧戳不能命中被 CLI 覆盖过的 digest）；
 *  - 同一个 out 的并发调用要串行（后来者等锁、再判一次复用）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';

import { SCRIPT_PATH, outDirFor, runFramedelta, runStampMatches, writeRunStamp } from '../run.js';

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'fd-cache-'));
}

function inputFile(dir, name = 'clip.gif') {
  const p = join(dir, name);
  writeFileSync(p, 'not a real gif, only for stat');
  return p;
}

/** 最小 digest：够 formatDigest / runFramedelta 读，session 里没有的真实文件不会去解码。 */
function digestFor(input, extra = {}) {
  return {
    schema: 'framedelta/digest@1',
    source: input,
    meta: { frames: 10, duration_ms: 1000, fps: 10, rotation: 0 },
    budget: { k: 4, mode: 'auto', images: 1 },
    counts: { pairs: 9, still: 9, subtle: 0, motion: 0, jumps: 0, swaps: 0, drifts: 0, fades: 0 },
    jumps: [], swaps: [], drifts: [], fades: [], shots: [], key_frames: [{ frame: 0, t_ms: 0 }],
    ...extra,
  };
}

/** 假 runner：记下调用，并按「Python 刚跑完」的样子写 digest。 */
function fakeRunner(calls, { delayMs = 0 } = {}) {
  return async ({ input, outDir }) => {
    calls.push(input);
    if (delayMs) await new Promise((ok) => setTimeout(ok, delayMs));
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 'digest.json'), JSON.stringify(digestFor(input)), 'utf8');
    return { ms: 7 };
  };
}

test('outDirFor：同参数同脚本同目录，脚本一改就换目录', () => {
  const dir = tempDir();
  try {
    const input = inputFile(dir);
    const scriptA = join(dir, 'a.py');
    const scriptB = join(dir, 'b.py');
    writeFileSync(scriptA, 'print("a")\n');
    writeFileSync(scriptB, 'print("b")\n');
    const env = { DSH_FRAMEDELTA_OUT: dir };
    const args = { input, key: 4, fps: 10, maxFrames: null, env };
    const a1 = outDirFor({ ...args, script: scriptA });
    const a2 = outDirFor({ ...args, script: scriptA });
    const b = outDirFor({ ...args, script: scriptB });
    assert.equal(a1, a2, '同参数同脚本应命中同一目录');
    assert.notEqual(a1, b, '脚本内容变了必须换目录');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runStampMatches：参数 / 输入 / digest 哈希任一不一致都不命中', () => {
  const dir = tempDir();
  try {
    const script = join(dir, 'gif_digest.py');
    writeFileSync(script, 'print(1)\n');
    const out = join(dir, 'out');
    mkdirSync(out, { recursive: true });
    const base = { key: 2, fps: null, maxFrames: null, script,
      inputFp: '/x/clip.gif|123|456', digestHash: 'abc123' };
    writeRunStamp(out, base);
    assert.equal(runStampMatches(out, base), true, '同参数 + 同输入 + 同 digest 应命中');
    assert.equal(runStampMatches(out, { ...base, key: 4 }), false, 'key 变了不能命中');
    assert.equal(runStampMatches(out, { ...base, fps: 10 }), false, 'fps 变了不能命中');
    assert.equal(runStampMatches(out, { ...base, maxFrames: 90 }), false, 'maxFrames 变了不能命中');
    assert.equal(runStampMatches(out, { ...base, inputFp: '/x/other.gif|1|2' }), false, '输入变了不能命中');
    assert.equal(runStampMatches(out, { ...base, digestHash: 'other' }), false, 'digest 变了不能命中');
    assert.equal(runStampMatches(join(dir, 'missing'), base), false, '没有戳不能命中');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runFramedelta：显式 out 同参数复用，换参数重跑', async () => {
  const dir = tempDir();
  try {
    const input = inputFile(dir);
    const out = join(dir, 'out');
    const calls = [];
    const runner = fakeRunner(calls);

    const first = await runFramedelta({ args: { input, out }, runner });
    assert.equal(first.reused, false, '第一次必须真跑');
    assert.equal(calls.length, 1);

    const second = await runFramedelta({ args: { input, out }, runner });
    assert.equal(second.reused, true, '同参数第二次应复用');
    assert.equal(calls.length, 1, '复用不能再调 runner');

    const changed = await runFramedelta({ args: { input, out, key: 2 }, runner });
    assert.equal(changed.reused, false, 'key 变了必须重跑');
    assert.equal(calls.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runFramedelta：显式 out 换输入不复用（即使新输入比旧 digest 老）', async () => {
  const dir = tempDir();
  try {
    const a = inputFile(dir, 'clip_a.gif');
    const b = inputFile(dir, 'clip_b.gif');
    // B 的 mtime 压到 2000 年：旧实现只看「digest 比输入新」，会直接复用 A 的产物
    const old = new Date('2000-01-01T00:00:00Z');
    utimesSync(b, old, old);

    const out = join(dir, 'out');
    const calls = [];
    const runner = fakeRunner(calls);

    const first = await runFramedelta({ args: { input: a, out }, runner });
    assert.equal(first.reused, false);
    assert.equal(first.digest.source, a);

    const second = await runFramedelta({ args: { input: b, out }, runner });
    assert.equal(second.reused, false, '换输入必须重跑，不能拿 A 的 digest');
    assert.equal(second.digest.source, b, '返回的 digest 必须是 B 的');
    assert.equal(calls.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runFramedelta：旧戳不能命中被 CLI 覆盖过的 digest', async () => {
  const dir = tempDir();
  try {
    const input = inputFile(dir);
    const out = join(dir, 'out');
    const calls = [];
    const runner = fakeRunner(calls);

    await runFramedelta({ args: { input, out }, runner });
    assert.equal(calls.length, 1);

    // 模拟 CLI 以同一输入、不同参数覆盖 digest，但戳还停在上一次
    const digestPath = join(out, 'digest.json');
    writeFileSync(digestPath, JSON.stringify(digestFor(input, {
      counts: { pairs: 9, still: 0, subtle: 0, motion: 0, jumps: 8, swaps: 0, drifts: 0, fades: 0 },
    })), 'utf8');

    const after = await runFramedelta({ args: { input, out }, runner });
    assert.equal(after.reused, false, '戳与 digest 内容对不上必须重跑');
    assert.equal(after.digest.counts.jumps, 0, '返回的应是重跑后的 digest');
    assert.equal(calls.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runFramedelta：同一个 out 的并发调用串行，后来者复用', async () => {
  const dir = tempDir();
  try {
    const input = inputFile(dir);
    const out = join(dir, 'out');
    const calls = [];
    const runner = fakeRunner(calls, { delayMs: 60 });

    const [a, b] = await Promise.all([
      runFramedelta({ args: { input, out }, runner }),
      runFramedelta({ args: { input, out }, runner }),
    ]);
    assert.equal(calls.length, 1, '并发同一 out 只该真跑一次');
    assert.equal([a.reused, b.reused].filter(Boolean).length, 1, '另一个应复用');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runFramedelta：默认缓存目录也拒绝 source 不匹配的 digest', async () => {
  const dir = tempDir();
  try {
    const input = inputFile(dir);
    const calls = [];
    const runner = fakeRunner(calls);
    const env = { DSH_FRAMEDELTA_OUT: dir };
    const out = outDirFor({ input, key: null, fps: null, maxFrames: null, script: SCRIPT_PATH, env });
    mkdirSync(out, { recursive: true });
    const other = join(dir, 'other.gif');
    writeFileSync(other, 'other');
    writeFileSync(join(out, 'digest.json'), JSON.stringify(digestFor(other)), 'utf8');

    const res = await runFramedelta({ args: { input }, env, runner });
    assert.equal(res.reused, false, 'source 不是本输入的 digest 不能复用');
    assert.equal(res.digest.source, input, '必须重跑出本输入的 digest');
    assert.equal(calls.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runFramedelta：持锁进程已死时立刻接管，不等 stale', async () => {
  const dir = tempDir();
  try {
    const input = inputFile(dir);
    const out = join(dir, 'out');
    const lock = join(out, '.framedelta-lock');
    mkdirSync(lock, { recursive: true });
    // 拿一个确定已经退出的 PID：spawnSync 的子进程跑完即被回收。
    const dead = spawnSync(process.execPath, ['-e', '']).pid;
    writeFileSync(join(lock, 'owner.json'), JSON.stringify({
      v: 2, token: 'test-owner-token', pid: dead, host: hostname(), startedAt: Date.now(),
    }), 'utf8');
    writeFileSync(join(lock, 'worker.json'), JSON.stringify({
      v: 1, token: 'test-owner-token', state: 'idle', pid: null, host: hostname(), updatedAt: Date.now(),
    }), 'utf8');

    const calls = [];
    const started = Date.now();
    const res = await runFramedelta({ args: { input, out }, runner: fakeRunner(calls) });
    const took = Date.now() - started;
    assert.equal(res.reused, false, '死锁不应被当成复用');
    assert.equal(calls.length, 1, '应该真的跑一次');
    assert.ok(took < 2000, `等了 ${took}ms：持锁进程已死，应该立刻接管`);
    assert.equal(existsSync(lock), false, '跑完应释放锁');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
