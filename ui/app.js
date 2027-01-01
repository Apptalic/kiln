// Kiln's web UI: plain DOM, no framework. Every value from the server is
// added as text, never as HTML.

const main = document.getElementById('main');
const shell = document.querySelector('.shell');
const sidebar = document.getElementById('sidebar');
const sidenav = document.getElementById('sidenav');
const navToggle = document.getElementById('nav-toggle');
const projectSwitch = document.getElementById('project-switch');
const topActions = document.getElementById('top-actions');
const scrim = document.getElementById('scrim');
const contentArea = document.querySelector('.content');

const STATUS = {
  queued: ['◷', 'Queued'],
  running: ['▶', 'Running'],
  passed: ['✓', 'Passed'],
  failed: ['✗', 'Failed'],
  cancelled: ['■', 'Cancelled'],
};
// Checks and tests pass; builds, releases and deploys succeed. Same rule as src/words.ts.
const CHECK_PATTERN = /(^|[-_\s])(checks?|tests?|lint|verify)($|[-_\s])/i;
// Line icons on a 24px grid, drawn with the current text colour.
const ICONS = {
  play: '<path d="M7 4.5v15l12-7.5z"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  mac: '<rect x="3" y="4" width="18" height="12" rx="1.5"/><path d="M8 20h8M12 16v4"/><path d="m8.5 10 2.5 2.5 4.5-5"/>',
  key: '<circle cx="7.5" cy="15.5" r="3.5"/><path d="m10 13 9-9M16 7l2.5 2.5M14 9l2 2"/>',
  gear: '<circle cx="12" cy="12" r="3"/><path d="M12 2.5v3M12 18.5v3M21.5 12h-3M5.5 12h-3M18.7 5.3l-2.1 2.1M7.4 16.6l-2.1 2.1M18.7 18.7l-2.1-2.1M7.4 7.4 5.3 5.3"/>',
  list: '<path d="M9 6h11M9 12h11M9 18h11"/><path d="M4.5 6h.01M4.5 12h.01M4.5 18h.01"/>',
  shield: '<path d="M12 3 4.5 6v5.5c0 4.5 3.2 8.2 7.5 9.5 4.3-1.3 7.5-5 7.5-9.5V6z"/><path d="M9.5 12.5 11 14l3.5-3.5"/>',
  folder: '<path d="M3 6.5A1.5 1.5 0 0 1 4.5 5H9l2 2.5h8.5A1.5 1.5 0 0 1 21 9v9.5a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18.5z"/>',
  restart: '<path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4.5V11h-6.5"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="1.5"/><path d="M16 8V5.5A1.5 1.5 0 0 0 14.5 4h-9A1.5 1.5 0 0 0 4 5.5v9A1.5 1.5 0 0 0 5.5 16H8"/>',
  hammer: '<path d="m14 6 4 4M3.5 20.5l9-9M11 5l3-3 8 8-3 3z"/>',
  idle: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
  arrowUp: '<path d="M12 19V5M6 11l6-6 6 6"/>',
  chevronUp: '<path d="m6 15 6-6 6 6"/>',
  chevronDown: '<path d="m6 9 6 6 6-6"/>',
  history: '<path d="M3.5 12a8.5 8.5 0 1 0 2.6-6.1"/><path d="M3.5 4.5V9H8"/><path d="M12 8v4.2l2.8 1.8"/>',
  sidebar: '<rect x="3" y="4" width="18" height="16" rx="1.5"/><path d="M9.5 4v16"/>',
  menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
  laptop: '<rect x="5" y="5" width="14" height="10" rx="1.5"/><path d="M2.5 19h19"/>',
  link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>',
};

function icon(name, size = 18) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'icon');
  // The markup is the fixed set above, never server data.
  svg.innerHTML = ICONS[name];
  return svg;
}

function listOr(items) {
  return items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} or ${items.at(-1)}`;
}

const TRIGGER = { manual: 'by hand', watch: 'branch moved', cli: 'from terminal', schedule: 'scheduled', app: 'from an app' };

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
  for (const child of children.flat(Infinity)) {
    if (child === undefined || child === null || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

/** Replaces an element's contents, skipping empty parts (which the DOM would print as "null"). */
function fill(el, ...children) {
  el.replaceChildren(...children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false));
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
  const [glyph, word] = STATUS[run.status] ?? ['?', run.status];
  const label = run.status === 'passed' && !CHECK_PATTERN.test(run.pipeline ?? '') ? 'Succeeded' : word;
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

async function loadState() {
  state = await api('/state');
  renderNav();
  renderTopActions();
}

function scheduleRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    loadState().catch(() => undefined);
    if (location.hash.startsWith('#/p/')) route(true);
  }, 300);
}

let currentProject;

async function restartKiln(button) {
  button.disabled = true;
  try {
    await api('/restart', { method: 'POST' });
  } catch (e) {
    toast(e.message);
    button.disabled = false;
    return;
  }
  toast('Restarting Kiln…');
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 500));
    try {
      await api('/state');
      location.reload();
      return;
    } catch {
      // Still starting.
    }
  }
  toast('Kiln is taking a while to come back. Run "kiln service restart" in Terminal.');
  button.disabled = false;
}

function commandRow(command) {
  return h(
    'div',
    { class: 'command' },
    h('code', {}, command),
    h(
      'button',
      {
        type: 'button',
        onclick: async () => {
          await navigator.clipboard.writeText(command);
          toast('Copied. Paste it into Terminal.');
        },
      },
      icon('copy', 16),
      'Copy',
    ),
  );
}

/** What to do when macOS won't let Kiln open a project's folder. */
function privacyActions() {
  return h(
    'div',
    { class: 'actions-row' },
    h('button', { type: 'button', class: 'primary', onclick: () => api('/privacy', { method: 'POST', body: { action: 'settings' } }).catch((e) => toast(e.message)) }, icon('shield', 16), 'Open Full Disk Access'),
    h('button', { type: 'button', onclick: () => api('/privacy', { method: 'POST', body: { action: 'reveal' } }).catch((e) => toast(e.message)) }, icon('folder', 16), 'Show node in Finder'),
    state.restartable
      ? h('button', { type: 'button', onclick: (e) => restartKiln(e.currentTarget) }, icon('restart', 16), 'Restart Kiln')
      : null,
  );
}

function privacyCard(explanation) {
  return h(
    'div',
    { class: 'note bad privacy', role: 'alert' },
    h('p', { class: 'note-title' }, icon('shield'), 'macOS is blocking this folder'),
    h('p', {}, explanation),
    h('p', { class: 'sub' }, '1. Open Full Disk Access. 2. Show node in Finder and drag it into the list, then switch it on. 3. Restart Kiln.'),
    privacyActions(),
    state.restartable ? null : [h('p', { class: 'sub' }, 'Then restart Kiln:'), commandRow('kiln service restart')],
  );
}

// ---- The floating bar -----------------------------------------------------

function clock(iso) {
  const seconds = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  const m = Math.floor(seconds / 60);
  return `${m}:${String(seconds % 60).padStart(2, '0')}`;
}

// ---- Navigation: top bar, sidebar, menus ---------------------------------

const NAV_KEY = 'kiln.nav';
const narrow = window.matchMedia('(max-width: 760px)');
let navProjectId;
let openMenu;
let buildTimer;
let navStale = false;

function closeMenu(focusButton = false) {
  if (!openMenu) return;
  const { menu, button } = openMenu;
  openMenu = undefined;
  menu.remove();
  button.setAttribute('aria-expanded', 'false');
  if (focusButton) button.focus();
  else if (navStale) {
    navStale = false;
    renderNav();
    renderTopActions();
  }
}

function menuKeys(menu) {
  menu.addEventListener('keydown', (event) => {
    const items = [...menu.querySelectorAll('[role="menuitem"]')];
    const index = items.indexOf(document.activeElement);
    if (event.key === 'ArrowDown') items[(index + 1) % items.length].focus();
    else if (event.key === 'ArrowUp') items[(index - 1 + items.length) % items.length].focus();
    else if (event.key === 'Home') items[0].focus();
    else if (event.key === 'End') items.at(-1).focus();
    else return;
    event.preventDefault();
  });
}

function toggleMenu(button, build) {
  if (openMenu?.button === button) return closeMenu();
  closeMenu();
  closeWorkflowMenu();
  const menu = build();
  menuKeys(menu);
  button.parentElement.append(menu);
  button.setAttribute('aria-expanded', 'true');
  openMenu = { menu, button };
  (menu.querySelector('[aria-current="true"]') ?? menu.querySelector('[role="menuitem"]'))?.focus();
}

document.addEventListener('click', (event) => {
  if (openMenu && !openMenu.menu.contains(event.target) && !openMenu.button.contains(event.target)) closeMenu();
});

function menuItem({ label, sub, glyph, mark, current, onclick }) {
  return h(
    'button',
    { type: 'button', role: 'menuitem', class: 'menu-item', 'aria-current': current ? 'true' : false, onclick },
    glyph ? icon(glyph, 16) : h('span', { class: 'menu-mark', 'aria-hidden': 'true' }, mark ?? (current ? '✓' : '')),
    h('span', { class: 'menu-text' }, h('span', { class: 'menu-title' }, label), sub ? h('span', { class: 'sub' }, sub) : null),
  );
}

function lastRunText(project) {
  const last = project.lastRun;
  if (!last) return 'No runs yet';
  return last.status === 'running'
    ? `${last.pipeline} · started ${ago(last.startedAt ?? last.queuedAt)}`
    : `${last.pipeline} · ${ago(last.finishedAt ?? last.queuedAt)}`;
}

function navSection(hash) {
  if (/^#\/p\/\d+\/runs$/.test(hash) || /^#\/run\//.test(hash)) return 'runs';
  const tab = hash.match(/^#\/p\/\d+\/(secrets|settings)$/);
  if (tab) return tab[1];
  if (/^#\/p\/\d+/.test(hash)) return 'workflows';
  if (hash === '#/add') return 'add';
  if (hash === '#/doctor') return 'doctor';
  if (hash === '#/apps') return 'apps';
  if (hash === '#/mac') return 'mac';
  return undefined;
}

function renderNav() {
  const hash = location.hash;
  const section = navSection(hash);
  const project = state.projects.find((p) => p.id === navProjectId) ?? state.projects[0];
  const inProject = Boolean(project) && /^#\/(p|run)\//.test(hash);
  const link = (href, glyph, label, current) =>
    h('a', { class: 'nav-link', href, 'aria-current': current ? 'page' : false, 'data-tip': label }, icon(glyph), h('span', { class: 'nav-label' }, label));
  fill(
    sidenav,
    project
      ? h(
          'div',
          { class: 'nav-group' },
          h('p', { class: 'nav-heading' }, project.name),
          link(`#/p/${project.id}`, 'list', 'Workflows', inProject && section === 'workflows'),
          link(`#/p/${project.id}/runs`, 'history', 'Runs', inProject && section === 'runs'),
          link(`#/p/${project.id}/secrets`, 'key', 'Secrets', inProject && section === 'secrets'),
          link(`#/p/${project.id}/settings`, 'gear', 'Settings', inProject && section === 'settings'),
        )
      : null,
    h(
      'div',
      { class: 'nav-group' },
      h('p', { class: 'nav-heading' }, 'Kiln'),
      link('#/add', 'plus', 'Add project', section === 'add'),
      link('#/mac', 'laptop', macTitle(), section === 'mac'),
      link('#/doctor', 'mac', checkTitle(), section === 'doctor'),
      link('#/apps', 'link', 'Connected apps', section === 'apps'),
    ),
  );
  renderProjectSwitch(inProject ? project : undefined);
}

