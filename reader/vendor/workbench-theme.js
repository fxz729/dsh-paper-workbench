;(() => {
  const themes={
    slate:['雾蓝','#495e77','#b7c8df'], pine:['松石','#3e655d','#aacfc1'], iris:['鸢尾','#645879','#d0c0e3'],
    clay:['陶土','#865643','#dfbaa7'], ink:['石墨','#53565c','#c7cbd0']
  }
  const dark=matchMedia('(prefers-color-scheme: dark)')
  function apply(doc=document) {
    let id='slate'
    try{id=localStorage.getItem('dpr.ui.theme')||id}catch{}
    const colors=Object.hasOwn(themes,id)?themes[id]:themes.slate
    const accent=colors[dark.matches?2:1],base=dark.matches?'#1d2227':'#ffffff'
    const mix=p=>'color-mix(in srgb,'+accent+' '+p+'%,'+base+')'
    const wash=mix(dark.matches?15:9)
    const vars={'accent':accent,'accent-ink':dark.matches?'#162126':'white','bg':mix(4),'wash':wash,'accent-soft':wash,'paper':mix(4),'border':mix(dark.matches?24:19),'reader-menu-accent':accent,'reader-menu-wash':wash}
    for(const [key,v] of Object.entries(vars))doc.documentElement.style.setProperty('--'+key,v)
    if(doc===document){
      const frame=document.getElementById('zotero-frame')
      if(frame?.contentDocument)apply(frame.contentDocument)
      for(const btn of document.querySelectorAll('[data-theme-option]'))btn.setAttribute('aria-pressed',String(btn.dataset.themeOption===id))
    }
  }
  window.dprPalette={themes,apply}
  apply()
  dark.addEventListener('change',()=>apply())
  window.addEventListener('storage',e=>{if(e.key==='dpr.ui.theme')apply()})
})()
