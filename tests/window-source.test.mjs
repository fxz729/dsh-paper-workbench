// Isolated discovery. Registry queries are answered in memory. The real repair
// verifier operates on temp files and a test-only synthetic archive allowlist.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import cp from 'node:child_process';
import {tmpdir} from 'node:os';
import {join,resolve,dirname,basename} from 'node:path';
import {pathToFileURL,fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';

const win=process.platform==='win32'&&process.arch==='x64';
const source=fileURLToPath(new URL('../desktop/',import.meta.url));
const sha=value=>createHash('sha256').update(value).digest('hex');
const original='fixture-original-content',patched='fixture-in-place-content';
const helpers=['window-repair.mjs','create-preview.mjs','window-bridge.js'];
const exe='DeepSeek Harness.exe',node='resources/runtime/primary-runtime/dependencies/node/bin/node.exe';
const write=(file,data)=>{fs.mkdirSync(dirname(file),{recursive:true});fs.writeFileSync(file,data);};
const digest=file=>sha(fs.readFileSync(file));
function application(path,companion=false) {
  write(join(path,exe),'never execute this file');
  write(join(path,node),'never execute this runtime');
  write(join(path,'resources/app.asar'),companion?'fixture-side-by-side':original);
  if(companion)write(join(path,'PAPER-WINDOW-PREVIEW.txt'),'legacy side-by-side copy');
  return path;
}
function snapshot(base) {
  return Object.fromEntries(fs.readdirSync(base,{recursive:true}).sort().map(rel=>{
    const file=join(base,rel),st=fs.lstatSync(file);
    return [rel,st.isFile()?digest(file):'directory'];
  }));
}
async function fixture(t) {
  const base=fs.mkdtempSync(join(tmpdir(),'dpr-find-source-')),tools=join(base,'tools'),local=join(base,'local');
  const active=application(join(base,'older window'),true);
  const env={LOCALAPPDATA:local,ProgramFiles:join(base,'program files'),'ProgramFiles(x86)':join(base,'program files x86'),ProgramW6432:join(base,'program files')};
  const before=Object.fromEntries(Object.keys(env).map(k=>[k,process.env[k]]));
  Object.assign(process.env,env);
  t.after(()=>{
    for(const [k,value]of Object.entries(before))if(value===undefined)delete process.env[k];else process.env[k]=value;
    assert.equal(dirname(base),resolve(tmpdir()));
    fs.rmSync(base,{recursive:true,force:true,maxRetries:2});
  });
  fs.mkdirSync(local);fs.mkdirSync(tools);
  for(const file of ['find-original.mjs','window-repair.mjs','window-bridge.js'])
    fs.copyFileSync(join(source,file),join(tools,file));
  write(join(tools,'create-preview.mjs'),[
    "export const supportedArchiveHashes=['"+sha(original)+"'];",
    "export function buildArchive(bytes,opts){if(!opts.inPlace||String(bytes)!=='"+original+"')throw Error('invalid fixture');return Buffer.from('"+patched+"');}",
  ].join('\n'));
  const registry={calls:[],entries:[],disabled:false,encoding:'utf8'};
  t.mock.method(cp,'execFile',(file,args,opts,done)=>{
    registry.calls.push({file,args,opts});
    if(registry.disabled)return done(Error('registry unavailable'));
    const [,path]=args;
    let output='';
    if(path.includes('Nls\\CodePage'))output='OEMCP    REG_SZ    936';
    else if(args.includes('/s')) {
      output=registry.entries.map((_,i)=>path+'\\test-'+i+'\r\n    DisplayName    REG_SZ    DeepSeek Harness\r\n').join('');
    } else {
      const row=registry.entries[Number(path.match(/test-(\d+)$/)?.[1])];
      if(row)output=path+'\r\n'+Object.entries({DisplayName:'DeepSeek Harness',...row}).map(([key,value])=>'    '+key+'    REG_SZ    '+value+'\r\n').join('');
    }
    if(registry.encoding==='gb18030'){
      const parts=output.split('中文');
      const bytes=parts.flatMap((part,i)=>[...(i?[Buffer.from('d6d0cec4','hex')]:[]),Buffer.from(part)]);
      return done(null,Buffer.concat(bytes));
    }
    done(null,Buffer.from(output,registry.encoding));
  });
  const {findOriginal}=await import(pathToFileURL(join(tools,'find-original.mjs')));
  return {base,active,tools,local,registry,findOriginal};
}
test('accepts a running original or a valid companion origin marker before searching', {skip:!win},async t=>{
  const {base,active,registry,findOriginal}=await fixture(t);
  const app=application(join(base,'安装目录 & (检查)'));
  const running=await findOriginal(app);
  assert.equal(running.state,'original');assert.equal(running.desktop,app);assert.equal(running.source,'active');
  write(join(active,'Paper-Workbench-Original.txt'),'\uFEFF'+join(app,exe)+'\r\n');
  registry.entries=[{InstallLocation:application(join(base,'another'))}];
  const before=snapshot(base);
  const result=await findOriginal(active);
  assert.equal(result.source,'marker');assert.equal(result.desktop,app);assert.equal(result.archiveHash,sha(original));
  assert.equal(registry.calls.length,0);
  assert.deepEqual(snapshot(base),before);
});
test('an old window without an origin file resolves only verified registry entries and deduplicates views', {skip:!win},async t=>{
  const {base,active,registry,findOriginal}=await fixture(t);
  const originalDir=application(join(base,'中文'));
  registry.encoding=/^[\x00-\x7f]*$/.test(base)?'gb18030':'utf16le';
  registry.entries=[
    {InstallLocation:join(base,'uninstalled')},
    {InstallLocation:originalDir+'\\',DisplayIcon:'"'+join(originalDir,exe)+'",0'},
    {UninstallString:'"'+join(originalDir,'Uninstall DeepSeek Harness.exe')+'" /currentuser'},
    {DisplayName:'Other product',InstallLocation:application(join(base,'other'))},
  ];
  const before=snapshot(base);
  const result=await findOriginal(active);
  assert.equal(result.desktop,originalDir);assert.equal(result.state,'original');assert.equal(result.source,'registry');
  assert.ok(registry.calls.length>0);
  for(const {file,args,opts} of registry.calls) {
    assert.equal(file.toLowerCase(),join(process.env.SystemRoot,'System32','reg.exe').toLowerCase());
    assert.equal(args[0],'query');assert.equal(opts.shell,false);assert.equal(opts.windowsHide,true);
    assert.ok(!args.some(arg=>arg.includes(originalDir)));
  }
  assert.deepEqual(snapshot(base),before);
});
test('discard a stale marker and use typical local program paths if registry access fails', {skip:!win},async t=>{
  const {base,active,local,registry,findOriginal}=await fixture(t);
  registry.disabled=true;
  write(join(active,'Paper-Workbench-Original.txt'),join(base,'removed',exe));
  assert.equal((await findOriginal(active)).state,'missing');
  const installed=application(join(local,'Programs','DeepSeek Harness'));
  const result=await findOriginal(active);
  assert.equal(result.desktop,installed);assert.equal(result.source,'standard');
});
test('multiple supported originals require a choice, explicit invalid choices never trigger automatic fallback', {skip:!win},async t=>{
  const {base,active,registry,findOriginal}=await fixture(t);
  const one=application(join(base,'one')),two=application(join(process.env.ProgramFiles,'DeepSeek Harness'));
  registry.entries=[{InstallLocation:one}];
  const automatic=await findOriginal(active);
  assert.equal(automatic.state,'ambiguous');assert.equal(automatic.desktop,'');
  registry.calls.length=0;
  const chosen=await findOriginal(active,two);
  assert.equal(chosen.source,'manual');assert.equal(chosen.desktop,two);
  assert.equal((await findOriginal(active,join(base,'absent'))).state,'missing');
  for(const wrong of [active,join(one,exe),'relative','\\\\server\\share\\deepseek','C:\\unsafe:stream']) {
    const result=await findOriginal(active,wrong);
    assert.equal(result.state,'unsupported');assert.equal(result.desktop,'');
  }
  const linked=join(base,'alias');
  fs.symlinkSync(one,linked,'junction');
  assert.equal((await findOriginal(active,linked)).state,'unsupported');
  write(join(one,'resources/app.asar'),'modified');
  const unsafe=await findOriginal(active,one);
  assert.equal(unsafe.state,'unsupported');assert.equal(unsafe.desktop,'');
  assert.equal(registry.calls.length,0);
});
test('the verified in-place state, recovery paths and damaged backup rejection survive discovery', {skip:!win},async t=>{
  const {base,active,tools,findOriginal}=await fixture(t);
  const app=application(join(base,'in-place'));
  write(join(active,'Paper-Workbench-Original.txt'),join(app,exe));
  const healthy=await findOriginal(active);
  const recovery=dirname(healthy.backupPath);
  write(healthy.backupPath,original);write(healthy.restoreCmd,'test restoration only');
  for(const file of helpers)fs.copyFileSync(join(tools,file),join(recovery,file));
  const record={format:1,root:app.toLowerCase(),originalHash:sha(original),patchedHash:sha(patched),
    executableHash:digest(join(app,exe)),nodeHash:digest(join(app,node)),commandHash:digest(healthy.restoreCmd),
    tools:Object.fromEntries(helpers.map(f=>[f,digest(join(tools,f))]))};
  write(join(recovery,'repair-info.json'),JSON.stringify(record));
  write(join(app,'resources/app.asar'),patched);
  const before=snapshot(base);
  const installed=await findOriginal(active);
  assert.equal(installed.state,'installed');assert.equal(installed.desktop,app);
  assert.equal(installed.backupPath,healthy.backupPath);assert.equal(installed.restoreCmd,healthy.restoreCmd);
  assert.deepEqual(snapshot(base),before);
  write(healthy.backupPath,'wrong');
  const broken=await findOriginal(active,app);
  assert.equal(broken.state,'unsupported');assert.equal(broken.desktop,'');assert.equal(broken.repairState,'backup-invalid');
});
test('CLI through a package link writes a single JSON result and never launches the candidate executable', {skip:!win},async t=>{
  const {base,active,tools}=await fixture(t);
  const link=join(base,'linked module'),app=application(join(base,'手动选择 & 测试'));
  fs.symlinkSync(tools,link,'junction');
  const result=cp.spawnSync(process.execPath,[join(link,'find-original.mjs'),active,app],{encoding:'utf8',windowsHide:true,timeout:8000});
  assert.equal(result.status,0,result.stderr);
  assert.equal(result.stdout.split(/\r?\n/).length,1);
  const output=JSON.parse(result.stdout);
  assert.equal(output.state,'original');assert.equal(output.desktop,app);
  assert.equal(basename(output.restoreCmd),'Restore-Window.cmd');
});
