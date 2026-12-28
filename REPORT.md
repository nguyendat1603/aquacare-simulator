**ĐẠI HỌC BÁCH KHOA HÀ NỘI**
**TRƯỜNG CÔNG NGHỆ THÔNG TIN VÀ TRUYỀN THÔNG**

> **[CHÈN LOGO ĐHBK HÀ NỘI & SOICT]**
> *Gợi ý nội dung cần chèn:* Chèn logo ĐHBK Hà Nội và SOICT căn giữa trên tiêu đề.

**BÁO CÁO BÀI TẬP LỚN**
**Học phần: Lập trình mạng**

**AquaCare Simulator**
*Hệ thống mô phỏng giám sát và điều khiển thiết bị chăm sóc hải sản trong hồ nuôi*

| STT | Họ và tên sinh viên | MSSV |
| :---: | :--- | :---: |
| 1 | Nguyễn Tiến Đạt | 20235675 |
| 2 | Đàm Đức Huy | [MSSV] |

**Giảng viên hướng dẫn:** ThS. Mai Xuân Ngọc

**Mã lớp:** [Mã lớp]

**Nhóm:** [Nhóm]

*Hà Nội, tháng 12 năm 2026*

<!-- PAGE_BREAK -->

# Mục lục

- Phân công công việc
- Chương 1. Bài toán và yêu cầu hệ thống
  + 1.1 Vận hành một trang trại nuôi trồng thủy sản
  + 1.2 Phạm vi chức năng và ánh xạ 16 tiêu chí đánh giá
  + 1.3 Tiêu chí đánh giá
- Chương 2. Kiến trúc hệ thống máy khách, cầu nối và máy chủ thiết bị
  + 2.1 Cơ chế vào/ra không chặn `select()` trên máy chủ thiết bị
  + 2.2 Vòng đời kết nối, xác thực token 256-bit và bảo vệ danh tính
  + 2.3 Cầu nối giao thức Node.js và giao diện Web 3D thời gian thực
- Chương 3. Giao thức ứng dụng trên UDP và TCP
  + 3.1 Quét và phát hiện thiết bị qua UDP Multicast/Broadcast
  + 3.2 Ranh giới bản tin và đóng gói khung TCP 4-byte
  + 3.3 Hệ thống bản tin điều khiển, truy vấn và mã phản hồi
  + 3.4 Thực nghiệm quan sát gói tin trên đường truyền
- Chương 4. Mô hình dữ liệu, nghiệp vụ thiết bị và cơ chế tự động hóa
  + 4.1 Khởi tạo và kiểm chứng thông số cho 5 loại thiết bị
  + 4.2 Quản lý hồ nuôi và lưu trữ bền vững
  + 4.3 Cơ chế lập lịch, điều khiển trực tiếp và nhật ký hoạt động
  + 4.4 Đồng bộ cảm biến pH và tự động phun vôi chống spam
- Chương 5. Thử nghiệm tương tác giữa giao diện dòng lệnh (CLI) và giao diện Web 3D
  + 5.1 Khởi tạo thiết bị, quét UDP và gán vào hồ nuôi
  + 5.2 Kết nối, xác thực, kiểm tra danh tính và đổi mật khẩu
  + 5.3 Điều khiển trực tiếp, thiết lập thông số và đồng bộ hai đầu
  + 5.4 Thử nghiệm tự động phun vôi và kiểm tra nhật ký thiết bị
- Chương 6. Kiểm thử đơn vị và độ bao phủ mã nguồn
  + 6.1 Phương pháp kiểm thử cô lập và đo độ bao phủ
  + 6.2 Kết quả độ bao phủ C Backend và Node.js Bridge
  + 6.3 Tình huống kiểm thử trọng tâm và kiểm chứng hành vi biên
- Chương 7. Kiểm thử khả năng chịu tải
  + 7.1 Điều kiện đo và cách đọc kết quả
  + 7.2 Kiểm thử đa kết nối TCP trên C Backend
  + 7.3 Kiểm thử hỗn hợp trên Node.js Protocol Bridge
- Tài liệu tham khảo
- Nguồn hình ảnh và số liệu

## Phân công công việc

| Thành viên | MSSV | Nội dung phụ trách chính |
| :--- | :---: | :--- |
| Nguyễn Tiến Đạt | 20235675 | Mô hình 5 thiết bị, quét UDP, lệnh điều khiển (bơm, quạt, pH, bật/tắt, đổi mật khẩu), đồng bộ pH & `AUTO_LIME`, cầu nối Node.js, Web 3D, unit test coverage (mục tiêu ≥ 90%; đạt 91,81% Node.js, 86,35% dòng / 100% hàm C) và chịu tải. |
| Đàm Đức Huy | [MSSV] | Truyền dòng TCP 4-byte (`tcp_stream`), vào/ra `select()`, xác thực token 256-bit (`auth`), vòng đời kết nối (`device_connection`), lịch & cho ăn trực tiếp (`auto_feeder`), quản lý ao CLI (`pond`, `pond_manager`), log thiết bị và tích hợp. |

<!-- PAGE_BREAK -->

# Chương 1. Bài toán và yêu cầu hệ thống

## 1.1 Vận hành một trang trại nuôi trồng thủy sản

Trang trại thủy sản thâm canh vận hành song song nhiều ao có chỉ tiêu riêng: tại Khu Bắc, **Ao A1** (150 m², sâu 1,8 m, 270 m³) nuôi *Tôm thẻ chân trắng* (mặn 20,0 ppt, O₂ ≥ 6,5 mg/L, pH 7,0–8,5), còn **Ao A2** (500 m², sâu 1,8 m, 900 m³) nuôi *Cá diêu hồng*. Mỗi ao gồm năm thiết bị: cảm biến (`ENV_SENSOR`), bơm nước (`WATER_PUMP`: *V* m³/h, *T* h), quạt sục khí (`AERATOR`: *C* rpm, khung giờ), cân bằng pH (`PH_BALANCER`: vôi *Wca* kg khi pH < *pHmin*) và máy cho ăn (`AUTO_FEEDER`: *Wf* kg theo mốc giờ).

Vận hành thực tế đặt ra ba bài toán mạng: tự quét thiết bị mới gán duy nhất cho một ao; cho phép CLI và Web truy cập đồng thời không chặn, xác thực token và tiền kiểm danh tính chống nhầm cổng; đồng bộ pH thực sang `PH_BALANCER` phun vôi một lần chống spam khi pH < *pHmin*, kèm điều khiển trực tiếp và tra cứu log. **AquaCare Simulator** [8] triển khai lõi C POSIX (`device_server`, `device_scanner`, `device_client`, `pond_manager`) kèm cầu nối Node.js và Web 3D không sửa mã C.

## 1.2 Phạm vi chức năng và ánh xạ 16 tiêu chí đánh giá

Bảng 1 ánh xạ 16 tiêu chí (20 điểm chuẩn học phần) sang mã nguồn và dấu hiệu quan sát được, cùng tầng mở rộng Node.js Bridge và Web 3D.

*Bảng 1. Phạm vi chức năng của AquaCare Simulator ánh xạ theo 16 tiêu chí đánh giá và dấu hiệu quan sát được.*

