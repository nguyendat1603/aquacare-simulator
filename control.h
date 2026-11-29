#ifndef AQUACARE_CONTROL_H
#define AQUACARE_CONTROL_H

#include "auth.h"
#include "device.h"

#include <stdbool.h>
#include <stddef.h>

#define CONTROL_REQUEST_MAX_LEN 512U
#define CONTROL_RESPONSE_MAX_LEN 256U

enum control_command_type {
    CONTROL_CMD_NONE = 0,
    CONTROL_CMD_SET_POWER = 1,
    CONTROL_CMD_CHANGE_PASS = 2
};

struct control_request {
    enum control_command_type type;
    char application_id[AUTH_APPLICATION_ID_LENGTH + 1];
    char token[AUTH_TOKEN_LENGTH + 1];
    bool power_on;
    char old_password[DEVICE_PASSWORD_MAX_LEN];
    char new_password[DEVICE_PASSWORD_MAX_LEN];
};

void control_request_clear(struct control_request *req);

int control_build_set_power_request(const char *application_id,
                                    const char *token,
                                    bool power_on,
                                    char *buffer,
                                    size_t buffer_size,
                                    size_t *out_length);

int control_build_change_password_request(const char *application_id,
                                          const char *token,
                                          const char *old_password,
                                          const char *new_password,
                                          char *buffer,
                                          size_t buffer_size,
                                          size_t *out_length);

int control_is_command(const void *message, size_t length);

int control_parse_request(const void *message,
                          size_t length,
                          struct control_request *out_req);

int control_execute_request(struct aquacare_device *device,
                            const struct auth_session *session,
                            const struct control_request *req,
                            char *response,
                            size_t response_size,
                            size_t *out_length);

int control_handle_message(struct aquacare_device *device,
                           const struct auth_session *session,
                           const void *message,
                           size_t length,
                           char *response,
                           size_t response_size,
                           size_t *out_length);

#endif
