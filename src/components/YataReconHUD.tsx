import {sonarAudio,rate,burstMs,type FriendlyStackCount,type measure} from "@/lib/yataAcousticEngine";

type Fix={latitude:number,longitude:number,accuracyMeters:number,gpsBearingDeg:number|null,timestamp:number};
export type Navigation={relativeBearingDeg:number|null,headingSource:"FUSED"|"COMPASS"|null,positionEpoch:number,headingDeg:number|null,cardinal:string|null,fix:Fix|null};
const wrap=(n:number)=>(Math.round(n)%360+360)%360;

function cardinal(deg:number){
  return ["N","NNE","NE","ENE","E","ESE","SE","SSE","S","SSW","SW","WSW","W","WNW","NW","NNW"][Math.round(deg/22.5)%16];
}

export function bearingGuidance(targetBearingDeg:number,currentHeadingDeg:number|null){
  const target=String(targetBearingDeg).padStart(3,"0")+"\u00b0 "+cardinal(targetBearingDeg);
  const prefix="TARGET BEARING: "+target+" \u00b7 ";
  if(currentHeadingDeg===null)return {aligned:false,text:prefix+"COMPASS UNAVAILABLE"};
  const turn=(targetBearingDeg-currentHeadingDeg+540)%360-180;
  if(Math.abs(turn)<=10)return {aligned:true,text:"ON TARGET \u00b7 "+target+" \u2014 STRAIGHT AHEAD"};
  return {aligned:false,text:prefix+"TURN "+(turn<0?"LEFT ":"RIGHT ")+Math.abs(turn)+"\u00b0 TO FACE"};
}

