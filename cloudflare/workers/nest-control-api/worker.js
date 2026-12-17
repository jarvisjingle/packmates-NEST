const VERSION = "0.3.0";
const AGE_BANDS = new Set(["6-9", "10-12", "13-15", "16-17"]);
const CATEGORIES = new Set(["explicit_sexual_content","sexualized_imagery","graphic_violence","self_harm","gambling","adult_substances","adult_advertising"]);
const CONTEXTS = new Set(["general","education","health","art","news","unknown"]);
const HEADERS = {"content-type":"application/json; charset=utf-8","cache-control":"no-store","x-content-type-options":"nosniff","referrer-policy":"no-referrer","x-frame-options":"DENY"};
function out(data,status=200){return new Response(JSON.stringify(data),{status,headers:HEADERS});}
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
  {name:"explicit-content-general-block",input:base,want:"BLOCK",reason:"EXPLICIT_SEXUAL_CONTENT"},
  {name:"high-confidence-education-context-review",input:{...base,context:{label:"education",score:0.99}},want:"REVIEW",reason:"CONTEXTUAL_EXCEPTION_REQUIRES_REVIEW"},
  {name:"low-confidence-context-cannot-apply-exception",input:{...base,context:{label:"education",score:0.50}},want:"BLOCK",reason:"EXPLICIT_SEXUAL_CONTENT"},
  {name:"low-category-score-review",input:{...base,finding:{category:"explicit_sexual_content",score:0.20}},want:"REVIEW",reason:"LOW_CONFIDENCE"},
  {name:"uncertain-classifier-review",input:{...base,uncertainty:{level:"medium",reasonCodes:["MODEL_DISAGREEMENT"]}},want:"REVIEW",reason:"CLASSIFIER_UNCERTAIN"},
  {name:"young-child-graphic-violence-restrict",input:{...base,profile:{ageBand:"6-9"},finding:{category:"graphic_violence",score:0.99}},want:"RESTRICT",reason:"GRAPHIC_VIOLENCE"}
 ];
 const tests=[];
 for(const t of cases){
  const result=await evaluateClassification(env,t.input,version);
  tests.push({name:t.name,passed:result.decision===t.want && result.reason===t.reason,expected:t.want,actual:result.decision,reason:result.reason,contextLabelUsed:result.contextLabelUsed});
 }
 const passed=tests.filter(t=>t.passed).length;
 return {status:passed===tests.length?"passed":"failed",policyVersion:version,passed,total:tests.length,tests};
}

export default {
 async fetch(req,env){
  const url=new URL(req.url),ip=req.headers.get("cf-connecting-ip")||"unknown";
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
  if(req.method==="OPTIONS")return new Response(null,{status:204,headers:{"cache-control":"no-store"}});
  return out({error:"Not found"},404);
 }
};