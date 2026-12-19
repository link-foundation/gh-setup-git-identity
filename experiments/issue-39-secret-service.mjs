// Run with dbus-run-session -- bun experiments/issue-39-secret-service.mjs.
// Install @particle/dbus-next for this experiment only. With a command argument
// model a competing locked provider with no KDE name.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import dbus from '@particle/dbus-next';

const bus = dbus.sessionBus();
const path = '/org/freedesktop/secrets/collection/kdewallet';
const command = process.argv.slice(2);
let locked = true;
bus.addMethodHandler((message) => {
  function reply(signature, body) {
    bus.send(dbus.Message.newMethodReturn(message, signature, body));
    return true;
  }
  switch (message.member) {
    case 'Get':
      if (message.body[1] === 'Collections') return reply('v', [new dbus.Variant('ao', [path])]);
      assert.equal(message.body[1], 'Locked');
      return reply('v', [new dbus.Variant('b', locked)]);
    case 'ReadAlias':
      assert.equal(message.body[0], 'default');
      return reply('o', [path]);
    case 'Unlock':
      assert.deepEqual(message.body[0], [path]);
      locked = false;
      return reply('aoo', [[path], '/']);
    default:
      return false;
  }
});
await bus.requestName('org.freedesktop.secrets');
if (!command.length) {
  // Never send the caller's pending PAM session to the simulated daemon.
  delete process.env.PAM_KWALLET5_LOGIN;
  process.env.XDG_RUNTIME_DIR = '/dev/null';
  await bus.requestName('org.kde.kwalletd6');
  command.push('bun', '-e', `
    import { inspectWallet, unlock } from './src/keyring.js';
    const state = inspectWallet();
    if (!state.running || state.status !== 'locked') process.exit(1);
    if ((await unlock(state)).status !== 'unlocked') process.exit(1);
  `);
}
const child = spawn(command[0], command.slice(1), { stdio: 'inherit' });
const [status] = await once(child, 'exit');
bus.disconnect();
assert.equal(locked, process.argv.length > 2);
process.exitCode = status ?? 1;
