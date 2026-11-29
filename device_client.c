#define _POSIX_C_SOURCE 200809L
#include "device_connection.h"

#include <arpa/inet.h>
#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/select.h>
#include <termios.h>
#include <unistd.h>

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

static int read_password(char password[DEVICE_PASSWORD_MAX_LEN])
{
    struct termios original;
    char input[DEVICE_PASSWORD_MAX_LEN + 2U] = { 0 };
    int is_terminal = isatty(STDIN_FILENO);
    int hide_input = 0;
    int result = -1;

    if (is_terminal) {
        struct termios hidden;

        if (tcgetattr(STDIN_FILENO, &original) < 0) {
            return -1;
        }
        hidden = original;
        hidden.c_lflag &= (tcflag_t)~ECHO;
        if (tcsetattr(STDIN_FILENO, TCSAFLUSH, &hidden) < 0) {
            return -1;
        }
        hide_input = 1;
    }

    fputs("Device password: ", stdout);
    fflush(stdout);
    if (fgets(input, sizeof(input), stdin) != NULL) {
        size_t length = strlen(input);

        if (length > 0U && input[length - 1U] == '\n') {
            input[--length] = '\0';
            if (length > 0U && input[length - 1U] == '\r') {
                input[--length] = '\0';
            }
            if (length < DEVICE_PASSWORD_MAX_LEN) {
                memcpy(password, input, length + 1U);
                result = 0;
            }
        } else if (feof(stdin) && length > 0U &&
                   length < DEVICE_PASSWORD_MAX_LEN) {
            memcpy(password, input, length + 1U);
            result = 0;
        } else {
            int ch;

            while ((ch = getchar()) != '\n' && ch != EOF) {
            }
        }
    }
    memset(input, 0, sizeof(input));

    if (hide_input) {
        int saved_errno = errno;

        if (tcsetattr(STDIN_FILENO, TCSAFLUSH, &original) < 0) {
            return -1;
        }
        errno = saved_errno;
        putchar('\n');
    }
    return result;
}

static int wait_for_session(struct device_connection *connection)
{
    while (connection->state == DEVICE_CONNECTION_CONNECTED) {
        fd_set read_set;
        int max_fd = connection->socket_fd;
        int ready;

        FD_ZERO(&read_set);
        FD_SET(STDIN_FILENO, &read_set);
        FD_SET(connection->socket_fd, &read_set);
        if (STDIN_FILENO > max_fd) {
            max_fd = STDIN_FILENO;
        }

        ready = select(max_fd + 1, &read_set, NULL, NULL, NULL);
        if (ready < 0) {
            if (errno == EINTR) {
                continue;
            }
            perror("select");
            return -1;
        }
        if (FD_ISSET(connection->socket_fd, &read_set) &&
            device_connection_check_peer(connection) < 0) {
            fprintf(stderr, "Device connection lost (state: %s)\n",
                    device_connection_state_name(connection->state));
            return -1;
        }
        if (FD_ISSET(STDIN_FILENO, &read_set)) {
            char line[128];

            if (fgets(line, sizeof(line), stdin) == NULL) {
                device_connection_close(connection);
                return 0;
            }
            device_connection_close(connection);
            puts("Device session closed (state: DISCONNECTED).");
            return 0;
        }
    }
    return connection->state == DEVICE_CONNECTION_FAILED ? -1 : 0;
}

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

    if (read_password(password) < 0 || !device_password_is_valid(password)) {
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
    puts("Press Enter to disconnect.");
    result = wait_for_session(&connection);
    if (connection.state != DEVICE_CONNECTION_DISCONNECTED) {
        device_connection_close(&connection);
    }
    return result == 0 ? EXIT_SUCCESS : EXIT_FAILURE;
}
