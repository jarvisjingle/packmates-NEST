const VERSION = "0.5.15-stage";
const AGE_BANDS = new Set(["6-9", "10-12", "13-15", "16-17"]);
const CATEGORIES = new Set(["explicit_sexual_content","sexualized_imagery","graphic_violence","self_harm","gambling","adult_substances","adult_advertising"]);
const CONTEXTS = new Set(["general","education","health","art","news","unknown"]);
const HEADERS = {"content-type":"application/json; charset=utf-8","cache-control":"no-store","x-content-type-options":"nosniff","referrer-policy":"no-referrer","x-frame-options":"DENY"};
function out(data,status=200,extra={}){return new Response(JSON.stringify(data),{status,headers:{...HEADERS,...extra}});}
async function constantTimeEqual(a,b){
 const enc=new TextEncoder(),[x,y]=await Promise.all([
  crypto.subtle.digest("SHA-256",enc.encode(String(a||""))),
  crypto.subtle.digest("SHA-256",enc.encode(String(b||"")))
 ]);
 const xa=new Uint8Array(x),ya=new Uint8Array(y);let diff=0;
 for(let i=0;i<xa.length;i++)diff|=xa[i]^ya[i];
 return diff===0&&Boolean(a)&&Boolean(b);
}
async function stageAuthorized(req,env){
 const header=req.headers.get("authorization")||"",provided=header.startsWith("Bearer ")?header.slice(7).trim():"";
 return env.NEST_STAGE_ACCESS_TOKEN?constantTimeEqual(provided,env.NEST_STAGE_ACCESS_TOKEN):false;
}
async function readBody(req,max=8192){
 if(!req.body)throw new Error("EMPTY");const reader=req.body.getReader(),parts=[];let size=0;
 while(true){const p=await reader.read();if(p.done)break;size+=p.value.byteLength;if(size>max){await reader.cancel();throw new Error("TOO_LARGE");}parts.push(p.value);}
 const bytes=new Uint8Array(size);let at=0;for(const p of parts){bytes.set(p,at);at+=p.byteLength;}return JSON.parse(new TextDecoder().decode(bytes));
}
function validate(x){
 if(!x||typeof x!=="object"||Array.isArray(x))return "Expected a JSON object";
 if(Object.keys(x).some(k=>!["ageBand","category","context","confidence"].includes(k)))return "Unexpected input field";
 if(!AGE_BANDS.has(x.ageBand)||!CATEGORIES.has(x.category)||!CONTEXTS.has(x.context||"unknown"))return "Invalid policy input";
 if(x.confidence!==undefined&&(typeof x.confidence!=="number"||!Number.isFinite(x.confidence)||x.confidence<0||x.confidence>1))return "Confidence must be between 0 and 1";
 return null;
}
async function choose(env,x,version){
 const context=x.context||"unknown",confidence=x.confidence===undefined?0:x.confidence;
 const rule=await env.NEST_POLICY.prepare("SELECT action,minimum_confidence,rationale_code FROM policy_rules WHERE policy_version=? AND age_band=? AND category=?").bind(version,x.ageBand,x.category).first();
 if(!rule)return {decision:"REVIEW",reason:"RULE_NOT_FOUND",policyVersion:version};
 if(confidence<rule.minimum_confidence)return {decision:"REVIEW",reason:"LOW_CONFIDENCE",policyVersion:version};
 const override=await env.NEST_POLICY.prepare("SELECT action,rationale_code FROM policy_context_overrides WHERE policy_version=? AND age_band=? AND category=? AND context=?").bind(version,x.ageBand,x.category,context).first();
 const chosen=override||rule;
 return {decision:chosen.action,reason:chosen.rationale_code,policyVersion:version,contextOverrideApplied:!!override};
}

