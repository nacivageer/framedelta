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
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync,
  statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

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
/**
 * 显式 `out` 的跨进程锁。宿主层的 `isConcurrencySafe()=false` 只约束调度器，
 * 管不到第二个 DSH 实例、CLI、手跑脚本；同一个 out 的「查→跑→读→落戳」必须串行。
 * 锁目录用 mkdir 原子创建；EEXIST 表示别的进程正在「跑 Python → 读 digest → 落戳」。
 * 持锁期间每 30s 摸一次锁目录的 mtime（心跳）；超过 LOCK_STALE_MS 没动静就按
 * 崩溃清理。正常等待超过 LOCK_TIMEOUT_MS 则报错，而不是无限挂住（一次 Python
 * 最长 870s，16 分钟的等待上限够一个正常的持锁者收尾）。
 * 以前持锁进程被杀后要等 LOCK_STALE_MS（5 分钟）才被接管；现在持锁者把 PID 写进
 * 锁目录，同机的等待方一眼能判「没人了」，立刻接管。
 */
const RUN_LOCK = '.framedelta-lock';
/** 锁目录里的持有者快照：同机时用 PID 判断「持锁进程还在不在」。 */
const LOCK_OWNER = 'owner.json';
const LOCK_POLL_MS = 100;
const LOCK_TIMEOUT_MS = 16 * 60 * 1000;
const LOCK_STALE_MS = 5 * 60 * 1000;
const LOCK_HEARTBEAT_MS = 30 * 1000;
const HOST = hostname();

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
 * 目录输入的内容指纹。
 *
 * 目录自己的 mtime 不随子文件「内容被覆盖」变化，只数条目数也不够：帧序列换了同名
 * 文件时，路径 / size / mtime / 条目数可以全都不变，缓存会一直命中旧产物。
 * 所以对每个直接子文件取 `名字|大小|mtime`，排序后一起 hash。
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
 * 持锁进程是否还活着。`process.kill(pid, 0)` 只探活、不发信号：进程不在抛 ESRCH，
 * 没有权限（进程还活着）抛 EPERM。Windows 上走 OpenProcess，语义相同。
 */
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

/**
 * 同一个 `out` 的跨进程串行锁。
 *
 * 锁目录用 mkdir 原子创建；EEXIST 表示别的进程正在「跑 Python → 读 digest → 落戳」。
 * 持锁者把 `{pid, host}` 写进锁目录的 owner.json：同机的等待方先看 PID，持锁进程
 * 已经死了就立刻接管，不必等 LOCK_STALE_MS（2026-12-10：被杀后旧锁让下一次调用空等 5 分钟）。
 * PID 活着、跨机、或读不到 owner 时退回 mtime：持锁期间每 LOCK_HEARTBEAT_MS 摸一次
 * 锁目录的 mtime，超过 LOCK_STALE_MS 没动静才按崩溃清理。正常等待超过 LOCK_TIMEOUT_MS
 * 则报错，而不是无限挂住（一次 Python 最长 870s，16 分钟的等待上限够一个正常的持锁者收尾）。
 *
 * 心跳与释放都先核对 owner.json 的 PID：锁被清理方接管后，原来的持锁者不能再摸
 * 别人的锁、也不能在收尾时删掉别人的锁。
 */
