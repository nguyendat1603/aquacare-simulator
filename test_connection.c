//s
#define _DEFAULT_SOURCE
#define _POSIX_C_SOURCE 200809L
#include "auth.h"
#include "device.h"
#include "device_connection.h"
#include "tcp_stream.h"

#include <arpa/inet.h>
#include <errno.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

#define MOCK_MAX_CONNECTIONS 4
#define MOCK_PASSWORD "connection-test-password"

struct mock_connection_args {
    struct aquacare_device device;
    int socket_fd;
    int drop_after_auth;
    int delay_info_ms;
};

struct mock_server {
    int listener;
    uint16_t port;
    size_t expected_connections;
    int drop_first_connection;
    int delay_info_ms;
    pthread_t thread;
    pthread_t clients[MOCK_MAX_CONNECTIONS];
    struct mock_connection_args args[MOCK_MAX_CONNECTIONS];
    size_t started_clients;
    int error;
};

/* Gửi toàn bộ dữ liệu qua socket TCP, tự động lặp lại khi gửi thiếu hoặc bị ngắt EINTR. */
static int send_all(int socket_fd, const void *data, size_t length)
{
    const unsigned char *bytes = data;
    size_t sent = 0;

    while (sent < length) {
        ssize_t result = send(socket_fd, bytes + sent, length - sent,
#ifdef MSG_NOSIGNAL
                              MSG_NOSIGNAL
#else
                              0
#endif
        );

        if (result > 0) {
            sent += (size_t)result;
        } else if (result < 0 && errno == EINTR) {
            continue;
        } else {
            return -1;
        }
    }
    return 0;
}

/* Mã hóa thông điệp TCP và gửi thành 2 mảnh cách nhau 20ms để giả lập phân mảnh. */
static int send_fragmented_message(int socket_fd, const void *data,
                                   uint32_t length)
{
    void *frame = NULL;
    size_t frame_length = 0;
    int result = -1;

    if (tcp_encode_message(data, length, &frame, &frame_length) < 0) {
        return -1;
    }
    if (frame_length > 2U &&
        send_all(socket_fd, frame, 2U) == 0) {
        usleep(20000);
        result = send_all(socket_fd, (const char *)frame + 2U,
                          frame_length - 2U);
    }
    free(frame);
    return result;
}

/* Xử lý một kết nối trên máy chủ giả lập: trả INFO, xác thực AUTH và tùy chọn ngắt kết nối. */
static void *mock_client_main(void *argument)
{
    struct mock_connection_args *args = argument;
    struct auth_session session = { 0 };
    void *message = NULL;
    uint32_t message_length = 0;
    char summary[1024];
    char application_id[AUTH_APPLICATION_ID_LENGTH + 1];
    char password[DEVICE_PASSWORD_MAX_LEN];
    char response[8U + AUTH_TOKEN_LENGTH];
    int result;

    if (args->delay_info_ms > 0) {
        usleep((useconds_t)args->delay_info_ms * 1000U);
    }
    result = tcp_receive_message(args->socket_fd, &message, &message_length);
    if (result != 1 || message_length != 4U ||
        memcmp(message, "INFO", 4U) != 0 ||
        device_format_summary(&args->device, summary, sizeof(summary)) < 0 ||
        send_fragmented_message(args->socket_fd, summary,
                                (uint32_t)strlen(summary)) < 0) {
        free(message);
        message = NULL;
        goto cleanup;
    }
    free(message);
    message = NULL;

    result = tcp_receive_message(args->socket_fd, &message, &message_length);
    if (result == 1 &&
        auth_parse_request(message, message_length, application_id,
                           password) == 0) {
        int authenticated = auth_session_authenticate(
            &session, application_id, password, args->device.password);

        memset(password, 0, sizeof(password));
        if (authenticated == 1) {
            memcpy(response, "AUTH_OK ", 8U);
            memcpy(response + 8U, session.token, AUTH_TOKEN_LENGTH);
            if (tcp_send_message(args->socket_fd, response,
                                 sizeof(response)) < 0) {
                goto cleanup;
            }
        } else if (tcp_send_message(args->socket_fd, "AUTH_FAIL", 9U) < 0) {
            goto cleanup;
        }
    } else if (result < 0) {
        goto cleanup;
    }
    if (message != NULL) {
        memset(message, 0, message_length);
    }
    free(message);
    message = NULL;

    if (args->drop_after_auth) {
        goto cleanup;
    }
    while (recv(args->socket_fd, response, sizeof(response), 0) > 0) {
    }

cleanup:
    if (message != NULL) {
        memset(message, 0, message_length);
        free(message);
    }
    auth_session_revoke(&session);
    close(args->socket_fd);
    args->socket_fd = -1;
    return NULL;
}

