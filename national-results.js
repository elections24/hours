'use strict';

// The worker owns one confirmed officer session. No records are persisted here.
const fields=['stateCode','lgaCode','wardCode','pollingUnitCode'];
const norm=v=>String(v??'').trim().toLowerCase().replace(/\b(state|lga|local government area|area council)\b/g,'').replace(/[^a-z0-9]/g,'');
function areaKey(name) {
  const k=norm(name);
  if (/^(fct|federalcapitalterritory|abuja)(fct|abuja|federalcapitalterritory)*$/.test(k)) return 'fct';
  return ({nassarawa:'nasarawa',amac:'abujamunicipal',municipal:'abujamunicipal',birninmagajikiyaw:'birninmagaji'})[k]||k;
}
const number=v=>(typeof v==='number'||(typeof v==='string'&&v.trim()!=='')) && Number.isSafeInteger(Number(v)) && Number(v)>=0?Number(v):null;
const sum=values=>values.length&&values.every(v=>v!==null&&v!==undefined)?values.reduce((s,v)=>s+v,0):null;
const stamp=r=>{const v=r.createdAt||r.requestOpenedAt;return v?.toMillis?.()||(typeof v==='number'?v:Date.parse(v))||0};
function figures(record) {
  const votes=Object.create(null);
  const a=record.ballotAccounting||{};
  const registered=number(a.voters) ,accredited=number(a.accreditedVoters),valid=number(a.totalValidVotes),rejected=number(a.rejectedBallots);
  for(const row of Array.isArray(record.partyResults)?record.partyResults:[]){
    const p=row?.party||row?.partyCode||row?.abbreviation||row?.partyName||row?.code;
    const n=number(row?.votes??row?.voteCount??row?.totalVotes);
    if(typeof p==='string'&&p.trim()&&n!==null)votes[p.trim().toUpperCase()]=n;
  }
  const incomplete=valid==null||!Object.keys(votes).length||sum(Object.values(votes))!==valid;
  return {votes,registered,accredited,valid,rejected,incomplete};
}
function ordered(votes){return Object.entries(votes).sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0]))}
function normalize(raw){
  if(typeof raw==='string' && /^INEC_\d{2}_\d{2}(?:_\d{2}(?:_\d{3})?)?$/.test(raw)){
    return raw.slice(5).replaceAll('_','/');
  }
  let code=String(raw??'').trim().toUpperCase().replace(/^INEC_/,'').replace(/^(\d{2})_(?=\d)/,'$1/');
  if(/^\d\d\/[\d_]+$/.test(code))code=code.replaceAll('_','/');
  return /^\d+$/.test(code)?String(Number(code)):code;
}

// Build the directory once. Subsequent record changes touch only their ancestor paths.
const byAreaName = new Intl.Collator('en', {numeric:true});
const counts = ['registered','accredited','valid','rejected'];
const uploadFeeds = ['forms','evidence','reports','legacyIncidents','over','alerts'];
const recordFeeds = [...uploadFeeds,'backups','stateRequests'];
const directoryFeeds = ['stateDirectory','lgas','wards'];
const prettyCount = new Intl.NumberFormat('en-NG');
const compareForms = (a,b) => a.time-b.time || a.r.id.localeCompare(b.r.id);
const compareUploads = (a,b) => a.time-b.time || uploadFeeds.indexOf(b.key)-uploadFeeds.indexOf(a.key)
  || (a.r.id===b.r.id ? 0 : a.r.id<b.r.id ? 1 : -1);

function node(id,name,code,level=-1){
  return {
    id,name,code,level,children:[],index:level<3?new Map():null,
    records:new Set(),unmatched:0,listed:false,needsSort:false
  };
}

