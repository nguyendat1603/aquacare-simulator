#define _POSIX_C_SOURCE 200809L
#include "auth.h"
#include "control.h"
#include "device.h"
#include "tcp_stream.h"

#include <errno.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

/* Kiểm thử các hàm bật/tắt nguồn và đổi mật khẩu cơ bản của thiết bị. */
static int test_device_power_and_password_helpers(void)
{
    struct aquacare_device pump;

    if (device_init_default(&pump, DEVICE_TYPE_WATER_PUMP, "PMP-CTRL-01",
                            "initPass1", 9002U) < 0) {
        fprintf(stderr, "device_init_default failed\n");
        return -1;
    }

    if (pump.is_on ||
        device_set_power(&pump, true) < 0 || !pump.is_on ||
        device_set_power(&pump, false) < 0 || pump.is_on ||
        device_set_power(NULL, true) == 0) {
        fprintf(stderr, "device_set_power check failed\n");
        return -1;
    }

    if (device_change_password(&pump, "wrongPass", "newPass2") != 0 ||
        strcmp(pump.password, "initPass1") != 0 ||
        device_change_password(&pump, "initPass1", "") >= 0 ||
        device_change_password(&pump, "initPass1", "bad pass") >= 0 ||
        device_change_password(&pump, "initPass1", "bad|pass") >= 0 ||
        device_change_password(NULL, "initPass1", "newPass2") >= 0 ||
        device_change_password(&pump, "initPass1", "newPass2") != 1 ||
        strcmp(pump.password, "newPass2") != 0 ||
        device_validate(&pump) < 0) {
        fprintf(stderr, "device_change_password check failed\n");
        return -1;
    }

    return 0;
}

/* Kiểm thử mã hóa, giải mã và từ chối dữ liệu lỗi của các lệnh điều khiển cơ bản. */
static int test_control_codec(void)
{
    char app_id[AUTH_APPLICATION_ID_LENGTH + 1];
    struct auth_session session = { 0 };
    char req_buf[CONTROL_REQUEST_MAX_LEN + 1];
    size_t req_len = 0;
    struct control_request parsed;
    char small_buf[16];
    char bad_buf[CONTROL_REQUEST_MAX_LEN + 32];

    if (auth_application_id_generate(app_id) < 0 ||
        auth_session_authenticate(&session, app_id, "secret1", "secret1") != 1) {
        fprintf(stderr, "Failed setting up auth session\n");
        return -1;
    }

    if (control_build_set_power_request(app_id, session.token, true,
                                        req_buf, sizeof(req_buf), &req_len) < 0 ||
        !control_is_command(req_buf, req_len) ||
        control_parse_request(req_buf, req_len, &parsed) < 0 ||
        parsed.type != CONTROL_CMD_SET_POWER ||
        parsed.power_on != true ||
        strcmp(parsed.application_id, app_id) != 0 ||
        strcmp(parsed.token, session.token) != 0) {
        fprintf(stderr, "SET_POWER ON codec failed\n");
        return -1;
    }

    if (control_build_set_power_request(app_id, session.token, false,
                                        req_buf, sizeof(req_buf), &req_len) < 0 ||
        control_parse_request(req_buf, req_len, &parsed) < 0 ||
        parsed.type != CONTROL_CMD_SET_POWER ||
        parsed.power_on != false) {
        fprintf(stderr, "SET_POWER OFF codec failed\n");
        return -1;
    }

    /* Accept lowercase and 1/0 power arguments */
    int n = snprintf(req_buf, sizeof(req_buf), "SET_POWER %s %s 1",
                     app_id, session.token);
    if (n <= 0 || control_parse_request(req_buf, (size_t)n, &parsed) < 0 ||
        !parsed.power_on) {
        fprintf(stderr, "SET_POWER 1 parse failed\n");
        return -1;
    }

    if (control_build_change_password_request(app_id, session.token,
                                              "secret1", "betterPass#9",
                                              req_buf, sizeof(req_buf),
                                              &req_len) < 0 ||
        !control_is_command(req_buf, req_len) ||
        control_parse_request(req_buf, req_len, &parsed) < 0 ||
        parsed.type != CONTROL_CMD_CHANGE_PASS ||
        strcmp(parsed.old_password, "secret1") != 0 ||
        strcmp(parsed.new_password, "betterPass#9") != 0) {
        fprintf(stderr, "CHANGE_PASS codec failed\n");
        return -1;
    }

    /* Negative codec checks */
    if (control_build_set_power_request("short", session.token, true,
                                        req_buf, sizeof(req_buf), &req_len) == 0 ||
        control_build_set_power_request(app_id, "badtoken", true,
                                        req_buf, sizeof(req_buf), &req_len) == 0 ||
        control_build_set_power_request(app_id, session.token, true,
                                        small_buf, sizeof(small_buf), &req_len) == 0 ||
        control_build_change_password_request(app_id, session.token,
                                              "secret1", "bad pass",
                                              req_buf, sizeof(req_buf), &req_len) == 0 ||
        control_is_command("SET_POWERX", 10U) ||
        control_is_command("PING", 4U)) {
        fprintf(stderr, "Negative builder or prefix check failed\n");
        return -1;
    }

    memset(bad_buf, 'A', sizeof(bad_buf));
    if (control_parse_request(bad_buf, sizeof(bad_buf), &parsed) == 0 ||
        control_parse_request("", 0U, &parsed) == 0) {
        fprintf(stderr, "Oversized/empty command accepted\n");
        return -1;
    }

    n = snprintf(req_buf, sizeof(req_buf), "SET_POWER %s %s MAYBE",
                 app_id, session.token);
    if (n <= 0 || control_parse_request(req_buf, (size_t)n, &parsed) == 0) {
        fprintf(stderr, "Invalid SET_POWER arg accepted\n");
        return -1;
    }

    n = snprintf(req_buf, sizeof(req_buf), "SET_POWER %s %s ON ",
                 app_id, session.token);
    if (n <= 0 || control_parse_request(req_buf, (size_t)n, &parsed) == 0) {
        fprintf(stderr, "Trailing space command accepted\n");
        return -1;
    }

    n = snprintf(req_buf, sizeof(req_buf), "CHANGE_PASS %s %s oldPass",
                 app_id, session.token);
    if (n <= 0 || control_parse_request(req_buf, (size_t)n, &parsed) == 0) {
        fprintf(stderr, "Truncated CHANGE_PASS accepted\n");
        return -1;
    }

    n = snprintf(req_buf, sizeof(req_buf), "SET_POWER %s %s ON",
                 app_id, session.token);
    req_buf[5] = '\0';
    if (control_parse_request(req_buf, (size_t)n, &parsed) == 0) {
        fprintf(stderr, "Embedded NUL command accepted\n");
        return -1;
    }

    control_request_clear(&parsed);
    auth_session_revoke(&session);
    return 0;
}

