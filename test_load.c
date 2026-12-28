#define _POSIX_C_SOURCE 200809L

#include "auth.h"
#include "control.h"
#include "device.h"
#include "tcp_stream.h"

#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <pthread.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/select.h>
#include <sys/socket.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#define DEFAULT_HOST "127.0.0.1"
#define DEFAULT_PORT 9000U
#define DEFAULT_PASSWORD DEVICE_DEFAULT_PASSWORD
#define DEFAULT_CLIENTS 20U
#define DEFAULT_REQUESTS_PER_CLIENT 50U
#define MAX_CLIENTS 256U
#define MAX_REQUESTS_PER_CLIENT 10000U
#define SLA_MAX_P99_MS 500.0

struct worker_config {
    unsigned int worker_id;
    const char *host;
    uint16_t port;
    const char *password;
    unsigned int requests_per_client;
    bool is_water_pump;
};

struct worker_result {
    unsigned int total_requests;
    unsigned int success_count;
    unsigned int fail_count;
    double *latencies_ms;
    size_t latency_count;
    size_t latency_capacity;
    char first_error[160];
};

struct worker_arg {
    struct worker_config config;
    struct worker_result result;
};

struct embedded_client {
    int active;
    int fd;
    struct tcp_message_parser parser;
    struct auth_session auth;
};

struct embedded_server_ctx {
    int listen_fd;
    uint16_t port;
    struct aquacare_device device;
    volatile sig_atomic_t stop;
    pthread_t thread;
    int running;
};

/* Trả về mốc thời gian đơn điệu hiện tại tính theo mili giây. */
static double now_ms(void)
{
    struct timespec ts;

    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) {
        return 0.0;
    }
    return (double)ts.tv_sec * 1000.0 + (double)ts.tv_nsec / 1000000.0;
}

/* Tạm dừng luồng hiện tại trong khoảng thời gian ms, tiếp tục chờ nếu bị ngắt bởi EINTR. */
static void sleep_ms(unsigned int ms)
{
    struct timespec req;

    req.tv_sec = (time_t)(ms / 1000U);
    req.tv_nsec = (long)((ms % 1000U) * 1000000UL);
    while (nanosleep(&req, &req) == -1 && errno == EINTR) {
    }
}

/* Hàm so sánh hai số double tăng dần dùng cho qsort. */
static int compare_double(const void *a, const void *b)
{
    double da = *(const double *)a;
    double db = *(const double *)b;

    if (da < db) {
        return -1;
    }
    if (da > db) {
        return 1;
    }
    return 0;
}

/* Tính giá trị phân vị thứ p từ mảng độ trễ đã được sắp xếp tăng dần. */
static double percentile_sorted(const double *sorted, size_t count, double p)
{
    double rank;
    size_t idx;

    if (sorted == NULL || count == 0U) {
        return 0.0;
    }
    if (count == 1U) {
        return sorted[0];
    }
    rank = (p / 100.0) * (double)(count - 1U);
    idx = (size_t)rank;
    if ((double)idx < rank) {
        idx++;
    }
    if (idx >= count) {
        idx = count - 1U;
    }
    return sorted[idx];
}

/* Chuyển chuỗi đối số dòng lệnh thành số nguyên không dấu và kiểm tra khoảng [min_val, max_val]. */
static int parse_uint_arg(const char *text, unsigned int min_val,
                          unsigned int max_val, unsigned int *out_val)
{
    char *end = NULL;
    unsigned long v;

    if (text == NULL || text[0] == '\0') {
        return -1;
    }
    errno = 0;
    v = strtoul(text, &end, 10);
    if (errno != 0 || end == text || *end != '\0' ||
        v < (unsigned long)min_val || v > (unsigned long)max_val) {
        return -1;
    }
    *out_val = (unsigned int)v;
    return 0;
}