| STT | Tiêu chí | Điểm | Module | Dấu hiệu quan sát được |
| :---: | :--- | :---: | :--- | :--- |
| 1 | Truyền dòng TCP | 1 | `tcp_stream.h/.c` | Khung 4-byte chịu chia lẻ, dồn gói, rỗng; > 1 MiB báo `EMSGSIZE`. |
| 2 | Vào/ra socket | 2 | `tcp_server.c`, `device_server.c` | Đơn tiến trình `select()` đa TCP+UDP+lịch; trần gửi 4 MiB/client. |
| 3 | Xác thực điều khiển | 1 | `auth.h/.c`, `device_server.c` | `AUTH` cấp token 256-bit (`AUTH_OK`/`AUTH_FAIL`); chặn chưa xác thực. |
| 4 | Khởi tạo 5 thiết bị | 1 | `device.h/.c` | ID `<PREFIX>-<8HEX>-<4SEQ>`, mặc định và kiểm tra hợp lệ 5 loại. |
| 5 | Quét thiết bị UDP | 2 | `discovery.h/.c`, `device_scanner.c` | `AQUACARE_SCAN\|1\|<nonce>` (UDP 9100) nhận `AQUACARE_HERE`, lọc trùng. |
| 6 | Kết nối thiết bị | 2 | `device_connection.h/.c` | 6 trạng thái, tiền kiểm `INFO` trước `AUTH`, chặn `ENODEV`/`409`. |
| 7 | Đổi mật khẩu | 1 | `control.c`, `device.c` | `CHANGE_PASS` kiểm tra mật khẩu cũ (`OK\|PASSWORD_CHANGED`/`ERR\|WRONG_PASSWORD`). |
| 8 | Bật/tắt thiết bị | 1 | `control.c`, `device_server.c` | `SET_POWER` trả `OK\|POWER\|ON\|OFF`, đồng bộ `INFO`, `GET_STATUS`, UDP. |
| 9 | Thông số bơm nước | 1 | `control.c`, `device.c` | `SET_PUMP` lưu *V* ∈ (0,10000], *T* ∈ (0,168]; sai loại trả lỗi. |
| 10 | Thông số sục khí | 1 | `control.c`, `device.c` | `SET_AERATOR` lưu *C* ∈ (0,10000] và 1–8 khung `HH:MM-HH:MM`. |
| 11 | Thông số pH | 1 | `control.c`, `server.js` | `SET_PH` lưu *Wca*, *pHmin*, `CURRENT_PH`; tự đánh giá `AUTO_LIME`. |
| 12 | Thông số cho ăn | 1 | `control.c`, `device_server.c` | `SET_FEED` lưu ≤ 8 mốc `HH:MM`+*Wf* (`ERR\|SCHEDULE_FULL`), 1 lần/ngày. |
| 13 | Điều khiển trực tiếp | 1 | `control.c`, `device_server.c` | `SET_POWER` bật/tắt bơm, quạt; `FEED_NOW <Wf>` không sửa lịch. |
| 14 | Lấy thông số 5 loại | 2 | `control.c`, `protocol.js` | `GET_STATUS` trả `OK\|STATUS\|...` (10–16 trường, ẩn mật khẩu). |
| 15 | Ghi log thiết bị | 1 | `device_log.h/.c` | `<id>.log` + vòng đệm 32 dòng, lọc điều khiển, ẩn bí mật; `GET_LOGS`. |
| 16 | Quản lý hồ nuôi | 1 | `pond.h/.c`, `pond_manager.c`, `ponds.js` | CRUD ao, thể tích m³, ≤ 32 thiết bị/ao (duy nhất), `.db`/`ponds.json`. |

## 1.3 Tiêu chí đánh giá

Hệ thống thẩm định theo sáu chuẩn: toàn vẹn khung TCP khi chia lẻ/dồn gói (`EMSGSIZE` > 1 MiB, `ECONNRESET` đứt giữa chừng); `select()` đa phiên không nghẽn với trần gửi 4 MiB/client; tiền kiểm `INFO` trước `AUTH` (`ENODEV` / `409 DEVICE_IDENTITY_MISMATCH`), token 256-bit so khớp hằng thời gian, thu hồi khi đóng socket và không lộ log; `AUTO_LIME` chống spam và mở lại (*re-arm*) khi pH ≥ *pHmin*; mục tiêu độ phủ kiểm thử đơn vị cô lập **≥ 90,0%** (thực đo Chương 6: 100% pass, **91,81%** dòng Node.js Bridge, **86,35%** dòng và **100,00%** hàm C Backend GCC 15.2.0); SLA chịu tải Chương 7 **0,00%** lỗi ngoài dự kiến, p99 < **500 ms** (C) và < **1.000 ms** (Node.js).

# Chương 2. Kiến trúc hệ thống máy khách, cầu nối và máy chủ thiết bị

Hệ thống gồm ba tầng tách bạch thiết bị mô phỏng C khỏi đầu cuối điều khiển (Hình 1). Mỗi thiết bị là tiến trình `device_server` lắng nghe cổng TCP riêng (9001–9005) và dùng chung UDP 9100; phía người dùng gồm CLI C (`device_scanner`, `device_client`, `pond_manager`) và Web 3D đi qua **Node.js Protocol Bridge** (`server.js`, `protocol.js`, `ponds.js`), cùng dùng giao thức UDP/TCP 4-byte nên hoạt động đồng thời mà không sửa lõi C.

> **[CHÈN HÌNH 1: Sơ đồ kiến trúc tổng thể AquaCare Simulator]**
> *Gợi ý nội dung cần chèn:* Sơ đồ 3 tầng gồm C Backend (`device_server`), CLI C và Node.js Bridge nối Web 3D (`pond3d.js`) kèm UDP 9100, TCP 4-byte, HTTP/REST.

*Hình 1. Sơ đồ kiến trúc tổng thể AquaCare Simulator gồm máy chủ C, nhánh CLI và cầu nối Node.js – Web 3D.*

## 2.1 Cơ chế vào/ra không chặn `select()` trên máy chủ thiết bị

Để một tiến trình phục vụ đồng thời nhiều client TCP, gói UDP và lịch định kỳ mà không tạo luồng theo kết nối, `tcp_server.c` và `device_server.c` dùng `select(2)` [4] với mọi socket đặt `O_NONBLOCK`, bỏ qua `SIGPIPE` và bắt `SIGINT`/`SIGTERM` để đóng phiên, ghi `SHUTDOWN`.

Mỗi phiên nằm trong `clients[FD_SETSIZE]` với bộ giải mã `tcp_message_parser` (≤ 1 MiB/khung), `auth_session` và hàng đợi gửi từ `tcp_encode_message()`, nên dữ liệu nửa chừng không chặn client khác. Vòng lặp `select()` (timeout **1 giây**, chỉ đưa client có dữ liệu chờ gửi vào `write_set`) lần lượt đọc tối đa 64 gói UDP (`discovery_listener_handle_readable()`), nhận kết nối TCP mới (`fd < FD_SETSIZE`), chạy `read_client()` (khối 4.096 byte qua `tcp_message_parser_feed()`, xóa mật khẩu/token bằng `memset()` trước `free()`) và `write_client()` (hạn mức **64 KiB/lượt**, ngắt client chậm vượt trần **4 MiB** với `ENOBUFS`), rồi gọi `simulate_scheduled_feeding()` theo `localtime_r()`.

## 2.2 Vòng đời kết nối, xác thực token 256-bit và bảo vệ danh tính

Controller (`device_connection.c`) quản lý 6 trạng thái kết nối kết hợp xác thực (`auth.c`):

```text
DISCONNECTED -> CONNECTING -> TCP_CONNECTED -> AUTHENTICATING -> CONNECTED  (lỗi -> FAILED)
```

Khi đang `CONNECTED`, `device_connection_check_peer()` (`select()` 0s + `recv(MSG_PEEK)`) tái dùng phiên cùng đích hoặc báo `EALREADY`. Khi mở mới, client `connect()` không chặn có timeout (CLI 3.000 ms, Bridge 5.000 ms), kiểm tra `SO_ERROR` và đặt `SO_RCVTIMEO`/`SO_SNDTIMEO`. Tại `TCP_CONNECTED`—**trước khi gửi mật khẩu**—client gọi `INFO` đối chiếu `Device: <TYPE>`, `ID`, `TCP Port`; nếu lệch, C báo `ENODEV`, Bridge trả **`409 DEVICE_IDENTITY_MISMATCH`**, ngăn điều khiển nhầm và lộ mật khẩu.

Khi khớp danh tính, client sinh `APP_ID` 128-bit (32 hex) bằng `getrandom(2)` [5], đọc mật khẩu ẩn (`termios` tắt `ECHO`) và gửi `AUTH <APP_ID> <PASSWORD>`. Máy chủ xác minh rồi cấp **token 256-bit** (32 byte `getrandom(2)`, 64 hex) gắn với `application_id`, `socket_fd`, `device_id`, trả `AUTH_OK <TOKEN>`. Lệnh sau phải đính `<APP_ID> <TOKEN>` so khớp hằng thời gian (`constant_time_equal()`); lệnh chưa xác thực ngoài `PING`/`INFO`/`AUTH` nhận `ERR|UNAUTHENTICATED`, và `auth_session_revoke()` xóa trắng token ngay khi đóng kết nối.

## 2.3 Cầu nối giao thức Node.js và giao diện Web 3D thời gian thực

Tầng Web nằm tách biệt trong `frontend/`. **Node.js Protocol Bridge** (`protocol.js`, `ponds.js`, `server.js`) chỉ dùng module chuẩn (`http`, `net`, `dgram`, `crypto`, `fs`, `path`, `url`) [6], **0 gói npm ngoài**. Tại cổng `3000`, `createBridgeApp()` sinh `appId` 128-bit, nạp `ponds.json`, giữ `sessions` (`Map` theo `host:port`) bọc `TcpFramedClient`, dịch REST API sang khung TCP/UDP nguyên bản, tái kiểm tra danh tính trước mỗi lệnh và sau `GET_STATUS`, đồng thời tuần tự hóa đồng bộ pH `ENV_SENSOR`→`PH_BALANCER` qua `ph_sync_in_flight`.

Giao diện Web (`index.html`, `app.js`, `pond3d.js`) hiển thị danh sách ao, chỉ số môi trường, thẻ điều khiển có giữ bản nháp `deviceDrafts` khi làm mới 5 giây/lần và **mô hình ao 3D** (Hình 2). `pond3d.js` dựng phép chiếu 3D trên Canvas 2D (3 góc `iso`/`top`/`side`, sóng động, trần hạt giữ 60 fps): bơm phun tia theo *V*, quạt tạo bọt theo *C*, `FEED_NOW` rải hạt hút tôm/cá, `AUTO_LIME` tỏa vôi và sóng trung hòa khi `dosing_count` tăng.

