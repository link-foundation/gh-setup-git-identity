// Exercise the distribution's pam_kwallet module in a disposable, unprivileged
// PAM stack. See issue-39-kwallet.sh. No system authentication or real password.
#define _GNU_SOURCE
#include <pwd.h>
#include <security/pam_appl.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static int fixture(int count, const struct pam_message **messages,
                   struct pam_response **responses, void *unused) {
    *responses = calloc(count, sizeof(**responses));
    for (int i = 0; i < count; ++i)
        if (messages[i]->msg_style == PAM_PROMPT_ECHO_OFF)
            (*responses)[i].resp = strdup("disposable-wallet-fixture");
    return PAM_SUCCESS;
}

int main(int argc, char **argv) {
    struct passwd *user = getpwuid(getuid());
    if (!getuid() || !user || strcmp(user->pw_name, "wallet-fixture") ||
        strcmp(user->pw_dir, getenv("HOME")) || argc < 2) return 1;
    struct pam_conv conv = { fixture, NULL };
    pam_handle_t *pam;
    if (pam_start_confdir("wallet-test", "wallet-fixture", &conv, getenv("HOME"), &pam)) return 2;
    for (char **item = environ; *item; item++)
        if (pam_putenv(pam, *item)) return 3;
    if (pam_authenticate(pam, 0) || pam_open_session(pam, 0)) return 4;
    if (!pam_getenv(pam, "PAM_KWALLET5_LOGIN")) return 5;
    execve(argv[1], argv + 1, pam_getenvlist(pam));
    return 6;
}
