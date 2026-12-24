#!/usr/bin/env node
// 호스팅 빌드(_site/) PWA 자산 주입. Node 내장 모듈만 쓴다.
//
//   node tools/build-pwa.mjs
//
// 1. _site/index.html 의 viewport 메타에 viewport-fit=cover 를 더하고(한 번만),
//    </head> 앞에 매니페스트 · Apple 아이콘/앱 메타 · 테마 색 · SW 등록 스크립트를 한 번만 넣는다.
//    </body> 앞에는 알림 켜기/끄기 플로팅 버튼(Web Push 구독 UI)을 한 번만 넣는다(http/https 에서만 노출).
// 2. 주입을 마친 _site/index.html 의 sha256 앞 12자로 sw.js 캐시 이름(__BUILD_HASH__)을 바꾼다.
// 3. docs/pwa/* 를 _site/ 로 복사한다(sw.js 는 치환해서 기록, push-admin.html 포함).
// 되풀이해서 돌려도 같은 결과다(idempotent).
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SRC = path.join(ROOT, 'docs', 'pwa')
const OUT = path.join(ROOT, '_site')
const INDEX = path.join(OUT, 'index.html')
const VIEWPORT_TAG = '<meta name="viewport" content="width=device-width, initial-scale=1">'
const VIEWPORT_FIT_TAG = '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">'
const MARKER = 'manifest.webmanifest'
const HEAD_SNIPPET = [
  '<link rel="manifest" href="manifest.webmanifest">',
  '<link rel="apple-touch-icon" sizes="180x180" href="icon-180.png">',
  '<meta name="apple-mobile-web-app-capable" content="yes">',
  '<meta name="apple-mobile-web-app-title" content="offidia">',
  '<meta name="apple-mobile-web-app-status-bar-style" content="default">',
  '<meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)">',
  '<meta name="theme-color" content="#191919" media="(prefers-color-scheme: dark)">',
  "<script>if((location.protocol==='https:'||location.protocol==='http:')&&'serviceWorker'in navigator){window.addEventListener('load',function(){navigator.serviceWorker.register('./sw.js').catch(function(){});});}</script>"
].join('\n')
const PUSH_UI_MARKER = 'offidia-push-ui'
// 우하단 작은 알림 구독 버튼(선택 UI). src/* 를 건드리지 않고 호스팅 빌드에만 주입한다.
// - 위치: 우하단 AI 채팅 버튼(.ai-fab: 40px, 데스크톱 inset-inline-end/bottom 18px · <=560px 12px) 바로 위에 8px 간격으로 띄워 겹치지 않게 둔다(inset-inline-end 라 RTL 도 대칭).
// - http/https 에서만 표시, localStorage 로 숨김(×), 미지원/키 미설정 시 안내 문구
// - 버튼 클릭 시에만 권한 요청(첫 방문에 팝업 없음)
const PUSH_UI_SNIPPET = `<style id="offidia-push-style">
#offidia-push-ui{position:fixed;inset-inline-end:18px;bottom:calc(66px + env(safe-area-inset-bottom,0px));z-index:2147483000;display:flex;align-items:center;gap:2px;font:13px/1.2 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Noto Sans KR",sans-serif;background:rgba(255,255,255,.92);color:#191919;border:1px solid rgba(0,0,0,.14);border-radius:999px;padding:2px;box-shadow:0 2px 10px rgba(0,0,0,.12);-webkit-backdrop-filter:blur(6px);backdrop-filter:blur(6px);opacity:.82;transition:opacity .15s}
#offidia-push-ui[hidden]{display:none}
#offidia-push-ui:hover,#offidia-push-ui:focus-within{opacity:1}
#offidia-push-toggle{appearance:none;border:0;background:transparent;color:inherit;font:inherit;padding:7px 10px;border-radius:999px;cursor:pointer;white-space:nowrap}
#offidia-push-toggle.on{background:#191919;color:#fff}
#offidia-push-toggle:disabled{opacity:.5;cursor:default}
#offidia-push-close{appearance:none;border:0;background:transparent;color:inherit;font:15px/1 inherit;padding:7px 9px;border-radius:999px;cursor:pointer;opacity:.6}
#offidia-push-close:hover{opacity:1}
#offidia-push-gear{appearance:none;border:0;background:transparent;color:inherit;font:13px/1 inherit;padding:7px 8px;border-radius:999px;cursor:pointer;opacity:.75}
#offidia-push-gear:hover{opacity:1}
#offidia-push-gear[hidden]{display:none}
#offidia-push-target{position:fixed;inset-inline-end:18px;bottom:calc(104px + env(safe-area-inset-bottom,0px));z-index:2147483000;width:min(280px,calc(100vw - 24px));box-sizing:border-box;font:13px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Noto Sans KR",sans-serif;background:#fff;color:#191919;border:1px solid rgba(0,0,0,.14);border-radius:14px;padding:12px;box-shadow:0 6px 24px rgba(0,0,0,.18)}
#offidia-push-target[hidden]{display:none}
#offidia-push-target label{display:block;font-weight:600;margin-bottom:6px}
#offidia-push-target .offidia-push-target-hint{color:#6b6b6b;font-size:11px;line-height:1.35;margin:6px 0 8px}
#offidia-push-target input{width:100%;box-sizing:border-box;font:13px/1.3 inherit;color:#191919;background:#fff;border:1px solid rgba(0,0,0,.2);border-radius:8px;padding:8px 9px;outline:none}
#offidia-push-target input:focus{border-color:#191919}
#offidia-push-target-status{min-height:16px;font-size:12px;color:#6b6b6b;margin:6px 0}
#offidia-push-target-status.err{color:#b3261e}
#offidia-push-target .offidia-push-target-actions{display:flex;gap:6px}
#offidia-push-target button{appearance:none;border:1px solid rgba(0,0,0,.16);background:transparent;color:inherit;font:13px/1.2 inherit;padding:7px 10px;border-radius:8px;cursor:pointer}
#offidia-push-target #offidia-push-target-save{background:#191919;color:#fff;border-color:#191919;font-weight:600}
#offidia-push-target button:disabled{opacity:.5;cursor:default}
#offidia-push-note{position:fixed;inset-inline-end:18px;bottom:calc(106px + env(safe-area-inset-bottom,0px));z-index:2147483000;max-width:min(280px,calc(100vw - 24px));font:13px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Noto Sans KR",sans-serif;background:#191919;color:#fff;border-radius:10px;padding:9px 11px;box-shadow:0 3px 12px rgba(0,0,0,.2)}
#offidia-push-note[hidden]{display:none}
@media (max-width:560px){#offidia-push-ui{inset-inline-end:12px;bottom:calc(60px + env(safe-area-inset-bottom,0px))}#offidia-push-target{inset-inline-end:12px;bottom:calc(98px + env(safe-area-inset-bottom,0px))}#offidia-push-note{inset-inline-end:12px;bottom:calc(100px + env(safe-area-inset-bottom,0px))}}
@media (prefers-color-scheme:dark){
#offidia-push-ui{background:rgba(25,25,25,.92);color:#fff;border-color:rgba(255,255,255,.18);box-shadow:0 2px 10px rgba(0,0,0,.4)}
#offidia-push-toggle.on{background:#fff;color:#191919}
#offidia-push-target{background:#191919;color:#fff;border-color:rgba(255,255,255,.18);box-shadow:0 6px 24px rgba(0,0,0,.5)}
#offidia-push-target .offidia-push-target-hint,#offidia-push-target-status{color:#a3a3a3}
#offidia-push-target-status.err{color:#ff8a80}
#offidia-push-target input{background:#151515;color:#fff;border-color:rgba(255,255,255,.24)}
#offidia-push-target input:focus{border-color:#fff}
#offidia-push-target button{border-color:rgba(255,255,255,.24)}
#offidia-push-target #offidia-push-target-save{background:#fff;color:#191919;border-color:#fff}
#offidia-push-note{background:#fff;color:#191919}
}
</style>
<div id="offidia-push-ui" hidden>
<button type="button" id="offidia-push-toggle" aria-pressed="false">🔔 알림 켜기</button><button type="button" id="offidia-push-gear" title="수신 대상 설정" aria-label="수신 대상 설정" hidden>⚙</button><button type="button" id="offidia-push-close" title="숨기기" aria-label="알림 버튼 숨기기">×</button>
</div>
<div id="offidia-push-target" hidden>
<label for="offidia-push-target-input">수신 대상 ID <span style="font-weight:400">(선택)</span></label>
<input type="text" id="offidia-push-target-input" maxlength="100" placeholder="닉네임·이메일·코드" autocomplete="off" autocapitalize="off" spellcheck="false">
<div class="offidia-push-target-hint">비워 두면 모든 알림을 받습니다. 발송자가 지정한 대상 ID와 같아야 특정 알림을 받습니다. 영문 소문자·숫자·. _ @ + - (최대 100자)</div>
<div id="offidia-push-target-status" role="status"></div>
<div class="offidia-push-target-actions">
<button type="button" id="offidia-push-target-save">저장</button>
<button type="button" id="offidia-push-target-clear">비우기</button>
<button type="button" id="offidia-push-target-close">닫기</button>
</div>
</div>
<div id="offidia-push-note" role="status" hidden></div>
<script>
(function(){
  'use strict';
  var box=document.getElementById('offidia-push-ui');
  if(!box) return;
  if(!(location.protocol==='https:'||location.protocol==='http:')) return;
  var HIDE_KEY='offidia:push-ui-hidden';
  try{ if(localStorage.getItem(HIDE_KEY)==='1') return; }catch(e){}
  box.hidden=false;
  var btn=document.getElementById('offidia-push-toggle');
  var closeBtn=document.getElementById('offidia-push-close');
  var gearBtn=document.getElementById('offidia-push-gear');
  var note=document.getElementById('offidia-push-note');
  var targetBox=document.getElementById('offidia-push-target');
  var targetInput=document.getElementById('offidia-push-target-input');
  var targetStatus=document.getElementById('offidia-push-target-status');
  var targetSave=document.getElementById('offidia-push-target-save');
  var targetClear=document.getElementById('offidia-push-target-clear');
  var targetClose=document.getElementById('offidia-push-target-close');
  var TARGET_KEY='offidia:push-target';
  var TARGET_RE=/^[a-z0-9._@+-]{1,100}$/;
  var noteTimer=0;
  function say(msg,ms){
    note.textContent=msg;
    note.hidden=false;
    clearTimeout(noteTimer);
    noteTimer=setTimeout(function(){ note.hidden=true; },ms||5000);
  }
  function supported(){
    return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  }
  function setState(on){
    btn.textContent=on?'🔔 알림 켜짐':'🔔 알림 켜기';
    btn.className=on?'on':'';
    btn.setAttribute('aria-pressed',on?'true':'false');
    gearBtn.hidden=!on;
    if(!on) closeTargetBox();
  }
  function readTarget(){
    try{ return (localStorage.getItem(TARGET_KEY)||'').trim(); }catch(e){ return ''; }
  }
  function writeTarget(value){
    try{ if(value) localStorage.setItem(TARGET_KEY,value); else localStorage.removeItem(TARGET_KEY); }catch(e){}
  }
  function sayTarget(msg,isErr){
    targetStatus.textContent=msg||'';
    targetStatus.className=isErr?'err':'';
  }
  function openTargetBox(){
    note.hidden=true;
    targetInput.value=readTarget();
    sayTarget('');
    targetBox.hidden=false;
    try{ targetInput.focus(); }catch(e){}
  }
  function closeTargetBox(){
    targetBox.hidden=true;
    sayTarget('');
  }
  function currentSubscription(){
    return navigator.serviceWorker.ready.then(function(reg){
      if(!reg||!reg.pushManager) throw new Error('서비스 워커가 준비되지 않았습니다.');
      return reg.pushManager.getSubscription();
    });
  }
  function saveTargetValue(raw){
    var normalized=String(raw||'').trim().toLowerCase();
    if(normalized && !TARGET_RE.test(normalized)){
      sayTarget('대상 ID 형식이 올바르지 않습니다. 영문 소문자·숫자·. _ @ + - (최대 100자)',true);
      return;
    }
    targetSave.disabled=true;
    targetClear.disabled=true;
    sayTarget('저장하는 중…');
    currentSubscription().then(function(sub){
      if(!sub) throw new Error('먼저 알림을 켜 주세요.');
      var json=sub.toJSON();
      var payload={endpoint:json.endpoint,keys:{p256dh:json.keys.p256dh,auth:json.keys.auth}};
      if(normalized) payload.target=normalized;
      return postJson('api/push/subscribe','POST',payload).then(function(res){
        if(!res.ok){
          return res.json().catch(function(){ return {}; }).then(function(data){
            throw new Error(data&&data.error?data.error:('HTTP '+res.status));
          });
        }
        writeTarget(normalized);
        targetInput.value=normalized;
        sayTarget(normalized?('수신 대상 ID를 "'+normalized+'" 로 저장했습니다.'):'수신 대상 ID를 비웠습니다. 모든 알림을 받습니다.');
      });
    }).catch(function(err){
      sayTarget(err&&err.message?err.message:'저장하지 못했습니다.',true);
    }).then(function(){ targetSave.disabled=false; targetClear.disabled=false; });
  }
  function toUint8(base64){
    var padding='='.repeat((4-base64.length%4)%4);
    var normalized=(base64+padding).replace(/-/g,'+').replace(/_/g,'/');
    var raw=atob(normalized);
    var out=new Uint8Array(raw.length);
    for(var i=0;i<raw.length;i++) out[i]=raw.charCodeAt(i);
    return out;
  }
  function postJson(url,method,body){
    return fetch(url,{method:method,headers:{'Content-Type':'application/json'},body:JSON.stringify(body),cache:'no-store'});
  }
  closeBtn.addEventListener('click',function(){
    try{ localStorage.setItem(HIDE_KEY,'1'); }catch(e){}
    box.hidden=true;
    note.hidden=true;
    closeTargetBox();
  });
  gearBtn.addEventListener('click',function(){
    if(targetBox.hidden) openTargetBox(); else closeTargetBox();
  });
  targetClose.addEventListener('click',closeTargetBox);
  targetSave.addEventListener('click',function(){ saveTargetValue(targetInput.value); });
  targetClear.addEventListener('click',function(){ targetInput.value=''; saveTargetValue(''); });
  targetInput.addEventListener('keydown',function(ev){
    if(ev.key==='Enter'){ ev.preventDefault(); saveTargetValue(targetInput.value); }
  });
  btn.addEventListener('click',function(){
    if(btn.disabled) return;
    if(!supported()){
      say('이 환경에서는 알림을 켤 수 없습니다. iPhone은 홈 화면에 추가한 앱에서만 알림을 지원합니다.',7000);
      return;
    }
    // 권한 요청은 사용자 클릭 처리 안에서 바로 시작해야 한다(iOS Safari 제스처 요구).
    var permissionPromise=null;
    if(Notification.permission==='default'){
      try{ permissionPromise=Notification.requestPermission(); }
      catch(e){ permissionPromise=Promise.resolve(Notification.permission); }
    }
    btn.disabled=true;
    var reg=null;
    Promise.resolve()
      .then(function(){
        return navigator.serviceWorker.ready.catch(function(){
          return navigator.serviceWorker.register('./sw.js').then(function(){ return navigator.serviceWorker.ready; });
        });
      })
      .then(function(readyReg){
        reg=readyReg;
        if(!reg||!reg.pushManager) throw new Error('서비스 워커가 준비되지 않았습니다.');
        return reg.pushManager.getSubscription();
      })
      .then(function(existing){
        if(existing){
          var endpoint=existing.endpoint;
          return existing.unsubscribe().then(function(){
            return postJson('api/push/subscribe','DELETE',{endpoint:endpoint}).catch(function(){});
          }).then(function(){
            setState(false);
            say('이 기기에서 알림을 껐습니다.');
          });
        }
        return fetch('api/push/public-key',{cache:'no-store'}).then(function(res){
          if(res.status===503){
            throw new Error('알림 발송이 아직 설정되지 않았습니다. (서버 VAPID 환경변수 필요)');
          }
          if(!res.ok) throw new Error('알림 설정을 확인하지 못했습니다. ('+res.status+')');
          return res.json();
        }).then(function(info){
          if(!info||!info.publicKey) throw new Error('알림 공개키가 비어 있습니다.');
          var ask=permissionPromise||Promise.resolve(Notification.permission);
          return ask.then(function(result){
            if(result!=='granted') throw new Error('알림 권한이 필요합니다. 브라우저 설정에서 알림을 허용해 주세요.');
            return reg.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:toUint8(info.publicKey)});
          });
        }).then(function(sub){
          var json=sub.toJSON();
          var subscribeBody={
            endpoint:json.endpoint,
            keys:{p256dh:json.keys.p256dh,auth:json.keys.auth}
          };
          var savedTarget=readTarget();
          if(savedTarget) subscribeBody.target=savedTarget;
          return postJson('api/push/subscribe','POST',subscribeBody).then(function(res){
            if(!res.ok){
              return sub.unsubscribe().catch(function(){}).then(function(){
                throw new Error('알림 등록에 실패했습니다. ('+res.status+')');
              });
            }
            setState(true);
            say(savedTarget?('알림이 켜졌습니다. 수신 대상: '+savedTarget):'알림이 켜졌습니다.');
          });
        });
      })
      .catch(function(err){
        say(err&&err.message?err.message:'알림 설정 중 문제가 생겼습니다.',7000);
      })
      .then(function(){ btn.disabled=false; });
  });
  if(supported()&&navigator.serviceWorker){
    navigator.serviceWorker.ready.then(function(reg){
      if(!reg||!reg.pushManager) return null;
      return reg.pushManager.getSubscription().then(function(sub){ setState(!!sub); });
    }).catch(function(){});
  } else {
    setState(false);
  }
})();
</script>`

