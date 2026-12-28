#define _POSIX_C_SOURCE 200809L
#include "pond.h"

#include <errno.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

/* So sánh hai số thực double với sai số cho phép 1e-6. */
static int doubles_close(double a, double b)
{
    return fabs(a - b) < 1e-6;
}

/* Khởi tạo cấu trúc discovered_device giả lập với loại, ID, tên, địa chỉ, cổng và trạng thái. */
static void make_discovered(struct discovered_device *dev,
                            enum device_type type,
                            const char *id,
                            const char *name,
                            const char *ip,
                            uint16_t port,
                            bool is_on)
{
    memset(dev, 0, sizeof(*dev));
    dev->type = type;
    snprintf(dev->id, sizeof(dev->id), "%s", id);
    snprintf(dev->name, sizeof(dev->name), "%s", name);
    snprintf(dev->ip_address, sizeof(dev->ip_address), "%s", ip);
    dev->tcp_port = port;
    dev->is_on = is_on;
}

/* Kiểm thử tạo, cập nhật thông tin, đặt ngưỡng mục tiêu, tóm tắt, xóa và xác thực ao nuôi. */
static int test_pond_crud_and_validation(void)
{
    struct pond_registry reg;
    size_t idx = 0;
    const struct aquacare_pond *found;
    char summary[2048];

    if (pond_registry_init(&reg) < 0 || strlen(reg.app_id) != AUTH_APPLICATION_ID_LENGTH) {
        fprintf(stderr, "pond_registry_init failed\n");
        return -1;
    }

    if (pond_registry_add(&reg, "PND-A1", "Ho Tom A1", "Tom the chan trang",
                          "Khu A", 1200.5, 1.8, &idx) < 0 ||
        idx != 0U || reg.pond_count != 1U ||
        pond_registry_add(&reg, NULL, "Ho Ca B1", "Ca chim vay vang",
                          "Khu B", 800.0, 2.2, &idx) < 0 ||
        idx != 1U || reg.pond_count != 2U ||
        strncmp(reg.ponds[1].id, "PND-", 4U) != 0) {
        fprintf(stderr, "pond_registry_add failed\n");
        return -1;
    }

    /* Duplicate ID and invalid parameters must be rejected */
    if (pond_registry_add(&reg, "PND-A1", "Dup", "Fish", "Loc",
                          100.0, 1.0, NULL) == 0 ||
        errno != EEXIST ||
        pond_registry_add(&reg, "BAD ID!", "Name", "Fish", "Loc",
                          100.0, 1.0, NULL) == 0 ||
        pond_registry_add(&reg, "PND-BAD1", "Bad|Pipe", "Fish", "Loc",
                          100.0, 1.0, NULL) == 0 ||
        pond_registry_add(&reg, "PND-BAD2", "Name", "Fish", "Loc",
                          0.0, 1.5, NULL) == 0 ||
        pond_registry_add(&reg, "PND-BAD3", "Name", "Fish", "Loc",
                          100.0, 51.0, NULL) == 0) {
        fprintf(stderr, "Invalid pond creation was accepted\n");
        return -1;
    }

    if (pond_registry_update_info(&reg, "PND-A1", "Ho Tom A1 Moi",
                                  "Tom su", "Khu A2", 1500.0, 2.0) < 0 ||
        pond_registry_set_targets(&reg, "PND-A1", 22.5, 6.8, 7.2, 8.2) < 0 ||
        pond_registry_set_targets(&reg, "PND-A1", 22.5, 6.8, 8.5, 7.0) == 0 ||
        pond_registry_set_targets(&reg, "PND-A1", 55.0, 6.8, 7.0, 8.0) == 0) {
        fprintf(stderr, "pond update or targets validation failed\n");
        return -1;
    }

    found = pond_registry_find_const(&reg, "PND-A1");
    if (found == NULL ||
        strcmp(found->name, "Ho Tom A1 Moi") != 0 ||
        strcmp(found->species, "Tom su") != 0 ||
        strcmp(found->location, "Khu A2") != 0 ||
        !doubles_close(found->area_m2, 1500.0) ||
        !doubles_close(found->depth_m, 2.0) ||
        !doubles_close(found->target_salinity_ppt, 22.5) ||
        !doubles_close(found->target_oxygen_mg_l, 6.8) ||
        !doubles_close(found->target_ph_min, 7.2) ||
        !doubles_close(found->target_ph_max, 8.2) ||
        pond_format_summary(found, summary, sizeof(summary)) < 0 ||
        strstr(summary, "Volume: 3000.00 m3") == NULL) {
        fprintf(stderr, "pond_format_summary or field check failed\n");
        return -1;
    }

    if (pond_registry_remove(&reg, "PND-MISSING") == 0 ||
        pond_registry_remove(&reg, "PND-A1") < 0 ||
        reg.pond_count != 1U ||
        pond_registry_find_const(&reg, "PND-A1") != NULL) {
        fprintf(stderr, "pond_registry_remove failed\n");
        return -1;
    }

    return 0;
}

