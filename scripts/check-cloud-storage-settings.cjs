/** D09: exercise real Webview assets with synthetic receipts in an isolated Chrome profile. */
'use strict';
const fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os');
const assert=require('node:assert/strict');
const {pathToFileURL}=require('node:url');
const {browser,pageHtml}=require('./check-setup-draft.cjs');
const {html}=require('./check-provider-removal.cjs');
const chat=require('./check-chat-long-content.cjs');
const root=path.resolve(__dirname,'..');
const locales=['zh-cn','zh-tw','en','ja','ko','fr','de'];
function host(){
    const send=data=>window.dispatchEvent(new MessageEvent('message',{data}));
    const long='a'.repeat(60);
    const provider={name:'Vision',id:'p',baseUrl:'https://model.invalid',enabled:true,authMode:'none',apiType:'anthropic',updatedAt:1,autoFetchModels:false,models:[{modelId:'vision-'+long.repeat(2),enabled:true}]};
    const state={revision:2,profiles:[{id:'a',name:'Project images',region:'us-east-1',bucket:long,kind:'aws-s3',prefix:'images/',tested:true,hasCredentials:true,signedUrlTtlMinutes:60,onFailure:'inline'},
        {id:'b',name:'Studio',region:'auto',bucket:'team',kind:'s3-compatible',prefix:'photos/',endpoint:`https://${long}.${long}.invalid`,addressingStyle:'path-style',tested:false,hasCredentials:true,signedUrlTtlMinutes:23,onFailure:'stop'}],
        storageId:undefined,urlFetchEnabled:false};
    const metrics={previews:0,changes:0,lists:0,saves:0,tests:0,cancels:0,selections:0,removes:0,toggles:0,secret:false,policy:false,valid:false,verified:0,validTest:false};
    let last,failed='',language='zh-cn';
    function refresh(lang=language,providersOnly=false){language=lang;send({type:'state',providersOnly,payload:{resolvedLanguage:lang,configuredLanguage:lang,providers:[structuredClone(provider)]}});}
    const receipt=(id,ok,error,storageId)=>send({type:'cloudStorage/result',requestId:id,ok,error,state:ok?structuredClone(state):undefined,storageId:storageId||'a'});
    const testReply=(id,ok,publicRead=false,error='ACCESS_DENIED')=>send({type:'cloudStorage/result',requestId:id,ok,...(ok?{testId:'passed-'+id,publicRead}:{error})});
    window.fixture={metrics,refresh,fail:code=>{failed=code;},test:(ok,publicRead,error)=>testReply(last,ok,publicRead,error),late:()=>testReply(last,true,true),
        empty:()=>{state.profiles=[];delete state.storageId;delete state.retention;state.urlFetchEnabled=false;refresh();}};
    window.acquireVsCodeApi=()=>({postMessage(m){
        if(m.type==='ready')return refresh();
        if(m.type==='saveProvider'){
            metrics.policy=m.payload.provider.imageTransport==='inline';provider.imageTransport=m.payload.provider.imageTransport;
            refresh();send({type:'config/saveReceipt',ok:true,submissionId:m.submissionId});return;
        }
        if(!m.type.startsWith('cloudStorage/'))return;
        const {credentialInput,...publicFields}=m;
        metrics.secret ||= /secretRef|secretAccessKey|sessionToken|accessKeyId|credentials"|apiKey|fixture-private/.test(JSON.stringify(publicFields))
            || (credentialInput!==undefined && (!['cloudStorage/save','cloudStorage/test'].includes(m.type) || !['long-term','temporary'].includes(m.keyAction)));
        const {requestId:id,storageId}=m;
        if ('folderId' in m || m.type==='cloudStorage/grant' || m.type==='cloudStorage/revoke') throw Error('Unexpected workspace consent');
        const choose=id=>{
            if (!state.profiles.some(p=>p.id===id && p.tested && p.hasCredentials)) throw Error('Unverified destination');
            if (state.storageId!==id) state.retention={enabled:false,days:7,capable:id==='a'};
            state.storageId=id;
        };
        switch(m.type.slice(13)){
            case 'previewRetention':
                metrics.previews++;
                return queueMicrotask(()=>send({type:'cloudStorage/result',requestId:id,ok:true,state:structuredClone(state),impact:{count:13,total:19,bytes:12345678,previewId:'sample'}}));
            case 'retentionStatus':return queueMicrotask(()=>receipt(id,true));
            case 'saveRetention': {
                const policy=state.retention;
                if(m.enabled && (!policy.enabled || m.days<policy.days) && m.previewId!=='sample') throw Error('no preview');
                metrics.changes++;
                if(!failed) Object.assign(policy,{enabled:m.enabled,days:m.days,report:{last:Date.now(),next:Date.now()+3600000,deleted:8,missing:1,failed:1,deferred:3,paused:m.days===1}});
                break;
            }
            case 'list':metrics.lists++;break;
            case 'test':
                metrics.tests++;last=id;
                metrics.validTest=storageId==='b' ? m.keyAction==='keep' && !credentialInput && m.draft?.bucket==='team'
                    : !storageId && m.draft?.endpoint==='https://objects.invalid:9443' && m.keyAction==='temporary'
                        && credentialInput?.secretAccessKey==='fixture-private-key' && credentialInput.sessionToken==='fixture-private-session';
                return;
            case 'cancelTest':metrics.cancels++;return;
            case 'select':metrics.selections++;if (!failed) choose(storageId);break;
            case 'remove':
                metrics.removes++;state.profiles=state.profiles.filter(p=>p.id!==storageId);
                if(state.storageId===storageId){delete state.storageId;delete state.retention;state.urlFetchEnabled=false;}
                break;
            case 'urlFetch':
                if (typeof m.enabled!=='boolean' || Object.keys(m).some(k=>!['type','requestId','revision','enabled','storageId'].includes(k))) throw Error('Unexpected URL switch fields');
                metrics.toggles++;
                if (!failed) {if (m.enabled) choose(storageId);state.urlFetchEnabled=m.enabled;}
                break;
            case 'save':
                metrics.saves++;
                if (m.testId) {
                    if(m.testId!=='passed-'+last) throw Error('Stale test result');
                    if(!failed) {
                        metrics.verified++;
                        if(storageId==='b')Object.assign(state.profiles[1],{tested:true,publicRead:true});
                    }
                }
                if(storageId==='b')break;
                metrics.valid=m.draft.signedUrlTtlMinutes===17 && m.draft.onFailure==='stop' && m.draft.kind==='s3-compatible'
                    && m.keyAction==='temporary' && credentialInput?.accessKeyId==='fixture-private-id'
                    && credentialInput.secretAccessKey==='fixture-private-key' && credentialInput.sessionToken==='fixture-private-session'
                    && credentialInput.expiresAtMs>Date.now();
                break;
            default:throw Error('unexpected operation');
        }
        const error=failed;failed='';if(!error && m.type!=='cloudStorage/list') state.revision++;
        queueMicrotask(()=>receipt(id,!error,error,storageId));
    }});
}
function imageHost(){
    const send=message=>dispatchEvent(new MessageEvent('message',{data:{type:'from-extension',message}}));
    window.acquireVsCodeApi=()=>({getState:()=>({}),setState(){},postMessage({type,requestId}){
        if(type==='imageGeneration/configGet')queueMicrotask(()=>send({type:'imageGeneration/state',requestId,state:{config:{revision:1,enabled:true,source:'custom',modelId:'fixture',baseUrl:'https://example.invalid',authMode:'bearer',supportsPng:true},hasApiKey:false,providers:[]}}));
        if(type==='imageGeneration/tasksList')queueMicrotask(()=>send({type:'imageGeneration/taskUpdate',scopeId:'fixture',requestId,tasks:[]}));
    }});
}

