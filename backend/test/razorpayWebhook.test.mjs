import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { test } from 'node:test'
import {
  WEBHOOK_PROCESSING_LEASE_MS,
  createRazorpayWebhookHandler,
  createWebhookProcessor,
} from '../controllers/razorpayWebhookController.js'
import { verifyRazorpayWebhookSignature } from '../services/razorpayService.js'

const testSecret = 'webhook-test-secret'
const refundReconciliationMessage = 'Payment refund requires manual fulfillment review.'

const makePayload = ({
  event = 'payment.authorized',
  orderId = 'order_test',
  paymentId = 'pay_test',
  amount = 2300,
  currency = 'INR',
  amountPaid,
  amountDue,
  orderStatus = 'paid',
  includePayment = true,
  paymentOrderId = orderId,
  paymentStatus = 'captured',
  paymentCaptured = true,
  paymentAmount = amount,
  paymentCurrency = currency,
} = {}) => event === 'order.paid'
  ? {
      event,
      payload: {
        order: {
          entity: {
            id: orderId,
            amount,
            amount_paid: amountPaid === undefined ? amount : amountPaid,
            amount_due: amountDue === undefined ? 0 : amountDue,
            currency,
            status: orderStatus,
          },
        },
        ...(includePayment
          ? {
              payment: {
                entity: {
                  ...(paymentId === null ? {} : { id: paymentId }),
                  entity: 'payment',
                  amount: paymentAmount,
                  currency: paymentCurrency,
                  status: paymentStatus,
                  order_id: paymentOrderId,
                  captured: paymentCaptured,
                },
              },
            }
          : {}),
      },
    }
  : { event, payload: { payment: { entity: { id: paymentId, order_id: orderId, amount, currency } } } }

const makeRefundPayload = ({
  event = 'refund.created',
  refundId = 'rfnd_test',
  paymentId = 'pay_test',
  orderId = 'order_test',
  amount = 500,
  currency = 'INR',
  paymentAmount = 2300,
  refundStatus = 'pending',
  captured = true,
} = {}) => ({
  event,
  payload: {
    refund: { entity: { id: refundId, payment_id: paymentId, amount, currency, status: refundStatus } },
    payment: { entity: { id: paymentId, order_id: orderId, amount: paymentAmount, currency, captured } },
  },
})

const sign = (body) => crypto.createHmac('sha256', testSecret).update(body).digest('hex')

const makeResponse = () => ({
  statusCode: 200,
  body: null,
  status(code) {
    this.statusCode = code
    return this
  },
  json(body) {
    this.body = body
    return this
  },
})

const makeRequest = (body, options = {}) => ({
  body,
  get(name) {
    const headers = {
      'x-razorpay-signature': Object.prototype.hasOwnProperty.call(options, 'signature') ? options.signature : sign(body),
      'x-razorpay-event-id': Object.prototype.hasOwnProperty.call(options, 'eventId') ? options.eventId : 'evt_test',
    }
    return headers[name.toLowerCase()]
  },
})

const makeFakePrisma = ({ payments = [], events = [], refunds = [], shipments = [] } = {}) => {
  const state = {
    payments: [...payments],
    events: [...events],
    refunds: [...refunds],
    nextEventId: events.reduce((highest, event) => Math.max(highest, event.id), 0) + 1,
    nextRefundId: 1,
    commerceWrites: [],
    inventoryWrites: [],
    orders: [],
    shipments: shipments.map((shipment) => ({
      submissionState: 'NOT_SUBMITTED',
      processingStartedAt: null,
      processingLeaseToken: null,
      ...shipment,
    })),
    lockOrder: [],
  }

  const matchesPayment = (payment, where) => {
    if (!payment || (where.provider !== undefined && payment.provider !== where.provider)) return false
    for (const field of ['id', 'userId', 'storeId', 'idempotencyKey', 'providerOrderId', 'providerPaymentId']) {
      if (where[field] !== undefined && payment[field] !== where[field]) return false
    }
    if (where.status?.in && !where.status.in.includes(payment.status)) return false
    if (typeof where.status === 'string' && payment.status !== where.status) return false
    return true
  }

  const matchesEvent = (event, where) => {
    if (where.id !== undefined && event.id !== where.id) return false
    if (where.status !== undefined && event.status !== where.status) return false
    if (where.provider !== undefined && event.provider !== where.provider) return false
    if (where.providerEventId !== undefined && event.providerEventId !== where.providerEventId) return false
    if (where.processingLeaseToken !== undefined && event.processingLeaseToken !== where.processingLeaseToken) return false
    if (where.processingStartedAt?.lt && !(event.processingStartedAt && event.processingStartedAt < where.processingStartedAt.lt)) return false
    return true
  }

  let transactionTail = Promise.resolve()
  const fakePrisma = {
    payment: {
      findFirst: async ({ where }) => {
        const payment = state.payments.find((candidate) => matchesPayment(candidate, where))
        return payment || null
      },
      updateMany: async ({ where, data }) => {
        const payment = state.payments.find((candidate) => matchesPayment(candidate, where))
        if (!payment) return { count: 0 }
        Object.assign(payment, data)
        return { count: 1 }
      },
      update: async ({ where, data }) => {
        const payment = state.payments.find((candidate) => candidate.id === where.id)
        if (!payment) throw new Error('missing payment')
        Object.assign(payment, data)
        return payment
      },
    },
    paymentWebhookEvent: {
      create: async ({ data }) => {
        if (state.events.some((event) => event.provider === data.provider && event.providerEventId === data.providerEventId)) {
          throw Object.assign(new Error('duplicate'), { code: 'P2002' })
        }
        const event = { id: state.nextEventId++, ...data }
        state.events.push(event)
        return event
      },
      findUnique: async ({ where }) => state.events.find((event) => event.provider === where.provider_providerEventId.provider && event.providerEventId === where.provider_providerEventId.providerEventId) || null,
      updateMany: async ({ where, data }) => {
        const baseWhere = { ...where }
        delete baseWhere.OR
        const event = state.events.find((candidate) => matchesEvent(candidate, baseWhere) && (!where.OR || where.OR.some((condition) => matchesEvent(candidate, condition))))
        if (!event) return { count: 0 }
        Object.assign(event, data)
        return { count: 1 }
      },
      update: async ({ where, data }) => {
        const event = state.events.find((candidate) => candidate.id === where.id)
        if (!event) throw new Error('missing event')
        Object.assign(event, data)
        return event
      },
    },
    paymentRefund: {
      findUnique: async ({ where }) => state.refunds.find((row) => row.razorpayRefundId === where.razorpayRefundId) ?? null,
      findMany: async ({ where }) => state.refunds.filter((row) => row.paymentId === where.paymentId
        && (!where.status || (Array.isArray(where.status.in)
          ? where.status.in.includes(row.status)
          : row.status === where.status))).map(({ id, amountPaise }) => ({ id, amountPaise })),
      create: async ({ data }) => {
        if (state.refunds.some((row) => row.razorpayRefundId === data.razorpayRefundId)) {
          throw Object.assign(new Error('duplicate refund'), { code: 'P2002' })
        }
        const row = { id: state.nextRefundId++, ...data }
        state.refunds.push(row)
        return row
      },
      update: async ({ where, data }) => {
        const row = state.refunds.find((refund) => refund.id === where.id)
        if (!row) throw new Error('missing refund')
        Object.assign(row, data)
        return row
      },
    },
    shipment: {
      updateMany: async ({ where, data }) => {
        const shipment = state.shipments.find((row) => row.orderId === where.orderId
          && (where.id === undefined || row.id === where.id)
          && (!where.status || (Array.isArray(where.status.in)
            ? where.status.in.includes(row.status)
            : where.status.not !== undefined
              ? row.status !== where.status.not
              : row.status === where.status))
          && (where.lastError === undefined || row.lastError === where.lastError)
          && (where.shiprocketOrderId === undefined || row.shiprocketOrderId === where.shiprocketOrderId)
          && (where.shiprocketShipmentId === undefined || row.shiprocketShipmentId === where.shiprocketShipmentId)
          && (where.submissionState === undefined
            || (Array.isArray(where.submissionState.in)
              ? where.submissionState.in.includes(row.submissionState)
              : where.submissionState.not !== undefined
                ? row.submissionState !== where.submissionState.not
                : row.submissionState === where.submissionState))
          && (where.processingStartedAt === undefined || row.processingStartedAt === where.processingStartedAt)
          && (where.processingLeaseToken === undefined || row.processingLeaseToken === where.processingLeaseToken))
        if (!shipment) return { count: 0 }
        Object.assign(shipment, data)
        return { count: 1 }
      },
    },
    $queryRaw: async (strings) => {
      const statement = strings.join(' ')
      if (statement.includes('FROM "Payment"')) state.lockOrder.push('Payment')
      if (statement.includes('FROM "Shipment"')) state.lockOrder.push('Shipment')
      return []
    },
    $transaction: (callback) => {
      const current = transactionTail.then(async () => {
        const snapshot = structuredClone(state)
        try {
          return await callback(fakePrisma)
        } catch (error) {
          state.payments = snapshot.payments
          state.events = snapshot.events
          state.commerceWrites = snapshot.commerceWrites
          state.inventoryWrites = snapshot.inventoryWrites
          state.orders = snapshot.orders
          state.shipments = snapshot.shipments
          state.refunds = snapshot.refunds
          throw error
        }
      })
      transactionTail = current.catch(() => {})
      return current
    },
    get state() {
      return state
    },
  }

  return fakePrisma
}

const withWebhookSecret = async (callback) => {
  const previous = process.env.RAZORPAY_WEBHOOK_SECRET
  process.env.RAZORPAY_WEBHOOK_SECRET = testSecret
  try {
    return await callback()
  } finally {
    if (previous === undefined) delete process.env.RAZORPAY_WEBHOOK_SECRET
    else process.env.RAZORPAY_WEBHOOK_SECRET = previous
  }
}

const makeProcessor = (fakePrisma) => createWebhookProcessor({
  prismaClient: fakePrisma,
  clock: () => new Date('2026-09-16T12:00:00.000Z'),
  lockCheckout: async () => {},
  finalizeOrder: async (_tx, request) => {
    fakePrisma.state.commerceWrites.push('order')
    fakePrisma.state.inventoryWrites.push('deduct')
    const order = { id: fakePrisma.state.orders.length + 1 }
    fakePrisma.state.orders.push({ ...order, idempotencyKey: request.body.idempotencyKey })
    return { order, created: true }
  },
  enqueueShipment: async (_tx, orderId) => {
    fakePrisma.state.commerceWrites.push('shipment')
    const existing = fakePrisma.state.shipments.find((shipment) => shipment.orderId === orderId)
    if (existing) return existing
    const shipment = { id: fakePrisma.state.shipments.length + 1, orderId, status: 'PENDING' }
    fakePrisma.state.shipments.push(shipment)
    return shipment
  },
})

