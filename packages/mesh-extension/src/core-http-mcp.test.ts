import { expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { SCOUT_MCP_CORE_TOOL_NAMES, SCOUT_TASKS_CAPABILITY, type FlightRecord, type InvocationRequest, type McpEventPrincipal, type TracedInvocationRequest } from '@openscout/protocol';
import { CoreHttpAdapter, selectCoreTools } from './core-http-mcp.ts';
import { RuntimeHttpClient } from './http-client.ts';
import { localAdminProof } from './local-admin-proof.ts';
import { verifyLocalAdminRequest } from '../../runtime/src/mesh-access-local-auth.ts';
import { createInMemoryControlRuntime } from '../../runtime/src/broker.ts';
import type { BrokerJournalEntry } from '../../runtime/src/broker-mutations.ts';
import { createSpineDaemonBridge } from '../../runtime/src/spine/daemon-bridge.ts';
import { SpineBrokerStore } from '../../runtime/src/spine-broker-store.ts';
import { BrokerDurableRecordStore } from '../../runtime/src/broker-durable-record-store.ts';
import { BrokerFlightLifecycleService } from '../../runtime/src/broker-flight-lifecycle-service.ts';
import { BrokerMessageService } from '../../runtime/src/broker-message-service.ts';
import { BrokerTaskService } from '../../runtime/src/broker-tasks.ts';
import { createBrokerHttpRouter } from '../../runtime/src/broker-http-router.ts';
const principal: McpEventPrincipal = { kind:'oauth', id:'identity', ownerKey:'owner', node:'node', agentId:'sender' };
function fixture(capabilities = ['ask-reply/1']) {
  const calls: { url: URL; body: any; headers: Headers }[] = [];
  const snap: any = { agents: { target: { id:'target', kind:'agent', definitionId:'target', displayName:'Target' } }, actors:{}, endpoints:{}, nodes:{}, conversations:{ c:{id:'c',kind:'direct',visibility:'private',participantIds:['sender','target']} }, messages: { m: {id:'m',conversationId:'c',actorId:'target',body:'question'} }, invocations:{}, flights:{f:{id:'f',invocationId:'i',state:'completed',requesterId:'sender',targetAgentId:'target',labels:['label']}}, collaborationRecords:{w:{id:'w',kind:'work_item',title:'Work',state:'open',labels:['label'],updatedAt:1}} };
  const client = new RuntimeHttpClient({brokerUrl:'http://127.0.0.1:1234', fetch: (async (input:any, init:any) => {
    const url = new URL(input);const body = init.body ? JSON.parse(init.body) : undefined;calls.push({url,body,headers:new Headers(init.headers)});
    const path = url.pathname;
    if (path === '/v1/deliver' && body.runContract && !snap.omitContract) {
      return Response.json({ kind: 'delivery', workItem: { runContract: body.runContract }, flight: { id: 'f' } });
    }
    const result = path === '/v1/actor' ? { items: [...Object.values(snap.actors ?? {}), ...Object.values(snap.agents ?? {}).map((a: any) => ({ kind: 'agent', ...a }))], hasMore: false }
      : path === '/v1/endpoint' ? { items: Object.values(snap.endpoints ?? {}), hasMore: false }
      : path === '/v1/nodes' ? { items: Object.values(snap.nodes ?? {}), hasMore: false }
      : path === '/v1/observed-sessions/radar' ? (snap.radar ?? { availability: 'available', truncated: false, sessions: [] })
      : path === '/v1/flight' ? { items: Object.values(snap.flights ?? {}), hasMore: false }
      : path === '/v1/invocation' ? { items: Object.values(snap.invocations ?? {}), hasMore: false }
      : path === '/v1/message' ? { items: Object.values(snap.messages ?? {}), hasMore: false }
      : path === '/v1/collaboration/records' && !body ? Object.values(snap.collaborationRecords ?? {})
      : path === '/v1/snapshot' ? snap : path.startsWith('/v1/flights/') ? {flight:snap.flights[decodeURIComponent(path.slice('/v1/flights/'.length))]} : path === '/v1/node' ? {nodeId:'node',capabilities,keyId:'a'.repeat(64)} : path === '/v1/deliver' ? {kind:'delivery',message:{id:'message'},conversation:{id:'c'},flight:{id:'f',invocationId:'i',state:'queued'}} : path.endsWith('/collect') ? {id:'report',status:'saved',diagnosticsIncluded:!!body.diagnostics} : path.endsWith('/upload') ? {id:'report',status:'uploaded'} : path === '/v1/messages' && !body ? [] : path === '/v1/collaboration/events' && !body ? [] : path === '/v1/tail/recent' ? { events:[],limit:80,cursor:null } : path === '/v1/work/update' ? {ok:true,workId:body.workId,revision:1,record:{...snap.collaborationRecords[body.workId],...body,id:body.workId,metadata:{workRevision:1}},event:{id:'evt-1',recordId:body.workId,recordKind:'work_item',kind:'claimed',actorId:body.actorId,at:2}} : path === '/v1/work/move' ? {applied:true,decision:{verdict:'allow',from:'todo',to:'doing',toState:'working',review:'none',reasons:[]},move:{id:'mv',revision:1}} : path === '/v1/work/review' ? {status:'confirmed',station:'done'} : path === '/v1/work/lifecycles' ? {lifecycles:[{lifecycle:{id:'default',name:'Default',version:1,stations:[{id:'doing',name:'Doing',state:'working'}]}}],position:{workId:'w',lifecycleId:'default',station:'doing',stationName:'Doing',state:'working',reviewPending:false,revision:1,next:[]}} : path === '/v1/work/moves' ? {moves:[{id:'mv',from:'todo',to:'doing',moverId:'sender',verdict:'allow',review:'none',revision:1,createdAt:1}]} : {ok:true};
    return Response.json(result);
  }) as unknown as typeof fetch});
  return {calls,snap,client,adapter:new CoreHttpAdapter({client,principal,currentDirectory:'/project'})};
}
test('all default tools have SDK discovery and real HTTP-backed handlers', async () => {
  const f=fixture();const server=f.adapter.server(), client=new Client({name:'test',version:'1'});const[a,b]=InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a),client.connect(b)]);
  try {expect((await client.listTools()).tools.map(t=>t.name).sort()).toEqual([...SCOUT_MCP_CORE_TOOL_NAMES].sort());} finally {await client.close();await server.close();}
  const cases: Record<string,any> = {session_attach:{nativeSessionId:'native'},session_get:{sessionId:'s'},session_poll:{sessionId:'s'},session_ack:{sessionId:'s',deliveryId:'d'},whoami:{},feedback_send:{note:'feedback'},message_inbox:{},message_channel:{channel:'room'},broker_feed:{},tail_events:{},current_reply_context:{},reply:{body:'answer',to:'m'},agent_search:{query:'Target'},agent_resolve:{label:'target'},ask:{to:'id:target',body:'work',requestId:'request',workItem:{title:'task'}},flight_get:{flightId:'f'},wait:{flightId:'f',timeoutSeconds:1},label_brief:{label:'label'},label_feed:{label:'label'},work_update:{work:{workId:'w',state:'working'}},work_move:{workId:'w',to:'doing'},work_review:{workId:'w',moveId:'mv',revision:1,verdict:'confirm'},work_retry:{workId:'w',attempt:1},work_lifecycle:{workId:'w'}};
  for(const name of SCOUT_MCP_CORE_TOOL_NAMES) {const result=await f.adapter.call(name,cases[name]);expect(result).toBeDefined();}
  expect(f.calls.every(c=>c.url.origin==='http://127.0.0.1:1234')).toBe(true);
  expect(f.calls.find(c=>c.url.pathname==='/v1/external-sessions/attach')?.body.ownerId).toBe('sender');
  expect(f.calls.filter(c=>c.url.pathname==='/v1/deliver').every(c=>c.body.caller.actorId==='sender')).toBe(true);
  expect(f.calls.find(c=>c.url.pathname==='/v1/work/update')?.body).toMatchObject({workId:'w',state:'working',actorId:'sender'});
  expect(f.calls.filter(c=>c.url.pathname==='/v1/work/move'||c.url.pathname==='/v1/work/review').map(c=>c.body.actorId)).toEqual(['sender','sender']);
  expect(f.calls.find(c=>c.url.pathname==='/v1/work/moves')?.url.searchParams.get('workId')).toBe('w');
});
test('unknown custom tools fail at startup by name, not silently skipped',()=>{
  expect(()=>selectCoreTools(['whoami','route_context','private_tool'])).toThrow('route_context, private_tool');
  expect(()=>selectCoreTools([])).toThrow('empty list');
});
test('principal and owner IDs cannot be supplied or changed by a tool caller',async()=>{
  const f=fixture();
  expect(await f.adapter.call('whoami')).toMatchObject({ senderId: 'sender', defaultSenderId: 'sender' });
  await expect(f.adapter.call('whoami',{senderId:'victim'})).rejects.toThrow('pinned');
  await expect(f.adapter.call('session_attach',{nativeSessionId:'n',ownerId:'victim'})).rejects.toThrow('invalid arguments');
  await expect(f.adapter.call('feedback_send',{note:'n',principal:{...principal,agentId:'victim'}})).rejects.toThrow('invalid arguments');
  expect(f.calls.map(c=>c.url.pathname)).toEqual(['/health']);
});
test('feedback uses only bridge collect/upload and never rescues failures via local provenance',async()=>{
  const f=fixture();await f.adapter.call('feedback_send',{note:'n',diagnostics:true});
  expect(f.calls.map(c=>c.url.pathname)).toEqual(['/v1/mesh/bridge/feedback/collect','/v1/mesh/bridge/feedback/upload']);
  expect(f.calls[0]?.body).toEqual({message:'n',diagnostics:true,principal});
  const note = fixture();
  const receipt = await note.adapter.call('feedback_send', {note:'safe summary', noteOnly:true});
  expect(receipt.status).toBe('uploaded');
  expect(note.calls[0]?.body).toEqual({message:'safe summary', diagnostics:false, principal});
  expect(note.calls[1]?.body).toEqual({id:'report', principal});
  for (const extra of [{diagnostics:true}, {image:'private.png'}, {images:['private.png']}]) {
    await expect(note.adapter.call('feedback_send', {note:'safe summary', noteOnly:true, ...extra})).rejects.toThrow('noteOnly');
  }
  expect(note.calls).toHaveLength(2);
  // Older or incompatible collectors must not trigger an unverified upload.
  for (const diagnosticsIncluded of [undefined, true]) {
    const paths: string[] = [];
    const client = new RuntimeHttpClient({brokerUrl:'http://127.0.0.1:1234', fetch: (async (input: any) => {
      paths.push(new URL(input).pathname);
      return Response.json({id:'report', status:'saved', diagnosticsIncluded});
    }) as unknown as typeof fetch});
    const bridge = new CoreHttpAdapter({ client, principal });
    expect((await bridge.call('feedback_send', {note:'safe summary', noteOnly:true})).status).toBe('saved');
    expect(paths).toEqual(['/v1/mesh/bridge/feedback/collect']);
  }
  const unverified = new CoreHttpAdapter({client:f.client,principal,diagnosticsIdentityVerified:false});
  await unverified.call('feedback_send',{note:'n',diagnostics:true,localOnly:true});
  expect(f.calls.at(-1)?.body.diagnostics).toBe(false);
});
test('tail arguments survive HTTP encoding including repeated sources and all filters',async()=>{
  const f=fixture();await f.adapter.call('tail_events',{sources:['Codex','Claude'],kinds:['assistant'],sessionId:'s',project:'Project',cwd:'/repo',query:'hello world',transcripts:true,limit:3});
  const q=f.calls[0]!.url.searchParams;expect(q.getAll('sources')).toEqual(['Codex','Claude']);expect(q.getAll('kinds')).toEqual(['assistant']);
  for(const [key,value] of Object.entries({sessionId:'s',project:'Project',cwd:'/repo',query:'hello world',transcripts:'1',limit:'3'}))expect(q.get(key)).toBe(value);
});
test('reply uses canonical typed completion endpoint and pinned sender',async()=>{
  const f=fixture();await f.adapter.call('reply',{body:'answer',ref:'i',progress:true,requestId:'stable'});
  expect(f.calls.at(-1)!.url.pathname).toBe('/v1/messages/reply');
  expect(f.calls.at(-1)!.body).toMatchObject({senderId:'sender',ref:'i',progress:true,requestId:'stable'});
});
test('portable task replies carry waiting, progress, failure and final modes to the runtime unchanged',async()=>{
  // The runtime owns the transitions (broker-tasks.test.ts); the adapter must forward each mode as typed.
  const f=fixture(), server=f.adapter.server(), client=new Client({name:'reply-modes',version:'1'});
  const[a,b]=InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b),client.connect(a)]);
  try {
    const waitingOn={kind:'question',summary:'Which branch?',requestRef:'q-1'};
    const steps=[
      {ref:'task',body:'Which branch?',requestId:'wait-1',waitingOn},
      {ref:'task',body:'Targeting main',requestId:'progress-1',progress:true},
      {ref:'task',body:'Merged',requestId:'final-1'},
      {ref:'other',body:'Cannot continue',requestId:'failed-1',failed:true},
    ];
    for(const step of steps) expect((await client.callTool({name:'reply',arguments:step})).isError).toBeFalsy();
    const posted=f.calls.filter(c=>c.url.pathname==='/v1/messages/reply').map(c=>c.body);
    expect(posted).toEqual(steps.map(step=>({...step,senderId:'sender'})));
  } finally {await client.close();await server.close();}
});
test('a terminal reply retried with its explicit request id resends the identical receipt request',async()=>{
  const f=fixture(), final={ref:'task',body:'Merged',requestId:'final-1'};
  await f.adapter.call('reply',final);await f.adapter.call('reply',final);
  const [first,retry]=f.calls.filter(c=>c.url.pathname==='/v1/messages/reply').map(c=>c.body);
  expect(retry).toEqual(first);expect(first).toEqual({...final,senderId:'sender'});
});
test('invalid or unsupported waiting replies fail before any HTTP call',async()=>{
  const f=fixture(), waitingOn={kind:'question',summary:'Which branch?'};
  const server=f.adapter.server(), client=new Client({name:'reply-invalid',version:'1'});
  const[a,b]=InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b),client.connect(a)]);
  try {
    for(const [args,message] of [
      [{ref:'task',body:'b',waitingOn,sessionId:'session',deliveryId:'delivery'},'external mailbox'],
      [{ref:'task',body:'b',waitingOn,replyToken:'tok'},'external mailbox'],
      [{ref:'task',body:'b',waitingOn,progress:true},'cannot be combined'],
      [{ref:'task',body:'b',waitingOn,failed:true},'cannot be combined'],
      [{to:'m',body:'b',waitingOn},'require --ref'],
      [{ref:'task',body:'b',waitingOn:{kind:'deploy',summary:'x'}},'invalid arguments'],
      [{ref:'task',body:'b',waitingOn:{kind:'question',summary:'   '}},'--waiting-on'],
      [{ref:'task',body:'b',status:'in_progress'},'invalid arguments'],
    ] as const) {
      const result=await client.callTool({name:'reply',arguments:args as Record<string,unknown>});
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain(message);
    }
    expect(f.calls).toHaveLength(0);
  } finally {await client.close();await server.close();}
});

