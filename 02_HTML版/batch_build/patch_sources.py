# -*- coding: utf-8 -*-
"""构建期算法 / 单图移动兼容补丁源。

设计约束：
- 权威基准（00_使用指南/版本库/v1.0_基准_20261208）保持只读；补丁只在 build() 装配时注入。
- 全部为纯文本替换 + 唯一锚点断言，不改 batch_module.js / flow_gate.js / preview_section.html。
- 算法补丁：触边时 _coons 四边内缩取样；fillLaplace 触边时边界环内缩取样。
- 移动兼容：M1 下载走 Blob URL + append + 60s revoke/remove；M2 图片 MIME 空值按扩展名兜底；
  M4 单图对比滑块 touchmove 拖拽时 preventDefault，并补 touchcancel 复位。
"""

COONS_NEW = r'''function _coons(region,w,h,edge){
  // edge 由 smartFill 传入；lineRemove 不传，保持原行为
  const lim=Math.max(1,Math.floor(Math.min(w,h)/4));
  const m=edge&&edge.exp?Math.max(1,Math.min(edge.exp,lim)):0;
  const il=edge&&edge.x1===0?m:0, ir=edge&&edge.x2===edge.W?m:0;
  const it=edge&&edge.y1===0?m:0, ib=edge&&edge.y2===edge.H?m:0;
  const out=new Float32Array(region.length);
  // 全部直接索引取样，不用 at() 闭包/每像素函数调用；内存与循环层数均与原版相同
  for(let c=0;c<3;c++)for(let j=0;j<h;j++){
    const b=h>1?j/(h-1):0;
    for(let i=0;i<w;i++){
      const a=w>1?i/(w-1):0;
      const t=(j*w+i)*3;
      const top=region[(it*w+i)*3+c], bot=region[((h-1-ib)*w+i)*3+c];
      const lf=region[(j*w+il)*3+c], rt=region[(j*w+w-1-ir)*3+c];
      const a00=region[(it*w+il)*3+c], a01=region[(it*w+w-1-ir)*3+c];
      const a10=region[((h-1-ib)*w+il)*3+c], a11=region[((h-1-ib)*w+w-1-ir)*3+c];
      out[t+c]=(top*(1-b)+bot*b)+(lf*(1-a)+rt*a)
        -((a00*(1-a)+a01*a)*(1-b)+(a10*(1-a)+a11*a)*b);
    }
  }
  return out;
}'''

COONS_CALL_NEW = '_coons(rgb,rw,rh,{x1:x1,y1:y1,x2:x2,y2:y2,W:W,H:H,exp:exp})'

LAP_OLD = '''  const pad=2;                       // 取框外 2 像素作为固定边界
  const lw=w+pad*2,lh=h+pad*2,N=lw*lh;
  const R=new Float32Array(N),G=new Float32Array(N),B=new Float32Array(N);
  // 1) 边界用真实像素，并统计边界平均色
  let br=0,bg=0,bb=0,bn=0;
  for(let j=0;j<lh;j++)for(let i=0;i<lw;i++){
    const gx=Math.max(0,Math.min(W-1,x-pad+i));
    const gy=Math.max(0,Math.min(H-1,y-pad+j));'''

LAP_NEW = '''  const pad=2;                       // 取框外 2 像素作为固定边界
  // 触边时边界环改为内侧取样，避免最外沿暗边把整框均色拉偏；非触边 m=0 等价原逻辑
  const touches=x===0||y===0||x+w===W||y+h===H;
  const ins=touches?Math.max(8,Math.round(Math.min(w,h)*0.28)):0;
  const lim=Math.max(1,Math.floor(Math.min(w,h)/4));
  const m=touches?Math.max(1,Math.min(ins,lim)):0;
  const loX=x===0?x+m:0,hiX=x+w===W?x+w-m-1:W-1;
  const loY=y===0?y+m:0,hiY=y+h===H?y+h-m-1:H-1;
  const lw=w+pad*2,lh=h+pad*2,N=lw*lh;
  const R=new Float32Array(N),G=new Float32Array(N),B=new Float32Array(N);
  // 1) 边界用真实像素，并统计边界平均色（触边时从内侧取样）
  let br=0,bg=0,bb=0,bn=0;
  for(let j=0;j<lh;j++)for(let i=0;i<lw;i++){
    const gx=Math.max(loX,Math.min(hiX,x-pad+i));
    const gy=Math.max(loY,Math.min(hiY,y-pad+j));'''