const makeHandler = (fakePrisma) => createRazorpayWebhookHandler({ processor: makeProcessor(fakePrisma) })

const invokeRefundWebhook = async (fakePrisma, payload, eventId = 'evt_refund', signature = null) => {
  const body = Buffer.from(JSON.stringify(payload))
  const response = makeResponse()
  await makeHandler(fakePrisma)(makeRequest(body, {
    eventId,
    ...(signature === null ? {} : { signature }),
  }), response)
  return response
}

const capturedPayment = (overrides = {}) => ({
  id: 7,
  userId: 11,
  storeId: 22,
  provider: 'RAZORPAY',
  providerOrderId: 'order_test',
  providerPaymentId: null,
  orderId: null,
  status: 'CREATED',
  amount: 23,
  currency: 'INR',
  idempotencyKey: 'checkout-test-key',
  paymentAttemptKey: 'checkout-test-attempt',
  checkoutSnapshot: { total: 23, currency: 'INR' },
  ...overrides,
})

const orderPaidDetails = (overrides = {}) => ({
  eventType: 'order.paid',
  providerOrderId: 'order_test',
  providerPaymentId: 'pay_test',
  orderAmount: 2300,
  orderAmountPaid: 2300,
  orderAmountDue: 0,
  orderCurrency: 'INR',
  orderStatus: 'paid',
  orderPaymentOrderId: 'order_test',
  orderPaymentStatus: 'captured',
  orderPaymentCaptured: true,
  orderPaymentAmount: 2300,
  orderPaymentCurrency: 'INR',
  ...overrides,
})

test('valid signature is accepted', async () => withWebhookSecret(async () => {
  const fakePrisma = makeFakePrisma({ payments: [capturedPayment()] })
  const body = Buffer.from(JSON.stringify(makePayload()))
  const response = makeResponse()
  await makeHandler(fakePrisma)(makeRequest(body), response)
  assert.equal(response.statusCode, 200)
  assert.deepEqual(response.body, { received: true })
}))

test('modified body is rejected', async () => withWebhookSecret(async () => {
  const original = Buffer.from(JSON.stringify(makePayload()))
  const response = makeResponse()
  await makeHandler(makeFakePrisma())(makeRequest(Buffer.from(JSON.stringify(makePayload({ paymentId: 'pay_changed' }))), { signature: sign(original) }), response)
  assert.equal(response.statusCode, 400)
}))

test('modified signature is rejected', async () => withWebhookSecret(async () => {
  const body = Buffer.from(JSON.stringify(makePayload()))
  const response = makeResponse()
  await makeHandler(makeFakePrisma())(makeRequest(body, { signature: sign(Buffer.from('different')) }), response)
  assert.equal(response.statusCode, 400)
}))

test('missing signature is rejected', async () => withWebhookSecret(async () => {
  const body = Buffer.from(JSON.stringify(makePayload()))
  const response = makeResponse()
  await makeHandler(makeFakePrisma())(makeRequest(body, { signature: undefined }), response)
  assert.equal(response.statusCode, 400)
}))

test('missing webhook secret fails safely', async () => {
  const previous = process.env.RAZORPAY_WEBHOOK_SECRET
  delete process.env.RAZORPAY_WEBHOOK_SECRET
  try {
    assert.equal(verifyRazorpayWebhookSignature({ rawBody: Buffer.from('{}'), signature: 'bad' }), false)
  } finally {
    if (previous !== undefined) process.env.RAZORPAY_WEBHOOK_SECRET = previous
  }
})

test('incorrect signature length is rejected', async () => withWebhookSecret(async () => {
  assert.equal(verifyRazorpayWebhookSignature({ rawBody: Buffer.from('{}'), signature: 'short' }), false)
}))

test('missing event ID is rejected', async () => withWebhookSecret(async () => {
  const body = Buffer.from(JSON.stringify(makePayload()))
  const response = makeResponse()
  await makeHandler(makeFakePrisma())(makeRequest(body, { eventId: undefined }), response)
  assert.equal(response.statusCode, 400)
}))

test('valid event ID is accepted and recorded', async () => withWebhookSecret(async () => {
  const fakePrisma = makeFakePrisma({ payments: [capturedPayment()] })
  const body = Buffer.from(JSON.stringify(makePayload()))
  const response = makeResponse()
  await makeHandler(fakePrisma)(makeRequest(body, { eventId: 'evt_valid' }), response)
  assert.equal(response.statusCode, 200)
  assert.equal(fakePrisma.state.events.length, 1)
  assert.equal(fakePrisma.state.events[0].providerEventId, 'evt_valid')
}))

test('duplicate event creates only one event row', async () => {
  const fakePrisma = makeFakePrisma({ payments: [capturedPayment()] })
  const processor = createWebhookProcessor({ prismaClient: fakePrisma, clock: () => new Date('2026-09-16T12:00:00.000Z') })
  await processor.receive({ providerEventId: 'evt_duplicate', eventType: 'payment.authorized', providerOrderId: 'order_test', providerPaymentId: 'pay_test', amount: 2300, currency: 'INR' })
  await processor.receive({ providerEventId: 'evt_duplicate', eventType: 'payment.authorized', providerOrderId: 'order_test', providerPaymentId: 'pay_test', amount: 2300, currency: 'INR' })
  assert.equal(fakePrisma.state.events.length, 1)
})

test('concurrent duplicate delivery creates one event row', async () => {
  const fakePrisma = makeFakePrisma({ payments: [capturedPayment()] })
  const processor = createWebhookProcessor({ prismaClient: fakePrisma, clock: () => new Date('2026-09-16T12:00:00.000Z') })
  await Promise.all(Array.from({ length: 10 }, () => processor.receive({ providerEventId: 'evt_concurrent', eventType: 'payment.authorized', providerOrderId: 'order_test', providerPaymentId: 'pay_test', amount: 2300, currency: 'INR' })))
  assert.equal(fakePrisma.state.events.length, 1)
})

test('local Payment resolves by provider order reference first', async () => {
  const fakePrisma = makeFakePrisma({ payments: [{ id: 7, provider: 'RAZORPAY', providerOrderId: 'order_test', providerPaymentId: 'pay_test' }] })
  await createWebhookProcessor({ prismaClient: fakePrisma }).receive({ providerEventId: 'evt_order_lookup', eventType: 'payment.authorized', providerOrderId: 'order_test', providerPaymentId: 'pay_test' })
  assert.equal(fakePrisma.state.events[0].paymentId, 7)
})

test('local Payment resolves by provider payment reference as fallback', async () => {
  const fakePrisma = makeFakePrisma({ payments: [{ id: 8, provider: 'RAZORPAY', providerOrderId: null, providerPaymentId: 'pay_test' }] })
  await createWebhookProcessor({ prismaClient: fakePrisma }).receive({ providerEventId: 'evt_payment_lookup', eventType: 'payment.authorized', providerPaymentId: 'pay_test' })
  assert.equal(fakePrisma.state.events[0].paymentId, 8)
})

test('unknown provider object is rejected without creating a Payment', async () => {
  const fakePrisma = makeFakePrisma()
  await assert.rejects(
    createWebhookProcessor({ prismaClient: fakePrisma }).receive({ providerEventId: 'evt_unknown', eventType: 'payment.failed', providerOrderId: 'order_unknown' }),
  )
  assert.equal(fakePrisma.state.events[0].paymentId, null)
  assert.equal(fakePrisma.state.events[0].status, 'FAILED')
  assert.equal(fakePrisma.state.payments.length, 0)
})

test('cross-provider object is not associated', async () => {
  const fakePrisma = makeFakePrisma({ payments: [{ id: 9, provider: 'OTHER', providerOrderId: 'order_other', providerPaymentId: 'pay_other' }] })
  await assert.rejects(
    createWebhookProcessor({ prismaClient: fakePrisma }).receive({ providerEventId: 'evt_cross_provider', eventType: 'payment.failed', providerOrderId: 'order_other', providerPaymentId: 'pay_other' }),
  )
  assert.equal(fakePrisma.state.events[0].paymentId, null)
  assert.equal(fakePrisma.state.events[0].status, 'FAILED')
})

test('PROCESSED event is not processed again', async () => {
  const fakePrisma = makeFakePrisma({ events: [{ id: 1, provider: 'RAZORPAY', providerEventId: 'evt_processed', eventType: 'payment.authorized', paymentId: null, status: 'PROCESSED', processedAt: new Date() }] })
  const result = await createWebhookProcessor({ prismaClient: fakePrisma }).receive({ providerEventId: 'evt_processed', eventType: 'payment.authorized' })
  assert.equal(result.processed, false)
  assert.equal(fakePrisma.state.events[0].status, 'PROCESSED')
})

test('REJECTED event is acknowledged without being processed again', async () => {
  const fakePrisma = makeFakePrisma({
    events: [{
      id: 1,
      provider: 'RAZORPAY',
      providerEventId: 'evt_rejected',
      eventType: 'payment.captured',
      paymentId: 7,
      status: 'REJECTED',
      rejectionReason: 'FULL_REFUND_PRECEDED_CAPTURE',
    }],
  })
  const result = await createWebhookProcessor({ prismaClient: fakePrisma }).receive({
    providerEventId: 'evt_rejected',
    eventType: 'payment.captured',
  })
  assert.equal(result.processed, false)
  assert.equal(fakePrisma.state.events[0].status, 'REJECTED')
  assert.equal(fakePrisma.state.events[0].rejectionReason, 'FULL_REFUND_PRECEDED_CAPTURE')
})

test('fresh PROCESSING event is not processed again', async () => {
  const now = new Date('2026-09-16T12:00:00.000Z')
  const fakePrisma = makeFakePrisma({ events: [{ id: 1, provider: 'RAZORPAY', providerEventId: 'evt_processing', eventType: 'payment.authorized', paymentId: null, status: 'PROCESSING', processingStartedAt: new Date(now.getTime() - WEBHOOK_PROCESSING_LEASE_MS + 1) }] })
  const result = await createWebhookProcessor({ prismaClient: fakePrisma, clock: () => now }).receive({ providerEventId: 'evt_processing', eventType: 'payment.authorized' })
  assert.equal(result.processed, false)
  assert.equal(fakePrisma.state.events[0].status, 'PROCESSING')
})

