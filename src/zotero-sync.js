// Compare structured metadata, never filenames. The common ancestor is a
// per-field hash, so refreshing the local cache cannot erase a pending conflict.
import {createHash} from 'node:crypto';
import {ensure} from './zotero-local.js';

const names={title:'标题',author:'第一作者',year:'年份',abstract:'摘要'};
const hash=value=>createHash('sha256').update(value).digest('hex');
export function syncConfig(value={}){
  const {policy='cache',fields=['title','author','year'],collectionId='',recursive=true,interval=5}=value;
  ensure(['cache','zotero','workbench','merge'].includes(policy),'请选择同步方向');
  ensure(Array.isArray(fields)&&fields.every(k=>typeof k==='string'&&Object.hasOwn(names,k))&&
    (fields.length||policy==='cache'),'请至少选择一个同步字段');
  ensure(typeof collectionId==='string'&&(!collectionId||/^[a-f0-9-]{36}$/i.test(collectionId)),'请选择有效的专题');
  ensure([5,15,30,60].includes(interval),'同步间隔无效');
  const fill=value.fill===true&&['zotero','merge'].includes(policy);
  return {policy,fields:Object.keys(names).filter(k=>fields.includes(k)),collectionId,recursive:recursive===true,
    interval,fill,autoStart:value.autoStart===true};
}
function values(metadata,row){
  const b=metadata.bibliography||{};
  const local={title:b.originalTitle,year:b.year,author:b.firstAuthor,abstract:metadata.summary?.text};
  const remote={title:row.title===row.key?'':row.title,year:row.year,author:row.authors[0],abstract:row.abstract};
  return Object.keys(names).map(key=>({key,name:names[key],local:(local[key]||'').trim(),remote:(remote[key]||'').trim()}));
}
export function rememberMatches(link,metadata,row){
  if(row.kind==='attachment')return;
  link.common??={};
  for(const {key,local,remote} of values(metadata,row)){
    if(local===remote&&!row.oversized?.includes(key))link.common[key]=hash(local);
  }
}

// The workbench has only a year and one plain-text author. Do not replace a
// precise date, discard author name parts, or replace the list of coauthors.
function limitation(key,data){
  if(key==='year'&&data.date&&!/^\d{4}$/.test(data.date))return '已保留 Zotero 中的完整日期';
  if(key==='author'&&data.creators?.length){
    const first=data.creators[0];
    if(first.creatorType!=='author'||!first.name||first.firstName||first.lastName)return '已保留 Zotero 中的结构化作者';
  }
  return '';
}
export function compareFields(config,link,metadata,row,data,writable){
  if(config.policy==='cache'||['attachment','note','annotation'].includes(row.kind))return [];
  const rows=[];
  for(const field of values(metadata,row)){
    const {key,local,remote}=field;
    if(!config.fields.includes(key)||local===remote)continue;
    if(row.oversized?.includes(key)){
      rows.push({...field,choice:'skip',pull:false,push:false,reason:'字段过长，仅显示开头，不合并'});
      continue;
    }
    const base=link.common?.[key];
    const changedLocal=base&&hash(local)!==base,changedRemote=base&&hash(remote)!==base;
    const limit=limitation(key,data);
    const pull=config.policy!=='workbench'&&!!remote;
    const push=config.policy!=='zotero'&&!!local&&writable&&!limit;
    let reason='',choice='skip';
    if(config.policy==='zotero'&&pull)choice='pull';
    if(config.policy==='workbench'&&push)choice='push';
    if(config.policy==='merge'){
      if(base&&changedLocal&&changedRemote)reason='两端都已修改';
      else if(base&&changedLocal&&push)choice='push';
      else if(base&&changedRemote&&pull)choice='pull';
      else if(!base&&!local&&pull)choice='pull';
      else if(!base&&!remote&&push)choice='push';
      else if(!base&&local&&remote)reason='首次比较，两端不同';
    }
    if(config.policy!=='zotero'&&local&&!push)reason=writable?limit:'写回需要 Zotero 10 或更高版本';
    if(choice==='skip'&&!reason)reason='空值不会清除对方内容';
    rows.push({...field,pull,push,choice,reason,fill:pull&&!local&&(!base||base===hash(''))});
  }
  return rows;
}

// Only values read by the server at preview time can enter the patch. An
// arbitrary renderer-supplied item key, field name or string is never forwarded.
export function buildChanges(fields,choices,metadata,row,data){
  ensure(choices&&typeof choices==='object'&&!Array.isArray(choices)&&
    Object.keys(choices).every(key=>fields.some(f=>f.key===key)),'字段选择无效，请重新预览');
  const local={},remote={};
  for(const {key,pull,push,local:here,remote:there} of fields){
    const action=choices[key]??'skip';
    if(action==='skip')continue;
    ensure(action==='pull'&&pull||action==='push'&&push,'同步方向已变化，请重新预览');
    if(action==='pull'){
      if(key==='abstract'){local.summaryText=there;continue;}
      const b=local.bibliography??={...metadata.bibliography};
      if(key==='title')b.originalTitle=there;
      if(key==='year')b.year=there;
      if(key==='author'){b.firstAuthor=there;b.hasMoreAuthors=row.authors.length>1;}
    }else{
      if(key==='title')remote.title=here;
      if(key==='year')remote.date=here;
      if(key==='abstract')remote.abstractNote=here;
      if(key==='author')remote.creators=[{creatorType:'author',name:here},...(data.creators||[]).slice(1)];
    }
  }
  return {local,remote};
}
