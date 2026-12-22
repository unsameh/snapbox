// SnapBox — Google Drive (background worker part).
//
// Sign-in: Google's OAuth "token" flow in a browser window
// (chrome.identity.launchWebAuthFlow). Brave doesn't support Chrome's built-in
// account sign-in (getAuthToken), but it does support this.
//
// Safety:
//   - The Google app is either the one built into SnapBox (config.js) or one
//     the person made themselves and pasted into Settings. Either way, it's
//     only a client ID: no client secret exists or is needed.
//   - Each person signs in to their own account; files go to their own Drive.
//   - Scope is drive.file only: the extension sees just the files it uploaded,
//     nothing else in the Drive.
//   - The access token lives in chrome.storage.session (memory only, never
//     written to disk, not readable by content scripts) and expires in an hour.
//   - Each sign-in answer is checked: the `state` must match the one we sent,
//     and Google must confirm the token was issued to *your* client ID.
//
// Uploading itself runs in the offscreen page (offscreen.js), in chunks, so a
// large video never sits in memory whole and the upload survives this worker
// being suspended.

const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const DRIVE_API = 'https://www.googleapis.com/drive/v3';
const CLIENT_ID_RE = /^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/;
const DEFAULT_FOLDER = 'SnapBox';
const MAX_UPLOADS_KEPT = 60;

class DriveError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

/** The client ID built into this copy of SnapBox (config.js), if any. */
function builtInClientId() {
  const id = typeof SNAPBOX_GOOGLE_CLIENT_ID === 'string' ? SNAPBOX_GOOGLE_CLIENT_ID.trim() : '';
  return CLIENT_ID_RE.test(id) ? id : '';
}

async function driveSettings() {
  const r = await chrome.storage.local.get(['driveClientId', 'driveFolderName']);
  const own = String(r.driveClientId || '').trim();
  return {
    clientId: own || builtInClientId(), // your own app wins over the built-in one
    ownClientId: own,
    folderName: String(r.driveFolderName || '').trim() || DEFAULT_FOLDER,
  };
}

// ---------- sign-in ----------

async function cachedToken(clientId) {
  const { driveToken: t } = await chrome.storage.session.get('driveToken');
  if (t?.token && t.clientId === clientId && t.expiresAt - 60_000 > Date.now()) return t.token;
  return null;
}

async function forgetToken() {
  await chrome.storage.session.remove('driveToken');
}

async function signIn({ interactive }) {
  const { clientId } = await driveSettings();
  if (!CLIENT_ID_RE.test(clientId)) {
    throw new DriveError('not-set-up', 'Add your Google client ID in SnapBox settings first.');
  }
  const state = crypto.randomUUID();
  const auth = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  auth.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: chrome.identity.getRedirectURL(),
    response_type: 'token',
    scope: DRIVE_SCOPE,
    state,
    include_granted_scopes: 'true',
    ...(!interactive && { prompt: 'none' }), // answer quietly, or fail
  }).toString();

  let answer;
  try {
    answer = await chrome.identity.launchWebAuthFlow({
      url: auth.href,
      interactive,
      ...(!interactive && { abortOnLoadForNonInteractive: false, timeoutMsForNonInteractive: 10_000 }),
    });
  } catch (e) {
    throw interactive
      ? new DriveError('sign-in-failed', `Google sign-in didn't finish (${e?.message || e}).`)
      : new DriveError('needs-sign-in', 'Connect Google Drive again.');
  }

  const params = new URLSearchParams(new URL(answer).hash.slice(1));
  if (params.get('error')) {
    throw new DriveError(interactive ? 'sign-in-failed' : 'needs-sign-in',
      `Google said: ${params.get('error_description') || params.get('error')}`);
  }
  if (params.get('state') !== state) {
    throw new DriveError('sign-in-failed', "Google's answer didn't match this sign-in. Try again.");
  }
  const token = params.get('access_token');
  if (!token) throw new DriveError('sign-in-failed', 'Google sent no access token.');

  // A token meant for another app must not be accepted.
  const res = await fetch('https://oauth2.googleapis.com/tokeninfo', {
    method: 'POST',
    body: new URLSearchParams({ access_token: token }),
  });
  const info = res.ok ? await res.json() : null;
  if (!info || info.aud !== clientId) {
    throw new DriveError('sign-in-failed', 'Google could not confirm this sign-in belongs to your client ID.');
  }
  if (!String(info.scope || '').split(' ').includes(DRIVE_SCOPE)) {
    throw new DriveError('no-permission',
      'Google sign-in did not include permission to add files to your Drive. Connect again and tick that box.');
  }
  const expiresIn = Number(info.expires_in || params.get('expires_in')) || 3600;
  await chrome.storage.session.set({ driveToken: { token, clientId, expiresAt: Date.now() + expiresIn * 1000 } });
  await chrome.storage.local.set({ driveConnected: true }); // a flag only, never the token
  return token;
}

