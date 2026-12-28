// Optional Windows companion. Build a separate local copy using a known Desktop build.
// No downloads, profile writes, system registration or edits to the installed application.
import fs from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';


const supportedV4 = 'b641e38981f3dd26b1bc872d364df14f9958c06f31cde0dd9c8165cdb5108b29'; // Windows x64 0.4.0-rc.1
const supportedV3 = new Set([
  '538cc0e286ab6b41e3e7f0c9e24452a536f066e81d82a06ba5378800060ce32c', // 0.3.0-rc.2
  'a9d03513bcd6028132cb9e8061715a0ffb42267d027aff42a4a87f4d1b38ced1', // 0.3.0-rc.1
]);
const supportedV2 = '83056cd15d2bd3d42c076362dfb07d2c4b920d579f1c374680dd34bbf2a2877d';
const exe = 'DeepSeek Harness.exe';
const digest = data => createHash('sha256').update(data).digest('hex');
const replaceOne = (s,part,value)=>{
  if(s.split(part).length!==2) throw Error('找不到对应版本的窗口入口，已停止。');
  return s.replace(part,()=>value);
};
const adjacent = file=>fs.readFileSync(new URL(file,import.meta.url),'utf8').replaceAll('\r\n','\n');
const shellFile='lib/main.js', preloadFile='lib/preload-app.cjs';
const modelFile='dsh/node_modules/@deepseek-ai/dsh-client-ui-model-selection/lib/client.js';

export const supportedArchiveHashes = Object.freeze([supportedV2, ...supportedV3, supportedV4]);

