# Hướng Dẫn Kiểm Thử (Unit Test, Code Coverage & Load Test) — AquaCare Simulator

Tài liệu này mô tả chi tiết cách chạy **Unit Test**, đo **Code Coverage (> 90%)**, và thực hiện **Load Test** cho cả hai thành phần của hệ thống AquaCare Simulator:
- **C Backend (POSIX TCP/UDP Framed Server & Core Modules)**
- **Node.js Protocol Bridge (`frontend/server/`)**

> **Lưu ý an toàn dữ liệu:** Tất cả các bộ kiểm thử đều chạy hoàn toàn cô lập (sử dụng thư mục tạm `os.tmpdir()` / `mktemp -d` / `/tmp`) và **không bao giờ** ghi đè tệp dữ liệu thực tế `frontend/server/ponds.json` hoặc để lại tệp rác biên dịch (`.gcda`, `.gcno`, `.gcov`) trong thư mục gốc.

---

## 1. Kiểm thử Đơn vị & Độ phủ Mã nguồn C Backend (`gcov`)

### 1.1. Phạm vi kiểm thử (8 module cốt lõi)
Bộ kiểm thử C bao phủ đầy đủ đường dẫn chuẩn, biên giá trị, lỗi tham số, giao thức 4-byte length-prefixed, xác thực danh tính thiết bị trước `AUTH`, tự động rải vôi `PH_BALANCER` (`AUTO_LIME` + chống spam + bản tin `GET_STATUS` 16 trường), vòng đệm log và lưu trữ ao nuôi:

| Module C | File Unit Test | Nội dung kiểm thử chính |
|----------|----------------|-------------------------|
| `tcp_stream.c` | `test_tcp_stream.c` | Framing 4-byte, tách/ghép gói, ngắt giữa chừng (`ECONNRESET`), vượt kích thước (`EMSGSIZE`) |
| `device.c` | `test_device.c` | 5 loại thiết bị, validator, `device_ph_balancer_evaluate_auto_lime()` (OFF/unsynced/dosing/anti-spam/re-arm) |
| `discovery.c` | `test_discovery.c` | UDP multicast/broadcast scan, nonce, timeout, xử lý gói sai định dạng |
| `auth.c` | `test_auth.c` | Sinh App ID, parse `AUTH`, xác thực mật khẩu, token 64-hex, thu hồi phiên |
| `control.c` | `test_control.c` | `SET_POWER`, `SET_PUMP`, `SET_AERATOR`, `SET_PH` (5 & 6 token), `SET_FEED`, `FEED_NOW`, `GET_STATUS` (11 & 16 trường), `GET_LOGS` |
| `device_connection.c` | `test_connection.c` | Kết nối TCP, kiểm tra chéo ID + Type + TCP Port từ `INFO` trước `AUTH`, từ chối `ENODEV` |
| `device_log.c` | `test_device_log.c` | Ring buffer, ghi file log, làm sạch ký tự, category `AUTO_LIME`, giới hạn buffer (`ENOSPC`) |
| `pond.c` | `test_pond.c` | CRUD ao nuôi, gán/gỡ thiết bị duy nhất, lưu/nạp file, xử lý file hỏng (`EPROTO`) |

### 1.2. Cách chạy trên Ubuntu / WSL
```bash
bash scripts/run_c_coverage.sh
```
Script `scripts/run_c_coverage.sh` tự động:
1. Tạo thư mục build tạm (`mktemp -d`) và dọn dẹp sạch khi thoát (`trap`).
2. Biên dịch toàn bộ 8 file `test_*.c` cùng 8 module cốt lõi bằng `gcc -Wall -Wextra -std=c11 -O0 --coverage`.
3. Chạy lần lượt 8 bộ Unit Test.
4. Chạy `gcov` cho cả 8 module, in bảng độ phủ từng file và tổng thể.
5. Trả về mã thoát `0` khi toàn bộ test pass và **độ phủ dòng tổng thể ≥ 90.0%** (ngược lại trả về mã lỗi khác `0`).

---

## 2. Kiểm thử Đơn vị & Độ phủ Mã nguồn Node.js Bridge

Bộ kiểm thử Node.js sử dụng hoàn toàn module tích hợp sẵn **`node:test`** và **`node:assert/strict`** (yêu cầu Node.js ≥ 18, **0 thư viện npm ngoài**).

### 2.1. Cách chạy
```bash
cd frontend

# Chạy toàn bộ Unit & Integration Test
npm test

# Chạy kèm báo cáo độ phủ mã nguồn (Code Coverage)
npm run test:coverage
```

### 2.2. Kết quả đo thực tế (Node.js v24.15.0 — 13/13 tests PASS)

| Tệp mã nguồn | Line Coverage | Branch Coverage | Function Coverage |
|--------------|---------------|-----------------|-------------------|
| `frontend/server/ponds.js` | **99.32%** | 93.40% | 100.00% |
| `frontend/server/protocol.js` | **92.17%** | 82.70% | 92.86% |
| `frontend/server/server.js` | **90.26%** | 72.34% | 91.43% |
| **Tổng `frontend/server/`** | **91.90%** | **77.36%** | **93.62%** |

