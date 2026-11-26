'use strict';

// Task board tools: read the board, move a card. Board state lives in the proxy.
(() => {
  const VC = window.VoiceCore;

  const STATUS_WORD = { todo: 'to do', doing: 'in progress', done: 'done' };
  const STATUS_TITLE = { todo: 'To do', doing: 'In progress', done: 'Done' };

  const DEFINITIONS = [
    {
      type: 'function',
      name: 'board',
      description:
        "Read the user's task board. Use for what's next, what's on my plate, what is in progress, or finding a task by name. Groups are in progress, to do, and done.",
      tier: 'core',
      parameters: {
        type: 'object',
        properties: {
          status: {
            type: 'string',
            enum: ['todo', 'doing', 'done', 'all'],
            description: 'Limit to one column. Defaults to all.',
          },
          query: {
            type: 'string',
            description: 'Words from a task title or project, including sessions not on the board.',
          },
        },
        required: [],
        additionalProperties: false,
      },
    },
    {
      type: 'function',
      name: 'move_task',
      description:
        'Move a task to to do, in progress, or done, or take it off the board. Moves are reversible and never stop or archive the session.',
      tier: 'core',
      parameters: {
        type: 'object',
        properties: {
          session: {
            type: 'string',
            description: 'Task or session title, project, ref such as t1, or omit for the focused task.',
          },
          status: {
            type: 'string',
            enum: ['todo', 'doing', 'done', 'remove'],
            description: 'Where to move it. Remove takes it off the board but leaves the session.',
          },
          note: {
            type: 'string',
            maxLength: 120,
            description: 'Optional short note to show on the card.',
          },
        },
        required: ['status'],
        additionalProperties: false,
      },
    },
  ];

  function statusOf(value) {
    const text = VC.normalize(value);
    if (/^(todo|to do|backlog|not started|pending)$/.test(text)) return 'todo';
    if (/^(doing|in progress|progress|start|started|active)$/.test(text)) return 'doing';
    if (/^(done|complete|completed|finished|finish)$/.test(text)) return 'done';
    if (/^(remove|delete|off|drop|take it off|off the board)$/.test(text)) return 'remove';
    return '';
  }

  function nameOf(task) {
    const title = VC.collapse(task && task.title);
    if (!title || /^ses[_-]/i.test(title)) return 'an untitled session';
    return `"${VC.truncate(title, 48)}"`;
  }

  function projectOf(task) {
    const project = VC.speakPath(task && task.project);
    return project ? ` in ${project}` : '';
  }

  function stateOf(task) {
    if (task.status === 'doing') return task.busy ? ', working' : ', idle';
    return '';
  }

  function listTasks(tasks, limit = 3) {
    const shown = tasks.slice(0, limit).map((task) => `${nameOf(task)}${stateOf(task)}`);
    const rest = tasks.length - shown.length;
    if (!shown.length) return '';
    let text = VC.speakList(shown, limit);
    if (rest > 0) text += `, and ${rest} more`;
    return text;
  }

  function remember(env, refs, tasks) {
    for (const task of tasks) {
      if (!task || !task.id) continue;
      const token = env.refs.add('t', task.id);
      if (token) refs[token] = task.id;
    }
  }

  function candidate(env, tasks) {
    if (!env.resolver || typeof env.resolver.setCandidates !== 'function') return;
    env.resolver.setCandidates(
      tasks.map((task) => ({
        id: task.id,
        title: task.title,
        directory: task.project,
        updated: task.updatedAt,
        busy: task.busy,
        outcome: task.outcome,
      })),
    );
  }

  async function readBoard(args, env) {
    const board = env.board;
    if (!board) return VC.fail('The board is unavailable right now.');

    const query = VC.collapse(args.query).slice(0, 80);
    if (query) return searchTasks(query, env, board);

    const wanted = ['todo', 'doing', 'done'].includes(args.status) ? args.status : 'all';
    let tasks = board.liveTasks();
    if (wanted !== 'all') tasks = tasks.filter((task) => task.status === wanted);
    if (!tasks.length) {
      if (wanted !== 'all') return VC.ok(`Nothing is ${STATUS_WORD[wanted]} on the board.`);
      return VC.ok('Your board is empty. Say add a task to start one.');
    }

    const order = wanted === 'all' ? ['doing', 'todo', 'done'] : [wanted];
    const parts = [];
    const spoken = [];
    for (const status of order) {
      const group = tasks.filter((task) => task.status === status);
      if (!group.length) continue;
      if (status === 'done' && wanted === 'all') {
        parts.push(`${group.length} done.`);
        continue;
      }
      const shown = group.slice(0, status === 'doing' ? 3 : 4);
      spoken.push(...shown);
      parts.push(`${STATUS_TITLE[status]}: ${listTasks(shown)}.`);
    }

    const refs = {};
    remember(env, refs, spoken);
    candidate(env, spoken);
    const say = VC.sentenceTrim(parts.join(' '), 340);
    return VC.ok(say, {
      refs,
      counts: board.counts(),
      status: wanted,
    });
  }

  function searchTasks(query, env, board) {
    const needle = VC.normalize(query);
    const words = needle.split(' ').filter(Boolean);
    if (!words.length) return VC.fail('What task are you looking for?');
    const matches = (item) => {
      const hay = VC.normalize(`${item.title || ''} ${item.project || ''}`);
      return words.every((word) => hay.includes(word));
    };

    const cards = board.tasks().filter((task) => !task.orphaned && matches(task));
    const others = board.untracked().filter(matches);
    if (!cards.length && !others.length) return VC.fail(`Nothing matches "${query}".`);
    if (env.addSession) {
      for (const item of others) env.addSession(item);
    }

    const refs = {};
    const shownCards = cards.slice(0, 3);
    remember(env, refs, shownCards);
    candidate(env, [...shownCards, ...others.slice(0, 3)]);

    const parts = [];
    if (shownCards.length) {
      parts.push(
        shownCards
          .map(
            (task) =>
              `${nameOf(task)} is ${STATUS_WORD[task.status]}${projectOf(task)}${stateOf(task)}`,
          )
          .join('; '),
      );
    }
    if (others.length) {
      const names = others
        .slice(0, 2)
        .map((item) => `${nameOf(item)}${projectOf({ project: item.project })}`);
      parts.push(`Not on the board: ${names.join(' and ')}.`);
    }
    return VC.ok(VC.sentenceTrim(`${parts.join('. ')}.`, 340), {
      refs,
      onBoard: cards.length,
      untracked: others.length,
    });
  }

  function resolveTask(env, raw) {
    const board = env.board;
    const text = typeof raw === 'string' ? raw.trim() : '';
    if (text) {
      const direct = env.refs.get(text);
      if (direct) {
        const task = board.byId(direct);
        if (task) return { task, id: direct };
      }
    }
    const result = env.resolver.resolve(text);
    if (result.session) {
      return { id: result.session.id, task: board.byId(result.session.id), session: result.session };
    }
    if (result.choice) return { choice: result.choice };
    return {};
  }

  async function moveTask(args, env) {
    const board = env.board;
    if (!board) return VC.fail('The board is unavailable right now.');
    const status = statusOf(args.status);
    if (!status) return VC.fail('To do, in progress, done, or off the board?');

    const target = resolveTask(env, args.session);
    if (target.choice) {
      const parts = target.choice.slice(0, 3).map((session) => {
        const task = board.byId(session.id);
        const where = task ? STATUS_WORD[task.status] : 'not on the board';
        const project = projectOf(task || { project: session.directory });
        return `${nameOf(task || session)} ${where}${project}`;
      });
      return VC.fail(`${parts.join('; ')}. Which one?`, {
        needs: 'choice',
        choices: target.choice.slice(0, 4).map((session) => ({
          ref: env.refs.add('s', session.id),
          title: VC.collapse(session.title),
        })),
      });
    }
    if (!target.id && args.session) {
      const needle = VC.normalize(args.session);
      const matches = board
        .liveTasks()
        .filter((task) => {
          const hay = VC.normalize(task.title);
          return hay && (hay.includes(needle) || needle.includes(hay));
        });
      if (matches.length === 1) target.task = matches[0];
      if (matches.length === 1) target.id = matches[0].id;
      if (matches.length > 1) {
        return VC.fail(
          `${matches.slice(0, 3).map((task) => `${nameOf(task)} ${STATUS_WORD[task.status]}`).join('; ')}. Which one?`,
        );
      }
    }
    if (!target.id) return VC.fail("I couldn't find that task on the board or in recent sessions.");

    const title = nameOf(target.task || target.session);
    const refs = {};
    const ref = env.refs.add('t', target.id);
    if (ref) refs[ref] = target.id;

    try {
      if (status === 'remove') {
        if (!target.task) return VC.ok(`${title} is not on the board.`);
        await board.remove(target.id);
        return VC.ok(`Removed ${title} from the board. The session is still there.`, { refs });
      }

      if (!target.task) {
        await board.add(target.id, { status });
        return VC.ok(`Added ${title} to the board as ${STATUS_WORD[status]}.`, { refs });
      }

      const previous = target.task.status;
      const busy = target.task.busy;
      const pending = target.task.pending;
      if (args.note !== undefined) {
        await board.setStatus(target.id, status, { note: VC.collapse(args.note).slice(0, 120) });
      } else {
        await board.setStatus(target.id, status);
      }

      let say;
      if (status === 'doing' && previous === 'done') {
        say = `Moved ${title} back to in progress.`;
      } else if (previous === status) {
        say = `${title} is already ${STATUS_WORD[status]}.`;
      } else {
        say = `Moved ${title} to ${STATUS_WORD[status]}.`;
      }

      if (status === 'doing' && pending && !busy) {
        try {
          await env.post(`/api/session/${encodeURIComponent(target.id)}/prompt`, {
            text: pending,
            delivery: 'steer',
          });
          await board.setPending(target.id, '');
          say = `Started ${title}.`;
        } catch {
          say = `Moved ${title} to in progress, but I couldn't send the saved task text.`;
        }
      } else if (status === 'doing' && pending && busy) {
        say += " It's already running, so I left the saved task on the card.";
      } else if (status === 'doing' && !busy) {
        say += ' It has nothing to do yet; what should it work on?';
      }

      if ((status === 'todo' || status === 'done') && busy) {
        say += " It's still working; want me to stop it?";
      }
      return VC.ok(VC.sentenceTrim(say, 340), { refs, status, previous });
    } catch {
      return VC.fail('I could not update the board right now.');
    }
  }

  const HANDLERS = {
    board: { call: readBoard, failure: 'I could not read the board.' },
    move_task: { call: moveTask, failure: 'I could not move that task.' },
  };

  function cancelled(error) {
    return Boolean(error && error.kind === 'aborted');
  }

  async function run(name, args, env) {
    const handler = HANDLERS[name];
    if (!handler) return null;
    const input = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
    try {
      return await handler.call(input, env);
    } catch (error) {
      if (cancelled(error)) throw error;
      return VC.fail(handler.failure);
    }
  }

  window.VoiceToolsBoard = { run, definitions: () => DEFINITIONS };
})();
