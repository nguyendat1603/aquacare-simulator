#define _POSIX_C_SOURCE 200809L
#include "device_log.h"

#include <ctype.h>
#include <errno.h>
#include <stdarg.h>
#include <stdio.h>
#include <string.h>
#include <time.h>

/* Kiểm tra tên nhóm log dài 1-24 ký tự và chỉ gồm chữ, số, '_' hoặc '-'; trả về 1 hoặc 0. */
static int category_is_valid(const char *category)
{
    size_t len;

    if (category == NULL) {
        return 0;
    }
    len = strlen(category);
    if (len == 0U || len > 24U) {
        return 0;
    }
    for (size_t i = 0; i < len; ++i) {
        unsigned char ch = (unsigned char)category[i];

        if (!(isalnum(ch) || ch == '_' || ch == '-')) {
            return 0;
        }
    }
    return 1;
}

/* Kiểm tra đường dẫn tệp log không rỗng, đủ ngắn và không chứa ký tự điều khiển; trả về 1 hoặc 0. */
static int path_is_valid(const char *path)
{
    size_t len;

    if (path == NULL) {
        return 0;
    }
    len = strlen(path);
    if (len == 0U || len >= DEVICE_LOG_PATH_MAX_LEN) {
        return 0;
    }
    for (size_t i = 0; i < len; ++i) {
        unsigned char ch = (unsigned char)path[i];

        if (ch < 0x20U || ch == 0x7FU) {
            return 0;
        }
    }
    return 1;
}

/* Thay thế mọi ký tự điều khiển trong chuỗi bằng dấu cách để giữ log trên một dòng. */
static void sanitize_single_line(char *text)
{
    for (size_t i = 0; text[i] != '\0'; ++i) {
        unsigned char ch = (unsigned char)text[i];

        if (ch < 0x20U || ch == 0x7FU) {
            text[i] = ' ';
        }
    }
}

/* Đẩy một dòng log vào bộ đệm vòng (ghi đè mục cũ nhất khi đầy) và tăng bộ đếm tổng. */
static void ring_push_entry(struct device_logger *logger, const char *entry)
{
    size_t len = strlen(entry);

    if (len >= DEVICE_LOG_ENTRY_MAX_LEN) {
        len = DEVICE_LOG_ENTRY_MAX_LEN - 1U;
    }
    memcpy(logger->entries[logger->head], entry, len);
    logger->entries[logger->head][len] = '\0';
    logger->head = (logger->head + 1U) % DEVICE_LOG_RING_CAPACITY;
    if (logger->count < DEVICE_LOG_RING_CAPACITY) {
        ++logger->count;
    }
    if (logger->total_logged < UINT64_MAX) {
        ++logger->total_logged;
    }
}

/* Đọc lại các dòng có sẵn trong tệp log vào bộ đệm vòng rồi đưa con trỏ về cuối tệp. */
static void preload_existing_entries(struct device_logger *logger)
{
    char line[DEVICE_LOG_ENTRY_MAX_LEN + 2U];

    if (logger->file == NULL) {
        return;
    }
    rewind(logger->file);
    while (fgets(line, (int)sizeof(line), logger->file) != NULL) {
        size_t len = strlen(line);

        if (len > 0U && line[len - 1U] != '\n' && !feof(logger->file)) {
            int ch;

            while ((ch = fgetc(logger->file)) != '\n' && ch != EOF) {
            }
        }
        while (len > 0U &&
               (line[len - 1U] == '\n' || line[len - 1U] == '\r')) {
            line[--len] = '\0';
        }
        if (len == 0U) {
            continue;
        }
        sanitize_single_line(line);
        ring_push_entry(logger, line);
    }
    clearerr(logger->file);
    (void)fseek(logger->file, 0L, SEEK_END);
}

/* Khởi tạo logger, mở tệp log theo custom_path hoặc <device_id>.log và nạp dữ liệu cũ; trả về 0 hoặc -1. */
int device_log_open(struct device_logger *logger,
                    const char *device_id,
                    const char *custom_path)
{
    int written;

    if (logger == NULL || !device_id_is_valid(device_id)) {
        errno = EINVAL;
        return -1;
    }

    memset(logger, 0, sizeof(*logger));
    memcpy(logger->device_id, device_id, strlen(device_id) + 1U);

    if (custom_path != NULL && custom_path[0] != '\0') {
        if (!path_is_valid(custom_path)) {
            memset(logger, 0, sizeof(*logger));
            errno = EINVAL;
            return -1;
        }
        memcpy(logger->file_path, custom_path, strlen(custom_path) + 1U);
    } else {
        written = snprintf(logger->file_path, sizeof(logger->file_path),
                           "%s.log", device_id);
        if (written < 0 || (size_t)written >= sizeof(logger->file_path)) {
            memset(logger, 0, sizeof(*logger));
            errno = ENOSPC;
            return -1;
        }
    }

    logger->file = fopen(logger->file_path, "a+");
    if (logger->file == NULL) {
        int saved_errno = errno;
        memset(logger, 0, sizeof(*logger));
        errno = saved_errno;
        return -1;
    }

    preload_existing_entries(logger);
    return 0;
}

