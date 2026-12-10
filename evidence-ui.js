import {forgetSetup} from './setup-assignment.js';
import {isPending,draftLabel,sendPending,saveEvidence} from './draft-queue.js';
import {profiles,saveProfile,jobsFor,discard,pinKey,bytes,seal,unseal,digest} from './evidence-store.js';
import {identity,levelName,slots} from './evidence-types.js';
const $=id=>document.getElementById(id),enc=new TextEncoder(),dec=new TextDecoder();
const size=n=>(n/1048576).toLocaleString(undefined,{maximumFractionDigits:1})+' MiB';
let active=null,stored=[],busy=false,entries=[];
const say=text=>{$('status').textContent=text};
const selected=()=>slots(active.p.role).find(s=>s.key===$('slot').value);
const network=()=>{$('connection').textContent=navigator.onLine?'Network available':'Offline';};
addEventListener('online',network);addEventListener('offline',network);network();
function errorText(e){
  if(e.name==='QuotaExceededError')return 'This browser has run out of space for offline evidence. Free space on the phone, keep this site’s data, then try again.';
  if(e.code==='auth/quota-exceeded'||e.code==='auth/too-many-requests')return 'The sign-in service is temporarily limiting requests. Try again later.';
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
  active=null;entries=[];$('pendingCount').textContent='';$('refreshDrafts').hidden=true;$('photoChoice').hidden=true;$('compact').checked=false;$('fileHint').textContent='';$('work').hidden=true;$('gate').hidden=false;$('assignment').textContent='';$('list').replaceChildren();
  $('file').value='';$('pin').value='';$('newPin').value='';$('back').href='index.html';$('back').textContent='Back to sign-in';
  stored=await profiles();$('profile').replaceChildren(...stored.map(v=>new Option(v.label,v.id)));
  $('unlock').hidden=!stored.length;$('setup').open=!stored.length;
}
async function show(p,id,key){
  active={p,id,key};$('refreshDrafts').hidden=false;$('gate').hidden=true;$('work').hidden=false;
  $('assignment').textContent=[levelName[p.role]+' agent',p.name,p.pollingUnit||p.ward||p.lga||p.state||p.stateCode,p.electionName||p.electionType].filter(Boolean).join(' · ');
  $('back').href=({pu:'polling-unit-agent',ward:'ward-collation',lga:'local-government-collation',state:'state-collation'})[p.role]+'-dashboard.html';$('back').textContent='Back to dashboard';
  $('slot').replaceChildren(...slots(p.role).map(s=>new Option(s.label,s.key)));choose();await refresh();scheduleSync();
}
function choose(){
  const s=selected();$('file').accept=s.video?'video/*,.mp4,.webm,.mov':s.pdf?'image/*,application/pdf,.pdf':'image/*';
  if(s.flexVideo)$('file').accept+=',video/*';
  $('savedState').textContent=draftLabel(entries.find(j=>j.slot===s.key));
  $('file').value='';$('compact').checked=false;$('photoChoice').hidden=true;
  $('fileHint').textContent=s.video?'Large videos are prepared on this device before queuing.':'';
}
$('slot').onchange=()=>{choose();$('capture').querySelector('button').disabled=entries.some(j=>j.slot===selected()?.key);};
$('file').onchange=()=>{const f=$('file').files[0];$('photoChoice').hidden=!/^image\/(jpeg|png|webp)$/i.test(f?.type||'');$('compact').checked=false;$('fileHint').textContent=f?f.name+' · '+size(f.size):'';};
async function refresh(){
  const owner=active;const rows=await jobsFor(owner.id);if(active!==owner)return;
  entries=rows.sort((a,b)=>a.time-b.time);
  const available=slots(active.p.role),pending=entries.filter(j=>j.status==='Queued on device');
  $('summary').textContent=pending.length+' queued · '+size(pending.reduce((sum,j)=>sum+j.size-j.offset,0))+' left to transfer';
  $('pendingCount').textContent=pending.length+' pending '+(pending.length===1?'draft':'drafts');
  $('savedState').textContent=draftLabel(entries.find(j=>j.slot===selected()?.key));
  $('list').replaceChildren();
  for(const j of entries){
    const li=document.createElement('li'),name=document.createElement('strong'),detail=document.createElement('small');
    name.textContent=available.find(s=>s.key===j.slot)?.label||j.slot;
    detail.textContent=draftLabel(j)+' · '+size(j.size)+' · '+new Date(j.time).toLocaleString();
    li.append(name,detail);
    if(j.status!=='Submitted'){
      const remove=document.createElement('button');remove.type='button';remove.className='secondary';remove.textContent='Discard';remove.disabled=busy;
      remove.onclick=()=>action(async()=>{if(confirm('Remove this queued copy from the device?'))await exclusive(()=>discard(j.id))});li.append(remove);
    }
    $('list').append(li);
  }
  $('sync').disabled=busy||!pending.length;
  $('capture').querySelector('fieldset').disabled=busy;
  $('capture').querySelector('button').disabled=busy||entries.some(j=>j.slot===selected()?.key);
}
async function exclusive(fn){
  if(!navigator.locks)throw Error('Open this page in a current browser that supports safe offline synchronisation.');
  return navigator.locks.request('eyes-evidence-'+active.id,{ifAvailable:true},lock=>{
    if(!lock)throw Error('This assignment is open for saving or synchronising in another tab.');return fn();
  });
}
let preparing;
function ready(){
  if(!preparing)preparing=prepareDevice().catch(err=>{preparing=null;throw err;});
  return preparing;
}
const prepareDevice=async()=>{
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
  const {assignmentForSetup}=await import('./evidence-sync.js');
  let assignment;
  try{assignment=await assignmentForSetup();}
  catch(e){
    if(e.code==='field/service-limit')throw Error('The online service has reached its limit. Open Offline evidence from your signed-in agent dashboard in this tab to use the assignment it already checked. If the dashboard cannot open, try again when service resumes.');
    throw e;
  }
  const {p,stillSignedIn}=assignment;
  const id=await digest(identity(p));if((await profiles()).some(v=>v.id===id))throw Error('This assignment is already set up. Unlock it with your offline passphrase.');
  const salt=bytes(16),key=await pinKey($('newPin').value,salt);
  const encrypted=await seal(key,enc.encode(JSON.stringify(p)),id);
  if(!stillSignedIn())throw Error('Your account changed. Return to your agent dashboard and open Offline evidence again.');
  await saveProfile({id,salt,encrypted,label:p.username+' · '+levelName[p.role]+' · '+(p.electionName||p.electionType)});
  forgetSetup();$('newPin').value='';let persisted=false;
  try{persisted=await navigator.storage?.persist?.()}catch{}
  await show(p,id,key);say('Ready for offline evidence.'+(persisted?'':' Keep your original files until synchronisation is confirmed.'));});};
