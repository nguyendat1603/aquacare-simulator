#define _POSIX_C_SOURCE 200809L
#include "auth.h"
#include "control.h"
#include "device.h"
#include "device_log.h"
#include "discovery.h"
#include "tcp_stream.h"

#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/select.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>

#define CLIENT_OUTPUT_LIMIT (4U * (TCP_STREAM_MAX_MESSAGE_SIZE + 4U))
#define CLIENT_WRITE_BUDGET (64U * 1024U)

struct queued_frame {
    unsigned char *data;
    size_t length;
    size_t sent;
    struct queued_frame *next;
};

struct client_state {
    int active;
    int socket_fd;
    char device_id[DEVICE_ID_MAX_LEN];
    struct tcp_message_parser parser;
    struct auth_session auth;
    struct queued_frame *output_head;
    struct queued_frame *output_tail;
    size_t output_bytes;
};

struct cli_overrides {
    enum device_type type;
    uint16_t tcp_port;
    uint16_t discovery_port;
    const char *custom_id;
    const char *custom_name;
    const char *custom_password;
    const char *log_file;

    int has_salinity;
    double salinity_ppt;
    int has_oxygen;
    double oxygen_mg_l;
    int has_ph;
    double ph;

    int has_flow;
    double flow_rate_m3_per_h;
    int has_duration;
    double duration_hours;

    int has_rpm;
    double speed_rpm;
    int has_schedules;
    struct device_time_window schedules[DEVICE_MAX_SCHEDULES];
    size_t schedule_count;

    int has_lime;
    double lime_kg;
    int has_ph_min;
    double ph_min;

    int has_feed;
    double feed_kg;
    int has_feed_times;
    struct device_time_point feed_times[DEVICE_MAX_FEED_TIMES];
    size_t feed_time_count;
};

static volatile sig_atomic_t stop_requested;

/* Bộ xử lý tín hiệu SIGINT/SIGTERM để đặt cờ dừng máy chủ thiết bị. */
static void handle_stop_signal(int signal_number)
{
    (void)signal_number;
    stop_requested = 1;
}

/* Bật chế độ không chặn (O_NONBLOCK) cho socket; trả về 0 nếu thành công, -1 nếu lỗi. */
static int set_nonblocking(int socket_fd)
{
    int flags = fcntl(socket_fd, F_GETFL, 0);

    if (flags < 0 || fcntl(socket_fd, F_SETFL, flags | O_NONBLOCK) < 0) {
        return -1;
    }
    return 0;
}

/* Phân tích chuỗi số cổng hợp lệ trong khoảng 1..65535; trả về 0 nếu hợp lệ, -1 nếu lỗi. */
static int parse_port(const char *text, uint16_t *port)
{
    char *end = NULL;
    unsigned long value;

    if (text == NULL || text[0] == '\0') {
        return -1;
    }
    errno = 0;
    value = strtoul(text, &end, 10);
    if (errno != 0 || end == text || *end != '\0' ||
        value == 0UL || value > 65535UL) {
        return -1;
    }
    *port = (uint16_t)value;
    return 0;
}