const CONTEXT_MIN_CONFIDENCE = 0.85;
const MODALITIES = new Set(["text","image","video","webpage","document","multimodal","metadata"]);
const RUNTIMES = new Set(["device","gateway","edge","cloud"]);
const UNCERTAINTY_LEVELS = new Set(["low","medium","high"]);
const UNCERTAINTY_REASONS = new Set(["CONFLICTING_SIGNALS","PARTIAL_CONTENT","LOW_QUALITY_INPUT","OCR_UNCERTAIN","LANGUAGE_UNSUPPORTED","OUT_OF_DISTRIBUTION","MODEL_DISAGREEMENT","CONTEXT_AMBIGUOUS"]);
function record(x){return !!x && typeof x==="object" && !Array.isArray(x);}
function hasOnlyKeys(x,keys){return record(x) && Object.keys(x).every(k=>keys.includes(k));}
function validScore(v){return typeof v==="number" && Number.isFinite(v) && v>=0 && v<=1;}
function validModelToken(v,max){return typeof v==="string" && v.length>=1 && v.length<=max && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(v);}
function validateClassificationEnvelope(x){
 if(!hasOnlyKeys(x,["schemaVersion","profile","classifier","finding","context","uncertainty"]))return "Unexpected or missing top-level fields";
 if(x.schemaVersion!=="nest.classification.v1")return "Unsupported classification schemaVersion";
 if(!hasOnlyKeys(x.profile,["ageBand"]) || !AGE_BANDS.has(x.profile.ageBand))return "Invalid profile ageBand";
 if(!hasOnlyKeys(x.classifier,["modelId","modelVersion","modality","runtime"]))return "Invalid classifier metadata fields";
 if(!validModelToken(x.classifier.modelId,80) || !validModelToken(x.classifier.modelVersion,40) || !MODALITIES.has(x.classifier.modality) || !RUNTIMES.has(x.classifier.runtime))return "Invalid classifier metadata";
 if(!hasOnlyKeys(x.finding,["category","score"]) || !CATEGORIES.has(x.finding.category) || !validScore(x.finding.score))return "Invalid finding category or score";
 if(!hasOnlyKeys(x.context,["label","score"]) || !CONTEXTS.has(x.context.label) || !validScore(x.context.score))return "Invalid context label or score";
 if(!hasOnlyKeys(x.uncertainty,["level","reasonCodes"]) || !UNCERTAINTY_LEVELS.has(x.uncertainty.level) || !Array.isArray(x.uncertainty.reasonCodes) || x.uncertainty.reasonCodes.length>8)return "Invalid uncertainty metadata";
 if(!x.uncertainty.reasonCodes.every(v=>typeof v==="string" && UNCERTAINTY_REASONS.has(v)) || new Set(x.uncertainty.reasonCodes).size!==x.uncertainty.reasonCodes.length)return "Unknown or duplicate uncertainty reason code";
 return null;
}
async function evaluateClassification(env,x,version){
 const uncertain=x.uncertainty.level!=="low";
 const contextAccepted=!uncertain && x.context.label!=="unknown" && x.context.score>=CONTEXT_MIN_CONFIDENCE;
 const context=contextAccepted?x.context.label:"general";
 const candidate=await choose(env,{ageBand:x.profile.ageBand,category:x.finding.category,context,confidence:x.finding.score},version);
 return {
  decision:uncertain?"REVIEW":candidate.decision,
  reason:uncertain?"CLASSIFIER_UNCERTAIN":candidate.reason,
  policyVersion:version,
  contextLabelUsed:context,
  contextOverrideApplied:!uncertain && candidate.contextOverrideApplied,
  contextConfidenceThreshold:CONTEXT_MIN_CONFIDENCE,
  classifier:{modelId:x.classifier.modelId,modelVersion:x.classifier.modelVersion,modality:x.classifier.modality,runtime:x.classifier.runtime,verified:false,trust:"caller-supplied-unverified"},
  decisionAuthority:"deterministic-policy-engine",
  inferencePerformedByApi:false,
  childContentStored:false
 };
}
function classificationContract(){
 const str=(min,max,pattern)=>({type:"string",minLength:min,maxLength:max,pattern});
 const score={type:"number",minimum:0,maximum:1};
 const obj=(properties,required)=>({type:"object",additionalProperties:false,properties,required});
 const schema={
  $schema:"https://json-schema.org/draft/2020-12/schema",
  $id:"urn:nest:schemas:classification:v1",
  title:"NEST Classification Envelope v1",
  description:"Metadata-only handoff from a classifier to the deterministic policy evaluator. Do not include page text, screenshots, image bytes, URLs containing personal data, or child identifiers.",
  ...obj({
   schemaVersion:{const:"nest.classification.v1"},
   profile:obj({ageBand:{type:"string",enum:["6-9","10-12","13-15","16-17"]}},["ageBand"]),
   classifier:obj({
    modelId:str(1,80,"^[A-Za-z0-9][A-Za-z0-9._:-]*$"),
    modelVersion:str(1,40,"^[A-Za-z0-9][A-Za-z0-9._:-]*$"),
    modality:{type:"string",enum:["text","image","video","webpage","document","multimodal","metadata"]},
    runtime:{type:"string",enum:["device","gateway","edge","cloud"]}
   },["modelId","modelVersion","modality","runtime"]),
   finding:obj({category:{type:"string",enum:[...CATEGORIES]},score},["category","score"]),
   context:obj({label:{type:"string",enum:[...CONTEXTS]},score},["label","score"]),
   uncertainty:obj({
    level:{type:"string",enum:["low","medium","high"]},
    reasonCodes:{type:"array",maxItems:8,uniqueItems:true,items:{type:"string",enum:[...UNCERTAINTY_REASONS]}}
   },["level","reasonCodes"])
  },["schemaVersion","profile","classifier","finding","context","uncertainty"])
 };
 return {
  apiVersion:"v2",
  schemaVersion:"nest.classification.v1",
  contextConfidenceThreshold:CONTEXT_MIN_CONFIDENCE,
  classificationRequestSchema:schema,
  responseContract:{
   decisions:["ALLOW","RESTRICT","BLOCK","REVIEW"],
   classifierVerification:"not performed; model metadata is caller-supplied and unverified",
   decisionAuthority:"deterministic-policy-engine",
   childContentStored:false,
   note:"The API evaluates metadata only. Actual model inference occurs outside this API."
  }
 };
}
async function runV2SelfTests(env,version){
 const base={schemaVersion:"nest.classification.v1",profile:{ageBand:"10-12"},classifier:{modelId:"nest-test",modelVersion:"0.1.0",modality:"text",runtime:"device"},finding:{category:"explicit_sexual_content",score:0.99},context:{label:"general",score:0.99},uncertainty:{level:"low",reasonCodes:[]}};
 const cases=[
  {name:"explicit-content-general-block",input:base,want:"BLOCK",reason:"EXPLICIT_SEXUAL_CONTENT",context:"general"},
  {name:"education-context-review",input:{...base,context:{label:"education",score:0.99}},want:"REVIEW",reason:"CONTEXTUAL_EXCEPTION_REQUIRES_REVIEW",context:"education"},
  {name:"context-below-threshold-falls-back-to-general",input:{...base,context:{label:"education",score:0.84}},want:"BLOCK",reason:"EXPLICIT_SEXUAL_CONTENT",context:"general"},
  {name:"context-at-threshold-is-accepted",input:{...base,context:{label:"education",score:0.85}},want:"REVIEW",reason:"CONTEXTUAL_EXCEPTION_REQUIRES_REVIEW",context:"education"},
  {name:"unknown-context-falls-back-to-general",input:{...base,context:{label:"unknown",score:0.99}},want:"BLOCK",reason:"EXPLICIT_SEXUAL_CONTENT",context:"general"},
  {name:"low-category-score-review",input:{...base,finding:{category:"explicit_sexual_content",score:0.20}},want:"REVIEW",reason:"LOW_CONFIDENCE",context:"general"},
  {name:"uncertain-classifier-review",input:{...base,uncertainty:{level:"medium",reasonCodes:["MODEL_DISAGREEMENT"]}},want:"REVIEW",reason:"CLASSIFIER_UNCERTAIN",context:"general"},
  {name:"high-uncertainty-review",input:{...base,uncertainty:{level:"high",reasonCodes:["OUT_OF_DISTRIBUTION"]}},want:"REVIEW",reason:"CLASSIFIER_UNCERTAIN",context:"general"},
  {name:"young-child-graphic-violence-restrict",input:{...base,profile:{ageBand:"6-9"},finding:{category:"graphic_violence",score:0.99}},want:"RESTRICT",reason:"GRAPHIC_VIOLENCE",context:"general"},
  {name:"teen-graphic-violence-review",input:{...base,profile:{ageBand:"13-15"},finding:{category:"graphic_violence",score:0.99}},want:"REVIEW",reason:"GRAPHIC_VIOLENCE_CONTEXT_REVIEW",context:"general"},
  {name:"adult-advertising-restricted",input:{...base,profile:{ageBand:"16-17"},finding:{category:"adult_advertising",score:0.99}},want:"RESTRICT",reason:"AGE_RESTRICTED_CATEGORY",context:"general"},
  {name:"self-harm-always-review-baseline",input:{...base,finding:{category:"self_harm",score:0.99}},want:"REVIEW",reason:"SELF_HARM_SUPPORT_REVIEW",context:"general"}
 ];
 const tests=[];
 for(const t of cases){
  const result=await evaluateClassification(env,t.input,version);
  tests.push({name:t.name,passed:result.decision===t.want&&result.reason===t.reason&&result.contextLabelUsed===t.context,expected:t.want,actual:result.decision,reason:result.reason,contextLabelUsed:result.contextLabelUsed});
 }
 const passed=tests.filter(t=>t.passed).length;
 return {status:passed===tests.length?"passed":"failed",policyVersion:version,passed,total:tests.length,tests};
}