/* Kiểm thử luồng điều khiển có xác thực: chặn phiên lạ/chưa đăng nhập, bật/tắt nguồn và đổi mật khẩu. */
static int test_authenticated_execution_flow(void)
{
    struct aquacare_device device;
    struct auth_session session = { 0 };
    struct auth_session second_session = { 0 };
    char app_id[AUTH_APPLICATION_ID_LENGTH + 1];
    char foreign_app_id[AUTH_APPLICATION_ID_LENGTH + 1];
    char req_buf[CONTROL_REQUEST_MAX_LEN + 1];
    size_t req_len = 0;
    char reply[CONTROL_RESPONSE_MAX_LEN];
    size_t reply_len = 0;

    if (device_init_default(&device, DEVICE_TYPE_AERATOR, "AER-TEST-01",
                            "passBefore9", 9003U) < 0 ||
        auth_application_id_generate(app_id) < 0 ||
        auth_application_id_generate(foreign_app_id) < 0) {
        return -1;
    }

    /* Reject before authentication */
    if (control_build_set_power_request(app_id,
            "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
            true, req_buf, sizeof(req_buf), &req_len) < 0 ||
        control_handle_message(&device, &session, req_buf, req_len,
                               reply, sizeof(reply), &reply_len) != 0 ||
        strcmp(reply, "ERR|UNAUTHENTICATED") != 0 ||
        device.is_on) {
        fprintf(stderr, "Unauthenticated SET_POWER was not rejected\n");
        return -1;
    }

    if (auth_session_authenticate(&session, app_id, "passBefore9",
                                  device.password) != 1) {
        fprintf(stderr, "Authentication failed\n");
        return -1;
    }

    /* Foreign app ID or wrong token must be rejected */
    if (control_build_set_power_request(foreign_app_id, session.token, true,
                                        req_buf, sizeof(req_buf), &req_len) < 0 ||
        control_handle_message(&device, &session, req_buf, req_len,
                               reply, sizeof(reply), &reply_len) != 0 ||
        strcmp(reply, "ERR|UNAUTHENTICATED") != 0 ||
        device.is_on) {
        fprintf(stderr, "Foreign app_id was not rejected\n");
        return -1;
    }

    /* Toggle power ON then OFF */
    if (control_build_set_power_request(app_id, session.token, true,
                                        req_buf, sizeof(req_buf), &req_len) < 0 ||
        control_handle_message(&device, &session, req_buf, req_len,
                               reply, sizeof(reply), &reply_len) != 1 ||
        strcmp(reply, "OK|POWER|ON") != 0 || !device.is_on) {
        fprintf(stderr, "Authenticated SET_POWER ON failed\n");
        return -1;
    }
    if (control_build_set_power_request(app_id, session.token, false,
                                        req_buf, sizeof(req_buf), &req_len) < 0 ||
        control_handle_message(&device, &session, req_buf, req_len,
                               reply, sizeof(reply), &reply_len) != 1 ||
        strcmp(reply, "OK|POWER|OFF") != 0 || device.is_on) {
        fprintf(stderr, "Authenticated SET_POWER OFF failed\n");
        return -1;
    }

    /* Wrong current password */
    if (control_build_change_password_request(app_id, session.token,
                                              "wrongOld1", "passAfter9",
                                              req_buf, sizeof(req_buf), &req_len) < 0 ||
        control_handle_message(&device, &session, req_buf, req_len,
                               reply, sizeof(reply), &reply_len) != 0 ||
        strcmp(reply, "ERR|WRONG_PASSWORD") != 0 ||
        strcmp(device.password, "passBefore9") != 0) {
        fprintf(stderr, "Wrong old password did not return ERR|WRONG_PASSWORD\n");
        return -1;
    }

    /* Valid password change */
    if (control_build_change_password_request(app_id, session.token,
                                              "passBefore9", "passAfter9",
                                              req_buf, sizeof(req_buf), &req_len) < 0 ||
        control_handle_message(&device, &session, req_buf, req_len,
                               reply, sizeof(reply), &reply_len) != 1 ||
        strcmp(reply, "OK|PASSWORD_CHANGED") != 0 ||
        strcmp(device.password, "passAfter9") != 0) {
        fprintf(stderr, "Valid password change failed\n");
        return -1;
    }

    /* New session must authenticate with new password and fail with old password */
    if (auth_session_authenticate(&second_session, foreign_app_id,
                                  "passBefore9", device.password) != 0 ||
        auth_session_authenticate(&second_session, foreign_app_id,
                                  "passAfter9", device.password) != 1) {
        fprintf(stderr, "Re-auth after password change failed\n");
        return -1;
    }

    /* Revoked session rejected */
    auth_session_revoke(&session);
    if (control_build_set_power_request(app_id,
            "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
            true, req_buf, sizeof(req_buf), &req_len) < 0 ||
        control_handle_message(&device, &session, req_buf, req_len,
                               reply, sizeof(reply), &reply_len) != 0 ||
        strcmp(reply, "ERR|UNAUTHENTICATED") != 0) {
        fprintf(stderr, "Revoked session was not rejected\n");
        return -1;
    }

    auth_session_revoke(&second_session);
    return 0;
}

/* Kiểm thử gửi nhận lệnh SET_POWER và phản hồi đóng khung TCP qua socketpair. */
static int test_stream_framing_integration(void)
{
    int sockets[2];
    struct aquacare_device feeder;
    struct auth_session session = { 0 };
    char app_id[AUTH_APPLICATION_ID_LENGTH + 1];
    char req_buf[CONTROL_REQUEST_MAX_LEN + 1];
    size_t req_len = 0;
    void *received = NULL;
    uint32_t received_len = 0;
    char reply[CONTROL_RESPONSE_MAX_LEN];
    size_t reply_len = 0;
    int result = -1;

    if (device_init_default(&feeder, DEVICE_TYPE_AUTO_FEEDER, "FDR-SOCK-01",
                            "feederPw1", 9005U) < 0 ||
        auth_application_id_generate(app_id) < 0 ||
        auth_session_authenticate(&session, app_id, "feederPw1",
                                  feeder.password) != 1) {
        return -1;
    }

    if (socketpair(AF_UNIX, SOCK_STREAM, 0, sockets) < 0) {
        perror("socketpair");
        return -1;
    }

    if (control_build_set_power_request(app_id, session.token, true,
                                        req_buf, sizeof(req_buf), &req_len) < 0 ||
        tcp_send_message(sockets[0], req_buf, (uint32_t)req_len) < 0 ||
        tcp_receive_message(sockets[1], &received, &received_len) != 1 ||
        control_handle_message(&feeder, &session, received, received_len,
                               reply, sizeof(reply), &reply_len) != 1 ||
        strcmp(reply, "OK|POWER|ON") != 0 ||
        tcp_send_message(sockets[1], reply, (uint32_t)reply_len) < 0) {
        goto cleanup;
    }
    free(received);
    received = NULL;

    if (tcp_receive_message(sockets[0], &received, &received_len) != 1 ||
        received_len != strlen("OK|POWER|ON") ||
        memcmp(received, "OK|POWER|ON", received_len) != 0) {
        goto cleanup;
    }

    result = 0;

cleanup:
    free(received);
    auth_session_revoke(&session);
    close(sockets[0]);
    close(sockets[1]);
    return result;
}

/* So sánh hai số thực double với sai số cho phép 1e-6. */
static int doubles_close(double a, double b)
{
    return fabs(a - b) < 1e-6;
}