/* Kiểm thử gán/cập nhật/gỡ thiết bị khỏi ao, chống trùng thiết bị và lưu/tải dữ liệu tệp. */
static int test_pond_device_assignment_and_persistence(void)
{
    struct pond_registry reg;
    struct pond_registry reloaded;
    struct discovered_device sensor;
    struct discovered_device feeder;
    const struct aquacare_pond *owner = NULL;
    const struct pond_device_entry *entry = NULL;
    char db_path[128];
    char bad_path[128];
    char summary[2048];
    FILE *fp;
    int result = -1;

    snprintf(db_path, sizeof(db_path), "/tmp/aquacare_test_ponds_%ld.db",
             (long)getpid());
    snprintf(bad_path, sizeof(bad_path), "/tmp/aquacare_bad_ponds_%ld.db",
             (long)getpid());
    (void)unlink(db_path);
    (void)unlink(bad_path);

    if (pond_registry_init(&reg) < 0 ||
        pond_registry_add(&reg, "PND-01", "Ho 1", "Tom the",
                          "Khu 1", 1000.0, 1.5, NULL) < 0 ||
        pond_registry_add(&reg, "PND-02", "Ho 2", "Ca ro phi",
                          "Khu 2", 600.0, 1.2, NULL) < 0) {
        fprintf(stderr, "Setup ponds failed\n");
        return -1;
    }

    make_discovered(&sensor, DEVICE_TYPE_ENV_SENSOR, "SEN-P01-01",
                    "Cam bien 1", "127.0.0.1", 9001U, true);
    make_discovered(&feeder, DEVICE_TYPE_AUTO_FEEDER, "FDR-P01-02",
                    "May an 1", "127.0.0.1", 9005U, false);

    if (pond_add_device(&reg, "PND-01", &sensor) != 0 ||
        pond_add_device(&reg, "PND-01", &feeder) != 0 ||
        reg.ponds[0].device_count != 2U) {
        fprintf(stderr, "pond_add_device failed\n");
        goto cleanup;
    }

    /* Adding the same device ID to another pond must fail with EEXIST */
    if (pond_add_device(&reg, "PND-02", &sensor) == 0 || errno != EEXIST) {
        fprintf(stderr, "Duplicate device across ponds was accepted\n");
        goto cleanup;
    }

    /* Updating the same device in the same pond returns 1 and updates metadata */
    sensor.tcp_port = 9011U;
    sensor.is_on = false;
    if (pond_add_device(&reg, "PND-01", &sensor) != 1 ||
        reg.ponds[0].device_count != 2U ||
        reg.ponds[0].devices[0].tcp_port != 9011U ||
        reg.ponds[0].devices[0].last_known_on) {
        fprintf(stderr, "Same-pond device update failed\n");
        goto cleanup;
    }

    entry = pond_find_device_in_registry(&reg, "FDR-P01-02", &owner);
    if (entry == NULL || owner == NULL || strcmp(owner->id, "PND-01") != 0 ||
        pond_format_summary(owner, summary, sizeof(summary)) < 0 ||
        strstr(summary, "FDR-P01-02") == NULL) {
        fprintf(stderr, "pond_find_device_in_registry failed\n");
        goto cleanup;
    }

    if (pond_registry_save(&reg, db_path) < 0 ||
        pond_registry_load(&reloaded, db_path) < 0 ||
        strcmp(reloaded.app_id, reg.app_id) != 0 ||
        reloaded.pond_count != 2U ||
        reloaded.ponds[0].device_count != 2U ||
        strcmp(reloaded.ponds[0].devices[0].id, "SEN-P01-01") != 0 ||
        reloaded.ponds[0].devices[0].tcp_port != 9011U ||
        strcmp(reloaded.ponds[0].devices[1].id, "FDR-P01-02") != 0) {
        fprintf(stderr, "Save/load persistence round-trip failed\n");
        goto cleanup;
    }

    if (pond_remove_device(&reloaded, "PND-01", "SEN-P01-01") < 0 ||
        reloaded.ponds[0].device_count != 1U ||
        pond_add_device(&reloaded, "PND-02", &sensor) != 0 ||
        reloaded.ponds[1].device_count != 1U) {
        fprintf(stderr, "Device reassignment after removal failed\n");
        goto cleanup;
    }

    fp = fopen(bad_path, "w");
    if (fp == NULL) {
        perror("fopen");
        goto cleanup;
    }
    fprintf(fp, "WRONG_MAGIC|1|abc\n");
    fclose(fp);
    if (pond_registry_load(&reloaded, bad_path) == 0) {
        fprintf(stderr, "Corrupted pond store file was accepted\n");
        goto cleanup;
    }

    result = 0;

cleanup:
    (void)unlink(db_path);
    (void)unlink(bad_path);
    return result;
}

