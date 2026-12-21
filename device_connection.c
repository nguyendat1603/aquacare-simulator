#define _POSIX_C_SOURCE 200809L
#include "device_connection.h"

#include "tcp_stream.h"

#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/select.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <unistd.h>

#define DEVICE_INFO_MAX_SIZE 4096U

static void clear_session(struct device_connection *connection)
{
    memset(connection->application_id, 0,
           sizeof(connection->application_id));
    memset(connection->token, 0, sizeof(connection->token));
}

static void fail_connection(struct device_connection *connection, int error)
{
    if (connection->socket_fd >= 0) {
        close(connection->socket_fd);
        connection->socket_fd = -1;
    }
    clear_session(connection);
    connection->state = DEVICE_CONNECTION_FAILED;
    errno = error;
}

static int set_socket_timeouts(int socket_fd, int timeout_ms)
{
    struct timeval timeout;

    timeout.tv_sec = timeout_ms / 1000;
    timeout.tv_usec = (timeout_ms % 1000) * 1000;
    if (setsockopt(socket_fd, SOL_SOCKET, SO_RCVTIMEO, &timeout,
                   sizeof(timeout)) < 0 ||
        setsockopt(socket_fd, SOL_SOCKET, SO_SNDTIMEO, &timeout,
                   sizeof(timeout)) < 0) {
        return -1;
    }
    return 0;
}

static int connect_with_timeout(const struct discovered_device *device,
                                int timeout_ms)
{
    struct sockaddr_in address;
    struct timeval timeout;
    fd_set write_set;
    socklen_t error_length;
    int socket_fd;
    int flags;
    int socket_error = 0;
    int ready;

    socket_fd = socket(AF_INET, SOCK_STREAM, 0);
    if (socket_fd < 0) {
        return -1;
    }
    if (socket_fd >= FD_SETSIZE) {
        close(socket_fd);
        errno = EMFILE;
        return -1;
    }

    memset(&address, 0, sizeof(address));
    address.sin_family = AF_INET;
    address.sin_port = htons(device->tcp_port);
    if (inet_pton(AF_INET, device->ip_address, &address.sin_addr) != 1) {
        close(socket_fd);
        errno = EINVAL;
        return -1;
    }

    flags = fcntl(socket_fd, F_GETFL, 0);
    if (flags < 0 || fcntl(socket_fd, F_SETFL, flags | O_NONBLOCK) < 0) {
        int saved_errno = errno;
        close(socket_fd);
        errno = saved_errno;
        return -1;
    }

    if (connect(socket_fd, (struct sockaddr *)&address, sizeof(address)) < 0 &&
        errno != EINPROGRESS && errno != EWOULDBLOCK && errno != EINTR) {
        int saved_errno = errno;
        close(socket_fd);
        errno = saved_errno;
        return -1;
    }

    FD_ZERO(&write_set);
    FD_SET(socket_fd, &write_set);
    timeout.tv_sec = timeout_ms / 1000;
    timeout.tv_usec = (timeout_ms % 1000) * 1000;
    ready = select(socket_fd + 1, NULL, &write_set, NULL, &timeout);
    if (ready <= 0) {
        int saved_errno = ready == 0 ? ETIMEDOUT : errno;
        close(socket_fd);
        errno = saved_errno;
        return -1;
    }

    error_length = sizeof(socket_error);
    if (getsockopt(socket_fd, SOL_SOCKET, SO_ERROR, &socket_error,
                   &error_length) < 0) {
        int saved_errno = errno;
        close(socket_fd);
        errno = saved_errno;
        return -1;
    }
    if (socket_error != 0) {
        close(socket_fd);
        errno = socket_error;
        return -1;
    }
    if (fcntl(socket_fd, F_SETFL, flags) < 0 ||
        set_socket_timeouts(socket_fd, timeout_ms) < 0) {
        int saved_errno = errno;
        close(socket_fd);
        errno = saved_errno;
        return -1;
    }
    return socket_fd;
}

static int target_is_valid(const struct discovered_device *device)
{
    struct in_addr address;

    return device != NULL &&
           memchr(device->id, '\0', sizeof(device->id)) != NULL &&
           device_id_is_valid(device->id) &&
           memchr(device->ip_address, '\0',
                  sizeof(device->ip_address)) != NULL &&
           inet_pton(AF_INET, device->ip_address, &address) == 1 &&
           device->tcp_port != 0U;
}