/* Kiểm thử lệnh cấu hình thông số cho máy bơm, máy sục khí và bộ cân bằng pH. */
static int test_parameter_setup_commands(void)
{
    struct aquacare_device pump;
    struct aquacare_device aerator;
    struct aquacare_device ph_balancer;
    struct auth_session pump_session = { 0 };
    struct auth_session aerator_session = { 0 };
    struct auth_session ph_session = { 0 };
    char app_id[AUTH_APPLICATION_ID_LENGTH + 1];
    char req_buf[CONTROL_REQUEST_MAX_LEN + 1];
    size_t req_len = 0;
    char reply[CONTROL_RESPONSE_MAX_LEN];
    size_t reply_len = 0;
    struct control_request parsed;
    struct device_time_window windows[DEVICE_MAX_SCHEDULES];
    size_t window_count = 0;
    double nan_val = NAN;
    double inf_val = INFINITY;

    if (device_parse_time_window_list("05:00-07:30,17:30-19:30", windows,
                                      DEVICE_MAX_SCHEDULES, &window_count) < 0 ||
        window_count != 2U ||
        windows[0].start.hour != 5U || windows[0].end.minute != 30U ||
        windows[1].start.hour != 17U || windows[1].end.minute != 30U ||
        device_parse_time_window_list("", windows, DEVICE_MAX_SCHEDULES, &window_count) == 0 ||
        device_parse_time_window_list("05:00-07:30,", windows, DEVICE_MAX_SCHEDULES, &window_count) == 0 ||
        device_parse_time_window_list("05:00-07:30,,08:00-09:00", windows, DEVICE_MAX_SCHEDULES, &window_count) == 0 ||
        device_parse_time_window_list("05:00-07:30,08:00-09:00", windows, 1U, &window_count) == 0 ||
        device_parse_time_window_list("18:00-16:00", windows, DEVICE_MAX_SCHEDULES, &window_count) == 0) {
        fprintf(stderr, "device_parse_time_window_list test failed\n");
        return -1;
    }

    if (device_init_default(&pump, DEVICE_TYPE_WATER_PUMP, "PMP-SET-01",
                            "pumpPw1", 9011U) < 0 ||
        device_init_default(&aerator, DEVICE_TYPE_AERATOR, "AER-SET-01",
                            "aerPw1", 9012U) < 0 ||
        device_init_default(&ph_balancer, DEVICE_TYPE_PH_BALANCER, "PHB-SET-01",
                            "phPw1", 9013U) < 0 ||
        auth_application_id_generate(app_id) < 0 ||
        auth_session_authenticate(&pump_session, app_id, "pumpPw1",
                                  pump.password) != 1 ||
        auth_session_authenticate(&aerator_session, app_id, "aerPw1",
                                  aerator.password) != 1 ||
        auth_session_authenticate(&ph_session, app_id, "phPw1",
                                  ph_balancer.password) != 1) {
        fprintf(stderr, "Failed initializing devices/sessions for param tests\n");
        return -1;
    }

    /* 1. WATER_PUMP: build, parse, execute, reject invalid & wrong type */
    if (control_build_set_pump_request(app_id, pump_session.token,
                                       18.5, 2.5,
                                       req_buf, sizeof(req_buf), &req_len) < 0 ||
        !control_is_command(req_buf, req_len) ||
        control_parse_request(req_buf, req_len, &parsed) < 0 ||
        parsed.type != CONTROL_CMD_SET_PUMP ||
        !doubles_close(parsed.flow_rate_m3_per_h, 18.5) ||
        !doubles_close(parsed.duration_hours, 2.5) ||
        control_handle_message(&pump, &pump_session, req_buf, req_len,
                               reply, sizeof(reply), &reply_len) != 1 ||
        strcmp(reply, "OK|PUMP|18.50|2.50") != 0 ||
        !doubles_close(pump.params.water_pump.flow_rate_m3_per_h, 18.5) ||
        !doubles_close(pump.params.water_pump.duration_hours, 2.5)) {
        fprintf(stderr, "SET_PUMP valid flow failed\n");
        return -1;
    }
    if (control_build_set_pump_request(app_id, aerator_session.token,
                                       12.0, 1.0,
                                       req_buf, sizeof(req_buf), &req_len) < 0 ||
        control_handle_message(&aerator, &aerator_session, req_buf, req_len,
                               reply, sizeof(reply), &reply_len) != 0 ||
        strcmp(reply, "ERR|WRONG_DEVICE_TYPE") != 0) {
        fprintf(stderr, "SET_PUMP on AERATOR was not rejected\n");
        return -1;
    }
    if (control_build_set_pump_request(app_id, pump_session.token, 0.0, 1.0,
                                       req_buf, sizeof(req_buf), &req_len) == 0 ||
        control_build_set_pump_request(app_id, pump_session.token, 10001.0, 1.0,
                                       req_buf, sizeof(req_buf), &req_len) == 0 ||
        control_build_set_pump_request(app_id, pump_session.token, 10.0, 169.0,
                                       req_buf, sizeof(req_buf), &req_len) == 0 ||
        control_build_set_pump_request(app_id, pump_session.token, nan_val, 1.0,
                                       req_buf, sizeof(req_buf), &req_len) == 0) {
        fprintf(stderr, "Invalid SET_PUMP builder params accepted\n");
        return -1;
    }

    int n = snprintf(req_buf, sizeof(req_buf), "SET_PUMP %s %s 12.5x 2",
                     app_id, pump_session.token);
    if (n <= 0 || control_handle_message(&pump, &pump_session, req_buf, (size_t)n,
                                         reply, sizeof(reply), &reply_len) != 0 ||
        strcmp(reply, "ERR|INVALID_ARGUMENT") != 0) {
        fprintf(stderr, "Malformed SET_PUMP number was not rejected\n");
        return -1;
    }

    /* 2. AERATOR: build, parse, execute, reject invalid & wrong type */
    if (control_build_set_aerator_request(app_id, aerator_session.token,
                                          160.0, windows, window_count,
                                          req_buf, sizeof(req_buf), &req_len) < 0 ||
        !control_is_command(req_buf, req_len) ||
        control_parse_request(req_buf, req_len, &parsed) < 0 ||
        parsed.type != CONTROL_CMD_SET_AERATOR ||
        !doubles_close(parsed.speed_rpm, 160.0) ||
        parsed.schedule_count != 2U ||
        control_handle_message(&aerator, &aerator_session, req_buf, req_len,
                               reply, sizeof(reply), &reply_len) != 1 ||
        strcmp(reply, "OK|AERATOR|160.00|05:00-07:30,17:30-19:30") != 0 ||
        !doubles_close(aerator.params.aerator.speed_rpm, 160.0) ||
        aerator.params.aerator.schedule_count != 2U) {
        fprintf(stderr, "SET_AERATOR valid flow failed\n");
        return -1;
    }
    if (control_build_set_aerator_request(app_id, pump_session.token,
                                          160.0, windows, window_count,
                                          req_buf, sizeof(req_buf), &req_len) < 0 ||
        control_handle_message(&pump, &pump_session, req_buf, req_len,
                               reply, sizeof(reply), &reply_len) != 0 ||
        strcmp(reply, "ERR|WRONG_DEVICE_TYPE") != 0) {
        fprintf(stderr, "SET_AERATOR on WATER_PUMP was not rejected\n");
        return -1;
    }
    struct device_time_window bad_win = { { 20U, 0U }, { 19U, 0U } };
    if (control_build_set_aerator_request(app_id, aerator_session.token,
                                          0.0, windows, window_count,
                                          req_buf, sizeof(req_buf), &req_len) == 0 ||
        control_build_set_aerator_request(app_id, aerator_session.token,
                                          120.0, NULL, 1U,
                                          req_buf, sizeof(req_buf), &req_len) == 0 ||
        control_build_set_aerator_request(app_id, aerator_session.token,
                                          120.0, &bad_win, 1U,
                                          req_buf, sizeof(req_buf), &req_len) == 0) {
        fprintf(stderr, "Invalid SET_AERATOR builder params accepted\n");
        return -1;
    }

    /* 3. PH_BALANCER: build, parse (5 & 6 tokens), execute, reject invalid & wrong type */
    if (control_build_set_ph_request(app_id, ph_session.token,
                                     3.5, 7.2,
                                     req_buf, sizeof(req_buf), &req_len) < 0 ||
        !control_is_command(req_buf, req_len) ||
        control_parse_request(req_buf, req_len, &parsed) < 0 ||
        parsed.type != CONTROL_CMD_SET_PH ||
        parsed.has_current_ph != false ||
        !doubles_close(parsed.lime_kg, 3.5) ||
        !doubles_close(parsed.ph_min, 7.2) ||
        control_handle_message(&ph_balancer, &ph_session, req_buf, req_len,
                               reply, sizeof(reply), &reply_len) != 1 ||
        strcmp(reply, "OK|PH_BALANCER|3.50|7.20") != 0 ||
        !doubles_close(ph_balancer.params.ph_balancer.lime_kg, 3.5) ||
        !doubles_close(ph_balancer.params.ph_balancer.ph_min, 7.2) ||
        !doubles_close(ph_balancer.params.ph_balancer.current_ph, 7.5)) {
        fprintf(stderr, "SET_PH 5-token flow failed\n");
        return -1;
    }

    n = snprintf(req_buf, sizeof(req_buf), "SET_PH %s %s 4.25 6.9 6.7",
                 app_id, ph_session.token);
    if (n <= 0 ||
        control_handle_message(&ph_balancer, &ph_session, req_buf, (size_t)n,
                               reply, sizeof(reply), &reply_len) != 1 ||
        strcmp(reply, "OK|PH_BALANCER|4.25|6.90") != 0 ||
        !doubles_close(ph_balancer.params.ph_balancer.lime_kg, 4.25) ||
        !doubles_close(ph_balancer.params.ph_balancer.ph_min, 6.9) ||
        !doubles_close(ph_balancer.params.ph_balancer.current_ph, 6.7)) {
        fprintf(stderr, "SET_PH 6-token flow failed\n");
        return -1;
    }

    if (control_build_set_ph_request(app_id, pump_session.token,
                                     2.5, 7.0,
                                     req_buf, sizeof(req_buf), &req_len) < 0 ||
        control_handle_message(&pump, &pump_session, req_buf, req_len,
                               reply, sizeof(reply), &reply_len) != 0 ||
        strcmp(reply, "ERR|WRONG_DEVICE_TYPE") != 0) {
        fprintf(stderr, "SET_PH on WATER_PUMP was not rejected\n");
        return -1;
    }
    if (control_build_set_ph_request(app_id, ph_session.token, 0.0, 7.0,
                                     req_buf, sizeof(req_buf), &req_len) == 0 ||
        control_build_set_ph_request(app_id, ph_session.token, 1001.0, 7.0,
                                     req_buf, sizeof(req_buf), &req_len) == 0 ||
        control_build_set_ph_request(app_id, ph_session.token, 2.0, 14.5,
                                     req_buf, sizeof(req_buf), &req_len) == 0 ||
        control_build_set_ph_request(app_id, ph_session.token, inf_val, 7.0,
                                     req_buf, sizeof(req_buf), &req_len) == 0) {
        fprintf(stderr, "Invalid SET_PH builder params accepted\n");
        return -1;
    }

    n = snprintf(req_buf, sizeof(req_buf), "SET_PH %s %s 2.5 7.0 15.0",
                 app_id, ph_session.token);
    if (n <= 0 ||
        control_handle_message(&ph_balancer, &ph_session, req_buf, (size_t)n,
                               reply, sizeof(reply), &reply_len) != 0 ||
        strcmp(reply, "ERR|INVALID_ARGUMENT") != 0) {
        fprintf(stderr, "Out-of-range current_ph was not rejected\n");
        return -1;
    }

    control_request_clear(&parsed);
    auth_session_revoke(&pump_session);
    auth_session_revoke(&aerator_session);
    auth_session_revoke(&ph_session);
    return 0;
}

