// Kiln's web UI: plain DOM, no framework. Every value from the server is
// added as text, never as HTML.

const main = document.getElementById('main');
const nav = document.getElementById('projects');

const STATUS = {
  queued: ['◷', 'Queued'],
  running: ['▶', 'Running'],
  passed: ['✓', 'Passed'],
  failed: ['✗', 'Failed'],
  cancelled: ['■', 'Cancelled'],
};
const TRIGGER = { manual: 'by hand', watch: 'branch moved', cli: 'from terminal' };

let state = { projects: [] };
let runStream;
let refreshTimer;

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else if (key === 'class') el.className = value;
    else el.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat()) {
    if (child === undefined || child === null || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

async function api(path, options = {}) {
  const response = await fetch(`/api${path}`, {
    ...options,
    headers: { 'Content-Type': 'application/json', 'X-Kiln': '1', ...(options.headers ?? {}) },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  if (response.status === 401) {
    throw new Error('This page needs the link Kiln printed when it started. Run "kiln" again to get it.');
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error ?? `Request failed (${response.status}).`);
  return data;
}

function toast(text) {
  const el = h('div', { class: 'toast', role: 'status' }, text);
  document.body.append(el);
  setTimeout(() => el.remove(), 3500);
}

function status(run, big = false) {
  const [glyph, label] = STATUS[run.status] ?? ['?', run.status];
  return h(
    'span',
    { class: `status ${run.status}${big ? ' big' : ''}` },
    h('span', { class: 'glyph', 'aria-hidden': 'true' }, glyph),
    label,
  );
}

function ago(iso) {
  if (!iso) return '';
  const seconds = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (seconds < 60) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

function duration(run) {
  if (!run.startedAt) return '';
  const end = run.finishedAt ? new Date(run.finishedAt) : new Date();
  const seconds = Math.max(0, Math.round((end - new Date(run.startedAt)) / 1000));
  const m = Math.floor(seconds / 60);
  return m ? `${m}m ${seconds % 60}s` : `${seconds}s`;
}

function shortSha(sha) {
  return sha ? sha.slice(0, 7) : '';
}

function renderNav() {
  const route = location.hash;
  nav.replaceChildren(
    ...state.projects.map((project) => {
      const href = `#/p/${project.id}`;
      const last = project.lastRun;
      return h(
        'a',
        {
          class: 'project-link',
          href,
          'aria-current': route.startsWith(href) || (last && route === `#/run/${last.id}`) ? 'page' : false,
        },
        h('span', { class: 'name' }, project.name),
        last ? status(last) : null,
        h(
          'span',
          { class: 'sub' },
          last ? `${last.pipeline} · ${ago(last.finishedAt ?? last.queuedAt)}` : 'No runs yet',
        ),
      );
    }),
  );
}

async function loadState() {
  state = await api('/state');
  renderNav();
}

function scheduleRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    loadState().catch(() => undefined);
    if (location.hash.startsWith('#/p/')) route(true);
  }, 300);
}

// ---- Views ---------------------------------------------------------------

function welcome() {
  return h(
    'section',
    { class: 'welcome' },
    h('h1', {}, 'Build on your own Mac'),
    h(
      'p',
      {},
      'Kiln runs your tests and ships your app to TestFlight and Google Play from this computer, for free. Builds start by hand or whenever a branch moves.',
    ),
    h('h2', {}, 'Get going'),
    h(
      'ol',
      {},
      h('li', {}, 'In your project folder, run ', h('code', {}, 'kiln init'), ' to add a kiln.yml.'),
      h('li', {}, h('a', { href: '#/add' }, 'Add the project'), ' here.'),
      h('li', {}, 'Add its secrets, then press Run.'),
    ),
  );
}

function addProjectView() {
  const error = h('p', { class: 'error-text', role: 'alert' });
  const path = h('input', {
    name: 'path',
    required: true,
    placeholder: '/Users/you/code/my-app',
    'aria-label': 'Project folder',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  const name = h('input', { name: 'name', placeholder: 'Name (optional)', 'aria-label': 'Project name' });
  const form = h(
    'form',
    {
      onsubmit: async (event) => {
        event.preventDefault();
        error.textContent = '';
        try {
          const project = await api('/projects', { method: 'POST', body: { path: path.value, name: name.value } });
          await loadState();
          location.hash = `#/p/${project.id}`;
        } catch (e) {
          error.textContent = e.message;
        }
      },
    },
    h('div', { class: 'form-row' }, path, name, h('button', { class: 'primary', type: 'submit' }, 'Add project')),
    error,
  );
  return h(
    'section',
    {},
    h('h1', {}, 'Add a project'),
    h('p', { class: 'eyebrow', style: 'margin-top:10px' }, 'The folder of a git repository that has a kiln.yml in it.'),
    h('div', { style: 'margin-top:20px' }, form),
  );
}

function pipelineCard(project, pipeline) {
  const missing = pipeline.secrets.filter((name) => !project.secrets.find((s) => s.name === name)?.set);
  const branch = h('input', {
    placeholder: pipeline.watch ?? 'current branch',
    'aria-label': `Branch to build for ${pipeline.title}`,
    spellcheck: 'false',
  });
  const button = h('button', { class: 'primary', type: 'submit' }, 'Run');
  return h(
    'article',
    { class: 'pipeline' },
    h('h3', {}, pipeline.title),
    h(
      'div',
      { class: 'meta' },
      `${pipeline.steps.length} ${pipeline.steps.length === 1 ? 'step' : 'steps'}`,
      pipeline.watch ? ` · builds when ${pipeline.watch} moves` : ' · by hand',
    ),
    missing.length
      ? h('a', { class: 'missing', href: `#/p/${project.id}/secrets` }, `Needs ${missing.join(', ')}`)
      : null,
    h(
      'form',
      {
        class: 'run-form',
        onsubmit: async (event) => {
          event.preventDefault();
          button.disabled = true;
          try {
            const run = await api(`/projects/${project.id}/runs`, {
              method: 'POST',
              body: { pipeline: pipeline.id, branch: branch.value || pipeline.watch },
            });
            location.hash = `#/run/${run.id}`;
          } catch (e) {
            toast(e.message);
            button.disabled = false;
          }
        },
      },
      branch,
      button,
    ),
  );
}

function runsTable(runs) {
  if (runs.length === 0) return h('div', { class: 'empty' }, 'No runs yet. Press Run on a pipeline to start one.');
  return h(
    'table',
    {},
    h(
      'thead',
      {},
      h(
        'tr',
        {},
        h('th', {}, 'Run'),
        h('th', {}, 'Status'),
        h('th', {}, 'Commit'),
        h('th', { class: 'hide-narrow' }, 'Started'),
        h('th', { class: 'hide-narrow' }, 'Took'),
      ),
    ),
    h(
      'tbody',
      {},
      runs.map((run) =>
        h(
          'tr',
          { onclick: () => (location.hash = `#/run/${run.id}`) },
          h('td', {}, h('a', { href: `#/run/${run.id}` }, `#${run.id} ${run.pipeline}`)),
          h('td', {}, status(run)),
          h(
            'td',
            {},
            h('div', {}, run.commitMessage ?? ''),
            h('div', { class: 'commit' }, [run.branch, shortSha(run.commit)].filter(Boolean).join(' @ ')),
          ),
          h('td', { class: 'hide-narrow' }, ago(run.startedAt ?? run.queuedAt), h('div', { class: 'commit' }, TRIGGER[run.trigger] ?? '')),
          h('td', { class: 'hide-narrow' }, duration(run)),
        ),
      ),
    ),
  );
}

function secretsView(project) {
  const rows = project.secrets.map((secret) => {
    const row = h('div', { class: 'secret-row' });
    const stateText = secret.set
      ? `Set ${ago(secret.updatedAt)}`
      : secret.optional
        ? 'Optional: puts ✓ or ✗ on GitHub commits'
        : 'Not set';
    const fill = () => {
      const value = h('textarea', {
        'aria-label': `Value for ${secret.name}`,
        placeholder: 'Paste the value, or load it from a file',
        spellcheck: 'false',
        autocomplete: 'off',
      });
      const file = h('input', {
        type: 'file',
        'aria-label': `Load ${secret.name} from a file`,
        onchange: async () => {
          const chosen = file.files?.[0];
          if (!chosen) return;
          if (secret.name.endsWith('_B64')) {
            const bytes = new Uint8Array(await chosen.arrayBuffer());
            let binary = '';
            bytes.forEach((b) => (binary += String.fromCharCode(b)));
            value.value = btoa(binary);
          } else {
            value.value = await chosen.text();
          }
        },
      });
      const form = h(
        'form',
        {
          onsubmit: async (event) => {
            event.preventDefault();
            try {
              await api(`/projects/${project.id}/secrets/${secret.name}`, {
                method: 'PUT',
                body: { value: value.value },
              });
              toast(`Saved ${secret.name}.`);
              route(true);
            } catch (e) {
              toast(e.message);
            }
          },
        },
        value,
        h('div', { class: 'form-row' }, file, h('button', { class: 'primary', type: 'submit' }, 'Save')),
      );
      row.append(form);
      value.focus();
    };
    row.append(
      h(
        'div',
        {},
        h('div', { class: 'name' }, secret.name),
        h('div', { class: `state${!secret.set && secret.required ? ' missing' : ''}` }, stateText),
      ),
      h(
        'div',
        { class: 'actions' },
        h('button', { type: 'button', onclick: (e) => ((e.currentTarget.disabled = true), fill()) }, secret.set ? 'Replace' : 'Set'),
        secret.set
          ? h(
              'button',
              {
                type: 'button',
                class: 'danger',
                onclick: async () => {
                  if (!confirm(`Remove ${secret.name}? Builds that need it will fail until it's set again.`)) return;
                  await api(`/projects/${project.id}/secrets/${secret.name}`, { method: 'DELETE' });
                  route(true);
                },
              },
              'Remove',
            )
          : null,
      ),
    );
    return row;
  });
  return h(
    'section',
    {},
    h(
      'p',
      { class: 'note' },
      `Secrets are kept in your ${state.secretsKind ?? 'Keychain'} and handed to a build only while it runs. Kiln never shows them again, and hides them in logs. `,
      'Files can be loaded straight in; names ending in _B64 are base64-encoded for you.',
    ),
    h('div', { class: 'panel', style: 'margin-top:16px' }, rows),
  );
}

function settingsView(project) {
  return h(
    'section',
    {},
    h('h2', {}, 'Remove project'),
    h(
      'p',
      {},
      'Removes it from Kiln, with its run history and saved secrets. Your project folder is not touched.',
    ),
    h(
      'button',
      {
        class: 'danger',
        onclick: async () => {
          if (!confirm(`Remove ${project.name} from Kiln? Its history and secrets are deleted. This can't be undone.`)) return;
          await api(`/projects/${project.id}`, { method: 'DELETE' });
          await loadState();
          location.hash = '#/';
        },
      },
      `Remove ${project.name}`,
    ),
  );
}

async function projectView(id, tab) {
  const project = await api(`/projects/${id}`);
  const base = `#/p/${id}`;
  const watch = project.watch;
  const watchNote =
    watch?.error
      ? h('div', { class: 'note warn' }, `Branch check failed: ${watch.error}`)
      : watch?.branches?.length
        ? h(
            'p',
            { class: 'eyebrow', style: 'margin-top:12px' },
            `Watching ${watch.branches.join(', ')}${watch.checkedAt ? ` · checked ${ago(watch.checkedAt)}` : ''}`,
          )
        : null;
  let body;
  if (tab === 'secrets') body = secretsView(project);
  else if (tab === 'settings') body = settingsView(project);
  else {
    body = h(
      'div',
      {},
      project.error ? h('div', { class: 'note bad' }, project.error) : null,
      project.pipelines.length
        ? [h('h2', {}, 'Pipelines'), h('div', { class: 'pipelines' }, project.pipelines.map((p) => pipelineCard(project, p)))]
        : null,
      h('h2', {}, 'Runs'),
      runsTable(project.runs),
    );
  }
  const tabLink = (key, label) =>
    h('a', { href: key ? `${base}/${key}` : base, 'aria-current': (tab ?? '') === (key ?? '') ? 'page' : false }, label);
  return h(
    'section',
    {},
    h(
      'div',
      { class: 'header' },
      h('div', {}, h('h1', {}, project.name), h('div', { class: 'path', title: project.path }, project.displayPath ?? project.path)),
    ),
    !project.exists ? h('div', { class: 'note bad' }, 'This folder no longer exists.') : null,
    watchNote,
    h('nav', { class: 'tabs', 'aria-label': 'Project' }, tabLink(undefined, 'Runs'), tabLink('secrets', 'Secrets'), tabLink('settings', 'Settings')),
    body,
  );
}

function colourLine(line) {
  if (line.startsWith('▸ ')) return h('span', { class: 'step' }, line);
  if (line.startsWith('✓ ')) return h('span', { class: 'ok' }, line);
  if (line.startsWith('✗ ')) return h('span', { class: 'bad' }, line);
  if (/^(Fetching|Building|Making Kiln's copy|Kept )/.test(line)) return h('span', { class: 'dim' }, line);
  return document.createTextNode(line);
}

async function runView(id) {
  const run = await api(`/runs/${id}`);
  const log = h('pre', { class: 'log', 'aria-label': 'Build log', tabindex: '0' });
  let follow = true;
  log.addEventListener('scroll', () => {
    follow = log.scrollTop + log.clientHeight >= log.scrollHeight - 24;
  });
  let pending = '';
  const appendLog = (text) => {
    pending += text;
    const lines = pending.split('\n');
    pending = lines.pop() ?? '';
    const fragment = document.createDocumentFragment();
    for (const line of lines) fragment.append(colourLine(line), '\n');
    log.append(fragment);
    if (follow) log.scrollTop = log.scrollHeight;
  };

  const head = h('div');
  const renderHead = (current) => {
    const live = current.status === 'running' || current.status === 'queued';
    head.replaceChildren(h('div', {},
      h(
        'p',
        { class: 'eyebrow' },
        h('a', { href: `#/p/${current.projectId}` }, run.project?.name ?? 'Project'),
        ` / Run #${current.id}`,
      ),
      h(
        'div',
        { class: 'header' },
        h('div', {}, h('h1', {}, current.pipeline), h('div', { style: 'margin-top:12px' }, status(current, true))),
        live
          ? h(
              'button',
              {
                class: 'danger',
                onclick: async (event) => {
                  event.currentTarget.disabled = true;
                  await api(`/runs/${current.id}/cancel`, { method: 'POST' });
                },
              },
              current.status === 'queued' ? 'Remove from queue' : 'Cancel',
            )
          : h(
              'button',
              {
                onclick: async () => {
                  try {
                    const again = await api(`/projects/${current.projectId}/runs`, {
                      method: 'POST',
                      body: { pipeline: current.pipeline, branch: current.branch },
                    });
                    location.hash = `#/run/${again.id}`;
                  } catch (e) {
                    toast(e.message);
                  }
                },
              },
              'Run again',
            ),
      ),
      current.message && current.status !== 'passed'
        ? h('div', { class: `note ${current.status === 'failed' ? 'bad' : ''}` }, current.message)
        : null,
      h(
        'dl',
        { class: 'facts' },
        h('div', {}, h('dt', {}, 'Branch'), h('dd', {}, current.branch ?? '—')),
        h('div', {}, h('dt', {}, 'Commit'), h('dd', { class: 'commit' }, shortSha(current.commit) || '—')),
        current.commitMessage ? h('div', {}, h('dt', {}, 'Message'), h('dd', {}, current.commitMessage)) : null,
        h('div', {}, h('dt', {}, 'Started'), h('dd', {}, current.startedAt ? ago(current.startedAt) : 'Waiting')),
        h('div', {}, h('dt', {}, 'Took'), h('dd', {}, duration(current) || '—')),
        h('div', {}, h('dt', {}, 'Trigger'), h('dd', {}, TRIGGER[current.trigger] ?? current.trigger)),
      ),
      current.artifacts.length
        ? [
            h('h2', {}, 'Files'),
            h(
              'div',
              { class: 'artifacts' },
              current.artifacts.map((name) =>
                h('a', { class: 'button', href: `/api/runs/${current.id}/artifacts/${encodeURIComponent(name)}` }, `↓ ${name}`),
              ),
            ),
          ]
        : null,
    ));
  };
  renderHead(run);

  let latest = run;
  const ticker = setInterval(() => {
    if (latest.status === 'running') renderHead(latest);
  }, 1000);

  runStream?.close();
  runStream = new EventSource(`/api/runs/${id}/events`);
  runStream.addEventListener('log', (event) => appendLog(JSON.parse(event.data).text));
  runStream.addEventListener('run', (event) => {
    latest = JSON.parse(event.data);
    renderHead(latest);
  });

  const copy = h(
    'button',
    {
      onclick: async () => {
        await navigator.clipboard.writeText(log.textContent ?? '');
        toast('Log copied.');
      },
    },
    'Copy log',
  );
  const view = h(
    'section',
    {},
    head,
    h('div', { class: 'log-tools' }, h('h2', {}, 'Log'), h('div', { class: 'form-row' }, copy, h('a', { class: 'button', href: `/api/runs/${id}/log`, download: `kiln-run-${id}.log` }, 'Download'))),
    log,
  );
  view.cleanup = () => clearInterval(ticker);
  return view;
}

let current;
async function route(quiet = false) {
  const hash = location.hash || '#/';
  if (!quiet) {
    runStream?.close();
    runStream = undefined;
  }
  let view;
  try {
    const project = hash.match(/^#\/p\/(\d+)(?:\/(\w+))?$/);
    const run = hash.match(/^#\/run\/(\d+)$/);
    if (hash === '#/add') view = addProjectView();
    else if (project) view = await projectView(Number(project[1]), project[2]);
    else if (run) {
      if (quiet) return;
      view = await runView(Number(run[1]));
    } else if (state.projects.length) {
      location.replace(`#/p/${state.projects[0].id}`);
      return;
    } else view = welcome();
  } catch (e) {
    view = h('div', { class: 'note bad', role: 'alert' }, e.message);
  }
  current?.cleanup?.();
  current = view;
  main.replaceChildren(view);
  renderNav();
  if (!quiet) main.focus({ preventScroll: true });
}

window.addEventListener('hashchange', () => route());

(async () => {
  try {
    await loadState();
  } catch (e) {
    main.replaceChildren(h('div', { class: 'note bad', role: 'alert' }, e.message));
    return;
  }
  await route();
  const events = new EventSource('/api/events');
  events.addEventListener('run', scheduleRefresh);
})();