async function withOutLock(outDir, fn) {
  mkdirSync(outDir, { recursive: true });
  const lockDir = join(outDir, RUN_LOCK);
  const ownerFile = join(lockDir, LOCK_OWNER);
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      mkdirSync(lockDir);
      // 先写持有者再干活：被杀后下一个调用能靠 PID 立刻判定「没人持锁」。
      try {
        writeFileSync(ownerFile, JSON.stringify({
          pid: process.pid, host: HOST, startedAt: Date.now(),
        }), 'utf8');
      } catch { /* owner 写不了就退回 mtime 判陈旧 */ }
      break;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      let stale = false;
      let owner = null;
      try {
        owner = JSON.parse(readFileSync(ownerFile, 'utf8'));
      } catch { /* 持有者还没来得及写 owner：按 mtime 判 */ }
      try {
        if (owner && owner.host === HOST) stale = !pidAlive(owner.pid);
        if (!stale) stale = Date.now() - statSync(lockDir).mtimeMs > LOCK_STALE_MS;
      } catch {
        continue; // 刚被释放：直接重试
      }
      if (stale) {
        try { rmSync(lockDir, { recursive: true, force: true }); } catch { /* 别人先清掉了 */ }
        continue;
      }
      if (Date.now() > deadline) {
        throw new Error(`timed out waiting for another framedelta run on ${outDir}`);
      }
      await new Promise((ok) => setTimeout(ok, LOCK_POLL_MS));
    }
  }
  // 持锁期间投心跳：长时间跑 Python 时，等待方不能把「还活着」误判成陈旧锁。
  const ownLock = () => {
    try {
      const owner = JSON.parse(readFileSync(ownerFile, 'utf8'));
      return owner?.pid === process.pid && owner?.host === HOST;
    } catch {
      return false; // owner 没了 = 锁已被清理方接管
    }
  };
  const heartbeat = setInterval(() => {
    if (!ownLock()) return;
    try {
      const now = new Date();
      utimesSync(lockDir, now, now);
    } catch { /* 锁已不在：清理方会接管 */ }
  }, LOCK_HEARTBEAT_MS);
  heartbeat.unref?.();
  try {
    return await fn();
  } finally {
    clearInterval(heartbeat);
    if (ownLock()) {
      try { rmSync(lockDir, { recursive: true, force: true }); } catch { /* 已清理 */ }
    }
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
 * 同一次调用（同一文件、同一 mtime、同一组参数、同一版脚本）落到同一个目录，
 * 第二次直接复用产物。缓存键里带 mtime / size / 脚本指纹：素材或代码一改就换目录。
 */
export function outDirFor({ input, key, fps, maxFrames, script = SCRIPT_PATH, env = process.env }) {
  const hash = createHash('sha1')
    .update(JSON.stringify({
      p: inputFingerprint(input),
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

/** @returns {Promise<{ms: number, python: string}>} */
export async function runPython({ script = SCRIPT_PATH, input, outDir, key, fps, maxFrames, config, env = process.env }) {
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

  const started = Date.now();
  await new Promise((ok, fail) => {
    execFile(found.cmd, args, { timeout: PY_TIMEOUT_MS, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (error, _stdout, stderr) => {
        if (!error) return ok();
        if (error.killed) {
          return fail(new Error(`framedelta.py killed after ${Math.round(PY_TIMEOUT_MS / 1000)}s`));
        }
        const code = typeof error.code === 'number' ? error.code : '?';
        const hint = /ffmpeg/i.test(stderr) ? ' (is ffmpeg on PATH? mp4 input needs it)' : '';
        return fail(new Error(`framedelta.py failed (exit ${code})${hint}: ${tail(stderr) || String(error.message)}`));
      });
  });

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
  script = SCRIPT_PATH, runner = runPython }) {
  const bases = [await sessionCwd(ctx, exec), process.cwd()];
  const input = resolveInput(args.input, bases);

  const key = normaliseCount(args.key, 'key', 1, 16);
  const fps = normalisePositive(args.fps, 'fps');
  const maxFrames = normaliseCount(args.maxFrames, 'maxFrames', 1, 100_000);

  // 输入身份在跑之前快照一次：跑的过程中素材被改，下一次的指纹就对不上，不会误复用。
  const inputFp = inputFingerprint(input);
  const explicitOut = Boolean(args.out);
  const outDir = explicitOut
    ? resolve(bases[0], String(args.out))
    : outDirFor({ input, key, fps, maxFrames, script, env });
  const digestPath = join(outDir, DIGEST);

  /** 复用判据：新鲜度 + digest.source + 显式 out 的戳（输入 / 参数 / 脚本 / digest 哈希）。 */
  const tryReuse = () => {
    if (!existsSync(digestPath) || !digestIsFresh(digestPath, input)) return null;
    try {
      const raw = readFileSync(digestPath);
      const digest = JSON.parse(raw.toString('utf8'));
      const digestHash = digestFingerprint(raw);
      // digest 自己也要说「是这次输入」：显式 out 换输入时，只比 mtime 会拿到别人的产物。
      if (!samePath(digest?.source, input)) return null;
      if (explicitOut && !runStampMatches(outDir, {
        key, fps, maxFrames, script, inputFp, digestHash,
      })) return null;
      return { digest, digestHash };
    } catch {
      return null;
    }
  };

  let reuse = tryReuse();
  let digest = reuse?.digest ?? null;
  let run = { ms: 0 };
  if (!reuse) {
    // 查 → 跑 → 读 → 落戳 整段持锁：宿主层的并发标记管不到第二个实例 / CLI / 两个进程。
    await withOutLock(outDir, async () => {
      // 等锁期间别人可能刚算完：拿到锁后先再判一次，能复用就别重复跑。
      const again = tryReuse();
      if (again) {
        reuse = again;
        digest = again.digest;
        return;
      }
      run = await runner({ script, input, outDir, key, fps, maxFrames, config, env });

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
    });
  }
  const reusable = Boolean(reuse);

  // 主图只回一张：annotated 优先。两张都缺失时调用方仍拿到文本，index.js 会追加说明。
  const sheet = readMainImage(outDir);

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
