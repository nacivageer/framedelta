/**
 * run.js — 把一次 `framedelta` 调用变成「跑 Python → 读 digest.json → 文本 + 一张图」。
 *
 * 分工：这个文件**不认识 cordis**（不碰 ctx），只收 `{ args, ctx }` 里的东西当参数，
 * 好让 `index.js` 保持"只注册"，也方便脱离宿主单测。
 *
 * 一条不变的约定（`docs/决策记录.md` 的「接口」节）：Python 与 Node 之间只交换
 * 「目录 + JSON」。这里不 import 脚本的任何逻辑，只 execFile。
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, renameSync,
  statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { canonicalOutDir, withOutLock } from './lock.js';
import { findPython } from './python.js';

/** 包里的脚本副本。`tools/sync_plugin.py` 保证它和仓库根目录那份逐字节一致。 */
export const SCRIPT_PATH = join(dirname(fileURLToPath(import.meta.url)), 'py', 'gif_digest.py');

const DIGEST = 'digest.json';
const SHEET = 'sheet.png';
/** 主图：代表帧 + 运动箭头，比全量网格更省读图成本，也直接对上文本里的 picks。 */
const ANNOTATED = 'annotated.png';
/**
 * 显式 `out` 的参数戳。digest.json 的 mtime 只说明「比输入新」，
 * 不说明「是这组参数、这个输入算的」；没有它，改 key/fps/maxFrames 或换输入后
 * 会静默复用旧产物。schema 2 还绑了 digest 内容哈希与输入指纹。
 */
const RUN_STAMP = '.framedelta-run.json';
const RUN_STAMP_SCHEMA = 2;
/** execFile 的上限：工具本身给宿主 900s，这里留 30s 收尾。 */
const PY_TIMEOUT_MS = 870_000;

/* ---- 路径 ---------------------------------------------------------------- */

/** 会话工作目录（拿不到就退回宿主进程 cwd）。相对路径按它解析。 */
export async function sessionCwd(ctx, exec) {
  try {
    const svc = typeof ctx?.get === 'function' ? ctx.get('workingDirectory') : ctx?.workingDirectory;
    if (svc?.ensure && exec?.agent) return await svc.ensure(exec.agent);
  } catch { /* 老宿主没有这个服务：按进程 cwd 走 */ }
  return process.cwd();
}

/**
 * 找出真实存在的输入路径。
 *
 * 依次试：原样（绝对路径）→ 会话工作目录 → 宿主进程 cwd。都不在就报**解析后**的路径，
 * 让调用方一眼看出是相对路径解析错了，而不是"文件不存在"。
 */
export function resolveInput(input, bases) {
  const raw = String(input ?? '').trim();
  if (!raw) throw new Error('input is required (a GIF, an mp4, or a directory of frames)');
  const candidates = isAbsolute(raw) ? [raw] : [...bases.map((b) => resolve(b, raw)), raw];
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate)) return resolve(candidate);
    } catch { /* 不可读就当没找到 */ }
  }
  throw new Error(`input not found: ${candidates[0]}${raw !== candidates[0] ? ` (from "${raw}")` : ''}`);
}

/* ---- 缓存目录 ------------------------------------------------------------ */

/**
 * 目录输入的元数据指纹（不是内容哈希）。
 *
 * 目录自身 mtime 不随子文件「内容被覆盖」变化，所以对每个直接子文件取
 * `名字|大小|mtime`，排序后一起 hash，至少能感知改名 / 增减 / 常规改动。
 * 若替换后的文件连同名、同 size、同 mtime 都保持不变，指纹仍会命中旧缓存；
 * 要强制重跑请换 out 或更新输入 mtime。
 */
function dirSignature(path) {
  const rows = [];
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    if (!entry.isFile()) {
      rows.push(`${entry.name}|dir`);
      continue;
    }
    try {
      const st = statSync(join(path, entry.name));
      rows.push(`${entry.name}|${st.size}|${Math.round(st.mtimeMs)}`);
    } catch {
      rows.push(`${entry.name}|?`);
    }
  }
  rows.sort();
  return createHash('sha1').update(rows.join('\n')).digest('hex').slice(0, 16);
}

