import {existsSync, mkdirSync, readFileSync, writeFileSync, lstatSync, openSync, closeSync, fsyncSync, readdirSync, unlinkSync} from "node:fs";
import {join} from "node:path";
import {PairingTrustOwner} from "@openscout/runtime/pairing-security";
import {resolveOpenScoutSupportPaths} from "@openscout/runtime/config";
import {resolveScoutPairingSupervisorPaths, readScoutPairingProcessPid, isScoutPairingProcessRunning} from "@openscout/runtime/daemon";
import type {ScoutCommandContext} from "../context.ts";

/** Trusted operator maintenance, deliberately independent of a running runtime.
 * --quiescent asserts exclusion of any untracked/older writers; known services
 * are also checked rather than trusting the assertion alone. */
export function runPairHostBinding(context: ScoutCommandContext, args: string[]): void {
  const usage = "Usage: scout pair bind-host <migration-id> --quiescent [--from-path <previous-path>] [--refresh-authority]. Stop Scout and exclude all old writers first.";
  let migrationId: string | undefined;
  let quiescent = false;
  let fromPath: string | undefined;
  let refreshAuthority = false;
  const normalized = args.flatMap(arg => arg.startsWith("--from-path=") ? ["--from-path", arg.slice("--from-path=".length)] : [arg]);
  for (let i = 0; i < normalized.length; i++) {
    const arg = normalized[i]!;
    if (arg === "--quiescent") quiescent = true;
    else if (arg === "--refresh-authority") refreshAuthority = true;
    else if (arg === "--from-path") { fromPath = normalized[++i]; if (!fromPath || fromPath.startsWith("--")) throw Error(usage); }
    else if (arg.startsWith("--")) throw Error(usage);
    else if (!migrationId) migrationId = arg;
    else throw Error(usage);
  }
  if (!migrationId || !/^[a-zA-Z0-9._:-]{1,128}$/.test(migrationId) || !quiescent) throw Error(usage);
  const paths=resolveScoutPairingSupervisorPaths(), support=resolveOpenScoutSupportPaths();
  const assertStopped=()=>{
    for(const file of [paths.runtimePidPath,paths.supervisorPidPath])
      if(isScoutPairingProcessRunning(readScoutPairingProcessPid(file))) throw Error("Stop Scout's runtime, pairing controller and supervisor before scout pair bind-host.");
    for(const [file,keys] of [["broker-heartbeat.json",["pid"]],["scoutd-state.json",["scoutdPid","basePid","probePid"]]] as const){
      const path=join(support.runtimeDirectory,file);if(!existsSync(path))continue;
      let record:Record<string,unknown>;try{record=JSON.parse(readFileSync(path,"utf8"));}catch{throw Error("Cannot verify stopped runtime: "+file);}
      if(!record||typeof record!=="object"||Array.isArray(record))throw Error("Invalid runtime status: "+file);
      for(const key of keys){const pid=record[key];if(pid!==undefined&&pid!==null&&(!Number.isInteger(pid)||Number(pid)<0))throw Error("Invalid runtime pid: "+file);
        if(isScoutPairingProcessRunning(typeof pid==="number"?pid:null))throw Error("Stop Scout's runtime before scout pair bind-host ("+file+").");}
    }
  };
  assertStopped();
  const inventory=readdirSync(paths.rootDir);
  if(inventory.some(name=>name==='trusted-peers.managed.json'||name.startsWith('trusted-peers.v2.')
    ||name.startsWith('.pairing-')&&!/^\.pairing-host-binding-[a-f0-9-]{36}\.tmp$/.test(name)))
    throw Error('Managed, capsule or pending pairing stores require separate reviewed recovery before host binding.');
  const owner=new PairingTrustOwner(paths.rootDir);
  const before = (fromPath || refreshAuthority) ? null : owner.readAuthority();
  const backup=join(support.supportDirectory,"recovery",`pairing-host-binding-${migrationId}-${Date.now()}`);
  mkdirSync(backup,{recursive:true,mode:0o700});
  const ownerFiles = before
    ? Array.from({length:before.revision},(_,i)=>`trusted-peers.owner.${i+1}.json`)
    : inventory.filter(name => /^trusted-peers\.owner\.[0-9]+\.json$/.test(name)).sort();
  const names=["trusted-peers.json",...ownerFiles,"trusted-peers.host-binding.json"];
  const sync=(path:string)=>{const fd=openSync(path,"r");try{fsyncSync(fd);}finally{closeSync(fd);}};
  // Only unlinked binding temporaries are unpublished evidence. Quarantine
  // them during explicit quiescent maintenance; never infer stale live claims.
  const orphans=readdirSync(paths.rootDir).filter(name=>/^\.pairing-host-binding-[a-f0-9-]{36}\.tmp$/.test(name));
  for(const name of [...names,...orphans]){const source=join(paths.rootDir,name);if(!existsSync(source))continue;
    const stat=lstatSync(source);if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.uid!==process.getuid?.()||(stat.mode&0o077))throw Error("Unsafe pairing backup source: "+name);
    writeFileSync(join(backup,name),readFileSync(source),{mode:0o600,flag:"wx"});sync(join(backup,name));}
  sync(backup);sync(join(support.supportDirectory,"recovery"));
  assertStopped();
  for(const name of orphans){const source=join(paths.rootDir,name),stat=lstatSync(source);
    if(!stat.isFile()||stat.nlink!==1||stat.uid!==process.getuid?.()||(stat.mode&0o077)||!readFileSync(source).equals(readFileSync(join(backup,name))))throw Error("Unpublished binding stage changed; keep Scout stopped.");
    unlinkSync(source);}
  if(orphans.length)sync(paths.rootDir);
  assertStopped();
  let binding = fromPath
    ? owner.rebindHostPath(migrationId,{quiescent:true,fromPath})
    : refreshAuthority
      ? owner.refreshLegacyAuthority(migrationId,{quiescent:true})
      : owner.bindToHost(migrationId,{quiescent:true});
  if (fromPath && refreshAuthority) {
    binding = owner.refreshLegacyAuthority(migrationId,{quiescent:true});
  }
  const after=owner.readAuthority();
  if(before&&(before.revision!==after.revision||JSON.stringify(before.peers)!==JSON.stringify(after.peers)))throw Error("Pairing authority changed during host binding; keep Scout stopped and inspect backup.");
  context.output.writeValue({ok:true,revision:after.revision,peers:after.peers.length,hostKeyId:binding.hostKeyId,
    storeId:binding.storeId,authorityId:binding.authorityId,migrationId:binding.migrationId,backup},value=>`Bound pairing store to this host: revision ${value.revision}, ${value.peers} peers (${value.authorityId}). Backup: ${value.backup}`);
}
