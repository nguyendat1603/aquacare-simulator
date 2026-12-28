#ifndef AQUACARE_DEVICE_SESSION_H
#define AQUACARE_DEVICE_SESSION_H

#include "device.h"
#include "device_connection.h"

#include <stddef.h>

/* Đọc một dòng từ stdin; trả 1 nếu thành công, 0 nếu EOF, -1 nếu lỗi, -2 nếu dòng quá dài. */
int device_session_read_fd_line(char *buffer, size_t buffer_size);
/* Loại bỏ khoảng trắng ở đầu và cuối chuỗi ngay tại chỗ. */
void device_session_trim_whitespace(char *text);
/* Tách dòng văn bản thành các token cách nhau bởi khoảng trắng và trả về số lượng token. */
size_t device_session_split_tokens(char *line,
                                   char **tokens,
                                   size_t max_tokens);
/* In lời nhắc và đọc mật khẩu từ stdin (ẩn ký tự khi chạy trên terminal); trả 0 nếu hợp lệ. */
int device_session_read_password(const char *prompt,
                                 char password[DEVICE_PASSWORD_MAX_LEN]);
/* Chạy vòng lặp tương tác điều khiển thiết bị qua phiên kết nối đã xác thực. */
int device_session_run(struct device_connection *connection);

#endif
