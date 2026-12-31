const { createHash, randomUUID } = require('node:crypto');
const path = require('node:path');

const kinds = new Set(['pin', 'finished', 'messagePin', 'unread', 'completion', 'draft', 'project', 'thread', 'shortcuts', 'history', 'projectPath', 'note']);
const validId = value => typeof value === 'string' && value.length > 0 && value.length <= 1000 && !/[\x00-\x1f\x7f]/.test(value);
const validMessagePinOrder = order => order === undefined || Number.isSafeInteger(order) && order >= 0;
const titleOperation = kind => kind === 'threadName' || kind === 'titleChoice';
const entryKind = kind => titleOperation(kind) ? 'thread' : kind === 'projectMerge' ? 'project' : kind;
const stateKey = (kind, machine, id) => {
  kind = entryKind(kind);
  if (!kinds.has(kind) || !validId(machine) || !machine.startsWith('access:') || !validId(id)) throw new Error('Invalid synced conversation identity.');
  return JSON.stringify([kind, machine, id]);
};
const hash = value => createHash('sha256').update(value).digest('hex');
const blobGraceMs = 60 * 60 * 1000;
const entrySelect = `SELECT e.*, a.value AS archived, t.name AS savedName, t.manual, t.rejected,
    CASE WHEN t.manual=0 THEN EXISTS(SELECT 1 FROM sync_title_sources WHERE key=e.key AND name=t.rejected AND role='stale') END AS stale,
    CASE WHEN t.manual=1 AND t.rejected IS NULL THEN
      (SELECT json_group_array(name) FROM (SELECT name FROM sync_title_sources WHERE key=e.key AND role='choice' ORDER BY rowid DESC LIMIT 8))
    END AS choices
  FROM sync_entries e LEFT JOIN sync_thread_titles t ON t.key=e.key
  LEFT JOIN sync_archived_threads a ON e.value='null' AND a.key=e.key`;
// Older desktops reject the entire shortcut list above 10. An explicit 10
// distinguishes lowering the limit from an older client omitting the new field.
function storedShortcut(item) {
  const flow = item?.workflow;
  if (!Number.isInteger(flow?.maxIterations) || flow.maxIterations < 10) return item;
  if (flow.maxIterations === 10 && flow.maxIterationsV2 !== undefined) return item;
  return { ...item, workflow: { ...flow, maxIterations: 10, maxIterationsV2: flow.maxIterations } };
}
const extendedLimit = item => Number.isInteger(item?.workflow?.maxIterations) && item.workflow.maxIterations > 10 && item.workflow.maxIterations <= 50;
function storedShortcuts(items, migrate = false) {
  if (!Array.isArray(items)) return items;
  if (migrate && !items.some(extendedLimit)) return items;
  const encoded = items.map(item => !migrate || extendedLimit(item) ? storedShortcut(item) : item);
  // A previously valid list may have no room for the compatibility fields.
  const markerBytes = encoded.reduce((n, item) => n + (item?.workflow?.maxIterationsV2 > 10 ? 2 : 0), 0);
  return Buffer.byteLength(JSON.stringify(encoded)) + markerBytes > 1024 * 1024 ? items : encoded;
}
function encodeShortcutLimits(op, migrate = false) {
  // A raw limit above ten proves the writer understood extended limits.
  if (migrate && (op.explicitWorkflowLimits || !Array.isArray(op.value) || !op.value.some(extendedLimit))) return false;
  const encoded = storedShortcuts(op.value);
  if (encoded === op.value) op.explicitWorkflowLimits = true;
  op.value = encoded;
  return true;
}
function reserveWorkflowTrigger(db, name) {
  const prior = db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?").get(name);
  if (prior?.sql.includes('WHEN 0')) return;
  db.exec(`DROP TRIGGER IF EXISTS ${name};
    CREATE TRIGGER IF NOT EXISTS ${name} BEFORE INSERT ON sync_entries WHEN 0 BEGIN SELECT 1; END;`);
}
function preserveWorkflows(saved, shortcuts, removedIds) {
  if (!saved.some(item => item?.workflow)) return shortcuts;
  if (!Array.isArray(shortcuts)) throw new Error('Invalid prompt shortcuts.');
  const removed = new Set(Array.isArray(removedIds) ? removedIds : []);
  const merged = shortcuts.slice();
  for (const old of saved) {
    if (!old?.workflow || removed.has(old.id)) continue;
    const index = merged.findIndex(item => item?.id === old.id);
    const item = merged[index];
    if (item?.workflow) continue;
    if (item?.mode !== 'fill' || item.prompt !== old.prompt || item.label !== old.label) {
      throw new Error('Update Remote before editing or deleting workflow shortcuts.');
    }
    merged[index] = old;
  }
  if (Buffer.byteLength(JSON.stringify(merged)) > 1024 * 1024) throw new Error('Keep saved shortcuts within 1 MiB for sync.');
  return merged;
}
function retryableWrite(error) {
  if (Number.isInteger(error.errcode)) return [5, 6, 7, 8, 10, 13, 14].includes(error.errcode & 255);
  if (error.code) return /^SQLITE_(?:BUSY|LOCKED|NOMEM|READONLY|IOERR|FULL|CANTOPEN)(?:_|$)/.test(error.code) || ['ENOSPC', 'EDQUOT', 'EIO', 'EBUSY', 'EAGAIN', 'EMFILE', 'ENFILE', 'EROFS'].includes(error.code);
  return /(?:database|disk) is (?:locked|full)|database or disk is full|SQLITE_(?:BUSY|LOCKED|FULL|IOERR)/i.test(error.message);
}