DOWNLOAD_NEW = r'''function downloadResult(){
  if(!S.resultData)return;
  // M1：Blob URL + 挂载 DOM + 延迟 revoke/remove，兼容移动 WebView / iOS Safari
  const url=S.resultData;
  let blob=null;
  try{
    const comma=url.indexOf(',');
    const mt=/data:([^;,]+)/.exec(url.slice(0,comma));
    const type=mt?mt[1]:'image/png';
    const bin=atob(url.slice(comma+1));
    const bytes=new Uint8Array(bin.length);
    for(let i=0;i<bin.length;i++)bytes[i]=bin.charCodeAt(i);
    blob=new Blob([bytes],{type:type});
  }catch(err){blob=null}
  const href=blob?URL.createObjectURL(blob):url;
  const a=document.createElement('a');
  a.href=href;a.download='净像_修复结果.png';a.style.display='none';
  document.body.appendChild(a);a.click();
  setTimeout(function(){
    a.remove();
    if(blob)URL.revokeObjectURL(href);
  },60000);
  toast('已下载修复结果');
}'''

MIME_OLD = "  if(!file.type.startsWith('image/')){toast('请选择图片文件');return}"
MIME_NEW = "  if(!(file.type&&file.type.indexOf('image/')===0)&&!/\\.(png|jpe?g|webp|gif|bmp)$/i.test(file.name||'')){toast('请选择图片文件');return}"

SLIDER_OLD = '''box.addEventListener('touchstart',e=>{dragging=true;slide(e)},{passive:false});
window.addEventListener('touchmove',e=>{if(dragging)slide(e)},{passive:false});
window.addEventListener('touchend',()=>dragging=false);'''

SLIDER_NEW = '''box.addEventListener('touchstart',e=>{dragging=true;slide(e)},{passive:false});
window.addEventListener('touchmove',e=>{if(dragging){e.preventDefault();slide(e)}},{passive:false});
window.addEventListener('touchend',()=>dragging=false);
window.addEventListener('touchcancel',()=>dragging=false);'''

# 画布框选/画线：系统手势中断触摸时 touchend 不触发，drawing 状态卡住导致幽灵框
CANVAS_TOUCH_OLD = "stage.addEventListener('touchstart',down,{passive:false});stage.addEventListener('touchmove',move,{passive:false});window.addEventListener('touchend',up);"
CANVAS_TOUCH_NEW = "stage.addEventListener('touchstart',down,{passive:false});stage.addEventListener('touchmove',move,{passive:false});window.addEventListener('touchend',up);window.addEventListener('touchcancel',up);"


def extract_function_block(html: str, name: str):
    """返回 function name(...) {...} 的起止下标；跳过注释与字符串中的花括号。"""
    start = html.find('function ' + name + '(')
    if start < 0:
        raise SystemExit(f'[失败] 找不到函数 function {name}(')
    i = html.find('{', start)
    if i < 0:
        raise SystemExit(f'[失败] 找不到函数体：{name}')
    depth = 0
    quote = None
    esc = False
    line_comment = False
    block_comment = False
    while i < len(html):
        ch = html[i]
        nxt = html[i + 1] if i + 1 < len(html) else ''
        if line_comment:
            if ch == '\n':
                line_comment = False
            i += 1
            continue
        if block_comment:
            if ch == '*' and nxt == '/':
                block_comment = False
                i += 2
                continue
            i += 1
            continue
        if quote:
            if esc:
                esc = False
            elif ch == '\\':
                esc = True
            elif ch == quote:
                quote = None
            i += 1
            continue
        if ch == '/' and nxt == '/':
            line_comment = True
            i += 2
            continue
        if ch == '/' and nxt == '*':
            block_comment = True
            i += 2
            continue
        if ch in ('"', "'", '`'):
            quote = ch
            i += 1
            continue
        if ch == '{':
            depth += 1
        elif ch == '}':
            depth -= 1
            if depth == 0:
                return start, i + 1
        i += 1
    raise SystemExit(f'[失败] 函数未闭合：{name}')


