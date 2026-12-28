/* app.js: giao diện app chấm trắc nghiệm. Dữ liệu (sổ điểm, đáp án, kết quả, ảnh phiếu) chỉ nằm trong trình duyệt của máy đang dùng. */
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var LS = 'ctn.state.v1', T = OMR.TPL;
  var state, imgs = {}, cur = null, queue = [], busy = false, idb = null, lastSaved = [];
  var dlPromise = (window.claude && window.claude.use) ? window.claude.use('downloads') : null;
  var IOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  // ghép hai máy: chỉ có ở bản chạy độc lập, khi trang đã nạp thư viện PeerJS và thư viện vẽ mã QR
  var CAN_PAIR = !window.claude && !!window.Peer && !!window.qrcode && !!window.RTCPeerConnection && !!document.getElementById('pairCard');
  var pair = { peer: null, conns: [], status: 'off', err: '' };      // máy này nạp dữ liệu, chờ điện thoại ghép vào
  var link = { peer: null, conn: null, status: 'off', timer: 0 };     // máy này chỉ chụp phiếu, nối tới máy nạp dữ liệu
  // tự nhận tên bằng AI: chỉ ở bản chạy độc lập (trang trong Claude không gọi được máy chủ ngoài)
  var AI_OK = !window.claude && !!window.fetch;
  var VER = (/[?&]v=([0-9a-f]+)/.exec((document.currentScript && document.currentScript.src) || '') || [])[1] || '', bootAt = Date.now();
  var AI_API = 'https://generativelanguage.googleapis.com/v1beta', AI_MODEL = 'gemini-3.8-flash', aiFails = 0, aiPauseUntil = 0;
  var DL_OK = 'gif png jpg jpeg webp mp4 webm txt json md docx pptx epub csv ttf html svg pdf xlsx zip'.split(' ');

  function fresh() { return { v: 1, cls: null, col: null, key: null, pts: { p1: 0.25, p2: 0.25, p2mode: 'each', p3: 0.5 }, results: {}, tab: 'setup' }; }

  /* ---------- tiện ích ---------- */
  function el(tag, props, kids) {
    var e = document.createElement(tag), k;
    if (props) for (k in props) { if (k === 'text') e.textContent = props[k]; else if (k === 'on') { for (var ev in props.on) e.addEventListener(ev, props.on[ev]); } else if (k in e && k !== 'list') e[k] = props[k]; else e.setAttribute(k, props[k]); }
    (kids || []).forEach(function (c) { if (c) e.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return e;
  }
  function num(s) { var t = String(s == null ? '' : s).replace(',', '.').trim(); if (!/^-?\d*\.?\d+$/.test(t)) return null; return parseFloat(t); }
  function fmt(v) { return (v === null || v === undefined) ? '–' : String(Math.round(v * 100) / 100).replace('.', ','); }
  function round1(v) { return Math.round((v + 1e-9) * 10) / 10; }
  function toB64(u8) { var s = ''; for (var i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); }
  function fromB64(b) { var s = atob(b), u = new Uint8Array(s.length); for (var i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u; }
  function readFile(f) { return new Promise(function (ok, no) { var r = new FileReader(); r.onload = function () { ok(new Uint8Array(r.result)); }; r.onerror = function () { no(new Error('Không đọc được file.')); }; r.readAsArrayBuffer(f); }); }
  function persist() { try { localStorage.setItem(LS, JSON.stringify(state)); } catch (e) {} }
  var toastTimer = 0;
  function toast(msg, ms) { var t = $('toast'); t.textContent = msg; t.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(function () { t.hidden = true; }, ms || 3200); }
  var askQueue = Promise.resolve();
  function ask(msg, yes) {           // hộp hỏi lại dựng trong trang (confirm() của trình duyệt không dùng được ở mọi nơi); hỏi lần lượt từng câu
    var run = function () { return askNow(msg, yes); }, p = askQueue.then(run, run);
    askQueue = p; return p;
  }
  function askNow(msg, yes) {
    return new Promise(function (ok) {
      $('dlgMsg').textContent = msg; $('dlgYes').textContent = yes || 'Đồng ý'; $('dlg').hidden = false;
      function done(v) { $('dlg').hidden = true; $('dlgYes').onclick = $('dlgNo').onclick = null; ok(v); }
      $('dlgYes').onclick = function () { done(true); }; $('dlgNo').onclick = function () { done(false); };
      $('dlgYes').focus();
    });
  }

  /* ---------- lưu ảnh phiếu (IndexedDB, có thì dùng) ---------- */
  function idbOpen() { return new Promise(function (ok) { try { var rq = indexedDB.open('ctn', 1); rq.onupgradeneeded = function () { rq.result.createObjectStore('img'); }; rq.onsuccess = function () { idb = rq.result; ok(); }; rq.onerror = function () { ok(); }; } catch (e) { ok(); } }); }
  function idbDo(mode, fn) { try { if (idb) fn(idb.transaction('img', mode).objectStore('img')); } catch (e) {} }
  function idbGet(k) { return new Promise(function (ok) { try { if (!idb) return ok(null); var rq = idb.transaction('img').objectStore('img').get(k); rq.onsuccess = function () { ok(rq.result || null); }; rq.onerror = function () { ok(null); }; } catch (e) { ok(null); } }); }

  /* ---------- chấm điểm ---------- */
  function sameAnswer(a, b) {
    var x = num(a), y = num(b);
    if (x !== null && y !== null) return Math.abs(x - y) < 1e-9;
    return String(a).trim() !== '' && String(a).trim() === String(b).trim();
  }
  function keyOf(res) { return state.key && res ? state.key.keys[res.made] || null : null; }
  function grade(res) {
    var k = keyOf(res); if (!k) return null;
    var p = state.pts, n1 = 0, n2 = 0, n3 = 0, s2 = 0, i, j;
    for (i = 0; i < k.p1.length; i++) if (res.p1[i] === k.p1[i]) n1++;
    for (i = 0; i < k.p2.length; i++) {
      var c = 0; for (j = 0; j < k.p2[i].length; j++) if (res.p2[i][j] === k.p2[i][j]) c++;
      n2 += c; s2 += p.p2mode === 'ladder' ? [0, 0.1, 0.25, 0.5, 1][Math.min(4, c)] : c * p.p2;
    }
    for (i = 0; i < k.p3.length; i++) if (sameAnswer(res.p3[i], k.p3[i])) n3++;
    return { n1: n1, n2: n2, n3: n3, tn: Math.round((n1 * p.p1 + s2 + n3 * p.p3) * 100) / 100 };
  }
  function total(res) { var g = grade(res); return g ? round1(g.tn + (res.tl || 0)) : null; }
  function maxTN() {
    if (!state.key) return null;
    var p = state.pts, k = state.key, ideas = 0, f = k.keys[k.codes[0]];
    f.p2.forEach(function (q) { ideas += q.length; });
    return Math.round((k.n1 * p.p1 + (p.p2mode === 'ladder' ? k.n2 : ideas * p.p2) + k.n3 * p.p3) * 100) / 100;
  }
  function student(stt) { return state.cls ? state.cls.students.filter(function (s) { return s.stt === stt; })[0] || null : null; }
  function colOf() { return state.cls && state.col !== null ? state.cls.columns.filter(function (c) { return c.c === state.col; })[0] || null : null; }
  function ready() { return !!(state.cls && state.col !== null && state.key); }
  function elsewhere(stt) { return !!(state.remote && state.remote.done && state.remote.done.indexOf(stt) >= 0 && !state.results[stt]); }   // máy khác đã chấm em này
  function doneCount() { return state.cls ? state.cls.students.filter(function (s) { return state.results[s.stt] || elsewhere(s.stt); }).length : 0; }
  function localCount() { return Object.keys(state.results).length; }
  function relevantFlags(res) {
    var k = state.key; if (!k) return res.flags || [];
    return (res.flags || []).filter(function (f) { return f.part === 'sbd' || f.part === 'made' || (f.part === 'p1' && f.q < k.n1) || (f.part === 'p2' && f.q < k.n2) || (f.part === 'p3' && f.q < k.n3); });
  }
  function flagText(f) {
    var kind = { multi: 'tô nhiều ô', faint: 'tô mờ, đã lấy ô đậm nhất', erased: 'có vết tẩy, đã lấy ô đậm hơn' }[f.kind] || f.kind;
    if (f.part === 'sbd') return 'Số báo danh, cột ' + (f.q + 1) + ': ' + kind;
    if (f.part === 'made') return 'Mã đề, cột ' + (f.q + 1) + ': ' + kind;
    if (f.part === 'p1') return 'Phần I câu ' + (f.q + 1) + ': ' + kind + (f.kind === 'multi' ? ' (tính sai)' : '');
    if (f.part === 'p2') return 'Phần II câu ' + (f.q + 1) + 'abcd'[f.sub] + ': ' + kind + (f.kind === 'multi' ? ' (tính sai)' : '');
    return 'Phần III câu ' + (f.q + 1) + ', cột ' + (f.sub + 1) + ': ' + kind;
  }

  /* ---------- thẻ Thiết lập ---------- */
  function renderSetup() {
    var c = state.cls, k = state.key, rm = !!state.remote;
    ['st1', 'st2', 'st3', 'st4', 'sbdNote'].forEach(function (id) { if ($(id)) $(id).hidden = rm; });
    renderPair(); renderAi();
    $('libErr').hidden = !!window.XLSX;
    $('st1').classList.toggle('done', !!c); $('st1note').hidden = !!c; $('st1state').hidden = !c;
    if (c) $('st1state').textContent = (c.lop ? 'Lớp ' + c.lop + ' · ' : '') + c.students.length + ' học sinh · ' + c.fileName;
    $('btnCls').textContent = c ? 'Đổi file sổ điểm' : 'Chọn file sổ điểm';
    var box = $('cols'); box.textContent = '';
    $('st2note').hidden = !!c; $('st2').classList.toggle('done', state.col !== null);
    if (c) c.columns.forEach(function (col) {
      box.appendChild(el('button', { className: 'chip', type: 'button', role: 'radio', 'aria-checked': String(state.col === col.c), on: { click: function () { state.col = col.c; persist(); renderAll(); } } },
        [el('b', { text: col.label }), el('small', { text: (col.filled ? col.filled + ' điểm' : 'trống') + (col.hidden ? ' · ẩn' : '') })]));
    });
    var cc = colOf(); $('colWarn').hidden = !(cc && cc.filled);
    if (cc && cc.filled) $('colWarn').textContent = 'Cột ' + cc.label + ' đang có ' + cc.filled + ' điểm. Khi lưu, điểm của những em đã chấm sẽ ghi đè lên điểm cũ; các em chưa chấm giữ nguyên.';
    $('st3').classList.toggle('done', !!k); $('st3note').hidden = !!k; $('st3state').hidden = !k;
    if (k) $('st3state').textContent = k.codes.length + ' mã đề: ' + k.codes.join(', ') + ' · Phần I ' + k.n1 + ' câu · Phần II ' + k.n2 + ' câu · Phần III ' + k.n3 + ' câu';
    $('btnKey').textContent = k ? 'Đổi file đáp án' : 'Chọn file đáp án';
    $('pt1').value = fmt(state.pts.p1); $('pt2').value = fmt(state.pts.p2); $('pt3').value = fmt(state.pts.p3); $('pt2mode').value = state.pts.p2mode;
    $('pt2').disabled = state.pts.p2mode === 'ladder'; $('st4').classList.toggle('done', !!k);
    var m = maxTN(); $('ptMax').textContent = 'Điểm trắc nghiệm tối đa: ' + (m === null ? 'chưa có đáp án' : fmt(m));
    $('btnStart').disabled = !ready();
  }
  function onClassFile(file) {
    readFile(file).then(function (u8) {
      var gb = XlsTool.readGradebook(u8);
      function apply() {
        state.cls = { fileName: file.name, b64: toB64(u8), lop: gb.lop, isXls: gb.isXls, columns: gb.columns,
          students: gb.students.map(function (s) { return { r: s.r, stt: s.stt, name: s.name }; }) };
        state.col = null; state.results = {}; imgs = {}; lastSaved = []; idbDo('readwrite', function (st) { st.clear(); });
        persist(); renderAll();
        if (!gb.isXls) toast('File này không phải .xls 97-2003: khi lưu sẽ mất định dạng. Nên dùng file .xls tải từ vnEdu.', 6000);
      }
      if (localCount()) ask('Nạp sổ điểm mới sẽ xoá kết quả đang chấm' + (state.cls.lop ? ' của lớp ' + state.cls.lop : '') + '. Thầy cô đã lưu file điểm chưa?', 'Nạp lớp mới').then(function (y) { if (y) apply(); });
      else apply();
    }).catch(function (e) { toast(e.message || 'Không đọc được file sổ điểm.', 5000); });
  }
  function onKeyFile(file) {
    readFile(file).then(function (u8) {
      var k = XlsTool.readKey(u8); k.fileName = file.name; state.key = k; persist(); renderAll();
    }).catch(function (e) { toast(e.message || 'Không đọc được file đáp án.', 5000); });
  }
  function onPoints() {
    var a = num($('pt1').value), b = num($('pt2').value), c = num($('pt3').value);
    if (a !== null && a >= 0) state.pts.p1 = a; if (b !== null && b >= 0) state.pts.p2 = b; if (c !== null && c >= 0) state.pts.p3 = c;
    state.pts.p2mode = $('pt2mode').value; persist(); renderAll();
  }

  /* ---------- đọc ảnh ---------- */
  function decode(file) {
    var opt = { imageOrientation: 'from-image' };
    var viaImg = function () { return new Promise(function (ok, no) { var u = URL.createObjectURL(file), im = new Image(); im.onload = function () { ok(im); URL.revokeObjectURL(u); }; im.onerror = function () { URL.revokeObjectURL(u); no(new Error('Không mở được ảnh.')); }; im.src = u; }); };
    if (window.createImageBitmap) return createImageBitmap(file, opt).catch(viaImg);
    return viaImg();
  }
  function readSheet(file) {
    return decode(file).then(function (im) {
      var w0 = im.naturalWidth || im.width, h0 = im.naturalHeight || im.height, sc = Math.min(1, 2000 / Math.max(w0, h0));
      var w = Math.round(w0 * sc), h = Math.round(h0 * sc), cv = document.createElement('canvas'); cv.width = w; cv.height = h;
      var cx = cv.getContext('2d', { willReadFrequently: true }); cx.drawImage(im, 0, 0, w, h);
      var r = OMR.process(OMR.grayFromRGBA(cx.getImageData(0, 0, w, h).data, w, h), w, h), crop = null;
      if (r.ok && aiConf()) { try { crop = nameCrop(im, w0 / w, w0, h0, r); } catch (e) {} }
      if (im.close) im.close();
      if (!r.ok) return r;
      // ảnh phiếu đã nắn thẳng, làm phẳng sáng: thu nhỏ còn 1000 px ngang để lưu
      var rc = document.createElement('canvas'); rc.width = r.rect.w; rc.height = r.rect.h;
      var id = rc.getContext('2d').createImageData(r.rect.w, r.rect.h), d = id.data, g = r.rect.data;
      for (var i = 0, j = 0; i < g.length; i++, j += 4) { d[j] = d[j + 1] = d[j + 2] = g[i]; d[j + 3] = 255; }
      rc.getContext('2d').putImageData(id, 0, 0);
      var oc = document.createElement('canvas'); oc.width = 1000; oc.height = Math.round(1000 * r.rect.h / r.rect.w);
      oc.getContext('2d').drawImage(rc, 0, 0, oc.width, oc.height);
      return { ok: true, read: r, url: oc.toDataURL('image/jpeg', 0.72), crop: crop };
    });
  }
  function buildResult(read) {
    var sbd = read.sbd.text, stt = null;
    if (sbd && sbd.indexOf('?') < 0) { var n = parseInt(sbd, 10), s = student(n); if (s) stt = s.stt; }
    return { stt: stt, sbd: sbd, made: read.made.text, p1: read.p1.map(function (a) { return a.ans; }),
      p2: read.p2.map(function (rows) { return rows.map(function (a) { return a.ans; }); }), p3: read.p3.map(function (a) { return a.text; }),
      flags: read.flags, tl: null, t: Date.now() };
  }
  function isClean(res) {
    if (res.stt === null || state.results[res.stt] || elsewhere(res.stt) || !keyOf(res)) return false;
    if (res.who && (res.who.by === 'lech' || res.who.by === 'lech-nhe' || res.who.by === 'ten-chua-chac')) return false;
    return !relevantFlags(res).some(function (f) { return f.kind !== 'erased'; });
  }
  function handleFiles(list, auto) {
    for (var i = 0; i < list.length; i++) queue.push({ file: list[i], auto: auto && list.length > 1 });
    pump();
  }
  function pump() {
    if (busy || cur || !queue.length) { renderScan(); return; }
    var job = queue.shift(); busy = true; $('scanErr').hidden = true;
    $('busyTxt').textContent = 'Đang đọc phiếu…' + (queue.length ? ' (còn ' + queue.length + ' ảnh)' : ''); $('busy').hidden = false;
    setTimeout(function () {
      readSheet(job.file).then(function (r) {
        busy = false; $('busy').hidden = true;
        if (!r.ok) { $('scanErr').textContent = r.error; $('scanErr').hidden = false; pump(); return; }
        var res = buildResult(r.read), conf = aiConf();
        var next = function () { if (job.auto && isClean(res)) { commit(res, r.url); pump(); } else openReview(res, r.url, true); };
        if (!conf || !r.crop || Date.now() < aiPauseUntil) return next();
        busy = true; $('busyTxt').textContent = 'Đang đọc tên học sinh…'; $('busy').hidden = false;
        aiReadName(r.crop, conf).then(function (text) { aiFails = 0; decideWho(res, text); }, function (e) {
          res.who = { by: res.stt !== null ? 'sbd' : null, err: (e && e.message) || 'lỗi' };
          aiWarm(true);
          if (++aiFails >= 3) { aiPauseUntil = Date.now() + 45000; aiFails = 0; toast('Máy chủ AI đang bận, tạm chưa đọc tên trong ít phút. Thầy cô chọn học sinh theo họ tên trên ảnh.', 6000); }
        }).then(function () { busy = false; $('busy').hidden = true; next(); });
      }).catch(function (e) { busy = false; $('busy').hidden = true; $('scanErr').textContent = (e && e.message) || 'Không đọc được ảnh này.'; $('scanErr').hidden = false; pump(); });
    }, 40);
  }
  function commit(res, url) {
    if (state.remote) res.sent = false;            // máy chụp: đánh dấu chưa gửi về máy nạp dữ liệu
    state.results[res.stt] = res; lastSaved = [res.stt].concat(lastSaved.filter(function (s) { return s !== res.stt; })).slice(0, 6);
    if (url) { imgs[res.stt] = url; idbDo('readwrite', function (st) { st.put(url, String(res.stt)); }); }
    persist(); renderAll(); linkFlush();
  }

  /* ---------- thẻ Chấm bài ---------- */
  function renderScan() {
    var ok = ready(), n = state.cls ? state.cls.students.length : 0, d = doneCount();
    $('scanNeed').hidden = ok; $('btnCam').disabled = $('btnPick').disabled = !ok;
    $('progTxt').textContent = d + '/' + n; $('progBar').style.width = (n ? 100 * d / n : 0) + '%';
    var mine = localCount(), unsent = Object.keys(state.results).filter(function (k) { return !state.results[k].sent; }).length;
    if ($('sendNote')) $('sendNote').hidden = !(state.remote && mine);
    if ($('sendNote') && state.remote && mine) $('sendNote').textContent = unsent ? 'Còn ' + unsent + ' bài chưa gửi về máy tính. Bài sẽ tự gửi khi nối lại.' : 'Đã gửi về máy tính ' + mine + '/' + mine + ' bài chấm trên máy này.';
    var box = $('recent'); box.textContent = '';
    var list = lastSaved.filter(function (s) { return state.results[s]; });
    $('recent').hidden = $('recentH').hidden = !list.length;
    list.forEach(function (stt) {
      var s = student(stt), r = state.results[stt];
      box.appendChild(el('button', { type: 'button', on: { click: function () { openExisting(stt); } } },
        [el('span', { className: 'muted num', text: String(stt) }), el('span', { className: 'nm', text: s ? s.name : '' }), el('span', { className: 'sc num', text: fmt(total(r)) })]));
    });
  }

  /* ---------- màn hình xem lại một phiếu ---------- */
  var imgCache = {};
  function loadImg(url) { if (!imgCache[url]) imgCache[url] = new Promise(function (ok, no) { var im = new Image(); im.onload = function () { ok(im); }; im.onerror = no; im.src = url; }); return imgCache[url]; }
  function drawOverlay(cx, k, res) {
    var key = keyOf(res); if (!key) return;
    var GOOD = '#16a34a', BAD = '#dc2626', AMB = '#d97706', R = T.R * k * 1.5;
    cx.lineWidth = Math.max(2, 1.4 * k);
    function ring(x, y, col) { cx.beginPath(); cx.arc(x * k, y * k, R, 0, 6.2832); cx.strokeStyle = col; cx.stroke(); }
    function dot(x, y) { cx.beginPath(); cx.arc(x * k, y * k, T.R * k * 0.5, 0, 6.2832); cx.fillStyle = GOOD; cx.fill(); }
    function bar(x, y) { cx.fillStyle = AMB; cx.fillRect((x - 16) * k, (y - 2.5) * k, 5 * k, 5 * k); }
    var i, j;
    for (i = 0; i < key.p1.length; i++) {
      var b = (i / 10) | 0, y = T.p1Y[i % 10], a = res.p1[i], right = 'ABCD'.indexOf(key.p1[i]), xa = 'ABCD'.indexOf(a);
      if (a === key.p1[i]) ring(T.p1X[b * 4 + xa], y, GOOD);
      else { if (xa >= 0) ring(T.p1X[b * 4 + xa], y, BAD); else bar(T.p1X[b * 4], y); dot(T.p1X[b * 4 + right], y); }
    }
    for (i = 0; i < key.p2.length; i++) for (j = 0; j < key.p2[i].length; j++) {
      var v = res.p2[i][j], rt = key.p2[i][j], y2 = T.p2Y[j], xv = v === 'Đ' ? 0 : v === 'S' ? 1 : -1, xr = rt === 'Đ' ? 0 : 1;
      if (v === rt) ring(T.p2X[i * 2 + xv], y2, GOOD);
      else { if (xv >= 0) ring(T.p2X[i * 2 + xv], y2, BAD); else bar(T.p2X[i * 2], y2); dot(T.p2X[i * 2 + xr], y2); }
    }
    cx.font = '600 ' + Math.round(9 * k) + 'px sans-serif'; cx.textBaseline = 'middle';
    for (i = 0; i < key.p3.length; i++) {
      var ok = sameAnswer(res.p3[i], key.p3[i]);
      cx.fillStyle = ok ? GOOD : BAD;
      cx.fillText((res.p3[i] || 'trống') + (ok ? '' : ' → ' + key.p3[i]), (T.p3X[i * 4] + 24) * k, (T.p3Minus - 22) * k);
    }
  }
  function drawShot(cv, url, res, full) {
    return loadImg(url).then(function (im) {
      cv.width = im.naturalWidth; cv.height = im.naturalHeight;
      var cx = cv.getContext('2d'); cx.drawImage(im, 0, 0); drawOverlay(cx, im.naturalWidth / T.W, res);
    });
  }
  function openReview(res, url, isNew) {
    cur = { res: JSON.parse(JSON.stringify(res)), url: url || null, isNew: isNew, orig: isNew ? null : res.stt };
    var sel = $('rvStu'); sel.textContent = '';
    sel.appendChild(el('option', { value: '', text: 'Chọn học sinh' }));
    state.cls.students.forEach(function (s) {
      var taken = (state.results[s.stt] && s.stt !== cur.orig) || elsewhere(s.stt);
      sel.appendChild(el('option', { value: String(s.stt), text: s.stt + '. ' + s.name + (taken ? ' (đã chấm)' : '') }));
    });
    sel.value = cur.res.stt === null ? '' : String(cur.res.stt);
    var cs = $('rvCode'); cs.textContent = '';
    if (!keyOf(cur.res)) cs.appendChild(el('option', { value: '', text: 'Chọn mã đề' }));
    state.key.codes.forEach(function (c) { cs.appendChild(el('option', { value: c, text: c })); });
    cs.value = keyOf(cur.res) ? cur.res.made : '';
    $('rvRead').textContent = 'Đọc trên phiếu: số báo danh ' + (res.sbd || 'không tô') + ', mã đề ' + (res.made || 'không tô') + '.';
    var wh = res.who; $('rvWho').hidden = !(wh && (wh.text || wh.err));
    if (wh && wh.text) $('rvWho').textContent = 'Tên AI đọc được: ' + wh.text + '.';
    else if (wh && wh.err) $('rvWho').textContent = 'Chưa đọc được tên bằng AI (' + wh.err + '), đang dùng số báo danh.';
    $('rvTl').value = cur.res.tl === null || cur.res.tl === undefined ? '' : fmt(cur.res.tl);
    $('rvSaveNext').hidden = !isNew; $('rvSave').classList.toggle('full', false);
    $('rvDrop').textContent = isNew ? 'Bỏ phiếu này' : 'Xoá bài chấm này';
    $('rvTitle').textContent = isNew ? 'Kết quả đọc phiếu' : 'Bài đã chấm';
    $('rvEdit').open = false;
    var hasImg = !!cur.url; $('rvName').hidden = $('rvShot').hidden = !hasImg;
    if (hasImg) loadImg(cur.url).then(function (im) {
      var k = im.naturalWidth / T.W, nb = T.nameBox, cv = $('rvName');
      cv.getContext('2d').drawImage(im, nb[0] * k, nb[1] * k, (nb[2] - nb[0]) * k, (nb[3] - nb[1]) * k, 0, 0, cv.width, cv.height);
    });
    buildAnswers(); updateReview();
    $('review').hidden = false; $('review').querySelector('.body').scrollTop = 0;
  }
  function openExisting(stt) {
    var r = state.results[stt]; if (!r) return;
    if (imgs[stt]) return openReview(r, imgs[stt], false);
    idbGet(String(stt)).then(function (u) { if (u) imgs[stt] = u; openReview(r, u, false); });
  }
  function updateReview() {
    var res = cur.res, g = grade(res), k = state.key, m = maxTN();
    $('rvScore').textContent = g ? fmt(round1(g.tn + (res.tl || 0))) : '–';
    $('rvParts').textContent = g ? 'Trắc nghiệm ' + fmt(g.tn) + '/' + fmt(m) + ' · I: ' + g.n1 + '/' + k.n1 + ' · II: ' + g.n2 + ' ý · III: ' + g.n3 + '/' + k.n3 : 'Chưa có mã đề nên chưa tính điểm';
    var box = $('rvFlags'); box.textContent = '';
    var by = res.who ? res.who.by : null, other = by === 'lech' ? student(res.who.sbdStt) : null;
    if (by === 'lech') box.appendChild(el('div', { className: 'alert', text: 'Số báo danh tô là của em ' + (other ? other.name : '?') + ', nhưng tên viết tay là em khác. App đang chọn theo tên viết tay, thầy cô kiểm tra lại.' }));
    if (by === 'lech-nhe') box.appendChild(el('div', { className: 'alert', text: 'Tên viết tay đọc được không khớp rõ với số báo danh. App đang chọn theo số báo danh, thầy cô kiểm tra lại.' }));
    if (by === 'ten-chua-chac') box.appendChild(el('div', { className: 'alert', text: 'Tên viết tay đọc chưa chắc. Thầy cô kiểm tra học sinh đã chọn.' }));
    if (res.stt === null) box.appendChild(el('div', { className: 'alert', text: (res.who && res.who.text ? 'Tên đọc được và số báo danh đều không khớp' : 'Số báo danh không khớp') + ' học sinh nào trong lớp. Nhìn phần họ tên ở trên rồi chọn học sinh.' }));
    else if ((state.results[res.stt] && res.stt !== cur.orig) || elsewhere(res.stt)) box.appendChild(el('div', { className: 'alert', text: 'Học sinh này đã có bài chấm. Lưu sẽ thay bài cũ.' }));
    if (!keyOf(res)) box.appendChild(el('div', { className: 'alert', text: 'Mã đề tô trên phiếu không có trong file đáp án. Hãy chọn mã đề.' }));
    relevantFlags(res).forEach(function (f) { box.appendChild(el('div', { className: 'alert', text: flagText(f) })); });
    if (cur.url) drawShot($('rvShot'), cur.url, res);
    markAnswers();
  }
  function buildAnswers() {
    var box = $('rvAns'), k = state.key, res = cur.res, i, j; box.textContent = '';
    function head(t) { box.appendChild(el('b', { text: t, style: 'grid-column:1/-1;padding-top:6px' })); }
    function seg(opts, get, set, part, q, sub) {
      var w = el('div', { className: 'seg' });
      opts.forEach(function (o) {
        w.appendChild(el('button', { type: 'button', text: o, 'data-o': o, on: { click: function () {
          set(get() === o ? '' : o); res.edited = true;
          res.flags = (res.flags || []).filter(function (f) { return !(f.part === part && f.q === q && (sub === undefined || f.sub === sub)); });
          updateReview();
        } } }));
      });
      w._get = get; return w;
    }
    function row(label, ctrl) { var m = el('span', { className: 'mk' }); ctrl._mk = m; box.appendChild(el('span', { className: 'q', text: label })); box.appendChild(ctrl); box.appendChild(m); }
    if (k.n1) head('Phần I');
    for (i = 0; i < k.n1; i++) (function (i) { var s = seg(['A', 'B', 'C', 'D'], function () { return res.p1[i]; }, function (v) { res.p1[i] = v; }, 'p1', i); s._key = function (kk) { return kk.p1[i]; }; row(String(i + 1), s); })(i);
    if (k.n2) head('Phần II');
    for (i = 0; i < k.n2; i++) for (j = 0; j < 4; j++) (function (i, j) { var s = seg(['Đ', 'S'], function () { return res.p2[i][j]; }, function (v) { res.p2[i][j] = v; }, 'p2', i, j); s._key = function (kk) { return kk.p2[i] ? kk.p2[i][j] : ''; }; row((i + 1) + 'abcd'[j], s); })(i, j);
    if (k.n3) head('Phần III');
    for (i = 0; i < k.n3; i++) (function (i) {
      var inp = el('input', { id: 'rvP3_' + i, inputMode: 'decimal', value: res.p3[i], 'aria-label': 'Phần III câu ' + (i + 1), on: { input: function () { res.p3[i] = inp.value.trim(); res.edited = true; res.flags = (res.flags || []).filter(function (f) { return !(f.part === 'p3' && f.q === i); }); updateReview(); } } });
      inp._get = function () { return res.p3[i]; }; inp._key = function (kk) { return kk.p3[i]; }; inp._num = true; row(String(i + 1), inp);
    })(i);
  }
  function markAnswers() {
    var key = keyOf(cur.res);
    Array.prototype.forEach.call($('rvAns').children, function (c) {
      if (!c._get) return;
      var v = c._get(), right = key ? c._key(key) : null;
      if (c.classList.contains('seg')) Array.prototype.forEach.call(c.children, function (b) { var o = b.getAttribute('data-o'); b.setAttribute('aria-pressed', String(v === o)); b.classList.toggle('key', right === o); });
      var ok = key ? (c._num ? sameAnswer(v, right) : v === right) : null;
      c._mk.textContent = ok === null ? '' : ok ? '✓' : '✗'; c._mk.className = 'mk ' + (ok ? 'ok' : 'no');
    });
  }
  function closeReview() { cur = null; $('review').hidden = true; pump(); }
  function saveReview(next) {
    var res = cur.res;
    if (res.stt === null) return toast('Hãy chọn học sinh.');
    if (!keyOf(res)) return toast('Hãy chọn mã đề.');
    var go = function () {
      if (cur.orig !== null && cur.orig !== res.stt) { delete state.results[cur.orig]; delete imgs[cur.orig]; idbDo('readwrite', function (st) { st.delete(String(cur.orig)); }); linkSend({ t: 'delete', stt: cur.orig }); }
      var url = cur.url; commit(res, url); cur = null; $('review').hidden = true;
      if (next && !queue.length) $('fCam').click(); else pump();
    };
    if ((state.results[res.stt] && res.stt !== cur.orig) || elsewhere(res.stt)) ask('Em ' + student(res.stt).name + ' đã có bài chấm. Thay bằng phiếu này?', 'Thay bài cũ').then(function (y) { if (y) go(); });
    else go();
  }
  function dropReview() {
    if (cur.isNew) return closeReview();
    var s = student(cur.orig);
    ask('Xoá bài chấm của em ' + (s ? s.name : '') + '?', 'Xoá').then(function (y) {
      if (!y) return;
      delete state.results[cur.orig]; delete imgs[cur.orig]; idbDo('readwrite', function (st) { st.delete(String(cur.orig)); });
      linkSend({ t: 'delete', stt: cur.orig });
      persist(); renderAll(); closeReview();
    });
  }

  /* ---------- thẻ Bảng điểm ---------- */
  function renderTable() {
    var tb = $('tbody'), c = state.cls, col = colOf(); tb.textContent = '';
    var d = doneCount(), n = c ? c.students.length : 0, sum = 0, cnt = 0;
    if (!c) tb.appendChild(el('tr', null, [el('td', { colSpan: 6, className: 'l muted', text: 'Chưa nạp sổ điểm.' })]));
    else c.students.forEach(function (s) {
      var r = state.results[s.stt], g = r ? grade(r) : null, t = r ? total(r) : null;
      if (t !== null) { sum += t; cnt++; }
      var warn = r && relevantFlags(r).some(function (f) { return f.kind !== 'erased'; });
      var name = r ? el('button', { type: 'button', text: s.name, on: { click: function () { openExisting(s.stt); } } }) : document.createTextNode(s.name);
      var tl = r ? el('input', { id: 'tl_' + s.stt, inputMode: 'decimal', className: 'num', 'aria-label': 'Điểm tự luận của ' + s.name, value: r.tl === null || r.tl === undefined ? '' : fmt(r.tl),
        on: { change: function (e) { var v = num(e.target.value); r.tl = e.target.value.trim() === '' ? null : (v === null || v < 0 ? r.tl : v); persist(); renderAll(); } } }) : null;
      var cells = [el('td', { className: 'num', text: String(s.stt) }),
        el('td', { className: 'l nm' }, [name, warn ? el('span', { className: 'pill warn', text: 'cần xem', style: 'margin-left:6px' }) : null])];
      if (r) cells.push(el('td', { className: 'num', text: r.made }), el('td', { className: 'num', text: g ? fmt(g.tn) : '' }), el('td', null, [tl]), el('td', { className: 'num tot', text: fmt(t) }));
      else cells.push(el('td', { colSpan: 4 }, [el('span', { className: 'pill ' + (elsewhere(s.stt) ? 'good' : 'idle'), text: elsewhere(s.stt) ? 'máy khác đã chấm' : 'chưa chấm' })]));
      tb.appendChild(el('tr', null, cells));
    });
    $('sDone').textContent = d + '/' + n; $('sAvg').textContent = cnt ? fmt(Math.round(sum / cnt * 10) / 10) : '–'; $('sCol').textContent = col ? col.label : '–';
    $('btnDetail').disabled = $('btnCopy').disabled = !(cnt && col); $('btnSave').disabled = !(cnt && col) || !!state.remote; $('btnReset').disabled = !localCount();
    var name = c ? c.fileName : '';
    $('saveNote').textContent = !c ? '' : state.remote ? 'Máy này đang ghép với máy tính: file sổ điểm nằm trên máy tính, thầy cô bấm lưu điểm ở máy tính.' : (window.claude && window.claude.use && !/\.xlsx$/i.test(name))
      ? 'File lưu ra là chính file ' + name + ' đã có thêm điểm, đặt trong một file .zip (ứng dụng Claude chưa cho tải thẳng đuôi .xls). Bấm vào file .zip trong ứng dụng Tệp để lấy file sổ điểm.'
      : 'File lưu ra là chính file ' + name + ' đã có thêm điểm ở cột ' + (col ? col.label : '') + '.' + (IOS ? ' Khi bảng chia sẻ hiện ra, chọn "Lưu vào Tệp" hoặc gửi qua Zalo, thư.' : '');
  }
  function deliver(name, bytes) {
    var ext = (name.split('.').pop() || '').toLowerCase();
    if (!dlPromise) {                      // trang chạy độc lập (ví dụ trên GitHub Pages)
      var type = ext === 'xls' ? 'application/vnd.ms-excel' : ext === 'xlsx' ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : 'application/octet-stream';
      var download = function () {
        var a = el('a', { href: URL.createObjectURL(new Blob([bytes], { type: type })), download: name });
        document.body.appendChild(a); a.click(); a.remove(); setTimeout(function () { URL.revokeObjectURL(a.href); }, 4000);
        toast('Đã tải file ' + name); return true;
      };
      // iPhone, iPad: đưa file qua bảng chia sẻ để lưu vào Tệp hoặc gửi Zalo, thư
      if (IOS && navigator.canShare && navigator.share) {
        try {
          var f = new File([bytes], name, { type: type });
          if (navigator.canShare({ files: [f] })) return navigator.share({ files: [f] }).then(function () { toast('Đã chuyển file ' + name); return true; },
            function (e) { if (e && e.name === 'AbortError') { toast('Chưa lưu: thầy cô đã đóng bảng chia sẻ.'); return false; } return download(); });
        } catch (e) {}
      }
      return Promise.resolve(download());
    }
    return dlPromise.then(function (dl) {
      if (!dl) { toast('Màn hình này không lưu được file. Hãy mở trang trong trình duyệt, hoặc dùng "Sao chép cột điểm".', 6000); return false; }
      if (DL_OK.indexOf(ext) < 0) { bytes = XlsTool.zipStore([{ name: name, bytes: bytes }]); name = name.replace(/\.[^.]+$/, '') + '.zip'; }
      return dl.save({ filename: name, data: new Blob([bytes]) }).then(function () { toast('Đã lưu ' + name); return true; }, function (e) {
        toast(e && e.code === 'declined' ? 'Chưa lưu: thầy cô đã bấm huỷ.' : 'Không lưu được file' + (e && e.code ? ' (' + e.code + ')' : '') + '. Có thể dùng "Sao chép cột điểm".', 6000); return false;
      });
    });
  }
  function saveGradebook() {
    var edits = [];
    state.cls.students.forEach(function (s) { var r = state.results[s.stt], t = r ? total(r) : null; if (t !== null) edits.push({ r: s.r, c: state.col, v: t }); });
    if (state.remote) return toast('File sổ điểm nằm trên máy tính. Hãy bấm lưu điểm ở máy tính.');
    if (!edits.length) return toast('Chưa có điểm nào để lưu.');
    var out;
    try { out = XlsTool.writeScores(fromB64(state.cls.b64), edits, (state.cls.fileName.split('.').pop() || '').toLowerCase()); }
    catch (e) { return toast('Không ghi được vào file: ' + e.message, 6000); }
    deliver(state.cls.fileName, out.bytes);
  }
  function saveDetail() {
    var k = state.key, f = k.keys[k.codes[0]], head = ['STT', 'Họ và tên', 'SBD tô trên phiếu', 'Mã đề', 'Đúng Phần I', 'Ý đúng Phần II', 'Đúng Phần III', 'Điểm trắc nghiệm', 'Điểm tự luận', 'Điểm'], i, j;
    for (i = 0; i < k.n1; i++) head.push('I.' + (i + 1));
    for (i = 0; i < k.n2; i++) for (j = 0; j < f.p2[i].length; j++) head.push('II.' + (i + 1) + 'abcd'[j]);
    for (i = 0; i < k.n3; i++) head.push('III.' + (i + 1));
    var rows = [head];
    state.cls.students.forEach(function (s) {
      var r = state.results[s.stt], g = r ? grade(r) : null, row = [s.stt, s.name];
      if (r && g) {
        row.push(r.sbd, r.made, g.n1, g.n2, g.n3, g.tn, r.tl === null || r.tl === undefined ? '' : r.tl, total(r));
        for (i = 0; i < k.n1; i++) row.push(r.p1[i] === '*' ? 'nhiều ô' : r.p1[i]);
        for (i = 0; i < k.n2; i++) for (j = 0; j < f.p2[i].length; j++) row.push(r.p2[i][j] === '*' ? 'nhiều ô' : r.p2[i][j]);
        for (i = 0; i < k.n3; i++) row.push(r.p3[i]);
      }
      rows.push(row);
    });
    var wb = XLSX.utils.book_new(), ws = XLSX.utils.aoa_to_sheet(rows); ws['!cols'] = [{ wch: 5 }, { wch: 26 }];
    XLSX.utils.book_append_sheet(wb, ws, 'Bai lam');
    var col = colOf();
    deliver('bang_chi_tiet_' + (state.cls.lop || 'lop') + '_' + (col ? col.label : '') + '.xlsx', new Uint8Array(XLSX.write(wb, { type: 'array', bookType: 'xlsx' })));
  }
  function copyScores() {
    var lines = state.cls.students.map(function (s) { var r = state.results[s.stt], t = r ? total(r) : null; return s.stt + '\t' + s.name + '\t' + (t === null ? '' : fmt(t)); });
    try { navigator.clipboard.writeText(lines.join('\n')).then(function () { toast('Đã sao chép: STT, họ tên, điểm. Dán được vào Excel.'); }, function () { toast('Máy không cho sao chép ở màn hình này.'); }); }
    catch (e) { toast('Máy không cho sao chép ở màn hình này.'); }
  }
  function resetResults() {
    ask('Xoá toàn bộ ' + localCount() + ' bài đã chấm' + (state.remote ? ' trên máy này' : ' của lớp này') + '? Sổ điểm và đáp án vẫn giữ.', 'Xoá kết quả').then(function (y) {
      if (!y) return; Object.keys(state.results).forEach(function (k) { linkSend({ t: 'delete', stt: Number(k) }); }); state.results = {}; imgs = {}; lastSaved = []; idbDo('readwrite', function (st) { st.clear(); }); persist(); renderAll();
    });
  }

  /* ---------- tự nhận tên học sinh bằng AI ----------
     Cắt riêng dòng "Họ và tên" từ ảnh chụp, gửi đến Gemini (Google) để chép lại chữ viết tay.
     Việc dò tên trong danh sách lớp làm ngay trên máy: danh sách lớp không gửi đi. */
  function aiConf() { if (!AI_OK) return null; if (state.ai && state.ai.key) return state.ai; return (state.remote && state.remote.ai) || null; }
  function nameCrop(im, k, W0, H0, r) {      // k: tỉ lệ ảnh gốc so với ảnh đã thu nhỏ để đọc phiếu
    var b = T.nameLine, q = [[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]]].map(function (p) { var s = r.toPhoto(p[0], p[1]); return [s[0] * k, s[1] * k]; });
    var xs = q.map(function (p) { return p[0]; }), ys = q.map(function (p) { return p[1]; });
    var bx = Math.max(0, Math.floor(Math.min.apply(null, xs)) - 2), by = Math.max(0, Math.floor(Math.min.apply(null, ys)) - 2);
    var bw = Math.min(W0, Math.ceil(Math.max.apply(null, xs)) + 2) - bx, bh = Math.min(H0, Math.ceil(Math.max.apply(null, ys)) + 2) - by;
    if (bw < 60 || bh < 12) return null;
    var src = document.createElement('canvas'); src.width = bw; src.height = bh;
    var sx = src.getContext('2d', { willReadFrequently: true }); sx.drawImage(im, bx, by, bw, bh, 0, 0, bw, bh);
    var sd = sx.getImageData(0, 0, bw, bh).data;
    var top = Math.sqrt(Math.pow(q[1][0] - q[0][0], 2) + Math.pow(q[1][1] - q[0][1], 2));
    var ow = Math.max(300, Math.min(1400, Math.round(top))), oh = Math.round(ow * (b[3] - b[1]) / (b[2] - b[0]));
    var out = document.createElement('canvas'); out.width = ow; out.height = oh;
    var ox = out.getContext('2d'), od = ox.createImageData(ow, oh), d = od.data;
    for (var v = 0; v < oh; v++) {
      var t = (v + 0.5) / oh, lx = q[0][0] + (q[3][0] - q[0][0]) * t, ly = q[0][1] + (q[3][1] - q[0][1]) * t, rx = q[1][0] + (q[2][0] - q[1][0]) * t, ry = q[1][1] + (q[2][1] - q[1][1]) * t;
      for (var u = 0; u < ow; u++) {
        var s = (u + 0.5) / ow, x = lx + (rx - lx) * s - bx, y = ly + (ry - ly) * s - by, o = (v * ow + u) * 4;
        var xi = Math.max(0, Math.min(bw - 2, Math.floor(x))), yi = Math.max(0, Math.min(bh - 2, Math.floor(y))), ax = Math.max(0, Math.min(1, x - xi)), ay = Math.max(0, Math.min(1, y - yi)), p = (yi * bw + xi) * 4;
        for (var c = 0; c < 3; c++) d[o + c] = (sd[p + c] * (1 - ax) + sd[p + 4 + c] * ax) * (1 - ay) + (sd[p + bw * 4 + c] * (1 - ax) + sd[p + bw * 4 + 4 + c] * ax) * ay;
        d[o + 3] = 255;
      }
    }
    ox.putImageData(od, 0, 0);
    return out.toDataURL('image/jpeg', 0.88);
  }
  function aiError(status, body) {
    var msg = body && body.error && body.error.message ? String(body.error.message) : '', e;
    if (status === 400 && /API key/i.test(msg)) return new Error('khoá API không đúng');
    if (status === 401 || status === 403) return new Error('khoá API bị từ chối');
    if (status === 429) { e = new Error('hết lượt gọi miễn phí lúc này'); e.cool = 60000; }
    else if (status === 503 || status === 500) { e = new Error('máy chủ Gemini đang quá tải'); e.cool = 120000; }
    else if (status === 404) { e = new Error('model không còn dùng được'); e.cool = 6 * 3600000; }
    else return new Error('máy chủ AI báo lỗi ' + status);
    e.busy = true; return e;                 // lỗi tạm thời hoặc riêng của một model: thử model khác
  }
  function aiFetch(url, opts, ms) {          // gọi máy chủ AI có giới hạn thời gian chờ
    var ctl = window.AbortController ? new AbortController() : null, timer = setTimeout(function () { if (ctl) ctl.abort(); }, ms);
    if (ctl) opts.signal = ctl.signal;
    return fetch(url, opts).then(function (rs) { return rs.json().catch(function () { return {}; }).then(function (j) { clearTimeout(timer); if (!rs.ok) throw aiError(rs.status, j); return j; }); },
      function () { clearTimeout(timer); var e = new Error('máy chủ Gemini không trả lời kịp'); e.busy = true; e.cool = 120000; throw e; });
  }
  function aiPost(conf, model, parts, json, ms) {
    var body = { contents: [{ parts: parts }] };
    if (json) body.generationConfig = { temperature: 0, responseMimeType: 'application/json' };
    return aiFetch(AI_API + '/models/' + encodeURIComponent(model) + ':generateContent', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': conf.key }, body: JSON.stringify(body) }, ms).then(function (j) {
      var c = j.candidates && j.candidates[0], ps = c && c.content && c.content.parts ? c.content.parts : [];
      return ps.map(function (p) { return p.text || ''; }).join('');
    });
  }
  // danh sách model Flash mà khoá này gọi được, bản mới trước, bản "lite" sau
  function aiList(key) {
    return aiFetch(AI_API + '/models?pageSize=200', { headers: { 'x-goog-api-key': key } }, 10000).then(function (j) {
      var names = (j.models || []).filter(function (m) { return (m.supportedGenerationMethods || []).indexOf('generateContent') >= 0; })
        .map(function (m) { return String(m.name || '').replace('models/', ''); }).filter(function (n) { return /^gemini-\d+(\.\d+)?-flash(-lite)?$/.test(n); });
      var ver = function (n) { return parseFloat(n.split('-')[1]); }, lite = function (n) { return /lite/.test(n) ? 1 : 0; };
      names.sort(function (a, b) { return (lite(a) - lite(b)) || (ver(b) - ver(a)); });
      return names.slice(0, 6);
    });
  }
  var aiCool = {}, aiWarmAt = 0;             // aiCool: model đang bận, tạm bỏ qua đến thời điểm này
  function aiOrder(conf) {
    var list = conf.models && conf.models.length ? conf.models.slice() : [AI_MODEL], k = list.indexOf(conf.model);
    if (k > 0) { list.splice(k, 1); list.unshift(conf.model); }
    var now = Date.now(), ok = list.filter(function (m) { return !(aiCool[m] > now); });
    var rest = list.filter(function (m) { return aiCool[m] > now && aiCool[m] - now < 900000; }).sort(function (x, y) { return aiCool[x] - aiCool[y]; });
    ok = ok.concat(rest);                    // model vừa báo bận xếp cuối, model đã bị gỡ (nghỉ dài) thì bỏ hẳn
    return ok.length ? ok : list;
  }
  // Gọi model ưu tiên trước. Sau 2,5 giây chưa có trả lời, hoặc model báo lỗi, thì gọi thêm model kế tiếp; ai trả lời trước thì dùng.
  function aiAsk(conf, parts, json) {
    var order = aiOrder(conf);
    return new Promise(function (ok, no) {
      var i = 0, live = 0, done = false, last = null, timer = null;
      var end = function (fn, v) { if (done) return; done = true; clearTimeout(timer); clearTimeout(dead); fn(v); };
      var dead = setTimeout(function () { end(no, last || new Error('máy chủ Gemini không trả lời kịp')); }, 15000);
      var launch = function () {
        clearTimeout(timer); if (done || i >= order.length) return;
        var m = order[i++]; live++;
        aiPost(conf, m, parts, json, 12000).then(function (txt) {
          live--; if (done) return;
          if (conf.model !== m) { conf.model = m; persist(); renderAi(); }
          end(ok, txt);
        }, function (e) {
          live--; if (e.cool) aiCool[m] = Date.now() + e.cool;
          if (done) return; last = e;
          if (i < order.length) launch(); else if (!live) end(no, last);
        });
        if (i < order.length) timer = setTimeout(launch, 2500);
        else { clearTimeout(dead); dead = setTimeout(function () { end(no, last || new Error('máy chủ Gemini không trả lời kịp')); }, 6000); }   // đã gọi hết các model: chờ thêm 6 giây là cùng
      };
      launch();
    });
  }
  // Hỏi thử mọi model một câu ngắn để biết model nào đang trả lời, rồi ưu tiên model đó cho những lần đọc tên sau.
  function aiWarm(force) {
    var conf = aiConf(); if (!conf) return Promise.resolve(null);
    if (!force && Date.now() - aiWarmAt < 600000) return Promise.resolve(null);
    aiWarmAt = Date.now();
    var ready = conf.models && conf.models.length ? Promise.resolve() : aiList(conf.key).then(function (ms) { if (ms.length) { conf.models = ms; persist(); } });
    return ready.then(function () {
      var t0 = Date.now(), early = false;
      return Promise.all((conf.models || []).map(function (m) {
        return aiPost(conf, m, [{ text: 'Trả lời đúng một từ: OK' }], false, 6000).then(function () {
          delete aiCool[m];
          if (!early) { early = true; if (conf.model !== m) { conf.model = m; persist(); renderAi(); } }   // model trả lời đầu tiên: dùng tạm ngay
          return { m: m, ms: Date.now() - t0 };
        }, function (e) { if (e.cool) aiCool[m] = Date.now() + e.cool; return { m: m, err: e }; });
      }));
    }).then(function (rs) {
      var good = rs.filter(function (r) { return !r.err; }); if (!good.length) return null;
      var pick = good.filter(function (r) { return r.ms <= 4000; })[0] || good.slice().sort(function (x, y) { return x.ms - y.ms; })[0];   // model mới nhất trong số trả lời nhanh
      if (conf.model !== pick.m) { conf.model = pick.m; persist(); }
      renderAi(); return pick.m;
    }).catch(function () { return null; });
  }
  function aiReadName(cropUrl, conf) {
    var prompt = 'Ảnh là một dòng trên phiếu trả lời trắc nghiệm của học sinh Việt Nam: sau dòng chữ in "4. Họ và tên thí sinh:" là họ tên do học sinh viết tay. Hãy chép lại đúng họ tên viết tay đó, có đủ dấu tiếng Việt, không kèm chữ in. Trả về JSON dạng {"ten": "..."}. Nếu không có chữ viết tay hoặc không đọc được thì "ten" là chuỗi rỗng.';
    return aiAsk(conf, [{ text: prompt }, { inline_data: { mime_type: 'image/jpeg', data: cropUrl.split(',')[1] } }], true).then(function (txt) {
      var m = /\{[\s\S]*\}/.exec(txt || ''), name = '';
      try { name = m ? String(JSON.parse(m[0]).ten || '') : ''; } catch (e) { name = ''; }
      return name.replace(/\s+/g, ' ').trim().slice(0, 80);
    });
  }
  // so tên đọc được với danh sách lớp: bỏ dấu, không phân biệt hoa thường, chịu được vài chữ đọc sai
  function fold(s) { return String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim(); }
  function lev(a, b) {
    var m = a.length, n = b.length, prev = [], i, j; if (!m || !n) return Math.max(m, n);
    for (j = 0; j <= n; j++) prev[j] = j;
    for (i = 1; i <= m; i++) { var curRow = [i]; for (j = 1; j <= n; j++) curRow[j] = Math.min(prev[j] + 1, curRow[j - 1] + 1, prev[j - 1] + (a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1)); prev = curRow; }
    return prev[n];
  }
  function sim(a, b) { var L = Math.max(a.length, b.length); return L ? 1 - lev(a, b) / L : 0; }
  function matchName(text) {
    var t = fold(text).replace(/^(4 )?ho va ten( thi sinh)? ?/, ''); if (t.length < 2 || !state.cls) return null;
    var given = t.split(' ').pop(), best = null, second = 0;
    state.cls.students.forEach(function (s) {
      var f = fold(s.name), sc = 0.65 * sim(t, f) + 0.35 * sim(given, f.split(' ').pop());
      if (!best || sc > best.score) { second = best ? best.score : 0; best = { stt: s.stt, score: sc }; } else if (sc > second) second = sc;
    });
    if (!best) return null;
    best.sure = best.score >= 0.8 && best.score - second >= 0.1;
    best.maybe = !best.sure && best.score >= 0.62 && best.score - second >= 0.04;
    return best;
  }
  function decideWho(res, text) {        // kết hợp số báo danh đã tô với tên viết tay đọc được
    var m = matchName(text), sbd = res.stt, who = { text: text, by: sbd !== null ? 'sbd' : null };
    if (m && m.sure) {
      if (sbd === null) { res.stt = m.stt; who.by = 'ten'; }
      else if (sbd === m.stt) who.by = 'ca-hai';
      else { who.by = 'lech'; who.sbdStt = sbd; res.stt = m.stt; }
    } else if (m && m.maybe) {
      if (sbd === null) { res.stt = m.stt; who.by = 'ten-chua-chac'; }
      else if (sbd === m.stt) who.by = 'ca-hai';
      else who.by = 'lech-nhe';
    } else if (text && sbd !== null) who.by = 'lech-nhe';
    res.who = who;
  }
  function aiSave() {                        // kiểm tra khoá bằng cách hỏi danh sách model, rồi tìm model đang trả lời
    var key = $('aiKey').value.trim();
    if (!key && state.ai && state.ai.key) key = state.ai.key;
    if (key.length < 20) return toast('Hãy dán khoá API Gemini vào ô Khoá API.');
    $('aiState').textContent = 'Đang thử khoá…';
    aiList(key).then(function (models) {
      if (!models.length) throw new Error('khoá này không gọi được model Gemini Flash nào');
      state.ai = { key: key, models: models, model: models[0] }; $('aiKey').value = ''; persist(); renderAll();
      $('aiState').textContent = 'Khoá dùng được. Đang tìm model Gemini đang rảnh…';
      return aiWarm(true).then(function (m) {
        renderAi(); pairSync();
        toast(m ? 'Đã bật tự nhận tên, đang dùng model ' + m + '.' : 'Khoá đã lưu, nhưng lúc này các model Gemini đều đang bận. App sẽ tự thử lại khi chấm.', 6000);
      });
    }).catch(function (e) { renderAi(); toast('Chưa bật được: ' + e.message + '.', 6000); });
  }
  function renderAi() {
    var card = $('aiCard'); if (!card) return;
    card.hidden = !AI_OK || !!state.remote; if (card.hidden) return;
    var on = !!(state.ai && state.ai.key);
    $('aiState').textContent = on ? 'Đang bật. Khoá đã lưu trên máy này. Model đang dùng: ' + (state.ai.model || AI_MODEL) + '.' : 'Chưa bật.';
    $('btnAiOff').disabled = !on; $('btnAiSave').textContent = on ? 'Thử lại khoá' : 'Lưu và thử khoá';
  }

  /* ---------- ghép hai máy ----------
     Máy nạp dữ liệu (thường là máy tính) mở một "phòng" với mã ghép ngẫu nhiên. Máy chụp (điện thoại) nối vào bằng mã đó.
     Hai máy nối trực tiếp với nhau qua WebRTC (thư viện PeerJS), kênh truyền được mã hoá. Máy chủ PeerJS chỉ dùng để hai máy tìm thấy nhau.
     Máy chụp nhận danh sách lớp, đáp án, thang điểm; chấm tại chỗ; gửi từng bài về máy nạp dữ liệu. File sổ điểm không rời máy nạp dữ liệu. */
  var CODE_CH = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  function randCode(n) { var a = new Uint8Array(n), s = ''; crypto.getRandomValues(a); for (var i = 0; i < n; i++) s += CODE_CH[a[i] % 32]; return s; }
  function peerOpts() { return window.CTN_PEER || {}; }
  function deviceName() { return IOS ? 'iPhone hoặc iPad' : /Android/.test(navigator.userAgent) ? 'điện thoại Android' : 'máy tính'; }
  function kill(p) { try { if (p) p.destroy(); } catch (e) {} }

  // --- máy nạp dữ liệu ---
  function pairStart() {
    if (!ready()) { toast('Máy này chưa ghép được: hãy nạp sổ điểm, chọn cột điểm và nạp đáp án ở đầu thẻ Thiết lập trước.', 6000); try { $('st1').scrollIntoView({ block: 'start' }); } catch (e) {} return; }
    if (!state.pair) state.pair = { code: randCode(10), allowed: [] };
    state.pair.on = true; persist(); pairOpen(0); renderPair();
    try { $('pairCard').scrollIntoView({ block: 'start' }); } catch (e) {}
  }
  function pairStop() { kill(pair.peer); pair.peer = null; pair.conns = []; pair.status = 'off'; state.pair = null; persist(); renderPair(); }
  function pairOpen(tries) {
    kill(pair.peer); pair.conns = []; pair.status = 'opening'; lastSig = lastDone = '';
    var p = pair.peer = new Peer('ctn-' + state.pair.code, peerOpts());
    p.on('open', function () { if (pair.peer === p) { pair.status = 'on'; renderPair(); } });
    p.on('connection', function (c) { if (pair.peer === p) hostConn(c); });
    p.on('disconnected', function () { if (pair.peer === p && !p.destroyed) setTimeout(function () { try { if (pair.peer === p && !p.destroyed) p.reconnect(); } catch (e) {} }, 2000); });
    p.on('error', function (e) {
      if (pair.peer !== p || e.type === 'peer-unavailable') return;
      if (e.type === 'unavailable-id' && tries < 6) { setTimeout(function () { if (pair.peer === p && state.pair && state.pair.on) pairOpen(tries + 1); }, 2500); return; }
      if (pair.status === 'opening') { pair.status = 'error'; pair.err = e.type || ''; renderPair(); }
    });
    renderPair();
  }
  function setupMsg() {
    var col = colOf();
    return { t: 'setup', sid: state.cls.fileName + '|' + state.col + '|' + state.cls.students.length, lop: state.cls.lop, col: col ? col.label : '',
      students: state.cls.students.map(function (s) { return { stt: s.stt, name: s.name }; }), key: state.key, pts: state.pts,
      ai: state.ai && state.ai.key ? { key: state.ai.key, model: state.ai.model, models: state.ai.models || [] } : null,
      done: Object.keys(state.results).map(Number) };
  }
  function cleanRes(x) {                 // chỉ nhận đúng các trường của một bài chấm
    var st = student(Number(x && x.stt)); if (!st) return null;
    function s(v, n) { return String(v == null ? '' : v).slice(0, n); }
    var r = { stt: st.stt, sbd: s(x.sbd, 12), made: s(x.made, 8), p1: [], p2: [], p3: [], flags: [], tl: (typeof x.tl === 'number' && x.tl >= 0 && x.tl <= 100) ? x.tl : null, t: Date.now(), from: 'phone' }, i, j;
    for (i = 0; i < 40; i++) r.p1.push(s(x.p1 && x.p1[i], 1));
    for (i = 0; i < 8; i++) { r.p2.push([]); for (j = 0; j < 4; j++) r.p2[i].push(s(x.p2 && x.p2[i] && x.p2[i][j], 1)); }
    for (i = 0; i < 6; i++) r.p3.push(s(x.p3 && x.p3[i], 6));
    (Array.isArray(x.flags) ? x.flags : []).slice(0, 200).forEach(function (f) { if (f && typeof f === 'object') r.flags.push({ part: s(f.part, 4), q: f.q | 0, sub: f.sub == null ? null : f.sub | 0, kind: s(f.kind, 8) }); });
    if (x.edited) r.edited = true;
    return r;
  }
  function hostConn(c) {
    c.on('data', function (m) {
      if (!m || typeof m !== 'object' || !state.pair || !state.pair.on) return;
      if (m.t === 'hello') {
        var dev = String(m.dev || '').slice(0, 32), admit = function () {
          if (!state.pair || !ready()) return;
          c._ok = true; if (state.pair.allowed.indexOf(dev) < 0) { state.pair.allowed.push(dev); persist(); }
          if (pair.conns.indexOf(c) < 0) pair.conns.push(c);
          try { c.send(setupMsg()); } catch (e) {} renderPair();
        };
        if (dev && state.pair.allowed.indexOf(dev) >= 0) admit();
        else ask('Một ' + String(m.name || 'thiết bị').slice(0, 30) + ' muốn ghép để chấm' + (state.cls.lop ? ' lớp ' + state.cls.lop : '') + '. Máy đó sẽ nhận danh sách lớp và đáp án. Cho phép?', 'Cho phép')
          .then(function (y) { if (y) admit(); else { try { c.send({ t: 'denied' }); } catch (e) {} setTimeout(function () { try { c.close(); } catch (e) {} }, 400); } });
        return;
      }
      if (!c._ok) return;
      if (m.t === 'result') {
        var r = cleanRes(m.res); if (!r) return;
        state.results[r.stt] = r; lastSaved = [r.stt].concat(lastSaved.filter(function (s) { return s !== r.stt; })).slice(0, 6);
        persist(); try { c.send({ t: 'ack', stt: r.stt }); } catch (e) {} renderAll();
      } else if (m.t === 'img') {
        var stt = Number(m.stt);
        if (student(stt) && typeof m.url === 'string' && m.url.indexOf('data:image/jpeg;base64,') === 0 && m.url.length < 900000) { imgs[stt] = m.url; idbDo('readwrite', function (st) { st.put(m.url, String(stt)); }); }
      } else if (m.t === 'delete') {
        var d = Number(m.stt);
        if (state.results[d] && state.results[d].from === 'phone') { delete state.results[d]; delete imgs[d]; idbDo('readwrite', function (st) { st.delete(String(d)); }); persist(); renderAll(); }
      }
    });
    c.on('close', function () { var i = pair.conns.indexOf(c); if (i >= 0) pair.conns.splice(i, 1); renderPair(); });
    c.on('error', function () {});
  }
  var lastSig = '', lastDone = '';
  function pairCast(m) { pair.conns.forEach(function (c) { try { if (c.open) c.send(m); } catch (e) {} }); }
  function pairSync() {                 // báo cho các máy chụp khi thiết lập hoặc danh sách bài đã chấm thay đổi
    if (!state.pair || !state.pair.on || !ready()) return;
    var sm = setupMsg(), sig = JSON.stringify([sm.sid, sm.col, sm.pts, sm.key.keys, sm.ai && [sm.ai.key, sm.ai.models]]), dn = JSON.stringify(sm.done);
    if (sig !== lastSig) { lastSig = sig; lastDone = dn; pairCast(sm); }
    else if (dn !== lastDone) { lastDone = dn; pairCast({ t: 'done', done: sm.done }); }
  }

  // --- máy chụp phiếu ---
  function linkJoin(code) {
    code = String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (code.length < 8) return toast('Mã ghép chưa đúng. Mã có 10 ký tự, hiện trên máy tính.');
    if (!CAN_PAIR) return toast('Máy này chưa ghép được: thiếu thư viện kết nối hoặc trình duyệt không hỗ trợ.');
    var go = function () {
      kill(pair.peer); pair.peer = null; pair.conns = []; state.pair = null;
      if (!state.dev) state.dev = randCode(16);
      state.remote = { code: code }; state.cls = null; state.key = null; state.col = null; state.results = {}; imgs = {}; lastSaved = [];
      idbDo('readwrite', function (st) { st.clear(); });
      persist(); renderAll(); setTab('setup'); linkOpen();
    };
    if (state.remote && state.remote.code === code) { linkOpen(); return; }
    if (localCount()) ask('Ghép với máy tính sẽ xoá lớp và các bài đang chấm trên máy này. Tiếp tục?', 'Ghép').then(function (y) { if (y) go(); });
    else go();
  }
  function linkStop() {
    var unsent = Object.keys(state.results).filter(function (k) { return !state.results[k].sent; }).length;
    var go = function () {
      clearTimeout(link.timer); kill(link.peer); link.peer = link.conn = null; link.status = 'off';
      state.remote = null; state.cls = null; state.key = null; state.col = null; state.results = {}; imgs = {}; lastSaved = [];
      idbDo('readwrite', function (st) { st.clear(); }); persist(); renderAll();
    };
    if (unsent) ask('Còn ' + unsent + ' bài chưa gửi về máy tính. Ngắt ghép sẽ mất các bài này. Vẫn ngắt?', 'Ngắt ghép').then(function (y) { if (y) go(); });
    else go();
  }
  function linkOpen() {
    clearTimeout(link.timer); kill(link.peer); link.conn = null; link.status = 'connecting'; renderPair();
    var p = link.peer = new Peer('ctn-p-' + randCode(12), peerOpts());
    p.on('open', function () {
      if (link.peer !== p || !state.remote) return;
      var c = link.conn = p.connect('ctn-' + state.remote.code, { reliable: true });
      c.on('open', function () { if (link.conn !== c) return; link.status = 'waiting'; renderPair(); try { c.send({ t: 'hello', dev: state.dev, name: deviceName() }); } catch (e) {} });
      c.on('data', function (m) { if (link.conn === c) linkData(m); });
      c.on('close', function () { if (link.conn === c) linkRetry(); });
      c.on('error', function () { if (link.conn === c) linkRetry(); });
    });
    p.on('disconnected', function () { if (link.peer === p && !p.destroyed) setTimeout(function () { try { if (link.peer === p && !p.destroyed) p.reconnect(); } catch (e) {} }, 2000); });
    p.on('error', function () { if (link.peer === p && link.status !== 'on') linkRetry(); });
  }
  function linkRetry() {
    if (!state.remote) return;
    link.status = 'lost'; renderPair(); renderScan(); clearTimeout(link.timer);
    link.timer = setTimeout(function () { if (state.remote) linkOpen(); }, 4000);
  }
  function linkData(m) {
    if (!m || typeof m !== 'object' || !state.remote) return;
    if (m.t === 'setup') {
      var same = state.remote.sid === m.sid, r = state.remote, oldAi = r.ai;
      r.sid = m.sid; r.lop = m.lop; r.col = m.col; r.done = m.done || []; r.ai = m.ai && m.ai.key ? { key: String(m.ai.key), model: String(m.ai.model || ''), models: Array.isArray(m.ai.models) ? m.ai.models.map(String).slice(0, 8) : [] } : null;
      if (r.ai && oldAi && oldAi.key === r.ai.key && oldAi.model && r.ai.models.indexOf(oldAi.model) >= 0) r.ai.model = oldAi.model;   // giữ model máy này đã dò thấy đang rảnh
      state.cls = { remote: true, fileName: '', b64: null, lop: m.lop, isXls: true, columns: [{ c: 0, label: m.col, group: '', filled: 0, hidden: false }],
        students: m.students.map(function (s) { return { r: -1, stt: s.stt, name: s.name }; }) };
      state.col = 0; state.key = m.key; state.pts = m.pts;
      if (!same) { state.results = {}; imgs = {}; lastSaved = []; idbDo('readwrite', function (st) { st.clear(); }); }
      link.status = 'on'; persist(); renderAll(); linkFlush(); if (r.ai) aiWarm(!same);
    } else if (m.t === 'ack') {
      var a = state.results[m.stt]; if (a) { a.sent = true; persist(); renderScan(); }
    } else if (m.t === 'done') {
      state.remote.done = m.done || [];
      Object.keys(state.results).forEach(function (k) {       // bài đã gửi mà máy tính không còn giữ: máy tính đã xoá
        if (state.results[k].sent && state.remote.done.indexOf(Number(k)) < 0) { delete state.results[k]; delete imgs[k]; idbDo('readwrite', function (st) { st.delete(String(k)); }); }
      });
      persist(); renderAll();
    } else if (m.t === 'denied') {
      clearTimeout(link.timer); kill(link.peer); link.peer = link.conn = null; link.status = 'off';
      state.remote = null; persist(); renderAll(); toast('Máy tính đã từ chối ghép.', 5000);
    }
  }
  function linkSend(m) { if (state.remote && link.status === 'on' && link.conn && link.conn.open) { try { link.conn.send(m); } catch (e) {} } }
  function linkFlush() {                // gửi các bài chưa gửi (kèm ảnh phiếu) về máy nạp dữ liệu
    if (!state.remote) return;
    if (link.status !== 'on' || !link.conn || !link.conn.open) { renderScan(); return; }
    var c = link.conn;
    Object.keys(state.results).forEach(function (k) {
      var r = state.results[k]; if (r.sent) return;
      try { c.send({ t: 'result', res: r }); } catch (e) { return; }
      var push = function (u) { if (u && c.open) { try { c.send({ t: 'img', stt: r.stt, url: u }); } catch (e) {} } };
      if (imgs[k]) push(imgs[k]); else idbGet(String(k)).then(push);
    });
  }
  function renderPair() {
    var card = $('pairCard'); if (!card) return;
    card.hidden = !CAN_PAIR && !state.remote;
    if (card.hidden) return;
    var host = !!(state.pair && state.pair.on), rm = !!state.remote;
    $('pairIdle').hidden = $('pairNote').hidden = host || rm; $('pairHost').hidden = !host || rm; $('pairRemote').hidden = !rm;
    $('btnPairHost').disabled = false;
    var need = []; if (!state.cls) need.push('sổ điểm'); if (state.col === null) need.push('cột điểm'); if (!state.key) need.push('đáp án');
    if ($('pairNeed')) { $('pairNeed').hidden = !need.length || host || rm; $('pairNeed').textContent = 'Muốn hiện mã ghép, máy này cần nạp trước: ' + need.join(', ') + ' (các bước ở đầu thẻ Thiết lập).'; }
    if (host && !rm) {
      var code = state.pair.code, img = $('pairQr');
      if (img.getAttribute('data-code') !== code) { var q = window.qrcode(0, 'M'); q.addData(location.origin + location.pathname + '#ghep=' + code); q.make(); img.src = q.createDataURL(6, 0); img.setAttribute('data-code', code); }
      $('pairCode').textContent = 'Mã ghép: ' + code.slice(0, 5) + ' ' + code.slice(5);
      var n = pair.conns.length;
      $('pairStatus').textContent = pair.status === 'opening' ? 'Đang mở kết nối…'
        : pair.status === 'error' ? 'Không mở được kết nối ghép' + (pair.err ? ' (' + pair.err + ')' : '') + '. Kiểm tra mạng, bấm Dừng ghép rồi thử lại.'
        : n ? 'Đã ghép ' + n + ' máy chụp. Bài chấm xong tự hiện ở thẻ Bảng điểm.' : 'Sẵn sàng. Chưa có máy nào ghép.';
    }
    if (rm) {
      var r = state.remote;
      $('linkInfo').textContent = state.cls ? 'Đang ghép với máy tính: ' + (r.lop ? 'lớp ' + r.lop + ' · ' : '') + 'cột ' + r.col + ' · ' + state.cls.students.length + ' học sinh' + (r.ai ? ' · tự nhận tên: bật' : '') : 'Đang ghép với máy tính bằng mã ' + r.code;
      var st = { on: ['good', 'Đã kết nối'], connecting: ['idle', 'Đang kết nối…'], waiting: ['warn', 'Chờ máy tính bấm Cho phép'], lost: ['warn', 'Mất kết nối, đang nối lại…'] }[link.status] || ['idle', 'Chưa kết nối'];
      $('linkPill').className = 'pill ' + st[0]; $('linkPill').textContent = st[1];
    }
  }

  /* ---------- khung chung ---------- */
  function setTab(t) {
    state.tab = t;
    ['setup', 'scan', 'table'].forEach(function (n) { $('tab-' + n).hidden = n !== t; $('t-' + n).setAttribute('aria-selected', String(n === t)); });
    $('main').scrollTop = 0; persist();
    if (t !== 'scan') checkUpdate();
  }
  function renderAll() {
    var col = colOf();
    $('ctx').textContent = state.cls ? [(state.cls.lop ? 'Lớp ' + state.cls.lop : 'Đã nạp lớp'), col ? col.label : null, doneCount() + '/' + state.cls.students.length].filter(Boolean).join(' · ') : state.remote ? 'Đang ghép với máy tính' : 'Chưa nạp lớp';
    renderSetup(); renderScan(); renderTable(); pairSync();
  }
  function boot(data) {
    var saved = null;
    if (data && data.v === 1) saved = data;
    else { try { saved = JSON.parse(localStorage.getItem(LS) || 'null'); } catch (e) {} }
    state = (saved && saved.v === 1) ? saved : fresh();
    if (!state.pts) state.pts = fresh().pts; if (!state.results) state.results = {};
    renderAll(); setTab(state.tab || 'setup');
    idbOpen();
    if ($('verNote')) $('verNote').textContent = VER ? 'Phiên bản app: ' + VER : '';
    if (aiConf()) setTimeout(function () { aiWarm(); }, 800);
    setTimeout(checkUpdate, 1500);
    document.addEventListener('visibilitychange', function () { if (!document.hidden) { checkUpdate(); if (aiConf()) aiWarm(); } });
    if (CAN_PAIR) {
      var m = /^#ghep=([A-Za-z0-9]{8,16})$/.exec(location.hash || '');
      if (m) { try { history.replaceState(null, '', location.pathname + location.search); } catch (e) {} linkJoin(m[1]); }
      else if (state.remote) linkOpen();
      else if (state.pair && state.pair.on && ready()) pairOpen(0);
    }
  }

  $('fCls').addEventListener('change', function (e) { if (e.target.files[0]) onClassFile(e.target.files[0]); e.target.value = ''; });
  $('fKey').addEventListener('change', function (e) { if (e.target.files[0]) onKeyFile(e.target.files[0]); e.target.value = ''; });
  ['pt1', 'pt2', 'pt3', 'pt2mode'].forEach(function (id) { $(id).addEventListener('change', onPoints); });
  $('btnStart').addEventListener('click', function () { setTab('scan'); });
  ['setup', 'scan', 'table'].forEach(function (n) { $('t-' + n).addEventListener('click', function () { setTab(n); }); });
  $('btnCam').addEventListener('click', function () { $('fCam').click(); });
  $('btnPick').addEventListener('click', function () { $('fPick').click(); });
  $('btnTips').addEventListener('click', function () { $('tips').hidden = !$('tips').hidden; });
  $('fCam').addEventListener('change', function (e) { handleFiles(Array.prototype.slice.call(e.target.files), false); e.target.value = ''; });
  $('fPick').addEventListener('change', function (e) { handleFiles(Array.prototype.slice.call(e.target.files), true); e.target.value = ''; });
  $('rvStu').addEventListener('change', function (e) { cur.res.stt = e.target.value === '' ? null : parseInt(e.target.value, 10); if (cur.res.who) cur.res.who.by = 'tay'; updateReview(); });
  $('rvCode').addEventListener('change', function (e) { cur.res.made = e.target.value; updateReview(); });
  $('rvTl').addEventListener('input', function (e) { var v = num(e.target.value); cur.res.tl = e.target.value.trim() === '' ? null : (v === null || v < 0 ? cur.res.tl : v); updateReview(); });
  $('rvSaveNext').addEventListener('click', function () { saveReview(true); });
  $('rvSave').addEventListener('click', function () { saveReview(false); });
  $('rvDrop').addEventListener('click', dropReview);
  $('rvClose').addEventListener('click', closeReview);
  $('rvShot').addEventListener('click', function () { if (!cur || !cur.url) return; drawShot($('zoomCv'), cur.url, cur.res).then(function () { $('zoom').hidden = false; }); });
  $('zoomClose').addEventListener('click', function () { $('zoom').hidden = true; });
  $('btnSave').addEventListener('click', saveGradebook);
  $('btnDetail').addEventListener('click', saveDetail);
  $('btnCopy').addEventListener('click', copyScores);
  $('btnReset').addEventListener('click', resetResults);
  if ($('aiCard')) {
    $('btnAiSave').addEventListener('click', aiSave);
    $('btnAiOff').addEventListener('click', function () { state.ai = null; $('aiKey').value = ''; persist(); renderAll(); toast('Đã tắt tự nhận tên và xoá khoá khỏi máy này.'); });
  }
  if ($('pairCard')) {
    $('btnPairHost').addEventListener('click', pairStart);
    $('btnPairStop').addEventListener('click', pairStop);
    $('btnPairJoin').addEventListener('click', function () { $('pairJoinBox').hidden = $('btnPairGo').hidden = false; $('pairCodeIn').focus(); });
    $('btnPairGo').addEventListener('click', function () { linkJoin($('pairCodeIn').value); });
    $('btnLinkStop').addEventListener('click', linkStop);
  }

  // Tự lấy bản mới: hỏi máy chủ bản index.html hiện hành (không dùng bản lưu tạm). Khác bản đang chạy thì tải lại trang,
  // nhưng chỉ khi vừa mở app hoặc đang không ở thẻ Chấm bài, để không làm mất phiếu đang chụp dở.
  var updAt = 0, updSeen = '', updTold = false;
  function checkUpdate() {
    if (window.claude || !VER || location.protocol !== 'https:') return;
    if (updSeen) return applyUpdate();
    if (Date.now() - updAt < 120000) return;
    updAt = Date.now();
    fetch(location.pathname, { cache: 'no-cache' }).then(function (r) { return r.ok ? r.text() : ''; }).then(function (t) {
      var m = /app\.js\?v=([0-9a-f]+)/.exec(t || ''), v = m && m[1];
      if (v && v !== VER) { updSeen = v; applyUpdate(); }
    }).catch(function () {});
  }
  function applyUpdate() {
    var tried = ''; try { tried = sessionStorage.getItem('ctn.upd') || ''; } catch (e) {}
    if (tried === updSeen) return;                   // đã tải lại một lần cho bản này, không lặp
    var justOpened = Date.now() - bootAt < 6000;
    if (busy || cur || queue.length || (state.tab === 'scan' && !justOpened)) { if (!updTold) { updTold = true; toast('App có bản mới. Tải lại trang để dùng bản mới.', 5000); } return; }
    try { sessionStorage.setItem('ctn.upd', updSeen); } catch (e) {}
    location.reload();
  }

  // chạy độc lập qua https: đăng ký bộ nhớ đệm để mở được app khi mất mạng
  if (!window.claude && location.protocol === 'https:' && 'serviceWorker' in navigator) { try { navigator.serviceWorker.register('sw.js').catch(function () {}); } catch (e) {} }

  // giữ nguyên trạng thái khi trang được tải lại do có bản mới
  var hot = window.claude && window.claude.hot;
  if (hot && hot.snapshot) hot.snapshot(function () { return state; });
  if (hot && hot.ready) hot.ready(boot); else boot((hot && hot.data) || {});
})();