test('stale PROCESSING event can be reclaimed', async () => {
  const now = new Date('2026-09-16T12:00:00.000Z')
  const fakePrisma = makeFakePrisma({
    payments: [capturedPayment()],
    events: [{ id: 1, provider: 'RAZORPAY', providerEventId: 'evt_stale', eventType: 'payment.authorized', paymentId: 7, status: 'PROCESSING', processingStartedAt: new Date(now.getTime() - WEBHOOK_PROCESSING_LEASE_MS - 1) }],
  })
  const result = await createWebhookProcessor({ prismaClient: fakePrisma, clock: () => now }).receive({
    providerEventId: 'evt_stale',
    eventType: 'payment.authorized',
    providerOrderId: 'order_test',
    providerPaymentId: 'pay_test',
    amount: 2300,
    currency: 'INR',
  })
  assert.equal(result.processed, true)
  assert.equal(fakePrisma.state.events[0].status, 'PROCESSED')
})

test('reclaimed lease prevents the original worker from completing', async () => {
  const staleAt = new Date('2026-09-16T12:00:00.000Z')
  const freshAt = new Date(staleAt.getTime() + WEBHOOK_PROCESSING_LEASE_MS + 1)
  const fakePrisma = makeFakePrisma({ payments: [capturedPayment()] })
  let releaseWorkerA
  let workerAClaimed
  const workerAClaimedPromise = new Promise((resolve) => { workerAClaimed = resolve })
  const workerAReleasePromise = new Promise((resolve) => { releaseWorkerA = resolve })
  const workerA = createWebhookProcessor({
    prismaClient: fakePrisma,
    clock: () => staleAt,
    afterClaimed: async () => {
      workerAClaimed()
      await workerAReleasePromise
    },
  })
  const workerB = createWebhookProcessor({ prismaClient: fakePrisma, clock: () => freshAt })

  const workerAResultPromise = workerA.receive({
    providerEventId: 'evt_lease_race',
    eventType: 'payment.authorized',
    providerOrderId: 'order_test',
    providerPaymentId: 'pay_test',
    amount: 2300,
    currency: 'INR',
  })
  await workerAClaimedPromise
  const leaseTokenA = fakePrisma.state.events[0].processingLeaseToken
  const workerBResult = await workerB.receive({
    providerEventId: 'evt_lease_race',
    eventType: 'payment.authorized',
    providerOrderId: 'order_test',
    providerPaymentId: 'pay_test',
    amount: 2300,
    currency: 'INR',
  })
  const leaseTokenB = fakePrisma.state.events[0].processingLeaseToken
  releaseWorkerA()
  const workerAResult = await workerAResultPromise

  assert.notEqual(leaseTokenA, leaseTokenB)
  assert.equal(workerBResult.processed, true)
  assert.equal(workerAResult.processed, false)
  assert.equal(fakePrisma.state.events[0].status, 'PROCESSED')
  assert.equal(fakePrisma.state.events[0].processingLeaseToken, leaseTokenB)
})

test('authorization webhook updates matching Payment without creating commerce state', async () => {
  const fakePrisma = makeFakePrisma({ payments: [capturedPayment()] })
  await createWebhookProcessor({ prismaClient: fakePrisma }).receive({
    providerEventId: 'evt_authorized',
    eventType: 'payment.authorized',
    providerOrderId: 'order_test',
    providerPaymentId: 'pay_test',
    amount: 2300,
    currency: 'INR',
  })
  assert.equal(fakePrisma.state.commerceWrites.length, 0)
  assert.equal(fakePrisma.state.payments[0].status, 'AUTHORIZED')
  assert.equal(fakePrisma.state.payments[0].providerPaymentId, 'pay_test')
  assert.equal(fakePrisma.state.events[0].status, 'PROCESSED')
})

test('unmatched authorization webhook is marked failed and not silently processed', async () => withWebhookSecret(async () => {
  const fakePrisma = makeFakePrisma()
  const body = Buffer.from(JSON.stringify(makePayload({ event: 'payment.authorized' })))
  const response = makeResponse()

  await makeHandler(fakePrisma)(makeRequest(body, { eventId: 'evt_unmatched_authorized' }), response)

  assert.equal(response.statusCode, 400)
  assert.equal(fakePrisma.state.events[0].status, 'FAILED')
  assert.equal(fakePrisma.state.events[0].paymentId, null)
}))

test('payment failed webhook moves CREATED Payment to FAILED without commerce side effects', async () => withWebhookSecret(async () => {
  const fakePrisma = makeFakePrisma({ payments: [capturedPayment()] })
  const body = Buffer.from(JSON.stringify(makePayload({ event: 'payment.failed' })))
  const response = makeResponse()

  await makeHandler(fakePrisma)(makeRequest(body, { eventId: 'evt_failed' }), response)

  assert.equal(response.statusCode, 200)
  assert.equal(fakePrisma.state.payments[0].status, 'FAILED')
  assert.equal(fakePrisma.state.payments[0].providerPaymentId, 'pay_test')
  assert.equal(fakePrisma.state.events[0].status, 'PROCESSED')
  assert.equal(fakePrisma.state.orders.length, 0)
  assert.equal(fakePrisma.state.shipments.length, 0)
}))

test('payment failed webhook cannot regress authorized, captured, or refunded Payment', async (t) => {
  for (const status of ['AUTHORIZED', 'CAPTURED', 'REFUNDED']) {
    await t.test(status, async () => withWebhookSecret(async () => {
      const fakePrisma = makeFakePrisma({
        payments: [capturedPayment({ status, providerPaymentId: 'pay_test', orderId: status === 'REFUNDED' ? 1 : null })],
      })
      const body = Buffer.from(JSON.stringify(makePayload({ event: 'payment.failed' })))
      const response = makeResponse()

      await makeHandler(fakePrisma)(makeRequest(body, { eventId: `evt_failed_${status}` }), response)

      assert.equal(response.statusCode, 200)
      assert.equal(fakePrisma.state.payments[0].status, status)
      assert.equal(fakePrisma.state.events[0].status, 'PROCESSED')
    }))
  }
})

test('payment failed after COD wins cannot modify COD winner or create commerce side effects', async () => withWebhookSecret(async () => {
  const razorpayPayment = capturedPayment()
  const codPayment = {
    id: 8,
    userId: 11,
    storeId: 22,
    provider: 'COD',
    status: 'PENDING_COLLECTION',
    idempotencyKey: razorpayPayment.idempotencyKey,
    paymentAttemptKey: 'cod_checkout-test-key',
    orderId: 41,
  }
  const fakePrisma = makeFakePrisma({ payments: [razorpayPayment, codPayment] })
  const body = Buffer.from(JSON.stringify(makePayload({ event: 'payment.failed' })))
  const response = makeResponse()

  await makeHandler(fakePrisma)(makeRequest(body, { eventId: 'evt_failed_after_cod' }), response)

  assert.equal(response.statusCode, 200)
  assert.equal(codPayment.status, 'PENDING_COLLECTION')
  assert.equal(codPayment.orderId, 41)
  assert.equal(fakePrisma.state.orders.length, 0)
  assert.equal(fakePrisma.state.inventoryWrites.length, 0)
  assert.equal(fakePrisma.state.shipments.length, 0)
  assert.equal(fakePrisma.state.events[0].status, 'PROCESSED')
}))

test('order paid webhook creates and captures an otherwise unresolved matching Payment once', async () => withWebhookSecret(async () => {
  const fakePrisma = makeFakePrisma({ payments: [capturedPayment()] })
  const body = Buffer.from(JSON.stringify(makePayload({ event: 'order.paid' })))
  const handler = makeHandler(fakePrisma)
  const firstResponse = makeResponse()
  await handler(makeRequest(body, { eventId: 'evt_order_paid' }), firstResponse)

  assert.equal(firstResponse.statusCode, 200)
  assert.equal(fakePrisma.state.payments[0].status, 'CAPTURED')
  assert.equal(fakePrisma.state.payments[0].orderId, 1)
  assert.equal(fakePrisma.state.payments[0].providerPaymentId, 'pay_test')
  assert.equal(fakePrisma.state.orders.length, 1)
  assert.equal(fakePrisma.state.shipments.length, 1)
  assert.equal(fakePrisma.state.events[0].providerEventId, 'evt_order_paid')

  const duplicateResponse = makeResponse()
  await handler(makeRequest(body, { eventId: 'evt_order_paid' }), duplicateResponse)
  assert.equal(duplicateResponse.statusCode, 200)
  assert.equal(fakePrisma.state.orders.length, 1)
  assert.equal(fakePrisma.state.shipments.length, 1)
}))

test('order paid rejects partial, mismatched, or missing provider evidence', async (t) => {
  for (const [name, overrides, expectedFailureReason] of [
    ['partial payment', { amountPaid: 2299 }],
    ['amount mismatch', { amount: 2299 }],
    ['currency mismatch', { currency: 'USD' }],
    ['non-zero amount due', { amountDue: 1 }],
    ['order status is not paid', { orderStatus: 'created' }],
    ['missing payment entity', { includePayment: false }, 'MISSING_PAYMENT_ENTITY'],
    ['missing payment ID', { paymentId: '' }, 'MISSING_PAYMENT_ID'],
    ['mismatched payment order ID', { paymentOrderId: 'order_other' }],
    ['payment status is not captured', { paymentStatus: 'authorized' }],
    ['payment is not captured', { paymentCaptured: false }],
    ['payment amount mismatch', { paymentAmount: 2299 }],
    ['payment currency mismatch', { paymentCurrency: 'USD' }],
  ]) {
    await t.test(name, async () => withWebhookSecret(async () => {
      const fakePrisma = makeFakePrisma({ payments: [capturedPayment()] })
      const body = Buffer.from(JSON.stringify(makePayload({ event: 'order.paid', ...overrides })))
      const response = makeResponse()

      await makeHandler(fakePrisma)(makeRequest(body, { eventId: `evt_${name}` }), response)

      assert.equal(response.statusCode, 400)
      assert.equal(fakePrisma.state.payments[0].status, 'CREATED')
      assert.equal(fakePrisma.state.payments[0].providerPaymentId, null)
      assert.equal(fakePrisma.state.orders.length, 0)
      assert.equal(fakePrisma.state.inventoryWrites.length, 0)
      assert.equal(fakePrisma.state.shipments.length, 0)
      assert.equal(fakePrisma.state.events.length, 1)
      assert.equal(fakePrisma.state.events[0].status, 'FAILED')
      assert.equal(fakePrisma.state.events[0].providerEventId, `evt_${name}`)
      assert.equal(fakePrisma.state.events[0].eventType, 'order.paid')
      assert.equal(fakePrisma.state.events[0].paymentId, expectedFailureReason ? null : 7)
      if (expectedFailureReason) {
        assert.equal(fakePrisma.state.events[0].lastError, expectedFailureReason)
        assert.deepEqual(fakePrisma.state.events[0].reconciliationDetails, {
          providerOrderId: 'order_test',
          providerPaymentId: null,
          validationFailureReason: expectedFailureReason,
        })
      }
    }))
  }

  await t.test('missing required order fields', async () => withWebhookSecret(async () => {
    const fakePrisma = makeFakePrisma({ payments: [capturedPayment()] })
    const body = Buffer.from(JSON.stringify({
      event: 'order.paid',
      payload: { order: { entity: { id: 'order_test' } } },
    }))
    const response = makeResponse()

    await makeHandler(fakePrisma)(makeRequest(body, { eventId: 'evt_order_paid_missing_evidence' }), response)

    assert.equal(response.statusCode, 400)
    assert.equal(fakePrisma.state.orders.length, 0)
    assert.equal(fakePrisma.state.shipments.length, 0)
    assert.equal(fakePrisma.state.events[0].status, 'FAILED')
    assert.equal(fakePrisma.state.events[0].eventType, 'order.paid')
    assert.equal(fakePrisma.state.events[0].paymentId, null)
  }))
})