export function watchNavigation(update:(reading:Navigation)=>void){
  let active=true,watch:number|undefined,fix:Fix|null=null;
  let heading:number|null=null,seen=0,lastAlpha:number|null=null,relativeAt=0;
  let relative=0,positionEpoch=0,lastStep=0,lastMotion=0,lastCorrection=0;
  let positionAngle:number|null=null,usingRelative=false;
  const difference=(to:number,from:number)=>(to-from+540)%360-180;
  function motion(e:DeviceMotionEvent){
    const a=e.acceleration;
    if(!a)return;
    const magnitude=Math.hypot(a.x??0,a.y??0,a.z??0);
    const now=Date.now();
    if(magnitude<1.8||now-lastStep<280)return;
    if(now-lastStep<1100){positionEpoch++;lastMotion=now;positionAngle=null}
    lastStep=now;
  }
  function snapshot():Navigation{
    const now=Date.now();
    const headingDeg=heading!==null&&now-seen<10000?wrap(heading):null;
    const hasRelative=lastAlpha!==null&&now-relativeAt<2500;
    return {headingDeg,relativeBearingDeg:hasRelative?wrap(relative):null,positionEpoch,
      headingSource:headingDeg===null?null:hasRelative?"FUSED":"COMPASS",cardinal:headingDeg===null?null:cardinal(headingDeg),
      fix:fix&&now-fix.timestamp<30000?fix:null};
  }
  function orientation(event:Event){
    const e=event as DeviceOrientationEvent & {webkitCompassHeading?:number,webkitCompassAccuracy?:number};
    const now=Date.now(),apple=e.webkitCompassHeading;
    const alpha=e.alpha;
    const hasAlpha=typeof alpha==="number"&&Number.isFinite(alpha);
    // Relative orientation is browser sensor fusion. Integrate the shortest
    // signed delta, never interpreting an arbitrary starting alpha as north.
    if(e.type==="deviceorientation"&&!e.absolute&&hasAlpha){
      if(lastAlpha!==null && now-relativeAt<2500){
        const turn=difference(lastAlpha,alpha);
        relative+=turn;
        if(heading!==null&&now-seen<10000){heading=(heading+turn+360)%360;seen=now}
      }
      lastAlpha=alpha;relativeAt=now;
    }
    const absolute=typeof apple==="number"&&Number.isFinite(apple)&&apple>=0&&(e.webkitCompassAccuracy??0)>=0
      ?apple:(e.absolute||e.type==="deviceorientationabsolute")&&hasAlpha?360-alpha:null;
    if(absolute!==null){
      if(heading===null||now-seen>=10000||lastAlpha===null||now-relativeAt>=2500)heading=absolute;
      else{
        const error=difference(absolute,heading);
        // Ignore magnetic jumps. Slowly trim small accumulated yaw errors.
        if(Math.abs(error)<12)heading=(heading+error*Math.min(.05,(now-lastCorrection)/15000)+360)%360;
      }
      seen=now;lastCorrection=now;
    }
    const relativeAvailable=lastAlpha!==null&&now-relativeAt<2500;
    // Never compare an absolute compass angle with the relative session zero.
    if(relativeAvailable!==usingRelative){positionAngle=null;usingRelative=relativeAvailable}
    const angle=relativeAvailable?wrap(relative):heading;
    if(angle!==null){
      positionAngle??=angle;
      if(Math.abs(difference(angle,positionAngle))>=65){
        positionEpoch++;lastMotion=now;positionAngle=angle;
      }
    }
  }
  async function listen(){
    const api=window.DeviceOrientationEvent as (typeof DeviceOrientationEvent & {
      requestPermission?:(absolute?:boolean)=>Promise<string>
    })|undefined;
    const motionApi=window.DeviceMotionEvent as (typeof DeviceMotionEvent & {
      requestPermission?:()=>Promise<string>
    })|undefined;
    const allowed=async(request?:()=>Promise<string>)=>{
      try{return !request||await request()==="granted"}catch{return false}
    };
    const [orientationOK,motionOK]=await Promise.all([
      allowed(api?.requestPermission?.bind(api,true)),allowed(motionApi?.requestPermission?.bind(motionApi))
    ]);
    if(!active)return;
    if(orientationOK){
      window.addEventListener("deviceorientationabsolute",orientation);
      window.addEventListener("deviceorientation",orientation);
    }
    if(motionOK)window.addEventListener("devicemotion",motion);
  }
  // Invoke directly from Activate sensors for iOS gesture-based permission.
  void listen().catch(()=>{});
  try{
    watch=navigator.geolocation?.watchPosition(({coords:c,timestamp})=>{
      if(!active)return;
      fix={latitude:c.latitude,longitude:c.longitude,accuracyMeters:c.accuracy,timestamp,
        gpsBearingDeg:c.heading!==null&&Number.isFinite(c.heading)&&c.heading>=0?wrap(c.heading):null};
    },()=>{fix=null},{enableHighAccuracy:true,maximumAge:5000,timeout:15000});
  }catch{fix=null}
  const timer=window.setInterval(()=>update(snapshot()),250);
  return {snapshot,position:()=>({positionEpoch,lastMotion}),stop(){
    active=false;
    clearInterval(timer);
    window.removeEventListener("devicemotion",motion);
    window.removeEventListener("deviceorientationabsolute",orientation);
    window.removeEventListener("deviceorientation",orientation);
    if(watch!==undefined)navigator.geolocation.clearWatch(watch);
  }};
}

export async function openReconStream(){
  const stream=await navigator.mediaDevices.getUserMedia({
    video:{facingMode:{ideal:"environment"}},audio:sonarAudio
  });
  const mic=stream.getAudioTracks()[0];
  const processing=["echoCancellation","noiseSuppression","autoGainControl"] as const;
  const settings=mic.getSettings();
  if(processing.some(key=>settings[key]===true)){
    // Retry only supported switches. Keep capture usable if the driver rejects them.
    const exact=Object.fromEntries(processing.filter(k=>settings[k]!==undefined)
      .map(k=>[k,{exact:false}]));
    await mic.applyConstraints({...sonarAudio,...exact}).catch(()=>{});
  }
  return stream;
}

export function microphoneSettings(stream:MediaStream){
  const {echoCancellation,noiseSuppression,autoGainControl,sampleRate}=stream.getAudioTracks()[0].getSettings();
  return {echoCancellation,noiseSuppression,autoGainControl,sampleRate};
}

