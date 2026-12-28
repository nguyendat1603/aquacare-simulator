#ifndef AQUACARE_DISCOVERY_H
#define AQUACARE_DISCOVERY_H

#include "device.h"

#include <arpa/inet.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define DISCOVERY_DEFAULT_PORT DEVICE_DEFAULT_DISCOVERY_PORT
#define DISCOVERY_MULTICAST_ADDR "239.255.42.99"
#define DISCOVERY_PROTOCOL_VERSION 1
#define DISCOVERY_MAX_PACKET_SIZE 512
#define DISCOVERY_NONCE_MAX_LEN 17
#define DISCOVERY_DEFAULT_TIMEOUT_MS 1500
#define DISCOVERY_MAX_RESULTS 64

struct discovered_device {
    enum device_type type;
    char id[DEVICE_ID_MAX_LEN];
    char name[DEVICE_NAME_MAX_LEN];
    char ip_address[INET_ADDRSTRLEN];
    uint16_t tcp_port;
    bool is_on;
};

/* Tạo gói tin yêu cầu quét thiết bị kèm nonce (0 thành công, -1 lỗi). */
int discovery_build_scan_request(const char *nonce,
                                 char *buffer,
                                 size_t buffer_size,
                                 size_t *out_length);

/* Phân tích gói tin yêu cầu quét để trích xuất nonce (0 thành công, -1 lỗi). */
int discovery_parse_scan_request(const char *packet,
                                 size_t packet_length,
                                 char *out_nonce,
                                 size_t nonce_size);

/* Tạo gói tin phản hồi thông tin thiết bị cho yêu cầu quét (0 thành công, -1 lỗi). */
int discovery_build_scan_response(const struct aquacare_device *device,
                                  const char *nonce,
                                  char *buffer,
                                  size_t buffer_size,
                                  size_t *out_length);

/* Phân tích gói tin phản hồi và kiểm tra nonce mong đợi (0 thành công, -1 lỗi). */
int discovery_parse_scan_response(const char *packet,
                                  size_t packet_length,
                                  const char *expected_nonce,
                                  struct discovered_device *out_device);

/* Mở socket UDP lắng nghe broadcast/multicast ở chế độ non-blocking (trả về fd hoặc -1 lỗi). */
int discovery_listener_open(uint16_t discovery_port);

/* Đọc và phản hồi các gói tin quét đang chờ trên socket UDP (trả về số phản hồi hoặc -1 lỗi). */
int discovery_listener_handle_readable(int udp_fd,
                                       const struct aquacare_device *device);

/* Quét tìm thiết bị AquaCare qua UDP trong timeout_ms (trả về số thiết bị tìm thấy hoặc -1 lỗi). */
int discovery_scan(uint16_t discovery_port,
                   int timeout_ms,
                   const char *target_ip,
                   struct discovered_device *results,
                   size_t max_results);

#endif
