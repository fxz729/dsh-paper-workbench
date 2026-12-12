import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';

const source=readFileSync(new URL('../lib/client.js',import.meta.url),'utf8');
for(const legacy of [false,true]){
 test('client registers once per evaluation '+(legacy?'after a legacy load':'in a fresh window'),()=>{
  const modules=[];
  const realm=vm.createContext({window:{__ModuleLoader__:{load:m=>modules.push(m)}}});
  if(legacy)vm.runInContext('const DPR_SYNC_SCROLL_KEY=1,DPR_PDF_CACHE_NAME=2,DPR_PDF_CACHE_PROTOCOL=3,DPR_PAPER_ID=4;',realm);
  for(let i=1;i<=5;i++){
   vm.runInContext(source,realm);
   assert.equal(modules.length,i);
   assert.equal(modules.at(-1).id,'@fxz729/dsh-paper-workbench');
   assert.equal(typeof modules.at(-1).factory,'function');
   assert.equal(vm.runInContext('typeof createDprDockReading',realm),'undefined');
  }
 });
}
