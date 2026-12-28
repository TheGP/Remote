// Shows conversations the way the Codex app on this computer organizes them: its projects, their order and pins,
// and the projects it keeps on other servers. The app's own files are only read.
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { DatabaseSync } = require('node:sqlite');
const { CodexConnection } = require('../../transport.cjs');
const { writePrivate } = require('../../shared-schedules.cjs');

const localRefresh = 2000, serverRefresh = 30000, retryDelay = 30000;
const completeRefresh = 10 * 60 * 1000;
const maxThreads = 5000;
const cursorPrefix = 'codex-app:';
const destination = /^[a-zA-Z0-9_][a-zA-Z0-9_.@:\[\]-]*$/;
const changesList = new Set(['thread/started', 'thread/archived', 'thread/unarchived', 'thread/deleted', 'thread/name/updated', 'turn/started', 'turn/completed']);

const text = value => typeof value === 'string' && value ? value : '';
const list = value => Array.isArray(value) ? value : [];
const entries = value => value && typeof value === 'object' && !Array.isArray(value) ? Object.entries(value) : [];

function readOrganization(home) {
  const file = path.join(home, '.codex-global-state.sqlite');
  if (!fs.existsSync(file)) return null;
  const db = new DatabaseSync(file, { readOnly: true, timeout: 2000 });
  try {
    const parse = row => { try { return row ? JSON.parse(row.value) : null; } catch { return null; } };
    const global = db.prepare("SELECT value FROM settings WHERE scope = 'global' AND key = ?");
    const window = db.prepare("SELECT value FROM settings WHERE scope LIKE 'electron-owner-atoms:%' AND key = ? LIMIT 1");
    const localProjects = parse(global.get('local-projects')), serverProjects = parse(global.get('remote-projects'));
    if (!localProjects && !serverProjects) return null;

    const nativeIds = new Map(entries(parse(global.get('app-server-project-id-by-legacy-project-id-by-host'))?.['local:' + home]));
    const servers = new Map();
    for (const value of list(parse(global.get('codex-managed-remote-connections')))) {
      const target = text(value?.alias) || text(value?.hostname);
      if (text(value?.hostId)) servers.set(value.hostId, {
        id: value.hostId, name: text(value.displayName) || target, target: destination.test(target) ? target : '',
        port: Number.isInteger(value.sshPort) ? value.sshPort : null, key: text(value.identity)
      });
    }
    const pinned = list(parse(global.get('pinned-project-ids')));
    const sidebar = list(parse(window.get('unified-sidebar-pinned-order-v1'))).map(id => text(id).replace(/^codex:project:/, ''));
    const pinOrder = [...new Set([...sidebar, ...pinned])], order = list(parse(global.get('project-order')));
    const rank = (ids, id) => ids.includes(id) ? ids.indexOf(id) : ids.length;
    const project = (key, name, roots, server) => ({
      key, id: !server && nativeIds.get(key) || key, native: !server && nativeIds.has(key), name, server,
      roots: roots.filter(text).map(root => ({ path: root })), pinned: pinned.includes(key),
      collapsed: parse(window.get('sidebar-project-expanded-v1-codex:' + key)) === false
    });
    const projects = [
      ...entries(localProjects).map(([key, value]) => project(key, text(value?.name), list(value?.rootPaths), null)),
      ...list(serverProjects).map(value => project(text(value?.id), text(value?.label), [value?.remotePath], text(value?.hostId)))
    ].filter(value => value.key && value.name && value.roots.length);
    projects.sort((a, b) => b.pinned - a.pinned || (a.pinned ? rank(pinOrder, a.key) - rank(pinOrder, b.key) : 0) || rank(order, a.key) - rank(order, b.key));
    return {
      projects, servers,
      byId: new Map(projects.flatMap(value => [[value.key, value], [value.id, value]])),
      assignments: new Map(entries(parse(global.get('thread-project-assignments'))).map(([id, value]) => [id, text(value?.projectId)])),
      owners: new Map(entries(parse(global.get('thread-project-membership-host-ids'))))
    };
  } finally { db.close(); }
}

// Attaches to the Codex server that already runs there, as the Codex app does. It never installs or starts one.
function serverConnection(server, spawnProcess = spawn) {
  if (!server.target) throw new Error('The Codex app has no SSH address for this server.');
  const args = ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=12', '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3', '-o', 'ControlMaster=no', '-o', 'ControlPath=none', '-o', 'Compression=yes'];
  if (server.port) args.push('-p', String(server.port));
  if (server.key) args.push('-i', server.key);
  args.push(server.target, `exec sh -c 'PATH="\${CODEX_INSTALL_DIR:-$HOME/.local/bin}:$PATH"; export PATH; exec codex app-server proxy'`);
  const connection = new CodexConnection((command, _args, options) => spawnProcess(command, args, options));
  const open = connection.connect.bind(connection);
  connection.connect = () => open({ mode: 'ssh', host: 'server', cwd: '/', sharedServer: true });
  return connection;
}