/* Luồng máy chủ giả lập chấp nhận số kết nối dự kiến và tạo luồng xử lý từng client. */
static void *mock_server_main(void *argument)
{
    struct mock_server *server = argument;

    for (size_t i = 0; i < server->expected_connections; ++i) {
        int socket_fd = accept(server->listener, NULL, NULL);

        if (socket_fd < 0) {
            server->error = 1;
            break;
        }
        server->args[i].socket_fd = socket_fd;
        server->args[i].drop_after_auth =
            server->drop_first_connection && i == 0U;
        server->args[i].delay_info_ms = server->delay_info_ms;
        if (pthread_create(&server->clients[i], NULL, mock_client_main,
                           &server->args[i]) != 0) {
            close(socket_fd);
            server->error = 1;
            break;
        }
        ++server->started_clients;
    }
    for (size_t i = 0; i < server->started_clients; ++i) {
        pthread_join(server->clients[i], NULL);
    }
    close(server->listener);
    server->listener = -1;
    return NULL;
}

/* Khởi tạo thiết bị giả lập, mở socket TCP loopback và khởi chạy luồng máy chủ kiểm thử. */
static int mock_server_start(struct mock_server *server,
                             const char *device_id,
                             size_t expected_connections,
                             int drop_first_connection,
                             int delay_info_ms)
{
    struct sockaddr_in address;
    socklen_t address_length = sizeof(address);
    int reuse = 1;

    memset(server, 0, sizeof(*server));
    if (expected_connections == 0U ||
        expected_connections > MOCK_MAX_CONNECTIONS ||
        device_init_default(&server->args[0].device, DEVICE_TYPE_ENV_SENSOR,
                            device_id, MOCK_PASSWORD, 9000U) < 0) {
        return -1;
    }
    server->listener = socket(AF_INET, SOCK_STREAM, 0);
    if (server->listener < 0 ||
        setsockopt(server->listener, SOL_SOCKET, SO_REUSEADDR,
                   &reuse, sizeof(reuse)) < 0) {
        if (server->listener >= 0) {
            close(server->listener);
        }
        return -1;
    }

    memset(&address, 0, sizeof(address));
    address.sin_family = AF_INET;
    address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    address.sin_port = htons(0);
    if (bind(server->listener, (struct sockaddr *)&address,
             sizeof(address)) < 0 ||
        listen(server->listener, MOCK_MAX_CONNECTIONS) < 0 ||
        getsockname(server->listener, (struct sockaddr *)&address,
                    &address_length) < 0) {
        close(server->listener);
        return -1;
    }

    server->port = ntohs(address.sin_port);
    server->args[0].device.tcp_port = server->port;
    server->expected_connections = expected_connections;
    server->drop_first_connection = drop_first_connection;
    server->delay_info_ms = delay_info_ms;
    for (size_t i = 0; i < expected_connections; ++i) {
        server->args[i].device = server->args[0].device;
    }
    if (pthread_create(&server->thread, NULL, mock_server_main, server) != 0) {
        close(server->listener);
        return -1;
    }
    return 0;
}

/* Chờ luồng máy chủ giả lập kết thúc và trả về trạng thái lỗi nếu có. */
static int mock_server_join(struct mock_server *server)
{
    pthread_join(server->thread, NULL);
    return server->error ? -1 : 0;
}

/* Điền thông tin thiết bị đích trên loopback 127.0.0.1 với ID và cổng TCP chỉ định. */
static void make_target(struct discovered_device *target, const char *id,
                        uint16_t port)
{
    memset(target, 0, sizeof(*target));
    snprintf(target->id, sizeof(target->id), "%s", id);
    snprintf(target->ip_address, sizeof(target->ip_address), "127.0.0.1");
    target->tcp_port = port;
}

