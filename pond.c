#define _POSIX_C_SOURCE 200809L
#include "pond.h"

#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#define POND_STORE_MAGIC "AQUACARE_PONDS"
#define POND_STORE_VERSION 1
#define POND_STORE_LINE_MAX 512U

/* Kiểm tra số thực hữu hạn nằm trong nửa khoảng (min_exclusive, max_inc]. */
static int is_finite_open_low(double val, double min_exclusive, double max_inc)
{
    return isfinite(val) && val > min_exclusive && val <= max_inc;
}

/* Kiểm tra số thực hữu hạn nằm trong đoạn đóng [min_val, max_val]. */
static int is_finite_closed(double val, double min_val, double max_val)
{
    return isfinite(val) && val >= min_val && val <= max_val;
}

/* Sao chép chuỗi nguồn sang bộ đệm đích kèm kiểm tra tràn độ dài. */
static int copy_str(char *dst, size_t dst_size, const char *src)
{
    size_t len;

    if (dst == NULL || src == NULL || dst_size == 0U) {
        return -1;
    }
    len = strlen(src);
    if (len >= dst_size) {
        return -1;
    }
    memcpy(dst, src, len + 1U);
    return 0;
}

/* Nối thêm chuỗi định dạng kiểu printf vào bộ đệm và cập nhật vị trí offset. */
static int append_fmt(char *buffer, size_t buffer_size, size_t *offset,
                      const char *format, ...)
{
    va_list args;
    int written;

    if (*offset >= buffer_size) {
        errno = ENOSPC;
        return -1;
    }
    va_start(args, format);
    written = vsnprintf(buffer + *offset, buffer_size - *offset, format, args);
    va_end(args);

    if (written < 0) {
        errno = EINVAL;
        return -1;
    }
    if ((size_t)written >= buffer_size - *offset) {
        errno = ENOSPC;
        return -1;
    }
    *offset += (size_t)written;
    return 0;
}

/* Kiểm tra chuỗi có đúng độ dài mong đợi và chỉ chứa ký tự thập lục phân không. */
static int hex_string_valid(const char *text, size_t expected_len)
{
    if (text == NULL || strlen(text) != expected_len) {
        return 0;
    }
    for (size_t i = 0; i < expected_len; ++i) {
        if (!isxdigit((unsigned char)text[i])) {
            return 0;
        }
    }
    return 1;
}

/* Chuyển đổi chuỗi thành số thực hữu hạn chặt chẽ và lưu vào out_value. */
static int parse_strict_double(const char *text, double *out_value)
{
    char *end = NULL;
    double value;

    if (text == NULL || text[0] == '\0' || isspace((unsigned char)text[0]) ||
        out_value == NULL) {
        return -1;
    }
    errno = 0;
    value = strtod(text, &end);
    if (errno != 0 || end == text || *end != '\0' || !isfinite(value)) {
        return -1;
    }
    *out_value = value;
    return 0;
}

/* Chuyển đổi chuỗi thuần chữ số thành số cổng TCP hợp lệ (1..65535). */
static int parse_strict_port(const char *text, uint16_t *out_port)
{
    char *end = NULL;
    unsigned long value;

    if (text == NULL || text[0] == '\0' || out_port == NULL) {
        return -1;
    }
    for (size_t i = 0; text[i] != '\0'; ++i) {
        if (!isdigit((unsigned char)text[i])) {
            return -1;
        }
    }
    errno = 0;
    value = strtoul(text, &end, 10);
    if (errno != 0 || end == text || *end != '\0' ||
        value == 0UL || value > 65535UL) {
        return -1;
    }
    *out_port = (uint16_t)value;
    return 0;
}

/* Tách dòng dữ liệu phân cách bằng dấu '|' thành các trường chuỗi. */
static int split_pipe_fields(char *line, char **fields, size_t max_fields,
                             size_t *out_count)
{
    size_t count = 0;
    char *cursor = line;

    for (;;) {
        char *sep;

        if (count >= max_fields) {
            return -1;
        }
        fields[count++] = cursor;
        sep = strchr(cursor, '|');
        if (sep == NULL) {
            break;
        }
        *sep = '\0';
        cursor = sep + 1;
    }

    *out_count = count;
    return 0;
}

