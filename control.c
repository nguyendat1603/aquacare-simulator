#define _POSIX_C_SOURCE 200809L
#include "control.h"

#include <ctype.h>
#include <errno.h>
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* Kiểm tra chuỗi có đúng độ dài và chỉ gồm ký tự hexa không; trả về 1 nếu đúng, 0 nếu sai. */
static int is_hex_string_len(const char *text, size_t expected_len)
{
    if (text == NULL || strlen(text) != expected_len) {
        return 0;
    }
    for (size_t i = 0; i < expected_len; ++i) {
        if (!isxdigit((unsigned char)text[i])) {
            return 0;
        }
    }
    return 1;
}

/* So sánh hai chuỗi ASCII không phân biệt hoa thường; trả về hiệu ký tự đầu tiên khác nhau (0 nếu bằng nhau). */
static int ascii_strcasecmp(const char *lhs, const char *rhs)
{
    while (*lhs != '\0' && *rhs != '\0') {
        unsigned char a = (unsigned char)tolower((unsigned char)*lhs);
        unsigned char b = (unsigned char)tolower((unsigned char)*rhs);

        if (a != b) {
            return (int)a - (int)b;
        }
        ++lhs;
        ++rhs;
    }
    return (int)(unsigned char)tolower((unsigned char)*lhs) -
           (int)(unsigned char)tolower((unsigned char)*rhs);
}

/* Chuyển chuỗi trạng thái ON/OFF hoặc 1/0 thành giá trị bool; trả về 0 nếu hợp lệ, -1 nếu lỗi. */
static int parse_power_state(const char *text, bool *out_power_on)
{
    if (text == NULL || out_power_on == NULL) {
        return -1;
    }
    if (ascii_strcasecmp(text, "ON") == 0 || strcmp(text, "1") == 0) {
        *out_power_on = true;
        return 0;
    }
    if (ascii_strcasecmp(text, "OFF") == 0 || strcmp(text, "0") == 0) {
        *out_power_on = false;
        return 0;
    }
    return -1;
}

