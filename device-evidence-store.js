// An evidence item, its encrypted file and its queue state commit in one transaction.
export const CHUNK=6*1024*1024;
const utf8=new TextEncoder();
let database;
const changes=typeof window!=='undefined'&&typeof BroadcastChannel!=='undefined'?new BroadcastChannel('eyes-field-drafts'):null;
if(changes)changes.onmessage=()=>window.dispatchEvent(new Event('drafts-changed'));
export function openStore(){
  if(!database)database=new Promise((resolve,reject)=>{
    const r=indexedDB.open('the-eyes-field-evidence',1);
    r.onupgradeneeded=()=>{
      const db=r.result;
      db.createObjectStore('profiles',{keyPath:'id'});
      const jobs=db.createObjectStore('jobs',{keyPath:'id'});
      jobs.createIndex('owner','owner');
      jobs.createIndex('slot',['owner','slot'],{unique:true});
      db.createObjectStore('files');
    };
    r.onsuccess=()=>resolve(r.result);r.onerror=()=>{database=null;reject(r.error)};
  });
  return database;
}
async function transaction(names,mode,work){
  const db=await openStore();
  return new Promise((resolve,reject)=>{
    const t=db.transaction(names,mode);
    let result;
    t.oncomplete=()=>{
      resolve(result?.result);
      if(mode==='readwrite'&&names.includes('jobs')&&typeof window!=='undefined'){
        window.dispatchEvent(new Event('drafts-changed'));
        changes?.postMessage('refresh');
      }
    };
    t.onabort=()=>reject(t.error||Error('Device storage could not save this change.'));
    try{result=work(t)}catch(e){t.abort();reject(e)}
  });
}
// Store one browser-managed, non-exportable key for each signed-in assignment.
export async function deviceKey(id){
  const read=()=>transaction(['profiles'],'readonly',t=>t.objectStore('profiles').get(id));
  const existing=await read();
  if(existing)return existing.key;
  const key=await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt']);
  try{
    await transaction(['profiles'],'readwrite',t=>t.objectStore('profiles').add({id,key}));
  }catch(e){
    if(e.name!=='ConstraintError')throw e;
    return (await read()).key;
  }
  navigator.storage?.persist?.().catch(()=>{});
  return key;
}
export const jobsFor=owner=>transaction(['jobs'],'readonly',t=>t.objectStore('jobs').index('owner').getAll(owner));
export const fileFor=id=>transaction(['files'],'readonly',t=>t.objectStore('files').get(id));
export const checkpoint=j=>transaction(['jobs'],'readwrite',t=>t.objectStore('jobs').put(j));
export const addJob=(j,file)=>transaction(['jobs','files'],'readwrite',t=>{
  t.objectStore('files').add(file,j.id);t.objectStore('jobs').add(j);
});
export const finishJob=j=>transaction(['jobs','files'],'readwrite',t=>{
  t.objectStore('jobs').put({...j,status:'Submitted',media:null,offset:j.size});t.objectStore('files').delete(j.id);
});
export const discard=id=>transaction(['jobs','files'],'readwrite',t=>{
  t.objectStore('jobs').delete(id);t.objectStore('files').delete(id);
});
export const bytes=n=>crypto.getRandomValues(new Uint8Array(n));
export async function seal(key,plain,context){
  const iv=bytes(12);
  const data=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:utf8.encode(context)},key,plain);
  return new Blob([iv,data]);
}
export async function unseal(key,blob,context){
  return crypto.subtle.decrypt({name:'AES-GCM',iv:await blob.slice(0,12).arrayBuffer(),additionalData:utf8.encode(context)},key,await blob.slice(12).arrayBuffer());
}
export async function pack(file,key,id){
  const parts=[];
  for(let pos=0;pos<file.size;pos+=CHUNK){
    parts.push(await seal(key,await file.slice(pos,pos+CHUNK).arrayBuffer(),id+'/'+pos));
  }
  return new Blob(parts);
}
export async function unpackChunk(blob,key,id,offset,size){
  const start=offset+28*(offset/CHUNK);
  return unseal(key,blob.slice(start,start+Math.min(CHUNK,size-offset)+28),id+'/'+offset);
}
export async function digest(value){
  const hash=await crypto.subtle.digest('SHA-256',typeof value==='string'?utf8.encode(value):value);
  return Array.from(new Uint8Array(hash),v=>v.toString(16).padStart(2,'0')).join('');
}
