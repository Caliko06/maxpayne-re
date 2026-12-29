// New Game as a player: MODE=wait touches nothing, MODE=skip presses Enter whenever the page offers it. Prints every state change and the first control.
//   PHONE=1: an iPhone in Safari's engine that taps; TAPS='x,y x,y' = where New Game and the difficulty are; SHARP=1: a phone that held 60 fps before; PLAY=20: seconds of play after control.
import { chromium, webkit, devices } from 'playwright'; import { mute } from './mute.mjs';
const {URL,OUT,MODE='wait',CAP='400'}=process.env, sleep=ms=>new Promise(r=>setTimeout(r,ms));
const PHONE=process.env.PHONE==='1', b=PHONE?await webkit.launch({headless:true,executablePath:process.env.RN_WEBKIT||undefined}):await chromium.launch({headless:true,args:'--use-angle=metal --ignore-gpu-blocklist --enable-unsafe-webgpu --mute-audio'.split(' '),...(process.env.RN_CHROME?{executablePath:process.env.RN_CHROME}:{})});
const x=await b.newContext(PHONE?{...devices['iPhone 15 landscape'],viewport:{width:852,height:393}}:{viewport:{width:1280,height:720}}); await mute(x); if(process.env.SHARP==='1')await x.addInitScript(()=>localStorage.setItem('mp-fit','{"fps":60,"sharp":1}'));
const p=await x.newPage(), bad=[]; p.on('crash',()=>{console.log('TAB DIED');process.exit(1)}); p.on('console',m=>{if(/STOP|Error/.test(m.text()))bad.push(m.text().slice(0,200))}); p.on('pageerror',e=>bad.push('PE '+e.message));
const t0=Date.now(); await p.goto(URL+(URL.includes('?')?'&':'?')+'crash=0');
const st=()=>p.evaluate(()=>{const s=globalThis.MPFF?.read?.();const k=document.getElementById('mp-skip');return s&&{m:s.mode,f:s.flags&15,fd:(s.flags>>8)&15,c:s.control,l:s.level,k:!!k?.classList.contains('on')}}).catch(()=>0);
let s; while(Date.now()-t0<40000&&!((s=await st())&&s.m===1)) await sleep(200); await sleep(+(process.env.WAIT || 1500));   // WAIT: how long the player looks at the menu
await p.screenshot({path:`${OUT}/${MODE}_menu.png`});
if(PHONE)for(const t of (process.env.TAPS||'').split(' ').filter(Boolean)){await p.touchscreen.tap(...t.split(',').map(Number));await sleep(+(process.env.TAPMS||1300));await p.screenshot({path:`${OUT}/${MODE}_tap${t}.png`});}
else{await p.mouse.move(425,285,{steps:8}); await sleep(400); await p.mouse.click(425,291,{delay:90}); await sleep(900); await p.mouse.move(425,325,{steps:6}); await sleep(300); await p.mouse.click(425,330,{delay:90});}
const c0=Date.now(), T=()=>((Date.now()-c0)/1000).toFixed(1); let last='', i=0, ok=0, kAt=0;
while(Date.now()-c0<CAP*1000){ s=await st(); if(!s){await sleep(200);continue;} const k=`${s.l} m${s.m} f${s.f} fade${s.fd} c${s.c}${s.k?' SKIP shown':''}`; if(k!==last){console.log(MODE,T(),k);last=k;}
 if(s.m===3&&(s.f&3)===3&&s.fd===1&&(s.c&1)){ok=1;break;}
 if(s.m===1&&Date.now()-c0>15000){console.log('STILL IN THE MENU after 15 s: the taps missed');break;}
 if(s.k&&MODE==='skip'){ if(!kAt)kAt=Date.now(); if(Date.now()-kAt>1200){await p.screenshot({path:`${OUT}/${MODE}_${i++}.png`}); await (PHONE?p.locator('#mp-skip').tap({timeout:1500}).catch(()=>{}):p.keyboard.press('Enter',{delay:80})); console.log(MODE,T(),'Enter'); kAt=0; await sleep(500);} }
 await sleep(120);}
await sleep(700); await p.screenshot({path:`${OUT}/${MODE}_end.png`}); console.log(MODE,ok?'FIRST CONTROL '+T()+' s':'NO CONTROL in '+T(),'errors',bad.length,bad.slice(0,3)); if(ok&&+process.env.PLAY){const f=await p.evaluate(async n=>{const by=[];let pv=RN_PACE.shown;const iv=setInterval(()=>{by.push(RN_PACE.shown-pv);pv=RN_PACE.shown},1000);const s0=RN_PACE.shown,l0=RN_PACE.late||0,t=performance.now();await new Promise(r=>setTimeout(r,n*1000));const c=document.getElementById('screen');clearInterval(iv);return{by:by.join(' '),fps:+((RN_PACE.shown-s0)/(performance.now()-t)*1000).toFixed(1),late:(RN_PACE.late||0)-l0,canvas:c.width+'x'+c.height,game:c.gameW+'x'+c.gameH,shim:!!navigator.gpu_js}},+process.env.PLAY);await p.screenshot({path:`${OUT}/${MODE}_played.png`});console.log('play',JSON.stringify(f),'errors',bad.length,bad.slice(0,3));}
await b.close();