/* Mở kết nối TCP tới host:port với giới hạn thời gian gửi/nhận 5 giây. */
static int connect_tcp(const char *host, uint16_t port)
{
    int fd;
    struct sockaddr_in addr;
    struct timeval tv;

    fd = socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0) {
        return -1;
    }

    tv.tv_sec = 5;
    tv.tv_usec = 0;
    (void)setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    (void)setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));

    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_port = htons(port);
    if (inet_pton(AF_INET, host, &addr.sin_addr) != 1) {
        close(fd);
        errno = EINVAL;
        return -1;
    }

    if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
        close(fd);
        return -1;
    }
    return fd;
}

/* Gửi yêu cầu TCP có đóng khung, nhận phản hồi và đo độ trễ round-trip theo mili giây. */
static int send_and_recv(int fd, const char *req, size_t req_len,
                         char **out_resp, uint32_t *out_len,
                         double *out_latency_ms)
{
    void *raw = NULL;
    uint32_t raw_len = 0;
    double t0 = now_ms();
    int rc;

    if (tcp_send_message(fd, req, (uint32_t)req_len) < 0) {
        *out_latency_ms = now_ms() - t0;
        return -1;
    }
    rc = tcp_receive_message(fd, &raw, &raw_len);
    *out_latency_ms = now_ms() - t0;
    if (rc <= 0) {
        free(raw);
        return -1;
    }

    *out_resp = (char *)malloc((size_t)raw_len + 1U);
    if (*out_resp == NULL) {
        free(raw);
        return -1;
    }
    if (raw_len > 0U) {
        memcpy(*out_resp, raw, raw_len);
    }
    (*out_resp)[raw_len] = '\0';
    *out_len = raw_len;
    free(raw);
    return 0;
}

/* Cập nhật bộ đếm thành công/thất bại, lưu lỗi đầu tiên và ghi mẫu độ trễ của worker. */
static void record_sample(struct worker_result *res, int ok, double latency_ms,
                          const char *err_msg)
{
    res->total_requests++;
    if (ok) {
        res->success_count++;
    } else {
        res->fail_count++;
        if (res->first_error[0] == '\0' && err_msg != NULL) {
            snprintf(res->first_error, sizeof(res->first_error), "%s", err_msg);
        }
    }
    if (res->latency_count < res->latency_capacity) {
        res->latencies_ms[res->latency_count++] = latency_ms;
    }
}