function inputFingerprint(path) {
  const st = statSync(path);
  if (st.isDirectory()) {
    let sig = '';
    try {
      sig = dirSignature(path);
    } catch { /* 目录读不了就让目录自身的 mtime 兜底 */ }
    return `${path}|dir|${st.size}|${Math.round(st.mtimeMs)}|${sig}`;
  }
  return `${path}|${st.size}|${Math.round(st.mtimeMs)}`;
}

/** 输入（文件或目录下任一文件）的最新 mtime；产物比它新才算命中。 */
function newestMtime(path) {
  const st = statSync(path);
  if (!st.isDirectory()) return st.mtimeMs;
  let newest = st.mtimeMs;
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    try {
      newest = Math.max(newest, statSync(join(path, entry.name)).mtimeMs);
    } catch { /* 读不到的条目跳过 */ }
  }
  return newest;
}

/**
 * 显式给 `out` 时不能只看 digest.json 在不在：路径是固定的，源或参数变了它也在。
 * 产物比输入旧就重跑——与 README 的「动一下素材」承诺一致。
 */
function digestIsFresh(digestPath, input) {
  try {
    return statSync(digestPath).mtimeMs >= newestMtime(input);
  } catch {
    return false;
  }
}

/** 脚本内容指纹：插件升级 / 手改脚本后，旧缓存不能继续冒充新结果。 */
function scriptFingerprint(script) {
  try {
    return createHash('sha1').update(readFileSync(script)).digest('hex').slice(0, 12);
  } catch {
    return 'missing';
  }
}

/** digest.json 的内容指纹：戳必须描述它落戳时读到的那一份，而不是同名路径。 */
function digestFingerprint(raw) {
  return createHash('sha1').update(raw).digest('hex').slice(0, 16);
}

/** 路径比较：Windows 不区分大小写，Linux 区分。 */
function samePath(a, b) {
  if (typeof a !== 'string') return false;
  try {
    const norm = (p) => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
    return norm(a) === norm(b);
  } catch {
    return false;
  }
}

/**
 * 显式 `out` 的复用判据：参数、脚本版本、输入身份、digest 内容必须全部对得上。
 * 没有戳（旧产物）时返回 false，强制重跑一次并补戳；写不了戳也按 false 处理。
 *
 * `inputFp` 是调用方在跑之前快照的 `inputFingerprint(input)`；`digestHash` 是
 * 磁盘上这份 digest.json 的内容哈希。两个都绑上，才挡得住「同一 out 换输入」和
 * 「旧戳命中新 digest」（CLI / 另一个实例覆盖过产物）。
 */
export function runStampMatches(outDir, { key, fps, maxFrames, script = SCRIPT_PATH,
  inputFp = null, digestHash = null } = {}) {
  try {
    const stamp = JSON.parse(readFileSync(join(outDir, RUN_STAMP), 'utf8'));
    return stamp.schema === RUN_STAMP_SCHEMA
      && stamp.key === (key ?? null)
      && stamp.fps === (fps ?? null)
      && stamp.maxFrames === (maxFrames ?? null)
      && stamp.script === scriptFingerprint(script)
      && stamp.input === (inputFp ?? null)
      && stamp.digest === (digestHash ?? null);
  } catch {
    return false;
  }
}

