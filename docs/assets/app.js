/*
 * Static replay of a real run of orders-payments-api.
 * Every request, response, log line and database row shown here comes from
 * assets/demo-data.js, which scripts/capture-demo.ts generated against the running API.
 * This file only decides how to present that data.
 */
(function () {
  'use strict';

  const DATA = window.DEMO_DATA;
  const REPO = 'https://github.com/MoraHernan07/orders-payments-api/blob/main/';
  const byId = Object.fromEntries(DATA.scenarios.map((s) => [s.id, s]));

  // ---------- helpers ----------

  const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const short = (uuid) => String(uuid).slice(0, 8);
  const shortPath = (path) => path.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, (m) => short(m) + '…');
  const money = (cents, cur) => `${(cents / 100).toFixed(2)} ${cur}`;
  const tone = (status) => (status >= 400 ? 'no' : status === 202 ? 'wait' : 'ok');
  const reason = { 200: 'OK', 201: 'Created', 202: 'Accepted', 400: 'Bad Request', 409: 'Conflict' };
  const calls = (s) => s.steps.flatMap((st) => (st.kind === 'call' ? [st] : st.kind === 'parallel' ? st.calls : []));
  const snapshots = (s) => s.steps.filter((st) => st.kind === 'snapshot');

  function highlight(value) {
    const json = esc(JSON.stringify(value, null, 2));
    return json.replace(
      /(&quot;(?:[^&]|&(?!quot;))*?&quot;)(\s*:)?|\b(true|false|null)\b|(-?\d+(?:\.\d+)?)/g,
      (m, str, colon, lit, num) => {
        if (str) return colon ? `<span class="k">${str}</span>${colon}` : `<span class="s">${str}</span>`;
        if (lit) return `<span class="lit">${lit}</span>`;
        return `<span class="num">${num}</span>`;
      },
    );
  }

  // ---------- the run ----------

  const ana = byId.create.steps[0].resBody;
  const anaPaid = snapshots(byId.pay)[0].order;
  const anaRefunded = snapshots(byId.refund)[0].order;
  const luis = snapshots(byId.declined).at(-1).order;
  const sofia = snapshots(byId['double-click'])[0].order;
  const paidEvent = snapshots(byId.pay)[0].events[0];
  const fpId = byId.pay.steps[0].resBody.payment.providerPaymentId;

  const ORDER_STATES = ['pending', 'paid', 'refunded', 'cancelled'];
  const PAYMENT_STATES = ['pending', 'succeeded', 'failed', 'refund_pending', 'refunded'];

  const C = 0, A = 1, P = 2;
  const go = (from, to, label, opts = {}) => ({ from, to, label, ...opts });
  const note = (at, text) => ({ self: at, text });

  /*
   * Each situation: what goes wrong in real payment systems, how the API handles it,
   * the order it affects and the messages exchanged. Values come from the captured data.
   */
  const SCENARIOS = [
    {
      id: 'create',
      title: 'Create an order',
      problem: 'If the client sends prices, anyone can buy a mug for one peso.',
      handling: `The client only sends SKUs and quantities. <strong>The API reads prices from the catalog</strong> and computes the total itself: 2 × 249.00 + 49.00 = <strong>${money(ana.totalCents, ana.currency)}</strong>.`,
      subject: { order: ana, who: ana.customerEmail },
      visited: { order: ['pending'], payment: [] },
      trace: [
        go(C, A, '<code>POST /orders</code> with an Idempotency-Key'),
        note(A, 'Price the items from the catalog, insert order and items in one transaction'),
        go(A, C, `<span class="pill ok">201</span> order ${short(ana.id)}, ${money(ana.totalCents, ana.currency)}`, { res: true }),
      ],
      captions: ['The total is not in the request. It appears only in the response.'],
      code: [['orders.service.ts', 'src/modules/orders/orders.service.ts'], ['002_seed_products.sql', 'migrations/002_seed_products.sql']],
    },
    {
      id: 'retry',
      title: 'The network drops and the client retries',
      problem: 'A timeout leaves the client unsure whether the order was created. A naive retry creates a second order.',
      handling: 'The retry carries the <strong>same Idempotency-Key</strong>. The API finds it, checks that the body is identical, and returns the stored order with <code>200</code> and <code>Idempotent-Replayed: true</code>. No second order exists.',
      subject: { order: ana, who: ana.customerEmail },
      visited: { order: ['pending'], payment: [] },
      trace: [
        go(C, A, 'Same <code>POST /orders</code>, same key'),
        note(A, 'Key already stored and the request hash matches: replay'),
        go(A, C, `<span class="pill ok">200</span> same order ${short(ana.id)}`, { res: true }),
      ],
      captions: ['Same id as before. The header tells the client this is a replay.'],
      code: [['orders.service.ts', 'src/modules/orders/orders.service.ts'], ['003_create_orders.sql', 'migrations/003_create_orders.sql']],
    },
    {
      id: 'key-reuse',
      title: 'Same key, different request',
      problem: 'A buggy client reuses an Idempotency-Key for a different order. Replaying the old order would hide the bug.',
      handling: 'The API stores a <strong>hash of the request body</strong> with the key. When the hash differs it refuses with <code>409 IDEMPOTENCY_KEY_REUSED</code>.',
      subject: { order: ana, who: ana.customerEmail, note: 'Unchanged: the conflicting request created nothing.' },
      visited: { order: ['pending'], payment: [] },
      trace: [
        go(C, A, '<code>POST /orders</code>, same key, 5 mugs'),
        note(A, 'Key found, but the request hash is different'),
        go(A, C, '<span class="pill no">409</span> IDEMPOTENCY_KEY_REUSED', { res: true }),
      ],
      captions: ['Only the quantity changed, and that is enough to be rejected.'],
      code: [['orders.service.ts', 'src/modules/orders/orders.service.ts']],
    },
    {
      id: 'client-price',
      title: 'The client tries to set its own price',
      problem: 'Someone edits the request and adds a price field.',
      handling: 'The request schema is <strong>strict</strong>: unknown fields are rejected before any business logic runs. <code>400 VALIDATION_ERROR</code> names the field.',
      subject: null,
      noSubject: 'No order was created. Validation failed before the database was touched.',
      trace: [
        go(C, A, '<code>POST /orders</code> with <code>priceCents: 100</code>'),
        go(A, C, '<span class="pill no">400</span> Unrecognized key "priceCents"', { res: true }),
      ],
      captions: [''],
      code: [['orders.schemas.ts', 'src/modules/orders/orders.schemas.ts']],
    },
    {
      id: 'pay',
      title: 'Pay the order',
      problem: 'Real providers answer right away but confirm the result later, by calling your server (a webhook).',
      handling: 'The API answers <code>202 Accepted</code> with the payment <code>pending</code>. When the <strong>signed webhook</strong> arrives, it verifies the HMAC, stores the event and moves the payment to <code>succeeded</code> and the order to <code>paid</code> in <strong>one transaction</strong>.',
      subject: { order: anaPaid, who: anaPaid.customerEmail },
      visited: { order: ['pending', 'paid'], payment: ['pending', 'succeeded'] },
      trace: [
        go(C, A, `<code>POST /orders/${short(ana.id)}…/pay</code>`),
        note(A, 'Lock the order row, insert a pending payment'),
        go(A, P, `createPayment(${money(ana.totalCents, ana.currency)})`, { provider: true }),
        go(P, A, `<code>${fpId}</code>`, { provider: true, res: true }),
        go(A, C, '<span class="pill wait">202</span> payment pending', { res: true }),
        go(P, A, `webhook <code>payment.succeeded</code>, signed`, { provider: true }),
        note(A, 'Verify HMAC, insert event, payment succeeded, order paid, one transaction'),
        go(A, P, '<span class="pill ok">200</span> received', { res: true, provider: true }),
      ],
      captions: ['The response says pending on purpose: the provider has not confirmed yet.'],
      events: snapshots(byId.pay)[0].events,
      eventsCaption: 'The webhook event, stored once and applied.',
      code: [['payments.service.ts', 'src/modules/payments/payments.service.ts'], ['webhooks.service.ts', 'src/modules/webhooks/webhooks.service.ts']],
    },
    {
      id: 'duplicates',
      title: 'The provider sends the same webhook twice more',
      problem: 'Providers retry webhooks whenever they are unsure you received them. Applying each copy would charge or credit twice.',
      handling: `<code>event_id</code> is the <strong>primary key</strong> of <code>webhook_events</code>. A known event is skipped, and the provider still gets <code>200</code> so it stops retrying. The order still has <strong>one payment</strong>.`,
      subject: { order: byId.duplicates.steps[2].resBody, who: anaPaid.customerEmail },
      visited: { order: ['pending', 'paid'], payment: ['pending', 'succeeded'] },
      trace: [
        go(P, A, `same webhook <code>${paidEvent.event_id}</code>`, { provider: true }),
        note(A, 'event_id already stored: skip'),
        go(A, P, '<span class="pill ok">200</span> duplicate', { res: true, provider: true }),
        go(P, A, 'and again', { provider: true }),
        go(A, P, '<span class="pill ok">200</span> duplicate', { res: true, provider: true }),
        go(C, A, `<code>GET /orders/${short(ana.id)}…</code>`),
        go(A, C, '<span class="pill ok">200</span> 1 payment, paid', { res: true }),
      ],
      captions: [
        'A development-only endpoint that tells the simulated provider to resend its events.',
        'Second resend.',
        'One payment on the order, after three deliveries of the same event.',
      ],
      events: snapshots(byId.duplicates)[0].events,
      eventsCaption: 'Still one row: three deliveries, one stored event.',
      code: [['webhooks.service.ts', 'src/modules/webhooks/webhooks.service.ts'], ['005_create_webhook_events.sql', 'migrations/005_create_webhook_events.sql']],
    },
    {
      id: 'forged',
      title: 'Someone forges a webhook',
      problem: 'The webhook URL is public. Anyone can post a fake "payment succeeded" to it.',
      handling: 'Every webhook is signed with <strong>HMAC-SHA256</strong> over the timestamp and the raw body. The API compares signatures in constant time and rejects anything older than 5 minutes. A forgery gets <code>400 INVALID_SIGNATURE</code> and never reaches the database.',
      subject: null,
      noSubject: 'Nothing changed. The request was rejected before it reached the database.',
      trace: [
        go(P, A, 'fake <code>payment.succeeded</code>, wrong signature', { provider: true }),
        note(A, 'Recompute the HMAC: mismatch'),
        go(A, P, '<span class="pill no">400</span> INVALID_SIGNATURE', { res: true, provider: true }),
      ],
      captions: ['Sent by the capture script, pretending to be the provider.'],
      code: [['signature.ts', 'src/providers/signature.ts'], ['webhooks.routes.ts', 'src/modules/webhooks/webhooks.routes.ts']],
    },
    {
      id: 'declined',
      title: 'A card is declined',
      problem: 'A failed payment must not cancel the order or block the customer from trying again.',
      handling: 'The payment becomes <code>failed</code> with its reason, the order <strong>stays pending</strong>, and a new attempt creates a new payment. The history keeps both.',
      subject: { order: luis, who: luis.customerEmail, note: `${luis.payments.length} payments on this order: ${luis.payments.map((p) => p.status).join(', then ')}.` },
      visited: { order: ['pending', 'paid'], payment: ['pending', 'failed', 'succeeded'] },
      trace: [
        go(C, A, '<code>POST /orders</code> (1 t-shirt)'),
        go(A, C, '<span class="pill ok">201</span>', { res: true }),
        go(C, A, '<code>POST …/pay</code>'),
        go(A, C, '<span class="pill wait">202</span> pending', { res: true }),
        go(P, A, 'webhook <code>payment.failed</code>, card_declined', { provider: true }),
        note(A, 'Payment failed, order stays pending'),
        go(C, A, '<code>POST …/pay</code> again'),
        go(A, C, '<span class="pill wait">202</span> pending', { res: true }),
        go(P, A, 'webhook <code>payment.succeeded</code>', { provider: true }),
        note(A, 'Payment succeeded, order paid'),
      ],
      captions: ['', 'The simulated provider is told to decline this attempt.', 'Second attempt.'],
      code: [['payments.service.ts', 'src/modules/payments/payments.service.ts'], ['state-machine.ts', 'src/domain/state-machine.ts']],
    },
    {
      id: 'double-click',
      title: 'Two "pay" clicks at the same moment',
      problem: 'A double click sends two payment requests in parallel. Both could pass a simple "is there a payment?" check.',
      handling: 'The first request <strong>locks the order row</strong> (<code>SELECT … FOR UPDATE</code>), and a <strong>partial unique index</strong> allows only one active payment per order. The second click gets <code>409 PAYMENT_IN_PROGRESS</code>.',
      subject: { order: sofia, who: sofia.customerEmail, note: `${sofia.payments.length} payment on this order.` },
      visited: { order: ['pending', 'paid'], payment: ['pending', 'succeeded'] },
      trace: [
        go(C, A, '<code>POST /orders</code>'),
        go(A, C, '<span class="pill ok">201</span>', { res: true }),
        go(C, A, 'click 1: <code>POST …/pay</code>'),
        go(C, A, 'click 2: <code>POST …/pay</code>, same moment'),
        note(A, 'Click 1 holds the row lock; click 2 waits, then sees an active payment'),
        go(A, C, '<span class="pill wait">202</span> click 1', { res: true }),
        go(A, C, '<span class="pill no">409</span> click 2, PAYMENT_IN_PROGRESS', { res: true }),
      ],
      captions: ['', 'Sent in parallel with the next request.', 'Sent in parallel with the previous request.'],
      code: [['payments.service.ts', 'src/modules/payments/payments.service.ts'], ['004_create_payments.sql', 'migrations/004_create_payments.sql']],
    },
    {
      id: 'refund',
      title: 'Refund the first order',
      problem: 'A refund is also asynchronous, and it can fail at the provider.',
      handling: 'The payment moves to <code>refund_pending</code> and the API answers <code>202</code>. The <code>refund.succeeded</code> webhook completes it: payment and order become <code>refunded</code>. A failed refund would return the payment to <code>succeeded</code>.',
      subject: { order: anaRefunded, who: anaRefunded.customerEmail },
      visited: { order: ['pending', 'paid', 'refunded'], payment: ['pending', 'succeeded', 'refund_pending', 'refunded'] },
      trace: [
        go(C, A, `<code>POST /orders/${short(ana.id)}…/refund</code>`),
        go(A, P, 'refundPayment()', { provider: true }),
        go(A, C, '<span class="pill wait">202</span> refund_pending', { res: true }),
        go(P, A, 'webhook <code>refund.succeeded</code>', { provider: true }),
        note(A, 'Payment refunded, order refunded'),
      ],
      captions: [''],
      events: snapshots(byId.refund)[0].events,
      eventsCaption: 'Every event this order received, each applied once.',
      code: [['payments.service.ts', 'src/modules/payments/payments.service.ts'], ['webhooks.service.ts', 'src/modules/webhooks/webhooks.service.ts']],
    },
    {
      id: 'invalid',
      title: 'Try to pay an order that was refunded',
      problem: 'Without explicit rules, any status can be overwritten with any other.',
      handling: 'Allowed transitions live in one <strong>state machine</strong>, and the database also enforces valid values with <code>CHECK</code> constraints. Paying a refunded order is refused with <code>409 ORDER_NOT_PAYABLE</code>.',
      subject: { order: anaRefunded, who: anaRefunded.customerEmail, note: 'Unchanged.' },
      visited: { order: ['pending', 'paid', 'refunded'], payment: ['pending', 'succeeded', 'refund_pending', 'refunded'] },
      trace: [
        go(C, A, `<code>POST /orders/${short(ana.id)}…/pay</code>`),
        note(A, 'refunded → paid is not an allowed transition'),
        go(A, C, '<span class="pill no">409</span> ORDER_NOT_PAYABLE', { res: true }),
      ],
      captions: [''],
      code: [['state-machine.ts', 'src/domain/state-machine.ts']],
    },
  ];

  // The status shown in the index: the most significant response of each situation.
  const results = SCENARIOS.map((sc) => Math.max(...calls(byId[sc.id]).map((c) => c.status)));

  // ---------- rendering ----------

  function renderIndex(current) {
    document.getElementById('scenario-list').innerHTML = SCENARIOS.map((sc, i) => {
      const status = results[i];
      return `<li><button type="button" data-i="${i}" ${i === current ? 'aria-current="step"' : ''}>
        <span class="n">${String(i + 1).padStart(2, '0')}</span>
        <span>${esc(sc.title)}</span>
        <span class="code ${tone(status)}">${status}</span>
      </button></li>`;
    }).join('');
  }

  function renderState(sc) {
    if (!sc.subject) {
      return `<section class="state" aria-label="Order and payment state">
        <p class="state-subject">${esc(sc.noSubject)}</p>
        ${machine('Order', ORDER_STATES, [], null)}
        ${machine('Payment', PAYMENT_STATES, [], null)}
      </section>`;
    }
    const o = sc.subject.order;
    const payment = o.payments.at(-1);
    return `<section class="state" aria-label="Order and payment state">
      <p class="state-subject">Order <code>${short(o.id)}</code> for ${esc(sc.subject.who)}, ${money(o.totalCents, o.currency)}</p>
      ${machine('Order', ORDER_STATES, sc.visited.order, o.status)}
      ${machine('Payment', PAYMENT_STATES, sc.visited.payment, payment ? payment.status : null)}
      ${sc.subject.note ? `<p class="state-note">${esc(sc.subject.note)}</p>` : ''}
    </section>`;
  }

  function machine(name, states, visited, current) {
    return `<div class="machine">
      <span class="machine-name">${name}</span>
      <ul class="states">${states.map((s) => {
        const cls = s === current ? 'current' + (s === 'failed' ? ' bad' : '') : visited.includes(s) ? 'visited' : '';
        return `<li><span class="st ${cls}" ${s === current ? 'aria-current="true"' : ''}>${s}</span></li>`;
      }).join('')}</ul>
    </div>`;
  }

  function renderTrace(sc) {
    const rows = sc.trace.map((m) => {
      if (m.self !== undefined) {
        return `<li class="msg self ${m.self === P ? 'provider' : ''}"><p class="note">${m.text}</p></li>`;
      }
      const lo = Math.min(m.from, m.to), hi = Math.max(m.from, m.to);
      const left = 16.666 + lo * 33.333, width = (hi - lo) * 33.333;
      const dir = m.to > m.from ? 'right' : 'left';
      const lanes = ['Client', 'API', 'Provider'];
      return `<li class="msg ${dir} ${m.res ? 'res' : ''} ${m.provider ? 'provider' : ''}">
        <span class="label" style="left:${left + width / 2}%">${m.label}</span>
        <span class="wire" style="left:${left}%;width:${width}%" aria-hidden="true"></span>
        <span class="visually-hidden" style="position:absolute;left:-9999px">${lanes[m.from]} to ${lanes[m.to]}</span>
      </li>`;
    }).join('');
    return `<div class="trace">
      <div class="lanes" aria-hidden="true"><span>Client</span><span>API</span><span>Provider</span></div>
      <ol class="msgs"><li class="lane-mid" aria-hidden="true"></li>${rows}</ol>
    </div>`;
  }

  function headerLines(h) {
    return Object.entries(h || {}).map(([k, v]) => `<div><b>${esc(k)}:</b> ${esc(v)}</div>`).join('');
  }

  function renderExchanges(sc) {
    const raw = byId[sc.id];
    let n = 0;
    const blocks = [];
    for (const st of raw.steps) {
      const group = st.kind === 'call' ? [st] : st.kind === 'parallel' ? st.calls : [];
      for (const c of group) {
        const caption = (sc.captions || [])[n++] || '';
        blocks.push(`<article class="exchange">
          <div class="exchange-head">
            <span class="line">${esc(c.method)} ${esc(shortPath(c.path))}</span>
            <span class="pill ${tone(c.status)}">${c.status} ${reason[c.status] || ''}</span>
            ${st.kind === 'parallel' ? '<span class="parallel-tag">parallel</span>' : ''}
            ${caption ? `<span class="why">${esc(caption)}</span>` : ''}
          </div>
          <div class="pair">
            <div>
              <h4>Request</h4>
              <div class="headers">${headerLines(c.reqHeaders)}</div>
              ${c.reqBody !== undefined ? `<pre class="json">${highlight(c.reqBody)}</pre>` : '<p class="headers">No body</p>'}
            </div>
            <div>
              <h4>Response</h4>
              <div class="headers">${headerLines(c.resHeaders)}</div>
              <pre class="json">${highlight(c.resBody)}</pre>
            </div>
          </div>
        </article>`);
      }
    }
    return blocks.join('');
  }

  function renderEvidence(sc) {
    const logs = byId[sc.id].logs;
    const logHtml = logs.length
      ? logs.map((l) => {
          const extra = Object.entries(l)
            .filter(([k]) => !['time', 'level', 'event'].includes(k))
            .map(([k, v]) => `${k}=${typeof v === 'string' && /^[0-9a-f-]{36}$/.test(v) ? short(v) + '…' : v}`)
            .join(' ');
          const cls = l.event.includes('duplicate') ? 'dup' : l.level !== 'info' ? 'bad' : '';
          return `<li><span class="ev ${cls}">${esc(l.event)}</span> ${esc(extra)}</li>`;
        }).join('')
      : '<li class="empty">No log lines: the request was answered without side effects.</li>';

    const ev = sc.events;
    const table = ev
      ? `<table class="rows"><thead><tr><th>event_id</th><th>type</th><th>outcome</th></tr></thead><tbody>${ev
          .map((e) => `<tr><td>${esc(e.event_id)}</td><td>${esc(e.type)}</td><td class="ok">${esc(e.outcome)}</td></tr>`)
          .join('')}</tbody></table><p class="rows-caption">${esc(sc.eventsCaption || '')}</p>`
      : '';

    return `<div class="evidence">
      <section><h4>Server log</h4><ul class="logs">${logHtml}</ul></section>
      ${table ? `<section><h4>webhook_events table</h4>${table}</section>` : ''}
    </div>`;
  }

  function render(i, { focus = false, animate = true } = {}) {
    const sc = SCENARIOS[i];
    const prev = SCENARIOS[i - 1], next = SCENARIOS[i + 1];
    const main = document.getElementById('scenario');
    main.innerHTML = `
      <header class="scenario-head">
        <span class="count">${i + 1} of ${SCENARIOS.length}</span>
        <h2>${esc(sc.title)}</h2>
        <p class="problem">${esc(sc.problem)}</p>
        <p class="handling">${sc.handling}</p>
      </header>
      ${renderState(sc)}
      <h3 class="section-title">Who talks to whom</h3>
      ${renderTrace(sc)}
      <h3 class="section-title">Requests and responses</h3>
      ${renderExchanges(sc)}
      <h3 class="section-title">What the server recorded</h3>
      ${renderEvidence(sc)}
      <p class="code-links">Read the code: ${sc.code.map(([label, path]) => `<a href="${REPO}${path}">${esc(label)}</a>`).join('')}</p>
      <nav class="pager" aria-label="Situations">
        ${prev ? `<button type="button" data-i="${i - 1}"><small>Previous</small>${esc(prev.title)}</button>` : ''}
        ${next ? `<button type="button" class="next" data-i="${i + 1}"><small>Next</small>${esc(next.title)}</button>` : `<button type="button" class="next" data-i="0"><small>Start over</small>${esc(SCENARIOS[0].title)}</button>`}
      </nav>
      <p class="keys">Use <kbd>←</kbd> and <kbd>→</kbd> to move between situations.</p>`;

    renderIndex(i);
    if (history.replaceState) history.replaceState(null, '', '#' + sc.id);

    if (animate && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      const msgs = [...main.querySelectorAll('.msg')];
      msgs.forEach((m) => m.classList.add('enter'));
      msgs.forEach((m, k) => setTimeout(() => m.classList.remove('enter'), 90 * k + 40));
    }
    if (focus) {
      main.focus({ preventScroll: true });
      main.scrollIntoView({ block: 'start', behavior: 'smooth' });
    }
  }

  // ---------- wiring ----------

  let current = Math.max(0, SCENARIOS.findIndex((s) => '#' + s.id === location.hash));

  document.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-i]');
    if (!btn) return;
    current = Number(btn.dataset.i);
    render(current, { focus: btn.closest('.pager') !== null });
  });

  document.addEventListener('keydown', (e) => {
    if (e.target.closest('input, textarea, pre')) return;
    if (e.key === 'ArrowRight' && current < SCENARIOS.length - 1) render(++current);
    if (e.key === 'ArrowLeft' && current > 0) render(--current);
  });

  const when = new Date(DATA.capturedAt);
  document.getElementById('recording').textContent =
    `Recorded on ${when.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'America/Mexico_City' })} from the API running against PostgreSQL 16. ` +
    'This page replays those responses; nothing here calls a live server.';

  render(current, { animate: false });
})();
