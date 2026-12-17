'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const {readFileSync, readdirSync} = require('node:fs');
const path = require('node:path');
const {Script,SourceTextModule} = require('node:vm');
const {assignment, signRequest, verifyReceipt, digest} = require('../website/functions/media');
const website=path.resolve(__dirname,'../website');
const read=file=>readFileSync(path.join(website,file),'utf8');
const pub=name=>read('public/'+name);
const rules=read('firestore.rules');
const now=1700000000000;
const uid='test-agent';
const agent={uid,active:true,status:'active',agentRole:'polling_unit_agent',candidateId:'test',electionType:'presidential',
  geography:{stateCode:'01',lgaCode:'02',wardCode:'03',pollingUnitCode:'004'}};
const account={active:true,status:'active'};
const device={uid,status:'active',deviceId:'local'};
const scope=assignment(uid,account,agent,device);
const config={key:'test',secret:'synthetic',cloud:'demo',preset:'signed_test'};
const input={size:4096,type:'image',transferId:'demo-transfer-001'};
const {params, record}=signRequest(input,scope,config,now);
const ticket={...record,expiresAt:{toMillis:()=>record.expiresAt.getTime()}};
const id=params.public_id;
const receipt={id,url:'https://res.cloudinary.com/demo/image/upload/v123/'+id+'.jpg',version:123,type:'image',
  signature:digest('public_id='+id+'&version=123synthetic','sha1')};

