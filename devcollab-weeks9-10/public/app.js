'use strict';
const $ = s => document.querySelector(s);
let projects = [];
let projectView = 'mine';
let projectListRequest = 0;
let currentProject = null;
let currentFile = null;
let editorSession = null;

let monacoEditor = null;
let monacoLoading = null;
let monacoSyncing = false;

function setupMonaco() {
  if (monacoLoading) return monacoLoading;

  monacoLoading = new Promise((resolve, reject) => {
    if (typeof require !== 'function') {
      reject(new Error('Monaco loader unavailable'));
      return;
    }

    require.config({
      paths: {
        vs: 'https://cdnjs.cloudflare.com/ajax/libs/monaco-editor/0.52.2/min/vs'
      }
    });

    require(['vs/editor/editor.main'], () => {
      try {
        const container = $('#monacoContainer');

        monacoEditor = monaco.editor.create(container, {
          value: '',
          language: 'javascript',
          theme: 'vs-dark',
          automaticLayout: true,
          fontSize: 14,
          lineNumbers: 'on',
          minimap: { enabled: false },
          scrollBeyondLastLine: false,
          tabSize: 2,
          wordWrap: 'on',
          readOnly: true,
          padding: { top: 12 }
        });

        monacoEditor.onDidChangeModelContent(() => {
          if (monacoSyncing) return;
          if (!editorSession?.draft || !currentFile) return;

          const value = monacoEditor.getValue();

          editorSession.draft[currentFile] = value;
          $('#codeContent').value = value;
        });

        container.hidden = false;
        $('#codeContent').style.display = 'none';

        syncMonaco();

        console.log('Monaco Editor ready');
        resolve();
      } catch (error) {
        reject(error);
      }
    }, reject);
  }).catch(error => {
    console.warn('Monaco unavailable:', error);
    $('#monacoContainer').hidden = true;
    $('#codeContent').style.display = '';
    monacoLoading = null;
  });

  return monacoLoading;
}

function syncMonaco() {
  if (typeof liveCollab !== 'undefined' && liveCollab) {
    return;
  }

  if (!monacoEditor) return;

  const disabled =
    !editorSession?.draft || editorSession.saving || Boolean(editorSession.readOnly);

  const languages = {
    app: 'javascript',
    css: 'css',
    html: 'html'
  };

  monacoSyncing = true;

  try {
    const value = editorSession?.draft && currentFile
      ? editorSession.draft[currentFile]
      : '';

    if (monacoEditor.getValue() !== value) {
      monacoEditor.setValue(value);
    }

    monaco.editor.setModelLanguage(
      monacoEditor.getModel(),
      languages[currentFile] || 'javascript'
    );

    monacoEditor.updateOptions({
      readOnly: disabled
    });

    $('#codeContent').value = value;

    monacoEditor.layout();
  } finally {
    monacoSyncing = false;
  }
}



const fileLabels = { app: 'App.js', css: 'styles.css', html: 'index.html' };
const fileKeys = Object.keys(fileLabels);
const defaultFiles = {
    app: `function App() {\n  return (\n    <main>\n      <h1>Welcome to DevCollab</h1>\n      <p>Build together in real time.</p>\n    </main>\n  );\n}`,
    css: `body {\n  font-family: system-ui, sans-serif;\n  margin: 0;\n  background: #f8fafc;\n}\nh1 { color: #563cf4; }`,
    html: `<!doctype html>\n<html lang="en">\n  <head><title>DevCollab</title></head>\n  <body><main id="app"></main></body>\n</html>`
};

async function api(url, options = {}) {
  let response;

  try {
    response = await fetch(url, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        ...(options.headers || {})
      }
    });
  } catch {
    throw new Error('Cannot connect to server. Please try again.');
  }

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    if (response.status === 401 &&
        !url.startsWith('/api/auth/')) {
      showAuth();
      throw new Error('Session expired. Please log in again.');
    }

    const messages = {
      429: 'Too many requests. Please wait a moment and try again.',
      503: 'The server is busy or temporarily unavailable. Please try again shortly.',
      400: 'Invalid request.',
      401: 'Invalid username or password.',
      403: 'Access denied. You do not have permission.',
      404: 'Not found. The requested resource does not exist.',
      409: 'Conflict. This user or resource already exists.',
      500: 'Server error. Please try again later.'
    };

    const error = new Error(
      data.error || messages[response.status] || 'Request failed.'
    );
    error.status = response.status;
    error.data = data;
    throw error;
  }

  return data;
}

let currentUser = null;
let authMode = 'login';

// Guest mode: browse public projects read-only, without an account.
// The guest is represented by a user object with id null.
const GUEST_KEY = 'devcollabGuest';
const GUEST_ONLY_TABS = ['preview', 'console'];

function isGuest() {
  return Boolean(currentUser?.guest);
}

function defaultPageDescription() {
  return isGuest()
    ? 'Browsing public projects as a guest. Sign in to edit code and collaborate.'
    : 'Manage your code projects and collaborate with classmates.';
}

function applyRoleUI() {
  const guest = isGuest();
  document.body.classList.toggle('guest-mode', guest);
  $('#currentUsername').textContent = currentUser?.username || '';
  $('#logoutButton').textContent = guest ? 'Sign in / Register' : 'Logout';
  $('#pageEyebrow').textContent = guest ? 'GUEST MODE · READ-ONLY' : 'YOUR WORKSPACE';
  $('#pageTitle').textContent = guest ? 'Public projects' : 'My Projects';
  $('#pageDescription').textContent = defaultPageDescription();
}

function enterGuestMode() {
  sessionStorage.setItem(GUEST_KEY, '1');
  showWorkspace({ id: null, username: 'Guest', guest: true });
}

function showAuth() {
  stopMeeting();
  stopChat();
  sessionStorage.removeItem(GUEST_KEY);
  currentUser = null;
  document.body.classList.remove('guest-mode');
  $('#appShell').classList.add('hidden');
  $('#authScreen').classList.remove('hidden');
}

function showWorkspace(user) {
  currentUser = user;
  projectView = 'mine';
  hideActivity();
  $('#navProjects').classList.add('active');
  $('#navShared').classList.remove('active');
  applyRoleUI();
  $('#dashboard').classList.remove('hidden');
  $('#authScreen').classList.add('hidden');
  $('#appShell').classList.remove('hidden');
  refresh();
  openProjectFromHash();
}

$('#switchAuth').addEventListener('click', () => {
  authMode = authMode === 'login' ? 'register' : 'login';
  const registering = authMode === 'register';
  $('#authTitle').textContent = registering ? 'Register' : 'Login';
  $('#authSubmit').textContent = registering ? 'Register' : 'Login';
  $('#switchAuth').textContent = registering
    ? 'Already have an account? Login'
    : "Don't have an account? Register";
  $('#authError').textContent = '';
});

$('#authForm').addEventListener('submit', async event => {
  event.preventDefault();
  const username = $('#authUsername').value.trim();
  const password = $('#authPassword').value;
  const button = $('#authSubmit');
  button.disabled = true;
  $('#authError').textContent = '';
  try {
    if (authMode === 'register') {
      await api('/api/auth/register', {
        method: 'POST',
        body: JSON.stringify({ username, password })
      });
    }
    const login = await api('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password })
    });
    $('#authPassword').value = '';
    if (login.twoFactorRequired) {
      showCodeStep(login);
      return;
    }
    await finishLogin();
  } catch (error) {
    $('#authError').textContent = error.message;
  } finally {
    button.disabled = false;
  }
});

async function finishLogin() {
  const result = await api('/api/me');
  sessionStorage.removeItem(GUEST_KEY);
  showWorkspace(result.user);
}

// ---------------------------------------------------- two-factor login step
let loginChallenge = null;

