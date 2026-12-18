const RELEASE="0.1.7-stage";
const PLATFORM=new Set(["android","ios","windows","macos","linux","router","other"]);
const HEAD={"content-type":"application/json; charset=utf-8","cache-control":"no-store","x-content-type-options":"nosniff","referrer-policy":"no-referrer","x-frame-options":"DENY"};
const json=(x,s=200)=>new Response(JSON.stringify(x),{status:s,headers:HEAD});
const uid=()=>crypto.randomUUID();
const hex=b=>[...new Uint8Array(b)].map(x=>x.toString(16).padStart(2,"0")).join("");
const b64u=s=>{let x=s.replace(/-/g,"+").replace(/_/g,"/");while(x.length%4)x+="=";return atob(x)};
const un64=s=>Uint8Array.from(b64u(s),c=>c.charCodeAt(0));
async function sha(s){return hex(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(s)))}
async function body(req,max=16000){const t=new TextDecoder().decode(await readBytesLimited(req,max));try{return JSON.parse(t)}catch{throw Error("INVALID_JSON")}}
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

function base64urlBytes(b){let s="";for(const x of new Uint8Array(b))s+=String.fromCharCode(x);return btoa(s).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"")}
function canonical(v){if(v===null||typeof v!=="object")return JSON.stringify(v);if(Array.isArray(v))return "["+v.map(canonical).join(",")+"]";return "{"+Object.keys(v).sort().map(k=>JSON.stringify(k)+":"+canonical(v[k])).join(",")+"}"}
async function thumbprint(jwk){const x={crv:"P-256",kty:"EC",x:jwk.x,y:jwk.y};return sha(JSON.stringify(x))}
async function validPublicJwk(j){
 if(!j||typeof j!=="object"||Array.isArray(j)||j.kty!=="EC"||j.crv!=="P-256"||typeof j.x!=="string"||typeof j.y!=="string"||("d" in j))return false;
 if(!/^[A-Za-z0-9_-]{43}$/.test(j.x)||!/^[A-Za-z0-9_-]{43}$/.test(j.y))return false;
 try{await crypto.subtle.importKey("jwk",{kty:"EC",crv:"P-256",x:j.x,y:j.y},{name:"ECDSA",namedCurve:"P-256"},false,["verify"]);return true}catch{return false}
}
async function enroll(req,env){
 const b=await body(req);if(typeof b.enrollmentCode!=="string"||b.enrollmentCode.length!==43)return json({error:"INVALID_ENROLLMENT_CODE"},400);
 if(!PLATFORM.has(b.platform))return json({error:"INVALID_PLATFORM"},400);
 if(b.deviceLabel!==undefined&&(typeof b.deviceLabel!=="string"||!b.deviceLabel.trim()||b.deviceLabel.trim().length>80))return json({error:"INVALID_DEVICE_LABEL"},400);
 if(b.appVersion!==undefined&&(typeof b.appVersion!=="string"||b.appVersion.length>64))return json({error:"INVALID_APP_VERSION"},400);
 if(!await validPublicJwk(b.publicKeyJwk))return json({error:"INVALID_P256_PUBLIC_KEY"},400);
 const db=env.NEST_POLICY,hash=await sha(b.enrollmentCode),now=new Date().toISOString();
 const ch=await db.prepare("SELECT challenge_id,family_id,child_profile_id,created_by_principal_id,expires_at FROM device_enrollment_challenges WHERE challenge_hash=? AND consumed_at IS NULL AND expires_at>?").bind(hash,now).first();
 if(!ch)return json({error:"ENROLLMENT_CODE_INVALID_OR_EXPIRED"},401);
 const deviceId=uid(),credentialId=uid(),keyId=uid(),thumb=await thumbprint(b.publicKeyJwk),pub=JSON.stringify({kty:"EC",crv:"P-256",x:b.publicKeyJwk.x,y:b.publicKeyJwk.y,ext:true,key_ops:["verify"]}),consumedAt=new Date().toISOString();
 const r=await db.batch([
  db.prepare("UPDATE device_enrollment_challenges SET consumed_at=? WHERE challenge_hash=? AND consumed_at IS NULL AND expires_at>?").bind(consumedAt,hash,consumedAt),
  db.prepare("INSERT INTO devices(device_id,family_id,child_profile_id,platform,status,device_label,app_version,created_by_principal_id) SELECT ?,family_id,child_profile_id,?,'active',?,?,created_by_principal_id FROM device_enrollment_challenges WHERE challenge_hash=? AND consumed_at=?").bind(deviceId,b.platform,b.deviceLabel?.trim()||null,b.appVersion||null,hash,consumedAt),
  db.prepare("INSERT INTO device_credentials(credential_id,device_id,algorithm,key_id,public_key_jwk,public_key_thumbprint,status) SELECT ?,?,'ES256',?,?,?,'active' WHERE EXISTS(SELECT 1 FROM devices WHERE device_id=?)").bind(credentialId,deviceId,keyId,pub,thumb,deviceId),
  db.prepare("INSERT INTO family_audit_events(event_id,family_id,actor_principal_id,device_id,event_type) SELECT ?,?,?,?,'device_enrolled' WHERE EXISTS(SELECT 1 FROM devices WHERE device_id=?)").bind(uid(),ch.family_id,ch.created_by_principal_id,deviceId,deviceId)
 ]);
 if(r[0]?.meta?.changes!==1||r[1]?.meta?.changes!==1||r[2]?.meta?.changes!==1)return json({error:"ENROLLMENT_RACE_OR_INTEGRITY_FAILURE"},409);
 return json({deviceId,credentialId,keyId,algorithm:"ES256",publicKeyThumbprint:thumb,enrolled:true,credentialIssued:true,privateKeyStored:false},201);
}
async function authenticate(req,env){
 const header=req.headers.get("authorization")||"";
 if(!header.startsWith("Bearer "))throw Error("DEVICE_TOKEN_REQUIRED");
 const token=header.slice(7),p=token.split(".");if(p.length!==3)throw Error("DEVICE_TOKEN_INVALID");
 const h=JSON.parse(new TextDecoder().decode(un64(p[0]))),c=JSON.parse(new TextDecoder().decode(un64(p[1])));
 if(h.alg!=="ES256"||typeof h.kid!=="string"||h.typ!=="JWT")throw Error("DEVICE_TOKEN_HEADER_INVALID");
 const u=new URL(req.url),now=Math.floor(Date.now()/1000);let bodyBytes;try{bodyBytes=await readBytesLimited(req.clone(),8192)}catch(e){if(e.message==="BODY_TOO_LARGE")throw Error("DEVICE_BODY_TOO_LARGE");throw e}const requestBodyHash=hex(await crypto.subtle.digest("SHA-256",bodyBytes));
 if(c.iss!=="nest-device"||typeof c.sub!=="string"||typeof c.credentialId!=="string"||c.method!==req.method||c.path!==u.pathname||!Number.isFinite(c.iat)||!Number.isFinite(c.exp)||c.iat>now+30||c.iat<now-120||c.exp<=now||c.exp-c.iat>120||typeof c.bodyHash!=="string"||c.bodyHash!==requestBodyHash||typeof c.jti!=="string"||c.jti.length<16||c.jti.length>128||h.kid!==c.keyId)throw Error("DEVICE_TOKEN_CLAIMS_INVALID");
 const db=env.NEST_POLICY;
 const row=await db.prepare("SELECT c.credential_id,c.device_id,c.key_id,c.public_key_jwk,c.status AS credential_status,d.family_id,d.child_profile_id,d.status AS device_status,f.status AS family_status,cp.status AS child_status,cp.age_band AS child_age_band,(SELECT COUNT(*) FROM family_members m JOIN parent_accounts p ON p.principal_id=m.principal_id WHERE m.family_id=d.family_id AND m.status='active' AND m.role IN ('parent','guardian') AND p.status='active') AS active_guardian_count FROM device_credentials c JOIN devices d ON d.device_id=c.device_id JOIN families f ON f.family_id=d.family_id LEFT JOIN child_profiles cp ON cp.child_profile_id=d.child_profile_id WHERE c.credential_id=? AND c.device_id=? AND c.key_id=?").bind(c.credentialId,c.sub,h.kid).first();
 if(!row||row.credential_status!=="active"||row.device_status!=="active"||row.family_status!=="active"||row.active_guardian_count<1||(row.child_profile_id&&row.child_status!=="active"))throw Error("DEVICE_NOT_ACTIVE");
 let jwk;try{jwk=JSON.parse(row.public_key_jwk)}catch{throw Error("DEVICE_KEY_INVALID")}
 const key=await crypto.subtle.importKey("jwk",jwk,{name:"ECDSA",namedCurve:"P-256"},false,["verify"]);
 if(!await crypto.subtle.verify({name:"ECDSA",hash:"SHA-256"},key,un64(p[2]),new TextEncoder().encode(p[0]+"."+p[1])))throw Error("DEVICE_SIGNATURE_INVALID");
 await db.prepare("DELETE FROM device_request_nonces WHERE device_id=? AND expires_at<?").bind(row.device_id,new Date().toISOString()).run();
 await db.prepare("INSERT INTO device_request_nonces(device_id,credential_id,jti,expires_at) VALUES(?,?,?,?)").bind(row.device_id,row.credential_id,c.jti,new Date(c.exp*1000).toISOString()).run();
 return row;
}
async function buildBundle(db,device){
 const assign=await db.prepare("SELECT COALESCE(c.policy_version,f.policy_version) AS policy_version FROM devices d LEFT JOIN policy_assignments c ON c.family_id=d.family_id AND c.child_profile_id=d.child_profile_id AND d.child_profile_id IS NOT NULL LEFT JOIN policy_assignments f ON f.family_id=d.family_id AND f.child_profile_id IS NULL WHERE d.device_id=?").bind(device.device_id).first();
 if(!assign?.policy_version)return null;if(!device.child_profile_id||!["6-9","10-12","13-15","16-17"].includes(device.child_age_band))throw Error("DEVICE_CHILD_PROFILE_ASSIGNMENT_REQUIRED");
 const manifest=await db.prepare("SELECT bundle_id,policy_version,schema_version,key_id,payload_sha256,signature_b64url,status,published_at FROM policy_bundle_manifests WHERE policy_version=? AND status='published' ORDER BY published_at DESC LIMIT 1").bind(assign.policy_version).first();
 if(!manifest)return null;
 const [set,rules,overrides,keyrow]=await Promise.all([
  db.prepare("SELECT policy_version,description,activated_at FROM policy_sets WHERE policy_version=? AND status='active'").bind(manifest.policy_version).first(),
  db.prepare("SELECT age_band,category,action,minimum_confidence,rationale_code FROM policy_rules WHERE policy_version=? ORDER BY age_band,category").bind(manifest.policy_version).all(),
  db.prepare("SELECT age_band,category,context,action,rationale_code FROM policy_context_overrides WHERE policy_version=? ORDER BY age_band,category,context").bind(manifest.policy_version).all(),
  db.prepare("SELECT public_jwk,status FROM policy_signing_keys WHERE key_id=?").bind(manifest.key_id).first()
 ]);
 if(!set||rules.results?.length!==28||overrides.results?.length!==24||!keyrow||keyrow.status==="retired")throw Error("POLICY_BUNDLE_PREREQUISITES_NOT_MET");
 const payload={schema:"nest.policy.bundle.v1",canonicalization:"NEST-CJSON-1",product:"NEST",policyVersion:set.policy_version,policyDescription:set.description,activatedAt:set.activated_at,ageBands:["6-9","10-12","13-15","16-17"],rules:rules.results,contextOverrides:overrides.results,releaseStatus:"engineering_baseline",publishable:true,deviceDistributionEnabled:true};
 const bytes=new TextEncoder().encode(canonical(payload)),hash=hex(await crypto.subtle.digest("SHA-256",bytes));
 if(hash!==manifest.payload_sha256)throw Error("POLICY_BUNDLE_HASH_MISMATCH");
 const pub=JSON.parse(keyrow.public_jwk),key=await crypto.subtle.importKey("jwk",pub,{name:"ECDSA",namedCurve:"P-256"},false,["verify"]);
 if(!await crypto.subtle.verify({name:"ECDSA",hash:"SHA-256"},key,un64(manifest.signature_b64url),bytes))throw Error("POLICY_BUNDLE_SIGNATURE_INVALID");
 return {bundleId:manifest.bundle_id,payload,deviceAssignment:{childProfileId:device.child_profile_id,ageBand:device.child_age_band,policyVersion:set.policy_version,source:"parent_assigned_profile"},signatureAlgorithm:"ES256",keyId:manifest.key_id,signatureB64Url:manifest.signature_b64url,payloadSha256:hash,publishedAt:manifest.published_at};
}
export default {async fetch(req,env){
 const u=new URL(req.url),ip=req.headers.get("cf-connecting-ip")||"unknown";
 const limit=await env.NEST_RATE_LIMITER.limit({key:ip});if(!limit.success)return json({error:"RATE_LIMITED",retryable:true},429);
 if(req.method==="GET"&&u.pathname==="/health")return json({service:"nest-device-api-stage",release:RELEASE,status:"ok",auth:"ES256 device credentials",replayProtection:true});
 if(req.method==="GET"&&u.pathname==="/v1/contract")return json({apiVersion:"v1",enrollment:{method:"POST",path:"/v1/enroll",fields:["enrollmentCode","platform","publicKeyJwk","deviceLabel?","appVersion?"],code:"single-use; 10-minute expiry"},deviceAuthentication:{authorization:"Bearer compact-JWS",algorithm:"ES256",header:{alg:"ES256",kid:"registered keyId",typ:"JWT"},claims:{iss:"nest-device",sub:"deviceId",credentialId:"registered credential",keyId:"header kid",method:"exact HTTP method",path:"exact URL pathname",iat:"Unix seconds; max 120 seconds old",exp:"Unix seconds; at most 120 seconds after iat",bodyHash:"lowercase hex SHA-256 of exact raw HTTP request body",jti:"unique random 16-128 character nonce"},serverChecks:["active device and credential","valid P-256 signature","method and path binding","request body hash binding","exp and iat","active parent or guardian","unique jti replay prevention","per-device rate limit"]},endpoints:[{method:"GET",path:"/v1/policy",auth:"device signature",response:"verified signed policy bundle plus deviceAssignment.childProfileId and deviceAssignment.ageBand"},{method:"POST",path:"/v1/heartbeat",auth:"device signature"},{method:"POST",path:"/v1/policy-receipt",auth:"device signature"}],privateKeyHandling:"Generate and retain the private key on the device; only the public JWK is registered."});
 if(req.method==="POST"&&u.pathname==="/v1/enroll"){try{return await enroll(req,env)}catch(e){return json({error:e.message==="BODY_TOO_LARGE"||e.message==="INVALID_JSON"?e.message:"ENROLLMENT_FAILED"},e.message==="BODY_TOO_LARGE"?413:400)}}
 if(!["GET","POST"].includes(req.method))return json({error:"METHOD_NOT_ALLOWED"},405);
 let device;try{device=await authenticate(req,env)}catch(e){if(e.message==="DEVICE_BODY_TOO_LARGE")return json({error:e.message},413);return json({error:e.message==="DEVICE_TOKEN_REQUIRED"||e.message==="DEVICE_TOKEN_INVALID"||e.message==="DEVICE_TOKEN_HEADER_INVALID"||e.message==="DEVICE_TOKEN_CLAIMS_INVALID"||e.message==="DEVICE_SIGNATURE_INVALID"||e.message==="DEVICE_NOT_ACTIVE"?e.message:"DEVICE_AUTHENTICATION_FAILED"},401)}
 const deviceLimit=await env.NEST_RATE_LIMITER.limit({key:"device:"+device.device_id});if(!deviceLimit.success)return json({error:"DEVICE_RATE_LIMITED",retryable:true},429);
 if(u.pathname==="/v1/heartbeat"&&req.method==="POST"){
  let b={};try{b=await body(req,2048)}catch(e){return json({error:e.message==="BODY_TOO_LARGE"?"BODY_TOO_LARGE":"INVALID_JSON"},e.message==="BODY_TOO_LARGE"?413:400)}
  if(b.appVersion!==undefined&&(typeof b.appVersion!=="string"||b.appVersion.length>64))return json({error:"INVALID_APP_VERSION"},400);
  await env.NEST_POLICY.prepare("UPDATE devices SET last_seen_at=?,app_version=COALESCE(?,app_version),updated_at=CURRENT_TIMESTAMP WHERE device_id=? AND status='active'").bind(new Date().toISOString(),b.appVersion||null,device.device_id).run();
  return json({heartbeat:"ok",deviceId:device.device_id});
 }
 if(u.pathname==="/v1/policy"&&req.method==="GET"){
  try{const bundle=await buildBundle(env.NEST_POLICY,device);if(!bundle)return json({error:"POLICY_BUNDLE_UNAVAILABLE",decision:"REVIEW"},503);await env.NEST_POLICY.prepare("UPDATE devices SET last_seen_at=?,updated_at=CURRENT_TIMESTAMP WHERE device_id=?").bind(new Date().toISOString(),device.device_id).run();return json(bundle)}catch(e){return json({error:e.message||"POLICY_VERIFICATION_FAILED",decision:"REVIEW"},503)}
 }
 if(u.pathname==="/v1/policy-receipt"&&req.method==="POST"){
  let b;try{b=await body(req,4096)}catch(e){return json({error:e.message},e.message==="BODY_TOO_LARGE"?413:400)}
  if(typeof b.bundleId!=="string"||typeof b.payloadSha256!=="string"||!/^[0-9a-f]{64}$/.test(b.payloadSha256)||!["applied","rejected","failed"].includes(b.outcome)||(b.failureCode!==undefined&&(typeof b.failureCode!=="string"||b.failureCode.length>64)))return json({error:"INVALID_RECEIPT"},400);
  const manifest=await env.NEST_POLICY.prepare("SELECT payload_sha256,status FROM policy_bundle_manifests WHERE bundle_id=?").bind(b.bundleId).first();
  if(!manifest||manifest.status!=="published"||manifest.payload_sha256!==b.payloadSha256)return json({error:"BUNDLE_NOT_CURRENT_OR_HASH_MISMATCH"},409);
  try{
   const prior=await env.NEST_POLICY.prepare("SELECT receipt_id,outcome FROM policy_delivery_receipts WHERE device_id=? AND bundle_id=?").bind(device.device_id,b.bundleId).first();
   await env.NEST_POLICY.prepare("INSERT INTO policy_delivery_receipts(receipt_id,device_id,bundle_id,payload_sha256,outcome,failure_code) VALUES(?,?,?,?,?,?) ON CONFLICT(device_id,bundle_id) DO UPDATE SET payload_sha256=excluded.payload_sha256,outcome=CASE WHEN policy_delivery_receipts.outcome='applied' THEN 'applied' ELSE excluded.outcome END,failure_code=CASE WHEN policy_delivery_receipts.outcome='applied' THEN NULL ELSE excluded.failure_code END").bind(uid(),device.device_id,b.bundleId,b.payloadSha256,b.outcome,b.failureCode||null).run();
   if(!prior)await env.NEST_POLICY.prepare("INSERT INTO family_audit_events(event_id,family_id,device_id,event_type) VALUES(?,?,?,'policy_delivered')").bind(uid(),device.family_id,device.device_id).run();
  }catch(e){return json({error:"RECEIPT_REJECTED"},409)}
  return json({receiptAccepted:true,outcome:b.outcome});
 }
 return json({error:"NOT_FOUND"},404);
}};