/** A valid token: cached, else a quiet sign-in, else (if allowed) the Google window. */
async function getToken({ interactive = false } = {}) {
  const { clientId } = await driveSettings();
  if (!CLIENT_ID_RE.test(clientId)) {
    throw new DriveError('not-set-up', 'Add your Google client ID in SnapBox settings first.');
  }
  const cached = await cachedToken(clientId);
  if (cached) return cached;
  const { driveConnected } = await chrome.storage.local.get('driveConnected');
  if (driveConnected) {
    try { return await signIn({ interactive: false }); } catch (e) { if (!interactive) throw e; }
  }
  if (!interactive) throw new DriveError('needs-sign-in', 'Connect Google Drive in SnapBox settings.');
  return signIn({ interactive: true });
}

async function disconnect() {
  const { driveToken } = await chrome.storage.session.get('driveToken');
  await forgetToken();
  await chrome.storage.local.remove(['driveConnected', 'driveFolder', 'driveTarget', 'driveSubfolders']);
  if (driveToken?.token) {
    // Tells Google to cancel the access, not just forget it here.
    await fetch('https://oauth2.googleapis.com/revoke', {
      method: 'POST',
      body: new URLSearchParams({ token: driveToken.token }),
    }).catch(() => {});
  }
}

// ---------- Drive API ----------

async function driveApi(token, path, init = {}) {
  const res = await fetch(`${DRIVE_API}/${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, ...(init.headers || {}) },
  });
  if (res.status === 401) {
    await forgetToken();
    throw new DriveError('needs-sign-in', 'Google sign-in expired. Try again.');
  }
  return res;
}

async function driveAccount(token) {
  const res = await driveApi(token, 'about?fields=user(emailAddress,displayName)');
  if (!res.ok) return null;
  const { user } = await res.json();
  return user ? { email: user.emailAddress || '', name: user.displayName || '' } : null;
}

const driveQuote = (s) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

/** The upload folder's id: the one we made before, or a new one in My Drive. */
async function driveFolderId(token) {
  const { clientId, folderName } = await driveSettings();
  const { driveFolder } = await chrome.storage.local.get('driveFolder');
  if (driveFolder?.id && driveFolder.name === folderName && driveFolder.clientId === clientId) {
    const res = await driveApi(token, `files/${encodeURIComponent(driveFolder.id)}?fields=id,trashed`);
    if (res.ok && !(await res.json()).trashed) return driveFolder.id;
  }
  // drive.file only lists folders this extension created, never other files.
  const q = `name = ${driveQuote(folderName)} and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
  const found = await driveApi(token, `files?q=${encodeURIComponent(q)}&fields=files(id)&pageSize=1&spaces=drive`);
  let id = found.ok ? (await found.json()).files?.[0]?.id : null;
  if (!id) {
    const made = await driveApi(token, 'files?fields=id', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: folderName, mimeType: 'application/vnd.google-apps.folder' }),
    });
    if (!made.ok) throw new DriveError('drive-error', `Couldn't create the "${folderName}" folder (HTTP ${made.status}).`);
    id = (await made.json()).id;
  }
  await chrome.storage.local.set({ driveFolder: { id, name: folderName, clientId } });
  return id;
}