/* Đóng tệp log nếu đang mở và đặt lại toàn bộ cấu trúc logger về 0. */
void device_log_close(struct device_logger *logger)
{
    if (logger == NULL) {
        return;
    }
    if (logger->file != NULL) {
        fclose(logger->file);
        logger->file = NULL;
    }
    memset(logger, 0, sizeof(*logger));
}

/* Tạo dòng log kèm dấu thời gian, device_id, category, lọc một dòng rồi ghi/flush ra tệp và ring buffer; trả về 0 hoặc -1. */
int device_log_write(struct device_logger *logger,
                     const char *category,
                     const char *format, ...)
{
    time_t now;
    struct tm local_tm;
    char timestamp[32];
    char entry[DEVICE_LOG_ENTRY_MAX_LEN];
    va_list args;
    int prefix_len;
    int body_written;

    if (logger == NULL || logger->device_id[0] == '\0' ||
        !category_is_valid(category) || format == NULL) {
        errno = EINVAL;
        return -1;
    }

    now = time(NULL);
    if (now == (time_t)-1 || localtime_r(&now, &local_tm) == NULL) {
        memcpy(timestamp, "0000-00-00 00:00:00", 20U);
    } else if (strftime(timestamp, sizeof(timestamp), "%Y-%m-%d %H:%M:%S",
                        &local_tm) == 0U) {
        memcpy(timestamp, "0000-00-00 00:00:00", 20U);
    }

    prefix_len = snprintf(entry, sizeof(entry), "[%s] [%s] [%s] ",
                          timestamp, logger->device_id, category);
    if (prefix_len < 0 || (size_t)prefix_len >= sizeof(entry)) {
        errno = ENOSPC;
        return -1;
    }

    va_start(args, format);
    body_written = vsnprintf(entry + prefix_len,
                             sizeof(entry) - (size_t)prefix_len,
                             format, args);
    va_end(args);
    if (body_written < 0) {
        errno = EINVAL;
        return -1;
    }
    sanitize_single_line(entry);

    if (logger->file != NULL) {
        if (fprintf(logger->file, "%s\n", entry) < 0 ||
            fflush(logger->file) != 0) {
            return -1;
        }
    }

    ring_push_entry(logger, entry);
    return 0;
}

/* Xuất tối đa max_entries dòng log gần nhất (0 là toàn bộ) với tiêu đề OK|LOGS|<số_dòng>|<tổng>; trả về 0 hoặc -1. */
int device_log_format_recent(const struct device_logger *logger,
                             size_t max_entries,
                             char *buffer,
                             size_t buffer_size,
                             size_t *out_length)
{
    size_t to_return;
    size_t oldest_index;
    size_t start_index;
    size_t offset = 0;
    int written;

    if (logger == NULL || buffer == NULL || buffer_size == 0U) {
        errno = EINVAL;
        return -1;
    }

    to_return = (max_entries == 0U || max_entries > logger->count) ?
                    logger->count : max_entries;

    written = snprintf(buffer, buffer_size, "OK|LOGS|%zu|%llu\n",
                       to_return,
                       (unsigned long long)logger->total_logged);
    if (written < 0 || (size_t)written >= buffer_size) {
        errno = ENOSPC;
        return -1;
    }
    offset = (size_t)written;

    oldest_index = (logger->count == DEVICE_LOG_RING_CAPACITY) ?
                       logger->head : 0U;
    start_index = (oldest_index + (logger->count - to_return)) %
                  DEVICE_LOG_RING_CAPACITY;

    for (size_t i = 0; i < to_return; ++i) {
        size_t idx = (start_index + i) % DEVICE_LOG_RING_CAPACITY;
        size_t entry_len = strlen(logger->entries[idx]);

        if (entry_len + 2U > buffer_size - offset) {
            errno = ENOSPC;
            return -1;
        }
        memcpy(buffer + offset, logger->entries[idx], entry_len);
        offset += entry_len;
        buffer[offset++] = '\n';
        buffer[offset] = '\0';
    }

    if (out_length != NULL) {
        *out_length = offset;
    }
    return 0;
}
