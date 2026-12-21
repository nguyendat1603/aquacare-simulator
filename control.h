#ifndef AQUACARE_CONTROL_H
#define AQUACARE_CONTROL_H

#include "auth.h"
#include "device.h"

#include <stdbool.h>
#include <stddef.h>

#define CONTROL_REQUEST_MAX_LEN 512U
#define CONTROL_RESPONSE_MAX_LEN 512U
#define CONTROL_DEFAULT_LOG_COUNT 10U
#define CONTROL_MAX_LOG_COUNT 32U

enum control_command_type {
    CONTROL_CMD_NONE = 0,
    CONTROL_CMD_SET_POWER = 1,
    CONTROL_CMD_CHANGE_PASS = 2,
    CONTROL_CMD_SET_PUMP = 3,
    CONTROL_CMD_SET_AERATOR = 4,
    CONTROL_CMD_SET_PH = 5,
    CONTROL_CMD_SET_FEED = 6,
    CONTROL_CMD_FEED_NOW = 7,
    CONTROL_CMD_GET_STATUS = 8,
    CONTROL_CMD_GET_LOGS = 9
};

struct control_request {
    enum control_command_type type;
    char application_id[AUTH_APPLICATION_ID_LENGTH + 1];
    char token[AUTH_TOKEN_LENGTH + 1];
    bool power_on;
    char old_password[DEVICE_PASSWORD_MAX_LEN];
    char new_password[DEVICE_PASSWORD_MAX_LEN];
    double flow_rate_m3_per_h;
    double duration_hours;
    double speed_rpm;
    struct device_time_window schedules[DEVICE_MAX_SCHEDULES];
    size_t schedule_count;
    double lime_kg;
    double ph_min;
    bool has_current_ph;
    double current_ph;
    struct device_time_point feed_time;
    double feed_kg;
    double direct_feed_kg;
    size_t log_count;
};

void control_request_clear(struct control_request *req);

int control_build_set_power_request(const char *application_id,
                                    const char *token,
                                    bool power_on,
                                    char *buffer,
                                    size_t buffer_size,
                                    size_t *out_length);

int control_build_change_password_request(const char *application_id,
                                          const char *token,
                                          const char *old_password,
                                          const char *new_password,
                                          char *buffer,
                                          size_t buffer_size,
                                          size_t *out_length);

int control_build_set_pump_request(const char *application_id,
                                   const char *token,
                                   double flow_rate_m3_per_h,
                                   double duration_hours,
                                   char *buffer,
                                   size_t buffer_size,
                                   size_t *out_length);

int control_build_set_aerator_request(const char *application_id,
                                      const char *token,
                                      double speed_rpm,
                                      const struct device_time_window *windows,
                                      size_t window_count,
                                      char *buffer,
                                      size_t buffer_size,
                                      size_t *out_length);

int control_build_set_ph_request(const char *application_id,
                                 const char *token,
                                 double lime_kg,
                                 double ph_min,
                                 char *buffer,
                                 size_t buffer_size,
                                 size_t *out_length);

int control_build_set_feed_request(const char *application_id,
                                   const char *token,
                                   struct device_time_point feed_time,
                                   double feed_kg,
                                   char *buffer,
                                   size_t buffer_size,
                                   size_t *out_length);

int control_build_feed_now_request(const char *application_id,
                                   const char *token,
                                   double feed_kg,
                                   char *buffer,
                                   size_t buffer_size,
                                   size_t *out_length);

int control_build_get_status_request(const char *application_id,
                                     const char *token,
                                     char *buffer,
                                     size_t buffer_size,
                                     size_t *out_length);

int control_build_get_logs_request(const char *application_id,
                                   const char *token,
                                   size_t max_entries,
                                   char *buffer,
                                   size_t buffer_size,
                                   size_t *out_length);

int control_parse_status_response(const char *response,
                                  size_t length,
                                  struct aquacare_device *out_device);

int control_is_command(const void *message, size_t length);

int control_parse_request(const void *message,
                          size_t length,
                          struct control_request *out_req);

int control_execute_request(struct aquacare_device *device,
                            const struct auth_session *session,
                            const struct control_request *req,
                            char *response,
                            size_t response_size,
                            size_t *out_length);

int control_handle_message(struct aquacare_device *device,
                           const struct auth_session *session,
                           const void *message,
                           size_t length,
                           char *response,
                           size_t response_size,
                           size_t *out_length);

#endif