export function buildArchive(data, {inPlace = false} = {}) {
  const hash=digest(data), known=supportedArchiveHashes.includes(hash);
  const v3=hash!==supportedV2;
  const refuse=()=>{throw Error('客户端构建或窗口接口不匹配。请在原版使用专注阅读。');};
  // Known versions must match their complete digest. A later 0.3 build can
  // only be tried in a new copy. Never run any of the inspected code here.
  if((inPlace&&!known)||data.length<16||data.readUInt32LE(0)!==4)refuse();
  const start=8+data.readUInt32LE(4),length=data.readUInt32LE(12);
  if(start>data.length||length>start-16||length>64*1024*1024)refuse();
  const header=JSON.parse(data.toString('utf8',16,16+length));
  const entry=key=>key.split('/').reduce((dir,name)=>dir?.files?.[name],header);
  const bytesOf=file=>{
    const begin=start+Number(file?.offset);
    if(!file||file.unpacked||file.link||!Number.isSafeInteger(begin)||begin<start||
      !Number.isSafeInteger(file.size)||file.size<0||begin+file.size>data.length)refuse();
    return data.subarray(begin,begin+file.size);
  };
  const read=key=>bytesOf(entry(key)).toString('utf8');
  if(!known){
    const pkg=JSON.parse(read('package.json'));
    if(pkg.name!=='@deepseek-ai/dsh-desktop'||pkg.main!==shellFile||
      !/^0\.3\.(?:0(?:-rc\.(?:[3-9]|[1-9]\d+))?|[1-9]\d*)$/.test(pkg.version))refuse();
    const main=read(shellFile),anchor='function createWindow(preload, show = false, primary = false) {';
    const pos=main.indexOf(anchor),end=main.indexOf('window.webContents.setWindowOpenHandler',pos);
    // Fingerprint the main BrowserWindow constructor, including webPreferences.
    if(pos<0||end<pos||pos!==main.lastIndexOf(anchor)||!main.includes('const SCHEME = "dsh-app";')||
      digest(main.slice(pos,end))!=='f09b2d6f18c92a54fb6bff13ff8381ab585594a42fcfd32a810358af342cb2d6'||
      main.includes('PAPER_WORKBENCH_IPC')||read(preloadFile).includes('__DSH_PAPER_WORKBENCH_WINDOW__'))refuse();
    // ASAR checksums detect broken copies, not publisher identity.
    const pending=[header];
    while(pending.length){
      const f=pending.pop();
      if(f.files){for(const child of Object.values(f.files))pending.push(child);}
      else if(!f.unpacked&&!f.link&&(f.integrity?.algorithm!=='SHA256'||digest(bytesOf(f))!==f.integrity.hash))refuse();
    }
  }
  let main=adjacent('./window-bridge.js')+'\n'+read(shellFile);
  let preload=read(preloadFile);
  let model=read(modelFile);
  // Keep the native application as the sole owner of the dsh: protocol.
  if (!inPlace) {
    // In 0.4 the protocol registration is the else branch of Linux AppImage setup.
    const registration='if (app.isPackaged || process.env.DSH_DESKTOP_DEV_APP === "1") app.setAsDefaultProtocolClient("dsh");';
    main=replaceOne(main,hash===supportedV4?'else '+registration:registration,'');
  }
  main=replaceOne(main,"window.webContents.setWindowOpenHandler(({ url }) => {\n\t\tif ([\"http:\", \"https:\"].includes(new URL(url).protocol)) shell.openExternal(url);\n\t\treturn { action: \"deny\" };\n\t});",`window.webContents.setWindowOpenHandler(request => {
    if (isPaperWorkbenchPopup(request, primary)) {
      const expires = paperWorkbenchPermits.get(window);
      paperWorkbenchPermits.delete(window);
      if (expires === undefined || performance.now() > expires) return { action: 'deny' };
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 1100, height: 850, minWidth: 460, minHeight: 440, autoHideMenuBar: true,
          backgroundColor: chromeFallbackFill(),
          webPreferences: { preload: undefined, nodeIntegration: false, contextIsolation: true, sandbox: true, webviewTag: false },
        },
      };
    }
    if (['http:', 'https:'].includes(new URL(request.url).protocol)) void shell.openExternal(request.url);
    return { action: 'deny' };
  });
  window.webContents.on('did-create-window', (child, details) => {
    if (!isPaperWorkbenchPopup(details, primary)) return;
    attachPaperWorkbenchWindow(child);
  });`);
  main=replaceOne(main,'protocol.handle(SCHEME, (request) => {',`protocol.handle(SCHEME, (request) => {
    if (request.method === 'GET' && request.url === PAPER_WORKBENCH_URL) return Promise.resolve(paperWorkbenchDocument());`);
  main=replaceOne(main,'installFileActions(assertMainApplication, () => hostUrl);',`installFileActions(assertMainApplication, () => hostUrl);
  ipcMain.on(PAPER_WORKBENCH_IPC, (event, action) => {
    const owner = mainWindow;
    if (!owner || event.sender !== owner.webContents || event.senderFrame !== owner.webContents.mainFrame
      || !['dsh-app://app/', 'dsh-app://app/index.html'].includes(event.senderFrame.url)) {
      event.returnValue = false;
      return;
    }
    if (action === 'focus') {
      if (owner.isMinimized()) owner.restore()
      owner.show()
      owner.focus()
    } else if (action === undefined) paperWorkbenchPermits.set(owner, performance.now() + 1000);
    event.returnValue = true;
  });`);
  main=replaceOne(main,'backend.close().then(async () => {','preparePaperWorkbenchQuit().then(() => backend.close()).then(async () => {');
  const api='electron.contextBridge.exposeInMainWorld("dshDesktop",';
  preload=replaceOne(preload,api,`if (process.isMainFrame && (location.href === 'dsh-app://app/' || location.href === 'dsh-app://app/index.html')) {
  electron.contextBridge.exposeInMainWorld('__DSH_PAPER_WORKBENCH_WINDOW__', action => electron.ipcRenderer.sendSync('dsh-desktop:paper-workbench-window', action) === true);
}
`+api);

  // The model chooser is rendered in a second document. Scope its portal, focus and
  // outside-click handling to the triggering control, including the original main window.
  const first=v3?'document.addEventListener(`pointerdown`,closeOutside);':'document.addEventListener(`mousedown`,closeOutside);';
  model=replaceOne(model,first,'const ownerDoc=rootRef.current?.ownerDocument??document;'+first.replace('document.','ownerDoc.'));
  model=model.replaceAll('document.addEventListener(`mousedown`,closeOutside)','ownerDoc.addEventListener(`mousedown`,closeOutside)')
    .replaceAll('document.removeEventListener(`mousedown`,closeOutside)','ownerDoc.removeEventListener(`mousedown`,closeOutside)')
    .replaceAll('document.removeEventListener(`pointerdown`,closeOutside)','ownerDoc.removeEventListener(`pointerdown`,closeOutside)')
    .replaceAll('document.activeElement','(rootRef.current?.ownerDocument??document).activeElement');
  // Desktop 0.3 renders its model selector through the host's common menu service.
  if(!v3)model=replaceOne(model,'document.body','(rootRef.current?.ownerDocument??document).body');

  const chunks=[data.subarray(start)];
  let cursor=chunks[0].length;
  for(const [key,source] of [[shellFile,main],[preloadFile,preload],[modelFile,model]]){
    const file=entry(key),bytes=Buffer.from(source),blockSize=4194304,blocks=[];
    for(let i=0;i<bytes.length;i+=blockSize)blocks.push(digest(bytes.subarray(i,i+blockSize)));
    Object.assign(file,{size:bytes.length,offset:String(cursor),integrity:{algorithm:'SHA256',hash:digest(bytes),blockSize,blocks}});
    chunks.push(bytes);cursor+=bytes.length;
  }
  const json=Buffer.from(JSON.stringify(header)),size=4+Math.ceil(json.length/4)*4;
  const buf=Buffer.alloc(12+size);
  [4,size+4,size,json.length].forEach((num,i)=>buf.writeUInt32LE(num,i*4));
  json.copy(buf,16);
  return Buffer.concat([buf,...chunks]);
}

