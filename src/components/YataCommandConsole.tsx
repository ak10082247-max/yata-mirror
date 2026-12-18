"use client";
import {useEffect,useEffectEvent,useRef,useState} from "react";
import {Camera,Copy,Power,Radio,ScanLine,Shield,SwitchCamera,AudioLines} from "lucide-react";
import {DemoControls,FriendlyStack,BaselineControl,DoorSensitivity,DoorRadar,watchNavigation,openReconStream,flipCamera,microphoneSettings,createScope,
  startDoorCapture,captureMs,wavDataUrl,type DoorResult,type Facing,type Navigation} from "./YataReconHUD";
import {measure,rate,burstOffsetsMs,chirpMs,sonarBand,type FriendlyStackCount,RoomReferences,BaselineCalibrator,UltrasonicBioSonar} from "@/lib/yataAcousticEngine";

type Baseline=ReturnType<BaselineCalibrator["finish"]>;
type Report={
  sample?:boolean;
  retryAt?:number|null;
  behindDoorBioScan:DoorResult;
  silentResponderDispatchPacket:{friendlyStackCount:FriendlyStackCount,timestamp:string,fix:Navigation["fix"],cardinal:string|null};
  warning?:string;
};
type Session={
  stream:MediaStream,ctx:AudioContext,sonar:UltrasonicBioSonar,scope:ReturnType<typeof createScope>,
  timer:number,quickLock:()=>void,recalibrate:(count:FriendlyStackCount)=>void,record:()=>Promise<Float32Array>,finishAudio:()=>void
};
async function requestFusion(payload:object|null,signal:AbortSignal,apiKey=""):Promise<Report>{
    const body=payload?JSON.stringify(payload):undefined;
    if(body&&new Blob([body]).size>4000000)throw Error("Scan exceeds 4 MB. Try a shorter recording.");
    const headers=new Headers();
    if(body)headers.set("Content-Type","application/json");
    if(body&&apiKey)headers.set("Authorization","Bearer "+apiKey);
    const res=await fetch("/api/yata-fusion",{
      signal,method:body?"POST":"GET",headers,redirect:"error",cache:"no-store",
      body
    });
    const data=await res.json().catch(()=>null);
    if(!res.ok||!data){
      const message=data?.error||res.statusText||"Invalid fusion response";
      throw Error([data?.warning,"HTTP "+(data?.status??res.status)+" "+message].filter(Boolean).join("\n"));
    }
    return data;
}