/* Luồng tải thực hiện INFO, AUTH và vòng lặp gửi lệnh hỗn hợp trong khi đo độ trễ. */
static void *worker_thread_main(void *arg_ptr)
{
    struct worker_arg *arg = (struct worker_arg *)arg_ptr;
    const struct worker_config *cfg = &arg->config;
    struct worker_result *res = &arg->result;
    int fd = -1;
    char app_id[AUTH_APPLICATION_ID_LENGTH + 1];
    char token[AUTH_TOKEN_LENGTH + 1];
    char req_buf[CONTROL_REQUEST_MAX_LEN];
    size_t req_len = 0;
    char *resp = NULL;
    uint32_t resp_len = 0;
    double lat_ms = 0.0;
    bool is_water_pump = cfg->is_water_pump;
    unsigned int i;

    memset(app_id, 0, sizeof(app_id));
    memset(token, 0, sizeof(token));

    if (auth_application_id_generate(app_id) < 0) {
        record_sample(res, 0, 0.0, "auth_application_id_generate failed");
        return NULL;
    }

    fd = connect_tcp(cfg->host, cfg->port);
    if (fd < 0) {
        char msg[128];
        snprintf(msg, sizeof(msg), "connect(%s:%u) failed: %s",
                 cfg->host, (unsigned int)cfg->port, strerror(errno));
        record_sample(res, 0, 0.0, msg);
        return NULL;
    }

    /* 1. INFO */
    if (send_and_recv(fd, "INFO", 4U, &resp, &resp_len, &lat_ms) < 0) {
        record_sample(res, 0, lat_ms, "INFO send/recv failed");
        close(fd);
        return NULL;
    }
    if (strncmp(resp, "Device: ", 8U) != 0) {
        record_sample(res, 0, lat_ms, "INFO unexpected payload");
        free(resp);
        close(fd);
        return NULL;
    }
    if (strstr(resp, "WATER_PUMP") != NULL) {
        is_water_pump = true;
    }
    record_sample(res, 1, lat_ms, NULL);
    free(resp);
    resp = NULL;

    /* 2. AUTH */
    req_len = (size_t)snprintf(req_buf, sizeof(req_buf), "AUTH %s %s",
                               app_id, cfg->password);
    if (send_and_recv(fd, req_buf, req_len, &resp, &resp_len, &lat_ms) < 0) {
        record_sample(res, 0, lat_ms, "AUTH send/recv failed");
        close(fd);
        return NULL;
    }
    if (resp_len < 8U + AUTH_TOKEN_LENGTH || strncmp(resp, "AUTH_OK ", 8U) != 0) {
        record_sample(res, 0, lat_ms, "AUTH rejected or malformed");
        free(resp);
        close(fd);
        return NULL;
    }
    memcpy(token, resp + 8U, AUTH_TOKEN_LENGTH);
    token[AUTH_TOKEN_LENGTH] = '\0';
    record_sample(res, 1, lat_ms, NULL);
    free(resp);
    resp = NULL;

    /* 3. Authenticated request loop */
    for (i = 0; i < cfg->requests_per_client; ++i) {
        unsigned int op = i % 4U;
        const char *expected_prefix = "OK|STATUS|";
        int build_rc = -1;

        req_len = 0;
        if (op == 0U) {
            build_rc = control_build_get_status_request(
                app_id, token, req_buf, sizeof(req_buf), &req_len);
            expected_prefix = "OK|STATUS|";
        } else if (op == 1U) {
            bool power_on = ((i + cfg->worker_id) % 2U) == 0U;
            build_rc = control_build_set_power_request(
                app_id, token, power_on, req_buf, sizeof(req_buf), &req_len);
            expected_prefix = "OK|POWER|";
        } else if (op == 2U && is_water_pump) {
            double flow = 10.0 + (double)((i + cfg->worker_id) % 20U);
            double dur = 1.0 + (double)(i % 6U) * 0.5;
            build_rc = control_build_set_pump_request(
                app_id, token, flow, dur, req_buf, sizeof(req_buf), &req_len);
            expected_prefix = "OK|PUMP|";
        } else {
            build_rc = control_build_get_logs_request(
                app_id, token, 5U, req_buf, sizeof(req_buf), &req_len);
            expected_prefix = "OK|LOGS|";
        }

        if (build_rc < 0) {
            record_sample(res, 0, 0.0, "control_build_* failed");
            continue;
        }

        if (send_and_recv(fd, req_buf, req_len, &resp, &resp_len, &lat_ms) < 0) {
            record_sample(res, 0, lat_ms, "TCP command send/recv failed");
            break;
        }

        if (strncmp(resp, expected_prefix, strlen(expected_prefix)) != 0) {
            char msg[160];
            snprintf(msg, sizeof(msg), "Unexpected reply (wanted %s, got %.60s)",
                     expected_prefix, resp);
            record_sample(res, 0, lat_ms, msg);
        } else {
            record_sample(res, 1, lat_ms, NULL);
        }
        free(resp);
        resp = NULL;
    }

    close(fd);
    return NULL;
}

/* ---------- Fallback embedded select() server for --self-test ---------- */

/* Tìm và trả về một cổng TCP tạm thời còn trống trên loopback 127.0.0.1. */
static int pick_ephemeral_port(uint16_t *out_port)
{
    int fd;
    struct sockaddr_in addr;
    socklen_t len = sizeof(addr);

    fd = socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0) {
        return -1;
    }
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    addr.sin_port = 0;
    if (bind(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0 ||
        getsockname(fd, (struct sockaddr *)&addr, &len) < 0) {
        close(fd);
        return -1;
    }
    *out_port = ntohs(addr.sin_port);
    close(fd);
    return 0;
}