Chi tiết các bộ test:
- `frontend/test/protocol.test.js`: Kiểm thử `TcpFramedClient` (framing, chunked/multi-frame, oversized, timeout, close), `discoverDevices` (UDP responder cục bộ), toàn bộ hàm parse (`INFO`, `AUTH`, `STATUS` cả 5 loại thiết bị + `PH_BALANCER` 16 trường, `LOGS`, `AUTO_LIME`).
- `frontend/test/ponds.test.js`: Kiểm thử `PondStore` CRUD, ràng buộc thiết bị duy nhất trên nhiều ao, lưu/nạp file tạm và xử lý JSON lỗi.
- `frontend/test/server.test.js`: Kiểm thử tích hợp toàn bộ API của `createBridgeApp` với mock TCP 4-byte-framed server (bao gồm `409 DEVICE_IDENTITY_MISMATCH`, đồng bộ `ENV_SENSOR` → `PH_BALANCER`, `just_dosed`, chống spam, `NO_SENSOR`, `DEVICE_OUTDATED`, và phục vụ tệp tĩnh).

---

## 3. Kiểm thử Tải (Load Testing)

### 3.1. C Backend TCP Framed Load Test (`test_load.c`)
`test_load.c` sử dụng `pthread` (POSIX threads) để tạo đồng thời `N` client kết nối TCP 4-byte-framed tới `device_server`, thực hiện chuỗi `INFO` → `AUTH` → vòng lặp lệnh có xác thực (`GET_STATUS`, `SET_POWER`, `SET_PUMP`, `GET_LOGS`), đo đạc thông lượng và phân vị độ trễ (`min`, `avg`, `p50`, `p95`, `p99`, `max`).

#### Biên dịch (trên Ubuntu / WSL)
```bash
gcc -Wall -Wextra -std=c11 -pthread tcp_stream.c device.c auth.c control.c test_load.c -o test_load
```

#### Cách chạy
```bash
# Chế độ tự kiểm thử (tự động spawn ./device_server trên cổng tạm hoặc fallback select() server)
# Mặc định: 20 luồng đồng thời x 50 lệnh/luồng + INFO/AUTH = 1,040 yêu cầu
./test_load --self-test

# Tùy chỉnh số luồng và số lệnh/luồng (ví dụ: 30 luồng x 50 lệnh = 1,560 yêu cầu)
./test_load --self-test 30 50

# Chạy trỏ vào một tiến trình device_server đang hoạt động
# Cú pháp: ./test_load [host] [port] [password] [clients] [requests_per_client]
./test_load 127.0.0.1 9000 aquacare123 20 50
```

#### Tiêu chí đạt chuẩn (SLA)
- **Error Rate = `0.00%`** (không có lỗi kết nối, framing, xác thực hay sai phản hồi).
- **Độ trễ `p99 < 500.0 ms`**.
- Thoát với mã `0` nếu đạt SLA, khác `0` nếu có lỗi hoặc vượt SLA.

---

### 3.2. Node.js Bridge HTTP + TCP Load Test (`frontend/test/load_test.js`)
Khởi chạy một phiên bản `createBridgeApp` cô lập (dùng file `ponds.json` tạm trong `os.tmpdir()`) kết nối tới 5 thiết bị TCP 4-byte-framed giả lập (`ENV_SENSOR`, `WATER_PUMP`, `AERATOR`, `PH_BALANCER`, `AUTO_FEEDER`) và 10 thiết bị chuyên dụng cho kịch bản churn trên các cổng ephemeral, thực hiện **3 kịch bản tải thực tế**:

1. **Scenario 1 — HTTP API Burst:** 30 worker đồng thời gửi **750 yêu cầu** (`GET /api/health`, `/api/ponds`, `/api/sessions`, `/api/devices/:key/status`).
2. **Scenario 2 — Authenticated Control & Sync Load:** 15 worker đồng thời gửi **360 lệnh điều khiển** (`POST /power`, `/pump`, `/aerator`, `/ph` kèm đồng bộ pH từ `ENV_SENSOR` sang `PH_BALANCER` và kích hoạt tự động rải vôi, `/feed-now`, `GET /logs`).
3. **Scenario 3 — Rapid Connect / Auth / Disconnect Churn + 409:** 10 worker đồng thời chạy **50 chu kỳ** (200 yêu cầu HTTP) gồm kiểm tra từ chối sai danh tính (`409 DEVICE_IDENTITY_MISMATCH`), `POST /api/connect` (`INFO` + `AUTH` + `GET_STATUS`), `GET /status`, và `POST /api/disconnect`.

#### Cách chạy
```bash
# Từ thư mục frontend/
cd frontend
npm run test:load

# Hoặc chạy trực tiếp từ thư mục gốc dự án
node frontend/test/load_test.js
```

#### Kết quả Benchmark thực đo (Node.js v24.15.0, Windows)

| Scenario | Total Reqs | Concurrency | Success/Fail | Error % | Throughput (req/s) | p50 / p95 / p99 / max (ms) | Peak RSS |
|----------|------------|-------------|--------------|---------|--------------------|----------------------------|----------|
| 1. HTTP API Burst | 750 | 30 | 750 / 0 | **0.00%** | **4,122.5** | 6.2 / 12.6 / 24.4 / 25.7 | 70.2 MB |
| 2. Auth Control & Sync Load | 360 | 15 | 360 / 0 | **0.00%** | **3,019.2** | 4.3 / 9.2 / 17.4 / 18.1 | 68.5 MB |
| 3. Connect/Auth/Churn + 409 | 200 | 10 | 200 / 0 | **0.00%** | **2,604.9** | 2.3 / 7.0 / 7.0 / 7.1 | 68.8 MB |

- **Tổng cộng:** 1,310 yêu cầu HTTP + TCP framed hoàn thành với **0.00% lỗi ngoài dự kiến**, toàn bộ **p99 ≤ 24.4 ms** (đạt SLA `< 1000 ms`), và cơ chế tự động rải vôi `PH_BALANCER` được kích hoạt & xác minh chính xác dưới tải cao.
