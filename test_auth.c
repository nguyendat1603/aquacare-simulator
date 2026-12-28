#define _POSIX_C_SOURCE 200809L
#include "auth.h"
#include "tcp_stream.h"

#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define CONCURRENT_SESSIONS 8

struct concurrent_auth_args {
    struct auth_session session;
    char application_id[AUTH_APPLICATION_ID_LENGTH + 1];
    int result;
};

/* Kiểm thử tạo ID ứng dụng, xác thực mật khẩu, kiểm tra token và thu hồi phiên. */
static int test_authentication_and_token_validation(void)
{
    struct auth_session session = { 0 };
    char application_id[AUTH_APPLICATION_ID_LENGTH + 1];
    char other_application_id[AUTH_APPLICATION_ID_LENGTH + 1];
    int result;

    if (auth_application_id_generate(application_id) < 0 ||
        auth_application_id_generate(other_application_id) < 0 ||
        strcmp(application_id, other_application_id) == 0) {
        perror("auth_application_id_generate");
        return -1;
    }

    result = auth_session_authenticate(&session, application_id,
                                       "unit-test-password",
                                       "unit-test-password");
    if (result != 1 || !auth_token_is_valid(session.token) ||
        !auth_session_validate(&session, application_id, session.token)) {
        fprintf(stderr, "Correct password did not authenticate\n");
        return -1;
    }
    if (auth_session_validate(&session, application_id, "invalid-token") ||
        auth_session_validate(&session, other_application_id, session.token)) {
        fprintf(stderr, "Invalid or foreign token was accepted\n");
        return -1;
    }

    auth_session_revoke(&session);
    if (auth_session_validate(&session, application_id, "invalid-token")) {
        fprintf(stderr, "Unauthenticated session was accepted\n");
        return -1;
    }
    result = auth_session_authenticate(&session, application_id,
                                       "wrong-password",
                                       "unit-test-password");
    if (result != 0 || session.authenticated) {
        fprintf(stderr, "Wrong password was accepted\n");
        return -1;
    }

    if (auth_session_authenticate(&session, application_id,
                                  "unit-test-password",
                                  "unit-test-password") != 1) {
        fprintf(stderr, "Re-authentication failed\n");
        return -1;
    }
    auth_session_revoke(&session);
    if (auth_session_validate(&session, application_id, session.token)) {
        fprintf(stderr, "Revoked token was accepted\n");
        return -1;
    }
    return 0;
}

/* Kiểm thử tách và phân tích gói tin AUTH bị phân mảnh qua bộ phân tích TCP. */
static int test_fragmented_auth_request(void)
{
    struct tcp_message_parser parser = { 0 };
    char application_id[AUTH_APPLICATION_ID_LENGTH + 1];
    char password[DEVICE_PASSWORD_MAX_LEN] = { 0 };
    char request[AUTH_REQUEST_MAX_LENGTH + 1];
    size_t frame_length = 0;
    void *frame = NULL;
    void *message = NULL;
    uint32_t message_length = 0;
    size_t consumed = 0;
    int result = -1;
    int request_length;

    if (auth_application_id_generate(application_id) < 0) {
        perror("auth_application_id_generate");
        goto cleanup;
    }
    request_length = snprintf(request, sizeof(request), "AUTH %s %s",
                              application_id, "unit-test-password");
    if (request_length < 0 ||
        (size_t)request_length >= sizeof(request) ||
        tcp_encode_message(request, (uint32_t)request_length,
                           &frame, &frame_length) < 0) {
        perror("tcp_encode_message");
        goto cleanup;
    }

    if (tcp_message_parser_feed(&parser, frame, 3U, &consumed,
                                &message, &message_length) != 0 ||
        consumed != 3U || message != NULL) {
        fprintf(stderr, "Fragmented auth header was not retained\n");
        goto cleanup;
    }
    if (tcp_message_parser_feed(&parser, (const char *)frame + 3U,
                                frame_length - 3U, &consumed,
                                &message, &message_length) != 1 ||
        consumed != frame_length - 3U ||
        message_length != (uint32_t)request_length ||
        auth_parse_request(message, message_length,
                           application_id, password) < 0 ||
        strcmp(password, "unit-test-password") != 0) {
        fprintf(stderr, "Fragmented auth request was not decoded\n");
        goto cleanup;
    }

    result = 0;

cleanup:
    if (message != NULL) {
        memset(message, 0, message_length);
    }
    free(message);
    free(frame);
    memset(password, 0, sizeof(password));
    tcp_message_parser_destroy(&parser);
    return result;
}

/* Luồng phụ tạo ID ứng dụng, xác thực phiên độc lập và ghi nhận kết quả. */
static void *authenticate_concurrently(void *argument)
{
    struct concurrent_auth_args *args = argument;

    args->result = -1;
    if (auth_application_id_generate(args->application_id) < 0 ||
        auth_session_authenticate(&args->session, args->application_id,
                                  "unit-test-password",
                                  "unit-test-password") != 1 ||
        !auth_session_validate(&args->session, args->application_id,
                               args->session.token)) {
        return NULL;
    }
    args->result = 0;
    return NULL;
}