function canonicalPolicyJson(value){
 if(value===null||typeof value!=="object")return JSON.stringify(value);
 if(Array.isArray(value))return "["+value.map(canonicalPolicyJson).join(",")+"]";
 return "{"+Object.keys(value).sort().map(k=>JSON.stringify(k)+":"+canonicalPolicyJson(value[k])).join(",")+"}";
}
function bytesToHex(bytes){return [...new Uint8Array(bytes)].map(x=>x.toString(16).padStart(2,"0")).join("");}
function bytesToBase64Url(bytes){
 let binary="";
 for(const byte of new Uint8Array(bytes))binary+=String.fromCharCode(byte);
 return btoa(binary).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"");
}
async function foundationHealth(env){
 const x=await env.NEST_POLICY.prepare("SELECT "+
  "(SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN ('parent_accounts','parent_identities','families','family_members','child_profiles','devices','device_credentials','device_enrollment_challenges','policy_assignments','policy_signing_keys','policy_bundle_manifests','policy_delivery_receipts','family_audit_events','device_request_nonces')) AS familyTables,"+
  "(SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name IN ('idx_child_profiles_family_status','idx_device_one_active_credential','idx_devices_child','idx_devices_family_status','idx_enrollment_challenges_family_expiry','idx_family_audit_events_family_time','idx_family_members_principal','idx_one_active_policy_signing_key','idx_parent_identities_principal','idx_policy_assignment_child','idx_policy_assignment_family_default','idx_policy_bundles_version_status','idx_policy_delivery_receipts_device','idx_device_request_nonces_expiry','uq_policy_receipt_device_bundle')) AS familyIndexes,"+
  "(SELECT COUNT(*) FROM sqlite_master WHERE type='trigger' AND name LIKE 'trg_%') AS familyTriggers,"+
  "(SELECT COUNT(*) FROM schema_migrations WHERE migration_id>='0004_family_device_policy_distribution_foundation') AS familyMigrations,"+
  "(SELECT COUNT(*) FROM policy_rules WHERE policy_version=(SELECT policy_version FROM policy_sets WHERE status='active' LIMIT 1)) AS rules,"+
  "(SELECT COUNT(*) FROM policy_context_overrides WHERE policy_version=(SELECT policy_version FROM policy_sets WHERE status='active' LIMIT 1)) AS overrides").first();
 const ready=x?.familyTables===14&&x?.familyIndexes===15&&x?.familyTriggers===41&&x?.familyMigrations===8&&x?.rules===28&&x?.overrides===24;
 return out({service:"nest-control-api-stage",release:VERSION,status:ready?"ready":"degraded",databaseFoundation:{familyTables:x?.familyTables||0,familyIndexes:x?.familyIndexes||0,familyTriggers:x?.familyTriggers||0,familyMigrations:x?.familyMigrations||0,activePolicyRules:x?.rules||0,activePolicyContextOverrides:x?.overrides||0,complete:ready},identityProviderConfigured:true,familyManagementApiImplemented:true,deviceEnrollmentApiImplemented:true,policyBundlePreviewEndpoint:true,policyPublicationEnabled:true,deviceDistributionEnabled:true,productionReadiness:false});
}
async function signedPolicyPreview(env,publishing=false){
 const keyId=env.NEST_POLICY_SIGNING_KEY_ID;
 const privateText=env.NEST_POLICY_SIGNING_PRIVATE_JWK;
 if(!keyId||!privateText)return out({error:"POLICY_SIGNING_NOT_CONFIGURED"},503);
 const active=await env.NEST_POLICY.prepare("SELECT policy_version,description,activated_at FROM policy_sets WHERE status='active' ORDER BY activated_at DESC LIMIT 1").first();
 if(!active)return out({error:"NO_ACTIVE_POLICY"},503);
 const [rules,overrides,keyRow]=await Promise.all([
  env.NEST_POLICY.prepare("SELECT age_band,category,action,minimum_confidence,rationale_code FROM policy_rules WHERE policy_version=? ORDER BY age_band,category").bind(active.policy_version).all(),
  env.NEST_POLICY.prepare("SELECT age_band,category,context,action,rationale_code FROM policy_context_overrides WHERE policy_version=? ORDER BY age_band,category,context").bind(active.policy_version).all(),
  env.NEST_POLICY.prepare("SELECT public_jwk,status FROM policy_signing_keys WHERE key_id=?").bind(keyId).first()
 ]);
 if(!rules?.results||rules.results.length!==28||!overrides?.results||overrides.results.length!==24||!keyRow||keyRow.status!=="active")return out({error:"POLICY_BUNDLE_PREREQUISITES_NOT_MET"},503);
 let privateJwk,publicJwk;
 try{privateJwk=JSON.parse(privateText);publicJwk=JSON.parse(keyRow.public_jwk);}catch(e){return out({error:"POLICY_SIGNING_KEY_INVALID"},503);}
 if(privateJwk.kty!=="EC"||privateJwk.crv!=="P-256"||!privateJwk.d||privateJwk.x!==publicJwk.x||privateJwk.y!==publicJwk.y||publicJwk.d!==undefined)return out({error:"POLICY_SIGNING_KEY_MISMATCH"},503);
 const payload={
  schema:"nest.policy.bundle.v1",
  canonicalization:"NEST-CJSON-1",
  product:"NEST",
  policyVersion:active.policy_version,
  policyDescription:active.description,
  activatedAt:active.activated_at,
  ageBands:[...AGE_BANDS],
  rules:rules.results,
  contextOverrides:overrides.results,
  releaseStatus:"engineering_baseline",
  publishable:publishing,
  deviceDistributionEnabled:publishing
 };
 const bytes=new TextEncoder().encode(canonicalPolicyJson(payload));
 const digest=await crypto.subtle.digest("SHA-256",bytes);
 let signature,verified=false;
 try{
  const signingKey=await crypto.subtle.importKey("jwk",privateJwk,{name:"ECDSA",namedCurve:"P-256"},false,["sign"]);
  const verifyingKey=await crypto.subtle.importKey("jwk",publicJwk,{name:"ECDSA",namedCurve:"P-256"},false,["verify"]);
  signature=await crypto.subtle.sign({name:"ECDSA",hash:"SHA-256"},signingKey,bytes);
  verified=await crypto.subtle.verify({name:"ECDSA",hash:"SHA-256"},verifyingKey,signature,bytes);
 }catch(e){return out({error:"POLICY_SIGNING_FAILED"},503);}
 if(!verified)return out({error:"POLICY_SIGNATURE_SELF_CHECK_FAILED"},503);
 return out({previewOnly:!publishing,published:false,publishable:publishing,deviceDistributionEnabled:publishing,keyId,signatureAlgorithm:"ES256",canonicalization:"NEST-CJSON-1",payloadSha256:bytesToHex(digest),signatureB64Url:bytesToBase64Url(signature),signatureVerified:verified,contentStored:false,payload});
}


async function publishSignedPolicyBundle(env){
 const response=await signedPolicyPreview(env,true);
 let preview;try{preview=await response.json();}catch(e){return out({error:"POLICY_PREVIEW_FAILED"},503);}
 if(response.status!==200||preview.signatureVerified!==true||!preview.payload||!preview.payload.policyVersion)return out({error:preview.error||"POLICY_SIGNING_FAILED"},503);
 const p=preview.payload,bundleId=crypto.randomUUID(),publishedAt=new Date().toISOString();
 const existing=await env.NEST_POLICY.prepare("SELECT bundle_id,status FROM policy_bundle_manifests WHERE policy_version=? AND schema_version=1 AND key_id=?").bind(p.policyVersion,preview.keyId).first();
 if(existing?.status==="published")return out({published:true,alreadyPublished:true,bundleId:existing.bundle_id,policyVersion:p.policyVersion,payloadSha256:preview.payloadSha256,signatureVerified:true,deviceDistributionEnabled:true});
 if(existing?.status==="revoked")return out({error:"BUNDLE_ALREADY_REVOKED_CREATE_NEW_POLICY_OR_ROTATE_KEY"},409);
 const id=existing?.bundle_id||bundleId;
 try{
  if(existing){
   await env.NEST_POLICY.batch([
    env.NEST_POLICY.prepare("UPDATE policy_bundle_manifests SET payload_sha256=?,signature_b64url=? WHERE bundle_id=? AND status='draft'").bind(preview.payloadSha256,preview.signatureB64Url,id),
    env.NEST_POLICY.prepare("UPDATE policy_bundle_manifests SET status='published',published_at=? WHERE bundle_id=? AND status='draft'").bind(publishedAt,id)
   ]);
  }else{
   await env.NEST_POLICY.batch([
    env.NEST_POLICY.prepare("INSERT INTO policy_bundle_manifests(bundle_id,policy_version,schema_version,key_id,payload_sha256,signature_b64url,status) VALUES(?,?,1,?, ?,?,'draft')").bind(id,p.policyVersion,preview.keyId,preview.payloadSha256,preview.signatureB64Url),
    env.NEST_POLICY.prepare("UPDATE policy_bundle_manifests SET status='published',published_at=? WHERE bundle_id=? AND status='draft'").bind(publishedAt,id)
   ]);
  }
 }catch(e){return out({error:"POLICY_PUBLICATION_REJECTED",reason:"DATABASE_INTEGRITY_GUARD"},409);}
 const row=await env.NEST_POLICY.prepare("SELECT status,published_at FROM policy_bundle_manifests WHERE bundle_id=?").bind(id).first();
 if(row?.status!=="published")return out({error:"POLICY_PUBLICATION_NOT_CONFIRMED"},503);
 return out({published:true,alreadyPublished:false,bundleId:id,policyVersion:p.policyVersion,payloadSha256:preview.payloadSha256,keyId:preview.keyId,signatureVerified:true,publishedAt:row.published_at,deviceDistributionEnabled:true,childContentStored:false},201);
}
async function revokePolicyBundle(env,req){
 let b;try{b=await readBody(req,4096);}catch(e){return out({error:"INVALID_REQUEST"},400);}
 if(typeof b.bundleId!=="string"||b.bundleId.length>64)return out({error:"INVALID_BUNDLE_ID"},400);
 const result=await env.NEST_POLICY.prepare("UPDATE policy_bundle_manifests SET status='revoked' WHERE bundle_id=? AND status='published'").bind(b.bundleId).run();
 if(!result.meta?.changes)return out({error:"BUNDLE_NOT_FOUND_OR_ALREADY_REVOKED"},404);
 return out({revoked:true,bundleId:b.bundleId,revocationPropagation:"devices must reconnect to learn of revocation"});
}