/* Đọc số ngẫu nhiên 32-bit từ /dev/urandom hoặc trộn dự phòng theo thời gian và PID. */
static uint32_t read_random_u32(void)
{
    static uint32_t counter = 0;
    uint32_t value = 0;
    int fd = open("/dev/urandom", O_RDONLY);

    if (fd >= 0) {
        size_t total = 0;
        unsigned char *buf = (unsigned char *)&value;

        while (total < sizeof(value)) {
            ssize_t n = read(fd, buf + total, sizeof(value) - total);

            if (n > 0) {
                total += (size_t)n;
            } else if (n < 0 && errno == EINTR) {
                continue;
            } else {
                break;
            }
        }
        close(fd);
        if (total == sizeof(value)) {
            return value;
        }
    }

    ++counter;
    uint32_t mixed = (uint32_t)time(NULL) ^
                     ((uint32_t)getpid() * 0x9E3779B1U) ^
                     (counter * 0x85EBCA6BU);
    mixed ^= mixed >> 16;
    mixed *= 0x7FEB352DU;
    mixed ^= mixed >> 15;
    return mixed;
}

/* Kiểm tra mã định danh ao có hợp lệ (chỉ gồm chữ, số, '_', '-' và đúng độ dài). */
int pond_id_is_valid(const char *id)
{
    size_t len;

    if (id == NULL) {
        return 0;
    }
    len = strlen(id);
    if (len == 0U || len >= POND_ID_MAX_LEN) {
        return 0;
    }
    for (size_t i = 0; i < len; ++i) {
        unsigned char ch = (unsigned char)id[i];

        if (!(isalnum(ch) || ch == '_' || ch == '-')) {
            return 0;
        }
    }
    return 1;
}

/* Kiểm tra chuỗi văn bản của ao hợp lệ (ASCII in được, không rỗng, không chứa '|'). */
int pond_text_is_valid(const char *text, size_t max_len)
{
    size_t len;

    if (text == NULL || max_len < 2U) {
        return 0;
    }
    len = strlen(text);
    if (len == 0U || len >= max_len) {
        return 0;
    }
    for (size_t i = 0; i < len; ++i) {
        unsigned char ch = (unsigned char)text[i];

        if (ch < 0x20U || ch > 0x7EU || ch == '|') {
            return 0;
        }
    }
    return 1;
}

/* Sinh mã định danh ao ngẫu nhiên theo định dạng PND-XXXXXXXX-XXXX. */
int pond_generate_id(char *out_id, size_t out_size)
{
    static uint32_t sequence = 0;
    uint32_t rand_bits;
    int written;

    if (out_id == NULL || out_size == 0U) {
        errno = EINVAL;
        return -1;
    }

    sequence = (sequence + 1U) & 0xFFFFU;
    rand_bits = read_random_u32();
    written = snprintf(out_id, out_size, "PND-%08X-%04X",
                       rand_bits, (unsigned int)sequence);
    if (written < 0 || (size_t)written >= out_size) {
        errno = ENOSPC;
        return -1;
    }
    return 0;
}

/* Khởi tạo danh bạ ao rỗng và sinh mã application_id mới. */
int pond_registry_init(struct pond_registry *registry)
{
    if (registry == NULL) {
        errno = EINVAL;
        return -1;
    }
    memset(registry, 0, sizeof(*registry));
    if (auth_application_id_generate(registry->app_id) < 0) {
        return -1;
    }
    return 0;
}

/* Kiểm tra tính hợp lệ của một bản ghi thiết bị gắn với ao (loại, ID, tên, IP, cổng). */
static int device_entry_validate(const struct pond_device_entry *entry)
{
    struct in_addr addr;

    if (entry == NULL ||
        entry->type < DEVICE_TYPE_ENV_SENSOR ||
        entry->type > DEVICE_TYPE_AUTO_FEEDER ||
        !device_id_is_valid(entry->id) ||
        !device_name_is_valid(entry->name) ||
        inet_pton(AF_INET, entry->ip_address, &addr) != 1 ||
        entry->tcp_port == 0U) {
        return -1;
    }
    return 0;
}

