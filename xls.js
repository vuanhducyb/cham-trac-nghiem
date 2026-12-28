/* xls.js: đọc sổ điểm vnEdu, đọc đáp án BTPRO, và ghi điểm vào ĐÚNG file sổ điểm gốc.
   File .xls (Excel 97-2003) được sửa trực tiếp ở mức bản ghi nhị phân: chỉ các ô điểm thay đổi,
   mọi định dạng, ô gộp, công thức, độ rộng cột của file gốc giữ nguyên.
   Cần thư viện SheetJS (biến toàn cục XLSX) để đọc dữ liệu và đọc/ghi vỏ chứa của file. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('xlsx'));
  else root.XlsTool = factory(root.XLSX);
})(typeof self !== 'undefined' ? self : this, function (XLSX) {
  'use strict';

  function norm(s) { return String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); }
  function fold(s) { return norm(s).toLowerCase(); }

  /* ---------- đọc sổ điểm ---------- */

  function readGradebook(u8) {
    var wb = XLSX.read(u8, { type: 'array', cellStyles: true }), name = wb.SheetNames[0], ws = wb.Sheets[name];
    var rows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null, blankrows: true });
    var colInfo = ws['!cols'] || [];
    var merges = ws['!merges'] || [], hr = -1, cStt = -1, cName = -1, cCode = -1, cDob = -1, r, c;
    for (r = 0; r < Math.min(rows.length, 40) && hr < 0; r++) {
      var row = rows[r] || [], a = -1, b = -1;
      for (c = 0; c < row.length; c++) { var t = fold(row[c]); if (t === 'stt') a = c; if (t.indexOf('họ và tên') === 0 || t === 'họ tên') b = c; }
      if (a >= 0 && b >= 0) { hr = r; cStt = a; cName = b; }
    }
    if (hr < 0) throw new Error('Không tìm thấy dòng tiêu đề có "STT" và "Họ và tên". Hãy dùng file sổ điểm chi tiết tải từ vnEdu.');
    var head = rows[hr] || [], sub = rows[hr + 1] || [];
    for (c = 0; c < head.length; c++) { var h = fold(head[c]); if (h.indexOf('mã học sinh') === 0) cCode = c; if (h.indexOf('ngày sinh') === 0) cDob = c; }
    // cột "Họ và tên" gộp 2 cột (họ đệm + tên)
    var nameSpan = 1;
    merges.forEach(function (m) { if (m.s.r <= hr && m.e.r >= hr && m.s.c === cName) nameSpan = m.e.c - m.s.c + 1; });
    // dòng tiêu đề có 2 tầng hay không
    var twoRows = false;
    merges.forEach(function (m) { if (m.s.r === hr && m.e.r > hr) twoRows = true; });
    var first = hr + (twoRows ? 2 : 1);
    // các cột điểm: nằm sau cột ngày sinh/họ tên, trước cột điểm trung bình
    var cols = [], group = '', start = Math.max(cName + nameSpan, cDob + 1), maxC = Math.max(head.length, sub.length);
    for (c = start; c < maxC; c++) {
      var g = norm(head[c]), s = twoRows ? norm(sub[c]) : '';
      if (g) group = g;
      var label = s || g;
      if (!label) continue;
      var f = fold(group + ' ' + label);
      if (f.indexOf('đtb') >= 0 || f.indexOf('nhận xét') >= 0 || f.indexOf('trung bình') >= 0) break;
      cols.push({ c: c, label: label, group: group.replace(/\s+/g, ' '), hidden: !!(colInfo[c] && colInfo[c].hidden) });
    }
    var students = [];
    for (r = first; r < rows.length; r++) {
      var rw = rows[r] || [], stt = rw[cStt];
      if (typeof stt !== 'number' || stt < 1 || Math.floor(stt) !== stt) { if (students.length) break; else continue; }
      var nm = [];
      for (c = cName; c < cName + nameSpan; c++) if (norm(rw[c])) nm.push(norm(rw[c]));
      if (!nm.length) continue;
      var sc = {};
      cols.forEach(function (k) { var v = rw[k.c]; if (v !== null && v !== '') sc[k.c] = v; });
      students.push({ r: r, stt: stt, name: nm.join(' '), code: cCode >= 0 && rw[cCode] != null ? String(rw[cCode]) : '', dob: cDob >= 0 ? norm(rw[cDob]) : '', scores: sc });
    }
    if (!students.length) throw new Error('Không đọc được học sinh nào trong file.');
    cols.forEach(function (k) { k.filled = students.filter(function (s) { return k.c in s.scores; }).length; });
    var titles = [], lop = '';
    for (r = 0; r < hr; r++) { var t0 = norm((rows[r] || [])[0]); if (t0) { titles.push(t0); var m = /Lớp\s+([0-9A-Za-zÀ-ỹ]+)/.exec(t0); if (m) lop = m[1]; } }
    return { sheet: name, titles: titles, lop: lop, students: students, columns: cols, isXls: isCFB(u8) };
  }

  /* ---------- đọc đáp án BTPRO ---------- */

  // Mỗi cột là một mã đề. Câu trả lời một chữ A-D: Phần I; chuỗi Đ/S: Phần II; còn lại (số): Phần III.
  function readKey(u8) {
    var wb = XLSX.read(u8, { type: 'array' }), rows = null, i, c;
    for (i = 0; i < wb.SheetNames.length && !rows; i++) {
      var a = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[i]], { header: 1, raw: false, defval: '' });
      if (a.length > 1 && a[0].length > 1 && /câu|mã/i.test(String(a[0][0]))) rows = a;
    }
    if (!rows) throw new Error('Không thấy bảng đáp án BTPRO (ô A1 phải là "Câu\\Mã đề", dòng đầu là các mã đề).');
    var codes = [], keys = {};
    for (c = 1; c < rows[0].length; c++) { var code = norm(rows[0][c]); if (code) { codes.push({ c: c, code: code }); keys[code] = { p1: [], p2: [], p3: [] }; } }
    if (!codes.length) throw new Error('Dòng đầu của bảng đáp án không có mã đề nào.');
    for (i = 1; i < rows.length; i++) {
      if (!norm(rows[i][0])) continue;
      codes.forEach(function (k) {
        var v = norm(rows[i][k.c]); if (!v) return;
        var up = v.toUpperCase(), tf = up.replace(/[\s,;\-\/.]+/g, '');
        if (/^[ABCD]$/.test(up)) keys[k.code].p1.push(up);
        else if (/^[ĐDS]{2,6}$/.test(tf) && /[ĐS]/.test(tf)) keys[k.code].p2.push(tf.split('').map(function (ch) { return ch === 'S' ? 'S' : 'Đ'; }));
        else if (/^(ĐÚNG|SAI|T|F)(\s|,|;|$)/.test(up)) keys[k.code].p2.push(up.split(/[\s,;]+/).filter(Boolean).map(function (w) { return (w === 'SAI' || w === 'F') ? 'S' : 'Đ'; }));
        else keys[k.code].p3.push(v);
      });
    }
    var list = codes.map(function (k) { return k.code; }), f = keys[list[0]];
    if (f.p1.length > 40 || f.p2.length > 8 || f.p3.length > 6) throw new Error('Đáp án có nhiều câu hơn phiếu (phiếu có 40 câu Phần I, 8 câu Phần II, 6 câu Phần III).');
    return { codes: list, keys: keys, n1: f.p1.length, n2: f.p2.length, n3: f.p3.length };
  }

  /* ---------- sửa trực tiếp file .xls (BIFF8) ---------- */

  function isCFB(u8) { return u8.length > 8 && u8[0] === 0xD0 && u8[1] === 0xCF && u8[2] === 0x11 && u8[3] === 0xE0; }
  function u16(d, o) { return d[o] | (d[o + 1] << 8); }
  function u32(d, o) { return (d[o] | (d[o + 1] << 8) | (d[o + 2] << 16) | (d[o + 3] << 24)) >>> 0; }
  function p16(d, o, v) { d[o] = v & 255; d[o + 1] = (v >> 8) & 255; }
  function p32(d, o, v) { d[o] = v & 255; d[o + 1] = (v >>> 8) & 255; d[o + 2] = (v >>> 16) & 255; d[o + 3] = (v >>> 24) & 255; }

  var BOF = 0x0809, EOF = 0x000A, BOUNDSHEET = 0x0085, INDEX = 0x020B, DBCELL = 0x00D7, ROW = 0x0208, DEFCOLW = 0x0055,
      NUMBER = 0x0203, RK = 0x027E, MULRK = 0x00BD, BLANK = 0x0201, MULBLANK = 0x00BE, LABELSST = 0x00FD, LABEL = 0x0204,
      BOOLERR = 0x0205, FORMULA = 0x0006, RSTRING = 0x00D6;
  var SINGLE = {}; [NUMBER, RK, BLANK, LABELSST, LABEL, BOOLERR, FORMULA, RSTRING].forEach(function (k) { SINGLE[k] = 1; });
  function isCell(id) { return SINGLE[id] === 1 || id === MULRK || id === MULBLANK; }

  function parseRecords(wb) {
    var recs = [], pos = 0;
    while (pos + 4 <= wb.length) {
      var id = u16(wb, pos), len = u16(wb, pos + 2);
      if (pos + 4 + len > wb.length) throw new Error('File .xls bị lỗi cấu trúc.');
      recs.push({ id: id, off: pos, data: wb.subarray(pos + 4, pos + 4 + len) });
      pos += 4 + len;
    }
    return recs;
  }
  function rec(id, bytes) { return { id: id, off: -1, data: bytes }; }
  function numberRec(r, c, xf, v) {
    var d = new Uint8Array(14); p16(d, 0, r); p16(d, 2, c); p16(d, 4, xf);
    new DataView(d.buffer).setFloat64(6, v, true);
    return rec(NUMBER, d);
  }
  function blankRec(r, c, xf) { var d = new Uint8Array(6); p16(d, 0, r); p16(d, 2, c); p16(d, 4, xf); return rec(BLANK, d); }
  // một đoạn ô trống liên tiếp: 1 ô -> BLANK, nhiều ô -> MULBLANK
  function blankRun(r, c0, xfs) {
    if (!xfs.length) return [];
    if (xfs.length === 1) return [blankRec(r, c0, xfs[0])];
    var d = new Uint8Array(6 + 2 * xfs.length); p16(d, 0, r); p16(d, 2, c0);
    for (var i = 0; i < xfs.length; i++) p16(d, 4 + 2 * i, xfs[i]);
    p16(d, 4 + 2 * xfs.length, c0 + xfs.length - 1);
    return [rec(MULBLANK, d)];
  }
  function rkRun(r, c0, items) {       // items: [[xf, 4 byte rk]]
    if (!items.length) return [];
    var d, i;
    if (items.length === 1) { d = new Uint8Array(10); p16(d, 0, r); p16(d, 2, c0); p16(d, 4, items[0][0]); d.set(items[0][1], 6); return [rec(RK, d)]; }
    d = new Uint8Array(6 + 6 * items.length); p16(d, 0, r); p16(d, 2, c0);
    for (i = 0; i < items.length; i++) { p16(d, 4 + 6 * i, items[i][0]); d.set(items[i][1], 6 + 6 * i); }
    p16(d, 4 + 6 * items.length, c0 + items.length - 1);
    return [rec(MULRK, d)];
  }

  // Tính lại các bản ghi DBCELL và INDEX của một trang tính theo đúng quy cách (dùng vị trí mới của các bản ghi).
  // Trả về danh sách {rec, bytes}; không sửa tại chỗ để còn so với bản gốc.
  function rebuildIndex(recs, i0, i1, pos) {
    var out = [], dbPos = [], idx = -1, defcol = -1, i = i0;
    for (; i <= i1; i++) { if (recs[i].id === INDEX && idx < 0) idx = i; if (recs[i].id === DEFCOLW && defcol < 0) defcol = i; }
    i = i0;
    while (i <= i1) {
      if (recs[i].id !== ROW) { i++; continue; }
      var rows = [], j = i;
      while (j <= i1 && recs[j].id === ROW) { rows.push(j); j++; }
      var k = j;
      while (k <= i1 && recs[k].id !== DBCELL && recs[k].id !== ROW && recs[k].id !== EOF) k++;
      if (k > i1 || recs[k].id !== DBCELL) { i = j; continue; }       // khối không có DBCELL: bỏ qua
      var d = new Uint8Array(4 + 2 * rows.length), prev = pos[rows[0]] + 20, n;
      p32(d, 0, pos[k] - pos[rows[0]]);
      for (n = 0; n < rows.length; n++) {
        var rn = u16(recs[rows[n]].data, 0), at = pos[k];
        for (var c = j; c < k; c++) if (isCell(recs[c].id) && u16(recs[c].data, 0) >= rn) { at = pos[c]; break; }
        p16(d, 4 + 2 * n, at - prev); prev = at;
      }
      out.push({ i: k, bytes: d }); dbPos.push(pos[k]);
      i = k + 1;
    }
    // các DBCELL rỗng (khối không có dòng nào) vẫn được INDEX trỏ tới
    var allDb = [];
    for (i = i0; i <= i1; i++) if (recs[i].id === DBCELL) allDb.push(pos[i]);
    if (idx >= 0) {
      var old = recs[idx].data, nd = new Uint8Array(old.length), cnt = (old.length - 16) / 4;
      nd.set(old);
      if (u32(old, 12) !== 0 && defcol >= 0) p32(nd, 12, pos[defcol]);
      if (cnt === allDb.length) for (i = 0; i < cnt; i++) p32(nd, 16 + 4 * i, allDb[i]);
      else return null;
      out.push({ i: idx, bytes: nd });
    }
    return out;
  }
  function positions(recs) { var pos = new Array(recs.length), p = 0; for (var i = 0; i < recs.length; i++) { pos[i] = p; p += 4 + recs[i].data.length; } pos.total = p; return pos; }
  function same(a, b) { if (a.length !== b.length) return false; for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false; return true; }

  // edits: [{r, c, v}] với v là số, hoặc null để xoá điểm (ô trống). Trả về Uint8Array của file mới.
  function patchXls(u8, edits) {
    var cfb = XLSX.CFB.read(u8, { type: 'array' });
    var ent = XLSX.CFB.find(cfb, 'Workbook') || XLSX.CFB.find(cfb, 'Book');
    if (!ent) throw new Error('File không phải sổ tính Excel 97-2003.');
    var wb = new Uint8Array(ent.content), recs = parseRecords(wb), i, k;
    if (u16(recs[0].data, 0) !== 0x0600) throw new Error('File .xls quá cũ (không phải BIFF8).');

    // trang tính đầu tiên
    var bounds = [], byOff = {};
    for (i = 0; i < recs.length; i++) { byOff[recs[i].off] = recs[i]; if (recs[i].id === BOUNDSHEET) bounds.push(recs[i]); }
    if (!bounds.length) throw new Error('File không có trang tính.');
    var bof = byOff[u32(bounds[0].data, 0)];
    if (!bof || bof.id !== BOF) throw new Error('File .xls bị lỗi cấu trúc.');
    function sheetRange() { var s = recs.indexOf(bof), e = s, depth = 0; for (; e < recs.length; e++) { if (recs[e].id === BOF) depth++; if (recs[e].id === EOF && --depth === 0) break; } return [s, e]; }

    // kiểm tra cách tính DBCELL/INDEX khớp với file gốc trước khi sửa
    var rg = sheetRange(), pos0 = positions(recs), chk = rebuildIndex(recs, rg[0], rg[1], pos0), canRebuild = !!chk;
    if (chk) chk.forEach(function (x) { if (!same(x.bytes, recs[x.i].data)) canRebuild = false; });
    var hasIndex = false; for (i = rg[0]; i <= rg[1]; i++) if (recs[i].id === INDEX || recs[i].id === DBCELL) hasIndex = true;
    if (hasIndex && !canRebuild) throw new Error('Cấu trúc file .xls này chưa được hỗ trợ để ghi trực tiếp.');

    function xfOfColumn(c, nearRow) {         // định dạng của ô cùng cột ở dòng gần nhất
      var best = 15, bd = 1e9, r = sheetRange();
      for (var i = r[0]; i <= r[1]; i++) {
        var q = recs[i]; if (!isCell(q.id)) continue;
        var rr = u16(q.data, 0), c0 = u16(q.data, 2), xf = -1;
        if (SINGLE[q.id]) { if (c0 === c) xf = u16(q.data, 4); }
        else if (q.id === MULBLANK) { var cl = u16(q.data, q.data.length - 2); if (c >= c0 && c <= cl) xf = u16(q.data, 4 + 2 * (c - c0)); }
        else { var cl2 = u16(q.data, q.data.length - 2); if (c >= c0 && c <= cl2) xf = u16(q.data, 4 + 6 * (c - c0)); }
        if (xf >= 0 && Math.abs(rr - nearRow) < bd) { bd = Math.abs(rr - nearRow); best = xf; }
      }
      return best;
    }

    edits.forEach(function (e) {
      var r = sheetRange(), s = r[0], t = r[1], found = -1, i, q, c0, cl;
      for (i = s; i <= t && found < 0; i++) {
        q = recs[i]; if (!isCell(q.id) || u16(q.data, 0) !== e.r) continue;
        c0 = u16(q.data, 2);
        if (SINGLE[q.id]) { if (c0 === e.c) found = i; }
        else { cl = u16(q.data, q.data.length - 2); if (e.c >= c0 && e.c <= cl) found = i; }
      }
      var put = function (xf) { return e.v === null || e.v === undefined ? blankRec(e.r, e.c, xf) : numberRec(e.r, e.c, xf, e.v); };
      if (found >= 0) {
        q = recs[found]; c0 = u16(q.data, 2);
        var rep;
        if (q.id === FORMULA) throw new Error('Ô điểm của dòng ' + (e.r + 1) + ' đang là công thức, không ghi đè.');
        if (SINGLE[q.id]) rep = [put(u16(q.data, 4))];
        else if (q.id === MULBLANK) {
          var xfs = []; cl = u16(q.data, q.data.length - 2);
          for (i = 0; i <= cl - c0; i++) xfs.push(u16(q.data, 4 + 2 * i));
          k = e.c - c0;
          rep = blankRun(e.r, c0, xfs.slice(0, k)).concat([put(xfs[k])], blankRun(e.r, e.c + 1, xfs.slice(k + 1)));
        } else {
          var items = []; cl = u16(q.data, q.data.length - 2);
          for (i = 0; i <= cl - c0; i++) items.push([u16(q.data, 4 + 6 * i), q.data.slice(6 + 6 * i, 10 + 6 * i)]);
          k = e.c - c0;
          rep = rkRun(e.r, c0, items.slice(0, k)).concat([put(items[k][0])], rkRun(e.r, e.c + 1, items.slice(k + 1)));
        }
        Array.prototype.splice.apply(recs, [found, 1].concat(rep));
      } else {
        // dòng chưa có ô ở cột này: chèn vào đúng thứ tự cột
        var rowRec = -1, ins = -1, lastOfRow = -1;
        for (i = s; i <= t; i++) {
          q = recs[i];
          if (q.id === ROW && u16(q.data, 0) === e.r) rowRec = i;
          if (isCell(q.id) && u16(q.data, 0) === e.r) { if (u16(q.data, 2) > e.c && ins < 0) ins = i; lastOfRow = i; }
        }
        if (rowRec < 0) throw new Error('Dòng ' + (e.r + 1) + ' không có trong file .xls.');
        if (e.v === null || e.v === undefined) return;
        if (ins < 0) {
          if (lastOfRow >= 0) { ins = lastOfRow + 1; while (ins <= t && !isCell(recs[ins].id) && recs[ins].id !== DBCELL && recs[ins].id !== ROW && recs[ins].id !== EOF) ins++; }
          else { for (i = rowRec + 1; i <= t; i++) { q = recs[i]; if (q.id === DBCELL || (isCell(q.id) && u16(q.data, 0) > e.r)) { ins = i; break; } } }
        }
        if (ins < 0) throw new Error('Không tìm được vị trí ghi cho dòng ' + (e.r + 1) + '.');
        recs.splice(ins, 0, numberRec(e.r, e.c, xfOfColumn(e.c, e.r), e.v));
      }
      // công thức cùng dòng (ví dụ điểm trung bình): yêu cầu Excel tính lại khi mở file
      r = sheetRange();
      for (i = r[0]; i <= r[1]; i++) {
        q = recs[i];
        if (q.id === FORMULA && u16(q.data, 0) === e.r && !(q.data[14] & 1)) { var d = q.data.slice(); d[14] |= 1; recs[i] = { id: q.id, off: q.off, data: d }; if (q === bof) bof = recs[i]; }
      }
    });

    // vị trí mới, cập nhật BOUNDSHEET, INDEX, DBCELL
    var pos = positions(recs), newOff = {};
    for (i = 0; i < recs.length; i++) if (recs[i].off >= 0) newOff[recs[i].off] = pos[i];
    for (i = 0; i < recs.length; i++) {
      if (recs[i].id !== BOUNDSHEET) continue;
      var d2 = recs[i].data.slice(), o = u32(d2, 0);
      if (!(o in newOff)) throw new Error('File .xls bị lỗi cấu trúc.');
      p32(d2, 0, newOff[o]); recs[i] = { id: BOUNDSHEET, off: recs[i].off, data: d2 };
    }
    // mọi trang tính (kể cả các trang phía sau bị dời vị trí)
    var depth = 0, start = -1;
    for (i = 0; i < recs.length; i++) {
      if (recs[i].id === BOF) { if (depth === 0) start = i; depth++; }
      else if (recs[i].id === EOF) {
        depth--;
        if (depth === 0 && start > 0) {
          var fix = rebuildIndex(recs, start, i, pos);
          if (fix) fix.forEach(function (x) { recs[x.i] = { id: recs[x.i].id, off: recs[x.i].off, data: x.bytes }; });
        }
      }
    }
    var out = new Uint8Array(pos.total), p = 0;
    for (i = 0; i < recs.length; i++) { p16(out, p, recs[i].id); p16(out, p + 2, recs[i].data.length); out.set(recs[i].data, p + 4); p += 4 + recs[i].data.length; }
    var name = XLSX.CFB.find(cfb, 'Workbook') ? 'Workbook' : 'Book';
    try { return replaceStream(u8, name, out); }
    catch (err) {                       // vỏ chứa khác thường: nhờ SheetJS dựng lại vỏ chứa
      ent.content = out; ent.size = out.length;
      return new Uint8Array(XLSX.CFB.write(cfb, { type: 'array' }));
    }
  }

  // Thay nội dung một luồng ngay trong vỏ chứa (compound file) của file gốc.
  // Mọi phần khác của file (thông tin tác giả, các luồng khác) giữ nguyên từng byte.
  function replaceStream(file, name, content) {
    var FREE = 0xFFFFFFFF, END = 0xFFFFFFFE, FATSECT = 0xFFFFFFFD, SS = 512, i;
    if (u16(file, 30) !== 9) throw new Error('sector');
    var nSec = Math.ceil((file.length - SS) / SS), fatSecs = [];
    for (i = 0; i < 109; i++) { var fs = u32(file, 76 + 4 * i); if (fs !== FREE) fatSecs.push(fs); }
    if (u32(file, 72) !== 0) throw new Error('difat');
    var need = Math.ceil(content.length / SS), cutoff = u32(file, 56);
    function off(s) { return SS + s * SS; }
    // tìm mục thư mục của luồng
    var d = file, s = u32(d, 48), entry = -1, guard = 0;
    function fat(buf, k) { return u32(buf, off(fatSecs[k >> 7]) + (k & 127) * 4); }
    while (s !== END && entry < 0 && guard++ < 10000) {
      for (i = 0; i < 4 && entry < 0; i++) {
        var e = off(s) + i * 128, len = u16(d, e + 64), nm = '';
        for (var k = 0; k + 2 < len; k += 2) nm += String.fromCharCode(u16(d, e + k));
        if (d[e + 66] === 2 && nm === name) entry = e;
      }
      s = fat(d, s);
    }
    if (entry < 0) throw new Error('stream');
    var start = u32(d, entry + 116), size = u32(d, entry + 120);
    if (size < cutoff || content.length < cutoff) throw new Error('mini');
    var chain = []; s = start; guard = 0;
    while (s !== END && guard++ < 1e6) { chain.push(s); s = fat(d, s); }
    var add = Math.max(0, need - chain.length), extraFat = 0;
    if (fatSecs.length * 128 < nSec + add) {
      if (fatSecs.length >= 109 || (fatSecs.length + 1) * 128 < nSec + add + 1) throw new Error('fat');
      extraFat = 1;
    }
    var out = new Uint8Array(SS + (nSec + add + extraFat) * SS);
    out.set(file);
    if (extraFat) {
      var id = nSec + add;
      out.fill(255, off(id), off(id) + SS);
      p32(out, 76 + 4 * fatSecs.length, id); p32(out, 44, u32(out, 44) + 1);
      fatSecs.push(id);
      p32(out, off(fatSecs[id >> 7]) + (id & 127) * 4, FATSECT);
    }
    function setFat(k, v) { p32(out, off(fatSecs[k >> 7]) + (k & 127) * 4, v); }
    for (i = 0; i < add; i++) chain.push(nSec + i);
    for (i = 0; i < chain.length; i++) {
      if (i < need - 1) setFat(chain[i], chain[i + 1]);
      else if (i === need - 1) setFat(chain[i], END);
      else setFat(chain[i], FREE);
    }
    for (i = 0; i < need; i++) {
      var chunk = content.subarray(i * SS, Math.min(content.length, (i + 1) * SS));
      out.fill(0, off(chain[i]), off(chain[i]) + SS);
      out.set(chunk, off(chain[i]));
    }
    p32(out, entry + 120, content.length); p32(out, entry + 124, 0);
    return out;
  }

  // Phương án dự phòng cho file không phải .xls 97-2003: ghi lại bằng SheetJS (mất định dạng).
  function patchPlain(u8, edits, ext) {
    var wb = XLSX.read(u8, { type: 'array' }), ws = wb.Sheets[wb.SheetNames[0]];
    edits.forEach(function (e) {
      var a = XLSX.utils.encode_cell({ r: e.r, c: e.c });
      if (e.v === null || e.v === undefined) delete ws[a]; else ws[a] = { t: 'n', v: e.v };
    });
    return new Uint8Array(XLSX.write(wb, { type: 'array', bookType: ext === 'xlsx' ? 'xlsx' : 'biff8' }));
  }

  function writeScores(u8, edits, ext) {
    if (isCFB(u8)) return { bytes: patchXls(u8, edits), exact: true };
    return { bytes: patchPlain(u8, edits, ext), exact: false };
  }

  /* ---------- gói file vào .zip (không nén) ---------- */

  var CRC = (function () { var t = new Uint32Array(256); for (var n = 0; n < 256; n++) { var c = n; for (var k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
  function crc32(d) { var c = 0xFFFFFFFF; for (var i = 0; i < d.length; i++) c = CRC[(c ^ d[i]) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }
  function zipStore(files) {          // files: [{name, bytes}]
    var enc = new TextEncoder(), parts = [], central = [], off = 0, now = new Date();
    var dt = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate(), tm = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
    files.forEach(function (f) {
      var nm = enc.encode(f.name), crc = crc32(f.bytes), h = new Uint8Array(30 + nm.length);
      p32(h, 0, 0x04034b50); p16(h, 4, 20); p16(h, 6, 0x0800); p16(h, 8, 0); p16(h, 10, tm); p16(h, 12, dt);
      p32(h, 14, crc); p32(h, 18, f.bytes.length); p32(h, 22, f.bytes.length); p16(h, 26, nm.length); p16(h, 28, 0); h.set(nm, 30);
      var c = new Uint8Array(46 + nm.length);
      p32(c, 0, 0x02014b50); p16(c, 4, 20); p16(c, 6, 20); p16(c, 8, 0x0800); p16(c, 10, 0); p16(c, 12, tm); p16(c, 14, dt);
      p32(c, 16, crc); p32(c, 20, f.bytes.length); p32(c, 24, f.bytes.length); p16(c, 28, nm.length); p32(c, 42, off); c.set(nm, 46);
      parts.push(h, f.bytes); central.push(c); off += h.length + f.bytes.length;
    });
    var csize = central.reduce(function (s, c) { return s + c.length; }, 0), end = new Uint8Array(22);
    p32(end, 0, 0x06054b50); p16(end, 8, files.length); p16(end, 10, files.length); p32(end, 12, csize); p32(end, 16, off);
    var all = parts.concat(central, [end]), total = all.reduce(function (s, c) { return s + c.length; }, 0), out = new Uint8Array(total), p = 0;
    all.forEach(function (a) { out.set(a, p); p += a.length; });
    return out;
  }

  return { readGradebook: readGradebook, readKey: readKey, writeScores: writeScores, zipStore: zipStore, isCFB: isCFB };
});