export function prepare(source,output,checkOnly=false){
  const src=fs.realpathSync(source);
  if(!fs.statSync(join(src,exe)).isFile())throw Error('请选择包含 DeepSeek Harness.exe 的安装目录。');
  const archive=join(src,'resources','app.asar');
  const original=fs.readFileSync(archive),supported=digest(original);
  const result=buildArchive(original);
  const hash=digest(result);
  if(checkOnly)return hash;
  const dest=resolve(output);
  if(fs.existsSync(dest)||dest.toLowerCase().startsWith(src.toLowerCase()+sep))throw Error('目标目录已存在或位于原安装目录内，请使用新的目录。');
  // Copy only application files, never debug logs, update helpers outside the
  // runtime, user settings, the Windows uninstaller or links to other locations.
  const rootFiles=new Set([exe,'version','LICENSE.electron.txt','LICENSES.chromium.html','7zip-installer-COPYING.txt','7zip-installer-LICENSE.txt','vk_swiftshader_icd.json']);
  fs.mkdirSync(dest);
  const copyDir=(from,to,depth=0)=>{
    for(const item of fs.readdirSync(from,{withFileTypes:true})){
      const file=join(from,item.name),target=join(to,item.name);
      if(file===archive || item.name.endsWith('.log'))continue;
      if(!depth && !rootFiles.has(item.name) && !['resources','locales'].includes(item.name) && !/\.(dll|pak|bin|dat)$/.test(item.name))continue;
      if(item.isSymbolicLink()||(!item.isDirectory()&&!item.isFile()))throw Error('安装目录有额外链接或非普通文件。');
      if(item.isDirectory()){fs.mkdirSync(target);copyDir(file,target,depth+1);}
      else fs.copyFileSync(file,target,fs.constants.COPYFILE_EXCL);
    }
  };
  copyDir(src,dest);
  const target=join(dest,'resources','app.asar');
  fs.writeFileSync(target,result,{flag:'wx'});
  if(digest(fs.readFileSync(target))!==hash || digest(fs.readFileSync(archive))!==supported)throw Error('校验失败，请勿启动该副本。');
  fs.writeFileSync(join(dest,'PAPER-WINDOW-PREVIEW.txt'),'Unofficial side-by-side DSH Paper Workbench preview. Use the original DSH for upgrades.\r\n'+hash+'\r\n',{flag:'wx'});
  return hash;
}

async function cli(){
  if(process.platform!=='win32'||process.arch!=='x64')throw Error('此可选工具仅支持 Windows x64。');
  const args=process.argv.slice(2),check=args.includes('--check'),[source,output]=args.filter(a=>a!=='--check');
  if(!source)throw Error('请提供 DSH 安装目录。');
  const dest=output||join(process.env.LOCALAPPDATA,'DSH Paper Window 1.4.5');
  console.log('正在检查本机 DSH 安装文件…');
  const hash=prepare(source,dest,check);
  if(!check)console.log('副本已生成，请先完全退出其他 DSH，再打开\n'+join(dest,exe));
  console.log('SHA-256 '+hash);
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  cli().catch(err=>{console.error(err.message);process.exitCode=1;});
}
