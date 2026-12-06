'use strict';

const authCard = document.querySelector('.auth-card');
const securityPanel = el('section', 'workspace-lock');
const catalogPanel = el('section', 'workspace-lock');
authCard.append(securityPanel, catalogPanel);

async function lockRequest(path, body) {
  const options = body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  };
  const response = await fetch(path, options);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Request failed. Try again.');
  return data;
}

function showGuestButton() {
  const browse = el('button', 'outline', 'Browse public projects as a guest');
  catalogPanel.replaceChildren(browse);
  browse.onclick = async () => {
    browse.disabled = true;
    try {
      const result = await lockRequest('/api/catalog');
      const heading = el('h2', '', 'Public project catalog');
      catalogPanel.replaceChildren(heading);
      if (!result.projects.length) catalogPanel.append(el('p', '', 'No public projects yet.'));
      for (const project of result.projects) {
        const item = el('article', 'catalog-entry');
        item.append(el('h3', '', project.name), el('p', '', project.description || 'No description yet.'));
        catalogPanel.append(item);
      }
      const close = el('button', 'outline', 'Close catalog');
      close.onclick = showGuestButton;
      catalogPanel.append(close);
    } catch (error) {
      browse.disabled = false;
      catalogPanel.replaceChildren(browse, el('p', '', error.message));
    }
  };
}

async function showWorkspaceLock() {
  showAuth();
  showGuestButton();
  const response = await fetch('/api/lock');
  if (response.status === 401) {
    securityPanel.replaceChildren();
    document.querySelector('#hostedSignIn').classList.remove('hidden');
    return;
  }
  if (!response.ok) throw new Error('Could not load account security. Refresh to try again.');
  const {enrolled, account} = await response.json();
  document.querySelector('#hostedSignIn').classList.add('hidden');
  const form = el('form', 'lock-form');
  form.append(el('h2', '', enrolled ? 'Unlock your workspace' : 'Set up workspace security'), el('p', '', account));
  function field(labelText, type, autocomplete) {
    const label = el('label', '', labelText);
    const input = el('input');
    input.type = type;
    input.autocomplete = autocomplete;
    input.required = true;
    label.append(input);
    form.append(label);
    return input;
  }
  const password = field(enrolled ? 'Workspace passphrase' : 'New DevCollab passphrase (15–128 characters)', 'password', enrolled ? 'current-password' : 'new-password');
  password.minLength = 15;
  password.maxLength = 128;
  let seed;
  if (!enrolled) {
    seed = Array.from(crypto.getRandomValues(new Uint8Array(32)), n => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[n & 31]).join('');
    form.append(el('p', '', 'Add a time-based key to your authenticator app. Name it DevCollab and enter this setup key.'), el('code', 'setup-key', seed));
  }
  const code = field(enrolled ? 'Authenticator code or backup code' : 'Six-digit authenticator code', 'text', 'one-time-code');
  code.maxLength = enrolled ? 36 : 6;
  if (!enrolled) code.pattern = '[0-9]{6}';
  const message = el('p');
  message.setAttribute('role', 'alert');
  const submit = el('button', 'primary', enrolled ? 'Unlock' : 'Enable two-factor authentication');
  form.append(message, submit);
  securityPanel.replaceChildren(form);
  const switchAccount = el('a', '', 'Sign out or switch account');
  switchAccount.href = '/signout-with-chatgpt?return_to=%2F';
  switchAccount.target = '_top';
  securityPanel.append(switchAccount);
  form.onsubmit = async event => {
    event.preventDefault();
    submit.disabled = true;
    try {
      const data = await lockRequest('/api/lock/' + (enrolled ? 'unlock' : 'enroll'), { password: password.value, code: code.value.trim(), seed });
      form.reset();
      if (data.recoveryCode) {
        const proceed = el('button', 'primary', 'I saved my code. Open workspace');
        proceed.onclick = () => location.reload();
        securityPanel.replaceChildren(el('h2', '', 'Save your backup code'),
          el('p', '', 'Keep this code in your password manager. Use it with your passphrase if you lose your authenticator.'),
          el('code', 'setup-key', data.recoveryCode), proceed);
      } else location.reload();
    } catch (error) {
      message.textContent = error.message;
    } finally { submit.disabled = false; }
  };
}

async function startHosted() {
  try {
    const response = await fetch('/api/me');
    if (response.ok) return showWorkspace((await response.json()).user);
    await showWorkspaceLock();
  } catch (error) {
    securityPanel.replaceChildren(el('p', '', error.message));
  }
}
startHosted();
