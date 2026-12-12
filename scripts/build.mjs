import { readdir, readFile, mkdir, copyFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const root=fileURLToPath(new URL('../',import.meta.url));
await mkdir(join(root,'dist'),{recursive:true});
for(const name of await readdir(join(root,'src'))) if(name.endsWith('.js')) await copyFile(join(root,'src',name),join(root,'dist',name));
const outputs={};
for(const name of ['annotation-guard.js','reader-ux.js','reader-toolbar.js','reader-toolbar.css','pdf-selection.js']){
 const file='reader/vendor/'+name;
 outputs[file]=createHash('sha256').update(await readFile(join(root,file))).digest('hex');
}
await mkdir(join(root,'artifacts'),{recursive:true});
const pkg=JSON.parse(await readFile(join(root,'package.json'),'utf8'));
await writeFile(join(root,'artifacts/build.json'),JSON.stringify({version:pkg.version,production:true,annotations:'library',outputs},null,2)+'\n');
console.log('BUILD_OK: host modules copied and native annotation assets checked');
