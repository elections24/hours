import {digest} from './device-evidence-store.js';
export const roles={polling_unit_agent:'pu',ward_collation_agent:'ward',ward_collation:'ward',local_government_collation_agent:'lga',local_government_collation:'lga',lga_collation_agent:'lga',state_collation_agent:'state',state_collation:'state'};
export const levelName={pu:'Polling unit',ward:'Ward',lga:'Local government',state:'State'};
export const depth={pu:4,ward:3,lga:2,state:1};
const pu=[
 ['ec8a','Successful · Form EC8A','successful_ec8a_photo'],['duplicate','Successful · Duplicate copy','successful_ec8a_duplicate'],['video','Successful · Video','successful_election_video'],
 ['ov-ec8a','Over-voting · Form EC40G','over_voting_ec40g_pu_photo'],['ov-duplicate','Over-voting · Duplicate copy','over_voting_ec8a_duplicate'],['ov-video','Over-voting · Video','over_voting_video'],
 ['violence-ec40g','Violence · Form EC40G','violence_ec40g_photo'],['violence-duplicate','Violence · Duplicate copy','violence_ec40g_duplicate'],['violence-video','Violence · Video','violence_video']
];
export function slots(role){
  if(role==='pu')return pu.map(([key,label,type])=>({key,label,type,video:key.endsWith('video'),pdf:key.includes('duplicate')}));
  const form={ward:'ec8b',lga:'ec8c',state:'ec8d'}[role];
  if(!form)throw Error('Unsupported agent role.');
  const groups=[['successful',form,'Successful · Form '+form.toUpperCase()],['successful','duplicate','Successful · Duplicate copy'],['successful','video','Successful · Video'],['violence','ec40g','Violence · Form EC40G'],['violence','duplicate','Violence · Duplicate copy'],['violence','video','Violence · Video'],['expose','original','Expose · Original copy'],['expose',role==='ward'?'fake':'altered','Expose · Altered copy']];
  const wardTypes=['WARD_EC8B','WARD_EC8B_DUPLICATE','WARD_SUCCESSFUL_VIDEO','WARD_VIOLENCE_EC40G','WARD_VIOLENCE_DUPLICATE','WARD_VIOLENCE_VIDEO','WARD_EXPOSE_ORIGINAL','WARD_EXPOSE_ALTERED_COPY'];
  const result=groups.map(([group,action,label],i)=>({key:group+'/'+action,group,action,label,type:role==='ward'?wardTypes[i]:null,flexVideo:role==='ward'&&group==='successful'&&['duplicate',form].includes(action),template:role==='ward'&&group==='successful'&&action===form,video:action==='video',pdf:action!=='video'&&!(role==='ward'&&i<=1)}));
  if(role==='ward')result.push({key:'violence/eform',group:'violence',action:'eform',label:'Violence · E-Form document',storageRoute:true,pdf:true,office:true});
  return result;
}
export const geoFields=['stateCode','lgaCode','wardCode','pollingUnitCode'];
export function identity(p){return JSON.stringify([p.uid,p.role,p.electionType,p.candidateId,...geoFields.slice(0,depth[p.role]).map(k=>p[k])]);}
export async function destination(p,s,fileHash){
  const {uid,electionType,candidateId,stateCode,lgaCode,wardCode,pollingUnitCode}=p;
  if(p.role==='pu'){
    const scope={agentUid:uid,electionType,candidateId,stateCode,lgaCode,wardCode,pollingUnitCode};
    return {table:'evidenceUploads',id:'pu-'+await digest(JSON.stringify([scope,s.key])),scope,match:{evidenceType:s.type,status:'uploaded'}};
  }
  if(p.role==='ward'){
    const scope={agentUid:uid,stateCode,lgaCode,wardCode,electionType,candidateId};
    if(s.type==='WARD_EC8B'&&!s.template)return {scope,table:'ec8aResults',id:'ec8b-'+await digest('botas:ward-ec8b:'+JSON.stringify(scope)+':'+fileHash),match:{formType:'EC8B',status:'uploaded'}};
    const prefix=s.template||s.type==='WARD_EC8B_DUPLICATE'?'':'media-';
    return {scope,table:'wardEvidenceOfLoss',id:prefix+await digest(JSON.stringify([scope,s.type])),match:{documentType:s.type,status:'submitted'}};
  }
  const scope={stateCode,...(p.role==='lga'?{lgaCode}:{}),electionType,candidateId,createdBy:uid,category:s.group,action:s.action};
  return {scope,table:p.role==='lga'?'lgaEvidenceUploads':'stateEvidenceUploads',id:await digest(JSON.stringify(scope)),match:{}};
}
export function record(p,s,d,m,now){
  const {cloudinaryFormat,...media}=m;
  if(p.role==='lga'||p.role==='state')return {...d.scope,media,createdAt:now};
  const role=p.role==='ward'?'ward_collation_agent':'polling_unit_agent';
  const common={...d.scope,userId:p.uid,fullName:p.name,role,agentRole:role,state:p.state,lga:p.lga,ward:p.ward,...m,createdAt:now};
  if(p.role==='pu')return {...common,pollingUnit:p.pollingUnit,geography:p.geography,email:p.email,electionName:p.electionName,candidateName:p.candidateName,evidenceType:s.type,reportType:s.key.startsWith('ov-')?'over_voting':s.key.startsWith('violence-')?'violence':'successful_election',status:'uploaded'};
  const ward={...common,createdBy:p.uid};
  if(s.type==='WARD_EC8B'&&!s.template)return {...ward,submissionId:d.id,outcome:'successful',reportType:'successful_ward_collation',evidenceType:'successful_ec8b_photo',formType:'EC8B',status:'uploaded'};
  const info={...ward,createdByName:p.name,electionName:p.electionName,documentType:s.type,documentName:s.label,status:'submitted',uploadProvider:'cloudinary'};
  if(s.template)return {...info,recordType:'ward_evidence_of_loss',evidenceCategory:'ec8b_evidence_of_loss',documentName:'Ward EC8B Form',documentReference:'',description:'',formDate:'',updatedAt:now};
  if(s.type==='WARD_EC8B_DUPLICATE')return {...info,recordType:'ward_evidence_of_loss',evidenceCategory:'ec8b_duplicate_evidence',documentName:'Ward EC8B Duplicate Copy',documentReference:'',description:'',formDate:'',updatedAt:now};
  return {...info,submissionId:d.id,recordType:'ward_media_evidence',outcome:s.group,evidenceCategory:s.action};
}
