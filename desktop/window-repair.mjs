// Explicit Windows-only installation. The desktop UI can query status, but no
// mutation is performed on import or until the interactive CLI receives "y".
import fs from 'node:fs';
import { dirname, join, resolve, sep, isAbsolute, parse } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { buildArchive, supportedArchiveHashes } from './create-preview.mjs';

const self=fileURLToPath(import.meta.url);
const helpers=['window-repair.mjs','create-preview.mjs','window-bridge.js'];
const exe='DeepSeek Harness.exe', nodePath='resources\\runtime\\primary-runtime\\dependencies\\node\\bin\\node.exe';
const backupName='original.asar.backup', receiptName='repair-info.json', cmdName='Restore-Window.cmd';
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const fold=p=>p.toLowerCase();
const entry=file=>fs.lstatSync(file,{bigint:true,throwIfNoEntry:false});
const id=st=>st && String(st.dev)+':'+String(st.ino);
const changed='客户端已更新或文件发生变化，已停止。请使用匹配版本的原版安装程序，不要覆盖新版本。';
const denied='没有写入权限或文件正在使用。请退出 DSH 后重试，或改用独立副本。工具不会自动提权。';
const invalidBackup='还原资料缺失、版本不一致或校验失败。未覆盖现有文件，请核对原还原入口或重新安装官方客户端。';
const unsafe='路径包含链接、重定向或非普通文件，已停止。请选择本机原版安装目录。';
const unsupported='仅支持经过校验的 Windows x64 原版 DSH 0.4.0-rc.1、0.3.0-rc.2、0.3.0-rc.1 或 0.2.2-rc.5。';
function check(test,message){if(!test)throw Error(message);}
function message(e){return ['EACCES','EPERM','EBUSY','EROFS'].includes(e.code)?denied:
  e.code==='ENOSPC'?'剩余空间不足，请清理磁盘空间后再试。':e.code?'文件访问失败，请检查原版目录和磁盘权限。':e.message;}

