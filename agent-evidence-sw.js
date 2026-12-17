const cacheName='the-eyes-offline-evidence-v9-verified-drafts';
const shell=['settings.js','security.js','device-evidence.html','device-evidence-ui.js','device-draft-queue.js','device-draft-actions.js','manual-dashboard-drafts.css','manual-evidence-types.js','device-assignment.js','device-evidence-store.js','evidence-video.js','device-evidence-sync.js'].map(p=>new URL(p,self.registration.scope).href);
const authModules=['firebase-app.js','firebase-auth.js'].map(name=>'https://www.gstatic.com/firebasejs/10.12.2/'+name);
const routes=['offline-evidence.html','','index.html','polling-unit-agent-dashboard.html','ward-collation-dashboard.html','local-government-collation-dashboard.html','state-collation-dashboard.html'].map(p=>new URL(p,self.registration.scope).pathname);
self.addEventListener('install',e=>e.waitUntil(caches.open(cacheName).then(c=>c.addAll([...shell,...authModules].map(url=>new Request(url,{cache:'reload'})))).then(()=>self.skipWaiting())));
self.addEventListener('activate',e=>e.waitUntil((async()=>{
  for(const key of await caches.keys())if(key.startsWith('the-eyes-offline-evidence-')&&key!==cacheName)await caches.delete(key);
  await self.clients.claim();
})()));
self.addEventListener('fetch',e=>{
  if(e.request.method!=='GET')return;
  const url=new URL(e.request.url);
  if(shell.includes(url.origin+url.pathname)||authModules.includes(url.href)){
    e.respondWith(caches.open(cacheName).then(async c=>(await c.match(url.origin+url.pathname))||fetch(e.request)));return;
  }
  if(e.request.mode==='navigate'&&url.origin===self.location.origin&&routes.includes(url.pathname)){
    e.respondWith(fetch(e.request).catch(()=>Response.redirect(shell[0],302)));
  }
});
