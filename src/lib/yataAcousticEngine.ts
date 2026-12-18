export const rate = 48000;
const mean = (a:number[]) => a.reduce((x,y)=>x+y,0)/Math.max(a.length,1);
const db = (power:number)=>10*Math.log10(Math.max(power,1e-12));

export function measure(node:AnalyserNode){
  const wave = new Float32Array(node.fftSize), bins = new Float32Array(node.frequencyBinCount);
  node.getFloatTimeDomainData(wave);
  node.getFloatFrequencyData(bins);
  let sum=0, moment=0, high=0, low=0, peak=0, start=0;
  for(let i=0;i<bins.length;i++){
    const power=10**(bins[i]/10), hz=i*rate/node.fftSize;
    sum+=power; moment+=hz*power;
    if(hz>3500) high+=power;
    if(hz<400) low+=power;
  }
  for(let i=0;i<wave.length;i++) if(Math.abs(wave[i])>Math.abs(wave[peak])) peak=i;
  while(start<peak && Math.abs(wave[start])<Math.abs(wave[peak])*.1) start++;
  return {time:performance.now(),level:db(wave.reduce((s,v)=>s+v*v,0)/wave.length),
    centroid:moment/(sum||1),high:high/(sum||1),low:low/(sum||1),rise:(peak-start)/48,wave,bins};
}
type Frame=ReturnType<typeof measure>;

// Normalized autocorrelation candidates. Periodic sources can mimic reflections.
function reflections(w:Float32Array){
  const peaks:number[]=[];
  let prev=0,before=0;
  for(let lag=96;lag<1440;lag+=4){
    let xy=0,xx=0,yy=0;
    for(let i=0;i<512;i+=2){
      const x=w[i],y=w[i+lag];
      xy+=x*y;xx+=x*x;yy+=y*y;
    }
    const r=xy/Math.sqrt(xx*yy||1);
    if(prev>.38 && prev>before && prev>r && lag-4-(peaks.at(-1)??0)>90) peaks.push(lag-4);
    before=prev;prev=r;
  }
  return peaks.map(x=>x*343/(2*rate));
}

class Decay {
  peak=-Infinity; time=0; rt60:number|null=null;
  update(f:Frame){
    const elapsed=f.time-this.time;
    if(f.level>=this.peak || elapsed>1200){this.peak=f.level;this.time=f.time}
    else if(this.peak-f.level>=15 && elapsed>20){
      this.rt60=elapsed*.06/(this.peak-f.level);
      this.peak=-Infinity;
    }
    return this.rt60;
  }
}
export type FriendlyStackCount=1|2|3|4;
export class BaselineCalibrator {
  constructor(readonly friendlyStackCount:FriendlyStackCount=1){}
  private locked?:{friendlyStackCount:FriendlyStackCount,floor:number,centroid:number,rt60:number|null,early:readonly number[]};
  decay=new Decay();
  levels:number[]=[]; frequencies:number[]=[]; early:number[]=[];
  add(f:Frame){
    if(this.locked)return;
    this.levels.push(f.level);this.frequencies.push(f.centroid);
    this.decay.update(f);
    this.early.push(...reflections(f.wave));
  }
  finish(){
    return this.locked??=Object.freeze({friendlyStackCount:this.friendlyStackCount,floor:mean(this.levels),centroid:mean(this.frequencies),
      rt60:this.decay.rt60,early:Object.freeze(this.early.slice())});
  }
}
type Base=ReturnType<BaselineCalibrator["finish"]>;
export class ContinuousPassiveMapper {
  decay=new Decay();
  hits=new Map<number,number>();
  update(f:Frame,b:Base){
    const tail=this.decay.update(f);
    if(f.level>b.floor+5) for(const d of reflections(f.wave)){
      if(b.early.some(x=>Math.abs(x-d)<.12))continue;
      const bin=Math.round(d*4)/4;
      this.hits.set(bin,(this.hits.get(bin)||0)+1);
    }
    return {ranges:[...this.hits].filter(([,n])=>n>=3).map(([d])=>d),
      deltaRT60:tail!==null && b.rt60!==null?tail-b.rt60:null};
  }
}
export class ThreatSignatureClassifier {
  last=-Infinity;
  update(f:Frame,b:Base){
    const delta=f.level-b.floor;
    if(delta<10 || f.time-this.last<950)return;
    this.last=f.time;
    const category=delta>32 && f.rise<5 && f.high>.2?"CRITICAL_BALLISTIC":
      delta>22 && f.high>.32?"STRUCTURAL_BREACH":
      f.rise>10 && f.centroid>450 && f.centroid<3000 && f.low<.55?"HUMAN_DISTRESS":"BENIGN_BASELINE";
    if(category==="BENIGN_BASELINE")return;
    return {category,estimatedDistanceMeters:null,confidence:null,
      reasoning:delta.toFixed(1)+" dB rise · "+f.rise.toFixed(1)+" ms · "+Math.round(f.centroid)+" Hz"};
  }
}