test('end-to-end portable MCP reply exercises waiting, resume, lost-reply recovery, conflicts, failure, denied callers, and permission holds', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'core-http-mcp-reply-e2e-'));
  const bridge = await createSpineDaemonBridge({
    controlHome: dir,
    nodeId: 'node',
    auxStore: null,
    endpointGcIntervalMs: 0,
  });
  const journal = new SpineBrokerStore({ kernel: bridge.kernel, aux: null });
  const runtime = createInMemoryControlRuntime({}, { localNodeId: 'node' });
  const frames: BrokerJournalEntry[][] = [];
  const durableStore = {
    runWrite: <T>(work: () => Promise<T>): Promise<T> => journal.runWrite(work),
    commitEntries: async (entries: BrokerJournalEntry | BrokerJournalEntry[], apply: (entries: BrokerJournalEntry[]) => Promise<void>) => {
      const list = Array.isArray(entries) ? entries : [entries];
      await journal.commitEntries(list, async (committed) => {
        frames.push(committed);
        await apply(committed);
      });
      return list;
    },
    applyProjectedEntries: async () => {},
  };
  const records = new BrokerDurableRecordStore({
    localNodeId: 'node',
    runtime: {
      peek: () => runtime.peek(),
      planInvocation: (request: TracedInvocationRequest) => runtime.planInvocation(request),
      commitInvocation: (request: InvocationRequest, result: any) => runtime.commitInvocation(request, result),
      upsertFlight: (value: FlightRecord, options?: any) => runtime.upsertFlight(value, options),
      flightForInvocation: (id: string) => runtime.flightForInvocation(id),
      planMessage: (message: any, options?: any) => runtime.planMessage(message, options),
      commitMessage: (message: any, deliveries: any) => runtime.commitMessage(message, deliveries),
      collaborationRecord: (id: string) => runtime.collaborationRecord(id),
    } as any,
    durableStore,
    completionCurrentFlight: id => journal.getCurrentFlightForInvocation(id),
    completionFlight: id => journal.getFlight(id),
    completionInvocation: id => journal.getInvocation(id),
  });
  const lifecycle = new BrokerFlightLifecycleService({
    runtime,
    journal,
    durableStore,
    invocationFor: id => journal.getInvocation(id),
    updateDeliveryStatus: async () => {},
    updateDeliveryStatusIf: async () => false,
    promoteInvocationFlightToWork: async () => {},
    maybeForwardFlightToAuthority: async () => {},
    isInvocationActive: () => false,
  });
  const messages = new BrokerMessageService({
    nodeId: 'node',
    systemActorId: 'system',
    runtime,
    createId: prefix => prefix,
    mesh: {
      authorityNodeForConversation: () => null,
      forwardConversationMessageToAuthority: async () => { throw new Error('unexpected mesh'); },
      forwardPeerBrokerDeliveries: async () => ({}) as any,
    },
    recordMessage: (message, options) => records.recordMessage(message, options),
    applyProjectedEntries: async () => {},
    reconcileStaleLocalDeliveries: async () => {},
    completionFlight: id => journal.getFlight(id),
    completionCurrentFlight: id => journal.getCurrentFlightForInvocation(id),
    persistFlight: async (flight, eligible) => { await lifecycle.recordFlight(flight, eligible); },
    persistAcceptedReply: async () => {},
    activeLocalEndpointForAgent: () => undefined,
  });
  let now = 100;
  const tasks = new BrokerTaskService({
    nodeId: 'node',
    operatorActorId: 'operator',
    snapshot: () => runtime.snapshot(),
    openOperatorTasks: () => journal.openOperatorTasks(),
    invocation: id => journal.getInvocation(id),
    flight: id => journal.getFlight(id),
    currentFlight: id => journal.getCurrentFlightForInvocation(id),
    postMessage: message => messages.postConversationMessage(message),
    recordFlight: async (flight, eligible) => { await lifecycle.recordFlight(flight, eligible); },
    accept: async () => { throw new Error('unexpected accept'); },
    now: () => ++now,
  });

  const conversation = {
    id: 'conversation', title: 'Work', kind: 'direct',
    participantIds: ['operator', 'worker'], authorityNodeId: 'node', visibility: 'private', shareMode: 'private',
  } as any;
  await runtime.upsertConversation(conversation);
  await journal.commitEntries({ kind: 'conversation.upsert', conversation }, async () => {});

  async function seedTask(id: string, flightPatch: Partial<FlightRecord> = {}) {
    const request: InvocationRequest = {
      id, requestId: id, requesterId: 'operator', requesterNodeId: 'node', targetNodeId: 'node', targetAgentId: 'worker',
      action: 'consult', task: id, conversationId: 'conversation', messageId: `ask-${id}`, createdAt: 1,
      ensureAwake: false, stream: false, metadata: { taskVersion: 1 }, origin: { source: 'unknown' },
    };
    const baseFlight: FlightRecord = {
      id: `flight-${id}`, invocationId: id, requesterId: 'operator', targetAgentId: 'worker',
      state: 'running', startedAt: 2, ...flightPatch,
    };
    await records.recordInvocation(request, { flight: baseFlight });
  }

  await seedTask('task-1');
  await seedTask('task-2');
  await seedTask('task-3');
  await runtime.upsertCollaboration({
    id: 'perm-1', kind: 'question', state: 'open', acceptanceState: 'none',
    title: 'Permission request', summary: 'Run build?',
    createdById: 'worker', askedById: 'worker',
    ownerId: 'operator', nextMoveOwnerId: 'operator',
    conversationId: 'conversation', createdAt: 1, updatedAt: 1,
  } as any);
  await seedTask('task-4', {
    state: 'waiting',
    summary: 'Waiting on permission',
    metadata: {
      waitingOnPermission: true,
      permissionRequestId: 'perm-1',
      waitingOn: { kind: 'permission', summary: 'Waiting on permission', requestRef: 'perm-1', since: 2 },
    },
  });

  const router = createBrokerHttpRouter({
    host: '127.0.0.1', port: 1, nodeId: 'node', meshId: 'mesh', operatorActorId: 'operator',
    runtime,
    tasks,
    readFlight: async (id: string) => runtime.peek().flights[id],
    webControl: { corsHeaders: () => ({}) },
    brokerService: {
      readNode: async () => ({ id: 'node', capabilities: [SCOUT_TASKS_CAPABILITY] }),
      readInvocationLifecycle: async ({ invocationId }: { invocationId: string }) => ({
        invocationId, flight: runtime.flightForInvocation(invocationId) ?? null,
      }),
      postConversationMessage: (message: any) => messages.postConversationMessage(message),
    },
  } as any);

  const requests: { method: string; path: string; body: any; status: number }[] = [];
  let dropNextFinal1Response = false;

  class MockRes extends EventEmitter {
    status = 0;
    headers: Record<string, string> = {};
    body = '';
    destroyed = false;
    writableEnded = false;
    writeHead(status: number, headers: Record<string, string> = {}) { this.status = status; this.headers = headers; }
    write(value: string) { this.body += value; }
    end(value = '') { this.body += value; this.writableEnded = true; }
  }

  const httpClient = new RuntimeHttpClient({
    brokerUrl: 'http://127.0.0.1:1234',
    fetch: (async (input: any, init: any = {}) => {
      const url = new URL(String(input));
      const method = init.method ?? 'GET';
      const rawBody = typeof init.body === 'string' ? init.body : '';
      const parsedBody = rawBody ? JSON.parse(rawBody) : undefined;
      const req = Object.assign(new PassThrough(), {
        method,
        url: url.pathname + url.search,
        headers: { host: 'localhost', 'content-type': 'application/json' },
        transportContext: { transport: 'loopback', operator: true },
      });
      const res = new MockRes();
      const pending = router(req as any, res as any);
      req.end(rawBody);
      await pending;
      requests.push({ method, path: url.pathname, body: parsedBody, status: res.status });
      if (dropNextFinal1Response && url.pathname === '/v1/messages/reply' && parsedBody?.requestId === 'final-1') {
        dropNextFinal1Response = false;
        throw new Error('simulated lost reply response after runtime commit');
      }
      return new Response(res.body, { status: res.status, headers: res.headers });
    }) as unknown as typeof fetch,
  });

  const workerServer = new CoreHttpAdapter({ client: httpClient, principal: { ...principal, agentId: 'worker' } }).server();
  const workerClient = new Client({ name: 'worker-e2e', version: '1' });
  const [wcA, wcB] = InMemoryTransport.createLinkedPair();

  const strangerServer = new CoreHttpAdapter({ client: httpClient, principal: { ...principal, agentId: 'stranger' } }).server();
  const strangerClient = new Client({ name: 'stranger-e2e', version: '1' });
  const [scA, scB] = InMemoryTransport.createLinkedPair();

  await Promise.all([
    workerServer.connect(wcB), workerClient.connect(wcA),
    strangerServer.connect(scB), strangerClient.connect(scA),
  ]);

  try {
    // 1. Waiting -> turn end stays waiting -> progress resumes -> lost final response -> idempotent retry recovers without second terminal outcome.
    const waitingOn = { kind: 'question', summary: 'Which branch?', requestRef: 'q-1' };
    const waitResult = await workerClient.callTool({
      name: 'reply',
      arguments: { ref: 'task-1', body: 'Which branch?', requestId: 'wait-1', waitingOn },
    });
    expect(waitResult.isError).toBeFalsy();
    expect(requests.at(-1)).toMatchObject({
      method: 'POST', path: '/v1/messages/reply', status: 200,
      body: { ref: 'task-1', body: 'Which branch?', requestId: 'wait-1', waitingOn, senderId: 'worker' },
    });

    const waitState = (await workerClient.callTool({ name: 'flight_get', arguments: { flightId: 'flight-task-1' } })).structuredContent as any;
    expect(waitState.terminal).toBe(false);
    expect(waitState.flight).toMatchObject({
      state: 'waiting',
      summary: 'Waiting on an answer: Which branch?',
      waitingOn: { kind: 'question', summary: 'Which branch?', requestRef: 'q-1', since: expect.any(Number), replyMessageId: expect.any(String) },
    });

    // Harness turn ending while waiting must not complete the flight.
    await lifecycle.recordFlight({
      ...runtime.flightForInvocation('task-1')!, state: 'completed', output: 'Which branch?', completedAt: 500,
    });
    const stillWaiting = (await workerClient.callTool({ name: 'flight_get', arguments: { flightId: 'flight-task-1' } })).structuredContent as any;
    expect(stillWaiting.terminal).toBe(false);
    expect(stillWaiting.flight).toMatchObject({ state: 'waiting', waitingOn: { kind: 'question', summary: 'Which branch?', requestRef: 'q-1' } });

    // Retrying wait-1 identically while open is idempotent; changing its blocker or mode conflicts without mutating the waiting flight.
    const framesWhileWaiting = frames.length;
    const waitRetry = await workerClient.callTool({
      name: 'reply',
      arguments: { ref: 'task-1', body: 'Which branch?', requestId: 'wait-1', waitingOn },
    });
    expect(waitRetry.isError).toBeFalsy();
    expect(waitRetry.structuredContent).toMatchObject({ ok: true, duplicate: true, deliveries: [] });
    expect(frames.length).toBe(framesWhileWaiting);
    for (const openConflictArgs of [
      { ref: 'task-1', body: 'Which branch?', requestId: 'wait-1', waitingOn: { kind: 'review', summary: 'Different blocker', requestRef: 'q-1' } },
      { ref: 'task-1', body: 'Which branch?', requestId: 'wait-1' },
    ]) {
      const openConflict = await workerClient.callTool({ name: 'reply', arguments: openConflictArgs });
      expect(openConflict.isError).toBe(true);
      expect(requests.at(-1)).toMatchObject({ path: '/v1/messages/reply', status: 400 });
    }
    expect(frames.length).toBe(framesWhileWaiting);
    const waitingUnchanged = (await workerClient.callTool({ name: 'flight_get', arguments: { flightId: 'flight-task-1' } })).structuredContent as any;
    expect(waitingUnchanged.terminal).toBe(false);
    expect(waitingUnchanged.flight).toMatchObject({ state: 'waiting', waitingOn: { kind: 'question', summary: 'Which branch?', requestRef: 'q-1' } });

    const progressResult = await workerClient.callTool({
      name: 'reply',
      arguments: { ref: 'task-1', body: 'Targeting main', requestId: 'progress-1', progress: true },
    });
    expect(progressResult.isError).toBeFalsy();
    expect(requests.at(-1)?.body).toEqual({
      ref: 'task-1', body: 'Targeting main', requestId: 'progress-1', progress: true, senderId: 'worker',
    });
    const runningState = (await workerClient.callTool({ name: 'flight_get', arguments: { flightId: 'flight-task-1' } })).structuredContent as any;
    expect(runningState.terminal).toBe(false);
    expect(runningState.flight.state).toBe('running');
    expect(runningState.flight.waitingOn).toBeUndefined();

    // Lose the first terminal response after runtime commits it.
    dropNextFinal1Response = true;
    const lostFinal = await workerClient.callTool({
      name: 'reply',
      arguments: { ref: 'task-1', body: 'Merged', requestId: 'final-1' },
    });
    expect(lostFinal.isError).toBe(true);
    const firstFinalRequest = requests.at(-1);
    expect(firstFinalRequest).toMatchObject({
      method: 'POST', path: '/v1/messages/reply', status: 200,
      body: { ref: 'task-1', body: 'Merged', requestId: 'final-1', senderId: 'worker' },
    });
    expect(runtime.flightForInvocation('task-1')?.state).toBe('completed');
    const framesAfterCommit = frames.length;
    const task1MessagesAfterCommit = Object.values(runtime.peek().messages).filter(m => m.replyToMessageId === 'ask-task-1');
    const originalFinal = task1MessagesAfterCommit.find(m => m.body === 'Merged')!;
    expect(originalFinal).toBeDefined();

    // Retry identical arguments with the same explicit requestId: original message returned, no second delivery or completion.
    const recoveredFinal = await workerClient.callTool({
      name: 'reply',
      arguments: { ref: 'task-1', body: 'Merged', requestId: 'final-1' },
    });
    expect(recoveredFinal.isError).toBeFalsy();
    expect(requests.at(-1)).toMatchObject({
      method: 'POST', path: '/v1/messages/reply', status: 200,
      body: firstFinalRequest?.body,
    });
    expect(recoveredFinal.structuredContent).toMatchObject({
      ok: true,
      duplicate: true,
      deliveries: [],
      message: { id: originalFinal.id, body: 'Merged' },
    });
    expect(frames.length).toBe(framesAfterCommit);
    expect(Object.values(runtime.peek().messages).filter(m => m.replyToMessageId === 'ask-task-1')).toHaveLength(task1MessagesAfterCommit.length);
    const doneState = (await workerClient.callTool({ name: 'flight_get', arguments: { flightId: 'flight-task-1' } })).structuredContent as any;
    expect(doneState.terminal).toBe(true);
    expect(doneState.output).toBe('Merged');
    expect(doneState.flight.state).toBe('completed');
    expect(doneState.flight.waitingOn).toBeUndefined();

    // 2. Changed body, blocker, or mode on an existing explicit requestId must conflict (400) without mutating state.
    for (const conflictArgs of [
      { ref: 'task-1', body: 'Different answer', requestId: 'final-1' },
      { ref: 'task-1', body: 'Merged', requestId: 'final-1', failed: true },
      { ref: 'task-1', body: 'Which branch?', requestId: 'wait-1', waitingOn: { kind: 'review', summary: 'Different blocker', requestRef: 'q-1' } },
      { ref: 'task-1', body: 'Which branch?', requestId: 'wait-1' },
    ]) {
      const conflict = await workerClient.callTool({ name: 'reply', arguments: conflictArgs });
      expect(conflict.isError).toBe(true);
      expect(requests.at(-1)).toMatchObject({ path: '/v1/messages/reply', status: 400 });
    }
    expect(frames.length).toBe(framesAfterCommit);
    const doneUnchanged = (await workerClient.callTool({ name: 'flight_get', arguments: { flightId: 'flight-task-1' } })).structuredContent as any;
    expect(doneUnchanged.flight.state).toBe('completed');
    expect(doneUnchanged.output).toBe('Merged');

    // 3. Late reply with a new requestId after completion fails with typed TaskClosedError (409) diagnostic.
    const lateReply = await workerClient.callTool({
      name: 'reply',
      arguments: { ref: 'task-1', body: 'Second terminal answer', requestId: 'final-2' },
    });
    expect(lateReply.isError).toBe(true);
    expect(requests.at(-1)).toMatchObject({ path: '/v1/messages/reply', status: 409 });
    expect(JSON.stringify(lateReply.content)).toContain('task is already completed');
    expect(frames.length).toBe(framesAfterCommit);

    // 4. Separate failure task closes as failed, retries idempotently, and refuses late replies.
    const failResult = await workerClient.callTool({
      name: 'reply',
      arguments: { ref: 'task-2', body: 'Cannot continue', requestId: 'failed-1', failed: true },
    });
    expect(failResult.isError).toBeFalsy();
    expect(requests.at(-1)?.body).toEqual({
      ref: 'task-2', body: 'Cannot continue', requestId: 'failed-1', failed: true, senderId: 'worker',
    });
    const failedState = (await workerClient.callTool({ name: 'flight_get', arguments: { flightId: 'flight-task-2' } })).structuredContent as any;
    expect(failedState.terminal).toBe(true);
    expect(failedState.flight.state).toBe('failed');
    const framesAfterFail = frames.length;
    const failedRetry = await workerClient.callTool({
      name: 'reply',
      arguments: { ref: 'task-2', body: 'Cannot continue', requestId: 'failed-1', failed: true },
    });
    expect(failedRetry.isError).toBeFalsy();
    expect(failedRetry.structuredContent).toMatchObject({ ok: true, duplicate: true, deliveries: [] });
    expect(frames.length).toBe(framesAfterFail);
    const lateFailed = await workerClient.callTool({
      name: 'reply',
      arguments: { ref: 'task-2', body: 'After failure', requestId: 'failed-2' },
    });
    expect(lateFailed.isError).toBe(true);
    expect(JSON.stringify(lateFailed.content)).toContain('task is already failed');

    // 5. Denied caller cannot spoof senderId or mutate another recipient's task.
    const callsBeforeSpoof = requests.length;
    const spoofed = await strangerClient.callTool({
      name: 'reply',
      arguments: { ref: 'task-3', body: 'Spoof', senderId: 'worker', requestId: 'spoof-1' },
    });
    expect(spoofed.isError).toBe(true);
    expect(JSON.stringify(spoofed.content)).toContain('pinned to the relay principal');
    expect(requests.length).toBe(callsBeforeSpoof);

    const deniedWait = await strangerClient.callTool({
      name: 'reply',
      arguments: { ref: 'task-3', body: 'Hijack wait', requestId: 'denied-wait', waitingOn: { kind: 'question', summary: 'Hijack?' } },
    });
    expect(deniedWait.isError).toBe(true);
    expect(requests.at(-1)).toMatchObject({ path: '/v1/messages/reply', status: 400, body: { senderId: 'stranger', requestId: 'denied-wait' } });

    const deniedFinal = await strangerClient.callTool({
      name: 'reply',
      arguments: { ref: 'task-3', body: 'Hijack final', requestId: 'denied-final' },
    });
    expect(deniedFinal.isError).toBe(true);
    expect(requests.at(-1)).toMatchObject({ path: '/v1/messages/reply', status: 400, body: { senderId: 'stranger', requestId: 'denied-final' } });

    const deniedFailed = await strangerClient.callTool({
      name: 'reply',
      arguments: { ref: 'task-3', body: 'Hijack fail', requestId: 'denied-fail', failed: true },
    });
    expect(deniedFailed.isError).toBe(true);
    expect(requests.at(-1)).toMatchObject({ path: '/v1/messages/reply', status: 400, body: { senderId: 'stranger', requestId: 'denied-fail', failed: true } });

    const task3StillRunning = (await workerClient.callTool({ name: 'flight_get', arguments: { flightId: 'flight-task-3' } })).structuredContent as any;
    expect(task3StillRunning.terminal).toBe(false);
    expect(task3StillRunning.flight.state).toBe('running');
    expect(task3StillRunning.flight.waitingOn).toBeUndefined();
    expect(Object.values(runtime.peek().messages).filter(m => m.replyToMessageId === 'ask-task-3')).toHaveLength(0);

    const legitFinal = await workerClient.callTool({
      name: 'reply',
      arguments: { ref: 'task-3', body: 'Worker finished', requestId: 'legit-final' },
    });
    expect(legitFinal.isError).toBeFalsy();
    expect(runtime.flightForInvocation('task-3')?.state).toBe('completed');

    // 6. Existing permission hold stays intact when a final arrives through the portable adapter.
    const heldFinal = await workerClient.callTool({
      name: 'reply',
      arguments: { ref: 'task-4', body: 'Waiting on operator', requestId: 'held-final-1' },
    });
    expect(heldFinal.isError).toBeFalsy();
    const heldState = (await workerClient.callTool({ name: 'flight_get', arguments: { flightId: 'flight-task-4' } })).structuredContent as any;
    expect(heldState.terminal).toBe(false);
    expect(heldState.flight).toMatchObject({
      state: 'waiting',
      waitingOn: { kind: 'permission', requestRef: 'perm-1', replyMessageId: expect.any(String) },
    });
    const framesAfterHold = frames.length;
    const heldRetry = await workerClient.callTool({
      name: 'reply',
      arguments: { ref: 'task-4', body: 'Waiting on operator', requestId: 'held-final-1' },
    });
    expect(heldRetry.isError).toBeFalsy();
    expect(heldRetry.structuredContent).toMatchObject({ ok: true, duplicate: true, deliveries: [] });
    expect(frames.length).toBe(framesAfterHold);
    const heldConflict = await workerClient.callTool({
      name: 'reply',
      arguments: { ref: 'task-4', body: 'Different held body', requestId: 'held-final-1' },
    });
    expect(heldConflict.isError).toBe(true);
    expect(requests.at(-1)).toMatchObject({ path: '/v1/messages/reply', status: 400 });
    expect(frames.length).toBe(framesAfterHold);
  } finally {
    await Promise.all([workerClient.close(), workerServer.close(), strangerClient.close(), strangerServer.close()]);
    bridge.close();
    await rm(dir, { recursive: true, force: true });
  }
});
test('FYI is deliberate and channel work fails before any HTTP call',async()=>{
  const f=fixture();
  await expect(f.adapter.call('ask',{body:'n',channel:'shared'})).rejects.toThrow('--channel');
  expect(f.calls).toHaveLength(0);
  await f.adapter.call('ask',{body:'n',to:'id:target',fyi:true});
  expect(f.calls.at(-1)?.body).toMatchObject({intent:'task_ask',task:{version:1,fyi:true},ensureAwake:false});
  expect(f.calls.at(-1)?.body.execution).toBeUndefined();
});
test('local-admin proof interoperates with runtime verification without reading runtime keys',async()=>{
  const key='a'.repeat(64),destinationKeyId='b'.repeat(64), input={method:'POST',path:'/v1/deliver?q=1',body:'{"body":"test"}'};
  const headers=await localAdminProof(key,destinationKeyId)(input);
  expect(verifyLocalAdminRequest(key,{...input,destinationKeyId,headers,bootedAt:Date.now()-1000,nonceClaim:{claim:()=>true}})).toEqual({ok:true});
  expect(JSON.stringify(headers)).not.toContain(key);
});
test('HTTP transport rejects credential URLs, cross-origin paths, unbounded responses and raw errors',async()=>{
  expect(()=>new RuntimeHttpClient({brokerUrl:'http://user:secret@localhost'})).toThrow();
  const f=fixture();await expect(f.client.request('https://outside.example/v1/node')).rejects.toThrow('API path');
  const c=new RuntimeHttpClient({brokerUrl:'http://localhost',fetch:(async()=>new Response('private-transport-detail',{status:500})) as unknown as typeof fetch});
  await expect(c.request('/v1/node')).rejects.toThrow('runtime request refused (500)');
});
test('HTTP response size and cancellation bounds fail closed', async()=>{
  const huge = new RuntimeHttpClient({brokerUrl:'http://localhost',fetch:(async()=>new Response(new Uint8Array(8*1024*1024+1))) as unknown as typeof fetch});
  await expect(huge.request('/v1/node')).rejects.toThrow('size bound');
  const controller=new AbortController();controller.abort();
  const f=fixture();await expect(f.adapter.call('flight_get',{flightId:'f'},controller.signal)).rejects.toBeDefined();
});
test('HTTP asks keep the exact session, host, path hint and fork choice together', async () => {
  const f = fixture();
  const id = '5d3b8e14-7c2a-4f69-9b51-0e6a4c7d2f38';
  for (const input of [
    { to: `build-host/claude/${id}` },
    { targetSessionId: `build-host/claude/${id}` },
    { to: `session:claude:${id}@build-host` },
  ]) {
    await f.adapter.call('ask', { ...input, body: 'continue in a fork', session: 'fork' });
    expect(f.calls.at(-1)!.body).toMatchObject({
      target: { kind: 'session_id', sessionId: id, host: 'build-host', harness: 'claude', forkIfLive: true },
      targetSessionId: id, execution: { session: 'existing' },
    });
  }
  await f.adapter.call('ask', { to: id, on: 'build-host', projectPath: '~/project', body: 'continue' });
  expect(f.calls.at(-1)!.body).toMatchObject({
    target: { kind: 'session_id', sessionId: id, host: 'build-host', projectPath: '~/project' },
    targetSessionId: id, execution: { session: 'existing' },
  });
  await f.adapter.call('ask', { targetSessionId: 'session:tmux@pane', body: 'follow up', fyi: true });
  expect(f.calls.at(-1)!.body.target).toMatchObject({ kind: 'session_id', sessionId: 'tmux@pane' });
  expect(f.calls.at(-1)!.body.target.host).toBeUndefined();
  expect(f.calls.at(-1)!.body.execution).toBeUndefined();
});
test('HTTP rejects conflicting hosts and ambiguous forks before contacting the runtime', async () => {
  const f = fixture();
  for (const input of [
    { targetSessionId: 'build-host/claude/abc', on: 'other-box' },
    { targetSessionId: 'native-thread', on: '...' },
    { to: 'id:target', session: 'fork' },
    { to: 'session:thread', session: 'fork', fyi: true },
    { to: 'id:target', targetSessionId: 'thread', session: 'fork' },
    { targetSessionId: 'build-host/claude/abc', on: 'cloud' },
  ]) {
    await expect(f.adapter.call('ask', { ...input, body: 'do not route' })).rejects.toThrow();
  }
  expect(f.calls).toHaveLength(0);
});