function showCodeStep(login) {
  loginChallenge = login.challenge;
  $('#codeHelp').textContent = `We emailed a 6-digit code to ${login.email}. Enter it to finish signing in.`;
  $('#codeError').textContent = '';
  $('#codeInput').value = '';
  $('#authTitle').textContent = 'Verify it’s you';
  $('#authForm').hidden = true;
  $('#switchAuth').hidden = true;
  $('#codeForm').hidden = false;
  $('#codeInput').focus();
}

function hideCodeStep() {
  loginChallenge = null;
  $('#codeForm').hidden = true;
  $('#authTitle').textContent = authMode === 'register' ? 'Register' : 'Login';
  $('#authForm').hidden = false;
  $('#switchAuth').hidden = false;
}

$('#codeForm').addEventListener('submit', async event => {
  event.preventDefault();
  const button = $('#codeSubmit');
  button.disabled = true;
  $('#codeError').textContent = '';
  try {
    await api('/api/auth/2fa/verify', {
      method: 'POST',
      body: JSON.stringify({ challenge: loginChallenge, code: $('#codeInput').value })
    });
    hideCodeStep();
    await finishLogin();
  } catch (error) {
    if (error.data?.attemptsLeft) {
      $('#codeError').textContent = `Wrong code. ${error.data.attemptsLeft} attempt(s) left.`;
    } else if (error.status === 401) {
      hideCodeStep();
      $('#authError').textContent = error.message;
    } else {
      $('#codeError').textContent = error.message;
    }
  } finally {
    button.disabled = false;
  }
});

$('#codeResend').addEventListener('click', async () => {
  $('#codeError').textContent = '';
  try {
    const result = await api('/api/auth/2fa/resend', {
      method: 'POST',
      body: JSON.stringify({ challenge: loginChallenge })
    });
    $('#codeError').textContent = `A new code was sent to ${result.email}.`;
  } catch (error) {
    if (error.status === 401) {
      hideCodeStep();
      $('#authError').textContent = error.message;
    } else {
      $('#codeError').textContent = error.message;
    }
  }
});

$('#codeCancel').addEventListener('click', hideCodeStep);

// ------------------------------------------------- account security dialog
let account = null;

function renderAccount() {
  if (!account) return;
  $('#accountSummary').textContent = account.emailVerified
    ? `Email: ${account.email}`
    : 'No confirmed email address yet.';
  const on = account.twoFactorEnabled;
  $('#twoFactorHelp').textContent = on
    ? 'On. Each login asks for a code sent to your email.'
    : account.emailVerified
      ? 'Off. Turn it on to require a code from your email at each login.'
      : 'Confirm an email address first, then you can turn it on.';
  $('#twoFactorToggle').textContent = on ? 'Turn off two-factor' : 'Turn on two-factor';
  $('#twoFactorToggle').disabled = !on && !account.emailVerified;
  $('#emailForm button').disabled = !account.emailAvailable;
  if (!account.emailAvailable) accountMessage('Email sending is not configured on this server.', true);
}

function accountMessage(text, isError = false) {
  $('#accountMessage').textContent = text;
  $('#accountMessage').classList.toggle('error', isError);
}

$('#accountButton').addEventListener('click', async () => {
  accountMessage('');
  $('#emailCodeForm').hidden = true;
  $('#accountDialog').showModal();
  try {
    account = (await api('/api/account')).account;
    renderAccount();
  } catch (error) {
    accountMessage(error.message, true);
  }
});

$('#closeAccount').addEventListener('click', () => $('#accountDialog').close());

$('#emailForm').addEventListener('submit', async event => {
  event.preventDefault();
  accountMessage('');
  try {
    const result = await api('/api/account/email', {
      method: 'POST',
      body: JSON.stringify({ email: $('#emailInput').value, password: $('#emailPassword').value })
    });
    $('#emailPassword').value = '';
    $('#emailCodeTarget').textContent = result.email;
    $('#emailCode').value = '';
    $('#emailCodeForm').hidden = false;
    $('#emailCode').focus();
    accountMessage('Code sent. Check your inbox (and spam folder).');
  } catch (error) {
    accountMessage(error.message, true);
  }
});

$('#emailCodeForm').addEventListener('submit', async event => {
  event.preventDefault();
  try {
    account = (await api('/api/account/email/verify', {
      method: 'POST',
      body: JSON.stringify({ code: $('#emailCode').value })
    })).account;
    $('#emailCodeForm').hidden = true;
    $('#emailInput').value = '';
    renderAccount();
    accountMessage('Email confirmed.');
  } catch (error) {
    accountMessage(error.message, true);
  }
});

$('#twoFactorForm').addEventListener('submit', async event => {
  event.preventDefault();
  try {
    account = (await api('/api/account/2fa', {
      method: 'POST',
      body: JSON.stringify({ enabled: !account.twoFactorEnabled, password: $('#twoFactorPassword').value })
    })).account;
    $('#twoFactorPassword').value = '';
    renderAccount();
    accountMessage(account.twoFactorEnabled ? 'Two-factor authentication is on.' : 'Two-factor authentication is off.');
  } catch (error) {
    accountMessage(error.message, true);
  }
});

$('#guestButton').addEventListener('click', () => {
  $('#authError').textContent = '';
  enterGuestMode();
});

$('#logoutButton').addEventListener('click', async () => {
  if (!canLeaveEditor()) return;

  if (isGuest()) {
    editorSession = null;
    closeProject();
    showAuth();
    return;
  }

  try {
    await api('/api/auth/logout', { method: 'POST' });
    editorSession = null;
    closeProject();
    showAuth();
  } catch (error) {
    setStatus(error.message);
  }
});

async function initializeAuth() {
  try {
    const response = await fetch('/api/me');
    if (!response.ok) throw Error('Not logged in');
    const result = await response.json();
    sessionStorage.removeItem(GUEST_KEY);
    showWorkspace(result.user);
  } catch {
    if (sessionStorage.getItem(GUEST_KEY)) enterGuestMode();
    else showAuth();
  }
}
function el(tag, className, text) { const node = document.createElement(tag); if (className) node.className = className; if (text !== undefined) node.textContent = text; return node; }
function setStatus(message) { $('#status').textContent = message || ''; }
const PROJECT_PAGE_SIZE = 50;
let projectsNextOffset = null;

// The server filters and paginates: only projects the user may see are
// returned, one page at a time.
function projectListUrl(offset) {
  const params = new URLSearchParams({
    scope: isGuest() ? 'public' : projectView === 'shared' ? 'shared' : 'mine',
    limit: String(PROJECT_PAGE_SIZE),
    offset: String(offset)
  });
  const term = $('#search').value.trim();
  const visibility = $('#visibilityFilter').value;
  if (term) params.set('q', term.slice(0, 60));
  if (visibility !== 'all') params.set('visibility', visibility);
  return '/api/projects?' + params;
}

async function refresh(append = false) {
  const request = ++projectListRequest;
  const user = currentUser;
  const grid = $('#projectGrid');
  setStatus('');
  if (!append) grid.replaceChildren(el('p', 'muted', 'Loading projects…'));
  try {
    const result = await api(projectListUrl(append ? projectsNextOffset || 0 : 0));
    if (request !== projectListRequest || user !== currentUser) return;
    projects = append ? projects.concat(result.projects) : result.projects;
    projectsNextOffset = result.nextOffset ?? null;
    renderProjects();
  } catch (error) {
    if (request !== projectListRequest || user !== currentUser) return;
    if (!append) grid.replaceChildren();
    setStatus(`Could not load projects: ${error.message}`);
  }
}

let searchTimer = null;
function scheduleRefresh() {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => refresh(), 250);
}

function isSharedProject(project, userId) {
  if (project.role) return project.role !== 'owner';
  return project.ownerId !== userId && Array.isArray(project.members) &&
    project.members.some(member => (member?.userId ?? member) === userId);
}

