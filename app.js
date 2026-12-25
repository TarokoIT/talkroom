import {setupMessageResponses} from './message-responses.js?v=2.4.0';
import {deviceInfo} from './device-info.js?v=2.4.0';
import {staleCallReason} from './candidate-health.js?v=2';
import {CONFIG} from './config.js';
import {ROOMS,canTransmit,roleFor,voiceTargets,messageNode,channelLabel} from './core.js?v=2.4.0';
import {isVoiceConnected,voiceFailure,shouldPruneIncoming,preferOutgoing,authorizedVoicePeer} from './voice-core.js?v=2.1.3';
const $=id=>document.getElementById(id);
const client=window.supabase.createClient(CONFIG.url,CONFIG.key,{
 auth:{storage:window.sessionStorage,storageKey:'talkroom-auth-v2'},
 global:{fetch:(url,options={})=>fetch(url,{...options,signal:options.signal||AbortSignal.timeout(15000)})}
});
let turnKey='',turnTimer=null,turnBusy=false,turnResumeMic=null;
let selected='HK',state=null,peer=null,stream=null,mic=false,speaker=true;
let timer=null,syncTask=null,peers=[],messagesKey='',generation=0,lastSync=0;
let audioContext=null,wakeLock=null,joining=false,micBusy=false;
const outgoing=new Map(),incoming=outgoing,allCalls=new Set(),mediaElements=new Map();
const catalog=new Map();let catalogBusy=false;
let historyRevision=null;
const responses=setupMessageResponses(client,()=>state);
const meters=new Map();
let voiceEnabled=false,voiceReady=false,runtimeReady=false,syncSeconds=10,peerLibrary=null;
const voiceOnly=code=>code==='BROADCAST'||code==='VOICE_TEST';
function updateRuntimeUi(){
 document.body.classList.toggle('voice-off',state?!voiceReady:!voiceEnabled);
 if($('voice-notice-lobby'))$('voice-notice-lobby').hidden=voiceEnabled;
 if($('voice-notice-room')){$('voice-notice-room').hidden=voiceReady;$('voice-notice-room').textContent=voiceEnabled?'語音已開放；重新進入房間即可使用。':'語音功能已停用，目前僅提供文字訊息。';}
 $('join-button').disabled=joining||!runtimeReady||(!voiceEnabled&&voiceOnly(selected));
 for(const b of $('rooms').children)b.disabled=!voiceEnabled&&voiceOnly(b.dataset.room);
 if($('candidate-link'))$('candidate-link').hidden=!voiceEnabled;
}
function scheduleSync(){clearInterval(timer);timer=state?setInterval(()=>sync().catch(report),syncSeconds*1000):null;}
function disableVoice(){
 voiceReady=false;mic=false;speaker=false;clearInterval(turnTimer);turnTimer=null;turnResumeMic=null;generation++;
 for(const entry of [...allCalls])closeEntry(outgoing,entry.id,entry,'voice-disabled');
 stream?.getTracks().forEach(t=>t.stop());stream=null;peer?.destroy();peer=null;
 for(const id of meters.keys())removeMeter(id);mediaElements.clear();$('audio-container').replaceChildren();
 if(audioContext){audioContext.close().catch(()=>{});audioContext=null;}
 $('resume-audio').hidden=true;updateControls();
}
function applyRuntime(r){
 if(!r||typeof r.voice_enabled!=='boolean')return;
 const previous=syncSeconds;runtimeReady=true;voiceEnabled=r.voice_enabled;
 syncSeconds=Math.max(2,Math.min(30,Number(r.sync_seconds)||10));
 if(!voiceEnabled&&voiceReady)disableVoice();
 if(timer&&previous!==syncSeconds)scheduleSync();
 updateRuntimeUi();
}
async function ensurePeerLibrary(){
 if(!voiceReady)throw new Error('語音已停用');
 if(!window.Peer){
  peerLibrary??=new Promise((resolve,reject)=>{const s=document.createElement('script');s.src='https://unpkg.com/peerjs@1.5.2/dist/peerjs.min.js';s.onload=resolve;s.onerror=()=>{peerLibrary=null;reject(new Error('語音程式載入失敗'));};document.head.append(s);});
  await peerLibrary;
 }
 if(!voiceReady)throw new Error('語音已停用');
 import('./diagnostic-entry.js?v=2.4.0').catch(()=>{});
}

