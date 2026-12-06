/**
 * SONORA — Listen deeper.
 * Real HTMLAudioElement playback, scrubbable progress, localStorage library.
 */

'use strict';
/* Production artist, release and track data is loaded from the Cloudflare Worker manifest. */
/* STATE */
var S={page:'home',param:null,tab:null,
 playing:{al:null,i:0,t:0,on:false,ctx:null},queue:[],likes:{},follows:{},hist:[],savedPl:{},savedAlb:{},volume:0.85,muted:false,shuffle:false,repeat:'off',
 ambient:true,ptab:'queue',sleep:0,
 genre:'ambient',decade:5,libTab:'liked',evCity:'all',evG:'all',
 smart:{mood:'Reflective',time:'Late night',act:'Reading',en:'Low'},

 recents:['aurora vale','ambient','midnight','tokyo']};

/* ========== REAL AUDIO ENGINE ========== */
/* Published tracks stream from Worker media URLs supplied by the live manifest. */
/* ========== REAL AUDIO ENGINE ========== */
/* Published tracks stream from Worker media URLs supplied by the live manifest. */
/* Two audio elements share one player UI. The graph element is created
   here as `audioEl` (the EQ/visualizer graph binds to it) and aliased as
   `graphEl`; it is the only element used for catalog tracks, local files
   and CORS-clean imports, and always sends crossOrigin="anonymous".
   directEl is created lazily for imported URLs whose servers send no
   CORS headers: a MediaElementSource graph would output silence for
   such a resource, and crossOrigin="anonymous" would fail the load
   outright, so directEl plays natively with no graph and no
   crossOrigin. `audioEl` always points at the ACTIVE element, so every
   existing control (play/pause/seek/volume/progress) follows a swap
   automatically; EQ keeps its own reference to graphEl. */
var audioEl=new Audio();
/* Web Audio must receive CORS-approved media; set this before any remote src. */
audioEl.crossOrigin="anonymous";
audioEl.preload="metadata";
audioEl.volume=0.85;
var graphEl=audioEl;
var directEl=null;
var BOOT_T0=(typeof performance!=='undefined'&&performance.now)?performance.now():Date.now();
window.SONORA_BOOT={scriptStart:BOOT_T0,firstRenderMs:null,catalogMs:null,catalogStatus:'pending'};
function applyVolumeTo(el){try{el.volume=S.muted?0:S.volume;}catch(e){}}
function onAudioLoadedMetadata(){
  if(S.playing.al==='__local__'&&localTracks[S.playing.i]){
    localTracks[S.playing.i].duration=fmtDur(audioEl.duration);
    if(window.EQ&&EQ.refreshPanel)EQ.refreshPanel();
  }else if(S.playing.al==='__import__'&&importTracks[S.playing.i]){
    importTracks[S.playing.i].duration=fmtDur(audioEl.duration);
    updateImportDurations();
  }
}
function onAudioTimeUpdate(){
  syncProgressUI();
  if(Date.now()-lastPosSave>5000){lastPosSave=Date.now();saveState();}
}
function onAudioEnded(){nextTrack(true);}
function onAudioPlay(){
  S.playing.on=true;
  try{renderMini();renderPlayerIfOpen();syncPlayingRows();}catch(e){}
  if($('#player').classList.contains('open')&&!waveRaf)startWave();
}
function onAudioPause(){
  if(!audioEl.ended){S.playing.on=false;try{renderMini();renderPlayerIfOpen();syncPlayingRows();}catch(e){}}
  cancelAnimationFrame(waveRaf);waveRaf=0;
}
function bindAudioEvents(el){
  if(!el||el._sonoraBound)return;
  el._sonoraBound=true;
  el.addEventListener('loadedmetadata',onAudioLoadedMetadata);
  el.addEventListener('timeupdate',onAudioTimeUpdate);
  el.addEventListener('ended',onAudioEnded);
  el.addEventListener('play',onAudioPlay);
  el.addEventListener('pause',onAudioPause);
}
function unbindAudioEvents(el){
  if(!el||!el._sonoraBound)return;
  el._sonoraBound=false;
  el.removeEventListener('loadedmetadata',onAudioLoadedMetadata);
  el.removeEventListener('timeupdate',onAudioTimeUpdate);
  el.removeEventListener('ended',onAudioEnded);
  el.removeEventListener('play',onAudioPlay);
  el.removeEventListener('pause',onAudioPause);
}
function useGraphElement(){
  if(audioEl===graphEl)return;
  try{audioEl.pause();}catch(e){}
  unbindAudioEvents(audioEl);
  audioEl=graphEl;
  bindAudioEvents(audioEl);
  applyVolumeTo(audioEl);
}
function useDirectElement(){
  if(!directEl){directEl=new Audio();directEl.preload="metadata";}
  if(audioEl===directEl)return;
  try{audioEl.pause();}catch(e){}
  unbindAudioEvents(audioEl);
  audioEl=directEl;
  bindAudioEvents(audioEl);
  applyVolumeTo(audioEl);
  try{var rate=(window.EQ&&EQ.getSettings)?EQ.getSettings().rate:1;directEl.playbackRate=rate||1;}catch(e){}
}
bindAudioEvents(audioEl);

/* ========== LOCAL AUDIO FILES (in-memory only) ==========
   Files chosen by the user are played through the SAME audio
   element via object URLs — never decoded in full, never
   uploaded, never added to the cloud catalog, never persisted.
   Object URLs live only while the track is in the local list:
   revoked on remove/clear (and on page unload by the browser).
   Switching to a remote track keeps list URLs alive so the
   local list still plays; revoking them there would break it. */
var LOCAL_EXTS={mp3:'audio/mpeg',wav:'audio/wav',flac:'audio/flac',ogg:'audio/ogg',m4a:'audio/mp4',aac:'audio/aac',opus:'audio/ogg'};
var localTracks=[];
var localRegistry=(window.SonoraDSP&&SonoraDSP.createUrlRegistry)?SonoraDSP.createUrlRegistry(window.URL):null;
function localExtOf(name){var m=String(name||'').toLowerCase().match(/\.([a-z0-9]+)$/);return m?m[1]:'';}
function fmtDur(sec){if(!isFinite(sec)||sec<=0)return '0:00';return fmt(Math.floor(sec));}
function addLocalFiles(fileList){
  if(!fileList||!fileList.length)return;
  var added=0,rejected=[];
  var wasEmpty=!localTracks.length;
  for(var i=0;i<fileList.length;i++){
    var f=fileList[i];var ext=localExtOf(f.name);
    if(!LOCAL_EXTS[ext]){rejected.push(f.name);continue;}
    var id='local-'+Date.now().toString(36)+'-'+i+'-'+Math.floor(Math.random()*1e6);
    var url=null;
    try{url=localRegistry?localRegistry.add(id,f):(window.URL?URL.createObjectURL(f):null);}catch(e){url=null;}
    if(!url){rejected.push(f.name);continue;}
    localTracks.push({id:id,name:f.name,size:f.size||0,type:f.type||LOCAL_EXTS[ext],ext:ext,url:url,duration:'0:00',file:f});
    added++;
  }
  if(rejected.length)toast('Unsupported file: '+rejected.slice(0,3).join(', ')+(rejected.length>3?' …':'')+' — MP3, WAV, FLAC, OGG, M4A, AAC, OPUS only.');
  if(added){
    if(wasEmpty&&!S.playing.al)playLocal(0);
    else toast(added+' local file(s) added');
    if(window.EQ&&EQ.refreshPanel)EQ.refreshPanel();
    try{renderMini();renderPlayerIfOpen();}catch(e){}
  }
}
function playLocal(idx){
  if(idx<0||idx>=localTracks.length)return;
  var lt=localTracks[idx];
  useGraphElement(); /* local files are same-origin object URLs: graph path */
  var localEl=audioEl;
  S.playing={al:'__local__',i:idx,t:0,on:false,ctx:'local'};
  try{audioEl.onerror=function(){
    if(audioEl!==localEl)return; /* stale element after a swap: ignore */
    S.playing.on=false;
    console.error('local audio element error',{code:audioEl.error&&audioEl.error.code,message:audioEl.error&&audioEl.error.message,src:audioEl.currentSrc||audioEl.src});
    toast('Could not play this file in this browser: '+lt.name);
    try{renderMini();renderPlayerIfOpen();syncPlayingRows();}catch(e){}
  };}catch(e){}
  try{audioEl.src=lt.url;audioEl.currentTime=0;}catch(e){}
  if(window.EQ&&EQ.applyRate)EQ.applyRate();
  var pr=audioEl.play();
  if(pr&&pr.catch)pr.catch(function(err){
    S.playing.on=false;
    console.warn('local play failed',err);
    toast('Could not start audio — this browser may not decode '+lt.ext.toUpperCase());
    try{renderMini();renderPlayerIfOpen();syncPlayingRows();}catch(e){}
  });
  try{renderMini();renderPlayerIfOpen();syncPlayingRows();}catch(e){}
}
function removeLocal(idx){
  if(idx<0||idx>=localTracks.length)return;
  var wasPlaying=S.playing.al==='__local__'&&S.playing.i===idx;
  var lt=localTracks[idx];
  if(localRegistry)localRegistry.remove(lt.id);
  else{try{URL.revokeObjectURL(lt.url);}catch(e){}}
  localTracks.splice(idx,1);
  if(wasPlaying){try{audioEl.pause();}catch(e){}S.playing={al:null,i:0,t:0,on:false,ctx:null};}
  else if(S.playing.al==='__local__'&&S.playing.i>idx)S.playing.i--;
  if(window.EQ&&EQ.refreshPanel)EQ.refreshPanel();
  try{renderMini();renderPlayerIfOpen();}catch(e){}
}
function clearLocal(){
  if(S.playing.al==='__local__'){try{audioEl.pause();}catch(e){}S.playing={al:null,i:0,t:0,on:false,ctx:null};}
  if(localRegistry)localRegistry.clear();
  else{for(var i=0;i<localTracks.length;i++){try{URL.revokeObjectURL(localTracks[i].url);}catch(e){}}}
  localTracks.length=0;
  if(window.EQ&&EQ.refreshPanel)EQ.refreshPanel();
  try{renderMini();renderPlayerIfOpen();}catch(e){}
}
function localPanelHTML(){
  var h='<div class="local-drop">Drop audio files here, or <label style="color:var(--acc);cursor:pointer;text-decoration:underline">choose files<input class="localFileInput" type="file" accept=".mp3,.wav,.flac,.ogg,.m4a,.aac,.opus,audio/*" multiple hidden></label></div>';
  h+='<p class="eq-note" style="margin:8px 0">Local files play in this browser only, are never uploaded, and do not survive a restart. MP3, WAV, FLAC, OGG, M4A, AAC, OPUS where the browser can decode them.</p>';
  if(!localTracks.length)h+='<p class="eq-note">No local files yet.</p>';
  localTracks.forEach(function(lt,i){
    var playing=S.playing.al==='__local__'&&S.playing.i===i;
    h+='<div class="local-row'+(playing?' playing':'')+'"><button type="button" class="nm" data-a="local-play" data-i="'+i+'" style="text-align:left;background:none;border:none;color:inherit;font:inherit;cursor:pointer">'+esc(lt.name)+' <span class="mn">'+lt.ext.toUpperCase()+' · '+lt.duration+'</span></button><span class="mn">'+(lt.size?Math.round(lt.size/1024)+' KB':'')+'</span><button type="button" class="ibtn" style="width:30px;height:30px" data-a="local-remove" data-i="'+i+'" aria-label="Remove '+esc(lt.name)+'">'+ic('x',13)+'</button></div>';
  });
  if(localTracks.length)h+='<div class="eq-actions"><button type="button" class="eq-btn" data-a="local-clear">CLEAR LOCAL LIST</button></div>';
  return h;
}
window.LocalFiles={add:addLocalFiles,play:playLocal,remove:removeLocal,clear:clearLocal,panelHTML:localPanelHTML,get tracks(){return localTracks;}};
/* ========== IMPORTED ONLINE TRACKS (independent of the catalog) ==========
   A pasted direct audio URL plays through the SAME player controls as
   catalog and local tracks, without waiting for the manifest. Imports
   are never uploaded, never added to the cloud catalog, never
   persisted, and never gate on library initialization. A server that
   sends CORS headers plays through the Audio Studio graph (EQ +
   visualizer); a server that sends none plays through the direct
   element (no EQ/visualizer) so playback still works. */
