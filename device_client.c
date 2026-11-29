#define _POSIX_C_SOURCE 200809L
#include "auth.h"
#include "tcp_stream.h"

#include <errno.h>
#include <netdb.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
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

static int connect_to_server(const char *host, uint16_t port)
{
    struct addrinfo hints;
    struct addrinfo *addresses = NULL;
    struct addrinfo *address;
    char service[6];
    int socket_fd = -1;
    int result;

    memset(&hints, 0, sizeof(hints));
    hints.ai_family = AF_UNSPEC;
    hints.ai_socktype = SOCK_STREAM;
    snprintf(service, sizeof(service), "%u", (unsigned int)port);
    result = getaddrinfo(host, service, &hints, &addresses);
    if (result != 0) {
        fprintf(stderr, "getaddrinfo: %s\n", gai_strerror(result));
        return -1;
    }

    for (address = addresses; address != NULL; address = address->ai_next) {
        socket_fd = socket(address->ai_family, address->ai_socktype,
                           address->ai_protocol);
        if (socket_fd < 0) {
            continue;
        }
        if (connect(socket_fd, address->ai_addr, address->ai_addrlen) == 0) {
            break;
        }
        close(socket_fd);
        socket_fd = -1;
    }
    freeaddrinfo(addresses);
    if (socket_fd < 0) {
        perror("connect");
    }
    return socket_fd;
}

int main(int argc, char **argv)
{
    char application_id[AUTH_APPLICATION_ID_LENGTH + 1];
    char password[DEVICE_PASSWORD_MAX_LEN] = { 0 };
    char request[AUTH_REQUEST_MAX_LENGTH + 1];
    char token[AUTH_TOKEN_LENGTH + 1] = { 0 };
    uint16_t port;
    int socket_fd;
    int status = EXIT_FAILURE;
    int written;
    void *reply = NULL;
    uint32_t reply_length = 0;

    if (argc != 3 || parse_port(argv[2], &port) < 0) {
        fprintf(stderr, "Usage: %s <host> <port>\n", argv[0]);
        return EXIT_FAILURE;
    }
    if (auth_application_id_generate(application_id) < 0) {
        perror("auth_application_id_generate");
        return EXIT_FAILURE;
    }
    if (read_password(password) < 0 || !device_password_is_valid(password)) {
        fprintf(stderr, "Could not read a valid device password\n");
        memset(password, 0, sizeof(password));
        return EXIT_FAILURE;
    }

    written = snprintf(request, sizeof(request), "AUTH %s %s",
                       application_id, password);
    memset(password, 0, sizeof(password));
    if (written < 0 || (size_t)written >= sizeof(request)) {
        fprintf(stderr, "Authentication request is too long\n");
        return EXIT_FAILURE;
    }

    socket_fd = connect_to_server(argv[1], port);
    if (socket_fd < 0) {
        memset(request, 0, sizeof(request));
        return EXIT_FAILURE;
    }
    if (tcp_send_message(socket_fd, request, (uint32_t)written) < 0) {
        perror("tcp_send_message");
        goto cleanup;
    }
    memset(request, 0, sizeof(request));

    if (tcp_receive_message(socket_fd, &reply, &reply_length) != 1) {
        perror("tcp_receive_message");
        goto cleanup;
    }
    if (reply_length == 9U && memcmp(reply, "AUTH_FAIL", 9U) == 0) {
        fprintf(stderr, "Authentication failed\n");
        goto cleanup;
    }
    if (reply_length != 8U + AUTH_TOKEN_LENGTH ||
        memcmp(reply, "AUTH_OK ", 8U) != 0 ||
        memchr(reply, '\0', reply_length) != NULL) {
        fprintf(stderr, "Invalid authentication response\n");
        goto cleanup;
    }
    memcpy(token, (const char *)reply + 8U, AUTH_TOKEN_LENGTH);
    token[AUTH_TOKEN_LENGTH] = '\0';
    if (!auth_token_is_valid(token)) {
        fprintf(stderr, "Invalid authentication token\n");
        goto cleanup;
    }

    puts("Authentication successful. Session token is stored in memory.");
    puts("Press Enter to close the authenticated session.");
    (void)getchar();
    status = EXIT_SUCCESS;

cleanup:
    if (reply != NULL) {
        memset(reply, 0, reply_length);
        free(reply);
    }
    memset(token, 0, sizeof(token));
    memset(application_id, 0, sizeof(application_id));
    memset(request, 0, sizeof(request));
    close(socket_fd);
    return status;
}
