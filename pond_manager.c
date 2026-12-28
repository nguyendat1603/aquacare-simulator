#define _POSIX_C_SOURCE 200809L
#include "device_connection.h"
#include "device_session.h"
#include "discovery.h"
#include "pond.h"

#include <arpa/inet.h>
#include <ctype.h>
#include <errno.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* Chuyển đổi đối số dòng lệnh thành số cổng hợp lệ (1..65535). */
static int parse_port_arg(const char *text, uint16_t *out_port)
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
    *out_port = (uint16_t)value;
    return 0;
}

/* Chuyển đổi đối số dòng lệnh thành timeout hợp lệ tính bằng mili giây (1..60000). */
static int parse_timeout_arg(const char *text, int *out_timeout)
{
    char *end = NULL;
    long value;

    if (text == NULL || text[0] == '\0') {
        return -1;
    }
    errno = 0;
    value = strtol(text, &end, 10);
    if (errno != 0 || end == text || *end != '\0' ||
        value <= 0L || value > 60000L) {
        return -1;
    }
    *out_timeout = (int)value;
    return 0;
}

/* Chuyển đổi đối số dòng lệnh thành số thực hữu hạn chặt chẽ. */
static int parse_double_arg(const char *text, double *out_value)
{
    char *end = NULL;
    double value;

    if (text == NULL || text[0] == '\0' || isspace((unsigned char)text[0])) {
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

/* In lời nhắc, đọc dòng văn bản từ stdin, cắt khoảng trắng và kiểm tra cho phép rỗng hay không. */
static int prompt_text(const char *prompt, int allow_empty,
                       char *buffer, size_t buffer_size)
{
    int rc;

    fputs(prompt, stdout);
    fflush(stdout);
    rc = device_session_read_fd_line(buffer, buffer_size);
    if (rc <= 0) {
        return -1;
    }
    device_session_trim_whitespace(buffer);
    if (!allow_empty && buffer[0] == '\0') {
        return -1;
    }
    return 0;
}

/* In lời nhắc, đọc và chuyển đổi giá trị nhập vào thành số thực hữu hạn. */
static int prompt_double(const char *prompt, double *out_value)
{
    char buf[64];

    if (prompt_text(prompt, 0, buf, sizeof(buf)) < 0) {
        return -1;
    }
    return parse_double_arg(buf, out_value);
}

/* Lưu danh bạ ao ra tệp và in thông báo lỗi nếu quá trình lưu thất bại. */
static void save_or_warn(const struct pond_registry *registry,
                         const char *db_path)
{
    if (pond_registry_save(registry, db_path) < 0) {
        perror("pond_registry_save");
    }
}

/* In danh sách hướng dẫn các lệnh của trình quản lý ao nuôi. */
static void print_help(void)
{
    puts("Pond Manager Commands:\n"
         "  list                                      List all aquaculture ponds\n"
         "  add-pond                                  Create a new pond\n"
         "  show <pond_id>                            Show pond info & devices\n"
         "  edit-pond <pond_id>                       Update pond info\n"
         "  set-targets <pond_id>                     Set pond water quality targets\n"
         "  del-pond <pond_id>                        Delete a pond\n"
         "  scan [udp_port] [timeout_ms] [target_ip]  Scan network for devices\n"
         "  add-dev <pond_id> <scan_#|device_id>      Add scanned device to pond\n"
         "  add-dev-manual <pond_id> <type> <id> <ip> <port> [name]\n"
         "                                            Add device manually to pond\n"
         "  del-dev <pond_id> <device_id>             Remove device from pond\n"
         "  connect [<pond_id>] <device_id>           Connect & control pond device\n"
         "  save                                      Save pond database\n"
         "  help                                      Show this help\n"
         "  quit                                      Exit");
}

/* Nhập thông tin từ người dùng, tạo ao mới trong danh bạ và lưu tệp dữ liệu. */
static void handle_add_pond(struct pond_registry *registry, const char *db_path)
{
    char id_buf[POND_ID_MAX_LEN];
    char name_buf[POND_NAME_MAX_LEN];
    char species_buf[POND_SPECIES_MAX_LEN];
    char loc_buf[POND_LOCATION_MAX_LEN];
    double area_m2 = 0.0;
    double depth_m = 0.0;
    size_t idx = 0;

    if (prompt_text("Pond ID (Enter to auto-generate): ", 1,
                    id_buf, sizeof(id_buf)) < 0 ||
        prompt_text("Pond name: ", 0, name_buf, sizeof(name_buf)) < 0 ||
        prompt_text("Species: ", 0, species_buf, sizeof(species_buf)) < 0 ||
        prompt_text("Location: ", 0, loc_buf, sizeof(loc_buf)) < 0 ||
        prompt_double("Area (m2): ", &area_m2) < 0 ||
        prompt_double("Depth (m): ", &depth_m) < 0) {
        puts("Cancelled or invalid input.");
        return;
    }

    if (pond_registry_add(registry,
                          id_buf[0] != '\0' ? id_buf : NULL,
                          name_buf, species_buf, loc_buf,
                          area_m2, depth_m, &idx) < 0) {
        perror("pond_registry_add");
        return;
    }

    printf("Created pond %s (%s).\n",
           registry->ponds[idx].id, registry->ponds[idx].name);
    save_or_warn(registry, db_path);
}

/* Tìm ao theo mã và in thông tin chi tiết cùng danh sách thiết bị của ao. */
static void handle_show_pond(const struct pond_registry *registry,
                             const char *pond_id)
{
    const struct aquacare_pond *pond = pond_registry_find_const(registry,
                                                                pond_id);
    char summary[4096];

    if (pond == NULL) {
        printf("Pond '%s' not found.\n", pond_id);
        return;
    }
    if (pond_format_summary(pond, summary, sizeof(summary)) < 0) {
        perror("pond_format_summary");
        return;
    }
    fputs(summary, stdout);
}

/* Nhập thông tin mới để cập nhật hồ sơ ao hiện có và lưu tệp dữ liệu. */
static void handle_edit_pond(struct pond_registry *registry,
                             const char *db_path,
                             const char *pond_id)
{
    const struct aquacare_pond *existing = pond_registry_find_const(registry,
                                                                    pond_id);
    char name_buf[POND_NAME_MAX_LEN];
    char species_buf[POND_SPECIES_MAX_LEN];
    char loc_buf[POND_LOCATION_MAX_LEN];
    double area_m2 = 0.0;
    double depth_m = 0.0;

    if (existing == NULL) {
        printf("Pond '%s' not found.\n", pond_id);
        return;
    }

    printf("Editing pond %s (%s):\n", existing->id, existing->name);
    if (prompt_text("New pond name: ", 0, name_buf, sizeof(name_buf)) < 0 ||
        prompt_text("New species: ", 0, species_buf, sizeof(species_buf)) < 0 ||
        prompt_text("New location: ", 0, loc_buf, sizeof(loc_buf)) < 0 ||
        prompt_double("New area (m2): ", &area_m2) < 0 ||
        prompt_double("New depth (m): ", &depth_m) < 0) {
        puts("Cancelled or invalid input.");
        return;
    }

    if (pond_registry_update_info(registry, pond_id, name_buf, species_buf,
                                  loc_buf, area_m2, depth_m) < 0) {
        perror("pond_registry_update_info");
        return;
    }
    printf("Updated pond %s.\n", pond_id);
    save_or_warn(registry, db_path);
}

/* Nhập và cập nhật các ngưỡng mục tiêu độ mặn, oxy và pH cho ao rồi lưu tệp. */
static void handle_set_targets(struct pond_registry *registry,
                               const char *db_path,
                               const char *pond_id)
{
    double salinity = 0.0;
    double oxygen = 0.0;
    double ph_min = 0.0;
    double ph_max = 0.0;

    if (pond_registry_find_const(registry, pond_id) == NULL) {
        printf("Pond '%s' not found.\n", pond_id);
        return;
    }

    if (prompt_double("Target salinity (ppt, 0..50): ", &salinity) < 0 ||
        prompt_double("Target oxygen (mg/L, 0..20): ", &oxygen) < 0 ||
        prompt_double("Target min pH (0..14): ", &ph_min) < 0 ||
        prompt_double("Target max pH (0..14): ", &ph_max) < 0) {
        puts("Cancelled or invalid numeric input.");
        return;
    }

    if (pond_registry_set_targets(registry, pond_id,
                                  salinity, oxygen, ph_min, ph_max) < 0) {
        perror("pond_registry_set_targets");
        return;
    }
    printf("Updated targets for pond %s.\n", pond_id);
    save_or_warn(registry, db_path);
}

/* Quét thiết bị trên mạng qua UDP, lưu kết quả quét gần nhất và in bảng tổng hợp. */
static void handle_scan(const struct pond_registry *registry,
                        struct discovered_device *last_scan,
                        int *last_scan_count,
                        size_t argc_cmd,
                        char *const *tokens)
{
    uint16_t port = DISCOVERY_DEFAULT_PORT;
    int timeout_ms = DISCOVERY_DEFAULT_TIMEOUT_MS;
    const char *target_ip = NULL;
    int found;

    if (argc_cmd > 4U) {
        puts("Usage: scan [udp_port] [timeout_ms] [target_ip]");
        return;
    }
    if (argc_cmd >= 2U && parse_port_arg(tokens[1], &port) < 0) {
        puts("Invalid discovery UDP port.");
        return;
    }
    if (argc_cmd >= 3U && parse_timeout_arg(tokens[2], &timeout_ms) < 0) {
        puts("Invalid timeout_ms (1..60000).");
        return;
    }
    if (argc_cmd == 4U) {
        target_ip = tokens[3];
    }

    printf("Scanning UDP port %u (timeout %d ms)...\n",
           (unsigned int)port, timeout_ms);
    found = discovery_scan(port, timeout_ms, target_ip,
                           last_scan, DISCOVERY_MAX_RESULTS);
    if (found < 0) {
        perror("discovery_scan");
        *last_scan_count = 0;
        return;
    }

    *last_scan_count = found;
    if (found == 0) {
        puts("No devices found.");
        return;
    }

    printf("%-3s %-12s %-20s %-15s %-6s %-5s %-18s %s\n",
           "#", "TYPE", "DEVICE ID", "IP", "PORT", "STATE", "POND", "NAME");
    for (int i = 0; i < found; ++i) {
        const struct aquacare_pond *owner = NULL;

        (void)pond_find_device_in_registry(registry, last_scan[i].id, &owner);
        printf("%-3d %-12s %-20s %-15s %-6u %-5s %-18s %s\n",
               i + 1,
               device_type_to_string(last_scan[i].type),
               last_scan[i].id,
               last_scan[i].ip_address,
               (unsigned int)last_scan[i].tcp_port,
               last_scan[i].is_on ? "ON" : "OFF",
               owner != NULL ? owner->id : "(unassigned)",
               last_scan[i].name);
    }
}

/* Thêm thiết bị từ kết quả quét gần nhất (theo số thứ tự hoặc ID) vào ao và lưu tệp. */
static void handle_add_dev(struct pond_registry *registry,
                           const char *db_path,
                           const struct discovered_device *last_scan,
                           int last_scan_count,
                           const char *pond_id,
                           const char *selector)
{
    const struct discovered_device *chosen = NULL;
    char *end = NULL;
    unsigned long index_val;
    int rc;

    if (last_scan_count <= 0) {
        puts("No scan results available. Run 'scan' first or use 'add-dev-manual'.");
        return;
    }

    errno = 0;
    index_val = strtoul(selector, &end, 10);
    if (errno == 0 && end != selector && *end == '\0' &&
        index_val >= 1UL && index_val <= (unsigned long)last_scan_count) {
        chosen = &last_scan[index_val - 1UL];
    } else {
        for (int i = 0; i < last_scan_count; ++i) {
            if (strcmp(last_scan[i].id, selector) == 0) {
                chosen = &last_scan[i];
                break;
            }
        }
    }

    if (chosen == NULL) {
        printf("Device '%s' not found in last scan results.\n", selector);
        return;
    }

    rc = pond_add_device(registry, pond_id, chosen);
    if (rc < 0) {
        if (errno == EEXIST) {
            const struct aquacare_pond *owner = NULL;
            (void)pond_find_device_in_registry(registry, chosen->id, &owner);
            printf("Device %s is already assigned to pond %s.\n",
                   chosen->id, owner != NULL ? owner->id : "another pond");
        } else {
            perror("pond_add_device");
        }
        return;
    }

    printf("%s device %s (%s) in pond %s.\n",
           rc == 1 ? "Updated" : "Added",
           chosen->id, device_type_to_string(chosen->type), pond_id);
    save_or_warn(registry, db_path);
}

/* Thêm hoặc cập nhật thiết bị thủ công vào ao từ tham số dòng lệnh và lưu tệp. */
static void handle_add_dev_manual(struct pond_registry *registry,
                                  const char *db_path,
                                  size_t argc_cmd,
                                  char *const *tokens)
{
    struct discovered_device dev;
    struct in_addr addr;
    int rc;

    if (argc_cmd < 6U || argc_cmd > 7U) {
        puts("Usage: add-dev-manual <pond_id> <type> <device_id> <ip> <port> [name]");
        return;
    }

    memset(&dev, 0, sizeof(dev));
    if (device_type_from_string(tokens[2], &dev.type) < 0 ||
        !device_id_is_valid(tokens[3]) ||
        inet_pton(AF_INET, tokens[4], &addr) != 1 ||
        parse_port_arg(tokens[5], &dev.tcp_port) < 0) {
        puts("Invalid device arguments.");
        return;
    }

    memcpy(dev.id, tokens[3], strlen(tokens[3]) + 1U);
    if (inet_ntop(AF_INET, &addr, dev.ip_address, sizeof(dev.ip_address)) ==
        NULL) {
        perror("inet_ntop");
        return;
    }
    if (argc_cmd == 7U) {
        if (!device_name_is_valid(tokens[6])) {
            puts("Invalid device name.");
            return;
        }
        memcpy(dev.name, tokens[6], strlen(tokens[6]) + 1U);
    } else {
        snprintf(dev.name, sizeof(dev.name), "%s",
                 device_type_display_name(dev.type));
    }

    rc = pond_add_device(registry, tokens[1], &dev);
    if (rc < 0) {
        perror("pond_add_device");
        return;
    }
    printf("%s device %s in pond %s.\n",
           rc == 1 ? "Updated" : "Added", dev.id, tokens[1]);
    save_or_warn(registry, db_path);
}

/* Đọc mật khẩu, kết nối tới thiết bị trong ao, chạy phiên điều khiển và lưu trạng thái mới. */
static void handle_connect(struct pond_registry *registry,
                           const char *db_path,
                           size_t argc_cmd,
                           char *const *tokens)
{
    const struct aquacare_pond *pond = NULL;
    const struct pond_device_entry *entry = NULL;
    struct discovered_device target;
    struct device_connection connection;
    char password[DEVICE_PASSWORD_MAX_LEN] = { 0 };
    int rc;

    if (argc_cmd == 2U) {
        entry = pond_find_device_in_registry(registry, tokens[1], &pond);
    } else if (argc_cmd == 3U) {
        pond = pond_registry_find_const(registry, tokens[1]);
        if (pond == NULL) {
            printf("Pond '%s' not found.\n", tokens[1]);
            return;
        }
        for (size_t i = 0; i < pond->device_count; ++i) {
            if (strcmp(pond->devices[i].id, tokens[2]) == 0) {
                entry = &pond->devices[i];
                break;
            }
        }
    } else {
        puts("Usage: connect [<pond_id>] <device_id>");
        return;
    }

    if (entry == NULL || pond == NULL) {
        puts("Device not found in pond registry.");
        return;
    }

    memset(&target, 0, sizeof(target));
    target.type = entry->type;
    memcpy(target.id, entry->id, sizeof(target.id));
    memcpy(target.name, entry->name, sizeof(target.name));
    memcpy(target.ip_address, entry->ip_address, sizeof(target.ip_address));
    target.tcp_port = entry->tcp_port;
    target.is_on = entry->last_known_on;

    if (device_session_read_password("Device password: ", password) < 0 ||
        !device_password_is_valid(password)) {
        fprintf(stderr, "Could not read a valid device password.\n");
        memset(password, 0, sizeof(password));
        return;
    }

    device_connection_init(&connection);
    rc = device_connection_open(&connection, &target, password, 3000);
    memset(password, 0, sizeof(password));
    if (rc < 0) {
        if (errno == ENODEV) {
            fprintf(stderr,
                    "Connection to %s (%s) at %s:%u refused: device identity mismatch (state: %s)\n",
                    target.id, device_type_to_string(target.type),
                    target.ip_address, (unsigned int)target.tcp_port,
                    device_connection_state_name(connection.state));
        } else {
            fprintf(stderr, "Connection to %s failed (state: %s)\n",
                    target.id, device_connection_state_name(connection.state));
            perror("device_connection_open");
        }
        return;
    }

    printf("Connected to %s in pond %s (%s) at %s:%u.\n",
           connection.device.id, pond->id, pond->name,
           connection.device.ip_address,
           (unsigned int)connection.device.tcp_port);

    if (device_session_run(&connection) == 0 &&
        pond_add_device(registry, pond->id, &connection.device) >= 0) {
        save_or_warn(registry, db_path);
    }
    if (connection.state != DEVICE_CONNECTION_DISCONNECTED) {
        device_connection_close(&connection);
    }
}

/* Điểm vào trình quản lý ao: tải/khởi tạo cơ sở dữ liệu và chạy vòng lặp nhận lệnh CLI. */
int main(int argc, char **argv)
{
    const char *db_path = POND_DEFAULT_STORE_PATH;
    struct pond_registry registry;
    struct discovered_device last_scan[DISCOVERY_MAX_RESULTS];
    int last_scan_count = 0;

    if (argc == 3 && strcmp(argv[1], "--db") == 0) {
        db_path = argv[2];
    } else if (argc != 1) {
        fprintf(stderr, "Usage: %s [--db <store_file>]\n", argv[0]);
        return EXIT_FAILURE;
    }

    if (pond_registry_load(&registry, db_path) < 0) {
        if (errno != ENOENT) {
            perror("pond_registry_load");
            return EXIT_FAILURE;
        }
        if (pond_registry_init(&registry) < 0) {
            perror("pond_registry_init");
            return EXIT_FAILURE;
        }
        save_or_warn(&registry, db_path);
    }

    printf("AquaCare Pond Manager (App ID: %s, DB: %s, Ponds: %zu)\n",
           registry.app_id, db_path, registry.pond_count);
    puts("Type 'help' for commands.");

    for (;;) {
        char line[256];
        char *tokens[8];
        size_t argc_cmd;
        int rc;

        fputs("pond> ", stdout);
        fflush(stdout);
        rc = device_session_read_fd_line(line, sizeof(line));
        if (rc == -2) {
            puts("Command too long.");
            continue;
        }
        if (rc <= 0) {
            break;
        }
        device_session_trim_whitespace(line);
        if (line[0] == '\0') {
            continue;
        }

        argc_cmd = device_session_split_tokens(line, tokens, 8U);
        if (argc_cmd == 0U) {
            continue;
        }

        if (strcmp(tokens[0], "quit") == 0 || strcmp(tokens[0], "exit") == 0) {
            break;
        } else if (strcmp(tokens[0], "help") == 0) {
            print_help();
        } else if (strcmp(tokens[0], "list") == 0) {
            pond_registry_print_table(&registry, stdout);
        } else if (strcmp(tokens[0], "add-pond") == 0) {
            handle_add_pond(&registry, db_path);
        } else if (strcmp(tokens[0], "show") == 0 && argc_cmd == 2U) {
            handle_show_pond(&registry, tokens[1]);
        } else if (strcmp(tokens[0], "edit-pond") == 0 && argc_cmd == 2U) {
            handle_edit_pond(&registry, db_path, tokens[1]);
        } else if (strcmp(tokens[0], "set-targets") == 0 && argc_cmd == 2U) {
            handle_set_targets(&registry, db_path, tokens[1]);
        } else if (strcmp(tokens[0], "del-pond") == 0 && argc_cmd == 2U) {
            if (pond_registry_remove(&registry, tokens[1]) < 0) {
                perror("pond_registry_remove");
            } else {
                printf("Removed pond %s.\n", tokens[1]);
                save_or_warn(&registry, db_path);
            }
        } else if (strcmp(tokens[0], "scan") == 0) {
            handle_scan(&registry, last_scan, &last_scan_count,
                        argc_cmd, tokens);
        } else if (strcmp(tokens[0], "add-dev") == 0 && argc_cmd == 3U) {
            handle_add_dev(&registry, db_path, last_scan, last_scan_count,
                           tokens[1], tokens[2]);
        } else if (strcmp(tokens[0], "add-dev-manual") == 0) {
            handle_add_dev_manual(&registry, db_path, argc_cmd, tokens);
        } else if (strcmp(tokens[0], "del-dev") == 0 && argc_cmd == 3U) {
            if (pond_remove_device(&registry, tokens[1], tokens[2]) < 0) {
                perror("pond_remove_device");
            } else {
                printf("Removed device %s from pond %s.\n",
                       tokens[2], tokens[1]);
                save_or_warn(&registry, db_path);
            }
        } else if (strcmp(tokens[0], "connect") == 0) {
            handle_connect(&registry, db_path, argc_cmd, tokens);
        } else if (strcmp(tokens[0], "save") == 0) {
            save_or_warn(&registry, db_path);
            puts("Saved pond database.");
        } else {
            puts("Unknown command or wrong arguments. Type 'help'.");
        }
    }

    puts("Pond Manager closed.");
    return EXIT_SUCCESS;
}