/* Kiểm thử kết nối thành công, chống mở trùng phiên và xóa token khi đóng kết nối. */
static int test_connect_and_duplicate_prevention(void)
{
    struct mock_server server;
    struct discovered_device target;
    struct device_connection connection;
    char token[AUTH_TOKEN_LENGTH + 1];

    if (mock_server_start(&server, "SEN-CONNECT-01", 1U, 0, 0) < 0) {
        perror("mock_server_start");
        return -1;
    }
    make_target(&target, "SEN-CONNECT-01", server.port);
    device_connection_init(&connection);
    if (device_connection_open(&connection, &target, MOCK_PASSWORD, 1000) < 0 ||
        connection.state != DEVICE_CONNECTION_CONNECTED ||
        !auth_token_is_valid(connection.token)) {
        perror("device_connection_open");
        device_connection_close(&connection);
        mock_server_join(&server);
        return -1;
    }
    memcpy(token, connection.token, sizeof(token));
    if (device_connection_open(&connection, &target, "ignored-password",
                               1000) < 0 ||
        strcmp(token, connection.token) != 0) {
        fprintf(stderr, "Existing connection was duplicated or replaced\n");
        device_connection_close(&connection);
        mock_server_join(&server);
        return -1;
    }
    device_connection_close(&connection);
    if (connection.state != DEVICE_CONNECTION_DISCONNECTED ||
        connection.token[0] != '\0' || mock_server_join(&server) < 0) {
        fprintf(stderr, "Connection close did not clear its session\n");
        return -1;
    }
    return 0;
}

/* Kiểm thử các kịch bản kết nối thất bại: sai mật khẩu, lệch ID, timeout và không có server. */
static int test_failed_connections(void)
{
    struct mock_server server;
    struct discovered_device target;
    struct device_connection connection;

    if (mock_server_start(&server, "SEN-CONNECT-02", 1U, 0, 0) < 0) {
        return -1;
    }
    make_target(&target, "SEN-CONNECT-02", server.port);
    device_connection_init(&connection);
    if (device_connection_open(&connection, &target, "wrong-password",
                               1000) == 0 ||
        connection.state != DEVICE_CONNECTION_FAILED ||
        connection.token[0] != '\0' || mock_server_join(&server) < 0) {
        fprintf(stderr, "Wrong device password created a connection\n");
        device_connection_close(&connection);
        return -1;
    }

    if (mock_server_start(&server, "SEN-CONNECT-03", 1U, 0, 0) < 0) {
        return -1;
    }
    make_target(&target, "SEN-OTHER-DEVICE", server.port);
    device_connection_init(&connection);
    if (device_connection_open(&connection, &target, MOCK_PASSWORD,
                               1000) == 0 ||
        connection.state != DEVICE_CONNECTION_FAILED ||
        mock_server_join(&server) < 0) {
        fprintf(stderr, "Mismatched Device ID was accepted\n");
        device_connection_close(&connection);
        return -1;
    }

    if (mock_server_start(&server, "SEN-CONNECT-04", 1U, 0, 300) < 0) {
        return -1;
    }
    make_target(&target, "SEN-CONNECT-04", server.port);
    device_connection_init(&connection);
    if (device_connection_open(&connection, &target, MOCK_PASSWORD,
                               100) == 0 ||
        connection.state != DEVICE_CONNECTION_FAILED ||
        mock_server_join(&server) < 0) {
        fprintf(stderr, "Unresponsive device did not time out\n");
        device_connection_close(&connection);
        return -1;
    }

    make_target(&target, "SEN-NO-SERVER", server.port);
    device_connection_init(&connection);
    if (device_connection_open(&connection, &target, MOCK_PASSWORD,
                               500) == 0 ||
        connection.state != DEVICE_CONNECTION_FAILED) {
        fprintf(stderr, "Unavailable device was not reported\n");
        device_connection_close(&connection);
        return -1;
    }
    return 0;
}

