import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const source = fileURLToPath(new URL('check-public-docs.mjs',import.meta.url));
const marker = ['session','ab12cd34'].join('-');
function fixture(t) {
  const temp = mkdtempSync(join(tmpdir(),'frame-guard-'));
  t.after(()=>{ if (dirname(temp)===tmpdir()) rmSync(temp,{recursive:true,force:true,maxRetries:3}); });
  const cwd = join(temp,'repo');
  mkdirSync(join(cwd,'tools'),{recursive:true});
  copyFileSync(source,join(cwd,'tools','check-public-docs.mjs'));
  const env = {...process.env, GIT_CONFIG_NOSYSTEM:'1', GIT_CONFIG_GLOBAL:process.platform==='win32'?'NUL':'/dev/null'};
  for (const key of ['GIT_DIR','GIT_WORK_TREE','GIT_INDEX_FILE','GIT_COMMON_DIR','GIT_OBJECT_DIRECTORY']) delete env[key];
  const git = (...args)=>execFileSync('git',['-c','user.name=Fixture','-c','user.email=test@example.invalid',...args],{cwd,env,stdio:'pipe'});
  const write = (file,text)=>writeFileSync(join(cwd,file),text);
  git('init','-q','-b','main');
  write('README.md','其他网格，退格，一格');
  write('clip.json',JSON.stringify({description:'她向左转'}));
  git('add','README.md','clip.json','tools/check-public-docs.mjs');
  git('commit','-qm','initial');
  function verify(code,pattern,dir=cwd) {
    const r=spawnSync(process.execPath,['tools/check-public-docs.mjs'],{cwd:dir,env,encoding:'utf8'});
    assert.equal(r.status,code,r.stderr);
    assert.match(r.stderr+r.stdout,pattern);
    assert.ok(!r.stderr.includes(marker));
  }
  return {git,write,verify,cwd,temp};
}
test('safe examples pass; source, escaped paths and private Markdown fail', t=>{
  const {write,verify}=fixture(t);
  verify(0,/commits/);
  write('file.py',marker); verify(1,/会话编号/);
  write('file.py',''); write('input.json',JSON.stringify(['C:', 'Users','sample','x'].join('\\'))); verify(1,/本机路径/);
  write('input.json','{}'); write('memo.md','她'); verify(1,/私人指代/);
  write('memo.md','safe'); write('file.py','# '+['格','说'].join('')+'：sample'); verify(1,/私人归属/);
});
test('anonymous readers pass, raw UUIDs and abbreviated reader IDs fail',t=>{
  const {write,verify}=fixture(t);
  const id = marker.slice(8);
  write('data.json',JSON.stringify({reader:'reader-01',hash:id})); verify(0,/commits/);
  write('data.json',JSON.stringify({reader:[id,'1234','4012','8888','123456789abc'].join('-')})); verify(1,/裸 UUID/);
  write('data.json',JSON.stringify({note:'读图方 agent：e1 '+id})); verify(1,/读图方编号/);
});
test('index remains covered after working copy is cleaned',t=>{
  const {git,write,verify}=fixture(t);
  write('app.js',marker); git('add','app.js'); write('app.js','safe'); verify(1,/blob .*会话编号/);
});
test('removed file and commit body remain visible in history',t=>{
  const {git,write,verify}=fixture(t);
  write('old.txt',marker); git('add','old.txt'); git('commit','-qm','change','-m',marker);
  git('rm','old.txt'); git('commit','-qm','remove'); verify(1,/blob .*会话编号/); verify(1,/commit .*会话编号/);
});
test('check annotated tag messages and lightweight tag names',t=>{
  const {git,verify}=fixture(t);
  git('tag','-a','v1','-m',marker); verify(1,/tag .*会话编号/);
  git('tag','-d','v1'); git('tag',marker); verify(1,/tag .*会话编号/);
});
test('detect internal handoff filenames without printing their contents',t=>{
  const {write,verify}=fixture(t);
  write('handoff-'+'example.md','notes'); verify(1,/内部记录/);
});
test('shallow clone cannot report success',t=>{
  const {git,verify,temp,cwd}=fixture(t);
  const dir=join(temp,'shallow');
  git('clone','-q','--depth=1',pathToFileURL(cwd).href,dir); verify(2,/shallow/,dir);
});