function renderProjects() {
  if (!currentUser) return;

  const userId = currentUser.id;
  const ownProjects = projectView === 'mine';
  const term = $('#search').value.trim().toLowerCase();
  const visibility = $('#visibilityFilter').value;
  const available = isGuest()
    ? projects.filter(project => project.visibility === 'public')
    : projects.filter(project =>
      ownProjects ? project.ownerId === userId : isSharedProject(project, userId)
    );
  const visible = available.filter(project =>
    (visibility === 'all' || project.visibility === visibility) &&
    `${project.name} ${project.description || ''}`.toLowerCase().includes(term)
  );

  const grid = $('#projectGrid');
  grid.replaceChildren();
  if (!visible.length) {
    const empty = el('div', 'empty');
    if (available.length) {
      empty.append(el('strong', '', 'No matching projects'), el('p', '', 'Change the search or visibility filter.'));
    } else if (isGuest()) {
      empty.append(el('strong', '', 'No public projects yet'),
        el('p', '', 'Sign in to create your own project.'));
    } else if (ownProjects) {
      // The list is paginated per view, so offer the shared view directly.
      const shared = el('button', 'ghost', 'Open Shared with me');
      shared.type = 'button';
      shared.addEventListener('click', () => selectProjectView('shared'));
      empty.append(el('strong', '', 'No projects of your own'),
        el('p', '', 'Create a project to get started.'), shared);
    } else {
      empty.append(el('strong', '', 'No shared projects yet'),
        el('p', '', 'Ask a project owner to add your username in Members.'));
    }
    grid.append(empty);
    return;
  }

    for (const p of visible) {
      const card = el('article', 'card');
      const title = el('h2', '', p.name);
      if (p.role && p.role !== 'owner') title.append(el('span', 'role-badge' + (p.permissions?.canEdit ? '' : ' readonly'), p.role));
      card.append(el('span', 'folder-icon', '▣'), title, el('p', '', p.description || 'No description yet'));
      const foot = el('div', 'card-foot'), actions = el('div', 'card-actions');
      const open = el('button', 'ghost', p.permissions?.canEdit ? 'Open' : 'View');
      open.type = 'button';
      open.addEventListener('click', () => openProject(p));
      actions.append(open);
      // Only offered to the owner; the server refuses everyone else anyway.
      if (!isGuest() && p.permissions?.canDelete) {
        const del = el('button', 'ghost danger', 'Delete');
        del.type = 'button';
        del.addEventListener('click', async () => { if (!confirm(`Delete "${p.name}"?`)) return; try { await api(`/api/projects/${encodeURIComponent(p.id)}`, { method: 'DELETE' }); await refresh(); } catch (e) { setStatus(e.message); } });
        actions.append(del);
      }
      foot.append(el('span', 'card-meta', `${p.visibility} · ${p.language || 'JavaScript'}`), actions);
      card.append(foot);
      grid.append(card);
    }
    if (projectsNextOffset !== null) {
      const more = el('button', 'outline load-more', 'Load more projects');
      more.type = 'button';
      more.addEventListener('click', () => { more.disabled = true; refresh(true); });
      grid.append(more);
    }
}

// ---------- Project permissions in the UI ----------
// The server enforces every rule below; the UI only hides what would be refused.

function projectPermissions() {
  return currentProject?.permissions || {};
}

function canEditProject() {
  return !isGuest() && Boolean(projectPermissions().canEdit);
}

function isProjectMember() {
  return !isGuest() && Boolean(projectPermissions().canChat);
}

function applyProjectAccessUI() {
  const open = Boolean(currentProject);
  document.body.classList.toggle('project-readonly', open && !canEditProject());
  document.body.classList.toggle('project-nonmember', open && !isProjectMember());
}