var importTracks=[];
var IMPORT_PROBE_TIMEOUT_MS=6000;
function probeImportUrl(url){
  if(!window.fetch)return Promise.resolve('unknown');
  var ctrl=null,timer=null;
  try{ctrl=new AbortController();timer=setTimeout(function(){try{ctrl.abort();}catch(e){}},IMPORT_PROBE_TIMEOUT_MS);}catch(e){}
  var opts={method:'HEAD',mode:'cors',cache:'no-store'};
  if(ctrl)opts.signal=ctrl.signal;
  return fetch(url,opts).then(function(){if(timer)clearTimeout(timer);return 'clean';}).catch(function(err){
    if(timer)clearTimeout(timer);
    if(err&&err.name==='AbortError')return 'unknown';
    return 'blocked';
  });
}
function setImportStatus(msg){
  window.SONORA_IMPORT_STATUS=msg||'';
  try{$$('[data-import-status]').forEach(function(n){n.textContent=msg||'';});}catch(e){}
}
function updateImportDurations(){
  try{$$('[data-import-dur]').forEach(function(n){var i=+n.getAttribute('data-import-dur');if(importTracks[i])n.textContent=importTracks[i].duration||'0:00';});}catch(e){}
}
function refreshImportPanels(){
  /* The import list is a snapshot baked into the page HTML at render time:
     without an in-place refresh it keeps showing the pre-import empty state
     (and the stored loading status) even after a track imports and plays.
     This refreshes every rendered panel instance without a full render(),
     which would scroll the page to the top and wipe the import form input. */
  try{$$('[data-import-list]').forEach(function(n){n.innerHTML=importListHTML();});}catch(e){}
  try{$$('[data-import-status]').forEach(function(n){n.textContent=window.SONORA_IMPORT_STATUS||'';});}catch(e){}
}
function attemptImportPlay(it,useDirect,triedFallback){
  if(useDirect)useDirectElement();else useGraphElement();
  var el=audioEl;
  it.cors=useDirect?'direct':'online';
  el.onerror=function(){
    if(audioEl!==el)return; /* stale element after a swap: ignore */
    var mediaError=el.error;
    if(!useDirect&&!triedFallback){
      /* The CORS-clean assumption was wrong: retry once direct. */
      attemptImportPlay(it,true,true);
      return;
    }
    S.playing.on=false;
    console.error('import audio element error',{code:mediaError&&mediaError.code,message:mediaError&&mediaError.message,src:el.currentSrc||el.src});
    setImportStatus('Could not play this URL. The server may not serve a playable audio file, or the connection failed.');
    toast('Could not play this imported URL.');
    refreshImportPanels();
    try{renderMini();renderPlayerIfOpen();syncPlayingRows();}catch(e){}
  };
  try{el.src=it.url;el.currentTime=0;}catch(e){}
  if(window.EQ&&EQ.applyRate&&el===graphEl)EQ.applyRate();
  var pr=el.play();
  if(pr&&pr.then)pr.then(function(){
    if(audioEl!==el)return; /* stale element after a swap: ignore */
    /* Playback actually started: the track is no longer loading, and the
       import list snapshot in the DOM is stale — refresh it in place so
       the imported track appears and the empty state disappears. */
    setImportStatus('');
    refreshImportPanels();
  },function(err){
    if(audioEl!==el)return;
    if(!useDirect&&!triedFallback){attemptImportPlay(it,true,true);return;}
    S.playing.on=false;
    console.warn('import play failed',err);
    setImportStatus('Could not start playback for this URL.');
    toast('Could not start this imported track.');
    refreshImportPanels();
    try{renderMini();renderPlayerIfOpen();syncPlayingRows();}catch(e){}
  });
  try{renderMini();renderPlayerIfOpen();syncPlayingRows();}catch(e){}
}
function playImport(idx,opts){
  opts=opts||{};
  if(idx<0||idx>=importTracks.length)return;
  var it=importTracks[idx];
  S.playing={al:'__import__',i:idx,t:0,on:false,ctx:'import'};
  setImportStatus('Loading imported track…');
  var probe=opts.probe||probeImportUrl(it.url);
  probe.then(function(kind){
    if(kind==='blocked')attemptImportPlay(it,true,false);
    else attemptImportPlay(it,false,false);
  }).catch(function(){attemptImportPlay(it,false,false);});
  try{renderMini();renderPlayerIfOpen();syncPlayingRows();}catch(e){}
}
function removeImport(idx){
  if(idx<0||idx>=importTracks.length)return;
  var wasPlaying=S.playing.al==='__import__'&&S.playing.i===idx;
  importTracks.splice(idx,1);
  if(wasPlaying){try{audioEl.pause();}catch(e){}S.playing={al:null,i:0,t:0,on:false,ctx:null};}
  else if(S.playing.al==='__import__'&&S.playing.i>idx)S.playing.i--;
  try{renderMini();renderPlayerIfOpen();refreshImportPanels();}catch(e){}
}
function clearImports(){
  if(S.playing.al==='__import__'){try{audioEl.pause();}catch(e){}S.playing={al:null,i:0,t:0,on:false,ctx:null};}
  importTracks.length=0;
  try{renderMini();renderPlayerIfOpen();refreshImportPanels();}catch(e){}
}
function importListHTML(){
  var h='';
  if(!importTracks.length)h+='<p class="eq-note">No imported tracks yet.</p>';
  importTracks.forEach(function(it,i){
    var playing=S.playing.al==='__import__'&&S.playing.i===i;
    h+='<div class="local-row'+(playing?' playing':'')+'"><button type="button" class="nm" data-a="import-play" data-i="'+i+'" data-ref="__import__:'+i+'" style="text-align:left;background:none;border:none;color:inherit;font:inherit;cursor:pointer">'+esc(it.name)+' <span class="mn" data-import-dur="'+i+'">'+it.duration+'</span></button><span class="mn">'+(it.cors==='direct'?'DIRECT':'ONLINE')+'</span><button type="button" class="ibtn" style="width:30px;height:30px" data-a="import-remove" data-i="'+i+'" aria-label="Remove '+esc(it.name)+'">'+ic('x',13)+'</button></div>';
  });
  if(importTracks.length)h+='<div class="eq-actions"><button type="button" class="eq-btn" data-a="import-clear">CLEAR IMPORTED LIST</button></div>';
  return h;
}
function importPanelHTML(){
  var h='<form data-import-form><input class="import-url" type="url" inputmode="url" autocomplete="off" spellcheck="false" placeholder="Paste a direct audio URL, e.g. https://…/song.mp3" aria-label="Online music URL">'
  +'<button type="submit" class="eq-btn solid">IMPORT &amp; PLAY</button></form>';
  h+='<p class="eq-note">Direct audio file URLs only (MP3, WAV, FLAC, OGG, M4A, AAC, OPUS). Web page URLs are not playable. If the server sends no CORS headers, the track still plays directly, without EQ and visualizer.</p>';
  h+='<p class="eq-note" data-import-status>'+esc(window.SONORA_IMPORT_STATUS||'')+'</p>';
  h+='<div data-import-list>'+importListHTML()+'</div>';
  return h;
}
function filesSectionHTML(full){
  var inner='<div class="sec-t"><div><h2>Your files &amp; imports</h2></div></div>'
  +'<p class="it" style="max-width:560px">Play audio from this device, or import a track from a direct online URL. Both work even when the live catalog is unavailable, and nothing here is uploaded.</p>'
  +'<div class="files-grid"><div><div class="mn" style="margin-bottom:10px">LOCAL FILES — THIS DEVICE ONLY</div>'+localPanelHTML()+'</div>'
  +'<div><div class="mn" style="margin-bottom:10px">IMPORT ONLINE MUSIC</div>'+importPanelHTML()+'</div></div>';
  if(full===false)return inner;
  return '<section class="sec"><div class="wrap">'+inner+'</div></section>';
}
function handleImportSubmit(form){
  var input=form.querySelector('.import-url');
  var raw=input?input.value:'';
  var v=(window.SonoraImport&&SonoraImport.validateImportUrl)?SonoraImport.validateImportUrl(raw):{ok:false,reason:'not-a-url'};
  if(!v.ok){
    var reasons={empty:'Paste an online music URL first.','too-long':'That URL is too long to import.','not-a-url':'That does not look like a valid URL.','bad-scheme':'Only http:// and https:// URLs can be imported.','no-host':'That URL has no host name.'};
    var msg=reasons[v.reason]||'That URL cannot be imported.';
    setImportStatus(msg);
    toast('Import failed: '+msg);
    return;
  }
  var url=v.url;
  var name=(window.SonoraImport&&SonoraImport.importTitleFromUrl)?SonoraImport.importTitleFromUrl(url):'Imported track';
  var hasExt=(window.SonoraImport&&SonoraImport.hasAudioExtension)?SonoraImport.hasAudioExtension(url):true;
  setImportStatus(hasExt?'Checking the URL…':'Checking the URL… (no audio extension: playback will confirm whether it is playable.)');
  for(var i=0;i<importTracks.length;i++){
    if(importTracks[i].url===url){playImport(i);return;}
  }
  importTracks.push({id:'import-'+Date.now().toString(36)+'-'+Math.floor(Math.random()*1e6),name:name,url:url,duration:'0:00',cors:'unknown'});
  playImport(importTracks.length-1);
}
window.SonoraImports={play:playImport,remove:removeImport,clear:clearImports,panelHTML:importPanelHTML,get tracks(){return importTracks;}};


function trackMeta(alId,idx){
  var al=album(alId);var tr=(al&&al.tracks&&al.tracks[idx])||null;
  return tr;
}
/* Published audio is always served through the Worker media URL in the manifest. */
function trackAudioUrl(alId,idx){
  var tr=trackMeta(alId,idx);
  if(tr&&tr.file)return tr.file;
  return null;
}
/* ============================================================
   PERSISTENCE — one key: sonora-state-v2 (see spec §5)
   saveState()   — debounced 300ms write of the whole object
   loadState()   — called at boot; migrates legacy sonora-state
                   and sonora-vol keys, then deletes them
   clearState()  — on window; wired to the footer "Reset app"
   ============================================================ */
