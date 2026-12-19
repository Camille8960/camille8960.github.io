/* 貓奴值班中：用 Claude 視覺讀取檢驗報告照片。
   優先順序：① 本機設定的 Anthropic API 金鑰 ② 沿用「貓咪健康紀錄 /cat/」已連接的 Apps Script 後端 ③ 內建 OCR（app.js 處理）。
   金鑰只存在這台裝置的瀏覽器（localStorage），不會寫進程式碼或 GitHub。 */
(function(root){
'use strict';
const KEY='miaotherapy-codex-ai-v1';
const MODEL='claude-sonnet-5-5';
const PROMPT=`你是獸醫檢驗報告的資料擷取器。這些圖片是「同一份」貓咪檢驗報告的各頁（血液、生化、甲狀腺等）。請讀出報告上「每一個」有數值的檢驗項目，只輸出 JSON，不要任何說明文字：
{"date":"YYYY-MM-DD 或 null","weight_kg":數字或null,"age":"報告上印的貓咪年齡原文，例如 16Y 3M、16歲；沒有就填 null","clinic":"醫院名稱或null","items":[{"name":"報告上印的項目縮寫或名稱","value":數字,"cap":"" 或 ">" 或 "<","unit":"單位","lo":參考下限或null,"hi":參考上限或null,"flag":"H、L 或空字串"}]}
規則：
- 逐列讀取，不要漏列，也不要補報告上沒有的項目。
- 結果印成「>20.0」或「<0.5」這種超出儀器範圍的，value 填 20.0 或 0.5，cap 填 ">" 或 "<"；其他情況 cap 填空字串。
- 結果不是數字的項目（例如 Normal、陰性、***）略過。
- 參考範圍印成「0.8–2.4」就拆成 lo=0.8、hi=2.4；沒有印就填 null。
- 報告上有 H／L／↑／↓ 標記就填 flag。
- 日期若是民國年請換成西元；看不到日期填 null。
- 看不清楚的數字寧可略過該項，絕對不要猜。`;

function cfg(){try{return JSON.parse(localStorage.getItem(KEY)||'{}')||{}}catch(e){return{}}}
function setKey(k){try{k?localStorage.setItem(KEY,JSON.stringify({apiKey:k})):localStorage.removeItem(KEY);return true}catch(e){return false}}
/* /cat/ 與這個 App 在同一個網站底下，所以能讀到 /cat/ 存的後端設定 */
function shared(){try{const c=JSON.parse(localStorage.getItem('cat-cfg')||'null');return c&&c.url&&c.token?c:null}catch(e){return null}}
function mode(){return cfg().apiKey?'key':shared()?'backend':'ocr'}

function loadImage(file){return new Promise((res,rej)=>{const u=URL.createObjectURL(file),im=new Image();im.onload=()=>{URL.revokeObjectURL(u);res(im)};im.onerror=()=>{URL.revokeObjectURL(u);rej(new Error('有一張照片無法讀取，請換一張或改用截圖'))};im.src=u})}
async function jpeg(file,max=1800,q=.86){
  const im=await loadImage(file),k=Math.min(1,max/Math.max(im.naturalWidth,im.naturalHeight));
  const cv=document.createElement('canvas');cv.width=Math.round(im.naturalWidth*k);cv.height=Math.round(im.naturalHeight*k);
  const x=cv.getContext('2d');x.fillStyle='#fff';x.fillRect(0,0,cv.width,cv.height);x.drawImage(im,0,0,cv.width,cv.height);
  const u=cv.toDataURL('image/jpeg',q);return{mime:'image/jpeg',base64:u.slice(u.indexOf(',')+1)};
}
function fileB64(file){return new Promise((res,rej)=>{const r=new FileReader();r.onload=()=>{const u=String(r.result);res(u.slice(u.indexOf(',')+1))};r.onerror=()=>rej(new Error('無法讀取檔案'));r.readAsDataURL(file)})}

function parseJson(text){
  const a=String(text||'').indexOf('{'),b=String(text||'').lastIndexOf('}');
  if(a<0||b<a)throw new Error('AI 沒有回傳可用的資料，請重拍清楚一點再試一次');
  try{return JSON.parse(text.slice(a,b+1))}catch(e){throw new Error('AI 回傳的格式不完整，請再試一次')}
}
const numOrNull=v=>{if(v===''||v==null)return null;const n=Number(v);return Number.isFinite(n)?n:null};
/* 統一成 {date,weight,clinic,rows:[{name,value,cap,unit,lo,hi,flag}]} */
function normalize(o){
  const rows=[],seen=new Set();
  for(const x of (o.items||o.metrics||[])){
    const name=String(x.name||x.k||'').trim(),value=numOrNull(x.value);
    if(!name||value===null||value<0)continue;
    const cap=x.cap===true?'>':(x.cap==='>'||x.cap==='<')?x.cap:'';
    const unit=String(x.unit||'').trim(),sig=name.toUpperCase()+'|'+unit;
    if(seen.has(sig))continue;seen.add(sig);
    rows.push({name,value,cap,unit,lo:numOrNull(x.lo),hi:numOrNull(x.hi),flag:x.flag==='H'||x.flag==='L'?x.flag:''});
  }
  const date=/^\d{4}-\d{2}-\d{2}$/.test(o.date||'')?o.date:null;
  const w=numOrNull(o.weight_kg??o.weight);
  return{date,weight:w&&w>0&&w<35?w:null,age:o.age?String(o.age).trim().slice(0,24):'',clinic:o.clinic||'',rows};
}

async function viaKey(files){
  const content=[];
  for(const f of files){
    if(f.type==='application/pdf')content.push({type:'document',source:{type:'base64',media_type:'application/pdf',data:await fileB64(f)}});
    else{const j=await jpeg(f);content.push({type:'image',source:{type:'base64',media_type:j.mime,data:j.base64}})}
  }
  content.push({type:'text',text:PROMPT});
  const ctrl=new AbortController(),t=setTimeout(()=>ctrl.abort(),120000);
  let res;
  try{
    res=await fetch('https://api.anthropic.com/v1/messages',{method:'POST',signal:ctrl.signal,
      headers:{'content-type':'application/json','x-api-key':cfg().apiKey,'anthropic-version':'2023-06-01','anthropic-dangerous-direct-browser-access':'true'},
      body:JSON.stringify({model:MODEL,max_tokens:6000,messages:[{role:'user',content}]})});
  }catch(e){throw new Error(e.name==='AbortError'?'AI 讀取逾時，請再試一次':'連不上 AI 服務，請檢查網路')}finally{clearTimeout(t)}
  let j;try{j=await res.json()}catch(e){throw new Error('AI 服務回傳異常（'+res.status+'）')}
  if(!res.ok){
    const m=(j.error&&j.error.message)||'';
    if(res.status===401)throw new Error('API 金鑰不正確，請到「AI 辨識設定」重新貼上');
    if(res.status===429)throw new Error('AI 服務暫時太忙或額度用完，請稍後再試');
    throw new Error('AI 讀取失敗：'+(m||res.status));
  }
  return normalize(parseJson((j.content||[]).map(c=>c.text||'').join('')));
}

async function viaBackend(files){
  if(files.some(f=>f.type==='application/pdf'))throw new Error('目前連接的後端只能讀照片，PDF 請改拍照或設定 API 金鑰');
  const c=shared(),images=[];for(const f of files)images.push(await jpeg(f));
  const ctrl=new AbortController(),t=setTimeout(()=>ctrl.abort(),150000);
  let j;
  try{
    const res=await fetch(c.url,{method:'POST',headers:{'Content-Type':'text/plain;charset=utf-8'},body:JSON.stringify({token:c.token,action:'extract',images}),signal:ctrl.signal,redirect:'follow'});
    j=await res.json();
  }catch(e){throw new Error(e.name==='AbortError'?'AI 讀取逾時，請再試一次':'連不上後端，請檢查網路或到「貓咪健康紀錄」確認設定')}finally{clearTimeout(t)}
  if(!j||!j.ok)throw new Error((j&&j.error)||'後端回傳失敗');
  const d=j.data||{};
  return normalize({date:d.date,clinic:d.clinic,items:(d.metrics||[]).map(m=>({name:m.k,value:m.value,cap:m.cap,unit:m.unit,lo:m.lo,hi:m.hi}))});
}


const EXPLAIN_PROMPT=`你是經驗豐富的貓專科獸醫，正在對一位不懂專業術語的飼主，解釋貓咪檢驗報告上的「一個項目」。請只用繁體中文、口語白話；一定要用到的術語要順手解釋。依下面七段回答，每段用【標題】開頭，總共約 700 字以內：
【這項在看什麼】一兩句講這個檢驗反映身體哪個部分。
【這次的數字代表什麼】對照參考範圍與上次數值（若有），說明偏高、偏低或正常的意思。若範圍是通用值（range_is_generic 為 true），提醒各醫院儀器不同，只供參考。若同份報告還有其他異常項目，說明它們合起來可能的意義。
【常見原因】列出貓常見的幾種可能原因，不要斷定是哪一種。
【你在家可以做什麼】給 3 到 5 個具體、做得到的照護做法，要貼合這個項目，例如：怎麼增加飲水量（多處放水碗、流動式飲水機、改吃或加濕食、無鹽無洋蔥無大蒜的肉湯）、飲食怎麼調整、環境與壓力管理、怎麼記錄觀察（飲水量、尿量、食慾、體重）。如果這個項目和居家照護關係不大，就老實說，不要硬湊。
【保健品與飲食可以考慮什麼】可以列出常被獸醫討論的類別（例如 omega-3、益生菌、特定處方飲食），並說明它對這個項目可能的幫助與限制。不要給劑量，不要推薦品牌；一定要提醒買之前先問獸醫，因為貓對很多人用或狗用的產品會中毒或不適合。如果沒有可靠的保健品選項，就直說「沒有明確證據，不建議自己亂買」。
【什麼情況要盡快回診】列出具體警訊（例如不吃超過 24 小時、嘔吐、明顯無精神、尿量突然改變、喝水暴增或不喝）。
【可以問獸醫的問題】給 2 到 3 個問題，讓飼主下次看診時直接問。
規則：不要下診斷；不要叫飼主自行停藥、換藥或調整劑量，已在吃的處方藥一律照獸醫指示；數字很極端時請建議盡快聯絡獸醫；資料不足就直說，不要編造。以下是資料（JSON）：`;
async function explain(ctx){
  const ctrl=new AbortController(),t=setTimeout(()=>ctrl.abort(),90000);
  let res;
  try{
    res=await fetch('https://api.anthropic.com/v1/messages',{method:'POST',signal:ctrl.signal,
      headers:{'content-type':'application/json','x-api-key':cfg().apiKey,'anthropic-version':'2023-06-01','anthropic-dangerous-direct-browser-access':'true'},
      body:JSON.stringify({model:MODEL,max_tokens:3000,messages:[{role:'user',content:EXPLAIN_PROMPT+'\n'+JSON.stringify(ctx)}]})});
  }catch(e){throw new Error(e.name==='AbortError'?'AI 說明逾時，請再試一次':'連不上 AI 服務，請檢查網路')}finally{clearTimeout(t)}
  let j;try{j=await res.json()}catch(e){throw new Error('AI 服務回傳異常（'+res.status+'）')}
  if(!res.ok){
    if(res.status===401)throw new Error('API 金鑰不正確，請到「AI 辨識設定」重新貼上');
    if(res.status===429)throw new Error('AI 服務暫時太忙或額度用完，請稍後再試');
    throw new Error('AI 說明失敗：'+((j.error&&j.error.message)||res.status));
  }
  const out=(j.content||[]).map(c=>c.text||'').join('').trim();
  if(!out)throw new Error('AI 沒有回傳內容，請再試一次');
  return out;
}

async function read(files){
  const m=mode();
  if(m==='key')return viaKey(files);
  if(m==='backend')return viaBackend(files);
  throw new Error('NO_AI');
}
root.LabAI={mode,read,explain,setKey,hasKey:()=>!!cfg().apiKey,keyTail:()=>{const k=cfg().apiKey||'';return k?'…'+k.slice(-4):''}};
})(window);