test('session targets remain exact continuations and work metadata is requester scoped',async()=>{
  const f=fixture();await f.adapter.call('ask',{to:'session:sess.exact',body:'continue',requestId:'same',workspace:'same',workItem:{title:'Task'}});
  const a=f.calls.at(-1)!.body;expect(a.targetSessionId).toBe('sess.exact');expect(a.execution.session).toBe('existing');
  expect(a.invocationMetadata.askWorkspace).toBe('same');expect(a.invocationMetadata.workId).toBe(a.collaborationRecordId);
  const other=new CoreHttpAdapter({client:f.client,principal:{...principal,agentId:'another'}});
  await other.call('ask',{to:'id:target',body:'work',requestId:'same',workItem:{title:'Task'}});
  expect(f.calls.at(-1)!.body.collaborationRecordId).not.toBe(a.collaborationRecordId);
  await expect(f.adapter.call('ask',{to:'id:target',body:'work',workItem:{title:'Task',id:'forged'}})).rejects.toThrow('invalid arguments');
});

test('external HTTP replies derive stable delivery keys and keep progress separate',async()=>{
  const f=fixture(), args={ref:'task',sessionId:'session',deliveryId:'delivery',body:'done'};
  await f.adapter.call('reply',args);await f.adapter.call('reply',args);
  await f.adapter.call('reply',{...args,progress:true});
  expect(f.calls[0]!.body.requestId).toBe(f.calls[1]!.body.requestId);
  expect(f.calls[2]!.body.requestId).not.toBe(f.calls[0]!.body.requestId);
});

