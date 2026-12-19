"""Start the installed KWallet module as the current, unprivileged user.

Linux-PAM's misc_conv handles the terminal. Neither Python nor the CLI
receives the password. This transaction grants no login or account access.
"""
import ctypes as c
import os
from pathlib import Path
import pwd
import subprocess
import sys
import tempfile
import time


def start_wallet(directory, module, init):
    uid = os.getuid()
    if not uid or uid != os.geteuid() or not os.isatty(0):
        sys.exit("A non-root user terminal is required for KWallet PAM.")

    pam = c.CDLL("libpam.so.0")
    misc = c.CDLL("libpam_misc.so.0")
    # struct pam_conv contains a function pointer and an application pointer.
    conv = (c.c_void_p * 2)(c.cast(misc.misc_conv, c.c_void_p), None)
    c.c_long.in_dll(misc, "pam_misc_conv_die_time").value = int(time.time()) + 60
    pam.pam_getenv.restype = c.c_char_p
    handle = c.c_void_p()
    user = pwd.getpwuid(uid).pw_name

    # pam_kwallet returns PAM_IGNORE after gathering the password. Restrict
    # this private stack to our own UID and keep its socket out of the way
    # of other login sessions. No module runs with elevated privileges.
    Path(directory, "wallet").write_text(
        f"auth requisite pam_succeed_if.so quiet uid = {uid}\n"
        f"auth optional {module}\n"
        f"session required {module} auto_start force_run socketPath={directory}\n"
    )
    if pam.pam_start_confdir(b"wallet", os.fsencode(user), c.byref(conv),
                             os.fsencode(directory), c.byref(handle)):
        sys.exit("Could not initialize the private KWallet PAM stack.")
    try:
        status = pam.pam_authenticate(handle, 0)
        if not status:
            status = pam.pam_open_session(handle, 0)
        socket = pam.pam_getenv(handle, b"PAM_KWALLET5_LOGIN")
        if status or not socket:
            sys.exit(f"KWallet PAM did not start a wallet session (PAM status {status}).")
        path = Path(os.fsdecode(socket))
        if path.parent != Path(directory) or not path.is_socket():
            sys.exit("KWallet PAM did not create its private login socket.")
        env = dict(os.environ, PAM_KWALLET5_LOGIN=str(path))
        subprocess.run([init], env=env, check=True, timeout=3)
    finally:
        pam.pam_end(handle, status)


if __name__ == "__main__":
    try:
        with tempfile.TemporaryDirectory(prefix="gh-kwallet-", dir="/tmp") as directory:
            start_wallet(directory, *sys.argv[1:])
    except (AttributeError, OSError, subprocess.SubprocessError) as error:
        sys.exit(f"Could not initialize KWallet with Linux-PAM: {error}")
