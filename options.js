'use strict';
(function(){
 var ExportCore=self.BGDQSExport;
 var USERNAME_RE=/^[A-Za-z0-9_-]{1,32}$/;
 function $(id){return document.getElementById(id);}
 var els={version:$('ext-version'),choiceLocal:$('choice-local'),choiceSync:$('choice-sync'),showOthers:$('show-others'),shareRatings:$('share-ratings'),shareRow:$('share-row'),verboseDebug:$('verbose-debug'),statusConnected:$('status-connected'),statusSynced:$('status-synced'),attention:$('attention'),copyDebug:$('copy-debug'),copyDebugRow:$('copy-debug-row'),debugResult:$('debug-result'),statusUser:$('status-user'),statusPull:$('status-pull'),statusError:$('status-error'),statusQueue:$('status-queue'),keyStorageWarning:$('key-storage-warning'),username:$('username-input'),startChallenge:$('start-challenge'),connectCard:$('connect-card'),setupSteps:$('setup-steps'),setupHint:$('setup-hint'),challengeBox:$('challenge-box'),challengeCodeLine:$('challenge-code-line'),challengeTokenDisplay:$('challenge-token-display'),challengeExpiry:$('challenge-expiry'),challengeToken:$('challenge-token'),verifyChallenge:$('verify-challenge'),connectResult:$('connect-result'),settingsResult:$('settings-result'),deviceList:$('device-list'),computerNameResult:$('computer-name-result'),disconnect:$('disconnect'),refreshStatus:$('refresh-status'),syncActions:$('sync-actions'),syncResult:$('sync-result'),exportButton:$('export-button'),exportConfirm:$('export-confirm'),importInput:$('import-input'),backupResult:$('backup-result'),accountList:$('account-list'),accountResult:$('account-result'),deleteAllLocal:$('delete-all-local'),deleteAllAccounts:$('delete-all-accounts'),deleteCloud:$('delete-cloud'),claimBox:$('claim-box'),claimCheckbox:$('claim-new-account'),claimConfirm:$('claim-confirm'),exportAccounts:$('export-accounts'),exportAccountsRows:$('export-accounts-rows'),exportPickHint:$('export-pick-hint'),importAccounts:$('import-accounts'),importAccountsRows:$('import-accounts-rows'),importPickHint:$('import-pick-hint'),importConfirm:$('import-confirm'),busyStatus:$('busy-status')};
 var state={settings:{storageMode:'local',showOthers:true,shareEnabled:true,verboseDebug:false},status:null,connected:false,cloudDeleted:false};
 var settingsGen=0,statusGen=0,importGen=0,exportScopesGen=0,busyStatusGen=0,verifyInFlight=false,verifyDone=null,lastAdoptedToken='',staleNoticeToken='',pendingImport=null,pendingClaimToken=null,exportScopesCache=[],deviceListSignature=null,accountListSignature=null,lastServerDevices=null;
 function send(m){return new Promise(function(r){if(typeof chrome==='undefined'||!chrome.runtime||!chrome.runtime.sendMessage){r({ok:false,error:'Extension runtime unavailable. Open this page from the installed extension.'});return;}try{chrome.runtime.sendMessage(m,function(resp){var le=chrome.runtime.lastError;if(le){r({ok:false,error:le.message||String(le)});return;}if(!resp||typeof resp!=='object'){r({ok:false,error:'No response from the extension service worker.'});return;}r(resp);});}catch(e){r({ok:false,error:e.message||String(e)});}});}
 function showResult(el,ok,msg){if(!el)return;el.textContent=msg;el.classList.remove('hidden','ok','error');el.classList.add(ok?'ok':'error');}
 function hide(el){if(!el)return;el.textContent='';el.classList.remove('hidden','ok','error');}
 function announceBusy(text){var gen=++busyStatusGen;if(els.busyStatus)els.busyStatus.textContent=text;return function(){if(gen===busyStatusGen&&els.busyStatus)els.busyStatus.textContent='';};}
 function isBusy(b){return !!b&&b.getAttribute('aria-disabled')==='true';}
 function setBusy(b,label,announcement){if(!b||isBusy(b))return function(){};var o=b.textContent;var width=b.offsetWidth;var clearAnnouncement=announceBusy(announcement||label||'Working.');if(width>0)b.style.minWidth=width+'px';b.setAttribute('aria-disabled','true');b.setAttribute('aria-busy','true');if(label)b.textContent=label;return function(){b.setAttribute('aria-disabled','false');b.setAttribute('aria-busy','false');b.textContent=o;b.style.minWidth='';clearAnnouncement();};}
 function friendly(e,r,o){var c=self.BGDQSErrors;return c?c.friendly(e,r,o):null;}
 function explainError(e){var c=self.BGDQSErrors;return c?c.explainError(e):null;}
 function codeText(code,fb){var c=self.BGDQSErrors;if(c)return c.codeText(code,fb);return 'Something went wrong. Check the troubleshooting log for details.';}
 function plainError(e,fb,flow,retryAfterSeconds){var f=friendly(e,retryAfterSeconds);if(flow&&f)return f;var ex=explainError(e);if(ex)return ex[1]?ex[0]+' '+ex[1]:ex[0];if(f)return f;return fb||'Something went wrong. Check the troubleshooting log for details.';}
 function attentionShow(text){var el=els.attention;if(!el)return;el.textContent=text||'';}
 function formatTime(v){if(typeof v!=='number'||!Number.isFinite(v)||v<=0)return 'Never';try{return new Date(v).toLocaleString();}catch(e){return String(v);}}
 function timeAgo(ts){if(typeof ts!=='number'||!ts)return 'never';var s=Math.max(0,Math.floor((Date.now()-ts)/1000));if(s<60)return 'just now';var m=Math.floor(s/60);if(m<60)return m+(m===1?' minute ago':' minutes ago');var h=Math.floor(m/60);if(h<24)return h+(h===1?' hour ago':' hours ago');var d=Math.floor(h/24);return d+(d===1?' day ago':' days ago');}
 function manifestVersion(){try{return chrome.runtime.getManifest().version;}catch(e){return 'unknown';}}
 function boundUsername(){var s=state.status||{};return s.boundUser||s.username||(s.device&&s.device.username)||null;}
 function sameAccount(a,b){return !!a&&!!b&&String(a).toLowerCase()===String(b).toLowerCase();}
 function isSelfEntry(entry,self){if(!self)return false;var active=(state.status&&state.status.activeAccount)||null;return sameAccount(entry.name,self)||sameAccount(entry.account,self)||sameAccount(entry.sid,self)||Boolean(active&&entry.account===active);}
 function resolveUsername(account){var st=state.status||{};var devs=Array.isArray(st.devices)?st.devices:[];for(var i=0;i<devs.length;i++){var d=devs[i]||{};if(d.account===account&&typeof d.username==='string'&&d.username)return d.username;}var scopes=Array.isArray(st.scopes)?st.scopes:[];for(var j=0;j<scopes.length;j++){var s=scopes[j]||{};if((s.sid||s.account)===account){var u=s.username||s.usernameHint;if(u)return u;}}return null;}
 function scopeUsername(account){var u=resolveUsername(account);if(u)return u;if(!account)return '';try{return decodeURIComponent(account);}catch(_){return account;}}
 function deviceUsername(d){if(!d)return '';if(typeof d.username==='string'&&d.username)return d.username;if(d.computerName===undefined&&d.lastSeenAt===undefined&&typeof d.name==='string'&&d.name)return d.name;return resolveUsername(d.account)||'';}
 function deviceComputerName(d){if(!d)return '';if(typeof d.computerName==='string')return d.computerName;if(typeof d.name==='string'&&d.name&&d.name!==deviceUsername(d))return d.name;return '';}
 function serverLookupErrorText(entry){var text=String(entry||'');var i=text.lastIndexOf(': ');var code=i>=0?text.slice(i+2):text;return codeText(code,'That account could not be checked.');}
 var WATCHED_STORAGE_KEYS=['bgd_qs2_settings','bgd_qs2_pending_challenge','bgd_qs2_active_account','bgd_qs2_active_scope','bgd_qs2_session'];
 function isWatchedStorageKey(key){if(WATCHED_STORAGE_KEYS.indexOf(key)>=0)return true;return key.indexOf('bgd_qs2_dev_')===0;}
 function hasWatchedStorageChange(changes){var keys=Object.keys(changes||{});for(var i=0;i<keys.length;i++)if(isWatchedStorageKey(keys[i]))return true;return false;}
 function isSyncChosen(){return state.settings.storageMode==='sync';}
 function syncControls(){
   var sync=isSyncChosen();
   if(els.choiceLocal){els.choiceLocal.setAttribute('aria-pressed',sync?'false':'true');}
   if(els.choiceSync){els.choiceSync.setAttribute('aria-pressed',sync?'true':'false');}
   if(els.showOthers)els.showOthers.checked=state.settings.showOthers;
   if(els.shareRatings)els.shareRatings.checked=sync?state.settings.shareEnabled:false;
   if(els.verboseDebug)els.verboseDebug.checked=state.settings.verboseDebug;
   if(els.copyDebugRow)els.copyDebugRow.classList.toggle('hidden',!state.settings.verboseDebug);
   renderVisibility();
 }
 function renderVisibility(){
   var sync=isSyncChosen();var connected=state.connected&&!state.cloudDeleted;
   if(els.connectCard)els.connectCard.classList.toggle('hidden',!(sync&&!connected));
   if(els.shareRow)els.shareRow.classList.toggle('hidden',!(sync&&connected));
   if(els.syncActions)els.syncActions.classList.toggle('hidden',!(sync&&connected));
   if(els.deleteCloud)els.deleteCloud.classList.toggle('hidden',!(sync&&connected));
   
 }
 function applySettings(s){s=s||{};var share=true;if(s.shareEnabled!==undefined)share=s.shareEnabled!==false;else if(s.share!==undefined)share=s.share!==false;state.settings={storageMode:s.storageMode==='sync'?'sync':'local',showOthers:s.showOthers!==false,shareEnabled:share,verboseDebug:s.verboseDebug===true};syncControls();}
 function loadSettings(){var g=++settingsGen;return send({type:'qs2_getSettings'}).then(function(r){if(g!==settingsGen)return;if(!r.ok){showResult(els.settingsResult,false,codeText(r.error,'Could not load settings.'));return;}applySettings(r.settings||r);});}
 function saveSettings(patch){return send({type:'qs2_setSettings',patch:patch}).then(function(r){if(!r.ok){showResult(els.settingsResult,false,plainError(r.error,'Your settings could not be saved. Try again.'));return loadSettings();}settingsGen++;if(r.settings)applySettings(r.settings);else applySettings(Object.assign({},state.settings,patch));return loadStatus();});}
 function setKeyStorageWarning(k){if(!els.keyStorageWarning)return;if(k==='storage-fallback'||k==='indexeddb-fallback'){els.keyStorageWarning.textContent='This computer could not protect its sync setup as strongly as usual. Setting up sync on a computer with stronger protection is safer.';}else if(k==='error'){els.keyStorageWarning.textContent='This computer\u2019s sync setup could not be read. Nothing was overwritten. Set up sync again below if it stops working.';}else els.keyStorageWarning.textContent='';}
 function renderHumanStatus(status,user){
   var who=user||null;
   if(els.statusConnected){els.statusConnected.textContent=!isSyncChosen()?'Your ratings are saved on this computer.':(who?'Synced. Last updated '+(status.lastPullAt?timeAgo(status.lastPullAt).replace(/^/,''):'just now'):'Not syncing yet.');els.statusConnected.classList.remove('hidden');}
   if(els.statusSynced)els.statusSynced.textContent=who&&status.lastPullAt?('Last synced: '+timeAgo(status.lastPullAt)):(who?'Not synced yet':'');
   if(status.lastError){var ex=explainError(status.lastError);attentionShow(ex?ex[0]+(ex[1]?' '+ex[1]:''):plainError(status.lastError));}else attentionShow('');
   
 }
 function copyText(text,done){function fb(){var ta=document.createElement('textarea');ta.value=text;ta.setAttribute('readonly','');ta.style.position='absolute';ta.style.left='-9999px';document.body.appendChild(ta);ta.select();var ok=false;try{ok=document.execCommand('copy');}catch(e){ok=false;}document.body.removeChild(ta);done(ok);}if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(text).then(function(){done(true);},fb);}else fb();}
 function copyDebugLog(){function fromStored(){return new Promise(function(res){try{chrome.storage.local.get(['bgd_qs2_debuglog'],function(items){var ev=(items&&items.bgd_qs2_debuglog)||[];var lines=['Quarterloggd debug log','Copied from options page','Events: '+ev.length,'---'];ev.forEach(function(e){lines.push((e.t||'')+' ['+(e.ev||'event')+'] '+(e.data?JSON.stringify(e.data):''));});res(lines.join('\n'));});}catch(e){res('Quarterloggd debug log (unavailable)');}});}send({type:'qs2_getDebugLog'}).then(function(r){if(r&&r.ok&&typeof r.text==='string'&&r.text)return r.text;return fromStored();}).then(function(text){copyText(text,function(ok){var msg=ok?'Copied the troubleshooting log.':'Could not copy automatically. Turn on the troubleshooting log setting and try again.';showResult(els.debugResult,ok,msg);});});}
 function renderStatus(status){
   status=status||{};setKeyStorageWarning(status.keyStorage||(status.keyStorageFallback?'storage-fallback':null));
   var user=boundUsername();state.connected=!!user;
   if(els.statusUser)els.statusUser.textContent=user||'Not set up for sync';
   if(els.statusPull)els.statusPull.textContent=formatTime(status.lastPullAt);
   if(els.statusError){var ex=status.lastError?explainError(status.lastError):null;els.statusError.textContent=status.lastError?(ex?ex[0]:plainError(status.lastError)):'None';els.statusError.classList.toggle('error-text',Boolean(status.lastError));}
   var depth=status.queueDepth;if(depth===undefined&&status.queue&&typeof status.queue==='object')depth=Object.keys(status.queue).length;if(depth===undefined&&typeof status.pending==='number')depth=status.pending;if(els.statusQueue)els.statusQueue.textContent=typeof depth==='number'?String(depth):'0';
   renderHumanStatus(status,user);renderVisibility();
 }
 function focusKey(container){var active=document.activeElement;if(!container||!active||!container.contains(active))return null;while(active&&active!==container){if(active.getAttribute&&active.getAttribute('data-focus-key'))return active.getAttribute('data-focus-key');active=active.parentNode;}return null;}
 function restoreListFocus(container,key){if(!key)return;var nodes=container.querySelectorAll('[data-focus-key]');for(var i=0;i<nodes.length;i++){if(nodes[i].getAttribute('data-focus-key')===key){nodes[i].focus();return;}}container.focus();}
  function renderDevices(localDevs,serverDevs,note){
    if(!els.deviceList)return;var status=state.status||{};var cur=status.deviceId||(status.device&&status.device.deviceId)||null;
    var localIds={};localDevs.forEach(function(d){if(d.deviceId)localIds[d.deviceId]=true;});
    var machines=[];
    if(localDevs.length)machines.push({self:true,bindings:localDevs});
    var remotes=(serverDevs||[]).filter(function(d){return d.deviceId&&!localIds[d.deviceId];});
    remotes.sort(function(a,b){return (b.lastSeenAt||b.createdAt||0)-(a.lastSeenAt||a.createdAt||0);});
    remotes.forEach(function(d){machines.push({self:false,bindings:[d]});});
    var signature=JSON.stringify({machines:machines,note:note||'',current:cur});if(signature===deviceListSignature)return;var focused=focusKey(els.deviceList);deviceListSignature=signature;els.deviceList.textContent='';
    if(!machines.length){var e=document.createElement('li');e.className='muted';e.textContent='No computers set up for sync yet.';els.deviceList.appendChild(e);if(note){var n0=document.createElement('li');n0.className='muted';n0.textContent=note;els.deviceList.appendChild(n0);}restoreListFocus(els.deviceList,focused);return;}
    machines.forEach(function(m){
      var li=document.createElement('li');li.className='device device-card';var info=document.createElement('div');info.className='device-info';
      var earliest=Infinity,latest=0;m.bindings.forEach(function(b){if(b.createdAt)earliest=Math.min(earliest,b.createdAt);if(b.lastSeenAt)latest=Math.max(latest,b.lastSeenAt);});
      var nm=document.createElement('span');nm.className='device-name';
      if(m.self){var curDev=null;m.bindings.forEach(function(b){if(cur&&b.deviceId===cur)curDev=b;});var curName=deviceComputerName(curDev);var inp=document.createElement('input');inp.type='text';inp.className='device-name-input';inp.value=curName||'';inp.setAttribute('placeholder','Name this computer');inp.setAttribute('maxlength','48');inp.spellcheck=false;inp.autocomplete='off';inp.setAttribute('aria-label','Name this computer');inp.setAttribute('data-focus-key','device-name:'+String((curDev&&curDev.deviceId)||'self'));inp.style.width=Math.max(curName?curName.length:0,18)+2+'ch';var commit=function(){var v=inp.value.trim();if(v===(curName||''))return;saveComputerName(v);};inp.addEventListener('change',commit);inp.addEventListener('keydown',function(ev){if(ev.key==='Enter'){ev.preventDefault();commit();}});nm.appendChild(inp);var selfBadge=document.createElement('span');selfBadge.className='device-badge';selfBadge.textContent='This machine';nm.appendChild(selfBadge);}
      else{nm.textContent=(m.bindings[0]&&m.bindings[0].name)||'Other computer';}
      var meta=document.createElement('span');meta.className='device-meta';var bits=[];if(earliest<Infinity)bits.push('set up '+timeAgo(earliest));if(latest)bits.push('last synced '+timeAgo(latest));meta.textContent=bits.join(' · ');
      info.appendChild(nm);info.appendChild(meta);
      var wrap=document.createElement('div');wrap.className='device-accounts';
      m.bindings.forEach(function(b){
        var acct=(deviceUsername(b)||scopeUsername(b.account)||'An account');
        var row=document.createElement('div');row.className='device-account-row';
        var lbl=document.createElement('span');lbl.className='device-name device-acct';lbl.textContent=acct;row.appendChild(lbl);
        var isCur=Boolean(cur&&b.deviceId===cur);
        var btn=document.createElement('button');btn.type='button';btn.className='danger small';btn.textContent='Remove';btn.setAttribute('data-tip',isCur?'Stops this computer syncing this account. Its saved ratings stay on this computer. Try again if the server could not be reached.':'Stops that computer syncing this account. Its saved ratings stay on that computer. Try again if the server could not be reached.');btn.setAttribute('data-tip-align','right');btn.setAttribute('aria-label',(isCur?'Remove this computer from sync for ':'Remove other computer from sync for ')+acct);btn.setAttribute('data-focus-key','device:'+String(b.deviceId||acct));
        btn.addEventListener('click',function(){revokeDevice(b,isCur);});row.appendChild(btn);wrap.appendChild(row);
      });
      info.appendChild(wrap);li.appendChild(info);els.deviceList.appendChild(li);
    });if(note){var nl=document.createElement('li');nl.className='muted';nl.textContent=note;els.deviceList.appendChild(nl);}restoreListFocus(els.deviceList,focused);
  }
 function revokeDevice(device,isCurrent){
   if(!window.confirm(isCurrent?'Stop this computer syncing this account? Its saved ratings stay on this computer.':'Stop that computer syncing this account? Its saved ratings stay on that computer.'))return;
   send({type:'qs2_revokeDevice',deviceId:device.deviceId,account:device.account}).then(function(r){if(!r.ok){attentionShow(codeText(r.error,'That computer could not be removed from the sync account. Check your connection and try again.'));return;}attentionShow('');return loadStatus();});
 }
 function accountSidList(){return accountEntries().map(function(e){return e.sid||e.account||'';}).filter(Boolean);}
  function deleteCloudForAccount(entry){var label=entry.name||entry.account||'this account';if(!window.confirm('Delete '+label+' from the server? This permanently deletes that account and every rating on the server. Ratings on this computer stay, but syncing stops for it until you set up sync again.'))return;hide(els.accountResult);send({type:'qs2_deleteCloudAccount',account:entry.sid||entry.account}).then(function(r){if(!r.ok){attentionShow(codeText(r.error,'That account could not be deleted from the server.'));return;}showResult(els.accountResult,true,'Deleted '+label+' from the server. Ratings on this computer stay, and syncing is off for it until you set up sync again.');return loadStatus();});}
  function setBulkBusy(busy){[els.deleteAllAccounts,els.deleteCloud].forEach(function(b){if(b)b.disabled=!!busy;});}
  function forgetAllAccounts(){
    var sids=accountSidList();if(!sids.length)return;if(!window.confirm('Remove every account from this computer? Syncing stops for each. Ratings on the server stay.'))return;
    var settled=0;var failed=null;setBulkBusy(true);
    function finish(){
      if(settled!==sids.length)return;
      setBulkBusy(false);
      if(failed){var failText=codeText(failed.error,'Some accounts could not be removed.');return loadStatus().then(function(){attentionShow(failText);});}
      showResult(els.accountResult,true,'Removed every account from this computer.');return loadStatus();
    }
    sids.forEach(function(sid){
      send({type:'qs2_forgetScope',account:sid}).then(function(r){
        settled++;if(!r.ok&&!failed)failed=r;
        finish();
      });
    });
  }
  function deleteCloudAllAccounts(){
    var sids=accountSidList();if(!sids.length)return;if(!window.confirm('Delete every account from the server? This permanently deletes each account and its ratings on the server. Ratings on this computer stay, but syncing stops until you set up sync again.'))return;
    var settled=0;var failed=null;setBulkBusy(true);
    function finish(){
      if(settled!==sids.length)return;
      setBulkBusy(false);
      if(failed){var failText=codeText(failed.error,'Some accounts could not be deleted from the server.');return loadStatus().then(function(){attentionShow(failText);});}
      state.connected=false;state.cloudDeleted=true;showResult(els.backupResult,true,'Deleted every account from the server. Ratings on this computer stay, and syncing is off until you set up sync again.');renderAccounts();renderVisibility();return loadStatus().then(function(){state.connected=false;state.cloudDeleted=true;renderVisibility();renderAccounts();});
    }
    sids.forEach(function(sid){
      send({type:'qs2_deleteCloudAccount',account:sid}).then(function(r){
        settled++;if(!r.ok&&!failed)failed=r;
        finish();
      });
    });
  }
  function accountEntries(){
   var st=state.status||{};var list=[];
   if(Array.isArray(st.accountsWithData)&&st.accountsWithData.length){st.accountsWithData.forEach(function(a){var acct=a.account||'';list.push({account:acct,name:a.name||resolveUsername(acct)||scopeUsername(acct),ratings:a.ratings||0,queued:a.queued||0,bound:!!a.bound,sid:acct,lastUpdated:a.lastUpdated||0});});return list;}
   if(Array.isArray(st.scopes)){st.scopes.forEach(function(s){list.push({account:s.sid||s.account||'',name:s.username||s.usernameHint||s.sid||s.name||s.deviceName||'Account',ratings:(typeof s.stars==='number'?s.stars:(s.count||0)),queued:s.queue||s.queued||0,bound:!!(s.bound||s.hasDevice||s.deviceId),sid:s.sid||s.account||'',deviceId:s.deviceId||'',lastUpdated:s.lastUpdated||0});});return list;}
   var u=boundUsername();if(u)list.push({account:u,name:u,ratings:0,bound:true,sid:u,lastUpdated:0});return list;
 }
 function renderAccounts(){
   if(!els.accountList)return;var entries=accountEntries();var selfTop=boundUsername();if(selfTop){entries=entries.slice().sort(function(a,b){var ai=isSelfEntry(a,selfTop)?0:1;var bi=isSelfEntry(b,selfTop)?0:1;return ai-bi;});}var signature=JSON.stringify({entries:entries,connected:state.connected,cloudDeleted:state.cloudDeleted});if(signature===accountListSignature)return;var focused=focusKey(els.accountList);var openState={};var oldRows=els.accountList.querySelectorAll('details.acct-row');for(var oi=0;oi<oldRows.length;oi++)openState[oldRows[oi].dataset.account]=oldRows[oi].open;accountListSignature=signature;els.accountList.textContent='';
   if(!entries.length){var p=document.createElement('p');p.className='muted';p.textContent='No accounts on this computer yet.';els.accountList.appendChild(p);restoreListFocus(els.accountList,focused);return;}
   entries.forEach(function(entry,idx){
     var accountKey=entry.account||entry.sid||'';var det=document.createElement('details');det.className='acct-row';det.open=Object.prototype.hasOwnProperty.call(openState,accountKey)?openState[accountKey]:idx===0;det.dataset.account=accountKey;det.dataset.name=entry.name||entry.account||'';
     var sum=document.createElement('summary');sum.setAttribute('data-focus-key','account-summary:'+accountKey);var nm=document.createElement('span');nm.className='device-name';nm.textContent=entry.name||entry.account||'Account';var meta=document.createElement('span');meta.className='device-meta';meta.textContent=(entry.ratings+' ratings \u00b7 '+(entry.bound&&state.connected&&!state.cloudDeleted?'syncing':'not syncing')+(entry.lastUpdated?' \u00b7 Ratings last changed '+timeAgo(entry.lastUpdated):''));var self=boundUsername();if(isSelfEntry(entry,self)){var badge=document.createElement('span');badge.className='device-badge';badge.textContent='signed in';nm.appendChild(badge);}sum.appendChild(nm);sum.appendChild(meta);
     var body=document.createElement('div');body.className='acct-body';var acts=document.createElement('div');acts.className='acct-actions';
     var label=entry.name||entry.account||'this account';var b1=document.createElement('button');b1.type='button';b1.className='secondary small';b1.textContent='Remove ratings';b1.setAttribute('aria-label','Remove ratings for '+label+' from this computer');b1.setAttribute('data-focus-key','account-remove-ratings:'+accountKey);b1.setAttribute('data-tip',"Removes this account's saved ratings from this computer. Ratings on the server stay.");
     b1.addEventListener('click',function(){deleteAccountRatings(entry,meta);});
     var b2=document.createElement('button');b2.type='button';b2.className='danger small';b2.textContent='Remove this account';b2.setAttribute('aria-label','Remove this account '+label+' from this computer');b2.setAttribute('data-focus-key','account-remove:'+accountKey);b2.setAttribute('data-tip','Removes this account from this computer only, along with its saved ratings here. Syncing stops. Ratings on the server stay.');b2.setAttribute('data-tip-align','right');
     b2.addEventListener('click',function(){forgetAccount(entry);});
     var b3=document.createElement('button');b3.type='button';b3.className='danger small';b3.textContent='Delete from server';b3.setAttribute('aria-label','Delete '+label+' from the server');b3.setAttribute('data-tip','Permanently deletes this account and every rating on the server. Ratings on this computer stay, but syncing stops for it until you set up sync again.');b3.setAttribute('data-tip-align','right');
      b3.addEventListener('click',function(){deleteCloudForAccount(entry);});
      var b4=document.createElement('button');b4.type='button';b4.className='secondary small';b4.textContent='Download backup';b4.setAttribute('aria-label','Download a backup of '+label);b4.setAttribute('data-tip','Saves this account\'s ratings to a file on this computer.');
      b4.addEventListener('click',function(){doExport([entry.sid||entry.account],[label]);});
      acts.appendChild(b1);acts.appendChild(b2);acts.appendChild(b3);acts.appendChild(b4);body.appendChild(acts);det.appendChild(sum);det.appendChild(body);els.accountList.appendChild(det);
   });restoreListFocus(els.accountList,focused);
 }
 function deleteAccountRatings(entry,meta){
   var label=entry.name||entry.account||'this account';if(!window.confirm('Remove '+label+"'s saved ratings from this computer? Ratings on the server stay."))return;hide(els.accountResult);
   send({type:'qs2_deleteAccountRatings',account:entry.account||entry.sid}).then(function(r){if(!r.ok){attentionShow(codeText(r.error,'Those ratings could not be removed from this computer.'));return;}if(meta)meta.textContent=meta.textContent.replace(/^\d+ ratings/,'0 ratings');showResult(els.accountResult,true,'Removed ratings for '+label+' from this computer.');return loadStatus();});
 }
 function forgetAccount(entry){
   var label=entry.name||entry.account||'This account';if(!window.confirm('Remove '+label+' from this computer only, along with its saved ratings here? Syncing stops. Ratings on the server stay.'))return;
   send({type:'qs2_forgetScope',account:entry.sid||entry.account}).then(function(r){if(!r.ok){attentionShow(codeText(r.error,'That account could not be removed from this computer.'));return;}attentionShow('');return loadStatus();});
 }
 function loadStatus(msgType){
   var g=++statusGen;var m={type:msgType||'qs2_getStatus'};if(!msgType||msgType==='qs2_getStatus')m.withServerDevices=true;return send(m).then(function(r){
     if(g!==statusGen)return {ok:false,stale:true};
     if(!r.ok){retractPendingChallenge();renderVisibility();return r;}
     var status=r.status||r;state.status=status;renderStatus(status);var localDevs=Array.isArray(status.devices)?status.devices:[];var note='';var hasServer=Array.isArray(status.serverDevices);var lookupOk=status.serverLookup===undefined||status.serverLookup==='ok';if(hasServer&&lookupOk){lastServerDevices=status.serverDevices;var localIds={};localDevs.forEach(function(ld){localIds[ld.deviceId]=true;});var added=status.serverDevices.filter(function(sd){return !localIds[sd.deviceId];}).length;note='Server lookup found '+status.serverDevices.length+' device'+(status.serverDevices.length===1?'':'s')+' for the accounts on this computer'+(added?', '+added+' added here.':', none to add here.');if(Array.isArray(status.serverLookupErrors)&&status.serverLookupErrors.length)note+=' Some accounts could not be checked: '+status.serverLookupErrors.map(serverLookupErrorText).join(' ');}else if(status.serverLookup&&status.serverLookup!=='ok'){note='The server could not be checked. '+codeText(status.serverLookup,'Try again in a moment.');}renderDevices(localDevs,lastServerDevices||[],note);renderAccounts();loadExportScopes();
     if(status.pending&&status.pending.token)adoptPendingChallenge(status);else retractPendingChallenge();
     return r;
   });
 }
 var REFRESH_LABEL='Check sync status';
 function setRefreshBusy(b){if(!els.refreshStatus)return;if(b){var width=els.refreshStatus.offsetWidth;if(width>0)els.refreshStatus.style.minWidth=width+'px';els.refreshStatus.setAttribute('aria-disabled','true');els.refreshStatus.setAttribute('aria-busy','true');els.refreshStatus.textContent='Checking\u2026';els.clearRefreshAnnouncement=announceBusy('Checking sync status.');}else{els.refreshStatus.setAttribute('aria-disabled','false');els.refreshStatus.setAttribute('aria-busy','false');els.refreshStatus.textContent=REFRESH_LABEL;els.refreshStatus.style.minWidth='';if(els.clearRefreshAnnouncement){els.clearRefreshAnnouncement();els.clearRefreshAnnouncement=null;}}}
 function retractPendingChallenge(){if(verifyInFlight)return;var typed=els.challengeToken?els.challengeToken.value.trim():'';if(typed&&typed!==els.challengeTokenDisplay.textContent)return;if(els.challengeBox)els.challengeBox.classList.add('hidden');if(els.setupSteps)els.setupSteps.classList.remove('hidden');if(els.setupHint)els.setupHint.classList.remove('hidden');if(els.challengeToken)els.challengeToken.value='';if(els.challengeTokenDisplay)els.challengeTokenDisplay.textContent='';lastAdoptedToken='';}
 function showChallengeBox(){if(els.setupSteps)els.setupSteps.classList.add('hidden');if(els.setupHint)els.setupHint.classList.add('hidden');if(els.challengeBox)els.challengeBox.classList.remove('hidden');}
 function adoptPendingChallenge(status){var p=status&&status.pending;if(!p||!p.token)return;var user=boundUsername();if(user&&p.username===user){retractPendingChallenge();return;}var boxVisible=els.challengeBox&&!els.challengeBox.classList.contains('hidden');var cur=els.challengeToken.value.trim();var stale=!!cur&&(cur===lastAdoptedToken||cur===els.challengeTokenDisplay.textContent.trim());if(boxVisible&&cur&&!stale&&cur!==p.token){if(staleNoticeToken!==p.token){staleNoticeToken=p.token;showResult(els.connectResult,false,'A newer code is waiting. Clear the code box to use it.');}return;}showChallengeBox();els.challengeTokenDisplay.textContent=p.token;els.challengeToken.value=p.token;lastAdoptedToken=p.token;staleNoticeToken='';if(!els.username.value&&p.username)els.username.value=p.username;if(els.challengeExpiry)els.challengeExpiry.textContent=p.expiresAt?('This code expires '+formatTime(p.expiresAt)+' (single use).'):'This code works once and expires after 15 minutes.';}
 function startChallenge(){if(els.startChallenge.disabled||isBusy(els.startChallenge))return;var u=els.username.value.trim();if(!USERNAME_RE.test(u)){showResult(els.connectResult,false,friendly('invalid_username')||'Enter a Backloggd username (letters, numbers, underscore or hyphen, up to 32 characters).');return;}statusGen++;var done=setBusy(els.startChallenge,'Getting a code\u2026','Getting a code.');send({type:'qs2_startChallenge',username:u}).then(function(r){done();if(!r.ok){showResult(els.connectResult,false,plainError(r.error,'Could not get a code.',true,r.retryAfterSeconds));return;}var ch=r.challenge||r;showChallengeBox();els.challengeTokenDisplay.textContent=ch.token||'';els.challengeToken.value=ch.token||'';lastAdoptedToken=ch.token||'';if(els.challengeExpiry)els.challengeExpiry.textContent=ch.expiresAt?('This code expires '+formatTime(ch.expiresAt)+' (single use).'):'This code works once and expires after 15 minutes.';if(r.keyStorage)setKeyStorageWarning(r.keyStorage);showResult(els.connectResult,true,'Code created. Create a public list with this code as its title, then press Check.');if(els.challengeCodeLine)els.challengeCodeLine.focus();});}
 function handleVerifyResponse(r){verifyInFlight=false;if(verifyDone){verifyDone();verifyDone=null;}els.verifyChallenge.disabled=false;els.verifyChallenge.textContent='Check';if(!r.ok){var code=r.error||'verify_failed';var text=friendly(code,r.retryAfterSeconds,{carrier:'list_title',hasToken:true})||'The check could not finish. Try again in a moment.';if(code==='anubis_blocked')text+=' This page cannot work around the block. Finish the check in the Quarterloggd popup.';showResult(els.connectResult,false,text);if(code==='pubkey_mismatch'){pendingClaimToken=els.challengeToken.value.trim();els.claimCheckbox.checked=true;els.claimConfirm.disabled=false;els.claimBox.classList.remove('hidden');}return loadStatus();}var un=r.username||els.username.value.trim();pendingClaimToken=null;els.claimBox.classList.add('hidden');state.connected=true;state.cloudDeleted=false;showResult(els.connectResult,true,'Sync is on for '+un+'. You can delete the list now.');els.challengeBox.classList.add('hidden');els.challengeToken.value='';els.challengeTokenDisplay.textContent='';renderVisibility();if(els.statusConnected)els.statusConnected.focus();return Promise.all([loadSettings(),loadStatus()]);}
 function claimAsNewAccount(){var token=pendingClaimToken||els.challengeToken.value.trim();if(!token||!els.claimCheckbox.checked||isBusy(els.claimConfirm))return;pendingClaimToken=null;els.claimBox.classList.add('hidden');verifyInFlight=true;verifyDone=setBusy(els.claimConfirm,'Setting up\u2026','Setting up sync.');send({type:'qs2_verify',token:token,carrier:'list_title',claimNewAccount:true}).then(function(r){if(r.ok)return handleVerifyResponse(r);var c=r.error||'verify_failed';if(c==='token_not_found'||c==='verify_failed'){return send({type:'qs2_verify',token:token,carrier:'list_title',claimNewAccount:true}).then(handleVerifyResponse);}handleVerifyResponse(r);});}
 function verifyChallenge(){if(els.verifyChallenge.disabled||isBusy(els.verifyChallenge))return;var token=els.challengeToken.value.trim();if(!token){showResult(els.connectResult,false,'Enter the code first.');return;}verifyInFlight=true;verifyDone=setBusy(els.verifyChallenge,'Checking\u2026','Checking the code.');send({type:'qs2_verify',token:token,carrier:'list_title'}).then(function(r){if(r.ok)return handleVerifyResponse(r);var c=r.error||'verify_failed';if(c==='token_not_found'||c==='verify_failed'){return send({type:'qs2_verify',token:token,carrier:'list_title'}).then(handleVerifyResponse);}handleVerifyResponse(r);});}
 function disconnect(){if(!window.confirm('Turn off sync on this computer? Ratings stay saved on this computer.'))return;send({type:'qs2_disconnect'}).then(function(r){if(!r.ok){showResult(els.connectResult,false,codeText(r.error,'Could not turn off sync.'));return;}state.connected=false;state.settings.storageMode='local';syncControls();retractPendingChallenge();return Promise.all([loadSettings(),loadStatus()]).then(function(){state.settings.storageMode='local';syncControls();});});}
 function deleteAllRatings(){if(!window.confirm('Remove all ratings from this computer? Ratings on the server stay.'))return;hide(els.backupResult);send({type:'qs2_deleteAllRatings'}).then(function(r){if(!r.ok){showResult(els.backupResult,false,plainError(r.error));return;}showResult(els.backupResult,true,'Removed all ratings from this computer. Ratings on the server stay.');return loadStatus();});}
 function deleteCloud(){if(!window.confirm('Delete everything from the server? This permanently deletes your account and every rating on the server. Ratings on this computer stay, but syncing stops until you set up sync again.'))return;send({type:'qs2_deleteCloudAccount'}).then(function(r){if(!r.ok){attentionShow(codeText(r.error,'Your account could not be deleted from the server.'));return;}state.connected=false;state.cloudDeleted=true;showResult(els.backupResult,true,'Deleted your account and ratings from the server. Ratings on this computer stay, and syncing is off until you set up sync again.');renderAccounts();renderVisibility();return loadStatus().then(function(){state.connected=false;state.cloudDeleted=true;renderVisibility();renderAccounts();});});}
 function pickerRow(container,prefix,index,label){var row=document.createElement('div');row.className='field check';var input=document.createElement('input');input.type='checkbox';input.id=prefix+index;input.checked=true;input.dataset.index=String(index);var text=document.createElement('div');var lab=document.createElement('label');lab.setAttribute('for',input.id);lab.textContent=label;text.appendChild(lab);row.appendChild(input);row.appendChild(text);container.appendChild(row);input.addEventListener('change',function(){syncPickerConfirm(container);});return input;}
 function syncPickerConfirm(container){var boxes=container.querySelectorAll('input[type="checkbox"]');var any=false;for(var i=0;i<boxes.length;i++)if(boxes[i].checked)any=true;var btn=container===els.importAccountsRows?els.importConfirm:els.exportConfirm;if(btn)btn.disabled=!any;}
 function checkedIndexes(container){var out=[];var boxes=container.querySelectorAll('input[type="checkbox"]');for(var i=0;i<boxes.length;i++)if(boxes[i].checked)out.push(Number(boxes[i].dataset.index));return out;}
 function checkedAccounts(container){var out=[];var boxes=container.querySelectorAll('input[type="checkbox"]');for(var i=0;i<boxes.length;i++)if(boxes[i].checked)out.push(boxes[i].dataset.account||'');return out;}
 function checkedNames(container){var out=[];var boxes=container.querySelectorAll('input[type="checkbox"]');for(var i=0;i<boxes.length;i++)if(boxes[i].checked)out.push(boxes[i].dataset.name||boxes[i].dataset.account||'');return out;}
 function joinNames(names){if(names.length<=1)return names.join('');return names.slice(0,-1).join(', ')+' and '+names[names.length-1];}
 function renderExportScopes(scopes){scopes=scopes||[];exportScopesCache=scopes;if(!els.exportAccountsRows)return;if(els.exportAccounts&&!els.exportAccounts.classList.contains('hidden')){if(els.exportPickHint)els.exportPickHint.textContent='You have '+scopes.length+' accounts. Choose which to include in the file.';return;}els.exportAccountsRows.textContent='';scopes.forEach(function(s,i){var acct=s.account!==undefined?s.account:(s.sid||'');var count=typeof s.count==='number'?s.count:(typeof s.stars==='number'?s.stars:0);var name=s.usernameHint||s.username||s.name||(acct?acct:'(no account)');var label=name+', '+count+' ratings';var inp=pickerRow(els.exportAccountsRows,'exp-acct-',i,label);inp.value=acct;inp.dataset.account=acct;inp.dataset.name=name;});syncPickerConfirm(els.exportAccountsRows);if(els.exportPickHint)els.exportPickHint.textContent='You have '+scopes.length+' accounts. Choose which to include in the file.';}
 function loadExportScopes(){var g=++exportScopesGen;return send({type:'qs2_listExportScopes'}).then(function(r){if(g!==exportScopesGen)return;if(r.ok){renderExportScopes(r.scopes||r.accounts||r.exportScopes||[]);return;}var st=state.status||{};var scopes=(st.scopes||[]).map(function(s){return{account:s.sid||s.account||'',count:s.stars||s.count||0,hasDevice:!!(s.bound||s.hasDevice),usernameHint:s.username||s.usernameHint||s.name||''};});if(!scopes.length&&Array.isArray(st.accountsWithData))scopes=st.accountsWithData.map(function(a){return{account:a.account||'',count:a.ratings||0,hasDevice:!!a.bound,usernameHint:a.name||''};});renderExportScopes(scopes);});}
 function setPickerExpanded(expanded){if(els.exportButton)els.exportButton.setAttribute('aria-expanded',expanded?'true':'false');}
 function focusFirstPickerOption(container){var first=container&&container.querySelector('input[type="checkbox"]');if(first)first.focus();}
 function finishExport(done,ok,msg){done();if(els.exportAccounts)els.exportAccounts.classList.add('hidden');setPickerExpanded(false);showResult(els.backupResult,ok,msg);if(els.backupResult)els.backupResult.focus();}
 function doExport(accounts,names){if(isBusy(els.exportButton))return;var done=setBusy(els.exportButton,'Preparing your file\u2026','Preparing your file.');hide(els.backupResult);var msg={type:'qs2_export'};if(accounts)msg.accounts=accounts;send(msg).then(function(r){if(!r.ok){finishExport(done,false,plainError(r.error,'Your ratings could not be saved.'));return;}var text;try{if(typeof r.text==='string')text=r.text;else if(r.data&&typeof r.data==='object')text=JSON.stringify(r.data,null,2);else if(Array.isArray(r.accounts))text=JSON.stringify(r,null,2);else{var ratings=Array.isArray(r.ratings)?r.ratings:(r.export&&Array.isArray(r.export.ratings)?r.export.ratings:null);if(!ratings)throw new Error('The extension returned no ratings to export.');var obj=ExportCore.createExport(ratings,{exportedBy:boundUsername(),extensionVersion:manifestVersion()});text=JSON.stringify(obj,null,2);}}catch(e){finishExport(done,false,'The backup file could not be prepared. Try again.');return;}var filename='bgd-qs-ratings-'+new Date().toISOString().slice(0,10)+'.json';var url=URL.createObjectURL(new Blob([text],{type:'application/json'}));var a=document.createElement('a');a.href=url;a.download=filename;document.body.appendChild(a);a.click();a.remove();setTimeout(function(){URL.revokeObjectURL(url);},1000);var skipped=typeof r.skippedNoTimestamp==='number'?r.skippedNoTimestamp:0;var msg2;if(skipped>0)msg2='Saved '+filename+', but '+skipped+' rating'+(skipped===1?'':'s')+' without a timestamp were left out. Open Backloggd once so they get stamped, then download again.';else if(names&&names.length)msg2='Saved '+filename+' with '+joinNames(names)+'.';else msg2='Saved '+filename+'.';finishExport(done,skipped===0,msg2);});}
 function exportRatings(){if(isBusy(els.exportButton))return;hide(els.importAccounts);var scopes=exportScopesCache;if(scopes.length>=2){if(els.exportPickHint)els.exportPickHint.textContent='You have '+scopes.length+' accounts. Choose which to include in the file.';els.exportAccounts.classList.remove('hidden');setPickerExpanded(true);syncPickerConfirm(els.exportAccountsRows);focusFirstPickerOption(els.exportAccountsRows);return;}els.exportAccounts.classList.add('hidden');setPickerExpanded(false);var names=scopes.length?scopes.map(function(s){return s.usernameHint||s.username||s.name||s.account||'';}):null;doExport(scopes.length?scopes.map(function(s){return s.account!==undefined?s.account:(s.sid||'');}):null,names);}
 function confirmExport(){var accts=checkedAccounts(els.exportAccountsRows);if(!accts.length||isBusy(els.exportButton))return;doExport(accts,checkedNames(els.exportAccountsRows));}
 function hideImportPicker(){pendingImport=null;els.importAccounts.classList.add('hidden');els.importAccountsRows.textContent='';}
 function sendImport(gen,text,parsed,fileName,indexes,names){if(isBusy(els.importConfirm))return;var clearAnnouncement=announceBusy('Restoring the selected accounts.');var width=els.importConfirm.offsetWidth;if(width>0)els.importConfirm.style.minWidth=width+'px';els.importConfirm.setAttribute('aria-disabled','true');els.importConfirm.setAttribute('aria-busy','true');return send({type:'qs2_import',text:text,accounts:indexes}).then(function(r){els.importConfirm.setAttribute('aria-disabled','false');els.importConfirm.setAttribute('aria-busy','false');els.importConfirm.style.minWidth='';clearAnnouncement();if(gen!==importGen)return;els.importInput.value='';hideImportPicker();if(!r.ok){showResult(els.backupResult,false,plainError(r.error,'That file could not be restored.'));if(els.backupResult)els.backupResult.focus();return;}var shown=names?names.filter(function(n){return !!n;}):[];var msg2=shown.length?('Restored '+joinNames(shown)+' to this computer.'):('Restored to this computer.');var extra=[];if(typeof r.skipped==='number'&&r.skipped>0){var sk=r.skipped;extra.push(sk+' rating'+(sk===1?'':'s')+(sk===1?' was':' were')+' not changed: already up to date on this computer, or the file record could not be read.');}if(parsed&&Array.isArray(parsed.warnings))parsed.warnings.forEach(function(w){extra.push(w);});if(extra.length)msg2+=' '+extra.join(' ');showResult(els.backupResult,true,msg2);if(els.backupResult)els.backupResult.focus();return loadStatus();});}
 function confirmImport(){if(!pendingImport||els.importConfirm.disabled||isBusy(els.importConfirm))return;var idx=checkedIndexes(els.importAccountsRows);if(!idx.length)return;sendImport(pendingImport.gen,pendingImport.text,pendingImport.parsed,pendingImport.fileName,idx,checkedNames(els.importAccountsRows));}
 function importRatings(){var f=els.importInput.files&&els.importInput.files[0];if(!f)return;var gen=++importGen;hideImportPicker();hide(els.backupResult);els.exportAccounts.classList.add('hidden');setPickerExpanded(false);f.text().then(function(text){if(gen!==importGen)return;var parsed=ExportCore.parse(text);if(!parsed.ok){showResult(els.backupResult,false,plainError(parsed.error,'That file could not be read.'));els.importInput.value='';return;}var groups=Array.isArray(parsed.value.accounts)?parsed.value.accounts:[];if(!groups.length){els.importInput.value='';showResult(els.backupResult,false,'That file has no accounts to restore.');if(els.backupResult)els.backupResult.focus();return;}if(groups.length>=2){pendingImport={gen:gen,text:text,parsed:parsed,fileName:f.name};els.importAccountsRows.textContent='';groups.forEach(function(gr,i){var name=gr.account||'(no account)';var inp=pickerRow(els.importAccountsRows,'imp-acct-',i,name+', '+gr.ratings.length+' ratings in the file');inp.dataset.name=name;inp.dataset.account=name;});if(els.importPickHint)els.importPickHint.textContent='This file has '+groups.length+' accounts. Choose which to restore to this computer.';els.importAccounts.classList.remove('hidden');syncPickerConfirm(els.importAccountsRows);focusFirstPickerOption(els.importAccountsRows);return;}var names=groups.length?[groups[0].account||'']:[];return sendImport(gen,text,parsed,f.name,[0],names);}).catch(function(e){if(gen!==importGen)return;els.importInput.value='';showResult(els.backupResult,false,'Could not read the file.');});}
 function saveComputerName(name){return send({type:'qs2_setDeviceName',name:name}).then(function(r){if(!r.ok){showResult(els.computerNameResult,false,codeText(r.error,'That name could not be saved.'));return;}showResult(els.computerNameResult,true,name?('This computer is now named '+name+'.'):'Computer name cleared.');return loadStatus();});}
  // v2.8.42: when signed in to Backloggd, fill the connect username from a
  // Backloggd tab so the cloud page never asks for a name that is already
  // known. The options page has no content script, so the active tab (the
  // options page itself) is the wrong target: query the site tabs instead.
  function prefillUsernameFromTab(){
   if(!els.username||els.username.value)return;
   if(state.connected||boundUsername())return;
   try{
    chrome.tabs.query({url:['https://backloggd.com/*','https://www.backloggd.com/*']},function(tabs){
     var tab=tabs&&tabs[0];
     if(!tab||typeof tab.id!=='number')return;
     try{
      chrome.tabs.sendMessage(tab.id,{type:'bgd_qs_get_username'},function(res){
       if(chrome.runtime.lastError)return;
       var u=res&&res.username?String(res.username):null;
       if(u&&!els.username.value&&!state.connected&&!boundUsername())els.username.value=u;
      });
     }catch(_){}
    });
   }catch(_){}
  }
  function init(){
   if(els.version)els.version.textContent=manifestVersion();
   if(els.choiceLocal)els.choiceLocal.addEventListener('click',function(){state.settings.storageMode='local';syncControls();saveSettings({storageMode:'local'});});
   if(els.choiceSync)els.choiceSync.addEventListener('click',function(){state.settings.storageMode='sync';syncControls();saveSettings({storageMode:'sync'});});
   if(els.showOthers)els.showOthers.addEventListener('change',function(){saveSettings({showOthers:els.showOthers.checked});});
   if(els.shareRatings)els.shareRatings.addEventListener('change',function(){saveSettings({shareEnabled:els.shareRatings.checked});});
   if(els.verboseDebug)els.verboseDebug.addEventListener('change',function(){saveSettings({verboseDebug:els.verboseDebug.checked});if(els.copyDebugRow)els.copyDebugRow.classList.toggle('hidden',!els.verboseDebug.checked);});
   if(els.copyDebug)els.copyDebug.addEventListener('click',copyDebugLog);
   if(els.startChallenge)els.startChallenge.addEventListener('click',startChallenge);
   if(els.verifyChallenge)els.verifyChallenge.addEventListener('click',verifyChallenge);
   if(els.disconnect)els.disconnect.addEventListener('click',disconnect);
   if(els.refreshStatus)els.refreshStatus.addEventListener('click',function(){if(isBusy(els.refreshStatus))return;setRefreshBusy(true);loadStatus('qs2_checkSync').then(function(r){setRefreshBusy(false);if(!r||r.stale)return;if(!r.ok){var message=plainError(r.error,'Could not finish checking your sync status. Try again.');attentionShow(message);hide(els.syncResult);return;}if(state.status&&state.status.lastError){hide(els.syncResult);return;}attentionShow('');showResult(els.syncResult,true,'Sync status checked. Nothing new from the server.');},function(error){setRefreshBusy(false);attentionShow(plainError(error,'Could not finish checking your sync status. Try again.'));hide(els.syncResult);});});
   if(els.exportButton)els.exportButton.addEventListener('click',exportRatings);
   if(els.exportConfirm)els.exportConfirm.addEventListener('click',confirmExport);
   if(els.importInput)els.importInput.addEventListener('change',importRatings);
   if(els.importConfirm)els.importConfirm.addEventListener('click',confirmImport);
   if(els.claimCheckbox)els.claimCheckbox.addEventListener('change',function(){els.claimConfirm.disabled=!els.claimCheckbox.checked;});
   if(els.claimConfirm)els.claimConfirm.addEventListener('click',claimAsNewAccount);
   if(els.deleteAllLocal)els.deleteAllLocal.addEventListener('click',deleteAllRatings);
   if(els.deleteAllAccounts)els.deleteAllAccounts.addEventListener('click',forgetAllAccounts);
    if(els.deleteCloud)els.deleteCloud.addEventListener('click',deleteCloudAllAccounts);
   if(els.username)els.username.addEventListener('keydown',function(e){if(e.key==='Enter')startChallenge();});
   if(els.challengeToken)els.challengeToken.addEventListener('keydown',function(e){if(e.key==='Enter')verifyChallenge();});
   if(!ExportCore){if(els.exportButton)els.exportButton.disabled=true;if(els.importInput)els.importInput.disabled=true;showResult(els.backupResult,false,'Backup download and restore are unavailable. Reload the extension and try again.');}
   syncControls();loadSettings();loadStatus();prefillUsernameFromTab();
   var pendingRefresh=null;if(chrome.storage&&chrome.storage.onChanged){chrome.storage.onChanged.addListener(function(changes,area){if(area!=='local'||!hasWatchedStorageChange(changes))return;if(pendingRefresh)clearTimeout(pendingRefresh);pendingRefresh=setTimeout(function(){pendingRefresh=null;loadSettings();loadStatus();},150);});}
 }
 if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',init);else init();
})();