function removeMeter(id){const meter=meters.get(id);if(meter){meter.source.disconnect();meter.analyser.disconnect();meters.delete(id);}}
function watchAudio(id,media){
 removeMeter(id);if(!audioContext)return;
 const source=audioContext.createMediaStreamSource(media),analyser=audioContext.createAnalyser();
 analyser.fftSize=512;source.connect(analyser);
 meters.set(id,{source,analyser,samples:new Float32Array(512),activeUntil:0});
}
setInterval(()=>{
 if(!voiceReady)return;
 const now=performance.now();
 for(const [id,meter] of meters){
  meter.analyser.getFloatTimeDomainData(meter.samples);
  const rms=Math.sqrt(meter.samples.reduce((sum,v)=>sum+v*v,0)/meter.samples.length);
  if(audioContext?.state==='running'&&rms>.025&&(id!==state?.session_id||mic))meter.activeUntil=now+280;
 }
 for(const tag of $('user-list').children){
  const talking=!!state&&!!peers.find(p=>p.id===tag.dataset.session&&p.mic)&&
   (meters.get(tag.dataset.session)?.activeUntil||0)>now;
  tag.classList.toggle('speaking',talking);
 }
},100);
function errorText(e){return e?.message||String(e);}
function status(text){$('connection-status').textContent=text;}
function report(e){$('room-error').textContent=errorText(e);}
function choose(code){
 selected=code;
 for(const button of $('rooms').children)button.setAttribute('aria-checked',String(button.dataset.room===code));
 const room=catalog.get(code)||ROOMS.find(r=>r.code===code);
 $('selected-title').textContent=room.title;
 $('selected-description').textContent=code==='BROADCAST'?'1 台控制台 · 最多 15 台收聽工作站':'部門獨立通訊 · 最多 15 人';
 $('broadcast-role').hidden=code!=='BROADCAST';
 $('join-button').textContent='進入'+room.title+' →';
 $('password').value='';$('login-status').textContent='';
 updateRole();updateRuntimeUi();
}
function updateRole(){
 const control=selected==='BROADCAST'&&$('role').value==='controller';
 $('password-label').textContent=control?'控制台專用密碼':'房間密碼';
 $('role-description').textContent=control?'使用獨立控制台密碼，僅向廣播工作站發話。':'只接收廣播，不需要麥克風。';
}
for(const room of ROOMS){
 const button=document.createElement('button');button.type='button';button.className='room-card';
 button.dataset.room=room.code;button.setAttribute('role','radio');
 button.setAttribute('aria-label',channelLabel(room.code)+' '+room.title);
 for(const [tag,cls,text] of [['span','code',channelLabel(room.code)],['strong','',room.title],['span','desc',room.code==='BROADCAST'?'單向廣播':'獨立通訊頻道'],['span','room-icon',room.icon],['span','occupancy','人數讀取中…']]){
  const el=document.createElement(tag);el.className=cls;el.textContent=text;button.append(el);
 }
 button.addEventListener('click',()=>choose(room.code));$('rooms').append(button);
}
$('rooms').setAttribute('role','radiogroup');$('rooms').setAttribute('aria-label','選擇房間');
$('role').addEventListener('change',()=>{$('password').value='';updateRole();});choose('HK');
async function refreshCatalog(){
 if(state||document.hidden||catalogBusy)return;catalogBusy=true;
 try{
  const {data,error}=await client.rpc('talkroom_runtime_catalog');if(error)throw error;
  if(state)return;
  applyRuntime(data.runtime);
  for(const room of data.rooms){
   catalog.set(room.code,room);
   const button=[...$('rooms').children].find(b=>b.dataset.room===room.code);if(!button)continue;
   button.querySelector('strong').textContent=room.title;button.setAttribute('aria-label',channelLabel(room.code)+' '+room.title);
   const count=button.querySelector('.occupancy');
   const full=room.code==='BROADCAST'?room.listeners>=room.capacity:room.online>=room.capacity;
   count.classList.toggle('full',full);
   count.textContent=room.code==='BROADCAST'
    ?room.listeners+' / '+room.capacity+' 工作站 · 控制台 '+room.controllers
    :room.online+' / '+room.capacity+' 人'+(full?' · 已滿':'');
  }
  if(!joining){const selectedRoom=catalog.get(selected);if(selectedRoom){$('selected-title').textContent=selectedRoom.title;$('join-button').textContent='進入'+selectedRoom.title+' →';}}
  $('catalog-status').textContent='人數約每 30 秒更新；意外斷線最多約 1 分鐘後移除。';
 }catch{$('catalog-status').textContent='目前無法更新人數；顯示可能已過期，加入時會由伺服器確認名額。';}
 finally{catalogBusy=false;}
}
refreshCatalog();setInterval(refreshCatalog,30000);