/* Kiểm thử mở song song nhiều phiên độc lập, phát hiện mất kết nối và xác thực lại. */
static int test_parallel_sessions_and_reconnect(void)
{
    struct mock_server server;
    struct discovered_device target;
    struct device_connection first;
    struct device_connection second;
    char old_token[AUTH_TOKEN_LENGTH + 1];
    int peer_result = 0;

    if (mock_server_start(&server, "SEN-CONNECT-05", 2U, 0, 0) < 0) {
        return -1;
    }
    make_target(&target, "SEN-CONNECT-05", server.port);
    device_connection_init(&first);
    device_connection_init(&second);
    if (device_connection_open(&first, &target, MOCK_PASSWORD, 1000) < 0 ||
        device_connection_open(&second, &target, MOCK_PASSWORD, 1000) < 0 ||
        first.state != DEVICE_CONNECTION_CONNECTED ||
        second.state != DEVICE_CONNECTION_CONNECTED ||
        strcmp(first.token, second.token) == 0) {
        fprintf(stderr, "Parallel controller sessions failed\n");
        device_connection_close(&first);
        device_connection_close(&second);
        mock_server_join(&server);
        return -1;
    }
    device_connection_close(&first);
    device_connection_close(&second);
    if (mock_server_join(&server) < 0) {
        return -1;
    }

    if (mock_server_start(&server, "SEN-CONNECT-06", 2U, 1, 0) < 0) {
        return -1;
    }
    make_target(&target, "SEN-CONNECT-06", server.port);
    device_connection_init(&first);
    if (device_connection_open(&first, &target, MOCK_PASSWORD, 1000) < 0) {
        device_connection_close(&first);
        mock_server_join(&server);
        return -1;
    }
    memcpy(old_token, first.token, sizeof(old_token));
    for (int attempt = 0; attempt < 100; ++attempt) {
        peer_result = device_connection_check_peer(&first);
        if (peer_result < 0) {
            break;
        }
        usleep(10000);
    }
    if (peer_result >= 0 || first.state != DEVICE_CONNECTION_FAILED ||
        first.token[0] != '\0' ||
        device_connection_open(&first, &target, MOCK_PASSWORD, 1000) < 0 ||
        first.state != DEVICE_CONNECTION_CONNECTED ||
        strcmp(old_token, first.token) == 0) {
        fprintf(stderr, "Disconnect detection or re-authentication failed\n");
        device_connection_close(&first);
        mock_server_join(&server);
        return -1;
    }
    device_connection_close(&first);
    return mock_server_join(&server);
}