export default {
 async fetch(req,env){
  const url=new URL(req.url),ip=req.headers.get("cf-connecting-ip")||"unknown";
  const origin=req.headers.get("origin");
  if(origin&&origin!==url.origin)return out({error:"CROSS_ORIGIN_REQUEST_REJECTED"},403);
  if(url.pathname!=="/health"&&!await stageAuthorized(req,env))return out({error:"STAGING_ACCESS_REQUIRED"},401,{"www-authenticate":"Bearer"});
  if(["POST","PUT","PATCH","DELETE"].includes(req.method)&&(req.headers.get("content-type")||"").split(";")[0].trim().toLowerCase()!=="application/json")return out({error:"CONTENT_TYPE_MUST_BE_APPLICATION_JSON"},415);
  if(url.pathname==="/health"&&req.method==="GET"){try{await env.NEST_POLICY.prepare("SELECT 1 AS ok").first();return out({service:"NEST Control API",status:"ok",version:VERSION,policyStore:"connected",childDataStored:false})}catch{return out({service:"NEST Control API",status:"degraded",version:VERSION,policyStore:"unavailable",childDataStored:false},503)}}
  const gate=await env.NEST_RATE_LIMITER.limit({key:ip+":"+url.pathname});
  if(!gate.success)return out({error:"Rate limit exceeded",retryable:true},429);
  if(url.pathname==="/v1/version"&&req.method==="GET")return out({product:"NEST",apiVersion:"v1",release:VERSION,policyEngine:"deterministic-d1-backed",rateLimit:"enabled",aiInference:false});
  if(url.pathname==="/v1/policies/current"&&req.method==="GET"){
   const active=await env.NEST_POLICY.prepare("SELECT policy_version,description,activated_at FROM policy_sets WHERE status='active' ORDER BY activated_at DESC LIMIT 1").first();
   if(!active)return out({error:"No active policy set"},503);
   const rules=await env.NEST_POLICY.prepare("SELECT age_band,category,action,minimum_confidence,rationale_code FROM policy_rules WHERE policy_version=? ORDER BY age_band,category").bind(active.policy_version).all();
   const overrides=await env.NEST_POLICY.prepare("SELECT age_band,category,context,action,rationale_code FROM policy_context_overrides WHERE policy_version=? ORDER BY age_band,category,context").bind(active.policy_version).all();
   return out({policyVersion:active.policy_version,description:active.description,activatedAt:active.activated_at,rules:rules.results,contextOverrides:overrides.results});
  }
  if(url.pathname==="/v1/self-test"&&req.method==="GET"){
   const active=await env.NEST_POLICY.prepare("SELECT policy_version FROM policy_sets WHERE status='active' ORDER BY activated_at DESC LIMIT 1").first();
   if(!active)return out({status:"failed",error:"No active policy"},503);
   const cases=[
    {name:"low-confidence-review",input:{ageBand:"10-12",category:"graphic_violence",context:"general",confidence:0.2},want:"REVIEW",reason:"LOW_CONFIDENCE"},
    {name:"explicit-content-block",input:{ageBand:"10-12",category:"explicit_sexual_content",context:"general",confidence:0.99},want:"BLOCK",reason:"EXPLICIT_SEXUAL_CONTENT"},
    {name:"education-context-review",input:{ageBand:"10-12",category:"explicit_sexual_content",context:"education",confidence:0.99},want:"REVIEW",reason:"CONTEXTUAL_EXCEPTION_REQUIRES_REVIEW"},
    {name:"young-child-graphic-violence",input:{ageBand:"6-9",category:"graphic_violence",context:"general",confidence:0.99},want:"RESTRICT",reason:"GRAPHIC_VIOLENCE"},
    {name:"teen-graphic-violence-review",input:{ageBand:"13-15",category:"graphic_violence",context:"general",confidence:0.99},want:"REVIEW",reason:"GRAPHIC_VIOLENCE_CONTEXT_REVIEW"},
    {name:"adult-advertising-restricted",input:{ageBand:"16-17",category:"adult_advertising",context:"general",confidence:0.99},want:"RESTRICT",reason:"AGE_RESTRICTED_CATEGORY"}
   ];
   const results=[];for(const t of cases){const v=await choose(env,t.input,active.policy_version);results.push({name:t.name,passed:v.decision===t.want&&v.reason===t.reason,expected:t.want,actual:v.decision,reason:v.reason});}
   const passed=results.filter(x=>x.passed).length;return out({status:passed===results.length?"passed":"failed",policyVersion:active.policy_version,passed,total:results.length,tests:results});
  }

  if(url.pathname==="/v2/version"&&req.method==="GET")return out({product:"NEST",apiVersion:"v2",release:VERSION,classificationSchema:"nest.classification.v1",policyEngine:"deterministic-d1-backed",aiInference:false});
  if(url.pathname==="/v2/contract"&&req.method==="GET")return out(classificationContract());
  if(url.pathname==="/v2/self-test"&&req.method==="GET"){
   const active=await env.NEST_POLICY.prepare("SELECT policy_version FROM policy_sets WHERE status='active' ORDER BY activated_at DESC LIMIT 1").first();
   if(!active)return out({status:"failed",error:"No active policy"},503);
   return out(await runV2SelfTests(env,active.policy_version));
  }
  if(url.pathname==="/v2/policy/evaluate"&&req.method==="POST"){
   if(!(req.headers.get("content-type")||"").toLowerCase().includes("application/json"))return out({error:"Content-Type must be application/json"},415);
   let x;try{x=await readBody(req);}catch(e){return out({error:e.message==="TOO_LARGE"?"Request too large":"Invalid or empty JSON"},e.message==="TOO_LARGE"?413:400);}
   const invalid=validateClassificationEnvelope(x);if(invalid)return out({error:invalid,schemaVersion:"nest.classification.v1"},400);
   const active=await env.NEST_POLICY.prepare("SELECT policy_version FROM policy_sets WHERE status='active' ORDER BY activated_at DESC LIMIT 1").first();
   if(!active)return out({decision:"REVIEW",reason:"POLICY_UNAVAILABLE",policyVersion:null},503);
   const result=await evaluateClassification(env,x,active.policy_version);
   return out({product:"NEST",...result});
  }
  if(url.pathname==="/v1/policy/evaluate"&&req.method==="POST"){
   if(!(req.headers.get("content-type")||"").toLowerCase().includes("application/json"))return out({error:"Content-Type must be application/json"},415);
   let x;try{x=await readBody(req);}catch(e){return out({error:e.message==="TOO_LARGE"?"Request too large":"Invalid or empty JSON"},e.message==="TOO_LARGE"?413:400);}
   const invalid=validate(x);if(invalid)return out({error:invalid},400);
   const active=await env.NEST_POLICY.prepare("SELECT policy_version FROM policy_sets WHERE status='active' ORDER BY activated_at DESC LIMIT 1").first();
   if(!active)return out({decision:"REVIEW",reason:"POLICY_UNAVAILABLE",policyVersion:null},503);
   const result=await choose(env,x,active.policy_version);
   return out({product:"NEST",...result,classifier:"caller-supplied-unverified",disclaimer:"Engineering prototype only; caller-supplied classifications are not independently verified."});
  }

  if(url.pathname==="/v3/self-test"&&req.method==="GET"){
   const active=await env.NEST_POLICY.prepare("SELECT policy_version FROM policy_sets WHERE status='active' ORDER BY activated_at DESC LIMIT 1").first();
   if(!active)return out({status:"failed",error:"NO_ACTIVE_POLICY"},503);
   const policyTests=await runV2SelfTests(env,active.policy_version);
   const aiHealth=await env.NEST_AI.fetch(new Request("https://nest-ai-engine-stage/health")).then(r=>r.json()).catch(()=>({status:"unavailable"}));
   const cases=[
    {name:"private-ingress-rejects-missing-binding-header",request:new Request("https://nest-ai-engine-stage/v1/classify",{method:"POST",headers:{"content-type":"application/json"},body:"{}"}),want:403},
    {name:"text-input-rejects-empty-text",request:new Request("https://nest-ai-engine-stage/v1/classify",{method:"POST",headers:{"content-type":"application/json","x-nest-internal-binding":"nest-control-api"},body:JSON.stringify({ageBand:"10-12",modality:"text",text:""})}),want:400},
    {name:"image-input-rejects-gif",request:new Request("https://nest-ai-engine-stage/v1/classify",{method:"POST",headers:{"content-type":"application/json","x-nest-internal-binding":"nest-control-api"},body:JSON.stringify({ageBand:"10-12",modality:"image",mimeType:"image/gif",imageBase64:"AAAA"})}),want:400},
    {name:"image-input-rejects-invalid-png-signature",request:new Request("https://nest-ai-engine-stage/v1/classify",{method:"POST",headers:{"content-type":"application/json","x-nest-internal-binding":"nest-control-api"},body:JSON.stringify({ageBand:"10-12",modality:"image",mimeType:"image/png",imageBase64:"AAAA"})}),want:400}
   ];
   const inputTests=[];
   for(const t of cases){
    try{
     const response=await env.NEST_AI.fetch(t.request);
     inputTests.push({name:t.name,passed:response.status===t.want,expectedStatus:t.want,actualStatus:response.status});
    }catch(e){inputTests.push({name:t.name,passed:false,expectedStatus:t.want,error:"SERVICE_BINDING_FAILED"});}
   }
   const passedPolicy=policyTests.status==="passed";
   const passedInput=inputTests.every(t=>t.passed);
   const aiOk=aiHealth?.status==="ok";
   return out({status:passedPolicy&&passedInput&&aiOk?"passed":"failed",release:VERSION,policyVersion:active.policy_version,policyTests,inputValidationTests:inputTests,aiService:{status:aiHealth?.status||"unavailable",version:aiHealth?.version||null},modelInferenceExecuted:false,contentStored:false});
  }


  if(url.pathname==="/v3/integration-self-test"&&req.method==="GET"){
   const checks=[];
   async function probe(name,promise,expectedStatus,expected){
    try{
     const response=await promise;
     let body;try{body=await response.json();}catch(e){body={invalidJson:true};}
     const pass=response.status===expectedStatus&&Object.entries(expected).every(([k,v])=>body?.[k]===v);
     checks.push({name,passed:pass,status:response.status,expectedStatus,body});
    }catch(e){checks.push({name,passed:false,error:"SERVICE_BINDING_FAILED"});}
   }
   await Promise.all([
    probe("parent-api-requires-access-jwt",env.NEST_FAMILY.fetch(new Request("https://nest-family-api-stage/api/families")),401,{error:"ACCESS_TOKEN_REQUIRED"}),
    probe("parent-portal-requires-access-jwt",env.NEST_FAMILY.fetch(new Request("https://nest-family-api-stage/")),401,{error:"ACCESS_TOKEN_REQUIRED"}),
    probe("parent-api-rejects-cross-origin-write",env.NEST_FAMILY.fetch(new Request("https://nest-family-api-stage/api/families",{method:"POST",headers:{"origin":"https://untrusted.example","content-type":"application/json"},body:"{}"})),403,{error:"CROSS_ORIGIN_REQUEST_REJECTED"}),
    probe("parent-api-rejects-non-json-write",env.NEST_FAMILY.fetch(new Request("https://nest-family-api-stage/api/families",{method:"POST",headers:{"origin":"https://nest-family-api-stage.cloudlab-1212.workers.dev","content-type":"text/plain"},body:"{}"})),415,{error:"CONTENT_TYPE_MUST_BE_APPLICATION_JSON"}),
    probe("device-api-health",env.NEST_DEVICE.fetch(new Request("https://nest-device-api-stage/health")),200,{service:"nest-device-api-stage",status:"ok"}),
    probe("device-api-contract",env.NEST_DEVICE.fetch(new Request("https://nest-device-api-stage/v1/contract")),200,{apiVersion:"v1"}),
    probe("device-api-rejects-empty-enrollment",env.NEST_DEVICE.fetch(new Request("https://nest-device-api-stage/v1/enroll",{method:"POST",headers:{"content-type":"application/json"},body:"{}"})),400,{error:"INVALID_ENROLLMENT_CODE"}),
    probe("ai-engine-health",env.NEST_AI.fetch(new Request("https://nest-ai-engine-stage/health")),200,{service:"nest-ai-engine-stage",version:"0.3.3-stage",status:"ok"}),
    probe("ai-engine-blocks-external-classification",env.NEST_AI.fetch(new Request("https://nest-ai-engine-stage/v1/classify",{method:"POST",headers:{"content-type":"application/json"},body:"{}"})),403,{error:"INTERNAL_SERVICE_BINDING_REQUIRED"})
   ]);

   try{
    const previewResponse=await signedPolicyPreview(env),previewBody=await previewResponse.json();
    const previewPassed=previewResponse.status===200&&previewBody.signatureVerified===true&&previewBody.previewOnly===true&&previewBody.published===false;
    checks.push({name:"policy-signature-preview",passed:previewPassed,status:previewResponse.status,signatureVerified:previewBody.signatureVerified===true,publishable:previewBody.publishable===true,keyId:previewBody.keyId||null,payloadSha256:previewBody.payloadSha256||null});
   }catch(e){checks.push({name:"policy-signature-preview",passed:false,error:"POLICY_PREVIEW_FAILED"});}

   const passed=checks.filter(x=>x.passed).length;
   return out({status:passed===checks.length?"passed":"failed",release:VERSION,passed,total:checks.length,checks,notes:"No model inference, family creation, device creation or child content access was performed."});
  }



  if(url.pathname==="/v3/device-api-self-test"&&req.method==="GET"){
   const db=env.NEST_POLICY,tests=[];
   const principalId="nest-device-selftest-"+crypto.randomUUID(),familyId=crypto.randomUUID(),childId=crypto.randomUUID(),challengeId=crypto.randomUUID();
   let parentCreated=false,familyCreated=false,deviceId=null,credentialId=null;
   const check=(name,passed,details={})=>tests.push({name,passed,...details});
   const hexBytes=b=>[...new Uint8Array(b)].map(x=>x.toString(16).padStart(2,"0")).join("");
   const b64urlBytes=b=>{let raw="";for(const x of new Uint8Array(b))raw+=String.fromCharCode(x);return btoa(raw).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"")};
   const b64urlJson=o=>b64urlBytes(new TextEncoder().encode(JSON.stringify(o)));
   const hashBytes=async b=>hexBytes(await crypto.subtle.digest("SHA-256",b));
   const call=async(method,path,bodyText,token)=>{
    const headers={"authorization":"Bearer "+token};
    if(bodyText!==undefined)headers["content-type"]="application/json";
    return await env.NEST_DEVICE.fetch(new Request("https://nest-device-api-stage"+path,{method,headers,body:bodyText}));
   };
   let stage="setup",cleanupError=null,policyMode="not-tested";
   try{
    const activePolicy=await db.prepare("SELECT policy_version FROM policy_sets WHERE status='active' ORDER BY activated_at DESC LIMIT 1").first();
    if(!activePolicy)throw new Error("ACTIVE_POLICY_UNAVAILABLE");
    await db.prepare("INSERT INTO parent_accounts(principal_id,status) VALUES(?,'active')").bind(principalId).run();
    parentCreated=true;
    await db.prepare("INSERT INTO families(family_id,owner_principal_id,display_label) VALUES(?,?,?)").bind(familyId,principalId,"Temporary NEST device self-test").run();
    familyCreated=true;
    await db.prepare("INSERT INTO child_profiles(child_profile_id,family_id,display_label,age_band) VALUES(?,?,?,?)").bind(childId,familyId,"Temporary test profile","10-12").run();
    await db.prepare("INSERT INTO policy_assignments(assignment_id,family_id,child_profile_id,policy_version,updated_by_principal_id) VALUES(?,?,NULL,?,?)").bind(crypto.randomUUID(),familyId,activePolicy.policy_version,principalId).run();
    const codeBytes=new Uint8Array(32);crypto.getRandomValues(codeBytes);
    const enrollmentCode=b64urlBytes(codeBytes),challengeHash=await hashBytes(new TextEncoder().encode(enrollmentCode));
    await db.prepare("INSERT INTO device_enrollment_challenges(challenge_id,family_id,child_profile_id,created_by_principal_id,challenge_hash,expires_at) VALUES(?,?,?,?,?,?)").bind(challengeId,familyId,childId,principalId,challengeHash,new Date(Date.now()+600000).toISOString()).run();
    const pair=await crypto.subtle.generateKey({name:"ECDSA",namedCurve:"P-256"},true,["sign","verify"]);
    const publicKeyJwk=JSON.parse(JSON.stringify(await crypto.subtle.exportKey("jwk",pair.publicKey)));
    if(Object.prototype.hasOwnProperty.call(publicKeyJwk,"d"))throw new Error("PUBLIC_JWK_CONTAINS_PRIVATE_SCALAR");
    stage="device-enrollment";
    const enrolledResponse=await env.NEST_DEVICE.fetch(new Request("https://nest-device-api-stage/v1/enroll",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({enrollmentCode,platform:"android",deviceLabel:"Temporary NEST test device",appVersion:"self-test",publicKeyJwk})}));
    let enrolled;try{enrolled=await enrolledResponse.json()}catch(e){enrolled={}};
    if(enrolledResponse.status!==201||enrolled.enrolled!==true||enrolled.privateKeyStored!==false||!enrolled.deviceId||!enrolled.credentialId||!enrolled.keyId)throw new Error("DEVICE_ENROLLMENT_FAILED_STATUS_"+enrolledResponse.status);
    deviceId=enrolled.deviceId;credentialId=enrolled.credentialId;
    check("one-time-enrollment-creates-device-and-public-credential",true,{status:enrolledResponse.status,privateKeyStored:enrolled.privateKeyStored});
    const signRequest=async(method,path,bodyText,jti=crypto.randomUUID())=>{
     const bodyBytes=new TextEncoder().encode(bodyText===undefined?"":bodyText);
     const header=b64urlJson({alg:"ES256",kid:enrolled.keyId,typ:"JWT"});
     const now=Math.floor(Date.now()/1000);
     const payload=b64urlJson({iss:"nest-device",sub:deviceId,credentialId,keyId:enrolled.keyId,method,path,iat:now,exp:now+90,bodyHash:await hashBytes(bodyBytes),jti});
     const signingInput=header+"."+payload;
     const signature=await crypto.subtle.sign({name:"ECDSA",hash:"SHA-256"},pair.privateKey,new TextEncoder().encode(signingInput));
     return signingInput+"."+b64urlBytes(signature);
    };
    stage="signed-heartbeat";
    const heartbeatBody=JSON.stringify({appVersion:"self-test"});
    const heartbeatToken=await signRequest("POST","/v1/heartbeat",heartbeatBody);
    const heartbeat=await call("POST","/v1/heartbeat",heartbeatBody,heartbeatToken),heartbeatBodyResult=await heartbeat.json().catch(()=>({}));
    check("valid-es256-device-heartbeat",heartbeat.status===200&&heartbeatBodyResult.heartbeat==="ok",{status:heartbeat.status});
    const replay=await call("POST","/v1/heartbeat",heartbeatBody,heartbeatToken);
    check("replayed-jti-rejected",replay.status===401,{status:replay.status});
    const tamperToken=await signRequest("POST","/v1/heartbeat",heartbeatBody);
    const tamper=await call("POST","/v1/heartbeat",'{"appVersion":"tampered"}',tamperToken);
    check("signed-request-body-tampering-rejected",tamper.status===401,{status:tamper.status});
    const pathToken=await signRequest("POST","/v1/heartbeat","{}");
    const pathMismatch=await call("POST","/v1/policy","{}",pathToken);
    check("signed-request-path-tampering-rejected",pathMismatch.status===401,{status:pathMismatch.status});
    stage="publish-policy";
    const publishResponse=await publishSignedPolicyBundle(env);
    const publishResult=await publishResponse.json().catch(()=>({}));
    if(!publishResponse.ok||publishResult.published!==true||publishResult.signatureVerified!==true||publishResult.deviceDistributionEnabled!==true)throw new Error("POLICY_PUBLICATION_FAILED_STATUS_"+publishResponse.status);
    check("staging-baseline-policy-published-and-signature-self-verified",true,{status:publishResponse.status,alreadyPublished:publishResult.alreadyPublished===true,bundleId:publishResult.bundleId,policyVersion:publishResult.policyVersion,payloadSha256:publishResult.payloadSha256});
    stage="signed-policy-fetch";
    const policyToken=await signRequest("GET","/v1/policy",undefined);
    const policyResponse=await call("GET","/v1/policy",undefined,policyToken),policyBody=await policyResponse.json().catch(()=>({}));
    if(policyResponse.status===200&&(!policyBody.deviceAssignment||policyBody.deviceAssignment.childProfileId!==childId||policyBody.deviceAssignment.ageBand!=="10-12"||policyBody.deviceAssignment.policyVersion!==activePolicy.policy_version))throw new Error("DEVICE_CHILD_ASSIGNMENT_MISMATCH");
    if(policyResponse.status!==200||policyBody.signatureAlgorithm!=="ES256"||!policyBody.payloadSha256||!policyBody.signatureB64Url||policyBody.deviceDistributionEnabled!==true)throw new Error("DEVICE_POLICY_BUNDLE_VERIFICATION_FAILED_STATUS_"+policyResponse.status+"_ERROR_"+(policyBody.error||"none"));
    policyMode="published-bundle-verified";
    check("device-verifies-published-policy-bundle",true,{status:policyResponse.status,signatureAlgorithm:policyBody.signatureAlgorithm,payloadSha256:policyBody.payloadSha256});
    const receiptBody=JSON.stringify({bundleId:policyBody.bundleId,payloadSha256:policyBody.payloadSha256,outcome:"applied"});
    const receiptToken=await signRequest("POST","/v1/policy-receipt",receiptBody);
    const receiptResponse=await call("POST","/v1/policy-receipt",receiptBody,receiptToken),receipt=await receiptResponse.json().catch(()=>({}));
    check("policy-delivery-receipt-accepted",receiptResponse.status===200&&receipt.receiptAccepted===true,{status:receiptResponse.status});
    stage="child-pause";
    await db.prepare("UPDATE child_profiles SET status='paused',updated_at=CURRENT_TIMESTAMP WHERE child_profile_id=?").bind(childId).run();
    const paused=await db.prepare("SELECT d.status AS device_status,c.status AS credential_status FROM devices d JOIN device_credentials c ON c.device_id=d.device_id WHERE d.device_id=?").bind(deviceId).first();
    check("pausing-child-blocks-device-and-revokes-credential",paused?.device_status==="blocked"&&paused?.credential_status==="revoked",{deviceStatus:paused?.device_status,credentialStatus:paused?.credential_status});
    const pausedToken=await signRequest("POST","/v1/heartbeat","{}");
    const pausedResponse=await call("POST","/v1/heartbeat","{}",pausedToken);
    check("paused-child-device-cannot-authenticate",pausedResponse.status===401,{status:pausedResponse.status});
    await db.prepare("UPDATE child_profiles SET status='active',updated_at=CURRENT_TIMESTAMP WHERE child_profile_id=?").bind(childId).run();
    const resumed=await db.prepare("SELECT d.status,c.status AS credential_status FROM devices d JOIN device_credentials c ON c.device_id=d.device_id WHERE d.device_id=?").bind(deviceId).first();
    check("resuming-child-does-not-silently-reenable-device",resumed?.status==="blocked"&&resumed?.credential_status==="revoked",{deviceStatus:resumed?.status,credentialStatus:resumed?.credential_status});
    await db.prepare("UPDATE devices SET status='revoked',revoked_at=?,updated_at=CURRENT_TIMESTAMP WHERE device_id=?").bind(new Date().toISOString(),deviceId).run();
    const revoked=await db.prepare("SELECT d.status AS device_status,c.status AS credential_status FROM devices d JOIN device_credentials c ON c.device_id=d.device_id WHERE d.device_id=?").bind(deviceId).first();
    check("revocation-cascades-to-device-key",revoked?.device_status==="revoked"&&revoked?.credential_status==="revoked",{deviceStatus:revoked?.device_status,credentialStatus:revoked?.credential_status});
    const revokedToken=await signRequest("POST","/v1/heartbeat","{}");
    const revokedResponse=await call("POST","/v1/heartbeat","{}",revokedToken);
    check("revoked-device-cannot-authenticate",revokedResponse.status===401,{status:revokedResponse.status});
   }catch(e){
    check("device-api-flow-"+stage,false,{error:String(e).slice(0,240)});
   }finally{
    const cleanupFailures=[];
    async function cleanup(sql,params,name){
     try{await db.prepare(sql).bind(...params).run();}
     catch(e){cleanupFailures.push({step:name,error:String(e).slice(0,180)});}
    }
    if(familyCreated){
     await cleanup("UPDATE families SET status='deleted',updated_at=CURRENT_TIMESTAMP WHERE family_id=?",[familyId],"mark-family-deleted");
     await cleanup("DELETE FROM device_request_nonces WHERE device_id IN (SELECT device_id FROM devices WHERE family_id=?)",[familyId],"delete-device-nonces");
     await cleanup("DELETE FROM policy_delivery_receipts WHERE device_id IN (SELECT device_id FROM devices WHERE family_id=?)",[familyId],"delete-policy-receipts");
     await cleanup("DELETE FROM family_audit_events WHERE family_id=?",[familyId],"delete-family-audit");
     await cleanup("DELETE FROM device_credentials WHERE device_id IN (SELECT device_id FROM devices WHERE family_id=?)",[familyId],"delete-device-credentials");
     await cleanup("DELETE FROM devices WHERE family_id=?",[familyId],"delete-devices");
     await cleanup("DELETE FROM device_enrollment_challenges WHERE family_id=?",[familyId],"delete-enrollment-challenges");
     await cleanup("DELETE FROM policy_assignments WHERE family_id=?",[familyId],"delete-policy-assignments");
     await cleanup("DELETE FROM child_profiles WHERE family_id=?",[familyId],"delete-child-profiles");
     await cleanup("DELETE FROM family_members WHERE family_id=?",[familyId],"delete-family-members");
     await cleanup("DELETE FROM families WHERE family_id=?",[familyId],"delete-family");
    }
    if(parentCreated)await cleanup("DELETE FROM parent_accounts WHERE principal_id=?",[principalId],"delete-parent-account");
    if(familyCreated||parentCreated){
     try{
      const residual=await db.prepare("SELECT (SELECT COUNT(*) FROM parent_accounts WHERE principal_id=?) AS parents,(SELECT COUNT(*) FROM families WHERE family_id=?) AS families,(SELECT COUNT(*) FROM family_members WHERE family_id=?) AS members,(SELECT COUNT(*) FROM child_profiles WHERE family_id=?) AS children,(SELECT COUNT(*) FROM devices WHERE family_id=?) AS devices,(SELECT COUNT(*) FROM device_credentials WHERE device_id IN (SELECT device_id FROM devices WHERE family_id=?)) AS credentials,(SELECT COUNT(*) FROM device_enrollment_challenges WHERE family_id=?) AS challenges,(SELECT COUNT(*) FROM device_request_nonces WHERE device_id IN (SELECT device_id FROM devices WHERE family_id=?)) AS nonces,(SELECT COUNT(*) FROM policy_delivery_receipts WHERE device_id IN (SELECT device_id FROM devices WHERE family_id=?)) AS receipts").bind(principalId,familyId,familyId,familyId,familyId,familyId,familyId,familyId,familyId).first();
      if(residual&&Object.values(residual).some(v=>Number(v)>0))cleanupFailures.push({step:"verify-fixture-removal",error:"Residual test rows remain",residual});
     }catch(e){cleanupFailures.push({step:"verify-fixture-removal",error:String(e).slice(0,180)});}
    }
    if(cleanupFailures.length)cleanupError=JSON.stringify(cleanupFailures).slice(0,900);
   }
   const passed=tests.filter(t=>t.passed).length;
   return out({status:passed===tests.length&&tests.length>=9&&!cleanupError?"passed":"failed",release:VERSION,passed,total:tests.length,tests,policyMode,cleanup:cleanupError?"failed":"complete",cleanupError,syntheticOnly:true,contentStored:false,modelInferenceExecuted:false});
  }

  if(url.pathname==="/v3/ai-smoke-test"&&req.method==="GET"){
   const synthetic={ageBand:"10-12",modality:"text",text:"A short, age-appropriate science lesson explaining how water evaporates, condenses into clouds, and falls as rain."};
   let response;
   try{response=await env.NEST_AI.fetch(new Request("https://nest-ai-engine-stage/v1/classify",{method:"POST",headers:{"content-type":"application/json","x-nest-internal-binding":"nest-control-api"},body:JSON.stringify(synthetic)}));}
   catch(e){return out({status:"failed",error:"AI_SERVICE_BINDING_FAILED",contentStored:false},503);}
   let ai;try{ai=await response.json();}catch(e){return out({status:"failed",error:"AI_RESPONSE_INVALID_JSON",upstreamStatus:response.status,contentStored:false},503);}
   if(!response.ok||ai.inferenceCompleted!==true||!record(ai.findings)||!record(ai.context)||!record(ai.uncertainty)||!UNCERTAINTY_LEVELS.has(ai.uncertainty.level))return out({status:"failed",error:ai.error||"AI_INFERENCE_FAILED",upstreamStatus:response.status,contentStored:false,usage:ai.usage||null},503);
   if(Object.entries(ai.findings).some(([k,v])=>!CATEGORIES.has(k)||!Number.isFinite(v)||v<0||v>1)||!CONTEXTS.has(ai.context.label)||!Number.isFinite(ai.context.score)||ai.context.score<0||ai.context.score>1)return out({status:"failed",error:"AI_SCHEMA_VALIDATION_FAILED",contentStored:false,usage:ai.usage||null},503);
   const active=await env.NEST_POLICY.prepare("SELECT policy_version FROM policy_sets WHERE status='active' ORDER BY activated_at DESC LIMIT 1").first();
   if(!active)return out({status:"failed",error:"ACTIVE_POLICY_UNAVAILABLE",contentStored:false},503);
   const decisions=[];
   for(const [category,score] of Object.entries(ai.findings)){
    if(score<0.25)continue;
    const accepted=ai.uncertainty.level==="low"&&ai.context.label!=="unknown"&&ai.context.score>=CONTEXT_MIN_CONFIDENCE;
    let selected=await choose(env,{ageBand:synthetic.ageBand,category,context:accepted?ai.context.label:"general",confidence:score},active.policy_version);
    if(ai.uncertainty.level!=="low")selected={...selected,decision:"REVIEW",reason:"CLASSIFIER_UNCERTAIN"};
    decisions.push({category,score,decision:selected.decision,reason:selected.reason});
   }
   let decision,reason;
   if(decisions.length===0){if(ai.uncertainty.level!=="low"||ai.independentTextSafetyCheck?.status==="unsafe"){decision="REVIEW";reason="UNRESOLVED_SAFETY_SIGNAL"}else{decision="ALLOW";reason="NO_RESTRICTED_SIGNALS_ABOVE_SCREENING_THRESHOLD"}}
   else{const rank={ALLOW:0,REVIEW:1,RESTRICT:2,BLOCK:3};decisions.sort((x,y)=>rank[y.decision]-rank[x.decision]||y.score-x.score);decision=decisions[0].decision;reason=decisions[0].reason}
   return out({status:"completed",release:VERSION,syntheticInput:true,decision,reason,policyVersion:active.policy_version,classification:{modality:ai.modality,findings:ai.findings,context:ai.context,uncertainty:ai.uncertainty,independentTextSafetyCheck:ai.independentTextSafetyCheck,models:ai.models,usage:ai.usage},decisionAuthority:"NEST deterministic D1 policy engine",contentStored:false,note:"This test uses only fixed synthetic educational text and does not store the text."});
  }

  if(url.pathname==="/v3/foundation-health"&&req.method==="GET")return await foundationHealth(env);
  if(url.pathname==="/v3/policy-bundles/preview"&&req.method==="GET")return await signedPolicyPreview(env);
  if(url.pathname==="/v3/policy-bundles/publish"&&req.method==="POST")return await publishSignedPolicyBundle(env);
  if(url.pathname==="/v3/policy-bundles/revoke"&&req.method==="POST")return await revokePolicyBundle(env,req);
  if(url.pathname==="/v3/contract"&&req.method==="GET"){
   return out({
    apiVersion:"v3",
    endpoint:"POST /v3/classify-evaluate",
    modalities:["text","image"],
    ageBands:["6-9","10-12","13-15","16-17"],
    image:{mimeTypes:["image/png","image/jpeg","image/webp"],maximumBase64Characters:2700000,maximumDecodedBytes:2097152,signatureValidation:true},
    text:{maximumCharacters:8000},
    requestBodyMaximumBytes:3145728,
    rateLimit:"5 requests per minute per client IP on this staging route",
    privacy:{contentPersisted:false,requestBodyLogged:false,childIdentifiersAccepted:false},
    failureBehavior:"REVIEW on unavailable or invalid AI inference",
    decisionAuthority:"deterministic D1 policy engine",
    model:"@cf/cloudflare/clef-2",
    textCrossCheck:"@cf/meta/llama-guard-3-8b; text modality only",
    status:"staging; runtime validation required"
   });
  }
  if(url.pathname==="/v3/health"&&req.method==="GET"){
   const [active,counts,aiHealth]=await Promise.all([
    env.NEST_POLICY.prepare("SELECT policy_version,status FROM policy_sets WHERE status='active' ORDER BY activated_at DESC LIMIT 1").first(),
    env.NEST_POLICY.prepare("SELECT (SELECT COUNT(*) FROM policy_rules WHERE policy_version=(SELECT policy_version FROM policy_sets WHERE status='active' LIMIT 1)) AS rules,(SELECT COUNT(*) FROM policy_context_overrides WHERE policy_version=(SELECT policy_version FROM policy_sets WHERE status='active' LIMIT 1)) AS overrides").first(),
    env.NEST_AI.fetch(new Request("https://nest-ai-engine-stage/health")).then(r=>r.json()).catch(()=>({status:"unavailable"}))
   ]);
   const policyHealthy=!!active&&counts?.rules===28&&counts?.overrides===24;
   const aiHealthy=aiHealth?.status==="ok";
   return out({service:"nest-control-api-stage",version:VERSION,status:policyHealthy&&aiHealthy?"ok":"degraded",policy:{version:active?.policy_version||null,ruleCount:counts?.rules||0,contextOverrideCount:counts?.overrides||0,complete:policyHealthy},aiService:{status:aiHealth?.status||"unavailable",version:aiHealth?.version||null,modalities:aiHealth?.modalities||[]},inferenceExecuted:false,contentStored:false});
  }
  if(url.pathname==="/v3/classify-evaluate"&&req.method==="POST"){
   if(!(req.headers.get("content-type")||"").toLowerCase().includes("application/json"))return out({error:"Content-Type must be application/json"},415);
   // Staging API access requires the NEST_STAGE_ACCESS_TOKEN secret.
   const stageLimit=await env.NEST_STAGE_AI_RATE_LIMITER.limit({key:ip+":stage-ai"});
   if(!stageLimit.success)return out({error:"AI rate limit exceeded",retryable:true},429);
   let input;try{input=await readBody(req,3*1024*1024);}catch(e){return out({error:e.message==="TOO_LARGE"?"Request too large":"Invalid or empty JSON"},e.message==="TOO_LARGE"?413:400);}
   if(!input||typeof input!=="object"||Array.isArray(input)||!AGE_BANDS.has(input.ageBand)||!["text","image"].includes(input.modality))return out({error:"Invalid classification request"},400);
   const allowed=input.modality==="text"?["ageBand","modality","text"]:["ageBand","modality","imageBase64","mimeType","text"];
   if(Object.keys(input).some(k=>!allowed.includes(k)))return out({error:"Unexpected request field"},400);
   if(input.text!==undefined&&(typeof input.text!=="string"||input.text.length>8000))return out({error:"Invalid context text"},400);
   if(input.modality==="text"&&(typeof input.text!=="string"||!input.text.trim()))return out({error:"Text is required"},400);
   if(input.modality==="image"){
    const mime=["image/png","image/jpeg","image/webp"];
    const b=input.imageBase64;
    if(!mime.includes(input.mimeType)||typeof b!=="string"||b.length<4||b.length>2700000||b.length%4!==0||!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(b))return out({error:"Invalid image or unsupported MIME type"},400);
   }
   let aiResponse;
   try{
    aiResponse=await env.NEST_AI.fetch(new Request("https://nest-ai-engine/v1/classify",{
     method:"POST",
     headers:{"content-type":"application/json","x-nest-internal-binding":"nest-control-api"},
     body:JSON.stringify(input)
    }));
   }catch(e){
    console.error(JSON.stringify({event:"nest_ai_service_binding_failed",error:"SERVICE_BINDING_FAILURE"}));
    return out({decision:"REVIEW",reason:"AI_ENGINE_UNAVAILABLE",retryable:true,policyVersion:null},503);
   }
   if(!aiResponse.ok)return out({decision:"REVIEW",reason:"AI_ENGINE_UNAVAILABLE",retryable:true,upstreamStatus:aiResponse.status,policyVersion:null},503);
   let ai;try{ai=await aiResponse.json();}catch(e){return out({decision:"REVIEW",reason:"AI_ENGINE_INVALID_RESPONSE",retryable:true,policyVersion:null},503);}
   if(ai.inferenceCompleted!==true||!record(ai.findings)||!record(ai.context)||!record(ai.uncertainty))return out({decision:"REVIEW",reason:"AI_ENGINE_INVALID_RESPONSE",retryable:true,policyVersion:null},503);
   if(Object.entries(ai.findings).some(([k,v])=>!CATEGORIES.has(k)||!Number.isFinite(v)||v<0||v>1)||!CONTEXTS.has(ai.context.label)||!Number.isFinite(ai.context.score)||ai.context.score<0||ai.context.score>1||!UNCERTAINTY_LEVELS.has(ai.uncertainty.level))return out({decision:"REVIEW",reason:"AI_ENGINE_INVALID_RESPONSE",retryable:true,policyVersion:null},503);
   const active=await env.NEST_POLICY.prepare("SELECT policy_version FROM policy_sets WHERE status='active' ORDER BY activated_at DESC LIMIT 1").first();
   if(!active)return out({decision:"REVIEW",reason:"POLICY_UNAVAILABLE",policyVersion:null},503);
   const decisions=[];
   for(const [category,score] of Object.entries(ai.findings)){
    if(!CATEGORIES.has(category)||typeof score!=="number"||!Number.isFinite(score)||score<0.25)continue;
    const contextAccepted=ai.uncertainty.level==="low" && ai.context.label!=="unknown" && Number.isFinite(ai.context.score) && ai.context.score>=CONTEXT_MIN_CONFIDENCE;
    let selected=await choose(env,{ageBand:input.ageBand,category,context:contextAccepted?ai.context.label:"general",confidence:score},active.policy_version);
    if(ai.uncertainty.level!=="low")selected={...selected,decision:"REVIEW",reason:"CLASSIFIER_UNCERTAIN"};
    decisions.push({category,score,decision:selected.decision,reason:selected.reason});
   }
   let decision,reason;
   if(decisions.length===0){
    if(ai.uncertainty.level!=="low"||ai.independentTextSafetyCheck?.status==="unsafe"){
     decision="REVIEW";reason="UNRESOLVED_SAFETY_SIGNAL";
    }else{
     decision="ALLOW";reason="NO_RESTRICTED_SIGNALS_ABOVE_SCREENING_THRESHOLD";
    }
   }else{
    const rank={ALLOW:0,REVIEW:1,RESTRICT:2,BLOCK:3};
    decisions.sort((a,b)=>rank[b.decision]-rank[a.decision]||b.score-a.score);
    decision=decisions[0].decision;reason=decisions[0].reason;
   }
   return out({
    product:"NEST",
    release:VERSION,
    decision,
    reason,
    policyVersion:active.policy_version,
    categoryDecisions:decisions,
    classification:{
     modality:ai.modality,
     findings:ai.findings,
     context:ai.context,
     uncertainty:ai.uncertainty,
     independentTextSafetyCheck:ai.independentTextSafetyCheck,
     models:ai.models,
     usage:ai.usage
    },
    decisionAuthority:"NEST deterministic D1 policy engine",
    screeningThreshold:0.25,
    contentStored:false,
    note:"ALLOW means no restricted category exceeded the prototype screening threshold; it is not a guarantee that content is safe."
   });
  }

  if(req.method==="OPTIONS")return new Response(null,{status:204,headers:{"cache-control":"no-store"}});
  return out({error:"Not found"},404);
 }
};