/* Phân tích chuỗi thành số thực double hữu hạn (không cho phép ký tự thừa); trả về 0 nếu hợp lệ, -1 nếu lỗi. */
static int parse_strict_double(const char *text, double *out_value)
{
    char *end = NULL;
    double value;

    if (text == NULL || text[0] == '\0' ||
        isspace((unsigned char)text[0]) || out_value == NULL) {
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

/* Phân tích chuỗi chỉ gồm chữ số thành uint64_t; trả về 0 nếu hợp lệ, -1 nếu lỗi. */
static int parse_strict_u64(const char *text, uint64_t *out_value)
{
    char *end = NULL;
    unsigned long long value;

    if (text == NULL || text[0] == '\0' || out_value == NULL) {
        return -1;
    }
    for (size_t i = 0; text[i] != '\0'; ++i) {
        if (!isdigit((unsigned char)text[i])) {
            return -1;
        }
    }
    errno = 0;
    value = strtoull(text, &end, 10);
    if (errno != 0 || end == text || *end != '\0') {
        return -1;
    }
    *out_value = (uint64_t)value;
    return 0;
}

/* Phân tích chuỗi số cổng TCP/UDP hợp lệ trong khoảng 1..65535; trả về 0 nếu hợp lệ, -1 nếu lỗi. */
static int parse_strict_port(const char *text, uint16_t *out_port)
{
    uint64_t value = 0;

    if (parse_strict_u64(text, &value) < 0 || value == 0U || value > 65535U) {
        return -1;
    }
    *out_port = (uint16_t)value;
    return 0;
}

/* Tách tiền tố khóa và phân tích phần giá trị phía sau thành double; trả về 0 nếu hợp lệ, -1 nếu lỗi. */
static int parse_key_double(const char *field, const char *prefix,
                            double *out_value)
{
    size_t prefix_len = strlen(prefix);

    if (strncmp(field, prefix, prefix_len) != 0) {
        return -1;
    }
    return parse_strict_double(field + prefix_len, out_value);
}

/* Kiểm tra giá trị thực hữu hạn nằm trong khoảng (min_exclusive, max_inclusive]; trả về 1 nếu đúng, 0 nếu sai. */
static int is_open_low_range(double value, double min_exclusive,
                              double max_inclusive)
{
    return isfinite(value) && value > min_exclusive && value <= max_inclusive;
}

/* Kiểm tra giá trị thực hữu hạn nằm trong đoạn [min_val, max_val]; trả về 1 nếu đúng, 0 nếu sai. */
static int is_closed_range(double value, double min_val, double max_val)
{
    return isfinite(value) && value >= min_val && value <= max_val;
}

/* Định dạng danh sách khung giờ thành chuỗi HH:MM-HH:MM phân cách bằng dấu phẩy; trả về 0 nếu thành công, -1 nếu lỗi. */
static int format_schedule_list(const struct device_time_window *windows,
                                size_t window_count,
                                char *buffer,
                                size_t buffer_size)
{
    size_t offset = 0;

    if (windows == NULL || window_count == 0U ||
        window_count > DEVICE_MAX_SCHEDULES ||
        buffer == NULL || buffer_size == 0U) {
        return -1;
    }

    for (size_t i = 0; i < window_count; ++i) {
        int written;

        if (!device_time_window_is_valid(windows[i])) {
            return -1;
        }
        written = snprintf(buffer + offset, buffer_size - offset,
                           "%s%02u:%02u-%02u:%02u",
                           i > 0U ? "," : "",
                           (unsigned int)windows[i].start.hour,
                           (unsigned int)windows[i].start.minute,
                           (unsigned int)windows[i].end.hour,
                           (unsigned int)windows[i].end.minute);
        if (written < 0 || (size_t)written >= buffer_size - offset) {
            return -1;
        }
        offset += (size_t)written;
    }
    return 0;
}

/* Định dạng danh sách lịch cho ăn thành chuỗi HH:MM@kg phân cách bằng dấu phẩy; trả về 0 nếu thành công, -1 nếu lỗi. */
static int format_feeder_schedule_list(const struct auto_feeder_params *feeder,
                                       char *buffer,
                                       size_t buffer_size)
{
    size_t offset = 0;

    if (feeder == NULL || feeder->feed_time_count == 0U ||
        feeder->feed_time_count > DEVICE_MAX_FEED_TIMES ||
        buffer == NULL || buffer_size == 0U) {
        return -1;
    }

    for (size_t i = 0; i < feeder->feed_time_count; ++i) {
        int written = snprintf(buffer + offset, buffer_size - offset,
                               "%s%02u:%02u@%.6g",
                               i > 0U ? "," : "",
                               (unsigned int)feeder->feed_times[i].hour,
                               (unsigned int)feeder->feed_times[i].minute,
                               feeder->feed_amounts_kg[i]);
        if (written < 0 || (size_t)written >= buffer_size - offset) {
            return -1;
        }
        offset += (size_t)written;
    }
    return 0;
}

/* Phân tích chuỗi danh sách lịch cho ăn HH:MM@kg vào struct auto_feeder_params; trả về 0 nếu hợp lệ, -1 nếu lỗi. */
static int parse_feeder_schedule_list(const char *text,
                                      struct auto_feeder_params *feeder)
{
    size_t count = 0;
    const char *cursor = text;

    if (text == NULL || text[0] == '\0' || feeder == NULL) {
        return -1;
    }

    for (;;) {
        const char *comma = strchr(cursor, ',');
        size_t len = (comma != NULL) ? (size_t)(comma - cursor) : strlen(cursor);
        char item[64];
        char *at_sep;

        if (len < 7U || len >= sizeof(item) || count >= DEVICE_MAX_FEED_TIMES) {
            return -1;
        }
        memcpy(item, cursor, len);
        item[len] = '\0';

        at_sep = strchr(item, '@');
        if (at_sep == NULL) {
            return -1;
        }
        *at_sep = '\0';
        if (device_parse_time_point(item, &feeder->feed_times[count]) < 0 ||
            parse_strict_double(at_sep + 1, &feeder->feed_amounts_kg[count]) < 0 ||
            !is_open_low_range(feeder->feed_amounts_kg[count], 0.0, 1000.0)) {
            return -1;
        }
        ++count;
        if (comma == NULL) {
            break;
        }
        cursor = comma + 1;
    }

    feeder->feed_time_count = count;
    return 0;
}

/* Sao chép chuỗi phản hồi vào bộ đệm đầu ra và cập nhật độ dài; trả về 0 nếu thành công, -1 nếu thiếu chỗ. */
static int write_response_text(char *response, size_t response_size,
                               size_t *out_length, const char *text)
{
    size_t len = strlen(text);

    if (response == NULL || response_size == 0U || len >= response_size) {
        errno = ENOSPC;
        return -1;
    }
    memcpy(response, text, len + 1U);
    if (out_length != NULL) {
        *out_length = len;
    }
    return 0;
}

/* Kiểm tra kích thước chuỗi yêu cầu đã ghi và cập nhật out_length; trả về 0 nếu hợp lệ, -1 nếu tràn bộ đệm. */
static int finalize_request_buffer(int written, size_t buffer_size,
                                   size_t *out_length)
{
    if (written < 0 || (size_t)written >= buffer_size ||
        (size_t)written > CONTROL_REQUEST_MAX_LEN) {
        errno = ENOSPC;
        return -1;
    }
    if (out_length != NULL) {
        *out_length = (size_t)written;
    }
    return 0;
}

/* Tách chuỗi tại ký tự phân cách (không chấp nhận token rỗng) vào mảng tokens; trả về 0 nếu hợp lệ, -1 nếu lỗi. */
static int split_delimited_tokens(char *text, char delimiter, char **tokens,
                                  size_t max_tokens, size_t *out_count)
{
    size_t count = 0;
    char *cursor = text;

    if (text == NULL || text[0] == '\0' || text[0] == delimiter) {
        return -1;
    }
    for (;;) {
        char *sep = strchr(cursor, delimiter);

        if (count >= max_tokens) {
            return -1;
        }
        if (sep == NULL) {
            if (cursor[0] == '\0') {
                return -1;
            }
            tokens[count++] = cursor;
            break;
        }
        if (sep == cursor) {
            return -1;
        }
        *sep = '\0';
        tokens[count++] = cursor;
        cursor = sep + 1;
    }

    *out_count = count;
    return 0;
}

/* Kiểm tra bộ đệm byte có khớp từ khóa lệnh ở đầu (kết thúc chuỗi hoặc dấu cách) không; trả về 1 nếu khớp, 0 nếu không. */
static int matches_command_word(const unsigned char *bytes, size_t length,
                                const char *cmd)
{
    size_t cmd_len = strlen(cmd);

    if (length < cmd_len || memcmp(bytes, cmd, cmd_len) != 0) {
        return 0;
    }
    return length == cmd_len || bytes[cmd_len] == ' ';
}

/* Xóa trắng dữ liệu trong struct control_request. */
void control_request_clear(struct control_request *req)
{
    if (req != NULL) {
        memset(req, 0, sizeof(*req));
    }
}

/* Đóng gói yêu cầu bật/tắt nguồn thiết bị (SET_POWER); trả về 0 nếu thành công, -1 nếu lỗi. */
int control_build_set_power_request(const char *application_id,
                                    const char *token,
                                    bool power_on,
                                    char *buffer,
                                    size_t buffer_size,
                                    size_t *out_length)
{
    int written;

    if (!is_hex_string_len(application_id, AUTH_APPLICATION_ID_LENGTH) ||
        !auth_token_is_valid(token) ||
        buffer == NULL || buffer_size == 0U) {
        errno = EINVAL;
        return -1;
    }

    written = snprintf(buffer, buffer_size, "SET_POWER %s %s %s",
                       application_id, token, power_on ? "ON" : "OFF");
    return finalize_request_buffer(written, buffer_size, out_length);
}

/* Đóng gói yêu cầu đổi mật khẩu thiết bị (CHANGE_PASS); trả về 0 nếu thành công, -1 nếu lỗi. */
int control_build_change_password_request(const char *application_id,
                                          const char *token,
                                          const char *old_password,
                                          const char *new_password,
                                          char *buffer,
                                          size_t buffer_size,
                                          size_t *out_length)
{
    int written;

    if (!is_hex_string_len(application_id, AUTH_APPLICATION_ID_LENGTH) ||
        !auth_token_is_valid(token) ||
        !device_password_is_valid(old_password) ||
        !device_password_is_valid(new_password) ||
        buffer == NULL || buffer_size == 0U) {
        errno = EINVAL;
        return -1;
    }

    written = snprintf(buffer, buffer_size, "CHANGE_PASS %s %s %s %s",
                       application_id, token, old_password, new_password);
    return finalize_request_buffer(written, buffer_size, out_length);
}

/* Đóng gói yêu cầu cấu hình máy bơm nước (SET_PUMP); trả về 0 nếu thành công, -1 nếu lỗi. */
int control_build_set_pump_request(const char *application_id,
                                   const char *token,
                                   double flow_rate_m3_per_h,
                                   double duration_hours,
                                   char *buffer,
                                   size_t buffer_size,
                                   size_t *out_length)
{
    int written;

    if (!is_hex_string_len(application_id, AUTH_APPLICATION_ID_LENGTH) ||
        !auth_token_is_valid(token) ||
        !is_open_low_range(flow_rate_m3_per_h, 0.0, 10000.0) ||
        !is_open_low_range(duration_hours, 0.0, 168.0) ||
        buffer == NULL || buffer_size == 0U) {
        errno = EINVAL;
        return -1;
    }

    written = snprintf(buffer, buffer_size, "SET_PUMP %s %s %.6g %.6g",
                       application_id, token,
                       flow_rate_m3_per_h, duration_hours);
    return finalize_request_buffer(written, buffer_size, out_length);
}

/* Đóng gói yêu cầu cấu hình máy quạt nước và lịch chạy (SET_AERATOR); trả về 0 nếu thành công, -1 nếu lỗi. */
int control_build_set_aerator_request(const char *application_id,
                                      const char *token,
                                      double speed_rpm,
                                      const struct device_time_window *windows,
                                      size_t window_count,
                                      char *buffer,
                                      size_t buffer_size,
                                      size_t *out_length)
{
    char schedules_str[128];
    int written;

    if (!is_hex_string_len(application_id, AUTH_APPLICATION_ID_LENGTH) ||
        !auth_token_is_valid(token) ||
        !is_open_low_range(speed_rpm, 0.0, 10000.0) ||
        buffer == NULL || buffer_size == 0U ||
        format_schedule_list(windows, window_count,
                             schedules_str, sizeof(schedules_str)) < 0) {
        errno = EINVAL;
        return -1;
    }

    written = snprintf(buffer, buffer_size, "SET_AERATOR %s %s %.6g %s",
                       application_id, token, speed_rpm, schedules_str);
    return finalize_request_buffer(written, buffer_size, out_length);
}

/* Đóng gói yêu cầu cấu hình bộ cân bằng pH (SET_PH); trả về 0 nếu thành công, -1 nếu lỗi. */
int control_build_set_ph_request(const char *application_id,
                                 const char *token,
                                 double lime_kg,
                                 double ph_min,
                                 char *buffer,
                                 size_t buffer_size,
                                 size_t *out_length)
{
    int written;

    if (!is_hex_string_len(application_id, AUTH_APPLICATION_ID_LENGTH) ||
        !auth_token_is_valid(token) ||
        !is_open_low_range(lime_kg, 0.0, 1000.0) ||
        !is_open_low_range(ph_min, 0.0, 14.0) ||
        buffer == NULL || buffer_size == 0U) {
        errno = EINVAL;
        return -1;
    }

    written = snprintf(buffer, buffer_size, "SET_PH %s %s %.6g %.6g",
                       application_id, token, lime_kg, ph_min);
    return finalize_request_buffer(written, buffer_size, out_length);
}

/* Đóng gói yêu cầu cài đặt lịch cho ăn tự động (SET_FEED); trả về 0 nếu thành công, -1 nếu lỗi. */
int control_build_set_feed_request(const char *application_id,
                                   const char *token,
                                   struct device_time_point feed_time,
                                   double feed_kg,
                                   char *buffer,
                                   size_t buffer_size,
                                   size_t *out_length)
{
    int written;

    if (!is_hex_string_len(application_id, AUTH_APPLICATION_ID_LENGTH) ||
        !auth_token_is_valid(token) ||
        !device_time_point_is_valid(feed_time) ||
        !is_open_low_range(feed_kg, 0.0, 1000.0) ||
        buffer == NULL || buffer_size == 0U) {
        errno = EINVAL;
        return -1;
    }

    written = snprintf(buffer, buffer_size, "SET_FEED %s %s %02u:%02u %.6g",
                       application_id, token,
                       (unsigned int)feed_time.hour,
                       (unsigned int)feed_time.minute, feed_kg);
    return finalize_request_buffer(written, buffer_size, out_length);
}

/* Đóng gói yêu cầu cho ăn trực tiếp ngay (FEED_NOW); trả về 0 nếu thành công, -1 nếu lỗi. */
int control_build_feed_now_request(const char *application_id,
                                   const char *token,
                                   double feed_kg,
                                   char *buffer,
                                   size_t buffer_size,
                                   size_t *out_length)
{
    int written;

    if (!is_hex_string_len(application_id, AUTH_APPLICATION_ID_LENGTH) ||
        !auth_token_is_valid(token) ||
        !is_open_low_range(feed_kg, 0.0, 1000.0) ||
        buffer == NULL || buffer_size == 0U) {
        errno = EINVAL;
        return -1;
    }

    written = snprintf(buffer, buffer_size, "FEED_NOW %s %s %.6g",
                       application_id, token, feed_kg);
    return finalize_request_buffer(written, buffer_size, out_length);
}

/* Đóng gói yêu cầu truy vấn trạng thái thiết bị (GET_STATUS); trả về 0 nếu thành công, -1 nếu lỗi. */
int control_build_get_status_request(const char *application_id,
                                     const char *token,
                                     char *buffer,
                                     size_t buffer_size,
                                     size_t *out_length)
{
    int written;

    if (!is_hex_string_len(application_id, AUTH_APPLICATION_ID_LENGTH) ||
        !auth_token_is_valid(token) ||
        buffer == NULL || buffer_size == 0U) {
        errno = EINVAL;
        return -1;
    }

    written = snprintf(buffer, buffer_size, "GET_STATUS %s %s",
                       application_id, token);
    return finalize_request_buffer(written, buffer_size, out_length);
}

/* Đóng gói yêu cầu lấy nhật ký hoạt động (GET_LOGS); trả về 0 nếu thành công, -1 nếu lỗi. */
int control_build_get_logs_request(const char *application_id,
                                   const char *token,
                                   size_t max_entries,
                                   char *buffer,
                                   size_t buffer_size,
                                   size_t *out_length)
{
    size_t count = (max_entries == 0U) ? CONTROL_DEFAULT_LOG_COUNT : max_entries;
    int written;

    if (!is_hex_string_len(application_id, AUTH_APPLICATION_ID_LENGTH) ||
        !auth_token_is_valid(token) ||
        count > CONTROL_MAX_LOG_COUNT ||
        buffer == NULL || buffer_size == 0U) {
        errno = EINVAL;
        return -1;
    }

    written = snprintf(buffer, buffer_size, "GET_LOGS %s %s %zu",
                       application_id, token, count);
    return finalize_request_buffer(written, buffer_size, out_length);
}

/* Định dạng toàn bộ trạng thái thiết bị thành chuỗi phản hồi OK|STATUS|...; trả về 0 nếu thành công, -1 nếu lỗi. */
static int format_device_status_response(const struct aquacare_device *device,
                                         char *response,
                                         size_t response_size,
                                         size_t *out_length)
{
    char reply[CONTROL_RESPONSE_MAX_LEN];
    int prefix_len;
    int suffix_len = -1;

    if (device == NULL || device_validate(device) < 0) {
        errno = EINVAL;
        return -1;
    }

    prefix_len = snprintf(reply, sizeof(reply),
                          "OK|STATUS|%s|%s|%s|%u|%u|%s|",
                          device_type_to_string(device->type),
                          device->id,
                          device->is_on ? "ON" : "OFF",
                          (unsigned int)device->tcp_port,
                          (unsigned int)device->discovery_port,
                          device->name);
    if (prefix_len < 0 || (size_t)prefix_len >= sizeof(reply)) {
        errno = ENOSPC;
        return -1;
    }

    switch (device->type) {
    case DEVICE_TYPE_ENV_SENSOR:
        suffix_len = snprintf(reply + prefix_len,
                              sizeof(reply) - (size_t)prefix_len,
                              "salinity=%.6g|oxygen=%.6g|ph=%.6g",
                              device->params.env_sensor.salinity_ppt,
                              device->params.env_sensor.oxygen_mg_l,
                              device->params.env_sensor.ph);
        break;

    case DEVICE_TYPE_WATER_PUMP:
        suffix_len = snprintf(reply + prefix_len,
                              sizeof(reply) - (size_t)prefix_len,
                              "flow_v=%.6g|duration_t=%.6g",
                              device->params.water_pump.flow_rate_m3_per_h,
                              device->params.water_pump.duration_hours);
        break;

    case DEVICE_TYPE_AERATOR: {
        char schedules_str[128];

        if (format_schedule_list(device->params.aerator.schedules,
                                 device->params.aerator.schedule_count,
                                 schedules_str, sizeof(schedules_str)) < 0) {
            errno = ENOSPC;
            return -1;
        }
        suffix_len = snprintf(reply + prefix_len,
                              sizeof(reply) - (size_t)prefix_len,
                              "speed_c=%.6g|schedules=%s",
                              device->params.aerator.speed_rpm,
                              schedules_str);
        break;
    }

    case DEVICE_TYPE_PH_BALANCER:
        suffix_len = snprintf(
            reply + prefix_len,
            sizeof(reply) - (size_t)prefix_len,
            "lime_wca=%.6g|ph_min=%.6g|current_ph=%.6g|has_synced_ph=%u|"
            "dosed_low_ph=%u|dosing_count=%llu|last_dosed_kg=%.6g|"
            "last_dosed_ph=%.6g",
            device->params.ph_balancer.lime_kg,
            device->params.ph_balancer.ph_min,
            device->params.ph_balancer.current_ph,
            device->params.ph_balancer.has_synced_ph ? 1U : 0U,
            device->params.ph_balancer.lime_dosed_for_low_ph ? 1U : 0U,
            (unsigned long long)device->params.ph_balancer.dosing_count,
            device->params.ph_balancer.last_dosed_kg,
            device->params.ph_balancer.last_dosed_ph);
        break;

    case DEVICE_TYPE_AUTO_FEEDER: {
        char schedules_str[256];

        if (format_feeder_schedule_list(&device->params.auto_feeder,
                                        schedules_str,
                                        sizeof(schedules_str)) < 0) {
            errno = ENOSPC;
            return -1;
        }
        suffix_len = snprintf(
            reply + prefix_len,
            sizeof(reply) - (size_t)prefix_len,
            "feed_wf=%.6g|schedules=%s|manual_count=%llu|last_manual_wf=%.6g",
            device->params.auto_feeder.feed_kg,
            schedules_str,
            (unsigned long long)device->params.auto_feeder.manual_feed_count,
            device->params.auto_feeder.last_manual_feed_kg);
        break;
    }

    default:
        errno = EINVAL;
        return -1;
    }

    if (suffix_len < 0 ||
        (size_t)suffix_len >= sizeof(reply) - (size_t)prefix_len) {
        errno = ENOSPC;
        return -1;
    }
    return write_response_text(response, response_size, out_length, reply);
}

/* Phân tích phản hồi OK|STATUS thành struct thiết bị (mật khẩu bị ẩn); trả về 0 nếu hợp lệ, -1 nếu lỗi. */
int control_parse_status_response(const char *response,
                                  size_t length,
                                  struct aquacare_device *out_device)
{
    char copy[CONTROL_RESPONSE_MAX_LEN + 1U];
    char *fields[18];
    size_t field_count = 0;
    struct aquacare_device dev;

    if (response == NULL || out_device == NULL ||
        length == 0U || length > CONTROL_RESPONSE_MAX_LEN ||
        memchr(response, '\0', length) != NULL ||
        memchr(response, '\r', length) != NULL ||
        memchr(response, '\n', length) != NULL) {
        errno = EINVAL;
        return -1;
    }

    memcpy(copy, response, length);
    copy[length] = '\0';
    if (split_delimited_tokens(copy, '|', fields, 18U, &field_count) < 0 ||
        field_count < 10U ||
        strcmp(fields[0], "OK") != 0 ||
        strcmp(fields[1], "STATUS") != 0) {
        errno = EINVAL;
        return -1;
    }

    memset(&dev, 0, sizeof(dev));
    if (device_type_from_string(fields[2], &dev.type) < 0 ||
        !device_id_is_valid(fields[3]) ||
        parse_strict_port(fields[5], &dev.tcp_port) < 0 ||
        parse_strict_port(fields[6], &dev.discovery_port) < 0 ||
        !device_name_is_valid(fields[7])) {
        errno = EINVAL;
        return -1;
    }
    if (strcmp(fields[4], "ON") == 0) {
        dev.is_on = true;
    } else if (strcmp(fields[4], "OFF") == 0) {
        dev.is_on = false;
    } else {
        errno = EINVAL;
        return -1;
    }

    memcpy(dev.id, fields[3], strlen(fields[3]) + 1U);
    memcpy(dev.name, fields[7], strlen(fields[7]) + 1U);
    memcpy(dev.password, "REDACTED", 9U);

    switch (dev.type) {
    case DEVICE_TYPE_ENV_SENSOR:
        if (field_count != 11U ||
            parse_key_double(fields[8], "salinity=",
                             &dev.params.env_sensor.salinity_ppt) < 0 ||
            parse_key_double(fields[9], "oxygen=",
                             &dev.params.env_sensor.oxygen_mg_l) < 0 ||
            parse_key_double(fields[10], "ph=",
                             &dev.params.env_sensor.ph) < 0) {
            errno = EINVAL;
            return -1;
        }
        break;

    case DEVICE_TYPE_WATER_PUMP:
        if (field_count != 10U ||
            parse_key_double(fields[8], "flow_v=",
                             &dev.params.water_pump.flow_rate_m3_per_h) < 0 ||
            parse_key_double(fields[9], "duration_t=",
                             &dev.params.water_pump.duration_hours) < 0) {
            errno = EINVAL;
            return -1;
        }
        break;

    case DEVICE_TYPE_AERATOR:
        if (field_count != 10U ||
            parse_key_double(fields[8], "speed_c=",
                             &dev.params.aerator.speed_rpm) < 0 ||
            strncmp(fields[9], "schedules=", 10U) != 0 ||
            device_parse_time_window_list(fields[9] + 10U,
                                          dev.params.aerator.schedules,
                                          DEVICE_MAX_SCHEDULES,
                                          &dev.params.aerator.schedule_count) < 0) {
            errno = EINVAL;
            return -1;
        }
        break;

    case DEVICE_TYPE_PH_BALANCER:
        if ((field_count != 11U && field_count != 16U) ||
            parse_key_double(fields[8], "lime_wca=",
                             &dev.params.ph_balancer.lime_kg) < 0 ||
            parse_key_double(fields[9], "ph_min=",
                             &dev.params.ph_balancer.ph_min) < 0 ||
            parse_key_double(fields[10], "current_ph=",
                             &dev.params.ph_balancer.current_ph) < 0) {
            errno = EINVAL;
            return -1;
        }
        if (field_count == 16U) {
            uint64_t synced_flag = 0U;
            uint64_t dosed_flag = 0U;

            if (strncmp(fields[11], "has_synced_ph=", 14U) != 0 ||
                parse_strict_u64(fields[11] + 14U, &synced_flag) < 0 ||
                synced_flag > 1U ||
                strncmp(fields[12], "dosed_low_ph=", 13U) != 0 ||
                parse_strict_u64(fields[12] + 13U, &dosed_flag) < 0 ||
                dosed_flag > 1U ||
                strncmp(fields[13], "dosing_count=", 13U) != 0 ||
                parse_strict_u64(fields[13] + 13U,
                                 &dev.params.ph_balancer.dosing_count) < 0 ||
                parse_key_double(fields[14], "last_dosed_kg=",
                                 &dev.params.ph_balancer.last_dosed_kg) < 0 ||
                parse_key_double(fields[15], "last_dosed_ph=",
                                 &dev.params.ph_balancer.last_dosed_ph) < 0) {
                errno = EINVAL;
                return -1;
            }
            dev.params.ph_balancer.has_synced_ph = (synced_flag == 1U);
            dev.params.ph_balancer.lime_dosed_for_low_ph = (dosed_flag == 1U);
        }
        break;

    case DEVICE_TYPE_AUTO_FEEDER:
        if (field_count != 12U ||
            parse_key_double(fields[8], "feed_wf=",
                             &dev.params.auto_feeder.feed_kg) < 0 ||
            strncmp(fields[9], "schedules=", 10U) != 0 ||
            parse_feeder_schedule_list(fields[9] + 10U,
                                       &dev.params.auto_feeder) < 0 ||
            strncmp(fields[10], "manual_count=", 13U) != 0 ||
            parse_strict_u64(fields[10] + 13U,
                             &dev.params.auto_feeder.manual_feed_count) < 0 ||
            parse_key_double(fields[11], "last_manual_wf=",
                             &dev.params.auto_feeder.last_manual_feed_kg) < 0) {
            errno = EINVAL;
            return -1;
        }
        break;

    default:
        errno = EINVAL;
        return -1;
    }

    if (device_validate(&dev) < 0) {
        errno = EINVAL;
        return -1;
    }

    *out_device = dev;
    return 0;
}

/* Kiểm tra thông điệp có bắt đầu bằng lệnh điều khiển được hỗ trợ không; trả về 1 nếu đúng, 0 nếu không. */
int control_is_command(const void *message, size_t length)
{
    static const char *const commands[] = {
        "SET_POWER",
        "CHANGE_PASS",
        "SET_PUMP",
        "SET_AERATOR",
        "SET_PH",
        "SET_FEED",
        "FEED_NOW",
        "GET_STATUS",
        "GET_LOGS"
    };
    const unsigned char *bytes = message;

    if (message == NULL || length == 0U) {
        return 0;
    }
    for (size_t i = 0; i < sizeof(commands) / sizeof(commands[0]); ++i) {
        if (matches_command_word(bytes, length, commands[i])) {
            return 1;
        }
    }
    return 0;
}

/* Phân tích cú pháp chuỗi lệnh điều khiển và xác thực tham số vào struct control_request; trả về 0 nếu hợp lệ, -1 nếu lỗi. */
int control_parse_request(const void *message,
                          size_t length,
                          struct control_request *out_req)
{
    char copy[CONTROL_REQUEST_MAX_LEN + 1U];
    char *tokens[7];
    size_t token_count = 0;
    int result = -1;

    if (out_req == NULL) {
        errno = EINVAL;
        return -1;
    }
    control_request_clear(out_req);

    if (message == NULL || length == 0U || length > CONTROL_REQUEST_MAX_LEN ||
        memchr(message, '\0', length) != NULL ||
        memchr(message, '\r', length) != NULL ||
        memchr(message, '\n', length) != NULL ||
        memchr(message, '\t', length) != NULL) {
        errno = EINVAL;
        return -1;
    }

    memcpy(copy, message, length);
    copy[length] = '\0';

    if (split_delimited_tokens(copy, ' ', tokens, 7U, &token_count) < 0 ||
        token_count < 3U) {
        errno = EINVAL;
        goto cleanup;
    }

    if (!is_hex_string_len(tokens[1], AUTH_APPLICATION_ID_LENGTH) ||
        !auth_token_is_valid(tokens[2])) {
        errno = EINVAL;
        goto cleanup;
    }

    if (strcmp(tokens[0], "SET_POWER") == 0) {
        if (token_count != 4U ||
            parse_power_state(tokens[3], &out_req->power_on) < 0) {
            errno = EINVAL;
            goto cleanup;
        }
        out_req->type = CONTROL_CMD_SET_POWER;
        result = 0;
    } else if (strcmp(tokens[0], "CHANGE_PASS") == 0) {
        if (token_count != 5U ||
            !device_password_is_valid(tokens[3]) ||
            !device_password_is_valid(tokens[4])) {
            errno = EINVAL;
            goto cleanup;
        }
        out_req->type = CONTROL_CMD_CHANGE_PASS;
        memcpy(out_req->old_password, tokens[3], strlen(tokens[3]) + 1U);
        memcpy(out_req->new_password, tokens[4], strlen(tokens[4]) + 1U);
        result = 0;
    } else if (strcmp(tokens[0], "SET_PUMP") == 0) {
        if (token_count != 5U ||
            parse_strict_double(tokens[3], &out_req->flow_rate_m3_per_h) < 0 ||
            parse_strict_double(tokens[4], &out_req->duration_hours) < 0 ||
            !is_open_low_range(out_req->flow_rate_m3_per_h, 0.0, 10000.0) ||
            !is_open_low_range(out_req->duration_hours, 0.0, 168.0)) {
            errno = EINVAL;
            goto cleanup;
        }
        out_req->type = CONTROL_CMD_SET_PUMP;
        result = 0;
    } else if (strcmp(tokens[0], "SET_AERATOR") == 0) {
        if (token_count != 5U ||
            parse_strict_double(tokens[3], &out_req->speed_rpm) < 0 ||
            !is_open_low_range(out_req->speed_rpm, 0.0, 10000.0) ||
            device_parse_time_window_list(tokens[4], out_req->schedules,
                                          DEVICE_MAX_SCHEDULES,
                                          &out_req->schedule_count) < 0) {
            errno = EINVAL;
            goto cleanup;
        }
        out_req->type = CONTROL_CMD_SET_AERATOR;
        result = 0;
    } else if (strcmp(tokens[0], "SET_PH") == 0) {
        if ((token_count != 5U && token_count != 6U) ||
            parse_strict_double(tokens[3], &out_req->lime_kg) < 0 ||
            parse_strict_double(tokens[4], &out_req->ph_min) < 0 ||
            !is_open_low_range(out_req->lime_kg, 0.0, 1000.0) ||
            !is_open_low_range(out_req->ph_min, 0.0, 14.0)) {
            errno = EINVAL;
            goto cleanup;
        }
        if (token_count == 6U) {
            if (parse_strict_double(tokens[5], &out_req->current_ph) < 0 ||
                !is_closed_range(out_req->current_ph, 0.0, 14.0)) {
                errno = EINVAL;
                goto cleanup;
            }
            out_req->has_current_ph = true;
        }
        out_req->type = CONTROL_CMD_SET_PH;
        result = 0;
    } else if (strcmp(tokens[0], "SET_FEED") == 0) {
        if (token_count != 5U ||
            device_parse_time_point(tokens[3], &out_req->feed_time) < 0 ||
            parse_strict_double(tokens[4], &out_req->feed_kg) < 0 ||
            !is_open_low_range(out_req->feed_kg, 0.0, 1000.0)) {
            errno = EINVAL;
            goto cleanup;
        }
        out_req->type = CONTROL_CMD_SET_FEED;
        result = 0;
    } else if (strcmp(tokens[0], "FEED_NOW") == 0) {
        if (token_count != 4U ||
            parse_strict_double(tokens[3], &out_req->direct_feed_kg) < 0 ||
            !is_open_low_range(out_req->direct_feed_kg, 0.0, 1000.0)) {
            errno = EINVAL;
            goto cleanup;
        }
        out_req->type = CONTROL_CMD_FEED_NOW;
        result = 0;
    } else if (strcmp(tokens[0], "GET_STATUS") == 0) {
        if (token_count != 3U) {
            errno = EINVAL;
            goto cleanup;
        }
        out_req->type = CONTROL_CMD_GET_STATUS;
        result = 0;
    } else if (strcmp(tokens[0], "GET_LOGS") == 0) {
        uint64_t count_val = CONTROL_DEFAULT_LOG_COUNT;

        if (token_count != 3U && token_count != 4U) {
            errno = EINVAL;
            goto cleanup;
        }
        if (token_count == 4U &&
            (parse_strict_u64(tokens[3], &count_val) < 0 ||
             count_val == 0U || count_val > CONTROL_MAX_LOG_COUNT)) {
            errno = EINVAL;
            goto cleanup;
        }
        out_req->type = CONTROL_CMD_GET_LOGS;
        out_req->log_count = (size_t)count_val;
        result = 0;
    } else {
        errno = EINVAL;
    }

    if (result == 0) {
        memcpy(out_req->application_id, tokens[1],
               AUTH_APPLICATION_ID_LENGTH + 1U);
        memcpy(out_req->token, tokens[2], AUTH_TOKEN_LENGTH + 1U);
    }

cleanup:
    memset(copy, 0, sizeof(copy));
    if (result < 0) {
        control_request_clear(out_req);
    }
    return result;
}

/* Xác thực phiên và thực thi yêu cầu điều khiển lên thiết bị, ghi chuỗi phản hồi; trả về 1 nếu thành công, 0 nếu từ chối nghiệp vụ, -1 nếu lỗi. */
int control_execute_request(struct aquacare_device *device,
                            const struct auth_session *session,
                            const struct control_request *req,
                            char *response,
                            size_t response_size,
                            size_t *out_length)
{
    char reply[CONTROL_RESPONSE_MAX_LEN];

    if (device == NULL || session == NULL || req == NULL ||
        response == NULL || response_size == 0U) {
        errno = EINVAL;
        return -1;
    }

    if (!auth_session_validate(session, req->application_id, req->token)) {
        return write_response_text(response, response_size, out_length,
                                   "ERR|UNAUTHENTICATED");
    }

    switch (req->type) {
    case CONTROL_CMD_SET_POWER:
        if (device_set_power(device, req->power_on) < 0) {
            return write_response_text(response, response_size, out_length,
                                       "ERR|INVALID_ARGUMENT");
        }
        if (write_response_text(response, response_size, out_length,
                                req->power_on ? "OK|POWER|ON" :
                                                "OK|POWER|OFF") < 0) {
            return -1;
        }
        return 1;

    case CONTROL_CMD_CHANGE_PASS: {
        int changed = device_change_password(device,
                                             req->old_password,
                                             req->new_password);
        if (changed == 1) {
            if (write_response_text(response, response_size, out_length,
                                    "OK|PASSWORD_CHANGED") < 0) {
                return -1;
            }
            return 1;
        }
        if (changed == 0) {
            return write_response_text(response, response_size, out_length,
                                       "ERR|WRONG_PASSWORD");
        }
        return write_response_text(response, response_size, out_length,
                                   "ERR|INVALID_PASSWORD");
    }

    case CONTROL_CMD_SET_PUMP:
        if (device->type != DEVICE_TYPE_WATER_PUMP) {
            return write_response_text(response, response_size, out_length,
                                       "ERR|WRONG_DEVICE_TYPE");
        }
        if (device_set_water_pump_params(device,
                                         req->flow_rate_m3_per_h,
                                         req->duration_hours) < 0) {
            return write_response_text(response, response_size, out_length,
                                       "ERR|INVALID_ARGUMENT");
        }
        snprintf(reply, sizeof(reply), "OK|PUMP|%.2f|%.2f",
                 device->params.water_pump.flow_rate_m3_per_h,
                 device->params.water_pump.duration_hours);
        if (write_response_text(response, response_size, out_length, reply) < 0) {
            return -1;
        }
        return 1;

    case CONTROL_CMD_SET_AERATOR: {
        char schedules_str[128];
        int written;

        if (device->type != DEVICE_TYPE_AERATOR) {
            return write_response_text(response, response_size, out_length,
                                       "ERR|WRONG_DEVICE_TYPE");
        }
        if (device_set_aerator_params(device, req->speed_rpm,
                                      req->schedules,
                                      req->schedule_count) < 0) {
            return write_response_text(response, response_size, out_length,
                                       "ERR|INVALID_ARGUMENT");
        }
        if (format_schedule_list(device->params.aerator.schedules,
                                 device->params.aerator.schedule_count,
                                 schedules_str, sizeof(schedules_str)) < 0) {
            errno = ENOSPC;
            return -1;
        }
        written = snprintf(reply, sizeof(reply), "OK|AERATOR|%.2f|%s",
                           device->params.aerator.speed_rpm, schedules_str);
        if (written < 0 || (size_t)written >= sizeof(reply)) {
            errno = ENOSPC;
            return -1;
        }
        if (write_response_text(response, response_size, out_length, reply) < 0) {
            return -1;
        }
        return 1;
    }

    case CONTROL_CMD_SET_PH: {
        double target_current_ph;

        if (device->type != DEVICE_TYPE_PH_BALANCER) {
            return write_response_text(response, response_size, out_length,
                                       "ERR|WRONG_DEVICE_TYPE");
        }
        target_current_ph = req->has_current_ph ?
                                req->current_ph :
                                device->params.ph_balancer.current_ph;
        if (device_set_ph_balancer_params(device, req->lime_kg, req->ph_min,
                                          target_current_ph) < 0) {
            return write_response_text(response, response_size, out_length,
                                       "ERR|INVALID_ARGUMENT");
        }
        if (req->has_current_ph) {
            device->params.ph_balancer.has_synced_ph =
                (req->current_ph > 0.0 && req->current_ph <= 14.0);
        }
        snprintf(reply, sizeof(reply), "OK|PH_BALANCER|%.2f|%.2f",
                 device->params.ph_balancer.lime_kg,
                 device->params.ph_balancer.ph_min);
        if (write_response_text(response, response_size, out_length, reply) < 0) {
            return -1;
        }
        return 1;
    }

    case CONTROL_CMD_SET_FEED: {
        int set_result;
        int written;

        if (device->type != DEVICE_TYPE_AUTO_FEEDER) {
            return write_response_text(response, response_size, out_length,
                                       "ERR|WRONG_DEVICE_TYPE");
        }
        set_result = device_set_auto_feeder_schedule(
            device, req->feed_time, req->feed_kg);
        if (set_result < 0) {
            if (errno == ENOSPC) {
                return write_response_text(response, response_size, out_length,
                                           "ERR|SCHEDULE_FULL");
            }
            return write_response_text(response, response_size, out_length,
                                       "ERR|INVALID_ARGUMENT");
        }
        written = snprintf(reply, sizeof(reply), "OK|FEED|%02u:%02u|%.2f",
                           (unsigned int)req->feed_time.hour,
                           (unsigned int)req->feed_time.minute,
                           req->feed_kg);
        if (written < 0 || (size_t)written >= sizeof(reply)) {
            errno = ENOSPC;
            return -1;
        }
        if (write_response_text(response, response_size, out_length, reply) < 0) {
            return -1;
        }
        return 1;
    }

    case CONTROL_CMD_FEED_NOW: {
        int written;

        if (device->type != DEVICE_TYPE_AUTO_FEEDER) {
            return write_response_text(response, response_size, out_length,
                                       "ERR|WRONG_DEVICE_TYPE");
        }
        if (device_auto_feeder_feed_now(device, req->direct_feed_kg) < 0) {
            return write_response_text(response, response_size, out_length,
                                       "ERR|INVALID_ARGUMENT");
        }
        written = snprintf(reply, sizeof(reply), "OK|FEED_NOW|%.2f",
                           device->params.auto_feeder.last_manual_feed_kg);
        if (written < 0 || (size_t)written >= sizeof(reply)) {
            errno = ENOSPC;
            return -1;
        }
        if (write_response_text(response, response_size, out_length, reply) < 0) {
            return -1;
        }
        return 1;
    }

    case CONTROL_CMD_GET_STATUS:
        if (format_device_status_response(device, response, response_size,
                                          out_length) < 0) {
            return -1;
        }
        return 1;

    case CONTROL_CMD_GET_LOGS:
        return write_response_text(response, response_size, out_length,
                                   "ERR|LOGS_UNAVAILABLE");

    default:
        return write_response_text(response, response_size, out_length,
                                   "ERR|UNSUPPORTED_COMMAND");
    }
}

/* Điều phối xử lý thông điệp điều khiển: kiểm tra xác thực, phân tích lệnh và thực thi; trả về 1 nếu thành công, 0 nếu từ chối nghiệp vụ, -1 nếu lỗi. */
int control_handle_message(struct aquacare_device *device,
                           const struct auth_session *session,
                           const void *message,
                           size_t length,
                           char *response,
                           size_t response_size,
                           size_t *out_length)
{
    struct control_request req;
    int result;

    if (device == NULL || session == NULL || response == NULL ||
        response_size == 0U) {
        errno = EINVAL;
        return -1;
    }

    if (!session->authenticated) {
        return write_response_text(response, response_size, out_length,
                                   "ERR|UNAUTHENTICATED");
    }

    if (!control_is_command(message, length)) {
        return write_response_text(response, response_size, out_length,
                                   "ERR|UNSUPPORTED_COMMAND");
    }

    if (control_parse_request(message, length, &req) < 0) {
        control_request_clear(&req);
        return write_response_text(response, response_size, out_length,
                                   "ERR|INVALID_ARGUMENT");
    }

    result = control_execute_request(device, session, &req,
                                     response, response_size, out_length);
    control_request_clear(&req);
    return result;
}