/* Kiểm thử tham số NULL/không hợp lệ, lệch loại thiết bị (ENODEV) và tái dùng phiên khác loại (EALREADY). */
static int test_identity_type_port_and_validation_edges(void)
{
    struct mock_server server;
    struct discovered_device target;
    struct discovered_device other_target;
    struct device_connection connection;

    /* NULL / invalid state & argument checks */
    device_connection_init(NULL);
    device_connection_close(NULL);
    if (strcmp(device_connection_state_name(DEVICE_CONNECTION_DISCONNECTED), "DISCONNECTED") != 0 ||
        strcmp(device_connection_state_name(DEVICE_CONNECTION_CONNECTING), "CONNECTING") != 0 ||
        strcmp(device_connection_state_name(DEVICE_CONNECTION_TCP_CONNECTED), "TCP_CONNECTED") != 0 ||
        strcmp(device_connection_state_name(DEVICE_CONNECTION_AUTHENTICATING), "AUTHENTICATING") != 0 ||
        strcmp(device_connection_state_name(DEVICE_CONNECTION_CONNECTED), "CONNECTED") != 0 ||
        strcmp(device_connection_state_name(DEVICE_CONNECTION_FAILED), "FAILED") != 0 ||
        strcmp(device_connection_state_name((enum device_connection_state)99), "UNKNOWN") != 0 ||
        device_connection_check_peer(NULL) != -1) {
        fprintf(stderr, "State name or NULL peer check failed\n");
        return -1;
    }

    device_connection_init(&connection);
    make_target(&target, "SEN-VALID-01", 9001U);
    if (device_connection_open(NULL, &target, MOCK_PASSWORD, 1000) != -1 ||
        device_connection_open(&connection, NULL, MOCK_PASSWORD, 1000) != -1 ||
        device_connection_open(&connection, &target, "", 1000) != -1 ||
        device_connection_open(&connection, &target, MOCK_PASSWORD, 0) != -1 ||
        device_connection_open(&connection, &target, MOCK_PASSWORD, 60001) != -1 ||
        device_connection_check_peer(&connection) != -1) {
        fprintf(stderr, "Invalid open/check_peer arguments accepted\n");
        return -1;
    }

    /* Device Type mismatch must fail BEFORE AUTH with ENODEV */
    if (mock_server_start(&server, "SEN-TYPE-01", 1U, 0, 0) < 0) {
        return -1;
    }
    make_target(&target, "SEN-TYPE-01", server.port);
    target.type = DEVICE_TYPE_AUTO_FEEDER; /* server is ENV_SENSOR */
    device_connection_init(&connection);
    if (device_connection_open(&connection, &target, MOCK_PASSWORD, 1000) == 0 ||
        errno != ENODEV ||
        connection.state != DEVICE_CONNECTION_FAILED ||
        connection.socket_fd != -1 ||
        connection.token[0] != '\0' ||
        mock_server_join(&server) < 0) {
        fprintf(stderr, "Mismatched Device Type was accepted\n");
        device_connection_close(&connection);
        return -1;
    }

    /* Duplicate connection with different expected type must fail with EALREADY */
    if (mock_server_start(&server, "SEN-DUP-01", 1U, 0, 0) < 0) {
        return -1;
    }
    make_target(&target, "SEN-DUP-01", server.port);
    target.type = DEVICE_TYPE_ENV_SENSOR;
    device_connection_init(&connection);
    if (device_connection_open(&connection, &target, MOCK_PASSWORD, 1000) < 0) {
        device_connection_close(&connection);
        mock_server_join(&server);
        return -1;
    }
    other_target = target;
    other_target.type = DEVICE_TYPE_WATER_PUMP;
    if (device_connection_open(&connection, &other_target, MOCK_PASSWORD, 1000) == 0 ||
        errno != EALREADY) {
        fprintf(stderr, "Different-type reuse was not rejected with EALREADY\n");
        device_connection_close(&connection);
        mock_server_join(&server);
        return -1;
    }
    device_connection_close(&connection);
    return mock_server_join(&server);
}

enum raw_server_mode {
    RAW_MODE_DROP_ON_INFO = 0,
    RAW_MODE_BAD_INFO_PORT_ALPHA,
    RAW_MODE_BAD_INFO_PORT_ZERO,
    RAW_MODE_BAD_INFO_PORT_LONG,
    RAW_MODE_DROP_ON_AUTH,
    RAW_MODE_BAD_AUTH_PROTO,
    RAW_MODE_BAD_AUTH_TOKEN_NONHEX,
    RAW_MODE_UNSOLICITED_BYTE
};

struct raw_server_ctx {
    int listener;
    uint16_t port;
    enum raw_server_mode mode;
    pthread_t thread;
    int error;
};

