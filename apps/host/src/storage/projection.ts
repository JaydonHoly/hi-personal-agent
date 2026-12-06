import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { ProtocolError } from '@personal-agent/protocol';
import type { Mutation } from './journal.js';

type Column = { name: string; pk: number; type: string };
type Table = { columns: string[]; key: string[]; read: StatementSync; upsert: StatementSync; remove: StatementSync };
const name = (value: string) => '"' + value.replaceAll('"', '""') + '"';
const literal = (value: string) => "'" + value.replaceAll("'", "''") + "'";
const sqlRow = (cols: Column[], prefix = '') => `json_object(${cols.map(col => {
  const field = prefix + name(col.name);
  return `${literal(col.name)},${col.type === 'INTEGER' ? `CAST(${field} AS TEXT)` : field}`;
}).join(',')})`;

export class Projection {
  private readonly tables = new Map<string, Table>();

  constructor(private readonly sql: DatabaseSync, private readonly workspaceId: string) {
    const rows = sql.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY rowid").all();
    for (const row of rows) {
      const table = row.name as string;
      const fields = sql.prepare(`PRAGMA table_info(${name(table)})`).all() as Column[];
      const columns = fields.map(field => field.name);
      const key = fields.filter(field => field.pk).sort((left, right) => left.pk - right.pk).map(field => field.name);
      const update = columns.filter(field => !key.includes(field)).map(field => `${name(field)}=excluded.${name(field)}`);
      this.tables.set(table, {
        columns, key,
        read: sql.prepare(`SELECT ${sqlRow(fields)} AS value FROM ${name(table)}`),
        upsert: sql.prepare(`INSERT INTO ${name(table)}(${columns.map(name).join(',')}) VALUES(${columns.map(() => '?').join(',')})
          ON CONFLICT(${key.map(name).join(',')}) DO ${update.length ? 'UPDATE SET ' + update.join(',') : 'NOTHING'}`),
        remove: sql.prepare(`DELETE FROM ${name(table)} WHERE ${key.map(field => name(field) + '=?').join(' AND ')}`),
      });
    }
  }

  watch(): void {
    this.sql.exec('CREATE TEMP TABLE staged_rows (position INTEGER PRIMARY KEY, table_name TEXT, action TEXT, row_json TEXT)');
    for (const [table, { columns, key }] of this.tables) {
      const fields = this.sql.prepare(`PRAGMA table_info(${name(table)})`).all() as Column[];
      const record = (action: string, row: string) =>
        `INSERT INTO staged_rows(table_name,action,row_json) VALUES(${literal(table)},${literal(action)},${row});`;
      const different = (checks: string[]) => checks.map(field => `NEW.${name(field)} IS NOT OLD.${name(field)}`).join(' OR ');
      this.sql.exec(`CREATE TEMP TRIGGER ${name('journal_insert_' + table)} AFTER INSERT ON main.${name(table)} BEGIN
        ${record('upsert', sqlRow(fields, 'NEW.'))} END;
        CREATE TEMP TRIGGER ${name('journal_update_' + table)} AFTER UPDATE ON main.${name(table)}
        WHEN ${different(columns)} BEGIN
          INSERT INTO staged_rows(table_name,action,row_json)
          SELECT ${literal(table)},'delete',${sqlRow(fields.filter(field => key.includes(field.name)), 'OLD.')}
          WHERE ${different(key)};
          ${record('upsert', sqlRow(fields, 'NEW.'))}
        END;
        CREATE TEMP TRIGGER ${name('journal_delete_' + table)} AFTER DELETE ON main.${name(table)} BEGIN
          ${record('delete', sqlRow(fields.filter(field => key.includes(field.name)), 'OLD.'))} END;`);
    }
  }

  mutations(): Mutation[] {
    const rows = this.sql.prepare('SELECT table_name AS name, action, row_json AS value FROM staged_rows ORDER BY position').all();
    this.sql.exec('DELETE FROM staged_rows');
    return rows.map(row => ({ table: row.name as string, action: row.action as Mutation['action'], row: JSON.parse(row.value as string) }));
  }

  snapshotRows(): Mutation[] {
    return [...this.tables].flatMap(([table, model]) => model.read.all()
      .map(({ value }) => ({ table, action: 'upsert' as const, row: JSON.parse(value as string) })));
  }

  apply(changes: Mutation[], streamEpoch: string, snapshot = false): void {
    this.sql.exec('BEGIN');
    try {
      if (snapshot) this.sql.exec('PRAGMA defer_foreign_keys=ON');
      for (const item of changes) {
        const table = item && this.tables.get(item.table);
        if (!table || !item.row || Array.isArray(item.row) || !['upsert', 'delete'].includes(item.action) ||
          snapshot && item.action !== 'upsert') throw new ProtocolError('JOURNAL_CORRUPT', 'Unknown workspace log mutation');
        const fields = item.action === 'upsert' ? table.columns : table.key;
        if (Object.keys(item.row).length !== fields.length || fields.some(key => !Object.hasOwn(item.row, key) ||
          item.row[key] !== null && typeof item.row[key] !== 'string') ||
          (item.row.workspace_id !== undefined && item.row.workspace_id !== this.workspaceId) ||
          (item.table === 'workspaces' && item.row.id !== this.workspaceId)) throw new ProtocolError('JOURNAL_CORRUPT', 'Invalid workspace log row');
        const statement = item.action === 'upsert' ? table.upsert : table.remove;
        statement.run(...fields.map(field => item.row[field]));
      }
      const workspace = this.sql.prepare('SELECT stream_epoch FROM workspaces WHERE id=?').get(this.workspaceId);
      if (workspace?.stream_epoch !== streamEpoch) throw new ProtocolError('JOURNAL_CORRUPT', 'Workspace log epoch is inconsistent');
      this.sql.exec('COMMIT');
    } catch (error) {
      this.sql.exec('ROLLBACK');
      if (error instanceof ProtocolError) throw error;
      throw new ProtocolError('JOURNAL_CORRUPT', 'Workspace log violates data relationships');
    }
  }
}
