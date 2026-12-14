// This file ships with the Windows kit, one level below the verified plugin archive.
// Use the Desktop CLI bundled with the user's installation. Never edit its profile by hand.
import fs from 'node:fs';
import os from 'node:os';
import {join,resolve,dirname} from 'node:path';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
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
// Desktop uses pnpm links. Resolve dependencies from the physical package,
// just as Node does on load. Do not execute the plugin during this check.
function verifyInstalled(plugin,manifest){
  const pkg=join(plugin,'package.json');
  check(fs.existsSync(pkg),'没有找到工作台。请先使用同一解压目录中的 Install.cmd。');
  const installed=read(pkg);
  check(installed.name===manifest.name && installed.version===manifest.version,
    '当前桌面配置中的插件版本与工具包不同，请用同一版本的 Install.cmd 安装后再试。');
  const required=['dist/index.js','dist/host.js','dist/library-location.js','lib/client.js','reader/index.html','reader/batch.html','reader/zotero.html','reader/vendor/pdf-selection.js','reader/vendor/reader-toolbar.js','runtime/pdf-annotations.py','desktop/find-original.mjs','desktop/prepare-companion.mjs','desktop/create-preview.mjs','desktop/window-repair.mjs','desktop/window-bridge.js','cordis.patch.yml'];
  const files=manifest.files;
  check(Array.isArray(files)&&required.every(file=>files.includes(file)),'发行清单缺少运行文件，请重新下载完整 ZIP。');
  for(const file of files){
    check(typeof file==='string'&&!file.includes('\\')&&!file.includes(':')&&!file.split('/').some(v=>!v||v==='..'||v==='.'),'发行清单路径异常，请重新下载完整 ZIP。');
    const stat=fs.statSync(join(plugin,file),{throwIfNoEntry:false});
    check(stat?.isFile()&&stat.size>0,'找不到完整的插件文件 '+file+'，请重新安装。');
  }
  const require=createRequire(fs.realpathSync(pkg));
  // Desktop can supply peer dependencies such as @deepseek-ai/dsh-tools
  // from its own runtime. Only the three package dependencies must resolve here.
  for(const name of ['@typesafe-ai/sdk','pdfjs-dist/build/pdf.mjs','undici']){
    try{require.resolve(name);}catch{throw Error('缺少依赖 '+name+'，请确认可以访问 npm，然后重新运行 Install.cmd。');}
  }
  console.log('已核对插件版本、'+files.length+' 个文件和主要依赖的安装位置。');
}

