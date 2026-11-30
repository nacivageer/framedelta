#!/usr/bin/env node
/**
 * check-public-docs.mjs — 公开文档不许出现私人称呼 / 私下决策的引语。
 *
 * 这是独立版守卫：不依赖 node:test，任何仓都能直接跑（CI / 发版前）。命中就 exit 1。
 * 缘起：发布说明里写过私下的决策归属，公开 Release 一发就收不回。
 * 只拦「私人称呼 + 决策 / 引语」和指代用户的「她 / 他」；量词（一格 / 网格 / 退格）不算。
 * 与 dsh-see-now-more 的 test/public-docs.test.mjs 同一套判据。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SKIP_DIRS = new Set([
  '.git', 'node_modules', 'runs', 'dist', 'build', 'coverage', '.tmp', 'vendor',
]);

const PATTERNS = [
  { re: /格(亲测|实测|要的|定的|定[:：]|说|问|指出|的原话)/, why: '私人称呼 + 决策归属' },
  { re: /格[ 　]?20\d\d/, why: '私人称呼 + 日期' },
  { re: /格的原/, why: '私人称呼 + 所有格' },
  { re: /格(选|要求|原话)/, why: '私人称呼 + 动作' },
  { re: /(用户|她)的原话/, why: '私人引语' },
  { re: /用户原话/, why: '私人引语（relay 里叫「用户消息」）' },
  { re: /她(?!们)/, why: '第三人称指代用户（公开文档写「用户」）' },
  { re: /(?<!其)他(?!们)/, why: '第三人称指代用户（公开文档写「用户」）' },
  { re: /Geer/, why: '记忆库里的指代' },
];

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (name.endsWith('.md')) out.push(p);
  }
  return out;
}

const files = walk(ROOT);
const bad = [];
for (const file of files) {
  const lines = readFileSync(file, 'utf8').split(/\r?\n/);
  lines.forEach((line, i) => {
    for (const { re, why } of PATTERNS) {
      if (re.test(line)) {
        bad.push(`${relative(ROOT, file)}:${i + 1}: ${why} — ${line.trim().slice(0, 100)}`);
      }
    }
  });
}

if (bad.length) {
  console.error('公开文档里还有私人称呼 / 私下决策的引语：');
  for (const b of bad) console.error(`  ${b}`);
  console.error('\n改成「只写行为与理由」再提交；发版前也会跑这一条。');
  process.exit(1);
}
console.log(`public-docs: ${files.length} 份文档 ok`);