// Shareable links: #project=<id>. Opening one still goes through the API,
// which answers 404 to anyone without access.
function projectIdFromHash() {
  const match = location.hash.match(/^#project=(.+)$/);
  if (!match) return null;
  try { return decodeURIComponent(match[1]); } catch { return null; }
}

function setProjectHash(projectId) {
  const target = projectId ? '#project=' + encodeURIComponent(projectId) : '';
  if (location.hash !== target) {
    history.replaceState(null, '', location.pathname + location.search + target);
  }
}

async function openProjectFromHash() {
  const id = projectIdFromHash();
  if (!id || !currentUser || currentProject?.id === id) return;
  try {
    const { project } = await api('/api/projects/' + encodeURIComponent(id));
    if (currentUser) openProject(project);
  } catch (error) {
    setProjectHash(null);
    setStatus(error.status === 404
      ? 'Project not found, or you do not have access to it.'
      : 'Could not open project: ' + error.message);
  }
}

window.addEventListener('hashchange', () => {
  if (projectIdFromHash()) openProjectFromHash();
});
function fileSnapshot(files) {
  return Object.fromEntries(fileKeys.map(key => [key, files[key] ?? defaultFiles[key]]));
}

function updateEditorControls() {
  const disabled = !editorSession?.draft || editorSession.saving;
  const readOnly = Boolean(editorSession?.readOnly);
  $('#saveCode').disabled = disabled || readOnly;
  $('#codeContent').disabled = disabled;
  $('#codeContent').readOnly = readOnly;
  syncMonaco();
  document.querySelectorAll('[data-file]').forEach(button => {
    button.disabled = disabled;
  });
}

function setEditorStatus(message) {
  $('#editorStatus').textContent = message;
}

async function openProject(project) {
  stopChat();
  currentProject = project;
  currentFile = null;
  setProjectHash(project.id);
  applyProjectAccessUI();
  const session = {
    url: `/api/projects/${encodeURIComponent(project.id)}/files`,
    saving: false,
    readOnly: !canEditProject()
  };
  editorSession = session;

  $('#dashboard').classList.add('hidden');
  $('#editorView').classList.remove('hidden');
  $('#newProject').classList.add('hidden');

  $('#pageTitle').textContent = 'Project room';
  $('#pageDescription').textContent = isGuest()
    ? 'Read-only view. Sign in to edit code, chat and collaborate.'
    : session.readOnly
      ? 'Read-only view. Ask the project owner for editor access to make changes.'
      : 'Edit and save your project files';
  $('#editorProjectName').textContent = project.name;
  if (session.readOnly) $('#editorProjectName').append(el('span', 'guest-badge', 'Read-only'));
  if (!isGuest() && project.role) $('#editorProjectName').append(el('span', 'role-badge', project.role));
  $('#codeContent').value = '';
  updateEditorControls();
  chooseTab(isProjectMember() ? 'chat' : 'preview');
  setEditorStatus('Loading files…');

  try {
    // Permissions may have changed since the list was loaded.
    const fresh = await api(`/api/projects/${encodeURIComponent(project.id)}`);
    if (editorSession !== session) return;
    if (fresh.project.permissions?.canEdit !== project.permissions?.canEdit ||
        fresh.project.role !== project.role) {
      editorSession = null;
      return openProject(fresh.project);
    }
    const data = await api(session.url);
    if (editorSession !== session) return;

    session.revision = data.revision;
    session.base = fileSnapshot(data.files);
    session.draft = { ...session.base };
    chooseFile('app');
    updateEditorControls();
    setEditorStatus('');
    // Guests and other non-members land on the preview; render it now that
    // the files are loaded. Members (including viewers) stay on chat.
    if (!isProjectMember()) chooseTab('preview');
  } catch (error) {
    if (editorSession !== session) return;
    if (error.status === 404) {
      // Access was removed or the project was deleted.
      editorSession = null;
      closeProject();
      setStatus('Project not found, or you no longer have access to it.');
      refresh();
      return;
    }
    setEditorStatus('Failed to load files: ' + error.message);
  }
}

function canLeaveEditor() {
  if (typeof liveCollab !== 'undefined' && liveCollab) {
    alert('Stop Live Editing before leaving the project.');
    return false;
  }

  if (editorSession?.saving) return false;
  const { base, draft } = editorSession || {};
  const hasUnsavedFiles = draft && fileKeys.some(key => draft[key] !== base[key]);
  return !hasUnsavedFiles || confirm('Leave this project and discard your unsaved edits?');
}

function closeProject() {
  if (!canLeaveEditor()) return false;
  setEditorFullscreen(false);
  stopMeeting();
  stopChat();

  currentProject = null;
  editorSession = null;
  currentFile = null;
  setProjectHash(null);
  applyProjectAccessUI();
  $('#dashboard').classList.remove('hidden');
  $('#editorView').classList.add('hidden');
  $('#newProject').classList.remove('hidden');
  $('#pageTitle').textContent = isGuest() ? 'Public projects' : 'Projects';
  $('#pageDescription').textContent = defaultPageDescription();
  return true;
}

function chooseFile(file) {
  if (typeof liveCollab !== 'undefined' && liveCollab) {
    return;
  }

  if (!editorSession?.draft) return;
  currentFile = file;

  document.querySelectorAll('[data-file]').forEach(button => {
    button.classList.toggle('active', button.dataset.file === file);
  });

  $('#fileLabel').textContent = fileLabels[file];
  $('#codeContent').value = editorSession.draft[file];
  syncMonaco();
  setupMonaco();
}

function mergeFiles(base, draft, shared) {
  const merged = { ...shared };
  const conflicts = [];

  for (const key of fileKeys) {
    if (draft[key] === base[key] || draft[key] === shared[key]) continue;

    merged[key] = draft[key];
    if (shared[key] !== base[key]) conflicts.push(key);
  }

  return { merged, conflicts };
}

function showFileConflicts(session, revision, shared, merged, conflicts) {
  const dialog = $('#fileConflictDialog');
  const form = $('#fileConflictForm');
  const entries = $('#fileConflictEntries');
  const submit = $('#saveResolution');
  const pending = new Set(conflicts);
  entries.replaceChildren();
  submit.disabled = true;

  for (const key of conflicts) {
    const fieldset = el('fieldset', 'file-conflict');
    const versions = el('div', 'file-conflict-versions');
    const sharedLabel = el('label', '', 'Shared version');
    const draftLabel = el('label', '', 'Your draft or merged code');
    const sharedCode = el('textarea');
    const draftCode = el('textarea');
    const useShared = el('button', 'outline', 'Use shared version');
    const useDraft = el('button', 'outline', 'Keep my draft');
    const status = el('span', 'file-conflict-status', 'Choose a version or edit your draft.');
    const actions = el('div', 'file-conflict-actions');

    sharedCode.readOnly = true;
    sharedCode.spellcheck = draftCode.spellcheck = false;
    draftCode.maxLength = 15000;
    sharedCode.value = shared[key];
    draftCode.value = session.draft[key];
    useShared.type = useDraft.type = 'button';
    status.setAttribute('role', 'status');

    function resolve(code, message) {
      merged[key] = code;
      pending.delete(key);
      status.textContent = message;
      submit.disabled = pending.size > 0;
    }

    useShared.addEventListener('click', () => {
      draftCode.value = shared[key];
      resolve(shared[key], 'Using shared version.');
    });
    useDraft.addEventListener('click', () => {
      draftCode.value = session.draft[key];
      resolve(session.draft[key], 'Keeping your draft.');
    });
    draftCode.addEventListener('input', () => resolve(draftCode.value, 'Using edited code.'));

    sharedLabel.append(sharedCode);
    draftLabel.append(draftCode);
    versions.append(sharedLabel, draftLabel);
    actions.append(useShared, useDraft, status);
    fieldset.append(el('legend', '', fileLabels[key]), versions, actions);
    entries.append(fieldset);
  }

  form.onsubmit = event => {
    event.preventDefault();
    if (pending.size || editorSession !== session) return;

    session.revision = revision;
    session.base = shared;
    session.draft = merged;
    chooseFile(currentFile);
    dialog.close();
    saveFiles();
  };

  dialog.showModal();
}

async function saveFiles() {
  if (typeof liveCollab !== 'undefined' && liveCollab) {
    setEditorStatus('Live Editing saves automatically.');
    return;
  }

  const session = editorSession;
  if (!session?.draft || session.saving || session.readOnly) return;

  session.saving = true;
  updateEditorControls();
  setEditorStatus('Saving…');

  try {
    // A collaborator can save again before an automatic merge is submitted.
    // Limit retries while keeping the combined draft available in the editor.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const saved = await api(session.url, {
          method: 'PUT',
          body: JSON.stringify({ files: session.draft, revision: session.revision })
        });
        if (editorSession !== session) return;

        session.revision = saved.revision;
        session.base = fileSnapshot(saved.files);
        session.draft = { ...session.base };
        chooseFile(currentFile);
        setEditorStatus('Code saved.');
        return;
      } catch (error) {
        if (editorSession !== session) return;
        if (error.data?.code !== 'FILE_REVISION_CONFLICT') throw error;

        const { files, revision } = error.data;
        const shared = fileSnapshot(files);
        const { merged, conflicts } = mergeFiles(session.base, session.draft, shared);
        if (conflicts.length) {
          setEditorStatus('The shared version changed. Resolve the conflicts to save.');
          showFileConflicts(session, revision, shared, merged, conflicts);
          return;
        }

        session.revision = revision;
        session.base = shared;
        session.draft = merged;
        chooseFile(currentFile);
      }
    }

    setEditorStatus('The shared files are still changing. Your draft is intact. Try saving again.');
  } catch (error) {
    setEditorStatus('Failed to save code: ' + error.message);
  } finally {
    session.saving = false;
    if (editorSession === session) updateEditorControls();
  }
}


// ==========================================
// CODE FLAGS
// ==========================================

function flagButton(label, action) {
  const button = el('button', 'primary small', label);
  button.type = 'button';

  button.addEventListener('click', async () => {
    button.disabled = true;

    try {
      await action();
    } catch (error) {
      alert(error.message);
    } finally {
      button.disabled = false;
    }
  });

  return button;
}

async function createCodeFlag() {
  if (!canEditProject()) return;
  if (!currentProject || !editorSession?.draft || !currentFile) {
    return;
  }

  const project = currentProject;

  const line = monacoEditor
    ? monacoEditor.getPosition()?.lineNumber || 1
    : $('#codeContent').value
        .slice(0, $('#codeContent').selectionStart)
        .split('\n').length;

  const filename = fileLabels[currentFile];

  const text = prompt(
    'Describe the issue in ' + filename + ', line ' + line
  );

  if (text === null || !text.trim()) return;

  if (text.length > 2000) {
    alert('Comment must be at most 2000 characters.');
    return;
  }

  const assignedTo = prompt(
    'Assign to teammate username (optional):',
    ''
  );

  if (assignedTo === null) return;

  try {
    await api(
      '/api/projects/' + encodeURIComponent(project.id) + '/flags',
      {
        method: 'POST',
        body: JSON.stringify({
          filename,
          line,
          text: text.trim(),
          assignedTo: assignedTo.trim() || null
        })
      }
    );

    if (currentProject === project) {
      setEditorStatus('Flag created successfully.');
      chooseTab('flags');
    }
  } catch (error) {
    alert('Could not create flag: ' + error.message);
  }
}

function jumpToFlag(flag) {
  const key = Object.keys(fileLabels).find(
    key => fileLabels[key] === flag.filename || key === flag.filename
  );

  if (!key || !editorSession?.draft) return;

  chooseFile(key);

  if (monacoEditor) {
    const line = Math.min(
      flag.line_number,
      monacoEditor.getModel().getLineCount()
    );

    monacoEditor.revealLineInCenter(line);
    monacoEditor.setPosition({
      lineNumber: line,
      column: 1
    });

    monacoEditor.focus();
  }
}