// ---------- choosing a folder ----------
// Uploads go to the main folder, to a folder made inside it, or (by type) to
// Sounds / Videos / Images / Fonts inside it. drive.file only lets SnapBox see folders
// it created itself, so these are the only folders it can offer.

const FOLDER_MIME = 'application/vnd.google-apps.folder';
const TYPE_FOLDERS = { audio: 'Sounds', video: 'Videos', image: 'Images', font: 'Fonts' };

// Folder lookups-then-creates take turns, so two quick uploads can't both
// decide "Videos doesn't exist yet" and make two of it.
let folderLock = Promise.resolve();
function withFolderLock(fn) {
  const run = folderLock.then(fn, fn);
  folderLock = run.catch(() => {});
  return run;
}

async function getTarget() {
  const { driveTarget } = await chrome.storage.local.get('driveTarget');
  return ['folder', 'byType'].includes(driveTarget?.mode) ? driveTarget : { mode: 'main' };
}

async function listSubfolders(token, parentId) {
  const q = `${driveQuote(parentId)} in parents and mimeType = '${FOLDER_MIME}' and trashed = false`;
  const res = await driveApi(token, `files?q=${encodeURIComponent(q)}&fields=files(id,name)&orderBy=name&pageSize=200&spaces=drive`);
  if (!res.ok) throw new DriveError('drive-error', `Couldn't list your SnapBox folders (HTTP ${res.status}).`);
  const folders = ((await res.json()).files || []).map(({ id, name }) => ({ id, name }));
  await chrome.storage.local.set({ driveSubfolders: folders }); // shown at once next time
  return folders;
}

async function createFolder(token, name, parentId) {
  const res = await driveApi(token, 'files?fields=id,name', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, mimeType: FOLDER_MIME, parents: [parentId] }),
  });
  if (!res.ok) throw new DriveError('drive-error', `Couldn't create the "${name}" folder (HTTP ${res.status}).`);
  const f = await res.json();
  return { id: f.id, name: f.name || name };
}

function cleanFolderName(name) {
  const clean = String(name || '').replace(/[\x00-\x1f]/g, '').trim().slice(0, 100);
  if (!clean) throw new DriveError('bad-name', 'Give the folder a name.');
  return clean;
}

/** Sets folderId and folderLabel on each job, from the chosen destination. */
async function resolveFolders(token, jobs) {
  const mainId = await driveFolderId(token);
  const { folderName } = await driveSettings();
  const target = await getTarget();
  if (target.mode === 'folder') {
    const res = await driveApi(token, `files/${encodeURIComponent(target.id)}?fields=id,name,trashed`);
    const f = res.ok ? await res.json() : null;
    if (f && !f.trashed) {
      for (const j of jobs) Object.assign(j, { folderId: f.id, folderLabel: `${folderName}/${f.name}` });
      return;
    }
    await chrome.storage.local.set({ driveTarget: { mode: 'main' } }); // deleted in Drive: back to the main folder
  }
  if (target.mode === 'byType') {
    await withFolderLock(async () => {
      const existing = await listSubfolders(token, mainId);
      const ids = {};
      for (const j of jobs) {
        const name = TYPE_FOLDERS[j.kind] || 'Other';
        ids[name] ||= existing.find((f) => f.name === name)?.id || (await createFolder(token, name, mainId)).id;
        Object.assign(j, { folderId: ids[name], folderLabel: `${folderName}/${name}` });
      }
    });
    return;
  }
  for (const j of jobs) Object.assign(j, { folderId: mainId, folderLabel: folderName });
}

// ---------- upload list ----------
// Kept in storage.session so the popup sees progress after being reopened, and
// so a suspended worker can pick up where it was when the next message wakes it.

