// Compatibility with DSH's existing reader navigation and rename contracts.
// The annotation notebook owns the actual data. The guard only coordinates saves.
;(()=>{
  const holds=new Set()
  let suspended=false,navigating=false
  const blocked=()=>suspended||navigating||holds.size>0||window.DprReaderInkBridge?.syncBlocked?.()===true
  async function flush(){
    const end=Date.now()+12000
    while(window.DprNativeTools?.inspect?.().saving&&Date.now()<end)await new Promise(r=>setTimeout(r,30))
    if(window.DprNativeAnnotationBusy?.())throw Error('批注尚未保存，请先完成或取消编辑')
  }
  function unlock(){document.dispatchEvent(new Event('dpr-annotation-lock'))}
  window.DprInk={
    flush,
    async beforeNavigate(){await flush();navigating=true},
    didNavigate(){navigating=false;unlock()},
    async prepareMutation(id){await flush();holds.add(id)},
    resumeMutation(id){holds.delete(id);unlock()},
    suspendSync(){suspended=true},
    async rejoinSync(){await flush()},
    resumeSync(){suspended=false;unlock()},
    remoteUpdateBlocked:blocked,
    inspect:()=>({navigation:blocked()}),
    ownsTool:()=>false
  }
})()
