// Only temporary routing data is handed to the setup screen. File contents,
// passphrases and encryption keys stay out of session storage.
import {depth,geoFields} from './manual-evidence-types.js';
const storageKey='the-eyes:offline-setup:v1';
const validity=10*60*1000;

export function forgetSetup(){
  try{sessionStorage.removeItem(storageKey);}catch{}
}

function usable(p){
  if(!p||!Object.hasOwn(depth,p.role))return false;
  const fields=['uid','candidateId','electionType',...geoFields.slice(0,depth[p.role])];
  return fields.every(field=>typeof p[field]==='string'&&p[field].trim());
}

export function offerSetup(profile){
  forgetSetup();
  if(!usable(profile))return;
  const fields=['uid','role','username','electionType','candidateId','electionName'];
  for(const code of geoFields.slice(0,depth[profile.role]))fields.push(code,code.slice(0,-4));
  const p=Object.fromEntries(fields.filter(k=>typeof profile[k]==='string').map(k=>[k,profile[k]]));
  try{sessionStorage.setItem(storageKey,JSON.stringify({p,at:Date.now()}));}catch{}
}

export function recentSetup(uid){
  let saved;
  try{saved=JSON.parse(sessionStorage.getItem(storageKey));}catch{}
  const age=Date.now()-saved?.at;
  if(!Number.isFinite(age)||age<0||age>validity||!usable(saved.p)||saved.p.uid!==uid){
    forgetSetup();return null;
  }
  return saved.p;
}