test('malformed signed order.paid audit is idempotent without a local Payment', async () => withWebhookSecret(async () => {
  const fakePrisma = makeFakePrisma()
  const body = Buffer.from(JSON.stringify(makePayload({
    event: 'order.paid',
    includePayment: false,
  })))
  const handler = makeHandler(fakePrisma)

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = makeResponse()
    await handler(makeRequest(body, { eventId: 'evt_malformed_order_paid' }), response)
    assert.equal(response.statusCode, 400)
  }

  assert.equal(fakePrisma.state.events.length, 1)
  assert.equal(fakePrisma.state.events[0].providerEventId, 'evt_malformed_order_paid')
  assert.equal(fakePrisma.state.events[0].eventType, 'order.paid')
  assert.equal(fakePrisma.state.events[0].paymentId, null)
  assert.equal(fakePrisma.state.events[0].status, 'FAILED')
  assert.equal(fakePrisma.state.events[0].lastError, 'MISSING_PAYMENT_ENTITY')
  assert.deepEqual(fakePrisma.state.events[0].reconciliationDetails, {
    providerOrderId: 'order_test',
    providerPaymentId: null,
    validationFailureReason: 'MISSING_PAYMENT_ENTITY',
  })
  assert.equal(fakePrisma.state.payments.length, 0)
  assert.equal(fakePrisma.state.orders.length, 0)
  assert.equal(fakePrisma.state.inventoryWrites.length, 0)
  assert.equal(fakePrisma.state.shipments.length, 0)
}))

test('order paid rejects a Payment ID that conflicts with local provider evidence', async (t) => {
  await t.test('existing provider Payment ID differs', async () => withWebhookSecret(async () => {
    const localPayment = capturedPayment({ providerPaymentId: 'pay_existing' })
    const fakePrisma = makeFakePrisma({ payments: [localPayment] })
    const body = Buffer.from(JSON.stringify(makePayload({ event: 'order.paid' })))
    const response = makeResponse()

    await makeHandler(fakePrisma)(makeRequest(body, { eventId: 'evt_order_paid_payment_id_conflict' }), response)

    assert.equal(response.statusCode, 400)
    assert.equal(localPayment.status, 'CREATED')
    assert.equal(localPayment.providerPaymentId, 'pay_existing')
    assert.equal(fakePrisma.state.orders.length, 0)
    assert.equal(fakePrisma.state.inventoryWrites.length, 0)
    assert.equal(fakePrisma.state.shipments.length, 0)
    assert.deepEqual(fakePrisma.state.events[0].reconciliationDetails, {
      providerOrderId: 'order_test',
      providerPaymentId: 'pay_test',
      validationFailureReason: 'INVALID_ORDER_PAID_EVIDENCE',
    })
  }))

  await t.test('provider Payment ID belongs to a different local Payment', async () => withWebhookSecret(async () => {
    const localPayment = capturedPayment()
    const otherPayment = capturedPayment({
      id: 8,
      providerOrderId: 'order_other',
      providerPaymentId: 'pay_test',
    })
    const fakePrisma = makeFakePrisma({ payments: [localPayment, otherPayment] })
    const body = Buffer.from(JSON.stringify(makePayload({ event: 'order.paid' })))
    const response = makeResponse()

    await makeHandler(fakePrisma)(makeRequest(body, { eventId: 'evt_order_paid_ambiguous_payment_id' }), response)

    assert.equal(response.statusCode, 400)
    assert.equal(localPayment.status, 'CREATED')
    assert.equal(localPayment.providerPaymentId, null)
    assert.equal(fakePrisma.state.orders.length, 0)
    assert.equal(fakePrisma.state.inventoryWrites.length, 0)
    assert.equal(fakePrisma.state.shipments.length, 0)
    assert.equal(fakePrisma.state.events[0].providerEventId, 'evt_order_paid_ambiguous_payment_id')
    assert.equal(fakePrisma.state.events[0].reconciliationDetails.providerPaymentId, 'pay_test')
  }))
})

test('capture after order paid preserves one Order and shipment and fills provider payment ID', async () => withWebhookSecret(async () => {
  const fakePrisma = makeFakePrisma({ payments: [capturedPayment()] })
  const processor = makeProcessor(fakePrisma)

  await processor.receive({
    providerEventId: 'evt_order_paid_first',
    ...orderPaidDetails(),
  })
  await processor.receive({
    providerEventId: 'evt_capture_after_order_paid',
    eventType: 'payment.captured',
    providerOrderId: 'order_test',
    providerPaymentId: 'pay_test',
    amount: 2300,
    currency: 'INR',
  })

  assert.equal(fakePrisma.state.payments[0].status, 'CAPTURED')
  assert.equal(fakePrisma.state.payments[0].providerPaymentId, 'pay_test')
  assert.equal(fakePrisma.state.orders.length, 1)
  assert.equal(fakePrisma.state.shipments.length, 1)
}))

test('distinct order paid event IDs for one provider order produce one Order, inventory deduction, and shipment', async () => withWebhookSecret(async () => {
  const fakePrisma = makeFakePrisma({ payments: [capturedPayment()] })
  const processor = makeProcessor(fakePrisma)
  const details = orderPaidDetails()

  await processor.receive({ providerEventId: 'evt_order_paid_a', ...details })
  await processor.receive({ providerEventId: 'evt_order_paid_b', ...details })

  assert.equal(fakePrisma.state.orders.length, 1)
  assert.equal(fakePrisma.state.inventoryWrites.length, 1)
  assert.equal(fakePrisma.state.shipments.length, 1)
}))

test('order paid after COD wins is rejected without creating or fulfilling another Order', async () => withWebhookSecret(async () => {
  const razorpayPayment = capturedPayment()
  const codPayment = {
    id: 8,
    userId: 11,
    storeId: 22,
    provider: 'COD',
    status: 'PENDING_COLLECTION',
    idempotencyKey: razorpayPayment.idempotencyKey,
    paymentAttemptKey: 'cod_checkout-test-key',
    orderId: 41,
  }
  const fakePrisma = makeFakePrisma({ payments: [razorpayPayment, codPayment] })
  const body = Buffer.from(JSON.stringify(makePayload({ event: 'order.paid' })))
  const response = makeResponse()

  await makeHandler(fakePrisma)(makeRequest(body, { eventId: 'evt_late_order_paid' }), response)

  const event = fakePrisma.state.events.find((entry) => entry.providerEventId === 'evt_late_order_paid')
  assert.equal(response.statusCode, 200)
  assert.equal(event.status, 'REJECTED')
  assert.equal(event.rejectionReason, 'LATE_RAZORPAY_PAYMENT_AFTER_COD')
  assert.equal(razorpayPayment.status, 'CAPTURED')
  assert.equal(fakePrisma.state.orders.length, 0)
  assert.equal(fakePrisma.state.shipments.length, 0)
  assert.deepEqual(fakePrisma.state.commerceWrites, [])
}))

test('order paid cannot reopen a refunded local Payment', async () => withWebhookSecret(async () => {
  const refundedPayment = capturedPayment({
    status: 'REFUNDED',
    providerPaymentId: 'pay_test',
    orderId: 44,
  })
  const fakePrisma = makeFakePrisma({ payments: [refundedPayment] })
  const response = makeResponse()
  const body = Buffer.from(JSON.stringify(makePayload({ event: 'order.paid' })))

  await makeHandler(fakePrisma)(makeRequest(body, { eventId: 'evt_order_paid_after_refund' }), response)

  assert.equal(response.statusCode, 400)
  assert.equal(refundedPayment.status, 'REFUNDED')
  assert.equal(refundedPayment.orderId, 44)
  assert.equal(refundedPayment.providerPaymentId, 'pay_test')
  assert.equal(fakePrisma.state.events[0].providerEventId, 'evt_order_paid_after_refund')
  assert.deepEqual(fakePrisma.state.events[0].reconciliationDetails, {
    providerOrderId: 'order_test',
    providerPaymentId: 'pay_test',
    validationFailureReason: 'INVALID_ORDER_PAID_EVIDENCE',
  })
  assert.equal(fakePrisma.state.orders.length, 0)
  assert.equal(fakePrisma.state.inventoryWrites.length, 0)
  assert.equal(fakePrisma.state.shipments.length, 0)
}))

test('signed captured webhook validates and captures the matching Payment once', async () => withWebhookSecret(async () => {
  const fakePrisma = makeFakePrisma({ payments: [capturedPayment()] })
  const body = Buffer.from(JSON.stringify(makePayload({ event: 'payment.captured' })))
  const response = makeResponse()

  await makeHandler(fakePrisma)(makeRequest(body, { eventId: 'evt_captured' }), response)

  assert.equal(response.statusCode, 200)
  assert.equal(fakePrisma.state.payments[0].status, 'CAPTURED')
  assert.equal(fakePrisma.state.payments[0].providerPaymentId, 'pay_test')
  assert.equal(fakePrisma.state.payments[0].orderId, 1)
  assert.equal(fakePrisma.state.orders.length, 1)
  assert.equal(fakePrisma.state.shipments.length, 1)
  assert.deepEqual(fakePrisma.state.commerceWrites, ['order', 'shipment'])
}))