// Real pages and native Chrome inputs. Only collect layout and state, never input text.
async function tab(driver,file,width,theme,evidence) {
    const {targetId}=await driver.command('Target.createTarget',{url:'about:blank'});
    const {sessionId}=await driver.command('Target.attachToTarget',{targetId,flatten:true});
    const cmd=(method,params)=>driver.command(method,params,sessionId);
    const ev=async expression=>{
        const r=await cmd('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});
        if (r.exceptionDetails) throw Error(`Browser exception at ${width}px: ${r.exceptionDetails.lineNumber}`);
        return r.result.value;
    };
    const check=async (expr,msg)=>{
        if (await ev(expr)) return;
        await shot('failed');
        console.error(await ev(`(()=>{const e=document.querySelector('.cloud-modal');return {width:innerWidth,overflow:document.documentElement.scrollWidth-innerWidth,focus:document.activeElement.id,over:[...document.querySelectorAll('#cloud-settings,.cloud-row,.cloud-fields,.cloud-modal,.cloud-model,.cloud-status')].filter(n=>n.scrollWidth>n.clientWidth+1).map(n=>[n.className,n.clientWidth,n.scrollWidth]),controls:e&&clearControls(),inputs:e&&[...e.querySelectorAll('input,select,button')].filter(n=>n.offsetWidth).map(n=>[n.id,...['x','y','right','bottom'].map(k=>Math.round(n.getBoundingClientRect()[k]))])}})()`));
        assert.fail(`${width}px/${theme}: ${msg}`);
    };
    const wait=async selector=>{
        const expr=`!!document.querySelector(${JSON.stringify(selector)})`;
        for(let i=0;i<120;i++) {if(await ev(expr))return;await new Promise(resolve=>setTimeout(resolve,24));}
        throw Error(`Missing: ${selector}`);
    };
    const pointer=async (selector,click=true)=>{
        const point=await ev(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)return null;
            e.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});const r=e.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;
            return e.contains(document.elementFromPoint(x,y))?{x,y}:null;})()`);
        assert.ok(point,`Unreachable at ${width}px: ${selector}`);
        await cmd('Input.dispatchMouseEvent',{type:'mouseMoved',...point});
        if(click) for(const type of ['mousePressed','mouseReleased']) await cmd('Input.dispatchMouseEvent',{type,...point,button:'left',clickCount:1});
    };
    const key=async (name,shift=false)=>{
        const code={Tab:9,Escape:27,Enter:13,Space:32,KeyT:84}[name];
        const text={Enter:'\r',Space:' ',KeyT:'t'}[name];
        for(const type of ['keyDown','keyUp']) await cmd('Input.dispatchKeyEvent',{type,key:name==='Enter'?name:text||name,code:name,
            windowsVirtualKeyCode:code,modifiers:shift?8:0,...(type==='keyDown'&&text?{text,unmodifiedText:text}:{})});
    };
    const set=async (id,value)=>ev(`(()=>{const el=document.getElementById(${JSON.stringify(id)});el.value=${JSON.stringify(value)};
        el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));})()`);
    const shot=async name=>{
        if (!evidence) return;
        await ev('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
        const {data}=await cmd('Page.captureScreenshot',{format:'png'});
        await fs.writeFile(path.join(evidence,`${name}-${width}-${theme}.png`),Buffer.from(data,'base64'));
    };
    await cmd('Emulation.setDeviceMetricsOverride',{width,height:850,deviceScaleFactor:1,mobile:false});
    if(theme==='hc')await cmd('Emulation.setEmulatedMedia',{features:[{name:'forced-colors',value:'active'},{name:'prefers-color-scheme',value:'dark'}]});
    await cmd('Page.navigate',{url:pathToFileURL(file).href});
    await wait(file.endsWith('chat.html')?'.composer-shortcut-bar':'.js-edit-provider');
    await ev(`(()=>{const light=${theme==='light'},hc=${theme==='hc'};document.body.classList.add(hc?'vscode-high-contrast':light?'vscode-light':'vscode-dark');
        const colors={'editor-background':light?'#fff':'#202124','sideBar-background':light?'#f6f7f8':'#28292a','editorWidget-background':light?'#f3f3f3':'#303133',
        'foreground':light?'#242424':'#eee','editor-foreground':light?'#242424':'#eee','descriptionForeground':light?'#555':'#ccc','panel-border':light?'#ccc':'#585858',
        'input-background':light?'#fff':'#333','input-foreground':light?'#222':'#eee','input-border':light?'#aaa':'#555','focusBorder':light?'#005a9e':'#69bfff',
        'errorForeground':light?'#a1260d':'#ff9898','button-background':'#1769a5','button-foreground':'#fff','button-secondaryBackground':light?'#e4e6e9':'#3a3c40',
        'button-secondaryHoverBackground':light?'#dadddf':'#4c5156','toolbar-hoverBackground':light?'#e3e9ee':'#45484d'};
        for(const [k,v] of Object.entries(colors))document.documentElement.style.setProperty('--vscode-'+k,v);
        window.$=s=>document.querySelector(s);window.fits=()=>document.documentElement.scrollWidth<=innerWidth+1 &&
          [...document.querySelectorAll('#cloud-settings,.cloud-row,.cloud-fields,.cloud-modal,.cloud-model,.cloud-status')].every(el=>el.scrollWidth<=el.clientWidth+1);
        window.styleOf=selector=>{const s=getComputedStyle($(selector));return [s.fontSize,s.padding,s.borderRadius,s.borderWidth].join('|');};
        window.clearControls=()=>{const scroller=$('.cloud-fields'),clip=scroller.getBoundingClientRect();
            const rects=[...document.querySelectorAll('.cloud-modal input,.cloud-modal select,.cloud-modal button')].filter(e=>e.getClientRects().length).map(e=>{
                const r=e.getBoundingClientRect();return scroller.contains(e)?{left:r.left,right:r.right,top:Math.max(r.top,clip.top),bottom:Math.min(r.bottom,clip.bottom)}:r;
            }).filter(r=>r.bottom>r.top);
            return clip.bottom<=$('.cloud-modal .modal-footer').getBoundingClientRect().top+1 && rects.every((a,i)=>rects.slice(i+1).every(b=>a.bottom<=b.top+1||b.bottom<=a.top+1||a.left>=b.right-1||a.right<=b.left+1));};
    })()`);
    return {ev,check,wait,pointer,key,set,shot,close:()=>driver.command('Target.closeTarget',{targetId})};
}
async function references(driver,dir,evidence) {
    const img=await tab(driver,path.join(dir,'chat.html'),760,'dark',evidence);
    await img.pointer('[data-role="composer-image-chip"]');await img.wait('.image-picker[open]');
    await img.check(`!!$('.image-picker__footer') && !!$('.image-picker__body')`,'image settings reference');
    await img.shot('reference-image');await img.key('Escape');await img.close();
    const setup=await tab(driver,path.join(dir,'wizard.html'),420,'dark',evidence);
    await setup.pointer('.js-edit-provider');
    await setup.check(`!!$('#setup-providers') && !$('#cloud-settings') && !$('#provider-image-transport') && !window.createCloudSettings`,'wizard boundary');
    await setup.key('Escape');await setup.close();
}

async function run(driver,dir,width,theme,evidence) {
    const {ev,check,wait,pointer,key,set,shot,close}=await tab(driver,path.join(dir,'config.html'),width,theme,evidence);
    await wait('#cloud-edit-a');
    await check(`fixture.metrics.lists===1 && !fixture.metrics.tests && !fixture.metrics.selections && !$('#cloud-folder') && !$('#cloud-destination') && !fixture.metrics.toggles && !$('#cloud-model') && !$('#cloud-toggle').checked && !$('#cloud-toggle').disabled`,'no model selection or auto-consent on mount');
    await check(`styleOf('[data-provider-id]')===styleOf('.cloud-row') && styleOf('.js-edit-provider')===styleOf('#cloud-edit-a')`,'card and action styling');
    await pointer('.js-edit-provider',false);await shot('reference-card');
    await pointer('.js-edit-provider');
    const reference=await ev(`JSON.stringify([styleOf('.modal'),styleOf('#provider-name'),styleOf('#btn-save-provider')])`);
    const referenceKey=await ev(`styleOf('#provider-api-key')`);
    await check(`document.activeElement.id==='provider-name' && !!$('#provider-image-transport')`,'provider editor');
    await shot('reference-provider');await key('Escape');
    for(const lang of locales) {
        await ev(`fixture.refresh('${lang}')`);
        await wait('#cloud-edit-a');
        await check(`document.documentElement.lang==='${lang}' && !!$('#cloud-settings h2').textContent && !$('#cloud-model') && !$('#cloud-folder') && !$('#cloud-destination') && !$('.cloud-url-fetch select') && !!$('#cloud-permission').textContent && !!$('#cloud-url-help').textContent && fits()`,'layout '+lang);
        await pointer('#cloud-edit-b');
        await check(`JSON.stringify([styleOf('.cloud-modal'),styleOf('#cloud-name'),styleOf('#cloud-save')])===${JSON.stringify(reference)} && document.activeElement.id==='cloud-name' && [...document.querySelectorAll('#cloud-form label')].every(l=>!!l.control)`,'reference controls '+lang);
        await check(`fits() && clearControls() && !$('#cloud-form input[type=password]') && $('#cloud-minutes').value==='23' && $('#cloud-credentials').value==='keep'`,'form layout '+lang);
        await key('Tab',true);await check(`document.activeElement.id==='cloud-save' && $('#cloud-save').getBoundingClientRect().bottom<=innerHeight`,'back tab footer');
        await key('Tab');await check(`document.activeElement.id==='cloud-name' && getComputedStyle($('#cloud-name')).outlineStyle!=='none'`,'tab focus');
        if(lang==='de'||lang==='zh-cn')await shot(`editor-${lang}`);
        await set('cloud-credentials','long-term');
        await check(`styleOf('#cloud-key-secret')===${JSON.stringify(referenceKey)} && !$('#cloud-key-id').value && !$('#cloud-key-secret').value && !$('#cloud-session') && fits() && clearControls()`,'empty replacement keys '+lang);
        await set('cloud-key-secret','fixture-private-unsaved');
        await set('cloud-credentials','temporary');
        await check(`!$('#cloud-key-secret').value && $('#cloud-expires').type==='datetime-local' && [...document.querySelectorAll('#cloud-key-fields label')].every(l=>!!l.control) && fits() && clearControls()`,'temporary fields '+lang);
        if(lang==='de'||lang==='zh-cn')await shot(`temporary-${lang}`);
        await set('cloud-credentials','clear');
        await check(`!$('#cloud-key-fields input') && $('#cloud-key-fields').hidden && $('#cloud-test').disabled && !$('#cloud-save').disabled`,'clear cannot test without credentials');
        await set('cloud-credentials','keep');
        await check(`!$('#cloud-key-fields input') && !fixture.metrics.saves`,'keep does not send or display stored values');
        await set('cloud-endpoint','https://changed.invalid');
        await check(`$('#cloud-credentials').value==='long-term' && $('#cloud-credentials option[value=keep]').disabled && !$('#cloud-key-id').value`,'new endpoint requires replacement');
        await set('cloud-key-secret','fixture-private-unsaved');await set('cloud-endpoint','https://changed-again.invalid');
        await check(`!$('#cloud-key-secret').value`,'endpoint edits clear unsaved credentials');
        await set('cloud-key-id','fixture-private-id');
        await ev(`window.detachedInput=$('#cloud-key-id');detachedInput.focus()`);
        await key('Escape');
        await check(`!$('.modal') && !detachedInput.value && document.activeElement.id==='cloud-edit-b'`,'discard key and restore focus');
    }
    await ev(`fixture.refresh('${width===320||width===1180?'de':'zh-cn'}')`);
    await pointer('#cloud-edit-b',false);
    await check(`$('#cloud-edit-b').matches(':hover') && fits() && !$('#cloud-destination') && !$('#cloud-folder') && !document.querySelector('[data-action=grant]')`,'hover and long storage endpoint');
    await shot('connections');
    await pointer('.cloud-url-fetch .switch-slider',false);await shot('single-destination');
    // Native select type-ahead works on macOS too, where Down opens a separate OS menu.
    if (width===420 || width===760) await ev(`fixture.refresh('en')`);
    await pointer('#cloud-add');
    await check(`$('#cloud-kind').value==='aws-s3' && $('#cloud-ttl').value==='60' && $('#cloud-failure').value==='inline'`,'default policy');
    await key('Tab');await key('KeyT');
    await check(`$('#cloud-kind').value==='tencent-cos' && $('#cloud-region').placeholder==='ap-guangzhou'`,'keyboard service selection');
    await set('cloud-ttl','1440');
    await pointer('#cloud-key-id');await key('Tab');
    await check(`document.activeElement.id==='cloud-key-secret' && $('#cloud-key-fields').previousElementSibling.contains($('#cloud-credentials')) && fits()`,'inline key tab order');
    await shot('cos-long');
    for(const kind of ['aws-s3','tencent-cos','aliyun-oss','s3-compatible']) {
        await set('cloud-key-id','fixture-private-id');await set('cloud-key-secret','fixture-private-key');
        await set('cloud-kind',kind);
        const labels=kind==='tencent-cos'?'SecretId,SecretKey':kind==='aliyun-oss'?'AccessKeyId,AccessKeySecret':'AccessKeyId,SecretAccessKey';
        await check(`[...document.querySelectorAll('#cloud-key-fields label')].map(l=>l.textContent).join(',')==='${labels}' && [...document.querySelectorAll('#cloud-key-fields input')].every(el=>el.type==='password' && el.required && !el.value && el.autocomplete==='new-password')`,'masked key labels and reset '+kind);
        await check(`$('#cloud-endpoint').disabled===${kind!=='s3-compatible'} && !!$('#cloud-addressing').offsetWidth===${kind==='s3-compatible'} && clearControls() && fits()`,'service fields '+kind);
    }
    for(const value of ['15','30','60','360','1440','custom']) {
        await set('cloud-ttl',value);await check(`$('#cloud-minutes').disabled===${value!=='custom'}`,'lifetime '+value);
    }
    for(const [id,value] of Object.entries({name:'Local fixture',bucket:'private-test',region:'auto',endpoint:'https://objects.invalid:9443',addressing:'path-style',failure:'stop',credentials:'temporary'})) await set('cloud-'+id,value);
    for (const value of ['9','1441','','10.5']) {
        await set('cloud-minutes',value);await pointer('#cloud-save');
        await check(`fixture.metrics.saves===0 && !$('#cloud-minutes').validity.valid`,'invalid lifetime');
    }
    await set('cloud-minutes','17');await pointer('#cloud-save');
    await check(`fixture.metrics.saves===0 && !$('#cloud-key-id').validity.valid`,'incomplete credentials');
    await set('cloud-key-id','fixture-private-id');await set('cloud-key-secret','fixture-private-key');
    await set('cloud-session','fixture-private-session');await set('cloud-expires','2001-01-01T12:00');
    await pointer('#cloud-save');
    await check(`fixture.metrics.saves===0 && document.activeElement.id==='cloud-expires' && !!$('#cloud-feedback').textContent`,'expired credentials');
    await pointer('#cloud-test');
    await check(`fixture.metrics.tests===0 && fixture.metrics.saves===0 && !$('#cloud-test').disabled`,'invalid form cannot probe');
    await set('cloud-expires','2099-05-01T12:00');
    await pointer('#cloud-test',false);
    await check(`$('#cloud-test').matches(':hover') && $('#cloud-test').nextElementSibling.id==='cloud-save' && styleOf('#cloud-test')===styleOf('#cloud-cancel') && fits() && clearControls()`,'test immediately before save');
    await pointer('#cloud-test');
    await check(`fixture.metrics.validTest && fixture.metrics.tests===1 && !fixture.metrics.saves && $('#cloud-save').disabled && !$('#cloud-form').inert && fits()`,'unsaved draft and pending test');
    await shot('testing');await key('Escape');await ev('fixture.late()');
    await check(`fixture.metrics.cancels===1 && !$('#cloud-save').disabled && !$('#cloud-feedback').hasAttribute('data-success') && $('#cloud-session').value.length>0`,'cancel preserves fields and ignores stale success');
    await pointer('#cloud-test');await ev('fixture.test(false)');
    await check(`!!$('#cloud-feedback[data-error]') && !$('#cloud-save').disabled && !fixture.metrics.saves && fits() && clearControls()`,'failed test leaves form open');
    await shot('probe-failed');
    await pointer('#cloud-test');await ev('fixture.test(true)');
    await check(`!!$('#cloud-feedback[data-success]') && !fixture.metrics.saves && !$('#cloud-save').disabled && fits() && clearControls()`,'successful probe remains unsaved');
    await shot('probe-ok');
    await set('cloud-name','Changed fixture');
    await check(`!$('#cloud-feedback[data-success]')`,'editing invalidates success');
    await set('cloud-name','Local fixture');await ev(`fixture.fail('CONFIG_CONFLICT')`);await pointer('#cloud-save');
    await check(`fixture.metrics.valid && fixture.metrics.saves===1 && !$('#cloud-form').inert && $('#cloud-name').value==='Local fixture' && $('#cloud-feedback').textContent.length>0 && fits()`,'CAS conflict and draft');
    await shot('conflict');
    await ev(`fixture.fail('SECRET_UNAVAILABLE')`);await pointer('#cloud-save');
    await check(`!!$('#cloud-feedback').textContent && $('#cloud-key-secret').value==='fixture-private-key' && !document.body.innerHTML.includes('fixture-private') && !localStorage.length && !sessionStorage.length`,'failed write keeps only the live fields');
    await check(`!fixture.metrics.verified && !!$('#cloud-feedback[data-error]')`,'changed draft cannot reuse proof');
    await pointer('#cloud-test');await ev('fixture.test(true)');
    await check(`!!$('#cloud-feedback[data-success]') && !$('#cloud-feedback[data-error]') && fixture.metrics.saves===2`,'successful retest removes error');
    await ev(`window.submittedFields=[...document.querySelectorAll('#cloud-key-fields input')]`);
    await pointer('#cloud-name');await key('Enter');await check(`!$('#cloud-form') && fixture.metrics.saves===3 && fixture.metrics.valid && submittedFields.every(el=>!el.value) && document.activeElement.id==='cloud-edit-a'`,'native submit clears all input values');
    await check(`!$('#cloud-test-b') && fixture.metrics.verified===1`,'new connection saved with proof; no card test');
    await pointer('#cloud-edit-b');await pointer('#cloud-test');
    await check(`fixture.metrics.validTest && $('#cloud-save').disabled && !$('#cloud-key-id') && fits()`,'recheck without returning saved credentials');
    await pointer('#cloud-test');await ev('fixture.late()');
    await check(`fixture.metrics.cancels===2 && !$('#cloud-save').disabled && !$('#cloud-feedback[data-success]')`,'cancel button discards late response');
    await pointer('#cloud-test');await set('cloud-name','Edited');await ev('fixture.late()');
    await check(`fixture.metrics.cancels===3 && !$('#cloud-feedback[data-success]') && $('#cloud-name').value==='Edited'`,'edit cancels a pending probe');
    await pointer('#cloud-test');await pointer('#cloud-cancel');await pointer('#cloud-edit-a');await ev('fixture.late()');
    await check(`fixture.metrics.cancels===4 && $('#cloud-kind').value==='aws-s3' && $('#cloud-feedback[data-hint]').textContent.includes('_probe/') && !$('#cloud-feedback[data-public]')`,'discard switched test');await key('Escape');
    await pointer('#cloud-edit-b');await pointer('#cloud-test');await ev('fixture.test(true,true)');
    await check(`!$('#cloud-destination') && !!$('#cloud-feedback[data-success][data-public]') && $('#cloud-access-note').hidden && $('#cloud-ttl').disabled && !$('#cloud-save').disabled && fixture.metrics.saves===3 && fits() && clearControls()`,'public read shows one nonblocking warning before save');
    await shot('public-read');
    await pointer('#cloud-save');await wait('#cloud-edit-b');
    await check(`fixture.metrics.verified===2 && !!$('#cloud-destination') && fixture.metrics.saves===4 && fixture.metrics.tests===8 && document.activeElement.id==='cloud-edit-b'`,'saved with proof, focus restored and no second test');
    await check(`!!$('[data-storage="b"] .cloud-public-note') && !$('[data-storage="b"] .cloud-info').textContent.includes('23 min') && fits()`,'saved public notice without misleading lifetime');
    for (const lang of locales) {
        await ev(`fixture.refresh('${lang}')`);await wait('#cloud-edit-b');
        await check(`!!$('[data-storage="b"] .cloud-public-note')?.textContent && fits()`,'public card long text '+lang);
    }
    await shot('public-card');
    await pointer('#cloud-edit-b');
    await check(`!$('#cloud-access-note').hidden && $('#cloud-ttl').disabled && $('#cloud-minutes').disabled && !$('#cloud-save').disabled && fits() && clearControls()`,'reopen public connection');
    await set('cloud-bucket','different');
    await check(`$('#cloud-access-note').hidden && !$('#cloud-ttl').disabled && !$('#cloud-minutes').disabled`,'different destination has no verified public mode');
    await key('Escape');
    await check(`$('#cloud-destination').value==='' && $('#cloud-toggle').disabled && fits()`,'no guess between multiple verified connections');
    await check(`Math.abs($('#cloud-destination').getBoundingClientRect().bottom-$('#cloud-reload').getBoundingClientRect().bottom)<=1`,'refresh aligns with destination');
    await set('cloud-destination','b');
    await wait('#cloud-cleanup');await check(`$('#cloud-cleanup').disabled && !$('#cloud-cleanup').checked && !$('#cloud-toggle').disabled && !$('#cloud-toggle').checked && fits()`,'selection does not enable uploads');
    await shot('unsupported');
    await set('cloud-destination','a');await wait('#cloud-cleanup');
    await check(`!$('#cloud-cleanup').disabled && !$('#cloud-cleanup').checked && !$('#cloud-days')`,'cleanup default off');
    for (const lang of locales) {
        await ev(`fixture.refresh('${lang}')`);await wait('#cloud-cleanup');await ev(`$('#cloud-cleanup').focus()`);await key('Space');
        await check(`document.activeElement.id==='cloud-days' && $('#cloud-days').value==='7' && [...$('#cloud-days').list.options].map(o=>o.value).join(',')==='1,3,7,15,30,90' && $('#cloud-apply').disabled && fits()`,'retention field '+lang);
        await pointer('#cloud-preview');
        await check(`$('#cloud-impact').textContent.includes('12345678') && !$('#cloud-apply').disabled && fits()`,'preview '+lang);
        await pointer('#cloud-reset');
    }
    await ev(`fixture.refresh('${width===320||width===1180?'de':'zh-cn'}')`);
    await pointer('.cloud-retention .switch-slider');
    for(const value of ['','0','0.5','366','7.5']) {
        await set('cloud-days',value);await check(`$('#cloud-preview').disabled && $('#cloud-apply').disabled`,'invalid retention');
    }
    await set('cloud-days','1');await pointer('#cloud-preview');await set('cloud-days','365');
    await check(`!$('#cloud-impact').textContent && $('#cloud-apply').disabled && !fixture.metrics.changes`,'edit invalidates preview');
    await pointer('#cloud-preview');await pointer('#cloud-apply',false);await shot('preview');
    await ev(`fixture.fail('NOT_CONFIRMED')`);await pointer('#cloud-apply');
    await check(`!$('#cloud-cleanup').checked && !$('#cloud-days')`,'reject confirmation');
    await pointer('.cloud-retention .switch-slider');await pointer('#cloud-preview');await pointer('#cloud-apply');
    await set('cloud-days','365');await check(`!$('#cloud-apply').disabled`,'extend without confirmation');await pointer('#cloud-apply');
    await pointer('#cloud-status-refresh');await check(`$('.cloud-report').textContent.includes('8') && fits()`,'refresh counts');await shot('report');
    await set('cloud-days','1');await check(`$('#cloud-apply').disabled`,'shortening requires preview');await pointer('#cloud-preview');await pointer('#cloud-apply');
    await check(`!!$('.cloud-report') && fits()`,'paused status');await shot('paused');
    await pointer('.cloud-retention .switch-slider');await check(`!$('#cloud-cleanup').checked && $('#cloud-destination').value==='a'`,'disable without revoke');
    const switchSelector='.cloud-url-fetch .switch-slider';
    await pointer(switchSelector,false);
    await check(`!$('#cloud-model') && !$('.cloud-url-fetch select') && !$('#cloud-toggle').disabled && !$('#cloud-toggle').checked && $("${switchSelector}").matches(':hover') && fits()`,'URL toggle without model selection');
    await shot('url-off');
    await pointer(switchSelector);
    await check(`$('#cloud-toggle').checked && fixture.metrics.toggles===1 && document.activeElement.id==='cloud-toggle' && fits()`,'single click enables URL fetching');
    await ev(`fixture.fail('NOT_CONFIRMED')`);await set('cloud-destination','b');
    await check(`$('#cloud-toggle').checked && $('#cloud-destination').value==='a' && !$('#cloud-cleanup').disabled`,'cancelled switch keeps active destination');
    await set('cloud-destination','b');
    await check(`$('#cloud-toggle').checked && $('#cloud-destination').value==='b' && $('#cloud-cleanup').disabled && !$('#cloud-folder') && fits()`,'global destination changed, no workspace picker');
    await ev(`fixture.refresh('zh-cn')`);await wait('#cloud-toggle');
    await check(`$('#cloud-toggle').checked && $('#cloud-permission').textContent.includes('URL') && $('#cloud-url-help').textContent.includes('所有受信任的工作区') && fits()`,'host state persisted');
    await pointer(switchSelector,false);await shot('url-on');
    await pointer('.js-edit-provider');await set('provider-image-transport','inline');await pointer('#btn-save-provider');
    await check(`fixture.metrics.policy && !$('#cloud-toggle').disabled && $('#cloud-toggle').checked`,'provider force-inline leaves global toggle alone');
    await ev(`$('#cloud-toggle').focus()`);await key('Space');await check(`!$('#cloud-toggle').checked && fixture.metrics.toggles===2`,'keyboard disables URL fetching');
    await ev(`fixture.fail('CONFIG_CONFLICT')`);await pointer(switchSelector);
    await check(`!$('#cloud-toggle').checked && !$('#cloud-toggle').disabled && !!$('.cloud-settings [data-error]') && fits()`,'failed switch write restores previous value');
    await pointer('#cloud-remove-b');await check(`!$('#cloud-edit-b') && fixture.metrics.removes===1`,'deletion');
    await check(`!fixture.metrics.secret && !localStorage.length && !sessionStorage.length && fixture.metrics.selections===4 && !$('#cloud-destination') && !$('#cloud-toggle').checked`,'no credential draft or implicit grant');
    await pointer(switchSelector);
    await check(`$('#cloud-toggle').checked && !$('#cloud-destination') && !$('#cloud-folder') && !!$('[data-storage="a"] #cloud-cleanup') && fits()`,'single verified connection needs only the global switch');
    await pointer(switchSelector);
    await ev(`fixture.empty()`);await check(`!!$('.cloud-settings .empty') && !$('#cloud-folder') && $('#cloud-toggle').disabled && fits()`,'empty connections disable URL fetching');
    await ev(`fixture.refresh('en',true)`);await pointer('.js-edit-provider');
    await check(`!$('#cloud-settings') && !$('#provider-image-transport')`,'provider-only boundary');
    await close();
    console.log(JSON.stringify({width,theme,languages:locales.length,ok:true}));
}

async function main(){
    const dir=await fs.mkdtemp(path.join(os.tmpdir(),'cloud-settings-'));
    const evidence=process.argv[2] && path.resolve(process.argv[2]);
    let driver;
    try {
        if(evidence)await fs.mkdir(evidence,{recursive:true});
        await fs.writeFile(path.join(dir,'config.html'),html(root,host));
        await fs.writeFile(path.join(dir,'wizard.html'),pageHtml(root));
        await fs.writeFile(path.join(dir,'theme.css'),':root{--vscode-font-family:system-ui;--vscode-font-size:13px}');
        await fs.writeFile(path.join(dir,'chat.html'),await chat.html(imageHost));
        driver=browser(dir);
        await references(driver,dir,evidence);
        for(const width of [320,420,760,1180]) for(const theme of ['dark','light','hc']) await run(driver,dir,width,theme,evidence);
    } finally {if(driver) await driver.close();await fs.rm(dir,{recursive:true,force:true,maxRetries:3});}
}
main().catch(error=>{console.error(error.message);process.exitCode=1;});
