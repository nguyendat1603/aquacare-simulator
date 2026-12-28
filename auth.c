#define _DEFAULT_SOURCE
#include "auth.h"

#include <errno.h>
#include <stdint.h>
#include <string.h>
#include <sys/random.h>

#define AUTH_RANDOM_BYTES 32U
#define AUTH_APPLICATION_RANDOM_BYTES 16U

/* Đọc đủ length byte ngẫu nhiên từ getrandom() (tự thử lại khi EINTR); trả về 0 nếu thành công, -1 nếu lỗi. */
static int fill_random(void *buffer, size_t length)
{
    unsigned char *bytes = buffer;
    size_t received = 0;

    while (received < length) {
        ssize_t result = getrandom(bytes + received, length - received, 0);

        if (result > 0) {
            received += (size_t)result;
        } else if (result < 0 && errno == EINTR) {
            continue;
        } else {
            if (result == 0) {
                errno = EIO;
            }
            return -1;
        }
    }

    return 0;
}

/* Chuyển mảng byte nhị phân sang chuỗi hex chữ thường có ký tự kết thúc null. */
static void encode_hex(const unsigned char *bytes, size_t length, char *output)
{
    static const char digits[] = "0123456789abcdef";

    for (size_t i = 0; i < length; ++i) {
        output[i * 2U] = digits[bytes[i] >> 4];
        output[i * 2U + 1U] = digits[bytes[i] & 0x0fU];
    }
    output[length * 2U] = '\0';
}

/* Kiểm tra chuỗi khác NULL, đúng expected_length và chỉ chứa ký tự thập lục phân; trả về 1 hoặc 0. */
static int hex_string_is_valid(const char *text, size_t expected_length)
{
    if (text == NULL || strlen(text) != expected_length) {
        return 0;
    }
    for (size_t i = 0; i < expected_length; ++i) {
        unsigned char ch = (unsigned char)text[i];

        if (!((ch >= '0' && ch <= '9') ||
              (ch >= 'a' && ch <= 'f') ||
              (ch >= 'A' && ch <= 'F'))) {
            return 0;
        }
    }
    return 1;
}

/* So sánh hai chuỗi theo thời gian hằng để tránh tấn công kênh kề; trả về 1 nếu giống hệt, 0 nếu khác. */
static int constant_time_equal(const char *lhs, const char *rhs, size_t length)
{
    unsigned char difference = 0;

    for (size_t i = 0; i < length; ++i) {
        difference |= (unsigned char)lhs[i] ^ (unsigned char)rhs[i];
    }
    return difference == 0;
}

/* Sinh 16 byte ngẫu nhiên và mã hóa thành application_id dạng hex 32 ký tự; trả về 0 hoặc -1. */
int auth_application_id_generate(
    char application_id[AUTH_APPLICATION_ID_LENGTH + 1])
{
    unsigned char random_bytes[AUTH_APPLICATION_RANDOM_BYTES];

    if (application_id == NULL) {
        errno = EINVAL;
        return -1;
    }
    if (fill_random(random_bytes, sizeof(random_bytes)) < 0) {
        memset(random_bytes, 0, sizeof(random_bytes));
        return -1;
    }

    encode_hex(random_bytes, sizeof(random_bytes), application_id);
    memset(random_bytes, 0, sizeof(random_bytes));
    return 0;
}