// What every phone connection shares, so a phone that reconnects sees its list at once.
class CodexApp {
  constructor({ home, file, log = console.error }) {
    this.home = home; this.file = file; this.log = log;
    this.catalogs = new Map(); this.owners = new Map();
    this.readAt = 0; this.organization = null; this.problem = '';
    try { this.moves = new Map(entries(JSON.parse(fs.readFileSync(file, 'utf8')).threads)); } catch { this.moves = new Map(); }
  }
  read() {
    if (Date.now() - this.readAt < 1000) return this.organization;
    try { this.organization = readOrganization(this.home); this.problem = ''; }
    catch (error) {
      if (this.problem !== error.message) this.log('Could not read the Codex app’s projects: ' + error.message);
      this.problem = error.message;
    }
    this.readAt = Date.now();
    return this.organization;
  }
  catalog(server) {
    if (!this.catalogs.has(server)) this.catalogs.set(server, { threads: new Map(), checkedAt: 0, completeAt: 0, changes: 0, loading: null });
    return this.catalogs.get(server);
  }
  changed(server) { const catalog = this.catalog(server); catalog.changes++; catalog.checkedAt = 0; }
  refresh(server, pool) {
    const catalog = this.catalog(server);
    if (Date.now() - catalog.checkedAt < (server ? serverRefresh : localRefresh)) return null;
    return catalog.loading ??= this.load(server, catalog, pool).finally(() => { catalog.loading = null; });
  }
  async load(server, catalog, pool) {
    const { changes } = catalog, complete = Date.now() - catalog.completeAt > completeRefresh;
    const found = new Map();
    let cursor = null, news = true;
    do {
      // The newest conversations come first, so a short page usually shows that nothing changed.
      const page = await pool.call('thread/list', { limit: complete || found.size ? 100 : 10, cursor, sortKey: 'updated_at', modelProviders: [] });
      news = false;
      for (const thread of page.data) {
        if (catalog.threads.get(thread.id)?.updatedAt !== thread.updatedAt) news = true;
        found.set(thread.id, thread); this.owners.set(thread.id, server);
      }
      cursor = page.nextCursor;
    } while (cursor && (complete || news) && found.size < maxThreads);
    if (complete) { catalog.threads = found; catalog.completeAt = Date.now(); }
    else for (const [id, thread] of found) catalog.threads.set(id, thread);
    catalog.checkedAt = catalog.changes === changes ? Date.now() : 0;
  }
  owner(organization, threadId) {
    if (this.owners.has(threadId)) return this.owners.get(threadId);
    const server = organization.owners.get(threadId);
    return organization.servers.has(server) ? server : null;
  }
  projectId(organization, thread, server) {
    const assigned = organization.assignments.get(thread.id) || null, move = this.moves.get(thread.id);
    // A later change in the Codex app replaces a move made from the phone.
    if (move && move.was === assigned) return organization.byId.get(move.project)?.id ?? move.project;
    const project = organization.byId.get(assigned);
    if (project && project.server === server) return project.id;
    return server ? null : thread.projectId || null;
  }
  move(organization, threadId, project) {
    const assigned = id => organization.assignments.get(id) || null;
    for (const [id, move] of this.moves) if (move.was !== assigned(id)) this.moves.delete(id);
    this.moves.set(threadId, { project, was: assigned(threadId) });
    writePrivate(this.file, { version: 1, threads: Object.fromEntries(this.moves) });
  }
}

class CodexAppPool extends EventEmitter {
  constructor(app, makePool, connectServer = serverConnection) {
    super();
    this.app = app; this.makePool = makePool; this.connectServer = connectServer;
    this.servers = new Map(); this.requests = new Map(); this.closed = true; this.update = null;
    this.local = makePool();
    this.local.on('notification', message => this.receive(message, null));
  }
  get ready() { return this.local.ready; }
  get session() { return this.local.session; }
  listProviders() { return this.local.listProviders(); }

