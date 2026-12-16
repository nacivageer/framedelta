/**
 * Test-only child process for deterministic lock interleavings.
 *
 * Parent starts one process per contender, drives named hooks with IPC messages,
 * and controls when a holder leaves its critical section. No sleep-based guessing
 * is used inside the lock code.
 */
import { withOutLock } from '../../lock.js';

const cfg = JSON.parse(process.argv[2]);
const received = [];
const waiting = [];

process.on('message', (message) => {
  const index = waiting.findIndex((waiter) => waiter.predicate(message));
  if (index >= 0) {
    const [waiter] = waiting.splice(index, 1);
    waiter.resolve(message);
  } else {
    received.push(message);
  }
});

function waitFor(predicate) {
  const index = received.findIndex(predicate);
  if (index >= 0) return Promise.resolve(received.splice(index, 1)[0]);
  return new Promise((resolve) => { waiting.push({ predicate, resolve }); });
}

function send(message) {
  if (typeof process.send === 'function') process.send(message);
}

function finish(type, payload) {
  const write = (callback) => {
    if (typeof process.send === 'function') process.send({ type, ...payload }, callback);
    else callback();
  };
  write(() => process.exit(0));
}

const hooks = {};
for (const name of cfg.hooks ?? []) {
  hooks[name] = async (detail) => {
    send({ type: 'hook', name, pid: process.pid, detail: detail ?? null });
    await waitFor((message) => message.type === 'resume' && message.name === name);
  };
}

try {
  const result = await withOutLock(cfg.outDir, async (lock) => {
    send({ type: 'enter', pid: process.pid, token: lock.token });
    await waitFor((message) => message.type === 'release');
    send({ type: 'exit', pid: process.pid, token: lock.token });
    return { ok: true };
  }, {
    hooks,
    timeoutMs: cfg.timeoutMs ?? 15_000,
    pollMs: cfg.pollMs ?? 15,
  });
  finish('done', { pid: process.pid, result });
} catch (error) {
  finish('error', {
    pid: process.pid,
    code: error?.code ?? null,
    message: String(error?.message ?? error),
  });
}
