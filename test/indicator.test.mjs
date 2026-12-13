import assert from "node:assert/strict";
import { readdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const base = join(homedir(), ".pi/agent/install/releases");
const versions = readdirSync(base).filter(v => /^\d+\.\d+\.\d+$/.test(v)).sort((a,b) => a.localeCompare(b, undefined, {numeric:true}));
const root = process.env.PI_PI_DIR ?? join(base, versions.at(-1));
const dir = mkdtempSync(join(tmpdir(), "compact-cancel-"));
process.env.PI_CODING_AGENT_DIR = dir;
writeFileSync(join(dir, "compaction-percent.json"), JSON.stringify({enabled:true, softTokens:250000, hardTokens:300000, compactionModels:["test/summary"]}));
const { createJiti } = await import(`${root}/node_modules/jiti/lib/jiti.mjs`);
const j = createJiti(import.meta.url, {interopDefault:true, moduleCache:false, alias:{
  "@earendil-works/pi-coding-agent":`${root}/node_modules/@earendil-works/pi-coding-agent/dist/index.js`,
  "@earendil-works/pi-ai":`${root}/node_modules/@earendil-works/pi-ai/dist/index.js`,
  typebox:`${root}/node_modules/typebox/build/index.mjs`
}});
const m = await j.import(new URL("../index.ts", import.meta.url).pathname);
function fixture(entries = []) {
  const handlers = {}, commands = {}, notices = [], working = [], visible = [];
  let listener, callback, compacted = 0, aborted = 0, stale = false;
  const pi = {on:(n,f) => handlers[n]=f, registerCommand:(n,c) => commands[n]=c.handler,
    appendEntry:(customType,data) => entries.push({type:"custom",customType,data})};
  m.default(pi);
  const ui = {notify:(...a)=>notices.push(a), setWorkingMessage:t=>working.push(t), setWorkingVisible:v=>visible.push(v),
    setStatus:()=>assert.fail("must not write a footer indicator"), setEditorText:()=>{},
    onTerminalInput:f=>{listener=f; return ()=>{listener=undefined;};}};
  const ctx = {hasUI:true, get ui(){if(stale) throw Error("stale context"); return ui;},
    getContextUsage:()=>({tokens:400000,contextWindow:1000000}),
    sessionManager:{getEntries:()=>entries, buildSessionProjection:()=>({entries:[]})},
    model:{provider:"test",id:"main"},
    modelRegistry:{find:()=>({provider:"test",id:"summary",contextWindow:1000000,maxTokens:8192}), streamSimple:()=>{throw Error("quota exhausted");}},
    getSystemPrompt:()=>"", isIdle:()=>true, compact:o=>{compacted++; callback=o;}, abort:()=>{aborted++;}};
  return {handlers,commands,ctx,notices,working,visible,entries,
    esc:()=>listener?.("\x1b"), callback:()=>callback, compacted:()=>compacted, aborted:()=>aborted,
    listener:()=>listener, stale:()=>{stale=true;}};
}
try {
  // Opening a large session leaves commands usable and does not start billable work.
  const f=fixture();
  await f.handlers.session_start({reason:"resume"},f.ctx);
  assert.equal(f.compacted(),0);
  await f.handlers.before_agent_start({},f.ctx);
  assert.equal(f.compacted(),0,"before_agent_start must never await native compaction");
  const work=f.handlers.input({text:"hello"},f.ctx);
  assert.equal(f.compacted(),1);
  assert.equal(f.working.length,0,"native compaction owns its own display");
  assert.deepEqual(f.esc(),{consume:true});
  await work;
  assert.equal(f.aborted(),1);
  assert.equal(f.listener(),undefined);
  assert.equal(await work,undefined,"Esc lets the message through instead of swallowing it");
  assert.ok(!f.entries.some(e=>e.customType==="compaction-percent:paused"),"Esc writes no pause");
  await f.handlers.agent_settled({aborted:true},f.ctx);
  const again=f.handlers.input({text:"hello"},f.ctx);
  assert.equal(f.compacted(),2,"after Esc the next qualifying boundary compacts again");
  f.callback().onComplete(); await again;
  // A pause recorded by an older version does not block compaction after a restart.
  const legacy=fixture([{type:"custom",customType:"compaction-percent:paused",data:{paused:true}}]);
  await legacy.handlers.session_start({reason:"resume"},legacy.ctx);
  const legacyWork=legacy.handlers.input({text:"hello"},legacy.ctx);
  assert.equal(legacy.compacted(),1,"a legacy pause entry is ignored");
  legacy.callback().onComplete(); await legacyWork;
  // A real failure backs off briefly in memory; it is not persisted.
  const failing=fixture();
  const failWork=failing.handlers.input({text:"hello"},failing.ctx);
  failing.callback().onError(); await failWork;
  await failing.handlers.input({text:"hello"},failing.ctx);
  assert.equal(failing.compacted(),1,"a failure backs off before the next attempt");
  assert.ok(!failing.entries.some(e=>e.customType==="compaction-percent:paused"),"a failure writes no pause");

  // Shutdown releases a pending wait and removes timers before ctx becomes stale.
  const shut=fixture();
  const pending=shut.handlers.input({text:"hello"},shut.ctx);
  shut.handlers.session_shutdown({reason:"resume"},shut.ctx);
  shut.stale();
  await pending;
  shut.callback().onComplete(); // late completion must not use the stale context

  // Completion removes listeners; callback-only native API does not leak the notice timer.
  const done=fixture();
  const completing=done.handlers.input({text:"hello"},done.ctx);
  done.callback().onComplete();
  await completing;
  assert.equal(done.listener(),undefined);
  done.handlers.session_shutdown({reason:"reload"},done.ctx);
  done.stale();

  // Native hook abort must cancel, never fall through to another summarizer/native fallback.
  const hook=fixture();
  const controller=new AbortController(); controller.abort();
  assert.deepEqual(await hook.handlers.session_before_compact({signal:controller.signal,preparation:{}},hook.ctx),{cancel:true});
  assert.equal(hook.listener(),undefined);

  // Genuine summarizer failure retains the native-model fallback.
  const fail=fixture();
  const preparation={messagesToSummarize:[],turnPrefixMessages:[],isSplitTurn:false,previousSummary:undefined,settings:{reserveTokens:16384},fileOps:{read:new Set(),written:new Set(),edited:new Set()},firstKeptEntryId:"x",tokensBefore:400000};
  assert.equal(await fail.handlers.session_before_compact({signal:new AbortController().signal,preparation},fail.ctx),undefined);
  assert.ok(fail.notices.some(([text])=>text.includes("pi summarises instead")));

  // A provider that ignores abort cannot keep the hook waiting or land a late summary.
  const stuck=fixture();
  let requested=false, finishProvider;
  stuck.ctx.modelRegistry.streamSimple=()=>{requested=true; return {result:()=>new Promise(resolve=>{finishProvider=resolve;})};};
  const abort=new AbortController();
  const waiting=stuck.handlers.session_before_compact({signal:abort.signal,preparation},stuck.ctx);
  await new Promise(resolve=>setImmediate(resolve));
  assert.ok(requested,"the provider request actually started");
  abort.abort();
  assert.deepEqual(await waiting,{cancel:true});
  assert.equal(stuck.listener(),undefined);
  finishProvider({stopReason:"stop",content:[{type:"text",text:"late summary"}],usage:{}});
  await new Promise(resolve=>setImmediate(resolve));
  assert.ok(!stuck.notices.some(([text])=>text.includes("pi summarises instead")),"aborting must not start fallback");

  // Boundary summaries use the normal working area, not the bottom footer.
  const boundary=fixture();
  await boundary.handlers.agent_before_settle({entries:[],outcome:"completed"},boundary.ctx);
  assert.ok(boundary.working.some(t=>typeof t==="string" && t.includes("esc to cancel")));
  assert.equal(boundary.working.at(-1),undefined);
  assert.equal(boundary.visible.at(-1),false);
  assert.equal(boundary.listener(),undefined);
  console.log("indicator/cancellation: passed");
} finally { rmSync(dir,{recursive:true,force:true}); }
