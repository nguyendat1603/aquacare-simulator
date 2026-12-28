#ifndef AQUACARE_DEVICE_H
#define AQUACARE_DEVICE_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>

#define DEVICE_ID_MAX_LEN 32
#define DEVICE_NAME_MAX_LEN 64
#define DEVICE_PASSWORD_MAX_LEN 64
#define DEVICE_MAX_SCHEDULES 8
#define DEVICE_MAX_FEED_TIMES 8
#define DEVICE_DEFAULT_PASSWORD "aquacare123"
#define DEVICE_DEFAULT_TCP_PORT 9000
#define DEVICE_DEFAULT_DISCOVERY_PORT 9100

enum device_type {
    DEVICE_TYPE_UNKNOWN = 0,
    DEVICE_TYPE_ENV_SENSOR = 1,
    DEVICE_TYPE_WATER_PUMP = 2,
    DEVICE_TYPE_AERATOR = 3,
    DEVICE_TYPE_PH_BALANCER = 4,
    DEVICE_TYPE_AUTO_FEEDER = 5
};

struct device_time_point {
    uint8_t hour;
    uint8_t minute;
};

struct device_time_window {
    struct device_time_point start;
    struct device_time_point end;
};

struct env_sensor_params {
    double salinity_ppt;
    double oxygen_mg_l;
    double ph;
};

struct water_pump_params {
    double flow_rate_m3_per_h;
    double duration_hours;
};

struct aerator_params {
    double speed_rpm;
    struct device_time_window schedules[DEVICE_MAX_SCHEDULES];
    size_t schedule_count;
};

struct ph_balancer_params {
    double lime_kg;
    double ph_min;
    double current_ph;
    bool has_synced_ph;
    bool lime_dosed_for_low_ph;
    uint64_t dosing_count;
    double last_dosed_kg;
    double last_dosed_ph;
};

struct auto_feeder_params {
    double feed_kg;
    struct device_time_point feed_times[DEVICE_MAX_FEED_TIMES];
    double feed_amounts_kg[DEVICE_MAX_FEED_TIMES];
    size_t feed_time_count;
    double last_manual_feed_kg;
    uint64_t manual_feed_count;
};

union device_params {
    struct env_sensor_params env_sensor;
    struct water_pump_params water_pump;
    struct aerator_params aerator;
    struct ph_balancer_params ph_balancer;
    struct auto_feeder_params auto_feeder;
};

struct aquacare_device {
    enum device_type type;
    char id[DEVICE_ID_MAX_LEN];
    char name[DEVICE_NAME_MAX_LEN];
    char password[DEVICE_PASSWORD_MAX_LEN];
    bool is_on;
    uint16_t tcp_port;
    uint16_t discovery_port;
    union device_params params;
};

/* Chuyển mã loại thiết bị sang chuỗi định danh giao thức (ví dụ "ENV_SENSOR"). */
const char *device_type_to_string(enum device_type type);
/* Lấy tên hiển thị tiếng Anh tương ứng với loại thiết bị. */
const char *device_type_display_name(enum device_type type);
/* Lấy tiền tố mã ID theo loại thiết bị, trả về NULL nếu không hợp lệ. */
const char *device_type_id_prefix(enum device_type type);
/* Phân tích chuỗi loại thiết bị sang enum device_type (0 thành công, -1 lỗi). */
int device_type_from_string(const char *text, enum device_type *out_type);

/* Kiểm tra tính hợp lệ của ID thiết bị (trả về 1 hợp lệ, 0 không hợp lệ). */
int device_id_is_valid(const char *id);
/* Kiểm tra mật khẩu không rỗng, đủ giới hạn và chỉ chứa ký tự in được khác '|'. */
int device_password_is_valid(const char *password);
/* Kiểm tra tên thiết bị hợp lệ (1 hợp lệ, 0 không hợp lệ). */
int device_name_is_valid(const char *name);
/* Kiểm tra mốc thời gian giờ (0..23) và phút (0..59) hợp lệ. */
int device_time_point_is_valid(struct device_time_point point);
/* Kiểm tra khoảng thời gian hợp lệ với thời điểm bắt đầu nhỏ hơn kết thúc. */
int device_time_window_is_valid(struct device_time_window window);
/* Phân tích chuỗi "HH:MM" sang struct device_time_point (0 thành công, -1 lỗi). */
int device_parse_time_point(const char *text, struct device_time_point *out_point);
/* Phân tích chuỗi "HH:MM-HH:MM" sang struct device_time_window (0 thành công, -1 lỗi). */
int device_parse_time_window(const char *text, struct device_time_window *out_window);
/* Phân tích danh sách khoảng thời gian phân tách bởi dấu phẩy (0 thành công, -1 lỗi). */
int device_parse_time_window_list(const char *text,
                                  struct device_time_window *windows,
                                  size_t max_windows,
                                  size_t *out_count);