// Children already hold their latest per-unit counts. Missing numbers stay unknown.
function rollUp(area){
  if(area.level===3){
    let last=null;
    for(const record of area.records){
      if(record.key==='forms' && (!last || compareForms(record,last)>0))last=record;
    }
    if(area.last!==last?.r){
      area.last=last?.r;
      area.f=last?figures(last.r):null;
    }
    area.received=last?1:0;
    area.expected=area.listed?1:0;
    area.covered=area.listed;
    return;
  }
  if(area.needsSort){
    area.children.sort((a,b)=>byAreaName.compare(a.name,b.name));
    area.needsSort=false;
  }
  const votes=Object.create(null);
  const totals={votes,registered:0,accredited:0,valid:0,rejected:0,incomplete:false};
  area.expected=0;
  area.received=0;
  area.covered=area.children.length>0 && !area.unmatched;
  for(const child of area.children){
    area.expected+=child.expected;
    area.covered=area.covered && child.covered;
    if(!child.received)continue;
    const f=child.f;
    for(const field of counts){
      totals[field]=f[field]==null || totals[field]==null?null:totals[field]+f[field];
    }
    for(const party in f.votes){
      if(area.received && !(party in votes))totals.incomplete=true;
      votes[party]=(votes[party]??0)+f.votes[party];
    }
    if(!totals.incomplete){
      for(const party in votes)if(!(party in f.votes))totals.incomplete=true;
    }
    if(f.incomplete)totals.incomplete=true;
    area.received+=child.received;
  }
  if(!area.received)for(const field of counts)totals[field]=null;
  area.f=totals;
}

// Keep the cumulative series for the open area. Late arrivals and corrections
// invalidate it, while an ordinary chronological append costs one update.
class Turnout {
  latest=new Map();
  registered=0;
  accredited=0;
  missing=0;
  points=[];
  last=null;
  add(record){
    if(!record.unit || record.time<=0)return;
    this.sampled=null;
    if(this.last && record.time===this.last.time && this.points.at(-1)?.[0]===record.time)this.points.pop();
    const previous=this.latest.get(record.unit);
    if(previous)this.adjust(previous,-1);
    this.latest.set(record.unit,record.r);
    this.adjust(record.r,1);
    this.last=record;
    if(!this.missing && this.registered>0)this.points.push([record.time,100*this.accredited/this.registered]);
  }
  adjust(row,sign){
    const ballot=row.ballotAccounting||{};
    const reg=number(ballot.voters),acc=number(ballot.accreditedVoters);
    if(reg==null || acc==null)this.missing+=sign;
    this.registered+=sign*(reg??0);
    this.accredited+=sign*(acc??0);
  }
  // A 500px chart needs the extremes in each interval, plus both endpoints.
  sample(){
    const p=this.points;
    if(p.length<=502)return p;
    if(this.sampled)return this.sampled;
    const out=[p[0]];
    for(let i=0;i<250;i++){
      const start=1+Math.floor(i*(p.length-2)/250);
      const end=1+Math.floor((i+1)*(p.length-2)/250);
      let lo=start,hi=start;
      for(let j=start+1;j<end;j++){
        if(p[j][1]<p[lo][1])lo=j;
        if(p[j][1]>p[hi][1])hi=j;
      }
      out.push(p[Math.min(lo,hi)]);
      if(lo!==hi)out.push(p[Math.max(lo,hi)]);
    }
    out.push(p.at(-1));
    this.sampled=out;
    return out;
  }
}

function displayRow(record){
  const {chain,r}=record;
  if(!chain.length)return r;
  return {...r,state:chain[0].name,lga:chain[1]?.name||r.lga,ward:chain[2]?.name||r.ward,
    pollingUnit:chain[3]?.name||r.pollingUnit,inecCode:chain[3]?.full||r.inecCode};
}

