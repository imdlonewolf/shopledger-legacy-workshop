const assert = require('node:assert/strict');
const { test } = require('node:test');

const invoice = require('../lib/invoice');
const pricing = require('../lib/pricing');
const reports = require('../lib/reports');
const store = require('../lib/store');
const orderRouter = require('../routes/orders');

test('mixed-slab Khata checkout, printed invoice, and reconciliation agree', (t) => {
  const db = {
    products: [
      { id: 1, sku: 'RICE', name: 'Rice', hsn: '1006', gstRate: 12, price: 500, stock: 10 },
      { id: 2, sku: 'GHEE', name: 'Ghee', hsn: '0405', price: 800, stock: 10 }
    ],
    customers: [{ id: 1, name: 'Test customer', creditLimit: 2000 }],
    nextOrderId: 101,
    orders: []
  };
  t.mock.method(store, 'read', () => db);
  const write = t.mock.method(store, 'write', () => {});
  const request = {
    method: 'POST',
    url: '/orders',
    body: {
      items: [{ id: 1, qty: 2 }, { id: 2, qty: 1 }],
      coupon: ' save10 ',
      paymentMode: 'khata',
      customerId: 1
    }
  };
  let status;
  let order;
  const response = {
    status(code) {
      status = code;
      return this;
    },
    json(body) {
      order = body;
    }
  };

  orderRouter.handle(request, response, (error) => {
    assert.fail(error || 'Order route did not handle the request');
  });

  assert.equal(status, 201);
  assert.deepEqual(write.mock.calls.map(call => call.arguments), [[db]]);
  assert.equal(order, db.orders[0]);
  assert.equal(db.customers[0].totalBilled, 1783.83);

  const { items, coupon, subtotal, discount, tax, total } = order;
  assert.deepEqual(items, [
    { id: 1, sku: 'RICE', name: 'Rice', hsn: '1006', price: 500, qty: 2 },
    { id: 2, sku: 'GHEE', name: 'Ghee', hsn: '0405', price: 800, qty: 1 }
  ]);
  assert.deepEqual({ coupon, subtotal, discount, tax, total }, {
    coupon: 'SAVE10', subtotal: 1800, discount: 150, tax: 133.83, total: 1783.83
  });

  const checkout = pricing.computeTotals(items, coupon);
  assert.deepEqual(checkout.lines.map(line => [line.gstPercent, line.discount, line.tax]), [
    [5, 83.33, 45.83],
    [12, 66.67, 88]
  ]);
  assert.deepEqual([checkout.cgst, checkout.sgst], [66.92, 66.91]);

  const printed = invoice.computeInvoiceFigures(order);
  assert.deepEqual(printed.rows.map(row => [row.gstPercent, row.lineTax]), [[5, 45.83], [12, 88]]);
  assert.deepEqual(
    [printed.subtotal, printed.discount, printed.tax, printed.cgst, printed.sgst, printed.total],
    [1800, 150, 133.83, 66.92, 66.91, 1783.83]
  );

  const html = invoice.render(order);
  assert.match(html, /CGST \+ SGST \(Total GST\)<\/td><td class="r">₹133\.83/);
  assert.match(html, /Invoice Total<\/td><td class="r">₹1783\.83/);
  assert.doesNotMatch(html, /Accountant Reconciliation Notice/);

  const reconciliation = reports.getGstReconciliation(db);
  assert.equal(reconciliation.mismatchCount, 0);
  assert.equal(reconciliation.totalDelta, 0);
  assert.equal(reconciliation.rows[0].matched, true);
});

test('checkout and invoice agree for an undiscounted item in the 18% slab', () => {
  const items = [{ name: 'Tea', hsn: '0902', price: 100, qty: 1 }];
  const checkout = pricing.computeTotals(items);
  const printed = invoice.computeInvoiceFigures({ items });

  assert.deepEqual([checkout.tax, checkout.total], [18, 118]);
  assert.deepEqual([printed.tax, printed.total], [18, 118]);
  assert.doesNotMatch(invoice.render({ items, total: checkout.total }), /Accountant Reconciliation Notice/);
});