/* Xử lý thông điệp AUTH, INFO, GET_LOGS và lệnh điều khiển trên máy chủ giả lập tích hợp. */
static void embedded_handle_message(struct embedded_client *client,
                                    struct aquacare_device *device,
                                    const void *msg, uint32_t len)
{
    char reply[CONTROL_RESPONSE_MAX_LEN];
    size_t reply_len = 0;

    if (len >= 5U && memcmp(msg, "AUTH ", 5U) == 0) {
        char app_id[AUTH_APPLICATION_ID_LENGTH + 1];
        char pass[DEVICE_PASSWORD_MAX_LEN];
        int ok;

        auth_session_revoke(&client->auth);
        if (auth_parse_request(msg, len, app_id, pass) == 0) {
            ok = auth_session_authenticate(&client->auth, app_id, pass,
                                           device->password);
            if (ok == 1) {
                char ok_reply[8 + AUTH_TOKEN_LENGTH];
                memcpy(ok_reply, "AUTH_OK ", 8U);
                memcpy(ok_reply + 8U, client->auth.token, AUTH_TOKEN_LENGTH);
                (void)tcp_send_message(client->fd, ok_reply,
                                       (uint32_t)sizeof(ok_reply));
                return;
            }
        }
        (void)tcp_send_message(client->fd, "AUTH_FAIL", 9U);
        return;
    }

    if (len == 4U && memcmp(msg, "INFO", 4U) == 0) {
        if (device_format_summary(device, reply, sizeof(reply)) == 0) {
            (void)tcp_send_message(client->fd, reply, (uint32_t)strlen(reply));
            return;
        }
    }

    if (len >= 8U && memcmp(msg, "GET_LOGS", 8U) == 0) {
        struct control_request req;
        if (control_parse_request(msg, len, &req) == 0 &&
            auth_session_validate(&client->auth, req.application_id, req.token)) {
            const char *logs = "OK|LOGS|1|1\n[2026-01-01 00:00:00] [SYSTEM] load-test ready";
            (void)tcp_send_message(client->fd, logs, (uint32_t)strlen(logs));
            control_request_clear(&req);
            return;
        }
        control_request_clear(&req);
        (void)tcp_send_message(client->fd, "ERR|UNAUTHENTICATED", 19U);
        return;
    }

    if (control_is_command(msg, len) &&
        control_handle_message(device, &client->auth, msg, len,
                               reply, sizeof(reply), &reply_len) == 1) {
        (void)tcp_send_message(client->fd, reply, (uint32_t)reply_len);
        return;
    }

    (void)tcp_send_message(client->fd, "ERR|UNSUPPORTED_COMMAND", 23U);
}

