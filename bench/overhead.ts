/**
 * Fixed context cost of token-saver per request (o200k tokens, see bench.ts): tool definitions,
 * server instructions and the SessionStart reminder. Run: npm run overhead
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { encode } from 'gpt-tokenizer/encoding/o200k_base';
import { createServer, sessionContext } from '../src/server.js';

process.env.TOKEN_SAVER_NO_STATS = '1';
const root = mkdtempSync(path.join(tmpdir(), 'tsm-overhead-'));
const [a, b] = InMemoryTransport.createLinkedPair();
const client = new Client({ name: 'overhead', version: '0' });
await Promise.all([createServer(root).connect(a), client.connect(b)]);
const { tools } = await client.listTools();
const defs = encode(JSON.stringify(tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema })))).length;
const instr = encode(client.getInstructions() ?? '').length;
const session = encode(sessionContext('3 saved for this project, 1 global')).length;
console.log(`tool definitions  ${defs}`);
console.log(`instructions      ${instr}`);
console.log(`SessionStart hook ${session}`);
console.log(`total             ${defs + instr + session}`);
await client.close();