async function rpc(action,payload={},session=state?.session_id){
 const {data,error}=await client.rpc('talkroom_api',{p_action:action,p_session:session||null,p_payload:payload});
 if(error)throw error;
 if(!data?.ok)throw new Error(data?.error||'伺服器未回應，請稍後重試');
 return data;
}
async function createPeer(peerId,iceServers){
 await ensurePeerLibrary();
 return new Promise((resolve,reject)=>{
  const instance=new window.Peer(peerId,{config:{iceServers,iceTransportPolicy:'relay'}});
  peer=instance;
  const timeout=setTimeout(()=>{instance.destroy();reject(new Error('語音服務連線逾時，請再試一次'));},15000);
  instance.once('open',id=>{clearTimeout(timeout);resolve(id);});
  instance.on('call',call=>acceptCall(call));
  instance.on('error',e=>{
   clearTimeout(timeout);
   if(!instance.open)reject(new Error('語音服務無法連線：'+e.type));
   else report('語音連線問題：'+e.type+'。若持續無聲，請退出後重新進入。');
  });
  instance.on('disconnected',()=>{
   if(voiceReady&&state&&peer===instance){status('語音服務重新連線中…');try{instance.reconnect();}catch(e){report(e);}}
  });
 });
}
async function unlockAudio(){
 if(!audioContext)audioContext=new (window.AudioContext||window.webkitAudioContext)();
 if(audioContext.state==='suspended')await audioContext.resume();
 // Start a silent buffer during the user gesture; actual media may still require explicit play.
 const buffer=audioContext.createBuffer(1,1,22050),source=audioContext.createBufferSource();
 source.buffer=buffer;source.connect(audioContext.destination);source.start();
}
async function requestWakeLock(){
 try{if('wakeLock' in navigator&&!document.hidden)wakeLock=await navigator.wakeLock.request('screen');}catch{}
}
$('login-form').addEventListener('submit',async event=>{
 event.preventDefault();if(joining||!runtimeReady||(!voiceEnabled&&voiceOnly(selected)))return;joining=true;
 $('join-button').disabled=true;$('login-status').textContent='正在驗證裝置與房間…';
 const room=selected,role=roleFor(room,$('role').value),username=$('nickname').value.trim(),password=$('password').value;
 try{
  const {data:authData,error:authError}=await client.auth.getSession();if(authError)throw authError;
  if(!authData.session){const {error}=await client.auth.signInAnonymously();if(error)throw error;}
  const peerId='talkroom-'+crypto.randomUUID();
  const joined=await rpc('join',{room,role,username,password,peer_id:peerId},null);
  state={...joined,username,peer_id:peerId};generation++;mic=false;speaker=true;peers=[];messagesKey='';historyRevision=null;
  applyRuntime(joined.runtime);
  voiceReady=voiceEnabled;mic=false;speaker=voiceReady;
  if(voiceReady){
   await unlockAudio();
   if(role==='member'){stream=await candidateMedia();stream.getAudioTracks().forEach(track=>track.enabled=false);}
   const turn=await fetchTurn();
   await createPeer(peerId,turn.iceServers);turnKey=turn.slot+':'+turn.revision;
   turnTimer=setInterval(checkTurn,60000);diag('turn-mode',{policy:'relay',slot:turn.slot,serverCount:turn.iceServers.length});
  }
  updateRuntimeUi();
  const auditSession=state.session_id;deviceInfo('2.5.2').then(info=>client.rpc('talkroom_device_context',{p_session:auditSession,p_client:info})).catch(()=>{});

  $('password').value='';$('login-status').textContent='';$('login-screen').hidden=true;$('room-screen').hidden=false;document.body.classList.remove('login-view');
  if(stream)watchAudio(state.session_id,stream);
  $('room-title').textContent=joined.title;$('room-code').textContent=channelLabel(joined.room);
  $('broadcast-banner').hidden=joined.room!=='BROADCAST';
  $('mic-button').hidden=!canTransmit(joined.role);$('message-form').hidden=joined.role==='listener';
  $('text-tools').hidden=joined.role==='listener';
  $('room-error').textContent='';$('resume-audio').hidden=true;updateControls();
  await sync();scheduleSync();if(voiceReady)requestWakeLock();
 }catch(e){
  if(state)await leave(false);
  peer?.destroy();peer=null;
  stream?.getTracks().forEach(track=>track.stop());stream=null;
  $('login-status').textContent=errorText(e);
 }finally{joining=false;updateRuntimeUi();}
});
function updateControls(){
 if(!voiceReady){$('voice-status').textContent='語音功能已停用';return;}
 $('mic-button').setAttribute('aria-pressed',String(mic));
 $('mic-button').textContent=mic?'🎙 停止發話':'🎤 開啟麥克風';
 $('speaker-button').setAttribute('aria-pressed',String(speaker));
 $('speaker-button').textContent=speaker?'🔊 收聽開啟':'🔇 收聽關閉';
 $('voice-status').textContent=state?.role==='listener'?'收聽工作站 · 麥克風停用':mic?'正在向此房間發話':'麥克風已關閉'+(speaker?' · 仍可收聽':' · 收聽已關閉');
 updateVoiceStatus();
}
function updateVoiceStatus(){
 if(!state||!voiceReady)return;
 const connected=[...outgoing.values()].filter(e=>isVoiceConnected(e.call.peerConnection));
 const sending=state.room==='BROADCAST'?[...outgoing.values()].filter(e=>e.direction==='out'&&isVoiceConnected(e.call.peerConnection)).length:connected.length;
 const receiving=state.room==='BROADCAST'?[...incoming.values()].filter(e=>e.direction==='in'&&isVoiceConnected(e.call.peerConnection)).length:connected.length;
 const targets=canTransmit(state.role)?voiceTargets(peers,state).length:0;
 $('voice-status').textContent=(mic?'麥克風已開啟 · 語音接通 '+sending+'/'+targets+' 台':'麥克風已關閉')+
  (speaker?' · 收聽連線 '+receiving+' 台':' · 收聽已關閉');
}
function updateRemoteMute(){
 for(const map of [outgoing,incoming])for(const [id,entry] of map){
  if(entry.audio)entry.audio.muted=!speaker;
 }
}
function render(data){
 peers=data.peers;
 const list=$('user-list');const oldTags=new Map([...list.children].map(t=>[t.dataset.session,t]));
 for(const p of peers){
  const tag=oldTags.get(p.id)||document.createElement('button');oldTags.delete(p.id);tag.type='button';tag.className='user-tag '+(p.speaker?'listening':'not-listening');tag.dataset.session=p.id;
  tag.title=!voiceReady?'文字通訊':(p.speaker?'收聽開啟':'收聽關閉')+'；黃色底表示偵測到聲音';
  tag.setAttribute('aria-label',p.username+'，'+(p.speaker?'收聽開啟':'收聽關閉'));
  const name=document.createElement('span');name.textContent=p.username+(p.id===state.session_id?'（我）':'');
  tag.replaceChildren(name);if(tag.parentNode!==list)list.append(tag);tag.disabled=p.id===state.session_id;tag.title+=(tag.disabled?'':'；雙擊發出提醒');
 }
 for(const tag of oldTags.values())tag.remove();
 $('member-count').textContent=state.room==='BROADCAST'?peers.filter(p=>p.role==='listener').length+' / 15 台工作站':peers.length+' / 15 人';
 if(Array.isArray(data.messages)){
 const nextKey=data.messages.map(m=>m.id).join(',');
 if(nextKey!==messagesKey||!$('chat-win').children.length){
  const win=$('chat-win'),atBottom=win.scrollHeight-win.scrollTop-win.clientHeight<80;
  const previousIds=new Set(messagesKey.split(','));
  if(messagesKey&&data.messages.some(m=>!previousIds.has(m.id)&&m.session_id!==state.session_id))ding();
  win.replaceChildren();
  if(!data.messages.length){const empty=document.createElement('p');empty.className='empty';empty.textContent='此房間還沒有訊息。';win.append(empty);}
  else for(const m of data.messages){const node=messageNode(document,m,state.session_id);responses.bind(node,m);win.append(node);}
  responses.reconcile(data.messages);
  if(atBottom||!messagesKey)win.scrollTop=win.scrollHeight;
  messagesKey=nextKey;
 }
 }
 if(state.room==='BROADCAST'){
  const controller=peers.find(p=>p.role==='controller');
  $('broadcast-state').textContent=!controller?'等待廣播控制台':controller.mic?'控制台發話中':'控制台已連線';
  $('broadcast-detail').textContent=state.role==='controller'
   ?'廣播僅傳送至此頻道的工作站。其他部門不受影響。'
   :(incoming.size?'已建立語音連線。':'等待語音連線。')+' 此工作站不會發話。';
 }
}
function sync(){
 if(!state)return Promise.resolve();if(syncTask)return syncTask;
 const current=state,epoch=generation,snapshotStartedAt=performance.now();
 syncTask=(async()=>{
  try{
   const data=await rpc('sync',{mic:voiceReady&&mic,speaker:voiceReady&&speaker,include_attention:true,latest_message_id:messagesKey.split(',').at(-1)||null,history_revision:historyRevision});
   if(state!==current||epoch!==generation)return;
   applyRuntime(data.runtime);lastSync=Date.now();render(data);historyRevision=data.history_revision??null;
   showAttention(data.attention);
   for(const entry of allCalls)if(!peers.some(p=>p.id===entry.id&&p.peer_id===entry.call.peer)){diag('roster-removes-call');closeEntry(outgoing,entry.id,entry,'member-left');}
   updateRemoteMute();
   status(peer?.disconnected?'資料已連線 · 語音重新連線中':'● 房間已連線 · '+current.username);
   for(const [id,entry] of incoming){
    if(entry.direction==='in'&&shouldPruneIncoming(peers,id,entry.acceptedAt,snapshotStartedAt,current.room!=='BROADCAST'))closeEntry(incoming,id,entry);
   }
   for(const [id,entry] of outgoing){
    if(!peers.some(p=>p.id===id)){diag('roster-removes-call');closeEntry(outgoing,id,entry);}
   }
   if(mic&&canTransmit(current.role))for(const dest of voiceTargets(peers,current))startCall(dest,epoch);
   updateVoiceStatus();
  }catch(e){
   if(state!==current)return;diag('sync-error',{code:e.code||'unknown'});
   status('連線中斷，正在重試…');
   if(Date.now()-lastSync>10000){stopSending();for(const map of [incoming,outgoing])for(const [id,entry] of map)closeEntry(map,id,entry);}
   if(e.code==='42501'||errorText(e).includes('房間已滿')){
    await leave(false);$('login-status').textContent=errorText(e);
   }else report(e);
  }
 })().finally(()=>{syncTask=null;});
 return syncTask;
}
function closeEntry(map,id,entry,reason='cleanup'){
 if(entry.retired)return;entry.retired=true;allCalls.delete(entry);
 diag('remove-call',{call:entry.number,member:id.slice(0,8),reason});
 if(map.get(id)===entry){map.delete(id);entry.audio?.remove();if(entry.audio)removeMeter(id);}
 try{entry.call.close();}catch{}
}
let callSequence=0;
function watchCall(map,id,call,direction){
 const entry={id,call,number:++callSequence,direction,audio:null,acceptedAt:performance.now(),disconnectedAt:null,retired:false};map.set(id,entry);allCalls.add(entry);diag('call',{call:entry.number,member:id.slice(0,8),direction});
 const cleanup=()=>closeEntry(map,id,entry,'peer-close');
 call.on('close',cleanup);call.on('error',()=>{cleanup();report('語音連線發生錯誤，請查看診斷。');});
 call.on('iceStateChanged',()=>{
  if(map.get(id)!==entry)return;
  diag('ice',{call:entry.number,member:id.slice(0,8),state:call.peerConnection?.iceConnectionState});
  updateVoiceStatus();
 });
 return entry;
}
function startCall(dest,epoch){
 if(epoch!==generation||!state||outgoing.has(dest.id)||(state.room!=='BROADCAST'&&incoming.has(dest.id))||!mic||peer?.disconnected)return;
 try{
  // As in the original client, send the media offer directly. The destination
  // comes exclusively from our authenticated, server-filtered room snapshot.
  const call=peer.call(dest.peer_id,stream);
  if(!call)throw new Error('無法建立語音連線');
  const entry=watchCall(outgoing,dest.id,call,'out');
  if(state.room!=='BROADCAST')attachRemoteAudio(outgoing,dest.id,entry,epoch);
 }catch(e){if(epoch===generation&&state)report(e);}
}
function acceptCall(call){
 if(!voiceReady){call.close();return;}
 const epoch=generation;
 const sender=authorizedVoicePeer(peers,state,call.peer,Date.now()-lastSync);
 if(!sender){diag('reject-call',{reason:'not in recent authorized room roster'});call.close();return;}
 try{
  call.answer(state.room==='BROADCAST'?undefined:stream);
  const entry=watchCall(incoming,sender.id,call,'in');
  attachRemoteAudio(incoming,sender.id,entry,epoch);
  // Do not await a database request between PeerJS's offer event and answer.

 }catch(e){call.close();if(epoch===generation&&state)report('語音接聽失敗：'+errorText(e));}
}
function attachRemoteAudio(map,id,entry,epoch){
  entry.call.on('stream',remote=>{
   if(epoch!==generation||map.get(id)!==entry)return;
   // A remote track can arrive before ICE connects; keep the connection watchdog running.
   entry.audio?.remove();watchAudio(id,remote);
   const audio=mediaElements.get(id)||document.createElement('audio');mediaElements.set(id,audio);audio.autoplay=true;audio.setAttribute('playsinline','');
   audio.srcObject=remote;entry.audio=audio;updateRemoteMute();$('audio-container').append(audio);
   audio.play().then(()=>diag('play-start',{call:entry.number})).catch(e=>{diag('play-blocked',{call:entry.number,error:e.name});$('resume-audio').hidden=false;});
  });
}
function stopSending(){
 mic=false;if(stream)for(const track of stream.getAudioTracks())track.enabled=false;
 for(const entry of [...allCalls])closeEntry(outgoing,entry.id,entry,'local-mic-off');
 for(const [id,entry] of outgoing)closeEntry(outgoing,id,entry);diag('mic-stop-closes-calls');
 updateControls();
}
$('mic-button').addEventListener('click',async()=>{
 if(!voiceReady||!state||!canTransmit(state.role)||micBusy)return;
 turnResumeMic=null;micBusy=true;$('mic-button').disabled=true;const epoch=generation;
 try{
  if(mic)stopSending();
  else{
   if(!stream){
    const acquired=await candidateMedia();
    if(epoch!==generation||!state){acquired.getTracks().forEach(t=>t.stop());return;}
    stream=acquired;
    watchAudio(state.session_id,stream);
   }
   mic=true;stream.getAudioTracks().forEach(t=>t.enabled=true);updateControls();
  }
  await sync();await sync(); // Flush current mic state after any already-running heartbeat.
 }catch(e){stopSending();report('麥克風無法啟用：'+errorText(e));}
 finally{micBusy=false;$('mic-button').disabled=false;}
});
$('speaker-button').addEventListener('click',()=>{
 if(!voiceReady)return;
 speaker=!speaker;diag('local-speaker',{enabled:speaker});updateRemoteMute();
 updateControls();if(speaker)resumeAudio();sync().catch(report);
});
async function resumeAudio(){
 if(!voiceReady)return;
 try{
  await unlockAudio();
  const results=await Promise.allSettled([...$('audio-container').children].map(audio=>audio.play()));
  $('resume-audio').hidden=!results.some(r=>r.status==='rejected');
 }catch{$('resume-audio').hidden=false;}
}
$('resume-audio').addEventListener('click',resumeAudio);
$('message-input').addEventListener('keydown',e=>{if(e.key==='Enter'&&(e.ctrlKey||e.metaKey)&&!e.isComposing){e.preventDefault();if(!$('send-button').disabled)$('message-form').requestSubmit();}});
$('message-form').addEventListener('submit',async event=>{
 event.preventDefault();if(!state||!canTransmit(state.role))return;
 const text=$('message-input').value.trim();if(!text)return;
 $('send-button').disabled=true;
 try{await rpc('message',{message:text,name_color:$('name-color').value,text_color:$('text-color').value,font_size:$('font-size').value});$('message-input').value='';$('room-error').textContent='';await sync();}
 catch(e){report(e);}finally{$('send-button').disabled=false;}
});
async function leave(notify=true){
 clearInterval(turnTimer);turnTimer=null;turnKey='';turnResumeMic=null;const old=state;responses.reset();state=null;voiceReady=false;generation++;clearInterval(timer);timer=null;stopSending();
 for(const map of [incoming,outgoing])for(const [id,entry] of map)closeEntry(map,id,entry);
 stream?.getTracks().forEach(t=>t.stop());stream=null;peer?.destroy();peer=null;
 for(const id of meters.keys())removeMeter(id);
 mediaElements.clear();$('audio-container').replaceChildren();$('chat-win').replaceChildren();$('user-list').replaceChildren();
 $('room-screen').hidden=true;$('login-screen').hidden=false;document.body.classList.add('login-view');$('password').value='';
 try{await wakeLock?.release();}catch{}wakeLock=null;
 if(notify)$('login-status').textContent='已退出，可選擇其他房間。';
 if(old)try{await rpc('leave',{},old.session_id);}catch(e){if(notify)$('login-status').textContent='已退出；伺服器會在一分鐘內更新離線狀態。';}
 if(notify&&!$('login-status').textContent)$('login-status').textContent='已退出，可選擇其他房間。';
 updateRuntimeUi();refreshCatalog();
}
$('leave-button').addEventListener('click',()=>leave());
document.addEventListener('visibilitychange',()=>{if(!document.hidden){if(state){if(voiceReady){resumeAudio();requestWakeLock();}sync().catch(report);}else refreshCatalog();}});
window.addEventListener('online',()=>{if(state)sync().catch(report);});
window.addEventListener('offline',()=>{if(state){stopSending();status('網路已離線，等待恢復…');}});
window.addEventListener('pagehide',()=>{if(state)leave(false);});
function ding(){
 if(!speaker||!audioContext||audioContext.state!=='running')return;
 for(const offset of [0,.15]){
  const oscillator=audioContext.createOscillator(),gain=audioContext.createGain();
  oscillator.connect(gain);gain.connect(audioContext.destination);
  oscillator.frequency.value=1000;gain.gain.setValueAtTime(.12,audioContext.currentTime+offset);
  gain.gain.exponentialRampToValueAtTime(.001,audioContext.currentTime+offset+.1);
  oscillator.start(audioContext.currentTime+offset);oscillator.stop(audioContext.currentTime+offset+.1);
 }
}