/* Kiểm tra toàn bộ thông tin, ngưỡng mục tiêu và danh sách thiết bị của một ao. */
int pond_validate(const struct aquacare_pond *pond)
{
    if (pond == NULL ||
        !pond_id_is_valid(pond->id) ||
        !pond_text_is_valid(pond->name, POND_NAME_MAX_LEN) ||
        !pond_text_is_valid(pond->species, POND_SPECIES_MAX_LEN) ||
        !pond_text_is_valid(pond->location, POND_LOCATION_MAX_LEN) ||
        !is_finite_open_low(pond->area_m2, 0.0, 1000000.0) ||
        !is_finite_open_low(pond->depth_m, 0.0, 50.0) ||
        !is_finite_closed(pond->target_salinity_ppt, 0.0, 50.0) ||
        !is_finite_closed(pond->target_oxygen_mg_l, 0.0, 20.0) ||
        !is_finite_closed(pond->target_ph_min, 0.0, 14.0) ||
        !is_finite_closed(pond->target_ph_max, 0.0, 14.0) ||
        pond->target_ph_min > pond->target_ph_max ||
        pond->device_count > POND_MAX_DEVICES) {
        errno = EINVAL;
        return -1;
    }

    for (size_t i = 0; i < pond->device_count; ++i) {
        if (device_entry_validate(&pond->devices[i]) < 0) {
            errno = EINVAL;
            return -1;
        }
        for (size_t j = 0; j < i; ++j) {
            if (strcmp(pond->devices[i].id, pond->devices[j].id) == 0) {
                errno = EINVAL;
                return -1;
            }
        }
    }
    return 0;
}

/* Tìm ao theo mã pond_id và trả về con trỏ có thể chỉnh sửa (hoặc NULL nếu không thấy). */
struct aquacare_pond *pond_registry_find(struct pond_registry *registry,
                                         const char *pond_id)
{
    if (registry == NULL || !pond_id_is_valid(pond_id)) {
        return NULL;
    }
    for (size_t i = 0; i < registry->pond_count; ++i) {
        if (strcmp(registry->ponds[i].id, pond_id) == 0) {
            return &registry->ponds[i];
        }
    }
    return NULL;
}

/* Tìm ao theo mã pond_id và trả về con trỏ chỉ đọc (hoặc NULL nếu không thấy). */
const struct aquacare_pond *pond_registry_find_const(
    const struct pond_registry *registry,
    const char *pond_id)
{
    if (registry == NULL || !pond_id_is_valid(pond_id)) {
        return NULL;
    }
    for (size_t i = 0; i < registry->pond_count; ++i) {
        if (strcmp(registry->ponds[i].id, pond_id) == 0) {
            return &registry->ponds[i];
        }
    }
    return NULL;
}

/* Thêm ao mới vào danh bạ với ngưỡng nước mặc định và trả về chỉ số qua out_index. */
int pond_registry_add(struct pond_registry *registry,
                      const char *custom_id,
                      const char *name,
                      const char *species,
                      const char *location,
                      double area_m2,
                      double depth_m,
                      size_t *out_index)
{
    struct aquacare_pond pond;

    if (registry == NULL || registry->pond_count > POND_MAX_PONDS) {
        errno = EINVAL;
        return -1;
    }
    if (registry->pond_count == POND_MAX_PONDS) {
        errno = ENOSPC;
        return -1;
    }

    memset(&pond, 0, sizeof(pond));
    if (custom_id != NULL && custom_id[0] != '\0') {
        if (!pond_id_is_valid(custom_id)) {
            errno = EINVAL;
            return -1;
        }
        copy_str(pond.id, sizeof(pond.id), custom_id);
    } else if (pond_generate_id(pond.id, sizeof(pond.id)) < 0) {
        return -1;
    }

    if (pond_registry_find_const(registry, pond.id) != NULL) {
        errno = EEXIST;
        return -1;
    }

    if (copy_str(pond.name, sizeof(pond.name), name) < 0 ||
        copy_str(pond.species, sizeof(pond.species), species) < 0 ||
        copy_str(pond.location, sizeof(pond.location), location) < 0) {
        errno = EINVAL;
        return -1;
    }
    pond.area_m2 = area_m2;
    pond.depth_m = depth_m;
    pond.target_salinity_ppt = 20.0;
    pond.target_oxygen_mg_l = 6.5;
    pond.target_ph_min = 7.0;
    pond.target_ph_max = 8.5;

    if (pond_validate(&pond) < 0) {
        return -1;
    }

    registry->ponds[registry->pond_count] = pond;
    if (out_index != NULL) {
        *out_index = registry->pond_count;
    }
    ++registry->pond_count;
    return 0;
}

