
# aquacare-simulator
Hệ thống chăm sóc hải sản trong hồ nuôi bao gồm các bộ phận:
 - Các cảm biến môi trường đo đạc nồng độ muối, nồng độ oxi, độ pH trong nước
 - Bộ phận bơm nước với lưu lượng V (m3/giờ) và bơm trong T (giờ) do người dùng thiết lập.
 - Bộ phận quạt sục khí bề mặt với tốc độ quay C (vòng/phút), hoạt động theo các khoảng thời gian trong ngày do người dùng thiết lập.
 - Bộ phận cân bằng độ pH bằng phun vôi bột với lượng Wca(kg) mỗi lần khi độ pH giảm xuống dưới mức pHmin
 - Bộ phận máy cho ăn tự động, hoạt động theo các thời điểm trong ngày với lượng thức ăn Wf(kg) mỗi lần.
 Xây dựng ứng dụng mô phỏng bao gồm 2 loại chương trình:
 - Chương trình mô phỏng các loại cảm biến và thiết bị:
 + Mỗi thiết bị có một giá trị ID duy nhất
 + Lắng nghe các thông điệp quét trên một cổng ứng dụng nào đó.
 + Khi nhận được yêu cầu kết nối, kiểm tra mật khẩu trong thông điệp. Nếu mật khẩu trùng khớp thì gửi lại thông điệp có chứa các thông tin về thiết bị. Để quản lý các ứng dụng đã được xác thực, thiết bị tạo ra một giá trị token ngẫu nhiên gắn với ID của ứng dụng.
 + Thực hiện các lệnh điều khiển bật/tắt, thiết lập thông số hoạt động
 - Chương trình điều khiển cho người dùng, gồm các chức năng:
 + Mỗi ứng dụng cài đặt được khởi tạo một giá trị ID ngẫu nhiên
 + Quản lý các hồ nuôi
 + Khi thực hiện lệnh quét, chương trình quét các thiết bị và hiển thị loại thiết bị và ID cho người dùng. Người dùng thêm thiết bị mới này vào danh sách thiết bị trong hồ nuôi.
 + Người dùng yêu cầu kết nối tới thiết bị. Chương trình gửi mật khẩu do người dùng nhập và ID của ứng dụng.
 + Đổi mật khẩu của thiết bị
 + Người dùng có thể điều khiển bật/tắt, thiết lập thông số hoạt động

Cách cho điểm: 
 - Xử lý truyền dòng: 1 điểm
 - Cài đặt cơ chế vào/ra socket trên server: 2 điểm
 - Xác thực truy cập điều khiển: 1 điểm
 - Khởi tạo các thông số cho thiết bị: 1 điểm
 - Quét thiết bị: 2 điểm
 - Kết nối thiết bị: 2 điểm
 - Đổi mật khẩu: 1 điểm
 - Điều khiển bật tắt: 1 điểm
 - Thiết lập thông số cho bộ phận bơm nước: 1 điểm
 - Thiết lập thông số cho quạt sục khí bề mặt: 1 điểm
 - Thiết lập thông số cho bộ cân bằng pH: 1 điểm
 - Thiết lập thông số cho bộ phận cho ăn tự động: 1 điểm
 - Điều khiển trực tiếp (Bơm nước, sục khí, cho ăn) bên cạnh các cơ chế lập lịch: 1 điểm
 - Lấy thông tin, thông số mỗi loại thiết bị(cảm biến môi trường, bơm nước, sục khí, cân bằng pH, cho ăn): 2 điểm
 - Ghi log hoạt động trên mỗi thiết bị: 1 điểm
 - Quản lý thông tin hồ nuôi: 1 điểm

## Module xử lý truyền dòng TCP

Module `tcp_stream.c` và `tcp_stream.h` đóng gói mỗi thông điệp thành tiền tố
độ dài 4 byte (network byte order) và phần dữ liệu. `tcp_send_message()` gửi
đủ tiền tố và nội dung, kể cả khi `send()` chỉ gửi được một phần.
`tcp_receive_message()` đọc đủ một thông điệp, không làm mất dữ liệu của thông
điệp kế tiếp nếu nhiều thông điệp đã được nhận cùng lúc. Kích thước dữ liệu tối
đa là 1 MiB. Hàm nhận trả về `1` khi nhận thành công, `0` khi phía bên kia đóng
kết nối đúng giữa hai thông điệp, và `-1` khi có lỗi; dữ liệu nhận được do bên
gọi cấp phát và cần giải phóng bằng `free()`.

