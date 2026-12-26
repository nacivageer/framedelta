#!/usr/bin/env node
// Exit 1: findings. Exit 2: incomplete scan. Never echo matched text.
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, lstatSync, readlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const common = [
  [/session-[0-9a-f]{8,}/i, '会话编号'],
  [/\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/i, '裸 UUID'],
  [/(?:\b(?:sub)?agent\b|读图方|沿用上一臂)[^\r\n]{0,160}\b[0-9a-f]{8}\b/i, '读图方编号'],
  [/交接的(?:待办|任务)|另(?:一条|一个)会话进行/, '内部协作记录'],
  [/(?:^|[\s"'`：])(?:Geer|格(?:说|定[:：]|要求|亲测))(?=$|[\s"'`：，。\u4e00-\u9fff])/, '私人归属'],
  [/(?:^|[\s：`])(?:交接文档|内部任务书|清理记录|交接待办|交接顶部|docs\(交接\))/, '内部记录'],
  [/[a-z]:[\\/]+(?:users|documents and settings|下载|dsh|参考|工作区)[\\/]+|[a-z]:[\\/]+desktop[\\/]+[^/\\\s]+[\\/]|\/(?:home|Users)\/[^/\s]+\/|\.dsh[\\/]+(?:memory|sessions|ledgers)[\\/]/i, '本机路径'],
  [/(?:^|[\s`(/\\])docs[\\/]+(?:tasks[\\/]|交接|决策记录|方案_)|(?:^|[\\/])(?:handoff-|交接|任务书|清理记录)[^/\\]*\.md/i, '内部记录'],
];
const prose = [
  ...common,
  [/格(亲测|实测|要的|定的|定[:：]|说|问|指出|的原话|选|要求|原话)|格[ 　]?20\d\d|格的原/, '私人称呼'],
  [/(用户|她)的原话|用户原话/, '私人引语'],
  [/她(?!们)|(?<!其)他(?!们)/, '私人指代'],
  [/Geer/, '记忆库指代'],
];
const findings = new Set();
const files = new Set();
const blobs = new Map();
const markdown = /\.(?:md|mdx|markdown)$/i;
const decode = bytes => new TextDecoder('utf-8', { fatal: true }).decode(bytes);
function git(args, input) {
  return execFileSync('git', ['--no-replace-objects', ...args], {
    cwd: root, input, maxBuffer: 128 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'],
  });
}
function fields(...args) {
  return decode(git(args)).split('\0').filter(Boolean);
}
function check(where, text, rules = common) {
  text.split(/\r?\n/).forEach((line, i) => {
    for (const [re, why] of rules) if (re.test(line)) findings.add(`${where}:${i+1}: ${why}`);
  });
}
function content(file, data, label) {
  if (data.includes(0)) {
    if (/\.(md|mdx|markdown|py|m?js|ts|json|ya?ml|txt)$/i.test(file)) throw Error('encoding');
    return;
  }
  check(label, decode(data), markdown.test(file) ? prose : common);
}
function remember(file, oid) {
  if (/^0+$/.test(oid)) return;
  check(`path@${oid.slice(0,12)}`, file);
  blobs.set(`${oid}:${markdown.test(file)}`, { oid, file });
}
// Keep the original Markdown walk, including ignored local notes; do not follow symlinks.
function walk(dir = '') {
  const skip = new Set(['.git','node_modules','runs','dist','build','coverage','.tmp','vendor']);
  for (const entry of readdirSync(join(root, dir), {withFileTypes:true})) {
    if (skip.has(entry.name)) continue;
    const path = dir ? `${dir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) walk(path);
    else if (markdown.test(path)) files.add(path);
  }
}
function history() {
  if (decode(git(['rev-parse','--is-shallow-repository'])).trim() !== 'false') throw Error('shallow');
  const commits = fields('log','--all','HEAD','-z','--format=%H %B');
  for (const row of commits) check(`commit ${row.slice(0,12)}`, row.slice(row.indexOf(' ')+1), prose);
  const tags = fields('for-each-ref','--format=%(objectname) %(refname:short)%00','refs/tags').map(s=>s.trim()).filter(Boolean);
  for (const row of tags) {
    const [oid, name] = row.split(' ');
    const label = `tag ${oid.slice(0,12)}`;
    check(label, name, prose);
    let id = oid;
    while (decode(git(['cat-file','-t',id])).trim() === 'tag') {
      const raw = decode(git(['cat-file','tag',id]));
      check(label, raw.slice(raw.indexOf('\n\n')+2), prose);
      id = raw.split('\n')[0].split(' ')[1];
    }
    if (decode(git(['cat-file','-t',id])).trim() !== 'commit') throw Error('non-commit tag');
  }
  // Include root trees and merge resolutions. Rename destinations must also be checked.
  const rows = fields('log','--all','HEAD','--raw','--root','-m','--no-renames','--no-abbrev','-z','--format=');
  for (let i=0; i<rows.length; i+=2) {
    const [, mode,, oid] = rows[i].trim().split(' ');
    if (!oid || !rows[i+1] || mode === '160000') throw Error('tree');
    remember(rows[i+1], oid);
  }
  return `${commits.length} commits, ${tags.length} tags`;
}
function workingTree() {
  for (const row of fields('ls-files','--stage','-z')) {
    const m = /^(\d+) ([a-f0-9]+) 0\t([\s\S]+)$/.exec(row);
    if (!m || m[1] === '160000') throw Error('index');
    remember(m[3],m[2]); files.add(m[3]);
  }
  for (const file of fields('ls-files','--others','--exclude-standard','-z')) files.add(file);
  walk();
  for (const file of files) {
    const p = join(root,file), st = lstatSync(p,{throwIfNoEntry:false});
    if (!st) continue; // Local deletion; the staged version is still checked.
    const unsafe = common.some(([re])=>re.test(file));
    const label = unsafe ? 'work [redacted]' : `work ${JSON.stringify(file)}`;
    check(label,file);
    if (!st.isFile() && !st.isSymbolicLink()) throw Error('file');
    content(file,st.isSymbolicLink() ? Buffer.from(readlinkSync(p)) : readFileSync(p),label);
  }
}
function scanObjects() {
  const objects = [...blobs.values()];
  for (let i=0; i<objects.length; i+=64) {
    const batch = objects.slice(i,i+64);
    const data = git(['cat-file','--batch'],batch.map(x=>x.oid+'\n').join(''));
    let pos = 0;
    for (const {oid,file} of batch) {
      const end = data.indexOf(10,pos);
      const [id,type,size] = data.toString('ascii',pos,end).split(' ');
      if (id!==oid || type!=='blob' || !/^\d+$/.test(size)) throw Error('blob');
      pos = end+1;
      content(file,data.subarray(pos,pos+Number(size)),`blob ${id.slice(0,12)}`);
      pos += Number(size)+1;
    }
    if (pos!==data.length) throw Error('batch');
  }
}
try {
  const summary = history();
  workingTree();
  scanObjects();
  if (findings.size) {
    console.error([...findings].slice(0,30).join('\n'),`\npublic-docs: ${findings.size} issue(s)`);
    process.exitCode = 1;
  } else console.log(`public-docs: ${files.size} paths, ${blobs.size} blobs, ${summary} ok`);
} catch (error) {
  console.error(error.message==='shallow' ? 'public-docs: shallow clone; fetch full history and tags' : 'public-docs: incomplete scan; check Git objects, index and UTF-8 text');
  process.exitCode = 2;
}
