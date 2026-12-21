#ifndef AQUACARE_DEVICE_CONNECTION_H
#define AQUACARE_DEVICE_CONNECTION_H

#include "auth.h"
#include "discovery.h"

enum device_connection_state {
    DEVICE_CONNECTION_DISCONNECTED = 0,
    DEVICE_CONNECTION_CONNECTING,
    DEVICE_CONNECTION_TCP_CONNECTED,
    DEVICE_CONNECTION_AUTHENTICATING,
    DEVICE_CONNECTION_CONNECTED,
    DEVICE_CONNECTION_FAILED
};

struct device_connection {
    struct discovered_device device;
    enum device_connection_state state;
    int socket_fd;
    char application_id[AUTH_APPLICATION_ID_LENGTH + 1];
    char token[AUTH_TOKEN_LENGTH + 1];
};

void device_connection_init(struct device_connection *connection);
const char *device_connection_state_name(enum device_connection_state state);
int device_connection_open(struct device_connection *connection,
                           const struct discovered_device *device,
                           const char *password,
                           int timeout_ms);
int device_connection_check_peer(struct device_connection *connection);
void device_connection_close(struct device_connection *connection);

#endif