/* Cập nhật tên, loài nuôi, vị trí, diện tích và độ sâu của ao đã tồn tại. */
int pond_registry_update_info(struct pond_registry *registry,
                              const char *pond_id,
                              const char *name,
                              const char *species,
                              const char *location,
                              double area_m2,
                              double depth_m)
{
    struct aquacare_pond *pond = pond_registry_find(registry, pond_id);
    struct aquacare_pond updated;

    if (pond == NULL) {
        errno = (registry == NULL || !pond_id_is_valid(pond_id)) ?
                    EINVAL : ENOENT;
        return -1;
    }

    updated = *pond;
    if (copy_str(updated.name, sizeof(updated.name), name) < 0 ||
        copy_str(updated.species, sizeof(updated.species), species) < 0 ||
        copy_str(updated.location, sizeof(updated.location), location) < 0) {
        errno = EINVAL;
        return -1;
    }
    updated.area_m2 = area_m2;
    updated.depth_m = depth_m;

    if (pond_validate(&updated) < 0) {
        return -1;
    }

    *pond = updated;
    return 0;
}

/* Cập nhật các ngưỡng mục tiêu độ mặn, oxy hòa tan và pH cho ao. */
int pond_registry_set_targets(struct pond_registry *registry,
                              const char *pond_id,
                              double target_salinity_ppt,
                              double target_oxygen_mg_l,
                              double target_ph_min,
                              double target_ph_max)
{
    struct aquacare_pond *pond = pond_registry_find(registry, pond_id);
    struct aquacare_pond updated;

    if (pond == NULL) {
        errno = (registry == NULL || !pond_id_is_valid(pond_id)) ?
                    EINVAL : ENOENT;
        return -1;
    }

    updated = *pond;
    updated.target_salinity_ppt = target_salinity_ppt;
    updated.target_oxygen_mg_l = target_oxygen_mg_l;
    updated.target_ph_min = target_ph_min;
    updated.target_ph_max = target_ph_max;

    if (pond_validate(&updated) < 0) {
        return -1;
    }

    *pond = updated;
    return 0;
}

/* Xóa ao theo mã pond_id khỏi danh bạ và dồn các phần tử còn lại. */
int pond_registry_remove(struct pond_registry *registry, const char *pond_id)
{
    if (registry == NULL || !pond_id_is_valid(pond_id)) {
        errno = EINVAL;
        return -1;
    }

    for (size_t i = 0; i < registry->pond_count; ++i) {
        if (strcmp(registry->ponds[i].id, pond_id) == 0) {
            for (size_t j = i + 1U; j < registry->pond_count; ++j) {
                registry->ponds[j - 1U] = registry->ponds[j];
            }
            --registry->pond_count;
            memset(&registry->ponds[registry->pond_count], 0,
                   sizeof(registry->ponds[registry->pond_count]));
            return 0;
        }
    }

    errno = ENOENT;
    return -1;
}

/* Thêm thiết bị vào ao; trả 0 nếu thêm mới, 1 nếu cập nhật trong cùng ao, -1 nếu lỗi (errno=EEXIST nếu đã thuộc ao khác). */
int pond_add_device(struct pond_registry *registry,
                    const char *pond_id,
                    const struct discovered_device *device)
{
    struct aquacare_pond *target_pond;
    struct pond_device_entry entry;
    const struct aquacare_pond *owner = NULL;

    if (registry == NULL || !pond_id_is_valid(pond_id) || device == NULL) {
        errno = EINVAL;
        return -1;
    }

    target_pond = pond_registry_find(registry, pond_id);
    if (target_pond == NULL) {
        errno = ENOENT;
        return -1;
    }

    memset(&entry, 0, sizeof(entry));
    entry.type = device->type;
    if (copy_str(entry.id, sizeof(entry.id), device->id) < 0 ||
        copy_str(entry.ip_address, sizeof(entry.ip_address),
                 device->ip_address) < 0) {
        errno = EINVAL;
        return -1;
    }
    if (device->name[0] != '\0') {
        if (copy_str(entry.name, sizeof(entry.name), device->name) < 0) {
            errno = EINVAL;
            return -1;
        }
    } else {
        copy_str(entry.name, sizeof(entry.name),
                 device_type_display_name(device->type));
    }
    entry.tcp_port = device->tcp_port;
    entry.last_known_on = device->is_on;

    if (device_entry_validate(&entry) < 0) {
        errno = EINVAL;
        return -1;
    }

    if (pond_find_device_in_registry(registry, entry.id, &owner) != NULL) {
        if (owner != target_pond) {
            errno = EEXIST;
            return -1;
        }
        for (size_t i = 0; i < target_pond->device_count; ++i) {
            if (strcmp(target_pond->devices[i].id, entry.id) == 0) {
                target_pond->devices[i] = entry;
                return 1;
            }
        }
    }

    if (target_pond->device_count >= POND_MAX_DEVICES) {
        errno = ENOSPC;
        return -1;
    }

    target_pond->devices[target_pond->device_count++] = entry;
    return 0;
}