/* Kiểm thử lệnh SET_FEED cấu hình, cập nhật và kiểm tra giới hạn lịch cho ăn tự động. */
static int test_auto_feeder_setup_commands(void)
{
    struct aquacare_device feeder;
    struct aquacare_device pump;
    struct auth_session feeder_session = { 0 };
    struct auth_session pump_session = { 0 };
    struct auth_session unauthenticated = { 0 };
    char app_id[AUTH_APPLICATION_ID_LENGTH + 1];
    char request[CONTROL_REQUEST_MAX_LEN + 1];
    char reply[CONTROL_RESPONSE_MAX_LEN];
    size_t request_len = 0;
    size_t reply_len = 0;
    struct control_request parsed;
    struct device_time_point time_0800 = { 8U, 0U };
    struct device_time_point time_1730 = { 17U, 30U };
    struct device_time_point full_schedule[DEVICE_MAX_FEED_TIMES];
    double previous_weight;
    size_t previous_count;
    int written;
    static const char *const invalid_values[] = {
        "24:00 1.0", "08:60 1.0", "08:00 0", "08:00 -1", "08:00 nope"
    };

    if (device_init_default(&feeder, DEVICE_TYPE_AUTO_FEEDER,
                            "FDR-SET-01", "feedPw1", 9005U) < 0 ||
        device_init_default(&pump, DEVICE_TYPE_WATER_PUMP,
                            "PMP-FEED-01", "pumpPw1", 9006U) < 0 ||
        auth_application_id_generate(app_id) < 0 ||
        auth_session_authenticate(&feeder_session, app_id, "feedPw1",
                                  feeder.password) != 1 ||
        auth_session_authenticate(&pump_session, app_id, "pumpPw1",
                                  pump.password) != 1) {
        fprintf(stderr, "Failed initializing auto feeder test sessions\n");
        return -1;
    }

    if (control_build_set_feed_request(app_id, feeder_session.token,
                                       time_0800, 0.5,
                                       request, sizeof(request),
                                       &request_len) < 0 ||
        !control_is_command(request, request_len) ||
        control_parse_request(request, request_len, &parsed) < 0 ||
        parsed.type != CONTROL_CMD_SET_FEED ||
        parsed.feed_time.hour != 8U || parsed.feed_time.minute != 0U ||
        !doubles_close(parsed.feed_kg, 0.5) ||
        control_handle_message(&feeder, &feeder_session, request, request_len,
                               reply, sizeof(reply), &reply_len) != 1 ||
        strcmp(reply, "OK|FEED|08:00|0.50") != 0 ||
        feeder.params.auto_feeder.feed_time_count != 3U ||
        !doubles_close(feeder.params.auto_feeder.feed_amounts_kg[2], 0.5)) {
        fprintf(stderr, "SET_FEED initial schedule setup failed\n");
        return -1;
    }

    if (control_build_set_feed_request(app_id, feeder_session.token,
                                       time_1730, 1.25,
                                       request, sizeof(request),
                                       &request_len) < 0 ||
        control_handle_message(&feeder, &feeder_session, request, request_len,
                               reply, sizeof(reply), &reply_len) != 1 ||
        strcmp(reply, "OK|FEED|17:30|1.25") != 0 ||
        feeder.params.auto_feeder.feed_time_count != 4U ||
        !doubles_close(feeder.params.auto_feeder.feed_amounts_kg[3], 1.25)) {
        fprintf(stderr, "SET_FEED multiple schedules failed\n");
        return -1;
    }

    if (control_build_set_feed_request(app_id, feeder_session.token,
                                       time_0800, 0.75,
                                       request, sizeof(request),
                                       &request_len) < 0 ||
        control_handle_message(&feeder, &feeder_session, request, request_len,
                               reply, sizeof(reply), &reply_len) != 1 ||
        strcmp(reply, "OK|FEED|08:00|0.75") != 0 ||
        feeder.params.auto_feeder.feed_time_count != 4U ||
        !doubles_close(feeder.params.auto_feeder.feed_amounts_kg[2], 0.75)) {
        fprintf(stderr, "SET_FEED existing schedule update failed\n");
        return -1;
    }

    previous_weight = feeder.params.auto_feeder.feed_amounts_kg[2];
    previous_count = feeder.params.auto_feeder.feed_time_count;
    for (size_t i = 0;
         i < sizeof(invalid_values) / sizeof(invalid_values[0]); ++i) {
        written = snprintf(request, sizeof(request), "SET_FEED %s %s %s",
                           app_id, feeder_session.token, invalid_values[i]);
        if (written <= 0 ||
            control_handle_message(&feeder, &feeder_session, request,
                                   (size_t)written, reply, sizeof(reply),
                                   &reply_len) != 0 ||
            strcmp(reply, "ERR|INVALID_ARGUMENT") != 0 ||
            feeder.params.auto_feeder.feed_time_count != previous_count ||
            !doubles_close(feeder.params.auto_feeder.feed_amounts_kg[2],
                           previous_weight)) {
            fprintf(stderr, "Invalid SET_FEED input %zu was not rejected\n", i);
            return -1;
        }
    }

    if (control_build_set_feed_request(app_id, pump_session.token,
                                       time_0800, 0.5,
                                       request, sizeof(request),
                                       &request_len) < 0 ||
        control_handle_message(&pump, &pump_session, request, request_len,
                               reply, sizeof(reply), &reply_len) != 0 ||
        strcmp(reply, "ERR|WRONG_DEVICE_TYPE") != 0) {
        fprintf(stderr, "SET_FEED on non-feeder was not rejected\n");
        return -1;
    }

    written = snprintf(request, sizeof(request),
                       "SET_FEED %s %064d 08:00 1.0", app_id, 0);
    if (written <= 0 ||
        control_handle_message(&feeder, &feeder_session, request,
                               (size_t)written, reply, sizeof(reply),
                               &reply_len) != 0 ||
        strcmp(reply, "ERR|UNAUTHENTICATED") != 0) {
        fprintf(stderr, "Invalid SET_FEED token was not rejected\n");
        return -1;
    }
    if (control_build_set_feed_request(app_id, feeder_session.token,
                                       time_0800, 1.0,
                                       request, sizeof(request),
                                       &request_len) < 0 ||
        control_handle_message(&feeder, &unauthenticated, request, request_len,
                               reply, sizeof(reply), &reply_len) != 0 ||
        strcmp(reply, "ERR|UNAUTHENTICATED") != 0 ||
        feeder.params.auto_feeder.feed_time_count != previous_count ||
        !doubles_close(feeder.params.auto_feeder.feed_amounts_kg[2],
                       previous_weight)) {
        fprintf(stderr, "Unauthenticated SET_FEED changed configuration\n");
        return -1;
    }

    for (size_t i = 0; i < DEVICE_MAX_FEED_TIMES; ++i) {
        full_schedule[i].hour = (uint8_t)i;
        full_schedule[i].minute = 0U;
    }
    if (device_set_auto_feeder_params(&feeder, 1.0, full_schedule,
                                      DEVICE_MAX_FEED_TIMES) < 0 ||
        control_build_set_feed_request(
            app_id, feeder_session.token,
            (struct device_time_point){ 8U, 0U }, 2.0,
            request, sizeof(request), &request_len) < 0 ||
        control_handle_message(&feeder, &feeder_session, request, request_len,
                               reply, sizeof(reply), &reply_len) != 0 ||
        strcmp(reply, "ERR|SCHEDULE_FULL") != 0 ||
        feeder.params.auto_feeder.feed_time_count != DEVICE_MAX_FEED_TIMES) {
        fprintf(stderr, "Full auto feeder schedule was not rejected\n");
        return -1;
    }

    auth_session_revoke(&feeder_session);
    auth_session_revoke(&pump_session);
    return 0;
}