async function main(){
  const [action,desktop]=process.argv.slice(2);
  check(process.platform==='win32'&&desktop,'仅支持 Windows。请先安装并运行一次 DeepSeek Harness Desktop。');
  const dshCli=join(desktop,'resources','runtime','cli','bin','dsh.cmd');
  check(fs.existsSync(dshCli),'找不到 Desktop 的 dsh.cmd。请把原版安装文件夹拖到相应的命令文件上。');
  const [major,minor]=process.versions.node.split('.').map(Number);
  check(major>24||major===24&&minor>=9,'客户端内置 Node 版本过低，请使用包含 Node 24.9 或更高版本的兼容 DSH。');
  const home=resolve(process.env.DSH_HOME?.trim()||join(os.homedir(),'.dsh'));
  const profile=join(home,'profiles','desktop');
  const plugin=join(profile,'node_modules','@fxz729','dsh-paper-workbench');
  const manifestFile=join(kit,'release-manifest.json');
  check(fs.existsSync(manifestFile),'找不到发行清单，请完整解压 Windows ZIP 并保留 tools 子目录。');
  const manifest=read(manifestFile);
  const filename='fxz729-dsh-paper-workbench-'+manifest.version+'.tgz';
  check(manifest.name==='@fxz729/dsh-paper-workbench'&&/^\d+\.\d+\.\d+$/.test(manifest.version)&&filename===manifest.filename,'请重新下载完整的安装包。');
  const tar=join(kit,filename);
  check(fs.existsSync(tar)&&sha(tar)===manifest.sha256,'安装包校验失败。请从 GitHub Release 重新下载并检查 SHA256SUMS。');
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
    verifyInstalled(plugin,manifest);
    console.log('安装完成。重新启动 DSH，在插件页确认启用，点击文献工作台。\n已保留安装包 '+dest);
    return;
  }
  verifyInstalled(plugin,manifest);
  if(action==='window'){
    check(process.arch==='x64'&&process.env.LOCALAPPDATA,'独立窗口需要 Windows x64 和可用的本地应用目录。');
    const base=join(process.env.LOCALAPPDATA,'DSH Paper Window '+manifest.version);
    console.log('请只使用可信的 Windows x64 官方原版。后续 0.3 版仅检查接口，未逐版实测。请先从应用菜单退出所有 DSH 窗口。');
    const expected=prepare(desktop,base,true);
    let out=base;
    // A host upgrade or an interrupted copy must not overwrite the old folder.
    for(let i=2;fs.existsSync(out);i++){
      const marker=join(out,'PAPER-WINDOW-PREVIEW.txt');
      try{
        const stat=fs.lstatSync(marker,{throwIfNoEntry:false});
        if(stat?.isFile()&&stat.size<4096&&fs.readFileSync(marker,'utf8').trim().endsWith(expected))
          console.log('已有相同窗口版的创建记录。如原副本仍可用，可以输入 n 取消。');
      }catch{ /* An unreadable prior copy is never a reason to overwrite it. */ }
      console.log('保留现有目录  '+out);
      out=base+' ('+i+')';
    }
    console.log('新副本将另占约 1.5 GB。生成后请从新目录启动 DeepSeek Harness.exe。');
    if(!await confirm('确认创建副本到 '+out+'？'))return;
    const hash=prepare(desktop,out);
    console.log('副本已生成，原程序保持不变。请启动\n'+join(out,'DeepSeek Harness.exe')+'\n副本 app.asar SHA-256 '+hash+'\n进入文献库，右击文献，选择「在独立窗口打开」。');return;
  }
  if(action==='pdf'){
    const {dataLocation}=await import(pathToFileURL(join(plugin,'dist','library-location.js')).href);
    const defaults=dataLocation(undefined,home);
    const prompt=createInterface({input:process.stdin,output:process.stdout});
    let dir;
    try{
      console.log('请核对工作台设置 → 数据与存储中的文献目录。当前目录为 '+defaults.path);
      const choice=(await prompt.question('使用当前目录请按回车。手动配置过 dataDir 的用户请填写最初配置的路径。')).trim().replace(/^"|"$/g,'');
      dir=!choice||resolve(choice).toLowerCase()===defaults.path.toLowerCase()?defaults:dataLocation(resolve(choice),home);
    }finally{prompt.close();}
    check(fs.existsSync(join(dir.path,'.dpr-paper-catalog.json')),'请先打开文献工作台初始化文献库，再指定正确的数据目录。');
    const root=join(dirname(dir.base),'.venv-pdf2zh','Scripts');
    const bin=join(root,'babeldoc.exe');
    console.log('将按需下载 uv、Python、BabelDOC 及其依赖。引擎独立于文献目录，迁移后沿用原安装位置。不会提交文献或创建翻译任务。\n引擎目录  '+dirname(root));
    if(!await confirm('确认检查或准备 PDF 引擎？'))return;
    const {ensureBabeldoc}=await import(pathToFileURL(join(plugin,'dist','babeldoc-install.js')).href);
    await ensureBabeldoc(dir.base,home,async()=>fs.existsSync(bin)?bin:null,phase=>console.log(phase));
    const result=spawnSync(join(root,'python.exe'),['-I','-c','import pymupdf; print(getattr(pymupdf, "__version__", ""))'],{encoding:'utf8',timeout:30000});
    check(result.status===0,'无法加载 PyMuPDF，请检查 Python 环境或网络。');
    console.log('PDF 批注引擎已就绪。PyMuPDF '+result.stdout.trim()+'。重启 DSH 即可使用，翻译另需配置服务。');return;
  }
  throw Error('请使用解压目录中的命令文件。');
}
main().catch(e=>{console.error(e.message);process.exitCode=1;});