test('fully refunded capture is durably rejected and duplicate delivery is acknowledged without side effects', async () => withWebhookSecret(async () => {
  const fakePrisma = makeFakePrisma({
    payments: [capturedPayment({ status: 'REFUNDED', providerPaymentId: 'pay_test' })],
    refunds: [{
      id: 1,
      paymentId: 7,
      razorpayRefundId: 'rfnd_full',
      amountPaise: 2300,
      currency: 'INR',
      status: 'PROCESSED',
      processedAt: new Date(),
    }],
  })
  const body = Buffer.from(JSON.stringify(makePayload({ event: 'payment.captured' })))
  const handler = makeHandler(fakePrisma)
  const firstResponse = makeResponse()
  await handler(makeRequest(body, { eventId: 'evt_refunded_capture' }), firstResponse)

  assert.equal(firstResponse.statusCode, 200)
  assert.deepEqual(firstResponse.body, { received: true })
  assert.equal(fakePrisma.state.events[0].status, 'REJECTED')
  assert.equal(fakePrisma.state.events[0].rejectionReason, 'FULL_REFUND_PRECEDED_CAPTURE')
  assert.equal(fakePrisma.state.events[0].processedAt, null)
  assert.equal(fakePrisma.state.payments[0].status, 'REFUNDED')
  assert.equal(fakePrisma.state.payments[0].orderId, null)
  assert.equal(fakePrisma.state.orders.length, 0)
  assert.equal(fakePrisma.state.shipments.length, 0)
  assert.deepEqual(fakePrisma.state.commerceWrites, [])

  const paymentLockCount = fakePrisma.state.lockOrder.filter((lock) => lock === 'Payment').length
  const duplicateResponse = makeResponse()
  await handler(makeRequest(body, { eventId: 'evt_refunded_capture' }), duplicateResponse)
  assert.equal(duplicateResponse.statusCode, 200)
  assert.equal(fakePrisma.state.events.length, 1)
  assert.equal(fakePrisma.state.events[0].status, 'REJECTED')
  assert.equal(fakePrisma.state.payments[0].status, 'REFUNDED')
  assert.equal(fakePrisma.state.orders.length, 0)
  assert.equal(fakePrisma.state.shipments.length, 0)
  assert.deepEqual(fakePrisma.state.commerceWrites, [])
  assert.equal(fakePrisma.state.lockOrder.filter((lock) => lock === 'Payment').length, paymentLockCount)
}))

test('partial and pending refunds do not receive terminal capture acknowledgement', async (t) => {
  for (const [name, refund] of [
    ['partial processed refund', { amountPaise: 500, status: 'PROCESSED' }],
    ['pending full refund', { amountPaise: 2300, status: 'PENDING' }],
  ]) {
    await t.test(name, async () => withWebhookSecret(async () => {
      const fakePrisma = makeFakePrisma({
        payments: [capturedPayment({ status: 'REFUNDED', providerPaymentId: 'pay_test' })],
        refunds: [{ id: 1, paymentId: 7, ...refund }],
      })
      const response = makeResponse()
      const body = Buffer.from(JSON.stringify(makePayload({ event: 'payment.captured' })))
      await makeHandler(fakePrisma)(makeRequest(body, { eventId: `evt_${name}` }), response)

      assert.equal(response.statusCode, 400)
      assert.equal(fakePrisma.state.events[0].status, 'FAILED')
      assert.equal(fakePrisma.state.events[0].rejectionReason, null)
      assert.equal(fakePrisma.state.payments[0].status, 'REFUNDED')
      assert.equal(fakePrisma.state.orders.length, 0)
      assert.equal(fakePrisma.state.shipments.length, 0)
    }))
  }
})

test('late authorization after refund is durably superseded without reopening Payment', async () => withWebhookSecret(async () => {
  const refundedPayment = capturedPayment({
    status: 'REFUNDED',
    providerPaymentId: null,
    orderId: 44,
  })
  const fakePrisma = makeFakePrisma({ payments: [refundedPayment] })
  const body = Buffer.from(JSON.stringify(makePayload({ event: 'payment.authorized' })))
  const response = makeResponse()

  await makeHandler(fakePrisma)(makeRequest(body, { eventId: 'evt_authorized_after_refund' }), response)

  const event = fakePrisma.state.events.find((entry) => entry.providerEventId === 'evt_authorized_after_refund')
  assert.equal(response.statusCode, 200)
  assert.equal(event.status, 'REJECTED')
  assert.equal(event.rejectionReason, 'REFUND_PRECEDED_AUTHORIZATION')
  assert.equal(refundedPayment.status, 'REFUNDED')
  assert.equal(refundedPayment.providerPaymentId, 'pay_test')
  assert.equal(refundedPayment.orderId, 44)
  assert.deepEqual(fakePrisma.state.orders, [])
  assert.equal(fakePrisma.state.shipments.length, 0)
}))

test('authorization after refund with a conflicting provider Payment ID is rejected, not silently superseded', async () => withWebhookSecret(async () => {
  const refundedPayment = capturedPayment({
    status: 'REFUNDED',
    providerPaymentId: 'pay_other',
    orderId: 44,
  })
  const fakePrisma = makeFakePrisma({ payments: [refundedPayment] })
  const body = Buffer.from(JSON.stringify(makePayload({
    event: 'payment.authorized',
    paymentId: 'pay_test',
  })))
  const response = makeResponse()

  await makeHandler(fakePrisma)(makeRequest(body, { eventId: 'evt_authorized_conflict_after_refund' }), response)

  assert.equal(response.statusCode, 400)
  assert.equal(fakePrisma.state.events[0].status, 'FAILED')
  assert.equal(refundedPayment.status, 'REFUNDED')
  assert.equal(refundedPayment.providerPaymentId, 'pay_other')
}))

test('late Razorpay authorization after COD wins is rejected for manual review', async () => withWebhookSecret(async () => {
  const razorpayPayment = capturedPayment()
  const codPayment = {
    id: 8,
    userId: 11,
    storeId: 22,
    provider: 'COD',
    status: 'PENDING_COLLECTION',
    idempotencyKey: razorpayPayment.idempotencyKey,
    paymentAttemptKey: 'cod_checkout-test-key',
    orderId: 41,
  }
  const fakePrisma = makeFakePrisma({ payments: [razorpayPayment, codPayment] })
  const body = Buffer.from(JSON.stringify(makePayload({ event: 'payment.authorized' })))
  const response = makeResponse()
  await makeHandler(fakePrisma)(makeRequest(body, { eventId: 'evt_late_authorization' }), response)

  const event = fakePrisma.state.events.find((entry) => entry.providerEventId === 'evt_late_authorization')
  assert.equal(response.statusCode, 200)
  assert.equal(event.status, 'REJECTED')
  assert.equal(event.rejectionReason, 'LATE_RAZORPAY_PAYMENT_AFTER_COD')
  assert.equal(razorpayPayment.status, 'AUTHORIZED')
  assert.equal(razorpayPayment.providerPaymentId, 'pay_test')
  assert.deepEqual(event.reconciliationDetails, {
    providerOrderId: 'order_test',
    providerPaymentId: 'pay_test',
    amountPaise: 2300,
    currency: 'INR',
  })
  assert.equal(event.providerEventId, 'evt_late_authorization')
  assert.equal(event.paymentId, razorpayPayment.id)
  assert.deepEqual(fakePrisma.state.commerceWrites, [])
  assert.deepEqual(fakePrisma.state.orders, [])
  assert.deepEqual(fakePrisma.state.shipments, [])
}))

test('late Razorpay capture after COD wins cannot create a second order or deduct inventory', async () => withWebhookSecret(async () => {
  const razorpayPayment = capturedPayment()
  const codPayment = {
    id: 8,
    userId: 11,
    storeId: 22,
    provider: 'COD',
    status: 'PENDING_COLLECTION',
    idempotencyKey: razorpayPayment.idempotencyKey,
    paymentAttemptKey: 'cod_checkout-test-key',
    orderId: 41,
  }
  const fakePrisma = makeFakePrisma({ payments: [razorpayPayment, codPayment] })
  const body = Buffer.from(JSON.stringify(makePayload({ event: 'payment.captured' })))
  const response = makeResponse()
  await makeHandler(fakePrisma)(makeRequest(body, { eventId: 'evt_late_capture' }), response)

  const event = fakePrisma.state.events.find((entry) => entry.providerEventId === 'evt_late_capture')
  assert.equal(response.statusCode, 200)
  assert.equal(event.status, 'REJECTED')
  assert.equal(event.rejectionReason, 'LATE_RAZORPAY_PAYMENT_AFTER_COD')
  assert.equal(razorpayPayment.status, 'CAPTURED')
  assert.equal(razorpayPayment.providerPaymentId, 'pay_test')
  assert.deepEqual(event.reconciliationDetails, {
    providerOrderId: 'order_test',
    providerPaymentId: 'pay_test',
    amountPaise: 2300,
    currency: 'INR',
  })
  assert.equal(event.providerEventId, 'evt_late_capture')
  assert.equal(event.paymentId, razorpayPayment.id)
  assert.deepEqual(fakePrisma.state.commerceWrites, [])
  assert.deepEqual(fakePrisma.state.orders, [])
  assert.deepEqual(fakePrisma.state.shipments, [])
}))

test('invalid capture references, amount, and currency are not terminally acknowledged after full refund', async (t) => {
  for (const [name, overrides] of [
    ['payment ID', { paymentId: 'pay_wrong' }],
    ['order ID', { orderId: 'order_wrong' }],
    ['amount', { amount: 2299 }],
    ['currency', { currency: 'USD' }],
  ]) {
    await t.test(name, async () => withWebhookSecret(async () => {
      const fakePrisma = makeFakePrisma({
        payments: [capturedPayment({ status: 'REFUNDED', providerPaymentId: 'pay_test' })],
        refunds: [{ id: 1, paymentId: 7, amountPaise: 2300, status: 'PROCESSED' }],
      })
      const response = makeResponse()
      const body = Buffer.from(JSON.stringify(makePayload({ event: 'payment.captured', ...overrides })))
      await makeHandler(fakePrisma)(makeRequest(body, { eventId: `evt_invalid_refunded_${name}` }), response)

      assert.equal(response.statusCode, 400)
      assert.equal(fakePrisma.state.events[0].status, 'FAILED')
      assert.equal(fakePrisma.state.events[0].rejectionReason, null)
      assert.equal(fakePrisma.state.payments[0].status, 'REFUNDED')
      assert.equal(fakePrisma.state.orders.length, 0)
      assert.equal(fakePrisma.state.shipments.length, 0)
    }))
  }
})