export function writeRunStamp(outDir, { key, fps, maxFrames, script = SCRIPT_PATH,
  inputFp = null, digestHash = null }) {
  const stampPath = join(outDir, RUN_STAMP);
  const tmp = `${stampPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify({
      schema: RUN_STAMP_SCHEMA,
      key: key ?? null,
      fps: fps ?? null,
      maxFrames: maxFrames ?? null,
      script: scriptFingerprint(script),
      input: inputFp ?? null,
      digest: digestHash ?? null,
    }, null, 2), 'utf8');
    // 临时文件 + 原子 rename：并发读者/崩溃都不会看到半截戳
    renameSync(tmp, stampPath);
  } catch {
    // 戳写不了就下次重跑，不能让产物本身失败；顺手清掉临时文件
    try { unlinkSync(tmp); } catch { /* 不存在就算了 */ }
  }
}

/**
 * 同一文件元数据（路径 / size / mtime）、同一组参数与同一版脚本落到同一个目录，
 * 第二次直接复用产物。这是元数据级缓存键，不是内容哈希：同 size 且 mtime 不变的
 * 原位覆盖仍会命中同一目录；要强制重跑请换 out 或更新输入 mtime。
 */
export function outDirFor({ input, key, fps, maxFrames, script = SCRIPT_PATH, env = process.env,
  inputFp = null }) {
  const hash = createHash('sha1')
    .update(JSON.stringify({
      p: inputFp ?? inputFingerprint(input),
      key: key ?? null,
      fps: fps ?? null,
      maxFrames: maxFrames ?? null,
      script: scriptFingerprint(script),
    }))
    .digest('hex')
    .slice(0, 10);
  const stem = basename(input).replace(/\.[^.]+$/, '') || 'frames';
  const slug = stem.replace(/[^\w\u4e00-\u9fa5-]+/g, '_').slice(0, 40) || 'frames';
  return join(env.DSH_FRAMEDELTA_OUT || tmpdir(), 'framedelta', `${slug}-${hash}`);
}

/* ---- 跑 Python ----------------------------------------------------------- */

function tail(text, lines = 12) {
  const rows = String(text ?? '').trimEnd().split(/\r?\n/);
  return rows.slice(-lines).join('\n');
}

/**
 * 在已取得的主锁里运行 Python，并维护 worker 状态机。
 *
 * 没有 lock handle 就不能启动 Python：否则 worker 不会被登记，回收方也无法判断
 * 写入者是否还活着。Python 的退出以 execFile 回调（进程终止）为准；worker ID 发布
 * 失败时先 kill 并等确认退出，确认不了就保留主锁、失败关闭。
 *
 * @returns {Promise<{ms: number, python: string}>}
 */
export async function runPython({ script = SCRIPT_PATH, input, outDir, key, fps, maxFrames,
  config, env = process.env, lock }) {
  if (!lock || typeof lock.workerStarting !== 'function'
    || typeof lock.workerRunning !== 'function' || typeof lock.workerIdle !== 'function') {
    throw new Error('runPython requires an active framedelta lock handle');
  }
  const found = await findPython({ config, env });
  if (!found.cmd) {
    throw new Error(
      `no Python with ${found.missing.join(' + ')}. Tried: ${found.tried.join(', ') || '(nothing)'}. `
      + 'Point DSH_FRAMEDELTA_PYTHON at an interpreter that has numpy and Pillow, '
      + 'or install them for the DSH bundled Python.',
    );
  }

  const args = [script, input, '--out', outDir, '--quiet'];
  if (key != null) args.push('--key', String(key));
  if (fps != null) args.push('--fps', String(fps));
  if (maxFrames != null) args.push('--max-frames', String(maxFrames));

  await lock.workerStarting();
  const started = Date.now();
  let child;
  let settle;
  const done = new Promise((resolve) => { settle = resolve; });
  try {
    child = execFile(found.cmd, args, {
      timeout: PY_TIMEOUT_MS, windowsHide: true, maxBuffer: 8 * 1024 * 1024,
    }, (error, _stdout, stderr) => {
      settle({ error, stderr: stderr ?? '' });
    });
  } catch (error) {
    // 还没拿到 ChildProcess，没有活 worker；回 idle 后抛错，主锁仍可正常释放。
    try { await lock.workerIdle(); } catch { /* metadata best effort */ }
    throw error;
  }
  if (!child || !Number.isSafeInteger(child.pid) || child.pid <= 0) {
    lock.blockRelease?.('worker was started but its PID is unavailable');
    throw new Error('framedelta worker could not be tracked (no PID)');
  }

  try {
    await lock.workerRunning(child.pid);
    await lock.hooks?.afterWorkerSpawn?.(child.pid);
    await lock.hooks?.afterWorkerRegistration?.(child.pid);
  } catch (error) {
    // 已启动的 Python 可能仍在写：只能 kill 后等它真正退出；确认不了就保留主锁。
    try { child.kill(); } catch { /* already gone */ }
    const exited = await Promise.race([
      done.then(() => true),
      new Promise((resolve) => setTimeout(resolve, 5000, false)),
    ]);
    if (exited) {
      try { await lock.workerIdle(); } catch { /* worker 已退出，记录清理失败不阻塞释放 */ }
    } else {
      lock.blockRelease?.('worker registration failed and child exit could not be confirmed');
    }
    throw error;
  }

  const outcome = await done;
  // execFile 回调发生时子进程已经退出。即便 idle 记录写失败，也不应把它误当活 worker。
  try { await lock.workerIdle(); } catch { /* metadata residue: running + dead pid is still recoverable */ }

  const { error, stderr } = outcome;
  if (error) {
    if (error.killed) {
      throw new Error(`framedelta.py killed after ${Math.round(PY_TIMEOUT_MS / 1000)}s`);
    }
    const code = typeof error.code === 'number' ? error.code : '?';
    const hint = /ffmpeg/i.test(stderr) ? ' (is ffmpeg on PATH? mp4 input needs it)' : '';
    throw new Error(`framedelta.py failed (exit ${code})${hint}: ${tail(stderr) || String(error.message)}`);
  }

  return { ms: Date.now() - started, python: found.cmd };
}

/* ---- 文本 ----------------------------------------------------------------- */

const fmtSec = (ms) => `${(Number(ms) / 1000).toFixed(3)}s`;
const fmtPct = (frac) => `${(Number(frac) * 100).toFixed(frac >= 0.1 ? 0 : 1)}%`;
const fmtNum = (value, digits = 1) => (Number.isFinite(value) ? Number(value).toFixed(digits) : '?');

/** 事件各行最多打几条；超出的用一行 `+N more` 收尾，剩下的让调用方去读 digest.json。 */
const EVENT_CAP = { jumps: 8, swaps: 5, drifts: 5, fades: 5 };

function eventLines(digest) {
  const lines = [];
  const push = (kind, rows, format) => {
    if (!Array.isArray(rows) || rows.length === 0) return;
    for (const row of rows.slice(0, EVENT_CAP[kind] ?? 5)) lines.push(format(row));
    if (rows.length > (EVENT_CAP[kind] ?? 5)) {
      lines.push(`${kind}: +${rows.length - (EVENT_CAP[kind] ?? 5)} more (digest.json)`);
    }
  };
  push('jumps', digest.jumps, (j) =>
    `jump  #${j.frame}  ${fmtSec(j.t_ms)}  area ${fmtPct(j.changed_frac)}  hsv ${fmtNum(j.hsv_score)}  ncc ${fmtNum(j.ncc, 2)}`
    + (j.occlusion_like ? `  occlusion-like (burst ${j.burst})` : ''));
  push('swaps', digest.swaps, (s) =>
    `swap  #${s.frame}  ${fmtSec(s.t_ms)}  area ${fmtPct(s.changed_frac)}  ncc ${fmtNum(s.ncc, 2)}  neighbours quiet`);
  push('drifts', digest.drifts, (d) =>
    `drift #${d.start_frame}→#${d.end_frame}  ${fmtSec(d.start_ms)}–${fmtSec(d.end_ms)}  area ${fmtPct(d.changed_frac)}  hsv ${fmtNum(d.hsv_mean)}`);
  push('fades', digest.fades, (f) => {
    const start = f.start_ms ?? f.t_ms;
    const span = f.end_ms != null ? `${fmtSec(start)}–${fmtSec(f.end_ms)}` : fmtSec(start);
    const mid = f.mid_ms != null ? `  mid ${fmtSec(f.mid_ms)}` : '';
    const mode = f.mode ? `  mode ${f.mode}` : '';
    return `fade  #${f.start_frame ?? f.frame}  ${span}  area ${fmtPct(f.changed_frac)}${mid}${mode}`;
  });
  return lines;
}

