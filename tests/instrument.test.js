import {describe, expect, test} from 'bun:test';
import {ADAPTER_MARKER, ROOM_CHUNKS, ROOM_MESSAGE_CHARS, instrumentGame, instrumentPhysicsWorker, isCurrentInstrumented} from '../extension/instrument.js';
import {MAX_ROOM_CHUNKS, MAX_ROOM_MESSAGE_CHARS} from '../src/private-rooms/protocol.js';
import {createSharedSavelocs} from '../src/private-rooms/shared-savelocs.js';
import {createPrivateRooms} from '../src/private-rooms/index.js';
import {zoneFloorCandidates} from '../extension/map-floor-hooks.js';
import {nativeWorldContracts} from '../extension/native-world-contracts.js';
import {existsSync, readFileSync} from 'node:fs';

const nativePracticePanelSource = `
function fixturePanel(n,e,document){const save=document.getElementById("save"),count={};
  return {refresh(){const rows=n.entries(e());for(const row of rows){const option={};option.textContent=\`#\${row.id} · CP \${row.checkpoints} · \${row.time}\`}count.textContent=\`\${rows.length} / \${limit}\`}};
}
const fixtureSelector=fixturePanel(bank,()=>nativeSession,{getElementById:()=>({})});
`;

// The private names are deliberately unrelated to the live bundle's names.
// This miniature native module keeps the signatures used by instrumentation
// and the game's pre-download generation / guarded startup behavior.
const nativeSource = `
let sessions=0;
class Movement {}
class Session{
  constructor(map={id:'map',version:1},config={rule:'legacy'},format=1) {
    sessions++; this.movement=new Movement(); this.timer={state:{}}; this.map=map; this.config=config; this.replayFormat=format;
  }
  checkpointSpeeds=[];startJumps=0;startPosition=null;
  practiceKey() { return JSON.stringify([this.map.id,this.map.version,this.config.rule,this.replayFormat]); }
  setStartPosition(start) { this.startPosition=start; return start; }
}
// Surfd's replay player: what plays and where.
const player={replay:null,position:0,host:{position:()=>player.position},open(data){player.replay=data;player.position=0;},snapshot(){return {open:!!player.replay};}};
let nativeSession=new Session(),generation=0,target=null,view=null;
let startup=()=>Promise.resolve();
const input={yaw: 0, pitch: 0, setView(e){this.yaw=e.yaw,this.pitch=Math.max(-89,Math.min(89,e.pitch))},setBindings(){}},settings={bindings:{}};
input.setBindings(settings.bindings);
const currentFormat=8,liveRules=map=>({rule:settings.rule??'current'});
let replayMap=null;
let starts={};
function storedStart(map){return starts[map.id+':'+map.version]??null}
function fresh(map){const session=new Session(map,liveRules(map),currentFormat),saved=storedStart(map);return saved&&session.setStartPosition(saved),session;}
function restart(){nativeSession=fresh(replayMap??nativeSession.map);replayMap=null;return nativeSession;}
const client={session:{user:{id:'account-a'}},listeners:new Set(),onChange(listener){client.listeners.add(listener);return()=>client.listeners.delete(listener)},config:{maps:[{id:'map',slug:'test-map'}]},
  board:()=>({boardId:'board'}),replay:async()=>null};
const boards={key:'board:account-a',current:{boardId:'board',own:{runId:'pb-a'},entries:[]}};
const route={prepare(){}},bank={entries:()=>[],save(){}},limit=20;
function references() { const record=boards.current?.entries.find(entry=>entry.rank===1);route.prepare('map',()=>client.replay(record.runId)); }
function lookup() { return client.board(nativeSession.map); }
function snapshot() { return {state:nativeSession?.state,run:nativeSession?.timer.state,replay:player.snapshot(),spectator:{target:target,view:view}}; }
function save() { const full=bank.entries(nativeSession).length>=limit,result=bank.save(nativeSession); }
function notify() {}
function saveNotice() { if(false){notify("Return to play before saving a location.");return} }
async function watch(data,current,label,token=++generation){if(!current())return;
  await startup();
  if(token!==generation||!current())return;
  nativeSession=new Session();player.open(data);
}
function nativeWatch(load) {
  const token=++generation;
  return load().then(data=>watch(data,()=>true,'native',token));
}
${nativePracticePanelSource}
class Group{}
function ghostFactory(scene){const group=new Group;group.name="record-ghost",group.visible=!1,scene.add(group);return{update(){},dispose(){}}}
function mapRenderer(){const scene={children:[],add(object){this.children.push(object)}},camera={fov:0,updateProjectionMatrix(){}},ghost=ghostFactory(scene);let lastFov=-1;
  const resize=()=>{},api={resize:resize,setQuality:()=>{},render(view){view.fov!==lastFov&&(camera.fov=2*Math.atan(Math.tan(view.fov*Math.PI/360)*.75)*180/Math.PI,camera.updateProjectionMatrix(),lastFov=view.fov);api.lastView=view}};return api}
let renderer=mapRenderer();
const recordGhost={frame:(state,alpha)=>({state,alpha})};
function drawFrame(state,alpha,spectating=false,inReplay=false){renderer.render({state:state,eyePosition:{x:0,y:0,z:0},fov:90,ghost:spectating||inReplay?null:recordGhost.frame(state,alpha)})}
`;

// The reviewed native game vector, BVH, axis and collision-world contracts.
const nativeCollisionFixture = "nt=(n=0,e=0,t=0)=>({x:n,y:e,z:t}),gn=n=>({...n}),vn=(n,e)=>nt(n.x+e.x,n.y+e.y,n.z+e.z),us=(n,e)=>nt(n.x-e.x,n.y-e.y,n.z-e.z),ti=(n,e)=>nt(n.x*e,n.y*e,n.z*e),un=(n,e)" +
  "=>n.x*e.x+n.y*e.y+n.z*e.z,Xd=(n,e)=>nt(n.y*e.z-n.z*e.y,n.z*e.x-n.x*e.z,n.x*e.y-n.y*e.x),ir=n=>Math.hypot(n.x,n.y,n.z),Ri=n=>Math.hypot(n.x,n.y),rl=n=>{const e=ir(n);return e>1e-12?ti(n,1/e)" +
  ":nt()},A1=(n,e,t)=>vn(n,ti(us(e,n),t)),Ar=(n,e,t)=>Math.max(e,Math.min(t,n)),Y0=n=>nt(Math.fround(n.x),Math.fround(n.y),Math.fround(n.z)),jd=[\"x\",\"y\",\"z\"],df=(n,e)=>jd.every(t=>n.min[t]" +
  "<=e.max[t]&&n.max[t]>=e.min[t]);class K0{constructor(e,t=12){this.bounds=e;const i=s=>{const r={x:1/0,y:1/0,z:1/0},a={x:-1/0,y:-1/0,z:-1/0};for(const l of s)for(const d of jd)r[d]" +
  "=Math.min(r[d],e[l].min[d]),a[d]=Math.max(a[d],e[l].max[d]);if(s.length<=t)return{min:r,max:a,items:s};const o=jd.reduce((l,d)=>a[d]-r[d]>a[l]-r[l]?d:l);s.sort((l,d)=>e[l].min[o]+e[l].max[o]" +
  "-(e[d].min[o]+e[d].max[o])||l-d);const c=s.length>>1;return{min:r,max:a,left:i(s.slice(0,c)),right:i(s.slice(c))}};this.root=e.length?i(e.map((s,r)=>r)):null}bounds;root;query(e){const t=[]," +
  "i=s=>{if(df(s,e))if(s.items)for(const r of s.items)df(this.bounds[r],e)&&t.push(r);else i(s.left),i(s.right)};return this.root&&i(this.root),t.sort((s,r)=>s-r)}}const Un=.03125,Xs=[\"x\",\"y\"," +
  "\"z\"];class k1{constructor(e,t=[],i=!1,s=!1){this.brushes=e,this.triangles=t,this.vphysicsFeatureFix=i,this.bspCornerFix=s," +
  "this.triangleBounds=t.map(r=>({min:nt(...Xs.map(a=>Math.min(...r.vertices.map(o=>o[a])))),max:nt(...Xs.map(a=>Math.max(...r.vertices.map(o=>o[a]))))})),this.tree=new K0([...e," +
  "...this.triangleBounds])}brushes;triangles;vphysicsFeatureFix;bspCornerFix;tree;triangleBounds;triangleCache=new Map;triangleBrush(e){const t=this.triangleCache.get(e);if(t)return t;" +
  "const i=this.triangles[e],s=i.vertices,r=[nt(1,0,0),nt(0,1,0),nt(0,0,1)],o=[rl(Xd(us(s[1],s[0]),us(s[2],s[0]))),...r];for(let d=0;d<3;d++)for(const u of r)o.push(Xd(us(s[(d+1)%3],s[d]),u));" +
  "const c=[];for(const d of o)if(!(ir(d)<1e-8))for(const u of[1,-1]){const h=ti(rl(d),u);c.some(f=>un(f.normal,h)>1-1e-9)||c.push({normal:h,distance:Math.max(...s.map(f=>un(h,f)))})}" +
  "const l={id:`disp-${i.surfaceId}-${i.triangleId}`,vertices:s,faces:[[0,1,2]],planes:c,...this.triangleBounds[e],color:\"#d4dadd\",friction:1,kind:\"snow\"};return this.triangleCache.set(e,l),l}" +
  "trace(e,t,i){const s={fraction:1,end:{...t},normal:nt(),startSolid:!1,allSolid:!1,brush:null},r={min:nt(),max:nt()};for(const a of Xs)r.min[a]=Math.min(e[a],t[a])+i.min[a]-Un,r.max[a]" +
  "=Math.max(e[a],t[a])+i.max[a]+Un;for(const a of this.tree.query(r)){const o=a<this.brushes.length?this.brushes[a]:this.triangleBrush(a-this.brushes.length);if(Xs.some(y=>Math.max(e[y],t[y])" +
  "+i.max[y]<o.min[y]-Un||Math.min(e[y],t[y])+i.min[y]>o.max[y]+Un)||o.leafBounds&&!o.leafBounds.some(y=>Xs.every(S=>r.max[S]>=y.min[S]&&r.min[S]<=y.max[S])))continue;let c=-1,l=1,d=nt(),u=!1," +
  "h=!1,f=!1,v,g=-1/0,m=1/0,p=-1,x=nt();const b=this.bspCornerFix&&!o.collisionModel&&o.planes.length===6&&o.planes.every(y=>Xs.filter(S=>y.normal[S]!==0)" +
  ".length===1&&Xs.some(S=>Math.abs(y.normal[S])===1));for(const y of o.planes){const S=y.normal,E=S.x*(S.x<0?i.max.x:i.min.x)+S.y*(S.y<0?i.max.y:i.min.y)+S.z*(S.z<0?i.max.z:i.min.z)," +
  "C=y.distance-E,_=un(e,S)-C,w=un(t,S)-C;if(o.collisionModel===\"vphysics\"||b)if(_>w){const T=_/(_-w);T>g&&(g=T,p=Math.max(0,(_-Un)/(_-w)),x=S)}else _<w&&(m=Math.min(m,_/(_-w)));if(_>0&&(u=!0)," +
  "w>0&&(h=!0),_>0&&w>0&&(!o.collisionModel||w>=_-1e-5)){f=!0;break}if(!(_<=0&&w<=0))if(_>w){const T=Math.max(0,(_-Un)/(_-w));T>c&&(c=T,d=S,v=y.friction)}else l=Math.min(l,(_+Un)/(_-w))}" +
  "if(!(f||m<1&&g>m)){if(this.vphysicsFeatureFix&&o.collisionModel===\"vphysics\"&&(c=p,d=x),!u){if(s.startSolid=!0,!h)return s.allSolid=!0,s.fraction=0,s.end={...e},s.brush=o,s;continue}" +
  "c<l&&c>-1&&c<s.fraction&&(s.fraction=Math.max(0,c),s.normal={...d},s.brush=o,v!==void 0?s.friction=v:delete s.friction)}}return s.end=A1(e,t,s.fraction),s}}";

const nativeFloorFixture = 'function Vb(n,e){const t=e.kind==="start"?n.spawn.position:ju[n.id],i=t?.x??(e.min.x+e.max.x)/2,s=t?.y??(e.min.y+e.max.y)/2,r=Math.min(e.max.z-1,t?t.z+1:e.max.z-1),a=e.min.z-128,o=n.brushes.filter(d=>d.min.x<=i&&d.max.x>=i&&d.min.y<=s&&d.max.y>=s&&d.min.z<r&&d.max.z>a),c=n.displacementTriangles?.filter(d=>Math.min(...d.vertices.map(u=>u.x))<=i&&Math.max(...d.vertices.map(u=>u.x))>=i&&Math.min(...d.vertices.map(u=>u.y))<=s&&Math.max(...d.vertices.map(u=>u.y))>=s&&Math.min(...d.vertices.map(u=>u.z))<r&&Math.max(...d.vertices.map(u=>u.z))>a),l=new k1(o,c).trace({x:i,y:s,z:r},{x:i,y:s,z:a},{min:{x:0,y:0,z:0},max:{x:0,y:0,z:0}});return l.brush&&!l.startSolid&&l.normal.z>.5?e.kind==="start"?l.end.z:Math.max(e.min.z,l.end.z):e.min.z}';

// Replay-only fixtures deliberately omit private rooms. Keep unexpected
// compatibility warnings visible without logging this known optional omission.
function instrumentReplayFixture(source, expected = ['[Surfd QoL] Private rooms unavailable:'], mapWorkerSource = '') {
  const warn = console.warn;
  try {
    console.warn = (...args) => { if (!expected.includes(args[0])) warn(...args); };
    return instrumentGame(source, mapWorkerSource);
  } finally { console.warn = warn; }
}

function fixture(source = nativeSource) {
  let adapter;
  const runtime = new Function('globalThis', instrumentReplayFixture(source) + `
    return {nativeWatch,generation:()=>generation,setStartup:fn=>{startup=fn;},drawFrame,prepareFrame:view=>renderer.prepare(view),replaceRenderer:()=>{renderer=mapRenderer();},
      setOwner:id=>{client.session=id?{user:{id}}:null;},
      sessions:()=>sessions,restart,setStart:(key,start)=>{starts[key]=start;},
      setRules:rule=>{settings.rule=rule;},setReplayMap:map=>{replayMap=map;}};
  `)({__SURFD_QOL__: {attach: value => { adapter = value; }}});
  return {adapter, runtime};
}
function shaderFixture() {
  const source = nativeSource.replace('const resize=()=>{},api={', `
    const shader={ready:false,lost:false,foreignReads:0};
    const front={isReady:()=>true},back={isReady:()=>shader.ready},foreign={isReady:()=>{shader.foreignReads++;return false}};
    const material={},programs=new Map([['front',front],['back',back]]);
    const gl={compile:()=>new Set([material]),extensions:{has:()=>true},
      info:{programs:[foreign,front,back]},properties:{get:()=>({currentProgram:front,programs})},
      getContext:()=>({isContextLost:()=>shader.lost}),render(){}};
    const resize=()=>{},api={`)
    .replace('api.lastView=view', 'api.lastView=view;gl.render(scene,camera)')
    .replace('return api}', 'api.shader=shader;return api}');
  let adapter;
  const timers = new Set();
  new Function('globalThis', 'setTimeout', 'clearTimeout', instrumentReplayFixture(source))(
    {__SURFD_QOL__: {attach: value => { adapter = value; }}},
    callback => { timers.add(callback); return callback; }, callback => timers.delete(callback));
  return {renderer: adapter.cinema.renderer(), timers,
    flush() { for (const callback of [...timers]) { timers.delete(callback); callback(); } }};
}