/* Xóa thiết bị khỏi ao theo pond_id và device_id. */
int pond_remove_device(struct pond_registry *registry,
                       const char *pond_id,
                       const char *device_id)
{
    struct aquacare_pond *pond = pond_registry_find(registry, pond_id);

    if (pond == NULL) {
        errno = (registry == NULL || !pond_id_is_valid(pond_id)) ?
                    EINVAL : ENOENT;
        return -1;
    }
    if (!device_id_is_valid(device_id)) {
        errno = EINVAL;
        return -1;
    }

    for (size_t i = 0; i < pond->device_count; ++i) {
        if (strcmp(pond->devices[i].id, device_id) == 0) {
            for (size_t j = i + 1U; j < pond->device_count; ++j) {
                pond->devices[j - 1U] = pond->devices[j];
            }
            --pond->device_count;
            memset(&pond->devices[pond->device_count], 0,
                   sizeof(pond->devices[pond->device_count]));
            return 0;
        }
    }

    errno = ENOENT;
    return -1;
}

/* Tìm thiết bị trong toàn bộ danh bạ ao và trả kèm con trỏ ao sở hữu qua out_pond. */
const struct pond_device_entry *pond_find_device_in_registry(
    const struct pond_registry *registry,
    const char *device_id,
    const struct aquacare_pond **out_pond)
{
    if (out_pond != NULL) {
        *out_pond = NULL;
    }
    if (registry == NULL || !device_id_is_valid(device_id)) {
        return NULL;
    }

    for (size_t i = 0; i < registry->pond_count; ++i) {
        const struct aquacare_pond *pond = &registry->ponds[i];

        for (size_t j = 0; j < pond->device_count; ++j) {
            if (strcmp(pond->devices[j].id, device_id) == 0) {
                if (out_pond != NULL) {
                    *out_pond = pond;
                }
                return &pond->devices[j];
            }
        }
    }
    return NULL;
}

/* Định dạng thông tin chi tiết và danh sách thiết bị của ao vào bộ đệm văn bản. */
int pond_format_summary(const struct aquacare_pond *pond,
                        char *buffer,
                        size_t buffer_size)
{
    size_t offset = 0;

    if (pond == NULL || buffer == NULL || buffer_size == 0U ||
        pond_validate(pond) < 0) {
        errno = EINVAL;
        return -1;
    }

    if (append_fmt(buffer, buffer_size, &offset,
                   "Pond: %s (%s)\n"
                   "  Species        : %s\n"
                   "  Location       : %s\n"
                   "  Area / Depth   : %.2f m2 / %.2f m (Volume: %.2f m3)\n"
                   "  Targets        : Salinity %.2f ppt, Oxygen %.2f mg/L, pH %.2f-%.2f\n"
                   "  Devices (%zu)    :\n",
                   pond->id,
                   pond->name,
                   pond->species,
                   pond->location,
                   pond->area_m2,
                   pond->depth_m,
                   pond->area_m2 * pond->depth_m,
                   pond->target_salinity_ppt,
                   pond->target_oxygen_mg_l,
                   pond->target_ph_min,
                   pond->target_ph_max,
                   pond->device_count) < 0) {
        return -1;
    }

    if (pond->device_count == 0U) {
        return append_fmt(buffer, buffer_size, &offset, "    (none)\n");
    }

    for (size_t i = 0; i < pond->device_count; ++i) {
        const struct pond_device_entry *dev = &pond->devices[i];

        if (append_fmt(buffer, buffer_size, &offset,
                       "    %zu. %-12s %-20s %s:%u [%s] (%s)\n",
                       i + 1U,
                       device_type_to_string(dev->type),
                       dev->id,
                       dev->ip_address,
                       (unsigned int)dev->tcp_port,
                       dev->last_known_on ? "ON" : "OFF",
                       dev->name) < 0) {
            return -1;
        }
    }
    return 0;
}