var STATE_KEY='sonora-state-v2';
var saveT=null;
function hasAlbum(id){for(var i=0;i<ALBUMS.length;i++)if(ALBUMS[i].id===id)return true;return false;}
function stateObj(){
  var p=(S.playing.al&&hasAlbum(S.playing.al))?
    {al:S.playing.al,i:S.playing.i,t:Math.round((S.playing.t||0)*10)/10}:null;
  return {version:2,
    likes:S.likes||{},follows:S.follows||{},savedPl:S.savedPl||{},savedAlb:S.savedAlb||{},
    hist:(S.hist||[]).slice(0,50),recents:S.recents||[],
    player:p,volume:S.volume,muted:!!S.muted,shuffle:!!S.shuffle,
    repeat:S.repeat||'off',ambient:!!S.ambient,
    eq:(window.EQ&&EQ.serialize)?EQ.serialize():
       {enabled:true,preset:'Flat',bands:[0,0,0,0,0,0,0,0,0,0],preamp:0,custom:{}},
    ui:{ptab:S.ptab||'queue',libTab:S.libTab||'liked',genre:S.genre||'ambient',
        decade:typeof S.decade==='number'?S.decade:5},
    id3Cache:S.id3Cache||{}};
}
function saveState(){
  if(saveT)return; /* debounced 300ms */
  saveT=setTimeout(function(){
    saveT=null;
    try{localStorage.setItem(STATE_KEY,JSON.stringify(stateObj()));}catch(e){}
  },300);
}
function trimId3Cache(){
  var c=S.id3Cache||{},k;
  try{
    k=Object.keys(c);
    while(k.length&&JSON.stringify(c).length>2097152){delete c[k.shift()];} /* ~2MB, oldest first */
  }catch(e){}
}
function loadState(){
  var d=null;
  try{d=JSON.parse(localStorage.getItem(STATE_KEY)||'null');}catch(e){d=null;}
  if(!d){ /* migrate legacy sonora-state / sonora-vol */
    try{
      var legacy=JSON.parse(localStorage.getItem('sonora-state')||'null');
      var ov=JSON.parse(localStorage.getItem('sonora-vol')||'null');
      if(legacy||ov){
        d={version:2,
          likes:(legacy&&legacy.likes)||{},follows:(legacy&&legacy.follows)||{},
          savedPl:(legacy&&legacy.savedPl)||{},savedAlb:(legacy&&legacy.savedAlb)||{},
          hist:(legacy&&legacy.hist)||[],recents:(legacy&&legacy.recents)||[]};
        if(ov){d.volume=ov.volume;d.muted=ov.muted;}
      }
    }catch(e){}
  }
  try{
    if(d){
      if(d.likes)S.likes=d.likes;
      if(d.follows)S.follows=d.follows;
      if(d.savedPl)S.savedPl=d.savedPl;
      if(d.savedAlb)S.savedAlb=d.savedAlb;
      if(d.hist&&d.hist.length)S.hist=d.hist;
      if(d.recents&&d.recents.length)S.recents=d.recents;
      if(typeof d.volume==='number')S.volume=d.volume;
      if(typeof d.muted==='boolean')S.muted=d.muted;
      if(typeof d.shuffle==='boolean')S.shuffle=d.shuffle;
      if(d.repeat)S.repeat=d.repeat;
      if(typeof d.ambient==='boolean')S.ambient=d.ambient;
      if(d.ui){
        if(d.ui.ptab)S.ptab=d.ui.ptab;
        if(d.ui.libTab)S.libTab=d.ui.libTab;
        if(d.ui.genre)S.genre=d.ui.genre;
        if(typeof d.ui.decade==='number')S.decade=d.ui.decade;
      }
      S.id3Cache=d.id3Cache||{};
      if(d.eq&&window.EQ&&EQ.restore)EQ.restore(d.eq);
      try{audioEl.volume=S.muted?0:S.volume;}catch(e){}
      if(d.player&&d.player.al&&hasAlbum(d.player.al)){
        /* restore last track PAUSED — no autoplay (browsers block it anyway) */
        S.playing={al:d.player.al,i:d.player.i||0,t:d.player.t||0,on:false,ctx:null};
        try{restorePlayer();}catch(e){}
      }
    }
  }catch(e){}
  /* migrated — drop the legacy keys */
  try{localStorage.removeItem('sonora-state');localStorage.removeItem('sonora-vol');}catch(e){}
}
function clearState(){
  try{
    clearTimeout(saveT);saveT=null;
    localStorage.removeItem(STATE_KEY);
    localStorage.removeItem('sonora-state');
    localStorage.removeItem('sonora-vol');
    localStorage.removeItem('sonora-eq-presets');
    localStorage.removeItem('sonora-audio-v1');
    localStorage.removeItem('sonora-audio-profiles-v1');
  }catch(e){}
}
window.saveState=saveState;window.loadState=loadState;window.clearState=clearState;
function savePersist(){saveState();} /* legacy alias — every old call site still works */
loadState();
/* ============================================================
   PRODUCTION AUDIO MANIFEST — fetched from the Cloudflare Worker.
   Missing or invalid responses never fall back to bundled audio.
   ============================================================ */
function slug(s){return String(s||'').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'')||'track';}
function manTrack(t){
  return {id:String(t.id),t:String(t.title||t.id),d:String(t.duration||'0:00'),
    file:t.file,cover:t.cover||null,
    year:t.year||null,genre:t.genre||null,fromManifest:true};
}
function mergeManifestTrack(t){
  if(!t||!t.id)return;
  var aName=t.artist||'Unknown Artist',alName=t.album||'Singles';
  var aKey=slug(aName),alKey=slug(alName)+'-'+aKey;
  var ar=ARTISTS[aKey];
  if(!ar){ /* auto-create the artist entry */
    ar={id:aKey,name:String(aName),g:t.genre||'Independent',loc:'Added via manifest',ac:'#D9A441',
      img:t.cover||IMG.ORB,sim:['aurora','sora','nia'],
      bio:'Artist metadata from the published SONORA catalog.'};
    ARTISTS[aKey]=ar;
  }
  var alb=null;
  for(var i=0;i<ALBUMS.length;i++){if(ALBUMS[i].id===alKey){alb=ALBUMS[i];break;}}
  if(!alb){ /* auto-create the album entry */
    alb={id:alKey,t:String(alName),a:aKey,y:t.year||new Date().getFullYear(),g:t.genre||'Single',
      img:t.cover||IMG.ORB,credits:{Artist:String(aName)},
      tracks:[],fromManifest:true};
    ALBUMS.push(alb);
  }
  alb.fromManifest=true;
  if(t.cover){
    alb.cover=t.cover;
    if(!alb.img||alb.img===IMG.ORB)alb.img=t.cover;
    /* cover file may not exist — probe it; ID3 art takes over on 404 */
    (function(alb,src){
      var im=new Image();
      im.onerror=function(){
        if(alb.cover===src)alb.cover=null;
        if(alb.img===src)alb.img=IMG.ORB;
      };
      im.src=src;
    })(alb,t.cover);
  }
  var tr=manTrack(t);
  var idx=-1;
  for(var j=0;j<alb.tracks.length;j++){if(alb.tracks[j].id===tr.id){alb.tracks[j]=tr;idx=j;break;}}
  if(idx<0){alb.tracks.push(tr);idx=alb.tracks.length-1;}
  /* no cover declared → extract ID3 tags + embedded art from the mp3 */
  if(!t.cover){try{ensureId3(alKey,idx);}catch(e){}}
}
/* The manifest fetch never blocks first paint: the UI renders from the
   boot sequence before this runs, and a slow or failing network shows a
   loading/error state with a Retry button instead of hanging. One
   bounded retry covers transient failures; each attempt aborts after
   MANIFEST_TIMEOUT_MS so a hung connection cannot stall the catalog
   forever. Local files and imports never wait on this. */
var MANIFEST_TIMEOUT_MS=12000;
var manifestAttempts=0;
function loadManifest(){
  if(!window.fetch)return;
  window.SONORA_CATALOG_STATUS='loading';
  window.SONORA_CATALOG_ERROR=false;
  window.SONORA_BOOT.catalogStatus='loading';
  manifestAttempts=0;
  fetchManifestAttempt();
}
function fetchManifestAttempt(){
  manifestAttempts++;
  /* Production catalog only: no bundled demo or static fallback. */
  var remote=window.SONORA_API?String(window.SONORA_API).replace(/\/$/,'')+'/api/manifest.json':null;
  var url=remote;
  var ctrl=null,timer=null;
  try{ctrl=new AbortController();timer=setTimeout(function(){try{ctrl.abort();}catch(e){}},MANIFEST_TIMEOUT_MS);}catch(e){}
  var opts={};if(ctrl)opts.signal=ctrl.signal;
  fetch(url,opts)
    .then(function(r){if(!r.ok)throw new Error('manifest '+r.status);return r.json();})
    .then(function(d){
      if(timer)clearTimeout(timer);
      if(!d||!Array.isArray(d.tracks))throw new Error('Invalid production manifest');
      for(var i=0;i<d.tracks.length;i++){
        try{
          var t=d.tracks[i];
          if(!t||!t.id||!t.file||!t.title||!t.artist)continue;
          mergeManifestTrack(t);
          if(t.cover)verifyCover(t.cover);
        }catch(e){}
      }
      window.SONORA_CATALOG_STATUS='ready';
      window.SONORA_CATALOG_ERROR=false;
      window.SONORA_BOOT.catalogStatus='ready';
      window.SONORA_BOOT.catalogMs=Math.round(((typeof performance!=='undefined'&&performance.now)?performance.now():Date.now())-BOOT_T0);
      try{render();}catch(e){}
    })
    .catch(function(){
      if(timer)clearTimeout(timer);
      if(manifestAttempts<2){setTimeout(fetchManifestAttempt,1500);return;}
      window.SONORA_CATALOG_STATUS='error';
      window.SONORA_CATALOG_ERROR=true;
      window.SONORA_BOOT.catalogStatus='error';
      window.SONORA_BOOT.catalogMs=Math.round(((typeof performance!=='undefined'&&performance.now)?performance.now():Date.now())-BOOT_T0);
      try{render();}catch(e){}
    });
}
function retryCatalog(){loadManifest();try{render();}catch(e){}}
function verifyCover(url){
  /* HEAD the declared cover; if it 404s drop it so coverFor() falls back to ID3 art */
  if(!window.fetch)return;
  try{
    fetch(url,{method:'HEAD'}).then(function(r){
      if(!r.ok)throw new Error('cover missing');
    }).catch(function(){
      for(var i=0;i<ALBUMS.length;i++){
        if(ALBUMS[i].cover===url)ALBUMS[i].cover=null;
        if(ALBUMS[i].img===url)ALBUMS[i].img=IMG.ORB;
      }
      for(var k in ARTISTS){if(ARTISTS[k]&&ARTISTS[k].img===url)ARTISTS[k].img=IMG.ORB;}
      try{render();renderMini();renderPlayerIfOpen();}catch(e){}
    });
  }catch(e){}
}
/* ============================================================
   ID3 tags + embedded cover art (js/id3.js)
   Fallback chain: ID3 cover → manifest cover → album img → ORB
   ============================================================ */
var id3Mem={}; /* url → {title,artist,album,cover} for this session */
function id3Lookup(url){
  if(id3Mem[url])return id3Mem[url];
  var c=(S.id3Cache||{})[url];
  if(c){id3Mem[url]=c;return c;}
  return null;
}
function id3Store(url,memRec,persistRec){
  id3Mem[url]=memRec;
  try{S.id3Cache=S.id3Cache||{};S.id3Cache[url]=persistRec;trimId3Cache();saveState();}catch(e){}
}
function coverFor(al,tr){
  var u=tr&&tr.file?tr.file:null;
  var rec=u?id3Lookup(u):null;
  var hasArt=rec&&rec.cover;
  var noImg=!al||!al.img||al.img===IMG.ORB;
  var manNoCover=al&&al.fromManifest&&!al.cover;
  if(hasArt&&(noImg||manNoCover))return rec.cover;     /* embedded art wins */
  if(al&&al.cover&&noImg)return al.cover;              /* manifest cover   */
  if(tr&&tr.cover&&noImg)return tr.cover;
  if(al&&al.img)return al.img;                         /* album image      */
  return IMG.ORB;                                      /* placeholder      */
}
function ensureId3(alId,idx){
  if(!window.ID3||!ID3.read)return;
  var tr=trackMeta(alId,idx);if(!tr)return;
  var url=trackAudioUrl(alId,idx);if(!url)return;
  if(id3Mem[url])return;    /* parsed this session */
  if(id3Lookup(url))return; /* cached (even tagless) */
  try{
    ID3.read(url).then(function(tags){
      if(!tags)return;
      var mem={title:tags.title||tr.t,artist:tags.artist||null,album:tags.album||null,
               cover:tags.cover||tags.coverData||null};
      var disk={title:mem.title,artist:mem.artist,album:mem.album,cover:tags.coverData||null};
      id3Store(url,mem,disk);
      try{
        if(S.playing.al===alId){renderMini();renderPlayerIfOpen();}
        /* swap album-card covers in place (no full re-render) */
        var ims=$$('img[data-alb="'+alId+'"]'),alb=album(alId),t0=trackMeta(alId,0);
        for(var q=0;q<ims.length;q++)ims[q].src=coverFor(alb,t0);
      }catch(e){}
    }).catch(function(){});
  }catch(e){}
}
function restorePlayer(){
  if(!S.playing.al)return;
  var url=trackAudioUrl(S.playing.al,S.playing.i),t=S.playing.t||0;
  try{
    audioEl.src=url;audioEl.pause();
    audioEl.addEventListener('loadedmetadata',function h(){
      try{audioEl.currentTime=t;}catch(e){}
      audioEl.removeEventListener('loadedmetadata',h);
    });
  }catch(e){}
  ensureId3(S.playing.al,S.playing.i);
  try{renderMini();}catch(e){}
}
function syncProgressUI(){
  var nt=nowTrack();if(!nt)return;
  var dur=audioEl.duration&&isFinite(audioEl.duration)?audioEl.duration:durS(nt.d);
  var t=audioEl.currentTime||0;
  S.playing.t=t;
  var pct=dur?Math.min(100,(t/dur)*100):0;
  var mp=document.getElementById("miniBar");if(mp)mp.style.width=pct+"%";
  var pp=document.getElementById("pBar");if(pp)pp.style.width=pct+"%";
  var c=document.getElementById("pCur");if(c)c.textContent=fmt(Math.floor(t));
  var tot=document.getElementById("pDur");if(tot&&audioEl.duration&&isFinite(audioEl.duration))tot.textContent=fmt(Math.floor(audioEl.duration));
}
var lastPosSave=0;
/* Core audio events are bound by bindAudioEvents() so the active element
   (graph or direct) always drives progress, end-of-track and play state. */

