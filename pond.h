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

int pond_id_is_valid(const char *id);
int pond_text_is_valid(const char *text, size_t max_len);
int pond_generate_id(char *out_id, size_t out_size);

int pond_registry_init(struct pond_registry *registry);
int pond_validate(const struct aquacare_pond *pond);

int pond_registry_add(struct pond_registry *registry,
                      const char *custom_id,
                      const char *name,
                      const char *species,
                      const char *location,
                      double area_m2,
                      double depth_m,
                      size_t *out_index);

struct aquacare_pond *pond_registry_find(struct pond_registry *registry,
                                         const char *pond_id);
const struct aquacare_pond *pond_registry_find_const(
    const struct pond_registry *registry,
    const char *pond_id);

int pond_registry_update_info(struct pond_registry *registry,
                              const char *pond_id,
                              const char *name,
                              const char *species,
                              const char *location,
                              double area_m2,
                              double depth_m);

int pond_registry_set_targets(struct pond_registry *registry,
                              const char *pond_id,
                              double target_salinity_ppt,
                              double target_oxygen_mg_l,
                              double target_ph_min,
                              double target_ph_max);

int pond_registry_remove(struct pond_registry *registry, const char *pond_id);

/*
 * Adds a discovered device to the given pond.
 * Returns 0 if newly added, 1 if an existing entry in the same pond was
 * updated, or -1 on error (errno = EEXIST if already assigned to another pond).
 */
int pond_add_device(struct pond_registry *registry,
                    const char *pond_id,
                    const struct discovered_device *device);

int pond_remove_device(struct pond_registry *registry,
                       const char *pond_id,
                       const char *device_id);

const struct pond_device_entry *pond_find_device_in_registry(
    const struct pond_registry *registry,
    const char *device_id,
    const struct aquacare_pond **out_pond);

int pond_format_summary(const struct aquacare_pond *pond,
                        char *buffer,
                        size_t buffer_size);
void pond_registry_print_table(const struct pond_registry *registry,
                               FILE *stream);

int pond_registry_save(const struct pond_registry *registry,
                       const char *file_path);
int pond_registry_load(struct pond_registry *registry,
                       const char *file_path);

#endif
