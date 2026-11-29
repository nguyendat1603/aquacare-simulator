#define _POSIX_C_SOURCE 200809L
#include "control.h"

#include <ctype.h>
#include <errno.h>
#include <stdio.h>
#include <string.h>

static int is_hex_string_len(const char *text, size_t expected_len)
{
    if (text == NULL || strlen(text) != expected_len) {
        return 0;
    }
    for (size_t i = 0; i < expected_len; ++i) {
        if (!isxdigit((unsigned char)text[i])) {
            return 0;
        }
    }
    return 1;
}

static int ascii_strcasecmp(const char *lhs, const char *rhs)
{
    while (*lhs != '\0' && *rhs != '\0') {
        unsigned char a = (unsigned char)tolower((unsigned char)*lhs);
        unsigned char b = (unsigned char)tolower((unsigned char)*rhs);

        if (a != b) {
            return (int)a - (int)b;
        }
        ++lhs;
        ++rhs;
    }
    return (int)(unsigned char)tolower((unsigned char)*lhs) -
           (int)(unsigned char)tolower((unsigned char)*rhs);
}

static int parse_power_state(const char *text, bool *out_power_on)
{
    if (text == NULL || out_power_on == NULL) {
        return -1;
    }
    if (ascii_strcasecmp(text, "ON") == 0 || strcmp(text, "1") == 0) {
        *out_power_on = true;
        return 0;
    }
    if (ascii_strcasecmp(text, "OFF") == 0 || strcmp(text, "0") == 0) {
        *out_power_on = false;
        return 0;
    }
    return -1;
}

static int write_response_text(char *response, size_t response_size,
                               size_t *out_length, const char *text)
{
    size_t len = strlen(text);

    if (response == NULL || response_size == 0U || len >= response_size) {
        errno = ENOSPC;
        return -1;
    }
    memcpy(response, text, len + 1U);
    if (out_length != NULL) {
        *out_length = len;
    }
    return 0;
}

static int split_space_tokens(char *text, char **tokens, size_t max_tokens,
                              size_t *out_count)
{
    size_t count = 0;
    char *cursor = text;

    if (text == NULL || text[0] == '\0' || text[0] == ' ') {
        return -1;
    }
    for (;;) {
        char *space = strchr(cursor, ' ');

        if (count >= max_tokens) {
            return -1;
        }
        if (space == NULL) {
            if (cursor[0] == '\0') {
                return -1;
            }
            tokens[count++] = cursor;
            break;
        }
        if (space == cursor) {
            return -1;
        }
        *space = '\0';
        tokens[count++] = cursor;
        cursor = space + 1;
    }

    *out_count = count;
    return 0;
}

static int matches_command_word(const unsigned char *bytes, size_t length,
                                const char *cmd)
{
    size_t cmd_len = strlen(cmd);

    if (length < cmd_len || memcmp(bytes, cmd, cmd_len) != 0) {
        return 0;
    }
    return length == cmd_len || bytes[cmd_len] == ' ';
}

void control_request_clear(struct control_request *req)
{
    if (req != NULL) {
        memset(req, 0, sizeof(*req));
    }
}

int control_build_set_power_request(const char *application_id,
                                    const char *token,
                                    bool power_on,
                                    char *buffer,
                                    size_t buffer_size,
                                    size_t *out_length)
{
    int written;

    if (!is_hex_string_len(application_id, AUTH_APPLICATION_ID_LENGTH) ||
        !auth_token_is_valid(token) ||
        buffer == NULL || buffer_size == 0U) {
        errno = EINVAL;
        return -1;
    }

    written = snprintf(buffer, buffer_size, "SET_POWER %s %s %s",
                       application_id, token, power_on ? "ON" : "OFF");
    if (written < 0 || (size_t)written >= buffer_size ||
        (size_t)written > CONTROL_REQUEST_MAX_LEN) {
        errno = ENOSPC;
        return -1;
    }
    if (out_length != NULL) {
        *out_length = (size_t)written;
    }
    return 0;
}

int control_build_change_password_request(const char *application_id,
                                          const char *token,
                                          const char *old_password,
                                          const char *new_password,
                                          char *buffer,
                                          size_t buffer_size,
                                          size_t *out_length)
{
    int written;

    if (!is_hex_string_len(application_id, AUTH_APPLICATION_ID_LENGTH) ||
        !auth_token_is_valid(token) ||
        !device_password_is_valid(old_password) ||
        !device_password_is_valid(new_password) ||
        buffer == NULL || buffer_size == 0U) {
        errno = EINVAL;
        return -1;
    }

    written = snprintf(buffer, buffer_size, "CHANGE_PASS %s %s %s %s",
                       application_id, token, old_password, new_password);
    if (written < 0 || (size_t)written >= buffer_size ||
        (size_t)written > CONTROL_REQUEST_MAX_LEN) {
        errno = ENOSPC;
        return -1;
    }
    if (out_length != NULL) {
        *out_length = (size_t)written;
    }
    return 0;
}

int control_is_command(const void *message, size_t length)
{
    const unsigned char *bytes = message;

    if (message == NULL || length == 0U) {
        return 0;
    }
    return matches_command_word(bytes, length, "SET_POWER") ||
           matches_command_word(bytes, length, "CHANGE_PASS");
}