let uploadChain = Promise.resolve();

function withUploads(fn) {
  uploadChain = uploadChain.then(async () => {
    const { driveUploads = {} } = await chrome.storage.session.get('driveUploads');
    const out = await fn(driveUploads);
    const ids = Object.keys(driveUploads);
    for (const id of ids.slice(0, Math.max(0, ids.length - MAX_UPLOADS_KEPT))) {
      if (['done', 'failed', 'stopped'].includes(driveUploads[id].state)) delete driveUploads[id];
    }
    await chrome.storage.session.set({ driveUploads });
    return out;
  });
  const result = uploadChain;
  uploadChain = uploadChain.catch(() => {});
  return result;
}

function announce(upload) {
  const { ruleId, ...visible } = upload;
  chrome.runtime.sendMessage({ type: 'drive-updated', upload: visible }).catch(() => {}); // popup may be closed
}

async function driveBusy() {
  const { driveUploads = {} } = await chrome.storage.session.get('driveUploads');
  return Object.values(driveUploads).some((u) => u.state === 'waiting' || u.state === 'uploading');
}

async function failAll(ids, error) {
  await withUploads((all) => {
    for (const id of ids) {
      if (!all[id] || all[id].state === 'stopped') continue;
      Object.assign(all[id], { state: 'failed', error });
      if (all[id].ruleId) removeRule(all[id].ruleId);
      announce(all[id]);
    }
  });
}

async function startDriveUploads(items) {
  const { clientId } = await driveSettings();
  if (!CLIENT_ID_RE.test(clientId)) {
    return { code: 'not-set-up', error: 'Add your Google client ID in SnapBox settings first.' };
  }
  const jobs = items
    .filter((it) => /^https?:/i.test(it?.url || ''))
    // DASH pieces are only joined by SnapBox Helper, on your computer.
    .filter((it) => findItem(it.url.split('#')[0])?.stream !== 'dash')
    .map((it) => ({
      id: crypto.randomUUID(),
      url: it.url.split('#')[0],
      name: String(it.filename || 'media').slice(0, 200),
      pageUrl: it.pageUrl || '',
      kind: ['audio', 'video', 'image', 'font'].includes(it.kind) ? it.kind : '',
      ...(it.kind === 'font' && ['ttf', 'otf'].includes(it.convert) && { convert: it.convert }),
      ...(findItem(it.url.split('#')[0])?.stream === 'hls' && { hls: findItem(it.url.split('#')[0]).hls }),
      state: 'waiting',
      sent: 0,
      total: null,
      startedAt: Date.now(),
    }));
  if (!jobs.length) {
    return { code: 'nothing', error: items.length ? "DASH streams can't be sent to Drive. Download them with SnapBox Helper." : 'Nothing to upload.' };
  }
  await withUploads((all) => { for (const j of jobs) { all[j.id] = j; announce(j); } });

  // Sign-in may open Google's window, which closes the popup: carry on regardless.
  (async () => {
    const ids = jobs.map((j) => j.id);
    try {
      const token = await getToken({ interactive: true });
      await resolveFolders(token, jobs);
      await withUploads((all) => { for (const j of jobs) if (all[j.id]) { all[j.id].folder = j.folderLabel; announce(all[j.id]); } });
      await ensureOffscreen();
      // Some may have been stopped while the sign-in window was open.
      const live = await withUploads((all) => jobs.filter((j) => all[j.id]?.state === 'waiting'));
      jobs.length = 0;
      jobs.push(...live);
      if (!jobs.length) return;
      for (const j of jobs) {
        const referer = j.pageUrl ? refererFor(j.url, j.pageUrl) : null;
        // A stream's pieces come from its whole host(s), not one address.
        j.ruleId = !referer ? null : j.hls ? await addHostRule(j.hls.hosts, referer) : await addRefererRule(j.url, referer);
      }
      // …or while the Referer rules were being added.
      const send = await withUploads((all) => jobs.filter((j) => {
        if (all[j.id]?.state === 'waiting') { all[j.id].ruleId = j.ruleId; return true; }
        if (j.ruleId) removeRule(j.ruleId);
        return false;
      }));
      if (!send.length) return;
      await toOffscreen({
        type: 'drive-start',
        token,
        jobs: send.map(({ id, url, name, folderId, hls, convert }) => ({ id, url, name, folderId, hls, convert })),
      });
    } catch (e) {
      console.warn('[SnapBox] Drive', e);
      await failAll(ids, String(e?.message || e));
    }
  })();
  return { queued: jobs.map(({ id, url }) => ({ id, url })) };
}

