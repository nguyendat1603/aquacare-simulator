#define _POSIX_C_SOURCE 200809L
#include "device_log.h"

#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

/* Kiểm thử ghi log, lọc ký tự xuống dòng/tab, định dạng bản ghi gần đây và tải lại từ tệp. */
static int test_log_write_sanitize_and_reload(void)
{
    char log_path[128];
    struct device_logger logger;
    char out_buf[DEVICE_LOG_RESPONSE_MAX_LEN];
    size_t out_len = 0;
    int result = -1;

    snprintf(log_path, sizeof(log_path), "/tmp/aquacare_test_log_%ld.log",
             (long)getpid());
    (void)unlink(log_path);

    if (device_log_open(&logger, "PMP-LOG-01", log_path) < 0) {
        perror("device_log_open");
        return -1;
    }

    if (device_log_write(&logger, "STARTUP",
                         "listening on tcp=%d udp=%d", 9001, 9100) < 0 ||
        device_log_write(&logger, "CONTROL",
                         "injected\nFAKE_LINE\r\tand_tab") < 0 ||
        logger.count != 2U ||
        logger.total_logged != 2U) {
        fprintf(stderr, "Initial log writes failed\n");
        device_log_close(&logger);
        goto cleanup;
    }

    if (device_log_format_recent(&logger, 10U, out_buf, sizeof(out_buf),
                                 &out_len) < 0 ||
        strncmp(out_buf, "OK|LOGS|2|2\n", 12U) != 0 ||
        strstr(out_buf, "[PMP-LOG-01] [STARTUP] listening on tcp=9001 udp=9100\n") == NULL ||
        strstr(out_buf, "[PMP-LOG-01] [CONTROL] injected FAKE_LINE  and_tab\n") == NULL) {
        fprintf(stderr, "Formatted log output mismatch:\n%s\n", out_buf);
        device_log_close(&logger);
        goto cleanup;
    }

    device_log_close(&logger);

    /* Reopen existing log file and verify entries are preloaded and appended */
    if (device_log_open(&logger, "PMP-LOG-01", log_path) < 0 ||
        logger.count != 2U ||
        logger.total_logged != 2U ||
        device_log_write(&logger, "SHUTDOWN", "clean stop") < 0 ||
        logger.count != 3U ||
        logger.total_logged != 3U) {
        fprintf(stderr, "Log reload and append failed\n");
        device_log_close(&logger);
        goto cleanup;
    }

    if (device_log_format_recent(&logger, 1U, out_buf, sizeof(out_buf),
                                 &out_len) < 0 ||
        strncmp(out_buf, "OK|LOGS|1|3\n", 12U) != 0 ||
        strstr(out_buf, "[SHUTDOWN] clean stop\n") == NULL ||
        strstr(out_buf, "[STARTUP]") != NULL) {
        fprintf(stderr, "Tail-1 log slice failed:\n%s\n", out_buf);
        device_log_close(&logger);
        goto cleanup;
    }

    device_log_close(&logger);
    result = 0;

cleanup:
    (void)unlink(log_path);
    return result;
}

