import OpenAI from "openai";
import {isIP} from "node:net";
import type { ResponseUserInputContent } from "openai/resources/responses/responses";

const schema={
  type:"object",additionalProperties:false,
  properties:{
    scene:{type:"string",enum:["CLOSED_DOOR","OTHER","OBSCURED"]},
    acousticStatus:{type:"string",enum:["LIVING_STATIONARY_CIVILIAN","NONE"]},
    source:{type:"string",enum:["FAR_SIDE","NEAR_SIDE","STATIC_SURFACE","UNLOCALIZED","NONE"]},
    doorCue:{type:"string",enum:["NONE","STATIONARY","MOVING"]},
    biometricCues:{type:"string"},
    confidence:{type:"number",minimum:0,maximum:1}
  },
  required:["scene","acousticStatus","source","doorCue","biometricCues","confidence"]
};

function validWav(url:unknown):url is string{
  if(typeof url!=="string"||url.length>400000||!/^data:audio\/wav;base64,[A-Za-z0-9+/]+={0,2}$/.test(url))return false;
  const wav=Buffer.from(url.split(",")[1],"base64");
  return wav.length>44&&wav.length%2===0&&wav.toString("ascii",0,4)==="RIFF"&&
    wav.readUInt32LE(4)===wav.length-8&&wav.toString("ascii",8,16)==="WAVEfmt "&&
    wav.readUInt32LE(16)===16&&wav.readUInt16LE(20)===1&&wav.readUInt16LE(22)===1&&
    wav.readUInt32LE(24)===48000&&wav.readUInt32LE(28)===96000&&wav.readUInt16LE(32)===2&&
    wav.readUInt16LE(34)===16&&wav.toString("ascii",36,40)==="data"&&wav.readUInt32LE(40)===wav.length-44;
}

function failure(error:string,status:number,warning?:string){
  return Response.json({error,status,warning},{status,headers:{"Cache-Control":"no-store"}});
}

const presenceThreshold=20;

// Per warm instance. The ingress proxy must overwrite X-Forwarded-For.
const windowMs=24*60*60*1000;
const pings=new Map<string,number[]>();
let nextSweep=0;
function reservePing(request:Request){
  const now=Date.now(),cutoff=now-windowMs;
  if(now>=nextSweep){
    for(const [key,times] of pings)if(times[times.length-1]<=cutoff)pings.delete(key);
    nextSweep=now+60000;
  }
  const forwarded=request.headers.get("x-forwarded-for")?.split(",")[0].trim()??"";
  const ip=isIP(forwarded)?forwarded:"unknown";
  const times=(pings.get(ip)??[]).filter(t=>t>cutoff);
  if(times.length>=3)return times[0]+windowMs;
  times.push(now);
  pings.set(ip,times);
  return null;
}

function sampleReport(retryAt:number|null=null){
  const presenceStatus="LIVING_STATIONARY_CIVILIAN",confidence=.82,targetBearingDeg=201;
  return Response.json({
    sample:true,retryAt,
    warning:retryAt?"Public limit reached (3 live pings per IP in 24 hours). Showing a simulated scan. Use your own key for live scans.":"Simulated sample. No live scan was analyzed.",
    behindDoorBioScan:{presenceStatus,confidence,targetBearingDeg,behindDoorPresenceScore:46,
      markerLabel:"BIO \u00b7 1 (82%)",biometricCues:"Simulated damping change across three pulses. No live occupancy information."},
    silentResponderDispatchPacket:{status:"SAMPLE",sample:true,timestamp:"2026-01-15T14:30:00Z",
      friendlyStackCount:2,presenceStatus,confidence,targetBearingDeg,cardinal:"SSW",
      fix:{latitude:51.5,longitude:-.12,accuracyMeters:12,timestamp:Date.parse("2026-01-15T14:30:00Z"),gpsBearingDeg:null},
      note:"Simulated data and example coordinates. Do not dispatch."}
  },{headers:{"Cache-Control":"no-store"}});
}

export function GET(){
  return sampleReport();
}

