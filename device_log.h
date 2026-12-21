#ifndef AQUACARE_DEVICE_LOG_H
#define AQUACARE_DEVICE_LOG_H

#include "device.h"

#include <stddef.h>
#include <stdint.h>
#include <stdio.h>

#define DEVICE_LOG_PATH_MAX_LEN 256U
#define DEVICE_LOG_ENTRY_MAX_LEN 256U
#define DEVICE_LOG_RING_CAPACITY 32U
#define DEVICE_LOG_RESPONSE_MAX_LEN 9216U

struct device_logger {
    FILE *file;
    char file_path[DEVICE_LOG_PATH_MAX_LEN];
    char device_id[DEVICE_ID_MAX_LEN];
    char entries[DEVICE_LOG_RING_CAPACITY][DEVICE_LOG_ENTRY_MAX_LEN];
    size_t head;
    size_t count;
    uint64_t total_logged;
};

int device_log_open(struct device_logger *logger,
                    const char *device_id,
                    const char *custom_path);

void device_log_close(struct device_logger *logger);

int device_log_write(struct device_logger *logger,
                     const char *category,
                     const char *format, ...);

int device_log_format_recent(const struct device_logger *logger,
                             size_t max_entries,
                             char *buffer,
                             size_t buffer_size,
                             size_t *out_length);

#endif