const diagnosticEvents=[];let diagnosticSample=[];
function diag(event,detail={}){diagnosticEvents.push({at:new Date().toISOString(),event,...detail});if(diagnosticEvents.length>200)diagnosticEvents.shift();$('diagnostic-log').textContent=diagnosticEvents.slice(-30).map(x=>JSON.stringify(x)).join('\n');}
async function candidateMedia(){
 return navigator.mediaDevices.getUserMedia({audio:{echoCancellation:true,noiseSuppression:true,autoGainControl:true}});
}
setInterval(async()=>{
 if(!voiceReady)return;
 const rows=[];for(const entry of [...allCalls]){const pc=entry.call.peerConnection,now=performance.now();
 if(pc?.iceConnectionState==='disconnected')entry.disconnectedAt??=now;else entry.disconnectedAt=null;
 const reason=staleCallReason(pc,entry.acceptedAt,entry.disconnectedAt,now);
 if(reason){closeEntry(outgoing,entry.id,entry,reason);updateVoiceStatus();continue;}if(!pc)continue;
 try{let sent=0,received=0,energy=0,pair='none';const reports=await pc.getStats();for(const v of reports.values()){if(v.type==='transport'&&v.selectedCandidatePairId){const p=reports.get(v.selectedCandidatePairId);pair=(reports.get(p?.localCandidateId)?.candidateType||'?')+' → '+(reports.get(p?.remoteCandidateId)?.candidateType||'?');}if(v.type==='outbound-rtp')sent+=v.bytesSent||0;if(v.type==='inbound-rtp'){received+=v.bytesReceived||0;energy+=v.totalAudioEnergy||0;}}
 rows.push({call:entry.number,member:entry.id.slice(0,8),direction:entry.direction,playing:entry.audio?!entry.audio.paused:null,muted:entry.audio?.muted??null,ICE:pc.iceConnectionState,SDP:pc.signalingState,pair,policy:pc.getConfiguration().iceTransportPolicy,sentBytes:sent,receivedBytes:received,audioEnergy:energy});}catch{}}
 diagnosticSample=rows;$('diagnostic-stats').textContent=JSON.stringify(rows,null,2);
},1000);
$('diagnostic-export').onclick=()=>{const u=URL.createObjectURL(new Blob([JSON.stringify({version:'2.4.0-turn',events:diagnosticEvents,connections:diagnosticSample},null,2)],{type:'application/json'}));const a=document.createElement('a');a.href=u;a.download='candidate-voice.json';a.click();setTimeout(()=>URL.revokeObjectURL(u),1000);};