function keyFrameLines(digest) {
  const lines = [];
  for (const k of digest.key_frames ?? []) {
    const d = k.delta;
    const parts = [`#${k.frame}`, fmtSec(k.t_ms), k.reason ?? 'pick'];
    if (d) {
      parts.push(`area ${fmtPct(d.changed_frac)}`);
      if (Math.abs(d.dx_px) >= 0.5 || Math.abs(d.dy_px) >= 0.5) parts.push(`dx ${fmtNum(d.dx_px)} dy ${fmtNum(d.dy_px)}`);
      if (d.scale && Math.abs(d.scale - 1) >= 0.01) parts.push(`scale ${fmtNum(d.scale, 3)}`);
      if (d.local_mag_px >= 1) parts.push(`local ${fmtNum(d.local_mag_px)}px`);
    }
    lines.push(`  ${parts.join('  ')}`);
  }
  return lines;
}

/**
 * digest.json → 给模型看的那段话。
 *
 * 只报「哪一刻、多大、几次」。**不写形容词**：`docs/决策记录.md` 里"摘要是否变成
 * caption"的判据就是这条 —— 语义留给读图的人。
 */
export function formatDigest(digest, { outDir, reused, ms, name } = {}) {
  const meta = digest.meta ?? {};
  const counts = digest.counts ?? {};
  const budget = digest.budget ?? {};
  const cells = (digest.key_frames ?? []).length;
  const period = meta.duration_ms ? fmtSec(meta.duration_ms) : '?s';
  const headline = [
    'framedelta',
    name ?? basename(digest.source ?? outDir ?? ''),
    `${meta.frames ?? '?'}f`,
    period,
    meta.fps ? `${fmtNum(meta.fps)}fps` : null,
    `picks ${cells}/${budget.k ?? cells}`,
    budget.mode === 'auto' ? 'auto' : 'fixed',
    reused ? 'cached' : `${((ms ?? 0) / 1000).toFixed(1)}s`,
  ].filter(Boolean).join(' · ');

  const countLine = [
    `jump ${counts.jumps ?? 0}`,
    `swap ${counts.swaps ?? 0}`,
    `drift ${counts.drifts ?? 0}`,
    `fade ${counts.fades ?? 0}`,
    `shots ${(digest.shots ?? []).length}`,
    `pairs ${counts.pairs ?? '?'}`,
  ].join(' · ');

  const frames = keyFrameLines(digest);
  const lines = [headline, countLine];
  const occl = (digest.jumps ?? []).filter((j) => j.occlusion_like).length;
  if (occl) {
    lines.push(`note: ${occl} jump(s) are occlusion-like — a burst of ≥3 whole-frame spikes,`
      + ' usually something passing in front of the lens (hat/hair/hand) or a fast wipe.'
      + ' Do NOT count them as cuts; check the cells.');
  }
  const events = eventLines(digest);
  lines.push(...(events.length ? events : [`no jump / swap / drift / fade above threshold`]));
  if (frames.length) lines.push('picks (frame numbers match the labels on the image):', ...frames);
  lines.push(`out ${outDir}`);
  return lines.join('\n');
}

