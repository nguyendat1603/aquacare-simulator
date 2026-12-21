#ifndef AQUACARE_AUTH_H
#define AQUACARE_AUTH_H

#include "device.h"

#include <stddef.h>

#define AUTH_APPLICATION_ID_LENGTH 32
#define AUTH_TOKEN_LENGTH 64
#define AUTH_REQUEST_MAX_LENGTH \
    (5U + AUTH_APPLICATION_ID_LENGTH + 1U + DEVICE_PASSWORD_MAX_LEN - 1U)

struct auth_session {
    int authenticated;
    char application_id[AUTH_APPLICATION_ID_LENGTH + 1];
    char token[AUTH_TOKEN_LENGTH + 1];
};

int auth_application_id_generate(
    char application_id[AUTH_APPLICATION_ID_LENGTH + 1]);
int auth_parse_request(const void *message, size_t length,
                       char application_id[AUTH_APPLICATION_ID_LENGTH + 1],
                       char password[DEVICE_PASSWORD_MAX_LEN]);
int auth_token_is_valid(const char *token);
int auth_session_authenticate(struct auth_session *session,
                              const char *application_id,
                              const char *password,
                              const char *expected_password);
int auth_session_validate(const struct auth_session *session,
                          const char *application_id,
                          const char *token);
void auth_session_revoke(struct auth_session *session);

#endif
