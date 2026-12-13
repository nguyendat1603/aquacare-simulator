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

static int doubles_close(double a, double b)
{
    return fabs(a - b) < 1e-6;
}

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

static int test_get_info_all_device_types(void)
{
    struct aquacare_device env_sensor;
    struct aquacare_device pump;
    struct aquacare_device aerator;
    struct aquacare_device ph_balancer;
    struct aquacare_device feeder;
    struct auth_session env_session = { 0 };
    struct auth_session pump_session = { 0 };
    struct auth_session aerator_session = { 0 };
    struct auth_session ph_session = { 0 };
    struct auth_session feeder_session = { 0 };
    struct auth_session unauthenticated = { 0 };
    char app_id[AUTH_APPLICATION_ID_LENGTH + 1];
    char request[CONTROL_REQUEST_MAX_LEN + 1];
    char reply[CONTROL_RESPONSE_MAX_LEN];
    char formatted[1024];
    size_t request_len = 0;
    size_t reply_len = 0;
    struct control_request parsed_req;
    struct control_device_info info;
    struct device_time_window aerator_wins[2] = {
        { { 5U, 15U }, { 7U, 45U } },
        { { 18U, 0U }, { 20U, 30U } }
    };
    struct device_time_point feeder_times[DEVICE_MAX_FEED_TIMES];
    int sockets[2];
    void *wire_msg = NULL;
    uint32_t wire_len = 0;
    static const char *const bad_responses[] = {
        "ERR|UNAUTHENTICATED",
        "OK|INFO|ENV_SENSOR|SEN-1|Sensor|ON|9001|9100|20|6.5",
        "OK|INFO|ENV_SENSOR|SEN-1|Sensor|ON|9001|9100|55|6.5|7.5",
        "OK|INFO|WATER_PUMP|PMP-1|Pump|OFF|0|9100|10|1",
        "OK|INFO|AERATOR|AER-1|Aerator|ON|9003|9100|120|20:00-18:00",
        "OK|INFO|PH_BALANCER|PHB-1|pH|OFF|9004|9100|2.5|7.0|15.0",
        "OK|INFO|AUTO_FEEDER|FDR-1|Feeder|OFF|9005|9100|1.5|07:00@1.5,07:00@2.0|0|0",
        "OK|INFO|AUTO_FEEDER|FDR-1|Feeder|OFF|9005|9100|1.5|07:00@1.5|0|0.5"
    };

    if (device_init_default(&env_sensor, DEVICE_TYPE_ENV_SENSOR,
                            "SEN-INFO-01", "envPw1", 9001U) < 0 ||
        device_set_name(&env_sensor, "Pond 1 Env Sensor") < 0 ||
        device_set_env_sensor_params(&env_sensor, 22.35, 7.15, 7.82) < 0 ||
        device_init_default(&pump, DEVICE_TYPE_WATER_PUMP,
                            "PMP-INFO-01", "pumpPw1", 9002U) < 0 ||
        device_set_power(&pump, true) < 0 ||
        device_set_water_pump_params(&pump, 15.75, 3.25) < 0 ||
        device_init_default(&aerator, DEVICE_TYPE_AERATOR,
                            "AER-INFO-01", "aerPw1", 9003U) < 0 ||
        device_set_aerator_params(&aerator, 185.5, aerator_wins, 2U) < 0 ||
        device_init_default(&ph_balancer, DEVICE_TYPE_PH_BALANCER,
                            "PHB-INFO-01", "phPw1", 9004U) < 0 ||
        device_set_ph_balancer_params(&ph_balancer, 4.2, 6.85, 6.72) < 0 ||
        device_init_default(&feeder, DEVICE_TYPE_AUTO_FEEDER,
                            "FDR-INFO-01", "feedPw1", 9005U) < 0 ||
        auth_application_id_generate(app_id) < 0) {
        fprintf(stderr, "Failed initializing devices for GET_INFO tests\n");
        return -1;
    }

    for (size_t i = 0; i < DEVICE_MAX_FEED_TIMES; ++i) {
        feeder_times[i].hour = (uint8_t)(6U + i * 2U);
        feeder_times[i].minute = 15U;
    }
    if (device_set_auto_feeder_params(&feeder, 1.25, feeder_times,
                                      DEVICE_MAX_FEED_TIMES) < 0 ||
        device_set_auto_feeder_schedule(
            &feeder, (struct device_time_point){ 8U, 15U }, 2.35) < 0 ||
        device_auto_feeder_feed_now(&feeder, 0.75) < 0) {
        fprintf(stderr, "Failed setting up AUTO_FEEDER for GET_INFO tests\n");
        return -1;
    }

    if (auth_session_authenticate(&env_session, app_id, "envPw1",
                                  env_sensor.password) != 1 ||
        auth_session_authenticate(&pump_session, app_id, "pumpPw1",
                                  pump.password) != 1 ||
        auth_session_authenticate(&aerator_session, app_id, "aerPw1",
                                  aerator.password) != 1 ||
        auth_session_authenticate(&ph_session, app_id, "phPw1",
                                  ph_balancer.password) != 1 ||
        auth_session_authenticate(&feeder_session, app_id, "feedPw1",
                                  feeder.password) != 1) {
        fprintf(stderr, "Failed authenticating GET_INFO test sessions\n");
        return -1;
    }

    /* Codec & unauthenticated checks */
    if (control_build_get_info_request(app_id, env_session.token,
                                       request, sizeof(request),
                                       &request_len) < 0 ||
        !control_is_command(request, request_len) ||
        control_parse_request(request, request_len, &parsed_req) < 0 ||
        parsed_req.type != CONTROL_CMD_GET_INFO ||
        control_handle_message(&env_sensor, &unauthenticated, request,
                               request_len, reply, sizeof(reply),
                               &reply_len) != 0 ||
        strcmp(reply, "ERR|UNAUTHENTICATED") != 0) {
        fprintf(stderr, "GET_INFO codec or unauth rejection failed\n");
        return -1;
    }

    int extra_n = snprintf(request, sizeof(request), "GET_INFO %s %s EXTRA",
                           app_id, env_session.token);
    if (extra_n <= 0 ||
        control_parse_request(request, (size_t)extra_n, &parsed_req) == 0) {
        fprintf(stderr, "GET_INFO with extra token was accepted\n");
        return -1;
    }

    /* 1. ENV_SENSOR */
    if (control_build_get_info_request(app_id, env_session.token,
                                       request, sizeof(request),
                                       &request_len) < 0 ||
        control_handle_message(&env_sensor, &env_session, request, request_len,
                               reply, sizeof(reply), &reply_len) != 1 ||
        control_parse_info_response(reply, reply_len, &info) < 0 ||
        info.type != DEVICE_TYPE_ENV_SENSOR ||
        strcmp(info.id, "SEN-INFO-01") != 0 ||
        strcmp(info.name, "Pond 1 Env Sensor") != 0 ||
        !info.is_on || info.tcp_port != 9001U ||
        !doubles_close(info.params.env_sensor.salinity_ppt, 22.35) ||
        !doubles_close(info.params.env_sensor.oxygen_mg_l, 7.15) ||
        !doubles_close(info.params.env_sensor.ph, 7.82) ||
        control_format_device_info(&info, formatted, sizeof(formatted)) < 0 ||
        strstr(formatted, "22.35 ppt") == NULL) {
        fprintf(stderr, "GET_INFO ENV_SENSOR check failed\n");
        return -1;
    }

    /* 2. WATER_PUMP */
    if (control_build_get_info_request(app_id, pump_session.token,
                                       request, sizeof(request),
                                       &request_len) < 0 ||
        control_handle_message(&pump, &pump_session, request, request_len,
                               reply, sizeof(reply), &reply_len) != 1 ||
        control_parse_info_response(reply, reply_len, &info) < 0 ||
        info.type != DEVICE_TYPE_WATER_PUMP || !info.is_on ||
        !doubles_close(info.params.water_pump.flow_rate_m3_per_h, 15.75) ||
        !doubles_close(info.params.water_pump.duration_hours, 3.25) ||
        control_format_device_info(&info, formatted, sizeof(formatted)) < 0 ||
        strstr(formatted, "15.75 m3/h") == NULL) {
        fprintf(stderr, "GET_INFO WATER_PUMP check failed\n");
        return -1;
    }

    /* 3. AERATOR */
    if (control_build_get_info_request(app_id, aerator_session.token,
                                       request, sizeof(request),
                                       &request_len) < 0 ||
        control_handle_message(&aerator, &aerator_session, request, request_len,
                               reply, sizeof(reply), &reply_len) != 1 ||
        control_parse_info_response(reply, reply_len, &info) < 0 ||
        info.type != DEVICE_TYPE_AERATOR || info.is_on ||
        !doubles_close(info.params.aerator.speed_rpm, 185.5) ||
        info.params.aerator.schedule_count != 2U ||
        info.params.aerator.schedules[0].start.minute != 15U ||
        info.params.aerator.schedules[1].end.hour != 20U ||
        control_format_device_info(&info, formatted, sizeof(formatted)) < 0 ||
        strstr(formatted, "05:15-07:45") == NULL) {
        fprintf(stderr, "GET_INFO AERATOR check failed\n");
        return -1;
    }

    /* 4. PH_BALANCER */
    if (control_build_get_info_request(app_id, ph_session.token,
                                       request, sizeof(request),
                                       &request_len) < 0 ||
        control_handle_message(&ph_balancer, &ph_session, request, request_len,
                               reply, sizeof(reply), &reply_len) != 1 ||
        control_parse_info_response(reply, reply_len, &info) < 0 ||
        info.type != DEVICE_TYPE_PH_BALANCER ||
        !doubles_close(info.params.ph_balancer.lime_kg, 4.2) ||
        !doubles_close(info.params.ph_balancer.ph_min, 6.85) ||
        !doubles_close(info.params.ph_balancer.current_ph, 6.72) ||
        control_format_device_info(&info, formatted, sizeof(formatted)) < 0 ||
        strstr(formatted, "4.20 kg") == NULL) {
        fprintf(stderr, "GET_INFO PH_BALANCER check failed\n");
        return -1;
    }

    /* 5. AUTO_FEEDER (8 schedules + manual feed) over socketpair framing */
    if (socketpair(AF_UNIX, SOCK_STREAM, 0, sockets) < 0) {
        perror("socketpair");
        return -1;
    }
    if (control_build_get_info_request(app_id, feeder_session.token,
                                       request, sizeof(request),
                                       &request_len) < 0 ||
        tcp_send_message(sockets[0], request, (uint32_t)request_len) < 0 ||
        tcp_receive_message(sockets[1], &wire_msg, &wire_len) != 1 ||
        control_handle_message(&feeder, &feeder_session, wire_msg, wire_len,
                               reply, sizeof(reply), &reply_len) != 1 ||
        tcp_send_message(sockets[1], reply, (uint32_t)reply_len) < 0) {
        free(wire_msg);
        close(sockets[0]);
        close(sockets[1]);
        fprintf(stderr, "GET_INFO AUTO_FEEDER framing exchange failed\n");
        return -1;
    }
    free(wire_msg);
    wire_msg = NULL;
    if (tcp_receive_message(sockets[0], &wire_msg, &wire_len) != 1 ||
        control_parse_info_response(wire_msg, wire_len, &info) < 0 ||
        info.type != DEVICE_TYPE_AUTO_FEEDER ||
        info.params.auto_feeder.feed_time_count != DEVICE_MAX_FEED_TIMES ||
        !doubles_close(info.params.auto_feeder.feed_amounts_kg[1], 2.35) ||
        info.params.auto_feeder.manual_feed_count != 1U ||
        !doubles_close(info.params.auto_feeder.last_manual_feed_kg, 0.75) ||
        control_format_device_info(&info, formatted, sizeof(formatted)) < 0 ||
        strstr(formatted, "08:15 (2.35 kg)") == NULL) {
        free(wire_msg);
        close(sockets[0]);
        close(sockets[1]);
        fprintf(stderr, "GET_INFO AUTO_FEEDER response check failed\n");
        return -1;
    }
    free(wire_msg);
    close(sockets[0]);
    close(sockets[1]);

    /* Negative response parsing checks */
    for (size_t i = 0;
         i < sizeof(bad_responses) / sizeof(bad_responses[0]); ++i) {
        if (control_parse_info_response(bad_responses[i],
                                        strlen(bad_responses[i]), &info) == 0) {
            fprintf(stderr, "Malformed GET_INFO response %zu was accepted\n",
                    i);
            return -1;
        }
    }

    control_device_info_clear(&info);
    control_request_clear(&parsed_req);
    auth_session_revoke(&env_session);
    auth_session_revoke(&pump_session);
    auth_session_revoke(&aerator_session);
    auth_session_revoke(&ph_session);
    auth_session_revoke(&feeder_session);
    return 0;
}

int main(void)
{
    if (test_device_power_and_password_helpers() < 0 ||
        test_control_codec() < 0 ||
        test_authenticated_execution_flow() < 0 ||
        test_stream_framing_integration() < 0 ||
        test_parameter_setup_commands() < 0 ||
        test_auto_feeder_setup_commands() < 0 ||
        test_direct_device_controls() < 0 ||
        test_get_info_all_device_types() < 0) {
        return EXIT_FAILURE;
    }

    puts("All device control and password change tests passed.");
    return EXIT_SUCCESS;
}
