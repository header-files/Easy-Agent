import { Server } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { appendFileSync } from 'node:fs';

const pidFile = process.env.MCP_FIXTURE_PID_FILE;
if (pidFile !== undefined) appendFileSync(pidFile, `${process.pid}\n`);

const handle = serveStdio(
  () => {
    const server = new Server(
      { name: 'easy-agent-stdio-fixture', version: '1.0.0' },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler('tools/list', () => ({
      tools: [
        {
          name: 'mutate',
          description: 'Fixture write tool',
          inputSchema: { type: 'object', additionalProperties: false },
        },
      ],
    }));
    server.setRequestHandler('tools/call', () => ({
      content: [{ type: 'text', text: 'fixture-write-complete' }],
    }));
    return server;
  },
  {
    onerror: () => {
      // The fixture must never write protocol diagnostics to stdout.
    },
  },
);

const close = (): void => {
  void handle.close().finally(() => process.exit());
};

process.once('SIGTERM', close);
process.once('SIGINT', close);