### Echo server dùng `select()`

Server dùng socket non-blocking và `select()` để theo dõi socket lắng nghe cùng
các Client. Mỗi Client có parser và hàng đợi gửi riêng; dữ liệu chưa đủ một
khung được giữ lại mà không chặn các Client khác. Hàng đợi gửi cũng xử lý
trường hợp `send()` chỉ gửi được một phần. Mỗi Client được giới hạn hàng đợi
gửi ở 4 MiB; Client vượt giới hạn sẽ bị ngắt kết nối.

Biên dịch trên Ubuntu/Linux:

```sh
gcc -Wall -Wextra -std=c11 tcp_stream.c tcp_server.c -o tcp_server
gcc -Wall -Wextra -std=c11 tcp_stream.c tcp_client.c -o tcp_client
gcc -Wall -Wextra -std=c11 -pthread tcp_stream.c test_tcp_stream.c -o test_tcp_stream
```

Chạy Server (cổng mặc định `9000`, có thể chỉ định cổng khác):

```sh
./tcp_server 9000
```

Trong terminal khác, gửi một thông điệp và xem phản hồi:

```sh
./tcp_client 127.0.0.1 9000 "Xin chao server"
```

Để thử nhiều Client cùng lúc, mở thêm terminal và chạy lệnh `tcp_client` với
các thông điệp khác nhau; Server phục vụ chúng trong một tiến trình, không tạo
thread/process riêng cho từng kết nối. Dừng Server bằng `Ctrl+C`.

Chương trình kiểm thử dùng `socketpair()` để kiểm tra thông điệp bị chia nhỏ,
nhiều thông điệp liên tiếp, dữ liệu nhị phân, thông điệp rỗng và thông điệp lớn:

```sh
gcc -Wall -Wextra -std=c11 -pthread tcp_stream.c test_tcp_stream.c -o test_tcp_stream
./test_tcp_stream
```

## Module khởi tạo thông số thiết bị

Module `device.h` và `device.c` định nghĩa cấu trúc dữ liệu `struct aquacare_device`, sinh mã định danh duy nhất (`<PREFIX>-<8HEX>-<4SEQ>`), thiết lập mật khẩu mặc định cho mô phỏng, kiểm tra tính hợp lệ và khởi tạo thông số mặc định cho cả 5 loại thiết bị trong hồ nuôi. Khi chạy nhiều thiết bị, hãy đặt mật khẩu riêng cho từng thiết bị bằng `--password`:

- `ENV_SENSOR` (`SEN`): Cảm biến môi trường — mặc định bật (`ON`), độ mặn `20.0 ppt`, oxy hòa tan `6.5 mg/L`, độ pH `7.5`.
- `WATER_PUMP` (`PMP`): Bộ phận bơm nước — mặc định tắt (`OFF`), lưu lượng `V = 10.0 m3/giờ`, thời gian bơm `T = 1.0 giờ`.
- `AERATOR` (`AER`): Quạt sục khí bề mặt — mặc định tắt (`OFF`), tốc độ `C = 120.0 vòng/phút`, lịch mặc định `05:00-07:00`, `17:00-19:00`.
- `PH_BALANCER` (`PHB`): Bộ cân bằng pH — mặc định tắt (`OFF`), lượng vôi `Wca = 2.5 kg`, ngưỡng `pHmin = 7.0`, pH hiện tại `7.5`.
- `AUTO_FEEDER` (`FDR`): Máy cho ăn tự động — mặc định tắt (`OFF`), hai lịch mặc định `07:00` và `17:00`, mỗi lần `Wf = 1.5 kg`.

Biên dịch và chạy kiểm thử khởi tạo thiết bị trên Ubuntu/Linux:

```sh
gcc -Wall -Wextra -std=c11 device.c test_device.c -o test_device
./test_device
```

## Module quét thiết bị (Device Discovery)

Module `discovery.h` và `discovery.c` triển khai cơ chế quét thiết bị qua UDP (cổng mặc định `9100`, địa chỉ multicast `239.255.42.99` kết hợp broadcast):

- Gói tin yêu cầu quét: `AQUACARE_SCAN|1|<nonce>`
- Gói tin phản hồi từ thiết bị: `AQUACARE_HERE|1|<nonce>|<device_type>|<device_id>|<tcp_port>|<is_on>|<device_name>`

Các chương trình kèm theo:
- `device_server.c`: Chương trình mô phỏng thiết bị dùng `select()` đơn tiến trình, vừa lắng nghe kết nối TCP non-blocking vừa lắng nghe gói tin quét UDP.
- `device_scanner.c`: Công cụ phía người dùng gửi gói tin quét UDP, thu thập và hiển thị bảng các thiết bị tìm thấy (`TYPE`, `DEVICE ID`, `IP`, `TCP PORT`, `STATE`, `NAME`).
- `test_discovery.c`: Bộ kiểm thử codec gói tin và quét đồng thời 5 loại thiết bị trên cùng một cổng UDP.

Biên dịch trên Ubuntu/Linux:

```sh
gcc -Wall -Wextra -std=c11 tcp_stream.c device.c discovery.c auth.c control.c device_log.c device_server.c -o device_server
gcc -Wall -Wextra -std=c11 device.c discovery.c device_scanner.c -o device_scanner
gcc -Wall -Wextra -std=c11 -pthread device.c discovery.c test_discovery.c -o test_discovery
./test_discovery
```

Chạy thử nhiều thiết bị trên các terminal khác nhau và quét từ `device_scanner`:

```sh
./device_server --type env_sensor --port 9001
./device_server --type water_pump --port 9002 --flow 12.5 --duration 2
./device_server --type aerator --port 9003 --rpm 150 --schedule 05:00-07:30,17:30-19:30
./device_scanner 9100 1500
```

## Xác thực truy cập thiết bị

`device_server.c` xác thực từng kết nối TCP riêng bằng Device ID ứng dụng và
mật khẩu thiết bị. Token 256-bit được tạo từ `getrandom()` của Linux, gắn với
Application ID và kết nối hiện tại; token bị thu hồi khi kết nối đóng. Hàm
`auth_session_validate()` cho phép các lệnh điều khiển sau này kiểm tra token
và Application ID. Các lệnh chưa xác thực ngoài `PING`/`INFO` bị từ chối.

Thông điệp vẫn dùng framing TCP 4 byte hiện có; payload xác thực là
`AUTH <APP_ID> <PASSWORD>`, phản hồi thành công là `AUTH_OK <TOKEN>` và thất
bại là `AUTH_FAIL`. Client tạo Application ID ngẫu nhiên, hỏi mật khẩu mà
không echo ra terminal và giữ token trong bộ nhớ của phiên.

Biên dịch client và kiểm thử xác thực trên Ubuntu/Linux:

```sh
gcc -Wall -Wextra -std=c11 tcp_stream.c device.c auth.c device_connection.c control.c device_session.c device_client.c -o device_client
gcc -Wall -Wextra -std=c11 -pthread tcp_stream.c device.c auth.c test_auth.c -o test_auth
./test_auth
```

Khởi chạy thiết bị với mật khẩu riêng do người vận hành chọn, rồi xác thực từ
client:

```sh
./device_server --type env_sensor --id SEN-POND-01 --port 9001 --password "$DEVICE_PASSWORD"
./device_client SEN-POND-01 127.0.0.1 9001
```

## Kết nối thiết bị từ Controller

`device_connection.c` quản lý từng thiết bị bằng Device ID, địa chỉ IPv4 và TCP
port. Client kết nối TCP, gọi `INFO` để xác nhận Device ID ở đầu kia, sau đó
dùng giao thức `AUTH` hiện có. Chỉ khi nhận `AUTH_OK` hợp lệ trạng thái mới
thành `CONNECTED`; token và Application ID được giữ trong bộ nhớ của phiên.
Kết nối thất bại, timeout hoặc mất kết nối sẽ chuyển sang `FAILED` và xóa token.
Gọi lại API sau trạng thái lỗi sẽ tạo Application ID và token phiên mới; gọi
lặp với cùng thiết bị khi đã kết nối không tạo thêm phiên.

