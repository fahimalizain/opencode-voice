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
        next.tasks
          .map(
            (task) =>
              `${task.id}:${task.status}:${task.busy ? 1 : 0}:${task.approvals}:${task.note}:${task.why}:${task.context}:${task.request}:${task.title}`,
          )
          .join(','),
        next.untracked.map((item) => `${item.id}:${item.title}:${item.busy ? 1 : 0}`).join(','),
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

    async function load(options = {}) {
      if (flight) {
        if (options.fresh) return flight.catch(() => {}).then(() => load({ fresh: true }));
        return flight;
      }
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
      if (options.why !== undefined) body.why = options.why;
      if (options.context !== undefined) body.context = options.context;
      if (options.request !== undefined) body.request = options.request;
      if (options.pending !== undefined) body.pending = options.pending;
      const result = await env.patch(`/local/board/${encodeURIComponent(id)}`, body);
      await load({ fresh: true });
      return result || {};
    }

    async function setDetails(id, options = {}) {
      const body = { source: options.source || 'voice' };
      if (options.note !== undefined) body.note = options.note;
      if (options.why !== undefined) body.why = options.why;
      if (options.context !== undefined) body.context = options.context;
      if (options.request !== undefined) body.request = options.request;
      const result = await env.patch(`/local/board/${encodeURIComponent(id)}`, body);
      await load({ fresh: true });
      return result || {};
    }

    async function setPending(id, pending) {
      const result = await env.patch(`/local/board/${encodeURIComponent(id)}`, {
        pending,
        source: 'voice',
      });
      await load({ fresh: true });
      return result || {};
    }

    async function add(id, options = {}) {
      const result = await env.put(`/local/board/${encodeURIComponent(id)}`, {
        status: options.status || 'todo',
        ...(options.note ? { note: options.note } : {}),
        ...(options.why ? { why: options.why } : {}),
        ...(options.context ? { context: options.context } : {}),
        ...(options.request ? { request: options.request } : {}),
      });
      await load({ fresh: true });
      return result || {};
    }

    async function remove(id) {
      await env.del(`/local/board/${encodeURIComponent(id)}`);
      return load();
    }

    async function advance(id) {
      try {
        await load({ fresh: true });
      } catch {
      }
      const task = byId(id);
      if (!task || task.orphaned) return null;
      if (task.status === 'todo') {
        try {
          await setStatus(id, 'doing', { ifStatus: 'todo', source: 'auto' });
          return { previous: 'todo' };
        } catch {
          return null;
        }
      }
      if (task.status === 'done') {
        try {
          await setStatus(id, 'doing', { ifStatus: 'done', source: 'auto' });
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
        const names = doing.slice(0, 2).map(titleOf);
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

    function brief(max = 700) {
      const tasks = liveTasks();
      if (!tasks.length) return '';
      const lines = [];
      let total = 0;
      for (const status of ['doing', 'todo']) {
        for (const task of tasks) {
          if (task.status !== status) continue;
          if (lines.length >= 6) return lines.join('\n');
          const reason = VC.truncate(task.why || task.note, 140);
          const line = `- ${titleOf(task)} (${status === 'doing' ? 'in progress' : 'to do'})${reason ? `: ${reason}` : ''}`;
          if (total + line.length + 1 > max) continue;
          lines.push(line);
          total += line.length + 1;
        }
      }
      return lines.join('\n');
    }

    return {
      load,
      tasks: () => snapshot.tasks.slice(),
      liveTasks,
      untracked: () => snapshot.untracked.slice(),
      byId,
      counts,
      digest,
      brief,
      setStatus,
      setDetails,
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
