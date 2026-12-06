import type { ServerResponse } from 'node:http';
import { ProtocolError } from '@personal-agent/protocol';
import type { AuthorityClient } from '../storage/client.js';
import type { Change } from '../storage/store.js';

type Subscriber = { response: ServerResponse; epoch: string; seq: string; blockedAt?: number };

export class ChangeStream {
  private readonly clients = new Set<Subscriber>();
  private reading = false;
  private readonly timer = setInterval(() => void this.pump(), 50);
  private readonly heartbeat = setInterval(() => {
    for (const client of this.clients) {
      if (!client.response.writableNeedDrain) client.response.write(': keepalive\n\n');
    }
  }, 15_000);

  constructor(private readonly authority: AuthorityClient) {}

  async attach(response: ServerResponse, epoch: string, seq: string): Promise<void> {
    if (this.clients.size >= 32) throw new ProtocolError('RATE_LIMITED', 'Change stream connection limit reached', undefined, 1000);
    const initial = await this.authority.call('changes', [epoch, seq, 64]);
    if (response.destroyed) return;
    const client: Subscriber = { response, epoch, seq };
    this.clients.add(client);
    response.on('close', () => this.clients.delete(client));
    response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    response.flushHeaders();
    this.send(client, initial);
  }

  private send(client: Subscriber, changes: Change[]): void {
    if (client.response.writableNeedDrain) {
      client.blockedAt ??= Date.now();
      if (Date.now() - client.blockedAt >= 3000) client.response.destroy();
      return;
    }
    client.blockedAt = undefined;
    for (const change of changes) {
      if (BigInt(change.seq) <= BigInt(client.seq)) continue;
      const ready = client.response.write(`id: ${client.epoch}:${change.seq}\nevent: change\ndata: ${JSON.stringify(change)}\n\n`);
      client.seq = change.seq;
      if (!ready) return;
    }
  }

  private async pump(): Promise<void> {
    const first = this.clients.values().next().value;
    if (!first || this.reading) return;
    this.reading = true;
    try {
      const { epoch, minSeq } = await this.authority.call('header', []);
      let oldest: string | undefined;
      for (const client of this.clients) {
        if (client.epoch !== epoch || BigInt(client.seq) < BigInt(minSeq)) {
          client.response.end('event: reset-required\ndata: {}\n\n');
          this.clients.delete(client);
        } else if (oldest === undefined || BigInt(client.seq) < BigInt(oldest)) oldest = client.seq;
      }
      if (oldest === undefined) return;
      const batch = await this.authority.call('changes', [epoch, oldest, 64]);
      for (const client of this.clients) if (client.epoch === epoch) this.send(client, batch);
    } catch {
      if (this.authority.state !== 'READY') {
        for (const client of this.clients) client.response.end();
        this.clients.clear();
      }
    } finally {
      this.reading = false;
    }
  }

  close(): void {
    clearInterval(this.timer);
    clearInterval(this.heartbeat);
    for (const { response } of this.clients) response.end();
    this.clients.clear();
  }
}