/** Progress from the offscreen page. */
async function onUploadProgress(msg) {
  await withUploads((all) => {
    const u = all[msg.id];
    if (!u || ['done', 'failed', 'stopped'].includes(u.state)) return; // e.g. a late progress note after Stop
    for (const k of ['state', 'sent', 'total', 'error', 'name']) if (msg[k] !== undefined) u[k] = msg[k];
    if (msg.file) {
      u.fileId = msg.file.id;
      // Only ever link to Google Drive itself.
      u.link = /^https:\/\/drive\.google\.com\//.test(msg.file.webViewLink || '')
        ? msg.file.webViewLink
        : `https://drive.google.com/file/d/${encodeURIComponent(msg.file.id)}/view`;
    }
    if (['done', 'failed', 'stopped'].includes(u.state) && u.ruleId) {
      removeRule(u.ruleId);
      u.ruleId = null;
    }
    announce(u);
  });
}

async function stopUpload(id) {
  if (await offscreenOpen()) await toOffscreen({ type: 'drive-cancel', id }).catch(() => {});
  await withUploads((all) => {
    const u = all[id];
    if (u && (u.state === 'waiting' || u.state === 'uploading')) {
      u.state = 'stopped';
      if (u.ruleId) { removeRule(u.ruleId); u.ruleId = null; }
      announce(u);
    }
  });
}

// After a browser restart nothing is uploading any more.
withUploads((all) => {
  for (const u of Object.values(all)) {
    if (u.state === 'waiting' || u.state === 'uploading') Object.assign(u, { state: 'failed', error: 'Stopped when the browser closed.' });
  }
}).catch(() => {});