/* Kiểm thử điều khiển trực tiếp bật/tắt bơm, sục khí và lệnh cho ăn ngay FEED_NOW. */
static int test_direct_device_controls(void)
{
    struct aquacare_device pump;
    struct aquacare_device aerator;
    struct aquacare_device feeder;
    struct auth_session pump_session = { 0 };
    struct auth_session aerator_session = { 0 };
    struct auth_session feeder_session = { 0 };
    struct auth_session unauthenticated = { 0 };
    char app_id[AUTH_APPLICATION_ID_LENGTH + 1];
    char request[CONTROL_REQUEST_MAX_LEN + 1];
    char reply[CONTROL_RESPONSE_MAX_LEN];
    size_t request_len = 0;
    size_t reply_len = 0;
    int written;

    if (device_init_default(&pump, DEVICE_TYPE_WATER_PUMP,
                            "PMP-DIRECT-01", "pumpPw1", 9021U) < 0 ||
        device_init_default(&aerator, DEVICE_TYPE_AERATOR,
                            "AER-DIRECT-01", "aerPw1", 9022U) < 0 ||
        device_init_default(&feeder, DEVICE_TYPE_AUTO_FEEDER,
                            "FDR-DIRECT-01", "feedPw1", 9023U) < 0 ||
        auth_application_id_generate(app_id) < 0 ||
        auth_session_authenticate(&pump_session, app_id, "pumpPw1",
                                  pump.password) != 1 ||
        auth_session_authenticate(&aerator_session, app_id, "aerPw1",
                                  aerator.password) != 1 ||
        auth_session_authenticate(&feeder_session, app_id, "feedPw1",
                                  feeder.password) != 1) {
        fprintf(stderr, "Failed initializing direct control sessions\n");
        return -1;
    }

    if (control_build_set_power_request(app_id, pump_session.token, true,
                                        request, sizeof(request),
                                        &request_len) < 0 ||
        control_handle_message(&pump, &pump_session, request, request_len,
                               reply, sizeof(reply), &reply_len) != 1 ||
        strcmp(reply, "OK|POWER|ON") != 0 || !pump.is_on ||
        control_build_set_power_request(app_id, pump_session.token, false,
                                        request, sizeof(request),
                                        &request_len) < 0 ||
        control_handle_message(&pump, &pump_session, request, request_len,
                               reply, sizeof(reply), &reply_len) != 1 ||
        strcmp(reply, "OK|POWER|OFF") != 0 || pump.is_on) {
        fprintf(stderr, "Direct water pump start/stop failed\n");
        return -1;
    }

    if (control_build_set_power_request(app_id, aerator_session.token, true,
                                        request, sizeof(request),
                                        &request_len) < 0 ||
        control_handle_message(&aerator, &aerator_session, request,
                               request_len, reply, sizeof(reply),
                               &reply_len) != 1 ||
        strcmp(reply, "OK|POWER|ON") != 0 || !aerator.is_on ||
        control_build_set_power_request(app_id, aerator_session.token, false,
                                        request, sizeof(request),
                                        &request_len) < 0 ||
        control_handle_message(&aerator, &aerator_session, request,
                               request_len, reply, sizeof(reply),
                               &reply_len) != 1 ||
        strcmp(reply, "OK|POWER|OFF") != 0 || aerator.is_on) {
        fprintf(stderr, "Direct aerator start/stop failed\n");
        return -1;
    }

    if (control_build_feed_now_request(app_id, feeder_session.token, 0.65,
                                       request, sizeof(request),
                                       &request_len) < 0 ||
        !control_is_command(request, request_len) ||
        control_handle_message(&feeder, &feeder_session, request, request_len,
                               reply, sizeof(reply), &reply_len) != 1 ||
        strcmp(reply, "OK|FEED_NOW|0.65") != 0 ||
        feeder.params.auto_feeder.manual_feed_count != 1U ||
        !doubles_close(feeder.params.auto_feeder.last_manual_feed_kg, 0.65) ||
        device_validate(&feeder) < 0) {
        fprintf(stderr, "Direct manual feeding failed\n");
        return -1;
    }

    if (control_build_feed_now_request(app_id, feeder_session.token, 0.0,
                                       request, sizeof(request),
                                       &request_len) == 0 ||
        control_build_feed_now_request(app_id, feeder_session.token, 1000.1,
                                       request, sizeof(request),
                                       &request_len) == 0) {
        fprintf(stderr, "Invalid direct feed amount was accepted by builder\n");
        return -1;
    }

    if (control_build_feed_now_request(app_id, pump_session.token, 0.5,
                                       request, sizeof(request),
                                       &request_len) < 0 ||
        control_handle_message(&pump, &pump_session, request, request_len,
                               reply, sizeof(reply), &reply_len) != 0 ||
        strcmp(reply, "ERR|WRONG_DEVICE_TYPE") != 0 ||
        feeder.params.auto_feeder.manual_feed_count != 1U) {
        fprintf(stderr, "FEED_NOW on non-feeder was not rejected\n");
        return -1;
    }

    written = snprintf(request, sizeof(request), "FEED_NOW %s %064d 1.0",
                       app_id, 0);
    if (written <= 0 ||
        control_handle_message(&feeder, &feeder_session, request,
                               (size_t)written, reply, sizeof(reply),
                               &reply_len) != 0 ||
        strcmp(reply, "ERR|UNAUTHENTICATED") != 0 ||
        feeder.params.auto_feeder.manual_feed_count != 1U) {
        fprintf(stderr, "Invalid direct-feed token was accepted\n");
        return -1;
    }

    if (control_build_feed_now_request(app_id, feeder_session.token, 0.8,
                                       request, sizeof(request),
                                       &request_len) < 0 ||
        control_handle_message(&feeder, &unauthenticated, request,
                               request_len, reply, sizeof(reply),
                               &reply_len) != 0 ||
        strcmp(reply, "ERR|UNAUTHENTICATED") != 0 ||
        feeder.params.auto_feeder.manual_feed_count != 1U) {
        fprintf(stderr, "Unauthenticated direct feed changed device state\n");
        return -1;
    }

    auth_session_revoke(&pump_session);
    auth_session_revoke(&aerator_session);
    auth_session_revoke(&feeder_session);
    return 0;
}

