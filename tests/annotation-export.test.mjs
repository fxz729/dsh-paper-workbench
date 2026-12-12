import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,writeFile,readdir,rm,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createDemoPdf} from '../examples/generate-demo.mjs';
import {exportAnnotatedPdf} from '../src/pdf-annotations.js';

const python=process.env.DPR_ANNOTATION_PYTHON||
  (process.env.DPR_ANNOTATION_VENV&&join(process.env.DPR_ANNOTATION_VENV,process.platform==='win32'?'Scripts/python.exe':'bin/python'));
const engine={skip:python?false:'Set DPR_ANNOTATION_VENV to an isolated environment containing PyMuPDF'};
async function fixture(t){
  const root=await mkdtemp(join(tmpdir(),'dpr-export-test-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const dataDir=join(root,'library'),pdfPath=join(dataDir,'公开 样本.pdf');
  await mkdir(dataDir);
  const original=createDemoPdf();
  await writeFile(pdfPath,original);
  const before=await stat(pdfPath,{bigint:true});
  const preserved=async()=>{
    assert.deepEqual(await readFile(pdfPath),original);
    const after=await stat(pdfPath,{bigint:true});
    for(const key of ['dev','ino','mtimeNs','ctimeNs','size'])assert.equal(before[key],after[key]);
    assert.deepEqual(await readdir(dataDir),['公开 样本.pdf']);
  };
  return {root,dataDir,pdfPath,preserved};
}
const marks=['highlight','underline','rectangle','ellipse','line','arrow','ink','marker','note','freetext'].map((type,i)=>{
  const page=1+Math.floor(i/4),y=500-65*(i%4);
  return {id:'dpr-sample-'+i,type,page,color:'#338168',width:2,opacity:.8,note:'核对第 '+page+' 页 · '+type,
    rects:[[70,y,304,y+36]],points:['line','arrow','ink','marker'].includes(type)?[[70,y],[180,y+20],[304,y+36]]:[]};
});
const inspect=async path=>{
  const code=[
    'import json, pymupdf, sys',
    'with pymupdf.open(sys.argv[1]) as doc:',
    '    rows = [[a.info["id"], a.info["content"], a.type[1], p.number+1] for p in doc for a in p.annots()]',
    '    print(json.dumps([len(doc), rows], ensure_ascii=True))'
  ].join('\n');
  return JSON.parse((await promisify(execFile)(python,['-I','-B','-c',code,path],{windowsHide:true})).stdout);
};
test('An unavailable export engine leaves the source and notebook folder untouched',async t=>{
  const f=await fixture(t);
  await assert.rejects(exportAnnotatedPdf(f,f.dataDir,marks,join(f.root,'absent')),{code:'engine-missing'});
  await f.preserved();
});
test('The optional PDF copy contains all ten annotation kinds, including Unicode and multi-line highlights',engine,async t=>{
  const f=await fixture(t),items=structuredClone(marks);
  items[0].rects.push([71,481,279,496]);
  const result=await exportAnnotatedPdf(f,f.dataDir,items,python);
  assert.ok(Buffer.isBuffer(result));assert.equal(result.subarray(0,5).toString(),'%PDF-');
  const copy=join(f.root,'annotated.pdf');await writeFile(copy,result);
  const [pages,rows]=await inspect(copy);
  assert.equal(pages,3);
  assert.deepEqual(rows,marks.map((m,i)=>[m.id,m.note,['Highlight','Underline','Square','Circle','Line','Line','Ink','Ink','Text','FreeText'][i],m.page]));
  await f.preserved();
  const extra={...marks[8],id:'dpr-extra',note:'新增便笺'};
  const next=await exportAnnotatedPdf({pdfPath:copy},f.root,[extra],python);
  const another=join(f.root,'second.pdf');await writeFile(another,next);
  const [,combined]=await inspect(another);
  assert.equal(combined.length,11);
  assert.ok(combined.some(row=>row[0]===extra.id&&row[1]===extra.note));
  assert.deepEqual(await readFile(copy),result);
});
test('Bad annotation geometry, duplicates and unsupported documents fail closed',engine,async t=>{
  const f=await fixture(t),first=marks[0];
  for(const items of [[first,first],[{...first,page:4}],[{...first,rects:[[1,2,1,3]]}],[{...first,type:'other'}]]){
    await assert.rejects(exportAnnotatedPdf(f,f.dataDir,items,python),{code:'invalid'});
  }
  const protectedFile=join(f.root,'protected.pdf');
  await promisify(execFile)(python,['-I','-B','-c',
    'import pymupdf,sys; d=pymupdf.open(sys.argv[1]); d.save(sys.argv[2],encryption=pymupdf.PDF_ENCRYPT_AES_256,user_pw="sample-only",owner_pw="sample-owner"); d.close()',
    f.pdfPath,protectedFile],{windowsHide:true});
  const bytes=await readFile(protectedFile);
  await assert.rejects(exportAnnotatedPdf({pdfPath:protectedFile},f.root,[first],python),{code:'protected'});
  assert.deepEqual(await readFile(protectedFile),bytes);
  await f.preserved();
});
