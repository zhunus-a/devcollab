'use strict';

let meeting = null;

function meetingElement(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text) element.textContent = text;
  return element;
}

function meetingButton(text, action, className = '') {
  const button = meetingElement(
    'button',
    'meeting-button ' + className,
    text
  );

  button.type = 'button';

  button.onclick = async () => {
    button.disabled = true;

    try {
      await action();
    } catch (error) {
      alert(error.message);
    } finally {
      button.disabled = false;
    }
  };

  return button;
}

function meetingSend(session, data) {
  if (
    meeting === session &&
    session.socket?.readyState === WebSocket.OPEN
  ) {
    session.socket.send(JSON.stringify(data));
  }
}

function meetingStatus(session, text) {
  if (meeting === session) {
    session.status.textContent = text;
  }
}

function meetingTile(session, id, name, stream, local) {
  const tile = meetingElement('div', 'meeting-tile');

  const video = document.createElement('video');
  video.autoplay = true;
  video.playsInline = true;
  video.muted = local;
  video.srcObject = stream;

  const label = meetingElement(
    'div',
    'meeting-name',
    name + (local ? ' (You)' : '')
  );

  tile.append(video, label);
  session.grid.append(tile);

  video.play().catch(() => {
    video.controls = !local;
  });

  return { tile, video, label };
}


function meetingSetSpotlight(view, active) {
  if (!view?.tile) return;

  view.tile.classList.toggle('screen-share', active);

  const grid = view.tile.parentElement;

  if (grid && active) {
    grid.prepend(view.tile);
  }
}

function meetingMediaState(session) {
  meetingSend(session, {
    type: 'media-state',
    camera: session.camera?.enabled === true,
    microphone: session.microphone?.enabled === true,
    screen: Boolean(session.screen)
  });
}

function meetingRemovePeer(session, id) {
  const peer = session.peers.get(id);
  if (!peer) return;

  peer.pc.close();
  peer.view.tile.remove();
  session.peers.delete(id);
  meetingCount(session);
}

function meetingCount(session) {
  session.count.textContent =
    (session.peers.size + 1) + ' participant(s)';
}

async function meetingPeer(session, person) {
  if (meeting !== session) return;

  if (session.peers.has(person.id)) {
    return session.peers.get(person.id);
  }

  const pc = new RTCPeerConnection({
    iceServers: [
      { urls: 'stun:stun.l.google.com:19302' }
    ]
  });

  const remoteStream = new MediaStream();

  const view = meetingTile(
    session,
    person.id,
    person.username,
    remoteStream,
    false
  );

  const peer = {
    pc,
    view,
    username: person.username,
    candidates: []
  };

  session.peers.set(person.id, peer);

  peer.audio = pc.addTransceiver(
    session.microphone || 'audio',
    { direction: 'sendrecv' }
  ).sender;

  peer.video = pc.addTransceiver(
    session.screen || session.camera || 'video',
    { direction: 'sendrecv' }
  ).sender;

  pc.ontrack = event => {
    if (!remoteStream.getTracks().includes(event.track)) {
      remoteStream.addTrack(event.track);
    }

    view.video.play().catch(() => {
      view.video.controls = true;
    });
  };

  pc.onicecandidate = event => {
    if (!event.candidate) return;

    meetingSend(session, {
      type: 'signal',
      target: person.id,
      signal: {
        type: 'candidate',
        candidate: event.candidate.toJSON()
      }
    });
  };

  pc.onconnectionstatechange = () => {
    view.label.textContent =
      person.username + ' · ' + pc.connectionState;
  };

  meetingCount(session);

  return peer;
}

async function meetingOffer(session, person) {
  if (person.id === session.self.id) return;

  const peer = await meetingPeer(session, person);
  if (!peer) return;

  // Only one side creates the offer.
  if (session.self.id > person.id) return;

  if (peer.pc.localDescription) return;

  const offer = await peer.pc.createOffer();
  await peer.pc.setLocalDescription(offer);

  meetingSend(session, {
    type: 'signal',
    target: person.id,
    signal: {
      type: 'offer',
      description: peer.pc.localDescription.toJSON()
    }
  });
}