test('terminal rejection persistence failure does not return 2xx and remains retryable', async () => withWebhookSecret(async () => {
  const fakePrisma = makeFakePrisma({
    payments: [capturedPayment({ status: 'REFUNDED', providerPaymentId: 'pay_test' })],
    refunds: [{ id: 1, paymentId: 7, amountPaise: 2300, status: 'PROCESSED' }],
  })
  const updateMany = fakePrisma.paymentWebhookEvent.updateMany
  fakePrisma.paymentWebhookEvent.updateMany = async (args) => {
    if (args.data.status === 'REJECTED') throw new Error('simulated rejection persistence failure')
    return updateMany(args)
  }
  const response = makeResponse()
  const body = Buffer.from(JSON.stringify(makePayload({ event: 'payment.captured' })))
  await makeHandler(fakePrisma)(makeRequest(body, { eventId: 'evt_rejection_persistence_failure' }), response)

  assert.equal(response.statusCode, 500)
  assert.equal(fakePrisma.state.events[0].status, 'FAILED')
  assert.equal(fakePrisma.state.events[0].rejectionReason, null)
}))

test('stale processing lease cannot record a terminal rejection', async () => withWebhookSecret(async () => {
  const fakePrisma = makeFakePrisma({
    payments: [capturedPayment({ status: 'REFUNDED', providerPaymentId: 'pay_test' })],
    refunds: [{ id: 1, paymentId: 7, amountPaise: 2300, status: 'PROCESSED' }],
  })
  const updateMany = fakePrisma.paymentWebhookEvent.updateMany
  fakePrisma.paymentWebhookEvent.updateMany = async (args) => {
    if (args.data.status === 'REJECTED') {
      const event = fakePrisma.state.events.find((row) => row.providerEventId === 'evt_stale_rejection_lease')
      event.processingLeaseToken = 'new-owner-lease'
      event.processingStartedAt = new Date()
    }
    return updateMany(args)
  }
  const response = makeResponse()
  const body = Buffer.from(JSON.stringify(makePayload({ event: 'payment.captured' })))
  await makeHandler(fakePrisma)(makeRequest(body, { eventId: 'evt_stale_rejection_lease' }), response)

  assert.equal(response.statusCode, 500)
  assert.equal(fakePrisma.state.events[0].status, 'PROCESSING')
  assert.equal(fakePrisma.state.events[0].processingLeaseToken, 'new-owner-lease')
  assert.equal(fakePrisma.state.events[0].rejectionReason, null)
}))

test('captured webhook rejects a mismatched payment ID, order ID, amount, or currency', async (t) => {
  for (const [name, overrides, payments] of [
    ['payment ID', { paymentId: 'pay_wrong' }, [capturedPayment({ providerPaymentId: 'pay_expected' })]],
    ['order ID', { orderId: 'order_wrong' }, [capturedPayment({ providerPaymentId: 'pay_test' })]],
    ['payment ID already bound elsewhere', {}, [
      capturedPayment(),
      capturedPayment({ id: 8, providerOrderId: 'order_other', providerPaymentId: 'pay_test' }),
    ]],
    ['amount', { amount: 2299 }, [capturedPayment()]],
    ['currency', { currency: 'USD' }, [capturedPayment()]],
  ]) {
    await t.test(name, async () => withWebhookSecret(async () => {
      const fakePrisma = makeFakePrisma({ payments })
      const body = Buffer.from(JSON.stringify(makePayload({ event: 'payment.captured', ...overrides })))
      const response = makeResponse()

      await makeHandler(fakePrisma)(makeRequest(body, { eventId: `evt_wrong_${name}` }), response)

      assert.equal(response.statusCode, 400)
      assert.equal(fakePrisma.state.payments[0].status, 'CREATED')
      assert.equal(fakePrisma.state.payments[0].orderId, null)
      assert.equal(fakePrisma.state.orders.length, 0)
      assert.equal(fakePrisma.state.shipments.length, 0)
    }))
  }
})

test('invalid signature cannot capture a Payment', async () => withWebhookSecret(async () => {
  const fakePrisma = makeFakePrisma({ payments: [capturedPayment()] })
  const body = Buffer.from(JSON.stringify(makePayload({ event: 'payment.captured' })))
  const response = makeResponse()

  await makeHandler(fakePrisma)(makeRequest(body, { signature: sign(Buffer.from('different')) }), response)

  assert.equal(response.statusCode, 400)
  assert.equal(fakePrisma.state.payments[0].status, 'CREATED')
  assert.equal(fakePrisma.state.orders.length, 0)
  assert.equal(fakePrisma.state.shipments.length, 0)
}))

test('duplicate and concurrent capture deliveries create one Order and Shipment', async () => withWebhookSecret(async () => {
  const fakePrisma = makeFakePrisma({ payments: [capturedPayment()] })
  const processor = makeProcessor(fakePrisma)

  await Promise.all([
    processor.receive({
      providerEventId: 'evt_capture_a',
      eventType: 'payment.captured',
      providerOrderId: 'order_test',
      providerPaymentId: 'pay_test',
      amount: 2300,
      currency: 'INR',
    }),
    processor.receive({
      providerEventId: 'evt_capture_b',
      eventType: 'payment.captured',
      providerOrderId: 'order_test',
      providerPaymentId: 'pay_test',
      amount: 2300,
      currency: 'INR',
    }),
    processor.receive({
      providerEventId: 'evt_capture_a',
      eventType: 'payment.captured',
      providerOrderId: 'order_test',
      providerPaymentId: 'pay_test',
      amount: 2300,
      currency: 'INR',
    }),
  ])

  assert.equal(fakePrisma.state.payments[0].status, 'CAPTURED')
  assert.equal(fakePrisma.state.orders.length, 1)
  assert.equal(fakePrisma.state.shipments.length, 1)
}))

test('delayed authorization and failure events cannot regress CAPTURED state', async () => {
  const fakePrisma = makeFakePrisma({ payments: [capturedPayment({ status: 'CAPTURED', providerPaymentId: 'pay_test', orderId: 1 })] })
  const processor = createWebhookProcessor({ prismaClient: fakePrisma })

  await processor.receive({ providerEventId: 'evt_late_authorized', eventType: 'payment.authorized', providerOrderId: 'order_test', providerPaymentId: 'pay_test' })
  await processor.receive({ providerEventId: 'evt_late_failed', eventType: 'payment.failed', providerOrderId: 'order_test', providerPaymentId: 'pay_test' })

  assert.equal(fakePrisma.state.payments[0].status, 'CAPTURED')
})

test('refund.created records one pending refund in paise', async () => withWebhookSecret(async () => {
  const fakePrisma = makeFakePrisma({ payments: [capturedPayment({ status: 'CAPTURED', providerPaymentId: 'pay_test', orderId: 44 })] })
  const response = await invokeRefundWebhook(fakePrisma, makeRefundPayload(), 'evt_refund_created')

  assert.equal(response.statusCode, 200)
  assert.equal(fakePrisma.state.refunds.length, 1)
  assert.deepEqual(fakePrisma.state.refunds[0], {
    id: 1,
    paymentId: 7,
    razorpayRefundId: 'rfnd_test',
    amountPaise: 500,
    currency: 'INR',
    status: 'PENDING',
    processedAt: null,
  })
  assert.equal(fakePrisma.state.payments[0].status, 'CAPTURED')
  assert.equal(fakePrisma.state.shipments[0]?.status, undefined)
}))

test('normal refund is rejected for CREATED and FAILED local payments', async (t) => {
  for (const status of ['CREATED', 'FAILED']) {
    await t.test(status, async () => withWebhookSecret(async () => {
      const fakePrisma = makeFakePrisma({
        payments: [capturedPayment({ status, providerPaymentId: 'pay_test', orderId: 44 })],
      })
      const response = await invokeRefundWebhook(fakePrisma, makeRefundPayload({
        event: 'refund.created',
        captured: true,
      }), `evt_normal_${status}`)

      assert.equal(response.statusCode, 400)
      assert.equal(fakePrisma.state.refunds.length, 0)
      assert.equal(fakePrisma.state.payments[0].status, status)
    }))
  }
})

test('normal refund is accepted for AUTHORIZED without immediately refunding before capture', async () => withWebhookSecret(async () => {
  const fakePrisma = makeFakePrisma({
    payments: [capturedPayment({
      status: 'AUTHORIZED',
      providerPaymentId: 'pay_test',
      orderId: 44,
    })],
  })
  const response = await invokeRefundWebhook(fakePrisma, makeRefundPayload({
    event: 'refund.processed',
    amount: 2300,
    refundStatus: 'processed',
    captured: true,
  }), 'evt_normal_authorized_full')

  assert.equal(response.statusCode, 200)
  assert.equal(fakePrisma.state.refunds[0].status, 'PROCESSED')
  assert.equal(fakePrisma.state.payments[0].status, 'REFUNDED')
}))

test('captured false automatic refund transitions remain uncaptured', async (t) => {
  for (const [event, refundStatus, expectedStatus] of [
    ['refund.created', 'pending', 'PENDING'],
    ['refund.processed', 'processed', 'PROCESSED'],
  ]) {
    await t.test(event, async () => withWebhookSecret(async () => {
      const fakePrisma = makeFakePrisma({
        payments: [capturedPayment({ status: 'CREATED', providerPaymentId: null, orderId: null })],
      })
      const response = await invokeRefundWebhook(fakePrisma, makeRefundPayload({
        event,
        refundStatus,
        captured: false,
      }), `evt_auto_${event}`)

      assert.equal(response.statusCode, 200)
      assert.equal(fakePrisma.state.refunds[0].status, expectedStatus)
      assert.equal(fakePrisma.state.payments[0].status, 'CREATED')
      assert.equal(fakePrisma.state.payments[0].providerPaymentId, null)
    }))
  }
})

test('automatic full refund marks Payment REFUNDED without granting capture', async () => withWebhookSecret(async () => {
  const fakePrisma = makeFakePrisma({
    payments: [capturedPayment({ status: 'AUTHORIZED', providerPaymentId: null, orderId: null })],
  })
  const response = await invokeRefundWebhook(fakePrisma, makeRefundPayload({
    event: 'refund.processed',
    amount: 2300,
    refundStatus: 'processed',
    captured: false,
  }), 'evt_auto_full')

  assert.equal(response.statusCode, 200)
  assert.equal(fakePrisma.state.refunds[0].status, 'PROCESSED')
  assert.equal(fakePrisma.state.payments[0].status, 'REFUNDED')
  assert.notEqual(fakePrisma.state.payments[0].status, 'CAPTURED')
}))