export type Facing="user"|"environment";
export async function flipCamera(stream:MediaStream,current:Facing){
  const tracks=stream.getVideoTracks();
  const previous=tracks[0]?.getSettings().deviceId;
  const wanted=current==="user"?"environment":"user";
  for(const track of tracks){track.stop();stream.removeTrack(track)}
  async function attach(video:MediaTrackConstraints,alternate:boolean){
    const next=await navigator.mediaDevices.getUserMedia({video,audio:false});
    const track=next.getVideoTracks()[0];
    const settings=track?.getSettings();
    if(!track||!stream.getAudioTracks().some(t=>t.readyState==="live")||
      (alternate&&((previous&&settings.deviceId===previous)||settings.facingMode===current))){
      next.getTracks().forEach(t=>t.stop());
      return false;
    }
    stream.addTrack(track);
    return true;
  }
  try{
    if(await attach({facingMode:{exact:wanted}},true))return wanted;
  }catch{/* Desktop webcams often lack facingMode. */}
  try{
    const devices=await navigator.mediaDevices.enumerateDevices();
    const other=devices.find(d=>d.kind==="videoinput"&&d.deviceId&&d.deviceId!==previous);
    if(other&&await attach({deviceId:{exact:other.deviceId}},true))return wanted;
  }catch{/* Reopen the original camera below. */}
  if(previous&&await attach({deviceId:{exact:previous}},false).catch(()=>false))return current;
  if(await attach({facingMode:{ideal:current}},false))return current;
  throw Error("Camera unavailable. Try Flip Camera again.");
}

export function wavDataUrl(samples:Float32Array){
  const bytes=new Uint8Array(44+samples.length*2);
  const view=new DataView(bytes.buffer);
  const tag=(offset:number,text:string)=>bytes.set(new TextEncoder().encode(text),offset);
  tag(0,"RIFF");tag(8,"WAVEfmt ");tag(36,"data");
  for(const [offset,value] of [[4,bytes.length-8],[16,16],[24,rate],[28,rate*2],[40,bytes.length-44]])
    view.setUint32(offset,value,true);
  for(const [offset,value] of [[20,1],[22,1],[32,2],[34,16]])view.setUint16(offset,value,true);
  samples.forEach((v,i)=>view.setInt16(44+i*2,Math.round(32767*Math.max(-1,Math.min(1,v))),true));
  let binary="";
  for(let i=0;i<bytes.length;i+=8192)binary+=String.fromCharCode(...bytes.subarray(i,i+8192));
  return "data:audio/wav;base64,"+btoa(binary);
}

