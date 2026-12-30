import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function pad2(n) {
  return String(n).padStart(2, '0');
}

function defaultBackupPath(dbPath) {
  const now = new Date();
  const stamp = `${now.getUTCFullYear()}${pad2(now.getUTCMonth() + 1)}${pad2(now.getUTCDate())}-${pad2(now.getUTCHours())}${pad2(now.getUTCMinutes())}${pad2(now.getUTCSeconds())}`;
  return path.join(path.dirname(path.resolve(dbPath)), 'backups', `monitor-${stamp}.db`);
}

function validateBackupTarget(targetPath) {
  const resolved = path.resolve(targetPath);
  if (resolved.includes('\0')) {
    throw new Error('La ruta de respaldo contiene caracteres inválidos.');
  }
  if (path.extname(resolved).toLowerCase() !== '.db') {
    throw new Error('El archivo de respaldo debe tener extensión .db');
  }
  return resolved;
}

export function verifyDatabaseFile(filePath) {
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`El archivo de base de datos no existe: ${resolved}`);
  }
  const verifyDb = new DatabaseSync(resolved, { readOnly: true });
  try {
    const integrityRows = verifyDb.prepare('PRAGMA integrity_check').all();
    const integrityOk =
      integrityRows.length > 0 && integrityRows.every((r) => String(r.integrity_check) === 'ok');
    const fkRows = verifyDb.prepare('PRAGMA foreign_key_check').all();
    const fkOk = fkRows.length === 0;
    const tables = verifyDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((r) => r.name);

    return {
      ok: integrityOk && fkOk,
      integrityOk,
      integrity: integrityRows.map((r) => r.integrity_check),
      fkOk,
      foreignKeyErrors: fkRows.length,
      tables,
      sizeBytes: fs.statSync(resolved).size,
    };
  } finally {
    verifyDb.close();
  }
}

export function createConsistentBackup(targetPath, options = {}) {
  const { dbInstance, dbPath } = options;
  const activeDbPath = dbPath
    ? path.resolve(dbPath)
    : process.env.DB_PATH
      ? path.resolve(process.env.DB_PATH)
      : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'monitor.db');

  const resolvedTarget = validateBackupTarget(targetPath || defaultBackupPath(activeDbPath));
  if (resolvedTarget === activeDbPath) {
    throw new Error('La ruta de respaldo no puede ser igual a la base de datos activa.');
  }

  fs.mkdirSync(path.dirname(resolvedTarget), { recursive: true });
  if (fs.existsSync(resolvedTarget)) {
    fs.unlinkSync(resolvedTarget);
  }

  const shouldClose = !dbInstance;
  const db = dbInstance || new DatabaseSync(activeDbPath, { readOnly: true });
  try {
    const escapedPath = resolvedTarget.replace(/'/g, "''");
    db.exec(`VACUUM INTO '${escapedPath}';`);
  } finally {
    if (shouldClose) {
      db.close();
    }
  }

  const verification = verifyDatabaseFile(resolvedTarget);
  if (!verification.ok) {
    throw new Error('El respaldo generado no superó la verificación de integridad o claves foráneas.');
  }

  return {
    backupPath: resolvedTarget,
    fileName: path.basename(resolvedTarget),
    createdAt: new Date().toISOString(),
    ...verification,
  };
}

// Ejecución directa como CLI: node server/backup.js [ruta_destino]
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const target = process.argv[2] || undefined;
    const result = createConsistentBackup(target);
    console.log(JSON.stringify(result, null, 2));
    process.exit(0);
  } catch (err) {
    console.error('[Backup Error]', err.message);
    process.exit(1);
  }
}
