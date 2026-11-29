#define _POSIX_C_SOURCE 200809L
#include "control.h"
#include "device_connection.h"
#include "tcp_stream.h"

#include <arpa/inet.h>
#include <ctype.h>
#include <errno.h>
#include <stdbool.h>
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

static int read_fd_line(char *buffer, size_t buffer_size)
{
    size_t pos = 0;

    if (buffer == NULL || buffer_size == 0U) {
        return -1;
    }
    for (;;) {
        char ch;
        ssize_t n = read(STDIN_FILENO, &ch, 1U);

        if (n < 0) {
            if (errno == EINTR) {
                continue;
            }
            return -1;
        }
        if (n == 0) {
            if (pos == 0U) {
                buffer[0] = '\0';
                return 0;
            }
            break;
        }
        if (ch == '\n') {
            break;
        }
        if (pos + 1U < buffer_size) {
            buffer[pos++] = ch;
        } else {
            while ((n = read(STDIN_FILENO, &ch, 1U)) > 0 && ch != '\n') {
            }
            buffer[0] = '\0';
            return -2;
        }
    }
    if (pos > 0U && buffer[pos - 1U] == '\r') {
        --pos;
    }
    buffer[pos] = '\0';
    return 1;
}

static void trim_whitespace(char *text)
{
    size_t length = strlen(text);
    char *start = text;

    while (length > 0U && isspace((unsigned char)text[length - 1U])) {
        text[--length] = '\0';
    }
    while (*start != '\0' && isspace((unsigned char)*start)) {
        ++start;
    }
    if (start != text) {
        memmove(text, start, strlen(start) + 1U);
    }
}

static int read_password_prompt(const char *prompt,
                                char password[DEVICE_PASSWORD_MAX_LEN])
{
    struct termios original;
    char input[DEVICE_PASSWORD_MAX_LEN] = { 0 };
    int is_terminal = isatty(STDIN_FILENO);
    int hide_input = 0;
    int line_status;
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

    fputs(prompt, stdout);
    fflush(stdout);
    line_status = read_fd_line(input, sizeof(input));
    if (line_status == 1) {
        memcpy(password, input, strlen(input) + 1U);
        result = 0;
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

static int send_and_print_reply(int socket_fd, const void *payload,
                                uint32_t payload_length)
{
    void *reply = NULL;
    uint32_t reply_length = 0;
    int recv_status;

    if (tcp_send_message(socket_fd, payload, payload_length) < 0) {
        perror("tcp_send_message");
        return -1;
    }
    recv_status = tcp_receive_message(socket_fd, &reply, &reply_length);
    if (recv_status != 1) {
        if (recv_status == 0) {
            fprintf(stderr, "Device closed the connection\n");
        } else {
            perror("tcp_receive_message");
        }
        return -1;
    }

    if (reply_length > 0U) {
        const char *text = reply;

        fwrite(text, 1U, reply_length, stdout);
        if (text[reply_length - 1U] != '\n') {
            putchar('\n');
        }
        memset(reply, 0, reply_length);
    }
    free(reply);
    return 0;
}

static int handle_password_change_command(int socket_fd,
                                          const char *application_id,
                                          const char *token)
{
    char old_pw[DEVICE_PASSWORD_MAX_LEN] = { 0 };
    char new_pw[DEVICE_PASSWORD_MAX_LEN] = { 0 };
    char confirm_pw[DEVICE_PASSWORD_MAX_LEN] = { 0 };
    char request[CONTROL_REQUEST_MAX_LEN + 1U] = { 0 };
    size_t request_len = 0;
    int status = 0;

    if (read_password_prompt("Current password: ", old_pw) < 0 ||
        !device_password_is_valid(old_pw)) {
        fprintf(stderr, "Invalid current password input\n");
        goto cleanup;
    }
    if (read_password_prompt("New password: ", new_pw) < 0 ||
        !device_password_is_valid(new_pw)) {
        fprintf(stderr,
                "Invalid new password (1..63 printable non-space chars, no '|')\n");
        goto cleanup;
    }
    if (read_password_prompt("Confirm new password: ", confirm_pw) < 0 ||
        strcmp(new_pw, confirm_pw) != 0) {
        fprintf(stderr, "New password confirmation does not match\n");
        goto cleanup;
    }

    if (control_build_change_password_request(application_id, token,
                                              old_pw, new_pw,
                                              request, sizeof(request),
                                              &request_len) < 0) {
        fprintf(stderr, "Could not build password change request\n");
        goto cleanup;
    }
    if (send_and_print_reply(socket_fd, request, (uint32_t)request_len) < 0) {
        status = -1;
    }

cleanup:
    memset(old_pw, 0, sizeof(old_pw));
    memset(new_pw, 0, sizeof(new_pw));
    memset(confirm_pw, 0, sizeof(confirm_pw));
    memset(request, 0, sizeof(request));
    return status;
}

static int wait_for_session(struct device_connection *connection)
{
    if (send_and_print_reply(connection->socket_fd, "INFO", 4U) < 0) {
        device_connection_close(connection);
        return -1;
    }

    puts("Commands: info | on | off | passwd | quit (or press Enter to disconnect)");
    fputs("> ", stdout);
    fflush(stdout);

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
            int line_rc = read_fd_line(line, sizeof(line));

            if (line_rc == -2) {
                puts("Command too long.");
                fputs("> ", stdout);
                fflush(stdout);
                continue;
            }
            if (line_rc <= 0) {
                device_connection_close(connection);
                puts("Device session closed (state: DISCONNECTED).");
                return 0;
            }
            trim_whitespace(line);
            if (line[0] == '\0' || strcmp(line, "quit") == 0 ||
                strcmp(line, "exit") == 0) {
                device_connection_close(connection);
                puts("Device session closed (state: DISCONNECTED).");
                return 0;
            }

            if (strcmp(line, "info") == 0) {
                if (send_and_print_reply(connection->socket_fd, "INFO", 4U) < 0) {
                    device_connection_close(connection);
                    return -1;
                }
            } else if (strcmp(line, "on") == 0 || strcmp(line, "off") == 0) {
                char request[CONTROL_REQUEST_MAX_LEN + 1U];
                size_t request_len = 0;
                bool power_on = (strcmp(line, "on") == 0);

                if (control_build_set_power_request(connection->application_id,
                                                    connection->token,
                                                    power_on,
                                                    request, sizeof(request),
                                                    &request_len) < 0 ||
                    send_and_print_reply(connection->socket_fd, request,
                                         (uint32_t)request_len) < 0) {
                    memset(request, 0, sizeof(request));
                    device_connection_close(connection);
                    return -1;
                }
                memset(request, 0, sizeof(request));
            } else if (strcmp(line, "passwd") == 0) {
                if (handle_password_change_command(connection->socket_fd,
                                                   connection->application_id,
                                                   connection->token) < 0) {
                    device_connection_close(connection);
                    return -1;
                }
            } else {
                puts("Unknown command. Use: info | on | off | passwd | quit");
            }

            fputs("> ", stdout);
            fflush(stdout);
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

    if (read_password_prompt("Device password: ", password) < 0 ||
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
    result = wait_for_session(&connection);
    if (connection.state != DEVICE_CONNECTION_DISCONNECTED) {
        device_connection_close(&connection);
    }
    return result == 0 ? EXIT_SUCCESS : EXIT_FAILURE;
}