/* Phân tích đối số dòng lệnh thành số thực double hữu hạn; trả về 0 nếu hợp lệ, -1 nếu lỗi. */
static int parse_double_arg(const char *text, double *out_value)
{
    char *end = NULL;
    double value;

    if (text == NULL || text[0] == '\0') {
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

/* Phân tích danh sách khung giờ chạy máy quạt nước từ đối số dòng lệnh; trả về 0 nếu hợp lệ, -1 nếu lỗi. */
static int parse_schedule_list(const char *text,
                               struct device_time_window *windows,
                               size_t *out_count)
{
    return device_parse_time_window_list(text, windows, DEVICE_MAX_SCHEDULES,
                                         out_count);
}

/* Phân tích danh sách mốc giờ cho ăn (HH:MM,...) từ đối số dòng lệnh; trả về 0 nếu hợp lệ, -1 nếu lỗi. */
static int parse_feed_time_list(const char *text,
                                struct device_time_point *times,
                                size_t *out_count)
{
    size_t count = 0;
    const char *cursor = text;

    if (text == NULL || text[0] == '\0') {
        return -1;
    }
    for (;;) {
        const char *comma = strchr(cursor, ',');
        size_t len = (comma != NULL) ? (size_t)(comma - cursor) : strlen(cursor);
        char item[16];

        if (len == 0U || len >= sizeof(item) || count >= DEVICE_MAX_FEED_TIMES) {
            return -1;
        }
        memcpy(item, cursor, len);
        item[len] = '\0';
        if (device_parse_time_point(item, &times[count]) < 0) {
            return -1;
        }
        ++count;
        if (comma == NULL) {
            break;
        }
        cursor = comma + 1;
    }

    *out_count = count;
    return 0;
}

/* In hướng dẫn sử dụng và danh sách tùy chọn dòng lệnh ra stderr. */
static void print_usage(const char *program_name)
{
    fprintf(stderr,
            "Usage: %s --type <env_sensor|water_pump|aerator|ph_balancer|auto_feeder> [options]\n"
            "Options:\n"
            "  --port <tcp_port>               TCP port (default: %u)\n"
            "  --discovery-port <udp_port>     UDP discovery port (default: %u)\n"
            "  --id <custom_id>                Custom device ID\n"
            "  --name <custom_name>            Custom device name\n"
            "  --password <password>           Set this device's password\n"
            "  --log-file <path>               Activity log file (default: <id>.log)\n"
            "  --salinity <ppt>                ENV_SENSOR initial salinity\n"
            "  --oxygen <mg/L>                 ENV_SENSOR initial oxygen\n"
            "  --ph <value>                    ENV_SENSOR initial pH\n"
            "  --flow <m3/h>                   WATER_PUMP flow rate (V)\n"
            "  --duration <hours>              WATER_PUMP duration (T)\n"
            "  --rpm <speed>                   AERATOR speed (C)\n"
            "  --schedule <HH:MM-HH:MM,...>    AERATOR time windows\n"
            "  --lime <kg>                     PH_BALANCER lime mass (Wca)\n"
            "  --ph-min <value>                PH_BALANCER min pH threshold (pHmin)\n"
            "  --feed <kg>                     AUTO_FEEDER feed mass (Wf)\n"
            "  --feed-time <HH:MM,...>         AUTO_FEEDER feed times\n",
            program_name,
            (unsigned int)DEVICE_DEFAULT_TCP_PORT,
            (unsigned int)DEVICE_DEFAULT_DISCOVERY_PORT);
}

/* Lấy giá trị đi kèm của một cờ dòng lệnh và tăng chỉ số; trả về NULL nếu thiếu giá trị. */
static const char *require_arg_value(int argc, char **argv, int *index,
                                     const char *flag)
{
    if (*index + 1 >= argc) {
        fprintf(stderr, "Missing value for %s\n", flag);
        return NULL;
    }
    ++(*index);
    return argv[*index];
}

/* Phân tích toàn bộ tham số dòng lệnh vào struct cli_overrides; trả về 0 nếu hợp lệ, 1 nếu in --help, -1 nếu lỗi. */
static int parse_cli(int argc, char **argv, struct cli_overrides *opts)
{
    memset(opts, 0, sizeof(*opts));
    opts->tcp_port = DEVICE_DEFAULT_TCP_PORT;
    opts->discovery_port = DEVICE_DEFAULT_DISCOVERY_PORT;

    for (int i = 1; i < argc; ++i) {
        const char *flag = argv[i];
        const char *val = NULL;

        if (strcmp(flag, "--help") == 0 || strcmp(flag, "-h") == 0) {
            print_usage(argv[0]);
            return 1;
        } else if (strcmp(flag, "--type") == 0) {
            val = require_arg_value(argc, argv, &i, flag);
            if (val == NULL || device_type_from_string(val, &opts->type) < 0) {
                fprintf(stderr, "Invalid device type: %s\n",
                        val != NULL ? val : "");
                return -1;
            }
        } else if (strcmp(flag, "--port") == 0) {
            val = require_arg_value(argc, argv, &i, flag);
            if (val == NULL || parse_port(val, &opts->tcp_port) < 0) {
                fprintf(stderr, "Invalid TCP port: %s\n",
                        val != NULL ? val : "");
                return -1;
            }
        } else if (strcmp(flag, "--discovery-port") == 0) {
            val = require_arg_value(argc, argv, &i, flag);
            if (val == NULL || parse_port(val, &opts->discovery_port) < 0) {
                fprintf(stderr, "Invalid discovery port: %s\n",
                        val != NULL ? val : "");
                return -1;
            }
        } else if (strcmp(flag, "--id") == 0) {
            opts->custom_id = require_arg_value(argc, argv, &i, flag);
            if (opts->custom_id == NULL) {
                return -1;
            }
        } else if (strcmp(flag, "--name") == 0) {
            opts->custom_name = require_arg_value(argc, argv, &i, flag);
            if (opts->custom_name == NULL) {
                return -1;
            }
        } else if (strcmp(flag, "--password") == 0) {
            opts->custom_password = require_arg_value(argc, argv, &i, flag);
            if (opts->custom_password == NULL) {
                return -1;
            }
        } else if (strcmp(flag, "--log-file") == 0) {
            opts->log_file = require_arg_value(argc, argv, &i, flag);
            if (opts->log_file == NULL) {
                return -1;
            }
        } else if (strcmp(flag, "--salinity") == 0) {
            val = require_arg_value(argc, argv, &i, flag);
            if (val == NULL || parse_double_arg(val, &opts->salinity_ppt) < 0) {
                fprintf(stderr, "Invalid salinity value\n");
                return -1;
            }
            opts->has_salinity = 1;
        } else if (strcmp(flag, "--oxygen") == 0) {
            val = require_arg_value(argc, argv, &i, flag);
            if (val == NULL || parse_double_arg(val, &opts->oxygen_mg_l) < 0) {
                fprintf(stderr, "Invalid oxygen value\n");
                return -1;
            }
            opts->has_oxygen = 1;
        } else if (strcmp(flag, "--ph") == 0) {
            val = require_arg_value(argc, argv, &i, flag);
            if (val == NULL || parse_double_arg(val, &opts->ph) < 0) {
                fprintf(stderr, "Invalid pH value\n");
                return -1;
            }
            opts->has_ph = 1;
        } else if (strcmp(flag, "--flow") == 0) {
            val = require_arg_value(argc, argv, &i, flag);
            if (val == NULL ||
                parse_double_arg(val, &opts->flow_rate_m3_per_h) < 0) {
                fprintf(stderr, "Invalid flow value\n");
                return -1;
            }
            opts->has_flow = 1;
        } else if (strcmp(flag, "--duration") == 0) {
            val = require_arg_value(argc, argv, &i, flag);
            if (val == NULL ||
                parse_double_arg(val, &opts->duration_hours) < 0) {
                fprintf(stderr, "Invalid duration value\n");
                return -1;
            }
            opts->has_duration = 1;
        } else if (strcmp(flag, "--rpm") == 0) {
            val = require_arg_value(argc, argv, &i, flag);
            if (val == NULL || parse_double_arg(val, &opts->speed_rpm) < 0) {
                fprintf(stderr, "Invalid rpm value\n");
                return -1;
            }
            opts->has_rpm = 1;
        } else if (strcmp(flag, "--schedule") == 0) {
            val = require_arg_value(argc, argv, &i, flag);
            if (val == NULL ||
                parse_schedule_list(val, opts->schedules,
                                    &opts->schedule_count) < 0) {
                fprintf(stderr, "Invalid schedule format (expected HH:MM-HH:MM,...)\n");
                return -1;
            }
            opts->has_schedules = 1;
        } else if (strcmp(flag, "--lime") == 0) {
            val = require_arg_value(argc, argv, &i, flag);
            if (val == NULL || parse_double_arg(val, &opts->lime_kg) < 0) {
                fprintf(stderr, "Invalid lime value\n");
                return -1;
            }
            opts->has_lime = 1;
        } else if (strcmp(flag, "--ph-min") == 0) {
            val = require_arg_value(argc, argv, &i, flag);
            if (val == NULL || parse_double_arg(val, &opts->ph_min) < 0) {
                fprintf(stderr, "Invalid pH min value\n");
                return -1;
            }
            opts->has_ph_min = 1;
        } else if (strcmp(flag, "--feed") == 0) {
            val = require_arg_value(argc, argv, &i, flag);
            if (val == NULL || parse_double_arg(val, &opts->feed_kg) < 0) {
                fprintf(stderr, "Invalid feed value\n");
                return -1;
            }
            opts->has_feed = 1;
        } else if (strcmp(flag, "--feed-time") == 0) {
            val = require_arg_value(argc, argv, &i, flag);
            if (val == NULL ||
                parse_feed_time_list(val, opts->feed_times,
                                     &opts->feed_time_count) < 0) {
                fprintf(stderr, "Invalid feed-time format (expected HH:MM,...)\n");
                return -1;
            }
            opts->has_feed_times = 1;
        } else {
            fprintf(stderr, "Unknown option: %s\n", flag);
            return -1;
        }
    }

    if (opts->type == DEVICE_TYPE_UNKNOWN) {
        fprintf(stderr, "Option --type is required\n");
        print_usage(argv[0]);
        return -1;
    }

    return 0;
}

/* Khởi tạo thiết bị mặc định, áp dụng các tùy chọn ghi đè từ CLI và kiểm tra hợp lệ; trả về 0 nếu thành công, -1 nếu lỗi. */
static int apply_cli_overrides(struct aquacare_device *device,
                               const struct cli_overrides *opts)
{
    if (device_init_default(device, opts->type, opts->custom_id,
                            opts->custom_password, opts->tcp_port) < 0) {
        fprintf(stderr, "Failed to initialize device (invalid id or password)\n");
        return -1;
    }
    device->discovery_port = opts->discovery_port;

    if (opts->custom_name != NULL &&
        device_set_name(device, opts->custom_name) < 0) {
        fprintf(stderr, "Invalid device name\n");
        return -1;
    }

    if ((opts->has_salinity || opts->has_oxygen || opts->has_ph) &&
        device_set_env_sensor_params(
            device,
            opts->has_salinity ? opts->salinity_ppt :
                                 device->params.env_sensor.salinity_ppt,
            opts->has_oxygen ? opts->oxygen_mg_l :
                               device->params.env_sensor.oxygen_mg_l,
            opts->has_ph ? opts->ph : device->params.env_sensor.ph) < 0) {
        fprintf(stderr, "Invalid ENV_SENSOR parameters\n");
        return -1;
    }

    if ((opts->has_flow || opts->has_duration) &&
        device_set_water_pump_params(
            device,
            opts->has_flow ? opts->flow_rate_m3_per_h :
                             device->params.water_pump.flow_rate_m3_per_h,
            opts->has_duration ? opts->duration_hours :
                                 device->params.water_pump.duration_hours) < 0) {
        fprintf(stderr, "Invalid WATER_PUMP parameters\n");
        return -1;
    }

    if ((opts->has_rpm || opts->has_schedules) &&
        device_set_aerator_params(
            device,
            opts->has_rpm ? opts->speed_rpm : device->params.aerator.speed_rpm,
            opts->has_schedules ? opts->schedules :
                                  device->params.aerator.schedules,
            opts->has_schedules ? opts->schedule_count :
                                  device->params.aerator.schedule_count) < 0) {
        fprintf(stderr, "Invalid AERATOR parameters\n");
        return -1;
    }

    if ((opts->has_lime || opts->has_ph_min) &&
        device_set_ph_balancer_params(
            device,
            opts->has_lime ? opts->lime_kg :
                             device->params.ph_balancer.lime_kg,
            opts->has_ph_min ? opts->ph_min :
                               device->params.ph_balancer.ph_min,
            device->params.ph_balancer.current_ph) < 0) {
        fprintf(stderr, "Invalid PH_BALANCER parameters\n");
        return -1;
    }

    if ((opts->has_feed || opts->has_feed_times) &&
        device_set_auto_feeder_params(
            device,
            opts->has_feed ? opts->feed_kg :
                             device->params.auto_feeder.feed_kg,
            opts->has_feed_times ? opts->feed_times :
                                   device->params.auto_feeder.feed_times,
            opts->has_feed_times ? opts->feed_time_count :
                                   device->params.auto_feeder.feed_time_count) < 0) {
        fprintf(stderr, "Invalid AUTO_FEEDER parameters\n");
        return -1;
    }

    if (device_validate(device) < 0) {
        fprintf(stderr, "Device configuration validation failed\n");
        return -1;
    }

    return 0;
}

/* Giải phóng hàng đợi phản hồi, hủy bộ phân tích/phiên xác thực, đóng socket và ghi log ngắt kết nối client. */
static void clear_client(struct client_state *client, int socket_fd,
                         struct device_logger *logger)
{
    struct queued_frame *frame = client->output_head;

    while (frame != NULL) {
        struct queued_frame *next = frame->next;
        free(frame->data);
        free(frame);
        frame = next;
    }
    tcp_message_parser_destroy(&client->parser);
    auth_session_revoke(&client->auth);
    memset(client, 0, sizeof(*client));
    close(socket_fd);
    printf("TCP client disconnected (socket %d)\n", socket_fd);
    fflush(stdout);
    (void)device_log_write(logger, "DISCONNECT",
                           "TCP client disconnected (socket %d)", socket_fd);
}

/* Đóng gói frame và thêm thông điệp phản hồi vào hàng đợi gửi của client; trả về 0 nếu thành công, -1 nếu lỗi. */
static int queue_reply(struct client_state *client, const void *data,
                       uint32_t length)
{
    struct queued_frame *frame;
    void *encoded = NULL;

    frame = calloc(1, sizeof(*frame));
    if (frame == NULL) {
        return -1;
    }
    if (tcp_encode_message(data, length, &encoded, &frame->length) < 0) {
        free(frame);
        return -1;
    }
    frame->data = encoded;
    if (frame->length > CLIENT_OUTPUT_LIMIT - client->output_bytes) {
        free(frame->data);
        free(frame);
        errno = ENOBUFS;
        return -1;
    }

    if (client->output_tail == NULL) {
        client->output_head = frame;
    } else {
        client->output_tail->next = frame;
    }
    client->output_tail = frame;
    client->output_bytes += frame->length;
    return 0;
}

/* Đánh giá điều kiện rải vôi tự động cho bộ cân bằng pH và ghi log nếu đã rải. */
static void maybe_run_ph_auto_lime(struct aquacare_device *device,
                                   struct device_logger *logger)
{
    int dosed;

    if (device == NULL || device->type != DEVICE_TYPE_PH_BALANCER) {
        return;
    }
    dosed = device_ph_balancer_evaluate_auto_lime(device);
    if (dosed == 1) {
        printf("Auto lime dosing: device %s dispensed Wca=%.2f kg "
               "(pH=%.2f < pHmin=%.2f, total=%llu)\n",
               device->id,
               device->params.ph_balancer.lime_kg,
               device->params.ph_balancer.current_ph,
               device->params.ph_balancer.ph_min,
               (unsigned long long)device->params.ph_balancer.dosing_count);
        (void)device_log_write(
            logger, "AUTO_LIME",
            "%s | AUTO_LIME | pH=%.2f | pHmin=%.2f | Wca=%.2fkg | SUCCESS",
            device->id,
            device->params.ph_balancer.current_ph,
            device->params.ph_balancer.ph_min,
            device->params.ph_balancer.lime_kg);
    }
}

/* Xử lý một lệnh TCP từ client (AUTH, PING, INFO, GET_LOGS và các lệnh điều khiển) và xếp phản hồi; trả về 0 nếu thành công, -1 nếu lỗi nghiêm trọng. */
static int handle_tcp_command(struct client_state *client,
                              struct aquacare_device *device,
                              struct device_logger *logger,
                              const void *message,
                              uint32_t length)
{
    static const char pong[] = "PONG";
    static const char auth_fail[] = "AUTH_FAIL";
    static const char unauthenticated[] = "ERR|UNAUTHENTICATED";
    static const char invalid_arg[] = "ERR|INVALID_ARGUMENT";
    static const char unsupported[] = "ERR|UNSUPPORTED_COMMAND";
    char application_id[AUTH_APPLICATION_ID_LENGTH + 1];
    char password[DEVICE_PASSWORD_MAX_LEN];
    char response[8U + AUTH_TOKEN_LENGTH];
    char summary[1024];

    if (length >= 4U && memcmp(message, "AUTH", 4U) == 0) {
        int authenticated;

        auth_session_revoke(&client->auth);
        memset(client->device_id, 0, sizeof(client->device_id));
        if (auth_parse_request(message, length, application_id, password) < 0) {
            (void)device_log_write(logger, "AUTH",
                                   "invalid auth request on socket %d",
                                   client->socket_fd);
            return queue_reply(client, auth_fail,
                               (uint32_t)(sizeof(auth_fail) - 1U));
        }
        authenticated = auth_session_authenticate(
            &client->auth, application_id, password, device->password);
        memset(password, 0, sizeof(password));
        if (authenticated < 0) {
            memset(application_id, 0, sizeof(application_id));
            perror("auth_session_authenticate");
            return -1;
        }
        if (authenticated == 0) {
            (void)device_log_write(logger, "AUTH",
                                   "authentication failed for app %s on socket %d",
                                   application_id, client->socket_fd);
            memset(application_id, 0, sizeof(application_id));
            return queue_reply(client, auth_fail,
                               (uint32_t)(sizeof(auth_fail) - 1U));
        }
        memset(application_id, 0, sizeof(application_id));

        memcpy(client->device_id, device->id, sizeof(client->device_id));
        (void)device_log_write(logger, "AUTH",
                               "authenticated app %s on socket %d",
                               client->auth.application_id, client->socket_fd);
        memcpy(response, "AUTH_OK ", 8U);
        memcpy(response + 8U, client->auth.token, AUTH_TOKEN_LENGTH);
        return queue_reply(client, response, (uint32_t)sizeof(response));
    }

    if (length == 4U && memcmp(message, "PING", 4U) == 0) {
        return queue_reply(client, pong, (uint32_t)(sizeof(pong) - 1U));
    }
    if (length == 4U && memcmp(message, "INFO", 4U) == 0 &&
        device_format_summary(device, summary, sizeof(summary)) == 0) {
        return queue_reply(client, summary, (uint32_t)strlen(summary));
    }
    if (!client->auth.authenticated || client->socket_fd < 0 ||
        strcmp(client->device_id, device->id) != 0) {
        return queue_reply(client, unauthenticated,
                           (uint32_t)(sizeof(unauthenticated) - 1U));
    }
    if (control_is_command(message, length)) {
        char control_reply[CONTROL_RESPONSE_MAX_LEN];
        size_t control_reply_len = 0;
        int handled;

        if (length >= 8U && memcmp(message, "GET_LOGS", 8U) == 0 &&
            (length == 8U || ((const unsigned char *)message)[8] == ' ')) {
            struct control_request log_req;
            char log_reply[DEVICE_LOG_RESPONSE_MAX_LEN];
            size_t log_reply_len = 0;

            if (control_parse_request(message, length, &log_req) < 0) {
                control_request_clear(&log_req);
                return queue_reply(client, invalid_arg,
                                   (uint32_t)(sizeof(invalid_arg) - 1U));
            }
            if (!auth_session_validate(&client->auth, log_req.application_id,
                                       log_req.token)) {
                control_request_clear(&log_req);
                return queue_reply(client, unauthenticated,
                                   (uint32_t)(sizeof(unauthenticated) - 1U));
            }
            if (device_log_format_recent(logger, log_req.log_count, log_reply,
                                         sizeof(log_reply),
                                         &log_reply_len) < 0) {
                control_request_clear(&log_req);
                return -1;
            }
            control_request_clear(&log_req);
            return queue_reply(client, log_reply, (uint32_t)log_reply_len);
        }

        handled = control_handle_message(device, &client->auth,
                                         message, length,
                                         control_reply,
                                         sizeof(control_reply),
                                         &control_reply_len);
        if (handled < 0) {
            return -1;
        }
        if (handled == 1) {
            if (strcmp(control_reply, "OK|PASSWORD_CHANGED") == 0) {
                printf("Control: device %s password changed by %s\n",
                       device->id, client->auth.application_id);
                (void)device_log_write(logger, "CONTROL",
                                       "password changed by app %s",
                                       client->auth.application_id);
            } else if (strncmp(control_reply, "OK|POWER|", 9U) == 0) {
                if (device->type == DEVICE_TYPE_WATER_PUMP) {
                    if (device->is_on) {
                        printf("Direct operation: water pump %s started "
                               "(V=%.2f m3/h, T=%.2f h) by %s\n",
                               device->id,
                               device->params.water_pump.flow_rate_m3_per_h,
                               device->params.water_pump.duration_hours,
                               client->auth.application_id);
                        (void)device_log_write(
                            logger, "CONTROL",
                            "direct water pump started V=%.2f m3/h T=%.2f h by app %s",
                            device->params.water_pump.flow_rate_m3_per_h,
                            device->params.water_pump.duration_hours,
                            client->auth.application_id);
                    } else {
                        printf("Direct operation: water pump %s stopped by %s\n",
                               device->id, client->auth.application_id);
                        (void)device_log_write(
                            logger, "CONTROL",
                            "direct water pump stopped by app %s",
                            client->auth.application_id);
                    }
                } else if (device->type == DEVICE_TYPE_AERATOR) {
                    if (device->is_on) {
                        printf("Direct operation: aerator %s started "
                               "(C=%.2f rpm) by %s\n",
                               device->id, device->params.aerator.speed_rpm,
                               client->auth.application_id);
                        (void)device_log_write(
                            logger, "CONTROL",
                            "direct aerator started C=%.2f rpm by app %s",
                            device->params.aerator.speed_rpm,
                            client->auth.application_id);
                    } else {
                        printf("Direct operation: aerator %s stopped by %s\n",
                               device->id, client->auth.application_id);
                        (void)device_log_write(
                            logger, "CONTROL",
                            "direct aerator stopped by app %s",
                            client->auth.application_id);
                    }
                } else {
                    printf("Control: device %s state changed (%s) by %s\n",
                           device->id, device->is_on ? "ON" : "OFF",
                           client->auth.application_id);
                    (void)device_log_write(
                        logger, "CONTROL",
                        "power state changed to %s by app %s",
                        device->is_on ? "ON" : "OFF",
                        client->auth.application_id);
                    if (device->type == DEVICE_TYPE_PH_BALANCER &&
                        device->is_on) {
                        maybe_run_ph_auto_lime(device, logger);
                    }
                }
            } else if (strncmp(control_reply, "OK|PUMP|", 8U) == 0) {
                printf("Control: device %s pump params updated "
                       "(V=%.2f m3/h, T=%.2f h) by %s\n",
                       device->id,
                       device->params.water_pump.flow_rate_m3_per_h,
                       device->params.water_pump.duration_hours,
                       client->auth.application_id);
                (void)device_log_write(
                    logger, "CONTROL",
                    "pump params updated V=%.2f m3/h T=%.2f h by app %s",
                    device->params.water_pump.flow_rate_m3_per_h,
                    device->params.water_pump.duration_hours,
                    client->auth.application_id);
            } else if (strncmp(control_reply, "OK|AERATOR|", 11U) == 0) {
                printf("Control: device %s aerator params updated "
                       "(C=%.2f rpm, %zu schedule(s)) by %s\n",
                       device->id,
                       device->params.aerator.speed_rpm,
                       device->params.aerator.schedule_count,
                       client->auth.application_id);
                (void)device_log_write(
                    logger, "CONTROL",
                    "aerator params updated C=%.2f rpm schedules=%zu by app %s",
                    device->params.aerator.speed_rpm,
                    device->params.aerator.schedule_count,
                    client->auth.application_id);
            } else if (strncmp(control_reply, "OK|PH_BALANCER|", 15U) == 0) {
                printf("Control: device %s pH balancer params updated "
                       "(Wca=%.2f kg, pHmin=%.2f) by %s\n",
                       device->id,
                       device->params.ph_balancer.lime_kg,
                       device->params.ph_balancer.ph_min,
                       client->auth.application_id);
                (void)device_log_write(
                    logger, "CONTROL",
                    "pH balancer params updated Wca=%.2f kg pHmin=%.2f current_pH=%.2f by app %s",
                    device->params.ph_balancer.lime_kg,
                    device->params.ph_balancer.ph_min,
                    device->params.ph_balancer.current_ph,
                    client->auth.application_id);
                maybe_run_ph_auto_lime(device, logger);
            } else if (strncmp(control_reply, "OK|FEED|", 8U) == 0) {
                printf("Control: device %s feeding schedule updated "
                       "(%s) by %s\n",
                       device->id, control_reply + 8U,
                       client->auth.application_id);
                (void)device_log_write(
                    logger, "CONTROL",
                    "feeding schedule updated (%s) by app %s",
                    control_reply + 8U,
                    client->auth.application_id);
            } else if (strncmp(control_reply, "OK|FEED_NOW|", 12U) == 0) {
                printf("Direct operation: auto feeder %s dispensed Wf=%s kg "
                       "(manual feeds=%llu) by %s\n",
                       device->id, control_reply + 12U,
                       (unsigned long long)
                           device->params.auto_feeder.manual_feed_count,
                       client->auth.application_id);
                (void)device_log_write(
                    logger, "CONTROL",
                    "direct feed Wf=%s kg (manual_feeds=%llu) by app %s",
                    control_reply + 12U,
                    (unsigned long long)
                        device->params.auto_feeder.manual_feed_count,
                    client->auth.application_id);
            } else if (strncmp(control_reply, "OK|STATUS|", 10U) == 0) {
                printf("Control: device %s status queried by %s\n",
                       device->id, client->auth.application_id);
                (void)device_log_write(
                    logger, "STATUS",
                    "device status queried by app %s",
                    client->auth.application_id);
            }
            fflush(stdout);
        }
        return queue_reply(client, control_reply, (uint32_t)control_reply_len);
    }
    return queue_reply(client, unsupported,
                       (uint32_t)(sizeof(unsupported) - 1U));
}

/* Đọc dữ liệu TCP không chặn từ client, tách khung thông điệp và chuyển sang hàm xử lý lệnh; trả về 1 nếu tiếp tục, 0 nếu cần đóng kết nối. */
static int read_client(int socket_fd, struct client_state *client,
                       struct aquacare_device *device,
                       struct device_logger *logger)
{
    unsigned char buffer[4096];
    ssize_t received = recv(socket_fd, buffer, sizeof(buffer), 0);
    size_t offset = 0;

    if (received == 0) {
        return 0;
    }
    if (received < 0) {
        if (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK) {
            return 1;
        }
        perror("recv");
        return 0;
    }

    while (offset < (size_t)received) {
        size_t consumed = 0;
        void *message = NULL;
        uint32_t message_length = 0;
        int result = tcp_message_parser_feed(
            &client->parser, buffer + offset, (size_t)received - offset,
            &consumed, &message, &message_length);

        if (result < 0) {
            perror("tcp_message_parser_feed");
            free(message);
            return 0;
        }
        if (consumed == 0U) {
            free(message);
            errno = EPROTO;
            perror("tcp_message_parser_feed");
            return 0;
        }
        offset += consumed;
        if (result == 1) {
            int ok = handle_tcp_command(client, device, logger,
                                        message, message_length);
            if (message_length > 0U) {
                memset(message, 0, message_length);
            }
            free(message);
            if (ok < 0) {
                perror("queue_reply");
                return 0;
            }
        }
    }
    return 1;
}

/* Gửi các frame đang chờ trong hàng đợi của client trong giới hạn CLIENT_WRITE_BUDGET; trả về 1 nếu tiếp tục, 0 nếu lỗi kết nối. */
static int write_client(int socket_fd, struct client_state *client)
{
    size_t budget = CLIENT_WRITE_BUDGET;

    while (client->output_head != NULL && budget > 0U) {
        struct queued_frame *frame = client->output_head;
        size_t remaining = frame->length - frame->sent;
        size_t amount = remaining < budget ? remaining : budget;
        ssize_t sent = send(socket_fd, frame->data + frame->sent, amount, 0);

        if (sent > 0) {
            frame->sent += (size_t)sent;
            client->output_bytes -= (size_t)sent;
            budget -= (size_t)sent;
            if (frame->sent == frame->length) {
                client->output_head = frame->next;
                if (client->output_head == NULL) {
                    client->output_tail = NULL;
                }
                free(frame->data);
                free(frame);
            }
        } else if (sent < 0 && errno == EINTR) {
            continue;
        } else if (sent < 0 &&
                   (errno == EAGAIN || errno == EWOULDBLOCK)) {
            break;
        } else {
            if (sent == 0) {
                errno = EPIPE;
            }
            perror("send");
            return 0;
        }
    }
    return 1;
}

/* Chấp nhận tất cả kết nối TCP mới đang chờ, thiết lập không chặn và đăng ký vào mảng clients. */
static void accept_clients(int listener, struct client_state *clients,
                           struct device_logger *logger)
{
    for (;;) {
        struct sockaddr_in address;
        socklen_t address_length = sizeof(address);
        int socket_fd = accept(listener, (struct sockaddr *)&address,
                               &address_length);

        if (socket_fd < 0) {
            if (errno == EINTR) {
                continue;
            }
            if (errno != EAGAIN && errno != EWOULDBLOCK) {
                perror("accept");
            }
            return;
        }
        if (socket_fd >= FD_SETSIZE) {
            fprintf(stderr, "Rejected client: socket exceeds FD_SETSIZE\n");
            close(socket_fd);
            continue;
        }
        if (set_nonblocking(socket_fd) < 0) {
            perror("fcntl");
            close(socket_fd);
            continue;
        }

        memset(&clients[socket_fd], 0, sizeof(clients[socket_fd]));
        clients[socket_fd].active = 1;
        clients[socket_fd].socket_fd = socket_fd;
        printf("TCP client connected (socket %d)\n", socket_fd);
        fflush(stdout);
        (void)device_log_write(logger, "CONNECT",
                               "TCP client connected (socket %d)", socket_fd);
    }
}

/* Kiểm tra và mô phỏng tác vụ cho ăn tự động theo lịch nếu đến giờ; trả về 0 nếu thành công, -1 nếu lỗi thời gian. */
static int simulate_scheduled_feeding(
    const struct aquacare_device *device,
    int last_fed_day[DEVICE_MAX_FEED_TIMES],
    struct device_logger *logger)
{
    time_t current_time;
    struct tm local_time;
    struct device_time_point now;
    size_t schedule_index = 0;
    int day_key;
    int due;

    if (device->type != DEVICE_TYPE_AUTO_FEEDER) {
        return 0;
    }

    errno = 0;
    current_time = time(NULL);
    if (current_time == (time_t)-1) {
        if (errno == 0) {
            errno = EIO;
        }
        return -1;
    }
    if (localtime_r(&current_time, &local_time) == NULL) {
        if (errno == 0) {
            errno = EOVERFLOW;
        }
        return -1;
    }

    now.hour = (uint8_t)local_time.tm_hour;
    now.minute = (uint8_t)local_time.tm_min;
    day_key = local_time.tm_year * 366 + local_time.tm_yday + 1;
    due = device_auto_feeder_schedule_due(device, now, day_key,
                                          last_fed_day, &schedule_index);
    if (due < 0) {
        return -1;
    }
    if (due == 1) {
        printf("Auto feeding: device %s at %02u:%02u, Wf=%.2f kg\n",
               device->id, (unsigned int)now.hour,
               (unsigned int)now.minute,
               device->params.auto_feeder.feed_amounts_kg[schedule_index]);
        fflush(stdout);
        (void)device_log_write(
            logger, "SCHEDULE",
            "scheduled auto feeding triggered at %02u:%02u Wf=%.2f kg",
            (unsigned int)now.hour, (unsigned int)now.minute,
            device->params.auto_feeder.feed_amounts_kg[schedule_index]);
    }
    return 0;
}

/* Tạo, cấu hình không chặn, bind và listen socket TCP trên cổng chỉ định; trả về fd nếu thành công, -1 nếu lỗi. */
static int open_tcp_listener(uint16_t port)
{
    int listener;
    int reuse_address = 1;
    struct sockaddr_in server_address;

    listener = socket(AF_INET, SOCK_STREAM, 0);
    if (listener < 0) {
        perror("socket");
        return -1;
    }
    if (listener >= FD_SETSIZE) {
        fprintf(stderr, "TCP listening socket exceeds FD_SETSIZE\n");
        close(listener);
        return -1;
    }
    if (setsockopt(listener, SOL_SOCKET, SO_REUSEADDR, &reuse_address,
                   sizeof(reuse_address)) < 0 ||
        set_nonblocking(listener) < 0) {
        perror("tcp listener setup");
        close(listener);
        return -1;
    }

    memset(&server_address, 0, sizeof(server_address));
    server_address.sin_family = AF_INET;
    server_address.sin_addr.s_addr = htonl(INADDR_ANY);
    server_address.sin_port = htons(port);
    if (bind(listener, (struct sockaddr *)&server_address,
             sizeof(server_address)) < 0 ||
        listen(listener, SOMAXCONN) < 0) {
        perror("tcp bind/listen");
        close(listener);
        return -1;
    }
    return listener;
}

/* Điểm vào chính của máy chủ thiết bị: khởi tạo cấu hình/log/socket và chạy vòng lặp select() xử lý TCP, UDP discovery và lịch tự động. */
int main(int argc, char **argv)
{
    struct cli_overrides opts;
    struct aquacare_device device;
    struct device_logger logger;
    struct client_state clients[FD_SETSIZE] = { 0 };
    int last_fed_day[DEVICE_MAX_FEED_TIMES] = { 0 };
    struct sigaction action;
    int cli_status;
    int tcp_listener = -1;
    int udp_discovery_fd = -1;
    int exit_status = EXIT_SUCCESS;

    cli_status = parse_cli(argc, argv, &opts);
    if (cli_status > 0) {
        return EXIT_SUCCESS;
    }
    if (cli_status < 0 || apply_cli_overrides(&device, &opts) < 0) {
        return EXIT_FAILURE;
    }
    if (device_log_open(&logger, device.id, opts.log_file) < 0) {
        perror("device_log_open");
        return EXIT_FAILURE;
    }

    memset(&action, 0, sizeof(action));
    action.sa_handler = handle_stop_signal;
    sigemptyset(&action.sa_mask);
    if (sigaction(SIGINT, &action, NULL) < 0 ||
        sigaction(SIGTERM, &action, NULL) < 0) {
        perror("sigaction");
        device_log_close(&logger);
        return EXIT_FAILURE;
    }
    if (signal(SIGPIPE, SIG_IGN) == SIG_ERR) {
        perror("signal");
        device_log_close(&logger);
        return EXIT_FAILURE;
    }

    tcp_listener = open_tcp_listener(device.tcp_port);
    if (tcp_listener < 0) {
        device_log_close(&logger);
        return EXIT_FAILURE;
    }
    udp_discovery_fd = discovery_listener_open(device.discovery_port);
    if (udp_discovery_fd < 0 || udp_discovery_fd >= FD_SETSIZE) {
        perror("discovery_listener_open");
        if (udp_discovery_fd >= 0) {
            close(udp_discovery_fd);
        }
        close(tcp_listener);
        device_log_close(&logger);
        return EXIT_FAILURE;
    }

    device_print_info(&device, stdout);
    printf("  Log File       : %s\n", logger.file_path);
    printf("Listening: TCP port %u, UDP discovery port %u\n",
           (unsigned int)device.tcp_port,
           (unsigned int)device.discovery_port);
    fflush(stdout);
    (void)device_log_write(
        &logger, "STARTUP",
        "device initialized (type=%s, state=%s, tcp_port=%u, discovery_port=%u)",
        device_type_to_string(device.type),
        device.is_on ? "ON" : "OFF",
        (unsigned int)device.tcp_port,
        (unsigned int)device.discovery_port);

    while (!stop_requested) {
        fd_set read_set;
        fd_set write_set;
        struct timeval timeout;
        int max_fd = tcp_listener > udp_discovery_fd ?
                         tcp_listener : udp_discovery_fd;
        int ready;

        FD_ZERO(&read_set);
        FD_ZERO(&write_set);
        FD_SET(tcp_listener, &read_set);
        FD_SET(udp_discovery_fd, &read_set);
        for (int fd = 0; fd < FD_SETSIZE; ++fd) {
            if (!clients[fd].active) {
                continue;
            }
            FD_SET(fd, &read_set);
            if (clients[fd].output_head != NULL) {
                FD_SET(fd, &write_set);
            }
            if (fd > max_fd) {
                max_fd = fd;
            }
        }

        timeout.tv_sec = 1;
        timeout.tv_usec = 0;
        ready = select(max_fd + 1, &read_set, &write_set, NULL, &timeout);
        if (ready < 0) {
            if (errno == EINTR) {
                continue;
            }
            perror("select");
            exit_status = EXIT_FAILURE;
            break;
        }

        if (FD_ISSET(udp_discovery_fd, &read_set)) {
            int replied = discovery_listener_handle_readable(udp_discovery_fd,
                                                             &device);
            if (replied < 0) {
                perror("discovery_listener_handle_readable");
                exit_status = EXIT_FAILURE;
                break;
            }
            if (replied > 0) {
                printf("Discovery: replied to %d scan probe(s) as %s (%s)\n",
                       replied,
                       device_type_to_string(device.type),
                       device.id);
                fflush(stdout);
                (void)device_log_write(&logger, "DISCOVERY",
                                       "replied to %d scan probe(s)", replied);
            }
        }

        if (FD_ISSET(tcp_listener, &read_set)) {
            accept_clients(tcp_listener, clients, &logger);
        }

        for (int fd = 0; fd < FD_SETSIZE && !stop_requested; ++fd) {
            struct client_state *client = &clients[fd];

            if (!client->active) {
                continue;
            }
            if (FD_ISSET(fd, &read_set) &&
                !read_client(fd, client, &device, &logger)) {
                clear_client(client, fd, &logger);
                continue;
            }
            if (client->active && FD_ISSET(fd, &write_set) &&
                !write_client(fd, client)) {
                clear_client(client, fd, &logger);
            }
        }
        if (simulate_scheduled_feeding(&device, last_fed_day, &logger) < 0) {
            perror("simulate_scheduled_feeding");
            exit_status = EXIT_FAILURE;
            break;
        }
    }

    for (int fd = 0; fd < FD_SETSIZE; ++fd) {
        if (clients[fd].active) {
            clear_client(&clients[fd], fd, &logger);
        }
    }
    (void)device_log_write(&logger, "SHUTDOWN",
                           "device server stopped (exit_status=%d)",
                           exit_status);
    device_log_close(&logger);
    close(udp_discovery_fd);
    close(tcp_listener);
    return exit_status;
}