for (const kind of ['game', 'worker']) describe(`native ${kind} collision broadphase comparisons`, () => {
  function overlap(axes = '["x","y","z"]') {
    const helper = `;const $axes=${axes},$overlap=($a,$b)=>$axes.every($axis=>$a.min[$axis]<=$b.max[$axis]&&$a.max[$axis]>=$b.min[$axis]);`;
    const source = kind === 'game' ? instrumentReplayFixture(nativeSource + helper) : instrumentPhysicsWorker(helper);
    return new Function('globalThis', source + ';return $overlap;')({});
  }
  const box = (min, max) => ({min: {x: min, y: min, z: min}, max: {x: max, y: max, z: max}});
  test('keeps inclusive contacts and rejects separation on each axis', () => {
    const testOverlap = overlap(), a = box(0, 1);
    expect(testOverlap(a, box(1, 2))).toBe(true);
    expect(testOverlap(box(-0, 0), box(0, -0))).toBe(true);
    for (const axis of ['x', 'y', 'z']) {
      const after = box(0, 1), before = box(0, 1);
      after.min[axis] = 2;
      before.max[axis] = -1;
      expect(testOverlap(a, after)).toBe(false);
      expect(testOverlap(a, before)).toBe(false);
    }
  });
  test('preserves native NaN rejection, infinities and arbitrary bounds', () => {
    const testOverlap = overlap();
    let seed = 71;
    const coordinate = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return (seed - 2147483648) / 8192; };
    const bounds = () => ({min: {x: coordinate(), y: coordinate(), z: coordinate()}, max: {x: coordinate(), y: coordinate(), z: coordinate()}});
    const native = (a, b) => ['x', 'y', 'z'].every(axis => a.min[axis] <= b.max[axis] && a.max[axis] >= b.min[axis]);
    for (let i = 0; i < 1000; i++) {
      const a = bounds(), b = bounds();
      expect(testOverlap(a, b)).toBe(native(a, b));
    }
    expect(testOverlap(box(-Infinity, Infinity), box(-1, 1))).toBe(true);
    for (const axis of ['x', 'y', 'z']) for (const side of ['min', 'max']) {
      const invalid = box(0, 1);
      invalid[side][axis] = NaN;
      expect(testOverlap(invalid, box(0, 1))).toBe(false);
      expect(testOverlap(box(0, 1), invalid)).toBe(false);
    }
  });
  test('leaves an unrecognised native axis set alone', () => {
    const a = box(0, 1), b = box(0, 1);
    a.min.z = 2;
    expect(overlap('["x","y"]')(a, b)).toBe(true);
  });
});
for (const kind of ['game', 'worker']) describe(`native ${kind} displacement triangle bounds`, () => {
  function fixture(axes = '["x","y","z"]', duplicate = false) {
    const helper = `;const $axes=${axes};function $vector(x=0,y=0,z=0){return{x,y,z}}
class $World{constructor($triangles){this.triangleBounds=$triangles.map($triangle=>({min:$vector(...$axes.map($axis=>Math.min(...$triangle.vertices.map($vertex=>$vertex[$axis])))),max:$vector(...$axes.map($axis=>Math.max(...$triangle.vertices.map($vertex=>$vertex[$axis]))))}))}}`;
    const native = helper + (duplicate ? helper.slice(helper.indexOf('class $World')).replace('class $World', 'class $OtherWorld') : '');
    const source = kind === 'game' ? instrumentReplayFixture(nativeSource + native) : instrumentPhysicsWorker(native);
    const World = new Function('globalThis', source + ';return $World;')({});
    return {source, bounds: triangles => new World(triangles).triangleBounds};
  }
  const point = (x, y, z) => ({x, y, z});
  function nativeBounds(vertices) {
    return Object.fromEntries([['min', Math.min], ['max', Math.max]].map(([side, operation]) =>
      [side, Object.fromEntries(['x', 'y', 'z'].map(axis => [axis, operation(...vertices.map(vertex => vertex[axis]))]))]));
  }
  test('matches native signed zeros, nonfinite coordinates and arbitrary vertex cardinality', () => {
    const f = fixture();
    expect(f.source).toContain('__qolVertices');
    let seed = 19;
    const coordinate = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return (seed - 2147483648) / 8192; };
    const examples = [
      [], [point(1, 2, 3)], [point(-1, -2, -3), point(1, 2, 3)],
      [point(-0, 0, -0), point(0, -0, 0), point(-0, -0, 0)],
      [point(Infinity, 2, NaN), point(-Infinity, 3, 1), point(0, 4, 2)],
      Array.from({length: 4}, () => point(coordinate(), coordinate(), coordinate())),
      ...Array.from({length: 128}, () => Array.from({length: 3}, () => point(coordinate(), coordinate(), coordinate()))),
    ];
    for (const vertices of examples) {
      const actual = f.bounds([{vertices}])[0], expected = nativeBounds(vertices);
      for (const side of ['min', 'max']) for (const axis of ['x', 'y', 'z'])
        expect(Object.is(actual[side][axis], expected[side][axis])).toBe(true);
    }
  });
  test('keeps sparse triples and sparse outer arrays on their native semantics', () => {
    const vertices = [point(1, 2, 3), , point(4, 5, 6)];
    const triangles = [{vertices}, , {vertices: []}], bounds = fixture().bounds(triangles);
    expect(bounds.length).toBe(3); expect(1 in bounds).toBe(false);
    for (const side of ['min', 'max']) for (const axis of ['x', 'y', 'z'])
      expect(Object.is(bounds[0][side][axis], nativeBounds(vertices)[side][axis])).toBe(true);
  });
  test('leaves unknown axis sets and ambiguous constructors unchanged', () => {
    const unknown = fixture('["x","y"]'), ambiguous = fixture(undefined, true);
    expect(unknown.source).not.toContain('__qolVertices');
    expect(ambiguous.source).not.toContain('__qolVertices');
    expect(unknown.bounds([{vertices: [point(1, 2, 3)]}])[0]).toEqual({
      min: point(1, 2, 0), max: point(1, 2, 0),
    });
  });
  test('rechecks reused geometry after coordinate and array-shape mutations', () => {
    const f = fixture(), vertices = [point(-0, 2, 3), point(4, -5, 6), point(7, 8, -9)];
    const item = {vertices};
    function compare() {
      const actual = f.bounds([item])[0], expected = nativeBounds(vertices);
      for (const side of ['min', 'max']) for (const axis of ['x', 'y', 'z'])
        expect(Object.is(actual[side][axis], expected[side][axis])).toBe(true);
    }
    compare();
    vertices[0].x = -17;
    vertices[1].z = -0;
    compare();
    let reads = 0;
    Object.defineProperty(vertices[2], 'y', {
      configurable: true, enumerable: true, get() { reads++; return 23; },
    });
    const actual = f.bounds([item])[0], actualReads = reads;
    reads = 0;
    expect(actual).toEqual(nativeBounds(vertices));
    expect(actualReads).toBe(reads);
    Object.defineProperty(vertices[2], 'y', {configurable: true, enumerable: true, writable: true, value: 23});
    vertices.map = function (callback) {
      return Array.prototype.map.call(this, callback).map(value => value + 11);
    };
    compare();
    delete vertices.map;
    vertices.push(point(100, -100, 200));
    compare();
  });
});
for (const kind of ['game', 'worker']) describe(`native ${kind} sweep scalar comparisons`, () => {
  function fixture(axes = '["x","y","z"]', recognized = true) {
    let helper = `;const $axes=${axes},$epsilon=.03125;function $sweep($start,$end,$hull,$brush){return{skip:$axes.some($axis=>Math.max($start[$axis],$end[$axis])+$hull.max[$axis]<$brush.min[$axis]-$epsilon||Math.min($start[$axis],$end[$axis])+$hull.min[$axis]>$brush.max[$axis]+$epsilon),corner:$brush.planes.every($plane=>$axes.filter($axis=>$plane.normal[$axis]!==0).length===1&&$axes.some($axis=>Math.abs($plane.normal[$axis])===1))}}`;
    if (!recognized) helper = helper.replace(').length===1', ').length===2');
    const native = new Function(helper + ';return $sweep;')();
    const source = kind === 'game' ? instrumentReplayFixture(nativeSource + helper) : instrumentPhysicsWorker(helper);
    return {native, source, sweep: new Function('globalThis', source + ';return $sweep;')({})};
  }
  const point = (x, y, z) => ({x, y, z});
  const box = (min, max) => ({min: point(min, min, min), max: point(max, max, max)});
  test('matches candidate rejection and axis-aligned corner classification', () => {
    const f = fixture(), hull = box(-16, 16);
    expect(f.source).toContain('__qolNormal');
    let seed = 61;
    const coordinate = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return (seed - 2147483648) / 1048576; };
    const normals = [point(1, 0, 0), point(-1, -0, 0), point(0, 1, 0), point(0, 0, -1),
      point(0, 0, 0), point(1, 1, 0), point(NaN, 0, 0), point(Infinity, 0, 0), point(0.999999, 0, 0)];
    for (let i = 0; i < 512; i++) {
      const start = point(coordinate(), coordinate(), coordinate()), end = point(coordinate(), coordinate(), coordinate());
      const brush = {...box(coordinate(), coordinate()),
        planes: Array.from({length: i % 7}, (_, j) => ({normal: normals[(i + j) % normals.length]}))};
      expect(f.sweep(start, end, hull, brush)).toEqual(f.native(start, end, hull, brush));
    }
    const brush = {...box(-0, 0), planes: [{normal: point(-0, 1, 0)}]};
    for (const value of [-Infinity, Infinity, NaN, -0, 0]) {
      const start = point(value, value, value), end = point(value, value, value);
      expect(f.sweep(start, end, hull, brush)).toEqual(f.native(start, end, hull, brush));
    }
  });
  test('leaves unknown axes and unrecognised corner predicates unchanged atomically', () => {
    for (const f of [fixture('["x","y"]'), fixture(undefined, false)]) {
      expect(f.source).not.toContain('__qolNormal');
      expect(f.source).toContain('$axes.some($axis=>Math.max(');
    }
  });
});

// The reviewed collision world and zone floor of each supported game build.
const bonusWorld = nativeWorldContracts.find(contract => contract.name === 'w0').signature;
const currentWorld = nativeWorldContracts.find(contract => contract.name === 'M0').signature;
const currentFloorFixture = 'function vd(n,e,t=e.kind==="start"?n.spawn.position:Cf[n.id]){const i=t?.x??(e.min.x+e.max.x)/2,a=t?.y??(e.min.y+e.max.y)/2,s=Math.min(e.max.z-1,t?t.z+1:e.max.z-1),r=e.min.z-128,o=n.brushes.filter(l=>l.min.x<=i&&l.max.x>=i&&l.min.y<=a&&l.max.y>=a&&l.min.z<s&&l.max.z>r),c=n.displacementTriangles?.filter(l=>Math.min(...l.vertices.map(u=>u.x))<=i&&Math.max(...l.vertices.map(u=>u.x))>=i&&Math.min(...l.vertices.map(u=>u.y))<=a&&Math.max(...l.vertices.map(u=>u.y))>=a&&Math.min(...l.vertices.map(u=>u.z))<s&&Math.max(...l.vertices.map(u=>u.z))>r),d=new M0(o,c).trace({x:i,y:a,z:s},{x:i,y:a,z:r},{min:{x:0,y:0,z:0},max:{x:0,y:0,z:0}});return d.brush&&!d.startSolid&&d.normal.z>.5?e.kind==="start"?d.end.z:Math.max(e.min.z,d.end.z):e.min.z}';
const bonusFloorFixture = 'function gd(n,e,t=e.kind==="start"?n.spawn.position:Af[n.id]){const i=t?.x??(e.min.x+e.max.x)/2,a=t?.y??(e.min.y+e.max.y)/2,s=Math.min(e.max.z-1,t?t.z+1:e.max.z-1),r=e.min.z-128,o=n.brushes.filter(l=>l.min.x<=i&&l.max.x>=i&&l.min.y<=a&&l.max.y>=a&&l.min.z<s&&l.max.z>r),c=n.displacementTriangles?.filter(l=>Math.min(...l.vertices.map(u=>u.x))<=i&&Math.max(...l.vertices.map(u=>u.x))>=i&&Math.min(...l.vertices.map(u=>u.y))<=a&&Math.max(...l.vertices.map(u=>u.y))>=a&&Math.min(...l.vertices.map(u=>u.z))<s&&Math.max(...l.vertices.map(u=>u.z))>r),d=new w0(o,c).trace({x:i,y:a,z:s},{x:i,y:a,z:r},{min:{x:0,y:0,z:0},max:{x:0,y:0,z:0}});return d.brush&&!d.startSolid&&d.normal.z>.5?e.kind==="start"?d.end.z:Math.max(e.min.z,d.end.z):e.min.z}';
const nativeBuilds = [
  {label: 'before bonuses', collision: nativeCollisionFixture, floor: nativeFloorFixture, prelude: 'const ju={};', World: 'k1', Floor: 'Vb', trace: 'l', dot: 'un'},
  {label: 'bonus update', collision: bonusWorld, floor: bonusFloorFixture, prelude: 'const Af={};', World: 'w0', Floor: 'gd', trace: 'd', dot: 'gn'},
  {label: 'current game', collision: currentWorld, floor: currentFloorFixture, prelude: 'const Cf={};', World: 'M0', Floor: 'vd', trace: 'd', dot: 'vn'},
];

for (const build of nativeBuilds) for (const kind of ['game', 'worker']) describe(`native ${kind} collision world contracts (${build.label})`, () => {
  const {collision: nativeCollisionFixture, floor: nativeFloorFixture, prelude} = build;
  function worldFixture(collision = nativeCollisionFixture) {
    const helper = `;const ${collision}`;
    const Native = new Function(helper + `;return ${build.World};`)();
    const source = kind === 'game' ? instrumentReplayFixture(nativeSource + helper) : instrumentPhysicsWorker(helper);
    const Patched = new Function('globalThis', source + `;return ${build.World};`)({});
    return {source, Native, Patched};
  }
  const point = (x, y, z) => ({x, y, z});
  const triangle = vertices => ({surfaceId: 3, triangleId: 4, vertices});

  if (kind === 'game') test('loaded-world floor selection preserves native bounds, sweeps and version flags', () => {
    const native = `;const ${nativeCollisionFixture};${prelude}${nativeFloorFixture}`;
    const source = instrumentReplayFixture(nativeSource + native, undefined, 'unused worker bundle');
    expect(source).toContain('__qolFloor=__qolZoneFloorCandidates(__qolFloorWorlds.get(n.brushes)');
    const {World, floor} = new Function('globalThis',
      source + `;return {World:${build.World},floor:${build.Floor}};`)({});
    const {Native, nativeFloor} = new Function(native + `;return {Native:${build.World},nativeFloor:${build.Floor}};`)();
    const brushes = Array.from({length: 16}, (_, i) => {
      const min = point(i * 16, -8, -8), max = point(i * 16 + 8, 8, 0);
      const planes = ['x', 'y', 'z'].flatMap(axis => [-1, 1].map(sign => ({
        normal: {...point(0, 0, 0), [axis]: sign},
        distance: sign * (sign < 0 ? min : max)[axis],
      })));
      return {id: i, min, max, planes, collisionModel: i === 0 ? 'vphysics' : undefined, friction: .8};
    });
    const triangles = [triangle([point(40, -4, 3), point(48, -4, 3), point(40, 4, 3)]),
      triangle([point(-0, -4, 3), point(8, -4, 3), point(-0, 4, 3)])];
    const hulls = [
      {min: point(0, 0, 0), max: point(0, 0, 0)},
      {min: point(-1, -1, 0), max: point(1, 1, 4)},
    ];
    for (const feature of [false, true]) for (const corner of [false, true]) {
      const native = new Native(brushes, triangles, feature, corner);
      const patched = new World(brushes, triangles, feature, corner);
      expect(patched.tree.root).toEqual(native.tree.root);
      expect(Object.is(patched.triangleBounds[1].min.x, -0)).toBe(true);
      expect(patched.vphysicsFeatureFix).toBe(feature);
      expect(patched.bspCornerFix).toBe(corner);
      for (const bounds of [
        {min: point(0, -8, -8), max: point(0, 8, 0)},
        {min: point(-1, -9, -9), max: point(260, 9, 9)},
        {min: point(40, -4, 3), max: point(48, 4, 3)},
      ]) expect(patched.tree.query(bounds)).toEqual(native.tree.query(bounds));
      for (const [start, end] of [
        [point(4, 0, 10), point(4, 0, -20)],
        [point(-10, 0, -4), point(260, 0, -4)],
        [point(4, 0, -4), point(4, 0, 10)],
        [point(42, 0, 10), point(42, 0, -10)],
      ]) for (const hull of hulls) expect(patched.trace(start, end, hull)).toEqual(native.trace(start, end, hull));
    }
    const map = {id: 'floor-test', brushes, displacementTriangles: triangles, spawn: {position: point(2, -2, 10)}};
    for (const kind of ['start', 'finish']) for (const top of [3, 4, 20]) {
      const zone = {kind, min: point(0, -4, -20), max: point(8, 4, top)};
      expect(floor(map, zone)).toBe(nativeFloor(map, zone));
    }
    const previousWorld = new World(brushes, triangles);
    const changed = {...map, displacementTriangles: [
      triangle([point(0, -4, 50), point(8, -4, 50), point(0, 4, 50)])
    ], spawn: {position: point(2, -2, 60)}};
    const zone = {kind: 'start', min: point(0, -4, 40), max: point(8, 4, 100)};
    expect(zoneFloorCandidates(previousWorld, changed, 2, -2, 40, 100)).toBeNull();
    expect(floor(changed, zone)).toBe(nativeFloor(changed, zone));
  });

  if (kind === 'game') test('floor broadphase preserves original brush order for coincident trace ties', () => {
    const native = `;const ${nativeCollisionFixture};${prelude}${nativeFloorFixture}`;
    const source = instrumentReplayFixture(nativeSource + native, undefined, 'unused worker bundle');
    const {World, floor} = new Function('globalThis', source + `;return {World:${build.World},floor:${build.Floor}};`)({});
    const nativeFloor = new Function(native + `;return ${build.Floor};`)();
    const bounds = {min: point(-1, -1, -1), max: point(1, 1, 1)};
    const flat = {...bounds, id: 'flat', planes: [{normal: point(0, 0, 1), distance: 0}]};
    // Half the Z normal and half the epsilon make both entry fractions exact ties.
    const steep = {...bounds, id: 'steep', planes: [{normal: point(Math.sqrt(.75), 0, .5), distance: -.015625}]};
    const outside = Array.from({length: 30}, (_, i) => ({
      id: `outside-${i}`, min: point(100 + i, -1, -1), max: point(101 + i, 1, 1), planes: [],
    }));
    const triangles = [], zone = {kind: 'start', min: point(-1, -1, -8), max: point(1, 1, 20)};
    for (const first of [flat, steep]) {
      const second = first === flat ? steep : flat;
      const brushes = [first, ...outside, second];
      const map = {id: 'floor-tie', brushes, displacementTriangles: triangles, spawn: {position: point(0, 0, 7)}};
      const world = new World(brushes, triangles);
      expect(world.tree.query({min: point(0, 0, -136), max: point(0, 0, 8)})).toEqual([0, 31]);
      const expected = nativeFloor(map, zone);
      expect(first === flat ? expected > zone.min.z : expected === zone.min.z).toBe(true);
      expect(floor(map, zone)).toBe(expected);
    }
  });

  if (kind === 'game') test('an unreviewed floor calculation retains its native result', () => {
    const changed = nativeFloorFixture.replace(`e.kind==="start"?${build.trace}.end.z:`, `e.kind==="start"?${build.trace}.end.z+5:`);
    const source = instrumentReplayFixture(nativeSource + `;const ${nativeCollisionFixture};${prelude}${changed}`,
      undefined, 'unused worker bundle');
    const floor = new Function('globalThis', source + `;return ${build.Floor};`)({});
    const min = point(0, 0, -8), max = point(8, 8, 0);
    const planes = ['x', 'y', 'z'].flatMap(axis => [-1, 1].map(sign => ({
      normal: {...point(0, 0, 0), [axis]: sign}, distance: sign * (sign < 0 ? min : max)[axis],
    })));
    const map = {id: 'unknown-floor', brushes: [{id: 'floor', min, max, planes}],
      spawn: {position: point(2, 2, 10)}};
    const nativeFloor = new Function(`const ${nativeCollisionFixture};${prelude}${nativeFloorFixture};return ${build.Floor};`)();
    const zone = {kind: 'start', min: point(0, 0, -20), max: point(8, 8, 20)};
    const original = nativeFloor(map, zone);
    expect(original).toBeGreaterThan(zone.min.z);
    expect(floor(map, zone)).toBe(original + 5);
  });

  test('installs the reviewed native bounds, sweep and SAT contracts without changing brushes', () => {
    const {source, Native, Patched} = worldFixture();
    expect(source).toContain('__qolVertices');
    expect(source).toContain('__qolNormal');
    expect(source).toContain('__qolBrush');
    for (const vertices of [
      [point(0, 0, 0), point(16, 0, 0), point(0, 16, 0)],
      [point(-0, 0, -0), point(0, -0, 0), point(-0, -0, 0)],
      [point(0, 0, 0), point(1e160, 0, 0), point(0, 1e149, 0)],
    ]) {
      const native = new Native([], [triangle(vertices)]), patched = new Patched([], [triangle(vertices)]);
      const brush = patched.triangleBrush(0);
      expect(brush).toEqual(native.triangleBrush(0));
      expect(patched.triangleBrush(0)).toBe(brush);
      expect(patched.triangleCache.get(0)).toBe(brush);
    }
  });

  test('uses native SAT for four vertices, sparse triples and nonfinite coordinates', () => {
    const {Native, Patched} = worldFixture();
    const four = [point(0, 0, 0), point(1, 0, 0), point(0, 1, 0), point(0, 0, 100)];
    const nonfinite = [point(0, 0, 0), point(Infinity, 0, 0), point(0, 1, 0)];
    for (const vertices of [four, nonfinite]) {
      const native = new Native([], [triangle(vertices)]), patched = new Patched([], [triangle(vertices)]);
      const expected = native.triangleBrush(0), actual = patched.triangleBrush(0);
      expect(actual).toEqual(expected);
      expect(patched.triangleBrush(0)).toBe(actual);
      if (vertices === four) expect(actual.planes.find(plane => plane.normal.z === 1).distance).toBe(100);
    }
    let reads = 0;
    const first = point(0, 0, 0);
    Object.defineProperty(first, 'x', {get() { reads++; return 0; }});
    const vertices = [first, , point(0, 1, 0)];
    const native = new Native([], [triangle(vertices)]), patched = new Patched([], [triangle(vertices)]);
    reads = 0;
    expect(() => native.triangleBrush(0)).toThrow();
    const nativeReads = reads;
    reads = 0;
    expect(() => patched.triangleBrush(0)).toThrow();
    expect(reads).toBe(nativeReads);
  });

  test('preserves native bounds, queries and SAT for custom maps, species and accessors', () => {
    const {Native, Patched} = worldFixture();
    function run(World, variant) {
      let reads = 0;
      const vertices = [point(0, 0, 0), point(1, 0, 0), point(0, 1, 0)];
      let item = triangle(vertices);
      if (variant === 'coordinates') Object.defineProperty(vertices[0], 'x', {
        enumerable: true, get() { reads++; return 0; },
      });
      if (variant === 'inherited coordinates') {
        const prototype = Object.defineProperty({}, 'x', {get() { reads++; return 0; }});
        vertices[0] = Object.assign(Object.create(prototype), {y: 0, z: 0});
      }
      if (variant === 'index') Object.defineProperty(vertices, 1, {
        configurable: true, enumerable: true, get() { reads++; return point(1, 0, 0); },
      });
      if (variant === 'vertices') Object.defineProperty(item, 'vertices', {
        enumerable: true, get() { reads++; return vertices; },
      });
      if (variant === 'inherited vertices') {
        const prototype = Object.defineProperty({}, 'vertices', {get() { reads++; return vertices; }});
        item = Object.assign(Object.create(prototype), {surfaceId: 3, triangleId: 4});
      }
      if (variant === 'map') vertices.map = function (callback) {
        reads++;
        return Array.prototype.map.call(this, callback).map(value => value + 17);
      };
      if (variant === 'subclass') Object.setPrototypeOf(vertices, (class extends Array {
        map(callback) { reads++; return Array.from(this, callback).map(value => value + 37); }
      }).prototype);
      if (variant === 'map getter') Object.defineProperty(vertices, 'map', {
        get() { reads++; return Array.prototype.map; },
      });
      if (variant === 'constructor') vertices.constructor = {[Symbol.species]: class extends Array {
        *[Symbol.iterator]() { for (let i = 0; i < this.length; i++) yield this[i] + 29; }
      }};
      if (variant === 'constructor getter') Object.defineProperty(vertices, 'constructor', {
        get() { reads++; return Array; },
      });
      const world = new World([], [item]);
      const bounds = world.triangleBounds[0];
      const shift = variant === 'map' ? 17 : variant === 'constructor' ? 29 : variant === 'subclass' ? 37 : 0;
      const query = {min: point(shift, shift, shift), max: point(shift + 1, shift + 1, shift)};
      const candidates = world.tree.query(query), buildReads = reads;
      reads = 0;
      const {vertices: ignored, ...brush} = world.triangleBrush(0);
      return {bounds, candidates, buildReads, reads, brush};
    }
    for (const variant of ['coordinates', 'inherited coordinates', 'index', 'vertices', 'inherited vertices',
      'map', 'subclass', 'map getter', 'constructor', 'constructor getter']) {
      const native = run(Native, variant);
      expect(native.candidates).toEqual([0]);
      expect(run(Patched, variant)).toEqual(native);
    }
  });

  test('leaves an altered cached triangle algorithm and its native result intact', () => {
    const changed = nativeCollisionFixture.replace('friction:1,kind:"snow"', 'friction:2,kind:"snow"');
    const {source, Native, Patched} = worldFixture(changed);
    expect(source).not.toContain('__qolBrush');
    expect(source).toContain('friction:2,kind:"snow"');
    const vertices = [point(0, 0, 0), point(1, 0, 0), point(0, 1, 0)];
    const expected = new Native([], [triangle(vertices)]).triangleBrush(0);
    const actual = new Patched([], [triangle(vertices)]).triangleBrush(0);
    expect(actual).toEqual(expected);
    expect(actual.friction).toBe(2);
  });

  test('leaves a changed native SAT vector helper and its result intact', () => {
    const changed = nativeCollisionFixture.replace(`${build.dot}=(n,e)=>n.x*e.x+n.y*e.y+n.z*e.z`,
      `${build.dot}=(n,e)=>n.x*e.x+n.y*e.y+n.z*e.z+10`);
    const {source, Native, Patched} = worldFixture(changed);
    expect(source).not.toContain('__qolBrush');
    const vertices = [point(0, 0, 0), point(1, 0, 0), point(0, 1, 0)];
    expect(new Patched([], [triangle(vertices)]).triangleBrush(0))
      .toEqual(new Native([], [triangle(vertices)]).triangleBrush(0));
  });
});

