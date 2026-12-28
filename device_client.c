#define _POSIX_C_SOURCE 200809L
#include "device_connection.h"
#include "device_session.h"

#include <arpa/inet.h>
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* Chuyển đổi chuỗi đối số thành số cổng TCP hợp lệ (1..65535). */
static int parse_port(const char *text, uint16_t *port)
{
    char *end = NULL;
    unsigned long value;

    errno = 0;
    value = strtoul(text, &end, 10);
    if (errno != 0 || end == text || *end != '\0' ||
        value == 0UL || value > 65535UL) {
        return -1;
    }
    *port = (uint16_t)value;
    return 0;
}

/* Điểm vào CLI client: kiểm tra tham số, đọc mật khẩu, kết nối thiết bị và chạy phiên điều khiển. */
int main(int argc, char **argv)
{
    struct discovered_device target;
    struct device_connection connection;
    struct in_addr address;
    char password[DEVICE_PASSWORD_MAX_LEN] = { 0 };
    uint16_t port;
    int result;

    if (argc != 4 || parse_port(argv[3], &port) < 0 ||
        !device_id_is_valid(argv[1]) ||
        inet_pton(AF_INET, argv[2], &address) != 1) {
        fprintf(stderr, "Usage: %s <device_id> <ipv4_address> <tcp_port>\n",
                argv[0]);
        return EXIT_FAILURE;
    }

    memset(&target, 0, sizeof(target));
    memcpy(target.id, argv[1], strlen(argv[1]) + 1U);
    if (inet_ntop(AF_INET, &address, target.ip_address,
                  sizeof(target.ip_address)) == NULL) {
        perror("inet_ntop");
        return EXIT_FAILURE;
    }
    target.tcp_port = port;

    if (device_session_read_password("Device password: ", password) < 0 ||
        !device_password_is_valid(password)) {
        fprintf(stderr, "Could not read a valid device password\n");
        memset(password, 0, sizeof(password));
        return EXIT_FAILURE;
    }
    device_connection_init(&connection);
    result = device_connection_open(&connection, &target, password, 3000);
    memset(password, 0, sizeof(password));
    if (result < 0) {
        fprintf(stderr, "Connection to device %s failed (state: %s)\n",
                target.id,
                device_connection_state_name(connection.state));
        perror("device_connection_open");
        return EXIT_FAILURE;
    }

    printf("Connected to device %s at %s:%u (state: %s).\n",
           connection.device.id, connection.device.ip_address,
           (unsigned int)connection.device.tcp_port,
           device_connection_state_name(connection.state));
    result = device_session_run(&connection);
    if (connection.state != DEVICE_CONNECTION_DISCONNECTED) {
        device_connection_close(&connection);
    }
    return result == 0 ? EXIT_SUCCESS : EXIT_FAILURE;
}