int control_parse_request(const void *message,
                          size_t length,
                          struct control_request *out_req)
{
    char copy[CONTROL_REQUEST_MAX_LEN + 1U];
    char *tokens[6];
    size_t token_count = 0;
    int result = -1;

    if (out_req == NULL) {
        errno = EINVAL;
        return -1;
    }
    control_request_clear(out_req);

    if (message == NULL || length == 0U || length > CONTROL_REQUEST_MAX_LEN ||
        memchr(message, '\0', length) != NULL ||
        memchr(message, '\r', length) != NULL ||
        memchr(message, '\n', length) != NULL ||
        memchr(message, '\t', length) != NULL) {
        errno = EINVAL;
        return -1;
    }

    memcpy(copy, message, length);
    copy[length] = '\0';

    if (split_space_tokens(copy, tokens, 6U, &token_count) < 0 ||
        token_count < 3U) {
        errno = EINVAL;
        goto cleanup;
    }

    if (!is_hex_string_len(tokens[1], AUTH_APPLICATION_ID_LENGTH) ||
        !auth_token_is_valid(tokens[2])) {
        errno = EINVAL;
        goto cleanup;
    }

    if (strcmp(tokens[0], "SET_POWER") == 0) {
        if (token_count != 4U ||
            parse_power_state(tokens[3], &out_req->power_on) < 0) {
            errno = EINVAL;
            goto cleanup;
        }
        out_req->type = CONTROL_CMD_SET_POWER;
        memcpy(out_req->application_id, tokens[1],
               AUTH_APPLICATION_ID_LENGTH + 1U);
        memcpy(out_req->token, tokens[2], AUTH_TOKEN_LENGTH + 1U);
        result = 0;
    } else if (strcmp(tokens[0], "CHANGE_PASS") == 0) {
        if (token_count != 5U ||
            !device_password_is_valid(tokens[3]) ||
            !device_password_is_valid(tokens[4])) {
            errno = EINVAL;
            goto cleanup;
        }
        out_req->type = CONTROL_CMD_CHANGE_PASS;
        memcpy(out_req->application_id, tokens[1],
               AUTH_APPLICATION_ID_LENGTH + 1U);
        memcpy(out_req->token, tokens[2], AUTH_TOKEN_LENGTH + 1U);
        memcpy(out_req->old_password, tokens[3], strlen(tokens[3]) + 1U);
        memcpy(out_req->new_password, tokens[4], strlen(tokens[4]) + 1U);
        result = 0;
    } else {
        errno = EINVAL;
    }

cleanup:
    memset(copy, 0, sizeof(copy));
    if (result < 0) {
        control_request_clear(out_req);
    }
    return result;
}

int control_execute_request(struct aquacare_device *device,
                            const struct auth_session *session,
                            const struct control_request *req,
                            char *response,
                            size_t response_size,
                            size_t *out_length)
{
    if (device == NULL || session == NULL || req == NULL ||
        response == NULL || response_size == 0U) {
        errno = EINVAL;
        return -1;
    }

    if (!auth_session_validate(session, req->application_id, req->token)) {
        return write_response_text(response, response_size, out_length,
                                   "ERR|UNAUTHENTICATED");
    }

    switch (req->type) {
    case CONTROL_CMD_SET_POWER:
        if (device_set_power(device, req->power_on) < 0) {
            return write_response_text(response, response_size, out_length,
                                       "ERR|INVALID_ARGUMENT");
        }
        if (write_response_text(response, response_size, out_length,
                                req->power_on ? "OK|POWER|ON" :
                                                "OK|POWER|OFF") < 0) {
            return -1;
        }
        return 1;

    case CONTROL_CMD_CHANGE_PASS: {
        int changed = device_change_password(device,
                                             req->old_password,
                                             req->new_password);
        if (changed == 1) {
            if (write_response_text(response, response_size, out_length,
                                    "OK|PASSWORD_CHANGED") < 0) {
                return -1;
            }
            return 1;
        }
        if (changed == 0) {
            return write_response_text(response, response_size, out_length,
                                       "ERR|WRONG_PASSWORD");
        }
        return write_response_text(response, response_size, out_length,
                                   "ERR|INVALID_PASSWORD");
    }

    default:
        return write_response_text(response, response_size, out_length,
                                   "ERR|UNSUPPORTED_COMMAND");
    }
}

int control_handle_message(struct aquacare_device *device,
                           const struct auth_session *session,
                           const void *message,
                           size_t length,
                           char *response,
                           size_t response_size,
                           size_t *out_length)
{
    struct control_request req;
    int result;

    if (device == NULL || session == NULL || response == NULL ||
        response_size == 0U) {
        errno = EINVAL;
        return -1;
    }

    if (!session->authenticated) {
        return write_response_text(response, response_size, out_length,
                                   "ERR|UNAUTHENTICATED");
    }

    if (!control_is_command(message, length)) {
        return write_response_text(response, response_size, out_length,
                                   "ERR|UNSUPPORTED_COMMAND");
    }

    if (control_parse_request(message, length, &req) < 0) {
        control_request_clear(&req);
        return write_response_text(response, response_size, out_length,
                                   "ERR|INVALID_ARGUMENT");
    }

    result = control_execute_request(device, session, &req,
                                     response, response_size, out_length);
    control_request_clear(&req);
    return result;
}