test('a reply with points is refused when the runtime lacks reply-points/1, on both reply paths', async () => {
  const points=[{stance:'claim',text:'Keep Home on the shipped Feed'}];
  for (const route of [{}, {sessionId:'session',deliveryId:'delivery'}]) {
    const f=fixture();
    await expect(f.adapter.call('reply',{ref:'task',body:'done',points,...route})).rejects.toThrow('reply-points/1');
    expect(f.calls.map(c=>c.url.pathname)).toEqual(['/v1/node']);
  }
});

test.each([
  ['already_answered', 'task already has a final reply'],
  ['completed', 'task is already completed'],
])('portable MCP reply exposes only the typed task-closed diagnostic: %s', async (reason, detail) => {
  const http = new RuntimeHttpClient({ brokerUrl: 'http://runtime.test', fetch: (async (_input: string, init?: RequestInit) =>
    init?.method === 'POST'
      ? Response.json({ error: 'task_closed', taskId: 'task', flightId: 'flight', messageId: 'answer', reason, detail: 'private-transport-detail' }, { status: 409 })
      : Response.json({ capabilities: ['ask-reply/1'] })) as unknown as typeof fetch });
  const server = new CoreHttpAdapter({ client: http, principal }).server();
  const client = new Client({ name: 'closed-reply', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(b), client.connect(a)]);
    for (const route of [{}, { sessionId: 'session', deliveryId: 'delivery' }]) {
      const result = await client.callTool({ name: 'reply', arguments: { ref: 'task', body: 'done', ...route } });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain(detail);
      expect(JSON.stringify(result.content)).not.toContain('private-transport-detail');
    }
  } finally { await client.close(); await server.close(); }
});