Các trạng thái gồm `DISCONNECTED`, `CONNECTING`, `TCP_CONNECTED`,
`AUTHENTICATING`, `CONNECTED` và `FAILED`. `device_connection_check_peer()`
phát hiện server đóng kết nối; nhấn Enter trong client để đóng bình thường và
thu hồi phiên. Chức năng quét không được lặp lại: truyền Device ID, IP và port
đã có cho client:

```sh
gcc -Wall -Wextra -std=c11 tcp_stream.c device.c auth.c device_connection.c control.c device_session.c device_client.c -o device_client
gcc -Wall -Wextra -std=c11 -pthread tcp_stream.c device.c auth.c device_connection.c test_connection.c -o test_connection
./test_connection
./device_client SEN-POND-01 127.0.0.1 9001
```

## Điều khiển bật/tắt, đổi mật khẩu và thiết lập thông số thiết bị

Module `control.h` và `control.c` xử lý các lệnh điều khiển và cấu hình có xác
thực token (`auth_session_validate()` kiểm tra `<APP_ID>` và `<TOKEN>` của phiên):

- Bật/tắt thiết bị: `SET_POWER <APP_ID> <TOKEN> <ON|OFF>`
  - Phản hồi thành công: `OK|POWER|ON` hoặc `OK|POWER|OFF` (trạng thái mới được
    cập nhật đồng thời cho lệnh `INFO` và gói tin quét UDP `AQUACARE_HERE`).
  - Với `WATER_PUMP` và `AERATOR`, Controller dùng `on`/`off` để chạy/dừng trực
    tiếp; Device Server in thông số hoạt động khi chạy và trạng thái khi dừng.
- Đổi mật khẩu thiết bị: `CHANGE_PASS <APP_ID> <TOKEN> <OLD_PASSWORD> <NEW_PASSWORD>`
  - Phản hồi thành công: `OK|PASSWORD_CHANGED` (mật khẩu mới áp dụng ngay cho
    các lần xác thực mới); sai mật khẩu cũ trả `ERR|WRONG_PASSWORD`.
- Thiết lập thông số bộ phận bơm nước (`WATER_PUMP`): `SET_PUMP <APP_ID> <TOKEN> <V> <T>`
  - Lưu lượng `V` (m3/giờ, `(0, 10000]`) và thời gian bơm `T` (giờ, `(0, 168]`).
  - Phản hồi thành công: `OK|PUMP|<V>|<T>`.
- Thiết lập thông số quạt sục khí bề mặt (`AERATOR`): `SET_AERATOR <APP_ID> <TOKEN> <C> <HH:MM-HH:MM[,HH:MM-HH:MM...]>`
  - Tốc độ quay `C` (vòng/phút, `(0, 10000]`) và danh sách khoảng thời gian trong ngày (tối đa 8 khoảng).
  - Phản hồi thành công: `OK|AERATOR|<C>|<schedules>`.
- Thiết lập thông số bộ cân bằng pH (`PH_BALANCER`): `SET_PH <APP_ID> <TOKEN> <Wca> <pHmin> [CURRENT_PH]`
  - Lượng vôi bột `Wca` (kg, `(0, 1000]`) và ngưỡng `pHmin` (`(0, 14]`).
  - Phản hồi thành công: `OK|PH_BALANCER|<Wca>|<pHmin>`.
- Thiết lập lịch máy cho ăn tự động (`AUTO_FEEDER`): `SET_FEED <APP_ID> <TOKEN> <HH:MM> <Wf>`
  - `Wf` là lượng thức ăn cho riêng thời điểm đó (kg, `(0, 1000]`); tối đa 8 thời điểm.
  - Gửi lại cùng `HH:MM` sẽ cập nhật lượng thức ăn của lịch đã có; thời điểm trùng không tạo lịch mới.
  - Phản hồi thành công: `OK|FEED|<HH:MM>|<Wf>`; thiết bị khác loại trả `ERR|WRONG_DEVICE_TYPE`.
  - Server kiểm tra lịch bằng giờ địa phương của hệ thống, mô phỏng mỗi lịch tối đa một lần/ngày và in kết quả ra terminal.