async function interaction(action,target=null){
 const {data,error}=await client.rpc('talkroom_interact',{p_session:state?.session_id,p_action:action,p_target:target});
 if(error)throw error;return data;
}
let lastTap={id:null,at:0},beepBusy=false,attentionBusy=false;
$('user-list').addEventListener('click',async event=>{
 const tag=event.target.closest('[data-session]');if(!state||!tag||tag.dataset.session===state.session_id)return;
 const at=performance.now(),id=tag.dataset.session;
 if(lastTap.id!==id||at-lastTap.at>450){lastTap={id,at};return;}
 lastTap={id:null,at:0};if(beepBusy)return;beepBusy=true;
 try{await interaction('beep',id);$('attention-status').textContent='已送出提醒';}
 catch(e){report(e);}finally{beepBusy=false;}
});
async function showAttention(data){
 if(!state||attentionBusy)return;attentionBusy=true;const session=state;
 try{if(state!==session||!data?.senders?.length)return;
 $('attention-status').textContent=data.senders.join('、')+' 提醒你';
 if(!voiceReady)return;await unlockAudio();
 if(audioContext.state!=='running'){$('resume-audio').hidden=false;return;}
 const o=audioContext.createOscillator(),g=audioContext.createGain(),t=audioContext.currentTime;
 o.frequency.value=880;o.connect(g);g.connect(audioContext.destination);g.gain.setValueAtTime(.08,t);g.gain.exponentialRampToValueAtTime(.001,t+.2);o.start(t);o.stop(t+.22);o.onended=()=>{o.disconnect();g.disconnect();};
 }catch{}finally{attentionBusy=false;}
}