/* Kiểm thử lệnh GET_STATUS trên cả 5 loại thiết bị và giải mã lệnh GET_LOGS. */
static int test_status_and_logs_commands(void)
{
    struct aquacare_device devices[5];
    struct auth_session sessions[5] = { { 0 } };
    struct auth_session unauth = { 0 };
    char app_id[AUTH_APPLICATION_ID_LENGTH + 1];
    char req_buf[CONTROL_REQUEST_MAX_LEN + 1];
    size_t req_len = 0;
    char reply[CONTROL_RESPONSE_MAX_LEN];
    size_t reply_len = 0;
    struct aquacare_device decoded;
    struct control_request parsed_req;

    if (auth_application_id_generate(app_id) < 0 ||
        device_init_default(&devices[0], DEVICE_TYPE_ENV_SENSOR,
                            "SEN-STAT-01", "secretS1!", 9101U) < 0 ||
        device_init_default(&devices[1], DEVICE_TYPE_WATER_PUMP,
                            "PMP-STAT-02", "secretP2!", 9102U) < 0 ||
        device_init_default(&devices[2], DEVICE_TYPE_AERATOR,
                            "AER-STAT-03", "secretA3!", 9103U) < 0 ||
        device_init_default(&devices[3], DEVICE_TYPE_PH_BALANCER,
                            "PHB-STAT-04", "secretH4!", 9104U) < 0 ||
        device_init_default(&devices[4], DEVICE_TYPE_AUTO_FEEDER,
                            "FDR-STAT-05", "secretF5!", 9105U) < 0) {
        fprintf(stderr, "Status test init failed\n");
        return -1;
    }

    /* Customize every device so non-default parameters & names with spaces round-trip */
    if (device_set_name(&devices[0], "Pond 1 Env Sensor") < 0 ||
        device_set_env_sensor_params(&devices[0], 28.75, 7.35, 8.05) < 0 ||
        device_set_water_pump_params(&devices[1], 19.25, 3.75) < 0 ||
        device_set_power(&devices[1], true) < 0 ||
        device_set_ph_balancer_params(&devices[3], 3.15, 6.85, 7.15) < 0 ||
        device_set_auto_feeder_schedule(&devices[4],
                                        (struct device_time_point){ 8U, 15U },
                                        0.75) < 0 ||
        device_auto_feeder_feed_now(&devices[4], 0.45) < 0) {
        fprintf(stderr, "Status test customization failed\n");
        return -1;
    }

    for (size_t i = 0; i < 5U; ++i) {
        if (auth_session_authenticate(&sessions[i], app_id,
                                      devices[i].password,
                                      devices[i].password) != 1 ||
            control_build_get_status_request(app_id, sessions[i].token,
                                             req_buf, sizeof(req_buf),
                                             &req_len) < 0 ||
            !control_is_command(req_buf, req_len) ||
            control_parse_request(req_buf, req_len, &parsed_req) < 0 ||
            parsed_req.type != CONTROL_CMD_GET_STATUS ||
            control_handle_message(&devices[i], &sessions[i], req_buf, req_len,
                                   reply, sizeof(reply), &reply_len) != 1 ||
            strstr(reply, devices[i].password) != NULL ||
            control_parse_status_response(reply, reply_len, &decoded) < 0 ||
            decoded.type != devices[i].type ||
            strcmp(decoded.id, devices[i].id) != 0 ||
            strcmp(decoded.name, devices[i].name) != 0 ||
            decoded.is_on != devices[i].is_on ||
            decoded.tcp_port != devices[i].tcp_port ||
            decoded.discovery_port != devices[i].discovery_port ||
            device_validate(&decoded) < 0) {
            fprintf(stderr, "GET_STATUS round-trip failed for type index %zu\n", i);
            return -1;
        }

        if (i == 0U &&
            (!doubles_close(decoded.params.env_sensor.salinity_ppt, 28.75) ||
             !doubles_close(decoded.params.env_sensor.oxygen_mg_l, 7.35) ||
             !doubles_close(decoded.params.env_sensor.ph, 8.05))) {
            fprintf(stderr, "ENV_SENSOR status params mismatch\n");
            return -1;
        }
        if (i == 1U &&
            (!doubles_close(decoded.params.water_pump.flow_rate_m3_per_h, 19.25) ||
             !doubles_close(decoded.params.water_pump.duration_hours, 3.75))) {
            fprintf(stderr, "WATER_PUMP status params mismatch\n");
            return -1;
        }
        if (i == 2U &&
            (!doubles_close(decoded.params.aerator.speed_rpm, 120.0) ||
             decoded.params.aerator.schedule_count != 2U)) {
            fprintf(stderr, "AERATOR status params mismatch\n");
            return -1;
        }
        if (i == 3U &&
            (!doubles_close(decoded.params.ph_balancer.lime_kg, 3.15) ||
             !doubles_close(decoded.params.ph_balancer.ph_min, 6.85) ||
             !doubles_close(decoded.params.ph_balancer.current_ph, 7.15))) {
            fprintf(stderr, "PH_BALANCER status params mismatch\n");
            return -1;
        }
        if (i == 4U &&
            (decoded.params.auto_feeder.feed_time_count != 3U ||
             decoded.params.auto_feeder.manual_feed_count != 1U ||
             !doubles_close(decoded.params.auto_feeder.last_manual_feed_kg, 0.45))) {
            fprintf(stderr, "AUTO_FEEDER status params mismatch\n");
            return -1;
        }
    }

    /* Unauthenticated GET_STATUS rejected */
    if (control_handle_message(&devices[0], &unauth, req_buf, req_len,
                               reply, sizeof(reply), &reply_len) != 0 ||
        strcmp(reply, "ERR|UNAUTHENTICATED") != 0) {
        fprintf(stderr, "Unauthenticated GET_STATUS was not rejected\n");
        return -1;
    }

    /* Malformed status responses rejected */
    if (control_parse_status_response("ERR|UNAUTHENTICATED", 19U, &decoded) == 0 ||
        control_parse_status_response(
            "OK|STATUS|WATER_PUMP|PMP-1|ON|9000|9100|Pump|flow_v=-5|duration_t=1",
            67U, &decoded) == 0) {
        fprintf(stderr, "Invalid status response was accepted\n");
        return -1;
    }

    /* GET_LOGS builder & parser checks */
    if (control_build_get_logs_request(app_id, sessions[0].token, 0U,
                                       req_buf, sizeof(req_buf), &req_len) < 0 ||
        control_parse_request(req_buf, req_len, &parsed_req) < 0 ||
        parsed_req.type != CONTROL_CMD_GET_LOGS ||
        parsed_req.log_count != CONTROL_DEFAULT_LOG_COUNT ||
        control_build_get_logs_request(app_id, sessions[0].token, 25U,
                                       req_buf, sizeof(req_buf), &req_len) < 0 ||
        control_parse_request(req_buf, req_len, &parsed_req) < 0 ||
        parsed_req.log_count != 25U ||
        control_build_get_logs_request(app_id, sessions[0].token,
                                       CONTROL_MAX_LOG_COUNT + 1U,
                                       req_buf, sizeof(req_buf), &req_len) == 0) {
        fprintf(stderr, "GET_LOGS codec check failed\n");
        return -1;
    }

    for (size_t i = 0; i < 5U; ++i) {
        auth_session_revoke(&sessions[i]);
    }
    control_request_clear(&parsed_req);
    return 0;
}

/* Kiểm thử trạng thái mở rộng 16 trường của PH_BALANCER, tương thích ngược 11 trường và lỗi biên. */
static int test_ph_extended_status_and_edge_cases(void)
{
    struct aquacare_device phb;
    struct aquacare_device decoded;
    struct auth_session session = { 0 };
    char app_id[AUTH_APPLICATION_ID_LENGTH + 1];
    char req_buf[CONTROL_REQUEST_MAX_LEN + 1];
    char reply[CONTROL_RESPONSE_MAX_LEN];
    size_t req_len = 0;
    size_t reply_len = 0;
    int n;

    if (device_init_default(&phb, DEVICE_TYPE_PH_BALANCER, "PHB-EXT-01",
                            "phExtPw1", 9004U) < 0 ||
        auth_application_id_generate(app_id) < 0 ||
        auth_session_authenticate(&session, app_id, "phExtPw1",
                                  phb.password) != 1) {
        return -1;
    }

    /* 6-token SET_PH sets has_synced_ph=true; 5-token SET_PH preserves it */
    n = snprintf(req_buf, sizeof(req_buf), "SET_PH %s %s 2.5 8.0 7.5",
                 app_id, session.token);
    if (n <= 0 ||
        control_handle_message(&phb, &session, req_buf, (size_t)n,
                               reply, sizeof(reply), &reply_len) != 1 ||
        !phb.params.ph_balancer.has_synced_ph ||
        device_set_power(&phb, true) < 0 ||
        device_ph_balancer_evaluate_auto_lime(&phb) != 1) {
        fprintf(stderr, "PH_BALANCER SET_PH + auto-lime setup failed\n");
        return -1;
    }

    /* Extended 16-field GET_STATUS round-trip */
    if (control_build_get_status_request(app_id, session.token,
                                         req_buf, sizeof(req_buf), &req_len) < 0 ||
        control_handle_message(&phb, &session, req_buf, req_len,
                               reply, sizeof(reply), &reply_len) != 1 ||
        control_parse_status_response(reply, reply_len, &decoded) < 0 ||
        !decoded.params.ph_balancer.has_synced_ph ||
        !decoded.params.ph_balancer.lime_dosed_for_low_ph ||
        decoded.params.ph_balancer.dosing_count != 1U ||
        !doubles_close(decoded.params.ph_balancer.last_dosed_kg, 2.5) ||
        !doubles_close(decoded.params.ph_balancer.last_dosed_ph, 7.5)) {
        fprintf(stderr, "Extended 16-field PH_BALANCER GET_STATUS failed\n");
        return -1;
    }

    /* Legacy 11-field PH_BALANCER status remains backwards-compatible */
    {
        static const char legacy[] =
            "OK|STATUS|PH_BALANCER|PHB-OLD-01|ON|9004|9100|pH Balancer|"
            "lime_wca=2.5|ph_min=7.5|current_ph=7.2";
        static const char bad_flag[] =
            "OK|STATUS|PH_BALANCER|PHB-OLD-01|ON|9004|9100|pH Balancer|"
            "lime_wca=2.5|ph_min=7.5|current_ph=7.2|has_synced_ph=2|"
            "dosed_low_ph=0|dosing_count=0|last_dosed_kg=0|last_dosed_ph=0";

        if (control_parse_status_response(legacy, sizeof(legacy) - 1U,
                                          &decoded) < 0 ||
            !doubles_close(decoded.params.ph_balancer.lime_kg, 2.5) ||
            control_parse_status_response(bad_flag, sizeof(bad_flag) - 1U,
                                          &decoded) == 0) {
            fprintf(stderr, "Legacy/malformed PH_BALANCER status check failed\n");
            return -1;
        }
    }

    /* GET_LOGS via control_execute_request returns ERR|LOGS_UNAVAILABLE */
    if (control_build_get_logs_request(app_id, session.token, 5U,
                                       req_buf, sizeof(req_buf), &req_len) < 0 ||
        control_handle_message(&phb, &session, req_buf, req_len,
                               reply, sizeof(reply), &reply_len) != 0 ||
        strcmp(reply, "ERR|LOGS_UNAVAILABLE") != 0 ||
        control_handle_message(&phb, &session, "PING", 4U,
                               reply, sizeof(reply), &reply_len) != 0 ||
        strcmp(reply, "ERR|UNSUPPORTED_COMMAND") != 0 ||
        control_handle_message(NULL, &session, req_buf, req_len,
                               reply, sizeof(reply), &reply_len) != -1) {
        fprintf(stderr, "Control edge/error path check failed\n");
        return -1;
    }

    auth_session_revoke(&session);
    return 0;
}

