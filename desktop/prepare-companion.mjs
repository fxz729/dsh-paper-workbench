// Invoked with a fixed operation and the hosting installation directory only.
import fs from 'node:fs'
import {basename,dirname,isAbsolute,join,resolve} from 'node:path'
import {createHash} from 'node:crypto'
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {prepare} from './create-preview.mjs'

const fileName='DeepSeek Harness.exe'
const hash=file=>createHash('sha256').update(fs.readFileSync(file)).digest('hex')
const regular=file=>{
  const st=fs.lstatSync(file,{throwIfNoEntry:false})
  return st?.isFile()&&!st.isSymbolicLink()
}
function linkOnDesktop(program,version){
  const shell=join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe')
  // Do not interpolate paths into the command, replace a user's shortcut or
  // start a second copy of an application that owns the same desktop profile.
  const code=[
    "$ErrorActionPreference='Stop'",
    "$dir=[Environment]::GetFolderPath('DesktopDirectory')",
    "$shell=New-Object -ComObject WScript.Shell",
    "$base='DSH Paper Workbench '+$env:DPR_BUILD",
    "for($i=1;$i -le 100;$i++) {",
    "  $name=if($i -eq 1){$base}else{$base+' ('+$i+')'}",
    "  $file=Join-Path $dir ($name+'.lnk')",
    "  $link=$shell.CreateShortcut($file)",
    "  if(!(Test-Path -LiteralPath $file)){break}",
    "  if($link.TargetPath -eq $env:DPR_TARGET){[Console]::Write($name);exit 0}",
    "}",
    "if($i -gt 100){exit 2}",
    "$link.TargetPath=$env:DPR_TARGET",
    "$link.WorkingDirectory=Split-Path -LiteralPath $env:DPR_TARGET",
    "$link.Save()",
    "if(!(Test-Path -LiteralPath $file)){exit 3}",
    "[Console]::Write($name)"
  ].join('\n')
  const result=spawnSync(shell,['-NoLogo','-NoProfile','-NonInteractive','-Command',code],{
    env:{...process.env,DPR_TARGET:program,DPR_BUILD:version},windowsHide:true,timeout:15000,encoding:'utf8'
  })
  return result.status===0?result.stdout.trim():''
}
function create(){
  const [mode,input,parent]=process.argv.slice(2)
  if(!['create','create-shortcut'].includes(mode)||process.platform!=='win32'||process.arch!=='x64'||
    !input||!isAbsolute(input)||!process.env.LOCALAPPDATA||!isAbsolute(process.env.LOCALAPPDATA))throw Error()
  const src=fs.realpathSync(input),base=fs.realpathSync(parent||process.env.LOCALAPPDATA)
  if(!fs.statSync(base).isDirectory()||base.toLowerCase()===src.toLowerCase()||base.toLowerCase().startsWith(src.toLowerCase()+'\\'))throw Error()
  if(!/^[A-Za-z]:\\/.test(base)||!regular(join(src,fileName))||!regular(join(src,'resources','app.asar')))throw Error()
  const version=JSON.parse(fs.readFileSync(new URL('../package.json',import.meta.url),'utf8')).version
  if(!/^\d+\.\d+\.\d+$/.test(version))throw Error()
  const root=join(base,'DSH Paper Window '+version)
  let expected
  try{expected=prepare(src,root,true)}
  catch{return {state:'failed',message:'当前客户端与已验证的 Windows x64 原版不匹配。请继续使用专注阅读，勿强制安装。'}}
  let dest=root,reused=false
  for(let n=2;fs.lstatSync(dest,{throwIfNoEntry:false});n++){
    if(n>100)throw Error()
    const marker=join(dest,'PAPER-WINDOW-PREVIEW.txt'),archive=join(dest,'resources','app.asar')
    if(fs.lstatSync(dest).isDirectory()&&regular(marker)&&fs.statSync(marker).size<4096&&
        fs.readFileSync(marker,'utf8').trim().endsWith(expected)&&regular(archive)&&regular(join(dest,fileName))&&
        hash(archive)===expected && hash(join(dest,fileName))===hash(join(src,fileName))){
      reused=true;break
    }
    dest=root+' ('+n+')'
  }
  if(!reused){
    const disk=fs.statfsSync(base)
    if(disk.bavail*disk.bsize<2*1024**3)return {state:'failed',message:'本机应用盘剩余空间不足 2 GB，未创建副本。'}
    const owned=fs.mkdtempSync(join(base,'DSH-Window-build-'))
    const stage=join(owned,'app')
    try{
      if(prepare(src,stage)!==expected||hash(join(stage,fileName))!==hash(join(src,fileName)))throw Error()
      if(fs.lstatSync(dest,{throwIfNoEntry:false}))throw Error()
      fs.renameSync(stage,dest)
    }finally{
      if(dirname(owned)===base&&basename(owned).startsWith('DSH-Window-build-')){
        try{fs.rmSync(owned,{recursive:true,force:true,maxRetries:2})}catch{}
      }
    }
  }
  const path=join(dest,fileName)
  if(!reused){
    fs.writeFileSync(join(dest,'Paper-Workbench-Original.txt'),join(src,fileName)+'\r\n',{flag:'wx'})
  }
  let shortcutName=''
  if(mode==='create-shortcut'){try{shortcutName=linkOnDesktop(path,version)}catch{}}
  return {state:'ready',path,reused,shortcut:mode==='create-shortcut'?!!shortcutName:null,shortcutName,version}
}
if(process.argv[1]&&fs.realpathSync(resolve(process.argv[1])).toLowerCase()===fileURLToPath(import.meta.url).toLowerCase()){
  try{process.stdout.write(JSON.stringify(create()))}
  catch{process.stdout.write(JSON.stringify({state:'failed',message:'复制或校验未完成。请检查安装目录和磁盘空间，原版未更改。'}))}
}
