import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import ts from "typescript";
import {POST} from "../src/app/api/yata-fusion/route.ts";

function loadHud(mediaDevices={}){
  const source=readFileSync(new URL("../src/components/YataReconHUD.tsx",import.meta.url),"utf8");
  const js=ts.transpile(source,{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX});
  const hud={};
  new Function("exports","require","navigator",js)(hud,()=>({rate:48000,burstMs:545}),{mediaDevices});
  return hud;
}

test("48 kHz WAV, three JPEGs, FFT and optional video reach Astra with GPS and a single result",async t=>{
  const key=process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY="mock";
  t.after(()=>{if(key===undefined)delete process.env.OPENAI_API_KEY;else process.env.OPENAI_API_KEY=key});
  const hud=loadHud();
  const samples=new Float32Array(144000);
  samples[0]=.5;
  const audio=hud.wavDataUrl(samples);
  const wav=Buffer.from(audio.split(",")[1],"base64");
  assert.equal(wav.readUInt32LE(24),48000);
  assert.equal(wav.readInt16LE(44),16384);
  assert.equal(wav.length,288044);
  const fix={latitude:51,longitude:-1,accuracyMeters:7,timestamp:123,gpsBearingDeg:130};
  let cue="NONE",scene="CLOSED_DOOR",source="FAR_SIDE",reject=false,deleted=0,requests=0;
  t.mock.method(globalThis,"fetch",async(url,options)=>{
    if(options.method==="DELETE"){deleted++;return Response.json({deleted:true})}
    if(String(url).endsWith("/files"))return Response.json({id:"file-test"});
    const body=JSON.parse(options.body);
    requests++;
    assert.equal(body.model,"gpt-6.3-astra");
    const parts=body.input[0].content;
    assert.equal(JSON.parse(parts[0].text).friendlyStackCount,2);
    assert.match(body.instructions,/2 friendly operators/);
    assert.equal(parts[2].type,"input_audio");
    assert.equal(parts[2].audio_url,audio);
    assert.equal(parts[2].format.type,"audio/wav");
    assert.equal(parts.filter(p=>p.type==="input_image").length,4);
    if(parts[6]){
      assert.equal(parts[6].file_id,"file-test");
      if(reject)return Response.json({error:{message:"unsupported video codec"}},{status:400});
    }
    assert.match(body.instructions,/behindDoorPresenceScore >= 20/);
    const evidence={scene,source,acousticStatus:"NONE",doorCue:cue,confidence:.42,biometricCues:"Test evidence"};
    return Response.json({object:"response",status:"completed",output:[
      {type:"message",content:[{type:"output_text",text:JSON.stringify(evidence)}]}]});
  });
  const send=(score,reference="ROOM_PING",sound=audio,stack=2)=>POST(new Request("http://localhost/",{method:"POST",
    body:JSON.stringify({video:Array(3).fill("data:image/jpeg;base64,AAAA"),audio:sound,
      clip:"data:video/mp4;base64,AAAA",spectrogramDataUrl:"data:image/png;base64,iVBORw0KGgoAAA==",
      telemetry:{friendlyStackCount:stack,baseline:{floor:-70,friendlyStackCount:2},normalizedDetectionConfidence:82,scoreReference:reference,
        navigation:{headingDeg:201,fix},ping:{fired:true},behindDoorPresenceScore:score}})}));
  source="NONE";
  const first=await (await send(20,"DIRECT_CHIRP")).json();
  assert.equal(first.behindDoorBioScan.presenceStatus,"LIVING_STATIONARY_CIVILIAN");
  assert.equal(first.behindDoorBioScan.markerLabel,"BIO \u00b7 1 (82%)");
  assert.equal(first.silentResponderDispatchPacket.cardinal,"SSW");
  assert.deepEqual(first.silentResponderDispatchPacket.fix,fix);
  assert.equal(first.silentResponderDispatchPacket.status,"DRAFT");
  assert.equal(first.silentResponderDispatchPacket.friendlyStackCount,2);
  assert.equal(deleted,1);
  reject=true;
  const clear=await (await send(19)).json();
  assert.equal(clear.behindDoorBioScan.presenceStatus,"EMPTY_CLEAR");
  assert.equal(clear.behindDoorBioScan.confidence,.82);
  assert.equal(requests,3);
  assert.equal(deleted,2);
  for(source of ["UNLOCALIZED","STATIC_SURFACE","FAR_SIDE"]){
    const scan=await (await send(20)).json();
    assert.equal(scan.behindDoorBioScan.presenceStatus,"LIVING_STATIONARY_CIVILIAN");
    assert.equal(scan.behindDoorBioScan.markerLabel,first.behindDoorBioScan.markerLabel);
  }
  reject=false;
  assert.equal((await (await send(0,"NO_MATCH")).json()).behindDoorBioScan.presenceStatus,"INSUFFICIENT_SIGNAL");
  cue="MOVING";
  assert.equal((await (await send(0)).json()).behindDoorBioScan.confidence,.42);
  assert.equal((await send(20,"ROOM_PING","data:audio/wav;base64,AAAA")).status,400);
  source="NEAR_SIDE";
  assert.equal((await (await send(91)).json()).behindDoorBioScan.presenceStatus,"EMPTY_CLEAR");
  scene="OTHER";source="FAR_SIDE";
  assert.equal((await (await send(95)).json()).behindDoorBioScan.markerLabel,null);
  assert.equal((await send(28,"ROOM_PING",audio,1)).status,400);
  assert.ok(hud.bearingGuidance(201,209).aligned);
  assert.match(hud.bearingGuidance(201,219).text,/LEFT 18/);
});

test("camera flips release video first, retain mic, recover on a single webcam",async()=>{
  const camera=id=>({getSettings:()=>({deviceId:id}),stop(){this.stopped=true}});
  const mic={readyState:"live"},back=camera("rear");
  let current=back,desktop=false,single=false;
  const stream={getVideoTracks:()=>current?[current]:[],getAudioTracks:()=>[mic],
    removeTrack(t){assert.ok(t.stopped);current=null},addTrack(t){current=t}};
  const hud=loadHud({
    async enumerateDevices(){return (single?["rear"]:["rear","front"]).map(deviceId=>({deviceId,kind:"videoinput"}))},
    async getUserMedia({video,audio}){
      assert.equal(current,null);assert.equal(audio,false);
      if(desktop&&video.facingMode?.exact)throw Error("Unsupported");
      const t=camera(video.deviceId?.exact??(video.facingMode.exact==="user"?"front":"rear"));
      return {getTracks:()=>[t],getVideoTracks:()=>[t]};
    }
  });
  assert.equal(await hud.flipCamera(stream,"environment"),"user");
  assert.ok(back.stopped);
  desktop=true;
  assert.equal(await hud.flipCamera(stream,"user"),"environment");
  single=true;
  assert.equal(await hud.flipCamera(stream,"environment"),"environment");
  assert.equal(current.getSettings().deviceId,"rear");
  assert.equal(stream.getAudioTracks()[0],mic);
});
