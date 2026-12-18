import {test} from "node:test";
import assert from "node:assert/strict";
import {BaselineCalibrator,RoomReferences,UltrasonicBioSonar} from "../src/lib/yataAcousticEngine.ts";

async function simulate(demo,returns,direct=1,repeat,noise=.0005,decay,sensitivity=1,ambient=false,friendlyStackCount=1){
  let seed=123;
  const pcm=Float32Array.from({length:120864},()=>((seed=seed*16807%2147483647)/2147483647-.5)*noise);
  const gain={gain:{value:0},connect(){}};
  const ctx={state:"running",currentTime:0,
    createGain:()=>gain,
    createDynamicsCompressor:()=>({threshold:{},knee:{},ratio:{},attack:{},release:{},connect(){}}),
    createBuffer:(_,n)=>({data:new Float32Array(n),getChannelData(){return this.data}}),
    createBufferSource:()=>({connect(){},start(t){
      assert.equal(gain.gain.value,.98);
      assert.equal(this.buffer.data.length,2160);
      const pulse=Math.round(t*4);
      if(decay){
        const tail=t*48000+3200+this.buffer.data.length;
        for(let i=0;i<9600;i++){
          const random=(seed=seed*16807%2147483647)/2147483647-.5;
          pcm[tail+i]+=.04*random*10**(-3*i/(48*decay[0]));
        }
      }
      for(const [lag,amplitude,high=1] of [[0,direct],...returns]){
        const scale=Array.isArray(amplitude)?amplitude[pulse]:amplitude;
        this.buffer.data.forEach((v,i)=>{
          pcm[t*48000+3200+i+lag]+=v*scale*(i<(demo?450:1080)?1:high);
        });
      }
    }})
  };
  const room=new RoomReferences();
  const sonar=new UltrasonicBioSonar(ctx,room);
  const tone=(seconds,level)=>Float32Array.from({length:48000*seconds},(_,i)=>level*Math.sin(2*Math.PI*10*i/48000));
  if(ambient){
    sonar.observeAmbient(tone(3,.0001));
    sonar.lockAmbient();
    sonar.observeAmbient(tone(1,.002));
  }
  const scan=(moved=false,engine=sonar)=>engine.scan(demo,Promise.resolve(pcm),undefined,{floor:-75,friendlyStackCount},()=>moved,sensitivity);
  const first=await scan();
  if(!repeat)return first;
  const unchanged=await scan();
  pcm.fill(0);
  returns=repeat;
  decay?.shift();
  const changed=await scan();
  return {first,unchanged,changed,async rescan(next,{moved=false,reset=false}={}){
    pcm.fill(0);returns=next;
    if(reset)sonar.resetReferences();
    return scan(moved,new UltrasonicBioSonar(ctx,room));
  }};
}
for(const demo of [true,false]){
  const mode=demo?"audible":"ultrasonic";
  test(mode+" fixed reference and changed return",async()=>{
    const {first,unchanged,changed}=await simulate(demo,[[392,.2]],1,[[392,[.1,.12,.13],.55]]);
    assert.equal(first.scoreReference,"DIRECT_CHIRP");
    assert.equal(unchanged.scoreReference,"ROOM_PING");
    assert.equal(unchanged.behindDoorPresenceScore,0);
    assert.ok(first.normalizedDetectionConfidence>=70 && first.normalizedDetectionConfidence<=96);
    assert.equal(unchanged.normalizedDetectionConfidence,96);
    assert.ok(changed.interPulseDeltas.every(d=>d>0));
    assert.ok(changed.differentialBioMotionScore>=45);
    assert.equal(changed.behindDoorPresenceScore,Math.round((changed.baselineDampingScore+changed.differentialBioMotionScore)/2));
    assert.ok(changed.baselineDeviationRatio>0 && changed.baselineDeviationRatio<=1);
    assert.ok(changed.normalizedDetectionConfidence>=68 && changed.normalizedDetectionConfidence<=95);
    assert.ok(changed.behindDoorPresenceScore>=45 && changed.behindDoorPresenceScore<=100,
      JSON.stringify(changed));
  });
  test(mode+" stationary damping at the same range can trigger without motion",async()=>{
    const {changed}=await simulate(demo,[[392,.2]],1,[[392,.12,.55]],0);
    assert.equal(changed.differentialBioMotionScore,0);
    assert.equal(changed.behindDoorPresenceScore,Math.round(changed.baselineDampingScore/2));
    assert.ok(changed.behindDoorPresenceScore>=20);
    assert.ok(changed.normalizedDetectionConfidence>=68&&changed.normalizedDetectionConfidence<=95);
  });
  test(mode+" different static surfaces and isolated spikes stay below threshold",async()=>{
    const {changed}=await simulate(demo,[[392,.2]],1,[[784,.08,.4]]);
    assert.equal(changed.scoreReference,"DIRECT_CHIRP");
    assert.ok(changed.softBodyAbsorptionIndex>50);
    assert.equal(changed.differentialBioMotionScore,0);
    assert.equal(changed.behindDoorPresenceScore,0);
    const spike=await simulate(demo,[[392,[.2,.35,.2]]]);
    assert.ok(spike.behindDoorPresenceScore<20);
  });
  test(mode+" weak returns and high-band damping", async()=>{
    const result=await simulate(demo,[[392,[0,.05,.06],.55],[784,.035,.55]]);

    assert.equal(result.echoPeaksMeters.length,2);
    assert.ok(Math.abs(result.echoPeaksMeters[0]-1.4)<.03);
    assert.ok(Math.abs(result.echoPeaksMeters[1]-2.8)<.03);
    assert.ok(result.highFrequencyDampingDb>2);
    assert.equal(result.scoreReference,"DIRECT_CHIRP");
    assert.ok(result.behindDoorPresenceScore>=12);
    assert.ok(result.normalizedDetectionConfidence>=68 && result.normalizedDetectionConfidence<=95);
    assert.ok(result.softBodyAbsorptionIndex>0);
    assert.ok(result.microDopplerRespirationVariance>0);
  });
  test(mode+" excludes chassis bleed, late echoes and single-pulse artifacts",async()=>{
    const result=await simulate(demo,[[80,.35],[3000,.25],[650,[.3,0,0]]]);
    assert.deepEqual(result.echoPeaksMeters,[]);
    assert.equal(result.softBodyAbsorptionIndex,null);
  });
  test(mode+" window boundaries",async()=>{
    const result=await simulate(demo,[[192,.2],[2640,.25]]);
    assert.equal(result.echoPeaksMeters.length,2,JSON.stringify(result.echoPeaksMeters));
    assert.ok(Math.abs(result.echoPeaksMeters[0]-.686)<.02);
    assert.ok(Math.abs(result.echoPeaksMeters[1]-9.4325)<.02);
  });
  test(mode+" mic silence and quiet live input",async()=>{
    const muted=await simulate(demo,[],0,undefined,0);
    assert.equal(muted.scoreReference,"INSUFFICIENT_SIGNAL");
    assert.equal(muted.behindDoorPresenceScore,null);
    const quiet=await simulate(demo,[],0,undefined,.00008);
    assert.ok(quiet.peakDbfs>-90);
    assert.equal(quiet.scoreReference,"NO_MATCH");
    assert.equal(quiet.behindDoorPresenceScore,0);
    assert.equal(quiet.normalizedDetectionConfidence,null);
    assert.equal(muted.normalizedDetectionConfidence,null);
  });
  test(mode+" noise alone",async()=>{
    const result=await simulate(demo,[],0);
    assert.equal(result.matchedPulses,0);
    assert.equal(result.behindDoorPresenceScore,0);
    assert.deepEqual(result.echoPeaksMeters,[]);
  });
}