async function meetingSignal(session, data) {
  const peer = await meetingPeer(session, data.from);
  if (!peer) return;

  const pc = peer.pc;
  const signal = data.signal;

  if (signal.type === 'candidate') {
    if (pc.remoteDescription) {
      await pc.addIceCandidate(signal.candidate);
    } else {
      peer.candidates.push(signal.candidate);
    }

    return;
  }

  if (!['offer', 'answer'].includes(signal.type)) return;

  await pc.setRemoteDescription(signal.description);

  for (const candidate of peer.candidates.splice(0)) {
    await pc.addIceCandidate(candidate);
  }

  if (signal.type === 'offer') {
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);

    meetingSend(session, {
      type: 'signal',
      target: data.from.id,
      signal: {
        type: 'answer',
        description: pc.localDescription.toJSON()
      }
    });
  }
}

async function meetingHandle(session, data) {
  if (meeting !== session) return;

  if (data.type === 'joined') {
    session.self = data.self;

    meetingStatus(session, 'Connected');

    if (document.querySelector('[data-tab="meeting"].active')) {
      renderMeeting(document.querySelector('#panelContent'));
    }


    session.controls.hidden = false;

    for (const person of data.participants) {
      await meetingOffer(session, person);
    }

    meetingMediaState(session);

  } else if (data.type === 'participant-joined') {
    await meetingOffer(session, data.participant);
    meetingMediaState(session);

  } else if (data.type === 'participant-left') {
    meetingRemovePeer(session, data.id);

  } else if (data.type === 'signal') {
    await meetingSignal(session, data);

  } else if (data.type === 'media-state') {
    const peer = session.peers.get(data.id);

    if (peer) {
      peer.view.label.textContent =
        peer.username +
        (data.microphone ? '' : ' · Mic off') +
        (data.screen ? ' · Sharing screen' : '');

      meetingSetSpotlight(peer.view, Boolean(data.screen));

    }

  } else if (data.type === 'error') {
    meetingStatus(session, data.message);
  }
}

function meetingUpdateLocal(session) {
  const tracks = [
    session.microphone,
    session.screen || session.camera
  ].filter(Boolean);

  session.localView.video.srcObject =
    new MediaStream(tracks);
}

async function meetingToggleMic(session) {
  if (meeting !== session) return;

  if (!session.microphone) {
    throw new Error('Microphone is unavailable. Rejoin to enable it.');
  }

  session.microphone.enabled =
    !session.microphone.enabled;

  session.micButton.textContent =
    session.microphone.enabled ? 'Mute' : 'Unmute';

  meetingMediaState(session);
}

async function meetingToggleCamera(session) {
  if (meeting !== session) return;

  if (!session.camera) {
    throw new Error('Camera is unavailable. Rejoin to enable it.');
  }

  session.camera.enabled = !session.camera.enabled;

  session.cameraButton.textContent =
    session.camera.enabled ? 'Camera off' : 'Camera on';

  meetingMediaState(session);
}

async function meetingReplaceVideo(session, track) {
  await Promise.all(
    [...session.peers.values()].map(
      peer => peer.video.replaceTrack(track || null)
    )
  );
}

async function meetingStopScreen(session) {
  if (meeting !== session || !session.screen) return;

  const screen = session.screen;

  await meetingReplaceVideo(session, session.camera);

  session.screen = null;
  screen.stop();

  session.shareButton.textContent = 'Share screen';
  meetingSetSpotlight(session.localView, false);


  meetingUpdateLocal(session);
  meetingMediaState(session);
}

async function meetingShareScreen(session) {
  if (meeting !== session) return;

  if (session.screen) {
    await meetingStopScreen(session);
    return;
  }

  if (!navigator.mediaDevices?.getDisplayMedia) {
    throw new Error('Screen sharing is unavailable in this browser.');
  }

  const stream = await navigator.mediaDevices.getDisplayMedia({
    video: true,
    audio: false
  });

  const track = stream.getVideoTracks()[0];

  if (meeting !== session) {
    stream.getTracks().forEach(track => track.stop());
    return;
  }

  session.screen = track;

  try {
    await meetingReplaceVideo(session, track);
  } catch (error) {
    session.screen = null;
    track.stop();

    await meetingReplaceVideo(session, session.camera);
    throw error;
  }

  track.onended = () => {
    meetingStopScreen(session).catch(console.error);
  };

  session.shareButton.textContent = 'Stop sharing';
  meetingSetSpotlight(session.localView, true);


  meetingUpdateLocal(session);
  meetingMediaState(session);
}