async function loadCodeFlags() {
  const project = currentProject;

  if (!project || !currentUser) return;

  const panel = $('#panelContent');
  const root = el('div', 'flags-list');

  panel.replaceChildren(root);
  root.append(el('p', 'muted', 'Loading flags...'));

  try {
    const flags = await api(
      '/api/projects/' + encodeURIComponent(project.id) + '/flags'
    );

    if (currentProject !== project || !root.isConnected) return;

    root.replaceChildren(el('h3', '', 'Code Flags'));

    const open = flags.filter(flag => flag.status === 'open');

    root.append(
      el('p', 'muted', open.length + ' open issue(s)')
    );

    if (!flags.length) {
      root.append(
        el('p', 'muted', 'No flags yet. Select a line and click Flag Line.')
      );

      return;
    }

    for (const flag of flags) {
      const card = el('div', 'flag-card');

      const heading = el(
        'strong',
        '',
        flag.filename + ' - Line ' + flag.line_number
      );

      const status = el(
        'span',
        'flag-status ' + flag.status,
        flag.status.toUpperCase()
      );

      card.append(heading, status);

      card.append(
        el('p', '', 'Created by: ' + (flag.created_by_name || 'Unknown')),
        el('p', '', 'Assigned to: ' + (flag.assigned_to_name || 'Unassigned'))
      );

      const actions = el('div', 'flag-actions');

      actions.append(
        flagButton('Go to line', () => jumpToFlag(flag)),

        flagButton(
          flag.status === 'open' ? 'Resolve' : 'Reopen',
          async () => {
            await api('/api/flags/' + flag.id, {
              method: 'PATCH',
              body: JSON.stringify({
                status: flag.status === 'open' ? 'resolved' : 'open'
              })
            });

            if (root.isConnected) await loadCodeFlags();
          }
        ),

        flagButton('Assign', async () => {
          const username = prompt(
            'Teammate username (empty to unassign):',
            flag.assigned_to_name || ''
          );

          if (username === null) return;

          await api('/api/flags/' + flag.id, {
            method: 'PATCH',
            body: JSON.stringify({
              assignedTo: username.trim() || null
            })
          });

          if (root.isConnected) await loadCodeFlags();
        })
      );

      card.append(actions);

      const comments = el('div', 'flag-comments');

      card.append(
        flagButton(
          'Comments (' + flag.comment_count + ')',
          async () => {
            const items = await api(
              '/api/flags/' + flag.id + '/comments'
            );

            if (!comments.isConnected) return;

            comments.replaceChildren();

            for (const item of items) {
              const comment = el('div', 'flag-comment');

              comment.append(
                el('strong', '', item.username),
                el('p', '', item.body)
              );

              comments.append(comment);
            }

            if (!items.length) {
              comments.append(el('p', 'muted', 'No comments yet.'));
            }

            const input = el('textarea', 'flag-comment-input');
            input.placeholder = 'Write a comment...';
            input.maxLength = 2000;

            comments.append(
              input,
              flagButton('Send comment', async () => {
                if (!input.value.trim()) return;

                await api('/api/flags/' + flag.id + '/comments', {
                  method: 'POST',
                  body: JSON.stringify({
                    body: input.value.trim()
                  })
                });

                if (root.isConnected) await loadCodeFlags();
              })
            );
          }
        ),
        comments
      );

      root.append(card);
    }
  } catch (error) {
    if (root.isConnected) {
      root.replaceChildren(
        el('p', 'muted', 'Could not load flags: ' + error.message)
      );
    }
  }
}



// ==========================================
// REAL-TIME PROJECT CHAT
// ==========================================

let chatSocket = null;
let chatRetryTimer = null;
let chatRetries = 0;

function stopChat() {
  clearTimeout(chatRetryTimer);
  chatRetryTimer = null;
  if (chatSocket) {
    const socket = chatSocket;
    chatSocket = null;
    socket.close();
  }
}

function openChat() {
  stopChat();

  const project = currentProject;
  const user = currentUser;

  if (!project || !user) return;

  const panel = $('#panelContent');

  const root = el('div', 'chat-root');
  const header = el('div', 'chat-header');

  const online = el('p', 'chat-online', 'Connecting...');

  header.append(
    el('h3', '', 'Project Chat'),
    online
  );

  const messages = el('div', 'chat-messages');

  const form = el('form', 'chat-form');

  const input = el('textarea', 'chat-input');
  input.placeholder = 'Write a message...';
  input.maxLength = 2000;
  input.required = true;
  input.disabled = true;

  const button = el('button', 'primary small', 'Send');
  button.type = 'submit';
  button.disabled = true;

  const status = el('p', 'muted', '');

  form.append(input, button);

  root.append(header, messages, form, status);
  panel.replaceChildren(root);

  const protocol =
    location.protocol === 'https:' ? 'wss:' : 'ws:';

  const socket = new WebSocket(
    protocol + '//' + location.host +
    '/ws/chat?projectId=' + encodeURIComponent(project.id)
  );

  chatSocket = socket;

  const history = new Map();

  const isCurrent = () =>
    chatSocket === socket &&
    currentProject === project &&
    currentUser === user &&
    root.isConnected;

  function renderMessages() {
    messages.replaceChildren();

    const sorted = [...history.values()]
      .sort((a, b) => Number(a.id) - Number(b.id));

    for (const item of sorted) {
      const bubble = el(
        'div',
        item.user_id === user.id
          ? 'chat-message own'
          : 'chat-message'
      );

      const time = new Date(item.created_at)
        .toLocaleTimeString([], {
          hour: '2-digit',
          minute: '2-digit'
        });

      bubble.append(
        el('small', '', item.username + ' · ' + time),
        el('p', '', item.body)
      );

      messages.append(bubble);
    }

    if (!sorted.length) {
      messages.append(
        el('p', 'muted', 'No messages yet. Say hello!')
      );
    }

    messages.scrollTop = messages.scrollHeight;
  }

  const observer = new MutationObserver(() => {
    if (!isCurrent()) {
      observer.disconnect();

      if (chatSocket === socket) {
        stopChat();
      }
    }
  });

  observer.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['class']
  });

  const readOnlyNote = el('p', 'chat-readonly', 'You have read-only (viewer) access: you can read the chat but not post.');
  readOnlyNote.hidden = true;
  root.insertBefore(readOnlyNote, status);

  function applyPostingRights(canPost) {
    form.hidden = !canPost;
    readOnlyNote.hidden = canPost;
  }
  applyPostingRights(canEditProject());

  socket.addEventListener('open', () => {
    if (!isCurrent()) return;

    chatRetries = 0;
    online.textContent = 'Connected';
    input.disabled = false;
    button.disabled = false;
  });

  socket.addEventListener('message', event => {
    if (!isCurrent()) return;

    const data = JSON.parse(event.data);

    if (data.type === 'history') {
      for (const item of data.messages) {
        history.set(item.id, item);
      }
      if (typeof data.canPost === 'boolean') applyPostingRights(data.canPost);

      renderMessages();
    }

    if (data.type === 'message') {
      history.set(data.message.id, data.message);
      renderMessages();
    }

    if (data.type === 'role') {
      // The owner changed this user's role while connected.
      applyPostingRights(Boolean(data.canPost));
      if (currentProject === project) {
        project.role = data.role;
        project.permissions = { ...project.permissions, role: data.role, canEdit: Boolean(data.canPost) };
        if (editorSession) editorSession.readOnly = !data.canPost;
        applyProjectAccessUI();
        updateEditorControls();
      }
    }

    if (data.type === 'presence') {
      online.textContent =
        data.users.length + ' online: ' +
        data.users.join(', ');
    }

    if (data.type === 'error') {
      status.textContent = data.message;
    }
  });

  socket.addEventListener('close', event => {
    observer.disconnect();

    if (!isCurrent()) return;

    online.textContent = 'Disconnected';
    button.disabled = true;
    input.disabled = true;

    if (event.code === 1008) {
      // Access was revoked: do not retry.
      status.textContent = 'Your access to this project chat was removed.';
      return;
    }

    // Temporary interruption: reconnect automatically with backoff.
    if (chatRetries < 6) {
      const delay = Math.min(30000, 1000 * 2 ** chatRetries) + Math.floor(Math.random() * 500);
      chatRetries++;
      status.textContent = 'Connection lost. Reconnecting in ' + Math.round(delay / 1000) + ' s...';
      chatRetryTimer = setTimeout(() => {
        chatRetryTimer = null;
        if (currentProject === project && currentUser === user) openChat();
      }, delay);
      return;
    }

    status.replaceChildren(
      el('span', '', 'Connection closed. '),
      flagButton('Reconnect', () => { chatRetries = 0; openChat(); })
    );
  });

  socket.addEventListener('error', () => {
    if (isCurrent()) {
      status.textContent = 'Chat connection failed.';
    }
  });

  form.addEventListener('submit', event => {
    event.preventDefault();

    if (!isCurrent()) return;

    const body = input.value.trim();

    if (!body || socket.readyState !== WebSocket.OPEN) {
      return;
    }

    socket.send(JSON.stringify({
      type: 'chat',
      body
    }));

    input.value = '';
    status.textContent = '';
    input.focus();
  });
}