function folder(input,create=false) {
  check(typeof input==='string' && isAbsolute(input) && /^[A-Za-z]:[\\/]/.test(input)
    && !/[<>:"|?*\0-\x1f]/.test(input.slice(2)),unsafe);
  const path=resolve(input);
  check(path!==parse(path).root,unsafe);
  let current=parse(path).root;
  for(const part of path.slice(current.length).split(sep)) {
    current=join(current,part);
    let st=entry(current);
    if(!st && create) {fs.mkdirSync(current,{mode:0o700});st=entry(current);}
    check(st?.isDirectory()&&!st.isSymbolicLink(),unsafe);
  }
  check(fold(fs.realpathSync.native(path))===fold(path),unsafe);
  return fs.realpathSync.native(path);
}
function fileInfo(file) {
  const st=entry(file);
  check(st?.isFile()&&!st.isSymbolicLink()&&st.nlink===1n,unsafe);
  return st;
}
function digest(file) {
  const before=fileInfo(file),fd=fs.openSync(file,'r');
  try {
    check(id(fs.fstatSync(fd,{bigint:true}))===id(before),changed);
    const buf=Buffer.allocUnsafe(1024*1024),sha=createHash('sha256');
    for(let n;(n=fs.readSync(fd,buf))!==0;)sha.update(buf.subarray(0,n));
    const after=fileInfo(file);
    check(id(before)===id(after)&&before.size===after.size&&before.mtimeNs===after.mtimeNs,changed);
    return sha.digest('hex');
  }finally{fs.closeSync(fd);}
}

function paths(desktop) {
  check(process.platform==='win32'&&process.arch==='x64'&&!process.versions.electron,unsupported);
  const root=folder(desktop),resources=folder(join(root,'resources'));
  check(!entry(join(root,'PAPER-WINDOW-PREVIEW.txt'))&&!entry(join(root,'Paper-Workbench-Original.txt')),'请选择原版客户端目录，独立副本不能使用此功能。');
  const app=join(root,exe),archive=join(resources,'app.asar'),node=join(root,nodePath);
  folder(dirname(node));
  for(const file of [app,node,archive])fileInfo(file);
  const local=folder(process.env.LOCALAPPDATA);
  const parent=join(local,'DSH Paper Workbench','WindowRepair',hash(fold(root)).slice(0,20));
  check(!fold(parent).startsWith(fold(root)+sep)&&!fold(root).startsWith(fold(parent)+sep),unsafe);
  for(const dir of [dirname(dirname(parent)),dirname(parent),parent])if(entry(dir))folder(dir);
  return {root,resources,archive,node,app,parent};
}
const toolHashes=()=>Object.fromEntries(helpers.map(name=>[name,hash(fs.readFileSync(join(dirname(self),name)))]));
const generation=(original,tools)=>hash(JSON.stringify([original,...helpers.map(k=>tools[k])])).slice(0,20);
function chooseRecovery(p,key) {
  check(/^[a-f0-9]{20}$/.test(key),invalidBackup);
  const base=join(p.parent,key);
  if(entry(base))folder(base);
  return Object.assign(p,{base,key,backupPath:join(base,backupName),restoreCmd:join(base,cmdName)});
}
function recoveryFor(p,archiveHash) {
  // A different original build or tool release gets its own immutable set.
  // Restoration of a patched archive looks up its prior set by actual hash.
  if(supportedArchiveHashes.includes(archiveHash))return chooseRecovery(p,generation(archiveHash,toolHashes()));
  check(entry(p.parent),unsupported);
  let broken=false;
  const tools=toolHashes();
  const keys=fs.readdirSync(p.parent).filter(k=>/^[a-f0-9]{20}$/.test(k));
  // Prefer this script generation. The retained recovery launcher must use
  // its own verified copy if several tool versions produced the same archive.
  const preferred=new Set(supportedArchiveHashes.map(original=>generation(original,tools)));
  keys.sort((a,b)=>Number(preferred.has(b))-Number(preferred.has(a)));
  for(const key of keys) {
    try {
      const candidate=chooseRecovery({...p},key),receiptFile=join(candidate.base,receiptName);
      check(fileInfo(receiptFile).size<8192n,invalidBackup);
      const record=JSON.parse(fs.readFileSync(receiptFile,'utf8'));
      if(record.patchedHash===archiveHash)return candidate;
    } catch {broken=true;}
  }
  throw Error(broken?invalidBackup:changed);
}

// Windows PowerShell may not have the optional Get-FileHash module.
const shaFunction="function Get-DprDigest([string]$file){$f=[IO.File]::OpenRead($file);$algorithm=[Security.Cryptography.SHA256]::Create();try{return [BitConverter]::ToString($algorithm.ComputeHash($f)).Replace('-','')}finally{$algorithm.Dispose();$f.Dispose()}}";
function restoreCommand(p,record) {
  // The original path is UTF-8 data, never interpolated as shell source.
  // Only the pinned Node runtime and the backed-up helper files may run.
  const encoded=Buffer.from(p.root,'utf8').toString('base64');
  const ps=[
    "$ErrorActionPreference='Stop'",shaFunction,
    "$dir=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('"+encoded+"'))",
    "$node=[IO.Path]::Combine($dir,'"+nodePath+"')",
    "if ((Get-DprDigest $node) -ne '"+record.nodeHash+"'){throw 'Desktop runtime changed. Use the official installer.'}",
    ...helpers.map(file=>"if ((Get-DprDigest ([IO.Path]::Combine($env:DPR_RECOVERY,'"+file+"'))) -ne '"+record.tools[file]+"'){throw 'Recovery files changed. Stop.'}"),
    "& $node ([IO.Path]::Combine($env:DPR_RECOVERY,'window-repair.mjs')) restore $dir --wait",
    'exit $LASTEXITCODE',
  ].join(';');
  return ['@echo off','setlocal DisableDelayedExpansion','set "DPR_RECOVERY=%~dp0"',
    '"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -NoLogo -NonInteractive -Command "'+ps+'"',
    'set "RESULT=%ERRORLEVEL%"','pause','exit /b %RESULT%',''].join('\r\n');
}

function receipt(p,originalHash,patchedHash) {
  const info={format:1,root:fold(p.root),originalHash,patchedHash,executableHash:digest(p.app),nodeHash:digest(p.node),tools:toolHashes()};
  return {...info,commandHash:hash(restoreCommand(p,info))};
}
function validateRecovery(p) {
  folder(p.base);
  const location=join(p.base,receiptName);
  check(fileInfo(location).size<8192n,invalidBackup);
  const record=JSON.parse(fs.readFileSync(location,'utf8'));
  check(record.format===1 && record.root===fold(p.root)&&supportedArchiveHashes.includes(record.originalHash)
    && /^[0-9a-f]{64}$/.test(record.patchedHash) && digest(p.backupPath)===record.originalHash,invalidBackup);
  for(const name of helpers)check(digest(join(p.base,name))===record.tools[name],invalidBackup);
  check(p.key===generation(record.originalHash,record.tools)&&digest(p.restoreCmd)===record.commandHash,invalidBackup);
  return record;
}

export async function inspectWindowRepair(desktop) {
  let state='unsupported', info={archiveHash:null,originalHash:null,backupPath:null,restoreCmd:null};
  try {
    const installation=paths(desktop);
    const archiveHash=digest(installation.archive);
    info.archiveHash=archiveHash;
    const p=recoveryFor(installation,archiveHash);
    info.generation=p.key;
    info={...info,backupPath:p.backupPath,restoreCmd:p.restoreCmd};
    if(!entry(p.base)) {
      check(supportedArchiveHashes.includes(archiveHash),unsupported);
      return {...info,state:'original',originalHash:archiveHash,message:'当前为受支持的原版。'};
    }
    state='backup-invalid';
    const record=validateRecovery(p);
    info.originalHash=record.originalHash;
    state='changed';
    check([record.originalHash,record.patchedHash].includes(archiveHash)
      && record.executableHash===digest(p.app)&&record.nodeHash===digest(p.node),changed);
    if(archiveHash===record.originalHash)return {...info,state:'original',message:'当前为原版，已保留还原资料。'};
    // Never trust a receipt alone to identify a patched application.
    const patched=buildArchive(fs.readFileSync(p.backupPath),{inPlace:true});
    check(hash(patched)===archiveHash,changed);
    return {...info,state:'installed',message:'原版目录已启用独立窗口，可随时还原。'};
  } catch(error) {
    if(error.message===changed)state='changed';
    if(error.message===invalidBackup)state='backup-invalid';
    return {...info,state,message:state==='backup-invalid'?invalidBackup:message(error)};
  }
}

function writeNew(file,bytes) {
  const fd=fs.openSync(file,'wx',0o600);
  try{fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
  check(digest(file)===hash(bytes),'写入校验失败，已停止。');
}
function publishRecovery(p,original,record) {
  if(entry(p.base)){
    const saved=validateRecovery(p);
    check(JSON.stringify(saved)===JSON.stringify(record),invalidBackup);
    return;
  }
  folder(p.parent,true);
  const stage=fs.mkdtempSync(join(p.parent,'.preparing-'));
  const owned=id(entry(stage));
  try {
    writeNew(join(stage,backupName),original);
    for(const name of helpers)writeNew(join(stage,name),fs.readFileSync(join(dirname(self),name)));
    writeNew(join(stage,cmdName),restoreCommand(p,record));
    writeNew(join(stage,receiptName),JSON.stringify(record,null,2)+'\n');
    check(id(entry(stage))===owned&&!entry(p.base),invalidBackup);
    fs.renameSync(stage,p.base);
    check(JSON.stringify(validateRecovery(p))===JSON.stringify(record),invalidBackup);
  } finally {
    if(id(entry(stage))===owned) {
      // This stage contains only the known recovery payload. Never remove the
      // backup folder or another process's temporary files recursively.
      for(const name of [backupName,...helpers,cmdName,receiptName]){
        try{fs.unlinkSync(join(stage,name));}catch{}
      }
      try{fs.rmdirSync(stage);}catch{}
    }
  }
}

// PowerShell receives fixed source only. All paths and digests travel through
// process-local environment variables. Ignore the bundled CLI and package
// manager; they use Electron in Node mode and are not open GUI sessions.
const processCheck=String.raw`
$ErrorActionPreference='Stop'
function Test-DesktopOpen {
  $query=[System.Management.ManagementObjectSearcher]::new("SELECT ProcessId,ExecutablePath,CommandLine FROM Win32_Process WHERE Name='DeepSeek Harness.exe'")
  try {
    $items=$query.Get()
    foreach($item in $items){
      if($item.ProcessId -eq [int]$env:DPR_PID){continue}
      if(!$item.ExecutablePath){throw 'Cannot verify an active Desktop process.'}
      if($item.ExecutablePath -ine $env:DPR_EXE){continue}
      if($item.CommandLine -match '[\\/]dsh-desktop-host[\\/]lib[\\/]cli\.js("|$|\s)|[\\/]pnpm\.mjs("|$|\s)'){continue}
      return $true
    }
  }finally{if($items){$items.Dispose()};$query.Dispose()}
  return $false
}
$deadline=[DateTime]::UtcNow.AddSeconds([int]$env:DPR_WAIT)
while(Test-DesktopOpen) {
  if([DateTime]::UtcNow -ge $deadline){exit 41}
  [Threading.Thread]::Sleep(750)
}
`;
const exchangeScript=String.raw`
$active=$env:DPR_ACTIVE
$staged=$env:DPR_STAGED
$undo=$env:DPR_UNDO
foreach($file in @($active,$staged)){
  if(([IO.File]::GetAttributes($file) -band [IO.FileAttributes]::ReparsePoint) -ne 0){exit 42}
}
if((Get-DprDigest $active) -ine $env:DPR_BEFORE){exit 42}
if((Get-DprDigest $staged) -ine $env:DPR_AFTER){exit 42}
if([IO.File]::Exists($undo) -or [IO.Directory]::Exists($undo)){exit 42}
try{[IO.File]::Replace($staged,$active,$undo,$false)}
catch{exit 43}
`;
function verifyStopped(p,wait=0,swap=null) {
  const shell=join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
  const result=spawnSync(shell,['-NoProfile','-NoLogo','-NonInteractive','-Command',processCheck+(swap?shaFunction+exchangeScript:'')],{
    windowsHide:true,timeout:wait*1000+30000,stdio:'ignore',
    env:{...process.env,DPR_PID:String(process.pid),DPR_EXE:p.app,DPR_WAIT:String(wait),...swap}
  });
  check(result.status!==41,'原版 DSH 仍在运行。请保存文献并从应用菜单完全退出后重试。');
  check(result.status!==42,changed);
  check(result.status!==43,denied);
  check(result.status===0,'无法核对桌面进程或完成文件操作。请检查本机权限，或改用独立副本。');
}
function exchange(p,bytes,before,after) {
  const prefix=join(p.resources,'.paper-window-'+randomUUID());
  const stage=prefix+'.new',undo=prefix+'.undo';
  let stagedId,previousId;
  try {
    writeNew(stage,bytes);
    stagedId=id(fileInfo(stage));previousId=id(fileInfo(p.archive));
    check(digest(p.archive)===before && digest(stage)===after,changed);
    folder(p.resources);
    verifyStopped(p,0,{DPR_ACTIVE:p.archive,DPR_STAGED:stage,DPR_UNDO:undo,DPR_BEFORE:before,DPR_AFTER:after});
    check(digest(undo)===before && digest(p.archive)===after,'替换后的文件校验失败。');
    fs.unlinkSync(undo);
  } catch(error) {
    // ReplaceFile preserves the previous bytes under a unique sibling name.
    // Never restore over an intervening update or an unrecognized directory.
    if(entry(undo)) {
      try {
        folder(p.resources);
        check(id(fileInfo(undo))===previousId && digest(undo)===before,changed);
        const active=entry(p.archive);
        if(active)check(id(fileInfo(p.archive))===stagedId,changed);
        fs.renameSync(undo,p.archive);
        check(digest(p.archive)===before,changed);
      } catch {
        throw Error('校验异常且无法安全回退。请勿启动 DSH。已保留原件，请核对 '+undo+' 和 '+p.backupPath);
      }
      throw Error('文件替换未通过校验，已自动回退并核对原文件。');
    }
    throw error;
  } finally {
    try{if(stagedId && id(entry(stage))===stagedId)fs.unlinkSync(stage);}catch{}
  }
}

async function applyRepair(desktop,action) {
  const status=await inspectWindowRepair(desktop);
  const install=action==='install';
  if(status.state===(install?'installed':'original'))return status;
  check(status.state===(install?'original':'installed'),status.message);
  const p=chooseRecovery(paths(desktop),status.generation);
  verifyStopped(p);
  const lockPath=join(p.resources,'.paper-window-repair.lock');
  let lock;
  try {
    try{lock=fs.openSync(lockPath,'wx',0o600);}
    catch(err){if(err.code==='EEXIST')throw Error('另一次窗口操作尚未完成，请核对安装目录中的修复锁。');throw err;}
    fs.writeFileSync(lock,String(process.pid));
    const original=fs.readFileSync(install?p.archive:p.backupPath);
    check(hash(original)===status.originalHash,changed);
    const patched=buildArchive(original,{inPlace:true}),patchedHash=hash(patched);
    const record=receipt(p,status.originalHash,patchedHash);
    if(!install)check(status.archiveHash===patchedHash,changed);
    check(digest(p.archive)===status.archiveHash,changed);
    if(install)publishRecovery(p,original,record);
    const saved=validateRecovery(p);
    // Updated workbench scripts are allowed to restore an older version's
    // verified patch. Its original, executable and Node runtime must match.
    check(['root','originalHash','patchedHash','executableHash','nodeHash'].every(k=>saved[k]===record[k]),invalidBackup);
    const after=install?patchedHash:status.originalHash;
    exchange(p,install?patched:original,status.archiveHash,after);
    return {...status,state:install?'installed':'original',archiveHash:after,
      message:install?'已启用独立窗口。重新启动原版 DSH 即可使用。':'已还原并核对原版客户端，备份仍保留。'};
  } catch(e){throw Error(message(e));}
  finally {
    if(lock!==undefined){
      const owned=id(fs.fstatSync(lock,{bigint:true}));
      fs.closeSync(lock);
      try{if(id(entry(lockPath))===owned)fs.unlinkSync(lockPath);}catch{}
    }
  }
}
export const installWindowRepair=desktop=>applyRepair(desktop,'install');
export const restoreWindowRepair=desktop=>applyRepair(desktop,'restore');

async function cli() {
  const [action,desktop,flag,...extra]=process.argv.slice(2);
  check(['status','install','restore'].includes(action)&&desktop&&(!flag||flag==='--wait')&&!extra.length,'请通过工作台或配套的 Windows 命令文件启动。');
  const result=await inspectWindowRepair(desktop);
  if(action==='status'){process.stdout.write(JSON.stringify(result));return;}
  const install=action==='install';
  console.log('DSH 文献工作台 · '+(install?'原版就地启用独立窗口':'还原原版客户端')+'\n客户端  '+desktop);
  if(result.state===(install?'installed':'original')){console.log(result.message);return;}
  check(result.state===(install?'original':'installed'),result.message);
  console.log('原版完整备份  '+result.backupPath+'\n卸载插件后仍可使用  '+result.restoreCmd);
  console.log(install?'此项会修改原安装目录中的 resources\\app.asar。升级客户端前请先还原。也可取消并使用独立副本。':'只还原与备份匹配的就地安装。文献和工作台配置保持原样。');
  console.log('请保存文献并从应用菜单退出 DSH。工具不会关闭程序或请求管理员权限。');
  const rl=createInterface({input:process.stdin,output:process.stdout});
  let approved;
  try{approved=(await rl.question('确认继续？ [y/N] ')).trim().toLowerCase()==='y';}
  finally{rl.close();}
  if(!approved){console.log('已取消。');return;}
  if(flag==='--wait'){
    console.log('等待手动退出原版 DSH，最长 5 分钟…');
    verifyStopped(paths(desktop),300);
  }
  const done=await applyRepair(desktop,action);
  console.log(done.message+'\napp.asar SHA-256  '+done.archiveHash+'\n还原入口  '+done.restoreCmd);
}
if(process.argv[1]&&fs.existsSync(process.argv[1])&&fold(fs.realpathSync.native(process.argv[1]))===fold(fs.realpathSync.native(self))){
  cli().catch(error=>{console.error(message(error));process.exitCode=1;}).finally(async()=>{
    if(process.argv[2]!=='status'&&process.argv.includes('--wait')&&process.stdin.isTTY&&process.stdout.isTTY){
      const rl=createInterface({input:process.stdin,output:process.stdout});
      try{await rl.question('按回车关闭此窗口…');}finally{rl.close();}
    }
  });
}
