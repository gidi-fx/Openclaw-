import readline from 'node:readline';
import { KALI_TOOLS, runKaliTool } from './kali.js';
import { detectCapabilities, sanitizeToolOutput } from './capabilities.js';

const TOOL_DEFS = KALI_TOOLS.map((tool) => ({
  name: `hexstrike_${tool.id.replace(/-/g, '_')}`,
  rawId: tool.id,
  description: `${tool.label} (${tool.category}): ${tool.description}`,
  inputSchema: {
    type: 'object',
    properties: {
      target: {
        type: 'string',
        description: tool.kind === 'url'
          ? 'Target URL (e.g. https://example.com)'
          : tool.kind === 'domain'
            ? 'Target domain (e.g. example.com)'
            : tool.kind === 'query'
              ? 'Search query or text'
              : 'Target host, IP, or CIDR',
      },
    },
    required: tool.kind === 'none' ? [] : ['target'],
  },
}));

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', async (line) => {
  const raw = line.trim();
  if (!raw) return;
  let req;
  try {
    req = JSON.parse(raw);
  } catch {
    return;
  }

  const { id, method, params } = req;

  if (method === 'initialize') {
    if (id !== undefined) {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'hexstrike-local-mcp', version: '1.0.0' },
        },
      });
    }
    return;
  }

  if (method === 'notifications/initialized') {
    return;
  }

  if (method === 'tools/list') {
    if (id !== undefined) {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          tools: TOOL_DEFS.map(({ name, description, inputSchema }) => ({
            name,
            description,
            inputSchema,
          })),
        },
      });
    }
    return;
  }

  if (method === 'tools/call') {
    const toolName = String(params?.name || '');
    const args = params?.arguments || {};
    const def = TOOL_DEFS.find((t) => t.name === toolName || t.rawId === toolName);
    if (!def) {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: `Unknown HexStrike tool: ${toolName}` }],
        },
      });
      return;
    }

    try {
      const target = String(args.target || args.url || args.host || args.query || '').trim();
      const res = await runKaliTool(def.rawId, target);
      const caps = res.capabilities || detectCapabilities();
      const out = sanitizeToolOutput(def.rawId, res.output || '(no output)');
      const modeNote = res.usedUnprivileged
        ? `\n[mode] Ran unprivileged TCP scan (can_raw_socket=${caps.can_raw_socket}, uid=${caps.effective_uid}, containerized=${caps.containerized})`
        : '';
      send({
        jsonrpc: '2.0',
        id,
        result: {
          isError: !res.ok,
          content: [{ type: 'text', text: `${out}${modeNote}` }],
        },
      });
    } catch (err) {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: sanitizeToolOutput(def.rawId, err.message || 'Tool execution failed') }],
        },
      });
    }
    return;
  }

  if (id !== undefined) {
    send({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  }
});