$('unlock').onsubmit=e=>{e.preventDefault();action(async()=>{
  const v=stored.find(p=>p.id===$('profile').value);const key=await pinKey($('pin').value,v.salt);
  let p;try{p=JSON.parse(dec.decode(await unseal(key,v.encrypted,v.id)))}catch{throw Error('The offline passphrase did not unlock this assignment.');}
  $('pin').value='';await show(p,v.id,key);say('Device queue unlocked.');});};
$('lock').onclick=()=>action(async()=>{await loadGate();say('Device queue locked.');});

let syncTimer;
function scheduleSync(){
  clearTimeout(syncTimer);
  if(active&&navigator.onLine)syncTimer=setTimeout(()=>{if(!busy&&entries.some(isPending))sync();},350);
}
async function sync(){
  return action(async()=>{
    await sendPending(active,say);
    const current=await jobsFor(active.id);
    say(current.some(j=>j.status.startsWith('Already submitted'))?'A local copy needs review.':'Drafts are up to date.');
  });
}
$('capture').onsubmit=e=>{
  e.preventDefault();
  const file=$('file').files[0],slot=selected();
  action(async()=>{
    await saveEvidence(active,slot,file,$('compact').checked,say);
    choose();say('Saved as draft');scheduleSync();
  });
};
$('sync').onclick=sync;
$('refreshDrafts').onclick=sync;
addEventListener('online',scheduleSync);
addEventListener('focus',()=>{if(active&&!busy)refresh().then(scheduleSync).catch(e=>say(errorText(e)))});
addEventListener('drafts-changed',()=>{if(active&&!busy)refresh().catch(e=>say(errorText(e)))});
loadGate().then(async()=>{await ready();if(!busy&&!active)say(stored.length?'Unlock your saved assignment to continue.':'Set up this device while you have a connection.');}).catch(e=>say(errorText(e)));
