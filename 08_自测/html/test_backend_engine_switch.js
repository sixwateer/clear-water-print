const path=require('path'),{pathToFileURL}=require('url');
const pp=require(path.join(__dirname,'..','..','_tools','node_modules','puppeteer-core'));
const HTML=path.join(__dirname,'..','..','..','02_HTML版','原始原型_对接后端版.html');
(async()=>{
 const b=await pp.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:'new',args:['--allow-file-access-from-files','--no-sandbox']});
 const p=await b.newPage();
 const errs=[];p.on('pageerror',e=>errs.push(e.message));
 await p.goto(pathToFileURL(HTML).href,{waitUntil:'load'});
 await new Promise(r=>setTimeout(r,1500));
 // 初始状态
 console.log('初始:',await p.$eval('#serverStatusText',e=>e.textContent));
 // 强制设为离线，模拟"页面旧状态"
 await p.evaluate(()=>{B.serverOnline=false;const el=document.getElementById('serverStatus');el.className='server-status offline';document.getElementById('serverStatusText').textContent='本地内核模式（后端未启动）'});
 console.log('强制离线后:',await p.$eval('#serverStatusText',e=>e.textContent));
 // 点击开关
 await p.click('#serverStatus');
 await new Promise(r=>setTimeout(r,1500));
 const final=await p.evaluate(()=>({txt:document.getElementById('serverStatusText').textContent,cls:document.getElementById('serverStatus').className,online:B.serverOnline,engines:B.engines.length}));
 console.log('点击开关后:',JSON.stringify(final));
 console.log('JS错误:',errs);
 await b.close();
})();