test('invoice follows checkout eligibility for below-minimum and inactive coupons', () => {
  const items = [{ name: 'Tea', hsn: '0902', price: 20, qty: 1 }];

  for (const coupon of ['FLAT50', 'DIWALI20']) {
    const checkout = pricing.computeTotals(items, coupon);
    const printed = invoice.computeInvoiceFigures({ items, coupon });
    assert.deepEqual([checkout.discount, checkout.tax, checkout.total], [0, 3.6, 23.6], coupon);
    assert.deepEqual([printed.discount, printed.tax, printed.total], [0, 3.6, 23.6], coupon);
  }
});

test('invoice uses checkout interpretation of historical explicit GST rates', () => {
  const items = [5, 0.05, 0].map(gstRate => ({
    name: 'Historical item', hsn: '1006', price: 100, qty: 1, gstRate
  }));

  assert.deepEqual(pricing.computeTotals(items).lines.map(line => line.tax), [5, 5, 0]);
  assert.deepEqual(invoice.computeInvoiceFigures({ items }).rows.map(row => row.lineTax), [5, 5, 0]);
});

test('invoice and checkout both sum rounded line GST', () => {
  const items = [
    { name: 'Tea', hsn: '0902', price: 0.03, qty: 1 },
    { name: 'Coffee', hsn: '0901', price: 0.03, qty: 1 }
  ];
  const checkout = pricing.computeTotals(items);
  const printed = invoice.computeInvoiceFigures({ items });

  assert.deepEqual(checkout.lines.map(line => line.tax), [0.01, 0.01]);
  assert.deepEqual(printed.rows.map(row => row.lineTax), [0.01, 0.01]);
  assert.deepEqual([checkout.tax, checkout.cgst, checkout.sgst, checkout.total], [0.02, 0.01, 0.01, 0.08]);
  assert.deepEqual([printed.tax, printed.cgst, printed.sgst, printed.total], [0.02, 0.01, 0.01, 0.08]);
});

test('CURRENT BEHAVIOUR: a tax-only difference is reported without a printed warning', () => {
  const order = {
    id: 102,
    items: [{ name: 'Tea', hsn: '0902', price: 100, qty: 1 }],
    subtotal: 100,
    discount: 0,
    tax: 5,
    total: 118
  };

  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
  const report = reports.getGstReconciliation({ orders: [order] });
  assert.equal(report.mismatchCount, 1);
  assert.equal(report.totalDelta, 0);
  assert.deepEqual(
    report.rows.map(row => [row.ledgerTax, row.invoiceTax, row.delta, row.matched]),
    [[5, 18, 0, false]]
  );
});

test('printable invoice matches the billed total and GST breakdown for a mixed-slab coupon order', () => {
  const order = {
    id: 103,
    items: [
      { name: 'Rice', hsn: '1006', price: 500, qty: 2 },
      { name: 'Ghee', hsn: '0405', price: 800, qty: 1 }
    ],
    coupon: 'SAVE10',
    subtotal: 1800,
    discount: 150,
    tax: 133.83,
    total: 1783.83
  };

  const figures = invoice.computeInvoiceFigures(order);
  assert.equal(figures.total, order.total);
  assert.equal(figures.discount, order.discount);
  assert.equal(figures.tax, order.tax);
  assert.deepEqual([figures.cgst, figures.sgst], [66.92, 66.91]);
  assert.deepEqual(figures.rows.map(row => [row.gstPercent, row.lineTax]), [[5, 45.83], [12, 88]]);

  const html = invoice.render(order);
  assert.match(html, /Invoice Total<\/td><td class="r">₹1783\.83/);
  assert.match(html, /<td class="r">5%<\/td><td class="r">₹45\.83/);
  assert.match(html, /<td class="r">12%<\/td><td class="r">₹88\.00/);
  assert.doesNotMatch(html, /Accountant Reconciliation Notice/);
});
