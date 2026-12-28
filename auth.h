#ifndef AQUACARE_AUTH_H
#define AQUACARE_AUTH_H

#include "device.h"

#include <stddef.h>

#define AUTH_APPLICATION_ID_LENGTH 32
#define AUTH_TOKEN_LENGTH 64
#define AUTH_REQUEST_MAX_LENGTH \
    (5U + AUTH_APPLICATION_ID_LENGTH + 1U + DEVICE_PASSWORD_MAX_LEN - 1U)

struct auth_session {
    int authenticated;
    char application_id[AUTH_APPLICATION_ID_LENGTH + 1];
    char token[AUTH_TOKEN_LENGTH + 1];
};

/* Sinh ngẫu nhiên mã định danh ứng dụng dạng hex (32 ký tự); trả về 0 nếu thành công, -1 nếu lỗi. */
int auth_application_id_generate(
    char application_id[AUTH_APPLICATION_ID_LENGTH + 1]);
/* Phân tích yêu cầu dạng "AUTH <app_id> <password>" và kiểm tra hợp lệ; trả về 0 nếu hợp lệ, -1 nếu sai định dạng. */
int auth_parse_request(const void *message, size_t length,
                       char application_id[AUTH_APPLICATION_ID_LENGTH + 1],
                       char password[DEVICE_PASSWORD_MAX_LEN]);
/* Kiểm tra token có đúng độ dài và chỉ gồm ký tự hex hay không; trả về 1 nếu hợp lệ, 0 nếu không. */
int auth_token_is_valid(const char *token);
/* Xác thực mật khẩu và cấp token phiên mới: trả về 1 (thành công), 0 (sai thông tin), -1 (lỗi hệ thống/tham số). */
int auth_session_authenticate(struct auth_session *session,
                              const char *application_id,
                              const char *password,
                              const char *expected_password);
/* Kiểm tra app_id và token so với phiên hiện tại theo thời gian hằng; trả về 1 nếu khớp và còn hiệu lực, 0 nếu không. */
int auth_session_validate(const struct auth_session *session,
                          const char *application_id,
                          const char *token);
/* Thu hồi phiên xác thực bằng cách xóa sạch dữ liệu trong struct auth_session. */
void auth_session_revoke(struct auth_session *session);

#endif
