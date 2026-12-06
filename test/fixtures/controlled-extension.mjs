import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

const { url, name, capabilities } = JSON.parse(await readFile(new URL('fixture-config.json', import.meta.url), 'utf8'));
const endpoint = url + '/' + name;

export default {
  provides: capabilities,
  async start({ host, signal, execution }) {
    while (!signal.aborted) {
      const next = await fetch(endpoint, { signal });
      if (next.status === 204) {
        await delay(35, undefined, { signal });
        continue;
      }
      const { id, port, method, input } = await next.json();
      if (method === 'exit') process.exit(17);
      if (method === 'hang') {
        while (true) { /* Exercise the process watchdog. */ }
      }
      if (method === 'flood') process.stdout.write('x'.repeat(128 * 1024));
      if (method === 'memory') {
        const allocations = [];
        for (let index = 0; index < 64; index++) allocations.push(Buffer.alloc(16 * 1024 * 1024, 1));
        continue;
      }
      try {
        const result = port === 'execution'
          ? await execution(input.planner)[method](input.request, signal)
          : await host[port][method](input, signal);
        await fetch(endpoint, { method: 'POST', body: JSON.stringify({ id, result }), signal });
      } catch (error) {
        await fetch(endpoint, { method: 'POST', body: JSON.stringify({ id, error: error.code ?? error.message }), signal });
      }
    }
  },
};
