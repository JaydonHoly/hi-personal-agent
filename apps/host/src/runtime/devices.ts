import { randomBytes, randomUUID } from 'node:crypto';
import { guard, hash, iso, json, must, parse, type Store } from '../storage/store.js';
import type { DeviceCapability } from './model.js';

type Device = { id: string; kind: 'worker' | 'client'; capabilities: string; pair_hash: string | null;
  pair_expires_at: number | null; token_hash: string | null; revoked_at: number | null };

export class Devices {
  constructor(private readonly db: Store) {}

  register(request: { kind: string; label: string; capabilities: DeviceCapability[] }, pairCodeHash: string) {
    const id = randomUUID();
    const expiresAt = Date.now() + 300_000;
    this.db.run(`INSERT INTO devices(workspace_id, id, kind, label, capabilities, pair_hash, pair_expires_at)
      VALUES(:ws, ?, ?, ?, ?, ?, ?)`, id, request.kind, request.label, json(request.capabilities), pairCodeHash, expiresAt);
    return { targetId: id, pairExpiresAt: iso(expiresAt) };
  }

  private get(id: string): Device {
    return must(this.db.get('SELECT * FROM devices WHERE workspace_id=:ws AND id=?', id));
  }

  pair(id: string, pairCode: string) {
    const device = this.get(id);
    guard(!device.revoked_at && device.pair_hash === hash(pairCode) && (device.pair_expires_at ?? 0) > Date.now(),
      'FORBIDDEN', 'Pairing code is invalid or expired');
    const token = randomBytes(32).toString('base64url');
    this.db.run('UPDATE devices SET pair_hash=NULL, pair_expires_at=NULL, token_hash=? WHERE workspace_id=:ws AND id=?', hash(token), id);
    return { deviceId: id, token };
  }

  authenticate(token: string) {
    const device = this.db.get<Device>('SELECT * FROM devices WHERE workspace_id=:ws AND token_hash=? AND revoked_at IS NULL', hash(token));
    guard(device, 'UNAUTHENTICATED', 'Invalid device token');
    return { id: device.id, kind: device.kind };
  }

  capabilities(id: string): DeviceCapability[] {
    const device = this.get(id);
    guard(device.kind === 'worker' && !device.revoked_at && device.token_hash, 'LEASE_STALE', 'Worker device is inactive');
    return parse(device.capabilities);
  }

  revoke(id: string) {
    this.get(id);
    this.db.run('UPDATE devices SET revoked_at=?, token_hash=NULL, pair_hash=NULL WHERE workspace_id=:ws AND id=?', Date.now(), id);
    return { targetId: id };
  }
}