def replace_once(text: str, old: str, new: str, label: str) -> str:
    n = text.count(old)
    if n != 1:
        raise SystemExit(f'[失败] {label} 锚点出现 {n} 次（应为 1 次）')
    return text.replace(old, new, 1)


def patch_algorithm(html: str) -> str:
    # 1) 整体替换 _coons（lineRemove 与 smartFill 共用；用可选 edge 保持 lineRemove 原行为）
    s, e = extract_function_block(html, '_coons')
    html = html[:s] + COONS_NEW + html[e:]

    # 2) 只在 smartFill 函数块内替换两处 smooth 调用，避免误伤 lineRemove
    s, e = extract_function_block(html, 'smartFill')
    block = html[s:e]
    n = block.count('_coons(rgb,rw,rh)')
    if n != 2:
        raise SystemExit(f'[失败] smartFill 内 _coons 调用出现 {n} 次（应为 2 次）')
    block = block.replace('_coons(rgb,rw,rh)', COONS_CALL_NEW)
    html = html[:s] + block + html[e:]

    # 3) fillLaplace 触边内缩边界采样（run.js 的 smart 模式实际调用它）
    s, e = extract_function_block(html, 'fillLaplace')
    block = replace_once(html[s:e], LAP_OLD, LAP_NEW, 'fillLaplace 边界采样')
    html = html[:s] + block + html[e:]

    # 4) M1 单图下载：Blob URL + append + 60s revoke/remove
    s, e = extract_function_block(html, 'downloadResult')
    html = html[:s] + DOWNLOAD_NEW + html[e:]

    # 5) M2 图片类型：MIME 为空时按扩展名兜底
    html = replace_once(html, MIME_OLD, MIME_NEW, '单图图片类型判定')

    # 6) M4 单图对比滑块：拖拽时阻止页面滚动 + touchcancel 复位
    html = replace_once(html, SLIDER_OLD, SLIDER_NEW, '单图对比滑块触摸')

    # 7) 画布触摸中断复位：touchcancel 也调用 up，避免幽灵框/错位
    html = html.replace(CANVAS_TOUCH_OLD, CANVAS_TOUCH_NEW)

    return html


def patch_lama(html: str) -> str:
    """LaMa AI 修复引擎接入（只加文案与下拉选项，不改任何算法函数）。

    引擎本体（window.__JX_HQ__ / window.__JX_ENGINES__）由 lama_engine.js 注入；
    这里只做两处静态锚点替换：
      1) CONFIG.modeDesc 增加 lama 文案；
      2) 修复方式下拉增加「AI 修复（LaMa）」选项（移动端由引擎运行时隐藏）。
    """
    # 1) modeDesc 文案：插入为 modeDesc 对象的第一个键
    html = replace_once(
        html,
        "  modeDesc: {",
        "  modeDesc: {\n"
        "    lama:   '用 LaMa 深度学习模型重建背景，适合复杂纹理/照片水印；首次使用需联网下载模型（约 62~107MB）。',",
        'CONFIG.modeDesc lama 文案',
    )

    # 2) 下拉选项：插在「智能修复」之后
    html = replace_once(
        html,
        '          <option value="smart">智能修复（推荐）· 适合纯色/渐变背景</option>',
        '          <option value="smart">智能修复（推荐）· 适合纯色/渐变背景</option>\n'
        '          <option value="lama">AI 修复（LaMa）· 深度学习 · 需联网下载模型</option>',
        '修复方式下拉 lama 选项',
    )
    return html