static void *raw_server_thread(void *arg)
{
    struct raw_server_ctx *ctx = arg;
    int client_fd = accept(ctx->listener, NULL, NULL);
    void *msg = NULL;
    uint32_t msg_len = 0;

    if (client_fd < 0) {
        ctx->error = 1;
        return NULL;
    }

    if (tcp_receive_message(client_fd, &msg, &msg_len) != 1) {
        close(client_fd);
        ctx->error = 1;
        return NULL;
    }
    free(msg);
    msg = NULL;

    if (ctx->mode == RAW_MODE_DROP_ON_INFO) {
        close(client_fd);
        return NULL;
    }

    {
        char info[512];
        int n = 0;

        if (ctx->mode == RAW_MODE_BAD_INFO_PORT_ALPHA) {
            n = snprintf(info, sizeof(info),
                         "Device: ENV_SENSOR\r\n"
                         "  ID             : SEN-RAW-01\r\n"
                         "  TCP Port       : abc\r\n");
        } else if (ctx->mode == RAW_MODE_BAD_INFO_PORT_ZERO) {
            n = snprintf(info, sizeof(info),
                         "Device: ENV_SENSOR\r\n"
                         "  ID             : SEN-RAW-01\r\n"
                         "  TCP Port       : 0\r\n");
        } else if (ctx->mode == RAW_MODE_BAD_INFO_PORT_LONG) {
            n = snprintf(info, sizeof(info),
                         "Device: ENV_SENSOR\r\n"
                         "  ID             : SEN-RAW-01\r\n"
                         "  TCP Port       : 123456\r\n");
        } else {
            n = snprintf(info, sizeof(info),
                         "Device: ENV_SENSOR\r\n"
                         "  ID             : SEN-RAW-01\r\n"
                         "  TCP Port       : %u\r\n",
                         (unsigned int)ctx->port);
        }
        (void)tcp_send_message(client_fd, info, (uint32_t)n);
    }

    if (ctx->mode == RAW_MODE_BAD_INFO_PORT_ALPHA ||
        ctx->mode == RAW_MODE_BAD_INFO_PORT_ZERO ||
        ctx->mode == RAW_MODE_BAD_INFO_PORT_LONG) {
        close(client_fd);
        return NULL;
    }

    if (tcp_receive_message(client_fd, &msg, &msg_len) != 1) {
        close(client_fd);
        ctx->error = 1;
        return NULL;
    }
    free(msg);
    msg = NULL;

    if (ctx->mode == RAW_MODE_DROP_ON_AUTH) {
        close(client_fd);
        return NULL;
    }
    if (ctx->mode == RAW_MODE_BAD_AUTH_PROTO) {
        (void)tcp_send_message(client_fd, "GARBAGE", 7U);
        close(client_fd);
        return NULL;
    }
    if (ctx->mode == RAW_MODE_BAD_AUTH_TOKEN_NONHEX) {
        char bad_ok[8 + AUTH_TOKEN_LENGTH + 1];

        memcpy(bad_ok, "AUTH_OK ", 8U);
        memset(bad_ok + 8U, 'z', AUTH_TOKEN_LENGTH);
        bad_ok[8U + AUTH_TOKEN_LENGTH] = '\0';
        (void)tcp_send_message(client_fd, bad_ok, 8U + AUTH_TOKEN_LENGTH);
        close(client_fd);
        return NULL;
    }
    if (ctx->mode == RAW_MODE_UNSOLICITED_BYTE) {
        char ok[8 + AUTH_TOKEN_LENGTH + 1];

        memcpy(ok, "AUTH_OK ", 8U);
        memset(ok + 8U, 'a', AUTH_TOKEN_LENGTH);
        ok[8U + AUTH_TOKEN_LENGTH] = '\0';
        (void)tcp_send_message(client_fd, ok, 8U + AUTH_TOKEN_LENGTH);
        usleep(20000);
        (void)send(client_fd, "X", 1U, 0);
        usleep(40000);
        close(client_fd);
        return NULL;
    }

    close(client_fd);
    return NULL;
}

static int run_raw_mode(enum raw_server_mode mode, int expected_errno)
{
    struct raw_server_ctx ctx;
    struct sockaddr_in addr;
    socklen_t addr_len = sizeof(addr);
    struct discovered_device target;
    struct device_connection conn;
    int reuse = 1;

    memset(&ctx, 0, sizeof(ctx));
    ctx.mode = mode;
    ctx.listener = socket(AF_INET, SOCK_STREAM, 0);
    if (ctx.listener < 0) {
        return -1;
    }
    setsockopt(ctx.listener, SOL_SOCKET, SO_REUSEADDR, &reuse, sizeof(reuse));
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    addr.sin_port = 0;
    if (bind(ctx.listener, (struct sockaddr *)&addr, sizeof(addr)) < 0 ||
        listen(ctx.listener, 1) < 0 ||
        getsockname(ctx.listener, (struct sockaddr *)&addr, &addr_len) < 0) {
        close(ctx.listener);
        return -1;
    }
    ctx.port = ntohs(addr.sin_port);
    if (pthread_create(&ctx.thread, NULL, raw_server_thread, &ctx) != 0) {
        close(ctx.listener);
        return -1;
    }

    make_target(&target, "SEN-RAW-01", ctx.port);
    target.type = DEVICE_TYPE_ENV_SENSOR;
    device_connection_init(&conn);

    if (mode == RAW_MODE_UNSOLICITED_BYTE) {
        if (device_connection_open(&conn, &target, MOCK_PASSWORD, 1000) != 0) {
            fprintf(stderr, "Unsolicited-byte test failed to connect\n");
            device_connection_close(&conn);
            pthread_join(ctx.thread, NULL);
            close(ctx.listener);
            return -1;
        }
        usleep(50000);
        if (device_connection_check_peer(&conn) != -1 || errno != EPROTO) {
            fprintf(stderr, "Unsolicited byte did not trigger EPROTO\n");
            device_connection_close(&conn);
            pthread_join(ctx.thread, NULL);
            close(ctx.listener);
            return -1;
        }
    } else {
        if (device_connection_open(&conn, &target, MOCK_PASSWORD, 1000) == 0 ||
            errno != expected_errno) {
            fprintf(stderr, "Raw mode %d expected errno %d, got %d\n",
                    (int)mode, expected_errno, errno);
            device_connection_close(&conn);
            pthread_join(ctx.thread, NULL);
            close(ctx.listener);
            return -1;
        }
    }

    device_connection_close(&conn);
    pthread_join(ctx.thread, NULL);
    close(ctx.listener);
    return ctx.error ? -1 : 0;
}

