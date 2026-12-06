'use strict';

let liveCollab = null;

function liveStatus(message) {
  document.querySelector('#liveEditingStatus')
    .textContent = message;
}

function liveSend(session, data) {
  if (
    liveCollab === session &&
    session.socket?.readyState === WebSocket.OPEN
  ) {
    session.socket.send(JSON.stringify(data));
  }
}

function liveEncode(update) {
  let binary = '';

  for (const byte of update) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary);
}

function liveDecode(update) {
  return Uint8Array.from(
    atob(update),
    character => character.charCodeAt(0)
  );
}

function liveRefreshControls() {
  const active = Boolean(liveCollab);

  const button = document.querySelector(
    '#liveEditingButton'
  );

  button.classList.toggle('live-active', active);

  button.textContent = active
    ? 'Stop Live Editing'
    : 'Live Editing';

  document.querySelector('#saveCode').disabled =
    active || !editorSession?.draft || editorSession.saving;

  document.querySelectorAll('[data-file]')
    .forEach(button => {
      button.disabled = active ||
        !editorSession?.draft ||
        editorSession.saving;
    });

  if (monacoEditor && active) {
    monacoEditor.updateOptions({
      readOnly: !liveCollab.ready
    });
  }
}

function liveApplyDocument(session) {
  if (liveCollab !== session ||
      editorSession !== session.editorSession) return;

  const value = session.text.toString();

  monacoSyncing = true;

  try {
    const model = monacoEditor.getModel();

    if (model.getValue() !== value) {
      const before = model.getValue();

      let start = 0;

      while (
        start < before.length &&
        start < value.length &&
        before[start] === value[start]
      ) {
        start++;
      }

      let endBefore = before.length;
      let endAfter = value.length;

      while (
        endBefore > start &&
        endAfter > start &&
        before[endBefore - 1] === value[endAfter - 1]
      ) {
        endBefore--;
        endAfter--;
      }

      const from = model.getPositionAt(start);
      const to = model.getPositionAt(endBefore);

      model.applyEdits([{
        range: new monaco.Range(
          from.lineNumber,
          from.column,
          to.lineNumber,
          to.column
        ),
        text: value.slice(start, endAfter),
        forceMoveMarkers: true
      }]);
    }

    editorSession.draft[session.file] = value;
    document.querySelector('#codeContent').value = value;

  } finally {
    monacoSyncing = false;
  }
}

function liveCursor(session, data) {
  if (liveCollab !== session) return;

  const model = monacoEditor.getModel();

  const position = model.validatePosition({
    lineNumber: data.line,
    column: data.column
  });

  let cursor = session.cursors.get(data.user.id);

  if (!cursor) {
    const node = document.createElement('div');

    node.className = 'live-cursor-marker';

    node.style.borderColor = data.user.color;

    const label = document.createElement('span');

    label.className = 'live-cursor-name';
    label.style.background = data.user.color;
    label.textContent = data.user.username;

    node.append(label);

    cursor = {
      position,
      widget: {
        getId: () => 'live-cursor-' + data.user.id,
        getDomNode: () => node,
        getPosition: () => ({
          position: cursor.position,
          preference: [
            monaco.editor.ContentWidgetPositionPreference.EXACT
          ]
        })
      }
    };

    session.cursors.set(data.user.id, cursor);

    monacoEditor.addContentWidget(cursor.widget);
  }

  cursor.position = position;

  monacoEditor.layoutContentWidget(cursor.widget);
}

function liveRemoveCursor(session, id) {
  const cursor = session.cursors.get(id);

  if (!cursor) return;

  monacoEditor.removeContentWidget(cursor.widget);

  session.cursors.delete(id);
}

async function stopLiveCollab(force = false) {
  const session = liveCollab;

  if (!session) return true;

  if (!force && session.pending > 0) {
    alert('Changes are still syncing. Please try again.');
    return false;
  }

  liveCollab = null;

  session.changeListener?.dispose();
  session.cursorListener?.dispose();

  for (const id of session.cursors.keys()) {
    liveRemoveCursor(session, id);
  }

  session.socket?.close();
  session.doc.destroy();

  liveStatus('');

  if (editorSession === session.editorSession) {
    // Keep the editor locked while reloading saved state.
    editorSession.saving = true;
    updateEditorControls();

    try {
      const saved = await api(editorSession.url);

      if (editorSession === session.editorSession) {
        editorSession.revision = saved.revision;
        editorSession.base = fileSnapshot(saved.files);
        editorSession.draft = { ...editorSession.base };

        syncMonaco();
      }

    } catch (error) {
      liveStatus('Could not refresh saved code: ' + error.message);

    } finally {
      if (editorSession === session.editorSession) {
        editorSession.saving = false;
        updateEditorControls();
      }
    }
  }

  liveRefreshControls();

  return true;
}