  async connect(options) {
    this.options = options; this.closed = false;
    const result = await this.local.connect(options);
    this.openServers(this.app.read());
    return result;
  }
  disconnect() {
    this.closed = true;
    clearTimeout(this.update); this.update = null;
    this.local.disconnect();
    for (const server of this.servers.values()) server.pool?.disconnect();
    this.servers.clear(); this.requests.clear();
  }
  openServers(organization) {
    for (const id of new Set(organization?.projects.map(project => project.server).filter(Boolean))) {
      const server = this.servers.get(id);
      if (!server || !server.pool && !server.opening && Date.now() - server.failedAt > retryDelay) this.open(id).catch(() => {});
    }
  }
  async open(id) {
    const details = this.app.read()?.servers.get(id);
    if (!details) throw new Error('This server is no longer set up in the Codex app.');
    if (this.closed) throw new Error('Disconnected from server.');
    let server = this.servers.get(id);
    if (!server) this.servers.set(id, server = { id, pool: null, opening: null, error: '', failedAt: 0 });
    server.name = details.name;
    if (server.pool?.ready && !server.opening) return server.pool;
    return server.opening ??= this.start(server, details).finally(() => { server.opening = null; this.updated(); });
  }
  async start(server, details) {
    const pool = this.makePool(() => this.connectServer(details));
    pool.on('notification', message => { if (server.pool === pool) this.receive(message, server); });
    server.pool = pool;
    try {
      await pool.connect(this.options);
      if (this.closed) throw new Error('Disconnected from server.');
      server.error = '';
      return pool;
    } catch (error) {
      if (server.pool === pool) server.pool = null;
      pool.disconnect();
      this.failed(server, error.message);
      throw new Error(server.error);
    }
  }
  failed(server, message) {
    const reason = String(message || '').trim().split('\n').at(-1).slice(0, 200);
    server.error = `Could not reach ${server.name}. ${reason}`.trim();
    server.failedAt = Date.now();
  }
  // Asks the phone to load its list again, once when several servers answer together.
  updated() {
    if (this.closed || this.update) return;
    this.update = setTimeout(() => { this.update = null; this.emit('notification', { method: 'project/changed', params: {} }); }, 250);
  }

  receive(message, server) {
    const { method, params = {} } = message, id = server?.id ?? null;
    if (server) {
      if (method === 'connection/closed') {
        server.pool = null;
        for (const [key, request] of this.requests) if (request.server === server) this.requests.delete(key);
        this.failed(server, params.message);
        this.updated();
        return;
      }
      // Account, model and settings news from a server would replace this computer's own.
      if (!params.threadId && !params.thread) return;
    }
    const threadId = params.threadId || params.thread?.id;
    if (threadId && !this.app.owners.has(threadId)) this.app.owners.set(threadId, id);
    if (changesList.has(method)) this.app.changed(id);
    const organization = this.app.read();
    const shown = { ...message, params: organization && params.thread ? { ...params, thread: this.place(organization, params.thread, id) } : params };
    if (server) {
      const key = request => `${id}#${request}`;
      if (message.id !== undefined) { shown.id = key(message.id); this.requests.set(shown.id, { server, id: message.id }); }
      if (params.requestId !== undefined) {
        shown.params = { ...shown.params, requestId: key(params.requestId) };
        if (method === 'serverRequest/resolved') this.requests.delete(shown.params.requestId);
      }
    }
    this.emit('notification', shown);
  }
  async respond(id, result) {
    const request = this.requests.get(id);
    if (!request) return this.local.respond(id, result);
    if (!request.server.pool) throw new Error(request.server.error);
    await request.server.pool.respond(request.id, result);
    this.requests.delete(id);
  }

