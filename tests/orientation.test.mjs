import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import ts from "typescript";

test("relative yaw rejects compass jumps and reports position changes",async()=>{
  const source=readFileSync(new URL("../src/components/YataReconHUD.tsx",import.meta.url),"utf8");
  const js=ts.transpile(source,{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX});
  const win=new EventTarget();
  win.setInterval=()=>0;
  const hud={};
  let now=100000;
  new Function("exports","require","window","navigator","Date",js)(hud,()=>({}),win,{}, {now:()=>now});
  const nav=hud.watchNavigation(()=>{});
  await new Promise(resolve=>setImmediate(resolve));
  function emit(type,fields){
    now+=50;
    win.dispatchEvent(Object.assign(new Event(type),fields));
  }
  const absolute=alpha=>emit("deviceorientationabsolute",{alpha});
  const relative=alpha=>emit("deviceorientation",{alpha,absolute:false});
  absolute(184);
  relative(5);
  assert.equal(nav.snapshot().headingDeg,176);
  absolute(164);
  assert.equal(nav.snapshot().headingDeg,176);
  relative(355);
  assert.equal(nav.snapshot().relativeBearingDeg,10);
  assert.equal(nav.snapshot().headingDeg,186);
  assert.equal(nav.snapshot().headingSource,"FUSED");
  assert.equal(nav.position().positionEpoch,0);
  relative(270);
  assert.equal(nav.position().positionEpoch,1);
  const step=()=>emit("devicemotion",{acceleration:{x:0,y:2,z:1}});
  step();now+=450;step();
  assert.equal(nav.position().positionEpoch,2);
  nav.stop();
  relative(0);
  assert.equal(nav.position().positionEpoch,2);
});