// ==========================================
// DEVELOPER CONSOLE
// ==========================================

let consoleEntries = [];
let consoleProject = null;
let consoleFrame = null;

function renderConsole(panel) {
  panel.replaceChildren();

  const container = el('div', 'developer-console');
  const header = el('div', 'console-header');

  const title = el('strong', '', 'Developer Console');
  const clear = el('button', 'console-clear', 'Clear');

  clear.type = 'button';

  clear.addEventListener('click', () => {
    consoleEntries = [];
    renderConsole(panel);
  });

  header.append(title, clear);

  const output = el('div', 'console-output');

  if (!consoleEntries.length) {
    output.append(
      el('div', 'console-empty',
        'No messages. Run Preview to execute your code.')
    );
  }

  for (const entry of consoleEntries) {
    const row = el(
      'div',
      'console-entry console-' + entry.level
    );

    row.append(
      el('span', 'console-time', entry.time),
      el('span', 'console-level', entry.level.toUpperCase()),
      el('span', 'console-message', entry.message)
    );

    output.append(row);
  }

  container.append(header, output);
  panel.append(container);

  output.scrollTop = output.scrollHeight;
}

window.addEventListener('message', event => {
  if (!consoleFrame ||
      event.source !== consoleFrame.contentWindow) {
    return;
  }

  const data = event.data;

  if (!data || data.type !== 'devcollab-console') {
    return;
  }

  const levels = ['log', 'info', 'warn', 'error'];

  if (!levels.includes(data.level) ||
      typeof data.message !== 'string') {
    return;
  }

  consoleEntries.push({
    level: data.level,
    message: data.message.slice(0, 10000),
    time: new Date().toLocaleTimeString()
  });

  if (consoleEntries.length > 300) {
    consoleEntries.shift();
  }

  if (document.querySelector('[data-tab="console"].active')) {
    renderConsole($('#panelContent'));
  }
});

const consoleBridge = `
<script>
(function () {
  function serialize(value) {
    try {
      if (value instanceof Error) {
        return value.name + ': ' + value.message +
          (value.stack
            ? '\\n' + value.stack.split('\\n')
                .filter(line => !line.includes('unpkg.com'))
                .slice(0, 3)
                .join('\\n')
            : '');
      }

      if (typeof value === 'string') {
        return value;
      }

      const result = JSON.stringify(value, null, 2);

      return result === undefined
        ? String(value)
        : result;

    } catch (error) {
      return String(value);
    }
  }

  function send(level, args) {
    window.parent.postMessage({
      type: 'devcollab-console',
      level: level,
      message: Array.from(args)
        .map(serialize)
        .join(' ')
    }, '*');
  }

  ['log', 'info', 'warn', 'error'].forEach(level => {
    const original = console[level].bind(console);

    console[level] = function (...args) {
      original(...args);
      send(level, args);
    };
  });

  window.addEventListener('error', event => {
    send('error', [
      event.message || 'Script execution error'
    ]);
  });

  window.addEventListener('unhandledrejection', event => {
    send('error', [
      'Unhandled promise rejection:',
      event.reason
    ]);
  });
})();
</script>
`;



function setEditorLayoutMode(tab) {
  const panel = document.querySelector('.right-panel');
  const layout = panel?.parentElement;

  if (!layout) return;

  layout.classList.add('meeting-layout');
  layout.classList.toggle('meeting-mode', tab === 'meeting');
}

function chooseTab(tab) {
  if (isGuest() && !GUEST_ONLY_TABS.includes(tab)) tab = 'preview';
  if (!isGuest() && !isProjectMember() && !['preview', 'console', 'flags'].includes(tab)) tab = 'preview';
  setEditorLayoutMode(tab);
  if (consoleProject !== editorSession) {
    consoleEntries = [];
    consoleFrame = null;
    consoleProject = editorSession;
  }

  stopChat();
  document.querySelectorAll('[data-tab]').forEach(button => {
    button.classList.toggle('active', button.dataset.tab === tab);
    button.setAttribute(
      'aria-selected',
      String(button.dataset.tab === tab)
    );
  });

  const panel = $('#panelContent');
  panel.replaceChildren();

  if (tab === 'flags') {
    loadCodeFlags();
  } else if (tab === 'members') {
    loadMembers();
  } else if (tab === 'chat') {
    openChat();
  } else if (tab === 'console') {
    renderConsole(panel);
  } else if (tab === 'meeting') {
    renderMeeting(panel);
  } else if (tab === 'ai') {
    renderAI(panel);
  } else {

if (!editorSession?.draft) {
  panel.append(el('p', 'muted', 'No files to preview.'));
  return;
}

if (currentFile) {
  editorSession.draft[currentFile] = $('#codeContent').value;
}

const { app, css, html } = editorSession.draft;

const preview = document.createElement('iframe');
consoleFrame = preview;

preview.className = 'live-preview';
preview.setAttribute('sandbox', 'allow-scripts');
preview.setAttribute('title', 'Project preview');

const safeApp = JSON.stringify(app).replace(/</g, '\\u003c');

const styles = `<style>${css}</style>`;

const scripts = `${consoleBridge}
  <script src="https://unpkg.com/react@18.3.1/umd/react.production.min.js"></script>
  <script src="https://unpkg.com/react-dom@18.3.1/umd/react-dom.production.min.js"></script>
  <script src="https://unpkg.com/@babel/standalone@7.26.10/babel.min.js"></script>
  <script>
    try {
      const source = ${safeApp};
      const compiled = Babel.transform(
        source + '\\nif (typeof App === "function") { ReactDOM.createRoot(document.getElementById("app")).render(React.createElement(App)); }',
        { presets: ['react'] }
      ).code;

      new Function(compiled)();
    } catch (error) {
      console.error(error);
      const message = document.createElement('pre');
      message.textContent = error.message;
      document.body.append(message);
    }
  </script>
`;

preview.srcdoc = html
  .replace(/<\/head>/i, styles + '</head>')
  .replace(/<\/body>/i, scripts + '</body>');

panel.append(preview);
  }
}



const ROLE_LABELS = {
  viewer: 'Viewer (read-only)',
  editor: 'Editor',
  admin: 'Admin'
};

function roleSelect(value, allowAdmin) {
  const select = el('select');
  for (const role of ['viewer', 'editor', 'admin']) {
    if (role === 'admin' && !allowAdmin && value !== 'admin') continue;
    const option = el('option', '', ROLE_LABELS[role]);
    option.value = role;
    option.selected = role === value;
    select.append(option);
  }
  return select;
}