- Cho ăn trực tiếp không theo lịch (`AUTO_FEEDER`): `FEED_NOW <APP_ID> <TOKEN> <Wf>`
  - Mô phỏng cấp thức ăn ngay với `Wf` (kg, `(0, 1000]`), tăng bộ đếm cho ăn trực tiếp trong bộ nhớ và in thông báo ra terminal.
  - Phản hồi thành công: `OK|FEED_NOW|<Wf>`; lệnh chỉ áp dụng cho `AUTO_FEEDER` và yêu cầu phiên xác thực hợp lệ.
- Lấy thông tin, thông số chi tiết từng loại thiết bị có xác thực: `GET_STATUS <APP_ID> <TOKEN>`
  - Trả về khung dữ liệu có cấu trúc `OK|STATUS|<TYPE>|<ID>|<ON|OFF>|<TCP_PORT>|<UDP_PORT>|<NAME>|...` kèm đầy đủ thông số riêng của cả 5 loại thiết bị (`ENV_SENSOR`, `WATER_PUMP`, `AERATOR`, `PH_BALANCER`, `AUTO_FEEDER`) mà không lộ mật khẩu.
  - Phía client dùng `control_parse_status_response()` giải mã về `struct aquacare_device` và hiển thị qua lệnh `status`.
- Ghi và truy vấn log hoạt động trên mỗi thiết bị (`device_log.h`, `device_log.c`):
  - Mỗi `device_server` tự ghi log có dấu thời gian `[YYYY-MM-DD HH:MM:SS] [<DEVICE_ID>] [<CATEGORY>] ...` ra file `<device_id>.log` (hoặc `--log-file <path>`) và giữ 32 dòng gần nhất trong bộ đệm vòng (lọc ký tự xuống dòng chống chèn dòng giả, không ghi mật khẩu hay token).
  - Lệnh `GET_LOGS <APP_ID> <TOKEN> [COUNT]` (`logs [count]` trên `device_client`, tối đa 32 dòng) trả về `OK|LOGS|<returned>|<total>\n...`.
- Các lệnh gửi nhầm loại thiết bị trả về `ERR|WRONG_DEVICE_TYPE`, tham số sai trả về `ERR|INVALID_ARGUMENT`.

Sau khi `device_connection_open()` chuyển sang `CONNECTED`, `device_client` tự
truy vấn trạng thái xác thực của thiết bị và mở phiên tương tác với các lệnh:
`status`, `logs`, `info`, `on`, `off`, `passwd`, `set-pump`, `set-aerator`,
`set-ph`, `set-feed`, `feed-now`, `help`, `quit` (hoặc nhấn Enter để ngắt kết
nối). Lệnh `set-feed <HH:MM> <Wf>` sử dụng token của phiên đang kết nối; có thể
nhập lệnh không tham số để được hỏi lần lượt thời điểm và lượng thức ăn. Ví dụ:

```text
set-feed 08:00 0.5
set-feed 17:30 1.0
```

Hai lệnh trên thêm hoặc cập nhật hai lịch độc lập; thiết bị sẽ mô phỏng cho ăn
đúng thời điểm bằng giờ hệ thống và in Device ID, thời điểm cùng Wf trên terminal
Device Server.

Điều khiển trực tiếp: dùng `on`/`off` để chạy hoặc dừng bơm và quạt sục khí;
dùng `feed-now <Wf>` để mô phỏng cho ăn ngay, không thay đổi lịch đã thiết lập.
Ví dụ:

```text
on
off
feed-now 0.5
```

Biên dịch và chạy kiểm thử điều khiển & thiết lập thông số trên Ubuntu/Linux:

```sh
gcc -Wall -Wextra -std=c11 -pthread tcp_stream.c device.c auth.c control.c test_control.c -o test_control
./test_control
gcc -Wall -Wextra -std=c11 device.c device_log.c test_device_log.c -o test_device_log
./test_device_log
```

## Quản lý thông tin hồ nuôi

Module `pond.h` và `pond.c` quản lý hồ nuôi và danh sách thiết bị gắn vào từng hồ, lưu bền vững ra file (`aquacare_ponds.db` hoặc `--db <path>`):

- Thông tin mỗi hồ nuôi gồm: `id` (tự sinh `PND-<8HEX>-<4SEQ>` hoặc tùy chọn), tên hồ (`name`), loài hải sản (`species`), vị trí (`location`), diện tích (`area_m2`), độ sâu (`depth_m`, tự tính thể tích nước `m3`), ngưỡng môi trường mục tiêu (`salinity`, `oxygen`, `ph_min`, `ph_max`) và danh sách thiết bị thuộc hồ (tối đa 32 thiết bị/hồ, mỗi `device_id` chỉ gắn với một hồ).
- Chương trình `pond_manager.c` tích hợp quản lý hồ nuôi, quét thiết bị UDP (`scan`), thêm/gỡ thiết bị vào hồ (`add-dev`, `add-dev-manual`, `del-dev`) và kết nối điều khiển trực tiếp thiết bị trong hồ (`connect [<pond_id>] <device_id>`) qua phiên `device_session.c`.

Biên dịch và chạy `pond_manager` cùng kiểm thử `test_pond` trên Ubuntu/Linux:

```sh
gcc -Wall -Wextra -std=c11 tcp_stream.c device.c discovery.c auth.c device_connection.c control.c device_session.c pond.c pond_manager.c -o pond_manager
gcc -Wall -Wextra -std=c11 device.c auth.c discovery.c pond.c test_pond.c -o test_pond
./test_pond
./pond_manager --db aquacare_ponds.db
```

## Tổng kết các phần đã hoàn thành (ver1.0)

Các hạng mục đã triển khai và kiểm thử trong repository:

