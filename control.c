#define _POSIX_C_SOURCE 200809L
#include "control.h"

#include <ctype.h>
#include <errno.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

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

static int is_open_low_range(double value, double min_exclusive,
                              double max_inclusive)
{
    return isfinite(value) && value > min_exclusive && value <= max_inclusive;
}

static int is_closed_range(double value, double min_val, double max_val)
{
    return isfinite(value) && value >= min_val && value <= max_val;
}

static int parse_strict_u16_port(const char *text, uint16_t *out_port)
{
    char *end = NULL;
    unsigned long value;

    if (text == NULL || text[0] == '\0' || out_port == NULL) {
        return -1;
    }
    for (size_t i = 0; text[i] != '\0'; ++i) {
        if (!isdigit((unsigned char)text[i])) {
            return -1;
        }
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

static int split_pipe_fields(char *text, char **fields, size_t max_fields,
                             size_t *out_count)
{
    size_t count = 0;
    char *cursor = text;

    if (text == NULL || fields == NULL || max_fields == 0U ||
        out_count == NULL) {
        return -1;
    }
    for (;;) {
        char *sep;

        if (count >= max_fields) {
            return -1;
        }
        fields[count++] = cursor;
        sep = strchr(cursor, '|');
        if (sep == NULL) {
            break;
        }
        *sep = '\0';
        cursor = sep + 1;
    }

    *out_count = count;
    return 0;
}

static int format_auto_feeder_schedules(
    const struct auto_feeder_params *feeder,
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
        int written;

        if (!device_time_point_is_valid(feeder->feed_times[i]) ||
            !is_open_low_range(feeder->feed_amounts_kg[i], 0.0, 1000.0)) {
            return -1;
        }
        written = snprintf(buffer + offset, buffer_size - offset,
                           "%s%02u:%02u@%.10g",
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

static int parse_auto_feeder_schedules(
    const char *text,
    struct auto_feeder_params *out_feeder)
{
    const char *cursor = text;
    size_t count = 0;

    if (text == NULL || text[0] == '\0' || out_feeder == NULL) {
        return -1;
    }

    for (;;) {
        const char *comma = strchr(cursor, ',');
        size_t len = (comma != NULL) ? (size_t)(comma - cursor) : strlen(cursor);
        char item[48];
        char *at_sign;
        struct device_time_point time_point;
        double amount_kg = 0.0;

        if (len == 0U || len >= sizeof(item) ||
            count >= DEVICE_MAX_FEED_TIMES) {
            return -1;
        }
        memcpy(item, cursor, len);
        item[len] = '\0';

        at_sign = strchr(item, '@');
        if (at_sign == NULL || (size_t)(at_sign - item) != 5U ||
            at_sign[1] == '\0') {
            return -1;
        }
        *at_sign = '\0';
        if (device_parse_time_point(item, &time_point) < 0 ||
            parse_strict_double(at_sign + 1, &amount_kg) < 0 ||
            !is_open_low_range(amount_kg, 0.0, 1000.0)) {
            return -1;
        }
        for (size_t j = 0; j < count; ++j) {
            if (out_feeder->feed_times[j].hour == time_point.hour &&
                out_feeder->feed_times[j].minute == time_point.minute) {
                return -1;
            }
        }
        out_feeder->feed_times[count] = time_point;
        out_feeder->feed_amounts_kg[count] = amount_kg;
        ++count;

        if (comma == NULL) {
            break;
        }
        cursor = comma + 1;
    }

    out_feeder->feed_time_count = count;
    return 0;
}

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

static int split_space_tokens(char *text, char **tokens, size_t max_tokens,
                              size_t *out_count)
{
    size_t count = 0;
    char *cursor = text;

    if (text == NULL || text[0] == '\0' || text[0] == ' ') {
        return -1;
    }
    for (;;) {
        char *space = strchr(cursor, ' ');

        if (count >= max_tokens) {
            return -1;
        }
        if (space == NULL) {
            if (cursor[0] == '\0') {
                return -1;
            }
            tokens[count++] = cursor;
            break;
        }
        if (space == cursor) {
            return -1;
        }
        *space = '\0';
        tokens[count++] = cursor;
        cursor = space + 1;
    }

    *out_count = count;
    return 0;
}

static int matches_command_word(const unsigned char *bytes, size_t length,
                                const char *cmd)
{
    size_t cmd_len = strlen(cmd);

    if (length < cmd_len || memcmp(bytes, cmd, cmd_len) != 0) {
        return 0;
    }
    return length == cmd_len || bytes[cmd_len] == ' ';
}

void control_request_clear(struct control_request *req)
{
    if (req != NULL) {
        memset(req, 0, sizeof(*req));
    }
}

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

int control_build_get_info_request(const char *application_id,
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

    written = snprintf(buffer, buffer_size, "GET_INFO %s %s",
                       application_id, token);
    return finalize_request_buffer(written, buffer_size, out_length);
}

void control_device_info_clear(struct control_device_info *info)
{
    if (info != NULL) {
        memset(info, 0, sizeof(*info));
    }
}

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
        "GET_INFO"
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

    if (split_space_tokens(copy, tokens, 7U, &token_count) < 0 ||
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
    } else if (strcmp(tokens[0], "GET_INFO") == 0) {
        if (token_count != 3U) {
            errno = EINVAL;
            goto cleanup;
        }
        out_req->type = CONTROL_CMD_GET_INFO;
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

    case CONTROL_CMD_GET_INFO: {
        char specific[320];
        int spec_written = -1;
        int written;

        if (device_validate(device) < 0) {
            return write_response_text(response, response_size, out_length,
                                       "ERR|INVALID_ARGUMENT");
        }

        switch (device->type) {
        case DEVICE_TYPE_ENV_SENSOR:
            spec_written = snprintf(
                specific, sizeof(specific), "%.10g|%.10g|%.10g",
                device->params.env_sensor.salinity_ppt,
                device->params.env_sensor.oxygen_mg_l,
                device->params.env_sensor.ph);
            break;

        case DEVICE_TYPE_WATER_PUMP:
            spec_written = snprintf(
                specific, sizeof(specific), "%.10g|%.10g",
                device->params.water_pump.flow_rate_m3_per_h,
                device->params.water_pump.duration_hours);
            break;

        case DEVICE_TYPE_AERATOR: {
            char schedules_str[128];

            if (format_schedule_list(device->params.aerator.schedules,
                                     device->params.aerator.schedule_count,
                                     schedules_str,
                                     sizeof(schedules_str)) < 0) {
                errno = ENOSPC;
                return -1;
            }
            spec_written = snprintf(
                specific, sizeof(specific), "%.10g|%s",
                device->params.aerator.speed_rpm, schedules_str);
            break;
        }

        case DEVICE_TYPE_PH_BALANCER:
            spec_written = snprintf(
                specific, sizeof(specific), "%.10g|%.10g|%.10g",
                device->params.ph_balancer.lime_kg,
                device->params.ph_balancer.ph_min,
                device->params.ph_balancer.current_ph);
            break;

        case DEVICE_TYPE_AUTO_FEEDER: {
            char feed_schedules_str[256];

            if (format_auto_feeder_schedules(
                    &device->params.auto_feeder,
                    feed_schedules_str,
                    sizeof(feed_schedules_str)) < 0) {
                errno = ENOSPC;
                return -1;
            }
            spec_written = snprintf(
                specific, sizeof(specific), "%.10g|%s|%llu|%.10g",
                device->params.auto_feeder.feed_kg,
                feed_schedules_str,
                (unsigned long long)
                    device->params.auto_feeder.manual_feed_count,
                device->params.auto_feeder.last_manual_feed_kg);
            break;
        }

        default:
            return write_response_text(response, response_size, out_length,
                                       "ERR|INVALID_ARGUMENT");
        }

        if (spec_written < 0 || (size_t)spec_written >= sizeof(specific)) {
            errno = ENOSPC;
            return -1;
        }

        written = snprintf(
            reply, sizeof(reply),
            "OK|INFO|%s|%s|%s|%s|%u|%u|%s",
            device_type_to_string(device->type),
            device->id,
            device->name,
            device->is_on ? "ON" : "OFF",
            (unsigned int)device->tcp_port,
            (unsigned int)device->discovery_port,
            specific);
        if (written < 0 || (size_t)written >= sizeof(reply)) {
            errno = ENOSPC;
            return -1;
        }
        if (write_response_text(response, response_size, out_length, reply) < 0) {
            return -1;
        }
        return 1;
    }

    default:
        return write_response_text(response, response_size, out_length,
                                   "ERR|UNSUPPORTED_COMMAND");
    }
}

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

int control_parse_info_response(const void *message,
                                size_t length,
                                struct control_device_info *out_info)
{
    char copy[CONTROL_RESPONSE_MAX_LEN + 1U];
    char *fields[14];
    size_t field_count = 0;
    struct control_device_info parsed;

    if (out_info == NULL) {
        errno = EINVAL;
        return -1;
    }
    control_device_info_clear(out_info);

    if (message == NULL || length == 0U ||
        length > CONTROL_RESPONSE_MAX_LEN ||
        memchr(message, '\0', length) != NULL ||
        memchr(message, '\r', length) != NULL ||
        memchr(message, '\n', length) != NULL) {
        errno = EINVAL;
        return -1;
    }

    memcpy(copy, message, length);
    copy[length] = '\0';

    if (split_pipe_fields(copy, fields, 14U, &field_count) < 0 ||
        field_count < 10U ||
        strcmp(fields[0], "OK") != 0 ||
        strcmp(fields[1], "INFO") != 0) {
        errno = EINVAL;
        return -1;
    }

    control_device_info_clear(&parsed);
    if (device_type_from_string(fields[2], &parsed.type) < 0 ||
        !device_id_is_valid(fields[3]) ||
        !device_name_is_valid(fields[4]) ||
        parse_power_state(fields[5], &parsed.is_on) < 0 ||
        parse_strict_u16_port(fields[6], &parsed.tcp_port) < 0 ||
        parse_strict_u16_port(fields[7], &parsed.discovery_port) < 0) {
        errno = EINVAL;
        return -1;
    }

    memcpy(parsed.id, fields[3], strlen(fields[3]) + 1U);
    memcpy(parsed.name, fields[4], strlen(fields[4]) + 1U);

    switch (parsed.type) {
    case DEVICE_TYPE_ENV_SENSOR:
        if (field_count != 11U ||
            parse_strict_double(fields[8],
                                &parsed.params.env_sensor.salinity_ppt) < 0 ||
            parse_strict_double(fields[9],
                                &parsed.params.env_sensor.oxygen_mg_l) < 0 ||
            parse_strict_double(fields[10],
                                &parsed.params.env_sensor.ph) < 0) {
            errno = EINVAL;
            return -1;
        }
        break;

    case DEVICE_TYPE_WATER_PUMP:
        if (field_count != 10U ||
            parse_strict_double(
                fields[8], &parsed.params.water_pump.flow_rate_m3_per_h) < 0 ||
            parse_strict_double(
                fields[9], &parsed.params.water_pump.duration_hours) < 0) {
            errno = EINVAL;
            return -1;
        }
        break;

    case DEVICE_TYPE_AERATOR:
        if (field_count != 10U ||
            parse_strict_double(fields[8],
                                &parsed.params.aerator.speed_rpm) < 0 ||
            device_parse_time_window_list(
                fields[9], parsed.params.aerator.schedules,
                DEVICE_MAX_SCHEDULES,
                &parsed.params.aerator.schedule_count) < 0) {
            errno = EINVAL;
            return -1;
        }
        break;

    case DEVICE_TYPE_PH_BALANCER:
        if (field_count != 11U ||
            parse_strict_double(fields[8],
                                &parsed.params.ph_balancer.lime_kg) < 0 ||
            parse_strict_double(fields[9],
                                &parsed.params.ph_balancer.ph_min) < 0 ||
            parse_strict_double(fields[10],
                                &parsed.params.ph_balancer.current_ph) < 0) {
            errno = EINVAL;
            return -1;
        }
        break;

    case DEVICE_TYPE_AUTO_FEEDER:
        if (field_count != 12U ||
            parse_strict_double(fields[8],
                                &parsed.params.auto_feeder.feed_kg) < 0 ||
            parse_auto_feeder_schedules(
                fields[9], &parsed.params.auto_feeder) < 0 ||
            parse_strict_u64(
                fields[10], &parsed.params.auto_feeder.manual_feed_count) < 0 ||
            parse_strict_double(
                fields[11],
                &parsed.params.auto_feeder.last_manual_feed_kg) < 0) {
            errno = EINVAL;
            return -1;
        }
        break;

    default:
        errno = EINVAL;
        return -1;
    }

    if (device_validate_params(parsed.type, &parsed.params) < 0) {
        errno = EINVAL;
        return -1;
    }

    *out_info = parsed;
    return 0;
}

int control_format_device_info(const struct control_device_info *info,
                               char *buffer,
                               size_t buffer_size)
{
    if (info == NULL) {
        errno = EINVAL;
        return -1;
    }

    return device_format_info_fields(info->type,
                                     info->id,
                                     info->name,
                                     info->is_on,
                                     info->tcp_port,
                                     info->discovery_port,
                                     &info->params,
                                     buffer,
                                     buffer_size);
}