function fail(msg) {
  console.error(`build-pwa: ${msg}`)
  process.exit(1)
}

if (!fs.existsSync(INDEX)) fail(`_site/index.html 이 없습니다. 먼저 tools/build.mjs 로 _site/index.html 을 만드세요.`)
if (!fs.existsSync(SRC)) fail(`docs/pwa 디렉터리가 없습니다.`)

// 1. _site/index.html 주입 (idempotent)
let html = fs.readFileSync(INDEX, 'utf8')
let changed = false

if (!html.includes('viewport-fit=cover')) {
  if (!html.includes(VIEWPORT_TAG)) fail(`_site/index.html 에서 viewport 메타를 찾지 못했습니다: ${VIEWPORT_TAG}`)
  html = html.replace(VIEWPORT_TAG, VIEWPORT_FIT_TAG)
  changed = true
}

if (!html.includes(MARKER)) {
  if (!html.includes('</head>')) fail('_site/index.html 에 </head> 가 없습니다.')
  html = html.replace('</head>', () => `${HEAD_SNIPPET}\n</head>`)
  changed = true
}

if (!html.includes(PUSH_UI_MARKER)) {
  // 실제 문서 끝의 </body> 는 마지막 것(내보내기 템플릿 문자열 안에도 </body> 가 있다).
  const bodyClose = html.lastIndexOf('</body>')
  if (bodyClose < 0) fail('_site/index.html 에 </body> 가 없습니다.')
  html = html.slice(0, bodyClose) + PUSH_UI_SNIPPET + '\n' + html.slice(bodyClose)
  changed = true
}