async function fetchTurn(){
 if(!voiceReady)throw new Error("語音已停用");
 const {data,error}=await client.functions.invoke('turn-pool',{body:{session_id:state?.session_id}});
 if(error||data?.error||!Array.isArray(data?.iceServers))throw Error(data?.error||'TURN 設定取得失敗，請稍後再試');
 return data;
}
async function checkTurn(){
 if(!voiceReady||!state||turnBusy)return;turnBusy=true;const session=state;
 try{const next=await fetchTurn();if(!voiceReady||state!==session||next.slot+':'+next.revision===turnKey)return;
 turnResumeMic??=mic;generation++;stopSending();peer?.destroy();peer=null;
 status('正在切換至 TURN '+next.slot+'…');await new Promise(r=>setTimeout(r,500));if(!voiceReady||state!==session)return;
 const nextPeer='talkroom-'+crypto.randomUUID();
 const {error}=await client.rpc('talkroom_turn_rebind',{p_session:session.session_id,p_peer:nextPeer});if(error)throw error;
 session.peer_id=nextPeer;await createPeer(nextPeer,next.iceServers);if(!voiceReady||state!==session)return;
 turnKey=next.slot+':'+next.revision;mic=turnResumeMic??mic;turnResumeMic=null;stream?.getAudioTracks().forEach(t=>t.enabled=mic);updateControls();
 diag('turn-switched',{slot:next.slot,revision:next.revision});await sync();
 }catch(e){if(state===session)report(e);}finally{turnBusy=false;}
}
