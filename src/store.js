import { DatabaseSync } from 'node:sqlite';
const TABLES = ['documents', 'chunks', 'chats']; // chat rows include their messages and sources

export function openStore(dir) {
  const sql = new DatabaseSync(`${dir}/app.db`);
  for (const t of [...TABLES, 'settings']) sql.exec(`CREATE TABLE IF NOT EXISTS ${t} (id TEXT PRIMARY KEY, data TEXT NOT NULL)`);
  const read = t => sql.prepare(`SELECT data FROM ${t} ORDER BY rowid`).all().map(r => JSON.parse(r.data));
  const db = Object.fromEntries(TABLES.map(t => [t, read(t)]));
  db.settings = read('settings')[0];
  const write = (t, rows) => {
    sql.exec(`DELETE FROM ${t}`);
    const add = sql.prepare(`INSERT INTO ${t} VALUES (?, ?)`);
    for (const r of rows) add.run(r.id ?? 'main', JSON.stringify(r));
  };
  const save = () => {
    sql.exec('BEGIN');
    try { for (const t of TABLES) write(t, db[t]); write('settings', [db.settings]); sql.exec('COMMIT'); }
    catch (e) { sql.exec('ROLLBACK'); throw e; }
  };
  return { db, save, close: () => sql.close() };
}