function bindVolTrack(){
  var el=document.getElementById('volTrack');if(!el||el._wired)return;
  el._wired=true;
  el.addEventListener('click',function(ev){
    var r=el.getBoundingClientRect();
    var p=Math.max(0,Math.min(1,(ev.clientX-r.left)/r.width));
    S.muted=false;setVolume(p);
  });
}

function bindSeekBars(){
  function wire(id){
    var el=document.getElementById(id);if(!el||el._wired)return;
    el._wired=true;
    el.style.cursor="pointer";
    el.addEventListener("click",function(ev){
      if(!S.playing.al)return;
      var r=el.getBoundingClientRect();
      var p=Math.max(0,Math.min(1,(ev.clientX-r.left)/r.width));
      var nt=nowTrack();if(!nt)return;
      var dur=audioEl.duration&&isFinite(audioEl.duration)?audioEl.duration:durS(nt.d);
      try{audioEl.currentTime=p*dur;}catch(e){}
      S.playing.t=p*dur;
      syncProgressUI();
    });
  }
  wire("miniProg");wire("pProg");
}

var RM=window.matchMedia&&matchMedia('(prefers-reduced-motion: reduce)').matches;
function $(s){return document.querySelector(s);}
function $$(s){return Array.prototype.slice.call(document.querySelectorAll(s));}
function esc(s){return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;');}
var toastT=null;
function toast(m){$('#toastTx').textContent=m;$('#toast').classList.add('show');clearTimeout(toastT);toastT=setTimeout(function(){$('#toast').classList.remove('show');},2600);}
function setAccent(h){document.documentElement.style.setProperty('--acc',h);document.documentElement.style.setProperty('--acc-soft',h+'24');}
/* ICONS */
function ic(n,s){s=s||18;var P={
 play:'<path d="M8 5.5v13l11-6.5z" fill="currentColor" stroke="none"/>',
 pause:'<path d="M8 5h3v14H8zM13.5 5h3v14h-3z" fill="currentColor" stroke="none"/>',
 next:'<path d="M6 6l8 6-8 6zM16 6h2v12h-2z" fill="currentColor" stroke="none"/>',
 prev:'<path d="M18 6l-8 6 8 6zM6 6h2v12H6z" fill="currentColor" stroke="none"/>',
 heart:'<path d="M12 20s-7-4.6-9.2-9C1.2 7.6 3 4.5 6.2 4.5c2 0 3.3 1 4.1 2.3.4.7 1 .7 1.4 0 .8-1.3 2.1-2.3 4.1-2.3 3.2 0 5 3.1 3.4 6.5C19 15.4 12 20 12 20z"/>',
 heartF:'<path d="M12 20s-7-4.6-9.2-9C1.2 7.6 3 4.5 6.2 4.5c2 0 3.3 1 4.1 2.3.4.7 1 .7 1.4 0 .8-1.3 2.1-2.3 4.1-2.3 3.2 0 5 3.1 3.4 6.5C19 15.4 12 20 12 20z" fill="currentColor" stroke="none"/>',
 search:'<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
 lib:'<path d="M4 4h3v16H4zM9 4h3v16H9zM14.5 5l4.5 1.5-4 13.5L10.5 18z"/>',
 user:'<circle cx="12" cy="8" r="3.6"/><path d="M4.5 20a7.5 7.5 0 0 1 15 0"/>',
 up:'<path d="M12 19V5M6 11l6-6 6 6"/>',down:'<path d="M12 5v14M6 13l6 6 6-6"/>',
 x:'<path d="M18 6 6 18M6 6l12 12"/>',plus:'<path d="M12 5v14M5 12h14"/>',
 queue:'<path d="M4 6h12M4 10h12M4 14h7"/><path d="M17 12v7"/><circle cx="15" cy="19" r="2.4"/>',
 mic:'<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/>',
 wave:'<path d="M3 12h2M7 9v6M11 6v12M15 9v6M19 11v2"/>',
 cal:'<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M8 3v4M16 3v4M3 10h18"/>',
 clock:'<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
 share:'<path d="M12 3v12M8 7l4-4 4 4"/><path d="M5 12v7h14v-7"/>',
 glow:'<circle cx="12" cy="12" r="3.4"/><path d="M12 3v2.4M12 18.6V21M3 12h2.4M18.6 12H21M5.6 5.6l1.7 1.7M16.7 16.7l1.7 1.7M18.4 5.6l-1.7 1.7M7.3 16.7l-1.7 1.7"/>',
 home:'<path d="M4 11l8-7 8 7v9h-5v-6h-6v6H4z"/>',
 chart:'<path d="M4 20V10M10 20V4M16 20v-8M21 20H3"/>',
 moon:'<path d="M20 14A8 8 0 1 1 10 4a7 7 0 0 0 10 10z"/>',
 sliders:'<path d="M4 7h8M16 7h4M4 12h4M12 12h8M4 17h10M18 17h2"/><circle cx="14" cy="7" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="16" cy="17" r="2"/>'
}[n]||'';return '<svg class="ic" width="'+s+'" height="'+s+'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'+P+'</svg>';}
/* PLAYBACK */
function nowTrack(){if(!S.playing.al)return null;
  if(S.playing.al==='__local__'){var lt=localTracks[S.playing.i];if(!lt)return null;
    return {al:{id:'__local__',t:'Local files',a:'__local__',img:IMG.ORB,tracks:[]},i:S.playing.i,id:lt.id,t:lt.name,d:lt.duration||'0:00',local:true};}
  if(S.playing.al==='__import__'){var it=importTracks[S.playing.i];if(!it)return null;
    return {al:{id:'__import__',t:'Imported',a:'__import__',img:IMG.ORB,tracks:[]},i:S.playing.i,id:it.id,t:it.name,d:it.duration||'0:00',local:true,imported:true};}
  var al=album(S.playing.al);var tr=al.tracks[S.playing.i]||{id:'',t:'',d:'0:00'};return {al:al,i:S.playing.i,id:tr.id,t:tr.t,d:tr.d};}

function setVolume(v){
  v=Math.max(0,Math.min(1,v));
  S.volume=v;S.muted=v===0?true:S.muted&&v===0;
  if(!S.muted)audioEl.volume=v;
  else audioEl.volume=0;
  saveState(); /* volume + mute persist immediately (debounced 300ms) */
  renderMini();renderPlayerIfOpen();
}
function toggleMute(){
  S.muted=!S.muted;
  audioEl.volume=S.muted?0:S.volume;
  saveState(); /* volume + mute persist immediately (debounced 300ms) */
  toast(S.muted?'Muted':'Unmuted');
  renderMini();renderPlayerIfOpen();
}
function cycleRepeat(){
  S.repeat=S.repeat==='off'?'all':(S.repeat==='all'?'one':'off');
  toast('Repeat: '+(S.repeat==='off'?'Off':S.repeat==='one'?'One':'All'));
  saveState();
  renderMini();renderPlayerIfOpen();
}
function toggleShuffle(){
  S.shuffle=!S.shuffle;
  toast(S.shuffle?'Shuffle on':'Shuffle off');
  saveState();
  renderMini();renderPlayerIfOpen();
}
function likeCurrent(){
  if(!S.playing.al)return;
  var ref=S.playing.al+':'+S.playing.i;
  S.likes[ref]=!S.likes[ref];
  savePersist();
  toast(S.likes[ref]?'Saved to liked tracks':'Removed from liked tracks');
  renderMini();renderPlayerIfOpen();syncHearts(ref);
}
function seekToRatio(p){
  if(!S.playing.al)return;
  var nt=nowTrack();if(!nt)return;
  var dur=audioEl.duration&&isFinite(audioEl.duration)?audioEl.duration:durS(nt.d);
  var t=Math.max(0,Math.min(dur-0.25,p*dur));
  try{audioEl.currentTime=t;}catch(e){}
  S.playing.t=t;syncProgressUI();
}
function shortcutsHelp(){
  var rows=[
    ['Space','Play / Pause'],
    ['← / →','Seek −10s / +10s'],
    ['Shift + ← / →','Seek −30s / +30s'],
    ['↑ / ↓','Volume up / down'],
    ['M','Mute / Unmute'],
    ['N or Shift + N','Next track'],
    ['P or Shift + P','Previous track'],
    ['L','Like current track'],
    ['S','Toggle shuffle'],
    ['R','Cycle repeat (off → all → one)'],
    ['F','Open full player'],
    ['E','Toggle Audio Studio panel'],
    ['Shift + E','EQ bypass / enable'],
    ['Esc','Close player / search / modal'],
    ['⌘ / Ctrl + K','Search'],
    ['?','This shortcuts guide'],
    ['0–9','Jump to 0% … 90% of track']
  ];
  openModal('<div style="display:flex;justify-content:space-between;align-items:center;gap:16px;margin-bottom:18px"><h3 class="serif" style="font-size:28px;font-weight:400">Keyboard shortcuts</h3><button class="ibtn" data-a="mclose" aria-label="Close">'+ic('x',16)+'</button></div>'
    +'<div style="display:grid;gap:0">'+rows.map(function(r){
      return '<div style="display:grid;grid-template-columns:1fr 1.2fr;gap:16px;padding:10px 0;border-top:1px solid var(--line);font-size:13px"><span class="mn" style="color:var(--acc);letter-spacing:.12em">'+r[0]+'</span><span>'+r[1]+'</span></div>';
    }).join('')+'</div>'
    +'<p class="mn" style="margin-top:18px;color:var(--mut)">Shortcuts are disabled while typing in search or forms.</p>');
}
/* volume + mute are restored by loadState() above (sonora-state-v2) */

function play(alId,idx,ctx){
  var sameTrack=(S.playing.al===alId&&S.playing.i===(idx||0));
  var resume=(sameTrack&&!S.playing.on&&S.playing.t>0)?S.playing.t:0;
  S.playing={al:alId,i:idx||0,t:resume||0,on:false,ctx:ctx||null};
  var al=album(alId);
  setAccent(artist(al.a).ac);
  S.hist.unshift(alId+":"+S.playing.i);if(S.hist.length>30)S.hist.pop();
  var q=artist(al.a).name+" "+al.t;
  if(S.recents.indexOf(q)<0){S.recents.unshift(q);if(S.recents.length>8)S.recents.pop();}
  var tr=trackMeta(alId,S.playing.i);
  var tid=tr&&tr.id?tr.id:(alId+'-'+(S.playing.i+1));
  var url=trackAudioUrl(alId,S.playing.i);
  if(!url){S.playing.on=false;toast('This track has no published media URL.');return;}
  try{url=new URL(url,window.location.href).href;}catch(e){}
  useGraphElement(); /* catalog media is CORS-approved: graph path */
  var playEl=audioEl;
  audioEl.onerror=function(){
    if(audioEl!==playEl)return; /* stale element after a swap: ignore */
    S.playing.on=false;
    var mediaError=audioEl.error;
    console.error('audio element error',{code:mediaError&&mediaError.code,message:mediaError&&mediaError.message,src:audioEl.currentSrc||audioEl.src});
    toast('Playback failed for this published track.'+(mediaError&&mediaError.code?' (media error '+mediaError.code+')':''));
    try{renderMini();renderPlayerIfOpen();syncPlayingRows();}catch(e){}
  };
  if(audioEl.src!==url){audioEl.src=url;}
  if(resume){audioEl.addEventListener('loadedmetadata',function h(){try{audioEl.currentTime=resume;}catch(e){}audioEl.removeEventListener('loadedmetadata',h);});}
  else{try{audioEl.currentTime=0;}catch(e){}}
  ensureId3(alId,S.playing.i);
  if(window.EQ&&EQ.applyRate)EQ.applyRate();
  var pr=audioEl.play();
  if(pr&&pr.catch)pr.catch(function(err){
    S.playing.on=false;
    console.warn('play failed',err);
    toast('Could not start this published track.');
    try{renderMini();renderPlayerIfOpen();syncPlayingRows();}catch(e){}
  });
  savePersist();
  renderMini();renderPlayerIfOpen();syncPlayingRows();
  setTimeout(bindSeekBars,60);
}
function playRef(r,ctx){var p=r.split(':');play(p[0],+p[1],ctx);}
function togglePlay(){
  if(!S.playing.al)return;
  if(S.playing.on){audioEl.pause();S.playing.on=false;}
  else{var pr=audioEl.play();if(pr&&pr.catch)pr.catch(function(err){S.playing.on=false;console.warn('resume failed',err);toast('Could not resume playback.');renderMini();renderPlayerIfOpen();syncPlayingRows();});}
  renderMini();renderPlayerIfOpen();syncPlayingRows();
}
function nextTrack(fromEnded){
  if(S.playing.al==='__local__'){
    if(fromEnded&&S.repeat==='one'){try{audioEl.currentTime=0;}catch(e){}audioEl.play().catch(function(err){console.warn('repeat playback failed',err);});renderMini();renderPlayerIfOpen();return;}
    var n=localTracks.length;if(!n)return;
    var ni;
    if(S.shuffle){ni=n<=1?0:Math.floor(Math.random()*n);if(n>1&&ni===S.playing.i)ni=(ni+1)%n;}
    else{ni=S.playing.i+1;if(ni>=n){if(S.repeat==='all'||!fromEnded)ni=0;else{S.playing.on=false;try{audioEl.pause();}catch(e){}renderMini();renderPlayerIfOpen();return;}}}
    playLocal(ni);return;
  }
  if(S.playing.al==='__import__'){
    if(fromEnded&&S.repeat==='one'){try{audioEl.currentTime=0;}catch(e){}audioEl.play().catch(function(err){console.warn('repeat playback failed',err);});renderMini();renderPlayerIfOpen();return;}
    var m=importTracks.length;if(!m)return;
    var mi;
    if(S.shuffle){mi=m<=1?0:Math.floor(Math.random()*m);if(m>1&&mi===S.playing.i)mi=(mi+1)%m;}
    else{mi=S.playing.i+1;if(mi>=m){if(S.repeat==='all'||!fromEnded)mi=0;else{S.playing.on=false;try{audioEl.pause();}catch(e){}renderMini();renderPlayerIfOpen();return;}}}
    playImport(mi);return;
  }
  if(!S.playing.al)return;
  if(fromEnded&&S.repeat==='one'){try{audioEl.currentTime=0;}catch(e){}audioEl.play().catch(function(err){console.warn('repeat playback failed',err);});renderMini();renderPlayerIfOpen();return;}
  if(S.queue.length){playRef(S.queue.shift());return;}
  var al=album(S.playing.al);
  var n=al.tracks.length;
  var ni;
  if(S.shuffle){
    if(n<=1)ni=0;
    else{do{ni=Math.floor(Math.random()*n);}while(ni===S.playing.i);}
  }else{
    ni=S.playing.i+1;
    if(ni>=n){
      if(S.repeat==='all'||!fromEnded)ni=0;
      else{S.playing.on=false;try{audioEl.pause();}catch(e){}renderMini();renderPlayerIfOpen();return;}
    }
  }
  play(S.playing.al,ni,S.playing.ctx);
}
function prevTrack(){
  if(S.playing.al==='__local__'){
    if(audioEl.currentTime>3){try{audioEl.currentTime=0;}catch(e){}S.playing.t=0;syncProgressUI();return;}
    playLocal((S.playing.i-1+localTracks.length)%Math.max(1,localTracks.length));return;
  }
  if(S.playing.al==='__import__'){
    if(audioEl.currentTime>3){try{audioEl.currentTime=0;}catch(e){}S.playing.t=0;syncProgressUI();return;}
    playImport((S.playing.i-1+importTracks.length)%Math.max(1,importTracks.length));return;
  }
  if(!S.playing.al)return;
  if(audioEl.currentTime>3){try{audioEl.currentTime=0;}catch(e){}S.playing.t=0;syncProgressUI();return;}
  var al=album(S.playing.al);
  play(S.playing.al,(S.playing.i-1+al.tracks.length)%al.tracks.length,S.playing.ctx);
}
function seek(d){
  if(!S.playing.al)return;
  var nt=nowTrack();if(!nt)return;
  var dur=audioEl.duration&&isFinite(audioEl.duration)?audioEl.duration:durS(nt.d);
  var t=Math.max(0,Math.min(dur-0.25,(audioEl.currentTime||0)+d));
  try{audioEl.currentTime=t;}catch(e){}
  S.playing.t=t;syncProgressUI();
}
setInterval(function(){
 if(S.sleep>0){S.sleep--;if(S.sleep===0){S.playing.on=false;try{audioEl.pause();}catch(e){}toast('Sleep timer — paused');renderMini();renderPlayerIfOpen();}}
},1000);
function fmt(s){var m=Math.floor(s/60),ss=s%60;return m+':'+(ss<10?'0':'')+ss;}
function syncPlayingRows(){$$('.trow').forEach(function(r){var ref=r.getAttribute('data-ref');if(!ref)return;var nt=nowTrack();r.classList.toggle('playing',!!nt&&ref===S.playing.al+':'+S.playing.i);});}
/* COMPONENTS */
function albumCard(al,size){var a=artist(al.a);
 return '<div class="acard '+(size||'')+'" data-rv>'
 +'<div class="im">'
 +'<img src="'+coverFor(al,al.tracks&&al.tracks[0])+'" alt="'+esc(al.t)+' — '+esc(a.name)+'" loading="lazy">'
 +'<button type="button" class="pb" data-a="play-album" data-id="'+al.id+'" aria-label="Play '+esc(al.t)+'">'+ic('play',16)+'</button>'
 +'<button type="button" class="im-hit" data-a="album" data-id="'+al.id+'" aria-label="Open '+esc(al.t)+'"></button>'
 +'</div>'
 +'<div class="acard-meta">'
 +'<button type="button" class="t" data-a="album" data-id="'+al.id+'">'+esc(al.t)+'</button>'
 +'<span class="s">'+esc(a.name)+'</span>'
 +'<span class="g">'+al.y+' · '+esc(al.g)+'</span>'
 +'</div></div>';
}
function trackRow(al,idx,showAl){var ref=al.id+':'+idx;var tr=al.tracks[idx]||{id:'',t:'',d:'0:00'};var liked=S.likes[ref];
 var isOn=S.playing.al===al.id&&S.playing.i===idx;
 return '<div class="trow'+(isOn?' playing':'')+'" data-ref="'+ref+'" data-tid="'+esc(tr.id||'')+'" data-a="play-ref" data-ref-play="'+ref+'" role="button" tabindex="0" aria-label="Play '+esc(tr.t)+'">'
 +'<span class="n">'+(isOn&&S.playing.on?ic('pause',14):(idx<9?'0':'')+(idx+1))+'</span>'
 +'<span><span class="tt">'+esc(tr.t)+'</span>'+(showAl?'<span class="ta"> — '+esc(artist(al.a).name)+'</span>':'')+'</span>'
 +'<span class="acts" onclick="event.stopPropagation()">'
 +'<button class="ibtn" style="width:32px;height:32px" data-a="play-ref" data-ref="'+ref+'" aria-label="Play">'+ic(isOn&&S.playing.on?'pause':'play',15)+'</button>'
 +'<button class="ibtn" style="width:32px;height:32px" data-a="like" data-ref="'+ref+'" aria-label="Save">'+ic(liked?'heartF':'heart',15)+'</button>'
 +'<button class="ibtn" style="width:32px;height:32px" data-a="queue-add" data-ref="'+ref+'" aria-label="Queue">'+ic('queue',15)+'</button>'
 +'</span><span class="d">'+tr.d+'</span></div>';}
function railHead(idx,t,act){return '<div class="sec-t"><div><span class="idx">'+idx+'</span><h2>'+t+'</h2></div>'+(act||'')+'</div>';}
function footerHTML(){
 return '<div class="wrap"><div class="f-word">SONORA<em>.</em></div>'
 +'<div class="f-grid"><div><h4>Library</h4><button data-a="nav" data-p="home">Home</button><button data-a="nav" data-p="music">Music</button><button data-a="nav" data-p="library">Your library</button></div></div>'
 +'<div class="f-bot"><span>© 2026 SONORA</span><span>Listen deeper.</span></div></div>';
}
/* PAGES */
function pgHome(){
 var tracks=[];
 ALBUMS.forEach(function(al){(al.tracks||[]).forEach(function(tr,i){tracks.push({al:al,i:i,tr:tr});});});
 var h='<section class="hero"><div class="wrap in">'
 +'<span class="mn"><span class="ac">SONORA · PUBLIC CATALOG</span></span>'
 +'<h1>Listen <em>deeper.</em></h1>'
 +'<p class="sub">A focused music library. Only releases published to the live catalog appear here.</p>'
 +'<div class="ctas"><button class="btn solid" data-a="nav" data-p="music">Browse music</button></div>'
 +'</div></section>';
 h+=filesSectionHTML();
 h+='<section class="sec"><div class="wrap">'+railHead('01','Published releases');
 if(ALBUMS.length){
  h+='<div class="mgrid">'+ALBUMS.map(function(al,i){return albumCard(al,i%3===0?'c3':'c2');}).join('')+'</div>';
 }else{
  h+='<p class="it" style="color:var(--mut);padding:36px 0">'+(window.SONORA_CATALOG_ERROR?'The live catalog is temporarily unavailable. <button class="btn" data-a="catalog-retry" style="margin-top:12px">Retry</button>':(window.SONORA_CATALOG_STATUS==='loading'?'Loading published music…':'No published tracks yet.'))+'</p>';
 }
 h+='</div></section>';
 if(tracks.length){
  h+='<section class="sec" style="padding-top:0"><div class="wrap">'+railHead('02','Available tracks');
  h+=tracks.map(function(x){return trackRow(x.al,x.i,true);}).join('')+'</div></section>';
 }
 return h;
}
function pgMusic(){
 var tracks=[];
 ALBUMS.forEach(function(al){(al.tracks||[]).forEach(function(tr,i){tracks.push({al:al,i:i,tr:tr});});});
 var h='<div class="wrap" style="padding-top:110px"><span class="mn"><span class="ac">SONORA · PUBLIC CATALOG</span></span><h1 class="serif" style="font-size:clamp(36px,5vw,64px);font-weight:400;margin-top:10px">Music.</h1><p class="it" style="max-width:560px">Browse every release and track published to the live catalog.</p>';
 if(ALBUMS.length){
  h+='<div class="mgrid" style="margin-top:34px">'+ALBUMS.map(function(al,i){return albumCard(al,i%3===0?'c3':'c2');}).join('')+'</div>';
  if(tracks.length){
   h+='<section class="sec" style="padding-top:24px"><div class="wrap">'+railHead('01','Available tracks')+tracks.map(function(x){return trackRow(x.al,x.i,true);}).join('')+'</div></section>';
  }
 }else{
  h+='<p class="it" style="color:var(--mut);padding:36px 0">'+(window.SONORA_CATALOG_ERROR?'The live catalog is temporarily unavailable. <button class="btn" data-a="catalog-retry" style="margin-top:12px">Retry</button>':(window.SONORA_CATALOG_STATUS==='loading'?'Loading published music…':'No published tracks yet.'))+'</p>';
 }
 h+='</div>';
 h+=filesSectionHTML();
 return h;
}
function pgAlbum(id){
 var al=album(id);
 if(!al||!al.tracks||!al.tracks.length)return '<div class="wrap" style="padding-top:120px"><h1>Release unavailable</h1><p class="it">This release is not in the live catalog.</p><button class="btn" data-a="nav" data-p="music">Back to music</button></div>';
 var a=artist(al.a);
 var total=al.tracks.reduce(function(sum,tr){return sum+durS(tr.d);},0);
 var h='<div class="wrap"><div class="al-hero"><div class="art" data-rv><img src="'+coverFor(al,al.tracks[0])+'" alt="'+esc(al.t)+' artwork"></div>'
 +'<div data-rv style="--d:.1s"><span class="mn"><span class="ac">PUBLISHED RELEASE</span> — '+(al.y||'')+'</span><h1 style="margin-top:14px">'+esc(al.t)+'</h1><div class="by">'+esc(a.name)+'</div>'
 +'<div class="chips" style="margin:22px 0"><span class="chip">'+esc(al.g||'')+'</span><span class="chip">'+al.tracks.length+' tracks</span><span class="chip">'+fmt(total)+'</span></div>'
 +'<div style="display:flex;gap:12px;margin-top:28px;flex-wrap:wrap"><button class="btn solid" data-a="play-album" data-id="'+al.id+'">'+ic('play',14)+' Play release</button><button class="btn" data-a="save-album" data-id="'+al.id+'">Save</button></div></div></div></div>';
 h+='<section class="sec" style="padding-top:20px"><div class="wrap"><div class="mn" style="margin-bottom:14px">TRACKLIST</div>'+al.tracks.map(function(tr,i){return trackRow(al,i,false);}).join('')+'</div></section>';
 return h;
}

function pgLibrary(){
 var tab=S.libTab||'liked';
 var h='<div class="wrap" style="padding-top:110px"><span class="mn"><span class="ac">YOUR LIBRARY</span></span><h1 class="serif" style="font-size:clamp(36px,5vw,64px);font-weight:400;margin-top:10px">Your library.</h1></div>';
 h+='<section class="sec" style="padding-top:26px"><div class="wrap"><div class="chips" style="margin-bottom:34px"><button class="chip '+(tab==='liked'?'on':'')+'" data-a="libtab" data-v="liked">Liked tracks</button><button class="chip '+(tab==='albums'?'on':'')+'" data-a="libtab" data-v="albums">Saved releases</button><button class="chip '+(tab==='hist'?'on':'')+'" data-a="libtab" data-v="hist">History</button><button class="chip '+(tab==='files'?'on':'')+'" data-a="libtab" data-v="files">Files &amp; imports</button></div>';
 if(tab==='files'){
  h+=filesSectionHTML(false);
 }else if(tab==='liked'){
  var liked=Object.keys(S.likes||{}).filter(function(k){return S.likes[k]&&!!trackRef(k).id;});
  h+=liked.length?liked.map(function(ref){var tr=trackRef(ref);return trackRow(tr.al,tr.i,true);}).join(''):'<p class="it" style="color:var(--mut);padding:36px 0">No liked tracks yet.</p>';
 }else if(tab==='albums'){
  var saved=Object.keys(S.savedAlb||{}).filter(function(k){return S.savedAlb[k]&&ALBUMS.some(function(al){return al.id===k;});});
  h+=saved.length?'<div class="mgrid">'+saved.map(function(id,i){return albumCard(album(id),i%2?'c2':'c3');}).join('')+'</div>':'<p class="it" style="color:var(--mut);padding:36px 0">No saved releases yet.</p>';
 }else{
  h+=(S.hist||[]).filter(function(ref){return !!trackRef(ref).id;}).map(function(ref){var tr=trackRef(ref);return trackRow(tr.al,tr.i,true);}).join('')||'<p class="it" style="color:var(--mut);padding:36px 0">Your listening history is empty.</p>';
 }
 h+='</div></section>';
 return h;
}
var PAGES={home:pgHome,music:pgMusic,album:pgAlbum,library:pgLibrary};
function nav(p,param){S.page=p;S.param=param||null;closeSearch();render();}
function render(){
 renderNav();renderMnav();
 var fn=PAGES[S.page]||pgHome;
 $('#view').innerHTML='<div style="animation:fadeUp .4s ease">'+fn(S.param)+'</div>';
 $('#foot').innerHTML=footerHTML();
 bindReveal();mountBars();syncPlayingRows();
 window.scrollTo(0,0);
}
function renderNav(){
 var links=[['music','Music']];
 $('#nav').innerHTML='<button class="brand" data-a="nav" data-p="home"><i></i>SONORA</button><nav class="nav-c">'+links.map(function(l){return '<button class="'+(S.page===l[0]?'on':'')+'" data-a="nav" data-p="'+l[0]+'">'+l[1]+'</button>';}).join('')+'</nav><div class="nav-r"><button class="ib" data-a="search" aria-label="Search">'+ic('search',17)+'</button><button class="txt" data-a="nav" data-p="library">Library</button></div>';
}
function renderMnav(){
 $('#mnav').innerHTML=[['home','home','Home'],['search','search','Search'],['library','lib','Library']].map(function(x){return '<button class="'+(S.page===x[0]?'on':'')+'" data-a="'+(x[0]==='search'?'search':'nav')+'" data-p="'+x[0]+'">'+ic(x[1],18)+x[2]+'</button>';}).join('');
}
var io=null;
function bindReveal(){
 var els=$$('[data-rv]:not(.in)');
 if(RM||!('IntersectionObserver' in window)){els.forEach(function(e){e.classList.add('in');});return;}
 if(!io)io=new IntersectionObserver(function(es){es.forEach(function(en){if(en.isIntersecting){en.target.classList.add('in');io.unobserve(en.target);}});},{threshold:.1});
 els.forEach(function(e){io.observe(e);});
}
function mountBars(){$$('.bar-row .b i[data-w]').forEach(function(el){setTimeout(function(){el.style.width=el.getAttribute('data-w')+'%';},120);});}
addEventListener('scroll',function(){
 $('#nav').classList.toggle('scrolled',scrollY>30);
 var doc=document.documentElement;
 $('#pbar i').style.transform='scaleX('+(scrollY/Math.max(1,doc.scrollHeight-innerHeight))+')';
 var hb=$('#heroBg');if(hb&&!RM)hb.style.transform='translateY('+(scrollY*0.18)+'px)';
},{passive:true});
/* MINI */
function renderMini(){
 var nt=nowTrack();var m=$('#mini');
 if(!nt){m.classList.remove('on');return;}
 var a=artist(nt.al.a);
 m.classList.add('on');
 m.innerHTML='<div class="bar" id="miniProg" title="Seek"><i id="miniBar" style="width:'+(S.playing.t/durS(nt.d)*100)+'%"></i></div><div class="in">'
 +'<div class="art" data-a="player-open"><img src="'+coverFor(nt.al,nt)+'" alt=""></div>'
 +'<div class="inf" data-a="player-open"><div class="tt">'+esc(nt.t)+'</div><div class="ta">'+esc(a.name)+'</div></div>'
 +'<div class="c"><button class="ibtn xtra" style="border:none" data-a="like" data-ref="'+S.playing.al+':'+S.playing.i+'" aria-label="Save">'+ic(S.likes[S.playing.al+':'+S.playing.i]?'heartF':'heart',18)+'</button>'
 +'<button class="ibtn xtra" data-a="mute" aria-label="Mute" style="border:none;opacity:'+(S.muted?1:0.7)+'">'+(S.muted?'🔇':'🔊')+'</button>'
 +'<button class="ibtn" data-a="prev" aria-label="Previous" style="border:none">'+ic('prev',18)+'</button>'
 +'<button class="ibtn fill" data-a="toggle" aria-label="Play/Pause">'+ic(S.playing.on?'pause':'play',18)+'</button>'
 +'<button class="ibtn" data-a="next" aria-label="Next" style="border:none">'+ic('next',18)+'</button>'
 +'<button class="ibtn xtra" data-a="shuffle" aria-label="Shuffle" style="border:none;color:'+(S.shuffle?'var(--acc)':'inherit')+'">⇄</button>'
 +'<button class="ibtn xtra" data-a="player-open" aria-label="Expand" style="border:none">'+ic('up',18)+'</button></div></div>';
 setTimeout(function(){bindSeekBars();bindVolTrack();},40);
}
/* FULL PLAYER */
var waveRaf=0;
// seek bars rebound after mini/player paint

function renderPlayerIfOpen(){if($('#player').classList.contains('open'))openPlayer();}
function openPlayer(){
 var nt=nowTrack();if(!nt)return;
 var a=artist(nt.al.a);var P=$('#player');
 P.classList.add('open');P.classList.toggle('playing',S.playing.on);
 var tabs=['queue','local'];
 P.innerHTML='<div class="pbg"><img src="'+coverFor(nt.al,nt)+'" alt=""></div><div class="pin">'
 +'<div class="top"><button class="ibtn" style="border:none" data-a="player-close" aria-label="Close">'+ic('down',20)+'</button><span class="mn">'+'NOW PLAYING'+' — '+esc(nt.al.t).toUpperCase()+'</span><button class="ibtn '+(S.ambient?'fill':'')+'" style="'+(S.ambient?'':'border:none')+'" data-a="ambient" aria-label="Ambient mode">'+ic('glow',18)+'</button><button class="ibtn" id="eqBtn" data-a="eq-toggle" title="Equalizer (E)" aria-label="Equalizer" aria-pressed="'+(window.EQ&&EQ.isOpen&&EQ.isOpen()?'true':'false')+'" style="border:none'+(window.EQ&&EQ.isOpen&&EQ.isOpen()?';color:var(--acc)':'')+'">'+ic('sliders',18)+'</button></div>'
 +'<div class="mid"><div class="art"><img src="'+coverFor(nt.al,nt)+'" alt="'+esc(nt.al.t)+' artwork"></div>'
 +'<div><div class="tt">'+esc(nt.t)+'</div><div class="ta">'+esc(a.name)+'</div></div>'
 +'<div style="width:100%"><canvas id="wave" height="56"></canvas><div class="times"><span id="pCur">'+fmt(Math.floor(S.playing.t||0))+'</span><span id="pDur">'+nt.d+'</span></div><div id="pProg" title="Seek" style="height:4px;background:var(--line);border-radius:3px;margin-top:8px;cursor:pointer"><div id="pBar" style="height:100%;background:var(--acc);width:'+(S.playing.t/durS(nt.d)*100)+'%;border-radius:3px"></div></div></div>'
 +'<div class="ctrl">'
 +'<button class="ibtn" style="border:none;color:'+(S.shuffle?'var(--acc)':'inherit')+'" data-a="shuffle" title="Shuffle (S)">⇄</button>'
 +'<button class="ibtn" style="border:none" data-a="like" data-ref="'+S.playing.al+':'+S.playing.i+'">'+ic(S.likes[S.playing.al+':'+S.playing.i]?'heartF':'heart',20)+'</button>'
 +'<button class="ibtn" style="border:none;width:52px;height:52px" data-a="prev">'+ic('prev',22)+'</button>'
 +'<button class="ibtn fill" style="width:64px;height:64px" data-a="toggle">'+ic(S.playing.on?'pause':'play',24)+'</button>'
 +'<button class="ibtn" style="border:none;width:52px;height:52px" data-a="next">'+ic('next',22)+'</button>'
 +'<button class="ibtn" style="border:none" data-a="queue-add" data-ref="'+S.playing.al+':'+S.playing.i+'">'+ic('queue',20)+'</button>'
 +'<button class="ibtn" style="border:none;color:'+(S.repeat!=='off'?'var(--acc)':'inherit')+'" data-a="repeat" title="Repeat (R)">'+(S.repeat==='one'?'🔂':'🔁')+'</button>'
 +'<button class="ibtn" style="border:none" data-a="mute" title="Mute (M)">'+(S.muted?'🔇':'🔊')+'</button></div>'
 +'<div class="vol-row" style="display:flex;align-items:center;gap:10px;max-width:280px;margin:14px auto 0;width:100%"><button class="ibtn" style="border:none;width:32px;height:32px" data-a="vol-dn" aria-label="Volume down">−</button>'
 +'<div id="volTrack" style="flex:1;height:4px;background:var(--line);border-radius:4px;cursor:pointer;position:relative"><i id="volBar" style="display:block;height:100%;width:'+(S.muted?0:S.volume*100)+'%;background:var(--acc);border-radius:4px"></i></div>'
 +'<button class="ibtn" style="border:none;width:32px;height:32px" data-a="vol-up" aria-label="Volume up">+</button>'
 +'<span class="mn" style="min-width:36px;text-align:right">'+(S.muted?0:Math.round(S.volume*100))+'%</span></div>'
 +'<div class="mn" style="text-align:center;margin-top:10px">SLEEP — <button class="chip" style="padding:4px 10px;font-size:10px" data-a="sleep" data-v="0">OFF</button> <button class="chip" style="padding:4px 10px;font-size:10px" data-a="sleep" data-v="900">15M</button> <button class="chip" style="padding:4px 10px;font-size:10px" data-a="sleep" data-v="3600">1H</button></div></div>'
 +'<div class="tabs">'+tabs.map(function(t){return '<button class="'+(S.ptab===t?'on':'')+'" data-a="ptab" data-v="'+t+'">'+t+'</button>';}).join('')+'</div>'
 +'<div class="tabbody" id="ptabBody">'+ptabHTML()+'</div></div>'
 +'<div id="eqPanel" hidden aria-label="Equalizer panel"></div>';
 if(window.EQ&&EQ.mount)EQ.mount($('#eqPanel'));
 startWave();setTimeout(function(){bindSeekBars();bindVolTrack();},80);
}
function ptabHTML(){
 if(S.ptab==='local'){
  return '<div class="mn" style="margin-bottom:10px">LOCAL FILES — THIS BROWSER ONLY</div>'
   +'<p class="it" style="color:var(--mut);margin-bottom:12px">Files are played locally and are never uploaded.</p>'
   +(window.LocalFiles?LocalFiles.panelHTML():'<p class="it">Local support unavailable.</p>');
 }
 var nt=nowTrack();
 if(!nt)return '<p class="it" style="color:var(--mut)">Nothing playing.</p>';
 var up=nt.al.tracks.slice(S.playing.i+1,S.playing.i+6);
 var h='<div class="mn" style="margin-bottom:10px">UP NEXT — '+esc(nt.al.t).toUpperCase()+'</div>';
 if(!up.length)h+='<p class="it" style="color:var(--mut);margin-bottom:12px">End of release'+(S.repeat==='all'?' — will restart':'')+'.</p>';
 else h+=up.map(function(t,i){var idx=S.playing.i+1+i;var ref=nt.al.id+':'+idx;return '<div class="trow" data-a="play-ref" data-ref="'+ref+'" role="button" tabindex="0"><span class="n">'+(idx+1<10?'0':'')+(idx+1)+'</span><span><span class="tt">'+esc(t.t||'')+'</span></span><span></span><span class="d">'+(t.d||'')+'</span></div>';}).join('');
 if(S.queue.length){h+='<div class="mn" style="margin:14px 0 10px">FROM QUEUE</div>'+S.queue.map(function(r,i){var tr=trackRef(r);return '<div class="trow" data-a="play-ref" data-ref="'+r+'" role="button"><span class="n">'+ic('play',14)+'</span><span><span class="tt">'+esc(tr.t)+'</span></span><span class="acts" style="opacity:1"><button class="ibtn" style="width:30px;height:30px" data-a="queue-rm" data-i="'+i+'" aria-label="Remove" onclick="event.stopPropagation()">'+ic('x',13)+'</button></span><span class="d">'+tr.d+'</span></div>';}).join('');}
 else h+='<p class="it" style="color:var(--mut);margin-top:10px">Queue is empty — add tracks with the queue button.</p>';
 return h;
}
function closePlayer(){$('#player').classList.remove('open');cancelAnimationFrame(waveRaf);waveRaf=0;}
function startWave(){
 cancelAnimationFrame(waveRaf);
 var cv=$('#wave');if(!cv)return;
 var dpr=Math.min(2,devicePixelRatio||1);
 var analyser=null,adata=null,fdata=null,particles=[];
 var frameNo=0;
 function viz(){return (window.EQ&&EQ.getSettings)?EQ.getSettings().visualizer:{mode:'waveform',quality:'medium'};}
 function sizeCanvas(){
   var r0=cv.getBoundingClientRect();if(r0.width<10)return false;
   var w=Math.round(r0.width*dpr),h=Math.round(56*dpr);
   if(cv.width!==w||cv.height!==h){cv.width=w;cv.height=h;}
   return true;
 }
 function draw(now){
  var decision=(window.SonoraDSP&&SonoraDSP.vizFrameDecision)?SonoraDSP.vizFrameDecision({playing:!!S.playing.on,reducedMotion:!!RM,hidden:!!document.hidden,drawn:frameNo>0}):(document.hidden?'stop':(!S.playing.on?'static':'animate'));
  if(!sizeCanvas()){waveRaf=decision==='animate'?requestAnimationFrame(draw):0;return;}
  if(decision==='stop'){waveRaf=0;return;}
  var ctx2=cv.getContext('2d');var w=cv.width/dpr,h=56;
  ctx2.setTransform(dpr,0,0,dpr,0,0);
  ctx2.clearRect(0,0,w,h);
  var nt=nowTrack();var prog=nt?S.playing.t/durS(nt.d):0;
  var acc=getComputedStyle(document.documentElement).getPropertyValue('--acc').trim()||'#D9A441';
  var v=viz();
  /* Static: one frame, no loop. The last animated frame stays on
     the canvas when playback pauses after at least one frame. */
  if(decision==='static'){drawStatic(ctx2,w,h,acc);waveRaf=0;return;}
  if(!analyser&&window.EQ&&EQ.analyser&&audioEl!==directEl){try{analyser=EQ.analyser;adata=new Uint8Array(analyser.frequencyBinCount);fdata=new Uint8Array(analyser.frequencyBinCount);}catch(e){analyser=null;}}
  /* Direct imports bypass the graph (no CORS headers): the analyser is
     bound to the graph element and would read stale zeros, so the
     draw functions fall back to synthetic motion when analyser is null. */
  frameNo++;
  var skip=(v.quality==='low'&&frameNo%2===0);
  if(!skip){
    if(v.mode==='spectrum')drawSpectrum(ctx2,w,h,acc);
    else if(v.mode==='radial')drawRadial(ctx2,w,h,acc,now);
    else if(v.mode==='particles')drawParticles(ctx2,w,h,acc,now);
    else drawWaveform(ctx2,w,h,acc,prog,now);
    if(window.EQ&&EQ.paintMeters&&frameNo%6===0)EQ.paintMeters();
  }
  waveRaf=requestAnimationFrame(draw);
 }
 function drawStatic(ctx2,w,h,acc){
  ctx2.strokeStyle='rgba(242,238,230,.18)';ctx2.lineWidth=1.4;ctx2.beginPath();
  for(var x=0;x<=w;x+=3){var y=h/2+Math.sin(x/w*9)*0.3*h*0.36;if(x===0)ctx2.moveTo(x,y);else ctx2.lineTo(x,y);}
  ctx2.stroke();
 }
 function drawWaveform(ctx2,w,h,acc,prog,now){
  ctx2.lineWidth=1.4;
  function path(){
    ctx2.beginPath();
    if(analyser&&adata){
      analyser.getByteTimeDomainData(adata);var n=adata.length;
      for(var xa=0;xa<=w;xa+=3){var vv=(adata[Math.min(n-1,Math.floor(xa/w*n))]-128)/128;var ya=h/2+vv*(h*0.46);if(xa===0)ctx2.moveTo(xa,ya);else ctx2.lineTo(xa,ya);}
      return;
    }
    for(var x=0;x<=w;x+=3){var pp=x/w;var amp=(Math.sin(pp*9+(S.playing.on?now/900:0))*0.5+Math.sin(pp*23-(S.playing.on?now/1400:0))*0.3+Math.sin(pp*47)*0.2);var env=0.35+0.65*Math.sin(pp*Math.PI);var y=h/2+amp*env*(h*0.36)*(S.playing.on?1:0.5);if(x===0)ctx2.moveTo(x,y);else ctx2.lineTo(x,y);}
  }
  path();ctx2.strokeStyle='rgba(242,238,230,.18)';ctx2.stroke();
  ctx2.save();ctx2.beginPath();ctx2.rect(0,0,w*prog,h);ctx2.clip();path();ctx2.strokeStyle=acc;ctx2.stroke();ctx2.restore();
 }
 function drawSpectrum(ctx2,w,h,acc){
  var bars=viz().quality==='high'?96:(viz().quality==='low'?32:64);
  var bw=w/bars;
  if(analyser&&fdata){
    analyser.getByteFrequencyData(fdata);var n=fdata.length;
    for(var i=0;i<bars;i++){var val=fdata[Math.floor(i/bars*n)]/255;var bh=Math.max(2,val*h*0.92);ctx2.fillStyle=i/bars<prog?'#D9A441':'rgba(242,238,230,.28)';ctx2.fillRect(i*bw+1,h-bh,bw-2,bh);}
  }else{
    for(var j=0;j<bars;j++){var bh2=(0.25+0.5*Math.abs(Math.sin(j*0.7)))*(S.playing.on?1:0.4)*h*0.7;ctx2.fillStyle='rgba(242,238,230,.28)';ctx2.fillRect(j*bw+1,h-bh2,bw-2,bh2);}
  }
 }
 function drawRadial(ctx2,w,h,acc,now){
  var cx=w/2,cy=h/2,R=Math.min(w,h)/2-4,bars=viz().quality==='high'?72:(viz().quality==='low'?24:48);
  if(analyser&&fdata)analyser.getByteFrequencyData(fdata);
  ctx2.save();ctx2.translate(cx,cy);
  for(var i=0;i<bars;i++){
    var ang=(i/bars)*Math.PI*2;var val=0.3;
    if(analyser&&fdata){val=fdata[Math.floor(i/bars*fdata.length)]/255;}
    else val=0.3+0.3*Math.sin(now/500+i);
    var len=4+val*(R*0.7);
    ctx2.strokeStyle=i/bars<prog?acc:'rgba(242,238,230,.35)';ctx2.lineWidth=2;
    ctx2.beginPath();ctx2.moveTo(Math.cos(ang)*(R-len),Math.sin(ang)*(R-len));ctx2.lineTo(Math.cos(ang)*R,Math.sin(ang)*R);ctx2.stroke();
  }
  ctx2.restore();
 }
 function drawParticles(ctx2,w,h,acc,now){
  var energy=0.3;
  if(analyser&&fdata){analyser.getByteFrequencyData(fdata);var sum=0;for(var i=0;i<fdata.length;i++)sum+=fdata[i];energy=sum/fdata.length/255;}
  var target=viz().quality==='high'?90:(viz().quality==='low'?25:50);
  while(particles.length<target)particles.push({x:Math.random()*w,y:Math.random()*h,vx:(Math.random()-0.5)*0.6,vy:-0.2-Math.random()*0.5,r:1+Math.random()*2.2});
  if(particles.length>target)particles.length=target;
  for(var j=0;j<particles.length;j++){var pt=particles[j];pt.x+=pt.vx;pt.y+=pt.vy*(0.4+energy);if(pt.y<0){pt.y=h;pt.x=Math.random()*w;}if(pt.x<0)pt.x=w;if(pt.x>w)pt.x=0;
    ctx2.fillStyle='rgba(217,164,65,'+(0.25+energy*0.6)+')';ctx2.beginPath();ctx2.arc(pt.x,pt.y,pt.r*(0.6+energy),0,Math.PI*2);ctx2.fill();}
 }
 waveRaf=requestAnimationFrame(draw);
}
document.addEventListener('visibilitychange',function(){
  if(!document.hidden&&S.playing.on&&$('#player').classList.contains('open')&&!waveRaf)startWave();
});
/* Play/pause listeners (wave start/stop) live in the shared audio-event
   set bound by bindAudioEvents(), so they follow the active element. */
/* SEARCH */
function openSearch(){
 var ov=$('#searchOv');ov.classList.add('open');
 ov.innerHTML='<div class="in"><div style="display:flex;justify-content:space-between;align-items:center"><span class="mn"><span class="ac">SEARCH</span> — ⌘K</span><button class="ibtn" data-a="search-close" aria-label="Close">'+ic('x',18)+'</button></div><input id="sIn" placeholder="Search albums and tracks…" autocomplete="off"><div id="sBody"></div></div>';
 setTimeout(function(){$('#sIn').focus();},80);
 sRender('');
 $('#sIn').addEventListener('input',function(e){sRender(e.target.value);});
}
function closeSearch(){$('#searchOv').classList.remove('open');}
function sRender(q){
 q=(q||'').toLowerCase();
 var B=$('#sBody');if(!B)return;
 if(!q){
  B.innerHTML='<p class="it" style="color:var(--mut);padding:24px 0">Search published artists, albums and tracks.</p>';
  return;
 }
 var res={Albums:[],Tracks:[]};
 ALBUMS.forEach(function(al){if((al.t+al.g).toLowerCase().indexOf(q)>-1)res.Albums.push({t:al.t,s:artist(al.a).name,img:al.img,go:function(){nav('album',al.id);}});
  al.tracks.forEach(function(tr,i){if((tr.t||'').toLowerCase().indexOf(q)>-1)res.Tracks.push({t:tr.t,s:artist(al.a).name+' — '+al.t,img:al.img,go:function(){play(al.id,i);}});});});

 var top=res.Albums[0]||res.Tracks[0];
 var h=top?'<div class="sres-g">Top result</div><button class="sres-i" data-a="s-top" style="border:1px solid var(--line2);border-radius:14px;padding:16px"><img src="'+top.img+'" style="width:64px;height:64px"><span><span class="t" style="font-size:18px">'+esc(top.t)+'</span><span class="s">'+esc(top.s)+'</span></span><span style="margin-left:auto" class="ibtn fill">'+ic('play',16)+'</span></button>':'';
 Object.keys(res).forEach(function(g){if(res[g].length){h+='<div class="sres-g">'+g+'</div>'+res[g].slice(0,4).map(function(r,i){return '<button class="sres-i" data-a="s-go" data-g="'+g+'" data-i="'+i+'"><img src="'+r.img+'"><span><span class="t">'+esc(r.t)+'</span><span class="s">'+esc(r.s)+'</span></span></button>';}).join('');}});
 window._sres=res;
 B.innerHTML=h||'<p class="it" style="color:var(--mut);padding:30px 0">Nothing found for “'+esc(q)+'”.</p>';
}
/* MODAL */
function openModal(html){$('#modal').classList.add('open');$('#modal').innerHTML='<div class="box">'+html+'</div>';}
function closeModal(){$('#modal').classList.remove('open');}
/* INTRO */
(function(){
 if(RM)return;
 var w='SONORA';var el=$('#introW');
 el.innerHTML=w.split('').map(function(c,i){return '<span style="animation-delay:'+(i*0.06)+'s">'+c+'</span>';}).join('');
 var go=function(){$('#intro').classList.add('gone');};
 $('#intro').addEventListener('click',go);
 setTimeout(go,2100);
})();
document.addEventListener('click',function(e){
 var t=e.target.closest('[data-a]');
 if(!t)return;
 var a=t.getAttribute('data-a');
 switch(a){
  case 'nav':nav(t.getAttribute('data-p'),t.getAttribute('data-id'));break;
  case 'album':nav('album',t.getAttribute('data-id'));break;
  case 'play-album':play(t.getAttribute('data-id'),0);toast('Playing — '+album(t.getAttribute('data-id')).t);break;
  case 'play-ref':{
    var r=t.getAttribute('data-ref')||t.getAttribute('data-ref-play')||(t.closest('[data-ref]')&&t.closest('[data-ref]').getAttribute('data-ref'));
    if(!r)break;
    if(S.playing.al+':'+S.playing.i===r){togglePlay();}
    else playRef(r);
    break;}
  case 'toggle':togglePlay();break;
  case 'next':nextTrack();break;
  case 'prev':prevTrack();break;
  case 'player-open':openPlayer();break;
  case 'player-close':closePlayer();break;
  case 'ambient':S.ambient=!S.ambient;saveState();renderPlayerIfOpen();toast(S.ambient?'Ambient mode on':'Ambient mode off');break;
  case 'sleep':S.sleep=+t.getAttribute('data-v');toast(S.sleep?'Sleep timer set':'Sleep timer off');break;
  case 'ptab':S.ptab=t.getAttribute('data-v');$('#ptabBody').innerHTML=ptabHTML();$$('#player .tabs button').forEach(function(b){b.classList.toggle('on',b.getAttribute('data-v')===S.ptab);});saveState();break;
  case 'like':var ref=t.getAttribute('data-ref');S.likes[ref]=!S.likes[ref];savePersist();toast(S.likes[ref]?'Saved to liked tracks':'Removed from liked tracks');renderMini();renderPlayerIfOpen();syncHearts(ref);if(S.page==='library')render();break;
  case 'queue-add':S.queue.push(t.getAttribute('data-ref'));toast('Added to queue');break;
  case 'queue-rm':S.queue.splice(+t.getAttribute('data-i'),1);$('#ptabBody').innerHTML=ptabHTML();toast('Removed from queue');break;
  case 'save-album':{
    var aid=t.getAttribute('data-id')||S.param||(S.playing&&S.playing.al);
    if(!aid){toast('Nothing to save');break;}
    S.savedAlb=S.savedAlb||{};
    S.savedAlb[aid]=!S.savedAlb[aid];
    savePersist();
    toast(S.savedAlb[aid]?'Album saved to library':'Removed from library');
    break;}
  case 'search':openSearch();break;
  case 'search-close':closeSearch();break;
  case 's-go':var g=t.getAttribute('data-g'),i=+t.getAttribute('data-i');closeSearch();window._sres[g][i].go();break;
  case 's-top':var top=(window._sres.Albums[0]||window._sres.Tracks[0]);closeSearch();if(top)top.go();break;
  case 'libtab':S.libTab=t.getAttribute('data-v');saveState();render();break;
  case 'mute':toggleMute();break;
  case 'vol-up':setVolume(S.volume+0.1);toast('Volume '+Math.round(S.volume*100)+'%');break;
  case 'vol-dn':setVolume(S.volume-0.1);toast('Volume '+Math.round(S.volume*100)+'%');break;
  case 'shuffle':toggleShuffle();break;
  case 'repeat':cycleRepeat();break;
  case 'shortcuts':shortcutsHelp();break;
  case 'eq-toggle':
    if(window.EQ&&EQ.toggle)EQ.toggle();
    (function(){var eb=$('#eqBtn');if(eb)eb.setAttribute('aria-pressed',(window.EQ&&EQ.isOpen&&EQ.isOpen())?'true':'false');
      if(eb)eb.style.color=(window.EQ&&EQ.isOpen&&EQ.isOpen())?'var(--acc)':'';})();
    break;
  case 'local-play':playLocal(+t.getAttribute('data-i'));break;
  case 'local-remove':removeLocal(+t.getAttribute('data-i'));break;
  case 'local-clear':clearLocal();toast('Local list cleared');break;
  case 'catalog-retry':retryCatalog();break;
  case 'import-play':playImport(+t.getAttribute('data-i'));break;
  case 'import-remove':removeImport(+t.getAttribute('data-i'));break;
  case 'import-clear':clearImports();toast('Imported list cleared');break;
  case 'reset-app':
    if(confirm('Reset SONORA? This clears likes, library, history, EQ presets and player state.')){clearState();location.reload();}
    break;
  case 'like-current':likeCurrent();break;
  case 'toast':toast(t.getAttribute('data-msg'));break;
 }
});
function syncHearts(ref){$$('[data-a="like"][data-ref="'+ref+'"]').forEach(function(b){b.innerHTML=ic(S.likes[ref]?'heartF':'heart',b.closest('#player')?20:15);});}
document.addEventListener('keydown',function(e){
 if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==='k'){e.preventDefault();openSearch();return;}
 if(e.key==='Escape'){closeSearch();closeModal();closePlayer();return;}
 var tag=(document.activeElement&&document.activeElement.tagName)||'';
 if(/INPUT|TEXTAREA|SELECT/.test(tag))return;
 // Focused track row
 if((e.key==='Enter')&&document.activeElement&&document.activeElement.classList.contains('trow')){
  e.preventDefault();var ref=document.activeElement.getAttribute('data-ref');if(ref){if(S.playing.al+':'+S.playing.i===ref)togglePlay();else playRef(ref);}return;}
 var key=e.key;var code=e.code;
 // Play / pause
 if(code==='Space'||key==='k'||key==='K'){
  if($('#searchOv')&&$('#searchOv').classList.contains('open'))return;
  e.preventDefault();togglePlay();return;
 }
 // Seek
 if(key==='ArrowRight'){e.preventDefault();seek(e.shiftKey?30:10);return;}
 if(key==='ArrowLeft'){e.preventDefault();seek(e.shiftKey?-30:-10);return;}
 // Volume
 if(key==='ArrowUp'){e.preventDefault();setVolume((S.muted?0:S.volume)+0.05);if(S.muted){S.muted=false;audioEl.volume=S.volume;saveState();}toast('Volume '+Math.round(S.volume*100)+'%');return;}
 if(key==='ArrowDown'){e.preventDefault();setVolume((S.muted?0:S.volume)-0.05);toast('Volume '+Math.round(S.volume*100)+'%');return;}
 if(key==='m'||key==='M'){e.preventDefault();toggleMute();return;}
 // Next / prev
 if(key==='n'||key==='N'||(code==='MediaTrackNext')){e.preventDefault();nextTrack(false);return;}
 if(key==='p'||key==='P'||(code==='MediaTrackPrevious')){e.preventDefault();prevTrack();return;}
 if(code==='MediaPlayPause'){e.preventDefault();togglePlay();return;}
 // Like / shuffle / repeat
 if(key==='l'||key==='L'){e.preventDefault();likeCurrent();return;}
 if(key==='s'||key==='S'){e.preventDefault();toggleShuffle();return;}
 if(key==='r'||key==='R'){e.preventDefault();cycleRepeat();return;}
 // EQ panel / bypass
 if(key==='e'||key==='E'){
  if(!window.EQ)return;
  e.preventDefault();
  if(e.shiftKey){EQ.setEnabled(!EQ.enabled);saveState();toast('EQ '+(EQ.enabled?'enabled':'bypassed'));}
  else EQ.toggle();
  return;
 }
 // Full player
 if(key==='f'||key==='F'){e.preventDefault();if($('#player').classList.contains('open'))closePlayer();else openPlayer();return;}
 // Help
 if(key==='?'||(e.shiftKey&&key==='/')){e.preventDefault();shortcutsHelp();return;}
 // Jump 0-9 → 0%..90%
 if(key>='0'&&key<='9'){e.preventDefault();seekToRatio(parseInt(key,10)/10);return;}
});
$('#modal').addEventListener('click',function(e){if(e.target.id==='modal')closeModal();});
/* EQ needs an AudioContext — browsers only allow one inside a user gesture */
(function(){
 var evs=['pointerdown','keydown','touchend'];
 function eqBoot(){
  try{if(window.EQ&&EQ.init)EQ.init(audioEl);}catch(e){}
  for(var i=0;i<evs.length;i++)document.removeEventListener(evs[i],eqBoot);
 }
 for(var i=0;i<evs.length;i++)document.addEventListener(evs[i],eqBoot,{once:true});
})();
if(window.EQ){EQ.onChange=function(){saveState();};}
/* Local file drag & drop on the full player and the Audio Studio panel. */
document.addEventListener('dragover',function(e){
  if(e.dataTransfer&&e.dataTransfer.types&&Array.prototype.indexOf.call(e.dataTransfer.types,'Files')>=0){
    var pl=$('#player');var eqp=document.getElementById('eqPanel');
    if(pl&&pl.classList.contains('open')){e.preventDefault();if(eqp)eqp.classList.add('local-drop');}
  }
});
document.addEventListener('drop',function(e){
  var pl=$('#player');
  if(!pl||!pl.classList.contains('open'))return;
  if(!e.dataTransfer||!e.dataTransfer.files||!e.dataTransfer.files.length)return;
  e.preventDefault();
  addLocalFiles(e.dataTransfer.files);
});
document.addEventListener('submit',function(e){
  var form=e.target&&e.target.closest?e.target.closest('[data-import-form]'):null;
  if(!form)return;
  e.preventDefault();
  handleImportSubmit(form);
});
document.addEventListener('change',function(e){
  /* class-based: the file input appears in every files section instance */
  if(e.target&&e.target.classList&&e.target.classList.contains('localFileInput')&&e.target.files)addLocalFiles(e.target.files);
});
loadManifest();
render();
if(window.SONORA_BOOT.firstRenderMs===null)window.SONORA_BOOT.firstRenderMs=Math.round(((typeof performance!=='undefined'&&performance.now)?performance.now():Date.now())-BOOT_T0);
renderMini(); /* show restored (paused) track from sonora-state-v2 */