for (const kind of ['game', 'worker']) describe(`native ${kind} scoped collision axes`, () => {
  const instrument = helper => kind === 'game' ? instrumentReplayFixture(nativeSource + helper) : instrumentPhysicsWorker(helper);
  const point = (x, y, z) => ({x, y, z});
  const bounds = `class $World{constructor($triangles){this.triangleBounds=$triangles.map($triangle=>({min:$vector(...$axes.map($axis=>Math.min(...$triangle.vertices.map($vertex=>$vertex[$axis])))),max:$vector(...$axes.map($axis=>Math.max(...$triangle.vertices.map($vertex=>$vertex[$axis]))))}))}}`;
  const vector = 'function $vector(x=0,y=0,z=0){return{x,y,z}}';
  const sweep = 'function $sweep($start,$end,$hull,$brush){return{skip:$axes.some($axis=>Math.max($start[$axis],$end[$axis])+$hull.max[$axis]<$brush.min[$axis]-$epsilon||Math.min($start[$axis],$end[$axis])+$hull.min[$axis]>$brush.max[$axis]+$epsilon),corner:$brush.planes.every($plane=>$axes.filter($axis=>$plane.normal[$axis]!==0).length===1&&$axes.some($axis=>Math.abs($plane.normal[$axis])===1))}}';

  test('bounds use the actual adjacent binding rather than an outer namesake', () => {
    for (const [outer, inner, optimized] of [
      ['["x","y","z"]', '["z","y","x"]', false],
      ['["z","y","x"]', '["x","y","z"]', true],
    ]) {
      const helper = `;const $axes=${outer};function $scope(){const $axes=${inner};${vector}${bounds};return $World}`;
      const source = instrument(helper);
      const Native = new Function(helper + ';return $scope();')();
      const Patched = new Function('globalThis', source + ';return $scope();')({});
      const triangles = [{vertices: [point(1, 2, 9)]}];
      expect(new Patched(triangles).triangleBounds).toEqual(new Native(triangles).triangleBounds);
      expect(source.includes('__qolVertices')).toBe(optimized);
    }
  });

  test('bounds do not mistake an outer axes declaration for a shadowing parameter', () => {
    const helper = `;const $axes=["x","y","z"];function $scope($axes){${vector}${bounds};return $World}`;
    const source = instrument(helper);
    const Native = new Function(helper + ';return $scope(["z","y","x"]);')();
    const Patched = new Function('globalThis', source + ';return $scope(["z","y","x"]);')({});
    const triangles = [{vertices: [point(1, 2, 9)]}];
    expect(source).not.toContain('__qolVertices');
    expect(new Patched(triangles).triangleBounds).toEqual(new Native(triangles).triangleBounds);
    expect(new Patched(triangles).triangleBounds[0].min).toEqual(point(9, 2, 1));
  });

  test('sweep uses the bound axis order even when outer and local bindings differ', () => {
    function observe(fn) {
      const reads = [], start = {};
      for (const axis of ['x', 'y', 'z']) Object.defineProperty(start, axis, {get() { reads.push(axis); return 0; }});
      const zero = point(0, 0, 0), hull = {min: zero, max: zero};
      const brush = {min: point(-1, -1, -1), max: point(1, 1, 1), planes: []};
      return {result: fn(start, zero, hull, brush), reads};
    }
    for (const [outer, local, optimized] of [
      ['["x","y","z"]', '["z","y","x"]', false],
      ['["z","y","x"]', '["x","y","z"]', true],
    ]) {
      const helper = `;const $axes=${outer};function $scope(){const $axes=${local},$epsilon=.03125;${sweep};return $sweep}`;
      const source = instrument(helper);
      const native = new Function(helper + ';return $scope();')();
      const patched = new Function('globalThis', source + ';return $scope();')({});
      expect(source.includes('__qolNormal')).toBe(optimized);
      expect(observe(patched)).toEqual(observe(native));
    }
    const helper = `;const $axes=["x","y","z"];function $scope($axes){const $epsilon=.03125;${sweep};return $sweep}`;
    const source = instrument(helper);
    const native = new Function(helper + ';return $scope(["z","y","x"]);')();
    const patched = new Function('globalThis', source + ';return $scope(["z","y","x"]);')({});
    expect(source).not.toContain('__qolNormal');
    expect(observe(patched)).toEqual(observe(native));
  });
});

// This helper has the live loader's metadata, packed replay and validation
// shape, but deliberately uses different private names from the game.
const nativeBonusLoader = 'async function renamedImportedReplay(mapId,bonusNumber,fetcher=fetch){const metadata=findPublishedBonus(mapId,bonusNumber);if(!metadata?.replaySha256)throw new Error("No published bonus route");const title=bonusTitle(metadata),bytes=await verifiedBonusPack(metadata.replaySha256,fetcher,status=>`Unavailable ${status}`,`Invalid ${title}`),replay=JSON.parse(new TextDecoder().decode(bytes));if(replay?.mapId!==mapId||replay.mapVersion!==metadata.version)throw new Error(`Wrong course: ${title}`);return replay}';
const nativeBonusSource = nativeSource + `
const publishedRoutes=new Map(),packedRoutes=new Map(),bonusRequests=[],leaderboardRequests=[];
function findPublishedBonus(mapId,number){bonusRequests.push([mapId,number]);return publishedRoutes.get(mapId+":"+number)}
function bonusTitle(metadata){return metadata.title}
async function verifiedBonusPack(hash,fetcher,onStatus,onIntegrity){if(!packedRoutes.has(hash))throw new Error("Missing packed route");return new TextEncoder().encode(JSON.stringify(packedRoutes.get(hash)))}
client.replay=async(...args)=>{leaderboardRequests.push(args);throw new Error("Unexpected leaderboard replay")};
` + nativeBonusLoader;

function bonusRouteFixture(source = nativeBonusSource) {
  let adapter;
  const fetchCalls = [], mainReplay = {mapId: 'map', mapVersion: 'map-v1', commands: ['main']};
  const fetcher = (...args) => { fetchCalls.push(args); return Promise.resolve({ok: true, json: async () => mainReplay}); };
  const runtime = new Function('globalThis', 'fetch', instrumentReplayFixture(source) + `
    return {bonusRequests,leaderboardRequests,
      putRoute(mapId,number,version,replay) {
        const hash=mapId+":"+number+":"+version;
        publishedRoutes.set(mapId+":"+number,{version,title:"Bonus "+number,replaySha256:hash});
        packedRoutes.set(hash,replay);
        return hash;
      },
      sessions:()=>sessions,generation:()=>generation,
      navigate:map=>{nativeSession=new Session(map)}};
  `)({__SURFD_QOL__: {attach: value => { adapter = value; }}}, fetcher);
  return {adapter, runtime, fetchCalls, mainReplay};
}

describe('native replay instrumentation', () => {
  test('extension reservation cancels an older native download without reserving again at startup', async () => {
    const {adapter, runtime} = fixture();
    let finishNative;
    const native = runtime.nativeWatch(() => new Promise(resolve => { finishNative = resolve; }));
    const token = adapter.replay.reserve();
    finishNative({commands: ['older']});
    await native;
    expect(adapter.replay.playback().replay).toBeNull();
    const data = {commands: ['newer']};
    await adapter.replay.watch(data, 'saved', () => adapter.replay.isCurrent(token), token);
    expect(adapter.replay.playback().replay).toBe(data);
    expect(runtime.generation()).toBe(token);
    expect(adapter.replay.isCurrent(token)).toBe(true);
  });

  test('shared replay start time applies only to native Watch', async () => {
    const source = nativeSource
      .replace('token=++generation){', 'token=++generation,share){')
      .replace('player.open(data);', 'player.open(data);if(share?.at)player.position=share.at;')
      .replace('function nativeWatch(load)', 'function nativeWatch(load, share)')
      .replace("'native',token)", "'native',token,share)");
    const {adapter, runtime} = fixture(source);
    const shared = {commands: ['shared']};
    await runtime.nativeWatch(async () => shared, {at: 12});
    expect(adapter.replay.playback()).toMatchObject({replay: shared, index: 12});
    const token = adapter.replay.reserve(), saved = {commands: ['saved']};
    await adapter.replay.watch(saved, 'saved', () => adapter.replay.isCurrent(token), token);
    expect(adapter.replay.playback()).toMatchObject({replay: saved, index: 0});
    expect(runtime.generation()).toBe(token);
  });

  test('a newer native intent cancels an already pending extension startup', async () => {
    const {adapter, runtime} = fixture();
    let finishStartup;
    runtime.setStartup(() => new Promise(resolve => { finishStartup = resolve; }));
    const token = adapter.replay.reserve();
    const pending = adapter.replay.watch({commands: ['older']}, 'saved', () => true, token);
    runtime.setStartup(() => Promise.resolve());
    const data = {commands: ['newer']};
    await runtime.nativeWatch(async () => data);
    expect(adapter.replay.isCurrent(token)).toBe(false);
    finishStartup();
    await pending;
    expect(adapter.replay.playback().replay).toBe(data);
  });

  test('reference ownership follows the current account and rejects another account’s board data', () => {
    const {adapter, runtime} = fixture();
    expect(adapter.getReferences()).toMatchObject({ownerKey: 'account-a', own: {runId: 'pb-a'}});
    runtime.setOwner('account-b');
    expect(adapter.getReferences()).toMatchObject({ownerKey: 'account-b', own: null});
    runtime.setOwner(null);
    expect(adapter.getReferences()).toMatchObject({ownerKey: 'guest', own: null});
  });

  test('older builds without a native bonus loader leave bonus routes unavailable', () => {
    const {adapter} = fixture();
    const session = adapter.getSession();
    expect(typeof adapter.getReferences().loadRecordRoute).toBe('function');
    for (const version of ['map-v1/bonus-1', 'map-v1/bonus-5.r2', 'map-v1/bonus-99.r12']) {
      session.map.version = version;
      expect(adapter.getReferences().loadRecordRoute).toBeNull();
    }
    session.map.version = 'map-v2';
    expect(typeof adapter.getReferences().loadRecordRoute).toBe('function');
  });

  test('bonus references load the matching native imported route without watching or using main or leaderboard routes', async () => {
    const {adapter, runtime, fetchCalls} = bonusRouteFixture();
    const session = adapter.getSession(), sessions = runtime.sessions();
    const cases = [
      {id: 'map', version: 'map-v1/bonus-1', number: 1},
      {id: 'map', version: 'map-v1/bonus-5.r2', number: 5},
      {id: 'other-map', version: 'other-v3/bonus-99.r12', number: 99},
    ];
    for (const {id, version, number} of cases) {
      const replay = {mapId: id, mapVersion: version, commands: [number]};
      session.map = {id, version};
      runtime.putRoute(id, number, version, replay);
      const load = adapter.getReferences().loadRecordRoute;
      expect(typeof load).toBe('function');
      expect(await load()).toEqual(replay);
    }
    expect(fetchCalls).toEqual([]);
    expect(runtime.leaderboardRequests).toEqual([]);
    expect(adapter.getSession()).toBe(session);
    expect(runtime.sessions()).toBe(sessions);
    expect(runtime.generation()).toBe(0);
    expect(adapter.replay.playback().replay).toBeNull();
  });

  test('bonus references capture map identity before mutation or navigation', async () => {
    const {adapter, runtime, fetchCalls} = bonusRouteFixture();
    const map = {id: 'map', version: 'map-v1/bonus-1'};
    const original = {mapId: map.id, mapVersion: map.version, commands: ['original']};
    runtime.putRoute(map.id, 1, map.version, original);
    adapter.getSession().map = map;
    const refs = adapter.getReferences(), pending = refs.loadRecordRoute();
    map.id = 'mutated';
    map.version = 'mutated-v1/bonus-99.r12';
    const nextMap = {id: 'new-map', version: 'new-v1/bonus-5.r2'};
    const next = {mapId: nextMap.id, mapVersion: nextMap.version, commands: ['next']};
    runtime.putRoute(nextMap.id, 5, nextMap.version, next);
    runtime.navigate(nextMap);
    expect(await pending).toEqual(original);
    expect(await refs.loadRecordRoute()).toEqual(original);
    expect(await adapter.getReferences().loadRecordRoute()).toEqual(next);
    expect(runtime.bonusRequests).toEqual([['map', 1], ['map', 1], ['new-map', 5]]);
    expect(fetchCalls).toEqual([]);
    expect(runtime.leaderboardRequests).toEqual([]);
  });

  test('bonus routes reject old, revised, and wrong-map replays without fallback', async () => {
    const {adapter, runtime, fetchCalls} = bonusRouteFixture();
    const version = 'map-v1/bonus-5.r2';
    adapter.getSession().map = {id: 'map', version};
    const refs = adapter.getReferences();
    // Native metadata always identifies its published revision, which can be
    // newer or older than the course for which these references were made.
    for (const publishedVersion of ['map-v1/bonus-5', 'map-v1/bonus-5.r3']) {
      runtime.putRoute('map', 5, publishedVersion, {mapId: 'map', mapVersion: publishedVersion});
      expect(await refs.loadRecordRoute()).toBeNull();
    }
    runtime.putRoute('map', 5, version, {mapId: 'different-map', mapVersion: version});
    await expect(refs.loadRecordRoute()).rejects.toThrow('Wrong course');
    runtime.putRoute('map', 5, version, {mapId: 'map', mapVersion: 'map-v1/bonus-5'});
    await expect(refs.loadRecordRoute()).rejects.toThrow('Wrong course');
    expect(fetchCalls).toEqual([]);
    expect(runtime.leaderboardRequests).toEqual([]);
  });

  test('missing or ambiguous native bonus routes never fall back to another source', async () => {
    const fixture = bonusRouteFixture();
    fixture.adapter.getSession().map.version = 'map-v1/bonus-1';
    await expect(fixture.adapter.getReferences().loadRecordRoute()).rejects.toThrow('No published bonus route');
    expect(fixture.fetchCalls).toEqual([]);
    expect(fixture.runtime.leaderboardRequests).toEqual([]);

    const duplicate = nativeBonusLoader.replace('renamedImportedReplay', 'anotherImportedReplay');
    const ambiguous = bonusRouteFixture(nativeBonusSource + '\n' + duplicate);
    ambiguous.adapter.getSession().map.version = 'map-v1/bonus-1';
    expect(ambiguous.adapter.getReferences().loadRecordRoute).toBeNull();
    expect(ambiguous.fetchCalls).toEqual([]);
    expect(ambiguous.runtime.leaderboardRequests).toEqual([]);
    ambiguous.adapter.getSession().map.version = 'map-v1';
    expect(typeof ambiguous.adapter.getReferences().loadRecordRoute).toBe('function');
  });

  test('main-course references keep the slug-complete loader', async () => {
    const {adapter, runtime, fetchCalls, mainReplay} = bonusRouteFixture();
    adapter.getSession().map.version = 'map-v1';
    expect(await adapter.getReferences().loadRecordRoute()).toEqual(mainReplay);
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0][0]).toBe('/replays/test-map-complete.json');
    expect(runtime.bonusRequests).toEqual([]);
    expect(runtime.leaderboardRequests).toEqual([]);
  });
});