  place(organization, thread, server) {
    return thread && { ...thread, projectId: this.app.projectId(organization, thread, server), ...(server ? { server: organization.servers.get(server)?.name || 'Unknown server' } : {}) };
  }
  async call(method, params = {}, timeout, hooks) {
    const organization = this.app.read();
    if (!organization) return this.local.call(method, params, timeout, hooks);
    if (method === 'project/list') return this.projects(organization, timeout);
    if (method === 'thread/list' && !params.provider && !params.archived) {
      return params.searchTerm ? this.search(organization, params, timeout, hooks) : this.list(organization, params);
    }
    if (method === 'thread/start') return this.startThread(organization, params, timeout);
    if (method === 'thread/metadata/update' && Object.hasOwn(params, 'projectId')) return this.moveThread(organization, params, timeout);
    const server = params.threadId ? this.app.owner(organization, params.threadId) : null;
    const pool = server ? await this.open(server) : this.local;
    const result = await pool.call(method, params, timeout, hooks);
    if (params.threadId && !/\/(list|read|resume)$/.test(method)) this.app.changed(server);
    return result?.thread ? { ...result, thread: this.place(organization, result.thread, server) } : result;
  }
  async projects(organization, timeout) {
    const native = [];
    let cursor = null;
    do {
      const page = await this.local.call('project/list', { limit: 100, cursor, sortKey: 'position', sortDirection: 'asc' }, timeout);
      native.push(...page.data); cursor = page.nextCursor;
    } while (cursor);
    this.openServers(organization);
    const data = organization.projects.map(({ id, name, roots, pinned, collapsed, server }) => {
      const connection = this.servers.get(server);
      return { ...native.find(project => project.id === id), id, name, roots, pinned, collapsed, provider: 'codex', ...(server ? {
        server: organization.servers.get(server)?.name || 'Unknown server',
        serverStatus: connection?.opening ? 'connecting' : connection?.pool ? 'connected' : 'offline', serverError: connection?.error || ''
      } : {}) };
    });
    const known = new Set(data.map(project => project.id));
    return { data: [...data, ...native.filter(project => !known.has(project.id)).map(project => ({ ...project, pinned: false }))], nextCursor: null, providers: ['codex'] };
  }
  async list(organization, params) {
    const project = params.projectId ? organization.byId.get(params.projectId) : null;
    const sources = project ? [project.server] : [null, ...new Set(organization.projects.map(value => value.server).filter(Boolean))];
    await Promise.all(sources.map(async id => {
      if (!id) return this.app.refresh(null, this.local);
      const server = this.servers.get(id);
      // An unreachable server keeps its last list. Its project shows why it is offline.
      if (server?.pool && !server.opening) await this.app.refresh(id, server.pool)?.catch(() => {});
    }));
    const key = params.sortKey === 'created_at' ? 'createdAt' : 'updatedAt', direction = params.sortDirection === 'asc' ? 1 : -1;
    const rows = sources.flatMap(id => [...this.app.catalog(id).threads.values()].map(thread => this.place(organization, thread, id)))
      .filter(thread => params.projectId === undefined || (thread.projectId || null) === (params.projectId || null))
      .sort((a, b) => direction * ((a[key] || 0) - (b[key] || 0)));
    const start = String(params.cursor || '').startsWith(cursorPrefix) ? Number(params.cursor.slice(cursorPrefix.length)) || 0 : 0;
    const end = start + (params.limit || 50);
    return { data: rows.slice(start, end), nextCursor: end < rows.length ? cursorPrefix + end : null, providers: ['codex'] };
  }
  async search(organization, params, timeout, hooks) {
    const place = id => thread => this.place(organization, thread, id);
    const titles = hooks?.onSearchTitles && { ...hooks, onSearchTitles: threads => hooks.onSearchTitles(threads.map(place(null))) };
    const servers = params.cursor ? [] : [...this.servers.values()].filter(server => server.pool && !server.opening);
    const [local, ...found] = await Promise.all([
      this.local.call('thread/list', params, timeout, titles || hooks),
      ...servers.map(server => server.pool.call('thread/list', params, timeout).then(page => {
        for (const thread of page.data) this.app.owners.set(thread.id, server.id);
        return page.data.map(place(server.id));
      }, () => []))
    ]);
    const data = [...local.data.map(place(null)), ...found.flat()];
    return { ...local, data: found.length ? data.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)) : data };
  }
  async startThread(organization, params, timeout) {
    const project = params.projectId ? organization.byId.get(params.projectId) : null;
    const server = project?.server ?? null, pool = server ? await this.open(server) : this.local;
    const { projectId, ...native } = params;
    const result = await pool.call('thread/start', project && !project.native ? native : params, timeout);
    this.app.owners.set(result.thread.id, server);
    if (project && !project.native) this.app.move(organization, result.thread.id, project.key);
    this.app.changed(server);
    return { ...result, thread: this.place(organization, result.thread, server) };
  }
  async moveThread(organization, params, timeout) {
    const { threadId, projectId, ...other } = params;
    const project = projectId ? organization.byId.get(projectId) : null, server = this.app.owner(organization, threadId);
    if (projectId && (project?.server ?? null) !== server) throw new Error('A conversation can only move to a project on the same computer.');
    const pool = server ? await this.open(server) : this.local;
    // Only this computer's Codex knows its project ids.
    const native = !server && (!project || project.native) ? params : { threadId, ...other };
    const result = Object.keys(native).length > 1 ? await pool.call('thread/metadata/update', native, timeout)
      : await pool.call('thread/read', { threadId, includeTurns: false }, timeout);
    this.app.move(organization, threadId, project?.key ?? (projectId || null));
    this.app.changed(server);
    return { ...result, thread: this.place(organization, result.thread, server) };
  }
}

module.exports = { CodexApp, CodexAppPool, readOrganization, serverConnection };