/* ---- 一次完整调用 --------------------------------------------------------- */

/**
 * 主图：优先 `annotated.png`（代表帧 + 运动箭头），没有才退 `sheet.png`（全量网格）。
 *
 * 两张都没有不该让整条调用失败：文本本身仍然有用，调用方会看到「没有图」的说明。
 * 返回的字段名仍是 `sheet`（宿主侧与旧调用方按这个键取图），但内容可能是任意一张主图。
 */
function readMainImage(outDir) {
  for (const name of [ANNOTATED, SHEET]) {
    try {
      return readFileSync(join(outDir, name));
    } catch { /* 换下一个候选 */ }
  }
  return null;
}

/**
 * @returns {Promise<{text: string, sheet: Buffer|null, outDir: string, digest: object, meta: object, reused: boolean}>}
 *   `sheet` 是主图（annotated.png 优先，退回 sheet.png），不是「一定是总览拼图」的意思。
 */
export async function runFramedelta({ args = {}, ctx, exec, config = {}, env = process.env,
  script = SCRIPT_PATH, runner = runPython, lockOptions = {} }) {
  const bases = [await sessionCwd(ctx, exec), process.cwd()];
  const input = resolveInput(args.input, bases);

  const key = normaliseCount(args.key, 'key', 1, 16);
  const fps = normalisePositive(args.fps, 'fps');
  const maxFrames = normaliseCount(args.maxFrames, 'maxFrames', 1, 100_000);
  const explicitOut = Boolean(args.out);
  const explicitOutPath = explicitOut ? resolve(bases[0], String(args.out)) : null;

  for (;;) {
    // 先用一份指纹快照选出目标目录；取得锁后再复算，默认目录变了就释放锁重试。
    const beforeFp = inputFingerprint(input);
    const rawOutDir = explicitOut
      ? explicitOutPath
      : outDirFor({ input, key, fps, maxFrames, script, env, inputFp: beforeFp });
    const outDir = canonicalOutDir(rawOutDir);

    const outcome = await withOutLock(outDir, async (lock) => {
      // 锁内重算输入指纹：等锁期间素材变了，显式 out 也不会拿旧指纹去查/落戳。
      const inputFp = inputFingerprint(input);
      if (!explicitOut) {
        const currentOutDir = canonicalOutDir(outDirFor({
          input, key, fps, maxFrames, script, env, inputFp,
        }));
        if (currentOutDir !== outDir) return { retry: true };
      }

      const digestPath = join(outDir, DIGEST);
      /** 复用判据：新鲜度 + digest.source + 显式 out 的戳（输入 / 参数 / 脚本 / digest 哈希）。 */
      const tryReuse = () => {
        if (!existsSync(digestPath) || !digestIsFresh(digestPath, input)) return null;
        try {
          const raw = readFileSync(digestPath);
          const digestValue = JSON.parse(raw.toString('utf8'));
          const digestHash = digestFingerprint(raw);
          // digest 自己也要说「是这次输入」：显式 out 换输入时，只比 mtime 会拿到别人的产物。
          if (!samePath(digestValue?.source, input)) return null;
          if (explicitOut && !runStampMatches(outDir, {
            key, fps, maxFrames, script, inputFp, digestHash,
          })) return null;
          return { digest: digestValue, digestHash };
        } catch {
          return null;
        }
      };

      let reuse = tryReuse();
      let digest = reuse?.digest ?? null;
      let run = { ms: 0 };
      if (!reuse) {
        run = await runner({ script, input, outDir, key, fps, maxFrames, config, env, lock });

        let raw;
        try {
          raw = readFileSync(digestPath);
        } catch (error) {
          throw new Error(`framedelta.py finished but ${digestPath} is unreadable: ${error?.message ?? error}`);
        }
        try {
          digest = JSON.parse(raw.toString('utf8'));
        } catch (error) {
          throw new Error(`framedelta.py finished but ${digestPath} is unreadable: ${error?.message ?? error}`);
        }
        // 锁只管遵守它的进程；手跑 CLI 仍可能覆盖同一个 out。digest 不是这次输入的就报错。
        if (!samePath(digest?.source, input)) {
          throw new Error(`another process wrote ${digestPath} (source ${digest?.source ?? '?'})`
            + ' while this run was in progress');
        }
        // 先确认 digest 可读、且是这次输入的结果，再落戳：半成品的戳会让下一次误复用。
        if (explicitOut) {
          writeRunStamp(outDir, { key, fps, maxFrames, script, inputFp, digestHash: digestFingerprint(raw) });
        }
      }

      // 主图只回一张：annotated 优先。在锁内读成 Buffer，之后释放锁再传给宿主也安全。
      const sheet = readMainImage(outDir);
      return { retry: false, digest, reused: Boolean(reuse), run, sheet };
    }, lockOptions);

    if (outcome.retry) continue;

    const { digest, reused: reusable, run, sheet } = outcome;
    const text = formatDigest(digest, { outDir, reused: reusable, ms: run.ms, name: basename(input) });
    return {
      text,
      sheet,
      outDir,
      digest,
      reused: reusable,
      meta: {
        dir: outDir,
        input,
        reused: reusable,
        ms: run.ms,
        frames: digest.meta?.frames ?? null,
        durationMs: digest.meta?.duration_ms ?? null,
        counts: digest.counts ?? {},
        cells: (digest.key_frames ?? []).length,
        budget: digest.budget ?? {},
      },
    };
  }
}

/* ---- 参数兜底校验 --------------------------------------------------------- */

function normaliseCount(value, label, min, max) {
  if (value == null || value === '') return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${label} must be an integer in ${min}..${max} (got ${JSON.stringify(value)})`);
  }
  return n;
}

function normalisePositive(value, label) {
  if (value == null || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${label} must be a positive number (got ${JSON.stringify(value)})`);
  return n;
}
