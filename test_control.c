#define _POSIX_C_SOURCE 200809L
#include "auth.h"
#include "control.h"
#include "device.h"
#include "tcp_stream.h"

#include <errno.h>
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

int main(void)
{
    if (test_device_power_and_password_helpers() < 0 ||
        test_control_codec() < 0 ||
        test_authenticated_execution_flow() < 0 ||
        test_stream_framing_integration() < 0) {
        return EXIT_FAILURE;
    }

    puts("All device control and password change tests passed.");
    return EXIT_SUCCESS;
}