function incidentSummary(other){
  const records={};
  for(const key of ['reports','legacyIncidents','over','alerts']){
    records[key]=other[key].map(item=>item.r);
  }
  const incidents={'Violence':0,'Over-voting':0,'Vote buying':0,'Other':0};
  const reports=[...records.reports,...records.legacyIncidents];
  const stages=new Set(['opening of polls','accreditation','voting process','vote counting','result announcement','closing of polls','routine']);
  const overUnits=new Set();
  for(const r of reports){
    const k=String(r.reportType||r.category||r.incidentType||'').toLowerCase().replace(/[_-]/g,' ').trim();
    if(k.includes('success')||stages.has(k))continue;
    const group=k.includes('violen')?'Violence':/over ?vot/.test(k)?'Over-voting':k.includes('vote buy')?'Vote buying':'Other';
    if(group==='Over-voting')overUnits.add(JSON.stringify(fields.map(k=>r[k])));
    incidents[group]++;
  }
  for(const r of records.over){
    const key=JSON.stringify(fields.map(k=>r[k]));
    if(!overUnits.has(key)){incidents['Over-voting']++;overUnits.add(key)}
  }
  incidents['Vote buying']+=records.alerts.length;
  return incidents;
}

// Only the visible route needs a chronological upload index and a chart.
class AreaView {
  uploads=[];
  other={reports:[],legacyIncidents:[],alerts:[],over:[],backups:[],stateRequests:[]};
  constructor(area){
    this.area=area;
    for(const record of area.records){
      if(uploadFeeds.includes(record.key))this.uploads.push(record);
      this.other[record.key]?.push(record);
    }
    this.uploads.sort(compareUploads);
  }
  add(record){
    if(this.other[record.key]){
      this.other[record.key].push(record);
      this.incidents=null;
    }
    if(!uploadFeeds.includes(record.key))return;
    if(!this.uploads.length || compareUploads(this.uploads.at(-1),record)<=0){
      this.uploads.push(record);
    }else{
      let low=0,high=this.uploads.length;
      while(low<high){
        const mid=(low+high)>>>1;
        if(compareUploads(this.uploads[mid],record)<0)low=mid+1;
        else high=mid;
      }
      this.uploads.splice(low,0,record);
    }
    if(record.key==='forms' && this.trend){
      if(this.trend.last && compareForms(record,this.trend.last)<0)this.trend=null;
      else this.trend.add(record);
    }
  }
  history(){
    if(!this.trend){
      this.trend=new Turnout();
      // The upload list uses descending document ids for ties. Resolve tied
      // result timestamps in the same ascending id order as the latest form.
      let tied=[];
      const flush=()=>{
        if(tied.length>1)tied.sort(compareForms);
        for(const entry of tied)this.trend.add(entry);
        tied.length=0;
      };
      for(const record of this.uploads){
        if(record.key!=='forms')continue;
        if(tied.length && record.time!==tied[0].time)flush();
        tied.push(record);
      }
      flush();
    }
    return this.trend.sample();
  }
}