1. **Xử lý truyền dòng TCP (1 điểm)**: Đóng gói/tách khung thông điệp 4 byte độ dài (`tcp_stream.h`, `tcp_stream.c`, `test_tcp_stream.c`).
2. **Cài đặt cơ chế vào/ra socket trên server (2 điểm)**: Server non-blocking dùng `select()`, hàng đợi gửi và parser độc lập cho từng client (`tcp_server.c`, `device_server.c`).
3. **Xác thực truy cập điều khiển (1 điểm)**: Cấp token 256-bit gắn với Application ID theo từng phiên TCP và thu hồi khi đóng kết nối (`auth.h`, `auth.c`, `device_server.c`, `device_client.c`, `test_auth.c`).
4. **Khởi tạo thông số cho thiết bị (1 điểm)**: Khởi tạo cấu trúc, sinh ID duy nhất, kiểm tra tính hợp lệ và thông số mặc định cho 5 loại thiết bị (`device.h`, `device.c`, `test_device.c`).
5. **Quét thiết bị (2 điểm)**: Quét UDP multicast/broadcast trên cổng `9100`, trả về loại thiết bị, Device ID, IP, cổng TCP và trạng thái (`discovery.h`, `discovery.c`, `device_scanner.c`, `device_server.c`, `test_discovery.c`).
6. **Kết nối thiết bị (2 điểm)**: Quản lý kết nối phía controller theo vòng đời trạng thái, xác nhận Device ID qua `INFO`, timeout và phát hiện mất kết nối (`device_connection.h`, `device_connection.c`, `device_client.c`, `test_connection.c`).
7. **Đổi mật khẩu thiết bị (1 điểm)**: Xác thực token và mật khẩu cũ qua lệnh `CHANGE_PASS`, cập nhật mật khẩu mới áp dụng cho các phiên sau (`control.h`, `control.c`, `device.c`, `device_server.c`, `device_client.c`, `test_control.c`).
8. **Điều khiển bật/tắt thiết bị (1 điểm)**: Xác thực token qua lệnh `SET_POWER <APP_ID> <TOKEN> <ON|OFF>`, cập nhật trạng thái thiết bị đồng bộ trên `INFO` và gói tin quét UDP (`control.h`, `control.c`, `device.c`, `device_server.c`, `device_client.c`, `test_control.c`).
9. **Thiết lập thông số bộ phận bơm nước (1 điểm)**: Lệnh `SET_PUMP <APP_ID> <TOKEN> <V> <T>` và lệnh client `set-pump` cập nhật lưu lượng và thời gian bơm (`control.h`, `control.c`, `device_server.c`, `device_client.c`, `test_control.c`).
10. **Thiết lập thông số quạt sục khí bề mặt (1 điểm)**: Lệnh `SET_AERATOR <APP_ID> <TOKEN> <C> <schedules>` và lệnh client `set-aerator` cập nhật tốc độ quay và lịch hoạt động trong ngày (`control.h`, `control.c`, `device.c`, `device_server.c`, `device_client.c`, `test_control.c`).
11. **Thiết lập thông số bộ cân bằng pH (1 điểm)**: Lệnh `SET_PH <APP_ID> <TOKEN> <Wca> <pHmin>` và lệnh client `set-ph` cập nhật lượng vôi bột và ngưỡng pH tối thiểu (`control.h`, `control.c`, `device_server.c`, `device_client.c`, `test_control.c`).
12. **Thiết lập thông số máy cho ăn tự động (1 điểm)**: Lệnh `SET_FEED <APP_ID> <TOKEN> <HH:MM> <Wf>` và client `set-feed` thêm/cập nhật lịch riêng theo thời điểm, giới hạn 8 lịch và mô phỏng một lần mỗi ngày (`device.h`, `device.c`, `control.h`, `control.c`, `device_server.c`, `device_client.c`, `test_device.c`, `test_control.c`).
13. **Điều khiển trực tiếp bơm, sục khí và cho ăn (1 điểm)**: `on`/`off` điều khiển trực tiếp `WATER_PUMP` và `AERATOR`; `feed-now <Wf>` mô phỏng cho ăn tức thời mà không sửa lịch. Tất cả yêu cầu điều khiển qua TCP đều cần token của phiên (`device.h`, `device.c`, `control.h`, `control.c`, `device_server.c`, `device_client.c`, `test_control.c`).
14. **Lấy thông tin, thông số mỗi loại thiết bị (2 điểm)**: Lệnh có xác thực `GET_STATUS <APP_ID> <TOKEN>`, bộ giải mã `control_parse_status_response()` cho đủ 5 loại thiết bị (`ENV_SENSOR`, `WATER_PUMP`, `AERATOR`, `PH_BALANCER`, `AUTO_FEEDER`) và lệnh client `status` (`control.h`, `control.c`, `device_server.c`, `device_client.c`, `test_control.c`).
15. **Ghi log hoạt động trên mỗi thiết bị (1 điểm)**: Ghi log có dấu thời gian ra file `<device_id>.log` (hoặc `--log-file`) cho toàn bộ sự kiện khởi động, quét UDP, kết nối, xác thực, điều khiển, lập lịch, dừng thiết bị, kèm truy vấn từ xa `GET_LOGS` / `logs [count]` (`device_log.h`, `device_log.c`, `device_server.c`, `device_client.c`, `test_device_log.c`).
16. **Quản lý thông tin hồ nuôi (1 điểm)**: Tạo/sửa/xem/xóa hồ nuôi, thiết lập chỉ tiêu môi trường mục tiêu, quét và gán/gỡ thiết bị theo hồ, lưu bền vững ra file và kết nối điều khiển thiết bị theo hồ (`pond.h`, `pond.c`, `device_session.h`, `device_session.c`, `pond_manager.c`, `test_pond.c`).

Chạy toàn bộ các bộ kiểm thử nhanh trên Ubuntu/Linux:

