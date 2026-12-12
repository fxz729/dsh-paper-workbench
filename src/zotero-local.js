// Zotero's API and Connector share a loopback listener. Do not use a proxy,
// follow a redirect, accept renderer-supplied file paths or expose a generic HTTP client.
import {request} from 'node:http';
import {readFile, lstat, realpath} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {homedir} from 'node:os';
import {join, resolve, extname} from 'node:path';
import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';

export class ZoteroError extends Error {}
export function ensure(ok,message){if(!ok)throw new ZoteroError(message);}
export function portOf(address){
  const value=String(address??'').trim();
  if(!value||value==='auto')return 0;
  const m=/^(?:http:\/\/(?:localhost|127\.0\.0\.1):)?([1-9]\d{3,4})(?:\/api)?\/?$/i.exec(value);
  ensure(m && +m[1]>=1024 && +m[1]<=65535,'请填写本机端口号或 http://127.0.0.1:端口，自动识别请留空');
  return +m[1];
}
export function itemKey(key){
  ensure(typeof key==='string'&&/^[A-Z0-9]{8}$/.test(key),'Zotero 条目标识无效');
  return key;
}
const root='/api/users/0';
export async function detected(){
  const home=homedir();
  const dir=process.platform==='win32'?join(process.env.APPDATA||home,'Zotero','Zotero'):
    process.platform==='darwin'?join(home,'Library','Application Support','Zotero'):join(home,'.zotero','zotero');
  const info={port:23119,directory:join(home,'Zotero')};
  try{
    const entries=(await readFile(join(dir,'profiles.ini'),'utf8')).split(/\[Profile\d+\]/).slice(1);
    const profile=entries.find(s=>/^Default=1$/m.test(s))||entries[0];
    const file=profile?.match(/^Path=(.+)$/m)?.[1]?.trim();
    if(!file||file.startsWith('\\\\'))return info;
    const pref=await readFile(join(resolve(dir,file),'prefs.js'),'utf8');
    const number=pref.match(/"extensions\.zotero\.httpServer\.port",\s*(\d+)\)/)?.[1];
    if(number)info.port=portOf(number);
    if(/"extensions\.zotero\.useDataDir",\s*true\)/.test(pref)){
      const raw=pref.match(/"extensions\.zotero\.dataDir",\s*(".*")\);/);
      if(raw)info.directory=JSON.parse(raw[1]);
    }
  }catch{/* Portable installations can use the explicit port. */}
  return info;
}
const offline='未连接到 Zotero。请启动桌面版，在「设置 → 高级」允许本机应用通信，并检查端口。';
export function localRequest(port,path,body,metadata,write){
  const data=body===undefined?null:Buffer.isBuffer(body)?body:Buffer.from(JSON.stringify(body));
  const headers={'Zotero-API-Version':'3','X-Zotero-Connector-API-Version':'3'};
  if(write){
    headers['Zotero-Server-ID']=write.server;
    if(write.key){
      headers['Zotero-API-Key']=write.key;
      headers['If-Unmodified-Since-Version']=String(write.version);
    }
  }
  if(data)Object.assign(headers,{'Content-Type':metadata?'application/pdf':'application/json','Content-Length':data.length});
  if(metadata)headers['X-Metadata']=JSON.stringify(metadata).replace(/[^\x20-\x7e]/g,c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0'));
  return new Promise((done,fail)=>{
    const req=request({host:'127.0.0.1',port,path,method:write?.key?'PATCH':data?'POST':'GET',headers,agent:false,signal:write?.signal},res=>{
      const chunks=[];let size=0;
      res.on('data',chunk=>{
        size+=chunk.length;
        if(size>16*1024*1024){req.destroy();fail(new ZoteroError('返回数据过大，请缩小搜索范围'));return;}
        chunks.push(chunk);
      });
      res.on('error',()=>fail(new ZoteroError(offline)));
      res.on('end',()=>done({status:res.statusCode,headers:res.headers,text:Buffer.concat(chunks).toString('utf8')}));
    });
    const timer=setTimeout(()=>{req.destroy();fail(new ZoteroError('连接超时，请检查 Zotero 是否正在启动或忙于同步'));},metadata||path==='/api/local/authorize'?90000:path==='/api/'?2600:16000);
    req.on('error',error=>fail(Object.assign(new ZoteroError(offline),{refused:error.code==='ECONNREFUSED'})));
    req.on('close',()=>clearTimeout(timer));
    req.end(data);
  });
}
// Do not accept an executable path or command from a web page. Only look up
// the installed Zotero desktop app, and never change an existing window.
export const canStart=process.platform==='win32'||process.platform==='darwin';
export async function startZotero(){
  ensure(canStart,'请手动启动 Zotero 桌面版');
  const run=promisify(execFile);
  try{
    if(process.platform==='darwin'){
      await run('/usr/bin/open',['-gj','-a','Zotero'],{timeout:8000});
      return;
    }
    const script=[
      "$ErrorActionPreference='Stop'",
      "if(Get-Process -Name zotero -ErrorAction SilentlyContinue){exit 0}",
      "$roots=@('HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Zotero*','HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Zotero*')",
      "$paths=@(Get-ItemProperty -Path $roots -ErrorAction SilentlyContinue | Where-Object {$_.DisplayName -eq 'Zotero'} | Select-Object -ExpandProperty InstallLocation)",
      "$paths+=Join-Path $env:ProgramFiles 'Zotero'",
      "foreach($path in $paths){if(!$path -or $path -notmatch '^[A-Za-z]:\\\\'){continue}; $exe=Join-Path $path 'zotero.exe'; if(Test-Path -LiteralPath $exe -PathType Leaf){Start-Process -FilePath $exe -WindowStyle Minimized; exit 0}}",
      'exit 1'
    ].join('\n');
    const shell=join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
    await run(shell,['-NoProfile','-NonInteractive','-Command',script],{timeout:8000,windowsHide:true});
  }catch{throw new ZoteroError('未能启动已安装的 Zotero，请手动打开桌面版后重试');}
}
const clean=(v,n=500)=>typeof v==='string'?v.replace(/\0/g,'').trim().slice(0,n):'';
export function describe(row){
  const d=row.data||{},key=itemKey(row.key||d.key);
  const names=(d.creators||[]).filter(c=>!c.creatorType||c.creatorType==='author').slice(0,120)
    .map(c=>c.name||[c.firstName,c.lastName].filter(Boolean).join(' ')).filter(Boolean);
  const creators=names.map(name=>clean(name,1024));
  const oversized=[];
  if(d.title?.length>4096)oversized.push('title');
  if(names[0]?.length>1024)oversized.push('author');
  if(d.abstractNote?.length>65536)oversized.push('abstract');
  return {key,title:clean(d.title||d.filename,4096)||key,authors:creators,year:clean(d.date).match(/\b(?:1|2)\d{3}\b/)?.[0]||'',
    doi:clean(d.DOI),journal:clean(d.publicationTitle),abstract:clean(d.abstractNote,65536),...(oversized.length?{oversized}:{}),
    tags:(d.tags||[]).slice(0,100).map(t=>clean(t.tag,100)).filter(Boolean),
    version:Number(row.version)||0,kind:clean(d.itemType),changed:clean(d.dateModified,32)};
}
const pdf=row=>row.data?.itemType==='attachment'&&(row.data.contentType==='application/pdf'||/\.pdf$/i.test(row.data.filename||''))&&row.data.linkMode!=='linked_url';
export function openZotero(key,reader=false,page){
  const link='zotero://'+(reader?'open-pdf':'select')+'/library/items/'+itemKey(key)+
    (reader&&Number.isSafeInteger(page)&&page>0?'?page='+page:'');
  const opener=process.platform==='win32'?join(process.env.SystemRoot||'C:\\Windows','explorer.exe'):process.platform==='darwin'?'/usr/bin/open':'xdg-open';
  return new Promise((ok,no)=>{
    const child=spawn(opener,[link],{shell:false,windowsHide:true,stdio:'ignore'});
    child.once('error',()=>no(new ZoteroError('无法唤起 Zotero，请检查系统的 zotero:// 链接关联')));
    child.once('spawn',()=>{child.unref();ok({link});});
  });
}
export async function connect(address,expected,transport=localRequest){
  const port=portOf(address)||(await detected()).port;
  const hello=await transport(port,'/api/');
  ensure(hello.status!==403,'请在 Zotero → 设置 → 高级，开启「允许此计算机上的其他应用与 Zotero 通信」');
  ensure(hello.status===200&&hello.headers['zotero-api-version']==='3'&&hello.headers['x-zotero-version'],offline);
  const server=hello.headers['zotero-server-id']||'legacy-'+port;
  ensure(!expected||expected===server,'连接的 Zotero 资料库已变化，请重新检测。旧关联会保留。');
  const call=async(path,body,meta)=>{
    const res=await transport(port,path,body,meta);
    ensure(res.headers['x-zotero-version']&&(!res.headers['zotero-server-id']||res.headers['zotero-server-id']===server),'Zotero 实例已变化，请重新检测');
    ensure(res.status!==404,'条目或附件已移除，或尚未下载到本机');
    ensure(res.status>=200&&res.status<300,'Zotero 请求失败（HTTP '+res.status+'），请检查本机设置或附件');
    return res;
  };
  const parse=r=>{try{return JSON.parse(r.text);}catch{throw new ZoteroError('Zotero 返回格式异常');}};
  const get=async path=>parse(await call(root+path));
  const kids=key=>get('/items/'+itemKey(key)+'/children');
  const item=key=>get('/items/'+itemKey(key));
  const target=async()=>{
    const t=parse(await call('/connector/getSelectedCollection',{switchToReadableLibrary:false}));
    return {id:String(t.libraryID)+':'+(t.id||0),name:[t.libraryName,t.id?t.name:''].filter(Boolean).join(' / '),
      writable:t.libraryID===1&&t.libraryEditable===true&&t.editable!==false,files:t.filesEditable===true};
  };
  const version=clean(hello.headers['x-zotero-version'],64);
  const info={port,server,version,writable:parseInt(version,10)>=10&&!server.startsWith('legacy-')};
  // Zotero 10+ requires a user-granted, local-only key and a database ID.
  // Keep reusable authorizations only in memory, scoped to this server.
  const write=async(path,body,options={})=>{
    ensure(info.writable,'写入已有书目需要 Zotero 10 或更高版本');
    const res=await transport(port,path,body,undefined,{server,...options});
    ensure(res.status!==412&&res.headers?.['zotero-server-id']===server,'Zotero 资料库或条目已变化，请重新预览');
    ensure(res.status!==403,'Zotero 未授权写入，已保留两端原件');
    ensure(res.status!==401,'Zotero 写入授权已过期，请重新预览并授权');
    ensure(res.status!==429,'Zotero 限制了授权次数，请稍后再试');
    ensure(res.status!==409,'Zotero 正在保存其他修改，请稍后重新预览');
    ensure(res.status>=200&&res.status<300,'Zotero 写入失败（HTTP '+res.status+'），请检查书目字段');
    return res;
  };
  return {info, item, kids, target,
    async authorize(signal){
      const grant=parse(await write('/api/local/authorize',{appName:'DSH Paper Workbench'},{signal}));
      ensure(typeof grant?.key==='string'&&/^[a-z0-9]{32}$/i.test(grant.key),'Zotero 未返回有效的本机写入授权');
      return {key:grant.key,remember:grant.remember===true};
    },
    async patch(key,version,fields,token){
      ensure(Number.isSafeInteger(version)&&version>=0&&/^[a-z0-9]{32}$/i.test(token),'写入版本或授权无效');
      ensure(Object.keys(fields).length&&Object.keys(fields).every(k=>['title','date','abstractNote','creators'].includes(k)),'书目字段无效');
      const res=await write(root+'/items/'+itemKey(key),fields,{key:token,version});
      ensure(res.status===204,'未能确认写入结果，请重新核对');
    },
    async collections(){
      const list=[];
      for(let i=0;i<10000;i+=100){
        const rows=await get('/collections?limit=100&start='+i+'&sort=title&direction=asc');
        for(const row of rows)list.push({key:itemKey(row.key),name:clean(row.data.name),parent:row.data.parentCollection||null});
        if(rows.length<100)break;
      }
      return list;
    },
    async search({collection,query,tag,start=0}){
      const args=new URLSearchParams({limit:'30',start:String(Math.min(1000000,Math.max(0,Math.trunc(Number(start)||0)))),sort:'dateModified',direction:'desc'});
      if(clean(query)){args.set('q',clean(query,180));args.set('qmode','everything');}
      if(clean(tag))args.set('tag',clean(tag,120));
      const res=await call(root+(collection?'/collections/'+itemKey(collection):'')+'/items/top?'+args);
      const rows=parse(res);
      return {total:Number(res.headers['total-results']??rows.length),rows:rows.map(row=>({
        ...describe(row),children:row.meta?.numChildren||0,attachment:pdf(row)?row.key:null,
        hasPdf:pdf(row)||row.links?.attachment?.attachmentType==='application/pdf'
      }))};
    },
    async details(key){
      const row=await item(key);
      const children=row.data.itemType==='attachment'?[row]:await kids(key);
      const files=children.filter(pdf).map(c=>({key:itemKey(c.key),name:clean(c.data.filename||c.data.title)||c.key}));
      return {...describe(row),files,notes:children.filter(r=>r.data?.itemType==='note').slice(0,40).map(r=>clean(r.data.note,8000))};
    },
    async annotations(key){
      return (await kids(key)).filter(r=>r.data.itemType==='annotation').map(({data:d})=>({
        page:clean(d.annotationPageLabel,32),text:clean(d.annotationText,8000),comment:clean(d.annotationComment,8000)
      })).filter(r=>r.text||r.comment).slice(0,500);
    },
    async bib(key){return (await call(root+'/items/'+itemKey(key)+'?format=bibtex')).text;},
    async path(key){
      const file=new URL((await call(root+'/items/'+itemKey(key)+'/file/view/url')).text.trim());
      ensure(file.protocol==='file:'&&!file.host&&!file.search&&!file.hash,'只支持已下载的本机 PDF');
      const p=fileURLToPath(file);
      ensure(extname(p).toLowerCase()==='.pdf'&&!p.startsWith('\\\\')&&!p.startsWith('//'),'只支持本地 PDF 文件');
      const st=await lstat(p).catch(()=>null);
      ensure(st?.isFile()&&!st.isSymbolicLink()&&st.size>100&&st.size<=512*1024*1024,'PDF 不在本机或超过 512 MB，请先在 Zotero 中下载');
      return realpath(p);
    },
    // This official standalone route lets Zotero decide whether to run PDF recognition.
    async standalone(bytes,source,title){
      const result=await call('/connector/saveStandaloneAttachment',bytes,{sessionID:crypto.randomUUID(),title,url:source});
      ensure(result.status===201,'Zotero 未确认 PDF 的保存，请核对目标库');
    },
    async findAttachment(source){
      const rows=await get('/items?itemType=attachment&sort=dateAdded&direction=desc&limit=100');
      return rows.filter(r=>r.data.url===source&&pdf(r));
    },
    async send(record,bytes,marker,sessionID,source){
      const id='dpr-1';
      const saved=await call('/connector/saveItems',{sessionID,uri:source||'about:blank',
        items:[{...record,extra:marker,id,attachments:[]}]});
      ensure(saved.status===201,'Zotero 没有确认条目写入，请先核对');
      if(bytes){
        const attach=await call('/connector/saveAttachment',bytes,{sessionID,parentItemID:id,
          title:'PDF',url:source});
        ensure(attach.status===201,'书目可能已创建，PDF 未附加，请在 Zotero 中核对');
      }
    },
    async byMarker(marker){
      const rows=await get('/items/top?'+new URLSearchParams({q:marker.split(' ').at(-1),qmode:'everything',limit:'20'}));
      return rows.find(r=>r.data?.extra?.split('\n').some(line=>line.trim()===marker));
    }
  };
}