function renderProjectSwitch(project) {
  if (openMenu && projectSwitch.contains(openMenu.button)) return void (navStale = true);
  if (!state.projects.length) return fill(projectSwitch);
  const button = h(
    'button',
    { type: 'button', class: 'project-button', 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-label': project ? `Project: ${project.name}. Switch project` : 'Choose a project' },
    h('span', { class: 'project-button-name' }, project ? project.name : 'Projects'),
    icon('chevronDown', 16),
  );
  button.addEventListener('click', () =>
    toggleMenu(button, () =>
      h(
        'div',
        { class: 'menu', role: 'menu', 'aria-label': 'Projects' },
        state.projects.map((p) =>
          menuItem({
            label: p.name,
            sub: [p.lastRun ? status(p.lastRun) : null, ' ', lastRunText(p)],
            current: p.id === project?.id,
            onclick: () => {
              closeMenu();
              location.hash = `#/p/${p.id}`;
            },
          }),
        ),
        h('div', { class: 'menu-rule', role: 'separator' }),
        menuItem({
          label: 'Add project',
          mark: '+',
          onclick: () => {
            closeMenu();
            location.hash = '#/add';
          },
        }),
      ),
    ),
  );
  fill(projectSwitch, button);
}

function runMenu(button) {
  const project = currentProject;
  toggleMenu(button, () =>
    h(
      'div',
      { class: 'menu menu-end', role: 'menu', 'aria-label': `Run a workflow for ${project.name}` },
      h('p', { class: 'menu-heading' }, 'Run a workflow'),
      project.pipelines.map((pipeline) =>
        menuItem({
          label: pipeline.title,
          sub: pipeline.watch ?? 'current branch',
          glyph: 'play',
          onclick: async () => {
            closeMenu();
            try {
              const run = await api(`/projects/${project.id}/runs`, { method: 'POST', body: { pipeline: pipeline.id, branch: pipeline.watch } });
              location.hash = `#/run/${run.id}`;
            } catch (e) {
              toast(e.message);
            }
          },
        }),
      ),
    ),
  );
}

function renderTopActions() {
  if (openMenu && topActions.contains(openMenu.button)) return void (navStale = true);
  clearInterval(buildTimer);
  const active = state.projects.map((p) => p.lastRun).find((r) => r && r.id === state.activeRunId);
  const building = active && state.projects.find((p) => p.lastRun?.id === active.id);
  let buildLink = null;
  if (active) {
    const time = h('span', { class: 'build-time' });
    const tick = () => (time.textContent = clock(active.startedAt ?? active.queuedAt));
    tick();
    buildTimer = setInterval(tick, 1000);
    buildLink = h(
      'a',
      { class: 'build-link', href: `#/run/${active.id}`, title: `Open the log for ${building.name} · ${active.pipeline}` },
      icon('hammer', 16),
      h('span', { class: 'build-text' }, 'Building ', h('strong', {}, building.name), ` · ${active.pipeline}`),
      time,
    );
  }
  const canRun = /^#\/p\/\d+/.test(location.hash) && currentProject?.pipelines?.length;
  const runButton = canRun
    ? h(
        'button',
        { type: 'button', class: 'primary run-button', 'aria-haspopup': 'menu', 'aria-expanded': 'false', onclick: (e) => runMenu(e.currentTarget) },
        icon('play', 16),
        h('span', { class: 'run-label' }, 'Run'),
      )
    : null;
  fill(topActions, buildLink, runButton ? h('div', { class: 'menu-anchor' }, runButton) : null);
}

function syncSidebar() {
  const collapsed = shell.dataset.nav === 'collapsed';
  const drawerOpen = shell.dataset.drawer === 'open';
  const expanded = narrow.matches ? drawerOpen : !collapsed;
  const label = narrow.matches ? (drawerOpen ? 'Close the menu' : 'Open the menu') : collapsed ? 'Expand the sidebar' : 'Collapse the sidebar';
  navToggle.setAttribute('aria-expanded', String(expanded));
  navToggle.setAttribute('aria-label', label);
  navToggle.title = `${label} ( [ )`;
  fill(navToggle, icon(narrow.matches ? 'menu' : 'sidebar', 20));
  sidebar.inert = narrow.matches && !drawerOpen;
  contentArea.inert = narrow.matches && drawerOpen;
  scrim.hidden = !(narrow.matches && drawerOpen);
}

function setCollapsed(collapsed) {
  shell.dataset.nav = collapsed ? 'collapsed' : 'expanded';
  remember(NAV_KEY, shell.dataset.nav);
  syncSidebar();
}

function setDrawer(open, { focus = true } = {}) {
  if ((shell.dataset.drawer === 'open') === open) return;
  shell.dataset.drawer = open ? 'open' : 'closed';
  syncSidebar();
  if (!focus) return;
  if (open) (sidenav.querySelector('[aria-current="page"]') ?? sidenav.querySelector('a'))?.focus();
  else navToggle.focus();
}

function toggleSidebar() {
  if (narrow.matches) setDrawer(shell.dataset.drawer !== 'open');
  else setCollapsed(shell.dataset.nav !== 'collapsed');
}

shell.dataset.nav = remembered(NAV_KEY) === 'collapsed' ? 'collapsed' : 'expanded';
navToggle.addEventListener('click', toggleSidebar);
scrim.addEventListener('click', () => setDrawer(false));
narrow.addEventListener('change', () => {
  shell.dataset.drawer = 'closed';
  syncSidebar();
});
document.getElementById('skip').addEventListener('click', () => main.focus());
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    if (openMenu) closeMenu(true);
    else if (shell.dataset.drawer === 'open') setDrawer(false);
    return;
  }
  const typing = event.target.closest?.('input, textarea, select, [contenteditable="true"]');
  if (event.key === '[' && !typing && !event.metaKey && !event.ctrlKey && !event.altKey) {
    event.preventDefault();
    toggleSidebar();
  }
});
syncSidebar();

// ---- Views ---------------------------------------------------------------

