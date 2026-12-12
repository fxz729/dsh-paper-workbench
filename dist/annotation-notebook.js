// Standard PDF-coordinate annotations, stored independently of the PDF. File
// paths are deliberately absent from the identity so library moves and paper
// renames do not detach notes. A replacement PDF gets a different identity.
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, unlink } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { canonicalRoot, validateLegacySegment } from './collection-paths.js';
import { decodeVariant } from './translation-languages.js';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const itemId = /^dpr-[A-Za-z0-9-]{1,80}$/;
const types = new Set(['highlight','underline','rectangle','ellipse','line','arrow','ink','marker','note','freetext']);
const withPoints = new Set(['line','arrow','ink','marker']);
const hash = value => createHash('sha256').update(value).digest('hex');
const stamp = st => [st.dev,st.ino,st.size,st.ctimeNs,st.mtimeNs,st.birthtimeNs].join(':');
const same = (a,b) => a.dev === b.dev && a.ino === b.ino;
const MAX_BYTES = 16*1024*1024, MAX_ITEMS = 10000;
const READ = constants.O_RDONLY | (constants.O_NOFOLLOW || 0);
const fingerprints = new Map();
class Failure extends Error {
  constructor(code, message) { super(message); this.code=code; }
}
function check(ok, message='批注信息无效，请检查页码、标记或内容。') {
  if (!ok) throw new Failure('invalid',message);
}
function unchanged(ok) {
  if (!ok) throw new Failure('conflict','原文或批注已变化，当前修改未保存。请刷新后核对。');
}
function object(value, keys) {
  check(value && typeof value==='object' && !Array.isArray(value) &&
    [Object.prototype,null].includes(Object.getPrototypeOf(value)) &&
    Reflect.ownKeys(value).every(k=>keys.includes(k) && 'value' in Object.getOwnPropertyDescriptor(value,k)));
}
const number = n => Number.isFinite(n) && Math.abs(n)<1000000;
function geometry(rows, dimensions, min, max) {
  check(Array.isArray(rows) && rows.length>=min && rows.length<=max);
  return Array.from(rows,row=>{
    check(Array.isArray(row) && row.length===dimensions);
    const copy=Array.from(row);
    check(copy.every(number) && (dimensions!==4 || (copy[0]!==copy[2] && copy[1]!==copy[3])));
    return copy;
  });
}
function annotation(value, pages=Number.MAX_SAFE_INTEGER) {
  object(value,['id','type','page','color','width','opacity','rects','points','note']);
  const {id,type,page,color='#ffcc00',width=2,opacity=.5,note=''}=value;
  check(typeof id==='string' && itemId.test(id) && types.has(type));
  check(Number.isSafeInteger(page) && page>=1 && page<=pages);
  check(typeof color==='string' && /^#[0-9a-f]{6}$/i.test(color));
  check(typeof note==='string' && note.length<=10000 && note.isWellFormed() && !note.includes('\0'));
  check(number(width) && width>=.1 && width<=30 && number(opacity) && opacity>=0 && opacity<=1);
  const rects=geometry(value.rects,4,1,1000);
  const points=geometry(value.points===undefined?[]:value.points,2,withPoints.has(type)?2:0,10000);
  return {id,type,page,color:color.toLowerCase(),width,opacity,rects,points,note};
}
function parseRequest(input, paperId, variant) {
  object(input,['paperId','collectionId','topic','name','variant','action','version','item','id']);
  check(input.paperId===undefined || input.paperId===paperId);
  check(input.variant===undefined || input.variant===variant);
  check(input.collectionId===undefined || typeof input.collectionId==='string' && uuid.test(input.collectionId));
  for(const k of ['topic','name'])check(input[k]===undefined || typeof input[k]==='string' && input[k].length<=2048 && !input[k].includes('\0'));
  const {action='read',version,id}=input;
  if(action==='read'){check(id===undefined && input.item===undefined && version===undefined);return {action};}
  check(typeof version==='string' && /^[0-9a-f]{64}$/.test(version));
  if(action==='upsert'){check(id===undefined);return {action,version,item:annotation(input.item)};}
  check(action==='delete' && input.item===undefined && typeof id==='string' && itemId.test(id));
  return {action,id,version};
}
async function regular(path, optional=false) {
  let st;
  try { st=await lstat(path,{bigint:true}); }
  catch(error){ if(optional && error.code==='ENOENT')return null; throw error; }
  check(st.isFile() && !st.isSymbolicLink() && st.nlink===1n,'请使用文献库内的常规文件。');
  return st;
}
async function directory(path, optional=false) {
  let st;
  try { st=await lstat(path,{bigint:true}); }
  catch(error){ if(optional && error.code==='ENOENT')return null; throw error; }
  check(st.isDirectory() && !st.isSymbolicLink() && relative(path,await realpath(path))==='','批注目录无效，未读取或覆盖。');
  return st;
}
async function sourceStat(root,file) {
  const rel=relative(root,file);
  check(rel && !isAbsolute(rel) && rel!=='..' && !rel.startsWith('..'+sep));
  const names=rel.split(sep);
  let parent=root;
  for(const [index,part] of names.entries()) {
    try {validateLegacySegment(part);}catch{check(false);}
    if(index<names.length-1){
      parent=join(parent,part);
      const st=await lstat(parent);check(st.isDirectory() && !st.isSymbolicLink());
    }
  }
  check(relative(file,await realpath(file))==='');
  return regular(file);
}
async function identify(root,file) {
  const initial=await sourceStat(root,file);
  const key=stamp(initial);
  const cached=fingerprints.get(file);
  if(cached && cached.stamp===key)return cached;
  const handle=await open(file,READ);
  const digest=createHash('sha256');
  try{
    unchanged(stamp(await handle.stat({bigint:true}))===key);
    const header=Buffer.alloc(1024);
    const {bytesRead}=await handle.read(header,0,header.length,0);
    check(header.subarray(0,bytesRead).includes(Buffer.from('%PDF-')),'未找到有效的 PDF 文件头。');
    for await(const data of handle.createReadStream({autoClose:false,start:0}))digest.update(data);
    unchanged(stamp(await handle.stat({bigint:true}))===key);
  }finally{await handle.close();}
  unchanged(stamp(await sourceStat(root,file))===key);
  const info={stamp:key,sha256:digest.digest('hex')};
  if(fingerprints.size>=128)fingerprints.delete(fingerprints.keys().next().value);
  fingerprints.set(file,info);
  return info;
}
async function pageCount(file,info) {
  if(info.pages)return info.pages;
  const {getDocument}=await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task=getDocument({url:pathToFileURL(file),disableAutoFetch:true,disableStream:true,disableFontFace:true,isEvalSupported:false,verbosity:0});
  try{
    const doc=await task.promise;
    check(Number.isSafeInteger(doc.numPages) && doc.numPages>0);
    info.pages=doc.numPages;
    return info.pages;
  }catch{throw new Failure('invalid','无法核对 PDF 页数，请检查文件或加密状态。');}
  finally{await task.destroy().catch(()=>{});}
}
function serialize(identity,items) {
  const record={format:1,...identity,revision:randomUUID(),items};
  const body=Buffer.from(JSON.stringify({...record,checksum:hash(JSON.stringify(record))}));
  check(body.length<=MAX_BYTES && items.length<=MAX_ITEMS,'此版本的批注已达到保存上限，请先导出备份。');
  return body;
}
async function readRecord(path,identity,info,pdf) {
  const stat=await regular(path,true);
  if(!stat)return {version:hash(JSON.stringify(identity)),items:[],storage:'library'};
  const invalid='本地批注文件异常，已保留原文件，请检查备份。';
  check(stat.size>0n && stat.size<=BigInt(MAX_BYTES),invalid);
  const handle=await open(path,READ);
  const bytes=Buffer.alloc(Number(stat.size)+1);
  try{
    unchanged(stamp(await handle.stat({bigint:true}))===stamp(stat));
    let pos=0;
    while(pos<bytes.length){
      const {bytesRead}=await handle.read(bytes,pos,bytes.length-pos,pos);
      if(!bytesRead)break;
      pos+=bytesRead;
    }
    unchanged(pos===Number(stat.size) && stamp(await handle.stat({bigint:true}))===stamp(stat));
  }finally{await handle.close();}
  unchanged(stamp(await regular(path))===stamp(stat));
  const data=bytes.subarray(0,-1);
  let envelope;
  try {envelope=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(data));}
  catch{check(false,invalid);}
  object(envelope,['format','paperId','variant','fingerprint','revision','items','checksum']);
  const {checksum,...payload}=envelope;
  check(envelope.format===1 && typeof envelope.revision==='string' && uuid.test(envelope.revision) &&
    Object.entries(identity).every(([k,v])=>envelope[k]===v) &&
    Array.isArray(envelope.items) && envelope.items.length<=MAX_ITEMS && checksum===hash(JSON.stringify(payload)),invalid);
  const pages=envelope.items.length?await pageCount(pdf,info):0;
  const items=envelope.items.map(item=>annotation(item,pages));
  check(new Set(items.map(i=>i.id)).size===items.length,invalid);
  return {version:hash(data),items,storage:'library'};
}
async function discard(path,owner) {
  if(!owner)return;
  try{const st=await regular(path,true);if(st && same(st,owner))await unlink(path);}catch{}
}
async function perform(ref,dataDir,request){
  const {paperId,variant='orig',pdfPath}=ref||{};
  check(typeof paperId==='string' && uuid.test(paperId) && typeof variant==='string');
  try{decodeVariant(variant);}catch{check(false);}
  check(typeof dataDir==='string' && isAbsolute(dataDir) && typeof pdfPath==='string' && isAbsolute(pdfPath) &&
    extname(pdfPath).toLowerCase()==='.pdf' && !pdfPath.includes('\0') && !pdfPath.split(/[\\/]/).includes('..'));
  // Copy validated input before yielding to disk operations.
  const operation=parseRequest(request,paperId,variant);
  let root;
  try{root=canonicalRoot(dataDir);}catch{check(false,'文献目录无效。');}
  const pdf=resolve(pdfPath);
  const info=await identify(root,pdf);
  const identity={paperId,variant,fingerprint:info.sha256};
  const dir=join(root,'.dpr-annotations');
  const path=join(dir,hash(JSON.stringify(identity))+'.json');
  const writing=operation.action!=='read';
  let folder=await directory(dir,true);
  if(!folder && writing){
    try{await mkdir(dir,{mode:0o700});}catch(e){if(e.code!=='EEXIST')throw e;}
    folder=await directory(dir);
  }
  const existing=await readRecord(path,identity,info,pdf);
  if(!writing){
    unchanged(stamp(await sourceStat(root,pdf))===info.stamp);
    return existing;
  }
  unchanged(existing.version===operation.version);
  const items=existing.items;
  const id=operation.item?.id??operation.id,index=items.findIndex(i=>i.id===id);
  if(operation.action==='delete'){
    unchanged(index!==-1);items.splice(index,1);
  }else{
    check(operation.item.page<=await pageCount(pdf,info));
    if(index!==-1)items[index]=operation.item;else items.push(operation.item);
  }
  const bytes=serialize(identity,items);
  const lockPath=path+'.lock',tmp=join(dir,'.'+randomUUID()+'.tmp');
  let lock,lockOwner,handle,tmpOwner;
  try{
    unchanged(same(folder,await directory(dir)));
    try{lock=await open(lockPath,'wx',0o600);}catch(e){if(e.code==='EEXIST')unchanged(false);throw e;}
    lockOwner=await lock.stat({bigint:true});
    handle=await open(tmp,'wx',0o600);tmpOwner=await handle.stat({bigint:true});
    await handle.writeFile(bytes);await handle.sync();await handle.close();handle=null;
    unchanged(same(folder,await directory(dir)));
    unchanged((await readRecord(path,identity,info,pdf)).version===operation.version);
    unchanged(stamp(await sourceStat(root,pdf))===info.stamp);
    unchanged(same(tmpOwner,await regular(tmp)));
    await rename(tmp,path);tmpOwner=null;
    return {version:hash(bytes),items,storage:'library'};
  }finally{
    await handle?.close().catch(()=>{});await discard(tmp,tmpOwner);
    await lock?.close().catch(()=>{});await discard(lockPath,lockOwner);
  }
}
export async function notebookAnnotations(ref,dataDir,request={action:'read'}){
  try{return await perform(ref,dataDir,request);}
  catch(error){
    if(error instanceof Failure)return {error:error.message,code:error.code};
    return {error:'本地批注读写失败，请检查文件占用和目录权限。原 PDF 未修改。',code:'io'};
  }
}
