// One terminal unlock of an existing collection. gnome-keyring-daemon
// --unlock only targets "login" and can create it, shadowing a saved login in
// Default_keyring. Use GNOME's collection-specific method over libsecret's
// encrypted session, always addressing the unique owner checked by the CLI.
import { dlopen } from 'bun:ffi';
import { spawnSync } from 'node:child_process';

function unlock(owner, collection) {
  if (!process.stdin.isTTY || !process.getuid() || process.getuid() !== process.geteuid()) return false;
  const { symbols: lib } = dlopen('libsecret-1.so.0', {
    secret_service_get_sync: { args: ['i32', 'ptr', 'ptr'], returns: 'ptr' },
    secret_service_get_session_algorithms: { args: ['ptr'], returns: 'cstring' },
    secret_value_new: { args: ['ptr', 'i64', 'ptr'], returns: 'ptr' },
    secret_value_unref: { args: ['ptr'], returns: 'void' },
    secret_service_encode_dbus_secret: { args: ['ptr', 'ptr'], returns: 'ptr' },
    g_dbus_proxy_get_name_owner: { args: ['ptr'], returns: 'cstring' },
    g_dbus_proxy_get_connection: { args: ['ptr'], returns: 'ptr' },
    g_variant_new_object_path: { args: ['ptr'], returns: 'ptr' },
    g_variant_new_tuple: { args: ['ptr', 'u64'], returns: 'ptr' },
    g_dbus_connection_call_sync: {
      args: ['ptr', 'ptr', 'ptr', 'ptr', 'ptr', 'ptr', 'ptr', 'i32', 'i32', 'ptr', 'ptr'], returns: 'ptr'
    }
  });
  const str = (text) => Buffer.from(text + '\0');
  const service = lib.secret_service_get_sync(2 /* SECRET_SERVICE_OPEN_SESSION */, null, null);
  if (!service || String(lib.g_dbus_proxy_get_name_owner(service)) !== owner) return false;
  const algorithm = String(lib.secret_service_get_session_algorithms(service));
  if (!algorithm.startsWith('dh-')) return false;

  const prompt = spawnSync('/usr/bin/systemd-ask-password', [
    '--timeout=50', '--echo=no', '-n', 'GNOME Keyring password for the saved GitHub login:'
  ], { stdio: ['inherit', 'pipe', 'inherit'] });
  if (prompt.signal === 'SIGINT' || prompt.status === 130) process.exit(130);
  const bytes = prompt.stdout;
  let value;
  try {
    if (prompt.status !== 0 || !bytes?.length) return false;
    value = lib.secret_value_new(bytes, bytes.length, str('text/plain'));
  } finally {
    bytes?.fill(0);
  }
  if (!value) return false;
  const encoded = lib.secret_service_encode_dbus_secret(service, value);
  lib.secret_value_unref(value);
  if (!encoded) return false;

  const path = lib.g_variant_new_object_path(str(collection));
  const args = lib.g_variant_new_tuple(new BigUint64Array([BigInt(path), BigInt(encoded)]), 2);
  return !!lib.g_dbus_connection_call_sync(lib.g_dbus_proxy_get_connection(service), str(owner),
    str('/org/freedesktop/secrets'), str('org.gnome.keyring.InternalUnsupportedGuiltRiddenInterface'),
    str('UnlockWithMasterPassword'), args, null, 0, 3000, null, null);
}

try {
  if (!unlock(...process.argv.slice(2))) process.exitCode = 1;
} catch {
  console.error('Cannot open an encrypted GNOME Keyring session. Check libsecret and systemd-ask-password.');
  process.exitCode = 1;
}