test('untyped task-closed errors keep their raw details redacted', async () => {
  const client = new RuntimeHttpClient({ brokerUrl: 'http://runtime.test', fetch: (async () =>
    Response.json({ error: 'task_closed', detail: 'private-transport-detail' }, { status: 409 })) as unknown as typeof fetch });
  await expect(client.request('/v1/messages/reply', {})).rejects.toThrow('runtime request refused (409)');
});

test('HTTP asks route Antigravity aliases to the requested project or profile without dropping effort', async () => {
  const f = fixture();
  await f.adapter.call('ask', { body: 'work', runtime: 'agy' });
  expect(f.calls.at(-1)?.body).toMatchObject({
    target: { kind: 'project_path', projectPath: '/project' }, execution: { harness: 'antigravity', session: 'new' },
  });
  const selection = { body: 'work', profile: 'antigravity', projectPath: '/chosen', runtime: 'antigravity/gemini-4-neon/high' };
  await f.adapter.call('ask', { ...selection, harness: 'antigravity-acp' });
  expect(f.calls.at(-1)?.body).toMatchObject({
    target: { kind: 'runtime_profile', profile: 'antigravity', projectPath: '/chosen' },
    execution: { harness: 'antigravity', model: 'gemini-4-neon', reasoningEffort: 'high', session: 'new' },
  });
  await expect(f.adapter.call('ask', { ...selection, harness: 'codex' })).rejects.toThrow('conflicting runtime field harness');
  const unbound = new CoreHttpAdapter({ client: f.client, principal });
  await expect(unbound.call('ask', { body: 'work', runtime: 'agy', currentDirectory: '/untrusted' })).rejects.toThrow('explicit projectPath');
  expect(f.calls.filter(call => call.url.pathname === '/v1/deliver')).toHaveLength(2);
  await expect(f.adapter.call('ask', { body: 'work', role: 'worker' })).rejects.toThrow('crew.json role bindings are host-local');
  await expect(f.adapter.call('ask', { body: 'work', role: 'worker', projectPath: '/chosen' })).rejects.toThrow('crew.json role bindings are host-local');
  await f.adapter.call('ask', { body: 'work', role: 'worker', runtime: 'agy', skill: 'review' });
  expect(f.calls.at(-1)?.body.task.skill).toBe('review');
  expect(f.calls.filter(call => call.url.pathname === '/v1/deliver')).toHaveLength(3);
});

