import type Database from "better-sqlite3";

type Field = [column: string, transform?: (value: unknown) => unknown];

/** Apply only explicitly supplied fields using a static, caller-owned column map. */
export function patchRow(
  db: Database.Database,
  table: string,
  id: string | number,
  input: Record<string, unknown>,
  fields: Record<string, Field>,
  touch = false
): boolean {
  const updates = Object.entries(fields).filter(([key]) => key in input);
  if (!updates.length) return false;
  const sets = updates.map(([, [column]]) => `${column}=?`);
  const values = updates.map(([key, [, transform]]) => transform ? transform(input[key]) : input[key]);
  if (touch) sets.push("updated_at=datetime('now')");
  db.prepare(`UPDATE ${table} SET ${sets.join(",")} WHERE id=?`).run(...values, id);
  return true;
}
