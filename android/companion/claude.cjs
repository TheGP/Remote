// Keeps one Claude Code connection for all phones. A phone that locks or loses its signal only detaches,
// so a running reply continues and a waiting question is still there when the phone returns.
const { EventEmitter } = require('node:events');
const { ClaudeCodeConnection } = require('../../claude-code.cjs');

class SharedClaude {
  constructor({ workspace, executablePath = '' }, create = () => new ClaudeCodeConnection()) {
    this.options = { mode: 'local', localCwd: workspace, executablePath };
    this.agent = create();
    this.phones = new Set(); this.questions = new Map(); this.opening = null;
    this.agent.on('notification', message => {
      if (message.id !== undefined) this.questions.set(message.id, message);
      if (message.method === 'serverRequest/resolved') this.questions.delete(message.params.requestId);
      for (const phone of this.phones) phone.emit('notification', message);
    });
    this.agent.on('diagnostic', entry => { for (const phone of this.phones) phone.emit('diagnostic', entry); });
  }
  get busy() { return this.agent.runs.size > 0 || (this.agent.locks ?? this.agent.starting).size > 0; }
  async attach(phone) {
    // The first phone to return loads a changed model, address or token, unless a reply is still running.
    const reload = !this.agent.ready || !this.phones.size && !this.busy;
    this.phones.add(phone);
    if (!this.opening && reload) {
      this.questions.clear();
      this.opening = this.agent.connect(this.options).finally(() => { this.opening = null; });
    }
    try { await this.opening; }
    catch (error) { this.phones.delete(phone); throw error; }
  }
  // Codex repeats an unanswered question when a phone opens the conversation, so Claude Code does too.
  repeat(phone, threadId) {
    for (const message of this.questions.values()) if (message.params.threadId === threadId) phone.emit('notification', message);
  }
  close() { this.phones.clear(); this.questions.clear(); this.agent.disconnect(); }
}

class ClaudePhone extends EventEmitter {
  constructor(shared) { super(); this.shared = shared; }
  get ready() { return this.shared.phones.has(this) && this.shared.agent.ready; }
  connect() { return this.shared.attach(this); }
  async call(method, params) {
    const result = await this.shared.agent.call(method, params);
    if (method === 'thread/read' || method === 'thread/resume') this.shared.repeat(this, params.threadId);
    return result;
  }
  respond(id, result) { return this.shared.agent.respond(id, result); }
  rejectRequest(id) { return this.shared.agent.rejectRequest(id); }
  disconnect() { this.shared.phones.delete(this); }
}

module.exports = { SharedClaude, ClaudePhone };