export const burstOffsetsMs = [0,250,500] as const;
export const chirpMs = 45;
export const burstMs = burstOffsetsMs[2]+chirpMs;
export const reflectionMs = 2000;
export const sonarBand = (demo:boolean)=>demo ? [95,1800] : [17500,19500];

type Burst=ReturnType<typeof analyzeBurst>;
const presenceThreshold=20;
const unit=(n:number)=>Math.max(0,Math.min(1,n));

// Cascaded second-order Butterworth sections. Use separate filters for
// ambient motion and the audible sweep's low-frequency reverberation tail.
function bandpass(low:number,high:number){
  function section(hz:number,highpass:boolean){
    const w=2*Math.PI*hz/rate,c=Math.cos(w),a=Math.sin(w)/Math.SQRT2;
    const b=(1+(highpass?c:-c))/(2*(1+a));
    const b1=(highpass?-2:2)*b,a1=-2*c/(1+a),a2=(1-a)/(1+a);
    let z1=0,z2=0;
    return (x:number)=>{
      const y=b*x+z1;
      z1=b1*x-a1*y+z2;z2=b*x-a2*y;
      return y;
    };
  }
  const hp=section(low,true),lp=section(high,false);
  return (x:number)=>lp(hp(x));
}

// Retain only 100 ms power summaries, never raw pre-ping audio.
class AmbientMotion{
  private filter=bandpass(5,20);
  private energy=0;
  private count=0;
  private levels:number[]=[];
  private floor:number|null=null;
  add(block:Float32Array){
    for(const x of block){
      this.energy+=this.filter(x)**2;
      if(++this.count===rate/10){
        this.levels.push(db(this.energy/this.count));
        if(this.levels.length>30)this.levels.shift();
        this.count=this.energy=0;
      }
    }
  }
  calibrate(){
    if(this.floor!==null)return;
    const ordered=this.levels.slice(1).sort((a,b)=>a-b);
    if(ordered.length)this.floor=ordered[Math.floor(ordered.length/2)];
  }
  take(){
    const recent=this.levels.slice(-6);
    this.levels=[];this.count=this.energy=0;this.filter=bandpass(5,20);
    if(recent.length<6||this.floor===null)return null;
    const level=mean(recent);
    return {levelDbfs:level,floorDbfs:this.floor,deltaDb:level-this.floor};
  }
}

