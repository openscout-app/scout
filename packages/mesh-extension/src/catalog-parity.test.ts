import { expect, test } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { SCOUT_MCP_CORE_TOOL_NAMES } from '@openscout/protocol';
import { createScoutMcpServer } from '../../cli/src/mcp/scout-mcp.ts';
import { selectCoreTools } from './core-http-mcp.ts';
// Zod's stdio validator strips undeclared object keys; the portable HTTP
// adapter rejects them. Normalize that documented stronger HTTP policy
// plus annotations, retaining every actual type/enum/bound/required keyword.
function wire(value:unknown, stdio=false):unknown {
  if(Array.isArray(value))return value.map(item=>wire(item,stdio));
  if(value && typeof value==='object') {
    const result=Object.fromEntries(Object.entries(value).filter(([key])=>!['description','title'].includes(key)).map(([key,v])=>[key,wire(v,stdio)]));
    // Zod 4.6 emits nullable primitives as type arrays. Expand only the
    // type keyword, keeping any sibling constraints on the whole union.
    if (stdio && Array.isArray(result.type) && !Object.hasOwn(result, 'anyOf')) {
      result.anyOf = result.type.map((type: string) => ({ type }));
      delete result.type;
    }
    if(stdio && result.type==='object' && !Object.hasOwn(result,'additionalProperties'))result.additionalProperties=false;
    return result;
  }
  return value;
}
test('all core HTTP tool argument schemas retain the existing public core wire types',async()=>{
  const server=createScoutMcpServer({defaultCurrentDirectory:'/',env:{},toolFilter:n=>SCOUT_MCP_CORE_TOOL_NAMES.includes(n as never)});
  const client=new Client({name:'parity',version:'1'});const[a,b]=InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(a),client.connect(b)]);const current=(await client.listTools()).tools;
    expect(current.map(t=>t.name).sort()).toEqual([...SCOUT_MCP_CORE_TOOL_NAMES].sort());
    expect(selectCoreTools()).toHaveLength(SCOUT_MCP_CORE_TOOL_NAMES.length);
    for (const tool of selectCoreTools()) {
      const stdio = current.find(v => v.name === tool.name);
      expect({name:tool.name,schema:wire(tool.inputSchema),annotations:tool.annotations})
        .toEqual({name:tool.name,schema:wire(stdio?.inputSchema,true),annotations:stdio?.annotations});
    }
  } finally {await client.close();await server.close();}
});