/* Kiểm thử nhiều luồng xác thực đồng thời tạo ra các phiên và token tách biệt. */
static int test_independent_concurrent_sessions(void)
{
    struct concurrent_auth_args args[CONCURRENT_SESSIONS] = { 0 };
    pthread_t threads[CONCURRENT_SESSIONS];
    size_t started = 0;
    size_t joined = 0;
    int result = -1;

    for (size_t i = 0; i < CONCURRENT_SESSIONS; ++i) {
        if (pthread_create(&threads[i], NULL, authenticate_concurrently,
                           &args[i]) != 0) {
            fprintf(stderr, "pthread_create failed\n");
            goto cleanup;
        }
        ++started;
    }
    for (size_t i = 0; i < started; ++i) {
        pthread_join(threads[i], NULL);
        ++joined;
        if (args[i].result != 0) {
            fprintf(stderr, "Concurrent authentication failed\n");
            goto cleanup;
        }
    }
    for (size_t i = 0; i < CONCURRENT_SESSIONS; ++i) {
        for (size_t j = i + 1U; j < CONCURRENT_SESSIONS; ++j) {
            if (strcmp(args[i].application_id, args[j].application_id) == 0 ||
                strcmp(args[i].session.token, args[j].session.token) == 0 ||
                auth_session_validate(&args[i].session,
                                      args[j].application_id,
                                      args[j].session.token)) {
                fprintf(stderr, "Concurrent sessions were not independent\n");
                goto cleanup;
            }
        }
    }
    result = 0;

cleanup:
    for (size_t i = joined; i < started; ++i) {
        pthread_join(threads[i], NULL);
    }
    for (size_t i = 0; i < CONCURRENT_SESSIONS; ++i) {
        auth_session_revoke(&args[i].session);
    }
    return result;
}

/* Kiểm thử các trường hợp đầu vào sai, biên độ và gói tin AUTH không hợp lệ. */
static int test_negative_and_boundary_cases(void)
{
    struct auth_session session = { 0 };
    char app_id[AUTH_APPLICATION_ID_LENGTH + 1];
    char parsed_app[AUTH_APPLICATION_ID_LENGTH + 1];
    char parsed_pw[DEVICE_PASSWORD_MAX_LEN];
    char req[AUTH_REQUEST_MAX_LENGTH + 32];
    char bad_token[AUTH_TOKEN_LENGTH + 1];
    int n;

    if (auth_application_id_generate(NULL) != -1 ||
        auth_application_id_generate(app_id) < 0 ||
        auth_session_authenticate(NULL, app_id, "pw", "pw") != -1 ||
        auth_session_authenticate(&session, "bad-app", "pw", "pw") != 0 ||
        auth_session_authenticate(&session, app_id, "", "pw") != 0 ||
        auth_session_authenticate(&session, app_id, "pw", "") != 0 ||
        auth_session_validate(NULL, app_id, "0") != 0 ||
        auth_token_is_valid(NULL) ||
        auth_token_is_valid("short") ||
        auth_token_is_valid(
            "zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz") ||
        !auth_token_is_valid(
            "0123456789ABCDEF0123456789abcdef0123456789ABCDEF0123456789abcdef")) {
        fprintf(stderr, "Auth negative validation failed\n");
        return -1;
    }

    if (auth_session_authenticate(&session, app_id, "pw1", "pw1") != 1) {
        return -1;
    }
    memcpy(bad_token, session.token, sizeof(bad_token));
    bad_token[0] = (bad_token[0] == 'a') ? 'b' : 'a';
    if (auth_session_validate(&session, app_id, bad_token) != 0) {
        fprintf(stderr, "Mismatched token of valid length was accepted\n");
        return -1;
    }
    auth_session_revoke(&session);
    auth_session_revoke(NULL);

    /* auth_parse_request negative cases */
    if (auth_parse_request(NULL, 10U, parsed_app, parsed_pw) == 0 ||
        auth_parse_request("AUTH", 4U, parsed_app, parsed_pw) == 0 ||
        auth_parse_request("NOPE 0123456789abcdef0123456789abcdef pw", 40U,
                           parsed_app, parsed_pw) == 0 ||
        auth_parse_request("AUTH 0123456789abcdef0123456789abcdefXpw", 40U,
                           parsed_app, parsed_pw) == 0 ||
        auth_parse_request("AUTH gggggggggggggggggggggggggggggggg pw", 40U,
                           parsed_app, parsed_pw) == 0) {
        fprintf(stderr, "Malformed AUTH prefix/app_id accepted\n");
        return -1;
    }
    n = snprintf(req, sizeof(req), "AUTH %s bad pw", app_id);
    if (n <= 0 || auth_parse_request(req, (size_t)n, parsed_app, parsed_pw) == 0) {
        fprintf(stderr, "AUTH with space in password accepted\n");
        return -1;
    }
    n = snprintf(req, sizeof(req), "AUTH %s bad|pw", app_id);
    if (n <= 0 || auth_parse_request(req, (size_t)n, parsed_app, parsed_pw) == 0) {
        fprintf(stderr, "AUTH with pipe in password accepted\n");
        return -1;
    }
    n = snprintf(req, sizeof(req), "AUTH %s pw", app_id);
    req[5] = '\0';
    if (n <= 0 || auth_parse_request(req, (size_t)n, parsed_app, parsed_pw) == 0) {
        fprintf(stderr, "AUTH with embedded NUL accepted\n");
        return -1;
    }

    return 0;
}

/* Chạy toàn bộ các ca kiểm thử xác thực và quản lý phiên. */
int main(void)
{
    if (test_authentication_and_token_validation() < 0 ||
        test_fragmented_auth_request() < 0 ||
        test_independent_concurrent_sessions() < 0 ||
        test_negative_and_boundary_cases() < 0) {
        return EXIT_FAILURE;
    }

    puts("All authentication tests passed.");
    return EXIT_SUCCESS;
}
