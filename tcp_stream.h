#ifndef TCP_STREAM_H
#define TCP_STREAM_H

#include <stddef.h>
#include <stdint.h>

#define TCP_STREAM_MAX_MESSAGE_SIZE (1024U * 1024U)

struct tcp_message_parser {
    unsigned char header[4];
    size_t header_received;
    unsigned char *payload;
    uint32_t payload_length;
    size_t payload_received;
};

/* Gửi một thông điệp gồm 4 byte độ dài (big-endian) và payload; trả về 0 nếu thành công, -1 nếu lỗi (có đặt errno). */
int tcp_send_message(int socket_fd, const void *data, uint32_t length);

/* Mã hóa thông điệp thành khung có tiền tố độ dài 4 byte được cấp phát động (*frame do người gọi free()). */
int tcp_encode_message(const void *data, uint32_t length, void **frame,
                       size_t *frame_length);

/* Giải mã tăng dần các byte nhận được mà không chờ socket: trả về 1 (đủ tin, *data do người gọi free()), 0 (cần thêm byte), -1 (lỗi); cập nhật *consumed. */
int tcp_message_parser_feed(struct tcp_message_parser *parser,
                            const void *bytes, size_t byte_count,
                            size_t *consumed, void **data, uint32_t *length);
/* Giải phóng bộ nhớ payload đang giữ và đặt lại trạng thái bộ phân tích về 0. */
void tcp_message_parser_destroy(struct tcp_message_parser *parser);

/* Nhận trọn một thông điệp: trả về 1 (thành công, *data do người gọi free(); tin rỗng thì NULL và 0), 0 (đóng kết nối sạch), -1 (lỗi, có đặt errno). */
int tcp_receive_message(int socket_fd, void **data, uint32_t *length);

#endif