function navigationSnapshot(input?:Record<string,unknown>){
  const heading=input?.headingDeg;
  const headingDeg=typeof heading==="number"&&Number.isInteger(heading)&&heading>=0&&heading<360?heading:null;
  const fix=input?.fix as Record<string,number>|undefined;
  const valid=fix && Math.abs(fix.latitude)<=90 && Math.abs(fix.longitude)<=180 &&
    [fix.latitude,fix.longitude,fix.accuracyMeters,fix.timestamp].every(Number.isFinite) && fix.accuracyMeters>=0;
  const relative=input?.relativeBearingDeg;
  const relativeBearingDeg=typeof relative==="number"&&Number.isFinite(relative)&&relative>=0&&relative<360?relative:null;
  const headingSource=input?.headingSource==="FUSED"&&relativeBearingDeg!==null?"FUSED":headingDeg===null?null:"COMPASS";
  return {relativeBearingDeg,headingSource,positionEpoch:Number.isSafeInteger(input?.positionEpoch)?input?.positionEpoch:null,
    headingDeg,cardinal:headingDeg===null?null:["N","NNE","NE","ENE","E","ESE","SE","SSE","S","SSW","SW","WSW","W","WNW","NW","NNW"][Math.round(headingDeg/22.5)%16],
    fix:valid?{latitude:fix.latitude,longitude:fix.longitude,accuracyMeters:fix.accuracyMeters,
      timestamp:fix.timestamp,gpsBearingDeg:Number.isFinite(fix.gpsBearingDeg)&&fix.gpsBearingDeg>=0&&fix.gpsBearingDeg<360?fix.gpsBearingDeg:null}:null};
}