/* Vòng lặp select() của máy chủ TCP tích hợp phục vụ nhiều client đồng thời khi self-test. */
static void *embedded_server_main(void *arg)
{
    struct embedded_server_ctx *ctx = (struct embedded_server_ctx *)arg;
    struct embedded_client *clients =
        (struct embedded_client *)calloc((size_t)FD_SETSIZE, sizeof(*clients));
    int fd;

    if (clients == NULL) {
        return NULL;
    }

    while (!ctx->stop) {
        fd_set rfds;
        int max_fd = ctx->listen_fd;
        struct timeval tv;
        int ready;

        FD_ZERO(&rfds);
        FD_SET(ctx->listen_fd, &rfds);
        for (fd = 0; fd < FD_SETSIZE; ++fd) {
            if (clients[fd].active) {
                FD_SET(fd, &rfds);
                if (fd > max_fd) {
                    max_fd = fd;
                }
            }
        }

        tv.tv_sec = 0;
        tv.tv_usec = 50000;
        ready = select(max_fd + 1, &rfds, NULL, NULL, &tv);
        if (ready <= 0) {
            continue;
        }

        if (FD_ISSET(ctx->listen_fd, &rfds)) {
            int cfd = accept(ctx->listen_fd, NULL, NULL);
            if (cfd >= 0 && cfd < FD_SETSIZE) {
                memset(&clients[cfd], 0, sizeof(clients[cfd]));
                clients[cfd].active = 1;
                clients[cfd].fd = cfd;
            } else if (cfd >= 0) {
                close(cfd);
            }
        }

        for (fd = 0; fd <= max_fd; ++fd) {
            unsigned char buf[4096];
            ssize_t n;
            size_t off = 0;

            if (!clients[fd].active || !FD_ISSET(fd, &rfds)) {
                continue;
            }
            n = recv(fd, buf, sizeof(buf), 0);
            if (n <= 0) {
                tcp_message_parser_destroy(&clients[fd].parser);
                close(fd);
                clients[fd].active = 0;
                continue;
            }
            while (off < (size_t)n) {
                size_t consumed = 0;
                void *msg = NULL;
                uint32_t msg_len = 0;
                int prc = tcp_message_parser_feed(
                    &clients[fd].parser, buf + off, (size_t)n - off,
                    &consumed, &msg, &msg_len);
                if (prc < 0 || consumed == 0U) {
                    free(msg);
                    tcp_message_parser_destroy(&clients[fd].parser);
                    close(fd);
                    clients[fd].active = 0;
                    break;
                }
                off += consumed;
                if (prc == 1) {
                    embedded_handle_message(&clients[fd], &ctx->device,
                                            msg, msg_len);
                    free(msg);
                }
            }
        }
    }

    for (fd = 0; fd < FD_SETSIZE; ++fd) {
        if (clients[fd].active) {
            tcp_message_parser_destroy(&clients[fd].parser);
            close(fd);
        }
    }
    free(clients);
    return NULL;
}

/* Tạo socket lắng nghe, khởi tạo máy bơm giả lập và chạy luồng máy chủ tích hợp. */
static int start_embedded_server(struct embedded_server_ctx *ctx,
                                 const char *password)
{
    struct sockaddr_in addr;
    socklen_t len = sizeof(addr);
    int opt = 1;

    memset(ctx, 0, sizeof(*ctx));
    ctx->listen_fd = socket(AF_INET, SOCK_STREAM, 0);
    if (ctx->listen_fd < 0) {
        return -1;
    }
    (void)setsockopt(ctx->listen_fd, SOL_SOCKET, SO_REUSEADDR,
                     &opt, sizeof(opt));

    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    addr.sin_port = 0;
    if (bind(ctx->listen_fd, (struct sockaddr *)&addr, sizeof(addr)) < 0 ||
        getsockname(ctx->listen_fd, (struct sockaddr *)&addr, &len) < 0 ||
        listen(ctx->listen_fd, 128) < 0) {
        close(ctx->listen_fd);
        return -1;
    }

    ctx->port = ntohs(addr.sin_port);
    if (device_init_default(&ctx->device, DEVICE_TYPE_WATER_PUMP,
                            "PMP-LOAD-01", password, ctx->port) < 0) {
        close(ctx->listen_fd);
        return -1;
    }
    if (pthread_create(&ctx->thread, NULL, embedded_server_main, ctx) != 0) {
        close(ctx->listen_fd);
        return -1;
    }
    ctx->running = 1;
    return 0;
}

/* Dừng luồng máy chủ TCP tích hợp, chờ join và đóng socket lắng nghe. */
static void stop_embedded_server(struct embedded_server_ctx *ctx)
{
    if (!ctx->running) {
        return;
    }
    ctx->stop = 1;
    (void)pthread_join(ctx->thread, NULL);
    close(ctx->listen_fd);
    ctx->running = 0;
}