def patch_faint(html: str) -> str:
    """浅灰淡水印框架 faint：文案 + 下拉选项 + 批量场景提示（不改任何算法函数）。

    引擎本体（window.__JX_FAINT__ / window.__JX_BATCH_FAINT__）由 faint_engine.js 注入；
    这里只做三处唯一锚点替换。批量模式提示只在 body.mode-batch 下显示，单图界面不变。
    """
    # 1) modeDesc：faint 文案（与后端 framework=faint 同口径）
    html = replace_once(
        html,
        "  modeDesc: {\n",
        "  modeDesc: {\n"
        "    faint:  '浅灰淡水印专用：只提亮浅灰带，深色手写数字/下标逐像素保留；适合小红书等平台浅灰角标。',\n"
        "    faint_white:  '白纸浅灰强去除：把 gray≥210 的浅灰水印整体拉回纸面纯白，深墨数字/笔画零损伤；仅用于纯白背景。若「浅灰淡水印」尚有淡影，选此项。',\n",
        'CONFIG.modeDesc faint 文案',
    )

    # 2) 下拉选项：插在「智能修复」之后（patch_lama 已把 lama 放在其后，仍保持 smart 锚点唯一）
    html = replace_once(
        html,
        '          <option value="smart">智能修复（推荐）· 适合纯色/渐变背景</option>',
        '          <option value="smart">智能修复（推荐）· 适合纯色/渐变背景</option>\n'
        '          <option value="faint">浅灰淡水印（保数字）· 适合手写笔记 / 平台浅灰角标</option>\n'
        '          <option value="faint_white">白纸浅灰强去除 · 淡影去不净时用（保深墨笔画）</option>',
        '修复方式下拉 faint 选项',
    )

    # 3) 批量场景提示：避免用户用 smart 整框重建抹掉公式数字
    html = replace_once(
        html,
        '        <div class="mode-desc" id="modeDesc"></div>',
        '        <div class="mode-desc" id="modeDesc"></div>\n'
        '        <div class="faint-batch-tip" id="faintBatchTip">批量去浅灰角标请选「浅灰淡水印（保数字）」：'
        '只提亮浅灰带，深色数字与下标逐像素不动；「智能修复」会整框重建，可能抹掉公式里的数字。</div>',
        '批量 faint 场景提示',
    )

    # 4) 单图 repair()：faint/faint_white 分支（此前单图选 faint 会静默走 smartFill 抹数字）。
    #    在 const touched=[] 之前插入：把框列表交给 faint 引擎一次性处理，写回画布后 return。
    html = replace_once(
        html,
        '  const touched=[];   // 记录实际修复区（含外扩），锐化只作用于这些区域，保证框外像素不变',
        '  // faint / faint_white：与批量同口径，只动浅灰带，深墨笔画逐字节保留\n'
        '  if((S.mode===\'faint\'||S.mode===\'faint_white\') && window.__JX_FAINT__ && S.rects.length){\n'
        '    var fe=window.__JX_FAINT__;\n'
        '    var rectsPx=S.rects.map(function(r){return{x:Math.round(r.x/S.scale),y:Math.round(r.y/S.scale),\n'
        '      w:Math.round(r.w/S.scale),h:Math.round(r.h/S.scale)}});\n'
        '    fe.applyToImageData(imgData,rectsPx,S.mode===\'faint_white\'?\'white\':undefined);\n'
        '    cx.putImageData(imgData,0,0);\n'
        '    // faint 模式专为浅灰水印设计，只处理矩形框；线条轮廓请用智能修复模式。\n'
        '    return c;\n'
        '  }\n'
        '  const touched=[];   // 记录实际修复区（含外扩），锐化只作用于这些区域，保证框外像素不变',
        '单图 repair faint 分支',
    )
    return html