function link(parent,level,raw,name,geo=null,fullCode=''){
  const id=String(raw??'').trim();
  if(!id)return null;
  // Result rows generally use the same identifiers as the loaded directory.
  if(!geo && !fullCode){
    const matched=parent.index.get(normalize(id));
    if(matched && matched.name!==matched.id && matched.name!==matched.code)return matched;
  }
  const codes=[id,fullCode,geo?.inecCode,geo?.code,geo?.serialCode,geo?.[fields[level]]].map(normalize).filter(Boolean);
  const full=codes.find(code=>/^\d\d\/\d\d(\/\d\d(\/\d{3})?)?$/.test(code)&&code.split('/').length===level+1);
  const serial=full?normalize(full.split('/').at(-1)):null;
  let area=parent.index.get(codes[0]);
  if(area===null)return null;
  if(!area)area=codes.slice(1).map(code=>parent.index.get(code)).find(Boolean);
  if(!area&&serial){
    const local=parent.index.get(serial);
    if(local&&(!local.full||local.full===full))area=local;
  }
  if(!area&&level===1&&name&&!full)area=parent.children.find(a=>areaKey(a.name)===areaKey(name));
  if(!area){
    area=node(id,name||full||id,full||geo?.code||geo?.serialCode||id,level);
    parent.needsSort=true;
    parent.children.push(area);
  }
  if(name && name!==area.name && (geo||area.name===area.id||area.name===area.code)){
    area.name=name;
    parent.needsSort=true;
  }
  if(geo){
    area.listed=true;
    area.address=geo.address||geo.locationDescription||'';
  }
  if(full){area.full=full;area.code=full}
  if(serial)codes.push(serial);
  for(const alias of codes){
    if(!parent.index.has(alias))parent.index.set(alias,area);
    else if(parent.index.get(alias)!==area)parent.index.set(alias,null);
  }
  return area;
}
function buildTree(){
  const root=node('NG','Nigeria','NG');
  const byName=new Map();
  for(const [shape,lgas] of atlas){
    const code=lgas[0][5].slice(0,2);
    const state=link(root,0,'INEC_'+code,shape[0]);
    state.shape=shape;
    state.legacy=0;
    state.code=code;
    state.stateIds=new Set([state.id]);
    byName.set(areaKey(state.name),state);
    for(const boundary of lgas){
      const item=link(state,1,'INEC_'+boundary[5].replace('/','_'),boundary[0]);
      item.shape=boundary;
    }
  }
  function resolveState(row,directory=false){
    const id=directory?row.id:row.stateCode||row.geography?.stateCode;
    const name=directory?row.name||row.stateName:row.state||row.stateName||row.geography?.state;
    const code=String(row.inecCode||row.geography?.inecCode||'').split('/')[0];
    const area=root.index.get(normalize(id))||root.index.get(normalize(code))||byName.get(areaKey(name));
    if(!area)return null;
    if(id){
      area.stateIds.add(id);
      root.index.set(normalize(id),area);
    }
    return area;
  }
  for(const row of rows('stateDirectory'))resolveState(row,true);

  function locate(row,limit,fromDirectory){
    let parent=resolveState(row);
    if(!parent)return [];
    const chain=[parent];
    const full=String(row.inecCode||row.geography?.inecCode||'').trim();
    const parts=/^\d{2}\/\d{2}\/\d{2}\/\d{3}$/.test(full)?full.split('/'):[];
    for(let level=1;level<=limit;level++){
      const field=fields[level],base=field.slice(0,-4);
      const geo=fromDirectory&&level===limit?row:null;
      const raw=geo?row.id:row[field]||row.geography?.[field]||parts[level];
      const name=geo?(geo.name||geo[base+'Name']||geo.label):row[base]||row[base+'Name']||row.geography?.[base];
      const area=link(parent,level,raw,typeof name==='string'?name:null,geo,
        parts.length?parts.slice(0,level+1).join('/'):'');
      if(!area)break;
      parent=area;chain.push(area);
    }
    return chain;
  }
  for(const row of rows('lgas'))locate(row,1,true);
  for(const row of rows('wards'))locate(row,2,true);
  for(const [key,directory] of sources){
    if(key.startsWith('units/'))for(const row of directory.values())locate(row,3,true);
  }

  let view=null;
  const attached=new Map(recordFeeds.map(key=>[key,new Map()]));
  const dirty=Array.from({length:5},()=>new Set());
  let initializing=true;
  function mark(chain){
    if(initializing)return;
    dirty[0].add(root);
    for(const area of chain)dirty[area.level+1].add(area);
  }
  function attach(key,r){
    const chain=locate(r,key==='stateRequests'?0:3,false);
    const record={key,r,time:stamp(r),chain,unit:chain[3]};
    attached.get(key).set(r.id,record);
    if(chain[0] && key!=='stateRequests' && !/^\d\d\/\d\d\/\d\d\/\d{3}$/.test(normalize(r.pollingUnitCode))){
      chain[0].legacy++;
    }
    if(key==='forms' && !record.unit){
      root.unmatched++;
      for(const area of chain)area.unmatched++;
    }else{
      root.records.add(record);
      for(const area of chain)area.records.add(record);
      if(view && view.area.records.has(record))view.add(record);
    }
    mark(chain);
  }
  function detach(record){
    const {key,chain,unit,r}=record;
    if(chain[0] && key!=='stateRequests' && !/^\d\d\/\d\d\/\d\d\/\d{3}$/.test(normalize(r.pollingUnitCode))){
      chain[0].legacy--;
    }
    if(key==='forms' && !unit){
      root.unmatched--;
      for(const area of chain)area.unmatched--;
    }else{
      if(view?.area.records.has(record))view=null;
      root.records.delete(record);
      for(const area of chain)area.records.delete(record);
    }
    attached.get(key).delete(r.id);
    mark(chain);
  }
  function change(key,id,r){
    const previous=attached.get(key).get(id);
    if(previous){
      // A moved or removed record can leave a synthetic area or an alias
      // behind. Resolve the directory again if its structural key changes.
      if(!r || !sameLocation(previous.r,r))return false;
      detach(previous);
    }
    if(r)attach(key,r);
    return true;
  }
  function refresh(){
    for(let i=dirty.length-1;i>=0;i--){
      for(const area of dirty[i])rollUp(area);
      dirty[i].clear();
    }
  }
  function open(area){
    if(view?.area!==area)view=new AreaView(area);
    return view;
  }
  for(const key of recordFeeds)for(const r of rows(key))attach(key,r);
  function initialize(area){
    for(const child of area.children)initialize(child);
    rollUp(area);
  }
  initialize(root);
  initializing=false;

  // A new state directory with canonical identifiers can join the existing
  // hierarchy directly. Rebuild for legacy aliases to keep directory precedence.
  function addUnits(code,batch){
    const state=root.index.get(normalize(code));
    if(!state || state.legacy || state.unmatched)return false;
    const stateCode=normalize(code);
    const prefix=stateCode.padStart(2,'0');
    for(const row of batch.values()){
      const full=normalize(row.id);
      if(!/^\d\d\/\d\d\/\d\d\/\d{3}$/.test(full) ||
          full.slice(0,2)!==prefix || normalize(row.stateCode)!==stateCode ||
          normalize(row.lgaCode)!==full.slice(0,5) ||
          normalize(row.wardCode)!==full.slice(0,8))return false;
      const lga=state.index.get(full.slice(0,5));
      const ward=lga?.index.get(full.slice(0,8));
      const unit=ward?.index.get(full);
      if(unit && !row.serialCode && !row.code && !row.pollingUnitCode &&
          (!row.inecCode || row.inecCode===full)){
        unit.address=row.address||row.locationDescription||'';
        unit.listed=true;
        const name=row.name||row.pollingUnitName||row.label;
        if(typeof name==='string' && name!==unit.name){
          unit.name=name;
          ward.needsSort=true;
        }
        unit.expected=1;
        unit.covered=true;
        mark([state,lga,ward]);
        continue;
      }
      const chain=locate(row,3,true);
      if(chain.length!==4 || chain[0]!==state)return false;
      mark(chain);
    }
    return true;
  }
  return {root,change,refresh,open,addUnits,dropView(){view=null}};
}