async function startLiveCollab() {
  if (liveCollab) {
    await stopLiveCollab();
    return;
  }

  if (!editorSession?.draft || editorSession.saving) {
    return;
  }

  // Mirrors the server rule (the server refuses viewers at the handshake).
  if (typeof canEditProject === 'function' && !canEditProject()) {
    alert('Viewers have read-only access and cannot use Live Editing.');
    return;
  }

  if (!window.DevCollabY) {
    throw new Error('Yjs library is unavailable.');
  }

  await setupMonaco();

  if (!monacoEditor) {
    throw new Error('Monaco Editor is unavailable.');
  }

  if (fileKeys.some(
    key => editorSession.draft[key] !== editorSession.base[key]
  )) {
    alert('Save your current changes before starting Live Editing.');
    return;
  }

  const saved = await api(editorSession.url);

  if (typeof saved.files[currentFile] !== 'string') {
    alert('Initialize project files using Save before Live Editing.');
    return;
  }

  const Y = window.DevCollabY;
  const doc = new Y.Doc();

  const session = {
    doc,
    text: doc.getText('code'),
    editorSession,
    file: currentFile,
    projectId: currentProject.id,
    cursors: new Map(),
    ready: false,
    pending: 0,
    lastCursor: 0
  };

  liveCollab = session;

  liveRefreshControls();
  liveStatus('Connecting...');

  const protocol = location.protocol === 'https:'
    ? 'wss:'
    : 'ws:';

  const socket = new WebSocket(
    protocol + '//' + location.host +
    '/ws/collab?projectId=' +
    encodeURIComponent(session.projectId) +
    '&file=' +
    encodeURIComponent(session.file)
  );

  session.socket = socket;

  doc.on('update', (update, origin) => {
    if (origin === 'remote') return;

    session.pending++;

    liveStatus('Syncing...');

    liveSend(session, {
      type: 'update',
      update: liveEncode(update)
    });
  });

  socket.onmessage = event => {
    if (liveCollab !== session) return;

    try {
      const data = JSON.parse(event.data);

      if (data.type === 'init') {
        Y.applyUpdate(
          doc,
          liveDecode(data.update),
          'remote'
        );

        session.self = data.self;
        session.ready = true;

        liveApplyDocument(session);
        liveRefreshControls();

        session.changeListener =
          monacoEditor.onDidChangeModelContent(event => {

            if (
              liveCollab !== session ||
              !session.ready ||
              monacoSyncing
            ) return;

            doc.transact(() => {

              const changes = [...event.changes]
                .sort((a, b) => b.rangeOffset - a.rangeOffset);

              for (const change of changes) {

                if (change.rangeLength) {
                  session.text.delete(
                    change.rangeOffset,
                    change.rangeLength
                  );
                }

                if (change.text) {
                  session.text.insert(
                    change.rangeOffset,
                    change.text
                  );
                }
              }

            }, 'local');
          });

        session.cursorListener =
          monacoEditor.onDidChangeCursorPosition(event => {

            if (Date.now() - session.lastCursor < 80) return;

            session.lastCursor = Date.now();

            liveSend(session, {
              type: 'cursor',
              line: event.position.lineNumber,
              column: event.position.column
            });
          });

        liveStatus('Live · Synced');

      } else if (data.type === 'update') {

        Y.applyUpdate(
          doc,
          liveDecode(data.update),
          'remote'
        );

        liveApplyDocument(session);

      } else if (data.type === 'presence') {

        session.users = data.users.length;

        liveStatus(
          'Live · ' + session.users + ' developers' +
          (session.pending ? ' · Syncing...' : '')
        );

      } else if (data.type === 'cursor') {

        liveCursor(session, data);

      } else if (data.type === 'participant-left') {

        liveRemoveCursor(session, data.id);

      } else if (data.type === 'ack') {

        session.pending = Math.max(0, session.pending - 1);

        liveStatus(
          session.pending
            ? 'Syncing...'
            : 'Live · ' + (session.users || 1) +
              ' developers · Saved'
        );

      } else if (data.type === 'error') {

        liveStatus(data.message);
      }

    } catch (error) {
      console.error(error);
      liveStatus('Sync error: ' + error.message);
      socket.close();
    }
  };

  socket.onerror = () => {
    liveStatus('Connection error');
  };

  socket.onclose = () => {
    if (liveCollab !== session) return;

    // Preserve the local draft if the connection is lost.
    session.changeListener?.dispose();
    session.cursorListener?.dispose();

    session.ready = false;

    monacoEditor.updateOptions({ readOnly: true });

    liveStatus(
      'Disconnected · Copy unsynced code before leaving'
    );
  };
}

document.querySelector('#liveEditingButton')
  .addEventListener('click', async () => {
    try {
      await startLiveCollab();
    } catch (error) {
      alert(error.message);
    }
  });

window.addEventListener('beforeunload', event => {
  if (liveCollab?.pending) {
    event.preventDefault();
    event.returnValue = '';
  }
});
