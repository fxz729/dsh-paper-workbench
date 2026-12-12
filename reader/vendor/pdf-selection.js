// The canvas owns the page image. Its PDF text runs provide stable page-local
// bounds, independent of browser font substitution, zoom and pane scroll offsets.
(() => {
  'use strict';
  const layers = new WeakMap(), spans = new WeakMap(), operatorMaps = new WeakMap();
  const clip = (n, a, b) => Math.max(a, Math.min(n, b));
  const isHorizontal = node => !parseFloat(node.style.getPropertyValue('--rotate')) && node.dir !== 'rtl';
  const normalize = text => text.normalize('NFKC').replace(/[\s\u00ad]/gu, '');
  const median = numbers => numbers.sort((a,b)=>a-b)[numbers.length>>1];
  const paneSelector = '#pdf-pane,#pdf-pane-zh';
  let drag, frame, visible, overlays = [];
  const canSelect = () => !window.DprInk?.ownsTool?.()
    && (document.getElementById('interaction-mode')?.value ?? 'select') === 'select'
    && ['none','highlight','underline'].includes(document.getElementById('annotation-tool')?.value ?? 'none');

  // PDF.js can combine several justified words into one text node, including
  // spaces that were originally just advances in a TJ array. For matched runs
  // use the real glyph advances, including kerning. Unmatched runs use DOM
  // grapheme boundaries. Do this only on the page that the reader approaches.
  async function glyphMap(page, ops) {
    const list = await page.getOperatorList(), byText = new Map();
    let size=0, charSpacing=0, wordSpacing=0;
    for (let i=0; i<list.fnArray.length; i++) {
      const code=list.fnArray[i], args=list.argsArray[i];
      if(code===ops.setFont) size=Math.abs(args[1]);
      if(code===ops.setCharSpacing) charSpacing=args[0];
      if(code===ops.setWordSpacing) wordSpacing=args[0];
      if(code!==ops.showText || !size || !Array.isArray(args?.[0]) || args[0].length>4096) continue;
      let x=0, text='';
      const glyphs=[];
      for(const g of args[0]) {
        if(typeof g==='number'){x-=g;continue;}
        if(!g || g.vmetric || !Number.isFinite(g.width)){text='';break;}
        const str=normalize(g.unicode||'');
        if(str) {
          for(let n=0;n<str.length;n++)glyphs.push([x+g.width*n/str.length,x+g.width*(n+1)/str.length]);
          text+=str;
        }
        x+=g.width+1000*(charSpacing+(g.isSpace?wordSpacing:0))/size;
      }
      if(text.length>=3 && x>0 && Number.isFinite(x) && !byText.has(text))byText.set(text,{width:x,glyphs});
    }
    return byText;
  }
  function prepareGlyphs(model) {
    if(!model || model.pending || !model.ops)return;
    const {page,ops}=model;
    if(!operatorMaps.has(page))operatorMaps.set(page,glyphMap(page,ops).catch(()=>new Map()));
    model.pending=operatorMaps.get(page).then(map=>{
      if(!model.layer.isConnected || layers.get(model.layer)!==model)return;
      for(const line of model.lines) for(const s of line.items) {
        const entry=map.get(normalize(s.text));
        if(!entry || s.text.length>4096)continue;
        const values=[s.x];
        let pos=0;
        for(const c of s.text) {
          const len=normalize(c).length;
          const right=len ? entry.glyphs[pos+len-1]?.[1] : entry.glyphs[pos]?.[0];
          pos+=len;
          if(c.length===2)values.push(null);
          values.push(s.x+clip(right/entry.width,0,1)*s.width);
        }
        values[s.text.length]=s.right;
        if(values.every((v,n)=>v===null || Number.isFinite(v) && (!n || v>=(values[n-1]??values[n-2]))))s.glyphs=values;
      }
    }).catch(()=>{});
  }
  // Vote for a vertical gutter using multiple rows. Headers, footers, short
  // paragraphs and rotated copyright notices must not erase the two-column cut.
  function gutter(rows, width, em) {
    if(rows.length<3)return null;
    let best=null;
    for(let i=24;i<=76;i++) {
      const x=width*i/100;
      let votes=0, through=0, margin=0, unmatched;
      for(const row of rows) {
        let left=-Infinity,right=Infinity;
        for(const s of row.items) {
          if(s.blank)continue;
          if(s.x<x)left=Math.max(left,s.right);
          else right=Math.min(right,s.x);
        }
        if(left>x){through++;unmatched=null;continue;}
        // Adjacent columns may use different baseline grids. Pair nearby
        // opposite fragments once instead of requiring the same line height.
        if(!Number.isFinite(left+right)) {
          if(unmatched && row.cy-unmatched.cy<=em*1.15 && Number.isFinite(unmatched.left)!==Number.isFinite(left)){
            left=Math.max(left,unmatched.left);right=Math.min(right,unmatched.right);
          } else {unmatched={left,right,cy:row.cy};continue;}
        }
        unmatched=null;
        const clearance=Math.min(x-left,right-x);
        if(clearance>em*.34){votes++;margin+=Math.min(clearance,em*1.7);}
      }
      const score=votes+margin/em*.2-through;
      if(votes>=3 && score>1 && (!best||score>best.score))best={x,score};
    }
    return best?.x ?? null;
  }
  function order(items, width, em) {
    const rows=[];
    for(const s of items.sort((a,b)=>a.cy-b.cy||a.x-b.x)) {
      let row=rows.at(-1);
      if(!row||Math.abs(row.cy-s.cy)>Math.max(em*.42,Math.min(row.height,s.height)*.48)) {
        row={items:[],cy:s.cy,height:s.height};rows.push(row);
      }
      row.items.push(s);
    }
    for(const row of rows)row.items.sort((a,b)=>a.x-b.x);
    const cut=gutter(rows,width,em),lines=[],left=[],right=[];
    const flush=()=>{lines.push(...left,...right);left.length=right.length=0;};
    const add=(to,members,column)=>{
      const real=members.filter(s=>!s.blank);
      if(!real.length)return;
      const x=real[0].x,r=Math.max(...real.map(s=>s.right));
      const line={items:members,real,column,x,right:r,cy:median(real.map(s=>s.cy)),height:median(real.map(s=>s.height))};
      for(const s of members)s.line=line;
      to.push(line);
    };
    let previous;
    const bodyHeight=rows.at(-1).cy-rows[0].cy;
    for(const row of rows) {
      // Keep running heads and footers outside the body column traversal.
      if(previous && row.cy-previous.cy>em*1.85 &&
        (previous.cy-rows[0].cy<bodyHeight*.13 || rows.at(-1).cy-row.cy<bodyHeight*.13))flush();
      previous=row;
      if(cut===null||row.items.some(s=>!s.blank&&s.x<cut&&s.right>cut)) {
        flush();add(lines,row.items,0);
      } else {
        add(left,row.items.filter(s=>s.x<cut),-1);
        add(right,row.items.filter(s=>s.x>=cut),1);
      }
    }
    flush();
    return {lines,cut};
  }
  function indexPage(layer, textLayer, content, viewport, page, ops) {
    const nodes=textLayer.textDivs, parts=content.items.filter(item=>typeof item.str==='string');
    if(!nodes || nodes.length!==parts.length || !nodes.length || nodes.length>5000 || viewport.rotation)return false;
    const box=layer.getBoundingClientRect(),actual=layer.closest('.page');
    if(!box.width||!actual)return false;
    const items=[], changes=[], detached=[];
    const scale=viewport.width / (viewport.rawDims?.pageWidth || viewport.width/viewport.scale);
    // Read all layout values first. Updating scale while measuring the next
    // span would force synchronous layout once for every run in the document.
    for(let i=0;i<nodes.length;i++) {
      const node=nodes[i],item=parts[i];
      if(!node.isConnected||!item.str)continue;
      if(node.parentElement!==layer || node.firstChild?.nodeType!==3)return false;
      if(!isHorizontal(node)){detached.push(node);continue;}
      const r=node.getBoundingClientRect(),x=r.left-box.left,y=r.top-box.top;
      const expected=item.width*scale, factor=expected/r.width;
      const adjust=factor>.25&&factor<4;
      const width=adjust?expected:r.width;
      if(!width || !r.height){detached.push(node);continue;}
      if(adjust && Math.abs(expected-r.width)>.1)
        changes.push([node,(parseFloat(node.style.getPropertyValue('--scale-x'))||1)*factor]);
      items.push({node:node.firstChild,text:item.str,blank:!item.str.trim(),x,y,width,height:r.height,cy:y+r.height/2,right:x+width});
    }
    if(!items.length || detached.length>items.length*.4)return false;
    const em=median(items.map(i=>i.height)),{lines,cut}=order(items,box.width,em);
    if(!lines.length)return false;
    for(const [node,n] of changes)node.style.setProperty('--scale-x',String(n));
    const model={lines,em,cut,layer,page,actual,ops,baseWidth:box.width};
    const output=document.createDocumentFragment();
    for(const line of lines)for(const s of line.items) {
      s.model=model; spans.set(s.node,s);
      const node=s.node.parentElement,br=node.nextElementSibling;
      output.append(node);
      if(br?.tagName==='BR')output.append(br);
    }
    // The remaining nodes (e.g. a vertical side note) retain their geometry.
    // Their position must not interleave with horizontal body paragraphs.
    layer.prepend(output);
    layers.set(layer,model);
    return true;
  }
  function boundaries(s) {
    if(s.offsets)return s.offsets;
    let offsets;
    if(/[^\x20-\x7e]/u.test(s.text) && typeof Intl.Segmenter==='function')
      offsets=[...new Intl.Segmenter(undefined,{granularity:'grapheme'}).segment(s.text)].map(g=>g.index);
    else offsets=Array.from({length:s.text.length},(_,i)=>i);
    offsets.push(s.text.length);
    return s.offsets=offsets;
  }
  function xAt(s,offset,base) {
    if(!offset)return s.x;
    if(offset===s.text.length)return s.right;
    if(s.glyphs?.[offset]!=null)return s.glyphs[offset];
    s.cache??=new Map();
    if(!s.cache.has(offset)) {
      const r=document.createRange();r.setStart(s.node,0);r.setEnd(s.node,offset);
      s.cache.set(offset,clip((r.getBoundingClientRect().right-base)*s.model.baseWidth/s.model.layer.getBoundingClientRect().width,s.x,s.right));
    }
    return s.cache.get(offset);
  }
  function at(model,clientX,clientY,origin=null,first=false) {
    const box=model.layer.getBoundingClientRect(),scale=box.width/model.baseWidth,x=(clientX-box.left)/scale,y=(clientY-box.top)/scale;
    let col=0;
    if(model.cut!==null) {
      col=x<model.cut?-1:1;
      if(origin?.model===model && origin.line.column && Math.abs(x-model.cut)<model.em*1.25)col=origin.line.column;
    }
    let line,score=Infinity;
    for(const row of model.lines) {
      if(col&&row.column&&row.column!==col)continue;
      const delta=Math.abs(y-row.cy);
      if(delta<score){score=delta;line=row;}
    }
    if(!line)return null;
    const max=Math.max(line.height,model.em);
    if(first&&(score>max*1.2 || x<line.x-2*max || x>line.right+2*max))return null;
    let item,min=Infinity;
    for(const s of line.real) {
      const delta=Math.max(s.x-x,x-s.right,0);
      if(delta<min){min=delta;item=s;}
    }
    if(!first&&y<line.cy-max*1.4&&line===model.lines[0])item=line.real[0];
    const indices=boundaries(item);
    let lo=0, hi=indices.length-1;
    while(lo<hi) {
      const mid=(lo+hi)>>1,center=(xAt(item,indices[mid],box.left)+xAt(item,indices[mid+1],box.left))/2;
      if(x<center)hi=mid;else lo=mid+1;
    }
    return {model,line,node:item.node,offset:indices[lo]};
  }
  function current() {
    const sel=window.getSelection();
    if(!sel?.rangeCount || sel.isCollapsed)return null;
    const range=sel.getRangeAt(0),a=spans.get(range.startContainer),b=spans.get(range.endContainer);
    if(!a||!b||a.model.actual.parentElement!==b.model.actual.parentElement)return null;
    const startPage=a.model.actual,endPage=b.model.actual,rects=[],pieces=[],ranges=[];
    let selecting=false,previous=null,done=false,visited=0;
    for(let page=startPage;page && !done;page=page.nextElementSibling) {
      if(!page.classList.contains('page'))continue;
      const m=layers.get(page.querySelector('.textLayer'));
      if(!m||++visited>64)return null;
      const box=m.layer.getBoundingClientRect(),scale=box.width/m.baseWidth;
      for(const line of m.lines) {
        let left=Infinity,right=-Infinity,text='',last;
        for(const s of line.items) {
          if(s===a)selecting=true;
          if(!selecting)continue;
          const from=s===a?range.startOffset:0,to=s===b?range.endOffset:s.text.length;
          if(to>from && !(s.blank && (s===line.items[0] || s===line.items.at(-1)))) {
            const str=s.text.slice(from,to);
            const gap=last && s.x-last.right>line.height*.16 && !/\s$/.test(text)&&!/^\s/.test(str);
            const before=gap?' ':'';
            pieces.push({node:s.node,from,to,before,page});
            text+=before+str;
            if(!s.blank){
              left=Math.min(left,xAt(s,from,box.left));right=Math.max(right,xAt(s,to,box.left));
              last=s;
            }
          }
          if(s===b){done=true;break;}
        }
        if(text.trim() && right>left) {
          const r=new DOMRect(box.left+left*scale,box.top+(line.cy-line.height/2)*scale,(right-left)*scale,line.height*scale);
          rects.push(r);
          const fragment=document.createRange();
          const from=previous?.end||0,end=pieces.length;
          fragment.setStart(pieces[from].node,pieces[from].from);
          fragment.setEnd(pieces[end-1].node,pieces[end-1].to);
          ranges.push(fragment);
          if(previous)pieces[from].before=previous.page!==page||previous.line.column!==line.column||
            line.cy-previous.line.cy>1.6*m.em?'\n':/[\u3400-\u9fff\-]$/u.test(previous.text.trim())?'':' ';
          previous={line,page,text,end};
        }
        if(done)break;
      }
    }
    if(!done||!rects.length)return null;
    const text=pieces.map(p=>p.before+p.node.data.slice(p.from,p.to)).join('').replace(/\u00ad/g,'').trim();
    return {text,range,startPage,endPage,pieces,rects,ranges};
  }
  function clear() {
    if(visible)visible.pane.classList.remove('dpr-range-active');
    for(const el of overlays)el.remove();
    overlays=[];visible=null;
  }
  function show(pane,sel) {
    const hit=current();
    if(!hit){clear();return;}
    visible={pane,anchor:sel.anchorNode,start:sel.anchorOffset,focus:sel.focusNode,end:sel.focusOffset};
    pane.classList.add('dpr-range-active');
    const bases = new Map();
    hit.rects.forEach((r,i)=>{
      const page=spans.get(hit.ranges[i].endContainer).model.actual;
      if(!bases.has(page))bases.set(page,page.getBoundingClientRect());
    });
    hit.rects.forEach((r,i)=>{
      const page=spans.get(hit.ranges[i].endContainer).model.actual;
      const base=bases.get(page);
      let el=overlays[i];
      if(!el){
        el=overlays[i]=document.createElement('i');
        el.className='dpr-precise-range';
        el.setAttribute('aria-hidden','true');
      }
      if(el.parentElement!==page)page.insertBefore(el,page.querySelector('.textLayer'));
      const scale=parseFloat(page.style.zoom)||1;
      const key=[r.x-base.x,r.y-base.y,r.width,r.height,scale].map(n=>n.toFixed(2)).join(',');
      if(el._dprKey===key)return;
      el._dprKey=key;
      Object.assign(el.style,{left:(r.x-base.x)/scale+'px',top:(r.y-base.y)/scale+'px',width:r.width/scale+'px',height:r.height/scale+'px'});
    });
    while(overlays.length>hit.rects.length)overlays.pop().remove();
  }
  function change() {
    if(!visible)return;
    const s=window.getSelection();
    if(!visible.anchor.isConnected || !s || s.anchorNode!==visible.anchor || s.focusNode!==visible.focus ||
       s.anchorOffset!==visible.start || s.focusOffset!==visible.end)clear();
  }
  function sync(scroll) {
    if(!drag || !drag.first.node.isConnected || !canSelect()){cancel();return;}
    const {first,x,y,pane}=drag, bounds=pane.getBoundingClientRect();
    const across=(v,lo,hi)=>v<lo+12?-Math.min(18,Math.ceil((lo+12-v)*.6)):v>hi-12?Math.min(18,Math.ceil((v-hi+12)*.6)):0;
    if(scroll) {
      const dx=across(x,bounds.left,bounds.right),dy=across(y,bounds.top,bounds.bottom);
      const left=pane.scrollLeft,top=pane.scrollTop;
      if(dx)pane.scrollLeft+=dx;
      if(dy)pane.scrollTop+=dy;
      if(pane.scrollLeft!==left||pane.scrollTop!==top)schedule();
    }
    const target=document.elementFromPoint(clip(x,bounds.left+1,bounds.right-2),clip(y,bounds.top+1,bounds.bottom-2));
    let model=pane.contains(target)?layers.get(target?.closest?.('.page')?.querySelector('.textLayer')):null;
    model||=drag.last?.model||first.model;
    if(!model.actual.isConnected)return;
    const next=at(model,x,y,first);
    if(!next||drag.last?.node===next.node&&drag.last.offset===next.offset)return;
    drag.last=next;
    const sel=window.getSelection();
    sel.setBaseAndExtent(first.node,first.offset,next.node,next.offset);
    show(pane,sel);
  }
  function schedule() {
    if(!frame)frame=requestAnimationFrame(()=>{frame=0;sync(true);});
  }
  function cancel() { if(frame)cancelAnimationFrame(frame);frame=0;drag=null; }
  document.addEventListener('pointermove',e=>{
    if(drag || e.buttons || e.pointerType==='touch')return;
    const model=layers.get(e.target.closest?.('.textLayer'));
    if(model)prepareGlyphs(model);
  },{passive:true});
  document.addEventListener('mousedown',e=>{
    if(e.button!==0||e.defaultPrevented || e.detail>1 || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey || !canSelect())return;
    const layer=e.target.closest?.('.textLayer'),model=layers.get(layer),pane=layer?.closest(paneSelector);
    if(!model||!pane||e.target.tagName==='SPAN'&&!isHorizontal(e.target))return;
    // Cancel an in-flight page jump before capturing the first glyph. Continuing
    // an animated scroll under a stationary mouse can add an unintended line.
    pane.scrollTo({left:pane.scrollLeft,top:pane.scrollTop,behavior:'instant'});
    const first=at(model,e.clientX,e.clientY,null,true);
    if(!first)return;
    prepareGlyphs(model);
    e.preventDefault();
    if(document.activeElement?.matches('input,textarea,[contenteditable]'))document.activeElement.blur();
    clear();
    window.getSelection().collapse(first.node,first.offset);
    drag={first,pane,startX:e.clientX,startY:e.clientY,x:e.clientX,y:e.clientY};
  },true);
  document.addEventListener('mousemove',e=>{
    if(!drag)return;
    if(!(e.buttons&1)){cancel();return;}
    drag.x=e.clientX;drag.y=e.clientY;
    if(!drag.moved && Math.abs(drag.x-drag.startX)+Math.abs(drag.y-drag.startY)<2)return;
    drag.moved=true;schedule();
  },true);
  document.addEventListener('mouseup',e=>{
    if(!drag || e.button!==0)return;
    drag.x=e.clientX;drag.y=e.clientY;
    if(drag.moved || Math.abs(drag.x-drag.startX)+Math.abs(drag.y-drag.startY)>=2)sync(false);
    cancel();
  },true);
  document.addEventListener('scroll',e=>{if(drag?.moved&&e.target===drag.pane)schedule();},true);
  document.addEventListener('pointercancel',cancel,true);
  window.addEventListener('blur',cancel);
  document.addEventListener('selectionchange',change);
  document.addEventListener('dpr-page-painted',change);
  document.addEventListener('copy',e=>{
    if(!e.clipboardData || e.target?.closest?.('input,textarea,[contenteditable]'))return;
    const selected=current();
    if(!selected?.text)return;
    e.clipboardData.setData('text/plain',selected.text);e.preventDefault();
  });
  window.DprSelection=Object.freeze({indexPage,current,clear});
})();