test('refund.processed and refund.failed update the matching refund lifecycle', async (t) => {
  for (const [event, expectedStatus] of [['refund.processed', 'PROCESSED'], ['refund.failed', 'FAILED']]) {
    await t.test(event, async () => withWebhookSecret(async () => {
      const fakePrisma = makeFakePrisma({ payments: [capturedPayment({ status: 'CAPTURED', providerPaymentId: 'pay_test', orderId: 44 })] })
      await invokeRefundWebhook(fakePrisma, makeRefundPayload(), `evt_${event}_created`)
      const response = await invokeRefundWebhook(fakePrisma, makeRefundPayload({
        event,
        refundStatus: expectedStatus.toLowerCase(),
      }), `evt_${event}`)

      assert.equal(response.statusCode, 200)
      assert.equal(fakePrisma.state.refunds.length, 1)
      assert.equal(fakePrisma.state.refunds[0].status, expectedStatus)
      assert.equal(fakePrisma.state.payments[0].status, 'CAPTURED')
    }))
  }
})

test('refund.speed_changed is recorded without regressing a terminal refund state', async () => withWebhookSecret(async () => {
  const fakePrisma = makeFakePrisma({ payments: [capturedPayment({ status: 'CAPTURED', providerPaymentId: 'pay_test', orderId: 44 })] })
  await invokeRefundWebhook(fakePrisma, makeRefundPayload({
    event: 'refund.speed_changed',
    refundStatus: 'processed',
  }), 'evt_refund_speed_initial')
  assert.equal(fakePrisma.state.refunds[0].status, 'PROCESSED')

  await invokeRefundWebhook(fakePrisma, makeRefundPayload({
    event: 'refund.speed_changed',
    refundStatus: 'pending',
  }), 'evt_refund_speed_stale')
  assert.equal(fakePrisma.state.refunds[0].status, 'PROCESSED')
}))

test('partial and multiple refunds preserve CAPTURED while holding shipment for review', async () => withWebhookSecret(async () => {
  const fakePrisma = makeFakePrisma({
    payments: [capturedPayment({ status: 'CAPTURED', providerPaymentId: 'pay_test', orderId: 44 })],
    shipments: [{ id: 1, orderId: 44, status: 'PENDING', shiprocketOrderId: null, shiprocketShipmentId: null }],
  })
  await invokeRefundWebhook(fakePrisma, makeRefundPayload({
    event: 'refund.processed',
    refundId: 'rfnd_first',
    amount: 500,
    refundStatus: 'processed',
  }), 'evt_partial_first')
  await invokeRefundWebhook(fakePrisma, makeRefundPayload({
    event: 'refund.processed',
    refundId: 'rfnd_second',
    amount: 700,
    refundStatus: 'processed',
  }), 'evt_partial_second')

  assert.deepEqual(fakePrisma.state.refunds.map(({ razorpayRefundId, amountPaise, status }) => ({ razorpayRefundId, amountPaise, status })), [
    { razorpayRefundId: 'rfnd_first', amountPaise: 500, status: 'PROCESSED' },
    { razorpayRefundId: 'rfnd_second', amountPaise: 700, status: 'PROCESSED' },
  ])
  assert.equal(fakePrisma.state.payments[0].status, 'CAPTURED')
  assert.equal(fakePrisma.state.shipments[0].status, 'RECONCILIATION_REQUIRED')
}))

test('full refund marks Payment REFUNDED and flags its shipment for reconciliation', async () => withWebhookSecret(async () => {
  const fakePrisma = makeFakePrisma({
    payments: [capturedPayment({ status: 'CAPTURED', providerPaymentId: 'pay_test', orderId: 44 })],
    shipments: [{ id: 1, orderId: 44, status: 'PENDING', shiprocketOrderId: null, shiprocketShipmentId: null }],
  })
  const response = await invokeRefundWebhook(fakePrisma, makeRefundPayload({
    event: 'refund.processed',
    amount: 2300,
    refundStatus: 'processed',
  }), 'evt_full_refund')

  assert.equal(response.statusCode, 200)
  assert.equal(fakePrisma.state.payments[0].status, 'REFUNDED')
  assert.equal(fakePrisma.state.refunds[0].status, 'PROCESSED')
  assert.equal(fakePrisma.state.shipments[0].status, 'RECONCILIATION_REQUIRED')
}))

test('refund arriving after submission authorization preserves the in-flight lease', async () => withWebhookSecret(async () => {
  const fakePrisma = makeFakePrisma({
    payments: [capturedPayment({ status: 'CAPTURED', providerPaymentId: 'pay_test', orderId: 44 })],
    shipments: [{
      id: 1,
      orderId: 44,
      status: 'SUBMISSION_AUTHORIZED',
      submissionState: 'IN_FLIGHT',
      processingStartedAt: new Date('2026-09-16T11:59:00.000Z'),
      processingLeaseToken: 'shipment-submit-lease',
      shiprocketOrderId: null,
      shiprocketShipmentId: null,
    }],
  })

  await invokeRefundWebhook(fakePrisma, makeRefundPayload({
    event: 'refund.processed',
    amount: 2300,
    refundStatus: 'processed',
  }), 'evt_refund_during_submission')

  assert.equal(fakePrisma.state.shipments[0].status, 'RECONCILIATION_REQUIRED')
  assert.equal(fakePrisma.state.shipments[0].submissionState, 'IN_FLIGHT')
  assert.equal(fakePrisma.state.shipments[0].processingLeaseToken, 'shipment-submit-lease')
  assert.deepEqual(fakePrisma.state.lockOrder, ['Payment', 'Shipment'])
}))

test('refund reconciles an existing CREATED shipment', async () => withWebhookSecret(async () => {
  const fakePrisma = makeFakePrisma({
    payments: [capturedPayment({ status: 'CAPTURED', providerPaymentId: 'pay_test', orderId: 44 })],
    shipments: [{
      id: 1,
      orderId: 44,
      status: 'CREATED',
      shiprocketOrderId: '501',
      shiprocketShipmentId: '701',
    }],
  })
  const response = await invokeRefundWebhook(fakePrisma, makeRefundPayload({
    event: 'refund.processed',
    amount: 2300,
    refundStatus: 'processed',
  }), 'evt_full_refund_created_shipment')

  assert.equal(response.statusCode, 200)
  assert.equal(fakePrisma.state.payments[0].status, 'REFUNDED')
  assert.equal(fakePrisma.state.shipments[0].status, 'RECONCILIATION_REQUIRED')
  assert.equal(fakePrisma.state.shipments[0].shiprocketOrderId, '501')
  assert.equal(fakePrisma.state.shipments[0].shiprocketShipmentId, '701')
}))

test('failed refund releases its refund-specific shipment hold when no active refunds remain', async () => withWebhookSecret(async () => {
  const fakePrisma = makeFakePrisma({
    payments: [capturedPayment({ status: 'CAPTURED', providerPaymentId: 'pay_test', orderId: 44 })],
    refunds: [{
      id: 1,
      paymentId: 7,
      razorpayRefundId: 'rfnd_test',
      amountPaise: 500,
      currency: 'INR',
      status: 'PENDING',
    }],
    shipments: [{
      id: 1,
      orderId: 44,
      status: 'RECONCILIATION_REQUIRED',
      lastError: refundReconciliationMessage,
      shiprocketOrderId: null,
      shiprocketShipmentId: null,
    }],
  })
  await invokeRefundWebhook(fakePrisma, makeRefundPayload({
    event: 'refund.failed',
    refundStatus: 'failed',
  }), 'evt_failed_refund')

  assert.equal(fakePrisma.state.refunds.length, 1)
  assert.equal(fakePrisma.state.refunds[0].status, 'FAILED')
  assert.equal(fakePrisma.state.payments[0].status, 'CAPTURED')
  assert.equal(fakePrisma.state.shipments[0].status, 'PENDING')
}))

test('failed refund cannot reopen an in-flight or unknown provider submission', async (t) => {
  for (const submissionState of ['IN_FLIGHT', 'UNKNOWN']) {
    await t.test(submissionState, async () => withWebhookSecret(async () => {
      const lease = submissionState === 'IN_FLIGHT' ? 'unresolved-submit-lease' : null
      const fakePrisma = makeFakePrisma({
        payments: [capturedPayment({ status: 'CAPTURED', providerPaymentId: 'pay_test', orderId: 44 })],
        refunds: [{
          id: 1,
          paymentId: 7,
          razorpayRefundId: 'rfnd_test',
          amountPaise: 500,
          currency: 'INR',
          status: 'PENDING',
        }],
        shipments: [{
          id: 1,
          orderId: 44,
          status: 'RECONCILIATION_REQUIRED',
          submissionState,
          processingStartedAt: lease ? new Date('2026-09-16T11:59:00.000Z') : null,
          processingLeaseToken: lease,
          lastError: refundReconciliationMessage,
          shiprocketOrderId: null,
          shiprocketShipmentId: null,
        }],
      })

      await invokeRefundWebhook(fakePrisma, makeRefundPayload({
        event: 'refund.failed',
        refundStatus: 'failed',
      }), `evt_failed_refund_${submissionState.toLowerCase()}`)

      assert.equal(fakePrisma.state.refunds[0].status, 'FAILED')
      assert.equal(fakePrisma.state.shipments[0].status, 'RECONCILIATION_REQUIRED')
      assert.equal(fakePrisma.state.shipments[0].submissionState, submissionState)
      assert.equal(fakePrisma.state.shipments[0].processingLeaseToken, lease)
    }))
  }
})

test('failed refund does not reopen an uncertain Shiprocket timeout', async () => withWebhookSecret(async () => {
  const uncertainMessage = 'Shiprocket order creation outcome is uncertain; reconcile with the provider before retrying.'
  const fakePrisma = makeFakePrisma({
    payments: [capturedPayment({ status: 'CAPTURED', providerPaymentId: 'pay_test', orderId: 44 })],
    shipments: [{
      id: 1,
      orderId: 44,
      status: 'RECONCILIATION_REQUIRED',
      lastError: uncertainMessage,
      shiprocketOrderId: null,
      shiprocketShipmentId: null,
    }],
  })

  await invokeRefundWebhook(fakePrisma, makeRefundPayload({
    event: 'refund.failed',
    refundStatus: 'failed',
  }), 'evt_failed_refund_uncertain_shipment')

  assert.equal(fakePrisma.state.shipments[0].status, 'RECONCILIATION_REQUIRED')
  assert.equal(fakePrisma.state.shipments[0].lastError, uncertainMessage)
}))

