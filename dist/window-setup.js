import { execFile } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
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
    if(existsSync(join(desktop,'PAPER-WINDOW-PREVIEW.txt')))return 'active'
    return existsSync(node)&&existsSync(helper)&&process.env.LOCALAPPDATA?'available':'unsupported'
}
function options(){
    // Plain Node reads the actual archive instead of Electron's virtual directory.
    const env={}
    for(const key of ['SystemRoot','WINDIR','LOCALAPPDATA','TEMP','TMP','USERPROFILE','APPDATA','HOMEDRIVE','HOMEPATH','ProgramFiles','ProgramFiles(x86)','ProgramData','ComSpec','SystemDrive','PATH'])
        if(process.env[key])env[key]=process.env[key]
    return {env,cwd:desktop,windowsHide:true,encoding:'utf8',timeout:300_000,maxBuffer:65536}
}
async function run(mode,parent){
    const args=mode==='status'?[repair,'status',desktop]:[helper,mode,desktop,...(parent?[parent]:[])]
    const {stdout}=await execute(node,args,options())
    return JSON.parse(stdout)
}
async function openRepair(action){
    // A detached, visible confirmation window must outlive the desktop host.
    // No path, executable or command line can be supplied by a request.
    const config=options()
    const ps=join(config.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe')
    Object.assign(config.env,{DPR_REPAIR:repair,DPR_DESKTOP:desktop,DPR_NODE:node,DPR_ACTION:action})
    const script=[
        "$ErrorActionPreference='Stop'",
        '$arguments = \'"{0}" {1} "{2}" --wait\' -f $env:DPR_REPAIR,$env:DPR_ACTION,$env:DPR_DESKTOP',
        'Start-Process -FilePath $env:DPR_NODE -ArgumentList $arguments -WorkingDirectory $env:DPR_DESKTOP -WindowStyle Normal'
    ].join(';')
    await execute(ps,['-NoProfile','-NonInteractive','-Command',script],config)
}
const fail=(message)=>{throw new ManageError('window-setup',409,message)}
export function windowSetup({state=detect(),invoke=run,choose=chooseDataDirectory,open=openRepair}={}){
    let status={state},parent='',picking=false,inspection,opening=false
    const unavailable=()=>({state:'failed',message:'未完成配置。请核对原版、可用空间及目录写入权限，或使用完整包中的窗口工具。'})
    function start(body){
        if(!body||body.confirmed!==true||Object.keys(body).some(key=>!['confirmed','shortcut'].includes(key))||
           (body.shortcut!==undefined&&typeof body.shortcut!=='boolean'))
            throw new ManageError('window-confirm',400,'请在工作台中确认独立窗口配置。')
        if(state!=='available'||picking)fail('请从原版 Windows x64 桌面客户端配置。')
        if(status.state==='running'||status.state==='ready')return status
        status={state:'running',startedAt:Date.now()}
        invoke(body.shortcut===true?'create-shortcut':'create',parent).then(result=>{
            status=result?.state==='ready'||result?.state==='failed'?result:unavailable()
        }).catch(()=>{status=unavailable()})
        return status
    }
    const snapshot=()=>({...status,...(state==='available'?{parent:parent||process.env.LOCALAPPDATA,custom:!!parent}:{}),
        ...(state==='active'?{path:process.execPath}:{})})
    async function command(body){
        const {op,...params}=body
        if(op==='create')return start(params)
        if(state==='unsupported')fail('当前环境不支持 Windows 独立窗口。')
        if(op==='folder'){
            const target=state==='active'?process.execPath:status.path
            if(!target||!existsSync(target))fail('未找到副本，请重新检查安装目录。')
            await execute(join(process.env.SystemRoot,'explorer.exe'),[dirname(target)],{windowsHide:false,timeout:12000}).catch(e=>{
                if(e.code!==1)fail('无法打开文件夹，请复制启动路径。')
            })
            return snapshot()
        }
        if(state!=='available'||status.state==='running'||opening||picking)fail('当前正在配置或已是独立副本。')
        if(op==='choose'||op==='reset'){
            picking=true
            try{
                const next=op==='choose'?await choose(true):''
                if(!next&&op==='choose')return snapshot()
                parent=next?realpathSync(next):''
                status={state:'available'}
                return snapshot()
            }catch{fail('无法选取文件夹，请检查可用空间和写入权限。')}
            finally{picking=false}
        }
        if(op==='inspect'){
            inspection??=invoke('status').finally(()=>{inspection=null})
            const info=await inspection.catch(()=>fail('无法检查原版，请用完整工具包核对客户端版本。'))
            return {state:info.state,message:info.message,restoreCmd:info.restoreCmd,backupPath:info.backupPath,desktop}
        }
        if((op==='install'||op==='restore')&&params.confirmed===true){
            opening=true
            try{
                const info=await invoke('status')
                if(info.state!==(op==='install'?'original':'installed'))fail('安装状态已变化，请重新检查，勿覆盖其他版本。')
                await open(op)
                return {opened:true}
            }catch(error){
                if(error instanceof ManageError)throw error
                fail('未能打开本机确认窗口，请从完整工具包操作。')
            }finally{opening=false}
        }
        fail('请确认要执行的窗口配置操作。')
    }
    return {snapshot,start,command}
}