class StateDatabase {
  constructor(db) {
    this.db = db;
    const maximum = db.prepare('PRAGMA max_page_count').get().max_page_count;
    const migrateTitles = db.prepare(`SELECT COUNT(*) < 5 OR EXISTS(SELECT 1 FROM sqlite_master WHERE name='preserve_thread_name') AS needed
      FROM sqlite_master WHERE name IN ('sync_blob_usage','sync_project_merges','sync_legacy_rename','sync_title_choices','sync_title_cleanup')`).get().needed;
    // Let SQLite allocate only the pages needed to migrate existing data, then restore the app limit.
    const sqliteMaxPages = 2 ** 32 - 2;
    db.exec(`PRAGMA max_page_count=${sqliteMaxPages}`);
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS sync_entries(key TEXT PRIMARY KEY,kind TEXT NOT NULL,machine TEXT NOT NULL,id TEXT NOT NULL,revision INTEGER NOT NULL,value TEXT NOT NULL,writer TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sync_archived_threads(key TEXT PRIMARY KEY,value TEXT NOT NULL) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS sync_revision ON sync_entries(revision);
      -- Legacy helpers rewrite the entire list, dropping unknown workflow fields.
      CREATE TRIGGER IF NOT EXISTS preserve_shortcut_workflows AFTER UPDATE OF value ON sync_entries
      WHEN OLD.kind='shortcuts' AND OLD.value<>NEW.value
        AND EXISTS (SELECT 1 FROM json_each(OLD.value) WHERE type='object' AND json_type(value,'$.workflow')='object')
      BEGIN
        SELECT RAISE(ABORT, 'Update Remote before editing or deleting workflow shortcuts.')
          FROM json_each(OLD.value) AS saved WHERE json_type(saved.value,'$.workflow')='object'
          AND NOT EXISTS (SELECT 1 FROM json_each(NEW.value) AS item
            WHERE item.value->>'id'=saved.value->>'id' AND item.value->>'prompt'=saved.value->>'prompt'
              AND item.value->>'label'=saved.value->>'label' AND item.value->>'mode'='fill');
        UPDATE sync_entries SET value=(SELECT json_group_array(json(coalesce(saved.value,item.value)))
          FROM json_each(NEW.value) AS item LEFT JOIN json_each(OLD.value) AS saved
          ON saved.value->>'id'=item.value->>'id' AND json_type(saved.value,'$.workflow')='object')
          WHERE key=NEW.key;
        SELECT RAISE(ABORT, 'Keep saved shortcuts within 1 MiB for sync.')
          FROM sync_entries WHERE key=NEW.key AND length(CAST(value AS BLOB))>1048576;
      END;`);
      // Workflow-aware older helpers use REPLACE, bypassing the UPDATE trigger.
      // Older helpers replace the unversioned trigger whenever they reconnect.
      reserveWorkflowTrigger(db, 'preserve_workflow_prompts_v2');
      reserveWorkflowTrigger(db, 'preserve_workflow_prompts_v3');
      reserveWorkflowTrigger(db, 'preserve_workflow_prompts_v4');
      reserveWorkflowTrigger(db, 'guard_legacy_workflow_limit');
      reserveWorkflowTrigger(db, 'guard_inherited_workflow_limit');
      // Merge prompts and inherited limits together. A nested RAISE(IGNORE) can
      // otherwise let a legacy trigger replay the uncorrected list.
      db.exec(`CREATE TRIGGER IF NOT EXISTS preserve_workflow_prompts_v5 BEFORE INSERT ON sync_entries
      WHEN NEW.kind='shortcuts'
        AND EXISTS (SELECT 1 FROM json_each(NEW.value) WHERE type='object' AND json_type(value,'$.workflow')='object'
          AND (json_type(value,'$.workflow.usePreviousReply') IS NULL OR json_type(value,'$.workflow.previousReplyPrompt') IS NULL
            OR json_type(value,'$.workflow.evaluationPrompt') IS NULL
            OR value->'workflow'->>'maxIterations'=10
            OR (json_type(value,'$.workflow.responseRules') IS NULL AND EXISTS (
              SELECT 1 FROM sync_entries WHERE key=NEW.key AND instr(value,'"responseRules"')>0))))
      BEGIN
        INSERT OR REPLACE INTO sync_entries
          WITH saved AS MATERIALIZED (
            SELECT value, value->>'id' AS id,
              CASE WHEN value->'workflow'->>'maxIterationsV2'>10 AND EXISTS (
                SELECT 1 FROM sqlite_master WHERE name='preserve_workflow_prompts_v2' AND instr(sql,'json_patch')>0)
                THEN value->'workflow'->'maxIterationsV2' END AS legacyLimit
            FROM json_each((SELECT value FROM sync_entries WHERE key=NEW.key))
            WHERE json_type(value,'$.workflow')='object'
          )
          SELECT NEW.key,NEW.kind,NEW.machine,NEW.id,NEW.revision,
            json_group_array(json(CASE WHEN saved.value IS NULL THEN item.value
              WHEN json_patch(saved.value,item.value)=json(saved.value) THEN saved.value
              WHEN saved.legacyLimit=item.value->'workflow'->'maxIterationsV2'
                THEN json_set(json_patch(saved.value,item.value),'$.workflow.maxIterationsV2',10)
              ELSE json_patch(json_remove(saved.value,'$.workflow.maxIterationsV2'),item.value) END)),NEW.writer
          FROM json_each(NEW.value) AS item
          LEFT JOIN saved ON saved.id=item.value->>'id' AND json_type(item.value,'$.workflow')='object'
            AND EXISTS (SELECT 1 FROM json_each(saved.value,'$.workflow') AS field
              WHERE ((field.key IN ('usePreviousReply','previousReplyPrompt','evaluationPrompt','responseRules')
                  OR (field.key='maxIterationsV2' AND json_patch(saved.value,item.value)=json(saved.value)))
                AND json_type(item.value,'$.workflow.'||field.key) IS NULL)
                OR (field.key='maxIterationsV2' AND saved.legacyLimit=item.value->'workflow'->'maxIterationsV2'
                  AND json_patch(saved.value,item.value)<>json(saved.value)))
          HAVING count(saved.value)>0;
        SELECT RAISE(ABORT, 'Keep saved shortcuts within 1 MiB for sync.')
          FROM sync_entries WHERE key=NEW.key AND length(CAST(value AS BLOB))>1048576;
        SELECT RAISE(IGNORE) WHERE changes()>0;
      END;
      DROP TRIGGER IF EXISTS preserve_workflow_prompts;`);
      // JS always sends integer limits. Mark stored limits as JSON reals (50.0)
      // so a v2 json_patch copying an omitted field is distinct from an explicit 50.
      db.exec(`CREATE TRIGGER IF NOT EXISTS mark_workflow_limits AFTER INSERT ON sync_entries
      WHEN NEW.kind='shortcuts' AND instr(NEW.value,'"maxIterationsV2"')>0
      BEGIN
        INSERT OR REPLACE INTO sync_entries
          SELECT NEW.key,NEW.kind,NEW.machine,NEW.id,NEW.revision,
            json_group_array(json(CASE WHEN extended THEN json_set(value,'$.workflow.maxIterationsV2',
              CAST(value->'workflow'->>'maxIterationsV2' AS REAL)) ELSE value END)),NEW.writer
          FROM (SELECT value, json_type(value,'$.workflow.maxIterationsV2')='integer'
            AND value->'workflow'->>'maxIterationsV2'>10 AS extended FROM json_each(NEW.value))
          HAVING sum(extended)>0 AND length(CAST(NEW.value AS BLOB))+2*sum(extended)<=1048576;
      END;`);
      // Republish pre-encoding rows so desktops that already rejected them pull a new revision.
      const rows = db.prepare(`SELECT key,revision,value,
        (SELECT count(*) FROM json_each(sync_entries.value)
          WHERE type='object' AND json_type(value,'$.workflow.maxIterationsV2')='integer' AND value->'workflow'->>'maxIterationsV2'>10)
          AS unmarked FROM sync_entries
        WHERE key BETWEEN '["shortcuts",' AND '["shortcuts"]' AND kind='shortcuts'`).all();
      for (const row of rows) {
        const saved = JSON.parse(row.value), upgraded = storedShortcuts(saved, true);
        if (upgraded === saved) {
          if (row.unmarked && Buffer.byteLength(row.value) + 2 * row.unmarked <= 1024 * 1024) {
            db.prepare('INSERT OR REPLACE INTO sync_entries SELECT * FROM sync_entries WHERE key=? AND revision=?').run(row.key, row.revision);
          }
          continue;
        }
        db.prepare(`INSERT OR REPLACE INTO sync_entries
          SELECT key,kind,machine,id,(SELECT MAX(revision)+1 FROM sync_entries),?,writer
          FROM sync_entries WHERE key=? AND revision=?`).run(JSON.stringify(upgraded), row.key, row.revision);
      }
      db.exec(`CREATE TABLE IF NOT EXISTS sync_project_merges(machine TEXT NOT NULL,source TEXT NOT NULL,target TEXT NOT NULL,PRIMARY KEY(machine,source)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS sync_ops(id TEXT PRIMARY KEY,key TEXT NOT NULL,revision INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS sync_blobs(hash TEXT PRIMARY KEY,data BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS sync_blob_usage(hash TEXT PRIMARY KEY,touched_at INTEGER NOT NULL);`);
      if (migrateTitles) this.migrateThreadTitles();
      db.exec('CREATE TABLE IF NOT EXISTS sync_owners(machine TEXT NOT NULL,id TEXT NOT NULL,owner TEXT NOT NULL,name TEXT NOT NULL,requested TEXT,requested_name TEXT,epoch INTEGER NOT NULL,busy INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(machine,id))');
      if (!db.prepare('PRAGMA table_info(sync_owners)').all().some(column => column.name === 'run_token')) db.exec('ALTER TABLE sync_owners ADD COLUMN run_token TEXT');
      db.prepare("INSERT OR IGNORE INTO sync_blob_usage VALUES('',?)").run(Date.now());
    } finally {
      db.exec(`PRAGMA max_page_count=${Math.max(maximum, db.prepare('PRAGMA page_count').get().page_count)}`);
    }
    this.mergeTarget = db.prepare('SELECT target FROM sync_project_merges WHERE machine=? AND source=?');
    this.blobExists = db.prepare('SELECT 1 FROM sync_blobs WHERE hash=?');
    this.updateBlobUsage = db.prepare('INSERT INTO sync_blob_usage VALUES(?,?) ON CONFLICT(hash) DO UPDATE SET touched_at=excluded.touched_at');
  }
  migrateThreadTitles() {
    // v0.1.15 compares the entire preview and sends renames as full rows.
    this.db.exec('SAVEPOINT title_migration');
    try {
      this.db.exec(`DROP TRIGGER IF EXISTS preserve_thread_name;
        DROP TRIGGER IF EXISTS sync_legacy_title;
        DROP TRIGGER IF EXISTS sync_title_cleanup;
        CREATE TABLE IF NOT EXISTS sync_thread_titles(key TEXT PRIMARY KEY,name TEXT NOT NULL,manual INTEGER NOT NULL,rejected TEXT) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS sync_title_sources(key TEXT NOT NULL,name TEXT NOT NULL,role TEXT NOT NULL,PRIMARY KEY(key,name));
        CREATE INDEX IF NOT EXISTS sync_title_choices ON sync_title_sources(key) WHERE role='choice';
        -- Older builds could forget individual provider names when restoring a title.
        UPDATE sync_thread_titles SET rejected=NULL WHERE manual=1 AND rejected IS NOT NULL;
        INSERT OR IGNORE INTO sync_title_sources
          SELECT t.key,json_extract(e.value,'$.name'),'choice' FROM sync_thread_titles t JOIN sync_entries e ON e.key=t.key
          WHERE t.manual=1 AND t.rejected IS NULL AND json_type(e.value,'$.name')='text'
            AND length(trim(json_extract(e.value,'$.name'))) BETWEEN 1 AND 500 AND json_extract(e.value,'$.name')<>t.name;
        WITH changed AS MATERIALIZED (
          SELECT key, (SELECT max(revision) FROM sync_entries) + row_number() OVER (ORDER BY key) AS revision
          FROM sync_title_sources WHERE role='choice' GROUP BY key
        )
        UPDATE sync_entries SET revision=changed.revision FROM changed WHERE sync_entries.key=changed.key;
        DELETE FROM sync_thread_titles WHERE manual=0 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name='sync_legacy_rename');
        DROP TRIGGER IF EXISTS sync_legacy_rename;
        INSERT INTO sync_thread_titles(key,name,manual)
          SELECT key,json_extract(value,'$.name'),1 FROM sync_entries
          WHERE kind='thread' AND json_extract(value,'$.manualName')=1 AND json_type(value,'$.name')='text'
          ON CONFLICT(key) DO UPDATE SET name=excluded.name,manual=1,rejected=CASE WHEN manual=1 THEN rejected END;
        UPDATE sync_entries SET value=json_remove(value,'$.manualName')
          WHERE kind='thread' AND json_extract(value,'$.manualName')=1;
        CREATE TRIGGER sync_title_cleanup AFTER UPDATE OF value ON sync_entries
          WHEN OLD.kind='thread' AND NEW.value='null'
          BEGIN
            DELETE FROM sync_thread_titles WHERE key=NEW.key;
            DELETE FROM sync_title_sources WHERE key=NEW.key;
          END;
        CREATE TRIGGER sync_legacy_rename AFTER UPDATE OF value ON sync_entries
          WHEN OLD.kind='thread' AND NEW.value<>'null' AND json_extract(NEW.value,'$.name') IS NOT json_extract(OLD.value,'$.name')
          BEGIN
            DELETE FROM sync_thread_titles WHERE key=NEW.key AND manual=0 AND json_extract(NEW.value,'$.name') IS NOT name;
            -- Without a known provider title, legacy edits and refreshes are indistinguishable.
            INSERT INTO sync_title_sources(key,name,role)
              SELECT NEW.key,json_extract(NEW.value,'$.name'),'choice' FROM sync_thread_titles
              WHERE key=NEW.key AND manual=1 AND rejected IS NULL AND json_type(NEW.value,'$.name')='text'
                AND length(trim(json_extract(NEW.value,'$.name'))) BETWEEN 1 AND 500
                AND json_extract(NEW.value,'$.name')<>name ON CONFLICT DO NOTHING;
            UPDATE sync_thread_titles SET name=json_extract(NEW.value,'$.name')
              WHERE key=NEW.key AND manual=1 AND json_type(NEW.value,'$.name')='text'
                AND length(trim(json_extract(NEW.value,'$.name'))) BETWEEN 1 AND 500
                AND json_extract(NEW.value,'$.name')<>rejected AND json_extract(NEW.value,'$.name')<>name
                AND coalesce(json_extract(NEW.value,'$.preview'),'')=coalesce(json_extract(OLD.value,'$.preview'),'')
                AND NOT EXISTS (SELECT 1 FROM sync_title_sources WHERE key=NEW.key AND name=json_extract(NEW.value,'$.name'));
          END;
        RELEASE title_migration`);
    } catch (error) {
      try { this.db.exec('ROLLBACK TO title_migration; RELEASE title_migration'); } catch {}
      throw error;
    }
  }
  entry(row) {
    if (!row) return null;
    const { archived, savedName, manual, rejected, stale, choices, ...fields } = row;
    const entry = { ...fields, value: JSON.parse(row.value) };
    if (archived) entry.archivedThread = JSON.parse(archived);
    if (entry.kind === 'thread' && entry.value?.manualName === true) {
      entry.manualName = true;
      delete entry.value.manualName;
    } else if (savedName && entry.value) {
      entry.value.name = savedName;
      if (manual) {
        entry.manualName = true;
        if (choices && choices !== '[]') entry.titleChoices = JSON.parse(choices);
      } else {
        entry.previousName = rejected;
        if (stale) entry.staleName = rejected;
      }
    }
    if (entry.kind === 'project' && entry.value === null) {
      const merge = this.mergeTarget.get(entry.machine, entry.id);
      if (merge) entry.mergedInto = merge.target;
    }
    return entry;
  }
  get(key) { return this.entry(this.db.prepare(entrySelect + ' WHERE e.key=?').get(key)); }
  collectBlobs(now) {
    this.db.prepare(`DELETE FROM sync_blobs WHERE hash IN (SELECT blob.hash FROM sync_blobs blob LEFT JOIN sync_blob_usage usage ON blob.hash=usage.hash
        WHERE COALESCE(usage.touched_at,(SELECT touched_at FROM sync_blob_usage WHERE hash=''))<?)
      AND hash NOT IN (SELECT json_extract(image.value,'$.hash') FROM sync_entries entry,json_each(entry.value,'$.images') image
        WHERE entry.kind='draft' AND json_type(image.value,'$.hash')='text')
      AND hash NOT IN (SELECT json_extract(blob.value,'$.hash') FROM sync_entries entry,json_each(entry.value,'$.blobs') blob
        WHERE entry.kind='history' AND json_type(blob.value,'$.hash')='text')`).run(now - blobGraceMs);
    this.db.prepare("DELETE FROM sync_blob_usage WHERE hash<>'' AND hash NOT IN (SELECT hash FROM sync_blobs)").run();
    this.nextBlobGc = now + 60000;
  }
  touchBlob(id, now) { this.updateBlobUsage.run(id, now); }
  request(method, args, owner, now = Date.now()) {
    if (method.startsWith('history-')) {
      if (!validId(args.machine) || !args.machine.startsWith('access:')) throw new Error('Invalid conversation machine.');
      if (method === 'history-owners') return { owners: this.db.prepare('SELECT * FROM sync_owners WHERE machine=?').all(args.machine) };
      stateKey('history', args.machine, args.id);
      let current = this.db.prepare('SELECT * FROM sync_owners WHERE machine=? AND id=?').get(args.machine, args.id);
      if (method === 'history-request' || method === 'history-claim') {
        if (!validId(args.name) || args.name.length > 100) throw new Error('Invalid computer name.');
        if (!current) {
          this.db.prepare('INSERT INTO sync_owners(machine,id,owner,name,requested,requested_name,epoch) VALUES(?,?,?,?,NULL,NULL,1)').run(args.machine, args.id, owner, args.name);
        } else if (current.owner !== owner && method === 'history-request') {
          if (!this.get(stateKey('history', args.machine, args.id))?.value) throw new Error('This conversation has not uploaded its history yet. Wait for its owner to sync before requesting a transfer.');
          if (current.requested && current.requested !== owner) throw new Error('Another computer is already waiting for this conversation.');
          this.db.prepare('UPDATE sync_owners SET requested=?,requested_name=? WHERE machine=? AND id=?').run(owner, args.name, args.machine, args.id);
        }
      } else if (method === 'history-cancel-request') {
        if (!current || current.requested !== owner) throw new Error('Only the requesting computer can cancel this transfer request.');
        this.db.prepare('UPDATE sync_owners SET requested=NULL,requested_name=NULL WHERE machine=? AND id=?').run(args.machine, args.id);
      } else if (method === 'history-release') {
        if (!current || current.owner !== owner || current.epoch !== args.epoch || !current.requested || current.busy) throw new Error('Conversation ownership changed or its task is still running.');
        const saved = this.get(stateKey('history', args.machine, args.id));
        if (!saved || saved.value?.digest !== args.digest || saved.value?.epoch !== current.epoch) throw new Error('Finish uploading conversation history before transferring it.');
        this.db.prepare('UPDATE sync_owners SET owner=requested,name=requested_name,requested=NULL,requested_name=NULL,epoch=epoch+1 WHERE machine=? AND id=?').run(args.machine, args.id);
      } else if (method === 'history-verify' || method === 'history-begin') {
        if (!current || current.owner !== owner || current.epoch !== args.epoch || current.requested) throw new Error('Use this conversation on this computer before sending messages.');
        if (method === 'history-begin') {
          if (current.busy) throw new Error('This conversation already has a running task.');
          this.db.prepare('UPDATE sync_owners SET busy=1,run_token=? WHERE machine=? AND id=?').run(randomUUID(), args.machine, args.id);
        }
      } else if (method === 'history-end') {
        if (!current || current.owner !== owner || current.epoch !== args.epoch) throw new Error('Conversation ownership changed.');
        if ((current.run_token || null) === (args.runToken || null)) this.db.prepare('UPDATE sync_owners SET busy=0,run_token=NULL WHERE machine=? AND id=?').run(args.machine, args.id);
      } else throw new Error('Unsupported conversation ownership operation.');
      return this.db.prepare('SELECT * FROM sync_owners WHERE machine=? AND id=?').get(args.machine, args.id);
    }
    if (method === 'blob-prepare') {
      if (!Array.isArray(args.hashes) || args.hashes.length > 500 || args.hashes.some(id => typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id))) throw new Error('Invalid attachment identities.');
      const missing = [];
      for (const id of args.hashes) {
        if (this.blobExists.get(id)) this.touchBlob(id, now);
        else missing.push(id);
      }
      this.collectBlobs(now); return { missing };
    }
    if (method === 'state-get') return this.get(stateKey(args.kind, args.machine, args.id));
    if (method === 'state-recover') {
      const op = args.operation, key = stateKey(op?.kind, op?.machine, op?.id);
      if (op.kind !== 'draft' || !Number.isSafeInteger(args.base) || args.base < 0 || !Array.isArray(args.ancestors) || !args.ancestors.length || args.ancestors.length > 1000 || args.ancestors.some(id => !validId(id))) throw new Error('Invalid conversation recovery request.');
      const current = this.get(key); let base = args.base;
      for (const id of args.ancestors) {
        const receipt = this.db.prepare('SELECT * FROM sync_ops WHERE id=?').get(id);
        if (receipt && receipt.key !== key) throw new Error('Recovery receipt belongs to another conversation.');
        if (receipt && receipt.revision === current?.revision) base = receipt.revision;
      }
      return this.request('state-push', { operations: [{ ...op, base }], isolateErrors: true }, owner, now)[0];
    }
    if (method === 'state-pull') {
      if (!Number.isSafeInteger(args.cursor) || args.cursor < 0) throw new Error('Invalid sync cursor.');
      if (!this.nextBlobGc || now >= this.nextBlobGc) this.collectBlobs(now);
      const rows = this.db.prepare(entrySelect + ' WHERE e.revision>? ORDER BY e.revision LIMIT 201').all(args.cursor);
      const entries = []; let bytes = 0;
      for (const row of rows.slice(0, 200)) {
        bytes += Buffer.byteLength(row.value) + Buffer.byteLength(row.archived || '');
        if (entries.length && bytes > 8 * 1024 * 1024) break;
        entries.push(this.entry(row));
      }
      return { entries, cursor: entries.at(-1)?.revision ?? args.cursor, more: rows.length > entries.length };
    }
    if (method === 'state-push') {
      if (!Array.isArray(args.operations) || !args.operations.length || args.operations.length > 50) throw new Error('Invalid sync operations.');
      if (args.isolateErrors === true) return args.operations.map(op => {
        try { return this.request('state-push', { operations: [op] }, owner, now)[0]; }
        catch (error) { return { opId: op?.opId, error: error.message, retryable: retryableWrite(error), ...(error.code ? { code: error.code } : {}) }; }
      });
      const operations = args.operations.map(op => {
        const key = stateKey(op.kind, op.machine, op.id);
        if (op.kind === 'shortcuts') {
          op = { ...op };
          encodeShortcutLimits(op, true);
        }
        if (!validId(op.opId) || !Number.isSafeInteger(op.base) || op.base < 0 || op.value === undefined || Buffer.byteLength(JSON.stringify(op.value)) > 1024 * 1024) throw new Error('Invalid synced conversation change.');
        const receipt = this.db.prepare('SELECT * FROM sync_ops WHERE id=?').get(op.opId);
        if (receipt) {
          if (receipt.key !== key) throw new Error('Sync operation identity was reused.');
          return { ...op, key, receipt };
        }
        if (['pin', 'finished', 'unread'].includes(op.kind) && typeof op.value !== 'boolean' && op.value !== null) throw new Error('Invalid synced marker.');
        if (titleOperation(op.kind) && (typeof op.value?.name !== 'string' || !op.value.name.trim() || op.value.name.length > 500 || Object.hasOwn(op.value, 'id') && op.value.id !== op.id)) throw new Error('Invalid synced conversation title.');
        if (op.kind === 'projectMerge' && (!validId(op.value?.target) || op.value.target === op.id)) throw new Error('Invalid shared project merge.');
        if (op.observedThreadRevision !== undefined && (op.kind !== 'thread' || !op.value || !Number.isSafeInteger(op.observedThreadRevision) || op.observedThreadRevision < 0)) throw new Error('Invalid conversation list revision.');
        if (op.moveProject === true && (op.observedThreadRevision === undefined || op.value.project !== null && !validId(op.value.project))) throw new Error('Invalid conversation project move.');
        if (op.kind === 'messagePin' && !validMessagePinOrder(op.value?.pinOrder)) throw new Error('Invalid synced bookmark order.');
        if (op.kind === 'projectPath') {
          let identity;
          try { identity = JSON.parse(op.id); } catch { throw new Error('Invalid shared project folder identity.'); }
          if (!Array.isArray(identity) || identity.length !== 2 || !validId(identity[0]) || identity[1] !== owner) throw new Error('Only this computer can publish its project folders.');
          if (op.value !== null && (!Array.isArray(op.value?.roots) || !op.value.roots.length || op.value.roots.length > 100 || op.value.roots.some(root => typeof root !== 'string' || root.length > 4096 || /[\x00-\x1f\x7f]/.test(root) || !path.posix.isAbsolute(root) && !path.win32.isAbsolute(root) || /^[\\/]{2}/.test(root)))) throw new Error('Invalid shared project folder.');
        }
        if (op.kind === 'note' && op.value !== null && (typeof op.value !== 'string' || !op.value.trim() || op.value.length > 4000 || op.value.includes('\0'))) throw new Error('Invalid synced conversation note.');
        if (op.kind === 'completion' && op.value !== null && !['completed', 'failed'].includes(op.value?.status || op.value)) throw new Error('Invalid synced completion.');
        if (op.value && op.kind === 'draft') for (const image of op.value.images || []) {
          if (!/^[a-f0-9]{64}$/.test(image.hash) || !this.blobExists.get(image.hash)) throw new Error('Upload draft attachments before publishing the draft.');
        }
        if (op.kind === 'history') {
          const access = this.db.prepare('SELECT * FROM sync_owners WHERE machine=? AND id=?').get(op.machine, op.id);
          if (!access || access.owner !== owner || !op.value || op.value.epoch !== access.epoch) throw new Error('Conversation is owned by another computer.');
          if (!Array.isArray(op.value.blobs) || op.value.blobs.length > 628 || !/^[a-f0-9]{64}$/.test(op.value.digest)) throw new Error('Invalid conversation snapshot.');
          for (const blob of op.value.blobs) if (!/^[a-f0-9]{64}$/.test(blob.hash) || !this.blobExists.get(blob.hash)) throw new Error('Upload conversation history before publishing it.');
        }
        return { ...op, key, receipt: null };
      });
      return operations.map(op => {
        const receipt = op.receipt || this.db.prepare('SELECT * FROM sync_ops WHERE id=?').get(op.opId);
        const current = this.get(op.key);
        if (receipt) {
          if (receipt.key !== op.key) throw new Error('Sync operation identity was reused.');
          return { opId: op.opId, revision: receipt.revision, current };
        }
        const kind = entryKind(op.kind);
        if (op.kind === 'titleChoice' && (op.base !== current?.revision || !current.titleChoices?.length ||
            ![current.value.name, ...current.titleChoices].includes(op.value.name))) {
          return { opId: op.opId, conflict: true, current };
        }
        const restoring = op.kind === 'thread' && op.restore === true && op.value?.id === op.id && op.base === current?.revision;
        const archived = kind === 'thread' && current?.value === null && op.value !== null;
        if (op.seed && current || current?.mergedInto || op.restore && current?.value || archived && !restoring) {
          return { opId: op.opId, revision: current.revision, current, seeded: true };
        }
        if (op.kind === 'threadName' && !current && op.value.id !== op.id) return { opId: op.opId, error: 'Waiting for the conversation’s catalog entry.', retryable: true };
        let value = op.value;
        if (current?.value && op.moveProject === true) {
          value = { ...current.value, project: op.value.project, name: current.value.name || op.value.name };
          if (op.value.updatedAt > current.value.updatedAt || op.value.updatedAt === current.value.updatedAt && op.observedThreadRevision === current.revision) {
            value.preview = op.value.preview;
            value.updatedAt = op.value.updatedAt;
          }
        } else if (current && op.observedThreadRevision !== undefined && (current.revision !== op.observedThreadRevision || current.value?.updatedAt > op.value.updatedAt)) {
          return { opId: op.opId, revision: current.revision, current, seeded: true };
        }
        if (titleOperation(op.kind)) value = { ...(current?.value ?? value), name: op.value.name };
        else if (kind === 'thread' && value && current?.manualName) {
          if (op.observedThreadRevision !== undefined) value = { ...value, name: current.value.name };
          else if (this.db.prepare('SELECT 1 FROM sync_entries WHERE key=? AND value=?').get(op.key, JSON.stringify(value))) {
            this.db.prepare('INSERT INTO sync_ops VALUES(?,?,?)').run(op.opId, op.key, current.revision);
            return { opId: op.opId, revision: current.revision, current, seeded: true };
          }
        }
        if (kind === 'thread' && value?.project && value.project !== current?.value?.project) {
          const project = this.get(stateKey('project', op.machine, value.project));
          if (project?.value === null) value = { ...value, project: current?.value && op.moveProject !== true ? current.value.project ?? null : project.mergedInto ?? null };
        }
        if (['draft', 'note'].includes(op.kind) && op.stale) return { opId: op.opId, conflict: true, current };
        if (op.kind === 'completion' && op.value === null && current?.value?.turnId && op.observedTurn !== current.value.turnId) return { opId: op.opId, conflict: true, current };
        if (['draft', 'shortcuts', 'unread', 'completion', 'history', 'note'].includes(op.kind) && !op.seed && (current?.revision || 0) !== op.base) return { opId: op.opId, conflict: true, current };
        let revision = this.db.prepare('SELECT COALESCE(MAX(revision),0)+1 AS value FROM sync_entries').get().value;
        this.db.exec('SAVEPOINT sync_operation');
        try {
          if (op.kind === 'projectMerge') {
            const destination = this.mergeTarget.get(op.machine, op.value.target)?.target ?? op.value.target;
            const target = this.get(stateKey('project', op.machine, destination));
            if (!target?.value || destination === op.id || current?.value && current.value.provider !== target.value.provider) throw new Error('Choose an available project from the same provider.');
            this.db.prepare('UPDATE sync_project_merges SET target=? WHERE machine=? AND target=?').run(destination, op.machine, op.id);
            this.db.prepare('INSERT INTO sync_project_merges VALUES(?,?,?)').run(op.machine, op.id, destination);
            const threads = this.db.prepare("SELECT key FROM sync_entries WHERE kind='thread' AND machine=? AND json_extract(value,'$.project')=?").all(op.machine, op.id);
            const move = this.db.prepare("UPDATE sync_entries SET value=json_set(value,'$.project',?),revision=?,writer=? WHERE key=?");
            for (const thread of threads) move.run(destination, revision++, owner, thread.key);
            value = null;
          }
          if (titleOperation(op.kind) || restoring && current.archivedThread?.manualName && value.name) {
            if (current?.previousName) this.db.prepare("INSERT OR IGNORE INTO sync_title_sources VALUES(?,?,'provider')").run(op.key, current.previousName);
            if (current?.titleChoices) {
              if (op.kind === 'titleChoice') this.db.prepare("INSERT OR IGNORE INTO sync_title_sources VALUES(?,?,'provider')").run(op.key, current.value.name);
              const reviewed = op.kind === 'titleChoice' ? current.titleChoices : [value.name];
              this.db.prepare("UPDATE sync_title_sources SET role='provider' WHERE key=? AND role='choice' AND name IN (SELECT value FROM json_each(?))")
                .run(op.key, JSON.stringify(reviewed));
            }
            this.db.prepare(`INSERT INTO sync_thread_titles VALUES(?,?,1,?) ON CONFLICT(key) DO UPDATE SET
              name=excluded.name,manual=1,rejected=CASE WHEN manual=1 THEN rejected ELSE excluded.rejected END`)
              .run(op.key, value.name, current?.value?.name ?? '');
          } else if (op.kind === 'thread' && current?.value && !current.manualName && op.observedThreadRevision !== undefined &&
              typeof value?.name === 'string' && value.name) {
            if (value.name !== current.value.name) {
              this.db.prepare("INSERT OR REPLACE INTO sync_title_sources VALUES(?,?,'provider'),(?,?,'provider')").run(op.key, current.value.name ?? '', op.key, value.name);
              this.db.prepare('INSERT OR REPLACE INTO sync_thread_titles VALUES(?,?,0,?)').run(op.key, value.name, current.value.name ?? '');
            } else if (typeof op.staleThreadName === 'string' && op.staleThreadName === current.previousName) {
              this.db.prepare("INSERT OR REPLACE INTO sync_title_sources VALUES(?,?,'stale')").run(op.key, current.previousName);
            }
          }
          // Preserve the null archive marker for older clients.
          if (kind === 'thread' && value === null) {
            const saved = current ? current.value : op.archivedThread;
            if (saved?.id === op.id) {
              const metadata = JSON.stringify(current?.manualName ? { ...saved, manualName: true } : saved);
              if (Buffer.byteLength(metadata) > 1024 * 1024) throw new Error('Archived conversation metadata is too large.');
              this.db.prepare('INSERT OR REPLACE INTO sync_archived_threads VALUES(?,?)').run(op.key, metadata);
            }
          } else if (restoring) this.db.prepare('DELETE FROM sync_archived_threads WHERE key=?').run(op.key);
          // Older helpers use UPDATE and rely on the SQLite trigger instead.
          if (kind === 'shortcuts') {
            reserveWorkflowTrigger(this.db, 'preserve_workflow_prompts_v2');
            if (Array.isArray(current?.value)) value = preserveWorkflows(current.value, value, op.removedWorkflowIds);
            // A full list has no room for legacy fields. Replace inside the savepoint
            // without letting older triggers restore a deliberately lowered limit.
            if (current && op.explicitWorkflowLimits === true && Array.isArray(value) && storedShortcuts(value) === value) {
              this.db.prepare('DELETE FROM sync_entries WHERE key=?').run(op.key);
            }
          }
          const write = kind === 'shortcuts'
            ? 'INSERT OR REPLACE INTO sync_entries VALUES(?,?,?,?,?,?,?)'
            : 'INSERT INTO sync_entries VALUES(?,?,?,?,?,?,?) ON CONFLICT(key) DO UPDATE SET revision=excluded.revision,value=excluded.value,writer=excluded.writer';
          this.db.prepare(write).run(op.key, kind, op.machine, op.id, revision, JSON.stringify(value), owner);
          this.db.prepare('INSERT INTO sync_ops VALUES(?,?,?)').run(op.opId, op.key, revision);
          this.db.exec('RELEASE sync_operation');
        } catch (error) {
          try { this.db.exec('ROLLBACK TO sync_operation'); this.db.exec('RELEASE sync_operation'); } catch {}
          throw error;
        }
        return { opId: op.opId, revision, current: this.get(op.key) };
      });
    }
    if (method === 'blob-put') {
      if (!/^[a-f0-9]{64}$/.test(args.hash) || typeof args.data !== 'string' || args.data.length > 28 * 1024 * 1024 || !/^[A-Za-z0-9+/]*={0,2}$/.test(args.data)) throw new Error('Invalid draft attachment.');
      const data = Buffer.from(args.data, 'base64');
      if (data.length > 20 * 1024 * 1024 || hash(data) !== args.hash) throw new Error('Draft attachment checksum does not match.');
      this.collectBlobs(now);
      this.db.prepare('INSERT OR IGNORE INTO sync_blobs VALUES(?,?)').run(args.hash, data);
      this.touchBlob(args.hash, now);
      return {};
    }
    if (method === 'blob-get') {
      if (!/^[a-f0-9]{64}$/.test(args.hash)) throw new Error('Invalid attachment identity.');
      const row = this.db.prepare('SELECT data FROM sync_blobs WHERE hash=?').get(args.hash);
      if (!row) throw new Error('Shared draft attachment was not found.');
      this.touchBlob(args.hash, now);
      return { data: Buffer.from(row.data).toString('base64') };
    }
    throw new Error('Unsupported conversation sync operation.');
  }
}
module.exports = { StateDatabase, stateKey, hash, blobGraceMs, validMessagePinOrder, storedShortcut, storedShortcuts, encodeShortcutLimits };
