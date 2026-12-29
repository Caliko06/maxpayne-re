import { chromium } from 'playwright';
const sleep=ms=>new Promise(r=>setTimeout(r,ms)), b=await chromium.launch({headless:true,args:'--use-angle=metal --ignore-gpu-blocklist --enable-unsafe-webgpu --mute-audio'.split(' ')}), c=await b.newContext(), out=[];
await c.addInitScript(()=>{window.RN_PUBLIC=1; navigator.sendBeacon=(u,x)=>{x.text().then(t=>window.__b?.(t));return true;}}); await c.exposeFunction('__b',t=>{const j=JSON.parse(t);out.push(j.ev+': '+j.reason)});
const go=async p=>{await p.goto('http://localhost:5197/?crash=1&nolauncher=1&level=tutorial');for(let i=0;i<150;i++){const s=await p.evaluate(()=>window.MPFF?.read?.()).catch(()=>0);if(s&&s.mode===3&&(s.control&1))break;await sleep(200);}};
let p=await c.newPage(); p.on('pageerror',e=>out.push('PE '+e.message)); await go(p); await p.keyboard.down('KeyW'); await sleep(2500); await p.keyboard.up('KeyW'); await sleep(2500);
const cdp=await c.newCDPSession(p); cdp.send('Page.crash').catch(()=>{}); await sleep(800); out.push('--- renderer killed');
p=await c.newPage(); p.on('pageerror',e=>out.push('PE '+e.message)); await go(p); await sleep(1500); await p.evaluate(()=>{Object.defineProperty(document,'hidden',{get:()=>true});document.dispatchEvent(new Event('visibilitychange'))}); await sleep(400);
console.log(out.join('\n'), await p.evaluate(()=>localStorage.getItem('mp.last'))); await b.close();