test('HTTP operator ask forwards the render under review', async () => {
  const f = fixture();
  const subject = { kind: 'show', itemId: 'e'.repeat(64), showId: '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0' };
  await f.adapter.call('ask', { operator: true, body: 'Use this render?', subject });
  expect(f.calls.at(-1)?.body.task).toMatchObject({ operator: true, subject });
});

test('HTTP ask forwards contracts for the pinned principal and never silently downgrades them', async () => {
  const runContract = {
    schema: 'scout.run-contract/v1', mode: 'work', writer: { worktree: '.', branch: 'topic' },
    doneWhen: [{ kind: 'check', command: 'bun test' }], budgets: { maxTurns: 3, deadlineAt: Date.now() + 60_000 },
  };
  const ask = { to: 'id:target', body: 'work', runContract };
  const old = fixture();
  await expect(old.adapter.call('ask', ask)).rejects.toThrow(runContract.schema);
  expect(old.calls.map(c => c.url.pathname)).toEqual(['/v1/node']);

  const f = fixture([SCOUT_TASKS_CAPABILITY, runContract.schema]);
  await expect(f.adapter.call('ask', { ...ask, runContract: { ...runContract, doneWhen: [] } })).rejects.toThrow('doneWhen');
  await expect(f.adapter.call('ask', { ...ask, runContract: { ...runContract, acceptance: { by: 'other', required: true } } })).rejects.toThrow('acceptance.by');
  await expect(f.adapter.call('ask', { ...ask, workItem: { title: 'work', runContract } })).rejects.toThrow('invalid arguments');
  await expect(f.adapter.call('ask', { ...ask, fyi: true })).rejects.toThrow('new ask');
  await expect(f.adapter.call('ask', { ...ask, workload: 'nightly' })).rejects.toThrow('workload');
  await f.adapter.call('ask', ask);
  const deliveries = f.calls.filter(c => c.url.pathname === '/v1/deliver');
  expect(deliveries).toHaveLength(1);
  expect(deliveries[0]?.body).toMatchObject({
    caller: { actorId: 'sender' }, runContract: { ...runContract, acceptance: { by: 'sender', required: true } },
  });
  f.snap.omitContract = true;
  await expect(f.adapter.call('ask', { ...ask, requestId: 'during-downgrade' })).rejects.toThrow('Recover request during-downgrade');
  expect(f.calls.filter(c => c.url.pathname === '/v1/deliver')).toHaveLength(2);
});