describe('optional camera preview instrumentation', () => {
  test('sets only native input view without moving the session', () => {
    const {adapter} = fixture();
    const session = adapter.getSession();
    adapter.previewView.set({yaw: 110, pitch: 95});
    expect(adapter.previewView.get()).toEqual({yaw: 110, pitch: 89});
    expect(adapter.getSession()).toBe(session);
    expect(session.state).toBeUndefined();
  });
  test('native preview view updates both buffered mouse views without stepping', () => {
    const source = nativeSource.replace('yaw: 0, pitch: 0, setView(e){this.yaw=e.yaw,this.pitch=Math.max(-89,Math.min(89,e.pitch))}',
      'reports:[{yaw:5}],tickView:{yaw:0,pitch:0},shownView:{yaw:0,pitch:0},get yaw(){return this.shownView.yaw},get pitch(){return this.shownView.pitch},setView(e){this.reports.length=0,this.tickView={yaw:e.yaw,pitch:Math.max(-89,Math.min(89,e.pitch))},this.shownView={...this.tickView}}');
    const {adapter} = fixture(source);
    const session = adapter.getSession(), input = adapter.getInput();
    adapter.previewView.set({yaw: 110, pitch: 95});
    expect(input.tickView).toEqual({yaw: 110, pitch: 89});
    expect(adapter.previewView.get()).toEqual(input.tickView);
    expect(input.reports).toEqual([]);
    expect(adapter.getSession()).toBe(session);
    expect(session.state).toBeUndefined();
  });
  test('an unsupported camera setter leaves the base adapter usable', () => {
    const warnings = [], originalWarn = console.warn;
    let adapter;
    console.warn = (...args) => warnings.push(args.join(' '));
    try {
      const changed = nativeSource.replace('setView(e){this.yaw=e.yaw,this.pitch=Math.max(-89,Math.min(89,e.pitch))}', 'otherView(){}');
      new Function('globalThis', instrumentGame(changed))({__SURFD_QOL__: {attach: value => {adapter = value;}}});
    } finally { console.warn = originalWarn; }
    expect(adapter.previewView).toBeUndefined();
    expect(adapter.getSession().map.id).toBe('map');
    expect(warnings.some(text => text.includes('Strafe preview unavailable:'))).toBe(true);
  });
});

describe('optional Compare view instrumentation', () => {
  test('the map renderer exposes its scene, camera and ghost factory, and frames carry their interpolation', () => {
    const {adapter, runtime} = fixture();
    const renderer = adapter.cinema.renderer();
    expect(renderer.qolScene.children.map(child => child.name)).toEqual(['record-ghost']);
    renderer.qolGhost();
    expect(renderer.qolScene.children).toHaveLength(2);
    runtime.drawFrame({tick: 4}, 0.25);
    expect(renderer.qolCamera.fov).toBeGreaterThan(0);
    expect(renderer.lastView).toMatchObject({qolAlpha: 0.25, ghost: {alpha: 0.25}});
    runtime.drawFrame({tick: 5}, 0.5, false, true);
    expect(renderer.lastView).toMatchObject({qolAlpha: 0.5, ghost: null});
  });
  test('noclip-aware render keeps its visual state and existing ghost gates', () => {
    const source = nativeSource
      .replace('setQuality:()=>{},render', 'setQuality:()=>{},prepare(view){api.render(view)},render')
      .replace('inReplay=false){renderer.render({state:state,', 'inReplay=false,camera=false){renderer.render({state:camera?visualState(state):state,')
      + '\nfunction visualState(state){return {...state,noclip:true}}';
    const {adapter, runtime} = fixture(source);
    const renderer = adapter.cinema.renderer();
    runtime.drawFrame({tick: 4}, 0, false, false, true);
    expect(renderer.lastView).toMatchObject({state: {tick: 4, noclip: true}, qolAlpha: 0, ghost: {alpha: 0}});
    runtime.drawFrame({tick: 5}, 0.5, true);
    expect(renderer.lastView).toMatchObject({state: {tick: 5}, qolAlpha: 0.5, ghost: null});
    const firstView = {fov: 90};
    runtime.prepareFrame(firstView);
    expect(renderer.lastView).toEqual({fov: 90});
  });
  test('a renderer the game replaces is the one the adapter returns', () => {
    const {adapter, runtime} = fixture();
    const first = adapter.cinema.renderer();
    runtime.replaceRenderer();
    expect(adapter.cinema.renderer()).not.toBe(first);
    expect(adapter.cinema.renderer().qolScene).toBeTruthy();
  });
  test('an unrecognised renderer leaves Compare out and the rest of the adapter working', () => {
    const originalWarn = console.warn;
    let adapter;
    console.warn = () => {};
    try {
      const changed = nativeSource.replace('group.name="record-ghost"', 'group.name="other"');
      new Function('globalThis', instrumentGame(changed))({__SURFD_QOL__: {attach: value => {adapter = value;}}});
    } finally { console.warn = originalWarn; }
    expect(adapter.cinema).toBeUndefined();
    expect(adapter.replay.playback).toBeTypeOf('function');
  });
  test('prewarming waits for both material variants but not unrelated map programs', async () => {
    const {renderer, flush} = shaderFixture();
    let settled = false;
    const ready = renderer.qolCompile({});
    ready.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    renderer.shader.ready = true;
    flush();
    await ready;
    expect(renderer.shader.foreignReads).toBe(0);
  });
  test('aborting a pending shader wait stops its readiness polling', async () => {
    const {renderer, timers} = shaderFixture();
    const controller = new AbortController();
    const ready = renderer.qolCompile({}, controller.signal);
    expect(timers.size).toBe(1);
    controller.abort();
    await ready;
    expect(timers.size).toBe(0);
  });
});

describe('native practice destinations', () => {
  test('a legacy replay uses Restart’s current rules and format without constructing or changing a Session', () => {
    const {adapter, runtime} = fixture();
    const legacy = adapter.getSession(), legacyKey = legacy.practiceKey(), count = runtime.sessions();
    const destination = adapter.practice.destination();
    expect(destination).toEqual({map: legacy.map, mapId: 'map', mapVersion: 1, key: JSON.stringify(['map', 1, 'current', 8]), startPosition: null});
    expect(runtime.sessions()).toBe(count);
    expect(adapter.getSession()).toBe(legacy);
    expect(legacy.practiceKey()).toBe(legacyKey);
    expect(runtime.restart().practiceKey()).toBe(destination.key);
  });

  test('destination metadata follows native map override and live movement settings rather than replay metadata', () => {
    const {adapter, runtime} = fixture();
    runtime.setReplayMap({id: 'map', version: 2});
    runtime.setRules('unrestricted');
    const destination = adapter.practice.destination();
    expect(destination).toEqual({map: {id: 'map', version: 2}, mapId: 'map', mapVersion: 2,
      key: JSON.stringify(['map', 2, 'unrestricted', 8]), startPosition: null});
    expect(adapter.getSession().map.version).toBe(1);
    expect(runtime.restart().practiceKey()).toBe(destination.key);
    runtime.setRules('ranked');
    expect(adapter.practice.destination().key).toBe(JSON.stringify(['map', 2, 'ranked', 8]));
  });

  test('the destination carries the start position Restart applies: the one you set on that map version', () => {
    const {adapter, runtime} = fixture();
    const yours = {position: {x: 1, y: 2, z: 3}, yaw: 90, pitch: 0};
    runtime.setStart('map:1', yours);
    expect(adapter.practice.destination().startPosition).toEqual(yours);
    expect(runtime.restart().startPosition).toEqual(yours);
    runtime.setReplayMap({id: 'map', version: 2});
    expect(adapter.practice.destination().startPosition).toBeNull();
  });

  test('without a recognisable start loader, savelocs still file and keep the replay’s start position', () => {
    let adapter;
    const source = nativeSource.replace('return saved&&session.setStartPosition(saved),session;', 'return session;');
    new Function('globalThis', instrumentReplayFixture(source, [
      '[Surfd QoL] Private rooms unavailable:',
      '[Surfd QoL] Savelocs from replays keep the replay’s start position:',
    ]))({__SURFD_QOL__: {attach: value => { adapter = value; }}});
    const destination = adapter.practice.destination();
    expect(destination.key).toBe(JSON.stringify(['map', 1, 'current', 8]));
    expect('startPosition' in destination).toBe(false);
  });
});

// Native social presence arrives from the server; the client only posts menu/solo.
// Both the friend/profile Join actions and accepted notifications use these callbacks.
const nativeSocialSource = `
const officialNames={eu:{name:"Surfd EU"}},roomLabel=id=>officialNames[id]?.name??"Surfd "+id.toUpperCase();
let nativeRoomId=null,joinedState=false,menuKey="",wasJoined=false,wasVisible=false;
const nativeMenu={hidden:false},nativeLoading={isOpen:()=>false},nativeBackdrop={setActive(){}};
const nativePresence=[],nativeInvites=[],nativeToasts=[],nativeReplies=[],nativeQueries=[],nativeJoins=[];
class NativeLiveSocial {
  answer=()=>Promise.resolve({ok:true});
  async write(action,body,message){nativeInvites.push({userId:body.to,roomId:body.roomId});try{return await this.answer()}catch(error){nativeToasts.push(error.message??message);return null}}
  invite(userId,roomId){this.write("invite",{to:userId,roomId:roomId},"Couldn’t send the invite.")}
}
const friendStore=new class {
  inner=new NativeLiveSocial();entries=[];
  friends(){return this.entries}setPresence(value){nativePresence.push(value)}
  invite(userId,roomId){this.inner.invite(userId,roomId)}
};
class NativeNotifications {
  noteOf(note){const name=officialNames[note.roomId??"eu"]?.name??"Surfd EU",text=note.kind==="invite"?"invited you to "+name+".":"";return {...note,text}}
}
const roomController={roomId:()=>nativeRoomId,connected:()=>!!nativeRoomId};
const roomDisplay={connected:()=>!!nativeRoomId,title:()=> "Duplicate title"};
const nativeRows={rows:()=>lobby.servers.rows(),mapTitle:row=>row.mapTitle};
const friendWindows={close(){}},nativeOptions={toast:message=>nativeToasts.push(message),currentMap:()=> "map"};
function officialFriendJoin(id){nativeJoins.push(id);return fetch('/friend-ticket/'+id)}
function friendPresence(userId){const friend=friendStore.friends().find(item=>item.userId===userId);if(!friend)return null;const presence=friend.presence;return presence.kind==="server"?\`Playing on \${nativeRows.rows().find(item=>item.id===presence.roomId)?.name??roomLabel(presence.roomId)}\`:null}
const friendCallbacks={
  join:id=>{friendWindows.close(!1),officialFriendJoin(id)},
  invite:friend=>{const id=roomDisplay.connected()?nativeRows.rows().find(row=>row.name===roomDisplay.title())?.id:null;if(!id){nativeOptions.toast("Join a server first, then invite friends to it.");return}friendStore.invite(friend.userId,id),nativeOptions.toast("Invited "+friend.name)},
  myRoom:()=>roomDisplay.connected()?nativeRows.rows().find(row=>row.name===roomDisplay.title())?.id??null:null,
  roomName:id=>nativeRows.rows().find(row=>row.id===id)?.name??roomLabel(id),
  roomMap:id=>{const row=nativeRows.rows().find(entry=>entry.id===id);return row?nativeRows.mapTitle(row):"connecting"}
};
const profileCallbacks={join:id=>{friendWindows.close(!1),officialFriendJoin(id)},
  roomOf:userId=>{const friend=friendStore.friends().find(entry=>entry.userId===userId),own=roomDisplay.connected()?nativeRows.rows().find(entry=>entry.name===roomDisplay.title())?.id:null;return friend?.presence.kind==="server"&&friend.presence.roomId!==own?friend.presence.roomId:null}};
function nativeSocialPanel(store,callbacks){
  const invited=new Set();let renders=0;
  function render(){renders++}
  function click(action,friend){return action==="invite"&&(callbacks.invite(friend),invited.add(friend.userId),render())}
  function footer(){return callbacks.myRoom()?\`Invite link: surfd.net/?join=\${callbacks.myRoom()}\`:"Join a friend and you’ll land on their server."}
  function buttons(friend){const own=callbacks.myRoom(),playing=friend.presence.kind==="server",same=playing&&friend.presence.roomId===own;return {join:playing&&!same,invite:!!own&&!same&&friend.presence.kind!=="offline",invited:invited.has(friend.userId)}}
  function join(friend){if(buttons(friend).join)return callbacks.join(friend.presence.roomId)}
  return {click,footer,buttons,join,renders:()=>renders};
}
const socialPanel=nativeSocialPanel(friendStore,friendCallbacks);
function acceptNativeInvite(note){friendCallbacks.join(note.roomId)}
function nativeSync(value){const key=\`\${value.joined}|\${value.visible}|\${value.roomId}|\${nativeLoading.isOpen()}\`;if(key===menuKey)return;const previousJoined=wasJoined,previousVisible=wasVisible;menuKey=key,wasJoined=value.joined,wasVisible=value.visible,nativeBackdrop.setActive(value.visible&&!value.joined&&!nativeLoading.isOpen());const map=nativeOptions.currentMap();friendStore.setPresence(value.joined&&value.roomId?null:value.joined&&map?{kind:"solo",mapId:map}:{kind:"menu"})}
function nativeFrame(){lobby.sync({joined:joinedState,visible:!nativeMenu.hidden,roomId:roomController?.roomId()??null})}
let chatRoom=null;
function localReply(text){nativeReplies.push(text)}
function nativeCommand(text){const[token,...parts]=text.trim().split(/\\s+/),argument=parts.join(" "),command=token.replace(/^[!/]/,"").toLowerCase();if(command==="played"){if(chatRoom?.status==="connected"&&!chatRoom.playtime){localReply("Playtime unavailable");return}nativeQueries.push(command);return}if(command==="vote"){localReply("Use /vote followed by one of the displayed numbers.");return}if(command==="help"){localReply("Official help");return}localReply("Unknown command")}
const nativeResults=[];
function nativeResultText(result){const text=result.record?"New Surfd record!":result.personalBest?result.previousBestUs?"Personal best, "+(result.previousBestUs-result.timeUs)+" faster.":"First verified completion.":"Finished.";return result.mapTitle+" in "+result.timeUs+". "+text}
function nativeResultChat(text,type,name,rank){nativeResults.push({text,type,name,rank})}
function announceResult(result){nativeResultChat(nativeResultText(result),"result",result.name,result.rank)}
const nativeSubmissions={calls:[],answers:new Map(),submit(id,context){this.calls.push(["submit",id,context]);return Promise.resolve(this.answers.get(id))},
  submission(id){this.calls.push(["submission",id]);return Promise.resolve(this.answers.get(id))}};
Object.assign(client,{submit:nativeSubmissions.submit,submission:nativeSubmissions.submission,answers:nativeSubmissions.answers,calls:nativeSubmissions.calls});
client.config.maps.push({id:'archived-map',boardId:'old-board',archived:true},{id:'archived-map',boardId:'new-board'});
let rankedTicket=null,guestTicket=null,finishStatus="";
const rankedAttempts={take:()=>rankedTicket},guestAttempts={take:()=>guestTicket};
function nativeFinish(replay,valid){let current;const ticket=rankedAttempts.take(replay,valid);if(current=ticket?.ticket.id??null,!ticket){const guest=guestAttempts.take(replay,valid);finishStatus=guest?"Replay kept for sign-in.":"Saved locally only.";return finishStatus}finishStatus="Replay queued for verification. You can keep surfing.";return "Replay queued for verification."}
`;