// Changes are relative to the first usable same-band ping, not a probability.
function presenceDelta(scan:Burst,reference:Burst|undefined,ambientFloor?:number,ambientRt60?:number|null,prePing:ReturnType<AmbientMotion["take"]>=null,friendlyStackCount:FriendlyStackCount=1){
  const {peakDbfs,reflectionLossDb:loss,rt60Ms}=scan;
  const muted=peakDbfs<=-90;
  const referenceMs=reference?.rt60Ms??(ambientRt60!=null?ambientRt60*1000:null);
  const rt60DeltaMs=rt60Ms!=null && referenceMs!=null?rt60Ms-referenceMs:null;
  if(muted||loss===null){
    return {behindDoorPresenceScore:muted?null:0,scoreReference:muted?"INSUFFICIENT_SIGNAL":"NO_MATCH",
      baselineDampingScore:null,rt60DeltaMs,presenceDelta:null,baselineDeviationRatio:null,normalizedDetectionConfidence:null};
  }
  const lowLoss=scan.lowerLossDb-(reference?.lowerLossDb??scan.lowerLossDb);
  const midLoss=scan.upperLossDb-(reference?.upperLossDb??scan.lowerLossDb);
  const absorptionPoints=100*(1-10**(-Math.max(0,midLoss-lowLoss)/10));
  const movement=(b:Burst)=>Math.max(0,(b.microDopplerRespirationVariance??0)-b.noisePower)/
    Math.max(1e-12,10**(-(b.reflectionLossDb??0)/10));
  const delta={
    lossDb:loss-(reference?.reflectionLossDb??loss),
    lowerBandDampingDb:lowLoss,upperBandDampingDb:midLoss,absorptionPoints,
    normalizedVariance:movement(scan)-(reference?movement(reference):0),
    estimatedSnrDb:scan.reflectionSnrDb
  };
  // Fade noisy estimates continuously instead of rejecting a live microphone.
  const quality=unit((scan.reflectionSnrDb+6)/12);
  // A passive floor alone cannot measure a change in a door's reflectivity.
  // Use same-range reference loss, or ambient decay when available on ping one.
  // The measured floor already includes everyone present. Widen the
  // damping tolerance by 20% per additional operator (4 represents 4+).
  const tolerance=1+.2*(friendlyStackCount-1);
  const absorption=unit(absorptionPoints/(55*tolerance));
  const lowBand=unit(lowLoss/(6*tolerance));
  const lowDelta=reference?.lowBandRt60Ms!=null&&scan.lowBandRt60Ms!=null
    ?scan.lowBandRt60Ms-reference.lowBandRt60Ms:null;
  const decay=unit(-(lowDelta??rt60DeltaMs??0)/(120*tolerance));
  const damping=reference
    ? (lowDelta===null&&rt60DeltaMs===null ? .4*absorption+.6*lowBand : .3*absorption+.4*lowBand+.3*decay)
    : rt60DeltaMs===null?0:.35*absorption+.65*decay;
  // Sub-audible energy may also be handling or HVAC. It cannot trigger alone.
  const support=prePing&&prePing.levelDbfs>-90?unit((prePing.deltaDb-6*tolerance)/12):0;
  const baselineDampingScore=Math.round(100*quality*unit(damping+Math.min(.1,damping)*support));
  const behindDoorPresenceScore=Math.round((baselineDampingScore+scan.differentialBioMotionScore)/2);
  // A dB difference is a log power ratio. Express each change as a fraction
  // of the larger measurement, so both stronger and weaker echoes count
  // against an unchanged reference. Missing decay measurements get no vote.
  const fractionalChange=(changeDb:number)=>1-10**(-Math.abs(changeDb)/10);
  const deviations=[fractionalChange(lowLoss),fractionalChange(midLoss),
    fractionalChange(midLoss-lowLoss)];
  if(rt60DeltaMs!==null && reference?.rt60Ms && rt60Ms)
    deviations.push(Math.abs(rt60DeltaMs)/Math.max(reference.rt60Ms,rt60Ms));
  // Before a door echo exists, use spectral loss relative to the direct
  // chirp. Weight it by matched return power above the 3 s ambient floor.
  const baselineDeviationRatio=reference?mean(deviations):
    Number.isFinite(ambientFloor)?fractionalChange(midLoss-lowLoss):null;
  const reliability=reference?Math.min(quality,unit((reference.reflectionSnrDb+6)/12)):
    unit(1-10**(-scan.reflectionSnrDb/10))*scan.matchedPulses/burstOffsetsMs.length;
  // Display scale for agreement with the acoustic classification, not
  // a calibrated probability of occupancy. Never compare a ping to itself.
  const normalizedDetectionConfidence=baselineDeviationRatio===null?null:Math.round(
    behindDoorPresenceScore>=presenceThreshold
      ?68+27*reliability*baselineDeviationRatio
      :70+26*reliability*(1-baselineDeviationRatio));
  return {behindDoorPresenceScore,baselineDampingScore,lowBandRt60DeltaMs:lowDelta,baselineDeviationRatio,normalizedDetectionConfidence,
    scoreReference:reference?"ROOM_PING":"DIRECT_CHIRP",presenceDelta:delta,rt60DeltaMs};
}