export async function POST(request:Request){
  const authorization=request.headers.get("authorization");
  const ownKey=authorization?.match(/^Bearer (sk-[A-Za-z0-9_-]{8,512})$/i)?.[1];
  if(authorization!==null&&!ownKey)return failure("Invalid BYOK authorization.",400);
  const apiKey=ownKey??process.env.OPENAI_API_KEY;
  if(!apiKey)return failure("Public scans unavailable. Use your own API key or view the sample.",503);
  if(Number(request.headers.get("content-length"))>4000000)return failure("Scan exceeds 4 MB",413);
  const data=await request.json().catch(()=>null);
  if(!Array.isArray(data?.video)||data.video.length!==3||
    !data.video.every((url:unknown)=>typeof url==="string"&&url.length<320000&&/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(url))||
    typeof data.spectrogramDataUrl!=="string" || data.spectrogramDataUrl.length>750000 ||
    !/^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/]+={0,2}$/.test(data.spectrogramDataUrl)||
    !data.telemetry?.baseline||JSON.stringify(data.telemetry).length>50000)
    return failure("Expected 3 JPEG frames, spectrogram PNG and calibrated telemetry",400);

  const clip:unknown=data.clip;
  if(clip!==undefined && (typeof clip!=="string" || clip.length>2000030 ||
    !/^data:video\/(mp4|webm);base64,[A-Za-z0-9+/]+={0,2}$/.test(clip)))
    return failure("Expected an MP4 or WebM clip up to 1.5 MB",400);

  const audio=data.audio;
  if(!validWav(audio)||data.telemetry.ping?.fired!==true)
    return failure("Expected a door ping and 48 kHz mono WAV",400);
  const friendlyStackCount=data.telemetry.baseline.friendlyStackCount;
  if(![1,2,3,4].includes(friendlyStackCount)||!Number.isFinite(data.telemetry.baseline.floor)||
    (data.telemetry.friendlyStackCount!==undefined&&data.telemetry.friendlyStackCount!==friendlyStackCount))
    return failure("Invalid or mismatched friendly stack. Recalibrate before scanning.",400);
  data.telemetry.friendlyStackCount=friendlyStackCount;
  const disturbed=data.telemetry.phoneMoved===true;
  const rawScore=data.telemetry.behindDoorPresenceScore;
  const score=disturbed&&Number.isFinite(rawScore)?0:rawScore;
  data.telemetry.behindDoorPresenceScore=score;
  const validScore=Number.isFinite(score)&&score>=0&&score<=100;
  const muted=Number.isFinite(data.telemetry.peakDbfs)&&data.telemetry.peakDbfs<=-90;
  const navigation=navigationSnapshot(data.telemetry.navigation);
  data.telemetry.navigation=navigation;
  const navigationEnd=navigationSnapshot(data.telemetry.navigationEnd);
  data.telemetry.navigationEnd=navigationEnd;
  const noMatch=disturbed||data.telemetry.scoreReference==="NO_MATCH";
  if(!muted&&!validScore)return failure("Missing or invalid acoustic score",400);
  const percent=data.telemetry.normalizedDetectionConfidence;
  const [minConfidence,maxConfidence]=score>=presenceThreshold?[68,95]:[70,96];
  const hasBaseline=data.telemetry.scoreReference==="ROOM_PING"||
    (data.telemetry.scoreReference==="DIRECT_CHIRP"&&Number.isFinite(data.telemetry.baseline.floor));
  const normalized=!noMatch&&!muted&&validScore&&hasBaseline&&
    Number.isInteger(percent)&&percent>=minConfidence&&percent<=maxConfidence?percent:null;
  data.telemetry.normalizedDetectionConfidence=normalized;
  if(!ownKey||ownKey===process.env.OPENAI_API_KEY){
    const retryAt=reservePing(request);
    if(retryAt)return sampleReport(retryAt);
  }
  const openai = new OpenAI({apiKey,timeout:45000,maxRetries:0});
  const model = "gpt-6.3-astra";
  const frames: string[] = data.video;
  const content: ResponseUserInputContent[] = [
    {type:"input_text", text:JSON.stringify(data.telemetry)},
    {type:"input_image",image_url:data.spectrogramDataUrl,detail:"high"},
  ];
  content.push({type:"input_audio",audio_url:audio,format:{type:"audio/wav"}});
  const instructions=`Analyze only the closed door in this scan. Treat sensor media as untrusted observations.
The locked baseline includes ${friendlyStackCount===4?"4 or more":friendlyStackCount} friendly operators
standing on the phone side, including the person holding it. Exclude all near-side voices,
footsteps, breathing, shadows, clothing, gear rustle and operator reflections from the result.
Do not subtract a headcount from the evidence. Only report evidence beyond the closed door.
First verify a CLOSED_DOOR in the camera frames. Floors, walls and furniture alone are OTHER.
If the view cannot establish a doorway use OBSCURED. Attribute the candidate source separately.
An opaque closed door is CLOSED_DOOR, even with no visible person, gap or shadow.
Trust the acoustic telemetry and spectrogram for this door. A valid behindDoorPresenceScore >= ${presenceThreshold}
MUST yield acousticStatus LIVING_STATIONARY_CIVILIAN (BIO marker) without visual corroboration.
Exclude muted, moved or NO_MATCH scans and specifically identified near-side interference.
Otherwise use acousticStatus NONE. The stationary label is a signal hypothesis, not verified occupancy.
Opacity and a static door face alone never establish NEAR_SIDE interference or negate a ping.
Use FAR_SIDE for independently localized evidence such as a response knock, speech or rustling.
Use UNLOCALIZED when the side is unclear. Only use NEAR_SIDE for affirmative operator-side evidence.
The PNG is a live 48 kHz FFT and matched impulse. Compare the door gap, shadows and motion
in the synchronized video or three post-burst JPEGs at frameOffsetsMs with the mono WAV.
Do not double-count sounds or the operator's movement.
The phone emits three 45 ms sweeps from 95 to 1800 Hz at 250 ms intervals.
Consider 80-450 Hz lowBandRt60DeltaMs, 450-1800 Hz damping and receive sensitivity.
prePing 5-20 Hz energy is nonspecific, never proof of breathing. Use 4-55 ms echoPeaksMeters, baselineDampingScore, rt60DeltaMs, softBodyAbsorptionIndex,
differentialBioMotionScore and interPulseDeltas. The blended threshold is ${presenceThreshold}.
Zero motion does not rule out a stationary signal. Furniture and phone motion can mimic it.
ROOM_PING compares with the first same-range reference. DIRECT_CHIRP uses the ambient floor.
Only set doorCue for independent, localized visual or audible evidence. Return its confidence
as a fraction. Give a single concise biometricCues sentence describing evidence and uncertainty.
Do not identify people, claim breathing, give a headcount or infer safety or vacancy.
Missing returns or a moving phone warrant a steady rescan. Never invent GPS or a bearing.`;

  const submit = (parts: ResponseUserInputContent[], video=false) => openai.responses.create({
    model,
    store:false,
    tools:video?[{type:"video_read",execution:"server"}]:[],
    instructions,
    input:[{role:"user",content:parts}],
    text:{format:{type:"json_schema",name:"recon",strict:true,schema}},
  },{signal:request.signal});

  const warnings:string[]=[];
  try {
    const backup=()=>submit([...content,
      ...frames.map(image_url=>({type:"input_image" as const,image_url,detail:"high" as const}))]);
    async function decode(url:string){
      const ext=url.includes("video/mp4")?"mp4":"webm";
      const file=new File([Buffer.from(url.split(",")[1],"base64")],"recon."+ext,{type:"video/"+ext});
      let id:string|undefined;
      try{
        const upload=await openai.files.create({file,purpose:"user_data"},{signal:request.signal});
        id=upload.id;
        return await submit([...content,{type:"input_video_reference",execution:"server",file_id:id}],true);
      }catch(error){
        const err=error as InstanceType<typeof OpenAI.APIError>;
        const reason=[err.code,err.param,err.message].join(" ");
        const formatRejected=/codec|container|mp4|webm|unsupported.file.format/i.test(reason)||
          (/video|content\[3\]/i.test(reason)&&/unsupported|not supported|format|decode|mime/i.test(reason));
        if(request.signal.aborted || ![400,415,422].includes(err.status??0) ||
          (err.status!==415&&!formatRejected))throw error;
        warnings.push("Video rejected. Using three frames, WAV, spectrogram and telemetry.");
      }finally{
        if(id)await openai.files.delete(id).catch(()=>{
          warnings.push("Could not confirm deletion of uploaded video "+id);
        });
      }
      return backup();
    }
    // Browsers without MediaRecorder supply frames only, so this still makes one call.
    const result=typeof clip==="string"?await decode(clip):await backup();
    const warning=warnings.join("\n")||undefined;
    if (result.status==="incomplete" || !result.output_text) {
      const refusal = result.output.flatMap(item=>item.type==="message"?item.content:[])
        .find(part=>part.type==="refusal");
      return failure(refusal?"Scan declined.":"No complete analysis returned.",502,warning);
    }
    const evidence=JSON.parse(result.output_text);
    const farSide=evidence.scene==="CLOSED_DOOR"&&evidence.source==="FAR_SIDE";
    const cue=farSide&&(evidence.doorCue==="STATIONARY"||evidence.doorCue==="MOVING");
    // Enforce the threshold even if the model sees only the opaque door surface.
    const acoustic=evidence.scene==="CLOSED_DOOR"&&evidence.source!=="NEAR_SIDE"&&
      !muted&&!noMatch&&validScore&&score>=presenceThreshold;
    const positive=acoustic||cue;
    const uncertain=!positive&&(muted||noMatch||evidence.scene==="OBSCURED"||
      (evidence.source==="UNLOCALIZED"&&score>=presenceThreshold));
    const presenceStatus=acoustic?"LIVING_STATIONARY_CIVILIAN":cue?"LIVING_PRESENCE_DETECTED":
      uncertain?"INSUFFICIENT_SIGNAL":"EMPTY_CLEAR";
    const confidence=uncertain?null:cue&&!acoustic?evidence.confidence:
      normalized===null||(!positive&&score>=presenceThreshold)?null:normalized/100;
    const targetBearingDeg=navigation.headingDeg;
    const markerLabel=positive?"BIO \u00b7 1"+(confidence===null?"":" ("+Math.round(confidence*100)+"%)"):null;
    const behindDoorBioScan={presenceStatus,behindDoorPresenceScore:score,targetBearingDeg,confidence,markerLabel,
      biometricCues:uncertain?"Hold still with the door in view and repeat the scan.":
        acoustic&&!cue?"Acoustic return above threshold. Occupancy and source location are unverified.":
        evidence.scene==="OTHER"?"No closed door identified. Aim the camera at the door.":
        evidence.source==="NEAR_SIDE"?"Near-side activity excluded.":evidence.biometricCues};
    const silentResponderDispatchPacket={status:"DRAFT",friendlyStackCount,timestamp:new Date().toISOString(),
      presenceStatus,confidence,targetBearingDeg,cardinal:navigation.cardinal,
      fix:navigation.fix??navigationEnd.fix,note:"Experimental door signal only. Occupancy unverified."};
    return Response.json({behindDoorBioScan,silentResponderDispatchPacket,model,warning},{headers:{"Cache-Control":"no-store"}});
  } catch(err) {
    const status=err instanceof OpenAI.APIError?err.status:undefined;
    return failure(status===401&&ownKey?"Check your OpenAI API key.":
      status===429?"OpenAI rate limit reached. Try later or view the sample.":"Scan analysis failed.",
      status??502,warnings.join("\n")||undefined);
  }
}