/* Kiểm thử ghi đè vòng đệm nhật ký, kiểm tra ENOSPC và xác thực các tham số lỗi/biên. */
static int test_ring_buffer_wrap_and_validation(void)
{
    char log_path[128];
    struct device_logger logger;
    char out_buf[DEVICE_LOG_RESPONSE_MAX_LEN];
    char tiny_buf[16];
    size_t out_len = 0;
    int result = -1;

    if (device_log_open(NULL, "SEN-01", NULL) == 0 ||
        device_log_open(&logger, "BAD ID!", "/tmp/bad.log") == 0) {
        fprintf(stderr, "Invalid device_log_open args accepted\n");
        return -1;
    }

    snprintf(log_path, sizeof(log_path), "/tmp/aquacare_ring_log_%ld.log",
             (long)getpid());
    (void)unlink(log_path);

    if (device_log_open(&logger, "SEN-RING-01", log_path) < 0) {
        perror("device_log_open");
        return -1;
    }

    if (device_log_write(&logger, "", "bad cat") == 0 ||
        device_log_write(&logger, "BAD CAT", "bad cat") == 0) {
        fprintf(stderr, "Invalid category accepted\n");
        device_log_close(&logger);
        goto cleanup;
    }

    for (size_t i = 1U; i <= 40U; ++i) {
        if (device_log_write(&logger, "EVENT", "seq=%zu", i) < 0) {
            fprintf(stderr, "Ring write failed at %zu\n", i);
            device_log_close(&logger);
            goto cleanup;
        }
    }

    if (logger.count != DEVICE_LOG_RING_CAPACITY ||
        logger.total_logged != 40U ||
        device_log_format_recent(&logger, 0U, out_buf, sizeof(out_buf),
                                 &out_len) < 0 ||
        strncmp(out_buf, "OK|LOGS|32|40\n", 14U) != 0 ||
        strstr(out_buf, "seq=8\n") != NULL ||
        strstr(out_buf, "seq=9\n") == NULL ||
        strstr(out_buf, "seq=40\n") == NULL) {
        fprintf(stderr, "Ring buffer wrap output mismatch\n");
        device_log_close(&logger);
        goto cleanup;
    }

    if (device_log_format_recent(&logger, 5U, tiny_buf, sizeof(tiny_buf),
                                 &out_len) == 0 ||
        errno != ENOSPC) {
        fprintf(stderr, "Small buffer did not fail with ENOSPC\n");
        device_log_close(&logger);
        goto cleanup;
    }

    /* AUTO_LIME category, NULL/invalid edge cases, and entry-buffer overflow */
    {
        char header_only_buf[24];
        struct device_logger uninit;

        memset(&uninit, 0, sizeof(uninit));
        if (device_log_write(&logger, "AUTO_LIME",
                             "PHB-01 | AUTO_LIME | pH=7.50 | pHmin=8.00 | Wca=2.50kg | SUCCESS") < 0 ||
            device_log_format_recent(&logger, 1U, out_buf, sizeof(out_buf),
                                     &out_len) < 0 ||
            strstr(out_buf, "[AUTO_LIME]") == NULL ||
            device_log_format_recent(&logger, 2U, header_only_buf,
                                     sizeof(header_only_buf), &out_len) == 0 ||
            errno != ENOSPC ||
            device_log_format_recent(NULL, 1U, out_buf, sizeof(out_buf), &out_len) == 0 ||
            device_log_format_recent(&logger, 1U, NULL, sizeof(out_buf), &out_len) == 0 ||
            device_log_write(NULL, "EVENT", "x") == 0 ||
            device_log_write(&uninit, "EVENT", "x") == 0 ||
            device_log_write(&logger, NULL, "x") == 0 ||
            device_log_write(&logger, "CATEGORY_NAME_OVER_24_CHARS_LONG", "x") == 0 ||
            device_log_write(&logger, "EVENT", NULL) == 0 ||
            device_log_open(&uninit, "SEN-02", "/tmp/bad\x01path.log") == 0 ||
            device_log_open(&uninit, "SEN-02", "/nonexistent_dir_xyz/a.log") == 0) {
            fprintf(stderr, "Device log edge-case validation failed\n");
            device_log_close(&logger);
            goto cleanup;
        }
        device_log_close(NULL);

        /* Header ENOSPC, overlong path, default filename, and long/empty preload lines */
        {
            char tiny_hdr[4];
            char overlong_path[DEVICE_LOG_PATH_MAX_LEN + 8U];
            struct device_logger def_logger;
            FILE *fp;
            char long_line[DEVICE_LOG_ENTRY_MAX_LEN + 64U];

            memset(overlong_path, 'a', sizeof(overlong_path) - 1U);
            overlong_path[sizeof(overlong_path) - 1U] = '\0';
            if (device_log_format_recent(&logger, 1U, tiny_hdr,
                                         sizeof(tiny_hdr), &out_len) == 0 ||
                errno != ENOSPC ||
                device_log_open(&uninit, "SEN-02", overlong_path) == 0 ||
                errno != EINVAL) {
                fprintf(stderr, "Device log header ENOSPC / overlong path failed\n");
                device_log_close(&logger);
                goto cleanup;
            }

            if (device_log_open(&def_logger, "TMP-LOG-DEF-01", NULL) < 0 ||
                device_log_write(&def_logger, "INIT", "default path") < 0) {
                fprintf(stderr, "Device log default path open failed\n");
                device_log_close(&def_logger);
                (void)unlink("TMP-LOG-DEF-01.log");
                device_log_close(&logger);
                goto cleanup;
            }
            device_log_close(&def_logger);
            (void)unlink("TMP-LOG-DEF-01.log");

            /* Write empty line + overlong line to test preload truncation/drain */
            device_log_close(&logger);
            fp = fopen(log_path, "w");
            if (fp == NULL) {
                goto cleanup;
            }
            memset(long_line, 'X', sizeof(long_line) - 1U);
            long_line[sizeof(long_line) - 1U] = '\0';
            fprintf(fp, "\n%s\n", long_line);
            fclose(fp);
            if (device_log_open(&logger, "SEN-02", log_path) < 0 ||
                logger.count != 1U) {
                fprintf(stderr, "Device log preload long/empty line failed\n");
                device_log_close(&logger);
                goto cleanup;
            }
        }
    }

    device_log_close(&logger);
    result = 0;

cleanup:
    (void)unlink(log_path);
    return result;
}

/* Chạy toàn bộ các ca kiểm thử hệ thống nhật ký hoạt động thiết bị. */
int main(void)
{
    if (test_log_write_sanitize_and_reload() < 0 ||
        test_ring_buffer_wrap_and_validation() < 0) {
        return EXIT_FAILURE;
    }

    puts("All device activity log tests passed.");
    return EXIT_SUCCESS;
}
