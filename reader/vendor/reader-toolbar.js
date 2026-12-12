// A single native toolbar for text selection, panning and library annotations.
(() => {
  'use strict';
  const get=id=>document.getElementById(id),strip=get('dpr-annotation-strip');
  if(!strip||strip.hasAttribute('data-unified'))return;
  const readPreference=(id,fallback)=>{try{return localStorage.getItem('dpr.reader.'+id)||fallback;}catch{return fallback;}};
  const remember=(id,value)=>{try{localStorage.setItem('dpr.reader.'+id,value);}catch{/* Session-only if storage is unavailable. */}};
  const icons={
    select:'M6 3h4m-2 0v18m-2 0h4m4-14h6m-6 5h6m-6 5h4',
    move:'M6 12V6a2 2 0 0 1 4 0v5-7a2 2 0 1 1 4 0v7-5a2 2 0 1 1 4 0v6-3a2 2 0 1 1 4 0v5c0 5-3 8-8 8h-2c-3 0-5-2-7-5l-3-5a2 2 0 0 1 3-2l3 4',
    highlight:'m3 16 4-4 5 5-4 4H3l2-3zm4-4 9-10 6 6-10 9m1 4h8',
    underline:'M6 3v8a6 6 0 0 0 12 0V3M4 21h16',
    note:'M3 3h18v12l-6 6H3zM15 21v-6h6M7 8h10M7 12h5',
    freetext:'M4 7V4h16v3M12 4v16M8 20h8',
    ink:'m3 21 2-7L17 2l5 5L10 19Zm2-7 5 5M14 5l5 5',
    marker:'m3 14 9-11 8 7-9 11zM3 21h5',
    line:'M4 20 20 4',arrow:'M4 20 20 4M10 4h10v10',
    rectangle:'M3 5h18v14H3z',ellipse:'M22 12a10 8 0 1 1-20 0 10 8 0 1 1 20 0',
    'select-mark':'M5 3v17l5-5 4 7 3-2-4-7h7z',
    undo:'m9 4-6 6 6 6m-6-6h11a7 7 0 0 1 7 7v2',
    redo:'m15 4 6 6-6 6m6-6H10a7 7 0 0 0-7 7v2',
    list:'M8 5h13M8 12h13M8 19h13M3 5h.5M3 12h.5M3 19h.5'
  };
  function node(tag,cls,text){
    const el=document.createElement(tag);
    if(cls)el.className=cls;
    if(text)el.textContent=text;
    return el;
  }
  function group(id,label){
    const el=node('div','dpr-tool-group');el.id=id;
    el.setAttribute('role','group');el.setAttribute('aria-label',label);
    return el;
  }
  function icon(name){
    const ns='http://www.w3.org/2000/svg',svg=document.createElementNS(ns,'svg'),path=document.createElementNS(ns,'path');
    for(const [k,v] of Object.entries({viewBox:'0 0 24 24',fill:'none',stroke:'currentColor','stroke-width':'1.75','stroke-linecap':'round','stroke-linejoin':'round','aria-hidden':'true'}))svg.setAttribute(k,v);
    path.setAttribute('d',icons[name]);svg.append(path);return svg;
  }
  function button(key,label,title,existing){
    const btn=existing||node('button');btn.type='button';btn.classList.add('dpr-tool');
    btn.setAttribute('aria-label',label);btn.title=title||label;
    btn.replaceChildren(icon(key),node('span','dpr-tool-caption',label));return btn;
  }
  const press=(b,v)=>b.setAttribute('aria-pressed',String(v));
  const dispatch=(el,value,event='change')=>{el.value=value;el.dispatchEvent(new Event(event,{bubbles:true}));};
  const message=(text,ms=3800)=>{if(typeof toast==='function')toast(text,ms);};
  const mode=get('interaction-mode'),tool=get('annotation-tool'),panel=get('annotation-panel');
  const api=window.DprNativeTools;
  const modes=group('dpr-reader-modes','鼠标模式');
  const native=group('dpr-pdf-toolbar','文献批注'),pdfActions=group('dpr-pdf-actions','批注管理');
  const status=node('span','dpr-tool-status'),toggle=node('button','dpr-ink-toggle');
  const custom=get('annotation-color'),width=get('annotation-width'),list=get('annotation-open');
  if(!mode||!tool||!panel||!api||!list||!custom||!width)return;
  let open=readPreference('notes-expanded','0')==='1',intent=0;
  function canSwitch(allowDraft=false){
    const s=api.inspect();
    if(s.saving||s.gesture||s.blocked){message('正在保存或切换文献，请稍候');return false;}
    if(s.draft&&!allowDraft){
      panel.classList.add('on');message('请先完成当前批注，草稿已保留');return false;
    }
    return true;
  }
  function reading(kind='select'){
    ++intent;
    if(!canSwitch(true))return;
    if(tool.value!=='none')dispatch(tool,'none');
    if(mode.value!==kind)dispatch(mode,kind);
    render();
  }
  function expand(on,persist=true){
    if(!on&&api.inspect().gesture)return;
    ++intent;
    open=on;
    if(!on&&tool.value!=='none')dispatch(tool,'none');
    if(persist)remember('notes-expanded',on?'1':'0');
    render();
  }
  toggle.type='button';toggle.setAttribute('aria-controls',native.id);
  toggle.onclick=()=>expand(!open);
  window.addEventListener('storage',e=>{
    if(e.key==='dpr.reader.notes-expanded')expand(e.newValue==='1',false);
  });
  async function annotate(key){
    if(!canSwitch())return;
    if(tool.value===key){reading();return;}
    const action=++intent;
    try{
      if(!api.inspect().ready)await api.prepare();
      if(action!==intent||!open||!canSwitch())return;
      dispatch(tool,key);
    }catch(e){
      if(action===intent){
        reading();
        message('批注暂不可用 · '+(e.message||'请重新打开文献'),5500);
      }
    }
    render();
  }
  for(const [key,label,title] of [['select','选字','选中文字、提问或摘录 · Esc'],['move','手型','拖动画面 · 选字时按住空格也可平移']]){
    const btn=button(key,label,title);btn.dataset.readerMode=key;btn.onclick=()=>reading(key);modes.append(btn);
  }
  const mark=group('dpr-pdf-mark','文本与便笺'),shapes=group('dpr-pdf-shapes','绘图'),style=group('dpr-pdf-style','批注样式');
  for(const [key,label,title] of [
    ['highlight','高亮','选中文字高亮'],['underline','下划线','给选中文字加下划线'],['note','便笺','点击页面添加便笺'],
    ['freetext','文字','拖出文字框，直接在页面插入文字'],['select-mark','编辑','点击已有标记进行编辑，按 Delete 删除'],
    ['ink','画笔','手写批注'],['marker','荧光笔','自由绘制半透明笔迹'],['line','直线'],['arrow','箭头'],['rectangle','矩形'],['ellipse','椭圆']
  ]){
    const btn=button(key,label,title||label);btn.dataset.pdfTool=key;btn.onclick=()=>void annotate(key);
    (mark.children.length<5?mark:shapes).append(btn);
  }
  for(const [color,name] of [['#ffc400','琥珀'],['#bf4d55','砖红'],['#4879bf','靛蓝'],['#338168','松绿'],['#303841','墨黑']]){
    const btn=node('button','dpr-pdf-swatch');btn.type='button';btn.title=name;
    btn.dataset.pdfSwatch=color;btn.setAttribute('aria-label','批注颜色 · '+name);btn.style.setProperty('--swatch',color);
    btn.onclick=()=>{dispatch(custom,color,'input');custom.dispatchEvent(new Event('change',{bubbles:true}));};style.append(btn);
  }
  const palette=node('button','dpr-tool');palette.type='button';palette.id='dpr-pdf-palette';
  palette.setAttribute('aria-label','批注颜色与笔宽');palette.setAttribute('aria-controls',style.id);
  function openPalette(on){
    style.classList.toggle('is-open',on);palette.setAttribute('aria-expanded',String(on));
  }
  openPalette(false);
  palette.onclick=()=>openPalette(!style.classList.contains('is-open'));
  document.addEventListener('pointerdown',e=>{
    if(style.classList.contains('is-open')&&!palette.contains(e.target)&&!style.contains(e.target))openPalette(false);
  },true);
  function updateStyle(){
    for(const btn of style.querySelectorAll('button'))press(btn,btn.dataset.pdfSwatch===custom.value);
    palette.style.setProperty('--swatch',custom.value);palette.textContent=width.value||'2';
    palette.title='批注颜色与笔宽 · '+custom.value+' / '+palette.textContent+' 点';
  }
  const savedColor=readPreference('pdf-color',''),savedSize=Number(readPreference('pdf-width',''));
  if(/^#[a-f0-9]{6}$/i.test(savedColor))custom.value=savedColor;
  if(savedSize>=1&&savedSize<=20)width.value=String(savedSize);
  custom.title='自定义批注颜色';custom.addEventListener('input',updateStyle);
  custom.addEventListener('change',()=>remember('pdf-color',custom.value));
  width.title='笔宽，单位为 PDF 点';width.step='0.5';
  width.addEventListener('change',()=>{
    width.value=String(Math.max(1,Math.min(20,Number(width.value)||2)));
    remember('pdf-width',width.value);updateStyle();
  });
  const size=node('label','dpr-width','笔宽');size.append(width);
  style.append(custom,size);native.append(mark,shapes,palette,style);
  status.setAttribute('role','status');pdfActions.append(status);
  for(const [id,key,name] of [['annotation-undo','undo','撤销'],['annotation-redo','redo','重做'],['annotation-open','list','批注列表']]){
    const btn=get(id);button(key,name,btn.title||name,btn);pdfActions.append(btn);
  }
  strip.append(toggle,modes,native,pdfActions);
  strip.dataset.unified='true';
  strip.setAttribute('aria-label','笔记与阅读工具');
  list.setAttribute('aria-controls',panel.id);
  // The PDF interaction code still reads these same selects and change events.
  get('reader-tools').hidden=true;
  function render(){
    const s=api.inspect();
    strip.dataset.expanded=String(open);
    const active=tool.value!=='none';
    document.documentElement.dataset.readerPointer=mode.value==='move'?'move':tool.value==='select-mark'?'mark':
      ['none','highlight','underline'].includes(tool.value)?'text':'shape';
    for(const btn of modes.children)press(btn,!active&&mode.value===btn.dataset.readerMode);
    toggle.setAttribute('aria-expanded',String(open));
    const label=open?'收起笔记工具':'展开笔记工具';
    if(toggle.textContent!==label)toggle.textContent=label;
    toggle.title=label;toggle.setAttribute('aria-label',label);
    native.hidden=!open;
    if(!open&&style.classList.contains('is-open'))openPalette(false);
    for(const btn of native.querySelectorAll('[data-pdf-tool]'))press(btn,btn.dataset.pdfTool===tool.value);
    const text=s.saving?'正在保存…':s.draft?'正在编辑':s.loading?'载入批注…':s.error?'批注不可用':s.ready?
      s.count?s.count+' 条批注':'保存到文献库':'';
    if(status.textContent!==text)status.textContent=text;
    status.classList.toggle('attention',!!s.error||s.draft);
    status.title=s.error||'批注随本篇文献保存在库中，重新打开后可继续编辑。';
    list.setAttribute('aria-expanded',String(panel.classList.contains('on')));
    list.title='批注列表 · '+(s.count||0)+' 条';
    updateStyle();
  }
  const entries=get('annotation-list');
  if(entries&&!panel.querySelector('input[type=search]')){
    const search=node('input');search.type='search';search.id='annotation-filter';
    search.placeholder='筛选页码、类型或批注内容';search.setAttribute('aria-label','筛选批注');
    const noMatches=node('p','','没有匹配的批注');
    entries.before(search);entries.after(noMatches);
    const filter=()=>{
      const buttons=[...entries.querySelectorAll('button')],query=search.value.trim().toLowerCase();
      search.hidden=!query&&buttons.length<5;
      for(const btn of buttons)btn.hidden=!!query&&!btn.textContent.toLowerCase().includes(query);
      noMatches.hidden=!query||buttons.some(btn=>!btn.hidden);
    };
    search.addEventListener('input',filter);
    new MutationObserver(filter).observe(entries,{childList:true});
    filter();
  }
  new MutationObserver(render).observe(panel,{attributes:true,attributeFilter:['class']});
  document.addEventListener('dpr-native-tools',render);
  mode.addEventListener('change',render);tool.addEventListener('change',render);
  document.addEventListener('keydown',e=>{
    if(e.key==='Escape'&&style.classList.contains('is-open')){openPalette(false);palette.focus();return;}
    if(e.key!=='Escape'||e.defaultPrevented||e.target.closest?.('textarea,input,select,[contenteditable=true]'))return;
    if(document.querySelector('details[open],#find-window.on,dialog[open]'))return;
    if(tool.value!=='none'||mode.value==='move')reading();
  });
  render();
})();
