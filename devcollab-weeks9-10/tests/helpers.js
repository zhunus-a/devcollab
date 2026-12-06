'use strict';
// Shared helpers for the security and multi-instance tests.

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { WebSocket } = require('ws');

function client(base) {
  async function request(method, url, body, cookie, extraHeaders = {}) {
    const headers = { ...extraHeaders };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (cookie) headers.Cookie = cookie;
    return fetch(base + url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  async function status(method, url, body, cookie) {
    const response = await request(method, url, body, cookie);
    await response.arrayBuffer();
    return response.status;
  }

  async function json(method, url, body, cookie) {
    const response = await request(method, url, body, cookie);
    return { status: response.status, data: await response.json().catch(() => null) };
  }

  async function login(username, password = 'Password123!') {
    const registered = await request('POST', '/api/auth/register', { username, password });
    await registered.arrayBuffer();
    const response = await request('POST', '/api/auth/login', { username, password });
    assert.equal(response.status, 200, 'login ' + username);
    const { user } = await response.json();
    return { cookie: response.headers.get('set-cookie').split(';')[0], id: user.id, username };
  }

  function ws(pathAndQuery, cookie, origin = base) {
    const headers = { Origin: origin };
    if (cookie) headers.Cookie = cookie;
    const socket = new WebSocket(base.replace('http:', 'ws:') + pathAndQuery, { headers });
    socket.on('error', () => {});
    socket.received = [];
    socket.on('message', raw => socket.received.push(JSON.parse(raw.toString())));
    return socket;
  }

  return { base, request, status, json, login, ws };
}

// Resolves with the HTTP status if the handshake is refused, 101 if accepted.
function handshake(socket) {
  return new Promise((resolve, reject) => {
    socket.once('unexpected-response', (_, response) => {
      response.resume();
      resolve(response.statusCode);
    });
    socket.once('open', () => resolve(101));
    socket.once('error', reject);
  });
}

function waitFor(socket, predicate, timeout = 4000) {
  const test = typeof predicate === 'string' ? data => data.type === predicate : predicate;
  const already = socket.received.find(test);
  if (already) return Promise.resolve(already);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off('message', handler);
      reject(new Error('Timeout waiting for message'));
    }, timeout);
    function handler(raw) {
      const data = JSON.parse(raw.toString());
      if (test(data)) {
        clearTimeout(timer);
        socket.off('message', handler);
        resolve(data);
      }
    }
    socket.on('message', handler);
  });
}

function waitClose(socket, timeout = 4000) {
  if (socket.readyState === WebSocket.CLOSED) return Promise.resolve({ code: socket.closeCode });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timeout waiting for close')), timeout);
    socket.once('close', (code, reason) => {
      clearTimeout(timer);
      socket.closeCode = code;
      resolve({ code, reason: reason.toString() });
    });
  });
}

// Starts server/index.js in a child process (a separate "instance").
async function spawnServer(env = {}) {
  const port = 30000 + Math.floor(Math.random() * 25000);
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: path.resolve(__dirname, '..'),
    env: { ...process.env, PORT: String(port), SKIP_MIGRATIONS: '1', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try {
      const response = await fetch(base + '/api/health');
      if (response.ok) {
        child.output = () => output;
        const stop = async () => {
          if (child.exitCode !== null || child.signalCode !== null) return;
          const exited = new Promise(resolve => child.once('exit', resolve));
          child.kill('SIGTERM');
          await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 3000))]);
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        };
        return { child, proc: child, base, url: base, stop };
      }
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  child.kill();
  throw new Error('Server did not start:\n' + output);
}

module.exports = { client, handshake, waitFor, waitClose, spawnServer };