// The fixture intentionally preserves only semantic/minified signatures, not
// any live private name. Its network spies make unintended private traffic fail.
const roomSource = nativeSource + `
const catalog=[{id:'map',title:'Fixture map'}],ranking={refresh(){}},options={currentMap:()=> 'map'};
let joined=null,listed=[{id:'public',mapId:'map',online:true}],joinCallback,refreshCallback;
const nativeToast={textContent:'',classList:{add(){}}};let toastExpiry=0;
const toastNode=id=>nativeToast;
function toast(text){toastNode("toast").textContent=text,toastNode("toast").classList.add("show"),toastExpiry=performance.now()+5e3}
const secondsLeft=(end,now)=>Math.max(0,Math.ceil((end-now)/1000));
function countdown(end,now){const seconds=secondsLeft(end,now);return seconds===0?"Changing map…":seconds+"s left"}
function clocks(row){const connection={state:row},offset=0;return [
  countdown(row.endsAt,Date.now()),countdown(row.endsAt,Date.now()),
  countdown(connection.state.endsAt,Date.now()+offset),countdown(row.endsAt,Date.now()+offset)
]}
function nativeBrowser(options){let entries=[],status="Checking servers…",selection=null;
  const eligible=row=>row.online&&!row.preview&&row.players<row.capacity;
  const ping=row=>row.ping, mapTitle=row=>row.mapTitle, all=()=>entries;
  const recommended=()=>entries.filter(eligible)[0]??null;
  let region="all",hideFull=false,hideEmpty=false,order="ping";
  const nodes=()=>[],regionNodes={},comparators={ping:(a,b)=>(ping(a)??9999)-(ping(b)??9999)};
  function visible(){let rows=all().filter(row=>(region==="all"||row.region===region)&&(!hideFull||row.players<row.capacity)&&(!hideEmpty||row.players>0));
    return rows=rows.sort((a,b)=>Number(b.online)-Number(a.online)||comparators[order](a,b)),rows}
  function groups(){return [...new Set(entries.map(row=>row.region))].map(key=>[key,visible().filter(row=>row.region===key)]).filter(([,rows])=>rows.length).sort((a,b)=>(ping(a[1][0])??9999)-(ping(b[1][0])??9999))}
  const roomCode=id=>id.toUpperCase(),joinButton={textContent:""};
  const escapeHtml=value=>String(value).replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;").replaceAll('"',"&quot;"),rankClass=value=>value==="Guest"?"rank-guest":"rank-earned",points=value=>String(value);
  const rosterBody={innerHTML:"",onclick:null},rosterEmpty={},rosterTable={hidden:false},rosterWrap={};
  const query=(selector,root)=>selector==="tbody"?rosterBody:selector==="table"?rosterTable:rosterEmpty;
  const insert=(node,html)=>{node.innerHTML=html},friends=new Set(["Friend"]);
  function rosterView(row){
    const people=[...row.roster??[]].sort((a,b)=>Number(friends.has(b.name))-Number(friends.has(a.name))||b.points-a.points);
    query("table",rosterWrap).hidden=!people.length;
    insert(query("tbody",rosterWrap),people.map(person=>\`<tr class="\${friends.has(person.name)?"friend-row-hl":""}"><td><span class="who"><span>\${escapeHtml(person.name)}</span>\${friends.has(person.name)?'<span class="friend-tag">friend</span>':""}\${person.spectating?'<small class="quiet">spectating</small>':""}</span></td><td class="c-min"><span class="rank-name \${rankClass(person.guest?"Guest":person.rank)}">\${escapeHtml(person.guest?"Guest":person.rank)}</span></td><td class="c-num">\${person.guest?"":points(person.points)}</td></tr>\`).join("")+(people.length&&row.players>people.length?\`<tr><td colspan="3" class="quiet">+\${row.players-people.length} more</td></tr>\`:""));
    const empty=query("p.empty",rosterWrap);empty.hidden=!!people.length;
    return {body:rosterBody,table:rosterTable,empty};
  }
  function detail(row,connecting=null){const full=row.players>=row.capacity;joinButton.textContent=connecting===row.id?"Connecting…":full?"Server full":row.preview?"Preview only":\`Join \${roomCode(row.id)}\`;return joinButton}
  function render(){const regions=[...new Set(entries.map(row=>row.region))];regionNodes.hidden=regions.length<2,regionNodes.innerHTML=regions.length<2?"":"tabs";for(const node of nodes("[data-region]",regionNodes))node.onclick=()=>{region=node.dataset.region,render()}}
  let browserTimer;
  const view={el:{hidden:true},open(value){typeof value=="string"&&(selection=value);options.refresh(),clearInterval(browserTimer),browserTimer=setInterval(()=>options.refresh(),1e4)},close(){clearInterval(browserTimer)}};
  return{view:view,update(rows,note){const now=Date.now();entries=rows.map(row=>({...row,...row.endsAt===undefined?{}:{endsAt:row.endsAt+(row.serverTime===undefined?0:now-row.serverTime)}}));status=note},
    rows:()=>entries,best:recommended,visible,groups,detail,rosterView,setOpenHandler(fn){this.requestOpen=fn},filters(full,empty){hideFull=full;hideEmpty=empty},region(value){region=value},mapTitle:mapTitle}}
const rankSteps=[{points:0,title:"Unranked"},{points:100,title:"Rookie"}];
let ownProfile={kind:"member",userId:"account-a",name:"Fixture player",rank:"Rookie",points:150};
let nativeBrowserRefreshes=0,nativeLobbyRefreshes=0;
function lobbyFactory(){const windows={opened:[],open(view,value){this.opened.push({view,value})}},servers=nativeBrowser({refresh:()=>{nativeBrowserRefreshes++}});servers.setOpenHandler(()=>windows.open("servers"));return {
  servers,windows,sync:nativeSync,me:{get:()=>ownProfile},selected:()=>catalog[0],tab(value){this.tabbed=value},
  updateServers(rows,status,pings){servers.update(rows,status,pings);listed=servers.rows()},
  bindServers(connect,refresh){joinCallback=connect,refreshCallback=refresh,refresh()},
  refreshTop10(){ranking.refresh(catalog.find(entry=>entry.id===options.currentMap())??null)}
}}
const lobby=lobbyFactory();
lobby.bindServers(id=>{joined={id,row:listed.find(row=>row.id===id)}},()=>{nativeLobbyRefreshes++});
const nativeServerUpdates={list:(rows,status,pings)=>lobby.updateServers(rows,status,pings)};
class NativeRoom {
  baseUrl='https://public.example';roomId=null;
  ticket(){return fetch('/room-ticket',{method:'POST'}).then(response=>response.json()).then(data=>data.token)}
  async list(){const response=await fetch(this.baseUrl+"/servers",{signal:AbortSignal.timeout(8e3),cache:"no-store"});if(!response.ok)throw Error("Servers unavailable");const data=await response.json();if(!Array.isArray(data.servers))throw Error("Invalid server list");return data.servers}
  async measure(id){const started=performance.now();if(!(await fetch(this.baseUrl+"/servers/"+id+"/ping",{signal:AbortSignal.timeout(5e3),cache:"no-store"})).ok)throw Error("Server unavailable");return performance.now()-started}
  async open(id){this.roomId=id;const token=await this.ticket();const url=new URL('/servers/'+id+'/ws',this.baseUrl);return new WebSocket(url,["surfd-v1",token])}
  async refreshIdentity(){return await this.ticket()}
  receive(data){if(data==="pong")return;if(typeof data!="string"||data.length>65536)throw Error("Invalid room data");const message=JSON.parse(data);this.message=message}
  disconnect(){this.watchTarget=null;this.roomId=null}
}
let connection=null,active=null;
const account={opened:0,openAccount(){account.opened++}},roomOptions={onSignIn:()=>account.openAccount()};
const social={available:true,block(){},isBlocked:()=>false},menuActions={opened:null,profile(id,name){menuActions.opened={id,name}}};
function playerMenu(_){return \`\${!_.guest&&social.available&&social.block?\`<button data-act="block">Block</button>\`:""}\`}
function playerAction(H,_){H==="profile"&&menuActions.profile(_.id,_.name)}
function leaveRoom(){connection?.disconnect(),active=null,connection=null}
const document={body:{lastElementChild:null,append(node){document.body.lastElementChild=node}},createElement:tag=>{
  const classList=new Set();
  return {tag,className:"",classList,setAttribute(name,value){this[name]=value}};
}};
function mapChangeDialog(n){const e=document.createElement("dialog");e.className="nominate-window map-change-window",document.body.append(e);return{open(){e.opened=n.state()},state(m){e.state=m},error(){},close(){e.closed=!0}}}
let activeRoom=null,soloResets=0;
function resetSolo(){soloResets++}
const gameActions={leave:()=>{activeRoom?.roomId()&&activeRoom.leave(),resetSolo()},room:()=>activeRoom?.roomView??null};
function serverMenu(e,o){if(e.hidden=!1,o){e.innerHTML=\`\${o.guest()?'<button type="button" class="btn" data-act="signin" title="Sign in to chat">Sign in to chat</button>':'<button type="button" class="btn" data-act="chat">Chat</button>'}\`}return e.innerHTML}
function serverMenuAction(u,o){u.onclick=()=>{const h=u.dataset.act;if(h==="chat"&&o.openChat(),h==="rtv"&&o.rtv(),0)return};u.onclick()}
function legacyPlayerActions(player){
  const report=document.createElement("button");
  if(report.textContent="Report",report.onclick=()=>{connection.report(player.id)},player.moderator){
    const moderate=document.createElement("button");moderate.textContent="Moderate",moderate.onclick=()=>{connection.moderate(player.id)};
    return [report,moderate];
  }
  return [report];
}
` + nativeSocialSource;

const currentRoomSource = roomSource
  .replace('disconnect(){this.watchTarget=null', 'disconnect(){this.refreshAgain=!1,this.watchTarget=null')
  .replace('command=token.replace(/^[!/]/,"").toLowerCase();if(command==="played")',
    'command=token.replace(/^[!/]/,"").toLowerCase();if(courses.onCommand?.(command,argument))return;if(command==="played")')
  .replace('function nativeCommand(text)', 'const courses={onCommand(command){if(command!=="b")return false;nativeQueries.push(command);return true}};function nativeCommand(text)')
  .replace('moderate.textContent="Moderate",moderate.onclick=()=>{connection.moderate(player.id)}',
    'moderate.textContent="Moderate",moderate.setAttribute("aria-haspopup","menu"),moderate.onclick=()=>connection.moderate(player.id)');

function roomFixture(privateRooms, source = roomSource) {
  let adapter;
  const requests = [], sockets = [], warnings = [];
  const intervals = new Map();
  let nextInterval = 0;
  const setInterval = (callback, delay) => { const id = ++nextInterval; intervals.set(id, {callback, delay}); return id; };
  const clearInterval = id => intervals.delete(id);
  let failList = false, listResponse = null, pingResponse = null;
  const fetch = async (url, options) => {
    requests.push({url, options});
    if (String(url).endsWith('/servers')) {
      if (failList) throw new Error('offline');
      if (listResponse) return listResponse;
      return {ok: true, json: async () => ({servers: [{id: 'public', mapId: 'map', online: true}]})};
    }
    if (String(url).endsWith('/ping') && pingResponse) return pingResponse;
    return {ok: true, json: async () => ({token: 'native-ticket'})};
  };
  function WebSocket(url, protocols) { sockets.push({url: String(url), protocols}); }
  const warn = console.warn;
  let instrumented;
  try {
    console.warn = (...args) => warnings.push(args);
    instrumented = instrumentGame(source);
  } finally { console.warn = warn; }
  const runtime = new Function('globalThis', 'fetch', 'WebSocket', 'setInterval', 'clearInterval', instrumented + `
    return {room:new NativeRoom(),clocks,joined:()=>joined,profile:value=>{client.profile=value},me:value=>{ownProfile=value},
      guest:()=>{client.session=null},browser:lobby.servers,serverUpdates:nativeServerUpdates,leave:room=>{connection=room;leaveRoom()},
      refreshCounts:()=>({browser:nativeBrowserRefreshes,lobby:nativeLobbyRefreshes}),
      native:{friends:friendCallbacks,profile:profileCallbacks,presence:friendPresence,accept:acceptNativeInvite,
        notes:new NativeNotifications(),friendStore,socialPanel,nativePresence,nativeInvites,nativeToasts,nativeReplies,nativeQueries,nativeJoins,
        command:nativeCommand,setRoom:id=>{nativeRoomId=id;joinedState=!!id;chatRoom=id?{roomId:id,status:"connected",playtime:true}:null},
        results:nativeResults,announceResult,client,
        finish:ticket=>{rankedTicket=ticket?{ticket:{id:ticket}}:null;return nativeFinish({},true)},
        menu:open=>{nativeMenu.hidden=!open;nativeFrame()},frame:nativeFrame,label:roomLabel},
      ui:{serverMenu,serverMenuAction,legacyPlayerActions,page:document,lobby,enter:room=>{activeRoom=room},soloResets:()=>soloResets},
      playerMenu,playerAction,menuActions,account,signOut:()=>{client.session=null;for(const listener of client.listeners)listener()}};
  `)({__SURFD_QOL__: {privateRooms, attach: value => { adapter = value; }}}, fetch, WebSocket, setInterval, clearInterval);
  return {adapter, runtime, requests, sockets, warnings, instrumented, intervals,
    failList: () => { failList = true; }, listResponse: value => { listResponse = value; }, pingResponse: value => { pingResponse = value; }};
}

function privateFixtureHooks() {
  const row = {id: 'private-fixture', name: 'Private fixture', mapId: 'map', online: true};
  const socket = {private: true};
  return {
    row, socket,
    ticket: id => id === row.id ? 'private-ticket' : null,
    measure: id => id === row.id ? 0 : null,
    roomSocket: id => id === row.id ? socket : null,
    mergeRooms: rows => [...rows, row]
  };
}