static int test_protocol_and_peer_error_paths(void)
{
    struct discovered_device bad_target;
    struct device_connection conn;
    int sv[2];

    if (run_raw_mode(RAW_MODE_DROP_ON_INFO, ECONNRESET) < 0 ||
        run_raw_mode(RAW_MODE_BAD_INFO_PORT_ALPHA, ENODEV) < 0 ||
        run_raw_mode(RAW_MODE_BAD_INFO_PORT_ZERO, ENODEV) < 0 ||
        run_raw_mode(RAW_MODE_BAD_INFO_PORT_LONG, ENODEV) < 0 ||
        run_raw_mode(RAW_MODE_DROP_ON_AUTH, ECONNRESET) < 0 ||
        run_raw_mode(RAW_MODE_BAD_AUTH_PROTO, EPROTO) < 0 ||
        run_raw_mode(RAW_MODE_BAD_AUTH_TOKEN_NONHEX, EPROTO) < 0 ||
        run_raw_mode(RAW_MODE_UNSOLICITED_BYTE, EPROTO) < 0) {
        return -1;
    }

    /* Invalid target and stale socket_fd cleanup on reopen */
    memset(&bad_target, 0, sizeof(bad_target));
    device_connection_init(&conn);
    if (device_connection_open(&conn, &bad_target, MOCK_PASSWORD, 1000) == 0 ||
        errno != EINVAL) {
        fprintf(stderr, "Invalid target was not rejected with EINVAL\n");
        return -1;
    }

    if (socketpair(AF_UNIX, SOCK_STREAM, 0, sv) == 0) {
        make_target(&bad_target, "SEN-STALE-01", 9001U);
        conn.socket_fd = sv[0];
        conn.state = DEVICE_CONNECTION_FAILED;
        /* Invalid timeout forces fast fail after closing stale socket_fd */
        (void)device_connection_open(&conn, &bad_target, MOCK_PASSWORD, 0);
        close(sv[1]);

        /* Closed socket_fd triggers select() EBADF in check_peer */
        if (socketpair(AF_UNIX, SOCK_STREAM, 0, sv) == 0) {
            device_connection_init(&conn);
            conn.state = DEVICE_CONNECTION_CONNECTED;
            conn.socket_fd = sv[0];
            close(sv[0]);
            close(sv[1]);
            if (device_connection_check_peer(&conn) != -1) {
                fprintf(stderr, "EBADF check_peer did not fail\n");
                return -1;
            }
            conn.socket_fd = -1;
        }
    }

    return 0;
}

/* Chạy toàn bộ các ca kiểm thử kết nối thiết bị qua TCP. */
int main(void)
{
    if (test_connect_and_duplicate_prevention() < 0 ||
        test_failed_connections() < 0 ||
        test_parallel_sessions_and_reconnect() < 0 ||
        test_identity_type_port_and_validation_edges() < 0 ||
        test_protocol_and_peer_error_paths() < 0) {
        return EXIT_FAILURE;
    }

    puts("All device connection tests passed.");
    return EXIT_SUCCESS;
}