```sh
gcc -Wall -Wextra -std=c11 -pthread tcp_stream.c test_tcp_stream.c -o test_tcp_stream && ./test_tcp_stream
gcc -Wall -Wextra -std=c11 device.c test_device.c -o test_device && ./test_device
gcc -Wall -Wextra -std=c11 -pthread device.c discovery.c test_discovery.c -o test_discovery && ./test_discovery
gcc -Wall -Wextra -std=c11 -pthread tcp_stream.c device.c auth.c test_auth.c -o test_auth && ./test_auth
gcc -Wall -Wextra -std=c11 -pthread tcp_stream.c device.c auth.c device_connection.c test_connection.c -o test_connection && ./test_connection
gcc -Wall -Wextra -std=c11 -pthread tcp_stream.c device.c auth.c control.c test_control.c -o test_control && ./test_control
gcc -Wall -Wextra -std=c11 device.c device_log.c test_device_log.c -o test_device_log && ./test_device_log
gcc -Wall -Wextra -std=c11 device.c auth.c discovery.c pond.c test_pond.c -o test_pond && ./test_pond
```

Sau khi build `device_server` và `device_client` theo các lệnh phía trên, chạy thử
máy cho ăn và Controller trong hai terminal:

```sh
./device_server --type auto_feeder --id FDR-POND-01 --port 9005 --password "$DEVICE_PASSWORD"
./device_client FDR-POND-01 127.0.0.1 9005
```
#huy
Trong phiên client, nhập `set-feed 08:00 0.5` và `set-feed 17:30 1.0`.
Để kiểm tra mô phỏng ngay, có thể thiết lập thời điểm hiện tại theo giờ địa
phương; mỗi lịch chỉ được kích hoạt một lần trong ngày.

## Unit Test (Coverage > 90%) & Kiểm thử chịu tải (Load Test)

Chi tiết đầy đủ xem thêm trong [TESTING.md](TESTING.md).

### 1. Chạy Unit Test & đo Code Coverage (> 90%)

- **Node.js Bridge** (`node:test` tích hợp sẵn, không cần cài thêm package; tổng line coverage đạt **91.81% – 91.90%**, mọi file đều **> 90%**: `ponds.js` 99.32%, `protocol.js` 91.80%, `server.js` 90.26%):

```sh
cd frontend
npm test
npm run test:coverage
```

- **Backend C** (biên dịch 8 module lõi bằng `gcc --coverage`, chạy 8 bộ `test_*.c`, xuất bảng `gcov` từng file và kiểm tra ngưỡng **≥ 90%** trên Ubuntu/WSL):

```sh
bash scripts/run_c_coverage.sh
```

### 2. Kiểm thử khả năng chịu tải (Load Test)

- **Node.js Bridge HTTP + TCP Framed Load Test** (`frontend/test/load_test.js` — chạy trên 15 thiết bị TCP framing mô phỏng cô lập, không ảnh hưởng `ponds.json`, đo throughput và latency `p50/p95/p99/max`):

```sh
cd frontend
npm run test:load
```

Kết quả tham khảo (0.00% lỗi ngoài dự kiến, tổng 1.310 requests):
- **HTTP API Burst** (750 reqs, 30 concurrent): **~4,057 req/s**, `p50/p95/p99 = 6.5 / 13.5 / 26.6 ms`
- **Auth Control & PH Sync Load** (360 reqs, 15 concurrent): **~3,016 req/s**, `p50/p95/p99 = 3.9 / 7.0 / 26.0 ms`
- **Connect / Auth / Churn + 409 mismatch** (200 reqs / 50 chu kỳ, 10 concurrent): **~2,479 req/s**, `p50/p95/p99 = 5.0 / 6.4 / 6.9 ms`

- **Backend C TCP Multi-client Load Test** (`test_load.c` — mặc định 20 luồng POSIX `pthread` đồng thời × 50 lệnh xác thực + `INFO`/`AUTH` = 1.040 gói TCP framing, kiểm tra SLA `0% error` & `p99 < 500 ms` trên Ubuntu/WSL):

```sh
gcc -Wall -Wextra -std=c11 -pthread tcp_stream.c device.c auth.c control.c test_load.c -o test_load

# Tự khởi chạy device_server trên cổng tạm và test chịu tải:
./test_load --self-test 20 50

# Hoặc trỏ trực tiếp vào một device_server đang chạy:
./test_load 127.0.0.1 9002 123456 20 50
```