test('failed refund does not reopen an incomplete-provider-response shipment', async () => withWebhookSecret(async () => {
  const fakePrisma = makeFakePrisma({
    payments: [capturedPayment({ status: 'CAPTURED', providerPaymentId: 'pay_test', orderId: 44 })],
    shipments: [{
      id: 1,
      orderId: 44,
      status: 'RECONCILIATION_REQUIRED',
      lastError: 'SHIPROCKET_RESPONSE_INCOMPLETE',
      shiprocketOrderId: null,
      shiprocketShipmentId: null,
    }],
  })

  await invokeRefundWebhook(fakePrisma, makeRefundPayload({
    event: 'refund.failed',
    refundStatus: 'failed',
  }), 'evt_failed_refund_incomplete_shipment')

  assert.equal(fakePrisma.state.shipments[0].status, 'RECONCILIATION_REQUIRED')
  assert.equal(fakePrisma.state.shipments[0].lastError, 'SHIPROCKET_RESPONSE_INCOMPLETE')
}))

test('failed refund preserves a refund hold when Shiprocket identifiers exist', async () => withWebhookSecret(async () => {
  const fakePrisma = makeFakePrisma({
    payments: [capturedPayment({ status: 'CAPTURED', providerPaymentId: 'pay_test', orderId: 44 })],
    shipments: [{
      id: 1,
      orderId: 44,
      status: 'RECONCILIATION_REQUIRED',
      lastError: refundReconciliationMessage,
      shiprocketOrderId: '501',
      shiprocketShipmentId: '701',
    }],
  })

  await invokeRefundWebhook(fakePrisma, makeRefundPayload({
    event: 'refund.failed',
    refundStatus: 'failed',
  }), 'evt_failed_refund_provider_ids')

  assert.equal(fakePrisma.state.shipments[0].status, 'RECONCILIATION_REQUIRED')
  assert.equal(fakePrisma.state.shipments[0].lastError, refundReconciliationMessage)
  assert.equal(fakePrisma.state.shipments[0].shiprocketOrderId, '501')
  assert.equal(fakePrisma.state.shipments[0].shiprocketShipmentId, '701')
}))

test('failed refund does not release the shipment while another active refund exists', async (t) => {
  for (const activeStatus of ['PENDING', 'PROCESSED']) {
    await t.test(activeStatus, async () => withWebhookSecret(async () => {
      const fakePrisma = makeFakePrisma({
        payments: [capturedPayment({ status: 'CAPTURED', providerPaymentId: 'pay_test', orderId: 44 })],
        refunds: [
          { id: 1, paymentId: 7, razorpayRefundId: 'rfnd_test', amountPaise: 500, currency: 'INR', status: 'PENDING' },
          { id: 2, paymentId: 7, razorpayRefundId: 'rfnd_active', amountPaise: 700, currency: 'INR', status: activeStatus },
        ],
        shipments: [{
          id: 1,
          orderId: 44,
          status: 'RECONCILIATION_REQUIRED',
          lastError: refundReconciliationMessage,
          shiprocketOrderId: null,
          shiprocketShipmentId: null,
        }],
      })

      await invokeRefundWebhook(fakePrisma, makeRefundPayload({
        event: 'refund.failed',
        refundStatus: 'failed',
      }), `evt_failed_refund_with_${activeStatus.toLowerCase()}_refund`)

      assert.equal(fakePrisma.state.refunds[0].status, 'FAILED')
      assert.equal(fakePrisma.state.refunds[1].status, activeStatus)
      assert.equal(fakePrisma.state.shipments[0].status, 'RECONCILIATION_REQUIRED')
      assert.equal(fakePrisma.state.shipments[0].lastError, refundReconciliationMessage)
    }))
  }
})

test('duplicate and concurrent refund events do not duplicate refund records', async () => withWebhookSecret(async () => {
  const fakePrisma = makeFakePrisma({ payments: [capturedPayment({ status: 'CAPTURED', providerPaymentId: 'pay_test', orderId: 44 })] })
  const processor = makeProcessor(fakePrisma)
  const details = {
    providerPaymentId: 'pay_test',
    providerOrderId: 'order_test',
    refundId: 'rfnd_concurrent',
    refundPaymentId: 'pay_test',
    refundAmountPaise: 500,
    refundCurrency: 'INR',
    originalPaymentAmountPaise: 2300,
    refundStatus: 'PROCESSED',
  }
  await Promise.all([
    processor.receive({ providerEventId: 'evt_refund_a', eventType: 'refund.processed', ...details }),
    processor.receive({ providerEventId: 'evt_refund_b', eventType: 'refund.processed', ...details }),
    processor.receive({ providerEventId: 'evt_refund_a', eventType: 'refund.processed', ...details }),
  ])

  assert.equal(fakePrisma.state.refunds.length, 1)
  assert.equal(fakePrisma.state.refunds[0].status, 'PROCESSED')
  assert.equal(fakePrisma.state.refunds[0].amountPaise, 500)
}))

test('delayed refund events cannot regress PROCESSED or FAILED; a later processed event resolves FAILED', async () => withWebhookSecret(async () => {
  const fakePrisma = makeFakePrisma({ payments: [capturedPayment({ status: 'CAPTURED', providerPaymentId: 'pay_test', orderId: 44 })] })
  await invokeRefundWebhook(fakePrisma, makeRefundPayload({
    event: 'refund.processed',
    refundStatus: 'processed',
  }), 'evt_refund_processed')
  await invokeRefundWebhook(fakePrisma, makeRefundPayload(), 'evt_refund_stale_created')
  await invokeRefundWebhook(fakePrisma, makeRefundPayload({
    event: 'refund.failed',
    refundStatus: 'failed',
  }), 'evt_refund_stale_failed')
  assert.equal(fakePrisma.state.refunds[0].status, 'PROCESSED')

  const failedPayment = capturedPayment({ id: 8, providerOrderId: 'order_failed', providerPaymentId: 'pay_failed', status: 'CAPTURED', orderId: 45 })
  const fakeFailed = makeFakePrisma({ payments: [failedPayment] })
  await invokeRefundWebhook(fakeFailed, makeRefundPayload({
    event: 'refund.failed',
    paymentId: 'pay_failed',
    orderId: 'order_failed',
    refundId: 'rfnd_failed',
    refundStatus: 'failed',
  }), 'evt_failed_first')
  await invokeRefundWebhook(fakeFailed, makeRefundPayload({
    event: 'refund.created',
    paymentId: 'pay_failed',
    orderId: 'order_failed',
    refundId: 'rfnd_failed',
  }), 'evt_failed_stale_created')
  assert.equal(fakeFailed.state.refunds[0].status, 'FAILED')
  await invokeRefundWebhook(fakeFailed, makeRefundPayload({
    event: 'refund.processed',
    paymentId: 'pay_failed',
    orderId: 'order_failed',
    refundId: 'rfnd_failed',
    refundStatus: 'processed',
  }), 'evt_failed_resolved')
  assert.equal(fakeFailed.state.refunds[0].status, 'PROCESSED')
}))

test('processed refund totals above the original payment amount are rejected atomically', async () => withWebhookSecret(async () => {
  const fakePrisma = makeFakePrisma({
    payments: [capturedPayment({ status: 'CAPTURED', providerPaymentId: 'pay_test', orderId: 44 })],
    refunds: [{
      id: 1,
      paymentId: 7,
      razorpayRefundId: 'rfnd_existing',
      amountPaise: 1800,
      currency: 'INR',
      status: 'PROCESSED',
      processedAt: new Date(),
    }],
  })
  const response = await invokeRefundWebhook(fakePrisma, makeRefundPayload({
    event: 'refund.processed',
    refundId: 'rfnd_overflow',
    amount: 600,
    refundStatus: 'processed',
  }), 'evt_refund_overflow')

  assert.equal(response.statusCode, 400)
  assert.equal(fakePrisma.state.refunds.length, 1)
  assert.equal(fakePrisma.state.payments[0].status, 'CAPTURED')
}))

test('a refund ID already associated with another Payment is rejected', async () => withWebhookSecret(async () => {
  const fakePrisma = makeFakePrisma({
    payments: [capturedPayment({ status: 'CAPTURED', providerPaymentId: 'pay_test', orderId: 44 })],
    refunds: [{
      id: 1,
      paymentId: 99,
      razorpayRefundId: 'rfnd_reused',
      amountPaise: 500,
      currency: 'INR',
      status: 'PENDING',
      processedAt: null,
    }],
  })
  const response = await invokeRefundWebhook(fakePrisma, makeRefundPayload({
    refundId: 'rfnd_reused',
  }), 'evt_refund_reused')

  assert.equal(response.statusCode, 400)
  assert.equal(fakePrisma.state.refunds.length, 1)
  assert.equal(fakePrisma.state.refunds[0].paymentId, 99)
}))

test('refund webhook rejects mismatched references, payment amount, over-refund, and currency', async (t) => {
  const missingCapturedPayload = makeRefundPayload()
  delete missingCapturedPayload.payload.payment.entity.captured
  for (const [name, payload] of [
    ['payment ID', makeRefundPayload({ paymentId: 'pay_wrong' })],
    ['provider order ID', makeRefundPayload({ orderId: 'order_wrong' })],
    ['refund ID', makeRefundPayload({ refundId: 'bad ref' })],
    ['payment amount', makeRefundPayload({ paymentAmount: 2299 })],
    ['refund amount', makeRefundPayload({ amount: 2301 })],
    ['currency', makeRefundPayload({ currency: 'USD' })],
    ['provider captured state', missingCapturedPayload],
  ]) {
    await t.test(name, async () => withWebhookSecret(async () => {
      const fakePrisma = makeFakePrisma({ payments: [capturedPayment({ status: 'CAPTURED', providerPaymentId: 'pay_test', orderId: 44 })] })
      const response = await invokeRefundWebhook(fakePrisma, payload, `evt_invalid_${name}`)
      assert.equal(response.statusCode, 400)
      assert.equal(fakePrisma.state.refunds.length, 0)
      assert.equal(fakePrisma.state.payments[0].status, 'CAPTURED')
    }))
  }
})

test('invalid signature cannot update refund or Payment state', async () => withWebhookSecret(async () => {
  const fakePrisma = makeFakePrisma({ payments: [capturedPayment({ status: 'CAPTURED', providerPaymentId: 'pay_test', orderId: 44 })] })
  const payload = makeRefundPayload({ event: 'refund.processed', amount: 2300, refundStatus: 'processed' })
  const response = await invokeRefundWebhook(fakePrisma, payload, 'evt_bad_refund_signature', sign(Buffer.from('invalid')))
  assert.equal(response.statusCode, 400)
  assert.equal(fakePrisma.state.refunds.length, 0)
  assert.equal(fakePrisma.state.payments[0].status, 'CAPTURED')
}))