/* In bảng tóm tắt tất cả các ao trong danh bạ ra luồng stream chỉ định. */
void pond_registry_print_table(const struct pond_registry *registry,
                               FILE *stream)
{
    if (stream == NULL) {
        stream = stdout;
    }
    if (registry == NULL) {
        fprintf(stream, "Invalid pond registry.\n");
        return;
    }
    if (registry->pond_count == 0U) {
        fprintf(stream, "No ponds configured yet.\n");
        return;
    }

    fprintf(stream, "%-18s %-22s %-18s %-10s %-10s %-7s\n",
            "POND ID", "NAME", "SPECIES", "AREA(m2)", "VOL(m3)", "DEVICES");
    for (size_t i = 0; i < registry->pond_count; ++i) {
        const struct aquacare_pond *p = &registry->ponds[i];

        fprintf(stream, "%-18s %-22s %-18s %-10.1f %-10.1f %-7zu\n",
                p->id,
                p->name,
                p->species,
                p->area_m2,
                p->area_m2 * p->depth_m,
                p->device_count);
    }
}

/* Lưu danh bạ ao và thiết bị xuống tệp bằng cách ghi tệp tạm rồi đổi tên an toàn. */
int pond_registry_save(const struct pond_registry *registry,
                       const char *file_path)
{
    char tmp_path[512];
    FILE *fp;
    int written;

    if (registry == NULL || file_path == NULL || file_path[0] == '\0' ||
        !hex_string_valid(registry->app_id, AUTH_APPLICATION_ID_LENGTH) ||
        registry->pond_count > POND_MAX_PONDS) {
        errno = EINVAL;
        return -1;
    }

    for (size_t i = 0; i < registry->pond_count; ++i) {
        if (pond_validate(&registry->ponds[i]) < 0) {
            return -1;
        }
    }

    written = snprintf(tmp_path, sizeof(tmp_path), "%s.tmp", file_path);
    if (written < 0 || (size_t)written >= sizeof(tmp_path)) {
        errno = ENAMETOOLONG;
        return -1;
    }

    fp = fopen(tmp_path, "w");
    if (fp == NULL) {
        return -1;
    }

    if (fprintf(fp, "%s|%d|%s\n",
                POND_STORE_MAGIC, POND_STORE_VERSION,
                registry->app_id) < 0) {
        goto fail;
    }

    for (size_t i = 0; i < registry->pond_count; ++i) {
        const struct aquacare_pond *p = &registry->ponds[i];

        if (fprintf(fp, "POND|%s|%s|%s|%s|%.6g|%.6g|%.6g|%.6g|%.6g|%.6g\n",
                    p->id, p->name, p->species, p->location,
                    p->area_m2, p->depth_m,
                    p->target_salinity_ppt, p->target_oxygen_mg_l,
                    p->target_ph_min, p->target_ph_max) < 0) {
            goto fail;
        }
        for (size_t j = 0; j < p->device_count; ++j) {
            const struct pond_device_entry *d = &p->devices[j];

            if (fprintf(fp, "DEV|%s|%s|%s|%s|%s|%u|%d\n",
                        p->id,
                        device_type_to_string(d->type),
                        d->id,
                        d->name,
                        d->ip_address,
                        (unsigned int)d->tcp_port,
                        d->last_known_on ? 1 : 0) < 0) {
                goto fail;
            }
        }
    }

    if (fflush(fp) != 0 || fclose(fp) != 0) {
        (void)unlink(tmp_path);
        return -1;
    }
    if (rename(tmp_path, file_path) < 0) {
        int saved_errno = errno;
        (void)unlink(tmp_path);
        errno = saved_errno;
        return -1;
    }
    return 0;

fail:
    {
        int saved_errno = errno;
        fclose(fp);
        (void)unlink(tmp_path);
        errno = saved_errno;
    }
    return -1;
}