// Keep the locked references separate from the lifetime of the audio device.
export class RoomReferences {
  readonly echoes=new Map<boolean,Burst>();
  ambient=new AmbientMotion();
  reset(){
    this.echoes.clear();
    this.ambient=new AmbientMotion();
  }
}

export class UltrasonicBioSonar {
  observeAmbient(block:Float32Array){this.room.ambient.add(block)}
  lockAmbient(){this.room.ambient.calibrate()}
  resetReferences(){this.room.reset()}
  private output:GainNode;
  constructor(private ctx:AudioContext,private room=new RoomReferences()){
    this.output=ctx.createGain();
    this.output.gain.value=0.98;
    const compressor=ctx.createDynamicsCompressor();
    compressor.threshold.value=-6;
    compressor.knee.value=3;
    compressor.ratio.value=8;
    compressor.attack.value=.001;
    compressor.release.value=.06;
    this.output.connect(compressor);
    compressor.connect(ctx.destination);
  }
  async scan(demo:boolean, recording:Promise<Float32Array>,onImpulse?:(trace:Float32Array)=>void,baseline?:Pick<Base,"floor">&Partial<Pick<Base,"rt60"|"friendlyStackCount">>,moved?:()=>boolean,sensitivity:1|2=1){
    if(this.ctx.state!=="running")throw Error("Audio interrupted");
    const prePing=this.room.ambient.take();
    const [low,high]=sonarBand(demo);
    const duration=chirpMs/1000;
    const n=Math.round(rate*duration);
    const pulse=this.ctx.createBuffer(1,n,rate), sweep=pulse.getChannelData(0);
    for(let i=0;i<n;i++){
      const t=i/rate;
      // A 1 ms raised-cosine edge limits clicks without losing the broad sweep.
      const edge=Math.min(1,Math.min(i,n-1-i)/(rate*.001));
      const phase=2*Math.PI*(low*t+(high-low)*t*t/(2*duration));
      sweep[i]=(demo ? 1 : .012)*Math.sin(Math.PI*edge/2)**2*Math.sin(phase);
    }
    // Use the audio clock so camera encoding cannot delay later chirps.
    const start=this.ctx.currentTime;
    for(const offset of burstOffsetsMs){
      const src=this.ctx.createBufferSource();
      src.buffer=pulse;
      src.connect(this.output);
      src.start(start+offset/1000);
    }
    const samples=await recording;
    const noiseFloorDbfs=baseline?.floor??-120;
    const phoneMoved=moved?.()??false;
    const scan=analyzeBurst(samples,sweep,demo,noiseFloorDbfs,sensitivity,onImpulse);
    if(phoneMoved)scan.differentialBioMotionScore=0;
    const previous=this.room.echoes.get(demo);
    // Skip an incompatible comparison for this ping only. The original
    // reference remains available when the phone faces the same door again.
    const sameRange=previous&&scan.echoPeaksMeters.some(range=>
      previous.echoPeaksMeters.some(old=>Math.abs(old-range)<=.25));
    const reference=!phoneMoved&&sameRange?previous:undefined;
    const friendlyStackCount=baseline?.friendlyStackCount??1;
    const score=presenceDelta(scan,reference,baseline?.floor,phoneMoved?null:baseline?.rt60,
      phoneMoved?null:prePing,friendlyStackCount);
    if(!previous&&!phoneMoved&&score.scoreReference==="DIRECT_CHIRP" && scan.reflectionSnrDb>=0 && scan.matchedPulses===3 && scan.differentialBioMotionScore<presenceThreshold){
      this.room.echoes.set(demo,scan);
    }
    return {...scan,...score,friendlyStackCount,noiseFloorDbfs,phoneMoved,prePing,sensitivity,
      normalizedDetectionConfidence:phoneMoved||scan.matchedPulses<3?null:score.normalizedDetectionConfidence,
      lowBandDampingDb:demo&&reference?score.presenceDelta?.lowerBandDampingDb??null:null,
      midBandDampingDb:demo&&reference?score.presenceDelta?.upperBandDampingDb??null:null,
      softBodyAbsorptionIndex:score.presenceDelta?.absorptionPoints??null};
  }
}