function stopMeeting() {
  const session = meeting;
  meeting = null;

  if (!session) return;

  for (const peer of session.peers.values()) {
    peer.pc.close();
  }

  session.peers.clear();

  if (session.socket) session.socket.close();

  [
    session.camera,
    session.microphone,
    session.screen
  ].filter(Boolean).forEach(track => track.stop());

  session.root.remove();
}

async function startMeeting(project, user, cameraEnabled) {
  stopMeeting();

  const root = meetingElement('div', 'meeting-room');

  const status = meetingElement(
    'div', 'meeting-status', 'Requesting permissions...'
  );

  const count = meetingElement(
    'div', 'meeting-count', '1 participant'
  );

  const grid = meetingElement('div', 'meeting-grid');
  const controls = meetingElement('div', 'meeting-controls');

  controls.hidden = true;

  const session = {
    root,
    status,
    count,
    grid,
    controls,
    projectId: project.id,
    peers: new Map(),
    camera: null,
    microphone: null,
    screen: null
  };

  meeting = session;

  root.append(status, count, grid, controls);

  const host = document.querySelector('#meetingHost');
  host.replaceChildren(root);
  host.hidden = false;

  try {
    if (navigator.mediaDevices?.getUserMedia) {
      try {
        const stream =
          await navigator.mediaDevices.getUserMedia({
            video: cameraEnabled,
            audio: true
          });

        if (meeting !== session) {
          stream.getTracks().forEach(track => track.stop());
          return;
        }

        session.camera = stream.getVideoTracks()[0] || null;
        session.microphone = stream.getAudioTracks()[0] || null;

      } catch (error) {
        console.warn(error);
        meetingStatus(session, 'Joining without camera or microphone');
      }
    }

    if (meeting !== session) return;

    session.localView = meetingTile(
      session,
      'local',
      user.username,
      new MediaStream(
        [session.camera, session.microphone].filter(Boolean)
      ),
      true
    );

    session.micButton = meetingButton(
      session.microphone ? 'Mute' : 'Mic unavailable',
      () => meetingToggleMic(session)
    );

    session.cameraButton = meetingButton(
      session.camera ? 'Camera off' : 'Camera unavailable',
      () => meetingToggleCamera(session)
    );

    session.shareButton = meetingButton(
      'Share screen',
      () => meetingShareScreen(session)
    );

    controls.append(
      session.micButton,
      session.cameraButton,
      session.shareButton,
      meetingButton('Leave', () => {
        stopMeeting();

        if (document.querySelector('[data-tab="meeting"].active')) {
          renderMeeting(document.querySelector('#panelContent'));
        }
      }, 'meeting-leave')
    );

    const protocol =
      location.protocol === 'https:' ? 'wss:' : 'ws:';

    const socket = new WebSocket(
      protocol + '//' + location.host +
      '/ws/meeting?projectId=' +
      encodeURIComponent(project.id)
    );

    session.socket = socket;

    socket.onopen = () => {
      meetingSend(session, { type: 'join' });
    };

    let queue = Promise.resolve();

    socket.onmessage = event => {
      queue = queue
        .then(() => meetingHandle(session, JSON.parse(event.data)))
        .catch(error => {
          console.error(error);
          meetingStatus(session, error.message);
        });
    };

    socket.onerror = () => {
      meetingStatus(session, 'Connection error');
    };

    socket.onclose = () => {
      if (meeting !== session) return;

      stopMeeting();

      if (document.querySelector('[data-tab="meeting"].active')) {
        renderMeeting(document.querySelector('#panelContent'));
      }
    };

  } catch (error) {
    if (meeting === session) stopMeeting();
    throw error;
  }
}

function renderMeeting(panel) {
  panel.replaceChildren();

  const title = meetingElement('h3', '', 'Project Meeting');
  const description = meetingElement(
    'p',
    'muted',
    'Collaborate with your teammates using video and audio.'
  );

  panel.append(title, description);

  if (meeting) {
    panel.append(
      meetingElement('p', 'meeting-status', 'Meeting in progress')
    );

    return;
  }

  panel.append(
    meetingButton('Join with camera', async () => {
      await startMeeting(currentProject, currentUser, true);
    }),
    meetingButton('Join with audio only', async () => {
      await startMeeting(currentProject, currentUser, false);
    })
  );
}

window.addEventListener('pagehide', stopMeeting);
