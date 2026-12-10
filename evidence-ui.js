import {profiles,saveProfile,jobsFor,addJob,discard,pinKey,bytes,seal,unseal,pack,digest} from './evidence-store.js';
import {identity,levelName,slots} from './evidence-types.js';
const $=id=>document.getElementById(id),enc=new TextEncoder(),dec=new TextDecoder();
const size=n=>(n/1048576).toLocaleString(undefined,{maximumFractionDigits:1})+' MiB';
let active=null,stored=[],busy=false,entries=[];
const say=text=>{$('status').textContent=text};
const selected=()=>slots(active.p.role).find(s=>s.key===$('slot').value);
const network=()=>{$('connection').textContent=navigator.onLine?'Network available':'Offline';};
addEventListener('online',network);addEventListener('offline',network);network();
function errorText(e){
  if(e.name==='QuotaExceededError')return 'Device storage is full. Free space and save again. Keep the original file.';
  if(e.name==='ConstraintError')return 'This assignment or evidence category is already saved on this device.';
  if(e.name==='TimeoutError'||e instanceof TypeError&&/fetch|network|import/i.test(e.message))return 'Connection interrupted. Your saved queue is available. Try again with connectivity.';
  return e.message||'The action could not be completed.';
}
async function action(work){
  if(busy)return;
  busy=true;document.querySelectorAll('button').forEach(b=>b.disabled=true);
  try{await work()}catch(e){say(errorText(e))}
  finally{busy=false;document.querySelectorAll('button').forEach(b=>b.disabled=false);if(active)await refresh().catch(e=>say(errorText(e)))}
}
async function loadGate(){
  active=null;entries=[];$('photoChoice').hidden=true;$('compact').checked=false;$('fileHint').textContent='';$('work').hidden=true;$('gate').hidden=false;$('assignment').textContent='';$('list').replaceChildren();
  $('file').value='';$('pin').value='';$('newPin').value='';$('back').href='index.html';$('back').textContent='Back to sign-in';
  stored=await profiles();$('profile').replaceChildren(...stored.map(v=>new Option(v.label,v.id)));
  $('unlock').hidden=!stored.length;$('setup').open=!stored.length;
}
async function show(p,id,key){
  active={p,id,key};$('gate').hidden=true;$('work').hidden=false;
  $('assignment').textContent=[levelName[p.role]+' agent',p.name,p.pollingUnit||p.ward||p.lga||p.state||p.stateCode,p.electionName||p.electionType].filter(Boolean).join(' · ');
  $('back').href=({pu:'polling-unit-agent',ward:'ward-collation',lga:'local-government-collation',state:'state-collation'})[p.role]+'-dashboard.html';$('back').textContent='Back to dashboard';
  $('slot').replaceChildren(...slots(p.role).map(s=>new Option(s.label,s.key)));choose();await refresh();
}
function choose(){
  const s=selected();$('file').accept=s.video?'video/*,.mp4,.webm,.mov':s.pdf?'image/*,application/pdf,.pdf':'image/*';
  $('file').value='';$('compact').checked=false;$('photoChoice').hidden=true;
  $('fileHint').textContent=s.video?'Large videos are prepared on this device before queuing.':'';
}
$('slot').onchange=choose;
$('file').onchange=()=>{const f=$('file').files[0];$('photoChoice').hidden=!/^image\/(jpeg|png|webp)$/i.test(f?.type||'');$('compact').checked=false;$('fileHint').textContent=f?f.name+' · '+size(f.size):'';};
async function refresh(){
  entries=(await jobsFor(active.id)).sort((a,b)=>a.time-b.time);
  const available=slots(active.p.role),pending=entries.filter(j=>j.status==='Queued on device');
  $('summary').textContent=pending.length+' queued · '+size(pending.reduce((sum,j)=>sum+j.size-j.offset,0))+' left to transfer';
  $('list').replaceChildren();
  for(const j of entries){
    const li=document.createElement('li'),name=document.createElement('strong'),detail=document.createElement('small');
    name.textContent=available.find(s=>s.key===j.slot)?.label||j.slot;
    detail.textContent=j.status+' · '+size(j.size)+' · '+new Date(j.time).toLocaleString();
    li.append(name,detail);
    if(j.status!=='Submitted'){
      const remove=document.createElement('button');remove.type='button';remove.className='secondary';remove.textContent='Discard';remove.disabled=busy;
      remove.onclick=()=>action(async()=>{if(confirm('Remove this queued copy from the device?'))await exclusive(()=>discard(j.id))});li.append(remove);
    }
    $('list').append(li);
  }
  $('sync').disabled=busy||!pending.length;
  $('capture').querySelector('fieldset').disabled=busy;
}
async function exclusive(fn){
  if(!navigator.locks)throw Error('Open this page in a current browser that supports safe offline synchronisation.');
  return navigator.locks.request('eyes-evidence-'+active.id,{ifAvailable:true},lock=>{
    if(!lock)throw Error('This assignment is open for saving or synchronising in another tab.');return fn();
  });
}
const ready=async()=>{
  if(!isSecureContext||!navigator.serviceWorker||!indexedDB||!crypto.subtle||!navigator.locks)throw Error('Open the HTTPS dashboard in a browser with offline storage support.');
  const reg=await navigator.serviceWorker.register('./agent-evidence-sw.js');
  if(!reg.active){
    const worker=reg.installing||reg.waiting;
    if(worker)await new Promise((ok,no)=>{function check(){if(worker.state==='activated')ok();else if(worker.state==='redundant')no(Error('Offline setup was interrupted. Reopen this page online.'))} worker.addEventListener('statechange',check);check();});
  }
  await navigator.serviceWorker.ready;
};
$('enrol').onsubmit=e=>{e.preventDefault();action(async()=>{
  await ready();say('Checking your agent assignment…');
  const {verify}=await import('./evidence-sync.js'),{p}=await verify();
  const id=await digest(identity(p));if((await profiles()).some(v=>v.id===id))throw Error('This assignment is already set up. Unlock it with your offline passphrase.');
  const salt=bytes(16),key=await pinKey($('newPin').value,salt);
  const encrypted=await seal(key,enc.encode(JSON.stringify(p)),id);
  await saveProfile({id,salt,encrypted,label:p.username+' · '+levelName[p.role]+' · '+(p.electionName||p.electionType)});
  $('newPin').value='';let persisted=false;
  try{persisted=await navigator.storage?.persist?.()}catch{}
  await show(p,id,key);say('Ready for offline evidence.'+(persisted?'':' Keep your original files until synchronisation is confirmed.'));});};
