# App chấm trắc nghiệm

Chấm bài trắc nghiệm bằng ảnh chụp phiếu trả lời ba phần (nhiều lựa chọn, đúng sai, trả lời ngắn), chạy ngay trong trình duyệt của điện thoại.

1. Nạp file sổ điểm chi tiết (.xls) của lớp tải từ vnEdu.
2. Chọn cột điểm cần chấm.
3. Nạp file đáp án Excel BTPRO.
4. Chụp từng phiếu. App đọc số báo danh, mã đề, chấm điểm và hiện họ tên học sinh.
5. Lưu điểm vào đúng file sổ điểm đã nạp.

Sổ điểm, đáp án, ảnh phiếu và kết quả chấm chỉ nằm trong trình duyệt của máy đang dùng, không gửi đi đâu. Kho mã này không chứa dữ liệu học sinh.

Đọc và ghi Excel bằng thư viện [SheetJS](https://sheetjs.com) (giấy phép Apache-2.0).
