// No test ever invokes the repair tool on the source application. The optional
// real-build check reads only the three files it copies into a temporary root.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { buildArchive, supportedArchiveHashes } from '../desktop/create-preview.mjs';

const win=process.platform==='win32'&&process.arch==='x64';
const dir=fileURLToPath(new URL('../desktop/',import.meta.url));
const sha=data=>createHash('sha256').update(data).digest('hex');
const original='fixture-only original',next='fixture-only newer release';
const testBridge=[
  'import {createHash} from "node:crypto";',
  'export const supportedArchiveHashes='+JSON.stringify([sha(original),sha(next)])+';',
  'export function buildArchive(bytes,options){',
  'if(!options?.inPlace||!supportedArchiveHashes.includes(createHash("sha256").update(bytes).digest("hex")))throw Error("unrecognized");',
  'return Buffer.from("local:"+bytes.toString());}',
].join('\n');
const runtime='resources/runtime/primary-runtime/dependencies/node/bin/node.exe';
const exe='DeepSeek Harness.exe';
const read=file=>fs.readFileSync(file,'utf8');
const write=(file,data)=>fs.writeFileSync(file,data);
const moduleAt=folder=>import(pathToFileURL(join(folder,'window-repair.mjs')));
function fixture(t,{stock='',withNode=false}={}) {
  const base=fs.mkdtempSync(join(tmpdir(),'dpr-repair-'));
  const root=join(base,'中文 Desktop & (QA)'),local=join(base,'local'),tools=join(base,'tools');
  const resources=join(root,'resources'),archive=join(resources,'app.asar');
  const old=process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA=local;
  t.after(()=>{
    if(old===undefined)delete process.env.LOCALAPPDATA;else process.env.LOCALAPPDATA=old;
    assert.equal(dirname(base),resolve(tmpdir()));
    fs.rmSync(base,{recursive:true,force:true,maxRetries:2});
  });
  for(const p of [tools,local,dirname(join(root,runtime))])fs.mkdirSync(p,{recursive:true});
  for(const file of ['window-repair.mjs','window-bridge.js','create-preview.mjs'])
    fs.copyFileSync(join(dir,file),join(tools,file));
  if(stock) {
    for(const file of [exe,runtime,'resources/app.asar']) {
      const source=join(stock,file),dest=join(root,file);
      assert.notEqual(resolve(source).toLowerCase(),resolve(dest).toLowerCase());
      fs.copyFileSync(source,dest,fs.constants.COPYFILE_EXCL);
    }
  } else {
    // A test-specific dependency lives only in the temporary module directory.
    // The shipped implementation always uses its real two-build allowlist.
    write(join(tools,'create-preview.mjs'),testBridge);
    write(join(root,exe),'fixture executable');write(archive,original);
    if(withNode)fs.copyFileSync(process.execPath,join(root,runtime));
    else write(join(root,runtime),'fixture runtime');
  }
  return {base,root,resources,archive,local,tools};
}
function runRetained(cmd) {
  const shell=join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
  const result=spawnSync(shell,['-NoLogo','-NoProfile','-NonInteractive','-Command','& $env:DPR_TEST_CMD; exit $LASTEXITCODE'],{
    cwd:dirname(cmd),env:{...process.env,DPR_TEST_CMD:cmd,PSModulePath:'',PSModuleAnalysisCachePath:join(dirname(cmd),'analysis-cache')},input:'y\r\n\r\n',windowsHide:true,encoding:'utf8',timeout:45000,
  });
  assert.equal(result.status,0,result.stderr||result.error?.message);
}
test('in-place and side-by-side builds reject unrecognized archives',()=>{
  assert.equal(supportedArchiveHashes.length,4);
  assert.ok(supportedArchiveHashes.includes('b641e38981f3dd26b1bc872d364df14f9958c06f31cde0dd9c8165cdb5108b29'));
  for(const inPlace of [false,true])assert.throws(()=>buildArchive(Buffer.from(original),{inPlace}));
});
test('refuses modified clients, side-by-side copies, directory junctions and hardlinked archives', {skip:!win}, async t=>{
  const f=fixture(t),mod=await moduleAt(f.tools);
  const foreign='unrecognized';
  write(f.archive,foreign);
  await assert.rejects(mod.installWindowRepair(f.root));
  assert.equal(read(f.archive),foreign);
  assert.equal((await mod.inspectWindowRepair(f.root)).state,'unsupported');
  write(f.archive,original);
  const alias=join(f.base,'alias');
  fs.symlinkSync(f.root,alias,'junction');
  await assert.rejects(mod.installWindowRepair(alias));
  const duplicate=join(f.base,'backup');
  fs.linkSync(f.archive,duplicate);
  await assert.rejects(mod.installWindowRepair(f.root));
  fs.unlinkSync(duplicate);
  write(join(f.root,'PAPER-WINDOW-PREVIEW.txt'),'side-by-side');
  await assert.rejects(mod.installWindowRepair(f.root));
  assert.equal(read(f.archive),original);
  assert.deepEqual(fs.readdirSync(f.local),[]);
});
test('preserves originals across updates and refuses modified recovery data or client bytes', {skip:!win}, async t=>{
  const f=fixture(t),mod=await moduleAt(f.tools);
  const saved=await mod.installWindowRepair(f.root);
  assert.equal(read(saved.backupPath),original);
  assert.equal(read(f.archive),'local:'+original);
  assert.equal((await mod.installWindowRepair(f.root)).state,'installed');
  write(saved.backupPath,'modified');
  assert.equal((await mod.inspectWindowRepair(f.root)).state,'backup-invalid');
  await assert.rejects(mod.restoreWindowRepair(f.root));
  assert.equal(read(f.archive),'local:'+original);
  write(saved.backupPath,original);
  const helper=join(dirname(saved.backupPath),'window-bridge.js'),unchanged=read(helper);
  write(helper,'tampered');
  await assert.rejects(mod.restoreWindowRepair(f.root));
  write(helper,unchanged);
  write(f.archive,'unrelated update');
  assert.equal((await mod.inspectWindowRepair(f.root)).state,'changed');
  await assert.rejects(mod.restoreWindowRepair(f.root));
  assert.equal(read(f.archive),'unrelated update');
  write(f.archive,next);
  assert.equal((await mod.restoreWindowRepair(f.root)).state,'original');
  assert.equal(read(f.archive),next);
  const newer=await mod.installWindowRepair(f.root);
  assert.notEqual(saved.backupPath,newer.backupPath);
  assert.equal(read(saved.backupPath),original);
  assert.equal(read(newer.backupPath),next);
});
test('post-replacement verification failure automatically restores the exact preceding bytes', {skip:!win}, async t=>{
  const f=fixture(t),mod=await moduleAt(f.tools);
  const open=fs.openSync;
  let inject=true;
  t.mock.method(fs,'openSync',(file,...args)=>{
    if(inject&&String(file).endsWith('.undo')){
      inject=false;throw Error('simulated inspection failure');
    }
    return open(file,...args);
  });
  await assert.rejects(mod.installWindowRepair(f.root),/已自动回退/);
  assert.equal(inject,false);
  assert.equal(read(f.archive),original);
  assert.deepEqual(fs.readdirSync(f.resources).sort(),['app.asar','runtime']);
  const status=await mod.inspectWindowRepair(f.root);
  assert.equal(status.state,'original');
  assert.equal(read(status.backupPath),original);
});
test('newer plugin code can restore a previous archive and the standalone command survives plugin removal', {skip:!win}, async t=>{
  const f=fixture(t,{withNode:true}),mod=await moduleAt(f.tools);
  const first=await mod.installWindowRepair(f.root);
  const updated=join(f.base,'updated');
  fs.cpSync(f.tools,updated,{recursive:true});
  fs.appendFileSync(join(updated,'window-repair.mjs'),'\n// test update\n');
  const another=await moduleAt(updated);
  assert.equal((await another.inspectWindowRepair(f.root)).state,'installed');
  await another.restoreWindowRepair(f.root);
  assert.equal(read(f.archive),original);
  const second=await another.installWindowRepair(f.root);
  assert.notEqual(first.backupPath,second.backupPath);
  assert.equal((await another.inspectWindowRepair(f.root)).restoreCmd,second.restoreCmd);
  for(const dir of [f.tools,updated])fs.renameSync(dir,dir+'.removed');
  runRetained(second.restoreCmd);
  assert.equal(read(f.archive),original);
  assert.equal(read(first.backupPath),original);
});
test('optional genuine archive round trip operates only on a copied fixture', {skip:!win||!process.env.DPR_REPAIR_TEST_DESKTOP,timeout:100000}, async t=>{
  const stock=process.env.DPR_REPAIR_TEST_DESKTOP;
  const f=fixture(t,{stock}),mod=await moduleAt(f.tools);
  const source=join(stock,'resources','app.asar'),before=sha(fs.readFileSync(source));
  assert.ok(supportedArchiveHashes.includes(before));
  const {restoreCmd,backupPath}=await mod.installWindowRepair(f.root);
  assert.equal(sha(fs.readFileSync(backupPath)),before);
  const patched=fs.readFileSync(f.archive);
  assert.notEqual(sha(patched),before);
  const header=JSON.parse(patched.toString('utf8',16,16+patched.readUInt32LE(12)));
  const main=header.files.lib.files['main.js'],offset=8+patched.readUInt32LE(4)+Number(main.offset);
  const code=patched.toString('utf8',offset,offset+main.size);
  assert.ok(code.includes('app.setAsDefaultProtocolClient("dsh")'));
  assert.ok(code.includes('isPaperWorkbenchPopup(request, primary)'));
  fs.renameSync(f.tools,f.tools+'.removed');
  runRetained(restoreCmd);
  assert.equal(sha(fs.readFileSync(f.archive)),before);
  assert.equal(sha(fs.readFileSync(source)),before);
});

