#ifndef AQUACARE_DEVICE_SESSION_H
#define AQUACARE_DEVICE_SESSION_H

#include "device.h"
#include "device_connection.h"

#include <stddef.h>

int device_session_read_fd_line(char *buffer, size_t buffer_size);
void device_session_trim_whitespace(char *text);
size_t device_session_split_tokens(char *line,
                                   char **tokens,
                                   size_t max_tokens);
int device_session_read_password(const char *prompt,
                                 char password[DEVICE_PASSWORD_MAX_LEN]);
int device_session_run(struct device_connection *connection);

#endif
