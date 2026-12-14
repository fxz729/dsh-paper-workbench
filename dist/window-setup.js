import { execFile } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { basename, dirname, join, relative, isAbsolute, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { ManageError } from './library-manage.js'
import { chooseDataDirectory } from './library-data-settings.js'

const desktop=dirname(process.execPath)
const node=join(desktop,'resources','runtime','primary-runtime','dependencies','node','bin','node.exe')
const helper=fileURLToPath(new URL('../desktop/prepare-companion.mjs',import.meta.url))
const repair=fileURLToPath(new URL('../desktop/window-repair.mjs',import.meta.url))
const execute=promisify(execFile)
function detect(){
    if(process.platform!=='win32'||process.arch!=='x64'||basename(process.execPath).toLowerCase()!=='deepseek harness.exe')return 'unsupported'
    if(!existsSync(node)||!existsSync(helper)||!process.env.LOCALAPPDATA)return 'unsupported'
    return existsSync(join(desktop,'PAPER-WINDOW-PREVIEW.txt'))?'active':'available'
}
function options(){
    // Plain Node reads the actual archive instead of Electron's virtual directory.
    const env={}
    for(const key of ['SystemRoot','WINDIR','LOCALAPPDATA','TEMP','TMP','USERPROFILE','APPDATA','HOMEDRIVE','HOMEPATH','ProgramFiles','ProgramFiles(x86)','ProgramData','ComSpec','SystemDrive','PATH'])
        if(process.env[key])env[key]=process.env[key]
    return {env,cwd:desktop,windowsHide:true,encoding:'utf8',timeout:300_000,maxBuffer:65536}
}
function inside(location,base){
    const path=relative(base,location)
    return !path||(!isAbsolute(path)&&path!=='..'&&!path.startsWith('..'+sep))
}
async function pickExecutable(){
    const ps=join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe')
    const script=[
        "$ErrorActionPreference='Stop'",
        '[Console]::OutputEncoding=[Text.Encoding]::UTF8',
        'Add-Type -AssemblyName System.Windows.Forms',
        '$picker=New-Object System.Windows.Forms.OpenFileDialog',
        '$picker.Title="选择 DSH 原版客户端（DeepSeek Harness.exe）"',
        '$picker.Filter="DeepSeek Harness|DeepSeek Harness.exe"',
        '$picker.CheckFileExists=$true',
        '$form=New-Object System.Windows.Forms.Form',
        '$form.TopMost=$true',
        'try{if($picker.ShowDialog($form) -eq [System.Windows.Forms.DialogResult]::OK){[Console]::Write($picker.FileName)}}finally{$picker.Dispose();$form.Dispose()}'
    ].join(';')
    const {stdout}=await execute(ps,['-NoProfile','-NonInteractive','-STA','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],options())
    const file=stdout.trim()
    if(!file)return ''
    if(!/^[a-z]:\\/i.test(file)||basename(file).toLowerCase()!=='deepseek harness.exe')fail('请选择本机原版 DeepSeek Harness.exe。')
    return dirname(file)
}
async function findDesktop(folder){
    const probe=fileURLToPath(new URL('../desktop/find-original.mjs',import.meta.url))
    const {stdout}=await execute(node,[probe,desktop,...(folder?[folder]:[])],options())
    return JSON.parse(stdout)
}
async function run(mode,parent,original){
    const {stdout}=await execute(node,[helper,mode,original,...(parent?[parent]:[])],options())
    return JSON.parse(stdout)
}
async function openRepair(action,original){
    // A detached, visible confirmation window must outlive the desktop host.
    // No path, executable or command line can be supplied by a request.
    const config=options()
    const ps=join(config.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe')
    Object.assign(config.env,{DPR_REPAIR:repair,DPR_DESKTOP:original,DPR_NODE:node,DPR_ACTION:action})
    const script=[
        "$ErrorActionPreference='Stop'",
        '$arguments = \'"{0}" {1} "{2}" --wait\' -f $env:DPR_REPAIR,$env:DPR_ACTION,$env:DPR_DESKTOP',
        'Start-Process -FilePath $env:DPR_NODE -ArgumentList $arguments -WorkingDirectory $env:DPR_DESKTOP -WindowStyle Normal'
    ].join(';')
    await execute(ps,['-NoProfile','-NonInteractive','-Command',script],config)
}
const fail=(message)=>{throw new ManageError('window-setup',409,message)}
export function windowSetup({state=detect(),invoke=run,choose=chooseDataDirectory,chooseClient=pickExecutable,discover=findDesktop,open=openRepair}={}){
    let status={state},parent='',operation=false,source=null,manual='',selectionId=randomUUID()
    const available=state!=='unsupported'
    const currentPath=state==='active'||state==='available'?process.execPath:''
    const snapshot=()=>({...status,active:state==='active',currentPath,selectionId,
        ...(available?{parent:parent||process.env.LOCALAPPDATA,custom:!!parent}:{}),
        ...(state==='active'&&!status.path?{path:currentPath}:{})})
    const unavailable=()=>({state:'failed',message:'未完成配置。请核对原版、可用空间及目录写入权限。当前客户端保持不变。'})
    async function identify(folder){
        const result=await discover(folder)
        if(source?.desktop!==result.desktop||source?.archiveHash!==result.archiveHash||source?.state!==result.state){
            selectionId=randomUUID()
            if(status.state!=='running')status={state}
        }
        source=result
        return {state:source.state,message:source.message,source:source.source,desktop:source.desktop,
            restoreCmd:source.restoreCmd,backupPath:source.backupPath,selectionId}
    }
    function start(shortcut){
        if(status.state==='ready')return snapshot()
        if(!['original','compatible'].includes(source?.state)||!source.desktop)fail('请先选择并校验支持的原版客户端。')
        status={state:'running',startedAt:Date.now()}
        invoke(shortcut?'create-shortcut':'create',parent,source.desktop).then(result=>{
            status=result?.state==='ready'||result?.state==='failed'?result:unavailable()
        }).catch(()=>{status=unavailable()})
        return snapshot()
    }
    async function command(body){
        const {op,...params}=body
        if(!available)fail('当前环境不支持 Windows 独立窗口。')
        const changes=['install','restore','create'].includes(op)
        const allowed=changes?['confirmed','selectionId',...(op==='create'?['shortcut']:[])]:[]
        if(Object.keys(params).some(k=>!allowed.includes(k))||
          (params.shortcut!==undefined&&typeof params.shortcut!=='boolean'))fail('请通过系统对话框选择客户端和位置。')
        if(changes&&(params.confirmed!==true||!source||params.selectionId!==selectionId))
            fail('客户端或位置已变更，请重新检查后再确认。')
        if(op==='folder'||op==='current-folder'){
            const target=op==='current-folder'?currentPath:status.path
            if(!target||!existsSync(target))fail('未找到程序，请重新检查安装目录。')
            await execute(join(process.env.SystemRoot,'explorer.exe'),[dirname(target)],{windowsHide:false,timeout:12000}).catch(e=>{
                if(e.code!==1)fail('无法打开文件夹，请复制启动路径。')
            })
            return snapshot()
        }
        if(status.state==='running'||operation)fail('正在检查或配置窗口，请稍后再试。')
        operation=true
        try{
            if(op==='choose'||op==='reset'){
                const next=op==='choose'?await choose(true):''
                if(!next&&op==='choose')return snapshot()
                const location=next?realpathSync(next):''
                if(location&&inside(location,desktop))fail('请选择当前客户端目录以外的存放位置。')
                parent=location
                selectionId=randomUUID()
                status={state}
                return snapshot()
            }
            if(op==='inspect'||op==='source-choose'||op==='auto'){
                const next=op==='source-choose'?await chooseClient():op==='auto'?'':manual
                if(!next&&op==='source-choose')return {cancelled:true}
                manual=next
                if(op!=='inspect'){selectionId=randomUUID();status={state};source=null}
                return await identify(manual)
            }
            if(op==='create'){
                if(source.state==='compatible'){
                    const verify=await discover(source.desktop)
                    if(verify.state!==source.state||verify.desktop!==source.desktop||verify.archiveHash!==source.archiveHash)
                        fail('客户端已变化，请重新检测后再创建副本。')
                }
                return start(params.shortcut===true)
            }
            if(op==='install'||op==='restore'){
                if(!source.desktop||source.state!==(op==='install'?'original':'installed'))fail('当前状态不适合该操作，请重新检查原版。')
                const verify=await discover(source.desktop)
                if(verify.state!==source.state||verify.desktop!==source.desktop||verify.archiveHash!==source.archiveHash)
                    fail('安装状态已变化，请重新检查，勿覆盖其他版本。')
                await open(op,source.desktop)
                return {opened:true}
            }
            fail('请确认要执行的窗口配置操作。')
        }catch(error){
            if(error instanceof ManageError)throw error
            if(op==='choose'||op==='source-choose')fail('未能打开文件选择器，请检查本机访问权限。')
            if(op==='install'||op==='restore')fail('未能打开维护窗口，请从完整工具包操作。')
            fail('未能检测原版客户端，请重试或手动选择原版程序。')
        }finally{operation=false}
    }
    return {snapshot,command}
}