export default function DoorConsole(){
 const video=useRef<HTMLVideoElement>(null),canvas=useRef<HTMLCanvasElement>(null);
 const session=useRef<Session|null>(null),navigation=useRef<ReturnType<typeof watchNavigation>|null>(null);
 const pending=useRef<AbortController|null>(null);
 const [active,setActive]=useState(false),[busy,setBusy]=useState(""),[notice,warn]=useState("");
 const [friendlyStackCount,setStack]=useState<FriendlyStackCount>(1);
 const [behindDoorPresenceScore,setScore]=useState(0);
 const [sensitivity,setSensitivity]=useState<1|2>(1);
 const [reading,setReading]=useState<Navigation>(),[facing,setFacing]=useState<Facing>("environment");
 const [room]=useState(()=>new RoomReferences());
 const [baseline,setBaseline]=useState<Baseline>(),[seconds,setSeconds]=useState(3);
 const needsCalibration=!!baseline&&baseline.friendlyStackCount!==friendlyStackCount;
 const [report,setReport]=useState<Report>(),[copied,setCopied]=useState(false);
 const [apiKey,setApiKey]=useState(""),[sampleHeading,setSampleHeading]=useState(201);
 const [retryAt,setRetryAt]=useState<number|null>(null);
 const capped=retryAt!==null&&!apiKey.trim();
 useEffect(()=>{
   if(!retryAt)return;
   const timer=window.setTimeout(()=>setRetryAt(null),Math.max(0,retryAt-Date.now()));
   return ()=>window.clearTimeout(timer);
 },[retryAt]);
 const result=report?.behindDoorBioScan,packet=report?.silentResponderDispatchPacket;
 const scanning=busy==="Capturing"||busy==="Decoding";

 function dispose(){
   pending.current?.abort();
   navigation.current?.stop();navigation.current=null;
   const live=session.current;
   if(live){
     clearInterval(live.timer);live.finishAudio();
     live.stream.getTracks().forEach(t=>t.stop());
     void live.ctx.close();session.current=null;
   }
   if(video.current)video.current.srcObject=null;
 }
 const cleanup=useEffectEvent(dispose);
 useEffect(()=>()=>cleanup(),[]);

 function stop(){
   dispose();setActive(false);setReading(undefined);
   if(!baseline)room.reset();
   else room.ambient.take();
   setReport(undefined);setScore(0);setSeconds(3);warn("");
 }

 async function start(){
   if(busy||session.current)return;
   setBusy("Connecting");warn("");
   let ctx:AudioContext|undefined,stream:MediaStream|undefined;
   try{
     const nav=watchNavigation(setReading);
     navigation.current=nav;
     ctx=new AudioContext({sampleRate:rate});
     await ctx.resume();
     stream=await openReconStream();
     if(!video.current||!canvas.current||navigation.current!==nav)throw Error();
     const settings=microphoneSettings(stream);
     if(settings.echoCancellation||settings.noiseSuppression||settings.autoGainControl)
       warn("Microphone processing is active and may suppress echoes.");
     setFacing(stream.getVideoTracks()[0].getSettings().facingMode==="user"?"user":"environment");
     video.current.srcObject=stream;
     await video.current.play();
     await ctx.audioWorklet.addModule("/pcm.js");
     if(navigation.current!==nav)throw Error();
     const capture=new AudioWorkletNode(ctx,"capture"),analyser=ctx.createAnalyser();
     const source=ctx.createMediaStreamSource(new MediaStream(stream.getAudioTracks()));
     analyser.fftSize=2048;analyser.smoothingTimeConstant=0;
     source.connect(analyser);source.connect(capture);capture.connect(ctx.destination);
    let collect:((block:Float32Array)=>void)|undefined;
    let finishAudio=()=>{};
    const record=()=>new Promise<Float32Array>(resolve=>{
      const clip=new Float32Array(rate*captureMs/1000);
      let offset=0;
      const finish=()=>{
        clearTimeout(timeout);
        collect=undefined;
        resolve(clip.subarray(0,offset));
      };
      finishAudio=finish;
      const timeout=window.setTimeout(finish,3800);
      collect=block=>{
        const chunk=block.subarray(0,clip.length-offset);
        clip.set(chunk,offset);
        offset+=chunk.length;
        if(offset===clip.length)finish();
      };
    });


     const scope=createScope(canvas.current),sonar=new UltrasonicBioSonar(ctx,room);
     capture.port.onmessage=({data})=>{
       if(!pending.current)sonar.observeAmbient(data);
       collect?.(data);
     };
     let cal=new BaselineCalibrator(friendlyStackCount),locked=!!baseline,begin=performance.now();
     function quickLock(){
       if(locked||pending.current)return;
       if(!cal.levels.length)cal.add(measure(analyser));
       locked=true;
       sonar.lockAmbient();
       setBaseline(cal.finish());
     }
     function recalibrate(count:FriendlyStackCount){
       if(pending.current)return;
       sonar.resetReferences();
       cal=new BaselineCalibrator(count);
       begin=performance.now();locked=false;
       setBaseline(undefined);setSeconds(3);setReport(undefined);setScore(0);setCopied(false);
     }
     const timer=window.setInterval(()=>{
       const frame=measure(analyser);
       scope.update(frame);
       if(locked)return;
       cal.add(frame);
       setSeconds(Math.max(0,Math.ceil(3-(frame.time-begin)/1000)));
       if(frame.time-begin>=3000)quickLock();
     },20);
     session.current={stream,ctx,scope,sonar,timer,quickLock,recalibrate,record,finishAudio:()=>finishAudio()};
     setActive(true);
   }catch{
     navigation.current?.stop();navigation.current=null;
     stream?.getTracks().forEach(t=>t.stop());void ctx?.close();
     warn("Allow camera and microphone access on HTTPS or localhost, then retry.");
   }finally{setBusy("")}
 }

 async function change(){
   const live=session.current;
   if(!live||busy)return;
   setBusy("Switching");warn("");
   try{
     const next=await flipCamera(live.stream,facing);
     if(!video.current||session.current!==live)return;
     video.current.srcObject=null;video.current.srcObject=live.stream;
     await video.current.play();
     if(next===facing)warn("No alternate camera available. Original camera restored.");
     setFacing(next);
   }catch{warn("Camera unavailable. Retry Flip Camera or restart sensors.")}
   finally{setBusy("")}
 }

 function showReport(data:Report){
   if(data.retryAt)setRetryAt(data.retryAt);
   if(data.sample)setSampleHeading(data.behindDoorBioScan.targetBearingDeg??201);
   setScore(data.behindDoorBioScan.behindDoorPresenceScore??0);
   setReport(data);setCopied(false);warn(data.warning??"");
 }

 async function sample(){
   if(busy||pending.current)return;
   const controller=new AbortController();
   pending.current=controller;
   setBusy("Loading sample");
   try{
     const data=await requestFusion(null,controller.signal);
     if(!controller.signal.aborted)showReport(data);
   }catch{
     if(!controller.signal.aborted)warn("Sample unavailable. Try again.");
   }finally{pending.current=null;setBusy("")}
 }

 async function ping(){
   const live=session.current,camera=video.current,nav=navigation.current;
   if(!live||!baseline||needsCalibration||!camera||!nav||pending.current||busy||capped)return;
   const controller=new AbortController();
   pending.current=controller;
   setBusy("Capturing");setScore(0);warn("");setReport(undefined);setCopied(false);
   let capture:ReturnType<typeof startDoorCapture>|undefined;
   try{
     if(live.ctx.state!=="running")await live.ctx.resume();
     if(camera.paused)await camera.play();
     if(controller.signal.aborted)return;
     const navigation=nav.snapshot();
     capture=startDoorCapture(live.stream,camera);
     live.scope.reset(capture.started);
     const pcm=live.record();
     const moved=()=>{
       const now=nav.snapshot();
       if(now.positionEpoch!==navigation.positionEpoch)return true;
       const from=navigation.relativeBearingDeg??navigation.headingDeg;
       const to=navigation.relativeBearingDeg!=null?now.relativeBearingDeg:now.headingDeg;
       return from!==null&&to!==null&&Math.abs((to-from+540)%360-180)>5;
     };
     const recording=capture;
     const end=new Promise<void>(resolve=>{
       const timer=window.setTimeout(resolve,captureMs);
       controller.signal.addEventListener("abort",()=>{clearTimeout(timer);resolve()},{once:true});
     });
     // Stop the encoder before the synchronous matched-filter pass.
     const audio=Promise.all([pcm,end]).then(([samples])=>{
       recording.stop();
       live.scope.freeze();
       return samples;
     });
     const scan=await live.sonar.scan(true,audio,live.scope.impulse,baseline,moved,sensitivity);
     if(controller.signal.aborted)return;
     setBusy("Decoding");
     const media=await recording.finish(),samples=await audio;
     if(samples.length<rate*2.6)throw Error("Microphone capture interrupted. Retry the ping.");
     const spectrogramDataUrl=live.scope.png();
     live.scope.resume();
     const data=await requestFusion({
       video:media.video,clip:media.clip,spectrogramDataUrl,audio:wavDataUrl(samples),
       telemetry:{...scan,baseline,navigation,navigationEnd:nav.snapshot(),cameraFacing:facing,
         microphone:microphoneSettings(live.stream),sampleRate:rate,
         ping:{fired:true,bandHz:sonarBand(true),chirpMs,burstOffsetsMs,recordedSamples:samples.length},
         durationMs:media.durationMs,frameOffsetsMs:media.frameOffsetsMs}
     },controller.signal,apiKey.trim());
     if(!controller.signal.aborted)showReport(data);
   }catch(e){
     if(!controller.signal.aborted)warn(e instanceof Error?e.message:"Scan failed");
   }finally{
     capture?.stop();live.finishAudio();live.scope.resume();pending.current=null;setBusy("");
   }
 }

 return <main>
   <header><Shield className="shield"/><div><h1>YATA<span>-MIRROR</span></h1>
     <small>CLOSED-DOOR PRESENCE &amp; BEARING</small></div>
     <div className="push model">GPT-6.3-ASTRA</div>
     {active&&<button onClick={stop} disabled={!!busy}><Power/>Stop sensors</button>}
   </header>
   {notice&&<p role="alert">{notice}</p>}
   <div className="layout">
     <section className="capture">
       <h2><Camera/>Optical feed
         <button className="push" disabled={!active||!!busy} onClick={change}><SwitchCamera/>Flip Camera</button>
       </h2>
       <div className="feed gridbg">
         <video ref={video} muted playsInline autoPlay style={{opacity:active?1:0}}/>
         {!active?<div><ScanLine/><p>Camera standby</p></div>:!baseline?
           <div className="overlay" style={{placeContent:"center",gap:10}}>
             Stand quietly in position / {seconds}s
             <BaselineControl locked={false} disabled={!!busy} onClick={()=>session.current?.quickLock()}/>
           </div>:
           <b>{busy==="Capturing"?"REC / 3 s":facing==="user"?"FRONT":"REAR"}</b>}
       </div>
       <div className="action">
         <button className="primary" disabled={!!busy||capped||active&&(!baseline||needsCalibration)} onClick={active?ping:start}>
           {active?<Radio/>:<Power/>}
           {busy?busy==="Decoding"?"Decoding with Astra...":busy+"...":active?"Ping & Decode Door":"Activate sensors"}
         </button>
         <small>Three audible chirps. Start at low volume. Each ping sends video, audio, FFT and available GPS to OpenAI.</small>
         <DemoControls apiKey={apiKey} onKey={setApiKey} onSample={sample} disabled={!!busy} capped={capped}/>
       </div>
       <h2><AudioLines/>Echo spectrum
         <small className="push">{baseline?"LOCKED "+Math.round(baseline.floor)+" dBFS":"48 kHz"}</small>
       </h2>
       <div style={{display:"flex",alignItems:"center",flexWrap:"wrap",gap:8,padding:"8px 14px",justifyContent:"space-between"}}>
         <FriendlyStack count={friendlyStackCount} disabled={!!busy} onSelect={count=>{
           if(count===friendlyStackCount)return;
           setStack(count);
           if(active&&!baseline)session.current?.recalibrate(count);
         }}/>
         {active&&baseline&&<BaselineControl locked disabled={!!busy} onClick={()=>session.current?.recalibrate(friendlyStackCount)}/>}
         {needsCalibration&&<small role="status">Stack changed. {active?"Recalibrate with everyone in position.":"Activate sensors and recalibrate."}</small>}
         {active&&!needsCalibration&&!report?.sample&&<small>Echo score {behindDoorPresenceScore}/100</small>}
       </div>
       <DoorSensitivity value={sensitivity} onChange={setSensitivity} disabled={!!busy}/>
       <canvas ref={canvas} width={660} height={204} hidden={!active} className="scope" aria-label="Live FFT and echo impulse"/>
       {!active&&<div className="standby gridbg">95 Hz &ndash; 1.8 kHz / 3 &times; 45 ms</div>}
     </section>
     <DoorRadar result={result} heading={report?.sample?sampleHeading:reading?.headingDeg??null}
       sample={report?.sample} onHeading={setSampleHeading} scanning={scanning}/>
   </div>
   <section className="dispatch">
     <h2>Silent Responder Dispatch <small>{report?.sample?"SAMPLE · DO NOT SEND":"UNSENT"}</small>
       <button className="push" disabled={!packet} onClick={async()=>{
         try{await navigator.clipboard.writeText(JSON.stringify(packet,null,2));setCopied(true)}
         catch{warn("Clipboard unavailable.")}
       }}><Copy/>{copied?"Copied":"Copy"}</button>
     </h2>
     <p>{packet?new Date(packet.timestamp).toLocaleTimeString()+" / Friendly stack "+(packet.friendlyStackCount===4?"4+":packet.friendlyStackCount)+" / "+result?.presenceStatus+" / "+
       (packet.fix?packet.fix.latitude.toFixed(6)+", "+packet.fix.longitude.toFixed(6)+" \u00b1"+Math.ceil(packet.fix.accuracyMeters)+" m":"GPS unavailable")+
       (result?.targetBearingDeg!=null?" / "+result.targetBearingDeg+"\u00b0 "+packet.cardinal:""):
       "A GPS-stamped draft appears after a scan. Nothing is sent to emergency services."}</p>
   </section>
   <footer>Prototype / Sound can travel through door gaps. Materials, furniture and phone motion can mimic a return.
     BIO counts signals. Confidence measures acoustic or visual evidence. Neither result verifies occupancy or safety.
     Post-hackathon plans include pre-loaded CAD blueprints and clip-on UWB/mmWave radar.</footer>
 </main>
}
