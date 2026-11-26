'use strict';

// Board data client: fetch, cache, digest, and mutations. No DOM.
(() => {
  const VC = window.VoiceCore;

  function create(env) {
    let snapshot = { rev: -1, live: true, tasks: [], untracked: [], warning: '' };
    let signature = '';
    let flight = null;
    const listeners = new Set();

    function titleOf(task) {
      const title = VC.collapse(task && task.title);
      return title ? VC.truncate(title, 44) : 'Untitled';
    }

    function signatureOf(next) {
      return [
        next.rev,
        next.live ? 1 : 0,
        next.warning,
        next.tasks.map((task) => `${task.id}:${task.status}:${task.busy ? 1 : 0}:${task.approvals}`).join(','),
      ].join('|');
    }

    function publish(next) {
      const nextSignature = signatureOf(next);
      snapshot = next;
      if (nextSignature === signature) return snapshot;
      signature = nextSignature;
      for (const listener of listeners) {
        try {
          listener(snapshot);
        } catch {
        }
      }
      return snapshot;
    }

    async function load() {
      if (flight) return flight;
      flight = (async () => {
        try {
          const body = await env.get('/local/board');
          return publish({
            rev: Number(body && body.rev) || 0,
            live: body ? body.live !== false : false,
            tasks: Array.isArray(body && body.tasks) ? body.tasks : [],
            untracked: Array.isArray(body && body.untracked) ? body.untracked : [],
            warning: typeof body?.warning === 'string' ? body.warning : '',
          });
        } finally {
          flight = null;
        }
      })();
      return flight;
    }

    function byId(id) {
      return snapshot.tasks.find((task) => task.id === id) || null;
    }

    async function setStatus(id, status, options = {}) {
      const body = { status, source: options.source || 'voice' };
      if (options.ifStatus) body.ifStatus = options.ifStatus;
      if (options.note !== undefined) body.note = options.note;
      if (options.pending !== undefined) body.pending = options.pending;
      await env.patch(`/local/board/${encodeURIComponent(id)}`, body);
      return load();
    }

    async function setPending(id, pending) {
      await env.patch(`/local/board/${encodeURIComponent(id)}`, {
        pending,
        source: 'voice',
      });
      return load();
    }

    async function add(id, options = {}) {
      await env.put(`/local/board/${encodeURIComponent(id)}`, {
        status: options.status === 'doing' ? 'doing' : 'todo',
        ...(options.note ? { note: options.note } : {}),
      });
      return load();
    }

    async function remove(id) {
      await env.del(`/local/board/${encodeURIComponent(id)}`);
      return load();
    }

    async function advance(id) {
      const task = byId(id);
      if (!task || task.orphaned) return null;
      if (task.status === 'todo') {
        try {
          await setStatus(id, 'doing', { ifStatus: 'todo' });
          return { previous: 'todo' };
        } catch {
          return null;
        }
      }
      if (task.status === 'done') {
        try {
          await setStatus(id, 'doing', { ifStatus: 'done' });
          return { previous: 'done' };
        } catch {
          return null;
        }
      }
      return null;
    }

    function liveTasks() {
      return snapshot.tasks.filter((task) => !task.orphaned);
    }

    function counts() {
      const result = { todo: 0, doing: 0, done: 0 };
      for (const task of liveTasks()) {
        if (result[task.status] !== undefined) result[task.status] += 1;
      }
      return result;
    }

    function digest() {
      const tasks = liveTasks();
      if (!tasks.length) return 'Board: empty.';
      const doing = tasks.filter((task) => task.status === 'doing');
      const todo = tasks.filter((task) => task.status === 'todo');
      const done = tasks.filter((task) => task.status === 'done');
      const parts = [];
      if (doing.length) {
        const names = doing.slice(0, 2).map((task) => `${titleOf(task)} (${task.busy ? 'working' : 'idle'})`);
        parts.push(`in progress: ${names.join(', ')}${doing.length > 2 ? ` +${doing.length - 2}` : ''}`);
      }
      if (todo.length) {
        const names = todo.slice(0, 2).map(titleOf);
        parts.push(`to do: ${names.join(', ')}${todo.length > 2 ? ` +${todo.length - 2}` : ''}`);
      }
      if (done.length) parts.push(`done ${done.length}`);
      const text = `Board: ${parts.join('; ')}.`;
      return text.length > 240 ? `${text.slice(0, 237)}...` : text;
    }

    return {
      load,
      tasks: () => snapshot.tasks.slice(),
      liveTasks,
      untracked: () => snapshot.untracked.slice(),
      byId,
      counts,
      digest,
      setStatus,
      setPending,
      add,
      remove,
      advance,
      rev: () => snapshot.rev,
      live: () => snapshot.live,
      warning: () => snapshot.warning,
      clearWarning: () => {
        snapshot = { ...snapshot, warning: '' };
      },
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
  }

  window.VoiceBoard = { create };
})();