function sameLocation(a,b){
  for(const field of ['stateCode','lgaCode','wardCode','pollingUnitCode','inecCode',
    'state','lga','ward','pollingUnit','stateName','lgaName','wardName','pollingUnitName']){
    if(a[field]!==b[field] || a.geography?.[field]!==b.geography?.[field])return false;
  }
  return true;
}

let atlas,areaTables,index=null;
const sources=new Map(),pending=new Map();
const rows=key=>sources.get(key)?.values()||[];

function commit(key,replacement,changes){
  let source=sources.get(key);
  // Adopt a complete batch directly. It has already been keyed by document id.
  if(replacement && recordFeeds.includes(key)){
    if(source?.size)index=null;
    sources.set(key,changes);
    if(index){
      if(changes.size>256)index.dropView();
      for(const row of changes.values())index.change(key,row.id,row);
    }
    return;
  }
  const initial=!source?.size;
  if(!source || replacement){
    source=new Map();
    sources.set(key,source);
  }
  if(directoryFeeds.includes(key) && (!initial || changes.size))index=null;
  if(index && key.startsWith('units/') && (!initial || !index.addUnits(key.slice(6),changes)))index=null;
  // Sort a burst once, instead of splicing thousands of individual rows.
  if(index && changes.size>256 && recordFeeds.includes(key))index.dropView();
  for(const [id,r] of changes){
    if(r)source.set(id,r);
    else source.delete(id);
    if(index && recordFeeds.includes(key) && !index.change(key,id,r))index=null;
  }
}

