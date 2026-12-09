/**
 * run.js 的缓存契约：不依赖 Python、不依赖素材。
 *
 * 用法
 *   node --test plugins/dsh-framedelta/test
 *
 * 为什么单测：显式 `out` 的复用以前只看 digest.json 的 mtime，改 key/fps/maxFrames
 * 会静默返回旧产物；默认缓存键以前不带脚本指纹，升级后也会命中旧结果。这两条都
 * 没有用户可见的报错，只能靠「换参数 / 换脚本后必须换目录或重跑」钉住。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { outDirFor, runStampMatches, writeRunStamp } from '../run.js';

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'fd-cache-'));
}

function inputFile(dir) {
  const p = join(dir, 'clip.gif');
  writeFileSync(p, 'not a real gif, only for stat');
  return p;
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

test('runStampMatches：参数不一致 / 缺戳都算不命中', () => {
  const dir = tempDir();
  try {
    const script = join(dir, 'gif_digest.py');
    writeFileSync(script, 'print(1)\n');
    const out = join(dir, 'out');
    mkdirSync(out, { recursive: true });
    const base = { key: 2, fps: null, maxFrames: null, script };
    writeRunStamp(out, base);
    assert.equal(runStampMatches(out, base), true, '同参数应命中');
    assert.equal(runStampMatches(out, { ...base, key: 4 }), false, 'key 变了不能命中');
    assert.equal(runStampMatches(out, { ...base, fps: 10 }), false, 'fps 变了不能命中');
    assert.equal(runStampMatches(out, { ...base, maxFrames: 90 }), false, 'maxFrames 变了不能命中');
    assert.equal(runStampMatches(join(dir, 'missing'), base), false, '没有戳不能命中');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
