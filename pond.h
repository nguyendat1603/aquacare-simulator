#ifndef AQUACARE_POND_H
#define AQUACARE_POND_H

#include "auth.h"
#include "device.h"
#include "discovery.h"

#include <arpa/inet.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>

#define POND_ID_MAX_LEN 32
#define POND_NAME_MAX_LEN 64
#define POND_SPECIES_MAX_LEN 64
#define POND_LOCATION_MAX_LEN 64
#define POND_MAX_PONDS 32U
#define POND_MAX_DEVICES 32U
#define POND_DEFAULT_STORE_PATH "aquacare_ponds.db"

struct pond_device_entry {
    enum device_type type;
    char id[DEVICE_ID_MAX_LEN];
    char name[DEVICE_NAME_MAX_LEN];
    char ip_address[INET_ADDRSTRLEN];
    uint16_t tcp_port;
    bool last_known_on;
};

struct aquacare_pond {
    char id[POND_ID_MAX_LEN];
    char name[POND_NAME_MAX_LEN];
    char species[POND_SPECIES_MAX_LEN];
    char location[POND_LOCATION_MAX_LEN];
    double area_m2;
    double depth_m;
    double target_salinity_ppt;
    double target_oxygen_mg_l;
    double target_ph_min;
    double target_ph_max;
    struct pond_device_entry devices[POND_MAX_DEVICES];
    size_t device_count;
};

struct pond_registry {
    char app_id[AUTH_APPLICATION_ID_LENGTH + 1];
    struct aquacare_pond ponds[POND_MAX_PONDS];
    size_t pond_count;
};

/* Kiểm tra mã định danh ao có hợp lệ (chỉ gồm chữ, số, '_', '-' và đúng độ dài). */
int pond_id_is_valid(const char *id);
/* Kiểm tra chuỗi văn bản của ao hợp lệ (ASCII in được, không rỗng, không chứa '|'). */
int pond_text_is_valid(const char *text, size_t max_len);
/* Sinh mã định danh ao ngẫu nhiên theo định dạng PND-XXXXXXXX-XXXX. */
int pond_generate_id(char *out_id, size_t out_size);

/* Khởi tạo danh bạ ao rỗng và sinh mã application_id mới. */
int pond_registry_init(struct pond_registry *registry);
/* Kiểm tra toàn bộ thông tin, ngưỡng mục tiêu và danh sách thiết bị của một ao. */
int pond_validate(const struct aquacare_pond *pond);

/* Thêm ao mới vào danh bạ với ngưỡng nước mặc định và trả về chỉ số qua out_index. */
int pond_registry_add(struct pond_registry *registry,
                      const char *custom_id,
                      const char *name,
                      const char *species,
                      const char *location,
                      double area_m2,
                      double depth_m,
                      size_t *out_index);

/* Tìm ao theo mã pond_id và trả về con trỏ có thể chỉnh sửa (hoặc NULL nếu không thấy). */
struct aquacare_pond *pond_registry_find(struct pond_registry *registry,
                                         const char *pond_id);
/* Tìm ao theo mã pond_id và trả về con trỏ chỉ đọc (hoặc NULL nếu không thấy). */
const struct aquacare_pond *pond_registry_find_const(
    const struct pond_registry *registry,
    const char *pond_id);

/* Cập nhật tên, loài nuôi, vị trí, diện tích và độ sâu của ao đã tồn tại. */
int pond_registry_update_info(struct pond_registry *registry,
                              const char *pond_id,
                              const char *name,
                              const char *species,
                              const char *location,
                              double area_m2,
                              double depth_m);

/* Cập nhật các ngưỡng mục tiêu độ mặn, oxy hòa tan và pH cho ao. */
int pond_registry_set_targets(struct pond_registry *registry,
                              const char *pond_id,
                              double target_salinity_ppt,
                              double target_oxygen_mg_l,
                              double target_ph_min,
                              double target_ph_max);

/* Xóa ao theo mã pond_id khỏi danh bạ và dồn các phần tử còn lại. */
int pond_registry_remove(struct pond_registry *registry, const char *pond_id);

/* Thêm thiết bị vào ao; trả 0 nếu thêm mới, 1 nếu cập nhật trong cùng ao, -1 nếu lỗi (errno=EEXIST nếu đã thuộc ao khác). */
int pond_add_device(struct pond_registry *registry,
                    const char *pond_id,
                    const struct discovered_device *device);

/* Xóa thiết bị khỏi ao theo pond_id và device_id. */
int pond_remove_device(struct pond_registry *registry,
                       const char *pond_id,
                       const char *device_id);

/* Tìm thiết bị trong toàn bộ danh bạ ao và trả kèm con trỏ ao sở hữu qua out_pond. */
const struct pond_device_entry *pond_find_device_in_registry(
    const struct pond_registry *registry,
    const char *device_id,
    const struct aquacare_pond **out_pond);

/* Định dạng thông tin chi tiết và danh sách thiết bị của ao vào bộ đệm văn bản. */
int pond_format_summary(const struct aquacare_pond *pond,
                        char *buffer,
                        size_t buffer_size);
/* In bảng tóm tắt tất cả các ao trong danh bạ ra luồng stream chỉ định. */
void pond_registry_print_table(const struct pond_registry *registry,
                               FILE *stream);

/* Lưu danh bạ ao và thiết bị xuống tệp bằng cách ghi tệp tạm rồi đổi tên an toàn. */
int pond_registry_save(const struct pond_registry *registry,
                       const char *file_path);
/* Đọc và kiểm tra toàn vẹn danh bạ ao cùng thiết bị từ tệp lưu trữ. */
int pond_registry_load(struct pond_registry *registry,
                       const char *file_path);

#endif