test('rc.2 simulation of a later compatible build is copy-only and rejects damage', {skip:!process.env.DPR_REPAIR_TEST_DESKTOP}, t=>{
  // Change the version in memory only. Never write or launch the synthetic build.
  const data=fs.readFileSync(join(process.env.DPR_REPAIR_TEST_DESKTOP,'resources','app.asar'));
  const start=8+data.readUInt32LE(4),length=data.readUInt32LE(12);
  const header=JSON.parse(data.toString('utf8',16,16+length)),file=header.files['package.json'];
  const bytes=data.subarray(start+Number(file.offset),start+Number(file.offset)+file.size);
  if(JSON.parse(bytes).version!=='0.3.0-rc.2')return t.skip('requires 0.3.0-rc.2');
  const change=version=>{
    const i=bytes.indexOf(JSON.parse(bytes).version);
    bytes.write(version,i);
    file.integrity.hash=file.integrity.blocks[0]=sha(bytes);
    const json=Buffer.from(JSON.stringify(header));
    assert.equal(json.length,length);
    json.copy(data,16);
  };
  change('0.3.0-rc.3');
  assert.throws(()=>buildArchive(data,{inPlace:true}));
  assert.ok(buildArchive(data).length>data.length);
  change('0.4.0-rc.1');
  assert.throws(()=>buildArchive(data));
  change('0.3.0-rc.3');
  data[start+Number(header.files.lib.files['main.js'].offset)]^=1;
  assert.throws(()=>buildArchive(data));
});