static int test_control_validation_and_error_paths(void)
{
    struct aquacare_device pump;
    struct aquacare_device aerator;
    struct aquacare_device phb;
    struct aquacare_device feeder;
    struct aquacare_device corrupt;
    struct aquacare_device decoded;
    struct auth_session pump_sess = { 0 };
    struct auth_session aer_sess = { 0 };
    struct auth_session phb_sess = { 0 };
    struct auth_session fdr_sess = { 0 };
    struct control_request req;
    char app_id[AUTH_APPLICATION_ID_LENGTH + 1];
    char req_buf[CONTROL_REQUEST_MAX_LEN + 1];
    char reply[CONTROL_RESPONSE_MAX_LEN];
    char tiny[2];
    size_t req_len = 0;
    size_t reply_len = 0;
    int n;

    if (device_init_default(&pump, DEVICE_TYPE_WATER_PUMP,
                            "PMP-ERR-01", "pumpErr1", 9201U) < 0 ||
        device_init_default(&aerator, DEVICE_TYPE_AERATOR,
                            "AER-ERR-01", "aerErr1", 9202U) < 0 ||
        device_init_default(&phb, DEVICE_TYPE_PH_BALANCER,
                            "PHB-ERR-01", "phbErr1", 9203U) < 0 ||
        device_init_default(&feeder, DEVICE_TYPE_AUTO_FEEDER,
                            "FDR-ERR-01", "fdrErr1", 9204U) < 0 ||
        auth_application_id_generate(app_id) < 0 ||
        auth_session_authenticate(&pump_sess, app_id, "pumpErr1",
                                  pump.password) != 1 ||
        auth_session_authenticate(&aer_sess, app_id, "aerErr1",
                                  aerator.password) != 1 ||
        auth_session_authenticate(&phb_sess, app_id, "phbErr1",
                                  phb.password) != 1 ||
        auth_session_authenticate(&fdr_sess, app_id, "fdrErr1",
                                  feeder.password) != 1) {
        fprintf(stderr, "Failed initializing control error-path test\n");
        return -1;
    }

    /* Builder invalid arguments & non-hex app_id */
    if (control_is_command(NULL, 0U) != 0 ||
        control_build_get_status_request("zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz",
                                         pump_sess.token, req_buf,
                                         sizeof(req_buf), &req_len) == 0 ||
        errno != EINVAL ||
        control_build_set_feed_request(app_id, fdr_sess.token,
                                       (struct device_time_point){ 8U, 0U },
                                       0.0, req_buf, sizeof(req_buf),
                                       &req_len) == 0 ||
        errno != EINVAL) {
        fprintf(stderr, "Builder invalid-argument checks failed\n");
        return -1;
    }

    /* Request parser error paths */
    if (control_parse_request("GET_STATUS a b", 14U, NULL) == 0 ||
        errno != EINVAL ||
        control_parse_request(" GET_STATUS a b", 15U, &req) == 0 ||
        control_parse_request("GET_STATUS  a b", 15U, &req) == 0 ||
        control_parse_request("SET_POWER a b c d e f g h", 25U, &req) == 0) {
        fprintf(stderr, "Parser delimiter/NULL checks failed\n");
        return -1;
    }

    {
        char bad_reqs[10][256];
        size_t count = 0;

        snprintf(bad_reqs[count++], 256U, "GET_STATUS %s badtoken", app_id);
        snprintf(bad_reqs[count++], 256U, "SET_AERATOR %s %s -1 06:00-08:00",
                 app_id, aer_sess.token);
        snprintf(bad_reqs[count++], 256U, "SET_PH %s %s -1 7.0",
                 app_id, phb_sess.token);
        snprintf(bad_reqs[count++], 256U, "FEED_NOW %s %s -1",
                 app_id, fdr_sess.token);
        snprintf(bad_reqs[count++], 256U, "GET_STATUS %s %s extra",
                 app_id, pump_sess.token);
        snprintf(bad_reqs[count++], 256U, "GET_LOGS %s %s 5 extra",
                 app_id, pump_sess.token);
        snprintf(bad_reqs[count++], 256U, "GET_LOGS %s %s abc",
                 app_id, pump_sess.token);
        snprintf(bad_reqs[count++], 256U,
                 "GET_LOGS %s %s 99999999999999999999999999999",
                 app_id, pump_sess.token);
        snprintf(bad_reqs[count++], 256U, "UNKNOWN %s %s",
                 app_id, pump_sess.token);
        snprintf(bad_reqs[count++], 256U, "SET_FEED %s %s 99:99 1.0",
                 app_id, fdr_sess.token);

        for (size_t i = 0; i < count; ++i) {
            if (control_parse_request(bad_reqs[i], strlen(bad_reqs[i]),
                                      &req) == 0) {
                fprintf(stderr, "Malformed request %zu was accepted\n", i);
                return -1;
            }
        }
    }

    /* Status response parser error paths */
    {
        static const char *const bad_statuses[] = {
            "OK|STATUS|WATER_PUMP|PMP-1|ON|0|9100|Pump|flow_v=1|duration_t=1",
            "OK|STATUS|WATER_PUMP|PMP-1|MAYBE|9000|9100|Pump|flow_v=1|duration_t=1",
            "OK|STATUS|ENV_SENSOR|SEN-1|ON|9000|9100|Sen|sal=1|oxygen=6|ph=7",
            "OK|STATUS|ENV_SENSOR|SEN-1|ON|9000|9100|Sen|salinity=|oxygen=6|ph=7",
            "OK|STATUS|WATER_PUMP|PMP-1|ON|9000|9100|Pump|flow_v=1|duration_t=1|extra=1",
            "OK|STATUS|AERATOR|AER-1|ON|9000|9100|Aer|speed_c=100|schedules=bad",
            "OK|STATUS|PH_BALANCER|PHB-1|ON|9000|9100|Ph|lime_wca=1|ph_min=7",
            "OK|STATUS|AUTO_FEEDER|FDR-1|ON|9000|9100|Fdr|feed_wf=1|schedules=08:00|manual_count=0|last_manual_wf=0",
            "OK|STATUS|AUTO_FEEDER|FDR-1|ON|9000|9100|Fdr|feed_wf=1|schedules=08:00-1.0|manual_count=0|last_manual_wf=0",
            "OK|STATUS|AUTO_FEEDER|FDR-1|ON|9000|9100|Fdr|feed_wf=1|schedules=99:99@1.0|manual_count=0|last_manual_wf=0"
        };

        if (control_parse_status_response(NULL, 5U, &decoded) == 0 ||
            control_parse_status_response("OK|STATUS\n", 10U, &decoded) == 0) {
            fprintf(stderr, "NULL/newline status response accepted\n");
            return -1;
        }
        for (size_t i = 0; i < sizeof(bad_statuses) / sizeof(bad_statuses[0]); ++i) {
            if (control_parse_status_response(bad_statuses[i],
                                              strlen(bad_statuses[i]),
                                              &decoded) == 0) {
                fprintf(stderr, "Malformed status %zu was accepted\n", i);
                return -1;
            }
        }
    }

    /* Direct control_execute_request error and ENOSPC paths */
    if (control_execute_request(NULL, &pump_sess, &req, reply, sizeof(reply),
                                &reply_len) != -1 ||
        errno != EINVAL) {
        fprintf(stderr, "control_execute_request NULL check failed\n");
        return -1;
    }

    /* SET_POWER tiny buffer */
    control_request_clear(&req);
    req.type = CONTROL_CMD_SET_POWER;
    memcpy(req.application_id, app_id, AUTH_APPLICATION_ID_LENGTH + 1U);
    memcpy(req.token, pump_sess.token, AUTH_TOKEN_LENGTH + 1U);
    req.power_on = true;
    if (control_execute_request(&pump, &pump_sess, &req, tiny, sizeof(tiny),
                                &reply_len) != -1 ||
        errno != ENOSPC) {
        fprintf(stderr, "SET_POWER ENOSPC check failed\n");
        return -1;
    }

    /* CHANGE_PASS invalid new password & tiny buffer */
    req.type = CONTROL_CMD_CHANGE_PASS;
    memcpy(req.old_password, "pumpErr1", 9U);
    req.new_password[0] = '\0';
    if (control_execute_request(&pump, &pump_sess, &req, reply, sizeof(reply),
                                &reply_len) != 0 ||
        strcmp(reply, "ERR|INVALID_PASSWORD") != 0) {
        fprintf(stderr, "CHANGE_PASS invalid password check failed\n");
        return -1;
    }
    memcpy(req.new_password, "pumpErr2", 9U);
    if (control_execute_request(&pump, &pump_sess, &req, tiny, sizeof(tiny),
                                &reply_len) != -1 ||
        errno != ENOSPC) {
        fprintf(stderr, "CHANGE_PASS ENOSPC check failed\n");
        return -1;
    }

    /* SET_PUMP invalid arg & tiny buffer */
    req.type = CONTROL_CMD_SET_PUMP;
    req.flow_rate_m3_per_h = -1.0;
    req.duration_hours = 1.0;
    if (control_execute_request(&pump, &pump_sess, &req, reply, sizeof(reply),
                                &reply_len) != 0 ||
        strcmp(reply, "ERR|INVALID_ARGUMENT") != 0) {
        fprintf(stderr, "SET_PUMP invalid argument check failed\n");
        return -1;
    }
    req.flow_rate_m3_per_h = 10.0;
    if (control_execute_request(&pump, &pump_sess, &req, tiny, sizeof(tiny),
                                &reply_len) != -1 ||
        errno != ENOSPC) {
        fprintf(stderr, "SET_PUMP ENOSPC check failed\n");
        return -1;
    }

    /* SET_AERATOR invalid arg & tiny buffer */
    control_request_clear(&req);
    req.type = CONTROL_CMD_SET_AERATOR;
    memcpy(req.application_id, app_id, AUTH_APPLICATION_ID_LENGTH + 1U);
    memcpy(req.token, aer_sess.token, AUTH_TOKEN_LENGTH + 1U);
    req.speed_rpm = -5.0;
    req.schedule_count = 1U;
    req.schedules[0].start.hour = 6U;
    req.schedules[0].start.minute = 0U;
    req.schedules[0].end.hour = 8U;
    req.schedules[0].end.minute = 0U;
    if (control_execute_request(&aerator, &aer_sess, &req, reply, sizeof(reply),
                                &reply_len) != 0 ||
        strcmp(reply, "ERR|INVALID_ARGUMENT") != 0) {
        fprintf(stderr, "SET_AERATOR invalid argument check failed\n");
        return -1;
    }
    req.speed_rpm = 120.0;
    if (control_execute_request(&aerator, &aer_sess, &req, tiny, sizeof(tiny),
                                &reply_len) != -1 ||
        errno != ENOSPC) {
        fprintf(stderr, "SET_AERATOR ENOSPC check failed\n");
        return -1;
    }

    /* SET_PH invalid arg & tiny buffer */
    control_request_clear(&req);
    req.type = CONTROL_CMD_SET_PH;
    memcpy(req.application_id, app_id, AUTH_APPLICATION_ID_LENGTH + 1U);
    memcpy(req.token, phb_sess.token, AUTH_TOKEN_LENGTH + 1U);
    req.lime_kg = -1.0;
    req.ph_min = 7.0;
    if (control_execute_request(&phb, &phb_sess, &req, reply, sizeof(reply),
                                &reply_len) != 0 ||
        strcmp(reply, "ERR|INVALID_ARGUMENT") != 0) {
        fprintf(stderr, "SET_PH invalid argument check failed\n");
        return -1;
    }
    req.lime_kg = 2.0;
    if (control_execute_request(&phb, &phb_sess, &req, tiny, sizeof(tiny),
                                &reply_len) != -1 ||
        errno != ENOSPC) {
        fprintf(stderr, "SET_PH ENOSPC check failed\n");
        return -1;
    }

    /* SET_FEED invalid arg & tiny buffer */
    control_request_clear(&req);
    req.type = CONTROL_CMD_SET_FEED;
    memcpy(req.application_id, app_id, AUTH_APPLICATION_ID_LENGTH + 1U);
    memcpy(req.token, fdr_sess.token, AUTH_TOKEN_LENGTH + 1U);
    req.feed_time.hour = 8U;
    req.feed_time.minute = 0U;
    req.feed_kg = -1.0;
    if (control_execute_request(&feeder, &fdr_sess, &req, reply, sizeof(reply),
                                &reply_len) != 0 ||
        strcmp(reply, "ERR|INVALID_ARGUMENT") != 0) {
        fprintf(stderr, "SET_FEED invalid argument check failed\n");
        return -1;
    }
    req.feed_kg = 1.5;
    if (control_execute_request(&feeder, &fdr_sess, &req, tiny, sizeof(tiny),
                                &reply_len) != -1 ||
        errno != ENOSPC) {
        fprintf(stderr, "SET_FEED ENOSPC check failed\n");
        return -1;
    }

    /* FEED_NOW invalid arg & tiny buffer */
    req.type = CONTROL_CMD_FEED_NOW;
    req.direct_feed_kg = -1.0;
    if (control_execute_request(&feeder, &fdr_sess, &req, reply, sizeof(reply),
                                &reply_len) != 0 ||
        strcmp(reply, "ERR|INVALID_ARGUMENT") != 0) {
        fprintf(stderr, "FEED_NOW invalid argument check failed\n");
        return -1;
    }
    req.direct_feed_kg = 0.5;
    if (control_execute_request(&feeder, &fdr_sess, &req, tiny, sizeof(tiny),
                                &reply_len) != -1 ||
        errno != ENOSPC) {
        fprintf(stderr, "FEED_NOW ENOSPC check failed\n");
        return -1;
    }

    /* GET_STATUS tiny buffer, invalid device, and unsupported command */
    req.type = CONTROL_CMD_GET_STATUS;
    if (control_execute_request(&feeder, &fdr_sess, &req, tiny, sizeof(tiny),
                                &reply_len) != -1 ||
        errno != ENOSPC) {
        fprintf(stderr, "GET_STATUS ENOSPC check failed\n");
        return -1;
    }
    corrupt = feeder;
    corrupt.id[0] = '\0';
    if (control_execute_request(&corrupt, &fdr_sess, &req, reply, sizeof(reply),
                                &reply_len) != -1 ||
        errno != EINVAL) {
        fprintf(stderr, "GET_STATUS corrupt device check failed\n");
        return -1;
    }
    req.type = (enum control_command_type)99;
    if (control_execute_request(&feeder, &fdr_sess, &req, reply, sizeof(reply),
                                &reply_len) != 0 ||
        strcmp(reply, "ERR|UNSUPPORTED_COMMAND") != 0) {
        fprintf(stderr, "Unsupported command enum check failed\n");
        return -1;
    }

    (void)n;
    auth_session_revoke(&pump_sess);
    auth_session_revoke(&aer_sess);
    auth_session_revoke(&phb_sess);
    auth_session_revoke(&fdr_sess);
    return 0;
}

/* Chạy toàn bộ các ca kiểm thử điều khiển thiết bị và đổi mật khẩu. */
int main(void)
{
    if (test_device_power_and_password_helpers() < 0 ||
        test_control_codec() < 0 ||
        test_authenticated_execution_flow() < 0 ||
        test_stream_framing_integration() < 0 ||
        test_parameter_setup_commands() < 0 ||
        test_auto_feeder_setup_commands() < 0 ||
        test_direct_device_controls() < 0 ||
        test_status_and_logs_commands() < 0 ||
        test_ph_extended_status_and_edge_cases() < 0 ||
        test_control_validation_and_error_paths() < 0) {
        return EXIT_FAILURE;
    }

    puts("All device control and password change tests passed.");
    return EXIT_SUCCESS;
}