/* Đọc và kiểm tra toàn vẹn danh bạ ao cùng thiết bị từ tệp lưu trữ. */
int pond_registry_load(struct pond_registry *registry,
                       const char *file_path)
{
    FILE *fp;
    char line[POND_STORE_LINE_MAX];
    struct pond_registry loaded;
    int saw_header = 0;

    if (registry == NULL || file_path == NULL || file_path[0] == '\0') {
        errno = EINVAL;
        return -1;
    }

    fp = fopen(file_path, "r");
    if (fp == NULL) {
        return -1;
    }

    memset(&loaded, 0, sizeof(loaded));

    while (fgets(line, (int)sizeof(line), fp) != NULL) {
        size_t len = strlen(line);
        char *fields[12];
        size_t field_count = 0;

        if (len > 0U && line[len - 1U] != '\n' && !feof(fp)) {
            fclose(fp);
            errno = EPROTO;
            return -1;
        }
        while (len > 0U &&
               (line[len - 1U] == '\n' || line[len - 1U] == '\r')) {
            line[--len] = '\0';
        }
        if (len == 0U) {
            continue;
        }

        if (split_pipe_fields(line, fields, 12U, &field_count) < 0) {
            fclose(fp);
            errno = EPROTO;
            return -1;
        }

        if (!saw_header) {
            char ver_buf[16];

            snprintf(ver_buf, sizeof(ver_buf), "%d", POND_STORE_VERSION);
            if (field_count != 3U ||
                strcmp(fields[0], POND_STORE_MAGIC) != 0 ||
                strcmp(fields[1], ver_buf) != 0 ||
                !hex_string_valid(fields[2], AUTH_APPLICATION_ID_LENGTH)) {
                fclose(fp);
                errno = EPROTO;
                return -1;
            }
            memcpy(loaded.app_id, fields[2], AUTH_APPLICATION_ID_LENGTH + 1U);
            saw_header = 1;
            continue;
        }

        if (strcmp(fields[0], "POND") == 0) {
            struct aquacare_pond pond;

            if (field_count != 11U || loaded.pond_count >= POND_MAX_PONDS) {
                fclose(fp);
                errno = EPROTO;
                return -1;
            }
            memset(&pond, 0, sizeof(pond));
            if (copy_str(pond.id, sizeof(pond.id), fields[1]) < 0 ||
                copy_str(pond.name, sizeof(pond.name), fields[2]) < 0 ||
                copy_str(pond.species, sizeof(pond.species), fields[3]) < 0 ||
                copy_str(pond.location, sizeof(pond.location), fields[4]) < 0 ||
                parse_strict_double(fields[5], &pond.area_m2) < 0 ||
                parse_strict_double(fields[6], &pond.depth_m) < 0 ||
                parse_strict_double(fields[7], &pond.target_salinity_ppt) < 0 ||
                parse_strict_double(fields[8], &pond.target_oxygen_mg_l) < 0 ||
                parse_strict_double(fields[9], &pond.target_ph_min) < 0 ||
                parse_strict_double(fields[10], &pond.target_ph_max) < 0 ||
                pond_validate(&pond) < 0 ||
                pond_registry_find_const(&loaded, pond.id) != NULL) {
                fclose(fp);
                errno = EPROTO;
                return -1;
            }
            loaded.ponds[loaded.pond_count++] = pond;
        } else if (strcmp(fields[0], "DEV") == 0) {
            struct discovered_device dev;

            if (field_count != 8U) {
                fclose(fp);
                errno = EPROTO;
                return -1;
            }
            memset(&dev, 0, sizeof(dev));
            if (device_type_from_string(fields[2], &dev.type) < 0 ||
                copy_str(dev.id, sizeof(dev.id), fields[3]) < 0 ||
                copy_str(dev.name, sizeof(dev.name), fields[4]) < 0 ||
                copy_str(dev.ip_address, sizeof(dev.ip_address),
                         fields[5]) < 0 ||
                parse_strict_port(fields[6], &dev.tcp_port) < 0) {
                fclose(fp);
                errno = EPROTO;
                return -1;
            }
            if (strcmp(fields[7], "1") == 0) {
                dev.is_on = true;
            } else if (strcmp(fields[7], "0") == 0) {
                dev.is_on = false;
            } else {
                fclose(fp);
                errno = EPROTO;
                return -1;
            }
            if (pond_add_device(&loaded, fields[1], &dev) != 0) {
                fclose(fp);
                errno = EPROTO;
                return -1;
            }
        } else {
            fclose(fp);
            errno = EPROTO;
            return -1;
        }
    }

    fclose(fp);
    if (!saw_header) {
        errno = EPROTO;
        return -1;
    }

    *registry = loaded;
    return 0;
}