/* Tách và xác thực yêu cầu "AUTH <app_id> <password>"; trả về 0 nếu hợp lệ, -1 nếu lỗi hoặc sai định dạng. */
int auth_parse_request(const void *message, size_t length,
                       char application_id[AUTH_APPLICATION_ID_LENGTH + 1],
                       char password[DEVICE_PASSWORD_MAX_LEN])
{
    const unsigned char *bytes = message;
    char parsed_application_id[AUTH_APPLICATION_ID_LENGTH + 1];
    size_t password_length;
    size_t password_offset = 5U + AUTH_APPLICATION_ID_LENGTH + 1U;

    if (message == NULL || application_id == NULL || password == NULL ||
        length < password_offset + 1U || length > AUTH_REQUEST_MAX_LENGTH ||
        memchr(message, '\0', length) != NULL ||
        memcmp(bytes, "AUTH ", 5U) != 0 ||
        bytes[5U + AUTH_APPLICATION_ID_LENGTH] != ' ') {
        return -1;
    }

    password_length = length - password_offset;
    memcpy(parsed_application_id, bytes + 5U, AUTH_APPLICATION_ID_LENGTH);
    parsed_application_id[AUTH_APPLICATION_ID_LENGTH] = '\0';
    if (!hex_string_is_valid(parsed_application_id,
                             AUTH_APPLICATION_ID_LENGTH) ||
        password_length >= DEVICE_PASSWORD_MAX_LEN ||
        memchr(bytes + password_offset, ' ', password_length) != NULL ||
        memchr(bytes + password_offset, '\t', password_length) != NULL ||
        memchr(bytes + password_offset, '\r', password_length) != NULL ||
        memchr(bytes + password_offset, '\n', password_length) != NULL) {
        return -1;
    }

    memcpy(application_id, parsed_application_id,
           sizeof(parsed_application_id));
    memcpy(password, bytes + password_offset, password_length);
    password[password_length] = '\0';
    if (!device_password_is_valid(password)) {
        memset(password, 0, DEVICE_PASSWORD_MAX_LEN);
        memset(application_id, 0, AUTH_APPLICATION_ID_LENGTH + 1U);
        return -1;
    }
    return 0;
}

/* Kiểm tra token có phải chuỗi hex đúng độ dài AUTH_TOKEN_LENGTH hay không; trả về 1 hoặc 0. */
int auth_token_is_valid(const char *token)
{
    return hex_string_is_valid(token, AUTH_TOKEN_LENGTH);
}

/* Thu hồi phiên cũ, đối chiếu mật khẩu và sinh token 32 byte mới nếu đúng; trả về 1 (thành công), 0 (sai), -1 (lỗi). */
int auth_session_authenticate(struct auth_session *session,
                              const char *application_id,
                              const char *password,
                              const char *expected_password)
{
    unsigned char random_bytes[AUTH_RANDOM_BYTES];
    char token[AUTH_TOKEN_LENGTH + 1];

    if (session == NULL) {
        errno = EINVAL;
        return -1;
    }

    auth_session_revoke(session);
    if (!hex_string_is_valid(application_id, AUTH_APPLICATION_ID_LENGTH) ||
        !device_password_is_valid(password) ||
        !device_password_is_valid(expected_password) ||
        strcmp(password, expected_password) != 0) {
        return 0;
    }
    if (fill_random(random_bytes, sizeof(random_bytes)) < 0) {
        memset(random_bytes, 0, sizeof(random_bytes));
        return -1;
    }

    encode_hex(random_bytes, sizeof(random_bytes), token);
    memcpy(session->application_id, application_id,
           AUTH_APPLICATION_ID_LENGTH + 1U);
    memcpy(session->token, token, sizeof(token));
    session->authenticated = 1;
    memset(random_bytes, 0, sizeof(random_bytes));
    memset(token, 0, sizeof(token));
    return 1;
}

/* Đối chiếu application_id và token với phiên đang xác thực theo thời gian hằng; trả về 1 nếu hợp lệ, 0 nếu không. */
int auth_session_validate(const struct auth_session *session,
                          const char *application_id,
                          const char *token)
{
    if (session == NULL || !session->authenticated ||
        !hex_string_is_valid(application_id, AUTH_APPLICATION_ID_LENGTH) ||
        !auth_token_is_valid(token)) {
        return 0;
    }

    return constant_time_equal(session->application_id, application_id,
                               AUTH_APPLICATION_ID_LENGTH) &&
           constant_time_equal(session->token, token, AUTH_TOKEN_LENGTH);
}

/* Xóa sạch trạng thái phiên, mã ứng dụng và token về 0 để vô hiệu hóa phiên. */
void auth_session_revoke(struct auth_session *session)
{
    if (session != NULL) {
        memset(session, 0, sizeof(*session));
    }
}
