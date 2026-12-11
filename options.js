// SnapBox — settings page (Google Drive connection).

const $ = (id) => document.getElementById(id);
const CLIENT_ID_RE = /^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/;

function say(text, tone = '') {
  $('message').textContent = text;
  $('message').className = `message ${tone}`;
}

let builtIn = false;

function showStatus(s) {
  const el = $('status');
  if (!s.ready) {
    el.className = 'status off';
    $('statusText').textContent = 'Not set up: add your client ID';
  } else if (s.connected) {
    el.className = 'status on';
    $('statusText').textContent = s.account?.email ? `Connected as ${s.account.email}` : 'Connected';
  } else {
    el.className = s.wasConnected ? 'status warn' : 'status off';
    $('statusText').textContent = s.wasConnected ? 'Signed out: connect again' : 'Not connected';
  }
  $('connect').textContent = s.connected ? 'Reconnect' : 'Connect Google Drive';
  $('connect').disabled = !s.ready;
  $('disconnect').hidden = !s.connected && !s.wasConnected;
}

let loaded = false;

async function load() {
  const s = await chrome.runtime.sendMessage({ type: 'drive-status' });
  builtIn = s.builtIn;
  $('redirect').value = s.redirectUri;
  if (document.activeElement !== $('clientId')) $('clientId').value = s.ownClientId;
  $('leadBuiltIn').hidden = !s.builtIn;
  $('leadOwn').hidden = s.builtIn;
  // Not approved yet: point everyone except the owner's testers to their own app.
  $('notPublic').hidden = !(s.builtIn && !s.builtInPublic && !s.connected && !s.ownClientId);
  if (!s.builtIn) {
    $('advancedTitle').textContent = 'Your Google app';
    $('advancedHint').textContent = 'Create it with the README steps, then fill in these two.';
  }
  if (!loaded) $('advanced').open = !s.builtIn || !!s.ownClientId; // first view only
  loaded = true;
  if (document.activeElement !== $('folderName')) $('folderName').value = s.folderName;
  showStatus(s);
  return s;
}

async function save() {
  const clientId = $('clientId').value.trim();
  if (clientId && !CLIENT_ID_RE.test(clientId)) {
    say('That doesn\'t look like a client ID. It ends in ".apps.googleusercontent.com".', 'bad');
    return false;
  }
  const res = await chrome.runtime.sendMessage({ type: 'drive-save-settings', clientId, folderName: $('folderName').value });
  if (res?.error) { say(res.error, 'bad'); return false; }
  await load();
  return true;
}

$('copyRedirect').addEventListener('click', async () => {
  await navigator.clipboard.writeText($('redirect').value);
  $('copyRedirect').textContent = 'Copied';
  setTimeout(() => { $('copyRedirect').textContent = 'Copy'; }, 1200);
});

$('save').addEventListener('click', async () => {
  if (await save()) say('Saved.', 'good');
});

$('clientId').addEventListener('input', () => {
  const v = $('clientId').value.trim();
  $('connect').disabled = !(CLIENT_ID_RE.test(v) || (!v && builtIn));
});

$('connect').addEventListener('click', async () => {
  if (!(await save())) return;
  $('connect').disabled = true;
  say('A Google window is open: sign in and allow access…');
  const res = await chrome.runtime.sendMessage({ type: 'drive-connect' });
  if (res?.error) say(res.error, 'bad');
  else say(res.account?.email ? `Connected as ${res.account.email}.` : 'Connected.', 'good');
  await load();
});

$('disconnect').addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'drive-disconnect' });
  say('Disconnected. Google has been told to cancel the access.', 'good');
  await load();
});

load().catch((e) => say(String(e?.message || e), 'bad'));