async function loadMembers() {
  const project = currentProject;
  const user = currentUser;
  if (!project || !user) return;

  const panel = $('#panelContent');
  panel.replaceChildren(el('p', 'muted', 'Loading members...'));

  try {
    const projectId = encodeURIComponent(project.id);
    const result = await api(`/api/projects/${projectId}/members`);
    if (project !== currentProject || user !== currentUser) return;

    const members = result.members || [];
    const myRole = result.role || project.role;
    const isOwner = myRole === 'owner';
    const canManage = isOwner || myRole === 'admin';

    panel.replaceChildren(el('h3', '', 'Project Members'));

    const memberRequest = async (url, options) => {
      try {
        await api(url, options);
        await loadMembers();
      } catch (error) {
        setStatus(error.message);
        alert(error.message);
      }
    };

    for (const member of members) {
      const row = el('div', 'member-row');
      row.append(el('span', '', `${member.username} (${member.role})`));
      const memberUrl = `/api/projects/${projectId}/members/${encodeURIComponent(member.id)}`;

      // Only the owner may change or remove admins; nobody changes the owner.
      const manageable = canManage && member.role !== 'owner' &&
        member.id !== user.id && (isOwner || member.role !== 'admin');

      if (manageable) {
        const select = roleSelect(member.role, isOwner);
        select.setAttribute('aria-label', `Role of ${member.username}`);
        select.addEventListener('change', () => memberRequest(memberUrl, {
          method: 'PATCH',
          body: JSON.stringify({ role: select.value })
        }));

        const remove = el('button', 'ghost danger', 'Remove');
        remove.addEventListener('click', () => memberRequest(memberUrl, { method: 'DELETE' }));
        row.append(select, remove);
      } else if (member.id === user.id && member.role !== 'owner') {
        const leave = el('button', 'ghost danger', 'Leave project');
        leave.addEventListener('click', async () => {
          if (!confirm('Leave this project? You will lose access to it.')) return;
          try {
            await api(memberUrl, { method: 'DELETE' });
            editorSession = null;
            closeProject();
            refresh();
          } catch (error) {
            setStatus(error.message);
          }
        });
        row.append(leave);
      }

      panel.append(row);
    }

    if (canManage) {
      const form = el('div', 'member-add');
      const input = el('input');
      input.placeholder = 'Teammate username';
      input.setAttribute('aria-label', 'Teammate username');

      // Least privilege by default: new members start as viewers.
      const role = roleSelect('viewer', isOwner);
      role.setAttribute('aria-label', 'Role for the new member');

      const add = el('button', 'primary', 'Add member');
      add.addEventListener('click', async () => {
        const username = input.value.trim();
        if (!username) return;
        await memberRequest(`/api/projects/${projectId}/members`, {
          method: 'POST',
          body: JSON.stringify({ username, role: role.value })
        });
      });

      form.append(input, role, add);
      panel.append(form,
        el('p', 'muted', 'Viewers can open the project and read code, flags and chat, but cannot change anything.'));
    }
  } catch (error) {
    if (project !== currentProject || user !== currentUser) return;
    panel.replaceChildren(
      el('p', 'muted', `Could not load members: ${error.message}`)
    );
  }
}


// ==========================================
// MY TASKS AND NOTIFICATIONS
// ==========================================

let activityRequest = 0;

function hideActivity() {
  $('#navAnalytics').classList.remove('active');
  $('#navSessions').classList.remove('active');
  activityRequest++;
  $('#activityView').classList.add('hidden');
  $('#navTasks').classList.remove('active');
  $('#navNotifications').classList.remove('active');

  $('#pageDescription').textContent = defaultPageDescription();
}

async function showActivity(view) {
  if (!closeProject()) return;
  setStatus('');

  const request = ++activityRequest;
  const user = currentUser;
  const isTasks = view === 'tasks';

  $('#dashboard').classList.add('hidden');
  $('#editorView').classList.add('hidden');
  $('#activityView').classList.remove('hidden');
  $('#newProject').classList.add('hidden');

  document.querySelectorAll('.nav-item').forEach(button => {
    button.classList.remove('active');
  });

  $(isTasks ? '#navTasks' : '#navNotifications')
    .classList.add('active');

  $('#pageTitle').textContent =
    isTasks ? 'My Tasks' : 'Notifications';

  $('#pageDescription').textContent = isTasks
    ? 'Manage code issues assigned to you.'
    : 'Stay updated on your team activity.';

  const panel = $('#activityContent');
  panel.replaceChildren(el('p', 'muted', 'Loading...'));

  const isCurrent = () =>
    request === activityRequest &&
    currentUser === user &&
    !$('#activityView').classList.contains('hidden');

  try {
    const items = await api(
      isTasks ? '/api/me/tasks' : '/api/notifications'
    );

    if (!isCurrent()) return;

    panel.replaceChildren();

    const header = el('div', 'activity-header');

    header.append(
      el('h2', '', isTasks ? 'Assigned to me' : 'Recent activity'),

      flagButton('Refresh', () => showActivity(view))
    );

    if (!isTasks && items.some(item => !item.is_read)) {
      header.append(
        flagButton('Mark all as read', async () => {
          await api('/api/notifications/read-all', {
            method: 'POST'
          });

          if (isCurrent()) await showActivity(view);
        })
      );
    }

    panel.append(header);

    const count = isTasks
      ? items.length
      : items.filter(item => !item.is_read).length;

    panel.append(
      el('p', 'muted',
        count + (isTasks ? ' open task(s)' : ' unread notification(s)')
      )
    );

    if (!items.length) {
      panel.append(
        el('div', 'activity-empty',
          isTasks
            ? 'No assigned tasks. You are all caught up!'
            : 'No notifications yet.'
        )
      );

      return;
    }

    for (const item of items) {
      const card = el('article', 'activity-card');

      if (isTasks) {
        card.append(
          el('span', 'activity-badge', 'OPEN TASK'),
          el('h3', '', item.project_name),
          el('p', '',
            item.filename + ' - Line ' + item.line_number
          ),
          el('p', 'muted',
            'Created by: ' + (item.created_by_name || 'Unknown')
          )
        );

        card.append(
          flagButton('Open project', async () => {
            const result = await api(
              '/api/projects/' + encodeURIComponent(item.project_id)
            );

            if (!isCurrent()) return;

            hideActivity();

            await openProject(result.project);

            if (currentProject?.id === item.project_id) {
              chooseTab('flags');
              jumpToFlag(item);
            }
          })
        );

        card.append(
          flagButton('Resolve task', async () => {
            await api('/api/flags/' + item.id, {
              method: 'PATCH',
              body: JSON.stringify({ status: 'resolved' })
            });

            if (isCurrent()) await showActivity(view);
          })
        );

      } else {
        if (!item.is_read) {
          card.classList.add('unread');
        }

        card.append(
          el('span', 'activity-badge',
            item.is_read ? 'READ' : 'NEW'
          ),
          el('h3', '', item.message),
          el('p', 'muted',
            new Date(item.created_at).toLocaleString()
          )
        );

        if (!item.is_read) {
          card.append(
            flagButton('Mark as read', async () => {
              await api(
                '/api/notifications/' + item.id + '/read',
                { method: 'POST' }
              );

              if (isCurrent()) await showActivity(view);
            })
          );
        }
      }

      panel.append(card);
    }

  } catch (error) {
    if (isCurrent()) {
      panel.replaceChildren(
        el('p', 'muted', 'Could not load: ' + error.message)
      );
    }
  }
}


function selectProjectView(view) {
  if (!closeProject()) return;
  hideActivity();
  $('#dashboard').classList.remove('hidden');

  if (view !== projectView) {
    $('#search').value = '';
    $('#visibilityFilter').value = 'all';
  }
  projectView = view;

  $('#pageTitle').textContent = isGuest()
    ? 'Public projects'
    : view === 'mine' ? 'My Projects' : 'Shared with me';

  $('#newProject').classList.toggle('hidden', view !== 'mine');

  $('#navProjects').classList.toggle('active', view === 'mine');
  $('#navShared').classList.toggle('active', view === 'shared');

  refresh();
}

// ==========================================
// ACTIVE COLLABORATION SESSIONS
// ==========================================