static int info_matches_device(const void *message, uint32_t length,
                               const char *expected_id)
{
    static const char id_prefix[] = "  ID             : ";
    const char *text = message;
    size_t expected_length = strlen(expected_id);
    size_t offset = 0;

    if (message == NULL || length == 0U ||
        length > DEVICE_INFO_MAX_SIZE ||
        memchr(message, '\0', length) != NULL) {
        return 0;
    }

    while (offset < length) {
        size_t line_length = 0;

        while (offset + line_length < length &&
               text[offset + line_length] != '\n') {
            ++line_length;
        }
        if (line_length == sizeof(id_prefix) - 1U + expected_length &&
            memcmp(text + offset, id_prefix, sizeof(id_prefix) - 1U) == 0 &&
            memcmp(text + offset + sizeof(id_prefix) - 1U,
                   expected_id, expected_length) == 0) {
            return 1;
        }
        offset += line_length + (offset + line_length < length ? 1U : 0U);
    }
    return 0;
}

static int receive_info_and_verify(struct device_connection *connection)
{
    static const char info_request[] = "INFO";
    void *reply = NULL;
    uint32_t reply_length = 0;
    int result = -1;

    if (tcp_send_message(connection->socket_fd, info_request,
                         sizeof(info_request) - 1U) < 0) {
        return -1;
    }
    {
        int received = tcp_receive_message(connection->socket_fd, &reply,
                                           &reply_length);

        if (received != 1) {
            if (received == 0) {
                errno = ECONNRESET;
            }
            return -1;
        }
    }
    if (info_matches_device(reply, reply_length, connection->device.id)) {
        result = 0;
    } else {
        errno = ENODEV;
    }

    if (reply != NULL) {
        memset(reply, 0, reply_length);
        free(reply);
    }
    return result;
}

static int authenticate(struct device_connection *connection,
                        const char *password)
{
    char request[AUTH_REQUEST_MAX_LENGTH + 1];
    void *reply = NULL;
    uint32_t reply_length = 0;
    int written;
    int received;
    int result = -1;
    static const char auth_fail[] = "AUTH_FAIL";

    if (auth_application_id_generate(connection->application_id) < 0) {
        return -1;
    }
    written = snprintf(request, sizeof(request), "AUTH %s %s",
                       connection->application_id, password);
    if (written < 0 || (size_t)written >= sizeof(request)) {
        memset(request, 0, sizeof(request));
        errno = EMSGSIZE;
        return -1;
    }
    if (tcp_send_message(connection->socket_fd, request,
                         (uint32_t)written) < 0) {
        memset(request, 0, sizeof(request));
        return -1;
    }
    memset(request, 0, sizeof(request));

    received = tcp_receive_message(connection->socket_fd, &reply,
                                   &reply_length);
    if (received != 1) {
        if (received == 0) {
            errno = ECONNRESET;
        }
        goto cleanup;
    }
    if (reply_length == sizeof(auth_fail) - 1U &&
        memcmp(reply, auth_fail, sizeof(auth_fail) - 1U) == 0) {
        errno = EACCES;
        goto cleanup;
    }
    if (reply_length != 8U + AUTH_TOKEN_LENGTH ||
        memcmp(reply, "AUTH_OK ", 8U) != 0 ||
        memchr(reply, '\0', reply_length) != NULL) {
        errno = EPROTO;
        goto cleanup;
    }
    memcpy(connection->token, (const char *)reply + 8U,
           AUTH_TOKEN_LENGTH);
    connection->token[AUTH_TOKEN_LENGTH] = '\0';
    if (!auth_token_is_valid(connection->token)) {
        memset(connection->token, 0, sizeof(connection->token));
        errno = EPROTO;
        goto cleanup;
    }

    result = 0;

cleanup:
    if (reply != NULL) {
        memset(reply, 0, reply_length);
        free(reply);
    }
    if (result < 0) {
        clear_session(connection);
    }
    return result;
}

void device_connection_init(struct device_connection *connection)
{
    if (connection != NULL) {
        memset(connection, 0, sizeof(*connection));
        connection->socket_fd = -1;
        connection->state = DEVICE_CONNECTION_DISCONNECTED;
    }
}