// ---------- messages ----------

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (typeof msg?.type !== 'string' || !msg.type.startsWith('drive-') || msg.type === 'drive-updated') return false;
  if (msg.target === 'offscreen') return false; // ours, on its way to the offscreen page
  if (!fromExtensionPage(sender)) return false; // never for websites' content scripts

  const reply = (p) => {
    p.then(sendResponse, (e) => sendResponse({ error: String(e?.message || e), code: e?.code || 'error' }));
    return true;
  };

  switch (msg.type) {
    case 'drive-upload':
      return reply(startDriveUploads(Array.isArray(msg.items) ? msg.items : []));

    case 'drive-uploads':
      return reply(chrome.storage.session.get('driveUploads')
        .then(({ driveUploads = {} }) => Object.values(driveUploads).map(({ ruleId, ...u }) => u)));

    case 'drive-cancel':
      return reply(stopUpload(String(msg.id)).then(() => true));

    case 'drive-cancel-all':
      return reply((async () => {
        const { driveUploads = {} } = await chrome.storage.session.get('driveUploads');
        const active = Object.values(driveUploads).filter((u) => u.state === 'waiting' || u.state === 'uploading');
        for (const u of active) await stopUpload(u.id);
        return { stopped: active.length };
      })());

    // From the offscreen page.
    case 'drive-progress':
      if (!sender.url.endsWith('/offscreen.html')) return false;
      return reply(onUploadProgress(msg).then(() => true));

    case 'drive-token': // offscreen: the token expired mid-upload
      if (!sender.url.endsWith('/offscreen.html')) return false;
      return reply(forgetToken().then(() => getToken({ interactive: false })).then((token) => ({ token })));

    // From the settings page.
    case 'drive-status':
      return reply((async () => {
        const { clientId, ownClientId, folderName } = await driveSettings();
        const { driveConnected } = await chrome.storage.local.get('driveConnected');
        let account = null;
        let connected = false;
        if (driveConnected && CLIENT_ID_RE.test(clientId)) {
          try {
            const token = await getToken({ interactive: false });
            connected = true;
            account = await driveAccount(token).catch(() => null);
          } catch { /* needs connecting again */ }
        }
        return {
          ready: CLIENT_ID_RE.test(clientId),
          builtIn: !!builtInClientId(),
          builtInPublic: typeof SNAPBOX_GOOGLE_APP_PUBLIC === 'boolean' ? SNAPBOX_GOOGLE_APP_PUBLIC : true,
          ownClientId,
          folderName,
          redirectUri: chrome.identity.getRedirectURL(),
          connected,
          account,
          wasConnected: !!driveConnected,
        };
      })());

    case 'drive-save-settings':
      return reply((async () => {
        const clientId = String(msg.clientId || '').trim();
        const folderName = String(msg.folderName || '').trim().slice(0, 100) || DEFAULT_FOLDER;
        if (clientId && !CLIENT_ID_RE.test(clientId)) {
          throw new DriveError('bad-client-id', 'That doesn\'t look like a Google client ID. It ends in ".apps.googleusercontent.com".');
        }
        const before = await driveSettings();
        await chrome.storage.local.set({ driveClientId: clientId, driveFolderName: folderName });
        const after = await driveSettings();
        // Folders chosen in the popup live inside the old main folder.
        if (before.folderName !== after.folderName) await chrome.storage.local.remove(['driveTarget', 'driveSubfolders']);
        if (before.clientId !== after.clientId) await disconnect(); // another Google app: start over
        return { ok: true };
      })());

    case 'drive-connect':
      return reply((async () => {
        await forgetToken();
        const token = await signIn({ interactive: true });
        await driveFolderId(token);
        return { ok: true, account: await driveAccount(token).catch(() => null) };
      })());

    // From the popup's folder menu. Never opens Google's window.
    case 'drive-folders':
      return reply((async () => {
        const { folderName } = await driveSettings();
        const { driveSubfolders = [] } = await chrome.storage.local.get('driveSubfolders');
        const base = { mainName: folderName, target: await getTarget(), folders: driveSubfolders };
        if (msg.cachedOnly) return base;
        const token = await getToken({ interactive: false });
        const folders = await listSubfolders(token, await driveFolderId(token));
        return { ...base, target: await getTarget(), folders };
      })());

    case 'drive-create-folder':
      return reply((async () => {
        const name = cleanFolderName(msg.name);
        const token = await getToken({ interactive: false });
        const mainId = await driveFolderId(token);
        const folder = await withFolderLock(async () => {
          const existing = await listSubfolders(token, mainId);
          return existing.find((f) => f.name.toLowerCase() === name.toLowerCase()) || createFolder(token, name, mainId);
        });
        await chrome.storage.local.set({ driveTarget: { mode: 'folder', id: folder.id, name: folder.name } });
        const { folderName } = await driveSettings();
        return { mainName: folderName, target: await getTarget(), folders: await listSubfolders(token, mainId) };
      })());

    case 'drive-set-target':
      return reply((async () => {
        const t = msg.target || {};
        const target = t.mode === 'folder' && typeof t.id === 'string' && t.id
          ? { mode: 'folder', id: t.id, name: String(t.name || '').slice(0, 100) }
          : t.mode === 'byType' ? { mode: 'byType' } : { mode: 'main' };
        await chrome.storage.local.set({ driveTarget: target });
        return { target };
      })());

    case 'drive-disconnect':
      return reply(disconnect().then(() => ({ ok: true })));
  }
  return false;
});