describe('optional native private room instrumentation', () => {
  test.each([false, true])('native results settle independently and late community rows still appear (official offline: %s)', async offline => {
    let fixture, finishDirectory;
    const rooms = createPrivateRooms({
      getAdapter: () => fixture?.adapter, events: new EventTarget(),
      storage: {getItem: () => null, setItem() {}},
      fetch: () => new Promise(resolve => { finishDirectory = resolve; })
    });
    try {
      fixture = roomFixture(rooms);
      fixture.runtime.browser.view.el.hidden = false;
      fixture.runtime.browser.view.open();
      const communityPending = rooms.refreshDirectory();
      if (offline) fixture.failList();
      let outcome;
      const pending = fixture.runtime.room.list().then(rows => {
        fixture.adapter.rooms.update(rows);
        outcome = {rows};
      }, error => { outcome = {error}; });
      await new Promise(resolve => setTimeout(resolve, 0));
      if (offline) expect(outcome?.error?.message).toBe('offline');
      else expect(outcome?.rows?.map(row => row.id)).toEqual(['public']);
      await pending;
      const community = {id: 'p-abcdefghjkmn', name: 'Fresh room', mapId: 'map', players: 2, capacity: 16};
      finishDirectory({ok: true, json: async () => ({rooms: [community]})});
      await communityPending;
      expect(fixture.adapter.rooms.rows().map(row => row.id)).toEqual(offline ? [community.id] : ['public', community.id]);
      expect((await fixture.runtime.room.list()).map(row => row.id)).toEqual(offline ? [community.id] : ['public', community.id]);
    } finally { rooms.destroy(); }
  });

  test('community rows arriving first survive the later official result', async () => {
    let fixture;
    const community = {id: 'p-abcdefghjkmn', name: 'Fresh room', mapId: 'map', players: 2, capacity: 16};
    const rooms = createPrivateRooms({
      getAdapter: () => fixture?.adapter, events: new EventTarget(),
      storage: {getItem: () => null, setItem() {}},
      fetch: async () => ({ok: true, json: async () => ({rooms: [community]})})
    });
    try {
      fixture = roomFixture(rooms);
      fixture.runtime.browser.view.el.hidden = false;
      fixture.runtime.browser.view.open();
      let finishOfficial;
      fixture.listResponse(new Promise(resolve => { finishOfficial = resolve; }));
      const pending = fixture.runtime.room.list();
      await rooms.refreshDirectory();
      expect(fixture.adapter.rooms.rows().map(row => row.id)).toEqual([community.id]);
      finishOfficial({ok: true, json: async () => ({servers: [{id: 'public', mapId: 'map', online: true}]})});
      fixture.adapter.rooms.update(await pending);
      expect(fixture.adapter.rooms.rows().map(row => row.id)).toEqual(['public', community.id]);
    } finally { rooms.destroy(); }
  });

  test('a late native ping result cannot overwrite a newer community directory', async () => {
    let fixture, finishPing;
    const earlier = {id: 'p-abcdefghjkmn', name: 'Earlier room', mapId: 'map', players: 2, capacity: 16};
    const current = {id: 'p-nmkjhgfedcba', name: 'Current room', mapId: 'map', players: 3, capacity: 16};
    let directory = [earlier], now = 0;
    const rooms = createPrivateRooms({
      now: () => now,
      getAdapter: () => fixture?.adapter, events: new EventTarget(),
      storage: {getItem: () => null, setItem() {}},
      fetch: async () => ({ok: true, json: async () => ({rooms: directory})})
    });
    try {
      fixture = roomFixture(rooms);
      fixture.runtime.browser.view.el.hidden = false;
      fixture.runtime.browser.view.open();
      await rooms.refreshDirectory();
      const snapshot = await fixture.runtime.room.list();
      fixture.runtime.serverUpdates.list(snapshot, 'Measuring official pings.');
      fixture.pingResponse(new Promise(resolve => { finishPing = resolve; }));
      const pending = fixture.runtime.room.measure('public').then(ping => {
        fixture.runtime.serverUpdates.list(snapshot, 'Official pings ready.', {public: ping});
      });
      directory = [current];
      now = 10000;
      await rooms.refreshDirectory();
      expect(fixture.adapter.rooms.rows().map(row => row.id)).toEqual(['public', current.id]);
      finishPing({ok: true});
      await pending;
      expect(fixture.adapter.rooms.rows().map(row => row.id)).toEqual(['public', current.id]);
      expect(fixture.adapter.rooms.status()).toBe('Official pings ready.');
    } finally { finishPing?.({ok: true}); rooms.destroy(); }
  });

  test('public tickets, refresh, ping and WebSockets keep the native flow', async () => {
    const fixture = roomFixture(privateFixtureHooks());
    await fixture.runtime.room.open('public');
    await fixture.runtime.room.refreshIdentity();
    await fixture.runtime.room.measure('public');
    expect(fixture.requests.filter(request => request.url === '/room-ticket')).toHaveLength(2);
    expect(fixture.requests.some(request => request.url.endsWith('/servers/public/ping'))).toBe(true);
    expect(fixture.sockets).toEqual([{url: 'https://public.example/servers/public/ws', protocols: ['surfd-v1', 'native-ticket']}]);
    expect(fixture.warnings).toEqual([]);
  });

  test('private room players get View profile by account id and no Block', () => {
    const {runtime} = roomFixture(privateFixtureHooks());
    expect(runtime.playerMenu({id: 'private-1', guest: false})).toBe('');
    expect(runtime.playerMenu({id: 'account-1', guest: false})).toContain('Block');
    runtime.playerAction('profile', {id: 'private-1', userId: 'account-1', name: 'Surfer'});
    expect(runtime.menuActions.opened).toEqual({id: 'account-1', name: 'Surfer'});
    runtime.playerAction('profile', {id: 'account-2', name: 'Official'});
    expect(runtime.menuActions.opened).toEqual({id: 'account-2', name: 'Official'});
  });

  test('account changes reach room listeners until they unsubscribe', () => {
    const {adapter, runtime} = roomFixture(privateFixtureHooks());
    const changes = [];
    const stop = adapter.rooms.onAccountChange(() => changes.push(adapter.rooms.guest()));
    runtime.signOut();
    stop();
    runtime.signOut();
    expect(changes).toEqual([true]);
  });

  test('the room hook never receives the site ticket', async () => {
    const calls = [], hooks = privateFixtureHooks();
    hooks.roomSocket = (...args) => { calls.push(args); return null; };
    const fixture = roomFixture(hooks);
    await fixture.runtime.room.open('public');
    expect(calls).toEqual([['public']]);
    expect(fixture.sockets[0].protocols).toEqual(['surfd-v1', 'native-ticket']);
  });

  test('private connect, identity refresh and measurement never touch site transport', async () => {
    const hooks = privateFixtureHooks();
    const fixture = roomFixture(hooks);
    expect(await fixture.runtime.room.open(hooks.row.id)).toBe(hooks.socket);
    expect(await fixture.runtime.room.refreshIdentity()).toBe('private-ticket');
    expect(await fixture.runtime.room.measure(hooks.row.id)).toBe(0);
    expect(fixture.requests).toEqual([]);
    expect(fixture.sockets).toEqual([]);
  });

  test('known private rows merge with public results and survive public list outages', async () => {
    const hooks = privateFixtureHooks();
    const fixture = roomFixture(hooks);
    expect(await fixture.runtime.room.list()).toEqual([{id: 'public', mapId: 'map', online: true}, hooks.row]);
    fixture.failList();
    expect(await fixture.runtime.room.list()).toEqual([hooks.row]);
  });

  test('the adapter joins through the game’s callback and reads identity, rank and maps from it', () => {
    const hooks = privateFixtureHooks();
    const {adapter, runtime} = roomFixture(hooks);
    adapter.rooms.update([hooks.row]);
    adapter.rooms.join(hooks.row.id);
    expect(runtime.joined()).toEqual({id: hooks.row.id, row: hooks.row});
    const appearance = {title: '', nameColor: '#123456', titleColor: null, revision: 1};
    runtime.profile({username: 'Fixture player', appearance});
    expect(adapter.rooms.displayName()).toBe('Fixture player');
    expect(adapter.rooms.appearance()).toBe(appearance);
    expect(adapter.rooms.guest()).toBe(false);
    expect(adapter.rooms.userId()).toBe('account-a');
    expect(adapter.rooms.profile()).toEqual({rank: 'Rookie', points: 150});
    expect(adapter.rooms.ranks()).toEqual([{points: 0, title: 'Unranked'}, {points: 100, title: 'Rookie'}]);
    runtime.me({kind: 'member', userId: 'account-b', rank: 'Legend', points: 30000});
    expect(adapter.rooms.profile()).toBeNull();
    runtime.me({kind: 'guest', userId: null, rank: 'Unranked', points: 0});
    expect(adapter.rooms.profile()).toBeNull();
    runtime.guest();
    expect(adapter.rooms.guest()).toBe(true);
    expect(adapter.rooms.userId()).toBeNull();
    adapter.rooms.signIn();
    expect(runtime.account.opened).toBe(1);
    expect(adapter.rooms.maps()).toEqual([{id: 'map', title: 'Fixture map'}]);
    expect(adapter.rooms.currentMap()).toBe(adapter.getSession().map);
  });

  test('the host’s room UI reuses the game’s map dialog, Leave, map change, status line and browser', () => {
    const {adapter, runtime, warnings} = roomFixture(privateFixtureHooks());
    expect(warnings).toEqual([]);
    const picker = adapter.rooms.mapPicker({state: () => ({mapId: null, epoch: 1})});
    expect(picker.dialog).toBe(runtime.ui.page.body.lastElementChild);
    expect(picker.dialog.className).toBe('nominate-window map-change-window');
    picker.open();
    expect(picker.dialog.opened).toEqual({mapId: null, epoch: 1});
    const calls = [];
    runtime.ui.enter({roomId: () => 'p-aaaaaaaaaaaa', leave: () => calls.push('leave'), roomView: {changeMap: () => calls.push('change')}});
    adapter.rooms.changeMap();
    adapter.rooms.leaveRoom();
    expect(calls).toEqual(['change', 'leave']);
    expect(runtime.ui.soloResets()).toBe(1);
    adapter.rooms.openBrowser();
    expect(runtime.ui.lobby.tabbed).toBe('servers');
    runtime.browser.update([{id: 'eu', endsAt: 1000, serverTime: Date.now()}], 'Ready');
    adapter.rooms.setStatus('This private room has closed.');
    expect(adapter.rooms.status()).toBe('This private room has closed.');
    expect(adapter.rooms.rows().map(row => row.id)).toEqual(['eu']);
  });

  test('only the host in its own room gets Your room in the room menu', () => {
    const hooks = privateFixtureHooks(), opened = [];
    let own = false;
    hooks.ownRoom = () => own;
    hooks.openRoom = () => opened.push('room');
    const {runtime} = roomFixture(hooks);
    const menu = {}, room = {guest: () => false, openChat: () => opened.push('chat')};
    expect(runtime.ui.serverMenu(menu, room)).not.toContain('qol-room');
    own = true;
    expect(runtime.ui.serverMenu(menu, room)).toStartWith('<button type="button" class="btn" data-act="qol-room">Your room</button><button type="button" class="btn" data-act="chat">');
    runtime.ui.serverMenuAction({dataset: {act: 'qol-room'}}, room);
    runtime.ui.serverMenuAction({dataset: {act: 'chat'}}, room);
    expect(opened).toEqual(['room', 'chat']);
    expect(roomFixture(undefined).runtime.ui.serverMenu({}, room)).not.toContain('qol-room');
  });

  test('a missing room UI hook warns on its own and leaves the others', () => {
    const source = roomSource.replace('className="nominate-window map-change-window"', () => 'className="map-change-window"');
    const {adapter, warnings} = roomFixture(privateFixtureHooks(), source);
    expect(warnings.map(args => args[0])).toEqual(['[Surfd QoL] Room map choice unavailable:']);
    expect(adapter.rooms.mapPicker).toBeUndefined();
    expect(adapter.rooms.leaveRoom).toBeFunction();
    expect(adapter.rooms.join).toBeFunction();
  });

  test('absent runtime hooks leave all native behavior available', async () => {
    const fixture = roomFixture(undefined);
    await fixture.runtime.room.open('public');
    expect(fixture.sockets).toHaveLength(1);
    expect(await fixture.runtime.room.list()).toEqual([{id: 'public', mapId: 'map', online: true}]);
    fixture.failList();
    await expect(fixture.runtime.room.list()).rejects.toThrow('offline');
  });

  test('an unrecognised optional hook warns and leaves the entire room transport unchanged', async () => {
    const source = roomSource.replace('cache:\"no-store\"', 'cache:\"reload\"');
    const fixture = roomFixture(privateFixtureHooks(), source);
    expect(fixture.adapter.rooms).toBeUndefined();
    expect(fixture.warnings).toHaveLength(1);
    expect(fixture.warnings[0][0]).toContain('Private rooms unavailable');
    await fixture.runtime.room.open('public');
    expect(fixture.requests[0].url).toBe('/room-ticket');
    expect(fixture.sockets).toHaveLength(1);
  });

  test('untimed private rows and room state show no time limit while public countdowns stay native', () => {
    const {runtime} = roomFixture(privateFixtureHooks());
    expect(runtime.clocks({endsAt: 0, untimed: true})).toEqual(Array(4).fill('No time limit'));
    expect(runtime.clocks({endsAt: 0})).toEqual(Array(4).fill('Changing map…'));
    for (const text of runtime.clocks({endsAt: Date.now() + 30000, untimed: false})) expect(text).toMatch(/^\d+s left$/);
  });

  test('instrumenting an instrumented bundle does not duplicate transport hooks', () => {
    const fixture = roomFixture(privateFixtureHooks());
    expect(instrumentGame(fixture.instrumented)).toBe(fixture.instrumented);
  });

  test('a bundle patched by an older adapter version is rejected', () => {
    expect(isCurrentInstrumented(instrumentReplayFixture(nativeSource))).toBe(true);
    expect(() => instrumentGame(nativeSource + '\n/* surfd-qol-adapter-v6: stale */')).toThrow('Stale');
  });

  test('community Join uses the selected room name while official labels and join states stay native', () => {
    const {runtime} = roomFixture(privateFixtureHooks());
    const row = {id: 'p-aaaaaaaaaaaa', name: "Friends' & family", players: 2, capacity: 16};
    expect(runtime.browser.detail(row).textContent).toBe("Join Friends' & family");
    expect(runtime.browser.detail({...row, id: 'eu', name: 'Surfd EU'}).textContent).toBe('Join EU');
    expect(runtime.browser.detail(row, row.id).textContent).toBe('Connecting…');
    expect(runtime.browser.detail({...row, players: 16}).textContent).toBe('Server full');
    expect(runtime.browser.detail({...row, preview: true}).textContent).toBe('Preview only');
  });

  test('community roster reads only names and guest identity, not host rank or friend claims', () => {
    const {runtime} = roomFixture(privateFixtureHooks());
    const names = ['<Surfer & "one">', 'Friend'];
    const roster = names.map((name, index) => {
      const player = {name, guest: index === 1};
      for (const field of ['points', 'rank', 'spectating']) Object.defineProperty(player, field, {get() { throw new Error('Read untrusted ' + field); }});
      return player;
    });
    const {body, table, empty} = runtime.browser.rosterView({id: 'p-aaaaaaaaaaaa', players: 5, roster});
    expect(body.innerHTML).toContain('&lt;Surfer &amp; &quot;one&quot;&gt;');
    expect(body.innerHTML.indexOf('Surfer')).toBeLessThan(body.innerHTML.indexOf('Friend'));
    expect(body.innerHTML).toContain('rank-guest">Guest');
    expect(body.innerHTML).not.toContain('friend-tag');
    expect(body.innerHTML).not.toContain('<button');
    expect(body.innerHTML).toContain('+3 more');
    expect(table.hidden).toBe(false);
    expect(empty.hidden).toBe(true);
    runtime.browser.rosterView({id: 'p-aaaaaaaaaaaa', players: 0});
    expect(body.innerHTML).toBe('');
    expect(table.hidden).toBe(true);
    expect(empty.hidden).toBe(false);
  });

  test('only non-guest UUIDs make community profile buttons and navigation uses that exact ID', () => {
    const {runtime} = roomFixture(privateFixtureHooks());
    const userId = 'ABCDEF01-2345-6789-abcd-0123456789ab';
    const roster = [
      {name: 'Friend', guest: false, userId},
      {name: 'Guest', guest: true, userId},
      {name: 'Anonymous', guest: false},
      {name: 'Bad ID', guest: false, userId: 'private-1'},
      {name: 'Injection', guest: false, userId: userId + '" onclick="bad'},
      {name: 'Unknown guest flag', userId}
    ];
    const {body} = runtime.browser.rosterView({id: 'p-aaaaaaaaaaaa', players: roster.length, roster});
    const buttons = [...body.innerHTML.matchAll(/<button[^>]*data-qol-user="([^"]+)" data-qol-name="([^"]+)"[^>]*>/g)];
    expect(buttons.map(match => [match[1], match[2]])).toEqual([[userId, 'Friend']]);
    body.onclick({target: {closest: () => null}});
    expect(runtime.ui.lobby.windows.opened).toEqual([]);
    const button = {dataset: {qolUser: buttons[0][1], qolName: buttons[0][2]}};
    body.onclick({target: {closest: () => button}});
    expect(runtime.ui.lobby.windows.opened).toEqual([{view: 'profile', value: {userId, name: 'Friend'}}]);
    runtime.browser.rosterView({id: 'eu', players: 0, roster: []});
    expect(body.onclick).toBeNull();
  });

  test('official roster keeps native rank, points, guest display, friend ordering and no new profile action', () => {
    const {runtime} = roomFixture(privateFixtureHooks());
    const {body} = runtime.browser.rosterView({id: 'eu', players: 3, roster: [
      {name: 'Leader', guest: false, rank: 'Champion', points: 900, spectating: true},
      {name: 'Friend', guest: false, rank: 'Surfer', points: 100},
      {name: 'Visitor', guest: true, points: 0}
    ]});
    expect(body.innerHTML.indexOf('Friend')).toBeLessThan(body.innerHTML.indexOf('Leader'));
    expect(body.innerHTML).toContain('friend-tag');
    expect(body.innerHTML).toContain('Champion');
    expect(body.innerHTML).toContain('>900</td>');
    expect(body.innerHTML).toContain('spectating');
    expect(body.innerHTML).toContain('rank-guest">Guest');
    expect(body.onclick).toBeNull();
  });

  test('community never wins official recommendation', () => {
    const {adapter, runtime} = roomFixture(privateFixtureHooks());
    adapter.rooms.update([
      {id:'p-aaaaaaaaaaaa',region:'Public',players:300,capacity:1000,online:true,ping:1},
      {id:'eu',region:'Europe',players:2,capacity:64,online:true,ping:90},
      {id:'p-bbbbbbbbbbbb',region:'Private',players:0,online:true}
    ]);
    expect(runtime.browser.best().id).toBe('eu');
    runtime.browser.filters(true,true);
    expect(runtime.browser.visible().map(row=>row.id)).toEqual(['eu','p-aaaaaaaaaaaa']);
    expect(runtime.browser.groups().map(([region])=>region)).toEqual(['Europe','Community']);
    runtime.browser.region('Community');
    expect(runtime.browser.visible().map(row=>row.id)).toEqual(['p-aaaaaaaaaaaa']);
    runtime.browser.filters(true,false);
    expect(runtime.browser.visible().map(row=>row.id)).toEqual(['p-aaaaaaaaaaaa','p-bbbbbbbbbbbb']);
  });

  test('community rows with the room capacity keep their place in Play now, Hide full and the order', () => {
    const {adapter, runtime} = roomFixture(privateFixtureHooks());
    adapter.rooms.update([
      {id:'p-aaaaaaaaaaaa',region:'Public',players:256,capacity:256,online:true,ping:1},
      {id:'eu',region:'Europe',players:64,capacity:64,online:true,ping:90},
      {id:'na',region:'North America',players:3,capacity:64,online:true,ping:120},
      {id:'p-bbbbbbbbbbbb',region:'Private',players:2,capacity:256,online:true,ping:2}
    ]);
    expect(runtime.browser.best().id).toBe('na');
    expect(runtime.browser.visible().map(row=>row.id)).toEqual(['eu','na','p-aaaaaaaaaaaa','p-bbbbbbbbbbbb']);
    runtime.browser.filters(true,false);
    expect(runtime.browser.visible().map(row=>row.id)).toEqual(['na','p-aaaaaaaaaaaa','p-bbbbbbbbbbbb']);
    expect(runtime.browser.groups().map(([region])=>region)).toEqual(['North America','Community']);
  });

  test('identifiers containing $ survive instrumentation', () => {
    const source = roomSource.replaceAll(/(?<!\.)\bstatus\b/g, () => 's$1')
      .replace('receive(data){if(data==="pong")return;if(typeof data!="string"||data.length>65536)throw Error("Invalid room data");const message=JSON.parse(data);this.message=message}',
        () => 'receive(d$1){if(d$1==="pong")return;if(typeof d$1!="string"||d$1.length>65536)throw Error("Invalid room data");const m$$=JSON.parse(d$1);this.message=m$$}');
    const {adapter, runtime, warnings} = roomFixture(privateFixtureHooks(), source);
    expect(warnings).toEqual([]);
    runtime.browser.update([], 'Offline; try again.');
    expect(adapter.rooms.status()).toBe('Offline; try again.');
    runtime.room.roomId = 'p-aaaaaaaaaaaa';
    runtime.room.receive(JSON.stringify({type: 'roster', players: []}));
    expect(runtime.room.message).toEqual({type: 'roster', players: []});
  });

  test('row updates preserve clocks and status', () => {
    const {adapter,runtime} = roomFixture(privateFixtureHooks());
    runtime.browser.update([{id:'eu',endsAt:1000,serverTime:Date.now()-5000}], 'Offline; try again.');
    const end = adapter.rooms.rows()[0].endsAt;
    adapter.rooms.update(adapter.rooms.rows());
    adapter.rooms.update(adapter.rooms.rows());
    expect(adapter.rooms.rows()[0].endsAt).toBe(end);
    expect(adapter.rooms.status()).toBe('Offline; try again.');
    expect(adapter.rooms.rows()[0].serverTime).toBeUndefined();
    expect(adapter.rooms.browserOpen()).toBe(false);
    runtime.browser.view.el.hidden=false;
    expect(adapter.rooms.browserOpen()).toBe(true);
    adapter.rooms.select('p-aaaaaaaaaaaa');
    expect(adapter.rooms.selected()).toBe('p-aaaaaaaaaaaa');
  });

  test.each([['previous', roomSource], ['current', currentRoomSource]])('%s room transport assembles large rosters and drops fragments on disconnect', (_, source) => {
    const {runtime} = roomFixture(privateFixtureHooks(), source);
    const room=runtime.room;
    room.roomId='p-aaaaaaaaaaaa';
    const message={type:'roster',players:Array.from({length:2000},(_,slot)=>({slot,name:'Surfer '+slot,connectionId:'connection-'+slot}))};
    const json=JSON.stringify(message);
    expect(json.length).toBeGreaterThan(65536);
    for(let index=0;index<json.length;index+=8000)room.receive(JSON.stringify({type:'room-chunk',data:json.slice(index,index+8000),final:index+8000>=json.length}));
    expect(room.message).toEqual(message);
    expect(()=>room.receive(json)).toThrow('Invalid room data');
    room.receive(JSON.stringify({type:'room-chunk',data:'unfinished',final:false}));
    // Disconnecting drops the unfinished fragments, so they cannot block a later message.
    room.disconnect();
    room.roomId='p-aaaaaaaaaaaa';
    room.receive(JSON.stringify({type:'roster',players:[]}));
    expect(room.message).toEqual({type:'roster',players:[]});
  });

  test('endless non-final chunks are bounded and a rejected stream releases its fragments', () => {
    const {runtime} = roomFixture(privateFixtureHooks());
    const room = runtime.room;
    room.roomId = 'p-aaaaaaaaaaaa';
    const fragment = JSON.stringify({type: 'room-chunk', data: '', final: false});
    for (let index = 0; index < ROOM_CHUNKS; index++) room.receive(fragment);
    expect(() => room.receive(fragment)).toThrow('Invalid room chunk');
    expect(room.message).toBeUndefined();
    room.receive(JSON.stringify({type: 'room-chunk', data: '{"type":"roster","players":[]}', final: true}));
    expect(room.message).toEqual({type: 'roster', players: []});
  });

  test('the chunk limits match the room protocol’s', () => {
    expect(ROOM_MESSAGE_CHARS).toBe(MAX_ROOM_MESSAGE_CHARS);
    expect(ROOM_CHUNKS).toBe(MAX_ROOM_CHUNKS);
  });

  test('chunk bytes are bounded independently of frame count', () => {
    const {runtime} = roomFixture(privateFixtureHooks());
    const room = runtime.room;
    room.roomId = 'p-aaaaaaaaaaaa';
    const fragment = JSON.stringify({type: 'room-chunk', data: 'x'.repeat(65000), final: false});
    expect(fragment.length).toBeLessThan(65536);
    for (let index = 0; index < Math.floor(ROOM_MESSAGE_CHARS / 65000); index++) room.receive(fragment);
    expect(() => room.receive(fragment)).toThrow('Invalid room chunk');
    room.receive(JSON.stringify({type: 'roster', players: []}));
    expect(room.message).toEqual({type: 'roster', players: []});
  });

  test('invalid, nested and interrupted chunks cannot contaminate a later message', () => {
    const {runtime} = roomFixture(privateFixtureHooks());
    const room = runtime.room;
    room.roomId = 'p-aaaaaaaaaaaa';
    const unfinished = JSON.stringify({type: 'room-chunk', data: '{"type":', final: false});
    const complete = JSON.stringify({type: 'roster', players: []});
    for (const invalid of [
      {type: 'room-chunk', data: 1, final: false},
      {type: 'room-chunk', data: '', final: null},
      {type: 'roster', players: []},
    ]) {
      room.receive(unfinished);
      expect(() => room.receive(JSON.stringify(invalid))).toThrow('Invalid room chunk');
      room.receive(complete);
      expect(room.message).toEqual({type: 'roster', players: []});
    }
    expect(() => room.receive(JSON.stringify({type: 'room-chunk', data: unfinished, final: true}))).toThrow('Invalid room chunk');
    room.receive(complete);
    expect(room.message).toEqual({type: 'roster', players: []});
  });

  test('late optional mismatches roll back every room hook without disabling other QoL', async () => {
    for (const [before, after] of [
      ['disconnect(){this.watchTarget=null', 'disconnect(){this.other=null;this.watchTarget=null'],
      ['if(data==="pong")', 'if("pong"===data)'],
      ['data.length>65536', 'data.length>65535'],
    ]) {
      const left = [];
      const fixture = roomFixture({...privateFixtureHooks(), leave: id => left.push(id)}, roomSource.replace(before, after));
      expect(fixture.adapter.rooms).toBeUndefined();
      expect(fixture.warnings).toHaveLength(1);
      expect(fixture.adapter.getSession()).toBeInstanceOf(fixture.adapter.Session);
      expect(fixture.adapter.practice.destination().mapId).toBe('map');
      const token = fixture.adapter.replay.reserve();
      expect(fixture.adapter.replay.isCurrent(token)).toBe(true);
      await fixture.runtime.room.open('public');
      await fixture.runtime.room.measure('public');
      expect(fixture.requests.some(request => request.url === '/room-ticket')).toBe(true);
      expect(fixture.requests.some(request => request.url.endsWith('/servers/public/ping'))).toBe(true);
      fixture.runtime.leave(fixture.runtime.room);
      expect(left).toEqual([]);
    }
  });

  test('official refreshes and the native ten-second browser interval never refresh community rooms', async () => {
    const refreshes = [], hooks = privateFixtureHooks();
    hooks.row.id = 'p-aaaaaaaaaaaa';
    hooks.refreshDirectory = options => refreshes.push(options);
    const fixture = roomFixture(hooks);
    expect(await fixture.runtime.room.measure(hooks.row.id)).toBe(0);
    expect(fixture.requests).toEqual([]);
    const initial = fixture.runtime.refreshCounts();
    fixture.adapter.rooms.refresh();
    expect(fixture.runtime.refreshCounts().lobby).toBe(initial.lobby + 1);
    fixture.runtime.browser.view.el.hidden = false;
    fixture.runtime.browser.view.open(hooks.row.id);
    expect(fixture.runtime.refreshCounts().browser).toBe(initial.browser + 1);
    const [interval] = fixture.intervals.values();
    expect(interval.delay).toBe(10000);
    interval.callback(); interval.callback();
    expect(fixture.runtime.refreshCounts().browser).toBe(initial.browser + 3);
    await fixture.runtime.room.list();
    expect(fixture.requests.some(request => request.url.endsWith('/servers'))).toBe(true);
    expect(refreshes).toEqual([]);
    fixture.runtime.browser.view.close();
    expect(fixture.intervals.size).toBe(0);
  });

  test('an unknown community ping remains unknown without a native fallback request', async () => {
    const hooks = privateFixtureHooks();
    hooks.measure = () => Promise.resolve(null);
    const fixture = roomFixture(hooks);
    expect(await fixture.runtime.room.measure('p-aaaaaaaaaaaa')).toBeNull();
    expect(fixture.requests).toEqual([]);
  });

  test('an official socket retains the native raw message limit', () => {
    const {runtime} = roomFixture(privateFixtureHooks());
    runtime.room.roomId = 'eu';
    const message = JSON.stringify({type: 'roster', players: [], padding: ' '.repeat(65536)});
    expect(() => runtime.room.receive(message)).toThrow('Invalid room data');
  });

  test('explicit leave notifies runtime', () => {
    const left=[],hooks={...privateFixtureHooks(),leave:id=>left.push(id)};
    const {runtime}=roomFixture(hooks);
    runtime.room.roomId='p-aaaaaaaaaaaa';
    runtime.leave(runtime.room);
    expect(left).toEqual(['p-aaaaaaaaaaaa']);
    expect(runtime.room.roomId).toBeNull();
  });
});

