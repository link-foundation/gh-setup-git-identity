"""Run with dbus-run-session -- python3 experiments/issue-39-secret-service.py.
Requires dbus-next, dbus-send and Bun. Uses an isolated bus and a fake collection.
"""
import asyncio
import os
from dbus_next.aio import MessageBus
from dbus_next.service import ServiceInterface, method, dbus_property
from dbus_next.constants import PropertyAccess

root = '/org/freedesktop/secrets'
path = root + '/collection/kdewallet'


class Wallet(ServiceInterface):
    locked = True

    @dbus_property(access=PropertyAccess.READ)
    def Locked(self) -> 'b':
        return self.locked


wallet = Wallet('org.freedesktop.Secret.Collection')


class Secrets(ServiceInterface):
    @method()
    def ReadAlias(self, alias: 's') -> 'o':
        assert alias == 'default'
        return path

    @method()
    def Unlock(self, paths: 'ao') -> 'aoo':
        assert paths == [path]
        wallet.locked = False
        return [paths, '/']


async def main():
    bus = await MessageBus().connect()
    bus.export(root, Secrets('org.freedesktop.Secret.Service'))
    bus.export(path, wallet)
    await bus.request_name('org.kde.kwalletd6')
    await bus.request_name('org.freedesktop.secrets')
    proc = await asyncio.create_subprocess_exec('bun', '-e', """
        import { inspectWallet, unlock } from './src/keyring.js';
        const state = inspectWallet();
        console.log(state);
        if (!state.running || state.status !== 'locked') process.exit(1);
        const result = await unlock(state);
        console.log(result);
        if (result.status !== 'unlocked') process.exit(1);
    """, env={**os.environ, 'PAM_KWALLET5_LOGIN': ''})
    assert await proc.wait() == 0
    bus.disconnect()


asyncio.run(main())
