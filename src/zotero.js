import {pathToFileURL} from 'node:url';
import {createHash,randomUUID} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {lstat,readFile,writeFile,rename,unlink} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {connect,detected,portOf,itemKey,openZotero,ensure,ZoteroError,describe,startZotero,canStart} from './zotero-local.js';
import {syncConfig,rememberMatches,compareFields,buildChanges} from './zotero-sync.js';
import {validatePaperStem,foldName} from './collection-paths.js';

const now=()=>new Date().toISOString();
const stamp=s=>createHash('sha256').update(s).digest('hex');
async function fingerprint(path){
  const info=await lstat(path);
  ensure(info.isFile()&&!info.isSymbolicLink(),'本机附件不可用');
  const hash=createHash('sha256');
  for await(const bytes of createReadStream(path))hash.update(bytes);
  return hash.digest('hex');
}
async function stateAt(path){
  const fresh={format:1,port:0,auto:false,server:null,links:{}};
  let raw;
  try{
    const info=await lstat(path);
    ensure(info.isFile()&&info.size<64*1024*1024,'Zotero 关联索引异常，请检查数据目录');
    raw=await readFile(path,'utf8');
  }catch(error){if(error.code==='ENOENT')return fresh;throw error;}
  let state;
  try{state=JSON.parse(raw);}catch{}
  ensure(state?.format===1&&state.links&&typeof state.links==='object'&&!Array.isArray(state.links)&&
    Object.entries(state.links).every(([id,l])=>/^[a-f0-9-]{36}$/i.test(id)&&l&&typeof l.server==='string'),
    '关联索引无法读取，已保留原文件，请从备份恢复');
  return state;
}
async function store(path,state){
  const tmp=path+'.'+randomUUID()+'.tmp';
  const data=JSON.stringify(state);
  ensure(Buffer.byteLength(data)<64*1024*1024,'关联索引已达容量上限');
  await writeFile(tmp,data,{flag:'wx',mode:0o600});
  try{await rename(tmp,path);}catch(e){await unlink(tmp).catch(()=>{});throw e;}
}
function paperName(title,key,used){
  let base=title.normalize('NFC').replace(/[\\/:*?"<>|\x00-\x1f\x7f]+/g,' ').replace(/\s+/g,' ').replace(/\.{2,}/g,' ').replace(/^[. ]+|[. ]+$/g,'');
  base=[...base].slice(0,112).join('');
  while(Buffer.byteLength(base)>166)base=base.slice(0,-1).toWellFormed();
  base=base.replace(/[. ]+$/g,'');
  try{validatePaperStem(base);}catch{base='Zotero '+key;}
  if(used.has(foldName(base)))base+=' ('+key+')';
  validatePaperStem(base);return base;
}
function paperMetadata(row){
  const bibliography={};
  if(row.title!==row.key&&!row.oversized?.includes('title'))bibliography.originalTitle=row.title;
  if(row.year)bibliography.year=row.year;
  if(row.authors.length&&!row.oversized?.includes('author')){bibliography.firstAuthor=row.authors[0];bibliography.hasMoreAuthors=row.authors.length>1;}
  return {bibliography,...(row.abstract&&!row.oversized?.includes('abstract')?{summaryText:row.abstract}:{})};
}
function fromLocal(entity,metadata){
  const b=metadata.bibliography||{};
  return {itemType:'document',title:b.originalTitle||entity.name,creators:b.firstAuthor?[{lastName:b.firstAuthor,fieldMode:1,creatorType:'author'}]:[],
    date:b.year||'',abstractNote:metadata.summary?.text||'',tags:[]};
}
function compact(row){const {files,notes,...record}=row;return record;}
const sameTarget=(a,b)=>a.id===b.id&&a.name===b.name&&a.writable&&b.writable;
const label=l=>l?.pending?'待核对':l?.problem?'需检查':l?.attachment?'已关联 PDF':'仅书目';
const summarize=l=>l?{key:l.key,attachment:l.attachment,title:l.record?.title,year:l.record?.year,doi:l.record?.doi,authors:l.record?.authors,
  checked:l.checked,status:label(l),problem:l.problem,pending:!!l.pending,differences:l.differences||0}:null;

export function createZoteroBridge({owner,blocked=()=>false,transport,launch=openZotero,start=startZotero,wait=delay}){
  let running=false,stopped=false,drained=Promise.resolve(),autoOffset=0,grant;
  const plans=new Map(),authorization=new AbortController();
  async function connection(port,expected,wake){
    const probe=()=>connect(port||'',expected,transport);
    try{return await probe();}
    catch(e){if(!wake||!e.refused)throw e;}
    ensure(!port||port===(await detected()).port,'自定义端口与默认资料库不同，请手动启动对应的 Zotero 实例。');
    await start();
    for(let i=0;i<16&&!stopped;i++){
      await wait(750);
      try{return await probe();}
      catch(e){if(!e.refused)throw e;}
    }
    throw new ZoteroError('Zotero 尚未就绪，请完成桌面版启动后再次测试连接');
  }
  async function execute(input){
    const {runtime,dir}=owner(),path=join(dir,'.dpr-zotero.json');
    await runtime.ready;
    const state=await stateAt(path),catalog=runtime.catalog,service=runtime.service;
    const save=()=>store(path,state);
    const paperId=input.paperId;
    const links=state.links,config=syncConfig(state.sync);
    const active=()=>catalog.listPapers();
    const scope=()=>{
      const {collectionId,recursive}=config;
      if(!collectionId)return null;
      if(!catalog.listCollections().some(c=>c.collectionId===collectionId))return new Set();
      return new Set(catalog.listPapers({collectionId,recursive}).map(p=>p.paperId));
    };
    const personal=key=>Object.entries(links).find(([,l])=>l.server===state.server&&(l.key===key||l.attachment===key));
    const material=()=>{
      const included=scope();
      return {
      settings:{port:state.port,auto:state.auto,server:state.server,lastSync:state.lastSync,sync:config,canStart},
      collections:catalog.listCollections().map(c=>({id:c.collectionId,name:c.segments.join(' / ')})),
      papers:active().map(p=>({id:p.paperId,name:p.name,topic:p.segments.join(' / '),link:summarize(links[p.paperId]),
        inScope:(!included||included.has(p.paperId))&&(!links[p.paperId]||links[p.paperId].server===state.server)})),
      };
    };
    const usePlan=kind=>{
      const plan=plans.get(input.plan);plans.delete(input.plan);
      ensure(plan&&plan.dir===dir&&plan.kind===kind&&plan.until>Date.now()&&plan.server===state.server&&input.confirm===true,'预览已过期，请重新核对');
      return plan;
    };
    function preview(kind,details,summary){
      for(const [k,v] of plans)if(v.until<Date.now())plans.delete(k);
      if(plans.size>=40)plans.delete(plans.keys().next().value);
      const plan=randomUUID();
      plans.set(plan,{...details,dir,server:state.server,kind,until:Date.now()+(kind==='merge'?900000:180000)});
      return {plan,...summary};
    }
    if(input.op==='local')return {...material(),detected:await detected()};
    if(input.op==='disableAuto'){state.auto=false;await save();return {ok:true};}
    if(input.op==='auto'&&(!state.auto||!state.server||!Object.keys(links).length||
      Date.now()-Date.parse(state.lastAuto)<config.interval*60000-10000))return {};
    if(input.op==='unlink'){
      ensure(input.confirm===true&&links[paperId]&&Object.hasOwn(links,paperId),'请确认需要解除的关联');
      delete links[paperId];await save();plans.clear();return {ok:true};
    }
    if(input.op==='cache'){
      ensure(Object.hasOwn(links,paperId),'尚未关联 Zotero');
      return {record:links[paperId].record};
    }
    if(input.op==='probe'||input.op==='settings'||input.op==='start'){
      const port=portOf(input.address);
      const api=await connection(port,null,input.op==='start'||(input.autoStart??config.autoStart)===true);
      const target=await api.target().catch(()=>null);
      if(input.op==='settings'){
        ensure(input.server===api.info.server,'连接已变化，请重新检测');
        const sync=syncConfig(input.sync??config);
        ensure(!sync.collectionId||catalog.listCollections().some(c=>c.collectionId===sync.collectionId),'专题已移动或不存在，请重新选择');
        ensure(api.info.writable||!['merge','workbench'].includes(sync.policy),'向 Zotero 写入需要 Zotero 10 或更高版本');
        ensure(input.auto!==true||!api.info.server.startsWith('legacy-'),'后台检查需要 Zotero 10 或更高版本，请关闭定期更新后保存');
        if(state.server!==api.info.server||state.port!==port){grant=undefined;delete state.lastSync;}
        state.sync=sync;delete state.lastAuto;autoOffset=0;
        state.server=api.info.server;state.port=port;
        state.auto=input.auto===true&&!state.server.startsWith('legacy-');
        for(const link of Object.values(links))delete link.differences;
        await save();plans.clear();
      }
      return {...api.info,target};
    }
    if(input.op==='open'&&paperId&&!state.port&&Object.hasOwn(links,paperId)&&links[paperId].server===state.server){
      const l=links[paperId];
      return launch(input.reader?l.attachment:l.key,!!input.reader,input.page);
    }
    const api=await connection(state.port,state.server,config.autoStart&&input.op!=='auto');
    if(!state.server){state.server=api.info.server;await save();}
    const server=api.info.server;
    const readLink=id=>{
      const link=links[id];ensure(Object.hasOwn(links,id)&&link,'尚未关联 Zotero');
      ensure(link.server===server,'此关联属于另一个 Zotero 实例，请先切回原连接');return link;
    };
    if(input.op==='browse'){
      const result=await api.search(input);
      return {...result,rows:result.rows.map(row=>({...row,linked:personal(row.key)?.[0]||null})),
        ...(input.init?{collections:await api.collections(),info:api.info}:{})};
    }
    if(input.op==='details')return api.details(input.key);
    if(input.op==='annotations')return {rows:await api.annotations(input.key)};
    if(input.op==='bib')return {text:await api.bib(input.key)};
    if(input.op==='open'){
      if(paperId){
        const l=readLink(paperId);
        return launch(input.reader?l.attachment:l.key,!!input.reader,input.page);
      }
      return launch(itemKey(input.key),!!input.reader,input.page);
    }
    if(input.op==='planImport'){
      const row=await api.details(itemKey(input.key));
      const file=input.attachment?row.files.find(f=>f.key===input.attachment):row.files[0];
      ensure(file,'该条目没有可用的 PDF 附件');
      const linked=Object.entries(links).find(([,l])=>l.server===server&&l.attachment===file.key);
      ensure(!linked,'该附件已有关联，请在「同步与关联」中查看');
      const source=await api.path(file.key),size=(await lstat(source)).size,hash=await fingerprint(source);
      const candidates=paperId?[catalog.resolvePaper({paperId})]:active();
      const duplicates=[];
      for(const row of candidates){
        try{
          const p=catalog.resolvePaper({paperId:row.paperId});
          if((await lstat(p.pdfPath)).size===size&&await fingerprint(p.pdfPath)===hash)duplicates.push(p);
        }catch{/* A missing local file is never a match. */}
      }
      ensure(!paperId||duplicates.length===1,'两份 PDF 内容不同，不能直接绑定。请从 Zotero 导入一份独立副本。');
      ensure(duplicates.length<=1,'本机有多份相同 PDF，请从目标文献的菜单选择「关联 Zotero」');
      const existing=duplicates[0];
      ensure(!existing||!links[existing.paperId],'本机的相同 PDF 已关联其他条目，请先核对');
      const collection=input.collectionId?catalog.resolveCollection({collectionId:input.collectionId}):null;
      const target=existing?.segments.join(' / ')||collection?.segments.join(' / ')||'Zotero';
      const name=existing?.name||paperName(row.title,row.key,new Set(active().filter(p=>p.segments.join(' / ')===target).map(p=>foldName(p.name))));
      return preview('import',{row:compact(row),attachment:file.key,hash,existing:existing?.paperId,collectionId:collection?.collectionId,target,name},
        {title:row.title,name,target,size,attachment:file.name,existing:!!existing});
    }
    if(input.op==='import'){
      const plan=usePlan('import'),{row,attachment,existing}=plan;
      ensure(!Object.values(links).some(l=>l.server===server&&(l.attachment===attachment||l.hash===plan.hash)),'已经关联这份 PDF');
      const latest=await api.details(row.key);
      ensure(latest.version===row.version&&latest.files.some(f=>f.key===attachment),'条目或附件已变更，请重新预览');
      const file=await api.path(attachment);
      ensure(await fingerprint(file)===plan.hash,'PDF 内容已变，请重新预览');
      let id=existing;
      if(existing){
        ensure(!links[id]&&await fingerprint(catalog.resolvePaper({paperId:id}).pdfPath)===plan.hash,'本机 PDF 或关联已变化');
      }else{
        let cid=plan.collectionId||catalog.listCollections().find(c=>c.name==='Zotero'&&!c.parentId)?.collectionId;
        if(!cid){
          await service.createCollection({name:'Zotero',operationId:randomUUID()});
          cid=catalog.listCollections().find(c=>c.name==='Zotero'&&!c.parentId)?.collectionId;
        }
        ensure(cid&&catalog.resolveCollection({collectionId:cid}).segments.join(' / ')===plan.target,'目标专题已变更');
        const result=await service.importPdfs({collectionId:cid,operationId:randomUUID(),sources:[{path:file,name:plan.name}]},'manual',{localOnly:true});
        ensure(result.results[0]?.created,'未导入，请检查同名文献、PDF 格式或可用空间。');
        id=result.results[0].paperId;
      }
      const link=links[id]={server,key:row.key,attachment,hash:plan.hash,record:row,checked:now()};
      if(!existing){
        const ref=catalog.resolvePaper({paperId:id});
        ensure(await fingerprint(ref.pdfPath)===plan.hash,'文件已变化，已保留副本，请手动核对关联');
        try{
          const {metadata}=await service.updateDetails({paperId:id,revision:null,...paperMetadata(row)});
          link.importedRevision=metadata.revision;
          rememberMatches(link,metadata,row);
        }catch{link.problem='已导入 PDF，书目未写入，可在同步时核对。';}
      }
      await save();
      return {id,existing:!!existing,problem:link.problem};
    }
    // A merge plan binds both revisions, the attachment, and an allowlist of
    // field directions. Applying it never sends a raw patch from the renderer.
    if(input.op==='merge'){
      const plan=usePlan('merge'),id=plan.id,l=readLink(id);
      const stillValid=async()=>{
        ensure(!stopped&&!blocked()&&owner().dir===dir&&(!config.collectionId||scope().has(id))&&
          !l.pending&&l.key===plan.key&&l.attachment===plan.attachment&&JSON.stringify(config)===plan.config,
          '关联或同步范围已变化，请重新预览');
        const {metadata}=await service.getDetails({paperId:id});
        ensure(plan.revision===metadata.revision,'工作台内容已修改，请重新预览');
        return metadata;
      };
      let metadata=await stillValid();
      const current=await api.item(plan.key);
      ensure(stamp(JSON.stringify(current.data))===plan.signature&&current.version===plan.version,
        'Zotero 条目已变化，请重新预览');
      const row=describe(current);
      const fields=compareFields(config,l,metadata,row,current.data,api.info.writable);
      const {local,remote}=buildChanges(fields,input.choices,metadata,row,current.data);
      const push=Object.keys(remote).length>0,pull=Object.keys(local).length>0;
      ensure(push||pull,'请先选择要同步的字段');
      if(push){
        ensure(input.confirmWrite===true,'请先确认将所选字段写入 Zotero');
        const port=api.info.port;
        const auth=grant?.port===port&&grant.dir===dir&&grant.server===server?grant:await api.authorize(authorization.signal);
        // A one-time authorization is consumed by the next write. Never store
        // any key on disk, return it to the page or repeat an uncertain write.
        await stillValid();
        grant=undefined;
        try{
          await api.patch(plan.key,plan.version,remote,auth.key);
          if(auth.remember)grant={...auth,dir,server,port};
        }catch(e){
          l.problem=e instanceof ZoteroError?e.message:'Zotero 写入结果待核对，请重新同步';
          await save();throw new ZoteroError(l.problem);
        }
      }
      try{
        const latest=push?await api.item(plan.key):current;
        const next=describe(latest);
        if(push){
          for(const [key,value] of Object.entries(remote)){
            const actual=latest.data[key];
            ensure(key==='creators'?actual?.[0]?.name===value[0].name:actual===value,'请再次核对 Zotero 的保存结果');
          }
          // A change to any incoming field during authorization invalidates it.
          const incoming=Object.fromEntries(Object.entries(input.choices).filter(([,v])=>v==='pull'));
          const after=buildChanges(compareFields(config,l,metadata,next,latest.data,api.info.writable),incoming,metadata,next,latest.data);
          ensure(JSON.stringify(after.local)===JSON.stringify(local),'收到新的 Zotero 修改，请重新核对');
        }
        if(pull){
          await stillValid();
          ({metadata}=await service.updateDetails({paperId:id,revision:plan.revision,...local}));
        }
        rememberMatches(l,metadata,next);
        l.record=next;l.checked=state.lastSync=now();delete l.problem;
        l.differences=compareFields(config,l,metadata,next,latest.data,api.info.writable).length;
        await save();
        return {id,push,pull,differences:l.differences};
      }catch{
        l.problem=push?'Zotero 已接受写入，后续核对未完成。请重新同步检查两端内容。':'工作台内容已变化或未能保存，请重新核对。';
        await save();throw new ZoteroError(l.problem);
      }
    }
    async function reconcile(id,manual){
      const l=readLink(id);
      try{
        const entity=catalog.resolvePaper({paperId:id});
        if(l.pending&&l.standalone){
          const attachments=await api.findAttachment(l.source);
          const matches=attachments.filter(a=>!l.before.includes(a.key));
          ensure(matches.length===1,'请在 Zotero 中检查导入结果。未能确定唯一的新增附件，已阻止重复写入。');
          l.attachment=matches[0].key;l.key=matches[0].data.parentItem||l.attachment;
          delete l.pending;delete l.before;delete l.source;
        }
        if(l.pending){
          const row=await api.byMarker(l.pending);
          ensure(row,'上次导出结果不明，请在 Zotero 中搜索标题后再处理。');
          const d=await api.details(row.key);
          l.key=row.key;l.attachment=d.files[0]?.key||null;
          ensure(!l.withPdf||l.attachment,'已创建书目，但未确认 PDF。请在 Zotero 补充附件，再同步。');
          delete l.pending;
        }
        // A Zotero recognizer or extension can reparent the standalone PDF later.
        if(l.attachment&&l.attachment===l.key){
          const att=await api.item(l.attachment);
          if(att.data.parentItem)l.key=itemKey(att.data.parentItem);
        }
        const current=await api.item(l.key),row=describe(current);
        const changed=JSON.stringify(row)!==JSON.stringify(l.record);
        l.record=row;
        if(manual && l.attachment){
          const child=await api.item(l.attachment);
          ensure(l.key===l.attachment||child.data.parentItem===l.key,'附件所属条目已变更');
          const zhash=await fingerprint(await api.path(l.attachment)),local=await fingerprint(entity.pdfPath);
          ensure(zhash===local,zhash===l.hash?'工作台 PDF 有修改，已保留两端原件':local===l.hash?'Zotero 的 PDF 有修改，已保留两端原件':'两端 PDF 不一致，请分别核对');
          l.hash=local;
        }
        if(manual)delete l.problem;
        l.checked=now();
        const result={id,status:changed?'已刷新书目缓存':'已核对',problem:l.problem};
        if(row.kind!=='attachment'&&!l.problem){
          let {metadata}=await service.getDetails({paperId:id});
          const differences=()=>compareFields(config,l,metadata,row,current.data,api.info.writable);
          let fields=differences();
          if(!manual&&config.fill&&fields.some(f=>f.fill)){
            const choices=Object.fromEntries(fields.filter(f=>f.fill).map(f=>[f.key,'pull']));
            const {local}=buildChanges(fields,choices,metadata,row,current.data);
            ({metadata}=await service.updateDetails({paperId:id,revision:metadata.revision,...local}));
            fields=differences();
            result.status='已补齐工作台空白字段';
          }
          rememberMatches(l,metadata,row);
          result.differences=l.differences=fields.length;
          if(manual&&input.op==='sync'&&input.review===true&&fields.length){
            result.review=preview('merge',{id,key:l.key,attachment:l.attachment,revision:metadata.revision,
              version:current.version,signature:stamp(JSON.stringify(current.data)),config:JSON.stringify(config)},{fields});
          }
        }
        return result;
      }catch(e){
        l.problem=e instanceof ZoteroError?e.message:'本地文献不可用，请核对或解除关联';
        return {id,status:'需检查',problem:l.problem};
      }
    }
    if(input.op==='sync'||input.op==='auto'){
      if(paperId)readLink(paperId);
      const auto=input.op==='auto';
      const included=scope();
      ensure(!paperId||!included||included.has(paperId),'该文献不在所选同步范围内');
      const ids=Object.keys(links).filter(id=>links[id].server===server&&(!auto||!links[id].pending)&&(!included||included.has(id)));
      let list=paperId?[paperId]:ids;
      if(auto){if(!ids.length)return {};autoOffset%=ids.length;list=ids.slice(autoOffset,autoOffset+10);autoOffset+=list.length;}
      const result=[];
      for(const id of list){if(stopped)break;result.push(await reconcile(id,!auto));}
      state.lastSync=now();if(auto)state.lastAuto=state.lastSync;await save();return {result};
    }
    if(input.op==='applyMetadata'){
      const l=readLink(paperId);
      const {metadata}=await service.getDetails({paperId});
      ensure(config.policy==='cache'&&(!config.collectionId||scope().has(paperId)),'请根据当前同步设置预览字段');
      ensure(input.confirm===true&&l.record&&!l.pending&&!l.problem,'请先核对已关联的条目');
      ensure(metadata.revision===l.importedRevision||(!metadata.summary?.text&&!Object.keys(metadata.bibliography||{}).length),'本机书目或摘要已经编辑，保留原内容。可以从详情中手动复制。');
      const patch=paperMetadata(l.record);
      patch.bibliography={...metadata.bibliography,...patch.bibliography};
      const updated=await service.updateDetails({paperId,revision:metadata.revision,...patch});
      l.importedRevision=updated.metadata.revision;
      rememberMatches(l,updated.metadata,l.record);await save();
      return {ok:true};
    }
    if(input.op==='planExport'){
      ensure(typeof paperId==='string','请先选择文献');
      const {entity,metadata}=await service.getDetails({paperId});
      ensure(!links[paperId],'已有关联或上次导出结果未确认，请先检查同步列表');
      const standalone=input.mode==='standalone',target=await api.target(),withPdf=standalone||input.withPdf===true;
      ensure(target.writable&&(!withPdf||target.files),'请在 Zotero 中选中个人文库内可写的分类');
      const record=fromLocal(entity,metadata);
      if(input.title&&!standalone)record.title=String(input.title).trim().slice(0,1500);
      ensure(record.title,'请填写书目标题');
      if(input.includeAbstract!==true||standalone)delete record.abstractNote;
      const size=(await lstat(entity.pdfPath)).size;
      ensure(!withPdf||size<=100*1024*1024,'PDF 超过 100 MB，请仅导出书目');
      const check=await api.search({query:record.title.slice(0,100)});
      if(withPdf){
        const file=await lstat(entity.pdfPath);
        ensure(file.isFile()&&!file.isSymbolicLink()&&file.nlink===1,'请使用工作台中的普通 PDF 原件');
      }
      const source=withPdf?pathToFileURL(entity.pdfPath).href:null;
      const prior=withPdf?(await api.findAttachment(source)).map(r=>r.key):[];
      const duplicate=prior.length>0||check.rows.some(r=>foldName(r.title)===foldName(record.title));
      return preview('export',{paperId,target,record,withPdf,standalone,source,prior,revision:metadata.revision,hash:withPdf?await fingerprint(entity.pdfPath):null,duplicate},
        {target:target.name,title:record.title,withPdf,standalone,abstract:!!record.abstractNote,duplicate,size});
    }
    if(input.op==='export'){
      const p=usePlan('export'),id=p.paperId;
      ensure(!links[id]&&(!p.duplicate||input.allowDuplicate===true),'请确认可能重复的条目');
      const {entity,metadata}=await service.getDetails({paperId:id});
      ensure(p.revision===metadata.revision,'书目已修改，请重新预览');
      let bytes;
      if(p.withPdf){
        ensure(pathToFileURL(entity.pdfPath).href===p.source,'文件位置已变化，请重新预览');
        ensure(!(await api.findAttachment(p.source)).some(a=>!p.prior.includes(a.key)),'Zotero 已有新附件，请重新核对');
        const f=await lstat(entity.pdfPath);ensure(f.isFile()&&f.nlink===1&&f.size<=100*1024*1024,'PDF 超出大小限制或已变化');
        bytes=await readFile(entity.pdfPath);
        ensure(stamp(bytes)===p.hash&&bytes.toString('ascii',0,5)==='%PDF-','原文已修改，请重新预览');
      }
      ensure(sameTarget(p.target,await api.target()),'Zotero 的目标分类已切换，请重新预览');
      const marker='DSH Workbench: '+randomUUID();
      links[id]={server,pending:marker,withPdf:p.withPdf,...(p.standalone?{standalone:true,source:p.source,before:p.prior}:{}),hash:p.hash,checked:now(),problem:'等待核对导出结果'};
      await save();
      try{
        if(p.standalone)await api.standalone(bytes,p.source,p.record.title);
        else await api.send(p.record,bytes,marker,randomUUID(),p.source);
      }
      catch{throw new ZoteroError('导出未获完整确认。为避免重复，请先在「同步与关联」核对，勿重复导出。');}
      const result=await reconcile(id,true);await save();return result;
    }
    throw new ZoteroError('未知操作');
  }
  const bridge={
    get busy(){return running;},
    run(input){
      ensure(!stopped&&!blocked()&&!running,'正在处理其他文献操作，请稍后重试');
      running=true;
      const task=execute(input).finally(()=>{running=false;});
      drained=task.catch(()=>{});return task;
    },
    async stop(){stopped=true;authorization.abort();plans.clear();await drained;grant=undefined;}
  };
  return bridge;
}
