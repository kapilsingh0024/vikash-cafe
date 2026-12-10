'use strict';
window.ADMIN_BASE = (location.pathname.match(/^\/admin\/[A-Za-z0-9_-]{32,128}/)?.[0] || '');
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const inr = n => '₹' + Math.round(n || 0).toLocaleString('en-IN');
let ME = null, tab = 'dash', timer, editId = null, rowMap = new Map(), tm, audioCtx=null, knownKitchenOrders=null, reportDay='';
const C = { q: '', page: 1, sort: 'recent', pages: 1 };

async function api(p, o = {}) {
  const r = await fetch('/api/' + p, { method: o.method || 'GET', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'zaika' }, body: o.body ? JSON.stringify(o.body) : undefined });
  let d = {}; try { d = await r.json(); } catch {}
  if (r.status === 401 && p !== 'login') { showLogin(); throw new Error('auth'); }
  if (!r.ok) throw new Error(d.error || 'Error');
  return d;
}
async function downloadInvoicePdf(inv, snap) {
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF({ unit:'pt', format:'a4' });
  const gst = snap.invoice_type === 'GST';
  let y = 54;
  doc.setFillColor(33, 27, 23); doc.rect(0, 0, 595, 92, 'F');
  doc.setTextColor(255,255,255); doc.setFont('helvetica','bold'); doc.setFontSize(22);
  doc.text(String(snap.restaurant_name || 'Restaurant'), 42, 48);
  doc.setFont('helvetica','normal'); doc.setFontSize(9);
  doc.text(String(snap.address || ''), 42, 66);
  doc.text([snap.phone, snap.email].filter(Boolean).join('  |  '), 42, 80);
  doc.setFont('helvetica','bold'); doc.setFontSize(11);
  doc.text(gst ? 'TAX INVOICE' : 'BILL / NON-GST', 553, 42, {align:'right'});
  doc.setFontSize(10); doc.text(String(inv.invoice_no), 553, 58, {align:'right'});
  y = 122; doc.setTextColor(47,39,32);
  doc.setFontSize(9); doc.text(`Order #${inv.order_id}  |  Table ${inv.table_id || '-'}`,42,y);
  doc.text(`Date: ${inv.created_at}`,553,y,{align:'right'});
  y += 24; doc.setFont('helvetica','bold'); doc.text(`Customer: ${inv.customer_name || 'Guest'}`,42,y);
  if(gst){ y+=18; doc.setFont('helvetica','normal'); doc.text(`GSTIN: ${inv.gstin || snap.gstin || ''}  |  State: ${snap.state || ''}`,42,y); }
  y += 32;
  doc.setFillColor(247,241,235); doc.rect(42,y-18,511,26,'F');
  doc.setFont('helvetica','bold'); doc.text('Item',50,y); doc.text('Qty',355,y); doc.text('Rate',420,y); doc.text('Amount',553,y,{align:'right'});
  y += 18; doc.setFont('helvetica','normal');
  for(const item of inv.items){
    if(y>720){ doc.addPage(); y=54; }
    doc.text(String(item.name).slice(0,42),50,y);
    doc.text(String(item.qty),355,y); doc.text(`Rs ${Number(item.price).toFixed(2)}`,420,y); doc.text(`Rs ${Number(item.price*item.qty).toFixed(2)}`,553,y,{align:'right'});
    y+=24;
  }
  y=Math.max(y,620);
  const discount=Number(snap.loyalty_discount||snap.discount||0);
  doc.setDrawColor(225,218,209); doc.line(350,y-8,553,y-8);
  doc.text('Subtotal',350,y+12); doc.text(`Rs ${Number(inv.subtotal).toFixed(2)}`,553,y+12,{align:'right'});
  let yy=y+36;
  if(discount>0){ doc.text('Discount',350,yy); doc.text(`-Rs ${discount.toFixed(2)}`,553,yy,{align:'right'}); yy+=24; }
  if(gst){ doc.text('CGST',350,yy); doc.text(`Rs ${Number(inv.cgst).toFixed(2)}`,553,yy,{align:'right'}); yy+=24; doc.text('SGST',350,yy); doc.text(`Rs ${Number(inv.sgst).toFixed(2)}`,553,yy,{align:'right'}); yy+=24; }
  doc.setFillColor(33,27,23); doc.rect(350,yy-12,203,34,'F'); doc.setTextColor(255,255,255); doc.setFont('helvetica','bold'); doc.text('GRAND TOTAL',360,yy+10); doc.text(`Rs ${Number(inv.total).toFixed(2)}`,543,yy+10,{align:'right'});
  doc.setTextColor(112,102,91); doc.setFont('helvetica','normal'); doc.setFontSize(9);
  doc.text(String(snap.invoice_footer||'Thank you for dining with us!'),297,785,{align:'center'});
  doc.save(`${String(inv.invoice_no).replace(/[^a-z0-9_-]/gi,'-')}.pdf`);
}
function showLogin() { clearInterval(timer); ME = null; if (!$('#login')) { location.replace(window.ADMIN_BASE || '/'); return; } if ($('#app')) $('#app').hidden = true; $('#login').hidden = false; $('#lp').value = ''; }
async function boot() { try { ME = await api('me'); start(); } catch { showLogin(); } }
async function start() {
  const page = await fetch((window.ADMIN_BASE || '') + '/dashboard', { credentials:'same-origin', cache:'no-store' });
  if (!page.ok) { showLogin(); return; }
  const parsed = new DOMParser().parseFromString(await page.text(), 'text/html');
  document.head.innerHTML = parsed.head.innerHTML; document.body.innerHTML = parsed.body.innerHTML;
  if (window.jspdf) { /* PDF library was loaded by the login shell */ }
  const invoiceDialog=$('#invoicedlg');
  invoiceDialog?.addEventListener('cancel',()=>invoiceDialog.close());
  invoiceDialog?.addEventListener('click',e=>{if(e.target===invoiceDialog)invoiceDialog.close();});
  $('#app').hidden = false; $('#who').textContent = ME.username + ' (' + ME.role + ')';
  document.body.dataset.theme = ME.staff_theme || 'amber';
  if (ME.staff_background_image) {
    const overlay = Math.max(0, Math.min(1, (100 - (ME.staff_background_visibility ?? 70)) / 100));
    document.body.style.backgroundImage = `linear-gradient(rgba(23,18,15,${overlay}), rgba(23,18,15,${overlay})), url('${ME.staff_background_image.replace(/['\\]/g,'')}')`;
    document.body.style.backgroundSize = 'cover';
    document.body.style.backgroundAttachment = 'fixed';
    document.body.style.backgroundPosition = 'center';
  } else {
    document.body.style.backgroundImage = '';
    document.body.style.backgroundSize = '';
    document.body.style.backgroundAttachment = '';
    document.body.style.backgroundPosition = '';
  }
  const tabs = [];
  if (['owner','manager'].includes(ME.role)) tabs.push(['dash','Dashboard'],['reports','Reports'],['cust','Customers'],...(ME.inventory_enabled? [['inventory','Inventory']] : []),['billing','Invoices']);
  if (['owner','manager','waiter'].includes(ME.role)) tabs.push(['floor','Floor']);
  if (ME.kitchen_enabled && ['owner','manager','kitchen'].includes(ME.role)) tabs.push(['kitchen','Kitchen']);
  if (['owner','manager'].includes(ME.role)) tabs.push(['menu','Menu']);
  if (ME.role === 'owner') tabs.push(['admin','Admin'],['settings','Settings']);
  $('#nav').innerHTML = tabs.map(([k, l]) => `<button data-act="go" data-k="${k}">${l}</button>`).join(''); go(tab);
}
function go(k) { tab = k; document.querySelectorAll('#nav button').forEach(b => b.classList.toggle('on', b.dataset.k === k)); clearInterval(timer); $('#main').innerHTML = ''; render();
  if (['dash', 'floor', 'kitchen'].includes(k)) timer = setInterval(render, 4000); }const views = {
  async dash() { const s = await api('stats');
    return `<div class="grid">${[['Customers', s.customers.toLocaleString('en-IN')], ["Today's sales", inr(s.today_sales)], ["Today's orders", s.today_orders], ['Open tables', s.open_tables], ['Avg rating', s.avg_rating ?? '–']]
      .map(([l, v]) => `<div class="card"><div class="mut">${l}</div><div class="big">${esc(v)}</div></div>`).join('')}</div>
      <h3>Most sold items · last 30 days</h3><div class="card"><table><tr><th>Item</th><th>Qty sold</th><th>Orders</th></tr>${(s.best_sellers||[]).map(x=>`<tr><td>${esc(x.name)}</td><td>${x.quantity}</td><td>${x.order_count}</td></tr>`).join('')||'<tr><td colspan=3>No paid sales yet</td></tr>'}</table></div><h3>Top customers</h3><div class="card"><table>${s.top_customers.map(c => `<tr><td>${esc(c.name)}</td><td class="mut">${esc(c.phone)}</td><td>${inr(c.total_spent)}</td></tr>`).join('')}</table></div>`; },
  async cust() {
    if (!$('#cq')) { $('#main').innerHTML = `<div class="bar"><input id="cq" placeholder="Search name, phone or email" maxlength="60" value="${esc(C.q)}">
      <select id="cs">${[['recent', 'Newest'], ['name', 'Name'], ['spent', 'Top spenders'], ['visits', 'Most visits']].map(([v, l]) => `<option value="${v}" ${C.sort === v ? 'selected' : ''}>${l}</option>`).join('')}</select>
      <button class="btn pri" data-act="openC">+ Add</button>${ME.role === 'owner' ? `<label class="btn">Import CSV<input type="file" id="imp" accept=".csv" hidden></label><button class="btn" data-act="exportC">Export CSV</button><button class="btn bad" data-act="resetCustomers">Reset all customer data</button>` : ''}</div>
      <div class="card scroll" id="cbody"></div><div class="bar" id="cpager"></div>`;
      $('#cq').addEventListener('input', e => { clearTimeout(tm); tm = setTimeout(() => { C.q = e.target.value; C.page = 1; render(); }, 300); });
      $('#cs').addEventListener('change', e => { C.sort = e.target.value; C.page = 1; render(); });
      $('#imp')?.addEventListener('change', async e => { const f = e.target.files[0]; if (!f) return; const r = await api('customers/import', { method: 'POST', body: { csv: await f.text() } }).catch(x => alert(x.message)); if (r) { alert(`Added ${r.added}, updated ${r.updated}, skipped ${r.skipped}`); render(); } e.target.value = ''; }); }
    const d = await api(`customers?q=${encodeURIComponent(C.q)}&page=${C.page}&sort=${C.sort}&limit=50`); C.pages = d.pages || 1; rowMap = new Map(d.rows.map(c => [String(c.id), c]));
    $('#cq').placeholder = `Search name, phone or email (${d.total.toLocaleString('en-IN')} found)`;
    $('#cbody').innerHTML = `<table><tr><th>Name</th><th>Phone</th><th>Email</th><th>Visits</th><th>Spent</th><th>Loyalty</th><th></th></tr>${d.rows.map(c => `<tr><td>${esc(c.name)}</td><td>${esc(c.phone)}</td><td class="mut">${esc(c.email)}</td><td>${c.visits}</td><td>${inr(c.total_spent)}</td><td><b>${c.loyalty_points||0}</b> pts</td>
      <td><button class="btn sm" data-act="openC" data-id="${c.id}">Edit</button> ${ME.role === 'owner' ? `<button class="btn sm bad" data-act="delC" data-id="${c.id}">Del</button>` : ''}</td></tr>`).join('') || '<tr><td>No customers found</td></tr>'}</table>`;
    $('#cpager').innerHTML = `<button class="btn" data-act="pg" data-d="-1" ${d.page <= 1 ? 'disabled' : ''}>‹ Prev</button><span class="mut">Page ${d.page} of ${C.pages}</span><button class="btn" data-act="pg" data-d="1" ${d.page >= C.pages ? 'disabled' : ''}>Next ›</button>`; return null; },
  async floor() { const [t, c, orders, popular, loyalty] = await Promise.all([api('tables'), api('calls'), api('orders'), api('bestsellers'), api('loyalty/redemptions')]);
    return `<h3>Most sold items</h3><div class="card">${popular.map(x=>`<span class="tag">${esc(x.name)} · ${x.quantity} sold</span> `).join('')||'No paid sales yet'}</div><div class="floor">${t.map(x => `<div class="table-entry"><button class="t ${x.calls ? 'help' : x.order_status ? 'eat' : ''}" data-act="bill" data-id="${x.id}" data-l="${esc(x.label)}"><b>${esc(x.label)}</b><small class="mut">${x.calls ? 'needs help' : esc(x.order_status || 'free')}</small><small>${x.open_total ? inr(x.open_total) : ''}</small></button>${x.history_count?`<button class="btn sm" data-act="clearHistory" data-id="${x.id}" data-l="${esc(x.label)}">Clear history (${x.history_count})</button>`:''}</div>`).join('')}</div>
      <h3>Reward points · today</h3><div class="grid"><div class="card"><div class="mut">Points redeemed</div><div class="big">${loyalty.daily.points||0}</div></div><div class="card"><div class="mut">Approved requests</div><div class="big">${loyalty.daily.requests||0}</div></div><div class="card"><div class="mut">Discount given</div><div class="big">${inr(loyalty.daily.discount||0)}</div></div></div><h3>Pending reward redemption requests</h3><p class="mut">Before approving, verify the customer's mobile number with them in person. Phone entry alone is not proof of ownership.</p><div class="card">${loyalty.pending.map(r=>`<div class="bar"><span><b>${esc(r.name)}</b> · ${esc(r.phone)}<small class="mut">${esc(r.table_label)} · Order #${r.order_id} · ${r.points} pts · ${inr(r.order_total)}</small></span><span class="grow"></span>${loyalty.can_approve?`<button class="btn pri sm" data-act="approveLoyalty" data-id="${r.id}">Approve</button><button class="btn bad sm" data-act="rejectLoyalty" data-id="${r.id}">Reject</button>`:'<span class="tag">Awaiting authorized staff</span>'}</div>`).join('')||'<p class="mut">No pending requests.</p>'}</div><h3>New orders</h3>${orders.filter(x=>x.status==='new').map(x=>`<div class="card"><div class="bar"><b>${esc(x.table_label)} · Order #${x.id}</b><small class="mut">15-min timer ends: ${x.timer_expires_at?new Date(x.timer_expires_at).toLocaleTimeString():'—'}</small><span class="grow"></span>${x.picked_at?`<span class="tag">Picked by ${esc(x.picked_by)}</span>`:`<button class="btn pri sm" data-act="pickOrder" data-id="${x.id}">Pick / Accept</button>`}</div><ul>${x.items.map(i=>`<li>${i.qty}× ${esc(i.name)}</li>`).join('')}</ul><b>${inr(x.total)}</b></div>`).join('')||'<p class="mut">No new orders</p>'}
      <h3>Requests</h3>${c.map(x => `<div class="card bar">${esc(t.find(z => z.id === x.table_id)?.label || ('Table ' + x.table_id))} – <b>${esc(x.kind.startsWith('pay:') ? 'wants to pay by ' + x.kind.slice(4) : x.kind)}</b><span class="grow"></span><button class="btn sm pri" data-act="doneCall" data-id="${x.id}">Done</button></div>`).join('') || '<p class="mut">No pending requests</p>'}
      <p class="mut">Tap a table to confirm payment of its open bill.</p>`; },
  async kitchen() { const [o,popular] = await Promise.all([api('orders'),api('bestsellers')]); const ids=o.map(x=>x.id); if(knownKitchenOrders===null) knownKitchenOrders=new Set(ids); else { if(ids.some(id=>!knownKitchenOrders.has(id))) beep(); knownKitchenOrders=new Set(ids); } const nx = { new: 'cooking', cooking: 'ready', ready: 'served', paid: 'served' };
    return `<h3>Most sold items</h3><div class="card">${popular.map(x=>`<span class="tag">${esc(x.name)} · ${x.quantity} sold</span> `).join('')||'No paid sales yet'}</div><div class="grid">${o.filter(x => x.status !== 'served').map(x => `<div class="card" data-kot="${x.id}"><b>${esc(x.table_label || ('Table ' + x.table_id))}</b> <span class="tag">${esc(x.status)}</span> <span class="mut">#${x.id}</span><ul>${x.items.map(i => `<li>${i.qty}× ${esc(i.name)}</li>`).join('')}</ul>
      <button class="btn sm" data-act="printKOT" data-id="${x.id}">Print KOT</button> ${['owner','manager','kitchen'].includes(ME.role) ? `<button class="btn pri sm" data-act="nextSt" data-id="${x.id}" data-s="${nx[x.status]}">Mark ${nx[x.status]}</button>` : ''} ${['owner','manager'].includes(ME.role) ? `<button class="btn sm bad" data-act="voidOrder" data-id="${x.id}">Void</button>` : ''}</div>`).join('') || '<p class="mut">No active orders</p>'}</div>`; },
  async menu() { const items = await api('menu'); rowMap = new Map(items.map(x => ['menu-' + x.id, x]));
    return `<div class="bar"><div><h3>Menu management</h3><span class="mut">Add dishes, change prices, or hide items that are out of stock.</span></div><span class="grow"></span><button class="btn pri" data-act="openM">+ Add menu item</button></div>
      <div class="card scroll"><table><tr><th>Item</th><th>Category</th><th>Price</th><th>Spice</th><th>Status</th><th>Actions</th></tr>${items.map(x => `<tr><td><b>${x.food_type==='nonveg'?'🔴':'🟢'} ${esc(x.name)}</b><div class="mut">${esc(x.allergens || '')} · GST ${esc(x.gst_rate ?? 5)}%</div></td><td>${esc(x.category)}</td><td>${inr(x.price)}</td><td>${'🌶'.repeat(x.spice || 0) || '–'}</td><td><span class="tag">${x.active ? 'Available' : 'Hidden / out of stock'}</span></td><td><button class="btn sm" data-act="openM" data-id="${x.id}">Edit</button> <button class="btn sm" data-act="toggleM" data-id="${x.id}">${x.active ? 'Hide' : 'Show'}</button> <button class="btn sm bad" data-act="delM" data-id="${x.id}">Delete</button></td></tr>`).join('') || '<tr><td colspan="6">No menu items yet. Add your first dish.</td></tr>'}</table></div>`; },
  async inventory() { const [items,low,menu]=await Promise.all([api('inventory'),api('inventory/low'),api('menu')]); rowMap=new Map(items.map(x=>['inv-'+x.id,x]));
    return `<h3>Inventory & ingredients</h3><div class="card"><div class="bar"><input id="in" placeholder="Ingredient name"><input id="iu" placeholder="Unit (kg, litre, pcs)" style="max-width:150px"><input id="iq" type="number" step="0.01" placeholder="Opening stock" style="max-width:140px"><input id="ir" type="number" step="0.01" placeholder="Reorder level" style="max-width:140px"><button class="btn pri" data-act="addInv">Add ingredient</button></div></div>
    ${low.length?`<div class="card"><b class="err">Low stock: ${low.map(x=>esc(x.name)).join(', ')}</b></div>`:''}<div class="card scroll"><table><tr><th>Ingredient</th><th>Stock</th><th>Reorder at</th><th>Unit</th><th>Adjustment</th></tr>${items.map(x=>`<tr><td>${esc(x.name)}</td><td>${x.quantity}</td><td>${x.reorder_level}</td><td>${esc(x.unit)}</td><td><button class="btn sm" data-act="stock" data-id="${x.id}">Adjust</button></td></tr>`).join('')}</table></div><h3>Recipe mapping</h3><div class="card"><div class="bar"><select id="rmenu">${menu.map(x=>`<option value="${x.id}">${esc(x.name)}</option>`).join('')}</select><select id="ring">${items.map(x=>`<option value="${x.id}">${esc(x.name)} (${esc(x.unit)})</option>`).join('')}</select><input id="rqty" type="number" step="0.001" min="0.001" placeholder="Qty per dish" style="max-width:150px"><button class="btn pri" data-act="saveRecipe">Save recipe line</button></div><p class="mut">Stock is deducted when kitchen moves an order to Cooking. Add every ingredient used by each dish.</p></div>`; },
  async billing() {
    const [invs,refs,pays,credits]=await Promise.all([api('invoices'),api('refunds'),api('payments'),api('credit-notes')]);
    return `<h3>Bills & invoices</h3><div class="card scroll"><table><tr><th>Invoice</th><th>Order</th><th>Total</th><th>Date</th><th></th></tr>${invs.map(x=>`<tr><td>${esc(x.invoice_no)}</td><td>#${x.order_id}</td><td>${inr(x.total)}</td><td>${esc(x.created_at)}</td><td><button class="btn sm" data-act="invoice" data-id="${x.order_id}">View</button></td></tr>`).join('')||'<tr><td colspan="5">No bills yet. Completed customer payments appear here.</td></tr>'}</table></div>
    <h3>Payments / request refund</h3><div class="card scroll"><table><tr><th>Payment</th><th>Order</th><th>Method</th><th>Amount</th><th></th></tr>${pays.map(x=>`<tr><td>#${x.id}</td><td>#${x.order_id}</td><td>${esc(x.method)}</td><td>${inr(x.amount)}</td><td><button class="btn sm" data-act="requestRefund" data-id="${x.id}">Request refund</button></td></tr>`).join('')}</table></div>
    <h3>Refund requests</h3><div class="card scroll"><table><tr><th>Order</th><th>Method</th><th>Amount</th><th>Reason</th><th>Status</th><th></th></tr>${refs.map(x=>`<tr><td>#${x.order_id}</td><td>${esc(x.method)}</td><td>${inr(x.amount)}</td><td>${esc(x.reason)}</td><td>${esc(x.status)}</td><td>${ME.role==='owner'&&['requested','processing'].includes(x.status)?`<button class="btn sm" data-act="refund" data-id="${x.id}" data-status="processed">${x.status==='processing'?'Retry / reconcile':'Process'}</button> ${x.status==='requested'?`<button class="btn sm bad" data-act="refund" data-id="${x.id}" data-status="rejected">Reject</button>`:''}`:''}</td></tr>`).join('')||'<tr><td colspan="6">No refund requests</td></tr>'}</table></div>
    <p class="mut">Retrying a processing UPI refund uses the same Razorpay idempotency key and cannot create a duplicate refund.</p>
    <h3>Credit notes</h3><div class="card scroll"><table><tr><th>Credit note</th><th>Amount</th><th>CGST</th><th>SGST</th><th>Date</th></tr>${credits.map(x=>`<tr><td>${esc(x.credit_note_no)}</td><td>${inr(x.amount)}</td><td>${inr(x.cgst)}</td><td>${inr(x.sgst)}</td><td>${esc(x.created_at)}</td></tr>`).join('')||'<tr><td colspan="5">No credit notes</td></tr>'}</table></div>`;
  },  async reports() { const [r,e,l]=await Promise.all([api('reports/daily'+(reportDay?'?date='+encodeURIComponent(reportDay):'')),api('expenses'),api('loyalty')]); rowMap=new Map();
    return `<div class="bar"><div><h3>Business performance</h3><p class="mut">Daily sales, recorded expenses and estimated operating result (based on entered stock costs)</p></div><span class="grow"></span><input id="reportDate" type="date" value="${esc(r.date)}" style="max-width:170px"><button class="btn" data-act="loadReport">Refresh</button></div>
    <div class="grid">${[['Gross sales',inr(r.sales)],['Refunds',inr(r.refunds)],['Expenses',inr(r.expenses)],['Ingredient cost',inr(r.cogs)],['Estimated profit',inr(r.estimated_profit)],['Net sales',inr(r.net_sales)],['Orders',r.orders]].map(([k,v])=>`<div class="card"><div class="mut">${k}</div><div class="big">${esc(v)}</div></div>`).join('')}</div>
    <h3>Record business expense</h3><div class="card"><div class="bar"><input id="excat" placeholder="Category (rent, utilities, supplies)" maxlength="40"><input id="exdesc" placeholder="Description" maxlength="160"><input id="examount" type="number" min="0.01" step="0.01" placeholder="Amount ₹" style="max-width:150px"><input id="exdate" type="date" value="${esc(r.date)}" style="max-width:170px"><button class="btn pri" data-act="addExpense">Add expense</button></div></div>
    <h3>Recent expenses</h3><div class="card scroll"><table><tr><th>Date</th><th>Category</th><th>Description</th><th>Amount</th></tr>${e.slice(0,50).map(x=>`<tr><td>${esc(x.expense_date)}</td><td>${esc(x.category)}</td><td>${esc(x.description)}</td><td>${inr(x.amount)}</td></tr>`).join('')||'<tr><td colspan="4">No expenses recorded</td></tr>'}</table></div>
    <h3>Loyalty members</h3><p class="mut">Customers earn 1 point per ₹100 of confirmed paid bills. Points are tracked in the customer profile.</p><div class="card scroll"><table><tr><th>Customer</th><th>Phone</th><th>Visits</th><th>Spend</th><th>Points</th></tr>${l.map(x=>`<tr><td>${esc(x.name)}</td><td>${esc(x.phone||'—')}</td><td>${x.visits}</td><td>${inr(x.total_spent)}</td><td><b>${x.loyalty_points}</b></td></tr>`).join('')||'<tr><td colspan="5">No loyalty points earned yet</td></tr>'}</table></div>`; },
  async settings() {
    const [x,creds,bk]=await Promise.all([api('settings'),api('credentials'),api('backups')]);
    const fields={payment:[['RAZORPAY_KEY_ID','Razorpay Key ID'],['RAZORPAY_KEY_SECRET','Razorpay Key Secret'],['RAZORPAY_WEBHOOK_SECRET','Webhook Secret']],email:[['SMTP_HOST','SMTP Host'],['SMTP_PORT','SMTP Port'],['SMTP_USER','SMTP Username'],['SMTP_PASSWORD','SMTP Password'],['SMTP_FROM','From Email']],messaging:[['SMS_PROVIDER','SMS Provider'],['SMS_API_KEY','SMS API Key'],['SMS_SENDER_ID','SMS Sender ID'],['WHATSAPP_TOKEN','WhatsApp Access Token'],['WHATSAPP_PHONE_NUMBER_ID','WhatsApp Phone Number ID']],domain:[['PUBLIC_URL','Public HTTPS URL']]};
    const secretInput=(section,key,label)=>`<label>${label} <span class="mut">${creds[section].fields[key].configured?'· configured (value hidden)':'· not configured'}</span></label><input id="cred_${section}_${key}" type="${/SECRET|PASSWORD|TOKEN|API_KEY/.test(key)?'password':'text'}" autocomplete="off" placeholder="${creds[section].fields[key].configured?'Enter new value to replace saved value':'Enter value'}">`;
    const sectionCard=(id)=>`<section class="card"><h3>${creds[id].title}</h3><p class="mut">Credentials are encrypted on the server. Saved values are never returned to the browser.</p>${fields[id].map(f=>secretInput(id,f[0],f[1])).join('')}<label>Confirm owner password to save</label><input id="cred_pw_${id}" type="password" autocomplete="current-password" placeholder="Current owner password"><div class="bar"><button class="btn pri" data-act="saveCredentials" data-section="${id}">Save ${creds[id].title}</button><button class="btn bad" data-act="resetCredentials" data-section="${id}">Reset to Default</button></div></section>`;
    const themeNames=[['amber','Amber'],['ocean','Ocean'],['forest','Forest'],['rose','Rose'],['midnight','Midnight']];
    const themeGrid=(id,current)=>`<div class="theme-grid">${themeNames.map(([value,label])=>`<label class="theme-option"><input type="radio" name="${id}" value="${value}" ${current===value?'checked':''}> ${label}<span style="background:${{amber:'#e56a32',ocean:'#2488a6',forest:'#3e9666',rose:'#c85f78',midnight:'#6e63d7'}[value]}"></span></label>`).join('')}</div>`;
    return `<h3>Restaurant settings</h3>
    <details class="settings-details"><summary>Theme & appearance</summary><div class="settings-body">
      <h4>Customer web theme</h4>${themeGrid('customer-theme',x.customer_theme)}
      <h4>Staff & admin web theme</h4>${themeGrid('staff-theme',x.staff_theme)}
      <hr><h4>Customer menu background</h4><label>Upload background (JPG / PNG / WebP, max 3.5 MB)</label><input id="bgfile" type="file" accept="image/jpeg,image/png,image/webp"><div class="bar"><button class="btn" data-act="uploadBackground">Upload background</button>${x.background_image?`<button class="btn bad" data-act="clearBackground">Remove background</button>`:''}</div>${x.background_image?`<img src="${esc(x.background_image)}" alt="Customer background" style="width:100%;max-height:180px;object-fit:cover;border-radius:12px">`:''}<label class="switch-row"><span>Show customer background</span><input id="bbackground" class="switch" type="checkbox" ${x.background_visible?'checked':''}></label><label>Visibility: <b id="bvisvalue">${x.background_visibility}%</b></label><input id="bvisibility" type="range" min="0" max="100" value="${x.background_visibility}" oninput="bvisvalue.textContent=this.value+'%'">
      <hr><h4>Staff dashboard background</h4><label>Upload background (JPG / PNG / WebP, max 3.5 MB)</label><input id="staffbgfile" type="file" accept="image/jpeg,image/png,image/webp"><div class="bar"><button class="btn" data-act="uploadStaffBackground">Upload staff background</button>${x.staff_background_image?`<button class="btn bad" data-act="clearStaffBackground">Remove staff background</button>`:''}</div>${x.staff_background_image?`<img src="${esc(x.staff_background_image)}" alt="Staff background" style="width:100%;max-height:180px;object-fit:cover;border-radius:12px">`:''}<label class="switch-row"><span>Show staff background</span><input id="bstaffbackground" class="switch" type="checkbox" ${x.staff_background_visible?'checked':''}></label><label>Visibility: <b id="svisvalue">${x.staff_background_visibility}%</b></label><input id="staffvisibility" type="range" min="0" max="100" value="${x.staff_background_visibility}" oninput="svisvalue.textContent=this.value+'%'">
      <div class="bar save-row"><button class="btn pri" data-act="saveAppearance">Save appearance & themes</button></div></div></details>
    <details class="settings-details"><summary>Restaurant identity & invoice</summary><div class="settings-body"><h4>Restaurant logo</h4><label>Upload logo (JPG / PNG / WebP, max 2 MB)</label><input id="logofile" type="file" accept="image/jpeg,image/png,image/webp"><div class="bar"><button class="btn" data-act="uploadLogo">Upload logo</button>${x.restaurant_logo?`<button class="btn bad" data-act="clearLogo">Remove logo</button>`:''}</div>${x.restaurant_logo?`<img class="settings-logo-preview" src="${esc(x.restaurant_logo)}" alt="Restaurant logo">`:''}<label>Restaurant name</label><input id="srn" value="${esc(x.restaurant_name)}"><label>Address</label><input id="saddr" value="${esc(x.address)}"><label>Phone</label><input id="sphone" value="${esc(x.phone)}"><label>Invoice email</label><input id="semail" type="email" value="${esc(x.restaurant_email)}"><label>Invoice footer</label><input id="sfooter" maxlength="300" value="${esc(x.invoice_footer)}"><label>Privacy notice</label><textarea id="sprivacy" rows="3">${esc(x.privacy_notice)}</textarea><div class="bar save-row"><button class="btn pri" data-act="saveIdentity">Save identity & invoice</button></div></div></details>
    <details class="settings-details"><summary>GST, invoice & payment</summary><div class="settings-body"><label>GSTIN</label><input id="sgst" maxlength="15" value="${esc(x.gstin)}"><label>State</label><input id="sstate" value="${esc(x.state)}"><label>State code</label><input id="scode" maxlength="2" value="${esc(x.state_code)}"><label>Invoice prefix</label><input id="sprefix" value="${esc(x.invoice_prefix)}"><label>UPI ID (Razorpay configuration)</label><input id="supi" value="${esc(x.upi_id)}"><label class="switch-row"><span>Enable GST invoice generation</span><input type="checkbox" id="sgsten" class="switch" ${x.gst_enabled?'checked':''}></label><label class="switch-row"><span>Enable Online Pay (Razorpay)</span><input type="checkbox" id="supien" class="switch" ${x.upi_enabled?'checked':''}></label><p class="mut">Razorpay status: ${x.razorpay_ready?'credentials configured':'credentials incomplete'}.</p><div class="bar save-row"><button class="btn pri" data-act="saveGST">Save GST & payment</button></div></div></details>
    <details class="settings-details"><summary>Loyalty program</summary><div class="settings-body"><label>Minimum points per redemption request</label><input id="lmin" type="number" min="1" max="1000000" value="${x.loyalty_min_redeem_points||100}"><label>Rupee value of 1 point</label><input id="lpvalue" type="number" min="0.01" max="1000" step="0.01" value="${x.loyalty_point_value||0.5}"><label>Customer earns 1 point per spend (₹)</label><input id="learn" type="number" min="1" max="1000000" value="${x.loyalty_earn_per_rupees||100}"><p class="mut">Points are credited after confirmed payment.</p><div class="bar save-row"><button class="btn pri" data-act="saveLoyalty">Save loyalty settings</button></div></div></details>
    <details class="settings-details"><summary>Operations</summary><div class="settings-body"><label class="switch-row"><span>Enable Kitchen module</span><input type="checkbox" id="skitchen" class="switch" ${x.kitchen_enabled?'checked':''}></label><p class="mut">When disabled, Kitchen and status APIs are blocked.</p><label class="switch-row"><span>Enable Inventory & stock tracking</span><input type="checkbox" id="sinventory" class="switch" ${x.inventory_enabled?'checked':''}></label><p class="mut">When disabled, inventory APIs and stock deductions are paused.</p><div class="bar save-row"><button class="btn pri" data-act="saveOperations">Save operations</button></div></div></details>
    <details class="settings-details"><summary>Integration credentials</summary><div class="settings-body"><p class="mut">Saving or resetting requires the current owner password.</p>${sectionCard('payment')}${sectionCard('email')}${sectionCard('messaging')}${sectionCard('domain')}</div></details>
    <details class="settings-details"><summary>Security</summary><div class="settings-body"><p>Owner account password and active sessions</p><button class="btn" data-act="chpw">Change owner password</button><p class="mut">Password changes are recorded in the owner audit log.</p></div></details>
    <details class="settings-details"><summary>Database & backups</summary><div class="settings-body"><p>Database: ${esc(bk.backend||'SQLite')} ${bk.supported?'· local server storage':''}</p>${bk.supported?`<p>Last backup: ${esc(bk.last)} · Backup files: ${bk.files}</p>${bk.error?`<p class="err">Backup error: ${esc(bk.error)}</p>`:''}<button class="btn" data-act="backup">Create backup now</button>`:`<p class="mut">${esc(bk.message||'In-app backup is unavailable. Configure provider-managed backups.')}</p>`}</div></details>
    <details class="settings-details"><summary>Reset restaurant settings</summary><div class="settings-body"><p class="mut">Restore defaults without deleting business records.</p><button class="btn bad" data-act="resetSettings">Reset to Default</button></div></details>`;
  },
  async admin() { const [u, l, a] = await Promise.all([api('users'), api('tables/links'), api('audit')]);
    return `<h3>Team</h3><div class="card"><table>${u.map(x => `<tr><td>${esc(x.username)}</td><td>${esc(x.role)}</td><td>${x.role==='owner'?'Owner':`<label class="mut"><input type="checkbox" data-act="loyaltyPermission" data-id="${x.id}" ${x.can_redeem_loyalty?'checked':''} style="width:auto"> Can approve loyalty</label>`}</td><td>${x.username === ME.username ? '' : `<button class="btn sm bad" data-act="delU" data-id="${x.id}">Remove</button>`}</td></tr>`).join('')}</table>
      <div class="bar"><input id="nu" placeholder="username" maxlength="40"><input id="np" type="password" placeholder="password (12+ chars)" maxlength="200"><select id="nr"><option value="manager">Manager</option><option value="waiter">Waiter</option><option value="kitchen">Kitchen</option><option value="owner">Owner</option></select><button class="btn pri" data-act="addU">Add user</button></div></div>
      <h3>Branded table QR codes</h3><p class="mut">Each downloadable print card includes your restaurant name and table number. Changing QR revokes the previous secret link immediately.</p><div class="bar"><input id="newTableLabel" placeholder="New table label (e.g. T11)" maxlength="30"><button class="btn pri" data-act="addTable">Add table</button></div><div class="card">${l.map(x => `<div class="bar"><b>${esc(x.label)}</b><code class="grow">${esc(location.origin + x.path)}</code><button class="btn sm pri" data-act="showQR" data-id="${x.id}">View / Download QR</button><button class="btn sm" data-act="rot" data-id="${x.id}">Change QR</button><button class="btn sm" data-act="tableSession" data-id="${x.id}" data-open="${x.session_open ? 1 : 0}">${x.session_open ? 'Close session' : 'Open session'}</button></div>`).join('')}</div>
      <h3>Audit log</h3><div class="card scroll"><table>${a.map(x => `<tr><td class="mut">${esc(x.at)}</td><td>${esc(x.user)}</td><td>${esc(x.action)}</td><td class="mut">${esc(x.detail)}</td><td class="mut">${esc(x.ip)}</td></tr>`).join('')}</table></div>`; }
};
async function render() { const t = tab; try { const h = await views[t](); if (h !== null && t === tab) $('#main').innerHTML = h; } catch (e) { if (e.message !== 'auth') $('#main').innerHTML = `<p class="err">${esc(e.message)}</p>`; } }

const A = {
  async login() { $('#lerr').textContent = ''; try { ME = await api('login', { method: 'POST', body: { username: $('#lu').value, password: $('#lp').value } }); $('#lp').value = ''; start(); } catch (e) { $('#lerr').textContent = e.message; } },
  async logout() {
    if (!confirm('Are you sure you want to log out?')) return;
    try { await api('logout', { method: 'POST' }); showLogin(); }
    catch (e) { if (e.message !== 'auth') alert(`Logout failed: ${e.message}`); }
  },
  go: d => go(d.k), pg: d => { C.page = Math.min(C.pages, Math.max(1, C.page + +d.d)); render(); },
  openM(d) { const m = d.id ? rowMap.get('menu-' + d.id) : null; editId = m?.id || null; $('#mt').textContent = m ? 'Edit menu item' : 'Add menu item'; $('#mn').value = m?.name || ''; $('#mc').value = m?.category || ''; $('#mp').value = m?.price ?? ''; $('#ma').value = m?.allergens || ''; $('#ms').value = m?.spice ?? 0; $('#mg').value=m?.gst_rate ?? 5; $('#mf').value=m?.food_type || 'veg'; $('#mhsn').value=m?.hsn_code || ''; $('#merr').textContent = ''; $('#mdlg').showModal(); },
  closeM() { $('#mdlg').close(); },
  async saveM() { try { const body = { name: $('#mn').value, category: $('#mc').value, price: Number($('#mp').value), allergens: $('#ma').value, spice: Number($('#ms').value), gst_rate:Number($('#mg').value), food_type:$('#mf').value, hsn_code:$('#mhsn').value }; await api(editId ? 'menu/' + editId : 'menu', { method: editId ? 'PUT' : 'POST', body }); $('#mdlg').close(); render(); } catch (e) { $('#merr').textContent = e.message; } },
  async toggleM(d) { const m = rowMap.get('menu-' + d.id); if (!m) return; await api('menu/' + d.id + '/active', { method: 'PATCH', body: { active: m.active ? 0 : 1 } }); render(); },
  async delM(d) { if (confirm('Permanently delete this menu item? Past order records will remain.')) { await api('menu/' + d.id, { method: 'DELETE' }); render(); } },
  openC(d) { const c = d.id ? rowMap.get(d.id) : null; editId = c?.id || null; $('#dt').textContent = c ? 'Edit customer' : 'Add customer';
    $('#fn').value = c?.name || ''; $('#fp').value = c?.phone || ''; $('#fe').value = c?.email || ''; $('#fo').value = c?.notes || ''; $('#derr').textContent = ''; $('#dlg').showModal(); },
  closeD: () => $('#dlg').close(),
  async saveC() { try { await api(editId ? 'customers/' + editId : 'customers', { method: editId ? 'PUT' : 'POST', body: { name: $('#fn').value, phone: $('#fp').value, email: $('#fe').value, notes: $('#fo').value } }); $('#dlg').close(); render(); } catch (e) { $('#derr').textContent = e.message; } },
  async delC(d) { if (confirm('Delete this customer permanently?')) { await api('customers/' + d.id, { method: 'DELETE' }); render(); } },
  async resetCustomers() {
    if (!confirm('This will permanently delete every customer, loyalty balance, consent record and customer link to existing orders. This cannot be undone. Continue?')) return;
    const typed = prompt('Type DELETE ALL CUSTOMER DATA to confirm:', '');
    if (typed !== 'DELETE ALL CUSTOMER DATA') { if (typed !== null) alert('Reset cancelled: exact confirmation text was not entered.'); return; }
    const password = prompt('Enter the current owner password to complete the reset:', '');
    if (!password) return;
    const r = await api('customers/reset', { method:'POST', body:{ confirmation: typed, current_password: password } });
    alert(`Customer data reset complete. ${r.deleted.toLocaleString('en-IN')} customer records deleted.`);
    C.page = 1;
    render();
  },
  async exportC() { const r = await fetch('/api/customers/export', { credentials: 'same-origin' }); if (!r.ok) return alert('Export failed'); const a = document.createElement('a'); a.href = URL.createObjectURL(await r.blob()); a.download = 'customers.csv'; a.click(); URL.revokeObjectURL(a.href); },
  async nextSt(d) { await api('orders/' + d.id, { method: 'PATCH', body: { status: d.s } }); render(); },
  async pickOrder(d) { await api('orders/' + d.id + '/pick', { method:'POST', body:{} }); render(); },
  async clearHistory(d) {
    if(!confirm(`Archive served and paid order history for ${d.l}? Original order and payment records will be kept.`)) return;
    const r=await api(`tables/${d.id}/history/clear`,{method:'POST',body:{}});
    alert(r.ready?`${r.archived} order(s) archived. ${d.l} is ready for new orders.`:`History archived, but ${d.l} is closed. Ask the owner to reopen the table session.`);
    render();
  },
  async voidOrder(d) { const reason = prompt('Reason for cancelling this order:','Wrong order'); if (reason === null) return; await api('orders/' + d.id + '/void', { method:'POST', body:{reason} }); render(); },
  async doneCall(d) { await api('calls/' + d.id, { method: 'PATCH' }); render(); },
  async bill(d) { const b = await api('bill/' + d.id); if (!b.total) return alert(d.l + ' has no open bill'); if (b.requested === 'online') return alert('Online Pay selected. Wait for Razorpay to confirm the payment; do not mark this bill as cash.');
    const m = prompt(`${d.l} bill: ${inr(b.total)}${b.requested ? `\nGuest asked to pay by: ${b.requested}` : ''}\nConfirm cash payment received? Enter CASH to confirm:`, 'cash');
    if (m && m.trim().toLowerCase()==='cash') { await api(`tables/${d.id}/pay`, { method: 'POST', body: { method: 'cash' } }); render(); } else if (m !== null) alert('Only cash can be accepted from this dashboard. Online payments are confirmed automatically by Razorpay.'); },
  async saveRecipe(){await api('recipes',{method:'POST',body:{menu_id:Number($('#rmenu').value),inventory_id:Number($('#ring').value),quantity:Number($('#rqty').value)}});alert('Recipe line saved');},
  async addInv(){await api('inventory',{method:'POST',body:{name:$('#in').value,unit:$('#iu').value,quantity:Number($('#iq').value||0),reorder_level:Number($('#ir').value||0)}});render();},
  async stock(d){const q=prompt('Stock adjustment (+/- quantity):');if(q===null)return;const reason=prompt('Reason:','Stock count / purchase');await api(`inventory/${d.id}/movement`,{method:'POST',body:{change_qty:Number(q),reason:reason||'Adjustment'}});render();},  async showQR(d) {
    const q = await api(`tables/${d.id}/qr`);
    const w = window.open('', '_blank', 'width=520,height=700');

    if (!w) throw new Error('Allow popups to view and print QR');

    w.document.write(`<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(q.restaurant_name)} - ${esc(q.table)}</title>
<style>
* { box-sizing: border-box; }
body { font: 16px Arial, sans-serif; text-align: center; padding: 16px; margin: 0; color: #211; background: #f5f2ee; }
.back { display: block; margin: 0 auto 14px; max-width: 440px; text-align: left; }
button { font: inherit; padding: 9px 14px; border: 1px solid #aaa; border-radius: 8px; background: #fff; color: #211; cursor: pointer; }
article { border: 2px solid #222; border-radius: 16px; padding: clamp(14px, 4vw, 24px); width: min(100%, 380px); margin: auto; background: #fff; }
h1 { font-size: clamp(20px, 5vw, 26px); margin: 0 0 8px; }
h2 { font-size: 20px; margin: 8px; }
img { display: block; width: min(62vw, 220px); max-width: 100%; height: auto; aspect-ratio: 1; object-fit: contain; margin: 12px auto; }
small { display: block; overflow-wrap: anywhere; color: #555; }
.actions { display: flex; gap: 10px; justify-content: center; flex-wrap: wrap; margin-top: 14px; }
@media print { body { background: #fff; padding: 0; } .back, .actions { display: none; } article { border: 2px solid #222; } }
</style>
</head>
<body>
<div class="back"><button type="button" onclick="window.close();setTimeout(()=>{if(!window.closed)history.back()},100)">← Back</button></div>
<article>
  <h1>${esc(q.restaurant_name)}</h1>
  <h2>TABLE ${esc(q.table)}</h2>
  <img src="${q.dataUrl}" alt="Table QR">
  <p>Scan to view menu & order</p>
  <small>${esc(q.link)}</small>
  <div class="actions">
    <a download="${esc(q.table)}-QR.png" href="${q.dataUrl}">Download QR PNG</a>
    <button type="button" onclick="window.print()">Print QR Card</button>
  </div>
</article>
</body>
</html>`);

    w.document.close();
  },
  async uploadBackground(){const f=$('#bgfile').files[0];if(!f)return alert('Choose an image first');if(f.size>3500000)return alert('Image must be smaller than 3.5 MB');const data=await new Promise((ok,no)=>{const r=new FileReader();r.onload=()=>ok(r.result);r.onerror=no;r.readAsDataURL(f)});await api('settings/background',{method:'POST',body:{mime:f.type,data}});alert('Background uploaded');render();},
  async clearBackground(){await api('settings',{method:'PUT',body:{background_image:''}});alert('Background setting cleared.');render();},
  async uploadStaffBackground(){const f=$('#staffbgfile').files[0];if(!f)return alert('Choose an image first');if(f.size>3500000)return alert('Image must be smaller than 3.5 MB');const data=await new Promise((ok,no)=>{const r=new FileReader();r.onload=()=>ok(r.result);r.onerror=no;r.readAsDataURL(f)});await api('settings/staff-background',{method:'POST',body:{mime:f.type,data}});alert('Staff background uploaded');ME=await api('me');start();render();},
  async uploadLogo(){const f=$('#logofile').files[0];if(!f)return alert('Choose a logo first');if(f.size>2000000)return alert('Logo must be smaller than 2 MB');const data=await new Promise((ok,no)=>{const r=new FileReader();r.onload=()=>ok(r.result);r.onerror=no;r.readAsDataURL(f)});await api('settings/logo',{method:'POST',body:{mime:f.type,data}});alert('Restaurant logo uploaded');render();},
  async clearLogo(){await api('settings',{method:'PUT',body:{restaurant_logo:''}});alert('Restaurant logo removed');render();},
  async clearStaffBackground(){await api('settings',{method:'PUT',body:{staff_background_image:''}});alert('Staff background removed.');ME=await api('me');start();render();},
  async loadReport(){reportDay=$('#reportDate').value;render();},
  async addExpense(){await api('expenses',{method:'POST',body:{category:$('#excat').value,description:$('#exdesc').value,amount:Number($('#examount').value),date:$('#exdate').value}});alert('Expense recorded');render();},
  printKOT(d){const card=document.querySelector(`[data-kot="${d.id}"]`);if(!card)throw new Error('Order card not found');const w=window.open('','_blank','width=420,height=640');if(!w)throw new Error('Allow popups to print kitchen ticket');w.document.write(`<html><head><title>KOT ${d.id}</title><style>body{font:16px monospace;padding:20px}h2{text-align:center}li{padding:8px 0;border-bottom:1px dashed #999}</style></head><body><h2>KITCHEN ORDER TICKET</h2><b>${esc(card.querySelector('b')?.textContent||'Table')} · #${d.id}</b><ul>${[...card.querySelectorAll('li')].map(x=>`<li>${esc(x.textContent)}</li>`).join('')}</ul><p>Printed ${new Date().toLocaleString('en-IN')}</p><script>window.onload=()=>window.print()<\/script></body></html>`);w.document.close();},
  async saveAppearance(){const customer_theme=document.querySelector('input[name="customer-theme"]:checked')?.value||'amber';const staff_theme=document.querySelector('input[name="staff-theme"]:checked')?.value||'amber';await api('settings',{method:'PUT',body:{customer_theme,staff_theme,background_visible:$('#bbackground').checked,staff_background_visible:$('#bstaffbackground').checked,background_visibility:Number($('#bvisibility').value),staff_background_visibility:Number($('#staffvisibility').value)}});ME=await api('me');alert('Appearance and themes saved');start();render();},
  async saveIdentity(){await api('settings',{method:'PUT',body:{restaurant_name:$('#srn').value,address:$('#saddr').value,restaurant_phone:$('#sphone').value,restaurant_email:$('#semail').value,invoice_footer:$('#sfooter').value,privacy_notice:$('#sprivacy').value}});alert('Restaurant identity saved');render();},
  async saveGST(){await api('settings',{method:'PUT',body:{gstin:$('#sgst').value,state:$('#sstate').value,state_code:$('#scode').value,invoice_prefix:$('#sprefix').value,upi_id:$('#supi').value,gst_enabled:$('#sgsten').checked,upi_enabled:$('#supien').checked}});alert('GST and payment settings saved');render();},
  async saveLoyalty(){await api('settings',{method:'PUT',body:{loyalty_min_redeem_points:Number($('#lmin').value),loyalty_point_value:Number($('#lpvalue').value),loyalty_earn_per_rupees:Number($('#learn').value)}});alert('Loyalty settings saved');render();},
  async saveOperations(){await api('settings',{method:'PUT',body:{kitchen_enabled:$('#skitchen').checked,inventory_enabled:$('#sinventory').checked}});ME=await api('me');alert('Operations settings saved');start();render();},
  async saveCredentials(d){const section=d.section, keys={payment:['RAZORPAY_KEY_ID','RAZORPAY_KEY_SECRET','RAZORPAY_WEBHOOK_SECRET'],email:['SMTP_HOST','SMTP_PORT','SMTP_USER','SMTP_PASSWORD','SMTP_FROM'],messaging:['SMS_PROVIDER','SMS_API_KEY','SMS_SENDER_ID','WHATSAPP_TOKEN','WHATSAPP_PHONE_NUMBER_ID'],domain:['PUBLIC_URL']}[section];const body={current_password:$('#cred_pw_'+section).value};for(const k of keys){const v=$('#cred_'+section+'_'+k).value;if(v)body[k]=v;}if(Object.keys(body).length===1)return alert('Enter at least one value to save');await api('credentials/'+section,{method:'PUT',body});alert('Credentials saved securely. Payment links remain disabled until you enable them in Restaurant settings.');render();},
  async resetCredentials(d){const section=d.section;if(!confirm('Reset '+section+' credentials to default? This clears only dashboard overrides and returns to server-provided defaults.'))return;const password=prompt('Confirm current owner password:');if(!password)return;await api('credentials/'+section+'/reset',{method:'POST',body:{current_password:password}});alert('Section reset to default.');render();},
  async resetSettings(){if(!confirm('Restore restaurant settings to defaults? This will not delete orders, customers, invoices, staff, or inventory.'))return;const password=prompt('Confirm current owner password:');if(!password)return;await api('settings/reset',{method:'POST',body:{current_password:password}});alert('Restaurant settings restored to defaults.');render();},
  async backup(){await api('backups/run',{method:'POST',body:{}});alert('SQLite backup created on server');render();},
  async invoice(d){window.__activeStaffInvoice=null;const x=await api('invoices/'+d.id);window.__activeStaffInvoice={inv:x,snap:JSON.parse(x.snapshot||'{}')};const snap=window.__activeStaffInvoice.snap,gst=snap.invoice_type==='GST';const logo=snap.logo?`<img class="invoice-logo" src="${esc(snap.logo)}" alt="Restaurant logo">`:'';const discount=Number(snap.loyalty_discount||snap.discount||0);const loyalty=Number(snap.loyalty_points_redeemed||0);$('#invoicecontent').innerHTML=`<div class="invoice-print"><div class="invoice-actions"><button class="btn sm" type="button" data-act="closeInvoice">Close</button><button class="btn sm" type="button" data-act="printInvoice">Print</button><button class="btn pri sm" type="button" data-act="downloadInvoice">Download PDF</button></div><article class="invoice-paper"><header class="invoice-head">${logo}<div><h1>${esc(snap.restaurant_name||'Restaurant')}</h1><p>${esc(snap.address||'')}</p><p>${snap.phone?esc(snap.phone):''}${snap.email?` · ${esc(snap.email)}`:''}</p>${gst?`<p><b>GSTIN:</b> ${esc(x.gstin||snap.gstin||'')} · <b>State:</b> ${esc(snap.state||'')} (${esc(snap.state_code||'')})</p>`:''}</div><div class="invoice-badge">${gst?'TAX INVOICE':'BILL / NON-GST'}<br><b>${esc(x.invoice_no)}</b></div></header><div class="invoice-meta"><div><small>INVOICE TO</small><b>${esc(x.customer_name||'Guest')}</b></div><div><small>ORDER DETAILS</small><b>Order #${x.order_id} · Table ${esc(x.table_id||'-')}</b></div><div><small>INVOICE DATE</small><b>${esc(x.created_at)}</b></div></div><table class="invoice-table"><thead><tr><th>Item description</th><th>HSN/SAC</th><th>Qty</th><th>Rate</th><th>Amount</th></tr></thead><tbody>${x.items.map(i=>`<tr><td><b>${esc(i.name)}</b>${gst?`<small>GST ${esc(i.gst_rate||0)}%</small>`:''}</td><td>${esc(i.hsn_code||'—')}</td><td>${i.qty}</td><td>${inr(i.price)}</td><td>${inr(i.price*i.qty)}</td></tr>`).join('')}</tbody></table><div class="invoice-summary"><div class="invoice-note"><b>Payment received</b><p>Thank you for your visit.</p></div><table><tr><td>Subtotal</td><td>${inr(x.subtotal)}</td></tr>${discount>0?`<tr class="discount"><td>${loyalty?`Reward points (${loyalty})`:'Discount'}</td><td>-${inr(discount)}</td></tr>`:''}${gst?`<tr><td>CGST</td><td>${inr(x.cgst)}</td></tr><tr><td>SGST</td><td>${inr(x.sgst)}</td></tr>`:''}<tr class="grand-total"><td>Grand total</td><td>${inr(x.total)}</td></tr></table></div><footer class="invoice-footer">${esc(snap.invoice_footer||'Thank you for dining with us!')}</footer></article></div>`;$('#invoicedlg').showModal();},
  closeInvoice(){ $('#invoicedlg').close(); },
  printInvoice(){ window.__invoicePrintMode=true; window.print(); setTimeout(()=>{window.__invoicePrintMode=false},500); },
  async downloadInvoice(){ if(!window.__activeStaffInvoice)return; await downloadInvoicePdf(window.__activeStaffInvoice.inv,window.__activeStaffInvoice.snap); },
  async requestRefund(d){const amount=prompt('Refund amount in ₹:');if(amount===null)return;const reason=prompt('Refund reason:');if(!reason)return;await api('refunds',{method:'POST',body:{payment_id:Number(d.id),amount:Number(amount),reason}});alert('Refund request sent to owner for approval.');render();},
  async refund(d){if(!confirm(`${d.status} refund #${d.id}?`))return;await api('refunds/'+d.id,{method:'PATCH',body:{status:d.status}});render();},
  async chpw() { const o = prompt('Current password:'); if (!o) return; const n = prompt('New password (12+ characters):'); if (!n) return; await api('me/password', { method: 'POST', body: { old: o, new: n } }); alert('Password changed. Other sessions were signed out.'); },
  async addU() { await api('users', { method: 'POST', body: { username: $('#nu').value, password: $('#np').value, role: $('#nr').value } }); render(); },
  async loyaltyPermission(d){const el=document.querySelector(`[data-act="loyaltyPermission"][data-id="${d.id}"]`);await api(`users/${d.id}/loyalty-permission`,{method:'PATCH',body:{enabled:el.checked?1:0}});alert('Staff loyalty approval permission updated.');},
  async approveLoyalty(d){if(!confirm('Have you personally verified the customer mobile number? Approve this redemption? Points will be deducted and the current order total reduced.'))return;await api(`loyalty/redemptions/${d.id}/approve`,{method:'POST',body:{}});alert('Redemption approved.');render();},
  async rejectLoyalty(d){if(!confirm('Reject this redemption request?'))return;await api(`loyalty/redemptions/${d.id}/reject`,{method:'POST',body:{}});alert('Redemption rejected.');render();},
  async delU(d) { if (confirm('Remove this user?')) { await api('users/' + d.id, { method: 'DELETE' }); render(); } },
  async rot(d) { if (confirm('Old QR for this table will stop working. Continue?')) { await api(`tables/${d.id}/rotate`, { method: 'POST' }); render(); } },
  async addTable() { const label = $('#newTableLabel').value.trim(); if (!label) return alert('Enter a table label'); await api('tables',{method:'POST',body:{label}}); render(); },
  async tableSession(d) { await api(`tables/${d.id}/session`,{method:'PATCH',body:{open:d.open === '1' ? 0 : 1}}); render(); }
};
function beep(){try{if(!audioCtx)audioCtx=new (window.AudioContext||window.webkitAudioContext)();if(audioCtx.state==='suspended')audioCtx.resume();const o=audioCtx.createOscillator(),g=audioCtx.createGain();o.connect(g);g.connect(audioCtx.destination);o.frequency.value=880;g.gain.setValueAtTime(.001,audioCtx.currentTime);g.gain.exponentialRampToValueAtTime(.16,audioCtx.currentTime+.03);g.gain.exponentialRampToValueAtTime(.001,audioCtx.currentTime+.35);o.start();o.stop(audioCtx.currentTime+.36);}catch{}}
document.addEventListener('click', e => { if(!audioCtx){try{audioCtx=new (window.AudioContext||window.webkitAudioContext)();audioCtx.resume();}catch{}} const el = e.target.closest('[data-act]'); const f = el && A[el.dataset.act]; if (f) Promise.resolve(f(el.dataset)).catch(x => { if (x.message !== 'auth') alert(x.message); }); });
document.addEventListener('keydown', e => { if (e.key === 'Enter' && (e.target.id === 'lu' || e.target.id === 'lp')) A.login(); });
boot();

if('serviceWorker' in navigator) window.addEventListener('load',()=>navigator.serviceWorker.register('/sw.js').catch(()=>{}));
