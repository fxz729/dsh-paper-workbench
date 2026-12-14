// Read-only discovery, launched by the current Desktop's bundled Node runtime.
// A path in a text file or in an uninstall record is a hint, never a command.
import fs from 'node:fs';
import cp from 'node:child_process';
import {basename,dirname,join,parse,resolve,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {inspectWindowRepair} from './window-repair.mjs';

const program='DeepSeek Harness.exe';
const originFile='Paper-Workbench-Original.txt';
const previewFile='PAPER-WINDOW-PREVIEW.txt';
const product='DeepSeek Harness';
const uninstall='Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall';
const key=s=>s.toLowerCase();
const empty=(state,message)=>({state,desktop:'',message});
const missing=()=>empty('missing','未找到支持的 DSH 原版。请选择包含 DeepSeek Harness.exe 和 resources 的原版安装目录。');
const localPath=path=>typeof path==='string'&&/^[a-z]:[\\/]/i.test(path)&&
  !/[<>:"|?*\0-\x1f]/.test(path.slice(2))&&!path.split(/[\\/]/).includes('..');
const entry=path=>fs.lstatSync(path,{throwIfNoEntry:false});

function directory(input) {
  if(!localPath(input))throw Error('请选择本机原版安装目录。');
  const full=resolve(input);
  let parent=parse(full).root;
  if(parent===full)throw Error('请选择 DSH 安装文件夹。');
  for(const part of full.slice(parent.length).split(sep)) {
    parent=join(parent,part);
    const st=entry(parent);
    if(!st)return '';
    if(st.isSymbolicLink()||!st.isDirectory())throw Error('请选择实际的本机文件夹，不能使用链接。');
  }
  const canonical=fs.realpathSync.native(full);
  if(key(canonical)!==key(full))throw Error('请勿使用重定向目录。');
  return canonical;
}
function hintPath(value) {
  if(typeof value!=='string')return '';
  const path=value.trim().replace(/^"([^"]+)"$/,'$1');
  if(!localPath(path))return '';
  return key(basename(path))===key(program)?dirname(path):path;
}
function readOrigin(active) {
  const path=join(active,originFile);
  const st=entry(path);
  if(!st?.isFile()||st.isSymbolicLink()||st.nlink!==1||st.size>32768)return '';
  const fd=fs.openSync(path,'r');
  try {
    const opened=fs.fstatSync(fd);
    if(st.ino!==opened.ino||st.dev!==opened.dev||st.size!==opened.size)return '';
    const bytes=Buffer.alloc(st.size+1);
    if(fs.readSync(fd,bytes)!==st.size)return '';
    return hintPath(bytes.subarray(0,st.size).toString('utf8'));
  }finally{fs.closeSync(fd);}
}

// reg.exe is always resolved in System32, with fixed query verbs and no shell.
// Its redirected output can be UTF-8, UTF-16 or the local Windows code page.
function query(args) {
  const root=process.env.SystemRoot||process.env.WINDIR;
  if(!localPath(root))return Promise.resolve(Buffer.alloc(0));
  const system=join(root,'System32');
  return new Promise(resolveQuery=>{
    cp.execFile(join(system,'reg.exe'),['query',...args],{
      cwd:system,windowsHide:true,shell:false,encoding:'buffer',timeout:3500,maxBuffer:512*1024,
    },(error,bytes)=>resolveQuery(error?Buffer.alloc(0):bytes));
  });
}
async function registeredLocations() {
  let encoding;
  async function decode(bytes){
    if(bytes[0]===0xff&&bytes[1]===0xfe || bytes[1]===0)return bytes.toString('utf16le').replace(/^\uFEFF/,'');
    try{return new TextDecoder('utf-8',{fatal:true}).decode(bytes);}
    catch{
      encoding??=query(['HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage','/v','OEMCP'])
        .then(value=>({'936':'gb18030','950':'big5','932':'shift_jis','949':'euc-kr','1252':'windows-1252'})[
          value.toString('ascii').match(/OEMCP\s+REG_SZ\s+(\d+)/i)?.[1]]);
      const name=await encoding;
      if(!name)return '';
      try{return new TextDecoder(name,{fatal:true}).decode(bytes);}catch{return '';}
    }
  }
  const expand=s=>s?.replace(/%(ProgramFiles|ProgramFiles\(x86\)|ProgramW6432|LOCALAPPDATA|USERPROFILE|SystemDrive)%/gi,
    (raw,name)=>process.env[name]||raw);
  const readKey=async (path,view)=>{
    const record=Object.create(null);
    for(const line of (await decode(await query([path,view]))).split(/\r?\n/)){
      const field=line.match(/^\s+(DisplayName|InstallLocation|DisplayIcon|UninstallString)\s+REG_(?:SZ|EXPAND_SZ)\s+(.+?)\s*$/i);
      if(field)record[key(field[1])]=expand(field[2]);
    }
    if(key(record.displayname||'')!==key(product))return [];
    const candidates=[hintPath(record.installlocation)];
    const icon=record.displayicon?.replace(/,\s*-?\d+\s*$/,'').replace(/^"([^"]+)"$/,'$1');
    if(icon&&key(basename(icon))===key(program))candidates.push(hintPath(icon));
    const remover=record.uninstallstring?.match(/^"([^"]+\\Uninstall DeepSeek Harness\.exe)"(?:\s|$)/i);
    if(remover&&localPath(remover[1]))candidates.push(dirname(remover[1]));
    return candidates.filter(Boolean);
  };
  const scan=async (hive,view)=>{
    const path=hive+'\\'+uninstall;
    const result=await decode(await query([path,'/s','/d','/f',product,'/e',view]));
    const keys=new Set();
    for(const line of result.split(/\r?\n/)) {
      if(!key(line).startsWith(key(path+'\\')))continue;
      const item=line.slice(path.length+1);
      if(item.length>0&&item.length<256&&!/[\\/"\0-\x1f]/.test(item))keys.add(line);
    }
    return (await Promise.all([...keys].slice(0,12).map(k=>readKey(k,view)))).flat();
  };
  const result=await Promise.allSettled(['HKEY_CURRENT_USER','HKEY_LOCAL_MACHINE'].flatMap(hive=>
    ['/reg:64','/reg:32'].map(view=>scan(hive,view))));
  return result.flatMap(row=>row.status==='fulfilled'?row.value:[]);
}
function commonLocations(){
  const {LOCALAPPDATA,ProgramFiles,ProgramW6432}=process.env;
  const parents=[LOCALAPPDATA,LOCALAPPDATA&&join(LOCALAPPDATA,'Programs'),ProgramFiles,ProgramW6432,process.env['ProgramFiles(x86)']];
  return parents.filter(localPath).flatMap(root=>[join(root,product),join(root,'deepseek-harness')]);
}

export async function findOriginal(activeDesktop,explicitFolder='') {
  if(process.platform!=='win32'||process.arch!=='x64'||process.versions.electron)
    return empty('unsupported','请使用 Windows x64 版 DSH 自带的 Node 运行此工具。');
  const seen=new Set();
  const inspect=async (input,source)=>{
    let desktop;
    try{desktop=directory(input);}
    catch(e){return empty('unsupported',e.code?'无法访问候选目录，请手动选择原版安装位置。':e.message);}
    if(!desktop)return missing();
    if(seen.has(key(desktop)))return null;
    seen.add(key(desktop));
    try {
      if(entry(join(desktop,previewFile))||entry(join(desktop,originFile)))
        return empty('unsupported','所选目录是独立窗口副本，请选择原版安装目录。');
      const info=await inspectWindowRepair(desktop);
      if(info.state==='original'||info.state==='installed')return {...info,source,desktop};
      // Only probe the current application or one explicitly selected by the user.
      if(['active','manual'].includes(source)&&info.archiveHash&&['unsupported','changed'].includes(info.state)){
        try {
          const {buildArchive}=await import('./create-preview.mjs');
          buildArchive(fs.readFileSync(join(desktop,'resources','app.asar')));
          return {state:'compatible',desktop,source,archiveHash:info.archiveHash,
            message:'窗口接口匹配，尚未实机验证。仅允许从可信的官方安装创建独立副本，保留原版。'};
        }catch{ /* incompatible or damaged */ }
      }
      return {...info,state:'unsupported',repairState:info.state,desktop:''};
    }catch{return empty('unsupported','无法校验原版，请核对文件和读取权限。');}
  };
  // An explicit user choice must never silently fall back to a different app.
  if(explicitFolder!=='')return inspect(explicitFolder,'manual');

  let failure;
  const activePath=hintPath(activeDesktop);
  let active;
  try{if(activePath)active=directory(activePath);}catch{}
  if(active) {
    try {
      const companion=entry(join(active,previewFile))||entry(join(active,originFile));
      const hint=companion?readOrigin(active):active;
      if(hint) {
        const verified=await inspect(hint,companion?'marker':'active');
        if(verified?.desktop)return verified;
        if(verified?.state==='unsupported')failure=verified;
      }
    } catch { /* Old or unreadable markers do not disable local discovery. */ }
  }
  const registry=await registeredLocations().catch(()=>[]);
  let found;
  const candidates=[...registry.map(path=>[path,'registry']),...commonLocations().map(path=>[path,'standard'])];
  for(const [input,source] of candidates){
    const verified=await inspect(input,source);
    if(verified?.desktop) {
      if(found)return empty('ambiguous','检测到多份支持的 DSH 原版。请手动选择本次要使用的原版安装目录。');
      found=verified;
    } else if(verified?.state==='unsupported')failure??=verified;
  }
  return found||failure||missing();
}

if(process.argv[1]&&fs.existsSync(process.argv[1])&&
   key(fs.realpathSync.native(process.argv[1]))===key(fs.realpathSync.native(fileURLToPath(import.meta.url)))){
  const [active,manual,...extra]=process.argv.slice(2);
  const result=!active||extra.length?missing():await findOriginal(active,manual)
    .catch(()=>empty('unsupported','原版检测未完成，请手动选择原版安装目录。'));
  process.stdout.write(JSON.stringify(result));
}