describe('native community behavior integration', () => {
  const communityId = 'p-aaaaaaaaaaaa';
  const publicId = 'p-bbbbbbbbbbbb';
  const rows = [
    {id: communityId, name: "Secret's room", visibility: 'private', mapId: 'map', mapTitle: 'Fixture map'},
    {id: publicId, name: "Public's room", visibility: 'public', mapId: 'map', mapTitle: 'Public map'},
    {id: 'eu', name: 'Surfd EU', mapId: 'map', mapTitle: 'Official map'}
  ];
  const socialHooks = extra => ({
    ...privateFixtureHooks(), menuVisibility() {}, refreshDirectory() {},
    roomInfo: id => rows.find(row => row.id === id) ?? null,
    ...extra
  });

  test('friend, profile and accepted invite joins route community IDs without official requests', async () => {
    const joins = [], fixture = roomFixture(socialHooks({join: id => { joins.push(id); }}));
    const native = fixture.runtime.native;
    await native.friends.join(communityId);
    await native.profile.join(publicId);
    native.accept({roomId: communityId});
    expect(joins).toEqual([communityId, publicId, communityId]);
    expect(fixture.requests).toEqual([]);
    expect(native.nativeJoins).toEqual([]);
    await native.friends.join('eu');
    expect(native.nativeJoins).toEqual(['eu']);
    expect(fixture.requests.map(request => request.url)).toEqual(['/friend-ticket/eu']);
    expect(fixture.warnings).toEqual([]);
  });

  test('failed community joins report once per native action without escaping accepted invites', async () => {
    const closed = 'This private room has closed.';
    for (const join of [() => Promise.reject(new Error(closed)), () => { throw new Error(closed); }]) {
      const fixture = roomFixture(socialHooks({join})), native = fixture.runtime.native;
      await native.friends.join(communityId);
      await native.profile.join(communityId);
      native.accept({roomId: communityId});
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(native.nativeToasts).toEqual([closed, closed, closed]);
      expect(fixture.requests).toEqual([]);
      expect(native.nativeJoins).toEqual([]);
    }
  });

  test('missing runtime never falls back to official friend tickets for community IDs', () => {
    const fixture = roomFixture(undefined);
    fixture.runtime.native.friends.join(communityId);
    fixture.runtime.native.profile.join(communityId);
    fixture.runtime.native.accept({roomId: communityId});
    expect(fixture.requests).toEqual([]);
  });

  test('native friend and profile status never displays private codes or private room names', () => {
    const fixture = roomFixture(socialHooks());
    fixture.runtime.browser.update(rows, 'Ready');
    const native = fixture.runtime.native;
    native.friendStore.entries = rows.map(row => ({userId: row.id, presence: {kind: 'server', roomId: row.id}}));
    expect(native.friends.roomName(communityId)).toBe('Private room');
    expect(native.friends.roomMap(communityId)).toBe('Fixture map');
    expect(native.presence(communityId)).toBe('Playing on Private room · Fixture map');
    expect(native.label(communityId)).toBe('Private room');
    expect(native.notes.noteOf({kind: 'invite', roomId: communityId}).text).toBe('invited you to Private room.');
    expect(native.friends.roomName(publicId)).toBe("Public's room");
    expect(native.presence(publicId)).toBe("Playing on Public's room · Public map");
    expect(native.friends.roomName('eu')).toBe('Surfd EU');
    expect(native.presence('eu')).toBe('Playing on Surfd EU');
    expect(native.friends.roomName('p-cccccccccccc')).toBe('Private room');
    expect(native.friends.roomMap('p-cccccccccccc')).toBe('connecting');
  });

  test('community invite handler waits for acknowledgement and keeps private codes out of its passive link', async () => {
    const {runtime} = roomFixture(socialHooks()), native = runtime.native;
    const friend = {userId: 'friend', name: 'Friend', presence: {kind: 'menu'}};
    let acknowledge;
    native.friendStore.inner.answer = () => new Promise(resolve => { acknowledge = resolve; });
    native.setRoom(communityId);
    expect(native.socialPanel.buttons(friend)).toEqual({join: false, invite: true, invited: false});
    expect(native.socialPanel.footer()).not.toContain(communityId);
    expect(native.nativeInvites).toEqual([]);
    const pending = native.socialPanel.click('invite', friend);
    expect(native.nativeInvites).toEqual([{userId: 'friend', roomId: communityId}]);
    expect(native.socialPanel.buttons(friend).invited).toBe(false);
    expect(native.nativeToasts).toEqual([]);
    acknowledge({ok: true});
    await pending;
    expect(native.socialPanel.buttons(friend).invited).toBe(true);
    expect(native.nativeToasts).toHaveLength(1);
    native.setRoom(publicId);
    expect(native.socialPanel.footer()).toContain(publicId);
  });

  test('rejected and unacknowledged community invites remain retryable without success feedback', async () => {
    for (const answer of [() => Promise.reject(new Error('Unsupported room')), () => Promise.resolve(undefined), () => Promise.resolve({ok: false})]) {
      const {runtime} = roomFixture(socialHooks()), native = runtime.native;
      const friend = {userId: 'friend', name: 'Friend', presence: {kind: 'menu'}};
      native.friendStore.inner.answer = answer;
      native.setRoom(communityId);
      await native.socialPanel.click('invite', friend);
      expect(native.socialPanel.buttons(friend)).toMatchObject({invite: true, invited: false});
      expect(native.nativeToasts).toHaveLength(1);
      expect(native.socialPanel.renders()).toBe(0);
      native.friendStore.inner.answer = () => Promise.resolve({ok: true});
      await native.socialPanel.click('invite', friend);
      expect(native.socialPanel.buttons(friend).invited).toBe(true);
      expect(native.nativeInvites).toHaveLength(2);
    }
  });

  test('a throwing native invitation implementation is contained by the community action', async () => {
    const {runtime} = roomFixture(socialHooks()), native = runtime.native;
    native.friendStore.invite = () => { throw new Error('Sign in again'); };
    native.setRoom(communityId);
    const friend = {userId: 'friend', name: 'Friend', presence: {kind: 'menu'}};
    await native.socialPanel.click('invite', friend);
    expect(native.socialPanel.buttons(friend).invited).toBe(false);
    expect(native.nativeToasts).toEqual(['Sign in again']);
  });

  test('official invitations keep native immediate feedback and passive links', () => {
    const {runtime} = roomFixture(socialHooks()), native = runtime.native;
    const friend = {userId: 'friend', name: 'Friend', presence: {kind: 'menu'}};
    native.setRoom('eu');
    native.socialPanel.click('invite', friend);
    expect(native.nativeInvites).toEqual([{userId: 'friend', roomId: 'eu'}]);
    expect(native.socialPanel.buttons(friend).invited).toBe(true);
    expect(native.socialPanel.footer()).toContain('surfd.net/?join=eu');
    expect(native.nativeToasts).toEqual(['Invited Friend']);
  });

  test('native Join gates consume server presence and compare real room ids, not duplicate titles', async () => {
    const joined = [], {runtime} = roomFixture(socialHooks({join: id => joined.push(id)})), native = runtime.native;
    const friend = {userId: 'friend', name: 'Friend', presence: {kind: 'server', roomId: communityId}};
    native.friendStore.entries = [friend];
    runtime.browser.update([{id: 'eu', name: 'Duplicate title'}, ...rows], 'Ready');
    native.setRoom(communityId);
    expect(native.socialPanel.buttons(friend)).toMatchObject({join: false, invite: false});
    expect(native.profile.roomOf(friend.userId)).toBeNull();
    native.setRoom(publicId);
    expect(native.socialPanel.buttons(friend).join).toBe(true);
    expect(native.profile.roomOf(friend.userId)).toBe(communityId);
    await native.socialPanel.join(friend);
    await native.profile.join(native.profile.roomOf(friend.userId));
    expect(joined).toEqual([communityId, communityId]);
    friend.presence = {kind: 'menu'};
    expect(native.socialPanel.buttons(friend).join).toBe(false);
    expect(native.profile.roomOf(friend.userId)).toBeNull();
  });

  test('missing runtime reports community join unavailability rather than silently swallowing the action', async () => {
    const {runtime} = roomFixture(undefined);
    await runtime.native.friends.join(communityId);
    expect(runtime.native.nativeToasts).toHaveLength(1);
    expect(runtime.native.nativeJoins).toEqual([]);
  });

  test('community errors use the native lobby closure instead of nonexistent global toast bindings', async () => {
    const changed = roomSource
      .replace('const friendWindows={close(){}},nativeOptions=', 'const friendWindows={close(){}};function scopedCallbacks(){const nativeOptions=')
      .replace('function acceptNativeInvite(note)', 'return {friendCallbacks,profileCallbacks,friendPresence,socialPanel};}const {friendCallbacks,profileCallbacks,friendPresence,socialPanel}=scopedCallbacks();function acceptNativeInvite(note)')
      .replace('const map=nativeOptions.currentMap();', 'const map="map";');
    const {runtime} = roomFixture(socialHooks({join: () => { throw new Error('Room closed'); }}), changed), native = runtime.native;
    await native.friends.join(communityId);
    await native.profile.join(publicId);
    expect(native.nativeToasts).toEqual(['Room closed', 'Room closed']);
    native.setRoom(communityId);
    native.friendStore.inner.answer = () => Promise.resolve({ok: true});
    const friend = {userId: 'friend', name: 'Friend', presence: {kind: 'menu'}};
    await native.socialPanel.click('invite', friend);
    expect(native.socialPanel.buttons(friend).invited).toBe(true);
  });

  test('an unsupported invite signature leaves the complete friend hook native', () => {
    const changed = roomSource.replace('invite(userId,roomId){this.inner.invite(userId,roomId)}', 'invite(userId,roomId){return this.inner.invite(userId,roomId)}');
    const joins = [], fixture = roomFixture(socialHooks({join: id => joins.push(id)}), changed);
    fixture.runtime.native.friends.join(communityId);
    fixture.runtime.native.profile.join(publicId);
    expect(joins).toEqual([]);
    expect(fixture.runtime.native.nativeJoins).toEqual([communityId, publicId]);
    expect(fixture.warnings.some(warning => warning[0] === '[Surfd QoL] Native community friends unavailable:')).toBe(true);
    expect(fixture.adapter.rooms).toBeDefined();
  });

  test('menu transitions notify once and the adapter reports actual visibility', async () => {
    const transitions = [], refreshes = [];
    const fixture = roomFixture(socialHooks({
      menuVisibility: open => transitions.push(open),
      refreshDirectory: options => refreshes.push(options)
    }));
    expect(fixture.adapter.rooms.menuOpen()).toBe(true);
    expect(fixture.adapter.rooms.browserOpen()).toBe(false);
    await fixture.runtime.room.list();
    expect(refreshes).toEqual([]);
    fixture.runtime.native.frame();
    fixture.runtime.native.frame();
    fixture.runtime.native.menu(false);
    fixture.runtime.native.frame();
    expect(fixture.adapter.rooms.menuOpen()).toBe(false);
    fixture.runtime.native.setRoom(communityId);
    fixture.runtime.native.frame();
    expect(transitions).toEqual([true, false]);
    fixture.runtime.native.menu(true);
    expect(transitions).toEqual([true, false, true]);
  });

  test('browser visibility follows native open and post-close visibility without observers', async () => {
    const visibility = [], fixture = roomFixture(socialHooks({browserVisibility: open => visibility.push(open)}));
    const view = fixture.runtime.browser.view;
    view.el.hidden = false;
    view.open();
    expect(visibility).toEqual([true]);
    view.close();
    view.el.hidden = true;
    expect(visibility).toEqual([true]);
    await Promise.resolve();
    expect(visibility).toEqual([true, false]);
    view.el.hidden = false;
    view.open();
    view.close();
    view.el.hidden = true;
    view.el.hidden = false;
    view.open();
    await Promise.resolve();
    expect(visibility.at(-1)).toBe(true);
  });

  test.each([['previous', roomSource], ['current', currentRoomSource]])('%s command handler keeps community replies local and passes other commands through', (build, source) => {
    const commands = [], fixture = roomFixture(socialHooks({
      commandReply: (command, id) => { commands.push({command, id}); return command === '/help' ? 'Community help' : null; }
    }), source);
    const native = fixture.runtime.native;
    native.setRoom(communityId);
    native.command('/help');
    native.command('/vote');
    native.command('/played');
    expect(native.nativeReplies).toEqual(['Community help', 'Use /vote followed by one of the displayed numbers.']);
    expect(native.nativeQueries).toEqual(['played']);
    expect(commands).toEqual(['/help', '/vote', '/played'].map(command => ({command, id: communityId})));
    native.setRoom('eu');
    native.command('/help');
    native.setRoom(null);
    native.command('/help');
    expect(commands).toHaveLength(3);
    expect(native.nativeReplies.slice(-2)).toEqual(['Official help', 'Official help']);
    if (build === 'current') {
      native.setRoom(communityId);
      native.command('/b');
      expect(native.nativeQueries).toEqual(['played', 'b']);
    }
  });

  test('current scoreboard actions retain their labels and can be hidden in community rooms', () => {
    const {runtime} = roomFixture(privateFixtureHooks(), currentRoomSource);
    const [report, moderate] = runtime.ui.legacyPlayerActions({moderator: true});
    expect([report.textContent, moderate.textContent]).toEqual(['Report', 'Moderate']);
    expect(report.classList.has('qol-room-report')).toBe(true);
    expect(moderate.classList.has('qol-room-moderate')).toBe(true);
    expect(moderate['aria-haspopup']).toBe('menu');
  });

  test('community room records and unverified completions get room wording; site results keep native wording', () => {
    const {runtime} = roomFixture(socialHooks()), native = runtime.native;
    const result = {mapTitle: 'Fixture map', timeUs: 1000000, name: 'Surfer', rank: 'Guest',
      record: true, roomRecord: true, personalBest: true, previousBestUs: null, verified: false};
    native.setRoom(communityId);
    native.announceResult(result);
    expect(native.results.at(-1)).toEqual({text: 'Fixture map in 1000000. New room record!',
      type: 'result', name: 'Surfer', rank: 'Guest'});
    native.announceResult({...result, record: false});
    expect(native.results.at(-1).text).toBe('Fixture map in 1000000. First completion.');
    native.announceResult({...result, record: false, previousBestUs: 1200000});
    expect(native.results.at(-1).text).toBe('Fixture map in 1000000. Personal best, 200000 faster.');
    const site = {...result, roomRecord: undefined, verified: undefined};
    native.announceResult(site);
    expect(native.results.at(-1).text).toBe('Fixture map in 1000000. New Surfd record!');
    native.announceResult({...site, record: false});
    expect(native.results.at(-1).text).toBe('Fixture map in 1000000. First verified completion.');
    native.announceResult({...result, roomRecord: false, verified: true});
    expect(native.results.at(-1).text).toBe('Fixture map in 1000000. New Surfd record!');
    native.setRoom('eu');
    native.announceResult(result);
    expect(native.results.at(-1).text).toBe('Fixture map in 1000000. New Surfd record!');
    native.announceResult({...result, record: false});
    expect(native.results.at(-1).text).toBe('Fixture map in 1000000. First verified completion.');
  });

  test('the game reports each finish\u2019s verification attempt, or none, as it handles the finish', () => {
    const reports = [], {runtime} = roomFixture(socialHooks({finishQueued: id => reports.push(id)}));
    expect(runtime.native.finish('attempt-1')).toBe('Replay queued for verification.');
    expect(runtime.native.finish(null)).toBe('Saved locally only.');
    expect(reports).toEqual(['attempt-1', null]);
  });

  test('verdict watching reports every site answer by attempt id and restores the client when stopped', async () => {
    const {adapter, runtime} = roomFixture(socialHooks()), client = runtime.native.client;
    const prototype = {submission: client.submission};
    expect(adapter.rooms.boardId('map')).toBeNull();
    expect(adapter.rooms.boardId('archived-map')).toBe('new-board');
    client.answers.set('a', {status: 'verified', result: {id: 'r'}});
    const seen = [], stop = adapter.rooms.onVerdict((id, answer) => seen.push([id, answer?.status]));
    expect(await client.submit('a', null)).toEqual({status: 'verified', result: {id: 'r'}});
    await client.submission('b');
    await Promise.resolve();
    expect(seen).toEqual([['a', 'verified'], ['b', undefined]]);
    expect(client.calls).toEqual([['submit', 'a', null], ['submission', 'b']]);
    stop();
    expect(client.submission).toBe(prototype.submission);
    await client.submission('a');
    await Promise.resolve();
    expect(seen).toHaveLength(2);
  });

  // The bonus update names bonus records, lets the game handle course commands
  // first, and refreshes the menu's top ten for the current course.
  test('community rooms hook the bonus update’s result wording, command entry and top ten', () => {
    const source = roomSource
      .replace('function nativeResultText(result){const text=result.record?"New Surfd record!":',
        'function nativeResultText(result){const bonus=bonusOf(result),text=result.record?bonus?"New bonus record!":"New Surfd record!":')
      .replace('command=token.replace(/^[!/]/,"").toLowerCase();if(command==="played")',
        'command=token.replace(/^[!/]/,"").toLowerCase();if(!courses.onCommand?.(command,argument)){if(command==="played")')
      .replace('localReply("Unknown command")}', 'localReply("Unknown command")}}function bonusOf(result){return result.bonus??null}const courses={onCommand:command=>command==="b"};')
      .replace('refreshTop10(){ranking.refresh(catalog.find(entry=>entry.id===options.currentMap())??null)}',
        'refreshTop10(){ranking.refresh(catalog.find(entry=>entry.id===options.currentMap())??null,options.currentCourse())}');
    expect(source).toContain('"New bonus record!"');
    expect(source).toContain('if(!courses.onCommand?.(command,argument)){');
    expect(source).toContain(',options.currentCourse())}');
    const commands = [], {runtime} = roomFixture(socialHooks({
      commandReply: command => { commands.push(command); return command === '/help' ? 'Community help' : null; },
    }), source), native = runtime.native;
    native.setRoom(communityId);
    native.command('/help');
    expect(native.nativeReplies).toEqual(['Community help']);
    const result = {mapTitle: 'Fixture map', timeUs: 1000000, name: 'Surfer', rank: 'Guest',
      record: true, roomRecord: true, personalBest: true, previousBestUs: null, verified: false};
    native.announceResult({...result, bonus: 2});
    expect(native.results.at(-1).text).toBe('Fixture map in 1000000. New room record!');
    native.setRoom('eu');
    native.announceResult({...result, bonus: 2, roomRecord: undefined, verified: undefined});
    expect(native.results.at(-1).text).toBe('Fixture map in 1000000. New bonus record!');
    native.announceResult({...result, roomRecord: undefined, verified: undefined});
    expect(native.results.at(-1).text).toBe('Fixture map in 1000000. New Surfd record!');
  });
});

