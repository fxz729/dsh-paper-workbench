// Optional copy-only export. Notebook operations never depend on Python.
// A private staging directory keeps large PDFs off the process pipes.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, mkdtemp, readFile, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, extname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const driver=fileURLToPath(new URL('../runtime/pdf-annotations.py',import.meta.url));
export function annotationEngine(dataDir){
    return process.platform === 'win32'
        ? join(dirname(dataDir),'.venv-pdf2zh','Scripts','python.exe')
        : join(dirname(dataDir),'.venv-pdf2zh','bin','python');
}
export function hasAnnotationEngine(dataDir){return existsSync(annotationEngine(dataDir));}

const messages={
    'engine-missing':'导出带批注的 PDF 需要 PyMuPDF，请先准备 PDF 引擎。库内批注可继续使用。',
    invalid:'无法导出，请检查文献、批注页码和标记内容。',
    protected:'签名、加密或受保护的 PDF 暂不支持导出批注副本。',
    conflict:'导出期间原文发生变化，请重新打开文献后再试。',
    io:'批注副本导出失败，请检查 PDF 引擎和可用空间。原文件未修改。',
    cleanup:'无法清理导出缓存，请检查临时目录的文件占用。原文件未修改。'
};
function failure(code){return Object.assign(new Error(messages[code]),{code});}
async function fileVersion(path){
    const st=await lstat(path,{bigint:true});
    if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1n)throw failure('invalid');
    return [st.dev,st.ino,st.size,st.ctimeNs,st.mtimeNs].join(':');
}
async function exportCopy(python,destination,payload){
    await new Promise((resolve,reject)=>{
        const child=spawn(python,['-I','-B',driver,'--export',destination],{
            windowsHide:true,shell:false,stdio:['pipe','ignore','ignore']
        });
        // Wait for close even on timeout, so the output handle closes before cleanup.
        let aborted=false;
        const timer=setTimeout(()=>{aborted=true;child.kill();},120000);
        child.once('error',()=>{aborted=true;});
        child.stdin.once('error',()=>{/* A Python startup failure may close stdin early. */});
        child.once('close',code=>{
            clearTimeout(timer);
            if(!aborted&&code===0)resolve();
            else reject(failure(aborted?'io':({2:'invalid',3:'protected',4:'engine-missing'})[code]||'io'));
        });
        child.stdin.end(payload);
    });
}
async function discard(directory,destination){
    for(let attempt=0;attempt<5;attempt++){
        try{
            await rm(destination,{force:true});
            await rmdir(directory);
            return;
        }catch{
            if(attempt===4)throw failure('cleanup');
            await delay(60*(attempt+1));
        }
    }
}
export async function exportAnnotatedPdf(ref,dataDir,items,pythonOverride){
    const python=pythonOverride||annotationEngine(dataDir);
    if(!existsSync(python))throw failure('engine-missing');
    const pdfPath=ref?.pdfPath;
    if(typeof pdfPath!=='string'||!isAbsolute(pdfPath)||extname(pdfPath).toLowerCase()!=='.pdf'||
       !Array.isArray(items)||items.length>10000)throw failure('invalid');
    // Capture the supplied snapshot before any async work. Never put the
    // document path or annotation text in command-line arguments or logs.
    let payload;
    try{payload=Buffer.from(JSON.stringify({pdfPath,items}));}
    catch{throw failure('invalid');}
    if(payload.length>17*1024*1024)throw failure('invalid');
    let work,destination;
    try{
        const before=await fileVersion(pdfPath);
        work=await mkdtemp(join(tmpdir(),'dsh-notes-copy-'));
        destination=join(work,'export.pdf');
        await exportCopy(python,destination,payload);
        await fileVersion(destination);
        const result=await readFile(destination);
        if(result.toString('ascii',0,5)!=='%PDF-')throw failure('io');
        if(await fileVersion(pdfPath)!==before)throw failure('conflict');
        return result;
    }catch(error){
        if(Object.hasOwn(messages,error?.code))throw error;
        throw failure('io');
    }finally{
        if(work)await discard(work,destination);
    }
}