async function showActiveSessions() {
  if (!closeProject()) return;

  stopChat();
  setStatus('');

  const request = ++activityRequest;
  const user = currentUser;

  $('#dashboard').classList.add('hidden');
  $('#editorView').classList.add('hidden');
  $('#activityView').classList.remove('hidden');
  $('#newProject').classList.add('hidden');

  document.querySelectorAll('.nav-item').forEach(button => {
    button.classList.remove('active');
  });

  $('#navSessions').classList.add('active');

  $('#pageTitle').textContent = 'Active Sessions';

  $('#pageDescription').textContent =
    'See where your teammates are collaborating.';

  const panel = $('#activityContent');

  panel.replaceChildren(
    el('p', 'muted', 'Loading active sessions...')
  );

  const isCurrent = () =>
    request === activityRequest &&
    currentUser === user &&
    $('#navSessions').classList.contains('active');

  try {
    const { sessions } = await api('/api/sessions/active');

    if (!isCurrent()) return;

    panel.replaceChildren();

    const header = el('div', 'activity-header');

    header.append(
      el('h2', '', 'Live collaboration'),
      flagButton('Refresh', showActiveSessions)
    );

    panel.append(header);

    const users = new Set(
      sessions.flatMap(session =>
        session.users.map(user => user.id)
      )
    );

    const stats = el('div', 'session-stats');

    const projectsStat = el('div', 'session-stat');
    projectsStat.append(
      el('p', 'muted', 'Active projects'),
      el('strong', '', String(sessions.length))
    );

    const usersStat = el('div', 'session-stat');
    usersStat.append(
      el('p', 'muted', 'Online developers'),
      el('strong', '', String(users.size))
    );

    stats.append(projectsStat, usersStat);
    panel.append(stats);

    if (!sessions.length) {
      panel.append(
        el('div', 'activity-empty',
          'No active collaboration sessions right now.'
        )
      );
      return;
    }

    for (const session of sessions) {
      const card = el('article', 'activity-card');

      card.append(
        el('span', 'session-active', 'ACTIVE'),
        el('h3', '', session.project.name),
        el('p', 'muted',
          session.online + ' developer(s) online'
        )
      );

      for (const person of session.users) {
        const row = el('div', 'session-user');

        const avatar = el(
          'span',
          'session-avatar',
          person.username[0].toUpperCase()
        );

        row.append(
          avatar,
          el('strong', '', person.username),
          el('span', 'session-online', 'Online')
        );

        card.append(row);
      }

      card.append(
        flagButton('Join project', async () => {
          const result = await api(
            '/api/projects/' +
            encodeURIComponent(session.project.id)
          );

          if (!isCurrent()) return;

          hideActivity();
          await openProject(result.project);
        })
      );

      panel.append(card);
    }

  } catch (error) {
    if (isCurrent()) {
      panel.replaceChildren(
        el('p', 'muted',
          'Could not load sessions: ' + error.message
        )
      );
    }
  }
}


function showNotImplemented() { if (closeProject()) setStatus('This section will be implemented in a future milestone.'); }
$('#newProject').addEventListener('click', () => { $('#formError').textContent = ''; $('#projectDialog').showModal(); $('#projectName').focus(); });
$('#closeDialog').addEventListener('click', () => $('#projectDialog').close()); $('#cancelDialog').addEventListener('click', () => $('#projectDialog').close());
$('#projectForm').addEventListener('submit', async event => { event.preventDefault(); const form = event.currentTarget; if (!form.reportValidity()) return; const formData = new FormData(form); try { await api('/api/projects', { method: 'POST', body: JSON.stringify({ name: formData.get('name'), description: formData.get('description'), visibility: formData.get('visibility') }) }); $('#projectDialog').close(); form.reset(); await refresh(); } catch (e) { $('#formError').textContent = e.message; } });
$('#search').addEventListener('input', scheduleRefresh); $('#visibilityFilter').addEventListener('change', () => refresh()); $('#backDashboard').addEventListener('click', closeProject);
document.querySelectorAll('[data-file]').forEach(b => b.addEventListener('click', () => chooseFile(b.dataset.file))); document.querySelectorAll('[data-tab]').forEach(b => b.addEventListener('click', () => chooseTab(b.dataset.tab))); $('#runPreview').addEventListener('click', () => chooseTab('preview'));
$('#navProjects').addEventListener('click', () => {
  selectProjectView('mine');
});

$('#navShared').addEventListener('click', () => {
  selectProjectView('shared');
});

$('#navSessions').addEventListener('click', showActiveSessions);
$('#codeContent').addEventListener('input', event => {
  if (editorSession?.draft && currentFile) {
    editorSession.draft[currentFile] = event.currentTarget.value;
  }
});
$('#saveCode').addEventListener('click', saveFiles);
$('#keepEditing').addEventListener('click', () => $('#fileConflictDialog').close());
$('#flagLine').addEventListener('click', createCodeFlag);

$('#navTasks').addEventListener('click', () => {
  showActivity('tasks');
});

$('#navNotifications').addEventListener('click', () => {
  showActivity('notifications');
});

$('#logoutButton').addEventListener('click', hideActivity);


initializeAuth();


$('#navAnalytics').addEventListener('click', () => {
  showAnalytics();
});

// ------------------------------------------------------ full-screen editor
// Uses the browser's Fullscreen API when available (hides the browser UI);
// otherwise the editor fills the window. Esc or the button leaves it.
function isEditorFullscreen() {
  return document.body.classList.contains('editor-fullscreen');
}

function setEditorFullscreen(on) {
  const layout = $('.editor-layout');
  document.body.classList.toggle('editor-fullscreen', on);
  $('#fullscreenButton').textContent = on ? '✕ Exit full screen' : '⛶ Full screen';
  $('#fullscreenButton').setAttribute('aria-pressed', String(on));
  if (!on) {
    layout.classList.remove('panels-hidden');
    $('#togglePanels').textContent = 'Hide panels';
    $('#togglePanels').setAttribute('aria-pressed', 'false');
  }
  // On narrow screens the side panel would take space from the code:
  // start full screen with it hidden ("Show panels" brings it back).
  if (on && matchMedia('(max-width: 900px)').matches) {
    layout.classList.add('panels-hidden');
    $('#togglePanels').textContent = 'Show panels';
    $('#togglePanels').setAttribute('aria-pressed', 'true');
  }
  if (on && !document.fullscreenElement && layout.requestFullscreen) {
    layout.requestFullscreen().catch(() => {}); // the CSS layout still applies
  } else if (!on && document.fullscreenElement) {
    document.exitFullscreen().catch(() => {});
  }
  if (typeof monacoEditor !== 'undefined' && monacoEditor) requestAnimationFrame(() => monacoEditor.layout());
  (monacoEditor || $('#codeContent')).focus?.();
}

$('#fullscreenButton').addEventListener('click', () => setEditorFullscreen(!isEditorFullscreen()));

$('#togglePanels').addEventListener('click', () => {
  const hidden = $('.editor-layout').classList.toggle('panels-hidden');
  $('#togglePanels').textContent = hidden ? 'Show panels' : 'Hide panels';
  $('#togglePanels').setAttribute('aria-pressed', String(hidden));
  if (monacoEditor) requestAnimationFrame(() => monacoEditor.layout());
});

// Esc in browser full screen exits it; keep the layout in step.
document.addEventListener('fullscreenchange', () => {
  if (!document.fullscreenElement && isEditorFullscreen()) setEditorFullscreen(false);
});

document.addEventListener('keydown', event => {
  if ($('#editorView').classList.contains('hidden')) return;
  if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key === 'Enter') {
    event.preventDefault();
    setEditorFullscreen(!isEditorFullscreen());
  } else if (event.key === 'Escape' && isEditorFullscreen() && !document.fullscreenElement &&
             !document.querySelector('dialog[open]') && !event.target.closest?.('.monaco-editor')) {
    setEditorFullscreen(false);
  }
}, true);