test('Active PU account binds the receipt to the assigned polling unit',()=>{
  assert.equal(scope.pollingUnitCode,'004');
  assert.equal(scope.uid,uid);
});
for(const [name,change] of Object.entries({
  'inactive account':[{active:false},agent,device],
  'wrong device owner':[account,agent,{...device,uid:'another'}],
  'missing device':[account,agent,null],
  'inactive agent':[account,{...agent,status:'disabled'},device],
  'unassigned agent':[account,{...agent,geography:{}},device],
  'unapproved media role':[account,{...agent,agentRole:'super_admin'},device]
})) test(name,()=>assert.throws(()=>assignment(uid,...change)));
for(const role of ['ward_collation_agent','local_government_collation_agent','state_collation_agent']){
  test('Assigned role '+role,()=>assert.equal(assignment(uid,account,{...agent,agentRole:role}).role,role));
}
test('No media secret returned to the browser',()=>{
  assert.equal(JSON.stringify(params).includes(config.secret),false);
  assert.equal(params.overwrite,'false');
  const expected='allowed_formats=jpg,jpeg,png,webp,heic,heif,pdf&overwrite=false&public_id='+id+'&timestamp=1700000000&upload_preset=signed_testsynthetic';
  assert.equal(params.signature,createHash('sha256').update(expected).digest('hex'));
});
test('Resumable transfers preserve their own ID',()=>{
  assert.equal(signRequest(input,scope,config,now+30000).params.public_id,id);
  assert.notEqual(signRequest(input,{...scope,uid:'different'},config,now).params.public_id,id);
});
for(const [name,change] of Object.entries({'oversized':{size:104857601},'empty':{size:0},'invalid media type':{type:'text'}})){
  test('Reject '+name,()=>assert.throws(()=>signRequest({...input,...change},scope,config,now)));
}
test('Correct receipt',()=>assert.equal(verifyReceipt(receipt,ticket,scope,config,now).uid,uid));
test('SHA-256 receipt',()=>assert.equal(verifyReceipt({...receipt,signature:digest('public_id='+id+'&version=123synthetic')},ticket,scope,config,now).url,receipt.url));
test('Expired receipt',()=>assert.throws(()=>verifyReceipt(receipt,ticket,scope,config,now+3600000)));
test('Assignment changed',()=>assert.throws(()=>verifyReceipt(receipt,ticket,{...scope,wardCode:'01'},config,now)));
for(const [name,change] of Object.entries({'version':{version:124},'account':{url:receipt.url.replace('/demo/','/other/')},'signature':{signature:'0'.repeat(64)},'resource':{type:'video'},'format':{url:receipt.url.replace('.jpg','.txt')}})){
  test('Reject mismatched '+name,()=>assert.throws(()=>verifyReceipt({...receipt,...change},ticket,scope,config,now)));
}
test('Manual EC8A ID in rules matches the original dashboard',()=>{
  const raw=rules.match(/let key = ('\[\{".*?);/s)[1];
  const d={agentUid:uid,electionType:'presidential',candidateId:'test',...agent.geography};
  const parts=raw.match(/'[^']*'|d[.]\w+/g).map(t=>t.startsWith("'")?t.slice(1,-1):d[t.slice(2)]);
  assert.equal(parts.join(''),JSON.stringify([d,'ec8a-form']));
  const party=JSON.parse(pub('polling-unit-agent-dashboard.html').match(/const partyCodes=(\[.*?\]);/)[1]);
  assert.equal(party.length,18);
  party.forEach((code,i)=>{
    assert.equal(rules.split("checkedVotes(rows["+i+"], '"+code+"')").length,2);
  });
});
test('All browser scripts parse, all inline hashes agree, local modules are packaged',()=>{
  let pages=0, scripts=0, uploads=0;
  const names=readdirSync(path.join(website,'public'));
  for(const file of names){
    if (!/\.(js|html)$/.test(file))continue;
    const text=pub(file);
    const code=[];
    assert.doesNotMatch(text,/#invite=[0-9a-f]{64}|BEGIN PRIVATE KEY|upload_preset/);
    if(file.endsWith('.html')){
      pages++;
      const csp=text.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)[1];
      const policy=csp.split('script-src ')[1].split(';')[0];
      assert.ok(!policy.includes('unsafe-'));
      for(const [,attrs,body] of text.matchAll(/<script\b([^>]*)>(.*?)<\/script\s*>/gis)){
        if (attrs.includes('application/json')) {JSON.parse(body);continue;}
        if (attrs.includes('src=')) continue;
        const hash=createHash('sha256').update(body).digest('base64');
        assert.ok(policy.includes("'sha256-"+hash+"'"),file);
        if(attrs.includes('module'))code.push(body);
        else { new Script(body); scripts++; }
      }
    }else code.push(text);
    for(const block of code){
      const mod=new SourceTextModule(block);
      scripts++;
      for(const specifier of mod.dependencySpecifiers) {
        if(specifier.startsWith('./'))assert.ok(names.includes(specifier.slice(2)),specifier);
      }
      const count=(block.match(/await authorizeFile\(/g)||[]).length;
      assert.equal((block.match(/await confirmFile\(/g)||[]).length,count,file);
      assert.equal((block.match(/https:\/\/api.cloudinary.com\/v1_1\//g)||[]).length,count,file);
      uploads+=count;
      if(block.includes('Authorization:') && file!=='security.js')assert.ok(block.includes('await appCheckToken()'));
    }
  }
  assert.equal(pages,24);
  assert.equal(uploads,12);
  assert.equal(scripts,43);
  assert.ok(names.includes('national-results.js'));
});

const codes=['INEC_36','INEC_36_01','INEC_36_01_01','INEC_36_01_01_001'];
const locationFields={stateCode:codes[0],lgaCode:codes[1],wardCode:codes[2],pollingUnitCode:codes[3]};
function form(id,createdAt,votes){
  return {id,createdAt,...locationFields,ballotAccounting:{voters:25,accreditedVoters:votes,totalValidVotes:votes,rejectedBallots:0},
    partyResults:[{party:'A',votes}]};
}
function nationalRoom(code='36'){
  let result;
  const self={postMessage:message=>{result=message.result}};
  new Script(pub('national-results.js')).runInNewContext({self});
  const send=data=>self.onmessage({data});
  let builds=0;
  const atlas={
    *[Symbol.iterator](){
      builds++;
      yield [['Demo state'],[['Demo LGA',null,null,null,null,code+'/01']]];
    }
  };
  send({type:'init',atlas,areaTables:[['stateCollations']]});
  function apply(key,rows,options={}){
    send({type:'changes',key,first:true,last:true,replace:false,
      items:rows.map(row=>typeof row==='string'?[row,null]:[row.id,row]),...options});
  }
  function show(route=[],limit=25){
    send({type:'view',route,limit,readyUnits:['INEC_'+code],
      states:{stateDirectory:'ready',lgas:'ready',wards:'ready',forms:'ready'}});
    return result;
  }
  return {apply,show,builds:()=>builds};
}

test('National totals count each unit once through corrections, late arrivals, removal and reconnect',()=>{
  const {apply,show}=nationalRoom();
  apply('forms',[form('a',1000,5)]);
  assert.equal(show().summary.f.valid,5);
  apply('forms',[form('b',2000,8),form('older',500,3)]);
  let result=show([],1);
  assert.equal(result.uploadCount,3);
  assert.equal(result.uploads.length,1);
  assert.equal(result.uploads[0].r.id,'b');
  assert.equal(result.summary.received,1);
  assert.equal(result.summary.f.valid,8);
  assert.equal(result.history.at(-1)[1],32);
  apply('forms',[form('b',2000,9)]);
  assert.equal(show().summary.f.valid,9);
  apply('forms',['b']);
  assert.equal(show().summary.f.valid,5);
  apply('forms',[],{replace:true});
  assert.equal(show().summary.received,0);
  assert.equal(show().history.length,0);
});

test('National directory joins live results, preserves scope and flags inconsistent data',()=>{
  const {apply,show}=nationalRoom();
  apply('forms',[form('a',1000,5)]);
  assert.equal(show().summary.known,false);
  apply('units/'+codes[0],[{id:codes[3],stateCode:codes[0],lgaCode:codes[1],wardCode:codes[2],name:'Test school'}]);
  const ward=show(codes.slice(0,3));
  assert.equal(ward.summary.known,true);
  assert.equal(ward.summary.expected,1);
  assert.equal(ward.list[0].name,'Test school');
  assert.equal(show(codes).records[0].id,'a');
  apply('stateCollations',[{id:'one',stateCode:codes[0]},{id:'two',stateCode:'INEC_07'}]);
  assert.equal(show([codes[0]]).files.length,1);
  const partial=form('b',1000,6);
  partial.ballotAccounting.totalValidVotes=7;
  apply('forms',[partial,{id:'orphan'}]);
  assert.equal(show().unmatched,1);
  assert.equal(show().summary.f.incomplete,true);
  assert.equal(show().summary.f.valid,7);
  assert.equal(show().history.at(-1)[1],24);
});

test('National incident counts and backup requests stay separate from EC8A totals',()=>{
  const {apply,show}=nationalRoom();
  apply('reports',[{...locationFields,id:'a',reportType:'over_voting'}]);
  apply('over',[{...locationFields,id:'b'}]);
  apply('backups',[{...locationFields,id:'help'}]);
  assert.equal(show().incidents['Over-voting'],1);
  apply('alerts',Array.from({length:9},(_,i)=>({...locationFields,id:String(i),createdAt:i})));
  const result=show();
  assert.equal(result.incidents['Vote buying'],9);
  assert.equal(result.current.alerts.length,5);
  assert.equal(result.current.alerts[0].id,'8');
  assert.equal(result.current.backups[0].id,'help');
  assert.equal(result.summary.received,0);
  assert.equal(result.uploadCount,11);
});

test('National worker publishes complete batches and preserves chart endpoints',()=>{
  const {apply,show}=nationalRoom();
  const results=Array.from({length:700},(_,i)=>form(String(i),100+i,i%20));
  apply('forms',results.slice(0,500),{last:false});
  assert.equal(show().summary.received,0);
  apply('forms',results.slice(500),{first:false});
  const result=show();
  assert.equal(result.uploadCount,700);
  assert.equal(result.summary.received,1);
  assert.equal(result.summary.f.valid,19);
  assert.ok(result.history.length<=502);
  assert.equal(result.history[0][0],100);
  assert.equal(result.history.at(-1)[0],799);
});

test('A leading zero in the state code preserves the national index when its directory arrives',()=>{
  const {apply,show,builds}=nationalRoom('01');
  const unit={id:'INEC_01_01_01_001',stateCode:'INEC_01',lgaCode:'INEC_01_01',wardCode:'INEC_01_01_01'};
  apply('forms',[{...form('a',1000,7),...unit,pollingUnitCode:unit.id}]);
  assert.equal(show().summary.f.valid,7);
  apply('units/INEC_01',[unit]);
  assert.equal(show().summary.known,true);
  assert.equal(builds(),1);
});