function describe(area,idx,confirmed,formsReady){
  const f=area.f||{votes:{},incomplete:false,registered:null,accredited:null,valid:null,rejected:null};
  const pairs=ordered(f.votes);
  const [first,second]=pairs;
  const known=confirmed && area.covered;
  const count=prettyCount.format(area.received)+(known?' / '+prettyCount.format(area.expected):'');
  return {
    name:area.name,id:area.id,code:area.code,shape:area.shape,address:area.address,idx,
    f,pairs,known,received:area.received,expected:area.expected,
    last:area.level===3?area.last:area.received>0,
    leading:!f.incomplete && first?.[1]>(second?.[1]??0)?first[0]:null,
    coverage:formsReady && area.level<3?count+((known?area.expected:area.received)===1?' PU':' PUs'):'',
    everyLgaReporting:area.level===0 && area.children.every(child=>child.received>0)
  };
}

function projection({route,limit,states,readyUnits}){
  if(!index)index=buildTree();
  else index.refresh();
  const root=index.root;
  const path=[];
  let area=root;
  for(const id of route){
    const child=area.index.get(normalize(id));
    if(!child)break;
    path.push(child);
    area=child;
  }
  const ready=new Set(readyUnits);
  const directoriesReady=directoryFeeds.every(key=>states[key]==='ready');
  const covered=state=>[...state.stateIds].every(id=>ready.has(id));
  const watch=[];
  for(const state of root.children){
    if(state===path[0] || state.legacy || state.children.every(lga=>lga.received>0)){
      for(const code of state.stateIds)if(!ready.has(code))watch.push(code);
    }
  }
  const regions=path.length?[path[0]]:root.children;
  const resolving=regions.some(state=>state.legacy && !covered(state));
  const confirmed=directoriesReady && regions.every(covered);
  const formsReady=states.forms==='ready';
  const list=(path.length===4?[area]:area.children).map((child,i)=>
    describe(child,i,path.length?confirmed:directoriesReady && covered(child),formsReady));
  const view=index.open(area);
  if(!view.incidents){
    view.incidents=incidentSummary(view.other);
    view.other.alerts.sort((a,b)=>b.time-a.time);
  }
  const current={
    backups:view.other.backups.map(displayRow),
    stateRequests:view.other.stateRequests.map(displayRow),
    alerts:view.other.alerts.slice(0,5).map(displayRow)
  };
  const uploads=view.uploads.slice(-limit).reverse().map(record=>({key:record.key,r:displayRow(record)}));
  const files=[];
  for(const key of areaTables[path.length-1]||[]){
    for(const r of rows(key)){
      let parent=root;
      for(let i=0;i<path.length&&parent;i++)parent=parent.index.get(normalize(r[fields[i]]));
      if(parent===area)files.push({...r,id:key+'/'+r.id});
    }
  }
  return {
    path:path.map(({id,name,code,address})=>({id,name,code,address})),watch,list,files,
    current,incidents:view.incidents,names:Array.from(rows('names')),uploads,uploadCount:view.uploads.length,
    latest:view.uploads.at(-1)?.time||0,history:view.history(),
    records:path.length===4?view.uploads.slice().reverse().map(displayRow):[],
    summary:describe(area,0,confirmed,formsReady),unmatched:area.unmatched,
    ready:formsReady && directoriesReady && !resolving
  };
}

self.onmessage=({data})=>{
  if(data.type==='init'){
    atlas=data.atlas;
    areaTables=data.areaTables;
  }else if(data.type==='changes'){
    const {key,first,last,replace,items}=data;
    if(first)pending.set(key,new Map());
    const batch=pending.get(key);
    for(const [id,row] of items)batch.set(id,row);
    if(last){
      commit(key,replace,batch);
      pending.delete(key);
    }
  }else if(data.type==='view'){
    const result=projection(data);
    self.postMessage({result,revision:data.revision,states:data.states});
  }
};
