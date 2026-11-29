(function () {
  var cfg = window.RISE_CONFIG || {};
  var $ = function (id) { return document.getElementById(id); };
  function show(id, on) { $(id).hidden = !on; }

  if (!cfg.url || !cfg.anonKey) { show('setup', true); return; }
  var sb = window.supabase.createClient(cfg.url, cfg.anonKey, {
    auth: { persistSession: true, autoRefreshToken: true }
  });

  var STATUSES = ['All', 'Paid', 'Partial', 'Pending', 'Overdue'];
  var rowsData = [], filter = 'All', payingFee = null;
  var selected = new Set();           // fee_ids ticked for bulk reminders
  var waQueue = [], waIndex = 0, waSent = {};
  var COUNTRY_CODE = cfg.countryCode || '91';
  var DEFAULT_MSG = cfg.reminderTemplate ||
    'Dear {parent}, this is a gentle reminder from Rise Academy. The fee balance of {balance} for {name} ({course}) is due on {due_date}. Kindly pay at the earliest. Thank you.';

  function inr(n) { return '₹' + Number(n).toLocaleString('en-IN'); }
  function today() { var d = new Date(); return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10); }
  function el(tag, text, cls) { var e = document.createElement(tag); if (text !== undefined && text !== null) e.textContent = text; if (cls) e.className = cls; return e; }
  function setMsg(id, text, kind) { var m = $(id); m.textContent = text || ''; m.className = 'msg' + (kind ? ' ' + kind : ''); }
  function friendly(err) { return (err && err.message) ? err.message : 'Something went wrong. Please try again.'; }

  // ---------- Session / access ----------
  async function start() {
    var res = await sb.auth.getSession();
    if (res.data.session) { await enter(res.data.session.user); } else { show('login', true); show('app', false); }
  }

  async function enter(user) {
    // Being logged in is not enough: the user must be on the admins list.
    var r = await sb.from('admins').select('user_id').eq('user_id', user.id).maybeSingle();
    if (r.error || !r.data) {
      await sb.auth.signOut();
      show('app', false); show('login', true);
      setMsg('loginMsg', 'This account is not authorised for admin access.', 'err');
      return;
    }
    $('whoEmail').textContent = user.email || '';
    show('login', false); show('app', true);
    await loadData();
  }

  $('loginForm').addEventListener('submit', async function (e) {
    e.preventDefault();
    var btn = $('loginBtn'); btn.disabled = true; setMsg('loginMsg', 'Signing in…');
    var r = await sb.auth.signInWithPassword({ email: $('email').value.trim(), password: $('password').value });
    btn.disabled = false;
    if (r.error) { setMsg('loginMsg', 'Sign-in failed. Check your email and password.', 'err'); return; }
    $('password').value = ''; setMsg('loginMsg', '');
    await enter(r.data.user);
  });

  $('logoutBtn').addEventListener('click', async function () {
    await sb.auth.signOut();
    rowsData = []; $('rows').textContent = '';
    show('app', false); show('login', true);
  });

  // ---------- Data ----------
  async function loadData() {
    setMsg('appMsg', 'Loading…');
    // Supabase returns at most 1000 rows per request, so fetch in pages.
    var all = [], PAGE = 1000, from = 0;
    while (true) {
      var r = await sb.from('fee_status').select('*').order('student_code').range(from, from + PAGE - 1);
      if (r.error) { setMsg('appMsg', 'Could not load records: ' + friendly(r.error), 'err'); return; }
      all = all.concat(r.data || []);
      if (!r.data || r.data.length < PAGE) break;
      from += PAGE;
      setMsg('appMsg', 'Loading… ' + all.length + ' records');
    }
    setMsg('appMsg', '');
    rowsData = all;
    render();
  }

  function render() {
    var term = $('q').value.trim().toLowerCase();
    var list = rowsData.filter(function (s) {
      var hay = [s.student_code, s.name, s.course, s.phone].join(' ').toLowerCase();
      return (!term || hay.indexOf(term) > -1) && (filter === 'All' || s.fee_status === filter);
    });
    var tb = $('rows'); tb.textContent = '';
    var MAX_ROWS = 300;               // keep the page fast with very large data
    var shown = list.slice(0, MAX_ROWS);
    setMsg('appMsg', list.length > MAX_ROWS ? 'Showing first ' + MAX_ROWS + ' of ' + list.length + ' matches. Use search/filters; "select all" still covers all ' + list.length + '.' : '');
    shown.forEach(function (s) {
      var tr = document.createElement('tr');
      var tdC = document.createElement('td');
      if (canRemind(s)) {
        var cb = document.createElement('input'); cb.type = 'checkbox';
        cb.setAttribute('aria-label', 'Select ' + s.name);
        cb.checked = selected.has(s.fee_id);
        cb.addEventListener('change', function () {
          if (cb.checked) selected.add(s.fee_id); else selected.delete(s.fee_id);
          updateBulkBtn();
        });
        tdC.appendChild(cb);
      }
      tr.appendChild(tdC);
      tr.appendChild(el('td', s.student_code));
      tr.appendChild(el('td', s.name));
      tr.appendChild(el('td', s.course));
      tr.appendChild(el('td', s.phone));
      tr.appendChild(el('td', inr(s.course_fee), 'num'));
      tr.appendChild(el('td', inr(s.paid), 'num'));
      tr.appendChild(el('td', inr(s.balance), 'num'));
      tr.appendChild(el('td', s.due_date));
      var tdS = document.createElement('td'); tdS.appendChild(el('span', s.fee_status, 'badge ' + s.fee_status)); tr.appendChild(tdS);
      var tdA = document.createElement('td');
      if (Number(s.balance) > 0) {
        var b = el('button', 'Add payment', 'btn sm'); b.type = 'button';
        b.addEventListener('click', function () { openPay(s); });
        tdA.appendChild(b);
        if (canRemind(s)) {
          var w = el('button', 'Remind', 'btn sm ghost'); w.type = 'button'; w.style.marginLeft = '.4rem';
          w.addEventListener('click', function () { openWa([s]); });
          tdA.appendChild(w);
        }
      }
      tr.appendChild(tdA);
      tb.appendChild(tr);
    });
    $('empty').hidden = list.length > 0;
    updateBulkBtn();

    var total = 0, paid = 0, over = 0;
    rowsData.forEach(function (s) { total += Number(s.course_fee); paid += Number(s.paid); if (s.fee_status === 'Overdue') over++; });
    $('sTotal').textContent = inr(total); $('sPaid').textContent = inr(paid);
    $('sBal').textContent = inr(total - paid); $('sOver').textContent = over;
  }

  var chips = $('chips');
  STATUSES.forEach(function (name) {
    var b = el('button', name, 'chip'); b.type = 'button';
    b.setAttribute('aria-pressed', String(name === filter));
    b.addEventListener('click', function () {
      filter = name;
      Array.prototype.forEach.call(chips.children, function (c) { c.setAttribute('aria-pressed', String(c.textContent === filter)); });
      render();
    });
    chips.appendChild(b);
  });
  $('q').addEventListener('input', render);

  // ---------- Dialog helpers ----------
  document.querySelectorAll('[data-close]').forEach(function (b) {
    b.addEventListener('click', function () { $(b.dataset.close).close(); });
  });

  // ---------- Add payment ----------
  function openPay(s) {
    payingFee = s;
    $('payTitle').textContent = 'Add payment – ' + s.name + ' (due ' + inr(s.balance) + ')';
    $('amt').value = ''; $('amt').max = s.balance; $('pdate').value = today(); $('pmethod').value = 'Cash';
    setMsg('payErr', ''); $('payDlg').showModal(); $('amt').focus();
  }
  $('payForm').addEventListener('submit', async function (e) {
    e.preventDefault();
    var amount = Number($('amt').value);
    if (!(amount > 0)) { setMsg('payErr', 'Enter an amount above 0.', 'err'); return; }
    if (amount > Number(payingFee.balance)) { setMsg('payErr', 'Amount is more than the balance (' + inr(payingFee.balance) + ').', 'err'); return; }
    var btn = $('paySave'); btn.disabled = true;
    var r = await sb.from('payments').insert({ fee_id: payingFee.fee_id, amount: amount, paid_on: $('pdate').value, method: $('pmethod').value });
    btn.disabled = false;
    if (r.error) { setMsg('payErr', friendly(r.error), 'err'); return; }
    $('payDlg').close(); await loadData();
  });

  // ---------- WhatsApp reminders ----------
  function waNumber(phone) {
    var d = String(phone || '').replace(/\D/g, '');
    if (d.length === 10) d = COUNTRY_CODE + d;             // local number -> add country code
    else if (d.length === 11 && d.charAt(0) === '0') d = COUNTRY_CODE + d.slice(1);
    return d.length >= 11 && d.length <= 15 ? d : '';
  }
  function canRemind(s) { return Number(s.balance) > 0 && !!waNumber(s.phone); }
  function fillTemplate(t, s) {
    var parent = (s.parent_name && s.parent_name.toLowerCase() !== 'self') ? s.parent_name : s.name;
    var map = { name: s.name, parent: parent, course: s.course || 'your course',
                balance: inr(s.balance), due_date: s.due_date };
    return t.replace(/\{(\w+)\}/g, function (m, k) { return map.hasOwnProperty(k) ? map[k] : m; });
  }
  function updateBulkBtn() {
    var n = rowsData.filter(function (s) { return selected.has(s.fee_id) && canRemind(s); }).length;
    var b = $('bulkRemindBtn'); b.textContent = 'WhatsApp reminders (' + n + ')'; b.disabled = n === 0;
    var elig = rowsData.filter(function (s) { return canRemind(s) && visible(s); });
    $('selAll').checked = elig.length > 0 && elig.every(function (s) { return selected.has(s.fee_id); });
  }
  function visible(s) {
    var term = $('q').value.trim().toLowerCase();
    var hay = [s.student_code, s.name, s.course, s.phone].join(' ').toLowerCase();
    return (!term || hay.indexOf(term) > -1) && (filter === 'All' || s.fee_status === filter);
  }
  $('selAll').addEventListener('change', function () {
    var on = $('selAll').checked;
    rowsData.forEach(function (s) {
      if (canRemind(s) && visible(s)) { if (on) selected.add(s.fee_id); else selected.delete(s.fee_id); }
    });
    render();
  });
  $('bulkRemindBtn').addEventListener('click', function () {
    openWa(rowsData.filter(function (s) { return selected.has(s.fee_id) && canRemind(s); }));
  });

  function openWa(list) {
    waQueue = list; waIndex = 0; waSent = {};
    $('waTitle').textContent = list.length === 1 ? 'WhatsApp reminder – ' + list[0].name
                                                  : 'WhatsApp reminders – ' + list.length + ' students';
    $('waMsg').value = DEFAULT_MSG;
    drawWaList(); $('waDlg').showModal();
  }
  function sendOne(i) {
    var s = waQueue[i];
    var url = 'https://wa.me/' + waNumber(s.phone) + '?text=' + encodeURIComponent(fillTemplate($('waMsg').value, s));
    window.open(url, '_blank', 'noopener');
    waSent[s.fee_id] = true; waIndex = i + 1;
    drawWaList();
  }
  function drawWaList() {
    var box = $('waList'); box.textContent = '';
    var drawn = 0;
    waQueue.forEach(function (s, i) {
      if (!waSent[s.fee_id] && drawn >= 50) return;       // only list the next 50 pending
      if (waSent[s.fee_id] && waQueue.length > 50) return; // hide finished ones in big batches
      drawn++;
      var row = document.createElement('div');
      row.appendChild(el('span', s.name + ' · ' + s.phone + ' · ' + inr(s.balance)));
      if (waSent[s.fee_id]) row.appendChild(el('span', 'Opened ✓', 'done'));
      else {
        var b = el('button', 'Send', 'btn sm'); b.type = 'button';
        b.addEventListener('click', function () { sendOne(i); });
        row.appendChild(b);
      }
      box.appendChild(row);
    });
    var left = waQueue.filter(function (s) { return !waSent[s.fee_id]; }).length;
    $('waNext').disabled = left === 0;
    $('waNext').textContent = left === waQueue.length ? 'Send next' : 'Send next (' + left + ' left)';
    $('waNext').hidden = waQueue.length === 1;
    setMsg('waInfo', left === 0 ? 'All reminders opened. Press Send inside each WhatsApp chat to deliver.'
                               : 'Each click opens WhatsApp with the message ready – press Send there.');
  }
  $('waNext').addEventListener('click', function () {
    for (var i = 0; i < waQueue.length; i++) if (!waSent[waQueue[i].fee_id]) { sendOne(i); return; }
  });

  // ---------- Add student ----------
  $('addStudentBtn').addEventListener('click', function () {
    $('stuForm').reset(); setMsg('stuErr', '');
    var d = new Date(); d.setDate(d.getDate() + 30);
    $('sDue').value = new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
    $('stuDlg').showModal(); $('sName').focus();
  });
  $('stuForm').addEventListener('submit', async function (e) {
    e.preventDefault();
    var btn = $('stuSave'); btn.disabled = true;
    var r = await sb.rpc('add_student', {
      p_name: $('sName').value, p_course: $('sCourse').value, p_parent: $('sParent').value,
      p_phone: $('sPhone').value.trim(), p_fee: Number($('sFee').value), p_due: $('sDue').value
    });
    btn.disabled = false;
    if (r.error) { setMsg('stuErr', friendly(r.error), 'err'); return; }
    $('stuDlg').close(); await loadData();
  });

  // Sign out automatically if the session ends elsewhere
  sb.auth.onAuthStateChange(function (event) {
    if (event === 'SIGNED_OUT') { show('app', false); show('login', true); }
  });

  start();
})();