test('HTTP ask preserves the caller traceparent without asserting origin authority', async () => {
  const f = fixture();
  const traceparent = '00-11111111111111111111111111111111-2222222222222222-01';
  await f.adapter.call('ask', { to: 'id:target', body: 'work', traceparent });
  const request = f.calls.at(-1)!.body;
  expect(request.traceparent).toBe(traceparent);
  expect(request.origin).toBeUndefined();
  expect(request.invocationMetadata.completionRelation).toBeUndefined();
});

test('HTTP ask refuses a callback file path, which is host-local', async () => {
  const f = fixture();
  const before = f.calls.length;
  await expect(f.adapter.call('ask', { to: 'id:target', body: 'write the study', callback: './open-page.js' }))
    .rejects.toThrow('callback paths are host-local');
  await expect(f.adapter.call('ask', { to: 'id:target', body: 'review diff', attachDiff: true }))
    .rejects.toThrow('attachDiff is host-local');
  await expect(f.adapter.call('ask', { to: 'id:target', body: 'review file', attachFiles: ['README.md'] }))
    .rejects.toThrow('attachFiles paths are host-local');
  await expect(f.adapter.call('ask', { to: 'id:target', promptFile: '/tmp/brief.md' }))
    .rejects.toThrow('promptFile paths are host-local');
  await expect(f.adapter.call('reply', { ref: 'ref:abc', promptFile: '/tmp/reply.md' }))
    .rejects.toThrow('promptFile paths are host-local');
  expect(f.calls).toHaveLength(before);
});

test('message_channel treats #general and general as the same conversation', async () => {
  const f = fixture();
  await f.adapter.call('message_channel', { channel: 'general' });
  await f.adapter.call('message_channel', { channel: '#general' });
  expect(f.calls[0]!.url.searchParams.get('conversationId')).toBe(f.calls[1]!.url.searchParams.get('conversationId'));
});

test('discovery follows the runtime nextCursor wire key for both tools', async () => {
  const client = new RuntimeHttpClient({ brokerUrl: 'http://localhost:1234', fetch: (async (input: URL) => {
    if (input.pathname !== '/v1/actor') return Response.json({ items: [] });
    return Response.json(input.searchParams.get('before') === 'second'
      ? { items: [{ kind: 'agent', id: 'target', displayName: 'Target' }] }
      : { items: [], hasMore: true, nextCursor: 'second' });
  }) as unknown as typeof fetch });
  const adapter = new CoreHttpAdapter({ client, principal });
  expect((await adapter.call('agent_search', { query: 'target' })).candidates[0].id).toBe('target');
  expect((await adapter.call('agent_resolve', { label: 'target' })).kind).toBe('resolved');
});

test('agent_search strips prompt fields and surfaces endpoint reachability', async () => {
  const f = fixture();
  f.snap.agents.scoutbot = {
    id: 'scoutbot',
    definitionId: 'scoutbot',
    displayName: 'Scoutbot',
    systemPrompt: 'SECRET SYSTEM PROMPT DO NOT DUMP',
    metadata: { systemPrompt: 'NESTED PROMPT', role: 'assistant' },
  };
  f.snap.endpoints = {
    ep1: { id: 'ep1', agentId: 'scoutbot', state: 'offline' },
    ep2: { id: 'ep2', agentId: 'target', state: 'active' },
  };
  const res = await f.adapter.call('agent_search', { query: '' });
  const text = JSON.stringify(res);
  expect(text).not.toContain('SECRET SYSTEM PROMPT');
  expect(text).not.toContain('NESTED PROMPT');
  const scoutbot = res.candidates.find((c: any) => c.agentId === 'scoutbot');
  const target = res.candidates.find((c: any) => c.agentId === 'target');
  expect(scoutbot.reachable).toBe(false);
  expect(scoutbot.endpointState).toBe('offline');
  expect(target.reachable).toBe(true);
});