if (changed) fs.writeFileSync(INDEX, html)

// 2. 캐시 버전: 주입을 마친 _site/index.html 의 sha256 앞 12자
//    (주입 뒤의 파일로 계산해야 같은 빌드에 build-pwa 를 다시 돌려도 캐시 이름이 그대로다)
const hash = crypto.createHash('sha256').update(fs.readFileSync(INDEX)).digest('hex').slice(0, 12)
const cacheName = `offidia-pwa-${hash}`

// 3. docs/pwa/* 복사 (sw.js 는 해시 치환)
let copied = 0
for (const name of fs.readdirSync(SRC).sort()) {
  const from = path.join(SRC, name)
  if (!fs.statSync(from).isFile()) continue
  const to = path.join(OUT, name)
  if (name === 'sw.js') {
    const sw = fs.readFileSync(from, 'utf8')
    if (!sw.includes('__BUILD_HASH__')) fail('docs/pwa/sw.js 에 __BUILD_HASH__ 자리표시자가 없습니다.')
    fs.writeFileSync(to, sw.replaceAll('__BUILD_HASH__', hash))
  } else {
    fs.copyFileSync(from, to)
  }
  copied++
}

console.log(`PWA 주입 완료: cache=${cacheName}, 복사 ${copied}개 파일`)
