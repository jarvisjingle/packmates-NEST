const ISSUER="https://tight-paper-eaa4.cloudflareaccess.com";
const AUDIENCE="739a4a6170d8c7c6e2b217026f866351a6f922486e32d9ee31fad7ed8a3eafa2";
const RELEASE="0.1.4-stage";
const AGE_BANDS=new Set(["6-9","10-12","13-15","16-17"]);
const PLATFORMS=new Set(["android","ios","windows","macos","linux","router","other"]);
const HEAD={"content-type":"application/json; charset=utf-8","cache-control":"no-store","x-content-type-options":"nosniff","referrer-policy":"no-referrer","x-frame-options":"DENY"};
const json=(x,s=200)=>new Response(JSON.stringify(x),{status:s,headers:HEAD});
const b64u=s=>{let x=s.replace(/-/g,"+").replace(/_/g,"/");while(x.length%4)x+="=";return atob(x)};
const part=s=>JSON.parse(new TextDecoder().decode(Uint8Array.from(b64u(s),c=>c.charCodeAt(0))));
const hex=b=>[...new Uint8Array(b)].map(x=>x.toString(16).padStart(2,"0")).join("");
const uid=()=>crypto.randomUUID();
async function digest(s){return hex(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(s)))}
async function verifyAccess(req){
 const token=req.headers.get("Cf-Access-Jwt-Assertion");if(!token)throw Error("ACCESS_TOKEN_REQUIRED");
 const p=token.split(".");if(p.length!==3)throw Error("ACCESS_TOKEN_INVALID");
 const h=part(p[0]),c=part(p[1]);if(h.alg!=="RS256"||typeof h.kid!=="string")throw Error("ACCESS_TOKEN_ALGORITHM_INVALID");
 if(c.iss!==ISSUER||typeof c.sub!=="string"||!c.sub||c.sub.length>512)throw Error("ACCESS_TOKEN_CLAIMS_INVALID");
 const a=Array.isArray(c.aud)?c.aud:[c.aud];if(!a.includes(AUDIENCE))throw Error("ACCESS_TOKEN_AUDIENCE_INVALID");
 const n=Math.floor(Date.now()/1000);if(!Number.isFinite(c.exp)||c.exp<=n||!Number.isFinite(c.iat)||c.iat>n+60||(c.nbf!==undefined&&(!Number.isFinite(c.nbf)||c.nbf>n+30))||c.exp-c.iat>46800)throw Error("ACCESS_TOKEN_TIME_INVALID");
 const r=await fetch(ISSUER+"/cdn-cgi/access/certs",{cf:{cacheTtl:300,cacheEverything:true}});if(!r.ok)throw Error("ACCESS_JWKS_UNAVAILABLE");
 const jwks=await r.json(),j=(jwks.keys||[]).find(k=>k.kid===h.kid&&k.kty==="RSA"&&k.use!=="enc");if(!j)throw Error("ACCESS_SIGNING_KEY_NOT_FOUND");
 const key=await crypto.subtle.importKey("jwk",j,{name:"RSASSA-PKCS1-v1_5",hash:"SHA-256"},false,["verify"]);
 if(!await crypto.subtle.verify("RSASSA-PKCS1-v1_5",key,Uint8Array.from(b64u(p[2]),c=>c.charCodeAt(0)),new TextEncoder().encode(p[0]+"."+p[1])))throw Error("ACCESS_SIGNATURE_INVALID");
 return c;
}
async function principalFor(req,db){
 const c=await verifyAccess(req),issuer=c.iss,subject=c.sub;
 let i=await db.prepare("SELECT principal_id FROM parent_identities WHERE issuer=? AND subject=?").bind(issuer,subject).first();
 let pid=i?.principal_id;
 if(!pid){
  pid="cf_"+await digest(issuer+"\n"+subject);
  await db.batch([
   db.prepare("INSERT OR IGNORE INTO parent_accounts(principal_id,status) VALUES(?,'active')").bind(pid),
   db.prepare("INSERT OR IGNORE INTO parent_identities(identity_id,principal_id,provider,issuer,subject) VALUES(?,?,'cloudflare_access',?,?)").bind(uid(),pid,issuer,subject)
  ]);
  i=await db.prepare("SELECT principal_id FROM parent_identities WHERE issuer=? AND subject=?").bind(issuer,subject).first();
  if(!i?.principal_id)throw Error("IDENTITY_LINK_FAILED");pid=i.principal_id;
 }
 const a=await db.prepare("SELECT status FROM parent_accounts WHERE principal_id=?").bind(pid).first();
 if(!a||a.status!=="active")throw Error("PARENT_ACCOUNT_NOT_ACTIVE");
 return {principalId:pid};
}
async function family(db,fid,pid,write){
 const x=await db.prepare("SELECT f.family_id,f.display_label,f.status,m.role,m.status AS member_status FROM families f JOIN family_members m ON m.family_id=f.family_id WHERE f.family_id=? AND m.principal_id=?").bind(fid,pid).first();
 if(!x||x.status!=="active"||x.member_status!=="active"||(write&&!["parent","guardian"].includes(x.role)))return null;return x;
}
async function body(req,max=8192){
 const t=new TextDecoder().decode(await readBytesLimited(req,max));try{return JSON.parse(t)}catch{throw Error("INVALID_JSON")}
}
async function readBytesLimited(req,max){
 const declared=Number(req.headers.get("content-length")||0);
 if(Number.isFinite(declared)&&declared>max)throw Error("BODY_TOO_LARGE");
 if(!req.body)return new Uint8Array();
 const reader=req.body.getReader(),parts=[];let size=0;
 try{
  while(true){const p=await reader.read();if(p.done)break;size+=p.value.byteLength;if(size>max){try{await reader.cancel()}catch{}throw Error("BODY_TOO_LARGE")}parts.push(p.value);}
 }finally{try{reader.releaseLock()}catch{}}
 const bytes=new Uint8Array(size);let at=0;for(const p of parts){bytes.set(p,at);at+=p.byteLength;}return bytes;
}