/* Fork và thực thi tiến trình ./device_server phục vụ kịch bản kiểm thử tải --self-test. */
static pid_t spawn_device_server(uint16_t tcp_port, uint16_t udp_port,
                                 const char *password, const char *log_path)
{
    pid_t pid;
    char tcp_str[16];
    char udp_str[16];

    snprintf(tcp_str, sizeof(tcp_str), "%u", (unsigned int)tcp_port);
    snprintf(udp_str, sizeof(udp_str), "%u", (unsigned int)udp_port);

    pid = fork();
    if (pid < 0) {
        return -1;
    }
    if (pid == 0) {
        int devnull = open("/dev/null", O_RDWR);
        if (devnull >= 0) {
            (void)dup2(devnull, STDOUT_FILENO);
            (void)dup2(devnull, STDERR_FILENO);
            close(devnull);
        }
        execl("./device_server", "device_server",
              "--type", "water_pump",
              "--port", tcp_str,
              "--discovery-port", udp_str,
              "--id", "PMP-LOAD-01",
              "--name", "Load Test Pump",
              "--password", password,
              "--log-file", log_path,
              (char *)NULL);
        _exit(127);
    }
    return pid;
}

/* Thử kết nối TCP lặp lại cho tới khi máy chủ sẵn sàng nhận kết nối hoặc hết timeout. */
static int wait_for_server_ready(const char *host, uint16_t port,
                                 unsigned int timeout_ms)
{
    double deadline = now_ms() + (double)timeout_ms;

    while (now_ms() < deadline) {
        int fd = connect_tcp(host, port);
        if (fd >= 0) {
            close(fd);
            return 0;
        }
        sleep_ms(25U);
    }
    return -1;
}

/* In hướng dẫn cú pháp sử dụng và các giá trị mặc định của công cụ kiểm thử tải. */
static void print_usage(const char *prog)
{
    fprintf(stderr,
            "Usage:\n"
            "  %s --self-test [clients] [requests_per_client]\n"
            "  %s [host] [port] [password] [clients] [requests_per_client]\n"
            "Defaults: host=%s port=%u password=%s clients=%u requests_per_client=%u\n",
            prog, prog, DEFAULT_HOST, DEFAULT_PORT, DEFAULT_PASSWORD,
            DEFAULT_CLIENTS, DEFAULT_REQUESTS_PER_CLIENT);
}