> **[CHÈN HÌNH 2: Giao diện tổng quan Web Dashboard và mô hình ao nuôi 3D thời gian thực]**
> *Gợi ý nội dung cần chèn:* Chụp trình duyệt [http://localhost:3000](http://localhost:3000) mở Ao A1 với 5 thiết bị, hiển thị chỉ số môi trường, ao 3D và thẻ điều khiển.

*Hình 2. Giao diện Web Dashboard AquaCare Simulator hiển thị thông số trực tiếp, thẻ thiết bị và mô hình ao nuôi 3D.*

# Chương 3. Giao thức ứng dụng trên UDP và TCP

AquaCare kết hợp **UDP** [2] để tự khám phá thiết bị nội mạng và **TCP** [1] cho các phiên điều khiển tin cậy.

## 3.1 Quét và phát hiện thiết bị qua UDP Multicast/Broadcast

Giao thức khám phá (`discovery.h/.c`, `protocol.js`) dùng UDP **9100**, multicast **`239.255.42.99`** [3], phiên bản `1`, gói ≤ `512` byte, timeout `1.500 ms`. `device_server` mở `SOCK_DGRAM` bật `SO_REUSEADDR`, gắn `INADDR_ANY:9100`, tham gia `IP_ADD_MEMBERSHIP` và đặt `O_NONBLOCK`. Bên quét sinh `<nonce>` 8 hex, gửi tới `239.255.42.99`, `255.255.255.255`, `127.255.255.255` (Bridge thêm `127.0.0.1` cho Windows–WSL) và phát lại ở `timeout_ms / 2`:

```text
Req : AQUACARE_SCAN|1|<nonce>
Resp: AQUACARE_HERE|1|<nonce>|<type>|<id>|<tcp_port>|<is_on>|<name>
```

Thiết bị đáp unicast về địa chỉ nguồn; bộ quét xác minh `AQUACARE_HERE`, phiên bản `1`, khớp `<nonce>`, lấy IPv4 từ `peer.sin_addr` và khử trùng theo `device_id` (tối đa 64 thiết bị).

## 3.2 Ranh giới bản tin và đóng gói khung TCP 4-byte

Do TCP truyền dòng byte không bảo toàn ranh giới bản tin (RFC 9293, mục 2.2 [1]), `tcp_stream.h/.c` và `TcpFramedClient` đóng gói mỗi bản tin gồm **tiền tố 4 byte `uint32` big-endian (`htonl`/`ntohl`)** và phần thân ≤ **1 MiB**:

```text
[ Length: 4B uint32 big-endian (0..1.048.576) ][ Payload: Length byte UTF-8 ]
```

`tcp_send_message()` chặn > 1 MiB (`EMSGSIZE`) và lặp `send_all()` có `MSG_NOSIGNAL`; máy chủ không chặn dùng `tcp_encode_message()`. Chiều nhận không chặn dùng `tcp_message_parser_feed()` cập nhật `*consumed` ngay khi đủ khung để đọc tiếp khung dính sau mà không rơi byte (khung rỗng trả `1`, `*data = NULL`). Hàm đồng bộ `tcp_receive_message()` trả `1` khi đủ khung, `0` khi đóng sạch giữa hai khung, `-1` khi đứt giữa chừng (`ECONNRESET`) hoặc > 1 MiB (`EMSGSIZE`).

## 3.3 Hệ thống bản tin điều khiển, truy vấn và mã phản hồi

Payload TCP là chuỗi UTF-8 ≤ `512` byte (cấm `\0`, `\r`, `\n`, `\t`). Ngoài `PING`, `INFO`, `AUTH`, chín lệnh còn lại bắt buộc kèm `<APP_ID> <TOKEN>` như tổng hợp trong Bảng 2:

```text
C->S: AUTH a1b2c3d4e5f60718293a4b5c6d7e8f90 aquacare123 --> S->C: AUTH_OK <64-hex>
C->S: SET_PH <APP> <TOK> 2.5 7.0 6.7                    --> S->C: OK|PH_BALANCER|2.50|7.00
C->S: GET_STATUS <APP> <TOK>                            --> S->C: OK|STATUS|PH_BALANCER|PHB-POND-01|ON|...|dosing_count=1|...
C->S: SET_FEED <APP> <TOK> 07:30 1.25                   --> S->C: OK|FEED|07:30|1.25
C->S: GET_LOGS <APP> <TOK> 5                            --> S->C: OK|LOGS|5|12\n[2026-12-28 16:40:10] [FDR-POND-01] ...
```

*Bảng 2. Hệ thống bản tin điều khiển, truy vấn và mã phản hồi trên giao thức TCP của AquaCare.*

| Lệnh | Cú pháp Payload | Phản hồi thành công | Mã lỗi |
| :--- | :--- | :--- | :--- |
| `PING` | `PING` | `PONG` | Không yêu cầu xác thực. |
| `INFO` | `INFO` | Tóm tắt ID, loại, cổng, thông số | `ENODEV` / `409 DEVICE_IDENTITY_MISMATCH`, `502`. |
| `AUTH` | `AUTH <APP_ID> <PASS>` | `AUTH_OK <64-hex>` | `AUTH_FAIL` (Bridge: HTTP `401`). |
| `SET_POWER` | `SET_POWER <APP> <TOK> <ON\|OFF>` | `OK\|POWER\|ON\|OFF` | `ERR\|UNAUTHENTICATED`, `ERR\|INVALID_ARGUMENT`. |
| `CHANGE_PASS` | `CHANGE_PASS <APP> <TOK> <OLD> <NEW>` | `OK\|PASSWORD_CHANGED` | `ERR\|WRONG_PASSWORD`, `ERR\|INVALID_PASSWORD`. |
| `SET_PUMP` | `SET_PUMP <APP> <TOK> <V> <T>` | `OK\|PUMP\|<V>\|<T>` | `ERR\|WRONG_DEVICE_TYPE`, `ERR\|INVALID_ARGUMENT`. |
| `SET_AERATOR` | `SET_AERATOR <APP> <TOK> <C> <scheds>` | `OK\|AERATOR\|<C>\|<scheds>` | `ERR\|WRONG_DEVICE_TYPE`, `ERR\|INVALID_ARGUMENT`. |
| `SET_PH` | `SET_PH <APP> <TOK> <Wca> <pHmin> [pH]` | `OK\|PH_BALANCER\|<Wca>\|<pHmin>` | `ERR\|WRONG_DEVICE_TYPE`, `ERR\|INVALID_ARGUMENT`. |
| `SET_FEED` | `SET_FEED <APP> <TOK> <HH:MM> <Wf>` | `OK\|FEED\|<HH:MM>\|<Wf>` | `ERR\|WRONG_DEVICE_TYPE`, `ERR\|SCHEDULE_FULL`. |
| `FEED_NOW` | `FEED_NOW <APP> <TOK> <Wf>` | `OK\|FEED_NOW\|<Wf>` | `ERR\|WRONG_DEVICE_TYPE`, `ERR\|INVALID_ARGUMENT`. |
| `GET_STATUS` | `GET_STATUS <APP> <TOK>` | `OK\|STATUS\|<TYPE>\|<ID>\|...\|<kv>` | `ERR\|UNAUTHENTICATED`; Bridge `409` nếu lệch ID. |
| `GET_LOGS` | `GET_LOGS <APP> <TOK> [COUNT]` | `OK\|LOGS\|<ret>\|<tot>\n<lines>` | `ERR\|UNAUTHENTICATED`, `ERR\|INVALID_ARGUMENT`, `ERR\|LOGS_UNAVAILABLE`. |
| Khác | Lệnh không hợp lệ | — | `ERR\|UNAUTHENTICATED`, `ERR\|UNSUPPORTED_COMMAND`. |

## 3.4 Thực nghiệm quan sát gói tin trên đường truyền

Nhóm chạy `device_server` (`PMP-POND-01`, cổng `9002`), `device_scanner`, `device_client` trên loopback (Hình 3) và bắt gói trên Wireshark (`udp.port == 9100 || tcp.port == 9002`, Hình 4).

> **[CHÈN HÌNH 3: Thử nghiệm dòng lệnh kiểm chứng quét UDP và truyền khung TCP 4-byte]**
> *Gợi ý nội dung cần chèn:* Chụp terminal WSL chạy `device_server` cổng 9002, `device_scanner` và `device_client` gọi `set-pump 15 2.5`, `status`.

*Hình 3. Thử nghiệm dòng lệnh kiểm chứng quét UDP cổng 9100 và truyền khung TCP 4-byte.*

> **[CHÈN HÌNH 4: Gói tin UDP quét thiết bị và khung TCP 4-byte ghi nhận trên Wireshark]**
> *Gợi ý nội dung cần chèn:* Chụp Wireshark (`udp.port == 9100 || tcp.port == 9002`) kèm *Packet Bytes* thấy `AQUACARE_SCAN`/`AQUACARE_HERE` và khung TCP 4-byte (`INFO`, `AUTH`, `OK|PUMP|15.00|2.50`).

*Hình 4. Gói tin UDP quét thiết bị (cổng 9100) và khung TCP 4-byte ghi nhận trên Wireshark.*

Chuỗi byte thập lục phân luồng TCP cổng `9002` xác nhận đúng tiền tố 4 byte và thân UTF-8:

```text
INFO (8B)     : 00 00 00 04  49 4e 46 4f ("INFO")
AUTH (53B)    : 00 00 00 31  41 55 54 48 20 [32B APP_ID] 20 61 71 75 61 63 61 72 65 31 32 33
AUTH_OK (76B) : 00 00 00 48  41 55 54 48 5f 4f 4b 20 [64B hex token]
SET_PUMP (22B): 00 00 00 12  4f 4b 7c 50 55 4d 50 7c 31 35 2e 30 30 7c 32 2e 35 30 ("OK|PUMP|15.00|2.50")
```

Các tiêu đề `00 00 00 04` (4B), `00 00 00 31` (49B), `00 00 00 48` (72B) và `00 00 00 12` (18B) tách rạch ròi từng khung nối tiếp trên cùng luồng TCP, khẳng định giao thức hoạt động đúng thiết kế.

# Chương 4. Mô hình dữ liệu, nghiệp vụ thiết bị và cơ chế tự động hóa

AquaCare Simulator tổ chức dữ liệu quanh bốn thực thể: **Hồ nuôi** (`aquacare_pond`), **Thiết bị** (`aquacare_device`), **Phiên xác thực** (`auth_session`) và **Nhật ký** (`device_logger`), như thể hiện ở Hình 5. Mỗi `device_server` giữ nguồn chân lý duy nhất về trạng thái và lịch sử của chính nó, còn `pond_manager` và Cầu nối Node.js quản lý phân bổ thiết bị theo ao và đồng bộ liên thiết bị.

> **[CHÈN HÌNH 5: Sơ đồ mô hình dữ liệu AquaCare Simulator]**
> *Gợi ý nội dung cần chèn:* Vẽ ERD giữa `pond_registry` (32 ao × 32 thiết bị), `aquacare_device` (`union device_params` 5 loại), `auth_session` và `device_logger` (`.log` + ring buffer 32 dòng).

*Hình 5. Sơ đồ mô hình dữ liệu và mối quan hệ giữa Hồ nuôi, Thiết bị, Phiên kết nối và Nhật ký hoạt động.*

## 4.1 Khởi tạo và kiểm chứng thông số cho 5 loại thiết bị

Module `device.h`/`device.c` gom 5 loại thiết bị vào `struct aquacare_device` gồm trường chung (`type`, `id`, `name`, `password`, `is_on`, `tcp_port`, `discovery_port`) và `union device_params`. Hàm `device_init_default()` gọi `device_generate_id()` sinh mã `<PREFIX>-<8HEX>-<4SEQ>` ghép tiền tố (`SEN`, `PMP`, `AER`, `PHB`, `FDR`), 32 bit từ `/dev/urandom` và số thứ tự 16 bit tăng dần.

Mọi trường định danh đều kiểm tra chặt: `id` 1–31 ký tự `[A-Za-z0-9_-]`, `name` 1–63 ký tự ASCII in được (cấm `|`), mật khẩu mặc định `"aquacare123"` (1–63 ký tự không dấu cách, cấm `|`; `device_change_password()` so sánh constant-time XOR và xóa trắng bằng `memset()`), cổng TCP mặc định `9000` và UDP `9100`. Tham số số được đọc bằng `strtod()` + `isfinite()` và hậu kiểm qua `device_validate()`. Chỉ `ENV_SENSOR` mặc định `ON` để sẵn sàng đo, còn 4 cơ cấu chấp hành khởi động ở `OFF` (Bảng 3).

*Bảng 3. Thông số khởi tạo mặc định và miền giá trị hợp lệ của 5 loại thiết bị trong AquaCare.*

| Loại (`Tiền tố`) | Nguồn | Mặc định | Miền hợp lệ |
| :--- | :---: | :--- | :--- |
| `ENV_SENSOR` (`SEN`) | `ON` | Mặn `20,0`; O₂ `6,5`; pH `7,5` | Mặn `[0;50]` ppt; O₂ `[0;20]` mg/L; pH `[0;14]` |
| `WATER_PUMP` (`PMP`) | `OFF` | `V=10,0 m³/h`; `T=1,0 h` | `V ∈ (0;10000]`; `T ∈ (0;168]` |
| `AERATOR` (`AER`) | `OFF` | `C=120 rpm`; `05:00-07:00`, `17:00-19:00` | `C ∈ (0;10000]`; `1..8` khung `start < end` |
| `PH_BALANCER` (`PHB`) | `OFF` | `Wca=2,5 kg`; `pHmin=7,0`; `pH=7,5`; `synced=0` | `Wca ∈ (0;1000]`; `pHmin ∈ (0;14]`; `pH ∈ [0;14]` |
| `AUTO_FEEDER` (`FDR`) | `OFF` | `Wf=1,5 kg`; `07:00`, `17:00` (`1,5 kg`) | `Wf ∈ (0;1000]`; `1..8` mốc `HH:MM` không trùng |

## 4.2 Quản lý hồ nuôi và lưu trữ bền vững

Trên CLI (`pond.c`, `pond_manager.c`), `pond_registry` giữ `app_id` 32 hex và tối đa `32` ao. Mỗi ao có mã `PND-<8HEX>-<4SEQ>`, tên, loài, vị trí, `area_m2 ∈ (0;10⁶]`, `depth_m ∈ (0;50]` (tự tính thể tích `area_m2 * depth_m`), mục tiêu mặc định mặn `20,0 ppt`, O₂ `6,5 mg/L`, pH `7,0–8,5` và tối đa `32` thiết bị. `pond_add_device()` ép ràng buộc mỗi `device_id` chỉ thuộc một ao (`EEXIST` nếu thuộc ao khác, cập nhật tại chỗ nếu cùng ao). Tệp `aquacare_ponds.db` được ghi nguyên tử qua `.tmp` rồi `rename()`; khi đọc, tệp hỏng hoặc vượt dòng `512` byte trả `EPROTO` mà giữ nguyên trạng thái RAM.

Trên Cầu nối Node.js (`ponds.js`, `server.js`), `PondStore` thực thi CRUD và ràng buộc duy nhất tương đương (HTTP `409`, `target_ph_min < target_ph_max`), lưu đồng bộ ra `ponds.json` và phục hồi mảng rỗng nếu JSON lỗi. Cầu nối gọi `invalidateDeviceSessions()` đóng phiên cũ khi gỡ hoặc sửa IP/cổng/loại thiết bị, cập nhật `last_known_on` qua `syncPondDeviceState()` sau `GET_STATUS`, và tự đẩy `target_ph_min` xuống mọi `PH_BALANCER` cùng ao qua `syncPondPhBalancers()` (hoặc đánh dấu `pendingPhSync` khi ngoại tuyến).

## 4.3 Cơ chế lập lịch, điều khiển trực tiếp và nhật ký hoạt động

Quạt sục khí (`AERATOR`) dùng `SET_AERATOR` đặt tốc độ `C` và tối đa `8` khung `HH:MM-HH:MM` (`start < end`). Máy cho ăn (`AUTO_FEEDER`) dùng `SET_FEED <APP_ID> <TOKEN> <HH:MM> <Wf>` lưu tối đa `8` mốc kèm `Wf` riêng: trùng giờ cập nhật tại chỗ, quá 8 mốc trả `ERR|SCHEDULE_FULL`. Trong vòng `select()` 1 giây, `simulate_scheduled_feeding()` dùng giờ địa phương (`localtime_r()`) và `day_key` đối chiếu `last_fed_day[8]` để mỗi mốc chạy tối đa 1 lần/ngày và ghi `[SCHEDULE]`.

Điều khiển trực tiếp chạy độc lập với lịch: `SET_POWER ON/OFF` bật/tắt ngay `WATER_PUMP` và `AERATOR` (đồng bộ tức thời sang `GET_STATUS`, `INFO` và gói UDP `AQUACARE_HERE`), còn `FEED_NOW <Wf>` cấp thức ăn ngay, tăng `manual_feed_count` mà không đổi lịch định kỳ.

Module `device_log.c` ghi sự kiện theo mẫu `[YYYY-MM-DD HH:MM:SS] [<DEVICE_ID>] [<CATEGORY>] ...` ra tệp `<device_id>.log` (`fflush()` ngay, nạp lại khi khởi động) kèm bộ đệm vòng RAM `32` dòng cho `GET_LOGS`. Hàm `sanitize_single_line()` thay ký tự điều khiển (`\r`, `\n`, `< 0x20`, `0x7F`) bằng dấu cách chống log injection; nhật ký chỉ ghi `application_id` và socket, không ghi mật khẩu hay token 256-bit.

## 4.4 Đồng bộ cảm biến pH và tự động phun vôi chống spam

Vì `ENV_SENSOR` và `PH_BALANCER` chạy độc lập, Cầu nối Node.js (`server.js`) chọn cảm biến chính đang `CONNECTED` + `ON` có `pH ∈ (0; 14]`, lấy `pHmin` từ `pond.target_ph_min` rồi gửi `SET_PH <APP_ID> <TOKEN> <Wca> <pHmin> <CURRENT_PH>` khi kết nối, polling hay đổi ngưỡng ao. Khi mất cảm biến hợp lệ, cầu nối gửi `SET_PH ... 0` xóa `has_synced_ph`; `ph_sync_in_flight` và dung sai `< 0,005` tránh gửi lặp.

Tại C Backend, `device_ph_balancer_evaluate_auto_lime()` (`device.c`) chạy sau `SET_PH` và `SET_POWER ON`, theo dõi `has_synced_ph`, `lime_dosed_for_low_ph`, `dosing_count`, `last_dosed_kg` và `last_dosed_ph`. Thiết bị không phun khi `OFF` (đồng thời reset chốt) hoặc chưa có pH đồng bộ hợp lệ. Khi `ON` và `current_ph < ph_min` lần đầu, thiết bị tăng `dosing_count`, đóng chốt chống spam và ghi `[AUTO_LIME] ... SUCCESS`; ở các chu kỳ polling sau nếu pH vẫn thấp do vôi đang hòa tan, chốt chặn phun lặp tránh sốc kiềm và chỉ mở khóa (*re-arm*) khi `current_ph >= ph_min`. Phản hồi `GET_STATUS` 16 trường (tương thích bản 11 trường cũ) giúp cầu nối phân định `NO_SENSOR`, `MONITORING`, `DOSED` và `DEVICE_OUTDATED` (Hình 6, Bảng 4).

> **[CHÈN HÌNH 6: Sơ đồ máy trạng thái tự động phun vôi AUTO_LIME]**
> *Gợi ý nội dung cần chèn:* Vẽ máy trạng thái `PH_BALANCER`: `OFF`, `NO_SENSOR`, `MONITORING`, chuyển sang `DOSED` (`AUTO_LIME`) khi `pH < pHmin`, giữ chốt chống spam và re-arm khi `pH >= pHmin`.

*Hình 6. Sơ đồ máy trạng thái và thí nghiệm kiểm chứng cơ chế tự động phun vôi chống spam (`AUTO_LIME`).*

*Bảng 4. Kết quả kiểm chứng máy trạng thái tự động phun vôi `AUTO_LIME` trên `PH_BALANCER`.*

| Bước | Đầu vào | Chốt | Xử lý C Backend | Kết quả | Trạng thái Web |
| :--- | :--- | :---: | :--- | :--- | :--- |
| 1. Đang tắt | `OFF`, `pH=6,6<7,0` | `0`/`1` | Không phun; reset chốt | `dosed=0, n=0` | `OFF` |
| 2. Thiếu cảm biến | `ON`, `synced=0` | `0` | Bỏ qua pH mặc định `7,5` | `dosed=0, n=0` | `NO_SENSOR` |
| 3. pH an toàn | `ON`, `7,5>=7,0` | `0` | Không phun | `dosed=0, n=0` | `MONITORING` |
| 4. pH tụt lần 1 | `ON`, `6,6<7,0` | `0` | Phun `2,5 kg`, ghi log | `dosed=1, n=1` | `DOSED` (+3D) |
| 5. pH vẫn thấp | `ON`, `6,7<7,0` | `1` | Chặn phun lặp | `dosed=1, n=1` | `DOSED` |
| 6. pH hồi phục | `ON`, `7,2>=7,0` | `1` | Mở khóa (re-arm) | `dosed=0, n=1` | `MONITORING` |
| 7. Server bản cũ | `ON`, `6,6<7,0`, 11 trường | N/A | Thiếu cờ mở rộng | Không suy đoán | `DEVICE_OUTDATED` |

# Chương 5. Thử nghiệm tương tác giữa giao diện dòng lệnh (CLI) và giao diện Web 3D

Phiên thử nghiệm thực hiện trên **Ao A1** (*Tôm Thẻ Chân Trắng*, `150 m² × 1,8 m = 270 m³`, mục tiêu `20,0 ppt`, `O₂ ≥ 6,5 mg/L`, `pH 7,0–8,5`) với 5 `device_server` chạy song song trên TCP `9001..9005` và UDP `9100`. Hai người vận hành tương tác đồng thời qua CLI (`pond_manager`/`device_client`) và Web 3D Dashboard ([http://localhost:3000](http://localhost:3000)) bằng hai `APP_ID` độc lập.

## 5.1 Khởi tạo thiết bị, quét UDP và gán vào hồ nuôi

Năm thiết bị Ao A1 gồm `SEN-POND-01` (`9001`, `20,0 ppt`, `6,5 mg/L`, `pH 7,5`), `PMP-POND-01` (`9002`, `12,5 m³/h`, `2,0 h`), `AER-POND-01` (`9003`, `150 rpm`, `05:00-07:30,17:30-19:30`), `PHB-POND-01` (`9004`, `2,5 kg`, `pHmin 7,0`) và `FDR-POND-01` (`9005`, `1,5 kg`, `07:00,17:00`). Quét UDP `9100` trên `device_scanner`/`pond_manager` và Web Scanner đều nhận đủ 5 gói `AQUACARE_HERE` (`SEN-POND-01` bật `ON`, 4 thiết bị còn lại `OFF`). Sau khi gán vào Ao A1, thử gán trùng `PMP-POND-01` sang Ao A2 (*Cá Diêu Hồng*) bị chặn bằng `EEXIST` (CLI) và HTTP `409` kèm nhãn `"Đã gán: Ao A1"` trên Web (Hình 7).

> **[CHÈN HÌNH 7: Kết quả quét thiết bị UDP và gán vào Ao A1]**
> *Gợi ý nội dung cần chèn:* Chụp ghép terminal `device_scanner`/`pond_manager` liệt kê 5 thiết bị `9001..9005` và bảng quét UDP Web khi gán Ao A1 kèm nhãn chống gán trùng Ao A2.

*Hình 7. Kết quả quét thiết bị UDP trên `device_scanner`/`pond_manager` và gán thiết bị vào Ao A1 trên giao diện Web.*

## 5.2 Kết nối, xác thực, kiểm tra danh tính và đổi mật khẩu

Kết nối tới `PMP-POND-01` (`127.0.0.1:9002`) đi theo chuỗi `INFO` → đối chiếu danh tính → `AUTH` → `AUTH_OK <TOKEN>` → `GET_STATUS`:

```text
[Client -> 9002] INFO  ->  WATER_PUMP / ID: PMP-POND-01 / TCP Port: 9002
[Client -> 9002] AUTH 66e7bcd204ae9db6bb2c12a0eb3ea8d2 aquacare123
[9002 -> Client] AUTH_OK 9f3c...<64-hex-token>...a41e
```

Lệnh chưa xác thực nhận `ERR|UNAUTHENTICATED`. Khi trỏ nhầm `PMP-POND-01` (`WATER_PUMP`) vào cổng `9003` (`AER-POND-01`), cả CLI (`ENODEV`) và Bridge (`409 DEVICE_IDENTITY_MISMATCH`) đều ngắt ngay sau `INFO` mà không gửi `AUTH`. Lệnh `CHANGE_PASS` (`passwd` tắt echo) trả `ERR|WRONG_PASSWORD` nếu sai mật khẩu cũ và `OK|PASSWORD_CHANGED` khi đổi sang `aqua2026!`; ở phiên mới, mật khẩu cũ `aquacare123` bị từ chối với `AUTH_FAIL` (HTTP `401`) còn mật khẩu mới đăng nhập thành công (Hình 8, Hình 9).

> **[CHÈN HÌNH 8: Xác thực, từ chối sai danh tính 409 và đổi mật khẩu]**
> *Gợi ý nội dung cần chèn:* Chụp hộp thoại kết nối Web báo `409 DEVICE_IDENTITY_MISMATCH`, hộp thoại đổi mật khẩu thành công và terminal xác nhận mật khẩu cũ bị `AUTH_FAIL`.

*Hình 8. Màn hình kết nối xác thực thiết bị và xử lý từ chối sai danh tính (`409`) / đổi mật khẩu.*

> **[CHÈN HÌNH 9: Biểu đồ trình tự xác thực và điều khiển đa ứng dụng]**
> *Gợi ý nội dung cần chèn:* Vẽ biểu đồ trình tự 4 làn (CLI, Web, Bridge Node.js, `device_server`) cho chuỗi `INFO`, kiểm tra danh tính, `AUTH`, điều khiển và `GET_STATUS`.

*Hình 9. Biểu đồ trình tự trao đổi bản tin giữa CLI/Web, Cầu nối Node.js và `device_server` khi xác thực và điều khiển.*

## 5.3 Điều khiển trực tiếp, thiết lập thông số và đồng bộ hai đầu

Khi CLI và Web cùng giữ phiên song song vào Ao A1, thao tác từ một đầu cập nhật tức thời sang đầu kia qua `GET_STATUS`. Từ CLI, `set-pump 15.0 3.0` và `on` trên `PMP-POND-01` khiến Web hiển thị `15.0 m³/h`, `3.0 h`, `BẬT` và vòi bơm 3D (`pond3d.js`) phun nước theo lưu lượng mới; Web tắt nguồn thì CLI thấy ngay `OFF`. Ngược lại, Web cấu hình `AER-POND-01` ở `180 rpm`, 3 khung `05:00-07:30,12:00-13:30,17:30-19:30` và bật nguồn (`deviceDrafts` + `patchDeviceCard` giữ nguyên ô đang nhập khi polling); CLI khớp đủ thông số còn guồng quạt 3D quay nhanh, tạo bọt oxy. Trên `FDR-POND-01`, CLI chạy `set-feed 08:00 0.8`, cập nhật tại chỗ `set-feed 07:00 2.0` (`3 / 8` lịch) và `feed-now 1.2`; Web tăng `"1 lần thủ công"` và mô hình 3D rải hạt thức ăn thu hút tôm (Hình 10, Hình 11).

> **[CHÈN HÌNH 10: Thiết lập thông số và điều khiển trực tiếp từ CLI và Web]**
> *Gợi ý nội dung cần chèn:* Chụp song song terminal CLI (`set-pump`, `set-feed`, `feed-now`, `status`) và lưới thẻ Web hiển thị cùng thông số đã đồng bộ.

*Hình 10. Thiết lập thông số bơm nước, quạt sục khí, máy cho ăn và điều khiển trực tiếp từ giao diện dòng lệnh và Web.*

> **[CHÈN HÌNH 11: Mô hình ao nuôi 3D khi các thiết bị vận hành đồng thời]**
> *Gợi ý nội dung cần chèn:* Chụp canvas 3D góc isometric khi Ao A1 đồng thời bật bơm nước, quạt sục khí, máy cho ăn rải hạt thu hút tôm và phao cảm biến.

*Hình 11. Mô hình ao nuôi 3D trực quan hóa trạng thái vận hành đồng thời của bơm nước, quạt sục khí và máy cho ăn.*

## 5.4 Thử nghiệm tự động phun vôi và kiểm tra nhật ký thiết bị

Khi `PHB-POND-01` bật (`Wca = 2,5 kg`, `pHmin = 7,0`) và `SEN-POND-01` đo `pH = 7,50` (`MONITORING`), khởi chạy lại `SEN-POND-01` với `--ph 6.6` (hoặc nâng `target_ph_min` Ao A1 lên `8,0`) khiến Bridge gửi `SET_PH ... 2.5 7 6.6` kích hoạt `AUTO_LIME`: Web báo cảnh báo pH, nhãn `"Đã phun 2.5 kg vôi"` (`DOSED`) và hiệu ứng mây vôi 3D; các chu kỳ polling 5 giây sau giữ nguyên `dosing_count = 1` (chống spam) rồi mở khóa về `MONITORING` khi pH trở lại `7,50`. Truy vấn `GET_LOGS` từ CLI (`logs 10`) và Web khớp 100% `PHB-POND-01.log`, không lộ mật khẩu hay token (Hình 12, Bảng 5):

```text
[2026-12-28 15:55:46] [PHB-POND-01] [CONTROL] pH balancer params updated Wca=2.50 kg pHmin=7.00 current_pH=6.60 by app 04d14932f9509562fa6af48a162c440e
[2026-12-28 15:55:46] [PHB-POND-01] [AUTO_LIME] PHB-POND-01 | AUTO_LIME | pH=6.60 | pHmin=7.00 | Wca=2.50kg | SUCCESS
```

> **[CHÈN HÌNH 12: Cảnh báo tự động phun vôi AUTO_LIME và đối chiếu nhật ký GET_LOGS]**
> *Gợi ý nội dung cần chèn:* Chụp Web hiển thị cảnh báo pH thấp, thẻ `PHB-POND-01` "Đã phun 2.5 kg vôi", hiệu ứng phun vôi 3D và bảng Nhật Ký có `[AUTO_LIME] ... SUCCESS` đối chiếu với `logs 10`.

*Hình 12. Cảnh báo tự động phun vôi `AUTO_LIME` khi độ pH giảm dưới ngưỡng và đối chiếu nhật ký qua `GET_LOGS`.*

*Bảng 5. Đối chiếu kết quả thao tác và trạng thái đồng bộ giữa giao diện dòng lệnh (CLI) và giao diện Web 3D.*

| Kịch bản | Phát lệnh | Đối chiếu | Kết quả xác nhận |
| :--- | :--- | :--- | :--- |
| Quét UDP & gán Ao A1 | CLI, Web | Hai phía | Đủ 5/5 thiết bị UDP `9100`; chặn gán trùng Ao A2 (`EEXIST` / `409`) |
| Sai danh tính `9003` | CLI, Web | `.log`, UI | Ngắt sau `INFO`, không gửi `AUTH` (`ENODEV` / `409 MISMATCH`) |
| Đổi mật khẩu `PMP` | CLI (`passwd`) | Web, `.log` | Sai cũ báo `WRONG_PASSWORD`; phiên mới từ chối cũ (`AUTH_FAIL`) |
| Bơm (`15 m³/h`, `3 h`) | CLI → Web tắt | Web 3D ↔ CLI | 3D phun nước theo lưu lượng mới; Web tắt thì CLI thấy `OFF` |
| Quạt (`180 rpm`, 3 khung) | Web | CLI, 3D | CLI khớp 3 khung; quạt 3D tạo bọt; bản nháp Web không mất khi poll |
| Cho ăn (`SET_FEED`, `FEED_NOW`) | CLI | Web, 3D | Cập nhật `07:00` tại chỗ (`3 / 8`); `manual=1`, 3D rải hạt hút tôm |
| `AUTO_LIME` & `GET_LOGS` | `SEN` `--ph 6.6` | Web 3D, `.log` | Phun 1 lần, chống spam, re-arm tại `7,50`; 0 dòng lộ bí mật |

Khi dừng đột ngột `PMP-POND-01` (`SIGINT`), server thu hồi phiên, ghi `[DISCONNECT]`/`[SHUTDOWN]` rồi đóng socket. Phía CLI phát hiện `EOF` qua `device_connection_check_peer()`, xóa token và báo `FAILED`; phía Web hủy phiên qua `onCloseCallback`, đưa thẻ về `"CHƯA KẾT NỐI"`, mở lại hộp thoại đăng nhập nếu gặp `401`, chuyển `PH_BALANCER` về `NO_SENSOR` (`SET_PH ... 0`) khi cảm biến rớt mạng và tự đồng bộ lại qua `pendingPhSync` khi kết nối lại.

# Chương 6. Kiểm thử đơn vị và độ bao phủ mã nguồn

## 6.1 Phương pháp kiểm thử cô lập và đo độ bao phủ

Hai bộ kiểm thử **C Backend** và **Node.js Bridge** chạy cô lập, không sửa `ponds.json` hay để tệp rác. Phía C chạy `scripts/run_c_coverage.sh` trong `mktemp -d` (`/tmp`), biên dịch 8 module lõi và 8 `test_*.c` bằng `gcc -Wall -Wextra -std=c11 -O0 --coverage -pthread -lm`, đo `gcov` [7] và dọn qua `trap`. Phía Node.js dùng thuần `node:test`, `node:assert/strict` [6] cùng phủ V8 (`npm run test:coverage`, **0 gói npm ngoài**), `ponds.json` tạm trong `os.tmpdir()` và mock trên `127.0.0.1:0`. Độ phủ đọc theo **phủ dòng** (trọng số), **phủ hàm** và **phủ nhánh** (thấp hơn dòng do nhánh lỗi OS hiếm chạy).

## 6.2 Kết quả độ bao phủ C Backend và Node.js Bridge

Phép đo ngày **28/12/2026** (commit `9cfa45d`): C Backend trên **WSL2 Ubuntu 26.04.1 LTS** với **GCC/`gcov` 15.2.0** (`scripts/run_c_coverage.sh`, `gcov -b -f -n`), Bridge trên **Windows 11 x64** với **Node.js `v24.15.0`** (`npm run test:coverage`), minh họa tại Hình 13.

> **[CHÈN HÌNH 13: Kết quả đo độ bao phủ mã nguồn C Backend và Node.js Bridge]**
> *Gợi ý nội dung cần chèn:* Chụp ghép đầu ra `bash scripts/run_c_coverage.sh` (8/8 C PASS + `gcov`) và `npm run test:coverage` (13/13 Node PASS).

*Hình 13. Kết quả đo độ bao phủ mã nguồn của C Backend (`gcov`) và Node.js Bridge (`node:test`).*

Cả **8/8 bộ test C** đạt **100% PASS** (1 cảnh báo `-Wunterminated-string-initialization` ở `test_tcp_stream.c:353`), tổng hợp tại Bảng 6.

*Bảng 6. Kết quả đo độ bao phủ dòng mã nguồn của 8 module cốt lõi C Backend bằng `gcov`.*

| Module C | Dòng | Đã phủ | Chưa phủ | Phủ dòng | Hàm |
| :--- | :---: | :---: | :---: | :---: | :---: |
| `tcp_stream.c` | 151 | 143 | 8 | **94.70%** | 7/7 |
| `device.c` | 634 | 582 | 52 | **91.80%** | 37/37 |
| `discovery.c` | 361 | 300 | 61 | **83.10%** | 17/17 |
| `auth.c` | 106 | 97 | 9 | **91.51%** | 10/10 |
| `control.c` | 690 | 588 | 102 | **85.22%** | 32/32 |
| `device_connection.c` | 320 | 256 | 64 | **80.00%** | 14/14 |
| `device_log.c` | 147 | 127 | 20 | **86.39%** | 9/9 |
| `pond.c` | 537 | 451 | 86 | **83.99%** | 28/28 |
| **Tổng (8 module)** | **2,946** | **2,544** | **402** | **86.35%** | **154/154 (100.00%)** |

Trên C Backend, **154/154 hàm (100.00%)** đã chạy, **97.64% nhánh duyệt** (`2,395/2,453`), **70.49% nhánh kích hoạt ≥ 1** (`1,729/2,453`) và **91.07% lời gọi** (`469/515`). Ba module lõi vượt `90%` (`tcp_stream.c` **94.70%**, `device.c` **91.80%**, `auth.c` **91.51%**); tổng phủ dòng đạt **86.35%**, kém cổng `90.0%` (`scripts/run_c_coverage.sh` thoát mã `1` dù 8/8 test PASS). `402` dòng chưa phủ chủ yếu là nhánh lỗi OS cần tiêm lỗi: nhánh dự phòng PRNG khi mở `/dev/urandom` thất bại trong `read_random_u32()` (`56.52%`), nhánh lỗi `getrandom(2)` [5] trong `auth.c`, lỗi `malloc`, `socket`/`setsockopt`/`select`/`EINTR` và lỗi đĩa `fopen`/`rename`.

Trên Node.js Bridge, **13/13 test** PASS trong **730.01 ms** (`ponds`: 3, `protocol`: 9, `server`: 1). Bảng 7 cho thấy cả 3 tệp và tổng thể vượt `90.0%` (**91.81% dòng**, `+1.81%`, **77.24% nhánh**, **93.62% hàm**); phần trống là nhánh phòng thủ (`ponds.js:35-36`, timeout/lỗi UDP và broadcast ở `protocol.js` do dùng `127.0.0.1`, lỗi tĩnh `403`/`404`/`500` và `require.main === module` ở `server.js:1419-1425`).

*Bảng 7. Kết quả đo độ bao phủ dòng, nhánh và hàm của Node.js Protocol Bridge bằng `node:test`.*

| Tệp (`frontend/server/`) | Dòng | Nhánh | Hàm |
| :--- | :---: | :---: | :---: |
| `ponds.js` | **99.32%** | 93.40% | **100.00%** |
| `protocol.js` | **91.80%** | 82.16% | 92.86% |
| `server.js` | **90.26%** | 72.34% | 91.43% |
| **Tổng `frontend/server/`** | **91.81%** | **77.24%** | **93.62%** |

## 6.3 Tình huống kiểm thử trọng tâm và kiểm chứng hành vi biên

Bảng 8 tóm lược tình huống biên đã xác minh qua 8 bộ test C và 13 test Node.js (100% PASS).

*Bảng 8. Tổng hợp các tình huống kiểm thử đơn vị và tích hợp trọng tâm theo thành phần.*

| Thành phần | Tình huống biên và hành vi đã xác minh |
| :--- | :--- |
| `tcp_stream.c` (`test_tcp_stream`) | Tách 1+2 B, ghép 2 khung, nhị phân, rỗng vs `EOF`, 256 KiB, `EMSGSIZE`, `ECONNRESET`. |
| `device.c` (`test_device`) | 5 loại, 100 ID duy nhất, chặn `NaN`/`Infinity`, 8 lịch (`ENOSPC`); `AUTO_LIME` chống spam, *re-arm*, `EOVERFLOW`. |
| `discovery.c` (`test_discovery`) | `SCAN\|1`/`HERE\|1`, chặn sai nonce/cổng/`NUL`/>512 B; quét 1 & 5 thiết bị (`SO_REUSEADDR`); gói rác, timeout. |
| `auth.c` (`test_auth`) | `APP_ID` 128-bit & token 64 hex, chặn sai pass/token, thu hồi, `AUTH` phân mảnh, 8 luồng `pthread`. |
| `device_connection.c` (`test_connection`) | `INFO` phân mảnh, chống trùng (`EALREADY`), tiền kiểm `INFO` trước `AUTH` (`ENODEV`), timeout, nối lại. |
| `control.c` (`test_control`) | `SET_POWER`/`CHANGE_PASS`/`SET_PUMP`/`SET_AERATOR`/`SET_PH` (5/6 tham số)/`SET_FEED`/`FEED_NOW`/`GET_STATUS` (`PH_BALANCER` 11 & 16 trường)/`GET_LOGS`. |
| `device_log.c` (`test_device_log`) | Khử `\n`/`\r`/`\t`, nạp tệp cũ, 40 dòng kiểm chứng vòng đệm 32 (`OK\|LOGS\|32\|40`), `[AUTO_LIME]`, `ENOSPC`. |
| `pond.c` (`test_pond`) | CRUD, thể tích `area * depth`, 32 thiết bị/ao (`EEXIST`), lưu nguyên tử, từ chối tệp hỏng (`EPROTO`). |
| `protocol.js`, `ponds.js` | `TcpFramedClient` phân mảnh/đa khung/>1 MiB; `discoverDevices()`; `STATUS` 11 & 16 trường; `PondStore` `409` & JSON hỏng. |
| `server.js` (`server.test.js`) | 7 mock TCP 4-byte: `409 DEVICE_IDENTITY_MISMATCH`, `401`, `502`; đồng bộ `ENV_SENSOR → PH_BALANCER` (`OFF`/`DOSED`/chống spam/`NO_SENSOR`/`DEVICE_OUTDATED`). |

# Chương 7. Kiểm thử khả năng chịu tải

## 7.1 Điều kiện đo và cách đọc kết quả

Phép đo ngày **28/12/2026** (commit `9cfa45d`) trên **Windows 11 Home Single Language** (`Windows_NT 10.0.26300`, `x64`), **13th Gen Intel(R) Core(TM) i5-1335U** (12 luồng; WSL2 6×2 = 12 vCPU, `2496 MHz`), RAM **15.71 GiB** (`16,869,421,056` B). C Backend chạy trên **WSL2 Ubuntu 26.04.1 LTS** (kernel `6.18.33.2-microsoft-standard-WSL2`), **GCC 15.2.0** (`-O2 -Wall -Wextra -std=c11 -pthread -lm`); Bridge chạy trên **Node.js `v24.15.0`** (Windows) qua `127.0.0.1` (keep-alive `maxSockets: 64`).

**Thông lượng (`req/s`)** là tổng yêu cầu chia thời gian thực; **phân vị (`p50`/`p95`/`p99`/`min`/`avg`/`max`)** đo khứ hồi bằng `clock_gettime(CLOCK_MONOTONIC)` và `performance.now()` (`p50`: trung vị; `p95`/`p99`: đuôi trễ 5%/1% chậm nhất). **SLA** yêu cầu **0.00% lỗi**, **`p99 < 500.0 ms`** (C) và **`p99 < 1,000 ms`** kèm `AUTO_LIME` (Node.js).

## 7.2 Kiểm thử đa kết nối TCP trên C Backend

`test_load.c --self-test` tự chạy **`device_server` thật** (`WATER_PUMP`, đơn tiến trình `select()`) trên `127.0.0.1` với `N` luồng `pthread`; mỗi luồng chạy `INFO` → `AUTH` → `50` lệnh (`GET_STATUS`, `SET_POWER`, `SET_PUMP`, `GET_LOGS`), tổng `52` lượt/luồng (Bảng 9).

*Bảng 9. Kết quả kiểm thử chịu tải đa kết nối TCP framing trên C Backend (`test_load.c`).*

| Luồng | Tổng (Lỗi) | Lỗi % | Thời gian (ms) | Req/s | Min / Avg / p50 (ms) | p95 / p99 / Max (ms) | SLA |
| :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| 20 | 1,040 (0) | **0.00%** | 2,278.69 | **456.40** | 0.362 / 43.357 / 43.992 | 47.722 / **48.127** / 48.387 | **PASS** |
| 50 | 2,600 (0) | **0.00%** | 2,281.08 | **1,139.81** | 0.132 / 43.450 / 44.010 | 48.037 / **48.288** / 48.747 | **PASS** |
| 100 | 5,200 (0) | **0.00%** | 2,347.02 | **2,215.57** | 0.108 / 43.887 / 44.052 | 48.175 / **49.545** / 79.195 | **PASS** |

Qua **8,840 yêu cầu**, `device_server` đạt **0.00% lỗi**, mở rộng gần tuyến tính: tải `5×` (20 → 100 luồng) tăng thông lượng **4.85×** (**456.40** → **2,215.57 req/s**), `p50` phẳng `43.992–44.052 ms`, `p99` đạt **48.127–49.545 ms** (< `1/10` SLA). Mức `p50 ≈ 44.0 ms` dù `min = 0.108–0.362 ms` (`2.28–2.35 s` ≈ `52×44 ms`) do `tcp_send_message()` (`tcp_stream.c:84–88`) gọi hai `send()` thiếu `TCP_NODELAY`, gây **Nagle + Linux Delayed ACK 40 ms**; gom một bộ đệm (`writev()`/`tcp_encode_message()`, như `device_server.c`) kèm `TCP_NODELAY` sẽ hạ trễ dưới miligiây.

## 7.3 Kiểm thử hỗn hợp trên Node.js Protocol Bridge

`frontend/test/load_test.js` (`npm run test:load`) dựng `createBridgeApp` cô lập (`127.0.0.1:54367`) nối **15 mock TCP 4-byte** (5 loại trong `POND-LOAD-01`, `target_ph_min = 7.5`, cảm biến `pH = 7.1`, cùng 10 thiết bị churn) cho 3 kịch bản: **HTTP API Burst** (`30×25`), **Auth Control & Sync Load** (`15×24`, đồng bộ `ENV_SENSOR → PH_BALANCER`) và **Connect/Auth/Churn + 409** (`10×5×4`, chặn `409 DEVICE_IDENTITY_MISMATCH`), ghi ở Bảng 10 và Hình 14.

*Bảng 10. Kết quả kiểm thử chịu tải hỗn hợp trên Node.js Protocol Bridge (`load_test.js`).*

| Kịch bản (`load_test.js`) | Req | Worker | Ok / Lỗi | Req/s | p50 / p95 / p99 / Max (ms) | Peak RSS | SLA |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| 1. HTTP API Burst | 750 | 30 | 750/0 (0.00%) | **4,134.6** | 6.7 / 12.2 / **25.1** / 26.4 | 70.5 MB | **PASS** |
| 2. Auth Control & Sync Load | 360 | 15 | 360/0 (0.00%) | **3,107.9** | 4.1 / 8.0 / **17.9** / 18.8 | 68.2 MB | **PASS** |
| 3. Connect/Auth/Churn + 409 | 200 | 10 | 200/0 (0.00%) | **2,870.7** | 2.7 / 6.9 / **7.5** / 7.7 | 68.6 MB | **PASS** |
| **Tổng hợp** | **1,310** | **10–30** | **1,310/0 (0.00%)** | **2,870.7–4,134.6** | **2.7–6.7 / 6.9–12.2 / ≤ 25.1 / ≤ 26.4** | **70.5 MB** | **ALL PASS** |

> **[CHÈN HÌNH 14: Biểu đồ tổng hợp thông lượng và phân vị độ trễ kiểm thử chịu tải]**
> *Gợi ý nội dung cần chèn:* Vẽ hai biểu đồ từ Bảng 9–10 so sánh thông lượng (`req/s`) và `p50`/`p95`/`p99` (`ms`) kèm SLA `500 ms` và `1,000 ms`.

*Hình 14. Biểu đồ tổng hợp thông lượng và phân vị độ trễ kiểm thử chịu tải của C Backend và Node.js Bridge.*

Cả **1,310 yêu cầu** đạt **0.00% lỗi**, thông lượng **2,870.7–4,134.6 req/s**, `p99 ≤ 25.1 ms` (~40× dưới SLA) và Peak RSS **68.2–70.5 MB**. Nhờ `encodeFrame()` ghi liền một `Buffer`, cầu nối tránh Delayed ACK (`p50 = 2.7–6.7 ms`), Kịch bản 2 chốt đúng 1 lần phun vôi (**`PH auto-lime synced=1`**) và Kịch bản 3 chặn 50/50 lượt `409 DEVICE_IDENTITY_MISMATCH`.

Về giới hạn, phép đo chạy trên `127.0.0.1` nên thiếu mất gói/*jitter* Wi-Fi/WAN, `load_test.js` dùng mock Node.js, TCP chưa bật **TLS 1.3/HTTPS**, và `select(2)` [4] bị chặn ở `FD_SETSIZE` (`1024`, `O(max_fd)`). Hướng cải tiến: gom bộ đệm + `TCP_NODELAY` cho `tcp_send_message()`, chuyển máy chủ C sang `poll()`/`epoll()` bọc TLS và bổ sung *soak test*.

# Tài liệu tham khảo

[1] W. Eddy (biên tập), IETF, *Transmission Control Protocol (TCP)*, RFC 9293, tháng 8/2022, mục 2.2 về dịch vụ dòng byte. [https://www.rfc-editor.org/rfc/rfc9293.html](https://www.rfc-editor.org/rfc/rfc9293.html)

[2] J. Postel, IETF, *User Datagram Protocol (UDP)*, RFC 768, tháng 8/1980. [https://www.rfc-editor.org/rfc/rfc768.html](https://www.rfc-editor.org/rfc/rfc768.html)

[3] S. Deering, IETF, *Host Extensions for IP Multicasting*, RFC 1112, tháng 8/1989. [https://www.rfc-editor.org/rfc/rfc1112.html](https://www.rfc-editor.org/rfc/rfc1112.html)

[4] Linux man-pages, *select(2) — synchronous I/O multiplexing*. [https://man7.org/linux/man-pages/man2/select.2.html](https://man7.org/linux/man-pages/man2/select.2.html)

[5] Linux man-pages, *getrandom(2) — obtain a series of random bytes*. [https://man7.org/linux/man-pages/man2/getrandom.2.html](https://man7.org/linux/man-pages/man2/getrandom.2.html)

[6] Node.js Documentation, *Modules `http`, `net`, `dgram` và `node:test`*. [https://nodejs.org/api/](https://nodejs.org/api/)

[7] GNU Compiler Collection (GCC), *gcov — a Test Coverage Program*. [https://gcc.gnu.org/onlinedocs/gcc/Gcov.html](https://gcc.gnu.org/onlinedocs/gcc/Gcov.html)

[8] Nguyễn Tiến Đạt và Đàm Đức Huy, *AquaCare Simulator — Hệ thống mô phỏng giám sát và điều khiển thiết bị chăm sóc hải sản trong hồ nuôi*. Mã nguồn và tài liệu kỹ thuật của nhóm, phiên bản `9cfa45d`. [https://github.com/nguyendat1603/aquacare-simulator](https://github.com/nguyendat1603/aquacare-simulator)

*Các liên kết tham khảo được rà soát lần cuối ngày 28/12/2026.*

# Nguồn hình ảnh và số liệu

- **Hình ảnh và sơ đồ:** Logo ĐHBK Hà Nội & SOICT (trang bìa) và 14 hình minh họa (`Hình 1`–`Hình 14`), phân tách thành hai nhóm:
  + **6 sơ đồ kỹ thuật và biểu đồ thực đo do nhóm trực tiếp dựng từ mã nguồn và bộ đo (`Hình 1`, `5`, `6`, `9`, `13`, `14`):** sơ đồ kiến trúc 3 tầng (`Hình 1`), mô hình dữ liệu ERD (`Hình 5`), máy trạng thái & kiểm chứng `AUTO_LIME` (`Hình 6`), biểu đồ trình tự xác thực – điều khiển đa ứng dụng (`Hình 9`), biểu đồ độ bao phủ `gcov`/`node:test` (`Hình 13`) và biểu đồ kiểm thử chịu tải (`Hình 14`).
  + **Ảnh chụp thực nghiệm giao diện Web 3D, dòng lệnh CLI và Wireshark (`Hình 2`, `3`, `4`, `7`, `8`, `10`, `11`, `12`) và Logo ĐHBK Hà Nội & SOICT:** chèn trực tiếp từ ảnh chụp chạy hệ thống thật của nhóm.
- **Số liệu (`Bảng 6`, `7`, `9`, `10`):** Đo ngày **28/12/2026** (commit `9cfa45d`, cấu hình mục 7.1) qua `scripts/run_c_coverage.sh`, `npm run test:coverage`, `./test_load --self-test` (20/50/100 × 50, `-O2`) và `npm run test:load`.