// A consumer fixture: real native buttons call the store, and the selector
// renders entries through the same minified signatures as the shipped game.
const sharedPracticeSource = nativeSource.replace(nativePracticePanelSource, '').replace('bank={entries:()=>[],save(){}}', `bank=new class {
  revision=0;banks=new Map();nextId=1;rows=[{id:1,time:2,stage:1,checkpoints:0}];picked=1;
  entries(){return this.rows}selected(){return this.picked}
  save(){return 1}select(session,id){this.picked=id;return true}
  cycle(){return true}remove(){return true}
  restore(session){return session.restorePractice({native:true})}
}`)
  .replace('function save() { const full=', 'function save() { if(nativeSession.timer.state.phase==="finished")return;const full=')
  .replace('result=bank.save(nativeSession); }', 'result=bank.save(nativeSession);panel.refresh();messages.push(result===null?"Could not save":`Saved #${result}`); }')
  + `
const messages=[],effects=[];
nativeSession.restorePractice=snapshot=>{effects.push(["restore",snapshot]);return true};
function nativePanel(n,e,t){const saveButton=document.getElementById("save"),loadButton=document.getElementById("load");
  const select=document.getElementById("saveloc-list"),count=document.getElementById("count");
  let revision=-1;
  function refresh(){if(revision===n.revision)return;revision=n.revision;const session=e(),rows=n.entries(session);
    select.replaceChildren(...rows.map(row=>{const option=document.createElement("option");
      option.value=String(row.id);option.textContent=\`#\${row.id} · \${session.map.stages?.length?"Stage "+row.stage:"CP "+row.checkpoints} · \${row.time.toFixed(3)}\`;
      option.selected=row.id===n.selected(session);return option}));
    count.textContent=\`\${rows.length} / \${limit}\`;
  }
  select.onchange=()=>{n.select(e(),Number(select.value));refresh()};
  return {refresh};
}
const panel=nativePanel(bank,()=>nativeSession,()=>true);
function nativeLoad(){if(!bank.restore(nativeSession))return;effects.push("invalidate","view","input","practice");panel.refresh()}
function nativeCycle(step){if(!bank.cycle(nativeSession,step)){messages.push("No saved locations.");return}panel.refresh();messages.push("Selected location #"+bank.selected(nativeSession)+".")}
`;

function sharedPracticeFixture() {
  const nodes = new Map();
  const document = {
    getElementById(id) {
      if (!nodes.has(id)) nodes.set(id, {textContent: id === 'saveloc-help' ? 'Native solo help' : '',
        children: [], replaceChildren(...children) { this.children = children; }});
      return nodes.get(id);
    },
    createElement: () => ({}),
  };
  let adapter;
  const runtime = new Function('globalThis', 'document', instrumentReplayFixture(sharedPracticeSource) +
    ';return {bank,save,nativeLoad,nativeCycle,messages,effects,panel};')(
    {__SURFD_QOL__: {attach(value) { adapter = value; }}}, document);
  return {adapter, runtime, node: id => document.getElementById(id)};
}

describe('native shared practice consumers', () => {
  test('native selector preserves supplied newest order, owner labels, selection and solo rendering on detach', () => {
    const {adapter, runtime, node} = sharedPracticeFixture();
    const store = runtime.bank, original = Object.getOwnPropertyDescriptors(store);
    let selected = 23;
    const rows = [{id: 23, name: '<Owner>', own: true, time: 4, stage: 2, checkpoints: 3},
      {id: 8, name: 'Friend', time: 1.5, stage: 1, checkpoints: 1}];
    const calls = [];
    const handlers = {entries: () => rows, selected: () => selected, save: () => null,
      select(session, id) { calls.push([session, id]); selected = id; adapter.practice.refresh(); return true; },
      cycle: () => true, remove: () => true, restore: () => true, saveSnapshot() {}};
    const cleanup = adapter.practice.shared(handlers);
    expect(node('saveloc-list').children.map(row => row.textContent)).toEqual(['<Owner> #23 · CP 3 · 4.000', 'Friend #8 · CP 1 · 1.500']);
    expect(node('saveloc-list').children[0].selected).toBe(true);
    // The game's own count, of your saves against your 20.
    expect(node('count').textContent).toBe('1 / 20');
    expect(node('saveloc-help').textContent).toContain('Each player keeps their newest 20.');
    node('saveloc-list').value = '8';
    node('saveloc-list').onchange();
    expect(calls).toEqual([[adapter.getSession(), 8]]);
    adapter.getSession().map.stages = [{}, {}];
    rows.unshift({id: 24, name: 'Newest', own: true, time: 5, stage: 2, checkpoints: 2});
    adapter.practice.refresh();
    expect(node('saveloc-list').children[0].textContent).toBe('Newest #24 · Stage 2 · 5.000');
    expect(node('count').textContent).toBe('2 / 20');
    cleanup();
    for (const name of ['entries', 'selected', 'save', 'select', 'cycle', 'remove', 'restore']) {
      expect(Object.getOwnPropertyDescriptor(store, name)).toEqual(original[name]);
    }
    expect(node('saveloc-list').children[0].textContent).toBe('#1 · Stage 1 · 2.000');
    expect(node('count').textContent).toBe('1 / 20');
    expect(node('saveloc-help').textContent).toBe('Native solo help');
  });

  test('buttons delegate without false save feedback and Load retains native side effects', () => {
    const {adapter, runtime} = sharedPracticeFixture();
    const session = adapter.getSession(), snapshot = {key: 'native'}, calls = [];
    let accepted = true;
    const handlers = {
      entries: () => [], selected: () => null,
      save(live) { calls.push(['save', live]); return null; },
      select: (...args) => calls.push(['select', ...args]),
      cycle: (...args) => calls.push(['cycle', ...args]),
      remove: (...args) => calls.push(['remove', ...args]),
      restore: live => live.restorePractice(snapshot),
      saveSnapshot: value => { calls.push(['snapshot', value]); return accepted; },
    };
    const nativeSave = runtime.bank.save;
    runtime.bank.save = nativeSave.bind(runtime.bank);
    const descriptor = Object.getOwnPropertyDescriptor(runtime.bank, 'save');
    adapter.practice.shared(handlers);
    runtime.save();
    expect(calls).toEqual([['save', session]]);
    expect(runtime.messages).toEqual([]);
    runtime.nativeLoad();
    expect(runtime.effects).toEqual([['restore', snapshot], 'invalidate', 'view', 'input', 'practice']);
    runtime.bank.cycle(session, -1);
    runtime.bank.remove(session);
    expect(calls.slice(1)).toEqual([['cycle', session, -1], ['remove', session]]);
    expect(adapter.practice.shareSnapshot(snapshot)).toBe(true);
    expect(calls.at(-1)).toEqual(['snapshot', snapshot]);
    // A refused capture stays with the replay's local fallback.
    accepted = false;
    expect(adapter.practice.shareSnapshot(snapshot)).toBe(false);
    adapter.practice.shared(null);
    expect(Object.getOwnPropertyDescriptor(runtime.bank, 'save')).toEqual(descriptor);
    expect(adapter.practice.shareSnapshot(snapshot)).toBe(false);
    runtime.save();
    expect(runtime.messages).toEqual(['Saved #1']);
  });

  test('an old cleanup cannot detach replacement room handlers', () => {
    const {adapter} = sharedPracticeFixture();
    const handlers = value => ({entries: () => [], selected: () => value, save() {}, select() {}, cycle() {}, remove() {}, restore() {}, saveSnapshot() {}});
    const cleanup = adapter.practice.shared(handlers(1));
    adapter.practice.shared(handlers(2));
    cleanup();
    expect(adapter.practice.store().selected(adapter.getSession())).toBe(2);
    adapter.practice.shared(null);
    expect(adapter.practice.store().selected(adapter.getSession())).toBe(1);
  });
});

// The game's panel, Load and cycle binds driven by the room's own controller.
describe('shared savelocs in the game before any save of your own', () => {
  const OWN = '00000000-0000-4000-8000-000000000001', OTHER = '00000000-0000-4000-8000-000000000002';
  const roomMap = id => ({id, version: 'v1', zones: [], spawn: {position: {x: 0, y: 0, z: 0}, yaw: 0, pitch: 0}});
  const snapshot = (mapId, elapsed) => ({key: JSON.stringify([mapId, 'v1', JSON.stringify({dt: 0.015}), 8]),
    state: {position: {x: 1, y: 2, z: 3}, velocity: {x: 0, y: 0, z: 0}, grounded: false, groundId: null, ducked: false,
      duckFraction: 0, eyeHeight: 64, jumpHeld: false, surfaceFriction: 1, yaw: 0, pitch: 0, tick: 100},
    timer: {state: {phase: 'running', startTick: 1, endTick: null, splits: [], invalidReason: null, elapsed}, armed: false, prehops: 0},
    checkpointSpeeds: [], startPosition: null, startJumps: 0, startGroundTime: 0, startHopWarned: false,
    startRegion: '', rawJumpHeld: false, stageStartRecovery: false});
  function room() {
    const f = sharedPracticeFixture(), session = f.adapter.getSession();
    session.map = roomMap('map');
    let controller = null;
    return {...f, session,
      connect(mapId, epoch, saves) {
        controller?.close();
        controller = createSharedSavelocs({practice: f.adapter.practice, send() {}, invalid() { throw new Error('Invalid room data'); }});
        controller.state({mapId, epoch});
        controller.receive({type: 'saveloc-init', mapId, epoch, ownerId: OWN, count: saves.length});
        for (const [id, elapsed] of saves) this.add(mapId, epoch, id, elapsed);
      },
      change(mapId, epoch) {
        session.map = roomMap(mapId);
        controller.state({mapId, epoch});
        controller.receive({type: 'saveloc-init', mapId, epoch, ownerId: OWN, count: 0});
      },
      add(mapId, epoch, id, elapsed) {
        controller.receive({type: 'saveloc-add', mapId, epoch, entry: {id, ownerId: OTHER, name: 'GPT-7-Nebula', snapshot: snapshot(mapId, elapsed)}});
      },
      rows: () => f.node('saveloc-list').children.map(row => (row.selected ? '> ' : '') + row.textContent),
      loaded() {
        const restored = f.runtime.effects.filter(effect => effect[0] === 'restore');
        f.runtime.effects.length = 0;
        return restored.map(([, value]) => value.timer.state.elapsed);
      },
      close: () => controller.close()};
  }
  // List, count, Load, Previous and Next, for whatever saves the room holds.
  function playable(r, newest, older) {
    expect(r.rows()).toEqual([`> GPT-7-Nebula #${newest} · CP 0 · ${newest}.000`, `GPT-7-Nebula #${older} · CP 0 · ${older}.000`]);
    // Your own saves against your 20; none yet.
    expect(r.node('count').textContent).toBe('0 / 20');
    r.runtime.nativeLoad();
    expect(r.loaded()).toEqual([newest]);
    r.runtime.nativeCycle(1);
    expect(r.runtime.messages.at(-1)).toBe(`Selected location #${older}.`);
    r.runtime.nativeLoad();
    expect(r.loaded()).toEqual([older]);
    r.runtime.nativeCycle(-1);
    expect(r.rows()[0]).toStartWith('> ');
  }

  test('saves arriving live are listed, counted, loaded and walked', () => {
    const r = room();
    r.connect('map', 1, []);
    r.add('map', 1, 1, 1);
    r.add('map', 1, 2, 2);
    playable(r, 2, 1);
    r.close();
  });

  test('a late joiner gets the same from the retained saves', () => {
    const r = room();
    r.connect('map', 1, [[1, 1], [2, 2]]);
    playable(r, 2, 1);
    r.close();
  });

  test('after a map change, saves on the new map work the same', () => {
    const r = room();
    r.connect('map', 1, [[1, 1], [2, 2]]);
    r.change('other', 2);
    expect(r.rows()).toEqual([]);
    expect(r.node('count').textContent).toBe('0 / 20');
    r.add('other', 2, 3, 3);
    r.add('other', 2, 4, 4);
    playable(r, 4, 3);
    r.close();
  });
});

// A local copy of the live bundle, kept untracked at the repository root.
const liveBundle = new URL('../.surfd-game.js', import.meta.url);
describe.skipIf(!existsSync(liveBundle))('the live game bundle', () => {
  test('asks for the run ticket and reports the start of a solo, practice or room map load', () => {
    const output = instrumentGame(readFileSync(liveBundle, 'utf8'));
    expect(output.split('__qolPrefetchRun(').length - 1).toBe(2);
    expect(output).toMatch(/\{__qolPrefetchRun\(__qolMap\)\{[^]{0,600}?\},ready:[\w$]+,setMap\(/);
    expect(output).toMatch(/async function [\w$]+\(([\w$]+),[\w$]+=(?:!1|false),([\w$]+)=(?:!1|false)\)\{if\(!\2&&[^;]+;if\([\w$]+\)return;if\(!\2\)\{try\{([\w$]+)\.__qolPrefetchRun\(\1\)\}catch\{\}globalThis\.__SURFD_QOL__\?\.mapLoadStarted\?\.\(\1\)\}/);
    const controller = output.match(/try\{([\w$]+)\.__qolPrefetchRun\(/)[1];
    expect(output).toContain(`onlineRuns: () => ${controller},`);
  });
});

test('finds the movement class behind a movement factory', () => {
  const source = nativeSource.replace('this.movement=new Movement();', 'this.movement=createMovement(map,config,format);')
    + '\nfunction createMovement(map,config,format){return new Movement(map,config,format>=5)}';
  expect(source).toContain('this.movement=createMovement(');
  expect(instrumentGame(source)).toContain('Movement: Movement,');
});

