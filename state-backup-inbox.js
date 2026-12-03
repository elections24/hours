import {collection, query, where, onSnapshot} from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js';

export function watchStateBackupInbox(db, candidateId, stateCode) {
  const list = document.getElementById('stateSupportList');
  const status = document.getElementById('stateSupportInboxStatus');
  const count = document.getElementById('stateSupportCount');
  const filters = [where('candidateId','==',candidateId), where('electionType','==','presidential')];
  if (stateCode) filters.push(where('stateCode','==',stateCode));
  let active = true;
  function clear(text) {
    list.replaceChildren();
    count.textContent = '';
    status.textContent = text;
  }
  clear('Loading backup requests…');
  const stop = onSnapshot(query(collection(db,'stateBackupRequests'),...filters), {includeMetadataChanges:true}, snapshot => {
    if (!active) return;
    if (snapshot.metadata.fromCache || snapshot.metadata.hasPendingWrites) {
      clear('Waiting for the inbox to connect…');
      return;
    }
    const rows = snapshot.docs.map(d=>d.data()).sort((a,b)=>b.createdAt.toMillis()-a.createdAt.toMillis());
    const items = document.createDocumentFragment();
    for (const row of rows) {
      const item = document.createElement('li'), heading = document.createElement('strong');
      const time = document.createElement('small'), detail = document.createElement('p');
      heading.textContent = row.stateCode;
      time.textContent = row.createdAt.toDate().toLocaleString();
      detail.textContent = row.message;
      item.append(heading,time,detail);
      if (typeof row.callbackPhone === 'string' && /^[+][1-9][0-9]{6,14}$/.test(row.callbackPhone)) {
        const call = document.createElement('a');
        call.href = 'tel:' + row.callbackPhone;
        call.textContent = '☎  Call ' + row.callbackPhone;
        item.append(call);
      }
      items.append(item);
    }
    list.replaceChildren(items);
    count.textContent = ' (' + rows.length + ')';
    status.textContent = rows.length ? '' : 'No state backup requests received yet.';
  }, () => { if (active) clear('Unable to load state backup requests. Check your connection and assignment.'); });
  return () => { active = false; stop(); clear(''); document.getElementById('stateSupportInbox').open = false; };
}
