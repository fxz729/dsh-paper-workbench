// This file ships with the Windows kit, one level below the verified plugin archive.
// Use the Desktop CLI bundled with the user's installation. Never edit its profile by hand.
import fs from 'node:fs';
import os from 'node:os';
import {join,resolve,dirname} from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {spawnSync} from 'node:child_process';
import {createInterface} from 'node:readline/promises';
import {prepare} from './create-preview.mjs';

const kit=fileURLToPath(new URL('../',import.meta.url));
const read=file=>JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));
const sha=file=>createHash('sha256').update(fs.readFileSync(file)).digest('hex');
function check(ok,message){if(!ok)throw Error(message);}
async function confirm(message){
  const prompt=createInterface({input:process.stdin,output:process.stdout});
  try{return (await prompt.question(message+' [y/N] ')).trim().toLowerCase()==='y';}
  finally{prompt.close();}
}
async function main(){
  const [action,desktop]=process.argv.slice(2);
  check(process.platform==='win32'&&desktop,'仅支持 Windows。请先安装并运行一次 DeepSeek Harness Desktop。');
  const dshCli=join(desktop,'resources','runtime','cli','bin','dsh.cmd');
  check(fs.existsSync(dshCli),'找不到 Desktop 的 dsh.cmd。请把原版安装文件夹拖到相应的命令文件上。');
  const home=resolve(process.env.DSH_HOME||join(os.homedir(),'.dsh'));
  const profile=join(home,'profiles','desktop');
  const plugin=join(profile,'node_modules','@fxz729','dsh-paper-workbench');
  const manifest=read(join(kit,'release-manifest.json'));
  const filename='fxz729-dsh-paper-workbench-'+manifest.version+'.tgz';
  check(manifest.name==='@fxz729/dsh-paper-workbench'&&/^\d+\.\d+\.\d+$/.test(manifest.version)&&filename===manifest.filename,'请重新下载完整的安装包。');
  const tar=join(kit,filename);
  check(sha(tar)===manifest.sha256,'安装包校验失败。请从 GitHub Release 重新下载并检查 SHA256SUMS。');
  const installed=()=>fs.existsSync(join(plugin,'package.json'))&&read(join(plugin,'package.json')).version===manifest.version;
  console.log('DSH 文献工作台 '+manifest.version+'\n桌面版  '+desktop+'\n配置目录  '+profile);
  check(fs.existsSync(join(profile,'package.json')),'请先启动一次 DSH Desktop，等主界面完全打开，再从应用菜单退出。');
  if(action==='install'){
    const spec=read(join(profile,'package.json'));
    check(!spec.dependencies?.['@ggboy123/dsh-paper-reader'],'请先在 DSH 移除上游论文插件，保留文献数据，避免路由冲突。');
    console.log('安装会使用 DSH 官方桌面命令，首次可能从 npm 下载依赖。请先从应用菜单退出 DSH，旧用户请先备份文献和配置。');
    const dest=join(home,'packages','paper-workbench',filename);
    if(fs.existsSync(dest))check(sha(dest)===manifest.sha256,'同名包的校验和不一致，未覆盖。请检查本地安装目录。');
    if(!await confirm('确认安装或更新文献工作台？'))return;
    fs.mkdirSync(dirname(dest),{recursive:true});
    if(!fs.existsSync(dest))fs.copyFileSync(tar,dest,fs.constants.COPYFILE_EXCL);
    check(sha(dest)===manifest.sha256,'复制后的安装包校验失败。');
    const shell=join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
    const run=spawnSync(shell,['-NoLogo','-NonInteractive','-Command',
      '& $env:DPR_INSTALL_CLI plugin --profile desktop add $env:DPR_INSTALL_PACKAGE --ignore-scripts; exit $LASTEXITCODE'],
      {stdio:'inherit',env:{...process.env,DPR_INSTALL_CLI:dshCli,DPR_INSTALL_PACKAGE:'file:'+dest.replaceAll('\\','/')}});
    check(run.status===0,'DSH 安装命令未成功。请检查桌面版是否退出、网络、依赖和安装权限。');
    check(installed(),'版本核对失败。请检查 desktop 配置位置。');
    for(const rel of ['dist/host.js','dist/zotero.js','lib/client.js','reader/index.html','reader/zotero.html','reader/vendor/ink-overlay.js']){
      check(fs.statSync(join(plugin,rel)).size>0,'缺少插件文件 '+rel);
    }
    console.log('安装完成。重新启动 DSH，在插件页确认启用，点击文献工作台。\n已保留安装包 '+dest);
    return;
  }
  check(installed(),'请先运行同一解压目录内的 Install.cmd。');
  if(action==='window'){
    const out=join(process.env.LOCALAPPDATA,'DSH Paper Window '+manifest.version);
    console.log('可选功能。只为匹配的 Windows x64 原版创建非官方独立副本。占用约 1.5 GB。请勿同时运行两个 DSH。');
    prepare(desktop,out,true);
    if(!await confirm('确认创建副本到 '+out+'？'))return;
    const hash=prepare(desktop,out);
    console.log('副本已生成，原程序保持不变。请启动\n'+join(out,'DeepSeek Harness.exe')+'\nSHA-256 '+hash);return;
  }
  if(action==='pdf'){
    const defaultDir=resolve(process.env.DSH_PAPER_READER_DATA||join(os.homedir(),'.dsh-paper-reader','data'));
    const prompt=createInterface({input:process.stdin,output:process.stdout});
    let dir;
    try{
      console.log('请核对工作台设置 → 数据与存储中的文献目录。默认目录为 '+defaultDir);
      const choice=(await prompt.question('使用默认目录请按回车，使用其他目录请粘贴绝对路径后回车。')).trim().replace(/^"|"$/g,'');
      dir=resolve(choice||defaultDir);
    }finally{prompt.close();}
    check(fs.existsSync(join(dir,'.dpr-paper-catalog.json')),'请先打开文献工作台初始化文献库，再指定正确的数据目录。');
    const root=join(dirname(dir),'.venv-pdf2zh','Scripts');
    const bin=join(root,'babeldoc.exe');
    console.log('将按需下载 uv、Python、BabelDOC 及其依赖。环境放在文献目录同级的 .venv-pdf2zh 中。不会提交文献或创建翻译任务。');
    if(!await confirm('确认检查或准备 PDF 引擎？'))return;
    const {ensureBabeldoc}=await import(pathToFileURL(join(plugin,'dist','babeldoc-install.js')).href);
    await ensureBabeldoc(dir,home,async()=>fs.existsSync(bin)?bin:null,phase=>console.log(phase));
    const result=spawnSync(join(root,'python.exe'),['-I','-c','import pymupdf; print(pymupdf.__version__)'],{encoding:'utf8',timeout:30000});
    check(result.status===0,'无法加载 PyMuPDF，请检查 Python 环境或网络。');
    console.log('PDF 批注引擎已就绪。PyMuPDF '+result.stdout.trim()+'。重启 DSH 即可使用，翻译另需配置服务。');return;
  }
  throw Error('请使用解压目录中的命令文件。');
}
main().catch(e=>{console.error(e.message);process.exitCode=1;});