function welcome() {
  return h(
    'section',
    { class: 'welcome' },
    h('h1', {}, `Build on your own ${machine()}`),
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

/**
 * A drop-down of the project's branches, each saying where it is. Branches
 * only on this Mac can't be built from the remote, so they're shown but
 * can't be picked unless [allowUnpushed].
 */
function branchSelect(list, { preferred, label, allowUnpushed = false } = {}) {
  const usable = (b) => allowUnpushed || b.remote || !list.hasRemote;
  const pick =
    list.branches.find((b) => b.name === preferred && usable(b)) ??
    list.branches.find((b) => b.current && usable(b)) ??
    list.branches.find(usable);
  return h(
    'select',
    { 'aria-label': label },
    list.branches.map((b) => {
      const where = !list.hasRemote
        ? ''
        : b.remote && !b.local
          ? ` · only on ${list.remoteName}`
          : !b.remote
            ? ` · only on this ${machine()}, push it first`
            : '';
      return h('option', { value: b.name, selected: b === pick, disabled: !usable(b) }, `${b.name}${where}`);
    }),
  );
}

/** A drop-down that can't be used yet, saying it's loading, so nothing can be typed in the meantime. */
function loadingSelect(label) {
  return h(
    'select',
    { 'aria-label': label, 'aria-busy': 'true', disabled: true, class: 'loading' },
    h('option', {}, 'Loading branches…'),
  );
}

function runForm(project, pipeline, branches, loadingBranches = false) {
  const label = `Branch to build for ${pipeline.title}`;
  const branch = branches?.branches.length
    ? branchSelect(branches, { preferred: pipeline.watch, label })
    : loadingBranches
      ? loadingSelect(label)
      : h('input', { placeholder: pipeline.watch ?? 'current branch', 'aria-label': label, spellcheck: 'false' });
  const button = h('button', { class: 'primary', type: 'submit', disabled: loadingBranches && !branches }, icon('play', 16), 'Run');
  return h(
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
  );
}

function triggerText(pipeline) {
  const parts = [];
  if (pipeline.branches?.length) parts.push(`when ${listOr(pipeline.branches)} moves`);
  if (pipeline.schedule) parts.push(pipeline.schedule);
  return parts.length ? `Runs ${parts.join(', and ')}` : 'Runs by hand';
}

function missingSecrets(project, pipeline) {
  const missing = pipeline.secrets.filter((name) => !project.secrets.find((s) => s.name === name)?.set);
  return missing.length ? h('a', { class: 'missing', href: `#/p/${project.id}/secrets` }, `Needs ${missing.join(', ')}`) : null;
}

const workflowHref = (project, pipeline, rest = '') => `#/p/${project.id}/w/${encodeURIComponent(pipeline.id)}${rest}`;

let workflowMenu;

function closeWorkflowMenu(focusButton = false) {
  if (!workflowMenu) return;
  const { menu, button } = workflowMenu;
  menu.remove();
  button.setAttribute('aria-expanded', 'false');
  workflowMenu = undefined;
  if (focusButton) button.focus();
}

function workflowSwitch(project, selected) {
  const current = project.pipelines.find((p) => p.id === selected);
  const button = h(
    'button',
    { type: 'button', class: 'workflow-button', 'aria-haspopup': 'menu', 'aria-expanded': 'false' },
    h('span', { class: 'workflow-button-label' }, 'Workflow'),
    h('span', { class: 'workflow-button-title' }, current ? current.title : 'New workflow'),
    h('span', { class: 'chevron', 'aria-hidden': 'true' }, '▾'),
  );
  const wrap = h('div', { class: 'workflow-switch' }, button);
  const go = (hash) => {
    closeWorkflowMenu();
    location.hash = hash;
  };
  button.addEventListener('click', (event) => {
    event.stopPropagation();
    if (workflowMenu) return closeWorkflowMenu();
    const item = (label, sub, hash, isCurrent, glyph) =>
      h(
        'button',
        { type: 'button', role: 'menuitem', class: 'workflow-item', 'aria-current': isCurrent ? 'true' : false, onclick: () => go(hash) },
        h('span', { class: 'workflow-item-mark', 'aria-hidden': 'true' }, glyph ?? (isCurrent ? '✓' : '')),
        h('span', { class: 'workflow-item-text' }, h('span', { class: 'workflow-item-title' }, label), sub ? h('span', { class: 'sub' }, sub) : null),
      );
    const menu = h(
      'div',
      { class: 'workflow-menu', role: 'menu', 'aria-label': 'Workflows' },
      project.pipelines.map((p) =>
        item(p.title, p.branches?.length ? `runs when ${p.branches.join(', ')} moves` : p.schedule ? `runs ${p.schedule}` : 'runs by hand', workflowHref(project, p), p.id === selected),
      ),
      h('div', { class: 'workflow-menu-rule', role: 'separator' }),
      item('New workflow', null, `#/p/${project.id}/new`, false, '+'),
    );
    menu.addEventListener('keydown', (event) => {
      const items = [...menu.querySelectorAll('[role="menuitem"]')];
      const index = items.indexOf(document.activeElement);
      if (event.key === 'ArrowDown') items[(index + 1) % items.length].focus();
      else if (event.key === 'ArrowUp') items[(index - 1 + items.length) % items.length].focus();
      else if (event.key === 'Home') items[0].focus();
      else if (event.key === 'End') items.at(-1).focus();
      else return;
      event.preventDefault();
    });
    wrap.append(menu);
    button.setAttribute('aria-expanded', 'true');
    workflowMenu = { menu, button };
    (menu.querySelector('[aria-current="true"]') ?? menu.querySelector('button')).focus();
  });
  return wrap;
}

document.addEventListener('click', (event) => {
  if (workflowMenu && !workflowMenu.menu.contains(event.target)) closeWorkflowMenu();
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && workflowMenu) closeWorkflowMenu(true);
});

function branchSource(project, branches, loadingBranches) {
  if (loadingBranches) return h('div', { class: 'branch-source', role: 'status' }, 'Loading branches…');
  if (!branches) return null;
  return h(
    'div',
    { class: 'branch-source' },
    branches.hasRemote ? `Branches from ${branches.remoteName} and this ${machine()} · checked ${ago(branches.checkedAt)}` : `Branches on this ${machine()}`,
    h(
      'button',
      {
        type: 'button',
        class: 'link-button',
        onclick: (event) => {
          event.currentTarget.disabled = true;
          event.currentTarget.textContent = 'Refreshing…';
          loadBranches(project.id, { refresh: true });
        },
      },
      'Refresh',
    ),
  );
}

function workflowView(project, pipeline, branches, loadingBranches) {
  workflowMenu = undefined;
  const runs = project.runs.filter((run) => run.pipeline === pipeline.id);
  const deleteButton = h(
    'button',
    {
      type: 'button',
      class: 'danger',
      onclick: async () => {
        if (!confirm(`Delete ${pipeline.title}? It is removed from ${pipeline.file} in your project folder. Its past runs stay in Kiln.`)) return;
        deleteButton.disabled = true;
        deleteButton.textContent = 'Deleting…';
        try {
          await api(`/projects/${project.id}/workflows/${encodeURIComponent(pipeline.id)}`, { method: 'DELETE' });
          toast(`Deleted ${pipeline.title} from ${pipeline.file}.`);
          location.hash = `#/p/${project.id}`;
        } catch (e) {
          toast(e.message);
          deleteButton.disabled = false;
          deleteButton.textContent = 'Delete';
        }
      },
    },
    'Delete',
  );
  return h(
    'div',
    { class: 'workflow' },
    h(
      'div',
      { class: 'workflow-head' },
      h('p', { class: 'meta trigger' }, triggerText(pipeline)),
      h(
        'div',
        { class: 'actions-row tight' },
        h('a', { class: 'button', href: workflowHref(project, pipeline, '/edit') }, 'Edit'),
        h('a', { class: 'button', href: `#/p/${project.id}/new/${encodeURIComponent(pipeline.id)}` }, icon('copy', 16), 'Duplicate'),
        deleteButton,
      ),
    ),
    missingSecrets(project, pipeline),
    h(
      'div',
      { class: 'workflow-run panel' },
      h('div', { class: 'section-head' }, h('p', { class: 'label' }, 'Run it now on'), branchSource(project, branches, loadingBranches)),
      branches?.remoteError ? h('div', { class: 'note warn' }, branches.remoteError) : null,
      runForm(project, pipeline, branches, loadingBranches),
    ),
    h('h3', {}, 'Steps'),
    h(
      'ol',
      { class: 'step-list' },
      pipeline.steps.map((step) => h('li', {}, h('div', { class: 'step-name' }, step.name), h('pre', { class: 'step-run' }, step.run))),
    ),
    h(
      'dl',
      { class: 'facts' },
      h('dt', {}, 'Files kept'),
      h('dd', {}, pipeline.artifacts.length ? pipeline.artifacts.map((a) => h('code', {}, a)) : 'None'),
      h('dt', {}, 'Secrets'),
      h(
        'dd',
        {},
        pipeline.secrets.length
          ? h(
              'ul',
              { class: 'workflow-secrets' },
              pipeline.secrets.map((name) => {
                const set = project.secrets.find((s) => s.name === name)?.set;
                return h(
                  'li',
                  {},
                  h('a', { href: `#/p/${project.id}/secrets` }, h('code', {}, name)),
                  ' ',
                  h('span', { class: `secret-state ${set ? 'set' : 'missing'}` }, set ? '✓ added' : '✗ missing'),
                );
              }),
            )
          : 'None',
      ),
      h('dt', {}, 'Time limit'),
      h('dd', {}, `${pipeline.timeoutMinutes} minutes`),
      h('dt', {}, 'Defined in'),
      h('dd', {}, h('code', {}, pipeline.file)),
    ),
    h('h3', {}, 'Runs'),
    runsTable(runs),
  );
}

function slug(text) {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

function workflowForm(project, { pipeline, from }) {
  const editing = Boolean(pipeline);
  const source = pipeline ?? from;
  const field = (labelText, control, help) =>
    h('label', { class: 'stacked field' }, h('span', { class: 'label' }, labelText), control, help ? h('span', { class: 'help' }, help) : null);
  const title = h('input', { value: editing ? source.title : from ? `${from.title} copy` : '', required: true, autocomplete: 'off' });
  const id = h('input', { value: from ? `${from.id}-copy` : '', class: 'mono', spellcheck: 'false', autocomplete: 'off', pattern: '[A-Za-z0-9][A-Za-z0-9_-]*', required: true });
  let idTouched = Boolean(from);
  id.addEventListener('input', () => (idTouched = true));
  title.addEventListener('input', () => {
    if (!editing && !idTouched) id.value = slug(title.value);
  });
  const branchesInput = h('input', {
    value: editing ? source.branches.join(', ') : '',
    class: 'mono',
    spellcheck: 'false',
    autocomplete: 'off',
    placeholder: 'main',
  });
  const schedule = h('input', { value: editing ? source.scheduleText ?? '' : '', class: 'mono', spellcheck: 'false', autocomplete: 'off', placeholder: 'weekdays 02:00' });
  const timeout = h('input', { type: 'number', min: '1', value: String(source?.timeoutMinutes ?? 60), required: true, class: 'narrow' });
  const artifacts = h('textarea', { spellcheck: 'false', rows: '3' });
  artifacts.value = (source?.artifacts ?? []).join('\n');
  const secretsInput = h('input', { value: (source?.secrets ?? []).join(', '), class: 'mono', spellcheck: 'false', autocomplete: 'off', placeholder: 'ASC_KEY_ID, ASC_ISSUER_ID' });

  const stepList = h('ol', { class: 'step-editor' });
  const stepRows = [];
  const renumber = () => {
    fill(stepList, stepRows.map((row) => row.el));
    stepRows.forEach((row, index) => {
      row.legend.textContent = `Step ${index + 1}`;
      row.up.disabled = index === 0;
      row.down.disabled = index === stepRows.length - 1;
      row.remove.disabled = stepRows.length === 1;
    });
  };
  const addStep = (step = { name: '', run: '' }, focus = false) => {
    const name = h('input', { value: step.name, autocomplete: 'off', placeholder: 'Build and upload' });
    const run = h('textarea', { spellcheck: 'false', rows: '2', required: true, placeholder: 'scripts/release.sh ios' });
    run.value = step.run;
    const legend = h('span', { class: 'label' });
    const row = { name, run, legend };
    const move = (by) => {
      const index = stepRows.indexOf(row);
      stepRows.splice(index, 1);
      stepRows.splice(index + by, 0, row);
      renumber();
    };
    row.up = h('button', { type: 'button', class: 'quiet', 'aria-label': 'Move step up', title: 'Move up', onclick: () => move(-1) }, '↑');
    row.down = h('button', { type: 'button', class: 'quiet', 'aria-label': 'Move step down', title: 'Move down', onclick: () => move(1) }, '↓');
    row.remove = h(
      'button',
      {
        type: 'button',
        class: 'quiet',
        onclick: () => {
          stepRows.splice(stepRows.indexOf(row), 1);
          renumber();
        },
      },
      'Remove',
    );
    row.el = h(
      'li',
      { class: 'step-row' },
      h('div', { class: 'step-row-head' }, legend, h('div', { class: 'step-row-tools' }, row.up, row.down, row.remove)),
      field('Name', name),
      field('Command', run),
    );
    stepRows.push(row);
    renumber();
    if (focus) name.focus();
  };
  for (const step of source?.steps ?? [{ name: 'Build', run: '' }]) addStep(step);

  const list = (text) => text.split(/[\n,]+/).map((item) => item.trim()).filter(Boolean);
  const save = h('button', { class: 'primary', type: 'submit' }, editing ? 'Save changes' : 'Create workflow');
  const back = editing ? workflowHref(project, pipeline) : from ? workflowHref(project, from) : `#/p/${project.id}`;
  const form = h(
    'form',
    {
      class: 'workflow-form',
      onsubmit: async (event) => {
        event.preventDefault();
        save.disabled = true;
        const label = save.textContent;
        save.textContent = 'Saving…';
        const spec = {
          title: title.value.trim(),
          branches: list(branchesInput.value),
          schedule: schedule.value.trim(),
          timeout: Number(timeout.value),
          steps: stepRows.map((row) => ({ name: row.name.value.trim(), run: row.run.value })),
          artifacts: list(artifacts.value),
          secrets: list(secretsInput.value),
        };
        try {
          const result = editing
            ? await api(`/projects/${project.id}/workflows/${encodeURIComponent(pipeline.id)}`, { method: 'PUT', body: { spec } })
            : await api(`/projects/${project.id}/workflows`, { method: 'POST', body: { id: id.value.trim(), from: from?.id, spec } });
          toast(`Saved to ${result.file} in your project folder. Commit and push it to keep it.`);
          location.hash = `#/p/${project.id}/w/${encodeURIComponent(editing ? pipeline.id : id.value.trim())}`;
        } catch (e) {
          toast(e.message);
          save.disabled = false;
          save.textContent = label;
        }
      },
    },
    h('h2', {}, editing ? `Edit ${pipeline.title}` : from ? `Duplicate ${from.title}` : 'New workflow'),
    editing
      ? h('p', { class: 'meta' }, 'Saved to ', h('code', {}, pipeline.file), ' in your project folder.')
      : h('p', { class: 'meta' }, 'Saved as its own file in ', h('code', {}, '.kiln/workflows'), ' in your project folder.'),
    h(
      'div',
      { class: 'form-grid' },
      field('Name', title),
      editing ? null : field('ID', id, 'Letters, numbers, - and _. It names the file.'),
      field('Starts when these branches move', branchesInput, 'Separate with commas. release/* matches any branch under release/. Leave empty to run it only by hand.'),
      field('Schedule', schedule, `Optional. Like 02:00, weekdays 02:00 or mon,thu 18:30, on this ${machine()}’s clock.`),
      field('Time limit, in minutes', timeout),
    ),
    h('h3', {}, 'Steps'),
    h('p', { class: 'meta' }, 'Shell commands, run in order in a clean copy of the branch. A step that fails stops the run.'),
    stepList,
    h('button', { type: 'button', onclick: () => addStep(undefined, true) }, icon('plus', 16), 'Add step'),
    h(
      'div',
      { class: 'form-grid' },
      field('Files to keep', artifacts, 'One per line, relative to the project, like build/ios/ipa/*.ipa.'),
      field('Secrets it needs', secretsInput, h('span', {}, 'Separate with commas. Add their values under ', h('a', { href: `#/p/${project.id}/secrets` }, 'Secrets'), '.')),
    ),
    h('div', { class: 'actions-row' }, save, h('a', { class: 'button', href: back }, 'Cancel')),
  );
  return form;
}

function runsTable(runs) {
  if (runs.length === 0) return h('div', { class: 'empty' }, 'No runs yet. Press Run on a workflow to start one.');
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

const KIND_LABEL = {
  flutter: 'Flutter app',
  ios: 'iOS app',
  android: 'Android app',
  expo: 'Expo app',
  'react-native': 'React Native app',
  node: 'npm package',
  web: 'Web app',
  unknown: 'Unrecognised project',
};

function addProjectView() {
  const view = h('section', { class: 'wizard' });
  const steps = h('ol', { class: 'steps', 'aria-label': 'Steps' });
  const body = h('div');
  const markStep = (n) =>
    fill(steps, 
      ...['Choose the folder', 'Check what Kiln found', 'Choose what to ship'].map((label, i) =>
        h('li', { 'aria-current': i === n ? 'step' : false, class: i < n ? 'done' : '' }, label),
      ),
    );
  view.append(h('h1', {}, 'Add a project'), steps, body);

  const sourceTabs = (active) =>
    h(
      'nav',
      { class: 'tabs source-tabs', 'aria-label': 'Where the project is' },
      h('a', { href: '#/add', 'aria-current': active === 'mac' ? 'page' : false, onclick: (e) => (e.preventDefault(), browse()) }, `On this ${machine()}`),
      h('a', { href: '#/add', 'aria-current': active === 'github' ? 'page' : false, onclick: (e) => (e.preventDefault(), fromGithub()) }, 'From GitHub'),
    );

  async function clone(url, label) {
    fill(body, sourceTabs('github'), h('div', { class: 'note', role: 'status' }, `Cloning ${label}… Big projects can take a minute or two.`));
    try {
      const cloned = await api('/clone', { method: 'POST', body: { url } });
      if (cloned.reused) toast(`${label} was cloned before; Kiln fetched the latest.`);
      inspect(cloned.path);
    } catch (e) {
      fromGithub(e.message);
    }
  }

  async function fromGithub(problem) {
    markStep(0);
    const link = h('input', {
      placeholder: 'https://github.com/owner/repo, or owner/repo',
      'aria-label': 'Repository link',
      spellcheck: 'false',
      autocomplete: 'off',
    });
    const search = h('input', { placeholder: 'Search your repositories', 'aria-label': 'Search your repositories', type: 'search' });
    const list = h('div', { class: 'panel folder-list' }, h('p', { class: 'empty-row' }, 'Loading your repositories…'));
    fill(
      body,
      sourceTabs('github'),
      h('p', { class: 'lede' }, `Kiln clones the repository into its own folder, then sets it up. It uses the git access this ${machine()} already has, so private repositories work if your login can see them.`),
      problem ? h('div', { class: 'note bad', role: 'alert' }, problem) : null,
      h(
        'form',
        {
          class: 'form-row',
          onsubmit: (e) => {
            e.preventDefault();
            if (link.value.trim()) clone(link.value.trim(), link.value.trim());
          },
        },
        link,
        h('button', { class: 'primary', type: 'submit' }, 'Clone'),
      ),
      h('h2', {}, 'Your repositories'),
      search,
      list,
    );
    let listing;
    try {
      listing = await api('/github/repos');
    } catch (e) {
      fill(list, h('p', { class: 'empty-row' }, e.message));
      return;
    }
    if (!listing.available) {
      fill(list, h('p', { class: 'empty-row' }, listing.reason, ' You can still paste a link above.'));
      return;
    }
    const render = () => {
      const q = search.value.trim().toLowerCase();
      const shown = listing.repos
        .filter((r) => !q || r.fullName.toLowerCase().includes(q) || r.description.toLowerCase().includes(q))
        .slice(0, 60);
      fill(
        list,
        shown.length
          ? shown.map((repo) =>
              h(
                'button',
                { type: 'button', class: 'folder repo-row', onclick: () => clone(repo.fullName, repo.fullName) },
                h('span', { class: 'repo-text' }, h('span', { class: 'folder-name' }, repo.fullName), repo.description ? h('span', { class: 'sub' }, repo.description) : null),
                repo.private ? h('span', { class: 'tag' }, 'private') : null,
              ),
            )
          : h('p', { class: 'empty-row' }, 'No repositories match.'),
      );
    };
    search.addEventListener('input', render);
    render();
  }

  async function browse(path) {
    markStep(0);
    const error = h('p', { class: 'error-text', role: 'alert' });
    let listing;
    try {
      listing = await api(`/browse${path ? `?path=${encodeURIComponent(path)}` : ''}`);
    } catch (e) {
      fill(body, h('div', { class: 'note bad' }, e.message));
      return;
    }
    const typed = h('input', {
      value: listing.display,
      'aria-label': 'Folder',
      spellcheck: 'false',
      autocomplete: 'off',
    });
    fill(body,
      sourceTabs('mac'),
      h('p', { class: 'lede' }, 'Pick your app’s folder: the git repository with its code. Kiln reads it and sets everything up.'),
      h(
        'form',
        {
          class: 'form-row',
          onsubmit: (e) => {
            e.preventDefault();
            browse(typed.value);
          },
        },
        typed,
        h('button', { type: 'submit' }, 'Go'),
      ),
      error,
      h(
        'div',
        { class: 'panel folder-list' },
        listing.parent
          ? h('button', { type: 'button', class: 'folder up', onclick: () => browse(listing.parent) }, '↑ Up one folder')
          : null,
        listing.entries.length === 0 ? h('p', { class: 'empty-row' }, 'No folders here.') : null,
        listing.entries.map((entry) =>
          h(
            'button',
            {
              type: 'button',
              class: `folder${entry.isRepo ? ' repo' : ''}`,
              onclick: () => (entry.isRepo ? inspect(entry.path) : browse(entry.path)),
            },
            h('span', { class: 'folder-name' }, entry.name),
            entry.isRepo ? h('span', { class: 'tag' }, 'git project') : null,
          ),
        ),
      ),
      listing.isRepo
        ? h('div', { class: 'actions-row' }, h('button', { class: 'primary', onclick: () => inspect(listing.path) }, 'Use this folder'))
        : null,
    );
  }

  async function inspect(path) {
    markStep(1);
    fill(body, h('p', { class: 'lede' }, 'Looking at the project…'));
    let found;
    try {
      found = await api('/detect', { method: 'POST', body: { path } });
    } catch (e) {
      fill(body, h('div', { class: 'note bad' }, e.message), h('button', { onclick: () => browse(path) }, 'Back'));
      return;
    }
    if (found.added) {
      fill(body, 
        h('div', { class: 'note' }, `${found.name} is already in Kiln.`),
        h('a', { class: 'button primary', href: `#/p/${found.added}` }, `Open ${found.name}`),
      );
      return;
    }
    const facts = [
      ['Kind', KIND_LABEL[found.kind]],
      ['Name', found.name],
      found.ios?.bundleId && ['iOS bundle ID', found.ios.bundleId],
      found.ios?.teamId && ['Apple team', found.ios.teamId],
      found.android?.packageName && ['Android package', found.android.packageName],
      found.node && ['Package', found.node.version ? `${found.node.packageName} ${found.node.version}` : found.node.packageName],
      found.node && ['Checks', found.node.checks.length ? found.node.checks.join(', ') : 'none in package.json'],
      found.node && ['Publishing', found.node.publishesOnTag ? 'GitHub Actions, on a version tag' : 'Not from GitHub Actions'],
      found.flavors.length && ['Flavours', found.flavors.join(', ')],
      found.fastlane.exists && ['fastlane', `Already set up (${found.fastlane.lanes.join(', ') || 'no lanes'})`],
    ].filter(Boolean);
    const card = h(
      'div',
      { class: 'panel found' },
      h('div', { class: 'found-kind' }, KIND_LABEL[found.kind]),
      h(
        'dl',
        { class: 'found-facts' },
        facts.map(([k, v]) => h('div', {}, h('dt', {}, k), h('dd', {}, v))),
      ),
    );
    const back = h('button', { type: 'button', onclick: () => browse(found.path) }, 'Back');
    const addAsIs = h(
      'button',
      {
        class: found.supported ? '' : 'primary',
        onclick: async () => {
          try {
            const project = await api('/projects', { method: 'POST', body: { path: found.path } });
            await loadState();
            location.hash = `#/p/${project.id}`;
          } catch (e) {
            toast(e.message);
          }
        },
      },
      'Use the kiln.yml that’s there',
    );
    if (!found.supported) {
      fill(body, 
        card,
        h('div', { class: 'note warn' }, found.notSupportedReason),
        h('div', { class: 'actions-row' }, back, found.hasConfig ? addAsIs : null),
      );
      return;
    }
    fill(body, 
      card,
      found.hasConfig
        ? h('div', { class: 'note' }, 'This project already has a kiln.yml. Use it as it is, or set it up again (Kiln shows what it would write first).')
        : null,
      h(
        'div',
        { class: 'actions-row' },
        back,
        found.hasConfig ? addAsIs : null,
        h('button', { class: 'primary', onclick: () => choose(found) }, found.hasConfig ? 'Set it up again' : 'Next'),
      ),
    );
  }

  function choose(found) {
    markStep(2);
    const box = (key, label, sub, enabled) => {
      const input = h('input', { type: 'checkbox', checked: enabled, disabled: !enabled, name: key });
      return {
        input,
        el: h(
          'label',
          { class: `choice${enabled ? '' : ' off'}` },
          input,
          h('span', {}, h('strong', {}, label), h('span', { class: 'sub' }, sub)),
        ),
      };
    };
    const isNode = found.kind === 'node';
    const checks = isNode
      ? box(
          'checks',
          'Run the checks on every branch',
          `Installs, then runs ${found.node.checks.length ? found.node.checks.join(', ') : 'nothing yet: add a test script'} whenever a branch moves.`,
          true,
        )
      : box('checks', 'Run the tests', 'Analyze and test, by hand or before each beta.', true);
    const ios = box(
      'ios',
      'iOS → TestFlight',
      !found.ios
        ? 'No iOS app found in this project.'
        : state.onMac === false
          ? 'iOS builds need a Mac. Kiln on this computer builds Android.'
          : `Builds ${found.ios.bundleId ?? 'the app'} and sends it to TestFlight.`,
      Boolean(found.ios) && state.onMac !== false,
    );
    const android = box(
      'android',
      'Android → Google Play internal testing',
      found.android ? `Builds ${found.android.packageName ?? 'the app'} and sends it to Play.` : 'No Android app found in this project.',
      Boolean(found.android),
    );
    const release = isNode
      ? box(
          'release',
          'Release to npm',
          found.node.publishesOnTag
            ? 'When the release branch has a new version, Kiln tags it, GitHub Actions publishes it, and Kiln waits until npm has it.'
            : 'Needs a GitHub Actions workflow that publishes to npm when a version tag is pushed. Publishing from Kiln itself is coming.',
          found.node.publishesOnTag,
        )
      : box(
          'release',
          'Production releases',
          'Builds and prepares App Store and Play production releases. You press the last button in each store.',
          Boolean(found.ios || found.android),
        );
    const releaseBranch = h('input', { value: 'main', 'aria-label': 'Branch that prepares releases', spellcheck: 'false', class: 'mono' });
    const watchText = h('input', { value: 'beta', 'aria-label': 'Branch that builds betas', spellcheck: 'false' });
    const watchSlot = h('div', { class: 'watch-slot' }, loadingSelect('Branch that builds betas'));
    let watchSelect;
    const watch = {
      get value() {
        return watchSelect && watchSelect.value !== '__other' ? watchSelect.value : watchText.value;
      },
    };
    api(`/branches?path=${encodeURIComponent(found.path)}`)
      .then((list) => {
        if (!list.branches.length) {
          fill(watchSlot, watchText);
          return;
        }
        watchSelect = branchSelect(list, {
          preferred: list.branches.some((b) => b.name === 'beta') ? 'beta' : undefined,
          label: 'Branch that builds betas',
        });
        watchSelect.append(h('option', { value: '__other' }, 'Another branch…'));
        const sync = () => {
          watchText.hidden = watchSelect.value !== '__other';
          if (!watchText.hidden) watchText.value = '';
          showPreview();
        };
        watchSelect.addEventListener('change', sync);
        watchText.addEventListener('change', showPreview);
        fill(watchSlot, watchSelect, watchText);
        watchText.hidden = true;
        watchText.placeholder = 'Branch name';
        showPreview();
      })
      .catch(() => fill(watchSlot, watchText));
    const flavor = found.flavors.length
      ? h(
          'select',
          { 'aria-label': 'Flavour to ship' },
          found.flavors.map((f) => h('option', { value: f, selected: f === 'prod' || (f === found.flavors[0] && !found.flavors.includes('prod')) }, f)),
        )
      : null;
    const preview = h('div', { class: 'preview' });
    const error = h('p', { class: 'error-text', role: 'alert' });
    const choices = () => ({
      checks: checks.input.checked,
      ios: ios.input.checked,
      android: android.input.checked,
      watch: watch.value.trim(),
      flavor: flavor?.value,
      release: release.input.checked,
      releaseBranch: releaseBranch.value.trim(),
    });
    const showPreview = async () => {
      error.textContent = '';
      try {
        const setup = await api('/setup/preview', { method: 'POST', body: { path: found.path, choices: choices() } });
        fill(preview, 
          h('details', {}, h('summary', {}, 'kiln.yml'), h('pre', { class: 'code' }, setup.kilnYml)),
          Object.entries(setup.workflows).map(([file, text]) => h('details', {}, h('summary', {}, file), h('pre', { class: 'code' }, text))),
          isNode
            ? null
            : setup.fastfile
            ? h('details', {}, h('summary', {}, 'fastlane/Fastfile'), h('pre', { class: 'code' }, setup.fastfile))
            : setup.missingLanes.length
              ? h('div', { class: 'note warn' }, `Your existing Fastfile is kept. It needs these lanes: ${setup.missingLanes.join(', ')}.`)
              : h('p', { class: 'sub' }, 'Your existing Fastfile is kept.'),
        );
      } catch (e) {
        fill(preview, );
        error.textContent = e.message;
      }
    };
    for (const input of [checks.input, ios.input, android.input, release.input, releaseBranch, watchText, flavor].filter(Boolean)) {
      input.addEventListener('change', showPreview);
    }
    const go = h(
      'button',
      {
        class: 'primary',
        onclick: async (event) => {
          event.currentTarget.disabled = true;
          try {
            const done = await api('/setup', {
              method: 'POST',
              body: { path: found.path, choices: choices(), overwrite: found.hasConfig },
            });
            await loadState();
            const wrote = ['kiln.yml', ...(done.wroteWorkflows ?? []), ...(done.wroteFastfile ? ['fastlane/Fastfile'] : [])].join(', ');
            location.hash = isNode ? `#/p/${done.project.id}` : `#/p/${done.project.id}/secrets`;
            toast(
              `Wrote ${wrote}.${isNode ? '' : ' Now add the keys.'} ` +
                'Builds use these files straight away; commit and push them when you’re ready.',
            );
          } catch (e) {
            error.textContent = e.message;
            event.currentTarget.disabled = false;
          }
        },
      },
      `Set up ${found.name}`,
    );
    fill(body, 
      h('div', { class: 'choices' }, checks.el, isNode ? null : ios.el, isNode ? null : android.el, release.el),
      h(
        'div',
        { class: 'settings-grid' },
        isNode ? null : h('label', {}, h('span', { class: 'sub' }, 'Build betas whenever this branch changes'), watchSlot),
        h('label', {}, h('span', { class: 'sub' }, isNode ? 'Release whenever this branch changes' : 'Prepare releases whenever this branch changes'), releaseBranch),
        flavor ? h('label', {}, h('span', { class: 'sub' }, 'Flavour to ship'), flavor) : null,
      ),
      h('h2', {}, 'What Kiln will write'),
      preview,
      error,
      h('div', { class: 'actions-row' }, h('button', { onclick: () => inspect(found.path) }, 'Back'), go),
    );
    showPreview();
  }

  browse();
  return view;
}

// ---- Keys ---------------------------------------------------------------

function dropZone({ label, hint, accept, binary, onFile }) {
  const input = h('input', { type: 'file', accept, class: 'sr-only', tabindex: '-1' });
  const zone = h(
    'div',
    {
      class: 'drop',
      role: 'button',
      tabindex: '0',
      'aria-label': `${label}: drop a file or press to choose one`,
      onclick: () => input.click(),
      onkeydown: (e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), input.click()),
      ondragover: (e) => {
        e.preventDefault();
        zone.classList.add('over');
      },
      ondragleave: () => zone.classList.remove('over'),
      ondrop: (e) => {
        e.preventDefault();
        zone.classList.remove('over');
        const file = e.dataTransfer?.files?.[0];
        if (file) read(file);
      },
    },
    h('strong', {}, label),
    h('span', { class: 'sub' }, hint),
    input,
  );
  async function read(file) {
    try {
      if (binary) {
        const bytes = new Uint8Array(await file.arrayBuffer());
        let text = '';
        bytes.forEach((b) => (text += String.fromCharCode(b)));
        await onFile(file.name, btoa(text));
      } else {
        await onFile(file.name, await file.text());
      }
    } catch (e) {
      toast(e.message);
    }
  }
  input.addEventListener('change', () => input.files?.[0] && read(input.files[0]));
  return zone;
}

async function saveSecret(project, name, value) {
  await api(`/projects/${project.id}/secrets/${name}`, { method: 'PUT', body: { value } });
}

function secretStatus(project, names) {
  return h(
    'ul',
    { class: 'secret-states' },
    names.map((name) => {
      const s = project.secrets.find((x) => x.name === name);
      return h(
        'li',
        { class: s?.set ? 'set' : 'missing' },
        h('span', { class: 'glyph', 'aria-hidden': 'true' }, s?.set ? '✓' : '○'),
        `${s?.label ?? name}: `,
        s?.set ? 'added' : 'not added yet',
      );
    }),
  );
}

function testButton(project, target, label) {
  const result = h('p', { class: 'test-result', role: 'status' });
  const button = h(
    'button',
    {
      onclick: async () => {
        button.disabled = true;
        result.className = 'test-result';
        result.textContent = 'Checking…';
        try {
          const outcome = await api(`/projects/${project.id}/test/${target}`, { method: 'POST' });
          result.className = `test-result ${outcome.ok ? 'ok' : 'bad'}`;
          result.textContent = `${outcome.ok ? '✓' : '✗'} ${outcome.message}`;
        } catch (e) {
          result.className = 'test-result bad';
          result.textContent = `✗ ${e.message}`;
        } finally {
          button.disabled = false;
        }
      },
    },
    label,
  );
  return h('div', { class: 'test-row' }, button, result);
}

function appStoreCard(project) {
  const names = ['ASC_KEY_P8', 'ASC_KEY_ID', 'ASC_ISSUER_ID'];
  const p8 = project.secrets.find((s) => s.name === 'ASC_KEY_P8');
  const issuer = h('input', {
    placeholder: '69a6de8f-1234-5678-9abc-def012345678',
    'aria-label': 'Issuer ID',
    spellcheck: 'false',
    autocomplete: 'off',
  });
  return h(
    'section',
    { class: 'key-card panel' },
    h('h3', {}, 'App Store Connect'),
    h(
      'p',
      { class: 'sub' },
      p8.help,
      ' ',
      h('a', { href: p8.link, target: '_blank', rel: 'noopener' }, 'Open App Store Connect ↗'),
    ),
    dropZone({
      label: 'Drop the .p8 key here',
      hint: 'or press to choose it. The Key ID is read from its name.',
      accept: '.p8',
      onFile: async (name, text) => {
        if (!/-----BEGIN PRIVATE KEY-----/.test(text)) throw new Error('That doesn’t look like an App Store Connect .p8 key.');
        const keyId = name.match(/AuthKey_([A-Z0-9]{10})\.p8$/)?.[1];
        await saveSecret(project, 'ASC_KEY_P8', text.trim());
        if (keyId) await saveSecret(project, 'ASC_KEY_ID', keyId);
        toast(keyId ? `Saved key ${keyId}.` : 'Saved the key. Add its Key ID below.');
        route(true);
      },
    }),
    h(
      'form',
      {
        class: 'form-row',
        onsubmit: async (e) => {
          e.preventDefault();
          if (!/^[0-9a-f-]{36}$/i.test(issuer.value.trim())) return toast('An issuer ID looks like 69a6de8f-1234-5678-9abc-def012345678.');
          await saveSecret(project, 'ASC_ISSUER_ID', issuer.value.trim());
          toast('Saved the issuer ID.');
          route(true);
        },
      },
      issuer,
      h('button', { type: 'submit' }, 'Save issuer ID'),
    ),
    secretStatus(project, names),
    names.every((n) => project.secrets.find((s) => s.name === n)?.set) && project.app?.bundleId
      ? testButton(project, 'appstore', 'Test connection')
      : null,
  );
}

function playCard(project) {
  const play = project.secrets.find((s) => s.name === 'PLAY_JSON_KEY');
  return h(
    'section',
    { class: 'key-card panel' },
    h('h3', {}, 'Google Play'),
    h('p', { class: 'sub' }, play.help, ' ', h('a', { href: play.link, target: '_blank', rel: 'noopener' }, 'Open Play Console ↗')),
    dropZone({
      label: 'Drop the service account .json here',
      hint: 'or press to choose it.',
      accept: '.json,application/json',
      onFile: async (_name, text) => {
        let key;
        try {
          key = JSON.parse(text);
        } catch {
          throw new Error('That file isn’t JSON.');
        }
        if (key.type !== 'service_account' || !key.client_email) {
          throw new Error('That isn’t a Google service account key. It should contain "type": "service_account".');
        }
        await saveSecret(project, 'PLAY_JSON_KEY', text.trim());
        toast(`Saved. In Play Console, give ${key.client_email} “Release apps to testing tracks”.`);
        route(true);
      },
    }),
    secretStatus(project, ['PLAY_JSON_KEY']),
    play.set && project.app?.packageName ? testButton(project, 'play', 'Test connection') : null,
  );
}

function uploadKeyCard(project) {
  const names = ['ANDROID_KEYSTORE_B64', 'ANDROID_KEYSTORE_PASSWORD', 'ANDROID_KEY_ALIAS', 'ANDROID_KEY_PASSWORD'];
  const info = project.secrets.find((s) => s.name === 'ANDROID_KEYSTORE_B64');
  const holder = h('div');
  let keystore;
  const ask = () => {
    const password = h('input', { type: 'password', 'aria-label': 'Key store password', autocomplete: 'off' });
    const keyPassword = h('input', { type: 'password', 'aria-label': 'Key password', autocomplete: 'off', placeholder: 'Same as the store password' });
    const choices = h('div', { class: 'aliases' });
    const error = h('p', { class: 'error-text', role: 'alert' });
    fill(holder, 
      h('p', { class: 'sub' }, `${keystore.name} is ready. Enter its password to see the keys inside.`),
      h(
        'form',
        {
          class: 'form-row',
          onsubmit: async (e) => {
            e.preventDefault();
            error.textContent = '';
            try {
              const { aliases } = await api('/keystore', { method: 'POST', body: { base64: keystore.base64, password: password.value } });
              fill(choices, 
                h('p', { class: 'sub' }, 'Pick the upload key. Its SHA-1 should match Play Console → App integrity → Upload key certificate.'),
                ...aliases.map((a, i) =>
                  h(
                    'label',
                    { class: 'choice' },
                    h('input', { type: 'radio', name: 'alias', value: a.alias, checked: i === 0 }),
                    h('span', {}, h('strong', {}, a.alias), h('span', { class: 'sub mono' }, `SHA-1 ${a.sha1 ?? 'unknown'}`)),
                  ),
                ),
                h('label', { class: 'stacked' }, h('span', { class: 'sub' }, 'Key password'), keyPassword),
                h(
                  'button',
                  {
                    class: 'primary',
                    type: 'button',
                    onclick: async () => {
                      const alias = choices.querySelector('input[name=alias]:checked')?.value;
                      await saveSecret(project, 'ANDROID_KEYSTORE_B64', keystore.base64);
                      await saveSecret(project, 'ANDROID_KEYSTORE_PASSWORD', password.value);
                      await saveSecret(project, 'ANDROID_KEY_ALIAS', alias);
                      await saveSecret(project, 'ANDROID_KEY_PASSWORD', keyPassword.value || password.value);
                      toast('Saved the upload key.');
                      route(true);
                    },
                  },
                  'Save upload key',
                ),
              );
            } catch (err) {
              error.textContent = err.message;
            }
          },
        },
        password,
        h('button', { type: 'submit' }, 'Open'),
      ),
      error,
      choices,
    );
    password.focus();
  };
  holder.append(
    dropZone({
      label: 'Drop the upload key store here',
      hint: '.jks or .keystore, or press to choose it.',
      accept: '.jks,.keystore',
      binary: true,
      onFile: async (name, base64) => {
        keystore = { name, base64 };
        ask();
      },
    }),
  );
  return h(
    'section',
    { class: 'key-card panel' },
    h('h3', {}, 'Android upload key'),
    h('p', { class: 'sub' }, info.help),
    holder,
    secretStatus(project, names),
  );
}

const SECRET_FILES = {
  p8: {
    label: 'Drop the new .p8 key here',
    accept: '.p8',
    check: (text) => {
      if (!/-----BEGIN PRIVATE KEY-----/.test(text)) throw new Error('That doesn’t look like an App Store Connect .p8 key.');
      return text.trim();
    },
  },
  json: {
    label: 'Drop the new service account .json here',
    accept: '.json,application/json',
    check: (text) => {
      let key;
      try {
        key = JSON.parse(text);
      } catch {
        throw new Error('That file isn’t JSON.');
      }
      if (key.type !== 'service_account' || !key.client_email) throw new Error('That isn’t a Google service account key.');
      return text.trim();
    },
  },
  keystore: { label: 'Drop the new .jks or .keystore here', accept: '.jks,.keystore', binary: true, check: (base64) => base64 },
};

function secretEditor(project, secret, onDone) {
  const close = (saved) => onDone(saved);
  const save = async (value) => {
    await saveSecret(project, secret.name, value);
    toast(`${secret.set ? 'Replaced' : 'Added'} ${secret.name}.`);
    close(true);
  };
  const cancel = h('button', { type: 'button', class: 'quiet', onclick: () => close(false) }, 'Cancel');
  const file = SECRET_FILES[secret.file];
  if (file) {
    return h(
      'div',
      { class: 'secret-editor' },
      dropZone({
        label: file.label,
        hint: secret.set ? 'or press to choose it. It replaces the saved one.' : 'or press to choose it.',
        accept: file.accept,
        binary: file.binary,
        onFile: async (_name, content) => save(file.check(content)),
      }),
      secret.file === 'keystore' ? h('p', { class: 'sub' }, 'If the new key store has a different password or alias, replace those too.') : null,
      h('div', { class: 'form-row' }, cancel),
    );
  }
  const multiline = secret.label === secret.name && !secret.hidden;
  const value = h(multiline ? 'textarea' : 'input', {
    type: multiline ? undefined : secret.hidden ? 'password' : 'text',
    class: 'mono',
    'aria-label': `New value for ${secret.name}`,
    placeholder: secret.set ? `Paste a new ${secret.label} to replace the saved one` : `Paste the ${secret.label}`,
    spellcheck: 'false',
    autocomplete: 'off',
  });
  const form = h(
    'form',
    {
      class: 'secret-editor',
      onsubmit: async (e) => {
        e.preventDefault();
        if (!value.value.trim()) return value.focus();
        try {
          await save(value.value.trim());
        } catch (err) {
          toast(err.message);
        }
      },
    },
    value,
    h('div', { class: 'form-row' }, h('button', { class: 'primary', type: 'submit' }, secret.set ? 'Replace' : 'Add'), cancel),
  );
  queueMicrotask(() => value.focus());
  return form;
}

function secretState(secret) {
  if (secret.set) return h('span', { class: 'secret-state set' }, h('span', { 'aria-hidden': 'true' }, '✓ '), `Added ${ago(secret.updatedAt)}`);
  if (!secret.required) return h('span', { class: 'secret-state' }, 'Optional, not added');
  return h('span', { class: 'secret-state missing' }, h('span', { 'aria-hidden': 'true' }, '✗ '), 'Missing');
}

function secretRow(project, secret) {
  const row = h('li', { class: 'secret-item', id: `secret-${secret.name}` });
  const editorSlot = h('div', { class: 'secret-edit-slot' });
  const actionButton = h(
    'button',
    {
      type: 'button',
      'aria-label': `${secret.set ? 'Replace' : 'Add'} ${secret.name}`,
      onclick: () => {
        actionButton.disabled = true;
        fill(
          editorSlot,
          secretEditor(project, secret, (saved) => {
            if (saved) return route(true);
            fill(editorSlot);
            actionButton.disabled = false;
            actionButton.focus();
          }),
        );
      },
    },
    secret.set ? 'Replace' : 'Add',
  );
  const usedBy = secret.usedBy?.length
    ? h('span', {}, 'Used by ', secret.usedBy.map((w, i) => [i ? ', ' : '', h('a', { href: `#/p/${project.id}/w/${encodeURIComponent(w.id)}` }, w.title)]))
    : h('span', {}, secret.name === 'GITHUB_TOKEN' ? 'Used by Kiln to mark your commits' : 'Not used by any workflow');
  fill(
    row,
    h(
      'div',
      { class: 'secret-main' },
      h('div', { class: 'secret-name' }, h('code', {}, secret.name), secret.set ? h('span', { class: 'secret-hidden' }, 'value hidden') : null),
      secret.label !== secret.name ? h('div', { class: 'secret-label' }, secret.label) : null,
      h('div', { class: 'sub' }, secret.help, secret.link ? [' ', h('a', { href: secret.link, target: '_blank', rel: 'noopener' }, 'Where to get it ↗')] : null),
      h('div', { class: 'sub secret-used' }, usedBy),
    ),
    h('div', { class: 'secret-side' }, secretState(secret)),
    h(
      'div',
      { class: 'secret-actions' },
      actionButton,
      secret.set
        ? h(
            'button',
            {
              type: 'button',
              class: 'danger',
              'aria-label': `Remove ${secret.name}`,
              onclick: async () => {
                const uses = secret.usedBy?.length ? ` ${secret.usedBy.map((w) => w.title).join(', ')} won’t run until it’s added again.` : '';
                if (!confirm(`Remove ${secret.name} from ${secretsPlace()}?${uses}`)) return;
                try {
                  await api(`/projects/${project.id}/secrets/${secret.name}`, { method: 'DELETE' });
                  toast(`Removed ${secret.name}.`);
                  route(true);
                } catch (err) {
                  toast(err.message);
                }
              },
            },
            'Remove',
          )
        : null,
    ),
    editorSlot,
  );
  return row;
}

function setupGroup(title, names, project, card) {
  const secrets = names.map((n) => project.secrets.find((s) => s.name === n)).filter(Boolean);
  const ready = secrets.every((s) => s.set);
  return h(
    'details',
    { class: 'setup-group', open: !ready },
    h('summary', {}, h('span', { class: 'setup-title' }, title), h('span', { class: `secret-state ${ready ? 'set' : 'missing'}` }, ready ? '✓ Ready' : `${secrets.filter((s) => !s.set).length} missing`)),
    card,
  );
}

function secretsView(project) {
  const has = (name) => project.secrets.some((s) => s.name === name && s.required);
  const missing = project.secrets.filter((s) => s.required && !s.set);
  const ordered = [...project.secrets].sort((a, b) => Number(b.required) - Number(a.required) || a.name.localeCompare(b.name));
  const groups = [
    has('ASC_KEY_P8') ? setupGroup('App Store Connect', ['ASC_KEY_P8', 'ASC_KEY_ID', 'ASC_ISSUER_ID'], project, appStoreCard(project)) : null,
    has('PLAY_JSON_KEY') ? setupGroup('Google Play', ['PLAY_JSON_KEY'], project, playCard(project)) : null,
    has('ANDROID_KEYSTORE_B64')
      ? setupGroup('Android upload key', ['ANDROID_KEYSTORE_B64', 'ANDROID_KEYSTORE_PASSWORD', 'ANDROID_KEY_ALIAS', 'ANDROID_KEY_PASSWORD'], project, uploadKeyCard(project))
      : null,
  ].filter(Boolean);
  return h(
    'section',
    {},
    h(
      'p',
      { class: 'lede' },
      `Kept in ${secretsPlace()}. A build gets them only while it runs, and its log shows the name, like [ASC_KEY_ID], instead of the value. Kiln never shows a saved value again.`,
    ),
    missing.length
      ? h(
          'div',
          { class: 'note warn', role: 'status' },
          `${missing.length} ${missing.length === 1 ? 'secret is' : 'secrets are'} still needed: `,
          missing.map((s, i) => [i ? ', ' : '', h('code', {}, s.name)]),
          '. Workflows that use them won’t start until they’re added.',
        )
      : null,
    h('h2', {}, `${project.secrets.length} secrets`),
    h('ul', { class: 'secret-list', 'aria-label': 'Secrets' }, ordered.map((s) => secretRow(project, s))),
    groups.length ? [h('h2', {}, 'Set up and test the store keys'), h('div', { class: 'setup-groups' }, groups)] : null,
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

// Each project's last branch list, kept for the whole visit so switching
// projects shows it at once. A list older than a minute is refreshed quietly.
const branchCache = new Map();
const branchLoads = new Set();
const branchFailures = new Set();
const branchNames = (list) => list.branches.map((b) => `${b.name}:${b.local}:${b.remote}`).join('|');

function loadBranches(id, { refresh = false } = {}) {
  if (branchLoads.has(id)) return;
  branchLoads.add(id);
  api(`/projects/${id}/branches${refresh ? '?refresh=1' : ''}`)
    .then((list) => {
      const before = branchCache.get(id)?.list;
      branchCache.set(id, { list, at: Date.now() });
      branchFailures.delete(id);
      // Only redraw when something changed, so a branch you just picked stays picked.
      if ((!before || branchNames(before) !== branchNames(list) || refresh) && location.hash.startsWith(`#/p/${id}`)) {
        route(true);
      }
    })
    .catch(() => {
      branchFailures.add(id);
      if (!branchCache.has(id) && location.hash.startsWith(`#/p/${id}`)) route(true);
    })
    .finally(() => branchLoads.delete(id));
}

async function projectView(id, tab, workflowId, mode) {
  // The page never waits for the remote: it shows at once, with the last
  // branch list if there is one, or a "Loading branches…" drop-down if not.
  const project = await api(`/projects/${id}`);
  currentProject = project;
  const cached = branchCache.get(id);
  if (!cached || Date.now() - cached.at > 60_000) loadBranches(id);
  const branches = cached?.list;
  const loadingBranches = !branches && !branchFailures.has(id);
  const base = `#/p/${id}`;
  const watch = project.watch;
  const watchNote = project.blocked
    ? null
    : watch?.error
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
  else if (tab === 'runs') body = project.runs.length ? runsTable(project.runs) : h('p', { class: 'note' }, 'No runs yet. Press Run at the top to start one.');
  else {
    const problem = project.blocked ? privacyCard(project.blocked.explanation) : project.error ? h('div', { class: 'note bad' }, project.error) : null;
    if (tab === undefined && project.pipelines.length) {
      tab = 'w';
      workflowId = project.pipelines[0].id;
      history.replaceState(null, '', `#/p/${project.id}/w/${encodeURIComponent(workflowId)}`);
    }
    let content;
    let selected;
    if (tab === 'w') {
      const pipeline = project.pipelines.find((p) => p.id === workflowId);
      selected = workflowId;
      content = !pipeline
        ? h('div', { class: 'note bad' }, `There is no workflow called “${workflowId}” in this project any more.`)
        : mode === 'edit'
          ? workflowForm(project, { pipeline })
          : workflowView(project, pipeline, branches, loadingBranches);
    } else if (tab === 'new') {
      selected = '';
      const from = workflowId ? project.pipelines.find((p) => p.id === workflowId) : undefined;
      content = workflowForm(project, { from });
    } else {
      content = h('div', { class: 'note' }, 'This project has no workflows yet. ', h('a', { href: `${base}/new` }, 'Add one'), '.');
    }
    body = h('div', {}, problem, project.pipelines.length ? workflowSwitch(project, selected) : null, h('div', { class: 'workflow-main' }, content));
  }
  const title = { secrets: 'Secrets', settings: 'Settings', runs: 'Runs' }[tab] ?? 'Workflows';
  document.title = `${title} · ${project.name} · Kiln`;
  return h(
    'section',
    {},
    h(
      'div',
      { class: 'header' },
      h('div', {}, h('h1', {}, title), h('div', { class: 'path', title: project.path }, project.displayPath ?? project.path)),
    ),
    !project.exists ? h('div', { class: 'note bad' }, 'This folder no longer exists.') : null,
    watchNote,
    tab === 'w' || tab === 'runs' ? inStoresStrip(project) : null,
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

const PLATFORM = { ios: 'iOS', android: 'Android', macos: 'macOS' };
const STORE_STAGE = { sent: 'Sent', built: 'Built, not sent', skipped: 'Upload skipped' };
const storeNumber = (r) => (r.version ? `${r.version} (${r.build})` : `(${r.build})`);
const storeTime = (iso) =>
  new Date(iso).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

function storesSection(view, message) {
  if (!view || (!view.results.length && !view.warnings.length)) return null;
  const fact = (label, value) => h('div', {}, h('dt', {}, label), h('dd', {}, String(value)));
  const warnings = view.warnings.filter((w) => !(message ?? '').includes(w));
  return [
    h('h2', {}, 'Sent to the stores'),
    warnings.map((w) => h('div', { class: `note ${w.includes('never reached') ? 'bad' : 'warn'}` }, w)),
    h(
      'div',
      { class: 'stores' },
      view.results.map((r) =>
        h(
          'article',
          { class: `panel store ${r.stage}` },
          h(
            'div',
            { class: 'store-head' },
            h('div', {}, h('div', { class: 'store-name' }, r.label), h('div', { class: 'store-number' }, storeNumber(r))),
            h('div', { class: 'store-stage' }, STORE_STAGE[r.stage] ?? r.stage),
          ),
          h(
            'dl',
            { class: 'facts' },
            fact('Platform', PLATFORM[r.platform] ?? r.platform),
            r.version ? fact('Version', r.version) : null,
            fact(r.platform === 'android' ? 'Version code' : 'Build', r.build),
            r.previous !== undefined ? fact(`${r.label} had`, r.previous) : null,
            r.expected !== undefined ? fact('pubspec.yaml', r.expected) : null,
            r.at ? fact(r.stage === 'sent' ? 'Sent' : 'At', storeTime(r.at)) : null,
          ),
          r.checks
            ? h(
                'div',
                { class: 'store-checks' },
                h('h3', {}, r.checks.title),
                h('ol', {}, r.checks.steps.map((step) => h('li', {}, step))),
              )
            : null,
        ),
      ),
    ),
  ];
}

function inStoresStrip(project) {
  const entries = project.inStores ?? [];
  const mobile = project.app?.bundleId || project.app?.packageName;
  if (!entries.length && !mobile) return null;
  const results = h('div', { role: 'status' });
  const check = h(
    'button',
    {
      onclick: async (event) => {
        const button = event.currentTarget;
        button.disabled = true;
        button.textContent = 'Asking the stores…';
        try {
          const answer = await api(`/projects/${project.id}/stores/check`, { method: 'POST' });
          project.inStores = answer.inStores;
          fill(list, storeEntries(answer.inStores));
          fill(results, answer.checks.map((c) => h('div', { class: `note ${c.ok ? 'good' : 'bad'}` }, `${c.label}: ${c.message}`)));
        } catch (e) {
          fill(results, h('div', { class: 'note bad' }, e.message));
        } finally {
          button.disabled = false;
          button.textContent = 'Check now';
        }
      },
    },
    'Check now',
  );
  const list = h('dl', { class: 'facts' }, storeEntries(entries));
  return h(
    'div',
    { class: 'in-stores' },
    h('div', { class: 'in-stores-head' }, h('h2', {}, 'In the stores'), mobile ? check : null),
    list,
    results,
  );
}

function storeEntries(entries) {
  if (!entries.length) return h('p', { class: 'in-stores-empty' }, 'Kiln hasn’t seen a build reach a store yet.');
  return entries.map((e) =>
    h(
      'div',
      {},
      h('dt', {}, e.label),
      h('dd', {}, storeNumber(e)),
      h(
        'dd',
        { class: 'in-stores-when' },
        storeTime(e.at),
        e.runId ? [' · ', h('a', { href: `#/run/${e.runId}` }, `run #${e.runId}`)] : ' · checked',
      ),
    ),
  );
}

async function runView(id) {
  const run = await api(`/runs/${id}`);
  let stores = run.storeView;
  navProjectId = run.projectId;
  document.title = `${run.pipeline} #${run.id} · ${run.project?.name ?? 'Kiln'} · Kiln`;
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
    fill(head, h('div', {},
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
      storesSection(stores, current.message),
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
    if (!['queued', 'running'].includes(latest.status)) {
      api(`/runs/${id}`)
        .then((fresh) => {
          stores = fresh.storeView;
          renderHead(latest);
        })
        .catch(() => undefined);
    }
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

/** "Mac" on a Mac, "computer" elsewhere. */
function machine() {
  return state.onMac === false ? 'computer' : 'Mac';
}

function macTitle() {
  return state.onMac === false ? 'Borrow a Mac' : 'Lend this Mac';
}

function checkTitle() {
  return state.onMac === false ? 'Check this computer' : 'Check my Mac';
}

/** Where this computer keeps secrets, as a phrase: "your macOS Keychain". */
function secretsPlace() {
  const kind = state.secretsKind ?? 'macOS Keychain';
  return kind === 'private file' ? 'a file in Kiln’s folder that only you can read' : `your ${kind}`;
}

// ---- Check my Mac --------------------------------------------------------

const CHECK_MARK = { ok: '✓', warn: '!', fail: '✗', skip: '–' };

function doctorView() {
  const view = h('section', { class: 'doctor' });
  const summary = h('div', { class: 'note', role: 'status' }, `Checking this ${machine()}… This takes a few seconds.`);
  const list = h('div', { class: 'panel checks' });
  const again = h('button', { onclick: () => load() }, icon('restart', 16), 'Check again');

  async function clear(button) {
    button.disabled = true;
    try {
      const { freed } = await api('/doctor/clear', { method: 'POST' });
      toast(`Cleared ${(freed / 1024 ** 3).toFixed(1)} GB of build copies. The next build makes a fresh one.`);
      load();
    } catch (e) {
      toast(e.message);
      button.disabled = false;
    }
  }

  function row(check) {
    const command = check.fix?.command;
    return h(
      'div',
      { class: `check ${check.status}` },
      h('span', { class: 'check-mark', 'aria-hidden': 'true' }, CHECK_MARK[check.status]),
      h(
        'div',
        { class: 'check-body' },
        h(
          'div',
          { class: 'check-title' },
          check.title,
          h('span', { class: 'sr-only' }, ` (${{ ok: 'ready', warn: 'needs a look', fail: 'needs fixing', skip: 'not needed' }[check.status]})`),
        ),
        h('div', { class: 'sub' }, check.detail),
        check.fix && check.status !== 'ok' && check.status !== 'skip'
          ? h(
              'div',
              { class: 'check-fix' },
              h('p', {}, check.fix.text),
              check.fix.privacy ? privacyActions() : null,
              command ? commandRow(command) : null,
              check.fix.link ? h('a', { href: check.fix.link, target: '_blank', rel: 'noopener' }, 'How to install ↗') : null,
            )
          : null,
        check.id === 'disk'
          ? h('div', { class: 'actions-row tight' }, h('button', { onclick: (e) => clear(e.currentTarget) }, 'Clear Kiln’s build copies'))
          : null,
      ),
    );
  }

  async function load() {
    again.disabled = true;
    fill(summary, `Checking this ${machine()}… This takes a few seconds.`);
    summary.className = 'note';
    try {
      const { checks } = await api('/doctor');
      const failing = checks.filter((c) => c.status === 'fail').length;
      const warning = checks.filter((c) => c.status === 'warn').length;
      summary.className = `note ${failing ? 'bad' : warning ? 'warn' : 'good'}`;
      fill(
        summary,
        failing
          ? `${failing} ${failing === 1 ? 'thing needs' : 'things need'} fixing before every build can run.`
          : warning
            ? 'Ready to build, with something worth a look.'
            : `This ${machine()} is ready to build.`,
      );
      fill(list, checks.map(row));
    } catch (e) {
      summary.className = 'note bad';
      fill(summary, e.message);
    } finally {
      again.disabled = false;
    }
  }

  fill(
    view,
    h('div', { class: 'header' }, h('div', {}, h('h1', {}, checkTitle()), h('p', { class: 'lede' }, `What builds on this ${machine()} need, and how to fix anything missing.`)), again),
    summary,
    list,
  );
  load();
  return view;
}

// ---- Lending and borrowing a Mac -----------------------------------------

/** Runs [work] with the button disabled and busy, and returns what went wrong, if anything. */
async function withButton(button, busyLabel, work) {
  const label = [...button.childNodes];
  button.disabled = true;
  fill(button, busyLabel);
  try {
    await work();
    return '';
  } catch (e) {
    return e.message;
  } finally {
    button.disabled = false;
    fill(button, label);
  }
}

function bullets(title, items) {
  return h('div', {}, h('h3', {}, title), h('ul', {}, items.map((item) => h('li', {}, item))));
}

function macFacts(facts) {
  const rows = [
    ['Name', facts.name],
    ['macOS', facts.macos ?? 'Unknown'],
    ['Xcode', facts.xcode ?? 'Not installed'],
    ['Flutter', facts.flutter ?? 'Not installed'],
  ];
  return h('dl', { class: 'mac-facts' }, rows.map(([term, value]) => h('div', {}, h('dt', {}, term), h('dd', {}, value))));
}

function lendView() {
  document.title = 'Lend this Mac · Kiln';
  const view = h('section', { class: 'apps pairing' });
  const step = h('div', { class: 'pair-step' });
  const list = h('ul', { class: 'app-list', 'aria-label': 'People who can use this Mac' });

  function showOff() {
    const error = h('p', { class: 'pair-error', role: 'alert' });
    const again = h('button', { type: 'button' }, 'I’ve turned it on');
    again.addEventListener('click', async () => {
      error.textContent = await withButton(again, 'Checking…', async () => {
        if (!(await load())) throw new Error('Remote Login still looks off on this Mac.');
      });
    });
    fill(
      step,
      h('h2', {}, 'Turn on Remote Login first'),
      h('p', {}, 'Kiln connects through macOS’s own Remote Login, and it’s off on this Mac. In System Settings, open General, then Sharing, and turn on Remote Login for your user only.'),
      h('div', { class: 'pair-actions' }, h('button', { type: 'button', class: 'primary', onclick: () => api('/lend/settings', { method: 'POST' }).catch((e) => toast(e.message)) }, 'Open Sharing settings'), again),
      error,
    );
  }

  function showForm() {
    const name = h('input', { id: 'lend-name', autocomplete: 'off', maxlength: 60, placeholder: 'Daniel' });
    const error = h('p', { class: 'pair-error', role: 'alert' });
    const make = h('button', { class: 'primary', type: 'submit' }, 'Make an invite code');
    fill(
      step,
      h('h2', {}, 'Invite someone you trust'),
      h(
        'form',
        {
          onsubmit: async (e) => {
            e.preventDefault();
            if (!name.value.trim()) return name.focus();
            error.textContent = await withButton(make, 'Testing the code…', async () => {
              const { code, person } = await api('/lend', { method: 'POST', body: { name: name.value } });
              showCode(code, person);
              load(false);
            });
          },
        },
        h('label', { for: 'lend-name' }, 'Their name'),
        name,
        h('div', { class: 'pair-columns' }, bullets('They will be able to', ['See this Mac’s name, and its macOS, Xcode and Flutter versions', 'Build their apps here, in a later version of Kiln']), bullets('They can’t', ['Open a terminal on this Mac', 'Copy files to or from it', 'Control the screen'])),
        make,
        error,
      ),
    );
  }

  function showCode(code, person) {
    const field = h('textarea', { id: 'lend-code', class: 'mono', readonly: true, rows: 6, onfocus: (e) => e.target.select() });
    field.value = code;
    fill(
      step,
      h('h2', {}, h('label', { for: 'lend-code' }, `Send this code to ${person.name}`)),
      field,
      h('p', { class: 'sub' }, 'It works once and runs out in an hour. Send it privately: anyone who has it can pair with this Mac.'),
      h(
        'div',
        { class: 'pair-actions' },
        h('button', { type: 'button', class: 'primary', onclick: () => navigator.clipboard.writeText(code).then(() => toast(`Copied. Send it to ${person.name}.`), () => field.select()) }, icon('copy', 16), 'Copy code'),
        h('button', { type: 'button', onclick: showForm }, 'Done'),
      ),
    );
    field.focus();
    field.scrollTop = 0;
  }

  async function load(steps = true) {
    try {
      const { people, remoteLogin } = await api('/lend');
      if (steps) (remoteLogin ? showForm : showOff)();
      fill(
        list,
        people.length ? null : h('li', { class: 'empty-row' }, 'Nobody can use this Mac.'),
        people.map((person) =>
          h(
            'li',
            { class: 'app-item' },
            h('div', {}, h('div', { class: 'app-name' }, person.name), h('div', { class: 'sub' }, person.pairedAt ? `Paired ${ago(person.pairedAt)}` : `Code made ${ago(person.createdAt)}, not used yet`)),
            h(
              'button',
              {
                type: 'button',
                class: 'danger',
                'aria-label': `${person.pairedAt ? 'Remove' : 'Cancel the code for'} ${person.name}`,
                onclick: async () => {
                  if (!confirm(person.pairedAt ? `Remove ${person.name}? They can’t use this Mac any more.` : `Cancel the code for ${person.name}? It stops working.`)) return;
                  try {
                    await api(`/lend/${person.id}`, { method: 'DELETE' });
                    load();
                  } catch (e) {
                    toast(e.message);
                  }
                },
              },
              person.pairedAt ? 'Remove' : 'Cancel code',
            ),
          ),
        ),
      );
      return remoteLogin;
    } catch (e) {
      fill(list, h('li', { class: 'note bad', role: 'alert' }, e.message));
      return false;
    }
  }

  fill(
    view,
    h('div', { class: 'header' }, h('div', {}, h('h1', {}, 'Lend this Mac'), h('p', { class: 'lede' }, 'Pair with someone you trust, so they can build their iPhone app here. This version only makes the connection; building comes in a later one.'))),
    step,
    h('h2', {}, 'Who can use this Mac'),
    list,
  );
  load();
  return view;
}

function borrowView() {
  document.title = 'Borrow a Mac · Kiln';
  const view = h('section', { class: 'apps pairing' });
  const step = h('div', { class: 'pair-step' });
  const list = h('ul', { class: 'app-list', 'aria-label': 'Borrowed Macs' });

  function showPaste() {
    const code = h('textarea', { id: 'borrow-code', class: 'mono', rows: 6, spellcheck: 'false', autocomplete: 'off', placeholder: 'kiln1:' });
    const error = h('p', { class: 'pair-error', role: 'alert' });
    const go = h('button', { class: 'primary', type: 'submit' }, 'Connect');
    fill(
      step,
      h(
        'form',
        {
          onsubmit: async (e) => {
            e.preventDefault();
            if (!code.value.trim()) return code.focus();
            error.textContent = await withButton(go, 'Finding the Mac…', async () => {
              const { facts } = await api('/borrow/look', { method: 'POST', body: { code: code.value } });
              showCheck(code.value, facts);
            });
          },
        },
        h('h2', {}, h('label', { for: 'borrow-code' }, 'Paste their invite code')),
        code,
        h('p', { class: 'sub' }, 'No code yet? Ask someone you trust who has a Mac with Xcode. They install Kiln, open Lend this Mac and send you the code.'),
        go,
        error,
      ),
    );
  }

  function showCheck(code, facts) {
    const error = h('p', { class: 'pair-error', role: 'alert' });
    const use = h('button', { type: 'button', class: 'primary' }, 'Use this Mac');
    use.addEventListener('click', async () => {
      error.textContent = await withButton(use, 'Connecting…', async () => {
        const mac = await api('/borrow', { method: 'POST', body: { code } });
        toast(`Connected to ${mac.name}.`);
        showPaste();
        load();
      });
    });
    const title = h('h2', { tabindex: '-1' }, `Is this ${facts.name}?`);
    fill(
      step,
      title,
      h('p', {}, 'Check with its owner before you say yes.'),
      macFacts(facts),
      h('p', { class: 'pair-trust' }, 'Whoever controls a Mac could change the app it builds. Only borrow from someone you trust.'),
      h('div', { class: 'pair-actions' }, use, h('button', { type: 'button', onclick: showPaste }, 'It isn’t theirs')),
      error,
    );
    title.focus();
  }

  async function load() {
    try {
      const macs = await api('/borrow');
      fill(
        list,
        macs.length ? null : h('li', { class: 'empty-row' }, 'No borrowed Macs yet.'),
        macs.map((mac) => {
          const check = h('button', { type: 'button', 'aria-label': `Check connection to ${mac.name}` }, 'Check connection');
          check.addEventListener('click', async () => {
            const problem = await withButton(check, 'Checking…', () => api(`/borrow/${mac.id}/check`, { method: 'POST' }));
            toast(problem || `${mac.name} is answering.`);
            if (!problem) load();
          });
          return h(
            'li',
            { class: 'app-item' },
            h('div', {}, h('div', { class: 'app-name' }, mac.name), h('div', { class: 'sub' }, mac.checkedAt ? `Last answered ${ago(mac.checkedAt)}` : 'Not checked yet'), mac.facts ? macFacts(mac.facts) : null),
            h(
              'div',
              { class: 'pair-actions' },
              check,
              h(
                'button',
                {
                  type: 'button',
                  class: 'danger',
                  'aria-label': `Stop borrowing ${mac.name}`,
                  onclick: async () => {
                    if (!confirm(`Stop borrowing ${mac.name}? To use it again you need a new code.`)) return;
                    try {
                      const { told } = await api(`/borrow/${mac.id}`, { method: 'DELETE' });
                      toast(told ? `You’re no longer using ${mac.name}.` : `${mac.name} didn’t answer, so ask its owner to remove you there too.`);
                      load();
                    } catch (e) {
                      toast(e.message);
                    }
                  },
                },
                'Stop borrowing',
              ),
            ),
          );
        }),
      );
    } catch (e) {
      fill(list, h('li', { class: 'note bad', role: 'alert' }, e.message));
    }
  }

  fill(
    view,
    h('div', { class: 'header' }, h('div', {}, h('h1', {}, 'Borrow a Mac'), h('p', { class: 'lede' }, 'Only a Mac can build iPhone apps. Pair with one that belongs to someone you trust. This version only makes the connection; sending builds to it comes in a later one.'))),
    step,
    h('h2', {}, 'Macs you can use'),
    list,
  );
  showPaste();
  load();
  return view;
}

// ---- Connected apps ------------------------------------------------------

function appsView() {
  document.title = 'Connected apps · Kiln';
  const view = h('section', { class: 'apps' });
  const created = h('div', { class: 'app-created', hidden: true });
  const list = h('ul', { class: 'app-list', 'aria-label': 'Connected apps' });
  const name = h('input', { id: 'app-name', placeholder: 'Vox', autocomplete: 'off', maxlength: 60 });
  const connect = h('button', { class: 'primary', type: 'submit' }, icon('link', 16), 'Connect');

  function showToken(app, token) {
    const field = h('input', { class: 'mono', readonly: true, value: token, 'aria-label': `Token for ${app.name}`, onfocus: (e) => e.target.select() });
    fill(
      created,
      h('h2', {}, `Connect ${app.name}`),
      h('p', {}, `Paste this token into ${app.name}. Kiln shows it only once; if you lose it, remove ${app.name} and connect it again.`),
      h(
        'div',
        { class: 'command' },
        field,
        h(
          'button',
          {
            type: 'button',
            onclick: async () => {
              await navigator.clipboard.writeText(token);
              toast(`Copied. Paste it into ${app.name}.`);
            },
          },
          icon('copy', 16),
          'Copy',
        ),
      ),
      h('p', { class: 'sub' }, `${app.name} reaches Kiln at `, h('code', {}, location.origin), '.'),
      h('button', { type: 'button', onclick: () => ((created.hidden = true), fill(created)) }, 'Done'),
    );
    created.hidden = false;
    field.focus();
  }

  async function load() {
    try {
      const apps = await api('/apps');
      if (!apps.length) return fill(list, h('li', { class: 'empty-row' }, 'No apps connected yet.'));
      fill(
        list,
        apps.map((app) =>
          h(
            'li',
            { class: 'app-item' },
            h(
              'div',
              {},
              h('div', { class: 'app-name' }, app.name),
              h('div', { class: 'sub' }, `Connected ${ago(app.createdAt)} · ${app.lastUsedAt ? `last used ${ago(app.lastUsedAt)}` : 'not used yet'}`),
            ),
            h(
              'button',
              {
                type: 'button',
                class: 'danger',
                onclick: async () => {
                  if (!confirm(`Remove ${app.name}? It stops seeing your builds and can't start or cancel them.`)) return;
                  try {
                    await api(`/apps/${app.id}`, { method: 'DELETE' });
                    toast(`${app.name} is no longer connected.`);
                    load();
                  } catch (e) {
                    toast(e.message);
                  }
                },
              },
              'Remove',
            ),
          ),
        ),
      );
    } catch (e) {
      fill(list, h('li', { class: 'note bad', role: 'alert' }, e.message));
    }
  }

  fill(
    view,
    h('div', { class: 'header' }, h('div', {}, h('h1', {}, 'Connected apps'), h('p', { class: 'lede' }, `Apps on this ${machine()}, such as Vox, can follow your builds, start a workflow and cancel a run. They never see logs, files, secrets or your project folders.`))),
    h(
      'form',
      {
        class: 'form-row',
        onsubmit: async (e) => {
          e.preventDefault();
          const value = name.value.trim();
          if (!value) return name.focus();
          connect.disabled = true;
          try {
            const { app, token } = await api('/apps', { method: 'POST', body: { name: value } });
            name.value = '';
            showToken(app, token);
            load();
          } catch (err) {
            toast(err.message);
          } finally {
            connect.disabled = false;
          }
        },
      },
      h('label', { class: 'sr-only', for: 'app-name' }, 'App name'),
      name,
      connect,
    ),
    created,
    h('h2', {}, 'Connected'),
    list,
  );
  load();
  return view;
}

let current;
async function route(quiet = false) {
  const hash = location.hash || '#/';
  if (!quiet) {
    closeMenu();
    setDrawer(false, { focus: false });
    document.title = 'Kiln';
    runStream?.close();
    runStream = undefined;
  }
  if (quiet && /^#\/p\/\d+\/(new|w\/[^/]+\/edit)/.test(hash)) return;
  let view;
  try {
    const project = hash.match(/^#\/p\/(\d+)(?:\/(\w+)(?:\/([^/]+)(?:\/(edit))?)?)?$/);
    const run = hash.match(/^#\/run\/(\d+)$/);
    if (hash === '#/add') view = addProjectView();
    else if (hash === '#/doctor') view = doctorView();
    else if (hash === '#/apps') view = appsView();
    else if (hash === '#/mac') view = state.onMac === false ? borrowView() : lendView();
    else if (project) {
      navProjectId = Number(project[1]);
      view = await projectView(Number(project[1]), project[2], project[3] && decodeURIComponent(project[3]), project[4]);
    } else if (run) {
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
  fill(main, view);
  if (!/^#\/p\/\d+/.test(hash)) currentProject = undefined;
  renderNav();
  renderTopActions();
  if (!quiet) main.focus({ preventScroll: true });
}

const DISMISSED_UPDATE = 'kiln.dismissedUpdate';

function remembered(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function remember(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Private window: the notice just comes back next time.
  }
}

async function showUpdate() {
  const box = document.getElementById('update');
  let info;
  try {
    info = await api('/version');
  } catch {
    return;
  }
  if (!info.updateAvailable || remembered(DISMISSED_UPDATE) === info.latest) {
    box.hidden = true;
    return;
  }
  fill(
    box,
    h(
      'section',
      { class: 'update', 'aria-label': 'Update available' },
      h('p', { class: 'update-title' }, `Kiln ${info.latest} is out`),
      h('p', { class: 'update-note' }, `You have ${info.current}. To update, run this in Terminal:`),
      h('code', {}, info.command),
      h(
        'div',
        { class: 'update-actions' },
        h(
          'button',
          {
            type: 'button',
            onclick: async () => {
              await navigator.clipboard.writeText(info.command);
              toast('Copied. Paste it into Terminal.');
            },
          },
          'Copy',
        ),
        h(
          'button',
          {
            type: 'button',
            class: 'quiet',
            onclick: () => {
              remember(DISMISSED_UPDATE, info.latest);
              box.hidden = true;
            },
          },
          'Not now',
        ),
      ),
    ),
  );
  box.hidden = false;
}

window.addEventListener('hashchange', () => route());

(async () => {
  try {
    await loadState();
  } catch (e) {
    fill(main, h('div', { class: 'note bad', role: 'alert' }, e.message));
    return;
  }
  await route();
  showUpdate();
  setInterval(showUpdate, 6 * 60 * 60 * 1000);
  const events = new EventSource('/api/events');
  events.addEventListener('run', scheduleRefresh);
})();