function label(s,max){return typeof s==="string"&&s.trim().length>0&&s.trim().length<=max&&!/[\u0000-\u001f\u007f]/.test(s)}
async function audit(db,fid,pid,kind,did=null){await db.prepare("INSERT INTO family_audit_events(event_id,family_id,actor_principal_id,device_id,event_type) VALUES(?,?,?,?,?)").bind(uid(),fid,pid,did,kind).run()}
async function listFamilies(db,pid){const q=await db.prepare("SELECT f.family_id,f.display_label,f.status,f.created_at,m.role FROM families f JOIN family_members m ON m.family_id=f.family_id WHERE m.principal_id=? AND m.status='active' AND f.status='active' ORDER BY f.created_at").bind(pid).all();return q.results||[]}
async function api(req,env,p){
 const db=env.NEST_POLICY,u=new URL(req.url),path=u.pathname,method=req.method,pid=p.principalId;
 if(path==="/api/me"&&method==="GET")return json({principal:{id:pid},families:await listFamilies(db,pid)});
 if(path==="/api/families"&&method==="GET")return json({families:await listFamilies(db,pid)});
 if(path==="/api/families"&&method==="POST"){
  const b=await body(req);if(b.displayLabel!==undefined&&!label(b.displayLabel,80))return json({error:"INVALID_DISPLAY_LABEL"},400);
  const q=await db.prepare("SELECT policy_version FROM policy_sets WHERE status='active' ORDER BY activated_at DESC LIMIT 1").first();if(!q)return json({error:"ACTIVE_POLICY_UNAVAILABLE"},503);
  const fid=uid();await db.batch([
   db.prepare("INSERT INTO families(family_id,owner_principal_id,display_label) VALUES(?,?,?)").bind(fid,pid,b.displayLabel?.trim()||null),
   db.prepare("INSERT INTO policy_assignments(assignment_id,family_id,child_profile_id,policy_version,updated_by_principal_id) VALUES(?,?,NULL,?,?)").bind(uid(),fid,q.policy_version,pid),
   db.prepare("INSERT INTO family_audit_events(event_id,family_id,actor_principal_id,event_type) VALUES(?,?,?,'family_created')").bind(uid(),fid,pid)
  ]);return json({family:{familyId:fid,displayLabel:b.displayLabel?.trim()||null,status:"active"},policyVersion:q.policy_version},201);
 }
 let m=path.match(/^\/api\/families\/([0-9a-f-]{36})$/i);
 if(m&&method==="GET"){
  const fid=m[1],f=await family(db,fid,pid,false);if(!f)return json({error:"FAMILY_NOT_FOUND"},404);
  const [c,d,a]=await Promise.all([
   db.prepare("SELECT child_profile_id,display_label,age_band,status,created_at,updated_at FROM child_profiles WHERE family_id=? ORDER BY created_at").bind(fid).all(),
   db.prepare("SELECT device_id,child_profile_id,platform,status,device_label,app_version,created_at,last_seen_at FROM devices WHERE family_id=? ORDER BY created_at").bind(fid).all(),
   db.prepare("SELECT policy_version,updated_at FROM policy_assignments WHERE family_id=? AND child_profile_id IS NULL").bind(fid).first()
  ]);return json({family:{familyId:f.family_id,displayLabel:f.display_label,status:f.status,role:f.role},children:c.results||[],devices:d.results||[],defaultPolicy:a||null});
 }
 m=path.match(/^\/api\/families\/([0-9a-f-]{36})\/children$/i);
 if(m&&method==="POST"){
  const fid=m[1],f=await family(db,fid,pid,true);if(!f)return json({error:"FAMILY_NOT_FOUND_OR_FORBIDDEN"},404);
  const b=await body(req);if(!AGE_BANDS.has(b.ageBand))return json({error:"INVALID_AGE_BAND"},400);if(b.displayLabel!==undefined&&!label(b.displayLabel,48))return json({error:"INVALID_DISPLAY_LABEL"},400);
  const cid=uid();await db.prepare("INSERT INTO child_profiles(child_profile_id,family_id,display_label,age_band) VALUES(?,?,?,?)").bind(cid,fid,b.displayLabel?.trim()||null,b.ageBand).run();await audit(db,fid,pid,"child_profile_created");
  return json({child:{childProfileId:cid,displayLabel:b.displayLabel?.trim()||null,ageBand:b.ageBand,status:"active"}},201);
 }
 m=path.match(/^\/api\/families\/([0-9a-f-]{36})\/children\/([0-9a-f-]{36})$/i);
 if(m&&method==="PATCH"){
  const fid=m[1],cid=m[2],f=await family(db,fid,pid,true);if(!f)return json({error:"FAMILY_NOT_FOUND_OR_FORBIDDEN"},404);
  const b=await body(req),old=await db.prepare("SELECT status,display_label FROM child_profiles WHERE family_id=? AND child_profile_id=?").bind(fid,cid).first();if(!old)return json({error:"CHILD_NOT_FOUND"},404);if(old.status==="deleted")return json({error:"CHILD_PROFILE_DELETED"},409);
  const lb=b.displayLabel===undefined?undefined:(b.displayLabel===null?null:(label(b.displayLabel,48)?b.displayLabel.trim():false));if(lb===false)return json({error:"INVALID_DISPLAY_LABEL"},400);
  if(b.ageBand!==undefined&&!AGE_BANDS.has(b.ageBand))return json({error:"INVALID_AGE_BAND"},400);if(b.status!==undefined&&!["active","paused","deleted"].includes(b.status))return json({error:"INVALID_CHILD_STATUS"},400);
  await db.prepare("UPDATE child_profiles SET display_label=?,age_band=COALESCE(?,age_band),status=?,updated_at=CURRENT_TIMESTAMP WHERE family_id=? AND child_profile_id=?").bind(lb===undefined?old.display_label:lb,b.ageBand||null,b.status||old.status,fid,cid).run();await audit(db,fid,pid,"child_profile_updated");
  return json({updated:true,childProfileId:cid,status:b.status||old.status});
 }
 m=path.match(/^\/api\/families\/([0-9a-f-]{36})\/enrollment-challenges$/i);
 if(m&&method==="POST"){
  const fid=m[1],f=await family(db,fid,pid,true);if(!f)return json({error:"FAMILY_NOT_FOUND_OR_FORBIDDEN"},404);const b=await body(req);
  if(b.platform!==undefined&&!PLATFORMS.has(b.platform))return json({error:"INVALID_DEVICE_PLATFORM"},400);if(b.deviceLabel!==undefined&&!label(b.deviceLabel,80))return json({error:"INVALID_DEVICE_LABEL"},400);
  if(typeof b.childProfileId!=="string"||!b.childProfileId)return json({error:"CHILD_PROFILE_REQUIRED"},400);const c=await db.prepare("SELECT child_profile_id FROM child_profiles WHERE family_id=? AND child_profile_id=? AND status='active'").bind(fid,b.childProfileId).first();if(!c)return json({error:"ACTIVE_CHILD_PROFILE_REQUIRED"},400)
  const bytes=new Uint8Array(32);crypto.getRandomValues(bytes);let raw="";for(const x of bytes)raw+=String.fromCharCode(x);const code=btoa(raw).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,""),exp=new Date(Date.now()+600000).toISOString();
  await db.prepare("INSERT INTO device_enrollment_challenges(challenge_id,family_id,child_profile_id,created_by_principal_id,challenge_hash,expires_at) VALUES(?,?,?,?,?,?)").bind(uid(),fid,b.childProfileId||null,pid,await digest(code),exp).run();return json({enrollmentCode:code,expiresAt:exp,oneTime:true,deviceApi:"https://nest-device-api-stage.cloudlab-1212.workers.dev/v1/enroll"},201);
 }
 m=path.match(/^\/api\/families\/([0-9a-f-]{36})\/devices$/i);
 if(m&&method==="GET"){const f=await family(db,m[1],pid,false);if(!f)return json({error:"FAMILY_NOT_FOUND"},404);const q=await db.prepare("SELECT d.device_id,d.child_profile_id,cp.display_label AS child_label,cp.age_band,d.platform,d.status,d.device_label,d.app_version,d.created_at,d.last_seen_at,d.revoked_at FROM devices d LEFT JOIN child_profiles cp ON cp.child_profile_id=d.child_profile_id WHERE d.family_id=? ORDER BY d.created_at").bind(m[1]).all();return json({devices:q.results||[]})}
 m=path.match(/^\/api\/families\/([0-9a-f-]{36})\/devices\/([0-9a-f-]{36})\/revoke$/i);
 if(m&&method==="POST"){const fid=m[1],did=m[2],f=await family(db,fid,pid,true);if(!f)return json({error:"FAMILY_NOT_FOUND_OR_FORBIDDEN"},404);const r=await db.prepare("UPDATE devices SET status='revoked',revoked_at=?,updated_at=CURRENT_TIMESTAMP WHERE family_id=? AND device_id=? AND status<>'revoked'").bind(new Date().toISOString(),fid,did).run();if(!r.meta?.changes)return json({error:"DEVICE_NOT_FOUND_OR_ALREADY_REVOKED"},404);await audit(db,fid,pid,"device_revoked",did);return json({revoked:true,deviceId:did})}

 m=path.match(/^\/api\/families\/([0-9a-f-]{36})\/policy-assignment$/i);
 if(m&&(method==="GET"||method==="PUT")){
  const fid=m[1],f=await family(db,fid,pid,method==="PUT");if(!f)return json({error:"FAMILY_NOT_FOUND_OR_FORBIDDEN"},404);
  if(method==="GET"){const q=await db.prepare("SELECT assignment_id,child_profile_id,policy_version,updated_at FROM policy_assignments WHERE family_id=? ORDER BY child_profile_id").bind(fid).all();return json({assignments:q.results||[]})}
  const b=await body(req);if(typeof b.policyVersion!=="string"||b.policyVersion.length>128)return json({error:"INVALID_POLICY_VERSION"},400);
  const active=await db.prepare("SELECT policy_version FROM policy_sets WHERE policy_version=? AND status='active'").bind(b.policyVersion).first();if(!active)return json({error:"POLICY_VERSION_NOT_ACTIVE"},400);
  const cid=b.childProfileId||null;
  if(cid!==null){const c=await db.prepare("SELECT child_profile_id FROM child_profiles WHERE family_id=? AND child_profile_id=? AND status='active'").bind(fid,cid).first();if(!c)return json({error:"ACTIVE_CHILD_PROFILE_REQUIRED"},400)}
  const old=await db.prepare("SELECT assignment_id FROM policy_assignments WHERE family_id=? AND child_profile_id IS ?").bind(fid,cid).first();
  if(old)await db.prepare("UPDATE policy_assignments SET policy_version=?,updated_by_principal_id=?,updated_at=CURRENT_TIMESTAMP WHERE assignment_id=?").bind(b.policyVersion,pid,old.assignment_id).run();
  else await db.prepare("INSERT INTO policy_assignments(assignment_id,family_id,child_profile_id,policy_version,updated_by_principal_id) VALUES(?,?,?,?,?)").bind(uid(),fid,cid,b.policyVersion,pid).run();
  await audit(db,fid,pid,"policy_assigned");return json({assigned:true,policyVersion:b.policyVersion,childProfileId:cid});
 }

 return json({error:"NOT_FOUND"},404);
}
const PAGE=n=>'<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>NEST Parent Portal</title><style>body{font:16px system-ui;max-width:820px;margin:32px auto;padding:0 16px}.row{display:flex;gap:8px;align-items:center;margin:6px 0}.card{border:1px solid #8888;border-radius:12px;padding:14px;margin:14px 0}input,select,button{font:inherit;padding:8px;margin:4px;border:1px solid #8888;border-radius:7px}button{cursor:pointer}.muted{opacity:.7}</style></head><body><h1>NEST Parent Portal</h1><p class="muted">Staging preview · Email OTP protected</p><section class="card"><h2>Create family</h2><input id="label" maxlength="80" placeholder="Family name (optional)"><button id="create">Create</button></section><main id="families">Loading…</main><p class="muted">Engineering preview. Device enforcement and policy publication are not yet production-ready.</p><script nonce="'+n+'">const $=x=>document.getElementById(x);async function api(p,m,b){const r=await fetch(p,{method:m||"GET",headers:b?{"content-type":"application/json"}:{},body:b?JSON.stringify(b):undefined});const d=await r.json();if(!r.ok)throw Error(d.error||"Request failed");return d}function e(x){return String(x||"").replace(/[&<>"]/g,c=>c==="&"?"&amp;":c==="<"?"&lt;":c===">"?"&gt;":"&quot;")}async function load(){try{const d=await api("/api/families");let h="";for(const f of d.families||[]){h+="<section class=card><h2>"+e(f.display_label||"Family")+"</h2><p>"+e(f.role)+" · "+e(f.family_id)+"</p><input class=clabel maxlength=48 placeholder=Child-label><select class=age><option>6-9</option><option>10-12</option><option>13-15</option><option>16-17</option></select><button class=add>Add child</button><div class=children></div><p>Assign new device to: <select class=child-for-device></select><button class=code>Create device enrollment code</button></p><pre class=result></pre><div class=devices></div></section>"}$("families").innerHTML=h||"<p>No family created yet.</p>";const ss=$("families").querySelectorAll(".card");for(let i=0;i<ss.length;i++){const f=d.families[i],s=ss[i];s.querySelector(".add").onclick=async()=>{try{const childLabel=s.querySelector(".clabel").value.trim(),childBody={ageBand:s.querySelector(".age").value};if(childLabel)childBody.displayLabel=childLabel;await api("/api/families/"+f.family_id+"/children","POST",childBody);await load()}catch(x){alert(x.message)}};s.querySelector(".code").onclick=async()=>{try{const childProfileId=s.querySelector(".child-for-device").value;if(!childProfileId)throw Error("Create and select a child profile first.");const x=await api("/api/families/"+f.family_id+"/enrollment-challenges","POST",{childProfileId});s.querySelector(".result").textContent=x.enrollmentCode+"\nExpires "+x.expiresAt}catch(x){alert(x.message)}};const z=await api("/api/families/"+f.family_id);const activeChildren=(z.children||[]).filter(c=>c.status==="active");const childSelect=s.querySelector(".child-for-device");childSelect.innerHTML="<option value=>Choose child profile</option>"+activeChildren.map(c=>"<option value="+e(c.child_profile_id)+">"+e(c.display_label||"Child")+" · "+e(c.age_band)+"</option>").join("");s.querySelector(".code").disabled=activeChildren.length===0;s.querySelector(".children").textContent=(z.children||[]).map(c=>(c.display_label||"Child")+" · "+c.age_band+" · "+c.status).join("\n")||"No child profiles.";const deviceData=await api("/api/families/"+f.family_id+"/devices");const deviceBox=s.querySelector(".devices");deviceBox.innerHTML="<h3>Devices</h3>";for(const device of deviceData.devices||[]){const row=document.createElement("div");row.className="row";const info=document.createElement("span");info.textContent=(device.device_label||"Device")+" · "+(device.child_label||"Unassigned")+" · "+device.platform+" · "+device.status;row.append(info);if(device.status!=="revoked"){const revoke=document.createElement("button");revoke.textContent="Revoke";revoke.onclick=async()=>{if(!confirm("Revoke this device? Its credential will stop working."))return;try{await api("/api/families/"+f.family_id+"/devices/"+device.device_id+"/revoke","POST",{});await load()}catch(err){alert(err.message)}};row.append(revoke)}deviceBox.append(row)}}}catch(x){$("families").textContent=x.message}}$("create").onclick=async()=>{try{const familyLabel=$("label").value.trim();await api("/api/families","POST",familyLabel?{displayLabel:familyLabel}:{});$("label").value="";await load()}catch(x){alert(x.message)}};load();</script></body></html>';
export default {async fetch(req,env){
 const u=new URL(req.url),ip=req.headers.get("cf-connecting-ip")||"unknown";
 const origin=req.headers.get("origin");
 if(origin&&origin!==u.origin)return json({error:"CROSS_ORIGIN_REQUEST_REJECTED"},403);
 if(["POST","PUT","PATCH","DELETE"].includes(req.method)&&(req.headers.get("content-type")||"").split(";")[0].trim().toLowerCase()!=="application/json")return json({error:"CONTENT_TYPE_MUST_BE_APPLICATION_JSON"},415);
 const lim=await env.NEST_RATE_LIMITER.limit({key:ip});if(!lim.success)return json({error:"RATE_LIMITED",retryable:true},429);
 let p;try{p=await principalFor(req,env.NEST_POLICY)}catch(e){return json({error:e.message||"AUTHENTICATION_FAILED"},401)}
 if(u.pathname==="/"&&req.method==="GET"){const a=new Uint8Array(18);crypto.getRandomValues(a);let x="";for(const b of a)x+=String.fromCharCode(b);const nonce=btoa(x).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"");return new Response(PAGE(nonce),{headers:{"content-type":"text/html; charset=utf-8","cache-control":"no-store","content-security-policy":"default-src 'self'; script-src 'nonce-"+nonce+"'; style-src 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'","x-content-type-options":"nosniff","referrer-policy":"no-referrer","x-frame-options":"DENY"}})}
 if(u.pathname==="/health"&&req.method==="GET")return json({service:"nest-family-api-stage",release:RELEASE,status:"ok"});
 if(!u.pathname.startsWith("/api/"))return json({error:"NOT_FOUND"},404);
 try{return await api(req,env,p)}catch(e){const s=e.message==="BODY_TOO_LARGE"?413:e.message==="INVALID_JSON"?400:500;return json({error:s===500?"INTERNAL_ERROR":e.message},s)}
}};
