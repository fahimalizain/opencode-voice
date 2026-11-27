'use strict';

// Control tools: send work, interrupt, create and configure sessions.
(() => {
  const V = window.VoiceCore;
  const MAX_TEXT = 4000;
  const MAX_TITLE = 120;
  const FLOOR = 0.34;
  const CONFIDENT = 0.6;
  const MARGIN = 0.25;

  const DEFINITIONS = [
    {
      type: 'function',
      name: 'send_message',
      description:
        'Send an instruction to a session. Defaults to the viewed session. It can steer current work, queue after it, or be held without starting the session.',
      tier: 'core',
      parameters: {
        type: 'object',
        properties: {
          session: {
            type: 'string',
            description: 'Session title, project, or ref. Omit for the viewed session.',
          },
          text: {
            type: 'string',
            minLength: 1,
            maxLength: 4000,
            description: 'A clear instruction for the session agent.',
          },
          when: {
            type: 'string',
            enum: ['now', 'after_current', 'hold'],
            description:
              'now steers current work, after_current queues it, hold saves it without starting the session. Defaults to now.',
          },
          include_last_search: {
            type: 'boolean',
            description: 'Append the sources from the last web search to the message.',
          },
        },
        required: ['text'],
        additionalProperties: false,
      },
    },
    {
      type: 'function',
      name: 'interrupt',
      description: "Stop a session's current work. Defaults to the viewed session.",
      tier: 'core',
      parameters: {
        type: 'object',
        properties: {
          session: {
            type: 'string',
            description: 'Session title, project, or ref. Omit for the viewed session.',
          },
        },
        required: [],
        additionalProperties: false,
      },
    },
    {
      type: 'function',
      name: 'new_session',
      description:
        'Create an OpenCode session and put it on the task board. Give it a task to start it, or hold it in to do.',
      tier: 'core',
      parameters: {
        type: 'object',
        properties: {
          task: {
            type: 'string',
            description: 'The first instruction to give the new session.',
          },
          why: {
            type: 'string',
            maxLength: 400,
            description:
              'Why this task exists: the problem it solves, why it matters now, and what done looks like. Capture it from what the user said.',
          },
          context: {
            type: 'string',
            maxLength: 600,
            description:
              'Facts a fresh session needs to start: paths, decisions already made, constraints, links, related tasks.',
          },
          project: {
            type: 'string',
            description: 'Project name or folder to create the session in.',
          },
          agent: {
            type: 'string',
            description: 'Agent name for the new session.',
          },
          model: {
            type: 'string',
            description: 'Model name for the new session.',
          },
          title: {
            type: 'string',
            description: 'Title for the new session.',
          },
          start: {
            type: 'boolean',
            description:
              'Start working immediately. Defaults to true when a task is given, false otherwise.',
          },
        },
        required: [],
        additionalProperties: false,
      },
    },
    {
      type: 'function',
      name: 'run_command',
      description:
        'Run a saved OpenCode command in a session. Defaults to the viewed session.',
      tier: 'extended',
      parameters: {
        type: 'object',
        properties: {
          session: {
            type: 'string',
            description: 'Session title, project, or ref. Omit for the viewed session.',
          },
          name: {
            type: 'string',
            description: 'Name of the command to run.',
          },
          arguments: {
            type: 'string',
            description: 'Arguments to pass to the command.',
          },
        },
        required: ['name'],
        additionalProperties: false,
      },
    },
    {
      type: 'function',
      name: 'rename_session',
      description: 'Rename a session. Defaults to the viewed session.',
      tier: 'extended',
      parameters: {
        type: 'object',
        properties: {
          session: {
            type: 'string',
            description: 'Session title, project, or ref. Omit for the viewed session.',
          },
          title: {
            type: 'string',
            minLength: 1,
            maxLength: 120,
            description: 'The new title.',
          },
        },
        required: ['title'],
        additionalProperties: false,
      },
    },
    {
      type: 'function',
      name: 'compact_session',
      description: "Compact a session's history to free context. Defaults to the viewed session.",
      tier: 'extended',
      parameters: {
        type: 'object',
        properties: {
          session: {
            type: 'string',
            description: 'Session title, project, or ref. Omit for the viewed session.',
          },
        },
        required: [],
        additionalProperties: false,
      },
    },
    {
      type: 'function',
      name: 'set_agent_model',
      description:
        'Change the agent or model a session uses from its next step. Defaults to the viewed session.',
      tier: 'extended',
      parameters: {
        type: 'object',
        properties: {
          session: {
            type: 'string',
            description: 'Session title, project, or ref. Omit for the viewed session.',
          },
          agent: {
            type: 'string',
            description: 'Agent name or ref to switch to.',
          },
          model: {
            type: 'string',
            description: 'Model name or ref to switch to.',
          },
        },
        required: [],
        additionalProperties: false,
      },
    },
  ];

  function definitions() {
    return DEFINITIONS.map((definition) => ({ ...definition }));
  }

  function safeTitle(value) {
    const text = V.collapse(value);
    if (!text || /^ses[_-]/i.test(text)) return '';
    return text;
  }

  function displayTitle(session) {
    return safeTitle(session && session.title) || 'the session';
  }

  function quotedTitle(session) {
    const title = displayTitle(session);
    return title === 'the session' ? title : `"${title}"`;
  }

  function sessionLabel(session) {
    const title = displayTitle(session);
    const project = V.speakPath(session && session.directory);
    return project ? `${title} in ${project}` : title;
  }

  function choiceSay(list) {
    const parts = list.slice(0, 3).map((session) => {
      const title = displayTitle(session);
      const project = V.speakPath(session && session.directory);
      const state = session && session.busy ? 'working' : 'idle';
      return `${title}${project ? ` in ${project}` : ''}, ${state}`;
    });
    const lead = list.length === 1 ? 'Only one matches' : `${list.length} match`;
    return `${lead}: ${parts.join('; ')}. Which one?`;
  }

  function track(env, session) {
    const ref = env.refs.add('s', session.id);
    if (typeof env.addSession === 'function') env.addSession(session);
    env.setFocus(session.id);
    return ref;
  }

  async function advance(env, id) {
    if (!env.board || typeof env.board.advance !== 'function') return null;
    try {
      return await env.board.advance(id);
    } catch {
      return null;
    }
  }

  function resolveSession(env, input) {
    const result = env.resolver.resolve(typeof input === 'string' ? input : '');
    if (result.session) return { session: result.session };

    if (result.choice) {
      const options = result.choice.map(sessionLabel);
      return { fail: V.fail(choiceSay(result.choice), { needs: 'choice', options }) };
    }

    return { fail: V.fail(result.say || 'Which session do you mean?') };
  }

  function askChoice(say, options) {
    return V.fail(say, { needs: 'choice', options });
  }

  const GENERIC_WORDS = new Set([
    'agent',
    'command',
    'directory',
    'folder',
    'model',
    'project',
    'session',
  ]);

  function matchPhrase(value) {
    const phrase = V.collapse(value);
    const kept = phrase
      .split(' ')
      .filter((word) => !GENERIC_WORDS.has(V.normalize(word)));
    return kept.length ? kept.join(' ') : phrase;
  }

  function scoreName(text, phrase) {
    const haystack = V.normalize(text);
    const wanted = V.normalize(phrase);
    if (!haystack || !wanted) return 0;
    if (haystack === wanted) return 1.5;

    const wantedTokens = V.tokens(phrase);
    if (!wantedTokens.length) return 0;

    let hits = 0;
    for (const token of wantedTokens) {
      if (haystack.includes(token)) hits += 1;
    }

    let value = hits / wantedTokens.length;
    if (wantedTokens.length > 1 && haystack.includes(wanted)) {
      value = Math.min(1, value + 0.2);
    }
    if (haystack.startsWith(wanted)) value = Math.min(1.4, value + 0.1);
    return value;
  }

  function rank(items, phrase, textOf) {
    return items
      .map((item) => {
        const texts = [].concat(textOf(item)).filter(Boolean);
        const value = texts.reduce((best, text) => Math.max(best, scoreName(text, phrase)), 0);
        return { item, value };
      })
      .filter((entry) => entry.value >= FLOOR)
      .sort((a, b) => b.value - a.value)
      .slice(0, 4);
  }

  function confident(ranked) {
    const [best, second] = ranked;
    if (!best || best.value < CONFIDENT) return false;
    return !second || best.value - second.value >= MARGIN;
  }

  function choiceLabels(items, labelOf, detailOf) {
    const labels = items.map(labelOf);
    const counts = new Map();
    for (const label of labels) counts.set(label, (counts.get(label) || 0) + 1);

    return items.map((item, index) => {
      const label = labels[index];
      if (counts.get(label) > 1 && detailOf) return `${label} (${detailOf(item)})`;
      return label;
    });
  }

  function projectLabel(project) {
    return (
      safeTitle(project && project.name) ||
      V.speakPath(project && project.canonical) ||
      'an unnamed project'
    );
  }

  function agentLabel(agent) {
    return safeTitle(agent && agent.name) || safeTitle(agent && agent.id) || 'an agent';
  }

  function modelLabel(model) {
    return (
      safeTitle(model && model.name) ||
      safeTitle(model && model.modelID) ||
      safeTitle(model && model.id) ||
      'a model'
    );
  }

  function modelRef(model) {
    return { providerID: model.providerID, id: model.id || model.modelID };
  }

  function locationQuery(directory) {
    return directory ? `?location%5Bdirectory%5D=${encodeURIComponent(directory)}` : '';
  }

  async function chooseProject(env, phrase) {
    const wanted = matchPhrase(phrase);
    if (!wanted) return { entry: null, canonical: '', defaulted: false };

    let projects = [];
    try {
      const body = await env.get('/api/project');
      projects = Array.isArray(body) ? body : Array.isArray(body && body.data) ? body.data : [];
    } catch (error) {
      if (cancelled(error)) throw error;
      return { entry: null, canonical: '', defaulted: true };
    }

    projects = projects.filter((project) => project && safeTitle(project.canonical));
    if (!projects.length) return { entry: null, canonical: '', defaulted: true };

    const ranked = rank(projects, wanted, (project) => [
      project.name,
      V.speakPath(project.canonical),
      project.canonical,
    ]);

    if (!ranked.length) return { entry: null, canonical: '', defaulted: true };
    if (confident(ranked)) {
      return {
        entry: ranked[0].item,
        canonical: ranked[0].item.canonical,
        defaulted: false,
      };
    }

    const items = ranked.map((entry) => entry.item);
    const labels = choiceLabels(items, projectLabel, (project) => V.speakPath(project.canonical));
    return {
      fail: askChoice(
        `I found a few projects: ${V.speakList(labels, 3)}. Which one?`,
        labels,
      ),
    };
  }

  async function chooseAgent(env, phrase, directory) {
    const spoken = V.collapse(phrase);
    const wanted = matchPhrase(spoken);
    if (!wanted) return { entry: null };

    let agents = [];
    try {
      const body = await env.get(`/api/agent${locationQuery(directory)}`);
      agents = Array.isArray(body && body.data) ? body.data : Array.isArray(body) ? body : [];
    } catch (error) {
      if (cancelled(error)) throw error;
      return { fail: V.fail('I could not read the agent list.') };
    }

    agents = agents.filter((agent) => agent && safeTitle(agent.id));
    if (!agents.length) return { fail: V.fail('There are no agents available to choose from.') };

    const ranked = rank(agents, wanted, (agent) => [
      agent.name,
      agent.id,
      `${agent.id} ${agent.name || ''}`,
    ]);

    if (!ranked.length) {
      return { fail: V.fail(`I could not find an agent called "${spoken}".`) };
    }
    if (confident(ranked)) return { entry: ranked[0].item };

    const items = ranked.map((entry) => entry.item);
    const labels = choiceLabels(items, agentLabel, (agent) => agent.id);
    return {
      fail: askChoice(`I found a few agents: ${V.speakList(labels, 3)}. Which one?`, labels),
    };
  }

  async function chooseModel(env, phrase, directory) {
    const spoken = V.collapse(phrase);
    const wanted = matchPhrase(spoken);
    if (!wanted) return { entry: null };

    let models = [];
    try {
      const body = await env.get(`/api/model${locationQuery(directory)}`);
      models = Array.isArray(body && body.data) ? body.data : Array.isArray(body) ? body : [];
    } catch (error) {
      if (cancelled(error)) throw error;
      return { fail: V.fail('I could not read the model list.') };
    }

    models = models.filter(
      (model) =>
        model &&
        model.enabled !== false &&
        safeTitle(model.providerID) &&
        safeTitle(model.id || model.modelID),
    );
    if (!models.length) return { fail: V.fail('There are no models available to choose from.') };

    const ranked = rank(models, wanted, (model) => [
      model.name,
      model.modelID,
      model.id,
      `${model.providerID} ${model.modelID || model.id}`,
      // Choice labels disambiguate duplicate names as "Name (providerID)".
      `${modelLabel(model)} ${model.providerID}`,
    ]);

    if (!ranked.length) {
      return { fail: V.fail(`I could not find a model called "${spoken}".`) };
    }
    if (confident(ranked)) return { entry: ranked[0].item };

    const items = ranked.map((entry) => entry.item);
    const labels = choiceLabels(items, modelLabel, (model) => model.providerID);
    return {
      fail: askChoice(`I found a few models: ${V.speakList(labels, 3)}. Which one?`, labels),
    };
  }

  function sourceBlock(env) {
    const store = env.lastSearch;
    if (!store || typeof store.get !== 'function') return '';

    let value = null;
    try {
      value = store.get();
    } catch {
      return '';
    }
    if (!value) return '';

    const list = Array.isArray(value)
      ? value
      : Array.isArray(value.results)
        ? value.results
        : [];
    const sources = list
      .filter((item) => item && typeof item.url === 'string' && item.url)
      .slice(0, 3);
    if (!sources.length) return '';

    const lines = sources.map((item) => {
      const title = V.collapse(item.title || item.source || item.url);
      const published = V.collapse(item.published);
      const highlight = V.collapse(item.highlight);

      let line = `- ${title} \u2014 ${item.url}`;
      if (published) line += ` (${published})`;
      if (highlight) line += `\n  "${highlight}"`;
      return line;
    });

    return `\n\nSources:\n${lines.join('\n')}`;
  }

  async function patchJson(env, path, body) {
    if (typeof env.patch === 'function') return env.patch(path, body);
    if (typeof env.request === 'function') return env.request('PATCH', path, body);

    const response = await fetch(path, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
    });

    const text = await response.text();
    let parsed = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }

    if (!response.ok) {
      const error = new Error('Session update failed.');
      error.status = response.status;
      throw error;
    }
    return parsed;
  }

  async function sendMessage(args, env) {
    const target = resolveSession(env, args.session);
    if (target.fail) return target.fail;
    const session = target.session;

    const text = typeof args.text === 'string' ? args.text.trim() : '';
    if (!text) return V.fail('What should I send?');
    if (text.length > MAX_TEXT) return V.fail('That message is too long to send.');

    const when =
      args.when === 'after_current' || args.when === 'hold' ? args.when : 'now';
    const payload = {
      text: args.include_last_search === true ? `${text}${sourceBlock(env)}` : text,
      delivery: when === 'now' ? 'steer' : 'queue',
    };
    if (when === 'hold') payload.resume = false;

    const ref = track(env, session);
    env.notifier?.watch(session.id);
    await env.post(`/api/session/${encodeURIComponent(session.id)}/prompt`, payload);
    const moved = when === 'hold' ? null : await advance(env, session.id);

    const quoted = quotedTitle(session);
    let say;
    if (when === 'after_current') {
      say = 'Queued for after its current work.';
    } else if (when === 'hold') {
      say = `Saved to ${quoted} without starting it.`;
    } else {
      say = `Sent to ${quoted}.${env.notifier ? " I'll tell you when it's done." : ''}`;
    }
    if (moved && moved.previous === 'done') say += ' I moved it back to in progress.';

    return V.ok(say, {
      sent: true,
      session_ref: ref,
      title: displayTitle(session),
      when,
    });
  }

  async function interruptSession(args, env) {
    const target = resolveSession(env, args.session);
    if (target.fail) return target.fail;
    const session = target.session;
    const ref = track(env, session);

    const body = await env.post(
      `/api/session/${encodeURIComponent(session.id)}/interrupt`,
      {},
    );
    const data =
      body && typeof body === 'object' && body.data !== undefined ? body.data : body;
    const interrupted = Boolean(data && data.interrupted === true);

    return V.ok(interrupted ? `Stopped ${quotedTitle(session)}.` : "It wasn't running.", {
      interrupted,
      session_ref: ref,
      title: displayTitle(session),
    });
  }

  async function newSession(args, env) {
    const task = typeof args.task === 'string' ? args.task.trim() : '';
    const why = typeof args.why === 'string' ? args.why.trim() : '';
    const context = typeof args.context === 'string' ? args.context.trim() : '';
    const wantedTitle = safeTitle(args.title);
    const start = task ? args.start !== false : false;

    const project = await chooseProject(env, args.project);
    if (project.fail) return project.fail;

    const directory = project.canonical || '';
    const [agent, model] = await Promise.all([
      chooseAgent(env, args.agent, directory),
      chooseModel(env, args.model, directory),
    ]);
    if (agent.fail) return agent.fail;
    if (model.fail) return model.fail;

    const payload = {};
    if (wantedTitle) payload.title = wantedTitle;
    if (agent.entry) payload.agent = agent.entry.id;
    if (model.entry) payload.model = modelRef(model.entry);
    if (directory) payload.location = { directory };

    const body = await env.post('/api/session', payload);
    const session =
      body && body.data && typeof body.data.id === 'string' ? body.data : null;
    if (!session) return V.fail('The new session did not come back. Check the session list.');

    const title = safeTitle(session.title) || wantedTitle;
    const ref = track(env, session);
    env.notifier?.watch(session.id);
    const projectName = project.entry ? projectLabel(project.entry) : '';
    const agentName = agent.entry ? agentLabel(agent.entry) : '';

    let onBoard = false;
    if (env.board) {
      try {
        await env.board.add(session.id, {
          status: start ? 'doing' : 'todo',
          ...(why ? { why } : {}),
          ...(context ? { context } : {}),
          ...(task ? { request: task } : {}),
        });
        if (task && !start) await env.board.setPending(session.id, task);
        onBoard = true;
      } catch {
        onBoard = false;
      }
    }

    let say;
    if (start) {
      const pieces = [title ? `Started "${title}"` : 'Started a new session'];
      if (projectName) pieces.push(`in ${projectName}`);
      if (agentName) pieces.push(`with the ${agentName} agent`);
      say = `${pieces.join(' ')}${task ? ' and gave it the task' : ''}.`;
      if (onBoard) say += ' It is in progress on the board.';
    } else {
      say = title ? `Added "${title}"` : 'Added a new session';
      if (projectName) say += ` in ${projectName}`;
      say += task ? ' to your to-do list.' : ' to your board under to do.';
    }
    if (project.defaulted) {
      say += " I couldn't match that project, so it's in the default folder.";
    }

    if (start && task) {
      try {
        await env.post(`/api/session/${encodeURIComponent(session.id)}/prompt`, {
          text: task,
          delivery: 'steer',
        });
      } catch {
        if (env.board) {
          try {
            await env.board.setStatus(session.id, 'todo');
            await env.board.setPending(session.id, task);
          } catch {
          }
        }
        return V.fail(
          `I started ${title ? `"${title}"` : 'a new session'} but could not give it the task.`,
          {
            created: true,
            session_ref: ref,
            id: session.id,
            title: title || undefined,
          },
        );
      }
    }

    return V.ok(say, {
      created: true,
      session_ref: ref,
      id: session.id,
      title: title || undefined,
      project: projectName || undefined,
      agent: agentName || undefined,
      board: onBoard ? (start ? 'doing' : 'todo') : undefined,
    });
  }

  async function runCommand(args, env) {
    const target = resolveSession(env, args.session);
    if (target.fail) return target.fail;
    const session = target.session;
    const ref = track(env, session);

    const wanted = matchPhrase(args.name);
    if (!wanted) return V.fail('Which command should I run?');

    let commands = [];
    try {
      const body = await env.get('/api/command');
      commands = Array.isArray(body && body.data) ? body.data : Array.isArray(body) ? body : [];
    } catch (error) {
      if (cancelled(error)) throw error;
      return V.fail('I could not read the command list.');
    }

    commands = commands.filter((command) => command && safeTitle(command.name));
    if (!commands.length) return V.fail('There are no commands available here.');

    const ranked = rank(commands, wanted, (command) => command.name);
    if (!confident(ranked)) {
      if (!ranked.length) return V.fail("There's no command called that.");
      const closest = ranked.slice(0, 2).map((entry) => entry.item.name);
      const verb = closest.length === 1 ? 'is' : 'are';
      return V.fail(
        `There's no command called that. Closest ${verb} ${V.speakList(closest, 2)}.`,
      );
    }

    const command = ranked[0].item;
    const text = typeof args.arguments === 'string' ? args.arguments : '';
    env.notifier?.watch(session.id);
    await env.post(`/api/session/${encodeURIComponent(session.id)}/command`, {
      name: command.name,
      text,
    });
    await advance(env, session.id);

    return V.ok(`Running "${command.name}" in ${quotedTitle(session)}.`, {
      started: true,
      session_ref: ref,
      command: command.name,
    });
  }

  async function renameSession(args, env) {
    const target = resolveSession(env, args.session);
    if (target.fail) return target.fail;
    const session = target.session;
    const ref = track(env, session);

    const title = V.collapse(args.title);
    if (!title) return V.fail('What should I call it?');
    if (title.length > MAX_TITLE) {
      return V.fail('That title is too long. Keep it under a hundred and twenty characters.');
    }

    await patchJson(env, `/api/session/${encodeURIComponent(session.id)}`, { title });

    return V.ok(`Renamed to "${title}".`, {
      renamed: true,
      session_ref: ref,
      title,
    });
  }

  async function compactSession(args, env) {
    const target = resolveSession(env, args.session);
    if (target.fail) return target.fail;
    const session = target.session;
    const ref = track(env, session);

    await env.post(`/api/session/${encodeURIComponent(session.id)}/compact`, {});
    env.notifier?.watch(session.id);

    return V.ok(`Compacting ${quotedTitle(session)}'s history.`, {
      compacting: true,
      session_ref: ref,
    });
  }

  async function setAgentModel(args, env) {
    const target = resolveSession(env, args.session);
    if (target.fail) return target.fail;
    const session = target.session;
    const ref = track(env, session);

    const wantsAgent = typeof args.agent === 'string' && Boolean(args.agent.trim());
    const wantsModel = typeof args.model === 'string' && Boolean(args.model.trim());
    if (!wantsAgent && !wantsModel) {
      return V.fail('Which agent or model should it switch to?');
    }

    const directory = typeof session.directory === 'string' ? session.directory : '';
    const [agent, model] = await Promise.all([
      wantsAgent ? chooseAgent(env, args.agent, directory) : Promise.resolve({ entry: null }),
      wantsModel ? chooseModel(env, args.model, directory) : Promise.resolve({ entry: null }),
    ]);
    if (agent.fail) return agent.fail;
    if (model.fail) return model.fail;

    const changes = [];
    if (agent.entry) {
      changes.push({
        label: `the ${agentLabel(agent.entry)} agent`,
        path: `/api/session/${encodeURIComponent(session.id)}/agent`,
        body: { agent: agent.entry.id },
      });
    }
    if (model.entry) {
      changes.push({
        label: `the ${modelLabel(model.entry)} model`,
        path: `/api/session/${encodeURIComponent(session.id)}/model`,
        body: { model: modelRef(model.entry) },
      });
    }

    const done = [];
    let failure = null;
    for (const change of changes) {
      try {
        await env.post(change.path, change.body);
        done.push(change.label);
      } catch (error) {
        failure = error;
        break;
      }
    }

    if (!done.length) {
      if (failure) throw failure;
      return V.fail('I could not change that setting.');
    }

    const subject = quotedTitle(session);
    const lead = subject === 'the session' ? 'The session' : subject;
    let say = `${lead} will use ${V.speakList(done, 2)} from its next step.`;
    if (failure) say += ' The other change did not go through.';

    return V.ok(say, {
      updated: true,
      session_ref: ref,
      ...(agent.entry ? { agent: agentLabel(agent.entry) } : {}),
      ...(model.entry ? { model: modelLabel(model.entry) } : {}),
    });
  }

  const HANDLERS = {
    send_message: { call: sendMessage, failure: 'I could not send that message.' },
    interrupt: { call: interruptSession, failure: 'I could not stop it.' },
    new_session: { call: newSession, failure: 'I could not start a new session.' },
    run_command: { call: runCommand, failure: 'I could not run that command.' },
    rename_session: { call: renameSession, failure: 'I could not rename that session.' },
    compact_session: { call: compactSession, failure: 'I could not compact that session.' },
    set_agent_model: { call: setAgentModel, failure: 'I could not change that setting.' },
  };

  function failureSay(error, fallback) {
    if (error && error.kind === 'network') {
      return 'I could not reach OpenCode. Is it running?';
    }
    return fallback;
  }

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
      return V.fail(failureSay(error, handler.failure));
    }
  }

  window.VoiceToolsControl = { definitions, run };
})();