export const sonarAudio:MediaTrackConstraints={
  sampleRate:rate,echoCancellation:false,noiseSuppression:false,autoGainControl:false
};
export const reflectionWindowMs=[4,55] as const;
const firstLag=reflectionWindowMs[0]*rate/1000;
const lastLag=reflectionWindowMs[1]*rate/1000;
const stride=rate*burstOffsetsMs[1]/1000;

function matchedPulse(samples:Float32Array,sweep:Float32Array,start:number){
  // Allow the complete tail even when device latency puts the chirp near a block edge.
  if(samples.length<start+stride+lastLag+sweep.length)return;
  const corr=new Float32Array(stride+lastLag);
  let direct=0;
  const background:number[]=[];
  for(let i=0;i<corr.length;i++){
    let value=0;
    for(let j=0;j<sweep.length;j++)value+=samples[start+i+j]*sweep[j];
    corr[i]=value;
    if(i<stride && Math.abs(value)>Math.abs(corr[direct]))direct=i;
    if(i<stride && i%7===0)background.push(Math.abs(value));
  }
  // Median absolute correlation resists the direct pulse and sparse loud bounces.
  background.sort((a,b)=>a-b);
  const noise=background[Math.floor(background.length/2)]/.6745;
  const strength=Math.abs(corr[direct]);
  if(strength<=Math.max(1e-8,7*noise))return;
  // Subtract the fitted direct chirp and strong early chassis paths before
  // re-correlating. Masking alone leaves their sidelobes in the usable window.
  const residual=samples.slice(start+direct,start+direct+lastLag+sweep.length);
  const energy=sweep.reduce((sum,v)=>sum+v*v,0);
  function dot(lag:number){
    let value=0;
    for(let j=0;j<sweep.length;j++)value+=residual[lag+j]*sweep[j];
    return value;
  }
  for(let path=0;path<4;path++){
    let lag=0,fit=dot(0);
    for(let i=1;i<firstLag;i++){
      const next=dot(i);
      if(Math.abs(next)>Math.abs(fit)){lag=i;fit=next}
    }
    if(Math.abs(fit)<strength*.05)break;
    // Do not subtract the rising edge of a valid return at the 4 ms boundary.
    if(lag>=firstLag-32){
      let inside=0;
      for(let i=firstLag;i<=firstLag+32;i++)inside=Math.max(inside,Math.abs(dot(i)));
      if(inside>=Math.abs(fit))break;
    }
    for(let j=0;j<sweep.length;j++)residual[lag+j]-=fit/energy*sweep[j];
  }
  const trace=new Float32Array(lastLag-firstLag+1);
  for(let i=0;i<trace.length;i++)trace[i]=dot(i+firstLag)/corr[direct];
  return {trace,direct,noiseGain:energy/(strength*strength),threshold:4*noise/strength,start,residual};
}