const char *device_connection_state_name(enum device_connection_state state)
{
    switch (state) {
    case DEVICE_CONNECTION_DISCONNECTED:
        return "DISCONNECTED";
    case DEVICE_CONNECTION_CONNECTING:
        return "CONNECTING";
    case DEVICE_CONNECTION_TCP_CONNECTED:
        return "TCP_CONNECTED";
    case DEVICE_CONNECTION_AUTHENTICATING:
        return "AUTHENTICATING";
    case DEVICE_CONNECTION_CONNECTED:
        return "CONNECTED";
    case DEVICE_CONNECTION_FAILED:
        return "FAILED";
    default:
        return "UNKNOWN";
    }
}

int device_connection_open(struct device_connection *connection,
                           const struct discovered_device *device,
                           const char *password,
                           int timeout_ms)
{
    int socket_fd;
    int saved_errno;

    if (connection == NULL || device == NULL) {
        errno = EINVAL;
        return -1;
    }
    if (!target_is_valid(device)) {
        errno = EINVAL;
        return -1;
    }
    if (connection->state == DEVICE_CONNECTION_CONNECTED &&
        device_connection_check_peer(connection) == 0) {
        if (strcmp(connection->device.id, device->id) == 0 &&
            strcmp(connection->device.ip_address, device->ip_address) == 0 &&
            connection->device.tcp_port == device->tcp_port) {
            return 0;
        }
        errno = EALREADY;
        return -1;
    }

    if (connection->socket_fd >= 0) {
        close(connection->socket_fd);
        connection->socket_fd = -1;
    }
    clear_session(connection);
    connection->device = *device;
    connection->state = DEVICE_CONNECTION_CONNECTING;

    if (!device_password_is_valid(password) ||
        timeout_ms <= 0 || timeout_ms > 60000) {
        fail_connection(connection, EINVAL);
        return -1;
    }

    socket_fd = connect_with_timeout(device, timeout_ms);
    if (socket_fd < 0) {
        saved_errno = errno;
        fail_connection(connection, saved_errno);
        return -1;
    }
    connection->socket_fd = socket_fd;
    connection->state = DEVICE_CONNECTION_TCP_CONNECTED;

    if (receive_info_and_verify(connection) < 0) {
        saved_errno = errno;
        fail_connection(connection, saved_errno);
        return -1;
    }

    connection->state = DEVICE_CONNECTION_AUTHENTICATING;
    if (authenticate(connection, password) < 0) {
        saved_errno = errno;
        fail_connection(connection, saved_errno);
        return -1;
    }

    connection->state = DEVICE_CONNECTION_CONNECTED;
    return 0;
}

int device_connection_check_peer(struct device_connection *connection)
{
    fd_set read_set;
    struct timeval timeout = { 0, 0 };
    char byte;
    int ready;
    ssize_t received;

    if (connection == NULL ||
        connection->state != DEVICE_CONNECTION_CONNECTED ||
        connection->socket_fd < 0) {
        errno = ENOTCONN;
        return -1;
    }

    FD_ZERO(&read_set);
    FD_SET(connection->socket_fd, &read_set);
    ready = select(connection->socket_fd + 1, &read_set, NULL, NULL, &timeout);
    if (ready < 0) {
        int saved_errno = errno;
        fail_connection(connection, saved_errno);
        return -1;
    }
    if (ready == 0) {
        return 0;
    }

    received = recv(connection->socket_fd, &byte, sizeof(byte), MSG_PEEK);
    if (received == 0) {
        fail_connection(connection, ECONNRESET);
        return -1;
    }
    if (received < 0) {
        if (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK) {
            return 0;
        }
        {
            int saved_errno = errno;
            fail_connection(connection, saved_errno);
        }
        return -1;
    }

    fail_connection(connection, EPROTO);
    return -1;
}

void device_connection_close(struct device_connection *connection)
{
    if (connection == NULL) {
        return;
    }
    if (connection->socket_fd >= 0) {
        close(connection->socket_fd);
        connection->socket_fd = -1;
    }
    clear_session(connection);
    connection->state = DEVICE_CONNECTION_DISCONNECTED;
}
