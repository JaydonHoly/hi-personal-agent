import { ProtocolError } from '@personal-agent/protocol';
import type { AuthorityClient } from '../storage/client.js';

export class WorkspaceInputLinks {
  private reading?: Promise<void>;
  private readonly timer: NodeJS.Timeout;

  constructor(private readonly spaces: ReadonlyMap<string, { authority: AuthorityClient }>) {
    this.timer = setInterval(() => {
      if (!this.reading) this.reading = this.transfer().catch(() => {}).finally(() => { this.reading = undefined; });
    }, 150);
  }

  private async transfer(): Promise<void> {
    const available = new Map([...this.spaces].flatMap(([id, space]) => space.authority.state === 'READY' && space.authority.epoch
      ? [[id, { authority: space.authority, epoch: space.authority.epoch }] as const] : []));
    const epochs = Object.fromEntries([...available].map(([id, target]) => [id, target.epoch]));
    for (const [sourceId, { authority: source }] of available) {
      const links = await source.call('pendingInputLinks', [epochs], true).catch(() => []);
      for (const link of links) {
        const target = available.get(link.target_workspace_id);
        if (!target) continue;
        try {
          const taskId = await target.authority.call('receiveInputLink', [sourceId, link], true);
          await source.call('finishInputLink', [link.id, true, target.epoch, taskId], true);
        } catch (error) {
          if (error instanceof ProtocolError && ['NOT_FOUND', 'FORBIDDEN'].includes(error.code)) {
            await source.call('finishInputLink', [link.id, false, target.epoch], true).catch(() => {});
          }
        }
      }
    }
  }

  async close(): Promise<void> {
    clearInterval(this.timer);
    await this.reading;
  }
}