function dataUrl(blob:Blob){
  return new Promise<string>((resolve,reject)=>{
    const reader=new FileReader();
    reader.onload=()=>resolve(String(reader.result));
    reader.onerror=()=>reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

function startRecorder(stream:MediaStream){
  if(typeof MediaRecorder==="undefined")return;
  for(const mimeType of ["video/mp4","video/webm;codecs=vp8,opus","video/webm"]){
    try{
      if(!MediaRecorder.isTypeSupported(mimeType))continue;
      const recorder=new MediaRecorder(stream,{mimeType,videoBitsPerSecond:600000,audioBitsPerSecond:64000});
      const chunks:Blob[]=[];
      let failed=false;
      const done=new Promise<Blob|undefined>(resolve=>{
        recorder.ondataavailable=e=>{if(e.data.size)chunks.push(e.data)};
        recorder.onerror=()=>{failed=true;resolve(undefined)};
        recorder.onstop=()=>resolve(failed?undefined:new Blob(chunks,{type:mimeType.split(";")[0]}));
      });
      recorder.start();
      return {recorder,done};
    }catch{
      // Some devices advertise MP4 but cannot start an encoder for this stream.
    }
  }
}

export function FriendlyStack({count,disabled,onSelect}:{
  count:FriendlyStackCount,disabled:boolean,onSelect:(count:FriendlyStackCount)=>void
}){
  return <div role="group" aria-label="Friendly Stack" style={{display:"flex",gap:4,alignItems:"center"}}>
    <small style={{marginRight:3}}>Friendly Stack:</small>
    {([1,2,3,4] as const).map(n=><button key={n} type="button" disabled={disabled}
      aria-pressed={count===n} onClick={()=>onSelect(n)}
      style={{minWidth:32,minHeight:32,padding:"4px 7px",borderRadius:18,fontSize:12,
        background:count===n?"#5bdeff":"#101e2a",color:count===n?"#07131c":"#abc0ce",
        borderColor:count===n?"#5bdeff":"#2f4859"}}>
      {n===4?"4+":n}
    </button>)}
  </div>;
}

export function BaselineControl({locked,disabled,onClick}:{
  locked:boolean,disabled:boolean,onClick:()=>void
}){
  return <button type="button" disabled={disabled} onClick={onClick}
    style={{fontSize:11,padding:"6px 9px",whiteSpace:"nowrap"}}>
    {locked?"Recalibrate":"Quick-Lock Baseline"}
  </button>;
}

export function DoorSensitivity({value,onChange,disabled}:{
  value:1|2,onChange:(value:1|2)=>void,disabled:boolean
}){
  return <div role="group" aria-label="Door Penetration Sensitivity"
    style={{display:"flex",flexWrap:"wrap",alignItems:"center",gap:6,padding:"8px 14px",borderBottom:"1px solid var(--line)"}}>
    <small style={{marginRight:"auto"}}>Door Penetration Sensitivity</small>
    {([1,2] as const).map(gain=>{
      const selected=value===gain;
      return <button key={gain} type="button" disabled={disabled} aria-pressed={selected}
        onClick={()=>onChange(gain)} style={{fontSize:11,padding:"7px 10px",borderRadius:20,
          background:selected?"#5bdeff":"#101e2a",color:selected?"#07131c":"#abc0ce",
          borderColor:selected?"#5bdeff":"#2f4859"}}>
        {gain===1?"Standard":"Heavy Door / Clothes (+2x Gain)"}
      </button>;
    })}
  </div>;
}

export const captureMs=3000;
export function startDoorCapture(stream:MediaStream,video:HTMLVideoElement){
  const canvas=document.createElement("canvas");
  const ctx=canvas.getContext("2d",{alpha:false});
  if(!ctx||!video.videoWidth||video.readyState<2)throw Error("Wait for the camera preview.");
  const scale=Math.min(1,640/Math.max(video.videoWidth,video.videoHeight));
  canvas.width=Math.round(video.videoWidth*scale);
  canvas.height=Math.round(video.videoHeight*scale);
  const frames:{ms:number,image:Promise<Blob|null>}[]=[];
  const capture=startRecorder(stream);
  const started=performance.now();
  const timers=[burstMs+65,1650,2700].map(delay=>window.setTimeout(()=>{
    if(video.readyState<2)return;
    ctx.drawImage(video,0,0,canvas.width,canvas.height);
    frames.push({ms:Math.round(performance.now()-started),
      image:new Promise(resolve=>canvas.toBlob(resolve,"image/jpeg",.8))});
  },delay));
  let durationMs:number|undefined;
  function stop(){
    durationMs??=Math.round(performance.now()-started);
    timers.forEach(id=>clearTimeout(id));
    if(capture?.recorder.state==="recording")capture.recorder.stop();
  }
  return {started,stop,async finish(){
    stop();
    if(frames.length!==3)throw Error("Incomplete camera capture. Keep the preview open and retry.");
    const images=await Promise.all(frames.map(async frame=>{
      const blob=await frame.image;
      if(!blob||blob.size>239000)throw Error("Unable to encode camera frame.");
      return dataUrl(blob);
    }));
    const blob=capture?await Promise.race([capture.done,
      new Promise<undefined>(resolve=>window.setTimeout(()=>resolve(undefined),2000))]):undefined;
    const clip=blob?.size&&blob.size<=1200000?await dataUrl(blob):undefined;
    return {video:images,clip,durationMs,frameOffsetsMs:frames.map(f=>f.ms)};
  }};
}

export function createScope(canvas:HTMLCanvasElement){
 const ctx=canvas.getContext("2d")!;
 const column=ctx.createImageData(1,128);
 let start=0,last=-1,matched=false,frozen=false,recording=false;
 function reset(time:number,active=true){
   recording=active;
   start=time;last=-1;matched=false;frozen=false;
   ctx.fillStyle="#04111b";ctx.fillRect(0,0,660,204);
   ctx.fillStyle="#a7e9fc";ctx.font="12px sans-serif";
   ctx.fillText("48 kHz FFT    /    0 - 3 s    /    -100 to 0 dBFS",54,14);
   ["24 kHz","18","12","6","0"].forEach((v,i)=>ctx.fillText(v,4,26+i*31));
   ctx.fillText("Mic peak envelope",54,162);
 }
 reset(performance.now(),false);
 return {reset,update({time,bins,wave}:ReturnType<typeof measure>){
   if(frozen)return;
   if(!recording && time-start>=captureMs)reset(time,false);
   const x=Math.floor((time-start)*600/captureMs);
   if(x<0||x===last||x>=600)return;
   for(let i=0;i<128;i++){
     let peak=-100;
     for(let j=i*8;j<i*8+8;j++)peak=Math.max(peak,bins[j]);
     const v=Math.min(1,(peak+100)/100),p=(127-i)*4;
     column.data[p]=Math.max(0,v-.6)*635;
     column.data[p+1]=v*255;
     column.data[p+2]=28+420*v*(1-v)*2;
     column.data[p+3]=255;
   }
   const height=Math.min(34,34*Math.sqrt(wave.reduce((m,n)=>Math.max(m,Math.abs(n)),0)));
   ctx.fillStyle="#33ebb0";
   for(;last<x;){
     const px=54+(++last);
     ctx.putImageData(column,px,20);
     if(!matched)ctx.fillRect(px,200-height,1,height);
   }
 },impulse(trace:Float32Array){
   matched=true;
   ctx.fillStyle="#04111b";ctx.fillRect(0,149,660,55);
   ctx.fillStyle="#33ebb0";ctx.fillText("Repeatable echo impulse   /   4 - 55 ms   /   -50 to 0 dB relative to direct",54,162);
   for(let i=0;i<600;i++){
     const peak=trace.subarray(Math.floor(i*trace.length/600),Math.floor((i+1)*trace.length/600))
       .reduce((m,n)=>Math.max(m,n),0);
     const h=34*Math.max(0,Math.min(1,1+20*Math.log10(peak)/50));
     ctx.fillRect(54+i,200-h,1,h);
   }
 },freeze(){frozen=true},resume(){if(recording)reset(performance.now(),false)},png(){return canvas.toDataURL("image/png")}};
}


export type DoorResult={
  behindDoorPresenceScore:number|null;
  presenceStatus:"EMPTY_CLEAR"|"LIVING_PRESENCE_DETECTED"|"LIVING_STATIONARY_CIVILIAN"|"INSUFFICIENT_SIGNAL";
  targetBearingDeg:number|null;
  confidence:number|null;
  biometricCues:string;
  markerLabel:string|null;
};

export function DemoControls({apiKey,onKey,onSample,disabled,capped}:{
  apiKey:string,onKey:(value:string)=>void,onSample:()=>void,disabled:boolean,capped:boolean
}){
  return <div style={{marginTop:12}}>
    <div style={{display:"flex",flexWrap:"wrap",gap:8,alignItems:"center"}}>
      <button disabled={disabled} onClick={onSample}>View Sample Scan</button>
      <label style={{fontSize:12,flex:"1 1 165px"}}>Use Own API Key (BYOK)
        <input type="password" autoComplete="off" spellCheck={false} autoCapitalize="none"
          placeholder="sk-… (optional)" disabled={disabled} value={apiKey} onChange={e=>onKey(e.target.value)}
          style={{display:"block",width:"100%",marginTop:4,padding:8,color:"inherit",background:"#08131c",border:"1px solid #2f4859",borderRadius:6}}/>
      </label>
      {apiKey&&<button disabled={disabled} onClick={()=>onKey("")}>Clear key</button>}
    </div>
    <small>{apiKey.trim()?"Live scans use your key through this server and bill your OpenAI account. Key held in page memory only.":
      capped?"Public limit reached. Enter a key for live scans.":"3 public pings per IP every 24 hours. The simulated sample uses no credits."}</small>
  </div>
}

export function DoorRadar({result,heading,scanning,sample=false,onHeading}:{
  result?:DoorResult,heading:number|null,scanning:boolean,sample?:boolean,onHeading?:(value:number)=>void
}){
  const bearing=result?.targetBearingDeg;
  const guidance=bearing==null?null:bearingGuidance(bearing,heading);
  const bio=result?.presenceStatus==="LIVING_PRESENCE_DETECTED"||result?.presenceStatus==="LIVING_STATIONARY_CIVILIAN";
  const delta=bearing!=null&&heading!=null?heading-bearing:0;
  return <section className="radar">
    <h2>{sample?"Sample radar":"Door radar"} <small className="push">{heading==null?"COMPASS OFF":wrap(heading)+"\u00b0 "+cardinal(heading)}</small></h2>
    {sample&&<label style={{display:"grid",padding:"8px 16px",gap:6}}>
      <small>Simulated heading · slide to turn</small>
      <input type="range" min={0} max={359} value={heading??0} onChange={e=>onHeading?.(e.target.valueAsNumber)}/>
    </label>}
    <div className={"guidance"+(guidance?.aligned?" aligned":"")} role="status">
      {guidance?.text??(scanning?"SAMPLING DOOR ECHOES":result?"BEARING UNAVAILABLE":"FACE THE DOOR AND HOLD STILL")}
    </div>
    <svg viewBox="0 0 480 306" role="img" aria-label="Relative door bearing diagram, not to scale">
      <defs>
        <radialGradient id="field"><stop stopColor="#10313f"/><stop offset="1" stopColor="#08131c"/></radialGradient>
        <linearGradient id="cone" x2="0" y2="1"><stop stopColor="#31dafd" stopOpacity=".02"/><stop offset="1" stopColor="#31dafd" stopOpacity=".32"/></linearGradient>
      </defs>
      <circle cx="240" cy="165" r="135" fill="url(#field)"/>
      <g transform="translate(240 165)" stroke="#285065" fill="none">
        {[43,85,126].map(r=><circle key={r} r={r} strokeDasharray={r===126?undefined:"3 5"}/>)}
        {Array.from({length:72},(_,i)=><path key={i} d={i%6?"M0 -130v4":"M0 -135v9"} transform={"rotate("+i*5+")"}/>)}
        <path d="M-205 0H205M0 126V-126" strokeDasharray="2 6"/>
        <g transform={"rotate("+delta+")"}>
          <path d="M0 0L-55 -110Q0 -138 55 -110Z" fill="url(#cone)" stroke="#27748c"/>
          <path d="M0 -13L10 10L0 6L-10 10Z" fill="#4be2ff" stroke="#abf7ff"/>
        </g>
      </g>
      <g stroke="#89afc0" fill="#0b1f2b" strokeWidth="2">
        <path d="M36 108H208M272 108H444" strokeWidth="5"/>
        <path d="M210 115V77H270V115M217 108V84H263V108Z"/>
        <circle cx="254" cy="96" r="2" fill="#98efff"/>
      </g>
      {bio&&<g transform="translate(240 48)" stroke="#48f1b9" fill="none">
        <circle r="11"/><circle r="5" fill="#48f1b9"/>
        <circle r="12"><animate attributeName="r" values="10;24" dur="1.8s" repeatCount="indefinite"/>
        <animate attributeName="opacity" values="1;0" dur="1.8s" repeatCount="indefinite"/></circle>
      </g>}
      <g fill="#98bccc" fontSize="12" letterSpacing="1">
        <text x="36" y="97">DOOR</text><text x="240" y="199" textAnchor="middle">PHONE</text>
        <text x="240" y="242" textAnchor="middle" fill={bio?"#48f1b9":"#7bdff5"} fontSize="16" fontWeight="bold">
          {result?.markerLabel??(scanning?"SCANNING":result?.presenceStatus??"STANDBY")}
        </text>
      </g>
    </svg>
    <div className="verdict" aria-live="polite">
      <strong>{result?.presenceStatus??(scanning?"Checking door":"Awaiting scan")}</strong>
      {result?.confidence!=null&&<span>{Math.round(result.confidence*100)}% confidence</span>}
      <p>{result?.biometricCues??"The arrow follows your phone. The door stays at its recorded bearing."}</p>
    </div>
  </section>;
}