/* Kiểm thử các trường hợp NULL, bộ đệm nhỏ, ao không tồn tại và tệp lưu trữ sai định dạng. */
static int test_pond_edge_cases_and_errors(void)
{
    struct pond_registry reg;
    struct pond_registry loaded;
    struct discovered_device dev;
    char tiny[8];
    char summary[2048];
    char bad_path[128];
    FILE *fp;
    FILE *sink;
    int result = -1;

    snprintf(bad_path, sizeof(bad_path), "/tmp/aquacare_edge_ponds_%ld.db",
             (long)getpid());
    (void)unlink(bad_path);

    if (pond_id_is_valid(NULL) || pond_id_is_valid("") ||
        pond_text_is_valid(NULL, 10U) || pond_text_is_valid("ok", 1U) ||
        pond_text_is_valid("", 10U) || pond_text_is_valid("a\x01""b", 10U) ||
        pond_generate_id(NULL, 10U) == 0 ||
        pond_generate_id(tiny, sizeof(tiny)) == 0 ||
        pond_registry_init(NULL) == 0 ||
        pond_validate(NULL) == 0 ||
        pond_registry_find(NULL, "PND-1") != NULL ||
        pond_registry_find_const(NULL, "PND-1") != NULL ||
        pond_find_device_in_registry(NULL, "SEN-1", NULL) != NULL) {
        fprintf(stderr, "Pond NULL/validator edge checks failed\n");
        return -1;
    }

    if (pond_registry_init(&reg) < 0) {
        return -1;
    }

    sink = tmpfile();
    if (sink != NULL) {
        pond_registry_print_table(NULL, sink);
        pond_registry_print_table(&reg, sink);
    }

    if (pond_registry_add(&reg, "PND-E1", "Ao E1", "Tom", "Khu E",
                          500.0, 1.5, NULL) < 0 ||
        pond_format_summary(&reg.ponds[0], summary, sizeof(summary)) < 0 ||
        strstr(summary, "(none)") == NULL ||
        pond_format_summary(&reg.ponds[0], tiny, sizeof(tiny)) == 0 ||
        pond_format_summary(NULL, summary, sizeof(summary)) == 0) {
        fprintf(stderr, "Pond empty summary / ENOSPC check failed\n");
        if (sink != NULL) {
            fclose(sink);
        }
        return -1;
    }
    if (sink != NULL) {
        pond_registry_print_table(&reg, sink);
        fclose(sink);
    }

    /* Missing pond / invalid device / empty name auto-fill */
    make_discovered(&dev, DEVICE_TYPE_PH_BALANCER, "PHB-E1", "",
                    "127.0.0.1", 9004U, true);
    if (pond_add_device(&reg, "PND-E1", &dev) != 0 ||
        strcmp(reg.ponds[0].devices[0].name, "pH Balancer") != 0 ||
        pond_add_device(&reg, "PND-NOPE", &dev) == 0 || errno != ENOENT ||
        pond_add_device(NULL, "PND-E1", &dev) == 0 ||
        pond_remove_device(&reg, "PND-NOPE", "PHB-E1") == 0 || errno != ENOENT ||
        pond_remove_device(&reg, "PND-E1", "PHB-MISSING") == 0 || errno != ENOENT ||
        pond_remove_device(&reg, "PND-E1", "BAD ID") == 0 || errno != EINVAL ||
        pond_registry_update_info(&reg, "PND-NOPE", "A", "B", "C", 10.0, 1.0) == 0 ||
        pond_registry_set_targets(&reg, "PND-NOPE", 20.0, 6.0, 7.0, 8.0) == 0 ||
        pond_registry_remove(NULL, "PND-E1") == 0) {
        fprintf(stderr, "Pond device/update error checks failed\n");
        return -1;
    }

    /* Save/load error paths */
    if (pond_registry_save(NULL, bad_path) == 0 ||
        pond_registry_save(&reg, "") == 0 ||
        pond_registry_load(NULL, bad_path) == 0 ||
        pond_registry_load(&loaded, "") == 0 ||
        pond_registry_load(&loaded, "/tmp/nonexistent_pond_store_xyz.db") == 0) {
        fprintf(stderr, "Pond save/load invalid args accepted\n");
        return -1;
    }

    /* Empty file and malformed records */
    static const char *const bad_files[] = {
        "",
        "AQUACARE_PONDS|1|1234\n",
        "AQUACARE_PONDS|1|zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz\n",
        "AQUACARE_PONDS|1|0123456789abcdef0123456789abcdef\n"
        "a|b|c|d|e|f|g|h|i|j|k|l|m\n",
        "AQUACARE_PONDS|1|0123456789abcdef0123456789abcdef\nUNKNOWN|x\n",
        "AQUACARE_PONDS|1|0123456789abcdef0123456789abcdef\nPOND|only_two\n",
        "AQUACARE_PONDS|1|0123456789abcdef0123456789abcdef\n"
        "POND|PND-1|Ao|Tom|Khu|abc|1.5|20|6|7|8\n",
        "AQUACARE_PONDS|1|0123456789abcdef0123456789abcdef\n"
        "POND|PND-1|Ao|Tom|Khu||1.5|20|6|7|8\n",
        "AQUACARE_PONDS|1|0123456789abcdef0123456789abcdef\n"
        "DEV|PND-1|WATER_PUMP|PMP-1|Pump|127.0.0.1|9002\n",
        "AQUACARE_PONDS|1|0123456789abcdef0123456789abcdef\n"
        "DEV|PND-1|WATER_PUMP|PMP-1|Pump|127.0.0.1||1\n",
        "AQUACARE_PONDS|1|0123456789abcdef0123456789abcdef\n"
        "DEV|PND-1|WATER_PUMP|PMP-1|Pump|127.0.0.1|abc|1\n",
        "AQUACARE_PONDS|1|0123456789abcdef0123456789abcdef\n"
        "DEV|PND-1|WATER_PUMP|PMP-1|Pump|127.0.0.1|0|1\n",
        "AQUACARE_PONDS|1|0123456789abcdef0123456789abcdef\n"
        "DEV|PND-1|WATER_PUMP|PMP-1|Pump|127.0.0.1|9002|2\n",
        "AQUACARE_PONDS|1|0123456789abcdef0123456789abcdef\n"
        "DEV|PND-MISSING|WATER_PUMP|PMP-1|Pump|127.0.0.1|9002|1\n"
    };
    for (size_t i = 0; i < sizeof(bad_files) / sizeof(bad_files[0]); ++i) {
        fp = fopen(bad_path, "w");
        if (fp == NULL) {
            goto cleanup;
        }
        fputs(bad_files[i], fp);
        fclose(fp);
        if (pond_registry_load(&loaded, bad_path) == 0) {
            fprintf(stderr, "Malformed pond file %zu was accepted\n", i);
            goto cleanup;
        }
    }

    /* Overlong line without newline -> EPROTO */
    {
        char overlong[600];

        memset(overlong, 'A', sizeof(overlong) - 1U);
        overlong[sizeof(overlong) - 1U] = '\0';
        fp = fopen(bad_path, "w");
        if (fp == NULL) {
            goto cleanup;
        }
        fputs(overlong, fp);
        fclose(fp);
        if (pond_registry_load(&loaded, bad_path) == 0 || errno != EPROTO) {
            fprintf(stderr, "Overlong pond line was accepted\n");
            goto cleanup;
        }
    }

    /* Additional validation, capacity, and save error paths */
    {
        struct aquacare_pond bad_pond = reg.ponds[0];
        struct pond_registry full_reg;
        char long_path[300];
        struct discovered_device bad_dev;

        bad_pond.devices[0].tcp_port = 0U;
        if (pond_validate(&bad_pond) == 0 || errno != EINVAL) {
            fprintf(stderr, "Invalid device entry inside pond accepted\n");
            goto cleanup;
        }
        bad_pond = reg.ponds[0];
        bad_pond.device_count = 2U;
        bad_pond.devices[1] = bad_pond.devices[0];
        if (pond_validate(&bad_pond) == 0 || errno != EINVAL) {
            fprintf(stderr, "Duplicate device ID inside pond accepted\n");
            goto cleanup;
        }

        make_discovered(&bad_dev, DEVICE_TYPE_WATER_PUMP, "BAD ID", "Pump",
                        "127.0.0.1", 0U, false);
        if (pond_registry_add(NULL, "PND-X", "N", "S", "L", 10.0, 1.0, NULL) == 0 ||
            pond_registry_add(&reg, "PND-X", NULL, "S", "L", 10.0, 1.0, NULL) == 0 ||
            pond_registry_update_info(&reg, "PND-E1", NULL, "S", "L", 10.0, 1.0) == 0 ||
            pond_registry_update_info(&reg, "PND-E1", "N", "S", "L", -1.0, 1.0) == 0 ||
            pond_add_device(&reg, "PND-E1", &bad_dev) == 0) {
            fprintf(stderr, "Pond NULL/invalid field updates accepted\n");
            goto cleanup;
        }

        /* Fill registry to POND_MAX_PONDS and pond to POND_MAX_DEVICES */
        if (pond_registry_init(&full_reg) < 0) {
            goto cleanup;
        }
        for (size_t i = 0; i < POND_MAX_PONDS; ++i) {
            char pid[32];

            snprintf(pid, sizeof(pid), "PND-CAP-%02zu", i);
            if (pond_registry_add(&full_reg, pid, "Ao", "Tom", "Khu",
                                  100.0, 1.5, NULL) < 0) {
                fprintf(stderr, "Failed filling pond registry at %zu\n", i);
                goto cleanup;
            }
        }
        if (pond_registry_add(&full_reg, "PND-OVER", "Ao", "Tom", "Khu",
                              100.0, 1.5, NULL) == 0 ||
            errno != ENOSPC) {
            fprintf(stderr, "Overflowing pond registry did not return ENOSPC\n");
            goto cleanup;
        }
        for (size_t i = 0; i < POND_MAX_DEVICES; ++i) {
            char did[32];

            snprintf(did, sizeof(did), "DEV-CAP-%02zu", i);
            make_discovered(&bad_dev, DEVICE_TYPE_ENV_SENSOR, did, "Sen",
                            "127.0.0.1", (uint16_t)(9300U + i), false);
            if (pond_add_device(&full_reg, "PND-CAP-00", &bad_dev) != 0) {
                fprintf(stderr, "Failed filling pond devices at %zu\n", i);
                goto cleanup;
            }
        }
        make_discovered(&bad_dev, DEVICE_TYPE_ENV_SENSOR, "DEV-OVER", "Sen",
                        "127.0.0.1", 9400U, false);
        if (pond_add_device(&full_reg, "PND-CAP-00", &bad_dev) == 0 ||
            errno != ENOSPC) {
            fprintf(stderr, "Overflowing pond devices did not return ENOSPC\n");
            goto cleanup;
        }

        /* Save error paths: invalid pond, overlong path, unwritable dir */
        memset(long_path, 'a', sizeof(long_path) - 1U);
        long_path[sizeof(long_path) - 1U] = '\0';
        if (pond_registry_save(&reg, long_path) == 0 || errno != ENAMETOOLONG ||
            pond_registry_save(&reg, "/nonexistent_pond_dir_xyz/store.db") == 0) {
            fprintf(stderr, "Pond save path errors were not rejected\n");
            goto cleanup;
        }
        full_reg.ponds[0].area_m2 = -5.0;
        if (pond_registry_save(&full_reg, bad_path) == 0) {
            fprintf(stderr, "Saving invalid pond did not fail\n");
            goto cleanup;
        }
    }

    result = 0;

cleanup:
    (void)unlink(bad_path);
    return result;
}

/* Chạy toàn bộ các ca kiểm thử quản lý ao nuôi. */
int main(void)
{
    if (test_pond_crud_and_validation() < 0 ||
        test_pond_device_assignment_and_persistence() < 0 ||
        test_pond_edge_cases_and_errors() < 0) {
        return EXIT_FAILURE;
    }

    puts("All pond management tests passed.");
    return EXIT_SUCCESS;
}
