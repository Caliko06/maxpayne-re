// menu with the invitation, then New Game: the level loading panel. DEV=phone|desktop OUT=dir
import { chromium } from 'playwright';
const {OUT,DEV='desktop'}=process.env, sleep=ms=>new Promise(r=>setTimeout(r,ms)), ph=DEV==='phone';
const b=await chromium.launch({headless:true,args:'--use-angle=metal --ignore-gpu-blocklist --enable-unsafe-webgpu --mute-audio'.split(' ')});
const c=await b.newContext(ph?{viewport:{width:844,height:390},hasTouch:true,isMobile:true,deviceScaleFactor:2}:{viewport:{width:1280,height:720}});const p=await c.newPage(),bad=[];
p.on('console',m=>{if(/STOP|Error/.test(m.text()))bad.push(m.text().slice(0,160))});p.on('pageerror',e=>bad.push('PE '+e.message));
const q=ph?'&device=phone':'', seen=()=>p.evaluate(()=>({m:MPFF?.read?.()?.mode,j:!!document.querySelector('#mp-join.on'),a:!!document.querySelector('#loadart.on')})).catch(()=>({}));
await p.goto('http://localhost:5197/?crash=0'+q);let t=Date.now(),s={};while(Date.now()-t<45000&&!(s=await seen()).j)await sleep(200);await sleep(2500);await p.screenshot({path:`${OUT}/menu_${DEV}.png`});console.log(DEV,'menu',JSON.stringify(s));
await p.goto('http://localhost:5197/?crash=0&nolauncher=1&nomovies=1&level=part1_level1'+q);t=Date.now();let n=0;while(Date.now()-t<45000&&n<1){s=await seen();if(s.a){await p.screenshot({path:`${OUT}/load_${DEV}.png`});n++}await sleep(40)}console.log(DEV,'loadart',n,'errors',bad.length,bad.slice(0,3));await b.close();