test("shorter reverberation tail produces a negative RT60 change",async()=>{
  const {changed}=await simulate(true,[[392,.2]],1,[[392,.12,.6]],.0001,[360,220]);
  assert.ok(changed.rt60DeltaMs < -60 && changed.rt60DeltaMs > -220,JSON.stringify(changed));
  assert.ok(changed.lowBandDampingDb>0);
  assert.ok(changed.midBandDampingDb>changed.lowBandDampingDb);
});

test("gain reveals a repeatable return below 1% of the direct chirp",async()=>{
  const scan=await simulate(true,[[392,.007]]);
  assert.ok(scan.reflectionGain>1 && scan.reflectionGain<=12);
  assert.equal(scan.echoPeaksMeters.length,1);
  assert.ok(Math.abs(scan.echoPeaksMeters[0]-1.4)<.02);
  assert.ok(Math.abs(scan.reflectionLossDb-43)<1);
});

test("heavy sensitivity doubles receive gain and resolves a weak echo without raising speaker gain",async()=>{
  const standard=await simulate(true,[[392,.0035]],1,undefined,.0001);
  const heavy=await simulate(true,[[392,.0035]],1,undefined,.0001,undefined,2);
  assert.equal(heavy.reflectionGain,standard.reflectionGain*2);
  assert.deepEqual(standard.echoPeaksMeters,[]);
  assert.ok(heavy.echoPeaksMeters.some(r=>Math.abs(r-1.4)<.03));
  assert.ok(Math.abs(heavy.reflectionLossDb-49)<1);
});
test("pre-ping sub-audible energy is supporting evidence only",async()=>{
  const scan=await simulate(true,[[392,.15]],1,undefined,0,undefined,2,true);
  assert.ok(scan.prePing.deltaDb>18);
  assert.equal(scan.behindDoorPresenceScore,0);
});

test("locked ambient calibration ignores later frames",()=>{
  const cal=new BaselineCalibrator();
  const wave=new Float32Array(2048);
  cal.add({level:-61,centroid:900,time:20,wave});
  const locked=cal.finish();
  cal.add({level:-12,centroid:2100,time:6020,wave});
  assert.equal(cal.finish(),locked);
  assert.equal(locked.floor,-61);
  assert.equal(cal.levels.length,1);
});

test("moving and changed ranges preserve the door reference until manual reset",async()=>{
  const initial=[[392,.2]];
  const {rescan,changed}=await simulate(true,initial,1,[[784,.13]],0);
  assert.equal(changed.scoreReference,"DIRECT_CHIRP");
  const moved=await rescan(initial,{moved:true});
  assert.equal(moved.phoneMoved,true);
  const returned=await rescan(initial);
  assert.equal(returned.scoreReference,"ROOM_PING");
  assert.equal(returned.behindDoorPresenceScore,0);
  const reset=await rescan(initial,{reset:true});
  assert.equal(reset.scoreReference,"DIRECT_CHIRP");
});

test("stack count locks with the measured floor and adjusts damping tolerance",async()=>{
  const cal=new BaselineCalibrator(2);
  cal.add({level:-56,centroid:700,time:0,wave:new Float32Array(2048)});
  const baseline=cal.finish();
  assert.equal(baseline.floor,-56);
  assert.equal(baseline.friendlyStackCount,2);
  assert.ok(Object.isFrozen(baseline));
  const scan=async n=>(await simulate(true,[[392,.2]],1,[[392,.14,.7]],0,undefined,1,false,n)).changed;
  const solo=await scan(1),team=await scan(4);
  assert.equal(team.friendlyStackCount,4);
  assert.ok(team.baselineDampingScore<solo.baselineDampingScore);
  assert.ok(team.behindDoorPresenceScore<solo.behindDoorPresenceScore);
});