/* Phân tích tham số, khởi chạy máy chủ nếu cần, điều phối các luồng tải và thống kê SLA. */
int main(int argc, char **argv)
{
    const char *host = DEFAULT_HOST;
    uint16_t port = (uint16_t)DEFAULT_PORT;
    const char *password = DEFAULT_PASSWORD;
    unsigned int clients = DEFAULT_CLIENTS;
    unsigned int reqs_per_client = DEFAULT_REQUESTS_PER_CLIENT;
    bool self_test = false;
    pid_t child_pid = -1;
    char temp_log_path[128];
    struct embedded_server_ctx embedded;
    struct worker_arg *workers = NULL;
    pthread_t *threads = NULL;
    int *thread_started = NULL;
    double *all_latencies = NULL;
    size_t total_latencies = 0;
    unsigned int total_requests = 0;
    unsigned int total_success = 0;
    unsigned int total_fail = 0;
    double t_start;
    double elapsed_ms;
    double throughput;
    double error_rate;
    double lat_min = 0.0;
    double lat_avg = 0.0;
    double lat_p50 = 0.0;
    double lat_p95 = 0.0;
    double lat_p99 = 0.0;
    double lat_max = 0.0;
    unsigned int i;
    int exit_code = 1;

    memset(&embedded, 0, sizeof(embedded));
    temp_log_path[0] = '\0';
    (void)signal(SIGPIPE, SIG_IGN);

    if (argc >= 2 &&
        (strcmp(argv[1], "-h") == 0 || strcmp(argv[1], "--help") == 0)) {
        print_usage(argv[0]);
        return 0;
    }

    if (argc >= 2 && strcmp(argv[1], "--self-test") == 0) {
        self_test = true;
        if (argc >= 3 &&
            parse_uint_arg(argv[2], 1U, MAX_CLIENTS, &clients) < 0) {
            fprintf(stderr, "Invalid clients count: %s\n", argv[2]);
            return 2;
        }
        if (argc >= 4 &&
            parse_uint_arg(argv[3], 1U, MAX_REQUESTS_PER_CLIENT,
                           &reqs_per_client) < 0) {
            fprintf(stderr, "Invalid requests_per_client: %s\n", argv[3]);
            return 2;
        }
    } else {
        unsigned int parsed_port = DEFAULT_PORT;
        if (argc >= 2) {
            host = argv[1];
        }
        if (argc >= 3) {
            if (parse_uint_arg(argv[2], 1U, 65535U, &parsed_port) < 0) {
                fprintf(stderr, "Invalid port: %s\n", argv[2]);
                return 2;
            }
            port = (uint16_t)parsed_port;
        }
        if (argc >= 4) {
            password = argv[3];
        }
        if (argc >= 5 &&
            parse_uint_arg(argv[4], 1U, MAX_CLIENTS, &clients) < 0) {
            fprintf(stderr, "Invalid clients count: %s\n", argv[4]);
            return 2;
        }
        if (argc >= 6 &&
            parse_uint_arg(argv[5], 1U, MAX_REQUESTS_PER_CLIENT,
                           &reqs_per_client) < 0) {
            fprintf(stderr, "Invalid requests_per_client: %s\n", argv[5]);
            return 2;
        }
    }

    if (self_test) {
        host = "127.0.0.1";
        if (access("./device_server", X_OK) == 0) {
            uint16_t tcp_p = 0;
            uint16_t udp_p = 0;
            if (pick_ephemeral_port(&tcp_p) == 0 &&
                pick_ephemeral_port(&udp_p) == 0) {
                snprintf(temp_log_path, sizeof(temp_log_path),
                         "/tmp/aquacare_load_%ld.log", (long)getpid());
                child_pid = spawn_device_server(tcp_p, udp_p, password,
                                                temp_log_path);
                if (child_pid > 0 &&
                    wait_for_server_ready(host, tcp_p, 2000U) == 0) {
                    port = tcp_p;
                    printf("[self-test] Spawned ./device_server (PID %ld) on %s:%u\n",
                           (long)child_pid, host, (unsigned int)port);
                } else {
                    if (child_pid > 0) {
                        (void)kill(child_pid, SIGTERM);
                        (void)waitpid(child_pid, NULL, 0);
                        child_pid = -1;
                    }
                    if (temp_log_path[0] != '\0') {
                        (void)unlink(temp_log_path);
                        temp_log_path[0] = '\0';
                    }
                }
            }
        }
        if (child_pid <= 0) {
            if (start_embedded_server(&embedded, password) < 0) {
                fprintf(stderr, "Failed to start embedded TCP server\n");
                return 1;
            }
            port = embedded.port;
            printf("[self-test] Started embedded select() TCP server on %s:%u\n",
                   host, (unsigned int)port);
        }
    }

    workers = (struct worker_arg *)calloc(clients, sizeof(*workers));
    threads = (pthread_t *)calloc(clients, sizeof(*threads));
    thread_started = (int *)calloc(clients, sizeof(*thread_started));
    if (workers == NULL || threads == NULL || thread_started == NULL) {
        fprintf(stderr, "Out of memory\n");
        goto cleanup;
    }

    for (i = 0; i < clients; ++i) {
        size_t cap = (size_t)reqs_per_client + 2U;
        workers[i].config.worker_id = i;
        workers[i].config.host = host;
        workers[i].config.port = port;
        workers[i].config.password = password;
        workers[i].config.requests_per_client = reqs_per_client;
        workers[i].config.is_water_pump = self_test;
        workers[i].result.latencies_ms = (double *)calloc(cap, sizeof(double));
        workers[i].result.latency_capacity = cap;
        if (workers[i].result.latencies_ms == NULL) {
            fprintf(stderr, "Out of memory allocating latency buffer\n");
            goto cleanup;
        }
    }

    printf("Running C TCP Framed Load Test against %s:%u "
           "(clients=%u, reqs/client=%u + INFO/AUTH)...\n",
           host, (unsigned int)port, clients, reqs_per_client);

    t_start = now_ms();
    for (i = 0; i < clients; ++i) {
        if (pthread_create(&threads[i], NULL, worker_thread_main,
                           &workers[i]) != 0) {
            fprintf(stderr, "pthread_create failed at worker %u\n", i);
            workers[i].result.fail_count++;
            workers[i].result.total_requests++;
        } else {
            thread_started[i] = 1;
        }
    }
    for (i = 0; i < clients; ++i) {
        if (thread_started[i]) {
            (void)pthread_join(threads[i], NULL);
        }
    }
    elapsed_ms = now_ms() - t_start;
    if (elapsed_ms <= 0.0) {
        elapsed_ms = 0.001;
    }

    for (i = 0; i < clients; ++i) {
        total_requests += workers[i].result.total_requests;
        total_success += workers[i].result.success_count;
        total_fail += workers[i].result.fail_count;
        total_latencies += workers[i].result.latency_count;
        if (workers[i].result.first_error[0] != '\0') {
            fprintf(stderr, "  [worker %u error] %s\n",
                    i, workers[i].result.first_error);
        }
    }

    if (total_latencies > 0U) {
        size_t pos = 0;
        double sum = 0.0;
        all_latencies = (double *)malloc(total_latencies * sizeof(double));
        if (all_latencies != NULL) {
            for (i = 0; i < clients; ++i) {
                size_t k;
                for (k = 0; k < workers[i].result.latency_count; ++k) {
                    double v = workers[i].result.latencies_ms[k];
                    all_latencies[pos++] = v;
                    sum += v;
                }
            }
            qsort(all_latencies, pos, sizeof(double), compare_double);
            lat_min = all_latencies[0];
            lat_avg = sum / (double)pos;
            lat_p50 = percentile_sorted(all_latencies, pos, 50.0);
            lat_p95 = percentile_sorted(all_latencies, pos, 95.0);
            lat_p99 = percentile_sorted(all_latencies, pos, 99.0);
            lat_max = all_latencies[pos - 1U];
        }
    }

    error_rate = total_requests > 0U
                     ? ((double)total_fail * 100.0) / (double)total_requests
                     : 100.0;
    throughput = ((double)total_requests * 1000.0) / elapsed_ms;

    printf("\n================ AquaCare C TCP Load Test Results ================\n");
    printf("Target           : %s:%u\n", host, (unsigned int)port);
    printf("Concurrency      : %u threads\n", clients);
    printf("Total Requests   : %u (Success: %u, Failed: %u)\n",
           total_requests, total_success, total_fail);
    printf("Error Rate       : %.2f%%\n", error_rate);
    printf("Elapsed Time     : %.2f ms\n", elapsed_ms);
    printf("Throughput       : %.2f req/s\n", throughput);
    printf("Latency (ms)     : min=%.3f  avg=%.3f  p50=%.3f  p95=%.3f  p99=%.3f  max=%.3f\n",
           lat_min, lat_avg, lat_p50, lat_p95, lat_p99, lat_max);
    printf("SLA Check        : error_rate==0%% && p99<%.1fms -> %s\n",
           SLA_MAX_P99_MS,
           (total_fail == 0U && total_requests > 0U && lat_p99 < SLA_MAX_P99_MS)
               ? "PASS"
               : "FAIL");
    printf("==================================================================\n");

    if (total_fail == 0U && total_requests > 0U && lat_p99 < SLA_MAX_P99_MS) {
        exit_code = 0;
    }

cleanup:
    free(all_latencies);
    if (workers != NULL) {
        for (i = 0; i < clients; ++i) {
            free(workers[i].result.latencies_ms);
        }
    }
    free(workers);
    free(threads);
    free(thread_started);

    stop_embedded_server(&embedded);
    if (child_pid > 0) {
        (void)kill(child_pid, SIGTERM);
        (void)waitpid(child_pid, NULL, 0);
    }
    if (temp_log_path[0] != '\0') {
        (void)unlink(temp_log_path);
    }

    return exit_code;
}