/* Sinh ngẫu nhiên mã ID thiết bị duy nhất theo tiền tố loại (0 thành công, -1 lỗi). */
int device_generate_id(enum device_type type, char *out_id, size_t out_size);
/* Khởi tạo thiết bị với cấu hình mặc định, ID, mật khẩu và cổng TCP (0 thành công, -1 lỗi). */
int device_init_default(struct aquacare_device *device,
                        enum device_type type,
                        const char *custom_id,
                        const char *custom_password,
                        uint16_t tcp_port);

/* Cập nhật tên thiết bị sau khi kiểm tra hợp lệ (0 thành công, -1 lỗi). */
int device_set_name(struct aquacare_device *device, const char *name);
/* Bật/tắt thiết bị và reset cờ châm vôi khi tắt pH balancer (0 thành công, -1 lỗi). */
int device_set_power(struct aquacare_device *device, bool is_on);
/* Đổi mật khẩu thiết bị (1 thành công, 0 sai mật khẩu cũ, -1 lỗi tham số). */
int device_change_password(struct aquacare_device *device,
                           const char *old_password,
                           const char *new_password);
/* Cập nhật thông số độ mặn, oxy hòa tan và pH cho cảm biến môi trường (0 thành công, -1 lỗi). */
int device_set_env_sensor_params(struct aquacare_device *device,
                                 double salinity_ppt,
                                 double oxygen_mg_l,
                                 double ph);
/* Cập nhật lưu lượng và thời gian chạy cho máy bơm nước (0 thành công, -1 lỗi). */
int device_set_water_pump_params(struct aquacare_device *device,
                                 double flow_rate_m3_per_h,
                                 double duration_hours);
/* Cập nhật tốc độ quay và danh sách khung giờ cho máy sục khí (0 thành công, -1 lỗi). */
int device_set_aerator_params(struct aquacare_device *device,
                              double speed_rpm,
                              const struct device_time_window *windows,
                              size_t window_count);
/* Cập nhật lượng vôi, ngưỡng pH tối thiểu và pH hiện tại cho máy cân bằng pH (0 thành công, -1 lỗi). */
int device_set_ph_balancer_params(struct aquacare_device *device,
                                  double lime_kg,
                                  double ph_min,
                                  double current_ph);
/* Đánh giá và tự động châm vôi khi pH thấp (1 đã châm, 0 không châm, -1 lỗi). */
int device_ph_balancer_evaluate_auto_lime(struct aquacare_device *device);
/* Cập nhật lượng thức ăn và danh sách giờ cho ăn cho máy cho ăn tự động (0 thành công, -1 lỗi). */
int device_set_auto_feeder_params(struct aquacare_device *device,
                                  double feed_kg,
                                  const struct device_time_point *times,
                                  size_t time_count);
/* Thêm mới hoặc cập nhật lượng thức ăn tại một mốc giờ cho ăn (0 thành công, -1 lỗi). */
int device_set_auto_feeder_schedule(struct aquacare_device *device,
                                    struct device_time_point time,
                                    double feed_kg);
/* Kiểm tra xem có lịch cho ăn đến hạn trong ngày chưa chạy không (1 đến hạn, 0 chưa, -1 lỗi). */
int device_auto_feeder_schedule_due(
    const struct aquacare_device *device,
    struct device_time_point now,
    int day_key,
    int last_fed_day[DEVICE_MAX_FEED_TIMES],
    size_t *out_schedule_index);
/* Thực hiện cho ăn thủ công ngay lập tức và tăng bộ đếm (0 thành công, -1 lỗi). */
int device_auto_feeder_feed_now(struct aquacare_device *device,
                                double feed_kg);

/* Kiểm tra toàn bộ trường dữ liệu và thông số thiết bị có hợp lệ không (0 hợp lệ, -1 lỗi). */
int device_validate(const struct aquacare_device *device);
/* Định dạng thông tin tóm tắt thiết bị thành chuỗi văn bản vào bộ đệm (0 thành công, -1 lỗi). */
int device_format_summary(const struct aquacare_device *device,
                          char *buffer,
                          size_t buffer_size);
/* In thông tin tóm tắt thiết bị ra luồng stream (mặc định stdout nếu NULL). */
void device_print_info(const struct aquacare_device *device, FILE *stream);

#endif
