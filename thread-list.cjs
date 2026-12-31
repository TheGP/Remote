const { randomUUID } = require('node:crypto');

const workspacePath = value => value.replace(/\\/g, '/').replace(/\/+$/, '').replace(/^([A-Z]):/, (_, drive) => drive.toLowerCase() + ':');
const expired = () => Object.assign(new Error('Conversation list expired. Refresh the list.'), { code: 'CONVERSATION_LIST_EXPIRED' });

class ThreadList {
  constructor() { this.loads = new Map(); this.pages = new Map(); }

  async list(params, load, current, maxLimit = Number.MAX_SAFE_INTEGER) {
    const search = params.searchTerm?.toLowerCase() || '', sort = params.sortKey === 'created_at' ? 'createdAt' : 'updatedAt';
    const direction = params.sortDirection === 'asc' ? 1 : -1;
    const signature = JSON.stringify([search, sort, direction, params.archived === true]), limit = params.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > maxLimit) throw new Error('Invalid conversation list page size.');
    const filter = params.workspaceFilter;
    if (filter != null && (!Array.isArray(filter.folders) || filter.folders.some(folder => typeof folder !== 'string') || typeof filter.exclude !== 'boolean')) throw new Error('Invalid conversation workspace filter.');
    const filterKey = JSON.stringify(filter ?? null);
    let snapshot, view, offset = 0;
    if (params.cursor) {
      const parts = String(params.cursor).split(':');
      if (parts.length !== 3) throw expired();
      const [id, viewId, index] = parts;
      snapshot = this.pages.get(id); offset = Number(index);
      view = snapshot?.views.get(filterKey);
      if (!snapshot || snapshot.signature !== signature || !view || view.id !== viewId || !Number.isSafeInteger(offset) || offset < 1 || offset >= view.data.length) throw expired();
    } else {
      // Only the first page selects archived IDs. Further pages use the same snapshot.
      const loadKey = params.archivedIds ? JSON.stringify([signature, params.archivedIds]) : signature;
      let loading = this.loads.get(loadKey);
      if (!loading) {
        loading = (async () => ({ id: randomUUID(), signature, data: await load({ search, sort, direction }), views: new Map() }))();
        this.loads.set(loadKey, loading);
      }
      try { snapshot = await loading; }
      finally { if (this.loads.get(loadKey) === loading) this.loads.delete(loadKey); }
      view = snapshot.views.get(filterKey);
      if (!view) {
        const folders = filter && new Set(filter.folders);
        const data = filter ? snapshot.data.filter(thread => Boolean(thread.cwd && folders.has(workspacePath(thread.cwd))) !== filter.exclude) : snapshot.data;
        view = { id: randomUUID(), data };
        snapshot.views.set(filterKey, view);
      }
    }
    if (!current()) throw new Error('The agent connection changed.');
    const next = offset + limit < view.data.length ? `${snapshot.id}:${view.id}:${offset + limit}` : null;
    if (next) {
      this.pages.delete(snapshot.id); this.pages.set(snapshot.id, snapshot);
      while (this.pages.size > 32) this.pages.delete(this.pages.keys().next().value);
    }
    return { data: view.data.slice(offset, offset + limit), nextCursor: next };
  }

  clear() { this.loads.clear(); this.pages.clear(); }
}

module.exports = { ThreadList, workspacePath };
