import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { BRIDGE_PROTOCOL_VERSION, type BridgeBuildIdentity } from '../src/build-identity.ts';
// Build a prebuilt artifact for `scout extensions install mesh <directory>`.
// The artifact carries the core version it was built from, so `scout update`
// can install the mesh build of the same release and a running bridge can say
// how old it is. SCOUT_MESH_RELEASE_BUILD=1 marks a published release build.
const repoRoot=resolve(import.meta.dir,'../../..');
const coreVersion=(JSON.parse(readFileSync(join(repoRoot,'packages/cli/package.json'),'utf8')) as {version:string}).version;
const git=spawnSync('git',['rev-parse','--short=12','HEAD'],{cwd:repoRoot,encoding:'utf8'});
const commit=git.status===0?git.stdout.trim():null;
const epoch=Number(process.env.SOURCE_DATE_EPOCH);
const builtAt=new Date(Number.isFinite(epoch)&&epoch>0?epoch*1000:Date.now()).toISOString();
const identity:BridgeBuildIdentity={version:coreVersion,commit,builtAt,protocol:BRIDGE_PROTOCOL_VERSION,
  channel:process.env.SCOUT_MESH_RELEASE_BUILD==='1'?'release':'checkout'};
const output=resolve(process.argv[2]??'dist/mesh');mkdirSync(join(output,'bin'),{recursive:true});
const result=await Bun.build({entrypoints:[resolve(import.meta.dir,'../src/main.ts')],target:'bun',format:'esm',outdir:join(output,'bin'),naming:'scout-mesh',minify:false,
  define:{SCOUT_MESH_BUILD_IDENTITY:JSON.stringify(JSON.stringify(identity))}});
if(!result.success)throw new AggregateError(result.logs,'mesh artifact build failed');
chmodSync(join(output,'bin/scout-mesh'),0o755);
writeFileSync(join(output,'extension.json'),JSON.stringify({api:1,name:'mesh',version:coreVersion,summary:'Mesh coordination through the runtime HTTP API',command:'bin/scout-mesh',build:identity},null,2)+'\n',{mode:0o644});
console.log(output);