$('unlock').onsubmit=e=>{e.preventDefault();action(async()=>{
  const v=stored.find(p=>p.id===$('profile').value);const key=await pinKey($('pin').value,v.salt);
  let p;try{p=JSON.parse(dec.decode(await unseal(key,v.encrypted,v.id)))}catch{throw Error('The offline passphrase did not unlock this assignment.');}
  $('pin').value='';await show(p,v.id,key);say('Device queue unlocked.');});};
$('lock').onclick=()=>action(async()=>{await loadGate();say('Device queue locked.');});
async function smallerPhoto(f){
  const img=await createImageBitmap(f);
  try{
    const scale=Math.min(1,2200/Math.max(img.width,img.height)),c=document.createElement('canvas');
    c.width=Math.max(1,Math.round(img.width*scale));c.height=Math.max(1,Math.round(img.height*scale));
    const ctx=c.getContext('2d');ctx.fillStyle='#fff';ctx.fillRect(0,0,c.width,c.height);ctx.drawImage(img,0,0,c.width,c.height);
    const b=await new Promise(ok=>c.toBlob(ok,'image/jpeg',.85));
    return b&&b.size<f.size?new File([b],f.name.replace(/\.[^.]+$/,'')+'-copy.jpg',{type:'image/jpeg'}):f;
  }finally{img.close();}
}
$('capture').onsubmit=e=>{e.preventDefault();const original=$('file').files[0],s=selected(),compact=$('compact').checked;
  action(()=>exclusive(async()=>{
    $('capture').querySelector('fieldset').disabled=true;
    if((await jobsFor(active.id)).some(j=>j.slot===s.key))throw Error('This category already has queued or submitted evidence.');
    if(!original?.size)throw Error('Select a non-empty file.');
    let file=original;let type=file.type.toLowerCase();
    if(!type||type==='application/octet-stream')type=({mp4:'video/mp4',webm:'video/webm',mov:'video/quicktime',pdf:'application/pdf',jpg:'image/jpeg',jpeg:'image/jpeg',png:'image/png'})[file.name.split('.').pop().toLowerCase()]||'';
    if(s.video?!type.startsWith('video/'):!(type.startsWith('image/')||s.pdf&&type==='application/pdf'))throw Error('Select a file that matches the evidence category.');
    if(file.type!==type)file=new File([file],file.name,{type});
    if(s.video&&file.size>50000000){const {prepareAgentVideo}=await import('./evidence-video.js');file=await prepareAgentVideo(file,say);}
    else if(compact&&/^image\/(jpeg|png|webp)$/.test(type)){say('Preparing the smaller photo…');file=await smallerPhoto(file);}
    if(file.size>104857600)throw Error('Choose an evidence copy of 100 MiB or less.');
    say('Saving evidence on this device…');
    const id=crypto.randomUUID(),payload=await pack(file,active.key,id);
    const fileHash=s.type==='WARD_EC8B'?await digest(await file.arrayBuffer()):null;
    const meta=await seal(active.key,enc.encode(JSON.stringify({name:file.name,type:file.type,fileHash})),id+'/metadata');
    await addJob({id,owner:active.id,slot:s.key,meta,size:file.size,offset:0,time:Date.now(),status:'Queued on device',transferId:crypto.randomUUID()},payload);
    choose();say('Queued on this device. Tap Synchronise when you have a connection.');
  }));};
$('sync').onclick=()=>action(()=>exclusive(async()=>{
  if(!navigator.onLine)throw Error('You are offline. Your evidence is saved on this device.');
  $('capture').querySelector('fieldset').disabled=true;say('Checking connection and assignment…');
  const {send}=await import('./evidence-sync.js');
  const queue=(await jobsFor(active.id)).filter(j=>j.status==='Queued on device').sort((a,b)=>a.time-b.time);
  const options=slots(active.p.role);
  for(const j of queue)await send(j,active.key,active.p,options.find(s=>s.key===j.slot),say);
  const conflict=(await jobsFor(active.id)).some(j=>j.status.startsWith('Already submitted online'));
  say(conflict?'Synchronisation finished. Review the local copies whose categories were already submitted online.':'All queued evidence has been confirmed by the server.');
}));
loadGate().then(async()=>{await ready();say(stored.length?'Unlock your saved assignment to continue.':'Set up this device while you have a connection.');}).catch(e=>say(errorText(e)));
