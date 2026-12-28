#ifndef AQUACARE_DEVICE_CONNECTION_H
#define AQUACARE_DEVICE_CONNECTION_H

#include "auth.h"
#include "discovery.h"

enum device_connection_state {
    DEVICE_CONNECTION_DISCONNECTED = 0,
    DEVICE_CONNECTION_CONNECTING,
    DEVICE_CONNECTION_TCP_CONNECTED,
    DEVICE_CONNECTION_AUTHENTICATING,
    DEVICE_CONNECTION_CONNECTED,
    DEVICE_CONNECTION_FAILED
};

struct device_connection {
    struct discovered_device device;
    enum device_connection_state state;
    int socket_fd;
    char application_id[AUTH_APPLICATION_ID_LENGTH + 1];
    char token[AUTH_TOKEN_LENGTH + 1];
};

/* Khởi tạo cấu trúc kết nối thiết bị về trạng thái ngắt kết nối ban đầu. */
void device_connection_init(struct device_connection *connection);
/* Trả về chuỗi tên mô tả trạng thái kết nối thiết bị tương ứng. */
const char *device_connection_state_name(enum device_connection_state state);
/* Mở kết nối TCP có timeout, xác minh INFO và xác thực thiết bị bằng mật khẩu. */
int device_connection_open(struct device_connection *connection,
                           const struct discovered_device *device,
                           const char *password,
                           int timeout_ms);
/* Kiểm tra kết nối phía thiết bị còn sống và không gửi dữ liệu ngoài giao thức; trả 0 nếu ổn, -1 nếu lỗi. */
int device_connection_check_peer(struct device_connection *connection);
/* Đóng socket, xóa dữ liệu phiên và chuyển kết nối về trạng thái ngắt kết nối. */
void device_connection_close(struct device_connection *connection);

#endif