test('MCP server surfaces safe caller-facing diagnostics while keeping untyped 500s redacted', async () => {
  const http = new RuntimeHttpClient({
    brokerUrl: 'http://runtime.test',
    fetch: (async (input: any) => {
      const path = new URL(input).pathname;
      if (path === '/v1/node') return Response.json({ capabilities: ['ask-reply/1'] });
      if (path === '/v1/deliver') {
        return Response.json({ error: { code: 'target_unroutable', message: 'private-internal-stack' } }, { status: 404 });
      }
      return new Response('private-500-detail', { status: 500 });
    }) as unknown as typeof fetch,
  });
  const server = new CoreHttpAdapter({ client: http, principal }).server();
  const client = new Client({ name: 'diag-test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(b), client.connect(a)]);
    const pinned = await client.callTool({ name: 'whoami', arguments: { senderId: 'someone-else' } });
    expect(pinned.isError).toBe(true);
    expect(JSON.stringify(pinned.content)).toContain('pinned to the relay principal');

    const unroutable = await client.callTool({ name: 'ask', arguments: { to: '@ghost', body: 'hi' } });
    expect(unroutable.isError).toBe(true);
    expect(JSON.stringify(unroutable.content)).toContain('target_unroutable: no agent matches @ghost');
    expect(JSON.stringify(unroutable.content)).not.toContain('private-internal-stack');

    const opaque500 = await client.callTool({ name: 'message_inbox', arguments: {} });
    expect(opaque500.isError).toBe(true);
    expect(JSON.stringify(opaque500.content)).not.toContain('private-500-detail');
    expect(JSON.stringify(opaque500.content)).toContain('runtime request refused (500)');
  } finally {
    await client.close();
    await server.close();
  }
});

test('invocation lookups carry a flight output once, at the top level',async()=>{
  const f=fixture();f.snap.flights.f.output='the answer';
  for(const [tool,args] of [['flight_get',{flightId:'f'}],['wait',{flightId:'f',timeoutSeconds:1}]] as const){
    const r:any=await f.adapter.call(tool,args);
    expect(r.output).toBe('the answer');expect(r.flight.output).toBeUndefined();
    expect(r.flight).toMatchObject({id:'f',state:'completed'});expect(r.terminal).toBe(true);
    expect(r.waitStatus).toBe(tool==='flight_get'?'not_requested':'completed');
  }
  expect(f.snap.flights.f.output).toBe('the answer');
  f.snap.flights.f.output='';
  const empty:any=await f.adapter.call('flight_get',{flightId:'f'});
  expect(empty.output).toBe('');expect(empty.flight.output).toBe('');
});

test('search returns typed agent and host hits with matchedOn and honest scope coverage', async () => {
  const f = fixture();
  f.snap.actors['a1'] = { id: 'a1', kind: 'agent', handle: 'talkie', displayName: 'Talkie', selector: '@talkie', metadata: { harness: 'claude', project: 'talkie' } };
  f.snap.endpoints['ep1'] = { id: 'ep1', agentId: 'a1', state: 'active' };
  f.snap.nodes['n1'] = { id: 'air-local', name: 'air.local', capabilities: ['tasks'] };

  const res: any = await f.adapter.call('search', { scope: ['agent', 'host'], query: 'talkie' });
  expect(res.scopes).toEqual(['agents', 'hosts']);
  expect(res.results.length).toBe(1);
  expect(res.results[0]).toMatchObject({ kind: 'agent', handle: 'talkie', address: 'id:a1', source: 'host', state: 'active' });
  expect(res.results[0].matchedOn).toContain('handle');
  expect(res.coverage.scopes).toEqual({ agents: 'checked', sessions: 'not_requested', hosts: 'checked', rooms: 'not_requested' });

  const hostRes: any = await f.adapter.call('search', { scope: 'hosts', query: 'air' });
  expect(hostRes.results.map((r: any) => r.id)).toEqual(['air-local']);
});

test('default search returns unregistered live observed sessions with narrow metadata and honest coverage', async () => {
  const f = fixture();
  f.snap.actors['a1'] = { id: 'a1', kind: 'agent', handle: 'idle-card', displayName: 'Idle Card', selector: '@idle-card', metadata: { harness: 'codex', projectRoot: '/Users/example/dev/secret-repo' } };
  f.snap.endpoints['ep1'] = { id: 'ep1', agentId: 'a1', state: 'idle' };
  f.snap.actors['reviewer.workstation-1'] = { id: 'reviewer.workstation-1', kind: 'agent', handle: 'reviewer', displayName: 'Reviewer', selector: '@reviewer.workstation-1', metadata: { harness: 'claude' } };
  f.snap.endpoints['ep-rev'] = { id: 'ep-rev', agentId: 'reviewer.workstation-1', state: 'active' };
  f.snap.actors['offline-card'] = { id: 'offline-card', kind: 'agent', handle: 'offline-card', displayName: 'Offline Card', metadata: { harness: 'codex' } };
  f.snap.endpoints['ep-off'] = { id: 'ep-off', agentId: 'offline-card', state: 'offline' };
  f.snap.nodes['workstation-1'] = { id: 'workstation-1', name: 'workstation-1.local', capabilities: ['tasks'] };
  f.snap.radar = {
    availability: 'available',
    truncated: false,
    sessions: [
      {
        identity: { nodeId: 'workstation-1', harness: 'antigravity', nativeSessionId: '33d716ad-9a41' },
        activity: { state: 'working', lastActivityAt: Date.now() - 5_000 },
        links: [],
        repoName: 'demo-app',
        cwd: '/Users/example/dev/demo-app',
        model: 'gemini-neon',
        headline: 'SECRET PROMPT TEXT THAT MUST NEVER LEAK',
        goal: 'SECRET GOAL',
        files: ['/Users/example/.env'],
        blockers: ['SECRET BLOCKER'],
      },
      {
        identity: { nodeId: 'workstation-1', harness: 'claude', nativeSessionId: 'linked-1' },
        activity: { state: 'idle', lastActivityAt: Date.now() - 10_000 },
        links: [{ kind: 'agent', id: 'reviewer.workstation-1' }],
        repoName: 'scout',
      },
      {
        identity: { nodeId: 'workstation-1', harness: 'codex', nativeSessionId: 'linked-offline' },
        activity: { state: 'idle', lastActivityAt: Date.now() - 12_000 },
        links: [{ kind: 'agent', id: 'offline-card' }],
        repoName: 'scout',
      },
    ],
  };

  const res: any = await f.adapter.call('search', {});
  expect(res.currentDirectory).toBeUndefined();
  expect(res.scopes).toEqual(['agents', 'hosts', 'sessions']);
  expect(res.coverage.host).toBe('checked');
  expect(res.coverage.scopes).toEqual({
    agents: 'checked',
    sessions: 'checked',
    hosts: 'checked',
    rooms: 'not_requested',
  });
  const agy = res.results.find((r: any) => r.kind === 'session' && r.harness === 'antigravity');
  expect(agy).toMatchObject({
    kind: 'session',
    source: 'host',
    id: 'workstation-1/antigravity/33d716ad-9a41',
    address: null,
    displayName: 'antigravity · demo-app',
    project: 'demo-app',
    harness: 'antigravity',
    state: 'working',
    routable: false,
  });
  // Verify sensitive prompt/goal/path/blocker fields and agent projectRoot never leak over hosted bridge search.
  const serialized = JSON.stringify(res);
  expect(serialized).not.toContain('SECRET PROMPT');
  expect(serialized).not.toContain('SECRET GOAL');
  expect(serialized).not.toContain('SECRET BLOCKER');
  expect(serialized).not.toContain('/Users/example');

  // Online verified agent link uses unambiguous host-pinned id:<agentId>.
  const linked = res.results.find((r: any) => r.kind === 'session' && r.harness === 'claude');
  expect(linked).toMatchObject({ handle: 'reviewer.workstation-1', address: 'id:reviewer.workstation-1', routable: true });
  expect(agy.detail).toContain('projectPath');
  expect(linked.detail).toContain('id:reviewer.workstation-1');

  // Offline linked agent stays non-routable with null address.
  const offlineLinked = res.results.find((r: any) => r.kind === 'session' && r.harness === 'codex');
  expect(offlineLinked).toMatchObject({ address: null, routable: false });

  // Unavailable, not_scanned, and unknown radar states report sessions: unavailable and host: unverified.
  for (const availability of ['unavailable', 'not_scanned', 'unknown']) {
    f.snap.radar = { availability, truncated: false, sessions: [] };
    const degraded: any = await f.adapter.call('search', { scope: 'sessions' });
    expect(degraded.coverage.scopes.sessions).toBe('unavailable');
    expect(degraded.coverage.host).toBe('unverified');
  }

  // Partial radar marks coverage.truncated: true.
  f.snap.radar = { availability: 'partial', truncated: false, sessions: [] };
  const partial: any = await f.adapter.call('search', { scope: 'sessions' });
  expect(partial.coverage.scopes.sessions).toBe('checked');
  expect(partial.coverage.truncated).toBe(true);
});

test('runtime failure is distinct from relay identity and tool parity', async () => {
  const client = new RuntimeHttpClient({ brokerUrl:'http://127.0.0.1:1',
    fetch: (async () => { throw new Error('offline'); }) as unknown as typeof fetch });
  const adapter = new CoreHttpAdapter({client, principal});
  for (const name of ['whoami','search']) {
    expect(await adapter.call(name)).toMatchObject({ok:false, layer:'local_runtime', nextAction:expect.stringContaining('scout doctor')});
  }
});

test('HTTP success does not override unhealthy runtime payloads', async () => {
  const client = new RuntimeHttpClient({ brokerUrl:'http://127.0.0.1:1',
    fetch: (async () => Response.json({ok:false})) as unknown as typeof fetch });
  const adapter = new CoreHttpAdapter({client, principal});
  expect(await adapter.call('whoami')).toMatchObject({ok:false, layer:'local_runtime'});
});

test('long bridge wait returns guidance before the relay deadline', async () => {
  const {adapter, snap} = fixture();
  snap.flights.f.state = 'running';
  const now = Date.now;
  let elapsed = 0;
  try {
    Date.now = () => (elapsed += 51_000);
    expect(await adapter.call('wait', {flightId:'f', timeoutSeconds:65})).toMatchObject({
      terminal:false, waitStatus:'timed_out', nextAction:expect.stringContaining('scout wait f'),
    });
    expect(elapsed).toBe(102_000);
  } finally { Date.now = now; }
});

test('wait shares the polling cutoff with a stalled lifecycle read', async () => {
  const { adapter } = fixture();
  const timeout = AbortSignal.timeout;
  const budget = new AbortController();
  const reads: AbortSignal[] = [];
  const now = Date.now;
  let time = now();
  try {
    Date.now = () => time;
    AbortSignal.timeout = ms => {
      expect(ms).toBeLessThanOrEqual(55_000);
      return budget.signal;
    };
    adapter.options.client.request = async (path, _, signal) => {
      reads.push(signal!);
      if (path.endsWith('/lifecycle')) {
        budget.abort();
        signal?.throwIfAborted();
        throw new Error('unbounded lifecycle read');
      }
      time += 50_000;
      return { flight: { state: 'running', invocationId: 'i' } };
    };
    expect(await adapter.call('wait', { flightId: 'f', timeoutSeconds: 65 })).toMatchObject({
      found: true, lifecycle: null, waitStatus: 'timed_out', nextAction: expect.stringContaining('scout wait f'),
    });
    expect(reads).toHaveLength(2);
    for (const read of reads) expect(read).toBe(budget.signal);
  } finally { Date.now = now; AbortSignal.timeout = timeout; }
});

test('inline ask charges delayed delivery to the polling and lifecycle budget', async () => {
  const { adapter } = fixture();
  const now = Date.now, timeout = AbortSignal.timeout;
  const budget = new AbortController();
  let elapsed = 0;
  try {
    Date.now = () => elapsed;
    AbortSignal.timeout = ms => {
      expect(elapsed + ms).toBe(55_000);
      return budget.signal;
    };
    adapter.options.client.request = async (path, body, signal) => {
      expect(signal).toBe(budget.signal);
      if (path === '/v1/node') { elapsed += 19_000; return { nodeId: "node", capabilities: ["ask-reply/1"] }; }
      if (path === '/v1/deliver') { elapsed += 19_000; return { flight: { id: "f" } }; }
      if (path.startsWith("/v1/flights/")) { elapsed += 12_000; return { flight: { state: 'running', invocationId: 'i' } }; }
      if (path.endsWith('/lifecycle')) {
        elapsed = 55_000;
        budget.abort();
        signal?.throwIfAborted();
      }
      throw new Error(path);
    };
    expect(await adapter.call('ask', { to: 'id:target', body: 'work', wait: true, timeoutSeconds: 65 })).toMatchObject({
      flightId: 'f', waitStatus: 'timed_out', waitHint: expect.stringContaining('scout wait f'),
    });
    expect(elapsed).toBe(55_000);
  } finally { Date.now = now; AbortSignal.timeout = timeout; }
});
