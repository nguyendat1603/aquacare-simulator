#define _POSIX_C_SOURCE 200809L
#include "device_session.h"

#include "control.h"
#include "tcp_stream.h"

#include <ctype.h>
#include <errno.h>
#include <math.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/select.h>
#include <termios.h>
#include <unistd.h>

/* Đọc một dòng từ stdin; trả 1 nếu thành công, 0 nếu EOF, -1 nếu lỗi, -2 nếu dòng quá dài. */
int device_session_read_fd_line(char *buffer, size_t buffer_size)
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

/* Loại bỏ khoảng trắng ở đầu và cuối chuỗi ngay tại chỗ. */
void device_session_trim_whitespace(char *text)
{
    size_t length;
    char *start;

    if (text == NULL) {
        return;
    }
    length = strlen(text);
    start = text;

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

/* Tách dòng văn bản thành các token cách nhau bởi khoảng trắng và trả về số lượng token. */
size_t device_session_split_tokens(char *line, char **tokens, size_t max_tokens)
{
    size_t count = 0;
    char *cursor = line;

    if (line == NULL || tokens == NULL) {
        return 0U;
    }
    while (*cursor != '\0' && count < max_tokens) {
        while (*cursor != '\0' && isspace((unsigned char)*cursor)) {
            ++cursor;
        }
        if (*cursor == '\0') {
            break;
        }
        tokens[count++] = cursor;
        while (*cursor != '\0' && !isspace((unsigned char)*cursor)) {
            ++cursor;
        }
        if (*cursor != '\0') {
            *cursor = '\0';
            ++cursor;
        }
    }
    return count;
}

/* In lời nhắc và đọc mật khẩu từ stdin (ẩn ký tự khi chạy trên terminal); trả 0 nếu hợp lệ. */
int device_session_read_password(const char *prompt,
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
    line_status = device_session_read_fd_line(input, sizeof(input));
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

/* Gửi bản tin điều khiển tới thiết bị, nhận phản hồi, đồng bộ trạng thái và in kết quả. */
static int send_and_print_reply(struct device_connection *connection,
                                const void *payload,
                                uint32_t payload_length)
{
    void *reply = NULL;
    uint32_t reply_length = 0;
    int recv_status;

    if (tcp_send_message(connection->socket_fd, payload, payload_length) < 0) {
        perror("tcp_send_message");
        return -1;
    }
    recv_status = tcp_receive_message(connection->socket_fd, &reply,
                                      &reply_length);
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

        if (reply_length >= 8U &&
            memcmp(text, "OK|FEED|", 8U) == 0) {
            printf("Feeding schedule configured successfully: %.*s\n",
                   (int)(reply_length - 8U), text + 8U);
        } else if (reply_length >= 12U &&
                   memcmp(text, "OK|FEED_NOW|", 12U) == 0) {
            printf("Direct feeding simulated successfully: Wf=%.*s kg\n",
                   (int)(reply_length - 12U), text + 12U);
        } else if (reply_length >= 10U &&
                   memcmp(text, "OK|STATUS|", 10U) == 0) {
            struct aquacare_device snapshot;

            if (control_parse_status_response(text, reply_length,
                                              &snapshot) == 0) {
                if (strcmp(snapshot.id, connection->device.id) != 0 ||
                    snapshot.tcp_port != connection->device.tcp_port ||
                    (connection->device.type != DEVICE_TYPE_UNKNOWN &&
                     snapshot.type != connection->device.type)) {
                    fprintf(stderr,
                            "Device identity mismatch on %s:%u: expected %s (%s, port %u), got %s (%s, port %u). Closing session.\n",
                            connection->device.ip_address,
                            (unsigned int)connection->device.tcp_port,
                            connection->device.id,
                            device_type_to_string(connection->device.type),
                            (unsigned int)connection->device.tcp_port,
                            snapshot.id,
                            device_type_to_string(snapshot.type),
                            (unsigned int)snapshot.tcp_port);
                    memset(reply, 0, reply_length);
                    free(reply);
                    device_connection_close(connection);
                    errno = ENODEV;
                    return -1;
                }
                if (connection->device.type == DEVICE_TYPE_UNKNOWN) {
                    connection->device.type = snapshot.type;
                }
                connection->device.is_on = snapshot.is_on;
                memcpy(connection->device.name, snapshot.name,
                       sizeof(connection->device.name));
                puts("[Authenticated Status]");
                device_print_info(&snapshot, stdout);
            } else {
                fwrite(text, 1U, reply_length, stdout);
                if (text[reply_length - 1U] != '\n') {
                    putchar('\n');
                }
            }
        } else {
            if (reply_length == 11U && memcmp(text, "OK|POWER|ON", 11U) == 0) {
                connection->device.is_on = true;
            } else if (reply_length == 12U &&
                       memcmp(text, "OK|POWER|OFF", 12U) == 0) {
                connection->device.is_on = false;
            }
            fwrite(text, 1U, reply_length, stdout);
            if (text[reply_length - 1U] != '\n') {
                putchar('\n');
            }
        }
        memset(reply, 0, reply_length);
    }
    free(reply);
    return 0;
}

/* Hỏi mật khẩu cũ/mới, kiểm tra xác nhận rồi gửi yêu cầu đổi mật khẩu thiết bị. */
static int handle_password_change_command(struct device_connection *connection)
{
    char old_pw[DEVICE_PASSWORD_MAX_LEN] = { 0 };
    char new_pw[DEVICE_PASSWORD_MAX_LEN] = { 0 };
    char confirm_pw[DEVICE_PASSWORD_MAX_LEN] = { 0 };
    char request[CONTROL_REQUEST_MAX_LEN + 1U] = { 0 };
    size_t request_len = 0;
    int status = 0;

    if (device_session_read_password("Current password: ", old_pw) < 0 ||
        !device_password_is_valid(old_pw)) {
        fprintf(stderr, "Invalid current password input\n");
        goto cleanup;
    }
    if (device_session_read_password("New password: ", new_pw) < 0 ||
        !device_password_is_valid(new_pw)) {
        fprintf(stderr,
                "Invalid new password (1..63 printable non-space chars, no '|')\n");
        goto cleanup;
    }
    if (device_session_read_password("Confirm new password: ", confirm_pw) < 0 ||
        strcmp(new_pw, confirm_pw) != 0) {
        fprintf(stderr, "New password confirmation does not match\n");
        goto cleanup;
    }

    if (control_build_change_password_request(connection->application_id,
                                              connection->token,
                                              old_pw, new_pw,
                                              request, sizeof(request),
                                              &request_len) < 0) {
        fprintf(stderr, "Could not build password change request\n");
        goto cleanup;
    }
    if (send_and_print_reply(connection, request,
                             (uint32_t)request_len) < 0) {
        status = -1;
    }

cleanup:
    memset(old_pw, 0, sizeof(old_pw));
    memset(new_pw, 0, sizeof(new_pw));
    memset(confirm_pw, 0, sizeof(confirm_pw));
    memset(request, 0, sizeof(request));
    return status;
}

/* Chuyển đổi chuỗi thành số thực hữu hạn chặt chẽ và lưu vào out_value. */
static int parse_double_value(const char *text, double *out_value)
{
    char *end = NULL;
    double value;

    if (text == NULL || text[0] == '\0' || isspace((unsigned char)text[0]) ||
        out_value == NULL) {
        return -1;
    }
    errno = 0;
    value = strtod(text, &end);
    if (errno != 0 || end == text || *end != '\0' || !isfinite(value)) {
        return -1;
    }
    *out_value = value;
    return 0;
}

/* In lời nhắc, đọc một dòng từ stdin, cắt khoảng trắng và báo lỗi nếu rỗng. */
static int prompt_line(const char *prompt, char *buffer, size_t buffer_size)
{
    int rc;

    fputs(prompt, stdout);
    fflush(stdout);
    rc = device_session_read_fd_line(buffer, buffer_size);
    if (rc <= 0) {
        return -1;
    }
    device_session_trim_whitespace(buffer);
    return buffer[0] != '\0' ? 0 : -1;
}

/* Xử lý lệnh set-pump để cấu hình lưu lượng V và thời gian chạy T cho máy bơm. */
static int handle_set_pump_command(struct device_connection *connection,
                                   size_t argc, char *const *argv)
{
    char v_buf[64];
    char t_buf[64];
    const char *v_str;
    const char *t_str;
    double flow = 0.0;
    double duration = 0.0;
    char request[CONTROL_REQUEST_MAX_LEN + 1U];
    size_t request_len = 0;

    if (argc == 3U) {
        v_str = argv[1];
        t_str = argv[2];
    } else if (argc == 1U) {
        if (prompt_line("Flow rate V (m3/h): ", v_buf, sizeof(v_buf)) < 0 ||
            prompt_line("Duration T (hours): ", t_buf, sizeof(t_buf)) < 0) {
            puts("Cancelled.");
            return 0;
        }
        v_str = v_buf;
        t_str = t_buf;
    } else {
        puts("Usage: set-pump <flow_m3_per_h> <duration_hours>");
        return 0;
    }

    if (parse_double_value(v_str, &flow) < 0 ||
        parse_double_value(t_str, &duration) < 0 ||
        control_build_set_pump_request(connection->application_id,
                                       connection->token,
                                       flow, duration,
                                       request, sizeof(request),
                                       &request_len) < 0) {
        puts("Invalid pump parameters (V in (0, 10000], T in (0, 168]).");
        return 0;
    }
    return send_and_print_reply(connection, request, (uint32_t)request_len);
}

/* Xử lý lệnh set-aerator để cấu hình tốc độ quay C và các khung giờ sục khí. */
static int handle_set_aerator_command(struct device_connection *connection,
                                      size_t argc, char *const *argv)
{
    char c_buf[64];
    char s_buf[160];
    const char *c_str;
    const char *s_str;
    double speed_rpm = 0.0;
    struct device_time_window windows[DEVICE_MAX_SCHEDULES];
    size_t window_count = 0;
    char request[CONTROL_REQUEST_MAX_LEN + 1U];
    size_t request_len = 0;

    if (argc == 3U) {
        c_str = argv[1];
        s_str = argv[2];
    } else if (argc == 1U) {
        if (prompt_line("Speed C (rpm): ", c_buf, sizeof(c_buf)) < 0 ||
            prompt_line("Schedules (HH:MM-HH:MM,...): ", s_buf,
                        sizeof(s_buf)) < 0) {
            puts("Cancelled.");
            return 0;
        }
        c_str = c_buf;
        s_str = s_buf;
    } else {
        puts("Usage: set-aerator <speed_rpm> <HH:MM-HH:MM[,HH:MM-HH:MM...]>");
        return 0;
    }

    if (parse_double_value(c_str, &speed_rpm) < 0 ||
        device_parse_time_window_list(s_str, windows, DEVICE_MAX_SCHEDULES,
                                      &window_count) < 0 ||
        control_build_set_aerator_request(connection->application_id,
                                          connection->token,
                                          speed_rpm, windows, window_count,
                                          request, sizeof(request),
                                          &request_len) < 0) {
        puts("Invalid aerator parameters (C in (0, 10000], schedules HH:MM-HH:MM,...).");
        return 0;
    }
    return send_and_print_reply(connection, request, (uint32_t)request_len);
}

/* Xử lý lệnh set-ph để cấu hình lượng vôi Wca và ngưỡng pH tối thiểu cho bộ cân bằng pH. */
static int handle_set_ph_command(struct device_connection *connection,
                                 size_t argc, char *const *argv)
{
    char w_buf[64];
    char p_buf[64];
    const char *w_str;
    const char *p_str;
    double lime_kg = 0.0;
    double ph_min = 0.0;
    char request[CONTROL_REQUEST_MAX_LEN + 1U];
    size_t request_len = 0;

    if (argc == 3U) {
        w_str = argv[1];
        p_str = argv[2];
    } else if (argc == 1U) {
        if (prompt_line("Lime amount Wca (kg): ", w_buf, sizeof(w_buf)) < 0 ||
            prompt_line("Minimum pH (pHmin): ", p_buf, sizeof(p_buf)) < 0) {
            puts("Cancelled.");
            return 0;
        }
        w_str = w_buf;
        p_str = p_buf;
    } else {
        puts("Usage: set-ph <lime_kg> <ph_min>");
        return 0;
    }

    if (parse_double_value(w_str, &lime_kg) < 0 ||
        parse_double_value(p_str, &ph_min) < 0 ||
        control_build_set_ph_request(connection->application_id,
                                     connection->token,
                                     lime_kg, ph_min,
                                     request, sizeof(request),
                                     &request_len) < 0) {
        puts("Invalid pH balancer parameters (Wca in (0, 1000], pHmin in (0, 14]).");
        return 0;
    }
    return send_and_print_reply(connection, request, (uint32_t)request_len);
}

/* Xử lý lệnh set-feed để cài đặt hoặc cập nhật mốc giờ cho ăn và khối lượng thức ăn Wf. */
static int handle_set_feed_command(struct device_connection *connection,
                                   size_t argc, char *const *argv)
{
    char time_buf[16];
    char feed_buf[64];
    const char *time_str;
    const char *feed_str;
    struct device_time_point feed_time;
    double feed_kg = 0.0;
    char request[CONTROL_REQUEST_MAX_LEN + 1U];
    size_t request_len = 0;

    if (argc == 3U) {
        time_str = argv[1];
        feed_str = argv[2];
    } else if (argc == 1U) {
        if (prompt_line("Feeding time (HH:MM): ", time_buf,
                        sizeof(time_buf)) < 0 ||
            prompt_line("Feed amount Wf (kg): ", feed_buf,
                        sizeof(feed_buf)) < 0) {
            puts("Cancelled.");
            return 0;
        }
        time_str = time_buf;
        feed_str = feed_buf;
    } else {
        puts("Usage: set-feed <HH:MM> <feed_kg>");
        return 0;
    }

    if (device_parse_time_point(time_str, &feed_time) < 0 ||
        parse_double_value(feed_str, &feed_kg) < 0 ||
        control_build_set_feed_request(connection->application_id,
                                       connection->token,
                                       feed_time, feed_kg,
                                       request, sizeof(request),
                                       &request_len) < 0) {
        puts("Invalid feeding parameters (time HH:MM; Wf in (0, 1000] kg).");
        return 0;
    }
    return send_and_print_reply(connection, request, (uint32_t)request_len);
}

/* Xử lý lệnh feed-now để mô phỏng việc cho ăn ngay với khối lượng Wf chỉ định. */
static int handle_feed_now_command(struct device_connection *connection,
                                   size_t argc, char *const *argv)
{
    char feed_buf[64];
    const char *feed_str;
    double feed_kg = 0.0;
    char request[CONTROL_REQUEST_MAX_LEN + 1U];
    size_t request_len = 0;

    if (argc == 2U) {
        feed_str = argv[1];
    } else if (argc == 1U) {
        if (prompt_line("Feed amount Wf (kg): ", feed_buf,
                        sizeof(feed_buf)) < 0) {
            puts("Cancelled.");
            return 0;
        }
        feed_str = feed_buf;
    } else {
        puts("Usage: feed-now <feed_kg>");
        return 0;
    }

    if (parse_double_value(feed_str, &feed_kg) < 0 ||
        control_build_feed_now_request(connection->application_id,
                                       connection->token, feed_kg,
                                       request, sizeof(request),
                                       &request_len) < 0) {
        puts("Invalid feed amount (Wf in (0, 1000] kg).");
        return 0;
    }
    return send_and_print_reply(connection, request, (uint32_t)request_len);
}

/* Xử lý lệnh status để truy vấn thông tin và thông số thiết bị sau khi xác thực. */
static int handle_status_command(struct device_connection *connection,
                                 size_t argc)
{
    char request[CONTROL_REQUEST_MAX_LEN + 1U];
    size_t request_len = 0;
    int rc;

    if (argc != 1U) {
        puts("Usage: status");
        return 0;
    }
    if (control_build_get_status_request(connection->application_id,
                                         connection->token,
                                         request, sizeof(request),
                                         &request_len) < 0) {
        puts("Could not build status request.");
        return 0;
    }
    rc = send_and_print_reply(connection, request, (uint32_t)request_len);
    memset(request, 0, sizeof(request));
    return rc;
}

/* Xử lý lệnh logs để lấy danh sách nhật ký hoạt động gần đây của thiết bị. */
static int handle_logs_command(struct device_connection *connection,
                               size_t argc, char *const *argv)
{
    size_t count = CONTROL_DEFAULT_LOG_COUNT;
    char request[CONTROL_REQUEST_MAX_LEN + 1U];
    size_t request_len = 0;
    int rc;

    if (argc == 2U) {
        char *end = NULL;
        unsigned long parsed;

        errno = 0;
        parsed = strtoul(argv[1], &end, 10);
        if (errno != 0 || end == argv[1] || *end != '\0' ||
            parsed == 0UL || parsed > CONTROL_MAX_LOG_COUNT) {
            printf("Invalid log count (1..%u).\n",
                   (unsigned int)CONTROL_MAX_LOG_COUNT);
            return 0;
        }
        count = (size_t)parsed;
    } else if (argc != 1U) {
        puts("Usage: logs [count]");
        return 0;
    }

    if (control_build_get_logs_request(connection->application_id,
                                       connection->token,
                                       count,
                                       request, sizeof(request),
                                       &request_len) < 0) {
        puts("Could not build logs request.");
        return 0;
    }
    rc = send_and_print_reply(connection, request, (uint32_t)request_len);
    memset(request, 0, sizeof(request));
    return rc;
}

/* In hướng dẫn các lệnh hỗ trợ trong phiên điều khiển thiết bị. */
static void print_command_help(void)
{
    puts("Commands:\n"
         "  status                                    Query authenticated device params\n"
         "  logs [<count>]                            Fetch recent device activity logs\n"
         "  info                                      Show unauthenticated summary\n"
         "  on | off                                  Turn device ON/OFF\n"
         "  passwd                                    Change device password\n"
         "  set-pump [<V> <T>]                        Set pump flow & hours\n"
         "  set-aerator [<C> <HH:MM-HH:MM,...>]       Set aerator rpm & schedules\n"
         "  set-ph [<Wca> <pHmin>]                    Set lime kg & pHmin\n"
         "  set-feed [<HH:MM> <Wf>]                   Set or update a feeding time\n"
         "  feed-now [<Wf>]                           Simulate immediate feeding\n"
         "  help                                      Show this help\n"
         "  quit (or press Enter)                     Disconnect");
}

/* Chạy vòng lặp tương tác điều khiển thiết bị qua phiên kết nối đã xác thực. */
int device_session_run(struct device_connection *connection)
{
    if (connection == NULL ||
        connection->state != DEVICE_CONNECTION_CONNECTED ||
        connection->socket_fd < 0 ||
        !auth_token_is_valid(connection->token)) {
        errno = EINVAL;
        return -1;
    }

    if (handle_status_command(connection, 1U) < 0) {
        device_connection_close(connection);
        return -1;
    }

    puts("Commands: status | logs | info | on | off | passwd | set-pump | set-aerator | set-ph | set-feed | feed-now | help | quit");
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
            char line[256];
            char *tokens[5];
            size_t argc_cmd;
            int line_rc = device_session_read_fd_line(line, sizeof(line));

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
            device_session_trim_whitespace(line);
            if (line[0] == '\0' || strcmp(line, "quit") == 0 ||
                strcmp(line, "exit") == 0) {
                device_connection_close(connection);
                puts("Device session closed (state: DISCONNECTED).");
                return 0;
            }

            argc_cmd = device_session_split_tokens(line, tokens, 5U);
            if (strcmp(tokens[0], "status") == 0) {
                if (handle_status_command(connection, argc_cmd) < 0) {
                    device_connection_close(connection);
                    return -1;
                }
            } else if (strcmp(tokens[0], "logs") == 0) {
                if (handle_logs_command(connection, argc_cmd, tokens) < 0) {
                    device_connection_close(connection);
                    return -1;
                }
            } else if (argc_cmd == 1U && strcmp(tokens[0], "info") == 0) {
                if (send_and_print_reply(connection, "INFO", 4U) < 0) {
                    device_connection_close(connection);
                    return -1;
                }
            } else if (argc_cmd == 1U &&
                       (strcmp(tokens[0], "on") == 0 ||
                        strcmp(tokens[0], "off") == 0)) {
                char request[CONTROL_REQUEST_MAX_LEN + 1U];
                size_t request_len = 0;
                bool power_on = (strcmp(tokens[0], "on") == 0);

                if (control_build_set_power_request(connection->application_id,
                                                    connection->token,
                                                    power_on,
                                                    request, sizeof(request),
                                                    &request_len) < 0 ||
                    send_and_print_reply(connection, request,
                                         (uint32_t)request_len) < 0) {
                    memset(request, 0, sizeof(request));
                    device_connection_close(connection);
                    return -1;
                }
                memset(request, 0, sizeof(request));
            } else if (argc_cmd == 1U && strcmp(tokens[0], "passwd") == 0) {
                if (handle_password_change_command(connection) < 0) {
                    device_connection_close(connection);
                    return -1;
                }
            } else if (strcmp(tokens[0], "set-pump") == 0) {
                if (handle_set_pump_command(connection, argc_cmd, tokens) < 0) {
                    device_connection_close(connection);
                    return -1;
                }
            } else if (strcmp(tokens[0], "set-aerator") == 0) {
                if (handle_set_aerator_command(connection, argc_cmd,
                                               tokens) < 0) {
                    device_connection_close(connection);
                    return -1;
                }
            } else if (strcmp(tokens[0], "set-ph") == 0) {
                if (handle_set_ph_command(connection, argc_cmd, tokens) < 0) {
                    device_connection_close(connection);
                    return -1;
                }
            } else if (strcmp(tokens[0], "set-feed") == 0) {
                if (handle_set_feed_command(connection, argc_cmd, tokens) < 0) {
                    device_connection_close(connection);
                    return -1;
                }
            } else if (strcmp(tokens[0], "feed-now") == 0) {
                if (handle_feed_now_command(connection, argc_cmd, tokens) < 0) {
                    device_connection_close(connection);
                    return -1;
                }
            } else if (argc_cmd == 1U && strcmp(tokens[0], "help") == 0) {
                print_command_help();
            } else {
                puts("Unknown command. Type 'help' to see available commands.");
            }

            fputs("> ", stdout);
            fflush(stdout);
        }
    }
    return connection->state == DEVICE_CONNECTION_FAILED ? -1 : 0;
}