// Fit a 20 dB decay to 5 ms power bins after the direct chirp. A short
// isolated return or a flat noise tail cannot support an RT60 estimate.
function decayMs(samples:Float32Array,start:number,floor:number,maxSamples:number){
  const levels:number[]=[];
  for(let i=start;i+240<=Math.min(samples.length,start+maxSamples);i+=240){
    const power=samples.subarray(i,i+240).reduce((s,x)=>s+x*x,0)/240;
    levels.push(db(power-10**(floor/10)));
  }
  const peak=Math.max(...levels);
  const points=levels.map((y,i)=>({x:i*5,y})).filter(({x,y})=>
    x>levels.indexOf(peak)*5 && y<=peak-5 && y>=peak-25 && y>floor+3);
  if(points.length<5)return null;
  const x=mean(points.map(p=>p.x)),y=mean(points.map(p=>p.y));
  const xx=mean(points.map(p=>(p.x-x)**2)),yy=mean(points.map(p=>(p.y-y)**2));
  const xy=mean(points.map(p=>(p.x-x)*(p.y-y)));
  return xy<0 && xy*xy>.75*xx*yy && Math.sqrt(yy)>3 ? -60*xx/xy:null;
}

function analyzeBurst(samples:Float32Array,sweep:Float32Array,demo:boolean,floor:number,sensitivity:1|2,onImpulse?:(trace:Float32Array)=>void){
  const pulses=burstOffsetsMs.map(ms=>matchedPulse(samples,sweep,ms*rate/1000))
    .filter(p=>p!==undefined);
  // A real emitted burst has a consistent playback-to-capture delay.
  const aligned=pulses.filter(p=>pulses.some(q=>q!==p && Math.abs(p.direct-q.direct)<=96));
  // One bounded gain for the entire 4-55 ms burst preserves pulse ratios.
  // Limit normalized noise to 0.02 and leave headroom for strong returns.
  const noisePower=10**(floor/10)*mean(aligned.map(p=>p.noiseGain));
  const windowPower=mean(aligned.map(p=>p.trace.reduce((s,x)=>s+x*x,0)/p.trace.length));
  const peak=Math.max(0,...aligned.map(p=>p.trace.reduce((m,v)=>Math.max(m,Math.abs(v)),0)));
  const standardGain=peak?Math.max(1,Math.min(12,.8/peak,.02/Math.sqrt(noisePower),
    .08/Math.sqrt(windowPower))):1;
  // Double the receive buffer only. Keep the measured noise gate in physical
  // units and undo gain when reporting echo amplitudes and damping.
  const gain=standardGain*sensitivity;
  const normalized=aligned.map(p=>p.trace.map(v=>v*gain));
  const envelope=new Float32Array(lastLag-firstLag+1);
  const candidates:{index:number,score:number,values:number[]}[]=[];
  if(aligned.length>=2){
    for(let i=0;i<envelope.length;i++){
      const values=normalized.map(trace=>{
        let peak=trace[i];
        // Small alignment tolerance for sample-clock jitter between pulses.
        for(let k=Math.max(0,i-4);k<=Math.min(trace.length-1,i+4);k++)
          if(Math.abs(trace[k])>Math.abs(peak))peak=trace[k];
        return peak;
      });
      const hits=values.filter((v,j)=>Math.abs(v)>=Math.max(.01,.005*standardGain,aligned[j].threshold*gain,4*gain*Math.sqrt(noisePower)));
      if(hits.length<2)continue;
      const score=mean(normalized.map(trace=>Math.abs(trace[i])))/gain;
      envelope[i]=score;
      candidates.push({index:i,score,values:values.map(v=>v/gain)});
    }
    onImpulse?.(envelope);
  }
  // Keep the strongest return in each 1 ms cluster, then report in delay order.
  const peaks:typeof candidates=[];
  for(const p of candidates.sort((a,b)=>b.score-a.score)){
    if(peaks.every(q=>{
      const gap=Math.abs(q.index-p.index);
      return gap>=48 && (gap>=192 || p.score>q.score*.18) && (gap>=600 || p.score>q.score*.05);
    }))peaks.push(p);
  }
  peaks.sort((a,b)=>a.index-b.index);
  const ranges=peaks.map(p=>(firstLag+p.index)*343/(2*rate));
  const peakDbfs=db(samples.reduce((m,x)=>Math.max(m,x*x),0));
  const reflectionSnrDb=db(windowPower)-db(noisePower);
  // Exclude the overlapping end of the last resolved chirp from the decay fit.
  const tailOffset=sweep.length+(peaks.length?firstLag+peaks[peaks.length-1].index:0);
  const decay=aligned.map(p=>decayMs(samples,p.start+p.direct+tailOffset,floor,Math.min(9600,stride-tailOffset)))
    .filter(v=>v!==null);
  const lowDecays=demo?aligned.map(p=>{
    const start=p.start+p.direct;
    const filtered=samples.subarray(start,start+stride).map(bandpass(80,450));
    return decayMs(filtered,tailOffset,floor,stride-tailOffset);
  }).filter(v=>v!==null):[];
  const lowBandRt60Ms=lowDecays.length>=2?mean(lowDecays):null;
  // Use signed, direct-path aligned samples at the same delay in each pulse.
  // Require change in both intervals at the same peak. A lone missing pulse
  // or brief dropout must not look like motion.
  let differentialBioMotionScore=0;
  let interPulseDeltas:[number,number]|null=null;
  if(aligned.length===3){
    const sigma=Math.max(Math.sqrt(noisePower),...aligned.map(p=>p.threshold/4));
    for(const p of peaks){
      const [a,b,c]=aligned.map(pulse=>pulse.trace[p.index]);
      const d12=Math.abs(b-a),d23=Math.abs(c-b);
      const amplitude=Math.max(Math.abs(a),Math.abs(b),Math.abs(c));
      if(amplitude<=6*sigma)continue;
      // A single anomalous middle pulse can change both differences.
      if(Math.abs(c-a)<=Math.max(4*sigma,.015*amplitude))continue;
      const excess=Math.sqrt(Math.max(0,d12-4*sigma)*Math.max(0,d23-4*sigma));
      const score=Math.round(100*unit((excess/amplitude-.015)/.13));
      if(interPulseDeltas===null||score>differentialBioMotionScore){
        interPulseDeltas=[d12,d23];
        differentialBioMotionScore=score;
      }
    }
  }
  const diagnostics={lowBandRt60Ms,differentialBioMotionScore,interPulseDeltas,reflectionGain:gain,peakDbfs,noisePower,reflectionSnrDb,rt60Ms:decay.length?mean(decay):null,
    reflectionWindowMs,matchedPulses:aligned.length,echoPeaksMeters:ranges};
  if(!peaks.length)return {...diagnostics,reflectionLossDb:null,highFrequencyDampingDb:null,
    lowerLossDb:null,upperLossDb:null,microDopplerRespirationVariance:null};

  // Map the linear sweep's 450 Hz crossing to a sample, not its midpoint.
  const split=Math.round(sweep.length*(demo?(450-95)/(1800-95):.5));
  function bandPower(data:Float32Array,offset:number,upper:boolean){
    const from=upper?split:0;
    const length=upper?sweep.length-split:split;
    let sum=0;
    for(let j=0;j<length;j++){
      const k=from+j;
      sum+=data[offset+k]*sweep[k]*Math.sin(Math.PI*j/length)**2;
    }
    return sum*sum;
  }
  const loss=mean(peaks.map(p=>mean(p.values.map(v=>v*v))));
  const bands=aligned.map(p=>{
    const zero=p.start+p.direct;
    function relativePower(upper:boolean){
      return mean(peaks.map(q=>bandPower(p.residual,firstLag+q.index,upper)))/
        Math.max(1e-16,bandPower(samples,zero,upper));
    }
    return [relativePower(false),relativePower(true)];
  });
  const lowerLossDb=-db(mean(bands.map(b=>b[0])));
  const upperLossDb=-db(mean(bands.map(b=>b[1])));
  const damping=upperLossDb-lowerLossDb;
  const variance=mean(peaks.map(p=>{
    const signed=aligned.map(a=>a.trace[p.index]);
    const center=mean(signed);
    return mean(signed.map(v=>(v-center)**2));
  }));
  // Descriptive proxies only. Geometry, device response and motion also affect them.
  return {...diagnostics,reflectionLossDb:-db(loss),highFrequencyDampingDb:damping,
    lowerLossDb,upperLossDb,
    microDopplerRespirationVariance:variance};
}
